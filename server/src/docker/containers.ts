import crypto from 'crypto';
import Docker from 'dockerode';
import { PassThrough } from 'stream';
import { StringDecoder } from 'string_decoder';
import { docker, dockerQuery } from './client';
import { olvidarEtiquetas } from './etiquetas';
import { baselineFrom, CpuBaseline, cpuPercentFromBaseline, cpuPercentFromDocker, DockerStatsSample, memoriaEnUso } from './cpu';
import { countStrictlyBefore } from './logcursor';
import { EDGE_NETWORK, ensureNetwork, projectNetworkName } from './networks';
import { erroresDeServicio } from '../paginaerrortraefik';
import { RedCompartida, redesCompartidas } from '../shares';
import { tlsEnabled } from '../tls';
import { ContainerState, ProjectRow, PuertoExtra, ServiceRow, ServiceRuntime, ServiceStats } from '../types';
import { lineSplitter, nombreBaseDocker } from '../util';
import { mideVisitas, rutasMedidas } from '../visitasregla';

export function containerName(project: ProjectRow, service: ServiceRow): string {
  return nombreBaseDocker(project.slug, service.slug);
}

/** Nombre del contenedor de la réplica i (la 1 conserva el nombre canónico). */
export function replicaName(project: ProjectRow, service: ServiceRow, index: number): string {
  const base = containerName(project, service);
  return index <= 1 ? base : `${base}-r${index}`;
}

export function configuredReplicas(service: ServiceRow): number {
  if (service.type === 'database') return 1;
  const n = (service.config as any).replicas;
  return Number.isInteger(n) && n > 1 ? Math.min(n, 10) : 1;
}

/**
 * Estado agregado de un servicio a partir de los estados de sus réplicas,
 * con una única semántica para todo el panel: si ALGUNA réplica corre, el
 * servicio sirve tráfico ('running' — el badge de réplicas ya marca las
 * caídas); si ninguna corre, gana el estado más informativo.
 */
export function aggregateReplicaState(states: ContainerState[]): ContainerState {
  if (states.length === 0) return 'unknown';
  const has = (s: ContainerState) => states.includes(s);
  if (has('running')) return 'running';
  for (const s of ['restarting', 'exited', 'dead', 'paused', 'removing', 'created'] as ContainerState[]) {
    if (has(s)) return s;
  }
  if (states.every((s) => s === 'not_created')) return 'not_created';
  return has('unknown') ? 'unknown' : states[0];
}

