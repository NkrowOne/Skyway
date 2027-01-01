/**
 * Invitaciones entre clientes («Invita y ahorra»): el código de cada cuenta, a
 * quién ha invitado, lo que lleva acumulado y el descuento de bienvenida.
 *
 * Reglas (condiciones de Legal, docs/RECOMENDACIONES.md):
 * - Quien invita gana un importe fijo, sin IVA, según la web que contrate el
 *   invitado (la mayor si son varias). Se acumula en su saldo, sin límite.
 * - El saldo se descuenta en sus cuotas, renovaciones y presupuestos. Nunca en el
 *   dominio ni en el consumo, y ninguna factura baja de 1 € sin IVA: lo que
 *   sobra sigue en el saldo.
 * - El negocio invitado recibe un descuento en su primer pago.
 * - Apagado por defecto. Lo activa un administrador con su sesión, y solo con los
 *   productos elegidos. Apagarlo no quita lo ganado ni lo ya indicado.
 * - Quien invita nunca sabe a quién: solo cuántas invitaciones y cuánto lleva.
 * - Lo gastado sale de los documentos: las líneas del descuento en las facturas no
 *   anuladas y en los presupuestos enviados o aceptados. Si la factura se borra o
 *   se anula, o el presupuesto se rechaza, caduca o se cancela, vuelve al saldo.
 *
 * Aquí no se importa ni la facturación ni los presupuestos: los dos importan
 * este módulo. Cuándo se concede un premio está en `premiosrecomendacion.ts`.
 */
import crypto from 'crypto';
import { ALFABETO_CODIGO_CLIENTE, getProduct, getSetting, getWorkspace, listWorkspaceUsers, negocioAll, negocioGet, negocioRun, setSetting } from './db';
import { id as newId, safeParse } from './util';
import type { QuoteRow } from './quotes';

export type EstadoRecomendacion = 'indicada' | 'concedida' | 'descartada' | 'anulada';

export interface RecomendacionRow {
  id: string;
  workspace_id: string;
  quote_id: string | null;
  estado: EstadoRecomendacion;
  motivo: string | null;
  condiciones: string;
  /** Indicada: lo máximo que puede dar. Concedida: lo que ha dado. Sin IVA. */
  descuento_cents: number;
  /** Importe por producto vigente al indicar el código (JSON). Null en las anteriores: `descuento_cents`. */
  premios: string | null;
  /** Descuento de bienvenida del invitado vigente al indicar el código. */
  invitado_cents: number;
  created_at: number;
  concedida_at: number | null;
  cerrada_at: number | null;
}

