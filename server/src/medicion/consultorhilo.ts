/**
 * El hilo que calcula lo que enseña la analítica completa. Solo lo arranca
 * `consultor.ts`. Abre los dos ficheros en modo de solo lectura.
 */
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { Almacen, FICHEROS } from './almacen';
import { exigirFicherosNormales } from './fichero';
import { datosDeVisitante, detalle, resumenes, visitas, visitasCsv } from './consultas';

export const OPERACIONES = { resumenes, detalle, visitas, visitasCsv, datosDeVisitante };

function abrir(fichero: string): Database.Database {
  const ruta = path.join(workerData as string, fichero);
  exigirFicherosNormales(ruta);
  const db = new Database(ruta, { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  db.pragma('temp_store = MEMORY');
  return db;
}

if (parentPort) {
  const puerto = parentPort;
  const a: Almacen = { medicion: abrir(FICHEROS.medicion), recorridos: abrir(FICHEROS.recorridos) };
  puerto.on('message', ({ op, args }: { op: keyof typeof OPERACIONES; args: unknown[] }) => {
    try {
      const hacer = OPERACIONES[op] as (a: Almacen, ...args: unknown[]) => unknown;
      puerto.postMessage({ dato: hacer(a, ...args) });
    } catch (err) {
      puerto.postMessage({ error: (err as Error).message });
    }
  });
}
