import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api } from '../../api';
import { eurosTexto, fechaInput, parseEuros } from '../../negocio';
import { ConfirmModal, Field, useToast } from '../ui';
import { FacturaContable, clienteDe } from './contabilidad';
import { useRefrescarFacturas } from './datos';

/** Solo lo que el banco puede devolver: una factura pagada que no sea un abono ni se cobrara en efectivo. */
export const admiteCobroRetirado = (inv: FacturaContable): boolean =>
  inv.status === 'paid' && inv.invoice_type !== 'rectificativa' && inv.total_cents > 0 && !!inv.payment_method && inv.payment_method !== 'cash';

/**
 * «Registrar cobro retirado»: el banco ha devuelto al cliente el dinero de una
 * factura pagada y se le vuelve a pedir. El importe y la fecha se copian de Stripe
 * o del extracto; el servidor comprueba que sea el cobro entero.
 */
export function CobroRetirado({ inv, onClose, enviar }: { inv: FacturaContable; onClose: () => void; enviar: (inv: FacturaContable) => void }) {
  const toast = useToast();
  const refrescar = useRefrescarFacturas();
  const [importe, setImporte] = useState(eurosTexto(inv.total_cents));
  const [dia, setDia] = useState(fechaInput(Date.now()));
  const cents = parseEuros(importe);
  const conTarjeta = inv.payment_method === 'stripe' || inv.payment_method === 'card';

  const registrar = useMutation({
    mutationFn: () => api.post(`/invoices/${inv.id}/withdrawn-payment`, { reason: conTarjeta ? 'reclamacion' : 'transferencia_devuelta', amountCents: cents, withdrawnOn: dia }),
    onSuccess: () => {
      toast('Cobro retirado registrado. La factura vuelve a estar pendiente.', 'ok', { action: { label: 'Enviar al cliente', onClick: () => enviar(inv) } });
      void refrescar(inv.workspace_id);
      onClose();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const confirmar = () => {
    if (!cents) toast('Escribe el importe que ha retirado el banco.', 'err');
    else if (!dia) toast('Indica la fecha de la retirada.', 'err');
    else registrar.mutate();
  };

  return (
    <ConfirmModal
      open
      onClose={onClose}
      onConfirm={confirmar}
      title="Registrar cobro retirado"
      message={`Utiliza esta opción si el banco ha devuelto a ${clienteDe(inv)} ${conTarjeta ? 'el pago con tarjeta' : 'la transferencia'} de la factura ${inv.number ?? ''} y el servicio se ha prestado. La factura volverá a estar pendiente, con el mismo número y siete días para pagarla. Después, envía la factura al cliente por correo. Si el servicio se anula o cambia el precio, emite una factura rectificativa.${conTarjeta ? '' : ' No lo registres si se ha devuelto un pago repetido: la factura sigue cobrada.'}`}
      confirmLabel="Registrar cobro retirado"
      confirmVariant="primary"
      loading={registrar.isPending}
    >
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <Field label="Importe retirado (€)">
          <input className="input" inputMode="decimal" autoComplete="off" value={importe} onChange={(e) => setImporte(e.target.value)} />
        </Field>
        <Field label="Fecha de la retirada">
          <input type="date" className="input" value={dia} min={fechaInput(inv.paid_at ?? null)} max={fechaInput(Date.now())} onChange={(e) => setDia(e.target.value)} />
        </Field>
      </div>
    </ConfirmModal>
  );
}
