/**
 * Cambios de una tienda (Eduardo, 26 y 27-12-2026): el cliente nos envía productos,
 * precios y ofertas y los añadimos nosotros. La cuota de la tienda online incluye 5
 * cambios al mes; con «Gestión de tienda» son 30. Cada uno de más se cobra al precio
 * del catálogo. El módulo de tienda, sin la gestión, no incluye ninguno.
 *
 * - Se reconoce por el servicio del catálogo (`service_group`), como en el resto del
 *   panel, y siempre con la cuota de la cuenta: lo que diga la web no basta.
 * - Un cambio es una línea del mensaje. La web cuenta igual y se lo enseña antes de
 *   enviarlo; si lo que aceptó no coincide con lo que se cuenta aquí, no se registra.
 * - Los de más se cobran cuando una persona marca la solicitud como resuelta, en un
 *   cargo para su próxima factura. Nunca más de los que aceptó ni a otro precio.
 */
import { cancelPendingCharge, createPendingCharge, getEnv, getPendingCharge, getWorkspace, listProducts, listServicesForProjects, listWorkspaceProjects, negocioAll, negocioGet, negocioRun, transaction } from './db';
import { dominioPrincipal } from './dominioprincipal';
import { inicioDiaMadrid, inicioMesMadrid } from './fechamadrid';
import type { ProductRow } from './types';

const TIENDA_ONLINE = 'Tienda online';
const TIENDAS = [TIENDA_ONLINE, 'Módulo de tienda'];
export const GESTION_TIENDA = 'Gestión de tienda';
/** Cambios incluidos cada mes con cada cuota de «Gestión de tienda». */
export const CAMBIOS_MES = 30;
/** Los que incluye cada cuota de la tienda online sin la gestión. */
export const CAMBIOS_TIENDA = 5;
/** En `meta.tienda` de una solicitud. Solo lo pone Skyway (`routes/portal.ts`), tras comprobar la cuota. */
export const META_TIENDA = 'Gestión incluida';

export interface CambiosTienda {
  included: number;
  used: number;
  left: number;
  /** Lo que cuesta cada cambio de más, sin IVA. `null`: no hay precio en el catálogo y no se admiten. */
  extraCents: number | null;
  currency: string;
}

export interface TiendaDeCuenta {
  /** Puede enviarnos sus cambios: tiene en vigor la gestión o la cuota de la tienda online. */
  managed: boolean;
  /** Tiene «Gestión de tienda» contratada y en vigor. */
  gestion: boolean;
  /** Los productos en «Mi tienda», el panel de su tienda. `null` si todavía no tiene dirección. */
  url: string | null;
  /** Los cambios de este mes. `null` sin cambios incluidos y en una cuenta que no se factura, que no tiene límite. */
  changes: CambiosTienda | null;
  /** Lo que cuesta contratarla, sin IVA. `null` si no está a la venta o ya la tiene. */
  offer: { priceCents: number; currency: string } | null;
}

/** Un cambio por línea con texto. */
export const contarCambios = (mensaje: string): number => Math.max(1, mensaje.split('\n').filter((l) => /[\p{L}\p{N}]/u.test(l)).length);

const aLaVenta = (modelo: ProductRow['billing_model']): ProductRow | undefined =>
  listProducts().find((x) => x.active && x.service_group === GESTION_TIENDA && x.billing_model === modelo && x.price_cents > 0 && (modelo !== 'subscription' || x.interval === 'monthly'));

/** Inicio y fin (sin incluir) del mes de Madrid de ese momento. */
function mesDeMadrid(ms: number): [number, number] {
  const desde = inicioMesMadrid(ms);
  const [anio, mes] = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit' }).format(ms).split('-').map(Number);
  return [desde, mes === 12 ? inicioDiaMadrid(anio + 1, 1, 1) : inicioDiaMadrid(anio, mes + 1, 1)];
}

/** Los cambios solicitados ese mes. Una solicitud archivada sin resolver no se hizo: no cuenta. */
function usadosEn(workspaceId: string, ms: number): number {
  return negocioGet<{ n: number }>(
    `SELECT COALESCE(SUM(tienda_cambios), 0) AS n FROM requests
      WHERE workspace_id = ? AND tienda_cambios IS NOT NULL AND created_at >= ? AND created_at < ?
        AND (status <> 'archived' OR tienda_hecha_at IS NOT NULL)`,
    workspaceId,
    ...mesDeMadrid(ms),
  )!.n;
}

