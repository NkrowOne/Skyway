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
 * recorta y guarda en memoria por dónde va: si el fichero encoge, `docker logs`
 * se queda bloqueado hasta reiniciar el contenedor. Por eso no cambia de tamaño:
 * las líneas vencidas se sobrescriben con espacios, que en JSON no significan
 * nada. El dato desaparece; el disco lo limita la rotación por tamaño. Un fichero
 * rotado, que ya no se escribe, se borra cuando ha caducado entero.
 * `scripts/registros/prueba-real.sh` lo comprueba con Docker.
 *
 * En esa carpeta están también los `config.v2.json`, con las variables de cada
 * servicio: solo se abren los registros de los contenedores que se piden por su
 * id completo (`<id>/<id>-json.log` y sus rotados), sin seguir enlaces. Una
 * línea ilegible se conserva, y con ella todo lo posterior: el resultado lo
 * dice (`ilegibles`) para que se revise. «contar» no cambia nada.
 *
 * Imprime una línea JSON (`ResultadoRecorte`).
 */
import fs from 'fs';
import path from 'path';

const TROZO = 1024 * 1024;
const SALTO = 0x0a;
const ESPACIO = 0x20;
const ID = /^[0-9a-f]{64}$/;
/** Tras `<id>-json.log`: nada (en uso), `.1`, `.2`… (rotados) y `.gz` (rotados con `compress`). */
const SUFIJO = /^(\.\d+)?(\.gz)?$/;

export type Modo = 'contar' | 'recortar';

export interface ResultadoRecorte {
  revisados: number;
  recortados: number;
  /** Bytes borrados (sobrescritos o de ficheros eliminados). */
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

/** Dónde acaba lo que ya se borró otro día: los espacios del principio. */
function finDelBlanco(fd: number, trozo: Buffer): number {
  for (let leido = 0; ; ) {
    const n = fs.readSync(fd, trozo, 0, TROZO, leido);
    let i = 0;
    while (i < n && trozo[i] === ESPACIO) i += 1;
    leido += i;
    if (n === 0 || i < n) return leido;
  }
}

/**
 * Tramos de líneas caducadas, seguidos y desde `inicio`: hasta la primera con
 * fecha igual o posterior al corte (Docker las escribe en orden) o la primera
 * ilegible. Cada tramo acaba en un final de línea.
 */
function caducadas(fd: number, corte: number): { inicio: number; finales: number[]; ilegible: boolean } {
  const trozo = Buffer.allocUnsafe(TROZO);
  const blanco = finDelBlanco(fd, trozo);
  const finales: number[] = [];
  let resto: Buffer = Buffer.alloc(0);
  let inicio = blanco; // posición en el fichero del primer byte de `resto`
  let leido = blanco;
  for (;;) {
    const n = fs.readSync(fd, trozo, 0, TROZO, leido);
    if (n === 0) return { inicio: blanco, finales, ilegible: false };
    leido += n;
    const datos = Buffer.concat([resto, trozo.subarray(0, n)]);
    let desde = 0;
    for (let fin = datos.indexOf(SALTO, desde); fin !== -1; fin = datos.indexOf(SALTO, desde)) {
      const fecha = fechaDe(datos.subarray(desde, fin));
      if (fecha === null || fecha >= corte) {
        if (desde > 0) finales.push(inicio + desde);
        return { inicio: blanco, finales, ilegible: fecha === null };
      }
      desde = fin + 1;
    }
    resto = Buffer.from(datos.subarray(desde));
    inicio += desde;
    if (desde > 0) finales.push(inicio);
  }
}

/** Borra de un fichero lo anterior al corte, sin cambiar su tamaño; al contar, solo dice cuánto sería. */
export function recortarFichero(ruta: string, corte: number, modo: Modo = 'recortar', rotado = false): { bytes: number; ilegible: boolean } {
  const acceso = modo === 'contar' ? fs.constants.O_RDONLY : fs.constants.O_RDWR;
  const fd = fs.openSync(ruta, acceso | fs.constants.O_NOFOLLOW);
  try {
    const { inicio, finales, ilegible } = caducadas(fd, corte);
    const hasta = finales.at(-1) ?? inicio;
    const bytes = hasta - inicio;
    if (rotado && hasta > 0 && hasta === fs.fstatSync(fd).size) {
      if (modo === 'recortar') fs.rmSync(ruta);
      return { bytes, ilegible };
    }
    if (modo === 'contar') return { bytes, ilegible };
    // Tramo a tramo y por líneas enteras: si se corta a medias, lo que queda se entiende.
    let desde = inicio;
    for (const fin of finales) {
      fs.writeSync(fd, Buffer.alloc(fin - desde, ESPACIO), 0, fin - desde, desde);
      desde = fin;
    }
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
