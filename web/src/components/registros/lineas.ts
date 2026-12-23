import { stripAnsi } from '../../utils';

/** Una línea del registro: su nivel, su fecha y su texto. */

export type Level = 'err' | 'warn' | 'plain';
export type LevelFilter = 'all' | 'err' | 'warn';
export type TimestampFormat = 'datetime' | 'time' | 'utc' | 'relative';

/** Formateador de miles reutilizable (locale fija). */
export const NF = new Intl.NumberFormat('es');

/*
 * Formateadores de fecha fijos. `toLocaleString` construye uno nuevo en cada
 * llamada, y aquí se formatea una vez por línea pintada.
 */
const TIME_FMT = new Intl.DateTimeFormat('es-ES', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const DAY_FMT = new Intl.DateTimeFormat('es-ES', { day: '2-digit', month: 'short' });
const UTC_TIME_FMT = new Intl.DateTimeFormat('es-ES', {
  hourCycle: 'h23',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZone: 'UTC',
});
const UTC_DAY_FMT = new Intl.DateTimeFormat('es-ES', { day: '2-digit', month: 'short', timeZone: 'UTC' });

/* ───────────────────────── Análisis de cada línea ────────────────────────── */

/*
 * Nivel declarado por la propia línea: JSON (`"level":"error"`, pino con
 * `"level":50`), logfmt (`level=warn`) o una etiqueta al principio
 * (`ERROR`, `[warn]`, `npm WARN`). Manda sobre la heurística: «INFO: 0
 * errores» no es un error aunque diga «errores».
 */
const LEVEL_JSON = /"(?:level|severity|lvl|levelname|loglevel|log\.level)"\s*:\s*"?([A-Za-z]+|\d{2})\b/;
const LEVEL_KV = /(?:^|[\s,;])(?:level|lvl|severity)=["']?([A-Za-z]+)/i;
const LEVEL_TAG =
  /^.{0,48}?(?:\b(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|ERR|FATAL|CRIT|CRITICAL|PANIC|EMERG|ALERT|SEVERE)\b|\[(trace|debug|info|notice|warn|warning|error|err|fatal|crit|critical|panic|emerg|alert)\])/;
/*
 * Heurística para el texto libre, con palabras completas: «errorHandler» o
 * «ERROR_LOG» no son errores. `\b` no basta: trata «-», «.», «/» y «@» como
 * separadores, y un `npm install` sano se llenaba de «errores» por paquetes
 * como `http-errors@2.0.0` o `node_modules/error-ex`. Sin lookbehind, que
 * Safari anterior a la 16.4 no entiende.
 */
const WORD_START = '(?:^|[^\\w.@/-])';
const WORD_END = '(?=$|[^\\w@/.-]|\\.(?![\\w-]))';
const ERR_HINT = new RegExp(`${WORD_START}(?:errors?|fatal|panic|exception|traceback|uncaught)${WORD_END}|✖|❌|✗`, 'i');
/** TypeError, ValueError, NullPointerException…: sin límite de palabra delante. */
const ERR_CLASS = /[A-Z][a-zA-Z]*(?:Error|Exception)\b/;
const ERR_NONE = /\b(?:0|no|zero|sin|without)\s+(?:errors?|errores|exceptions?)\b/i;
const WARN_HINT = new RegExp(`${WORD_START}(?:warn|warning|warnings|deprecated|deprecation)${WORD_END}|⚠`, 'i');
const WARN_NONE = /\b(?:0|no|zero|sin|without)\s+(?:warnings?|avisos)\b/i;

function levelFromWord(word: string): Level {
  if (/^\d+$/.test(word)) {
    // Escala numérica de pino/bunyan: 40 aviso, 50 error, 60 fatal.
    const n = Number(word);
    return n >= 50 ? 'err' : n >= 40 ? 'warn' : 'plain';
  }
  const w = word.toLowerCase();
  if (w.startsWith('warn')) return 'warn';
  if (
    w === 'error' ||
    w === 'err' ||
    w === 'fatal' ||
    w.startsWith('crit') ||
    w === 'panic' ||
    w.startsWith('emerg') ||
    w === 'alert' ||
    w === 'severe'
  ) {
    return 'err';
  }
  return 'plain';
}

export function detectLevel(text: string): Level {
  const declared = LEVEL_JSON.exec(text) ?? LEVEL_KV.exec(text);
  if (declared) return levelFromWord(declared[1]);
  const tag = LEVEL_TAG.exec(text);
  if (tag) return levelFromWord(tag[1] ?? tag[2]);
  if ((ERR_HINT.test(text) || ERR_CLASS.test(text)) && !ERR_NONE.test(text)) return 'err';
  if (WARN_HINT.test(text) && !WARN_NONE.test(text)) return 'warn';
  return 'plain';
}

export interface ParsedRow {
  raw: string;
  cleanText: string;
  /** Instante de la línea (ms), si trae un sello con fecha. */
  ts: number | null;
  /** Sello solo con hora (HH:mm:ss) de registros antiguos, que no traen fecha. */
  clock: string | null;
  lvl: Level;
}

/**
 * Sello ISO de Docker o del servidor al principio de la línea (fracción de 0
 * a 9 cifras). Solo con zona (`Z` o desfase): uno sin zona puede ser UTC o la
 * hora local del contenedor, y leerlo como hora del navegador la desplazaba;
 * se deja en el texto tal cual lo escribió la aplicación.
 */
const ISO_HEAD = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:[.,](\d{1,9}))?(Z|[+-]\d{2}:?\d{2})(?=\s|$)/;
const CLOCK_HEAD = /^(\d{2}:\d{2}:\d{2})(?:\.\d+)?\s/;

/** Parsea una línea de log: sello de tiempo (ISO/Docker o la hora sola de los registros antiguos) y nivel. */
export function parseRawLine(raw: string): ParsedRow {
  let text = (raw.includes('\u001b') ? stripAnsi(raw) : raw).trimEnd();
  let ts: number | null = null;
  let clock: string | null = null;

  const c0 = text.charCodeAt(0);
  if (c0 >= 48 && c0 <= 57) {
    const m = ISO_HEAD.exec(text);
    if (m) {
      /*
       * Se normaliza antes de `Date.parse`: Safari no entiende el espacio en
       * vez de la «T», ni más de tres cifras de fracción (Docker da nueve).
       */
      const ms = (m[3] ?? '').padEnd(3, '0').slice(0, 3);
      const zone = m[4] === 'Z' || m[4].includes(':') ? m[4] : `${m[4].slice(0, 3)}:${m[4].slice(3)}`;
      const t = Date.parse(`${m[1]}T${m[2]}.${ms}${zone}`);
      if (Number.isFinite(t)) {
        ts = t;
        text = text.slice(m[0].length).trimStart();
      }
    } else {
      const k = CLOCK_HEAD.exec(text);
      if (k) {
        clock = k[1];
        text = text.slice(k[0].length).trimStart();
      }
    }
  }

  // Barras de progreso (`\r`): de cada línea solo cuenta lo último que se pintó.
  const cr = text.lastIndexOf('\r');
  if (cr >= 0) text = text.slice(cr + 1);

  return { raw, cleanText: text, ts, clock, lvl: detectLevel(text) };
}

/* ───────────────────────── Marcas de tiempo ──────────────────────────────── */

/** «12 oct»: algunas versiones de ICU añaden un punto a la abreviatura. */
function dayLabel(fmt: Intl.DateTimeFormat, d: Date): string {
  return fmt.format(d).replace('.', '');
}

export function relativeTime(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 5) return 'ahora';
  if (s < 60) return `hace ${s} s`;
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86_400) return `hace ${Math.floor(s / 3600)} h`;
  return `hace ${Math.floor(s / 86_400)} d`;
}

