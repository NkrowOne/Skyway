import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Download, Loader2, Trash2, X } from 'lucide-react';
import { cx, fmtBytes } from '../utils';
import { tipoDeImagen, TOPE_VISTA_BYTES } from '../visor';

export interface ImagenVisor {
  nombre: string;
  /** Ruta de descarga de siempre: el visor la pide con la sesión y pinta lo que de verdad sea una imagen. */
  url: string;
  bytes: number;
}

type Carga = { estado: 'cargando' } | { estado: 'error'; texto: string } | { estado: 'lista'; blob: string };

const BOTON = 'press inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-white/20 px-3 text-sm text-white hover:bg-white/10 disabled:opacity-40';

/**
 * Visor a pantalla completa: ampliar, pasar de una imagen a otra (botones, flechas o dedo), descargar
 * y cerrar con Esc. La imagen vive en un `blob:` que solo se usa en `<img>` y se libera al pasar o
 * cerrar; nunca se navega a él.
 */
export function VisorImagenes({
  imagenes,
  indice,
  onIndice,
  onClose,
  sinDescarga,
  onEliminar,
}: {
  imagenes: ImagenVisor[];
  indice: number;
  onIndice: (i: number) => void;
  onClose: () => void;
  /** Los archivos de una conversación se ven, pero el visor no ofrece guardarlos. */
  sinDescarga?: boolean;
  onEliminar?: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const desde = useRef<number | null>(null);
  const cerrar = useRef<HTMLButtonElement>(null);
  const [carga, setCarga] = useState<Carga>({ estado: 'cargando' });
  const [real, setReal] = useState(false);
  const actual = imagenes[indice];
  const url = actual?.url;
  const bytes = actual?.bytes ?? 0;
  const paso = (d: number) => {
    // «Descargar» desaparece mientras carga la siguiente: el foco se queda en el visor, no en la página.
    if (document.activeElement instanceof HTMLAnchorElement) cerrar.current?.focus();
    onIndice((indice + d + imagenes.length) % imagenes.length);
  };

  useEffect(() => {
    const d = ref.current;
    // showModal() enfoca «Cerrar» y, al cerrar, devuelve el foco a donde estaba.
    if (d && !d.open) d.showModal();
  }, []);

  useEffect(() => {
    setReal(false);
    if (!url) return;
    if (bytes > TOPE_VISTA_BYTES) {
      setCarga({ estado: 'error', texto: `El archivo es demasiado grande para la vista previa (máximo ${fmtBytes(TOPE_VISTA_BYTES)}).` });
      return;
    }
    setCarga({ estado: 'cargando' });
    const corte = new AbortController();
    let blob = '';
    (async () => {
      const res = await fetch(url, { credentials: 'same-origin', signal: corte.signal });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `Error ${res.status}`);
      const datos = await res.arrayBuffer();
      const tipo = tipoDeImagen(new Uint8Array(datos, 0, Math.min(12, datos.byteLength)));
      if (!tipo) throw new Error('El archivo no es una imagen JPG, PNG, WebP o GIF.');
      blob = URL.createObjectURL(new Blob([datos], { type: tipo }));
      if (corte.signal.aborted) return URL.revokeObjectURL(blob);
      setCarga({ estado: 'lista', blob });
    })().catch((err: Error) => {
      if (!corte.signal.aborted) setCarga({ estado: 'error', texto: err.message });
    });
    return () => {
      corte.abort();
      if (blob) URL.revokeObjectURL(blob);
    };
  }, [url, bytes]);

  if (!actual) return null;

  return createPortal(
    <dialog
      ref={ref}
      role="dialog"
      aria-label={actual.nombre}
      onClose={onClose}
      onKeyDown={(e) => {
        // El cajón del servicio también escucha Esc: aquí solo se cierra el visor.
        if (e.key === 'Escape') e.stopPropagation();
        if (e.key === 'ArrowLeft') paso(-1);
        if (e.key === 'ArrowRight') paso(1);
      }}
      className="fixed inset-0 m-0 flex h-[100dvh] max-h-none w-screen max-w-none flex-col gap-3 border-0 bg-[#0d1220] p-3 text-white"
    >
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-sm">
          <span className="block truncate font-semibold">{actual.nombre}</span>
          <span className="block truncate text-xs text-white/70">
            {fmtBytes(actual.bytes)}
            {imagenes.length > 1 && ` · ${indice + 1} de ${imagenes.length}`}
          </span>
        </p>
        {!sinDescarga && carga.estado === 'lista' && (
          <a className={BOTON} href={carga.blob} download={actual.nombre} aria-label="Descargar">
            <Download size={16} aria-hidden /> <span className="max-sm:hidden">Descargar</span>
          </a>
        )}
        {onEliminar && (
          <button type="button" className={cx(BOTON, '!text-[#fca5a5]')} onClick={onEliminar} aria-label="Eliminar">
            <Trash2 size={16} aria-hidden /> <span className="max-sm:hidden">Eliminar</span>
          </button>
        )}
        <button ref={cerrar} type="button" className={BOTON} onClick={() => ref.current?.close()} aria-label="Cerrar">
          <X size={16} aria-hidden /> <span className="max-sm:hidden">Cerrar</span>
        </button>
      </div>
      <div
        className={cx('min-h-0 flex-1 overflow-auto', !real && 'flex touch-pan-y items-center justify-center')}
        onPointerDown={(e) => {
          desde.current = e.pointerType === 'touch' && e.isPrimary ? e.clientX : null;
        }}
        onPointerUp={(e) => {
          if (desde.current === null || real) return;
          const x = e.clientX - desde.current;
          if (Math.abs(x) > 60) paso(x > 0 ? -1 : 1);
          desde.current = null;
        }}
      >
        {carga.estado === 'cargando' && <Loader2 size={24} className="animate-spin" aria-label="Cargando" />}
        {carga.estado === 'error' && <p className="max-w-sm text-center text-sm text-white/80">{carga.texto}</p>}
        {carga.estado === 'lista' && (
          <img
            src={carga.blob}
            alt={actual.nombre}
            onClick={() => setReal((r) => !r)}
            // El gris medio deja ver los logotipos sin fondo, oscuros o claros, sobre el visor oscuro.
            className={cx('bg-[#8b91a0]', real ? 'm-auto max-w-none cursor-zoom-out' : 'max-h-full max-w-full cursor-zoom-in object-contain')}
          />
        )}
      </div>
      {imagenes.length > 1 && (
        <div className="flex justify-center gap-2">
          <button type="button" className={BOTON} onClick={() => paso(-1)}>
            <ChevronLeft size={16} aria-hidden /> Anterior
          </button>
          <button type="button" className={BOTON} onClick={() => paso(1)}>
            Siguiente <ChevronRight size={16} aria-hidden />
          </button>
        </div>
      )}
    </dialog>,
    document.body,
  );
}
