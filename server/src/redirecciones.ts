/**
 * Prepublicación y redirecciones del cambio de dominio, publicadas por el
 * proveedor HTTP de Traefik (`GET /api/traefik/mailway`, que Traefik lee cada
 * 2 s) sin desplegar nada.
 *
 *  - **Redirecciones** (`domain_redirects`): el nombre viejo responde con una
 *    redirección al nuevo que conserva la ruta y la consulta. Es temporal
 *    (302/307) hasta `permanent_from` y permanente (301/308) después: el
 *    cambio se calcula en cada sondeo, sin tareas programadas. Sobreviven al
 *    borrado del servicio, que ya no tiene que servir el nombre viejo.
 *  - **Prepublicación** (`domain_prepublished`): el nombre nuevo se sirve con
 *    el contenedor que ya está en marcha antes de pasar, para que su
 *    certificado exista antes del cambio. Solo cuando su DNS ya apunta aquí
 *    (`dns_ok_at`): Traefik no vuelve a intentar un certificado que falló.
 *
 * Todos los routers tienen prioridad 1. Las etiquetas de los contenedores
 * llevan la prioridad por defecto de Traefik (la longitud de la regla, siempre
 * mayor), así que mientras un servicio reclame el nombre gana el servicio y,
 * al dejar de reclamarlo, la redirección o la prepublicación toman el control
 * sin hueco. El reto HTTP-01 no se ve afectado: Traefik lo atiende en un router
 * interno con prioridad máxima.
 *
 * Cada nombre lo publica un solo router de los de aquí (ver
 * `redireccionesVigentes`): entre dos reglas iguales con la misma prioridad,
 * Traefik elige sin un orden fijo.
 */
import crypto from 'crypto';
import tls from 'tls';
import {
  DomainRedirectRow,
  getProject,
  getService,
  listDomainRedirects,
  listPrepublished,
  listServicesForProjects,
} from './db';
import { traefikServiceName } from './docker/containers';
import { parseHostRule, TraefikDynamicConfig } from './mailwaytraefik';
import { ConfigErrores, SIN_ERRORES } from './paginaerrortraefik';
import type { ConfigRelevos } from './relevotraefik';
import { tlsEnabled } from './tls';

export interface TraefikRouterSkyway {
  rule: string;
  entryPoints: string[];
  service: string;
  priority: number;
  middlewares?: string[];
  tls?: { certResolver: string };
}

export interface ConfigSkyway {
  http: {
    routers: Record<string, TraefikRouterSkyway>;
    middlewares: Record<
      string,
      {
        redirectRegex?: { regex: string; replacement: string; permanent: boolean };
        redirectScheme?: { scheme: 'https'; permanent: boolean };
      }
    >;
  };
}

/** Lo que se entrega a Traefik: la configuración de Mailway ya saneada más la propia. */
export interface ConfigTraefikMezclada {
  http?: {
    routers?: Record<string, unknown>;
    services?: Record<string, unknown>;
    middlewares?: Record<string, unknown>;
  };
}

const PRIORIDAD = 1;
const CERT_RESOLVER = 'le';
/** Prefijo de todo lo que publica Skyway por el proveedor HTTP: Mailway no puede usarlo. */
const PREFIJO_SKYWAY = 'skyway-';
/**
 * `rawURL` es `esquema://host[:puerto]` + `RequestURI` (`redirect_regex.go`):
 * con esto la ruta y la consulta pasan intactas al nombre nuevo.
 */
