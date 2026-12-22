/**
 * Limpieza automática de la caché de compilación de Docker.
 *
 * Los builds acumulan capas de caché sin límite: en producción llegó a 381 GB
 * de los 540 del disco. Solo se poda la caché de compilación, nunca imágenes
 * ni volúmenes, y con `--keep-storage` se deja un colchón para que los próximos
 * builds sigan siendo rápidos. Se ejecuta sin shell (argumentos separados) y
 * con tope de tiempo, para que un daemon atascado no bloquee el ciclo.
 */
import { execFile } from 'child_process';
import { hostDisk } from './disk';

/** Por encima de este uso del disco se poda la caché. */
export const UMBRAL_PODA_PCT = 80;
/** Espacio de caché que se conserva tras la poda, para no romper la caché de builds. */
export const CACHE_CONSERVADA = '20GB';
const TIMEOUT_MS = 5 * 60_000;

/** Decide si toca podar, dado el uso del disco en porcentaje. Función pura. */
export function debePodarCache(usadoPct: number, umbralPct = UMBRAL_PODA_PCT): boolean {
  return Number.isFinite(usadoPct) && usadoPct >= umbralPct;
}

/** Argumentos del comando de poda. Fijos: nada de la petición ni del entorno entra aquí. */
export function argumentosPoda(keepStorage = CACHE_CONSERVADA): string[] {
  return ['builder', 'prune', '-f', '--keep-storage', keepStorage];
}

/** Poda la caché de compilación. Devuelve el texto de Docker con lo liberado. */
export function podarCacheCompilacion(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('docker', argumentosPoda(), { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(new Error(`docker builder prune: ${err.message}`));
      resolve(String(stdout).match(/Total:\s*(.+)/i)?.[1]?.trim() ?? '');
    });
  });
}

/**
 * Una vuelta del ciclo: lee el uso del disco y, si pasa del umbral, poda.
 * Devuelve lo liberado, o null si no hacía falta. Nunca lanza.
 */
export async function cacheCompilacionTick(): Promise<string | null> {
  const disco = await hostDisk().catch(() => null);
  if (!disco || disco.total <= 0) return null;
  const usadoPct = ((disco.total - disco.free) / disco.total) * 100;
  if (!debePodarCache(usadoPct)) return null;
  return await podarCacheCompilacion().catch(() => null);
}