function urlDeTienda(workspaceId: string): string | null {
  const servicios = [...listServicesForProjects(listWorkspaceProjects(workspaceId).map((p) => p.id)).values()].flat();
  // Sin una vinculación persistente entre la cuota y la tienda, el indicador de
  // WordPress solo es una heurística. Conserva el caso único; con varios
  // candidatos no atribuye una dirección por orden de proyecto, aunque alguno
  // todavía no tenga dominio. Los derechos y las solicitudes no usan la URL.
  const candidatos = servicios.filter((s) => s.type !== 'database' && 'WORDPRESS_DB_HOST' in getEnv(s.id));
  if (candidatos.length !== 1) return null;
  const dominio = dominioPrincipal((candidatos[0]!.config as { domains?: string[] }).domains);
  return dominio ? `https://${dominio}/wp-admin/admin.php?page=mi-tienda&ver=productos` : null;
}

/** `null`: la cuenta no tiene tienda. */
export function tiendaDeCuenta(workspaceId: string, moneda: string, ahora = Date.now()): TiendaDeCuenta | null {
  const cuotas = negocioAll<{ servicio: string; status: string; qty: number }>(
    `SELECT p.service_group AS servicio, s.status, s.qty
       FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
      WHERE s.workspace_id = ? AND s.status <> 'cancelled' AND p.service_group IN (?, ?, ?)`,
    workspaceId,
    ...TIENDAS,
    GESTION_TIENDA,
  );
  if (cuotas.length === 0) return null;
  const url = urlDeTienda(workspaceId);
  const gestion = cuotas.filter((c) => c.servicio === GESTION_TIENDA && c.status === 'active');
  const contratada = gestion.length > 0;
  const propias = cuotas.filter((c) => c.servicio === TIENDA_ONLINE && c.status === 'active');
  const p = contratada ? undefined : aLaVenta('subscription');
  const offer = p ? { priceCents: p.price_cents, currency: p.currency.toUpperCase() } : null;
  const con = contratada ? gestion : propias;
  if (con.length === 0) return { managed: false, gestion: false, url, changes: null, offer };
  if (getWorkspace(workspaceId)?.billing_exempt) return { managed: true, gestion: contratada, url, changes: null, offer };
  const included = (contratada ? CAMBIOS_MES : CAMBIOS_TIENDA) * Math.max(1, Math.floor(con.reduce((n, c) => n + c.qty, 0)));
  const used = usadosEn(workspaceId, ahora);
  const extra = aLaVenta('flat_one_off');
  return {
    managed: true,
    gestion: contratada,
    url,
    changes: {
      included,
      used,
      left: Math.max(0, included - used),
      extraCents: extra && extra.currency.toUpperCase() === moneda.toUpperCase() ? extra.price_cents : null,
      currency: moneda.toUpperCase(),
    },
    offer,
  };
}

/** Lo que se guarda con la solicitud: los cambios que lleva y los de más que ha aceptado pagar. */
export interface CambiosSolicitud {
  cambios: number;
  incluidosMes: number;
  extra: number;
  extraCents: number;
}

/** Los cambios de un mensaje. `aceptado` es lo que se le enseñó antes de enviarlo; sin él, solo vale lo incluido. */
export function cambiosDeMensaje(
  c: CambiosTienda | null,
  mensaje: string,
  aceptado: { extra: number; extraCents: number } | undefined,
): CambiosSolicitud | { error: 'sin_precio' | 'sin_aceptar'; extra: number } | null {
  if (!c) return null;
  const cambios = contarCambios(mensaje);
  const extra = Math.max(0, cambios - c.left);
  if (extra > 0 && c.extraCents === null) return { error: 'sin_precio', extra };
  if (extra > 0 && (aceptado?.extra !== extra || aceptado.extraCents !== c.extraCents)) return { error: 'sin_aceptar', extra };
  return { cambios, incluidosMes: c.included, extra, extraCents: extra > 0 ? c.extraCents! : 0 };
}

