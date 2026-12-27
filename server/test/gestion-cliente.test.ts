/**
 * Gestión del cliente (contrato 3.C): IA, correo y equipo desde el Área de
 * clientes y desde el panel, y enlaces de contraseña. Cada prueba afirma el
 * comportamiento SEGURO: aislamiento entre cuentas, secretos una sola vez,
 * límites, autoservicio, traducción de errores de Mailway y enlaces de un uso.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Correo de marca: se captura en vez de enviarse (no hay SMTP en las pruebas).
const correo = vi.hoisted(() => ({
  smtp: true,
  enviados: [] as { to: string; subject: string; paragraphs: string[]; action?: { label: string; url: string }; details?: { label: string; value: string }[] }[],
}));
vi.mock('../src/brandmail', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/brandmail')>();
  return {
    ...real,
    canSendMail: () => correo.smtp,
    sendBrandMail: async (m: (typeof correo.enviados)[number]) => {
      correo.enviados.push(m);
      return { ok: true as const };
    },
    notifyAdmin: async () => undefined,
  };
});

import { PROXY_KEY_PREFIX, setAiAccountDefaults } from '../src/aigateway';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import {
  closeDb,
  createProject,
  createUser,
  createWorkspaceApiKey,
  createWorkspaceRow,
  getUser,
  getWorkspaceApiKey,
  initDb,
  insertApiToken,
  listAudit,
  listUserProjectIds,
  recordAiUsageEvent,
  setSetting,
  updateWorkspace,
  updateWorkspaceAi,
} from '../src/db';
import { MAILWAY_SETTING, resetMailwayCaches, workspaceExternalRef } from '../src/mailway';
import { PasswordLinkError, createPasswordLink, lookupPasswordLink } from '../src/passwordlinks';
import { resetPortalMailCache } from '../src/routes/portal';
import type { ProjectRow, UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const SO = { 'sec-fetch-site': 'same-origin' };
const PANEL = 'panel.skyway.example';

let app: FastifyInstance;
let adminCookie = '';
let portalKey = '';
let admin: UserRow;
let wsA: WorkspaceRow;
let wsB: WorkspaceRow;
let ownerA: UserRow;
let owner2A: UserRow;
let memberA: UserRow;
let ownerB: UserRow;
let memberB: UserRow;
let projA: ProjectRow;
let projB: ProjectRow;

// ---------- Mailway: el doble compartido más lo que esta pieza necesita ----------

interface AliasFalso {
  id: string;
  clientId: string;
  domainId: string;
  email: string;
  destinations: string[];
}
const extra = {
  aliases: [] as AliasFalso[],
  /** Error que devuelve la PRÓXIMA escritura (se consume al usarlo). */
  fallo: null as null | { status: number; code: string; error?: string },
  auditoria: [] as Json[],
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function fetchMailway(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const method = (init.method ?? 'GET').toUpperCase();
  if (url.origin === MW_BASE && !mw.down) {
    if (method !== 'GET' && extra.fallo) {
      const f = extra.fallo;
      extra.fallo = null;
      mw.calls.push({ method, path: url.pathname, auth: null, traefik: null, host: url.host, body: undefined });
      return json(f.status, { error: f.error ?? 'Error de Mailway.', code: f.code });
    }
    const body = init.body ? JSON.parse(String(init.body)) : {};
    let m: RegExpMatchArray | null;
    if ((m = url.pathname.match(/^\/api\/mailboxes\/([^/]+)$/)) && method === 'PATCH') {
      mw.calls.push({ method, path: url.pathname, auth: null, traefik: null, host: url.host, body });
      const box = mw.mailboxes.find((x) => x.id === m![1]);
      if (!box) return json(404, { error: 'Buzón no encontrado.', code: 'not_found' });
      (box as { status: string }).status = body.status ?? box.status;
      return json(200, { mailbox: box });
    }
    if (url.pathname === '/api/aliases' && method === 'GET') {
      const clientId = url.searchParams.get('clientId');
      return json(200, { aliases: extra.aliases.filter((a) => !clientId || a.clientId === clientId) });
    }
    if (url.pathname === '/api/aliases' && method === 'POST') {
      mw.calls.push({ method, path: url.pathname, auth: null, traefik: null, host: url.host, body });
      const d = mw.domains.find((x) => x.id === body.domainId);
      if (!d) return json(404, { error: 'Dominio no encontrado.', code: 'not_found' });
      const a: AliasFalso = { id: `als_${extra.aliases.length + 1}`, clientId: d.clientId, domainId: d.id, email: `${body.localPart}@${d.domain}`, destinations: body.destinations };
      extra.aliases.push(a);
      return json(200, { ok: true, id: a.id, alias: a });
    }
    if ((m = url.pathname.match(/^\/api\/aliases\/([^/]+)$/)) && method === 'DELETE') {
      mw.calls.push({ method, path: url.pathname, auth: null, traefik: null, host: url.host, body: undefined });
      extra.aliases = extra.aliases.filter((a) => a.id !== m![1]);
      return json(200, { ok: true });
    }
    if (url.pathname === '/api/audit' && method === 'GET') {
      const clientId = url.searchParams.get('clientId');
      return json(200, { entries: extra.auditoria.filter((e) => e.clientId === clientId), nextBefore: null });
    }
  }
  return fakeFetch(input, init);
}

const llamadasA = (frag: string) => mw.calls.filter((c) => c.path.includes(frag) && c.method !== 'GET');

// ---------- utilidades ----------

async function call(method: Method, url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed: Json = null;
  try {
    parsed = r.json();
  } catch {
    /* sin JSON */
  }
  return { status: r.statusCode, json: parsed, headers: r.headers, raw: r.body };
}

const portal = (u: UserRow) => ({ authorization: `Bearer ${portalKey}`, 'x-portal-user': u.id });
const adminS = () => ({ cookie: adminCookie, ...SO });
const A = (path: string) => `/api/portal/accounts/${wsA.id}${path}`;

async function loginCookie(email: string, password: string): Promise<string> {
  const r = await call('POST', '/api/auth/login', SO, { email, password });
  expect(r.status, r.raw).toBe(200);
  return String(r.headers['set-cookie']).split(';')[0];
}

