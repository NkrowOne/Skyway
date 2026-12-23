import { TimestampFormat } from './lineas';

/** Cómo prefiere ver el registro cada persona, en su navegador. */

export interface ViewPrefs {
  wrap: boolean;
  gutter: boolean;
  showTs: boolean;
  tsFormat: TimestampFormat;
}

export const PREFS_KEY = 'skyway.logs.vista';
const TS_FORMATS: readonly TimestampFormat[] = ['datetime', 'time', 'utc', 'relative'];

/**
 * La vista se recuerda en este navegador: antes cada consola nueva volvía a
 * los valores de fábrica y había que reconfigurarla cada vez. En el móvil la
 * numeración arranca apagada: la anchura es para el texto.
 */
export function isNarrow(): boolean {
  try {
    return window.matchMedia('(max-width: 639px)').matches;
  } catch {
    return false;
  }
}

export function loadPrefs(): ViewPrefs {
  const base: ViewPrefs = { wrap: true, gutter: !isNarrow(), showTs: true, tsFormat: 'datetime' };
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return base;
    const p = JSON.parse(raw) as Partial<ViewPrefs>;
    return {
      wrap: typeof p.wrap === 'boolean' ? p.wrap : base.wrap,
      gutter: typeof p.gutter === 'boolean' ? p.gutter : base.gutter,
      showTs: typeof p.showTs === 'boolean' ? p.showTs : base.showTs,
      tsFormat: TS_FORMATS.includes(p.tsFormat as TimestampFormat) ? (p.tsFormat as TimestampFormat) : base.tsFormat,
    };
  } catch {
    return base;
  }
}
