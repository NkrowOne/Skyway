import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, usePrefetchQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeftRight, BellRing, Database, FileText, KeyRound, Layers, Mail, MoreHorizontal, Pencil, Plus, RefreshCw, Search, Signal, Sparkles, Trash2, X } from 'lucide-react';
import { ApiError, api, openStream } from '../api';
import { consultaDominios, useLatch, usePresence } from '../hooks';
import { Button, Chip, ConfirmModal, CopyButton, EmptyState, ErrorState, Field, Menu, MenuItem, Modal, Skeleton, useToast } from '../components/ui';
import { ModuleLogo } from '../components/ModuleIcon';
import ServiceCard from '../components/ServiceCard';
import type { ImportReport } from '../components/RailwayImportModal';
import { useGithubReturnNotice } from '../components/useGithubReturn';
import { clearLiveSnapshot, publishLiveSnapshot, useLiveSnapshot } from '../livemetrics';
import { ActiveDeploy, MailwayStatus, Me, MetricsSnapshot, Project, ProjectMailView, Service } from '../types';
import { CMD_K_LABEL, cx, EMPTY_LIST, EMPTY_RECORD, isActiveDeploy, serviceStatus } from '../utils';
import { cambioDominioApi, ESTADO_CAMBIO_LABEL } from '../cambioDominio';

// Carga diferida: el drawer del servicio (con sus 8 pestañas y modales) y los
// modales de cabecera solo se descargan al abrirlos, no al entrar al proyecto.
const ServiceDrawer = lazy(() => import('../components/ServiceDrawer'));
const NewServiceModal = lazy(() => import('../components/NewServiceModal'));
const SharedVarsModal = lazy(() => import('../components/SharedVarsModal'));
const GithubModal = lazy(() => import('../components/GithubModal'));
const StatusPageModal = lazy(() => import('../components/StatusPageModal'));
const MailModal = lazy(() => import('../components/MailModal'));
const ProjectAiModal = lazy(() => import('../components/ProjectAiModal'));
const CambioDominioModal = lazy(() => import('../components/cambio-dominio/CambioDominioModal'));
const ImportReportView = lazy(() => import('../components/RailwayImportModal').then((m) => ({ default: m.ImportReportView })));

/** Pestañas del drawer que se pueden pedir por URL (`?tab=`). */
const DRAWER_TABS = new Set(['db', 'site', 'deployments', 'logs', 'variables', 'backups', 'metrics', 'files', 'settings']);

export interface MetricPoint {
  ts: number;
  cpu: number;
  mem: number;
  memLimit: number;
  rx: number;
  tx: number;
}

const HISTORY_LIMIT = 120;

/**
 * Stream del proyecto: métricas en vivo e historial por servicio, y los avisos
 * de despliegue.
 *
 * Las dos cosas viajan por la MISMA conexión a propósito. El navegador solo
 * abre seis conexiones por host en HTTP/1.1 —un túnel SSH, por ejemplo— y esta
 * página ya gasta una en los logs del despliegue abierto y otra en los del
 * contenedor: separar métricas y despliegues dejaba el panel a un paso de
 * quedarse sin hueco para las peticiones normales.
 */