function bearerFor(user: UserRow): Record<string, string> {
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: user.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secret}` };
}

function nuevaClaveIa(workspaceId: string, name = 'otra'): string {
  const secret = `${PROXY_KEY_PREFIX}${randomToken(24)}`;
  return createWorkspaceApiKey({ workspace_id: workspaceId, name, key_hash: hashApiToken(secret), prefix: secret.slice(0, 13) }).id;
}

const auditoria = () => JSON.stringify(listAudit({ limit: 500 }));
const ajustes = (selfService: Record<string, boolean>) => call('PUT', '/api/portal-admin/settings', adminS(), { selfService });

beforeAll(async () => {
  process.env.SKYWAY_DOMAIN = PANEL;
  initDb();
  vi.stubGlobal('fetch', vi.fn(fetchMailway));
  admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  wsA = createWorkspaceRow('Cliente A');
  wsB = createWorkspaceRow('Cliente B');
  projA = createProject('Web A', 'web-a', null, wsA.id);
  projB = createProject('Web B', 'web-b', null, wsB.id);
  ownerA = createUser('duena@a.test', hashPassword('secreto123'), 'owner', wsA.id);
  owner2A = createUser('socio@a.test', hashPassword('secreto123'), 'owner', wsA.id);
  memberA = createUser('miembro@a.test', hashPassword('secreto123'), 'member', wsA.id);
  ownerB = createUser('dueno@b.test', hashPassword('secreto123'), 'owner', wsB.id);
  memberB = createUser('miembro@b.test', hashPassword('secreto123'), 'member', wsB.id);
  updateWorkspaceAi(wsA.id, { ai_enabled: 1 });
  updateWorkspaceAi(wsB.id, { ai_enabled: 1 });

  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  resetMailwayCaches();
  mw.clients.push(
    { id: 'cli_a', name: 'Cuenta · Cliente A', slug: 'a', externalRef: workspaceExternalRef(wsA.id), suspended: false, planId: 'pln_1' },
    { id: 'cli_b', name: 'Cuenta · Cliente B', slug: 'b', externalRef: workspaceExternalRef(wsB.id), suspended: false, planId: 'pln_1' },
  );
  mw.domains.push(
    { id: 'dom_a', clientId: 'cli_a', domain: 'a.test', status: 'active', ownershipVerifiedAt: 1 },
    { id: 'dom_b', clientId: 'cli_b', domain: 'b.test', status: 'active', ownershipVerifiedAt: 1 },
  );
  const buzon = (id: string, domainId: string, domain: string, localPart: string) => ({
    id,
    domainId,
    domain,
    localPart,
    email: `${localPart}@${domain}`,
    displayName: localPart,
    quotaMb: 1024,
    status: 'active' as const,
    usedBytes: 10,
  });
  mw.mailboxes.push(buzon('mbx_a1', 'dom_a', 'a.test', 'ana'), buzon('mbx_b1', 'dom_b', 'b.test', 'bea'));
  extra.aliases.push(
    { id: 'als_a', clientId: 'cli_a', domainId: 'dom_a', email: 'info@a.test', destinations: ['ana@a.test'] },
    { id: 'als_b', clientId: 'cli_b', domainId: 'dom_b', email: 'info@b.test', destinations: ['bea@b.test'] },
  );

  app = buildApp();
  await app.ready();
  adminCookie = await loginCookie('admin@test.local', 'secreto123');
  const k = await call('POST', '/api/portal-admin/keys', adminS(), { name: 'Nubimio' });
  expect(k.status, k.raw).toBe(200);
  portalKey = k.json.key;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  delete process.env.SKYWAY_DOMAIN;
  await app.close();
  closeDb();
});

beforeEach(() => {
  mw.calls = [];
  mw.down = false;
  extra.fallo = null;
  correo.smtp = true;
  correo.enviados = [];
  resetPortalMailCache();
});

// ======================= ajustes =======================

describe('autoservicio en los ajustes', () => {
  it('por defecto activo (salvo traslados y archivos); se cambia por partes y sale en ping', async () => {
    const g = await call('GET', '/api/portal-admin/settings', adminS());
    expect(g.json.selfService).toEqual({ ai: true, mail: true, team: true, hosting: true, domains: true, transfers: false, transfersCom: false, files: false });
    const p = await ajustes({ team: false });
    expect(p.status, p.raw).toBe(200);
    expect(p.json.selfService).toEqual({ ai: true, mail: true, team: false, hosting: true, domains: true, transfers: false, transfersCom: false, files: false });
    const ping = await call('GET', '/api/portal/ping', { authorization: `Bearer ${portalKey}` });
    expect(ping.json.features.selfService).toEqual({ ai: true, mail: true, team: false, hosting: true, domains: true, transfers: false, transfersCom: false, files: false });
    expect(ping.json.features).toHaveProperty('login');
    await ajustes({ team: true });
  });

  it('valores no booleanos: 400', async () => {
    expect((await call('PUT', '/api/portal-admin/settings', adminS(), { selfService: { ai: 'no' } })).status).toBe(400);
  });
});

// ======================= (a) aislamiento =======================

describe('aislamiento entre cuentas', () => {
  it('quien no es propietario de la cuenta no pasa: otro propietario, un miembro, un administrador', async () => {
    for (const u of [ownerB, memberA, admin]) {
      for (const [m, path, body] of [
        ['GET', '/ai', undefined],
        ['POST', '/ai/keys', { name: 'x' }],
        ['POST', '/mail/mailboxes', { domainId: 'dom_a', localPart: 'x' }],
        ['GET', '/team', undefined],
        ['POST', '/team', { email: 'x@x.test' }],
      ] as const) {
        const r = await call(m, A(path), portal(u), body);
        expect(r.status, `${u.email} ${m} ${path}`).toBe(403);
        expect(r.json.code).toBe('forbidden');
      }
    }
    expect(mw.calls.length).toBe(0);
  });

  it('una clave de IA de otra cuenta: 404 y sigue activa', async () => {
    const keyB = nuevaClaveIa(wsB.id);
    const r = await call('DELETE', A(`/ai/keys/${keyB}`), portal(ownerA));
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('ai_key_not_found');
    expect(getWorkspaceApiKey(keyB)!.status).toBe('active');
  });

  it('un buzón de otra cuenta: 404 en cada operación y Mailway no recibe nada con su id', async () => {
    const ops: [Method, string, unknown][] = [
      ['POST', '/mail/mailboxes/mbx_b1/password', undefined],
      ['POST', '/mail/mailboxes/mbx_b1/suspend', undefined],
      ['POST', '/mail/mailboxes/mbx_b1/activate', undefined],
      ['POST', '/mail/mailboxes/mbx_b1/setup-link', undefined],
      ['DELETE', '/mail/mailboxes/mbx_b1', { confirm: 'bea@b.test' }],
    ];
    for (const [m, path, body] of ops) {
      const r = await call(m, A(path), portal(ownerA), body);
      expect(r.status, path).toBe(404);
      expect(r.json.code).toBe('mailbox_not_found');
    }
    expect(mw.calls.filter((c) => c.path.includes('mbx_b1'))).toEqual([]);
    expect(mw.mailboxes.some((x) => x.id === 'mbx_b1')).toBe(true);
  });

  it('un dominio o un alias de otra cuenta: 404', async () => {
    let r = await call('POST', A('/mail/mailboxes'), portal(ownerA), { domainId: 'dom_b', localPart: 'intruso' });
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('domain_not_found');
    r = await call('POST', A('/mail/aliases'), portal(ownerA), { domainId: 'dom_b', localPart: 'intruso', destinations: ['x@x.test'] });
    expect(r.json.code).toBe('domain_not_found');
    r = await call('DELETE', A('/mail/aliases/als_b'), portal(ownerA));
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('alias_not_found');
    expect(extra.aliases.some((a) => a.id === 'als_b')).toBe(true);
    expect(llamadasA('/api/mailboxes').length + llamadasA('/api/aliases').length).toBe(0);
  });

  it('un miembro de otra cuenta: 404 y no cambia', async () => {
    const antes = listUserProjectIds(memberB.id);
    for (const [m, path, body] of [
      ['PATCH', `/team/${memberB.id}`, { projectIds: [] }],
      ['DELETE', `/team/${memberB.id}`, undefined],
      ['POST', `/team/${memberB.id}/password-link`, undefined],
    ] as const) {
      const r = await call(m, A(path), portal(ownerA), body);
      expect(r.status, path).toBe(404);
      expect(r.json.code).toBe('member_not_found');
    }
    expect(getUser(memberB.id)).toBeTruthy();
    expect(listUserProjectIds(memberB.id)).toEqual(antes);
    expect(correo.enviados).toEqual([]);
  });

  it('el resumen de correo de A no trae nada de B', async () => {
    const r = await call('GET', A('/mail'), portal(ownerA));
    expect(r.status, r.raw).toBe(200);
    const txt = JSON.stringify(r.json);
    expect(txt).not.toContain('b.test');
    expect(r.json.aliases).toEqual([{ id: 'als_a', address: 'info@a.test', destinations: ['ana@a.test'] }]);
    expect(r.json.mailboxes[0]).toMatchObject({ id: 'mbx_a1', displayName: 'ana', email: 'ana@a.test' });
    expect(r.json.domains[0]).toEqual({ id: 'dom_a', domain: 'a.test', status: 'active', canCreate: true });
    expect(r.json.canManage).toBe(true);
    expect(r.json.limits).toMatchObject({ maxMailboxes: 10, maxDomains: 2, maxAliases: 10 });
    expect(r.json.usage).toMatchObject({ mailboxes: 1, domains: 1 });
  });

  it('en el panel, el propietario de A no toca el correo de B', async () => {
    const cookieA = await loginCookie('duena@a.test', 'secreto123');
    const h = { cookie: cookieA, ...SO };
    expect((await call('GET', `/api/workspaces/${wsB.id}/mail`, h)).status).toBe(403);
    expect((await call('POST', `/api/workspaces/${wsB.id}/mail/mailboxes`, h, { domainId: 'dom_b', localPart: 'x' })).status).toBe(403);
    const r = await call('POST', `/api/workspaces/${wsA.id}/mail/mailboxes/mbx_b1/suspend`, h);
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('mailbox_not_found');
    // Un miembro no gestiona el correo de su cuenta.
    const cookieM = await loginCookie('miembro@a.test', 'secreto123');
    expect((await call('GET', `/api/workspaces/${wsA.id}/mail`, { cookie: cookieM, ...SO })).status).toBe(403);
    // La actividad y la activación son solo de administración.
    expect((await call('GET', `/api/workspaces/${wsA.id}/mail/activity`, h)).status).toBe(403);
    expect((await call('POST', `/api/workspaces/${wsA.id}/mail/enable`, h, {})).status).toBe(403);
    expect(mw.calls.filter((c) => c.path.includes('mbx_b1'))).toEqual([]);
  });
});

// ======================= (b) secretos =======================

describe('secretos una sola vez', () => {
  it('la clave de IA solo sale al crearla; ni auditoría, ni lista, ni correo de aviso', async () => {
    const r = await call('POST', A('/ai/keys'), portal(ownerA), { name: 'Mi web' });
    expect(r.status, r.raw).toBe(201);
    expect(r.json.key).toMatch(/^skai_[0-9a-f]{48}$/);
    expect(r.json.apiKey).toMatchObject({ name: 'Mi web', status: 'active' });
    const secreto: string = r.json.key;
    expect(auditoria()).toContain('portal_ai_key_created');
    expect(auditoria()).not.toContain(secreto);
    const g = await call('GET', A('/ai'), portal(ownerA));
    expect(JSON.stringify(g.json)).not.toContain(secreto);
    expect(g.json.keys.some((k: Json) => k.name === 'Mi web')).toBe(true);
    // Aviso a los dos propietarios, sin el secreto.
    expect(correo.enviados.map((m) => m.to).sort()).toEqual(['duena@a.test', 'socio@a.test']);
    expect(correo.enviados[0].subject).toContain('Se ha creado una clave de IA');
    expect(JSON.stringify(correo.enviados)).not.toContain(secreto);
    // Revocar: idempotente y auditado.
    const d = await call('DELETE', A(`/ai/keys/${r.json.apiKey.id}`), portal(ownerA));
    expect(d.json).toEqual({ ok: true });
    expect(getWorkspaceApiKey(r.json.apiKey.id)!.status).toBe('revoked');
    expect((await call('DELETE', A(`/ai/keys/${r.json.apiKey.id}`), portal(ownerA))).status).toBe(200);
  });

  it('la contraseña de buzón solo sale al crearlo o cambiarla; nunca en la auditoría', async () => {
    const r = await call('POST', A('/mail/mailboxes'), portal(ownerA), { domainId: 'dom_a', localPart: 'Pedro', displayName: 'Pedro' });
    expect(r.status, r.raw).toBe(201);
    expect(r.json.mailbox).toMatchObject({ email: 'pedro@a.test', displayName: 'Pedro', status: 'active' });
    expect(r.json.password).toMatch(/^[A-Za-z0-9]{20}$/);
    // La que se envía a Mailway es la misma que se devuelve (la genera Skyway).
    const alta = mw.calls.find((c) => c.method === 'POST' && c.path === '/api/mailboxes');
    expect((alta!.body as Json).password).toBe(r.json.password);
    const p = await call('POST', A(`/mail/mailboxes/${r.json.mailbox.id}/password`), portal(ownerA));
    expect(p.status, p.raw).toBe(200);
    expect(p.json.password).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(p.json.password).not.toBe(r.json.password);
    const a = auditoria();
    expect(a).toContain('portal_mailbox_created');
    expect(a).toContain('portal_mailbox_password');
    expect(a).not.toContain(r.json.password);
    expect(a).not.toContain(p.json.password);
    const g = await call('GET', A('/mail'), portal(ownerA));
    expect(JSON.stringify(g.json)).not.toContain(p.json.password);
  });

  it('el enlace de configuración no va a la auditoría', async () => {
    const r = await call('POST', A('/mail/mailboxes/mbx_a1/setup-link'), portal(ownerA));
    expect(r.status, r.raw).toBe(200);
    expect(r.json.url).toContain('/conectar/');
    expect(auditoria()).not.toContain('tok-secreto');
  });
});

// ======================= (c) límites y autoservicio =======================

describe('límites y autoservicio', () => {
  it('IA: no activada, suspendida y tope de claves, con su motivo en la vista', async () => {
    updateWorkspaceAi(wsA.id, { ai_enabled: 0 });
    let r = await call('POST', A('/ai/keys'), portal(ownerA), { name: 'x' });
    expect([r.status, r.json.code]).toEqual([403, 'ai_not_enabled']);
    expect((await call('GET', A('/ai'), portal(ownerA))).json).toMatchObject({ enabled: false, canCreate: false, reason: 'not_enabled' });
    updateWorkspaceAi(wsA.id, { ai_enabled: 1 });

    updateWorkspace(wsA.id, { ai_suspended: 1 });
    r = await call('POST', A('/ai/keys'), portal(ownerA), { name: 'x' });
    expect([r.status, r.json.code]).toEqual([409, 'ai_suspended']);
    updateWorkspace(wsA.id, { ai_suspended: 0 });

    const vivas = (await call('GET', A('/ai'), portal(ownerA))).json.liveKeys;
    setAiAccountDefaults({ maxKeys: vivas + 1 });
    expect((await call('POST', A('/ai/keys'), portal(ownerA), { name: 'última' })).status).toBe(201);
    r = await call('POST', A('/ai/keys'), portal(ownerA), { name: 'sobra' });
    expect([r.status, r.json.code]).toEqual([409, 'ai_key_limit']);
    expect((await call('GET', A('/ai'), portal(ownerA))).json).toMatchObject({ canCreate: false, reason: 'limit', maxKeys: vivas + 1 });
    setAiAccountDefaults({ maxKeys: 100 });
  });

  it('IA: pulsar dos veces «Crear clave» deja una sola clave; revocada, el nombre vuelve a servir', async () => {
    const altas = () => listAudit({ limit: 500 }).filter((a) => a.action === 'portal_ai_key_created').length;
    const antes = altas();
    const dos = await Promise.all([1, 2].map(() => call('POST', A('/ai/keys'), portal(ownerA), { name: 'Doble pulsación' })));
    expect(dos.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(dos.find((r) => r.status === 409)!.json.code).toBe('ai_key_name');
    expect(altas()).toBe(antes + 1);

    // La repetida dice lo que pasa también cuando la primera era la última posible.
    const vivas = (await call('GET', A('/ai'), portal(ownerA))).json.liveKeys;
    setAiAccountDefaults({ maxKeys: vivas });
    expect((await call('POST', A('/ai/keys'), portal(ownerA), { name: ' doble PULSACIÓN ' })).json.code).toBe('ai_key_name');
    setAiAccountDefaults({ maxKeys: 100 });

    const id = dos.find((r) => r.status === 201)!.json.apiKey.id;
    expect((await call('DELETE', A(`/ai/keys/${id}`), portal(ownerA))).status).toBeLessThan(300);
    expect((await call('POST', A('/ai/keys'), portal(ownerA), { name: 'Doble pulsación' })).status).toBe(201);
  });

  it('equipo: tope de usuarios de la cuenta', async () => {
    updateWorkspace(wsA.id, { max_members: 3 });
    const r = await call('POST', A('/team'), portal(ownerA), { email: 'nuevo@a.test', projectIds: [] });
    expect([r.status, r.json.code]).toEqual([409, 'member_limit']);
    updateWorkspace(wsA.id, { max_members: 50 });
  });

  it('correo: el límite del plan de Mailway es 409 mail_limit', async () => {
    extra.fallo = { status: 400, code: 'plan_limit_reached' };
    const r = await call('POST', A('/mail/mailboxes'), portal(ownerA), { domainId: 'dom_a', localPart: 'otro' });
    expect([r.status, r.json.code]).toEqual([409, 'mail_limit']);
  });

  it('cada interruptor desactiva su área (403 self_service_disabled) sin tocar nada', async () => {
    await ajustes({ ai: false, mail: false, team: false });
    const casos: [Method, string, unknown][] = [
      ['POST', '/ai/keys', { name: 'x' }],
      ['POST', '/mail/mailboxes', { domainId: 'dom_a', localPart: 'x' }],
      ['POST', '/mail/mailboxes/mbx_a1/password', undefined],
      ['POST', '/mail/mailboxes/mbx_a1/suspend', undefined],
      ['POST', '/mail/mailboxes/mbx_a1/setup-link', undefined],
      ['DELETE', '/mail/mailboxes/mbx_a1', { confirm: 'ana@a.test' }],
      ['POST', '/mail/aliases', { domainId: 'dom_a', localPart: 'x', destinations: ['ana@a.test'] }],
      ['DELETE', '/mail/aliases/als_a', undefined],
      ['POST', '/team', { email: 'x@a.test' }],
      ['PATCH', `/team/${memberA.id}`, { projectIds: [] }],
      ['DELETE', `/team/${memberA.id}`, undefined],
      ['POST', `/team/${memberA.id}/password-link`, undefined],
    ];
    for (const [m, path, body] of casos) {
      const r = await call(m, A(path), portal(ownerA), body);
      expect(r.status, path).toBe(403);
      expect(r.json.code, path).toBe('self_service_disabled');
    }
    expect(mw.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(getUser(memberA.id)).toBeTruthy();
    // Las vistas lo dicen, y en el panel el propietario también queda en solo lectura.
    expect((await call('GET', A('/ai'), portal(ownerA))).json).toMatchObject({ selfService: false, canCreate: false, reason: 'disabled' });
    expect((await call('GET', A('/team'), portal(ownerA))).json.selfService).toBe(false);
    expect((await call('GET', A('/mail'), portal(ownerA))).json.canManage).toBe(false);
    const cookieA = await loginCookie('duena@a.test', 'secreto123');
    const p = await call('POST', `/api/workspaces/${wsA.id}/mail/mailboxes/mbx_a1/suspend`, { cookie: cookieA, ...SO });
    expect([p.status, p.json.code]).toEqual([403, 'self_service_disabled']);
    // Revocar una clave de IA sigue siendo posible.
    const k = nuevaClaveIa(wsA.id);
    expect((await call('DELETE', A(`/ai/keys/${k}`), portal(ownerA))).status).toBe(200);
    await ajustes({ ai: true, mail: true, team: true });
  });

  it('cada interruptor por separado', async () => {
    await ajustes({ mail: false });
    expect((await call('POST', A('/ai/keys'), portal(ownerA), { name: 'sí' })).status).toBe(201);
    expect((await call('POST', A('/mail/mailboxes/mbx_a1/suspend'), portal(ownerA))).json.code).toBe('self_service_disabled');
    await ajustes({ mail: true, ai: false });
    expect((await call('POST', A('/ai/keys'), portal(ownerA), { name: 'no' })).json.code).toBe('self_service_disabled');
    expect((await call('POST', A('/mail/mailboxes/mbx_a1/suspend'), portal(ownerA))).status).toBe(200);
    expect((await call('POST', A('/mail/mailboxes/mbx_a1/activate'), portal(ownerA))).json.mailbox.status).toBe('active');
    await ajustes({ ai: true });
  });
});

// ======================= (d) errores de Mailway =======================

describe('traducción de errores de Mailway', () => {
  const casos: [number, string, number, string][] = [
    [400, 'plan_limit_reached', 409, 'mail_limit'],
    [409, 'mailbox_exists', 409, 'mail_exists'],
    [409, 'alias_exists', 409, 'mail_exists'],
    [409, 'domain_ownership_pending', 409, 'mail_domain_not_ready'],
    [409, 'domain_migrating', 409, 'mail_domain_not_ready'],
    [400, 'reserved_address', 409, 'mail_reserved'],
    [400, 'client_suspended', 409, 'mail_suspended'],
    [409, 'client_suspended', 409, 'mail_suspended'],
    [503, 'engine_maintenance', 503, 'mail_maintenance'],
    [400, 'invalid_local_part', 400, 'validation'],
    [500, 'internal', 502, 'mail_unavailable'],
    [502, 'engine_error', 502, 'mail_unavailable'],
  ];
  for (const [st, code, esperado, codigo] of casos) {
    it(`${st} ${code} → ${esperado} ${codigo}`, async () => {
      extra.fallo = { status: st, code };
      const r = await call('POST', A('/mail/mailboxes'), portal(ownerA), { domainId: 'dom_a', localPart: 'prueba' });
      expect([r.status, r.json.code]).toEqual([esperado, codigo]);
      expect(r.json.error).toBeTruthy();
    });
  }

  it('Mailway no responde: 502 mail_unavailable en las escrituras y en la vista (no «sin correo»)', async () => {
    mw.down = true;
    const r = await call('POST', A('/mail/mailboxes'), portal(ownerA), { domainId: 'dom_a', localPart: 'x' });
    expect([r.status, r.json.code]).toEqual([502, 'mail_unavailable']);
    // Antes respondía 200 { enabled: false }: «sin correo» solo cuando Mailway lo dice.
    const g = await call('GET', A('/mail'), portal(ownerA));
    expect([g.status, g.json.code]).toEqual([502, 'mail_unavailable']);
  });

  it('una cuenta sin cliente de correo: 404 mail_not_enabled', async () => {
    const wsC = createWorkspaceRow('Cliente C');
    const ownerC = createUser('duena@c.test', hashPassword('secreto123'), 'owner', wsC.id);
    const r = await call('POST', `/api/portal/accounts/${wsC.id}/mail/mailboxes`, portal(ownerC), { domainId: 'dom_a', localPart: 'x' });
    expect([r.status, r.json.code]).toEqual([404, 'mail_not_enabled']);
  });

  it('cuerpo no válido: 400 validation sin llamar a Mailway', async () => {
    const r = await call('POST', A('/mail/mailboxes'), portal(ownerA), { domainId: 'dom_a', localPart: '-mal' });
    expect([r.status, r.json.code]).toEqual([400, 'validation']);
    expect(r.json.errors.localPart).toBeTruthy();
    expect(mw.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });
});

// ======================= (e) baja de buzón y alias =======================

describe('baja de buzón y alias', () => {
  it('sin la dirección exacta no se borra', async () => {
    for (const confirm of ['', 'ANA@a.test', 'ana', ' ana@a.test']) {
      const r = await call('DELETE', A('/mail/mailboxes/mbx_a1'), portal(ownerA), { confirm });
      expect([r.status, r.json.code], confirm).toEqual([400, 'confirm_mismatch']);
    }
    const sin = await call('DELETE', A('/mail/mailboxes/mbx_a1'), portal(ownerA), {});
    expect(sin.status).toBe(400);
    expect(mw.calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(mw.mailboxes.some((x) => x.id === 'mbx_a1')).toBe(true);
  });

  it('con la dirección exacta se borra y se audita', async () => {
    const alta = await call('POST', A('/mail/mailboxes'), portal(ownerA), { domainId: 'dom_a', localPart: 'temporal' });
    const id = alta.json.mailbox.id;
    const r = await call('DELETE', A(`/mail/mailboxes/${id}`), portal(ownerA), { confirm: 'temporal@a.test' });
    expect(r.status, r.raw).toBe(200);
    expect(mw.mailboxes.some((x) => x.id === id)).toBe(false);
    expect(auditoria()).toContain('portal_mailbox_deleted');
    // La caché se invalida: la vista ya no lo trae.
    expect(JSON.stringify((await call('GET', A('/mail'), portal(ownerA))).json)).not.toContain('temporal@a.test');
  });

  it('alias: crear y eliminar', async () => {
    const r = await call('POST', A('/mail/aliases'), portal(ownerA), { domainId: 'dom_a', localPart: 'ventas', destinations: ['ana@a.test', 'fuera@gmail.test'] });
    expect(r.status, r.raw).toBe(201);
    expect(r.json.alias).toMatchObject({ address: 'ventas@a.test', destinations: ['ana@a.test', 'fuera@gmail.test'] });
    const d = await call('DELETE', A(`/mail/aliases/${r.json.alias.id}`), portal(ownerA));
    expect(d.json).toEqual({ ok: true });
    expect(extra.aliases.some((a) => a.id === r.json.alias.id)).toBe(false);
  });
});

// ======================= (g) equipo =======================

describe('equipo', () => {
  it('lista las personas con acceso y marca quién eres', async () => {
    const r = await call('GET', A('/team'), portal(ownerA));
    expect(r.status).toBe(200);
    expect(r.json.selfService).toBe(true);
    expect(r.json.projects).toEqual([{ id: projA.id, name: 'Web A' }]);
    const yo = r.json.members.find((m: Json) => m.id === ownerA.id);
    expect(yo).toMatchObject({ role: 'owner', isYou: true });
    expect(r.json.members.map((m: Json) => m.email)).not.toContain('miembro@b.test');
  });

  it('no puede quitarse a sí mismo ni a otro propietario, ni cambiarlos', async () => {
    for (const u of [ownerA, owner2A]) {
      const d = await call('DELETE', A(`/team/${u.id}`), portal(ownerA));
      expect([d.status, d.json.code]).toEqual([403, 'forbidden']);
      const p = await call('PATCH', A(`/team/${u.id}`), portal(ownerA), { projectIds: [projA.id] });
      expect([p.status, p.json.code]).toEqual([403, 'forbidden']);
    }
    expect(getUser(ownerA.id)).toBeTruthy();
    expect(getUser(owner2A.id)!.role).toBe('owner');
    // Un enlace a otro propietario tampoco.
    const l = await call('POST', A(`/team/${owner2A.id}/password-link`), portal(ownerA));
    expect([l.status, l.json.code]).toEqual([403, 'forbidden']);
  });

  it('añadir: crea un miembro (nunca propietario) con sus proyectos y le invita', async () => {
    const r = await call('POST', A('/team'), portal(ownerA), { email: 'Nueva@A.test', projectIds: [projA.id] });
    expect(r.status, r.raw).toBe(201);
    expect(r.json.inviteSent).toBe(true);
    expect(r.json.member).toMatchObject({ email: 'nueva@a.test', role: 'member', projects: [{ id: projA.id, name: 'Web A' }] });
    expect(getUser(r.json.member.id)!.role).toBe('member');
    const inv = correo.enviados.find((m) => m.to === 'nueva@a.test')!;
    expect(inv.action!.url).toMatch(new RegExp(`^https://${PANEL}/crear-contrasena\\?t=[0-9a-f]{64}$`));
    // Ni el token ni la URL en la respuesta ni en la auditoría.
    const token = inv.action!.url.split('t=')[1];
    expect(r.raw).not.toContain(token);
    expect(auditoria()).not.toContain(token);
    // Repetido: 409 email_in_use. Proyecto de otra cuenta: 400.
    expect((await call('POST', A('/team'), portal(ownerA), { email: 'nueva@a.test' })).json.code).toBe('email_in_use');
    const otro = await call('POST', A('/team'), portal(ownerA), { email: 'x@a.test', projectIds: [projB.id] });
    expect([otro.status, otro.json.code]).toEqual([400, 'validation']);
    // Cambiar proyectos y quitar.
    const p = await call('PATCH', A(`/team/${r.json.member.id}`), portal(ownerA), { projectIds: [] });
    expect(p.json.member.projects).toEqual([]);
    const d = await call('DELETE', A(`/team/${r.json.member.id}`), portal(ownerA));
    expect(d.json).toEqual({ ok: true });
    expect(getUser(r.json.member.id)).toBeUndefined();
  });

  it('sin la dirección del panel no se da de alta a nadie (409 panel_url_missing)', async () => {
    delete process.env.SKYWAY_DOMAIN;
    const r = await call('POST', A('/team'), portal(ownerA), { email: 'sinurl@a.test' });
    process.env.SKYWAY_DOMAIN = PANEL;
    expect([r.status, r.json.code]).toEqual([409, 'panel_url_missing']);
  });
});

