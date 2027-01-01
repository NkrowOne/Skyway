import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Check, CheckCircle2, Copy, Info, Loader2, X } from 'lucide-react';
import { useDesborde, usePresence } from '../hooks';
import { copyToClipboard, cx, Tone } from '../utils';

// ---------- Button ----------
type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'outline';
  size?: 'sm' | 'md' | 'lg';
  loading?: boolean;
  /** Éxito momentáneo tras guardar: muestra un check que aparece con un pop. */
  success?: boolean;
};

/** Temporizador para el estado de éxito momentáneo de un botón (check tras guardar). */
export function useFlash(ms = 1600): [boolean, () => void] {
  const [on, setOn] = useState(false);
  const timer = useRef<number>();
  const flash = useCallback(() => {
    setOn(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOn(false), ms);
  }, [ms]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return [on, flash];
}

export function Button({ variant = 'primary', size = 'md', loading, success, className, children, disabled, type = 'button', ...rest }: ButtonProps) {
  const base =
    'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-semibold transition-[background-color,border-color,color] duration-[--dur-1] ease-out disabled:cursor-not-allowed';
  const variants = {
    // El botón de Nubimio sobre la noche: papel con tinta encima, y blanco al
    // pasar. Es la única superficie clara de la pantalla, así que se lee como
    // la acción principal sin color, degradado ni resplandor.
    // Desactivado no se transparenta: un claro al 45 % sobre la noche quedaba
    // gris sucio con la tinta casi ilegible. Pasa a superficie apagada.
    primary: 'bg-acc text-bg hover:bg-acc-encima active:bg-acc/90 disabled:bg-surface3 disabled:text-subtle disabled:hover:bg-surface3',
    secondary: 'border border-line2 bg-surface text-txt hover:bg-surface2 active:bg-surface3 disabled:opacity-45',
    outline: 'border border-line2 bg-transparent text-txt hover:bg-surface2 disabled:opacity-45',
    ghost: 'bg-transparent text-sub hover:bg-surface2 hover:text-txt disabled:opacity-45',
    danger: 'border border-err/30 bg-err/10 text-err hover:border-err/50 hover:bg-err/20 disabled:opacity-45',
  };
  // Las alturas salen de medidas.css, como la de .input: un botón y un campo en
  // la misma fila se alinean sin ajustes puntuales, y con el dedo todos llegan
  // a 44px. `lg` solo da más aire a los lados.
  const sizes = {
    sm: 'h-mini px-3 text-xs',
    md: 'h-campo px-4 text-base',
    lg: 'h-campo px-5 text-base',
  };
  return (
    // `type="button"` por defecto: dentro de un <form>, un botón sin tipo
    // envía el formulario, y bastaba olvidarlo una vez para que «Cancelar»
    // guardara. Los de envío lo declaran a mano.
    <button type={type} className={cx(base, variants[variant], sizes[size], className)} disabled={disabled || loading} {...rest}>
      {loading ? <Loader2 size={14} className="animate-spin" /> : success ? <Check size={14} className="pop-in text-current" /> : null}
      {children}
    </button>
  );
}

// ---------- Chip ----------
type ChipSize = 'sm' | 'md';

/*
 * Cuatro piezas, cada una con una forma que no se confunde con las demás:
 * - Dato (`Chip`): solo un filo, texto gris.
 * - Filtro (`Chip` pulsable): con filo de tinta el elegido; los demás, sin caja.
 *   No va lleno: competiría con el botón principal de la pantalla.
 * - Estado (`StatusBadge`): fondo de color, icono vivo y su palabra.
 * - Contador (`Contador`): solo la cifra; de color únicamente si pide atención.
 */
const CHIP_BASE = 'border-line2 bg-transparent';

const CHIP_ICON: Record<Tone, string> = {
  ok: 'text-ok',
  warn: 'text-warn',
  err: 'text-err',
  info: 'text-acc-soft',
  neutral: 'text-subtle',
};

const CHIP_TEXT: Record<Tone, string> = {
  ok: 'text-sub',
  warn: 'text-sub',
  err: 'text-err',
  info: 'text-sub',
  neutral: 'text-sub',
};

/** Chip pulsable: encendido es superficie sólida; apagado, nada hasta que lo tocas. */
const CHIP_ON = 'border-txt bg-surface font-semibold text-txt';
const CHIP_IDLE = 'border-transparent bg-transparent text-sub hover:bg-surface2 hover:text-txt';

/**
 * Etiqueta compacta: metadato, filtro o contador.
 *
 * Sustituye a la docena de `<span>` con `rounded-* px-* text-[..px]` que había
 * repartidos por las páginas, cada uno con su radio, su tamaño y su punto de
 * color. Si es pulsable se comporta como filtro (`active` decide si está
 * encendido); si no, es una etiqueta y se renderiza como `<span>`.
 */
export function Chip({
  tone = 'neutral',
  size = 'md',
  icon,
  children,
  onClick,
  active = true,
  title,
  className,
}: {
  tone?: Tone;
  size?: ChipSize;
  icon?: React.ReactNode;
  children: React.ReactNode;
  onClick?: () => void;
  /** Solo para chips pulsables: apagado cuando es false. */
  active?: boolean;
  title?: string;
  className?: string;
}) {
  const shape = cx(
    'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border font-medium transition-colors duration-[--dur-1]',
    onClick ? 'h-8 rounded-md px-3 text-xs max-sm:h-10' : size === 'sm' ? 'h-[1.125rem] rounded-chip px-1.5 text-micro' : 'h-[1.375rem] rounded-chip px-2 text-xs',
    onClick ? (active ? CHIP_ON : CHIP_IDLE) : cx(CHIP_BASE, CHIP_TEXT[tone]),
    onClick && 'press cursor-pointer',
    className,
  );
  const body = (
    <>
      {icon && <span className={cx('flex shrink-0 items-center', CHIP_ICON[tone])}>{icon}</span>}
      {children}
    </>
  );
  if (onClick) {
    return (
      <button type="button" onClick={onClick} title={title} aria-pressed={active} className={shape}>
        {body}
      </button>
    );
  }
  return (
    <span title={title} className={shape}>
      {body}
    </span>
  );
}

// ---------- Segmented ----------
/**
 * Control segmentado: dos o tres vistas excluyentes de lo mismo.
 *
 * Estaba escrito cinco veces —logs, monitor, métricas, alertas y variables—
 * con cinco radios, cinco rellenos y tres fondos distintos para el mismo
 * trabajo. Como con Chip y StatusBadge, una sola pieza: la pastilla activa es
 * superficie sólida sobre el carril hundido, y el resto solo texto.
 */
export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  size = 'md',
  full,
  label,
  className,
}: {
  options: { key: T; label: React.ReactNode; icon?: React.ReactNode; badge?: React.ReactNode; title?: string }[];
  value: T;
  onChange: (key: T) => void;
  size?: 'sm' | 'md';
  /** Ocupa todo el ancho y reparte las opciones: para el móvil. */
  full?: boolean;
  label?: string;
  className?: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className={cx(
        // Si no cabe en una línea, las opciones pasan a la siguiente: deslizadas no se verían.
        'inline-flex max-w-full shrink-0 flex-wrap items-center gap-0.5 rounded-lg bg-surface3/70 p-0.5',
        full && 'flex w-full',
        className,
      )}
    >
      {options.map((o) => {
        const on = o.key === value;
        return (
          <button
            key={String(o.key)}
            type="button"
            onClick={() => onChange(o.key)}
            aria-pressed={on}
            title={o.title}
            className={cx(
              'press flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-3 text-xs font-medium transition-colors duration-[--dur-1]',
              // En táctil la pastilla crece hasta un objetivo que se acierta con el pulgar.
              size === 'sm' ? 'h-7 max-sm:h-9' : 'h-8 max-sm:h-10',
              full && 'flex-1',
              on ? 'bg-surface font-semibold text-txt shadow-lvl1' : 'text-subtle hover:text-txt',
            )}
          >
            {o.icon}
            {o.label}
            {o.badge}
          </button>
        );
      })}
    </div>
  );
}

