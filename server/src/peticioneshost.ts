import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';

/**
 * Cómo habla el panel con el host. El panel no ejecuta nada en el servidor:
 * deja peticiones en `<DATA_DIR>/<área>/peticiones/`, que atiende una unidad de
 * systemd del host con su propia lista blanca, y lee el estado que el host
 * escribe en `<DATA_DIR>/<área>/`. Lo usan las copias externas
 * (`copiasexternas.ts`) y las órdenes del servidor (`ordenes.ts`).
 *
 * Los ficheros del host se leen con tolerancia: uno ausente, roto o de otra
 * versión no rompe la página que lo enseña.
 */

/** Nombre de una petición: `<Date.now()>-<4 hex>.json`, el que espera el host. */
export const RE_PETICION = /^[0-9]{13}-[0-9a-f]{4}\.json$/;

// ---------- esquemas tolerantes ----------

/**
 * Campo opcional y tolerante: si falta o no tiene el tipo esperado queda en
 * null, sin invalidar el resto del fichero.
 */
export function campo<T extends z.ZodTypeAny>(esquema: T) {
  return esquema
    .nullish()
    .catch(null)
    .transform((v): z.output<T> | null => v ?? null);
}

/** Texto recortado: un detalle de error puede traer la salida entera de una orden. */
export const texto = (max: number) => z.string().transform((s) => s.slice(0, max));

export const numero = z.number().finite().nonnegative();

/** Fecha ISO que el navegador pueda interpretar; si no, el campo queda en null. */
export const fecha = z
  .string()
  .max(64)
  .refine((s) => Number.isFinite(Date.parse(s)));

/** Lista de textos: los elementos que no son texto se descartan, no la lista entera. */
export function textos(maxElementos: number, maxLongitud: number) {
  return z
    .array(z.unknown())
    .transform((lista) =>
      lista
        .filter((v): v is string => typeof v === 'string')
        .slice(0, maxElementos)
        .map((s) => s.slice(0, maxLongitud)),
    );
}

/** Lista de objetos: se quedan los válidos; falta o no es una lista → vacía. */
export function listaValida<T extends z.ZodTypeAny>(esquema: T, max: number) {
  return z
    .array(z.unknown())
    .nullish()
    .catch(null)
    .transform((lista): z.output<T>[] => {
      const validos: z.output<T>[] = [];
      for (const elemento of lista ?? []) {
        const r = esquema.safeParse(elemento);
        if (r.success) validos.push(r.data);
        if (validos.length >= max) break;
      }
      return validos;
    });
}

// ---------- lectura ----------

export interface Lectura<T> {
  valor: T | null;
  /** El fichero existe pero no se ha podido leer o no tiene el formato esperado. */
  ilegible: boolean;
  /** Última escritura del fichero: la fecha de respaldo si el contenido no trae la suya. */
  modificado: number | null;
}

/**
 * Lee un JSON del host. Solo ficheros normales (un enlace simbólico no lo
 * escribe el host) y con un tamaño razonable.
 */
export function leerJson<T extends z.ZodTypeAny>(ruta: string, maxBytes: number, esquema: T): Lectura<z.output<T>> {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(ruta);
  } catch {
    return { valor: null, ilegible: false, modificado: null };
  }
  const modificado = st.mtimeMs;
  if (!st.isFile() || st.size > maxBytes) return { valor: null, ilegible: true, modificado };
  let datos: unknown;
  try {
    datos = JSON.parse(fs.readFileSync(ruta, 'utf8'));
  } catch {
    return { valor: null, ilegible: true, modificado };
  }
  const r = esquema.safeParse(datos);
  return r.success ? { valor: r.data, ilegible: false, modificado } : { valor: null, ilegible: true, modificado };
}

// ---------- peticiones ----------

/** Nombres de las peticiones pendientes de un área, de la más antigua a la más reciente. */
export function listarPeticiones(raiz: string): string[] {
  try {
    return fs
      .readdirSync(path.join(raiz, 'peticiones'))
      .filter((n) => RE_PETICION.test(n))
      .sort();
  } catch {
    return [];
  }
}

/** Lo que se escribe en `peticiones/<id>.json` (formato del host). */
export type PeticionDejada<T> = T & { formato: 1; solicitadoPor: string; fecha: string };

/**
 * Deja una petición para el host con escritura atómica: se escribe en un
 * temporal y se renombra al definitivo, así el host nunca lee una petición a
 * medias. El temporal va en la carpeta del área y no en `peticiones/` (el mismo
 * disco, así que el renombrado sigue siendo atómico): el host vigila
 * `peticiones/` con `DirectoryNotEmpty=` de systemd y un temporal allí lo
 * despertaría antes de tiempo; si además se quedara (un corte a mitad), la
 * carpeta no volvería a estar vacía y la unidad se relanzaría sin parar.
 */
export function dejarPeticion<T extends object>(
  raiz: string,
  peticion: T,
  solicitadoPor: string,
  ahora = new Date(),
): { id: string; contenido: PeticionDejada<T> } {
  const dir = path.join(raiz, 'peticiones');
  fs.mkdirSync(dir, { recursive: true });
  const contenido: PeticionDejada<T> = {
    ...peticion,
    formato: 1,
    solicitadoPor,
    // Sin milisegundos, como el resto de fechas que escribe el host.
    fecha: ahora.toISOString().replace(/\.\d{3}Z$/, 'Z'),
  };
  for (let intento = 0; intento < 5; intento++) {
    const id = `${ahora.getTime()}-${crypto.randomBytes(2).toString('hex')}`;
    const final = path.join(dir, `${id}.json`);
    // Con el mismo milisegundo y los mismos 4 hex, el renombrado sustituiría otra petición.
    if (fs.existsSync(final)) continue;
    const temporal = path.join(raiz, `.peticion-${id}.tmp`);
    try {
      fs.writeFileSync(temporal, `${JSON.stringify(contenido)}\n`, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporal, final);
    } catch (err) {
      fs.rmSync(temporal, { force: true });
      throw err;
    }
    return { id, contenido };
  }
  throw new Error('No se ha podido generar un nombre libre para la petición');
}
