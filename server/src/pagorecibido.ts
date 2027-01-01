/**
 * Qué se cuenta cuando llega un pago.
 *
 * - A la administración, cuando el cobro de un presupuesto lo registra el sistema
 *   (tarjeta, o transferencia leída del banco): nadie lo ha visto. Quien lo
 *   registra a mano ya lo sabe.
 * - En «Pendiente», el trabajo pagado que Skyway no activa (una página más, una
 *   web a medida), lo registre quien lo registre: queda hasta que alguien
 *   resuelve su alerta.
 * - Al cliente, la confirmación con su factura (`billing.emailOnPaid`, apagado de
 *   fábrica: es un correo a un tercero). Quien paga por transferencia no tiene
 *   otra forma de saber que ha llegado.
 *
 * Todo se apunta en la transacción del cobro: un reinicio no lo pierde.
 */
import { fireWorkspaceAlert } from './alerts';
import { getBillingAutomation } from './billingsettings';
import { notifyAdmin } from './brandmail';
import { getInvoice, negocioGet } from './db';
import { LINEA_TRASLADO } from './nombrescatalogo';
import { alCobrarFactura, alCobrarPresupuesto } from './pagos';
import { parseProvision, provisioningLines } from './provision';
import { QuoteRow, acceptedContent, computeQuoteTotals, enlacePanel, fmtEur, getQuote, quienDetails } from './quotes';
import { programarConfirmacionPago } from './routes/billing';

/** Lo que se paga una vez y no tiene activación: alguien tiene que hacerlo. Un traslado de dominio tiene su propia fila en «Pendiente». */
function trabajoPorHacer(q: QuoteRow): string[] {
  const { lines } = acceptedContent(q);
  const automaticas = new Set(provisioningLines(lines));
  return lines.filter((l) => l.period === 'once' && l.unitCents > 0 && !automaticas.has(l) && !l.label.startsWith(LINEA_TRASLADO)).map((l) => l.label);
}

/** Aviso a la administración de un presupuesto cobrado sin que interviniera nadie. Nunca lanza. */
export function avisarPagoRecibido(q: QuoteRow, medio: 'tarjeta' | 'transferencia'): void {
  const c = acceptedContent(q);
  const inv = q.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined;
  if (!q.paid_at || (inv && inv.currency.toUpperCase() !== c.currency.toUpperCase())) return;
  const importe = fmtEur(computeQuoteTotals(c.lines, c.discountPct, c.depositPct, q.number).dueOnAccept.totalCents, q.currency);
  const factura = q.deposit_invoice_id ? getInvoice(q.deposit_invoice_id)?.number : null;
  const como = medio === 'tarjeta' ? 'con tarjeta' : 'por transferencia';
  const porHacer = trabajoPorHacer(q);
  void notifyAdmin({
    subject: `Pago recibido: ${q.number} · ${c.customerName}`,
    heading: 'Pago recibido',
    preheader: `${c.customerName} ha pagado ${importe}.`,
    paragraphs: [
      `El cliente ha pagado el presupuesto **${como}**. El cobro ya está registrado.`,
      ...(porHacer.length > 0 ? ['**Incluye trabajo que no se activa automáticamente.** Aparece en «Pendiente» hasta que resuelvas su alerta.'] : []),
    ],
    details: [
      ...quienDetails(c.customerName, q.workspace_id),
      { label: 'Presupuesto', value: `${q.number} · ${c.title}` },
      ...(factura ? [{ label: 'Factura', value: factura }] : []),
      { label: 'Importe', value: importe },
      ...(porHacer.length > 0 ? [{ label: 'Por hacer', value: porHacer.join(' · ').slice(0, 500) }] : []),
    ],
    action: enlacePanel('Abrir el presupuesto', `/quotes/${q.id}`),
    alertTitle: `Pago recibido: ${q.number}`,
    alertMessage: `${c.customerName} ha pagado ${importe} ${como}.`,
    workspaceId: q.workspace_id,
    type: 'quote_paid',
    dedupeKey: `quote:${q.id}:paid`,
  });
}

/** Presupuesto aceptado cuyo pago al aceptar es esta factura, si lo hay. */
export function presupuestoDeFactura(invoiceId: string): QuoteRow | undefined {
  return negocioGet<QuoteRow>("SELECT * FROM quotes WHERE deposit_invoice_id = ? AND status = 'accepted' LIMIT 1", invoiceId);
}

/** El alta de la web, la de la tienda y la del correo empiezan con un correo que ya confirma el pago y pide el dominio. */
function loConfirmaElAlta(q: QuoteRow): boolean {
  return provisioningLines(acceptedContent(q).lines).some((l) => ['web', 'tienda', 'mail'].includes(parseProvision(l.provision).kind));
}

alCobrarPresupuesto((quoteId) => {
  const q = getQuote(quoteId);
  const porHacer = q ? trabajoPorHacer(q) : [];
  if (!q?.workspace_id || porHacer.length === 0) return;
  fireWorkspaceAlert({
    severity: 'warning',
    workspaceId: q.workspace_id,
    type: 'trabajo_pagado',
    title: `Trabajo pagado pendiente: ${q.number}`,
    message: `${acceptedContent(q).customerName}: ${porHacer.join(' · ')}`.slice(0, 600),
    explanation: 'El presupuesto está cobrado e incluye trabajo que no se activa automáticamente. Marca la alerta como resuelta cuando esté entregado.',
    dedupeKey: `quote:${q.id}:trabajo`,
    // El correo del pago ya lo cuenta, y si no lo hay, el cobro lo ha registrado una persona.
    quiet: true,
  });
});

alCobrarFactura((invoiceId) => {
  const inv = getInvoice(invoiceId);
  if (!inv || inv.invoice_type === 'rectificativa' || inv.total_cents <= 0) return;
  const q = presupuestoDeFactura(invoiceId);
  if (q && inv.payment_method === 'stripe') avisarPagoRecibido(q, 'tarjeta');
  if (getBillingAutomation().emailOnPaid && !(q && loConfirmaElAlta(q))) programarConfirmacionPago(invoiceId);
});
