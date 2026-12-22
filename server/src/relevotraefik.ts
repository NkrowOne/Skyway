/**
 * Relevo sin corte detrás de Traefik: la ruta temporal.
 *
 * Traefik (proveedor de Docker, por etiquetas) solo quita una copia de su
 * balanceo cuando Docker avisa de que ha muerto (`die`), y Docker le quita la
 * red unos 100 ms ANTES de avisar; Traefik tarda otros 50–150 ms en releer. La
 * petición que sale hacia la copia en ese hueco no recibe respuesta: agota el
 * `dialTimeout` (2 s) y se reintenta, a veces otra vez contra la muerta. Con
 * etiquetas no tiene arreglo: las de un contenedor en marcha no se cambian, y
 * definir de otra forma el router o el servicio en la copia nueva hace que
 * Traefik descarte el que queda definido dos veces.
 *
 * Lo que Skyway sí controla es el proveedor HTTP que Traefik ya le lee
 * (`GET /api/traefik/mailway`). Antes de parar una copia se publica por ahí
 * un gemelo de cada router de las etiquetas de las copias que se quedan: la
 * misma regla, el mismo punto de entrada, TLS y middlewares (los de las
 * etiquetas, `…@docker`), más prioridad y un servicio propio con SOLO las
 * copias que se quedan, por su IP en su red de borde (la que usa Traefik).
 * Cuando Traefik lo ha leído y aplicado, la copia que se va ya no recibe
 * peticiones nuevas y se para sin que nadie lo note. Cuando Traefik ha quitado
 * la copia muerta de su balanceo, la ruta temporal se retira y el servicio
 * vuelve a sus etiquetas.
 *
 * Skyway sabe que Traefik ha leído la ruta porque es él quien se la sirve:
 * cada cambio de lo publicado sube la generación, y la respuesta a Traefik
 * anota la que se lleva. Lo que tarda en aplicarla se acota con su espera
 * entre dos cambios de un mismo proveedor (`providersThrottleDuration`, 2 s).
 *
 * Nada de esto se guarda: vive en memoria y solo mientras dura el despliegue
 * que lo publicó. Si el relevo falla o se cancela, `cerrar()` lo retira; si
 * Skyway se reinicia, la primera lectura de Traefik ya no lo trae (ver
 * `esperarPrimeraLectura`). Una ruta temporal olvidada dejaría el dominio
 * apuntando a una IP que Docker puede dar a otro contenedor.
 *
 * Sin Traefik leyendo el proveedor (desarrollo, o un proxy propio) no hay ruta
 * temporal: queda la pausa de siempre (`RELEVO_TRAEFIK_MS`).
 */
import { dockerQuery } from './docker/client';
import { SUFIJO_MEDIDA } from './docker/containers';
import { EDGE_NETWORK } from './docker/networks';
import { stableStringify } from './mailwaytraefik';

/**
 * Lo que Skyway espera a Traefik cuando arranca o muere un contenedor.
 *
 * Traefik lee Docker cada vez que un contenedor arranca o muere, sea de quien
 * sea, y tras pasar una lectura a su configuración no pasa la siguiente hasta
 * 2 s después (`providersThrottleDuration`). Con dos veces esa espera (lo que
 * tarda, en el peor caso, en pasar la última lectura y quedar libre) más un
 * margen, Traefik ha aplicado el cambio.
 *
 * Se usa dos veces. Con la ruta temporal, es lo que se espera desde que muere
 * la última copia retirada hasta quitar la ruta: antes, Traefik podría seguir
 * con la muerta en el balanceo de las etiquetas. Sin ella (Traefik no lee el
 * proveedor HTTP), es la pausa entre que la copia nueva atiende y la parada de
 * la anterior, para que Traefik esté libre y se entere de la baja al momento;
 * ahí queda el hueco de arriba: una o dos peticiones por relevo, servidas en
 * 2 o 4 s. `0` desactiva las dos cosas: Skyway no espera a Traefik.
 */
export const RELEVO_TRAEFIK_MS = (() => {
  const crudo = process.env.SKYWAY_RELEVO_TRAEFIK_MS?.trim();
  const n = crudo ? Number(crudo) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 60_000) : 4500;
})();

