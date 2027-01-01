import { lazy, memo, Suspense, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowUpRight, ExternalLink, Folder, Globe, Lock, Plus, RefreshCw, Rocket, Search, Unlock } from 'lucide-react';
import { api, listarProyectos } from '../api';
import { ModuleChip, moduleKind } from '../components/ModuleIcon';
import { Button, Chip, ConfirmModal, Field, Modal, Skeleton, StatusBadge, useToast } from '../components/ui';
import { useLatch } from '../hooks';
import { WebsiteEntry } from '../types';
import {
  avisoReinicio,
  cx,
  DEPLOY_STATUS_LABEL,
  DEPLOY_STATUS_TONE,
  EMPTY_LIST,
  isActiveDeploy,
  RespuestaParada,
  serviceStatus,
  timeAgo,
} from '../utils';

// El alta de una web estática (con el selector de repositorios de GitHub) solo se descarga al abrirla.
const AccesosAbiertos = lazy(() => import('../components/web-estatica/AccesosAbiertos'));
const NuevaWebEstatica = lazy(() => import('../components/web-estatica/NuevaWebEstatica'));

/**
 * Botón-icono de la tarjeta. En escritorio es discreto (p-1.5); en táctil crece
 * hasta 40px, que es lo mínimo que se acierta con el pulgar sin mirar.
 */
const ICON_BTN =
  'flex items-center justify-center rounded-lg p-1.5 leading-none text-subtle transition-colors hover:bg-surface2 hover:text-txt disabled:opacity-40 max-sm:h-10 max-sm:w-10 max-sm:p-0';

