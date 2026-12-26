/**
 * Cargo de la factura del mes en la tarjeta o en la cuenta que el cliente ha
 * autorizado para su cuota (Legal, 25-12-2026).
 *
 * El aviso previo es la propia factura: su correo dice el importe, el día y dónde
 * se carga, y el cargo espera 5 días desde que sale. Hasta que consta el envío, o si
 * vuelve sin entregar, no se cobra. Lo que decide aquí lo lee `cobroprevisto.ts`; el
 * cobro lo hace `cobrotarjeta.ts`, igual que el de una renovación anual.
 *
 * Todo lo que lleva la factura está autorizado, con dos condiciones: una renovación
 * anual necesita su aviso de 30 días, y una subida de la cuota, también. Lo que no conste
 * que el cliente ha aceptado se paga con el enlace: ante la duda, no se cobra.
 */
import { getBillingAutomation } from './billingsettings';
import { diaDeCobro } from './diacobro';
import { mismaAnualidad } from './cuotaanual';
import { stripeAdmiteCuenta } from './company';
import { DIAS_AVISO, avisosEnviados } from './cuotavigente';
import { getInvoice, getWorkspace, negocioAll, negocioGet, negocioRun, transaction, updateInvoice } from './db';
import { ultimoEnvio } from './correo';
import { pendienteDeFactura } from './saldofacturas';
import { TarjetaRow, cobroActivado, preciosAutorizados, tarjetaActiva } from './tarjetaguardada';
import type { InvoiceLine, InvoiceRow } from './types';
import { safeParse } from './util';

const HORA = 3_600_000;
const DAY = 86_400_000;
/** Días naturales entre el correo de la factura y el cargo (Legal, 25-12-2026). */
export const DIAS_AVISO_CUOTA = 5;
/** Al emitir, lo que se deja para que el correo salga sin tener que cambiar la fecha. */
const HOLGURA_MS = 6 * HORA;
/** Días desde la factura en que llega el cargo, para anunciar una renovación que va en ella. */
export const CARGO_TRAS_FACTURA_MS = DIAS_AVISO_CUOTA * DAY + HOLGURA_MS;
/** Lo que se retrasa un cargo para respetar los 30 días de una renovación. Más, se paga con el enlace. */
const RETRASO_MAX_DIAS = 20;

export interface CargoCuotaRow {
  invoice_id: string;
  workspace_id: string;
  tarjeta_id: string;
  importe_cents: number;
  cobrar_at: number;
  anunciado_at: number | null;
  correo_id: string | null;
  created_at: number;
}

export const cargoDeCuota = (invoiceId: string): CargoCuotaRow | null => negocioGet<CargoCuotaRow>('SELECT * FROM cargos_cuota WHERE invoice_id = ?', invoiceId) ?? null;

/** ¿Ha vuelto sin entregar el correo que anunciaba el cargo? */
export const anuncioDevuelto = (c: CargoCuotaRow): boolean => !!c.correo_id && !!negocioGet('SELECT 1 FROM mail_log WHERE id = ? AND devuelto_at IS NOT NULL', c.correo_id);

const lineasDe = (inv: Pick<InvoiceRow, 'lines'>): InvoiceLine[] => {
  const l = safeParse<InvoiceLine[]>(inv.lines, []);
  return Array.isArray(l) ? l : [];
};

/** La factura del mes de una cuenta: la genera el ciclo. La de un dominio va aparte, con su aviso de 30 días. */
export const esFacturaDelMes = (inv: Pick<InvoiceRow, 'origin' | 'invoice_type'>): boolean => inv.origin === 'cycle' && inv.invoice_type !== 'rectificativa';

/**
 * El último precio de esa cuota que ha aceptado el cliente: el de la última factura
 * del mes que ha pagado o, sin ninguna, el que tenía al dar el permiso, con su cantidad y su
 * descuento. Null: no consta, porque la cuota es posterior.
 */
function precioAceptado(inv: InvoiceRow, tarjeta: TarjetaRow, clave: string): number | null {
  for (const f of negocioAll<{ lines: string }>(
    "SELECT lines FROM workspace_invoices WHERE workspace_id = ? AND id <> ? AND origin = 'cycle' AND status = 'paid' ORDER BY period_end DESC LIMIT 12",
    inv.workspace_id,
    inv.id,
  )) {
    const l = lineasDe(f).find((x) => x.monthlyFee?.key === clave && !x.noAceptada);
    if (l) return l.monthlyFee!.cents;
  }
  return preciosAutorizados(tarjeta)[clave] ?? null;
}

/** Desde cuándo se puede cobrar cada renovación anual de la factura; null si alguna no se avisó nombrando esa tarjeta. */
function desdeAnuales(inv: InvoiceRow, tarjeta: TarjetaRow): number | null {
  const anuales = lineasDe(inv).filter((l) => l.annualFee);
  if (anuales.length === 0) return 0;
  const avisos = avisosEnviados(inv.workspace_id).filter((a) => a.tarjeta_id === tarjeta.id && a.cobrar_at !== null);
  let desde = 0;
  for (const l of anuales) {
    const a = avisos.find((x) => x.lineas.some((y) => y.subId === l.annualFee!.subscriptionId && mismaAnualidad(y.venceMs, l.annualFee!.dueAt)));
    if (!a) return null;
    desde = Math.max(desde, a.enviado_at + DIAS_AVISO * DAY, a.cobrar_at!);
  }
  return desde;
}

