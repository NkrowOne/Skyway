import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { Hammer, Plus } from 'lucide-react';
import { api } from '../api';
import { AjustesEncargos } from '../components/encargos/AjustesEncargos';
import { DetalleEncargo } from '../components/encargos/DetalleEncargo';
import { NuevoEncargo } from '../components/encargos/NuevoEncargo';
import { Button, Chip, EmptyState, ErrorState, PageHeader, Segmented, Skeleton, StatusBadge } from '../components/ui';
import { ETAPA, Encargo, EtapaEncargo, ResumenEncargos, TIPO } from '../encargosweb';
import { useMediaQuery } from '../hooks';
import { cx, timeAgo } from '../utils';

/*
 * Encargos de webs a medida: en qué etapa está cada uno, qué falta para
 * publicarlo y la aprobación, que solo se da aquí, con la sesión del navegador.
 * El trabajo de cada etapa lo anotan los equipos por la API (`docs/FUNCIONALIDAD.md` §6.9.4).
 */

/** Sin filtro, los abiertos: es lo que devuelve la API. */
const FILTROS: EtapaEncargo[] = ['ficha', 'construccion', 'revision', 'cliente', 'publicacion', 'entregado', 'cancelado'];

export default function EncargosPage() {
  const [params, setParams] = useSearchParams();
  const qc = useQueryClient();
  const [creando, setCreando] = useState(false);
  const ajustes = params.get('ver') === 'ajustes';
  return (
    <div className="mx-auto max-w-[1120px] px-4 py-7 sm:px-6 sm:py-10">
      <PageHeader
        eyebrow="Negocio"
        title="Webs a medida"
        description="Producción de cada encargo, desde el presupuesto aceptado hasta la entrega. La publicación necesita la conformidad del cliente y la aprobación de Nubimio."
        actions={
          <Button onClick={() => setCreando(true)}>
            <Plus size={14} /> Crear encargo
          </Button>
        }
        className="mb-6"
      />
      <Segmented
        className="mb-5"
        label="Sección"
        options={[
          { key: 'encargos', label: 'Encargos' },
          { key: 'ajustes', label: 'Ajustes' },
        ]}
        value={ajustes ? 'ajustes' : 'encargos'}
        onChange={(k) => setParams(k === 'ajustes' ? { ver: 'ajustes' } : {}, { replace: true })}
      />
      {ajustes ? <AjustesEncargos /> : <Lista />}
      <NuevoEncargo
        open={creando}
        onClose={() => setCreando(false)}
        onCreado={(id) => {
          setCreando(false);
          void qc.invalidateQueries({ queryKey: ['encargos'] });
          setParams({ id });
        }}
      />
    </div>
  );
}

function Lista() {
  const [params, setParams] = useSearchParams();
  const seleccion = params.get('id');
  const [etapa, setEtapa] = useState<'' | EtapaEncargo>('');
  const ancho = useMediaQuery('(min-width: 1024px)');
  const lista = useQuery({
    queryKey: ['encargos', 'lista', etapa],
    queryFn: () => api.get<{ encargos: Encargo[] }>(`/encargos-web${etapa ? `?etapa=${etapa}` : ''}`),
    refetchInterval: 30_000,
    placeholderData: (prev) => prev,
  });
  const resumen = useQuery({ queryKey: ['encargos', 'resumen'], queryFn: () => api.get<ResumenEncargos>('/encargos-web-admin/resumen') });
  const encargos = lista.data?.encargos ?? [];

  return (
    <div className={cx('grid grid-cols-[minmax(0,1fr)] gap-5', seleccion && ancho && 'lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)]')}>
      {(ancho || !seleccion) && (
        <section className="card min-w-0 self-start overflow-hidden">
          <div className="flex min-w-0 gap-1 overflow-x-auto border-b border-line px-5 py-3 [scrollbar-width:none]" role="group" aria-label="Filtrar por etapa">
            <Chip active={etapa === ''} onClick={() => setEtapa('')}>
              Abiertos
            </Chip>
            {FILTROS.map((x) => (
              <Chip key={x} active={etapa === x} onClick={() => setEtapa(x)}>
                {ETAPA[x].label}
                {(resumen.data?.porEtapa[x] ?? 0) > 0 && <span className="tnum text-acc-soft">{resumen.data?.porEtapa[x]}</span>}
              </Chip>
            ))}
          </div>
          {lista.isLoading ? (
            <div className="flex flex-col gap-2 p-4" aria-busy>
              <Skeleton className="h-12" />
              <Skeleton className="h-12" />
            </div>
          ) : lista.isError ? (
            <ErrorState compact title="No se han podido cargar los encargos" error={lista.error} onRetry={() => lista.refetch()} retrying={lista.isFetching} />
          ) : encargos.length === 0 ? (
            <EmptyState
              compact
              icon={<Hammer size={18} />}
              title={etapa ? 'No hay encargos en esta etapa' : 'No hay encargos abiertos'}
              description="Un encargo se crea a partir de un presupuesto aceptado."
            />
          ) : (
            <ul className="divide-y divide-line">
              {encargos.map((e) => (
                <li key={e.id}>
                  <button
                    type="button"
                    onClick={() => setParams({ id: e.id })}
                    className={cx('flex w-full min-w-0 flex-col gap-1 px-5 py-3 text-left hover:bg-surface2', seleccion === e.id && 'bg-surface2')}
                    aria-current={seleccion === e.id ? 'true' : undefined}
                  >
                    <span className="flex min-w-0 items-center justify-between gap-2">
                      <span className="line-clamp-2 min-w-0 break-words text-sm font-medium">{e.titulo}</span>
                      <StatusBadge tone={e.bloqueo ? 'err' : ETAPA[e.etapa].tone} label={e.bloqueo ? 'Bloqueado' : ETAPA[e.etapa].label} />
                    </span>
                    <span className="flex min-w-0 items-center justify-between gap-2 text-xs text-sub">
                      <span className="min-w-0 truncate">{[TIPO[e.tipo], e.equipo].filter(Boolean).join(' · ')}</span>
                      <span className="shrink-0">{timeAgo(e.actualizado)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {seleccion && <DetalleEncargo key={seleccion} id={seleccion} onVolver={() => setParams({})} mostrarVolver={!ancho} />}
    </div>
  );
}
