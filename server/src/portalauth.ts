/**
 * Autenticación de la API del portal (`/api/portal/*`), la que usa la web
 * pública (el Área de clientes) para hablar con Skyway servidor a servidor.
 *
 * Modelo de seguridad:
 * - Una clave `skp_<48 hex>` SOLO abre `/api/portal/*`. `currentUser` no la
 *   reconoce (exige `sky_`), así que no abre ninguna otra ruta; y aquí solo se
 *   acepta `skp_`, así que ni un token `sky_` ni la cookie de sesión del panel
 *   abren el portal.
 * - La clave se busca por su hash en CADA petición, sin caché: revocarla corta
 *   el acceso al instante.
 * - La clave identifica a la web, no a una persona. Lo que hace la persona se
 *   decide con `X-Portal-User`, que se comprueba en cada petición contra la
 *   base de datos (existe, no es administrador y es propietario de la cuenta).
 *   La web solo lo envía tras verificar su propia sesión firmada.
 * - `X-Portal-Epoch` es el `session_epoch` con el que esa persona accedió (lo da
 *   `access/verify` y la web lo guarda en su sesión). Al cambiar o recuperar la
 *   contraseña deja de coincidir y la sesión del Área de clientes se cierra.
 * - `X-Portal-Client-Ip` y `X-Portal-Client-Ua` son evidencia (auditoría y
 *   aceptación de presupuestos): se sanean y nunca deciden un acceso. La IP
 *   cuenta además para el tope de peticiones de enlaces de acceso.
 */
import { FastifyReply, FastifyRequest } from 'fastify';
import { audit } from './audit';
import { hashApiToken } from './auth';
import { claveIp } from './claveip';
import { PortalKeyRow, getActivePortalKeyByHash, getUser, getWorkspace, touchPortalKey } from './db';
import { Evidencia, evidenciaDeLaWeb } from './evidencia';
import { dentroDelLimite, rateLimit } from './ratelimit';
import { UserRow, WorkspaceRow } from './types';
import { randomToken } from './util';

declare module 'fastify' {
  interface FastifyRequest {
    /** Clave `skp_` con la que llegó la petición del portal. */
    portalKey?: PortalKeyRow;
    /** Usuario propietario comprobado (rutas `/api/portal/accounts/:ws/*`). */
    portalUser?: UserRow;
    /** Cuenta del usuario comprobado. */
    portalWorkspace?: WorkspaceRow;
  }
}

export const PORTAL_KEY_PREFIX = 'skp_';
const PORTAL_KEY_RE = /^skp_[0-9a-f]{48}$/;
/** Como los tokens de API: `last_used_at` se refresca como mucho una vez por minuto. */
const TOUCH_INTERVAL_MS = 60_000;

/** Genera el secreto de una clave nueva (24 bytes aleatorios en hexadecimal). */
export function generatePortalKey(): string {
  return `${PORTAL_KEY_PREFIX}${randomToken(24)}`;
}

/** Error del portal: siempre `{ error, code }`. */
export function portalError(reply: FastifyReply, status: number, code: string, error: string, extra: Record<string, unknown> = {}): FastifyReply {
  return reply.code(status).send({ error, code, ...extra });
}

/**
 * Límites de la API del portal, por minuto. Toda la web usa una sola clave, así
 * que un tope bajo por clave lo comparten todos los clientes: con 600, una sola
 * persona que abriera unas 85 páginas seguidas (cada una hace hasta siete
 * peticiones) dejaba el Área de clientes sin respuesta para los demás. Por eso
 * el tope que se nota va por persona, con la IP que envía la web, y el de la
 * clave queda muy por encima: solo acota un bucle de la propia web. Se mira
 * antes el de la persona, para que lo que se le rechaza no gaste el de todos.
 */
export const PETICIONES_POR_PERSONA = 600;
export const PETICIONES_POR_CLAVE = 6000;

const limitePorPersona = rateLimit({
  max: PETICIONES_POR_PERSONA,
  windowMs: 60_000,
  key: (req) => `pp:${req.portalKey?.id ?? ''}:${claveIp(portalClient(req).ip)}`,
  code: 'rate_limited',
});

