/**
 * Saltos de un solo uso (SSO) del Área de clientes al panel de Skyway.
 *
 * La web pública pide un salto para una persona ya comprobada (propietaria de
 * la cuenta, nunca administradora) y lleva su navegador a
 * `<panel>/acceso?ticket=…`; esa página canjea el ticket con
 * `POST /api/auth/sso`, que pone la cookie de sesión igual que el login.
 *
 * Por qué así: el panel da acceso a Docker, así que el ticket vale una sola
 * vez (consumo atómico), caduca a los 60 s, solo se guarda su hash, nunca se
 * registra, y al canjearlo se vuelve a comprobar al usuario. Un administrador
 * no entra nunca por aquí: su sesión no puede depender de la web pública.
 */
import crypto from 'crypto';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from './audit';
import { hashApiToken, setAuthCookie, signToken } from './auth';
import { claveIp } from './claveip';
import { consumeSsoTicket, getSetting, getUser, getWorkspace, insertSsoTicket, setSetting } from './db';
import { primaryPanelDomain } from './paneldomain';
import { prunePortalTokensSometimes } from './portalaccess';
import { rateLimit } from './ratelimit';
import { UserRow } from './types';

/** Vigencia de un salto. */
export const SSO_TTL_MS = 60_000;

/** Ajuste con la URL pública del panel cuando no hay `SKYWAY_DOMAIN`. */
export const SKYWAY_URL_SETTING = 'portal.skywayUrl';

/** Normaliza una URL base http(s) sin barra final; '' si no es válida. */
export function normalizePublicBase(raw: string | null | undefined): string {
  const v = (raw ?? '').trim();
  if (!v) return '';
  try {
    const u = new URL(v);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.search || u.hash) return '';
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

/**
 * URL pública del panel de Skyway: `https://SKYWAY_DOMAIN` si está definido
 * y, si no, la de «Área de clientes». Nunca la de la petición: la que
 * pide el salto es la web pública, que puede llegar por la red interna.
 */
export function skywayPublicUrl(): string {
  const domain = primaryPanelDomain();
  if (domain) return `https://${domain}`;
  return normalizePublicBase(getSetting(SKYWAY_URL_SETTING));
}

export function skywayUrlFromEnv(): boolean {
  return !!primaryPanelDomain();
}

export function saveSkywayUrlSetting(raw: string): string {
  const v = normalizePublicBase(raw);
  setSetting(SKYWAY_URL_SETTING, v || null);
  return v;
}

/** Crea el salto al panel de Skyway para el propietario. El llamante ya ha comprobado al usuario. */
export function createSkywaySsoTicket(user: UserRow, workspaceId: string): { url: string; expiresAt: number } | null {
  const base = skywayPublicUrl();
  if (!base || user.role === 'admin') return null;
  prunePortalTokensSometimes();
  const ticket = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + SSO_TTL_MS;
  insertSsoTicket({ ticket_hash: hashApiToken(ticket), user_id: user.id, workspace_id: workspaceId, expires_at: expiresAt });
  return { url: `${base}/acceso?ticket=${encodeURIComponent(ticket)}`, expiresAt };
}

/**
 * Canjea un ticket: lo consume y vuelve a comprobar que el usuario sigue
 * siendo propietario de esa cuenta y no es administrador. null si no vale.
 */
export function redeemSkywaySsoTicket(ticket: string): UserRow | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) return null;
  const row = consumeSsoTicket(hashApiToken(ticket));
  if (!row) return null;
  const user = getUser(row.user_id);
  if (!user || user.role !== 'owner' || user.workspace_id !== row.workspace_id || !getWorkspace(row.workspace_id)) return null;
  return user;
}

/** `POST /api/auth/sso`: público, limitado por IP. */
export async function skywaySsoRoutes(app: FastifyInstance): Promise<void> {
  const limite = rateLimit({ max: 20, windowMs: 60_000, key: (req) => `sso:${claveIp(req.ip)}`, code: 'rate_limited' });
  app.post('/api/auth/sso', { preHandler: limite }, async (req, reply) => {
    const parsed = z.object({ ticket: z.string().min(1).max(200) }).safeParse(req.body);
    const user = parsed.success ? redeemSkywaySsoTicket(parsed.data.ticket) : null;
    if (!user) {
      audit(req, 'sso_failed', { type: 'ip', id: req.ip });
      return reply.code(401).send({ error: 'El enlace de acceso no es válido o ha caducado. Vuelve a acceder desde el Área de clientes.', code: 'invalid_token' });
    }
    setAuthCookie(reply, signToken(user.id), req.protocol === 'https');
    audit(req, 'login_sso', { type: 'user', id: user.id, detail: `${user.email} · Área de clientes` }, user.email);
    return { ok: true };
  });
}
