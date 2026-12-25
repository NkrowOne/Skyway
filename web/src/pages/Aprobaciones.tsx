import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, CircleAlert, CircleHelp, Clock, ExternalLink, Undo2, XCircle, type LucideIcon } from 'lucide-react';
import { api, ApiError } from '../api';
import { CLAVE_PENDIENTES } from '../components/pendientes/tipos';
import { Button, CopyButton, EmptyState, ErrorState, PageHeader, Skeleton, StatusBadge } from '../components/ui';
import { useMediaQuery } from '../hooks';
import type { Aprobacion, AprobacionCompleta, FichaAprobacion } from '../plataforma';
import { cx, fmtDateTime, timeAgo } from '../utils';

/*
 * «Por aprobar»: lo que ha preparado un agente y solo se hace con el sí de una
 * persona. Lo que se lee aquí lo escribe Skyway con lo guardado, y se aprueba con su
 * huella: si algo cambia mientras tanto, no se ejecuta (`docs/FUNCIONALIDAD.md` §7.2.4).
 */

const ESTADO: Record<Aprobacion['estado'], { tone: 'ok' | 'warn' | 'err' | 'neutral'; label: string; icono: LucideIcon }> = {
  pendiente: { tone: 'warn', label: 'Por aprobar', icono: Clock },
  ejecutando: { tone: 'warn', label: 'Sin confirmar', icono: CircleHelp },
  hecha: { tone: 'ok', label: 'Aprobada', icono: CheckCircle2 },
  fallida: { tone: 'err', label: 'No completada', icono: CircleAlert },
  rechazada: { tone: 'err', label: 'Rechazada', icono: XCircle },
  retirada: { tone: 'neutral', label: 'Retirada', icono: Undo2 },
  caducada: { tone: 'neutral', label: 'Caducada', icono: Clock },
};

function Estado({ estado }: { estado: Aprobacion['estado'] }) {
  const { tone, label, icono: Icono } = ESTADO[estado];
  return <StatusBadge pill dot={false} tone={tone} label={<><Icono size={12} aria-hidden /> {label}</>} />;
}

const CLAVE = ['aprobaciones'];
const mensaje = (e: unknown): string => (e instanceof ApiError || e instanceof Error ? e.message : 'Ha ocurrido un error inesperado.');

export default function AprobacionesPage() {
  const [params, setParams] = useSearchParams();
  const elegida = params.get('id');
  const ancho = useMediaQuery('(min-width: 1024px)');
  const lista = useQuery({
    queryKey: CLAVE,
    queryFn: () => api.get<{ pendientes: Aprobacion[]; decididas: Aprobacion[] }>('/aprobaciones'),
    refetchInterval: 30_000,
  });
  const { pendientes = [], decididas = [] } = lista.data ?? {};
  const abrir = (id: string) => setParams({ id });

  return (
    <div className="mx-auto max-w-[1120px] px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader title="Por aprobar" className="mb-6" />
      <div className={cx('grid grid-cols-[minmax(0,1fr)] gap-5', elegida && ancho && 'lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)]')}>
        {(ancho || !elegida) && (
          <div className="min-w-0 space-y-5 self-start">
            <section className="card overflow-hidden">
              {lista.isLoading ? (
                <div className="space-y-2 p-4" aria-busy>
                  <Skeleton className="h-12" />
                  <Skeleton className="h-12" />
                </div>
              ) : lista.isError ? (
                <ErrorState compact title="No se ha podido cargar la lista" error={lista.error} onRetry={() => lista.refetch()} retrying={lista.isFetching} />
              ) : pendientes.length === 0 ? (
                <EmptyState compact icon={<CheckCircle2 size={18} />} title="No hay nada por aprobar" />
              ) : (
                <Filas items={pendientes} elegida={elegida} onAbrir={abrir} />
              )}
            </section>
            {decididas.length > 0 && (
              <section aria-labelledby="decididas">
                <h2 id="decididas" className="mb-2 text-sm font-semibold">Últimas decisiones</h2>
                <div className="card overflow-hidden">
                  <Filas items={decididas} elegida={elegida} onAbrir={abrir} />
                </div>
              </section>
            )}
          </div>
        )}
        {elegida && <Detalle key={elegida} id={elegida} onVolver={ancho ? null : () => setParams({})} />}
      </div>
    </div>
  );
}

