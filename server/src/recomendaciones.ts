/**
 * Recomendaciones entre clientes: el código de cada cuenta, a quién ha
 * recomendado y si tiene un descuento pendiente.
 *
 * Reglas (condiciones de Legal, docs/RECOMENDACIONES.md):
 * - Premio: un descuento de importe fijo, sin IVA, en la próxima renovación anual
 *   de la web o en el pago único de la próxima contratación. Nunca en el dominio,
 *   y solo si lo que se cobra supera el descuento: si no, sigue pendiente. Así no
 *   se pierde una parte ni hay facturas a cero (Finanzas).
 * - Uno por año natural y uno pendiente como máximo.
 * - Apagado por defecto. Lo activa un administrador con su sesión, y solo con los
 *   productos elegidos. Apagarlo no quita los premios concedidos.
 * - Quien recomienda nunca sabe a quién: solo si tiene un descuento y desde cuándo.
 * - «Utilizado» sale de los documentos: una factura no anulada, o un presupuesto
 *   enviado o aceptado, con la línea del descuento. Si la factura se borra o se
 *   anula, o el presupuesto se rechaza, caduca o se cancela, vuelve a estar pendiente.
 *
 * Aquí no se importa ni la facturación ni los presupuestos: los dos importan
 * este módulo. Cuándo se concede un premio está en `premiosrecomendacion.ts`.
 */
import crypto from 'crypto';
import { ALFABETO_CODIGO_CLIENTE, getProduct, getSetting, getWorkspace, negocioAll, negocioGet, negocioRun, setSetting } from './db';
import { aniversario, primeraRenovacion } from './cuotaanual';
import type { SubscriptionRow } from './types';
import { id as newId, safeParse } from './util';

export type EstadoRecomendacion = 'indicada' | 'concedida' | 'descartada' | 'anulada';

export interface RecomendacionRow {
  id: string;
  workspace_id: string;
  quote_id: string | null;
  estado: EstadoRecomendacion;
  motivo: string | null;
  condiciones: string;
  descuento_cents: number;
  created_at: number;
  concedida_at: number | null;
  cerrada_at: number | null;
}

export interface AjustesRecomendaciones {
  activo: boolean;
  /** Productos que cuentan cuando los contrata el negocio recomendado. */
  productosWeb: string[];
  /** Cuota anual de quien puede recomendar; en su renovación se aplica el descuento. */
  productoRenovacion: string | null;
  /** Importe del descuento, sin IVA. */
  descuentoCents: number;
  /** Versión de las condiciones publicadas en la web. */
  condiciones: string;
  /** Desde cuándo es válido el programa (la primera activación de esa versión). */
  desde: number | null;
}

export class ErrorRecomendacion extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Ajustes
// ---------------------------------------------------------------------------

const AJUSTE = 'recomendaciones';
const POR_DEFECTO: AjustesRecomendaciones = { activo: false, productosWeb: [], productoRenovacion: null, descuentoCents: 2000, condiciones: '1.0', desde: null };

const esCuotaAnual = (id: string | null): boolean => {
  const p = id ? getProduct(id) : undefined;
  return !!p && p.active === 1 && p.interval === 'yearly';
};

export function ajustesRecomendaciones(): AjustesRecomendaciones {
  const g = safeParse<Partial<AjustesRecomendaciones>>(getSetting(AJUSTE) ?? '{}', {});
  return { ...POR_DEFECTO, ...g };
}

/** ¿Admite códigos nuevos? Falla cerrado: sin sus productos vigentes, no. */
export function programaActivo(a = ajustesRecomendaciones()): boolean {
  return a.activo && a.productosWeb.some((id) => getProduct(id)?.active === 1) && esCuotaAnual(a.productoRenovacion);
}

