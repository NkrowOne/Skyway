/**
 * Aislamiento entre clientes y protección del operador (auditoría de
 * seguridad, docs/AUDITORIA.md §1, 20–26): credenciales globales de GitHub,
 * puerto del host, ingesta de consumo, revocación al restablecer contraseñas,
 * notas internas y comparticiones de red al cambiar de cuenta.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import {
  closeDb,
  createInvoice,
  createProject,
  createService,
  createUser,
  createWorkspaceRow,
  getProject,
  getService,
  initDb,
  insertApiToken,
  insertPasskey,
  listApiTokens,
  listPasskeys,
  listServiceShares,
  setServiceShares,
  setSetting,
  setUserProjects,
  upsertGithubInstallation,
  updateWorkspace,
} from '../src/db';
import { resolveGitAuth } from '../src/github/resolve';
import type { GitConfig, ProjectRow, UserRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const TOKEN_GLOBAL = 'ghp_token_global_del_operador';

let app: FastifyInstance;
let adminCookie = '';
const admin = () => ({ cookie: adminCookie, ...SAME_ORIGIN });
const cookieDe = (u: UserRow) => ({ cookie: `skyway_token=${signToken(u.id)}`, ...SAME_ORIGIN });

let wsId = '';
let proj: ProjectRow;
let propio: ProjectRow;
let owner: UserRow;
let member: UserRow;
let ownerApi: Record<string, string>;
let instalacionGlobal = '';
/** Cabecera Authorization de cada petición a la API de GitHub. */
const autorizaciones: (string | null)[] = [];

