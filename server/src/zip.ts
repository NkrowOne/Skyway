import fs from 'fs';
import { Readable, Transform, Writable } from 'stream';
import { pipeline } from 'stream/promises';
import { promisify } from 'util';
import zlib from 'zlib';

/**
 * Lector y escritor mínimos de ZIP, sin dependencias.
 *
 * Las webs estáticas se suben como un ZIP (desde el panel, con las
 * credenciales de la web o desde un agente) y se descargan igual. Solo hace
 * falta lo que produce cualquier compresor de escritorio: entradas guardadas
 * (método 0) o comprimidas con deflate (método 8), sin cifrar y sin ZIP64.
 *
 * El lector trabaja sobre el fichero ya guardado en disco y lee con
 * desplazamientos: nunca tiene el ZIP entero en memoria, solo la entrada que
 * está extrayendo. Todo lo que dice el ZIP sobre sí mismo (tamaños, nombres,
 * posiciones) es entrada de quien lo sube: se comprueba contra el tamaño real
 * del fichero y contra los topes de quien llama antes de reservar memoria.
 */

const inflateRaw = promisify(zlib.inflateRaw);
const deflateRaw = promisify(zlib.deflateRaw);

const FIRMA_FIN = 0x06054b50;
const FIRMA_CENTRAL = 0x02014b50;
const FIRMA_LOCAL = 0x04034b50;
const FIRMA_LOCALIZADOR_ZIP64 = 0x07064b50;
/** El comentario final admite hasta 65535 bytes: más atrás no puede estar el registro de fin. */
const COLA_MAXIMA = 22 + 0xffff;

/** Fallo del ZIP que se le cuenta a quien lo sube (no es un error interno). */
export class ErrorZip extends Error {}

export interface EntradaZip {
  /** Nombre tal y como viene, con `/` como separador. */
  nombre: string;
  /** Tamaño sin comprimir que declara el índice. */
  tamano: number;
  comprimido: number;
  metodo: number;
  crc: number;
  /** Posición de su cabecera local en el fichero. */
  posicion: number;
  esDirectorio: boolean;
  /** Enlace simbólico (atributos Unix): no se extrae nunca. */
  esEnlace: boolean;
  cifrado: boolean;
}

async function leer(fh: fs.promises.FileHandle, posicion: number, longitud: number): Promise<Buffer> {
  const buf = Buffer.alloc(longitud);
  const { bytesRead } = await fh.read(buf, 0, longitud, posicion);
  if (bytesRead !== longitud) throw new ErrorZip('El archivo ZIP está incompleto o dañado.');
  return buf;
}

/**
 * Nombre de la entrada. Con el bit 11 es UTF-8; sin él, el estándar dice
 * CP437, pero casi todo lo que no lo marca escribe UTF-8 igualmente: se
 * intenta UTF-8 y solo si no es válido se lee byte a byte.
 */
function decodificarNombre(bytes: Buffer, utf8: boolean): string {
  if (utf8) return bytes.toString('utf8');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return bytes.toString('latin1');
  }
}