export function guardarAjustesRecomendaciones(cambio: Partial<Omit<AjustesRecomendaciones, 'desde'>>, ahora = Date.now()): AjustesRecomendaciones {
  const antes = ajustesRecomendaciones();
  const a: AjustesRecomendaciones = { ...antes, ...cambio };
  for (const id of a.productosWeb) {
    if (!getProduct(id)) throw new ErrorRecomendacion(400, 'producto', 'Uno de los productos elegidos ya no existe.');
  }
  if (a.productoRenovacion && !esCuotaAnual(a.productoRenovacion)) {
    throw new ErrorRecomendacion(400, 'producto', 'La renovación debe ser un producto activo con cuota anual.');
  }
  if (a.activo && !programaActivo(a)) {
    throw new ErrorRecomendacion(409, 'incompleto', 'Antes de activar el programa, elige los productos que cuentan y la renovación de los clientes que participan.');
  }
  // El importe está escrito en las condiciones publicadas: cambiarlo pide una versión nueva.
  if (antes.desde !== null && a.descuentoCents !== antes.descuentoCents && a.condiciones === antes.condiciones) {
    throw new ErrorRecomendacion(409, 'condiciones', 'Para cambiar el importe, publica antes una versión nueva de las condiciones e indícala aquí.');
  }
  // La fecha de las condiciones es la de su primera activación, no la de cada encendido.
  if (a.activo && (a.desde === null || a.condiciones !== antes.condiciones)) a.desde = ahora;
  setSetting(AJUSTE, JSON.stringify(a));
  return a;
}

// ---------------------------------------------------------------------------
// Código de cada cuenta
// ---------------------------------------------------------------------------

const LARGO_CODIGO = 8;

/** «abcd-2345» → «ABCD2345»; null si no puede ser un código. */
export function normalizarCodigo(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 40) return null;
  const c = v.toUpperCase().replace(/[\s-]/g, '');
  return c.length === LARGO_CODIGO && [...c].every((x) => ALFABETO_CODIGO_CLIENTE.includes(x)) ? c : null;
}

/** El código de la cuenta; se crea la primera vez que hace falta. */
export function codigoDeCuenta(workspaceId: string): string {
  const leer = () => negocioGet<{ codigo: string }>('SELECT codigo FROM recomendaciones_codigos WHERE workspace_id = ?', workspaceId)?.codigo;
  for (let intento = 0; intento < 20; intento++) {
    const actual = leer();
    if (actual) return actual;
    let codigo = '';
    for (let i = 0; i < LARGO_CODIGO; i++) codigo += ALFABETO_CODIGO_CLIENTE[crypto.randomInt(ALFABETO_CODIGO_CLIENTE.length)];
    // OR IGNORE: si el código ya es de otra cuenta, se sortea otro.
    negocioRun('INSERT OR IGNORE INTO recomendaciones_codigos (workspace_id, codigo, created_at) VALUES (?, ?, ?)', workspaceId, codigo, Date.now());
  }
  throw new Error('No se ha podido asignar un código de recomendación.');
}

function cuentaDelCodigo(codigo: string): string | null {
  return negocioGet<{ workspace_id: string }>('SELECT workspace_id FROM recomendaciones_codigos WHERE codigo = ?', codigo)?.workspace_id ?? null;
}

/** La cuota anual activa con la que la cuenta participa, o null si no puede recomendar. */
export function cuotaParaParticipar(workspaceId: string): SubscriptionRow | null {
  const { productoRenovacion } = ajustesRecomendaciones();
  if (!productoRenovacion || getWorkspace(workspaceId)?.status !== 'active') return null;
  return (
    negocioGet<SubscriptionRow>(
      "SELECT * FROM workspace_subscriptions WHERE workspace_id = ? AND product_id = ? AND interval = 'yearly' AND status = 'active' ORDER BY started_at LIMIT 1",
      workspaceId,
      productoRenovacion,
    ) ?? null
  );
}

// ---------------------------------------------------------------------------
// Unir un presupuesto con un código
// ---------------------------------------------------------------------------

