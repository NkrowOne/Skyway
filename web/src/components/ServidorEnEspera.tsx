import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ServerOff } from 'lucide-react';
import { api } from '../api';
import { SystemInfo } from '../types';
import { Button, ConfirmModal, ErrorState, Modal, Spinner, useToast } from './ui';

type Espera = NonNullable<SystemInfo['espera']>;

interface EstadoEspera {
  dominio: string | null;
  atiende: { quien: 'este' | 'otro' | 'desconocido' | 'sin_nombre' };
  impedimento: { code: string; error: string } | null;
}

const MOTIVO: Record<Espera['motivo'], string> = {
  restauracion: 'Restaurado desde una copia.',
  mudanza: 'Cerrado por el traslado a otro servidor.',
  otro_servidor: 'El dominio del panel apunta a otro servidor.',
};

/**
 * Barra fija mientras el servidor está en espera: no cobra, no factura y no
 * envía correos hasta que un administrador lo activa. El servidor vuelve a
 * comprobar por su cuenta que el dominio del panel llega aquí.
 */
export default function ServidorEnEspera({ espera, isAdmin }: { espera: Espera; isAdmin: boolean }) {
  const [abierto, setAbierto] = useState(false);

  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-warn/30 bg-warn/10 px-4 py-2 text-xs text-warn">
      <ServerOff size={14} aria-hidden className="shrink-0" />
      {isAdmin ? (
        <>
          <p className="min-w-0 flex-1 basis-64">
            <strong className="font-semibold">Servidor en espera.</strong> {MOTIVO[espera.motivo]} Los cobros, las facturas, las renovaciones y los
            correos están detenidos.
          </p>
          <Button size="sm" variant="outline" onClick={() => setAbierto(true)}>
            Activar este servidor
          </Button>
          {abierto && <Activar onClose={() => setAbierto(false)} />}
        </>
      ) : (
        <p className="min-w-0 flex-1">Cambio de servidor en curso. Puedes consultar el panel, pero por ahora no se guardan los cambios.</p>
      )}
    </div>
  );
}

function Activar({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const estado = useQuery({ queryKey: ['espera'], queryFn: () => api.get<EstadoEspera>('/espera'), gcTime: 0, retry: false });
  const activar = useMutation({
    mutationFn: (sinComprobar: boolean) => api.post('/espera/activar', { sinComprobar }),
    onSuccess: () => {
      toast('Servidor activado', 'ok');
      queryClient.invalidateQueries({ queryKey: ['system'] });
      onClose();
    },
    onError: (err: Error) => {
      toast(err.message, 'err');
      void estado.refetch();
    },
  });

  const titulo = 'Activar este servidor';
  const datos = estado.data;
  if (datos && datos.atiende.quien !== 'otro' && !estado.isFetching) {
    const comprobado = datos.atiende.quien === 'este';
    return (
      <ConfirmModal
        open
        onClose={onClose}
        onConfirm={() => activar.mutate(!comprobado)}
        loading={activar.isPending}
        title={titulo}
        message={
          comprobado
            ? `El dominio ${datos.dominio} ya apunta a este servidor. Al activarlo, se reanudan los cobros, las facturas, las renovaciones y los correos a clientes.`
            : (datos.impedimento?.error ?? 'Activa este servidor solo si el anterior está apagado.')
        }
        confirmLabel="Activar servidor"
        confirmVariant={comprobado ? 'primary' : 'danger'}
        typeToConfirm={comprobado ? undefined : 'activar'}
        typeToConfirmIgnoreCase
      />
    );
  }
  return (
    <Modal open onClose={onClose} title={titulo}>
      {estado.isError ? (
        <ErrorState compact title="No se ha podido comprobar el servidor" error={estado.error} onRetry={() => estado.refetch()} retrying={estado.isFetching} />
      ) : estado.isFetching ? (
        <Spinner label="Comprobando qué servidor atiende el panel…" />
      ) : (
        <p className="text-sm text-sub">{datos?.impedimento?.error}</p>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          Cerrar
        </Button>
        <Button onClick={() => estado.refetch()} loading={estado.isFetching}>
          Volver a comprobar
        </Button>
      </div>
    </Modal>
  );
}