/** Tiempos del relevo. Son constantes: solo las pruebas los cambian. */
export const TIEMPOS_RELEVO = {
  /** De la muerte de una copia a que Traefik la haya quitado de su balanceo. */
  bajaMs: RELEVO_TRAEFIK_MS,
  /** `providersThrottleDuration` de Traefik: lo más que retrasa un cambio que ya ha leído. */
  esperaTraefikMs: 2000,
  /** Lo que se le da a Traefik para recibir la respuesta y aplicarla. */
  margenMs: 1000,
  /** Lo más que se espera a que Traefik lea la ruta temporal (sondea cada 2 s; en una instalación sin actualizar, cada 15 s). */
  lecturaMs: 20_000,
  /** Traefik lee el proveedor si lo ha hecho hace menos de esto. */
  recienteMs: 45_000,
  /**
   * Al arrancar, lo más que se espera a la primera lectura de Traefik: mientras
   * Skyway no contestaba ha ido espaciando sus intentos, hasta 90 s entre dos.
   */
  arranqueMs: 100_000,
  /**
   * Al apagarse Skyway, lo más que se espera a que Traefik lea que la ruta ya
   * no existe: su sondeo (2 s) y un poco más, dentro de los 3 s que el apagado
   * da a los despliegues en curso.
   */
  apagadoMs: 2500,
  /** Cada cuánto se mira si Traefik ha leído. */
  pasoMs: 50,
};