export function recomendacionDePresupuesto(quoteId: string): RecomendacionRow | null {
  return negocioGet<RecomendacionRow>('SELECT * FROM recomendaciones WHERE quote_id = ?', quoteId) ?? null;
}

/**
 * Anota de qué código viene un presupuesto. Devuelve null, sin error, si el
 * código no vale: llega de un formulario público y no se dice si existe.
 */
export function vincularRecomendacion(quoteId: string, crudo: unknown): RecomendacionRow | null {
  const codigo = normalizarCodigo(crudo);
  if (!codigo) return null;
  const a = ajustesRecomendaciones();
  if (!programaActivo(a)) return null;
  const workspaceId = cuentaDelCodigo(codigo);
  if (!workspaceId || !cuotaParaParticipar(workspaceId)) return null;
  negocioRun(
    "INSERT OR IGNORE INTO recomendaciones (id, workspace_id, quote_id, estado, condiciones, descuento_cents, created_at) VALUES (?, ?, ?, 'indicada', ?, ?, ?)",
    newId('rec'),
    workspaceId,
    quoteId,
    a.condiciones,
    a.descuentoCents,
    Date.now(),
  );
  return recomendacionDePresupuesto(quoteId);
}

/** El código que venía en la solicitud de la que nace el presupuesto. */
export function vincularDesdeSolicitud(quoteId: string, requestId: string): void {
  const r = negocioGet<{ meta: string }>('SELECT meta FROM requests WHERE id = ?', requestId);
  if (r) vincularRecomendacion(quoteId, safeParse<Record<string, unknown>>(r.meta, {}).recomendacion);
}

/** Una copia del presupuesto conserva la recomendación: suele sustituir a uno caducado. */
export function copiarRecomendacion(desdeQuoteId: string, aQuoteId: string): void {
  const r = recomendacionDePresupuesto(desdeQuoteId);
  if (!r || r.estado !== 'indicada') return;
  negocioRun(
    "INSERT OR IGNORE INTO recomendaciones (id, workspace_id, quote_id, estado, condiciones, descuento_cents, created_at) VALUES (?, ?, ?, 'indicada', ?, ?, ?)",
    newId('rec'),
    r.workspace_id,
    aQuoteId,
    r.condiciones,
    r.descuento_cents,
    r.created_at,
  );
}

/** Quita la recomendación de un presupuesto que aún no ha dado premio. */
export function desvincularRecomendacion(quoteId: string): boolean {
  return negocioRun("DELETE FROM recomendaciones WHERE quote_id = ? AND estado = 'indicada'", quoteId) > 0;
}

// ---------------------------------------------------------------------------
// Premio pendiente y utilizado
// ---------------------------------------------------------------------------

type Premio = Pick<RecomendacionRow, 'id' | 'workspace_id'>;

/** Facturas no anuladas (también borradores) que llevan ya este descuento. */
function facturasDelPremio(r: Premio): string[] {
  return negocioAll<{ id: string }>(
    `SELECT DISTINCT i.id FROM workspace_invoices i, json_each(i.lines) l
      WHERE i.workspace_id = ? AND i.status <> 'void' AND json_extract(l.value, '$.recomendacionId') = ?`,
    r.workspace_id,
    r.id,
  ).map((f) => f.id);
}

export interface PresupuestoDelPremio { id: string; number: string; status: string; deposit_invoice_id: string | null; balance_invoice_id: string | null }

/** Presupuestos que se lo han ofrecido al cliente: enviados o aceptados, en su versión vigente. */
export function presupuestosDelPremio(r: Premio): PresupuestoDelPremio[] {
  return negocioAll<PresupuestoDelPremio>(
    `SELECT DISTINCT q.id, q.number, q.status, q.deposit_invoice_id, q.balance_invoice_id
       FROM quotes q JOIN quote_versions v ON v.quote_id = q.id AND v.version = q.version, json_each(v.content, '$.lines') l
      WHERE q.workspace_id = ? AND q.status IN ('sent', 'changes_requested', 'accepted') AND json_extract(l.value, '$.recomendacionId') = ?`,
    r.workspace_id,
    r.id,
  );
}