export interface AjustesRecomendaciones {
  activo: boolean;
  /** Productos que cuentan cuando los contrata el negocio invitado. */
  productosWeb: string[];
  /** Ya no decide nada: quién participa sale de sus servicios activos. Se conserva por los ajustes guardados. */
  productoRenovacion: string | null;
  /** Lo que gana quien invita con un producto sin importe propio, sin IVA. */
  descuentoCents: number;
  /** Lo que gana quien invita según el producto contratado, sin IVA. */
  premios: Record<string, number>;
  /** Descuento del negocio invitado en su primer pago, sin IVA (0: ninguno). */
  invitadoCents: number;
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
const POR_DEFECTO: AjustesRecomendaciones = { activo: false, productosWeb: [], productoRenovacion: null, descuentoCents: 2000, premios: {}, invitadoCents: 0, condiciones: '1.0', desde: null };

/** Una factura o un presupuesto con saldo nunca bajan de esta base: no hay documentos a cero. */
export const MINIMO_TRAS_DESCUENTO_CENTS = 100;

export function ajustesRecomendaciones(): AjustesRecomendaciones {
  const g = safeParse<Partial<AjustesRecomendaciones>>(getSetting(AJUSTE) ?? '{}', {});
  return { ...POR_DEFECTO, ...g };
}

/** ¿Admite códigos nuevos? Falla cerrado: sin sus productos vigentes, no. */
export function programaActivo(a = ajustesRecomendaciones()): boolean {
  return a.activo && a.productosWeb.some((id) => getProduct(id)?.active === 1);
}

/** Lo que gana quien invita con cada producto que cuenta. */
export function premiosVigentes(a = ajustesRecomendaciones()): Record<string, number> {
  return Object.fromEntries(a.productosWeb.map((id) => [id, a.premios[id] ?? a.descuentoCents]));
}

/** Los importes que se publican en las condiciones: cambiarlos pide una versión nueva. */
const importes = (a: AjustesRecomendaciones): string =>
  JSON.stringify([a.descuentoCents, a.invitadoCents, Object.entries(a.premios).filter(([, v]) => v !== a.descuentoCents).sort()]);

export function guardarAjustesRecomendaciones(cambio: Partial<Omit<AjustesRecomendaciones, 'desde'>>, ahora = Date.now()): AjustesRecomendaciones {
  const antes = ajustesRecomendaciones();
  const a: AjustesRecomendaciones = { ...antes, ...cambio };
  for (const id of [...a.productosWeb, ...Object.keys(a.premios)]) {
    if (!getProduct(id)) throw new ErrorRecomendacion(400, 'producto', 'Uno de los productos elegidos ya no existe.');
  }
  if (a.activo && !programaActivo(a)) {
    throw new ErrorRecomendacion(409, 'incompleto', 'Antes de activar el programa, elige los productos que cuentan.');
  }
  // Los importes están escritos en las condiciones publicadas.
  if (antes.desde !== null && importes(a) !== importes(antes) && a.condiciones === antes.condiciones) {
    throw new ErrorRecomendacion(409, 'condiciones', 'Para cambiar un importe, publica antes una versión nueva de las condiciones e indícala aquí.');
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

/** ¿Puede invitar? Un cliente activo, con facturación y con un servicio con cuota que no sea solo un dominio. */
export function participa(workspaceId: string): boolean {
  const ws = getWorkspace(workspaceId);
  if (!ws || ws.status !== 'active' || ws.billing_exempt) return false;
  if (ws.plan_id) return true;
  return !!negocioGet(
    `SELECT 1 FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
      WHERE s.workspace_id = ? AND s.status = 'active' AND COALESCE(json_extract(p.provision, '$.kind'), '') <> 'domain' LIMIT 1`,
    workspaceId,
  );
}

/** Una visita al enlace de invitación: solo el recuento, nada de quien visita. */
export function anotarVisita(crudo: unknown): void {
  const codigo = normalizarCodigo(crudo);
  if (codigo && programaActivo()) negocioRun('UPDATE recomendaciones_codigos SET visitas = visitas + 1 WHERE codigo = ?', codigo);
}

// ---------------------------------------------------------------------------
// El negocio invitado
// ---------------------------------------------------------------------------

export const nif = (v: string | null | undefined): string => (v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^ES(?=.{9}$)/, '');
const correo = (v: string | null | undefined): string => (v ?? '').trim().toLowerCase();

type Invitado = Pick<QuoteRow, 'workspace_id' | 'tax_id' | 'email' | 'acceptance' | 'deposit_invoice_id' | 'balance_invoice_id' | 'paid_at'>;

/** ¿Es la misma cuenta, el mismo NIF o el mismo correo que quien invita? `taxId`: el que se está escribiendo al aceptar. */
export function mismoTitular(q: Invitado, recomendador: string, taxId?: string): boolean {
  if (q.workspace_id === recomendador) return true;
  const ws = getWorkspace(recomendador);
  const suya = q.workspace_id ? getWorkspace(q.workspace_id) : undefined;
  const aceptado = safeParse<{ taxId?: string }>(q.acceptance ?? '{}', {});
  const suNif = nif(ws?.billing_tax_id);
  if (suNif && [taxId, aceptado.taxId, q.tax_id, suya?.billing_tax_id].some((n) => nif(n) === suNif)) return true;
  const suyos = new Set([ws?.billing_email, ...listWorkspaceUsers(recomendador).map((u) => u.email)].map(correo).filter(Boolean));
  return [q.email, suya?.billing_email].some((c) => suyos.has(correo(c)));
}

/** ¿Había pagado algo antes de este presupuesto, con esta cuenta u otra del mismo NIF? */
export function yaEraCliente(q: Invitado, taxId?: string): boolean {
  const suya = q.workspace_id ? getWorkspace(q.workspace_id) : undefined;
  const suNif = nif(taxId || safeParse<{ taxId?: string }>(q.acceptance ?? '{}', {}).taxId || q.tax_id || suya?.billing_tax_id);
  const suyas = negocioAll<{ id: string; billing_tax_id: string | null }>('SELECT id, billing_tax_id FROM workspaces')
    .filter((w) => w.id === q.workspace_id || (suNif !== '' && nif(w.billing_tax_id) === suNif))
    .map((w) => w.id);
  const propias = new Set([q.deposit_invoice_id, q.balance_invoice_id]);
  return suyas.some((ws) =>
    negocioAll<{ id: string }>(
      "SELECT id FROM workspace_invoices WHERE workspace_id = ? AND status = 'paid' AND total_cents > 0 AND paid_at < ?",
      ws,
      q.paid_at ?? Date.now(),
    ).some((f) => !propias.has(f.id)),
  );
}

/** Lo que gana quien invitó con estas líneas: el mayor de los productos que cuentan, 0 si no hay ninguno. */
export function premioDe(r: Pick<RecomendacionRow, 'premios' | 'descuento_cents'> | null, lineas: readonly { productId?: string | null }[]): number {
  const tabla = r?.premios ? safeParse<Record<string, number>>(r.premios, {}) : null;
  const a = ajustesRecomendaciones();
  const de = (id: string): number => (tabla ? tabla[id] ?? 0 : a.productosWeb.includes(id) ? r?.descuento_cents ?? premiosVigentes(a)[id] : 0);
  return Math.max(0, ...lineas.map((l) => (l.productId ? de(l.productId) : 0)));
}

/**
 * El descuento de bienvenida de un presupuesto abierto, sin IVA y antes de ver
 * cuánto cabe: su código está indicado, lleva una web de las que cuentan y el
 * negocio es nuevo. 0 si no le toca.
 */
export function bienvenidaDe(q: Invitado & { id: string }, lineas: readonly { productId?: string | null }[]): { id: string; cents: number } | null {
  const r = recomendacionDePresupuesto(q.id);
  if (!r || r.estado !== 'indicada' || r.invitado_cents <= 0 || premioDe(r, lineas) <= 0) return null;
  if (!participa(r.workspace_id) || mismoTitular(q, r.workspace_id) || yaEraCliente(q)) return null;
  return { id: r.id, cents: r.invitado_cents };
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
  if (!workspaceId || !participa(workspaceId)) return null;
  const premios = premiosVigentes(a);
  negocioRun(
    "INSERT OR IGNORE INTO recomendaciones (id, workspace_id, quote_id, estado, condiciones, descuento_cents, premios, invitado_cents, created_at) VALUES (?, ?, ?, 'indicada', ?, ?, ?, ?, ?)",
    newId('rec'),
    workspaceId,
    quoteId,
    a.condiciones,
    Math.max(0, ...Object.values(premios)),
    JSON.stringify(premios),
    a.invitadoCents,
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
    "INSERT OR IGNORE INTO recomendaciones (id, workspace_id, quote_id, estado, condiciones, descuento_cents, premios, invitado_cents, created_at) VALUES (?, ?, ?, 'indicada', ?, ?, ?, ?, ?)",
    newId('rec'),
    r.workspace_id,
    aQuoteId,
    r.condiciones,
    r.descuento_cents,
    r.premios,
    r.invitado_cents,
    r.created_at,
  );
}

/** Quita la recomendación de un presupuesto que aún no ha dado premio. */
export function desvincularRecomendacion(quoteId: string): boolean {
  return negocioRun("DELETE FROM recomendaciones WHERE quote_id = ? AND estado = 'indicada'", quoteId) > 0;
}

// ---------------------------------------------------------------------------
// El saldo: lo ganado menos lo que ya está en una factura o en un presupuesto
// ---------------------------------------------------------------------------

type Premio = Pick<RecomendacionRow, 'id' | 'workspace_id'>;

/** Lo descontado de este premio en una columna de líneas (las líneas van en negativo). */
const DESCONTADO = "-SUM(CAST(ROUND(json_extract(l.value, '$.qty') * json_extract(l.value, '$.unitCents')) AS INTEGER))";

/** Facturas no anuladas (también borradores) que llevan este premio, con lo que descuenta cada una. */
function facturasDelPremio(r: Premio): { id: string; cents: number }[] {
  return negocioAll<{ id: string; cents: number }>(
    `SELECT i.id, ${DESCONTADO} AS cents FROM workspace_invoices i, json_each(i.lines) l
      WHERE i.workspace_id = ? AND i.status <> 'void' AND json_extract(l.value, '$.recomendacionId') = ?
      GROUP BY i.id`,
    r.workspace_id,
    r.id,
  );
}

export interface PresupuestoDelPremio { id: string; number: string; status: string; deposit_invoice_id: string | null; balance_invoice_id: string | null; cents: number }

/** Presupuestos que se lo han ofrecido al cliente: enviados o aceptados, en su versión vigente. */
export function presupuestosDelPremio(r: Premio): PresupuestoDelPremio[] {
  return negocioAll<PresupuestoDelPremio>(
    `SELECT q.id, q.number, q.status, q.deposit_invoice_id, q.balance_invoice_id, ${DESCONTADO} AS cents
       FROM quotes q JOIN quote_versions v ON v.quote_id = q.id AND v.version = q.version, json_each(v.content, '$.lines') l
      WHERE q.workspace_id = ? AND q.status IN ('sent', 'changes_requested', 'accepted') AND json_extract(l.value, '$.recomendacionId') = ?
      GROUP BY q.id`,
    r.workspace_id,
    r.id,
  );
}

export const facturaDelPremio = (r: Premio): string | null => facturasDelPremio(r)[0]?.id ?? null;

/**
 * Lo gastado de un premio. Un presupuesto reserva lo que aún no ha pasado a sus
 * facturas. `salvoPresupuesto`: el que se está preparando; `propias`: las
 * facturas que se editan o rectifican, que no cuentan.
 */
export function gastado(r: Premio, salvoPresupuesto?: string, propias: readonly string[] = []): number {
  const facturas = facturasDelPremio(r);
  const presupuestos = presupuestosDelPremio(r);
  const deFactura = (q: PresupuestoDelPremio, id: string): boolean => q.deposit_invoice_id === id || q.balance_invoice_id === id;
  const suyo = presupuestos.find((q) => q.id === salvoPresupuesto);
  const fuera = (id: string): boolean => propias.includes(id) || (!!suyo && deFactura(suyo, id));
  let total = facturas.filter((f) => !fuera(f.id)).reduce((s, f) => s + f.cents, 0);
  for (const q of presupuestos) {
    if (q === suyo || propias.some((f) => deFactura(q, f))) continue;
    const yaFacturado = facturas.filter((f) => deFactura(q, f.id)).reduce((s, f) => s + f.cents, 0);
    total += Math.max(0, q.cents - yaFacturado);
  }
  return Math.max(0, total);
}

/** ¿Gastado del todo? */
export const premioUtilizado = (r: RecomendacionRow): boolean => gastado(r) >= r.descuento_cents;

/** Lo que ya no se puede retirar: en facturas y en presupuestos aceptados. Uno enviado solo reserva. */
export function aplicado(r: Premio): number {
  const facturas = facturasDelPremio(r);
  let total = facturas.reduce((s, f) => s + f.cents, 0);
  for (const q of presupuestosDelPremio(r)) {
    if (q.status !== 'accepted') continue;
    total += Math.max(0, q.cents - facturas.filter((f) => f.id === q.deposit_invoice_id || f.id === q.balance_invoice_id).reduce((s, f) => s + f.cents, 0));
  }
  return Math.max(0, total);
}

/** ¿Se anuló el premio, porque la contratación invitada se devolvió? */
export const premioAnulado = (id: string): boolean => !!negocioGet("SELECT 1 FROM recomendaciones WHERE id = ? AND estado = 'anulada'", id);

export interface SaldoPremio { id: string; resto: number; obtenidoEn: number }

/** Lo que queda de cada premio de la cuenta, del más antiguo al más nuevo. */
export function saldos(workspaceId: string, salvoPresupuesto?: string): SaldoPremio[] {
  return negocioAll<RecomendacionRow>("SELECT * FROM recomendaciones WHERE workspace_id = ? AND estado = 'concedida' ORDER BY concedida_at, id", workspaceId)
    .map((r) => ({ id: r.id, resto: r.descuento_cents - gastado(r, salvoPresupuesto), obtenidoEn: r.concedida_at! }))
    .filter((s) => s.resto > 0);
}

export const saldoTotal = (s: readonly SaldoPremio[]): number => s.reduce((t, x) => t + x.resto, 0);

export const ETIQUETA_PREMIO = 'Descuento por tus invitaciones';
export const ETIQUETA_BIENVENIDA = 'Descuento de invitación';

/** Lo que admite el saldo en un documento: el grupo de impuestos mayor, sin dejarlo por debajo del mínimo. */
export interface Hueco { cents: number; taxRate: number; irpfRate: number }

export function huecoParaSaldo(elegibles: readonly { cents: number; taxRate: number; irpfRate: number }[], totalCents: number): Hueco | null {
  const grupos = new Map<string, Hueco>();
  for (const l of elegibles) {
    const g = grupos.get(`${l.taxRate}|${l.irpfRate}`) ?? { cents: 0, taxRate: l.taxRate, irpfRate: l.irpfRate };
    g.cents += l.cents;
    grupos.set(`${l.taxRate}|${l.irpfRate}`, g);
  }
  const g = [...grupos.values()].sort((a, b) => b.cents - a.cents)[0];
  const cents = g ? Math.min(g.cents, totalCents) - MINIMO_TRAS_DESCUENTO_CENTS : 0;
  return g && cents > 0 ? { ...g, cents } : null;
}

/**
 * Gasta saldo en ese hueco, una línea por premio. Descuenta de `disponibles` y
 * del hueco lo que usa, para que dos renovaciones no gasten lo mismo.
 */
export function lineasDeSaldo(disponibles: SaldoPremio[], hueco: Hueco | null): { label: string; kind: 'discount'; qty: number; unitCents: number; taxRate: number; irpfRate: number; recomendacionId: string }[] {
  if (!hueco) return [];
  const out = [];
  for (const s of disponibles) {
    const usa = Math.min(s.resto, hueco.cents);
    if (usa <= 0) continue;
    s.resto -= usa;
    hueco.cents -= usa;
    out.push({ label: ETIQUETA_PREMIO, kind: 'discount' as const, qty: 1, unitCents: -usa, taxRate: hueco.taxRate, irpfRate: hueco.irpfRate, recomendacionId: s.id });
  }
  return out;
}

/** Lo que el saldo restaría de un importe sin IVA, gastándolo (para anunciar una renovación). */
export function gastarSaldo(disponibles: SaldoPremio[], baseCents: number): number {
  return lineasDeSaldo(disponibles, huecoParaSaldo([{ cents: baseCents, taxRate: 0, irpfRate: 0 }], baseCents)).reduce((t, l) => t - l.unitCents, 0);
}

/**
 * ¿Puede aceptarse una versión enviada que gasta este premio? Tiene que seguir
 * concedido, ser de la cuenta del presupuesto y quedarle saldo: tras el envío, la
 * administración puede cambiar la cuenta, y eso libera la reserva.
 */
export function premioVigente(id: string, workspaceId: string | null, presupuesto: string, cents: number): boolean {
  const r = negocioGet<RecomendacionRow>("SELECT * FROM recomendaciones WHERE id = ? AND workspace_id = ? AND estado = 'concedida'", id, workspaceId);
  return !!r && r.descuento_cents - gastado(r, presupuesto) >= cents;
}

/**
 * ¿Los descuentos que llevan estas líneas son de verdad? Lo que llega de fuera
 * solo puede gastar premios concedidos a esa cuenta y hasta lo que les quede.
 * `propias` son las facturas que ya pueden llevarlo (el borrador que se edita, la
 * original que se rectifica).
 */
export function premiosValidos(
  workspaceId: string,
  lines: readonly { recomendacionId?: string; qty?: number; unitCents?: number }[],
  propias: readonly string[] = [],
): boolean {
  const pedido = new Map<string, number>();
  for (const l of lines) if (l.recomendacionId) pedido.set(l.recomendacionId, (pedido.get(l.recomendacionId) ?? 0) - Math.round((l.qty ?? 0) * (l.unitCents ?? 0)));
  return [...pedido].every(([id, cents]) => {
    const r = negocioGet<RecomendacionRow>("SELECT * FROM recomendaciones WHERE id = ? AND workspace_id = ? AND estado = 'concedida'", id, workspaceId);
    return !!r && cents <= r.descuento_cents - gastado(r, undefined, propias);
  });
}

// ---------------------------------------------------------------------------
// Lo que ve el cliente
// ---------------------------------------------------------------------------

export interface PremioPorServicio { servicio: string; cents: number }

/** Lo que se publica: cuánto se gana con cada servicio (no con cada uno de sus precios). */
export function premiosPorServicio(a = ajustesRecomendaciones()): PremioPorServicio[] {
  const out = new Map<string, number>();
  for (const [id, cents] of Object.entries(premiosVigentes(a))) {
    const p = getProduct(id);
    if (!p || p.active !== 1) continue;
    const servicio = p.service_group || p.name;
    out.set(servicio, Math.max(out.get(servicio) ?? 0, cents));
  }
  return [...out].map(([servicio, cents]) => ({ servicio, cents })).sort((x, y) => x.cents - y.cents || x.servicio.localeCompare(y.servicio, 'es'));
}

const maximo = (premios: readonly PremioPorServicio[], a: AjustesRecomendaciones): number => Math.max(0, ...premios.map((p) => p.cents)) || a.descuentoCents;

export interface VistaRecomendacionesCliente {
  disponible: boolean;
  codigo: string | null;
  condiciones: string | null;
  desde: number | null;
  /** Lo máximo que se gana con una invitación, sin IVA. */
  descuentoCents: number | null;
  /** Descuento de bienvenida de quien recibe la invitación, sin IVA. */
  invitadoCents: number;
  premios: PremioPorServicio[];
  /** Lo acumulado sin gastar, sin IVA. */
  saldoCents: number;
  /** Lo ya descontado o reservado, sin IVA. */
  gastadoCents: number;
  visitas: number;
  /** Invitaciones con presupuesto que aún no han dado premio, y las que ya lo han dado. */
  enCurso: number;
  conseguidas: number;
  /** Cada premio ganado, sin decir por quién. */
  historial: { obtenidoEn: number; descuentoCents: number; gastadoCents: number }[];
  /** El saldo con su primera fecha, para una web anterior. */
  pendiente: { obtenidoEn: number; descuentoCents: number } | null;
  utilizados: { obtenidoEn: number }[];
}

/**
 * Lo que publica la web, o null si el programa no se ha activado nunca. Apagado
 * después (`activo: false`) se sigue dando: hay códigos guardados y saldo por
 * gastar, y la web mantiene las condiciones y las frases de privacidad.
 */
export function vistaPublica(): { activo: boolean; condiciones: string; desde: number; descuentoCents: number; invitadoCents: number; premios: PremioPorServicio[] } | null {
  const a = ajustesRecomendaciones();
  if (a.desde === null) return null;
  const premios = premiosPorServicio(a);
  return { activo: programaActivo(a), condiciones: a.condiciones, desde: a.desde, descuentoCents: maximo(premios, a), invitadoCents: a.invitadoCents, premios };
}

/** Sin nombres ni importes de los demás: quien invita no sabe quién ha contratado con su código. */
export function vistaCliente(workspaceId: string): VistaRecomendacionesCliente {
  const a = ajustesRecomendaciones();
  const puede = programaActivo(a) && participa(workspaceId);
  const premios = premiosPorServicio(a);
  const codigo = puede ? codigoDeCuenta(workspaceId) : null;
  const todas = negocioAll<RecomendacionRow>('SELECT * FROM recomendaciones WHERE workspace_id = ? ORDER BY concedida_at, id', workspaceId);
  const concedidas = todas.filter((r) => r.estado === 'concedida');
  const historial = concedidas.map((r) => ({ obtenidoEn: r.concedida_at!, descuentoCents: r.descuento_cents, gastadoCents: Math.min(r.descuento_cents, gastado(r)) }));
  const saldoCents = historial.reduce((t, h) => t + h.descuentoCents - h.gastadoCents, 0);
  const sinGastar = historial.find((h) => h.gastadoCents < h.descuentoCents);
  return {
    disponible: puede,
    codigo,
    condiciones: puede ? a.condiciones : null,
    desde: puede ? a.desde : null,
    descuentoCents: puede ? maximo(premios, a) : null,
    invitadoCents: puede ? a.invitadoCents : 0,
    premios: puede ? premios : [],
    saldoCents,
    gastadoCents: historial.reduce((t, h) => t + h.gastadoCents, 0),
    visitas: negocioGet<{ visitas: number }>('SELECT visitas FROM recomendaciones_codigos WHERE workspace_id = ?', workspaceId)?.visitas ?? 0,
    enCurso: todas.filter((r) => r.estado === 'indicada').length,
    conseguidas: concedidas.length,
    historial: historial.reverse(),
    pendiente: sinGastar ? { obtenidoEn: sinGastar.obtenidoEn, descuentoCents: saldoCents } : null,
    utilizados: historial.filter((h) => h.gastadoCents >= h.descuentoCents).map((h) => ({ obtenidoEn: h.obtenidoEn })),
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