/**
 * Con el servicio suspendido por impago no se carga nada automáticamente: el cliente
 * decide si paga lo que debe, con el enlace o por transferencia, y al pagar se reactiva.
 * La cuenta sigue `active` durante la suspensión: su estado no basta.
 */
export const suspendidaPorImpago = (workspaceId: string): boolean => (getWorkspace(workspaceId)?.dunning_stage ?? 0) >= 2;
export const MOTIVO_SUSPENDIDA = 'el servicio está suspendido por impago';

/** Por qué esta factura no se puede cargar automáticamente, o null si se puede. */
export function motivoSinCargo(inv: InvoiceRow, tarjeta: TarjetaRow): string | null {
  if (!getBillingAutomation().monthlyAutopay || !cobroActivado(tarjeta)) return 'el cobro automático de las facturas está desactivado';
  if (!stripeAdmiteCuenta(inv.workspace_id)) return 'Stripe está en modo de prueba para esta cuenta';
  if (inv.currency.toUpperCase() !== 'EUR') return 'la factura no está en euros';
  if (suspendidaPorImpago(inv.workspace_id)) return MOTIVO_SUSPENDIDA;
  const lineas = lineasDe(inv);
  if (lineas.some((l) => l.kind === 'plan' && l.annualPlan)) return 'la factura lleva una anualidad del plan, que no se autorizó';
  const sinAceptar = lineas.find((l) => l.noAceptada);
  if (sinAceptar) return `no consta que el cliente haya aceptado «${sinAceptar.label}» o su importe`;
  for (const l of lineas) {
    if (!l.monthlyFee) continue;
    const aceptado = precioAceptado(inv, tarjeta, l.monthlyFee.key);
    if (aceptado === null) return `«${l.label}» se ha añadido después de autorizar el cobro`;
    if (l.monthlyFee.cents > aceptado) return `«${l.label}» ha subido de precio y no consta que se avisara con 30 días`;
  }
  if (desdeAnuales(inv, tarjeta) === null) return 'la factura lleva una renovación anual que no se avisó con 30 días';
  return null;
}

/**
 * Decide el día del cargo al emitir la factura y, si su correo tarda, otra vez antes de
 * enviarlo: lo que dice el correo es siempre lo que se cobra. La factura no vence antes
 * que el cargo. Devuelve si se va a cargar.
 */
export function prepararCargo(invoiceId: string, ahora = Date.now(), alEnviar = false): boolean {
  return transaction(() => {
    const inv = getInvoice(invoiceId);
    if (!inv || inv.status !== 'issued' || !esFacturaDelMes(inv)) return false;
    const previo = cargoDeCuota(inv.id);
    if (previo?.anunciado_at) return true;
    const quitar = (): false => {
      if (previo) negocioRun('DELETE FROM cargos_cuota WHERE invoice_id = ? AND anunciado_at IS NULL', inv.id);
      return false;
    };
    const tarjeta = tarjetaActiva(inv.workspace_id);
    const importe = pendienteDeFactura(inv);
    // Ya enviada sin anunciar el cargo: al cliente se le ha pedido que la pague.
    if (!tarjeta?.cuota || importe <= 0 || (!previo && inv.emailed_at) || motivoSinCargo(inv, tarjeta)) return quitar();
    const minimo = ahora + DIAS_AVISO_CUOTA * DAY;
    const conHolgura = diaDeCobro(minimo + (alEnviar ? HORA : HOLGURA_MS));
    const anuales = desdeAnuales(inv, tarjeta)!;
    if (anuales > conHolgura + RETRASO_MAX_DIAS * DAY) return quitar();
    const vale = previo && previo.tarjeta_id === tarjeta.id && previo.cobrar_at >= Math.max(minimo + (alEnviar ? HORA / 2 : 0), anuales);
    const cobrarAt = vale ? previo.cobrar_at : Math.max(conHolgura, anuales > 0 ? diaDeCobro(anuales) : 0);
    negocioRun(
      `INSERT INTO cargos_cuota (invoice_id, workspace_id, tarjeta_id, importe_cents, cobrar_at, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (invoice_id) DO UPDATE SET tarjeta_id = excluded.tarjeta_id, importe_cents = excluded.importe_cents, cobrar_at = excluded.cobrar_at`,
      inv.id,
      inv.workspace_id,
      tarjeta.id,
      importe,
      cobrarAt,
      Date.now(),
    );
    if (cobrarAt > (inv.due_at ?? 0)) updateInvoice(inv.id, { due_at: cobrarAt });
    return true;
  });
}

/** Ha salido el correo de la factura con ese cargo: desde aquí cuentan los 5 días. */
export function anotarAnuncio(invoiceId: string, cobrarAt: number, ahora = Date.now()): void {
  negocioRun(
    'UPDATE cargos_cuota SET anunciado_at = ?, correo_id = ? WHERE invoice_id = ? AND anunciado_at IS NULL AND cobrar_at = ?',
    ahora,
    ultimoEnvio(getInvoice(invoiceId)!.workspace_id, 'invoice'),
    invoiceId,
    cobrarAt,
  );
}
