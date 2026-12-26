import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { FolderUp, Loader2, MoreHorizontal, Upload, UploadCloud } from 'lucide-react';
import { ArchivoParaSubir, archivosDeArrastre, archivosDeInput } from '../webEstatica';
import { EstadoAmable } from './estado';
import { IconoEstado } from '../components/ui';

/**
 * Piezas del panel sencillo «Skyway Web». Son propias —no las del panel
 * principal— porque van en claro y con otra escala (ver `hosting.css`):
 * botones con su nombre escrito, una ventana por web y diálogos nativos.
 */

const cx = (...partes: (string | false | null | undefined)[]) => partes.filter(Boolean).join(' ');

type Variante = 'normal' | 'principal' | 'llano' | 'peligro';

const CLASE_VARIANTE: Record<Variante, string> = {
  normal: '',
  principal: 'mw-btn-principal',
  llano: 'mw-btn-llano',
  peligro: 'mw-btn-peligro',
};

export function Boton({
  variante = 'normal',
  cargando,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variante?: Variante; cargando?: boolean }) {
  return (
    <button type={type} className={cx('mw-btn', CLASE_VARIANTE[variante], className)} disabled={disabled || cargando} {...rest}>
      {cargando && <Loader2 size={18} className="mw-gira" aria-hidden />}
      {children}
    </button>
  );
}

const CLASE_TONO = { ok: 'mw-estado-ok', curso: 'mw-estado-curso', mal: 'mw-estado-mal', neutro: '' } as const;
const TONO_ICONO = { ok: 'ok', curso: 'info', mal: 'err', neutro: 'neutral' } as const;

export function Estado({ estado }: { estado: EstadoAmable }) {
  return (
    <span className={cx('mw-estado', CLASE_TONO[estado.tono])} data-estado={estado.tono}>
      <IconoEstado tone={TONO_ICONO[estado.tono]} size={14} />
      {estado.texto}
    </span>
  );
}

/**
 * La ventana: una web dibujada como una ventana de navegador, con su
 * dirección en la barra. Es como su dueño la reconoce.
 */
export function Ventana({
  direccion,
  barra,
  className,
  children,
}: {
  /** Dirección de la web, o null si aún no tiene. */
  direccion: string | null;
  /** Acciones a la derecha de la dirección (abrir, copiar). */
  barra?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cx('mw-ventana', className)}>
      <div className="mw-ventana-barra">
        <span className="mw-ventana-puntos" aria-hidden>
          <i />
          <i />
          <i />
        </span>
        <span className={cx('mw-direccion', !direccion && 'mw-direccion-vacia')}>{direccion ?? 'Sin dirección'}</span>
        {barra}
      </div>
      <div className="mw-ventana-cuerpo">{children}</div>
    </div>
  );
}

/** Diálogo nativo: el navegador se ocupa del foco, de Esc y del fondo. */
export function Dialogo({
  abierto,
  onCerrar,
  titulo,
  ancho,
  children,
}: {
  abierto: boolean;
  onCerrar: () => void;
  titulo: string;
  ancho?: boolean;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (abierto && !el.open) el.showModal();
    if (!abierto && el.open) el.close();
  }, [abierto]);
  return (
    <dialog
      ref={ref}
      className={cx('mw-dialogo', ancho && 'mw-dialogo-ancho')}
      onClose={onCerrar}
      // Un clic en el fondo (el propio <dialog>, fuera de su contenido) cierra.
      onClick={(e) => {
        if (e.target === ref.current) onCerrar();
      }}
    >
      {abierto && (
        <div className="mw-dialogo-dentro">
          <h2 className="mw-h2">{titulo}</h2>
          {children}
        </div>
      )}
    </dialog>
  );
}

/** Menú de una fila: las acciones que no caben a la vista, con su nombre. */
export function Menu({ etiqueta, children }: { etiqueta: string; children: React.ReactNode }) {
  const [abierto, setAbierto] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!abierto) return;
    const fuera = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setAbierto(false);
    };
    const tecla = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAbierto(false);
    };
    document.addEventListener('mousedown', fuera);
    document.addEventListener('keydown', tecla);
    return () => {
      document.removeEventListener('mousedown', fuera);
      document.removeEventListener('keydown', tecla);
    };
  }, [abierto]);
  return (
    <div className="mw-menu" ref={ref}>
      <button
        type="button"
        className="mw-btn mw-btn-llano mw-btn-icono"
        aria-label={etiqueta}
        aria-haspopup="menu"
        aria-expanded={abierto}
        onClick={() => setAbierto((v) => !v)}
      >
        <MoreHorizontal size={20} aria-hidden />
      </button>
      {abierto && (
        // Cualquier elección cierra el menú.
        <div className="mw-menu-lista" role="menu" onClick={() => setAbierto(false)}>
          {children}
        </div>
      )}
    </div>
  );
}

