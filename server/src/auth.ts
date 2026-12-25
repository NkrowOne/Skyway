import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { FastifyReply, FastifyRequest } from 'fastify';
import { claveIp } from './claveip';
import { config } from './config';
import { browserSessionRevoked, getApiTokenByHash, getProject, getService, getSetting, getUser, listUserProjectIds, revokeBrowserSession, setSetting, touchApiToken, userHasProject } from './db';
import { claveAgentes } from './agentesauth';
import { claveAlojamiento } from './alojamientoauth';
import { actorGestion, claveGestionDe, exigirSesionDeSkyway, resolverGestion, responderRechazoGestion } from './gestionauth';
import { claveCaptacionDe } from './captacionauth';
import { claveEncargos } from './encargoswebauth';
import { claveWhatsappDe } from './whatsappauth';
import { MODULE_LABEL, ModuleKey } from './modules';
import { moduleEnabled, workspaceOfProject, workspacePlan } from './quota';
import { ProjectRow, UserRow } from './types';
import { randomToken } from './util';

declare module 'fastify' {
  interface FastifyRequest {
    /** Usuario autenticado, resuelto una vez por petición (cookie o token Bearer). */
    authUser?: UserRow | null;
    /** Cómo nombrar al actor en auditoría (email, o email · token:nombre). */
    authActor?: string;
    /**
     * Con qué se autenticó: sesión de navegador ('cookie'), token de API
     * ('token') o clave de gestión del panel de Nubimio ('gestion').
     */
    authMethod?: 'cookie' | 'token' | 'gestion';
  }
}

export const COOKIE_NAME = 'skyway_token';
/**
 * Por HTTPS la cookie lleva el prefijo `__Host-`: el navegador solo la acepta
 * con `Secure`, `Path=/` y sin `Domain`, así que una aplicación desplegada en
 * un subdominio del panel no puede escribir una con ese nombre ni colar su
 * propia sesión. Por eso el nombre sin prefijo no vale en HTTPS: aceptarlo
 * dejaría abierta esa vía. Por HTTP (túnel SSH, desarrollo) el navegador
 * rechazaría el prefijo y va sin él.
 */
const nombreCookie = (segura: boolean): string => (segura ? `__Host-${COOKIE_NAME}` : COOKIE_NAME);
export const API_TOKEN_PREFIX = 'sky_';
const TOKEN_TTL = '30d';
/**
 * Cada cuánto se refresca `last_used_at` de un token de API. Un agente que
 * sondea cada pocos segundos hacía un UPDATE (y un fsync del WAL) por petición
 * para un dato que la UI enseña con precisión de minutos.
 */
const TOKEN_TOUCH_INTERVAL_MS = 60_000;

let cachedSecret: string | null = null;

export function jwtSecret(): string {
  if (cachedSecret) return cachedSecret;
  if (config.jwtSecretEnv) {
    cachedSecret = config.jwtSecretEnv;
    return cachedSecret;
  }
  let stored = getSetting('jwtSecret');
  if (!stored) {
    stored = randomToken(32);
    setSetting('jwtSecret', stored);
  }
  cachedSecret = stored;
  return cachedSecret;
}

/** Invalida todas las sesiones rotando el secreto de firma. */
export function rotateJwtSecret(): void {
  const next = randomToken(32);
  setSetting('jwtSecret', next);
  cachedSecret = config.jwtSecretEnv ? cachedSecret : next;
}

// --- límite de intentos de login por IP (anti fuerza bruta) ---
const WINDOW_MS = 15 * 60_000;
const MAX_ATTEMPTS = 8;
const MAX_TRACKED_IPS = 5000;
const attempts = new Map<string, { count: number; first: number }>();

export function loginBlocked(direccion: string): boolean {
  const ip = claveIp(direccion);
  const entry = attempts.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.first > WINDOW_MS) {
    attempts.delete(ip);
    return false;
  }
  return entry.count >= MAX_ATTEMPTS;
}

export function recordLoginFailure(direccion: string): void {
  const ip = claveIp(direccion);
  const entry = attempts.get(ip);
  if (!entry || Date.now() - entry.first > WINDOW_MS) {
    attempts.set(ip, { count: 1, first: Date.now() });
  } else {
    entry.count += 1;
  }
  // Tope de memoria: se expulsan las entradas MÁS ANTIGUAS, nunca un clear()
  // global. Un clear() dejaría que un atacante, inundando desde miles de IPs,
  // reseteara de golpe el contador de todas las víctimas (amplificación).
  while (attempts.size > MAX_TRACKED_IPS) {
    const oldest = attempts.keys().next().value;
    if (oldest === undefined) break;
    attempts.delete(oldest);
  }
}

