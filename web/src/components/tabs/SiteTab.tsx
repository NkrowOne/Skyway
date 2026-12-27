import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  Globe,
  Loader2,
  Rocket,
  TriangleAlert,
} from 'lucide-react';
import { api } from '../../api';
import { Deployment, Service, SiteState } from '../../types';
import { cx, fmtBytes } from '../../utils';
import AccesoWeb from '../web-estatica/AccesoWeb';
import OpcionesWeb from '../web-estatica/OpcionesWeb';
import GestorArchivos from '../archivos/GestorArchivos';
import { Button, ErrorState, Skeleton, useToast } from '../ui';

function Plegable({ titulo, resumen, children }: { titulo: string; resumen: string; children: React.ReactNode }) {
  return (
    <details className="animate-details group rounded-xl border border-line bg-surface">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3.5 py-3 text-sm transition-colors hover:text-txt">
        <ChevronRight size={13} className="shrink-0 text-subtle transition-transform group-open:rotate-90" />
        <span className="font-medium text-txt">{titulo}</span>
        <span className="min-w-0 flex-1 truncate text-xs text-subtle">{resumen}</span>
      </summary>
      <div className="details-body border-t border-line px-3.5 py-3.5">{children}</div>
    </details>
  );
}

/**
 * Pestaña «Web» de una web estática subida a Skyway: su contenido, cómo
 * publicarlo y cómo entregar el acceso. Soltar archivos los sube y publica la
 * web; los cambios menores (editar, mover, eliminar) quedan «sin publicar»
 * hasta pulsar «Publicar», para poder hacer varios seguidos.
 */
