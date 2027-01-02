/**
 * Clave del WhatsApp (`skw_`): la credencial con la que el bot de WhatsApp de
 * Nubimio (servicio aparte, desplegado en Skyway) guarda las conversaciones,
 * verifica números, lee la ficha común de una cuenta verificada, propone y
 * confirma acciones y vacía la cola de salida. Skyway la emite y la escribe en
 * el servicio del bot (`SKYWAY_WHATSAPP_KEY`); solo guarda su hash.
 *
 * Además de lo de abajo: ningún cuerpo de sus rutas lleva un id de cuenta (la
 * cuenta sale del número verificado), y la clave no puede marcar un número como
 * verificado sin la prueba ni tocar datos fiscales. La clave sola tampoco actúa
 * en nombre de un número: toda ruta que lo hace exige la prueba firmada de Meta
 * del mensaje (`whatsappprueba.ts`).
 *
 * Modelo de seguridad, el mismo que `gestionauth.ts` en pequeño:
 * - Lista cerrada. Solo abre `RUTAS_WHATSAPP`, comparadas con el patrón de la
 *   ruta que resolvió Fastify y el método. Lo que no está se deniega, también
 *   las rutas que se añadan después.
 * - No es una persona: `currentUser` no la toma por nadie y nunca cae a la
 *   cookie, así que `requireSession` y `requireAdmin` la rechazan siempre.
 * - Solo se guarda el hash SHA-256; se busca en cada petición, sin caché:
 *   revocarla corta al instante. Caduca siempre (`expires_at`).
 * - Crearla y revocarla exige la sesión del navegador de un administrador.
 * - Cada uso que cambia algo queda en la auditoría.
 *
 * Este módulo no importa `auth.ts` (que lo usa en `currentUser`).
 */
import crypto from 'crypto';
import { FastifyReply, FastifyRequest } from 'fastify';
import { WhatsappKeyRow, negocioGet, negocioRun } from './db';
import { randomToken } from './util';

export const WHATSAPP_KEY_PREFIX = 'skw_';
const WHATSAPP_KEY_RE = /^skw_[0-9a-f]{48}$/;
const TOUCH_INTERVAL_MS = 60_000;

/** Caducidad de una clave nueva, en días: un año (el bot la recibe al desplegar; se renueva desde Ajustes). */
export const WHATSAPP_DIAS = 365;

/**
 * Lo único que abre una clave del WhatsApp. Antes de añadir una línea, lee su
 * manejador: ninguna toma un id de cuenta del cuerpo, ninguna toca datos
 * fiscales, borra o da de baja nada, ninguna verifica un número sin la
 * prueba, y toda la que actúa en nombre de un número exige la prueba firmada
 * de Meta (salvo `config`, `salida-registro` y la cola de salida, que son del
 * propio bot). `test/whatsapp.test.ts` comprueba que todas existen y que una
 * muestra de las prohibidas sigue cerrada.
 */
export const RUTAS_WHATSAPP: ReadonlySet<string> = new Set([
  'GET /api/whatsapp/bot/config',
  'POST /api/whatsapp/bot/entrada',
  'POST /api/whatsapp/bot/salida-registro',
  'POST /api/whatsapp/bot/verificar',
  'POST /api/whatsapp/bot/confirmar-codigo',
  'POST /api/whatsapp/bot/ficha',
  'POST /api/whatsapp/bot/historial',
  'POST /api/whatsapp/bot/servicios',
  'POST /api/whatsapp/bot/visitas',
  'POST /api/whatsapp/bot/estado-web',
  'POST /api/whatsapp/bot/documento',
  'POST /api/whatsapp/bot/ia',
  'POST /api/whatsapp/bot/acciones',
  'POST /api/whatsapp/bot/acciones/:id/confirmar',
  'POST /api/whatsapp/bot/derivar',
  'POST /api/whatsapp/bot/volver',
  'POST /api/whatsapp/bot/avisos',
  'GET /api/whatsapp/bot/salida',
  'POST /api/whatsapp/bot/salida/:id',
  'POST /api/whatsapp/bot/admin/pin',
  'POST /api/whatsapp/bot/admin/consulta',
  'POST /api/whatsapp/bot/admin/responder',
  'POST /api/whatsapp/bot/admin/cerrar',
]);

