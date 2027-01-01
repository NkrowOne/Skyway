import { errorNifCliente } from '../nif';
import { apuntarCobroStripe } from '../stripecuadre';
import { createHash } from 'crypto';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertWorkspaceAccess, currentUser, requireAdmin, requireAuth, requireSession } from '../auth';
import { audit, auditSystem } from '../audit';
import { anotarRebaja, nombreFactura, rebajaDeFactura, rebajaDeRectificativa } from '../avisoprecios';
import { avisarSinSesion } from '../sinsesion';
import {
  assignSeriesNumber,
  createInvoice,
  deleteInvoice,
  skipBillingPeriod,
  skippedBillingPeriodEnd,
  listSkippedBillingPeriods,
  deleteSkippedBillingPeriod,
  getInvoice,
  InvoiceQuoteRef,
  markInvoiceEmailed,
  quoteRefOfInvoice,
  quoteRefsByInvoice,
  getInvoiceByStripeSession,
  getPlan,
  getProduct,
  getWorkspace,
  negocioGet,
  invoiceExistsForCycle,
  listBillableSubscriptions,
  listInvoices,
  listPendingCharges,
  listPlanPeriodsInRange,
  listRectificationsOf,
  listTiers,
  markChargesInvoiced,
  negocioAll,
  negocioRun,
  planContractedSince,
  reopenChargesForInvoice,
  reopenChargesNotIn,
  resolveAlertsByDedupe,
  transaction,
  trasGuardar,
  updateInvoice,
  updateWorkspace,
  workspaceMeterUsage,
  workspaceOverageRange,
  workspaceUsageRange,
  pausasDeCuota,
} from '../db';
import { repasarCobros } from '../gestiontienda';
import { getBillingProfile, getStripeSecretKey, stripeAdmiteCuenta, stripeDisponible } from '../company';
import { ALTA_TIENDA, WEBS_CON_DATOS } from '../nombrescatalogo';
import { brandName, fechaCorreo, portalPublicUrl, saludoCorreo, sendBrandMail } from '../brandmail';
import { mailReady } from '../correo';
import { aiCostPlusLines } from '../aiusage';
import { DEFAULT_COUNTRY, countryName } from '../countries';
import { anioMadrid, diaMadrid, trimestreDe } from '../fechamadrid';
import { fireAlert, fireWorkspaceAlert } from '../alerts';
import { cuandoActivo, siActivo } from '../esperavigia';
import { InvoicePdfData, renderInvoicePdf } from '../invoicepdf';
import { diaDeImputacion } from '../librosregistro';
import { lineaWhatsapp } from '../whatsappavisos';
import { MailError } from '../mailer';
import { effectiveDueAt, isOverdue } from './accounting';
import { getBillingAutomation } from '../billingsettings';
import { priceTiers } from '../pricing';
import { plazosDeImpago, reactivateWorkspaceIfCurrent } from '../billingauto';
import { CobroRetiradoRow, MOTIVOS_RETIRADA, cobrosRetiradosDe, registrarCobroRetirado, sesionRetirada, vencimientoImpreso } from '../cobroretirado';
import { anualidadDelCiclo } from '../cuotaanual';
import { parseProvision } from '../provision';
import { fechaValida } from '../gastos';
import { facturaCobrada, facturaEmitida } from '../pagos';
import { pendienteDeFactura, saldosDeFacturas } from '../saldofacturas';
import { anotarConsulta, anotarRepasoStripe, sesionCerrada, ultimaConsulta } from '../sesionesstripe';
import { importe as importeStripe } from '../stripeavisos';
import { anotarAnuncio, cargoDeCuota, esFacturaDelMes, prepararCargo, suspendidaPorImpago } from '../cargocuota';
import { direccionDeAviso } from '../direccionaviso';
import { cobroDeFactura, cobroPrevisto } from '../cobroprevisto';
import { cycleAnchor, lastCutoff } from '../ciclo';
import { conservarMarcas } from '../lineaseditadas';
import { anotarPrecioFacturado, precioDeHoy, precioDeRenovacion } from '../cuotavigente';
import { Permiso, QuienPermite, apuntarPermiso, enlaceSinGuardar, guardadaAlPagar, nombreTarjeta, pagadaPorDomiciliacion, tarjetaActiva, sesionCompletada, tarjetaDeSesionPedida, textoDelPermiso } from '../tarjetaguardada';
import { huecoParaSaldo, lineasDeSaldo, premiosValidos, saldos } from '../recomendaciones';
import {
  StripeCheckoutSession,
  StripeError,
  TransferCountry,
  createStripeCheckout,
  ensureStripeCustomer,
  expireStripeCheckout,
  getStripeBankTransfer,
  retrieveStripeCheckout,
  stripeAmount,
} from '../stripe';
import { BillingProfile, InvoiceLine, InvoiceRow, InvoiceStatus, IssuerSnapshot, PaymentMethod, PlanRow, TaxBreakdownEntry, VatRegime, WorkspaceRow } from '../types';
import { MILLARES_SIEMPRE, conceptoTransferencia, safeParse, titularCuenta } from '../util';

const HOUR_MS = 3_600_000;

/** Error de negocio de facturación: la ruta lo traduce a 400 con su mensaje. */
export class BillingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BillingError';
  }
}

function enMoneda(cents: number, currency: string): string {
  return new Intl.NumberFormat('es-ES', { style: 'currency', currency: (currency || 'EUR').toUpperCase(), ...MILLARES_SIEMPRE }).format(cents / 100);
}

const VAT_REGIMES: [VatRegime, ...VatRegime[]] = [
  'general',
  'exento_intracom_art25',
  'exento_export_art21',
  'inversion_sujeto_pasivo',
  'recargo_equivalencia',
  'exento_otros',
  'no_sujeto',
];

const ERROR_PREMIO = 'El descuento por invitación no existe, no es de esta cuenta o supera el saldo que le queda.';

const lineSchema = z.object({
  label: z.string().trim().min(1).max(120),
  kind: z.enum(['plan', 'usage', 'custom', 'product', 'subscription', 'discount']).default('custom'),
  qty: z.coerce.number().min(0).max(1_000_000).default(1),
  unitCents: z.coerce.number().int().min(-100_000_00).max(100_000_00).default(0),
  // Tipo de IVA (%) de la línea; permite facturas con varios tipos. Ausente = el de la factura.
  taxRate: z.coerce.number().min(0).max(100).optional(),
  // Tipo de retención de IRPF (%) de la línea: solo algunos conceptos (servicios
  // profesionales) retienen. Ausente = el tipo por defecto de la factura.
  irpfRate: z.coerce.number().min(0).max(100).optional(),
  // Cargo puntual del que procede la línea; viaja de ida y vuelta con el editor
  // para poder reabrir el cargo si se elimina su línea.
  chargeId: z.string().trim().max(60).optional(),
  // Anualidad que cobra la línea: es la constancia de que ya está facturada.
  annualFee: z.object({ subscriptionId: z.string().trim().max(60), dueAt: z.number().int(), domain: z.boolean().optional() }).optional(),
  // Premio de una invitación que descuenta la línea: es la constancia de cuánto se ha gastado.
  recomendacionId: z.string().trim().max(60).optional(),
  invitacionId: z.string().trim().max(60).optional(),
});

/** Acota a entero seguro: por encima de 2^53 se perdería precisión al almacenar. */
const clampSafe = (n: number): number => Math.max(-Number.MAX_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, n));

/**
 * Redondeo al céntimo «mitad lejos de cero», simétrico en signo. `Math.round`
 * lleva la mitad hacia +∞ (100,5 → 101 pero −100,5 → −100), así que la reversa de
 * una rectificativa —la misma base con el signo cambiado— no neteaba exactamente
 * la cuota de la original y una anulación total dejaba ±1 céntimo de IVA o IRPF.
 */
export function roundCents(x: number): number {
  const r = Math.round(Math.abs(x));
  return (x < 0 ? -r : r) || 0; // `|| 0` evita el −0
}

/**
 * Porcentaje de una base en céntimos. Se multiplica ANTES de dividir: con tipos
 * enteros `base * rate` es exacto y la división por 100 solo puede caer en una
 * mitad exacta (…,5), que se redondea bien; `base * (rate / 100)` arrastra el
 * error de 0,21 en coma flotante y en algunas bases cambia el céntimo.
 */
export function cuota(base: number, rate: number): number {
  return roundCents((base * rate) / 100);
}

/**
 * Línea de trabajo del borrador de ciclo. `discountable` es transitorio (no viaja
 * en lineSchema ni se persiste): marca qué líneas admite el descuento comercial.
 * Se fija en el bucle de suscripciones porque en `rawLines` ya se ha perdido el
 * vínculo con la suscripción (tramos y cuota fija comparten kind:'subscription').
 */
export type LineDraft = LineaConMarcas & { discountable?: boolean };
/** Lo que decide si la factura se carga automáticamente lo pone el servidor: no se admite del editor (`lineaseditadas.ts`). */
type LineaConMarcas = z.infer<typeof lineSchema> & Pick<InvoiceLine, 'monthlyFee' | 'annualPlan' | 'noAceptada'>;

/**
 * Aplica el descuento comercial de la cuenta/plan (%) empujando UNA línea de
 * descuento por cada combinación de (tipo de IVA, tipo de IRPF) presente entre las
 * líneas descontables. Así los dos desgloses siguen cuadrando: computeTotals
 * agrupa por tipo y redondea la cuota una vez sobre cada base ya descontada. Se
 * agrupa también por IRPF porque, si no, el descuento reduciría la base de un tipo
 * de retención distinto al de la línea descontada. Se excluyen las líneas con
 * precio negociado por cliente (unit_cents) para no descontar dos veces. El clamp
 * por grupo evita bases negativas.
 */
export function applyAccountDiscount(rawLines: LineDraft[], pct: number, defaultIrpf: number): void {
  if (!(pct > 0)) return;
  const clamped = Math.min(100, pct);
  const baseByRate = new Map<string, { taxRate: number; irpfRate: number; base: number }>();
  for (const l of rawLines) {
    if (!l.discountable) continue;
    const amount = roundCents(l.qty * l.unitCents);
    if (amount <= 0) continue; // solo se descuenta sobre importes positivos
    const taxRate = l.taxRate ?? 0;
    // El IRPF se normaliza con el MISMO criterio que `computeTotals` (ausente = el
    // tipo por defecto de la factura). Agrupar por el valor crudo separaba en dos
    // grupos las líneas con `undefined` y las que traen ese mismo tipo explícito,
    // produciendo dos descuentos con la etiqueta idéntica.
    const irpfRate = l.irpfRate ?? defaultIrpf;
    const key = `${taxRate}|${irpfRate}`;
    const entry = baseByRate.get(key) ?? { taxRate, irpfRate, base: 0 };
    entry.base += amount;
    baseByRate.set(key, entry);
  }
  // El desdoble puede venir del IVA, del IRPF o de ambos. Anotar siempre el IVA
  // dejaba DOS líneas rotuladas exactamente igual con importes distintos cuando lo
  // que variaba era la retención: la factura resultaba incomprensible aunque los
  // importes fueran correctos. Se nombra solo la dimensión que de verdad varía.
  const grupos = [...baseByRate.values()];
  const multiVat = new Set(grupos.map((g) => g.taxRate)).size > 1;
  const multiIrpf = new Set(grupos.map((g) => g.irpfRate)).size > 1;
  for (const { taxRate, irpfRate, base } of grupos) {
    if (base <= 0) continue;
    const disc = Math.min(base, cuota(base, clamped)); // nunca supera la base del grupo
    if (disc <= 0) continue;
    const matices = [multiVat ? `IVA ${taxRate}%` : '', multiIrpf ? `IRPF ${irpfRate}%` : ''].filter(Boolean);
    rawLines.push({
      label: `Descuento ${clamped}%${matices.length > 0 ? ` (${matices.join(', ')})` : ''}`,
      kind: 'discount',
      qty: 1,
      unitCents: -disc,
      taxRate,
      irpfRate,
    });
  }
}

/**
 * Lo que sigue facturado de una factura tras sus rectificativas. Cada una revierte
 * las líneas vigentes y añade las correctas, así que basta con quitar las parejas
 * de igual importe y tipos con el signo contrario.
 */
function lineasVigentes(facturas: InvoiceRow[]): InvoiceLine[] {
  const vigentes: InvoiceLine[] = [];
  const iva = (l: InvoiceLine): number => l.taxRate ?? facturas[0].tax_rate;
  for (const l of facturas.flatMap((f) => parseLines(f.lines))) {
    const i = vigentes.findIndex((v) => importeDeLinea(v) === -importeDeLinea(l) && iva(v) === iva(l) && (v.irpfRate ?? 0) === (l.irpfRate ?? 0));
    if (i >= 0) vigentes.splice(i, 1);
    else if (importeDeLinea(l) !== 0) vigentes.push(l);
  }
  return vigentes;
}

const importeDeLinea = (l: InvoiceLine): number => l.amountCents ?? roundCents(l.qty * l.unitCents);

/**
 * Totales que dejan a cero la suma de esas facturas. Se niegan los ya calculados: tras
 * una corrección parcial, volver a redondear la cuota puede dejar un céntimo suelto.
 */
function totalesQueAnulan(facturas: InvoiceRow[], t: Totals): Totals {
  const porTipo = new Map<number, TaxBreakdownEntry>();
  for (const b of facturas.flatMap((f) => parseBreakdown(f.tax_breakdown))) {
    const g = porTipo.get(b.rate) ?? { rate: b.rate, base_cents: 0, quota_cents: 0 };
    porTipo.set(b.rate, { rate: b.rate, base_cents: g.base_cents - b.base_cents, quota_cents: g.quota_cents - b.quota_cents });
  }
  const taxBreakdown = [...porTipo.values()].filter((g) => g.base_cents !== 0 || g.quota_cents !== 0).sort((a, b) => b.rate - a.rate);
  const suma = (campo: 'tax_cents' | 'irpf_cents' | 'total_cents'): number => -facturas.reduce((s, f) => s + f[campo], 0) || 0;
  return { ...t, taxBreakdown, tax: suma('tax_cents'), irpf: suma('irpf_cents'), total: suma('total_cents') };
}

/** Año y trimestre de un día AAAA-MM-DD, comparables como texto. */
const trimestreFiscal = (dia: string): string => `${dia.slice(0, 4)}-${trimestreDe(dia)}`;

/**
 * Una factura de un trimestre terminado puede estar ya declarada: anularla la
 * quitaría del libro de ese trimestre sin dejar rastro en el actual. Se rectifica.
 */
function esDeTrimestreTerminado(inv: InvoiceRow): boolean {
  return inv.issued_at != null && trimestreFiscal(diaDeImputacion(inv)) < trimestreFiscal(diaMadrid(Date.now()));
}

/** Transiciones de estado permitidas: una factura emitida no vuelve a borrador. */
const ALLOWED_TRANSITIONS: Record<InvoiceStatus, InvoiceStatus[]> = {
  draft: ['draft', 'issued', 'paid', 'void'],
  issued: ['issued', 'paid', 'void'],
  paid: ['paid'],
  void: ['void'],
};

/** ¿El régimen implica IVA a cero (exención, inversión del sujeto pasivo, no sujeción)? */
function isZeroVatRegime(regime: VatRegime): boolean {
  return regime !== 'general' && regime !== 'recargo_equivalencia';
}

/** Mención legal obligatoria en la factura según el régimen de IVA aplicado. */
export function legalMention(regime: VatRegime): string | null {
  switch (regime) {
    case 'exento_intracom_art25':
      return 'Operación exenta de IVA por entrega intracomunitaria (art. 25 Ley 37/1992).';
    case 'exento_export_art21':
      return 'Operación exenta de IVA por exportación (art. 21 Ley 37/1992).';
    case 'inversion_sujeto_pasivo':
      return 'Operación con inversión del sujeto pasivo (art. 84.Uno.2.º Ley 37/1992): el IVA lo liquida el destinatario.';
    case 'exento_otros':
      return 'Operación exenta de IVA.';
    case 'no_sujeto':
      return 'Operación no sujeta a IVA.';
    default:
      return null;
  }
}

export interface Totals {
  lines: InvoiceLine[];
  subtotal: number;
  taxBreakdown: TaxBreakdownEntry[];
  tax: number;
  irpf: number;
  /** Tipo de retención a guardar en la factura: el único si es uniforme, o el efectivo. */
  irpfRate: number;
  /** La factura mezcla varios tipos de retención: `irpfRate` es solo orientativo. */
  irpfMixed: boolean;
  total: number;
}

/**
 * Normaliza líneas y calcula el total conforme a la normativa española: la cuota
 * de IVA se agrupa por tipo impositivo y se redondea UNA sola vez por cada base
 * (no por línea), la retención de IRPF se agrupa igual por tipo de retención (una
 * misma factura puede llevar conceptos sujetos a retención y otros no) y el total
 * es base + IVA − retención. Todo se recomputa siempre en el servidor.
 */
export function computeTotals(
  rawLines: LineaConMarcas[],
  opts: { defaultTaxRate: number; irpfRate: number; regime: VatRegime },
): Totals {
  const zeroVat = isZeroVatRegime(opts.regime);
  // El tipo REAL de cada línea se conserva siempre; la exención se aplica solo al
  // calcular el desglose. Persistir un 0 en la línea era irreversible: al volver de
  // un régimen exento a «general», el fallback ya no se activaba (0 no es
  // undefined) y la factura se quedaba con base entera y 0,00 € de IVA.
  const lines: InvoiceLine[] = rawLines.map((l) => ({
    label: l.label,
    kind: l.kind,
    qty: l.qty,
    unitCents: l.unitCents,
    amountCents: clampSafe(roundCents(l.qty * l.unitCents)),
    taxRate: l.taxRate ?? opts.defaultTaxRate,
    irpfRate: l.irpfRate ?? opts.irpfRate,
    ...(l.chargeId ? { chargeId: l.chargeId } : {}),
    ...(l.annualFee ? { annualFee: l.annualFee } : {}),
    ...(l.monthlyFee ? { monthlyFee: l.monthlyFee } : {}),
    ...(l.annualPlan ? { annualPlan: true } : {}),
    ...(l.noAceptada ? { noAceptada: true } : {}),
    ...(l.recomendacionId ? { recomendacionId: l.recomendacionId } : {}),
    ...(l.invitacionId ? { invitacionId: l.invitacionId } : {}),
  }));
  /** Tipo que se REPERCUTE: cero en los regímenes exentos, el de la línea si no. */
  const tipoEfectivo = (l: InvoiceLine): number => (zeroVat ? 0 : l.taxRate ?? 0);
  const subtotal = clampSafe(lines.reduce((sum, l) => sum + l.amountCents, 0));
  // Bases agrupadas por tipo; la cuota se redondea una vez sobre la base del tipo.
  const byRate = new Map<number, number>();
  for (const l of lines) {
    const rate = tipoEfectivo(l);
    byRate.set(rate, (byRate.get(rate) ?? 0) + l.amountCents);
  }
  const taxBreakdown: TaxBreakdownEntry[] = [...byRate.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([rate, base]) => ({
      rate,
      base_cents: clampSafe(base),
      quota_cents: clampSafe(cuota(base, rate)),
    }));
  const tax = clampSafe(taxBreakdown.reduce((sum, b) => sum + b.quota_cents, 0));
  // Retención por tipo: solo los conceptos sujetos (p. ej. servicios profesionales)
  // retienen, y cada base se redondea una sola vez.
  const byIrpf = new Map<number, number>();
  for (const l of lines) {
    const rate = l.irpfRate ?? 0;
    byIrpf.set(rate, (byIrpf.get(rate) ?? 0) + l.amountCents);
  }
  let irpf = 0;
  for (const [rate, base] of byIrpf) irpf += cuota(base, rate);
  irpf = clampSafe(irpf);
  // Tipo a guardar en la cabecera: el único si todas las líneas comparten
  // retención; si no, el efectivo sobre la base (solo informativo: el importe
  // bueno es `irpf`, calculado por tramos).
  const rates = [...byIrpf.keys()];
  const irpfMixed = rates.length > 1;
  const irpfRate = !irpfMixed ? rates[0] ?? opts.irpfRate : subtotal !== 0 ? Math.round((irpf / subtotal) * 10000) / 100 : opts.irpfRate;
  const total = clampSafe(subtotal + tax - irpf);
  return { lines, subtotal, taxBreakdown, tax, irpf, irpfRate, irpfMixed, total };
}

