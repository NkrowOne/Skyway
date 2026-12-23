import { lazy, memo, Suspense, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { BellRing, Boxes, Building2, ChevronRight, FolderKanban, MoreHorizontal, Plus, Search, TrainFront, X } from 'lucide-react';
import { api, listarProyectos } from '../api';
import { useLatch } from '../hooks';
import { FilaFiltros } from '../components/listas';
import { Button, Chip, CopyButton, ErrorState, Field, Menu, MenuItem, Modal, PageHeader, Skeleton, Toggle, useToast } from '../components/ui';
import { DeploySweep } from '../components/DeployBadge';
import { BloquePendiente } from '../components/pendientes/BloquePendiente';
import { ModuleBadge, ModuleLogo, moduleKind } from '../components/ModuleIcon';

// El asistente de importación de Railway solo se abre desde un botón: se carga
// (React.lazy) en su 1ª apertura, no al entrar al panel.
const RailwayImportModal = lazy(() => import('../components/RailwayImportModal'));
import { Me, Project, ProjectServiceSummary } from '../types';
import type { AiAvailability, ProjectAiCreateResult } from '../aitypes';
import { cx, EMPTY_LIST, timeAgo } from '../utils';

/**
 * Monograma del proyecto: dos iniciales en monoespaciada sobre el azul de la
 * casa, muy rebajado. Antes cada proyecto recibía uno de siete degradados con
 * resplandor propio (decoraba más que identificaba); después fue gris del
 * todo, y una rejilla de tarjetas grises se leía como apagada. Un solo tinte,
 * el de marca, da vida sin robarle el color a los estados.
 */
function Monogram({ name }: { name: string }) {
  const words = name.trim().split(/[\s\-_]+/).filter(Boolean);
  const initials = (words.length >= 2 ? words[0][0] + words[1][0] : name.trim().slice(0, 2)).toUpperCase();
  return (
    <span className="flex h-9 w-9 shrink-0 select-none items-center justify-center rounded-lg border border-acc/25 bg-acc/[.14] font-mono text-xs font-semibold text-acc-soft">
      {initials}
    </span>
  );
}

/**
 * Mini-resumen visual con los logos y nombres de los servicios del proyecto
 */
function ServiceStack({ services }: { services?: ProjectServiceSummary[] }) {
  if (!services || services.length === 0) {
    return (
      <p className="mt-3 text-xs text-subtle">Todavía no hay servicios</p>
    );
  }

  const maxVisible = 4;
  const visible = services.slice(0, maxVisible);
  const remaining = services.length - maxVisible;

  return (
    <div className="mt-3 flex flex-wrap items-center gap-1.5">
      {visible.map((s) => {
        const kind = moduleKind(s);
        return <ModuleBadge key={s.id} kind={kind} name={s.name} />;
      })}
      {remaining > 0 && (
        <Chip size="sm" title={`${remaining} servicio${remaining > 1 ? 's' : ''} más`}>
          +{remaining}
        </Chip>
      )}
    </div>
  );
}

/*
 * Memoizada: la lista se refresca cada 8 s y con veinte proyectos repintarlos
 * todos por un despliegue que cambia en uno se nota en el móvil.
 */
const ProjectCard = memo(function ProjectCard({ project }: { project: Project }) {
  const alerts = project.openAlerts ?? 0;
  const deploying = project.activeDeploys ?? 0;
  return (
    <Link
      to={`/projects/${project.id}`}
      className="group card card-hover lit lit-bajo relative flex flex-col justify-between p-4"
    >
      {/* La misma cinta que la tarjeta del servicio: el aviso de «hay una versión saliendo» */}
      {deploying > 0 && <DeploySweep />}
      <div>
        <div className="flex items-start justify-between gap-2">
          <Monogram name={project.name} />
          <div className="flex items-center gap-2 text-xs">
            {deploying > 0 && (
              <Chip tone="warn" dot pulse>
                {deploying === 1 ? 'desplegando' : `${deploying} desplegando`}
              </Chip>
            )}
            {alerts > 0 && (
              <Chip tone="err" icon={<BellRing size={10} />} title={alerts === 1 ? '1 alerta abierta' : `${alerts} alertas abiertas`}>
                {alerts}
              </Chip>
            )}
            <span className="tnum font-mono text-xs text-subtle">
              {project.serviceCount === 1 ? '1 servicio' : `${project.serviceCount ?? 0} servicios`}
            </span>
          </div>
        </div>

        <h3 className="mt-3 truncate text-base font-semibold text-txt">{project.name}</h3>
        <p className="mt-0.5 truncate font-mono text-xs text-subtle">{project.slug}</p>

        {/* Mini resumen visual de la pila de servicios */}
        <ServiceStack services={project.services} />
      </div>

      <div className="mt-4 flex items-center justify-between border-t border-line pt-3 text-xs text-subtle">
        <span className="truncate">
          {project.lastDeployAt ? `Último despliegue ${timeAgo(project.lastDeployAt)}` : 'Todavía no hay despliegues'}
        </span>
        <ChevronRight size={14} className="shrink-0 transition-colors duration-[--dur-1] group-hover:text-txt" />
      </div>
    </Link>
  );
});

/**
 * Orden dentro de cada grupo: lo que se mueve o falla arriba, el resto por
 * nombre. Un despliegue en marcha es a lo que se entra a mirar; una alerta,
 * lo que hay que atender; y lo demás debe encontrarse sin buscar.
 */
function compararProyectos(a: Project, b: Project): number {
  const despliegue = (p: Project) => ((p.activeDeploys ?? 0) > 0 ? 0 : 1);
  const alerta = (p: Project) => ((p.openAlerts ?? 0) > 0 ? 0 : 1);
  return despliegue(a) - despliegue(b) || alerta(a) - alerta(b) || a.name.localeCompare(b.name, 'es');
}

function DashboardSkeleton() {
  return (
    <div aria-busy className="space-y-4">
      <div className="flex items-center gap-3">
        <Skeleton className="h-4 w-32" />
        <div className="h-px flex-1 bg-line" />
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-4">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="card p-5">
            <div className="flex items-start justify-between">
              <Skeleton className="h-9 w-9 rounded-[10px]" />
              <Skeleton className="h-5 w-20 rounded-full" />
            </div>
            <Skeleton className="mt-4 h-4 w-2/3" />
            <Skeleton className="mt-2 h-3 w-1/2" />
            <Skeleton className="mt-4 h-3 w-2/5" />
          </div>
        ))}
      </div>
    </div>
  );
}

