import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { FileText, Plus, Search } from 'lucide-react';
import { api } from '../api';
import { Button, Chip, EmptyState, ErrorState, PageHeader, Skeleton } from '../components/ui';
import { QuoteRow } from '../components/negocio/FilaPresupuesto';
import { QUOTE_STATUS_LABEL, QUOTE_STATUS_ORDER, QuoteListResponse, QuoteStatus } from '../negocio';
import { cx } from '../utils';

export default function PresupuestosPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const estado = (params.get('estado') ?? '') as '' | QuoteStatus;
  const [texto, setTexto] = useState(params.get('q') ?? '');
  const [busqueda, setBusqueda] = useState(texto.trim());

  // La búsqueda va al servidor con espera: una petición por pausa, no por tecla.
  useEffect(() => {
    const t = window.setTimeout(() => setBusqueda(texto.trim()), 300);
    return () => window.clearTimeout(t);
  }, [texto]);

  const qs = new URLSearchParams();
  if (estado) qs.set('status', estado);
  if (busqueda) qs.set('q', busqueda);
  const lista = useQuery({
    queryKey: ['quotes', estado, busqueda],
    queryFn: () => api.get<QuoteListResponse>(`/quotes${qs.toString() ? `?${qs}` : ''}`),
    placeholderData: (prev) => prev,
  });

  // Los contadores salen de la consulta sin filtro de estado, para que no se
  // queden a cero los demás estados al elegir uno.
  const todos = useQuery({
    queryKey: ['quotes', '', busqueda],
    queryFn: () => api.get<QuoteListResponse>(`/quotes${busqueda ? `?q=${encodeURIComponent(busqueda)}` : ''}`),
    enabled: !!estado,
    placeholderData: (prev) => prev,
  });
  const counts = (estado ? todos.data?.counts : lista.data?.counts) ?? {};
  const total = QUOTE_STATUS_ORDER.reduce((n, s) => n + (counts[s] ?? 0), 0);

  const setEstado = (s: '' | QuoteStatus) => {
    const p = new URLSearchParams(params);
    if (s) p.set('estado', s);
    else p.delete('estado');
    setParams(p, { replace: true });
  };

  const quotes = lista.data?.quotes ?? [];

  return (
    <div className="mx-auto max-w-[1120px] px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        eyebrow="Negocio"
        title="Presupuestos"
        description="Prepara, envía y sigue los presupuestos hasta que el cliente los acepta y se cobran."
        actions={
          <Button onClick={() => navigate('/quotes/new')}>
            <Plus size={15} /> Nuevo presupuesto
          </Button>
        }
        className="mb-6"
      />

      <section className="card overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-line px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="-mx-1 flex min-w-0 gap-1 overflow-x-auto px-1 [scrollbar-width:none]" role="group" aria-label="Filtrar por estado">
            <Chip active={estado === ''} onClick={() => setEstado('')}>
              Todos <span className="tnum text-subtle">{total}</span>
            </Chip>
            {QUOTE_STATUS_ORDER.map((s) => (
              <Chip key={s} active={estado === s} onClick={() => setEstado(s)}>
                {QUOTE_STATUS_LABEL[s]} <span className="tnum text-subtle">{counts[s] ?? 0}</span>
              </Chip>
            ))}
          </div>
          <label className="relative block w-full lg:w-72">
            <span className="sr-only">Buscar presupuestos</span>
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-subtle" aria-hidden />
            <input
              className="input pl-8"
              type="search"
              value={texto}
              onChange={(e) => setTexto(e.target.value)}
              placeholder="Número, cliente o título"
            />
          </label>
        </div>

        {lista.isError ? (
          <ErrorState title="No se han podido cargar los presupuestos" error={lista.error} onRetry={() => lista.refetch()} retrying={lista.isFetching} />
        ) : lista.isLoading ? (
          <div className="flex flex-col gap-3 p-4" aria-busy>
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-14 w-full" />
            ))}
          </div>
        ) : quotes.length === 0 ? (
          busqueda || estado ? (
            <EmptyState
              icon={<FileText />}
              title="Ningún presupuesto coincide"
              description="Prueba con otro estado o con otro texto de búsqueda."
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setTexto('');
                    setEstado('');
                  }}
                >
                  Restablecer filtros
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon={<FileText />}
              title="Todavía no hay presupuestos"
              description="Crea uno desde cero o a partir de una solicitud recibida desde la web."
              action={
                <Button onClick={() => navigate('/quotes/new')}>
                  <Plus size={15} /> Nuevo presupuesto
                </Button>
              }
            />
          )
        ) : (
          <div className={cx('divide-y divide-line transition-opacity', lista.isFetching && 'opacity-70')}>
            {quotes.map((q) => (
              <QuoteRow key={q.id} q={q} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
