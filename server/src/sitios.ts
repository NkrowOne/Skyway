import { AsyncLocalStorage } from 'async_hooks';
import { createHash, randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { finished, PassThrough, Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { config } from './config';
import { insideDir } from './paths';
import { fmtBytesEs } from './util';
import { ErrorZip, escribirZip, leerEntradaZip, leerIndiceZip } from './zip';

/**
 * Almacén en disco del contenido de las webs estáticas que se suben a Skyway
 * (`<datos>/sites/<servicio>/www`).
 *
 * Es la copia de trabajo de la web: lo que se sube desde el panel, con las
 * credenciales de la web (WebDAV, ZIP) o por la API se escribe aquí, y cada
 * publicación construye una imagen con una copia de esta carpeta (ver
 * `webestatica.ts`). Nada de lo que hay aquí se ejecuta ni se sirve
 * directamente: son ficheros que se listan, se leen y se copian.
 *
 * Todas las rutas llegan de fuera (nombres de fichero, entradas de un ZIP,
 * URLs de WebDAV): pasan por `normalizarRuta`, que las deja relativas y sin
 * `..`, y por `absoluta`, que comprueba que el resultado sigue dentro de la
 * carpeta de la web. El almacén nunca crea enlaces simbólicos y al recorrerlo
 * se ignora todo lo que no sea un fichero o una carpeta normales.
 */

/** Tope por archivo: el mismo que el explorador de archivos de los contenedores. */
export const MAX_BYTES_ARCHIVO = 100 * 1024 * 1024;
/** Tope de un ZIP subido (comprimido). */
export const MAX_BYTES_ZIP = 300 * 1024 * 1024;
/** Tamaño máximo de una web cuando el servicio no tiene cuota de disco propia. */
export const MAX_BYTES_SITIO = 1024 * 1024 * 1024;
/** Archivos y carpetas por web: más allá, el listado y cada publicación dejan de ser ágiles. */
export const MAX_ARCHIVOS_SITIO = 20_000;
/** Niveles de una ruta: sin tope, un ZIP de pocos KB crea millones de carpetas. */
export const MAX_PROFUNDIDAD = 20;
/** Descargas en ZIP que una cuenta puede tener en marcha a la vez. */
export const MAX_DESCARGAS_A_LA_VEZ = 2;
/** ZIP que una web puede estar recibiendo o extrayendo a la vez. */
const MAX_ZIP_A_LA_VEZ = 2;
/** Espacio que se deja libre en el disco del servidor. */
const RESERVA_DISCO = 1024 * 1024 * 1024;
/** Cada cuánto, mientras llega un archivo, se vuelve a mirar el disco. */
const TRAMO_DISCO = 8 * 1024 * 1024;

const ID_SERVICIO = /^svc_[0-9a-f]{16}$/;

/** Restos del sistema de quien sube: no son parte de la web y no se guardan. */
const BASURA = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

/** Fallo del almacén que se le cuenta al usuario, con el código HTTP que le corresponde. */
export class ErrorSitio extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface ArchivoSitio {
  /** Ruta relativa a la raíz de la web, con `/`. */
  path: string;
  size: number;
  mtime: number;
}

export interface EntradaCarpeta {
  name: string;
  type: 'file' | 'dir';
  size: number;
  mtime: number;
}

export interface ResumenSitio {
  bytes: number;
  files: number;
  folders: number;
}

function carpetaSitios(): string {
  return path.join(config.dataDir, 'sites');
}

function carpetaServicio(serviceId: string): string {
  if (!ID_SERVICIO.test(serviceId)) throw new ErrorSitio('Servicio no válido');
  return path.join(carpetaSitios(), serviceId);
}

/** Carpeta con el contenido de la web. */
export function carpetaContenido(serviceId: string): string {
  return path.join(carpetaServicio(serviceId), 'www');
}

function carpetaTemporal(serviceId: string): string {
  return path.join(carpetaServicio(serviceId), 'tmp');
}

/** ¿Es un resto del sistema operativo que no forma parte de la web? */
export function esBasura(ruta: string): boolean {
  const partes = ruta.split('/');
  if (partes[0] === '__MACOSX') return true;
  const nombre = partes[partes.length - 1].toLowerCase();
  return BASURA.has(nombre) || nombre.startsWith('._');
}

/**
 * Ruta relativa a la raíz de la web, con `/`, sin `.` ni segmentos vacíos y en
 * NFC (macOS envía los nombres descompuestos, y un enlace a `café.html` escrito
 * en el HTML no coincidiría con el fichero). La raíz es la cadena vacía. Un
 * `..`, un carácter de control o un segmento demasiado largo se rechazan: no se
 * «arreglan», porque lo que quedara no sería lo que se pidió.
 */
export function normalizarRuta(raw: unknown): string {
  if (typeof raw !== 'string') throw new ErrorSitio('Ruta no válida');
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new ErrorSitio('La ruta contiene caracteres no válidos.');
  const partes = raw
    .normalize('NFC')
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s !== '' && s !== '.');
  for (const parte of partes) {
    if (parte === '..') throw new ErrorSitio('La ruta no puede contener «..».');
    if (Buffer.byteLength(parte) > 255) throw new ErrorSitio('Un nombre de archivo o carpeta admite hasta 255 bytes.');
  }
  if (partes.length > MAX_PROFUNDIDAD) {
    throw new ErrorSitio(`Hay demasiadas carpetas unas dentro de otras: se admiten hasta ${MAX_PROFUNDIDAD} niveles.`, 413);
  }
  const ruta = partes.join('/');
  if (Buffer.byteLength(ruta) > 1024) throw new ErrorSitio('La ruta es demasiado larga.');
  return ruta;
}

function absoluta(serviceId: string, rel: string): string {
  const raiz = carpetaContenido(serviceId);
  const destino = path.join(raiz, ...rel.split('/').filter(Boolean));
  if (!insideDir(raiz, destino)) throw new ErrorSitio('Ruta no válida');
  return destino;
}

function noExiste(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// ---------- turnos y disco ----------

interface Turno {
  activo: boolean;
}
const enTurno = new AsyncLocalStorage<Map<string, Turno>>();
const colas = new Map<string, Promise<void>>();

/**
 * Un cambio cada vez en cada web: entre comprobar el espacio y escribir no se
 * cuela otro. Quien ya tiene el turno puede volver a pedirlo (una tanda que,
 * por dentro, escribe archivo a archivo).
 */
export async function conTurno<T>(serviceId: string, hacer: () => Promise<T>): Promise<T> {
  const tengo = enTurno.getStore();
  if (tengo?.get(serviceId)?.activo) return hacer();
  const anterior = colas.get(serviceId) ?? Promise.resolve();
  let soltar!: () => void;
  const cola = anterior.then(() => new Promise<void>((ok) => (soltar = ok)));
  colas.set(serviceId, cola);
  await anterior;
  const turno: Turno = { activo: true };
  try {
    return await enTurno.run(new Map([...(tengo ?? []), [serviceId, turno]]), hacer);
  } finally {
    turno.activo = false;
    soltar();
    if (colas.get(serviceId) === cola) colas.delete(serviceId);
  }
}

export function reservaDisco(): number {
  return Number(process.env.SKYWAY_COPIAS_RESERVA) || RESERVA_DISCO;
}

/** Antes de escribir: que quepa y quede sitio para lo demás del servidor. */
async function exigirDisco(bytes: number): Promise<void> {
  await fs.promises.mkdir(config.dataDir, { recursive: true });
  const disco = await fs.promises.statfs(config.dataDir);
  if (disco.bavail * disco.bsize < bytes + reservaDisco()) {
    throw new ErrorSitio('El servidor no tiene espacio suficiente en este momento. Avísanos desde «Ayuda».', 503);
  }
}

/** Cuenta los bytes que pasan, aplica el tope y vigila el disco cada pocos megas. */
function contador(tope: (total: number) => ErrorSitio | null, vigilar = true): Transform {
  let total = 0;
  let mirado = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      total += chunk.length;
      const fallo = tope(total);
      if (fallo) return cb(fallo);
      if (!vigilar || total - mirado < TRAMO_DISCO) return cb(null, chunk);
      mirado = total;
      exigirDisco(0).then(() => cb(null, chunk), cb);
    },
  });
}