export default function Dashboard() {
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const importLatched = useLatch(importOpen);
  // Menú «···» de la cabecera: la importación es ocasional y no merece un botón fijo.
  const [menuOpen, setMenuOpen] = useState(false);
  const [name, setName] = useState('');
  const [client, setClient] = useState('');
  // IA del proyecto: opción al crear y, tras crearlo, la clave que se muestra una sola vez.
  const [conIa, setConIa] = useState(false);
  const [iaCreada, setIaCreada] = useState<{ projectId: string; key: string; notices: string[] } | null>(null);
  const [filter, setFilter] = useState<string | null>(null);
  const [projectQuery, setProjectQuery] = useState('');
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();

  const projects = useQuery({
    queryKey: ['projects'],
    queryFn: listarProyectos,
    // El panel general anuncia los despliegues en marcha: sin refresco, un
    // push que sale mientras estás aquí no se vería hasta cambiar de página.
    refetchInterval: 8000,
  });

  const me = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/auth/me'), staleTime: 60_000 });
  const isAdmin = me.data?.user?.role === 'admin';
  // El propietario también crea proyectos (en su cuenta, asignada por el servidor).
  const isManager = isAdmin || me.data?.user?.role === 'owner';

  const availability = useQuery({
    queryKey: ['ai-availability'],
    queryFn: () => api.get<AiAvailability>('/ai/availability'),
    enabled: createOpen,
  });
  const iaDisponible = availability.data?.available === true;
  // El administrador factura la IA a una cuenta de cliente: sin ella no hay a quién cobrarla.
  const iaSinCuenta = isAdmin && !client.trim();
  const iaPosible = iaDisponible && availability.data?.canActivate === true && !iaSinCuenta;

  const cerrarCrear = () => {
    setCreateOpen(false);
    setIaCreada(null);
    setConIa(false);
  };

  const create = useMutation({
    mutationFn: () =>
      api.post<{ project: Project; ai?: ProjectAiCreateResult }>('/projects', {
        name,
        ...(client.trim() ? { client } : {}),
        ...(conIa && iaPosible ? { ai: true } : {}),
      }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      setName('');
      setClient('');
      toast('Proyecto creado', 'ok');
      if (data.ai?.ok) {
        // La clave solo se ve ahora: el modal sigue abierto hasta que se copie.
        setIaCreada({ projectId: data.project.id, key: data.ai.key, notices: data.ai.notices });
        return;
      }
      if (data.ai && !data.ai.ok) toast(`El proyecto se ha creado, pero no se ha podido activar la IA: ${data.ai.error}`, 'err');
      cerrarCrear();
      // El siguiente paso es siempre añadir un servicio: se entra en el
      // proyecto con «Nuevo servicio» ya abierto en vez de volver a la lista.
      navigate(`/projects/${data.project.id}?nuevo=1`);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  const all = projects.data?.projects ?? EMPTY_LIST;
  const clients = useMemo(
    // Con comparador: el `sort()` por defecto compara puntos de código y mandaba «Ámbar» detrás de «Zeta».
    () => [...new Set(all.map((p) => p.client).filter((c): c is string => !!c))].sort((a, b) => a.localeCompare(b, 'es')),
    [all],
  );

  const totalProjects = all.length;
  const totalServices = all.reduce((sum, p) => sum + (p.serviceCount ?? 0), 0);
  const totalDeploying = all.reduce((sum, p) => sum + (p.activeDeploys ?? 0), 0);
  const totalAlerts = all.reduce((sum, p) => sum + (p.openAlerts ?? 0), 0);

  const visible = useMemo(() => {
    let list = filter === null ? all : all.filter((p) => (filter === '' ? !p.client : p.client === filter));
    if (projectQuery.trim()) {
      const q = projectQuery.toLowerCase().trim();
      list = list.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.slug.toLowerCase().includes(q) ||
          (p.services ?? []).some((s) => s.name.toLowerCase().includes(q)),
      );
    }
    return [...list].sort(compararProyectos);
  }, [all, filter, projectQuery]);

  const grouped = useMemo(() => {
    // `visible` ya viene ordenada, y el reparto por grupos conserva ese orden.
    const groups = new Map<string, Project[]>();
    for (const p of visible) {
      const key = p.client ?? '';
      const bucket = groups.get(key);
      if (bucket) bucket.push(p);
      else groups.set(key, [p]);
    }
    return [...groups.entries()].sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b, 'es')));
  }, [visible]);

  return (
    <div className="mx-auto max-w-[1120px] px-4 py-7 sm:px-6 sm:py-10">
      {/* Lo primero que ve el propietario: lo que espera a que haga algo. Solo
          administración: cruza cobros y avisos de todas las cuentas. */}
      {isAdmin && <BloquePendiente />}

      <PageHeader
        className="mb-7"
        title="Proyectos"
        description="Cada proyecto agrupa servicios que comparten una red privada."
        actions={
          isManager && (
            <>
              <Button onClick={() => setCreateOpen(true)}>
                <Plus size={15} /> Nuevo proyecto
              </Button>
              {isAdmin && (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setMenuOpen((o) => !o)}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    className="press flex h-9 w-9 items-center justify-center rounded-lg border border-line bg-surface2 text-txt hover:border-line2 hover:bg-surface3"
                    title="Más acciones"
                    aria-label="Más acciones"
                  >
                    <MoreHorizontal size={16} />
                  </button>
                  <Menu open={menuOpen} onClose={() => setMenuOpen(false)} align="right">
                    <MenuItem
                      icon={<TrainFront size={14} />}
                      onClick={() => {
                        setMenuOpen(false);
                        setImportOpen(true);
                      }}
                    >
                      Importar de Railway
                    </MenuItem>
                  </Menu>
                </div>
              )}
            </>
          )
        }
      />

      {totalProjects > 0 && (
        <div className="-mt-4 mb-6 flex flex-wrap items-center gap-1.5">
          <Chip icon={<FolderKanban size={11} />}>
            <span className="tnum font-semibold text-txt">{totalProjects}</span> {totalProjects === 1 ? 'proyecto' : 'proyectos'}
          </Chip>
          <Chip icon={<Boxes size={11} />}>
            <span className="tnum font-semibold text-txt">{totalServices}</span> {totalServices === 1 ? 'servicio' : 'servicios'}
          </Chip>
          {totalDeploying > 0 && (
            <Chip tone="warn" dot pulse>
              <span className="tnum">{totalDeploying}</span> desplegando
            </Chip>
          )}
          {totalAlerts > 0 && (
            <Chip tone="err" icon={<BellRing size={11} />}>
              <span className="tnum">{totalAlerts}</span> {totalAlerts === 1 ? 'alerta' : 'alertas'}
            </Chip>
          )}
        </div>
      )}

      {/* Buscador en tiempo real y filtros por cuenta de cliente */}
      {all.length > 0 && (
        <div className="mb-7 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative w-full max-w-sm">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-subtle pointer-events-none" />
            <input
              type="text"
              value={projectQuery}
              onChange={(e) => setProjectQuery(e.target.value)}
              placeholder="Buscar proyecto o servicio"
              className="input pl-9 pr-8"
            />
            {projectQuery && (
              <button
                onClick={() => setProjectQuery('')}
                className="press absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-subtle hover:text-txt max-sm:right-1 max-sm:p-2"
                title="Limpiar búsqueda"
                aria-label="Limpiar búsqueda"
              >
                <X size={13} />
              </button>
            )}
          </div>

          {clients.length > 0 && (
            <FilaFiltros etiqueta="Filtrar por cliente" className="gap-1.5 sm:flex-wrap">
              <Chip tone="info" active={filter === null} onClick={() => setFilter(null)}>
                Todas <span className="tnum opacity-70">{all.length}</span>
              </Chip>
              {clients.map((c) => {
                const count = all.filter((p) => p.client === c).length;
                return (
                  <Chip
                    key={c}
                    tone="info"
                    active={filter === c}
                    onClick={() => setFilter(filter === c ? null : c)}
                    icon={<Building2 size={11} />}
                  >
                    {c} <span className="tnum opacity-70">{count}</span>
                  </Chip>
                );
              })}
            </FilaFiltros>
          )}
        </div>
      )}

      {projects.isLoading && <DashboardSkeleton />}

      {projects.isError && (
        <div className="card">
          <ErrorState
            title="No se han podido cargar los proyectos"
            error={projects.error}
            onRetry={() => projects.refetch()}
            retrying={projects.isFetching}
          />
        </div>
      )}

      {projects.data && all.length === 0 && (
        <div className="card flex flex-col items-center gap-3 py-16 text-center">
          {/* Plataforma de lanzamiento vacía: dibujo propio, en el trazo de la casa. */}
          <svg width="120" height="72" viewBox="0 0 120 72" fill="none" aria-hidden className="text-line">
            <path d="M18 60h84" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            <path d="M44 60v-6h20v6" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
            <path
              d="M54 54c-3-14 0-26 6-32 6 6 9 18 6 32"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinejoin="round"
            />
            <circle cx="60" cy="34" r="3" fill="var(--color-acc)" />
            <path d="M76 30c8-8 16-13 26-16" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray="4 5" />
            <circle cx="30" cy="18" r="1.3" fill="currentColor" />
            <circle cx="94" cy="42" r="1.3" fill="currentColor" />
            <circle cx="106" cy="10" r="1.6" fill="var(--color-acc-soft)" opacity=".7" />
          </svg>
          {isAdmin ? (
            <>
              <p className="text-sm text-sub">Todavía no hay proyectos. Crea el primero para empezar a desplegar.</p>
              <Button onClick={() => setCreateOpen(true)}>
                <Plus size={15} /> Crear proyecto
              </Button>
            </>
          ) : (
            <p className="text-sm text-sub">Todavía no tienes proyectos asignados. Solicita acceso a un administrador.</p>
          )}
        </div>
      )}

      {/* Solo con datos: mientras carga ya está el skeleton, y pintar además la
          rejilla vacía dejaba un hueco con margen debajo de él. */}
      {!projects.data ? null : clients.length === 0 ? (
        <div className="stagger grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-4">
          {visible.map((p) => (
            <ProjectCard key={p.id} project={p} />
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-9">
          {grouped.map(([clientName, list]) => (
            <section key={clientName || '_none'}>
              <div className="mb-3.5 flex items-center gap-3">
                <h2 className="eyebrow min-w-0 text-sub [overflow-wrap:anywhere]">
                  {clientName || 'Sin cuenta'}
                </h2>
                <span className="shrink-0 whitespace-nowrap text-xs text-subtle tnum">
                  {list.length === 1 ? '1 proyecto' : `${list.length} proyectos`}
                </span>
                <div className="h-px flex-1 bg-line" />
              </div>
              <div className="stagger grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-4">
                {list.map((p) => (
                  <ProjectCard key={p.id} project={p} />
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      {importLatched && (
        <Suspense fallback={null}>
          <RailwayImportModal open={importOpen} onClose={() => setImportOpen(false)} />
        </Suspense>
      )}

      <Modal open={createOpen} onClose={cerrarCrear} title={iaCreada ? 'Proyecto creado' : 'Nuevo proyecto'}>
        {iaCreada ? (
          <div className="space-y-4">
            <p className="text-sm text-sub">
              La IA del proyecto está activada. Esta clave se muestra una sola vez: cópiala ahora si la necesitas fuera de Skyway.
              Los servicios del proyecto la reciben como variable de entorno.
            </p>
            <div className="flex items-center gap-2 rounded-lg border border-line bg-bg/40 px-3 py-2">
              <code className="min-w-0 flex-1 break-all font-mono text-xs" aria-label="Clave de IA del proyecto">{iaCreada.key}</code>
              <CopyButton value={iaCreada.key} title="Copiar la clave" />
            </div>
            {iaCreada.notices.length > 0 && (
              <ul className="list-disc space-y-1 pl-5 text-xs text-subtle">
                {iaCreada.notices.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
            <div className="flex justify-end">
              <Button
                onClick={() => {
                  const id = iaCreada.projectId;
                  cerrarCrear();
                  navigate(`/projects/${id}?nuevo=1`);
                }}
              >
                Ir al proyecto
              </Button>
            </div>
          </div>
        ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) create.mutate();
          }}
          className="space-y-4"
        >
          <Field label="Nombre" hint="Por ejemplo: web corporativa, API interna">
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus required />
          </Field>
          {isAdmin && (
            <Field label="Cuenta de cliente (opcional)" hint="El proyecto se asigna a esa cuenta; si no existe, se crea">
              <input className="input" list="clients-list" value={client} onChange={(e) => setClient(e.target.value)} placeholder="Acme S.L." />
              <datalist id="clients-list">
                {clients.map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </Field>
          )}
          {iaDisponible && (
            <div className="flex items-start justify-between gap-3 rounded-lg border border-line p-3">
              <div className="min-w-0">
                <p className="text-sm font-medium">Activar la IA en este proyecto</p>
                <p className="mt-0.5 text-xs text-subtle">
                  {availability.data?.canActivate === false
                    ? (availability.data.reasonText ?? 'No puedes activar la IA en este proyecto.')
                    : iaSinCuenta
                      ? 'La IA se factura a una cuenta: indica la cuenta de cliente para poder activarla.'
                      : 'Skyway crea la clave de IA del proyecto, la inyecta en sus servicios y mide su consumo.'}
                </p>
              </div>
              <Toggle checked={conIa && iaPosible} onChange={setConIa} disabled={!iaPosible} label="Activar la IA en este proyecto" />
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" type="button" onClick={cerrarCrear}>
              Cancelar
            </Button>
            <Button type="submit" loading={create.isPending}>
              Crear
            </Button>
          </div>
        </form>
        )}
      </Modal>
    </div>
  );
}
