/**
 * Redirecciones permanentes de una web estática: cada dirección de la web
 * anterior del cliente lleva a su página de la nueva (código 301), para que
 * conserve sus enlaces y su sitio en los buscadores.
 *
 * Una regla es `{ desde, hacia }`:
 * - `desde`: una dirección exacta, con parámetros o sin ellos
 *   (`/inmuebles.asp?categoria=1`), o una carpeta entera (`/productos/*`).
 * - `hacia`: siempre una ruta de la misma web, con ancla opcional (`/#contacto`).
 *
 * Manda la más concreta: con parámetros, exacta, carpeta (antes la más larga).
 * No distinguen mayúsculas, como los servidores de los que vienen muchas de
 * estas direcciones. Los parámetros pueden llegar en otro orden y con otros
 * añadidos (los de una campaña).
 *
 * Dos garantías, y las dos se comprueban al publicar, con los archivos delante:
 * - Una redirección nunca tapa un archivo: nginx mira antes los archivos.
 * - Sin cadenas ni ciclos: el destino tiene que ser una página que exista. Lo
 *   que existe se sirve, así que ninguna regla vuelve a actuar sobre él. La
 *   regla sin página de destino no se publica, y el registro lo dice.
 *
 * Nada de lo que escribe una persona llega tal cual a la configuración de
 * nginx: el origen sale como una expresión regular en la que todo lo que no es
 * una letra o un número va en hexadecimal, y el destino, codificado por ciento.
 */
import fs from 'fs';
import path from 'path';

export interface Redireccion {
  desde: string;
  hacia: string;
}

export const MAX_REDIRECCIONES = 200;
const MAX_LARGO = 500;
const MAX_PARAMETROS = 5;
/**
 * nginx no arranca con un parámetro de más de 4.096 caracteres, y lo escrito
 * crece al codificarlo: un guion ocupa 19 en el patrón. Se mide lo codificado.
 */
const MAX_CODIFICADO = 4000;

export class RedireccionError extends Error {}

type Par = readonly [clave: string, valor: string | null];
interface Origen {
  ruta: string;
  carpeta: boolean;
  parametros: Par[];
}

/** Descodifica `%xx`. Una web antigua puede llevarlas en Latin-1 (`%F1` = ñ), que no es UTF-8 válido. */
function descodificar(texto: string): string {
  if (/%(?![0-9a-f]{2})/i.test(texto)) throw new RedireccionError('tiene un «%» sin su código');
  try {
    return decodeURIComponent(texto);
  } catch {
    return texto.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  }
}

/** Forma legible y estable: solo se codifica lo que cambiaría el significado al volver a leerla. */
const legible = (texto: string, reservados: RegExp): string => texto.replace(reservados, (c) => encodeURIComponent(c).replace('*', '%2A'));
const rutaLegible = (ruta: string): string => legible(ruta, /[%?#*]/g);
const parLegible = ([k, v]: Par): string => legible(k, /[%?#*&=+]/g) + (v === null ? '' : `=${legible(v, /[%?#*&=+]/g)}`);

function comprobarRuta(ruta: string): void {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\\\ufffd]/.test(ruta) || /[\ud800-\udfff]/.test(ruta.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ''))) {
    throw new RedireccionError('tiene caracteres que no valen en una dirección');
  }
  if (ruta.includes('//')) throw new RedireccionError('tiene dos barras seguidas');
  // Lo oculto nunca se sirve, y «..» no es una dirección.
  if (ruta.split('/').some((s) => s.startsWith('.'))) throw new RedireccionError('tiene una parte que empieza por punto');
}

function leerOrigen(texto: string): Origen {
  if (texto.length > MAX_LARGO) throw new RedireccionError(`supera los ${MAX_LARGO} caracteres`);
  if (!texto.startsWith('/')) throw new RedireccionError('tiene que empezar por «/»');
  if (texto.includes('#')) throw new RedireccionError('no puede llevar «#»: el navegador no lo envía');
  const corte = texto.indexOf('?');
  let bruta = corte < 0 ? texto : texto.slice(0, corte);
  const consulta = corte < 0 ? '' : texto.slice(corte + 1);
  const carpeta = bruta.endsWith('/*');
  if (carpeta) bruta = bruta.slice(0, -2);
  if (bruta.includes('*')) throw new RedireccionError('solo admite «*» al final, como «/productos/*»');
  const ruta = descodificar(bruta);
  comprobarRuta(ruta);
  if (carpeta && ruta === '') throw new RedireccionError('no puede cubrir la web entera: cada dirección lleva a su página');
  if (carpeta && ruta.endsWith('/')) throw new RedireccionError('tiene dos barras seguidas');
  if (carpeta && corte >= 0) throw new RedireccionError('no puede ser una carpeta y llevar parámetros');
  if (ruta === '/') throw new RedireccionError('no puede ser la portada');
  if (corte >= 0 && !consulta) throw new RedireccionError('tiene un «?» sin parámetros');
  const parametros = consulta === '' ? [] : consulta.split('&').filter(Boolean).map((p): Par => {
    const i = p.indexOf('=');
    const leer = (s: string) => {
      const t = descodificar(s.replace(/\+/g, ' '));
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f-\u009f]/.test(t)) throw new RedireccionError('tiene caracteres que no valen en una dirección');
      return t;
    };
    const clave = leer(i < 0 ? p : p.slice(0, i));
    if (!clave) throw new RedireccionError('tiene un parámetro sin nombre');
    return [clave, i < 0 ? null : leer(p.slice(i + 1))];
  });
  if (corte >= 0 && parametros.length === 0) throw new RedireccionError('tiene un «?» sin parámetros');
  if (parametros.length > MAX_PARAMETROS) throw new RedireccionError(`tiene más de ${MAX_PARAMETROS} parámetros`);
  return { ruta, carpeta, parametros: parametros.sort((a, b) => (parLegible(a) < parLegible(b) ? -1 : 1)) };
}