/** Índice (directorio central) del ZIP. `maxEntradas` corta antes de reservar nada. */
export async function leerIndiceZip(
  fh: fs.promises.FileHandle,
  tamano: number,
  maxEntradas: number,
): Promise<EntradaZip[]> {
  if (tamano < 22) throw new ErrorZip('El archivo no es un ZIP válido.');
  const cola = await leer(fh, Math.max(0, tamano - COLA_MAXIMA), Math.min(tamano, COLA_MAXIMA));
  let fin = -1;
  for (let i = cola.length - 22; i >= 0; i--) {
    if (cola.readUInt32LE(i) === FIRMA_FIN) {
      fin = i;
      break;
    }
  }
  if (fin < 0) throw new ErrorZip('El archivo no es un ZIP válido.');
  const total = cola.readUInt16LE(fin + 10);
  const tamanoIndice = cola.readUInt32LE(fin + 12);
  const posicionIndice = cola.readUInt32LE(fin + 16);
  const zip64 =
    total === 0xffff ||
    tamanoIndice === 0xffffffff ||
    posicionIndice === 0xffffffff ||
    (fin >= 20 && cola.readUInt32LE(fin - 20) === FIRMA_LOCALIZADOR_ZIP64);
  if (zip64) {
    throw new ErrorZip('El ZIP utiliza el formato ZIP64 (más de 4 GB o de 65 535 archivos), que no se admite.');
  }
  if (total > maxEntradas) {
    throw new ErrorZip(`El ZIP contiene ${total} entradas y el máximo es ${maxEntradas}.`);
  }
  if (posicionIndice + tamanoIndice > tamano) throw new ErrorZip('El archivo ZIP está incompleto o dañado.');
  // El índice se lee entero en memoria: su tamaño lo declara el ZIP, así que se
  // acota por lo que pueden ocupar de verdad `total` entradas (cabecera de 46
  // bytes más nombre, extra y comentario, de hasta 64 KB cada uno, aunque lo
  // normal son unos cien bytes).
  if (tamanoIndice > 64 * 1024 * 1024 || tamanoIndice < total * 46) {
    throw new ErrorZip('El archivo ZIP está incompleto o dañado.');
  }

  const indice = await leer(fh, posicionIndice, tamanoIndice);
  const entradas: EntradaZip[] = [];
  let p = 0;
  for (let i = 0; i < total; i++) {
    if (p + 46 > indice.length || indice.readUInt32LE(p) !== FIRMA_CENTRAL) {
      throw new ErrorZip('El archivo ZIP está incompleto o dañado.');
    }
    const creadoEn = indice.readUInt16LE(p + 4) >> 8;
    const flags = indice.readUInt16LE(p + 8);
    const metodo = indice.readUInt16LE(p + 10);
    const crc = indice.readUInt32LE(p + 16);
    const comprimido = indice.readUInt32LE(p + 20);
    const sinComprimir = indice.readUInt32LE(p + 24);
    const nombreLen = indice.readUInt16LE(p + 28);
    const extraLen = indice.readUInt16LE(p + 30);
    const comentarioLen = indice.readUInt16LE(p + 32);
    const atributos = indice.readUInt32LE(p + 38);
    const posicion = indice.readUInt32LE(p + 42);
    if (p + 46 + nombreLen > indice.length) throw new ErrorZip('El archivo ZIP está incompleto o dañado.');
    const nombre = decodificarNombre(indice.subarray(p + 46, p + 46 + nombreLen), (flags & 0x800) !== 0).replace(/\\/g, '/');
    // Los atributos Unix (tipo de fichero) solo valen si el ZIP se creó en Unix (3) o macOS (19).
    const modoUnix = creadoEn === 3 || creadoEn === 19 ? atributos >>> 16 : 0;
    entradas.push({
      nombre,
      tamano: sinComprimir,
      comprimido,
      metodo,
      crc,
      posicion,
      esDirectorio: nombre.endsWith('/'),
      esEnlace: (modoUnix & 0o170000) === 0o120000,
      cifrado: (flags & 0x1) !== 0,
    });
    p += 46 + nombreLen + extraLen + comentarioLen;
  }
  return entradas;
}

/**
 * Contenido de una entrada. `maxBytes` es el tope de lo que puede ocupar
 * descomprimida: lo aplica zlib mientras descomprime, así que una entrada que
 * declara 1 KB y se expande a 1 GB se corta sin llegar a reservarlo.
 */
