import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUpToLine,
  Check,
  CircleHelp,
  Clock,
  Copy,
  Download,
  Hash,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Search,
  SlidersHorizontal,
  Trash2,
  WrapText,
  X,
} from 'lucide-react';
import { copyToClipboard, cx } from '../utils';
import { ErrorState, Menu, MenuItem, Spinner, useToast } from './ui';
import { parseQuery } from './registros/consulta';
import { LineDetail, LogChunk } from './registros/FilaRegistro';
import { LevelFilter, NF, TimestampFormat, TS_CH, tsText } from './registros/lineas';
import { isNarrow, loadPrefs, PREFS_KEY, ViewPrefs } from './registros/preferencias';
import {
  applyCanvasOffset,
  BANNER_H,
  canvasOffset,
  computeLayout,
  computeRange,
  DEFAULT_LINE_H,
  EMPTY_LAYOUT,
  Heights,
  Layout,
  OVERSCAN_PX,
} from './registros/ventana';
import {
  advanceView,
  Chunk,
  chunkIndexOf,
  createViewState,
  diffLines,
  EMPTY_LINES,
  freezeLines,
  ViewModel,
  ViewState,
  VisibleRow,
} from './registros/vista';

/** Texto de la sonda que mide la anchura de un carácter de la monoespaciada. */
const PROBE = '0000000000000000000000000000000000000000';

/* ───────────────────────── Ayuda de búsqueda ─────────────────────────────── */

const SEARCH_EXAMPLES: { q: string; desc: string }[] = [
  { q: 'timeout redis', desc: 'Líneas con las dos palabras' },
  { q: '"connection refused"', desc: 'El texto exacto' },
  { q: 'error -healthcheck', desc: 'Sin las que contienen una palabra' },
  { q: 'timeout OR refused', desc: 'Cualquiera de las dos' },
  { q: '/5\\d\\d/', desc: 'Expresión regular (aquí, códigos 5xx)' },
  { q: 'level:error', desc: 'Solo errores (también level:warn)' },
];

function ToolButton({
  title,
  onClick,
  active,
  disabled,
  className,
  children,
}: {
  title: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      aria-pressed={active}
      onClick={onClick}
      disabled={disabled}
      className={cx(
        // 36px con el pulgar, 32px con ratón.
        'press flex h-9 w-9 shrink-0 items-center justify-center rounded-lg leading-none transition-colors disabled:opacity-40 sm:h-8 sm:w-8',
        active ? 'bg-acc/[.16] text-acc-soft' : 'text-subtle hover:bg-surface2 hover:text-txt',
        className,
      )}
    >
      {children}
    </button>
  );
}

/* ───────────────────────── Visor ─────────────────────────────────────────── */

/**
 * Consola de logs: búsqueda con sintaxis, filtro por nivel, fecha y hora en
 * cada línea, detalle de una línea al tocarla y seguimiento en vivo que se
 * pausa al subir a leer.
 *
 * Solo pinta los bloques de filas que caen cerca del hueco visible; el resto
 * es relleno de su alto (medido si ya se pintó, estimado si no). Con catorce
 * mil filas en el DOM el navegador del móvil no daba abasto; con unas
 * trescientas, el gesto de scroll va a la velocidad del dedo.
 *
 * Va en `memo`: la pestaña que lo aloja se re-renderiza con cada sondeo de
 * despliegues aunque no haya líneas nuevas.
 */
