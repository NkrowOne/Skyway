import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { useAncla } from '../components/useAncla';
import { Button, ErrorState, PageHeader, Skeleton, StatusBadge, useToast } from '../components/ui';
import { type Conexion, ESTADO_CONEXION, GRUPOS_CONEXION, ordenarConexiones, ultimaComprobacion } from '../conexiones';
import { cx, timeAgo } from '../utils';

const CLAVE = ['conexiones'];

/** Una conexión: qué es, para qué sirve y si funciona. Pulsarla lleva al ajuste donde se cambia. */
function Fila({ c }: { c: Conexion }) {
  const { tone, label } = ESTADO_CONEXION[c.estado];
  return (
    <li>
      <Link to={c.enlace} className="flex min-h-14 items-center gap-3 px-4 py-2.5 transition-colors duration-[--dur-1] hover:bg-surface2/60">
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm font-medium text-txt">{c.nombre}</span>
          <span className="mt-0.5 block break-words text-xs leading-5 text-sub">{c.para}</span>
          {c.detalle && <span className={cx('block break-words text-xs leading-5', c.estado === 'error' ? 'text-err' : 'text-subtle')}>{c.detalle}</span>}
        </span>
        <StatusBadge pill tone={tone} label={label} />
        <ChevronRight size={15} className="shrink-0 text-subtle" aria-hidden />
      </Link>
    </li>
  );
}

function Lista({ titulo, conexiones }: { titulo: string; conexiones: Conexion[] }) {
  if (conexiones.length === 0) return null;
  return (
    <section className="card overflow-hidden">
      <h2 className="border-b border-line px-4 py-3 text-base font-semibold text-txt">{titulo}</h2>
      <ul className="divide-y divide-line">
        {conexiones.map((c) => (
          <Fila key={c.id} c={c} />
        ))}
      </ul>
    </section>
  );
}

/** «Conexiones»: cada servicio que usa Skyway, si funciona y dónde se cambia su clave. */
export default function ConexionesPage() {
  const toast = useToast();
  const queryClient = useQueryClient();
  const q = useQuery({ queryKey: CLAVE, queryFn: () => api.get<{ conexiones: Conexion[] }>('/conexiones') });
  useAncla();

  const comprobar = useMutation({
    mutationFn: () => api.post<{ conexiones: Conexion[] }>('/conexiones/comprobar', {}),
    onSuccess: (r) => queryClient.setQueryData(CLAVE, r),
    onError: (err: Error) => toast(err.message, 'err'),
  });

  // Una clave recién guardada aún no se ha probado: se prueba al abrir la página, una vez.
  const probada = useRef(false);
  const { mutate } = comprobar;
  useEffect(() => {
    if (probada.current || !q.data?.conexiones.some((c) => c.estado === 'sin_comprobar')) return;
    probada.current = true;
    mutate();
  }, [q.data, mutate]);

  const conexiones = q.data?.conexiones ?? [];
  const { porRevisar, activas, opcionales } = ordenarConexiones(conexiones);
  const ultima = ultimaComprobacion(conexiones);

  return (
    <div className="mx-auto flex max-w-[780px] flex-col gap-5 px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        eyebrow="Administración"
        title="Conexiones"
        description={ultima ? `Última comprobación: ${timeAgo(ultima)}` : undefined}
        actions={
          <Button variant="secondary" size="sm" onClick={() => comprobar.mutate()} loading={comprobar.isPending} disabled={!q.data}>
            <RefreshCw size={13} /> Comprobar
          </Button>
        }
        className="mb-1"
      />

      {q.isLoading && (
        <div aria-busy className="flex flex-col gap-5">
          <Skeleton className="h-56 w-full rounded-xl" />
          <Skeleton className="h-40 w-full rounded-xl" />
        </div>
      )}
      {q.isError && !q.data && (
        <div className="card">
          <ErrorState title="No se han podido cargar las conexiones" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />
        </div>
      )}

      <Lista titulo="Por revisar" conexiones={porRevisar} />
      {GRUPOS_CONEXION.map((g) => (
        <Lista key={g.clave} titulo={g.nombre} conexiones={activas.filter((c) => c.grupo === g.clave)} />
      ))}

      {opcionales.length > 0 && (
        <details className="card group animate-details overflow-hidden">
          <summary className="flex min-h-12 cursor-pointer items-center gap-2 px-4 py-3">
            <span className="flex-1 text-base font-semibold text-txt">Opcionales sin configurar</span>
            <span className="tnum text-xs text-subtle">{opcionales.length}</span>
            <ChevronDown size={15} className="shrink-0 text-subtle transition-transform duration-200 ease-out group-open:rotate-180" aria-hidden />
          </summary>
          <ul className="details-body divide-y divide-line border-t border-line">
            {opcionales.map((c) => (
              <Fila key={c.id} c={c} />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