export async function leerEntradaZip(
  fh: fs.promises.FileHandle,
  tamanoFichero: number,
  entrada: EntradaZip,
  maxBytes: number,
): Promise<Buffer> {
  if (entrada.cifrado) throw new ErrorZip('El ZIP está protegido con contraseña: súbelo sin cifrar.');
  if (entrada.metodo !== 0 && entrada.metodo !== 8) {
    throw new ErrorZip(`«${entrada.nombre}» utiliza un método de compresión que no se admite. Vuelve a crear el ZIP con la compresión normal (deflate).`);
  }
  if (entrada.tamano > maxBytes || entrada.comprimido > maxBytes) {
    throw new ErrorZip(`«${entrada.nombre}» supera el tamaño máximo por archivo.`);
  }
  if (entrada.posicion + 30 > tamanoFichero) throw new ErrorZip('El archivo ZIP está incompleto o dañado.');
  const cabecera = await leer(fh, entrada.posicion, 30);
  if (cabecera.readUInt32LE(0) !== FIRMA_LOCAL) throw new ErrorZip('El archivo ZIP está incompleto o dañado.');
  const inicio = entrada.posicion + 30 + cabecera.readUInt16LE(26) + cabecera.readUInt16LE(28);
  if (inicio + entrada.comprimido > tamanoFichero) throw new ErrorZip('El archivo ZIP está incompleto o dañado.');
  const datos = entrada.comprimido > 0 ? await leer(fh, inicio, entrada.comprimido) : Buffer.alloc(0);
  let contenido: Buffer;
  if (entrada.metodo === 0) {
    contenido = datos;
  } else {
    try {
      contenido = await inflateRaw(datos, { maxOutputLength: Math.max(1, maxBytes) });
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') throw new ErrorZip(`«${entrada.nombre}» supera el tamaño máximo por archivo.`);
      throw new ErrorZip(`No se ha podido descomprimir «${entrada.nombre}»: el ZIP está dañado.`);
    }
  }
  if (contenido.length !== entrada.tamano || zlib.crc32(contenido) !== entrada.crc) {
    throw new ErrorZip(`«${entrada.nombre}» no coincide con su suma de comprobación: el ZIP está dañado.`);
  }
  return contenido;
}

