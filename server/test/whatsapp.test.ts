/**
 * WhatsApp de Nubimio: la API del bot con su clave `skw_` de lista cerrada, la
 * verificación de números (teléfono de la ficha o código por correo), los
 * topes, la pertenencia de lo que se pide a Mailway (con Mailway simulado), las
 * acciones de un solo uso, el PIN de Eduardo, la cola de salida y el código de
 * cliente (único, también en las cuentas que ya existían).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Correo de marca: se captura en vez de enviarse.
const correo = vi.hoisted(() => ({ enviados: [] as { to: string; subject: string; paragraphs: string[]; footnote?: string; workspaceId?: string | null }[] }));
vi.mock('../src/brandmail', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/brandmail')>();
  return {
    ...real,
    canSendMail: () => true,
    sendBrandMail: async (m: (typeof correo.enviados)[number]) => {
      correo.enviados.push(m);
      return { ok: true as const };
    },
    notifyAdmin: async () => undefined,
  };
});
// Sin Docker: el despliegue del bot solo se anota.
const despliegues = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('../src/deploy/deployer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/deploy/deployer')>();
  return {
    ...real,
    triggerDeploy: (serviceId: string) => {
      despliegues.ids.push(serviceId);
      return { id: `dep_${despliegues.ids.length}` };
    },
  };
});

import { anthropicRequestProblem } from '../src/aigateway';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { setBillingProfile, getBillingProfile } from '../src/company';
import { olvidarCorreoCuenta } from '../src/cuentacorreo';
import {
  CODIGO_CLIENTE_RE,
  closeDb,
  createInvoice,
  createProject,
  createService,
  createUser,
  createWorkspaceRow,
  getEnv,
  getWorkspace,
  initDb,
  insertApiToken,
  listAudit,
  listWorkspaces,
  negocioAll,
  negocioGet,
  negocioRun,
  setEnv,
  setSetting,
  updateWorkspace,
} from '../src/db';
import { RUTAS_GESTION } from '../src/gestionauth';
import { MAILWAY_SETTING, resetMailwayCaches, workspaceExternalRef } from '../src/mailway';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { confirmarAccion, normalizarCodigoCliente, purgarWhatsapp, RETENCION_MENSAJES_MS } from '../src/whatsapp';
import { RUTAS_WHATSAPP, hashWhatsapp, reiniciarLimiteWhatsapp } from '../src/whatsappauth';
import { finDelSilencio, lineaWhatsapp, normalizarTelefono, telefonoEnmascarado } from '../src/whatsappavisos';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
type Metodo = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const SO = { 'sec-fetch-site': 'same-origin' };
const ADMIN_WA = '34699000111';

let app: FastifyInstance;
const registradas = new Set<string>();
let admin: UserRow;
let adminCookie = '';
let skyToken = '';
let portalKey = '';
let clave = '';
let wsA: WorkspaceRow;
let wsB: WorkspaceRow;
let ownerA: UserRow;
let ownerB: UserRow;

// ---------- Mailway simulado: el doble común más alias y el envío de la configuración ----------

interface AliasFalso {
  id: string;
  clientId: string;
  domainId: string;
  email: string;
  destinations: string[];
}
const extra = { aliases: [] as AliasFalso[] };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function fetchMailway(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const method = (init.method ?? 'GET').toUpperCase();
  if (url.origin === MW_BASE && !mw.down) {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    let m: RegExpMatchArray | null;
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
    if ((m = url.pathname.match(/^\/api\/mailboxes\/([^/]+)\/setup-email$/)) && method === 'POST') {
      mw.calls.push({ method, path: url.pathname, auth: null, traefik: null, host: url.host, body });
      if (!mw.mailboxes.some((x) => x.id === m![1])) return json(404, { error: 'Buzón no encontrado.', code: 'not_found' });
      return json(200, { sent: { to: body.to, at: Date.now(), status: 'sent' }, link: { expiresAt: Date.now() + 1000, hasPassword: !!body.includePassword }, reused: false });
    }
  }
  return fakeFetch(input, init);
}

const escrituras = (frag: string) => mw.calls.filter((c) => c.path.includes(frag) && c.method !== 'GET');

async function call(method: Metodo, url: string, headers: Record<string, string>, body?: unknown) {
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

const bot = (k = clave) => ({ authorization: `Bearer ${k}` });
const sesion = () => ({ cookie: adminCookie, ...SO });
const portal = (u: UserRow) => ({ authorization: `Bearer ${portalKey}`, 'x-portal-user': u.id });

function nuevaClaveBot(): string {
  const secreto = `skw_${randomToken(24)}`;
  negocioRun(
    'INSERT INTO whatsapp_keys (id, name, key_hash, prefix, created_at, created_by, expires_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
    `wkey_${randomToken(4)}`,
    'pruebas',
    hashWhatsapp(secreto),
    secreto.slice(0, 12),
    Date.now(),
    Date.now() + 86_400_000,
  );
  return secreto;
}

function factura(ws: WorkspaceRow, numero: string, status: 'issued' | 'draft' | 'paid' = 'issued') {
  return createInvoice({
    workspace_id: ws.id,
    period_start: 0,
    period_end: 1,
    status,
    number: numero,
    currency: 'EUR',
    subtotal_cents: 12000,
    tax_cents: 2520,
    tax_rate: 21,
    total_cents: 14520,
    lines: '[]',
    issued_at: Date.now(),
  });
}

const codigoDelCorreo = () => {
  const ultimo = correo.enviados.at(-1);
  return /(\d{6})/.exec(ultimo?.paragraphs.join(' ') ?? '')?.[1] ?? null;
};

const salidaPara = (waId: string) => negocioAll<{ id: string; texto: string; tipo: string; estado: string }>('SELECT * FROM whatsapp_salida WHERE wa_id = ? ORDER BY created_at', waId);

beforeAll(async () => {
  initDb();
  vi.stubGlobal('fetch', vi.fn(fetchMailway));
  admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  wsA = createWorkspaceRow('Panadería Ruiz', { billing_email: 'maria@ruiz.test' });
  wsB = createWorkspaceRow('Taller Gómez', { billing_email: 'pepe@gomez.test' });
  updateWorkspace(wsA.id, { contact_phone: '600 11 22 33', contact_name: 'María' });
  wsA = getWorkspace(wsA.id)!;
  wsB = getWorkspace(wsB.id)!;
  ownerA = createUser('maria@ruiz.test', hashPassword('secreto123'), 'owner', wsA.id);
  ownerB = createUser('pepe@gomez.test', hashPassword('secreto123'), 'owner', wsB.id);
  createProject('Web A', 'web-a', null, wsA.id);

  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  resetMailwayCaches();
  mw.clients.push(
    { id: 'cli_a', name: 'Cuenta · A', slug: 'a', externalRef: workspaceExternalRef(wsA.id), suspended: false, planId: 'pln_1' },
    { id: 'cli_b', name: 'Cuenta · B', slug: 'b', externalRef: workspaceExternalRef(wsB.id), suspended: false, planId: 'pln_1' },
  );
  mw.domains.push(
    { id: 'dom_a', clientId: 'cli_a', domain: 'ruiz.test', status: 'active', ownershipVerifiedAt: 1 },
    { id: 'dom_b', clientId: 'cli_b', domain: 'gomez.test', status: 'active', ownershipVerifiedAt: 1 },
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
  mw.mailboxes.push(buzon('mbx_a1', 'dom_a', 'ruiz.test', 'tienda'), buzon('mbx_b1', 'dom_b', 'gomez.test', 'taller'));

  app = buildApp();
  app.addHook('onRoute', (r) => {
    for (const m of Array.isArray(r.method) ? r.method : [r.method]) registradas.add(`${m} ${r.url}`);
  });
  await app.ready();
  const login = await call('POST', '/api/auth/login', SO, { email: admin.email, password: 'secreto123' });
  expect(login.status).toBe(200);
  adminCookie = String(login.headers['set-cookie']).split(';')[0];
  skyToken = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(skyToken), prefix: skyToken.slice(0, 12), expires_at: null });
  const k = await call('POST', '/api/portal-admin/keys', sesion(), { name: 'Nubimio' });
  portalKey = k.json.key;
  // WhatsApp activo con el número de Eduardo y el público.
  const a = await call('PUT', '/api/whatsapp/ajustes', sesion(), { activo: true, adminNumber: '+34 699 000 111', numeroPublico: '600 99 88 77', silencio: { desde: '00:00', hasta: '00:00' } });
  expect(a.status, a.raw).toBe(200);
  clave = nuevaClaveBot();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});

beforeEach(() => {
  mw.calls = [];
  correo.enviados = [];
  despliegues.ids = [];
  reiniciarLimiteWhatsapp();
  olvidarCorreoCuenta();
});

// ======================= piezas sueltas =======================

describe('teléfonos, códigos y silencio', () => {
  it('normaliza a E.164 sin «+», con España por defecto', () => {
    expect(normalizarTelefono('600 11 22 33')).toBe('34600112233');
    expect(normalizarTelefono('+34 600-11-22-33')).toBe('34600112233');
    expect(normalizarTelefono('0034600112233')).toBe('34600112233');
    expect(normalizarTelefono('34600112233')).toBe('34600112233');
    expect(normalizarTelefono('12345')).toBeNull();
    expect(normalizarTelefono('')).toBeNull();
    expect(telefonoEnmascarado('34600112233')).toBe('+34 ··· ·· 22 33');
  });

  it('el código de cliente escrito a mano se entiende', () => {
    expect(normalizarCodigoCliente('nb-7k4q')).toBe('NB-7K4Q');
    expect(normalizarCodigoCliente('7K4Q')).toBe('NB-7K4Q');
    expect(normalizarCodigoCliente('NB-0000')).toBeNull();
  });

  it('un aviso no urgente espera al final del horario de silencio', () => {
    // 23:30 en Madrid en invierno es 22:30 UTC.
    const noche = Date.UTC(2026, 11, 21, 22, 30);
    const sale = finDelSilencio(noche, { desde: '22:00', hasta: '08:00' });
    expect(new Date(sale).toISOString()).toBe('2026-12-22T07:00:00.000Z');
    const dia = Date.UTC(2026, 11, 21, 10, 0);
    expect(finDelSilencio(dia, { desde: '22:00', hasta: '08:00' })).toBe(dia);
  });
});

describe('código de cliente', () => {
  it('cada cuenta tiene uno, único y con el formato NB-XXXX', () => {
    const codigos = listWorkspaces().map((w) => w.client_code);
    for (const c of codigos) expect(c).toMatch(CODIGO_CLIENTE_RE);
    expect(new Set(codigos).size).toBe(codigos.length);
    const nueva = createWorkspaceRow('Recién creada');
    expect(nueva.client_code).toMatch(CODIGO_CLIENTE_RE);
  });
});

// ======================= clave del bot =======================

describe('clave skw_ y variables del bot', () => {
  it('la lista cerrada solo nombra rutas que existen', () => {
    for (const ruta of RUTAS_WHATSAPP) expect(registradas.has(ruta), ruta).toBe(true);
  });

  it('no abre nada fuera de la lista ni cuenta como persona', async () => {
    for (const [m, url] of [
      ['GET', '/api/workspaces'],
      ['GET', `/api/workspaces/${wsA.id}/invoices`],
      ['PATCH', `/api/workspaces/${wsA.id}`],
      ['PUT', '/api/billing/profile'],
      ['GET', '/api/whatsapp/ajustes'],
      ['POST', '/api/whatsapp/clave'],
      ['GET', '/api/whatsapp/conversaciones'],
      ['DELETE', `/api/workspaces/${wsA.id}/whatsapp/numeros/x`],
      ['GET', '/api/auth/me'],
      ['POST', '/api/tokens'],
    ] as [Metodo, string][]) {
      const r = await call(m, url, bot(), m === 'GET' || m === 'DELETE' ? undefined : {});
      expect(r.status, `${m} ${url}`).toBe(403);
      expect(r.json.code).toBe('whatsapp_route_forbidden');
    }
  });

  it('una clave revocada o inventada no abre nada, y un token sky_ no abre la API del bot', async () => {
    expect((await call('GET', '/api/whatsapp/bot/config', bot(`skw_${randomToken(24)}`))).status).toBe(401);
    expect((await call('GET', '/api/whatsapp/bot/config', { authorization: `Bearer ${skyToken}` })).status).toBe(401);
    const r = await call('GET', '/api/whatsapp/bot/config', bot());
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ activo: true, adminNumber: ADMIN_WA, silencio: { desde: '00:00', hasta: '00:00' }, topeIaDiario: 500, topeAccionesDiario: 200 });
  });

  it('se emite solo con la sesión del navegador, va al servicio del bot y nunca sale de Skyway', async () => {
    expect((await call('POST', '/api/whatsapp/clave', { authorization: `Bearer ${skyToken}` })).status).toBe(403);
    // Sin servicio elegido no hay dónde guardarla.
    expect((await call('POST', '/api/whatsapp/clave', sesion())).json.code).toBe('sin_servicio');
    const p = createProject('WhatsApp', 'whatsapp');
    const s = createService(p.id, 'bot', 'bot', 'git', { repoUrl: 'https://github.com/acme/bot', branch: 'main', port: 3000, domains: ['wa.nubimio.test'], webhookSecret: 'x' } as never);
    setEnv(s.id, { WHATSAPP_GRAPH_VERSION: 'v99.0' });
    const aj = await call('PUT', '/api/whatsapp/ajustes', sesion(), { serviceId: s.id, token: 'EAAG-token-de-meta', appSecret: 'secreto-app', phoneNumberId: '1234567890' });
    expect(aj.status, aj.raw).toBe(200);
    expect(aj.json.variables.escritas).toEqual(['WHATSAPP_APP_SECRET', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_TOKEN', 'WHATSAPP_VERIFY_TOKEN']);
    // La puesta a mano no se pisa.
    expect(aj.json.variables.manuales).toEqual(['WHATSAPP_GRAPH_VERSION']);
    expect(despliegues.ids).toEqual([s.id]);
    expect(JSON.stringify(aj.json)).not.toContain('EAAG-token-de-meta');
    expect(aj.json.ajustes.hasToken).toBe(true);
    expect(aj.json.ajustes.webhookUrl).toBe('https://wa.nubimio.test/webhook');

    const r = await call('POST', '/api/whatsapp/clave', sesion());
    expect(r.status, r.raw).toBe(200);
    const env = getEnv(s.id);
    expect(env.SKYWAY_WHATSAPP_KEY).toMatch(/^skw_[0-9a-f]{48}$/);
    expect(env.WHATSAPP_GRAPH_VERSION).toBe('v99.0');
    expect(r.raw).not.toContain(env.SKYWAY_WHATSAPP_KEY);
    expect(JSON.stringify(negocioAll('SELECT * FROM whatsapp_keys'))).not.toContain(env.SKYWAY_WHATSAPP_KEY);
    expect(JSON.stringify(listAudit({ limit: 500 }))).not.toContain(env.SKYWAY_WHATSAPP_KEY);
    // La nueva vale; la de las pruebas quedó revocada al emitir otra.
    expect((await call('GET', '/api/whatsapp/bot/config', bot(env.SKYWAY_WHATSAPP_KEY))).status).toBe(200);
    expect((await call('GET', '/api/whatsapp/bot/config', bot())).status).toBe(401);
    clave = env.SKYWAY_WHATSAPP_KEY;
  });
});

// ======================= verificación =======================

describe('verificación del número', () => {
  it('sin verificar no hay ficha ni acciones', async () => {
    const f = await call('GET', '/api/whatsapp/bot/ficha?waId=34611000001', bot());
    expect(f.status).toBe(404);
    expect(f.json.code).toBe('no_verificado');
    const a = await call('POST', '/api/whatsapp/bot/acciones', bot(), { waId: '34611000001', tipo: 'transferencia', params: { facturaId: 'x' } });
    expect(a.status).toBe(404);
  });

  it('con el teléfono de la ficha queda vinculado y se avisa por correo al titular', async () => {
    const r = await call('POST', '/api/whatsapp/bot/verificar', bot(), { waId: '34600112233', codigoCliente: wsA.client_code!.toLowerCase() });
    expect(r.json).toEqual({ resultado: 'vinculado' });
    const aviso = correo.enviados.find((c) => c.to === 'maria@ruiz.test');
    expect(aviso?.paragraphs[0]).toContain('Se ha vinculado el número +34 ··· ·· 22 33 a su cuenta de Nubimio');
    const e = await call('POST', '/api/whatsapp/bot/entrada', bot(), { waId: '34600112233', wamid: 'wamid.1', tipo: 'texto', texto: 'Hola' });
    expect(e.json.identidad).toEqual({ estado: 'verificado', esAdmin: false, cuenta: { codigo: wsA.client_code, nombre: 'Panadería Ruiz', contacto: 'María' } });
    expect(e.json.primeraVez).toBe(true);
    // Idempotente por wamid.
    const otra = await call('POST', '/api/whatsapp/bot/entrada', bot(), { waId: '34600112233', wamid: 'wamid.1', tipo: 'texto', texto: 'Hola' });
    expect(otra.json.duplicado).toBe(true);
    expect(otra.json.primeraVez).toBe(false);
  });

  it('sin el teléfono, código de 6 cifras al correo; responde igual exista o no el código de cliente', async () => {
    const inexistente = await call('POST', '/api/whatsapp/bot/verificar', bot(), { waId: '34622000002', codigoCliente: 'NB-ZZZZ' });
    expect(inexistente.json).toEqual({ resultado: 'pendiente' });
    expect(correo.enviados).toHaveLength(0);
    const r = await call('POST', '/api/whatsapp/bot/verificar', bot(), { waId: '34622000002', codigoCliente: wsB.client_code });
    expect(r.json).toEqual({ resultado: 'pendiente' });
    expect(correo.enviados[0].to).toBe('pepe@gomez.test');
    const seis = codigoDelCorreo()!;
    expect(correo.enviados[0].paragraphs[0]).toBe(`Su código de verificación de WhatsApp es ${seis}. Caduca en 10 minutos y solo puede usarse una vez.`);
    // Solo el hash en la base.
    expect(JSON.stringify(negocioAll('SELECT * FROM whatsapp_verifications'))).not.toContain(seis);
    const mal = seis === '000000' ? '111111' : '000000';
    expect((await call('POST', '/api/whatsapp/bot/confirmar-codigo', bot(), { waId: '34622000002', codigo: mal })).json.resultado).toBe('incorrecto');
    // El código no vale desde otro número.
    expect((await call('POST', '/api/whatsapp/bot/confirmar-codigo', bot(), { waId: '34633000003', codigo: seis })).json.resultado).toBe('incorrecto');
    expect((await call('POST', '/api/whatsapp/bot/confirmar-codigo', bot(), { waId: '34622000002', codigo: seis })).json.resultado).toBe('vinculado');
    // Un solo uso.
    expect((await call('POST', '/api/whatsapp/bot/confirmar-codigo', bot(), { waId: '34622000002', codigo: seis })).json.resultado).toBe('incorrecto');
    expect(negocioGet<{ method: string }>("SELECT method FROM whatsapp_numbers WHERE wa_id = '34622000002'")?.method).toBe('correo');
  });

  it('3 códigos por cuenta y día', async () => {
    // Ya se mandó uno a la cuenta B; dos más y el cuarto no sale.
    for (const wa of ['34644000004', '34655000005']) {
      await call('POST', '/api/whatsapp/bot/verificar', bot(), { waId: wa, codigoCliente: wsB.client_code });
    }
    expect(correo.enviados).toHaveLength(2);
    const r = await call('POST', '/api/whatsapp/bot/verificar', bot(), { waId: '34666000006', codigoCliente: wsB.client_code });
    expect(r.json.resultado).toBe('pendiente');
    expect(correo.enviados).toHaveLength(2);
  });

  it('5 intentos por número y hora: 24 h de bloqueo y aviso a Eduardo', async () => {
    const wa = '34677000007';
    for (let i = 0; i < 5; i++) {
      expect((await call('POST', '/api/whatsapp/bot/verificar', bot(), { waId: wa, codigoCliente: 'NB-ZZZZ' })).json.resultado).toBe('pendiente');
    }
    expect((await call('POST', '/api/whatsapp/bot/verificar', bot(), { waId: wa, codigoCliente: wsA.client_code })).json.resultado).toBe('bloqueado');
    // Bloqueado aunque ahora acierte con el teléfono de otra cuenta o el código.
    expect((await call('POST', '/api/whatsapp/bot/confirmar-codigo', bot(), { waId: wa, codigo: '123456' })).json.resultado).toBe('bloqueado');
    const e = await call('POST', '/api/whatsapp/bot/entrada', bot(), { waId: wa, wamid: 'wamid.bloq', tipo: 'texto', texto: 'x' });
    expect(e.json.identidad.estado).toBe('bloqueado');
    expect(salidaPara(ADMIN_WA).some((s) => s.texto.includes('Se ha bloqueado 24 horas el número +34 ··· ·· 00 07'))).toBe(true);
  });
});

// ======================= ficha y acciones =======================

describe('ficha común y acciones', () => {
  it('la ficha es la de la cuenta del número, sin notas ni costes', async () => {
    factura(wsA, 'FAC-2027-0012');
    factura(wsA, 'BORRADOR-1', 'draft');
    updateWorkspace(wsA.id, { notes: 'nota interna secreta' });
    const r = await call('GET', '/api/whatsapp/bot/ficha?waId=34600112233', bot());
    expect(r.status, r.raw).toBe(200);
    expect(r.json.codigo).toBe(wsA.client_code);
    expect(r.json.facturas.map((f: Json) => f.numero)).toEqual(['FAC-2027-0012']);
    expect(r.json.facturas[0]).toMatchObject({ estado: 'issued', totalCents: 14520, pagable: true });
    expect(r.json.correo.buzones.map((b: Json) => b.direccion)).toEqual(['tienda@ruiz.test']);
    expect(r.json.dominios).toEqual([{ nombre: 'ruiz.test', web: false, correo: true }]);
    expect(r.raw).not.toContain('nota interna');
    expect(r.raw).not.toContain('taller@gomez.test');
  });

  it('una factura de otra cuenta responde no_encontrado', async () => {
    const ajena = factura(wsB, 'FAC-B-1');
    const r = await call('POST', '/api/whatsapp/bot/acciones', bot(), { waId: '34600112233', tipo: 'enlace_pago', params: { facturaId: ajena.id } });
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ error: 'No se ha encontrado.', code: 'no_encontrado' });
    // El cuerpo no admite un id de cuenta ni nada fuera del contrato.
    const mio = negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE number = 'FAC-2027-0012'")!;
    const conCuenta = await call('POST', '/api/whatsapp/bot/acciones', bot(), { waId: '34600112233', tipo: 'transferencia', params: { facturaId: mio.id, workspaceId: wsB.id } });
    expect(conCuenta.status).toBe(400);
  });

  it('transferencia: un id de un solo uso, solo para el mismo número, con el importe de la factura', async () => {
    setBillingProfile({ ...getBillingProfile(), iban: 'ES9121000418450200051332', companyName: 'Nubimio SL' });
    const inv = negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE number = 'FAC-2027-0012'")!;
    const p = await call('POST', '/api/whatsapp/bot/acciones', bot(), { waId: '34600112233', tipo: 'transferencia', params: { facturaId: inv.id } });
    expect(p.status, p.raw).toBe(200);
    expect(p.json.resumen).toContain('FAC-2027-0012, de 145,20');
    expect(p.json.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    // Otro número (aunque esté verificado en otra cuenta) no puede confirmarla.
    const otro = await call('POST', `/api/whatsapp/bot/acciones/${p.json.id}/confirmar`, bot(), { waId: '34622000002' });
    expect(otro.status).toBe(404);
    const ok = await call('POST', `/api/whatsapp/bot/acciones/${p.json.id}/confirmar`, bot(), { waId: '34600112233' });
    expect(ok.status, ok.raw).toBe(200);
    expect(ok.json.resultado).toBe('hecho');
    expect(ok.json.texto).toContain('IBAN: ES9121000418450200051332');
    expect(ok.json.texto).toContain('Importe: 145,20');
    expect(ok.json.texto).toContain('Concepto: FAC-2027-0012');
    const otraVez = await call('POST', `/api/whatsapp/bot/acciones/${p.json.id}/confirmar`, bot(), { waId: '34600112233' });
    expect(otraVez.status).toBe(410);
    expect(listAudit({ limit: 50 }).some((a) => a.action === 'whatsapp_accion_transferencia')).toBe(true);
  });

  it('caduca a los 10 minutos', async () => {
    const inv = negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE number = 'FAC-2027-0012'")!;
    const p = await call('POST', '/api/whatsapp/bot/acciones', bot(), { waId: '34600112233', tipo: 'transferencia', params: { facturaId: inv.id } });
    await expect(confirmarAccion(p.json.id, '34600112233', Date.now() + 11 * 60_000)).rejects.toMatchObject({ code: 'accion_caducada' });
  });

  it('Mailway: un buzón o un destino de otra cuenta no llega a Mailway', async () => {
    const ajeno = await call('POST', '/api/whatsapp/bot/acciones', bot(), { waId: '34600112233', tipo: 'reenviar_configuracion', params: { buzonId: 'mbx_b1' } });
    expect(ajeno.status).toBe(404);
    expect(ajeno.json.code).toBe('no_encontrado');
    const alias = await call('POST', '/api/whatsapp/bot/acciones', bot(), {
      waId: '34600112233',
      tipo: 'crear_alias',
      params: { dominio: 'ruiz.test', alias: 'pedidos', destino: 'taller@gomez.test' },
    });
    expect(alias.status).toBe(404);
    const dominioAjeno = await call('POST', '/api/whatsapp/bot/acciones', bot(), { waId: '34600112233', tipo: 'crear_buzon', params: { dominio: 'gomez.test', usuario: 'nuevo' } });
    expect(dominioAjeno.status).toBe(404);
    expect(mw.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('Mailway: reenviar la configuración y crear un alias de la cuenta, tras confirmar', async () => {
    const p = await call('POST', '/api/whatsapp/bot/acciones', bot(), { waId: '34600112233', tipo: 'reenviar_configuracion', params: { buzonId: 'mbx_a1' } });
    expect(p.status, p.raw).toBe(200);
    expect(escrituras('setup-email')).toHaveLength(0);
    const ok = await call('POST', `/api/whatsapp/bot/acciones/${p.json.id}/confirmar`, bot(), { waId: '34600112233' });
    expect(ok.json.resultado, ok.raw).toBe('hecho');
    expect(escrituras('setup-email')[0].body).toEqual({ to: 'maria@ruiz.test', includePassword: false });
    expect(ok.raw).not.toMatch(/password|contraseña:/i);

    const a = await call('POST', '/api/whatsapp/bot/acciones', bot(), {
      waId: '34600112233',
      tipo: 'crear_alias',
      params: { dominio: 'ruiz.test', alias: 'pedidos', destino: 'tienda@ruiz.test' },
    });
    expect(a.status, a.raw).toBe(200);
    const hecho = await call('POST', `/api/whatsapp/bot/acciones/${a.json.id}/confirmar`, bot(), { waId: '34600112233' });
    expect(hecho.json.texto).toBe('Se ha creado el alias pedidos@ruiz.test, que entrega el correo en tienda@ruiz.test.');
    expect(escrituras('/api/aliases')[0].body).toEqual({ domainId: 'dom_a', localPart: 'pedidos', destinations: ['tienda@ruiz.test'] });
  });

  it('tope diario de acciones', async () => {
    const aj = await call('PUT', '/api/whatsapp/ajustes', sesion(), { topeAccionesDiario: 1 });
    expect(aj.status).toBe(200);
    const inv = negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE number = 'FAC-2027-0012'")!;
    const r = await call('POST', '/api/whatsapp/bot/acciones', bot(), { waId: '34600112233', tipo: 'transferencia', params: { facturaId: inv.id } });
    expect(r.status).toBe(429);
    expect(r.json.code).toBe('tope_acciones');
    await call('PUT', '/api/whatsapp/ajustes', sesion(), { topeAccionesDiario: 200 });
  });
});

// ======================= Eduardo y la cola =======================

describe('derivación, cola de salida y PIN', () => {
  let avisoId = '';

  it('derivar: la conversación pasa a persona y Eduardo recibe el aviso en la cola', async () => {
    const r = await call('POST', '/api/whatsapp/bot/derivar', bot(), { waId: '34600112233', motivo: 'Quiere cambiar el diseño' });
    expect(r.json).toEqual({ ok: true });
    const conv = negocioGet<{ estado: string }>("SELECT estado FROM whatsapp_conversations WHERE wa_id = '34600112233'")!;
    expect(conv.estado).toBe('persona');
    const s = await call('GET', '/api/whatsapp/bot/salida?limite=20', bot());
    const aviso = s.json.mensajes.find((m: Json) => m.texto.includes('Quiere cambiar el diseño'));
    expect(aviso.waId).toBe(ADMIN_WA);
    // Eduardo no ha escrito en 24 h: va como plantilla.
    expect(aviso.plantilla).toEqual({ nombre: 'aviso_nubimio', idioma: 'es', variables: [aviso.texto] });
    avisoId = aviso.id;
    // Reservado: una segunda lectura no lo vuelve a dar.
    const s2 = await call('GET', '/api/whatsapp/bot/salida', bot());
    expect(s2.json.mensajes.some((m: Json) => m.id === avisoId)).toBe(false);
    expect((await call('POST', `/api/whatsapp/bot/salida/${avisoId}`, bot(), { estado: 'enviado', wamid: 'wamid.aviso' })).json).toEqual({ ok: true });
    // La bandeja la pone primero.
    const b = await call('GET', '/api/whatsapp/conversaciones', sesion());
    expect(b.json.conversaciones[0].estado).toBe('persona');
    expect(b.json.pendientes).toBe(1);
  });

  it('el PIN: solo el número de Eduardo, y la consulta lo exige salvo «pendientes»', async () => {
    expect((await call('POST', '/api/whatsapp/bot/admin/pin', bot(), { waId: '34600112233', pin: '123456' })).status).toBe(404);
    const pend = await call('GET', `/api/whatsapp/bot/admin/consulta?waId=${ADMIN_WA}&que=pendientes`, bot());
    expect(pend.status).toBe(200);
    expect(pend.json.texto).toContain('Quiere cambiar el diseño');
    const sinPin = await call('GET', `/api/whatsapp/bot/admin/consulta?waId=${ADMIN_WA}&que=cliente&codigo=${wsA.client_code}`, bot());
    expect(sinPin.status).toBe(403);
    expect(sinPin.json.code).toBe('pin_requerido');
    // Sin PIN configurado, ninguno vale.
    expect((await call('POST', '/api/whatsapp/bot/admin/pin', bot(), { waId: ADMIN_WA, pin: '123456' })).json.resultado).toBe('incorrecto');
    expect((await call('PUT', '/api/whatsapp/pin', { authorization: `Bearer ${skyToken}` }, { pin: '246810' })).status).toBe(403);
    expect((await call('PUT', '/api/whatsapp/pin', sesion(), { pin: '246810' })).status).toBe(200);
    expect(JSON.stringify((await call('GET', '/api/whatsapp/ajustes', sesion())).json)).not.toContain('scrypt');
    expect((await call('POST', '/api/whatsapp/bot/admin/pin', bot(), { waId: ADMIN_WA, pin: '246810' })).json.resultado).toBe('ok');
    const ficha = await call('GET', `/api/whatsapp/bot/admin/consulta?waId=${ADMIN_WA}&que=cliente&codigo=${wsA.client_code}`, bot());
    expect(ficha.status, ficha.raw).toBe(200);
    expect(ficha.json.texto).toContain('Panadería Ruiz');
  });

  it('Eduardo responde citando el aviso y el cliente lo recibe con su firma', async () => {
    const r = await call('POST', '/api/whatsapp/bot/admin/responder', bot(), { waId: ADMIN_WA, citaWamid: 'wamid.aviso', texto: 'Le llamo mañana.' });
    expect(r.status, r.raw).toBe(200);
    const s = salidaPara('34600112233');
    expect(s.at(-1)?.texto).toBe('Eduardo, de Nubimio: Le llamo mañana.');
    expect(s.at(-1)?.tipo).toBe('respuesta');
    const conv = negocioGet<{ id: string }>("SELECT id FROM whatsapp_conversations WHERE wa_id = '34600112233'")!;
    expect((await call('POST', '/api/whatsapp/bot/admin/cerrar', bot(), { waId: ADMIN_WA, conversacionId: conv.id })).status).toBe(200);
    expect(negocioGet<{ estado: string }>('SELECT estado FROM whatsapp_conversations WHERE id = ?', conv.id)!.estado).toBe('bot');
  });

  it('responder con la conversación del propio Eduardo no envía nada', async () => {
    await call('POST', '/api/whatsapp/bot/entrada', bot(), { waId: ADMIN_WA, wamid: 'wamid.propio', tipo: 'texto', texto: 'pendientes' });
    const propia = negocioGet<{ id: string }>('SELECT id FROM whatsapp_conversations WHERE wa_id = ?', ADMIN_WA)!;
    expect(propia).toBeTruthy();
    const antes = salidaPara(ADMIN_WA).length;
    const r = await call('POST', '/api/whatsapp/bot/admin/responder', bot(), { waId: ADMIN_WA, conversacionId: propia.id, texto: 'Hola' });
    expect(r.status).toBe(404);
    expect(salidaPara(ADMIN_WA).length).toBe(antes);
  });

  it('5 fallos del PIN: una hora de bloqueo y aviso', async () => {
    let ultimo = '';
    for (let i = 0; i < 5; i++) ultimo = (await call('POST', '/api/whatsapp/bot/admin/pin', bot(), { waId: ADMIN_WA, pin: '000000' })).json.resultado;
    expect(ultimo).toBe('bloqueado');
    expect((await call('POST', '/api/whatsapp/bot/admin/pin', bot(), { waId: ADMIN_WA, pin: '246810' })).json.resultado).toBe('bloqueado');
    // El bloqueo retira también el PIN que valía.
    expect((await call('GET', `/api/whatsapp/bot/admin/consulta?waId=${ADMIN_WA}&que=saldo`, bot())).status).toBe(403);
    expect(salidaPara(ADMIN_WA).some((s) => s.texto.includes('Se ha bloqueado una hora el PIN'))).toBe(true);
  });

  it('un fallo de envío se reintenta y a los tres queda fallido', async () => {
    const s = await call('GET', '/api/whatsapp/bot/salida', bot());
    const m = s.json.mensajes[0];
    for (let i = 0; i < 3; i++) await call('POST', `/api/whatsapp/bot/salida/${m.id}`, bot(), { estado: 'fallido', error: 'Meta 131047' });
    expect(negocioGet<{ estado: string }>('SELECT estado FROM whatsapp_salida WHERE id = ?', m.id)!.estado).toBe('fallido');
  });
});

// ======================= panel, portal y gestión =======================

describe('panel, Área de clientes y gestión', () => {
  it('la bandeja responde y cierra desde el panel', async () => {
    const conv = negocioGet<{ id: string }>("SELECT id FROM whatsapp_conversations WHERE wa_id = '34600112233'")!;
    const d = await call('GET', `/api/whatsapp/conversaciones/${conv.id}`, sesion());
    expect(d.json.mensajes.some((m: Json) => m.texto === 'Hola' && m.autor === 'cliente')).toBe(true);
    const r = await call('POST', `/api/whatsapp/conversaciones/${conv.id}/responder`, sesion(), { texto: 'Ya está hecho.' });
    expect(r.json.conversacion.estado).toBe('persona');
    const c = await call('POST', `/api/whatsapp/conversaciones/${conv.id}/cerrar`, sesion());
    expect(c.json.conversacion.estado).toBe('cerrada');
  });

  it('gestión abre la bandeja y nada más del WhatsApp', () => {
    const del = [...RUTAS_GESTION].filter((r) => r.includes('/whatsapp'));
    expect(del.sort()).toEqual([
      'GET /api/whatsapp/conversaciones',
      'GET /api/whatsapp/conversaciones/:id',
      'POST /api/whatsapp/conversaciones/:id/cerrar',
      'POST /api/whatsapp/conversaciones/:id/responder',
    ]);
  });

  it('ficha del cliente en el panel: código y números (quitar)', async () => {
    const r = await call('GET', `/api/workspaces/${wsA.id}/whatsapp`, sesion());
    expect(r.json.codigo).toBe(wsA.client_code);
    expect(r.json.numeros).toHaveLength(1);
    expect(r.json.numeros[0].numero).toBe('+34 ··· ·· 22 33');
    // El número de una cuenta no se quita desde otra.
    expect((await call('DELETE', `/api/workspaces/${wsB.id}/whatsapp/numeros/${r.json.numeros[0].id}`, sesion())).status).toBe(404);
  });

  it('Área de clientes: código, número de contacto y números; solo los suyos', async () => {
    const r = await call('GET', `/api/portal/accounts/${wsB.id}/whatsapp`, portal(ownerB));
    expect(r.status, r.raw).toBe(200);
    expect(r.json).toMatchObject({ activo: true, codigo: wsB.client_code, numeroPublico: '+34 600 99 88 77' });
    expect(r.json.linea).toBe(`Hable con nosotros por WhatsApp: +34 600 99 88 77. Su código de cliente es ${wsB.client_code}.`);
    const deA = (await call('GET', `/api/workspaces/${wsA.id}/whatsapp`, sesion())).json.numeros[0].id;
    expect((await call('DELETE', `/api/portal/accounts/${wsB.id}/whatsapp/numeros/${deA}`, portal(ownerB))).status).toBe(404);
    expect((await call('GET', `/api/portal/accounts/${wsA.id}/whatsapp`, portal(ownerB))).status).toBe(403);
    const propio = r.json.numeros[0].id;
    expect((await call('DELETE', `/api/portal/accounts/${wsB.id}/whatsapp/numeros/${propio}`, portal(ownerB))).status).toBe(200);
    expect((await call('GET', '/api/whatsapp/bot/ficha?waId=34622000002', bot())).status).toBe(404);
    void ownerA;
  });

  it('la línea de los correos y facturas solo con WhatsApp activo y número', async () => {
    expect(lineaWhatsapp('NB-7K4Q')).toBe('Hable con nosotros por WhatsApp: +34 600 99 88 77. Su código de cliente es NB-7K4Q.');
    await call('PUT', '/api/whatsapp/ajustes', sesion(), { numeroPublico: '' });
    expect(lineaWhatsapp('NB-7K4Q')).toBeNull();
    await call('PUT', '/api/whatsapp/ajustes', sesion(), { numeroPublico: '600998877' });
  });
});

// ======================= pasarela de IA =======================

describe('pasarela de IA con las herramientas del bot', () => {
  it('admite herramientas del cliente con caché y esfuerzo, y rechaza las del proveedor', () => {
    const cuerpo = {
      model: 'claude-haiku-5-5',
      max_tokens: 1024,
      output_config: { effort: 'low' },
      system: [{ type: 'text', text: 'Soy el asistente con IA de Nubimio.', cache_control: { type: 'ephemeral' } }],
      tools: [
        { name: 'ver_facturas', description: 'Facturas de la cuenta', input_schema: { type: 'object', properties: {} } },
        { name: 'pedir_ayuda', description: 'Pasa a un modelo mayor', input_schema: { type: 'object', properties: {} }, cache_control: { type: 'ephemeral' } },
      ],
      messages: [{ role: 'user', content: 'Hola' }],
    };
    expect(anthropicRequestProblem(cuerpo, undefined)).toBeNull();
    expect(anthropicRequestProblem({ ...cuerpo, tools: [...cuerpo.tools, { type: 'web_search_20250305', name: 'web_search' }] }, undefined)).toMatch(/servidor del proveedor/);
  });
});

// ======================= purga y migración =======================

describe('purga y migración', () => {
  it('los mensajes de más de 12 meses se purgan', () => {
    const conv = negocioGet<{ id: string }>("SELECT id FROM whatsapp_conversations WHERE wa_id = '34600112233'")!;
    negocioRun(
      "INSERT INTO whatsapp_messages (id, conversation_id, wa_id, direccion, autor, tipo, texto, created_at) VALUES ('wam_viejo', ?, '34600112233', 'in', 'cliente', 'texto', 'antiguo', ?)",
      conv.id,
      Date.now() - RETENCION_MENSAJES_MS - 1000,
    );
    purgarWhatsapp();
    expect(negocioGet("SELECT id FROM whatsapp_messages WHERE id = 'wam_viejo'")).toBeUndefined();
    expect(negocioGet("SELECT id FROM whatsapp_messages WHERE texto = 'Hola'")).toBeDefined();
  });

  it('las cuentas que ya existían reciben su código al arrancar, sin cambiar los que ya tenían', () => {
    const antes = getWorkspace(wsA.id)!.client_code;
    negocioRun('UPDATE workspaces SET client_code = NULL WHERE id = ?', wsB.id);
    closeDb();
    initDb();
    expect(getWorkspace(wsA.id)!.client_code).toBe(antes);
    expect(getWorkspace(wsB.id)!.client_code).toMatch(CODIGO_CLIENTE_RE);
  });
});