export interface RechazoWhatsapp {
  status: 401 | 403 | 429;
  code: 'whatsapp_key_invalid' | 'whatsapp_route_forbidden' | 'rate_limited';
  error: string;
  retryAfter?: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** La clave del WhatsApp comprobada; null si se rechazó. */
    whatsapp?: WhatsappKeyRow | null;
    whatsappRechazo?: RechazoWhatsapp;
  }
}

export function generateWhatsappKey(): string {
  return `${WHATSAPP_KEY_PREFIX}${randomToken(24)}`;
}

export function hashWhatsapp(secreto: string): string {
  return crypto.createHash('sha256').update(secreto).digest('hex');
}

/** El valor de `Authorization: Bearer skw_…`; null si la petición no trae una clave del WhatsApp. */
export function claveWhatsappDe(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const raw = header.slice(7).trim();
  return raw.startsWith(WHATSAPP_KEY_PREFIX) ? raw : null;
}

// 600 por minuto: cada mensaje son unas pocas peticiones y la cola se vacía
// cada 20 s; esto solo acota un bucle del bot o a quien tenga la clave.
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
export function reiniciarLimiteWhatsapp(): void {
  ventanas.clear();
}

const NO_VALIDA: RechazoWhatsapp = { status: 401, code: 'whatsapp_key_invalid', error: 'La clave del WhatsApp no es válida o ha caducado.' };
const RUTA_CERRADA: RechazoWhatsapp = { status: 403, code: 'whatsapp_route_forbidden', error: 'La clave del WhatsApp no abre esta ruta.' };

function comprobar(req: FastifyRequest): WhatsappKeyRow | RechazoWhatsapp {
  const raw = claveWhatsappDe(req);
  if (!raw || !WHATSAPP_KEY_RE.test(raw)) return NO_VALIDA;
  const ahora = Date.now();
  const key = negocioGet<WhatsappKeyRow>(
    'SELECT * FROM whatsapp_keys WHERE key_hash = ? AND revoked_at IS NULL AND expires_at > ?',
    hashWhatsapp(raw),
    ahora,
  );
  if (!key) return NO_VALIDA;
  if (!key.last_used_at || ahora - key.last_used_at > TOUCH_INTERVAL_MS) negocioRun('UPDATE whatsapp_keys SET last_used_at = ? WHERE id = ?', ahora, key.id);
  const espera = agotado(key.id, ahora);
  if (espera !== null) return { status: 429, code: 'rate_limited', error: 'Demasiadas peticiones. Espera unos instantes.', retryAfter: espera };
  // El patrón de la ruta, no la URL que envía el cliente.
  const ruta = `${req.method} ${req.routeOptions?.url ?? ''}`;
  if (!RUTAS_WHATSAPP.has(ruta)) return RUTA_CERRADA;
  return key;
}

/** Comprueba la clave una vez por petición; null si no pasa, con el motivo en `req.whatsappRechazo`. */
export function resolverWhatsapp(req: FastifyRequest): WhatsappKeyRow | null {
  if (req.whatsapp !== undefined) return req.whatsapp;
  const r = comprobar(req);
  if ('status' in r) {
    req.whatsapp = null;
    req.whatsappRechazo = r;
    return null;
  }
  req.whatsapp = r;
  return r;
}

/** Responde el rechazo de la clave, si lo hubo. Devuelve true si ha respondido. */
export function responderRechazoWhatsapp(req: FastifyRequest, reply: FastifyReply): boolean {
  const r = req.whatsappRechazo;
  if (!r) return false;
  if (r.retryAfter) reply.header('Retry-After', String(r.retryAfter));
  reply.code(r.status).send({ error: r.error, code: r.code });
  return true;
}

/** Quién figura en la auditoría por una petición con la clave. */
export function actorWhatsapp(key: WhatsappKeyRow): string {
  return `whatsapp:${key.name}`;
}
