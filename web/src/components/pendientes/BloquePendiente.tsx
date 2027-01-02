import { useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowRight, ArrowUpRight, CheckCircle2, ChevronDown, Circle, CircleDashed } from 'lucide-react';
import { api } from '../../api';
import { cx } from '../../utils';
import { EnlaceDestino, saleASuPanel } from '../EnlaceDestino';
import { Chip, ErrorState, IconoEstado, Skeleton, StatusBadge, useToast } from '../ui';
import { CLAVE_PENDIENTES, GRUPOS, Pendiente, textoTotales, usePendientes, useResumenDiario } from './tipos';

/** Asuntos que se enseñan de entrada: lo que cabe sin empujar los proyectos fuera de la pantalla. */
const VISIBLES = 6;

/** Enlace con aspecto de botón secundario: es navegación, no una acción sobre la fila. */
const ENLACE =
  'press inline-flex h-mini items-center gap-1.5 whitespace-nowrap rounded-lg border border-line2 bg-surface px-3 text-xs font-semibold text-txt transition-colors duration-[--dur-1] hover:bg-surface2 max-sm:h-10';
const BOTON_TEXTO = 'tap press text-xs font-medium text-subtle transition-colors duration-[--dur-1] hover:text-txt disabled:opacity-50';
// Aparte y no sobre BOTON_TEXTO: dos colores de texto en la misma lista de clases
// los resuelve el orden de la hoja de estilos, no el de escritura.
const BOTON_ENLACE = 'tap press text-xs font-semibold text-acc-soft hover:underline';

const GRAVEDAD = {
  urgente: { tone: 'err', label: 'Urgente' },
  atencion: { tone: 'warn', label: 'Atención' },
  info: { tone: 'neutral', label: 'Información' },
} as const;

const FONDO = { err: 'bg-err-fondo text-err', warn: 'bg-warn-fondo text-warn', neutral: 'bg-neutro-fondo text-sub' } as const;

/**
 * Un asunto: qué pasa, qué hay que hacer y el enlace a donde se hace. La
 * gravedad se dice en una cápsula con su color, su icono y su palabra; nada de
 * fondos teñidos, que con cinco filas seguidas dejan de distinguirse.
 */
function Fila({ p, onOmitir, ocupado }: { p: Pendiente; onOmitir: (p: Pendiente) => void; ocupado: boolean }) {
  const g = GRAVEDAD[p.gravedad] ?? GRAVEDAD.info;
  return (
    <li className={cx('flex flex-col gap-2.5 px-4 py-2.5 sm:flex-row sm:items-center sm:gap-5', p.omitido && 'opacity-60')}>
      <div className="flex min-w-0 flex-1 gap-3">
        <span role="img" aria-label={g.label} title={g.label} className={cx('mt-px flex h-8 w-8 shrink-0 items-center justify-center rounded-lg', FONDO[g.tone])}>
          <IconoEstado tone={g.tone} size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="break-words text-base font-semibold leading-5 text-txt">{p.titulo}</p>
          <p className="break-words text-sm text-sub">{p.detalle}</p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-4">
        {p.omitible && (
          <button type="button" className={BOTON_TEXTO} onClick={() => onOmitir(p)} disabled={ocupado}>
            {p.omitido ? 'Recuperar' : p.tipo === 'correo_fallido' || p.tipo === 'correo_devuelto' ? 'Dar por revisado' : 'Omitir'}
          </button>
        )}
        <EnlaceDestino destino={p} className={ENLACE}>
          {p.accion} {saleASuPanel(p) ? <ArrowUpRight size={13} aria-hidden /> : <ArrowRight size={13} aria-hidden />}
        </EnlaceDestino>
      </div>
    </li>
  );
}

/** Un paso de la puesta en marcha: misma fila, con la casilla vacía de una lista de tareas. */
function Paso({ p, onOmitir, ocupado }: { p: Pendiente; onOmitir: (p: Pendiente) => void; ocupado: boolean }) {
  return (
    <li className={cx('flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:gap-5', p.omitido && 'opacity-60')}>
      <div className="flex min-w-0 flex-1 gap-3">
        <span aria-hidden className="mt-0.5 shrink-0 text-subtle">
          {p.omitido ? <CircleDashed size={16} /> : <Circle size={16} />}
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 break-words text-sm font-medium text-txt">{p.titulo}</span>
            {p.tipo === 'automatizacion' && <Chip size="sm">Recomendado</Chip>}
            {p.omitido && <StatusBadge tone="neutral" size="sm" label="Omitido" />}
          </p>
          <p className="mt-0.5 break-words text-xs leading-relaxed text-sub">{p.detalle}</p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-4 pl-7 sm:pl-0">
        {p.omitible && (
          <button type="button" className={BOTON_TEXTO} onClick={() => onOmitir(p)} disabled={ocupado}>
            {p.omitido ? 'Recuperar' : 'Omitir'}
          </button>
        )}
        <Link to={p.enlace} className={ENLACE}>
          {p.accion} <ArrowRight size={13} aria-hidden />
        </Link>
      </div>
    </li>
  );
}

