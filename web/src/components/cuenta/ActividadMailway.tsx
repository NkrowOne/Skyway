import { useQuery } from '@tanstack/react-query';
import { History } from 'lucide-react';
import { api } from '../../api';
import { CorreoActividadEntrada, detalleMailway, etiquetaAccionMailway, mensajeErrorCorreo } from '../../cuenta';
import { cx, fmtDateTime } from '../../utils';
import { EmptyState, ErrorState, Section, Skeleton } from '../ui';

/** Lo que ha pasado en el cliente de correo de la cuenta, según Mailway (solo administración). */
export function ActividadMailway({ workspaceId }: { workspaceId: string }) {
  const q = useQuery({
    queryKey: ['ws-mail-activity', workspaceId],
    queryFn: () => api.get<{ entries: CorreoActividadEntrada[] }>(`/workspaces/${workspaceId}/mail/activity?limit=50`),
  });
  const entradas = q.data?.entries ?? [];
  return (
    <Section title="Actividad en Mailway" description="Las últimas 50 acciones del cliente de correo, también las hechas desde Mailway.">
      {q.isLoading ? (
        <div className="flex flex-col gap-2 p-4">
          <Skeleton className="h-9" />
          <Skeleton className="h-9" />
          <Skeleton className="h-9" />
        </div>
      ) : q.isError ? (
        <ErrorState compact title="No se ha podido cargar la actividad" error={mensajeErrorCorreo(q.error)} onRetry={() => q.refetch()} retrying={q.isFetching} />
      ) : entradas.length === 0 ? (
        <EmptyState compact icon={<History />} title="Sin actividad registrada" description="Aquí aparecerán las altas, cambios y bajas de buzones, alias y dominios." />
      ) : (
        <ol>
          {entradas.map((e, i) => {
            const detalle = detalleMailway(e.detail);
            return (
            <li key={e.id || `${e.ts}-${i}`} className={cx('flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-4 py-2.5', i > 0 && 'border-t border-line')}>
              <span className="w-28 shrink-0 tnum text-xs text-subtle">{e.ts ? fmtDateTime(e.ts) : '—'}</span>
              <div className="min-w-0 flex-1">
                <p className="text-sm">{etiquetaAccionMailway(e.action)}</p>
                {(detalle || e.actor) && <p className="break-words text-xs text-subtle">{[e.actor, detalle].filter(Boolean).join(' · ')}</p>}
              </div>
            </li>
            );
          })}
        </ol>
      )}
    </Section>
  );
}
