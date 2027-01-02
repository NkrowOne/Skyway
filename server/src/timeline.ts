/**
 * Línea de tiempo de una cuenta: lo que ha pasado con ese cliente, de todas las
 * fuentes y por fecha. La ven la administración (todo, con lo interno marcado) y
 * el propietario (solo lo que es para el cliente, con textos pensados para él).
 *
 * Fuentes: el registro de auditoría de la cuenta (`audit_log.workspace_id`), los
 * eventos de sus presupuestos, sus facturas (emitida y cobrada), sus solicitudes
 * y, si existen sus tablas, los correos enviados (`mail_log`) y los trabajos de
 * aprovisionamiento (`provision_jobs`). Las dos últimas las crean otras piezas:
 * se comprueba en `sqlite_master` y, si su forma no es la esperada, se omiten en
 * vez de romper la línea de tiempo.
 *
 * Seguridad del cliente: lo que sale para él es una LISTA BLANCA. Cada fuente
 * filtra en SQL lo que no está en la lista y el texto se construye aquí, nunca
 * se copia el detalle interno. Quien actúa se pinta «Tú» o con el nombre de la
 * marca; nunca el correo de un administrador. No hay IP ni costes.
 */
import { KINDS_DEL_ALTA } from './provision';
import { brandName } from './brandmail';
import { motivoDeEnvio } from './correo';
import { emailDelActor, getProject, getService, getUser, listWorkspaceUsers, negocioAll, negocioGet } from './db';
import type { UserRow } from './types';
import { MILLARES_SIEMPRE, safeParse } from './util';

export type TimelineCategory = 'quote' | 'billing' | 'mail' | 'ai' | 'service' | 'team' | 'account' | 'request' | 'email';

export interface TimelineLink {
  type: 'quote' | 'invoice' | 'request' | 'project';
  id: string;
}

export interface TimelineItem {
  id: string;
  ts: number;
  category: TimelineCategory;
  title: string;
  detail: string;
  actor: string;
  /** Solo lo ve la administración. */
  internal: boolean;
  link?: TimelineLink;
}

export interface TimelinePage {
  items: TimelineItem[];
  nextBefore: string | null;
}

export type TimelineAudience = 'admin' | 'client';

export interface TimelineOptions {
  audience: TimelineAudience;
  /** Quien mira (para pintarlo «Tú»). */
  viewer?: UserRow | null;
  limit?: number;
  /** Cursor opaco `ts.id` devuelto como `nextBefore` (o solo `ts`). */
  before?: string | null;
}

export const TIMELINE_DEFAULT_LIMIT = 30;
export const TIMELINE_MAX_LIMIT = 100;
/** Formato admitido de `before`: `ts` o `ts.id`. */
export const TIMELINE_BEFORE_RE = /^\d{1,16}(\.[A-Za-z0-9:_-]{0,100})?$/;

// ---------------------------------------------------------------------------
// Textos
// ---------------------------------------------------------------------------

/** Lo que ve el cliente de un elemento; null = no se le enseña. */
interface ParaCliente {
  title: string;
  detail?: string;
}

interface Mapeado {
  category: TimelineCategory;
  link?: TimelineLink;
  admin: { title: string; detail: string; actor: string };
  cliente: ParaCliente | null;
}

interface Contexto {
  audience: TimelineAudience;
  viewer: UserRow | null;
  marca: string;
  /** Personas de la propia cuenta (propietario y miembros) por correo. */
  equipo: Map<string, UserRow>;
  /** Los correos enviados ya salen de `mail_log`: la auditoría de envío sobra. */
  hayMailLog: boolean;
}

type Fila = Record<string, string | number | null>;

const recortar = (v: unknown, max: number): string => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const texto = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));
const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v) || 0);

