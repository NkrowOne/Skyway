/**
 * Cómo llega Traefik a las páginas de error de las webs alojadas
 * (`paginaerror.ts`, que sirve `routes/paginaerror.ts`).
 *
 * Sin esto, quien visita una web que no carga ve el texto suelto de Traefik:
 * «404 page not found» si nadie sirve el dominio y «Bad Gateway» si el
 * contenedor no responde. Hay dos casos, y cada uno se resuelve donde Skyway
 * puede hacerlo sin poner en riesgo la web:
 *
 * 1. **El contenedor no responde** (502 y 504). Cada servicio con dominio
 *    lleva en sus etiquetas un middleware `errors` y el servicio al que pide
 *    la página, que es Skyway por su dirección interna. Van en el propio
 *    contenedor a propósito: un middleware que señalara a algo de otro
 *    contenedor o de otro proveedor dejaría el router sin crear, y la web
 *    caída, cada vez que ese algo faltara (Skyway reiniciándose, por ejemplo).
 *    Así, si Skyway no contesta, lo único que se pierde es la página bonita.
 *    Solo 502 y 504, que son los que pone Traefik: un 500 o un 503 con su
 *    propio contenido es de la aplicación, y no se toca.
 *
 * 2. **Nadie sirve el dominio**. Dos rutas de último recurso en el proveedor
 *    HTTP (`GET /api/traefik/mailway`), con prioridad negativa: por debajo de
 *    las etiquetas (la longitud de su regla), de las redirecciones y de la
 *    prepublicación (1), así que solo atienden lo que no atiende nadie.
 *      - Los nombres que son de un servicio de Skyway (parado, sin desplegar o
 *        entre dos versiones) responden 503 «Servicio no disponible». También
 *        los del propio panel y los de Mailway: mientras se actualizan, Traefik
 *        se queda sin su ruta unos segundos, y un 404 le diría a quien los
 *        llama (la web de Nubimio, la captación) que lo que pide no existe.
 *      - Cualquier otro nombre, y la IP del servidor, 404 «Web no encontrada».
 *    Su servicio es `noop@internal`, que responde 418 sin mirar la petición; el
 *    middleware `errors` lo cambia por la página y por el código que toca.
 *
 * En los dos casos la página la pide Traefik, no el visitante: una petición
 * GET nueva, a una ruta fija, con la cabecera `Accept` de la original y nada
 * más. A Skyway no le llega ni el método, ni el cuerpo, ni las cookies, ni la
 * autorización de una petición hecha a la web de un cliente.
 *
 * Las rutas de último recurso no llevan `certResolver`: Traefik no pide
 * certificados por ellas, y un dominio ajeno que apunte al servidor no puede
 * hacer que se pidan. En el 443 sale el certificado que Traefik ya tenga para
 * ese nombre o, si no tiene, el suyo por defecto.
 */
import crypto from 'crypto';
import { config } from './config';
import { traefikAlMenos, VersionDeTraefik } from './tls';

/** La ruta pública que sirve las páginas (`routes/paginaerror.ts`). */
export const RUTA_ERROR = '/api/public/error';
export const RUTA_SIN_WEB = `${RUTA_ERROR}/sin-web`;
export const RUTA_PARADA = `${RUTA_ERROR}/parada`;

