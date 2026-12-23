/**
 * Supresión de los datos de un cliente (RGPD art. 17; encargo RGPD 2 de
 * Nubimio; cláusula 13 del contrato de encargo). Diseño, con las respuestas de
 * Legal, Ciberseguridad, el Arquitecto y Copias, en
 * `/mnt/project-files/plataforma/rgpd2-diseno.md` del proyecto.
 *
 * Dos pasos, los dos del administrador con la sesión del navegador:
 * 1. **Terminar el contrato** (`terminarContrato`): anota el fin en
 *    `contratos_fin` (desde ahí cuentan los 5 años de las aceptaciones) y
 *    avisa al cliente de que puede descargar sus datos y pedir el
 *    código de traslado de sus dominios antes de la supresión.
 * 2. **Suprimir** (`pedirSupresion`): exige el contrato terminado, la entrega
 *    de los datos (una exportación descargada por el cliente) o su renuncia por
 *    escrito, la vía por la que lo pidió el cliente y ningún alta en marcha.
 *    El cliente tiene 30 días para descargar desde el fin del contrato
 *    (Reglamento (UE) 2023/2854, art. 25.2.g): antes de que pasen solo se
 *    suprime si lo pide él por escrito; después, la descarga ya no se exige.
 *    Los pasos son idempotentes y van en este orden, porque cada uno necesita
 *    lo que borra el siguiente:
 *    a. Correo: en Mailway, los dominios de sus clientes (con sus buzones) y
 *       después el cliente. Solo los clientes que llevan la referencia de la
 *       cuenta o de uno de sus proyectos. Un 404 de Mailway cuenta como hecho (el
 *       de un proxy, no: `noExisteEnMailway`); cualquier otro fallo deja la supresión «pendiente» con el motivo y se reintenta.
 *    b. Proyectos: servicios, volúmenes, bases y copias (`purgeProject`).
 *    c. Datos de la cuenta. Con facturas o con deuda, la cuenta se anonimiza y
 *       queda bloqueada; con deuda se conservan además los datos para cobrar
 *       (nombre, NIF, dirección y correo) hasta el cobro o 5 años (CC art.
 *       1964.2). Sin facturas ni deuda, la cuenta se elimina. En los dos casos
 *       se borran las personas y sus accesos, WhatsApp, las claves de IA y los
 *       avisos, y se vacían los datos personales de solicitudes, presupuestos
 *       (salvo los aceptados con deuda), registros de correo, altas web y la
 *       oportunidad de captación de la que nació.
 *    d. Stripe: se elimina su ficha de cliente (`stripeficha.ts`) y se queda el
 *       historial de cobros, 6 años. Con deuda o algo abierto en Stripe espera
 *       sin detener lo demás, y el certificado lo dice.
 *    e. Certificado: fila en `supresiones` y correo al contacto que se guardó
 *       antes de borrar nada. Espera a que lo suprimido ya no esté en ningún
 *       fichero (`borradoreal.ts`) y a que la administración active el envío
 *       (`envioCertificados`, apagado de fábrica). Una vez enviado, la fila se
 *       queda sin el nombre y, 30 días después, sin el contacto: solo el código
 *       de cliente (Ciberseguridad). Sin enviar, el contacto dura 90 días como
 *       mucho desde la petición (Legal).
 * Se conservan `aceptaciones_legales` y los documentos firmados (5 años), `audit_log` (12 meses, solo
 * administración), las facturas (6 años) y `captacion_bajas` (huella).
 *
 * Con deuda, `cerrarCobros` borra lo que se guardaba para cobrar en cuanto no
 * queda nada pendiente o pasan 5 años, sin repetir el certificado.
 *
 * Una cuenta suprimida no se reactiva ni recibe datos (`cuentasuprimida.ts`):
 * quien vuelve estrena cuenta. Tras restaurar una copia, `revisarSupresiones`
 * vuelve a abrir las supresiones cuyos datos han reaparecido (Legal) y el tick
 * las aplica otra vez. Solo por datos anteriores a la supresión: si hay
 * alguno posterior, no se borra nada y se avisa a la administración.
 *
 * Qué pasa con cada tabla: `supresiontablas.ts`.
 */
import fs from 'fs';
import path from 'path';
import { auditSystem } from './audit';
import { quitarAvisosDeCuenta } from './avisosporenviar';
import { quitarPorConfirmarDeCuenta } from './confirmaciones';
import { brandName, notifyAdmin, portalPublicUrl, sendBrandMail } from './brandmail';
import { mailReady } from './correo';
import {
  deleteUser,
  getMailwayLink,
  getWorkspace,
  listWorkspaceProjects,
  listWorkspaceUsers,
  negocioAll,
  negocioGet,
  negocioRun,
  transaction,
  workspaceHasInvoices,
  deleteWorkspace,
  getSetting,
  setSetting,
} from './db';
import { faltaPorBorrar } from './borradoreal';
import { dockerAvailable } from './docker/client';
import {
  MailwayError,
  deleteMailwayClient,
  deleteMailwayDomain,
  getClientByRef,
  getInfo,
  getSummary,
  mailwayConfigured,
  noExisteEnMailway,
  workspaceExternalRef,
  acceptedClientRefs,
} from './mailway';
import { countPendingProvisionJobs } from './provision';
import { vaciarEncargo } from './encargosweb';
import { separarMinutosDeCuenta } from './minutostrabajo';
import { exportacionEnCurso, suprimirExportaciones } from './exportaciones';
import { haceMeses } from './plazos';
import { PurgeBlockedError, purgeProject } from './purge';
import { suprimirRecomendaciones } from './recomendaciones';
import { hayDeclaraciones, suprimirContenidos } from './contenidos';
import { archivadosSinPrueba, documentosConservados, suprimirDocumentos } from './documentos';
import { DOCUMENTO_CONFORMIDAD, finDeContrato, reanudarContratos, registrarFinContrato } from './legal';
import { getStripeSecretKey } from './company';
import { ID_CLIENTE_STRIPE, ResultadoFicha, eliminarFichaStripe } from './stripeficha';
import { DIAS_TITULAR, borrarDominiosDeSuprimidas, conservaTitular, dominiosDeCuenta, guardarTitular } from './titulardominio';
import { WorkspaceRow } from './types';
import { id as newId } from './util';

const DAY_MS = 86_400_000;
/** Plazo máximo de las copias externas (Legal y Copias, 21-12-2026; Skyway #192). */
export const DIAS_COPIAS = 210;
/** Días que tiene el cliente para descargar sus datos tras el fin del contrato (cláusula 13). */
export const DIAS_DESCARGA = 30;
/** Pasada la descarga, días que tiene Nubimio para suprimir (cláusula 13): se dice en el aviso. */
export const DIAS_PARA_SUPRIMIR = 30;
/** Plazos del contacto (Legal, 22-12-2026; RGPD, arts. 12.3 y 5.1.e): tras enviar el certificado… */
export const DIAS_CONTACTO_TRAS_CERTIFICADO = 30;
/** …y sin enviarlo, desde la petición: se borra siempre, también con el envío apagado o la supresión a medias. */
export const DIAS_CONTACTO_SIN_CERTIFICADO = 90;
/** Desde la petición: si no hay certificado, hay que contestar al cliente antes de que acabe el mes. */
export const DIAS_AVISO_PLAZO = 20;
/** Ajuste con la fecha en que la administración activó el envío de los certificados; sin él, esperan. */
const AJUSTE_ENVIO = 'supresionEnvioCertificados';
/** Entre dos comprobaciones del borrado real. */
const ESPERA_BORRADO_REAL_MS = 15 * 60_000;
/** Con deuda, lo máximo que se guardan los datos para cobrar (art. 1964.2 CC). */
export const MESES_PARA_COBRAR = 60;
/** Lo que queda en `nombre` cuando la supresión se cierra. */
export const NOMBRE_SUPRIMIDO = 'Cuenta suprimida';
/** Entre dos reintentos de una supresión pendiente. */
const ESPERA_REINTENTO_MS = 15 * 60_000;
/** Entre dos intentos de eliminar la ficha de Stripe: una disputa tarda semanas. */
const ESPERA_STRIPE_MS = 60 * 60_000;
/** Si Stripe falla, lo que espera el certificado para poder decir que la ficha ya no está. */
const MARGEN_CERTIFICADO_STRIPE_MS = DAY_MS;