function Filas({ items, elegida, onAbrir }: { items: Aprobacion[]; elegida: string | null; onAbrir: (id: string) => void }) {
  return (
    <ul className="divide-y divide-line">
      {items.map((a) => (
        <li key={a.id}>
          <button
            type="button"
            onClick={() => onAbrir(a.id)}
            aria-current={elegida === a.id ? 'true' : undefined}
            className={cx('flex w-full min-w-0 flex-col gap-1 px-4 py-3 text-left hover:bg-surface2', elegida === a.id && 'bg-surface2')}
          >
            <span className="line-clamp-2 min-w-0 break-words text-sm font-medium">{a.titulo}</span>
            <span className="flex min-w-0 items-center justify-between gap-2 text-xs text-sub">
              <span className="min-w-0 truncate">{[timeAgo(a.decididaEn ?? a.creadaEn), a.nota].filter(Boolean).join(' · ')}</span>
              {a.estado !== 'pendiente' && <Estado estado={a.estado} />}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function Detalle({ id, onVolver }: { id: string; onVolver: (() => void) | null }) {
  const qc = useQueryClient();
  const ruta = `/aprobaciones/${encodeURIComponent(id)}`;
  const [fallo, setFallo] = useState<string | null>(null);
  const [mostrar, setMostrar] = useState<{ etiqueta: string; valor: string } | null>(null);
  // Se aprueba lo que se está viendo: sin recargas automáticas mientras está abierta.
  const q = useQuery({ queryKey: [...CLAVE, id], queryFn: () => api.get<AprobacionCompleta>(ruta), retry: false, staleTime: Infinity, gcTime: 0 });
  const a = q.data;

  const refrescar = () => {
    void qc.invalidateQueries({ queryKey: CLAVE });
    void qc.invalidateQueries({ queryKey: CLAVE_PENDIENTES });
  };
  const decidir = useMutation({
    mutationFn: (huella: string | null) => api.post<Aprobacion & { mostrar?: { etiqueta: string; valor: string } | null }>(`${ruta}/${huella ? 'aprobar' : 'rechazar'}`, huella ? { huella } : {}),
    onSuccess: (r) => {
      setMostrar(r.mostrar ?? null);
      refrescar();
    },
    onError: (e) => {
      setFallo(mensaje(e));
      refrescar();
    },
  });

  return (
    <section className="card min-w-0 self-start" aria-live="polite">
      {onVolver && (
        <div className="border-b border-line px-3 py-2">
          <Button variant="ghost" size="sm" onClick={onVolver}>
            <ArrowLeft size={14} /> Volver a la lista
          </Button>
        </div>
      )}
      {q.isLoading ? (
        <div className="p-5" aria-busy>
          <Skeleton className="h-72 w-full" />
        </div>
      ) : !a ? (
        <ErrorState compact title="No se ha podido abrir" error={mensaje(q.error)} onRetry={() => q.refetch()} />
      ) : (
        <div className="space-y-5 p-5">
          <header className="flex flex-wrap items-start justify-between gap-3">
            <h2 className="min-w-0 flex-1 basis-64 break-words text-lg font-semibold">{a.titulo}</h2>
            <Estado estado={a.estado} />
          </header>
          {a.ficha && <Ficha f={a.ficha} />}
          {a.nota && (
            <div className="rounded-lg bg-surface2 px-4 py-3 text-sm">
              <p className="text-xs text-sub">Nota de quien lo ha preparado</p>
              <p className="mt-1 whitespace-pre-line break-words">{a.nota}</p>
            </div>
          )}
          {a.error && <p className="break-words text-sm text-err">{a.error}</p>}
          {a.motivo && <p className="break-words text-sm text-warn">{a.motivo}</p>}
          {fallo && <p className="break-words text-sm text-err">{fallo}</p>}
          {mostrar && (
            <div className="rounded-lg border border-line2 px-4 py-3">
              <p className="text-xs text-sub">{mostrar.etiqueta}. Guárdala ahora: no se vuelve a mostrar.</p>
              <p className="mt-1 flex items-center gap-2">
                <span className="min-w-0 break-all font-mono text-sm">{mostrar.valor}</span>
                <CopyButton value={mostrar.valor} title="Copiar" />
              </p>
            </div>
          )}
          {a.estado === 'pendiente' ? (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
              <p className="mr-auto text-xs text-subtle">Caduca el {fmtDateTime(a.caducaEn)}</p>
              <Button variant="secondary" onClick={() => decidir.mutate(null)} loading={decidir.isPending && decidir.variables === null} disabled={decidir.isPending}>
                Rechazar
              </Button>
              {a.huella && (
                <Button onClick={() => decidir.mutate(a.huella)} loading={decidir.isPending && decidir.variables !== null} disabled={decidir.isPending}>
                  Aprobar
                </Button>
              )}
            </div>
          ) : (
            <p className="text-xs text-subtle">{[a.decididaEn && fmtDateTime(a.decididaEn), a.decididaPor].filter(Boolean).join(' · ')}</p>
          )}
        </div>
      )}
    </section>
  );
}

function Ficha({ f }: { f: FichaAprobacion }) {
  const claves: [string, string][] = [
    ['Efecto', f.efecto],
    ['Alcance', f.afecta],
    ['Coste', f.coste],
    ['Reversibilidad', f.deshacer],
  ];
  return (
    <>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
        {claves.map(([k, v]) => (
          <div key={k} className="min-w-0">
            <dt className="text-xs text-sub">{k}</dt>
            <dd className="mt-0.5 break-words text-sm">{v}</dd>
          </div>
        ))}
      </dl>
      {f.datos.length > 0 && (
        <dl className="divide-y divide-line border-y border-line text-sm">
          {f.datos.map((d, i) => (
            <div key={`${d.etiqueta}-${i}`} className="grid grid-cols-1 gap-x-4 py-2.5 sm:grid-cols-[11rem_minmax(0,1fr)]">
              <dt className="text-sub">{d.etiqueta}</dt>
              <dd className="min-w-0 whitespace-pre-line break-words">
                {d.enlace ? (
                  <a href={d.enlace} target="_blank" rel="noopener noreferrer" className="break-all text-acc-soft underline-offset-2 hover:underline">
                    {d.valor} <ExternalLink size={12} className="inline align-baseline" aria-hidden />
                  </a>
                ) : (
                  d.valor
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {/* Aislado: sin programas, sin formularios y sin acceso al panel. */}
      {f.previa && <iframe title="Vista previa del correo" sandbox="" srcDoc={f.previa} className="h-[min(36vh,420px)] w-full rounded-lg border border-line bg-white" />}
    </>
  );
}