const REGEX_REDIRECCION = '^https?://[^/]+(.*)$';
const MW_PRE_HTTPS = 'skyway-pre-https';
/** Nombre de host completo en minúsculas, como en el puente de Mailway: nada que pueda alterar la regla. */
const HOST_RE = /^(?=.{4,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Las filas las escribe el asistente con hosts ya validados; se comprueban de
 * nuevo porque van dentro de una regla de Traefik, que obedece lo que reciba
 * (un acento grave de más bastaría para añadir otra condición).
 */
function hostValido(raw: unknown): string | null {
  const host = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return HOST_RE.test(host) ? host : null;
}

/** Huella corta del host para el nombre del router: los puntos no son válidos en un nombre. */
function huella(host: string): string {
  return crypto.createHash('sha256').update(host).digest('hex').slice(0, 8);
}

/** Nombres que tienen en `domains` los servicios de esos proyectos, en minúsculas. */
function hostsDeServicios(projectIds: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (projectIds.length === 0) return out;
  for (const servicios of listServicesForProjects([...new Set(projectIds)]).values()) {
    for (const servicio of servicios) {
      const dominios = (servicio.config as { domains?: unknown }).domains;
      if (!Array.isArray(dominios)) continue;
      for (const d of dominios) if (typeof d === 'string') out.add(d.trim().toLowerCase());
    }
  }
  return out;
}

interface Redireccion {
  host: string;
  destino: string;
  fila: DomainRedirectRow;
}

/**
 * Orden de antigüedad de dos redirecciones. `permanent_from` es el momento de
 * pasar más siete días y se vuelve a escribir cada vez que un cambio pasa,
 * también al reutilizar la fila de un nombre (`created_at` no cambia
 * entonces), así que dice cuál es la decisión más reciente.
 */
function compararAntiguedad(a: DomainRedirectRow, b: DomainRedirectRow): number {
  return a.permanent_from - b.permanent_from || a.created_at - b.created_at || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0);
}

/**
 * Las redirecciones que se publican. Un nombre lo publica, por este orden, el
 * servicio que lo tenga en sus dominios, la prepublicación y, solo si no hay
 * ninguno de los dos, la redirección (`ocupado`).
 *
 * Una redirección cuyo nombre vuelve a servirse viene de un cambio anterior
 * (de dominio.es a dominio2.es y, después, otro cambio de vuelta): las
 * redirecciones se guardan al menos 12 meses y el proyecto puede volver a
 * usar sus nombres. Se conserva en la base, pero no se publica: dos reglas
 * iguales con prioridad 1 dejarían a Traefik elegir sin orden fijo, y al
 * dejar de servirse el nombre (servicio borrado o parado, o el hueco entre
 * dos contenedores con volúmenes) mandaría al otro nombre, que redirige de
 * vuelta: un bucle que el navegador guarda si ya es permanente.
 *
 * Por lo mismo, un ciclo entre redirecciones que no se sirven (borrado el
 * servicio de los dos nombres) se rompe quitando la más antigua, que es la
 * decisión que el cambio más reciente deshizo. Las cadenas (a → b → c) se
 * publican tal cual: cada salto es una redirección válida.
 */
function redireccionesVigentes(filas: readonly DomainRedirectRow[], ocupado: (host: string) => boolean): Redireccion[] {
  const vigentes = new Map<string, Redireccion>();
  for (const fila of filas) {
    const host = hostValido(fila.host);
    const destino = hostValido(fila.to_host);
    if (!host || !destino || host === destino || ocupado(host)) continue;
    vigentes.set(host, { host, destino, fila });
  }
  // Cada nombre redirige a un solo destino (`host` es la clave primaria), así
  // que cada recorrido acaba fuera, en un nombre ya visto o en un ciclo nuevo.
  const recorridoDe = new Map<string, number>();
  let recorrido = 0;
  for (const inicio of [...vigentes.keys()]) {
    if (recorridoDe.has(inicio)) continue;
    recorrido += 1;
    const camino: string[] = [];
    let actual: string | undefined = inicio;
    while (actual !== undefined && vigentes.has(actual) && !recorridoDe.has(actual)) {
      recorridoDe.set(actual, recorrido);
      camino.push(actual);
      actual = vigentes.get(actual)?.destino;
    }
    if (actual === undefined || recorridoDe.get(actual) !== recorrido) continue;
    const ciclo = camino.slice(camino.indexOf(actual)).map((h) => vigentes.get(h) as Redireccion);
    const antigua = ciclo.reduce((a, b) => (compararAntiguedad(a.fila, b.fila) <= 0 ? a : b));
    vigentes.delete(antigua.host);
  }
  return [...vigentes.values()];
}

/** Configuración propia de Skyway para el proveedor HTTP. Pura salvo las lecturas de la base. */
export function configuracionTraefikSkyway(ahora = Date.now()): ConfigSkyway {
  const conTls = tlsEnabled();
  const routers: ConfigSkyway['http']['routers'] = {};
  const middlewares: ConfigSkyway['http']['middlewares'] = {};

  // La prepublicación va primero: el nombre que publica ya no redirige (abajo).
  const prepublicados = new Set<string>();
  for (const fila of listPrepublished()) {
    if (fila.dns_ok_at === null || fila.dns_ok_at === undefined) continue;
    const host = hostValido(fila.host);
    if (!host) continue;
    const servicio = getService(fila.service_id);
    if (!servicio || servicio.project_id !== fila.project_id) continue;
    const proyecto = getProject(servicio.project_id);
    if (!proyecto) continue;
    // Sin dominios el contenedor no lleva etiquetas de Traefik y el servicio
    // `@docker` no existe: el router solo dejaría un error en el registro.
    const dominios = (servicio.config as { domains?: unknown }).domains;
    if (!Array.isArray(dominios) || dominios.length === 0) continue;
    const nombre = `skyway-pre-${huella(host)}`;
    const rule = `Host(\`${host}\`)`;
    // El servicio con el nombre base de las etiquetas (`traefikServiceName`),
    // el mismo en todas las versiones del contenedor.
    const service = `${traefikServiceName(proyecto, servicio)}@docker`;
    routers[nombre] = {
      rule,
      entryPoints: ['web'],
      priority: PRIORIDAD,
      service,
      ...(conTls ? { middlewares: [MW_PRE_HTTPS] } : {}),
    };
    if (conTls) {
      middlewares[MW_PRE_HTTPS] = { redirectScheme: { scheme: 'https', permanent: true } };
      routers[`${nombre}-secure`] = {
        rule,
        entryPoints: ['websecure'],
        priority: PRIORIDAD,
        service,
        tls: { certResolver: CERT_RESOLVER },
      };
    }
    prepublicados.add(host);
  }

  const filas = listDomainRedirects();
  // Los proyectos de las redirecciones bastan: otro proyecto no puede
  // asignarse un nombre que redirige (`domainClaimError`).
  const servidos = hostsDeServicios(filas.map((f) => f.project_id));
  for (const { host, destino, fila } of redireccionesVigentes(filas, (h) => servidos.has(h) || prepublicados.has(h))) {
    const nombre = `skyway-redir-${huella(host)}`;
    const rule = `Host(\`${host}\`)`;
    middlewares[nombre] = {
      redirectRegex: {
        regex: REGEX_REDIRECCION,
        // Desde el puerto 80 se salta directamente a https://nuevo, en un solo salto.
        replacement: `${conTls ? 'https' : 'http'}://${destino}\${1}`,
        permanent: ahora >= fila.permanent_from,
      },
    };
    routers[nombre] = { rule, entryPoints: ['web'], priority: PRIORIDAD, service: 'noop@internal', middlewares: [nombre] };
    if (conTls) {
      routers[`${nombre}-secure`] = {
        rule,
        entryPoints: ['websecure'],
        priority: PRIORIDAD,
        service: 'noop@internal',
        middlewares: [nombre],
        tls: { certResolver: CERT_RESOLVER },
      };
    }
  }

  return { http: { routers, middlewares } };
}

function esObjeto(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Mezcla: los nombres de Mailway que empiecen por «skyway-» se descartan; los
 * de Skyway ganan. Con los nombres se descartan también los routers de Mailway
 * que señalaban a un servicio o middleware descartado (quedarían rotos) y los
 * que reclaman un host que ya publica Skyway: el saneado del puente ya los
 * quita (`listAssignedDomains`), y aquí se asegura aunque la copia de Mailway
 * sea anterior a la redirección. `panel` son los routers de los dominios
 * adicionales del panel (`SKYWAY_DOMAIN_EXTRA`), también propios.
 *
 * `relevos` son las rutas temporales de los relevos en curso
 * (`relevotraefik.ts`): se suman tal cual, con sus servicios. Sus nombres
 * empiezan por «skyway-» y sus hosts son dominios de servicios, que el puente
 * ya no deja reclamar a Mailway; no cuentan como hosts propios porque duran
 * unos segundos, y quitar por ellos un router de Mailway sería quitarlo y
 * volver a ponerlo.
 *
 * `errores` son las rutas de último recurso de las páginas de error
 * (`paginaerrortraefik.ts`), con su servicio y sus middlewares. Tampoco
 * cuentan como hosts propios: nombran los dominios de los servicios, que el
 * puente ya no deja reclamar a Mailway, y con prioridad negativa no le quitan
 * nada a nadie.
 *
 * `rutas` son las que Skyway atiende dentro de cada web: la analítica completa
 * (`medicion/webs.ts`) y las reseñas de Google (`resenasgoogle.ts`). Tampoco cuentan como hosts propios, por lo mismo.
 */
export function mezclarConfiguracion(
  mailway: TraefikDynamicConfig,
  propia: ConfigSkyway,
  panel: TraefikDynamicConfig = {},
  relevos: ConfigRelevos = { http: { routers: {}, services: {} } },
  errores: ConfigErrores = SIN_ERRORES,
  ...rutas: ConfigTraefikMezclada[]
): ConfigTraefikMezclada {
  const deSkyway = (nombre: string) => nombre.startsWith(PREFIJO_SKYWAY);
  const hostsPropios = new Set<string>();
  for (const r of [...Object.values(propia.http.routers), ...Object.values(panel.http?.routers ?? {})]) {
    for (const h of parseHostRule(r.rule) ?? []) hostsPropios.add(h);
  }

  const mwServicios = Object.entries(mailway.http?.services ?? {}).filter(([n]) => !deSkyway(n));
  const mwMiddlewares = Object.entries(mailway.http?.middlewares ?? {}).filter(([n]) => !deSkyway(n));
  const serviciosOk = new Set(mwServicios.map(([n]) => n));
  const middlewaresOk = new Set(mwMiddlewares.map(([n]) => n));
  const mwRouters = Object.entries(mailway.http?.routers ?? {}).filter(
    ([n, r]) =>
      !deSkyway(n) &&
      serviciosOk.has(r.service) &&
      (r.middlewares ?? []).every((m) => middlewaresOk.has(m)) &&
      !(parseHostRule(r.rule) ?? []).some((h) => hostsPropios.has(h)),
  );
  // Solo lo que siguen usando los routers de Mailway que quedan, como en el saneado.
  const serviciosUsados = new Set(mwRouters.map(([, r]) => r.service));
  const middlewaresUsados = new Set(mwRouters.flatMap(([, r]) => r.middlewares ?? []));

  const routers: Record<string, unknown> = {
    ...Object.fromEntries(mwRouters),
    ...(panel.http?.routers ?? {}),
    ...propia.http.routers,
    ...relevos.http.routers,
    ...errores.http.routers,
    ...Object.assign({}, ...rutas.map((r) => r.http?.routers)),
  };
  const services: Record<string, unknown> = {
    ...Object.fromEntries(mwServicios.filter(([n]) => serviciosUsados.has(n))),
    ...(panel.http?.services ?? {}),
    ...relevos.http.services,
    ...errores.http.services,
    ...Object.assign({}, ...rutas.map((r) => r.http?.services)),
  };
  const middlewares: Record<string, unknown> = {
    ...Object.fromEntries(mwMiddlewares.filter(([n]) => middlewaresUsados.has(n))),
    ...(panel.http?.middlewares ?? {}),
    ...propia.http.middlewares,
    ...errores.http.middlewares,
    ...Object.assign({}, ...rutas.map((r) => r.http?.middlewares)),
  };

  // Sin nada que publicar (ni las páginas de error, desactivadas), `{}`:
  // Traefik la acepta.
  const http: NonNullable<ConfigTraefikMezclada['http']> = {};
  if (Object.keys(routers).length > 0) http.routers = routers;
  if (Object.keys(services).length > 0) http.services = services;
  if (Object.keys(middlewares).length > 0 && http.routers) http.middlewares = middlewares;
  return http.routers ? { http } : {};
}

export interface OpcionesTlsLocal {
  /** Dónde está Traefik; por defecto, su contenedor en la red `skyway-edge`. */
  destino?: string;
  puerto?: number;
  plazoMs?: number;
  /** Solo para las pruebas: autoridades de confianza en lugar de las del sistema. */
  ca?: string | Buffer;
}

/** Errores de red: no se ha llegado a hablar TLS con Traefik, así que no se sabe nada del certificado. */
const SIN_CONEXION = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  'EPIPE',
]);
/** Certificado autofirmado: el que sirve Traefik por defecto mientras no tiene uno emitido. */
const AUTOFIRMADO = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN']);