function useProjectStream(projectId: string | undefined, onDeploySettled: () => void) {
  const [deploys, setDeploys] = useState<Record<string, ActiveDeploy>>({});
  const [live, setLive] = useState(false);
  // Se incrementa para reabrir el stream cuando el navegador lo da por perdido.
  const [streamGen, setStreamGen] = useState(0);
  const historyRef = useRef<Map<string, MetricPoint[]>>(new Map());
  // El callback cambia de identidad en cada render; la ref evita reabrir el SSE.
  const settledRef = useRef(onDeploySettled);
  settledRef.current = onDeploySettled;

  // A qué proyecto pertenece lo acumulado en `historyRef` y en la foto en vivo.
  const historyForRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!projectId) return;
    // El historial y la última foto solo se vacían al cambiar de proyecto, no
    // al reabrir la conexión: si no, cada corte borraba las gráficas en vivo.
    // (Y hay que vaciarlos: al saltar de proyecto por la paleta ⌘K las tarjetas
    // del nuevo pintaban un instante el estado de los servicios del anterior.)
    if (historyForRef.current !== projectId) {
      historyForRef.current = projectId;
      historyRef.current = new Map();
      clearLiveSnapshot();
    }
    setDeploys({});
    setLive(false);

    /*
     * Con la pestaña oculta no se abre el stream: el sondeo de react-query se
     * pausa solo, pero el SSE seguía vivo, y por cada pestaña de proyecto en
     * segundo plano el servidor muestreaba Docker cada 2,5 s y React repintaba
     * para nadie. Al volver a primer plano se abre (o se reabre) desde cero.
     */
    if (document.visibilityState === 'hidden') {
      const onVisible = () => {
        if (document.visibilityState === 'visible') setStreamGen((g) => g + 1);
      };
      document.addEventListener('visibilitychange', onVisible);
      return () => document.removeEventListener('visibilitychange', onVisible);
    }
    let retryTimer = 0;

    const es = openStream(`/projects/${projectId}/metrics/stream`);

    es.addEventListener('metrics', (ev) => {
      const snap: MetricsSnapshot = JSON.parse((ev as MessageEvent).data);
      for (const [serviceId, entry] of Object.entries(snap.services)) {
        if (!entry.stats) continue;
        const arr = historyRef.current.get(serviceId) ?? [];
        arr.push({
          ts: snap.ts,
          cpu: entry.stats.cpuPercent,
          mem: entry.stats.memUsage,
          memLimit: entry.stats.memLimit,
          rx: entry.stats.netRx,
          tx: entry.stats.netTx,
        });
        if (arr.length > HISTORY_LIMIT) arr.shift();
        historyRef.current.set(serviceId, arr);
      }
      // Fuera del estado de la página: cada consumidor se repinta solo con lo suyo.
      publishLiveSnapshot(snap);
    });

    // Estado inicial de los despliegues vivos, al conectar.
    es.addEventListener('deploys', (ev) => {
      const data = JSON.parse((ev as MessageEvent).data) as { deploys: ActiveDeploy[] };
      setDeploys(Object.fromEntries(data.deploys.map((d) => [d.serviceId, d])));
      setLive(true);
    });

    // Cambios de fase, en el instante en que ocurren (no esperan al temporizador).
    es.addEventListener('deploy', (ev) => {
      const item = JSON.parse((ev as MessageEvent).data) as ActiveDeploy;
      const running = isActiveDeploy(item.status);
      setDeploys((prev) => {
        const next = { ...prev };
        if (running) next[item.serviceId] = item;
        else delete next[item.serviceId];
        return next;
      });
      // Al terminar cambian el contenedor y sus métricas: se refresca el proyecto.
      if (!running) settledRef.current();
    });

    /*
     * Mientras el navegador reintenta solo (CONNECTING) no hay nada que hacer.
     * Si la da por perdida (CLOSED: sesión caducada, proxy que corta) el
     * stream moría en silencio: `live` seguía en true, el sondeo de la página
     * se quedaba en el ritmo lento de «hay stream» y las fases de despliegue
     * dejaban de llegar. Se avisa a la página y se reabre a los pocos segundos.
     */
    es.onerror = () => {
      if (es.readyState !== EventSource.CLOSED) return;
      setLive(false);
      retryTimer = window.setTimeout(() => setStreamGen((g) => g + 1), 5000);
    };
    // Al ocultarse la pestaña se cierra (relanzando el efecto, que arriba se
    // queda a la espera de volver a primer plano).
    const onHidden = () => {
      if (document.visibilityState === 'hidden') setStreamGen((g) => g + 1);
    };
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      document.removeEventListener('visibilitychange', onHidden);
      if (retryTimer) window.clearTimeout(retryTimer);
      es.close();
    };
  }, [projectId, streamGen]);

  return { historyRef, deploys, live };
}

/**
 * Resumen de salud de la cabecera. Es lo único de la página que lee la foto en
 * vivo: así cada tick del stream lo repinta a él y a las tarjetas cuyo servicio
 * cambió, no la página entera con sus filtros y modales.
 */
const HealthChips = memo(function HealthChips({
  services,
  alertServicesCount,
  deployServicesCount,
}: {
  services: Service[];
  alertServicesCount: number;
  deployServicesCount: number;
}) {
  const latest = useLiveSnapshot();
  const totalServices = services.length;
  const runningCount = services.filter((s) => (latest?.services[s.id]?.state ?? s.runtime?.state) === 'running').length;
  // Lo que se cayó solo: es lo único que justifica el rojo en el resumen.
  const downCount = services.filter(
    (s) =>
      serviceStatus(latest?.services[s.id]?.state ?? s.runtime?.state ?? 'unknown', {
        exitCode: s.runtime?.exitCode,
        stoppedAt: s.stopped_at,
      }).kind === 'down',
  ).length;
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs">
      {/* Verde solo cuando están todos en pie: «3/20 activos» en
          verde decía justo lo contrario de lo que pasaba. Y rojo solo
          si alguno se cayó: parados a mano, en gris. */}
      <Chip
        tone={downCount > 0 ? 'err' : runningCount === totalServices ? 'ok' : runningCount === 0 ? 'neutral' : 'warn'}
        dot
      >
        <span><span className="tnum font-semibold">{runningCount}</span>/{totalServices} activos</span>
      </Chip>
      {downCount > 0 && (
        <Chip tone="err" dot>
          <span className="tnum font-semibold">{downCount}</span> {downCount === 1 ? 'interrumpido' : 'interrumpidos'}
        </Chip>
      )}
      {deployServicesCount > 0 && (
        <Chip tone="warn" dot pulse>
          <span className="tnum font-semibold">{deployServicesCount}</span> desplegando
        </Chip>
      )}
      {alertServicesCount > 0 && (
        <Chip tone="err" icon={<BellRing size={11} aria-hidden />}>
          <span className="tnum font-semibold">{alertServicesCount}</span> con alertas
        </Chip>
      )}
    </div>
  );
});