function dormir(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------- la ruta temporal de un servicio (función pura) ----------

/** Una copia en marcha del servicio, como la ve Docker. */
export interface CopiaDeServicio {
  nombre: string;
  etiquetas: Record<string, string>;
  /** Su IP en cada red a la que está conectada. */
  ips: Record<string, string>;
  /**
   * false si la imagen trae HEALTHCHECK y Docker no la da por sana (arrancando
   * o «unhealthy»): Traefik no manda peticiones a una copia así, y la ruta
   * temporal tampoco.
   */
  sana?: boolean;
}

export interface RouterDeRelevo {
  rule: string;
  entryPoints: string[];
  service: string;
  priority: number;
  middlewares?: string[];
  tls?: { certResolver: string };
}

/** Lo que se publica durante el relevo de un servicio. */
export interface PlanRelevo {
  routers: Record<string, RouterDeRelevo>;
  /** Nombre del servicio temporal. */
  servicio: string;
  /** Las copias que se quedan (`http://ip:puerto`). */
  servidores: string[];
}

export interface ConfigRelevos {
  http: {
    routers: Record<string, RouterDeRelevo>;
    services: Record<string, { loadBalancer: { servers: { url: string }[] } }>;
  };
}

/** Todo lo de aquí empieza por «skyway-», que Mailway no puede usar (`mezclarConfiguracion`). */
const PREFIJO = 'skyway-relevo-';
/**
 * Por encima de cualquier router de etiquetas, que llevan la prioridad por
 * defecto de Traefik (la longitud de su regla), y muy por debajo de sus
 * routers internos (el reto HTTP-01 de Let's Encrypt).
 */
export const PRIORIDAD_RELEVO = 1_000_000;
const CERT_RESOLVER = 'le';
const ENTRADAS = new Set(['web', 'websecure']);
const NOMBRE = '[A-Za-z0-9][A-Za-z0-9_-]{0,127}';
const NOMBRE_RE = new RegExp(`^${NOMBRE}$`);
const ROUTER_RE = new RegExp(`^traefik\\.http\\.routers\\.(${NOMBRE})\\.(.+)$`);
const PUERTO_RE = new RegExp(`^traefik\\.http\\.services\\.${NOMBRE}\\.loadbalancer\\.server\\.port$`);
const TERMINO_RE = /^Host\(`([^`]*)`\)$/;
/** Nombre de host completo en minúsculas, como en el puente de Mailway y en las redirecciones. */
const HOST_RE = /^(?=.{4,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
/** Lo que Skyway escribe en un router (`traefikLabels`): con cualquier otra cosa no se sabe copiarlo. */
const CLAVES_ROUTER = new Set(['rule', 'entrypoints', 'service', 'middlewares', 'tls.certresolver', 'observability.accesslogs']);

/**
 * Hosts de una regla de las etiquetas (`Host(…) || Host(…)`), o null si lleva
 * algo más. Los escribió Skyway con dominios ya validados; se comprueban de
 * nuevo porque van dentro de una regla de Traefik, que obedece lo que reciba.
 */
function hostsDeRegla(regla: string): string[] | null {
  const hosts: string[] = [];
  for (const termino of regla.split('||')) {
    const m = TERMINO_RE.exec(termino.trim());
    if (!m) return null;
    const host = m[1].toLowerCase();
    if (!HOST_RE.test(host)) return null;
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts.length > 0 ? hosts : null;
}

interface RouterDeEtiquetas {
  hosts: string[];
  entryPoints: string[];
  middlewares: string[];
  tls: boolean;
}

/** Los routers que declaran las etiquetas de una copia; null si alguno no es como los que escribe Skyway. */
function routersDeEtiquetas(etiquetas: Record<string, string>): Map<string, RouterDeEtiquetas> | null {
  const crudos = new Map<string, Record<string, string>>();
  for (const [clave, valor] of Object.entries(etiquetas)) {
    if (!clave.startsWith('traefik.http.routers.')) continue;
    const m = ROUTER_RE.exec(clave);
    if (!m || !CLAVES_ROUTER.has(m[2])) return null;
    // El de las rutas que se miden (visitas.ts) repite los nombres del
    // principal: con el gemelo del principal basta. Ningún gemelo registra
    // accesos, así que las visitas de esos segundos no se cuentan.
    if (m[1].endsWith(SUFIJO_MEDIDA)) continue;
    crudos.set(m[1], { ...(crudos.get(m[1]) ?? {}), [m[2]]: valor });
  }
  const lista = (texto: string | undefined) =>
    (texto ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  const routers = new Map<string, RouterDeEtiquetas>();
  for (const [nombre, r] of crudos) {
    const hosts = hostsDeRegla(r.rule ?? '');
    const entryPoints = lista(r.entrypoints);
    const middlewares = lista(r.middlewares);
    const resolver = r['tls.certresolver'];
    if (!hosts || entryPoints.length === 0 || !entryPoints.every((e) => ENTRADAS.has(e))) return null;
    if (!middlewares.every((mw) => NOMBRE_RE.test(mw))) return null;
    if (resolver !== undefined && resolver !== CERT_RESOLVER) return null;
    routers.set(nombre, { hosts, entryPoints, middlewares, tls: resolver !== undefined });
  }
  return routers;
}

/** A dónde manda Traefik el tráfico de una copia: su IP en la red de su etiqueta y el puerto del servicio. */
function destinoDe(copia: CopiaDeServicio, base: string): string | null {
  const red = copia.etiquetas['traefik.docker.network'] || EDGE_NETWORK;
  const ip = copia.ips[red];
  if (!ip || !IPV4_RE.test(ip)) return null;
  let puerto = copia.etiquetas[`traefik.http.services.${base}.loadbalancer.server.port`];
  if (puerto === undefined) {
    const otros = Object.entries(copia.etiquetas).filter(([clave]) => PUERTO_RE.test(clave));
    if (otros.length !== 1) return null;
    puerto = otros[0][1];
  }
  const n = Number(puerto);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? `http://${ip}:${n}` : null;
}

export interface DatosDePlan {
  /** Nombre base del servicio en Traefik (`traefikServiceName`). */
  base: string;
  /** Las copias en marcha del servicio, también las que se van. */
  copias: readonly CopiaDeServicio[];
  /** Nombres de las copias que se retiran: no reciben tráfico. */
  apartadas: ReadonlySet<string>;
  /** Despliegue en curso: si dos versiones publican distinto un mismo nombre, vale la suya. */
  despliegue?: string;
  /**
   * Los nombres que el servicio tiene ahora. Uno que ha dejado y que una copia
   * anterior aún lleva en sus etiquetas no se copia: puede ser ya de otro
   * servicio, y la ruta temporal se lo quitaría mientras dura.
   */
  hosts?: ReadonlySet<string>;
}