/** Por qué un certificado no vale, o por qué no se ha podido saber. */
export type MotivoTls = 'sin_conexion' | 'sin_certificado' | 'otro_nombre' | 'caducado' | 'otro';

export interface SondeoTls {
  estado: 'ok' | 'invalido' | 'desconocido';
  detalle: string;
  /** null si el certificado es válido. */
  motivo: MotivoTls | null;
  /** Cuándo caduca el certificado servido (ms); solo se conoce si es válido. */
  caduca: number | null;
}

/**
 * TLS local contra Traefik con SNI = host (`tls.connect` a
 * `SKYWAY_TRAEFIK_CONTAINER || 'skyway-traefik'`:443, `rejectUnauthorized:
 * true`). Comprueba el certificado que vería un visitante sin depender del DNS
 * público ni de salir a internet. `desconocido` si no se puede conectar (Skyway
 * fuera de la red de Traefik, en desarrollo): no debe bloquear nada.
 */
export async function sondearTlsLocal(host: string, opts: OpcionesTlsLocal = {}): Promise<SondeoTls> {
  const nombre = host.trim().toLowerCase();
  const destino = opts.destino ?? (process.env.SKYWAY_TRAEFIK_CONTAINER || 'skyway-traefik');
  const puerto = opts.puerto ?? 443;
  const plazoMs = opts.plazoMs ?? 5000;
  return new Promise((resolve) => {
    let resuelto = false;
    const terminar = (estado: SondeoTls['estado'], detalle: string, motivo: MotivoTls | null, caduca: number | null = null) => {
      if (resuelto) return;
      resuelto = true;
      clearTimeout(reloj);
      socket.destroy();
      resolve({ estado, detalle, motivo, caduca });
    };
    const socket = tls.connect({
      host: destino,
      port: puerto,
      servername: nombre,
      rejectUnauthorized: true,
      ...(opts.ca ? { ca: opts.ca } : {}),
    });
    const reloj = setTimeout(
      () => terminar('desconocido', `Traefik no ha respondido a tiempo al comprobar el certificado de ${nombre}.`, 'sin_conexion'),
      plazoMs,
    );
    socket.once('secureConnect', () => {
      // Con rejectUnauthorized un certificado no válido llega como error; esto es una segunda red.
      if (!socket.authorized) {
        terminar('invalido', `El certificado que sirve Traefik para ${nombre} no es válido.`, 'otro');
        return;
      }
      const hasta = Date.parse(socket.getPeerCertificate().valid_to ?? '');
      terminar('ok', `Certificado válido para ${nombre}.`, null, Number.isFinite(hasta) ? hasta : null);
    });
    socket.once('error', (err: NodeJS.ErrnoException) => {
      const code = err.code ?? '';
      if (SIN_CONEXION.has(code)) {
        terminar('desconocido', `No se ha podido conectar con Traefik para comprobar el certificado de ${nombre}.`, 'sin_conexion');
      } else if (AUTOFIRMADO.has(code)) {
        terminar('invalido', `Traefik todavía no tiene el certificado de ${nombre}: sirve el suyo por defecto.`, 'sin_certificado');
      } else if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
        terminar('invalido', `El certificado que sirve Traefik no incluye ${nombre}.`, 'otro_nombre');
      } else if (code === 'CERT_HAS_EXPIRED') {
        terminar('invalido', `El certificado de ${nombre} ha caducado.`, 'caducado');
      } else {
        terminar('invalido', `El certificado de ${nombre} no es válido${code ? ` (${code})` : ''}.`, 'otro');
      }
    });
  });
}

/** Lo mismo que `sondearTlsLocal`, solo con si vale o no: es lo que necesitan los asistentes. */
export async function comprobarTlsLocal(
  host: string,
  opts: OpcionesTlsLocal = {},
): Promise<{ estado: 'ok' | 'invalido' | 'desconocido'; detalle: string }> {
  const { estado, detalle } = await sondearTlsLocal(host, opts);
  return { estado, detalle };
}
