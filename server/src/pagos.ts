/**
 * Aviso de «factura cobrada».
 *
 * La facturación (`routes/billing.ts`) no puede importar `quotes.ts`, que ya
 * importa de ella. Quien necesita reaccionar a un cobro (los presupuestos que
 * inician los servicios «al cobrar») se apunta aquí, y la facturación avisa sin
 * saber quién escucha. Vale para cualquier vía de cobro: marcar la factura como
 * pagada en el panel, registrar el cobro del presupuesto o el pago por Stripe.
 */
type Escucha = (invoiceId: string) => void;

const escuchas: Escucha[] = [];
const escuchasEmision: Escucha[] = [];

/** Apunta una función que se llamará cada vez que una factura pase a cobrada. */
export function alCobrarFactura(fn: Escucha): void {
  if (!escuchas.includes(fn)) escuchas.push(fn);
}

/** Apunta una función que se llamará cada vez que un borrador pase a emitido sin cobrar. */
export function alEmitirFactura(fn: Escucha): void {
  if (!escuchasEmision.includes(fn)) escuchasEmision.push(fn);
}

/** Avisa de una emisión ya guardada. Un fallo de quien escucha nunca deshace la emisión. */
export function facturaEmitida(invoiceId: string): void {
  for (const fn of escuchasEmision) {
    try {
      fn(invoiceId);
    } catch {
      /* aislado: la factura ya está emitida */
    }
  }
}

/** Avisa de un cobro ya guardado. Un fallo de quien escucha nunca rompe el cobro. */
export function facturaCobrada(invoiceId: string): void {
  for (const fn of escuchas) {
    try {
      fn(invoiceId);
    } catch {
      /* aislado: el cobro ya está registrado */
    }
  }
}