/** Línea del pie: si el resumen diario llega, a qué hora y adónde; y si no, por qué. */
function PieResumen() {
  const q = useResumenDiario(true);
  const r = q.data?.resumen;
  if (!r) return null;
  const [texto, enlace, accion] = !r.activado
    ? ['Resumen diario desactivado.', '/alerts', 'Activar']
    : !r.correoListo
      ? ['Resumen diario sin enviar: falta el correo saliente.', '/settings#correo', 'Configurar']
      : !r.destino
        ? ['Resumen diario sin enviar: falta tu correo para los avisos.', '/accounting?tab=ajustes#empresa', 'Añadir']
        : [`Resumen diario a las ${r.hora}:00 en ${r.destino}.`, '/alerts', 'Cambiar'];
  return (
    <p className="border-t border-line px-4 py-2.5 text-xs leading-relaxed text-subtle">
      <span className="break-words">{texto}</span>{' '}
      <Link to={enlace} className="tap font-medium text-acc-soft hover:underline">
        {accion}
      </Link>
    </p>
  );
}

/**
 * «Pendiente»: lo primero que ve el propietario al entrar. Los asuntos van por
 * áreas (primero el dinero), cada uno con el enlace a donde se resuelve; debajo,
 * lo que falta por configurar. Solo para administradores: lo decide quien lo monta.
 */