// ======================= (f) enlaces de contraseña =======================

describe('enlaces de contraseña', () => {
  const ultimoToken = (to: string) => {
    const m = [...correo.enviados].reverse().find((x) => x.to === to);
    return m?.action?.url.split('t=')[1] ?? '';
  };

  it('un solo uso; al canjear se cierran sesiones y se revocan tokens', async () => {
    const victima = createUser('enlace@a.test', hashPassword('anterior123'), 'member', wsA.id);
    const bearer = bearerFor(victima);
    const cookie = await loginCookie('enlace@a.test', 'anterior123');
    expect((await call('GET', '/api/auth/me', bearer)).json.user?.id).toBe(victima.id);

    const r = await call('POST', A(`/team/${victima.id}/password-link`), portal(ownerA));
    expect(r.json).toEqual({ ok: true, sent: true });
    const token = ultimoToken('enlace@a.test');
    const g = await call('GET', `/api/auth/password-link/${token}`, {});
    expect(g.json).toEqual({ valid: true, email: 'enlace@a.test', purpose: 'reset' });

    const corta = await call('POST', `/api/auth/password-link/${token}`, {}, { password: 'corta' });
    expect([corta.status, corta.json.code]).toEqual([400, 'validation']);
    const ok = await call('POST', `/api/auth/password-link/${token}`, {}, { password: 'nueva-clave-123' });
    expect(ok.json).toEqual({ ok: true });
    expect((await call('GET', '/api/auth/me', bearer)).json.user).toBeNull();
    expect((await call('GET', '/api/auth/me', { cookie, ...SO })).json.user).toBeNull();
    await loginCookie('enlace@a.test', 'nueva-clave-123');

    const otra = await call('POST', `/api/auth/password-link/${token}`, {}, { password: 'otra-clave-123' });
    expect([otra.status, otra.json.code]).toEqual([404, 'invalid_link']);
    expect((await call('GET', `/api/auth/password-link/${token}`, {})).status).toBe(404);
    expect(auditoria()).not.toContain(token);
  });

  it('pedir uno nuevo anula el anterior', async () => {
    await call('POST', A(`/team/${memberA.id}/password-link`), portal(ownerA));
    const primero = ultimoToken('miembro@a.test');
    await call('POST', A(`/team/${memberA.id}/password-link`), portal(ownerA));
    const segundo = ultimoToken('miembro@a.test');
    expect(primero).not.toBe(segundo);
    expect(lookupPasswordLink(primero)).toBeNull();
    expect(lookupPasswordLink(segundo)).not.toBeNull();
  });

  it('caducidad: 2 h el restablecimiento, 72 h la invitación', () => {
    const r = createPasswordLink(memberA, 'reset', null);
    const inv = createPasswordLink(memberB, 'invite', null);
    const t = r.url.split('t=')[1];
    const ti = inv.url.split('t=')[1];
    const ahora = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(ahora + 2 * 3_600_000 + 1000);
    expect(lookupPasswordLink(t)).toBeNull();
    expect(lookupPasswordLink(ti)).not.toBeNull();
    spy.mockReturnValue(ahora + 72 * 3_600_000 + 1000);
    expect(lookupPasswordLink(ti)).toBeNull();
    spy.mockRestore();
  });

  it('nunca para un administrador', async () => {
    expect(() => createPasswordLink(admin, 'reset', null)).toThrow(PasswordLinkError);
    const r = await call('POST', `/api/users/${admin.id}/password-link`, adminS());
    expect([r.status, r.json.code]).toEqual([403, 'forbidden']);
    expect(correo.enviados).toEqual([]);
  });

  it('para uno mismo (también sin autoservicio del equipo) y desde el panel', async () => {
    await ajustes({ team: false });
    const r = await call('POST', A(`/team/${ownerA.id}/password-link`), portal(ownerA));
    expect(r.json).toEqual({ ok: true, sent: true });
    await ajustes({ team: true });
    const u = await call('POST', `/api/users/${memberB.id}/password-link`, adminS());
    expect(u.json).toEqual({ ok: true, sent: true });
    const cookieA = await loginCookie('duena@a.test', 'secreto123');
    const w = await call('POST', `/api/workspaces/${wsA.id}/members/${memberA.id}/password-link`, { cookie: cookieA, ...SO });
    expect(w.json).toEqual({ ok: true, sent: true });
    const ajeno = await call('POST', `/api/workspaces/${wsA.id}/members/${memberB.id}/password-link`, { cookie: cookieA, ...SO });
    expect([ajeno.status, ajeno.json.code]).toEqual([404, 'member_not_found']);
    const otroOwner = await call('POST', `/api/workspaces/${wsA.id}/members/${owner2A.id}/password-link`, { cookie: cookieA, ...SO });
    expect([otroOwner.status, otroOwner.json.code]).toEqual([403, 'forbidden']);
  });

  it('sin correo configurado: no se crea el enlace (sent: false)', async () => {
    correo.smtp = false;
    const r = await call('POST', A(`/team/${memberA.id}/password-link`), portal(ownerA));
    expect(r.json).toEqual({ ok: true, sent: false });
  });

  it('sin enumeración: la misma respuesta para cualquier enlace que no vale', async () => {
    const respuestas = [];
    for (const t of ['x', 'a'.repeat(64), randomToken(32), `${randomToken(32)}ZZ`]) {
      const r = await call('GET', `/api/auth/password-link/${t}`, {});
      respuestas.push([r.status, r.json]);
      const p = await call('POST', `/api/auth/password-link/${t}`, {}, { password: 'una-clave-larga' });
      respuestas.push([p.status, p.json]);
    }
    for (const r of respuestas) expect(r).toEqual([404, { error: 'El enlace no es válido o ha caducado. Solicita uno nuevo.', code: 'invalid_link' }]);
  });

  it('límite de peticiones por IP en las rutas públicas', async () => {
    let ultimo = 0;
    for (let i = 0; i < 25; i++) ultimo = (await call('GET', `/api/auth/password-link/${randomToken(32)}`, {})).status;
    expect(ultimo).toBe(429);
  });
});