const escribirOrigen = (o: Origen): string =>
  rutaLegible(o.ruta) + (o.carpeta ? '/*' : '') + (o.parametros.length > 0 ? `?${o.parametros.map(parLegible).join('&')}` : '');

function leerDestino(texto: string): { ruta: string; ancla: string } {
  if (texto.length > MAX_LARGO) throw new RedireccionError(`supera los ${MAX_LARGO} caracteres`);
  // «//otra.web» sería otra web para el navegador.
  if (!texto.startsWith('/') || texto.startsWith('//')) throw new RedireccionError('tiene que ser una ruta de la misma web, como «/productos.html»');
  if (texto.includes('?') || texto.includes('*')) throw new RedireccionError('no puede llevar «?» ni «*»');
  const [bruta, ancla = '', ...sobra] = texto.split('#');
  if (sobra.length > 0 || !/^[A-Za-z0-9_-]{0,80}$/.test(ancla)) throw new RedireccionError('tiene un ancla que no vale');
  const ruta = descodificar(bruta);
  comprobarRuta(ruta);
  return { ruta, ancla };
}

const DEMASIADO_LARGA = 'es demasiado larga para el servidor web';

/** Valor de `Location`: la ruta codificada por ciento, con su ancla. */
const destinoCodificado = (ruta: string, ancla: string): string =>
  ruta.split('/').map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join('/') + (ancla ? `#${ancla}` : '');

/** Compara direcciones como nginx: sin distinguir mayúsculas de la «A» a la «Z». */
const plana = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * Valida una lista y la deja en su forma estable. Lanza `RedireccionError` con
 * la regla que falla. Volver a normalizar lo normalizado no cambia nada.
 */
export function normalizarRedirecciones(lista: readonly Redireccion[]): Redireccion[] {
  if (lista.length > MAX_REDIRECCIONES) throw new RedireccionError(`Una web admite hasta ${MAX_REDIRECCIONES} redirecciones.`);
  const vistas = new Set<string>();
  const salida = lista.map((r, i): Redireccion => {
    const donde = (campo: string, texto: string, err: unknown): never => {
      if (!(err instanceof RedireccionError)) throw err;
      throw new RedireccionError(`Regla ${i + 1}: la dirección ${campo} «${texto.slice(0, 80)}» ${err.message}.`);
    };
    let desde = '';
    let hacia = '';
    try {
      const origen = leerOrigen(r.desde.trim());
      desde = escribirOrigen(origen);
      if (patronDe(origen).length > MAX_CODIFICADO) throw new RedireccionError(DEMASIADO_LARGA);
    } catch (err) {
      donde('antigua', r.desde, err);
    }
    try {
      const d = leerDestino(r.hacia.trim());
      hacia = rutaLegible(d.ruta) + (d.ancla ? `#${d.ancla}` : '');
      if (destinoCodificado(d.ruta, d.ancla).length > MAX_CODIFICADO) throw new RedireccionError(DEMASIADO_LARGA);
    } catch (err) {
      donde('nueva', r.hacia, err);
    }
    if (vistas.has(plana(desde))) throw new RedireccionError(`Regla ${i + 1}: la dirección antigua «${desde.slice(0, 80)}» está repetida.`);
    vistas.add(plana(desde));
    return { desde, hacia };
  });
  const origenes = new Set(salida.map((r) => r.desde));
  salida.forEach((r, i) => {
    if (origenes.has(r.hacia.split('#')[0])) {
      throw new RedireccionError(`Regla ${i + 1}: la dirección nueva «${r.hacia.slice(0, 80)}» es a su vez la dirección antigua de otra regla. Indica el destino final.`);
    }
  });
  return salida;
}

