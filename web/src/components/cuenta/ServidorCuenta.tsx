import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Server } from 'lucide-react';
import { api } from '../../api';
import { ServidorResumen, servidoresDeCuenta } from '../../cuenta';
import { Button, ErrorState, Section, Skeleton, StatusBadge, useToast } from '../ui';

const TONO_SERVIDOR = { ok: 'ok', down: 'err', unknown: 'neutral' } as const;
const ESTADO_SERVIDOR = { ok: 'En línea', down: 'Sin respuesta', unknown: 'Sin comprobar' } as const;

/**
 * Servidor donde vive la cuenta (solo administración). Con un único servidor
 * no hay nada que elegir. `serverId`: el del detalle de la cuenta (`null` es
 * el local; `undefined`, que el detalle no lo trae).
 */
export function ServidorCuenta({ workspaceId, serverId }: { workspaceId: string; serverId: string | null | undefined }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: ['servers'], queryFn: () => api.get<{ servers: ServidorResumen[] }>('/servers'), staleTime: 60_000 });
  const servidores = useMemo(() => servidoresDeCuenta(q.data?.servers ?? []), [q.data?.servers]);
  const local = servidores.find((s) => s.isLocal);
  const inicial = serverId === undefined ? '' : (serverId ?? local?.id ?? '');
  const [actual, setActual] = useState(inicial);
  const [elegido, setElegido] = useState(inicial);
  useEffect(() => {
    setActual(inicial);
    setElegido(inicial);
  }, [inicial]);

  const guardar = useMutation({
    mutationFn: () => api.put<{ ok: boolean; serverId: string | null }>(`/workspaces/${workspaceId}/server`, { serverId: elegido || null }),
    onSuccess: (r) => {
      const nuevo = r.serverId ?? local?.id ?? '';
      setActual(nuevo);
      setElegido(nuevo);
      toast('Servidor de la cuenta actualizado', 'ok');
      queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
      queryClient.invalidateQueries({ queryKey: ['servers'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const seleccionado = servidores.find((s) => s.id === elegido);

  return (
    <Section title="Servidor" description="Dónde se despliegan los proyectos nuevos de la cuenta.">
      {q.isLoading ? (
        <Skeleton className="m-4 h-10" />
      ) : q.isError ? (
        <ErrorState compact title="No se han podido cargar los servidores" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : servidores.length <= 1 ? (
        <p className="flex items-center gap-2 px-4 py-3 text-sm text-sub">
          <Server size={14} className="shrink-0 text-subtle" aria-hidden />
          Este servidor{servidores[0] && servidores[0].name.trim().toLowerCase() !== 'este servidor' ? ` (${servidores[0].name})` : ''}
        </p>
      ) : (
        <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start">
          <label className="block min-w-0 flex-1">
            <span className="mb-1.5 block text-xs font-medium text-sub">Servidor asignado</span>
            <select className="input" value={elegido} onChange={(e) => setElegido(e.target.value)}>
              {elegido === '' && <option value="">Elige un servidor</option>}
              {servidores.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.isLocal && s.name.trim().toLowerCase() !== 'este servidor' ? ' (este servidor)' : ''}
                  {s.region ? ` · ${s.region}` : ''}
                </option>
              ))}
            </select>
            {seleccionado && (
              <span className="mt-1.5 block">
                <StatusBadge tone={TONO_SERVIDOR[seleccionado.status]} label={ESTADO_SERVIDOR[seleccionado.status]} />
              </span>
            )}
            {serverId === undefined && actual === '' && (
              <span className="mt-1 block text-xs text-subtle">No se conoce el servidor asignado ahora. Al guardar, la cuenta pasa al elegido.</span>
            )}
          </label>
          <Button onClick={() => guardar.mutate()} loading={guardar.isPending} disabled={!elegido || elegido === actual} className="sm:mt-[22px]">
            Guardar
          </Button>
        </div>
      )}
    </Section>
  );
}
