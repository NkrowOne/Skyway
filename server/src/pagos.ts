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

/** Apunta una función que se llamará cada vez que una factura pase a cobrada. */
export function alCobrarFactura(fn: Escucha): void {
  if (!escuchas.includes(fn)) escuchas.push(fn);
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