export type EstadoSupresion = 'pendiente' | 'hecha';
export type ViaPeticion = 'correo_cuenta' | 'sesion_cliente' | 'fin_contrato';

export interface SupresionRow {
  id: string;
  workspace_id: string;
  estado: EstadoSupresion;
  motivo: string | null;
  pasos: string;
  deuda: number;
  anonimizada: number;
  contacto: string | null;
  nombre: string;
  codigo: string | null;
  via: ViaPeticion;
  entrega: string;
  pedida_por: string;
  created_at: number;
  intento_at: number | null;
  hecha_at: number | null;
  certificado_at: number | null;
  /** Con deuda: cuándo se borraron los datos que se guardaban para cobrar. */
  cobro_cerrado_at: number | null;
  /** Id de la ficha de Stripe que falta por eliminar (`fichaStripe`). */
  stripe_cliente: string | null;
  stripe_estado: ResultadoFicha['estado'] | null;
  stripe_motivo: string | null;
  stripe_at: number | null;
  /** Cuándo se comprobó que lo suprimido ya no está en ningún fichero: es la fecha del certificado. */
  borrado_real_at: number | null;
  borrado_real_intento_at: number | null;
  borrado_real_falta: string | null;
  aviso_plazo_at: number | null;
}

interface Pasos {
  /** `at`: cuándo quedó eliminado en Mailway; el borrado real tiene que ser posterior. */
  correo?: { hecho: boolean; clientes: number; dominios: number; sinCorreo?: boolean; at?: number; ids?: string[] };
  proyectos?: { hecho: boolean; proyectos: number };
  datos?: { hecho: boolean };
}

export class ErrorSupresion extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}

export function getSupresion(workspaceId: string): SupresionRow | undefined {
  return negocioGet<SupresionRow>('SELECT * FROM supresiones WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1', workspaceId);
}

export function vistaSupresion(s: SupresionRow) {
  return {
    id: s.id,
    estado: s.estado,
    motivo: s.motivo,
    pasos: JSON.parse(s.pasos) as Pasos,
    deuda: !!s.deuda,
    anonimizada: !!s.anonimizada,
    via: s.via,
    entrega: s.entrega,
    pedidaEn: s.created_at,
    hechaEn: s.hecha_at,
    certificadoEn: s.certificado_at,
    // Hecha, con a quién enviarlo y sin salir todavía.
    certificadoEnEspera: s.estado === 'hecha' && !s.certificado_at && !!s.contacto,
    borradoRealEn: s.borrado_real_at,
    // Por qué sigue esperando el certificado; null si solo falta activar el envío.
    borradoRealFalta: s.estado === 'hecha' && !s.borrado_real_at ? s.borrado_real_falta : null,
    cobroCerradoEn: s.cobro_cerrado_at,
    // null: no tenía ficha en Stripe.
    stripe: fichaStripe(s) ? { eliminada: false, motivo: s.stripe_motivo } : s.stripe_estado === 'eliminada' ? { eliminada: true, motivo: null } : null,
  };
}

/**
 * Hasta cuándo puede descargar sus datos el cliente: 30 días desde el fin del
 * contrato o desde el aviso, lo último, para que sean 30 días de verdad.
 */
export function finDeDescarga(workspaceId: string): number | null {
  if (finDeContrato(workspaceId) === null) return null;
  const c = negocioGet<{ fin_at: number; aviso_at: number | null }>('SELECT fin_at, aviso_at FROM contratos_fin WHERE workspace_id = ?', workspaceId);
  return c ? Math.max(c.fin_at, c.aviso_at ?? 0) + DIAS_DESCARGA * DAY_MS : null;
}

function avisoDeFin(workspaceId: string): number | null {
  return negocioGet<{ aviso_at: number | null }>('SELECT aviso_at FROM contratos_fin WHERE workspace_id = ?', workspaceId)?.aviso_at ?? null;
}

export interface ContratoPorCerrar {
  id: string;
  nombre: string;
  /** Hasta cuándo pudo descargar el cliente; null si el fin del contrato no está anotado. */
  finDescarga: number | null;
  desde: number | null;
}

/**
 * Contratos terminados en los que falta un paso de la administración: anotar el
 * fin (tras el impago lo decide una persona) o, pasada la descarga, suprimir.
 */
export function contratosPorCerrar(ahora = Date.now()): ContratoPorCerrar[] {
  return negocioAll<{ id: string; name: string; dunning_stage: number; last_dunning_action_at: number | null }>(
    `SELECT id, name, COALESCE(dunning_stage, 0) AS dunning_stage, last_dunning_action_at FROM workspaces w
      WHERE (dunning_stage >= 3 OR id IN (SELECT workspace_id FROM contratos_fin))
        AND NOT EXISTS (SELECT 1 FROM supresiones s WHERE s.workspace_id = w.id)`,
  ).flatMap((w): ContratoPorCerrar[] => {
    const finDescarga = finDeDescarga(w.id);
    if (finDescarga === null) return w.dunning_stage >= 3 ? [{ id: w.id, nombre: w.name, finDescarga, desde: w.last_dunning_action_at }] : [];
    return ahora >= finDescarga ? [{ id: w.id, nombre: w.name, finDescarga, desde: finDescarga }] : [];
  });
}

/** Archivados que se borrarán porque no prueban un contrato ni un pago; el panel lo dice antes de confirmar. */
export const archivadosQueSeBorran = archivadosSinPrueba;

/** Deuda viva: facturas emitidas sin cobrar con importe. */
export function tieneDeuda(workspaceId: string): boolean {
  return (
    (negocioGet<{ n: number }>(
      "SELECT COUNT(*) AS n FROM workspace_invoices WHERE workspace_id = ? AND status = 'issued' AND total_cents > 0",
      workspaceId,
    )?.n ?? 0) > 0
  );
}

/** Correo de la cuenta: el de facturación o, si no tiene, el del propietario. */
export function contactoDe(ws: WorkspaceRow): string | null {
  const owner = listWorkspaceUsers(ws.id).find((u) => u.role === 'owner')?.email;
  return (ws.billing_email || owner || '').trim() || null;
}

function fechaEs(ms: number): string {
  return new Intl.DateTimeFormat('es-ES', { dateStyle: 'long', timeZone: 'Europe/Madrid' }).format(new Date(ms));
}

// ---------------------------------------------------------------------------
// Paso 1: terminar el contrato
// ---------------------------------------------------------------------------

/**
 * Anota el fin del contrato, cancela sus suscripciones y avisa al cliente (una vez): puede descargar sus
 * datos y pedir el código de traslado de sus dominios, que son suyos. Si el
 * aviso no salió, repetir la acción lo vuelve a intentar.
 */