export default function SiteTab({
  service,
  domain,
  activeDeployment,
  lastDeployment,
  onVerPublicaciones,
  onChanged,
}: {
  service: Service;
  /** Dominio principal de la web, si tiene. */
  domain?: string;
  /** Publicación en curso, si la hay. */
  activeDeployment: Deployment | null;
  /** Último despliegue del servicio: si falló, los cambios siguen sin publicar y hay que decir por qué. */
  lastDeployment: Deployment | null;
  /** Abre la pestaña «Publicaciones», donde está el registro de cada una. */
  onVerPublicaciones: () => void;
  /** Algo ha cambiado fuera de esta pestaña (despliegues, ajustes): que el drawer recargue. */
  onChanged: () => void;
}) {
  const serviceId = service.id;
  const toast = useToast();
  const queryClient = useQueryClient();
  const estado = useQuery({
    queryKey: ['site', serviceId],
    queryFn: () => api.get<SiteState>(`/services/${serviceId}/site`),
    // Con una publicación en curso o programada, se consulta hasta que termine.
    refetchInterval: (q) => (activeDeployment || q.state.data?.scheduled ? 4000 : false),
  });
  const refrescar = () => queryClient.invalidateQueries({ queryKey: ['site', serviceId] });

  // Al terminar una publicación cambia «sin publicar»: se vuelve a leer.
  const enCurso = activeDeployment?.id ?? null;
  useEffect(() => {
    if (!enCurso) void queryClient.invalidateQueries({ queryKey: ['site', serviceId] });
  }, [enCurso, queryClient, serviceId]);

  const site = estado.data;
  const publicar = useMutation({
    mutationFn: () => api.post<{ deployment: Deployment | null }>(`/services/${serviceId}/site/publish`),
    onSuccess: () => {
      toast('Publicando…', 'ok');
      onChanged();
      void refrescar();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Los cambios de una tanda se publican una vez, poco después del último.
  const temporizador = useRef<ReturnType<typeof setTimeout> | null>(null);
  const trasCambio = (subida: boolean) => {
    void refrescar();
    if (!subida) return;
    if (temporizador.current) clearTimeout(temporizador.current);
    temporizador.current = setTimeout(() => publicar.mutate(), 1200);
  };

  if (estado.isLoading) {
    return (
      <div className="space-y-2.5 p-4 sm:px-5" aria-busy>
        <Skeleton className="h-14 w-full rounded-xl" />
        <Skeleton className="h-24 w-full rounded-xl" />
        <Skeleton className="h-40 w-full rounded-xl" />
      </div>
    );
  }
  if (!site) {
    return (
      <div className="p-5">
        <ErrorState
          title="No se ha podido cargar el contenido de la web"
          error={estado.error}
          onRetry={() => estado.refetch()}
          retrying={estado.isFetching}
        />
      </div>
    );
  }

  const vacia = site.files.length === 0;
  const publicando = !!activeDeployment || publicar.isPending;
  // La última publicación falló y lo que hay aquí sigue sin estar en línea.
  const fallida = !publicando && site.pending && lastDeployment?.status === 'failed';

  return (
    <div className="flex flex-col gap-3.5 p-4 sm:px-5">
      {/* Estado de la publicación: lo primero que se quiere saber al entrar. */}
      <div
        className={cx(
          'flex flex-col gap-2.5 rounded-xl border px-3.5 py-3 text-xs sm:flex-row sm:items-center sm:gap-3',
          publicando
            ? 'border-warn/35 bg-warn/[.07]'
            : fallida
              ? 'border-err/35 bg-err/[.07]'
              : site.pending && !vacia
                ? 'border-acc/35 bg-acc/[.09]'
                : 'border-line bg-surface2/60',
        )}
        role="status"
      >
        <span className="flex min-w-0 flex-1 items-start gap-2.5">
          {publicando ? (
            <Loader2 size={15} className="mt-px shrink-0 animate-spin text-info" aria-hidden />
          ) : fallida ? (
            <TriangleAlert size={15} className="mt-px shrink-0 text-err" aria-hidden />
          ) : site.pending ? (
            <Rocket size={15} className="mt-px shrink-0 text-acc-soft" aria-hidden />
          ) : (
            <CheckCircle2 size={15} className="mt-px shrink-0 text-ok" aria-hidden />
          )}
          <span className="min-w-0 leading-snug text-sub">
            {publicando ? (
              <span className="font-semibold text-txt">Publicando…</span>
            ) : site.scheduled ? (
              <>
                <span className="font-semibold text-txt">Cambios recibidos.</span> Publicación automática.
              </>
            ) : vacia && !site.published ? (
              <>
                <span className="font-semibold text-txt">Web sin contenido.</span> Sube tus archivos.
              </>
            ) : fallida ? (
              <>
                <span className="font-semibold text-err">La publicación ha fallado.</span>{' '}
                <button type="button" onClick={onVerPublicaciones} className="font-medium text-txt underline underline-offset-2">
                  Ver registro
                </button>
              </>
            ) : site.pending ? (
              <span className="font-semibold text-txt">Cambios sin publicar.</span>
            ) : (
              <span className="font-semibold text-txt">Web publicada.</span>
            )}
            {!domain && site.published && ' Añade un dominio en Ajustes.'}
          </span>
        </span>
        <span className="flex shrink-0 flex-wrap items-center gap-2">
          {domain && site.published && (
            <a
              href={`http://${domain}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-mini items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-xs text-sub hover:border-line2 hover:text-txt"
            >
              <Globe size={12} aria-hidden /> Ver la web <ExternalLink size={11} aria-hidden />
            </a>
          )}
          {site.pending && !publicando && !site.scheduled && !(vacia && !site.published) && (
            <Button size="sm" onClick={() => publicar.mutate()} loading={publicar.isPending}>
              <Rocket size={13} /> {fallida ? 'Volver a publicar' : 'Publicar'}
            </Button>
          )}
        </span>
      </div>

      <div>
        <GestorArchivos
          serviceId={serviceId}
          version={`${lastDeployment?.id ?? ''}:${site.clientChangedAt ?? ''}`}
          soloLectura={site.blocked}
          maxArchivo={site.limits.fileBytes}
          onCambio={trasCambio}
        />
        <p className="mt-2 flex flex-wrap items-center gap-x-3 text-xs text-subtle">
          <span>
            {fmtBytes(site.bytes)} de {fmtBytes(site.limits.siteBytes)}
          </span>
          <a href={`/api/services/${serviceId}/site/download`} className="underline underline-offset-2 hover:text-txt">
            Descargar toda la web (ZIP)
          </a>
        </p>
      </div>

      <Plegable
        titulo="Opciones de la web"
        resumen={[
          service.config.staticSite?.auth ? 'Protegida con contraseña' : 'Pública',
          service.config.staticSite?.spa ? 'una sola página' : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      >
        <OpcionesWeb
          service={service}
          onSaved={() => {
            onChanged();
            void refrescar();
          }}
        />
      </Plegable>

      <Plegable titulo="Acceso con credenciales" resumen={site.access ? `Usuario: ${site.access.username}` : 'Sin credenciales'}>
        <AccesoWeb serviceId={serviceId} site={site} onChanged={refrescar} />
      </Plegable>
    </div>
  );
}