function parseLines(json: string): InvoiceLine[] {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function parseBreakdown(json: string): TaxBreakdownEntry[] {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/**
 * Referencia obligatoria a la factura corregida (art. 15.2 RD 1619/2012). Se usa
 * al crear la rectificativa y al reconstruir sus menciones tras editar el
 * borrador, para que no se pierda por el camino.
 */
function rectifyNote(inv: InvoiceRow): string | null {
  if (inv.invoice_type !== 'rectificativa' || !inv.rectifies_invoice_id) return null;
  const original = getInvoice(inv.rectifies_invoice_id);
  const ref = original?.number ?? inv.rectifies_invoice_id;
  return `Rectifica la factura ${ref}. Motivo: ${inv.rectify_reason ?? 'sin especificar'}`;
}

/** Menciones legales completas de una factura: referencia rectificativa + régimen. */
function invoiceMentions(inv: InvoiceRow, regime: VatRegime): string | null {
  const mention = legalMention(regime);
  const ref = rectifyNote(inv);
  if (!ref) return mention;
  return mention ? `${ref} · ${mention}` : ref;
}

/**
 * Comprueba los datos que una factura completa debe llevar por normativa antes de
 * numerarla (art. 6 RD 1619/2012): identificación fiscal del emisor y, salvo en la
 * simplificada, también del destinatario. Devuelve el motivo del bloqueo o null.
 * Solo lo aplican los caminos de emisión deliberados: el webhook de cobro nunca
 * debe quedarse sin marcar un pago ya realizado por un dato de configuración.
 */
function fiscalBlocker(inv: InvoiceRow, profile: BillingProfile, ws: WorkspaceRow | undefined): string | null {
  if (!profile.companyName.trim() || !profile.taxId.trim()) {
    return 'Falta la razón social o el NIF del emisor. Complétalos en Contabilidad → Datos de la empresa antes de emitir.';
  }
  if (inv.invoice_type !== 'simplificada') {
    const taxId = inv.client_tax_id ?? ws?.billing_tax_id ?? '';
    if (!taxId.trim()) {
      return 'Falta el NIF/CIF del cliente, obligatorio en una factura completa. Rellénalo en la ficha de la cuenta o emítela como simplificada.';
    }
    // Una factura completa lleva también el domicilio del destinatario
    // (art. 6 del Reglamento de facturación), y en España un NIF con su control.
    const address = inv.client_address ?? ws?.billing_address ?? '';
    if (!address.trim()) {
      return 'Falta el domicilio fiscal del cliente, obligatorio en una factura completa. Rellénalo en la ficha de la cuenta o emítela como simplificada.';
    }
    const errorNif = errorNifCliente(taxId, inv.client_country ?? ws?.billing_country ?? null);
    if (errorNif) return `${errorNif} Corrígelo en la ficha de la cuenta antes de emitir.`;
  }
  return null;
}

/**
 * Devuelve el ancla de facturación al inicio del periodo cuando la factura que lo
 * cerraba desaparece (se borra el borrador) o se anula. Sin esto, ese periodo
 * quedaría facturado «según el ancla» pero sin ninguna factura viva: nadie lo
 * volvería a facturar.
 *
 * Rebobina aunque el ancla haya avanzado MÁS ALLÁ del periodo anulado —hay ciclos
 * posteriores ya facturados—: comprobar solo el último dejaba el hueco sin
 * facturar para siempre. Los periodos posteriores no se duplican porque el tick
 * salta los que ya tienen factura viva (`invoiceExistsForCycle`) y vuelve a
 * empujar el ancla al pasar por ellos.
 */
function rewindAnchorIfLast(inv: Pick<InvoiceRow, 'id' | 'workspace_id' | 'period_start' | 'period_end'>): void {
  const ws = getWorkspace(inv.workspace_id);
  if (!ws || ws.last_billed_period_end == null) return;
  // El ancla solo retrocede: si ya está en el inicio del periodo (o antes), ese
  // periodo ya consta como pendiente y no hay nada que devolver.
  if (ws.last_billed_period_end <= inv.period_start) return;
  // Si otra factura EXPEDIDA y viva sigue cubriendo (parte de) ese periodo, el
  // periodo no queda sin facturar y no hay nada que devolver. Sin esta comprobación,
  // anular una rectificativa (mismo periodo que su original) o una factura a medida
  // cuyo periodo no coincide con un corte rebobinaba el ancla a mitad de un mes ya
  // facturado, y el tick volvía a cobrar el plan y el consumo de ese tramo: el
  // salto por `invoiceExistsForCycle` solo protege cuando `period_start` coincide.
  const solapada = listInvoices(ws.id).some(
    (o) => o.id !== inv.id && o.status !== 'draft' && o.status !== 'void' && o.period_start < inv.period_end && o.period_end > inv.period_start,
  );
  if (solapada) return;
  updateWorkspace(ws.id, { last_billed_period_end: inv.period_start });
}

const DOMICILIACION = 'Domiciliación bancaria';

/** Cómo se pagó, dicho para el cliente. «Otro» no le dice nada: solo sale la fecha. */
const FORMA_PAGO_PDF: Record<PaymentMethod, string> = {
  bank_transfer: 'Transferencia bancaria',
  stripe: 'Pago en línea',
  card: 'Tarjeta',
  cash: 'Efectivo',
  other: '',
};

function formaPagoPdf(inv: InvoiceRow): string | null {
  const forma = pagadaPorDomiciliacion(inv.id) ? DOMICILIACION : inv.payment_method ? FORMA_PAGO_PDF[inv.payment_method] : '';
  const fecha = inv.status === 'paid' && inv.paid_at ? `Pagada el ${fechaCorreo(inv.paid_at)}` : '';
  return [forma, fecha].filter(Boolean).join('. ') || null;
}

/** Reúne la factura y sus datos congelados en el modelo que pinta el PDF. */
function invoicePdfData(inv: InvoiceRow): InvoicePdfData {
  const profile = getBillingProfile();
  const ws = getWorkspace(inv.workspace_id);
  // Emisor y destinatario: los CONGELADOS al emitir mandan sobre los vivos. Un
  // borrador aún no los tiene, así que se cae a los actuales (es una previsión).
  const snap = safeParse<IssuerSnapshot | null>(inv.issuer_snapshot, null);
  const lineaWa = lineaWhatsapp(ws?.client_code);
  return {
    number: inv.number ?? 'BORRADOR',
    status: inv.status,
    invoiceType: inv.invoice_type === 'rectificativa' ? 'rectificativa' : inv.invoice_type === 'simplificada' ? 'simplificada' : 'normal',
    issuedAt: inv.issued_at,
    operationDate: inv.operation_date,
    periodStart: inv.period_start,
    periodEnd: inv.period_end,
    // El congelado manda; las facturas anteriores a la columna caen al perfil vivo.
    dueAt: vencimientoImpreso(inv) ?? (inv.issued_at ? inv.issued_at + profile.paymentTermsDays * 86_400_000 : null),
    currency: inv.currency,
    issuer: {
      // Una factura emitida conserva la cabecera con la que salió: si se emitió
      // antes del nombre comercial, sigue encabezada por la razón social.
      tradeName: snap ? (snap.tradeName ?? '') : profile.tradeName,
      companyName: snap?.companyName ?? profile.companyName,
      taxId: snap?.taxId ?? profile.taxId,
      address: snap?.address ?? profile.address,
      email: snap?.email ?? profile.email,
      phone: snap?.phone ?? profile.phone,
    },
    client: {
      name: inv.client_name ?? ws?.name ?? '',
      taxId: inv.client_tax_id ?? ws?.billing_tax_id ?? null,
      address: inv.client_address ?? ws?.billing_address ?? null,
      country: countryName(inv.client_country ?? ws?.billing_country),
    },
    lines: parseLines(inv.lines),
    subtotalCents: inv.subtotal_cents,
    taxBreakdown: parseBreakdown(inv.tax_breakdown),
    taxCents: inv.tax_cents,
    irpfRate: inv.irpf_rate,
    // Si las líneas no comparten retención, el tipo de cabecera es orientativo.
    irpfMixed: new Set(parseLines(inv.lines).map((l) => l.irpfRate ?? 0)).size > 1,
    irpfCents: inv.irpf_cents,
    totalCents: inv.total_cents,
    legalMentions: inv.legal_mentions,
    notes: inv.notes,
    paymentMethod: formaPagoPdf(inv),
    // Una factura cobrada o saldada no lleva a dónde pagarla: con los datos de
    // la cuenta a la vista, se paga dos veces. El borrador es una previsión.
    bank:
      inv.status !== 'draft' && pendienteDeFactura(inv) <= 0
        ? { iban: '', bic: '', bankName: '' }
        : {
            iban: profile.iban,
            bic: profile.bic,
            bankName: profile.bankName,
            // Solo donde se puede pagar por transferencia: ni borradores (sin
            // número) ni rectificativas.
            ...(profile.iban && inv.number && inv.invoice_type !== 'rectificativa' ? { holder: titularCuenta(profile), concept: conceptoTransferencia(inv.number) } : {}),
          },
    footer: profile.footer,
    // «Habla con nosotros por WhatsApp…» con el código del cliente, solo con WhatsApp activo y número público.
    ...(lineaWa ? { extraBlocks: [{ rotulo: 'Atención al cliente', texto: lineaWa }] } : {}),
  };
}

/** Nombre del fichero con el que se descarga o se adjunta la factura. */
export function invoiceFilename(inv: InvoiceRow): string {
  return `factura-${(inv.number ?? inv.id).replace(/[^A-Za-z0-9._-]/g, '-')}.pdf`;
}

/**
 * PDFs ya renderizados, acotados a las últimas facturas usadas. Una factura
 * emitida es inmutable (`locked`), pero su PDF no depende solo de la fila: el
 * IBAN y el pie salen del perfil vivo, y las anteriores a las columnas congeladas
 * caen a los datos actuales de la cuenta. Por eso la entrada no se valida por
 * `id + locked`, sino con un hash del modelo completo que pinta el PDF: si algo
 * cambia se vuelve a renderizar; si no, se sirve el mismo Buffer sin comprimir
 * de nuevo. Los borradores cambian con cada edición y no se cachean.
 */
const PDF_CACHE_MAX = 50;
const pdfCache = new Map<string, { hash: string; pdf: Buffer }>();

export async function invoicePdf(inv: InvoiceRow): Promise<Buffer> {
  const data = invoicePdfData(inv);
  if (inv.status === 'draft') return renderInvoicePdf(data);
  const hash = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const hit = pdfCache.get(inv.id);
  if (hit && hit.hash === hash) {
    // Se reinserta para que la expulsión por antigüedad siga el último uso.
    pdfCache.delete(inv.id);
    pdfCache.set(inv.id, hit);
    return hit.pdf;
  }
  const pdf = await renderInvoicePdf(data);
  pdfCache.set(inv.id, { hash, pdf });
  while (pdfCache.size > PDF_CACHE_MAX) {
    const oldest = pdfCache.keys().next().value;
    if (oldest === undefined) break;
    pdfCache.delete(oldest);
  }
  return pdf;
}

/** Facturas que se están enviando ahora mismo. */
const enviandoFactura = new Set<string>();

/** Un día de intentos: cubre un corte largo de Mailway y no pasa de lo que dura su clave de idempotencia. */
export const INTENTOS_ENVIO = 28;
/** A los veinte minutos ya no es un reinicio: se avisa a la administración, y se sigue intentando. */
const INTENTO_QUE_AVISA = 3;
/** Una hora en cada pasada del planificador (10 minutos); después, cada hora. */
export const esperaTrasIntento = (intento: number): number => (intento < 6 ? 0 : HOUR_MS);

/**
 * Anota que la factura recién emitida se envía al cliente y la envía en segundo
 * plano: la emisión ya está hecha y un correo lento no hace esperar a nadie. Se
 * llama en la transacción que la emite; si Skyway se reinicia antes de enviarla o
 * el correo no responde, sale con `enviarFacturasPendientes`.
 */
export function programarEnvioFactura(invoiceId: string): void {
  // La confirmación de su pago ya lleva la factura: con ella pendiente, sería el mismo PDF dos veces.
  negocioRun("UPDATE workspace_invoices SET envio_pendiente = 1, envio_motivo = 'factura', envio_intento_at = 0 WHERE id = ? AND NOT (envio_pendiente > 0 AND envio_motivo = 'pago')", invoiceId);
  trasGuardar(() => void enviarFacturaProgramada(invoiceId).catch(() => undefined));
}

/** Igual, para la confirmación del pago. Sustituye a la factura que no hubiera salido todavía. */
export function programarConfirmacionPago(invoiceId: string): void {
  negocioRun("UPDATE workspace_invoices SET envio_pendiente = 1, envio_motivo = 'pago', envio_intento_at = 0 WHERE id = ?", invoiceId);
  trasGuardar(() => void enviarFacturaProgramada(invoiceId).catch(() => undefined));
}

interface EnvioPendiente {
  /** Número del intento que toca; 0, nada que enviar. */
  envio_pendiente: number;
  envio_motivo: 'factura' | 'pago';
}

async function enviarFacturaProgramada(invoiceId: string): Promise<void> {
  if (enviandoFactura.has(invoiceId)) return;
  enviandoFactura.add(invoiceId);
  try {
    const inv = getInvoice(invoiceId);
    const envio = negocioGet<EnvioPendiente>('SELECT envio_pendiente, envio_motivo FROM workspace_invoices WHERE id = ?', invoiceId);
    if (!inv || !envio || envio.envio_pendiente === 0) return;
    const pago = envio.envio_motivo === 'pago';
    const intento = envio.envio_pendiente;
    let siguiente = 0;
    if (pago ? inv.status === 'paid' : inv.status !== 'void' && !inv.emailed_at) {
      const r = await sendInvoiceEmail(inv, { pago, callado: intento < INTENTO_QUE_AVISA });
      if (!r.ok && !r.definitivo && intento < INTENTOS_ENVIO) siguiente = intento + 1;
    }
    // Con el motivo: si se ha cobrado mientras salía la factura, la confirmación sigue pendiente.
    negocioRun(
      'UPDATE workspace_invoices SET envio_pendiente = ?, envio_intento_at = ? WHERE id = ? AND envio_motivo = ?',
      siguiente,
      siguiente > 0 ? Date.now() + esperaTrasIntento(intento) : 0,
      invoiceId,
      envio.envio_motivo,
    );
  } finally {
    enviandoFactura.delete(invoiceId);
  }
}

/** Envía lo que un reinicio o un corte del correo dejaron sin enviar, cuando le toca. */
export async function enviarFacturasPendientes(ahora = Date.now()): Promise<void> {
  for (const f of negocioAll<{ id: string }>('SELECT id FROM workspace_invoices WHERE envio_pendiente > 0 AND envio_intento_at <= ? ORDER BY issued_at', ahora)) await enviarFacturaProgramada(f.id);
}

const FORMA_DE_PAGO: Partial<Record<NonNullable<InvoiceRow['payment_method']>, string>> = {
  bank_transfer: 'Transferencia',
  stripe: 'Tarjeta',
  card: 'Tarjeta',
  cash: 'Efectivo',
};

/** « (transferencia)», para decir en un aviso cómo estaba cobrada. Vacío si no consta. */
export function formaDeCobro(inv: Pick<InvoiceRow, 'id' | 'payment_method'>): string {
  const forma = pagadaPorDomiciliacion(inv.id) ? DOMICILIACION : inv.payment_method && FORMA_DE_PAGO[inv.payment_method];
  return forma ? ` (${forma.toLowerCase()})` : '';
}

interface EnvioFactura {
  /** Lo pide una persona, que ve el resultado en pantalla. */
  manual?: boolean;
  /** Es la confirmación de su pago, con la factura adjunta. */
  pago?: boolean;
  /** Se va a repetir enseguida: un fallo todavía no se cuenta a nadie. */
  callado?: boolean;
}

/**
 * Envía la factura al cliente con el PDF adjunto. Best-effort y aislado: un fallo
 * del correo NUNCA debe tumbar la emisión, que ya es un hecho legal consumado; se
 * audita y se alerta para que el operador la reenvíe a mano.
 */
export async function sendInvoiceEmail(factura: InvoiceRow, opts: EnvioFactura = {}): Promise<{ ok: true } | { ok: false; error: string; definitivo?: boolean }> {
  // El correo es el aviso del cargo: si ha tardado en salir, el día se recalcula antes de escribirlo.
  if (!opts.pago) prepararCargo(factura.id, Date.now(), true);
  const inv = getInvoice(factura.id) ?? factura;
  const ws = getWorkspace(inv.workspace_id);
  // Suspendida por impago, sus buzones están cerrados: se escribe a la dirección que pueda leer.
  const destino = ((!opts.pago && ws && suspendidaPorImpago(ws.id) && (await direccionDeAviso(ws)).correo) || ws?.billing_email)?.trim();
  const numero = inv.number ?? inv.id;
  /**
   * Único camino de fallo. Antes los dos cortes de configuración salían ANTES del
   * try y no auditaban ni alertaban: como los llamantes automáticos descartan el
   * resultado (`void sendInvoiceEmail`), una cuenta sin email de facturación
   * dejaba la factura sin enviar y sin ninguna traza.
   */
  const claveAlerta = `invoice:${inv.id}:email_failed`;
  const fallo = (detalle: string, definitivo = false): { ok: false; error: string; definitivo?: boolean } => {
    if (opts.callado && !definitivo) return { ok: false, error: detalle };
    auditSystem('invoice_email_failed', `${numero} → ${destino ?? 'sin destinatario'}: ${detalle.slice(0, 200)}`);
    if (!opts.manual) {
      fireWorkspaceAlert({
        severity: 'warning',
        workspaceId: inv.workspace_id,
        type: 'invoice_email_failed',
        title: opts.pago ? `No se pudo confirmar al cliente el pago de la factura ${numero}` : `No se pudo enviar la factura ${numero}`,
        message: detalle.slice(0, 300),
        explanation: `${opts.pago ? 'El cobro está registrado' : 'La factura está emitida y es válida'}; solo ha fallado el envío. ${definitivo ? 'Corrígelo y reenvía' : 'El envío se repite durante un día. Si no se envía, reenvía'} la factura desde la ficha de la cuenta.`,
        dedupeKey: claveAlerta,
      });
    }
    return { ok: false, error: detalle, definitivo };
  };
  if (!mailReady()) return fallo('Falta configurar el correo saliente.', true);
  if (!destino) return fallo(`La cuenta «${ws?.name ?? inv.workspace_id}» no tiene email de facturación.`, true);
  const profile = getBillingProfile();
  const dinero = (cents: number) => enMoneda(cents, inv.currency);
  const importe = dinero(inv.total_cents);
  const vencimiento = inv.due_at ? fechaCorreo(inv.due_at) : profile.paymentTermsDays > 0 ? `${profile.paymentTermsDays} días desde la fecha de expedición` : '';
  // Una rectificativa, o una factura ya cobrada o saldada, no se paga: sin formas de pago ni botón.
  const pendiente = pendienteDeFactura(getInvoice(inv.id) ?? inv);
  const aPagar = pendiente > 0 && inv.invoice_type !== 'rectificativa';
  // Si se va a cobrar con la tarjeta guardada, no se le pide que pague.
  const prevision = aPagar ? cobroPrevisto(getInvoice(inv.id) ?? inv) : null;
  const cargo = prevision?.estado === 'previsto' ? prevision : null;
  const cobrarAt = cargo ? cargoDeCuota(inv.id)?.cobrar_at : undefined;
  // Tiene autorizado el cobro de sus facturas y esta no se puede cargar así (una subida sin avisar, por ejemplo): se dice (Legal).
  const sinCargo = aPagar && !cargo && esFacturaDelMes(inv) && !!tarjetaActiva(inv.workspace_id)?.cuota;
  const transferencia = aPagar && !cargo && !!profile.iban;
  const retirado = aPagar ? cobrosRetiradosDe(inv.id).at(-1) : undefined;
  // Un pago que el banco devolvió se pide por transferencia: con tarjeta podría reclamarse otra vez.
  const enlace = enlaceSinGuardar(inv);
  const tarjeta = aPagar && !cargo && !!enlace && stripeAdmiteCuenta(inv.workspace_id) && !(retirado && transferencia);
  // Sin un enlace abierto, la tarjeta se ofrece donde se crea: en su Área de clientes.
  const enArea = aPagar && !cargo && !tarjeta && !retirado && !!portalPublicUrl() && stripeDisponible(inv.workspace_id) ? `${portalPublicUrl()}/clientes/facturas` : '';
  const rectificativa = inv.invoice_type === 'rectificativa';
  const titulo = `${rectificativa ? 'Factura rectificativa' : 'Factura'} ${numero}`;
  // De una factura corregida se ha pagado otro importe: lo dice el PDF de cada una, no este resumen.
  const corregida = !!opts.pago && !!negocioGet("SELECT 1 FROM workspace_invoices WHERE rectifies_invoice_id = ? AND status IN ('issued', 'paid') LIMIT 1", inv.id);
  const forma = !opts.pago ? undefined : pagadaPorDomiciliacion(inv.id) ? DOMICILIACION : inv.payment_method ? FORMA_DE_PAGO[inv.payment_method] : undefined;
  // Paga una web que prepara el equipo: el correo le dice qué falta por su parte, como su Área de clientes.
  const pideDatos = opts.pago && portalPublicUrl() ? altaConDatos(inv) : null;
  const facturas = opts.pago && portalPublicUrl() ? `${portalPublicUrl()}/clientes/facturas` : '';
  const asunto = opts.pago ? `Pago recibido: factura ${numero}` : retirado ? `Pago devuelto de tu factura ${numero}` : titulo;
  try {
    // Sin el NIF ni la razón social en el cuerpo (van en el PDF adjunto); el titular de la cuenta, solo junto al IBAN.
    const r = await sendBrandMail({
      to: destino,
      kind: opts.pago ? 'invoice_paid' : 'invoice',
      workspaceId: inv.workspace_id,
      replyTo: profile.email || undefined,
      subject: `${asunto} · ${brandName()}`,
      label: opts.pago ? 'Pago' : 'Factura',
      preheader: retirado ? `La factura ${numero} vuelve a estar pendiente.` : opts.pago ? `Hemos recibido el pago de la factura ${numero}.` : rectificativa ? `Factura rectificativa ${numero}.` : `Factura ${numero} por ${importe}.`,
      heading: opts.pago ? 'Hemos recibido tu pago' : asunto,
      paragraphs: [
        saludoCorreo(ws?.contact_name || ws?.name),
        ...(retirado
          ? textoCobroRetirado(inv, retirado, dinero(pendiente), vencimiento, transferencia ? 'transferencia' : tarjeta ? 'tarjeta' : null)
          : [
              opts.pago ? `El pago de la factura ${numero} ya está registrado. Te la adjuntamos en PDF. Gracias por tu confianza.` : 'Te adjuntamos la factura en PDF.',
              opts.pago && guardadaAlPagar(inv.id) ? 'La tarjeta se ha guardado para los próximos cobros. Puedes eliminarla desde el Área de clientes.' : '',
              pideDatos ? SIGUIENTE_PASO[pideDatos] : '',
              sinCargo ? 'Esta factura no se cobrará automáticamente.' : '',
              cargo
                ? `El ${fechaCorreo(Math.max(cargo.at, Date.now()))} cargaremos ${dinero(pendiente)} en ${nombreTarjeta(cargo.tarjeta)}. No es necesaria ninguna gestión.`
                : enArea
                ? `Puedes pagarla con tarjeta desde tu Área de clientes${transferencia ? ' o por transferencia bancaria con los datos del resumen' : ''}.`
                : tarjeta && transferencia
                ? 'Puedes pagarla con tarjeta desde el enlace de pago o por transferencia bancaria con los datos del resumen.'
                : tarjeta
                  ? 'Puedes pagarla con tarjeta desde el enlace de pago.'
                  : transferencia
                    ? 'Puedes pagarla por transferencia bancaria con los datos del resumen.'
                    : '',
            ]),
      ],
      details: [
        { label: 'Factura nº', value: numero },
        ...(corregida ? [] : [{ label: 'Importe', value: importe }]),
        ...(opts.pago && inv.paid_at ? [{ label: 'Fecha del pago', value: fechaCorreo(inv.paid_at) }] : []),
        ...(forma ? [{ label: 'Forma de pago', value: forma }] : []),
        ...(aPagar && pendiente !== inv.total_cents ? [{ label: 'Pendiente de pago', value: dinero(pendiente) }] : []),
        ...(aPagar && !cargo && vencimiento ? [{ label: 'Vencimiento', value: vencimiento }] : []),
        ...(transferencia ? [{ label: 'IBAN', value: profile.iban }] : []),
        // El titular de la cuenta junto al IBAN: el banco del cliente lo comprueba.
        ...(transferencia && titularCuenta(profile) ? [{ label: 'Titular de la cuenta', value: titularCuenta(profile) }] : []),
        ...(transferencia && profile.bankName ? [{ label: 'Banco', value: profile.bankName }] : []),
        ...(transferencia ? [{ label: 'Concepto', value: conceptoTransferencia(numero) }] : []),
      ],
      action: tarjeta ? { label: 'Pagar con tarjeta', url: enlace! } : enArea ? { label: 'Pagar la factura', url: enArea } : pideDatos ? { label: 'Enviar los datos', url: `${portalPublicUrl()}/clientes` } : facturas ? { label: 'Ver mis facturas', url: facturas } : undefined,
      attachments: [{ filename: invoiceFilename(inv), contentType: 'application/pdf', content: await invoicePdf(inv) }],
      // Determinista: reenviar la misma factura no la duplica en Mailway durante 24 h.
      // Un reenvío manual necesita otra clave, o Mailway devolvería el envío anterior.
      idempotencyKey: opts.manual ? undefined : `invoice:${inv.id}:${opts.pago ? 'pago' : (inv.number ?? '')}`,
    });
    if (!r.ok) return fallo(r.error);
    if (cobrarAt) anotarAnuncio(inv.id, cobrarAt);
    markInvoiceEmailed(inv.id);
    resolveAlertsByDedupe(claveAlerta);
    auditSystem('invoice_emailed', `${numero} → ${destino}${opts.pago ? ' (confirmación del pago)' : ''}`);
    return { ok: true };
  } catch (err: any) {
    // En el envío manual el operador ya ve el error en pantalla; en el automático
    // no hay nadie mirando, así que `fallo` alerta para que no pase inadvertido.
    return fallo(err instanceof MailError ? err.message : err?.message || 'error desconocido');
  }
}

/**
 * El alta que el equipo no puede empezar sin los datos del cliente, si la factura es su
 * pago al aceptar. Se lee del presupuesto: la factura de un anticipo no nombra los servicios.
 */
function altaConDatos(inv: InvoiceRow): 'web' | 'tienda' | null {
  const q = negocioGet<{ content: string }>("SELECT v.content FROM quotes q JOIN quote_versions v ON v.quote_id = q.id AND v.version = q.version WHERE q.status = 'accepted' AND q.deposit_invoice_id = ? LIMIT 1", inv.id);
  const lineas = safeParse<{ lines?: { label: string; period: string; unitCents: number; provision?: unknown }[] }>(q?.content, {}).lines ?? [];
  // La tienda que se monta automáticamente pide lo que necesita en su propio correo.
  const altas = lineas.filter((l) => l.period === 'once' && l.unitCents > 0 && parseProvision(l.provision).kind !== 'tienda').map((l) => l.label);
  const hay = (nombres: readonly string[]) => altas.some((l) => nombres.some((n) => l.startsWith(n)));
  return hay(WEBS_CON_DATOS) ? 'web' : hay([ALTA_TIENDA]) ? 'tienda' : null;
}

/** Lo que falta por su parte, igual que en el resumen de su Área de clientes (Nubimio, `textos.ts`). */
const SIGUIENTE_PASO = {
  web: '**Siguiente paso:** envíanos el dominio, los textos, el logotipo y las fotografías de tu web. Si todavía falta algún elemento, envía el resto.',
  tienda: '**Siguiente paso:** envíanos el dominio, el nombre de la tienda, qué vendes y el correo de la persona que la va a gestionar.',
};

/**
 * Por qué se vuelve a pedir una factura que el cliente ya había pagado. El texto es
 * de Legal (23-12-2026): no se quitan las fechas ni la frase para quien no esté de
 * acuerdo. Las fechas solo faltan si ese impago no suspende nada.
 */
function textoCobroRetirado(inv: InvoiceRow, retirado: CobroRetiradoRow, importe: string, vencimiento: string, forma: 'transferencia' | 'tarjeta' | null): string[] {
  const conceptos = safeParse<InvoiceLine[]>(inv.lines, []).filter((l) => l.kind !== 'discount');
  const servicio = conceptos.length > 0 ? `, correspondiente a «${conceptos[0].label}»${conceptos.length > 1 ? ' y otros conceptos' : ''}` : '';
  const factura = `la factura ${inv.number ?? inv.id}, de ${importe}${servicio}`;
  const conTarjeta = retirado.motivo === 'reclamacion';
  const domiciliada = conTarjeta && pagadaPorDomiciliacion(inv.id);
  const plazos = plazosDeImpago(inv);
  return [
    `${domiciliada ? `Tu banco nos ha devuelto el cobro domiciliado de ${factura}` : conTarjeta ? `Tu banco nos ha retirado el pago con tarjeta de ${factura}` : `El banco nos ha retirado la transferencia con la que pagaste ${factura}`}. El servicio se ha prestado, así que la factura vuelve a estar pendiente.`,
    `Puedes pagarla ${forma === 'transferencia' ? 'por transferencia ' : forma === 'tarjeta' ? 'con tarjeta ' : ''}hasta el ${vencimiento}${forma === 'transferencia' ? ' con los datos del resumen' : forma === 'tarjeta' ? ' desde el enlace de pago' : ''}.`,
    `Si ${conTarjeta ? 'no reconoces el cobro o ' : ''}no estás de acuerdo con la factura, responde a este correo. Mientras lo revisamos, tu servicio seguirá activo.`,
    plazos
      ? `Si no recibimos el pago ni una respuesta, el ${fechaCorreo(plazos.suspension)} se detendrán tu web y el acceso a tu correo, y el ${fechaCorreo(plazos.fin)} terminará el contrato. Desde entonces tendrás 30 días para descargar tus datos.`
      : '',
  ];
}

function issuerSnapshot(profile: BillingProfile): IssuerSnapshot {
  return {
    tradeName: profile.tradeName,
    companyName: profile.companyName,
    taxId: profile.taxId,
    address: profile.address,
    email: profile.email,
    phone: profile.phone,
  };
}

/** Por qué se deja un periodo sin facturar (lista acordada con Finanzas). */
const MOTIVOS_SIN_FACTURAR = {
  mes_regalo: 'Mes de regalo',
  no_prestado: 'Servicio no prestado o suspendido',
  error: 'Error o duplicado',
  personal: 'Cuenta personal, sin precio pactado',
} as const;
/** Los que anota Skyway, no se eligen al eliminar un borrador. */
const MOTIVOS_DE_SKYWAY: Record<string, string> = { sin_facturacion: 'Cuenta marcada «Sin facturación»' };
const motivoSinFacturar = z.enum(Object.keys(MOTIVOS_SIN_FACTURAR) as [keyof typeof MOTIVOS_SIN_FACTURAR, ...(keyof typeof MOTIVOS_SIN_FACTURAR)[]]);

/** Base que se deja de facturar: la del borrador sin los cargos puntuales, que vuelven a quedar pendientes. */
function baseSinFacturar(inv: InvoiceRow): number {
  const sueltos = parseLines(inv.lines).filter((l) => l.chargeId);
  return inv.subtotal_cents - sueltos.reduce((suma, l) => suma + l.amountCents, 0);
}

/** Borrador que calcula el ciclo: el único que vuelve a aparecer al eliminarlo. */
function esBorradorDelCiclo(inv: InvoiceRow): boolean {
  return inv.status === 'draft' && inv.origin === 'cycle' && inv.invoice_type === 'normal';
}

function publicInvoice(inv: InvoiceRow, refs?: Map<string, InvoiceQuoteRef>, pendiente = pendienteDeFactura(inv)) {
  return {
    id: inv.id,
    workspace_id: inv.workspace_id,
    series_id: inv.series_id,
    number: inv.number,
    invoice_type: inv.invoice_type,
    rectifies_invoice_id: inv.rectifies_invoice_id,
    rectify_reason: inv.rectify_reason,
    rectify_cause: inv.rectify_cause,
    period_start: inv.period_start,
    period_end: inv.period_end,
    operation_date: inv.operation_date,
    status: inv.status,
    currency: inv.currency,
    subtotal_cents: inv.subtotal_cents,
    tax_cents: inv.tax_cents,
    tax_rate: inv.tax_rate,
    tax_breakdown: parseBreakdown(inv.tax_breakdown),
    vat_regime: inv.vat_regime,
    legal_mentions: inv.legal_mentions,
    irpf_rate: inv.irpf_rate,
    irpf_cents: inv.irpf_cents,
    total_cents: inv.total_cents,
    // Lo que queda por cobrar, con sus rectificativas (0 = nada).
    pending_cents: pendiente,
    lines: parseLines(inv.lines),
    plan_name: inv.plan_name,
    cycle_draft: esBorradorDelCiclo(inv),
    issuer_snapshot: safeParse<IssuerSnapshot | null>(inv.issuer_snapshot, null),
    client_name: inv.client_name,
    client_tax_id: inv.client_tax_id,
    client_address: inv.client_address,
    client_country: inv.client_country,
    payment_method: inv.payment_method,
    stripe_url: enlaceSinGuardar(inv),
    issued_at: inv.issued_at,
    // Vencimiento congelado al emitir: es el que imprime el PDF y el que usa la
    // morosidad; sin exponerlo el panel no podía mostrar cuándo vence.
    due_at: inv.due_at,
    paid_at: inv.paid_at,
    locked: inv.locked,
    // Último envío al cliente por correo que salió bien (null = sin enviar) y el
    // presupuesto del que nace, si nace de uno: el panel enlaza los dos.
    emailed_at: inv.emailed_at ?? null,
    quote: (refs ? refs.get(inv.id) : quoteRefOfInvoice(inv.id)) ?? null,
    notes: inv.notes,
    created_at: inv.created_at,
  };
}

/**
 * Cantidad consumida de un medidor en el ciclo. Los medidores de infraestructura
 * salen de service_metrics_hourly (ya capturado); el resto (IA/lógicos) de
 * usage_meter_hourly (ingesta por API).
 */
function meterQuantity(
  meter: string,
  workspaceId: string,
  fromHour: number,
  toHour: number,
  usage: { cpuCorePctHours: number; memByteHours: number },
): number {
  const round2 = (x: number) => Math.round(x * 100) / 100;
  switch (meter) {
    case 'cpu_core_hour':
      return round2(usage.cpuCorePctHours / 100);
    case 'mem_gb_hour':
      return round2(usage.memByteHours / 1e9);
    // Exceso de una cuenta `ampliable`: lo consumido por encima de la cuota,
    // hora a hora. En `cerrado` y en «sin tope» es siempre cero.
    case 'cpu_core_hour_overage':
      return round2(workspaceOverageRange(workspaceId, fromHour, toHour).cpuCoreHours);
    case 'mem_gb_hour_overage':
      return round2(workspaceOverageRange(workspaceId, fromHour, toHour).memGbHours);
    default:
      return round2(workspaceMeterUsage(workspaceId, meter, fromHour, toHour));
  }
}

/**
 * El plan CONTRATADO por la cuenta. A diferencia de `workspacePlan` (quota.ts),
 * que cae al plan por defecto como respaldo informativo de cuotas, aquí no hay
 * respaldo: una cuenta sin plan asignado no se factura ningún plan.
 */
function contractedPlan(ws: WorkspaceRow): PlanRow | undefined {
  return ws.plan_id ? getPlan(ws.plan_id) : undefined;
}

/** Tramo de plan de un ciclo, ya recortado a él y con su tarifa efectiva. */
interface PlanSegment {
  planId: string;
  name: string;
  priceCents: number;
  currency: string;
  interval: string;
  /** Inicio del tramo dentro del ciclo. */
  from: number;
  /** Fin del tramo dentro del ciclo. */
  to: number;
  /** Primera contratación de ESE plan: ancla del aniversario de la cuota anual. */
  since: number;
}

/**
 * El plan vigente cubriendo todo el ciclo, que es como se facturaba antes de los
 * tramos. Es el respaldo cuando no hay historial aprovechable.
 *
 * El ancla del aniversario sale del historial si el plan figura en él, y solo cae
 * a `plan_since` cuando no: mezclar ambos criterios entre ciclos de una misma
 * cuenta podría devengar dos veces la misma anualidad.
 */
function segmentoUnico(ws: WorkspaceRow, plan: PlanRow, cycle: { start: number; end: number }): PlanSegment {
  const desde = ws.plan_since ?? ws.created_at;
  return {
    planId: plan.id,
    name: plan.name,
    priceCents: plan.price_cents,
    currency: plan.currency,
    interval: plan.interval,
    from: Math.max(desde, cycle.start),
    to: cycle.end,
    since: planContractedSince(ws.id, plan.id) ?? desde,
  };
}

/**
 * Tramos de plan que solapan el ciclo, cada uno con la tarifa que le corresponde.
 * Es lo que permite que cambiar de plan a mitad de mes cobre cada tramo a su
 * precio en vez del mes entero al plan que quede vigente.
 *
 * La tarifa VIVA del catálogo manda mientras el plan exista (editar el precio de
 * un plan afecta a lo que aún no se ha facturado, como hasta ahora); la congelada
 * en el tramo es el respaldo para un plan ya borrado, para que el histórico se
 * pueda facturar igualmente. Sin historial (cuentas anteriores a la tabla que la
 * migración no pudo reconstruir) se cae al comportamiento previo: el plan vigente
 * durante todo el ciclo.
 */
function planSegments(ws: WorkspaceRow, cycle: { start: number; end: number }): PlanSegment[] {
  const tramos = listPlanPeriodsInRange(ws.id, cycle.start, cycle.end);
  if (tramos.length === 0) {
    const plan = contractedPlan(ws);
    return plan ? [segmentoUnico(ws, plan, cycle)] : [];
  }
  const segmentos: PlanSegment[] = [];
  for (const t of tramos) {
    if (!t.plan_id) continue; // tramo sin plan contratado: no se factura cuota
    const vivo = getPlan(t.plan_id);
    const priceCents = vivo?.price_cents ?? t.price_cents;
    if (priceCents == null) continue; // plan borrado y sin tarifa congelada: nada que cobrar
    segmentos.push({
      planId: t.plan_id,
      name: vivo?.name ?? t.plan_name ?? 'Plan',
      priceCents,
      currency: vivo?.currency ?? t.currency ?? 'EUR',
      interval: vivo?.interval ?? t.interval ?? 'monthly',
      from: Math.max(t.from_ms, cycle.start),
      to: Math.min(t.to_ms ?? cycle.end, cycle.end),
      // El aniversario se ancla en la PRIMERA contratación del plan, no en el
      // tramo: si no, irse y volver al mismo plan dentro del año cobraría una
      // segunda anualidad ya devengada.
      since: planContractedSince(ws.id, t.plan_id) ?? t.from_ms,
    });
  }
  return segmentos;
}

/**
 * ¿Toca cobrar en este ciclo el PLAN anual contratado en `sinceMs`? (Las cuotas
 * anuales de catálogo, que admiten pausas, van por `cuotaanual.ts`.)
 *
 * El ciclo de facturación es mensual, así que una cuota anual solo se devenga en
 * el ciclo que contiene su aniversario (o el del alta, la primera vez). Sin esto,
 * una cuota anual se cobraría íntegra los doce meses.
 */
function annualDueInCycle(sinceMs: number, cycle: { start: number; end: number }): boolean {
  if (sinceMs >= cycle.end) return false; // contratado después de este ciclo
  if (sinceMs >= cycle.start) return true; // alta dentro del ciclo: primera anualidad
  const since = new Date(sinceMs);
  for (const year of [new Date(cycle.start).getFullYear(), new Date(cycle.end).getFullYear()]) {
    const anniversary = new Date(year, since.getMonth(), since.getDate()).getTime();
    if (anniversary >= cycle.start && anniversary < cycle.end) return true;
  }
  return false;
}

export { cycleAnchor, lastCutoff };

/** Próximo corte de facturación (fin del periodo en curso). */
function nextCutoff(billingDay: number, now = new Date()): number {
  let cut = new Date(now.getFullYear(), now.getMonth(), billingDay);
  if (cut.getTime() <= now.getTime()) cut = new Date(now.getFullYear(), now.getMonth() + 1, billingDay);
  return cut.getTime();
}

/**
 * Corte inmediatamente POSTERIOR a un instante dado. Es lo que permite recorrer
 * los periodos pendientes de uno en uno cuando el ancla se ha quedado varios
 * meses atrás (servidor parado, cuenta suspendida, un ciclo bloqueado por un
 * error de negocio): facturar el hueco entero de una vez cobraría un solo mes por
 * todos los servidos, porque la cuota mensual se prorratea contra UN mes.
 */
export function cutoffAfter(from: number, billingDay: number): number {
  const d = new Date(from);
  let cut = new Date(d.getFullYear(), d.getMonth(), billingDay);
  if (cut.getTime() <= from) cut = new Date(d.getFullYear(), d.getMonth() + 1, billingDay);
  return cut.getTime();
}

/**
 * Periodos mensuales CERRADOS que quedan pendientes de facturar, del ancla al
 * último corte vencido. Normalmente es uno; son varios cuando se ha perdido algún
 * ciclo. El tope evita un bucle desbocado si un dato corrupto deja el ancla en una
 * fecha absurda (12 años de periodos es ya un caso a revisar a mano).
 */
export function pendingPeriods(ws: WorkspaceRow, now = new Date()): { start: number; end: number }[] {
  const cierre = lastCutoff(ws.billing_day, now);
  const periodos: { start: number; end: number }[] = [];
  let inicio = cycleAnchor(ws, now);
  for (let i = 0; i < 144 && inicio < cierre; i++) {
    const fin = Math.min(cutoffAfter(inicio, ws.billing_day), cierre);
    if (fin <= inicio) break;
    periodos.push({ start: inicio, end: fin });
    inicio = fin;
  }
  return periodos;
}

/** Periodo EN CURSO del workspace: desde lo último facturado hasta el próximo corte. */
function currentCycle(ws: WorkspaceRow, now = new Date()): { start: number; end: number } {
  return { start: cycleAnchor(ws, now), end: nextCutoff(ws.billing_day, now) };
}

/**
 * Días civiles servidos, en el mismo calendario local que usan los cortes del
 * ciclo. Un día entero vale uno, aunque el cambio de hora lo haga de 23 o 25 h.
 * La parte de un día es la fracción de su duración real, también en la hora
 * repetida de otoño. El factor conserva su tolerancia y redondeo previos.
 * No modifica la zona ni las fechas de los cortes o del ancla guardada.
 */
function diasCiviles(desde: number, hasta: number): number {
  if (hasta <= desde) return 0;
  const situar = (ms: number) => {
    const d = new Date(ms);
    const y = d.getFullYear(), m = d.getMonth(), dia = d.getDate();
    const inicio = new Date(y, m, dia).getTime();
    const siguiente = new Date(y, m, dia + 1).getTime();
    return { dia: Date.UTC(y, m, dia) / 86_400_000, fraccion: (ms - inicio) / (siguiente - inicio) };
  };
  const a = situar(desde), b = situar(hasta);
  return b.dia - a.dia + (b.fraccion - a.fraccion);
}

/**
 * Duración del periodo mensual COMPLETO que cierra en `end`, anclado al día de
 * facturación. Es el denominador del prorrateo: una cuota mensual cubre un mes
 * entero, así que hay que escalarla contra el mes, nunca contra un ciclo ya
 * recortado (si no, un alta a mitad de mes pagaría la cuota completa por medio mes).
 */
function nominalPeriodDays(end: number, billingDay: number): number {
  const e = new Date(end);
  const inicio = new Date(e.getFullYear(), e.getMonth() - 1, billingDay).getTime();
  return Math.max(1 / 86_400_000, diasCiviles(inicio, end));
}

/**
 * Fracción de MES realmente servida dentro del ciclo, para prorratear por días.
 * Devuelve 1 (sin prorrateo) cuando se cubre el mes entero, y 0 si no se sirvió nada.
 */
function prorationFactor(from: number, to: number, cycle: { start: number; end: number }, nominalDays: number, pausas: { desde: number; hasta: number }[] = []): number {
  const desde = Math.max(from, cycle.start);
  const hasta = Math.min(to, cycle.end);
  const dias = diasCiviles(desde, hasta);
  const enPausa = pausas.reduce((total, p) => total + diasCiviles(Math.max(p.desde, desde), Math.min(p.hasta, hasta)), 0);
  if (dias <= enPausa) return 0;
  const f = (dias - enPausa) / nominalDays;
  // Tolerancia SOLO hacia arriba y solo cerca de 1: un mes completo no debe
  // marcarse como «prorrateado» dentro de esa tolerancia (0,05 % del mes).
  // Ojo con capar a 1 sin más:
  // un periodo que abarca varios meses (ancla atrasada) daría factor 2,9 y se
  // cobraría un solo mes. Eso ya no puede ocurrir porque los periodos se facturan
  // de uno en uno (`pendingPeriods`), pero el factor tampoco se recorta aquí.
  return f > 0.9995 && f < 1 ? 1 : Math.round(f * 1e6) / 1e6;
}

/** Sufijo de la línea prorrateada, con los días servidos, para que el cliente lo entienda. */
function prorationLabel(factor: number, nominalDays: number): string {
  const total = Math.max(1, Math.round(nominalDays));
  const dias = Math.max(1, Math.round(nominalDays * factor));
  return ` · prorrateado ${dias}/${total} días`;
}

/**
 * Fecha de operación que le corresponde a una factura que se emite otro día que
 * su cobro, o null si no cambia. Un pago recibido antes de la factura es un
 * anticipo: el IVA nace ese día (art. 75.Dos LIVA) y la factura lo dice (art.
 * 6.1.i RD 1619/2012). Sin ella, un cobro de diciembre facturado en enero iría
 * al libro del año siguiente. Una fecha de operación anterior al cobro se respeta.
 */
function cobroAnterior(inv: InvoiceRow, issuedAt: number, extra: Record<string, unknown>): number | null {
  if (inv.invoice_type === 'rectificativa') return null;
  const cobro =
    (extra.paid_at as number | undefined) ??
    inv.paid_at ??
    negocioGet<{ paid_at: number }>('SELECT paid_at FROM quotes WHERE deposit_invoice_id = ? AND paid_at IS NOT NULL LIMIT 1', inv.id)?.paid_at;
  if (!cobro || diaMadrid(cobro) >= diaMadrid(issuedAt)) return null;
  const operacion = (extra.operation_date as number | null | undefined) ?? inv.operation_date;
  return operacion && operacion <= cobro ? null : cobro;
}

interface OpcionesEmision {
  requireFiscalData?: boolean;
  saldarAbonos?: boolean;
}

/**
 * Emite una factura de forma atómica: congela los datos fiscales del emisor y del
 * destinatario, asigna el número de la serie que corresponda (por ejercicio) y la
 * bloquea (inmutable). Idempotente sobre lo ya congelado/numerado; sirve para los
 * tres caminos de emisión (edición de estado, enlace de Stripe y webhook de pago).
 */
function emitir(inv: InvoiceRow, target: 'issued' | 'paid', extra: Record<string, unknown>, opts: OpcionesEmision): InvoiceRow {
  const profile = getBillingProfile();
  const ws = getWorkspace(inv.workspace_id);
  if (opts.requireFiscalData && !inv.issued_at) {
    const blocker = fiscalBlocker(inv, profile, ws);
    if (blocker) throw new BillingError(blocker);
  }
  return transaction(() => {
    const fields: Record<string, unknown> = { ...extra };
    const issuedAt = (extra.issued_at as number | undefined) ?? inv.issued_at ?? Date.now();
    // Congelar emisor y destinatario la primera vez que se emite.
    if (!inv.issued_at) {
      fields.issued_at = issuedAt;
      // El vencimiento se resuelve AQUÍ y se congela: es lo que se imprime en la
      // factura y lo que la morosidad usa para contar los días de impago.
      fields.due_at = issuedAt + profile.paymentTermsDays * 86_400_000;
      const cobro = cobroAnterior(inv, issuedAt, extra);
      if (cobro !== null) fields.operation_date = cobro;
      fields.issuer_snapshot = JSON.stringify(issuerSnapshot(profile));
      if (ws) {
        fields.client_name = ws.name;
        fields.client_tax_id = ws.billing_tax_id;
        fields.client_address = ws.billing_address;
        fields.client_country = ws.billing_country ?? DEFAULT_COUNTRY;
      }
    }
    // Asignar el número de serie si aún no lo tiene (una vez por factura).
    if (!inv.number) {
      const isRect = inv.invoice_type === 'rectificativa';
      const code = isRect ? 'REC' : (profile.invoicePrefix || 'FRA').trim() || 'FRA';
      const assigned = assignSeriesNumber({
        code,
        // El año fiscal es el de Madrid, no el del servidor: el mismo que en el libro registro.
        year: anioMadrid(issuedAt),
        prefix: code,
        kind: isRect ? 'rectificativa' : inv.invoice_type === 'simplificada' ? 'simplificada' : 'ordinaria',
      });
      fields.number = assigned.number;
      fields.series_id = assigned.seriesId;
    }
    fields.status = target;
    fields.locked = 1;
    if (target === 'paid' && !inv.paid_at) fields.paid_at = (extra.paid_at as number | undefined) ?? Date.now();
    updateInvoice(inv.id, fields);
    // Se ha cobrado justo la diferencia: sus rectificativas quedan saldadas el
    // mismo día. Si siguieran pendientes, constarían como dinero por devolver.
    if (target === 'paid' && opts.saldarAbonos) {
      const cobro = getInvoice(inv.id)!;
      for (const r of listRectificationsOf(inv.id)) {
        if (r.status === 'issued') updateInvoice(r.id, { status: 'paid', paid_at: cobro.paid_at, payment_method: cobro.payment_method });
      }
    }
    // Emitir es un hecho legal: el cliente queda facturado hasta `period_end`, así
    // que el ancla avanza aunque el periodo aún no hubiera cerrado (el operador ha
    // decidido conscientemente facturar por adelantado). Sin esto, emitir la
    // previsión del ciclo EN CURSO dejaba el ancla clavada en un periodo que el
    // tick ya consideraba facturado, y la cuenta no se volvía a facturar nunca.
    // Solo avanza si la factura CONTINÚA la línea temporal de facturación
    // (`period_start` = ancla): una factura a medida con un periodo arbitrario no
    // debe empujar el ancla ni saltarse periodos pendientes.
    if (ws && inv.period_start === ws.last_billed_period_end && inv.period_end > inv.period_start) {
      updateWorkspace(ws.id, { last_billed_period_end: inv.period_end });
    }
    return getInvoice(inv.id)!;
  });
}

/**
 * Emite o cobra una factura con todo lo que depende de ello: el presupuesto que
 * inicia sus servicios «al cobrar» y la cuenta que estaba suspendida por impago.
 * Se guarda de una vez: con la factura ya cobrada, nadie vuelve a pasar por aquí,
 * y un reinicio a mitad dejaría sin servicio a un cliente que ha pagado.
 */
function performEmission(inv: InvoiceRow, target: 'issued' | 'paid', extra: Record<string, unknown> = {}, opts: OpcionesEmision = {}): InvoiceRow {
  return transaction(() => {
    const emitida = emitir(inv, target, extra, opts);
    // Los tres caminos de cobro pasan por aquí.
    if (target === 'paid' && inv.status !== 'paid') {
      // Cobrada por otra vía, o con otra sesión: el enlace que siga abierto permitiría pagar dos veces.
      if (inv.stripe_session_id !== extra.stripe_session_id) cerrarSesionStripe(inv);
      facturaCobrada(emitida.id);
      reactivarTrasSaldar(inv.workspace_id);
    }
    if (inv.status === 'draft' && inv.rectifies_invoice_id) {
      // El enlace de la original cobraría el importe anterior a la corrección.
      const original = getInvoice(inv.rectifies_invoice_id);
      if (original?.status === 'issued') cerrarSesionStripe(original);
    }
    if (target === 'issued' && inv.status === 'draft') {
      prepararCargo(emitida.id);
      // Se cargará en la tarjeta guardada después del vencimiento habitual: la factura no puede pedir el pago antes.
      const cargo = cobroPrevisto(emitida);
      if (cargo?.estado === 'previsto' && cargo.at > (emitida.due_at ?? 0)) updateInvoice(emitida.id, { due_at: cargo.at });
      facturaEmitida(emitida.id);
      // Quien escucha puede haberla marcado como cobrada (el pago llegó antes que la factura).
      return getInvoice(emitida.id)!;
    }
    return emitida;
  });
}

/**
 * Levanta el corte por impago si la cuenta ya no debe nada. Un fallo aquí no
 * deshace el cobro: el ciclo de impago vuelve a mirar cada cuenta suspendida.
 */
function reactivarTrasSaldar(workspaceId: string): void {
  try {
    reactivateWorkspaceIfCurrent(workspaceId);
  } catch (err) {
    auditSystem('dunning_error', `${workspaceId}: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
  }
}

/**
 * Cierra en Stripe la sesión de pago de una factura que ya no se debe pagar con
 * ella. En segundo plano: el cobro o la anulación no dependen de que Stripe
 * responda. Si no se puede cerrar y el cliente paga, la conciliación avisa.
 */
function cerrarSesionStripe(inv: Pick<InvoiceRow, 'id' | 'number' | 'stripe_session_id'>): void {
  const secret = getStripeSecretKey();
  const sesion = inv.stripe_session_id;
  if (!secret || !sesion) return;
  const objetivo = { type: 'invoice', id: inv.id };
  trasGuardar(
    () =>
      void expireStripeCheckout(secret, sesion).then(
        (cerrada) => {
          if (cerrada) auditSystem('stripe_sesion_cerrada', `${inv.number ?? inv.id} · ${sesion}`, objetivo);
        },
        (err: unknown) => auditSystem('stripe_sesion_sin_cerrar', `${inv.number ?? inv.id} · ${sesion} · ${err instanceof Error ? err.message.slice(0, 200) : 'error'}`, objetivo),
      ),
  );
}

/** Datos del `checkout.session` de Stripe que necesita la conciliación del cobro. */
export interface StripeSessionRef {
  id: string;
  client_reference_id?: string | null;
  metadata?: { invoiceId?: string } | null;
  amount_total?: number | null;
  currency?: string | null;
}

export type StripePaymentOutcome =
  | { result: 'pagada'; invoice: InvoiceRow }
  | { result: 'ya_pagada'; invoice: InvoiceRow }
  | { result: 'cobro_duplicado'; invoice: InvoiceRow; detail: string }
  | { result: 'sin_factura' }
  | { result: 'anulada'; invoice: InvoiceRow }
  | { result: 'retirada'; invoice: InvoiceRow }
  | { result: 'modo_prueba'; invoice: InvoiceRow }
  | { result: 'importe_no_cuadra'; invoice: InvoiceRow; detail: string };

/**
 * Concilia un cobro de Stripe con su factura y la marca como pagada.
 * La usa `conciliarCobroStripe` (webhook y petición del enlace). Idempotente.
 *
 * La factura se busca PRIMERO por el identificador propio que viaja en la sesión
 * (`metadata.invoiceId` / `client_reference_id`, puestos en `stripe.ts`) y solo
 * después por `stripe_session_id`: si se regeneró el enlace de cobro, la columna
 * apunta a la última sesión y un pago hecho con un enlace anterior quedaría
 * huérfano. Antes de dar por cobrada la factura se comprueba que el importe y la
 * moneda coinciden, y una factura ANULADA nunca resucita: es un estado terminal
 * (el dinero está en Stripe y hay que devolverlo a mano).
 */
export function markInvoicePaidByStripeSession(session: StripeSessionRef): StripePaymentOutcome {
  const inv = facturaDeSesionStripe(session);
  if (!inv) return { result: 'sin_factura' };
  // Un pago de prueba no es dinero: no cobra la factura de un cliente ni activa sus servicios.
  if (!stripeAdmiteCuenta(inv.workspace_id)) return { result: 'modo_prueba', invoice: inv };
  // Stripe sigue dando por pagada la sesión de un cobro que el banco devolvió: un reenvío no paga la factura otra vez.
  if (sesionRetirada(session.id)) return { result: 'retirada', invoice: inv };
  if (inv.status === 'paid') {
    // Cortar por estado a secas escondía un cobro REAL: si la factura ya se saldó
    // por otra vía (transferencia marcada a mano) o con OTRA sesión de Stripe, este
    // segundo pago es dinero cobrado dos veces, no un reenvío del mismo evento.
    const mismoCobro = inv.stripe_session_id === session.id && inv.payment_method === 'stripe';
    if (mismoCobro) return { result: 'ya_pagada', invoice: inv };
    return {
      result: 'cobro_duplicado',
      invoice: inv,
      detail: `ya estaba cobrada${formaDeCobro(inv)}`,
    };
  }
  if (inv.status === 'void') return { result: 'anulada', invoice: inv };
  // Sin importe tampoco cuadra: Stripe lo envía siempre.
  const esperado = stripeAmount(pendienteDeFactura(inv) || (inv.status === 'draft' ? inv.total_cents : 0), inv.currency);
  const monedaOk = !session.currency || session.currency.toLowerCase() === inv.currency.toLowerCase();
  if (session.amount_total !== esperado || !monedaOk) {
    return {
      result: 'importe_no_cuadra',
      invoice: inv,
      detail: `se han cobrado ${importeStripe(session.amount_total, session.currency ?? inv.currency)} y quedaban ${importeStripe(esperado, inv.currency)} por pagar`,
    };
  }
  const paid = performEmission(inv, 'paid', { payment_method: 'stripe', stripe_session_id: session.id }, { saldarAbonos: true });
  return { result: 'pagada', invoice: paid };
}

/**
 * Concilia un cobro de Stripe que Stripe da por pagado y deja constancia de lo
 * que no se puede imputar: registro y aviso. Es la conciliación ÚNICA: la usan
 * el webhook (firma verificada) y `enlaceStripeFactura` cuando, al pedir el
 * enlace, Stripe responde (con nuestra clave) que la sesión guardada ya está
 * cobrada; así un webhook perdido o sin configurar no permite cobrar dos veces.
 * Idempotente: el mismo cobro por las dos vías se marca una sola vez. Se guarda
 * de una vez: a Stripe se le responde que está hecho y no lo vuelve a enviar.
 */
export function conciliarCobroStripe(session: StripeSessionRef): StripePaymentOutcome {
  return transaction(() => anotarCobroStripe(session));
}

function anotarCobroStripe(session: StripeSessionRef): StripePaymentOutcome {
  const sessionId = session.id;
  const outcome = markInvoicePaidByStripeSession(session);
  // Sirve para buscar el pago en el panel de Stripe: va al final, donde no estorba.
  const enStripe = `Pago en Stripe: ${sessionId}.`;
  // Un cobro que no se puede imputar a una factura NUNCA debe pasar en
  // silencio: el dinero ya está en Stripe y alguien tiene que actuar.
  switch (outcome.result) {
    case 'pagada':
      auditSystem('invoice_paid_stripe', `${outcome.invoice.number ?? outcome.invoice.id} · ${sessionId}`);
      // Comisión, neto e ingreso al banco: se piden a Stripe en segundo plano.
      apuntarCobroStripe(outcome.invoice.id, sessionId);
      break;
    case 'ya_pagada':
      // Reenvío del mismo evento: idempotente. Si el primero se quedó a mitad,
      // la comisión y el neto aún no estaban apuntados.
      apuntarCobroStripe(outcome.invoice.id, sessionId);
      break;
    case 'retirada':
      break; // ya está registrado: no hay dinero nuevo
    case 'anulada':
      auditSystem('invoice_paid_anulada', `${outcome.invoice.number ?? outcome.invoice.id} · ${sessionId}`);
      fireWorkspaceAlert({
        severity: 'critical',
        workspaceId: outcome.invoice.workspace_id,
        type: 'stripe_pago_factura_anulada',
        title: 'Cobro sobre una factura anulada',
        message: `Stripe ha cobrado la factura ${outcome.invoice.number ?? outcome.invoice.id}, que está anulada.`,
        explanation: `La factura no se ha marcado como pagada. Normalmente procede devolver el cobro o aplicarlo a la factura que la sustituye. ${enStripe}`,
        dedupeKey: `stripe:anulada:${sessionId}`,
      });
      break;
    case 'modo_prueba':
      auditSystem('invoice_paid_prueba', `${outcome.invoice.number ?? outcome.invoice.id} · ${sessionId}`);
      fireWorkspaceAlert({
        severity: 'warning',
        workspaceId: outcome.invoice.workspace_id,
        type: 'stripe_pago_de_prueba',
        title: 'Pago de prueba en una factura real',
        message: `La factura ${outcome.invoice.number ?? outcome.invoice.id} se ha pagado con Stripe en modo de prueba.`,
        explanation: `No se ha cobrado dinero y la factura sigue pendiente. Para hacer pruebas, añade la cuenta a «Cuentas de prueba» en Contabilidad → Ajustes. ${enStripe}`,
        dedupeKey: `stripe:prueba:${sessionId}`,
      });
      break;
    case 'importe_no_cuadra':
      auditSystem('invoice_paid_descuadre', `${outcome.invoice.number ?? outcome.invoice.id} · ${outcome.detail}`);
      fireWorkspaceAlert({
        severity: 'critical',
        workspaceId: outcome.invoice.workspace_id,
        type: 'stripe_importe_descuadrado',
        title: 'Cobro de Stripe con importe distinto al facturado',
        message: `Factura ${outcome.invoice.number ?? outcome.invoice.id}: ${outcome.detail}.`,
        explanation: `La factura no se ha marcado como pagada. Comprueba el cobro en Stripe antes de marcarla como cobrada manualmente. ${enStripe}`,
        dedupeKey: `stripe:descuadre:${sessionId}`,
      });
      break;
    case 'cobro_duplicado': {
      // La factura ya estaba saldada por otra vía o con otra sesión: este
      // cobro es dinero de más que hay que devolver, no un reenvío.
      // Pagada por transferencia, la sesión que guarda la factura es solo un enlace: no hubo un pago anterior en Stripe.
      const anterior = outcome.invoice.payment_method === 'stripe' && outcome.invoice.stripe_session_id ? ` Pago anterior: ${outcome.invoice.stripe_session_id}.` : '';
      auditSystem('invoice_paid_duplicado', `${outcome.invoice.number ?? outcome.invoice.id} · ${sessionId} · ${outcome.detail}.${anterior}`);
      fireWorkspaceAlert({
        severity: 'critical',
        workspaceId: outcome.invoice.workspace_id,
        type: 'stripe_cobro_duplicado',
        title: 'Posible cobro duplicado en Stripe',
        message: `La factura ${outcome.invoice.number ?? outcome.invoice.id}, que ${outcome.detail}, se ha cobrado otra vez con Stripe.`,
        explanation: `La factura no se ha vuelto a marcar como pagada. Comprueba en Stripe si procede devolver este cobro. ${enStripe}${anterior}`,
        dedupeKey: `stripe:duplicado:${sessionId}`,
      });
      break;
    }
    case 'sin_factura':
      auditSystem('invoice_paid_huerfano', sessionId);
      fireAlert({
        severity: 'critical',
        type: 'stripe_pago_huerfano',
        title: 'Cobro de Stripe sin factura asociada',
        message: 'Stripe ha cobrado un pago que no corresponde a ninguna factura de Skyway.',
        explanation: `Puede corresponder a una factura eliminada o ser ajeno a Skyway. Revísalo en el panel de Stripe. ${enStripe}`,
        dedupeKey: `stripe:huerfano:${sessionId}`,
      });
      break;
  }
  // Si el cliente guardó su tarjeta al pagar, se lee en segundo plano.
  if (outcome.result === 'pagada' || outcome.result === 'ya_pagada') sesionCompletada(sessionId);
  if (outcome.result === 'importe_no_cuadra') {
    // Hay dinero cobrado que no se ha imputado: no se ofrece otro pago con
    // tarjeta hasta que la administración lo resuelva.
    marcarCobroEnCurso(outcome.invoice.id, sessionId);
  } else if (outcome.result !== 'sin_factura') {
    limpiarCobroEnCurso(outcome.invoice.id);
  }
  return outcome;
}

/** Factura a la que pertenece una sesión de Stripe: por su id propio y, si no, por la sesión guardada. */
function facturaDeSesionStripe(session: Pick<StripeSessionRef, 'id' | 'client_reference_id' | 'metadata'>): InvoiceRow | undefined {
  const byRef = session.metadata?.invoiceId ?? session.client_reference_id ?? null;
  return (byRef ? getInvoice(byRef) : undefined) ?? getInvoiceByStripeSession(session.id);
}

/** Apunta que la sesión está cobrándose (o cobrada sin conciliar): el Área de clientes deja de ofrecer la tarjeta. */
function marcarCobroEnCurso(invoiceId: string, sessionId: string): void {
  updateInvoice(invoiceId, { stripe_pending_session: sessionId });
}

/** Quita la marca de cobro en curso; con `sessionId`, solo si es la de esa sesión. */
function limpiarCobroEnCurso(invoiceId: string, sessionId?: string): void {
  const inv = getInvoice(invoiceId);
  if (!inv?.stripe_pending_session) return;
  if (sessionId && inv.stripe_pending_session !== sessionId) return;
  updateInvoice(invoiceId, { stripe_pending_session: null });
}

/**
 * Webhook `checkout.session.completed` sin cobro todavía (método diferido): la
 * factura emitida queda con el cobro en curso hasta que llegue el resultado.
 */
export function cobroStripeEnCurso(session: Pick<StripeSessionRef, 'id' | 'client_reference_id' | 'metadata'>): void {
  const inv = facturaDeSesionStripe(session);
  if (inv && inv.status === 'issued') marcarCobroEnCurso(inv.id, session.id);
}

/** Webhook `checkout.session.async_payment_failed`: el cobro diferido no se ha hecho y se puede volver a pagar. */
export function cobroStripeFallido(session: Pick<StripeSessionRef, 'id' | 'client_reference_id' | 'metadata'>): void {
  const inv = facturaDeSesionStripe(session);
  if (inv) limpiarCobroEnCurso(inv.id, session.id);
}

/**
 * Emite (numera y bloquea) un borrador. La usa la facturación automática cuando el
 * operador activa la auto-emisión; idempotente (si ya está emitida, la devuelve).
 * Devuelve null si la factura no existe. Lanza `BillingError` si falta un dato
 * fiscal obligatorio (la auto-emisión lo audita y deja el borrador intacto).
 */
export function issueInvoice(invoiceId: string): InvoiceRow | null {
  const inv = getInvoice(invoiceId);
  if (!inv) return null;
  if (inv.status !== 'draft') return inv;
  return performEmission(inv, 'issued', {}, { requireFiscalData: true });
}

/**
 * ¿Vale esta fecha de cobro? Un cobro no puede ser futuro ni anterior al
 * documento que cobra (`desde`: la emisión de la factura o la aceptación del
 * presupuesto). Se deja un día de margen a cada lado: la fecha llega como un
 * instante del día elegido y el servidor no sabe en qué huso lo eligió quien
 * la escribe. Devuelve el mensaje de error o `null`.
 */
export function paidAtError(paidAt: number, desde: number | null): string | null {
  const DIA = 24 * 60 * 60 * 1000;
  if (paidAt > Date.now() + DIA) return 'La fecha de cobro no puede ser futura.';
  if (desde && paidAt < desde - DIA) return 'La fecha de cobro no puede ser anterior a la del documento.';
  return null;
}

/**
 * Cuánto se da por cobrado al registrar un cobro a mano. Una factura rectificada
 * admite dos importes: lo que se le pide al cliente, que salda la factura y sus
 * rectificativas a la vez, y el total de la factura, si lo pagó antes de
 * corregirla. Con el total, la rectificativa sigue su curso: el abono queda por
 * devolver y el aumento, por cobrar. `null`: el importe indicado no es ninguno.
 */
function cobroManual(inv: InvoiceRow, paidAt?: number, paidCents?: number): { cents: number; saldarAbonos: boolean } | null {
  const pendiente = pendienteDeFactura(inv);
  const rects = inv.status === 'issued' && inv.invoice_type !== 'rectificativa' ? listRectificationsOf(inv.id).filter((r) => r.status === 'issued' || r.status === 'paid') : [];
  if (rects.length === 0) return paidCents === undefined || paidCents === inv.total_cents ? { cents: inv.total_cents, saldarAbonos: false } : null;
  const corregida = Math.min(...rects.map((r) => r.issued_at ?? Infinity));
  const antes = paidAt !== undefined && diaMadrid(paidAt) < diaMadrid(corregida);
  const cents = paidCents ?? (antes || pendiente === 0 ? inv.total_cents : pendiente);
  if (cents === pendiente) return { cents, saldarAbonos: true };
  return cents === inv.total_cents ? { cents, saldarAbonos: false } : null;
}

/**
 * Presupuestos y solicitudes: registra el cobro de una factura YA EMITIDA (por
 * transferencia u otra vía), como el «Marcar como pagada» del panel. Un borrador
 * no se toca (cobrarlo lo emitiría, y emitir es una decisión aparte); una
 * pagada o anulada se devuelve tal cual. Idempotente.
 *
 * `saldarAbonos`: quien llama ha comprobado que lo cobrado es la diferencia con
 * sus rectificativas, que quedan saldadas a la vez. Sin él, decide `cobroManual`.
 */
export function markIssuedInvoicePaid(
  invoiceId: string,
  paymentMethod: InvoiceRow['payment_method'] = 'bank_transfer',
  paidAt?: number,
  opts: { saldarAbonos?: boolean } = {},
): InvoiceRow | null {
  const inv = getInvoice(invoiceId);
  if (!inv) return null;
  if (inv.status !== 'issued') return inv;
  const saldarAbonos = opts.saldarAbonos ?? cobroManual(inv, paidAt)?.saldarAbonos ?? false;
  const paid = performEmission(inv, 'paid', { payment_method: paymentMethod, ...(paidAt ? { paid_at: paidAt } : {}) }, { saldarAbonos });
  return paid;
}

/**
 * Ensambla el borrador de factura del ciclo actual del workspace: plan +
 * suscripciones activas (recurrentes, por uso medido y por tramos) + cargos
 * puntuales pendientes. Queda en DRAFT (no emite). Lo usan la ruta manual
 * «Generar ciclo» y la facturación automática del scheduler.
 */
export function generateCycleDraft(ws: WorkspaceRow, cycle = currentCycle(ws)): InvoiceRow | null {
  const plan = contractedPlan(ws);
  const profile = getBillingProfile();
  const fromHour = Math.floor(cycle.start / HOUR_MS);
  const toHour = Math.floor(cycle.end / HOUR_MS);
  const usage = workspaceUsageRange(ws.id, fromHour, toHour);
  const currency = plan?.currency ?? profile.currency;
  // Una factura tiene UNA moneda: no se pueden sumar céntimos de divisas
  // distintas. Se recogen las divergencias para abortar con un error accionable
  // en vez de emitir un importe sin sentido.
  const otherCurrencies = new Set<string>();
  const checkCurrency = (c: string | null | undefined, concepto: string): boolean => {
    if (c && c.toUpperCase() !== currency.toUpperCase()) {
      otherCurrencies.add(`${concepto} (${c.toUpperCase()})`);
      return false;
    }
    return true;
  };

  const discountPct = ws.discount_pct ?? plan?.discount_pct ?? 0;
  const rawLines: LineDraft[] = [];
  // Denominador del prorrateo: el mes completo que cierra este ciclo.
  const nominalDays = nominalPeriodDays(cycle.end, ws.billing_day);
  // El plan se factura por TRAMOS: cada intervalo del ciclo con su plan y su
  // precio. Cambiar de plan a mitad de mes cobra los días de cada uno, no el mes
  // entero al que quede vigente.
  let segmentos = planSegments(ws, cycle);
  // Una factura tiene UNA moneda. Si algún tramo está en otra (cambio de plan a
  // uno en otra divisa), partir el ciclo mezclaría divisas: se cae al
  // comportamiento anterior —el plan vigente durante todo el ciclo— y se avisa,
  // porque abortar dejaría el ancla clavada y la cuenta sin facturar para siempre.
  if (segmentos.some((s) => s.currency.toUpperCase() !== currency.toUpperCase())) {
    const divisas = [...new Set(segmentos.map((s) => s.currency.toUpperCase()))].join(', ');
    segmentos = plan ? [segmentoUnico(ws, plan, cycle)] : [];
    fireWorkspaceAlert({
      severity: 'warning',
      workspaceId: ws.id,
      type: 'billing_plan_currency_mixed',
      title: `Cambio de divisa en el plan — ${ws.name}`,
      message: `El ciclo tiene tramos de plan en varias divisas (${divisas}); se ha facturado el mes completo al plan vigente (${currency}).`,
      explanation: 'Revisa la factura: si el tramo anterior debía cobrarse en su divisa, emítelo como factura aparte y rectifica esta.',
      dedupeKey: `ws:${ws.id}:divisa_plan:${cycle.start}`,
    });
  }
  // Una anualidad se devenga UNA vez por ciclo aunque el plan aparezca en varios
  // tramos (alta, baja y alta del mismo plan dentro del mes).
  const anualidadesCobradas = new Set<string>();
  // Planes que han llegado a producir línea: es lo que se resume en `plan_name`.
  // Un tramo descartado (de minutos, o una anualidad ya devengada) no debe figurar
  // en el encabezado de una factura que no lo cobra.
  const planesFacturados: string[] = [];
  for (const seg of segmentos) {
    // Una cuota anual se devenga una vez al año, en el tramo que contiene su
    // aniversario, y se cobra entera (la anualidad cubre los doce meses
    // siguientes). La mensual se prorratea por los días servidos en el tramo.
    const anual = seg.interval === 'yearly';
    let factor: number;
    if (anual) {
      if (anualidadesCobradas.has(seg.planId)) continue;
      if (!annualDueInCycle(seg.since, { start: seg.from, end: seg.to })) continue;
      anualidadesCobradas.add(seg.planId);
      factor = 1;
    } else {
      factor = prorationFactor(seg.from, seg.to, cycle, nominalDays);
    }
    if (factor <= 0) continue;
    const importe = Math.round(seg.priceCents * factor);
    // Un tramo de minutos redondea a cero: no ensucia la factura con una línea de
    // 0,00 € (un plan gratuito sí la conserva, porque ahí el cero es el precio).
    if (importe === 0 && seg.priceCents > 0) continue;
    if (!planesFacturados.includes(seg.name)) planesFacturados.push(seg.name);
    rawLines.push({
      label: `Plan ${seg.name} (${anual ? 'anual' : 'mensual'})${factor < 1 ? prorationLabel(factor, nominalDays) : ''}`.slice(0, 120),
      kind: 'plan',
      qty: 1,
      unitCents: importe,
      taxRate: profile.vatRate,
      irpfRate: 0, // la cuota de un plan no está sujeta a retención
      ...(anual ? { annualPlan: true } : { monthlyFee: { key: `plan:${seg.planId}`, cents: seg.priceCents - cuota(seg.priceCents, Math.min(100, discountPct)) } }),
      discountable: true,
    });
  }
  // Un medidor se factura UNA sola vez por ciclo: dos suscripciones a productos
  // que comparten medidor (o dos suscripciones al mismo producto) cobrarían el
  // mismo consumo dos veces. Tarifa la suscripción más antigua, que es también la
  // que usa el guardarraíl de presupuesto del gateway (`meterUnitPrice`).
  const meteredDone = new Set<string>();
  const preciosAnuales: { subId: string; unitCents: number }[] = [];
  // Incluye las bajas y pausas ocurridas DENTRO del ciclo: el servicio se prestó
  // hasta ese momento y se cobra prorrateado.
  for (const sub of listBillableSubscriptions(ws.id, cycle.start)) {
    const product = getProduct(sub.product_id);
    if (!product) continue;
    // Fin del servicio: el cambio de estado si dejó de estar activa, o el cierre
    // del ciclo. `status_changed_at` cae de nuevo en `cancelled_at` para las
    // suscripciones anteriores a esa columna.
    const hasta = sub.status === 'active' ? cycle.end : sub.status_changed_at ?? sub.cancelled_at ?? cycle.end;
    // Las pausas ya terminadas (p. ej. un corte por impago hasta el pago) se restan: se
    // cobran los días servidos antes y después, y ninguno de los que estuvo en pausa.
    const pausas = pausasDeCuota(sub.id);
    const negotiated = sub.unit_cents != null; // precio pactado por cliente: no se le suma el descuento
    const unitPrice = sub.unit_cents ?? product.price_cents;
    const rate = product.tax_exempt ? 0 : product.tax_rate;
    const irpf = product.irpf_rate || 0;
    // La moneda efectiva es la del precio que se aplica: la congelada en la
    // suscripción si hay precio pactado, la del producto si sigue la tarifa.
    if (!checkCurrency(negotiated ? sub.currency : product.currency, product.name)) continue;
    if ((product.billing_model === 'metered' || product.billing_model === 'tiered') && product.meter) {
      if (meteredDone.has(product.meter)) continue;
      meteredDone.add(product.meter);
      const raw = meterQuantity(product.meter, ws.id, fromHour, toHour, usage) * sub.qty;
      if (raw <= 0) continue;
      // Cantidad en unidades de precio (p. ej. 1M tokens): el precio es por unidad.
      const units = Math.round((product.unit_size > 1 ? raw / product.unit_size : raw) * 1e6) / 1e6;
      if (product.billing_model === 'tiered') {
        const amount = priceTiers(listTiers(product.id), units, product.tier_mode ?? 'graduated');
        // Los tramos no admiten override unit_cents: el precio es de tarifa → descontable.
        rawLines.push({ label: `${product.name} · ${units} ${product.unit || 'ud'}`, kind: 'subscription', qty: 1, unitCents: amount, taxRate: rate, irpfRate: irpf, discountable: true });
      } else {
        rawLines.push({ label: `${product.name} (${product.unit || 'uso'})`, kind: 'usage', qty: units, unitCents: unitPrice, taxRate: rate, irpfRate: irpf, discountable: !negotiated });
      }
    } else {
      // Cuota fija: anual una vez al año (entera), mensual prorrateada por los días
      // servidos entre el alta (o el inicio del ciclo) y la baja (o su cierre).
      const anual = sub.interval === 'yearly';
      const vence = anual ? anualidadDelCiclo(sub, product.name, cycle) : null;
      const factor = anual ? (vence !== null ? 1 : 0) : prorationFactor(sub.started_at, hasta, cycle, nominalDays, pausas);
      if (factor <= 0) continue;
      // Una subida que no se avisó a tiempo no se cobra este año (`cuotavigente.ts`).
      const mes = roundCents(sub.qty * unitPrice);
      const renovacion = vence !== null ? precioDeRenovacion(sub, precioDeHoy(sub, product.price_cents, discountPct), vence) : null;
      const retenido = !!renovacion?.retenido;
      const precio = retenido ? renovacion.unitCents : unitPrice;
      const conDescuento = !negotiated && !retenido;
      if (renovacion) {
        preciosAnuales.push({ subId: sub.id, unitCents: renovacion.unitCents });
        if (retenido) avisarSubidaRetenida(ws.id, product.name);
      }
      rawLines.push({
        label: `${product.name} (${anual ? 'anual' : 'mensual'})${factor < 1 ? prorationLabel(factor, nominalDays) : ''}`.slice(0, 120),
        kind: 'subscription',
        qty: sub.qty,
        unitCents: Math.round(precio * factor),
        taxRate: rate,
        irpfRate: irpf,
        ...(vence !== null ? { annualFee: { subscriptionId: sub.id, dueAt: vence, ...(parseProvision(product.provision).kind === 'domain' ? { domain: true } : {}) } } : {}),
        ...(anual ? {} : { monthlyFee: { key: `sub:${sub.id}`, cents: mes - (negotiated ? 0 : cuota(mes, Math.min(100, discountPct))) } }),
        discountable: conDescuento,
      });
    }
  }
  // IA cobrada por modelo (`cost_plus`): una línea por modelo y moneda con la
  // venta ya medida en `ai_usage_hourly`. Se redondea a céntimos UNA vez por
  // línea (la medición guarda micro-céntimos). Lo cobrado por catálogo va por
  // los medidores de arriba y nunca aparece aquí: cada petición tiene una sola vía.
  // Sin descuento comercial: el precio ya es coste + margen y un descuento podría
  // dejarlo por debajo del coste del proveedor.
  for (const r of aiCostPlusLines(ws.id, fromHour, toHour)) {
    if (!checkCurrency(r.currency, `IA ${r.model}`)) continue;
    const importe = Math.round(r.sale_micros / 1e6);
    if (importe <= 0) continue;
    rawLines.push({
      label: `IA · ${r.model} (${r.requests} ${r.requests === 1 ? 'petición' : 'peticiones'})`.slice(0, 120),
      kind: 'usage',
      qty: 1,
      unitCents: importe,
      taxRate: profile.vatRate,
      irpfRate: 0,
      discountable: false,
    });
  }
  const charges = listPendingCharges(ws.id, 'pending');
  for (const c of charges) {
    rawLines.push({ label: c.label, kind: c.kind === 'product' ? 'product' : 'custom', qty: c.qty, unitCents: c.unit_cents, taxRate: c.tax_rate, irpfRate: c.irpf_rate || 0, chargeId: c.id, discountable: c.precio_final !== 1, ...(c.aceptado || c.unit_cents <= 0 ? {} : { noAceptada: true }) });
  }
  if (otherCurrencies.size > 0) {
    throw new BillingError(
      `No se puede facturar: hay conceptos en una moneda distinta de la de la cuenta (${currency}): ${[...otherCurrencies].join(', ')}. Unifica la moneda del catálogo y del plan.`,
    );
  }

  // Descuento comercial de la cuenta (override) o, si no lo tiene, del plan
  // VIGENTE. Es deliberado que no se trocee por tramos: el descuento es una
  // condición del acuerdo con el cliente, no una propiedad de la tarifa, y se
  // aplica a toda la factura (consumo y cargos incluidos), no solo a la cuota.
  applyAccountDiscount(rawLines, discountPct, profile.defaultIrpfRate);

  // Saldo de invitaciones: sobre las cuotas y las renovaciones, nunca el dominio ni el consumo. Entre
  // leerlo y guardar la factura no hay ninguna espera, y un borrador ya lo gasta: dos no usan lo mismo.
  const cuotas = rawLines
    .filter((l) => (l.kind === 'subscription' || l.kind === 'plan') && !l.annualFee?.domain && l.unitCents > 0)
    .map((l) => {
      const bruto = roundCents(l.qty * l.unitCents);
      const neto = l.discountable && discountPct > 0 ? bruto - cuota(bruto, Math.min(100, discountPct)) : bruto;
      return { cents: neto, taxRate: l.taxRate ?? 0, irpfRate: l.irpfRate ?? profile.defaultIrpfRate };
    });
  const total = rawLines.reduce((s, l) => s + roundCents(l.qty * l.unitCents), 0);
  rawLines.push(...lineasDeSaldo(saldos(ws.id), huecoParaSaldo(cuotas, total)));

  // Nada que facturar este ciclo (sin plan, sin suscripciones con consumo, sin
  // cargos): no se crea un borrador vacío que se acumularía mes a mes.
  if (rawLines.length === 0) return null;

  const totals = computeTotals(rawLines, { defaultTaxRate: profile.vatRate, irpfRate: profile.defaultIrpfRate, regime: 'general' });
  // Factura, precios anuales y marcado de cargos, atómicos: no pueden divergir ante un fallo.
  return transaction(() => {
    const inv = createInvoice({
      workspace_id: ws.id,
      period_start: cycle.start,
      period_end: cycle.end,
      status: 'draft',
      currency,
      subtotal_cents: totals.subtotal,
      tax_cents: totals.tax,
      tax_rate: profile.vatRate,
      tax_breakdown: JSON.stringify(totals.taxBreakdown),
      vat_regime: 'general',
      legal_mentions: legalMention('general'),
      irpf_rate: totals.irpfRate,
      irpf_cents: totals.irpf,
      total_cents: totals.total,
      lines: JSON.stringify(totals.lines),
      // Con varios tramos, el nombre refleja el recorrido del ciclo («Pro → Básico»).
      // Sin líneas de plan (una anualidad ya devengada) queda el plan vigente como
      // contexto informativo, que es lo que había antes de los tramos.
      plan_name: planesFacturados.length > 0 ? planesFacturados.join(' → ').slice(0, 120) : plan?.name ?? null,
      origin: 'cycle',
    });
    for (const p of preciosAnuales) anotarPrecioFacturado(p.subId, p.unitCents);
    if (charges.length > 0) markChargesInvoiced(charges.map((c) => c.id), inv.id);
    // El ancla solo avanza con periodos CERRADOS. Una previsión del periodo en
    // curso no debe consumir el ciclo: si lo hiciera, el consumo desde la
    // previsión hasta el cierre no se facturaría nunca.
    if (cycle.end <= Date.now() && cycle.end > (ws.last_billed_period_end ?? 0)) {
      updateWorkspace(ws.id, { last_billed_period_end: cycle.end });
    }
    return inv;
  });
}

/** Aviso interno: la subida existe en el catálogo, pero el cliente no la conocía a tiempo. */
export function avisarSubidaRetenida(workspaceId: string, producto: string): void {
  fireWorkspaceAlert({
    severity: 'warning',
    workspaceId,
    type: 'negocio',
    title: 'Una subida de precio no se ha aplicado',
    message: `La renovación de «${producto}» se factura al precio anterior.`,
    explanation: 'El cliente no recibió el aviso de la subida con 30 días de antelación. El precio nuevo se aplicará en la próxima renovación, con su aviso.',
    dedupeKey: `ws:${workspaceId}:subida_retenida`,
    quiet: true,
  });
}

/** Facturas cuyo enlace de Stripe se está creando ahora mismo (guarda contra el doble clic). */
const stripeLinkEnCurso = new Set<string>();

/** Por qué no se ha podido dar un enlace de pago (cada llamante lo traduce a su respuesta). */
export type MotivoEnlaceStripe =
  | 'pagada'
  | 'anulada'
  | 'sin_importe'
  | 'sin_stripe'
  | 'modo_prueba'
  | 'en_curso'
  | 'borrador'
  | 'cobro_en_curso'
  | 'emision'
  | 'cambio_estado'
  | 'stripe';

export type ResultadoEnlaceStripe =
  | { ok: true; url: string; invoice: InvoiceRow; reused: boolean }
  | { ok: false; motivo: MotivoEnlaceStripe; error: string };

/** Respuesta de la ruta de administración para cada motivo (la que tenía antes de compartir la lógica). */
const ESTADO_ADMIN_ENLACE: Record<MotivoEnlaceStripe, number> = {
  pagada: 400,
  anulada: 400,
  sin_importe: 400,
  sin_stripe: 400,
  modo_prueba: 409,
  en_curso: 409,
  borrador: 409,
  cobro_en_curso: 409,
  emision: 409,
  cambio_estado: 409,
  stripe: 502,
};

function esLocal(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/**
 * URL de éxito y de cancelación de Stripe a partir de la `vuelta` que manda la
 * web. Solo se admite el origen de la URL pública del Área de clientes
 * (Ajustes): cualquier otro sería una redirección abierta firmada por el
 * cobro. Exige https salvo en local. Sin `vuelta`, la página por defecto.
 * Devuelve null si la vuelta no es válida o no hay ninguna posible (también si
 * la URL pública guardada no se puede leer).
 */
export function urlsDeVuelta(vuelta: string | undefined, porDefecto: string | null): { successUrl: string; cancelUrl: string } | null {
  const base = portalPublicUrl();
  if (!base) return null;
  let permitido: URL;
  let destino: URL;
  try {
    permitido = new URL(base);
    destino = new URL(vuelta || porDefecto || base);
  } catch {
    return null;
  }
  if (destino.origin !== permitido.origin || destino.username || destino.password) return null;
  if (destino.protocol !== 'https:' && !(destino.protocol === 'http:' && esLocal(destino.hostname))) return null;
  destino.hash = '';
  const exito = new URL(destino.href);
  exito.searchParams.set('pago', 'ok');
  const cancelar = new URL(destino.href);
  cancelar.searchParams.set('pago', 'cancelado');
  return { successUrl: exito.href, cancelUrl: cancelar.href };
}

/** Página de facturas del Área de clientes: la vuelta por defecto del pago de una factura. */
export function vueltaFacturasAreaClientes(): string | null {
  const base = portalPublicUrl();
  return base ? `${base}/clientes/facturas` : null;
}

/** ¿Ofrece Stripe la transferencia bancaria (ajuste activo y clave puesta)? */
export function transferenciaStripeDisponible(): boolean {
  return stripeDisponible() && getStripeBankTransfer().enabled;
}

/** El cliente de Stripe de la cuenta: lo crea o lo reutiliza, y guarda su id. */
export async function clienteDeStripe(secret: string, ws: { id: string; name: string; billing_email: string | null; stripe_customer_id?: string | null }): Promise<string> {
  const cliente = await ensureStripeCustomer(secret, {
    existingId: ws.stripe_customer_id ?? null,
    name: ws.name,
    email: ws.billing_email,
    workspaceId: ws.id,
  });
  if (cliente.id !== ws.stripe_customer_id) negocioRun('UPDATE workspaces SET stripe_customer_id = ? WHERE id = ?', cliente.id, ws.id);
  return cliente.id;
}

/** ¿Se está cobrando ahora con la tarjeta guardada (`cobrotarjeta.ts`)? */
const esCobroConTarjeta = (inv: InvoiceRow): boolean => !!inv.stripe_pending_session?.startsWith('ctar_');

/**
 * Cierra el enlace de pago abierto de una factura antes de cobrarla con la tarjeta
 * guardada. False: el cliente está pagando, o no se sabe; no se debe cobrar ahora.
 */
export async function cerrarEnlaceParaCobrar(inv: InvoiceRow): Promise<boolean> {
  if (stripeLinkEnCurso.has(inv.id)) return false;
  const secret = getStripeSecretKey();
  if (!secret) return false;
  if (!inv.stripe_session_id) return true;
  try {
    if (await expireStripeCheckout(secret, inv.stripe_session_id)) return true;
    const sesion = await retrieveStripeCheckout(secret, inv.stripe_session_id);
    return sesion?.status === 'expired' || (sesion?.status === 'complete' && sesion.paymentStatus !== 'paid' && cobroDiferidoFallido(sesion));
  } catch (err) {
    if (err instanceof StripeError) return false;
    throw err;
  }
}

/**
 * Datos de la transferencia por Stripe para la sesión de una factura: solo en
 * euros (la transferencia europea de Stripe) y con el ajuste activo. Crea o
 * reutiliza el cliente de Stripe de la cuenta y guarda su id. Si Stripe falla
 * al crearlo, se sigue sin transferencia: la tarjeta no debe dejar de
 * funcionar por esto (queda en el registro, sin la clave).
 */
async function transferenciaDeLaCuenta(
  secret: string,
  ws: { id: string; name: string; billing_email: string | null; stripe_customer_id?: string | null },
  currency: string,
): Promise<{ customer: string; country: TransferCountry } | null> {
  const ajustes = getStripeBankTransfer();
  if (!ajustes.enabled || currency.toUpperCase() !== 'EUR') return null;
  try {
    return { customer: await clienteDeStripe(secret, ws), country: ajustes.country };
  } catch (err) {
    if (!(err instanceof StripeError)) throw err;
    auditSystem('stripe_cliente_fallido', `${ws.id} · ${err.message.slice(0, 200)}`);
    return null;
  }
}

/** ¿El PaymentIntent de una sesión cerrada sin cobrar ha fallado (se puede volver a pagar)? */
function cobroDiferidoFallido(sesion: StripeCheckoutSession): boolean {
  return sesion.paymentIntentStatus === 'requires_payment_method' || sesion.paymentIntentStatus === 'canceled';
}

const ERROR_COBRANDOSE = 'El banco está tramitando el cobro automático de esta factura. Espera al resultado, que puede tardar varios días, antes de cambiarla.';
const ERROR_COBRO_EN_CURSO = 'Stripe tiene un pago de esta factura en curso o pendiente de conciliar: no se crea otro enlace hasta que se resuelva. Revísalo en Stripe.';

/**
 * Enlace de pago con Stripe de una factura: lo usan la administración y el
 * Área de clientes. Reutiliza la sesión de Checkout si sigue abierta; si Stripe
 * la da por cerrada y cobrada, concilia el cobro en ese momento (la misma
 * conciliación que el webhook) en vez de crear otra; si está cerrada con un
 * cobro en curso, no crea otra. Solo con la anterior caducada (o fallida) se
 * crea una nueva. Las URL de vuelta solo se usan al crear una sesión: una
 * abierta conserva las suyas.
 *
 * `emitirBorrador`: solo la administración emite el borrador al pedir el
 * enlace. El cliente nunca: emitir un borrador es una decisión del operador
 * (`onAccept = 'draft'` pide revisarlo antes).
 * `soloTarjeta`: la sesión nueva solo admite tarjeta (la del Área de clientes).
 * `guardar`: una sesión abierta que guarda la tarjeta nunca sirve a quien no ha
 * marcado la casilla, ni al revés: se cierra y se crea otra.
 */
export async function enlaceStripeFactura(
  inv: InvoiceRow,
  opts: {
    successUrl: string;
    cancelUrl: string;
    emitirBorrador: boolean;
    soloTarjeta: boolean;
    alRegistrar: (accion: 'caducado' | 'creado', detail: string) => void;
    /** Permiso para guardar la tarjeta; null si quien pide el enlace no lo da (también la administración y WhatsApp): la sesión abierta con permiso se cierra, porque puede pagarla otra persona. */
    guardar: { permiso: Permiso; quien: QuienPermite } | null;
  },
): Promise<ResultadoEnlaceStripe> {
  const id = inv.id;
  if (inv.status === 'paid') return { ok: false, motivo: 'pagada', error: 'La factura ya está pagada.' };
  if (inv.status === 'void') return { ok: false, motivo: 'anulada', error: 'La factura está anulada.' };
  // Se comprueba ANTES de emitir: Stripe rechaza un importe no positivo, y
  // emitir primero dejaba una factura numerada y bloqueada como efecto
  // secundario de un enlace que nunca llegó a crearse.
  const importe = inv.status === 'issued' ? pendienteDeFactura(inv) : inv.total_cents;
  if (importe <= 0) {
    return { ok: false, motivo: 'sin_importe', error: 'La factura no tiene importe a cobrar: un enlace de pago exige un total positivo.' };
  }
  if (inv.status === 'draft' && !opts.emitirBorrador) {
    return { ok: false, motivo: 'borrador', error: 'La factura está en borrador: hay que emitirla antes de cobrarla con tarjeta.' };
  }
  const secret = getStripeSecretKey();
  if (!secret) return { ok: false, motivo: 'sin_stripe', error: 'Configura primero la clave de Stripe en Contabilidad.' };
  if (!stripeAdmiteCuenta(inv.workspace_id)) {
    return { ok: false, motivo: 'modo_prueba', error: 'Stripe está en modo de prueba y esta cuenta no figura en «Cuentas de prueba» (Contabilidad → Ajustes).' };
  }
  // Dos clics seguidos entraban a la vez: mientras el primero esperaba a Stripe,
  // el segundo creaba otra sesión y la última escritura pisaba a la primera.
  // Se está cobrando con la tarjeta guardada: otro pago sería el segundo.
  if (esCobroConTarjeta(inv)) return { ok: false, motivo: 'cobro_en_curso', error: ERROR_COBRO_EN_CURSO };
  if (stripeLinkEnCurso.has(id)) return { ok: false, motivo: 'en_curso', error: 'Ya se está generando el enlace de pago de esta factura.' };
  stripeLinkEnCurso.add(id);
  try {
    const ws = getWorkspace(inv.workspace_id);

    // Reutilizar el enlace vigente en vez de crear otra sesión: cada sesión nueva
    // sobrescribía `stripe_session_id` y el cobro hecho con el enlace anterior
    // quedaba sin factura a la que imputarse. (El webhook concilia además por el
    // id de factura, así que un enlace viejo tampoco se pierde.) Pero una sesión
    // de Checkout CADUCA (24 h por defecto): reutilizar a ciegas devolvía para
    // siempre un enlace muerto, así que se pregunta a Stripe por ella. Si Stripe
    // no responde se devuelve el enlace guardado.
    if (inv.stripe_url && inv.stripe_session_id) {
      let sesion: StripeCheckoutSession | null = null;
      try {
        sesion = await retrieveStripeCheckout(secret, inv.stripe_session_id);
      } catch (err) {
        if (!(err instanceof StripeError)) throw err;
      }
      // Abierta con otro importe: la factura se ha rectificado después (o se ha
      // anulado su rectificativa) y ese enlace cobraría lo que no es.
      const guardaba = tarjetaDeSesionPedida(inv.stripe_session_id);
      // Un permiso anulado al quitar la tarjeta no vale para el que se da ahora.
      const vigente = guardaba?.retirada_at === null ? guardaba : null;
      // La versión lleva el importe, que la cláusula del presupuesto no dice.
      const otroPermiso = opts.guardar
        ? vigente?.permiso_texto !== textoDelPermiso(opts.guardar.permiso) || vigente.permiso_version !== opts.guardar.permiso.version
        : !!guardaba;
      if (!sesion && otroPermiso) return { ok: false, motivo: 'stripe', error: 'Stripe no responde y el enlace abierto no coincide con lo que ha elegido el cliente sobre su tarjeta.' };
      const otroImporte = sesion?.status === 'open' && (otroPermiso || (sesion.amountTotal !== null && sesion.amountTotal !== stripeAmount(importe, inv.currency)));
      if (!sesion || (sesion.status === 'open' && !otroImporte)) return { ok: true, url: inv.stripe_url, invoice: inv, reused: true };

      if (sesion.status === 'complete') {
        // Cerrada no es caducada: crear otra permitía cobrar dos veces. La
        // respuesta de Stripe a nuestra clave es de fiar; nada del cliente lo es.
        if (sesion.paymentStatus === 'paid') {
          const outcome = conciliarCobroStripe({
            id: sesion.id,
            client_reference_id: sesion.clientReferenceId,
            metadata: sesion.metadata,
            amount_total: sesion.amountTotal,
            currency: sesion.currency,
          });
          switch (outcome.result) {
            case 'pagada':
            case 'ya_pagada':
            case 'cobro_duplicado':
              return { ok: false, motivo: 'pagada', error: 'La factura ya está pagada.' };
            case 'anulada':
              return { ok: false, motivo: 'anulada', error: 'La factura está anulada.' };
            case 'modo_prueba':
            case 'importe_no_cuadra':
            case 'sin_factura':
            case 'retirada':
              return { ok: false, motivo: 'cobro_en_curso', error: ERROR_COBRO_EN_CURSO };
          }
        }
        if (!cobroDiferidoFallido(sesion)) {
          // Pago diferido en curso (o sin datos para saberlo): se espera.
          marcarCobroEnCurso(id, sesion.id);
          return { ok: false, motivo: 'cobro_en_curso', error: ERROR_COBRO_EN_CURSO };
        }
        // El cobro diferido ha fallado: se puede volver a pagar con otra sesión.
        limpiarCobroEnCurso(id, sesion.id);
        opts.alRegistrar('caducado', `${inv.stripe_session_id} · cobro rechazado`);
      } else {
        if (otroImporte) {
          // Sin cerrarla no se crea otra: quedarían dos enlaces que cobran.
          let cerrada = false;
          try {
            cerrada = await expireStripeCheckout(secret, sesion.id);
          } catch (err) {
            if (!(err instanceof StripeError)) throw err;
          }
          if (!cerrada) return { ok: false, motivo: 'cobro_en_curso', error: ERROR_COBRO_EN_CURSO };
        }
        limpiarCobroEnCurso(id, sesion.id);
        opts.alRegistrar('caducado', inv.stripe_session_id);
      }
    }

    // Emitir la factura antes de cobrar (alta antes del pago): asigna número/serie
    // y la congela. Si ya estaba emitida, no reasigna nada. Solo la administración
    // llega aquí con un borrador (`emitirBorrador`).
    let issued: InvoiceRow;
    try {
      issued = inv.status === 'draft' ? performEmission(inv, 'issued', {}, { requireFiscalData: true }) : inv;
    } catch (err) {
      if (err instanceof BillingError) return { ok: false, motivo: 'emision', error: err.message };
      throw err;
    }
    // El pago había llegado antes que la factura: al emitirla queda cobrada.
    if (issued.status === 'paid') return { ok: false, motivo: 'pagada', error: 'La factura ya está pagada.' };
    const number = issued.number ?? issued.id;

    try {
      const guardarEn = opts.guardar && ws ? await clienteDeStripe(secret, ws) : null;
      const transferencia = ws && !guardarEn ? await transferenciaDeLaCuenta(secret, ws, issued.currency) : null;
      const session = await createStripeCheckout(secret, {
        transferencia,
        amountCents: importe,
        currency: issued.currency,
        invoiceNumber: number,
        invoiceId: issued.id,
        successUrl: opts.successUrl,
        cancelUrl: opts.cancelUrl,
        customerEmail: ws?.billing_email ?? null,
        soloTarjeta: opts.soloTarjeta,
        guardarEn,
      });
      // Si el webhook la ha cobrado mientras se creaba la sesión, no se pisa el
      // cobro real con un enlace que ya no sirve.
      const actual = getInvoice(id);
      if (!actual || actual.status === 'paid' || actual.status === 'void' || esCobroConTarjeta(actual) || pendienteDeFactura(actual) !== importe) {
        cerrarSesionStripe({ id, number, stripe_session_id: session.id });
        return { ok: false, motivo: 'cambio_estado', error: 'La factura ha cambiado de estado mientras se creaba el enlace; recarga la página.' };
      }
      transaction(() => {
        updateInvoice(id, { stripe_session_id: session.id, stripe_url: session.url });
        if (guardarEn && opts.guardar) {
          apuntarPermiso({ workspaceId: issued.workspace_id, sessionId: session.id, invoiceId: id, customerId: guardarEn, ...opts.guardar });
        }
      });
      opts.alRegistrar('creado', number);
      return { ok: true, url: session.url, invoice: getInvoice(id)!, reused: false };
    } catch (err) {
      if (err instanceof StripeError) return { ok: false, motivo: 'stripe', error: err.message };
      throw err;
    }
  } finally {
    stripeLinkEnCurso.delete(id);
  }
}

/** Cada cuánto se pregunta a Stripe por las sesiones de facturas sin cobrar. */
const REPASO_PAGOS_MS = 15 * 60_000;

/**
 * Pregunta a Stripe por la sesión de cada factura emitida sin cobrar y concilia
 * la que ya está pagada. El webhook puede no llegar (servidor parado, secreto
 * cambiado): sin este repaso, a quien ya ha pagado se le seguiría reclamando y
 * se le podría suspender el servicio. Devuelve cuántas ha cobrado.
 */
export async function repasarPagosStripe(): Promise<number> {
  return (await repasarPagosStripeConEstado()).cobradas;
}

/** Resultado local de esta pasada, no el marcador compartido de otro repaso. */
export async function repasarPagosStripeConEstado(): Promise<{ cobradas: number; estadoLectura: 'completa' | 'incompleta' | 'no_configurada' }> {
  const secret = getStripeSecretKey();
  if (!secret) return { cobradas: 0, estadoLectura: 'no_configurada' };
  // Primero las que hace más que no se preguntan: con muchas abiertas, ninguna se queda sin turno.
  const facturas = negocioAll<InvoiceRow>("SELECT * FROM workspace_invoices WHERE status = 'issued' AND stripe_session_id IS NOT NULL ORDER BY issued_at DESC")
    .filter((f) => !sesionCerrada(f.stripe_session_id!) && stripeAdmiteCuenta(f.workspace_id))
    .sort((a, b) => ultimaConsulta(a.stripe_session_id!) - ultimaConsulta(b.stripe_session_id!));
  let cobradas = 0;
  let sinRespuesta = 0;
  for (const f of facturas.slice(0, 50)) {
    let sesion: StripeCheckoutSession;
    try {
      sesion = await retrieveStripeCheckout(secret, f.stripe_session_id!);
    } catch {
      // Una sesión que falla no deja sin mirar a las demás. Si fallan varias, Stripe no
      // responde: se repite en el próximo repaso.
      if (++sinRespuesta === 3) return { cobradas, estadoLectura: 'incompleta' };
      continue;
    }
    if (sesion.status === 'open') {
      anotarConsulta(f.stripe_session_id!, false);
      continue;
    }
    let cerrada = true;
    if (sesion.status === 'expired') {
      limpiarCobroEnCurso(f.id, sesion.id);
    } else if (sesion.paymentStatus === 'paid') {
      const r = conciliarCobroStripe({
        id: sesion.id,
        client_reference_id: sesion.clientReferenceId,
        metadata: sesion.metadata,
        amount_total: sesion.amountTotal,
        currency: sesion.currency,
      });
      if (r.result === 'pagada') cobradas++; // si no, ya hay un aviso para la administración
    } else if (cobroDiferidoFallido(sesion)) {
      limpiarCobroEnCurso(f.id, sesion.id);
    } else {
      marcarCobroEnCurso(f.id, sesion.id);
      cerrada = false;
    }
    anotarConsulta(f.stripe_session_id!, cerrada);
  }
  if (!sinRespuesta) anotarRepasoStripe();
  return { cobradas, estadoLectura: sinRespuesta ? 'incompleta' : 'completa' };
}

export function iniciarRepasoPagosStripe(): void {
  // Ya al arrancar: el aviso de un pago hecho con el servidor parado puede tardar horas en repetirse.
  cuandoActivo(() => repasarPagosStripe().catch(() => undefined));
  setInterval(() => void siActivo(repasarPagosStripe).catch(() => undefined), REPASO_PAGOS_MS).unref();
}

export async function billingRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  // Facturas del workspace + datos del emisor (para pintar la factura) + estado de Stripe.
  app.get('/api/workspaces/:id/invoices', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    // Los borradores (y sus notas) son trabajo interno del operador hasta que
    // se emiten: el propietario ve solo las facturas emitidas.
    const esAdmin = currentUser(req)!.role === 'admin';
    const refs = quoteRefsByInvoice();
    const todas = listInvoices(id);
    const { porCobrar } = saldosDeFacturas(todas);
    const plazo = getBillingProfile().paymentTermsDays;
    const dias = Number.isFinite(plazo) ? plazo : 30;
    const ahora = Date.now();
    return {
      invoices: todas
        .filter((inv) => esAdmin || inv.status !== 'draft')
        .map((inv) => {
          const pendiente = porCobrar.get(inv.id) ?? 0;
          // La lista dice «Vencida» y «Vence pronto» con la misma cuenta que la contabilidad.
          return {
            ...publicInvoice(inv, refs, pendiente),
            effective_due_at: effectiveDueAt(inv, dias),
            overdue: pendiente > 0 && isOverdue(inv, dias, ahora),
          };
        }),
      // Periodos que se decidió no facturar: solo para la administración.
      skipped: esAdmin
        ? listSkippedBillingPeriods(id).map((p) => ({
            start: p.period_start,
            end: p.period_end,
            reason: p.reason,
            reason_text: MOTIVOS_SIN_FACTURAR[p.reason as keyof typeof MOTIVOS_SIN_FACTURAR] ?? MOTIVOS_DE_SKYWAY[p.reason] ?? p.reason,
            base_cents: p.base_cents,
            currency: p.currency,
            created_by: p.created_by,
            created_at: p.created_at,
          }))
        : [],
      issuer: getBillingProfile(),
      client: {
        name: ws.name,
        billing_email: ws.billing_email,
        billing_tax_id: ws.billing_tax_id,
        billing_address: ws.billing_address,
        billing_country: ws.billing_country ?? DEFAULT_COUNTRY,
      },
      stripeEnabled: stripeDisponible(id),
    };
  });

  // Genera el borrador del ciclo (plan + suscripciones + cargos). En DRAFT para revisar.
  app.post('/api/workspaces/:id/invoices/generate', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    // Si hay un periodo ya CERRADO sin facturar, se factura ese (es el que toca y
    // el que avanza el ancla); si no, se genera la previsión del periodo en curso.
    // Sin esta distinción, una previsión que se solapa con el periodo cerrado
    // bloquearía después la facturación automática de ese ciclo. Se toma el
    // periodo pendiente más antiguo, de UNO EN UNO como el tick: facturar de golpe
    // un hueco de varios meses prorrateaba la cuota contra un solo mes nominal y
    // sumaba el consumo de todos en una única línea.
    if (ws.billing_exempt) {
      return reply.code(409).send({ error: 'La cuenta está marcada «Sin facturación». Quita la marca para generar sus facturas.' });
    }
    const cycle = pendingPeriods(ws).find((c) => skippedBillingPeriodEnd(id, c.start) === null) ?? currentCycle(ws);
    if (skippedBillingPeriodEnd(id, cycle.start) !== null) {
      return reply.code(409).send({ error: 'Este periodo está marcado para no facturarse.' });
    }
    // Idempotencia: sin esto, dos pulsaciones seguidas crean dos facturas del
    // mismo periodo (con el plan y los cargos duplicados en la segunda).
    if (invoiceExistsForCycle(id, cycle.start)) {
      return reply.code(409).send({ error: 'Ya existe una factura para este periodo. Edítala o anúlala antes de generar otra.' });
    }
    let inv: InvoiceRow | null;
    try {
      inv = generateCycleDraft(ws, cycle);
    } catch (err) {
      if (err instanceof BillingError) return reply.code(400).send({ error: err.message });
      throw err;
    }
    if (!inv) return reply.code(400).send({ error: 'No hay nada que facturar en este ciclo (sin plan, cuotas ni pagos únicos).' });
    audit(req, 'invoice_generated', { type: 'invoice', id: inv.id, detail: `${ws.name} · ${inv.currency} ${(inv.total_cents / 100).toFixed(2)}` });
    reply.code(201);
    return { invoice: publicInvoice(inv) };
  });

  // Crea una factura totalmente a medida (líneas libres).
  app.post('/api/workspaces/:id/invoices', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    const plan = contractedPlan(ws);
    const profile = getBillingProfile();
    const cycle = currentCycle(ws);
    const body = z
      .object({
        lines: z.array(lineSchema).max(100).default([]),
        periodStart: z.coerce.number().int().optional(),
        periodEnd: z.coerce.number().int().optional(),
        operationDate: z.coerce.number().int().nullable().optional(),
        currency: z.string().trim().length(3).toUpperCase().optional(),
        taxRate: z.coerce.number().min(0).max(100).optional(),
        irpfRate: z.coerce.number().min(0).max(100).optional(),
        vatRegime: z.enum(VAT_REGIMES).optional(),
        notes: z.string().trim().max(2000).nullable().optional(),
      })
      .parse(req.body);
    if (!premiosValidos(id, body.lines)) return reply.code(400).send({ error: ERROR_PREMIO });
    const defaultTaxRate = body.taxRate ?? profile.vatRate;
    const irpfRate = body.irpfRate ?? profile.defaultIrpfRate;
    const regime = body.vatRegime ?? 'general';
    // Sin periodo propio, la factura a medida es PUNTUAL (un trabajo, un pago
    // único): lleva la fecha de hoy, como las de un presupuesto. Antes tomaba el
    // ciclo en curso y, al emitirse, daba el mes por facturado: el plan y el
    // consumo de ese ciclo no se facturaban nunca, y una segunda factura a medida
    // en el mismo mes fallaba. Quien quiere facturar un periodo (o desatascar un
    // ciclo a mano) lo indica con `periodStart` y `periodEnd`.
    const puntual = body.periodStart === undefined && body.periodEnd === undefined;
    const hoy = Date.now();
    // Nunca en el ancla exacta: el ciclo la contaría como la factura de su periodo.
    const fechaPuntual = hoy === ws.last_billed_period_end ? hoy + 1 : hoy;
    const periodStart = puntual ? fechaPuntual : body.periodStart ?? cycle.start;
    const periodEnd = puntual ? fechaPuntual : body.periodEnd ?? cycle.end;
    // Un periodo invertido o vacío se imprimiría en la factura y descolocaría el
    // ancla y el libro registro (ordenado por periodo): se corta aquí.
    if (!puntual && periodEnd <= periodStart) return reply.code(400).send({ error: 'El fin del periodo facturado debe ser posterior a su inicio.' });
    const totals = computeTotals(body.lines, { defaultTaxRate, irpfRate, regime });
    const inv = createInvoice({
      workspace_id: id,
      period_start: periodStart,
      period_end: periodEnd,
      operation_date: body.operationDate ?? null,
      status: 'draft',
      currency: body.currency ?? plan?.currency ?? profile.currency,
      subtotal_cents: totals.subtotal,
      tax_cents: totals.tax,
      tax_rate: defaultTaxRate,
      tax_breakdown: JSON.stringify(totals.taxBreakdown),
      vat_regime: regime,
      legal_mentions: legalMention(regime),
      irpf_rate: totals.irpfRate,
      irpf_cents: totals.irpf,
      total_cents: totals.total,
      lines: JSON.stringify(totals.lines),
      plan_name: plan?.name ?? null,
      notes: body.notes ?? null,
    });
    audit(req, 'invoice_created', { type: 'invoice', id: inv.id, detail: ws.name });
    reply.code(201);
    return { invoice: publicInvoice(inv) };
  });

  // Edita una factura. El CONTENIDO fiscal solo es editable en borrador; una
  // factura emitida es inmutable (solo se corrige con una rectificativa). Sí se
  // admiten transiciones de estado válidas, método de pago y notas.
  app.patch('/api/invoices/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inv = getInvoice(id);
    if (!inv) return reply.code(404).send({ error: 'Factura no encontrada' });
    const body = z
      .object({
        lines: z.array(lineSchema).max(100).optional(),
        status: z.enum(['draft', 'issued', 'paid', 'void']).optional(),
        paymentMethod: z.enum(['bank_transfer', 'stripe', 'card', 'cash', 'other']).nullable().optional(),
        taxRate: z.coerce.number().min(0).max(100).optional(),
        irpfRate: z.coerce.number().min(0).max(100).optional(),
        vatRegime: z.enum(VAT_REGIMES).optional(),
        operationDate: z.coerce.number().int().nullable().optional(),
        notes: z.string().trim().max(2000).nullable().optional(),
        currency: z.string().trim().length(3).toUpperCase().optional(),
        // Fecha real del cobro (ms), para registrar hoy una transferencia que llegó otro día.
        paidAt: z.coerce.number().int().positive().optional(),
        // Importe cobrado, si la factura está rectificada: lo pendiente (por defecto) o el total, pagado antes de corregirla.
        paidCents: z.coerce.number().int().positive().optional(),
      })
      .parse(req.body);

    if (body.currency !== undefined && inv.status === 'draft') {
      // Un presupuesto ya firmado conserva la moneda de la versión aceptada.
      const quote = negocioGet<{currency:string;content:string|null}>(
        "SELECT q.currency,v.content FROM quotes q LEFT JOIN quote_versions v ON v.quote_id=q.id AND v.version=q.version WHERE q.status='accepted' AND (q.deposit_invoice_id=? OR q.balance_invoice_id=?) LIMIT 1",
        id,id,
      );
      const moneda = quote ? (safeParse<{currency?:string}|null>(quote.content,null)?.currency ?? quote.currency).toUpperCase() : null;
      if (moneda && body.currency !== moneda) {
        return reply.code(409).send({error:'La moneda de una factura vinculada debe coincidir con la del presupuesto aceptado.',code:'quote_currency_mismatch'});
      }
    }
    const editsContent =
      body.lines !== undefined ||
      body.taxRate !== undefined ||
      body.irpfRate !== undefined ||
      body.vatRegime !== undefined ||
      body.operationDate !== undefined ||
      body.currency !== undefined;
    if (inv.status !== 'draft' && editsContent) {
      return reply.code(409).send({ error: 'Una factura emitida es inmutable; corrígela emitiendo una factura rectificativa.' });
    }
    if (body.lines && !premiosValidos(inv.workspace_id, body.lines, [inv.id])) return reply.code(400).send({ error: ERROR_PREMIO });
    const target = body.status ?? inv.status;
    if (target !== inv.status && !ALLOWED_TRANSITIONS[inv.status].includes(target)) {
      return reply.code(409).send({ error: `Transición de estado no permitida (${inv.status} → ${target}).` });
    }
    // Con el cobro pedido al banco (una domiciliación tarda días), anularla o darla por cobrada
    // reabriría el mes o la deuda y se podría cobrar dos veces. Tampoco se cambia lo que se debe.
    const cobrandose = [target !== inv.status && (target === 'void' || target === 'paid') ? inv.id : null, target !== inv.status ? inv.rectifies_invoice_id : null].some((f) => f && cobroDeFactura(f)?.estado === 'en_curso');
    if (cobrandose) return reply.code(409).send({ error: ERROR_COBRANDOSE, code: 'cobro_en_curso' });
    // Una factura ya revertida por una rectificativa viva no se anula además: el
    // cliente quedaría abonado dos veces (la anulación y la rectificativa) y el
    // periodo constaría como sin facturar. Primero se anula la rectificativa.
    if (target === 'void' && inv.status !== 'void') {
      const rect = listRectificationsOf(inv.id);
      if (rect.length > 0) {
        return reply.code(409).send({ error: `La factura ya está rectificada por ${rect[0].number ?? rect[0].id}; para anular esta, anula antes esa rectificativa.` });
      }
      if (esDeTrimestreTerminado(inv)) {
        return reply.code(409).send({
          error: `La factura ${inv.number ?? ''} es de un trimestre terminado y puede estar declarada. No se anula: corrígela con una factura rectificativa${inv.invoice_type === 'rectificativa' ? ' de la original' : ''}.`,
          code: 'closed_quarter',
        });
      }
    }

    if (body.paidAt !== undefined) {
      if (target !== 'paid' || inv.status === 'paid') {
        return reply.code(409).send({ error: 'La fecha de cobro solo se indica al marcar la factura como cobrada.' });
      }
      const mal = paidAtError(body.paidAt, inv.issued_at);
      if (mal) return reply.code(400).send({ error: mal, code: 'validation' });
    }
    // Un borrador no tiene rectificativas y su total puede cambiar en esta misma petición.
    let cobro: ReturnType<typeof cobroManual> = null;
    if (target === 'paid' && inv.status === 'issued') {
      cobro = cobroManual(inv, body.paidAt, body.paidCents);
      const pendiente = pendienteDeFactura(inv);
      const dinero = (cents: number) => enMoneda(cents, inv.currency);
      if (!cobro) {
        const total = pendiente === inv.total_cents ? '' : `, y su total antes de corregirla es de ${dinero(inv.total_cents)}`;
        return reply.code(409).send({ error: `El importe cobrado no coincide con la factura: quedan por cobrar ${dinero(pendiente)}${total}.`, code: 'amount_mismatch' });
      }
      if (body.paidCents === undefined && pendiente === 0 && inv.total_cents > 0 && inv.invoice_type !== 'rectificativa') {
        return reply.code(409).send({ error: `La factura no tiene nada por cobrar: su rectificativa la compensa. Si el cliente pagó los ${dinero(inv.total_cents)} antes de corregirla, indica ese importe.`, code: 'nothing_due' });
      }
    } else if (body.paidCents !== undefined) {
      return reply.code(409).send({ error: 'El importe cobrado solo se indica al marcar como cobrada una factura emitida.' });
    }

    const fields: Record<string, unknown> = {};
    if (body.paidAt !== undefined) fields.paid_at = body.paidAt;
    // Todo o nada: un cargo que vuelve a «pendiente» con el resto sin guardar se
    // facturaría dos veces, o ninguna si la anulación se queda a mitad.
    try {
      transaction(() => {
        if (inv.status === 'draft' && editsContent) {
          const regime = body.vatRegime ?? inv.vat_regime;
          const defaultTaxRate = body.taxRate ?? inv.tax_rate;
          const irpfRate = body.irpfRate ?? inv.irpf_rate;
          const raw: LineaConMarcas[] = body.lines ? conservarMarcas(parseLines(inv.lines), body.lines) : (parseLines(inv.lines) as LineaConMarcas[]);
          const totals = computeTotals(raw, { defaultTaxRate, irpfRate, regime });
          fields.lines = JSON.stringify(totals.lines);
          fields.subtotal_cents = totals.subtotal;
          fields.tax_cents = totals.tax;
          fields.tax_rate = defaultTaxRate;
          fields.tax_breakdown = JSON.stringify(totals.taxBreakdown);
          fields.vat_regime = regime;
          // Recalcular las menciones SIN perder la referencia a la factura rectificada:
          // es obligatoria (art. 15.2 RD 1619/2012) y antes se borraba al editar.
          fields.legal_mentions = invoiceMentions(inv, regime);
          fields.irpf_rate = totals.irpfRate;
          fields.irpf_cents = totals.irpf;
          fields.total_cents = totals.total;
          if (body.currency) fields.currency = body.currency;
          if (body.operationDate !== undefined) fields.operation_date = body.operationDate;
          // Si el operador ha quitado la línea de un cargo puntual, ese cargo vuelve a
          // «pendiente» y entra en el ciclo siguiente. Antes se quedaba marcado como
          // facturado en una factura que ya no lo contenía: se perdía sin traza.
          if (body.lines !== undefined) {
            reopenChargesNotIn(id, totals.lines.map((l) => l.chargeId).filter((c): c is string => !!c));
            repasarCobros(inv.workspace_id);
          }
        }
        if (body.notes !== undefined) fields.notes = body.notes;
        if (body.paymentMethod !== undefined) fields.payment_method = body.paymentMethod;

        // Aplicar la transición de estado.
        if ((target === 'issued' || target === 'paid') && (inv.status === 'draft' || inv.status === 'issued')) {
          performEmission(inv, target, fields, { requireFiscalData: true, saldarAbonos: cobro?.saldarAbonos });
          // Envío al cliente al emitir, si el operador lo ha activado.
          if (inv.status === 'draft' && getBillingAutomation().emailOnIssue) programarEnvioFactura(id);
        } else {
          if (target !== inv.status) fields.status = target; // draft/issued → void
          updateInvoice(id, fields);
          // Al anular, los cargos puntuales enlazados vuelven a pendientes (no se
          // pierden) y el periodo vuelve a estar sin facturar.
          if (target === 'void' && inv.status !== 'void') {
            reopenChargesForInvoice(id);
            repasarCobros(inv.workspace_id);
            rewindAnchorIfLast(inv);
            cerrarSesionStripe(inv);
            // Sin su rectificativa, la original vuelve a deber su total: el enlace con el importe rebajado ya no vale.
            const original = inv.rectifies_invoice_id ? getInvoice(inv.rectifies_invoice_id) : undefined;
            if (original?.status === 'issued') cerrarSesionStripe(original);
            // Anular la factura también salda la deuda: sin esto, una factura vencida que
            // se anula (o se sustituye por una rectificativa) dejaba al cliente cortado.
            reactivarTrasSaldar(inv.workspace_id);
          }
        }
      });
    } catch (err) {
      if (err instanceof BillingError) return reply.code(409).send({ error: err.message });
      throw err;
    }
    audit(req, 'invoice_updated', { type: 'invoice', id, detail: `${body.status ?? 'edición'}${cobro ? ` · ${enMoneda(cobro.cents, inv.currency)}` : ''}` });
    const actual = getInvoice(id)!;
    anotarRebaja(req, nombreFactura(actual), rebajaDeFactura(inv, actual, cobro?.cents), { type: 'invoice', id });
    return { invoice: publicInvoice(actual) };
  });

  // El banco ha devuelto al cliente el dinero de una factura pagada: vuelve a estar
  // pendiente. Lo registra una persona con su sesión; ni un token ni el aviso de Stripe.
  app.post('/api/invoices/:id/withdrawn-payment', { preHandler: [requireAdmin, requireSession] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inv = getInvoice(id);
    if (!inv) return reply.code(404).send({ error: 'Factura no encontrada' });
    const body = z
      .object({ reason: z.enum(MOTIVOS_RETIRADA), amountCents: z.number().int().positive(), withdrawnOn: z.string().refine(fechaValida) })
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Indica el motivo, el importe y la fecha.', code: 'validation' });
    const r = registrarCobroRetirado(id, { motivo: body.data.reason, importeCents: body.data.amountCents, dia: body.data.withdrawnOn }, (cents) => enMoneda(cents, inv.currency));
    if (!r.ok) return reply.code(r.status).send({ error: r.error, code: r.code });
    if (!r.repetido) audit(req, 'invoice_payment_withdrawn', { type: 'invoice', id, detail: `${nombreFactura(r.invoice)} · ${enMoneda(body.data.amountCents, inv.currency)}` });
    return { invoice: publicInvoice(r.invoice) };
  });

  // Solo se pueden borrar borradores; una factura emitida se conserva (se anula).
  app.delete('/api/invoices/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inv = getInvoice(id);
    if (!inv) return reply.code(404).send({ error: 'Factura no encontrada' });
    if (inv.status !== 'draft') {
      return reply.code(409).send({ error: 'Solo se pueden eliminar borradores. Una factura emitida debe anularse o rectificarse, nunca eliminarse.' });
    }
    // Un borrador del ciclo se vuelve a calcular salvo que se pida no facturar su periodo.
    const opciones = z
      .object({ periodo: z.enum(['recalcular', 'no_facturar']).default('recalcular'), motivo: motivoSinFacturar.optional() })
      .safeParse(req.query);
    if (!opciones.success) return reply.code(400).send({ error: 'Opción no válida.' });
    const { periodo, motivo } = opciones.data;
    const noFacturar = periodo === 'no_facturar';
    if (noFacturar) {
      if (!esBorradorDelCiclo(inv)) return reply.code(400).send({ error: 'Solo un borrador del ciclo tiene un periodo que dejar sin facturar.' });
      if (!motivo) return reply.code(400).send({ error: 'Indica el motivo por el que no se factura el periodo.' });
      if (inv.stripe_session_id || inv.paid_at || esCobroConTarjeta(inv)) {
        return reply.code(409).send({ error: 'Este borrador tiene un cobro en marcha. Anula el cargo antes de dejar el periodo sin facturar.' });
      }
    }
    const base = baseSinFacturar(inv);
    // De una vez: un borrado sin su marca volvería a calcular el periodo.
    transaction(() => {
      deleteInvoice(id); // devuelve además sus cargos puntuales a 'pending'
      repasarCobros(inv.workspace_id);
      if (!noFacturar) return rewindAnchorIfLast(inv);
      skipBillingPeriod({
        workspace_id: inv.workspace_id,
        period_start: inv.period_start,
        period_end: inv.period_end,
        reason: motivo!,
        base_cents: base,
        currency: inv.currency,
        created_by: req.authActor ?? currentUser(req)?.email ?? 'sin identificar',
      });
    });
    audit(req, 'invoice_deleted', { type: 'invoice', id });
    if (noFacturar) {
      const detalle = `${nombreFactura(inv)} · ${diaMadrid(inv.period_start)} a ${diaMadrid(inv.period_end)} · base ${enMoneda(base, inv.currency)} · ${MOTIVOS_SIN_FACTURAR[motivo!]}`;
      audit(req, 'billing_period_skipped', { type: 'workspace', id: inv.workspace_id, detail: detalle });
      avisarSinSesion(req, nombreFactura(inv), `periodo ${diaMadrid(inv.period_start)} a ${diaMadrid(inv.period_end)}: se facturaba → no se factura (${MOTIVOS_SIN_FACTURAR[motivo!]})`);
    }
    const partes = rebajaDeFactura(inv, null);
    if (noFacturar) partes.push(`periodo sin facturar (${MOTIVOS_SIN_FACTURAR[motivo!]})`);
    anotarRebaja(req, nombreFactura(inv), partes, { type: 'invoice', id });
    return { ok: true };
  });

  // Deshace «No facturar este periodo»: el ciclo vuelve a calcular su borrador.
  app.delete('/api/workspaces/:id/skipped-periods/:start', { preHandler: requireAdmin }, async (req, reply) => {
    const { id, start } = req.params as { id: string; start: string };
    const fila = getWorkspace(id) ? listSkippedBillingPeriods(id).find((p) => String(p.period_start) === start) : undefined;
    if (!fila) return reply.code(404).send({ error: 'Periodo no encontrado' });
    transaction(() => {
      deleteSkippedBillingPeriod(id, fila.period_start);
      rewindAnchorIfLast({ id: '', workspace_id: id, period_start: fila.period_start, period_end: fila.period_end });
    });
    const tramo = `${diaMadrid(fila.period_start)} a ${diaMadrid(fila.period_end)}`;
    audit(req, 'billing_period_reopened', { type: 'workspace', id, detail: `${getWorkspace(id)!.name} · ${tramo}` });
    avisarSinSesion(req, `Facturación de «${getWorkspace(id)!.name}»`, `periodo ${tramo}: no se facturaba → se vuelve a facturar`);
    // Un trimestre terminado puede estar declarado: antes de emitir, se consulta.
    const terminado = trimestreFiscal(diaMadrid(fila.period_end - 1)) < trimestreFiscal(diaMadrid(Date.now()));
    return { ok: true, warning: terminado ? 'El trimestre de este periodo ya ha terminado: consúltalo con Finanzas antes de emitir la factura.' : null };
  });

  // Documento PDF de la factura. Lo puede descargar la propia cuenta, no solo el
  // admin: es SU factura. Un borrador se descarga marcado como tal.
  app.get('/api/invoices/:id/pdf', async (req, reply) => {
    const { id } = req.params as { id: string };
    const inv = getInvoice(id);
    if (!inv) return reply.code(404).send({ error: 'Factura no encontrada' });
    if (!assertWorkspaceAccess(req, reply, inv.workspace_id)) return reply;
    if (inv.status === 'draft' && currentUser(req)!.role !== 'admin') return reply.code(404).send({ error: 'Factura no encontrada' });
    const pdf = await invoicePdf(inv);
    reply.header('Content-Disposition', `attachment; filename="${invoiceFilename(inv)}"`);
    reply.type('application/pdf');
    return reply.send(pdf);
  });

  // Envía (o reenvía) la factura al email de facturación del cliente. Solo admin.
  app.post('/api/invoices/:id/email', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inv = getInvoice(id);
    if (!inv) return reply.code(404).send({ error: 'Factura no encontrada' });
    if (inv.status === 'draft') {
      return reply.code(409).send({ error: 'Es un borrador: emítela antes de enviarla al cliente.' });
    }
    const res = await sendInvoiceEmail(inv, { manual: true });
    if (!res.ok) return reply.code(502).send({ error: res.error });
    audit(req, 'invoice_emailed', { type: 'invoice', id, detail: inv.number ?? id });
    return { ok: true };
  });

  // Crea una factura RECTIFICATIVA (art. 15 RD 1619/2012) que corrige una factura
  // ya emitida (que es inmutable). Nace en borrador: revierte por completo la
  // original y añade —si se indican— las líneas correctas, de modo que el neto es
  // la corrección (rectificación por diferencias); sin líneas correctas es una
  // anulación total. Al emitirla toma número de la serie REC. La original se
  // conserva intacta y queda enlazada por `rectifies_invoice_id`.
  app.post('/api/invoices/:id/rectify', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const original = getInvoice(id);
    if (!original) return reply.code(404).send({ error: 'Factura no encontrada' });
    if (original.status !== 'issued' && original.status !== 'paid') {
      return reply.code(409).send({ error: 'Solo se rectifican facturas emitidas; un borrador se edita directamente.' });
    }
    if (cobroDeFactura(id)?.estado === 'en_curso') return reply.code(409).send({ error: ERROR_COBRANDOSE, code: 'cobro_en_curso' });
    if (original.invoice_type === 'rectificativa') {
      return reply.code(409).send({ error: 'Una rectificativa no se rectifica; corrige la factura original.' });
    }
    // Cada rectificativa revierte lo que sigue facturado y añade lo correcto. Una
    // segunda parte de lo que dejó la primera, así que esta tiene que estar emitida:
    // con un borrador sin cerrar se abonaría dos veces la misma operación.
    const previas = listRectificationsOf(original.id);
    if (previas.some((p) => p.status === 'draft')) {
      return reply.code(409).send({ error: 'Esta factura ya tiene una rectificativa en borrador. Edítala, o elimínala antes de crear otra.' });
    }
    const cadena = [original, ...previas];
    const vigentes = previas.length > 0 ? lineasVigentes(cadena) : parseLines(original.lines);
    if (previas.length > 0 && vigentes.length === 0) {
      return reply.code(409).send({ error: `Esta factura ya está abonada por completo (${previas[previas.length - 1].number ?? 'rectificativa'}). Si hay que volver a cobrar, crea una factura nueva.` });
    }
    const body = z
      .object({
        reason: z.string().trim().min(3).max(500),
        // Causa del libro registro. En una simplificada no cuenta: siempre es R5.
        cause: z.enum(['R1', 'R3', 'R4']).default('R1'),
        // Líneas CORRECTAS (lo que la factura debería decir). Vacío = anulación total.
        lines: z.array(lineSchema).max(100).default([]),
        operationDate: z.coerce.number().int().nullable().optional(),
      })
      .parse(req.body);

    if (!premiosValidos(original.workspace_id, body.lines, cadena.map((f) => f.id))) return reply.code(400).send({ error: ERROR_PREMIO });
    // Reversa de lo vigente: se niega el IMPORTE ya calculado de cada línea, no
    // el precio unitario. Negar `unitCents` y volver a multiplicar por `qty`
    // reintroduce el redondeo con signo contrario y deja céntimos residuales que
    // impiden que una anulación total neteé exactamente cero.
    const reversal: z.infer<typeof lineSchema>[] = vigentes.map((l) => ({
      label: `Anula: ${l.label}`.slice(0, 120),
      kind: l.kind,
      qty: 1,
      unitCents: -importeDeLinea(l),
      taxRate: l.taxRate,
      irpfRate: l.irpfRate,
      // Anular un descuento devuelve ese saldo a la cuenta.
      ...(l.recomendacionId ? { recomendacionId: l.recomendacionId } : {}),
    }));
    const regime = original.vat_regime as VatRegime;
    const calculados = computeTotals([...reversal, ...body.lines], { defaultTaxRate: original.tax_rate, irpfRate: original.irpf_rate, regime });
    const totals = body.lines.length === 0 && previas.length > 0 ? totalesQueAnulan(cadena, calculados) : calculados;

    const refNote = `Rectifica la factura ${original.number ?? original.id}. Motivo: ${body.reason}`;
    const mention = legalMention(regime);
    const inv = createInvoice({
      workspace_id: original.workspace_id,
      period_start: original.period_start,
      period_end: original.period_end,
      // La operación es la de la factura que se corrige; el periodo del libro, el de esta (`diaDeImputacion`).
      operation_date: body.operationDate ?? original.operation_date ?? original.issued_at,
      status: 'draft',
      invoice_type: 'rectificativa',
      rectifies_invoice_id: original.id,
      rectify_reason: body.reason,
      rectify_cause: body.cause,
      currency: original.currency,
      subtotal_cents: totals.subtotal,
      tax_cents: totals.tax,
      tax_rate: original.tax_rate,
      tax_breakdown: JSON.stringify(totals.taxBreakdown),
      vat_regime: regime,
      legal_mentions: mention ? `${refNote} · ${mention}` : refNote,
      irpf_rate: totals.irpfRate,
      irpf_cents: totals.irpf,
      total_cents: totals.total,
      lines: JSON.stringify(totals.lines),
      plan_name: original.plan_name,
    });
    audit(req, 'invoice_rectified', { type: 'invoice', id: inv.id, detail: `rectifica ${original.number ?? original.id}` });
    anotarRebaja(req, nombreFactura(original), rebajaDeRectificativa(inv), { type: 'invoice', id: inv.id });
    reply.code(201);
    return { invoice: publicInvoice(inv) };
  });

  // Crea (o reutiliza) un enlace de pago con Stripe para la factura. Solo admin.
  // El cliente pide el suyo desde el Área de clientes (`routes/portal.ts`) con la
  // misma lógica (`enlaceStripeFactura`).
  app.post('/api/invoices/:id/stripe-link', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const inv = getInvoice(id);
    if (!inv) return reply.code(404).send({ error: 'Factura no encontrada' });
    // El enlace lo abre el cliente: si el Área de clientes tiene URL pública,
    // vuelve a sus facturas (como el que pide el portal), nunca al panel, que
    // le enseñaría el host de administración y el id interno de la cuenta.
    // La cabecera `Host` solo se usa cuando no hay URL configurada.
    const vueltaCliente = urlsDeVuelta(undefined, vueltaFacturasAreaClientes());
    const origin = `${req.protocol}://${req.headers.host}`;
    const r = await enlaceStripeFactura(inv, {
      successUrl: vueltaCliente?.successUrl ?? `${origin}/workspaces/${inv.workspace_id}?paid=1`,
      cancelUrl: vueltaCliente?.cancelUrl ?? `${origin}/workspaces/${inv.workspace_id}`,
      emitirBorrador: true,
      soloTarjeta: false,
      guardar: null,
      alRegistrar: (accion, detail) =>
        audit(req, accion === 'caducado' ? 'invoice_stripe_link_expired' : 'invoice_stripe_link', { type: 'invoice', id, detail }),
    });
    if (!r.ok) return reply.code(ESTADO_ADMIN_ENLACE[r.motivo]).send({ error: r.error });
    return r.reused ? { url: r.url, invoice: publicInvoice(r.invoice), reused: true } : { url: r.url, invoice: publicInvoice(r.invoice) };
  });
}
