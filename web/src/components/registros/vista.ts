import { parseQuery } from './consulta';
import { LevelFilter, ParsedRow, parseRawLine } from './lineas';

/** Qué líneas se ven con el filtro actual, en bloques que no cambian mientras llegan más. */

/**
 * Filas por bloque. El bloque es la unidad que se pinta o se sustituye por un
 * hueco de su alto, y la que se mide.
 */
export const CHUNK = 48;

/**
 * Relación entre dos versiones del buffer de líneas.
 *
 * - `front < 0`: se han recortado `-front` líneas por delante (buffer lleno).
 * - `front > 0`: se han añadido `front` líneas por delante (historial cargado).
 * - `kept`: líneas de la versión anterior que siguen (un sufijo si `front < 0`,
 *   todas si `front >= 0`). `kept === 0` significa otra fuente: se empieza de cero.
 *
 * Las líneas nuevas al final son `cur.length - max(front, 0) - kept`.
 */
export interface LinesDelta {
  front: number;
  kept: number;
}

const NO_OVERLAP: LinesDelta = { front: 0, kept: 0 };

/**
 * Cómo se ha transformado `prev` en `cur`. Se compara por igualdad de cadenas
 * (las mismas líneas suelen ser además los mismos objetos: la comparación es
 * un puntero). Con un tope de candidatos, un log de líneas idénticas no
 * convierte esto en un barrido cuadrático.
 */