/**
 * Zona de subida: arrastrar, o elegir archivos o una carpeta. Los archivos se
 * leen en el mismo instante en que se sueltan (después el navegador ya no
 * deja leerlos).
 */
export function Subida({
  onArchivos,
  compacta,
  ocupada,
  detalle,
}: {
  onArchivos: (archivos: ArchivoParaSubir[]) => void;
  compacta?: boolean;
  ocupada?: boolean;
  detalle?: string;
}) {
  const avisar = useAviso();
  // Contador y no booleano: `dragleave` salta al pasar sobre cada hijo.
  const [encima, setEncima] = useState(0);
  const archivos = useRef<HTMLInputElement>(null);
  const carpeta = useRef<HTMLInputElement>(null);

  const entregar = (lista: ArchivoParaSubir[]) => {
    if (lista.length === 0) avisar('No se ha encontrado ningún archivo.', 'mal');
    else onArchivos(lista);
  };
  const alElegir = (e: React.ChangeEvent<HTMLInputElement>) => {
    entregar(archivosDeInput(e.target.files));
    e.target.value = '';
  };

  return (
    <div
      className={cx('mw-subida', compacta && 'mw-subida-compacta', encima > 0 && !ocupada && 'mw-subida-encima')}
      onDragEnter={(e) => {
        e.preventDefault();
        setEncima((n) => n + 1);
      }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={() => setEncima((n) => Math.max(0, n - 1))}
      onDrop={async (e) => {
        e.preventDefault();
        setEncima(0);
        if (ocupada) return;
        try {
          entregar(await archivosDeArrastre(e.dataTransfer));
        } catch {
          avisar('No se han podido leer los archivos. Utiliza «Elegir archivos».', 'mal');
        }
      }}
    >
      {!compacta && (
        <span className="mw-subida-icono" aria-hidden>
          <UploadCloud size={26} />
        </span>
      )}
      <div>
        <p className={compacta ? 'font-bold' : 'mw-h2'} style={{ margin: 0 }}>
          Sube o arrastra tus archivos
        </p>
        {detalle && (
          <p className="mw-suave" style={{ margin: compacta ? 0 : '6px 0 0' }}>
            {detalle}
          </p>
        )}
      </div>
      <div className="flex flex-wrap justify-center gap-3">
        <Boton variante={compacta ? 'llano' : 'normal'} disabled={ocupada} onClick={() => archivos.current?.click()}>
          <Upload size={18} aria-hidden /> Elegir archivos
        </Boton>
        <Boton variante={compacta ? 'llano' : 'normal'} disabled={ocupada} onClick={() => carpeta.current?.click()}>
          <FolderUp size={18} aria-hidden /> Elegir carpeta
        </Boton>
      </div>
      <input ref={archivos} type="file" multiple hidden onChange={alElegir} />
      {/* `webkitdirectory` no está en los tipos de React; lo admiten todos los navegadores actuales. */}
      <input ref={carpeta} type="file" multiple hidden onChange={alElegir} {...{ webkitdirectory: '' }} />
    </div>
  );
}

export function Progreso({ porcentaje, texto }: { porcentaje: number | null; texto: string }) {
  return (
    <div className="mw-tarjeta" style={{ padding: 18 }} role="status" aria-live="polite">
      <div className="mw-progreso">
        <i style={{ width: `${porcentaje ?? 100}%`, opacity: porcentaje === null ? 0.6 : 1 }} />
      </div>
      <p style={{ margin: '10px 0 0', fontWeight: 600 }}>{texto}</p>
    </div>
  );
}

// ---------- aviso flotante ----------

type Avisar = (texto: string, tono?: 'ok' | 'mal') => void;

const AvisoContext = createContext<Avisar>(() => {});

/** Aviso breve al pie de la pantalla. Uno a la vez: el nuevo sustituye al anterior. */
export function AvisoProvider({ children }: { children: React.ReactNode }) {
  const [aviso, setAviso] = useState<{ texto: string; tono: 'ok' | 'mal'; n: number } | null>(null);
  const avisar = useCallback<Avisar>((texto, tono = 'ok') => {
    setAviso((previo) => ({ texto, tono, n: (previo?.n ?? 0) + 1 }));
  }, []);
  useEffect(() => {
    if (!aviso) return;
    // Un error se lee más despacio que una confirmación.
    const t = setTimeout(() => setAviso(null), aviso.tono === 'mal' ? 7000 : 3500);
    return () => clearTimeout(t);
  }, [aviso]);
  return (
    <AvisoContext.Provider value={avisar}>
      {children}
      {aviso && (
        <div key={aviso.n} className={cx('mw-flotante', aviso.tono === 'mal' && 'mw-flotante-mal')} role="status" aria-live="polite">
          {aviso.texto}
        </div>
      )}
    </AvisoContext.Provider>
  );
}

export function useAviso(): Avisar {
  return useContext(AvisoContext);
}
