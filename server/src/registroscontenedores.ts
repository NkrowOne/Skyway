/**
 * Los registros de los contenedores (con las IP de las visitas) duran 90 días
 * como máximo: es el plazo que da la política de privacidad (Legal). El tamaño
 * lo acota Docker (`max-size` y `max-file`, en `docker/containers.ts` y en los
 * compose); los días, esta tarea.
 *
 * Alcanza a TODOS los contenedores del servidor que usan json-file: los
 * servicios de los clientes, Skyway, Traefik y la pila de correo de Mailway,
 * también los que no se vuelven a desplegar. Una vez al día se lanza la propia
 * imagen de Skyway con `tools/recortar-registros.ts`, sin red, sin permisos
 * adicionales y con una sola carpeta montada. No abre nada nuevo: Skyway ya
 * controla Docker con su socket.
 */
import os from 'os';
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { getSetting, resolveAlertsByDedupe, setSetting } from './db';
import { docker, dockerAvailable, dockerQuery } from './docker/client';
import { demuxLogBuffer } from './docker/containers';
import type { ResultadoRecorte } from './tools/recortar-registros';

export const DIAS_REGISTROS = 90;
const DIA_MS = 86_400_000;
/** Tras un fallo se vuelve a intentar antes de un día. */
const REINTENTO_MS = 60 * 60_000;
const TOPE_MS = 30 * 60_000;
const CLAVE_ULTIMA = 'registros:ultimo_recorte';
const NOMBRE = 'skyway-recorte-registros';
const AVISO = 'registros:recorte';

let enCurso = false;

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

/** Lanza el recorte y espera su resultado. */
export async function recortarAhora(ahora = Date.now()): Promise<ResultadoRecorte | null> {
  const imagen = await imagenPropia();
  if (!imagen) return null;
  const raiz = ((await dockerQuery.info()) as { DockerRootDir?: string }).DockerRootDir || '/var/lib/docker';
  await quitar(NOMBRE); // el de un arranque que se cortó a mitad
  const c = await docker.createContainer({
    name: NOMBRE,
    Image: imagen,
    Cmd: ['node', 'server/dist/tools/recortar-registros.js', '/registros', String(ahora - DIAS_REGISTROS * DIA_MS)],
    Labels: { 'skyway.managed': 'true', 'skyway.probe': 'true' },
    HostConfig: {
      NetworkMode: 'none',
      Binds: [`${raiz}/containers:/registros`],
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
    return JSON.parse(salida.split('\n').pop() ?? '') as ResultadoRecorte;
  } finally {
    clearTimeout(reloj);
    await quitar(c.id);
  }
}

/** Tarea del planificador: una vez al día. Nunca lanza. */
export async function registrosContenedoresTick(ahora = Date.now()): Promise<ResultadoRecorte | null> {
  if (enCurso) return null;
  enCurso = true;
  try {
    const ultima = Number(getSetting(CLAVE_ULTIMA) ?? 0);
    if (Number.isFinite(ultima) && ahora - ultima < DIA_MS) return null;
    if (!(await dockerAvailable())) return null;
    setSetting(CLAVE_ULTIMA, String(ahora));
    const r = await recortarAhora(ahora);
    if (r && r.errores > 0) throw new Error(`${r.errores} de ${r.revisados} ficheros no se han podido revisar`);
    if (r) resolveAlertsByDedupe(AVISO);
    if (r && r.recortados > 0) auditSystem('registros_recortados', `${r.recortados} ficheros, ${Math.round(r.bytes / 1024)} KB`);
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