export const facturaDelPremio = (r: Premio): string | null => facturasDelPremio(r)[0] ?? null;

/** ¿Está ya en una factura o en un presupuesto? `salvoPresupuesto`: el que se está preparando. */
export function premioUtilizado(r: Premio, salvoPresupuesto?: string): boolean {
  const presupuestos = presupuestosDelPremio(r);
  const suyo = presupuestos.find((q) => q.id === salvoPresupuesto);
  if (presupuestos.some((q) => q !== suyo)) return true;
  return facturasDelPremio(r).some((f) => f !== suyo?.deposit_invoice_id && f !== suyo?.balance_invoice_id);
}

/**
 * ¿Está ya aplicado? En una factura o en un presupuesto aceptado. Uno enviado solo
 * lo reserva: si el alta recomendada se devuelve antes de aceptarlo, se anula.
 */
export const premioAplicado = (r: Premio): boolean => facturasDelPremio(r).length > 0 || presupuestosDelPremio(r).some((q) => q.status === 'accepted');

/** ¿Se anuló el descuento, porque el alta recomendada se devolvió? */
export const premioAnulado = (id: string): boolean => !!negocioGet("SELECT 1 FROM recomendaciones WHERE id = ? AND estado = 'anulada'", id);

/**
 * ¿Puede aceptarse una versión enviada que lleva este descuento? Tiene que seguir
 * concedido, ser de la cuenta del presupuesto y no estar en otro documento: tras el
 * envío, la administración puede cambiar la cuenta, y eso libera la reserva.
 */
export function premioVigente(id: string, workspaceId: string | null, presupuesto: string): boolean {
  const r = negocioGet<Premio>("SELECT id, workspace_id FROM recomendaciones WHERE id = ? AND workspace_id = ? AND estado = 'concedida'", id, workspaceId);
  return !!r && !premioUtilizado(r, presupuesto);
}

/**
 * ¿Los descuentos que llevan estas líneas son de verdad? Lo que llega de fuera
 * solo puede citar uno concedido a esa cuenta, una vez y que no esté en otro
 * documento vivo. `propias` son las facturas que ya pueden llevarlo (el borrador
 * que se edita, la original que se rectifica).
 */
export function premiosValidos(workspaceId: string, lines: readonly { recomendacionId?: string }[], propias: readonly string[] = []): boolean {
  const ids = lines.flatMap((l) => (l.recomendacionId ? [l.recomendacionId] : []));
  if (new Set(ids).size !== ids.length) return false;
  const propia = (f: string | null): boolean => !!f && propias.includes(f);
  return ids.every((id) => {
    const r = { id, workspace_id: workspaceId };
    if (!negocioGet("SELECT 1 FROM recomendaciones WHERE id = ? AND workspace_id = ? AND estado = 'concedida'", id, workspaceId)) return false;
    return facturasDelPremio(r).every(propia) && presupuestosDelPremio(r).every((q) => propia(q.deposit_invoice_id) || propia(q.balance_invoice_id));
  });
}

/** El descuento concedido y sin utilizar de la cuenta, o null. */
export function premioPendiente(workspaceId: string, salvoPresupuesto?: string): RecomendacionRow | null {
  const concedidas = negocioAll<RecomendacionRow>("SELECT * FROM recomendaciones WHERE workspace_id = ? AND estado = 'concedida' ORDER BY concedida_at", workspaceId);
  return concedidas.find((r) => !premioUtilizado(r, salvoPresupuesto)) ?? null;
}

/** El descuento que se aplica a un importe sin IVA, o 0 si no lo supera: entonces sigue pendiente. */
export function descuentoAplicable(r: RecomendacionRow | null, baseCents: number): number {
  return r && baseCents > r.descuento_cents ? r.descuento_cents : 0;
}

