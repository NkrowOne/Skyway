/**
 * ¿Se va a cobrar esta factura con la tarjeta guardada? Lo que decide aquí es lo
 * mismo que dice el correo de la factura, lo que ve el cliente, lo que espera la
 * regla de impago y lo que cobra `cobrotarjeta.ts`. No cobra nada.
 *
 * Solo se cobra lo que se avisó: cada línea es una anualidad con su aviso enviado
 * a esa misma tarjeta, dentro de lo que autorizó, y el importe no lo supera.
 * Cualquier otra cosa la paga el cliente.
 */
import { getBillingAutomation } from './billingsettings';
import { stripeAdmiteCuenta } from './company';
import { mismaAnualidad } from './cuotaanual';
import { DIAS_AVISO, avisosEnviados, dadaDeBaja } from './cuotavigente';
import { cobrosRetiradosDe } from './cobroretirado';
import { getWorkspace, negocioGet } from './db';
import { finDeContrato } from './legal';
import { pendienteDeFactura } from './saldofacturas';
import { TarjetaRow, tarjetaActiva } from './tarjetaguardada';
import type { InvoiceLine, InvoiceRow } from './types';
import { safeParse } from './util';

const DAY = 86_400_000;
/** Días tras la fecha anunciada en los que todavía se cobra (servidor parado, Stripe caído). */
const MARGEN_COBRO_DIAS = 15;
/** Tras un cobro que no ha salido, días que tiene el cliente para pagar antes de que cuente como impago. */
const PLAZO_TRAS_FALLO_DIAS = 7;

export interface CobroTarjetaRow {
  id: string;
  invoice_id: string;
  workspace_id: string;
  tarjeta_id: string | null;
  estado: 'en_curso' | 'cobrado' | 'rechazado' | 'confirmar' | 'retenido' | 'anulado';
  importe_cents: number;
  currency: string;
  payment_intent_id: string | null;
  motivo: string | null;
  cliente_por_avisar: number;
  cliente_intentos: number;
  cliente_avisado_at: number | null;
  created_at: number;
  updated_at: number;
}

export const cobroDeFactura = (invoiceId: string): CobroTarjetaRow | null =>
  negocioGet<CobroTarjetaRow>('SELECT * FROM cobros_tarjeta WHERE invoice_id = ?', invoiceId) ?? null;

export type Prevision = { estado: 'previsto'; at: number; tarjeta: TarjetaRow } | { estado: 'retenido'; motivo: string; /** Hay una baja de por medio: al cliente no se le pide el pago; lo mira una persona. */ baja: boolean };

/**
 * Null: no se anunció ningún cobro de esta factura, o ya se ha resuelto de otra forma.
 * `propio`: el intento a medias que se vuelve a comprobar antes de repetirlo.
 */
export function cobroPrevisto(inv: InvoiceRow, ahora = Date.now(), propio: CobroTarjetaRow | null = null): Prevision | null {
  if (inv.status !== 'issued' || inv.invoice_type === 'rectificativa') return null;
  const lineas = safeParse<InvoiceLine[]>(inv.lines, []);
  if (!Array.isArray(lineas) || !lineas.some((l) => l.annualFee)) return null;
  const tarjeta = tarjetaActiva(inv.workspace_id);
  const cobro = cobroDeFactura(inv.id);
  if (!tarjeta || (cobro && cobro.id !== propio?.id)) return null;
  const pendiente = pendienteDeFactura(inv);
  // Pagada, pagándose ahora mismo, o devuelta por el banco: no se cobra encima.
  if (pendiente <= 0 || inv.transfer_notified_at || (inv.stripe_pending_session && inv.stripe_pending_session !== propio?.id) || cobrosRetiradosDe(inv.id).length > 0) return null;

  const avisos = avisosEnviados(inv.workspace_id).filter((a) => a.tarjeta_id && a.cobrar_at !== null);
  const anuales = lineas.filter((l) => l.annualFee);
  const avisadasEn = (deEsta: boolean) =>
    anuales.map((l) => {
      const aviso = avisos.find((a) => (a.tarjeta_id === tarjeta.id) === deEsta && a.lineas.some((x) => x.subId === l.annualFee!.subscriptionId && mismaAnualidad(x.venceMs, l.annualFee!.dueAt)));
      const linea = aviso?.lineas.find((x) => x.subId === l.annualFee!.subscriptionId && mismaAnualidad(x.venceMs, l.annualFee!.dueAt));
      return aviso && linea ? { aviso, linea } : null;
    });
  const cubiertas = avisadasEn(true);
  const retener = (motivo: string, baja = false): Prevision => ({ estado: 'retenido', motivo, baja });
  if (cubiertas.every((c) => c === null)) {
    // El aviso nombraba otra tarjeta y ya no hay tiempo para avisar de esta.
    return avisadasEn(false).some((c) => c !== null) ? retener('la tarjeta ha cambiado después del aviso') : null;
  }
  if (anuales.some((l) => dadaDeBaja(l.annualFee!.subscriptionId, l.annualFee!.dueAt))) return retener('hay una baja pedida o una cuota cancelada', true);
  if (tarjeta.solo_dominios && anuales.some((l) => !l.annualFee!.domain)) return retener('el cliente solo autorizó cobrar así sus dominios');
  if (cubiertas.includes(null)) return retener('la factura lleva una renovación que no se avisó');
  if (lineas.some((l) => !l.annualFee && l.kind !== 'discount')) return retener('la factura lleva conceptos que no son la renovación');
  if (!getBillingAutomation().cardRenewal) return retener('el cobro con la tarjeta guardada está desactivado');
  if (!stripeAdmiteCuenta(inv.workspace_id)) return retener('Stripe está en modo de prueba para esta cuenta');
  const ws = getWorkspace(inv.workspace_id);
  if (!ws || ws.status !== 'active' || finDeContrato(ws.id) !== null) return retener('el contrato de la cuenta ha terminado', true);
  const avisado = cubiertas.reduce((s, c) => s + c!.linea.totalCents, 0);
  // Un céntimo por unidad: la factura redondea el IVA y el descuento de todas las líneas juntas.
  const redondeo = cubiertas.reduce((s, c) => s + Math.max(1, Math.ceil(c!.linea.qty)), 0);
  if (pendiente > avisado + redondeo) return retener('el importe de la factura supera el que se avisó');
  const at = Math.max(...cubiertas.map((c) => Math.max(c!.aviso.cobrar_at!, c!.aviso.enviado_at + DIAS_AVISO * DAY)));
  if (ahora > at + MARGEN_COBRO_DIAS * DAY) return retener('han pasado más de 15 días desde la fecha avisada');
  return { estado: 'previsto', at, tarjeta };
}

/** ¿Espera la regla de impago? Sí hasta que se cobre, y unos días más si el cobro no ha salido. */
export function esperaCobroConTarjeta(inv: InvoiceRow, ahora = Date.now()): boolean {
  const c = cobroDeFactura(inv.id);
  if (c?.estado === 'en_curso') return true;
  if (c && c.estado !== 'anulado') return ahora < (c.cliente_avisado_at ?? c.updated_at) + PLAZO_TRAS_FALLO_DIAS * DAY;
  return cobroPrevisto(inv, ahora)?.estado === 'previsto';
}
