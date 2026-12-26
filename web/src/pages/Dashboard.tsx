import { lazy, memo, Suspense, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { ChevronRight, MoreHorizontal, Plus, Search, TrainFront } from 'lucide-react';
import { api, listarProyectos } from '../api';
import { useLatch } from '../hooks';
import { BarraLista, Buscador, CabeceraLista, SelectorFiltro } from '../components/listas';
import { Button, CopyButton, EmptyState, ErrorState, Field, Menu, MenuItem, Modal, PageHeader, Skeleton, StatusBadge, Toggle, useToast } from '../components/ui';
import { DeploySweep } from '../components/DeployBadge';
import { BloquePendiente } from '../components/pendientes/BloquePendiente';
import { ModuleLogo, moduleFg, moduleKind } from '../components/ModuleIcon';

// El asistente de importación de Railway solo se abre desde un botón: se carga
// (React.lazy) en su 1ª apertura, no al entrar al panel.
const RailwayImportModal = lazy(() => import('../components/RailwayImportModal'));
import { Me, Project, ProjectServiceSummary } from '../types';
import type { AiAvailability, ProjectAiCreateResult } from '../aitypes';
import { cx, EMPTY_LIST, timeAgo } from '../utils';

const REJILLA_PROYECTOS = 'lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1.4fr)_9.5rem_8.5rem_1rem]';

/** Los servicios de un proyecto, con su logotipo y su nombre. */
function Servicios({ services }: { services?: ProjectServiceSummary[] }) {
  if (!services?.length) return <span className="text-subtle">Todavía no hay servicios</span>;
  const visibles = services.slice(0, 3);
  const resto = services.length - visibles.length;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {visibles.map((s) => {
        const kind = moduleKind(s);
        return (
          <span key={s.id} className="inline-flex min-w-0 max-w-full items-center gap-1.5">
            <span className="shrink-0" style={{ color: moduleFg(kind) }}>
              <ModuleLogo kind={kind} size={14} />
            </span>
            <span className="truncate">{s.name}</span>
          </span>
        );
      })}
      {resto > 0 && <span className="text-subtle">y {resto} más</span>}
    </span>
  );
}

/*
 * Un proyecto por fila: con una tarjeta por proyecto y casi siempre uno por cliente,
 * ocho clientes ocupaban tres pantallas. Memoizada: la lista se refresca cada 8 s.
 */
const FilaProyecto = memo(function FilaProyecto({ project }: { project: Project }) {
  const alertas = project.openAlerts ?? 0;
  const desplegando = project.activeDeploys ?? 0;
  return (
    <Link
      to={`/projects/${project.id}`}
      className={cx(
        'group relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 px-4 py-3 text-sm text-sub transition-colors duration-[--dur-1] hover:bg-surface2/70 focus-visible:outline-offset-[-2px] lg:min-h-[3.5rem] lg:py-2',
        REJILLA_PROYECTOS,
      )}
    >
      {desplegando > 0 && <DeploySweep />}
      <span className="min-w-0">
        <span className="block truncate text-base font-semibold leading-5 text-txt">{project.client || project.name}</span>
        <span className="block truncate text-sm text-subtle">{project.client ? project.name : 'Sin cuenta'}</span>
      </span>
      <span className="min-w-0 max-lg:order-3 max-lg:col-span-2">
        <Servicios services={project.services} />
      </span>
      <span className="truncate text-subtle max-lg:hidden">{project.lastDeployAt ? timeAgo(project.lastDeployAt) : 'Sin desplegar'}</span>
      <span className="flex max-lg:justify-self-end">
        {desplegando > 0 ? (
          <StatusBadge tone="info" pulse label={desplegando === 1 ? 'Desplegando' : `${desplegando} desplegando`} />
        ) : alertas > 0 ? (
          <StatusBadge tone="err" label={alertas === 1 ? '1 alerta' : `${alertas} alertas`} />
        ) : (
          <StatusBadge tone="ok" label="Sin alertas" />
        )}
      </span>
      <ChevronRight size={16} aria-hidden className="text-subtle transition-colors group-hover:text-txt max-lg:hidden" />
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
    <div aria-busy className="card flex flex-col gap-3 p-5">
      {Array.from({ length: 6 }).map((_, i) => (
        <Skeleton key={i} className="h-10 w-full" />
      ))}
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

  const visible = useMemo(() => {
    let list = filter === null ? all : all.filter((p) => p.client === filter);
    if (projectQuery.trim()) {
      const q = projectQuery.toLowerCase().trim();
      list = list.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.slug.toLowerCase().includes(q) ||
          (p.client ?? '').toLowerCase().includes(q) ||
          (p.services ?? []).some((s) => s.name.toLowerCase().includes(q)),
      );
    }
    return [...list].sort(compararProyectos);
  }, [all, filter, projectQuery]);

  return (
    <div className="mx-auto max-w-[70rem] px-4 py-7 sm:px-8 sm:py-8">
      <PageHeader
        className="mb-6"
        title={isAdmin ? 'Inicio' : 'Proyectos'}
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
                    className="press flex h-10 w-10 items-center justify-center rounded-lg border border-line2 bg-surface text-txt hover:bg-surface2"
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

      {/* Lo primero que ve el propietario: lo que espera a que haga algo. Solo
          administración: cruza cobros y avisos de todas las cuentas. */}
      {isAdmin && <BloquePendiente />}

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

      {all.length > 0 && (
        <section className="card overflow-hidden" aria-labelledby="proyectos-titulo">
          <BarraLista
            className="border-b border-line px-4 py-3"
            filtros={
              <h2 id="proyectos-titulo" className="flex items-baseline gap-2 text-base font-semibold">
                Proyectos
                <span className="tnum text-sm font-normal text-subtle">
                  {totalProjects} · {totalServices === 1 ? '1 servicio' : `${totalServices} servicios`}
                </span>
              </h2>
            }
          >
            <Buscador valor={projectQuery} onChange={setProjectQuery} etiqueta="Buscar proyectos" marcador="Cliente, proyecto o servicio" />
            {clients.length > 1 && (
              <SelectorFiltro nombre="Cliente" todos="Todos los clientes" valor={filter ?? ''} opciones={clients.map((c) => ({ valor: c, texto: c }))} onChange={(v) => setFilter(v || null)} />
            )}
          </BarraLista>
          {visible.length === 0 ? (
            <EmptyState compact icon={<Search />} title="Ningún proyecto coincide" />
          ) : (
            <>
              <CabeceraLista rejilla={REJILLA_PROYECTOS}>
                <span>Cliente</span>
                <span>Servicios</span>
                <span>Último despliegue</span>
                <span>Estado</span>
              </CabeceraLista>
              <div className="divide-y divide-line">
                {visible.map((p) => (
                  <FilaProyecto key={p.id} project={p} />
                ))}
              </div>
            </>
          )}
        </section>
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
              <input className="input" list="clients-list" value={client} onChange={(e) => setClient(e.target.value)} placeholder="Ej.: Acme S.L." />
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
