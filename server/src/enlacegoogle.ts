/**
 * Del enlace que un negocio copia en Google Maps al identificador de su ficha
 * (place ID), sin la API de Google: sin clave, sin coste y sin mostrar datos de
 * Google fuera de su recuadro, que es lo que limitan sus condiciones.
 */
import { config } from './config';

export const PLACE_ID_RE = /^ChIJ[A-Za-z0-9_-]{23}$/;
/** Los dos números con los que Maps nombra una ficha en sus direcciones. */
const PAR_RE = /0x([0-9a-f]{1,16}):0x([0-9a-f]{1,16})/gi;

const MAX_SALTOS = 6;
const ESPERA_MS = 6_000;
/** Entre todos los saltos: el Área de clientes espera 20 s, y detrás queda rehacer el aviso de cookies. */
let esperaTotalMs = 10_000;
/** Solo para las pruebas. */
export const usarEsperaTotal = (ms = 10_000): void => { esperaTotalMs = ms; };

/**
 * Únicos nombres a los que se conecta Skyway: el enlace lo escribe el cliente.
 * La lista es cerrada porque «google.*» incluiría dominios que no son de Google.
 */
const HOSTS = new Set([
  'maps.app.goo.gl', 'goo.gl', 'g.page', 'share.google', 'g.co',
  'google.com', 'www.google.com', 'maps.google.com', 'search.google.com', 'consent.google.com',
  'google.es', 'www.google.es', 'maps.google.es',
]);

export type FalloEnlace = 'no_es_google' | 'sin_ficha' | 'sin_respuesta';
export type ResultadoEnlace = { placeId: string } | { fallo: FalloEnlace };

/** El place ID es la pareja de números en protobuf (dos `fixed64`) y base64url. */
export function placeIdDePar(a: string, b: string): string {
  const bytes = Buffer.alloc(20);
  bytes.set([0x0a, 0x12, 0x09]);
  bytes.writeBigUInt64LE(BigInt(`0x${a}`), 3);
  bytes[11] = 0x11;
  bytes.writeBigUInt64LE(BigInt(`0x${b}`), 12);
  return bytes.toString('base64url');
}

function descodificar(texto: string): string {
  try {
    return decodeURIComponent(texto);
  } catch {
    return texto;
  }
}

/** La ficha que nombra una dirección de Google, si la lleva escrita. */
export function placeIdEnUrl(url: URL): string | null {
  // Dos vueltas: Google mete la dirección de destino, ya codificada, en `continue=`.
  const texto = descodificar(descodificar(url.href));
  // Una ruta entre dos sitios lleva varias fichas y no se sabe cuál es la suya.
  if (/\/maps\/dir\b/.test(texto)) return null;
  const directo = /[?&](?:placeid|place_id|query_place_id)=(ChIJ[A-Za-z0-9_-]{23})(?![A-Za-z0-9_-])/.exec(texto);
  if (directo) return directo[1];
  // La última: delante puede ir la ciudad en la que se hizo la búsqueda.
  const par = [...texto.matchAll(PAR_RE)].pop();
  // Sin el primer número (`0x0`), Google no da un place ID que se pueda formar.
  if (!par || /^0+$/.test(par[1]) || /^0+$/.test(par[2])) return null;
  return placeIdDePar(par[1], par[2]);
}

function direccionDeGoogle(texto: string, base?: URL): URL | null {
  try {
    const url = new URL(texto, base);
    if (url.protocol === 'http:') url.protocol = 'https:';
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    return HOSTS.has(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

let pedir: typeof fetch = (...a) => fetch(...a);
/** Solo para las pruebas: sin red. */
export function usarFetchDeEnlaces(f: typeof fetch | null): void {
  pedir = f ?? ((...a) => fetch(...a));
}

/**
 * Lee la ficha del enlace. Los cortos («maps.app.goo.gl») se siguen salto a
 * salto, mirando cada dirección antes de pedirla; el contenido no se lee nunca.
 */
export async function placeIdDeEnlace(enlace: string): Promise<ResultadoEnlace> {
  // Al compartir desde el móvil se copia a veces el nombre del negocio delante.
  const trozo = /https?:\/\/\S+/i.exec(enlace)?.[0] ?? enlace.trim();
  let url = direccionDeGoogle(/^https?:/i.test(trozo) ? trozo : `https://${trozo}`);
  if (!url) return { fallo: 'no_es_google' };
  const total = AbortSignal.timeout(esperaTotalMs);
  for (let salto = 0; salto < MAX_SALTOS; salto++) {
    const placeId = placeIdEnUrl(url);
    if (placeId) return { placeId };
    let destino: string | null;
    try {
      const res = await pedir(url, {
        redirect: 'manual',
        signal: AbortSignal.any([total, AbortSignal.timeout(ESPERA_MS)]),
        headers: { 'user-agent': `Skyway/${config.version}` },
      });
      void res.body?.cancel().catch(() => undefined);
      if (res.status >= 500 || res.status === 429) return { fallo: 'sin_respuesta' };
      destino = res.headers.get('location');
    } catch {
      return { fallo: 'sin_respuesta' };
    }
    if (!destino) return { fallo: 'sin_ficha' };
    let siguiente: URL;
    try {
      siguiente = new URL(destino, url);
    } catch {
      return { fallo: 'sin_ficha' };
    }
    // La ficha puede ir ya en la dirección, aunque a ese nombre no se le pida nada (la entrada de Google).
    if (siguiente.hostname.endsWith('.google.com')) {
      const enDestino = placeIdEnUrl(siguiente);
      if (enDestino) return { placeId: enDestino };
    }
    url = direccionDeGoogle(siguiente.href);
    if (!url) return { fallo: 'sin_ficha' };
  }
  return { fallo: 'sin_ficha' };
}