interface FilaTienda {
  id: string;
  numero: string | null;
  workspace_id: string | null;
  status: string;
  created_at: number;
  tienda_cambios: number | null;
  tienda_incluidos: number | null;
  tienda_extra: number;
  tienda_extra_cents: number;
  tienda_cargo: string | null;
}
const filaDe = (requestId: string): FilaTienda | undefined =>
  negocioGet<FilaTienda>(
    'SELECT id, numero, workspace_id, status, created_at, tienda_cambios, tienda_incluidos, tienda_extra, tienda_extra_cents, tienda_cargo FROM requests WHERE id = ?',
    requestId,
  );
const cargoVivo = (f: FilaTienda) => {
  const c = f.tienda_cargo ? getPendingCharge(f.tienda_cargo) : undefined;
  return c && c.status !== 'cancelled' ? c : undefined;
};

/**
 * Los cambios de más que se cobran al resolverla: los que aceptó, salvo que el mes haya
 * quedado por debajo (el equipo corrigió un número o se archivó otra solicitud).
 */
function porCobrar(f: FilaTienda): number {
  if (!f.workspace_id || !f.tienda_extra || f.tienda_incluidos === null || cargoVivo(f) || getWorkspace(f.workspace_id)?.billing_exempt) return 0;
  const otras = negocioAll<FilaTienda>(
    'SELECT * FROM requests WHERE workspace_id = ? AND id <> ? AND tienda_cargo IS NOT NULL AND created_at >= ? AND created_at < ?',
    f.workspace_id,
    f.id,
    ...mesDeMadrid(f.created_at),
  );
  const cobrados = otras.reduce((n, o) => n + (cargoVivo(o)?.qty ?? 0), 0);
  // Archivada sin resolver no suma en el mes, y al resolverla sí: se cuenta siempre.
  const suma = usadosEn(f.workspace_id, f.created_at) + (f.status === 'archived' ? f.tienda_cambios! : 0);
  return Math.max(0, Math.min(f.tienda_extra, f.tienda_cambios!, suma - f.tienda_incluidos - cobrados));
}

/** Lo que ve el equipo en la ficha de la solicitud. `null` si no es de la gestión de una tienda. */
export function cambiosDeSolicitud(requestId: string) {
  const f = filaDe(requestId);
  if (!f || f.tienda_cambios === null) return null;
  const cargo = cargoVivo(f);
  return {
    cambios: f.tienda_cambios,
    usadosMes: f.workspace_id ? usadosEn(f.workspace_id, f.created_at) : f.tienda_cambios,
    incluidosMes: f.tienda_incluidos ?? CAMBIOS_MES,
    aceptados: f.tienda_extra,
    extraCents: f.tienda_extra_cents,
    /** Los que se cobran, o se han cobrado ya, por resolverla. */
    cobro: cargo ? cargo.qty : porCobrar(f),
    cargo: cargo ? (cargo.status === 'invoiced' ? ('facturado' as const) : ('pendiente' as const)) : null,
  };
}

/** Corrige cuántos cambios son de verdad. `false` si ya se han cobrado. */
export function corregirCambios(requestId: string, cambios: number): boolean {
  const f = filaDe(requestId);
  if (!f || f.tienda_cambios === null || cargoVivo(f)) return false;
  return transaction(() => {
    negocioRun('UPDATE requests SET tienda_cambios = ?, updated_at = ? WHERE id = ?', cambios, Date.now(), requestId);
    ajustarCobros(f);
    return true;
  });
}

/** El cargo de los cambios de más de una solicitud, para la próxima factura. */
function crearCargo(f: FilaTienda, qty: number): void {
  // El precio es el que aceptó; del catálogo salen el concepto y el IVA, también si ya no está a la venta.
  const p = aLaVenta('flat_one_off') ?? listProducts(true).find((x) => x.service_group === GESTION_TIENDA && x.billing_model === 'flat_one_off');
  const cargo = createPendingCharge({
    workspace_id: f.workspace_id!,
    product_id: p?.id ?? null,
    label: `Tienda: ${qty === 1 ? '1 cambio adicional' : `${qty} cambios adicionales`}${f.numero ? `, solicitud ${f.numero}` : ''}`,
    kind: 'product',
    qty,
    unit_cents: f.tienda_extra_cents,
    tax_rate: p ? (p.tax_exempt ? 0 : p.tax_rate) : 21,
    irpf_rate: p?.irpf_rate ?? 0,
    aceptado: 1,
  });
  negocioRun('UPDATE requests SET tienda_cargo = ? WHERE id = ?', cargo.id, f.id);
}

