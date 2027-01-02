/**
 * API del portal (`/api/portal/*`): autenticación con claves `skp_` en las dos
 * direcciones, comprobación del propietario en cada petición, acceso por
 * enlace de correo, resumen de la cuenta, facturas y correo. Cada prueba
 * afirma el comportamiento SEGURO.
 */
import { TOPES } from '../src/portalaccess';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Correo de marca: se captura en vez de enviarse (no hay SMTP en las pruebas).
const correo = vi.hoisted(() => ({
  smtp: true,
  enviados: [] as { to: string; subject: string; action?: { label: string; url: string } }[],
  avisos: [] as { subject: string }[],
}));
vi.mock('../src/brandmail', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/brandmail')>();
  return {
    ...real,
    canSendMail: () => correo.smtp,
    sendBrandMail: async (m: { to: string; subject: string; action?: { label: string; url: string } }) => {
      correo.enviados.push(m);
      return { ok: true as const };
    },
    notifyAdmin: async (n: { subject: string }) => {
      correo.avisos.push(n);
    },
  };
});

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import {
  closeDb,
  createInvoice,
  createProduct,
  createProject,
  createUser,
  createWorkspaceRow,
  getWorkspace,
  initDb,
  insertAlert,
  insertApiToken,
  insertPortalLoginToken,
  listAlerts,
  listAudit,
  setSetting,
} from '../src/db';
import { MAILWAY_SETTING, resetMailwayCaches } from '../src/mailway';
import { resetPortalMailCache } from '../src/routes/portal';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };

let app: FastifyInstance;
let adminCookie = '';
let adminToken: Record<string, string>;
let portalKey = '';
let portalKeyId = '';
let admin: UserRow;
let wsA: WorkspaceRow;
let wsB: WorkspaceRow;
let ownerA: UserRow;
let memberA: UserRow;
let ownerB: UserRow;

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
  return { status: r.statusCode, json, headers: r.headers, raw: r };
}