/** Todos los contenedores del servicio por label (incluye réplicas y restos de swaps). */
export async function listServiceContainers(serviceId: string): Promise<{ id: string; name: string }[]> {
  const list = await dockerQuery.listContainers({
    all: true,
    filters: { label: [`skyway.service=${serviceId}`] } as any,
  });
  return list.map((c) => ({ id: c.Id, name: (c.Names?.[0] || c.Id).replace(/^\//, '') }));
}

export function volumeName(project: ProjectRow, service: ServiceRow, suffix = 'data'): string {
  return `${nombreBaseDocker(project.slug, service.slug)}-${suffix}`;
}

/**
 * Volúmenes con nombre que monta un servicio: el de datos si es una base de
 * datos y los de `config.volumes` (rutas persistentes de repos e imágenes,
 * pilas, importaciones). Es la lista que mide el uso de disco y la que borra
 * el borrado del servicio.
 */
export function serviceVolumeNames(project: ProjectRow, service: ServiceRow): string[] {
  const names = new Set<string>();
  if (service.type === 'database') names.add(volumeName(project, service));
  for (const v of ((service.config as { volumes?: { name: string }[] }).volumes ?? [])) {
    if (v?.name) names.add(v.name);
  }
  return [...names];
}

/** `signal` aborta la petición al daemon (el muestreador la corta al vencer su plazo). */
export async function findContainer(name: string, signal?: AbortSignal): Promise<Docker.ContainerInspectInfo | null> {
  try {
    return await dockerQuery.getContainer(name).inspect(signal ? { abortSignal: signal } : undefined);
  } catch {
    return null;
  }
}

/**
 * El último código de salida, o null si está en marcha. Mientras espera para reiniciarse, Docker lo da
 * por «en marcha» (`Running` y `Restarting` a la vez): ahí el código es justo lo que explica el bucle.
 */
const codigoDeSalida = (st: Docker.ContainerInspectInfo['State']): number | null => (st.Running && !st.Restarting ? null : st.ExitCode);

export async function getRuntime(name: string, signal?: AbortSignal): Promise<ServiceRuntime> {
  const info = await findContainer(name, signal);
  if (!info) {
    return { state: 'not_created', startedAt: null, exitCode: null, restartCount: 0, image: null };
  }
  const st = info.State;
  return {
    state: (st.Status as ServiceRuntime['state']) || 'unknown',
    startedAt: st.Running ? st.StartedAt : null,
    exitCode: codigoDeSalida(st),
    restartCount: info.RestartCount || 0,
    image: info.Config?.Image || null,
  };
}

/**
 * `docker stop -t <graceSeconds>`: SIGTERM y, si el proceso no ha terminado en
 * ese plazo, SIGKILL. Los 10 s por defecto son los de siempre y los conserva
 * quien no trae su propia gracia (el borrado de servicios y proyectos); las
 * paradas de una copia en servicio van por `pararConGracia`.
 */
export async function stopContainer(name: string, graceSeconds = 10): Promise<void> {
  const c = docker.getContainer(name);
  try {
    await c.stop({ t: graceSeconds });
  } catch (err: any) {
    if (err?.statusCode !== 304 && err?.statusCode !== 404) throw err;
  }
}

export async function startContainer(name: string): Promise<void> {
  try {
    await docker.getContainer(name).start();
  } catch (err: any) {
    if (err?.statusCode !== 304) throw err;
  }
}

export async function restartContainer(name: string, graceSeconds = 10): Promise<void> {
  await docker.getContainer(name).restart({ t: graceSeconds });
}

/** Líneas de la salida del comando al parar que se copian al registro. */
const LINEAS_COMANDO_PARADA = 20;
/** Error del runtime OCI cuando la imagen no tiene el `sh` con que se lanza el comando al parar. */
const SIN_SH_RE = /exec: "sh": (executable file not found|no such file or directory)/;

/**
 * Ejecuta el comando al parar dentro del contenedor, con `gracia` segundos de
 * plazo (al menos uno). El texto viaja en la variable `SKYWAY_STOP_CMD` del
 * exec y la orden es fija (`eval "$SKYWAY_STOP_CMD"`): nunca se interpola en
 * un shell, ni del host ni del contenedor. Un fallo (sin `sh` en la imagen, un
 * código distinto de 0, el plazo vencido) se registra y no impide la parada:
 * el comando es una cortesía previa al SIGTERM, no una condición.
 *
 * Con `salida: false` solo se registra el resultado (el código), no lo que el
 * comando escribió: es lo que piden las acciones del panel, cuyo registro es el
 * del servidor y no el del despliegue, y un comando puede imprimir un secreto.
 */
export async function ejecutarComandoParada(
  name: string,
  comando: string,
  graciaSegundos: number,
  log?: (l: string) => void,
  opts: { salida?: boolean } = {},
): Promise<'ok' | 'fallo' | 'plazo'> {
  const plazo = Math.max(1, graciaSegundos);
  try {
    const res = await execInContainer(name, 'eval "$SKYWAY_STOP_CMD"', {
      env: [`SKYWAY_STOP_CMD=${comando}`],
      timeoutMs: plazo * 1000,
      maxOutput: 8000,
    });
    // Sin `sh` en la imagen (distroless, scratch), Docker no llega a ejecutar
    // nada: responde 126/127 y el error del runtime OCI como única salida. Con
    // Docker real se ve «terminó con el código 127» seguido de ese texto, que
    // parece un fallo del comando escrito en Ajustes; se dice qué pasa.
    if (!res.timedOut && (res.exitCode === 126 || res.exitCode === 127) && SIN_SH_RE.test(res.output)) {
      log?.(
        `⚠ La imagen de ${name} no incluye «sh»: el comando al parar no se puede ejecutar y se continúa con SIGTERM. ` +
          'Elimina el comando al parar en Ajustes del servicio → Despliegue y parada, o usa una imagen que incluya «sh».',
      );
      return 'fallo';
    }
    const lineas = res.output
      .split('\n')
      .map((l) => l.replace(/\r$/, ''))
      .filter((l) => l.trim())
      .slice(-LINEAS_COMANDO_PARADA);
    const estado = res.timedOut ? 'plazo' : res.exitCode === 0 ? 'ok' : 'fallo';
    log?.(
      estado === 'plazo'
        ? `⚠ El comando al parar de ${name} no terminó en ${plazo} s: se continúa con SIGTERM.`
        : estado === 'ok'
          ? `Comando al parar de ${name} ejecutado (código 0).`
          : `⚠ El comando al parar de ${name} terminó con el código ${res.exitCode ?? 'desconocido'}: se continúa con SIGTERM.`,
    );
    if (opts.salida !== false) for (const l of lineas) log?.(`  ${l}`);
    return estado;
  } catch (err: any) {
    log?.(`⚠ No se pudo ejecutar el comando al parar en ${name} (${err?.message || err}): se continúa con SIGTERM.`);
    return 'fallo';
  }
}

export interface ResultadoParada {
  existia: boolean;
  /** Terminó con SIGKILL al agotar la gracia (137, sin OOMKilled). */
  forzada: boolean;
  comando: 'ok' | 'fallo' | 'plazo' | null;
  /**
   * La copia se creó sin el init de Docker y lo recibiría al volver a
   * desplegar (su imagen no trae un proceso de inicio propio): una parada
   * forzada de una copia así se arregla volviendo a desplegar una vez.
   */
  sinInit: boolean;
}

/**
 * Procesos de inicio que una imagen ya trae como PID 1: con ellos no se añade
 * el de Docker. s6-overlay (`/init`), systemd o el `my_init` de phusion se
 * niegan a arrancar si no son el PID 1; tini, dumb-init y compañía ya
 * entregan las señales y, debajo de otro init, solo protestan en el registro.
 */
const INITS_PROPIOS = new Set([
  'init',
  'systemd',
  'my_init',
  's6-svscan',
  'tini',
  'tini-static',
  'dumb-init',
  'docker-init',
  'catatonit',
]);

/**
 * Pura. El proceso de inicio propio con que arranca la imagen, o null si no
 * trae ninguno y el contenedor debe ir con `Init` (ver `runServiceContainer`).
 * `entrypoint` y `cmd` son los efectivos (los del contenedor o, sin
 * sustitución, los de la imagen) y `env` el de la imagen, en forma `CLAVE=valor`:
 * una imagen con variables `S6_*` usa s6-overlay aunque lo lance desde un
 * script de entrada que acaba en `exec /init`.
 */
export function initPropioDeLaImagen(
  entrypoint: readonly string[] | null | undefined,
  cmd: readonly string[] | null | undefined,
  env: readonly string[] | null | undefined,
): string | null {
  const argv = entrypoint && entrypoint.length > 0 ? entrypoint : cmd ?? [];
  const primero = (argv[0] ?? '').trim();
  const binario = primero.split('/').pop() ?? '';
  if (INITS_PROPIOS.has(binario)) return primero;
  if ((env ?? []).some((e) => e.startsWith('S6_'))) return 's6-overlay';
  return null;
}

/**
 * Si el contenedor de un servicio con esta imagen (y este arranque) va con
 * `Init`: sí, salvo que la imagen traiga su propio proceso de inicio. `cmd` y
 * `entrypoint` son los que pondrá Skyway (null: los de la imagen; `entrypoint`
 * vacío: se aparta el de la imagen). Una imagen que no se puede inspeccionar
 * va con `Init`: si el daemon no lo tiene, `runServiceContainer` lo retira.
 */
export async function initParaServicio(
  image: string,
  cmd: string[] | null,
  entrypoint: string[] | null,
): Promise<{ init: boolean; propio: string | null }> {
  try {
    const info = await dockerQuery.getImage(image).inspect();
    const ep = entrypoint ?? ((info.Config?.Entrypoint as string[] | null) || []);
    const c = cmd ?? ((info.Config?.Cmd as string[] | null) || []);
    const propio = initPropioDeLaImagen(ep, c, info.Config?.Env ?? []);
    return { init: propio === null, propio };
  } catch {
    return { init: true, propio: null };
  }
}

/** Estado de un contenedor; `null` solo si Docker responde que no existe (404). */
async function inspeccionar(name: string): Promise<Docker.ContainerInspectInfo | null> {
  try {
    return await dockerQuery.getContainer(name).inspect();
  } catch (err: any) {
    if (err?.statusCode === 404) return null;
    throw err;
  }
}

/**
 * Parada limpia de una copia de un servicio: el comando al parar (si lo hay y
 * la copia está en marcha), después `docker stop -t <gracia>` (SIGTERM y, al
 * agotar la gracia, SIGKILL) y, por último, si terminó por el SIGKILL.
 *
 * Antes las copias que se descartaban («--next», la réplica nueva que fallaba,
 * los restos de un intercambio) se retiraban con `remove --force`, que es un
 * SIGKILL directo: un bot a mitad de responder o un worker a mitad de un
 * trabajo no tenía ocasión de cerrar. Y la gracia era fija (10 s).
 *
 * La parada forzada se distingue por el código 137 sin `OOMKilled` y después
 * de agotar la gracia: un 137 inmediato es otra cosa (el contenedor ya estaba
 * así). En una copia sin `Init` casi siempre es la aplicación como PID 1, que
 * no recibe la señal (ver `runServiceContainer`); con `Init`, una aplicación
 * que la recibe y no termina. El aviso dice cuál de las dos y cómo arreglarlo.
 * `initEnServicio` indica que las copias del servicio van con `Init` (las de
 * aplicación; las bases de datos, no): una copia anterior a eso se marca
 * `sinInit`, porque la arregla volver a desplegar.
 *
 * Solo un 404 de Docker es «no existe» (`existia: false`, sin lanzar). Antes se
 * consultaba con `findContainer`, que convierte cualquier error en «no existe»:
 * con el daemon lento (la consulta vence a los 30 s) la copia no se paraba,
 * seguía en marcha junto a la nueva y acababa retirada con `remove --force`.
 * Ahora, si no se puede consultar, se para igualmente (sin el comando, porque
 * no se sabe si está en marcha) y un fallo de la parada se propaga: quien
 * llama decide (restaurar la versión anterior, responder con error).
 */
export async function pararConGracia(
  name: string,
  opts: {
    graciaSegundos: number;
    comando?: string | null;
    log?: (l: string) => void;
    salidaComando?: boolean;
    initEnServicio?: boolean;
  },
): Promise<ResultadoParada> {
  const gracia = Math.max(0, Math.floor(opts.graciaSegundos));
  let antes: Docker.ContainerInspectInfo | null | undefined;
  try {
    antes = await inspeccionar(name);
  } catch (err: any) {
    opts.log?.(`⚠ No se pudo consultar el estado de ${name} (${err?.message || err}): se detiene igualmente.`);
    antes = undefined;
  }
  if (antes === null) return { existia: false, forzada: false, comando: null, sinInit: false };
  const conInit = antes?.HostConfig?.Init === true;
  const sinInit =
    opts.initEnServicio === true &&
    !!antes &&
    !conInit &&
    initPropioDeLaImagen(antes.Config?.Entrypoint as string[] | null, antes.Config?.Cmd, antes.Config?.Env) === null;
  let comando: ResultadoParada['comando'] = null;
  if (antes?.State?.Running && opts.comando) {
    comando = await ejecutarComandoParada(name, opts.comando, gracia, opts.log, { salida: opts.salidaComando });
  }
  const inicio = Date.now();
  try {
    await docker.getContainer(name).stop({ t: gracia });
  } catch (err: any) {
    // 304: ya estaba parado. 404: desapareció entre la consulta y la parada.
    if (err?.statusCode === 404) return { existia: false, forzada: false, comando, sinInit };
    if (err?.statusCode !== 304) throw err;
  }
  const tardo = Date.now() - inicio;
  const despues = await inspeccionar(name).catch(() => null);
  const st = despues?.State;
  const forzada =
    !!st && !st.Running && st.ExitCode === 137 && !st.OOMKilled && gracia > 0 && tardo >= gracia * 1000 * 0.9;
  if (forzada) {
    const aviso = `⚠ ${name} no terminó con SIGTERM en ${gracia} s y se detuvo con SIGKILL.`;
    opts.log?.(
      conInit
        ? `${aviso} La aplicación recibe SIGTERM: si tiene un manejador, tiene que cerrar y salir. Aumenta la gracia de ` +
            'parada en Ajustes del servicio solo si necesita más tiempo para cerrar.'
        : sinInit
          ? `${aviso} Esta copia se creó sin init y la aplicación, como proceso principal del contenedor, no recibe la ` +
              'señal. Las copias que crea un despliegue incluyen un init que se la entrega: tras volver a desplegar, la parada ' +
              'es inmediata.'
          : `${aviso} Si la aplicación es el proceso principal del contenedor, tiene que atender SIGTERM (cerrar y salir): ` +
              'sin un manejador, el sistema descarta la señal. Si el comando de arranque es una sola orden, empiézalo con ' +
              '«exec». Aumenta la gracia de parada en Ajustes del servicio solo si el proceso ya atiende SIGTERM y necesita ' +
              'más tiempo para cerrar.',
    );
  }
  return { existia: true, forzada, comando, sinInit };
}

/**
 * Retira un contenedor (aunque esté en marcha). Con `anonymousVolumes` se
 * llevan también sus volúmenes ANÓNIMOS —los que crea un `VOLUME` de la imagen
 * en una ruta que Skyway no monta, como el `/data/configdb` de Mongo—, que sin
 * su contenedor ya no se pueden atribuir a nadie. Docker nunca borra con esto
 * un volumen con nombre: los datos de los servicios no corren peligro. Solo lo
 * piden los borrados de proyecto y de servicio.
 */
export async function removeContainer(name: string, opts: { anonymousVolumes?: boolean } = {}): Promise<void> {
  try {
    await docker.getContainer(name).remove({ force: true, v: opts.anonymousVolumes === true });
  } catch (err: any) {
    if (err?.statusCode !== 404) throw err;
  }
}

export async function removeVolume(name: string): Promise<void> {
  try {
    await docker.getVolume(name).remove({ force: true });
  } catch {
    // best-effort
  }
}

/**
 * Quita una etiqueta de imagen. SIN `force`: con él Docker desetiqueta aunque
 * un contenedor la esté usando, y la purga de imágenes antiguas podía dejar al
 * servicio en marcha con una imagen sin nombre (y sin rollback posible). El
 * conflicto se deja por escrito en vez de tragárselo.
 */
export async function removeImage(tag: string, log?: (line: string) => void): Promise<void> {
  try {
    await dockerQuery.getImage(tag).remove();
    olvidarEtiquetas();
  } catch (err: any) {
    if (err?.statusCode === 409) {
      log?.(`⚠ La imagen ${tag} está en uso por un contenedor: no se purga.`);
    }
    // 404 (ya no existe) y demás: best-effort
  }
}

/**
 * Referencia de imagen tal y como la admite Docker (registro, ruta, etiqueta
 * o digest). Rechaza cualquier cosa que empiece por «-»: puesta como
 * posicional de la CLI la tomaría por una opción.
 */
const IMAGE_REF = /^[a-z0-9][a-z0-9._\-/:@]*$/i;

export function assertImageRef(image: string): string {
  if (!IMAGE_REF.test(image)) {
    throw new Error(`Referencia de imagen no válida: «${image.slice(0, 80)}»`);
  }
  return image;
}

/**
 * Cómo pasarle un comando de arranque a una imagen, según su ENTRYPOINT.
 *
 * Nixpacks construye con `ENTRYPOINT ["/bin/bash","-l","-c"]` y deja el comando
 * en el CMD. Si ahí se mete un `['sh','-c','...']`, `bash -l -c` toma el PRIMER
 * argumento como el programa a ejecutar y los demás pasan a ser `$0` y `$1`:
 * arranca un `sh` pelado que lee EOF de una entrada vacía y **sale con 0 sin
 * escribir una línea**. El despliegue falla sin dejar rastro de por qué, y la
 * imagen construida con Dockerfile —que no lleva entrypoint— funcionaba.
 *
 * Con un entrypoint que ya es un shell, el comando va tal cual como CMD, que es
 * lo que hacen Nixpacks y Railway. Con uno que no lo es, se aparta: quien fija
 * un comando de arranque quiere ESE comando, no el envoltorio de la imagen.
 */
export async function startCommandSpec(
  image: string,
  startCmd: string,
): Promise<{ cmd: string[]; entrypoint?: string[]; replacedEntrypoint: string[] | null }> {
  let entry: string[] = [];
  try {
    const info = await dockerQuery.getImage(image).inspect();
    entry = (info.Config?.Entrypoint as string[] | null) || [];
  } catch {
    /* imagen no inspeccionable: se envuelve en un shell, como siempre */
  }
  if (entry.length === 0) return { cmd: ['sh', '-c', startCmd], replacedEntrypoint: null };
  if (isShellEntrypoint(entry)) return { cmd: [startCmd], replacedEntrypoint: null };
  return { cmd: ['sh', '-c', startCmd], entrypoint: [], replacedEntrypoint: entry };
}

/**
 * Lo mismo, en forma de argumentos de `docker run`: todo lo que va a partir de
 * las opciones. Lo usa quien lanza un contenedor efímero con la imagen del
 * usuario —el comando previo al despliegue, sin ir más lejos—, que tropezaba
 * con el mismo entrypoint y, peor, se daba por bueno: la migración no corría y
 * el despliegue seguía como si hubiera ido bien.
 */
export async function runArgsFor(image: string, command: string): Promise<string[]> {
  assertImageRef(image);
  const spec = await startCommandSpec(image, command);
  // entrypoint definido = hay que apartarlo, y en la CLI eso es --entrypoint.
  // El «--» cierra las opciones: a partir de ahí todo es posicional, venga
  // como venga escrito el nombre de la imagen. Quien llama pone esto al final.
  return spec.entrypoint ? ['--entrypoint', 'sh', '--', image, ...spec.cmd.slice(1)] : ['--', image, ...spec.cmd];
}

/** `["/bin/bash","-l","-c"]`, `["/bin/sh","-c"]`… es decir: ya envuelve un comando. */
function isShellEntrypoint(entry: string[]): boolean {
  if (entry[entry.length - 1] !== '-c') return false;
  const bin = (entry[0] || '').split('/').pop() || '';
  return ['sh', 'bash', 'ash', 'dash', 'zsh', 'busybox'].includes(bin);
}

/**
 * Puertos TCP que la imagen declara con EXPOSE: los suyos y los que hereda de
 * su imagen base, de menor a mayor.
 *
 * Es una PISTA, no una verdad. EXPOSE es documentación —Docker no comprueba que
 * haya nadie escuchando ahí— y se hereda: un multi-stage que acaba en
 * `FROM nginx` arrastra su 80 aunque la aplicación sirva en otro sitio, y una
 * imagen de Nixpacks normalmente no expone nada. Por eso esto solo devuelve el
 * dato y decide quien lo pide; jamás se le cambia el puerto por su cuenta a un
 * servicio que ya despliega bien.
 */
export async function imageExposedPorts(image: string): Promise<number[]> {
  try {
    const info = await dockerQuery.getImage(image).inspect();
    const expuestos = (info.Config?.ExposedPorts || {}) as Record<string, unknown>;
    return Object.keys(expuestos)
      .filter((clave) => !clave.endsWith('/udp'))
      .map((clave) => Number(clave.split('/')[0]))
      .filter((p) => Number.isInteger(p) && p > 0 && p < 65536)
      .sort((a, b) => a - b);
  } catch {
    // Imagen no inspeccionable: sin pista, se sigue con el puerto configurado.
    return [];
  }
}

/**
 * Rutas que la imagen declara con VOLUME (las suyas y las heredadas). En una
 * ruta así que no tenga volumen configurado, Docker crea un volumen ANÓNIMO
 * por contenedor: cada despliegue arranca con uno vacío y el anterior queda
 * huérfano (con los datos dentro). Es una pista para avisar, nunca para crear
 * el volumen a escondidas: con volúmenes el intercambio deja de ser sin corte.
 */
export async function imageDeclaredVolumes(image: string): Promise<string[]> {
  try {
    const info = await dockerQuery.getImage(image).inspect();
    const vols = (info.Config?.Volumes || {}) as Record<string, unknown>;
    return Object.keys(vols)
      .map((p) => normalizeContainerPath(p))
      .filter((p) => p.startsWith('/'))
      .sort();
  } catch {
    return [];
  }
}

/** `/data/` y `/data` son la misma ruta de montaje. */
export function normalizeContainerPath(p: string): string {
  const trimmed = p.trim();
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
}

/** Valores de Docker para lo que un HEALTHCHECK no indica (en ms). */
const HEALTHCHECK_DEFAULTS = { interval: 30_000, timeout: 30_000, startPeriod: 0, retries: 3 };

/**
 * ¿La imagen declara un HEALTHCHECK de Docker? Con él, Traefik no envía tráfico
 * al contenedor hasta que Docker lo marca «healthy»: retirar la versión anterior
 * antes de eso deja el dominio sin servidor.
 *
 * Devuelve cuánto puede tardar Docker, como mucho, en dar un veredicto
 * («healthy» o «unhealthy»), o null si la imagen no declara ninguno. El primer
 * chequeo no llega hasta pasado el `interval` (30 s por defecto), así que
 * esperar solo el plazo del healthcheck del servicio (que puede ser de 5 s)
 * daba por fallida una versión que Docker aún no había llegado a mirar.
 */
export async function imageHealthcheckWindowMs(image: string): Promise<number | null> {
  try {
    const info = await dockerQuery.getImage(image).inspect();
    const hc = (info.Config as
      | { Healthcheck?: { Test?: string[]; Interval?: number; Timeout?: number; StartPeriod?: number; Retries?: number } }
      | undefined)?.Healthcheck;
    const test = hc?.Test;
    if (!Array.isArray(test) || test.length === 0 || test[0] === 'NONE') return null;
    // Docker los guarda en nanosegundos; 0 o ausente es «el valor por defecto».
    const ms = (ns: number | undefined, fallback: number) => (ns && ns > 0 ? Math.round(ns / 1e6) : fallback);
    const interval = ms(hc!.Interval, HEALTHCHECK_DEFAULTS.interval);
    const timeout = ms(hc!.Timeout, HEALTHCHECK_DEFAULTS.timeout);
    const startPeriod = ms(hc!.StartPeriod, HEALTHCHECK_DEFAULTS.startPeriod);
    const retries = hc!.Retries && hc!.Retries > 0 ? hc!.Retries : HEALTHCHECK_DEFAULTS.retries;
    return startPeriod + (interval + timeout) * retries;
  } catch {
    return null;
  }
}

/** Estado del contenedor y de su HEALTHCHECK (null si no tiene). */
export async function containerHealth(
  name: string,
): Promise<{ state: string; exitCode: number | null; health: 'starting' | 'healthy' | 'unhealthy' | null }> {
  const info = await findContainer(name);
  if (!info) return { state: 'not_created', exitCode: null, health: null };
  const health = (info.State as { Health?: { Status?: string } }).Health?.Status;
  return {
    state: info.State.Status,
    exitCode: codigoDeSalida(info.State),
    health: health === 'starting' || health === 'healthy' || health === 'unhealthy' ? health : null,
  };
}

export async function imageExists(tag: string): Promise<boolean> {
  try {
    await dockerQuery.getImage(tag).inspect();
    return true;
  } catch {
    return false;
  }
}

/**
 * Nombre BASE de lo que el servicio declara en Traefik: el servicio
 * (`skyway-<proyecto>-<servicio>`, `…@docker` desde el proveedor HTTP) y sus
 * middlewares. Es idéntico en todas las versiones del contenedor, así que
 * Traefik los fusiona: las réplicas y los relevos suman servidores al mismo
 * balanceo.
 */
export function traefikServiceName(project: ProjectRow, service: ServiceRow): string {
  return `skyway-${project.slug}-${service.slug}`;
}

/** Final del nombre del router de las rutas que se miden, cuando no es toda la web (visitas.ts). */
export const SUFIJO_MEDIDA = '-medida';

/**
 * Hosts normalizados del router (minúsculas, sin repetidos y ordenados) y su
 * nombre: el base más una huella de los hosts.
 *
 * Traefik borra un router que dos contenedores definen con el mismo nombre y
 * reglas distintas («Router defined multiple times with different
 * configurations»). Con un nombre fijo, al cambiar los dominios de un servicio
 * la versión vieja y la nueva convivían durante el relevo (hasta que la nueva
 * responde, ver `waitReplicaReady`) y TODOS los nombres del servicio daban 404,
 * también los que no cambiaban. Con la huella en el nombre, dos versiones con
 * los mismos hosts generan exactamente el mismo router (se fusionan) y dos con
 * hosts distintos, routers distintos que conviven. Por eso la regla se escribe
 * también con los hosts ordenados: el mismo conjunto en otro orden no puede
 * dar dos definiciones distintas del mismo router.
 *
 * Por lo mismo, en la huella entra el middleware de las páginas de error
 * (`erroresDeServicio`), que el router que sirve nombra en sus etiquetas: un
 * contenedor anterior a esas páginas (o con otra definición de ellas) y el
 * nuevo publican los mismos hosts con routers de distinto nombre, que conviven
 * hacia el mismo servicio. Con las páginas desactivadas, la huella es solo la
 * de los hosts, como antes. También entra cómo mide sus visitas
 * (`visitasregla.ts`), que cambia las etiquetas del router que sirve; sin
 * medirlas, nada cambia en la huella.
 */
export function traefikRouter(project: ProjectRow, service: ServiceRow, domains: string[]): { router: string; hosts: string[] } {
  const hosts = [...new Set(domains.map((d) => d.trim().toLowerCase()).filter(Boolean))].sort();
  const base = traefikServiceName(project, service);
  const errores = erroresDeServicio(base);
  const medida = mideVisitas(service) ? `|visitas:${rutasMedidas(service).join(',')}` : '';
  const huella = crypto
    .createHash('sha256')
    .update(hosts.join(',') + (errores ? `|${errores.middleware}` : '') + medida)
    .digest('hex')
    .slice(0, 8);
  return { router: `${base}-${huella}`, hosts };
}

export function traefikLabels(
  project: ProjectRow,
  service: ServiceRow,
  domains: string[],
  port: number,
  /**
   * Red por la que Traefik llega al contenedor: la de borde de su proyecto o,
   * para la plataforma y lo anterior al aislamiento, la compartida (ver
   * `redesborde.ts`). Va en cada contenedor: durante un relevo conviven la
   * copia anterior en una y la nueva en otra, y Traefik reparte entre las dos.
   */
  red: string = EDGE_NETWORK,
): Record<string, string> {
  const labels: Record<string, string> = {};
  const { router, hosts } = traefikRouter(project, service, domains);
  if (hosts.length === 0) return labels;
  // Servicio y middlewares conservan el nombre base (ver `traefikServiceName`);
  // solo los routers llevan la huella de sus hosts.
  const base = traefikServiceName(project, service);
  const rule = hosts.map((d) => `Host(\`${d}\`)`).join(' || ');
  // TLS efectivo: el ajuste del panel y un correo válido en Traefik. Sin lo
  // segundo no se emite ningún certificado, y redirigir a https dejaba el
  // dominio sirviendo el certificado por defecto de Traefik (ver tls.ts).
  const tls = tlsEnabled();
  labels['traefik.enable'] = 'true';
  labels['traefik.docker.network'] = red;
  // Router HTTP (puerto 80). Con TLS activo se añade un segundo router HTTPS:
  // un único router con tls=true rechazaría las conexiones en claro del puerto 80.
  // El servicio va explícito: con el nombre del router distinto del del
  // servicio, Traefik ya no los empareja por nombre.
  labels[`traefik.http.routers.${router}.rule`] = rule;
  labels[`traefik.http.routers.${router}.entrypoints`] = 'web';
  labels[`traefik.http.routers.${router}.service`] = base;
  if (tls) {
    labels[`traefik.http.routers.${router}-secure.rule`] = rule;
    labels[`traefik.http.routers.${router}-secure.entrypoints`] = 'websecure';
    labels[`traefik.http.routers.${router}-secure.tls.certresolver`] = 'le';
    labels[`traefik.http.routers.${router}-secure.service`] = base;
    // Con HTTPS disponible, el router de texto en claro deja de servir contenido
    // y solo redirige: si no, el puerto 80 seguiría entregando la web —y con
    // ella cookies de sesión o claves de API— sin cifrar, para siempre. El reto
    // HTTP-01 de Let's Encrypt no se ve afectado: Traefik lo atiende en un
    // router interno propio, con prioridad por encima de este.
    labels[`traefik.http.middlewares.${base}-https.redirectscheme.scheme`] = 'https';
    labels[`traefik.http.middlewares.${base}-https.redirectscheme.permanent`] = 'true';
    labels[`traefik.http.routers.${router}.middlewares`] = `${base}-https`;
  }
  // Durante un intercambio la versión nueva entra en el balanceo en cuanto
  // nace, aunque aún no escuche: sin esto, mientras arranca, una de cada dos
  // peticiones acababa en 502. Con «retry», una conexión rechazada se reintenta
  // y el balanceo la lleva a la versión anterior, que sigue en pie hasta que la
  // nueva responde (ver `waitReplicaReady` en el deployer). Traefik solo
  // reintenta si el servidor no llegó a contestar.
  labels[`traefik.http.middlewares.${base}-retry.retry.attempts`] = '3';
  labels[`traefik.http.middlewares.${base}-retry.retry.initialinterval`] = '100ms';
  // Página de error cuando el contenedor no responde (502 y 504), en lugar del
  // «Bad Gateway» de Traefik (ver `paginaerrortraefik.ts`). Va antes que el
  // «retry», por fuera: solo ve el fallo que queda después de los reintentos.
  const errores = erroresDeServicio(base);
  if (errores) Object.assign(labels, errores.etiquetas);
  labels[`traefik.http.routers.${router}${tls ? '-secure' : ''}.middlewares`] = [errores?.middleware, `${base}-retry`]
    .filter(Boolean)
    .join(',');
  labels[`traefik.http.services.${base}.loadbalancer.server.port`] = String(port);
  // Visitas: el registro de accesos está apagado en los puntos de entrada
  // (docker-compose.yml) y se enciende solo en el router que sirve esta web.
  if (mideVisitas(service)) {
    const sirve = `traefik.http.routers.${router}${tls ? '-secure' : ''}`;
    const solo = rutasMedidas(service);
    if (solo.length === 0) {
      labels[`${sirve}.observability.accesslogs`] = 'true';
    } else {
      // Solo unas rutas: un gemelo con registro para ellas, y el principal sin
      // él. La regla del gemelo es más larga, así que Traefik lo elige antes. Lo
      // que no esté en la lista (un enlace secreto) nunca llega al registro.
      const medida = `traefik.http.routers.${router}${SUFIJO_MEDIDA}`;
      for (const [clave, valor] of Object.entries(labels)) {
        if (clave.startsWith(`${sirve}.`)) labels[`${medida}${clave.slice(sirve.length)}`] = valor;
      }
      labels[`${medida}.rule`] = `(${rule}) && (${solo.map((r) => (r === '/' ? 'Path(`/`)' : `PathPrefix(\`${r}\`)`)).join(' || ')})`;
      labels[`${medida}.observability.accesslogs`] = 'true';
    }
  }
  return labels;
}

export interface RunSpec {
  project: ProjectRow;
  service: ServiceRow;
  image: string;
  env: Record<string, string>;
  deploymentId: string;
  /** Puerto interno que escucha la app (para Traefik). */
  internalPort: number | null;
  domains: string[];
  /**
   * Red de borde a la que se conecta la copia si tiene dominios (la prepara el
   * desplegador con `prepararRedDeBorde`). Sin ella, la compartida.
   */
  redBorde?: string;
  hostPort?: number | null;
  /** Puertos públicos adicionales (TCP o UDP); no dependen del puerto interno. */
  extraPorts?: PuertoExtra[];
  cpus?: number | null;
  memoryMb?: number | null;
  cmd?: string[] | null;
  /** Solo si hay que APARTAR el de la imagen; `[]` lo anula. */
  entrypoint?: string[] | null;
  volumes?: { name: string; containerPath: string }[];
  /** Overrides para el contenedor de validación de los despliegues sin corte. */
  nameOverride?: string;
  aliasOverride?: string;
  withTraefik?: boolean;
  withHostPort?: boolean;
  withVolumes?: boolean;
  /**
   * 'no' para contenedores de validación: si mueren, queremos verlos muertos.
   * También admite la política completa de Docker, que es como se traslada el
   * `restartPolicyType` de la config-as-code de Railway.
   */
  restartPolicy?: 'unless-stopped' | 'no' | { Name: string; MaximumRetryCount?: number };
  /**
   * Gracia de parada (`StopTimeout`): la respeta también un `docker stop` sin
   * `-t` que no venga de Skyway, y el apagado del daemon.
   */
  stopGraceSeconds?: number;
  /** Identidad de esta copia (etiquetas `skyway.instance` y `skyway.replica`). */
  identidad?: { instancia: string; replica: number };
  /** Con el init de Docker como PID 1 (ver `runServiceContainer` e `initParaServicio`). */
  init?: boolean;
  /** Registro del despliegue, para avisar si el daemon no tiene init. */
  log?: (l: string) => void;
}

/** Error del daemon al arrancar con `Init` sin el binario del init (`docker-init` o el de `init-path`). */
const SIN_INIT_RE = /docker-init|init-path|LookupInitPath/i;

/**
 * Crea y arranca el contenedor de un servicio (elimina el homónimo si existe).
 *
 * Con `init`, el PID 1 es el init de Docker (tini), que entrega las señales a
 * la aplicación. Sin él, la aplicación es el PID 1 y el kernel descarta las
 * señales para las que no tiene manejador; Node, además, atiende SIGTERM para
 * restaurar el terminal y la vuelve a lanzar sin manejador, así que tampoco
 * termina. Detener, Reiniciar y cada despliegue esperaban la gracia entera
 * (30 s por defecto) con la aplicación en marcha y acababan en SIGKILL; con el
 * init, la aplicación termina al momento o cierra con su propio manejador.
 * Si el daemon no tiene el binario del init, se crea otra vez sin él: un
 * despliegue no puede fallar por eso.
 */
export async function runServiceContainer(spec: RunSpec): Promise<string> {
  if (!spec.init) return crearYArrancar(spec, false);
  try {
    return await crearYArrancar(spec, true);
  } catch (err: any) {
    if (!SIN_INIT_RE.test(String(err?.message || ''))) throw err;
    spec.log?.(
      '⚠ Docker no tiene el init (docker-init): el contenedor se ejecuta sin él y la aplicación, como proceso principal, ' +
        'tiene que atender SIGTERM para detenerse sin esperar la gracia.',
    );
    return crearYArrancar(spec, false);
  }
}

async function crearYArrancar(spec: RunSpec, init: boolean): Promise<string> {
  const name = spec.nameOverride ?? containerName(spec.project, spec.service);
  const alias = spec.aliasOverride ?? spec.service.slug;
  const withTraefik = spec.withTraefik !== false;
  const withHostPort = spec.withHostPort !== false;
  const withVolumes = spec.withVolumes !== false;
  const netName = projectNetworkName(spec.project);
  const redBorde = spec.redBorde ?? EDGE_NETWORK;

  await removeContainer(name);

  const labels: Record<string, string> = {
    'skyway.managed': 'true',
    'skyway.project': spec.project.id,
    'skyway.service': spec.service.id,
    'skyway.deployment': spec.deploymentId,
    ...(spec.identidad
      ? { 'skyway.instance': spec.identidad.instancia, 'skyway.replica': String(spec.identidad.replica) }
      : {}),
    ...(withTraefik && spec.internalPort
      ? traefikLabels(spec.project, spec.service, spec.domains, spec.internalPort, redBorde)
      : {}),
  };

  const hostConfig: Docker.HostConfig = {
    RestartPolicy:
      typeof spec.restartPolicy === 'object'
        ? (spec.restartPolicy as Docker.HostConfig['RestartPolicy'])
        : { Name: spec.restartPolicy ?? 'unless-stopped' },
    Binds: withVolumes ? (spec.volumes || []).map((v) => `${v.name}:${v.containerPath}`) : [],
    // Rotación de logs: sin esto, el json-log de un contenedor parlanchín
    // crece sin límite y acaba llenando el disco del servidor.
    LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
    ...(init ? { Init: true } : {}),
  };
  if (spec.cpus && spec.cpus > 0) hostConfig.NanoCpus = Math.round(spec.cpus * 1e9);
  if (spec.memoryMb && spec.memoryMb > 0) hostConfig.Memory = Math.round(spec.memoryMb * 1024 * 1024);

  const exposed: Record<string, {}> = {};
  if (spec.internalPort) exposed[`${spec.internalPort}/tcp`] = {};
  if (withHostPort && spec.hostPort && spec.internalPort) {
    hostConfig.PortBindings = {
      [`${spec.internalPort}/tcp`]: [{ HostPort: String(spec.hostPort) }],
    };
  }
  if (withHostPort && spec.extraPorts?.length) {
    const publicados = (hostConfig.PortBindings ??= {}) as Record<string, { HostIp?: string; HostPort: string }[]>;
    for (const p of spec.extraPorts) {
      const clave = `${p.port}/${p.protocol}`;
      exposed[clave] = {};
      // Solo por IPv4, como Traefik (docker-compose.yml): los contenedores no
      // tienen IPv6, y lo que llegara por ella lo entregaría el intermediario de
      // Docker con la IP de su puente. Todos los jugadores parecerían el mismo, y
      // en UDP cualquiera podría usar ese intermediario con un origen falsificado.
      (publicados[clave] ??= []).push({ HostIp: '0.0.0.0', HostPort: String(p.hostPort) });
    }
  }

  const container = await docker.createContainer({
    name,
    Image: spec.image,
    Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
    Labels: labels,
    Cmd: spec.cmd || undefined,
    ...(spec.entrypoint ? { Entrypoint: spec.entrypoint } : {}),
    ExposedPorts: exposed,
    ...(spec.stopGraceSeconds !== undefined ? { StopTimeout: spec.stopGraceSeconds } : {}),
    HostConfig: hostConfig,
    NetworkingConfig: {
      EndpointsConfig: {
        // El segundo alias es el nombre DNS privado de Railway: una app migrada
        // que lleve `postgres.railway.internal` escrito en una cadena de
        // conexión —o dentro del código, donde el importador no llega— resuelve
        // igual sin tocar nada. No cuesta nada tener los dos.
        [netName]: { Aliases: [alias, `${alias}.railway.internal`] },
      },
    },
  });

  // Solo a la red de borde que le toca: la de su proyecto, donde no hay más
  // que sus servicios con dominio y Traefik. En la compartida la copia
  // alcanzaba los puertos de los servicios de otros clientes y el panel.
  if (withTraefik && spec.domains.length > 0) {
    try {
      await docker.getNetwork(redBorde).connect({ Container: container.id });
    } catch (err: any) {
      if (!String(err?.message || '').includes('already exists')) throw err;
    }
  }

  // Compartido con otros proyectos: la copia entra también en sus redes con
  // el nombre compartido. La de validación (alias propio) no se anuncia fuera:
  // todavía no es la versión en servicio. Un fallo aquí no tumba el
  // despliegue del servicio en su propio proyecto.
  if (!spec.aliasOverride) {
    for (const red of redesCompartidas(spec.service, spec.project)) {
      try {
        await conectarARedCompartida(container.id, red);
      } catch (err: any) {
        spec.log?.(`⚠ No se ha podido conectar el servicio a la red ${red.red} (${red.alias}): ${String(err?.message || err)}`);
      }
    }
  }

  await container.start();
  return container.id;
}

/**
 * Conecta un contenedor a la red privada de otro proyecto con el nombre
 * compartido del servicio. No hace nada si ya estaba conectado.
 */
export async function conectarARedCompartida(containerId: string, red: RedCompartida): Promise<void> {
  // El proyecto que lo recibe puede no haber desplegado nada todavía.
  await ensureNetwork(red.red);
  try {
    await docker.getNetwork(red.red).connect({ Container: containerId, EndpointConfig: { Aliases: [red.alias] } });
  } catch (err: any) {
    if (!/already exists|already attached/i.test(String(err?.message || ''))) throw err;
  }
}

/** Saca un contenedor de una red. No hace nada si no estaba (o la red ya no existe). */
export async function desconectarDeRed(containerId: string, red: string): Promise<void> {
  try {
    await docker.getNetwork(red).disconnect({ Container: containerId, Force: true });
  } catch (err: any) {
    if (err?.statusCode !== 404 && !/is not connected|not found|No such/i.test(String(err?.message || ''))) throw err;
  }
}

/**
 * Saca de una red a todo contenedor que siga conectado. Al borrar un proyecto,
 * en su red quedan las copias de los servicios que otros compartían con él, y
 * Docker no borra una red con contenedores dentro.
 */
export async function vaciarRed(red: string): Promise<void> {
  let info: any;
  try {
    info = await docker.getNetwork(red).inspect();
  } catch {
    return;
  }
  for (const id of Object.keys(info?.Containers ?? {})) await desconectarDeRed(id, red);
}

export async function renameContainer(from: string, to: string): Promise<void> {
  await docker.getContainer(from).rename({ name: to });
}

export interface ExecResult {
  output: string;
  exitCode: number | null;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

/** Ejecuta un comando dentro de un contenedor en marcha y captura su salida. */
export async function execInContainer(
  name: string,
  command: string,
  opts: { timeoutMs?: number; maxOutput?: number; env?: string[] } = {},
): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const maxOutput = opts.maxOutput ?? 200_000;
  const started = Date.now();
  const container = docker.getContainer(name);
  const exec = await container.exec({
    Cmd: ['sh', '-c', command],
    // Env extra del exec: permite pasar datos (p. ej. una consulta SQL) sin
    // interpolarlos en el shell, evitando cualquier problema de escapado.
    Env: opts.env && opts.env.length > 0 ? opts.env : undefined,
    AttachStdout: true,
    AttachStderr: true,
  });
  const stream = (await exec.start({})) as NodeJS.ReadableStream;

  let output = '';
  let truncated = false;
  let timedOut = false;
  const out = new PassThrough();
  const err = new PassThrough();
  // Un decodificador por canal: un carácter UTF-8 partido entre dos trozos
  // salía como dos «�» con `chunk.toString()`.
  const decOut = new StringDecoder('utf8');
  const decErr = new StringDecoder('utf8');
  const feed = (text: string) => {
    if (output.length < maxOutput) {
      output += text;
      if (output.length >= maxOutput) truncated = true;
    }
  };
  out.on('data', (chunk: Buffer) => feed(decOut.write(chunk)));
  err.on('data', (chunk: Buffer) => feed(decErr.write(chunk)));
  out.on('error', noop);
  err.on('error', noop);
  docker.modem.demuxStream(stream, out, err);

  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        (stream as any).destroy?.();
        out.destroy();
        err.destroy();
      } catch {
        /* noop */
      }
      resolve();
    }, timeoutMs);
    stream.on('end', () => {
      clearTimeout(timer);
      resolve();
    });
    stream.on('error', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  feed(decOut.end() + decErr.end());

  const exitCode = await waitExecExit(exec, { giveUp: () => timedOut });
  return { output, exitCode, truncated, timedOut, durationMs: Date.now() - started };
}

function noop(): void {
  /* nada */
}

/**
 * Código de salida de un exec cuyo stream ya terminó. El daemon puede tardar
 * unos ms en registrar la salida: mientras `ExitCode` sea null y el exec siga
 * marcado como `Running`, se reintenta brevemente para no confundir esa
 * carrera de timing con un fallo (o con un éxito). Devuelve null si no se
 * llegó a saber.
 */
export async function waitExecExit(
  exec: Docker.Exec,
  opts: { attempts?: number; delayMs?: number; giveUp?: () => boolean } = {},
): Promise<number | null> {
  const attempts = opts.attempts ?? 3;
  const delayMs = opts.delayMs ?? 60;
  let exitCode: number | null = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const info = await exec.inspect();
      exitCode = info.ExitCode ?? null;
      if (exitCode !== null || info.Running === false) break;
    } catch {
      break;
    }
    if (opts.giveUp?.()) break;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return exitCode;
}

/** Actualiza límites de CPU/RAM de un contenedor en caliente. */
export async function updateResources(
  name: string,
  cpus: number | null | undefined,
  memoryMb: number | null | undefined,
): Promise<void> {
  const c = docker.getContainer(name);
  const memory = memoryMb && memoryMb > 0 ? Math.round(memoryMb * 1024 * 1024) : 0;
  const update: any = {
    NanoCpus: cpus && cpus > 0 ? Math.round(cpus * 1e9) : 0,
    Memory: memory,
    // Docker exige que el tope de swap no quede por debajo de la memoria nueva.
    // El doble es lo mismo que fija al crear el contenedor sin decir nada; con
    // -1 el swap quedaba SIN límite y el tope de RAM dejaba de acotar nada.
    MemorySwap: memory > 0 ? memory * 2 : 0,
  };
  await c.update(update);
}

/**
 * Última lectura de los contadores de CPU por contenedor (ver `docker/cpu.ts`).
 * Con ella `stats` se pide en modo `one-shot`, que contesta al instante, en vez
 * de esperar el segundo que tarda el daemon en tomar dos muestras: un muestreo
 * completo del servidor pasa de «un segundo por contenedor» a unas decenas de
 * milisegundos por contenedor.
 */
const cpuBaselines = new Map<string, CpuBaseline>();
/** Las líneas base de contenedores que dejan de muestrearse se olvidan pasado este tiempo. */
const BASELINE_TTL_MS = 10 * 60_000;
let lastBaselineSweep = 0;

function rememberBaseline(name: string, s: DockerStatsSample): void {
  const nowMs = Date.now();
  cpuBaselines.set(name, baselineFrom(s, nowMs));
  // Barrido esporádico: un servicio borrado no deja su entrada para siempre.
  if (nowMs - lastBaselineSweep < BASELINE_TTL_MS) return;
  lastBaselineSweep = nowMs;
  for (const [key, b] of cpuBaselines) if (nowMs - b.at > BASELINE_TTL_MS) cpuBaselines.delete(key);
}

export async function getStats(name: string, signal?: AbortSignal): Promise<ServiceStats | null> {
  try {
    const c = dockerQuery.getContainer(name);
    // Los tipos de dockerode no declaran `abortSignal` en `stats`; la implementación lo reenvía.
    let s = (await c.stats({ stream: false, 'one-shot': true, abortSignal: signal } as { stream: false })) as unknown as DockerStatsSample;
    let cpuPercent = cpuPercentFromBaseline(s, cpuBaselines.get(name));
    if (cpuPercent === null) {
      // Sin línea base que valga (primera lectura de este proceso, contenedor
      // recreado o contadores a cero): una lectura de dos muestras, que cuesta
      // ~1 s pero da ya un valor correcto. Solo pasa una vez por contenedor.
      s = (await c.stats({ stream: false, abortSignal: signal } as { stream: false })) as unknown as DockerStatsSample;
      cpuPercent = cpuPercentFromDocker(s);
    }
    rememberBaseline(name, s);
    let netRx = 0;
    let netTx = 0;
    for (const nw of Object.values(s.networks ?? {})) {
      netRx += nw.rx_bytes || 0;
      netTx += nw.tx_bytes || 0;
    }
    return {
      cpuPercent: Math.round(cpuPercent * 10) / 10,
      memUsage: memoriaEnUso(s),
      memLimit: s.memory_stats?.limit || 0,
      netRx,
      netTx,
      cpuTotalNs: s.cpu_stats?.cpu_usage?.total_usage ?? 0,
      containerId: s.id ?? '',
    };
  } catch {
    return null;
  }
}

/**
 * Separa un buffer de logs multiplexado de Docker (frames de 8 bytes de
 * cabecera) en texto plano. Si el contenedor corre con TTY el buffer ya es
 * texto crudo, y se devuelve tal cual.
 */
export function demuxLogBuffer(buf: Buffer): string {
  let out = '';
  let offset = 0;
  while (offset + 8 <= buf.length) {
    const type = buf[offset];
    const zeros = buf[offset + 1] === 0 && buf[offset + 2] === 0 && buf[offset + 3] === 0;
    if ((type !== 0 && type !== 1 && type !== 2) || !zeros) {
      // Cabecera inválida: si es el primer frame, el contenedor corre con TTY
      // (texto crudo). Si ya había frames válidos, es basura tras un corte:
      // se conserva lo parseado y no se vuelca el buffer entero (duplicaría
      // el contenido con las cabeceras binarias incrustadas).
      return offset === 0 ? buf.toString('utf8') : out;
    }
    const size = buf.readUInt32BE(offset + 4);
    if (offset + 8 + size > buf.length) {
      // Frame truncado (conexión cortada a mitad): se añade el trozo legible.
      out += buf.slice(offset + 8).toString('utf8');
      return out;
    }
    out += buf.slice(offset + 8, offset + 8 + size).toString('utf8');
    offset += 8 + size;
  }
  // Resto menor que una cabecera: con frames previos se descarta; sin ellos
  // es un buffer TTY diminuto y se devuelve tal cual.
  return offset === 0 && buf.length > 0 ? buf.toString('utf8') : out;
}

/** Devuelve las últimas líneas de log de un contenedor (sin seguir el stream). */
export async function fetchLogsTail(
  name: string,
  tail = 400,
  timestamps = true,
): Promise<{ ts: number | null; line: string }[]> {
  const c = dockerQuery.getContainer(name);
  const raw = (await c.logs({ follow: false, stdout: true, stderr: true, tail, timestamps })) as unknown as Buffer;
  const text = Buffer.isBuffer(raw) ? demuxLogBuffer(raw) : String(raw);
  const out: { ts: number | null; line: string }[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line) continue;
    if (timestamps) {
      // Formato: 2024-05-01T12:00:00.000000000Z <línea>
      const idx = line.indexOf(' ');
      const ts = idx > 0 ? Date.parse(line.slice(0, idx)) : NaN;
      if (Number.isFinite(ts)) {
        out.push({ ts, line: line.slice(idx + 1) });
        continue;
      }
    }
    out.push({ ts: null, line });
  }
  return out;
}

/**
 * Separa el prefijo de tiempo que añade Docker con `timestamps: true`
 * (`2024-05-01T12:00:00.123456789Z <línea>`). El cursor RFC3339 es ordenable
 * lexicográficamente y con precisión de nanosegundos: sirve de identidad de la
 * línea para paginar hacia atrás (filtro `until`) y deduplicar en el cliente.
 */
export function splitTimestamp(raw: string): { cursor: string | null; line: string } {
  const idx = raw.indexOf(' ');
  // El sello de Docker ocupa ≥20 caracteres y lleva un guion en la 5ª posición
  // (año-mes). Comprobarlo evita confundir la 1ª palabra de un log sin sello.
  if (idx >= 20 && raw[4] === '-' && Number.isFinite(Date.parse(raw.slice(0, idx)))) {
    return { cursor: raw.slice(0, idx), line: raw.slice(idx + 1) };
  }
  return { cursor: null, line: raw };
}

/** Cursor RFC3339 → segundos Unix, para el filtro `until` de Docker. */
function cursorToUnixSeconds(cursor: string): number | null {
  const ms = Date.parse(cursor);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/** Tope de líneas que se piden a Docker en una página hacia atrás. */
const MAX_PAGE_TAIL = 20_000;

/**
 * Paginación hacia atrás: como mucho `limit` líneas ESTRICTAMENTE anteriores
 * al cursor dado (o las últimas si no hay cursor), en orden cronológico y con
 * su cursor. Docker filtra `until` por segundos enteros, así que la página
 * cruda trae también las líneas del mismo segundo que el ancla, posteriores a
 * ella: se recortan aquí. Si tras recortar no llega a `limit` y Docker había
 * devuelto la página entera (hay más detrás), se vuelve a pedir con más cola,
 * hasta un tope. Antes se devolvía la página cruda: en un contenedor que
 * escribe cientos de líneas por segundo, la página entera caía dentro del
 * segundo del ancla, el cliente la descartaba y daba el historial por
 * terminado sin haber retrocedido una sola línea.
 *
 * `hasMore` dice si quedan líneas anteriores a las devueltas.
 */
export async function fetchLogsBefore(
  name: string,
  limit: number,
  before: string | null,
): Promise<{ lines: { cursor: string | null; line: string }[]; hasMore: boolean }> {
  const c = dockerQuery.getContainer(name);
  const secs = before ? cursorToUnixSeconds(before) : null;
  let want = Math.max(1, limit);
  for (;;) {
    // `until` (segundos Unix) no está en los tipos de dockerode pero sí en la API
    // de Docker; se fija `follow: false` como literal para elegir la sobrecarga.
    const opts: Docker.ContainerLogsOptions & { follow: false; until?: number } = {
      follow: false,
      stdout: true,
      stderr: true,
      timestamps: true,
      tail: want,
    };
    if (secs !== null) opts.until = secs + 1;
    const raw = (await c.logs(opts)) as unknown as Buffer;
    const text = Buffer.isBuffer(raw) ? demuxLogBuffer(raw) : String(raw);
    const all: { cursor: string | null; line: string }[] = [];
    for (const rawLine of text.split('\n')) {
      const line = rawLine.replace(/\r$/, '');
      if (line) all.push(splitTimestamp(line));
    }
    const usable = before ? countStrictlyBefore(all, before) : all.length;
    // Docker ha devuelto menos de lo pedido: ya no hay nada más antiguo.
    const exhausted = all.length < want;
    if (usable >= limit || exhausted || want >= MAX_PAGE_TAIL) {
      const from = Math.max(0, usable - limit);
      return { lines: all.slice(from, usable), hasMore: from > 0 || !exhausted };
    }
    want = Math.min(MAX_PAGE_TAIL, want * 4);
  }
}

/**
 * Texto completo del log de un contenedor (para la descarga íntegra). El buffer
 * está acotado por la rotación (`max-size`·`max-file`), así que cargarlo entero
 * es asumible. Con `timestamps` se antepone el sello de tiempo a cada línea.
 */
export async function fetchLogsText(
  name: string,
  tail: number | 'all' = 'all',
  timestamps = false,
): Promise<string> {
  const c = dockerQuery.getContainer(name);
  // `tail: 'all'` lo acepta la API de Docker aunque los tipos de dockerode solo
  // admitan number: se castea en esta frontera para pedir el buffer completo.
  const opts = { follow: false as const, stdout: true, stderr: true, tail, timestamps };
  const raw = (await c.logs(opts as unknown as Docker.ContainerLogsOptions & { follow: false })) as unknown as Buffer;
  return Buffer.isBuffer(raw) ? demuxLogBuffer(raw) : String(raw);
}

export interface FollowHandle {
  /** Corta el seguimiento y libera el stream de Docker. */
  stop: () => void;
  /**
   * Contrapresión: si quien consume (el socket del navegador) no da abasto,
   * se deja de leer de Docker en vez de acumular líneas en memoria.
   */
  pause: () => void;
  resume: () => void;
}

/**
 * Sigue los logs de un contenedor y entrega líneas completas con su cursor.
 * Devuelve un manejador para detener o pausar el stream. Se piden con
 * `timestamps` para que cada línea lleve cursor (el visor lo oculta) y así el
 * frente del buffer en vivo sirve de punto de partida para paginar hacia atrás.
 */
export async function followLogs(
  name: string,
  onLine: (row: { line: string; cursor: string | null }) => void,
  tail: number | 'all' = 200,
  /**
   * Se llama UNA vez cuando Docker cierra el stream por su cuenta: el
   * contenedor se ha eliminado (un redespliegue lo sustituye por otro con el
   * mismo nombre) o el daemon se ha reiniciado. Sin este aviso la ruta SSE
   * seguía abierta pero muda, y el visor decía «En vivo» sin recibir nada.
   */
  onEnd?: () => void,
  /**
   * Cursor (sello RFC3339 con nanosegundos) a partir del cual reanudar. Lo
   * envía el navegador al reconectar (Last-Event-ID): así una conexión que se
   * cae —el móvil que se bloquea, un cambio de red— retoma justo donde estaba
   * en vez de volver a las últimas 200 líneas y perder lo de en medio.
   */
  since?: string | null,
): Promise<FollowHandle> {
  const c = docker.getContainer(name);
  // `since` acepta un RFC3339Nano en la API de Docker aunque los tipos de
  // dockerode solo declaren number; `tail: 'all'` igual. Se castea en la frontera.
  const opts: Record<string, unknown> = { follow: true, stdout: true, stderr: true, timestamps: true };
  if (since) {
    opts.since = since;
    opts.tail = 'all';
  } else {
    opts.tail = tail;
  }
  const stream = (await c.logs(opts as unknown as Docker.ContainerLogsOptions & { follow: true })) as NodeJS.ReadableStream;

  const out = new PassThrough();
  const err = new PassThrough();
  // Un troceador POR canal: con uno compartido, un trozo de stderr que llegaba
  // a media línea de stdout se pegaba dentro de ella y salía una línea corrupta.
  const feedOut = lineSplitter((raw) => onLine(splitTimestamp(raw)));
  const feedErr = lineSplitter((raw) => onLine(splitTimestamp(raw)));
  out.on('data', feedOut);
  err.on('data', feedErr);
  // Destruir un PassThrough puede emitir 'error'; sin manejador sería una
  // excepción sin capturar que tumba el proceso entero.
  out.on('error', noop);
  err.on('error', noop);
  docker.modem.demuxStream(stream, out, err);

  let stopped = false;
  let ended = false;
  const finish = () => {
    if (stopped || ended) return;
    ended = true;
    feedOut.flush();
    feedErr.flush();
    onEnd?.();
  };
  stream.on('end', finish);
  stream.on('close', finish);
  stream.on('error', finish);

  const stop = () => {
    stopped = true;
    // Primero la fuente y después los PassThrough: al revés, el demuxer
    // seguía escribiendo en un destino destruido.
    try {
      (stream as any).destroy?.();
    } catch {
      /* noop */
    }
    try {
      out.destroy();
      err.destroy();
    } catch {
      /* noop */
    }
  };
  const pause = () => {
    try {
      (stream as any).pause?.();
    } catch {
      /* noop */
    }
  };
  const resume = () => {
    if (stopped) return;
    try {
      (stream as any).resume?.();
    } catch {
      /* noop */
    }
  };
  return { stop, pause, resume };
}