// ======================= (h) desgloses de IA =======================

describe('desgloses de consumo de IA', () => {
  let wsI: WorkspaceRow;
  let ownerI: UserRow;
  beforeAll(() => {
    wsI = createWorkspaceRow('Cliente IA');
    ownerI = createUser('duena@ia.test', hashPassword('secreto123'), 'owner', wsI.id);
    updateWorkspaceAi(wsI.id, { ai_enabled: 1 });
    const k1 = nuevaClaveIa(wsI.id, 'web');
    const k2 = nuevaClaveIa(wsI.id, 'bot');
    const base = Date.now();
    let n = 0;
    // Importes con fracciones de céntimo: redondear cada fila por separado no cuadraría.
    for (const [key, horasAtras, sale, cost] of [
      [k1, 0, 1_400_000, 700_000],
      [k1, 0, 1_400_000, 700_000],
      [k2, 1, 2_333_333, 1_111_111],
      [k2, 30, 999_999, 333_333],
      [k1, 30, 1_666_667, 555_555],
      [null, 2, 1_500_001, 250_000],
    ] as const) {
      recordAiUsageEvent({
        idempotencyKey: `prueba:${n++}`,
        workspaceId: wsI.id,
        keyId: key,
        provider: 'gemini',
        model: n % 2 ? 'gemini-a' : 'gemini-b',
        billing: 'cost_plus',  incluida: false,
        currency: 'EUR',
        tokensIn: 10,
        tokensCacheRead: 0,
        tokensCacheWrite5m: 0,
        tokensCacheWrite1h: 0,
        tokensOut: 5,
        costMicros: cost,
        saleMicros: sale,
        estimated: false,
        ts: base - horasAtras * 3_600_000,
      });
    }
  });

  it('panel (administración): por clave y por día suman el total, con coste y venta', async () => {
    const r = await call('GET', `/api/workspaces/${wsI.id}/ai/usage?from=0`, adminS());
    expect(r.status, r.raw).toBe(200);
    const suma = (xs: Json[], k: string) => xs.reduce((s, x) => s + x[k], 0);
    expect(suma(r.json.byKey, 'saleCents')).toBe(r.json.totals.saleCents);
    expect(suma(r.json.byKey, 'costCents')).toBe(r.json.totals.costCents);
    expect(suma(r.json.byDay, 'saleCents')).toBe(r.json.totals.saleCents);
    expect(suma(r.json.byDay, 'costCents')).toBe(r.json.totals.costCents);
    expect(suma(r.json.byKey, 'requests')).toBe(6);
    expect(r.json.byKey.map((k: Json) => k.name).sort()).toEqual(['Sin clave', 'bot', 'web']);
    expect(r.json.byDay[0].day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('panel (propietario): solo venta, sin costes', async () => {
    const cookie = await loginCookie('duena@ia.test', 'secreto123');
    const r = await call('GET', `/api/workspaces/${wsI.id}/ai/usage?from=0`, { cookie, ...SO });
    expect(r.status, r.raw).toBe(200);
    expect(r.raw).not.toMatch(/costCents|cost_micros/);
    expect(r.json.byKey.reduce((s: number, k: Json) => s + k.saleCents, 0)).toBe(r.json.totals.saleCents);
  });

  it('portal: por clave y por día suman el gasto del ciclo; sin costes', async () => {
    const r = await call('GET', `/api/portal/accounts/${wsI.id}/ai`, portal(ownerI));
    expect(r.status, r.raw).toBe(200);
    expect(r.raw).not.toMatch(/cost/i);
    const { spendCentsCycle, byKey, byDay, byModel } = r.json;
    expect(byKey.reduce((s: number, k: Json) => s + k.cents, 0)).toBe(spendCentsCycle);
    expect(byDay.reduce((s: number, d: Json) => s + d.cents, 0)).toBe(spendCentsCycle);
    expect(byModel.reduce((s: number, m: Json) => s + m.cents, 0)).toBe(spendCentsCycle);
    expect(r.json.endpoints).toEqual({ gemini: null, openai: null, anthropic: null });
    expect(r.json).toMatchObject({ enabled: true, selfService: true, canCreate: true });
  });
});

// ======================= panel: activar y actividad =======================

describe('correo de la cuenta en el panel', () => {
  it('administración: crear buzón exige sesión de navegador (no un token)', async () => {
    const tok = bearerFor(admin);
    const r = await call('POST', `/api/workspaces/${wsA.id}/mail/mailboxes`, tok, { domainId: 'dom_a', localPart: 'conToken' });
    expect(r.status).toBe(403);
    const ok = await call('POST', `/api/workspaces/${wsA.id}/mail/mailboxes`, adminS(), { domainId: 'dom_a', localPart: 'panel' });
    expect(ok.status, ok.raw).toBe(201);
    expect(ok.json.password).toMatch(/^[A-Za-z0-9]{20}$/);
    expect(auditoria()).not.toContain(ok.json.password);
  });

  it('activar el correo de una cuenta (idempotente)', async () => {
    const wsD = createWorkspaceRow('Cliente D');
    const r = await call('POST', `/api/workspaces/${wsD.id}/mail/enable`, adminS(), { planId: 'pln_2' });
    expect(r.status, r.raw).toBe(200);
    expect(r.json.created).toBe(true);
    const c = mw.clients.find((x) => x.externalRef === workspaceExternalRef(wsD.id))!;
    expect(c.planId).toBe('pln_2');
    const again = await call('POST', `/api/workspaces/${wsD.id}/mail/enable`, adminS(), {});
    expect(again.json).toMatchObject({ created: false, clientId: c.id });
  });

  it('actividad de Mailway de la cuenta; 502 si no responde', async () => {
    extra.auditoria = [
      { id: 1, clientId: 'cli_a', action: 'mailbox.created', detail: { email: 'ana@a.test', id: 'mbx_a1' }, createdAt: 123, actor: { name: 'Ana', email: null } },
      { id: 2, clientId: 'cli_b', action: 'mailbox.created', detail: { email: 'bea@b.test' }, createdAt: 124, actor: null },
    ];
    const r = await call('GET', `/api/workspaces/${wsA.id}/mail/activity?limit=10`, adminS());
    expect(r.status, r.raw).toBe(200);
    // Un Mailway anterior no envía el nombre de la acción.
    expect(r.json.entries).toEqual([{ id: '1', ts: 123, action: 'mailbox.created', label: null, actor: 'Ana', detail: 'ana@a.test' }]);
    Object.assign(extra.auditoria[0], { label: 'Buzón creado' });
    const conNombre = await call('GET', `/api/workspaces/${wsA.id}/mail/activity?limit=10`, adminS());
    expect(conNombre.json.entries[0].label).toBe('Buzón creado');
    mw.down = true;
    const caido = await call('GET', `/api/workspaces/${wsA.id}/mail/activity`, adminS());
    expect([caido.status, caido.json.code]).toEqual([502, 'mail_unavailable']);
  });
});
