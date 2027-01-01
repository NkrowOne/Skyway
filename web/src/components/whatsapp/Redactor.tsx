import { useLayoutEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Lock, Send, Timer, TriangleAlert, Zap } from 'lucide-react';
import { ApiError, api } from '../../api';
import { CMD_ENTER_LABEL, cx, fmtNum } from '../../utils';
import { Button, Kbd, Menu, useToast } from '../ui';
import { MAX_PLANTILLA, MAX_RESPUESTA, plazoDeRespuesta, rapidasPara, type AjustesBandeja, type Fila, type RespuestaRapida } from './datos';

type Modo = 'responder' | 'nota';

/** Lo que se estaba escribiendo a cada uno: al cambiar de conversación no se pierde. Solo en memoria: son mensajes de clientes. */
const borradores = new Map<string, { modo: Modo; texto: string }>();

export function Redactor({ conversacion: c, ahora, onHecho }: { conversacion: Fila; ahora: number; onHecho: () => Promise<unknown> }) {
  const toast = useToast();
  const [{ modo, texto }, setBorrador] = useState(() => borradores.get(c.id) ?? { modo: 'responder' as Modo, texto: '' });
  const [abiertas, setAbiertas] = useState(false);
  const [marcada, setMarcada] = useState(0);
  const campo = useRef<HTMLTextAreaElement>(null);

  const poner = (b: { modo: Modo; texto: string }) => {
    setBorrador(b);
    if (b.texto) borradores.set(c.id, b);
    else borradores.delete(c.id);
  };

  const ajustes = useQuery({
    queryKey: ['whatsapp', 'bandeja-ajustes'],
    queryFn: () => api.get<{ ajustes: AjustesBandeja; respuestasRapidas: RespuestaRapida[] }>('/whatsapp/bandeja-ajustes'),
    staleTime: 5 * 60_000,
  });
  const rapidas = ajustes.data?.respuestasRapidas ?? [];

  const enviar = useMutation({
    mutationFn: (b: { modo: Modo; texto: string }) =>
      b.modo === 'nota' ? api.post(`/whatsapp/bandeja/${encodeURIComponent(c.id)}/notas`, { texto: b.texto }) : api.post(`/whatsapp/conversaciones/${encodeURIComponent(c.id)}/responder`, { texto: b.texto }),
    // Sin conexión falla en el momento: en cola, saldría al volver la red y otra vez al repetirla.
    networkMode: 'always',
    // Sigue en el mismo modo: si tras una nota volviera a «Responder», la siguiente saldría al cliente.
    onSuccess: async (_, b) => {
      poner({ modo: b.modo, texto: '' });
      // El botón pulsado queda desactivado y pierde el foco (el navegador puede tardar en soltarlo): se sigue en el campo. Con el dedo no, que abriría el teclado.
      const foco = document.activeElement;
      if ((foco === document.body || campo.current?.form?.contains(foco)) && window.matchMedia('(pointer: fine)').matches) campo.current?.focus();
      await onHecho();
    },
    onError: (err: Error, b) => {
      // Sin respuesta no se sabe si llegó a salir: se vuelve a leer la conversación para que se vea antes de repetirlo.
      const enDuda = b.modo === 'responder' && !(err instanceof ApiError);
      toast(enDuda ? 'Se ha perdido la conexión. Comprueba si el mensaje aparece en la conversación antes de enviarlo de nuevo.' : err.message, 'err');
      if (enDuda) void onHecho();
    },
  });

  // Crece con el texto, hasta su máximo.
  useLayoutEffect(() => {
    const el = campo.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [texto, modo]);

  const nota = modo === 'nota';
  const plazo = plazoDeRespuesta(c.ventanaHasta, ahora);
  const conPlantilla = !nota && !c.enVentana;
  const maximo = nota ? 2000 : conPlantilla ? MAX_PLANTILLA : MAX_RESPUESTA;
  const largo = texto.trim().length;
  const sobra = largo > maximo;
  const puede = largo > 0 && !sobra && !enviar.isPending;
  const mandar = () => puede && enviar.mutate({ modo, texto: texto.trim() });

  const sugeridas = nota ? [] : rapidasPara(texto, rapidas);
  const elegir = (r: RespuestaRapida) => {
    setAbiertas(false);
    // Desde el botón se añade a lo escrito; con «/», ocupa el lugar del atajo.
    poner({ modo: 'responder', texto: sugeridas.length || !texto.trim() ? r.texto : `${texto.trimEnd()} ${r.texto}` });
    campo.current?.focus();
  };

  return (
    <form
      className={cx('relative mx-2 mb-2 shrink-0 rounded-xl border shadow-lvl1 transition-colors sm:mx-4 sm:mb-4', nota ? 'border-warn bg-warn-fondo' : 'border-ficha bg-surface focus-within:border-foco')}
      onSubmit={(e) => {
        e.preventDefault();
        mandar();
      }}
    >
      {sugeridas.length > 0 && (
        <div role="listbox" aria-label="Respuestas rápidas" className="absolute inset-x-0 bottom-full z-20 mb-1.5 max-h-64 max-w-md overflow-y-auto rounded-xl border border-line bg-surface p-1 shadow-lvl3">
          {sugeridas.map((r, i) => (
            <button
              key={r.atajo}
              type="button"
              role="option"
              aria-selected={i === marcada % sugeridas.length}
              onClick={() => elegir(r)}
              className={cx('block w-full rounded-lg px-3 py-2 text-left hover:bg-surface2', i === marcada % sugeridas.length && 'bg-surface2')}
            >
              <Rapida r={r} />
            </button>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1 px-2 pt-2">
        <div role="group" aria-label="Tipo de mensaje" className="flex gap-1">
          {(['responder', 'nota'] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={modo === m}
              onClick={() => {
                poner({ modo: m, texto });
                campo.current?.focus();
              }}
              disabled={enviar.isPending}
              className={cx('press inline-flex min-h-8 items-center gap-1.5 rounded-md px-2.5 text-sm max-sm:min-h-10', modo === m ? (nota ? 'bg-surface font-semibold text-warn' : 'bg-surface2 font-semibold text-txt') : 'font-medium text-sub hover:text-txt')}
            >
              {m === 'nota' && nota && <Lock size={13} aria-hidden />}
              {m === 'nota' ? 'Nota interna' : 'Responder'}
            </button>
          ))}
        </div>
        {!nota && plazo && (
          <span className={cx('ml-auto flex items-center gap-1.5 px-1.5 text-xs', plazo.justo ? 'font-semibold text-warn' : 'text-subtle')} title="WhatsApp permite responder sin coste durante 24 horas desde el último mensaje del cliente">
            <Timer size={13} aria-hidden />
            <span>
              Quedan {plazo.queda}
              <span className="max-sm:hidden"> para responder sin coste</span>
            </span>
          </span>
        )}
      </div>

      {conPlantilla && (
        <p className="mx-2 mt-2 flex items-start gap-2 rounded-lg bg-warn-fondo px-3 py-2 text-sm text-warn" role="status">
          <TriangleAlert size={14} className="mt-0.5 shrink-0 text-warn-vivo" aria-hidden />
          <span>
            {c.ultimoDelCliente ? 'Han pasado más de 24 horas desde el último mensaje del cliente.' : 'El cliente todavía no ha escrito.'} Esta respuesta tiene coste: WhatsApp la envía con una plantilla.
          </span>
        </p>
      )}

      <textarea
        ref={campo}
        value={texto}
        readOnly={enviar.isPending}
        rows={2}
        aria-label={nota ? 'Nota interna' : 'Respuesta'}
        placeholder={nota ? 'Solo la ve el equipo' : 'Escribe una respuesta o «/» para las respuestas rápidas'}
        onChange={(e) => {
          setMarcada(0);
          poner({ modo, texto: e.target.value });
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (sugeridas.length > 0) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setMarcada((v) => (v + (e.key === 'ArrowDown' ? 1 : sugeridas.length - 1)) % sugeridas.length);
              return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
              e.preventDefault();
              elegir(sugeridas[marcada % sugeridas.length]!);
              return;
            }
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            mandar();
          }
        }}
        className="block max-h-40 min-h-14 w-full resize-none bg-transparent px-4 py-2.5 text-base text-txt placeholder-subtle outline-none focus-visible:outline-none"
      />

      <div className="flex items-center gap-2 px-2 pb-2">
        {!nota && (
          <div className="relative">
            <button
              type="button"
              onClick={() => setAbiertas((v) => !v)}
              className="press inline-flex size-9 items-center justify-center rounded-lg text-sub hover:bg-surface2 hover:text-txt max-sm:size-11"
              title="Respuestas rápidas"
              aria-label="Respuestas rápidas"
              aria-haspopup="menu"
              aria-expanded={abiertas}
            >
              <Zap size={16} />
            </button>
            <Menu open={abiertas} onClose={() => setAbiertas(false)} align="left" className="max-h-80 w-[min(24rem,calc(100vw-2rem))] overflow-y-auto">
              {rapidas.map((r) => (
                <button key={r.atajo} type="button" role="menuitem" onClick={() => elegir(r)} className="block w-full rounded-lg px-3 py-2 text-left hover:bg-surface2">
                  <Rapida r={r} />
                </button>
              ))}
              <Link role="menuitem" to="/whatsapp?ver=ajustes" className="block rounded-lg px-3 py-2.5 text-sm font-medium text-sub hover:bg-surface2 hover:text-txt">
                Editar las respuestas rápidas
              </Link>
            </Menu>
          </div>
        )}
        {(sobra || largo > maximo * 0.85) && (
          <span className={cx('tnum text-xs', sobra ? 'font-semibold text-err' : 'text-subtle')} role={sobra ? 'status' : undefined}>
            {fmtNum(largo, 0)} de {fmtNum(maximo, 0)} caracteres
          </span>
        )}
        <Button type="submit" className="ml-auto" loading={enviar.isPending} disabled={!puede}>
          {nota ? <Lock size={14} /> : <Send size={14} />} {nota ? 'Guardar nota' : 'Enviar'} <Kbd className="hidden border-current bg-transparent text-current opacity-60 xl:inline">{CMD_ENTER_LABEL}</Kbd>
        </Button>
      </div>
    </form>
  );
}

const Rapida = ({ r }: { r: RespuestaRapida }) => (
  <>
    <span className="flex items-baseline gap-2 text-sm font-semibold">
      <span className="min-w-0 truncate">{r.titulo}</span> <span className="shrink-0 font-mono text-xs font-normal text-subtle">/{r.atajo}</span>
    </span>
    <span className="mt-0.5 line-clamp-2 text-xs text-sub">{r.texto}</span>
  </>
);
