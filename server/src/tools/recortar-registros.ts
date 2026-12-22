/**
 * Recorta los registros de los contenedores a los últimos días. Lo lanza el
 * panel una vez al día (`registroscontenedores.ts`) en un contenedor de un solo
 * uso, sin red, con la carpeta de contenedores de Docker montada: desde el
 * contenedor del panel esos ficheros no se ven. También a mano:
 *
 *   node server/dist/tools/recortar-registros.js <carpeta> <corte en ms>
 *
 * Docker solo sabe rotar por tamaño. Un contenedor con poco tráfico puede
 * guardar años de líneas, con las IP de quien lo visita, sin llegar al tope.
 *
 * Cada fichero se recorta EN EL SITIO, nunca se sustituye: el daemon mantiene
 * abierto el que está en uso y siempre escribe al final (O_APPEND), así que
 * sigue escribiendo en el mismo. Lo que escriba entre la última lectura y el
 * recorte se pierde: son microsegundos, y solo en los que tienen algo caducado.
 *
 * Imprime una línea JSON (`ResultadoRecorte`).
 */
import fs from 'fs';
import path from 'path';

const TROZO = 1024 * 1024;
const SALTO = 0x0a;
/** `<id>-json.log` (en uso), `.1`, `.2`… (rotados) y `.gz` (rotados con `compress`). */
const FICHERO = /-json\.log(?:\.\d+)?(\.gz)?$/;

export interface ResultadoRecorte {
  revisados: number;
  recortados: number;
  /** Bytes liberados. */
  bytes: number;
  /** Ficheros que no se han podido revisar. */
  errores: number;
}

/** Fecha de una línea de json-file; null si no se entiende (cortada o dañada). */
function fechaDe(linea: Buffer): number | null {
  try {
    const t = Date.parse((JSON.parse(linea.toString('utf8')) as { time?: string }).time ?? '');
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

/**
 * Posición de la primera línea que se conserva: la primera con fecha igual o
 * posterior al corte (Docker las escribe en orden). Sin ninguna, el final. Si
 * ninguna línea tiene fecha, 0: no es un registro de Docker y no se toca.
 */
function primeraVigente(fd: number, corte: number): number {
  const trozo = Buffer.allocUnsafe(TROZO);
  let resto: Buffer = Buffer.alloc(0);
  let inicio = 0; // posición en el fichero del primer byte de `resto`
  let leido = 0;
  let algunaFecha = false;
  for (;;) {
    const n = fs.readSync(fd, trozo, 0, TROZO, leido);
    if (n === 0) return algunaFecha ? inicio : 0;
    leido += n;
    const datos = Buffer.concat([resto, trozo.subarray(0, n)]);
    let desde = 0;
    for (let fin = datos.indexOf(SALTO, desde); fin !== -1; fin = datos.indexOf(SALTO, desde)) {
      const fecha = fechaDe(datos.subarray(desde, fin));
      if (fecha !== null) {
        if (fecha >= corte) return inicio + desde;
        algunaFecha = true;
      }
      desde = fin + 1;
    }
    resto = Buffer.from(datos.subarray(desde));
    inicio += desde;
  }
}

/** Recorta un fichero en el sitio. Devuelve los bytes liberados. */
export function recortarFichero(ruta: string, corte: number): number {
  const fd = fs.openSync(ruta, 'r+');
  try {
    let lee = primeraVigente(fd, corte);
    if (lee === 0) return 0;
    const quitados = lee;
    const trozo = Buffer.allocUnsafe(TROZO);
    let escribe = 0;
    // Hasta el final de verdad: también lo que el daemon añada mientras tanto.
    for (let n = fs.readSync(fd, trozo, 0, TROZO, lee); n > 0; n = fs.readSync(fd, trozo, 0, TROZO, lee)) {
      fs.writeSync(fd, trozo, 0, n, escribe);
      lee += n;
      escribe += n;
    }
    fs.ftruncateSync(fd, escribe);
    return quitados;
  } finally {
    fs.closeSync(fd);
  }
}

export function recortarRegistros(carpeta: string, corte: number): ResultadoRecorte {
  const r: ResultadoRecorte = { revisados: 0, recortados: 0, bytes: 0, errores: 0 };
  for (const contenedor of fs.readdirSync(carpeta, { withFileTypes: true })) {
    if (!contenedor.isDirectory()) continue;
    const dir = path.join(carpeta, contenedor.name);
    let ficheros: fs.Dirent[];
    try {
      ficheros = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // Un contenedor eliminado a mitad no es un fallo.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') r.errores += 1;
      continue;
    }
    for (const f of ficheros) {
      const m = FICHERO.exec(f.name);
      if (!f.isFile() || !m) continue;
      const ruta = path.join(dir, f.name);
      try {
        r.revisados += 1;
        let quitados = 0;
        if (m[1]) {
          // Comprimido: no se recorta por dentro. Su última línea es anterior a
          // la fecha del fichero, así que se borra cuando ha caducado entero.
          const st = fs.statSync(ruta);
          if (st.mtimeMs < corte) {
            fs.rmSync(ruta);
            quitados = st.size;
          }
        } else {
          quitados = recortarFichero(ruta, corte);
        }
        if (quitados > 0) {
          r.recortados += 1;
          r.bytes += quitados;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') r.errores += 1;
      }
    }
  }
  return r;
}

if (require.main === module) {
  const [carpeta, corte] = process.argv.slice(2);
  if (!carpeta || !Number.isFinite(Number(corte)) || Number(corte) <= 0) {
    console.error('Uso: recortar-registros <carpeta> <corte en ms>');
    process.exit(2);
  }
  console.log(JSON.stringify(recortarRegistros(carpeta, Number(corte))));
}