/**
 * La ruta temporal de un servicio: un gemelo de cada router de las etiquetas
 * de las copias que se quedan, hacia esas copias. Lo que solo publica una
 * copia que se va (un nombre que el servicio deja) desaparece con ella.
 *
 * Durante un relevo conviven dos versiones, y pueden publicar distinto un
 * mismo nombre (se ha activado TLS, o han cambiado los dominios): cada nombre
 * se copia una vez por punto de entrada, de la versión que se despliega si la
 * lleva. Dos gemelos con la misma prioridad para un mismo nombre dejarían a
 * Traefik elegir.
 *
 * Todo o nada: null si no queda ninguna copia que atienda, si de alguna no se
 * sabe la dirección o si algún router no es como los que escribe Skyway. Con
 * una ruta a medias, lo que quedara fuera perdería además la pausa de siempre.
 */
export function planDeRelevo(o: DatosDePlan): PlanRelevo | null {
  const publicadas = o.copias.filter((c) => c.etiquetas['traefik.enable'] === 'true');
  const quedan = publicadas.filter((c) => !o.apartadas.has(c.nombre));
  if (quedan.length === 0) return null;
  const servidores = new Set<string>();
  const declarados = new Map<CopiaDeServicio, Map<string, RouterDeEtiquetas>>();
  for (const copia of publicadas) {
    const suyos = routersDeEtiquetas(copia.etiquetas);
    if (!suyos) return null;
    declarados.set(copia, suyos);
  }
  for (const copia of quedan) {
    if (copia.sana === false) continue;
    const destino = destinoDe(copia, o.base);
    if (!destino) return null;
    servidores.add(destino);
  }
  if (servidores.size === 0) return null;

  const servicio = `${PREFIJO}${o.base}`;
  const delDespliegue = (c: CopiaDeServicio) => (o.despliegue && c.etiquetas['skyway.deployment'] === o.despliegue ? 0 : 1);
  const routers: Record<string, RouterDeRelevo> = {};
  /** `entrada|host` que ya tiene gemelo. */
  const cubiertos = new Set<string>();
  for (const copia of [...quedan].sort((a, b) => delDespliegue(a) - delDespliegue(b) || a.nombre.localeCompare(b.nombre))) {
    const suyos = [...declarados.get(copia)!].sort(([a], [b]) => a.localeCompare(b));
    for (const [nombre, r] of suyos) {
      const gemelo = `${PREFIJO}${nombre}`;
      if (routers[gemelo]) continue;
      const hosts = r.hosts.filter((h) => (!o.hosts || o.hosts.has(h)) && !r.entryPoints.some((e) => cubiertos.has(`${e}|${h}`)));
      if (hosts.length === 0) continue;
      for (const e of r.entryPoints) for (const h of hosts) cubiertos.add(`${e}|${h}`);
      routers[gemelo] = {
        rule: hosts.map((h) => `Host(\`${h}\`)`).join(' || '),
        entryPoints: r.entryPoints,
        service: servicio,
        priority: PRIORIDAD_RELEVO,
        ...(r.middlewares.length > 0 ? { middlewares: r.middlewares.map((mw) => `${mw}@docker`) } : {}),
        ...(r.tls ? { tls: { certResolver: CERT_RESOLVER } } : {}),
      };
    }
  }
  if (Object.keys(routers).length === 0) return null;
  return { routers, servicio, servidores: [...servidores].sort() };
}