export function clearLoginFailures(direccion: string): void {
  attempts.delete(claveIp(direccion));
}

export function signToken(userId: string): string {
  const epoch = getUser(userId)?.session_epoch ?? 0;
  return jwt.sign({ sub: userId, epoch }, jwtSecret(), { expiresIn: TOKEN_TTL, algorithm: 'HS256', jwtid: crypto.randomUUID() });
}

export function setAuthCookie(reply: FastifyReply, token: string, secure: boolean): void {
  reply.setCookie(nombreCookie(secure), token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: 30 * 24 * 3600,
  });
}

export function clearAuthCookie(reply: FastifyReply): void {
  const secure = reply.request.protocol === 'https';
  // Sin `Secure` el navegador rechazaría también el borrado de una `__Host-`.
  reply.clearCookie(nombreCookie(secure), { path: '/', secure });
}

export function userIdFromRequest(req: FastifyRequest): string | null {
  return verifySession(req)?.userId ?? null;
}

interface BrowserSession { userId: string; epoch: number; hash: string; expiresAt: number }

/** Verifica firma, caducidad y revocación antes de aceptar la sesión. */
function verifySession(req: FastifyRequest): BrowserSession | null {
  const token = (req.cookies as Record<string, string | undefined>)?.[nombreCookie(req.protocol === 'https')];
  if (!token) return null;
  try {
    // algorithms fijado a HS256: sin esto, jsonwebtoken aceptaría cualquier
    // algoritmo del propio token (incluida confusión de algoritmo).
    const payload = jwt.verify(token, jwtSecret(), { algorithms: ['HS256'] }) as jwt.JwtPayload;
    if (typeof payload.sub !== 'string' || typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
    const epoch = typeof payload.epoch === 'number' ? payload.epoch : 0;
    // El identificador de las sesiones nuevas es único. Las anteriores a esta mejora
    // conservan su validez y se identifican por sus campos firmados originales.
    const identidad = typeof payload.jti === 'string'
      ? ['v2', payload.sub, epoch, payload.jti]
      : ['v1', payload.sub, epoch, payload.iat, payload.exp];
    const hash = crypto.createHash('sha256').update(JSON.stringify(identidad)).digest('hex');
    if (browserSessionRevoked(hash)) return null;
    return { userId: payload.sub, epoch, hash, expiresAt: payload.exp * 1000 };
  } catch {
    return null;
  }
}

/** Cierra solamente la sesión del navegador que hace la petición. */
export function revokeCurrentBrowserSession(req: FastifyRequest): void {
  if (req.authMethod !== 'cookie' || !req.authUser) return;
  const session = verifySession(req);
  if (session?.userId === req.authUser.id && session.epoch === req.authUser.session_epoch) {
    revokeBrowserSession(session.hash, session.userId, session.expiresAt);
  }
}

export function hashApiToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Resuelve el usuario de la petición: primero token Bearer de API
 * (automatizaciones, Claude), después cookie de sesión. Cachea en la request.
 *
 * Una clave de gestión (`skg_`, ver `gestionauth.ts`) va aparte: el usuario es
 * el administrador que dice la web y se comprueba aquí, y solo en las rutas de
 * su lista cerrada. Si no pasa, no hay usuario: nunca se mira la cookie, para
 * que una petición con la clave no pueda acabar con más permisos que ella.
 */
export function currentUser(req: FastifyRequest): UserRow | null {
  if (req.authUser !== undefined) return req.authUser;
  let user: UserRow | null = null;

  // Una clave de captación (`skc_`) no es nadie: ni un usuario ni la cookie
  // que viaje con ella. Sus rutas la aceptan aparte (`routes/captacion.ts`).
  if (claveCaptacionDe(req) !== null) {
    req.authUser = null;
    return null;
  }
  // Ni una clave de encargos (`ske_`): sus rutas la aceptan aparte (`routes/encargosweb.ts`).
  if (claveEncargos.de(req) !== null) {
    req.authUser = null;
    return null;
  }
  // Ni la clave de los agentes (`ska_`): sus rutas están en `routes/agentes.ts` y, las que comparte, en `routes/captacion.ts` y `routes/encargosweb.ts`.
  if (claveAgentes.de(req) !== null) {
    req.authUser = null;
    return null;
  }
  // Ni la de alojamiento de un cliente (`skl_`): sus dos rutas están en `routes/alojamiento.ts`.
  if (claveAlojamiento.de(req) !== null) {
    req.authUser = null;
    return null;
  }
  // Tampoco la clave del bot de WhatsApp (`skw_`): sus rutas la aceptan aparte (`routes/whatsapp.ts`).
  if (claveWhatsappDe(req) !== null) {
    req.authUser = null;
    return null;
  }

  if (claveGestionDe(req) !== null) {
    const gestion = resolverGestion(req);
    if (gestion?.user) {
      user = gestion.user;
      req.authActor = actorGestion(gestion.user, gestion.key);
      req.authMethod = 'gestion';
    }
    req.authUser = user;
    return user;
  }

  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) {
    const raw = header.slice(7).trim();
    if (raw.startsWith(API_TOKEN_PREFIX)) {
      const row = getApiTokenByHash(hashApiToken(raw));
      if (row && (!row.expires_at || row.expires_at > Date.now())) {
        const owner = getUser(row.user_id);
        if (owner) {
          user = owner;
          req.authActor = `${owner.email} · token:${row.name}`;
          req.authMethod = 'token';
          if (!row.last_used_at || Date.now() - row.last_used_at > TOKEN_TOUCH_INTERVAL_MS) touchApiToken(row.id);
        }
      }
    }
  }

  if (!user) {
    const session = verifySession(req);
    if (session) {
      const fromCookie = getUser(session.userId);
      // El epoch corta las cookies emitidas antes de un cambio/reset de contraseña.
      if (fromCookie && fromCookie.session_epoch === session.epoch) {
        user = fromCookie;
        req.authActor = fromCookie.email;
        req.authMethod = 'cookie';
      }
    }
  }

  req.authUser = user;
  return user;
}