const SiteCard = memo(function SiteCard({
  site,
  tls,
  serverIp,
  onRestart,
  onDeploy,
  busy,
}: {
  site: WebsiteEntry;
  tls: boolean;
  serverIp: string | null;
  /* Reciben el sitio en vez de cerrar sobre él: así las funciones son las
     mismas en cada render y el memo de la tarjeta sirve de algo. */
  onRestart: (site: WebsiteEntry) => void;
  onDeploy: (site: WebsiteEntry) => void;
  busy: boolean;
}) {
  const navigate = useNavigate();
  const scheme = tls ? 'https' : 'http';
  const isRunning = site.state === 'running' || site.state === 'restarting';
  const estado = serviceStatus(site.state, { exitCode: site.exitCode, stoppedAt: site.stoppedAt });

  // Sin card-hover: la tarjeta entera no es pulsable —solo el logo, el nombre
  // y los dominios—, y encenderla al pasar prometía un clic que no existe.
  return (
    <div className="card flex flex-col p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <button onClick={() => navigate(`/projects/${site.projectId}?s=${site.id}`)} className="shrink-0" title="Abrir el servicio">
            <ModuleChip
              kind={moduleKind({ type: site.type, config: { image: site.image, staticSite: site.static === 'upload' ? {} : undefined } as any })}
              size={34}
              radius={9}
            />
          </button>
          <div className="min-w-0">
            <button
              onClick={() => navigate(`/projects/${site.projectId}?s=${site.id}`)}
              className="tap flex max-w-full items-center gap-1.5 text-left"
              title="Abrir el servicio"
            >
              <span className="truncate text-sm font-semibold">{site.name}</span>
              {site.alerts > 0 && (
                <StatusBadge
                  size="sm"
                  tone="err"
                  title={site.alerts === 1 ? '1 alerta abierta' : `${site.alerts} alertas abiertas`}
                  label={<><span className="tnum">{site.alerts}</span> {site.alerts === 1 ? 'alerta' : 'alertas'}</>}
                />
              )}
            </button>
            {/* El proyecto es un enlace propio: un salto directo a su canvas. */}
            <Link
              to={`/projects/${site.projectId}`}
              className="tap mt-0.5 flex max-w-full items-center gap-1 text-xs text-subtle transition-colors hover:text-sub"
              title={`Ir al proyecto «${site.projectName}»`}
            >
              <Folder size={10} className="shrink-0 opacity-70" />
              <span className="truncate">
                {site.projectName}
                {site.client ? ` · ${site.client}` : ''}
              </span>
            </Link>
          </div>
        </div>
        <StatusBadge tone={estado.tone} label={estado.label} pulse={estado.pulse} title={estado.detail} replicas={site.replicas} />
      </div>

      <div className="mt-3 flex min-h-[1.625rem] flex-wrap items-center gap-1.5">
        {site.domains.length === 0 && site.hostPort === null && site.extraPorts.length === 0 && (
          <span className="text-xs text-subtle">Sin dominio. Puedes añadirlo en los ajustes del servicio</span>
        )}
        {site.domains.map((d) => (
          <a
            key={d}
            href={`${scheme}://${d}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-surface px-1.5 py-0.5 text-xs text-sub transition-colors duration-[--dur-1] hover:border-line2 hover:text-txt"
            title={`Abrir ${scheme}://${d}`}
          >
            {tls ? <Lock size={10} className="shrink-0 text-ok" /> : <Unlock size={10} className="shrink-0 text-warn" />}
            <span className="truncate">{d}</span>
            <ExternalLink size={10} className="shrink-0 opacity-60" />
          </a>
        ))}
        {site.hostPort !== null && (
          <a
            href={`http://${serverIp || window.location.hostname}:${site.hostPort}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 rounded-md border border-line bg-surface px-1.5 py-0.5 font-mono text-xs text-sub transition-colors duration-[--dur-1] hover:border-line2 hover:text-txt"
            title="Puerto público del host"
          >
            :{site.hostPort}
            <ExternalLink size={10} className="shrink-0 opacity-60" />
          </a>
        )}
        {site.extraPorts.map((p) => (
          <span
            key={`${p.hostPort}/${p.protocol}`}
            className="inline-flex items-center rounded-md border border-line bg-surface px-1.5 py-0.5 font-mono text-xs text-sub"
            title="Puerto público adicional"
          >
            :{p.hostPort}/{p.protocol}
          </span>
        ))}
      </div>

      <div className="mt-auto flex items-center justify-between gap-2 pt-3">
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-sub">
          {site.lastDeploy ? (
            <>
              <StatusBadge
                size="sm"
                tone={DEPLOY_STATUS_TONE[site.lastDeploy.status]}
                label={DEPLOY_STATUS_LABEL[site.lastDeploy.status]}
                pulse={isActiveDeploy(site.lastDeploy.status)}
              />
              <span className="truncate">{timeAgo(site.lastDeploy.created_at)}</span>
            </>
          ) : (
            <StatusBadge size="sm" tone="neutral" label="Sin despliegues" />
          )}
        </span>
        {/* De lo inocuo a lo que cambia cosas: abrir, reiniciar, desplegar. */}
        <div className="flex shrink-0 items-center gap-1">
          <Link to={`/projects/${site.projectId}?s=${site.id}`} className={ICON_BTN} title="Abrir servicio" aria-label="Abrir servicio">
            <ArrowUpRight size={13} />
          </Link>
          {isRunning && (
            <button onClick={() => onRestart(site)} disabled={busy} className={ICON_BTN} title="Reiniciar" aria-label="Reiniciar">
              <RefreshCw size={13} className={cx(busy && 'animate-spin')} />
            </button>
          )}
          <button onClick={() => onDeploy(site)} disabled={busy} className={ICON_BTN} title="Desplegar" aria-label="Desplegar">
            <Rocket size={13} />
          </button>
        </div>
      </div>
    </div>
  );
});

export default function SitesPage() {
  const [text, setText] = useState('');
  const [onlyDomains, setOnlyDomains] = useState(false);
  const toast = useToast();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  // Alta de una web estática sin pasar antes por un proyecto: se elige aquí.
  const [nuevaWeb, setNuevaWeb] = useState(false);
  const nuevaWebMontada = useLatch(nuevaWeb);
  const [proyectoNuevaWeb, setProyectoNuevaWeb] = useState('');
  const [nuevaWebConDatos, setNuevaWebConDatos] = useState(false);
  const proyectos = useQuery({
    queryKey: ['projects'],
    queryFn: listarProyectos,
    staleTime: 30_000,
    enabled: nuevaWeb,
  });
  const listaProyectos = proyectos.data?.projects ?? EMPTY_LIST;
  const proyectoElegido = proyectoNuevaWeb || listaProyectos[0]?.id || '';

  const sites = useQuery({
    queryKey: ['websites'],
    queryFn: () => api.get<{ sites: WebsiteEntry[]; tls: boolean; serverIp: string | null }>('/websites'),
    refetchInterval: 8000,
  });

  // Ids con acción en curso: `mutation.variables` solo recuerda la última.
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const track = {
    onMutate: (serviceId: string) => setBusyIds((prev) => new Set(prev).add(serviceId)),
    onSettled: (_d: unknown, _e: unknown, serviceId: string) =>
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(serviceId);
        return next;
      }),
  };

  // Sitio pendiente de confirmar el reinicio (evita reinicios por un clic accidental).
  const [confirmRestart, setConfirmRestart] = useState<WebsiteEntry | null>(null);
  const restart = useMutation({
    mutationFn: (serviceId: string) => api.post<RespuestaParada>(`/services/${serviceId}/restart`),
    ...track,
    onSuccess: (data) => {
      setConfirmRestart(null);
      const aviso = avisoReinicio(data);
      toast(aviso.texto, aviso.tono);
      queryClient.invalidateQueries({ queryKey: ['websites'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Desplegar también se confirma: el icono va junto al de reiniciar y un clic de más lanza un build.
  const [confirmDeploy, setConfirmDeploy] = useState<WebsiteEntry | null>(null);
  const deploy = useMutation({
    mutationFn: (serviceId: string) => api.post(`/services/${serviceId}/deploy`),
    ...track,
    onSuccess: () => {
      setConfirmDeploy(null);
      toast('Despliegue iniciado', 'ok');
      // La tarjeta pinta el último despliegue: sin esto seguía diciendo
      // «Completado hace 3 días» hasta el siguiente sondeo.
      queryClient.invalidateQueries({ queryKey: ['websites'] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const all = sites.data?.sites ?? EMPTY_LIST;
  const filtered = useMemo(() => {
    const q = text.trim().toLowerCase();
    const list = all.filter((s) => {
      if (onlyDomains && s.domains.length === 0) return false;
      if (!q) return true;
      return `${s.name} ${s.projectName} ${s.client ?? ''} ${s.domains.join(' ')} ${s.image ?? ''} ${s.repoUrl ?? ''}`
        .toLowerCase()
        .includes(q);
    });
    /*
     * Lo que está caído sube arriba: a esta página se entra a comprobar que todo
     * responde, y un sitio caído en la cuarta fila del móvil no se ve. El resto
     * conserva el orden del servidor (con dominio primero, luego por nombre):
     * `sort` es estable, así que ordenar solo por «tiene problema» no lo rompe.
     * La entrada no trae si la parada fue manual, así que todo exited/dead
     * cuenta como problema (mejor un falso positivo que esconder una caída).
     */
    const problema = (s: WebsiteEntry) => (s.state === 'restarting' || serviceStatus(s.state, s).kind === 'down' ? 0 : 1);
    return [...list].sort((a, b) => problema(a) - problema(b));
  }, [all, text, onlyDomains]);

  const withDomain = all.filter((s) => s.domains.length > 0).length;
  const online = all.filter((s) => s.state === 'running').length;

  return (
    <div className="mx-auto max-w-[70rem] px-4 py-7 sm:px-8 sm:py-8">
      <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2.5 text-2xl font-semibold leading-[1.875rem]">
            <Globe size={22} className="text-acc-soft" /> Sitios web
          </h1>
          <p className="mt-1.5 text-sm text-sub">Sitios web y servicios accesibles desde fuera del servidor.</p>
        </div>
        {/* A 360px el buscador y el botón no caben en una fila: el campo ocupa todo el ancho y los botones bajan. */}
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <div className="relative w-full sm:w-auto">
            <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-subtle" />
            <input
              className="input w-full pl-8 sm:w-56"
              placeholder="Buscar servicio, dominio o proyecto"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </div>
          <Button
            variant={onlyDomains ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setOnlyDomains((v) => !v)}
            title="Mostrar solo servicios con dominio"
          >
            Con dominio
          </Button>
          <Button size="sm" onClick={() => setNuevaWeb(true)} title="Nueva web estática">
            <Plus size={13} /> Nueva web
          </Button>
          <Button size="sm" variant="ghost" onClick={() => navigate('/web')} title="Panel sencillo de las webs estáticas">
            Skyway Web
          </Button>
        </div>
      </div>

      {/* Los números como chips, igual que en Proyectos: se leen de un vistazo y no alargan la descripción. */}
      {sites.data && all.length > 0 && (
        <div className="-mt-2 mb-6 flex flex-wrap items-center gap-1.5">
          <StatusBadge tone={online === all.length ? 'ok' : 'warn'} label={<><span className="tnum font-semibold text-txt">{online}</span> en línea</>} />
          <Chip icon={<Globe size={11} aria-hidden />}>
            <span className="tnum font-semibold text-txt">{withDomain}</span> con dominio
          </Chip>
          {!sites.data.tls && withDomain > 0 && (
            <Link to="/settings#dominios-tls" title="Configurar el correo electrónico de Let's Encrypt en Ajustes">
              <StatusBadge tone="warn" label="TLS sin configurar" />
            </Link>
          )}
        </div>
      )}

      {sites.isLoading && (
        <div aria-busy className="grid grid-cols-[repeat(auto-fill,minmax(18.75rem,1fr))] gap-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-36 rounded-xl" />
          ))}
        </div>
      )}

      {sites.isError && !sites.data && (
        <div className="card flex flex-col items-center gap-3 py-14 text-center">
          <Globe size={22} className="text-warn" />
          <p className="max-w-sm text-sm text-sub">No se han podido cargar los servicios: {(sites.error as Error).message}</p>
          <Button variant="secondary" size="sm" onClick={() => sites.refetch()}>
            <RefreshCw size={13} /> Reintentar
          </Button>
        </div>
      )}

      {sites.data && all.length === 0 && (
        <div className="card flex flex-col items-center gap-3 py-16 text-center">
          {/* Globo en órbita vacía: dibujo propio, en el trazo de la casa. */}
          <svg width="120" height="72" viewBox="0 0 120 72" fill="none" aria-hidden className="text-line">
            <circle cx="60" cy="36" r="17" stroke="currentColor" strokeWidth="2" />
            <ellipse cx="60" cy="36" rx="7.5" ry="17" stroke="currentColor" strokeWidth="2" />
            <path d="M44 31h32M44 41h32" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            <ellipse cx="60" cy="38" rx="34" ry="11" stroke="currentColor" strokeWidth="1.5" strokeDasharray="4 5" />
            <circle cx="88" cy="30" r="2.5" fill="var(--color-acc)" />
            <circle cx="22" cy="14" r="1.3" fill="currentColor" />
            <circle cx="100" cy="58" r="1.3" fill="currentColor" />
          </svg>
          <p className="max-w-sm text-sm text-sub">Todavía no hay servicios accesibles desde fuera del servidor.</p>
          <Link to="/" className="text-xs font-semibold text-acc-soft hover:underline">
            Ir a proyectos
          </Link>
        </div>
      )}

      {filtered.length === 0 && all.length > 0 && (
        <p className="card px-4 py-10 text-center text-xs text-subtle">Ningún servicio coincide con el filtro.</p>
      )}

      <div className="grid grid-cols-[repeat(auto-fill,minmax(18.75rem,1fr))] gap-4">
        {filtered.map((s) => (
          <SiteCard
            key={s.id}
            site={s}
            tls={sites.data!.tls}
            serverIp={sites.data!.serverIp}
            onRestart={setConfirmRestart}
            onDeploy={setConfirmDeploy}
            busy={busyIds.has(s.id)}
          />
        ))}
      </div>

      <Suspense fallback={null}>
        <AccesosAbiertos />
      </Suspense>

      <Modal
        open={nuevaWeb}
        onClose={() => {
          setNuevaWeb(false);
          setNuevaWebConDatos(false);
        }}
        title="Nueva web estática"
        wide
        dirty={nuevaWebConDatos}
      >
        {proyectos.isLoading ? (
          <Skeleton className="h-40 w-full rounded-xl" />
        ) : listaProyectos.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <p className="max-w-sm text-sm text-sub">
              {proyectos.isError
                ? `No se han podido cargar los proyectos: ${(proyectos.error as Error).message}`
                : 'Crea primero un proyecto.'}
            </p>
            <Link to="/" className="text-xs font-semibold text-acc-soft hover:underline">
              Ir a proyectos
            </Link>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {listaProyectos.length > 1 && (
              <Field label="Proyecto">
                <select className="input" value={proyectoElegido} onChange={(e) => setProyectoNuevaWeb(e.target.value)}>
                  {listaProyectos.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                      {p.client ? ` · ${p.client}` : ''}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {nuevaWebMontada && proyectoElegido && (
              <Suspense fallback={<Skeleton className="h-40 w-full rounded-xl" />}>
                {/* La clave remonta el formulario al cambiar de proyecto: las cuentas de GitHub son las suyas. */}
                <NuevaWebEstatica
                  key={proyectoElegido}
                  projectId={proyectoElegido}
                  activo={nuevaWeb}
                  onDirty={setNuevaWebConDatos}
                  onCreated={(serviceId) => {
                    setNuevaWeb(false);
                    setNuevaWebConDatos(false);
                    queryClient.invalidateQueries({ queryKey: ['websites'] });
                    navigate(`/projects/${proyectoElegido}?s=${serviceId}`);
                  }}
                />
              </Suspense>
            )}
          </div>
        )}
      </Modal>

      <ConfirmModal
        open={confirmRestart !== null}
        onClose={() => setConfirmRestart(null)}
        onConfirm={() => confirmRestart && restart.mutate(confirmRestart.id)}
        loading={!!confirmRestart && busyIds.has(confirmRestart.id)}
        title={`Reiniciar «${confirmRestart?.name ?? ''}»`}
        message="El servicio dejará de responder durante unos segundos mientras se reinicia."
        confirmLabel="Reiniciar"
        confirmVariant="primary"
      />

      <ConfirmModal
        open={confirmDeploy !== null}
        onClose={() => setConfirmDeploy(null)}
        onConfirm={() => confirmDeploy && deploy.mutate(confirmDeploy.id)}
        loading={!!confirmDeploy && busyIds.has(confirmDeploy.id)}
        title={`Desplegar «${confirmDeploy?.name ?? ''}»`}
        message="Se compilará y publicará la versión actual del repositorio o de la imagen."
        confirmLabel="Desplegar"
        confirmVariant="primary"
      />
    </div>
  );
}
