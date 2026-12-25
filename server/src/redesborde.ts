/**
 * Redes de borde: por dónde llega Traefik a los servicios con dominio.
 *
 * Antes había una sola, `skyway-edge`, con Traefik, el panel, Mailway y TODOS
 * los servicios con dominio de todos los clientes. Docker no filtra el tráfico
 * dentro de una red: el contenedor de un cliente abría cualquier puerto de los
 * contenedores de otro (no solo el que publica Traefik), el 4000 del panel y
 * la administración del motor de correo, sin pasar por Traefik.
 *
 * Ahora:
 *  - `skyway-edge` es la red de plataforma: el panel, Traefik, Mailway y los
 *    proyectos de plataforma (donde corre el panel de Mailway y los que marque
 *    un administrador). Ningún otro servicio entra.
 *  - Cada proyecto tiene su red de borde, `skyway_edge_<slug>`, con Traefik y
 *    sus servicios con dominio y nadie más. Traefik se conecta a ella al
 *    desplegar y cada contenedor lleva su red en `traefik.docker.network`.
 *
 * Las otras dos opciones se probaron con un Docker real y se descartaron:
 * `enable_icc=false` en `skyway-edge` corta también a Traefik (es un
 * contenedor más de la red), al panel y a Mailway, y solo se puede poner al
 * crear la red; conectar Traefik a la red privada del proyecto le deja
 * resolver los alias que eligen los clientes (un servicio llamado «skyway»
 * respondería al nombre con el que Traefik lee su configuración).
 *
 * Lo que Skyway no controla es el contenedor de Traefik, que es de
 * docker-compose: al recrearlo (una versión nueva, `docker compose up`) nace
 * solo en `skyway-edge` y pierde las redes de borde. El conciliador las vuelve
 * a conectar al arrancar el panel, cuando Docker avisa de que Traefik ha
 * arrancado y cada minuto; `skyway update` hace lo mismo desde el servidor,
 * sin depender del panel.
 *
 * Un contenedor en marcha no cambia de red de borde: la lleva en una etiqueta,
 * y las etiquetas no se pueden cambiar. Los que ya estaban desplegados siguen
 * en `skyway-edge`, funcionando igual, hasta su siguiente despliegue o hasta
 * que un administrador los pase (`aislamientored.ts`).
 */
import crypto from 'crypto';
import { fireAlert } from './alerts';
import { getEnv, getProject, getSetting, listProjects, listServices, resolveAlertsByDedupe, setSetting } from './db';
import { docker, dockerQuery } from './docker/client';
import { EDGE_NETWORK, ensureNetwork, esRedDeBordeDeProyecto, projectEdgeNetworkName, PROJECT_EDGE_PREFIX } from './docker/networks';
import { dockerErrorText } from './docker/resources';
import { mailwayProject } from './mailway';
import { ProjectRow } from './types';

/** Contenedor de Traefik del docker-compose de Skyway (el mismo que usan `tls.ts` y `proxyconfianza.ts`). */
export const TRAEFIK_CONTAINER = process.env.SKYWAY_TRAEFIK_CONTAINER || 'skyway-traefik';

/** Marca de las redes de borde de los proyectos. */
export const ETIQUETA_BORDE = 'skyway.edge';
/** Trozo del espacio de direcciones de Docker del que sale la subred de una red de borde. */
const ETIQUETA_TROZO = 'skyway.edge.pool';
/** Prefijo de la red de un momento con la que se le pide a Docker un trozo libre. */
const PREFIJO_SONDA = `${PROJECT_EDGE_PREFIX}_sonda_`;

const AJUSTE_AISLAMIENTO = 'red.aislamiento';
export const ALERTA_SIN_AISLAR = 'system:red-borde-sin-aislar';

// ---------- interruptor ----------

/**
 * ¿Va cada proyecto por su red de borde? Activo salvo que un administrador lo
 * desactive (Ajustes → Aislamiento de red): es la vuelta atrás, que devuelve
 * los despliegues a la red compartida sin tocar nada más.
 */
