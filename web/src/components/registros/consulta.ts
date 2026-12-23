import { Level } from './lineas';

/** La búsqueda del visor: cómo se lee lo escrito y qué se resalta. */

/* ───────────────────────── Búsqueda ──────────────────────────────────────── */

/**
 * Consulta de búsqueda con la sintaxis habitual de los visores de logs
 * (Railway, Papertrail, Datadog): palabras sueltas (todas), «"frase exacta"»,
 * «-excluir», «OR» entre alternativas, «/expresión regular/» y
 * «level:error» / «level:warn». Sin distinguir mayúsculas.
 */
export interface LogQuery {
  active: boolean;
  test: (text: string, lvl: Level) => boolean;
  /**
   * Expresiones de lo buscado, una por término positivo (globales, sin
   * distinguir mayúsculas). Van por separado: unidas en una sola, un `\1` de
   * un término apuntaba al grupo de otro y el resaltado no casaba con el filtro.
   */
  marks: readonly RegExp[];
  /** Aviso para quien busca, si algo no se ha podido interpretar. */
  error: string | null;
}

interface Term {
  neg: boolean;
  re: RegExp | null;
  lvl: Level | null;
}

const NO_MARKS: readonly RegExp[] = [];
const EMPTY_QUERY: LogQuery = { active: false, test: () => true, marks: NO_MARKS, error: null };

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const literal = (s: string) => new RegExp(escapeRe(s), 'i');

function levelKeyword(v: string): Level | null {
  const w = v.toLowerCase();
  if (w === 'error' || w === 'errors' || w === 'err' || w === 'errores') return 'err';
  if (w === 'warn' || w === 'warning' || w === 'warnings' || w === 'aviso' || w === 'avisos') return 'warn';
  return null;
}

/** Barra de cierre de una expresión regular: la siguiente sin escapar que va seguida de espacio o del final. */
function regexEnd(src: string, from: number): number {
  for (let j = from + 1; j < src.length; j++) {
    if (src[j] === '\\') {
      j++;
      continue;
    }
    if (src[j] === '/' && (j + 1 === src.length || /\s/.test(src[j + 1]))) return j;
  }
  return -1;
}

export function parseQuery(input: string): LogQuery {
  const src = input.trim();
  if (!src) return EMPTY_QUERY;
  const alts: Term[][] = [[]];
  const marks: RegExp[] = [];
  let error: string | null = null;
  const n = src.length;
  let i = 0;
  while (i < n) {
    if (/\s/.test(src[i])) {
      i++;
      continue;
    }
    // «OR» en mayúsculas y como palabra suelta separa alternativas.
    if (src.startsWith('OR', i) && (i + 2 === n || /\s/.test(src[i + 2]))) {
      if (alts[alts.length - 1].length) alts.push([]);
      i += 2;
      continue;
    }
    let neg = false;
    if (src[i] === '-' && i + 1 < n && !/\s/.test(src[i + 1])) {
      neg = true;
      i++;
    }
    let re: RegExp | null = null;
    let lvl: Level | null = null;
    if (src[i] === '"') {
      const end = src.indexOf('"', i + 1);
      const body = end < 0 ? src.slice(i + 1) : src.slice(i + 1, end);
      i = end < 0 ? n : end + 1;
      if (!body) continue;
      re = literal(body);
    } else if (src[i] === '/') {
      const end = regexEnd(src, i);
      if (end > i + 1) {
        const body = src.slice(i + 1, end);
        i = end + 1;
        try {
          re = new RegExp(body, 'i');
        } catch {
          error = 'La expresión regular no es válida: se busca como texto.';
          re = literal(body);
        }
      }
    }
    if (!re) {
      let j = i;
      while (j < n && !/\s/.test(src[j])) j++;
      const word = src.slice(i, j);
      i = j;
      if (!word) continue;
      const kv = /^@?(?:level|nivel):(\w+)$/i.exec(word);
      lvl = kv ? levelKeyword(kv[1]) : null;
      if (!lvl) re = literal(word);
    }
    alts[alts.length - 1].push({ neg, re, lvl });
    if (!neg && re) marks.push(new RegExp(re.source, 'gi'));
  }
  const groups = alts.filter((a) => a.length > 0);
  if (!groups.length) return error ? { ...EMPTY_QUERY, error } : EMPTY_QUERY;

  const hit = (t: Term, text: string, lvl: Level) => (t.lvl ? lvl === t.lvl : t.re!.test(text));
  return {
    active: true,
    test: (text, lvl) => groups.some((g) => g.every((t) => hit(t, text, lvl) !== t.neg)),
    marks: marks.length ? marks : NO_MARKS,
    error,
  };
}

/* ───────────────────────── Filas ─────────────────────────────────────────── */

/**
 * Tramos `[inicio, fin)` de la línea que casan con alguno de los términos,
 * ordenados y fundidos donde se solapan.
 */
export function markRanges(line: string, marks: readonly RegExp[]): [number, number][] {
  const found: [number, number][] = [];
  for (const re of marks) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = re.exec(line)) && guard++ < 200) {
      if (m[0].length === 0) {
        // Una expresión que casa con la cadena vacía no avanzaría nunca.
        re.lastIndex++;
        continue;
      }
      found.push([m.index, m.index + m[0].length]);
    }
  }
  if (found.length < 2) return found;
  found.sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [found[0]];
  for (let i = 1; i < found.length; i++) {
    const last = out[out.length - 1];
    if (found[i][0] <= last[1]) last[1] = Math.max(last[1], found[i][1]);
    else out.push(found[i]);
  }
  return out;
}
