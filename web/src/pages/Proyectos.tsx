import { memo, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Boxes, Eye, Search } from 'lucide-react';
import { listarProyectos } from '../api';
import { DeploySweep } from '../components/DeployBadge';
import { ModuleBadge, moduleKind } from '../components/ModuleIcon';
import { BarraLista, Buscador, SelectorFiltro, useBusqueda, useParametro } from '../components/listas';
import { Chip, EmptyState, ErrorState, PageHeader, Skeleton, StatusBadge } from '../components/ui';
import { buscarProyectos, porCliente, type GrupoCliente } from '../proyectos';
import { Project } from '../types';
import { cx, EMPTY_LIST, timeAgo } from '../utils';

// Cada cliente ocupa tantas columnas como proyectos tiene: los de uno solo comparten fila.
const COLUMNAS = 'md:grid-cols-2 xl:grid-cols-3';
const ancho = (n: number) => (n === 1 ? '' : n === 2 ? 'md:col-span-2' : 'md:col-span-2 xl:col-span-3');
const interior = (n: number) => (n === 1 ? '' : n === 2 ? 'md:grid-cols-2' : COLUMNAS);
const VISIBLES = 4;

// Memoizada: la lista se refresca cada 8 s.
const TarjetaProyecto = memo(function TarjetaProyecto({ project: p }: { project: Project }) {
  const alertas = p.openAlerts ?? 0;
  const desplegando = p.activeDeploys ?? 0;
  const servicios = p.services ?? [];
  const resto = servicios.length - VISIBLES;
  return (
    <Link to={`/projects/${p.id}`} className="card card-hover relative flex min-w-0 flex-col gap-3 p-4">
      {desplegando > 0 && <DeploySweep />}
      <span className="flex items-start justify-between gap-3">
        <span className="line-clamp-2 min-w-0 text-base font-semibold leading-6 text-txt [overflow-wrap:anywhere]">{p.name}</span>
        <span className="shrink-0">
          {desplegando > 0 ? (
            <StatusBadge tone="info" pulse label={desplegando === 1 ? 'Desplegando' : `${desplegando} desplegando`} />
          ) : alertas > 0 ? (
            <StatusBadge tone="err" label={alertas === 1 ? '1 alerta' : `${alertas} alertas`} />
          ) : (
            <StatusBadge tone="ok" label="Sin alertas" />
          )}
        </span>
      </span>
      <span className="flex flex-1 flex-wrap content-start gap-1.5">
        {servicios.length === 0 && <span className="text-sm text-subtle">Todavía no hay servicios</span>}
        {servicios.slice(0, VISIBLES).map((s) => (
          <ModuleBadge key={s.id} kind={moduleKind(s)} name={s.name} />
        ))}
        {resto > 0 && <Chip size="sm">+{resto}</Chip>}
      </span>
      <span className="text-xs text-subtle">{p.lastDeployAt ? `Último despliegue ${timeAgo(p.lastDeployAt)}` : 'Sin desplegar'}</span>
    </Link>
  );
});

function Cliente({ grupo: g }: { grupo: GrupoCliente }) {
  return (
    // Las dos filas son de la rejilla de fuera: un nombre en dos líneas no descuadra las tarjetas de al lado.
    <section aria-label={g.cliente ?? 'Sin cuenta'} className={cx('row-span-2 grid min-w-0 grid-rows-subgrid gap-y-2.5', ancho(g.proyectos.length))}>
      <div className="flex min-w-0 items-end justify-between gap-4">
        <h2 className="flex min-w-0 items-baseline gap-2 text-lg font-semibold leading-6">
          <span className="line-clamp-2 min-w-0 [overflow-wrap:anywhere]">{g.cliente ?? 'Sin cuenta'}</span>
          {g.proyectos.length > 1 && <span className="tnum shrink-0 text-sm font-normal text-subtle">{g.proyectos.length} proyectos</span>}
        </h2>
        {g.cuentaId && (
          <span className="mb-0.5 flex shrink-0 items-center gap-4 text-sm font-medium text-acc-soft">
            <Link to={`/workspaces/${g.cuentaId}/vista`} aria-label={`Vista del cliente: ${g.cliente}`} className="tap inline-flex items-center gap-1.5 hover:underline">
              <Eye size={14} aria-hidden /> Vista del cliente
            </Link>
            <Link to={`/workspaces/${g.cuentaId}`} aria-label={`Cuenta de ${g.cliente}`} className="tap inline-flex items-center hover:underline">
              Cuenta
            </Link>
          </span>
        )}
      </div>
      <div className={cx('grid gap-4', interior(g.proyectos.length))}>
        {g.proyectos.map((p) => (
          <TarjetaProyecto key={p.id} project={p} />
        ))}
      </div>
    </section>
  );
}

/** Los proyectos de cada cliente, con sus servicios a la vista. La lista compacta está en Inicio. */
export default function ProyectosPage() {
  const q = useQuery({ queryKey: ['projects'], queryFn: listarProyectos, refetchInterval: 8000 });
  const [texto, setTexto] = useBusqueda();
  const [cuenta, setCuenta] = useParametro('cuenta');
  const todos = q.data?.projects ?? EMPTY_LIST;
  const clientes = useMemo(() => porCliente(todos).filter((g) => g.cuentaId), [todos]);
  const grupos = useMemo(() => porCliente(buscarProyectos(todos, texto).filter((p) => !cuenta || p.workspace_id === cuenta)), [todos, texto, cuenta]);

  return (
    <div className="mx-auto max-w-[70rem] px-4 py-7 sm:px-8 sm:py-8">
      <PageHeader className="mb-6" title="Proyectos por cliente" />
      {q.isLoading && (
        <div className={cx('grid gap-4', COLUMNAS)} aria-busy>
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-32 w-full" />
          ))}
        </div>
      )}
      {q.isError && (
        <div className="card">
          <ErrorState title="No se han podido cargar los proyectos" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
        </div>
      )}
      {q.data && todos.length === 0 && (
        <div className="card">
          <EmptyState icon={<Boxes />} title="Todavía no hay proyectos" />
        </div>
      )}
      {todos.length > 0 && (
        <>
          <BarraLista
            className="mb-7"
            filtros={
              <span className="tnum text-sm text-subtle">
                {clientes.length === 1 ? '1 cliente' : `${clientes.length} clientes`} · {todos.length === 1 ? '1 proyecto' : `${todos.length} proyectos`}
              </span>
            }
          >
            <Buscador valor={texto} onChange={setTexto} etiqueta="Buscar proyectos" marcador="Cliente, proyecto o servicio" />
            {clientes.length > 1 && (
              <SelectorFiltro nombre="Cliente" todos="Todos los clientes" valor={cuenta ?? ''} opciones={clientes.map((g) => ({ valor: g.cuentaId!, texto: g.cliente ?? '' }))} onChange={setCuenta} />
            )}
          </BarraLista>
          {grupos.length === 0 ? (
            <div className="card">
              <EmptyState compact icon={<Search />} title="Ningún proyecto coincide" />
            </div>
          ) : (
            <div className={cx('grid gap-x-4 gap-y-8', COLUMNAS)}>
              {grupos.map((g) => (
                <Cliente key={g.cuentaId ?? g.cliente ?? ''} grupo={g} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
