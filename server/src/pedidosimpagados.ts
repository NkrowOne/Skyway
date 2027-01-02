/**
 * Pedidos aceptados que nadie paga. Las condiciones del presupuesto dicen que,
 * sin el pago, el pedido se cancela sin coste para el cliente: a los
 * `cancelUnpaidDays` días de aceptar se cancela y se avisa a la administración.
 *
 * Si no se están leyendo los ingresos del banco, espera: no consta un pago
 * porque nadie lo ha mirado. Solo toca los pedidos sin empezar: los que esperan al cobro o a iniciarse a mano. Nunca borra ni
 * anula una factura (eso se decide a mano) y nunca escribe al cliente.
 */
import { fireAlert, fireWorkspaceAlert } from './alerts';
import { auditSystem } from './audit';
import { lecturaDeCobros } from './cobroporconfirmar';
import { getInvoice, getWorkspace, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, transaction } from './db';
import { alCobrarFactura } from './pagos';
import { QuoteRow, acceptedContent, getQuoteSettings, paymentInstructions } from './quotes';
import { patronNumero, transferenciasAlDia } from './transferencias';
import { InvoiceRow } from './types';
import { id } from './util';

const DAY = 86_400_000;
const CLAVE_RETENIDOS = 'quotes:unpaid_held';

/** Alerta interna (`quote_…`: el cliente no la ve), en la cuenta si la hay. */
function alertar(q: QuoteRow, a: { severity: 'warning' | 'critical'; type: string; title: string; message: string; explanation: string; dedupeKey: string }): void {
  if (q.workspace_id && getWorkspace(q.workspace_id)) fireWorkspaceAlert({ ...a, workspaceId: q.workspace_id });
  else fireAlert(a);
}

/** ¿Ha entrado alguna transferencia que nombre el pedido o su factura, aunque no cuadre? */
function hayIngresoSinResolver(q: QuoteRow, inv: InvoiceRow | undefined): boolean {
  const patrones = [q.number, inv?.number ?? ''].map((n) => (n ? patronNumero(n) : null)).filter((p): p is RegExp => !!p);
  return negocioAll<{ referencia: string }>('SELECT referencia FROM qonto_ingresos WHERE procesado_en >= ?', q.accepted_at ?? 0).some((m) => {
    const texto = m.referencia.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
    return patrones.some((p) => p.test(texto));
  });
}

/** Un pedido con dinero en camino, o ya empezado, no se cancela solo. */
function sePuedeCancelar(q: QuoteRow): boolean {
  // También el de inicio manual: las condiciones cancelan cualquier pedido sin primer pago (Legal, 1-1-2027).
  if (acceptedContent(q).recurringStart === 'on_accept') return false;
  const pago = paymentInstructions(q);
  if (!pago || pago.paidAt || pago.amountCents <= 0) return false;
  const inv = q.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined;
  if (inv && (inv.status === 'paid' || inv.transfer_notified_at || inv.stripe_pending_session)) return false;
  return !hayIngresoSinResolver(q, inv);
}

/** Cancela los pedidos aceptados cuyo plazo de pago ha pasado. Nunca lanza. */
export function pedidosImpagadosTick(now = Date.now()): void {
  try {
    const dias = getQuoteSettings().cancelUnpaidDays;
    if (dias <= 0) return;
    const candidatos = negocioAll<QuoteRow>(
      `SELECT * FROM quotes WHERE status = 'accepted' AND paid_at IS NULL AND transfer_notified_at IS NULL
         AND recurring_activated_at IS NULL AND accepted_at IS NOT NULL AND accepted_at <= ?
       ORDER BY accepted_at ASC LIMIT 200`,
      now - dias * DAY,
    );
    if (!transferenciasAlDia(now)) {
      retener(candidatos.filter(sePuedeCancelar).length, 'la lectura de los ingresos de Qonto falla desde hace más de un día');
      return;
    }
    let sinStripe = 0;
    for (const q of candidatos) {
      try {
        if (!sePuedeCancelar(q)) continue;
        const inv = q.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined;
        // Pudo pagar con el servidor parado: se decide cuando se hayan leído los cobros.
        const lectura = lecturaDeCobros(inv ? [inv] : [], now);
        if (lectura === 'reciente') cancelar(q, dias, now);
        else if (lectura === 'parada') sinStripe++;
      } catch (err) {
        auditSystem('quote_unpaid_cancel_error', `${q.number}: ${err instanceof Error ? err.message.slice(0, 200) : 'error'}`, { type: 'quote', id: q.id });
      }
    }
    if (sinStripe) retener(sinStripe, 'Stripe no responde desde hace más de un día');
    else resolveAlertsByDedupe(CLAVE_RETENIDOS);
  } catch {
    /* aislado: no debe tumbar el resto del ciclo */
  }
}

