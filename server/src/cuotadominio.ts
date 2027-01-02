/**
 * Cuota anual del dominio (condiciones de Legal, 22-12-2026).
 *
 * El dominio tiene su propia cuota y sus propias reglas, distintas de las demás
 * cuotas anuales:
 * - Su factura es independiente y sale 30 días antes del aniversario. El ciclo mensual la
 *   cobraría al cerrar el mes, cuando el dominio ya puede haber caducado.
 * - Su impago no suspende la web ni el correo: el dominio deja de
 *   renovarse. Lo aplica `billingauto.ts` con `esFacturaSoloDeDominio`.
 *
 * Aquí está lo que comparten la facturación y las renovaciones: qué cuota paga
 * qué dominio y el borrador de la factura. La línea lleva `annualFee`, así que
 * el ciclo mensual no vuelve a cobrarla (`cuotaanual.ts`).
 */
import { getBillingProfile } from './company';
import { aniversario, mismaAnualidad, primeraRenovacion } from './cuotaanual';
import { createInvoice, getPlan, getWorkspace, negocioAll, negocioGet, transaction } from './db';
import { intencionDominioPrevia } from './intenciondominio';
import { parseProvision } from './provision';
import { anotarPrecioFacturado, precioDeHoy, precioDeRenovacion } from './cuotavigente';
import { LineDraft, applyAccountDiscount, avisarSubidaRetenida, computeTotals, legalMention } from './routes/billing';
import type { InvoiceLine, InvoiceRow, WorkspaceRow } from './types';
import { safeParse } from './util';

const DAY = 86_400_000;

/** Días antes del aniversario en que sale la factura: vence antes de que caduque el dominio. */
export const FACTURA_DOMINIO_DIAS = 30;

export interface CuotaDominio {
  id: string;
  workspace_id: string;
  status: 'active' | 'paused' | 'cancelled';
  paused_by: 'dunning' | 'manual' | null;
  qty: number;
  currency: string;
  started_at: number;
  created_at: number;
  /** Precio pactado; null = el de tarifa, con el descuento de la cuenta. */
  unit_cents: number | null;
  price_cents: number;
  producto: string;
  tax_rate: number;
  tax_exempt: number;
  irpf_rate: number | null;
  /** Terminación que cubre; null = cualquiera. */
  extension: string | null;
}

/** Cuotas anuales de dominio, de una cuenta o de todas, de la más antigua a la más reciente. */
export function cuotasDeDominio(workspaceId?: string): CuotaDominio[] {
  return negocioAll<CuotaDominio & { provision: string }>(
    `SELECT s.id, s.workspace_id, s.status, s.paused_by, s.qty, s.currency, s.started_at, s.created_at, s.unit_cents,
            p.price_cents, p.name AS producto, p.tax_rate, p.tax_exempt, p.irpf_rate, p.provision
       FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
      WHERE s.interval = 'yearly' AND json_extract(p.provision, '$.kind') = 'domain'${workspaceId ? ' AND s.workspace_id = ?' : ''}
      ORDER BY s.workspace_id, s.created_at, s.rowid`,
    ...(workspaceId ? [workspaceId] : []),
  ).map(({ provision, ...c }) => {
    const p = parseProvision(provision);
    return { ...c, extension: p.kind === 'domain' ? p.extension ?? null : null };
  });
}

/** Incluida en un plan: la línea va a 0 € y el dominio lo paga la cuota del plan. */
export const estaIncluida = (c: Pick<CuotaDominio, 'unit_cents' | 'price_cents'>): boolean => (c.unit_cents ?? c.price_cents) === 0;

export const terminacion = (dominio: string): string => dominio.toLowerCase().split('.').pop() ?? '';