function dinero(cents: number, currency: string): string {
  try {
    return new Intl.NumberFormat('es-ES', { style: 'currency', currency: currency || 'EUR', ...MILLARES_SIEMPRE }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
}

const RE_CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Quién actúa, visto por el cliente: «Tú» si es la persona que mira o el propio
 * cliente en un presupuesto; otra persona de su cuenta, por su correo; y en
 * cualquier otro caso (administración, sistema) el nombre de la marca.
 */
function actorCliente(raw: string, c: Contexto): string {
  if (/^cliente\b/.test(raw)) return 'Tú';
  if (raw.startsWith('admin') || raw === 'sistema') return c.marca;
  const persona = c.equipo.get(emailDelActor(raw));
  if (!persona) return c.marca;
  return c.viewer && persona.id === c.viewer.id ? 'Tú' : persona.email;
}

// ---------------------------------------------------------------------------
// Registro de auditoría
// ---------------------------------------------------------------------------

interface EntradaAuditoria {
  cat: TimelineCategory;
  /** Título para la administración. */
  admin: string;
  /** Detalle para la administración, si el guardado no se lee tal cual (JSON, códigos en inglés). */
  detalle?: (f: FilaAuditoria) => string;
  /** Texto para el cliente; ausente = solo administración. */
  cliente?: (f: FilaAuditoria, c: Contexto) => ParaCliente | null;
}

const ESTADO_FACTURA: Record<string, string> = { draft: 'Borrador', issued: 'Emitida', paid: 'Cobrada', void: 'Anulada' };

interface FilaAuditoria {
  id: string;
  ts: number;
  actor: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  detail: string | null;
}

const fijo = (title: string, detail?: string) => (): ParaCliente => ({ title, ...(detail ? { detail } : {}) });

/** Correo de una persona de la cuenta a la que apunta una acción sobre un usuario. */
function personaDelDestino(f: FilaAuditoria, c: Contexto): string | undefined {
  if (f.target_type !== 'user' || !f.target_id) return undefined;
  const u = getUser(f.target_id);
  if (!u || u.role === 'admin') return undefined;
  for (const p of c.equipo.values()) if (p.id === u.id) return p.email;
  return undefined;
}

/** Primer correo que aparece al principio del detalle («correo (nota)»). */
function correoDelDetalle(f: FilaAuditoria): string | undefined {
  const primero = (f.detail ?? '').split(/\s/)[0] ?? '';
  return RE_CORREO.test(primero) ? primero : undefined;
}

const ROL: Record<string, string> = { member: 'miembro', owner: 'propietario', admin: 'administrador' };

/** «correo (member) en Cuenta» → «correo (miembro) en Cuenta». */
function detalleConRol(f: FilaAuditoria): string {
  return recortar(f.detail, 400).replace(/\((member|owner|admin)\)/g, (_, r: string) => `(${ROL[r]})`);
}

/**
 * Ajustes de IA de la cuenta, guardados como el JSON del cambio: «IA activada ·
 * tope de 20,00 € al mes». Lo que no se reconoce se omite (nunca JSON crudo).
 */
function detalleAjustesIa(f: FilaAuditoria): string {
  const v = safeParse<Record<string, unknown> | null>(f.detail ?? '', null);
  if (!v || typeof v !== 'object') return '';
  const partes: string[] = [];
  if (typeof v.enabled === 'boolean') partes.push(v.enabled ? 'IA activada' : 'IA desactivada');
  if ('budgetCentsMonth' in v) {
    partes.push(typeof v.budgetCentsMonth === 'number' ? `tope de ${dinero(v.budgetCentsMonth, 'EUR')} al mes` : 'tope por defecto');
  }
  if ('rateLimitRpm' in v) {
    partes.push(typeof v.rateLimitRpm === 'number' ? `${v.rateLimitRpm} peticiones por minuto` : 'ritmo por defecto');
  }
  if ('billingMode' in v) {
    partes.push(v.billingMode === 'catalog' ? 'cobro por catálogo' : v.billingMode === 'cost_plus' ? 'cobro por coste más margen' : 'cobro global');
  }
  const texto = partes.join(' · ');
  return texto ? texto[0].toUpperCase() + texto.slice(1) : '';
}

const conCorreo = (title: string, extra: (f: FilaAuditoria, c: Contexto) => string | undefined) =>
  (f: FilaAuditoria, c: Contexto): ParaCliente => {
    const d = extra(f, c);
    return { title, ...(d ? { detail: d } : {}) };
  };

/**
 * Acciones de auditoría con su categoría y su texto. Las que llevan `cliente`
 * son la LISTA BLANCA del Área de clientes: ninguna otra sale para él. Para
 * añadir una, una línea aquí (y su prueba).
 */
export const ACCIONES_AUDITORIA: Record<string, EntradaAuditoria> = {
  workspace_created: { cat: 'account', admin: 'Cuenta creada', cliente: fijo('Tu cuenta se ha creado') },
  client_onboarded: { cat: 'account', admin: 'Cliente dado de alta' },
  portal_legal_accepted: {
    cat: 'account',
    admin: 'Contrato de encargo y condiciones de dominios aceptados',
    cliente: fijo('Contrato de encargo y condiciones de dominios aceptados'),
  },
  portal_document_signed: { cat: 'account', admin: 'Documento firmado por el cliente', cliente: fijo('Documento firmado') },
  portal_document_uploaded: { cat: 'account', admin: 'Documento firmado subido por el cliente', cliente: fijo('Documento firmado enviado') },
  portal_resenas_elegida: { cat: 'account', admin: 'Ficha de Google elegida por el cliente', cliente: fijo('Reseñas de Google activadas en la web') },
  portal_resenas_quitada: { cat: 'account', admin: 'Ficha de Google retirada por el cliente', cliente: fijo('Reseñas de Google retiradas de la web') },
  portal_document_rejected: { cat: 'account', admin: 'Documento rechazado por el cliente', cliente: fijo('Documento rechazado') },
  // Exportación de los datos de la cuenta (RGPD 1, `exportaciones.ts`).
  exportacion_pedida: { cat: 'account', admin: 'Exportación de datos solicitada', cliente: fijo('Se ha solicitado una copia de tus datos') },
  portal_exportacion_pedida: {
    cat: 'account',
    admin: 'Exportación de datos solicitada desde el Área de clientes',
    cliente: fijo('Has solicitado una copia de tus datos'),
  },
  exportacion_lista: { cat: 'account', admin: 'Exportación de datos lista', cliente: fijo('Tu copia de datos está lista para descargar') },
  exportacion_fallida: { cat: 'account', admin: 'Exportación de datos fallida' },
  // Fin del contrato y supresión de los datos (RGPD 2, `supresion.ts`): solo administración.
  contrato_terminado: { cat: 'account', admin: 'Contrato terminado' },
  contrato_terminado_admin: { cat: 'account', admin: 'Fin del contrato anotado' },
  contrato_reanudado: { cat: 'account', admin: 'El cliente se ha reincorporado: el fin de contrato anterior queda sin efecto' },
  contrato_fin_previsto: { cat: 'account', admin: 'Fecha de fin del contrato', cliente: fijo('Fecha de fin de tus servicios establecida') },
  contrato_fin_previsto_admin: { cat: 'account', admin: 'Fecha de fin del contrato anotada' },
  contrato_fin_deshecho: { cat: 'account', admin: 'Fin del contrato anulado', cliente: fijo('Fin de tus servicios anulado') },
  contrato_fin_deshecho_admin: { cat: 'account', admin: 'Fin del contrato anulado por la administración' },
  contrato_fin_fallido: { cat: 'account', admin: 'Fin del contrato o su aviso pendiente de reintento' },
  contrato_fin_avisado_otra_via: { cat: 'account', admin: 'Cliente avisado del fin del contrato por otra vía' },
  contrato_correo_cerrado: { cat: 'account', admin: 'Acceso al correo cerrado por el fin del contrato', cliente: fijo('Acceso al correo cerrado', 'Tu contrato ha terminado. Los mensajes se conservan durante el plazo de descarga.') },
  contrato_recepcion_admin: { cat: 'account', admin: 'Recepción de correo cambiada a petición del cliente' },
  contrato_recepcion_cerrada: { cat: 'account', admin: 'Recepción de correo cerrada', cliente: fijo('Tus buzones ya no reciben correo') },
  contrato_recepcion_abierta: { cat: 'account', admin: 'Recepción de correo abierta', cliente: fijo('Tus buzones vuelven a recibir correo') },
  contrato_correo_abierto: { cat: 'account', admin: 'Acceso al correo restablecido', cliente: fijo('Acceso al correo restablecido') },
  contrato_pago_recibido: { cat: 'billing', admin: 'Pago recibido con el contrato terminado', cliente: fijo('Pago recibido') },
  supresion_pedida: { cat: 'account', admin: 'Supresión de datos solicitada' },
  supresion_hecha: { cat: 'account', admin: 'Datos suprimidos' },
  supresion_borrado_real: { cat: 'account', admin: 'Borrado completo de los datos suprimidos comprobado' },
  supresion_sin_certificado: { cat: 'account', admin: 'Plazo del certificado de supresión vencido sin enviarlo' },
  supresion_pendiente: { cat: 'account', admin: 'Supresión de datos pendiente' },
  supresion_reabierta: { cat: 'account', admin: 'Supresión de datos reabierta tras restaurar una copia' },
  supresion_dominio_borrado: { cat: 'account', admin: 'Borrados el dominio y los datos de su titular' },
  supresion_cobro_cerrado: { cat: 'account', admin: 'Borrados los datos que se guardaban para cobrar' },
  supresion_stripe: { cat: 'account', admin: 'Ficha de cliente eliminada en Stripe' },
  supresion_envio_certificados: { cat: 'account', admin: 'Envío de certificados de supresión cambiado' },
  exportacion_descargada: { cat: 'account', admin: 'Exportación de datos descargada por la administración' },
  portal_exportacion_descargada: {
    cat: 'account',
    admin: 'Exportación de datos descargada por el cliente',
    cliente: fijo('Has descargado la copia de tus datos'),
  },
  client_onboarded_mail: { cat: 'mail', admin: 'Correo activado en el alta' },
  workspace_updated: { cat: 'account', admin: 'Cuenta modificada' },
  // Solo para la administración: el detalle dice cuándo y cómo lo pidió el cliente.
  workspace_offers_changed: { cat: 'account', admin: 'Preferencia sobre ofertas cambiada' },
  workspace_suspended: {
    cat: 'account',
    admin: 'Cuenta suspendida',
    cliente: fijo('Cuenta suspendida', 'Ponte en contacto con nosotros para reactivarla.'),
  },
  workspace_plan_changed: {
    cat: 'service',
    admin: 'Plan cambiado',
    cliente: (f) => {
      const m = /^(.{1,80}) → (.{1,80})$/.exec(f.detail ?? '');
      return { title: 'Tu plan se ha actualizado', ...(m ? { detail: `De «${m[1]}» a «${m[2]}».` } : {}) };
    },
  },
  // Solo para la administración: el detalle lleva el tope y los servicios tocados.
  workspace_consumption_changed: { cat: 'service', admin: 'Modo de consumo cambiado' },
  workspace_modules_limited: { cat: 'service', admin: 'Módulos acotados' },
  workspace_member_created: {
    cat: 'team',
    admin: 'Persona añadida al equipo',
    detalle: detalleConRol,
    cliente: conCorreo('Se ha añadido una persona a tu equipo', personaDelDestino),
  },
  workspace_member_updated: {
    cat: 'team',
    admin: 'Persona del equipo modificada',
    cliente: conCorreo('Se han cambiado los accesos de una persona de tu equipo', personaDelDestino),
  },
  workspace_member_deleted: {
    cat: 'team',
    admin: 'Persona retirada del equipo',
    cliente: fijo('Se ha retirado a una persona de tu equipo'),
  },
  user_created: { cat: 'team', admin: 'Usuario creado', detalle: detalleConRol },
  user_credentials_revoked: { cat: 'account', admin: 'Sesiones, tokens y llaves de acceso revocados' },
  user_updated: { cat: 'team', admin: 'Usuario modificado' },
  user_deleted: { cat: 'team', admin: 'Usuario eliminado' },
  user_workspace_changed: { cat: 'team', admin: 'Usuario cambiado de cuenta' },
  user_password_reset: {
    cat: 'account',
    admin: 'Contraseña de un usuario restablecida',
    cliente: fijo('Se ha restablecido una contraseña de tu cuenta'),
  },
  password_changed: { cat: 'account', admin: 'Contraseña cambiada', cliente: fijo('Contraseña cambiada') },
  passkey_registered: { cat: 'account', admin: 'Llave de acceso añadida', cliente: fijo('Llave de acceso añadida') },
  passkey_deleted: { cat: 'account', admin: 'Llave de acceso eliminada', cliente: fijo('Llave de acceso eliminada') },
  recovery_codes_generated: { cat: 'account', admin: 'Códigos de recuperación generados', cliente: fijo('Códigos de recuperación generados') },
  recovery_codes_deleted: { cat: 'account', admin: 'Códigos de recuperación eliminados', cliente: fijo('Códigos de recuperación eliminados') },
  recovery_code_used: {
    cat: 'account',
    admin: 'Acceso recuperado con un código de recuperación',
    cliente: fijo('Acceso recuperado con un código de recuperación'),
  },
  password_link_requested: { cat: 'account', admin: 'Enlace para restablecer la contraseña solicitado' },
  login: { cat: 'account', admin: 'Inicio de sesión' },
  login_sso: { cat: 'account', admin: 'Inicio de sesión desde el Área de clientes' },
  portal_sso: { cat: 'account', admin: 'Acceso al panel desde el Área de clientes' },
  cuenta_correo: { cat: 'account', admin: 'Correo abierto con la cuenta' },
  portal_access: { cat: 'account', admin: 'Acceso al Área de clientes' },
  portal_profile_updated: {
    cat: 'account',
    admin: 'Datos de la cuenta modificados desde el Área de clientes',
    cliente: fijo('Datos de la cuenta actualizados'),
  },
  portal_movil_codigo: { cat: 'account', admin: 'Código de verificación del móvil solicitado', cliente: fijo('Código de verificación solicitado') },
  portal_movil_verificado: { cat: 'account', admin: 'Móvil verificado desde el Área de clientes', cliente: fijo('Móvil verificado') },
  portal_whatsapp_number_removed: {
    cat: 'account',
    admin: 'Número de WhatsApp eliminado desde el Área de clientes',
    cliente: fijo('Número de WhatsApp eliminado'),
  },
  whatsapp_numero_vinculado: { cat: 'account', admin: 'Número de WhatsApp vinculado', cliente: fijo('Número de WhatsApp vinculado') },
  whatsapp_numero_quitado: { cat: 'account', admin: 'Número de WhatsApp eliminado', cliente: fijo('Número de WhatsApp eliminado') },
  portal_welcome_sent: { cat: 'email', admin: 'Correo de bienvenida enviado' },
  portal_welcome_failed: { cat: 'email', admin: 'Correo de bienvenida fallido' },
  ws_api_key_created: { cat: 'account', admin: 'Clave de API creada', cliente: fijo('Clave de API creada') },
  ws_api_key_updated: { cat: 'account', admin: 'Clave de API modificada', cliente: fijo('Clave de API modificada') },
  ws_api_key_revoked: { cat: 'account', admin: 'Clave de API revocada', cliente: fijo('Clave de API revocada') },
  ws_ai_settings_updated: {
    cat: 'ai',
    admin: 'Ajustes de IA modificados',
    detalle: detalleAjustesIa,
    cliente: fijo('Ajustes de IA actualizados'),
  },
  project_ai_enabled: { cat: 'ai', admin: 'IA del proyecto activada', cliente: fijo('IA activada en un proyecto') },
  project_ai_included: { cat: 'ai', admin: 'IA del proyecto incluida en el servicio', cliente: fijo('IA de un proyecto incluida en el servicio') },
  project_ai_charged: { cat: 'ai', admin: 'IA del proyecto facturada por consumo', cliente: fijo('IA de un proyecto facturada por consumo') },
  assistant_enabled: { cat: 'ai', admin: 'Asistente con IA activado', cliente: fijo('Asistente con IA activado') },
  assistant_disabled: { cat: 'ai', admin: 'Asistente con IA desactivado', cliente: fijo('Asistente con IA desactivado') },
  assistant_limit_changed: { cat: 'ai', admin: 'Máximo de conversaciones cambiado', cliente: fijo('Máximo de conversaciones del asistente cambiado') },
  portal_assistant_limit: { cat: 'ai', admin: 'Máximo de conversaciones cambiado por el cliente', cliente: fijo('Máximo de conversaciones del asistente cambiado') },
  assistant_notice_sent: { cat: 'ai', admin: 'Aviso de uso del asistente enviado', cliente: fijo('Aviso de uso del asistente enviado') },
  assistant_notice_failed: { cat: 'ai', admin: 'Confirmación del máximo del asistente fallida' },
  assistant_service_on: { cat: 'ai', admin: 'Servicio de asistente con IA activado' },
  assistant_service_off: { cat: 'ai', admin: 'Servicio de asistente con IA desactivado' },
  assistant_error: { cat: 'ai', admin: 'Fallo en el repaso del asistente con IA' },
  assistant_month_closed: { cat: 'ai', admin: 'Conversaciones adicionales del mes cerradas' },
  project_ai_rotated: { cat: 'ai', admin: 'Clave de IA del proyecto renovada', cliente: fijo('Clave de IA de un proyecto renovada') },
  project_ai_disabled: { cat: 'ai', admin: 'IA del proyecto desactivada', cliente: fijo('IA desactivada en un proyecto') },
  subscription_created: {
    cat: 'billing',
    admin: 'Cuota creada',
    cliente: (f) => ({ title: 'Cuota añadida', ...(f.detail ? { detail: recortar(f.detail, 120) } : {}) }),
  },
  subscription_updated: { cat: 'billing', admin: 'Cuota modificada', cliente: fijo('Cuota actualizada') },
  subscription_deleted: { cat: 'billing', admin: 'Cuota cancelada', cliente: fijo('Cuota cancelada') },
  minutes_added: { cat: 'billing', admin: 'Minutos de cambios o soporte anotados' },
  minutes_deleted: { cat: 'billing', admin: 'Anotación de minutos eliminada' },
  charge_added: { cat: 'billing', admin: 'Pago único añadido' },
  charge_cancelled: { cat: 'billing', admin: 'Pago único cancelado' },
  invoice_generated: { cat: 'billing', admin: 'Borrador de factura generado' },
  invoice_created: { cat: 'billing', admin: 'Factura creada' },
  invoice_deleted: { cat: 'billing', admin: 'Factura eliminada' },
  billing_period_skipped: { cat: 'billing', admin: 'Periodo sin facturar' },
  billing_period_reopened: { cat: 'billing', admin: 'Periodo vuelto a facturar' },
  billing_exempt_changed: { cat: 'billing', admin: 'Facturación de la cuenta activada o desactivada' },
  invoice_auto_generated: { cat: 'billing', admin: 'Borrador del ciclo generado' },
  invoice_auto_issued: { cat: 'billing', admin: 'Factura emitida automáticamente' },
  invoice_updated: {
    cat: 'billing',
    admin: 'Factura modificada',
    // Se guarda el estado como en la base («paid · 108,90 €»).
    detalle: (f) => recortar((f.detail ?? '').replace(/^(draft|issued|paid|void)\b/, (e) => ESTADO_FACTURA[e] ?? e), 400),
    // El cambio a pagada o emitida ya sale de la propia factura; la anulación, no.
    cliente: (f) => (f.detail === 'void' ? { title: 'Factura anulada' } : null),
  },
  invoice_rectified: {
    cat: 'billing',
    admin: 'Factura rectificada',
    cliente: (f) => {
      const m = /^rectifica ([A-Za-z0-9._/-]{1,40})$/.exec(f.detail ?? '');
      return { title: 'Factura rectificada', ...(m ? { detail: `Rectifica la factura ${m[1]}.` } : {}) };
    },
  },
  // Al cliente se lo cuenta el propio cobro (`mapCobroRetirado`).
  invoice_payment_withdrawn: { cat: 'billing', admin: 'Cobro de una factura retirado por el banco' },
  invoice_emailed: { cat: 'email', admin: 'Factura enviada por correo', cliente: fijo('Factura enviada por correo') },
  invoice_email_failed: { cat: 'email', admin: 'Envío de factura fallido' },
  overdue_notice_confirmed: { cat: 'account', admin: 'Confirmado que el cliente conoce el impago' },
  overdue_notice_sent: { cat: 'email', admin: 'Aviso de impago enviado al cliente', cliente: fijo('Aviso de pago pendiente enviado por correo') },
  reactivated_notice_sent: { cat: 'email', admin: 'Aviso de servicio reactivado enviado al cliente', cliente: fijo('Aviso de servicio reactivado enviado por correo') },
  overdue_notice_failed: { cat: 'email', admin: 'Aviso de impago al cliente fallido' },
  portal_invoice_transfer_notice: {
    cat: 'billing',
    admin: 'Transferencia comunicada por el cliente',
    cliente: (f) => {
      const n = /^[A-Za-z0-9._/-]{1,40}$/.test(f.detail ?? '') ? f.detail : null;
      return { title: 'Has comunicado una transferencia', ...(n ? { detail: `Factura ${n}.` } : {}) };
    },
  },
  dunning_suspended: {
    cat: 'billing',
    admin: 'Servicios suspendidos por impago',
    cliente: fijo('Servicio suspendido por impago', 'La web, el correo y la IA se reactivan en cuanto se regularice el pago.'),
  },
  dunning_reactivated: {
    cat: 'billing',
    admin: 'Servicios reactivados tras el pago',
    cliente: fijo('Pago regularizado: servicios reactivados'),
  },
  dunning_cancelled: {
    cat: 'billing',
    admin: 'Servicios cancelados por impago',
    cliente: fijo('Servicios cancelados por impago', 'Ponte en contacto con nosotros para recuperarlos.'),
  },
  dunning_cancelled_paid: { cat: 'billing', admin: 'Pago recibido tras la cancelación por impago' },
  dunning_mail_suspended: { cat: 'billing', admin: 'Correo suspendido por impago', cliente: fijo('Correo suspendido por impago', 'El correo que llega se sigue recibiendo.') },
  dunning_mail_resumed: { cat: 'billing', admin: 'Correo reactivado tras el pago', cliente: fijo('Correo reactivado') },
  dunning_cut_failed: { cat: 'billing', admin: 'Suspensión o reactivación de la web o el correo pendiente de reintento' },
  renewal_reminder_sent: { cat: 'email', admin: 'Recordatorio de renovación enviado al cliente', cliente: fijo('Recordatorio de renovación enviado por correo') },
  mailbox_full_notice_sent: { cat: 'email', admin: 'Aviso de buzón casi lleno enviado al cliente', cliente: fijo('Aviso de buzón casi lleno enviado por correo') },
  renewal_reminder_failed: { cat: 'email', admin: 'Recordatorio de renovación al cliente fallido' },
  domain_transferred_in: { cat: 'billing', admin: 'Dominio trasladado a Nubimio añadido a la cuenta', cliente: fijo('Dominio trasladado a Nubimio') },
  domain_renewed: { cat: 'billing', admin: 'Dominio renovado tras el cobro', cliente: fijo('Dominio renovado') },
  domain_renewal_failed: { cat: 'billing', admin: 'Renovación del dominio fallida' },
  domain_fee_ended: { cat: 'billing', admin: 'Cuota anual del dominio terminada' },
  domain_renewal_unpaid: { cat: 'billing', admin: 'Dominio sin renovar: renovación no cobrada' },
  domain_verification_notice_sent: { cat: 'email', admin: 'Aviso para confirmar el correo del titular del dominio enviado al cliente', cliente: fijo('Aviso para confirmar el correo de tu dominio enviado') },
  domain_verification_done: { cat: 'billing', admin: 'Correo del titular del dominio confirmado', cliente: fijo('Correo del dominio confirmado') },
  domain_verification_suspended: { cat: 'billing', admin: 'Dominio con los servidores DNS cambiados por el registrador' },
  domain_dnssec_on: { cat: 'billing', admin: 'DNSSEC activado en el dominio' },
  domain_dnssec_off: { cat: 'billing', admin: 'DNSSEC desactivado en el dominio' },
  domain_dnssec_failed: { cat: 'billing', admin: 'DNSSEC retirado: el dominio no se validaba' },
  portal_dnssec_changed: { cat: 'billing', admin: 'DNSSEC cambiado desde el Área de clientes' },
  domain_autorenew_off: { cat: 'billing', admin: 'Renovación automática del dominio desactivada en el registrador' },
  domain_autorenew_on: { cat: 'billing', admin: 'Renovación automática del dominio activada en Cloudflare tras el cobro' },
  domain_transferred_out: { cat: 'billing', admin: 'Dominio trasladado a otro proveedor' },
  domain_transfer_unconfirmed_mail: { cat: 'billing', admin: 'El correo de confirmación de un traslado de dominio no se ha enviado' },
  transfer_domain_allowed: { cat: 'billing', admin: 'Traslado automático de un dominio autorizado' },
  transfer_domain_revoked: { cat: 'billing', admin: 'Autorización de traslado automático retirada' },
  domain_dns_disconnected: { cat: 'billing', admin: 'El dominio ha pasado a otra cuenta: esta deja de administrar su DNS' },
  domain_transfer_code_sent: { cat: 'billing', admin: 'Código de traslado entregado al registrador' },
  domain_transfer_status: { cat: 'billing', admin: 'Estado del traslado de un dominio en el registrador' },
  domain_transfer_closed: { cat: 'billing', admin: 'Traslado de un dominio cerrado por una persona' },
  domain_transfer_undone: { cat: 'billing', admin: 'El dominio sigue en el registrador: continúan los avisos' },
  domain_nameservers_fixed: { cat: 'billing', admin: 'Servidores de nombres del dominio corregidos en el registrador' },
  invoice_draft_replaced: { cat: 'billing', admin: 'Borrador de factura sustituido' },
  billing_cycle_error: { cat: 'billing', admin: 'Error en el ciclo de facturación' },
  // Lo que el cliente hace por su cuenta en el Área de clientes y lo mismo hecho desde el panel.
  // El detalle de estas acciones lo escribe Skyway con datos del propio cliente (su dirección, el
  // nombre de su clave), así que se puede enseñar.
  ...Object.fromEntries(
    (['portal', 'workspace'] as const).flatMap((origen) => [
      [`${origen}_mailbox_created`, { cat: 'mail', admin: 'Buzón creado', cliente: conCorreo('Buzón creado', (f) => correoDelDetalle(f)) }],
      [`${origen}_mailbox_deleted`, { cat: 'mail', admin: 'Buzón eliminado', cliente: conCorreo('Buzón eliminado', (f) => correoDelDetalle(f)) }],
      [`${origen}_mailbox_password`, { cat: 'mail', admin: 'Contraseña de un buzón cambiada', cliente: conCorreo('Contraseña de un buzón cambiada', (f) => correoDelDetalle(f)) }],
      [`${origen}_mailbox_suspended`, { cat: 'mail', admin: 'Buzón suspendido', cliente: conCorreo('Buzón suspendido', (f) => correoDelDetalle(f)) }],
      [`${origen}_mailbox_activated`, { cat: 'mail', admin: 'Buzón reactivado', cliente: conCorreo('Buzón reactivado', (f) => correoDelDetalle(f)) }],
      [`${origen}_mailbox_setup_link`, { cat: 'mail', admin: 'Enlace de configuración de un buzón creado', cliente: conCorreo('Enlace de configuración de un buzón creado', (f) => correoDelDetalle(f)) }],
      [`${origen}_alias_created`, { cat: 'mail', admin: 'Alias creado', cliente: conCorreo('Alias creado', (f) => correoDelDetalle(f)) }],
      [`${origen}_alias_deleted`, { cat: 'mail', admin: 'Alias eliminado', cliente: conCorreo('Alias eliminado', (f) => correoDelDetalle(f)) }],
    ]),
  ) as Record<string, EntradaAuditoria>,
  workspace_mail_enabled: { cat: 'mail', admin: 'Correo activado en la cuenta', cliente: fijo('Correo activado en tu cuenta') },
  mail_contracted_mailboxes: { cat: 'mail', admin: 'Buzones contratados actualizados' },
  portal_ai_key_created: {
    cat: 'ai',
    admin: 'Clave de IA creada desde el Área de clientes',
    cliente: (f) => ({ title: 'Clave de IA creada', ...(f.detail ? { detail: recortar(f.detail, 120) } : {}) }),
  },
  portal_ai_key_revoked: {
    cat: 'ai',
    admin: 'Clave de IA revocada desde el Área de clientes',
    cliente: (f) => ({ title: 'Clave de IA revocada', ...(f.detail ? { detail: recortar(f.detail, 120) } : {}) }),
  },
  portal_service_restarted: {
    cat: 'service',
    admin: 'Servicio reiniciado por el cliente',
    cliente: (f) => ({ title: 'Servicio reiniciado', ...(f.detail ? { detail: recortar(f.detail, 120) } : {}) }),
  },
  portal_hosting_key_created: { cat: 'service', admin: 'Clave de alojamiento creada por el cliente', cliente: fijo('Clave de alojamiento creada') },
  portal_hosting_key_renewed: { cat: 'service', admin: 'Clave de alojamiento renovada por el cliente', cliente: fijo('Clave de alojamiento renovada') },
  portal_hosting_key_revoked: { cat: 'service', admin: 'Clave de alojamiento revocada por el cliente', cliente: fijo('Clave de alojamiento revocada') },
  portal_domain_transfer_code: { cat: 'account', admin: 'Código de traslado del dominio solicitado por el cliente', cliente: fijo('Código de traslado del dominio solicitado') },
  portal_domain_transfer_retry: { cat: 'account', admin: 'Otro código de traslado escrito por el cliente', cliente: fijo('Código de traslado enviado de nuevo') },
  portal_domain_transfer_in: { cat: 'account', admin: 'Traslado de un dominio a Nubimio solicitado por el cliente', cliente: fijo('Traslado de un dominio a Nubimio solicitado') },
  portal_dns_created: { cat: 'account', admin: 'Registro DNS añadido por el cliente', cliente: fijo('Registro DNS añadido') },
  portal_dns_deleted: { cat: 'account', admin: 'Registro DNS eliminado por el cliente', cliente: fijo('Registro DNS eliminado') },
  portal_member_created: {
    cat: 'team',
    admin: 'Persona añadida al equipo desde el Área de clientes',
    cliente: conCorreo('Se ha añadido una persona a tu equipo', personaDelDestino),
  },
  portal_member_updated: {
    cat: 'team',
    admin: 'Accesos de una persona cambiados desde el Área de clientes',
    cliente: conCorreo('Se han cambiado los accesos de una persona de tu equipo', personaDelDestino),
  },
  portal_member_deleted: {
    cat: 'team',
    admin: 'Persona retirada del equipo desde el Área de clientes',
    cliente: fijo('Se ha retirado a una persona de tu equipo'),
  },
  portal_password_link_sent: {
    cat: 'team',
    admin: 'Enlace para crear contraseña enviado',
    cliente: conCorreo('Enlace para crear contraseña enviado', personaDelDestino),
  },
  password_link_sent: {
    cat: 'team',
    admin: 'Enlace para crear contraseña enviado',
    cliente: conCorreo('Enlace para crear contraseña enviado', personaDelDestino),
  },
  password_link_redeemed: {
    cat: 'account',
    admin: 'Contraseña creada con un enlace',
    cliente: fijo('Contraseña creada con un enlace de un solo uso'),
  },
  launch_created: { cat: 'quote', admin: 'Presupuesto creado desde «Lanzar cliente»' },
  provision_job_retried: { cat: 'service', admin: 'Activación de un servicio reintentada' },
  provision_job_cancelled: { cat: 'service', admin: 'Activación de un servicio cancelada' },
  mailway_mailbox_created: {
    cat: 'mail',
    admin: 'Buzón creado',
    cliente: conCorreo('Buzón creado', (f) => correoDelDetalle(f)),
  },
  mailway_mailbox_deleted: {
    cat: 'mail',
    admin: 'Buzón eliminado',
    cliente: conCorreo('Buzón eliminado', (f) => correoDelDetalle(f)),
  },
  mailway_mailbox_password_reset: {
    cat: 'mail',
    admin: 'Contraseña de un buzón restablecida',
    cliente: conCorreo('Contraseña de un buzón restablecida', (f) => correoDelDetalle(f)),
  },
  mailway_setup_link_created: { cat: 'mail', admin: 'Enlace de configuración creado', cliente: fijo('Enlace de configuración de un buzón creado') },
  mailway_domain_added: { cat: 'mail', admin: 'Dominio añadido al correo', cliente: fijo('Dominio añadido al correo') },
  mailway_dns_applied: { cat: 'mail', admin: 'DNS del correo aplicado' },
  mailway_linked: { cat: 'mail', admin: 'Correo vinculado' },
  mailway_unlinked: { cat: 'mail', admin: 'Correo desvinculado' },
  project_created: {
    cat: 'service',
    admin: 'Proyecto creado',
    cliente: (f) => {
      const p = f.target_id ? getProject(f.target_id) : undefined;
      return { title: 'Proyecto creado', ...(p ? { detail: recortar(p.name, 80) } : {}) };
    },
  },
  project_deleted: { cat: 'service', admin: 'Proyecto eliminado', cliente: fijo('Proyecto eliminado') },
  service_created: {
    cat: 'service',
    admin: 'Servicio creado',
    cliente: (f) => {
      const s = f.target_id ? getService(f.target_id) : undefined;
      return { title: 'Servicio creado', ...(s ? { detail: recortar(s.name, 80) } : {}) };
    },
  },
  service_deleted: { cat: 'service', admin: 'Servicio eliminado', cliente: fijo('Servicio eliminado') },
  service_deploy: {
    cat: 'service',
    admin: 'Servicio desplegado',
    cliente: (f) => {
      const s = f.target_id ? getService(f.target_id) : undefined;
      return { title: 'Servicio desplegado', ...(s ? { detail: recortar(s.name, 80) } : {}) };
    },
  },
  domain_migration_finished: { cat: 'service', admin: 'Cambio de dominio terminado' },
  domain_migration_created: { cat: 'service', admin: 'Cambio de dominio creado' },
  request_updated: { cat: 'request', admin: 'Solicitud modificada' },
  request_replied: { cat: 'request', admin: 'Solicitud contestada por correo' },
  request_deleted: { cat: 'request', admin: 'Solicitud eliminada' },
  request_image_downloaded: { cat: 'request', admin: 'Imagen de una solicitud descargada' },
  quote_deleted: { cat: 'quote', admin: 'Presupuesto eliminado' },
  quote_email_failed: { cat: 'email', admin: 'Envío de presupuesto fallido' },
  server_assigned: { cat: 'account', admin: 'Servidor de la cuenta cambiado' },
};

/**
 * Títulos de las acciones que solo ve la administración y no necesitan más que
 * un título (su categoría sale del prefijo). Toda acción que se audita tiene
 * aquí o en `ACCIONES_AUDITORIA` su texto: el nombre técnico nunca es un título
 * (lo vigila `timeline.test.ts` recorriendo las llamadas a `audit()`).
 */
export const TITULOS_ADMIN: Record<string, string> = {
  whatsapp_ajustes: 'Ajustes de WhatsApp modificados',
  whatsapp_meta_registro: 'Registro del número de WhatsApp en Meta',
  whatsapp_meta_retirada: 'Retirada del número de WhatsApp en Meta',
  whatsapp_numero_sin_vigencia: 'Número de WhatsApp desvinculado al cambiar el teléfono de la cuenta',
  whatsapp_meta_preparado: 'Conexión de WhatsApp preparada en Meta',
  whatsapp_pin: 'PIN de WhatsApp de la administración cambiado',
  whatsapp_key_created: 'Clave del bot de WhatsApp emitida',
  whatsapp_key_revoked: 'Clave del bot de WhatsApp revocada',
  sms_ajustes: 'Ajustes de la verificación por SMS modificados',
  vista_cliente: 'Cuenta abierta como la ve el cliente',
  whatsapp_responder: 'Respuesta enviada por WhatsApp',
  whatsapp_cerrar: 'Conversación de WhatsApp cerrada',
  whatsapp_estado: 'Conversación de WhatsApp: estado cambiado',
  whatsapp_mantener_abierta: 'Conversación de WhatsApp: cierre automático cambiado',
  whatsapp_recordatorio: 'Recordatorio enviado por WhatsApp',
  whatsapp_cierre_automatico: 'Conversación de WhatsApp cerrada automáticamente',
  whatsapp_nota: 'Nota interna añadida a una conversación de WhatsApp',
  whatsapp_nota_eliminada: 'Nota interna de WhatsApp eliminada',
  whatsapp_archivo_eliminado: 'Archivo de WhatsApp eliminado',
  whatsapp_mensaje_nuevo: 'Mensaje nuevo a un cliente por WhatsApp',
  whatsapp_bandeja_ajustes: 'Ajustes de la bandeja de WhatsApp modificados',
  whatsapp_respuestas_rapidas: 'Respuestas rápidas de WhatsApp modificadas',
  whatsapp_volver: 'Un cliente vuelve al asistente de WhatsApp',
  whatsapp_numero_bloqueado: 'Número de WhatsApp bloqueado por intentos de verificación',
  whatsapp_tope_numeros: 'Número de WhatsApp no vinculado: la cuenta ya tiene el máximo',
  whatsapp_codigo_tope: 'Código de verificación de WhatsApp no enviado: tope alcanzado',
  whatsapp_enlace_pago: 'Enlace de pago enviado por WhatsApp',
  whatsapp_solicitud: 'Solicitud enviada por WhatsApp',
  whatsapp_presupuesto_fallido: 'Presupuesto automático de WhatsApp no creado',
  whatsapp_aviso_transferencia: 'Transferencia notificada por WhatsApp',
  whatsapp_documento: 'Documento enviado por WhatsApp',
  whatsapp_enlace_pago_caducado: 'Enlace de pago por WhatsApp caducado',
  whatsapp_pin_bloqueado: 'PIN de WhatsApp bloqueado por intentos fallidos',
  whatsapp_vinculado: 'Correo de número de WhatsApp vinculado',
  whatsapp_codigo: 'Correo con el código de verificación de WhatsApp',
  accounting_exported: 'Contabilidad exportada',
  accounting_books_exported: 'Libros registro descargados',
  accounting_activity_updated: 'Actividad de los libros registro modificada',
  tax_deadline_filed: 'Plazo fiscal marcado como presentado',
  tax_deadline_unfiled: 'Plazo fiscal marcado como no presentado',
  tax_deadline_updated: 'Plazo fiscal modificado',
  tax_vat_period_updated: 'Régimen de IVA del calendario fiscal modificado',
  invoice_archive_created: 'Paquete anual de facturas creado',
  ai_interna_actualizada: 'Configuración de la IA interna modificada',
  ai_gateway_config_updated: 'Configuración de la IA modificada',
  ai_model_replaced: 'Modelo de IA retirado y cambiado',
  ai_model_replacement_toggled: 'Cambio automático de modelos de IA modificado',
  ai_model_replacement_undone: 'Cambio de modelo de IA deshecho',
  ai_model_price_deleted: 'Precio de un modelo de IA eliminado',
  ai_model_price_set: 'Precio de un modelo de IA fijado',
  ai_models_allowed: 'Modelos de IA permitidos',
  ai_prices_anthropic_loaded: 'Precios de Anthropic cargados',
  ai_prices_config_updated: 'Ajustes de precios de IA modificados',
  ai_prices_sync: 'Precios de IA sincronizados',
  ai_prices_synced: 'Precios de IA sincronizados',
  alert_dispatch_failed: 'Envío de un aviso fallido',
  autodeploy: 'Despliegue automático',
  backup_created: 'Copia de seguridad creada',
  backup_deleted: 'Copia de seguridad eliminada',
  backup_downloaded: 'Copia de seguridad descargada',
  backup_restored: 'Copia de seguridad restaurada',
  billing_automation_updated: 'Automatización de la facturación modificada',
  billing_email_on_issue_off: 'Envío de facturas al emitir desactivado',
  billing_profile_updated: 'Datos fiscales del emisor modificados',
  brand_mail_failed: 'Envío de un correo fallido',
  cloudflare_dns_applied: 'DNS aplicado en Cloudflare',
  cloudflare_dns_record_deleted: 'Registro DNS eliminado en Cloudflare',
  cloudflare_dns_replaced: 'Registro DNS sustituido en Cloudflare',
  cloudflare_dns_restored: 'Registro DNS restaurado en Cloudflare',
  cloudflare_proxy_disabled: 'Proxy de Cloudflare desactivado',
  cloudflare_proxy_enabled: 'Proxy de Cloudflare activado',
  cloudflare_token_removed: 'Token de Cloudflare eliminado',
  cloudflare_token_replaced: 'Token de Cloudflare sustituido',
  cloudflare_token_saved: 'Token de Cloudflare guardado',
  connector_created: 'Cuenta de GitHub conectada',
  connector_deleted: 'Cuenta de GitHub eliminada',
  copias_externas_ajustes: 'Ajustes de las copias externas cambiados',
  copias_externas_repositorios: 'Otros repositorios de las copias externas cambiados',
  copias_externas_configuracion: 'Destino de las copias externas configurado',
  copias_externas_kit_descargado: 'Kit de copias externas descargado',
  copias_externas_kit_eliminado: 'Kit de copias externas eliminado',
  copias_externas_peticion: 'Petición de copias externas enviada al servidor',
  copias_externas_segunda_contrasena: 'Segunda contraseña de las copias externas: cambio solicitado',
  copias_externas_segunda_rechazada: 'Segunda contraseña de las copias externas: contraseña de la cuenta incorrecta',
  registros_recortados: 'Registros antiguos eliminados',
  registros_recorte_activado: 'Eliminación de registros antiguos activada',
  registros_recorte_desactivado: 'Eliminación de registros antiguos desactivada',
  orden_servidor: 'Orden de actualizar o reiniciar enviada al servidor',
  contenedores_encendidos: 'Contenedores iniciados tras un reinicio',
  traefik_encendido: 'Entrada de las webs restablecida',
  cuenta_panel: 'Panel de Nubimio abierto con la cuenta',
  data_migration_canceled: 'Migración de datos cancelada',
  data_migration_started: 'Migración de datos iniciada',
  db_integrity_failed: 'Fallo de integridad de la base de datos',
  db_query: 'Consulta en la base de datos',
  deployment_ai_explained: 'Fallo de despliegue explicado con IA',
  deployment_canceled: 'Despliegue cancelado',
  domain_migration_cancelled: 'Cambio de dominio cancelado',
  domain_migration_host_mode: 'Modo de los nombres del cambio de dominio modificado',
  domain_migration_interrupted: 'Cambio de dominio interrumpido',
  domain_migration_mx_changed: 'Correo del cambio de dominio modificado',
  domain_migration_retired: 'Dominio anterior dado de baja',
  domain_migration_rolled_back: 'Vuelta al dominio anterior',
  domain_migration_service_retried: 'Servicio del cambio de dominio reintentado',
  domain_migration_switched: 'Paso al dominio nuevo',
  domain_redirects_removed: 'Redirecciones del dominio anterior retiradas',
  contrato_servicio_arrancado: 'Servicio iniciado al anular el fin del contrato',
  contrato_servicio_parado: 'Servicio detenido por el fin del contrato',
  contrato_servicio_recreado: 'Servicio desplegado de nuevo al anular el fin del contrato: faltaba su contenedor',
  dunning_error: 'Error en la gestión de impagos',
  dunning_service_recreated: 'Servicio desplegado de nuevo tras el pago: faltaba su contenedor',
  dunning_service_started: 'Servicio iniciado tras el pago',
  dunning_service_stopped: 'Servicio detenido por impago',
  file_deleted: 'Archivo eliminado',
  file_downloaded: 'Archivo descargado',
  file_mkdir: 'Carpeta creada',
  file_uploaded: 'Archivo subido',
  redes_archivo: 'Archivo para redes sociales enviado a la web',
  gestion_key_created: 'Clave de gestión del panel de Nubimio creada',
  gestion_key_revoked: 'Clave de gestión del panel de Nubimio revocada',
  captacion_key_created: 'Clave de captación creada',
  stripe_ingreso_banco: 'Ingreso de Stripe en el banco cuadrado',
  captacion_key_revoked: 'Clave de captación revocada',
  captacion_oportunidad_creada: 'Oportunidad de captación guardada',
  captacion_oportunidad_estado: 'Oportunidad de captación cambiada de estado',
  captacion_baja: 'Baja de captación registrada',
  lista_robinson_consultada: 'Consulta a la Lista Robinson',
  lista_robinson_conectada: 'Claves de la Lista Robinson guardadas',
  lista_robinson_quitada: 'Claves de la Lista Robinson eliminadas',
  envio_comercial_permiso: 'Correo a un negocio permitido',
  envio_comercial_detenido: 'Correos a negocios detenidos',
  envio_comercial_reanudado: 'Correos a negocios reanudados',
  envio_comercial_servidor: 'Servidor de correos comerciales cambiado',
  encargo_web_creado: 'Encargo web creado',
  encargo_web_etapa: 'Encargo web cambiado de etapa',
  encargo_web_control: 'Control de un encargo web anotado',
  encargo_web_conformidad: 'Conformidad del cliente con una web anotada',
  encargo_web_aprobado: 'Publicación de una web aprobada',
  encargo_web_ajustes: 'Ajustes de los encargos web cambiados',
  encargos_key_created: 'Clave de encargos creada',
  encargos_key_revoked: 'Clave de encargos revocada',
  agentes_key_created: 'Clave de los agentes creada',
  agentes_key_revoked: 'Clave de los agentes revocada',
  token_relevado: 'Token de API sustituido por la clave de los agentes: caduca en una semana',
  captacion_respondio: 'Un negocio ha respondido a la propuesta',
  captacion_automaticos_apartados: 'Correos automáticos apartados de Respuestas',
  captacion_correos_propios: 'Correos propios cerrados en Respuestas',
  captacion_aviso_propio: 'Aviso interno retirado de las respuestas pendientes',
  captacion_aviso_fallido: 'Aviso de una respuesta por correo fallido',
  captacion_respuesta_no_spam: 'Mensaje recuperado de «Spam»',
  captacion_respuesta_atendida: 'Respuesta de captación o soporte atendida',
  correo_agentes_abierto: 'Mensaje de un buzón de Nubimio abierto por un agente',
  correo_agentes_rechazado: 'Lectura o cambio de un mensaje rechazado a un agente',
  cambio_agentes_abierto: 'Petición de cambio abierta por un agente',
  cambio_agentes_rechazado: 'Lectura de una petición de cambio rechazada a un agente',
  correo_agentes_cambiado: 'Mensaje clasificado o atendido por un agente',
  correo_agentes_activado: 'Lectura del correo por los agentes activada',
  correo_agentes_desactivado: 'Lectura del correo por los agentes desactivada',
  correo_agentes_prueba: 'Copias sin datos personales probadas con la IA',
  captacion_respuesta_enviada: 'Respuesta enviada a un negocio o un cliente',
  captacion_maqueta_retirada: 'Maqueta de una propuesta cerrada retirada',
  legal_documento_guardado: 'Versión de un documento legal guardada',
  legal_cambio_avisado: 'Cambio de un documento legal avisado a los clientes',
  documento_creado: 'Documento creado',
  documento_enviado: 'Documento firmado por Nubimio y enviado al cliente',
  documento_avisado: 'Cliente avisado de un documento por firmar',
  documento_anulado: 'Documento anulado',
  documento_archivado: 'Documento archivado',
  documento_firmado_archivado: 'Documento firmado en papel o con certificado archivado',
  firma_titular_guardada: 'Firma del titular guardada',
  firma_titular_eliminada: 'Firma del titular eliminada',
  firma_automatica_autorizada: 'Firma automática autorizada',
  firma_automatica_rechazada: 'Firma automática: contraseña incorrecta',
  firma_automatica_retirada: 'Firma automática retirada',
  documento_revisado: 'Firma de un documento revisada',
  registro_proteccion_creado: 'Entrada en un registro de protección de datos',
  registro_proteccion_cambiado: 'Registro de protección de datos actualizado',
  documento_modificado: 'Notas o conservación de un documento cambiadas',
  documento_borrado: 'Borrador de un documento eliminado',
  documento_descargado: 'Documento descargado',
  recomendaciones_ajustes: 'Ajustes de las invitaciones modificados',
  recomendacion_codigo: 'Código de invitación de un presupuesto cambiado',
  recomendacion_concedida: 'Descuento por invitación concedido',
  recomendacion_descartada: 'Invitación sin descuento',
  recomendacion_anulada: 'Descuento por invitación anulado',
  recomendacion_error: 'Error al revisar una invitación',
  gasto_apuntado: 'Gasto registrado',
  gasto_anulado: 'Gasto anulado',
  gasto_justificante: 'Justificante de un gasto adjuntado',
  gasto_justificante_descargado: 'Justificante de un gasto descargado',
  gastos_exportados: 'Libro de gastos exportado',
  gastos_importados: 'Gastos importados',
  portal_document_code: 'Código de firma enviado al cliente',
  portal_document_link: 'Documento abierto con el enlace del aviso de firma',
  portal_document_downloaded: 'Documento descargado por el cliente',
  cuenta_casos: 'Casos de una cuenta cambiados',
  legal_version_adoptada: 'Versión de un documento legal leída de la web',
  legal_texto_cambiado: 'Texto de un documento legal cambiado en la web',
  legal_web_ajuste: 'Lectura de la versión legal cambiada',
  plazos_purgados: 'Datos eliminados al cumplirse su plazo de conservación',
  respuestas_conectadas: 'Buzón de respuestas conectado con Mailway',
  respuestas_desconectadas: 'Buzón de respuestas desconectado',
  github_app_created: 'Aplicación de GitHub creada',
  github_app_disconnected: 'Aplicación de GitHub desconectada',
  github_app_webhook_updated: 'Webhook de la aplicación de GitHub modificado',
  github_installation_connected: 'Instalación de GitHub conectada',
  github_installation_deleted: 'Instalación de GitHub eliminada',
  github_installation_removed: 'Instalación de GitHub retirada',
  github_installation_suspended: 'Instalación de GitHub suspendida',
  github_token_removed: 'Token de GitHub eliminado',
  import_report_deleted: 'Informe de importación eliminado',
  invoice_paid_anulada: 'Pago recibido de una factura anulada',
  invoice_paid_descuadre: 'Pago recibido con un importe distinto',
  invoice_paid_duplicado: 'Pago duplicado recibido',
  invoice_paid_huerfano: 'Pago recibido sin factura',
  stripe_refund: 'Devolución en Stripe',
  stripe_dispute: 'Reclamación de un cobro en Stripe',
  stripe_dispute_closed: 'Reclamación de un cobro cerrada sin pérdida',
  stripe_dispute_lost: 'Reclamación de un cobro perdida',
  stripe_partially_funded: 'Transferencia por menos importe del facturado',
  stripe_cash_balance: 'Dinero sin aplicar en Stripe',
  billing_qonto_set: 'Conexión con Qonto guardada',
  billing_qonto_removed: 'Conexión con Qonto quitada',
  billing_qonto_webhook: 'Aviso de Qonto activado',
  billing_qonto_read: 'Ingresos de Qonto leídos',
  qonto_transferencia_cobrada: 'Transferencia recibida en Qonto y factura cobrada',
  qonto_ingreso_ya_cobrado: 'Transferencia recibida en Qonto para una factura ya cobrada',
  qonto_ingreso_error: 'No se ha podido procesar un ingreso de Qonto',
  invoice_paid_stripe: 'Factura pagada con Stripe',
  card_saved: 'Tarjeta guardada para las renovaciones',
  card_removed: 'Tarjeta de las renovaciones eliminada',
  card_charged: 'Renovación cobrada con la tarjeta guardada',
  card_charge_failed: 'Renovación sin cobrar: el banco no la acepta o pide confirmarla',
  card_charge_held: 'Renovación que no se cobra con la tarjeta guardada',
  card_charge_error: 'Error al cobrar una renovación con la tarjeta',
  renewal_notice_sent: 'Aviso previo de la renovación enviado',
  renewal_notice_failed: 'Error al avisar de la renovación',
  portal_card_link: 'Página para guardar una tarjeta abierta',
  portal_card_removed: 'Tarjeta eliminada desde el Área de clientes',
  portal_offers_changed: 'Recomendaciones por correo cambiadas desde el Área de clientes',
  invoice_stripe_link: 'Enlace de pago de Stripe creado',
  invoice_stripe_link_expired: 'Enlace de pago de Stripe caducado',
  portal_invoice_stripe_link: 'Enlace de pago con tarjeta creado desde el Área de clientes',
  portal_invoice_stripe_link_expired: 'Enlace de pago con tarjeta caducado (Área de clientes)',
  login_blocked: 'Inicio de sesión bloqueado',
  login_failed: 'Inicio de sesión fallido',
  login_gestion: 'Inicio de sesión en el panel de Nubimio',
  recovery_failed: 'Recuperación del acceso fallida',
  login_passkey: 'Inicio de sesión con llave de acceso',
  logout: 'Cierre de sesión',
  mail_mailway_connected: 'Mailway conectado',
  mail_mailway_disconnected: 'Mailway desconectado',
  mail_settings_updated: 'Ajustes del correo saliente modificados',
  mail_test: 'Correo de prueba enviado',
  mail_draft_created: 'Correo preparado para revisar',
  mail_draft_sent: 'Correo preparado enviado',
  mail_draft_discarded: 'Correo preparado descartado',
  mailway_api_key_revoked: 'Clave de API de correo revocada',
  mailway_app_password_renewed: 'Contraseña de aplicación del correo renovada',
  mailway_app_password_revoked: 'Contraseña de aplicación del correo revocada',
  mailway_client_kept: 'Cliente de correo propio conservado',
  mailway_client_release_failed: 'Fallo al desvincular el cliente de correo',
  mailway_client_released: 'Cliente de correo desvinculado',
  mailway_client_rename_failed: 'Fallo al renombrar el cliente de correo',
  mailway_client_renamed: 'Cliente de correo renombrado',
  mailway_client_shared: 'Cliente de correo compartido con la cuenta',
  mailway_config_updated: 'Conexión con Mailway modificada',
  mailway_disconnected: 'Mailway desconectado',
  mailway_dns_undone: 'DNS del correo revertido',
  mailway_host_released: 'Nombre del correo liberado',
  mailway_invite_created: 'Invitación al correo creada',
  mailway_invite_revoked: 'Invitación al correo revocada',
  mailway_invite_viewed: 'Invitación al correo consultada',
  mailway_link_restored: 'Vínculo con el correo recuperado',
  mailway_mailbox_login_updated: 'Usuario para entrar en el correo actualizado',
  mailway_service_connected: 'Servicio conectado al correo',
  mailway_service_redeploy: 'Servicio redesplegado con el correo',
  mailway_webmail_automatico: 'Webmail automático modificado',
  mailway_webmail_created: 'Webmail de marca creado',
  mailway_webmail_dns_applied: 'DNS del webmail aplicado',
  mailway_webmail_primary: 'Webmail principal cambiado',
  network_isolation_applied: 'Aislamiento de red aplicado',
  network_isolation_changed: 'Aislamiento de red modificado',
  network_platform_projects_changed: 'Proyectos de la plataforma modificados',
  orphan_backup_deleted: 'Copia huérfana eliminada',
  orphan_volume_deleted: 'Volumen huérfano eliminado',
  plan_created: 'Plan creado',
  plan_deleted: 'Plan eliminado',
  plan_updated: 'Plan modificado',
  portal_access_failed: 'Acceso fallido al Área de clientes',
  portal_key_created: 'Clave del Área de clientes creada',
  portal_key_revoked: 'Clave del Área de clientes revocada',
  portal_settings_updated: 'Ajustes del Área de clientes modificados',
  brand_logo_updated: 'Logotipo de los correos cambiado',
  brand_logo_removed: 'Logotipo de los correos quitado (vuelve el de Nubimio)',
  portal_test_email: 'Correo de prueba del Área de clientes enviado',
  product_archived: 'Producto archivado',
  product_created: 'Producto creado',
  product_deleted: 'Producto eliminado',
  product_restored: 'Producto recuperado',
  product_updated: 'Producto modificado',
  project_deploy_all: 'Proyecto desplegado completo',
  project_updated: 'Proyecto modificado',
  project_vars_updated: 'Variables del proyecto modificadas',
  quote_settings_updated: 'Ajustes de presupuestos modificados',
  railway_import: 'Proyecto importado de Railway',
  railway_template_imported: 'Plantilla de Railway importada',
  request_email_failed: 'Aviso de una solicitud fallido',
  request_quote_created: 'Presupuesto creado desde una solicitud',
  public_mail_quote_draft: 'Borrador de correo creado desde una solicitud pública',
  server_created: 'Servidor añadido',
  server_deleted: 'Servidor eliminado',
  server_down: 'Servidor sin respuesta',
  server_ip_repointed: 'IP del servidor y DNS cambiados tras restaurar',
  server_dns_moved: 'DNS cambiado por el traslado a otro servidor',
  project_moved_out: 'Proyecto trasladado a otro servidor',
  project_moved_in: 'Proyecto recibido de otro servidor',
  project_reopened: 'Proyecto en marcha en este servidor',
  server_dns_restored: 'Cambio de DNS deshecho',
  server_recovered: 'Servidor recuperado',
  server_started: 'Skyway iniciado',
  server_updated: 'Servidor modificado',
  service_env_imported: 'Variables del servicio importadas',
  service_env_replaced: 'Variables sustituidas en el cambio de dominio',
  service_env_updated: 'Variables del servicio modificadas',
  service_exec: 'Orden ejecutada en el servicio',
  service_fix_applied: 'Corrección aplicada al servicio',
  service_git_origin: 'Repositorio del servicio cambiado',
  service_integrations_applied: 'Integraciones del servicio aplicadas',
  service_restart: 'Servicio reiniciado',
  service_rollback: 'Servicio devuelto a un despliegue anterior',
  service_shares_cleared: 'Comparticiones de red retiradas',
  service_shares_updated: 'Comparticiones de red modificadas',
  service_start: 'Servicio iniciado',
  service_stop: 'Servicio detenido',
  service_stop_command: 'Orden de parada del servicio modificada',
  servidor_activado: 'Servidor activado',
  servidor_en_espera: 'Servidor en espera',
  service_updated: 'Servicio modificado',
  service_ports: 'Puertos públicos cambiados',
  service_analitica: 'Analítica completa de una web cambiada',
  service_prueba_cookies: 'Registro del permiso de cookies de una web cambiado',
  prueba_cookies_consultada: 'Prueba de un permiso de cookies consultada',
  service_resenas: 'Reseñas de Google de una web cambiadas',
  resenas_clave_guardada: 'Clave de Google Maps guardada',
  resenas_clave_eliminada: 'Clave de Google Maps eliminada',
  pruebas_cookies_borradas: 'Pruebas de permisos de cookies eliminadas al terminar la cuenta',
  analitica_descargada: 'Visitas de una web descargadas',
  analitica_visitante_consultado: 'Datos de un visitante consultados',
  analitica_visitante_borrado: 'Recorridos de un visitante eliminados',
  sessions_rotated: 'Sesiones cerradas',
  price_lowered: 'Cobro reducido',
  settings_updated: 'Ajustes modificados',
  setting_encrypted: 'Clave de Ajustes cifrada',
  setup: 'Instalación inicial',
  site_access_created: 'Acceso a la web creado',
  site_access_revoked: 'Acceso a la web revocado',
  site_access_rotated: 'Acceso a la web renovado',
  site_risk_accepted: 'Aviso de riesgo de los archivos de la web aceptado',
  site_restored: 'Web devuelta a una copia anterior',
  site_folder_created: 'Carpeta de la web creada',
  site_copied: 'Archivo de la web copiado',
  site_deleted: 'Archivo de la web eliminado',
  site_downloaded: 'Web descargada',
  site_moved: 'Archivo de la web movido',
  site_published: 'Web publicada',
  site_uploaded: 'Archivo de la web subido',
  site_zip_uploaded: 'Web subida en un ZIP',
  smtp_tested: 'Correo saliente probado',
  sso_failed: 'Acceso de un solo uso fallido',
  stack_created: 'Conjunto de servicios creado',
  status_page_rotated: 'Enlace de la página de estado renovado',
  status_page_updated: 'Página de estado modificada',
  swap_leftovers_cleaned: 'Restos de un cambio de versión eliminados',
  system_backup_created: 'Copia del sistema creada',
  system_backup_deleted: 'Copia del sistema eliminada',
  system_backup_downloaded: 'Copia del sistema descargada',
  system_prune: 'Limpieza del sistema',
  cache_compilacion_podada: 'Caché de compilación podada',
  token_created: 'Token de API creado',
  token_deleted: 'Token de API eliminado',
  usage_ingested: 'Consumo registrado',
  webhook_push: 'Envío de GitHub recibido',
  workspace_deleted: 'Cuenta eliminada',
  ws_ai_billing_mode_set: 'Cobro por modelo activado en la IA de la cuenta',
  ws_ai_enabled: 'IA activada en la cuenta',
  ws_api_key_block: 'Clave de API bloqueada',
  ws_api_key_unblock: 'Clave de API desbloqueada',
  // Las que la actividad toma de otra fuente (`ACCIONES_CUBIERTAS`), por si se consultan sueltas.
  quote_created: 'Presupuesto creado',
  quote_updated: 'Presupuesto modificado',
  quote_sent: 'Presupuesto enviado',
  quote_accepted: 'Presupuesto aceptado',
  quote_accepted_admin: 'Presupuesto aceptado por la administración',
  quote_recurring_activated: 'Servicios y cuotas del presupuesto iniciados',
  quote_paid: 'Presupuesto pagado',
  quote_cancelled: 'Presupuesto cancelado',
  quote_unpaid_cancelled: 'Pedido cancelado por falta de pago',
  quote_unpaid_cancel_error: 'Cancelación de un pedido sin pago fallida',
  quote_duplicated: 'Presupuesto duplicado',
  quote_balance_invoice: 'Factura del resto del presupuesto creada',
  portal_quote_accepted: 'Presupuesto aceptado desde el Área de clientes',
  portal_quote_rejected: 'Presupuesto rechazado desde el Área de clientes',
  portal_quote_comment: 'Comentario en un presupuesto desde el Área de clientes',
  portal_quote_codigo: 'Código de invitación escrito en un presupuesto',
  portal_quote_transfer_notice: 'Transferencia de un presupuesto comunicada',
  portal_request_created: 'Solicitud enviada desde el Área de clientes',
  portal_request_image: 'Imagen añadida a una solicitud',
  portal_upgrade_requested: 'Ampliación solicitada desde el Área de clientes',
  provision_done: 'Servicio activado',
  provision_failed: 'Fallo al activar un servicio',
  // Alta automática de la web y compra de dominios.
  alta_web_reintentar: 'Alta de la web reintentada',
  alta_web_revisada: 'Web del alta revisada antes de publicarla',
  alta_web_maqueta: 'Maqueta de un alta asignada o cambiada',
  alta_web_cancelar: 'Alta de la web cancelada',
  alta_web_primeros_pasos: 'Envío del correo de primeros pasos cambiado',
  alta_web_codigo_traslado: 'Código de traslado del dominio enviado al titular',
  alta_web_contenidos_recibidos: 'Fotografías del alta recibidas por otra vía',
  alta_web_contenido_descargado: 'Archivo del cliente descargado para su web',
  alta_web_contenido_visto: 'Fotografía del cliente vista en el panel',
  alta_tienda_cuota: 'Cuenta ampliada para la tienda contratada',
  portal_contenido_eliminado: 'El cliente ha eliminado un archivo de su web',
  stripe_test_accounts: 'Cuentas de prueba de Stripe cambiadas',
  stripe_sesion_cerrada: 'Enlace de pago cerrado',
  stripe_sesion_sin_cerrar: 'No se ha podido cerrar el enlace de pago',
  invoice_paid_prueba: 'Pago de prueba sin registrar como cobro',
  stripe_aviso_otro_modo: 'Aviso de Stripe de otro modo, sin aplicar',
  stripe_cliente_fallido: 'No se ha podido crear el cliente de Stripe para la transferencia',
  registrador_ajustes: 'Ajustes de la compra de dominios cambiados',
  remitente_ajustes: 'Datos del remitente cambiados',
};

/** Título de una acción para la administración; nunca su nombre técnico. */
export function tituloAccion(action: string): string {
  return ACCIONES_AUDITORIA[action]?.admin ?? TITULOS_ADMIN[action] ?? 'Acción registrada';
}

/**
 * Acciones que ya cuentan otras fuentes (eventos del presupuesto, solicitudes):
 * se omiten de la auditoría para no pintar lo mismo dos veces.
 */
const ACCIONES_CUBIERTAS = [
  'quote_created',
  'quote_updated',
  'quote_sent',
  'quote_accepted',
  'quote_accepted_admin',
  'quote_recurring_activated',
  'quote_paid',
  'quote_cancelled',
  'quote_duplicated',
  'quote_balance_invoice',
  'portal_quote_accepted',
  'portal_quote_rejected',
  'portal_quote_comment',
  'portal_quote_codigo',
  'portal_quote_transfer_notice',
  'portal_request_created',
  // La solicitud de ampliación ya sale por «solicitudes»; las activaciones, por `provision_jobs`;
  // y la factura automática, por «facturas».
  'portal_upgrade_requested',
  'provision_done',
  'provision_failed',
  'invoice_auto_issued',
];

const ACCIONES_CLIENTE = Object.keys(ACCIONES_AUDITORIA).filter((a) => ACCIONES_AUDITORIA[a].cliente);

/** Categoría de una acción que no está en el catálogo (solo la ve la administración). */
function categoriaPorPrefijo(action: string): TimelineCategory {
  if (/^(quote|portal_quote)_/.test(action)) return 'quote';
  if (/^(invoice|subscription|charge|dunning|billing|portal_invoice)_/.test(action)) return 'billing';
  if (/^mailway_/.test(action)) return 'mail';
  if (/^(ai_|ws_ai)/.test(action)) return 'ai';
  if (/^(request|portal_request)_/.test(action)) return 'request';
  if (/^(workspace_member|user_)/.test(action)) return 'team';
  if (/^(service|project|site|domain|backup|deploy|autodeploy|file_)/.test(action)) return 'service';
  return 'account';
}

function linkDeAuditoria(f: FilaAuditoria): TimelineLink | undefined {
  if (!f.target_id) return undefined;
  if (f.target_type === 'quote' || f.target_type === 'invoice' || f.target_type === 'request' || f.target_type === 'project') {
    return { type: f.target_type, id: f.target_id };
  }
  return undefined;
}

/**
 * `portalAudit` añade « · IP del cliente <ip>» al detalle. La IP es para la
 * administración: lo que ve el cliente sale siempre sin ella, sea cual sea la
 * acción (también las que se añadan después).
 */
export function sinIpDelCliente(detalle: string | null): string | null {
  if (detalle === null) return null;
  return detalle.replace(/(?:\s*·\s*)?IP del cliente \S+/g, '').trim();
}

function mapAuditoria(raw: Fila, c: Contexto): Mapeado | null {
  const f = raw as unknown as FilaAuditoria;
  // Para el texto del cliente, el detalle sin la IP.
  const fc: FilaAuditoria = { ...f, detail: sinIpDelCliente(f.detail) };
  const entrada = ACCIONES_AUDITORIA[f.action];
  const link = linkDeAuditoria(f);
  const base = {
    category: entrada?.cat ?? categoriaPorPrefijo(f.action),
    ...(link ? { link } : {}),
    admin: { title: tituloAccion(f.action), detail: entrada?.detalle ? entrada.detalle(f) : recortar(f.detail, 400), actor: f.actor },
  };
  if (c.audience === 'admin') {
    // Sin la lista blanca a mano: para la administración el texto del cliente solo decide `internal`.
    const cliente = entrada?.cliente ? entrada.cliente(fc, c) : null;
    return { ...base, cliente };
  }
  const cliente = entrada?.cliente ? entrada.cliente(fc, c) : null;
  return cliente ? { ...base, cliente } : null;
}

// ---------------------------------------------------------------------------
// Eventos de presupuestos
// ---------------------------------------------------------------------------

/** Tipos de evento de presupuesto que ve el cliente (el resto es interno). */
const EVENTOS_PRESUPUESTO_CLIENTE = ['sent', 'resent', 'viewed', 'accepted', 'rejected', 'comment', 'transfer_notified', 'recurring_activated', 'paid', 'expired'];

const ETIQUETA_EVENTO_PRESUPUESTO: Record<string, (n: string) => string> = {
  created: (n) => `Presupuesto ${n} creado`,
  updated: (n) => `Presupuesto ${n} modificado sin enviar`,
  sent: (n) => `Presupuesto ${n} enviado`,
  resent: (n) => `Presupuesto ${n} reenviado`,
  emailed: (n) => `Correo del presupuesto ${n} enviado`,
  viewed: (n) => `Presupuesto ${n} visto por el cliente`,
  accepted: (n) => `Presupuesto ${n} aceptado`,
  rejected: (n) => `Presupuesto ${n} rechazado`,
  comment: (n) => `Comentario del cliente en el presupuesto ${n}`,
  transfer_notified: (n) => `Transferencia comunicada en el presupuesto ${n}`,
  recurring_activated: (n) => `Servicios y cuotas del presupuesto ${n} iniciados`,
  paid: (n) => `Presupuesto ${n} pagado`,
  cancelled: (n) => `Presupuesto ${n} cancelado`,
  expired: (n) => `Presupuesto ${n} caducado`,
  reminder: (n) => `Recordatorio del presupuesto ${n}`,
  payment_reminder: (n) => `Recordatorio de pago del presupuesto ${n}`,
  start_failed: (n) => `Servicios del presupuesto ${n} sin iniciar`,
  confirmation_failed: (n) => `Confirmación del presupuesto ${n} sin enviar`,
  duplicated: (n) => `Presupuesto ${n} duplicado`,
  deposit_invoice: (n) => `Borrador de factura del presupuesto ${n}`,
  balance_invoice: (n) => `Borrador de factura del resto del presupuesto ${n}`,
  invoice_issued: (n) => `Factura emitida desde el presupuesto ${n}`,
  note: (n) => `Nota interna en el presupuesto ${n}`,
  provision: (n) => `Servicios del presupuesto ${n}`,
};

const CLIENTE_EVENTO_PRESUPUESTO: Record<string, (n: string) => string> = {
  sent: (n) => `Presupuesto ${n} enviado`,
  resent: (n) => `Presupuesto ${n} actualizado y reenviado`,
  viewed: (n) => `Presupuesto ${n} consultado`,
  accepted: (n) => `Presupuesto ${n} aceptado`,
  rejected: (n) => `Presupuesto ${n} rechazado`,
  comment: (n) => `Comentario en el presupuesto ${n}`,
  transfer_notified: (n) => `Transferencia del presupuesto ${n} comunicada`,
  // Se registra al cobrar: la web o el correo aún pueden tardar en estar activos.
  recurring_activated: (n) => `Hemos empezado a preparar los servicios del presupuesto ${n}`,
  paid: (n) => `Presupuesto ${n} pagado`,
  expired: (n) => `Presupuesto ${n} caducado`,
};

function mapEventoPresupuesto(f: Fila): Mapeado {
  const tipo = texto(f.type);
  const numero = texto(f.q_number) || 'sin número';
  const actor = texto(f.actor);
  // `admin:correo` es la marca interna de quien actúa desde el panel: se enseña solo el correo.
  const actorVisible = actor.replace(/^admin:/, '');
  const mensaje = recortar(f.message, 400);
  const etiqueta = ETIQUETA_EVENTO_PRESUPUESTO[tipo];
  const paraCliente = CLIENTE_EVENTO_PRESUPUESTO[tipo];
  let cliente: ParaCliente | null = null;
  if (paraCliente) {
    // El texto de un comentario o de un rechazo es del propio cliente; el de una
    // respuesta de la administración no se copia.
    const suyo = (tipo === 'comment' || tipo === 'rejected') && actor.startsWith('cliente');
    const detalle = suyo ? recortar(f.message, 300) : tipo === 'sent' || tipo === 'resent' ? recortar(f.q_title, 120) : '';
    cliente = { title: paraCliente(numero), ...(detalle ? { detail: detalle } : {}) };
  }
  return {
    category: tipo === 'paid' || tipo === 'recurring_activated' ? 'billing' : 'quote',
    link: { type: 'quote', id: texto(f.quote_id) },
    admin: { title: etiqueta ? etiqueta(numero) : `Presupuesto ${numero}: evento registrado`, detail: mensaje, actor: actorVisible },
    cliente,
  };
}

// ---------------------------------------------------------------------------
// Facturas, solicitudes, correos y trabajos
// ---------------------------------------------------------------------------

function mapFactura(evento: 'issued' | 'paid') {
  return (f: Fila): Mapeado => {
    const numero = texto(f.number) || 'sin número';
    const rectificativa = f.invoice_type === 'rectificativa';
    const nombre = rectificativa ? `Factura rectificativa ${numero}` : `Factura ${numero}`;
    const importe = dinero(num(f.total_cents), texto(f.currency));
    const title = `${nombre} ${evento === 'issued' ? 'emitida' : 'pagada'}`;
    const detail = `Importe: ${importe}`;
    return {
      category: 'billing',
      link: { type: 'invoice', id: texto(f.id) },
      admin: { title, detail, actor: 'sistema' },
      cliente: { title, detail },
    };
  };
}

/** El cobro que tuvo una factura y su retirada: al volver a estar pendiente, la propia factura ya no los recuerda. */
function mapCobroRetirado(evento: 'paid' | 'withdrawn') {
  return (f: Fila): Mapeado => {
    const numero = texto(f.number) || 'sin número';
    const title = evento === 'paid' ? `Factura ${numero} pagada` : `Pago de la factura ${numero} devuelto por el banco`;
    const detail = `Importe: ${dinero(num(f.importe_cents), texto(f.currency))}`;
    return {
      category: 'billing',
      link: { type: 'invoice', id: texto(f.invoice_id) },
      admin: { title, detail, actor: 'sistema' },
      cliente: { title, detail },
    };
  };
}

const TITULO_SOLICITUD: Record<string, string> = {
  quote: 'Solicitud de presupuesto enviada',
  change: 'Solicitud de cambio enviada',
  support: 'Consulta de soporte enviada',
  other: 'Mensaje enviado',
};

const TITULO_SOLICITUD_ADMIN: Record<string, string> = {
  quote: 'Solicitud de presupuesto recibida',
  change: 'Solicitud de cambio recibida',
  support: 'Consulta de soporte recibida',
  other: 'Mensaje recibido',
};

function mapSolicitud(f: Fila): Mapeado {
  const kind = texto(f.kind);
  const asunto = recortar(f.subject, 160);
  const title = TITULO_SOLICITUD[kind] ?? 'Solicitud enviada';
  return {
    category: 'request',
    link: { type: 'request', id: texto(f.id) },
    admin: { title: TITULO_SOLICITUD_ADMIN[kind] ?? 'Solicitud recibida', detail: asunto, actor: recortar(f.email, 120) || 'cliente' },
    cliente: texto(f.source) === 'admin' ? null : { title, ...(asunto ? { detail: asunto } : {}) },
  };
}

/**
 * Tipos de correo que se le cuentan al cliente (los de `kind` de `mail_log`).
 * Los avisos a la administración (`admin_notice`, `admin_*`) nunca.
 */
const RE_CORREO_CLIENTE = /^(quote|invoice|welcome|access|portal_access|request|password|invite|team|ai_key|mail|services_active|legal)(_[a-z_]*)?$/;

/**
 * Qué es cada tipo de correo de `mail_log` (el `kind` que pasa cada envío a
 * `sendBrandMail`/`deliverMail`). El código nunca se enseña: un tipo sin texto
 * se queda en «Correo enviado» a secas.
 */
export const TIPO_CORREO: Record<string, string> = {
  quote: 'presupuesto',
  quote_accepted: 'presupuesto aceptado',
  legal_change: 'aviso de cambio en el contrato de protección de datos o las condiciones',
  legal_sign: 'documento para firmar',
  legal_code: 'código para firmar',
  legal_copy: 'copia del documento firmado',
  quote_reminder: 'recordatorio de presupuesto',
  quote_payment_reminder: 'recordatorio de pago',
  invoice: 'factura',
  invoice_paid: 'confirmación de un pago',
  invoice_overdue: 'aviso de pago pendiente',
  renewal_notice: 'aviso previo de la renovación',
  card_charge_failed: 'renovación sin cobrar con la tarjeta',
  access_export: 'copia de tus datos lista',
  legal_fin_contrato: 'aviso de fin de los servicios',
  legal_fin_previsto: 'fecha de fin de los servicios',
  legal_fin_anulado: 'fin de los servicios anulado',
  legal_supresion: 'certificado de supresión',
  renewal_reminder: 'recordatorio de renovación',
  mailbox_full: 'aviso de buzón casi lleno',
  welcome: 'bienvenida',
  services_active: 'servicios activos',
  ai_key: 'clave de IA',
  ai_model_change: 'cambio del modelo de IA',
  access_alojamiento: 'clave de alojamiento',
  domain_transfer_ready: 'dominio preparado para el traslado',
  domain_transfer_dns_deadline: 'plazo para cambiar los servidores DNS',
  domain_transfer_dns_removed: 'servidores DNS retirados',
  domain_transfer_code_needed: 'código de traslado por escribir',
  domain_transfer_waiting: 'comprobación del código de traslado',
  domain_transfer_requested: 'traslado de dominio pedido',
  domain_transfer_code_rejected: 'código de traslado no válido',
  domain_transfer_code_notice: 'aviso de código de traslado solicitado',
  domain_transferred_in: 'dominio trasladado a Nubimio',
  domain_verification: 'confirmación del correo de un dominio',
  domain_transfer_failed: 'traslado de dominio sin completar',
  access_traslado: 'código de traslado del dominio',
  assistant_usage: 'uso del asistente con IA',
  invite: 'invitación al panel',
  site_access: 'contraseña de SFTP',
  password: 'restablecer la contraseña',
  portal_access: 'acceso al Área de clientes',
  admin_notice: 'aviso a la administración',
  request_ack: 'solicitud recibida',
  request_area: 'solicitud recibida desde el Área',
  request_done: 'solicitud resuelta',
  test: 'correo de prueba',
  alta_web: 'alta de la web',
  request_whatsapp: 'solicitud recibida por WhatsApp',
  whatsapp_codigo: 'código de verificación de WhatsApp',
  whatsapp_vinculado: 'número de WhatsApp vinculado',
};

export function tituloCorreo(kind: string, enviado: boolean): string {
  const tipo = TIPO_CORREO[kind];
  const base = enviado ? 'Correo enviado' : 'Envío de correo fallido';
  return tipo ? `${base}: ${tipo}` : base;
}

function mapCorreo(f: Fila): Mapeado {
  const kind = texto(f.kind);
  const enviado = texto(f.status) === 'sent';
  const asunto = recortar(f.subject, 160);
  const admin = {
    title: tituloCorreo(kind, enviado),
    detail: [recortar(f.to_addr, 120), asunto, enviado || !f.error ? '' : recortar(motivoDeEnvio(texto(f.error)), 200)].filter(Boolean).join(' · '),
    actor: 'sistema',
  };
  const visible = enviado && RE_CORREO_CLIENTE.test(kind);
  return {
    category: 'email',
    admin,
    cliente: visible ? { title: 'Te hemos enviado un correo', ...(asunto ? { detail: asunto } : {}) } : null,
  };
}

function etiquetaTrabajo(payload: unknown): string {
  const p = safeParse<{ label?: unknown } | null>(texto(payload), null);
  return recortar(p && typeof p === 'object' ? p.label : '', 120);
}

function mapTrabajoHecho(f: Fila): Mapeado {
  const label = etiquetaTrabajo(f.payload);
  // Una web, un dominio o unos buzones terminan su trabajo al abrir el alta, no al
  // estar activos; y el correo que los acompaña no sirve hasta que esta acaba.
  const kind = texto(f.kind);
  const enCurso = KINDS_DEL_ALTA.has(kind) || (kind === 'mail' && !!f.con_alta);
  const title = enCurso ? 'Servicio en preparación' : 'Servicio activado';
  return {
    category: 'service',
    ...(f.quote_id ? { link: { type: 'quote' as const, id: texto(f.quote_id) } } : {}),
    admin: { title, detail: label, actor: 'sistema' },
    cliente: { title, ...(label ? { detail: label } : {}) },
  };
}

function mapTrabajoFallido(f: Fila): Mapeado {
  const label = etiquetaTrabajo(f.payload);
  return {
    category: 'service',
    ...(f.quote_id ? { link: { type: 'quote' as const, id: texto(f.quote_id) } } : {}),
    admin: {
      title: 'Fallo al activar un servicio',
      detail: [label, recortar(f.last_error, 300)].filter(Boolean).join(': '),
      actor: 'sistema',
    },
    cliente: null,
  };
}

// ---------------------------------------------------------------------------
// Fuentes y fusión
// ---------------------------------------------------------------------------

interface Fuente {
  /** Prefijo del id de sus elementos (los ids de dos tablas podrían coincidir). */
  prefix: string;
  select: string;
  from: string;
  where: string;
  params: unknown[];
  /** Expresión de la fecha y columna del id (con su alias de tabla). */
  ts: string;
  idCol: string;
  /** Tabla opcional creada por otra pieza: si falla la consulta, se omite. */
  opcional?: boolean;
  map: (row: Fila, c: Contexto) => Mapeado | null;
}

function existeTabla(nombre: string): boolean {
  return !!negocioGet("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", nombre);
}

function marcas(n: number): string {
  return Array(n).fill('?').join(', ');
}

function fuentes(workspaceId: string, c: Contexto): Fuente[] {
  const cliente = c.audience === 'client';
  const lista: Fuente[] = [];

  const excluidas = [...ACCIONES_CUBIERTAS, ...(c.hayMailLog ? ['invoice_emailed', 'invoice_email_failed', 'overdue_notice_sent', 'overdue_notice_failed', 'reactivated_notice_sent', 'renewal_reminder_sent', 'renewal_reminder_failed', 'mailbox_full_notice_sent'] : [])];
  lista.push({
    prefix: '',
    select: 'a.id, a.ts, a.actor, a.action, a.target_type, a.target_id, a.detail',
    from: 'audit_log a',
    where: cliente
      ? `a.workspace_id = ? AND a.action IN (${marcas(ACCIONES_CLIENTE.length)})`
      : `a.workspace_id = ? AND a.action NOT IN (${marcas(excluidas.length)})`,
    params: [workspaceId, ...(cliente ? ACCIONES_CLIENTE : excluidas)],
    ts: 'a.ts',
    idCol: 'a.id',
    map: mapAuditoria,
  });

  lista.push({
    prefix: '',
    select: 'e.id, e.ts, e.type, e.actor, e.message, q.id AS quote_id, q.number AS q_number, q.title AS q_title',
    from: 'quote_events e JOIN quotes q ON q.id = e.quote_id',
    where: cliente
      ? `q.workspace_id = ? AND q.version >= 1 AND q.status NOT IN ('draft', 'cancelled') AND e.type IN (${marcas(EVENTOS_PRESUPUESTO_CLIENTE.length)})`
      : 'q.workspace_id = ?',
    params: cliente ? [workspaceId, ...EVENTOS_PRESUPUESTO_CLIENTE] : [workspaceId],
    ts: 'e.ts',
    idCol: 'e.id',
    map: mapEventoPresupuesto,
  });

  for (const [evento, columna] of [
    ['issued', 'issued_at'],
    ['paid', 'paid_at'],
  ] as const) {
    lista.push({
      prefix: evento === 'issued' ? 'inv-e:' : 'inv-p:',
      select: 'i.id, i.number, i.total_cents, i.currency, i.invoice_type',
      from: 'workspace_invoices i',
      where: `i.workspace_id = ? AND i.status != 'draft' AND i.${columna} IS NOT NULL`,
      params: [workspaceId],
      ts: `i.${columna}`,
      idCol: 'i.id',
      map: mapFactura(evento),
    });
  }
  for (const [evento, columna] of [
    ['paid', 'cobrado_at'],
    ['withdrawn', 'retirado_at'],
  ] as const) {
    lista.push({
      prefix: evento === 'paid' ? 'cr-p:' : 'cr-r:',
      select: 'c.id, c.invoice_id, c.importe_cents, i.number, i.currency',
      from: 'cobros_retirados c JOIN workspace_invoices i ON i.id = c.invoice_id',
      where: 'c.workspace_id = ?',
      params: [workspaceId],
      ts: `c.${columna}`,
      idCol: 'c.id',
      map: mapCobroRetirado(evento),
    });
  }

  lista.push({
    prefix: 'req:',
    select: 'r.id, r.kind, r.subject, r.source, r.email',
    from: 'requests r',
    where: cliente ? "r.workspace_id = ? AND r.source IN ('web_form', 'portal')" : 'r.workspace_id = ?',
    params: [workspaceId],
    ts: 'r.created_at',
    idCol: 'r.id',
    map: mapSolicitud,
  });

  if (c.hayMailLog) {
    lista.push({
      prefix: 'mail:',
      select: 'm.id, m.kind, m.to_addr, m.subject, m.status, m.error',
      from: 'mail_log m',
      where: cliente ? "m.workspace_id = ? AND m.status = 'sent' AND m.kind NOT LIKE 'admin%'" : 'm.workspace_id = ?',
      params: [workspaceId],
      ts: 'm.ts',
      idCol: 'm.id',
      opcional: true,
      map: mapCorreo,
    });
  }

  if (existeTabla('provision_jobs')) {
    lista.push({
      prefix: 'job-ok:',
      select: `j.id, j.quote_id, j.payload, j.kind, EXISTS (SELECT 1 FROM provision_jobs a WHERE a.workspace_id = j.workspace_id AND a.quote_id = j.quote_id AND a.kind IN (${[...KINDS_DEL_ALTA].map((k) => `'${k}'`).join(', ')})) AS con_alta`,
      from: 'provision_jobs j',
      where: "j.workspace_id = ? AND j.status = 'done' AND j.done_at IS NOT NULL",
      params: [workspaceId],
      ts: 'j.done_at',
      idCol: 'j.id',
      opcional: true,
      map: mapTrabajoHecho,
    });
    if (!cliente) {
      lista.push({
        prefix: 'job-ko:',
        select: 'j.id, j.quote_id, j.payload, j.last_error',
        from: 'provision_jobs j',
        where: "j.workspace_id = ? AND j.status = 'failed'",
        params: [workspaceId],
        ts: 'j.created_at',
        idCol: 'j.id',
        opcional: true,
        map: mapTrabajoFallido,
      });
    }
  }
  return lista;
}

interface Clave {
  ts: number;
  id: string;
}

/** ¿`a` va antes que `b` (más reciente primero; a igual fecha, el id mayor)? */
function antes(a: Clave, b: Clave): boolean {
  return a.ts > b.ts || (a.ts === b.ts && a.id > b.id);
}

function leerCursor(before: string | null | undefined): Clave | null {
  if (!before) return null;
  const m = /^(\d{1,16})(?:\.(.*))?$/.exec(before);
  if (!m) return null;
  return { ts: Number(m[1]), id: m[2] ?? '' };
}

const cursorDe = (k: Clave): string => `${k.ts}.${k.id}`;

/** Filas de una fuente por debajo del cursor (exclusivo), más recientes primero. */
function consultar(f: Fuente, bound: Clave | null, tope: number): Fila[] {
  const cursor = bound ? ` AND (${f.ts} < ? OR (${f.ts} = ? AND (? || ${f.idCol}) < ?))` : '';
  const sql =
    `SELECT ${f.select}, ${f.ts} AS _ts, ${f.idCol} AS _id FROM ${f.from} WHERE ${f.where}${cursor} ` +
    `ORDER BY ${f.ts} DESC, ${f.idCol} DESC LIMIT ?`;
  const params = [...f.params, ...(bound ? [bound.ts, bound.ts, f.prefix, bound.id] : []), tope];
  try {
    return negocioAll<Fila>(sql, ...params);
  } catch (err) {
    // Una tabla ajena con otra forma no debe tumbar la línea de tiempo.
    if (f.opcional) return [];
    throw err;
  }
}

const MAX_RONDAS = 50;

/**
 * La línea de tiempo de una cuenta, de la más reciente a la más antigua, con
 * paginación por cursor (`before`) estable: un elemento no se repite ni se salta
 * aunque varios compartan fecha, porque el orden total es (fecha, id).
 *
 * Cada fuente aporta como mucho `limit + 1` filas por ronda. Una fuente que
 * llena su tope puede tener más filas por debajo de la última que dio; por eso
 * solo se aceptan, en cada ronda, los elementos hasta la más reciente de esas
 * últimas (el «horizonte»), y si no bastan se pide otra ronda por debajo de él.
 */
export function workspaceTimeline(workspaceId: string, opts: TimelineOptions): TimelinePage {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? TIMELINE_DEFAULT_LIMIT), 1), TIMELINE_MAX_LIMIT);
  const equipo = new Map<string, UserRow>();
  for (const u of listWorkspaceUsers(workspaceId)) {
    if (u.role === 'owner' || u.role === 'member') equipo.set(u.email.toLowerCase(), u);
  }
  const c: Contexto = {
    audience: opts.audience,
    viewer: opts.viewer ?? null,
    marca: brandName(),
    equipo,
    hayMailLog: existeTabla('mail_log'),
  };
  const lista = fuentes(workspaceId, c);
  const tope = limit + 1;

  let bound = leerCursor(opts.before);
  const acumulados: TimelineItem[] = [];
  let pendiente = false;

  for (let ronda = 0; ronda < MAX_RONDAS; ronda++) {
    let horizonte: Clave | null = null;
    const nuevos: TimelineItem[] = [];
    for (const f of lista) {
      const filas = consultar(f, bound, tope);
      if (filas.length >= tope) {
        const ultima = filas[filas.length - 1];
        const k: Clave = { ts: num(ultima._ts), id: f.prefix + texto(ultima._id) };
        if (!horizonte || antes(k, horizonte)) horizonte = k;
      }
      for (const fila of filas) {
        const m = f.map(fila, c);
        if (!m) continue;
        const interno = m.cliente === null;
        if (c.audience === 'client' && interno) continue;
        const cliente = m.cliente;
        nuevos.push({
          id: f.prefix + texto(fila._id),
          ts: num(fila._ts),
          category: m.category,
          title: c.audience === 'client' && cliente ? cliente.title : m.admin.title,
          detail: c.audience === 'client' && cliente ? (cliente.detail ?? '') : m.admin.detail,
          actor: c.audience === 'client' ? actorCliente(texto(fila.actor), c) : m.admin.actor,
          internal: interno,
          ...(m.link ? { link: m.link } : {}),
        });
      }
    }
    const h = horizonte;
    const validos = h ? nuevos.filter((it) => !antes(h, it)) : nuevos;
    acumulados.push(...validos);
    if (!h) {
      pendiente = false;
      break;
    }
    bound = h;
    pendiente = true;
    if (acumulados.length >= tope) break;
  }

  acumulados.sort((a, b) => (antes(a, b) ? -1 : antes(b, a) ? 1 : 0));
  const items = acumulados.slice(0, limit);
  let nextBefore: string | null = null;
  if (acumulados.length > limit) nextBefore = cursorDe(items[items.length - 1]);
  else if (pendiente && bound) nextBefore = cursorDe(bound);
  return { items, nextBefore };
}

/** Lo que el portal devuelve de cada elemento: nada interno ni de más. */
export function itemParaPortal(it: TimelineItem): { id: string; ts: number; category: TimelineCategory; title: string; detail: string } {
  return { id: it.id, ts: it.ts, category: it.category, title: it.title, detail: it.detail };
}
