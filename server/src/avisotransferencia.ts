/**
 * El cliente indica que ya ha pagado una factura por transferencia: desde el
 * Área de clientes o desde WhatsApp. Solo se anota y se avisa a la
 * administración; la factura la da por cobrada quien comprueba el ingreso.
 */
import { notifyAdmin } from './brandmail';
import { markInvoiceTransferNotified, transaction } from './db';
import { fmtEur } from './quotes';
import { pendienteDeFactura } from './saldofacturas';
import { skywayPublicUrl } from './sso';
import { InvoiceRow, WorkspaceRow } from './types';

export interface OrigenAviso {
  /** «desde el Área de clientes», «por WhatsApp». */
  desde: string;
  /** Quién lo indica (correo de la persona o número enmascarado). */
  por: string;
  auditar: (numero: string) => void;
}

/** Anota el aviso (una sola vez por factura). La pertenencia la comprueba antes quien llama. */
export function avisarTransferencia(ws: WorkspaceRow, inv: InvoiceRow, o: OrigenAviso): { at: number; first: boolean } | 'cerrada' | 'sin_pendiente' {
  if (inv.transfer_notified_at) return { at: inv.transfer_notified_at, first: false };
  if (inv.status !== 'issued') return 'cerrada';
  const pendiente = pendienteDeFactura(inv);
  if (pendiente <= 0) return 'sin_pendiente';
  // La marca y el aviso se guardan juntos: al cliente ya no se le pide otra vez, así que nadie más lo diría.
  return transaction(() => {
    const m = markInvoiceTransferNotified(inv.id);
    if (!m.first) return m;
    const numero = inv.number ?? inv.id;
    const importe = fmtEur(pendiente, inv.currency);
    const panel = skywayPublicUrl();
    o.auditar(numero);
    void notifyAdmin({
      subject: `Transferencia notificada · factura ${numero}`,
      heading: 'El cliente indica que ha realizado la transferencia',
      preheader: `${ws.name} indica que ha pagado la factura ${numero} por transferencia.`,
      paragraphs: [`El cliente indica ${o.desde} que ha pagado la factura por transferencia. Comprueba el ingreso en el banco y marca la factura como cobrada.`],
      details: [
        { label: 'Cuenta', value: ws.name },
        { label: 'Notificado por', value: o.por },
        { label: 'Factura', value: numero },
        { label: 'Importe', value: importe },
      ],
      action: panel ? { label: 'Abrir la facturación de la cuenta', url: `${panel}/workspaces/${ws.id}?tab=facturacion` } : undefined,
      alertTitle: `Transferencia notificada: factura ${numero}`,
      alertMessage: `${ws.name} indica que ha pagado ${importe} por transferencia.`,
      workspaceId: ws.id,
      type: 'portal_invoice_transfer_notified',
      dedupeKey: `invoice:${inv.id}:transfer`,
    }).catch(() => undefined);
    return m;
  });
}