export async function terminarContrato(workspaceId: string, at = Date.now()): Promise<{ finAt: number; avisado: boolean }> {
  const ws = getWorkspace(workspaceId);
  if (!ws) throw new ErrorSupresion('La cuenta no existe.', 404, 'workspace_not_found');
  registrarFinContrato(workspaceId, at); // si ya estaba y no ha vuelto, se queda la primera fecha
  const finAt = finDeContrato(workspaceId) ?? at;
  // Terminar es terminar: nada sigue facturándose ni cuenta como servicio en marcha.
  negocioRun(
    "UPDATE workspace_subscriptions SET status = 'cancelled', cancelled_at = ?, status_changed_at = ?, paused_by = NULL WHERE workspace_id = ? AND status <> 'cancelled'",
    at,
    at,
    workspaceId,
  );
  if (avisoDeFin(workspaceId)) return { finAt, avisado: false };
  const contacto = contactoDe(ws);
  let avisado = false;
  if (contacto && mailReady()) {
    const base = portalPublicUrl();
    const r = await sendBrandMail({
      to: contacto,
      kind: 'legal_fin_contrato',
      workspaceId,
      subject: 'Fin de los servicios y tus datos',
      heading: 'Fin de los servicios',
      paragraphs: [
        `Los servicios de tu cuenta han terminado el ${fechaEs(finAt)}.`,
        `Hasta el ${fechaEs(Date.now() + DIAS_DESCARGA * DAY_MS)} puedes descargar una copia de tus datos desde el Área de clientes, sin coste y tantas veces como necesites. Después los suprimiremos en un plazo máximo de ${DIAS_PARA_SUPRIMIR} días, o antes si nos lo pides por escrito.`,
        'Si tienes dominios registrados a través de nosotros, tú eres su titular: puedes pedirnos el código de traslado para llevarlos a otro proveedor. Basta con responder a este correo.',
        ...dominiosDeCuenta(workspaceId).map((d) => `Tu dominio ${d.dominio} caduca el ${fechaEs(d.expira_at)} y no se renovará si no contratas su renovación.`),
      ],
      action: base ? { label: 'Descargar mis datos', url: `${base}/clientes/datos` } : undefined,
      footnote: 'Conservaremos bloqueados las facturas y los datos que exige la ley durante los plazos legales.',
      idempotencyKey: `fin-contrato:${workspaceId}:${finAt}`,
    });
    avisado = r.ok;
    if (r.ok) negocioRun('UPDATE contratos_fin SET aviso_at = ? WHERE workspace_id = ?', Date.now(), workspaceId);
  }
  auditSystem('contrato_terminado', avisado ? 'aviso enviado' : 'sin aviso', { type: 'workspace', id: workspaceId });
  return { finAt, avisado };
}

// ---------------------------------------------------------------------------
// Paso 2: pedir la supresión
// ---------------------------------------------------------------------------

export interface PeticionSupresion {
  /** Cómo pidió el cliente la supresión (Legal: comprobar que es él). */
  via: ViaPeticion;
  /** Entrega de los datos antes de que acabe la descarga: exportación descargada o renuncia por escrito (texto o referencia). */
  renuncia?: string | null;
  pedidaPor: string;
}

