import { type ReactNode, useMemo, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Boxes, Building2, FileText, History, Inbox, Mail, Receipt, Send, Sparkles, Users2 } from 'lucide-react';
import { api } from '../../api';
import {
  actorLegible,
  agruparPorDia,
  CATEGORIA_LABEL,
  CATEGORIAS_ACTIVIDAD,
  CategoriaActividad,
  destinoActividad,
  ElementoActividad,
  PaginaActividad,
  unirPaginas,
} from '../../cuenta';
import { cx } from '../../utils';
import { Button, Chip, EmptyState, ErrorState, Skeleton } from '../ui';

const PAGINA = 40;

const ICONO: Record<CategoriaActividad, ReactNode> = {
  quote: <FileText size={14} />,
  billing: <Receipt size={14} />,
  mail: <Mail size={14} />,
  ai: <Sparkles size={14} />,
  service: <Boxes size={14} />,
  team: <Users2 size={14} />,
  account: <Building2 size={14} />,
  request: <Inbox size={14} />,
  email: <Send size={14} />,
};

const HORA = new Intl.DateTimeFormat('es-ES', { hour: '2-digit', minute: '2-digit' });

/**
 * Pestaña «Actividad»: todo lo que ha pasado en la cuenta, por días. La
 * administración ve también lo interno (marcado); el propietario recibe del
 * servidor solo lo suyo, con sus textos. `ruta`: de dónde sale, si no es de la
 * ficha de la cuenta («Ver como el cliente»).
 */
export function ActividadTab({ workspaceId, isAdmin, onOpenTab, ruta }: { workspaceId: string; isAdmin: boolean; onOpenTab?: (tab: string) => void; ruta?: string }) {
  const [filtro, setFiltro] = useState<CategoriaActividad | 'todo'>('todo');
  const q = useInfiniteQuery({
    queryKey: ['ws-timeline', workspaceId, ruta ?? ''],
    queryFn: ({ pageParam }) =>
      api.get<PaginaActividad>(ruta ? `${ruta}${pageParam ? `?before=${encodeURIComponent(pageParam)}` : ''}` : `/workspaces/${workspaceId}/timeline?limit=${PAGINA}${pageParam ? `&before=${encodeURIComponent(pageParam)}` : ''}`),
    initialPageParam: '' as string,
    getNextPageParam: (ultima) => ultima.nextBefore ?? undefined,
  });
  const todos = useMemo(() => unirPaginas(q.data?.pages ?? []), [q.data?.pages]);
  const presentes = useMemo(() => new Set(todos.map((i) => i.category)), [todos]);
  const visibles = useMemo(() => (filtro === 'todo' ? todos : todos.filter((i) => i.category === filtro)), [todos, filtro]);
  const grupos = useMemo(() => agruparPorDia(visibles), [visibles]);

  if (q.isLoading) {
    return (
      <div className="card flex flex-col gap-3 p-5" aria-busy="true">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-12" />
        <Skeleton className="h-12" />
        <Skeleton className="h-12" />
      </div>
    );
  }
  if (q.isError) {
    return (
      <div className="card">
        <ErrorState title="No se ha podido cargar la actividad" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      </div>
    );
  }
  if (todos.length === 0) {
    return (
      <div className="card">
        <EmptyState
          icon={<History />}
          title="Todavía no hay actividad"
          description="Aquí aparecerán los presupuestos, las facturas, los cambios de servicios, el correo y el equipo de la cuenta."
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filtrar por categoría">
        <Chip onClick={() => setFiltro('todo')} active={filtro === 'todo'}>
          Todo
        </Chip>
        {CATEGORIAS_ACTIVIDAD.filter((c) => presentes.has(c) || filtro === c).map((c) => (
          <Chip key={c} onClick={() => setFiltro(c)} active={filtro === c} icon={ICONO[c]}>
            {CATEGORIA_LABEL[c]}
          </Chip>
        ))}
      </div>

      {grupos.length === 0 ? (
        <div className="card">
          <EmptyState
            compact
            icon={ICONO[filtro as CategoriaActividad]}
            title={q.hasNextPage ? `Sin resultados de «${CATEGORIA_LABEL[filtro as CategoriaActividad]}» en la actividad cargada` : `Sin actividad de «${CATEGORIA_LABEL[filtro as CategoriaActividad]}» en la cuenta`}
            description={q.hasNextPage ? 'Pulsa «Cargar más» para buscar en fechas anteriores.' : undefined}
          />
        </div>
      ) : (
        grupos.map((g) => (
          <section key={g.clave} className="card">
            <h2 className="border-b border-line px-4 py-2.5 text-xs font-semibold text-sub">{g.rotulo}</h2>
            <ol>
              {g.items.map((it, i) => (
                <Fila key={it.id} it={it} isAdmin={isAdmin} primera={i === 0} onOpenTab={onOpenTab} />
              ))}
            </ol>
          </section>
        ))
      )}

      {q.hasNextPage && (
        <div className="flex justify-center">
          <Button variant="secondary" onClick={() => q.fetchNextPage()} loading={q.isFetchingNextPage}>
            Cargar más
          </Button>
        </div>
      )}
      {q.isFetchNextPageError && <p className="text-center text-xs text-err">No se ha podido cargar más actividad. Vuelve a intentarlo.</p>}
    </div>
  );
}

function Fila({ it, isAdmin, primera, onOpenTab }: { it: ElementoActividad; isAdmin: boolean; primera: boolean; onOpenTab?: (tab: string) => void }) {
  const destino = destinoActividad(it.link, isAdmin);
  const claseEnlace = 'inline-flex items-center gap-1 text-xs font-medium text-acc-soft hover:underline max-sm:py-1';
  return (
    <li className={cx('flex gap-3 px-4 py-3', !primera && 'border-t border-line')}>
      <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-line bg-surface2 text-sub" title={CATEGORIA_LABEL[it.category]} aria-hidden>
        {ICONO[it.category]}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-3">
          <p className="min-w-0 flex-1 break-words text-sm font-medium">
            {it.title}
            {isAdmin && it.internal && (
              <Chip size="sm" className="ml-2 align-middle" title="Solo lo ve la administración">
                Interno
              </Chip>
            )}
          </p>
          <time dateTime={new Date(it.ts).toISOString()} className="shrink-0 tnum text-xs text-subtle">
            {HORA.format(new Date(it.ts))}
          </time>
        </div>
        {it.detail && <p className="mt-0.5 break-words text-xs leading-5 text-sub">{it.detail}</p>}
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          {it.actor && <span className="break-all text-xs text-subtle">{actorLegible(it.actor)}</span>}
          {destino?.kind === 'ruta' && (
            <Link to={destino.to} className={claseEnlace}>
              {destino.label} <ArrowUpRight size={12} aria-hidden />
            </Link>
          )}
          {destino?.kind === 'pestana' && onOpenTab && (
            <button type="button" onClick={() => onOpenTab(destino.tab)} className={claseEnlace}>
              {destino.label} <ArrowUpRight size={12} aria-hidden />
            </button>
          )}
        </div>
      </div>
    </li>
  );
}