/**
 * Guarda en `destino` lo que llega, contando. Si se rechaza a medias, lo que
 * falta se lee y se descarta: cerrar la petición dejaría a quien sube sin la
 * respuesta que dice por qué.
 */
async function recibir(origen: Readable, cuenta: Transform, destino: string): Promise<void> {
  const paso = new PassThrough();
  const dejarDeVigilar = finished(origen, (err) => {
    if (err) paso.destroy(err);
  });
  origen.pipe(paso);
  try {
    await pipeline(paso, cuenta, fs.createWriteStream(destino));
  } finally {
    dejarDeVigilar();
    origen.unpipe(paso);
    origen.resume();
  }
}

// ---------- resumen (bytes, archivos y carpetas) ----------

/**
 * Bytes y archivos por web, en memoria. Cada subida comprueba la cuota, y una
 * tanda de quinientos archivos no puede recorrer el disco quinientas veces: se
 * recorre una vez y se ajusta con cada escritura. Cualquier operación que no
 * sepa decir cuánto ha cambiado (borrar una carpeta, importar un ZIP) lo
 * invalida y la siguiente lectura vuelve a contar.
 */
const resumenes = new Map<string, ResumenSitio>();

function ajustarResumen(serviceId: string, bytes: number, files: number, folders = 0): void {
  const r = resumenes.get(serviceId);
  if (r) {
    resumenes.set(serviceId, {
      bytes: Math.max(0, r.bytes + bytes),
      files: Math.max(0, r.files + files),
      folders: Math.max(0, r.folders + folders),
    });
  }
}