const portal = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${portalKey}`, ...extra });
const como = (u: UserRow, extra: Record<string, string> = {}) => portal({ 'x-portal-user': u.id, ...extra });
const adminSession = () => ({ cookie: adminCookie, ...SAME_ORIGIN });

async function loginCookie(email: string, password: string): Promise<string> {
  const r = await call('POST', '/api/auth/login', SAME_ORIGIN, { email, password });
  expect(r.status).toBe(200);
  const set = r.headers['set-cookie'];
  const linea = Array.isArray(set) ? set[0] : String(set);
  return linea.split(';')[0];
}

beforeAll(async () => {
  initDb();
  admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  adminToken = { authorization: `Bearer ${secret}` };
  wsA = createWorkspaceRow('Cliente A');
  wsB = createWorkspaceRow('Cliente B');
  ownerA = createUser('duena@a.test', hashPassword('secreto123'), 'owner', wsA.id);
  memberA = createUser('miembro@a.test', hashPassword('secreto123'), 'member', wsA.id);
  ownerB = createUser('dueno@b.test', hashPassword('secreto123'), 'owner', wsB.id);
  app = buildApp();
  await app.ready();
  adminCookie = await loginCookie('admin@test.local', 'secreto123');
  const r = await call('POST', '/api/portal-admin/keys', adminSession(), { name: 'Nubimio' });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  portalKey = r.json.key;
  portalKeyId = r.json.info.id;
  expect(portalKey).toMatch(/^skp_[0-9a-f]{48}$/);
  const s = await call('PUT', '/api/portal-admin/settings', adminSession(), { publicUrl: 'https://www.nubimio.test/', brandName: 'Nubimio' });
  expect(s.status, JSON.stringify(s.json)).toBe(200);
  expect(s.json.publicUrl).toBe('https://www.nubimio.test');
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('claves del portal', () => {
  it('crear una clave exige sesión de navegador (un token sky_ no puede)', async () => {
    const r = await call('POST', '/api/portal-admin/keys', adminToken, { name: 'otra' });
    expect(r.status).toBe(403);
  });

  it('un propietario no ve ni crea claves', async () => {
    const cookie = await loginCookie('duena@a.test', 'secreto123');
    expect((await call('GET', '/api/portal-admin/keys', { cookie, ...SAME_ORIGIN })).status).toBe(403);
    expect((await call('POST', '/api/portal-admin/keys', { cookie, ...SAME_ORIGIN }, { name: 'x' })).status).toBe(403);
  });

  it('la lista no devuelve el secreto', async () => {
    const r = await call('GET', '/api/portal-admin/keys', adminToken);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.json)).not.toContain(portalKey);
    expect(r.json.keys[0]).toMatchObject({ id: portalKeyId, status: 'active', prefix: portalKey.slice(0, 12) });
  });
});

describe('correo de prueba', () => {
  it('sin cuerpo va al administrador; un fallo es 200 con ok false', async () => {
    const ok = await call('POST', '/api/portal-admin/test-email', adminSession());
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ ok: true, to: 'admin@test.local' });
    correo.smtp = false;
    const ko = await call('POST', '/api/portal-admin/test-email', adminSession());
    correo.smtp = true;
    expect(ko.status).toBe(200);
    expect(ko.json.ok).toBe(false);
    expect(ko.json.to).toBe('admin@test.local');
    expect(typeof ko.json.error).toBe('string');
  });
});

describe('autenticación del portal', () => {
  it('sin clave, con una errónea o con otra forma: 401 portal_key_invalid', async () => {
    const casos: Record<string, string>[] = [{}, { authorization: 'Bearer skp_' + '0'.repeat(48) }, { authorization: `Bearer ${portalKey}x` }, { authorization: portalKey }];
    for (const headers of casos) {
      const r = await call('GET', '/api/portal/ping', headers);
      expect(r.status).toBe(401);
      expect(r.json.code).toBe('portal_key_invalid');
    }
  });

  it('ni un token sky_ ni la cookie de sesión abren el portal', async () => {
    expect((await call('GET', '/api/portal/ping', adminToken)).status).toBe(401);
    expect((await call('GET', '/api/portal/ping', adminSession())).status).toBe(401);
    expect((await call('GET', `/api/portal/accounts/${wsA.id}/overview`, { ...adminSession(), 'x-portal-user': ownerA.id })).status).toBe(401);
  });

  it('una clave skp_ no abre ninguna otra ruta de la API', async () => {
    expect((await call('GET', '/api/workspaces', portal())).status).toBe(401);
    expect((await call('GET', '/api/portal-admin/keys', portal())).status).toBe(401);
    expect((await call('GET', '/api/projects', portal())).status).toBe(401);
    const me = await call('GET', '/api/auth/me', portal());
    expect(me.json.user).toBeNull();
  });

  it('con la clave buena responde, sin caché', async () => {
    const r = await call('GET', '/api/portal/ping', portal());
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, brand: 'Nubimio', features: { login: true, sso: true } });
    expect(r.headers['cache-control']).toBe('no-store');
    // Un error también va sin caché.
    expect((await call('GET', '/api/portal/ping', {})).headers['cache-control']).toBe('no-store');
  });

  it('la tarifa trae solo los productos activos a precio fijo, y nada interno', async () => {
    const alta = createProduct({ name: 'Alta de prueba', price_cents: 12000, description: 'Nota interna' });
    const cuota = createProduct({ name: 'Renovación de prueba', billing_model: 'subscription', interval: 'yearly', price_cents: 3900 });
    createProduct({ name: 'Inactivo', active: 0 });
    createProduct({ name: 'Archivado', archived: 1 });
    createProduct({ name: 'Por consumo', billing_model: 'metered' });

    const r = await call('GET', '/api/portal/tarifa', portal());
    expect(r.status).toBe(200);
    expect(r.json.items).toEqual([
      { slug: alta.slug, name: 'Alta de prueba', priceCents: 12000, currency: 'EUR', interval: 'one_off' },
      { slug: cuota.slug, name: 'Renovación de prueba', priceCents: 3900, currency: 'EUR', interval: 'yearly' },
    ]);

    // Un cambio hecho a mano en el catálogo sale en la siguiente lectura, con el mismo identificador.
    const cambio = await call('PATCH', `/api/products/${cuota.id}`, adminSession(), { name: 'Renovación anual', priceCents: 4500 });
    expect(cambio.status, JSON.stringify(cambio.json)).toBe(200);
    const despues = await call('GET', '/api/portal/tarifa', portal());
    expect(despues.json.items).toContainEqual({ slug: cuota.slug, name: 'Renovación anual', priceCents: 4500, currency: 'EUR', interval: 'yearly' });

    expect((await call('GET', '/api/portal/tarifa', {})).status).toBe(401);
    expect((await call('GET', '/api/portal/tarifa', adminToken)).status).toBe(401);
  });

  it('la guarda de origen no bloquea al servidor (Bearer sin cookie) y sigue bloqueando al navegador', async () => {
    const r = await call('POST', '/api/portal/access/request', portal({ origin: 'https://www.nubimio.test', 'sec-fetch-site': 'cross-site' }), {
      email: 'nadie@x.test',
    });
    expect(r.status).toBe(202);
    const navegador = await call('POST', '/api/workspaces', { cookie: adminCookie, origin: 'https://malo.test', 'sec-fetch-site': 'cross-site' }, { name: 'x' });
    expect(navegador.status).toBe(403);
  });

  it('una clave revocada deja de valer al instante', async () => {
    const nueva = await call('POST', '/api/portal-admin/keys', adminSession(), { name: 'temporal' });
    const clave = nueva.json.key as string;
    expect((await call('GET', '/api/portal/ping', { authorization: `Bearer ${clave}` })).status).toBe(200);
    expect((await call('DELETE', `/api/portal-admin/keys/${nueva.json.info.id}`, adminToken)).status).toBe(403);
    expect((await call('DELETE', `/api/portal-admin/keys/${nueva.json.info.id}`, adminSession())).status).toBe(200);
    const r = await call('GET', '/api/portal/ping', { authorization: `Bearer ${clave}` });
    expect(r.status).toBe(401);
    expect(r.json.code).toBe('portal_key_invalid');
  });
});

describe('propietario en X-Portal-User', () => {
  const url = () => `/api/portal/accounts/${wsA.id}/overview`;

  it('propietario de otra cuenta, administrador, miembro, inexistente o sin cabecera: 403 forbidden', async () => {
    for (const headers of [como(ownerB), como(admin), como(memberA), portal({ 'x-portal-user': 'usr_no' }), portal()]) {
      const r = await call('GET', url(), headers);
      expect(r.status).toBe(403);
      expect(r.json.code).toBe('forbidden');
    }
  });

  it('una cuenta que no existe también es 403', async () => {
    expect((await call('GET', '/api/portal/accounts/ws_no/overview', como(ownerA))).status).toBe(403);
  });

  it('el propietario de la cuenta entra', async () => {
    expect((await call('GET', url(), como(ownerA))).status).toBe(200);
  });
});

describe('acceso por enlace de correo', () => {
  const pedir = (email: string) => call('POST', '/api/portal/access/request', portal(), { email });

  it('misma respuesta exista o no el correo; solo se envía al propietario', async () => {
    correo.enviados.length = 0;
    const a = await pedir('nadie@nada.test');
    const b = await pedir('DUENA@a.test');
    const c = await pedir('miembro@a.test');
    const d = await pedir('admin@test.local');
    for (const r of [a, b, c, d]) {
      expect(r.status).toBe(202);
      expect(r.json).toEqual({ ok: true });
    }
    expect(correo.enviados.map((m) => m.to)).toEqual(['duena@a.test']);
    expect(correo.enviados[0].action?.url).toMatch(/^https:\/\/www\.nubimio\.test\/clientes\/acceso\?t=[A-Za-z0-9_-]{43}$/);
  });

  it('el enlace vale una sola vez y devuelve usuario y cuenta', async () => {
    const token = new URL(correo.enviados[0].action!.url).searchParams.get('t')!;
    const r = await call('POST', '/api/portal/access/verify', portal(), { token });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ user: { id: ownerA.id, email: ownerA.email, role: 'owner' }, workspace: { id: wsA.id, name: 'Cliente A' }, epoch: ownerA.session_epoch });
    const otra = await call('POST', '/api/portal/access/verify', portal(), { token });
    expect(otra.status).toBe(401);
    expect(otra.json.code).toBe('invalid_token');
  });

  it('el enlace lleva la sección pedida; una dirección o un valor raro se ignoran', async () => {
    correo.enviados.length = 0;
    const con = (next: unknown) => call('POST', '/api/portal/access/request', portal(), { email: 'duena@a.test', next });
    expect((await con('primeros-pasos')).status).toBe(202);
    expect((await con('https://otra.test/x?a=1')).status).toBe(202);
    const [bien, mal] = correo.enviados.map((m) => m.action!.url);
    expect(bien).toMatch(/\/clientes\/acceso\?t=[A-Za-z0-9_-]{43}&ir=primeros-pasos$/);
    expect(mal).toMatch(/\/clientes\/acceso\?t=[A-Za-z0-9_-]{43}$/);
  });

  it('el tope por origen solo frena a quien pide; sin él, los demás siguen', async () => {
    const desde = (ip: string, email: string) => call('POST', '/api/portal/access/request', portal({ 'x-portal-client-ip': ip }), { email });
    for (let i = 0; i < TOPES.porOrigen; i++) expect((await desde('203.0.113.9', `nadie${i}@nada.test`)).status).toBe(202);
    const frenado = await desde('203.0.113.9', 'duena@a.test');
    expect(frenado.status).toBe(429);
    expect(frenado.json.code).toBe('rate_limited');
    expect((await desde('198.51.100.4', 'nadie@nada.test')).status).toBe(202);
  });

  it('sin la IP de la persona, las peticiones cuentan juntas y también tienen tope', async () => {
    const antes = TOPES.sinOrigen;
    TOPES.sinOrigen = 0;
    try {
      expect((await pedir('nadie@nada.test')).status).toBe(429);
      expect((await call('POST', '/api/portal/access/request', portal({ 'x-portal-client-ip': 'no-es-una-ip' }), { email: 'nadie@nada.test' })).status).toBe(429);
      expect((await call('POST', '/api/portal/access/request', portal({ 'x-portal-client-ip': '2001:db8::1' }), { email: 'nadie@nada.test' })).status).toBe(202);
    } finally {
      TOPES.sinOrigen = antes;
    }
  });

  it('agotado el tope de envíos, quien no tiene un enlace vigente recibe el suyo', async () => {
    const antes = TOPES.envios;
    TOPES.envios = 0;
    const nueva = createUser('nueva@c.test', hashPassword('secreto123'), 'owner', createWorkspaceRow('Cliente C').id);
    try {
      correo.enviados.length = 0;
      // «duena@a.test» ya tiene enlaces vigentes; la cuenta nueva, ninguno.
      for (const email of ['duena@a.test', nueva.email, nueva.email]) expect((await pedir(email)).status).toBe(202);
      expect(correo.enviados.map((m) => m.to)).toEqual([nueva.email]);
      expect(listAlerts({ openOnly: true }).filter((a) => a.type === 'portal_access_limit')).toHaveLength(1);
    } finally {
      TOPES.envios = antes;
    }
  });

  it('un enlace caducado o inventado es invalid_token', async () => {
    const token = 'A'.repeat(43);
    insertPortalLoginToken({ token_hash: hashApiToken(token), user_id: ownerA.id, workspace_id: wsA.id, key_id: null, expires_at: Date.now() - 1000 });
    for (const t of [token, 'B'.repeat(43), 'corto']) {
      const r = await call('POST', '/api/portal/access/verify', portal(), { token: t });
      expect(r.status).toBe(401);
      expect(r.json.code).toBe('invalid_token');
    }
  });

  it('como mucho 3 enlaces por usuario cada 15 minutos (con la misma respuesta)', async () => {
    correo.enviados.length = 0;
    for (let i = 0; i < 4; i++) expect((await pedir('dueno@b.test')).status).toBe(202);
    expect(correo.enviados.filter((m) => m.to === 'dueno@b.test')).toHaveLength(3);
  });

  it('sin SMTP o con el acceso desactivado: 503 login_unavailable', async () => {
    correo.smtp = false;
    let r = await pedir('duena@a.test');
    expect(r.status).toBe(503);
    expect(r.json.code).toBe('login_unavailable');
    correo.smtp = true;
    await call('PUT', '/api/portal-admin/settings', adminSession(), { loginEnabled: false });
    r = await pedir('nadie@nada.test');
    expect(r.status).toBe(503);
    expect(r.json.code).toBe('login_unavailable');
    await call('PUT', '/api/portal-admin/settings', adminSession(), { loginEnabled: true });
  });

  it('un correo mal formado es 400 validation', async () => {
    const r = await pedir('no-es-correo');
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('validation');
    expect(r.json.errors.email).toBeTruthy();
  });

  it('el enlace nunca acaba en la auditoría', async () => {
    const todo = JSON.stringify(listAudit({ limit: 500 }));
    for (const m of correo.enviados) {
      const t = new URL(m.action!.url).searchParams.get('t')!;
      expect(todo).not.toContain(t);
    }
    expect(todo).not.toContain(portalKey);
  });
});

describe('resumen, facturas y datos de la cuenta', () => {
  let emitida = '';
  let borrador = '';
  let ajena = '';

  beforeAll(() => {
    const base = { period_start: Date.now() - 30 * 86_400_000, period_end: Date.now(), currency: 'EUR', subtotal_cents: 0, tax_cents: 0, tax_rate: 21, lines: '[]' };
    emitida = createInvoice({
      ...base,
      workspace_id: wsA.id,
      status: 'issued',
      number: 'F-0001',
      total_cents: 12100,
      subtotal_cents: 10000,
      tax_cents: 2100,
      issued_at: Date.now() - 40 * 86_400_000,
      due_at: Date.now() - 10 * 86_400_000,
      lines: JSON.stringify([{ label: 'Web corporativa', kind: 'custom', qty: 1, unitCents: 10000, amountCents: 10000 }]),
      locked: 1,
    }).id;
    borrador = createInvoice({ ...base, workspace_id: wsA.id, status: 'draft', total_cents: 500, notes: 'nota interna secreta' }).id;
    ajena = createInvoice({ ...base, workspace_id: wsB.id, status: 'issued', number: 'F-0002', total_cents: 100, issued_at: Date.now() }).id;
  });

  it('el resumen tiene la forma del contrato y nunca borradores', async () => {
    const r = await call('GET', `/api/portal/accounts/${wsA.id}/overview`, como(ownerA));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const o = r.json;
    for (const k of ['account', 'user', 'brand', 'balance', 'payment', 'quotes', 'invoices', 'subscriptions', 'services', 'plan', 'mail', 'pendingJobs', 'ai', 'requests', 'alerts', 'links']) {
      expect(o).toHaveProperty(k);
    }
    expect(o.account).toMatchObject({ id: wsA.id, name: 'Cliente A', status: 'active', country: 'ES' });
    expect(o.user).toEqual({ id: ownerA.id, email: ownerA.email });
    expect(o.invoices.map((i: Json) => i.id)).toEqual([emitida]);
    expect(o.invoices[0]).toMatchObject({ number: 'F-0001', status: 'issued', overdue: true, totalCents: 12100, concept: 'Web corporativa' });
    expect(o.balance).toMatchObject({ dueCents: 12100, overdueCents: 12100 });
    expect(o.ai).toBeNull();
    expect(o.links).toEqual({ skyway: false, mail: false });
    // Lo contratado: la cuota del plan y lo asignado hoy, sin precios ni nada interno.
    expect(Object.keys(o.plan).sort()).toEqual(['consumption', 'name', 'quota', 'usage']);
    // La condición de consumo contratada, sin precios.
    expect(Object.keys(o.plan.consumption).sort()).toEqual(['cpuCeiling', 'memoryCeilingMb', 'mode']);
    expect(Object.keys(o.plan.quota).sort()).toEqual(['cpuCores', 'diskMb', 'maxMembers', 'maxProjects', 'maxServices', 'memoryMb']);
    expect(Object.keys(o.plan.usage).sort()).toEqual(['cpuCores', 'diskMb', 'members', 'memoryMb', 'projects', 'services']);
    expect(o.plan.quota.maxProjects).toBeGreaterThan(0);
    expect(o.plan.usage.members).toBeGreaterThanOrEqual(1);
    expect(o.mail).toEqual({ enabled: false });
    expect(o.pendingJobs).toBe(0);
    const texto = JSON.stringify(o);
    expect(texto).not.toContain(borrador);
    expect(texto).not.toContain('nota interna secreta');
    expect(texto).not.toContain(ajena);
  });

  it('avisos del resumen: solo los escritos para el cliente, nunca los de operación ni los internos', async () => {
    const proyecto = createProject('Web del cliente A', 'web-cliente-a', null, wsA.id);
    const comun = { explanation: null, dedupe_key: null };
    insertAlert({ ...comun, severity: 'warning', type: 'ws_invoice_overdue', workspace_id: wsA.id, title: 'Factura vencida: Cliente A', message: '1 factura vencida por 121,00 €.' });
    // De operación (del proyecto) y de la administración (de la cuenta).
    insertAlert({ ...comun, severity: 'critical', type: 'deploy_failed', project_id: proyecto.id, title: 'Despliegue fallido', message: 'Docker no está disponible: /var/run/docker.sock' });
    insertAlert({ ...comun, severity: 'warning', type: 'service_down', project_id: proyecto.id, title: 'Servicio interrumpido', message: 'El contenedor skyway-web-1 no responde.' });
    insertAlert({ ...comun, severity: 'warning', type: 'stripe_pago_factura_anulada', workspace_id: wsA.id, title: 'Cobro sobre una factura anulada', message: 'Stripe ha cobrado la sesión cs_test_1.' });
    insertAlert({ ...comun, severity: 'info', type: 'invoice_auto_issued', workspace_id: wsA.id, title: 'Factura emitida automáticamente', message: 'Revísala antes de enviarla.' });
    insertAlert({ ...comun, severity: 'warning', type: 'ws_cancelled_paid', workspace_id: wsA.id, title: 'Cuenta cancelada regularizada', message: 'Requiere alta manual.' });
    insertAlert({ ...comun, severity: 'info', type: 'negocio', workspace_id: wsA.id, title: 'Aviso interno', message: 'Nota para la administración.' });
    insertAlert({ ...comun, severity: 'info', type: 'tipo_que_aun_no_existe', workspace_id: wsA.id, title: 'Tipo nuevo', message: 'Un tipo nuevo no llega solo al cliente.' });

    const r = await call('GET', `/api/portal/accounts/${wsA.id}/overview`, como(ownerA));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.alerts.map((a: Json) => a.title)).toEqual(['Factura vencida: Cliente A']);
    expect(Object.keys(r.json.alerts[0]).sort()).toEqual(['id', 'message', 'severity', 'title', 'ts', 'type']);
    expect(r.json.alerts[0].type).toBe('ws_invoice_overdue');
    const texto = JSON.stringify(r.json);
    for (const interno of ['docker', 'Docker', 'skyway-web-1', 'cs_test_1', 'alta manual', 'Nota para la administración', 'Tipo nuevo', 'Revísala']) {
      expect(texto, interno).not.toContain(interno);
    }
  });

  it('PDF: el propio sí; un borrador o una factura de otra cuenta, 404', async () => {
    const ok = await call('GET', `/api/portal/accounts/${wsA.id}/invoices/${emitida}/pdf`, como(ownerA));
    expect(ok.status).toBe(200);
    expect(ok.headers['content-type']).toContain('application/pdf');
    for (const id of [borrador, ajena, 'inv_no']) {
      const r = await call('GET', `/api/portal/accounts/${wsA.id}/invoices/${id}/pdf`, como(ownerA));
      expect(r.status).toBe(404);
      expect(r.json.code).toBe('invoice_not_found');
    }
  });

  it('aviso de transferencia: idempotente y avisa al administrador una sola vez', async () => {
    correo.avisos.length = 0;
    const url = `/api/portal/accounts/${wsA.id}/invoices/${emitida}/transfer-notice`;
    const a = await call('POST', url, como(ownerA));
    expect(a.status).toBe(200);
    expect(a.json.ok).toBe(true);
    expect(typeof a.json.transferNotifiedAt).toBe('number');
    const b = await call('POST', url, como(ownerA));
    expect(b.json.transferNotifiedAt).toBe(a.json.transferNotifiedAt);
    expect(correo.avisos).toHaveLength(1);
    const o = await call('GET', `/api/portal/accounts/${wsA.id}/overview`, como(ownerA));
    expect(o.json.invoices[0].transferNotifiedAt).toBe(a.json.transferNotifiedAt);
    // Ni de otra cuenta ni de un borrador.
    expect((await call('POST', `/api/portal/accounts/${wsA.id}/invoices/${ajena}/transfer-notice`, como(ownerA))).status).toBe(404);
    expect((await call('POST', `/api/portal/accounts/${wsA.id}/invoices/${borrador}/transfer-notice`, como(ownerA))).status).toBe(404);
  });

  it('el cliente corrige sus datos (auditado, con la marca del portal)', async () => {
    const r = await call('PATCH', `/api/portal/accounts/${wsA.id}/profile`, como(ownerA, { 'x-portal-client-ip': '203.0.113.7' }), {
      taxId: 'B11111119',
      address: 'Calle Mayor 1, Madrid',
      country: 'es',
      billingEmail: 'facturas@a.test',
      contactName: 'Ana',
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.account).toMatchObject({ taxId: 'B11111119', country: 'ES', billingEmail: 'facturas@a.test', contactName: 'Ana' });
    expect(getWorkspace(wsA.id)!.billing_tax_id).toBe('B11111119');
    const entrada = listAudit({ limit: 50, action: 'portal_profile_updated' })[0];
    expect(entrada.actor).toBe('duena@a.test · portal:Nubimio');
    expect(entrada.detail).toContain('203.0.113.7');
  });

  it('un campo que no es del perfil es 400 validation', async () => {
    const r = await call('PATCH', `/api/portal/accounts/${wsA.id}/profile`, como(ownerA), { status: 'active' });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('validation');
  });

  it('el propietario de otra cuenta no puede tocar la de A', async () => {
    const r = await call('PATCH', `/api/portal/accounts/${wsA.id}/profile`, como(ownerB), { taxId: 'X' });
    expect(r.status).toBe(403);
  });
});

describe('recomendaciones por correo (LSSI, art. 21)', () => {
  const url = () => `/api/portal/accounts/${wsA.id}/offers`;
  const recibe = async () => (await call('GET', `/api/portal/accounts/${wsA.id}/overview`, como(ownerA))).json.offers;

  it('están desactivadas hasta que el cliente las activa, y quedan la fecha y quién', async () => {
    expect(await recibe()).toEqual({ receive: false, rejected: false });
    const r = await call('PUT', url(), como(ownerA, { 'x-portal-client-ip': '203.0.113.7' }), { receive: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.offers).toEqual({ receive: true });
    const fecha = getWorkspace(wsA.id)!.offers_informed_at;
    expect(fecha).toBeGreaterThan(0);
    // Repetirlo no mueve la fecha del consentimiento.
    await call('PUT', url(), como(ownerA), { receive: true });
    expect(getWorkspace(wsA.id)!.offers_informed_at).toBe(fecha);
    const apunte = listAudit({ limit: 20 }).find((a) => a.action === 'portal_offers_changed')!;
    expect(apunte.actor).toContain(ownerA.email);
  });

  it('desactivarlas queda como «sin ofertas» y otro cliente no puede cambiarlas', async () => {
    expect((await call('PUT', url(), como(ownerA), { receive: false })).json.offers).toEqual({ receive: false });
    expect(getWorkspace(wsA.id)!.offers_rejected_at).toBeGreaterThan(0);
    expect((await call('PUT', url(), como(ownerB), { receive: true })).status).toBe(403);
    expect((await call('PUT', url(), como(ownerA), { receive: 'si' })).status).toBe(400);
  });
});

describe('correo (Mailway) desde el portal', () => {
  const llamadas: string[] = [];
  let modo: 'ok' | 'caido' | 'en_uso' = 'ok';
  const realFetch = globalThis.fetch;

  beforeAll(() => {
    setSetting(MAILWAY_SETTING.baseUrl, 'https://mail-panel.example.com');
    setSetting(MAILWAY_SETTING.token, 'mwt_0123abcd_secreto');
    resetMailwayCaches();
    resetPortalMailCache();
    globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      llamadas.push(`${init.method ?? 'GET'} ${url}`);
      if (modo === 'caido') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (url.includes('/api/integrations/clients/by-ref')) {
        return url.includes(encodeURIComponent(`skyway:workspace:${wsA.id}`))
          ? json(200, { client: { id: 'cli_a', name: 'Cliente A', slug: 'a', suspended: false } })
          : json(404, { error: 'No encontrado', code: 'not_found' });
      }
      if (url.endsWith('/api/integrations/clients/cli_a/summary')) {
        return json(200, {
          client: { id: 'cli_a', name: 'Cliente A', slug: 'a', externalRef: null, suspended: false },
          plan: { id: 'p', name: 'Básico', maxDomains: 2, maxMailboxes: 10, mailboxQuotaMb: 1024 },
          domains: [{ id: 'd1', clientId: 'cli_a', domain: 'a.test', status: 'active' }],
          mailboxes: [{ id: 'm1', domainId: 'd1', domain: 'a.test', localPart: 'ana', email: 'ana@a.test', displayName: 'Ana', quotaMb: 1024, status: 'active', usedBytes: 2048 }],
          apiKeys: [{ id: 'k', prefix: 'mwk_secreto' }],
          appPasswords: [],
        });
      }
      if (url.endsWith('/api/integrations/clients/cli_a/sso')) {
        if (modo === 'en_uso') return json(409, { error: 'El correo es de otro cliente', code: 'email_in_use' });
        return json(200, { url: 'https://mail-panel.example.com/acceso/tok123', expiresAt: Date.now() + 120_000, user: { id: 'u', email: 'duena@a.test', created: true } });
      }
      return json(404, { error: 'No encontrado' });
    }) as typeof fetch;
  });

  afterAll(() => {
    globalThis.fetch = realFetch;
    setSetting(MAILWAY_SETTING.baseUrl, null);
    setSetting(MAILWAY_SETTING.token, null);
    resetMailwayCaches();
    resetPortalMailCache();
  });

  it('devuelve el correo de la cuenta, sin claves ni secretos de Mailway', async () => {
    const r = await call('GET', `/api/portal/accounts/${wsA.id}/mail`, como(ownerA));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({
      enabled: true,
      plan: 'Básico',
      domains: [{ domain: 'a.test', status: 'active' }],
      mailboxes: [{ email: 'ana@a.test', usedBytes: 2048, quotaMb: 1024, status: 'active' }],
      limits: { maxMailboxes: 10, maxDomains: 2 },
    });
    expect(JSON.stringify(r.json)).not.toContain('mwk_secreto');
  });

  it('una cuenta sin cliente de correo: enabled false', async () => {
    const r = await call('GET', `/api/portal/accounts/${wsB.id}/mail`, como(ownerB));
    expect(r.json).toEqual({ enabled: false });
  });

  it('caché de 15 s: la segunda consulta no sale a Mailway y, pasado el plazo, sí', async () => {
    const antes = llamadas.length;
    await call('GET', `/api/portal/accounts/${wsA.id}/mail`, como(ownerA));
    expect(llamadas.length).toBe(antes);
    // Lo que se cambia en el panel de correo se ve en el Área a los 15 s, no al minuto.
    const ahora = Date.now();
    const reloj = vi.spyOn(Date, 'now').mockReturnValue(ahora + 16_000);
    try {
      await call('GET', `/api/portal/accounts/${wsA.id}/mail`, como(ownerA));
      expect(llamadas.length).toBeGreaterThan(antes);
    } finally {
      reloj.mockRestore();
    }
  });

  it('el salto al correo devuelve la URL de Mailway', async () => {
    const r = await call('POST', `/api/portal/accounts/${wsA.id}/sso`, como(ownerA), { target: 'mailway' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.url).toBe('https://mail-panel.example.com/acceso/tok123');
    const o = await call('GET', `/api/portal/accounts/${wsA.id}/overview`, como(ownerA));
    expect(o.json.links.mail).toBe(true);
  });

  it('si Mailway rechaza el correo del usuario: 409 sso_unavailable', async () => {
    modo = 'en_uso';
    const r = await call('POST', `/api/portal/accounts/${wsA.id}/sso`, como(ownerA), { target: 'mailway' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('sso_unavailable');
    modo = 'ok';
  });

  it('con Mailway caído el resumen sigue funcionando', async () => {
    modo = 'caido';
    resetPortalMailCache();
    resetMailwayCaches();
    const o = await call('GET', `/api/portal/accounts/${wsA.id}/overview`, como(ownerA));
    expect(o.status).toBe(200);
    expect(o.json.links.mail).toBe(false);
    resetPortalMailCache();
    // Mailway caído no es «correo no contratado»: el detalle del correo responde
    // 502 `mail_unavailable` (el resumen de arriba sigue funcionando).
    const m = await call('GET', `/api/portal/accounts/${wsA.id}/mail`, como(ownerA));
    expect(m.status).toBe(502);
    expect(m.json.code).toBe('mail_unavailable');
    modo = 'ok';
  });
});
