/**
 * Ficha de la cuenta de un cliente: tipos de las rutas de correo, actividad,
 * servicios y servidores, y la lógica pura de sus pestañas (mensajes por
 * código de error, agrupado por días, enlaces de la línea de tiempo, series
 * del consumo de IA). Sin React: se prueba en `test/cuenta.test.ts`.
 */
import { ApiError } from './api';
import type { AiUsageSummary } from './aitypes';

// ---------------------------------------------------------------------------
// Correo de la cuenta (`/api/workspaces/:id/mail…`)
// ---------------------------------------------------------------------------

export type EstadoDominioCorreo = 'active' | 'pending_dns' | 'error';

export interface CorreoDominio {
  id: string;
  domain: string;
  status: EstadoDominioCorreo;
}

export interface CorreoBuzon {
  id: string;
  email: string;
  displayName: string;
  usedBytes: number | null;
  quotaMb: number;
  status: 'active' | 'suspended';
}

export interface CorreoAlias {
  id: string;
  address: string;
  destinations: string[];
}

export type CorreoVista =
  | { enabled: false }
  | {
      enabled: true;
      panelUrl: string;
      webmailUrl: string;
      plan: string;
      canManage: boolean;
      domains: CorreoDominio[];
      mailboxes: CorreoBuzon[];
      aliases: CorreoAlias[];
      limits: { maxMailboxes: number; maxDomains: number; maxAliases: number };
      usage: { mailboxes: number; aliases: number; domains: number };
    };

export type CorreoActivo = Extract<CorreoVista, { enabled: true }>;

export interface CorreoActividadEntrada {
  id: string;
  ts: number;
  action: string;
  /** Nombre legible que envía Mailway; null si no lo envía. */
  label: string | null;
  actor: string | null;
  detail: string;
}

export interface PlanCorreo {
  id: string;
  name: string;
  maxMailboxes: number;
  maxDomains: number;
}

/** Lo que usa la ficha de `GET /api/launch/options`: solo los planes de correo. */
export interface OpcionesCorreo {
  mail: { configured: boolean; plans: PlanCorreo[]; error?: string };
}

export const ESTADO_DOMINIO_LABEL: Record<EstadoDominioCorreo, string> = {
  active: 'Activo',
  pending_dns: 'Pendiente de DNS',
  error: 'Con errores',
};

export const ESTADO_DOMINIO_TONO: Record<EstadoDominioCorreo, 'ok' | 'warn' | 'err'> = {
  active: 'ok',
  pending_dns: 'warn',
  error: 'err',
};

/** «Pendiente de DNS» → «pendiente de DNS»: sin tocar las siglas. */
export function minusculaInicial(texto: string): string {
  return texto.charAt(0).toLowerCase() + texto.slice(1);
}

/** Qué se estaba haciendo: cambia el texto de `mail_limit` y de los «no encontrado». */
export type ContextoCorreo = 'buzon' | 'alias' | 'general';

/**
 * Texto claro para un error de las rutas de correo, por su `code`. Los que
 * traen un mensaje pensado para la persona (`validation`, el dominio que no
 * está listo) usan el del servidor.
 */
