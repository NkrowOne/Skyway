/**
 * Actividad por cuenta: resolución de la cuenta en la auditoría, línea de
 * tiempo fundida y paginada, y lo que el Área de clientes enseña (lista blanca:
 * nada interno, ningún correo de administrador, ninguna IP).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditSystem } from '../src/audit';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import {
  closeDb,
  createInvoice,
  createProject,
  createService,
  createUser,
  createWorkspaceRow,
  initDb,
  insertAlert,
  insertApiToken,
  insertAudit,
  listAudit,
  negocioAll,
  negocioGet,
  negocioRun,
  setSetting,
} from '../src/db';
import { savePortalSettings } from '../src/brandmail';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

type Json = any;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };

let app: FastifyInstance;
let admin: UserRow;
let adminToken: Record<string, string>;
let adminCookie = '';
let portalKey = '';
let wsA: WorkspaceRow;
let wsB: WorkspaceRow;
let ownerA: UserRow;
let memberA: UserRow;
let ownerB: UserRow;
let ownerAToken: Record<string, string>;

async function call(method: Method, url: string, headers: Record<string, string>, body?: unknown) {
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
  return { status: r.statusCode, json, text: r.body };
}

const portal = (u?: UserRow) => ({ authorization: `Bearer ${portalKey}`, ...(u ? { 'x-portal-user': u.id } : {}) });

function tokenPara(user: UserRow): Record<string, string> {
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: user.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secret}` };
}

const T = Date.now() - 1_000_000;
let n = 0;
function auditoria(ws: string | null, ts: number, action: string, actor: string, detail: string | null, target: [string, string] | null = null, ip: string | null = null) {
  negocioRun(
    'INSERT INTO audit_log (id, ts, actor, action, target_type, target_id, detail, ip, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    `aud_t${++n}`, ts, actor, action, target?.[0] ?? null, target?.[1] ?? null, detail, ip, ws,
  );
  return `aud_t${n}`;
}
function presupuesto(id: string, ws: string, status: string, version: number, notas = '') {
  negocioRun(
    'INSERT INTO quotes (id, number, status, version, workspace_id, customer_name, title, notes_internal, sent_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, `P-${id}`, status, version, ws, 'Cliente', `Web ${id}`, notas, version > 0 ? T : null, T, T,
  );
}
function evento(id: string, quote: string, ts: number, type: string, actor: string, message: string | null = null) {
  negocioRun('INSERT INTO quote_events (id, quote_id, ts, type, actor, message, version) VALUES (?, ?, ?, ?, ?, ?, 1)', id, quote, ts, type, actor, message);
}

beforeAll(async () => {
  initDb();
  admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  adminToken = tokenPara(admin);
  wsA = createWorkspaceRow('Cliente A');
  wsB = createWorkspaceRow('Cliente B');
  ownerA = createUser('duena@a.test', hashPassword('secreto123'), 'owner', wsA.id);
  memberA = createUser('miembro@a.test', hashPassword('secreto123'), 'member', wsA.id);
  ownerB = createUser('dueno@b.test', hashPassword('secreto123'), 'owner', wsB.id);
  ownerAToken = tokenPara(ownerA);
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  app = buildApp();
  await app.ready();
  const login = await call('POST', '/api/auth/login', SAME_ORIGIN, { email: 'admin@test.local', password: 'secreto123' });
  adminCookie = String(login.status === 200 ? '' : '');
  const raw = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...SAME_ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify({ email: 'admin@test.local', password: 'secreto123' }) });
  const set = raw.headers['set-cookie'];
  adminCookie = (Array.isArray(set) ? set[0] : String(set)).split(';')[0];
  const k = await call('POST', '/api/portal-admin/keys', { cookie: adminCookie, ...SAME_ORIGIN }, { name: 'Nubimio' });
  expect(k.status, k.text).toBe(200);
  portalKey = k.json.key;
});

afterAll(async () => {
  await app.close();
  closeDb();
});

const cuentaDe = (action: string): string | null =>
  negocioGet<{ w: string | null }>('SELECT workspace_id AS w FROM audit_log WHERE action = ? ORDER BY ts DESC, rowid DESC', action)?.w ?? null;

describe('cuenta de cada acción auditada', () => {
  it('se resuelve por el destino: workspace, project, service, quote, invoice, request y user', () => {
    const p = createProject('Tienda', 'tienda-a', null, wsA.id);
    const s = createService(p.id, 'Web', 'web', 'git', { repoUrl: 'https://github.com/acme/web', branch: 'main', port: 3000, domains: [], webhookSecret: 'x' } as never);
    presupuesto('qres', wsA.id, 'sent', 1);
    const inv = createInvoice({ workspace_id: wsA.id, period_start: 0, period_end: 1, status: 'issued', currency: 'EUR', subtotal_cents: 100, tax_cents: 21, tax_rate: 21, total_cents: 121, lines: '[]' });
    negocioRun("INSERT INTO requests (id, kind, source, workspace_id, name, email, message, created_at, updated_at) VALUES ('reqres', 'support', 'portal', ?, 'N', 'n@n.test', 'm', 1, 1)", wsA.id);
    const casos: [string, string, string][] = [
      ['t_ws', 'workspace', wsA.id],
      ['t_prj', 'project', p.id],
      ['t_srv', 'service', s.id],
      ['t_qte', 'quote', 'qres'],
      ['t_inv', 'invoice', inv.id],
      ['t_req', 'request', 'reqres'],
      ['t_usr', 'user', memberA.id],
    ];
    for (const [action, type, id] of casos) {
      insertAudit({ actor: 'admin@test.local', action, target_type: type, target_id: id, detail: null, ip: null });
      expect(cuentaDe(action), action).toBe(wsA.id);
    }
  });

  it('sin destino resoluble, la cuenta de quien actúa; si es administrador, ninguna', () => {
    insertAudit({ actor: 'duena@a.test · portal:Nubimio', action: 't_actor_cuenta', target_type: 'settings', target_id: 'x', detail: null, ip: null });
    expect(cuentaDe('t_actor_cuenta')).toBe(wsA.id);
    insertAudit({ actor: 'admin@test.local', action: 't_actor_admin', target_type: 'settings', target_id: 'x', detail: null, ip: null });
    expect(cuentaDe('t_actor_admin')).toBeNull();
    insertAudit({ actor: 'sistema', action: 't_sistema', target_type: 'quote', target_id: 'no-existe', detail: null, ip: null });
    expect(cuentaDe('t_sistema')).toBeNull();
  });

  it('auditSystem con destino y la ruta PUT /server la rellenan', async () => {
    auditSystem('t_sistema_ws', 'x', { type: 'workspace', id: wsB.id });
    expect(cuentaDe('t_sistema_ws')).toBe(wsB.id);
    const r = await call('PUT', `/api/workspaces/${wsB.id}/server`, adminToken, { serverId: null });
    expect(r.status, r.text).toBe(200);
    expect(cuentaDe('server_assigned')).toBe(wsB.id);
    expect(listAudit({ limit: 5 })[0]).toHaveProperty('workspace_id');
  });
});

let wsT: WorkspaceRow;
let ownerT: UserRow;
let memberT: UserRow;
let ownerTToken: Record<string, string>;
const IDS: Record<string, string> = {};

function sembrar(): void {
  const ws = wsT.id;
  IDS.plan = auditoria(ws, T + 1, 'workspace_plan_changed', 'admin@test.local', 'Básico → Pro', ['workspace', ws], '198.51.100.7');
  IDS.login = auditoria(ws, T + 2, 'login', 'duena@t.test', null, ['user', ownerT.id], '198.51.100.8');
  IDS.llave = auditoria(ws, T + 2, 'passkey_registered', 'duena@t.test', 'Llave (ejemplo.com)', ['passkey', 'p1']);
  IDS.miembro = auditoria(ws, T + 3, 'workspace_member_created', 'duena@t.test · portal:Nubimio', 'miembro@t.test (member) en T', ['user', memberT.id], 'IP');
  IDS.cubierta = auditoria(ws, T + 3, 'quote_accepted', 'admin@test.local', 'dup', ['quote', 'q1']);
  presupuesto('q1', ws, 'accepted', 1, 'NOTA-INTERNA-X');
  evento('qe_created', 'q1', T, 'created', 'admin:admin@test.local');
  evento('qe_sent', 'q1', T + 4, 'sent', 'admin:admin@test.local', 'Versión 1');
  evento('qe_viewed', 'q1', T + 5, 'viewed', 'cliente');
  evento('qe_note', 'q1', T + 6, 'note', 'admin:admin@test.local', 'SECRETO-NOTA');
  evento('qe_accepted', 'q1', T + 7, 'accepted', 'cliente (Área de clientes)', 'Aceptado por Ana');
  presupuesto('q2', ws, 'draft', 0);
  evento('qe_draft', 'q2', T + 8, 'created', 'admin:admin@test.local');
  const base = { workspace_id: ws, period_start: 0, period_end: 1, currency: 'EUR', subtotal_cents: 1000, tax_cents: 210, tax_rate: 21, total_cents: 1210, lines: '[]' };
  const inv = createInvoice({ ...base, status: 'paid', number: 'F-1', issued_at: T + 9, paid_at: T + 10, notes: 'NOTA-FACTURA' });
  IDS.inv = inv.id;
  createInvoice({ ...base, status: 'draft', notes: 'BORRADOR-X' });
  negocioRun("INSERT INTO requests (id, kind, source, workspace_id, name, email, subject, message, created_at, updated_at, notes) VALUES ('rq1', 'change', 'portal', ?, 'Ana', 'ana@t.test', 'Más disco', 'm', ?, ?, 'NOTA-SOLICITUD')", ws, T + 11, T + 11);
  negocioRun("INSERT INTO requests (id, kind, source, workspace_id, name, email, subject, message, created_at, updated_at) VALUES ('rq2', 'quote', 'admin', ?, 'Ana', 'ana@t.test', 'Alta manual', 'm', ?, ?)", ws, T + 12, T + 12);
}

function crearTablasOpcionales(): void {
  const ws = wsT.id;
  negocioRun('CREATE TABLE IF NOT EXISTS mail_log (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, workspace_id TEXT, kind TEXT NOT NULL, to_addr TEXT NOT NULL, subject TEXT NOT NULL, transport TEXT NOT NULL, status TEXT NOT NULL, error TEXT, message_id TEXT)');
  negocioRun('CREATE TABLE IF NOT EXISTS provision_jobs (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, quote_id TEXT, line_id TEXT, kind TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'pending\', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, done_at INTEGER, next_attempt_at INTEGER)');
  const mail = (id: string, ts: number, kind: string, status: string, subject: string, error: string | null) =>
    negocioRun('INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', id, ts, ws, kind, 'destino@t.test', subject, 'mailway', status, error);
  mail('ml1', T + 13, 'quote', 'sent', 'Tu presupuesto', null);
  mail('ml2', T + 14, 'admin_notice', 'sent', 'ADMIN-SUBJ', null);
  mail('ml3', T + 15, 'invoice', 'failed', 'Tu factura', 'ERR-SMTP');
  const job = (id: string, status: string, doneAt: number | null, err: string | null, created: number) =>
    negocioRun('INSERT INTO provision_jobs (id, workspace_id, quote_id, line_id, kind, payload, status, last_error, created_at, updated_at, done_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', id, ws, 'q1', id, 'hosting_plan', JSON.stringify({ label: 'Hosting Pro' }), status, err, created, created, doneAt);
  job('pj1', 'done', T + 16, null, T + 16);
  job('pj2', 'failed', null, 'BOOM-INTERNO', T + 17);
  job('pj3', 'pending', null, null, T + 18);
}

async function recorrer(url: string, headers: Record<string, string>, limit: number): Promise<Json[]> {
  const todos: Json[] = [];
  let before: string | null = null;
  for (let i = 0; i < 100; i++) {
    const r: Awaited<ReturnType<typeof call>> = await call('GET', `${url}?limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ''}`, headers);
    expect(r.status, r.text).toBe(200);
    expect(r.json.items.length).toBeLessThanOrEqual(limit);
    todos.push(...r.json.items);
    before = r.json.nextBefore;
    if (!before) return todos;
  }
  throw new Error('la paginación no termina');
}

describe('línea de tiempo de la cuenta', () => {
  beforeAll(() => {
    wsT = createWorkspaceRow('Cliente T');
    ownerT = createUser('duena@t.test', hashPassword('secreto123'), 'owner', wsT.id);
    memberT = createUser('miembro@t.test', hashPassword('secreto123'), 'member', wsT.id);
    ownerTToken = tokenPara(ownerT);
    sembrar();
  });

  it('sin las tablas opcionales funde y ordena las fuentes presentes', async () => {
    const r = await call('GET', `/api/workspaces/${wsT.id}/timeline?limit=100`, adminToken);
    expect(r.status, r.text).toBe(200);
    const ids: string[] = r.json.items.map((i: Json) => i.id);
    expect(ids).not.toContain('ml1');
    expect(ids.some((i) => i.startsWith('mail:') || i.startsWith('job-'))).toBe(false);
    // 4 de auditoría (la cubierta se omite) + 6 de presupuestos + 2 facturas + 2 solicitudes
    expect(r.json.items).toHaveLength(4 + 6 + 2 + 2);
    expect(r.json.nextBefore).toBeNull();
    const ts: number[] = r.json.items.map((i: Json) => i.ts);
    expect([...ts].sort((a, b) => b - a)).toEqual(ts);
    expect(ids).not.toContain(IDS.cubierta);
  });

  it('con mail_log y provision_jobs creadas, sus filas aparecen', async () => {
    crearTablasOpcionales();
    const r = await call('GET', `/api/workspaces/${wsT.id}/timeline?limit=100`, adminToken);
    const ids: string[] = r.json.items.map((i: Json) => i.id);
    expect(ids).toEqual(expect.arrayContaining(['mail:ml1', 'mail:ml2', 'mail:ml3', 'job-ok:pj1', 'job-ko:pj2']));
    expect(ids).not.toContain('job-ok:pj3');
    expect(r.json.items).toHaveLength(14 + 3 + 2);
    const fallo = r.json.items.find((i: Json) => i.id === 'job-ko:pj2');
    expect(fallo.internal).toBe(true);
    expect(fallo.detail).toContain('BOOM-INTERNO');
    expect(r.json.items.find((i: Json) => i.id === 'mail:ml1').internal).toBe(false);
    expect(r.json.items.find((i: Json) => i.id === 'mail:ml2').internal).toBe(true);
  });

  it('pagina sin duplicar ni saltarse elementos, también con fechas iguales', async () => {
    for (const [url, headers] of [
      [`/api/workspaces/${wsT.id}/timeline`, adminToken],
      [`/api/workspaces/${wsT.id}/timeline`, ownerTToken],
    ] as [string, Record<string, string>][]) {
      const completo = (await recorrer(url, headers, 100)).map((i) => i.id);
      for (const limit of [1, 2, 3, 7]) {
        const pagina = (await recorrer(url, headers, limit)).map((i) => i.id);
        expect(new Set(pagina).size).toBe(pagina.length);
        expect(pagina).toEqual(completo);
      }
    }
  });

  it('el propietario no recibe elementos internos y la administración sí los marca', async () => {
    const admin = await call('GET', `/api/workspaces/${wsT.id}/timeline?limit=100`, adminToken);
    expect(admin.json.items.filter((i: Json) => i.internal).length).toBeGreaterThan(5);
    const dueno = await call('GET', `/api/workspaces/${wsT.id}/timeline?limit=100`, ownerTToken);
    expect(dueno.status).toBe(200);
    expect(dueno.json.items.every((i: Json) => i.internal === false)).toBe(true);
    const texto = dueno.text;
    for (const secreto of ['admin@test.local', 'SECRETO-NOTA', 'NOTA-INTERNA-X', 'ADMIN-SUBJ', 'ERR-SMTP', 'BOOM-INTERNO', '198.51.100', 'BORRADOR-X', 'NOTA-FACTURA', 'NOTA-SOLICITUD', 'Alta manual']) {
      expect(texto, secreto).not.toContain(secreto);
    }
  });

  it('el estado de una factura modificada se lee en español', async () => {
    const ids = ['paid · 108,90 €', 'issued', 'edición'].map((detalle, i) => auditoria(wsT.id, T + 30 + i, 'invoice_updated', 'admin@test.local', detalle, ['invoice', IDS.inv]));
    const r = await call('GET', `/api/workspaces/${wsT.id}/timeline?limit=100`, adminToken);
    const detalles = ids.map((id) => r.json.items.find((i: Json) => i.id === id)?.detail);
    expect(detalles).toEqual(['Cobrada · 108,90 €', 'Emitida', 'edición']);
  });

  it('otra cuenta recibe 403 y un miembro no puede verla', async () => {
    const otro = tokenPara(ownerB);
    expect((await call('GET', `/api/workspaces/${wsT.id}/timeline`, otro)).status).toBe(403);
    expect((await call('GET', `/api/workspaces/${wsT.id}/timeline`, tokenPara(memberT))).status).toBe(403);
    expect((await call('GET', `/api/workspaces/${wsT.id}/timeline`, {})).status).toBe(401);
    expect((await call('GET', `/api/workspaces/${wsT.id}/timeline?before=abc`, adminToken)).status).toBe(400);
    expect((await call('GET', '/api/workspaces/no-existe/timeline', adminToken)).status).toBe(404);
  });
});

describe('actividad en el portal', () => {
  const url = () => `/api/portal/accounts/${wsT.id}/activity`;

  it('exige clave, propietario de la cuenta y rechaza otra cuenta', async () => {
    expect((await call('GET', url(), {})).status).toBe(401);
    expect((await call('GET', url(), portal())).status).toBe(403);
    expect((await call('GET', url(), portal(ownerB))).status).toBe(403);
    expect((await call('GET', url(), portal(memberT))).status).toBe(403);
    expect((await call('GET', url(), portal(admin))).status).toBe(403);
    expect((await call('GET', `${url()}?limit=0`, portal(ownerT))).status).toBe(400);
  });

  it('solo enseña la lista blanca, sin datos internos', async () => {
    insertAlert({ severity: 'info', type: 'quote_accepted', workspace_id: wsT.id, title: 'AVISO-INTERNO', message: 'AVISO-INTERNO', dedupe_key: 'x' });
    const r = await call('GET', `${url()}?limit=100`, portal(ownerT));
    expect(r.status, r.text).toBe(200);
    const ids: string[] = r.json.items.map((i: Json) => i.id);
    expect(ids).toEqual(
      expect.arrayContaining([IDS.plan, IDS.llave, IDS.miembro, 'qe_sent', 'qe_viewed', 'qe_accepted', `inv-e:${IDS.inv}`, `inv-p:${IDS.inv}`, 'req:rq1', 'mail:ml1', 'job-ok:pj1']),
    );
    expect(r.json.items).toHaveLength(11);
    expect(ids).not.toEqual(expect.arrayContaining([IDS.login]));
    for (const it of r.json.items) expect(Object.keys(it).sort()).toEqual(['category', 'detail', 'id', 'title', 'ts']);
    for (const secreto of ['admin@test.local', '198.51.100', 'SECRETO-NOTA', 'NOTA-INTERNA-X', 'AVISO-INTERNO', 'ADMIN-SUBJ', 'ERR-SMTP', 'BOOM-INTERNO', 'BORRADOR-X', 'NOTA-FACTURA', 'NOTA-SOLICITUD', 'notes_internal', 'Alta manual', 'cost']) {
      expect(r.text, secreto).not.toContain(secreto);
    }
    const categorias = new Set(r.json.items.map((i: Json) => i.category));
    for (const c of categorias) expect(['quote', 'billing', 'mail', 'ai', 'service', 'team', 'account', 'request', 'email']).toContain(c);
  });

  it('una web o un dominio en preparación no salen como servicio activado, ni el correo que los acompaña', async () => {
    const alta = (id: string, kind: string, quote: string) =>
      negocioRun("INSERT INTO provision_jobs (id, workspace_id, quote_id, kind, payload, status, created_at, updated_at, done_at) VALUES (?, ?, ?, ?, ?, 'done', 1, 1, 1)", id, wsT.id, quote, kind, JSON.stringify({ label: id }));
    alta('alta-web', 'web', 'qa');
    alta('alta-mail', 'mail', 'qa');
    alta('mail-solo', 'mail', 'qb');
    try {
      for (const r of [await call('GET', `${url()}?limit=100`, portal(ownerT)), await call('GET', `/api/workspaces/${wsT.id}/timeline?limit=100`, adminToken)]) {
        const titulo = (id: string) => r.json.items.find((i: Json) => i.id === `job-ok:${id}`).title;
        expect(['alta-web', 'alta-mail', 'mail-solo', 'pj1'].map(titulo)).toEqual(['Servicio en preparación', 'Servicio en preparación', 'Servicio activado', 'Servicio activado']);
      }
    } finally {
      negocioRun("DELETE FROM provision_jobs WHERE quote_id IN ('qa', 'qb')");
    }
  });

  it('quien actúa es «Tú» o la marca, nunca un administrador', async () => {
    const r = await call('GET', `${url()}?limit=100`, portal(ownerT));
    const por = (id: string) => r.json.items.find((i: Json) => i.id === id);
    expect(por(IDS.plan).title).toBe('Tu plan se ha actualizado');
    expect(por(IDS.plan).detail).toBe('De «Básico» a «Pro».');
    expect(por('qe_sent').title).toBe('Presupuesto P-q1 enviado');
    expect(por('qe_accepted').title).toBe('Presupuesto P-q1 aceptado');
    expect(por(IDS.miembro).detail).toBe('miembro@t.test');
    expect(r.text).not.toContain('"actor"');
  });

  it('el actor del panel se pinta Tú, el de otra persona de la cuenta con su correo y el administrador con la marca', async () => {
    const dueno = await call('GET', `/api/workspaces/${wsT.id}/timeline?limit=100`, ownerTToken);
    const por = (id: string) => dueno.json.items.find((i: Json) => i.id === id);
    expect(por(IDS.llave).actor).toBe('Tú');
    expect(por(IDS.miembro).actor).toBe('Tú');
    expect(por(IDS.plan).actor).toBe('Nubimio');
    expect(por('qe_sent').actor).toBe('Nubimio');
    expect(por('qe_viewed').actor).toBe('Tú');
    auditoria(wsT.id, T + 20, 'passkey_deleted', 'miembro@t.test', null);
    const otra = await call('GET', `/api/workspaces/${wsT.id}/timeline?limit=1`, ownerTToken);
    expect(otra.json.items[0].actor).toBe('miembro@t.test');
  });

  it('la actividad de una cuenta no incluye la de otra', async () => {
    auditoria(wsA.id, T + 30, 'passkey_deleted', 'duena@a.test', null);
    const r = await call('GET', `${url()}?limit=100`, portal(ownerT));
    expect(r.json.items.every((i: Json) => i.ts < T + 30)).toBe(true);
  });
});

describe('relleno retroactivo', () => {
  it('rellena una sola vez lo que se pueda al migrar', () => {
    auditoria(null, T + 40, 't_retro_ws', 'sistema', null, ['workspace', wsA.id]);
    auditoria(null, T + 41, 't_retro_quote', 'sistema', null, ['quote', 'q1']);
    auditoria(null, T + 42, 't_retro_actor', 'duena@a.test · portal:Nubimio', null, ['settings', 'x']);
    auditoria(null, T + 43, 't_retro_nada', 'admin@test.local', null, ['settings', 'x']);
    setSetting('migrations:audit_workspace_v1', null);
    closeDb();
    initDb();
    expect(cuentaDe('t_retro_ws')).toBe(wsA.id);
    expect(cuentaDe('t_retro_quote')).toBe(wsT.id);
    expect(cuentaDe('t_retro_actor')).toBe(wsA.id);
    expect(cuentaDe('t_retro_nada')).toBeNull();
    // Ya hecho: una fila nueva sin cuenta no se toca en el siguiente arranque.
    auditoria(null, T + 44, 't_despues', 'duena@a.test', null);
    closeDb();
    initDb();
    expect(cuentaDe('t_despues')).toBeNull();
    expect(negocioAll<{ c: number }>('SELECT COUNT(*) AS c FROM servers WHERE is_local = 1')[0].c).toBe(1);
  });
});