function formatTs(ts: number, format: TimestampFormat): string {
  const d = new Date(ts);
  switch (format) {
    case 'time':
      return TIME_FMT.format(d);
    case 'utc':
      return `${dayLabel(UTC_DAY_FMT, d)} ${UTC_TIME_FMT.format(d)}`;
    case 'relative':
      return relativeTime(ts);
    default:
      return `${dayLabel(DAY_FMT, d)} ${TIME_FMT.format(d)}`;
  }
}

/** Anchura de la columna de hora por formato, en caracteres. */
export const TS_CH: Record<TimestampFormat, number> = { datetime: 16, time: 8, utc: 16, relative: 11 };

/*
 * Texto de la hora por fila y formato, calculado solo para las filas que se
 * pintan y una sola vez. Antes se formateaban las catorce mil del buffer (y
 * su tooltip con tres fechas más) en cada cambio de filtro: era lo que dejaba
 * el móvil sin responder al cambiar de pestaña. El relativo cambia con el
 * reloj y no se guarda.
 */
const TS_CACHE = new WeakMap<ParsedRow, Partial<Record<TimestampFormat, string>>>();
export function tsText(r: ParsedRow, format: TimestampFormat): string {
  if (r.ts === null) return r.clock ?? '';
  if (format === 'relative') return relativeTime(r.ts);
  let c = TS_CACHE.get(r);
  if (!c) {
    c = {};
    TS_CACHE.set(r, c);
  }
  let s = c[format];
  if (s === undefined) {
    s = formatTs(r.ts, format);
    c[format] = s;
  }
  return s;
}
