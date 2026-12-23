import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { safeHref } from '../utils';
import { useSinGuardar } from './ajustes/PaginaPestanas';
import { Button, Chip, ConfirmModal, ErrorState, Skeleton, useToast } from './ui';

interface Web {
  id: string;
  name: string;
  domain: string;
  projectId: string;
  hasKey: boolean;
  listing: { url: string; chosenAt: number } | null;
}
interface Estado {
  usedToday: number;
  dailyLimit: number;
  sites: Web[];
}

const CLAVE = ['google-reviews'];

/** Las webs que muestran sus reseñas y la clave de Google Maps de cada una, que solo se escribe (docs/RESENAS-GOOGLE.md). */
export default function ResenasGoogleSettings() {
  const q = useQuery({ queryKey: CLAVE, queryFn: () => api.get<Estado>('/google-reviews') });
  if (q.isLoading) return <Skeleton className="h-24 w-full rounded-lg" />;
  if (!q.data) return <ErrorState compact title="No se ha podido cargar la configuración" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />;
  const { sites, usedToday, dailyLimit } = q.data;
  return (
    <div className="flex flex-col gap-3.5">
      {sites.length === 0 ? (
        <p className="text-sm text-subtle">Ninguna web tiene las reseñas activadas. Se activan en los ajustes de cada servicio.</p>
      ) : (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {sites.map((s) => (
            <FilaWeb key={s.id} web={s} />
          ))}
        </ul>
      )}
      <p className="text-xs text-subtle">
        Usos de hoy: <span className="tabular-nums text-sub">{usedToday}</span> de {dailyLimit}. Al llegar al límite, las webs muestran un enlace a Google.
      </p>
    </div>
  );
}

function FilaWeb({ web }: { web: Web }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [clave, setClave] = useState('');
  const [eliminar, setEliminar] = useState(false);
  useSinGuardar(!!clave.trim());
  const ruta = `/google-reviews/${web.id}/key`;
  const alGuardar = (texto: string) => (estado: Estado) => {
    queryClient.setQueryData(CLAVE, estado);
    setClave('');
    setEliminar(false);
    toast(texto, 'ok');
  };
  const onError = (err: Error) => toast(err.message, 'err');
  const guardar = useMutation({ mutationFn: () => api.put<Estado>(ruta, { key: clave.trim() }), onSuccess: alGuardar('Clave guardada'), onError });
  const quitar = useMutation({ mutationFn: () => api.del<Estado>(ruta), onSuccess: alGuardar('Clave eliminada'), onError });
  const ficha = safeHref(web.listing?.url);
  const nombre = web.domain || web.name;
  return (
    <li className="flex flex-col gap-2 px-3 py-2.5 text-xs">
      <ConfirmModal
        open={eliminar}
        onClose={() => setEliminar(false)}
        onConfirm={() => quitar.mutate()}
        loading={quitar.isPending}
        title="Eliminar la clave de Google Maps"
        message={`${nombre} dejará de mostrar las reseñas. El negocio elegido se conserva.`}
        confirmLabel="Eliminar clave"
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Link to={`/projects/${web.projectId}`} className="min-w-0 break-all text-sm text-txt hover:underline">
          {nombre}
        </Link>
        <Chip size="sm" tone={web.hasKey ? 'ok' : 'warn'} dot>
          {web.hasKey ? 'Con clave' : 'Sin clave'}
        </Chip>
        {ficha ? (
          <a href={ficha} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-acc-soft hover:underline">
            Ver el negocio en Google <ExternalLink size={11} aria-hidden />
          </a>
        ) : (
          <span className="text-subtle">El cliente todavía no ha elegido su negocio</span>
        )}
      </div>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (clave.trim()) guardar.mutate();
        }}
      >
        <input
          className="input min-w-0 flex-1 basis-48 font-mono text-xs"
          type="password"
          autoComplete="off"
          aria-label={`Clave de Google Maps de ${nombre}`}
          placeholder={web.hasKey ? '•••• (escribe para reemplazar)' : `Clave limitada a ${nombre}`}
          value={clave}
          onChange={(e) => setClave(e.target.value)}
        />
        <Button size="sm" type="submit" loading={guardar.isPending} disabled={!clave.trim()}>
          Guardar
        </Button>
        {web.hasKey && (
          <Button variant="ghost" size="sm" type="button" onClick={() => setEliminar(true)} className="text-err hover:bg-err/[.1]">
            Eliminar
          </Button>
        )}
      </form>
    </li>
  );
}