export function mensajeErrorCorreo(err: unknown, contexto: ContextoCorreo = 'general'): string {
  if (!(err instanceof ApiError)) return err instanceof Error ? err.message : 'Se ha producido un error inesperado.';
  switch (err.code) {
    case 'self_service_disabled':
      return 'La administración ha desactivado la gestión del correo desde el panel. Solicita el cambio a la administración.';
    case 'mail_not_enabled':
      return 'La cuenta no tiene el correo activado.';
    case 'mail_not_configured':
      return 'Mailway no está configurado. Conéctalo en Ajustes → Correo (Mailway).';
    case 'mailbox_not_found':
      return 'El buzón ya no existe. Actualiza la lista.';
    case 'alias_not_found':
      return 'El alias ya no existe. Actualiza la lista.';
    case 'domain_not_found':
      return 'El dominio ya no existe. Actualiza la lista.';
    case 'mail_limit':
      return contexto === 'alias'
        ? 'El plan de correo no admite más alias. Solicita una ampliación.'
        : contexto === 'buzon'
          ? 'El buzón no se ha creado. La cuenta ya tiene todos los buzones contratados o el máximo de su plan.'
          : 'Se ha alcanzado el máximo del plan de correo. Solicita una ampliación.';
    case 'mail_exists':
      return 'Ya existe un buzón o un alias con esa dirección.';
    case 'mail_domain_not_ready':
      return err.message || 'El dominio todavía no está listo para crear buzones o alias.';
    case 'mail_reserved':
      return 'Esa dirección está reservada. Elige otro nombre.';
    case 'mail_suspended':
      return 'El correo de la cuenta está suspendido y no admite cambios.';
    case 'mail_in_use':
      return 'El buzón es el remitente de una clave de envío. Ponte en contacto con soporte para eliminarlo.';
    case 'mail_maintenance':
      return 'El servidor de correo está en mantenimiento. Vuelve a intentarlo en unos minutos.';
    case 'mail_unavailable':
      return 'No se ha podido conectar con el servidor de correo. Vuelve a intentarlo más tarde.';
    case 'confirm_mismatch':
      return 'La dirección escrita no coincide con la del buzón.';
    case 'validation':
      return err.message || 'Revisa los datos del formulario.';
  }
  if (err.status === 429) {
    return err.retryAfter ? `Demasiados intentos. Espera ${Math.ceil(err.retryAfter / 60)} min antes de volver a intentarlo.` : 'Demasiados intentos. Espera unos minutos.';
  }
  if (err.status === 403) return 'No tienes permiso para hacer esto en el correo de la cuenta.';
  return err.message || 'Se ha producido un error inesperado.';
}

/** Mismo patrón que el servidor: minúsculas, números, puntos, guiones y guiones bajos, sin «..». */
const LOCAL_RE = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;

