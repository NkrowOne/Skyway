import { useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { MessageCircle, Settings, SquarePen, Tag, TriangleAlert } from 'lucide-react';
import { api } from '../../api';
import { useDebounced, useMediaQuery } from '../../hooks';
import { cx, timeAgo } from '../../utils';
import { Buscador, SelectorFiltro } from '../listas';
import { Button, EmptyState, ErrorState, Skeleton, StatusBadge } from '../ui';
import { ConversacionWhatsApp } from './Conversacion';
import { MensajeNuevo } from './MensajeNuevo';
import { MONTONES, estadoDeFila, iniciales, queEs, quienEs, resumenDeFila, type Fila, type Lista, type Monton } from './datos';

/** La hora, que avanza aunque no llegue nada: los tiempos de espera se leen en directo. */
export function useAhora(ms = 30_000): number {
  const [ahora, setAhora] = useState(Date.now);
  useEffect(() => {
    const t = window.setInterval(() => setAhora(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return ahora;
}

export function Avatar({ nombre, className }: { nombre: string; className?: string }) {
  return (
    <span aria-hidden className={cx('flex size-9 shrink-0 items-center justify-center rounded-full bg-surface3 text-xs font-semibold text-sub', className)}>
      {iniciales(nombre) || <MessageCircle size={15} />}
    </span>
  );
}

const SIN_NADA: Record<Monton, string> = {
  por_responder: 'Ningún cliente espera respuesta',
  en_espera: 'Ninguna conversación espera al cliente',
  asistente: 'El asistente no atiende ninguna conversación',
  resueltas: 'Sin conversaciones resueltas',
};

/**
 * La bandeja: a la izquierda, a quién contestar y en qué orden; en el centro, la conversación, y a la
 * derecha, la ficha de quien escribe. En el móvil y en la tableta, una cosa cada vez.
 */
export function Bandeja() {
  const [params, setParams] = useSearchParams();
  const seleccion = params.get('id');
  const monton = MONTONES.find((m) => m.key === params.get('monton'))?.key ?? 'por_responder';
  const etiqueta = params.get('etiqueta') ?? '';
  // El texto no pasa a la dirección, al revés que en las demás listas: aquí se busca a una persona.
  const [texto, setTexto] = useState('');
  const buscar = useDebounced(texto.trim(), 300);
  const buscando = !!buscar || !!etiqueta;
  const [nuevo, setNuevo] = useState(false);
  const ancho = useMediaQuery('(min-width: 1024px)');
  const ahora = useAhora();

  const consulta = new URLSearchParams({ ...(buscando ? {} : { monton }), ...(buscar ? { buscar } : {}), ...(etiqueta ? { etiqueta } : {}) }).toString();
  const lista = useQuery({
    queryKey: ['whatsapp', 'bandeja', consulta],
    queryFn: () => api.get<Lista>(`/whatsapp/bandeja?${consulta}`),
    refetchInterval: 10_000,
    placeholderData: keepPreviousData,
  });
  const filas = useMemo(() => lista.data?.conversaciones ?? [], [lista.data]);

  const cambiar = (cambios: Record<string, string | null>, sustituir = true) =>
    setParams(
      (antes) => {
        const p = new URLSearchParams(antes);
        for (const [k, v] of Object.entries(cambios)) {
          if (v) p.set(k, v);
          else p.delete(k);
        }
        return p;
      },
      { replace: sustituir },
    );
  // En el móvil, «Atrás» vuelve a la lista.
  const elegir = (id: string | null) => cambiar({ id }, ancho || !id);

  const lugar = filas.findIndex((f) => f.id === seleccion);
  const anterior = lugar > 0 ? filas[lugar - 1]!.id : null;
  const siguiente = lugar >= 0 && lugar < filas.length - 1 ? filas[lugar + 1]!.id : null;

  return (
    <div className="flex h-full min-h-0">
      {(ancho || !seleccion) && (
        <section aria-label="Conversaciones" className="flex min-h-0 w-full shrink-0 flex-col border-line bg-surface lg:w-[21.5rem] lg:border-r 2xl:w-[24rem]">
          <div className="flex items-center gap-2 px-4 pb-2 pt-4 sm:px-5">
            <h1 className="min-w-0 flex-1 truncate text-xl font-bold">WhatsApp</h1>
            <Link to="/whatsapp?ver=ajustes" className="press inline-flex size-9 items-center justify-center rounded-lg text-sub hover:bg-surface2 hover:text-txt max-sm:size-11" title="Ajustes de WhatsApp" aria-label="Ajustes de WhatsApp">
              <Settings size={17} />
            </Link>
            <Button size="sm" variant="secondary" onClick={() => setNuevo(true)}>
              <SquarePen size={14} /> Nuevo
            </Button>
          </div>

          <div role="group" aria-label="Estado de las conversaciones" className="flex justify-between border-b border-line px-2.5 min-[22.5rem]:px-3 sm:justify-start sm:gap-3 sm:px-4 lg:justify-between lg:gap-0">
            {MONTONES.map((m) => {
              const elegido = !buscando && monton === m.key;
              const n = lista.data?.recuento[m.key] ?? 0;
              return (
                <button
                  key={m.key}
                  type="button"
                  aria-pressed={elegido}
                  onClick={() => {
                    setTexto('');
                    cambiar({ monton: m.key === 'por_responder' ? null : m.key, etiqueta: null });
                  }}
                  className={cx(
                    'relative flex min-h-11 items-center gap-1 whitespace-nowrap px-1 text-xs transition-colors min-[22.5rem]:px-1.5 duration-[--dur-1] after:absolute after:inset-x-1 min-[22.5rem]:after:inset-x-1.5 after:bottom-0 after:h-0.5 after:rounded-full',
                    elegido ? 'font-semibold text-txt after:bg-cursor' : 'font-medium text-sub hover:text-txt',
                  )}
                >
                  {m.label}
                  {m.key !== 'resueltas' && n > 0 && <span className={cx('tnum font-semibold', m.key === 'por_responder' ? 'text-warn' : 'text-subtle')}>{n > 99 ? '99+' : n}</span>}
                </button>
              );
            })}
          </div>

          <div className="flex gap-2 px-4 py-3 sm:px-5">
            <Buscador valor={texto} onChange={setTexto} etiqueta="Buscar conversaciones" marcador="Buscar" className="lg:!min-w-0 lg:!max-w-none" />
            {(lista.data?.etiquetas.length ?? 0) > 0 && (
              <SelectorFiltro
                className="sm:w-[8.5rem]"
                nombre="Etiqueta"
                todos="Etiquetas"
                valor={etiqueta}
                opciones={lista.data!.etiquetas.map((e) => ({ valor: e, texto: e }))}
                onChange={(v) => cambiar({ etiqueta: v || null })}
              />
            )}
          </div>

          {/* `relative`: los textos para lectores de pantalla no alargan la página. */}
          <div className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain border-t border-line">
            {lista.isLoading ? (
              <div className="flex flex-col gap-2 p-4">
                {[0, 1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-14" />
                ))}
              </div>
            ) : lista.isError && !lista.data ? (
              <ErrorState compact error={lista.error} onRetry={() => lista.refetch()} retrying={lista.isFetching} />
            ) : filas.length === 0 ? (
              <EmptyState compact icon={buscando ? <Tag size={18} /> : <MessageCircle size={18} />} title={buscando ? 'Sin resultados' : SIN_NADA[monton]} />
            ) : (
              <ul className={cx('divide-y divide-line', lista.isPlaceholderData && 'opacity-60')}>
                {filas.map((f, i) => (
                  <li key={f.id}>
                    {/* Al buscar salen de todos los montones: cada uno, con su título. */}
                    {buscando && filas[i - 1]?.monton !== f.monton && (
                      <h2 className="bg-surface2 px-5 py-1.5 text-xs font-semibold text-sub">{MONTONES.find((m) => m.key === f.monton)!.label}</h2>
                    )}
                    <FilaConversacion f={f} ahora={ahora} elegida={f.id === seleccion} onClick={() => elegir(f.id)} />
                  </li>
                ))}
              </ul>
            )}
            {lista.data?.hayMas && <p className="border-t border-line px-5 py-3 text-center text-xs text-sub">Se muestran 100. Utiliza la búsqueda para encontrar otras.</p>}
          </div>
        </section>
      )}

      {seleccion ? (
        <ConversacionWhatsApp
          key={seleccion}
          id={seleccion}
          etiquetasEnUso={lista.data?.etiquetas ?? []}
          onAnterior={anterior ? () => elegir(anterior) : null}
          onSiguiente={siguiente ? () => elegir(siguiente) : null}
          onVolver={() => elegir(null)}
          // En el ordenador se pasa a la siguiente; en el móvil, a la lista.
          onTerminada={() => elegir(ancho ? siguiente ?? anterior : null)}
        />
      ) : (
        ancho && (
          <div className="flex min-w-0 flex-1 items-center justify-center p-8">
            <EmptyState compact icon={<MessageCircle size={18} />} title="Selecciona una conversación" />
          </div>
        )
      )}

      <MensajeNuevo
        open={nuevo}
        onClose={() => setNuevo(false)}
        onEnviado={(id) => {
          setNuevo(false);
          setTexto('');
          cambiar({ id, monton: 'en_espera', etiqueta: null }, ancho);
        }}
      />
    </div>
  );
}

function FilaConversacion({ f, ahora, elegida, onClick }: { f: Fila; ahora: number; elegida: boolean; onClick: () => void }) {
  const nombre = quienEs(f);
  const estado = estadoDeFila(f, ahora);
  // Con las flechas o desde un enlace, la elegida puede quedar fuera de la vista.
  const boton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (elegida) boton.current?.scrollIntoView({ block: 'nearest' });
  }, [elegida]);
  return (
    <button
      ref={boton}
      type="button"
      onClick={onClick}
      aria-current={elegida ? 'true' : undefined}
      className={cx('flex w-full min-w-0 items-center gap-3 px-4 py-3 text-left transition-colors duration-[--dur-1] sm:px-5', elegida ? 'bg-surface2' : 'hover:bg-surface2/60')}
    >
      <Avatar nombre={nombre} className={elegida ? 'bg-surface' : undefined} />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-center justify-between gap-2">
          <span className={cx('min-w-0 truncate text-sm', f.noLeida ? 'font-bold' : 'font-semibold')}>{nombre}</span>
          {estado ? <StatusBadge tone={estado.tone} label={estado.label} /> : f.ultimoMensaje && <span className="shrink-0 text-xs text-subtle">{timeAgo(f.ultimoMensaje)}</span>}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-xs">
          {f.salidasSinConfirmar > 0 && <TriangleAlert size={12} className="shrink-0 text-warn-vivo" aria-label="Con un envío sin confirmar" />}
          <span className={cx('max-w-[45%] shrink-0 truncate', f.prioritaria ? 'font-semibold text-err' : 'text-subtle')}>{f.prioritaria ? 'Prioritaria' : f.tema ?? queEs(f)}</span>
          <span className={cx('min-w-0 flex-1 truncate', f.noLeida ? 'text-txt' : 'text-sub')}>{resumenDeFila(f)}</span>
          {f.noLeida && (
            <span className="size-2 shrink-0 rounded-full bg-txt">
              <span className="sr-only">Sin leer</span>
            </span>
          )}
        </span>
      </span>
    </button>
  );
}