export function aislamientoActivo(): boolean {
  return getSetting(AJUSTE_AISLAMIENTO) !== 'off';
}

export function fijarAislamiento(activo: boolean): void {
  setSetting(AJUSTE_AISLAMIENTO, activo ? null : 'off');
}

const AJUSTE_PLATAFORMA = 'red.plataforma';

/**
 * Por qué un proyecto se queda en la red de plataforma:
 *  - `mailway`: es donde corre el panel de Mailway que Skyway tiene conectado.
 *  - `elegido`: un administrador lo ha marcado en Ajustes → Aislamiento de red.
 *  - `usa_mailway`: sin cuenta de cliente y con un servicio que habla con un
 *    contenedor de Mailway por su nombre.
 */
export type MotivoPlataforma = 'mailway' | 'elegido' | 'usa_mailway';

/** Proyectos que un administrador mantiene en la red de plataforma. */
export function proyectosElegidos(): string[] {
  try {
    const lista = JSON.parse(getSetting(AJUSTE_PLATAFORMA) || '[]') as unknown;
    return Array.isArray(lista) ? lista.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function fijarProyectosElegidos(ids: readonly string[]): void {
  const limpios = [...new Set(ids)].filter((id) => !!getProject(id));
  setSetting(AJUSTE_PLATAFORMA, limpios.length > 0 ? JSON.stringify(limpios) : null);
}

/** Una dirección que apunta a un contenedor del instalador de Mailway (`mailway-mail`, `mailway-webmail`…). */
const DESTINO_MAILWAY = /(?:\/\/|@)mailway-[a-z0-9-]+(?=[:/]|$)/i;

/**
 * ¿Habla algún servicio del proyecto con un contenedor de Mailway por su
 * nombre? El panel de Mailway llega al motor de correo por
 * `http://mailway-mail:8080`, que solo resuelve en `skyway-edge`. Con Mailway
 * conectado en Ajustes ya se sabe cuál es su proyecto; esto cubre el que se
 * desplegó en Skyway sin conectar: aislarlo lo dejaría sin motor.
 */
function usaContenedoresDeMailway(projectId: string): boolean {
  for (const service of listServices(projectId)) {
    if (service.type === 'database') continue;
    if (Object.values(getEnv(service.id)).some((v) => DESTINO_MAILWAY.test(v))) return true;
  }
  return false;
}

/**
 * Un proyecto de plataforma se queda en `skyway-edge`, con el panel, Traefik y
 * el motor de correo. Solo lo decide la administración: Mailway se conecta en
 * Ajustes → Correo (Mailway), la lista la guarda un administrador y la detección por las
 * variables solo vale en un proyecto sin cuenta de cliente (un cliente que
 * escribiera `http://mailway-mail` en una variable no saca su proyecto del
 * aislamiento).
 */
export function motivoDePlataforma(project: Pick<ProjectRow, 'id' | 'workspace_id'>): MotivoPlataforma | null {
  if (mailwayProject()?.id === project.id) return 'mailway';
  if (proyectosElegidos().includes(project.id)) return 'elegido';
  if (!project.workspace_id && usaContenedoresDeMailway(project.id)) return 'usa_mailway';
  return null;
}

export function esProyectoDePlataforma(project: Pick<ProjectRow, 'id' | 'workspace_id'>): boolean {
  return motivoDePlataforma(project) !== null;
}

/** Red por la que Traefik debe llegar a los servicios del proyecto. */
export function redDeBordeDeseada(project: ProjectRow): string {
  if (!aislamientoActivo() || esProyectoDePlataforma(project)) return EDGE_NETWORK;
  return projectEdgeNetworkName(project);
}

// ---------- subredes ----------

export interface Cidr {
  /** Dirección de red, como entero sin signo de 32 bits. */
  base: number;
  bits: number;
}

/** `172.18.0.0/16`. Solo IPv4: las redes de borde no llevan IPv6. */
export function parseCidr(texto: unknown): Cidr | null {
  if (typeof texto !== 'string') return null;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(texto.trim());
  if (!m) return null;
  const o = m.slice(1, 5).map(Number);
  const bits = Number(m[5]);
  if (o.some((x) => x > 255) || bits > 32) return null;
  const ip = ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
  return { base: (bits === 0 ? 0 : (ip & (0xffffffff << (32 - bits))) >>> 0) >>> 0, bits };
}

export function cidrTexto(c: Cidr): string {
  return `${c.base >>> 24}.${(c.base >>> 16) & 255}.${(c.base >>> 8) & 255}.${c.base & 255}/${c.bits}`;
}

function tamano(c: Cidr): number {
  return 2 ** (32 - c.bits);
}

export function seSolapan(a: Cidr, b: Cidr): boolean {
  return a.base < b.base + tamano(b) && b.base < a.base + tamano(a);
}

/** Primer bloque `/bits` del trozo que no pisa ninguna subred en uso; null si no queda ninguno. */
export function primerBloqueLibre(trozo: Cidr, bits: number, usadas: readonly Cidr[]): Cidr | null {
  if (bits < trozo.bits) return null;
  const paso = 2 ** (32 - bits);
  const fin = trozo.base + tamano(trozo);
  for (let base = trozo.base; base < fin; base += paso) {
    const bloque = { base, bits };
    if (!usadas.some((u) => seSolapan(u, bloque))) return bloque;
  }
  return null;
}

/**
 * Tamaño de la subred de cada red de borde. Sin esto, cada red se llevaría un
 * trozo entero del espacio de Docker (un /16 o un /20, y con la configuración
 * de fábrica solo hay unos 30): una red más por proyecto habría dejado sin
 * direcciones a un servidor con quince proyectos. Con /25 caben el enlace,
 * Traefik y 124 contenedores por proyecto, y 512 redes de borde en un /16.
 */
export function bitsDeSubred(raw: string | undefined = process.env.SKYWAY_EDGE_SUBNET_BITS): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 22 && n <= 28 ? n : 25;
}

interface Eleccion {
  subred: string;
  trozo: string;
}

/**
 * Subred para una red de borde nueva: el primer bloque libre de un trozo que
 * ya use otra red de borde o, si no queda, de uno nuevo que se le pide a
 * Docker con una red de un momento. Así el trozo es uno que Docker ha dado por
 * bueno (no pisa otra red ni una ruta del servidor: una VPN, la red privada
 * del proveedor) y Docker deja de ofrecerlo para otras redes mientras quede
 * una de borde dentro. Null: que elija Docker la subred entera.
 */
async function elegirSubred(descartadas: ReadonlySet<string>): Promise<Eleccion | null> {
  const bits = bitsDeSubred();
  const redes = (await dockerQuery.listNetworks()) as { Labels?: Record<string, string> | null; IPAM?: { Config?: { Subnet?: string }[] | null } | null }[];
  const usadas: Cidr[] = [];
  const trozos = new Map<string, Cidr>();
  for (const red of redes) {
    for (const cfg of red.IPAM?.Config ?? []) {
      const c = parseCidr(cfg?.Subnet);
      if (c) usadas.push(c);
    }
    const trozo = parseCidr(red.Labels?.[ETIQUETA_TROZO]);
    if (trozo) trozos.set(cidrTexto(trozo), trozo);
  }
  for (const d of descartadas) {
    const c = parseCidr(d);
    if (c) usadas.push(c);
  }
  for (const [texto, trozo] of trozos) {
    const libre = primerBloqueLibre(trozo, bits, usadas);
    if (libre) return { subred: cidrTexto(libre), trozo: texto };
  }

  const sonda = `${PREFIJO_SONDA}${crypto.randomBytes(4).toString('hex')}`;
  let dado: Cidr | null = null;
  try {
    const red = await docker.createNetwork({ Name: sonda, Driver: 'bridge', Labels: { 'skyway.managed': 'true' } });
    try {
      const info = (await red.inspect()) as { IPAM?: { Config?: { Subnet?: string }[] | null } };
      dado = (info.IPAM?.Config ?? []).map((c) => parseCidr(c?.Subnet)).find((c): c is Cidr => c !== null) ?? null;
    } finally {
      await red.remove().catch(() => undefined);
    }
  } catch {
    return null;
  }
  if (!dado) return null;
  const texto = cidrTexto(dado);
  // Un trozo tan pequeño como la subred (o más): entero. Es lo que da un
  // Docker con `default-address-pools` de /24 o más fino.
  if (dado.bits >= bits) return descartadas.has(texto) ? null : { subred: texto, trozo: texto };
  const libre = primerBloqueLibre(dado, bits, usadas);
  return libre ? { subred: cidrTexto(libre), trozo: texto } : null;
}

/** Las altas de redes de borde, de una en una: dos a la vez elegirían el mismo bloque. */
let colaDeAltas: Promise<unknown> = Promise.resolve();

function enSerie<T>(fn: () => Promise<T>): Promise<T> {
  const turno = colaDeAltas.then(fn, fn);
  colaDeAltas = turno.catch(() => undefined);
  return turno;
}

async function existeRed(nombre: string): Promise<boolean> {
  try {
    await dockerQuery.getNetwork(nombre).inspect();
    return true;
  } catch (err) {
    if ((err as { statusCode?: number } | null)?.statusCode === 404) return false;
    throw err;
  }
}

/** Crea la red de borde del proyecto si no existe. */
export function asegurarRedDeBorde(project: ProjectRow): Promise<string> {
  const nombre = projectEdgeNetworkName(project);
  return enSerie(async () => {
    if (await existeRed(nombre)) return nombre;
    const etiquetas = { 'skyway.managed': 'true', [ETIQUETA_BORDE]: 'true', 'skyway.project': project.id };
    const descartadas = new Set<string>();
    for (let intento = 0; intento < 4; intento++) {
      const eleccion = await elegirSubred(descartadas);
      try {
        await docker.createNetwork({
          Name: nombre,
          Driver: 'bridge',
          Labels: eleccion ? { ...etiquetas, [ETIQUETA_TROZO]: eleccion.trozo } : etiquetas,
          ...(eleccion ? { IPAM: { Driver: 'default', Config: [{ Subnet: eleccion.subred }] } } : {}),
        });
        return nombre;
      } catch (err) {
        // Otro proceso la creó a la vez.
        if (/already exists/i.test(dockerErrorText(err))) return nombre;
        if (!eleccion) throw err;
        // El bloque se ocupó entre la consulta y el alta (otra red, otra
        // instancia): se prueba el siguiente y, al final, sin subred.
        descartadas.add(eleccion.subred);
      }
    }
    try {
      await docker.createNetwork({ Name: nombre, Driver: 'bridge', Labels: etiquetas });
    } catch (err) {
      if (!/already exists/i.test(dockerErrorText(err))) throw err;
    }
    return nombre;
  });
}

// ---------- Traefik ----------

type Conexion = 'conectado' | 'ya' | 'sin_traefik';

/** Conecta Traefik a una red. No hace nada si ya estaba; `sin_traefik` si no hay contenedor (desarrollo). */
export async function conectarTraefik(red: string): Promise<Conexion> {
  try {
    await docker.getNetwork(red).connect({ Container: TRAEFIK_CONTAINER });
    return 'conectado';
  } catch (err) {
    const texto = dockerErrorText(err);
    if (/already exists|already attached|already connected/i.test(texto)) return 'ya';
    if ((err as { statusCode?: number } | null)?.statusCode === 404 && /container/i.test(texto)) return 'sin_traefik';
    throw err;
  }
}

async function desconectar(red: string, contenedor: string): Promise<void> {
  try {
    await docker.getNetwork(red).disconnect({ Container: contenedor, Force: true });
  } catch (err) {
    const e = err as { statusCode?: number } | null;
    if (e?.statusCode !== 404 && !/is not connected|not found|No such/i.test(dockerErrorText(err))) throw err;
  }
}

/** Redes a las que está conectado Traefik; null si no hay contenedor. */
async function redesDeTraefik(): Promise<{ redes: Set<string>; endurecido: boolean; id: string } | null> {
  try {
    const info = await dockerQuery.getContainer(TRAEFIK_CONTAINER).inspect();
    const sysctls = ((info.HostConfig as { Sysctls?: Record<string, string> | null } | undefined)?.Sysctls ?? {}) as Record<string, string>;
    return {
      redes: new Set(Object.keys(info.NetworkSettings?.Networks ?? {})),
      endurecido: String(sysctls['net.ipv4.ip_forward'] ?? '') === '0',
      id: info.Id,
    };
  } catch (err) {
    if ((err as { statusCode?: number } | null)?.statusCode === 404) return null;
    throw err;
  }
}

// ---------- despliegue ----------

/** ¿Tiene el servicio alguna copia conectada a la red compartida? Nunca lanza. */
export async function servicioEnRedCompartida(serviceId: string): Promise<boolean> {
  try {
    const lista = await dockerQuery.listContainers({ all: true, filters: { label: [`skyway.service=${serviceId}`] } as never });
    return lista.some((c) => !!c.NetworkSettings?.Networks?.[EDGE_NETWORK]);
  } catch {
    return false;
  }
}

export interface RedPreparada {
  red: string;
  /** La red es la del proyecto (aislada); false en la compartida. */
  aislada: boolean;
}

/**
 * Deja lista la red de borde para un despliegue: existe y Traefik está
 * conectado. Si no se puede (Docker sin subredes libres, un error al conectar
 * a Traefik), el servicio se publica en la red compartida, como hasta ahora,
 * con un aviso en el registro y una alerta: un despliegue no puede dejar un
 * dominio sin servicio por esto.
 */
export async function prepararRedDeBorde(project: ProjectRow, log: (l: string) => void): Promise<RedPreparada> {
  const deseada = redDeBordeDeseada(project);
  if (deseada === EDGE_NETWORK) {
    await ensureNetwork(EDGE_NETWORK);
    return { red: EDGE_NETWORK, aislada: false };
  }
  try {
    await asegurarRedDeBorde(project);
    await conectarTraefik(deseada);
    return { red: deseada, aislada: true };
  } catch (err) {
    const motivo = dockerErrorText(err);
    log(
      `⚠ No se ha podido preparar la red de borde del proyecto (${deseada}): ${motivo}. El servicio se publica en la red ` +
        `compartida «${EDGE_NETWORK}», sin aislar de los demás proyectos, hasta el siguiente despliegue.`,
    );
    try {
      fireAlert({
        severity: 'warning',
        type: 'red_borde',
        projectId: project.id,
        title: 'Proyecto sin red de borde propia',
        message: `No se ha podido preparar la red «${deseada}» del proyecto «${project.name}»: ${motivo.slice(0, 300)}`,
        explanation:
          'Sus servicios con dominio se han publicado en la red compartida, sin aislar de los demás proyectos. Si Docker no tiene ' +
          'subredes libres, amplía `default-address-pools` en /etc/docker/daemon.json o retira redes sin uso con `docker network prune`, ' +
          'y vuelve a desplegar.',
        dedupeKey: `red-borde:${project.id}`,
      });
    } catch {
      /* la alerta es un aviso: el despliegue sigue */
    }
    await ensureNetwork(EDGE_NETWORK);
    return { red: EDGE_NETWORK, aislada: false };
  }
}

/**
 * Al borrar un proyecto: su red de borde, con Traefik desconectado antes
 * (Docker no borra una red con contenedores dentro). Lanza si no se puede.
 */
export async function retirarRedDeBorde(project: Pick<ProjectRow, 'slug'>): Promise<void> {
  const nombre = projectEdgeNetworkName(project);
  let info: { Containers?: Record<string, unknown> | null };
  try {
    info = (await dockerQuery.getNetwork(nombre).inspect()) as typeof info;
  } catch (err) {
    if ((err as { statusCode?: number } | null)?.statusCode === 404) return;
    throw err;
  }
  for (const id of Object.keys(info.Containers ?? {})) await desconectar(nombre, id);
  try {
    await docker.getNetwork(nombre).remove();
  } catch (err) {
    if ((err as { statusCode?: number } | null)?.statusCode !== 404) throw err;
  }
}

// ---------- conciliador ----------

export interface Conciliacion {
  /** Hay contenedor de Traefik. */
  traefik: boolean;
  /** Redes de borde a las que se ha conectado Traefik en esta pasada. */
  conectadas: string[];
  /** Redes de borde de proyectos que ya no existen, retiradas. */
  retiradas: string[];
  /** Contenedores de los proyectos de plataforma conectados a `skyway-edge`. */
  plataforma: string[];
  errores: string[];
}

/** Una red de borde sin proyecto no se retira hasta pasado este tiempo: puede ser de un alta en curso. */
const GRACIA_HUERFANA_MS = 10 * 60_000;

interface RedListada {
  Name: string;
  Created?: string;
  Labels?: Record<string, string> | null;
}

let conciliando: Promise<Conciliacion> | null = null;
let repetir = false;

/**
 * Deja las redes de borde como deben estar. Idempotente y sin efectos sobre el
 * tráfico: solo conecta lo que falta.
 *
 *  1. Traefik, en todas las redes de borde. Al recrearlo docker-compose nace
 *     solo en `skyway-edge`, y mientras tanto los dominios de los proyectos
 *     aislados no responden.
 *  2. Las redes de borde de proyectos borrados que se quedaron (un borrado a
 *     medias), si ya no tienen más contenedor que Traefik.
 *  3. Los contenedores de los proyectos de plataforma, en `skyway-edge`: si
 *     Mailway se conecta en Ajustes después de desplegar su panel, o un
 *     administrador marca un proyecto, entra sin esperar a otro despliegue.
 *
 * Nunca lanza: lo que falle queda en `errores`. Una llamada mientras otra está
 * en curso espera a que termine y se repite una vez, para no perder el aviso.
 */
export function conciliarRedesDeBorde(): Promise<Conciliacion> {
  if (conciliando) {
    repetir = true;
    return conciliando;
  }
  conciliando = (async () => {
    let resultado = await conciliarUnaVez();
    while (repetir) {
      repetir = false;
      resultado = await conciliarUnaVez();
    }
    return resultado;
  })().finally(() => {
    conciliando = null;
  });
  return conciliando;
}

async function conciliarUnaVez(): Promise<Conciliacion> {
  const out: Conciliacion = { traefik: false, conectadas: [], retiradas: [], plataforma: [], errores: [] };
  let traefik: Awaited<ReturnType<typeof redesDeTraefik>>;
  let redes: RedListada[];
  try {
    traefik = await redesDeTraefik();
    redes = (await dockerQuery.listNetworks({ filters: { label: [`${ETIQUETA_BORDE}=true`] } as never })) as RedListada[];
  } catch (err) {
    out.errores.push(`No se ha podido consultar Docker: ${dockerErrorText(err)}`);
    return out;
  }
  out.traefik = traefik !== null;

  for (const red of redes) {
    if (!esRedDeBordeDeProyecto(red.Name)) continue;
    const projectId = red.Labels?.['skyway.project'];
    const huerfana = !projectId || !getProject(projectId);
    try {
      if (huerfana && Date.now() - Date.parse(red.Created ?? '') > GRACIA_HUERFANA_MS) {
        const info = (await dockerQuery.getNetwork(red.Name).inspect()) as { Containers?: Record<string, { Name?: string }> | null };
        const otros = Object.entries(info.Containers ?? {}).filter(([id, c]) => id !== traefik?.id && c?.Name !== TRAEFIK_CONTAINER);
        if (otros.length === 0) {
          await desconectar(red.Name, TRAEFIK_CONTAINER);
          await docker.getNetwork(red.Name).remove();
          out.retiradas.push(red.Name);
          continue;
        }
      }
      if (traefik && !traefik.redes.has(red.Name)) {
        if ((await conectarTraefik(red.Name)) === 'conectado') out.conectadas.push(red.Name);
      }
    } catch (err) {
      out.errores.push(`${red.Name}: ${dockerErrorText(err)}`);
    }
  }

  // Redes de un momento con las que se pide un trozo a Docker (`elegirSubred`)
  // y que un corte dejó sin borrar: cada una retiene un trozo entero.
  try {
    const sondas = (await dockerQuery.listNetworks({ filters: { name: [PREFIJO_SONDA] } as never })) as RedListada[];
    for (const sonda of sondas) {
      if (!sonda.Name.startsWith(PREFIJO_SONDA) || Date.now() - Date.parse(sonda.Created ?? '') < GRACIA_HUERFANA_MS) continue;
      await docker
        .getNetwork(sonda.Name)
        .remove()
        .catch(() => undefined);
    }
  } catch {
    /* de mejor esfuerzo */
  }

  // Los proyectos de plataforma: sus contenedores publicados, también en
  // `skyway-edge`. Marcar uno en Ajustes le devuelve así, sin desplegar nada,
  // lo que tuviera en esa red (el motor de correo, por ejemplo).
  try {
    for (const proyecto of listProjects().filter((p) => esProyectoDePlataforma(p))) {
      const lista = await dockerQuery.listContainers({
        all: true,
        filters: { label: [`skyway.project=${proyecto.id}`, 'traefik.enable=true'] } as never,
      });
      for (const c of lista) {
        if (c.NetworkSettings?.Networks?.[EDGE_NETWORK]) continue;
        const nombre = (c.Names?.[0] || c.Id).replace(/^\//, '');
        try {
          await ensureNetwork(EDGE_NETWORK);
          await docker.getNetwork(EDGE_NETWORK).connect({ Container: c.Id });
          out.plataforma.push(nombre);
        } catch (err) {
          if (!/already exists|already attached|already connected/i.test(dockerErrorText(err))) {
            out.errores.push(`${nombre}: ${dockerErrorText(err)}`);
          }
        }
      }
    }
  } catch (err) {
    out.errores.push(`Proyectos de plataforma: ${dockerErrorText(err)}`);
  }
  return out;
}

// ---------- vigilancia ----------

/** Pasada periódica: lo que cubre si se pierde el aviso de Docker. */
const CADA_MS = 60_000;
const REINTENTO_EVENTOS_MS = 5_000;
const REINTENTO_EVENTOS_MAX_MS = 60_000;

type Registro = (msg: string) => void;

let registrar: Registro = () => undefined;
let intervalo: NodeJS.Timeout | null = null;
let reintento: NodeJS.Timeout | null = null;
let flujoEventos: NodeJS.ReadableStream | null = null;
let vigilando = false;

function anotar(r: Conciliacion, motivo: string): void {
  if (r.conectadas.length > 0) {
    registrar(`Traefik conectado a ${r.conectadas.length} redes de borde (${motivo}): ${r.conectadas.join(', ')}`);
  }
  if (r.retiradas.length > 0) registrar(`Redes de borde de proyectos eliminados retiradas: ${r.retiradas.join(', ')}`);
  if (r.plataforma.length > 0) registrar(`Contenedores de proyectos de plataforma conectados a ${EDGE_NETWORK}: ${r.plataforma.join(', ')}`);
  for (const e of r.errores) registrar(`Redes de borde: ${e}`);
}

/** Concilia y deja en el registro lo que haya cambiado. Nunca lanza. */
export async function conciliarYAnotar(motivo: string): Promise<Conciliacion> {
  const r = await conciliarRedesDeBorde();
  anotar(r, motivo);
  return r;
}

/**
 * Escucha los arranques de contenedores: si el que arranca es Traefik
 * (recreado por docker-compose), se le devuelven sus redes de borde en el
 * momento en vez de esperar a la pasada periódica.
 */
function escucharEventos(espera = REINTENTO_EVENTOS_MS): void {
  if (!vigilando) return;
  const reprogramar = () => {
    flujoEventos = null;
    if (!vigilando || reintento) return;
    reintento = setTimeout(
      () => {
        reintento = null;
        escucharEventos(Math.min(espera * 2, REINTENTO_EVENTOS_MAX_MS));
      },
      espera,
    );
    reintento.unref();
  };
  docker
    .getEvents({ filters: { type: ['container'], event: ['start'] } })
    .then((flujo) => {
      if (!vigilando) {
        (flujo as unknown as { destroy?: () => void }).destroy?.();
        return;
      }
      flujoEventos = flujo;
      let resto = '';
      flujo.on('data', (trozo: Buffer) => {
        resto += trozo.toString('utf8');
        let corte: number;
        while ((corte = resto.indexOf('\n')) >= 0) {
          const linea = resto.slice(0, corte);
          resto = resto.slice(corte + 1);
          if (!linea.trim()) continue;
          try {
            const evento = JSON.parse(linea) as { Actor?: { Attributes?: { name?: string } } };
            if (evento.Actor?.Attributes?.name === TRAEFIK_CONTAINER) void conciliarYAnotar('Traefik se ha iniciado');
          } catch {
            /* una línea a medias o que no es JSON: se ignora */
          }
        }
        // Un flujo que no trae saltos de línea no puede crecer sin límite.
        if (resto.length > 1_000_000) resto = '';
      });
      flujo.once('error', reprogramar);
      flujo.once('end', reprogramar);
      flujo.once('close', reprogramar);
    })
    .catch(reprogramar);
}

/** Arranca la vigilancia: avisos de Docker y una pasada cada minuto. */
export function iniciarVigilanciaRedes(log: Registro): void {
  registrar = log;
  if (vigilando) return;
  vigilando = true;
  escucharEventos();
  intervalo = setInterval(() => void conciliarYAnotar('revisión periódica'), CADA_MS);
  intervalo.unref();
}

/** Apagado ordenado: ni más pasadas ni el flujo de eventos abierto. */
export function detenerVigilanciaRedes(): void {
  vigilando = false;
  if (intervalo) clearInterval(intervalo);
  intervalo = null;
  if (reintento) clearTimeout(reintento);
  reintento = null;
  (flujoEventos as unknown as { destroy?: () => void } | null)?.destroy?.();
  flujoEventos = null;
}

// ---------- diagnóstico ----------

export interface EstadoTraefik {
  contenedor: string;
  encontrado: boolean;
  /** Redes de borde de proyectos a las que está conectado. */
  redes: string[];
  /** Redes de borde que existen y a las que aún no está conectado. */
  sinConectar: string[];
  /** Lleva `net.ipv4.ip_forward=0` (docker-compose.yml): no reenvía paquetes entre sus redes. */
  sinReenvio: boolean;
}

export async function estadoDeTraefik(): Promise<EstadoTraefik> {
  const traefik = await redesDeTraefik();
  const redes = ((await dockerQuery.listNetworks({ filters: { label: [`${ETIQUETA_BORDE}=true`] } as never })) as RedListada[])
    .map((r) => r.Name)
    .filter(esRedDeBordeDeProyecto)
    .sort();
  return {
    contenedor: TRAEFIK_CONTAINER,
    encontrado: traefik !== null,
    redes: redes.filter((r) => traefik?.redes.has(r)),
    sinConectar: traefik ? redes.filter((r) => !traefik.redes.has(r)) : [],
    sinReenvio: traefik?.endurecido ?? false,
  };
}

/** Cierra la alerta de servicios sin aislar (ya no queda ninguno, o el aislamiento se ha desactivado). */
export function cerrarAlertaSinAislar(): void {
  resolveAlertsByDedupe(ALERTA_SIN_AISLAR);
}