function tokenPara(user: UserRow): Record<string, string> {
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: user.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secret}` };
}

function llavePara(user: UserRow): void {
  insertPasskey({
    user_id: user.id,
    credential_id: randomToken(16),
    public_key: randomToken(32),
    counter: 0,
    transports: null,
    device_type: 'singleDevice',
    backed_up: 0,
    rp_id: 'localhost',
    name: 'Llave',
  });
}

async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, headers: Record<string, string>, body?: unknown) {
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
  return { status: r.statusCode, body: parsed, raw: r.body };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  initDb();
  // GitHub de mentira: todo repositorio «no existe», y se apunta con qué credencial se preguntó.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
      autorizaciones.push(init?.headers?.Authorization ?? init?.headers?.authorization ?? null);
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }),
  );
  app = buildApp();
  await app.ready();
  const setup = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    payload: { email: 'admin@example.com', password: 'contraseña1' },
    headers: SAME_ORIGIN,
  });
  expect(setup.statusCode, setup.body).toBe(200);
  adminCookie = String(setup.headers['set-cookie']).split(';')[0];
  setSetting('githubToken', TOKEN_GLOBAL);

  const ws = createWorkspaceRow('Cliente', { cpu_cores: 64, memory_mb: 131072, max_services: 100, max_projects: 10, notes: 'Paga tarde; no renovar descuento' });
  wsId = ws.id;
  updateWorkspace(ws.id, { dunning_exempt: 1 });
  proj = createProject('Web del cliente', 'web-cliente', null, ws.id);
  propio = createProject('Del operador', 'del-operador');
  owner = createUser('owner@example.com', hashPassword('contraseña1'), 'owner', ws.id);
  member = createUser('member@example.com', hashPassword('contraseña1'), 'member', ws.id);
  setUserProjects(member.id, [proj.id]);
  ownerApi = tokenPara(owner);
  instalacionGlobal = upsertGithubInstallation({
    installation_id: 4242,
    account_login: 'operador',
    account_type: 'Organization',
    repo_selection: 'all',
    project_id: null,
    created_by: 'admin',
    suspended: false,
  }).id;
});

afterAll(async () => {
  await sleep(200);
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});

async function altaGit(headers: Record<string, string>, projectId: string, extra: Record<string, unknown> = {}) {
  return call('POST', `/api/projects/${projectId}/services`, headers, {
    type: 'git',
    name: `web-${randomToken(4).toLowerCase()}`,
    repoUrl: 'https://github.com/operador/privado',
    branch: 'main',
    autoDeploy: false,
    deploy: false,
    ...extra,
  });
}

describe('credenciales globales de GitHub', () => {
  it('el propietario no clona con el token global un repositorio que pone él', async () => {
    const r = await altaGit(ownerApi, proj.id);
    expect(r.status, r.raw).toBe(201);
    const svc = getService(r.body.service.id)!;
    expect((svc.config as GitConfig).origenAdmin).toBeUndefined();
    const auth = await resolveGitAuth(getProject(proj.id)!, svc.config as GitConfig, { touch: false });
    expect(auth).toMatchObject({ token: null, source: 'none' });
  });

  it('lo que configura el administrador en la cuenta del cliente sigue clonando con el token global', async () => {
    const r = await altaGit(admin(), proj.id);
    expect(r.status, r.raw).toBe(201);
    const id = r.body.service.id as string;
    expect((getService(id)!.config as GitConfig).origenAdmin).toBe(true);
    let auth = await resolveGitAuth(getProject(proj.id)!, getService(id)!.config as GitConfig, { touch: false });
    expect(auth).toMatchObject({ token: TOKEN_GLOBAL, source: 'global' });

    // El propietario cambia la rama: el repositorio es el mismo y la marca sigue.
    let p = await call('PATCH', `/api/services/${id}`, ownerApi, { config: { branch: 'produccion', repoUrl: 'https://github.com/operador/privado' } });
    expect(p.status, p.raw).toBe(200);
    expect((getService(id)!.config as GitConfig).origenAdmin).toBe(true);

    // Cambia el repositorio: deja de clonar con las credenciales del operador.
    p = await call('PATCH', `/api/services/${id}`, ownerApi, { config: { repoUrl: 'https://github.com/operador/otro-privado' } });
    expect(p.status, p.raw).toBe(200);
    expect((getService(id)!.config as GitConfig).origenAdmin).toBeUndefined();
    auth = await resolveGitAuth(getProject(proj.id)!, getService(id)!.config as GitConfig, { touch: false });
    expect(auth.token).toBeNull();

    // Y el cuerpo no puede volver a ponerla.
    p = await call('PATCH', `/api/services/${id}`, ownerApi, { config: { origenAdmin: true } });
    expect((getService(id)!.config as GitConfig).origenAdmin).toBeUndefined();
  });

  it('en un proyecto que no es de ninguna cuenta se sigue usando el token global', async () => {
    const svc = createService(propio.id, 'web', 'web', 'git', { repoUrl: 'https://github.com/operador/web', branch: 'main', port: 3000, domains: [], webhookSecret: 'x' });
    const auth = await resolveGitAuth(propio, svc.config as GitConfig, { touch: false });
    expect(auth.token).toBe(TOKEN_GLOBAL);
  });

  it('el propietario no usa las instalaciones globales de la App', async () => {
    const r = await altaGit(ownerApi, proj.id, { githubInstallationId: instalacionGlobal });
    expect(r.status).toBe(403);
    expect((await call('GET', `/api/github/installations/${instalacionGlobal}/repos?projectId=${proj.id}`, ownerApi)).status).toBe(403);
    expect((await call('GET', `/api/github/installations/${instalacionGlobal}/repos`, ownerApi)).status).toBe(403);
    const listado = await call('GET', `/api/projects/${proj.id}/github/installations`, ownerApi);
    expect(listado.body.installations).toEqual([]);
    const conectores = await call('GET', `/api/projects/${proj.id}/connectors`, ownerApi);
    expect(conectores.body.hasGlobalToken).toBe(false);
    // El administrador sí la ve desde el mismo proyecto.
    const delAdmin = await call('GET', `/api/projects/${proj.id}/github/installations`, admin());
    expect(delAdmin.body.installations.map((i: Json) => i.id)).toEqual([instalacionGlobal]);
  });

  it('la comprobación de un repositorio escrito a mano no usa el token global para el propietario', async () => {
    autorizaciones.length = 0;
    const r = await call('GET', `/api/projects/${proj.id}/github/lookup?repo=operador/privado`, ownerApi);
    expect(r.status).toBe(404);
    expect(autorizaciones.length).toBeGreaterThan(0);
    expect(autorizaciones.some((a) => a?.includes(TOKEN_GLOBAL))).toBe(false);

    autorizaciones.length = 0;
    expect((await call('GET', `/api/projects/${proj.id}/github/lookup?repo=operador/privado`, admin())).status).toBe(404);
    expect(autorizaciones.some((a) => a?.includes(TOKEN_GLOBAL))).toBe(true);
  });

  it('los servicios de repositorio anteriores quedan como fijados por un administrador', async () => {
    const viejo = createService(proj.id, 'antiguo', 'antiguo', 'git', {
      repoUrl: 'https://github.com/operador/antiguo',
      branch: 'main',
      port: 3000,
      domains: [],
      webhookSecret: 'x',
    });
    setSetting('migrations:git_origen_admin_v1', null);
    // Un reinicio del panel con la base de datos de la versión anterior.
    closeDb();
    initDb();
    expect((getService(viejo.id)!.config as GitConfig).origenAdmin).toBe(true);
  });
});

describe('puerto del host', () => {
  it('solo un administrador lo fija; el propietario conserva el que hubiera', async () => {
    const r = await call('POST', `/api/projects/${proj.id}/services`, ownerApi, { type: 'image', name: 'smtp', image: 'nginx:1.27.0' });
    expect(r.status, r.raw).toBe(201);
    const id = r.body.service.id as string;

    let p = await call('PATCH', `/api/services/${id}`, ownerApi, { config: { hostPort: 25 } });
    expect(p.status).toBe(403);
    expect((getService(id)!.config as { hostPort?: number | null }).hostPort ?? null).toBeNull();

    // Ajustes reenvía el puerto al guardar cualquier cosa: el mismo valor no molesta.
    p = await call('PATCH', `/api/services/${id}`, ownerApi, { config: { hostPort: null, healthcheckPath: '/salud' } });
    expect(p.status, p.raw).toBe(200);

    p = await call('PATCH', `/api/services/${id}`, admin(), { config: { hostPort: 8081 } });
    expect(p.status, p.raw).toBe(200);
    p = await call('PATCH', `/api/services/${id}`, ownerApi, { config: { hostPort: 8081, healthcheckPath: '/' } });
    expect(p.status, p.raw).toBe(200);
    expect((getService(id)!.config as { hostPort?: number | null }).hostPort).toBe(8081);
    p = await call('PATCH', `/api/services/${id}`, ownerApi, { config: { hostPort: null } });
    expect(p.status).toBe(403);
    expect((getService(id)!.config as { hostPort?: number | null }).hostPort).toBe(8081);
  });
});

describe('ingesta de consumo', () => {
  const evento = (n: number, metadata?: Record<string, unknown>) => ({
    idempotencyKey: `evento-${n}-${randomToken(6)}`,
    subjectType: 'workspace',
    subjectId: wsId,
    meter: 'unit',
    quantity: 1,
    ...(metadata ? { metadata } : {}),
  });

  it('metadata de más de 2048 bytes se rechaza', async () => {
    expect((await call('POST', '/api/usage', ownerApi, evento(0, { nota: 'x'.repeat(1990) }))).status).toBe(200);
    const r = await call('POST', '/api/usage', ownerApi, evento(1, { nota: 'x'.repeat(5000) }));
    expect(r.status).toBe(400);
  });

  it('cada cuenta tiene un límite de eventos por minuto', async () => {
    let ultimo = 200;
    let aceptados = 1; // el de la prueba anterior
    for (let i = 0; i < 320 && ultimo === 200; i++) {
      ultimo = (await call('POST', '/api/usage', ownerApi, evento(100 + i))).status;
      if (ultimo === 200) aceptados++;
    }
    expect(ultimo).toBe(429);
    expect(aceptados).toBe(300);
    // El administrador no cuenta para ese cupo.
    expect((await call('POST', '/api/usage', admin(), evento(999))).status).toBe(200);
  });
});

describe('restablecer la contraseña revoca tokens y llaves', () => {
  it('cuando el propietario la restablece a un miembro', async () => {
    const m = createUser('m1@example.com', hashPassword('contraseña1'), 'member', wsId);
    tokenPara(m);
    llavePara(m);
    const r = await call('PATCH', `/api/workspaces/${wsId}/members/${m.id}`, cookieDe(owner), { password: 'otra-contraseña' });
    expect(r.status, r.raw).toBe(200);
    expect(listApiTokens(m.id)).toHaveLength(0);
    expect(listPasskeys(m.id)).toHaveLength(0);
  });

  it('cuando el administrador la restablece desde Usuarios, pero no la suya propia', async () => {
    const m = createUser('m2@example.com', hashPassword('contraseña1'), 'member', null);
    tokenPara(m);
    llavePara(m);
    let r = await call('PATCH', `/api/users/${m.id}`, admin(), { password: 'otra-contraseña' });
    expect(r.status, r.raw).toBe(200);
    expect(listApiTokens(m.id)).toHaveLength(0);
    expect(listPasskeys(m.id)).toHaveLength(0);

    const me = (await call('GET', '/api/auth/me', admin())).body.user as UserRow;
    tokenPara(me);
    r = await call('PATCH', `/api/users/${me.id}`, admin(), { password: 'contraseña-nueva' });
    expect(r.status, r.raw).toBe(200);
    adminCookie = String((await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@example.com', password: 'contraseña-nueva' }, headers: SAME_ORIGIN })).headers['set-cookie']).split(';')[0];
    expect(listApiTokens(me.id).length).toBeGreaterThan(0);
  });

  it('quien cambia la suya decide si revocar también tokens y llaves', async () => {
    const u = createUser('m3@example.com', hashPassword('contraseña1'), 'member', wsId);
    tokenPara(u);
    llavePara(u);
    let r = await call('POST', '/api/auth/password', cookieDe(u), { current: 'contraseña1', next: 'contraseña2' });
    expect(r.status, r.raw).toBe(200);
    expect(listApiTokens(u.id)).toHaveLength(1);
    expect(listPasskeys(u.id)).toHaveLength(1);
    r = await call('POST', '/api/auth/password', cookieDe(u), { current: 'contraseña2', next: 'contraseña3', revocarAccesos: true });
    expect(r.status, r.raw).toBe(200);
    expect(listApiTokens(u.id)).toHaveLength(0);
    expect(listPasskeys(u.id)).toHaveLength(0);
  });
});

describe('datos internos del operador', () => {
  it('el propietario no ve las notas internas, la exención ni los borradores de factura', async () => {
    const linea = [{ description: 'Plan', quantity: 1, unit_cents: 1000, total_cents: 1000 }];
    const base = { workspace_id: wsId, period_start: 0, period_end: 1, currency: 'EUR', subtotal_cents: 1000, tax_cents: 210, tax_rate: 21, total_cents: 1210, lines: JSON.stringify(linea) };
    const borrador = createInvoice({ ...base, status: 'draft', notes: 'Revisar el descuento antes de emitir' });
    const emitida = createInvoice({ ...base, status: 'issued', number: 'F-1' });

    const delOwner = await call('GET', `/api/workspaces/${wsId}`, ownerApi);
    expect(delOwner.status).toBe(200);
    expect(delOwner.body.workspace).not.toHaveProperty('notes');
    expect(delOwner.body.workspace).not.toHaveProperty('dunning_exempt');
    const lista = await call('GET', '/api/workspaces', ownerApi);
    expect(lista.body.workspaces[0]).not.toHaveProperty('notes');

    const delAdmin = await call('GET', `/api/workspaces/${wsId}`, admin());
    expect(delAdmin.body.workspace).toMatchObject({ notes: 'Paga tarde; no renovar descuento', dunning_exempt: 1 });

    const facturasOwner = await call('GET', `/api/workspaces/${wsId}/invoices`, ownerApi);
    expect(facturasOwner.status).toBe(200);
    expect(facturasOwner.body.invoices.map((i: Json) => i.id)).toEqual([emitida.id]);
    expect((await call('GET', `/api/invoices/${borrador.id}/pdf`, ownerApi)).status).toBe(404);
    const facturasAdmin = await call('GET', `/api/workspaces/${wsId}/invoices`, admin());
    expect(facturasAdmin.body.invoices.map((i: Json) => i.id).sort()).toEqual([borrador.id, emitida.id].sort());
  });
});

describe('comparticiones de red al mover un proyecto de cuenta', () => {
  it('se retiran en los dos sentidos', async () => {
    const a = createProject('A', 'a', null, wsId);
    const b = createProject('B', 'b', null, wsId);
    const c = createProject('C', 'c', null, wsId);
    const deA = createService(a.id, 'api', 'api', 'image', { image: 'nginx:1.27.0', port: 80, domains: [] });
    const deB = createService(b.id, 'db', 'db', 'image', { image: 'nginx:1.27.0', port: 80, domains: [] });
    const deC = createService(c.id, 'cache', 'cache', 'image', { image: 'nginx:1.27.0', port: 80, domains: [] });
    setServiceShares(deA.id, [b.id]);
    setServiceShares(deB.id, [a.id]);
    setServiceShares(deC.id, [b.id]);

    const otra = createWorkspaceRow('Otra cuenta', { cpu_cores: 64, memory_mb: 131072, max_projects: 10 });
    const r = await call('PATCH', `/api/projects/${a.id}`, admin(), { workspaceId: otra.id });
    expect(r.status, r.raw).toBe(200);
    expect(listServiceShares(deA.id)).toEqual([]);
    expect(listServiceShares(deB.id)).toEqual([]);
    // Lo que no toca al proyecto movido se queda como estaba.
    expect(listServiceShares(deC.id)).toEqual([b.id]);
  });
});