/** Sin leer los cobros no se cancela nada: el cliente puede haber pagado ya. */
function retener(pedidos: number, motivo: string): void {
  if (!pedidos) return;
  fireAlert({
    severity: 'warning',
    type: 'quote_unpaid_held',
    title: 'Pedidos sin pagar pendientes de cancelar',
    message: `Hay ${pedidos} ${pedidos === 1 ? 'pedido' : 'pedidos'} con el plazo de pago vencido. No se ${pedidos === 1 ? 'cancela' : 'cancelan'} porque ${motivo}.`,
    explanation: 'Es posible que un cliente haya pagado y el cobro no figure. Revisa las conexiones con Qonto y con Stripe en Contabilidad → Ajustes. La cancelación continuará cuando se recuperen los datos de los cobros.',
    dedupeKey: CLAVE_RETENIDOS,
  });
}

function cancelar(q: QuoteRow, dias: number, now: number): void {
  const cancelado = transaction(() => {
    // Se repite la condición: un cobro o un aviso de transferencia siempre ganan.
    const hecho =
      negocioRun(
        `UPDATE quotes SET status = 'cancelled', cancelled_at = ?, updated_at = ?
          WHERE id = ? AND status = 'accepted' AND paid_at IS NULL AND transfer_notified_at IS NULL AND recurring_activated_at IS NULL`,
        now,
        now,
        q.id,
      ) === 1;
    if (hecho) {
      negocioRun(
        'INSERT INTO quote_events (id, quote_id, ts, type, actor, message, version) VALUES (?, ?, ?, ?, ?, ?, NULL)',
        id('qev'),
        q.id,
        now,
        'cancelled',
        'sistema',
        `Sin pago a los ${dias} días de la aceptación`,
      );
    }
    return hecho;
  });
  if (!cancelado) return;
  auditSystem('quote_unpaid_cancelled', `${q.number} (${dias} días sin pago)`, { type: 'quote', id: q.id });
  const inv = q.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined;
  const factura =
    inv?.status === 'issued'
      ? `La factura ${inv.number} sigue emitida y pendiente: hay que rectificarla. No se ha anulado de forma automática.`
      : inv?.status === 'draft'
        ? 'Queda el borrador de la factura del pedido: elimínalo si no se va a emitir.'
        : 'No había factura emitida.';
  alertar(q, {
    severity: inv?.status === 'issued' ? 'critical' : 'warning',
    type: 'quote_unpaid_cancelled',
    title: `Pedido cancelado por falta de pago: ${q.number}`,
    message: `${q.customer_name} aceptó el presupuesto hace ${dias} días y no consta el pago. No se ha activado ningún servicio.`,
    explanation: `${factura} El cliente no ha recibido ningún correo sobre la cancelación.`,
    dedupeKey: `quote:${q.id}:unpaid_cancelled`,
  });
}

// La factura de un pedido cancelado sigue pudiéndose pagar hasta que se rectifica.
alCobrarFactura((invoiceId) => {
  const q = negocioGet<QuoteRow>("SELECT * FROM quotes WHERE deposit_invoice_id = ? AND status = 'cancelled' LIMIT 1", invoiceId);
  if (!q) return;
  alertar(q, {
    severity: 'critical',
    type: 'quote_paid_after_cancel',
    title: `Cobro de un pedido cancelado: ${q.number}`,
    message: `Se ha cobrado la factura ${getInvoice(invoiceId)?.number ?? ''} de ${q.customer_name}, pero el pedido se canceló por falta de pago.`,
    explanation: 'No se ha activado ningún servicio. Acuerda con el cliente un presupuesto nuevo o la devolución del importe.',
    dedupeKey: `quote:${q.id}:paid_after_cancel`,
  });
});
