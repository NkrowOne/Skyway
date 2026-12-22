import path from 'path';
import { Worker } from 'worker_threads';
import { config } from './config';

/**
 * Trabajos largos sobre skyway.db en otro hilo y con su propia conexión.
 *
 * better-sqlite3 es síncrono: copiar o comprobar la base entera en el proceso
 * del panel lo deja sin responder mientras dura (más de un segundo con 630 MB).
 * En un hilo aparte el panel sigue atendiendo, y con WAL tampoco se para a
 * quien escribe.
 */

/** Tiempo de trabajo que se le da a un hilo antes de cortarlo. */
export const PLAZO_HILO_MS = 5 * 60_000;
const PASO_MS = 1000;

export class PlazoAgotado extends Error {}

export interface TrabajoEnHilo<T> {
  resultado: Promise<T>;
  /** Se cumple cuando el hilo ya no existe, también si se ha cortado por plazo. Nunca falla. */
  terminado: Promise<void>;
}

/**
 * Ejecuta `codigo` (el cuerpo de una función que recibe `datos` y `Database`, y
 * devuelve el resultado) en un hilo propio.
 *
 * El código va como texto y no en un fichero para que funcione igual compilado,
 * con `tsx` y en las pruebas. Nunca se compone con datos: van en `datos`.
 */
export function ejecutarEnHilo<T>(codigo: string, datos: unknown, plazoMs = PLAZO_HILO_MS, pasoMs = PASO_MS): TrabajoEnHilo<T> {
  const hilo = new Worker(
    `const { parentPort, workerData } = require('worker_threads');
     const Database = require(workerData.libreria);
     parentPort.postMessage({ valor: (function (datos, Database) { ${codigo} })(workerData.datos, Database) });`,
    { eval: true, workerData: { datos, libreria: require.resolve('better-sqlite3') } }
  );
  const terminado = new Promise<void>((resolve) => hilo.once('exit', () => resolve()));
  const resultado = new Promise<T>((resolve, reject) => {
    // El plazo cuenta tiempo de trabajo, no de reloj: la copia externa pausa el
    // contenedor del panel, y al reanudarlo una espera larga suma un solo paso.
    let gastado = 0;
    let anterior = performance.now();
    const reloj = setInterval(() => {
      const ahora = performance.now();
      gastado += Math.min(ahora - anterior, pasoMs);
      anterior = ahora;
      if (gastado < plazoMs) return;
      clearInterval(reloj);
      reject(new PlazoAgotado('no ha terminado en el plazo previsto'));
      void hilo.terminate();
    }, pasoMs);
    reloj.unref();
    hilo.once('message', (m: { valor: T }) => resolve(m.valor));
    hilo.once('error', reject);
    hilo.once('exit', (salida) => {
      clearInterval(reloj);
      reject(new Error(`el hilo ha terminado sin resultado (código ${salida})`));
    });
  });
  return { resultado, terminado };
}

function rutaDeLaBase(): string {
  return path.join(config.dataDir, 'skyway.db');
}

/** Copia consistente y compactada de la base del panel en `destino`, con la base en uso. */
export function copiarBase(destino: string): TrabajoEnHilo<void> {
  return ejecutarEnHilo<void>(
    `const db = new Database(datos.origen, { fileMustExist: true });
     try { db.prepare('VACUUM INTO ?').run(datos.destino); } finally { db.close(); }`,
    { origen: rutaDeLaBase(), destino }
  );
}

/**
 * Comprobación de integridad de la base del panel. Devuelve null si está sana,
 * o el detalle del problema. Se ejecuta al arrancar: detectar corrupción
 * temprano (disco, apagón…) vale más que descubrirla con un fallo raro.
 *
 * Falla (rechaza) solo si el hilo no ha podido hacer la comprobación: eso no
 * dice nada del estado de la base.
 */
export function comprobarIntegridad(origen = rutaDeLaBase()): Promise<string | null> {
  return ejecutarEnHilo<string | null>(
    `try {
       const db = new Database(datos.origen, { fileMustExist: true });
       try {
         const filas = db.pragma('integrity_check').map((f) => f.integrity_check);
         if (filas.length === 1 && filas[0] === 'ok') return null;
         return filas.join('; ').slice(0, 1000) || 'resultado vacío';
       } finally { db.close(); }
     } catch (err) {
       return 'no se pudo comprobar: ' + (err && err.message || err);
     }`,
    { origen }
  ).resultado;
}
