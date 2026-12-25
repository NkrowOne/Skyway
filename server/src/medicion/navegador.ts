/** Con qué se visita la web, siempre de una lista cerrada: nada que sirva de huella. */

export interface Equipo {
  dispositivo: 'movil' | 'tableta' | 'ordenador';
  navegador: string;
  sistema: string;
}

const primero = (tabla: readonly (readonly [RegExp, string])[], ua: string): string => tabla.find(([re]) => re.test(ua))?.[1] ?? 'Otro';

// El orden importa: casi todos dicen ser también Chrome y Safari.
const NAVEGADORES = [
  [/Instagram/, 'Instagram'],
  [/FBAN|FBAV/, 'Facebook'],
  [/Edg(e|A|iOS)?\//, 'Edge'],
  [/OPR\/|OPT\//, 'Opera'],
  [/SamsungBrowser/, 'Samsung Internet'],
  [/Firefox\/|FxiOS/, 'Firefox'],
  [/Chrome\/|CriOS/, 'Chrome'],
  [/Safari\//, 'Safari'],
] as const;

const SISTEMAS = [
  [/iPhone|iPad|iPod/, 'iOS'],
  [/Android/, 'Android'],
  [/Windows/, 'Windows'],
  [/Macintosh|Mac OS X/, 'macOS'],
  [/CrOS/, 'ChromeOS'],
  [/Linux/, 'Linux'],
] as const;

export function equipoDe(ua: string): Equipo {
  const tableta = /iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobi/.test(ua));
  return {
    dispositivo: tableta ? 'tableta' : /Mobi|iPhone|iPod/.test(ua) ? 'movil' : 'ordenador',
    navegador: primero(NAVEGADORES, ua),
    sistema: primero(SISTEMAS, ua),
  };
}

const IDIOMAS = new Set(['es', 'ca', 'gl', 'eu', 'en', 'fr', 'de', 'it', 'pt', 'nl', 'ro', 'ar', 'ru', 'uk', 'pl', 'bg', 'sv', 'no', 'da', 'fi', 'zh', 'ja']);

export function idiomaDe(l: string): string {
  const dos = l.slice(0, 2).toLowerCase();
  return IDIOMAS.has(dos) ? dos : 'otro';
}

/** El ancho de la ventana por tramos, en píxeles. */
export function pantallaDe(ancho: number): string {
  if (ancho < 480) return 'hasta 479';
  if (ancho < 768) return '480 a 767';
  if (ancho < 1024) return '768 a 1023';
  return ancho < 1440 ? '1024 a 1439' : '1440 o más';
}