// ---------- Toggle ----------
/**
 * Interruptor accesible y compacto, en el estilo del panel. El dibujo mide 22px,
 * pero la zona que responde al toque la amplía un pseudoelemento hasta ~42px:
 * así se mantiene discreto sin ser imposible de acertar con el pulgar.
 */
export function Toggle({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'relative inline-flex h-[1.375rem] w-[2.375rem] shrink-0 items-center rounded-full transition-colors duration-200 before:absolute before:-inset-2.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-cursor',
        // Encendido: carril claro con el botón en tinta. Apagado: carril de raya
        // con el botón gris. Se distinguen por tono y por posición, sin color.
        checked ? 'bg-acc' : 'bg-line2',
        disabled && 'cursor-not-allowed opacity-50',
      )}
    >
      <span className={cx('inline-block h-[1rem] w-[1rem] rounded-full transition-[transform,background-color] duration-200', checked ? 'translate-x-[19px] bg-bg' : 'translate-x-[3px] bg-sub')} />
    </button>
  );
}

// ---------- EmptyState ----------
/**
 * Hueco vacío con salida. Un panel sin datos no es un error: es el momento de
 * decir qué hay que hacer para que deje de estarlo, así que `action` es lo
 * normal y omitirla, la excepción.
 */
export function EmptyState({
  icon,
  title,
  description,
  action,
  compact,
  className,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cx(
        'flex flex-col items-center justify-center text-center',
        compact ? 'gap-1.5 px-4 py-8' : 'gap-2 px-6 py-14',
        className,
      )}
    >
      {icon && <span className="mb-1 text-subtle [&>svg]:h-6 [&>svg]:w-6">{icon}</span>}
      <p className={cx('font-semibold text-txt', compact ? 'text-sm' : 'text-base')}>{title}</p>
      {description && <p className="max-w-sm text-balance text-xs leading-5 text-subtle">{description}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

// ---------- ErrorState ----------
/**
 * Una consulta que falla no es un panel vacío.
 *
 * Varias pantallas presentaban el fallo como ausencia de datos —y el panel de
 * alertas llegaba a decir «Todo en orden» con su punto verde cuando lo que
 * pasaba es que la petición no había llegado—. Un error dice qué ha fallado y
 * ofrece volver a intentarlo.
 */
export function ErrorState({
  title = 'No se han podido cargar los datos',
  error,
  onRetry,
  retrying,
  compact,
  className,
}: {
  title?: string;
  error?: unknown;
  onRetry?: () => void;
  retrying?: boolean;
  compact?: boolean;
  className?: string;
}) {
  const detalle = error instanceof Error ? error.message : typeof error === 'string' ? error : null;
  return (
    <div
      role="alert"
      className={cx(
        'flex flex-col items-center justify-center gap-2 text-center',
        compact ? 'px-4 py-8' : 'px-6 py-14',
        className,
      )}
    >
      <AlertCircle size={compact ? 18 : 22} className="text-err" aria-hidden />
      <p className={cx('font-semibold text-txt', compact ? 'text-sm' : 'text-base')}>{title}</p>
      {detalle && <p className="max-w-sm text-balance text-xs leading-5 text-subtle">{detalle}</p>}
      {onRetry && (
        <Button variant="secondary" size="sm" className="mt-2" onClick={onRetry} loading={retrying}>
          Reintentar
        </Button>
      )}
    </div>
  );
}

// ---------- PageHeader ----------
/**
 * Cabecera de página. Existía escrita a mano y distinta en cada una de las
 * quince páginas; unificarla es lo que hace que se noten como un mismo producto.
 */
export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
  className,
}: {
  /** Rótulo pequeño en versalitas sobre el título: dice dónde estás. */
  eyebrow?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}) {
  return (
    <header className={cx('flex min-h-9 flex-wrap items-end justify-between gap-x-4 gap-y-3 max-sm:items-center', className)}>
      <div className="min-w-0">
        {eyebrow && (
          // En el móvil sobra: la barra de arriba ya dice dónde estás.
          <p className="mb-1 eyebrow text-subtle max-sm:hidden">{eyebrow}</p>
        )}
        <h1 className="truncate text-2xl font-bold text-txt">{title}</h1>
        {description && <p className="mt-1 max-w-2xl text-xs leading-5 text-sub">{description}</p>}
      </div>
      {actions && <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

// ---------- Section ----------
/** Bloque con título dentro de una página. Un solo patrón para todos. */
export function Section({
  title,
  description,
  actions,
  children,
  className,
  bare,
}: {
  title?: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  /** Sin caja: solo la cabecera y el contenido, para secciones que ya traen la suya. */
  bare?: boolean;
}) {
  return (
    <section className={cx(!bare && 'card', className)}>
      {(title || actions) && (
        <div
          className={cx(
            'flex flex-wrap items-center justify-between gap-x-3 gap-y-2',
            bare ? 'mb-3' : 'border-b border-line px-5 py-3.5',
          )}
        >
          <div className="min-w-0">
            {title && <h2 className="truncate text-base font-semibold text-txt">{title}</h2>}
            {description && <p className="mt-0.5 text-xs leading-5 text-subtle">{description}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

// ---------- Menu ----------
/**
 * Menú anclado. Había tres implementaciones a mano (Layout, LogViewer,
 * LogsTab), cada una con su forma de cerrarse —y ninguna cerraba con Esc.
 * Esta cierra al pulsar fuera, con Esc, y devuelve el foco al disparador. Las
 * flechas recorren las entradas. Si debajo no cabe, se abre hacia arriba (en
 * las últimas filas de una lista quedaba fuera de la pantalla) y, si a lo
 * ancho no cabe con su lado, se abre con el otro: `align` es el preferido.
 */
export function Menu({
  open,
  onClose,
  children,
  align = 'right',
  className,
}: {
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
  align?: 'left' | 'right';
  className?: string;
}) {
  const { mounted, closing } = usePresence(open, 160);
  const ref = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [arriba, setArriba] = useState(false);
  const [lugar, setLugar] = useState({ lado: align, corre: 0 });

  useLayoutEffect(() => {
    const ancla = ref.current?.parentElement?.getBoundingClientRect();
    if (!open || !mounted || !ancla) return;
    // Las medidas sin transformar: al medir, la animación de entrada ya lo encoge.
    const alto = ref.current!.offsetHeight + 12;
    setArriba(window.innerHeight - ancla.bottom < alto && ancla.top > alto);
    // Lo que se sale de la pantalla con cada lado, con 8 px de margen: con un botón a la izquierda
    // en el móvil, un menú alineado por la derecha perdía los iconos.
    const ancho = ref.current!.offsetWidth + 8;
    const fuera = { right: ancho - ancla.right, left: ancla.left + ancho - document.documentElement.clientWidth };
    const otro = align === 'right' ? 'left' : 'right';
    const lado = fuera[align] > 0 && fuera[otro] < fuera[align] ? otro : align;
    // Si tampoco cabe entero con ese, se corre lo que falte.
    setLugar({ lado, corre: Math.max(0, fuera[lado]) });
  }, [open, mounted, align]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const ancla = ref.current?.parentElement;
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) && ancla?.contains(document.activeElement)) {
        const entradas = [...ref.current!.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)')];
        if (entradas.length === 0) return;
        e.preventDefault();
        const i = entradas.indexOf(document.activeElement as HTMLElement);
        const paso = e.key === 'ArrowDown' ? i + 1 : e.key === 'ArrowUp' ? (i < 0 ? -1 : i - 1) : e.key === 'Home' ? 0 : -1;
        entradas.at(paso % entradas.length)?.focus();
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        // Esc cierra el menú y nada más: sin esto, un menú abierto dentro de
        // un diálogo cerraba también el diálogo (ambos escuchan en window).
        e.stopPropagation();
        if (ref.current?.contains(document.activeElement)) ancla?.querySelector<HTMLElement>('button')?.focus();
        onCloseRef.current();
      }
    };
    /*
     * `mousedown` y no `click`: cierra antes de que el clic active lo que haya
     * debajo. El ancla (el contenedor `relative` que envuelve al disparador y
     * al menú) cuenta como «dentro»: si no, pulsar el disparador con el menú
     * abierto lo cerraría en mousedown y el click posterior volvería a
     * abrirlo, y el menú no se cerraría nunca desde su propio botón.
     */
    const onDown = (e: PointerEvent) => {
      const ancla = ref.current?.parentElement ?? ref.current;
      if (ancla && !ancla.contains(e.target as Node)) onCloseRef.current();
    };
    // pointerdown cubre ratón y dedo: con mousedown, en iOS el toque fuera
    // llegaba tarde (tras el touchend) o no llegaba dentro de un scroll.
    // En captura: se atiende antes que los diálogos, que escuchan en burbuja.
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onDown);
    };
  }, [open]);

  if (!mounted) return null;
  return (
    <div
      ref={ref}
      role="menu"
      style={{ [lugar.lado]: -lugar.corre }}
      className={cx(
        'lit lit-alto absolute z-50 min-w-[11.875rem] rounded-xl border border-line bg-surface p-1 shadow-lvl3',
        arriba ? 'bottom-full mb-1.5' : 'top-full mt-1.5',
        closing ? 'menu-out' : 'menu-in',
        className,
      )}
    >
      {children}
    </div>
  );
}

/** Entrada de menú: alto uniforme y estados coherentes en todos los menús. */
export function MenuItem({
  onClick,
  icon,
  children,
  danger,
  active,
  disabled,
  className,
}: {
  onClick?: () => void;
  icon?: React.ReactNode;
  children: React.ReactNode;
  danger?: boolean;
  active?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      disabled={disabled}
      className={cx(
        'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors duration-[--dur-1] disabled:opacity-45',
        danger ? 'text-err hover:bg-err/10' : active ? 'bg-surface2 text-txt' : 'text-sub hover:bg-surface2 hover:text-txt',
        className,
      )}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  );
}

// ---------- Kbd ----------
export function Kbd({ children, className }: { children: React.ReactNode; className?: string }) {
  return <kbd className={cx('kbd', className)}>{children}</kbd>;
}

// ---------- Field ----------
/** Si dentro hay una sola casilla (`.input`), va en la ficha con su rótulo dentro (ficha.css). */
function esCasilla(hijo: React.ReactNode): boolean {
  if (!React.isValidElement<{ className?: unknown; children?: React.ReactNode }>(hijo)) return false;
  const clase = typeof hijo.props.className === 'string' ? hijo.props.className.split(/\s+/) : [];
  return clase.includes('input') || (clase.includes('relative') && React.Children.toArray(hijo.props.children).some(esCasilla));
}

export function Field({
  label,
  hint,
  error,
  children,
  group,
}: {
  label: React.ReactNode;
  hint?: React.ReactNode;
  error?: string | null;
  children: React.ReactNode;
  /**
   * Para cuando dentro hay varios controles (una lista de casillas, un grupo de
   * opciones) en vez de uno solo.
   *
   * Un `<label>` alrededor de varias casillas es HTML inválido y hace que
   * pulsar el rótulo del grupo marque la primera de la lista. En ese caso el
   * envoltorio pasa a ser `<fieldset>` y el rótulo, su `<legend>`.
   */
  group?: boolean;
}) {
  const Envoltorio = group ? 'fieldset' : 'label';
  const celda = !group && esCasilla(children);
  const Rotulo = group ? 'legend' : 'span';
  return (
    <Envoltorio className={celda ? 'celda' : 'block min-w-0'}>
      {/* 18 px, el alto de una etiqueta «Configurado»: así el campo de al lado queda a la misma altura */}
      <Rotulo className="celda__rotulo mb-1.5 flex min-h-[1.125rem] items-center gap-1.5 text-xs font-medium text-sub">{label}</Rotulo>
      {children}
      {error ? (
        <span className="celda__ayuda mt-1 flex items-center gap-1 text-xs text-err">
          <AlertCircle size={11} /> {error}
        </span>
      ) : (
        hint && <span className="celda__ayuda mt-1 block text-xs leading-4 text-subtle">{hint}</span>
      )}
    </Envoltorio>
  );
}

// ---------- NumberInput ----------
type NumberInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> & {
  value: number;
  onChange: (value: number) => void;
  /** Qué número se emite mientras el campo está vacío (por defecto 0). */
  emptyValue?: number;
};

/**
 * Campo numérico controlado que **se puede vaciar**. Un `<input type="number">`
 * atado directamente a un número se rellena solo al borrarlo (`Number('') || 0`
 * vuelve a 0), y obliga a escribir encima del valor anterior. Aquí el texto vive
 * en un estado propio: se puede dejar en blanco mientras se teclea y solo se
 * normaliza al salir del campo.
 */
export function NumberInput({ value, onChange, emptyValue = 0, onFocus, onBlur, ...rest }: NumberInputProps) {
  const [text, setText] = useState(() => String(value));
  const editing = useRef(false);

  // Los cambios que vienen de fuera (carga de datos, descartar cambios, un
  // clamp del padre) refrescan el texto, pero nunca mientras se está escribiendo.
  useEffect(() => {
    if (!editing.current) setText(String(value));
  }, [value]);

  return (
    <input
      {...rest}
      type="number"
      value={text}
      onFocus={(e) => {
        editing.current = true;
        onFocus?.(e);
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        const n = Number(raw);
        onChange(raw.trim() === '' || Number.isNaN(n) ? emptyValue : n);
      }}
      onBlur={(e) => {
        editing.current = false;
        setText(String(value));
        onBlur?.(e);
      }}
    />
  );
}

// ---------- EditorBar ----------
/**
 * Dock de guardado flotante elevado: solo aparece cuando hay cambios pendientes (dirty),
 * flotando de manera limpia sobre el contenido y evitando solaparse con la barra de tareas.
 */
export function EditorBar({
  dirty,
  saving,
  saved,
  onSave,
  onDiscard,
  saveLabel = 'Guardar cambios',
  dirtyLabel = 'Hay cambios sin guardar',
}: {
  dirty: boolean;
  saving?: boolean;
  saved?: boolean;
  onSave: () => void;
  onDiscard?: () => void;
  saveLabel?: string;
  dirtyLabel?: string;
}) {
  if (!dirty && !saved) return null;

  return (
    <div className="lit lit-alto menu-in sticky bottom-[calc(1rem+env(safe-area-inset-bottom))] z-40 mx-auto mt-6 flex w-[calc(100%-1.5rem)] max-w-lg items-center justify-between gap-3 rounded-2xl border border-line2 bg-surface2 p-2.5 pl-4 shadow-lvl3 sm:bottom-6">
      <span className="flex min-w-0 items-center gap-2 text-xs font-medium text-warn">
        <IconoEstado tone="warn" size={14} className="pulse-soft shrink-0" />
        {/* En un móvil estrecho no cabe junto a los dos botones: queda el icono, y el texto para el lector de pantalla */}
        <span className="line-clamp-2 leading-4 max-[379px]:sr-only">{dirtyLabel}</span>
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        {dirty && onDiscard && (
          <Button variant="ghost" size="sm" onClick={onDiscard} className="text-xs text-sub hover:text-txt">
            Descartar
          </Button>
        )}
        <Button
          size="sm"
          variant="primary"
          onClick={onSave}
          loading={saving}
          disabled={!dirty}
          success={saved && !dirty}
          className="px-3.5"
        >
          {saveLabel}
        </Button>
      </div>
    </div>
  );
}

// ---------- StatusBadge ----------
/**
 * Estado de algo (un servicio, una factura, un DNS): cápsula con fondo y texto
 * del color, un icono y la palabra. La misma en listas, fichas y móvil, para
 * que se lea de un vistazo sin leyenda; el gris queda para lo inactivo,
 * archivado o sin empezar. Nunca un punto suelto ni texto gris.
 *
 * Los tonos: `ok` terminado o funcionando · `warn` espera algo de quien lo lee ·
 * `err` vencido, suspendido, rechazado o con errores · `info` avanza o espera a
 * otra persona · `neutral` inactivo, archivado, anulado o sin empezar.
 *
 * Un dato que no es un estado (rol, tipo, filtro) va en un `Chip` sin color.
 */
/** El icono, un paso más vivo que la palabra. */
const ESTADO_VIVO: Record<Tone, string> = {
  ok: 'text-ok-vivo',
  warn: 'text-warn-vivo',
  err: 'text-err-vivo',
  info: 'text-info-vivo',
  neutral: 'text-subtle',
};

const ESTADO_TINTE: Record<Tone, string> = {
  ok: 'bg-ok-fondo text-ok',
  warn: 'bg-warn-fondo text-warn',
  err: 'bg-err-fondo text-err',
  info: 'bg-info-fondo text-info',
  neutral: 'bg-neutro-fondo text-sub',
};

/*
 * Los iconos de la escala única de estados (Diseño, 25-12), los mismos que en el
 * Área de clientes: el estado se distingue también sin el color.
 */
const ESTADO_TRAZO: Record<Tone, string> = {
  ok: 'M8 .75a7.25 7.25 0 1 0 0 14.5A7.25 7.25 0 0 0 8 .75Zm3.9 5.2-4.4 5.1a.9.9 0 0 1-1.3.06L4.1 9.05a.9.9 0 0 1 1.25-1.3l1.43 1.38 3.76-4.36a.9.9 0 0 1 1.36 1.18Z',
  warn: 'M6.6 1.7a1.6 1.6 0 0 1 2.8 0l5.8 10.5a1.6 1.6 0 0 1-1.4 2.4H2.2a1.6 1.6 0 0 1-1.4-2.4ZM8 5a.9.9 0 0 0-.9.9v3a.9.9 0 0 0 1.8 0v-3A.9.9 0 0 0 8 5Zm0 5.9a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z',
  info: 'M8 .75a7.25 7.25 0 1 0 0 14.5A7.25 7.25 0 0 0 8 .75ZM8 3.6a.9.9 0 0 1 .9.9v3.1l2 1.5a.9.9 0 0 1-1.1 1.45L7.46 8.8a.9.9 0 0 1-.36-.72V4.5A.9.9 0 0 1 8 3.6Z',
  err: 'M5.3.9h5.4l4.4 4.4v5.4l-4.4 4.4H5.3L.9 10.7V5.3Zm.5 3.6a.9.9 0 0 0-1.3 1.3L6.7 8l-2.2 2.2a.9.9 0 0 0 1.3 1.3L8 9.3l2.2 2.2a.9.9 0 0 0 1.3-1.3L9.3 8l2.2-2.2a.9.9 0 0 0-1.3-1.3L8 6.7Z',
  neutral: 'M8 .75a7.25 7.25 0 1 0 0 14.5A7.25 7.25 0 0 0 8 .75Zm0 1.8a5.45 5.45 0 1 1 0 10.9 5.45 5.45 0 0 1 0-10.9ZM5.2 7.1h5.6v1.8H5.2Z',
};

export function IconoEstado({ tone, size = 13, className }: { tone: Tone; size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="currentColor" fillRule="evenodd" className={className} aria-hidden focusable="false">
      <path d={ESTADO_TRAZO[tone]} />
    </svg>
  );
}

export function StatusBadge({
  tone,
  label,
  pulse,
  replicas,
  size = 'md',
  title,
  className,
}: {
  tone: Tone;
  label: React.ReactNode;
  /** Algo está ocurriendo ahora mismo: el icono late. */
  pulse?: boolean;
  replicas?: { running: number; total: number };
  size?: 'sm' | 'md';
  title?: string;
  className?: string;
}) {
  return (
    <span
      title={title}
      data-estado={tone}
      className={cx(
        'inline-flex shrink-0 items-center whitespace-nowrap rounded-chip font-semibold',
        size === 'sm' ? 'h-[1.125rem] gap-1 px-1.5 text-micro' : 'h-[1.375rem] gap-1.5 pl-1.5 pr-2 text-xs',
        ESTADO_TINTE[tone],
        className,
      )}
    >
      <IconoEstado tone={tone} size={size === 'sm' ? 11 : 13} className={cx('shrink-0', ESTADO_VIVO[tone], pulse && 'pulse-soft')} />
      {label}
      {replicas && replicas.total > 1 && (
        <span className={cx('tnum', replicas.running < replicas.total && 'text-warn')}>
          {replicas.running}/{replicas.total}
        </span>
      )}
    </span>
  );
}

// ---------- Contador ----------
const CONTADOR_TONO = {
  neutral: 'bg-surface3 text-txt',
  warn: 'bg-[#f5b53d] text-[#131928]',
  err: 'bg-[#d92d20] text-white',
};

/** Una cifra junto a un nombre (menú, campana). Lleno de color solo si pide atención; por encima de 99, «99+». */
export function Contador({ n, tone = 'neutral', className }: { n: number; tone?: keyof typeof CONTADOR_TONO; className?: string }) {
  return (
    <span className={cx('tnum inline-flex h-[1.125rem] min-w-[1.125rem] shrink-0 items-center justify-center rounded-chip px-1 text-micro font-bold leading-none', CONTADOR_TONO[tone], className)}>
      {n > 99 ? '99+' : n}
    </span>
  );
}

/** El contador donde no cabe la cifra (el menú plegado): un punto de su mismo color. */
export function PuntoContador({ tone = 'neutral', className }: { tone?: keyof typeof CONTADOR_TONO; className?: string }) {
  const fondo = { neutral: 'bg-txt', warn: 'bg-[#f5b53d]', err: 'bg-[#d92d20]' }[tone];
  return <span aria-hidden className={cx('size-2 rounded-full ring-2 ring-bg', fondo, className)} />;
}

// ---------- Skeleton ----------
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cx('skeleton', className)} />;
}

