import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Trash2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { safeHref } from '../utils';
import { Button, Chip, ConfirmModal, ErrorState, Field, Skeleton, useToast } from './ui';

interface Estado {
  configured: boolean;
  unreadable: boolean;
  usedToday: number;
  dailyLimit: number;
  sites: { id: string; name: string; domain: string; projectId: string; listing: { url: string; chosenAt: number } | null }[];
}

/** Clave de Google Maps (solo se escribe) y las webs que muestran sus reseñas (docs/RESENAS-GOOGLE.md). */
export default function ResenasGoogleSettings() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [clave, setClave] = useState('');
  const [eliminar, setEliminar] = useState(false);
  const q = useQuery({ queryKey: ['google-reviews'], queryFn: () => api.get<Estado>('/google-reviews') });
  const alGuardar = (texto: string) => (estado: Estado) => {
    queryClient.setQueryData(['google-reviews'], estado);
    setClave('');
    setEliminar(false);
    toast(texto, 'ok');
  };
  const onError = (err: Error) => toast(err.message, 'err');
  const guardar = useMutation({ mutationFn: () => api.put<Estado>('/google-reviews/key', { key: clave.trim() }), onSuccess: alGuardar('Clave guardada'), onError });
  const quitar = useMutation({ mutationFn: () => api.del<Estado>('/google-reviews/key'), onSuccess: alGuardar('Clave eliminada'), onError });

  if (q.isLoading) return <Skeleton className="h-32 w-full rounded-lg" />;
  if (!q.data) return <ErrorState compact title="No se ha podido cargar la configuración" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />;
  const e = q.data;
  return (
    <div className="flex flex-col gap-3.5">
      <ConfirmModal
        open={eliminar}
        onClose={() => setEliminar(false)}
        onConfirm={() => quitar.mutate()}
        loading={quitar.isPending}
        title="Eliminar la clave de Google Maps"
        message="Las webs dejarán de mostrar las reseñas. El negocio elegido por cada cliente se conserva."
        confirmLabel="Eliminar clave"
      />
      <Field
        label={
          <span className="flex flex-wrap items-center gap-1.5">
            Clave de Google Maps
            {e.configured && <Chip size="sm" tone="ok" dot>Guardada</Chip>}
            {e.unreadable && <Chip size="sm" tone="err" dot>No se puede leer: guárdala de nuevo</Chip>}
          </span>
        }
        hint="En Google, limítala a los dominios de las webs y a Places UI Kit y Maps JavaScript."
      >
        <input
          className="input font-mono text-xs"
          type="password"
          autoComplete="off"
          placeholder={e.configured ? '•••• (escribe para reemplazar)' : 'AIza…'}
          value={clave}
          onChange={(ev) => setClave(ev.target.value)}
        />
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => guardar.mutate()} loading={guardar.isPending} disabled={!clave.trim()}>
          Guardar
        </Button>
        {(e.configured || e.unreadable) && (
          <Button variant="ghost" size="sm" onClick={() => setEliminar(true)} className="text-err hover:bg-err/[.1]">
            <Trash2 size={13} /> Eliminar clave
          </Button>
        )}
      </div>
      <p className="border-t border-line pt-3 text-xs text-subtle">
        Usos de hoy: <span className="tabular-nums text-sub">{e.usedToday}</span> de {e.dailyLimit}. Al llegar al límite, las webs muestran un enlace a Google.
      </p>
      {e.sites.length > 0 && (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {e.sites.map((s) => {
            const ficha = safeHref(s.listing?.url);
            return (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2 text-xs">
                <Link to={`/projects/${s.projectId}`} className="min-w-0 break-all text-txt hover:underline">
                  {s.domain || s.name}
                </Link>
                {ficha ? (
                  <a href={ficha} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-acc-soft hover:underline">
                    Ver en Google <ExternalLink size={11} aria-hidden />
                  </a>
                ) : (
                  <span className="text-subtle">Sin negocio elegido</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