/** Que quepan `nuevas` entradas (archivos o carpetas) más. */
function exigirHueco(resumen: ResumenSitio, nuevas: number): void {
  if (nuevas > 0 && resumen.files + resumen.folders + nuevas > MAX_ARCHIVOS_SITIO) {
    throw new ErrorSitio(`La web ha alcanzado el máximo de ${MAX_ARCHIVOS_SITIO} archivos y carpetas.`, 413);
  }
}

/** Cuántas carpetas habrá que crear para que exista `rel`. */
async function carpetasQueFaltan(serviceId: string, rel: string): Promise<number> {
  const partes = rel.split('/').slice(0, -1);
  let faltan = 0;
  for (let i = partes.length; i > 0; i--) {
    if (await infoRuta(serviceId, partes.slice(0, i).join('/'))) break;
    faltan += 1;
  }
  return faltan;
}

/** Olvida el resumen guardado (pruebas, y operaciones que no saben cuánto cambian). */
export function invalidarResumen(serviceId: string): void {
  resumenes.delete(serviceId);
}

async function recorrer(
  raiz: string,
  visitar: (rel: string, st: fs.Stats, esCarpeta: boolean) => void,
): Promise<void> {
  const pendientes: string[] = [''];
  while (pendientes.length > 0) {
    const rel = pendientes.pop()!;
    let entradas: fs.Dirent[];
    try {
      entradas = await fs.promises.readdir(path.join(raiz, rel), { withFileTypes: true });
    } catch (err) {
      if (noExiste(err)) continue;
      throw err;
    }
    for (const entrada of entradas) {
      const hijo = rel ? `${rel}/${entrada.name}` : entrada.name;
      // Ni enlaces ni dispositivos: el almacén no los crea, y seguir uno sería salir de la web.
      if (!entrada.isFile() && !entrada.isDirectory()) continue;
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(path.join(raiz, hijo));
      } catch (err) {
        if (noExiste(err)) continue;
        throw err;
      }
      visitar(hijo, st, entrada.isDirectory());
      if (entrada.isDirectory()) pendientes.push(hijo);
    }
  }
}