export function diffLines(prev: readonly string[], cur: readonly string[]): LinesDelta {
  if (prev.length === 0 || cur.length === 0) return NO_OVERLAP;
  if (prev === cur) return { front: 0, kept: prev.length };

  // 1. Un sufijo de `prev` encabeza `cur`: nada recortado, o recorte por delante.
  const first = cur[0];
  let candidates = 0;
  for (let c = 0; c < prev.length; c++) {
    if (prev[c] !== first) continue;
    if (++candidates > 64) break;
    const kept = prev.length - c;
    if (kept > cur.length) continue;
    let ok = true;
    for (let i = 1; i < kept; i++) {
      if (prev[c + i] !== cur[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { front: c === 0 ? 0 : -c, kept };
  }

  // 2. `prev` entero aparece desplazado dentro de `cur`: historial por delante.
  if (cur.length > prev.length) {
    const head = prev[0];
    const maxShift = cur.length - prev.length;
    candidates = 0;
    for (let k = 1; k <= maxShift; k++) {
      if (cur[k] !== head) continue;
      if (++candidates > 64) break;
      let ok = true;
      for (let i = 1; i < prev.length; i++) {
        if (cur[k + i] !== prev[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { front: k, kept: prev.length };
    }
  }
  return NO_OVERLAP;
}

/**
 * Lo que se enseña mientras se lee sin seguir el final. Las líneas nuevas se
 * siguen recibiendo, pero no entran en la vista hasta reanudar: lo que se
 * está leyendo no se mueve y, con la vista quieta, no hay nada que repintar
 * (en el móvil, una consola que no paraba de crecer bajo el dedo era lo que
 * la dejaba sin respuesta). Sí entra el historial que se carga por delante, y
 * lo que el buffer recorta por delante sale también de la vista.
 */
export function freezeLines(frozen: readonly string[], lines: readonly string[]): readonly string[] {
  if (frozen === lines) return frozen;
  const d = diffLines(frozen, lines);
  if (d.kept === 0) return lines;
  if (d.front > 0) return lines.slice(0, d.front + d.kept);
  if (d.front < 0) return lines.slice(0, d.kept);
  return frozen;
}

export interface VisibleRow {
  /**
   * Identidad estable de la fila desde que se abrió el visor: no cambia al
   * recortar por delante ni al cargar historial. El número que se pinta es
   * `id - origin`.
   */
  id: number;
  row: ParsedRow;
}

export interface Chunk {
  /** Clave estable del bloque (secuencia), independiente de las filas que contenga. */
  key: number;
  rows: VisibleRow[];
}

interface Counts {
  err: number;
  warn: number;
}

export interface ViewOptions {
  /** Texto buscado, ya recortado (sintaxis de `parseQuery`). */
  q: string;
  level: LevelFilter;
}

export interface ViewModel {
  lines: readonly string[];
  key: string;
  /** Cambia cada vez que se empieza de cero (otra fuente): los ids dejan de valer. */
  gen: number;
  rows: ParsedRow[];
  /** id de `rows[0]`; los ids son consecutivos. */
  firstId: number;
  /** El número de línea que se pinta es `id - origin`. */
  origin: number;
  counts: Counts;
  visible: VisibleRow[];
  chunks: Chunk[];
  /** Cambio del buffer respecto al paso anterior (null si solo cambió el filtro). */
  delta: LinesDelta | null;
  /** Clave del bloque que iba primero antes de este paso, para anclar el scroll. */
  prevFirstChunkKey: number | null;
  /** Filas visibles recortadas del primer bloque que sobrevive (recorte parcial). */
  partialCut: number;
  /** Filas visibles añadidas al FINAL en este paso. */
  appended: number;
}

export interface ViewState {
  model: ViewModel;
  /** Fila parseada por texto crudo: las líneas repetidas comparten objeto. */
  cache: Map<string, ParsedRow>;
  nextChunkKey: number;
}

export const EMPTY_LINES: string[] = [];

export function createViewState(): ViewState {
  return {
    model: {
      lines: EMPTY_LINES,
      key: '',
      gen: 0,
      rows: [],
      firstId: 1,
      origin: 0,
      counts: { err: 0, warn: 0 },
      visible: [],
      chunks: [],
      delta: null,
      prevFirstChunkKey: null,
      partialCut: 0,
      appended: 0,
    },
    cache: new Map(),
    nextChunkKey: 1,
  };
}

function viewKey(o: ViewOptions): string {
  return `${o.q}\u0000${o.level}`;
}

function countRange(rows: readonly ParsedRow[], from: number, to: number): Counts {
  let err = 0;
  let warn = 0;
  for (let i = from; i < to; i++) {
    const l = rows[i].lvl;
    if (l === 'err') err++;
    else if (l === 'warn') warn++;
  }
  return { err, warn };
}

function makeMatcher(o: ViewOptions): (r: ParsedRow) => boolean {
  const { level } = o;
  const query = parseQuery(o.q);
  if (!query.active) return level === 'all' ? () => true : (r) => r.lvl === level;
  return (r) => (level === 'all' || r.lvl === level) && query.test(r.cleanText, r.lvl);
}

function groupChunks(rows: VisibleRow[], state: ViewState): Chunk[] {
  const out: Chunk[] = [];
  for (let i = 0; i < rows.length; i += CHUNK) out.push({ key: state.nextChunkKey++, rows: rows.slice(i, i + CHUNK) });
  return out;
}

/** Quita las filas con id anterior a `firstId`; el bloque que sobrevive a medias conserva su clave. */
function dropChunksBefore(chunks: Chunk[], firstId: number): { chunks: Chunk[]; partial: number } {
  let i = 0;
  while (i < chunks.length && chunks[i].rows[chunks[i].rows.length - 1].id < firstId) i++;
  const rest = chunks.slice(i);
  let partial = 0;
  if (rest.length && rest[0].rows[0].id < firstId) {
    const c = rest[0];
    while (partial < c.rows.length && c.rows[partial].id < firstId) partial++;
    rest[0] = { key: c.key, rows: c.rows.slice(partial) };
  }
  return { chunks: rest, partial };
}

/** Añade filas al final: primero se rellena el último bloque, después bloques nuevos. */
function appendChunks(chunks: Chunk[], tail: VisibleRow[], state: ViewState): Chunk[] {
  const out = chunks.slice();
  let from = 0;
  if (out.length) {
    const last = out[out.length - 1];
    const room = CHUNK - last.rows.length;
    if (room > 0) {
      const part = tail.slice(0, room);
      out[out.length - 1] = { key: last.key, rows: last.rows.concat(part) };
      from = part.length;
    }
  }
  for (let i = from; i < tail.length; i += CHUNK) out.push({ key: state.nextChunkKey++, rows: tail.slice(i, i + CHUNK) });
  return out;
}

/**
 * Un paso del modelo: del buffer anterior al nuevo, tocando solo lo que ha
 * cambiado. El buffer se transforma de tres maneras entre ráfagas —líneas
 * nuevas al final, recorte por delante cuando está lleno, historial cargado
 * por delante— y en las tres se conservan las filas, los objetos visibles y
 * los bloques ya calculados: una ráfaga de veinte líneas cuesta veinte
 * líneas, no las catorce mil del buffer. Solo un cambio de filtro o de
 * fuente recalcula todo.
 */
export function advanceView(state: ViewState, lines: readonly string[], opts: ViewOptions): ViewModel {
  const prev = state.model;
  const key = viewKey(opts);
  if (prev.lines === lines && prev.key === key) return prev;

  const sameLines = prev.lines === lines;
  const delta: LinesDelta = sameLines ? { front: 0, kept: prev.rows.length } : diffLines(prev.lines, lines);
  const reset = !sameLines && delta.kept === 0;
  const cache = state.cache;
  const parse = (raw: string): ParsedRow => {
    let r = cache.get(raw);
    if (!r) {
      r = parseRawLine(raw);
      cache.set(raw, r);
    }
    return r;
  };

  let rows: ParsedRow[];
  let firstId: number;
  let origin: number;
  let counts: Counts;
  let gen = prev.gen;
  /** Índice en `rows` donde empiezan las filas nuevas del final. */
  let tailFrom: number;
  /** Filas nuevas por delante (historial). */
  let headCount = 0;

  if (sameLines) {
    rows = prev.rows;
    firstId = prev.firstId;
    origin = prev.origin;
    counts = prev.counts;
    tailFrom = rows.length;
  } else if (reset) {
    cache.clear();
    rows = new Array<ParsedRow>(lines.length);
    for (let i = 0; i < lines.length; i++) rows[i] = parse(lines[i]);
    firstId = 1;
    origin = 0;
    gen++;
    counts = countRange(rows, 0, rows.length);
    tailFrom = rows.length;
  } else if (delta.front < 0) {
    const cut = -delta.front;
    // La caché solo guarda lo que está en el buffer: sin esta poda crecía con
    // cada línea distinta que hubiera pasado por el visor.
    for (let i = 0; i < cut; i++) cache.delete(prev.rows[i].raw);
    rows = prev.rows.slice(cut);
    tailFrom = rows.length;
    for (let i = delta.kept; i < lines.length; i++) rows.push(parse(lines[i]));
    firstId = prev.firstId + cut;
    // La numeración es absoluta: una fila conserva su número aunque el buffer
    // se vacíe por delante.
    origin = prev.origin;
    const removed = countRange(prev.rows, 0, cut);
    const added = countRange(rows, tailFrom, rows.length);
    counts = { err: prev.counts.err - removed.err + added.err, warn: prev.counts.warn - removed.warn + added.warn };
  } else {
    headCount = delta.front;
    const head = new Array<ParsedRow>(headCount);
    for (let i = 0; i < headCount; i++) head[i] = parse(lines[i]);
    rows = headCount ? head.concat(prev.rows) : prev.rows.slice();
    tailFrom = rows.length;
    for (let i = headCount + delta.kept; i < lines.length; i++) rows.push(parse(lines[i]));
    firstId = prev.firstId - headCount;
    // Con historial por delante, la línea más antigua vuelve a ser la 1.
    origin = headCount ? firstId - 1 : prev.origin;
    const addedHead = countRange(rows, 0, headCount);
    const addedTail = countRange(rows, tailFrom, rows.length);
    counts = {
      err: prev.counts.err + addedHead.err + addedTail.err,
      warn: prev.counts.warn + addedHead.warn + addedTail.warn,
    };
  }

  const matches = makeMatcher(opts);
  const mk = (i: number): VisibleRow => ({ id: firstId + i, row: rows[i] });

  let visible: VisibleRow[];
  let chunks: Chunk[];
  let partialCut = 0;
  let appended = 0;
  if (reset || key !== prev.key) {
    visible = [];
    for (let i = 0; i < rows.length; i++) if (matches(rows[i])) visible.push(mk(i));
    chunks = groupChunks(visible, state);
  } else {
    visible = prev.visible;
    chunks = prev.chunks;
    if (delta.front < 0) {
      let drop = 0;
      while (drop < visible.length && visible[drop].id < firstId) drop++;
      if (drop > 0) {
        visible = visible.slice(drop);
        const d = dropChunksBefore(chunks, firstId);
        chunks = d.chunks;
        partialCut = d.partial;
      }
    } else if (headCount > 0) {
      const head: VisibleRow[] = [];
      for (let i = 0; i < headCount; i++) if (matches(rows[i])) head.push(mk(i));
      if (head.length) {
        visible = head.concat(visible);
        chunks = groupChunks(head, state).concat(chunks);
      }
    }
    if (tailFrom < rows.length) {
      const tail: VisibleRow[] = [];
      for (let i = tailFrom; i < rows.length; i++) if (matches(rows[i])) tail.push(mk(i));
      if (tail.length) {
        visible = visible.concat(tail);
        chunks = appendChunks(chunks, tail, state);
        appended = tail.length;
      }
    }
  }

  const next: ViewModel = {
    lines,
    key,
    gen,
    rows,
    firstId,
    origin,
    counts,
    visible,
    chunks,
    delta: sameLines ? null : delta,
    prevFirstChunkKey: prev.chunks.length ? prev.chunks[0].key : null,
    partialCut,
    appended,
  };
  state.model = next;
  return next;
}

/** Índice del bloque que contiene la fila `id` (los bloques van en orden de id), o -1. */
export function chunkIndexOf(chunks: Chunk[], id: number): number {
  let a = 0;
  let b = chunks.length - 1;
  while (a <= b) {
    const m = (a + b) >> 1;
    const rows = chunks[m].rows;
    if (id < rows[0].id) b = m - 1;
    else if (id > rows[rows.length - 1].id) a = m + 1;
    else return rows.some((v) => v.id === id) ? m : -1;
  }
  return -1;
}
