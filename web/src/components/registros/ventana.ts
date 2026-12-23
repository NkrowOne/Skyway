import { Chunk, VisibleRow } from './vista';

/** Qué bloques se montan: solo los que se ven y un margen, para que un registro largo no pese. */

/**
 * Píxeles que se pintan de más por encima y por debajo del hueco visible: el
 * margen para que un gesto rápido no llegue a una zona todavía en blanco.
 */
export const OVERSCAN_PX = 800;
/** Alto de una línea visual hasta que se calibra con los bloques medidos. */
export const DEFAULT_LINE_H = 22;
/**
 * Alto fijo de la franja de «Cargar líneas anteriores». Al ser fijo, el techo
 * del lienzo se conoce sin medir nada: antes se medía en cada render con
 * `getBoundingClientRect`, y en el móvil cada ráfaga forzaba una maquetación
 * completa de la consola.
 */
export const BANNER_H = 44;

/**
 * Posición de cada bloque en el lienzo. Los bloques ya medidos usan su alto
 * real; los demás, una estimación por número de líneas visuales.
 */
export interface Layout {
  /** `offsets[i]` = techo del bloque i; `offsets[n]` = alto total. */
  offsets: number[];
  total: number;
  /** Alto de una línea visual, calibrado con los bloques medidos. */
  lineH: number;
  index: Map<number, number>;
  /** Tramo de bloques pintados en este render. */
  start: number;
  end: number;
  /** Bloques con alto medido (los que han servido para calibrar `lineH`). */
  measuredCount: number;
  /** Alto de la franja de «Cargar líneas anteriores» (0 si no está). */
  bannerTop: number;
  /**
   * Distancia del techo del contenido del scroller al punto 0 de `offsets`:
   * la franja más la corrección del gesto (`padAdj`).
   */
  canvasTop: number;
}

export const EMPTY_LAYOUT: Layout = {
  offsets: [0],
  total: 0,
  lineH: DEFAULT_LINE_H,
  measuredCount: 0,
  index: new Map(),
  start: 0,
  end: -1,
  bannerTop: 0,
  canvasTop: 0,
};

/**
 * Alto medido de un bloque, con las filas que tenía al medirlo: un bloque que
 * conserva su clave pero cambia de filas (el último al llegar líneas, el
 * primero al recortar) ya no mide lo mismo, y su medida vieja descuadraba el
 * relleno de arriba.
 */
export type Heights = Map<number, { rows: VisibleRow[]; h: number }>;

function measured(heights: Heights, c: Chunk): number | undefined {
  const m = heights.get(c.key);
  return m && m.rows === c.rows ? m.h : undefined;
}

/**
 * `fixedLineH`: alto de línea con el que estimar, o null para calibrarlo con
 * los bloques medidos. Mientras se lee se deja fijo: recalibrarlo cambiaba la
 * estimación de todos los bloques de arriba a la vez, el relleno superior con
 * ellos, y el texto saltaba bajo el dedo.
 */
export function computeLayout(
  chunks: Chunk[],
  heights: Heights,
  estLines: (c: Chunk) => number,
  fixedLineH: number | null,
  fallbackLineH: number,
): Layout {
  const n = chunks.length;
  let lineH = fixedLineH ?? fallbackLineH;
  let measuredCount = 0;
  if (fixedLineH === null) {
    let px = 0;
    let ln = 0;
    for (const c of chunks) {
      const h = measured(heights, c);
      if (h !== undefined) {
        px += h;
        ln += estLines(c);
        measuredCount++;
      }
    }
    if (ln > 0 && px > 0) lineH = px / ln;
  }
  const offsets = new Array<number>(n + 1);
  const index = new Map<number, number>();
  let off = 0;
  for (let i = 0; i < n; i++) {
    const c = chunks[i];
    offsets[i] = off;
    index.set(c.key, i);
    const h = measured(heights, c);
    off += h !== undefined ? h : estLines(c) * lineH;
  }
  offsets[n] = off;
  // Medidas de bloques que ya no existen: se podan cuando abultan.
  if (heights.size > n + 256) {
    for (const k of heights.keys()) if (!index.has(k)) heights.delete(k);
  }
  return { offsets, total: off, lineH, measuredCount, index, start: 0, end: -1, bannerTop: 0, canvasTop: 0 };
}

/**
 * Qué bloques pintar. Siguiendo el final, el tramo se ancla al último bloque
 * (así una ráfaga nunca deja el fondo en blanco un frame); si no, se toma del
 * scroll actual con el margen de más.
 */
export function computeRange(offsets: number[], following: boolean, top: number, viewport: number): [number, number] {
  const n = offsets.length - 1;
  if (n <= 0) return [0, -1];
  if (following) {
    let start = n - 1;
    const need = viewport + OVERSCAN_PX;
    while (start > 0 && offsets[n] - offsets[start] < need) start--;
    return [start, n - 1];
  }
  const lo = top - OVERSCAN_PX;
  const hi = top + viewport + OVERSCAN_PX;
  // Primer bloque cuyo fondo supera `lo`.
  let a = 0;
  let b = n;
  while (a < b) {
    const m = (a + b) >> 1;
    if (offsets[m + 1] <= lo) a = m + 1;
    else b = m;
  }
  const start = Math.min(a, n - 1);
  // Primer bloque cuyo techo llega a `hi`; el anterior cierra el tramo.
  a = start;
  b = n;
  while (a < b) {
    const m = (a + b) >> 1;
    if (offsets[m] < hi) a = m + 1;
    else b = m;
  }
  const end = Math.max(start, a - 1);
  return [start, end];
}

/**
 * Desplazamiento del lienzo: relleno superior y, si la corrección del gesto
 * lo deja por debajo de cero, margen negativo. Recortarlo a cero perdía esa
 * parte y el texto saltaba igualmente junto al principio.
 */
export function canvasOffset(top: number): { paddingTop: number; marginTop: number } {
  return top >= 0 ? { paddingTop: top, marginTop: 0 } : { paddingTop: 0, marginTop: top };
}

export function applyCanvasOffset(canvas: HTMLElement | null, top: number): void {
  if (!canvas) return;
  const o = canvasOffset(top);
  canvas.style.paddingTop = `${o.paddingTop}px`;
  canvas.style.marginTop = `${o.marginTop}px`;
}