/**
 * preHandler que exige sesión de navegador (cookie), rechazando tokens de API.
 * Se usa en operaciones que crean credenciales persistentes (passkeys, tokens):
 * así un token robado no puede fabricarse acceso que sobreviva a su revocación.
 */
export async function requireSession(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!currentUser(req)) {
    noAutenticado(req, reply);
    return;
  }
  // Una clave de gestión tampoco es una sesión del navegador, aunque actúe por
  // un administrador: lo que crea credenciales se hace en Skyway.
  if (req.authMethod === 'gestion') {
    exigirSesionDeSkyway(reply, 'Esta acción se hace en Skyway, con la sesión iniciada.');
    return;
  }
  if (req.authMethod !== 'cookie') {
    reply.code(403).send({ error: 'Esta acción requiere una sesión de navegador, no un token de API' });
  }
}

/**
 * 401 de una petición sin usuario. Si traía una clave de gestión que no pasó,
 * se responde con su motivo y su `code` (clave no válida, sesión caducada,
 * ruta fuera de la lista), que es lo que el panel de Nubimio sabe interpretar.
 */
function noAutenticado(req: FastifyRequest, reply: FastifyReply): void {
  if (responderRechazoGestion(req, reply)) return;
  reply.code(401).send({ error: 'No autenticado' });
}

/** preHandler que exige sesión válida (cookie o token de API). */
export async function requireAuth(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!currentUser(req)) noAutenticado(req, reply);
}

/** preHandler que exige rol administrador. */
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = currentUser(req);
  if (!user) {
    noAutenticado(req, reply);
    return;
  }
  if (user.role !== 'admin') {
    reply.code(403).send({ error: 'Requiere permisos de administrador' });
  }
}

/**
 * Administrador con su sesión del navegador o con su token `sky_`: acciones sin
 * secretos ni cambios de destino del dinero, que un agente puede hacer sin una
 * persona delante. La clave de gestión `skg_` no: además de no estar en
 * `RUTAS_GESTION`, se rechaza aquí por si alguien añade la ruta a la lista.
 */
export async function requireAdminSinGestion(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  await requireAdmin(req, reply);
  if (!reply.sent && req.authMethod === 'gestion') exigirSesionDeSkyway(reply, 'Esta acción se hace en Skyway.');
}

/**
 * preHandler que exige poder gestionar algún workspace: administrador de
 * plataforma o propietario de un workspace. Corta a los miembros de entrada;
 * el acceso al workspace concreto se comprueba después con assertWorkspaceAccess.
 */
export async function requireManager(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = currentUser(req);
  if (!user) {
    noAutenticado(req, reply);
    return;
  }
  if (user.role !== 'admin' && !(user.role === 'owner' && user.workspace_id)) {
    reply.code(403).send({ error: 'Requiere ser administrador o propietario de una cuenta' });
  }
}

export function isPlatformAdmin(user: UserRow): boolean {
  return user.role === 'admin';
}