/**
 * Esa solicitud ya no suma lo mismo en su mes: los cambios de más de las otras que
 * ahora caben en los incluidos dejan de cobrarse. Lo ya facturado no se toca aquí.
 */
function ajustarCobros(f: FilaTienda): void {
  if (!f.workspace_id) return;
  const cobradas = negocioAll<FilaTienda>(
    'SELECT * FROM requests WHERE workspace_id = ? AND tienda_cargo IS NOT NULL AND created_at >= ? AND created_at < ? ORDER BY created_at DESC, id DESC',
    f.workspace_id,
    ...mesDeMadrid(f.created_at),
  ).filter(cargoVivo);
  const usados = usadosEn(f.workspace_id, f.created_at);
  let cobrados = cobradas.reduce((n, o) => n + cargoVivo(o)!.qty, 0);
  for (const o of cobradas) {
    const cargo = cargoVivo(o)!;
    const sobran = Math.min(cargo.qty, cobrados - Math.max(0, usados - (o.tienda_incluidos ?? CAMBIOS_MES)));
    if (sobran <= 0 || cargo.status !== 'pending') continue;
    cancelPendingCharge(cargo.id);
    if (cargo.qty > sobran) crearCargo(o, cargo.qty - sobran);
    cobrados -= sobran;
  }
}

/**
 * Tras anular, eliminar o editar una factura: un cargo que vuelve a estar pendiente puede
 * sobrar si, mientras estaba facturado, otra solicitud de su mes no se hizo.
 */
export function repasarCobros(workspaceId: string): void {
  const filas = negocioAll<FilaTienda>(
    "SELECT r.* FROM requests r JOIN pending_charges c ON c.id = r.tienda_cargo WHERE r.workspace_id = ? AND c.status = 'pending'",
    workspaceId,
  );
  for (const f of filas) ajustarCobros(f);
}

/** Sus cambios de más se van a cobrar o ya están en una factura: sin la solicitud, no se sabría de qué son ni si se hicieron. */
export const tieneCobro = (requestId: string): boolean => {
  const f = filaDe(requestId);
  return !!f && !!cargoVivo(f);
};
export const CON_COBRO = 'Esta solicitud tiene cambios adicionales cobrados o pendientes de cobro. Archívala en lugar de eliminarla.';

/** Antes de eliminar una solicitud: si no se hizo, sus cambios dejan de contar en el mes. */
export function alEliminar(requestId: string): void {
  const f = filaDe(requestId);
  if (!f?.tienda_cambios || !negocioGet('SELECT 1 FROM requests WHERE id = ? AND tienda_hecha_at IS NULL', requestId)) return;
  negocioRun('UPDATE requests SET tienda_cambios = 0 WHERE id = ?', requestId);
  ajustarCobros(f);
}

/**
 * Tras un cambio de estado. Resuelta, sus cambios de más pasan a la próxima factura;
 * reabierta, se retiran si todavía no se han facturado.
 */
export function alCambiarEstado(requestId: string, ahora = Date.now()): void {
  transaction(() => {
    const f = filaDe(requestId);
    if (!f || f.tienda_cambios === null || !f.workspace_id) return;
    if (f.status === 'archived') return ajustarCobros(f);
    if (f.status !== 'done') {
      negocioRun('UPDATE requests SET tienda_hecha_at = NULL WHERE id = ?', f.id);
      if (cargoVivo(f)?.status === 'pending') cancelPendingCharge(f.tienda_cargo!);
      return;
    }
    negocioRun('UPDATE requests SET tienda_hecha_at = COALESCE(tienda_hecha_at, ?) WHERE id = ?', ahora, f.id);
    const qty = porCobrar(f);
    if (qty > 0) crearCargo(f, qty);
  });
}