export function BloquePendiente() {
  const [conOmitidos, setConOmitidos] = useState(false);
  const [todos, setTodos] = useState(false);
  // null = lo decide el contenido: desplegada si no hay otra cosa que mirar,
  // recogida si hay asuntos encima (configurar puede esperar; un cobro, no).
  const [pasosAbiertos, setPasosAbiertos] = useState<boolean | null>(null);
  const q = usePendientes(true, conOmitidos);
  const queryClient = useQueryClient();
  const toast = useToast();

  const omitir = useMutation({
    mutationFn: (p: Pendiente) => api.post('/pendientes/omitir', { id: p.id, omitido: !p.omitido }),
    onSuccess: (_r, p) => {
      queryClient.invalidateQueries({ queryKey: CLAVE_PENDIENTES });
      toast(p.omitido ? 'Se ha devuelto a la lista' : 'Se ha retirado de la lista', 'ok');
    },
    onError: (err: Error) => toast(err.message, 'err'),
  });
  const onOmitir = (p: Pendiente) => omitir.mutate(p);

  const { asuntos, pasos } = useMemo(() => {
    const lista = q.data?.pendientes ?? [];
    return {
      asuntos: lista.filter((p) => p.grupo !== 'puesta_en_marcha'),
      pasos: lista.filter((p) => p.grupo === 'puesta_en_marcha'),
    };
  }, [q.data]);

  // El recorte respeta el orden del servidor (lo urgente primero) y después se
  // reparte por áreas: así lo que se queda fuera es siempre lo menos grave.
  const grupos = useMemo(() => {
    const visibles = new Set((todos ? asuntos : asuntos.slice(0, VISIBLES)).map((p) => p.id));
    return GRUPOS.map((g) => ({ ...g, items: asuntos.filter((p) => p.grupo === g.clave && visibles.has(p.id)) })).filter((g) => g.items.length > 0);
  }, [asuntos, todos]);

  const totales = q.data?.totales;
  const textos = totales ? textoTotales(totales) : null;
  const pasosVivos = pasos.filter((p) => !p.omitido).length;
  // Con pasos de la puesta en marcha por hacer no se dice «Sin pendientes»: la propia lista lo desmentiría.
  const revisionParcial = !!q.data?.hayMas || !!q.data?.incompleta;
  const alDia = !revisionParcial && !!totales && totales.urgente === 0 && totales.atencion === 0 && pasosVivos === 0;
  const restantes = asuntos.length - VISIBLES;
  const abiertos = pasosAbiertos ?? asuntos.length === 0;

  return (
    <section aria-labelledby="pendiente-titulo" className="card mb-8 overflow-hidden">
      <header className={cx('flex flex-wrap items-center gap-x-2.5 gap-y-1.5 px-4 py-3.5', (!q.data || asuntos.length > 0) && 'border-b border-line')}>
        <h2 id="pendiente-titulo" className="mr-1 text-base font-semibold text-txt">
          Pendiente
        </h2>
        {textos?.urgentes && (
          <StatusBadge tone="err" label={textos.urgentes} />
        )}
        {textos?.atencion && (
          <StatusBadge tone="warn" label={textos.atencion} />
        )}
        {alDia && (
          <StatusBadge tone="ok" label="Sin pendientes" />
        )}
      </header>

      {q.isLoading && (
        <div aria-busy className="space-y-3 px-4 py-4">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-3/5" />
        </div>
      )}

      {q.isError && <ErrorState compact title="No se han podido cargar los asuntos pendientes" error={q.error} onRetry={() => q.refetch()} retrying={q.isFetching} />}

      {q.data && (
        <>
          {asuntos.length > 0 && (
            <div className="divide-y divide-line">
              {grupos.map((g) => (
                <div key={g.clave}>
                  <h3 className="eyebrow px-4 pb-0.5 pt-3 text-subtle">{g.nombre}</h3>
                  <ul>
                    {g.items.map((p) => (
                      <Fila key={p.id} p={p} onOmitir={onOmitir} ocupado={omitir.isPending} />
                    ))}
                  </ul>
                </div>
              ))}
              {restantes > 0 && (
                <div className="px-4 py-2.5">
                  <button type="button" className={BOTON_ENLACE} onClick={() => setTodos((v) => !v)} aria-expanded={todos}>
                    {todos ? 'Ver solo los más urgentes' : restantes === 1 ? 'Ver 1 asunto más' : `Ver ${restantes} asuntos más`}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Un solo aviso: la lectura fallida ya dice que puede faltar algo. */}
          {q.data.hayMas && !q.data.incompleta && (
            <p role="status" className="border-t border-line px-4 py-2.5 text-xs leading-relaxed text-warn">
              Lista parcial: puede haber más asuntos por revisar.
            </p>
          )}
          {q.data.incompleta && (
            <p role="status" className="border-t border-line px-4 py-2.5 text-xs leading-relaxed text-warn">
              No se ha podido revisar todo: puede faltar algún asunto en esta lista.
            </p>
          )}

          {(pasos.length > 0 || q.data.omitidos > 0 || conOmitidos) && (
            <div className="border-t border-line">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
                {pasos.length > 0 ? (
                  <button
                    type="button"
                    className="press flex min-w-0 flex-1 items-center gap-2 text-left max-sm:min-h-10"
                    onClick={() => setPasosAbiertos(!abiertos)}
                    aria-expanded={abiertos}
                    aria-controls="pendiente-pasos"
                  >
                    <span className="text-sm font-semibold text-txt">Puesta en marcha</span>
                    <span className="tnum text-xs text-subtle">
                      {pasosVivos === 0 ? (revisionParcial ? 'por comprobar' : 'completa') : pasosVivos === 1 ? '1 paso por hacer' : `${pasosVivos} pasos por hacer`}
                    </span>
                    <ChevronDown size={14} aria-hidden className={cx('shrink-0 text-subtle transition-transform duration-[--dur-2]', abiertos && 'rotate-180')} />
                  </button>
                ) : (
                  // Sin pasos no hay nada que desplegar: es un dato, no un botón.
                  <p className="flex min-w-0 flex-1 items-center gap-2 max-sm:min-h-10">
                    <span className="text-sm font-semibold text-txt">Puesta en marcha</span>
                    <span className="text-xs text-subtle">{revisionParcial ? 'por comprobar' : 'completa'}</span>
                  </p>
                )}
                {(q.data.omitidos > 0 || conOmitidos) && (
                  <button
                    type="button"
                    className={BOTON_TEXTO}
                    onClick={() => {
                      setConOmitidos((v) => !v);
                      setPasosAbiertos(true);
                    }}
                    aria-pressed={conOmitidos}
                  >
                    {conOmitidos ? 'Ocultar los omitidos' : q.data.omitidos === 1 ? 'Ver 1 omitido' : `Ver ${q.data.omitidos} omitidos`}
                  </button>
                )}
              </div>
              {abiertos && pasos.length > 0 && (
                <ul id="pendiente-pasos" className="divide-y divide-line/60 border-t border-line/60">
                  {pasos.map((p) => (
                    <Paso key={p.id} p={p} onOmitir={onOmitir} ocupado={omitir.isPending} />
                  ))}
                </ul>
              )}
            </div>
          )}

          <PieResumen />
        </>
      )}
    </section>
  );
}
