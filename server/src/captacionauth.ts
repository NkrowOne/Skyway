/**
 * Clave de captación (`skc_`): la credencial con la que la herramienta de
 * prospección de Nubimio guarda sus oportunidades y consulta las bajas. Corre
 * en sesiones de agentes, sin navegador, así que no le vale una clave de
 * gestión (`skg_` exige la sesión de una persona) y no debe tener un token
 * `sky_` (el de un administrador gobierna Docker).
 *
 * Modelo de seguridad, el mismo que `gestionauth.ts` en pequeño:
 * - Lista cerrada. Solo abre `RUTAS_CAPTACION`, comparadas con el patrón de la
 *   ruta que resolvió Fastify y el método. Lo que no está se deniega, también
 *   las rutas que se añadan después.
 * - No es una persona: `currentUser` no la toma por nadie y nunca cae a la
 *   cookie, así que `requireSession` y `requireAdmin` la rechazan siempre.
 * - Solo se guarda el hash SHA-256; se busca en cada petición, sin caché:
 *   revocarla corta al instante. Caduca siempre (`expires_at`).
 * - Crearla y revocarla exige la sesión del navegador de un administrador.
 * - Leer los buzones de captación y soporte es un permiso aparte que se da al
 *   crear la clave; las anteriores no lo tienen.
 * - Una baja no se borra ni se exporta con ella: solo se registra y se
 *   pregunta si existe. Cada uso que cambia algo queda en la auditoría.
 *
 * Este módulo no importa `auth.ts` (que lo usa en `currentUser`).
 */
import crypto from 'crypto';
import { FastifyReply, FastifyRequest } from 'fastify';
import { CaptacionKeyRow, getActiveCaptacionKeyByHash, touchCaptacionKey } from './db';
import { randomToken } from './util';

export const CAPTACION_KEY_PREFIX = 'skc_';
const CAPTACION_KEY_RE = /^skc_[0-9a-f]{48}$/;
const TOUCH_INTERVAL_MS = 60_000;

/** Caducidad por defecto y máxima de una clave nueva, en días. */
export const CAPTACION_DIAS_DEFECTO = 90;
export const CAPTACION_DIAS_MAX = 365;

/**
 * Lo único que abre una clave de captación. Antes de añadir una línea, lee su
 * manejador: no puede leer cuentas, facturas ni nada fuera de la captación, ni
 * borrar o listar bajas. `test/captacion.test.ts` comprueba que todas existen
 * y que una muestra de las prohibidas sigue cerrada.
 */
export const RUTAS_CAPTACION: ReadonlySet<string> = new Set([
  'GET /api/captacion/oportunidades',
  'GET /api/captacion/oportunidades/:slug',
  'PUT /api/captacion/oportunidades/:slug',
  'POST /api/captacion/bajas',
  'POST /api/captacion/bajas/consulta',
  // Lo que contestan negocios y clientes: además de estar aquí, exigen el
  // permiso `lee_respuestas` de la clave (`routes/captacion.ts`).
  'GET /api/captacion/respuestas',
  'POST /api/captacion/respuestas/:id/atendida',
  'POST /api/captacion/oportunidades/:slug/respondio',
  // Los correos de propuesta devueltos: solo qué negocio y cuándo, sin ese permiso.
  'GET /api/captacion/rebotes',
  // Si un dominio se puede registrar ahora, para proponérselo a un negocio sin web. No compra ni dice el precio.
  'POST /api/captacion/dominios',
  // Si una dirección está en la Lista Robinson. Solo sí o no y la fecha: la prueba de la consulta se queda en Skyway.
  'POST /api/captacion/lista-robinson',
  // El freno del envío: preguntar, pedir permiso para un negocio y detener. Reanudar es de una persona.
  'GET /api/captacion/envio',
  'POST /api/captacion/envio/permiso',
  'POST /api/captacion/envio/detener',
]);

