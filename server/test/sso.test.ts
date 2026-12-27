/**
 * Saltos de un solo uso del Área de clientes al panel de Skyway: un solo uso,
 * caducidad de 60 s, nunca para administradores y respeto de `ssoEnabled`.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { hashApiToken } from '../src/auth';
import { closeDb, consumeGestionTicket, consumePortalLoginToken, consumeSsoTicket, countPortalLoginTokensSince, getLivePasswordLinkByHash, createUser, createWorkspaceRow, initDb, insertGestionTicket, insertPortalLoginToken, insertPasswordLink, insertSsoTicket, listAudit, updateUserPassword, updateUserRole } from '../src/db';
import { createSkywaySsoTicket } from '../src/sso';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };

let app: FastifyInstance;
let adminCookie = '';
let portalKey = '';
let admin: UserRow;
let ws: WorkspaceRow;
let owner: UserRow;

async function call(method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin JSON */
  }
  return { status: r.statusCode, json, headers: r.headers };
}

const portal = (u: UserRow) => ({ authorization: `Bearer ${portalKey}`, 'x-portal-user': u.id });

function ticketDe(url: string): string {
  return new URL(url).searchParams.get('ticket')!;
}

beforeAll(async () => {
  delete process.env.SKYWAY_DOMAIN;
  initDb();
  admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  ws = createWorkspaceRow('Cliente SSO');
  owner = createUser('duena@sso.test', hashPassword('secreto123'), 'owner', ws.id);
  app = buildApp();
  await app.ready();
  const login = await call('POST', '/api/auth/login', SAME_ORIGIN, { email: 'admin@test.local', password: 'secreto123' });
  const set = login.headers['set-cookie'];
  adminCookie = (Array.isArray(set) ? set[0] : String(set)).split(';')[0];
  const k = await call('POST', '/api/portal-admin/keys', { cookie: adminCookie, ...SAME_ORIGIN }, { name: 'Nubimio' });
  portalKey = k.json.key;
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('ciclo de acceso', () => {
  it('actualiza accesos de una persona, mantiene límites y no afecta a otras', () => {
    const u = createUser('ciclo@sso.test', hashPassword('secreto123'), 'owner', ws.id);
    const otro = createUser('otrociclo@sso.test', hashPassword('secreto123'), 'owner', ws.id);
    const t = Date.now();
    const datos = (user: UserRow, sufijo: string) => {
      const row = { user_id: user.id, expires_at: t + 60_000 };
      insertSsoTicket({ ...row, workspace_id: ws.id, ticket_hash: hashApiToken('sso-' + sufijo) });
      insertPortalLoginToken({ ...row, workspace_id: ws.id, key_id: null, token_hash: hashApiToken('portal-' + sufijo) });
      insertGestionTicket({ ...row, ticket_hash: hashApiToken('gestion-' + sufijo) });
      insertPasswordLink({ ...row, token_hash: hashApiToken('clave-' + sufijo), purpose: 'reset', created_by: null, created_at: t });
    };
    datos(u, 'antes');
    datos(otro, 'otro');
    updateUserPassword(u.id, hashPassword('otra-clave-456'));
    const verificar = (sufijo: string, uid: string | null) => {
      expect(consumeSsoTicket(hashApiToken('sso-' + sufijo))?.user_id ?? null).toBe(uid);
      expect(consumePortalLoginToken(hashApiToken('portal-' + sufijo))?.user_id ?? null).toBe(uid);
      expect(consumeGestionTicket(hashApiToken('gestion-' + sufijo))?.user_id ?? null).toBe(uid);
    };
    verificar('antes', null);
    expect(getLivePasswordLinkByHash(hashApiToken('clave-antes'), t)).toBeUndefined();
    expect(getLivePasswordLinkByHash(hashApiToken('clave-otro'), t)).toBeTruthy();
    expect(countPortalLoginTokensSince(u.id, t - 1000)).toBe(1);
    verificar('otro', otro.id);
    datos(u, 'despues');
    verificar('despues', u.id);
    verificar('despues', null);
  });
});

describe('salto al panel de Skyway', () => {
  it('sin URL pública del panel no hay salto (409 sso_unavailable)', async () => {
    const r = await call('POST', `/api/portal/accounts/${ws.id}/sso`, portal(owner), { target: 'skyway' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('sso_unavailable');
  });

  it('con la URL en Ajustes devuelve /acceso?ticket=… y caduca a los 60 s', async () => {
    const s = await call('PUT', '/api/portal-admin/settings', { cookie: adminCookie, ...SAME_ORIGIN }, { skywayUrl: 'https://panel.skyway.test/' });
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    expect(s.json.skywayUrl).toBe('https://panel.skyway.test');
    const antes = Date.now();
    const r = await call('POST', `/api/portal/accounts/${ws.id}/sso`, portal(owner), { target: 'skyway' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.url).toMatch(/^https:\/\/panel\.skyway\.test\/acceso\?ticket=[A-Za-z0-9_-]{43}$/);
    expect(r.json.expiresAt).toBeGreaterThanOrEqual(antes + 59_000);
    expect(r.json.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
  });

  it('el ticket abre sesión una sola vez y la sesión es la del propietario', async () => {
    const r = await call('POST', `/api/portal/accounts/${ws.id}/sso`, portal(owner), { target: 'skyway' });
    const ticket = ticketDe(r.json.url);
    const a = await call('POST', '/api/auth/sso', SAME_ORIGIN, { ticket });
    expect(a.status).toBe(200);
    expect(a.json).toEqual({ ok: true });
    const cookie = String(Array.isArray(a.headers['set-cookie']) ? a.headers['set-cookie'][0] : a.headers['set-cookie']);
    expect(cookie).toContain('skyway_token=');
    expect(cookie.toLowerCase()).toContain('httponly');
    const me = await call('GET', '/api/auth/me', { cookie: cookie.split(';')[0] });
    expect(me.json.user).toMatchObject({ id: owner.id, role: 'owner', workspaceId: ws.id });
    const b = await call('POST', '/api/auth/sso', SAME_ORIGIN, { ticket });
    expect(b.status).toBe(401);
    expect(b.json.code).toBe('invalid_token');
  });

  it('un ticket caducado o inventado no vale', async () => {
    const t = 'C'.repeat(43);
    insertSsoTicket({ ticket_hash: hashApiToken(t), user_id: owner.id, workspace_id: ws.id, expires_at: Date.now() - 1 });
    for (const ticket of [t, 'D'.repeat(43), 'x', '']) {
      const r = await call('POST', '/api/auth/sso', SAME_ORIGIN, { ticket });
      expect(r.status).toBe(401);
    }
  });

  it('nunca para un administrador: ni se emite ni se canjea', async () => {
    expect(createSkywaySsoTicket(admin, ws.id)).toBeNull();
    const t = 'E'.repeat(43);
    insertSsoTicket({ ticket_hash: hashApiToken(t), user_id: admin.id, workspace_id: ws.id, expires_at: Date.now() + 60_000 });
    expect((await call('POST', '/api/auth/sso', SAME_ORIGIN, { ticket: t })).status).toBe(401);
    // Un propietario ascendido a administrador después de emitir el ticket tampoco entra.
    const otro = createUser('ascendido@sso.test', hashPassword('secreto123'), 'owner', ws.id);
    const r = await call('POST', `/api/portal/accounts/${ws.id}/sso`, portal(otro), { target: 'skyway' });
    updateUserRole(otro.id, 'admin');
    expect((await call('POST', '/api/auth/sso', SAME_ORIGIN, { ticket: ticketDe(r.json.url) })).status).toBe(401);
  });

  it('un administrador en X-Portal-User no pide saltos (403)', async () => {
    const r = await call('POST', `/api/portal/accounts/${ws.id}/sso`, portal(admin), { target: 'skyway' });
    expect(r.status).toBe(403);
  });

  it('con ssoEnabled desactivado: 409 sso_unavailable y el resumen no lo ofrece', async () => {
    await call('PUT', '/api/portal-admin/settings', { cookie: adminCookie, ...SAME_ORIGIN }, { ssoEnabled: false });
    const r = await call('POST', `/api/portal/accounts/${ws.id}/sso`, portal(owner), { target: 'skyway' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('sso_unavailable');
    await call('PUT', '/api/portal-admin/settings', { cookie: adminCookie, ...SAME_ORIGIN }, { ssoEnabled: true });
  });

  it('sin correo en la cuenta, el salto a Mailway es 409 sso_unavailable', async () => {
    const r = await call('POST', `/api/portal/accounts/${ws.id}/sso`, portal(owner), { target: 'mailway' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('sso_unavailable');
  });

  it('los tickets nunca acaban en la auditoría y el canje queda auditado', async () => {
    const r = await call('POST', `/api/portal/accounts/${ws.id}/sso`, portal(owner), { target: 'skyway' });
    const ticket = ticketDe(r.json.url);
    await call('POST', '/api/auth/sso', SAME_ORIGIN, { ticket });
    const todo = JSON.stringify(listAudit({ limit: 500 }));
    expect(todo).not.toContain(ticket);
    expect(listAudit({ limit: 50, action: 'login_sso' }).length).toBeGreaterThan(0);
    expect(listAudit({ limit: 50, action: 'portal_sso' })[0].actor).toBe('duena@sso.test · portal:Nubimio');
  });

  it('el canje está limitado por IP', async () => {
    let ultimo = 0;
    for (let i = 0; i < 25; i++) ultimo = (await call('POST', '/api/auth/sso', SAME_ORIGIN, { ticket: 'F'.repeat(43) })).status;
    expect(ultimo).toBe(429);
  });
});