/** El usuario administra el workspace: admin de plataforma o su propietario. */
export function canManageWorkspace(user: UserRow, workspaceId: string): boolean {
  return user.role === 'admin' || (user.role === 'owner' && user.workspace_id === workspaceId);
}

export function canAccessProject(user: UserRow, projectId: string): boolean {
  if (user.role === 'admin') return true;
  // Un propietario ve y opera todos los proyectos de su workspace.
  if (user.role === 'owner' && user.workspace_id) {
    const project = getProject(projectId);
    if (project && project.workspace_id === user.workspace_id) return true;
  }
  // Un miembro accede a los proyectos que se le han asignado.
  return userHasProject(user.id, projectId);
}

/**
 * Igual que `canAccessProject`, para cuando la fila del proyecto ya está en la
 * mano (filtrar un listado): evita releer cada proyecto de la base de datos en
 * cada sondeo del panel.
 */
export function canAccessProjectRow(user: UserRow, project: ProjectRow): boolean {
  if (user.role === 'admin') return true;
  if (user.role === 'owner' && user.workspace_id && project.workspace_id === user.workspace_id) return true;
  return userHasProject(user.id, project.id);
}

/**
 * Los proyectos de `projects` que el usuario puede ver. Para un miembro, sus
 * asignaciones se leen UNA vez: filtrar con `canAccessProjectRow` era una
 * consulta por proyecto en cada sondeo del panel (Monitor cada 6 s, Sitios y
 * el panel general cada 8 s).
 */
export function accessibleProjectRows(user: UserRow, projects: ProjectRow[]): ProjectRow[] {
  if (user.role === 'admin') return projects;
  const own = user.role === 'owner' && user.workspace_id ? user.workspace_id : null;
  const assigned = new Set(listUserProjectIds(user.id));
  return projects.filter((p) => (own !== null && p.workspace_id === own) || assigned.has(p.id));
}

/**
 * Comprueba acceso al proyecto; si no lo hay responde 403 y devuelve false.
 * Úsalo tras requireAuth (siempre hay usuario).
 */
export function assertProjectAccess(req: FastifyRequest, reply: FastifyReply, projectId: string): boolean {
  const user = currentUser(req)!;
  if (canAccessProject(user, projectId)) return true;
  reply.code(403).send({ error: 'No tienes acceso a esta cuenta' });
  return false;
}

/**
 * Comprueba que el usuario puede GESTIONAR el proyecto (estructura: renombrar,
 * borrar, página de estado): administrador o propietario del workspace del
 * proyecto. Los miembros pueden operar servicios pero no la estructura.
 */
export function assertProjectManage(req: FastifyRequest, reply: FastifyReply, projectId: string): boolean {
  const user = currentUser(req)!;
  const project = getProject(projectId);
  if (project && canManageProject(user, project)) return true;
  if (!project && user.role === 'admin') return true;
  reply.code(403).send({ error: 'Requiere ser administrador o propietario de la cuenta' });
  return false;
}

/** Mismo criterio que `assertProjectManage`, con la fila ya en la mano y sin responder. */
export function canManageProject(user: UserRow, project: ProjectRow): boolean {
  if (user.role === 'admin') return true;
  return user.role === 'owner' && !!user.workspace_id && project.workspace_id === user.workspace_id;
}

/**
 * Comprueba acceso a un workspace; si no lo tiene responde 403 y devuelve false.
 * Admin de plataforma o propietario del workspace.
 */
export function assertWorkspaceAccess(req: FastifyRequest, reply: FastifyReply, workspaceId: string): boolean {
  const user = currentUser(req)!;
  if (canManageWorkspace(user, workspaceId)) return true;
  reply.code(403).send({ error: 'No tienes acceso a esta cuenta' });
  return false;
}

/**
 * preHandler que exige que el módulo esté activo en el workspace del servicio de
 * la ruta (param `:id`). Los administradores lo traspasan siempre. Un servicio
 * sin workspace (proyecto sin asignar) no tiene gates. Si el servicio no existe,
 * deja pasar para que la ruta responda su 404 propio.
 */
export function moduleGate(moduleKey: ModuleKey) {
  return async function (req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const user = currentUser(req);
    if (!user || user.role === 'admin') return;
    const serviceId = (req.params as { id?: string })?.id;
    if (!serviceId) return;
    const service = getService(serviceId);
    if (!service) return;
    const ws = workspaceOfProject(service.project_id);
    if (!ws) return;
    if (!moduleEnabled(ws, workspacePlan(ws), moduleKey)) {
      reply.code(403).send({ error: `El módulo «${MODULE_LABEL[moduleKey]}» no está activo en esta cuenta.` });
    }
  };
}
