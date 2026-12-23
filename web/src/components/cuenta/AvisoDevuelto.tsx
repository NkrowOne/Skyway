import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api } from '../../api';
import { Button, ConfirmModal, useToast } from '../ui';

/**
 * El cliente no tiene el aviso de impago, porque su correo lo ha devuelto o es un
 * buzón de la cuenta y está cerrado: la suspensión o el fin del contrato esperan
 * a que salga a otra dirección o a que alguien confirme que está avisado.
 * Confirmar pone fecha al paso siguiente, por eso se pregunta.
 */
export function AvisoDevuelto({ workspaceId, etapa, motivo, onChanged }: { workspaceId: string; etapa: number; motivo: 'devuelto' | 'buzon_cerrado'; onChanged: () => void }) {
  const [abierto, setAbierto] = useState(false);
  const toast = useToast();
  const confirmar = useMutation({
    mutationFn: () => api.post(`/workspaces/${workspaceId}/overdue-notice/confirm`),
    onSuccess: () => {
      toast('Confirmado: el cliente está avisado', 'ok');
      setAbierto(false);
      onChanged();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const suspendida = etapa >= 2;
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-err/40 bg-err/[.10] px-4 py-3 text-sm sm:flex-row sm:items-center sm:gap-5">
      <p className="min-w-0 flex-1 text-sub">
        <span className="font-semibold text-err">
          {motivo === 'devuelto' ? 'El correo del cliente ha devuelto el aviso de impago.' : 'El cliente no puede leer el aviso de impago: su correo es un buzón de la cuenta y está cerrado.'}
        </span>{' '}
        {etapa >= 3 ? '' : `${suspendida ? 'El fin del contrato' : 'La suspensión'} queda en espera. `}Cambia el correo de facturación y el aviso saldrá de nuevo.
      </p>
      <Button variant="secondary" size="sm" className="shrink-0 self-start sm:self-auto" onClick={() => setAbierto(true)}>
        Confirmar que está avisado
      </Button>
      <ConfirmModal
        open={abierto}
        onClose={() => setAbierto(false)}
        onConfirm={() => confirmar.mutate()}
        title="Confirmar que el cliente está avisado"
        message={
          etapa >= 3
            ? 'Confirma solo si el cliente ya sabe, por otra vía, que su contrato ha terminado y hasta cuándo puede pedir sus datos.'
            : `Confirma solo si el cliente ya conoce la deuda y la fecha por otra vía. Si no paga, ${
                suspendida ? 'el contrato podrá terminar a partir de 30 días' : 'el servicio podrá suspenderse a partir de 7 días'
              } desde hoy.`
        }
        confirmLabel="Confirmar"
        confirmVariant="primary"
        loading={confirmar.isPending}
      />
    </div>
  );
}