/** Todos los archivos de la web, ordenados por ruta, y sus carpetas (también las vacías). */
export async function listarSitio(serviceId: string): Promise<{ files: ArchivoSitio[]; dirs: string[]; bytes: number }> {
  const files: ArchivoSitio[] = [];
  const dirs: string[] = [];
  let bytes = 0;
  await recorrer(carpetaContenido(serviceId), (rel, st, esCarpeta) => {
    if (esCarpeta) {
      dirs.push(rel);
      return;
    }
    files.push({ path: rel, size: st.size, mtime: Math.round(st.mtimeMs) });
    bytes += st.size;
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  dirs.sort();
  resumenes.set(serviceId, { bytes, files: files.length, folders: dirs.length });
  return { files, dirs, bytes };
}

export async function resumenSitio(serviceId: string): Promise<ResumenSitio> {
  const guardado = resumenes.get(serviceId);
  if (guardado) return guardado;
  const { files, dirs, bytes } = await listarSitio(serviceId);
  return { bytes, files: files.length, folders: dirs.length };
}

/**
 * Huella del contenido: rutas, tamaños y fechas, sin leer los ficheros. Dos
 * publicaciones con la misma huella construirían la misma imagen, así que la
 * segunda reutiliza la primera.
 */
export async function huellaSitio(serviceId: string): Promise<string> {
  const { files, dirs } = await listarSitio(serviceId);
  const h = createHash('sha256');
  for (const f of files) h.update(`${f.path}\0${f.size}\0${f.mtime}\n`);
  // Las carpetas vacías no cambian lo que se sirve, pero sí lo que se copia.
  h.update(`\n${dirs.length}`);
  return h.digest('hex');
}

// ---------- lectura ----------

export async function infoRuta(serviceId: string, rel: string): Promise<EntradaCarpeta | null> {
  try {
    const st = await fs.promises.lstat(absoluta(serviceId, rel));
    if (!st.isFile() && !st.isDirectory()) return null;
    return {
      name: rel.split('/').pop() ?? '',
      type: st.isDirectory() ? 'dir' : 'file',
      size: st.isDirectory() ? 0 : st.size,
      mtime: Math.round(st.mtimeMs),
    };
  } catch (err) {
    if (noExiste(err)) return null;
    throw err;
  }
}

/** Hijos directos de una carpeta (la raíz, aunque aún no exista en disco, está vacía). */
export async function listarCarpeta(serviceId: string, rel: string): Promise<EntradaCarpeta[]> {
  const dir = absoluta(serviceId, rel);
  let entradas: fs.Dirent[];
  try {
    entradas = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (noExiste(err)) {
      if (rel === '') return [];
      throw new ErrorSitio('La carpeta no existe.', 404);
    }
    throw err;
  }
  const out: EntradaCarpeta[] = [];
  for (const entrada of entradas) {
    if (!entrada.isFile() && !entrada.isDirectory()) continue;
    try {
      const st = await fs.promises.lstat(path.join(dir, entrada.name));
      out.push({
        name: entrada.name,
        type: entrada.isDirectory() ? 'dir' : 'file',
        size: entrada.isDirectory() ? 0 : st.size,
        mtime: Math.round(st.mtimeMs),
      });
    } catch (err) {
      if (!noExiste(err)) throw err;
    }
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Flujo de lectura de un archivo de la web (con su tamaño y fecha). */
export async function abrirArchivo(
  serviceId: string,
  rel: string,
): Promise<{ stream: fs.ReadStream; size: number; mtime: number }> {
  const info = await infoRuta(serviceId, rel);
  if (!info || info.type !== 'file') throw new ErrorSitio('El archivo no existe.', 404);
  return { stream: fs.createReadStream(absoluta(serviceId, rel)), size: info.size, mtime: info.mtime };
}

export async function leerArchivo(serviceId: string, rel: string, maxBytes: number): Promise<Buffer> {
  const info = await infoRuta(serviceId, rel);
  if (!info || info.type !== 'file') throw new ErrorSitio('El archivo no existe.', 404);
  if (info.size > maxBytes) throw new ErrorSitio(`El archivo supera ${fmtBytesEs(maxBytes)}.`, 413);
  return fs.promises.readFile(absoluta(serviceId, rel));
}

// ---------- escritura ----------

async function temporal(serviceId: string): Promise<string> {
  const dir = carpetaTemporal(serviceId);
  await fs.promises.mkdir(dir, { recursive: true });
  return path.join(dir, randomBytes(8).toString('hex'));
}

async function crearPadres(serviceId: string, rel: string): Promise<void> {
  const padre = path.dirname(absoluta(serviceId, rel));
  try {
    await fs.promises.mkdir(padre, { recursive: true });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'ENOTDIR' || code === 'EEXIST') {
      throw new ErrorSitio('Una de las carpetas de la ruta ya existe como archivo: elimínalo o utiliza otro nombre.', 409);
    }
    throw err;
  }
}

export interface LimitesEscritura {
  /** Tamaño máximo de la web completa. */
  bytesSitio: number;
  /** Tamaño máximo de este archivo; por defecto, `MAX_BYTES_ARCHIVO`. */
  bytesArchivo?: number;
  /** Solo para devolver a su sitio lo que ya estaba: no puede fallar por falta de disco. */
  sinReserva?: boolean;
}

/** Lo que está llegando ahora mismo a cada web y aún no está en ella. */
interface Vuelo {
  rel: string;
  bytes: number;
  /** Lo que ocupa el archivo al que sustituirá. */
  margen: number;
}
const vuelos = new Map<string, Set<Vuelo>>();

/** Lo que añaden las demás subidas en marcha. */
function enVuelo(serviceId: string, menos: Vuelo): number {
  let total = 0;
  for (const v of vuelos.get(serviceId) ?? []) if (v !== menos) total += Math.max(0, v.bytes - v.margen);
  return total;
}

/**
 * Guarda un archivo. Se escribe en un temporal y se renombra al final: quien
 * lea la carpeta (una publicación en curso) ve el archivo anterior o el nuevo,
 * nunca medio archivo, y una subida cortada no deja nada.
 *
 * Mientras llega, cuenta para el tope de la web junto con las demás subidas en
 * marcha; al colocarlo se vuelve a comprobar, ya con el turno de la web.
 */
export async function escribirArchivo(
  serviceId: string,
  rel: string,
  origen: Readable | Buffer,
  limites: LimitesEscritura,
): Promise<{ created: boolean; size: number }> {
  if (rel === '') throw new ErrorSitio('Indica el nombre del archivo.');
  const previo = await infoRuta(serviceId, rel);
  if (previo?.type === 'dir') throw new ErrorSitio('Ya existe una carpeta con ese nombre.', 409);
  const inicial = await resumenSitio(serviceId);
  if (!previo) exigirHueco(inicial, 1);
  const porArchivo = limites.bytesArchivo ?? MAX_BYTES_ARCHIVO;
  const sinEspacio = () => new ErrorSitio(`No queda espacio: la web admite hasta ${fmtBytesEs(limites.bytesSitio)}.`, 413);

  const otros = vuelos.get(serviceId) ?? new Set<Vuelo>();
  vuelos.set(serviceId, otros);
  // El hueco del archivo anterior lo usa una sola subida: varias a la vez sobre la misma ruta no se lo reparten.
  const vuelo: Vuelo = { rel, bytes: 0, margen: [...otros].some((v) => v.rel === rel) ? 0 : (previo?.size ?? 0) };
  otros.add(vuelo);
  let tmp: string | null = null;
  let size = 0;
  const tope = (total: number): ErrorSitio | null => {
    size = vuelo.bytes = total;
    if (total > porArchivo) return new ErrorSitio(`El archivo supera el máximo de ${fmtBytesEs(porArchivo)}.`, 413);
    const guardado = resumenes.get(serviceId)?.bytes ?? inicial.bytes;
    const libre = limites.bytesSitio - guardado - enVuelo(serviceId, vuelo) + vuelo.margen;
    return total > Math.max(0, libre) ? sinEspacio() : null;
  };
  try {
    tmp = await temporal(serviceId);
    if (!limites.sinReserva) await exigirDisco(Buffer.isBuffer(origen) ? origen.length : 0);
    if (Buffer.isBuffer(origen)) {
      const fallo = tope(origen.length);
      if (fallo) throw fallo;
      await fs.promises.writeFile(tmp, origen);
    } else {
      await recibir(origen, contador(tope, !limites.sinReserva), tmp);
    }
    const recibido = tmp;
    return await conTurno(serviceId, async () => {
      // Mientras llegaba, la web ha podido cambiar.
      const antes = await infoRuta(serviceId, rel);
      if (antes?.type === 'dir') throw new ErrorSitio('Ya existe una carpeta con ese nombre.', 409);
      const ahora = await resumenSitio(serviceId);
      if (size > Math.max(0, limites.bytesSitio - ahora.bytes + (antes?.size ?? 0))) throw sinEspacio();
      const carpetas = await carpetasQueFaltan(serviceId, rel);
      exigirHueco(ahora, carpetas + (antes ? 0 : 1));
      await crearPadres(serviceId, rel);
      await fs.promises.rename(recibido, absoluta(serviceId, rel));
      ajustarResumen(serviceId, size - (antes?.size ?? 0), antes ? 0 : 1, carpetas);
      return { created: !antes, size };
    });
  } catch (err) {
    if (!Buffer.isBuffer(origen)) origen.resume();
    throw err;
  } finally {
    otros.delete(vuelo);
    if (otros.size === 0) vuelos.delete(serviceId);
    if (tmp) await fs.promises.rm(tmp, { force: true });
  }
}

export async function crearCarpeta(serviceId: string, rel: string): Promise<boolean> {
  if (rel === '') return false;
  return conTurno(serviceId, async () => {
    const previo = await infoRuta(serviceId, rel);
    if (previo?.type === 'file') throw new ErrorSitio('Ya existe un archivo con ese nombre.', 409);
    if (previo) return false;
    // `crearPadres` crea la carpeta que contendría a ese hijo: la que se pide.
    const nuevas = await carpetasQueFaltan(serviceId, `${rel}/hijo`);
    exigirHueco(await resumenSitio(serviceId), nuevas);
    await crearPadres(serviceId, `${rel}/hijo`);
    ajustarResumen(serviceId, 0, 0, nuevas);
    return true;
  });
}

/** Borra un archivo o una carpeta con todo su contenido. Devuelve si existía. */
export async function borrarRuta(serviceId: string, rel: string): Promise<boolean> {
  if (rel === '') throw new ErrorSitio('Indica qué se quiere eliminar.');
  return conTurno(serviceId, async () => {
    const previo = await infoRuta(serviceId, rel);
    if (!previo) return false;
    await fs.promises.rm(absoluta(serviceId, rel), { recursive: true, force: true });
    if (previo.type === 'file') ajustarResumen(serviceId, -previo.size, -1);
    else invalidarResumen(serviceId);
    return true;
  });
}

/** Lo que tiene dentro una carpeta: bytes, archivos, carpetas (con ella) y niveles que cuelgan. */
async function medirCarpeta(serviceId: string, rel: string): Promise<{ bytes: number; files: number; folders: number; niveles: number }> {
  const medida = { bytes: 0, files: 0, folders: 1, niveles: 0 };
  await recorrer(absoluta(serviceId, rel), (hijo, st, esCarpeta) => {
    medida.niveles = Math.max(medida.niveles, hijo.split('/').length);
    if (esCarpeta) {
      medida.folders += 1;
      return;
    }
    medida.bytes += st.size;
    medida.files += 1;
  });
  return medida;
}

function exigirNiveles(destino: string, niveles: number): void {
  if (destino.split('/').length + niveles > MAX_PROFUNDIDAD) {
    throw new ErrorSitio(`Hay demasiadas carpetas unas dentro de otras: se admiten hasta ${MAX_PROFUNDIDAD} niveles.`, 413);
  }
}

/**
 * Mueve o renombra. Con `sobrescribir`, lo que hubiera en el destino se
 * sustituye; sin él, es un conflicto. Devuelve si el destino existía.
 */
export async function moverRuta(serviceId: string, de: string, a: string, sobrescribir = false): Promise<boolean> {
  if (de === '' || a === '') throw new ErrorSitio('Indica el origen y el destino.');
  if (de === a) return true;
  if (a.startsWith(`${de}/`)) throw new ErrorSitio('Una carpeta no se puede mover dentro de sí misma.', 409);
  return conTurno(serviceId, async () => {
    const origen = await infoRuta(serviceId, de);
    if (!origen) throw new ErrorSitio('El archivo o la carpeta de origen no existe.', 404);
    const destino = await infoRuta(serviceId, a);
    if (destino && !sobrescribir) throw new ErrorSitio('Ya existe un archivo o una carpeta con ese nombre.', 409);
    if (origen.type === 'dir') exigirNiveles(a, (await medirCarpeta(serviceId, de)).niveles);
    const nuevas = await carpetasQueFaltan(serviceId, a);
    if (nuevas) exigirHueco(await resumenSitio(serviceId), nuevas);
    if (destino) await fs.promises.rm(absoluta(serviceId, a), { recursive: true, force: true });
    await crearPadres(serviceId, a);
    await fs.promises.rename(absoluta(serviceId, de), absoluta(serviceId, a));
    invalidarResumen(serviceId);
    return !!destino;
  });
}

/** Copia un archivo o una carpeta (WebDAV COPY). Devuelve si el destino existía. */
export async function copiarRuta(
  serviceId: string,
  de: string,
  a: string,
  sobrescribir: boolean,
  limites: LimitesEscritura,
): Promise<boolean> {
  if (de === '' || a === '') throw new ErrorSitio('Indica el origen y el destino.');
  if (de === a || a.startsWith(`${de}/`)) throw new ErrorSitio('El destino no puede estar dentro del origen.', 409);
  return conTurno(serviceId, async () => {
    const origen = await infoRuta(serviceId, de);
    if (!origen) throw new ErrorSitio('El archivo o la carpeta de origen no existe.', 404);
    const destino = await infoRuta(serviceId, a);
    if (destino && !sobrescribir) throw new ErrorSitio('Ya existe un archivo o una carpeta con ese nombre.', 409);
    let medida = { bytes: origen.size, files: 1, folders: 0, niveles: 0 };
    if (origen.type === 'dir') medida = await medirCarpeta(serviceId, de);
    exigirNiveles(a, medida.niveles);
    const resumen = await resumenSitio(serviceId);
    if (resumen.bytes + medida.bytes > limites.bytesSitio) {
      throw new ErrorSitio(`No queda espacio: la web admite hasta ${fmtBytesEs(limites.bytesSitio)}.`, 413);
    }
    exigirHueco(resumen, medida.files + medida.folders + (await carpetasQueFaltan(serviceId, a)));
    await exigirDisco(medida.bytes);
    if (destino) await fs.promises.rm(absoluta(serviceId, a), { recursive: true, force: true });
    await crearPadres(serviceId, a);
    await fs.promises.cp(absoluta(serviceId, de), absoluta(serviceId, a), {
      recursive: true,
      // Solo ficheros y carpetas normales, igual que al recorrer.
      filter: async (src) => {
        const st = await fs.promises.lstat(src);
        return st.isFile() || st.isDirectory();
      },
    });
    invalidarResumen(serviceId);
    return !!destino;
  });
}

/** Borra todo lo que el almacén guarda de un servicio (al eliminarlo). */
export function borrarSitio(serviceId: string): boolean {
  if (!ID_SERVICIO.test(serviceId)) return false;
  const dir = carpetaServicio(serviceId);
  resumenes.delete(serviceId);
  if (!fs.existsSync(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

/** Ids de servicio con carpeta en el almacén (para limpiar las que se quedaron sin servicio). */
export function sitiosEnDisco(): string[] {
  try {
    return fs.readdirSync(carpetaSitios()).filter((n) => ID_SERVICIO.test(n));
  } catch {
    return [];
  }
}

/**
 * Temporales que dejó un proceso cortado a mitad de una subida. Al arrancar no
 * hay ninguna subida en curso, así que todo lo que haya sobra.
 */
export function limpiarTemporales(): void {
  for (const id of sitiosEnDisco()) {
    try {
      fs.rmSync(carpetaTemporal(id), { recursive: true, force: true });
    } catch {
      /* se reintenta en el siguiente arranque */
    }
  }
}

// ---------- ZIP ----------

export interface ResultadoZip {
  files: number;
  bytes: number;
  /** Entradas que no se han guardado (restos del sistema, enlaces, `.git`). */
  skipped: number;
  /** Carpeta única que envolvía todo el contenido y que se ha quitado, si la había. */
  strippedRoot: string | null;
}

const ES_HTML = /\.html?$/i;

/**
 * Si todo el ZIP cuelga de una única carpeta (lo habitual al comprimir una
 * carpeta desde el escritorio) y dentro de ella hay páginas, la web es el
 * CONTENIDO de esa carpeta: sin quitarla, la página quedaría en
 * `/mi-web/index.html` y la raíz, vacía.
 */
function raizComun(rutas: string[]): string | null {
  if (rutas.length === 0) return null;
  const primera = rutas[0].split('/');
  if (primera.length < 2) return null;
  const raiz = primera[0];
  let hayPagina = false;
  for (const ruta of rutas) {
    const partes = ruta.split('/');
    if (partes.length < 2 || partes[0] !== raiz) return null;
    if (partes.length === 2 && ES_HTML.test(partes[1])) hayPagina = true;
  }
  return hayPagina ? raiz : null;
}

/**
 * Extrae un ZIP en la web. Con `reemplazar`, el contenido anterior se sustituye
 * entero y de una vez (se extrae aparte y se intercambian las carpetas); sin
 * él, los archivos del ZIP se añaden y pisan a los que se llamen igual.
 */
export interface OpcionesZip {
  reemplazar: boolean;
  bytesSitio: number;
  /** Carpeta de la web en la que se extrae (vacía = la raíz). */
  destino?: string;
  /** Con `false`, las rutas del ZIP se respetan tal cual, también si todo cuelga de una carpeta. */
  quitarRaiz?: boolean;
  /** Se llama con cada ruta antes de escribir nada: si lanza, no se extrae nada. */
  validar?: (ruta: string) => void | Promise<void>;
}

export function importarZip(serviceId: string, zipPath: string, opts: OpcionesZip): Promise<ResultadoZip> {
  return conTurno(serviceId, () => extraerZip(serviceId, zipPath, opts));
}

async function extraerZip(serviceId: string, zipPath: string, opts: OpcionesZip): Promise<ResultadoZip> {
  const fh = await fs.promises.open(zipPath, 'r');
  const staging = await temporal(serviceId);
  try {
    const { size } = await fh.stat();
    const indice = await leerIndiceZip(fh, size, MAX_ARCHIVOS_SITIO * 3);
    let skipped = 0;
    const candidatas: { entrada: (typeof indice)[number]; ruta: string }[] = [];
    for (const entrada of indice) {
      if (entrada.esDirectorio) continue;
      let ruta: string;
      try {
        ruta = normalizarRuta(entrada.nombre);
      } catch (err) {
        if (err instanceof ErrorSitio && err.status === 413) throw err;
        // Un `..` en un ZIP es un intento de escribir fuera de la web: no se extrae nada.
        throw new ErrorZip(`El ZIP contiene una ruta no válida («${entrada.nombre.slice(0, 80)}»). ${(err as Error).message}`);
      }
      if (ruta === '') continue;
      if (/^[A-Za-z]:\//.test(entrada.nombre)) throw new ErrorZip('El ZIP contiene rutas absolutas.');
      if (entrada.esEnlace || esBasura(ruta) || ruta.split('/').includes('.git')) {
        skipped += 1;
        continue;
      }
      candidatas.push({ entrada, ruta });
    }
    if (candidatas.length === 0) throw new ErrorZip('El ZIP no contiene ningún archivo.');
    const raiz = opts.quitarRaiz === false ? null : raizComun(candidatas.map((c) => c.ruta));
    if (raiz) for (const c of candidatas) c.ruta = c.ruta.slice(raiz.length + 1);
    if (opts.destino) for (const c of candidatas) c.ruta = normalizarRuta(`${opts.destino}/${c.ruta}`);
    if (opts.validar) for (const c of candidatas) await opts.validar(c.ruta);

    const actual = opts.reemplazar ? { bytes: 0, files: 0, folders: 0 } : await resumenSitio(serviceId);
    const declarado = candidatas.reduce((n, c) => n + c.entrada.tamano, 0);
    // Archivos y carpetas que el ZIP añadiría, contados antes de extraer nada.
    const demasiados = () =>
      new ErrorSitio(`El ZIP no cabe: la web admite hasta ${MAX_ARCHIVOS_SITIO} archivos y carpetas.`, 413);
    if (candidatas.length > MAX_ARCHIVOS_SITIO) throw demasiados();
    const carpetas = new Set<string>();
    for (const c of candidatas) {
      const partes = c.ruta.split('/');
      for (let i = 1; i < partes.length; i++) carpetas.add(partes.slice(0, i).join('/'));
      if (carpetas.size + candidatas.length > MAX_ARCHIVOS_SITIO) throw demasiados();
    }
    let nuevas = 0;
    for (const ruta of [...carpetas, ...new Set(candidatas.map((c) => c.ruta))]) {
      if (opts.reemplazar || !(await infoRuta(serviceId, ruta))) nuevas += 1;
    }
    if (actual.files + actual.folders + nuevas > MAX_ARCHIVOS_SITIO) throw demasiados();
    if (actual.bytes + declarado > opts.bytesSitio) {
      throw new ErrorSitio(
        `El contenido del ZIP ocupa ${fmtBytesEs(declarado)} y la web admite hasta ${fmtBytesEs(opts.bytesSitio)}.`,
        413,
      );
    }

    await exigirDisco(declarado);
    await fs.promises.mkdir(staging, { recursive: true });
    let bytes = 0;
    const vistas = new Set<string>();
    for (const { entrada, ruta } of candidatas) {
      // Dos entradas con la misma ruta: gana la última, como en cualquier descompresor.
      vistas.add(ruta);
      const contenido = await leerEntradaZip(fh, size, entrada, MAX_BYTES_ARCHIVO);
      bytes += contenido.length;
      const destino = path.join(staging, ...ruta.split('/'));
      if (!insideDir(staging, destino)) throw new ErrorZip('El ZIP contiene una ruta no válida.');
      try {
        await fs.promises.mkdir(path.dirname(destino), { recursive: true });
        await fs.promises.writeFile(destino, contenido);
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'ENOTDIR' || code === 'EEXIST' || code === 'EISDIR') {
          throw new ErrorZip(`El ZIP contiene «${ruta}» a la vez como archivo y como carpeta.`);
        }
        throw err;
      }
    }

    const raizWeb = carpetaContenido(serviceId);
    if (opts.reemplazar) {
      const viejo = await temporal(serviceId);
      await fs.promises.mkdir(path.dirname(raizWeb), { recursive: true });
      let habia = true;
      try {
        await fs.promises.rename(raizWeb, viejo);
      } catch (err) {
        if (!noExiste(err)) throw err;
        habia = false;
      }
      await fs.promises.rename(staging, raizWeb);
      if (habia) await fs.promises.rm(viejo, { recursive: true, force: true });
    } else {
      for (const ruta of vistas) {
        const destino = absoluta(serviceId, ruta);
        const previo = await infoRuta(serviceId, ruta);
        if (previo?.type === 'dir') await fs.promises.rm(destino, { recursive: true, force: true });
        await crearPadres(serviceId, ruta);
        await fs.promises.rename(path.join(staging, ...ruta.split('/')), destino);
      }
    }
    invalidarResumen(serviceId);
    return { files: vistas.size, bytes, skipped, strippedRoot: raiz };
  } finally {
    await fh.close();
    await fs.promises.rm(staging, { recursive: true, force: true });
  }
}

const recibiendo = new Map<string, number>();

/**
 * Guarda un ZIP que llega en un temporal de la web, hace algo con él y lo
 * borra. Pocos a la vez: cada uno ocupa disco hasta que se termina.
 */
export async function conZipRecibido<T>(
  serviceId: string,
  origen: Readable,
  maxBytes: number,
  hacer: (ruta: string) => Promise<T>,
): Promise<T> {
  const enMarcha = recibiendo.get(serviceId) ?? 0;
  if (enMarcha >= MAX_ZIP_A_LA_VEZ) {
    origen.resume();
    throw new ErrorSitio('Ya hay otras subidas en marcha en esta web. Espera a que terminen.', 429);
  }
  recibiendo.set(serviceId, enMarcha + 1);
  let tmp: string | null = null;
  try {
    tmp = await temporal(serviceId);
    await exigirDisco(0);
    const tope = (total: number) =>
      total > maxBytes ? new ErrorSitio(`El archivo supera el máximo de ${fmtBytesEs(maxBytes)}.`, 413) : null;
    await recibir(origen, contador(tope), tmp);
    return await hacer(tmp);
  } catch (err) {
    origen.resume();
    throw err;
  } finally {
    const quedan = (recibiendo.get(serviceId) ?? 1) - 1;
    if (quedan > 0) recibiendo.set(serviceId, quedan);
    else recibiendo.delete(serviceId);
    if (tmp) await fs.promises.rm(tmp, { force: true });
  }
}

// ---------- descargas en ZIP ----------

const descargas = new Map<string, number>();

/** Un sitio entre las descargas en marcha de una cuenta: devuelve cómo soltarlo, o null si no queda. */
export function reservarDescarga(clave: string): (() => void) | null {
  const enMarcha = descargas.get(clave) ?? 0;
  if (enMarcha >= MAX_DESCARGAS_A_LA_VEZ) return null;
  descargas.set(clave, enMarcha + 1);
  let suelta = false;
  return () => {
    if (suelta) return;
    suelta = true;
    const quedan = (descargas.get(clave) ?? 1) - 1;
    if (quedan > 0) descargas.set(clave, quedan);
    else descargas.delete(clave);
  };
}

export const TEXTO_DEMASIADAS_DESCARGAS = 'Ya hay dos descargas en marcha. Espera a que terminen.';

/**
 * Escribe en `salida` un ZIP con el contenido de la web. Con `seleccion`, solo
 * esos archivos y carpetas, con los nombres a partir de `base`. Cada archivo
 * pasa a trozos, y quien deja de leer pierde la descarga.
 */
export async function exportarZip(
  serviceId: string,
  salida: NodeJS.WritableStream,
  seleccion?: { rutas: string[]; base: string },
): Promise<void> {
  let { files } = await listarSitio(serviceId);
  const base = seleccion?.base ? `${seleccion.base}/` : '';
  if (seleccion) {
    const elegidas = new Set(seleccion.rutas);
    files = files.filter((f) => {
      const partes = f.path.split('/');
      return f.path.startsWith(base) && partes.some((_, i) => elegidas.has(partes.slice(0, i + 1).join('/')));
    });
  }
  let i = 0;
  let abierto: fs.promises.FileHandle | null = null;
  try {
    await escribirZip(
      salida,
      async () => {
        while (i < files.length) {
          const f = files[i++];
          try {
            await abierto?.close();
            const fh = (abierto = await fs.promises.open(absoluta(serviceId, f.path), 'r'));
            return { nombre: f.path.slice(base.length), contenido: () => fh.createReadStream(), mtimeMs: f.mtime };
          } catch (err) {
            // Borrado mientras se exportaba: se sigue con el resto.
            if (!noExiste(err)) throw err;
          }
        }
        return null;
      },
      { esperaMaximaMs: Number(process.env.SKYWAY_DESCARGA_ESPERA_MS) || 60_000 },
    );
  } finally {
    await (abierto as fs.promises.FileHandle | null)?.close().catch(() => undefined);
  }
}