function CanvasSkeleton() {
  return (
    <div aria-busy className="flex-1 px-4 py-6 sm:px-7">
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <Skeleton className="h-6 w-44" />
          <Skeleton className="mt-2.5 h-3.5 w-72" />
        </div>
        <div className="hidden gap-2 sm:flex">
          <Skeleton className="h-8 w-40" />
          <Skeleton className="h-8 w-32" />
          <Skeleton className="h-8 w-36" />
        </div>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-3.5">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="card p-4">
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-2.5">
                <Skeleton className="h-9 w-9 rounded-[10px]" />
                <div>
                  <Skeleton className="h-3.5 w-24" />
                  <Skeleton className="mt-1.5 h-3 w-32" />
                </div>
              </div>
              <Skeleton className="h-5 w-16 rounded-full" />
            </div>
            <Skeleton className="mt-4 h-3 w-2/3" />
          </div>
        ))}
      </div>
    </div>
  );
}

export default function ProjectPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  // Vuelta de github.com tras instalar la App en una cuenta.
  useGithubReturnNotice();
  const [newOpen, setNewOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // Redesplegar el proyecto entero toca todos los servicios a la vez: se
  // pregunta, como en cualquier otra acción de ese alcance.
  const [deployAllOpen, setDeployAllOpen] = useState(false);
  const [sharedOpen, setSharedOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [mailOpen, setMailOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [cambioOpen, setCambioOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editClient, setEditClient] = useState('');
  const [reportOpen, setReportOpen] = useState(false);
  // Menú «···» de la cabecera en móvil.
  const [menuOpen, setMenuOpen] = useState(false);
  // Estado del stream para decidir el ritmo del sondeo: el hook del stream va
  // después de la consulta, así que se lee por una ref al programar cada refresco.
  const liveRef = useRef(false);

  const selectedId = searchParams.get('s');
  // `?tab=` abre el drawer directamente en esa pestaña (enlaces desde la ayuda
  // y las alertas). Solo se lee al montar el drawer; cambiar de pestaña no lo escribe.
  const tabParam = searchParams.get('tab');
  const initialTab = tabParam && DRAWER_TABS.has(tabParam) ? tabParam : null;
  // Presencia del drawer: sigue montado durante su animación de despedida.
  const drawer = usePresence(!!selectedId, 240);
  const lastServiceRef = useRef<Service | null>(null);

  // Cerrojos de montaje: cada modal se descarga (React.lazy) en su 1ª apertura y,
  // una vez montado, permanece para conservar su animación de cierre.
  const newLatched = useLatch(newOpen);
  const sharedLatched = useLatch(sharedOpen);
  const githubLatched = useLatch(githubOpen);
  const statusLatched = useLatch(statusOpen);
  const mailLatched = useLatch(mailOpen);
  const aiLatched = useLatch(aiOpen);
  const cambioLatched = useLatch(cambioOpen);

  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () =>
      api.get<{
        project: Project;
        services: Service[];
        docker: boolean;
        alertCounts: Record<string, number>;
        activeDeploys: Record<string, ActiveDeploy>;
      }>(`/projects/${projectId}`),
    // Con el stream vivo (métricas y fases de despliegue llegan por SSE y al
    // terminar uno se invalida esta consulta) el sondeo es solo la red de
    // seguridad por si el stream muere: cada 4 s era pedir lo mismo dos veces.
    refetchInterval: () => (liveRef.current ? 20_000 : 4000),
    enabled: !!projectId,
  });

  /*
   * `?nuevo=1` (al venir de crear el proyecto): se abre «Nuevo servicio» en
   * cuanto se sabe que el proyecto está vacío, y se quita el parámetro para
   * que volver atrás o recargar no lo abra otra vez.
   */
  const pideNuevo = searchParams.get('nuevo') === '1';
  const serviciosCargados = project.data?.services.length;
  useEffect(() => {
    if (!pideNuevo || serviciosCargados === undefined) return;
    if (serviciosCargados === 0) setNewOpen(true);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete('nuevo');
        return next;
      },
      { replace: true },
    );
  }, [pideNuevo, serviciosCargados, setSearchParams]);

  const { historyRef, deploys, live } = useProjectStream(projectId, () => {
    queryClient.invalidateQueries({ queryKey: ['project', projectId] });
  });
  liveRef.current = live;

  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });
  const isAdmin = me.data?.user?.role === 'admin';
  // La usan las tarjetas para ordenar los dominios: se pide a la vez que el proyecto, sin esperarlo.
  usePrefetchQuery(consultaDominios);
  // El botón «Correo» solo aparece con Mailway conectado; el administrador lo
  // ve siempre, porque desde él llega a la configuración.
  const mailStatus = useQuery({
    queryKey: ['mailwayStatus'],
    queryFn: () => api.get<MailwayStatus>('/mailway/status'),
    staleTime: 300_000,
  });
  const showMail = isAdmin || !!mailStatus.data?.configured;
  // Al pedir el borrado: si el proyecto tiene correo vinculado, el modal dice
  // que los buzones NO se eliminan (viven en Mailway). Misma clave que la
  // ventana de Correo, así que si ya se abrió no hay otra petición.
  const mailView = useQuery({
    queryKey: ['mail', projectId],
    queryFn: () => api.get<ProjectMailView>(`/projects/${projectId}/mail`),
    enabled: deleteOpen && !!projectId && !!mailStatus.data?.configured,
    staleTime: 15_000,
    retry: false,
  });

  // Cambiar de dominio es una decisión de estructura (como renombrar o borrar):
  // solo la administración o el propietario de la cuenta del proyecto.
  const puedeGestionar =
    isAdmin ||
    (me.data?.user?.role === 'owner' &&
      !!me.data?.user?.workspaceId &&
      project.data?.project.workspace_id === me.data?.user?.workspaceId);
  // Aviso de un cambio de dominio abierto. Sin consultar a Mailway: solo dice
  // que hay uno y en qué estado; el asistente trae el detalle al abrirlo.
  const cambioResumen = useQuery({
    queryKey: ['cambioDominioResumen', projectId],
    queryFn: () => cambioDominioApi.listar(projectId!, { ligera: true }),
    enabled: !!projectId && puedeGestionar,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });

  const importReport = useQuery({
    queryKey: ['importReport', projectId],
    queryFn: () => api.get<{ report: ImportReport | null }>(`/projects/${projectId}/import-report`),
    enabled: !!projectId && isAdmin,
    staleTime: 60_000,
  });

  const dismissReport = useMutation({
    mutationFn: () => api.del(`/projects/${projectId}/import-report`),
    onSuccess: () => {
      setReportOpen(false);
      queryClient.invalidateQueries({ queryKey: ['importReport', projectId] });
    },
  });

  // Borra el proyecto con todos sus datos: la API exige el nombre como
  // confirmación, el mismo que el modal pide escribir.
  const removeProject = useMutation({
    mutationFn: (name: string) =>
      api.del<{ ok: boolean; warnings: string[] }>(`/projects/${projectId}?confirm=${encodeURIComponent(name)}`),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      const avisos = res?.warnings ?? [];
      if (avisos.length > 0) {
        // Sin cierre automático: es lo que hay que retirar a mano y no se puede
        // leer en cinco segundos. El texto queda además en la auditoría.
        toast(
          `Proyecto eliminado, pero no se ha podido retirar todo: ${avisos.join(' · ')} ${
            isAdmin
              ? 'Los avisos quedan en Seguridad → Auditoría; los volúmenes que no use ningún contenedor se eliminan en Ajustes → Datos sin proyecto.'
              : 'Avisa a la administración del servidor para que lo retire.'
          }`,
          'info',
          { persist: true },
        );
      } else {
        toast('Proyecto y datos eliminados', 'ok');
      }
      navigate('/');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const deployAll = useMutation({
    mutationFn: () => api.post<{ count: number }>(`/projects/${projectId}/deploy-all`),
    onSuccess: (res) => {
      toast(`Desplegando ${res.count} servicio(s)…`, 'ok');
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const updateProject = useMutation({
    // Solo el admin reasigna el proyecto a otra cuenta; el propietario únicamente renombra.
    mutationFn: () => api.patch(`/projects/${projectId}`, { name: editName, ...(isAdmin ? { client: editClient } : {}) }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      setEditOpen(false);
      toast('Proyecto actualizado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const [serviceQuery, setServiceQuery] = useState('');
  const [serviceTypeFilter, setServiceTypeFilter] = useState<'all' | 'git' | 'database' | 'image' | 'alerts'>('all');

  const services = project.data?.services ?? EMPTY_LIST;
  const alertCounts = project.data?.alertCounts ?? EMPTY_RECORD;
  const activeDeploys = live ? deploys : project.data?.activeDeploys ?? {};

  const filteredServices = useMemo(() => {
    return services.filter((s) => {
      if (serviceTypeFilter === 'git' && s.type !== 'git') return false;
      if (serviceTypeFilter === 'database' && s.type !== 'database') return false;
      if (serviceTypeFilter === 'image' && s.type !== 'image') return false;
      if (serviceTypeFilter === 'alerts' && !(alertCounts?.[s.id] > 0)) return false;

      if (serviceQuery.trim()) {
        const q = serviceQuery.toLowerCase().trim();
        const matchName = s.name.toLowerCase().includes(q);
        const matchSlug = s.slug.toLowerCase().includes(q);
        const matchRepo = s.type === 'git' && (s.config?.repoUrl ?? '').toLowerCase().includes(q);
        const matchImage = s.type === 'image' && (s.config?.image ?? '').toLowerCase().includes(q);
        const matchTemplate = s.type === 'database' && (s.config?.template ?? '').toLowerCase().includes(q);
        if (!matchName && !matchSlug && !matchRepo && !matchImage && !matchTemplate) return false;
      }
      return true;
    });
  }, [services, serviceTypeFilter, serviceQuery, alertCounts]);

  // Antes de cualquier `return` temprano: un hook después de ellos cambia el
  // número de hooks entre el render de carga y el siguiente, y React revienta
  // la página entera («Rendered more hooks than during the previous render»).
  const openService = useCallback(
    (id: string | null) => {
      if (id) setSearchParams({ s: id });
      else setSearchParams({});
    },
    [setSearchParams],
  );
  // Estable: una función nueva por render obligaba al drawer a repintarse
  // (y a re-suscribir su tecla Esc) con cada cambio de la página.
  const closeDrawer = useCallback(() => openService(null), [openService]);

  if (project.isLoading) return <CanvasSkeleton />;
  if (project.isError || !project.data) {
    // Un 404 sí es «no existe»; cualquier otro fallo es de conexión, y decir
    // «no encontrado» hace pensar que el proyecto se ha perdido.
    if (project.error instanceof ApiError && project.error.status === 404) {
      return (
        <EmptyState
          title="Proyecto no encontrado"
          description="Es posible que se haya eliminado o que el enlace ya no sea válido."
          action={
            <Link to="/" className="text-sm font-medium text-acc-soft hover:underline">
              Volver a proyectos
            </Link>
          }
        />
      );
    }
    return (
      <ErrorState
        title="No se ha podido cargar el proyecto"
        error={project.error}
        onRetry={() => project.refetch()}
        retrying={project.isFetching}
      />
    );
  }

  const { project: proj } = project.data;
  // Gestión de estructura (renombrar/eliminar): admin o propietario de la cuenta del proyecto.
  const isManager =
    isAdmin ||
    (me.data?.user?.role === 'owner' && !!me.data?.user?.workspaceId && proj.workspace_id === me.data?.user?.workspaceId);
  const selected = services.find((s) => s.id === selectedId) ?? null;
  if (selected) lastServiceRef.current = selected;
  // Durante la salida el drawer pinta el último servicio visto.
  const drawerService = selected ?? lastServiceRef.current;

  const abrirEdicion = () => {
    setEditName(proj.name);
    setEditClient(proj.client ?? '');
    setEditOpen(true);
  };

  const abrirBorrado = () => setDeleteOpen(true);


  const hasDeployables = services.some((s) => s.type !== 'database');
  const databases = services.filter((s) => s.type === 'database');

  // Conteo de métricas agregadas del proyecto (el estado en vivo lo pinta HealthChips).
  const totalServices = services.length;
  const alertServicesCount = services.filter((s) => (alertCounts?.[s.id] ?? 0) > 0).length;
  const deployServicesCount = Object.keys(activeDeploys).length;
  const gitCount = services.filter((s) => s.type === 'git').length;
  const dbCount = services.filter((s) => s.type === 'database').length;
  const imageCount = services.filter((s) => s.type === 'image').length;

  return (
    <div className="flex h-full">
      <div className="min-w-0 flex-1 overflow-y-auto px-4 py-5 sm:px-7 sm:py-7">
        <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="min-w-0 text-xl font-semibold">{proj.name}</h1>
            <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-sub">
              Red privada{' '}
              <span className="inline-flex max-w-full items-center gap-1 rounded border border-line bg-surface px-1.5 py-px font-mono text-xs text-txt">
                <span className="min-w-0 break-all">skyway-{proj.slug}</span>
              </span>
              <CopyButton value={`skyway-${proj.slug}`} className="-ml-0.5 sm:p-0.5" title="Copiar nombre de la red" />
              <span className="hidden sm:inline">Los servicios se resuelven entre sí por su nombre</span>
            </p>

            {/* Resumen de salud de infraestructura en tiempo real */}
            {totalServices > 0 && (
              <HealthChips services={services} alertServicesCount={alertServicesCount} deployServicesCount={deployServicesCount} />
            )}
          </div>
          {/*
            * La barra de escritorio lleva solo las acciones frecuentes, de la
            * más general a la más concreta. Renombrar y eliminar son raras y la
            * segunda es destructiva: van al menú «···» con su nombre escrito,
            * no como dos iconos mudos al principio. En móvil ese mismo menú
            * recoge también las acciones de la barra, que allí no caben.
            */}
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <div className="hidden flex-wrap items-center gap-2 sm:flex">
              {hasDeployables && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setDeployAllOpen(true)}
                  loading={deployAll.isPending}
                  title="Volver a desplegar todos los servicios de repositorio e imagen"
                >
                  <RefreshCw size={13} /> Desplegar todo
                </Button>
              )}
              <Button variant="secondary" size="sm" onClick={() => setSharedOpen(true)} title="Variables compartidas del proyecto">
                <KeyRound size={13} /> Variables compartidas
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setGithubOpen(true)}
                title="Cuentas de GitHub cuyos repositorios se pueden desplegar en este proyecto"
              >
                <ModuleLogo kind="github" size={13} /> Cuentas de GitHub
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setStatusOpen(true)}
                title="Página de estado pública para el cliente"
              >
                <Signal size={13} /> Página de estado
              </Button>
              {showMail && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setMailOpen(true)}
                  title="Dominios de correo, buzones y envío de correo desde los servicios"
                >
                  <Mail size={13} /> Correo
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setAiOpen(true)}
                title="Clave de IA del proyecto, uso medido y tarifas vigentes"
              >
                <Sparkles size={13} /> IA
              </Button>
              {isManager && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setCambioOpen(true)}
                  title="Pasar la web y el correo del proyecto a otro dominio sin perder datos"
                >
                  <ArrowLeftRight size={13} /> Cambiar de dominio
                </Button>
              )}
            </div>

            <Button size="sm" className="max-sm:h-11 max-sm:flex-1" onClick={() => setNewOpen(true)}>
              <Plus size={14} /> Nuevo servicio
            </Button>

            {/* Sin permiso de gestión el menú solo tendría sentido en móvil: en escritorio quedaría vacío. */}
            <div className={cx('relative', !isManager && 'sm:hidden')}>
              <button
                type="button"
                onClick={() => setMenuOpen((o) => !o)}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                className="press flex h-11 min-w-11 items-center justify-center rounded-lg border border-line bg-surface2 text-txt sm:h-8 sm:min-w-8"
                title="Más acciones del proyecto"
                aria-label="Más acciones del proyecto"
              >
                <MoreHorizontal size={16} />
              </button>
              <Menu open={menuOpen} onClose={() => setMenuOpen(false)} align="right" className="w-[240px]">
                <div>
                  {hasDeployables && (
                    <MenuItem
                      className="sm:hidden"
                      icon={<RefreshCw size={14} />}
                      onClick={() => {
                        setMenuOpen(false);
                        setDeployAllOpen(true);
                      }}
                    >
                      Desplegar todo
                    </MenuItem>
                  )}
                  <MenuItem
                    className="sm:hidden"
                    icon={<KeyRound size={14} />}
                    onClick={() => {
                      setMenuOpen(false);
                      setSharedOpen(true);
                    }}
                  >
                    Variables compartidas
                  </MenuItem>
                  <MenuItem
                    className="sm:hidden"
                    icon={<ModuleLogo kind="github" size={14} />}
                    onClick={() => {
                      setMenuOpen(false);
                      setGithubOpen(true);
                    }}
                  >
                    Cuentas de GitHub
                  </MenuItem>
                  <MenuItem
                    className="sm:hidden"
                    icon={<Signal size={14} />}
                    onClick={() => {
                      setMenuOpen(false);
                      setStatusOpen(true);
                    }}
                  >
                    Página de estado
                  </MenuItem>
                  {showMail && (
                    <MenuItem
                      className="sm:hidden"
                      icon={<Mail size={14} />}
                      onClick={() => {
                        setMenuOpen(false);
                        setMailOpen(true);
                      }}
                    >
                      Correo
                    </MenuItem>
                  )}
                  <MenuItem
                    className="sm:hidden"
                    icon={<Sparkles size={14} />}
                    onClick={() => {
                      setMenuOpen(false);
                      setAiOpen(true);
                    }}
                  >
                    IA
                  </MenuItem>
                  {isManager && (
                    <>
                      <MenuItem
                        className="sm:hidden"
                        icon={<ArrowLeftRight size={14} />}
                        onClick={() => {
                          setMenuOpen(false);
                          setCambioOpen(true);
                        }}
                      >
                        Cambiar de dominio
                      </MenuItem>
                      <MenuItem
                        icon={<Pencil size={14} />}
                        onClick={() => {
                          setMenuOpen(false);
                          abrirEdicion();
                        }}
                      >
                        Renombrar proyecto
                      </MenuItem>
                      <div className="my-1 border-t border-line" />
                      <MenuItem
                        danger
                        icon={<Trash2 size={14} />}
                        onClick={() => {
                          setMenuOpen(false);
                          abrirBorrado();
                        }}
                      >
                        Eliminar proyecto
                      </MenuItem>
                    </>
                  )}
                </div>
              </Menu>
            </div>
          </div>
        </div>

        {cambioResumen.data?.abierta && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-acc/40 bg-acc/10 px-4 py-2.5 text-sm">
            <span className="flex min-w-0 flex-1 items-center gap-2 text-acc-soft">
              <ArrowLeftRight size={15} className="shrink-0" />
              <span className="min-w-0 break-words">
                Cambio de dominio en curso: {cambioResumen.data.abierta.fromDomain} → {cambioResumen.data.abierta.toDomain} (
                {ESTADO_CAMBIO_LABEL[cambioResumen.data.abierta.estado].toLowerCase()}).
              </span>
            </span>
            <Button size="sm" variant="secondary" onClick={() => setCambioOpen(true)}>
              Abrir
            </Button>
          </div>
        )}

        {isAdmin && importReport.data?.report && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-acc/40 bg-acc/10 px-4 py-2.5 text-sm">
            <span className="flex min-w-0 flex-1 items-center gap-2 text-acc-soft">
              <FileText size={15} className="shrink-0" />
              Proyecto importado de Railway. Consulta el informe con los comandos de copia de datos y los pasos pendientes.
            </span>
            <span className="flex shrink-0 items-center gap-1">
              <Button size="sm" variant="secondary" onClick={() => setReportOpen(true)}>
                Ver informe
              </Button>
              <button
                type="button"
                onClick={() => dismissReport.mutate()}
                className="press rounded-md p-1.5 text-sub hover:bg-surface2 hover:text-txt max-sm:p-2.5"
                title="Descartar informe"
                aria-label="Descartar informe"
              >
                <X size={14} />
              </button>
            </span>
          </div>
        )}

        {/* Barra de búsqueda y filtros de servicios */}
        {services.length > 2 && (
          <div className="mb-4 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-[200px] max-w-sm flex-1 items-center gap-2 rounded-xl border border-line/80 bg-surface px-3 py-1.5 shadow-sm focus-within:border-acc">
              <Search size={13} className="shrink-0 text-subtle" />
              <input
                value={serviceQuery}
                onChange={(e) => setServiceQuery(e.target.value)}
                placeholder="Buscar servicio por nombre, repositorio o imagen"
                autoCapitalize="none"
                autoCorrect="off"
                enterKeyHint="search"
                className="min-w-0 flex-1 bg-transparent text-txt outline-none placeholder:text-subtle sm:text-xs"
              />
              {serviceQuery && (
                <button
                  type="button"
                  onClick={() => setServiceQuery('')}
                  className="press shrink-0 rounded p-1 text-subtle hover:text-txt max-sm:p-2"
                  title="Limpiar búsqueda"
                  aria-label="Limpiar búsqueda"
                >
                  <X size={13} />
                </button>
              )}
            </div>

            {/*
              * Los cinco filtros estaban escritos a mano, cada uno con su
              * combinación de clases. Un filtro puesto se mantiene visible
              * aunque su recuento baje a cero: si desaparece, la rejilla se
              * queda vacía y no hay nada que tocar para deshacerlo.
              */}
            <div className="flex shrink-0 flex-wrap items-center gap-1" role="group" aria-label="Filtrar servicios por tipo">
              <Chip tone="info" active={serviceTypeFilter === 'all'} onClick={() => setServiceTypeFilter('all')}>
                Todos <span className="tnum opacity-70">{totalServices}</span>
              </Chip>
              {(gitCount > 0 || serviceTypeFilter === 'git') && (
                <Chip
                  tone="info"
                  active={serviceTypeFilter === 'git'}
                  onClick={() => setServiceTypeFilter('git')}
                  icon={<ModuleLogo kind="github" size={12} />}
                >
                  Git <span className="tnum opacity-70">{gitCount}</span>
                </Chip>
              )}
              {(dbCount > 0 || serviceTypeFilter === 'database') && (
                <Chip
                  tone="info"
                  active={serviceTypeFilter === 'database'}
                  onClick={() => setServiceTypeFilter('database')}
                  icon={<Database size={12} aria-hidden />}
                >
                  Bases de datos <span className="tnum opacity-70">{dbCount}</span>
                </Chip>
              )}
              {(imageCount > 0 || serviceTypeFilter === 'image') && (
                <Chip
                  tone="info"
                  active={serviceTypeFilter === 'image'}
                  onClick={() => setServiceTypeFilter('image')}
                  icon={<Layers size={12} aria-hidden />}
                >
                  Docker / Apps <span className="tnum opacity-70">{imageCount}</span>
                </Chip>
              )}
              {(alertServicesCount > 0 || serviceTypeFilter === 'alerts') && (
                <Chip
                  tone="err"
                  active={serviceTypeFilter === 'alerts'}
                  onClick={() => setServiceTypeFilter('alerts')}
                  icon={<BellRing size={11} aria-hidden />}
                >
                  Alertas <span className="tnum opacity-70">{alertServicesCount}</span>
                </Chip>
              )}
            </div>
          </div>
        )}

        {services.length === 0 ? (
          <div className="card flex flex-col items-center gap-4 py-20 text-center">
            <svg width="120" height="72" viewBox="0 0 120 72" fill="none" aria-hidden className="text-line">
              <rect x="8" y="14" width="46" height="34" rx="8" stroke="currentColor" strokeWidth="2" />
              <rect x="66" y="24" width="46" height="34" rx="8" stroke="currentColor" strokeWidth="2" strokeDasharray="5 5" />
              <path d="M54 31h12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              <circle cx="21" cy="27" r="3" fill="var(--color-acc)" />
              <path d="M30 27h16M17 37h28" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
            <p className="max-w-sm text-sm text-sub">
              Este proyecto está vacío. Despliega un repositorio de GitHub, una aplicación completa
              (Supabase, WordPress, etc.) o una base de datos.
            </p>
            <Button onClick={() => setNewOpen(true)}>
              <Plus size={15} /> Añadir servicio
            </Button>
          </div>
        ) : filteredServices.length === 0 ? (
          <div className="card">
            <EmptyState
              icon={<Search />}
              title="Ningún servicio coincide"
              action={
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setServiceQuery('');
                    setServiceTypeFilter('all');
                  }}
                >
                  Restablecer filtros
                </Button>
              }
            />
          </div>
        ) : (
          <div className="stagger grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-3.5">
            {filteredServices.map((s) => (
              <ServiceCard
                key={s.id}
                service={s}
                alertCount={alertCounts?.[s.id] ?? 0}
                deploy={activeDeploys[s.id] ?? null}
                selected={s.id === selectedId}
                onSelect={openService}
              />
            ))}
          </div>
        )}

        {services.length > 0 && (
          <p className="mt-5 hidden text-xs text-subtle drawer:block">
            {selected ? (
              <>
                Pulsa <kbd className="kbd">esc</kbd> para cerrar el panel y <kbd className="kbd">{CMD_K_LABEL}</kbd> para buscar
              </>
            ) : (
              <>
                Abre un servicio para desplegar, ver el registro y editar variables · <kbd className="kbd">{CMD_K_LABEL}</kbd> para buscar
              </>
            )}
          </p>
        )}
      </div>

      {drawer.mounted && drawerService && (
        <Suspense fallback={null}>
          <ServiceDrawer
            key={drawerService.id}
            serviceId={drawerService.id}
            projectId={proj.id}
            projectName={proj.name}
            historyRef={historyRef}
            closing={drawer.closing}
            initialTab={initialTab}
            onClose={closeDrawer}
          />
        </Suspense>
      )}

      {newLatched && (
        <Suspense fallback={null}>
          <NewServiceModal
            open={newOpen}
            onClose={() => setNewOpen(false)}
            projectId={proj.id}
            onCreated={(serviceId) => {
              setNewOpen(false);
              queryClient.invalidateQueries({ queryKey: ['project', projectId] });
              openService(serviceId);
            }}
            onStackCreated={() => {
              // Una pila son varios servicios: se muestra la rejilla entera en
              // vez de abrir el panel de uno solo.
              setNewOpen(false);
              queryClient.invalidateQueries({ queryKey: ['project', projectId] });
            }}
          />
        </Suspense>
      )}

      {sharedLatched && (
        <Suspense fallback={null}>
          <SharedVarsModal open={sharedOpen} onClose={() => setSharedOpen(false)} projectId={proj.id} />
        </Suspense>
      )}

      {githubLatched && (
        <Suspense fallback={null}>
          <GithubModal open={githubOpen} onClose={() => setGithubOpen(false)} projectId={proj.id} />
        </Suspense>
      )}

      {statusLatched && (
        <Suspense fallback={null}>
          <StatusPageModal open={statusOpen} onClose={() => setStatusOpen(false)} projectId={proj.id} isAdmin={!!isAdmin} />
        </Suspense>
      )}

      {mailLatched && (
        <Suspense fallback={null}>
          <MailModal
            open={mailOpen}
            onClose={() => setMailOpen(false)}
            projectId={proj.id}
            projectName={proj.name}
            services={services}
          />
        </Suspense>
      )}

      {aiLatched && (
        <Suspense fallback={null}>
          <ProjectAiModal open={aiOpen} onClose={() => setAiOpen(false)} projectId={proj.id} projectName={proj.name} />
        </Suspense>
      )}

      {cambioLatched && (
        <Suspense fallback={null}>
          <CambioDominioModal open={cambioOpen} onClose={() => setCambioOpen(false)} projectId={proj.id} />
        </Suspense>
      )}

      {isAdmin && importReport.data?.report && (
        <Modal open={reportOpen} onClose={() => setReportOpen(false)} title="Informe de importación de Railway" wide>
          <Suspense fallback={<Skeleton className="h-40 w-full" />}>
            <ImportReportView report={importReport.data.report} />
          </Suspense>
          <div className="mt-4 flex justify-end">
            <Button variant="ghost" onClick={() => dismissReport.mutate()} loading={dismissReport.isPending}>
              Descartar informe
            </Button>
          </div>
        </Modal>
      )}

      <Modal open={editOpen} onClose={() => setEditOpen(false)} title="Editar proyecto">
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            updateProject.mutate();
          }}
        >
          <Field label="Nombre">
            <input className="input" value={editName} onChange={(e) => setEditName(e.target.value)} required />
          </Field>
          {isAdmin && (
            <Field label="Cuenta de cliente" hint="Si se deja vacío, el proyecto no se asigna a ninguna cuenta.">
              <input className="input" value={editClient} onChange={(e) => setEditClient(e.target.value)} placeholder="Acme S.L." />
            </Field>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" type="button" onClick={() => setEditOpen(false)}>
              Cancelar
            </Button>
            <Button type="submit" loading={updateProject.isPending}>
              Guardar
            </Button>
          </div>
        </form>
      </Modal>

      <ConfirmModal
        open={deployAllOpen}
        onClose={() => setDeployAllOpen(false)}
        onConfirm={() => {
          deployAll.mutate();
          setDeployAllOpen(false);
        }}
        title="Volver a desplegar todo el proyecto"
        message={`Se iniciará un despliegue de cada servicio de repositorio e imagen. Cada servicio sufrirá una interrupción breve mientras se inicia la nueva versión.`}
        confirmLabel="Desplegar todo"
        confirmVariant="secondary"
        loading={deployAll.isPending}
      />

      <ConfirmModal
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        onConfirm={() => removeProject.mutate(proj.name)}
        loading={removeProject.isPending}
        title={`Eliminar «${proj.name}»`}
        message={
          services.length === 0
            ? 'Se eliminará el proyecto con todos sus datos. Esta acción no se puede deshacer.'
            : `Se eliminarán el proyecto, ${services.length === 1 ? 'su servicio' : `sus ${services.length} servicios`} y todos sus datos. Esta acción no se puede deshacer.`
        }
        typeToConfirm={proj.name}
        typeToConfirmAlso={[proj.slug]}
      >
        <ul className="mt-3 flex list-disc flex-col gap-1 pl-5 text-xs text-sub">
          <li>Contenedores, red y dominios asignados de todos sus servicios (los registros DNS no se modifican).</li>
          <li>Volúmenes con los datos de las bases de datos y de las rutas persistentes.</li>
          {databases.length > 0 && (
            <li className="break-words">
              {databases.length === 1 ? 'Base de datos' : 'Bases de datos'}: {databases.map((d) => d.name).join(', ')}.
            </li>
          )}
          <li>Copias de seguridad de sus bases de datos guardadas en el servidor.</li>
          <li>Imágenes compiladas, variables e historial de despliegues.</li>
        </ul>
        {mailView.data?.linked && (
          <p className="mt-3 text-xs text-sub">
            El correo no se elimina: los buzones y dominios de Mailway
            {mailView.data.link?.clientName ? ` del cliente «${mailView.data.link.clientName}»` : ''} se conservan y el
            cliente de correo queda desvinculado del proyecto.
          </p>
        )}
        <p className="mt-3 text-xs text-subtle">
          Si necesitas conservar algún dato, descarga antes una copia de seguridad desde la pestaña «Backups» de cada base de datos.
        </p>
      </ConfirmModal>
    </div>
  );
}
