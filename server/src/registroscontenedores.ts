/**
 * Los registros de los contenedores (con las IP de las visitas) duran 90 días
 * como máximo: es el plazo que da la política de privacidad (Legal). El tamaño
 * lo acota Docker (`max-size` y `max-file`, en `docker/containers.ts` y en los
 * compose); los días, esta tarea.
 *
 * Alcanza a todos los contenedores del servidor que usan json-file, también los
 * que no se vuelven a desplegar, menos los de Mailway: hoy el registro de su
 * motor es la única copia del tráfico del correo, que la Ley 25/2007 obliga a
 * guardar 12 meses. Entrarán cuando Mailway tenga su propio almacén.
 *
 * Borra sin vuelta atrás, así que está apagado hasta que el administrador lo
 * activa con la sesión del navegador (Ajustes → Registros de los contenedores);
 * antes puede ver cuánto se quitaría. Lo hace la propia imagen de Skyway con
 * `tools/recortar-registros.ts`, sin red, sin permisos adicionales y con una
 * sola carpeta montada. No abre nada nuevo: Skyway ya controla Docker.
 */
import os from 'os';
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { getSetting, resolveAlertsByDedupe, setSetting } from './db';
import { docker, dockerAvailable, dockerQuery } from './docker/client';
import { demuxLogBuffer } from './docker/containers';
import type { Modo, ResultadoRecorte } from './tools/recortar-registros';

export const DIAS_REGISTROS = 90;
const DIA_MS = 86_400_000;
/** Tras un fallo se vuelve a intentar antes de un día. */
const REINTENTO_MS = 60 * 60_000;
const TOPE_MS = 30 * 60_000;
const CLAVE_ULTIMA = 'registros:ultimo_recorte';
const CLAVE_ACTIVO = 'registros:recorte_activo';
const NOMBRE = 'skyway-recorte-registros';
const AVISO = 'registros:recorte';

let enCurso = false;

export interface ResultadoRegistros extends ResultadoRecorte {
  /** Contenedores de Mailway, que no se tocan. */
  excluidos: number;
}

export const recorteActivo = () => getSetting(CLAVE_ACTIVO) === '1';

export function fijarRecorte(activo: boolean): void {
  setSetting(CLAVE_ACTIVO, activo ? '1' : '0');
  if (activo) setSetting(CLAVE_ULTIMA, '0'); // se nota en la próxima pasada, no mañana
  else resolveAlertsByDedupe(AVISO);
}

export const ultimoRecorte = (): number | null => Number(getSetting(CLAVE_ULTIMA)) || null;

/** De Mailway por su nombre fijo («mailway-mail»…) o por su proyecto de Compose. */
function esDeMailway(c: { Names?: string[]; Labels?: Record<string, string> }): boolean {
  return (c.Names ?? []).some((n) => n.startsWith('/mailway-')) || /mailway/i.test(c.Labels?.['com.docker.compose.project'] ?? '');
}

/** La imagen con la que corre este panel; null fuera de un contenedor (desarrollo). */
async function imagenPropia(): Promise<string | null> {
  for (const nombre of [os.hostname(), 'skyway']) {
    try {
      return (await dockerQuery.getContainer(nombre).inspect()).Image;
    } catch {
      /* no es este */
    }
  }
  return null;
}

async function quitar(id: string): Promise<void> {
  // `v`: el volumen anónimo que crea el VOLUME de la imagen.
  await docker.getContainer(id).remove({ force: true, v: true }).catch(() => undefined);
}

/** Lanza el recorte (o solo la cuenta) y espera su resultado. null si no corre en Docker. */
async function lanzar(modo: Modo, ahora: number): Promise<ResultadoRegistros | null> {
  const imagen = await imagenPropia();
  if (!imagen) return null;
  const todos = await dockerQuery.listContainers({ all: true });
  const ids = todos.filter((x) => !esDeMailway(x)).map((x) => x.Id);
  const raiz = ((await dockerQuery.info()) as { DockerRootDir?: string }).DockerRootDir || '/var/lib/docker';
  await quitar(NOMBRE); // el de un arranque que se cortó a mitad
  const c = await docker.createContainer({
    name: NOMBRE,
    Image: imagen,
    Cmd: ['node', 'server/dist/tools/recortar-registros.js', modo, '/registros', String(ahora - DIAS_REGISTROS * DIA_MS), ...ids],
    Labels: { 'skyway.managed': 'true', 'skyway.probe': 'true' },
    HostConfig: {
      NetworkMode: 'none',
      Binds: [`${raiz}/containers:/registros${modo === 'contar' ? ':ro' : ''}`],
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      Memory: 256 * 1024 * 1024,
    },
  });
  let reloj: NodeJS.Timeout | undefined;
  try {
    await c.start();
    const fin = await Promise.race([
      c.wait() as Promise<{ StatusCode: number }>,
      new Promise<never>((_, no) => {
        reloj = setTimeout(() => no(new Error('El recorte de registros ha tardado demasiado')), TOPE_MS);
        reloj.unref();
      }),
    ]);
    const salida = demuxLogBuffer((await c.logs({ follow: false, stdout: true, stderr: true, tail: 20 })) as unknown as Buffer).trim();
    if (fin.StatusCode !== 0) throw new Error(salida.slice(-300) || `código ${fin.StatusCode}`);
    return { ...(JSON.parse(salida.split('\n').pop() ?? '') as ResultadoRecorte), excluidos: todos.length - ids.length };
  } finally {
    clearTimeout(reloj);
    await quitar(c.id);
  }
}

export class RecorteEnCurso extends Error {}

/** Cuánto se quitaría ahora mismo, sin cambiar nada. */
export async function contarRegistros(ahora = Date.now()): Promise<ResultadoRegistros | null> {
  if (enCurso) throw new RecorteEnCurso('Ya se están revisando los registros. Vuelve a intentarlo en unos minutos.');
  enCurso = true;
  try {
    return await lanzar('contar', ahora);
  } finally {
    enCurso = false;
  }
}

/** Tarea del planificador: una vez al día y solo si está activado. Nunca lanza. */
export async function registrosContenedoresTick(ahora = Date.now()): Promise<ResultadoRegistros | null> {
  if (enCurso || !recorteActivo()) return null;
  enCurso = true;
  try {
    const ultima = Number(getSetting(CLAVE_ULTIMA) ?? 0);
    if (Number.isFinite(ultima) && ahora - ultima < DIA_MS) return null;
    if (!(await dockerAvailable())) return null;
    setSetting(CLAVE_ULTIMA, String(ahora));
    const r = await lanzar('recortar', ahora);
    if (r && r.recortados > 0) auditSystem('registros_recortados', `${r.recortados} ficheros, ${r.bytes} bytes`);
    if (r && r.errores + r.ilegibles > 0) {
      throw new Error(`${r.errores} ficheros sin revisar y ${r.ilegibles} con una línea ilegible, que se conserva con todo lo posterior`);
    }
    if (r) resolveAlertsByDedupe(AVISO);
    return r;
  } catch (err) {
    setSetting(CLAVE_ULTIMA, String(ahora - DIA_MS + REINTENTO_MS));
    fireAlert({
      severity: 'warning',
      type: 'registros_contenedores',
      title: 'Registros sin recortar a 90 días',
      message: `No se han podido recortar los registros de los contenedores: ${(err instanceof Error ? err.message : 'error').slice(0, 300)}`,
      explanation: 'La política de privacidad dice que duran 90 días como máximo. Se vuelve a intentar cada hora.',
      dedupeKey: AVISO,
    });
    return null;
  } finally {
    enCurso = false;
  }
}
