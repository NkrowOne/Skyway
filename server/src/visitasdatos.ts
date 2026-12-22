/**
 * Lo que se guarda de una visita, a partir de lo que envía un navegador: la ruta
 * sin nada que parezca un secreto, la procedencia solo como dominio y el día en
 * Madrid. Sin dependencias: lo comparten el recuento de Skyway (`visitas.ts`) y
 * el medidor (`medidor.ts`), que no puede cargar la base del panel.
 */
const MAX_RUTA = 120;
export const ORIGEN_DIRECTO = 'directo';

const DIA_MADRID = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid' });
/** El día natural en Madrid, `AAAA-MM-DD`. */
export const diaDe = (ms: number): string => DIA_MADRID.format(ms);

// «Cubot» es una marca de teléfonos, no un robot.
export const ROBOT_RE = /(?<!cu)bot\b|bot[/;_-]|crawl|spider|slurp|headless|lighthouse|pagespeed|prerender|scrap|^Nubimio-/i;
export const MOVIL_RE = /Mobi|Android|iPhone|iPad/i;
export const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

export const sinWww = (host: string): string => host.replace(/^www\./, '');

/** Las webs desde las que más se llega, con varios dominios cada una, por su nombre. */
const CONOCIDOS: readonly (readonly [RegExp, string])[] = [
  [/(^|\.)google\.[a-z.]{2,6}$|^com\.google\.android\./, 'Google'],
  [/(^|\.)bing\.com$/, 'Bing'],
  [/(^|\.)duckduckgo\.com$/, 'DuckDuckGo'],
  [/(^|\.)yahoo\.[a-z.]{2,6}$/, 'Yahoo'],
  [/(^|\.)ecosia\.org$/, 'Ecosia'],
  [/(^|\.)instagram\.com$/, 'Instagram'],
  [/(^|\.)(facebook\.com|fb\.com|fb\.me)$/, 'Facebook'],
  [/(^|\.)(whatsapp\.com|wa\.me)$/, 'WhatsApp'],
  [/(^|\.)tiktok\.com$/, 'TikTok'],
  [/(^|\.)(youtube\.com|youtu\.be)$/, 'YouTube'],
  [/(^|\.)(linkedin\.com|lnkd\.in)$|^com\.linkedin\.android$/, 'LinkedIn'],
  [/^(t\.co|x\.com|twitter\.com)$/, 'X'],
  [/(^|\.)(chatgpt\.com|openai\.com)$/, 'ChatGPT'],
];

/** De dónde llega una visita: solo el dominio (o el nombre de una web conocida). */
export function origenDe(referer: string): string {
  let host = '';
  try {
    host = new URL(referer).hostname.toLowerCase();
  } catch {
    /* sin Referer, o no es una dirección */
  }
  if (!host || !HOST_RE.test(host)) return ORIGEN_DIRECTO;
  return CONOCIDOS.find(([re]) => re.test(host))?.[1] ?? sinWww(host);
}

/**
 * ¿Parece un secreto o un dato de una persona? (un token en la ruta, un correo,
 * un número largo). Un título de artículo («como-elegir-dentista-2027») no.
 */
function reservado(tramo: string): boolean {
  if (tramo.includes('@') || /\d{6,}/.test(tramo)) return true;
  // Un código corto: mayúsculas, minúsculas y números mezclados («aB3dE5gH»).
  if (tramo.length >= 6 && /\p{Lu}/u.test(tramo) && /\p{Ll}/u.test(tramo) && /\d/.test(tramo)) return true;
  if (tramo.length < 16) return false;
  if (/^[0-9a-f-]+$/i.test(tramo) && /\d/.test(tramo)) return true;
  // Palabras en minúsculas separadas por guiones, con o sin extensión: un título.
  const titulo = tramo.replace(/\.[a-z0-9]{2,5}$/i, '').split(/[-_]+/).every((p) => /^(\p{Ll}{0,24}|\d{1,5})$/u.test(p));
  return !titulo;
}

/** La ruta tal como se guarda: sin parámetros, sin barra final, con «…» donde podría haber un secreto y con tope. */
export function rutaPublica(ruta: string): string {
  const limpia = ruta.split(/[?#;]/, 1)[0];
  const tramos = limpia.split('/').filter(Boolean).map((t) => {
    let texto = t;
    try {
      texto = decodeURIComponent(t);
    } catch {
      /* mal codificada: tal cual */
    }
    // eslint-disable-next-line no-control-regex
    texto = texto.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '');
    return reservado(texto) ? '…' : texto;
  });
  if (/^index\.html?$/i.test(tramos.at(-1) ?? '')) tramos.pop();
  const salida = `/${tramos.join('/')}`;
  return salida.length > MAX_RUTA ? `${salida.slice(0, MAX_RUTA - 1)}…` : salida;
}

/** Un texto corto que puede escribir cualquiera (una campaña, el nombre de un botón), o '' si no queda nada. */
export function textoPublico(texto: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const limpio = texto.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').trim();
  if (limpio.includes('@') || /\d{6,}/.test(limpio)) return '…';
  return limpio.slice(0, max);
}
