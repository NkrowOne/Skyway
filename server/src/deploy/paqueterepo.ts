/**
 * El código de un repositorio en un solo fichero (`git bundle`: todas sus ramas
 * y etiquetas, con su historia), para las copias externas
 * (`copiasrepositorios.ts`). Con él, una web se puede volver a construir aunque
 * el repositorio o la cuenta de GitHub se pierdan.
 *
 * El despliegue trae solo el último commit (`builder.ts`, `cloneRepo`); aquí
 * hace falta entero, así que es otro clon.
 */
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

/** Tope de la descarga: trae toda la historia, no solo el último commit. */
const DESCARGA_MAX_MS = 10 * 60_000;
/** Tope de lo que ocupa un repositorio: el disco del servidor es también el de las webs. */
export const TOPE_REPOSITORIO_BYTES = 2 * 1024 ** 3;
/** Lo que tiene que quedar libre en el disco después de descargarlo. */
const LIBRE_MINIMO_BYTES = 5 * 1024 ** 3;
export const PREFIJO_TEMPORAL = 'skyway-repositorio-';
/** Lo que dejó un proceso cortado: ninguna descarga dura tanto. */
const RESTO_MS = 60 * 60_000;

/** Nada del entorno ni del repositorio cambia lo que hace git: ni ayudantes de credenciales, ni hooks, ni plantillas. */
const GIT_AISLADO = ['-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null', '-c', 'init.templateDir='];

/**
 * Entorno de git con la credencial. Va aquí y no en la dirección para que no
 * aparezca en la lista de procesos ni quede en la configuración del clon, y
 * solo se envía a ese servidor.
 */
export function entornoGit(url: URL, token: string | null): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    // Nunca un protocolo que ejecute una orden (ext::), lea el disco (file://) o vaya sin cifrar.
    GIT_ALLOW_PROTOCOL: 'https',
  };
  if (!token) return base;
  return {
    ...base,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${url.origin}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  };
}

function ocupa(dir: string): number {
  let total = 0;
  for (const nombre of fs.readdirSync(dir, { recursive: true }) as string[]) {
    try {
      const f = fs.lstatSync(path.join(dir, nombre));
      if (f.isFile()) total += f.size;
    } catch {
      /* git mueve y borra ficheros mientras descarga */
    }
  }
  return total;
}

const enMB = (bytes: number) => `${Math.ceil(bytes / 1024 ** 2)} MB`;

type Salida = 'inherit' | number;

/** Las causas habituales, en palabras. Lo demás no se repite: git puede escribir la dirección con su credencial. */
function causa(error: string): string {
  if (/empty bundle/i.test(error)) return ': está vacío';
  if (/authentication failed|could not read username|not found|returned error: 40[134]/i.test(error)) {
    return ': no existe o la conexión de GitHub no tiene acceso';
  }
  if (/could not resolve host|failed to connect|connection|timed out|returned error: 5\d\d/i.test(error)) return ': no responde';
  return '';
}

function git(
  args: string[],
  opts: { entorno: NodeJS.ProcessEnv; dir: string; motivo: string; salida?: Salida; tope?: number; plazoMs?: number },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn('git', [...GIT_AISLADO, ...args], {
      cwd: opts.dir,
      env: { ...process.env, ...opts.entorno },
      stdio: ['ignore', opts.salida ?? 'ignore', 'pipe'],
    });
    let corte: string | null = null;
    let error = '';
    p.stderr?.on('data', (d: Buffer) => {
      if (error.length < 4000) error += d.toString();
    });
    const cortar = (motivo: string) => {
      corte = motivo;
      p.kill('SIGKILL');
    };
    const plazo = setTimeout(() => cortar('ha superado el tiempo máximo'), opts.plazoMs ?? DESCARGA_MAX_MS);
    const { tope } = opts;
    const medida = tope
      ? setInterval(() => {
          if (ocupa(opts.dir) > tope) cortar(`ocupa más de ${enMB(tope)}`);
        }, 500)
      : null;
    const fin = () => {
      clearTimeout(plazo);
      if (medida) clearInterval(medida);
    };
    p.on('error', () => {
      fin();
      reject(new Error(`${opts.motivo}: no se ha podido ejecutar git.`));
    });
    p.on('close', (codigo) => {
      fin();
      if (corte) reject(new Error(`${opts.motivo}: ${corte}.`));
      else if (codigo !== 0) reject(new Error(`${opts.motivo}${causa(error)}.`));
      else resolve();
    });
  });
}

function limpiarRestos(raiz: string): void {
  for (const nombre of fs.readdirSync(raiz)) {
    if (!nombre.startsWith(PREFIJO_TEMPORAL)) continue;
    const ruta = path.join(raiz, nombre);
    try {
      if (Date.now() - fs.statSync(ruta).mtimeMs > RESTO_MS) fs.rmSync(ruta, { recursive: true, force: true });
    } catch {
      /* otro proceso lo acaba de quitar */
    }
  }
}

export interface PaqueteRepositorio {
  /** Dirección HTTPS, sin credenciales. */
  url: string;
  token: string | null;
  /** Lo que dice GitHub que ocupa: se comprueba antes de descargar nada. */
  bytes: number;
  /** Dónde se escribe: la salida del proceso o un fichero ya abierto. */
  salida?: Salida;
  tope?: number;
  libreMinimo?: number;
  plazoMs?: number;
}

/**
 * Escribe el paquete de git del repositorio en `salida`. La copia lo recoge por
 * la salida estándar, así que el código no se queda en el servidor.
 */
export async function empaquetarRepositorio(opts: PaqueteRepositorio): Promise<void> {
  const url = new URL(opts.url);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('La dirección del repositorio no es válida.');
  const tope = opts.tope ?? TOPE_REPOSITORIO_BYTES;
  if (opts.bytes > tope) throw new Error(`El repositorio ocupa ${enMB(opts.bytes)} y el máximo es ${enMB(tope)}.`);
  const raiz = os.tmpdir();
  limpiarRestos(raiz);
  const disco = fs.statfsSync(raiz);
  if (disco.bavail * disco.bsize - opts.bytes < (opts.libreMinimo ?? LIBRE_MINIMO_BYTES)) {
    throw new Error('No hay sitio en el disco del servidor para descargar el repositorio.');
  }
  // Solo la puede leer este usuario (0700).
  const dir = fs.mkdtempSync(path.join(raiz, PREFIJO_TEMPORAL));
  try {
    // «--bare» trae ramas y etiquetas, sin submódulos; «--mirror» traería además una rama por cada petición de cambios.
    await git(['clone', '--bare', '--quiet', '--', url.toString(), 'repo.git'], {
      entorno: entornoGit(url, opts.token),
      dir,
      tope,
      plazoMs: opts.plazoMs,
      motivo: 'No se ha podido descargar el repositorio',
    });
    // Lo que se ha escrito entre la última medida y el final.
    const bytes = ocupa(dir);
    if (bytes > tope) throw new Error(`El repositorio ocupa ${enMB(bytes)} y el máximo es ${enMB(tope)}.`);
    // Un solo hilo: el mismo contenido da el mismo fichero y la copia siguiente apenas ocupa.
    await git(['-c', 'pack.threads=1', '-C', 'repo.git', 'bundle', 'create', '--quiet', '-', '--all'], {
      entorno: entornoGit(url, null),
      dir,
      salida: opts.salida ?? 'inherit',
      motivo: 'No se ha podido empaquetar el repositorio',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