/** Las copias en marcha de un servicio, con sus etiquetas y sus direcciones. */
export async function copiasDelServicio(serviceId: string): Promise<CopiaDeServicio[]> {
  const lista = await dockerQuery.listContainers({ filters: { label: [`skyway.service=${serviceId}`], status: ['running'] } as never });
  return lista.map((c) => ({
    nombre: (c.Names?.[0] || c.Id).replace(/^\//, ''),
    etiquetas: c.Labels ?? {},
    ips: Object.fromEntries(Object.entries(c.NetworkSettings?.Networks ?? {}).map(([red, r]) => [red, r?.IPAddress ?? ''])),
    // Docker lo dice en el estado: «Up 2 minutes (unhealthy)», «Up 3 seconds (health: starting)».
    sana: !/\((?:unhealthy|health: starting)\)/.test(c.Status ?? ''),
  }));
}

// ---------- lo publicado y lo que Traefik ha leído ----------

interface Publicado {
  plan: PlanRelevo;
  json: string;
  /** Quién lo publicó: solo él lo retira. */
  llave: symbol;
  /** ¿Sigue en marcha el despliegue que lo publicó? */
  vigente: () => boolean;
}

const publicados = new Map<string, Publicado>();
/** Sube con cada cambio de lo publicado. */
let generacion = 0;
/** La generación más alta que se ha llevado Traefik, y desde cuándo se da por aplicada. */
let leida = 0;
let aplicadaEn = 0;
/** Cuándo leyó Traefik por última vez, y por primera vez desde el arranque. */
let ultimaLectura = 0;
let primeraLectura = 0;
/** Última lectura desde una dirección que Skyway sabe que es de Traefik. */
let ultimaReconocida = 0;

/** Publica (o cambia) la ruta temporal de un servicio. Devuelve la generación que Traefik tiene que leer. */
export function publicarRelevo(serviceId: string, plan: PlanRelevo, llave: symbol, vigente: () => boolean = () => true): number {
  const json = stableStringify(plan);
  if (publicados.get(serviceId)?.json !== json) generacion += 1;
  publicados.set(serviceId, { plan, json, llave, vigente });
  return generacion;
}

/** Retira la ruta temporal de un servicio, si es de quien la pide. Devuelve la generación que ya no la trae. */
export function retirarRelevo(serviceId: string, llave: symbol): number | null {
  if (publicados.get(serviceId)?.llave !== llave) return null;
  publicados.delete(serviceId);
  generacion += 1;
  return generacion;
}

/**
 * Lo que se sirve a Traefik ahora y su generación. Lo de un despliegue que ya
 * no está en marcha no se sirve: `cerrar()` lo retira siempre, y esto cubre el
 * día en que no llegue a ejecutarse.
 */
export function configuracionDeRelevos(): { config: ConfigRelevos; generacion: number } {
  const config: ConfigRelevos = { http: { routers: {}, services: {} } };
  for (const [serviceId, p] of publicados) {
    if (!p.vigente()) {
      publicados.delete(serviceId);
      generacion += 1;
      continue;
    }
    Object.assign(config.http.routers, p.plan.routers);
    config.http.services[p.plan.servicio] = { loadBalancer: { servers: p.plan.servidores.map((url) => ({ url })) } };
  }
  return { config, generacion };
}

/**
 * Traefik se lleva la configuración de esa generación. Desde cuándo se da por
 * aplicada: Traefik no pasa un cambio de un proveedor hasta 2 s después del
 * anterior, y el anterior no pudo leerlo después de su lectura anterior. Con
 * su sondeo de 2 s no queda nada que esperar más que el margen.
 *
 * `reconocida`: la petición viene de una dirección del contenedor de Traefik.
 * La ruta también la puede pedir un contenedor de la red de plataforma, y esa
 * lectura no dice nada de Traefik: daría por leída una ruta que no lo está y
 * la copia anterior se pararía antes de tiempo. Mientras Traefik lee desde
 * una dirección reconocida, las de cualquier otra no cuentan. Si ninguna lo
 * es (Traefik con otro nombre, otro proxy delante, o recién recreado con otra
 * dirección), cuentan todas: no reconocer a Traefik no puede dejar los relevos
 * sin ruta temporal.
 */
export function anotarLecturaDeTraefik(gen: number, ahora = Date.now(), reconocida = false): void {
  if (reconocida) ultimaReconocida = ahora;
  else if (ultimaReconocida > 0 && ahora - ultimaReconocida < TIEMPOS_RELEVO.recienteMs) return;
  const desdeLaAnterior = ultimaLectura ? ahora - ultimaLectura : Infinity;
  ultimaLectura = ahora;
  if (!primeraLectura) primeraLectura = ahora;
  if (gen > leida) {
    leida = gen;
    aplicadaEn = ahora + Math.max(0, TIEMPOS_RELEVO.esperaTraefikMs - desdeLaAnterior) + TIEMPOS_RELEVO.margenMs;
  }
}

/** La generación más alta que Traefik se ha llevado. */
export function generacionLeidaPorTraefik(): number {
  return leida;
}

/** ¿Lee Traefik el proveedor HTTP de Skyway? Sin Traefik (desarrollo) no hay a quién esperar. */
export function traefikLeeElProveedor(ahora = Date.now()): boolean {
  return ultimaLectura > 0 && ahora - ultimaLectura < TIEMPOS_RELEVO.recienteMs;
}

/**
 * Al arrancar, antes de tocar las copias que dejó un relevo cortado: espera a
 * que Traefik lea el proveedor por primera vez y lo aplique. Si Skyway cayó
 * con una ruta temporal publicada, Traefik la conserva (se queda con la última
 * configuración que pudo leer) y sigue mandando el dominio solo a la copia
 * nueva, que es la que esa limpieza puede retirar. Con la primera lectura, la
 * ruta desaparece y el servicio vuelve a sus etiquetas. Sin Traefik, se deja
 * de esperar al cabo del plazo (largo: ver `arranqueMs`).
 */
export async function esperarPrimeraLectura(): Promise<boolean> {
  if (RELEVO_TRAEFIK_MS === 0) return false;
  const limite = Date.now() + TIEMPOS_RELEVO.arranqueMs;
  while (!primeraLectura) {
    if (Date.now() >= limite) return false;
    await dormir(TIEMPOS_RELEVO.pasoMs);
  }
  const resto = primeraLectura + TIEMPOS_RELEVO.esperaTraefikMs + TIEMPOS_RELEVO.margenMs - Date.now();
  if (resto > 0) await dormir(resto);
  return true;
}

/** Solo para las pruebas: como recién arrancado. */
export function reiniciarRelevosParaPruebas(): void {
  publicados.clear();
  generacion = 0;
  leida = 0;
  aplicadaEn = 0;
  ultimaLectura = 0;
  primeraLectura = 0;
  ultimaReconocida = 0;
}

// ---------- el relevo de un despliegue ----------

export interface OpcionesRelevo {
  serviceId: string;
  /** Nombre base del servicio en Traefik (`traefikServiceName`). */
  base: string;
  /** Despliegue que hace el relevo. */
  despliegue: string;
  log: (linea: string) => void;
  /** ¿Sigue en marcha el despliegue? Si no, lo publicado deja de servirse. */
  vigente?: () => boolean;
  /** Los nombres que el servicio tiene ahora (ver `DatosDePlan.hosts`). */
  hosts?: ReadonlySet<string>;
  /**
   * Lanza si Skyway se está apagando. Corta las esperas: al apagar quedan unos
   * segundos, y lo que importa es que Traefik lea la ruta ya retirada antes de
   * que Skyway deje de contestarle.
   */
  comprobarApagado?: () => void;
  /** Las copias en marcha del servicio; por defecto, las que dice Docker. */
  copias?: () => Promise<CopiaDeServicio[]>;
}

/**
 * El relevo de las copias de un servicio en un despliegue. `apartar` antes de
 * parar cada copia, `anotarBaja` cuando ha parado y `cerrar` al final, pase lo
 * que pase (en un `finally`).
 *
 * Las esperas no se cortan con «Cancelar», como no se cortaba la pausa: son
 * unos segundos, la versión nueva ya está validada y atendiendo, y dejar el
 * relevo a medias serían dos copias en marcha hasta la siguiente acción. Solo
 * las corta el apagado de Skyway (`comprobarApagado`).
 */
export class RelevoDeServicio {
  private readonly llave = Symbol('relevo');
  private readonly apartadas = new Set<string>();
  private publicado = false;
  private ultimaBaja: number | null = null;
  private avisado = false;

  constructor(private readonly o: OpcionesRelevo) {}

  /**
   * Deja a esa copia sin peticiones nuevas antes de pararla. Devuelve si
   * Traefik ya ha aplicado la ruta temporal. Si no puede (Traefik no lee el
   * proveedor, o no se sabe copiar el servicio), hace la pausa de siempre,
   * salvo con `sinPausa` (una copia que nunca llegó a atender).
   */
  async apartar(nombre: string, opts: { sinPausa?: boolean } = {}): Promise<boolean> {
    this.apartadas.add(nombre);
    if (RELEVO_TRAEFIK_MS === 0) return false;
    if (await this.publicarYEsperar()) return true;
    if (!opts.sinPausa) await this.esperarHasta(Date.now() + RELEVO_TRAEFIK_MS);
    return false;
  }

  /** La copia apartada ha parado: desde ahora cuenta lo que tarda Traefik en quitarla de su balanceo. */
  anotarBaja(): void {
    this.ultimaBaja = Date.now();
  }

  /**
   * Retira la ruta temporal, cuando Traefik ya ha quitado de las etiquetas la
   * última copia parada: antes, el servicio volvería a un balanceo con la
   * muerta dentro. Nunca lanza, y no se corta con la cancelación: es lo que
   * deja el servicio como estaba.
   *
   * Si Skyway se está apagando, la retira ya y espera a que Traefik lo lea:
   * mientras Skyway no contesta, Traefik se queda con lo último que leyó, y
   * una ruta temporal ahí seguiría apuntando a las direcciones de ahora
   * aunque una copia se reiniciara con otra.
   */
  async cerrar(): Promise<void> {
    if (!this.publicado) return;
    try {
      if (this.ultimaBaja !== null) await this.esperarHasta(this.ultimaBaja + TIEMPOS_RELEVO.bajaMs);
    } catch {
      // Skyway se apaga: no se espera más.
    }
    const gen = retirarRelevo(this.o.serviceId, this.llave);
    this.publicado = false;
    if (gen === null || !this.apagando() || !traefikLeeElProveedor()) return;
    const limite = Date.now() + TIEMPOS_RELEVO.apagadoMs;
    while (leida < gen && Date.now() < limite) await dormir(TIEMPOS_RELEVO.pasoMs);
  }

  private apagando(): boolean {
    try {
      this.o.comprobarApagado?.();
      return false;
    } catch {
      return true;
    }
  }

  private async publicarYEsperar(): Promise<boolean> {
    if (!traefikLeeElProveedor()) return false;
    let plan: PlanRelevo | null;
    try {
      const copias = await (this.o.copias ?? (() => copiasDelServicio(this.o.serviceId)))();
      plan = planDeRelevo({ base: this.o.base, copias, apartadas: this.apartadas, despliegue: this.o.despliegue, hosts: this.o.hosts });
    } catch {
      // Docker no contesta: sin direcciones no hay ruta que publicar.
      plan = null;
    }
    if (!plan) return false;
    const gen = publicarRelevo(this.o.serviceId, plan, this.llave, this.o.vigente);
    this.publicado = true;
    const limite = Date.now() + TIEMPOS_RELEVO.lecturaMs;
    while (leida < gen) {
      this.o.comprobarApagado?.();
      if (Date.now() >= limite) {
        if (!this.avisado) {
          this.avisado = true;
          this.o.log(
            '⚠ Traefik no ha leído a tiempo la ruta temporal del relevo: la copia se retira tras la pausa habitual y alguna ' +
              'petición puede tardar unos segundos.',
          );
        }
        return false;
      }
      await dormir(TIEMPOS_RELEVO.pasoMs);
    }
    await this.esperarHasta(aplicadaEn);
    return true;
  }

  /** Espera hasta ese momento, atenta al apagado de Skyway. */
  private async esperarHasta(momento: number): Promise<void> {
    for (;;) {
      this.o.comprobarApagado?.();
      const resto = momento - Date.now();
      if (resto <= 0) return;
      await dormir(Math.min(resto, 200));
    }
  }
}