function LogViewerImpl({
  lines,
  className,
  toolbar = true,
  live = false,
  replicas = 1,
  downloadName,
  statusNote,
  title,
  onLoadOlder,
  canLoadOlder = false,
  loadingOlder = false,
  startReached = false,
  onDownload,
  onFollowChange,
  state = 'ready',
  onRetry,
  emptyMessage,
}: {
  lines: readonly string[];
  className?: string;
  toolbar?: boolean;
  /**
   * La fuente sigue escribiendo (stream abierto). Solo entonces se habla de
   * «En vivo» y se ofrece pausar: antes un log archivado decía «En vivo» solo
   * por estar al final.
   */
  live?: boolean;
  replicas?: number;
  downloadName?: string;
  statusNote?: string | null;
  title?: string;
  onLoadOlder?: () => void;
  canLoadOlder?: boolean;
  loadingOlder?: boolean;
  /** Ya no queda historial por delante: se dice, en vez de dejar de ofrecer el botón sin más. */
  startReached?: boolean;
  onDownload?: () => void;
  onFollowChange?: (follow: boolean) => void;
  /**
   * Qué le pasa a la fuente de los logs: cargando, con error o lista. Una
   * consola vacía no dice lo mismo en cada caso.
   */
  state?: 'loading' | 'error' | 'ready';
  onRetry?: () => void;
  /** Por qué no hay nada, cuando quien llama lo sabe («este despliegue no guardó salida…»). */
  emptyMessage?: string;
}) {
  const toast = useToast();
  const ref = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const probeRef = useRef<HTMLSpanElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const scrollRaf = useRef(0);
  const olderRequestedRef = useRef(false);
  const lastTopRef = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);

  const [follow, setFollow] = useState(true);
  const [filter, setFilter] = useState('');
  const [level, setLevel] = useState<LevelFilter>('all');
  const [prefs, setPrefs] = useState<ViewPrefs>(loadPrefs);
  const [narrow] = useState(isNarrow);
  const { wrap, gutter, showTs, tsFormat } = prefs;
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  /*
   * Alto disponible para los menús: la consola recorta lo que se sale de ella
   * y, incrustada en un despliegue, mide poco. El menú se ajusta a lo que
   * queda debajo del botón y, si no cabe, se desplaza dentro.
   */
  const shellRef = useRef<HTMLElement>(null);
  const [menuMaxH, setMenuMaxH] = useState<number | undefined>(undefined);
  const fitMenu = (anchor: HTMLElement) => {
    const shell = shellRef.current;
    if (shell) setMenuMaxH(Math.max(150, shell.getBoundingClientRect().bottom - anchor.getBoundingClientRect().bottom - 14));
  };
  const [copied, setCopied] = useState(false);
  // Se limpia al desmontar: el temporizador tocaba estado de un visor ya cerrado.
  const copiedTimer = useRef<number>();
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const [maximized, setMaximized] = useState(false);
  /** Líneas que había al pulsar «Limpiar la vista»: se ocultan las que sigan en el buffer. */
  const [cleared, setCleared] = useState<readonly string[] | null>(null);
  /** Línea abierta en el detalle (con la generación del modelo en que se eligió). */
  const [picked, setPicked] = useState<{ gen: number; id: number } | null>(null);
  /** Línea a la que saltar al quitar los filtros («Ver en contexto»). */
  const [jumpId, setJumpId] = useState<number | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      /* almacenamiento bloqueado: la vista vale para esta sesión */
    }
  }, [prefs]);
  const setPref = <K extends keyof ViewPrefs>(key: K, value: ViewPrefs[K]) => setPrefs((p) => ({ ...p, [key]: value }));

  // Tiempo relativo: sin un reloj, «hace 5 s» se quedaba congelado mientras
  // no llegaran líneas nuevas.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (tsFormat !== 'relative') return;
    const t = window.setInterval(() => setTick((n) => n + 1), 15_000);
    return () => window.clearInterval(t);
  }, [tsFormat]);

  /*
   * La búsqueda se aplica en diferido: la tecla pulsada aparece en el campo al
   * instante y el filtrado de miles de filas va detrás, sin retener el
   * teclado del móvil.
   */
  const deferredFilter = useDeferredValue(filter);
  const q = deferredFilter.trim();
  const query = useMemo(() => parseQuery(q), [q]);

  /*
   * «Limpiar la vista» oculta las líneas que había entonces, buscándolas por
   * contenido. Antes guardaba un índice, y con el buffer lleno (recorta por
   * delante y no crece) ese índice apuntaba siempre al final: la consola se
   * quedaba vacía para siempre. Si ya no queda ninguna, o la fuente es otra,
   * se ve todo.
   */
  const effectiveLines = useMemo(() => {
    if (!cleared) return lines;
    const d = diffLines(cleared, lines);
    if (d.kept === 0) return lines;
    return lines.slice(Math.max(0, d.front) + d.kept);
  }, [lines, cleared]);
  const hiddenCount = lines.length - effectiveLines.length;

  /*
   * El seguimiento vive también en una ref, actualizada en el mismo instante
   * del scroll (no al siguiente render): así ningún salto programado al fondo
   * pisa un gesto del dedo que acaba de empezar, y el tramo de bloques que se
   * pinta se decide con el dato de este mismo frame.
   */
  const followRef = useRef(true);
  /** Pausa pedida con el botón: volver al fondo con el dedo no la quita. */
  const pinnedRef = useRef(false);
  /** Se seguía el final al abrir el detalle: al cerrarlo se reanuda. */
  const resumeOnCloseRef = useRef(false);

  /* ── Vista congelada mientras se lee (ver `freezeLines`) ── */
  const frozenRef = useRef<readonly string[] | null>(null);
  const shownRef = useRef<readonly string[]>(EMPTY_LINES);
  let shown: readonly string[];
  if (follow) {
    frozenRef.current = null;
    shown = effectiveLines;
  } else {
    shown = freezeLines(frozenRef.current ?? shownRef.current, effectiveLines);
    frozenRef.current = shown;
  }
  shownRef.current = shown;
  const pendingNew = follow ? 0 : Math.max(0, effectiveLines.length - shown.length);

  const viewRef = useRef<ViewState | null>(null);
  if (!viewRef.current) viewRef.current = createViewState();
  const view = viewRef.current;
  const model = useMemo(() => advanceView(view, shown, { q, level }), [view, shown, q, level]);
  const { rows, counts, visible, chunks, origin } = model;

  /*
   * Recorte por delante mientras se lee (buffer lleno): se apunta, ANTES de
   * pintar, qué línea está arriba del todo y a qué altura, para dejarla
   * exactamente ahí después. La estimación por alto medio de línea derivaba
   * unos píxeles en cada tanda y, con la aplicación escribiendo sin parar, lo
   * que se estaba leyendo se iba moviendo solo.
   */
  const anchorRef = useRef<{ id: number; top: number } | null>(null);
  const anchoredModelRef = useRef<ViewModel | null>(null);
  if (anchoredModelRef.current !== model) {
    anchoredModelRef.current = model;
    anchorRef.current = null;
    const body = ref.current;
    const canvas = canvasRef.current;
    if (!followRef.current && model.delta && model.delta.front < 0 && body && canvas) {
      const top = body.getBoundingClientRect().top;
      for (const node of canvas.querySelectorAll<HTMLElement>('[data-id]')) {
        const r = node.getBoundingClientRect();
        if (r.bottom > top + 1) {
          anchorRef.current = { id: Number(node.dataset.id), top: r.top - top };
          break;
        }
      }
    }
  }

  const selected = useMemo(() => {
    if (!picked || picked.gen !== model.gen) return null;
    const i = picked.id - model.firstId;
    return i >= 0 && i < model.rows.length ? { id: picked.id, n: picked.id - model.origin, row: model.rows[i] } : null;
  }, [picked, model]);
  const selectedId = selected?.id ?? null;
  const sheetOpenRef = useRef(false);
  sheetOpenRef.current = selected !== null;

  /*
   * En iOS, escribir `scrollTop` mientras hay un dedo en la pantalla —o durante
   * la inercia justo después— cancela el gesto. Mientras dura el gesto no se
   * escribe el scroll; cuando se asienta, si toca seguir, se va al fondo.
   */
  const gestureRef = useRef(false);
  /** Hasta cuándo un desplazamiento sin dedo (resto de inercia) no quita el seguimiento recién pedido. */
  const holdUntilRef = useRef(0);
  const settleTimerRef = useRef(0);
  const pendingBottomRef = useRef(false);

  /* ── Ventana de pintado ── */
  /** Alto real de cada bloque pintado alguna vez, por clave. */
  const heightsRef = useRef<Heights>(new Map());
  /** Bloques del último render, para saber con qué filas se mide cada clave. */
  const chunksRef = useRef<Chunk[]>([]);
  /** Líneas visuales estimadas por bloque (para su ancho de columna). */
  const linesCacheRef = useRef(new Map<number, { rows: VisibleRow[]; n: number }>());
  /** Caracteres por línea de texto con ajuste de línea; 0 = sin ajuste o sin medir. */
  const colsRef = useRef(0);
  const scrollTopRef = useRef(0);
  const viewportRef = useRef(0);
  const layoutRef = useRef<Layout>(EMPTY_LAYOUT);
  const prevLayoutRef = useRef<Layout>(EMPTY_LAYOUT);
  const [layoutTick, setLayoutTick] = useState(0);
  const relayout = useCallback(() => setLayoutTick((n) => n + 1), []);
  /** Alto de línea calibrado mientras se seguía el final; fijo mientras se lee. */
  const lineHRef = useRef(DEFAULT_LINE_H);
  /**
   * Las medidas se han tirado (ajuste de línea, pantalla completa, otra
   * anchura): se recalibra aunque se esté leyendo, hasta medir algún bloque.
   */
  const recalibrateRef = useRef(true);
  /**
   * Píxeles que se le quitan (o añaden) al relleno superior mientras dura un
   * gesto, en vez de mover el scroll: ver `keepPlace`.
   */
  const padAdjRef = useRef(0);
  /**
   * Fija la corrección y la aplica a la vez en todos los sitios que dependen
   * de ella: la referencia, el techo del lienzo del último layout (lo usan el
   * observador y el scroll antes del siguiente render) y el DOM.
   */
  const setPadAdj = useCallback((adj: number) => {
    padAdjRef.current = adj;
    const lay = layoutRef.current;
    lay.canvasTop = lay.bannerTop + adj;
    applyCanvasOffset(canvasRef.current, (lay.offsets[lay.start] ?? 0) + adj);
  }, []);

  /*
   * Líneas visuales de un bloque. Con la monoespaciada y `break-all` el ajuste
   * de línea es exacto por número de caracteres, así que la estimación de un
   * bloque sin pintar casi nunca falla y el scroll no da saltos al medirlo.
   */
  const estLines = (c: Chunk): number => {
    const cols = colsRef.current;
    if (!wrap || cols <= 0) return c.rows.length;
    const cache = linesCacheRef.current;
    const hit = cache.get(c.key);
    if (hit && hit.rows === c.rows) return hit.n;
    let n = 0;
    for (const v of c.rows) {
      const len = v.row.cleanText.length;
      n += len <= cols ? 1 : Math.ceil(len / cols);
    }
    if (cache.size > chunks.length + 256) {
      for (const k of cache.keys()) if (!layoutRef.current.index.has(k)) cache.delete(k);
    }
    cache.set(c.key, { rows: c.rows, n });
    return n;
  };

  const hasBanner = canLoadOlder || (startReached && visible.length > 0);
  chunksRef.current = chunks;
  const calibrate = followRef.current || recalibrateRef.current;
  const layout = computeLayout(chunks, heightsRef.current, estLines, calibrate ? null : lineHRef.current, maximized ? 23 : DEFAULT_LINE_H);
  lineHRef.current = layout.lineH;
  if (calibrate && layout.measuredCount > 0) recalibrateRef.current = false;
  // Con la corrección del gesto el contenido se desplaza como lo haría con
  // una franja de arriba más alta o más baja: cuenta en el techo del lienzo.
  layout.bannerTop = hasBanner ? BANNER_H : 0;
  layout.canvasTop = layout.bannerTop + padAdjRef.current;
  // Con un gesto en curso el fondo aún no se puede escribir: se pinta lo que hay
  // a la vista, no el final, o la consola se quedaría en blanco.
  const [start, end] = computeRange(
    layout.offsets,
    followRef.current && !gestureRef.current,
    scrollTopRef.current - layout.canvasTop,
    viewportRef.current || 600,
  );
  layout.start = start;
  layout.end = end;
  const canvasShift = canvasOffset(layout.offsets[start] + padAdjRef.current);
  /*
   * El layout se publica al confirmarse el render, no al calcularlo. React
   * puede llamar al componente y descartar el resultado (un `setFollow` con
   * el mismo valor, por ejemplo): antes la ref se quedaba con un tramo que no
   * llegó a pintarse, el scroll creía pintado el bloque de arriba y no lo
   * pedía nunca, y al subir se veía un hueco en blanco. Este efecto va antes
   * que los demás, que leen la ref.
   */
  useLayoutEffect(() => {
    prevLayoutRef.current = layoutRef.current;
    layoutRef.current = layout;
  });

  /*
   * Medición de bloques con un único ResizeObserver. Un bloque entero por
   * encima del hueco que cambia de alto movería lo que se está leyendo: se
   * compensa con `keepPlace` (en el scroll o, con el dedo en la pantalla, en
   * el relleno superior).
   */
  const roRef = useRef<ResizeObserver | null>(null);
  const elKeyRef = useRef(new WeakMap<Element, number>());
  const keyElRef = useRef(new Map<number, Element>());
  const onResizeRef = useRef<(entries: ResizeObserverEntry[]) => void>(() => {});
  onResizeRef.current = (entries) => {
    const heights = heightsRef.current;
    const lay = layoutRef.current;
    let shift = 0;
    let dirty = false;
    for (const e of entries) {
      const key = elKeyRef.current.get(e.target);
      if (key === undefined) continue;
      const h = e.borderBoxSize && e.borderBoxSize.length ? e.borderBoxSize[0].blockSize : e.contentRect.height;
      if (h <= 0) continue;
      const idx = lay.index.get(key);
      const rows = idx !== undefined ? chunksRef.current[idx]?.rows : undefined;
      if (idx === undefined || !rows) continue;
      const old = heights.get(key);
      if (old && old.rows === rows && Math.abs(old.h - h) < 0.5) continue;
      heights.set(key, { rows, h });
      const used = lay.offsets[idx + 1] - lay.offsets[idx];
      if (Math.abs(h - used) < 0.5) continue;
      /*
       * Siguiendo el final no hay nada que compensar (manda el fondo), pero sí
       * hay que calibrar el alto de línea con las primeras medidas. Antes no
       * se recalculaba nada hasta el primer gesto: el log seguía estimado con
       * el alto por defecto y, al empezar a subir, se recalibraba de golpe.
       * Con miles de líneas el contenido encogía miles de píxeles bajo el dedo
       * y la vista volvía casi al final: el scroll parecía bloqueado.
       */
      if (followRef.current) {
        if (recalibrateRef.current || lay.measuredCount < 4) dirty = true;
        continue;
      }
      if (lay.offsets[idx + 1] + lay.canvasTop <= scrollTopRef.current + 1) shift += h - used;
      dirty = true;
    }
    if (shift) keepPlace(shift);
    if (dirty) relayout();
  };
  const onMeasure = useCallback((key: number, el: HTMLDivElement | null) => {
    if (typeof ResizeObserver === 'undefined') return;
    if (!roRef.current) roRef.current = new ResizeObserver((entries) => onResizeRef.current(entries));
    const ro = roRef.current;
    const prevEl = keyElRef.current.get(key);
    if (el) {
      if (prevEl && prevEl !== el) {
        ro.unobserve(prevEl);
        elKeyRef.current.delete(prevEl);
      }
      keyElRef.current.set(key, el);
      elKeyRef.current.set(el, key);
      ro.observe(el);
    } else if (prevEl) {
      ro.unobserve(prevEl);
      elKeyRef.current.delete(prevEl);
      keyElRef.current.delete(key);
    }
  }, []);
  useEffect(() => () => roRef.current?.disconnect(), []);

  // El ajuste de línea y el tamaño de letra cambian el alto de todo: se vuelve a medir.
  useLayoutEffect(() => {
    heightsRef.current.clear();
    linesCacheRef.current.clear();
    // Con todo por medir, la corrección del gesto ya no se refiere a nada.
    recalibrateRef.current = true;
    // Y `measureCols` vuelve a medir los bloques pintados aunque la anchura
    // no cambie: si no, se quedaban sin medida hasta que algo los moviera.
    colsRef.current = -1;
    if (padAdjRef.current) {
      setPadAdj(0);
      relayout();
    }
  }, [wrap, maximized, relayout, setPadAdj]);

  /*
   * Caracteres por línea (anchura de la columna de texto / anchura de un
   * carácter). Se mide solo cuando puede cambiar —anchura del hueco, ajuste,
   * numeración, hora, pantalla completa—, no en cada render: era una
   * maquetación forzada por ráfaga. Si cambia, las medidas anteriores ya no
   * valen y los bloques pintados se vuelven a medir aquí mismo.
   */
  const measureCols = useCallback(() => {
    const canvas = canvasRef.current;
    const probe = probeRef.current;
    let cols = 0;
    if (wrap && canvas && probe) {
      const span = canvas.querySelector<HTMLElement>('.log-text');
      const charW = probe.getBoundingClientRect().width / PROBE.length;
      if (span && charW > 0) {
        const cs = window.getComputedStyle(span);
        const inner = span.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        cols = Math.max(1, Math.floor(inner / charW));
      }
    }
    if (cols === colsRef.current) return;
    colsRef.current = cols;
    linesCacheRef.current.clear();
    // Todo se vuelve a estimar: la corrección del gesto ya no se refiere a nada.
    if (padAdjRef.current) setPadAdj(0);
    recalibrateRef.current = true;
    const heights = heightsRef.current;
    heights.clear();
    const rowsByKey = new Map(chunksRef.current.map((c) => [c.key, c.rows]));
    for (const [key, node] of keyElRef.current) {
      const h = node.getBoundingClientRect().height;
      const rows = rowsByKey.get(key);
      if (h > 0 && rows) heights.set(key, { rows, h });
    }
    relayout();
  }, [wrap, relayout, setPadAdj]);

  const hasRows = visible.length > 0;
  useLayoutEffect(() => {
    measureCols();
  }, [measureCols, gutter, showTs, tsFormat, maximized, hasRows]);

  /*
   * Posición escrita por el propio visor. El evento de scroll que provoca
   * llega DESPUÉS, y para entonces el alto total puede haber cambiado: visto
   * desde ese evento el fondo ya no era el fondo y el seguimiento se apagaba
   * solo. Un evento que trae exactamente la posición escrita no es un gesto.
   */
  const programmaticTopRef = useRef(-1);
  const writeScrollTop = useCallback((el: HTMLDivElement, value: number) => {
    el.scrollTop = value;
    // Se lee de vuelta: el navegador recorta al máximo posible.
    programmaticTopRef.current = el.scrollTop;
    scrollTopRef.current = programmaticTopRef.current;
  }, []);

  /*
   * El contenido de encima de lo que se lee ha crecido `delta` píxeles (un
   * bloque recién pintado mide distinto de lo estimado, historial cargado…) y
   * lo de debajo se ha desplazado: se devuelve a su sitio. Sin dedo en la
   * pantalla, moviendo el scroll. Con el dedo —o con la inercia de después—
   * no: en iOS escribir el scroll corta el gesto, y antes simplemente no se
   * compensaba y el texto saltaba bajo el dedo, que se notaba como un scroll
   * bloqueado. Se quita del relleno superior, que no toca el scroll, y se
   * pasa al scroll cuando el gesto se asienta.
   */
  const keepPlace = useCallback(
    (delta: number) => {
      const el = ref.current;
      if (!el || Math.abs(delta) < 0.5) return;
      // Programática: compensar no es un gesto y no decide si se sigue el final.
      if (!gestureRef.current) writeScrollTop(el, el.scrollTop + delta);
      else setPadAdj(padAdjRef.current - delta);
    },
    [writeScrollTop, setPadAdj],
  );

  /** Pasa la corrección del relleno al scroll, ya sin gesto. */
  const foldPadAdj = useCallback(() => {
    const adj = padAdjRef.current;
    if (!adj) return;
    const el = ref.current;
    // El scroll se lee ANTES de cambiar el relleno: después el navegador
    // podría haberlo recortado al nuevo máximo y se restaría dos veces.
    const top = el ? el.scrollTop : 0;
    setPadAdj(0);
    // Siguiendo el final no hay nada que conservar: manda el fondo.
    if (el && !followRef.current) writeScrollTop(el, top - adj);
    relayout();
  }, [writeScrollTop, relayout, setPadAdj]);

  const scrollToBottom = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    if (gestureRef.current) {
      pendingBottomRef.current = true;
      return;
    }
    writeScrollTop(el, el.scrollHeight);
    // Un segundo intento tras el layout: las filas nuevas pueden medir
    // distinto una vez pintadas (ajuste de línea). Solo si nadie se ha movido.
    requestAnimationFrame(() => {
      if (followRef.current && !gestureRef.current && ref.current) writeScrollTop(ref.current, ref.current.scrollHeight);
    });
  }, [writeScrollTop]);

  const triggerLoadOlder = () => {
    if (!onLoadOlder || loadingOlder || !canLoadOlder || olderRequestedRef.current) return;
    olderRequestedRef.current = true;
    onLoadOlder();
  };
  const triggerLoadOlderRef = useRef(triggerLoadOlder);
  triggerLoadOlderRef.current = triggerLoadOlder;

  /*
   * Historial al llegar arriba, pero solo con el gesto asentado: si se pedía
   * en plena inercia, el desplazamiento que recoloca la lectura sobre las
   * líneas nuevas caía con el dedo aún en juego y iOS lo ignoraba.
   */
  const maybeLoadOlder = useCallback((node: HTMLDivElement) => {
    if (gestureRef.current) return;
    if (node.scrollTop < 120 && node.scrollHeight - node.clientHeight > 200) triggerLoadOlderRef.current();
  }, []);

  const beginGesture = useCallback(() => {
    gestureRef.current = true;
    if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
  }, []);
  // El gesto se da por acabado cuando dejan de llegar eventos de scroll un
  // rato después de levantar el dedo (la inercia sigue emitiéndolos).
  const settleSoon = useCallback(() => {
    if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = 0;
      gestureRef.current = false;
      foldPadAdj();
      if (followRef.current && pendingBottomRef.current) {
        pendingBottomRef.current = false;
        scrollToBottom();
      } else if (ref.current) {
        maybeLoadOlder(ref.current);
      }
    }, 180);
  }, [scrollToBottom, maybeLoadOlder, foldPadAdj]);
  useEffect(
    () => () => {
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
    },
    [],
  );

  /*
   * El final del toque se escucha en el propio elemento tocado. Si la ventana de
   * pintado lo quita mientras el dedo sigue puesto, el aviso ya no sube hasta
   * el visor y el gesto se quedaba abierto: nada volvía a mover el scroll.
   */
  const onTouchStart = (e: React.TouchEvent) => {
    holdUntilRef.current = 0;
    beginGesture();
    const target = e.target;
    const end = () => {
      target.removeEventListener('touchend', end);
      target.removeEventListener('touchcancel', end);
      settleSoon();
    };
    target.addEventListener('touchend', end);
    target.addEventListener('touchcancel', end);
  };

  /*
   * Pulsar un botón manda sobre el gesto anterior (inercia, o un final de toque
   * que no llegó): se da por acabado para poder mover el scroll en el acto.
   */
  const endGesture = useCallback(() => {
    if (settleTimerRef.current) clearTimeout(settleTimerRef.current);
    settleTimerRef.current = 0;
    gestureRef.current = false;
    pendingBottomRef.current = false;
    foldPadAdj();
    // La inercia sigue moviendo la consola aunque se escriba el scroll: quitar
    // el desplazamiento durante un fotograma la detiene. Con `important`, que
    // la hoja de estilos también lo usa.
    const el = ref.current;
    if (!el) return;
    el.style.setProperty('overflow-y', 'hidden', 'important');
    requestAnimationFrame(() => requestAnimationFrame(() => el.style.removeProperty('overflow-y')));
  }, [foldPadAdj]);

  /*
   * `overscroll-behavior: contain` solo cuando hay algo que desplazar (ver
   * .log-body en index.css): un visor corto con ese contain se tragaba el
   * gesto en iOS y la página de detrás no se movía.
   */
  const syncScrollable = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const scrollable = String(el.scrollHeight > el.clientHeight + 1);
    if (el.dataset.scrollable !== scrollable) el.dataset.scrollable = scrollable;
  }, []);

  /*
   * Anclaje del scroll cuando el buffer cambia por delante y no se está
   * siguiendo el final: con historial cargado, la lectura se queda sobre las
   * mismas líneas (se baja lo que miden los bloques nuevos); con un recorte,
   * se sube lo que ha desaparecido por encima.
   */
  useLayoutEffect(() => {
    const el = ref.current;
    const d = model.delta;
    if (!el || !d || followRef.current || model.prevFirstChunkKey === null) return;
    const lay = layoutRef.current;
    if (d.front > 0) {
      const idx = lay.index.get(model.prevFirstChunkKey);
      // Con gesto en curso, la corrección va al lienzo (con margen negativo si
      // no hay relleno que quitar) y pasa al scroll al asentarse.
      if (idx !== undefined && idx > 0) {
        keepPlace(lay.offsets[idx]);
        relayout();
      }
    } else if (d.front < 0 && model.chunks.length) {
      const a = anchorRef.current;
      const node = a ? canvasRef.current?.querySelector<HTMLElement>(`[data-id="${a.id}"]`) : null;
      if (a && node) {
        const delta = node.getBoundingClientRect().top - el.getBoundingClientRect().top - a.top;
        keepPlace(delta);
        /*
         * El primer bloque, recortado, ya mide lo que mide en pantalla: se
         * anota para que el observador no lo compense una segunda vez.
         */
        const first = model.chunks[0];
        const firstEl = keyElRef.current.get(first.key);
        if (firstEl) heightsRef.current.set(first.key, { rows: first.rows, h: firstEl.getBoundingClientRect().height });
        relayout();
      } else {
        const prevLay = prevLayoutRef.current;
        const j = prevLay.index.get(model.chunks[0].key);
        const removed = (j !== undefined ? prevLay.offsets[j] : 0) + model.partialCut * lay.lineH;
        if (removed > 0) {
          keepPlace(-removed);
          relayout();
        }
      }
    }
  }, [model, relayout, keepPlace]);

  /*
   * Siguiendo el final, el fondo se garantiza cuando cambia lo pintado: líneas
   * nuevas, una estimación de alto sustituida por su medida o el paso a
   * seguir, que cambia el tramo de bloques. Sin `follow`, el seguimiento podía
   * activarse con la vista a media altura y quedarse ahí.
   */
  useLayoutEffect(() => {
    syncScrollable();
    if (followRef.current) scrollToBottom();
  }, [model, layoutTick, maximized, follow, syncScrollable, scrollToBottom]);

  // Si el hueco cambia de tamaño (acordeón, teclado del móvil, giro) y se
  // estaba siguiendo, el fondo sigue siendo el fondo; si no, se recalcula qué
  // se pinta. Un cambio de anchura cambia además los caracteres por línea.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let lastW = el.clientWidth;
    viewportRef.current = el.clientHeight;
    const ro = new ResizeObserver(() => {
      viewportRef.current = el.clientHeight;
      if (el.clientWidth !== lastW) {
        lastW = el.clientWidth;
        measureCols();
      }
      syncScrollable();
      if (followRef.current) scrollToBottom();
      else relayout();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [maximized, scrollToBottom, syncScrollable, relayout, measureCols]);

  const startFollowing = useCallback(() => {
    endGesture();
    holdUntilRef.current = performance.now() + 1200;
    pinnedRef.current = false;
    resumeOnCloseRef.current = false;
    followRef.current = true;
    setFollow(true);
    scrollToBottom();
    // Con «seguir» ya activo no cambia el estado: se repinta el final igualmente.
    relayout();
  }, [endGesture, scrollToBottom, relayout]);

  const pause = useCallback(() => {
    holdUntilRef.current = 0;
    pinnedRef.current = true;
    followRef.current = false;
    setFollow(false);
  }, []);

  /*
   * Al cambiar la búsqueda o el nivel se vuelve al final, salvo que el
   * cambio venga de «Ver en contexto», que quita los filtros para saltar a
   * una línea concreta. La marca la consume este mismo efecto cuando ve los
   * filtros ya quitados (la búsqueda llega en diferido, en otro render): si
   * la quitara el salto, este efecto corría después en el mismo commit y
   * mandaba la vista al final.
   */
  const jumpPendingRef = useRef(false);
  useEffect(() => {
    if (jumpPendingRef.current) {
      if (q === '' && level === 'all') jumpPendingRef.current = false;
      return;
    }
    startFollowing();
  }, [level, q, startFollowing]);

  // Otra fuente (otro despliegue, otra pestaña, la vista limpiada): se empieza
  // por lo último, aunque en la anterior se estuviera leyendo más arriba.
  const genRef = useRef(model.gen);
  useEffect(() => {
    if (genRef.current === model.gen) return;
    genRef.current = model.gen;
    if (!jumpPendingRef.current) startFollowing();
  }, [model.gen, startFollowing]);

  useEffect(() => {
    onFollowChange?.(follow);
  }, [follow, onFollowChange]);

  useEffect(() => {
    if (!loadingOlder) olderRequestedRef.current = false;
  }, [loadingOlder]);

  // Al entrar o salir de pantalla completa el nodo se vuelve a montar en otro
  // sitio y pierde su scroll: se recupera donde estaba (o al fondo, si seguía).
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (followRef.current) scrollToBottom();
    else writeScrollTop(el, lastTopRef.current);
  }, [maximized, scrollToBottom, writeScrollTop]);

  const closeDetail = useCallback(() => {
    setPicked(null);
    if (resumeOnCloseRef.current) startFollowing();
  }, [startFollowing]);
  const closeDetailRef = useRef(closeDetail);
  closeDetailRef.current = closeDetail;

  useEffect(() => {
    if (!maximized) return;
    const root = document.getElementById('root');
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    root?.setAttribute('inert', '');
    root?.setAttribute('aria-hidden', 'true');
    overlayRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      // Primero se cierra el detalle de la línea; con otro Esc, la pantalla completa.
      if (sheetOpenRef.current) closeDetailRef.current();
      else setMaximized(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.body.style.overflow = prevOverflow;
      root?.removeAttribute('inert');
      root?.removeAttribute('aria-hidden');
      window.removeEventListener('keydown', onKey, true);
      previouslyFocused?.focus?.();
    };
  }, [maximized]);

  /*
   * La línea elegida queda a la vista por encima del detalle, que ocupa la
   * parte de abajo de la consola.
   */
  useLayoutEffect(() => {
    if (selectedId === null) return;
    const el = ref.current;
    const node = canvasRef.current?.querySelector<HTMLElement>(`[data-id="${selectedId}"]`);
    const sheet = el?.parentElement?.querySelector<HTMLElement>('.log-sheet');
    if (!el || !node || !sheet) return;
    const overlap = node.getBoundingClientRect().bottom - sheet.getBoundingClientRect().top + 8;
    if (overlap > 0) writeScrollTop(el, el.scrollTop + overlap);
    // Solo al abrir: después manda quien lee.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  /*
   * «Ver en contexto», en dos tiempos: primero se lleva el tramo pintado al
   * bloque que contiene la línea (sin filtros, puede estar a miles de filas)
   * y, ya pintada, se coloca a un tercio del alto.
   */
  const jumpTriesRef = useRef(0);
  useLayoutEffect(() => {
    if (jumpId === null || q !== '' || level !== 'all') return;
    const el = ref.current;
    const finish = () => {
      jumpTriesRef.current = 0;
      setJumpId(null);
    };
    if (!el) return finish();
    // Un cuarto por debajo del techo: la mitad de abajo la ocupa el detalle.
    const place = () => {
      const node = canvasRef.current?.querySelector<HTMLElement>(`[data-id="${jumpId}"]`);
      if (!node) return false;
      const delta = node.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientHeight / 4;
      if (Math.abs(delta) > 2) writeScrollTop(el, Math.max(0, el.scrollTop + delta));
      return true;
    };
    if (place()) {
      // Los bloques recién pintados se miden y ajustan su alto en el frame
      // siguiente: una segunda colocación deja la línea donde se quería.
      requestAnimationFrame(() => {
        place();
        relayout();
      });
      return finish();
    }
    const idx = chunkIndexOf(model.chunks, jumpId);
    if (idx < 0 || ++jumpTriesRef.current > 3) return finish();
    writeScrollTop(el, layoutRef.current.offsets[idx] + layoutRef.current.canvasTop);
    relayout();
  }, [jumpId, model, q, level, layoutTick, relayout, writeScrollTop]);

  const showInContext = (id: number) => {
    endGesture();
    jumpPendingRef.current = true;
    jumpTriesRef.current = 0;
    resumeOnCloseRef.current = false;
    pause();
    setFilter('');
    setLevel('all');
    setJumpId(id);
  };

  const releaseHold = () => {
    holdUntilRef.current = 0;
  };

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    // La ref se decide YA, en el propio evento; el estado (que repinta) se
    // agrupa por frame.
    const top = el.scrollTop;
    lastTopRef.current = top;
    scrollTopRef.current = top;
    const programmatic = programmaticTopRef.current >= 0 && Math.abs(top - programmaticTopRef.current) < 1;
    programmaticTopRef.current = -1;
    if (!programmatic && followRef.current && performance.now() < holdUntilRef.current) {
      writeScrollTop(el, el.scrollHeight);
      return;
    }
    // Volver al fondo con el dedo reanuda, salvo una pausa pedida con el botón.
    if (!programmatic) followRef.current = el.scrollHeight - top - el.clientHeight < 45 && !pinnedRef.current;
    // Scroll con el dedo levantado = inercia: el gesto sigue vivo hasta que pare.
    if (gestureRef.current) settleSoon();
    if (scrollRaf.current) return;
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = 0;
      const node = ref.current;
      if (!node) return;
      setFollow(followRef.current);
      if (!followRef.current) {
        // El hueco visible se acerca al borde de lo pintado: se mueve el tramo.
        const lay = layoutRef.current;
        const t = scrollTopRef.current;
        const vp = node.clientHeight;
        const lo = lay.offsets[lay.start] + lay.canvasTop;
        const hi = lay.offsets[lay.end + 1] + lay.canvasTop;
        const n = lay.offsets.length - 1;
        if ((lay.start > 0 && t - OVERSCAN_PX / 2 < lo) || (lay.end < n - 1 && t + vp + OVERSCAN_PX / 2 > hi)) relayout();
      }
      maybeLoadOlder(node);
    });
  };

  useEffect(
    () => () => {
      if (scrollRaf.current) cancelAnimationFrame(scrollRaf.current);
    },
    [],
  );

  const jumpToTop = () => {
    const el = ref.current;
    if (!el) return;
    endGesture();
    holdUntilRef.current = 0;
    followRef.current = false;
    setFollow(false);
    writeScrollTop(el, 0);
    relayout();
  };

  /*
   * Tocar una línea abre su detalle. Un clic que termina una selección de
   * texto no cuenta: en el escritorio se sigue pudiendo seleccionar y copiar
   * a mano. Mientras el detalle está abierto la vista se queda quieta.
   */
  const onCanvasClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    const node = (e.target as HTMLElement).closest<HTMLElement>('[data-id]');
    if (!node) return;
    const id = Number(node.dataset.id);
    if (!Number.isFinite(id)) return;
    if (selectedId === id) {
      closeDetail();
      return;
    }
    if (selectedId === null) resumeOnCloseRef.current = followRef.current;
    if (followRef.current) pause();
    setPicked({ gen: model.gen, id });
  };

  const plainText = (format: TimestampFormat | 'iso' | null) =>
    visible
      .map((v) => {
        const r = v.row;
        if (!format) return r.cleanText;
        const ts = format === 'iso' ? (r.ts !== null ? new Date(r.ts).toISOString() : r.clock ?? '') : tsText(r, format);
        return ts ? `${ts} ${r.cleanText}` : r.cleanText;
      })
      .join('\n');

  const copyAll = () => {
    if (visible.length === 0) return;
    const count = visible.length;
    void copyToClipboard(plainText(showTs ? tsFormat : null)).then((ok) => {
      if (ok) {
        setCopied(true);
        window.clearTimeout(copiedTimer.current);
        copiedTimer.current = window.setTimeout(() => setCopied(false), 1400);
        toast(`Se han copiado ${NF.format(count)} líneas al portapapeles.`, 'ok');
      } else {
        toast('No se ha podido copiar al portapapeles. Selecciona el texto y cópialo manualmente.', 'err');
      }
    });
  };

  const download = () => {
    const blob = new Blob([plainText('iso')], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = downloadName ?? `logs-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`;
    a.click();
    // En diferido: revocar en el acto puede abortar la descarga en Firefox.
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  };
  const runDownload = onDownload ?? download;

  const filtering = level !== 'all' || query.active;
  // Ancho del canalón según el mayor número de línea que se pinta (mínimo tres cifras).
  const maxLineNo = visible.length ? visible[visible.length - 1].id - origin : 0;
  const gutterCh = Math.max(3, String(maxLineNo).length) + 0.8;
  useLayoutEffect(() => {
    measureCols();
  }, [gutterCh, measureCols]);

  const levelChip = (key: LevelFilter, label: string, n?: number, tone?: 'err' | 'warn') => (
    <button
      type="button"
      onClick={() => setLevel(key)}
      aria-pressed={level === key}
      className={cx(
        'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors duration-150 max-sm:h-8',
        level === key
          ? tone === 'err'
            ? 'bg-err/[.18] font-semibold text-err'
            : tone === 'warn'
              ? 'bg-warn/[.18] font-semibold text-warn'
              : 'bg-acc/[.18] font-semibold text-acc-soft'
          : 'text-subtle hover:bg-surface2 hover:text-txt',
      )}
    >
      {tone && <span className={cx('h-[0.3125rem] w-[0.3125rem] rounded-full', tone === 'err' ? 'bg-err' : 'bg-warn')} />}
      {label}
      {n !== undefined && n > 0 && <span className="tnum font-mono opacity-85">{NF.format(n)}</span>}
    </button>
  );

  const levelChips = (
    <div className="flex shrink-0 items-center gap-0.5 rounded-lg border border-line bg-term p-0.5">
      {levelChip('all', 'Todo')}
      {levelChip('err', 'Errores', counts.err, 'err')}
      {levelChip('warn', 'Avisos', counts.warn, 'warn')}
    </div>
  );

  // En vivo: el estado es a la vez el botón. Siguiendo dice «En vivo» y
  // pausa; en pausa dice lo que hace al pulsarlo y cuántas líneas esperan.
  const liveControl = live ? (
    <button
      type="button"
      onClick={follow ? pause : startFollowing}
      aria-pressed={!follow}
      title={follow ? 'Pausar la vista (las líneas nuevas se siguen recibiendo)' : 'Reanudar y mostrar las últimas líneas'}
      className={cx(
        'press flex h-9 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition-colors sm:h-8',
        follow ? 'text-ok hover:bg-ok/10' : 'bg-warn/[.14] text-warn hover:bg-warn/20',
      )}
    >
      {follow ? (
        <>
          <span className="pulse-soft h-2 w-2 rounded-full bg-ok" aria-hidden />
          En vivo
          <Pause size={12} className="opacity-60 max-sm:hidden" aria-hidden />
        </>
      ) : (
        <>
          <Play size={12} aria-hidden />
          Reanudar
          {pendingNew > 0 && <span className="tnum font-mono">+{pendingNew > 999 ? '999+' : NF.format(pendingNew)}</span>}
        </>
      )}
    </button>
  ) : null;

  const lineCount = (
    <span className="hidden min-w-0 truncate text-xs text-subtle sm:inline">
      {filtering ? (
        <>
          <span className="tnum font-medium text-txt/90">{NF.format(visible.length)}</span> de{' '}
          <span className="tnum">{NF.format(rows.length)}</span> líneas
        </>
      ) : (
        <>
          <span className="tnum font-medium text-txt/80">{NF.format(rows.length)}</span> líneas
        </>
      )}
      {replicas > 1 && <span title="Las líneas de cada réplica llevan su prefijo [rN]"> · {replicas} réplicas</span>}
    </span>
  );

  const shell = (
    <section
      ref={shellRef}
      className={cx(
        'log-shell relative flex min-h-0 w-full flex-col overflow-hidden bg-term',
        maximized ? 'rounded-none' : cx('rounded-xl border border-line shadow-sm', className),
      )}
      style={{ '--gutter-ch': gutterCh, '--ts-ch': TS_CH[tsFormat] } as React.CSSProperties}
      onKeyDown={(e) => {
        const typing = (e.target as HTMLElement).tagName === 'INPUT';
        // Ctrl/⌘+F o «/» con el foco dentro de la consola buscan AQUÍ, no en la página.
        if (toolbar && (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') || (e.key === '/' && !typing))) {
          e.preventDefault();
          searchRef.current?.focus();
          searchRef.current?.select();
          return;
        }
        if (e.key === 'Escape' && !maximized) {
          if (selected) {
            e.stopPropagation();
            closeDetail();
          } else if (typing && filter) {
            e.stopPropagation();
            setFilter('');
          }
        }
      }}
    >
      {toolbar && (
        <div className="flex shrink-0 flex-col gap-1.5 border-b border-line bg-term2 px-2 py-2 sm:px-2.5">
          {/* Fila 1: búsqueda, con el nivel al lado (escritorio) o el control de vivo (móvil). */}
          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            {/* `relative`: la ayuda se ancla a la caja de búsqueda y nunca se sale de la consola. */}
            <div className="relative flex h-9 min-w-0 flex-1 items-center gap-2 rounded-lg border border-line bg-term px-2.5 focus-within:border-acc sm:h-8">
              <Search size={13} className="shrink-0 text-subtle" aria-hidden />
              <input
                ref={searchRef}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder={narrow ? 'Buscar' : 'Buscar: palabras, "frase", -excluir'}
                aria-label="Buscar en el registro"
                spellCheck={false}
                autoCapitalize="none"
                autoCorrect="off"
                enterKeyHint="search"
                // El 16px del móvil lo pone la regla global anti-zoom de iOS; aquí solo el escritorio.
                className="min-w-0 flex-1 bg-transparent font-mono text-txt outline-none placeholder:font-sans placeholder:text-subtle sm:text-xs"
              />
              {filter && (
                <>
                  <span className="shrink-0 font-mono text-micro tabular-nums text-subtle" aria-live="polite">
                    {NF.format(visible.length)}
                    <span className="max-sm:hidden"> {visible.length === 1 ? 'coincidencia' : 'coincidencias'}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setFilter('')}
                    className="press -mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded text-subtle hover:text-txt"
                    title="Limpiar la búsqueda"
                    aria-label="Limpiar la búsqueda"
                  >
                    <X size={13} />
                  </button>
                </>
              )}
              <button
                  type="button"
                  onClick={(e) => {
                    fitMenu(e.currentTarget);
                    setHelpOpen((o) => !o);
                  }}
                  aria-haspopup="menu"
                  aria-expanded={helpOpen}
                  className={cx(
                    'press -mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded',
                    helpOpen ? 'text-acc-soft' : 'text-subtle hover:text-txt',
                  )}
                  title="Ayuda de búsqueda"
                  aria-label="Ayuda de búsqueda"
                >
                  <CircleHelp size={14} />
                </button>
                <Menu open={helpOpen} onClose={() => setHelpOpen(false)} align="right" className="w-[min(21.25rem,100%)]">
                  <div className="overflow-y-auto overscroll-contain px-1.5 py-1 font-sans" style={{ maxHeight: menuMaxH }}>
                    <p className="px-1 pb-1 eyebrow text-subtle">Ayuda de búsqueda</p>
                    {SEARCH_EXAMPLES.map((ex) => (
                      <button
                        key={ex.q}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setFilter(ex.q);
                          setHelpOpen(false);
                          searchRef.current?.focus();
                        }}
                        className="flex min-h-9 w-full items-baseline justify-between gap-3 rounded-lg px-1.5 py-1.5 text-left hover:bg-surface2"
                      >
                        <code className="shrink-0 font-mono text-xs text-acc-soft">{ex.q}</code>
                        <span className="min-w-0 text-right text-xs text-sub">{ex.desc}</span>
                      </button>
                    ))}
                    <p className="mt-1.5 border-t border-line px-1 pt-2 text-xs leading-5 text-sub">
                      Pulsa una línea para ver su fecha completa, copiarla o verla en contexto. Al desplazarte hacia arriba, la vista se pausa; «Reanudar» vuelve a las últimas líneas.
                    </p>
                    <p className="mt-1 px-1 pb-1 text-xs text-subtle max-sm:hidden">
                      Atajos: «/» o Ctrl+F para buscar; Esc para cerrar.
                    </p>
                  </div>
                </Menu>
            </div>
            <div className="max-sm:hidden">{levelChips}</div>
            {liveControl && <div className="sm:hidden">{liveControl}</div>}
          </div>
          {query.error && <p className="px-1 text-xs text-warn">{query.error}</p>}

          {/* Fila 2: nivel (móvil) o estado (escritorio), y las acciones. */}
          <div className="flex min-w-0 items-center justify-between gap-1.5 max-sm:flex-wrap">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="sm:hidden">{levelChips}</div>
              {maximized && title && <span className="hidden truncate font-mono text-xs text-sub sm:inline">{title}</span>}
              {liveControl && <div className="max-sm:hidden">{liveControl}</div>}
              {lineCount}
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-0.5 sm:gap-1">
              <button
                type="button"
                onClick={copyAll}
                disabled={visible.length === 0}
                className="press hidden h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-sub transition-colors hover:bg-surface2 hover:text-txt disabled:opacity-40 sm:flex"
                title={filtering ? 'Copiar las líneas filtradas' : 'Copiar las líneas al portapapeles'}
              >
                {copied ? <Check size={14} className="pop-in text-ok" aria-hidden /> : <Copy size={14} aria-hidden />}
                <span>{copied ? 'Copiado' : 'Copiar'}</span>
              </button>
              <button
                type="button"
                onClick={runDownload}
                disabled={!onDownload && visible.length === 0}
                className="press hidden h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-sub transition-colors hover:bg-surface2 hover:text-txt disabled:opacity-40 sm:flex"
                title={onDownload ? 'Descargar el registro completo' : 'Descargar el registro'}
              >
                <Download size={14} aria-hidden />
                <span>Descargar</span>
              </button>
              <div className="relative">
                <button
                  type="button"
                  onClick={(e) => {
                    fitMenu(e.currentTarget);
                    setViewMenuOpen((o) => !o);
                  }}
                  aria-haspopup="menu"
                  aria-expanded={viewMenuOpen}
                  className={cx(
                    'press flex h-9 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors max-sm:w-9 max-sm:justify-center max-sm:px-0 sm:h-8',
                    viewMenuOpen ? 'bg-surface2 text-txt' : 'text-sub hover:bg-surface2 hover:text-txt',
                  )}
                  title="Opciones del registro"
                  aria-label="Opciones del registro"
                >
                  <SlidersHorizontal size={14} aria-hidden />
                  <span className="max-sm:hidden">Vista</span>
                </button>
                <Menu open={viewMenuOpen} onClose={() => setViewMenuOpen(false)} align="right" className="w-[16.5rem]">
                  <div className="overflow-y-auto overscroll-contain" style={{ maxHeight: menuMaxH }}>
                    {/* En el móvil la fila no da para todo: copiar y descargar viven aquí. */}
                    <div className="grid grid-cols-2 gap-1 p-1 sm:hidden">
                      <button
                        type="button"
                        onClick={() => {
                          copyAll();
                          setViewMenuOpen(false);
                        }}
                        disabled={visible.length === 0}
                        className="press flex h-10 items-center justify-center gap-1.5 rounded-lg border border-line bg-surface2/60 text-xs font-medium text-sub disabled:opacity-40"
                      >
                        <Copy size={14} aria-hidden /> Copiar
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          runDownload();
                          setViewMenuOpen(false);
                        }}
                        className="press flex h-10 items-center justify-center gap-1.5 rounded-lg border border-line bg-surface2/60 text-xs font-medium text-sub"
                      >
                        <Download size={14} aria-hidden /> Descargar
                      </button>
                    </div>
                    <p className="px-2.5 py-1 eyebrow text-subtle">Vista</p>
                    <MenuItem icon={<Clock size={14} />} active={showTs} onClick={() => setPref('showTs', !showTs)}>
                      <span className="flex items-center justify-between gap-2">
                        Fecha y hora
                        {showTs && <Check size={13} className="shrink-0 text-acc-soft" />}
                      </span>
                    </MenuItem>
                    {/* El formato solo aparece cuando la fecha está puesta:
                        elegir entre formatos de algo oculto no significa nada. */}
                    {showTs && (
                      <div className="mx-1 mb-1 grid grid-cols-4 gap-0.5 rounded-lg border border-line bg-surface2/50 p-0.5" role="group" aria-label="Formato de la fecha">
                        {(
                          [
                            { key: 'datetime', label: 'Fecha', title: 'Fecha y hora local (12 oct 14:03:22)' },
                            { key: 'time', label: 'Hora', title: 'Solo la hora local' },
                            { key: 'utc', label: 'UTC', title: 'Fecha y hora en UTC' },
                            { key: 'relative', label: 'Hace', title: 'Tiempo transcurrido (hace 5 min)' },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.key}
                            type="button"
                            onClick={() => setPref('tsFormat', opt.key)}
                            aria-pressed={tsFormat === opt.key}
                            title={opt.title}
                            className={cx(
                              'press h-8 rounded-md text-xs font-medium transition-colors',
                              tsFormat === opt.key ? 'bg-surface font-semibold text-txt shadow-lvl1' : 'text-subtle hover:text-txt',
                            )}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    )}
                    <MenuItem icon={<WrapText size={14} />} active={wrap} onClick={() => setPref('wrap', !wrap)}>
                      <span className="flex items-center justify-between gap-2">
                        Ajuste de línea
                        {wrap && <Check size={13} className="shrink-0 text-acc-soft" />}
                      </span>
                    </MenuItem>
                    <MenuItem icon={<Hash size={14} />} active={gutter} onClick={() => setPref('gutter', !gutter)}>
                      <span className="flex items-center justify-between gap-2">
                        Numerar líneas
                        {gutter && <Check size={13} className="shrink-0 text-acc-soft" />}
                      </span>
                    </MenuItem>

                    <div className="my-1 border-t border-line" />

                    <MenuItem
                      icon={<ArrowUpToLine size={14} />}
                      onClick={() => {
                        jumpToTop();
                        setViewMenuOpen(false);
                      }}
                    >
                      Ir al principio
                    </MenuItem>
                    {hiddenCount === 0 ? (
                      <MenuItem
                        icon={<Trash2 size={14} />}
                        onClick={() => {
                          setCleared(lines);
                          setViewMenuOpen(false);
                        }}
                        className={cx(visible.length === 0 && 'pointer-events-none opacity-40')}
                      >
                        Limpiar la vista
                      </MenuItem>
                    ) : (
                      <MenuItem icon={<Trash2 size={14} />} onClick={() => setCleared(null)}>
                        Restaurar {NF.format(hiddenCount)} líneas ocultas
                      </MenuItem>
                    )}
                  </div>
                </Menu>
              </div>
              <ToolButton
                title={maximized ? 'Restaurar (Esc)' : 'Pantalla completa'}
                onClick={() => {
                  endGesture();
                  setMaximized((m) => !m);
                }}
                className={cx(maximized && 'max-sm:hidden')}
              >
                {maximized ? <Minimize2 size={15} /> : <Maximize2 size={14} />}
              </ToolButton>
              {maximized && (
                <ToolButton
                  title="Cerrar (Esc)"
                  onClick={() => {
                    endGesture();
                    setMaximized(false);
                  }}
                >
                  <X size={16} />
                </ToolButton>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Solo cuando hay algo que contar: un aviso del servidor o de la fuente. */}
      {statusNote && (
        <div className="shrink-0 border-b border-line bg-term2 px-3 py-1.5 text-xs font-medium text-warn">{statusNote}</div>
      )}

      <div className="relative min-h-0 w-full flex-1 overflow-hidden">
        <div
          ref={ref}
          onScroll={onScroll}
          onTouchStart={onTouchStart}
          // Rueda, ratón o teclado son una orden nueva: el seguimiento vuelve a soltarse.
          onWheel={releaseHold}
          onPointerDown={releaseHold}
          onKeyDown={releaseHold}
          className={cx(
            // Tamaño propio de terminal (fuera de la escala de la interfaz):
            // aquí manda la legibilidad de la monoespaciada, no la jerarquía.
            'log-body h-full w-full font-mono text-[0.78125rem] leading-[1.65] text-txt/90',
            maximized && 'text-[0.84375rem] leading-[1.7]',
            wrap ? 'overflow-y-auto overflow-x-hidden' : 'overflow-auto',
          )}
          role="log"
          tabIndex={0}
        >
          {/* Sonda: mide la anchura de un carácter con la letra y el tamaño de la consola. */}
          <span ref={probeRef} aria-hidden className="log-probe">
            {PROBE}
          </span>

          {hasBanner && (
            <div className="flex items-center justify-center font-sans" style={{ height: BANNER_H }}>
              {canLoadOlder ? (
                <button
                  type="button"
                  onClick={triggerLoadOlder}
                  disabled={loadingOlder}
                  className="press inline-flex h-mini items-center gap-1.5 rounded-lg border border-line bg-term2 px-3 text-xs text-sub hover:text-txt disabled:opacity-50"
                >
                  {loadingOlder ? 'Cargando líneas anteriores…' : 'Cargar líneas anteriores'}
                </button>
              ) : (
                <span className="eyebrow text-subtle">Principio del registro</span>
              )}
            </div>
          )}

          {visible.length === 0 ? (
            <div className="flex h-full min-h-[8.75rem] items-center justify-center p-6 text-center font-sans">
              {state === 'loading' ? (
                <Spinner label="Cargando el registro…" />
              ) : state === 'error' ? (
                <ErrorState compact title="No se ha podido cargar el registro" onRetry={onRetry} />
              ) : (
                <span className="max-w-sm text-balance text-xs leading-5 text-subtle">
                  {filtering ? 'Ninguna línea coincide con la búsqueda.' : emptyMessage ?? 'No hay registros disponibles.'}
                </span>
              )}
            </div>
          ) : (
            /* El lienzo: relleno arriba y abajo con el alto de los bloques que
               no se pintan, y en medio solo los del tramo visible. Sin ajuste
               de línea es tan ancho como la línea más larga, para que el
               canalón y las filas compartan anchura al desplazar de lado. */
            <div
              ref={canvasRef}
              onClick={onCanvasClick}
              className={cx('log-canvas', wrap ? 'w-full' : 'w-max min-w-full')}
              style={{
                ...canvasShift,
                paddingBottom: Math.max(0, layout.total - layout.offsets[end + 1]),
              }}
            >
              {chunks.slice(start, end + 1).map((c) => {
                const first = c.rows[0].id;
                const last = c.rows[c.rows.length - 1].id;
                return (
                  <LogChunk
                    key={c.key}
                    chunkKey={c.key}
                    rows={c.rows}
                    origin={origin}
                    tsFormat={tsFormat}
                    tick={tsFormat === 'relative' ? tick : 0}
                    wrap={wrap}
                    gutter={gutter}
                    showTs={showTs}
                    marks={query.marks}
                    selectedId={selectedId !== null && selectedId >= first && selectedId <= last ? selectedId : null}
                    onMeasure={onMeasure}
                  />
                );
              })}
            </div>
          )}
        </div>

        {/* Volver al final cuando se ha subido a leer: al alcance del pulgar. */}
        {!follow && !selected && visible.length > 0 && (
          <div className="pop-in absolute bottom-3 right-4 z-20">
            <button
              type="button"
              onClick={startFollowing}
              className="press flex items-center gap-2 rounded-full border border-line bg-surface/95 px-3 py-1.5 text-xs font-semibold text-txt shadow-modal backdrop-blur-md hover:bg-surface2 max-sm:min-h-10"
            >
              <ArrowDown size={13} className="text-acc" />
              <span>Ir al final</span>
              {pendingNew > 0 && (
                <span className="rounded-full bg-acc px-1.5 py-0.5 text-micro font-bold text-bg">
                  +{pendingNew > 999 ? '999+' : NF.format(pendingNew)}
                </span>
              )}
            </button>
          </div>
        )}

        {selected && (
          <LineDetail
            key={selected.id}
            n={selected.n}
            row={selected.row}
            canShowContext={filtering}
            onShowContext={() => showInContext(selected.id)}
            onClose={closeDetail}
          />
        )}
      </div>
    </section>
  );

  if (maximized) {
    return createPortal(
      <div
        ref={overlayRef}
        role="dialog"
        aria-modal="true"
        aria-label={title ? `${title} — pantalla completa` : 'Consola de registro'}
        tabIndex={-1}
        // El relleno inferior respeta la barra de gestos del móvil: si no, el
        // botón «Ir al final» y la última línea quedaban debajo de ella.
        className="console-in fixed inset-0 z-50 flex flex-col bg-bg p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] outline-none sm:p-5"
      >
        <div className="h-full w-full overflow-hidden rounded-xl border border-line shadow-modal">{shell}</div>
      </div>,
      document.body,
    );
  }

  return shell;
}

const LogViewer = memo(LogViewerImpl);
export default LogViewer;