/** Lo guardado, vuelto a comprobar. Una lista que no valiera se queda sin efecto: nunca llega a nginx. */
export function redireccionesGuardadas(lista: unknown): Redireccion[] {
  if (!Array.isArray(lista)) return [];
  try {
    return normalizarRedirecciones(lista.map((r) => ({ desde: String(r?.desde ?? ''), hacia: String(r?.hacia ?? '') })));
  } catch {
    return [];
  }
}

// ---------- con los archivos delante ----------

function estado(p: string): fs.Stats | undefined {
  try {
    return fs.statSync(p, { throwIfNoEntry: false });
  } catch {
    return undefined; // un nombre más largo de lo que admite el disco no existe
  }
}
const esFichero = (p: string): boolean => estado(p)?.isFile() ?? false;
const esCarpeta = (p: string): boolean => estado(p)?.isDirectory() ?? false;

/** La dirección con la que nginx sirve esa ruta sin más saltos, o null si no hay página. */
function paginaServida(sitio: string, ruta: string, cleanUrls: boolean, indicePropio: string | null): string | null {
  const local = path.join(sitio, ...ruta.split('/').filter(Boolean));
  const carpeta = ruta.endsWith('/');
  if (!carpeta && esFichero(local)) return ruta;
  if (esCarpeta(local)) {
    const indices = ['index.html', 'index.htm', ...(indicePropio ? [indicePropio] : [])];
    // A una carpeta se llega con la barra final: sin ella nginx haría otra redirección.
    return indices.some((f) => esFichero(path.join(local, f))) ? (carpeta ? ruta : `${ruta}/`) : null;
  }
  return !carpeta && cleanUrls && esFichero(`${local}.html`) ? ruta : null;
}

export interface ReglasPublicadas {
  /** Listas para `confServidor`, en el orden en que se prueban. */
  reglas: ReglaNginx[];
  avisos: string[];
}

/** Las reglas que se pueden publicar con estos archivos, y por qué se quedan fuera las demás. */
export function reglasPublicables(lista: readonly Redireccion[], sitio: string, opciones: { cleanUrls: boolean; indicePropio: string | null }): ReglasPublicadas {
  const avisos: string[] = [];
  const validas: { origen: Origen; destino: string }[] = [];
  for (const r of lista) {
    const origen = leerOrigen(r.desde);
    const { ruta, ancla } = leerDestino(r.hacia);
    const servida = paginaServida(sitio, ruta, opciones.cleanUrls, opciones.indicePropio);
    if (!servida) {
      avisos.push(`Redirección sin publicar: «${r.desde}» lleva a «${r.hacia}», que no existe en la web.`);
      continue;
    }
    if (!origen.carpeta && paginaServida(sitio, origen.ruta, opciones.cleanUrls, opciones.indicePropio)) {
      avisos.push(`Redirección sin efecto: «${r.desde}» existe en la web y se muestra su página.`);
      continue;
    }
    const destino = destinoCodificado(servida, ancla);
    // Una regla que nginx no pudiera leer dejaría la web entera sin arrancar.
    if (Math.max(patronDe(origen).length, destino.length) > MAX_CODIFICADO) {
      avisos.push(`Redirección sin publicar: «${r.desde.slice(0, 80)}» ${DEMASIADO_LARGA}.`);
      continue;
    }
    validas.push({ origen, destino });
  }
  const peso = (o: Origen): number => (o.parametros.length > 0 ? 0 : o.carpeta ? 2 : 1);
  validas.sort(
    (a, b) => peso(a.origen) - peso(b.origen) || b.origen.parametros.length - a.origen.parametros.length || b.origen.ruta.length - a.origen.ruta.length,
  );
  return { reglas: validas.map((v) => ({ patron: patronDe(v.origen), destino: v.destino })), avisos };
}

