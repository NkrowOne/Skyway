import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { fmtDateTime } from '../../utils';
import { Button, ConfirmModal, ErrorState, Skeleton, StatusBadge, useToast } from '../ui';

interface EnvioComercial {
  detenido: boolean;
  paradas: { id: string; texto: string; desde: number; hasta: number | null }[];
  servidores: Record<string, { puede: boolean }>;
}

const CLAVE = ['envio-comercial'];

/**
 * El envío de propuestas a negocios: si está detenido, por qué, y el botón para
 * detenerlo aunque la web no funcione. Reanudarlo, con su explicación y sus
 * conformidades, está en el panel de Nubimio.
 */
export function CorreosNegocios({ web }: { web?: string }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [deteniendo, setDeteniendo] = useState(false);
  const q = useQuery({ queryKey: CLAVE, queryFn: () => api.get<EnvioComercial>('/captacion-admin/envio') });
  const detener = useMutation({
    mutationFn: () => api.post('/captacion/envio/detener', { causa: 'otra' }),
    onSuccess: () => {
      setDeteniendo(false);
      toast('Envío detenido', 'ok');
      void queryClient.invalidateQueries({ queryKey: CLAVE });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const d = q.data;
  const envia = d && Object.values(d.servidores).some((s) => s.puede);
  return (
    <section id="envio-comercial" className="card scroll-mt-20">
      <div className="border-b border-line px-4 py-3">
        <h2 className="flex flex-wrap items-center gap-2 text-base font-semibold">
          Correos a negocios
          {d && <StatusBadge tone={d.detenido ? 'err' : envia ? 'ok' : 'neutral'} label={d.detenido ? 'Detenido' : envia ? 'En marcha' : 'Sin envíos hoy'} />}
        </h2>
        <p className="mt-0.5 text-xs leading-5 text-subtle">El envío de propuestas. No afecta al correo de los clientes.</p>
      </div>
      {q.isError ? (
        <ErrorState compact title="No se ha podido cargar el envío" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : !d ? (
        <div className="p-4" aria-busy>
          <Skeleton className="h-10 w-full" />
        </div>
      ) : (
        <div className="flex flex-col gap-3 px-4 py-3">
          {d.paradas.length > 0 && (
            <ul className="flex flex-col gap-2 text-sm">
              {d.paradas.map((p) => (
                <li key={p.id}>
                  <span className="font-medium">{p.texto}</span>
                  <span className="block text-xs text-subtle">
                    Desde el {fmtDateTime(p.desde)}
                    {p.hasta !== null && `, hasta el ${fmtDateTime(p.hasta)}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            {web && (
              <a className="inline-flex items-center rounded-lg border border-line bg-surface2 px-3 py-1.5 text-xs font-semibold text-txt hover:border-line2 hover:bg-surface3" href={`${web}/panel/captacion/envio`} target="_blank" rel="noreferrer">
                {d.detenido ? 'Reanudar en el panel de Nubimio' : 'Abrir en el panel de Nubimio'}
              </a>
            )}
            {!d.detenido && (
              <Button type="button" size="sm" variant="danger" onClick={() => setDeteniendo(true)}>
                Detener el envío
              </Button>
            )}
          </div>
        </div>
      )}
      <ConfirmModal
        open={deteniendo}
        onClose={() => setDeteniendo(false)}
        onConfirm={() => detener.mutate()}
        title="Detener los correos a negocios"
        message="No se enviará ninguna propuesta desde ningún servidor hasta que una persona reanude el envío."
        confirmLabel="Detener el envío"
        loading={detener.isPending}
      />
    </section>
  );
}
