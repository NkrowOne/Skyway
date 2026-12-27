import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Bot, Check, ChevronDown, ChevronUp, Clock, Lock, LockOpen, Mail, MoreVertical, RotateCcw, Sparkles, UserRound } from 'lucide-react';
import { api } from '../../api';
import { isEditableTarget, useMediaQuery } from '../../hooks';
import { cx } from '../../utils';
import { Button, ConfirmModal, ErrorState, Kbd, Menu, MenuItem, Modal, Skeleton, useToast } from '../ui';
import { Avatar, useAhora } from './Bandeja';
import { Ficha } from './Ficha';
import { Hilo } from './Hilo';
import { Redactor } from './Redactor';
import { cuando, queEs, quienEs, type Detalle } from './datos';

type Estado = 'resuelta' | 'asistente' | 'persona';
const HECHO: Record<Estado, string> = { resuelta: 'Conversación resuelta', asistente: 'Conversación devuelta al asistente', persona: 'La conversación la atiende el equipo' };

export function ConversacionWhatsApp({
  id,
  etiquetasEnUso,
  onAnterior,
  onSiguiente,
  onVolver,
  onTerminada,
}: {
  id: string;
  etiquetasEnUso: string[];
  onAnterior: (() => void) | null;
  onSiguiente: (() => void) | null;
  onVolver: () => void;
  /** Ya no espera nada del equipo: resuelta o devuelta al asistente. */
  onTerminada: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const ahora = useAhora();
  // Con el menú abierto, por debajo de este ancho la conversación se queda sin sitio.
  const conFicha = useMediaQuery('(min-width: 1400px)');
  const [ficha, setFicha] = useState(false);
  const [menu, setMenu] = useState(false);
  const [confirmar, setConfirmar] = useState<Estado | null>(null);
  const ruta = `/whatsapp/bandeja/${encodeURIComponent(id)}`;

  const detalle = useQuery({ queryKey: ['whatsapp', 'conversacion', id], queryFn: () => api.get<Detalle>(ruta), refetchInterval: 8_000 });
  const refrescar = () => qc.invalidateQueries({ queryKey: ['whatsapp'] });
  const avisar = (err: Error) => toast(err.message, 'err');

  const c = detalle.data?.conversacion;

  const cambiarEstado = useMutation({
    mutationFn: (estado: Estado) => api.post(`${ruta}/estado`, { estado }),
    onSuccess: (_r, estado) => {
      setConfirmar(null);
      toast(HECHO[estado], 'ok');
      if (estado !== 'persona') onTerminada();
      void refrescar();
    },
    onError: avisar,
  });
  const abierta = useMutation({ mutationFn: (activa: boolean) => api.put(`${ruta}/mantener-abierta`, { activa }), onSuccess: refrescar, onError: avisar });
  const leida = useMutation({ mutationFn: (valor: boolean) => api.post(`${ruta}/leida`, { leida: valor }), onSuccess: refrescar });
  const eliminarNota = useMutation({ mutationFn: (nota: string) => api.del(`${ruta}/notas/${encodeURIComponent(nota)}`), onSuccess: refrescar, onError: avisar });
  const eliminarArchivo = useMutation({ mutationFn: (archivo: string) => api.del(`${ruta}/archivos/${encodeURIComponent(archivo)}`), onSuccess: refrescar, onError: avisar });
  const [notaAEliminar, setNotaAEliminar] = useState<string | null>(null);

  // Abrirla la da por leída, y también lo que llegue mientras está a la vista.
  const { mutate: marcarLeida } = leida;
  const porLeer = c?.noLeida ? c.ultimoDelCliente : null;
  useEffect(() => {
    if (porLeer && document.visibilityState === 'visible') marcarLeida(true);
  }, [porLeer, marcarLeida]);

  // Se abre por el final. Si llega algo mientras se lee lo anterior, no se mueve.
  const hilo = useRef<HTMLDivElement>(null);
  const alFinal = useRef(true);
  const ultima = detalle.data ? `${detalle.data.mensajes.at(-1)?.id}·${detalle.data.notas.at(-1)?.id}·${detalle.data.envios.at(-1)?.id}` : '';
  useLayoutEffect(() => {
    if (hilo.current && alFinal.current) hilo.current.scrollTop = hilo.current.scrollHeight;
  }, [ultima]);
  // Las imágenes ocupan su sitio al cargar, y el redactor crece al escribir: se sigue viendo el final.
  const cargada = !!detalle.data;
  useEffect(() => {
    const el = hilo.current;
    if (!el?.firstElementChild) return;
    const o = new ResizeObserver(() => {
      if (alFinal.current) el.scrollTop = el.scrollHeight;
    });
    o.observe(el);
    o.observe(el.firstElementChild);
    return () => o.disconnect();
  }, [cargada]);

  const pedir = (estado: Estado) => {
    // Resolver lo prioritario termina el aviso de su plazo legal: se confirma.
    if (estado === 'resuelta' && c?.prioritaria) setConfirmar(estado);
    else cambiarEstado.mutate(estado);
  };

  // «E» resuelve, salvo si se está escribiendo o hay algo abierto encima.
  const atajo = useRef<() => void>(() => undefined);
  atajo.current = () => {
    if (c?.estado === 'persona' && !cambiarEstado.isPending && !document.querySelector('[role="dialog"],[role="menu"]')) pedir('resuelta');
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() === 'e' && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey && !isEditableTarget(e)) atajo.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const volver = (
    <button type="button" onClick={onVolver} className="press inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-sub hover:bg-surface2 hover:text-txt lg:hidden" aria-label="Volver a la bandeja">
      <ArrowLeft size={18} />
    </button>
  );

  if (!detalle.data || !c)
    return (
      <section className="flex min-w-0 flex-1 flex-col gap-3 p-4">
        {volver}
        {detalle.isError ? (
          <ErrorState error={detalle.error} onRetry={() => detalle.refetch()} retrying={detalle.isFetching} />
        ) : (
          <>
            <Skeleton className="h-10 w-56" />
            <Skeleton className="h-40" />
          </>
        )}
      </section>
    );

  const nombre = quienEs(c);
  const { resumen } = detalle.data;
  const flecha = 'press hidden size-9 items-center justify-center rounded-md text-sub hover:bg-surface2 hover:text-txt disabled:opacity-40 lg:inline-flex';
  const contenidoFicha = <Ficha conversacion={c} etiquetasEnUso={etiquetasEnUso} />;
  const datos = [queEs(c), c.cuenta?.codigo ?? c.numero, ...(c.cuenta && c.nombrePerfil ? [c.nombrePerfil] : [])].join(' · ');

  return (
    <>
      <section aria-label={`Conversación con ${nombre}`} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex shrink-0 items-center gap-2 border-b border-line bg-surface py-2 pl-1 pr-2 sm:pr-3 lg:gap-3 lg:pl-5">
          {volver}
          <Avatar nombre={nombre} className="hidden sm:flex" />
          <div className="min-w-0 flex-1">
            {conFicha ? (
              <h2 className="truncate text-lg font-semibold">{nombre}</h2>
            ) : (
              <h2 className="min-w-0">
                <button type="button" onClick={() => setFicha(true)} className="press flex max-w-full items-center gap-1 text-left text-lg font-semibold" aria-haspopup="dialog">
                  <span className="min-w-0 truncate">{nombre}</span>
                  <ChevronDown size={14} className="shrink-0 text-subtle" aria-hidden />
                  <span className="sr-only">: ver la ficha</span>
                </button>
              </h2>
            )}
            <p className="truncate text-xs text-sub">{datos}</p>
          </div>
          <div className="flex shrink-0 items-center gap-1 lg:gap-2">
            <button type="button" className={flecha} onClick={onAnterior ?? undefined} disabled={!onAnterior} title="Conversación anterior" aria-label="Conversación anterior">
              <ChevronUp size={17} />
            </button>
            <button type="button" className={cx(flecha, '-ml-1')} onClick={onSiguiente ?? undefined} disabled={!onSiguiente} title="Conversación siguiente" aria-label="Conversación siguiente">
              <ChevronDown size={17} />
            </button>
            {c.estado === 'persona' && (
              <Button variant="secondary" onClick={() => pedir('resuelta')} loading={cambiarEstado.isPending} className="max-sm:px-3" title="Marcar como resuelta (E)">
                <Check size={15} /> Resolver <Kbd className="hidden xl:inline">E</Kbd>
              </Button>
            )}
            {c.estado === 'bot' && (
              <Button variant="secondary" onClick={() => pedir('persona')} loading={cambiarEstado.isPending} className="max-sm:px-3">
                <UserRound size={15} /> Atender
              </Button>
            )}
            {c.estado === 'cerrada' && (
              <Button variant="secondary" onClick={() => pedir('persona')} loading={cambiarEstado.isPending} className="max-sm:px-3">
                <RotateCcw size={15} /> Reabrir
              </Button>
            )}
            <div className="relative">
              <button
                type="button"
                onClick={() => setMenu((v) => !v)}
                className="press inline-flex size-10 items-center justify-center rounded-lg text-sub hover:bg-surface2 hover:text-txt max-sm:size-11"
                aria-label="Más acciones"
                aria-haspopup="menu"
                aria-expanded={menu}
              >
                <MoreVertical size={17} />
              </button>
              <Menu open={menu} onClose={() => setMenu(false)} className="w-64">
                {!conFicha && (
                  <Accion icono={<UserRound size={14} />} onClick={() => (setMenu(false), setFicha(true))}>
                    Ver la ficha
                  </Accion>
                )}
                <Accion
                  icono={<Mail size={14} />}
                  onClick={() => {
                    setMenu(false);
                    // Primero se sale: con la conversación abierta, el refresco la volvería a dar por leída.
                    onVolver();
                    leida.mutate(false);
                  }}
                >
                  Marcar como no leída
                </Accion>
                {c.estado === 'persona' && (
                  <Accion icono={c.mantenerAbierta ? <LockOpen size={14} /> : <Lock size={14} />} onClick={() => (setMenu(false), abierta.mutate(!c.mantenerAbierta))}>
                    {c.mantenerAbierta ? 'Permitir el cierre automático' : 'Mantener abierta'}
                  </Accion>
                )}
                {/* A un negocio con propuesta lo atiende siempre una persona. */}
                {c.estado !== 'bot' && !c.negocio && (
                  <Accion icono={<Bot size={14} />} onClick={() => (setMenu(false), pedir('asistente'))}>
                    Devolver al asistente
                  </Accion>
                )}
              </Menu>
            </div>
          </div>
        </header>

        {c.cierrePrevisto && (
          <div className="flex shrink-0 items-center gap-2 bg-info-fondo px-4 py-1.5 text-sm lg:px-5">
            <Clock size={14} className="shrink-0 text-info-vivo" aria-hidden />
            <span className="min-w-0 flex-1">
              Cierre automático: <b className="font-semibold">{cuando(c.cierrePrevisto, ahora)}</b>
            </span>
            <button type="button" onClick={() => abierta.mutate(true)} disabled={abierta.isPending} className="press min-h-8 shrink-0 font-semibold underline decoration-line2 underline-offset-4 max-sm:min-h-11">
              Mantener abierta
            </button>
          </div>
        )}
        {c.prioritaria && (
          <div className="flex shrink-0 items-start gap-2 bg-err-fondo px-4 py-2 text-sm text-err lg:px-5" role="status">
            <Clock size={14} className="mt-0.5 shrink-0" aria-hidden />
            <span>Reclamación o petición sobre datos. Una petición sobre datos tiene un mes de plazo para la respuesta.</span>
          </div>
        )}

        {/* Encima de la conversación y no dentro: se abre por el final y no se vería. */}
        {resumen && c.estado === 'persona' && (
          <p className="flex shrink-0 items-start gap-2 border-b border-line bg-surface px-4 py-2 text-sm lg:px-5">
            <Sparkles size={14} className="mt-0.5 shrink-0 text-sub" aria-hidden />
            <span className="min-w-0 break-words">
              <span className="text-sub">Resumen automático:</span> {resumen.texto}
            </span>
          </p>
        )}

        <div
          ref={hilo}
          onScroll={(e) => {
            const el = e.currentTarget;
            alFinal.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
          // Con el teclado también se puede recorrer.
          tabIndex={0}
          className="relative flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-3 py-4 sm:px-5"
        >
          <Hilo detalle={detalle.data} ahora={ahora} onEliminarNota={setNotaAEliminar} onEliminarArchivo={(a) => eliminarArchivo.mutateAsync(a)} />
        </div>

        <Redactor
          conversacion={c}
          ahora={ahora}
          onHecho={() => {
            alFinal.current = true;
            return refrescar();
          }}
        />
      </section>

      {conFicha ? (
        <aside aria-label="Ficha" className="relative min-h-0 w-[18rem] shrink-0 overflow-y-auto overscroll-contain border-l border-line bg-surface 2xl:w-[20rem]">
          {contenidoFicha}
        </aside>
      ) : (
        <Modal open={ficha} onClose={() => setFicha(false)} title={nombre}>
          <div className="-m-5">{contenidoFicha}</div>
        </Modal>
      )}

      <ConfirmModal
        open={confirmar !== null}
        title="Resolver la conversación"
        message="Contiene una reclamación o una petición sobre datos. Al resolverla terminan los avisos del plazo: confirma antes que está contestada."
        confirmLabel="Resolver"
        confirmVariant="primary"
        loading={cambiarEstado.isPending}
        onConfirm={() => cambiarEstado.mutate('resuelta')}
        onClose={() => setConfirmar(null)}
      />
      <ConfirmModal
        open={notaAEliminar !== null}
        title="Eliminar la nota"
        message="La nota se elimina para todo el equipo."
        loading={eliminarNota.isPending}
        onConfirm={() => notaAEliminar && eliminarNota.mutate(notaAEliminar, { onSuccess: () => setNotaAEliminar(null) })}
        onClose={() => setNotaAEliminar(null)}
      />
    </>
  );
}

const Accion = ({ icono, onClick, children }: { icono: React.ReactNode; onClick: () => void; children: React.ReactNode }) => (
  <MenuItem icon={icono} onClick={onClick} className="max-sm:py-3">
    {children}
  </MenuItem>
);