/** ¿Esa anualidad es una renovación de la web a la que se aplica el premio? El alta no lo es. */
export function esRenovacionConPremio(sub: Pick<SubscriptionRow, 'product_id' | 'started_at' | 'created_at'>, venceMs: number): boolean {
  return sub.product_id === ajustesRecomendaciones().productoRenovacion && venceMs >= aniversario(sub.started_at, primeraRenovacion(sub));
}

export const ETIQUETA_PREMIO = 'Descuento por recomendación';

// ---------------------------------------------------------------------------
// Lo que ve el cliente
// ---------------------------------------------------------------------------

export interface VistaRecomendacionesCliente {
  disponible: boolean;
  codigo: string | null;
  condiciones: string | null;
  desde: number | null;
  /** Importe del descuento por recomendar, sin IVA. */
  descuentoCents: number | null;
  /** Descuento concedido y sin utilizar. */
  pendiente: { obtenidoEn: number; descuentoCents: number } | null;
  /** Descuentos ya utilizados, solo con sus fechas. */
  utilizados: { obtenidoEn: number }[];
}

/**
 * Lo que publica la web, o null si el programa no se ha activado nunca. Apagado
 * después (`activo: false`) se sigue dando: hay códigos guardados y descuentos
 * por aplicar, y la web mantiene las condiciones y las frases de privacidad.
 */
export function vistaPublica(): { activo: boolean; condiciones: string; desde: number; descuentoCents: number } | null {
  const a = ajustesRecomendaciones();
  return a.desde !== null ? { activo: programaActivo(a), condiciones: a.condiciones, desde: a.desde, descuentoCents: a.descuentoCents } : null;
}

/** Sin nombres ni importes de los demás: quien recomienda no sabe a quién le ha servido su código. */
export function vistaCliente(workspaceId: string): VistaRecomendacionesCliente {
  const a = ajustesRecomendaciones();
  const participa = programaActivo(a) && !!cuotaParaParticipar(workspaceId);
  const concedidas = negocioAll<RecomendacionRow>("SELECT * FROM recomendaciones WHERE workspace_id = ? AND estado = 'concedida' ORDER BY concedida_at", workspaceId);
  const pendiente = concedidas.find((r) => !premioUtilizado(r)) ?? null;
  return {
    disponible: participa,
    codigo: participa ? codigoDeCuenta(workspaceId) : null,
    condiciones: participa ? a.condiciones : null,
    desde: participa ? a.desde : null,
    descuentoCents: participa ? a.descuentoCents : null,
    pendiente: pendiente ? { obtenidoEn: pendiente.concedida_at!, descuentoCents: pendiente.descuento_cents } : null,
    utilizados: concedidas.filter((r) => r.id !== pendiente?.id && premioUtilizado(r)).map((r) => ({ obtenidoEn: r.concedida_at! })),
  };
}

// ---------------------------------------------------------------------------
// Supresión de los datos de una cuenta
// ---------------------------------------------------------------------------

/**
 * Borra la relación entre los dos clientes cuando se suprimen los datos de uno.
 * Si es el recomendado y el premio ya estaba concedido, se respeta: queda la
 * fila sin decir de quién vino.
 */
export function suprimirRecomendaciones(workspaceId: string): void {
  negocioRun('DELETE FROM recomendaciones WHERE workspace_id = ?', workspaceId);
  negocioRun('DELETE FROM recomendaciones_codigos WHERE workspace_id = ?', workspaceId);
  negocioRun("UPDATE recomendaciones SET quote_id = NULL WHERE estado = 'concedida' AND quote_id IN (SELECT id FROM quotes WHERE workspace_id = ?)", workspaceId);
  negocioRun('DELETE FROM recomendaciones WHERE quote_id IN (SELECT id FROM quotes WHERE workspace_id = ?)', workspaceId);
}
