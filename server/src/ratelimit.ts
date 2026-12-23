import { FastifyReply, FastifyRequest } from 'fastify';
import { currentUser } from './auth';
import { claveIp } from './claveip';

/**
 * Limitador de peticiones en memoria, por clave, con ventana deslizante.
 *
 * El login ya tenía su tope por IP; el resto de rutas caras (buscar en los
 * logs de todos los contenedores, ejecutar comandos, consultar DNS) no tenían
 * ninguno, y una cuenta legítima con un bucle en un script bastaba para
 * saturar el socket de Docker o el resolutor. Es deliberadamente simple: un
 * único proceso Node, sin dependencia externa, y un Map que se poda solo.
 */

export interface RateLimitOptions {
  /** Peticiones admitidas por clave dentro de la ventana. */
  max: number;
  windowMs: number;
  /**
   * Por quién se cuenta. Por defecto el usuario autenticado y, sin él, la IP:
   * un token de API y la sesión del navegador de la misma persona comparten
   * cupo, que es lo que se quiere acotar.
   */
  key?: (req: FastifyRequest) => string;
  /** Código estable que acompaña al 429 (`{ error, code }`); sin él, solo `{ error }` como antes. */
  code?: string;
  /** Texto del 429 cuando la ventana es larga y «espera unos instantes» no es verdad. */
  message?: string;
}

/** Tope de claves seguidas por limitador: pasado, se expulsan las más antiguas. */
const MAX_KEYS = 5000;

const MENSAJE = 'Demasiadas peticiones. Espera unos instantes';

function claveDefecto(req: FastifyRequest): string {
  const user = currentUser(req);
  return user ? `u:${user.id}` : `ip:${claveIp(req.ip)}`;
}

/**
 * Devuelve un preHandler de Fastify que responde 429 (con `Retry-After`) cuando
 * la clave ya ha agotado `max` peticiones en los últimos `windowMs`.
 * Cada llamada crea un limitador independiente: úsalo una vez por ruta.
 */
export function rateLimit(opts: RateLimitOptions) {
  const key = opts.key ?? claveDefecto;
  /** Instantes (ms) de las peticiones admitidas por clave, en orden. */
  const hits = new Map<string, number[]>();
  let ultimaPoda = Date.now();

  // Sin temporizador: se poda al paso de las peticiones, una vez por ventana,
  // así el limitador no mantiene vivo el proceso ni hay que pararlo al apagar.
  function podar(ahora: number): void {
    if (ahora - ultimaPoda < opts.windowMs) return;
    ultimaPoda = ahora;
    const desde = ahora - opts.windowMs;
    for (const [k, marcas] of hits) {
      if (marcas.length === 0 || marcas[marcas.length - 1] <= desde) hits.delete(k);
    }
  }

  return async function limitar(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const ahora = Date.now();
    podar(ahora);
    const k = key(req);
    const desde = ahora - opts.windowMs;

    let marcas = hits.get(k);
    if (!marcas) {
      marcas = [];
      hits.set(k, marcas);
      // Se expulsan las claves MÁS ANTIGUAS, nunca todas: un clear() dejaría
      // que una inundación desde muchas claves reiniciara el cupo del resto.
      while (hits.size > MAX_KEYS) {
        const masAntigua = hits.keys().next().value;
        if (masAntigua === undefined) break;
        hits.delete(masAntigua);
      }
    }
    // Fuera de la ventana: se descartan por delante (están en orden).
    let viejas = 0;
    while (viejas < marcas.length && marcas[viejas] <= desde) viejas++;
    if (viejas > 0) marcas.splice(0, viejas);

    if (marcas.length >= opts.max) {
      const reintentoMs = marcas[0] + opts.windowMs - ahora;
      reply.header('Retry-After', String(Math.max(1, Math.ceil(reintentoMs / 1000))));
      const error = opts.message ?? (opts.code ? `${MENSAJE}.` : MENSAJE);
      reply.code(429).send(opts.code ? { error, code: opts.code } : { error });
      return;
    }
    marcas.push(ahora);
  };
}

type Limitador = ReturnType<typeof rateLimit>;

/**
 * Pasa los limitadores dentro de un manejador, cuando la clave depende de algo
 * que hay que comprobar antes (que la persona sea de la cuenta, que quien
 * llama no sea administrador). Devuelve false si ya se ha respondido 429.
 */
export async function dentroDelLimite(req: FastifyRequest, reply: FastifyReply, ...limitadores: Limitador[]): Promise<boolean> {
  for (const limitar of limitadores) {
    await limitar(req, reply);
    if (reply.sent) return false;
  }
  return true;
}

// ---------- límites por cuenta ----------
//
// Las altas de equipo y las ampliaciones envían correos de marca a direcciones
// que elige el cliente (la invitación, el presupuesto al correo de facturación).
// El límite de la clave del Área de clientes es común a todos los clientes, así
// que no impide que una cuenta lo use para mandar correos en bucle: estos van
// por cuenta, y la cuenta sale de la ruta ya comprobada.

function cuentaDeRuta(req: FastifyRequest): string {
  const p = (req.params ?? {}) as { ws?: string; id?: string };
  return req.portalWorkspace?.id ?? p.ws ?? p.id ?? '';
}

const HORA_MS = 60 * 60_000;
const MENSAJE_EQUIPO = 'Se han añadido demasiadas personas a la cuenta en poco tiempo. Espera unos minutos antes de volver a intentarlo.';

/** Altas de personas en el equipo de una cuenta (Área de clientes y panel): 10 por hora. */
export const limiteAltasEquipoHora = rateLimit({
  max: 10,
  windowMs: HORA_MS,
  key: (req) => `equipo-h:${cuentaDeRuta(req)}`,
  code: 'rate_limited',
  message: MENSAJE_EQUIPO,
});

/** Altas de personas en el equipo de una cuenta: 30 por día. */
export const limiteAltasEquipoDia = rateLimit({
  max: 30,
  windowMs: 24 * HORA_MS,
  key: (req) => `equipo-d:${cuentaDeRuta(req)}`,
  code: 'rate_limited',
  message: MENSAJE_EQUIPO,
});

/** Peticiones de ampliación desde el Área de clientes: 10 por hora y cuenta. */
export const limiteAmpliaciones = rateLimit({
  max: 10,
  windowMs: HORA_MS,
  key: (req) => `ampliaciones:${cuentaDeRuta(req)}`,
  code: 'rate_limited',
  message: 'Se han solicitado demasiadas ampliaciones en poco tiempo. Espera unos minutos antes de volver a intentarlo.',
});
