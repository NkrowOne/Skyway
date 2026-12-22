/**
 * Recomendaciones entre clientes: el código de cada cuenta, a quién ha
 * recomendado y si tiene un descuento pendiente.
 *
 * Reglas (condiciones de Legal, docs/RECOMENDACIONES.md):
 * - Premio: el 100 % de la próxima renovación anual de la web, sin el dominio.
 *   Uno por año natural y uno pendiente como máximo.
 * - Apagado por defecto. Lo activa un administrador con su sesión, y solo con los
 *   productos elegidos. Apagarlo no quita los premios concedidos.
 * - Quien recomienda nunca sabe a quién: solo si tiene un descuento y desde cuándo.
 * - «Utilizado» sale de las facturas: una factura no anulada con la línea del
 *   premio. Si se borra o se anula, el premio vuelve a estar pendiente.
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
  created_at: number;
  concedida_at: number | null;
  cerrada_at: number | null;
}

export interface AjustesRecomendaciones {
  activo: boolean;
  /** Productos que cuentan cuando los contrata el negocio recomendado. */
  productosWeb: string[];
  /** Cuota anual que se descuenta a quien recomienda. */
  productoRenovacion: string | null;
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
const POR_DEFECTO: AjustesRecomendaciones = { activo: false, productosWeb: [], productoRenovacion: null, condiciones: '1.0', desde: null };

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
    throw new ErrorRecomendacion(409, 'incompleto', 'Antes de activar el programa, elige los productos que cuentan y la renovación que se descuenta.');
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
    "INSERT OR IGNORE INTO recomendaciones (id, workspace_id, quote_id, estado, condiciones, created_at) VALUES (?, ?, ?, 'indicada', ?, ?)",
    newId('rec'),
    workspaceId,
    quoteId,
    a.condiciones,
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
    "INSERT OR IGNORE INTO recomendaciones (id, workspace_id, quote_id, estado, condiciones, created_at) VALUES (?, ?, ?, 'indicada', ?, ?)",
    newId('rec'),
    r.workspace_id,
    aQuoteId,
    r.condiciones,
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

/** Facturas no anuladas (también borradores) que llevan ya este premio. */
function facturasDelPremio(r: Pick<RecomendacionRow, 'id' | 'workspace_id'>): { id: string; status: string }[] {
  return negocioAll<{ id: string; status: string }>(
    `SELECT DISTINCT i.id, i.status FROM workspace_invoices i, json_each(i.lines) l
      WHERE i.workspace_id = ? AND i.status <> 'void' AND json_extract(l.value, '$.recomendacionId') = ?`,
    r.workspace_id,
    r.id,
  );
}

export const facturaDelPremio = (r: Pick<RecomendacionRow, 'id' | 'workspace_id'>): { id: string; status: string } | null => facturasDelPremio(r)[0] ?? null;

/**
 * ¿Los premios que llevan estas líneas son de verdad? Una factura de 0 € con uno
 * se da por pagada y vale para renovar un dominio: lo que llega de fuera solo
 * puede citar un premio concedido a esa cuenta, una vez y que no esté en otra
 * factura viva. `propias` son las facturas que ya pueden llevarlo (el borrador
 * que se edita, la original que se rectifica).
 */
export function premiosValidos(workspaceId: string, lines: readonly { recomendacionId?: string }[], propias: readonly string[] = []): boolean {
  const ids = lines.flatMap((l) => (l.recomendacionId ? [l.recomendacionId] : []));
  if (new Set(ids).size !== ids.length) return false;
  return ids.every((id) => {
    if (!negocioGet("SELECT 1 FROM recomendaciones WHERE id = ? AND workspace_id = ? AND estado = 'concedida'", id, workspaceId)) return false;
    return facturasDelPremio({ id, workspace_id: workspaceId }).every((f) => propias.includes(f.id));
  });
}

/** El descuento concedido y sin utilizar de la cuenta, o null. */
export function premioPendiente(workspaceId: string): RecomendacionRow | null {
  const concedidas = negocioAll<RecomendacionRow>("SELECT * FROM recomendaciones WHERE workspace_id = ? AND estado = 'concedida' ORDER BY concedida_at", workspaceId);
  return concedidas.find((r) => !facturaDelPremio(r)) ?? null;
}

/** ¿Esa anualidad es una renovación de la web a la que se aplica el premio? El alta no lo es. */
export function esRenovacionConPremio(sub: Pick<SubscriptionRow, 'product_id' | 'started_at' | 'created_at'>, venceMs: number): boolean {
  return sub.product_id === ajustesRecomendaciones().productoRenovacion && venceMs >= aniversario(sub.started_at, primeraRenovacion(sub));
}

export function etiquetaPremio(workspaceId: string): string {
  return `Descuento por recomendación (código ${codigoDeCuenta(workspaceId)})`;
}

/** ¿Lleva la factura un premio? Con total 0 queda saldada al emitirla: no hay nada que cobrar. */
export function llevaPremio(lines: string): boolean {
  const l = safeParse<{ recomendacionId?: string }[]>(lines, []);
  return Array.isArray(l) && l.some((x) => !!x?.recomendacionId);
}

// ---------------------------------------------------------------------------
// Lo que ve el cliente
// ---------------------------------------------------------------------------

export interface VistaRecomendacionesCliente {
  disponible: boolean;
  codigo: string | null;
  condiciones: string | null;
  desde: number | null;
  renovacionCents: number | null;
  /** Descuento concedido y sin utilizar. */
  pendiente: { obtenidoEn: number } | null;
  /** Descuentos ya utilizados, solo con sus fechas. */
  utilizados: { obtenidoEn: number }[];
}

/** Precio de tarifa de la renovación, sin IVA: el único sitio de donde lo lee la web. */
export function renovacionCents(a = ajustesRecomendaciones()): number | null {
  return a.productoRenovacion ? (getProduct(a.productoRenovacion)?.price_cents ?? null) : null;
}

/**
 * Lo que publica la web, o null si el programa no se ha activado nunca. Apagado
 * después (`activo: false`) se sigue dando: hay códigos guardados y descuentos
 * por aplicar, y la web mantiene las condiciones y las frases de privacidad.
 */
export function vistaPublica(): { activo: boolean; condiciones: string; desde: number; renovacionCents: number } | null {
  const a = ajustesRecomendaciones();
  const cents = renovacionCents(a);
  return a.desde !== null && cents !== null ? { activo: programaActivo(a), condiciones: a.condiciones, desde: a.desde, renovacionCents: cents } : null;
}

/** Sin nombres ni importes de los demás: quien recomienda no sabe a quién le ha servido su código. */
export function vistaCliente(workspaceId: string): VistaRecomendacionesCliente {
  const a = ajustesRecomendaciones();
  const participa = programaActivo(a) && !!cuotaParaParticipar(workspaceId);
  const concedidas = negocioAll<RecomendacionRow>("SELECT * FROM recomendaciones WHERE workspace_id = ? AND estado = 'concedida' ORDER BY concedida_at", workspaceId);
  const pendiente = concedidas.find((r) => !facturaDelPremio(r)) ?? null;
  return {
    disponible: participa,
    codigo: participa ? codigoDeCuenta(workspaceId) : null,
    condiciones: participa ? a.condiciones : null,
    desde: participa ? a.desde : null,
    renovacionCents: participa ? renovacionCents(a) : null,
    pendiente: pendiente ? { obtenidoEn: pendiente.concedida_at! } : null,
    utilizados: concedidas.filter((r) => r.id !== pendiente?.id && facturaDelPremio(r)).map((r) => ({ obtenidoEn: r.concedida_at! })),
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