/** Comprueba las condiciones y anota la supresión en «pendiente»; el tick la aplica. */
export function pedirSupresion(workspaceId: string, p: PeticionSupresion, ahora = Date.now()): SupresionRow {
  const ws = getWorkspace(workspaceId);
  const previa = getSupresion(workspaceId);
  if (previa) return previa; // idempotente: una por cuenta
  if (!ws) throw new ErrorSupresion('La cuenta no existe.', 404, 'workspace_not_found');
  reanudarContratos(workspaceId); // si el cliente ha vuelto, el fin anterior no vale para suprimir
  const finDescarga = finDeDescarga(workspaceId);
  if (!finDescarga) {
    throw new ErrorSupresion('Antes de suprimir, termina el contrato de la cuenta.', 409, 'contract_active');
  }
  const enPlazo = ahora < finDescarga;
  if (p.via === 'fin_contrato') {
    if (!avisoDeFin(workspaceId) && contactoDe(ws)) {
      throw new ErrorSupresion('El cliente no ha recibido el aviso del fin del contrato. Repite «Terminar el contrato» para enviarlo.', 409, 'notice_missing');
    }
    if (enPlazo) {
      throw new ErrorSupresion(
        `El cliente puede descargar sus datos hasta el ${fechaEs(finDescarga)}. Antes solo se pueden suprimir si lo pide por escrito.`,
        409,
        'download_period',
      );
    }
  }
  if (countPendingProvisionJobs(workspaceId) > 0) {
    throw new ErrorSupresion('La cuenta tiene un alta en marcha. Espera a que termine o cancélala.', 409, 'provision_running');
  }
  if (exportacionEnCurso(workspaceId)) {
    throw new ErrorSupresion('Se está preparando una copia de los datos de esta cuenta. Espera a que termine.', 409, 'export_in_progress');
  }
  // De este fin: la que descargó al irse la primera vez no lleva lo de después.
  const descargada = negocioGet<{ n: number }>(
    "SELECT COUNT(*) AS n FROM exportaciones WHERE workspace_id = ? AND via = 'portal' AND descargada_at >= ?",
    workspaceId,
    finDeContrato(workspaceId)! - DIAS_DESCARGA * DAY_MS,
  )?.n;
  const renuncia = (p.renuncia ?? '').trim();
  if (enPlazo && !descargada && renuncia.length < 10) {
    throw new ErrorSupresion(
      'Antes de suprimir, el cliente tiene que haber descargado sus datos o renunciado por escrito a la copia (cláusula 13). Anota su renuncia.',
      409,
      'delivery_missing',
    );
  }
  const id = newId('sup');
  negocioRun(
    `INSERT INTO supresiones (id, workspace_id, estado, pasos, deuda, anonimizada, contacto, nombre, codigo, via, entrega, pedida_por, created_at)
     VALUES (?, ?, 'pendiente', '{}', ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    workspaceId,
    tieneDeuda(workspaceId) ? 1 : 0,
    contactoDe(ws),
    ws.name,
    (ws as WorkspaceRow & { client_code?: string | null }).client_code ?? null,
    p.via,
    descargada ? 'exportacion_descargada' : renuncia ? `renuncia: ${renuncia.slice(0, 500)}` : 'plazo_de_descarga_terminado',
    p.pedidaPor.slice(0, 200),
    ahora,
  );
  return negocioGet<SupresionRow>('SELECT * FROM supresiones WHERE id = ?', id)!;
}

// ---------------------------------------------------------------------------
// Aplicar (idempotente, reintentable)
// ---------------------------------------------------------------------------

class Pendiente extends Error {}

const enCurso = new Set<string>();

function guardarPasos(s: SupresionRow, pasos: Pasos): void {
  negocioRun('UPDATE supresiones SET pasos = ? WHERE id = ?', JSON.stringify(pasos), s.id);
}

/** Aplica la supresión hasta donde pueda. Nunca lanza: lo que falla queda en `motivo`. */
export async function aplicarSupresion(s: SupresionRow, ahora = Date.now()): Promise<SupresionRow> {
  if (enCurso.has(s.workspace_id)) return s;
  enCurso.add(s.workspace_id);
  negocioRun('UPDATE supresiones SET intento_at = ? WHERE id = ?', ahora, s.id);
  const pasos: Pasos = JSON.parse(s.pasos);
  try {
    // Reabierta tras restaurar: si hay algo posterior a la supresión, no es (solo) de la copia.
    if (s.hecha_at && hayDatosPosteriores(s.workspace_id, s.hecha_at)) {
      avisarDatosPosteriores(s);
      throw new Pendiente(MOTIVO_DATOS_POSTERIORES);
    }
    if (!pasos.correo?.hecho) {
      pasos.correo = await pasoCorreo(s, pasos);
      guardarPasos(s, pasos);
    }
    if (!pasos.proyectos?.hecho) {
      pasos.proyectos = await pasoProyectos(s.workspace_id);
      guardarPasos(s, pasos);
    }
    if (!pasos.datos?.hecho) {
      if (!(await suprimirExportaciones(s.workspace_id))) throw new Pendiente('Se está preparando una copia de los datos. Se volverá a intentar.');
      const anonimizada = pasoDatos(s);
      pasos.datos = { hecho: true };
      negocioRun('UPDATE supresiones SET anonimizada = ? WHERE id = ?', anonimizada ? 1 : 0, s.id);
      guardarPasos(s, pasos);
    }
    negocioRun("UPDATE supresiones SET estado = 'hecha', motivo = NULL, hecha_at = COALESCE(hecha_at, ?) WHERE id = ?", Date.now(), s.id);
    auditSystem('supresion_hecha', `${pasos.correo?.dominios ?? 0} dominios de correo, ${pasos.proyectos?.proyectos ?? 0} proyectos`, {
      type: 'workspace',
      id: s.workspace_id,
    });
    await pasoStripe(s.id, ahora);
    const hecha = negocioGet<SupresionRow>('SELECT * FROM supresiones WHERE id = ?', s.id)!;
    await cerrarSupresion(hecha, ahora);
  } catch (err) {
    const motivo = err instanceof Pendiente ? err.message : 'Error inesperado al suprimir. Se volverá a intentar.';
    negocioRun("UPDATE supresiones SET estado = 'pendiente', motivo = ? WHERE id = ?", motivo.slice(0, 500), s.id);
    // El motivo (con el dominio o el proyecto) se ve en la supresión y se vacía al terminar;
    // el registro de actividad dura 12 meses y solo lleva el paso que falta.
    const paso = !pasos.correo?.hecho ? 'correo' : !pasos.proyectos?.hecho ? 'proyectos' : 'datos';
    auditSystem('supresion_pendiente', `falta el paso: ${paso}`, { type: 'workspace', id: s.workspace_id });
  } finally {
    enCurso.delete(s.workspace_id);
  }
  return negocioGet<SupresionRow>('SELECT * FROM supresiones WHERE id = ?', s.id)!;
}

/** Los clientes de Mailway de la cuenta: por su referencia o por los vínculos de sus proyectos. */
async function clientesDeCorreo(workspaceId: string): Promise<string[]> {
  const ids = new Set<string>();
  const porCuenta = await getClientByRef(workspaceExternalRef(workspaceId));
  if (porCuenta) ids.add(porCuenta.id);
  for (const p of listWorkspaceProjects(workspaceId)) {
    const link = getMailwayLink(p.id);
    if (!link) continue;
    // Solo si en Mailway todavía lleva una referencia de esta cuenta o del proyecto.
    try {
      const resumen = await getSummary(link.client_id);
      if (resumen.client.externalRef && acceptedClientRefs(p).includes(resumen.client.externalRef)) ids.add(link.client_id);
    } catch (err) {
      if (noExisteEnMailway(err)) continue;
      throw err;
    }
  }
  return [...ids];
}

function fallaCorreo(err: unknown): never {
  if (err instanceof MailwayError) {
    if (err.status === 503 || err.code === 'engine_maintenance') throw new Pendiente('El correo está en mantenimiento. Se volverá a intentar.');
    if (err.status === 409) throw new Pendiente(`Mailway no deja borrar el correo todavía: ${err.message.slice(0, 200)}`);
    throw new Pendiente(`No se ha podido hablar con Mailway: ${err.message.slice(0, 200)}`);
  }
  throw new Pendiente('No se ha podido hablar con Mailway.');
}

async function pasoCorreo(s: SupresionRow, pasos: Pasos): Promise<NonNullable<Pasos['correo']>> {
  const workspaceId = s.workspace_id;
  // Lo eliminado en un intento anterior ya no se encuentra en Mailway, pero tuvo correo.
  const previo = pasos.correo;
  if (!mailwayConfigured()) {
    // Sin la conexión no se puede saber qué queda allí: si se le activó el correo o un proyecto está vinculado, se espera a tenerla.
    const activado = negocioGet("SELECT 1 AS n FROM provision_jobs WHERE workspace_id = ? AND kind = 'mail' AND status = 'done' LIMIT 1", workspaceId);
    if (activado || listWorkspaceProjects(workspaceId).some((p) => getMailwayLink(p.id))) {
      throw new Pendiente('La cuenta tiene correo en Mailway y la conexión no está configurada (Ajustes → Correo).');
    }
    // Sin Mailway ni vínculos no hay correo de la cuenta: se dice en el certificado.
    return { hecho: true, clientes: 0, dominios: 0, sinCorreo: !previo?.clientes };
  }
  let dominios = 0;
  let clientes: string[];
  let ids: string[] = previo?.ids ?? [];
  try {
    await getInfo({ fresh: true }); // que quien contesta es Mailway, y ahora
    clientes = await clientesDeCorreo(workspaceId);
  } catch (err) {
    return fallaCorreo(err);
  }
  const total = Math.max(clientes.length, previo?.clientes ?? 0);
  if (total > 0) {
    dominios = previo?.dominios ?? 0;
    // Sus proyectos se borran después, y con ellos el vínculo: sin los ids no se sabría si reaparecen.
    ids = [...new Set([...ids, ...clientes])];
    guardarPasos(s, { ...pasos, correo: { hecho: false, clientes: total, dominios, ids } });
  }
  for (const clientId of clientes) {
    try {
      const resumen = await getSummary(clientId);
      for (const d of resumen.domains) {
        try {
          await deleteMailwayDomain(d.id, d.domain);
          dominios += 1;
          guardarPasos(s, { ...pasos, correo: { hecho: false, clientes: total, dominios, ids } });
        } catch (err) {
          if (!noExisteEnMailway(err)) throw err;
        }
      }
      await deleteMailwayClient(clientId);
    } catch (err) {
      if (noExisteEnMailway(err)) continue;
      fallaCorreo(err);
    }
  }
  // Arquitecto: antes de seguir, comprobar que ya no queda ningún cliente de la cuenta.
  try {
    await getInfo({ fresh: true });
    if ((await clientesDeCorreo(workspaceId)).length > 0) throw new Pendiente('En Mailway sigue un cliente de esta cuenta.');
  } catch (err) {
    if (err instanceof Pendiente) throw err;
    fallaCorreo(err);
  }
  return { hecho: true, clientes: total, dominios, sinCorreo: total === 0, at: Date.now(), ids };
}

async function pasoProyectos(workspaceId: string): Promise<NonNullable<Pasos['proyectos']>> {
  const proyectos = listWorkspaceProjects(workspaceId);
  if (proyectos.length === 0) return { hecho: true, proyectos: 0 };
  if (!(await dockerAvailable(true))) throw new Pendiente('Docker no responde: los proyectos se borrarán cuando vuelva.');
  for (const p of proyectos) {
    try {
      await purgeProject(p);
    } catch (err) {
      if (err instanceof PurgeBlockedError) throw new Pendiente(`No se ha podido parar el proyecto «${p.name}». Se volverá a intentar.`);
      throw err;
    }
  }
  return { hecho: true, proyectos: proyectos.length };
}

/** Las propuestas de captación de las que nació la cuenta: por su alta o por un presupuesto. */
const SLUGS_DE_LA_CUENTA = `SELECT propuesta_slug FROM altas_web WHERE workspace_id = ? AND propuesta_slug IS NOT NULL
  UNION SELECT propuesta_slug FROM quotes WHERE workspace_id = ? AND propuesta_slug IS NOT NULL`;

/** Lo que se borra o se vacía siempre, haya facturas o no. */
function vaciarDatosPersonales(s: SupresionRow, conservarCobro: boolean): void {
  const ws = s.workspace_id;
  // Los correos de antes de tener cuenta (su primer presupuesto) constan sin ella: se buscan por sus direcciones, que se vacían después.
  negocioRun(
    `UPDATE mail_log SET to_addr = '', subject = '' WHERE workspace_id IS NULL AND kind <> 'legal_supresion' AND lower(to_addr) IN (
      SELECT lower(email) FROM users WHERE workspace_id = ? UNION SELECT lower(email) FROM quotes WHERE workspace_id = ?
      UNION SELECT lower(email) FROM requests WHERE workspace_id = ? UNION SELECT lower(billing_email) FROM workspaces WHERE id = ? UNION SELECT lower(?))`,
    ws,
    ws,
    ws,
    ws,
    s.contacto ?? '',
  );
  for (const u of listWorkspaceUsers(ws)) deleteUser(u.id);
  negocioRun('DELETE FROM whatsapp_numbers WHERE workspace_id = ?', ws);
  negocioRun('DELETE FROM whatsapp_verifications WHERE workspace_id = ?', ws);
  negocioRun('DELETE FROM whatsapp_acciones WHERE workspace_id = ?', ws);
  negocioRun('DELETE FROM whatsapp_conversations WHERE workspace_id = ?', ws);
  negocioRun('DELETE FROM workspace_api_keys WHERE workspace_id = ?', ws);
  negocioRun('DELETE FROM alerts WHERE workspace_id = ?', ws);
  negocioRun('DELETE FROM avisos_buzon WHERE workspace_id = ?', ws);
  suprimirRecomendaciones(ws);
  quitarPorConfirmarDeCuenta(ws);
  quitarAvisosDeCuenta(ws);
  negocioRun("UPDATE provision_jobs SET payload = '{}', result = NULL, last_error = NULL WHERE workspace_id = ?", ws);
  negocioRun(
    "UPDATE requests SET name = 'Cliente suprimido', company = '', email = '', phone = '', subject = '', message = '', meta = '{}', notes = '', user_email = NULL WHERE workspace_id = ?",
    ws,
  );
  // Con deuda, los presupuestos aceptados son prueba para cobrar: se conservan.
  const filtro = conservarCobro ? " AND status != 'accepted'" : '';
  const quotes = negocioAll<{ id: string }>(`SELECT id FROM quotes WHERE workspace_id = ?${filtro}`, ws);
  for (const q of quotes) {
    negocioRun(
      "UPDATE quotes SET customer_name = 'Cliente suprimido', contact_name = '', email = '', phone = '', tax_id = '', address = '', notes_internal = '', acceptance = NULL, public_token_hash = NULL, public_token_enc = NULL WHERE id = ?",
      q.id,
    );
    negocioRun('DELETE FROM quote_versions WHERE quote_id = ?', q.id);
    negocioRun('DELETE FROM quote_events WHERE quote_id = ?', q.id);
    vaciarEncargo(q.id);
  }
  separarMinutosDeCuenta(ws);
  negocioRun("UPDATE mail_log SET to_addr = '', subject = '' WHERE workspace_id = ?", ws);
  // La oportunidad de captación de la que nació (Arquitecto, punto 4). Las bajas no se tocan.
  negocioRun(
    `UPDATE captacion_oportunidades SET nombre = 'Suprimida', datos = '{}' WHERE slug IN (${SLUGS_DE_LA_CUENTA})`,
    ws,
    ws,
  );
  negocioRun(`UPDATE captacion_respuestas SET resumen = NULL, borrador = NULL WHERE slug IN (${SLUGS_DE_LA_CUENTA})`, ws, ws);
  negocioRun("UPDATE altas_web SET negocio = '', municipio = NULL, buzon = NULL, buzones = NULL, buzones_creados = '[]', opciones = '[]', ultimo_error = NULL, token_enc = NULL, aviso_legal = NULL, estado_dns = NULL WHERE workspace_id = ?", ws);
  // El dominio que registró Nubimio se borra más tarde, con su aviso (`titulardominio.ts`); el que trajo el cliente, ahora.
  negocioRun('UPDATE altas_web SET dominio = NULL WHERE workspace_id = ? AND dominio NOT IN (SELECT dominio FROM registros_dominio WHERE workspace_id = ?)', ws, ws);
  // Su historial nombra el negocio, las direcciones de correo y lo que contestó el cliente.
  negocioRun('DELETE FROM altas_web_eventos WHERE alta_id IN (SELECT id FROM altas_web WHERE workspace_id = ?)', ws);
}

/** Quita de la cuenta el nombre, el NIF, la dirección y el correo. Directo a la base: por `updateWorkspace` ya no se puede. */
function anonimizarCuenta(s: SupresionRow): void {
  negocioRun(
    'UPDATE workspaces SET name = ?, billing_email = NULL, billing_tax_id = NULL, billing_address = NULL WHERE id = ?',
    `Cliente suprimido ${s.codigo ?? s.workspace_id.slice(-6)}`,
    s.workspace_id,
  );
}

/** Devuelve true si la cuenta queda anonimizada (con facturas o deuda) y false si se elimina. */
function pasoDatos(s: SupresionRow): boolean {
  const ws = getWorkspace(s.workspace_id);
  const conFacturas = workspaceHasInvoices(s.workspace_id, true);
  const conDeuda = tieneDeuda(s.workspace_id);
  // Fuera de la transacción: también borran ficheros.
  suprimirDocumentos(s.workspace_id);
  suprimirContenidos(s.workspace_id);
  transaction(() => {
    // Antes de borrar la cuenta: hace falta para eliminar su ficha en Stripe.
    negocioRun('UPDATE supresiones SET stripe_cliente = COALESCE(?, stripe_cliente) WHERE id = ?', ws?.stripe_customer_id ?? null, s.id);
    // El dominio sigue siendo suyo: queda a quién avisar antes de que caduque. Con la cuenta ya vaciada no hay nada que leer.
    const contacto = ws && contactoDe(ws);
    if (contacto) guardarTitular(s.workspace_id, ws.contact_name || ws.name, contacto);
    vaciarDatosPersonales(s, conDeuda);
    // La que se ha aplicado, no la que había al pedirla: de ella salen el certificado y el cierre del cobro.
    negocioRun('UPDATE supresiones SET deuda = ?, cobro_cerrado_at = NULL WHERE id = ?', conDeuda ? 1 : 0, s.id);
    if (!ws) return;
    if (conFacturas || conDeuda) {
      // Con deuda se conservan, bloqueados, los datos para cobrar (Legal, art. 17.3.e).
      negocioRun(
        "UPDATE workspaces SET notes = NULL, contact_name = NULL, contact_phone = NULL, tags = '[]', offers_rejected_at = NULL, offers_informed_at = NULL, status = 'suspended' WHERE id = ?",
        s.workspace_id,
      );
      if (!conDeuda) anonimizarCuenta(s);
    } else {
      deleteWorkspace(s.workspace_id);
    }
  });
  return conFacturas || conDeuda;
}

/** La ficha de Stripe que falta por eliminar: la anotada al suprimir o, en las supresiones anteriores a este paso, la de la cuenta. */
function fichaStripe(s: SupresionRow): string | null {
  return s.stripe_cliente ?? getWorkspace(s.workspace_id)?.stripe_customer_id ?? null;
}

/**
 * Elimina la ficha del cliente en Stripe; el historial de cobros se queda
 * (`stripeficha.ts`). No detiene la supresión: con deuda, algo abierto en
 * Stripe o un fallo, queda anotado y `supresionesTick` lo repite.
 */
async function pasoStripe(supresionId: string, ahora: number): Promise<void> {
  const s = negocioGet<SupresionRow>('SELECT * FROM supresiones WHERE id = ?', supresionId)!;
  const cliente = fichaStripe(s);
  if (!cliente) return;
  // Se anota antes de llamar: dos pasadas seguidas no se solapan.
  negocioRun('UPDATE supresiones SET stripe_at = ? WHERE id = ?', ahora, s.id);
  const conDeuda = !!s.deuda && !s.cobro_cerrado_at;
  const r: ResultadoFicha = conDeuda ? { estado: 'espera', motivo: 'Tiene facturas pendientes de cobro.' } : await eliminarFichaStripe(getStripeSecretKey(), cliente);
  const eliminada = r.estado === 'eliminada';
  transaction(() => {
    negocioRun(
      'UPDATE supresiones SET stripe_cliente = ?, stripe_estado = ?, stripe_motivo = ? WHERE id = ?',
      eliminada ? null : cliente,
      r.estado,
      r.estado === 'eliminada' ? null : r.motivo,
      s.id,
    );
    if (eliminada) negocioRun('UPDATE workspaces SET stripe_customer_id = NULL WHERE id = ?', s.workspace_id);
  });
  if (eliminada) auditSystem('supresion_stripe', 'ficha de cliente eliminada', { type: 'workspace', id: s.workspace_id });
}

/** Desde cuándo se envían los certificados (ms), o null si esperan. Falla cerrado: sin un valor válido, esperan. */
export function envioCertificados(): number | null {
  const desde = Number(getSetting(AJUSTE_ENVIO));
  return Number.isFinite(desde) && desde > 0 ? desde : null;
}

/** Activa o detiene el envío de los certificados (Legal, 22-12-2026). Al activarlo, `supresionesTick` envía los que esperan. */
export function activarEnvioCertificados(activo: boolean, ahora = Date.now()): void {
  if (activo === (envioCertificados() !== null)) return;
  setSetting(AJUSTE_ENVIO, activo ? String(ahora) : null);
}

/** Supresiones hechas cuyo certificado no ha salido. Solo el código: el contacto no se enseña. */
export function certificadosEnEspera(): { id: string; codigo: string | null; hechaEn: number; falta: string | null }[] {
  return negocioAll(
    "SELECT id, codigo, hecha_at AS hechaEn, CASE WHEN borrado_real_at IS NULL THEN borrado_real_falta END AS falta FROM supresiones WHERE estado = 'hecha' AND certificado_at IS NULL AND contacto IS NOT NULL ORDER BY hecha_at",
  );
}

/**
 * Peticiones con más de `DIAS_AVISO_PLAZO` días y sin certificado: hay que
 * contestar al cliente. Con su correo, bloqueado para todo lo demás (Legal).
 */
export function peticionesFueraDePlazo(ahora = Date.now()): { id: string; codigo: string | null; pedidaEn: number; contacto: string }[] {
  return negocioAll(
    'SELECT id, codigo, created_at AS pedidaEn, contacto FROM supresiones WHERE certificado_at IS NULL AND contacto IS NOT NULL AND created_at <= ? ORDER BY created_at',
    ahora - DIAS_AVISO_PLAZO * DAY_MS,
  );
}

/** Quita el nombre y el texto de la renuncia, que puede nombrar a alguien: queda que la hubo y su fecha. */
function vaciarNombre(s: SupresionRow): void {
  const entrega = s.entrega.startsWith('renuncia: ') ? `renuncia por escrito, anotada el ${fechaEs(s.created_at)}` : s.entrega;
  negocioRun('UPDATE supresiones SET nombre = ?, entrega = ? WHERE id = ?', NOMBRE_SUPRIMIDO, entrega, s.id);
}

/** Vacía el contacto cuando acaba su plazo, también en el registro de correo. true si ya no queda. */
function vencerContacto(s: SupresionRow, ahora: number): boolean {
  if (!s.contacto) return true;
  const vence = s.certificado_at
    ? s.certificado_at + DIAS_CONTACTO_TRAS_CERTIFICADO * DAY_MS
    : s.created_at + DIAS_CONTACTO_SIN_CERTIFICADO * DAY_MS;
  if (ahora < vence) return false;
  transaction(() => {
    negocioRun("UPDATE mail_log SET to_addr = '' WHERE kind = 'legal_supresion' AND to_addr = ?", s.contacto);
    negocioRun('UPDATE supresiones SET contacto = NULL WHERE id = ?', s.id);
    // Con la supresión a medias el nombre aún hace falta para confirmarla.
    if (s.estado === 'hecha') vaciarNombre(s);
  });
  if (!s.certificado_at) auditSystem('supresion_sin_certificado', `contacto borrado a los ${DIAS_CONTACTO_SIN_CERTIFICADO} días`, { type: 'workspace', id: s.workspace_id });
  return true;
}

/**
 * ¿Ha vuelto su correo? Restaurar solo Mailway desde una copia antigua lo
 * recupera, y Mailway no sabe que se había eliminado.
 */
async function correoReaparecido(s: SupresionRow, ids: readonly string[]): Promise<string | null> {
  try {
    let vuelve = (await clientesDeCorreo(s.workspace_id)).length > 0;
    for (const clientId of ids) {
      if (vuelve) break;
      try {
        await getSummary(clientId);
        vuelve = true;
      } catch (err) {
        if (!noExisteEnMailway(err)) throw err;
      }
    }
    return vuelve ? 'El correo de esta cuenta ha vuelto a Mailway, probablemente al restaurar una copia. Hay que eliminarlo otra vez.' : null;
  } catch {
    return 'Mailway no responde: no se puede comprobar el borrado del correo.';
  }
}

/** ¿Ya no está lo suprimido en ningún fichero? Se anota la primera vez que se comprueba. */
async function comprobarBorradoReal(s: SupresionRow, ahora: number): Promise<boolean> {
  if (s.borrado_real_at) return true;
  if (s.borrado_real_intento_at && ahora - s.borrado_real_intento_at < ESPERA_BORRADO_REAL_MS) return false;
  const correo = (JSON.parse(s.pasos) as Pasos).correo;
  const falta =
    (await faltaPorBorrar(correo?.sinCorreo ? null : (correo?.at ?? s.hecha_at ?? ahora))) ??
    (correo?.sinCorreo ? null : await correoReaparecido(s, correo?.ids ?? []));
  negocioRun('UPDATE supresiones SET borrado_real_at = ?, borrado_real_intento_at = ?, borrado_real_falta = ? WHERE id = ?', falta ? null : ahora, ahora, falta, s.id);
  if (!falta) auditSystem('supresion_borrado_real', 'comprobado', { type: 'workspace', id: s.workspace_id });
  return !falta;
}

/**
 * Envía el certificado si falta. Sale solo con el borrado real comprobado y el
 * envío activado; al salir, la fila pierde el nombre. El contacto tiene sus
 * propios plazos (`vencerContacto`).
 */
async function cerrarSupresion(s: SupresionRow, ahora = Date.now()): Promise<void> {
  if (vencerContacto(s, ahora)) {
    if (s.nombre !== NOMBRE_SUPRIMIDO) vaciarNombre(s);
    return;
  }
  if (s.certificado_at) return;
  if (!(await comprobarBorradoReal(s, ahora))) return;
  // Un fallo pasajero de Stripe no es un pago pendiente: se espera un día antes de decirlo.
  if (s.stripe_estado === 'fallo' && ahora - (s.hecha_at ?? ahora) < MARGEN_CERTIFICADO_STRIPE_MS) return;
  if (envioCertificados() === null) return;
  await enviarCertificado(negocioGet<SupresionRow>('SELECT * FROM supresiones WHERE id = ?', s.id)!);
  const f = negocioGet<SupresionRow>('SELECT * FROM supresiones WHERE id = ?', s.id)!;
  if (f.certificado_at) vaciarNombre(f);
}

/** A los 20 días sin certificado, aviso a la administración, una vez: Legal prepara la respuesta al cliente. */
function avisarPlazos(ahora: number): void {
  for (const p of peticionesFueraDePlazo(ahora)) {
    if (!negocioRun('UPDATE supresiones SET aviso_plazo_at = ? WHERE id = ? AND aviso_plazo_at IS NULL', ahora, p.id)) continue;
    void notifyAdmin({
      subject: `Supresión sin certificado: hay que contestar al cliente ${p.codigo ?? ''}`.trim(),
      soloSkyway: true,
      heading: 'Una supresión lleva 20 días sin certificado',
      paragraphs: [
        `El cliente pidió la supresión el ${fechaEs(p.pedidaEn)} y su certificado no ha salido. Hay que contestarle antes de que se cumpla un mes: Legal prepara la respuesta y Atención la envía.`,
        'El correo del cliente está en Área de clientes → «Certificados de supresión». Solo se puede usar para esta respuesta.',
      ],
      details: [{ label: 'Cliente', value: p.codigo ?? p.id }],
      type: 'sistema',
      dedupeKey: `supresion-plazo:${p.id}`,
    });
  }
}

/** Certificado de supresión: correo al contacto guardado antes de borrar. */
async function enviarCertificado(s: SupresionRow): Promise<void> {
  if (!s.contacto || !mailReady()) return;
  const pasos: Pasos = JSON.parse(s.pasos);
  // La del borrado real: desde ella cuentan también las copias, que hasta entonces llevaban los ficheros sin limpiar.
  const hecha = s.borrado_real_at ?? Date.now();
  const borrado = [
    'Los datos de tu cuenta y de las personas con acceso, sus accesos y sus claves.',
    pasos.correo?.sinCorreo
      ? 'No tenías correo con nosotros.'
      : `Tu correo: ${pasos.correo?.dominios ?? 0} dominio(s) con sus buzones y su contenido.`,
    `Tus webs y aplicaciones: ${pasos.proyectos?.proyectos ?? 0} proyecto(s), con sus ficheros, bases de datos y copias.`,
    'Tus conversaciones de WhatsApp, solicitudes y el detalle de los correos enviados.',
    ...(hayDeclaraciones(s.workspace_id) ? ['Las fotografías y los textos que enviaste para tu web.'] : []),
  ];
  const documentos = documentosConservados(s.workspace_id);
  const fichaPendiente = fichaStripe(s) !== null;
  const conservado = [
    documentos.pagos
      ? 'Las facturas y sus justificantes, bloqueados durante 6 años (Código de Comercio, art. 30).'
      : 'Las facturas, bloqueadas durante 6 años (Código de Comercio, art. 30).',
    'La aceptación del contrato de encargo y de las condiciones de dominios, bloqueada durante 5 años (Código Civil, art. 1964.2).',
    ...(hayDeclaraciones(s.workspace_id) ? ['Tu declaración sobre los derechos de las fotografías y los textos de tu web, bloqueada durante 5 años por el mismo motivo.'] : []),
    ...(negocioGet('SELECT 1 FROM aceptaciones_legales WHERE workspace_id = ? AND documento = ? LIMIT 1', s.workspace_id, DOCUMENTO_CONFORMIDAD)
      ? ['La conformidad con la web entregada y el presupuesto aceptado al que se refiere, bloqueados durante 5 años desde el fin del contrato para atender posibles reclamaciones.']
      : []),
    // Textos de Legal (22-12-2026).
    ...(documentos.contratos ? ['Los contratos y documentos firmados, y los archivados que los justifican, bloqueados durante 5 años por el mismo motivo.'] : []),
    ...(documentos.reclamaciones ? ['Los documentos relacionados con una reclamación abierta, bloqueados hasta que se resuelva y durante 5 años como mínimo.'] : []),
    ...(s.deuda
      ? ['Mientras haya importes pendientes, los datos necesarios para reclamarlos (nombre, NIF, dirección, correo y presupuestos aceptados), bloqueados hasta el cobro o como máximo 5 años.']
      : []),
    ...(conservaTitular(s.workspace_id)
      ? [
          `Los dominios que siguen a tu nombre, su fecha de caducidad y tu nombre y correo, para avisarte antes de que caduquen. Se borran ${DIAS_TITULAR} días después de la caducidad o del traslado. La empresa en la que está registrado el dominio (Dondominio o Cloudflare) conserva además los datos del titular mientras esté registrado y durante el tiempo que le exijan sus normas.`,
        ]
      : []),
    'El registro de seguridad de la plataforma, que se borra a los 12 meses.',
    ...(pasos.correo?.sinCorreo ? [] : ['Los datos de tráfico del correo (no su contenido), 12 meses, por obligación legal (Ley 25/2007).']),
  ];
  const r = await sendBrandMail({
    to: s.contacto,
    kind: 'legal_supresion',
    workspaceId: null,
    subject: 'Certificado de supresión de tus datos',
    heading: 'Certificado de supresión',
    paragraphs: [
      `Te confirmamos que el ${fechaEs(hecha)} se suprimieron los datos de la cuenta «${s.nombre}» en ${brandName()}.`,
      `Se ha suprimido: ${borrado.join(' ')}`,
      `Se conserva solo lo siguiente, bloqueado cuando la ley lo exige: ${conservado.join(' ')}`,
      ...(fichaPendiente
        ? ['Tu ficha de cliente en Stripe se eliminará cuando se resuelvan los pagos pendientes.']
        : s.stripe_estado === 'eliminada'
          ? [
              'Hemos eliminado tu ficha de cliente en Stripe, el servicio de pago. El historial de tus pagos se conserva durante 6 años como justificante de las facturas. Stripe conserva además, como responsable, los datos que le exige la ley.',
            ]
          : []),
      `Las copias de seguridad caducan automáticamente: como tarde el ${fechaEs(hecha + DIAS_COPIAS * DAY_MS)} no quedará en ellas ninguno de los datos suprimidos. Si antes se restaura una copia, la supresión se vuelve a aplicar.`,
      'Los dominios registrados a tu nombre siguen siendo tuyos: si no los has trasladado, puedes pedirnos el código de traslado respondiendo a este correo.',
    ],
    details: [
      { label: 'Referencia', value: s.id },
      { label: 'Fecha', value: fechaEs(hecha) },
    ],
    idempotencyKey: `supresion:${s.id}`,
  });
  if (r.ok) negocioRun('UPDATE supresiones SET certificado_at = ? WHERE id = ?', Date.now(), s.id);
}

// ---------------------------------------------------------------------------
// Tick y restauraciones
// ---------------------------------------------------------------------------

/** Reintenta las supresiones pendientes (cada 15 min como mucho). */
export async function supresionesTick(ahora = Date.now()): Promise<void> {
  const pendientes = negocioAll<SupresionRow>(
    "SELECT * FROM supresiones WHERE estado = 'pendiente' AND (intento_at IS NULL OR intento_at <= ?)",
    ahora - ESPERA_REINTENTO_MS,
  );
  for (const s of pendientes) await aplicarSupresion(s, ahora);
  cerrarCobros(ahora); // antes que Stripe: sin deuda, la ficha ya se puede eliminar
  const fichas = negocioAll<{ id: string }>(
    `SELECT s.id FROM supresiones s LEFT JOIN workspaces w ON w.id = s.workspace_id
      WHERE s.estado = 'hecha' AND COALESCE(s.stripe_cliente, w.stripe_customer_id) IS NOT NULL
        AND (s.stripe_at IS NULL OR s.stripe_at <= ?)`,
    ahora - ESPERA_STRIPE_MS,
  );
  for (const f of fichas) await pasoStripe(f.id, ahora);
  // Certificados que esperan y plazos del contacto.
  for (const s of negocioAll<SupresionRow>('SELECT * FROM supresiones WHERE contacto IS NOT NULL')) {
    if (s.estado === 'hecha') await cerrarSupresion(s, ahora);
    else vencerContacto(s, ahora);
  }
  avisarPlazos(ahora);
  borrarDominiosDeSuprimidas(ahora);
}

/**
 * Lo prometido en el certificado: los datos que se guardaban para cobrar se
 * borran en cuanto no queda deuda o, como máximo, a los 5 años.
 */
function cerrarCobros(ahora: number): void {
  const limite = haceMeses(ahora, MESES_PARA_COBRAR);
  const abiertas = negocioAll<SupresionRow>("SELECT * FROM supresiones WHERE estado = 'hecha' AND deuda = 1 AND cobro_cerrado_at IS NULL");
  for (const s of abiertas) {
    const vencida = s.hecha_at !== null && s.hecha_at <= limite;
    if (!vencida && tieneDeuda(s.workspace_id)) continue;
    transaction(() => {
      vaciarDatosPersonales(s, false);
      anonimizarCuenta(s);
      negocioRun('UPDATE supresiones SET cobro_cerrado_at = ? WHERE id = ?', ahora, s.id);
    });
    auditSystem('supresion_cobro_cerrado', vencida ? 'han pasado 5 años' : 'sin importes pendientes', { type: 'workspace', id: s.workspace_id });
  }
}

const MOTIVO_DATOS_POSTERIORES = 'La cuenta tiene datos posteriores a su supresión. No se borra nada hasta que se revise.';

/** Personas, proyectos o la propia cuenta creados después de suprimirla: no pueden venir de una copia anterior. */
function hayDatosPosteriores(workspaceId: string, hechaAt: number): boolean {
  return !!negocioGet(
    `SELECT 1 AS n FROM users WHERE workspace_id = ? AND created_at > ?
      UNION ALL SELECT 1 FROM projects WHERE workspace_id = ? AND created_at > ?
      UNION ALL SELECT 1 FROM workspaces WHERE id = ? AND created_at > ? LIMIT 1`,
    workspaceId,
    hechaAt,
    workspaceId,
    hechaAt,
    workspaceId,
    hechaAt,
  );
}

function avisarDatosPosteriores(s: SupresionRow): void {
  void notifyAdmin({
    subject: 'Una cuenta suprimida tiene datos nuevos',
    soloSkyway: true,
    heading: 'Una cuenta suprimida tiene datos nuevos',
    paragraphs: [
      `La cuenta ${s.codigo ?? s.workspace_id} se suprimió el ${fechaEs(s.hecha_at ?? s.created_at)} y tiene personas o proyectos creados después.`,
      'No se ha borrado nada. Si el cliente ha vuelto, crea una cuenta nueva y pasa a ella sus datos.',
    ],
    type: 'sistema',
    dedupeKey: `supresion-datos-nuevos:${s.id}`,
  });
}

/** Para repetir la supresión desde el principio sin olvidar que tuvo correo: en Mailway puede no quedar ya nada suyo. */
function pasosParaRepetir(pasos: unknown): string {
  let correo: Pasos['correo'];
  try {
    correo = (JSON.parse(String(pasos)) as Pasos | null)?.correo;
  } catch {
    /* Una fila importada sin pasos legibles. */
  }
  const clientes = Number(correo?.clientes) || 0;
  return clientes > 0 ? JSON.stringify({ correo: { hecho: false, clientes, dominios: Number(correo?.dominios) || 0 } }) : '{}';
}

/**
 * Tras restaurar una copia anterior a una supresión, sus datos reaparecen.
 * Al arrancar, toda supresión hecha cuya cuenta vuelve a tener personas,
 * proyectos o datos sin anonimizar se reabre desde el principio. Si alguno es
 * posterior a la supresión no es de una copia: se avisa y no se toca.
 */
export function revisarSupresiones(): number {
  let reabiertas = 0;
  for (const s of negocioAll<SupresionRow>("SELECT * FROM supresiones WHERE estado = 'hecha'")) {
    const ws = getWorkspace(s.workspace_id);
    const guardaParaCobrar = !!s.deuda && !s.cobro_cerrado_at;
    const restos =
      listWorkspaceUsers(s.workspace_id).length > 0 ||
      listWorkspaceProjects(s.workspace_id).length > 0 ||
      (ws && (s.anonimizada ? !guardaParaCobrar && !ws.name.startsWith('Cliente suprimido') : true));
    if (!restos) continue;
    if (hayDatosPosteriores(s.workspace_id, s.hecha_at ?? s.created_at)) {
      avisarDatosPosteriores(s);
      continue;
    }
    negocioRun(
      "UPDATE supresiones SET estado = 'pendiente', pasos = ?, intento_at = NULL, borrado_real_at = NULL, borrado_real_intento_at = NULL, borrado_real_falta = NULL, motivo = 'Se restauró una copia anterior: la supresión se vuelve a aplicar.' WHERE id = ?",
      pasosParaRepetir(s.pasos),
      s.id,
    );
    auditSystem('supresion_reabierta', 'restauración de una copia', { type: 'workspace', id: s.workspace_id });
    reabiertas += 1;
  }
  return reabiertas;
}

/**
 * Al restaurar una copia anterior, su `skyway.db` no tiene las supresiones
 * hechas después. `scripts/copias/` deja en `DATA_DIR/supresiones-tras-restaurar.json`
 * las filas de `supresiones` de la copia más reciente; al arrancar se importan
 * las que falten (como pendientes, desde el principio, y con la misma regla: si la
 * cuenta tiene datos posteriores a la supresión, `aplicarSupresion` no borra nada). El fichero se borra
 * siempre, también si no se puede leer (condición de Ciberseguridad: no queda
 * en el volumen); en ese caso se avisa, sin su contenido, de que hay que
 * repetir la importación.
 */
export function importarSupresionesTrasRestaurar(dataDir: string): number {
  const ruta = path.join(dataDir, 'supresiones-tras-restaurar.json');
  if (!fs.existsSync(ruta)) return 0;
  let filas: unknown;
  try {
    filas = JSON.parse(fs.readFileSync(ruta, 'utf8'));
  } catch {
    borrarFichero(ruta);
    auditSystem('supresion_reabierta', 'no se ha podido leer supresiones-tras-restaurar.json');
    void notifyAdmin({
      subject: 'Supresiones sin volver a aplicar tras restaurar',
      soloSkyway: true,
      heading: 'No se han podido importar las supresiones tras restaurar una copia',
      paragraphs: [
        'El fichero con las supresiones posteriores a la copia no se ha podido leer y se ha borrado.',
        'Vuelve a generarlo con «node server/dist/tools/copias.js supresiones <ruta>» sobre la copia más reciente y reinicia el panel.',
      ],
      type: 'sistema',
      dedupeKey: 'supresiones-tras-restaurar',
    });
    return 0;
  }
  let nuevas = 0;
  for (const f of Array.isArray(filas) ? filas : []) {
    const r = f as Partial<SupresionRow>;
    if (typeof r.id !== 'string' || !/^sup_[A-Za-z0-9_-]{4,60}$/.test(r.id) || typeof r.workspace_id !== 'string') continue;
    const via = r.via === 'correo_cuenta' || r.via === 'sesion_cliente' || r.via === 'fin_contrato' ? r.via : 'fin_contrato';
    nuevas += negocioRun(
      `INSERT OR IGNORE INTO supresiones (id, workspace_id, estado, motivo, pasos, deuda, anonimizada, contacto, nombre, codigo, via, entrega, pedida_por, created_at, hecha_at, certificado_at, stripe_cliente)
       VALUES (?, ?, 'pendiente', 'Se restauró una copia anterior: la supresión se vuelve a aplicar.', ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      r.id,
      r.workspace_id.slice(0, 80),
      pasosParaRepetir(r.pasos),
      r.deuda ? 1 : 0,
      typeof r.contacto === 'string' ? r.contacto.slice(0, 200) : null,
      typeof r.nombre === 'string' ? r.nombre.slice(0, 200) : NOMBRE_SUPRIMIDO,
      typeof r.codigo === 'string' ? r.codigo.slice(0, 40) : null,
      via,
      typeof r.entrega === 'string' ? r.entrega.slice(0, 600) : 'restaurada',
      typeof r.pedida_por === 'string' ? r.pedida_por.slice(0, 200) : 'restauración',
      Number(r.created_at) || Date.now(),
      Number(r.hecha_at) || null,
      // El certificado ya se envió: no se repite.
      Number(r.certificado_at) || null,
      typeof r.stripe_cliente === 'string' && ID_CLIENTE_STRIPE.test(r.stripe_cliente) ? r.stripe_cliente : null,
    );
  }
  // Importadas ya en la base: el fichero no se conserva en /data.
  borrarFichero(ruta);
  if (nuevas) auditSystem('supresion_reabierta', `${nuevas} supresiones importadas tras restaurar una copia`);
  return nuevas;
}

function borrarFichero(ruta: string): void {
  try {
    fs.rmSync(ruta, { force: true });
  } catch {
    /* Sin permiso para borrarlo: se intenta en el próximo arranque. */
  }
}