export interface RechazoCaptacion {
  status: 401 | 403 | 429;
  code: 'captacion_key_invalid' | 'captacion_route_forbidden' | 'rate_limited';
  error: string;
  retryAfter?: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** La clave de captación comprobada; null si se rechazó. */
    captacion?: CaptacionKeyRow | null;
    captacionRechazo?: RechazoCaptacion;
  }
}

export function generateCaptacionKey(): string {
  return `${CAPTACION_KEY_PREFIX}${randomToken(24)}`;
}

export function hashCaptacion(secreto: string): string {
  return crypto.createHash('sha256').update(secreto).digest('hex');
}

/** El valor de `Authorization: Bearer skc_…`; null si la petición no trae una clave de captación. */
export function claveCaptacionDe(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const raw = header.slice(7).trim();
  return raw.startsWith(CAPTACION_KEY_PREFIX) ? raw : null;
}

// 600 por minuto: una importación del fichero son unas decenas de peticiones;
// esto solo acota un bucle de la herramienta o a quien tenga la clave.
const LIMITE_POR_MINUTO = 600;
const VENTANA_MS = 60_000;
const ventanas = new Map<string, { desde: number; n: number }>();

function agotado(keyId: string, ahora: number): number | null {
  let v = ventanas.get(keyId);
  if (!v || ahora - v.desde >= VENTANA_MS) {
    v = { desde: ahora, n: 0 };
    ventanas.set(keyId, v);
  }
  if (v.n >= LIMITE_POR_MINUTO) return Math.max(1, Math.ceil((v.desde + VENTANA_MS - ahora) / 1000));
  v.n += 1;
  return null;
}

/** Vacía los contadores del límite (solo para las pruebas). */
export function reiniciarLimiteCaptacion(): void {
  ventanas.clear();
}

const NO_VALIDA: RechazoCaptacion = { status: 401, code: 'captacion_key_invalid', error: 'La clave de captación no es válida o ha caducado.' };
const RUTA_CERRADA: RechazoCaptacion = { status: 403, code: 'captacion_route_forbidden', error: 'La clave de captación no abre esta ruta.' };

function comprobar(req: FastifyRequest): CaptacionKeyRow | RechazoCaptacion {
  const raw = claveCaptacionDe(req);
  if (!raw || !CAPTACION_KEY_RE.test(raw)) return NO_VALIDA;
  const key = getActiveCaptacionKeyByHash(hashCaptacion(raw));
  if (!key) return NO_VALIDA;
  const ahora = Date.now();
  if (!key.last_used_at || ahora - key.last_used_at > TOUCH_INTERVAL_MS) touchCaptacionKey(key.id);
  const espera = agotado(key.id, ahora);
  if (espera !== null) return { status: 429, code: 'rate_limited', error: 'Demasiadas peticiones. Espera unos instantes.', retryAfter: espera };
  // El patrón de la ruta, no la URL que envía el cliente.
  const ruta = `${req.method} ${req.routeOptions?.url ?? ''}`;
  if (!RUTAS_CAPTACION.has(ruta)) return RUTA_CERRADA;
  return key;
}

/** Comprueba la clave una vez por petición; null si no pasa, con el motivo en `req.captacionRechazo`. */
export function resolverCaptacion(req: FastifyRequest): CaptacionKeyRow | null {
  if (req.captacion !== undefined) return req.captacion;
  const r = comprobar(req);
  if ('status' in r) {
    req.captacion = null;
    req.captacionRechazo = r;
    return null;
  }
  req.captacion = r;
  return r;
}

/** Responde el rechazo de la clave, si lo hubo. Devuelve true si ha respondido. */
export function responderRechazoCaptacion(req: FastifyRequest, reply: FastifyReply): boolean {
  const r = req.captacionRechazo;
  if (!r) return false;
  if (r.retryAfter) reply.header('Retry-After', String(r.retryAfter));
  reply.code(r.status).send({ error: r.error, code: r.code });
  return true;
}

/** Quién figura en la auditoría por una petición con la clave. */
export function actorCaptacion(key: CaptacionKeyRow): string {
  return `captación:${key.name}`;
}