/** Fecha y hora en el formato de MS-DOS que usa el ZIP (hora local, resolución de 2 s). */
function fechaDos(ms: number): { hora: number; fecha: number } {
  const d = new Date(ms);
  const anio = Math.min(Math.max(d.getFullYear(), 1980), 2107);
  return {
    hora: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    fecha: ((anio - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export interface ArchivoParaZip {
  /** Ruta dentro del ZIP, con `/`. */
  nombre: string;
  /**
   * El contenido entero, o una función que abre su flujo de lectura: con ella,
   * el archivo pasa por memoria a trozos y no entero.
   */
  contenido: Buffer | (() => Readable);
  /** Fecha de modificación (ms); por defecto, ahora. */
  mtimeMs?: number;
}

export interface OpcionesEscribirZip {
  /**
   * Cuánto puede tardar el destino en aceptar un trozo antes de darlo por
   * abandonado: quien pide una descarga y no la lee no la mantiene abierta.
   */
  esperaMaximaMs?: number;
}

const FIRMA_DESCRIPTOR = 0x08074b50;
/** Bit 3: los tamaños y el CRC van detrás de los datos. Bit 11: nombres en UTF-8. */
const CON_DESCRIPTOR = 0x808;

/** Escribe en `salida` y espera a que lo acepte; falla si se cierra o si no avanza. */
function escritor(salida: NodeJS.WritableStream, esperaMaximaMs: number | undefined): (buf: Buffer) => Promise<void> {
  const destino = salida as NodeJS.WritableStream & { destroyed?: boolean; destroy?: () => void };
  return (buf) =>
    new Promise((resolve, reject) => {
      if (destino.destroyed) return reject(new Error('El destino del ZIP está cerrado.'));
      let reloj: NodeJS.Timeout | undefined;
      let hecho = false;
      const fin = (err?: Error | null): void => {
        if (hecho) return;
        hecho = true;
        if (reloj) clearTimeout(reloj);
        destino.removeListener('close', cerrado);
        if (err) reject(err);
        else resolve();
      };
      const cerrado = (): void => fin(new Error('El destino del ZIP se ha cerrado.'));
      destino.once('close', cerrado);
      if (esperaMaximaMs) {
        reloj = setTimeout(() => {
          fin(new Error('El destino del ZIP ha dejado de leer.'));
          destino.destroy?.();
        }, esperaMaximaMs);
        reloj.unref();
      }
      destino.write(buf, (err) => fin(err));
    });
}

/**
 * Escribe un ZIP en `salida`, entrada a entrada: en memoria solo está el
 * archivo en curso (o un trozo, si llega como flujo). `siguiente` devuelve el
 * próximo archivo o null al acabar.
 */
export async function escribirZip(
  salida: NodeJS.WritableStream,
  siguiente: () => Promise<ArchivoParaZip | null>,
  opciones: OpcionesEscribirZip = {},
): Promise<void> {
  const escribir = escritor(salida, opciones.esperaMaximaMs);
  const centrales: Buffer[] = [];
  let posicion = 0;
  let total = 0;
  for (let archivo = await siguiente(); archivo; archivo = await siguiente()) {
    const nombre = Buffer.from(archivo.nombre, 'utf8');
    const { hora, fecha } = fechaDos(archivo.mtimeMs ?? Date.now());
    const cabe = (datos: number): void => {
      if (posicion > 0xfffffffe - datos - 46 - nombre.length || total >= 0xfffe) {
        throw new ErrorZip('El contenido es demasiado grande para un ZIP sin ZIP64.');
      }
    };
    const local = Buffer.alloc(30);
    local.writeUInt32LE(FIRMA_LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6); // nombres en UTF-8
    local.writeUInt16LE(hora, 10);
    local.writeUInt16LE(fecha, 12);
    local.writeUInt16LE(nombre.length, 26);
    let crc = 0;
    let real = 0;
    let comprimidos = 0;
    let cola = 0;
    if (Buffer.isBuffer(archivo.contenido)) {
      crc = zlib.crc32(archivo.contenido);
      const comprimido = await deflateRaw(archivo.contenido);
      // Lo ya comprimido (imágenes, fuentes) puede crecer con deflate: se guarda tal cual.
      const guardar = comprimido.length >= archivo.contenido.length;
      const datos = guardar ? archivo.contenido : comprimido;
      cabe(datos.length);
      real = archivo.contenido.length;
      comprimidos = datos.length;
      local.writeUInt16LE(guardar ? 0 : 8, 8);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(comprimidos, 18);
      local.writeUInt32LE(real, 22);
      await escribir(Buffer.concat([local, nombre]));
      await escribir(datos);
    } else {
      local.writeUInt16LE(CON_DESCRIPTOR, 6);
      local.writeUInt16LE(8, 8);
      cabe(0);
      await escribir(Buffer.concat([local, nombre]));
      const contar = new Transform({
        transform(trozo: Buffer, _enc, cb) {
          crc = zlib.crc32(trozo, crc);
          real += trozo.length;
          cb(null, trozo);
        },
      });
      const enviar = new Writable({
        write(trozo: Buffer, _enc, cb) {
          comprimidos += trozo.length;
          escribir(trozo).then(() => cb(), cb);
        },
      });
      await pipeline(archivo.contenido(), contar, zlib.createDeflateRaw(), enviar);
      cabe(comprimidos);
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(FIRMA_DESCRIPTOR, 0);
      descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(comprimidos, 8);
      descriptor.writeUInt32LE(real, 12);
      await escribir(descriptor);
      cola = descriptor.length;
    }
    const central = Buffer.alloc(46);
    central.writeUInt32LE(FIRMA_CENTRAL, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // creado en Unix
    central.writeUInt16LE(20, 6);
    local.copy(central, 8, 6, 30); // flags … longitud del nombre, igual que en la cabecera local
    // Con descriptor, los valores de verdad solo se conocen al acabar.
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comprimidos, 20);
    central.writeUInt32LE(real, 24);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(posicion, 42);
    centrales.push(central, nombre);
    posicion += 30 + nombre.length + comprimidos + cola;
    total += 1;
  }
  const indice = Buffer.concat(centrales);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(FIRMA_FIN, 0);
  fin.writeUInt16LE(total, 8);
  fin.writeUInt16LE(total, 10);
  fin.writeUInt32LE(indice.length, 12);
  fin.writeUInt32LE(posicion, 16);
  await escribir(Buffer.concat([indice, fin]));
}