// ---------- nginx ----------

export interface ReglaNginx {
  /** Expresión regular sobre `$uri?$args`. Solo ASCII, sin comillas, llaves, `;` ni espacios. */
  patron: string;
  /** Valor de `Location`: ruta codificada por ciento, con ancla opcional. */
  destino: string;
}

const hex = (n: number): string => n.toString(16).toUpperCase().padStart(2, '0');
const enLatin1 = (c: string): number | null => (c.length === 1 && c.charCodeAt(0) >= 0xa0 && c.charCodeAt(0) <= 0xff ? c.charCodeAt(0) : null);

/** Un carácter tal y como está en `$uri`, ya descodificado: en UTF-8 o, si cabe, en Latin-1. */
function enRuta(c: string): string {
  if (/[A-Za-z0-9/]/.test(c)) return c;
  const utf8 = [...Buffer.from(c, 'utf8')].map((b) => `\\x${hex(b)}`).join('');
  const l1 = enLatin1(c);
  return l1 === null ? utf8 : `(?:${utf8}|\\x${hex(l1)})`;
}

/** Un carácter en `$args`, que llega como lo envía el navegador: tal cual o codificado. */
function enConsulta(c: string): string {
  if (/[A-Za-z0-9]/.test(c)) return c;
  const bytes = [...Buffer.from(c, 'utf8')];
  const formas = [bytes.map((b) => `(?:\\x${hex(b)}|\\x25${hex(b)})`).join('')];
  const l1 = enLatin1(c);
  if (l1 !== null) formas.push(`\\x${hex(l1)}`, `\\x25${hex(l1)}`);
  if (c === ' ') formas.push('\\x2B');
  return `(?:${formas.join('|')})`;
}

const cada = (texto: string, f: (c: string) => string): string => Array.from(texto, f).join('');

function patronDe(o: Origen): string {
  // Con la barra final y sin ella es la misma dirección.
  const ruta = cada(o.ruta.replace(/\/$/, ''), enRuta);
  if (o.carpeta) return `^${ruta}[/\\x3F]`;
  // Cada parámetro se busca entero, en cualquier posición: `categoria=1` no vale para `categoria=10`.
  const parametros = o.parametros.map(([k, v]) => `(?=(?:[^\\x26]*\\x26)*${cada(k, enConsulta)}${v === null ? '' : `=${cada(v, enConsulta)}`}(?:\\x26|$))`);
  return `^${ruta}/?\\x3F${parametros.join('')}`;
}

/** Última comprobación antes de escribir: solo pasa lo que genera este módulo. */
function seguraParaNginx(r: ReglaNginx): boolean {
  return /^\^(?:\\x[0-9A-F]{2}|[A-Za-z0-9/()?:|=*^$[\]])+$/.test(r.patron) && !/\$[^)]/.test(r.patron) && /^\/(?!\/)[A-Za-z0-9/_.~%-]*(?:#[A-Za-z0-9_-]+)?$/.test(r.destino);
}

/** Bloque `map` que da el destino de la petición, o vacío si ninguna regla la cubre. */
export function mapaRedirecciones(reglas: readonly ReglaNginx[]): string[] {
  const seguras = reglas.filter(seguraParaNginx);
  if (seguras.length !== reglas.length) throw new Error('Una redirección no se puede escribir en la configuración del servidor web.');
  return [
    '# Direcciones de la web anterior. Gana la primera que coincide.',
    'map "$uri?$args" $skyway_redireccion {',
    '    default "";',
    ...seguras.map((r) => `    "~*${r.patron}" "${r.destino}";`),
    '}',
    '',
  ];
}

/** CSV para entregar al cliente o a su nuevo proveedor. */
export function redireccionesCsv(lista: readonly Redireccion[]): string {
  const campo = (s: string) => `"${s.replace(/"/g, '""')}"`;
  return `\ufeff${[['direccion_antigua', 'direccion_nueva', 'codigo'], ...lista.map((r) => [r.desde, r.hacia, '301'])].map((f) => f.map(campo).join(';')).join('\r\n')}\r\n`;
}