/** Los códigos que pone Traefik cuando el contenedor no responde. */
const CODIGOS_DE_TRAEFIK = ['502', '504'];
/** Lo único de la petición original que acompaña a la que pide la página: decide si va en HTML, JSON o texto. */
const CABECERAS = ['Accept'];
/** Todo lo de aquí empieza por «skyway-», que Mailway no puede usar (`mezclarConfiguracion`). */
const SERVICIO = 'skyway-error';
const MW_SIN_WEB = 'skyway-error-sin-web';
const MW_PARADA = 'skyway-error-parada';
/** Por debajo de cualquier otra ruta: las de etiquetas, las redirecciones y la prepublicación (1). */
export const PRIORIDAD_PARADA = -1;
export const PRIORIDAD_SIN_WEB = -2;
/** Lo que responde `noop@internal`. */
const CODIGO_NOOP = '418';
/** Hosts por router: una regla de Traefik con miles de nombres es difícil de leer en su panel y en sus registros. */
const HOSTS_POR_ROUTER = 40;
/** Nombre de host completo en minúsculas, como en las redirecciones: nada que pueda alterar la regla. */
const HOST_RE = /^(?=.{4,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** `http://nombre[:puerto]`, sin ruta: va en una etiqueta de Traefik. */
const URL_RE = /^http:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/;

/**
 * La versión de Traefik que hace falta: la primera con todo lo que se usa
 * aquí (`errorRequestHeaders` es de la 3.7.0; `statusRewrites` y la dirección
 * de un servidor en una etiqueta, de la 3.4.0). No es un detalle: una opción
 * que Traefik no conoce le hace descartar todas las etiquetas del contenedor
 * que la lleva (la web deja de servirse) o toda la configuración del proveedor
 * HTTP (redirecciones, relevos y rutas de Mailway incluidos).
 */
export const TRAEFIK_MINIMO: VersionDeTraefik = [3, 7, 0];

/**
 * ¿Se publican las páginas de error? Solo con un Traefik que las admite, y
 * sabiéndolo: si no se ha podido leer su versión (sin Docker, otro nombre de
 * contenedor, una imagen sin versión), no, y Traefik responde con su texto,
 * como antes. `SKYWAY_ERROR_PAGES=off` (o `false`, `0`) las desactiva.
 */
export function paginasDeErrorActivas(): boolean {
  const valor = process.env.SKYWAY_ERROR_PAGES?.trim().toLowerCase();
  if (valor === 'off' || valor === 'false' || valor === '0') return false;
  return traefikAlMenos(TRAEFIK_MINIMO);
}

/**
 * Dónde encuentra Traefik a Skyway: el nombre del contenedor en la red
 * `skyway-edge`, el mismo por el que lee su configuración dinámica
 * (docker-compose.yml). `SKYWAY_ERROR_PAGES_URL` lo cambia en una instalación
 * que llame de otra forma al panel; un valor que no sea `http://nombre[:puerto]`
 * no se usa.
 */
export function urlDeErrores(): string {
  const propia = process.env.SKYWAY_ERROR_PAGES_URL?.trim().toLowerCase().replace(/\/+$/, '');
  return propia && URL_RE.test(propia) ? propia : `http://skyway:${config.port}`;
}

// ---------- etiquetas de un servicio ----------

export interface ErroresDeServicio {
  /** Nombre del middleware: va el primero en el router que sirve. */
  middleware: string;
  etiquetas: Record<string, string>;
}

/**
 * El middleware de errores de un servicio y el servicio de Traefik al que pide
 * la página; null con las páginas desactivadas.
 *
 * El nombre del middleware lleva una huella de lo que define. Durante un
 * relevo conviven la copia anterior y la nueva, y Traefik borra lo que dos
 * contenedores definen distinto con el mismo nombre: si un día cambian los
 * códigos o la ruta, el nombre cambia solo y las dos versiones conviven. Por
 * lo mismo entra en la huella del router (`traefikRouter`), que lo nombra. El
 * servicio conserva su nombre: Traefik fusiona los servidores de las dos
 * copias, también si la dirección de Skyway ha cambiado entre una y otra.
 */
export function erroresDeServicio(base: string): ErroresDeServicio | null {
  if (!paginasDeErrorActivas()) return null;
  const servicio = `${base}-errores`;
  const definicion: Record<string, string> = {
    status: CODIGOS_DE_TRAEFIK.join(','),
    service: servicio,
    query: `${RUTA_ERROR}/{status}`,
    errorrequestheaders: CABECERAS.join(','),
  };
  const huella = crypto.createHash('sha256').update(JSON.stringify(definicion)).digest('hex').slice(0, 6);
  const middleware = `${servicio}-${huella}`;
  const etiquetas: Record<string, string> = {
    [`traefik.http.services.${servicio}.loadbalancer.server.url`]: urlDeErrores(),
  };
  for (const [clave, valor] of Object.entries(definicion)) {
    etiquetas[`traefik.http.middlewares.${middleware}.errors.${clave}`] = valor;
  }
  return { middleware, etiquetas };
}

// ---------- rutas de último recurso ----------

interface MiddlewareDeErrores {
  errors: {
    status: string[];
    statusRewrites: Record<string, number>;
    service: string;
    query: string;
    errorRequestHeaders: string[];
  };
}

export interface RouterDeErrores {
  rule: string;
  entryPoints: string[];
  service: string;
  priority: number;
  middlewares: string[];
  /** Vacío: TLS sin `certResolver` (ver arriba). */
  tls?: Record<string, never>;
}

export interface ConfigErrores {
  http: {
    routers: Record<string, RouterDeErrores>;
    services: Record<string, { loadBalancer: { servers: { url: string }[] } }>;
    middlewares: Record<string, MiddlewareDeErrores>;
  };
}

export const SIN_ERRORES: ConfigErrores = { http: { routers: {}, services: {}, middlewares: {} } };

function middlewareDe(codigo: number, ruta: string): MiddlewareDeErrores {
  return {
    errors: {
      status: [CODIGO_NOOP],
      statusRewrites: { [CODIGO_NOOP]: codigo },
      service: SERVICIO,
      query: ruta,
      errorRequestHeaders: CABECERAS,
    },
  };
}

export interface DatosDeErrores {
  /** Los nombres que alguien sirve aquí: los de los servicios, los del panel y los de Mailway (`hostsConWeb`). */
  hosts: readonly string[];
  /** Con TLS, las rutas se publican también en `websecure`. */
  tls: boolean;
}

/**
 * Las rutas de último recurso, para el proveedor HTTP. Pura: los nombres de
 * los servicios y si hay TLS los pasa quien la llama.
 *
 * Los nombres se comprueban de nuevo porque van dentro de una regla de
 * Traefik, que obedece lo que reciba, y se ordenan: Traefik compara el cuerpo
 * de la respuesta para saber si la configuración ha cambiado.
 */
export function configuracionDeErrores(datos: DatosDeErrores): ConfigErrores {
  if (!paginasDeErrorActivas()) return SIN_ERRORES;
  const routers: ConfigErrores['http']['routers'] = {};
  const middlewares: ConfigErrores['http']['middlewares'] = {
    [MW_SIN_WEB]: middlewareDe(404, RUTA_SIN_WEB),
  };
  const publicar = (nombre: string, rule: string, priority: number, middleware: string) => {
    routers[nombre] = { rule, entryPoints: ['web'], service: 'noop@internal', priority, middlewares: [middleware] };
    if (datos.tls) {
      routers[`${nombre}-secure`] = {
        rule,
        entryPoints: ['websecure'],
        service: 'noop@internal',
        priority,
        middlewares: [middleware],
        tls: {},
      };
    }
  };
  publicar(MW_SIN_WEB, 'PathPrefix(`/`)', PRIORIDAD_SIN_WEB, MW_SIN_WEB);

  const hosts = [...new Set(datos.hosts.map((h) => h.trim().toLowerCase()).filter((h) => HOST_RE.test(h)))].sort();
  if (hosts.length > 0) middlewares[MW_PARADA] = middlewareDe(503, RUTA_PARADA);
  for (let i = 0; i < hosts.length; i += HOSTS_POR_ROUTER) {
    const rule = hosts
      .slice(i, i + HOSTS_POR_ROUTER)
      .map((h) => `Host(\`${h}\`)`)
      .join(' || ');
    publicar(`${MW_PARADA}-${i / HOSTS_POR_ROUTER + 1}`, rule, PRIORIDAD_PARADA, MW_PARADA);
  }

  return {
    http: {
      routers,
      services: { [SERVICIO]: { loadBalancer: { servers: [{ url: urlDeErrores() }] } } },
      middlewares,
    },
  };
}
