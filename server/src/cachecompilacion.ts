/**
 * Limpieza automática de la caché de compilación de Docker.
 *
 * Sin límite crece hasta llenar el disco (llegó a 381 GB). Docker apunta cuándo
 * se usó por última vez cada pieza, y compilar un servicio renueva la fecha de
 * las que reutiliza: la que lleva días sin usarse es de una versión o de un
 * servicio que ya no está, y es la que sobra.
 *
 * Son dos podas y no una con los dos filtros: juntos, Docker solo aplica el
 * tope a la caché antigua, y con mucha caché reciente no libera nada.
 *
 * Solo toca caché de compilación, que se regenera: nunca imágenes ni volúmenes.
 */
import { execFile } from 'child_process';
import { auditSystem } from './audit';

/** Sin usarse durante este tiempo, la caché sobra. */
export const CACHE_SIN_USO = '168h';
/** Tope de la que queda; al pasarlo, Docker quita primero la menos usada. */
export const CACHE_TOPE = '20GB';
/** Repaso para los servidores en los que no se despliega. */
const REPASO_MS = 24 * 3600_000;
const TIMEOUT_MS = 5 * 60_000;

export type EjecutarDocker = (args: string[]) => Promise<string>;

const ejecutarDocker: EjecutarDocker = (args) =>
  new Promise((resolve, reject) => {
    execFile('docker', args, { timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) =>
      err ? reject(err) : resolve(String(stdout)),
    );
  });

const PODA = ['builder', 'prune', '-f'];

/** Lo liberado según la salida de Docker, o null si no ha liberado nada. */
export function liberado(salida: string): string | null {
  const total = salida.match(/^Total(?: reclaimed space)?:\s*(\S+)/im)?.[1];
  return !total || /^0(\.0+)?\s*B$/i.test(total) ? null : total;
}

/** Quita la caché sin uso y después aplica el tope. Devuelve lo liberado en cada paso. */
export async function podarCache(docker: EjecutarDocker = ejecutarDocker): Promise<string[]> {
  const salidas = [await docker([...PODA, '--filter', `until=${CACHE_SIN_USO}`])];
  salidas.push(
    await docker([...PODA, '--max-used-space', CACHE_TOPE]).catch(() =>
      // Docker anterior a la 28: el mismo tope se llama de otra forma.
      docker([...PODA, '--keep-storage', CACHE_TOPE]),
    ),
  );
  return salidas.map(liberado).filter((l): l is string => l !== null);
}

let enCurso: Promise<void> | null = null;
let ultima = 0;

/**
 * Poda en segundo plano, tras un despliegue correcto. Nunca lanza, y varias
 * peticiones a la vez (un despliegue de varios servicios) comparten una sola.
 */
export function limpiarCacheCompilacion(
  log: (msg: string) => void = () => {},
  docker: EjecutarDocker = ejecutarDocker,
): Promise<void> {
  enCurso ??= podarCache(docker)
    .then((pasos) => {
      if (pasos.length) auditSystem('cache_compilacion_podada', `liberado: ${pasos.join(' + ')}`);
    })
    .catch((err: any) => log(`Caché de compilación: ${err?.message || err}`))
    .finally(() => {
      ultima = Date.now();
      enCurso = null;
    });
  return enCurso;
}

/** Repaso diario desde el planificador: la caché envejece aunque no se despliegue. */
export function cacheCompilacionTick(
  ahora: number,
  log?: (msg: string) => void,
  docker: EjecutarDocker = ejecutarDocker,
): Promise<void> | null {
  return ahora - ultima < REPASO_MS ? null : limpiarCacheCompilacion(log, docker);
}