const limitePorClave = rateLimit({
  max: PETICIONES_POR_CLAVE,
  windowMs: 60_000,
  key: (req) => `pk:${req.portalKey?.id ?? claveIp(req.ip)}`,
  code: 'rate_limited',
});

/** Gancho `onRequest` de las rutas del portal. */
export async function portalAuth(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  // Todo lo del portal lleva datos de una persona: nunca a una caché.
  reply.header('Cache-Control', 'no-store');
  const header = req.headers.authorization;
  const raw = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!PORTAL_KEY_RE.test(raw)) {
    portalError(reply, 401, 'portal_key_invalid', 'La clave del Área de clientes no es válida.');
    return;
  }
  const key = getActivePortalKeyByHash(hashApiToken(raw));
  if (!key) {
    portalError(reply, 401, 'portal_key_invalid', 'La clave del Área de clientes no es válida.');
    return;
  }
  req.portalKey = key;
  if (!key.last_used_at || Date.now() - key.last_used_at > TOUCH_INTERVAL_MS) touchPortalKey(key.id);
  // Lo que la web pide para sí (el catálogo, su estado) no lleva la IP de nadie.
  if (portalClient(req).ip && !(await dentroDelLimite(req, reply, limitePorPersona))) return;
  await limitePorClave(req, reply);
}

function cabecera(req: FastifyRequest, nombre: string): string {
  const v = req.headers[nombre];
  return typeof v === 'string' ? v : Array.isArray(v) ? (v[0] ?? '') : '';
}

/** IP y navegador de la persona según la web (`evidencia.ts`). */
export const portalClient = (req: FastifyRequest): Evidencia => evidenciaDeLaWeb(req, 'portal');

/**
 * ¿Es la sesión de la web de después del último cambio de contraseña? Sin la
 * cabecera se admite: una web anterior no la envía. Con cualquier otro valor
 * que no sea el de ahora, no.
 */
export function portalEpochVigente(req: FastifyRequest, user: UserRow): boolean {
  const epoch = req.headers['x-portal-epoch'];
  return epoch === undefined || epoch === String(user.session_epoch);
}

/**
 * preHandler de `/api/portal/accounts/:ws/*`: el usuario de `X-Portal-User`
 * existe, no es administrador y es PROPIETARIO de la cuenta `:ws`. Si no,
 * `403 forbidden` (sin distinguir el motivo). Se comprueba en cada petición:
 * quitar el acceso en Skyway, o cambiar la contraseña, corta la sesión del
 * Área de clientes.
 */
export async function requirePortalOwner(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const wsId = (req.params as { ws?: string })?.ws ?? '';
  const userId = cabecera(req, 'x-portal-user').trim();
  const owner = portalOwner(userId, wsId);
  if (!owner || !portalEpochVigente(req, owner.user)) {
    portalError(reply, 403, 'forbidden', 'No tienes acceso a esta cuenta.');
    return;
  }
  req.portalUser = owner.user;
  req.portalWorkspace = owner.workspace;
}

/** El usuario es propietario (no administrador) de la cuenta; null si no. */
export function portalOwner(userId: string, workspaceId: string): { user: UserRow; workspace: WorkspaceRow } | null {
  if (!userId || !workspaceId || userId.length > 80 || workspaceId.length > 80) return null;
  const user = getUser(userId);
  if (!user || user.role !== 'owner' || user.workspace_id !== workspaceId) return null;
  const workspace = getWorkspace(workspaceId);
  if (!workspace) return null;
  return { user, workspace };
}

/**
 * Auditoría de una acción del portal: el actor es la persona (si la hay) con
 * la marca de la clave por la que llegó, y el detalle lleva la IP que informa
 * la web. Nunca secretos: ni la clave, ni enlaces, ni tickets.
 */
export function portalAudit(
  req: FastifyRequest,
  action: string,
  target?: { type: string; id: string; detail?: string },
  user: UserRow | null | undefined = req.portalUser,
): void {
  const via = `portal:${req.portalKey?.name ?? 'desconocida'}`;
  const actor = user ? `${user.email} · ${via}` : via;
  const { ip } = portalClient(req);
  const detail = [target?.detail, ip ? `IP del cliente ${ip}` : null].filter(Boolean).join(' · ');
  audit(req, action, target ? { ...target, detail: detail || undefined } : undefined, actor);
}