// ---------- Modal ----------
/**
 * Qué cuenta como enfocable dentro de un diálogo. Los deshabilitados quedan
 * fuera: antes entraban en la lista y el tabulador podía atascarse en uno.
 */
const FOCUSABLES =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Si el panel que contiene la ventana está a la vista. Las de una pestaña que se oculta sin
 * desmontarse se retiran con ella y vuelven al abrirla: con «Atrás» se quedaban encima de otra.
 */
export const PanelVisible = createContext(true);

export function Modal({
  open: pedida,
  onClose,
  title,
  children,
  wide,
  dirty,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  wide?: boolean;
  /**
   * Hay trabajo escrito sin guardar.
   *
   * Con esto puesto, Esc y el clic fuera dejan de descartarlo en silencio y
   * piden confirmación. Es el mismo trato que ya daba el drawer de servicio a
   * sus pestañas con cambios.
   */
  dirty?: boolean;
}) {
  const open = useContext(PanelVisible) && pedida;
  // Presencia: el modal permanece montado durante la animación de salida.
  const { mounted, closing } = usePresence(open, 220);
  const [confirmandoCierre, setConfirmandoCierre] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  // onClose suele ser una arrow recreada en cada render del padre: si el efecto
  // dependiera de ella, cada tecla en un input controlado lo re-ejecutaría y su
  // cleanup devolvería el foco al elemento previo (te "sacaba" del campo).
  const pedirCierre = useCallback(() => {
    if (dirty) setConfirmandoCierre(true);
    else onClose();
  }, [dirty, onClose]);
  const onCloseRef = useRef(pedirCierre);
  onCloseRef.current = pedirCierre;

  // Al cerrarse de verdad, la pregunta pendiente se olvida.
  useEffect(() => {
    if (!open) setConfirmandoCierre(false);
  }, [open]);

  /*
   * Depende también de `mounted`: en el render en el que `open` pasa a true el
   * panel todavía no existe —usePresence monta un render después—, así que un
   * efecto atado solo a `open` buscaba el panel cuando aún era null y no movía
   * el foco a ninguna parte.
   */
  useEffect(() => {
    if (!open || !mounted) return;
    previousFocus.current = document.activeElement as HTMLElement | null;

    // Llevar el foco dentro. Sin esto el «focus trap» no atrapa nada: el foco
    // sigue en el disparador y el tabulador recorre la página de detrás.
    const llevarElFoco = () => {
      const panel = panelRef.current;
      if (!panel || panel.contains(document.activeElement)) return;
      const primero = panel.querySelector<HTMLElement>(FOCUSABLES);
      (primero ?? panel).focus();
    };
    const raf = requestAnimationFrame(llevarElFoco);

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      } else if (e.key === 'Tab' && panelRef.current) {
        // Focus trap sencillo dentro del panel.
        const focusables = panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLES);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKey);
      previousFocus.current?.focus?.();
    };
  }, [open, mounted]);

  if (!mounted) return null;
  return createPortal(
    <div
      className={cx(
        'fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/65 p-4 pt-[10dvh] max-sm:items-end max-sm:p-0 max-sm:pt-8',
        closing ? 'overlay-out' : 'overlay-in',
      )}
      onMouseDown={pedirCierre}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label={title}
        className={cx(
          'lit lit-alto relative w-full rounded-2xl border border-line bg-surface shadow-lvl3',
          wide ? 'max-w-2xl' : 'max-w-md',
          // En móvil, hoja inferior: ancho completo, sube desde abajo y respeta el gesto del sistema.
          'max-sm:max-h-[92dvh] max-sm:max-w-full max-sm:overflow-y-auto max-sm:overscroll-contain max-sm:rounded-b-none max-sm:border-x-0 max-sm:border-b-0 max-sm:safe-b',
          closing ? 'modal-out' : 'modal-in',
        )}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* En la hoja móvil la cabecera se queda fija: en un formulario largo
            la X se iba con el scroll y no había forma rápida de salir. */}
        <div className="max-sm:sticky max-sm:top-0 max-sm:z-10 max-sm:rounded-t-2xl max-sm:bg-surface">
          <div aria-hidden className="mx-auto mt-2 h-1 w-9 rounded-full bg-line sm:hidden" />
          <div className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
            <h2 className="min-w-0 truncate text-base font-semibold">{title}</h2>
            <button
              type="button"
              onClick={pedirCierre}
              className="press -my-1 shrink-0 rounded-md p-1 text-sub transition-colors hover:bg-surface2 hover:text-txt max-sm:-my-2 max-sm:p-2.5"
              title="Cerrar (Esc)"
              aria-label="Cerrar"
            >
              <X size={16} />
            </button>
          </div>
        </div>
        <div className="p-5">{children}</div>

        {/* La pregunta se pinta dentro del propio panel: apilar un diálogo
            sobre otro complica el foco sin ganar nada. */}
        {confirmandoCierre && (
          <div className="overlay-in absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 rounded-2xl bg-surface p-6 text-center">
            <p className="text-base font-semibold">Hay cambios sin guardar</p>
            <p className="max-w-xs text-xs leading-5 text-sub">Si cierras ahora, los cambios se perderán.</p>
            <div className="mt-1 flex gap-2">
              <Button variant="ghost" size="sm" onClick={() => setConfirmandoCierre(false)}>
                Seguir editando
              </Button>
              <Button variant="danger" size="sm" onClick={onClose}>
                Descartar cambios
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

// ---------- Confirm ----------
export function ConfirmModal({
  open,
  onClose,
  onConfirm,
  title,
  message,
  confirmLabel = 'Eliminar',
  cancelLabel = 'Cancelar',
  // Por defecto rojo (borrados). Acciones reversibles como reiniciar pasan un tono más sereno.
  confirmVariant = 'danger',
  loading,
  typeToConfirm,
  typeToConfirmAlso,
  typeToConfirmIgnoreCase,
  children,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  message: string;
  confirmLabel?: string;
  /** Otro texto cuando la acción que se confirma ya se llama «Cancelar». */
  cancelLabel?: string;
  confirmVariant?: ButtonProps['variant'];
  loading?: boolean;
  /**
   * Texto que hay que escribir para habilitar el botón (el nombre del
   * proyecto, «eliminar»…). Para los borrados que no tienen vuelta atrás: un
   * clic de más en el diálogo no basta para perder datos.
   */
  typeToConfirm?: string;
  /**
   * Otros textos que también valen (el slug del proyecto o del servicio, que
   * la API acepta igual): escribir «tienda-cafe» para «Tienda Café» no debe
   * dejar el botón apagado sin explicación.
   */
  typeToConfirmAlso?: string[];
  /** Sin distinguir mayúsculas: para palabras fijas, que el móvil escribe con mayúscula inicial. */
  typeToConfirmIgnoreCase?: boolean;
  children?: React.ReactNode;
}) {
  const [typed, setTyped] = useState('');
  // Al abrir, al cerrar y al cambiar de objetivo, en blanco: lo escrito para otro borrado no cuenta.
  useEffect(() => {
    setTyped('');
  }, [open, typeToConfirm]);
  // NFC: un nombre pegado desde macOS (NFD) y el que teclea el móvil (NFC) se ven iguales.
  const norm = (text: string) => {
    const t = text.normalize('NFC').trim();
    return typeToConfirmIgnoreCase ? t.toLowerCase() : t;
  };
  const accepted = typeToConfirm ? [typeToConfirm, ...(typeToConfirmAlso ?? [])].map(norm).filter(Boolean) : [];
  const typedNorm = norm(typed);
  const matches = !typeToConfirm || accepted.includes(typedNorm);
  // En rojo solo cuando lo escrito ya no puede acabar coincidiendo, no desde la primera letra.
  const wrong = typedNorm !== '' && !matches && !accepted.some((a) => a.startsWith(typedNorm));
  const alternativas = (typeToConfirmAlso ?? []).filter((a) => a && a !== typeToConfirm);
  return (
    <Modal open={open} onClose={onClose} title={title}>
      <p className="text-sm text-sub">{message}</p>
      {children}
      {typeToConfirm && (
        <div className="mt-4">
          <Field
            label={
              <span className="min-w-0">
                Escribe <span className="select-all break-all font-mono text-txt">{typeToConfirm}</span> para confirmar
              </span>
            }
            hint={
              wrong
                ? `No coincide. ${typeToConfirmIgnoreCase ? '' : 'Distingue mayúsculas y tildes. '}${
                    alternativas.length > 0 ? `También se acepta «${alternativas.join('», «')}».` : ''
                  }`.trim()
                : undefined
            }
          >
            <input
              className="input"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && matches && !loading) {
                  e.preventDefault();
                  onConfirm();
                }
              }}
              autoFocus
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={wrong}
            />
          </Field>
        </div>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="ghost" onClick={onClose}>
          {cancelLabel}
        </Button>
        <Button variant={confirmVariant} onClick={onConfirm} loading={loading} disabled={!matches}>
          {confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}

// ---------- Tabs ----------
/** Identificadores de una pestaña y de su panel, para relacionarlos. */
export const idsPestana = (key: string) => ({ pestana: `pestana-${key}`, panel: `panel-${key}` });

/** Tabs 13px con subrayado de 2px animado (transición de left/width). */
export function Tabs({
  tabs,
  active,
  onChange,
  enPagina,
  conPanel,
  className,
}: {
  /** `pendiente`: la pestaña tiene cambios sin guardar, y se marca aunque esté abierta otra. */
  tabs: { key: string; label: string; pendiente?: boolean }[];
  active: string;
  onChange: (key: string) => void;
  /** Bajo el título de una página: la primera pestaña empieza en su misma vertical. */
  enPagina?: boolean;
  /** Cada pestaña abre un panel con `idsPestana`: el lector de pantalla los relaciona. */
  conPanel?: boolean;
  className?: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const mascara = useDesborde(listRef);
  const [bar, setBar] = useState<{ left: number; width: number } | null>(null);
  // Firma estable del conjunto de pestañas: la barra se recoloca si cambian. El punto de «sin guardar»
  // ensancha la suya y desplaza las siguientes.
  const tabKeys = tabs.map((t) => (t.pendiente ? `${t.key}*` : t.key)).join('|');

  useLayoutEffect(() => {
    const c = listRef.current;
    const el = c?.querySelector<HTMLButtonElement>(`[data-tab-key="${CSS.escape(active)}"]`);
    if (!c || !el) return;
    // La marca de la pestaña activa es el guion del logo: corto y bajo el
    // principio de la etiqueta, no una raya de lado a lado.
    const colocar = () => {
      const { paddingLeft, paddingRight } = getComputedStyle(el);
      const izquierda = parseFloat(paddingLeft);
      const left = el.offsetLeft + izquierda;
      const width = Math.min(18, el.offsetWidth - izquierda - parseFloat(paddingRight));
      setBar((b) => (b?.left === left && b.width === width ? b : { left, width }));
    };
    colocar();
    // Mantiene visible la pestaña activa cuando la fila desborda (drawer estrecho
    // con muchas pestañas), sin arrastrar el scroll de la página. Con 12 px a cada lado, fuera del borde desvanecido.
    const left = el.offsetLeft - 12;
    const right = el.offsetLeft + el.offsetWidth + 12;
    if (left < c.scrollLeft) c.scrollTo({ left: Math.max(0, left), behavior: 'smooth' });
    else if (right > c.scrollLeft + c.clientWidth) c.scrollTo({ left: right - c.clientWidth, behavior: 'smooth' });
    // En la primera visita la fuente llega después de pintar y mueve las pestañas: la marca va detrás.
    const cambios = new ResizeObserver(colocar);
    cambios.observe(el);
    return () => cambios.disconnect();
  }, [active, tabKeys]);

  // Flechas, Inicio y Fin mueven el foco; Intro o la barra espaciadora abren la pestaña. Abrirla al
  // pasar por ella llenaría el historial del navegador, porque muchas viven en la dirección.
  const moverFoco = (e: React.KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return; // Alt y flecha es «Atrás» en el navegador.
    const i = tabs.findIndex((t) => t.key === (e.target as HTMLElement).dataset.tabKey);
    const destino = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
    if (i < 0 || destino === undefined) return;
    e.preventDefault();
    const { key } = tabs[(destino + tabs.length) % tabs.length];
    listRef.current?.querySelector<HTMLButtonElement>(`[data-tab-key="${CSS.escape(key)}"]`)?.focus();
  };

  // Una sola parada del tabulador: la pestaña abierta.
  const conFoco = tabs.some((t) => t.key === active) ? active : tabs[0]?.key;

  return (
    <div
      ref={listRef}
      role="tablist"
      onKeyDown={moverFoco}
      style={mascara}
      className={cx('relative flex gap-0.5 overflow-x-auto border-b border-line [scrollbar-width:none]', !enPagina && 'px-2', className)}
    >
      {tabs.map((t, i) => (
        <button
          key={t.key}
          data-tab-key={t.key}
          id={conPanel ? idsPestana(t.key).pestana : undefined}
          role="tab"
          aria-selected={active === t.key}
          aria-controls={conPanel && active === t.key ? idsPestana(t.key).panel : undefined}
          tabIndex={conFoco === t.key ? 0 : -1}
          onClick={() => onChange(t.key)}
          className={cx(
            // La fila desplaza en horizontal y recorta lo que sobresale: el
            // anillo de foco va por dentro para que se vea entero.
            'shrink-0 whitespace-nowrap rounded-lg px-3.5 py-2.5 text-sm transition-colors duration-150 focus-visible:outline-offset-[-2px]',
            enPagina && i === 0 && 'pl-0',
            active === t.key ? 'font-semibold text-txt' : 'text-sub hover:text-txt',
          )}
        >
          {t.label}
          {t.pendiente && <span role="img" aria-label="(cambios sin guardar)" className="ml-1.5 inline-block h-1.5 w-1.5 rounded-full bg-warn align-middle" />}
        </button>
      ))}
      {bar && (
        // Se mueve y se estira con transform (un píxel de ancho escalado):
        // animar left y width recalculaba la maquetación en cada fotograma.
        <span
          aria-hidden
          className="absolute bottom-0 left-0 h-[0.1875rem] w-px origin-left bg-cursor transition-transform duration-200 ease-out"
          style={{ transform: `translateX(${bar.left}px) scaleX(${bar.width})` }}
        />
      )}
    </div>
  );
}

// ---------- Spinner ----------
export function Spinner({ label }: { label?: string }) {
  return (
    <div role="status" aria-live="polite" className="flex items-center justify-center gap-2 py-10 text-sub">
      <Loader2 size={18} className="animate-spin" aria-hidden />
      {/* Sin etiqueta visible, el lector de pantalla anunciaba un hueco mudo. */}
      {label ? <span className="text-sm">{label}</span> : <span className="sr-only">Cargando…</span>}
    </div>
  );
}

// ---------- CopyButton ----------
export function CopyButton({ value, className, title = 'Copiar' }: { value: string; className?: string; title?: string }) {
  // useFlash limpia su temporizador al desmontar: el setTimeout suelto de
  // antes tocaba estado de un componente ya desmontado al cambiar de página.
  const [copied, flash] = useFlash(1200);
  const toast = useToast();
  return (
    <button
      type="button"
      // Con el pulgar el icono de 13px se queda en 21px de objetivo: en táctil crece a 36.
      className={cx('press rounded-md p-1 text-subtle hover:bg-surface2 hover:text-txt max-sm:p-2.5', className)}
      title={title} aria-label={title}
      onClick={() => {
        // Sin HTTPS la API moderna no existe y se usa el método clásico; si
        // tampoco puede (permiso denegado), se dice, en vez de callar.
        void copyToClipboard(value).then((ok) => (ok ? flash() : toast('No se ha podido copiar al portapapeles', 'err')));
      }}
    >
      {copied ? <Check size={13} className="pop-in text-ok" /> : <Copy size={13} />}
    </button>
  );
}

// ---------- Toasts ----------
interface ToastAction {
  label: string;
  onClick: () => void;
}

interface Toast {
  id: number;
  message: string;
  kind: 'ok' | 'err' | 'info';
  action?: ToastAction;
  /** En despedida: el toast se desliza fuera y su hueco se pliega. */
  closing?: boolean;
}

type PushToast = (
  message: string,
  kind?: Toast['kind'],
  /** `persist`: no se cierra solo (avisos que hay que leer con calma, como lo que quedó sin borrar). */
  opts?: { action?: ToastAction; persist?: boolean },
) => void;

const ToastContext = createContext<PushToast>(() => {});

export function useToast() {
  return useContext(ToastContext);
}

const TOAST_ICON = {
  ok: <CheckCircle2 size={16} className="mt-px shrink-0 text-ok" aria-hidden />,
  err: <AlertCircle size={16} className="mt-px shrink-0 text-err" aria-hidden />,
  info: <Info size={16} className="mt-px shrink-0 text-info" aria-hidden />,
};

/**
 * Cuánto dura cada aviso. Un error se lee con más calma que un «guardado», y
 * con un botón dentro hace falta tiempo para leerlo y acertarle con el pulgar.
 */
const TOAST_MS = { ok: 4000, info: 5000, err: 7000 };
const TOAST_MS_ACCION = 8000;

/**
 * Avisos. En escritorio, abajo a la izquierda y hasta tres apilados: a la
 * derecha caían encima del panel del servicio y tapaban su botón «Guardar»,
 * justo el que hay que volver a pulsar tras un error. En móvil, arriba y uno
 * solo: abajo tapaban lo que se estaba editando y la barra de guardar, y tres
 * apilados llegaban a cubrir media pantalla.
 *
 * Sin título genérico («Operación completada», «Información»): el icono ya
 * dice el tipo y el mensaje es lo que hay que leer. El contenedor no recoge
 * toques: solo cada aviso, para no bloquear lo que queda alrededor.
 */
export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const idRef = useRef(0);

  const remove = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);

  // Despedida en dos tiempos: marca `closing` (animación de salida + pliegue del hueco) y retira después.
  const dismiss = useCallback(
    (id: number) => {
      setToasts((t) => t.map((x) => (x.id === id ? { ...x, closing: true } : x)));
      window.setTimeout(() => remove(id), 260);
    },
    [remove],
  );

  const push = useCallback<PushToast>((message, kind = 'info', opts) => {
    const id = ++idRef.current;
    // Pila de máximo 3: la más antigua sale. En móvil solo se ve la última (CSS).
    setToasts((t) => [...t.filter((x) => !x.closing).slice(-2), { id, message, kind, action: opts?.action }]);
    if (!opts?.persist) setTimeout(() => dismiss(id), opts?.action ? TOAST_MS_ACCION : TOAST_MS[kind]);
  }, [dismiss]);

  const visibles = toasts.filter((t) => !t.closing);
  const ultimo = visibles[visibles.length - 1]?.id;

  return (
    <ToastContext.Provider value={push}>
      {children}
      {createPortal(
        <div
          aria-live="polite"
          aria-atomic="false"
          className={cx(
            'toast-pila pointer-events-none fixed z-[60] flex flex-col',
            // Escritorio: esquina inferior izquierda, lejos del panel del servicio.
            'sm:bottom-[calc(1.25rem+env(safe-area-inset-bottom))] sm:left-5 sm:w-[22.5rem]',
            // Móvil: arriba, a todo el ancho con el mismo margen a cada lado.
            'max-sm:inset-x-3 max-sm:top-[calc(0.5rem+env(safe-area-inset-top))]',
          )}
        >
          {toasts.map((t) => (
            <div
              key={t.id}
              className={cx('toast-shell', t.closing && 'toast-shell-closing', t.id !== ultimo && !t.closing && 'max-sm:hidden')}
            >
              <div className="toast-clip">
                <div
                  role={t.kind === 'err' ? 'alert' : 'status'}
                  className={cx(
                    'lit lit-alto pointer-events-auto flex items-start gap-2.5 rounded-xl border bg-surface2 px-3.5 py-3 shadow-toast sm:mt-2',
                    t.kind === 'err' ? 'border-err/40' : 'border-line',
                    t.closing ? 'toast-out' : 'toast-in',
                  )}
                >
                  {TOAST_ICON[t.kind]}
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm leading-snug text-txt">{t.message}</p>
                    {t.action && (
                      <button
                        type="button"
                        className="tap mt-1.5 text-xs font-semibold text-acc-soft hover:underline max-sm:min-h-9"
                        onClick={() => {
                          t.action?.onClick();
                          dismiss(t.id);
                        }}
                      >
                        {t.action.label}
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => dismiss(t.id)}
                    className="press -m-1 rounded-md p-1 text-subtle hover:text-txt max-sm:-m-2 max-sm:p-2.5"
                    title="Cerrar"
                    aria-label="Cerrar aviso"
                  >
                    <X size={13} aria-hidden />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>,
        document.body,
      )}
    </ToastContext.Provider>
  );
}