/** Error del nombre antes de la @ (o null si vale), con los textos del servidor. */
export function errorParteLocal(raw: string): string | null {
  const v = raw.trim().toLowerCase();
  if (!v) return 'Indica la parte anterior a la @.';
  if (v.length > 64) return 'El nombre no puede superar los 64 caracteres.';
  if (!LOCAL_RE.test(v)) return 'Usa solo letras minúsculas, números, puntos, guiones y guiones bajos.';
  if (v.includes('..')) return 'El nombre no puede contener dos puntos seguidos.';
  return null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Destinos de un alias escritos a mano: uno por línea, o separados por comas o espacios. */
export function leerDestinos(raw: string): { validos: string[]; invalidos: string[] } {
  const partes = raw
    .split(/[\s,;]+/)
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const validos: string[] = [];
  const invalidos: string[] = [];
  for (const p of partes) {
    if (EMAIL_RE.test(p) && p.length <= 254) {
      if (!validos.includes(p)) validos.push(p);
    } else if (!invalidos.includes(p)) invalidos.push(p);
  }
  return { validos, invalidos };
}

/** Ocupación de un buzón: porcentaje (0–100, o null si no se sabe) y su tono. */
export function ocupacionBuzon(usedBytes: number | null, quotaMb: number): { pct: number | null; tono: 'neutral' | 'warn' | 'err' } {
  if (usedBytes == null || quotaMb <= 0) return { pct: null, tono: 'neutral' };
  const pct = Math.min(100, Math.max(0, (usedBytes / (quotaMb * 1024 * 1024)) * 100));
  return { pct, tono: pct >= 100 ? 'err' : pct >= 90 ? 'warn' : 'neutral' };
}

/** «3 de 5» o solo «3» si el plan no fija máximo (0). */
export function usoDe(usado: number, maximo: number): string {
  return maximo > 0 ? `${usado} de ${maximo}` : String(usado);
}

/** «3 de 5» en el correo: allí un máximo de 0 es que no puede crear ninguno. */
export function usoCorreo(usado: number, maximo: number): string {
  return `${usado} de ${maximo}`;
}

/** El correo de la cuenta ya no admite más. */
export function enElLimite(usado: number, maximo: number): boolean {
  return usado >= maximo;
}

/** Reserva para un Mailway que aún no envía `label`. No se amplía: los nombres nuevos se añaden en Mailway (`core/acciones.ts`). */
const ACCION_MAILWAY: Record<string, string> = {
  'mailbox.created': 'Buzón creado',
  'mailbox.bulk_created': 'Buzones creados en bloque',
  'mailbox.updated': 'Buzón modificado',
  'mailbox.deleted': 'Buzón eliminado',
  'mailbox.suspended': 'Buzón suspendido',
  'mailbox.activated': 'Buzón activado',
  'mailbox.password_changed': 'Contraseña del buzón cambiada',
  'mailbox.setup_link_created': 'Enlace de configuración creado',
  'mailbox.setup_link_viewed': 'Enlace de configuración abierto',
  'mailbox.setup_link_revoked': 'Enlace de configuración revocado',
  'mailbox.setup_reset': 'Configuración de dispositivos reiniciada',
  'mailbox.app_password_created': 'Contraseña de aplicación creada',
  'mailbox.app_password_revoked': 'Contraseña de aplicación revocada',
  'mailbox.login_updated': 'Usuario del buzón actualizado',
  'mailbox.photo_updated': 'Foto del buzón actualizada',
  'mailbox.photo_removed': 'Foto del buzón eliminada',
  'alias.created': 'Alias creado',
  'alias.updated': 'Alias modificado',
  'alias.deleted': 'Alias eliminado',
  'domain.created': 'Dominio añadido',
  'domain.deleted': 'Dominio eliminado',
  'domain.verified': 'Dominio verificado',
  'domain.dkim_regenerated': 'DKIM regenerado',
  'domain.zonefile_downloaded': 'Zona DNS descargada',
  'client.created': 'Cliente de correo creado',
  'client.updated': 'Cliente de correo modificado',
  'client.suspended': 'Cliente de correo suspendido',
  'client.user_created': 'Usuario del panel de correo creado',
  'client.user_updated': 'Usuario del panel de correo modificado',
  'client.user_deleted': 'Usuario del panel de correo eliminado',
  'client.webmail_changed': 'Correo web cambiado',
  'client.invite_created': 'Invitación creada',
  'cloudflare.dns_applied': 'DNS aplicado en Cloudflare',
  'auth.login': 'Inicio de sesión',
  'domain.ownership_simulated': 'Propiedad del dominio dada por comprobada (demostración)',
};

/** Claves técnicas del detalle de Mailway que no dicen nada a quien lo lee. */
const DETALLE_OCULTO = /^(id|[a-zA-Z]+Id|via|externalRef|ttlHours|hasPassword)$/;
/** Claves cuyo valor se entiende solo (una dirección, un dominio, un nombre). */
const DETALLE_SOLO_VALOR = new Set(['email', 'domain', 'name', 'address']);
const DETALLE_CLAVE: Record<string, string> = {
  status: 'estado',
  destinations: 'destinos',
  external: 'externos',
  webmail: 'correo web',
  plan: 'plan',
  quotaMb: 'cuota (MB)',
  displayName: 'nombre visible',
};
const DETALLE_VALOR: Record<string, string> = { suspended: 'suspendido', active: 'activo', true: 'sí', false: 'no' };

/**
 * Detalle de una anotación de Mailway («clave: valor · clave: valor») sin los
 * identificadores internos y con las claves en español.
 */
export function detalleMailway(detail: string): string {
  if (!detail) return '';
  return detail
    .split(' · ')
    .map((parte) => {
      const i = parte.indexOf(': ');
      if (i < 0) return parte;
      const k = parte.slice(0, i);
      const v = parte.slice(i + 2);
      if (DETALLE_OCULTO.test(k)) return '';
      if (DETALLE_SOLO_VALOR.has(k)) return v;
      return `${DETALLE_CLAVE[k] ?? k}: ${DETALLE_VALOR[v] ?? v}`;
    })
    .filter(Boolean)
    .join(' · ');
}

/** Rótulo de una acción de la actividad de Mailway: el que envía Mailway o, si no lo envía, el de la tabla. */
export function etiquetaAccionMailway(entrada: Pick<CorreoActividadEntrada, 'action' | 'label'>): string {
  return entrada.label ?? ACCION_MAILWAY[entrada.action] ?? entrada.action;
}

// ---------------------------------------------------------------------------
// Actividad (`GET /api/workspaces/:id/timeline`)
// ---------------------------------------------------------------------------

export type CategoriaActividad = 'quote' | 'billing' | 'mail' | 'ai' | 'service' | 'team' | 'account' | 'request' | 'email';

export interface EnlaceActividad {
  type: 'quote' | 'invoice' | 'request' | 'project';
  id: string;
}

export interface ElementoActividad {
  id: string;
  ts: number;
  category: CategoriaActividad;
  title: string;
  detail: string;
  actor: string;
  internal: boolean;
  link?: EnlaceActividad;
}

export interface PaginaActividad {
  items: ElementoActividad[];
  nextBefore: string | null;
}

/** Orden del filtro: lo comercial primero, después los servicios y el equipo. */
export const CATEGORIAS_ACTIVIDAD: CategoriaActividad[] = ['quote', 'billing', 'request', 'service', 'mail', 'ai', 'team', 'account', 'email'];

export const CATEGORIA_LABEL: Record<CategoriaActividad, string> = {
  quote: 'Presupuestos',
  billing: 'Facturación',
  mail: 'Correo',
  ai: 'IA',
  service: 'Servicios',
  team: 'Equipo',
  account: 'Cuenta',
  request: 'Solicitudes',
  email: 'Correos enviados',
};

/** Clave local `aaaa-mm-dd` de un instante. */
export function claveDia(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const DIA_SEMANA = new Intl.DateTimeFormat('es-ES', { weekday: 'long', day: 'numeric', month: 'long' });
const DIA_ANIO = new Intl.DateTimeFormat('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

/** «Hoy», «Ayer» o la fecha larga (con año si no es el actual), con mayúscula inicial. */
export function rotuloDia(ts: number, ahora = Date.now()): string {
  const clave = claveDia(ts);
  if (clave === claveDia(ahora)) return 'Hoy';
  const ayer = new Date(ahora);
  ayer.setDate(ayer.getDate() - 1);
  if (clave === claveDia(ayer.getTime())) return 'Ayer';
  const mismoAnio = new Date(ts).getFullYear() === new Date(ahora).getFullYear();
  const txt = (mismoAnio ? DIA_SEMANA : DIA_ANIO).format(new Date(ts));
  return txt.charAt(0).toUpperCase() + txt.slice(1);
}

/** Agrupa por día local respetando el orden de llegada (del más reciente al más antiguo). */
export function agruparPorDia<T extends { ts: number }>(items: readonly T[], ahora = Date.now()): { clave: string; rotulo: string; items: T[] }[] {
  const grupos: { clave: string; rotulo: string; items: T[] }[] = [];
  for (const it of items) {
    const clave = claveDia(it.ts);
    const ultimo = grupos[grupos.length - 1];
    if (ultimo && ultimo.clave === clave) ultimo.items.push(it);
    else grupos.push({ clave, rotulo: rotuloDia(it.ts, ahora), items: [it] });
  }
  return grupos;
}

/** Quién lo hizo, sin el prefijo técnico del origen («admin:ana@…» → «ana@…»). */
export function actorLegible(actor: string): string {
  return actor.replace(/^(admin|client|portal|owner|system):(?=\S)/, '');
}

/** Une páginas sin repetir elementos (un cursor puede devolver el último de la anterior). */
export function unirPaginas(paginas: readonly PaginaActividad[]): ElementoActividad[] {
  const vistos = new Set<string>();
  const out: ElementoActividad[] = [];
  for (const p of paginas) {
    for (const it of p.items) {
      if (vistos.has(it.id)) continue;
      vistos.add(it.id);
      out.push(it);
    }
  }
  return out;
}

/**
 * Adónde lleva el enlace de un elemento, con las rutas reales del panel:
 * presupuestos y solicitudes solo existen para la administración; la factura
 * está en la pestaña «Facturación» de la propia ficha.
 */
export type DestinoActividad = { kind: 'ruta'; to: string; label: string } | { kind: 'pestana'; tab: string; label: string } | null;

export function destinoActividad(link: EnlaceActividad | undefined, isAdmin: boolean): DestinoActividad {
  if (!link || !link.id) return null;
  const id = encodeURIComponent(link.id);
  switch (link.type) {
    case 'quote':
      return isAdmin ? { kind: 'ruta', to: `/quotes/${id}`, label: 'Ver presupuesto' } : null;
    case 'request':
      return isAdmin ? { kind: 'ruta', to: `/requests?id=${id}`, label: 'Ver solicitud' } : null;
    case 'project':
      return { kind: 'ruta', to: `/projects/${id}`, label: 'Ver proyecto' };
    case 'invoice':
      return { kind: 'pestana', tab: 'facturacion', label: 'Ver facturas' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Servicios contratados (`GET /api/workspaces/:id/services`)
// ---------------------------------------------------------------------------

export interface ServiciosDeCuenta {
  account: { id: string; name: string; status: string; planId: string | null; planName: string | null };
  quota: { cpuCores: number; memoryMb: number; diskMb: number; maxProjects: number; maxServices: number; maxMembers: number };
  usage: { projects: number; services: number; members: number; cpuCores: number; memoryMb: number; diskMb: number };
  subscriptions: { id: string; name: string; serviceGroup?: string | null; qty: number; unitCents: number; interval: 'monthly' | 'yearly'; status: 'active' | 'paused' | 'cancelled' }[];
  mrrCents: number;
  currency: string;
  mail: { configured: boolean; clientId: string | null; plan: string | null; mailboxes: number; maxMailboxes: number; domains: number; error?: string };
  ai: { enabled: boolean; budgetCentsMonth: number | null; spendCentsCycle: number; liveKeys: number; maxKeys: number };
  openQuotes: { id: string; number: string | null; title: string; status: string }[];
  pendingJobs: number;
}

/** Importe de una cuota recurrente (cantidad × precio unitario), en céntimos. */
export function importeCuota(s: { qty: number; unitCents: number }): number {
  return Math.round(s.qty * s.unitCents);
}

// ---------------------------------------------------------------------------
// Servidores (`GET /api/servers`)
// ---------------------------------------------------------------------------

export interface ServidorResumen {
  id: string;
  name: string;
  kind: 'skyway' | 'mailway';
  isLocal: boolean;
  status: 'ok' | 'down' | 'unknown';
  region?: string | null;
}

/** Solo los servidores donde puede vivir una cuenta (los de Skyway), el local primero. */
export function servidoresDeCuenta(servers: readonly ServidorResumen[]): ServidorResumen[] {
  return servers.filter((s) => s.kind === 'skyway').sort((a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name, 'es'));
}

// ---------------------------------------------------------------------------
// IA: desglose por clave y por día (`GET /api/workspaces/:id/ai/usage`)
// ---------------------------------------------------------------------------

export interface AiUsoPorClave {
  keyId: string;
  name: string;
  requests: number;
  /** Solo para la administración: el propietario no lo recibe. */
  costCents?: number;
  saleCents: number;
}

export interface AiUsoPorDia {
  day: string;
  requests: number;
  costCents?: number;
  saleCents: number;
}

/** El resumen de consumo con el desglose; para el propietario, sin costes. */
export type AiUsoDesglosado = Omit<AiUsageSummary, 'totals' | 'byModel'> & {
  totals: { requests: number; saleCents: number; costCents?: number };
  byModel: (Omit<AiUsageSummary['byModel'][number], 'costCents'> & { costCents?: number })[];
  byKey?: AiUsoPorClave[];
  byDay?: AiUsoPorDia[];
};

const DIA_MS = 24 * 60 * 60 * 1000;
/** Más días que esto no caben como barras legibles: se pinta lo que llega, sin rellenar huecos. */
const MAX_DIAS_RELLENO = 120;

/** Instante local de las 00:00 de un `aaaa-mm-dd` (o NaN). */
export function instanteDia(day: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return Number.NaN;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

/**
 * Serie diaria para la gráfica: un punto por día del rango (con 0 los días
 * sin consumo, para que los huecos se vean), o solo los días con datos si el
 * rango es demasiado largo.
 */
export function serieDiaria(byDay: readonly AiUsoPorDia[], from: number, to: number, valor: (d: AiUsoPorDia) => number): { t: number; value: number }[] {
  const porDia = new Map<string, number>();
  for (const d of byDay) porDia.set(d.day, (porDia.get(d.day) ?? 0) + valor(d));
  const inicio = new Date(from);
  inicio.setHours(0, 0, 0, 0);
  const dias = Math.ceil((to - inicio.getTime()) / DIA_MS);
  if (!Number.isFinite(dias) || dias <= 0 || dias > MAX_DIAS_RELLENO) {
    return [...porDia.entries()]
      .map(([day, value]) => ({ t: instanteDia(day), value }))
      .filter((p) => Number.isFinite(p.t))
      .sort((a, b) => a.t - b.t);
  }
  const out: { t: number; value: number }[] = [];
  const cursor = new Date(inicio);
  while (cursor.getTime() < to) {
    out.push({ t: cursor.getTime(), value: porDia.get(claveDia(cursor.getTime())) ?? 0 });
    cursor.setDate(cursor.getDate() + 1);
  }
  return out;
}
