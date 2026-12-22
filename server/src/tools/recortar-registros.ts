/**
 * Recorta los registros de los contenedores a los últimos días. Lo lanza el
 * panel una vez al día (`registroscontenedores.ts`) en un contenedor de un solo
 * uso, sin red, con la carpeta de contenedores de Docker montada: desde el
 * contenedor del panel esos ficheros no se ven. También a mano:
 *
 *   node server/dist/tools/recortar-registros.js <contar|recortar> <carpeta> <corte en ms> <id>…
 *
 * Docker solo sabe rotar por tamaño. Un contenedor con poco tráfico puede
 * guardar años de líneas, con las IP de quien lo visita, sin llegar al tope.
 *
 * El fichero en uso lo tiene abierto el daemon, que añade al final mientras se
 * recorta. Por eso no se reescribe ni se vacía: se le quita el principio con
 * `fallocate --collapse-range`, que retira bloques enteros sin tocar lo que se
 * escribe a la vez, y lo que queda del bloque partido se rellena con espacios,
 * que en JSON no significan nada. Solo ext4 y xfs lo admiten: en otro sistema de
 * ficheros no se toca nada y cuenta como error (el panel avisa). Un fichero
 * rotado, que ya no se escribe, se borra cuando ha caducado entero.
 *
 * En esa carpeta están también los `config.v2.json`, con las variables de cada
 * servicio: solo se abren los registros de los contenedores que se piden por su
 * id completo (`<id>/<id>-json.log` y sus rotados), sin seguir enlaces. Una
 * línea ilegible se conserva, y con ella todo lo posterior: el resultado lo
 * dice (`ilegibles`) para que se revise. «contar» no cambia nada.
 *
 * Imprime una línea JSON (`ResultadoRecorte`).
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

const TROZO = 1024 * 1024;
const SALTO = 0x0a;
const ID = /^[0-9a-f]{64}$/;
/** Tras `<id>-json.log`: nada (en uso), `.1`, `.2`… (rotados) y `.gz` (rotados con `compress`). */
const SUFIJO = /^(\.\d+)?(\.gz)?$/;

export type Modo = 'contar' | 'recortar';

export interface ResultadoRecorte {
  revisados: number;
  recortados: number;
  /** Bytes liberados. */
  bytes: number;
  /** Ficheros con una línea ilegible antes de lo vigente: desde ella no se quita nada. */
  ilegibles: number;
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
 * posterior al corte (Docker las escribe en orden) o la primera ilegible. Sin
 * ninguna, el final de la última línea completa.
 */
function primeraQueSeConserva(fd: number, corte: number): { posicion: number; ilegible: boolean } {
  const trozo = Buffer.allocUnsafe(TROZO);
  let resto: Buffer = Buffer.alloc(0);
  let inicio = 0; // posición en el fichero del primer byte de `resto`
  let leido = 0;
  for (;;) {
    const n = fs.readSync(fd, trozo, 0, TROZO, leido);
    if (n === 0) return { posicion: inicio, ilegible: false };
    leido += n;
    const datos = Buffer.concat([resto, trozo.subarray(0, n)]);
    let desde = 0;
    for (let fin = datos.indexOf(SALTO, desde); fin !== -1; fin = datos.indexOf(SALTO, desde)) {
      const fecha = fechaDe(datos.subarray(desde, fin));
      if (fecha === null || fecha >= corte) return { posicion: inicio + desde, ilegible: fecha === null };
      desde = fin + 1;
    }
    resto = Buffer.from(datos.subarray(desde));
    inicio += desde;
  }
}

/** Quita los primeros `bytes` de un fichero (múltiplo del bloque) sin reescribirlo. */
function quitarPrincipio(ruta: string, bytes: number): void {
  execFileSync('fallocate', ['--collapse-range', '--offset', '0', '--length', String(bytes), ruta], { stdio: 'pipe' });
}

/** Quita de un fichero lo anterior al corte; al contar, solo dice cuánto sería. */
export function recortarFichero(ruta: string, corte: number, modo: Modo = 'recortar', rotado = false): { bytes: number; ilegible: boolean } {
  const acceso = modo === 'contar' ? fs.constants.O_RDONLY : fs.constants.O_RDWR;
  const fd = fs.openSync(ruta, acceso | fs.constants.O_NOFOLLOW);
  try {
    const { posicion: bytes, ilegible } = primeraQueSeConserva(fd, corte);
    if (bytes === 0 || modo === 'contar') return { bytes, ilegible };
    if (rotado && bytes === fs.fstatSync(fd).size) {
      fs.rmSync(ruta);
      return { bytes, ilegible };
    }
    // No se puede quitar el fichero entero: al menos un byte se queda para el relleno.
    const bloque = fs.statfsSync(ruta).bsize;
    const enteros = Math.floor((bytes - 1) / bloque) * bloque;
    if (enteros > 0) quitarPrincipio(ruta, enteros);
    fs.writeSync(fd, Buffer.alloc(bytes - enteros, ' '), 0, bytes - enteros, 0);
    return { bytes, ilegible };
  } finally {
    fs.closeSync(fd);
  }
}

const noExiste = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';

export function recortarRegistros(carpeta: string, corte: number, ids: readonly string[], modo: Modo = 'recortar'): ResultadoRecorte {
  const r: ResultadoRecorte = { revisados: 0, recortados: 0, bytes: 0, ilegibles: 0, errores: 0 };
  for (const id of ids) {
    if (!ID.test(id)) {
      r.errores += 1;
      continue;
    }
    const dir = path.join(carpeta, id);
    const base = `${id}-json.log`;
    let ficheros: fs.Dirent[];
    try {
      if (!fs.lstatSync(dir).isDirectory()) throw new Error('No es una carpeta');
      ficheros = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // Un contenedor eliminado entre medias no es un fallo.
      if (!noExiste(err)) r.errores += 1;
      continue;
    }
    for (const f of ficheros) {
      const m = f.isFile() && f.name.startsWith(base) ? SUFIJO.exec(f.name.slice(base.length)) : null;
      if (!m) continue;
      const ruta = path.join(dir, f.name);
      try {
        r.revisados += 1;
        let bytes = 0;
        if (m[2]) {
          // Comprimido: no se recorta por dentro. Su última línea es anterior a
          // la fecha del fichero, así que se borra cuando ha caducado entero.
          const st = fs.lstatSync(ruta);
          if (st.mtimeMs < corte) {
            if (modo === 'recortar') fs.rmSync(ruta);
            bytes = st.size;
          }
        } else {
          const x = recortarFichero(ruta, corte, modo, m[1] !== undefined);
          bytes = x.bytes;
          if (x.ilegible) r.ilegibles += 1;
        }
        if (bytes > 0) {
          r.recortados += 1;
          r.bytes += bytes;
        }
      } catch (err) {
        if (!noExiste(err)) r.errores += 1;
      }
    }
  }
  return r;
}

if (require.main === module) {
  const [modo, carpeta, corte, ...ids] = process.argv.slice(2);
  if ((modo !== 'contar' && modo !== 'recortar') || !carpeta || !(Number(corte) > 0)) {
    console.error('Uso: recortar-registros <contar|recortar> <carpeta> <corte en ms> <id>…');
    process.exit(2);
  }
  console.log(JSON.stringify(recortarRegistros(carpeta, Number(corte), ids, modo)));
}
