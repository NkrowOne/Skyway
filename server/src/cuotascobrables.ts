/**
 * Cuotas anuales de una cuenta que se van a renovar: cuándo vence cada una, qué
 * día sale su factura y cuánto se cobrará. Es la cuenta que usan la casilla de la
 * tarjeta, el aviso de los 30 días y el Área de clientes.
 *
 * Límite: una cuenta con cuotas mensuales o plan recibe la renovación en la misma
 * factura que el consumo del mes, y Legal no admite cobrar consumos con la tarjeta
 * guardada. En esas cuentas solo se cobra así el dominio, que tiene factura propia.
 */
import { aniversario, primeraRenovacion, sinOtroAnio } from './cuotaanual';
import { FACTURA_DOMINIO_DIAS, anualidadDeCaducidad, cuotasDeDominio, dominiosPorCuota, estaIncluida, facturaDeAnualidad, proximaRenovacionDominio, terminaAntesDeCaducar } from './cuotadominio';
import { precioDeHoy } from './cuotavigente';
import { getPlan, negocioAll, negocioGet } from './db';
import { descuentoAplicable, esRenovacionConPremio, premioPendiente } from './recomendaciones';
import { cutoffAfter } from './routes/billing';
import type { WorkspaceRow } from './types';

const DAY = 86_400_000;

export interface CuotaPorRenovar {
  subId: string;
  sub: { id: string; workspace_id: string; unit_cents: number | null };
  concepto: string;
  dominio: boolean;
  qty: number;
  currency: string;
  venceMs: number;
  /** Lo primero que llega: la anualidad o la caducidad del dominio. */
  limiteMs: number;
  /** Día en que sale su factura. */
  facturaMs: number;
  /** Precio por unidad de hoy, sin IVA y con el descuento de la cuenta. */
  hoyCents: number;
  taxRate: number;
  irpfRate: number;
  /** Descuento por recomendación que gasta esta renovación, sin IVA. */
  descuentoCents: number;
  /** ¿Se puede cobrar con la tarjeta guardada? */
  cobrable: boolean;
}

/** ¿Recibe la cuenta una factura cada mes? */
export function tieneCuotaMensual(ws: Pick<WorkspaceRow, 'id' | 'plan_id'>): boolean {
  return !!ws.plan_id || !!negocioGet("SELECT 1 FROM workspace_subscriptions WHERE workspace_id = ? AND status = 'active' AND interval <> 'yearly' LIMIT 1", ws.id);
}

/** `conFacturadas`: también los dominios cuya próxima anualidad ya tiene factura. */
export function cuotasPorRenovar(ws: WorkspaceRow, nowMs: number, conFacturadas = false): CuotaPorRenovar[] {
  const descuento = ws.discount_pct ?? (ws.plan_id ? getPlan(ws.plan_id)?.discount_pct : 0) ?? 0;
  const mensual = tieneCuotaMensual(ws);
  const out: CuotaPorRenovar[] = [];
  const dominios = dominiosPorCuota(ws.id);
  for (const c of cuotasDeDominio(ws.id)) {
    if (c.status !== 'active' || estaIncluida(c)) continue;
    const d = dominios.get(c.id);
    const caduca = d?.expira_at && d.expira_at > nowMs ? d.expira_at : null;
    const vence = caduca ? anualidadDeCaducidad(c, d!.dominio, caduca) : proximaRenovacionDominio(c, nowMs);
    if (vence === null || terminaAntesDeCaducar(ws.id, caduca ?? vence) || (!conFacturadas && facturaDeAnualidad(ws.id, c.id, vence))) continue;
    const limite = caduca ? Math.min(vence, caduca) : vence;
    out.push({
      subId: c.id,
      sub: c,
      concepto: d ? `${c.producto} (${d.dominio})` : c.producto,
      dominio: true,
      qty: c.qty,
      currency: c.currency.toUpperCase(),
      venceMs: vence,
      limiteMs: limite,
      facturaMs: limite - FACTURA_DOMINIO_DIAS * DAY,
      hoyCents: precioDeHoy(c, c.price_cents, descuento),
      taxRate: c.tax_exempt ? 0 : c.tax_rate,
      irpfRate: c.irpf_rate || 0,
      descuentoCents: 0,
      cobrable: true,
    });
  }
  let premio = premioPendiente(ws.id);
  const otras = negocioAll<{
    id: string; workspace_id: string; product_id: string; qty: number; unit_cents: number | null; currency: string; started_at: number; created_at: number;
    producto: string; price_cents: number; tax_rate: number; tax_exempt: number; irpf_rate: number | null;
  }>(
    `SELECT s.id, s.workspace_id, s.product_id, s.qty, s.unit_cents, s.currency, s.started_at, s.created_at,
            p.name AS producto, p.price_cents, p.tax_rate, p.tax_exempt, p.irpf_rate
       FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
      WHERE s.workspace_id = ? AND s.interval = 'yearly' AND s.status = 'active' AND p.billing_model NOT IN ('metered', 'tiered')
        AND COALESCE(json_extract(p.provision, '$.kind'), '') <> 'domain'
      ORDER BY s.started_at, s.rowid`,
    ws.id,
  );
  for (const c of otras) {
    let vence = 0;
    for (let k: number = primeraRenovacion(c); k < 200 && vence <= nowMs; k++) vence = aniversario(c.started_at, k);
    if (vence <= nowMs || sinOtroAnio(c, vence)) continue;
    const hoy = precioDeHoy(c, c.price_cents, descuento);
    const resta = esRenovacionConPremio(c, vence) ? descuentoAplicable(premio, Math.round(hoy * c.qty)) : 0;
    if (resta) premio = null;
    out.push({
      subId: c.id,
      sub: c,
      concepto: c.producto,
      dominio: false,
      qty: c.qty,
      currency: c.currency.toUpperCase(),
      venceMs: vence,
      limiteMs: vence,
      facturaMs: cutoffAfter(vence, ws.billing_day),
      hoyCents: hoy,
      taxRate: c.tax_exempt ? 0 : c.tax_rate,
      irpfRate: c.irpf_rate || 0,
      descuentoCents: resta,
      cobrable: !mensual,
    });
  }
  return out;
}

/**
 * Lo que cuesta al año, sin IVA y al precio de hoy, todo lo que se puede cobrar con la tarjeta.
 * `soloDominios`: la cuenta va a tener también una cuota mensual (la del presupuesto que está pagando).
 */
export function baseAnualCobrable(ws: WorkspaceRow, nowMs = Date.now(), soloDominios = false): number {
  return cuotasPorRenovar(ws, nowMs, true)
    .filter((c) => c.cobrable && (c.dominio || !soloDominios) && c.currency === 'EUR')
    .reduce((s, c) => s + Math.round(c.hoyCents * c.qty), 0);
}
