import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, Building2, FilePlus2, FileText, Inbox, Mail, Package, Phone, Trash2 } from 'lucide-react';
import { api } from '../api';
import { coincide } from '../busqueda';
import { BarraLista, Buscador, FilaFiltros, SelectorFiltro, useBusqueda } from '../components/listas';
import { Button, Chip, ConfirmModal, EmptyState, ErrorState, Field, PageHeader, Segmented, Skeleton, StatusBadge, useToast } from '../components/ui';
import {
  QuoteAdmin,
  REQUEST_KIND_LABEL,
  REQUEST_SOURCE_LABEL,
  REQUEST_STATUS_LABEL,
  REQUEST_STATUS_TONE,
  RequestKind,
  RequestListResponse,
  RequestRow,
  RequestStatus,
  fechaHora,
  metaLabel,
  metaValue,
} from '../negocio';
import { useMediaQuery } from '../hooks';
import { productosDeSolicitud } from '../lanzamiento';
import { cx, timeAgo } from '../utils';

const ESTADOS: RequestStatus[] = ['new', 'in_progress', 'done', 'archived'];
const TIPOS: RequestKind[] = ['quote', 'change', 'support', 'other'];

export default function SolicitudesPage() {
  const [params, setParams] = useSearchParams();
  const estado = (params.get('estado') ?? '') as '' | RequestStatus;
  const tipo = (params.get('tipo') ?? '') as '' | RequestKind;
  const seleccion = params.get('id');
  const ancho = useMediaQuery('(min-width: 1024px)');

  const qs = new URLSearchParams();
  if (estado) qs.set('status', estado);
  if (tipo) qs.set('kind', tipo);
  const lista = useQuery({
    queryKey: ['requests', estado, tipo],
    queryFn: () => api.get<RequestListResponse>(`/requests${qs.toString() ? `?${qs}` : ''}`),
    placeholderData: (prev) => prev,
  });

  const setParam = (k: string, v: string) => {
    const p = new URLSearchParams(params);
    if (v) p.set(k, v);
    else p.delete(k);
    setParams(p, { replace: k !== 'id' });
  };

  const [texto, setTexto] = useBusqueda();
  const requests = useMemo(
    () => (lista.data?.requests ?? []).filter((r) => coincide([r.company, r.name, r.email, r.phone, r.subject, r.message], texto)),
    [lista.data, texto],
  );
  const filtrada = !!(estado || tipo || texto.trim());
  const nuevas = lista.data?.counts.new ?? 0;
  const restablecer = () => {
    setTexto('');
    const p = new URLSearchParams(params);
    for (const k of ['estado', 'tipo', 'q']) p.delete(k);
    setParams(p, { replace: true });
  };

  const listaVisible = ancho || !seleccion;
  const detalleVisible = !!seleccion;

  return (
    <div className="mx-auto max-w-[1120px] px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader eyebrow="Negocio" title="Solicitudes" className="mb-6" />

      <div className={cx('grid grid-cols-[minmax(0,1fr)] gap-5', seleccion && ancho && 'lg:grid-cols-[minmax(0,400px)_minmax(0,1fr)]')}>
        {listaVisible && (
          <section className="card min-w-0 self-start overflow-hidden">
            <BarraLista
              // Con una solicitud abierta la lista se estrecha: la barra vuelve a sus dos líneas.
              className={cx('border-b border-line px-4 py-3', seleccion && 'lg:!flex-col lg:!items-stretch lg:!gap-2.5')}
              filtros={
                <FilaFiltros etiqueta="Filtrar por estado">
                  <Chip active={estado === ''} onClick={() => setParam('estado', '')}>
                    Todas
                  </Chip>
                  {ESTADOS.map((s) => (
                    <Chip key={s} active={estado === s} onClick={() => setParam('estado', s)}>
                      {REQUEST_STATUS_LABEL[s]}
                      {s === 'new' && nuevas > 0 && <span className="tnum text-acc-soft">{nuevas}</span>}
                    </Chip>
                  ))}
                </FilaFiltros>
              }
            >
              <Buscador valor={texto} onChange={setTexto} etiqueta="Buscar solicitudes" marcador="Negocio, correo o asunto" />
              <SelectorFiltro
                nombre="Tipo"
                todos="Todos los tipos"
                valor={tipo}
                opciones={TIPOS.map((k) => ({ valor: k, texto: REQUEST_KIND_LABEL[k] }))}
                onChange={(v) => setParam('tipo', v)}
              />
            </BarraLista>
            {lista.isError ? (
              <ErrorState compact title="No se han podido cargar las solicitudes" error={lista.error} onRetry={() => lista.refetch()} retrying={lista.isFetching} />
            ) : lista.isLoading ? (
              <div className="flex flex-col gap-3 p-4" aria-busy>
                {Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className="h-14 w-full" />
                ))}
              </div>
            ) : requests.length === 0 ? (
              <EmptyState
                compact
                icon={<Inbox />}
                title={filtrada ? 'Ninguna solicitud coincide' : 'No hay solicitudes'}
                description={filtrada ? undefined : 'Las solicitudes del formulario de la web y del Área de clientes aparecerán aquí.'}
                action={
                  filtrada && (
                    <Button variant="secondary" size="sm" onClick={restablecer}>
                      Restablecer filtros
                    </Button>
                  )
                }
              />
            ) : (
              <ul className={cx('divide-y divide-line', lista.isFetching && 'opacity-70')}>
                {requests.map((r) => (
                  <li key={r.id}>
                    <button
                      type="button"
                      onClick={() => setParam('id', r.id)}
                      aria-current={seleccion === r.id}
                      className={cx(
                        'flex w-full flex-col gap-1 px-4 py-3 text-left transition-colors hover:bg-surface2/60',
                        seleccion === r.id && 'bg-acc/[.10] shadow-[inset_2px_0_0_var(--color-cursor)]',
                      )}
                    >
                      <span className="flex items-center justify-between gap-2">
                        <span className={cx('min-w-0 truncate text-sm', r.status === 'new' ? 'font-semibold text-txt' : 'text-txt')}>
                          {r.company || r.name || r.email}
                        </span>
                        <span className="shrink-0 text-xs text-subtle">{timeAgo(r.createdAt)}</span>
                      </span>
                      <span className="truncate text-xs text-sub">{r.subject || r.message}</span>
                      <span className="flex flex-wrap items-center gap-1.5">
                        <StatusBadge tone={REQUEST_STATUS_TONE[r.status]} label={REQUEST_STATUS_LABEL[r.status]} />
                        <Chip size="sm">{REQUEST_KIND_LABEL[r.kind]}</Chip>
                        {r.quoteId && (
                          <Chip size="sm" icon={<FileText size={10} />}>
                            Con presupuesto
                          </Chip>
                        )}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {detalleVisible && seleccion && (
          <Detalle
            key={seleccion}
            id={seleccion}
            fila={lista.data?.requests.find((r) => r.id === seleccion) ?? null}
            onVolver={() => setParam('id', '')}
            mostrarVolver={!ancho}
          />
        )}
      </div>
    </div>
  );
}

function Detalle({ id, fila, onVolver, mostrarVolver }: { id: string; fila: RequestRow | null; onVolver: () => void; mostrarVolver: boolean }) {
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const q = useQuery({
    queryKey: ['request', id],
    queryFn: () => api.get<{ request: RequestRow }>(`/requests/${id}`),
    placeholderData: fila ? { request: fila } : undefined,
  });
  const r = q.data?.request;
  const [notas, setNotas] = useState(r?.notes ?? '');
  const [borrando, setBorrando] = useState(false);
  const notasGuardadas = r?.notes ?? '';
  useEffect(() => setNotas(notasGuardadas), [notasGuardadas]);

  const refrescar = () => {
    queryClient.invalidateQueries({ queryKey: ['requests'] });
    queryClient.invalidateQueries({ queryKey: ['request', id] });
    queryClient.invalidateQueries({ queryKey: ['requests-new'] });
  };

  const patch = useMutation({
    mutationFn: (body: { status?: RequestStatus; notes?: string }) => api.patch<{ request: RequestRow }>(`/requests/${id}`, body),
    onSuccess: (res, body) => {
      if (res?.request) queryClient.setQueryData(['request', id], res);
      refrescar();
      toast(body.notes !== undefined ? 'Notas guardadas' : 'Estado actualizado', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const borrar = useMutation({
    mutationFn: () => api.del(`/requests/${id}`),
    onSuccess: () => {
      setBorrando(false);
      toast('Solicitud eliminada', 'ok');
      queryClient.invalidateQueries({ queryKey: ['requests'] });
      queryClient.invalidateQueries({ queryKey: ['requests-new'] });
      onVolver();
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const crearPresupuesto = useMutation({
    mutationFn: () => api.post<{ quote: QuoteAdmin }>(`/requests/${id}/quote`),
    onSuccess: (res) => {
      refrescar();
      queryClient.invalidateQueries({ queryKey: ['quotes'] });
      toast(`Borrador ${res.quote.number} creado con los datos de la solicitud`, 'ok');
      navigate(`/quotes/${res.quote.id}/edit`);
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Abrir una solicitud nueva la pasa a «En curso»: así el contador de la
  // navegación refleja lo que de verdad queda por mirar.
  const marcada = useRef(false);
  useEffect(() => {
    if (!r || r.status !== 'new' || marcada.current) return;
    marcada.current = true;
    api
      .patch(`/requests/${id}`, { status: 'in_progress' })
      .then(() => {
        queryClient.invalidateQueries({ queryKey: ['requests'] });
        queryClient.invalidateQueries({ queryKey: ['request', id] });
        queryClient.invalidateQueries({ queryKey: ['requests-new'] });
      })
      .catch(() => {
        /* si falla, sigue como nueva: no hay nada que deshacer */
      });
  }, [r, id, queryClient]);

  if (q.isError && !r) {
    return (
      <section className="card">
        {mostrarVolver && <VolverBtn onClick={onVolver} />}
        <ErrorState title="No se ha podido cargar la solicitud" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
      </section>
    );
  }
  if (!r) {
    return (
      <section className="card p-5" aria-busy>
        <Skeleton className="h-6 w-48" />
        <Skeleton className="mt-4 h-32 w-full" />
      </section>
    );
  }

  // Los productos pedidos (`meta.items`) tienen su propio bloque: como texto serían JSON crudo.
  const pedidos = productosDeSolicitud(r.meta);
  const meta = Object.entries(r.meta ?? {}).filter(
    ([k, v]) => !(k === 'items' && pedidos.length > 0) && (Array.isArray(v) ? v.length > 0 : String(v).trim() !== ''),
  );

  return (
    <section className="card min-w-0 self-start">
      {mostrarVolver && <VolverBtn onClick={onVolver} />}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-4">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-xs text-subtle">
            <Chip size="sm">{REQUEST_KIND_LABEL[r.kind]}</Chip>
            {REQUEST_SOURCE_LABEL[r.source] ?? r.source} · {fechaHora(r.createdAt)}
          </p>
          <h2 className="mt-1.5 break-words text-lg font-semibold">{r.subject || `Solicitud de ${r.name || r.email}`}</h2>
        </div>
        {r.quoteId ? (
          <Link
            to={`/quotes/${r.quoteId}`}
            className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line bg-surface2 px-3.5 text-sm font-medium text-txt hover:border-line2"
          >
            <FileText size={14} /> Ver presupuesto
          </Link>
        ) : (
          <Button onClick={() => crearPresupuesto.mutate()} loading={crearPresupuesto.isPending}>
            <FilePlus2 size={14} /> {pedidos.length > 0 ? 'Crear presupuesto con la solicitud' : 'Crear presupuesto'}
          </Button>
        )}
      </div>

      <div className="grid gap-5 px-5 py-4">
        <dl className="grid gap-3 sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="text-xs text-subtle">Nombre</dt>
            <dd className="mt-0.5 break-words text-sm">{r.name || '—'}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs text-subtle">Empresa</dt>
            <dd className="mt-0.5 break-words text-sm">{r.company || '—'}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs text-subtle">Correo electrónico</dt>
            <dd className="mt-0.5 break-all text-sm">
              <a href={`mailto:${r.email}`} className="inline-flex items-center gap-1 text-acc-soft hover:underline">
                <Mail size={12} aria-hidden /> {r.email}
              </a>
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs text-subtle">Teléfono</dt>
            <dd className="mt-0.5 text-sm">
              {r.phone ? (
                <a href={`tel:${r.phone.replace(/\s/g, '')}`} className="inline-flex items-center gap-1 text-acc-soft hover:underline">
                  <Phone size={12} aria-hidden /> {r.phone}
                </a>
              ) : (
                '—'
              )}
            </dd>
          </div>
          {r.workspaceId && (
            <div className="min-w-0 sm:col-span-2">
              <dt className="text-xs text-subtle">Cuenta</dt>
              <dd className="mt-0.5 text-sm">
                <Link to={`/workspaces/${r.workspaceId}`} className="inline-flex items-center gap-1 text-acc-soft hover:underline">
                  <Building2 size={12} aria-hidden /> {r.workspaceName ?? 'Ver cuenta'}
                </Link>
                {r.userEmail && <span className="text-subtle"> · enviada por {r.userEmail}</span>}
              </dd>
            </div>
          )}
        </dl>

        <div>
          <p className="eyebrow mb-1.5 text-subtle">Mensaje</p>
          <p className="whitespace-pre-wrap break-words rounded-lg border border-line bg-surface2/40 px-3 py-2.5 text-sm leading-6 text-txt">{r.message}</p>
        </div>

        {pedidos.length > 0 && (
          <div>
            <p className="eyebrow mb-1.5 text-subtle">Productos pedidos</p>
            <ul className="divide-y divide-line rounded-lg border border-line">
              {pedidos.map((it, i) => (
                <li key={`${it.productId}-${i}`} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                  <span className="flex min-w-0 items-center gap-2">
                    <Package size={13} className="shrink-0 text-subtle" aria-hidden />
                    <span className="min-w-0 break-words">{it.name}</span>
                  </span>
                  <span className="shrink-0 tnum text-sub">× {it.qty.toLocaleString('es-ES')}</span>
                </li>
              ))}
            </ul>
            <p className="mt-1.5 text-xs text-subtle">
              {r.quoteId ? (
                <>
                  Ya tiene presupuesto con estos productos:{' '}
                  <Link to={`/quotes/${r.quoteId}`} className="text-acc-soft hover:underline">
                    verlo
                  </Link>
                  .
                </>
              ) : (
                '«Crear presupuesto con la solicitud» incluye estas líneas, al precio del catálogo.'
              )}
            </p>
          </div>
        )}

        {meta.length > 0 && (
          <div>
            <p className="eyebrow mb-1.5 text-subtle">Detalles del formulario</p>
            <dl className="divide-y divide-line rounded-lg border border-line">
              {meta.map(([k, v]) => (
                <div key={k} className="flex flex-col gap-0.5 px-3 py-2 sm:flex-row sm:gap-4">
                  <dt className="shrink-0 text-xs text-subtle sm:w-44">{metaLabel(k)}</dt>
                  <dd className="min-w-0 break-words text-sm">{metaValue(v)}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}

        <Field label="Estado" group>
          <Segmented
            size="sm"
            label="Estado de la solicitud"
            value={r.status}
            onChange={(s) => s !== r.status && patch.mutate({ status: s })}
            options={ESTADOS.map((s) => ({ key: s, label: REQUEST_STATUS_LABEL[s] }))}
            className="max-w-full overflow-x-auto"
          />
        </Field>

        <div>
          <Field label="Notas internas" hint="Solo las ve la administración.">
            <textarea className="input min-h-20" value={notas} onChange={(e) => setNotas(e.target.value)} />
          </Field>
          <div className="mt-2 flex justify-end">
            <Button size="sm" variant="secondary" onClick={() => patch.mutate({ notes: notas })} loading={patch.isPending && patch.variables?.notes !== undefined} disabled={notas === notasGuardadas}>
              Guardar notas
            </Button>
          </div>
        </div>

        <div className="flex justify-end border-t border-line pt-4">
          <Button variant="danger" size="sm" onClick={() => setBorrando(true)}>
            <Trash2 size={13} /> Eliminar solicitud
          </Button>
        </div>
      </div>

      <ConfirmModal
        open={borrando}
        onClose={() => setBorrando(false)}
        onConfirm={() => borrar.mutate()}
        title="Eliminar solicitud"
        message={`Se eliminará la solicitud de ${r.name || r.email}. Para retirarla solo de la bandeja, archívala.`}
        loading={borrar.isPending}
      />
    </section>
  );
}

function VolverBtn({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="tap flex items-center gap-1.5 px-5 pt-4 text-xs text-subtle hover:text-txt">
      <ArrowLeft size={13} /> Solicitudes
    </button>
  );
}
