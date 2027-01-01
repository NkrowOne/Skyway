/**
 * ¿Se va a cobrar esta factura con la forma de pago guardada? Lo que decide aquí es lo
 * mismo que dice el correo de la factura, lo que ve el cliente, lo que espera la
 * regla de impago y lo que cobra `cobrotarjeta.ts`. No cobra nada.
 *
 * Solo se cobra lo que se avisó: cada línea es una anualidad con su aviso enviado
 * a esa misma tarjeta, dentro de lo que autorizó, y el importe no lo supera.
 * Cualquier otra cosa la paga el cliente.
 *
 * Con permiso para la cuota mensual, la factura del mes sigue sus propias reglas
 * (`cargocuota.ts`): el aviso es su correo.
 */
import { CargoCuotaRow, DIAS_AVISO_CUOTA, MOTIVO_SUSPENDIDA, anuncioDevuelto, cargoDeCuota, esFacturaDelMes, motivoSinCargo, suspendidaPorImpago } from './cargocuota';
import { stripeAdmiteCuenta } from './company';
import { mismaAnualidad } from './cuotaanual';
import { DIAS_AVISO, avisosEnviados, bajaDeCuentaPedida, dadaDeBaja } from './cuotavigente';
import { cobrosRetiradosDe } from './cobroretirado';
import { getWorkspace, negocioGet } from './db';
import { finDeContrato } from './legal';
import { pendienteDeFactura } from './saldofacturas';
import { TarjetaRow, cobroActivado, tarjetaActiva } from './tarjetaguardada';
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

const retener = (motivo: string, baja = false): Prevision => ({ estado: 'retenido', motivo, baja });

/** La factura del mes, con su cargo preparado al emitirla. */
function previsionDelMes(inv: InvoiceRow, cargo: CargoCuotaRow, tarjeta: TarjetaRow | null, lineas: InvoiceLine[], pendiente: number, ahora: number): Prevision {
  if (!tarjeta || tarjeta.id !== cargo.tarjeta_id) return retener('la forma de pago ha cambiado después de enviar la factura');
  if (lineas.some((l) => l.annualFee && dadaDeBaja(l.annualFee.subscriptionId, l.annualFee.dueAt))) return retener('hay una baja pedida o una cuota cancelada', true);
  if (bajaDeCuentaPedida(inv.workspace_id, ahora)) return retener('el cliente ha pedido la baja', true);
  const motivo = motivoSinCargo(inv, tarjeta);
  if (motivo) return retener(motivo);
  if (pendiente > cargo.importe_cents) return retener('el importe de la factura supera el que se avisó');
  if (anuncioDevuelto(cargo)) return retener('el correo con la factura ha vuelto sin entregar');
  const ws = getWorkspace(inv.workspace_id);
  if (!ws || finDeContrato(ws.id) !== null) return retener('el contrato de la cuenta ha terminado', true);
  if (ws.status !== 'active') return retener('la cuenta está suspendida');
  // Sin constancia del correo no hay aviso: los 5 días no han empezado.
  if (cargo.anunciado_at === null) {
    if (ahora > cargo.created_at + MARGEN_COBRO_DIAS * DAY) return retener('la factura no se ha podido enviar');
    return { estado: 'previsto', at: Math.max(cargo.cobrar_at, ahora + DIAS_AVISO_CUOTA * DAY), tarjeta };
  }
  const at = Math.max(cargo.cobrar_at, cargo.anunciado_at + DIAS_AVISO_CUOTA * DAY);
  if (ahora > at + MARGEN_COBRO_DIAS * DAY) return retener('han pasado más de 15 días desde la fecha avisada');
  return { estado: 'previsto', at, tarjeta };
}

/**
 * Null: no se anunció ningún cobro de esta factura, o ya se ha resuelto de otra forma.
 * `propio`: el intento a medias que se vuelve a comprobar antes de repetirlo.
 */
export function cobroPrevisto(inv: InvoiceRow, ahora = Date.now(), propio: CobroTarjetaRow | null = null): Prevision | null {
  if (inv.status !== 'issued' || inv.invoice_type === 'rectificativa') return null;
  const lineas = safeParse<InvoiceLine[]>(inv.lines, []);
  if (!Array.isArray(lineas)) return null;
  const cargo = esFacturaDelMes(inv) ? cargoDeCuota(inv.id) : null;
  const tarjeta = tarjetaActiva(inv.workspace_id);
  const delMes = !!cargo || (!!tarjeta?.cuota && esFacturaDelMes(inv));
  if (!delMes && (!tarjeta || !lineas.some((l) => l.annualFee))) return null;
  const cobro = cobroDeFactura(inv.id);
  if (cobro && cobro.id !== propio?.id) return null;
  const pendiente = pendienteDeFactura(inv);
  // Pagada, pagándose ahora mismo, o devuelta por el banco: no se cobra encima.
  if (pendiente <= 0 || inv.transfer_notified_at || (inv.stripe_pending_session && inv.stripe_pending_session !== propio?.id) || cobrosRetiradosDe(inv.id).length > 0) return null;
  if (delMes) return cargo ? previsionDelMes(inv, cargo, tarjeta, lineas, pendiente, ahora) : null;
  if (!tarjeta) return null;

  const avisos = avisosEnviados(inv.workspace_id).filter((a) => a.tarjeta_id && a.cobrar_at !== null);
  const anuales = lineas.filter((l) => l.annualFee);
  const avisadasEn = (deEsta: boolean) =>
    anuales.map((l) => {
      const aviso = avisos.find((a) => (a.tarjeta_id === tarjeta.id) === deEsta && a.lineas.some((x) => x.subId === l.annualFee!.subscriptionId && mismaAnualidad(x.venceMs, l.annualFee!.dueAt)));
      const linea = aviso?.lineas.find((x) => x.subId === l.annualFee!.subscriptionId && mismaAnualidad(x.venceMs, l.annualFee!.dueAt));
      return aviso && linea ? { aviso, linea } : null;
    });
  const cubiertas = avisadasEn(true);
  if (cubiertas.every((c) => c === null)) {
    // El aviso nombraba otra tarjeta y ya no hay tiempo para avisar de esta.
    return avisadasEn(false).some((c) => c !== null) ? retener('la tarjeta ha cambiado después del aviso') : null;
  }
  if (anuales.some((l) => dadaDeBaja(l.annualFee!.subscriptionId, l.annualFee!.dueAt))) return retener('hay una baja pedida o una cuota cancelada', true);
  if (tarjeta.solo_dominios && anuales.some((l) => !l.annualFee!.domain)) return retener('el cliente solo autorizó cobrar así sus dominios');
  if (cubiertas.includes(null)) return retener('la factura lleva una renovación que no se avisó');
  if (lineas.some((l) => !l.annualFee && l.kind !== 'discount')) return retener('la factura lleva conceptos que no son la renovación');
  if (!cobroActivado(tarjeta)) return retener('el cobro con la tarjeta guardada está desactivado');
  if (!stripeAdmiteCuenta(inv.workspace_id)) return retener('Stripe está en modo de prueba para esta cuenta');
  const ws = getWorkspace(inv.workspace_id);
  if (!ws || ws.status !== 'active' || finDeContrato(ws.id) !== null) return retener('el contrato de la cuenta ha terminado', true);
  if (suspendidaPorImpago(ws.id)) return retener(MOTIVO_SUSPENDIDA);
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
