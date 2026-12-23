/**
 * Lo que queda por cobrar y por devolver de cada factura, contando sus
 * rectificativas. Es la única cuenta de «pendiente» de la empresa: la usan
 * Contabilidad y el resumen del panel de Nubimio, para que digan lo mismo.
 *
 * Reglas (Finanzas, 22-12-2026):
 * - Una factura emitida sin pagar debe su total más el de sus rectificativas;
 *   si no queda nada, ni se cuenta ni vence.
 * - La rectificativa negativa de una factura ya pagada es dinero por devolver a
 *   ese cliente: nunca resta de lo que deben los demás.
 * - Una diferencia a favor de la empresa sobre una factura que ya no está
 *   pendiente se cobra aparte, con su propio vencimiento.
 */
import { getInvoice, listRectificationsOf } from './db';
import type { InvoiceRow } from './types';

type Factura = Pick<InvoiceRow, 'id' | 'status' | 'invoice_type' | 'rectifies_invoice_id' | 'total_cents'>;

export interface SaldosDeFacturas {
  /** Céntimos por cobrar, siempre positivos, por id de factura. */
  porCobrar: Map<string, number>;
  /** Céntimos por devolver, siempre positivos, por id de rectificativa. */
  porDevolver: Map<string, number>;
}

/** `facturas` tiene que traer todos los estados: con una lista ya filtrada faltarían originales. */
export function saldosDeFacturas(facturas: readonly Factura[]): SaldosDeFacturas {
  const porCobrar = new Map<string, number>();
  const porDevolver = new Map<string, number>();
  const porId = new Map(facturas.map((f) => [f.id, f]));
  const ajustes = new Map<string, number>();

  for (const f of facturas) {
    if (f.invoice_type !== 'rectificativa') continue;
    const original = f.rectifies_invoice_id ? porId.get(f.rectifies_invoice_id) : undefined;
    if (original?.status === 'issued') {
      // Un abono marcado como pagado sigue rebajando la deuda; una diferencia a
      // favor ya pagada está cobrada y no se vuelve a pedir.
      if (f.status === 'issued' || (f.status === 'paid' && f.total_cents < 0)) {
        ajustes.set(original.id, (ajustes.get(original.id) ?? 0) + f.total_cents);
      }
    } else if (f.status === 'issued') {
      if (f.total_cents > 0) porCobrar.set(f.id, f.total_cents);
      else if (f.total_cents < 0 && original?.status === 'paid') porDevolver.set(f.id, -f.total_cents);
    }
  }
  for (const f of facturas) {
    if (f.invoice_type === 'rectificativa' || f.status !== 'issued') continue;
    const saldo = f.total_cents + (ajustes.get(f.id) ?? 0);
    if (saldo > 0) porCobrar.set(f.id, saldo);
  }
  return { porCobrar, porDevolver };
}

/**
 * Lo que queda por cobrar de UNA factura emitida, en céntimos (0: nada que
 * pagar). Es lo que se pide al cliente, lo que cobra Stripe y lo que tiene que
 * sumar una transferencia: nunca `total_cents`, que no cambia al rectificarla.
 */
export function pendienteDeFactura(inv: InvoiceRow): number {
  if (inv.status !== 'issued') return 0;
  const original = inv.rectifies_invoice_id ? getInvoice(inv.rectifies_invoice_id) : inv;
  if (!original) return Math.max(0, inv.total_cents);
  return saldosDeFacturas([original, ...listRectificationsOf(original.id)]).porCobrar.get(inv.id) ?? 0;
}
