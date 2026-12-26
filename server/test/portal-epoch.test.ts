/**
 * Cambiar o recuperar la contraseña cierra las sesiones abiertas del Área de
 * clientes: la web envía el `epoch` con el que se accedió y Skyway lo compara en
 * cada petición. La sesión del panel desde la que se cambia sigue abierta.
 */
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { hashApiToken } from '../src/auth';
import { closeDb, createUser, createWorkspaceRow, getUser, initDb, insertPasswordLink, insertPortalKey, insertPortalLoginToken } from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SO = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let clave = '';
let ws: WorkspaceRow;
let duena: UserRow;
let n = 0;

async function pedir(method: 'GET' | 'POST', url: string, headers: Record<string, string>, payload?: object) {
  const r = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin JSON */
  }
  return { status: r.statusCode, json, headers: r.headers };
}

const web = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${clave}`, ...extra });
const con = (epoch?: number | string) => web({ 'x-portal-user': duena.id, ...(epoch === undefined ? {} : { 'x-portal-epoch': String(epoch) }) });
const resumen = async (epoch?: number | string) => (await pedir('GET', `/api/portal/accounts/${ws.id}/overview`, con(epoch))).status;
const cookieDe = (h: Record<string, unknown>) => String(Array.isArray(h['set-cookie']) ? h['set-cookie'][0] : h['set-cookie']).split(';')[0];

/** Accede al Área con un enlace del correo, como la web, y devuelve el epoch que guarda en su sesión. */
async function acceder(): Promise<number> {
  const token = crypto.randomBytes(32).toString('base64url');
  insertPortalLoginToken({ token_hash: hashApiToken(token), user_id: duena.id, workspace_id: ws.id, key_id: null, expires_at: Date.now() + 60_000 });
  const r = await pedir('POST', '/api/portal/access/verify', web(), { token });
  expect(r.status).toBe(200);
  return r.json.epoch;
}

beforeAll(async () => {
  initDb();
  clave = generatePortalKey();
  insertPortalKey({ name: 'Web', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  app = buildApp();
  await app.ready();
});

beforeEach(() => {
  n++;
  ws = createWorkspaceRow(`Cuenta ${n}`);
  duena = createUser(`duena${n}@a.test`, hashPassword('secreto123'), 'owner', ws.id);
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('la sesión del Área de clientes y el cambio de contraseña', () => {
  it('cambiarla en el panel cierra las del Área y conserva la del panel que la cambia', async () => {
    const epoch = await acceder();
    expect(epoch).toBe(getUser(duena.id)!.session_epoch);
    expect(await resumen(epoch)).toBe(200);

    const login = await pedir('POST', '/api/auth/login', SO, { email: duena.email, password: 'secreto123' });
    const cambio = await pedir('POST', '/api/auth/password', { cookie: cookieDe(login.headers), ...SO }, { current: 'secreto123', next: 'otra-clave-456' });
    expect(cambio.status).toBe(200);
    expect((await pedir('GET', '/api/auth/me', { cookie: cookieDe(cambio.headers), ...SO })).status).toBe(200);

    expect(await resumen(epoch)).toBe(403);
    // Con un acceso nuevo, entra.
    const nuevo = await acceder();
    expect(nuevo).not.toBe(epoch);
    expect(await resumen(nuevo)).toBe(200);
  });

  it('recuperarla con el enlace del correo también, y sin ella no hay salto al panel ni solicitudes', async () => {
    const epoch = await acceder();
    const token = randomToken(32);
    const ahora = Date.now();
    insertPasswordLink({ user_id: duena.id, token_hash: hashApiToken(token), purpose: 'reset', created_by: null, created_at: ahora, expires_at: ahora + 60_000 });
    expect((await pedir('POST', `/api/auth/password-link/${token}`, SO, { password: 'otra-clave-456' })).status).toBe(200);

    const salto = await pedir('POST', `/api/portal/accounts/${ws.id}/sso`, con(epoch), { target: 'skyway' });
    expect([salto.status, salto.json.code]).toEqual([403, 'forbidden']);
    const solicitud = { externalId: `epoch-${n}-0001`, kind: 'change', name: 'Ana', email: duena.email, message: 'Un cambio', workspaceId: ws.id, userId: duena.id };
    expect((await pedir('POST', '/api/portal/requests', con(epoch), solicitud)).status).toBe(403);
    expect((await pedir('POST', '/api/portal/requests', con(await acceder()), solicitud)).status).toBe(200);
  });

  it('sin la cabecera se admite (una web anterior); con un valor que no es el de ahora, nunca', async () => {
    expect(await resumen()).toBe(200);
    for (const malo of ['', 'NaN', '-1', '00', '1', '0, 0']) expect(await resumen(malo), malo).toBe(403);
  });
});
