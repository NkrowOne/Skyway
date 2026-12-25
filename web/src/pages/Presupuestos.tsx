import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { FileText, Plus } from 'lucide-react';
import { api } from '../api';
import { BarraLista, Buscador, CabeceraLista, ColumnaOrden, FiltroUnico, OpcionFiltro, SelectorOrden, useBusqueda, useOrden, useParametro } from '../components/listas';
import { Button, EmptyState, ErrorState, PageHeader, Skeleton } from '../components/ui';
import { QuoteRow, REJILLA_PRESUPUESTOS } from '../components/negocio/FilaPresupuesto';
import { COLUMNAS_PRESUPUESTOS, QUOTE_STATUS_ORDER, QUOTE_STATUS_PLURAL, QuoteListResponse, QuoteStatus } from '../negocio';
import { ordenarPor } from '../orden';
import { cx } from '../utils';

export default function PresupuestosPage() {
  const navigate = useNavigate();
  const [pedido, setEstado] = useParametro('estado');
  const estado = (QUOTE_STATUS_ORDER.some((s) => s === pedido) ? pedido : '') as '' | QuoteStatus;
  const [texto, setTexto] = useBusqueda();
  const [orden, setOrden] = useOrden(COLUMNAS_PRESUPUESTOS, 'fecha');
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
  // Qué estados tienen algún presupuesto, sin la búsqueda: los vacíos no se ofrecen. Es la misma
  // consulta con la que se abre la página, así que casi siempre ya está en la caché.
  const enTotal = useQuery({ queryKey: ['quotes', '', ''], queryFn: () => api.get<QuoteListResponse>('/quotes') });
  const counts = (estado ? todos.data?.counts : lista.data?.counts) ?? {};
  const opciones: OpcionFiltro<'' | QuoteStatus>[] = [
    { key: '', label: 'Todos', cuenta: QUOTE_STATUS_ORDER.reduce((n, s) => n + (counts[s] ?? 0), 0) },
    ...QUOTE_STATUS_ORDER.map((s) => ({ key: s, label: QUOTE_STATUS_PLURAL[s], cuenta: counts[s] ?? 0, cuantas: enTotal.data?.counts[s] ?? 0 })),
  ];

  const quotes = useMemo(() => ordenarPor(lista.data?.quotes ?? [], orden), [lista.data, orden]);

  return (
    <div className="mx-auto max-w-[1120px] px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        title="Presupuestos"
        actions={
          <Button onClick={() => navigate('/quotes/new')}>
            <Plus size={15} />
            <span>
              Nuevo<span className="max-sm:sr-only"> presupuesto</span>
            </span>
          </Button>
        }
        className="mb-6"
      />

      <section className="card overflow-hidden">
        <BarraLista
          className="border-b border-line px-4 py-3"
          filtros={
            <FiltroUnico etiqueta="Filtrar por estado" valor={estado} onChange={setEstado} opciones={opciones} />
          }
        >
          <Buscador valor={texto} onChange={setTexto} etiqueta="Buscar presupuestos" marcador="Número, cliente o título" />
          <SelectorOrden orden={orden} onChange={setOrden} conCabecera />
        </BarraLista>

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
              description="Crea el primero o parte de una solicitud."
              action={
                <Button onClick={() => navigate('/quotes/new')}>
                  <Plus size={15} /> Nuevo presupuesto
                </Button>
              }
            />
          )
        ) : (
          <>
            <CabeceraLista rejilla={REJILLA_PRESUPUESTOS}>
              <ColumnaOrden orden={orden} clave="cliente" onChange={setOrden} className="justify-self-start" />
              <ColumnaOrden orden={orden} clave="fecha" onChange={setOrden} className="justify-self-start" />
              <span>Estado</span>
              <span>Válido hasta</span>
              <ColumnaOrden orden={orden} clave="total" onChange={setOrden} className="justify-self-end" />
            </CabeceraLista>
            <div className={cx('divide-y divide-line transition-opacity', lista.isFetching && 'opacity-70')}>
              {quotes.map((q) => (
                <QuoteRow key={q.id} q={q} />
              ))}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