/** ¿Nombra ese texto el dominio, entero? «casa.es» no nombra «sa.es». */
export function nombraDominio(texto: string, dominio: string): boolean {
  return texto
    .toLowerCase()
    .split(/[\s:;,()«»"]+/)
    .some((p) => p.replace(/\.$/, '') === dominio.toLowerCase());
}

interface DominioComprado {
  dominio: string;
  expira_at: number | null;
}
interface RegistroVinculable extends DominioComprado {
  id: string;
  cuota_id: string | null;
}
const resumenDominio = (d: DominioComprado): DominioComprado => ({ dominio: d.dominio, expira_at: d.expira_at });
const compatible = (d: DominioComprado, c: CuotaDominio): boolean =>
  c.status !== 'cancelled' && c.qty === 1 && (c.extension === null || c.extension === terminacion(d.dominio));

/**
 * Sin vínculo, o vinculado a una cuota que se canceló o se eliminó. Un dominio que sigue
 * vigente tiene que poder pasar a la cuota nueva: atado a la otra, no se facturaba y caducaba.
 */
const sinVinculoVigente = (cuotaId: string | null): boolean =>
  cuotaId === null || !negocioGet("SELECT 1 FROM workspace_subscriptions WHERE id = ? AND status <> 'cancelled'", cuotaId);

/** Dominios de la cuenta, sin los que se dieron por caducados ni los que se han ido a otro proveedor. */
function dominiosComprados(workspaceId: string): RegistroVinculable[] {
  return negocioAll<RegistroVinculable>(
    `SELECT d.id, d.dominio, d.expira_at, d.cuota_id FROM registros_dominio d
      WHERE d.workspace_id = ? AND d.estado = 'hecho' AND d.trasladado_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM renovaciones_dominio r WHERE r.dominio = d.dominio AND r.expira_at = d.expira_at AND r.estado = 'caducado')
      ORDER BY d.created_at, d.rowid`,
    workspaceId,
  );
}

/**
 * Guarda una asociación que el flujo de alta/traslado acaba de acreditar.
 * No modifica una asociación distinta, salvo la de una cuota cancelada, ni
 * recupera automáticamente las históricas.
 */
export function vincularCuotaDominio(workspaceId: string, registroId: string, subId: string): boolean {
  return transaction(() => {
    const d = dominiosComprados(workspaceId).find((x) => x.id === registroId);
    const c = cuotasDeDominio(workspaceId).find((x) => x.id === subId);
    if (!d || !c || !compatible(d, c)) return false;
    if (d.cuota_id === subId) return true;
    if (!sinVinculoVigente(d.cuota_id)) return false;
    return !!negocioGet(`UPDATE registros_dominio SET cuota_id = ?
      WHERE id = ? AND workspace_id = ? AND estado = 'hecho' AND trasladado_at IS NULL AND cuota_id IS ?
        AND NOT EXISTS (SELECT 1 FROM registros_dominio WHERE cuota_id = ?) RETURNING id`, subId, registroId, workspaceId, d.cuota_id, subId);
  });
}

/** Cuota exacta del dominio: una asociación deducida por el orden nunca autoriza una baja individual. */
export function cuotaVinculadaAlDominio(workspaceId: string, registroId: string): CuotaDominio | null {
  const d = dominiosComprados(workspaceId).find((x) => x.id === registroId);
  if (!d?.cuota_id) return null;
  const c = cuotasDeDominio(workspaceId).find((x) => x.id === d.cuota_id);
  return c && compatible(d, c) ? c : null;
}

// Se reserva también la cuota de un registro que ya no está vigente o pertenece a otra cuenta.
function cuotasReservadas(workspaceId: string): Set<string> {
  return new Set(negocioAll<{ cuota_id: string }>(
    'SELECT d.cuota_id FROM registros_dominio d JOIN workspace_subscriptions s ON s.id = d.cuota_id WHERE s.workspace_id = ?', workspaceId,
  ).map((r) => r.cuota_id));
}

/**
 * Transferencia saliente o caducidad confirmada por el registrador. Para los
 * registros antiguos solo se conserva el caso inequívoco de una única pareja.
 * Se cuentan también las salidas previas sin resolver, para que dos bajas
 * sucesivas no conviertan la segunda en una coincidencia aparentemente única.
 * Las bajas solicitadas por el cliente requieren siempre el vínculo exacto.
 */
export function cuotaParaCierreRegistral(workspaceId: string, registroId: string): CuotaDominio | null {
  const d = dominiosComprados(workspaceId).find((r) => r.id === registroId);
  if (!d) return null;
  const cuotas = cuotasDeDominio(workspaceId);
  if (!sinVinculoVigente(d.cuota_id)) {
    return cuotas.find((c) => c.id === d.cuota_id && compatible(d, c)) ?? null;
  }
  const sinVinculo = negocioAll<{ dominio: string; cuota_id: string | null }>(
    "SELECT dominio, cuota_id FROM registros_dominio WHERE workspace_id = ? AND estado = 'hecho' AND cuota_terminada IS NULL",
    workspaceId,
  ).filter((r) => sinVinculoVigente(r.cuota_id));
  const reservadas = cuotasReservadas(workspaceId);
  const candidatas = cuotas.filter((c) => !reservadas.has(c.id) && c.status !== 'cancelled'
    && (c.extension === null || c.extension === terminacion(d.dominio)));
  if (candidatas.length !== 1 || !compatible(d, candidatas[0])) return null;
  const [cuota] = candidatas;
  const posibles = sinVinculo.filter((r) => cuota.extension === null || terminacion(r.dominio) === cuota.extension);
  return posibles.length === 1 && posibles[0].dominio === d.dominio ? cuota : null;
}

/** Vincula solo la cuota creada por la línea aceptada del alta, nunca por nombre u orden. */
export function vincularCuotaDominioAlta(workspaceId: string, altaId: string, dominio: string, quoteId: string, lineaId: string): boolean {
  return transaction(() => {
    const d = negocioGet<{ id: string }>(
      "SELECT id FROM registros_dominio WHERE workspace_id = ? AND alta_id = ? AND dominio = ? AND estado = 'hecho' AND trasladado_at IS NULL",
      workspaceId, altaId, dominio,
    );
    const origen = negocioGet<{ subscription_id: string }>(
      `SELECT o.subscription_id FROM origen_cuotas_dominio o JOIN quotes q ON q.id = o.quote_id
        JOIN altas_web a ON a.id = ? AND a.workspace_id = q.workspace_id
        WHERE q.id = ? AND o.linea_id = ? AND q.workspace_id = ? AND q.status = 'accepted'
          AND (a.quote_id = q.id OR a.extra_quote_id = q.id) AND a.dominio = ? AND a.estado <> 'cancelada'`,
      altaId, quoteId, lineaId, workspaceId, dominio,
    );
    return !!d && !!origen && vincularCuotaDominio(workspaceId, d.id, origen.subscription_id);
  });
}

/** Vincula la cuota a 0 € que creó un alta para el dominio que va incluido. Con más de una posible, ninguna. */
export function vincularCuotaIncluida(workspaceId: string, altaId: string, dominio: string, desde: number): boolean {
  return transaction(() => {
    const d = negocioGet<{ id: string }>(
      "SELECT id FROM registros_dominio WHERE workspace_id = ? AND alta_id = ? AND dominio = ? AND estado = 'hecho' AND trasladado_at IS NULL",
      workspaceId, altaId, dominio,
    );
    const reservadas = cuotasReservadas(workspaceId);
    const suyas = cuotasDeDominio(workspaceId).filter((c) => c.status === 'active' && estaIncluida(c) && c.extension === terminacion(dominio) && c.created_at >= desde && !reservadas.has(c.id));
    return !!d && suyas.length === 1 && vincularCuotaDominio(workspaceId, d.id, suyas[0].id);
  });
}

/**
 * Primero los vínculos acreditados. Solo los registros y cuotas sin vínculo
 * conservan la deducción histórica por terminación y orden; un dominio cuya cuota
 * se canceló cuenta como sin vínculo. Un vínculo incompatible o a un dominio que
 * se fue jamás se convierte en otro por deducción.
 */
export function dominiosPorCuota(workspaceId: string): Map<string, DominioComprado> {
  const out = new Map<string, DominioComprado>();
  const cuotas = cuotasDeDominio(workspaceId).filter((c) => c.status !== 'cancelled');
  const dominios = dominiosComprados(workspaceId);
  const reservadas = cuotasReservadas(workspaceId);
  const porId = new Map(cuotas.map((c) => [c.id, c]));
  for (const d of dominios) {
    if (!d.cuota_id) continue;
    const c = porId.get(d.cuota_id);
    if (c && compatible(d, c)) out.set(c.id, resumenDominio(d));
  }
  const sinVinculo = cuotas.filter((c) => !reservadas.has(c.id));
  const sinRegistro = dominios.filter((d) => sinVinculoVigente(d.cuota_id));
  for (const ext of new Set(sinVinculo.map((c) => c.extension))) {
    const suyas = sinVinculo.filter((c) => c.extension === ext);
    // Una cuota para cualquier terminación solo se empareja si no hay otras con las que confundirla.
    if (ext === null && suyas.length !== sinVinculo.length) continue;
    const candidatos = ext === null ? sinRegistro : sinRegistro.filter((d) => terminacion(d.dominio) === ext);
    if (candidatos.length !== suyas.length || suyas.some((c) => c.qty !== 1)) continue;
    suyas.forEach((c, i) => out.set(c.id, resumenDominio(candidatos[i])));
  }
  return out;
}

/** Cuota activa que paga ese dominio, o null si no se sabe cuál es. */
export function cuotaDelDominio(workspaceId: string, dominio: string): CuotaDominio | null {
  for (const [subId, d] of dominiosPorCuota(workspaceId)) {
    if (d.dominio === dominio) return cuotasDeDominio(workspaceId).find((c) => c.id === subId) ?? null;
  }
  return null;
}

/** Próximo aniversario de la cuota que es una renovación. */
export function proximaRenovacionDominio(c: Pick<CuotaDominio, 'started_at' | 'created_at'>, nowMs: number): number | null {
  for (let k: number = primeraRenovacion(c); k < 200; k++) {
    const a = aniversario(c.started_at, k);
    if (a > nowMs) return a;
  }
  return null;
}

/** Hasta cuántos días antes de su anualidad puede caducar un dominio que ella paga (se compró antes de contratar). */
const CADUCA_ANTES_DIAS = 31;

/**
 * Anualidad de la cuota que paga la renovación del dominio que caduca en
 * `expiraMs`. El dominio se registra el día en que el cliente elige el nombre,
 * después de contratar, así que su caducidad cae entre un aniversario y el
 * siguiente: la paga el anterior, aunque ya haya pasado. Buscar solo la próxima
 * facturaba un año de más a quien tardó en elegir.
 *
 * Cada anualidad paga una sola caducidad: si ya renovó el dominio, le toca a la siguiente.
 */
export function anualidadDeCaducidad(c: Pick<CuotaDominio, 'id' | 'started_at' | 'created_at'>, dominio: string, expiraMs: number): number | null {
  const gastadas = negocioAll<{ lines: string }>(
    // Medio año separa una caducidad de otra; una corrección de horas del registrador es la misma.
    `SELECT f.lines FROM renovaciones_dominio r JOIN workspace_invoices f ON f.id = r.factura_id WHERE r.dominio = ? AND r.expira_at < ?`,
    dominio,
    expiraMs - 180 * DAY,
  ).flatMap((f) => lineasDe(f).filter((l) => l.annualFee?.subscriptionId === c.id).map((l) => l.annualFee!.dueAt));
  for (let k: number = primeraRenovacion(c); k < 200; k++) {
    const a = aniversario(c.started_at, k);
    // Más atrás que esto, ese aniversario pagó la caducidad del año anterior.
    if (aniversario(a, 1) <= expiraMs + CADUCA_ANTES_DIAS * DAY || gastadas.some((g) => mismaAnualidad(g, a))) continue;
    return a;
  }
  return null;
}

/**
 * ¿Termina el contrato antes de que caduque el dominio? Entonces no se factura
 * otro año y su titular recibe los avisos de caducidad. Si caduca antes, se
 * renueva como siempre: la web y el correo lo necesitan hasta el último día.
 */
export const terminaAntesDeCaducar = (workspaceId: string, expiraMs: number): boolean =>
  !!negocioGet('SELECT 1 FROM contratos_fin_previsto WHERE workspace_id = ? AND fin_at < ?', workspaceId, expiraMs);

type LineaConCuota = Pick<InvoiceLine, 'label' | 'kind' | 'annualFee'>;

const lineasDe = (inv: { lines: string }): LineaConCuota[] => {
  const l = safeParse<LineaConCuota[]>(inv.lines, []);
  return Array.isArray(l) ? l : [];
};

/** Factura que solo cobra cuotas de dominio (y su descuento). Si lleva algo más, sigue las reglas de lo demás. */
export function esFacturaSoloDeDominio(inv: { lines: string }): boolean {
  const lineas = lineasDe(inv).filter((l) => l.kind !== 'discount');
  return lineas.length > 0 && lineas.every((l) => l.annualFee?.domain === true);
}

/** Factura de un solo dominio: quien no quiere conservarlo no la debe. Con dos que vencen a la vez, el otro sigue en ella. */
export const esFacturaDeUnDominio = (inv: { lines: string }): boolean =>
  esFacturaSoloDeDominio(inv) && lineasDe(inv).filter((l) => l.kind !== 'discount').length === 1;

/**
 * ¿Ha tenido ya esa anualidad alguna factura, aunque esté anulada? Una anulada
 * es una decisión de la administración: volver a emitirla cada diez minutos la
 * desharía.
 */
function yaTuvoFactura(facturas: LineaConCuota[][], subId: string, dueAt: number): boolean {
  return facturas.some((ls) => ls.some((l) => l.annualFee?.subscriptionId === subId && mismaAnualidad(l.annualFee.dueAt, dueAt)));
}

/**
 * El año que el registrador renovó al trasladar el dominio, porque le quedaban 30 días o menos: su
 * vencimiento es la caducidad que tenía, y no paga la siguiente (`anualidadDeCaducidad`). Legal
 * (26-12-2026): es la cuota de ese año, ya aceptada, y su factura sale al terminar el traslado.
 */
const anioDelTraslado = (c: Pick<CuotaDominio, 'id' | 'started_at'>): number | null =>
  negocioGet('SELECT 1 FROM traslados_entrada WHERE anio_sub_id = ?', c.id) ? aniversario(c.started_at, -1) : null;

/**
 * Borrador con las cuotas de dominio de la cuenta que se renuevan en los
 * próximos 30 días, o que se renovaron al trasladarlo, y aún no tienen factura; null si no hay ninguna. Una factura
 * por moneda: lo que quede en otra sale en el ciclo siguiente.
 */
export function borradorRenovacionDominio(ws: WorkspaceRow, cuotas: CuotaDominio[], nowMs: number): InvoiceRow | null {
  const dominios = dominiosPorCuota(ws.id);
  const facturas = negocioAll<{ lines: string }>('SELECT lines FROM workspace_invoices WHERE workspace_id = ?', ws.id).map(lineasDe);
  const lineas: LineDraft[] = [];
  const preciosAnuales: { subId: string; unitCents: number }[] = [];
  let moneda = '';
  const descuento = ws.discount_pct ?? (ws.plan_id ? getPlan(ws.plan_id)?.discount_pct : 0) ?? 0;
  for (const c of cuotas) {
    // Con la cuenta suspendida por impago, el dominio sigue caducando: sin su factura, el
    // cliente no sabría que tiene que pagarlo ni podría conservarlo (Legal, 26-12-2026).
    const vigente = c.status === 'active' || (c.status === 'paused' && c.paused_by === 'dunning');
    if (!vigente || estaIncluida(c)) continue;
    const d = dominios.get(c.id);
    const incluido = anioDelTraslado(c);
    if (incluido !== null && !yaTuvoFactura(facturas, c.id, incluido)) {
      moneda ||= c.currency.toUpperCase();
      if (c.currency.toUpperCase() !== moneda) continue;
      lineas.push({
        label: `${c.producto}${d ? `: ${d.dominio}` : ''} (año incluido en el traslado)`.slice(0, 120),
        kind: 'subscription',
        qty: c.qty,
        unitCents: c.unit_cents ?? c.price_cents,
        taxRate: c.tax_exempt ? 0 : c.tax_rate,
        irpfRate: c.irpf_rate || 0,
        annualFee: { subscriptionId: c.id, dueAt: incluido, domain: true },
        discountable: c.unit_cents === null,
      });
      continue;
    }
    const caduca = d?.expira_at && d.expira_at > nowMs ? d.expira_at : null;
    const vence = caduca ? anualidadDeCaducidad(c, d!.dominio, caduca) : proximaRenovacionDominio(c, nowMs);
    if (vence === null || terminaAntesDeCaducar(ws.id, caduca ?? vence)) continue;
    // Retiene solo la nueva factura de esa anualidad. No toca una ya emitida
    // ni el año del traslado previamente aceptado (rama anterior).
    if (intencionDominioPrevia(ws.id, c.id, vence)) continue;
    // Manda lo primero que llegue: el aniversario o la caducidad que da el registrador.
    const limite = caduca ? Math.min(vence, caduca) : vence;
    if (nowMs < limite - FACTURA_DOMINIO_DIAS * DAY || yaTuvoFactura(facturas, c.id, vence)) continue;
    moneda ||= c.currency.toUpperCase();
    if (c.currency.toUpperCase() !== moneda) continue;
    // Una subida que no se avisó 30 días antes de esta factura no se cobra este año.
    const r = precioDeRenovacion(c, precioDeHoy(c, c.price_cents, descuento), vence, limite - FACTURA_DOMINIO_DIAS * DAY);
    preciosAnuales.push({ subId: c.id, unitCents: r.unitCents });
    if (r.retenido) avisarSubidaRetenida(ws.id, c.producto);
    lineas.push({
      label: `${c.producto}${d ? `: ${d.dominio}` : ''} (anual)`.slice(0, 120),
      kind: 'subscription',
      qty: c.qty,
      unitCents: r.retenido ? r.unitCents : (c.unit_cents ?? c.price_cents),
      taxRate: c.tax_exempt ? 0 : c.tax_rate,
      irpfRate: c.irpf_rate || 0,
      annualFee: { subscriptionId: c.id, dueAt: vence, domain: true },
      discountable: c.unit_cents === null && !r.retenido,
    });
  }
  if (lineas.length === 0) return null;
  const profile = getBillingProfile();
  applyAccountDiscount(lineas, descuento, profile.defaultIrpfRate);
  const t = computeTotals(lineas, { defaultTaxRate: profile.vatRate, irpfRate: profile.defaultIrpfRate, regime: 'general' });
  // Sin periodo propio y nunca en el ancla de la cuenta: el ciclo mensual lo daría por facturado.
  const inicio = nowMs === ws.last_billed_period_end ? nowMs + 1 : nowMs;
  // La cuota vigente solo cambia si se guarda su factura; ambas escrituras son atómicas.
  return transaction(() => {
    const inv = createInvoice({
      workspace_id: ws.id,
      period_start: inicio,
      period_end: inicio,
      // Se cobra por adelantado: cuenta el día en que se emite, no el del borrador.
      operation_date: null,
      status: 'draft',
      currency: moneda,
      subtotal_cents: t.subtotal,
      tax_cents: t.tax,
      tax_rate: profile.vatRate,
      tax_breakdown: JSON.stringify(t.taxBreakdown),
      vat_regime: 'general',
      legal_mentions: legalMention('general'),
      irpf_rate: t.irpfRate,
      irpf_cents: t.irpf,
      total_cents: t.total,
      lines: JSON.stringify(t.lines),
      plan_name: null,
    });
    for (const p of preciosAnuales) anotarPrecioFacturado(p.subId, p.unitCents);
    return inv;
  });
}

/** Factura que cobra esa anualidad (sin las anuladas), o null. */
export function facturaDeAnualidad(workspaceId: string, subId: string, dueAt: number): { id: string; status: InvoiceRow['status'] } | null {
  const facturas = negocioAll<{ id: string; status: InvoiceRow['status']; lines: string }>(
    "SELECT id, status, lines FROM workspace_invoices WHERE workspace_id = ? AND status <> 'void' AND total_cents > 0 ORDER BY created_at DESC",
    workspaceId,
  );
  const f = facturas.find((x) => yaTuvoFactura([lineasDe(x)], subId, dueAt));
  return f ? { id: f.id, status: f.status } : null;
}

/** Cuentas a las que se les puede facturar la renovación de un dominio. */
export function cuentasConDominio(): { ws: WorkspaceRow; cuotas: CuotaDominio[] }[] {
  const porCuenta = new Map<string, CuotaDominio[]>();
  for (const c of cuotasDeDominio()) porCuenta.set(c.workspace_id, [...(porCuenta.get(c.workspace_id) ?? []), c]);
  return [...porCuenta].flatMap(([id, cuotas]) => {
    const ws = getWorkspace(id);
    return ws && ws.status === 'active' && (ws.dunning_stage ?? 0) < 3 ? [{ ws, cuotas }] : [];
  });
}
