/**
 * WhatsApp de Nubimio: la API del bot con su clave `skw_` de lista cerrada, la
 * verificación de números (teléfono de la ficha o código por correo), los
 * topes, la pertenencia de lo que se pide a Mailway (con Mailway simulado), las
 * acciones de un solo uso, el PIN de Eduardo, la cola de salida y el código de
 * cliente (único, también en las cuentas que ya existían).
 */
import crypto from 'crypto';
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
vi.mock('../src/correo', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/correo')>()), mailReady: () => true }));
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
import { savePortalSettings } from '../src/brandmail';
import { setBillingProfile, getBillingProfile } from '../src/company';
import { olvidarCorreoCuenta } from '../src/cuentacorreo';
import { DECLARACION_CAMBIO } from '../src/declaracioncambio';
import {
  CODIGO_CLIENTE_RE,
  closeDb,
  createInvoice,
  createProduct,
  createSubscription,
  createProject,
  createService,
  createUser,
  createWorkspaceRow,
  getEnv,
  getWorkspace,
  initDb,
  insertApiToken,
  insertGestionKey,
  listAudit,
  listWorkspaces,
  negocioAll,
  negocioGet,
  negocioRun,
  setEnv,
  setSetting,
  updateWorkspace,
} from '../src/db';
import { RUTAS_GESTION, crearSesionGestion, hashGestion } from '../src/gestionauth';
import { MAILWAY_SETTING, resetMailwayCaches, workspaceExternalRef } from '../src/mailway';
import { createQuote, getQuote, sendQuote } from '../src/quotes';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { confirmarAccion, marcarSalida, mensajesDe, normalizarCodigoCliente, purgarWhatsapp, RETENCION_MENSAJES_MS, tomarSalida } from '../src/whatsapp';
import { RUTAS_WHATSAPP, hashWhatsapp, reiniciarLimiteWhatsapp } from '../src/whatsappauth';
import { DATO_RETIRADO, motivoReservado, retirarDatos } from '../src/whatsappprivacidad';
import { SERVICIOS_CHAT, historialDe } from '../src/whatsappservicios';
import { encolarSalida, finDelSilencio, guardarAjustesWhatsapp, leerAjustesWhatsapp, lineaWhatsapp, normalizarTelefono, telefonoEnmascarado } from '../src/whatsappavisos';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';
import { plantillasAprobadas } from './plantillaswhatsapp';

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

// ---------- prueba firmada de Meta: el cuerpo del webhook y su firma ----------

const SECRETO_APP = 'secreto-app';
let nWamid = 0;

function firmar(cuerpo: string, secreto = SECRETO_APP): string {
  return `sha256=${crypto.createHmac('sha256', secreto).update(cuerpo).digest('hex')}`;
}

interface MsgPrueba {
  texto?: string;
  boton?: string;
  /** El botón de una plantilla. */
  dePlantilla?: boolean;
  lista?: boolean;
  cita?: string;
  /** Milisegundos (por defecto, ahora). */
  ts?: number;
  /** Otros mensajes del mismo aviso (un webhook puede traer varios). */
  otros?: Record<string, unknown>[];
}

/** Un aviso de Meta con un mensaje de `waId`, firmado con el secreto de la aplicación: `{ waId, wamid, prueba }`. */
function mensaje(waId: string, m: MsgPrueba = {}, wamidDado?: string, secreto = SECRETO_APP) {
  const id = wamidDado ?? `wamid.p${++nWamid}`;
  const raw: Record<string, unknown> = { from: waId, id, timestamp: String(Math.floor((m.ts ?? Date.now()) / 1000)) };
  if (m.boton && m.dePlantilla) {
    raw.type = 'button';
    raw.button = { text: m.boton, payload: m.boton };
  } else if (m.boton) {
    raw.type = 'interactive';
    raw.interactive = m.lista ? { type: 'list_reply', list_reply: { id: m.boton, title: 'Opción' } } : { type: 'button_reply', button_reply: { id: m.boton, title: 'Botón' } };
  } else {
    raw.type = 'text';
    raw.text = { body: m.texto ?? 'Hola' };
  }
  if (m.cita) raw.context = { id: m.cita };
  const cuerpo = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field: 'messages', value: { messages: [...(m.otros ?? []), raw] } }] }] });
  return { waId, wamid: id, prueba: { cuerpo: Buffer.from(cuerpo).toString('base64'), firma: firmar(cuerpo, secreto) } };
}

/** El contrato de encargo aceptado por la cuenta, en esa versión. */
function aceptarContrato(ws: WorkspaceRow, version: string): void {
  negocioRun("INSERT INTO aceptaciones_legales (id, workspace_id, documento, version, url, at, via) VALUES (?, ?, 'encargo', ?, 'https://nubimio.test/c', ?, 'client_link')", `ac_${version}_${ws.id}`, ws.id, version, Date.now());
}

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
  const a = await call('PUT', '/api/whatsapp/ajustes', sesion(), { activo: true, adminNumber: '+34 699 000 111', numeroPublico: '600 99 88 77', silencio: { desde: '00:00', hasta: '00:00' }, appSecret: SECRETO_APP });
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
    expect(r.json).toMatchObject({ activo: true, adminNumber: ADMIN_WA, silencio: { desde: '00:00', hasta: '00:00' }, topeIaDiario: 500, topeIaPorNumero: 30, topeAccionesDiario: 200 });
  });

  it('se emite solo con la sesión del navegador, va al servicio del bot y nunca sale de Skyway', async () => {
    expect((await call('POST', '/api/whatsapp/clave', { authorization: `Bearer ${skyToken}` })).status).toBe(403);
    // Sin servicio elegido no hay dónde guardarla.
    expect((await call('POST', '/api/whatsapp/clave', sesion())).json.code).toBe('sin_servicio');
    const p = createProject('WhatsApp', 'whatsapp');
    const s = createService(p.id, 'bot', 'bot', 'git', { repoUrl: 'https://github.com/acme/bot', branch: 'main', port: 3000, domains: ['wa.nubimio.test'], webhookSecret: 'x' } as never);
    setEnv(s.id, { WHATSAPP_GRAPH_VERSION: 'v99.0' });
    const aj = await call('PUT', '/api/whatsapp/ajustes', sesion(), { serviceId: s.id, token: 'EAAG-token-de-meta', appSecret: 'secreto-app', phoneNumberId: '1234567890', wabaId: '9876543210' });
    expect(aj.status, aj.raw).toBe(200);
    expect(aj.json.variables.escritas).toEqual(['WHATSAPP_APP_SECRET', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_TOKEN', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_WABA_ID']);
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
    const f = await call('POST', '/api/whatsapp/bot/ficha', bot(), mensaje('34611000001'));
    expect(f.status).toBe(404);
    expect(f.json.code).toBe('no_verificado');
    const a = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje('34611000001'), tipo: 'enlace_pago', params: { facturaId: 'x' } });
    expect(a.status).toBe(404);
  });

  it('con el teléfono de la ficha queda vinculado y se avisa por correo al titular', async () => {
    const r = await call('POST', '/api/whatsapp/bot/verificar', bot(), { ...mensaje('34600112233', { texto: String(wsA.client_code!.toLowerCase()) }), codigoCliente: wsA.client_code!.toLowerCase() });
    expect(r.json).toEqual({ resultado: 'vinculado' });
    const aviso = correo.enviados.find((c) => c.to === 'maria@ruiz.test');
    expect(aviso?.paragraphs[1]).toContain('Se ha vinculado el número +34 ··· ·· 22 33 a tu cuenta de Nubimio');
    const e = await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...mensaje('34600112233', { texto: 'Hola' }, 'wamid.1'), tipo: 'texto', texto: 'Hola' });
    expect(e.json.identidad).toEqual({ estado: 'verificado', esAdmin: false, cuenta: { codigo: wsA.client_code, nombre: 'Panadería Ruiz', contacto: 'María' } });
    expect(e.json.primeraVez).toBe(true);
    // Idempotente por wamid.
    const otra = await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...mensaje('34600112233', { texto: 'Hola' }, 'wamid.1'), tipo: 'texto', texto: 'Hola' });
    expect(otra.json.duplicado).toBe(true);
    expect(otra.json.primeraVez).toBe(false);
  });

  it('sin el teléfono, código de 6 cifras al correo; responde igual exista o no el código de cliente', async () => {
    const inexistente = await call('POST', '/api/whatsapp/bot/verificar', bot(), { ...mensaje('34622000002', { texto: String('NB-ZZZZ') }), codigoCliente: 'NB-ZZZZ' });
    expect(inexistente.json).toEqual({ resultado: 'pendiente' });
    expect(correo.enviados).toHaveLength(0);
    const r = await call('POST', '/api/whatsapp/bot/verificar', bot(), { ...mensaje('34622000002', { texto: String(wsB.client_code) }), codigoCliente: wsB.client_code });
    expect(r.json).toEqual({ resultado: 'pendiente' });
    expect(correo.enviados[0].to).toBe('pepe@gomez.test');
    const seis = codigoDelCorreo()!;
    expect(correo.enviados[0].paragraphs[1]).toBe(`Tu código de verificación de WhatsApp es ${seis}. Caduca en 10 minutos y solo puede usarse una vez.`);
    // Solo el hash en la base.
    expect(JSON.stringify(negocioAll('SELECT * FROM whatsapp_verifications'))).not.toContain(seis);
    const mal = seis === '000000' ? '111111' : '000000';
    expect((await call('POST', '/api/whatsapp/bot/confirmar-codigo', bot(), { ...mensaje('34622000002', { texto: mal }), codigo: mal })).json.resultado).toBe('incorrecto');
    // El código no vale desde otro número.
    expect((await call('POST', '/api/whatsapp/bot/confirmar-codigo', bot(), { ...mensaje('34633000003', { texto: seis }), codigo: seis })).json.resultado).toBe('incorrecto');
    expect((await call('POST', '/api/whatsapp/bot/confirmar-codigo', bot(), { ...mensaje('34622000002', { texto: seis }), codigo: seis })).json.resultado).toBe('vinculado');
    // Un solo uso.
    expect((await call('POST', '/api/whatsapp/bot/confirmar-codigo', bot(), { ...mensaje('34622000002', { texto: seis }), codigo: seis })).json.resultado).toBe('incorrecto');
    expect(negocioGet<{ method: string }>("SELECT method FROM whatsapp_numbers WHERE wa_id = '34622000002'")?.method).toBe('correo');
  });

  it('3 códigos por cuenta y día', async () => {
    // Ya se mandó uno a la cuenta B; dos más y el cuarto no sale.
    for (const wa of ['34644000004', '34655000005']) {
      await call('POST', '/api/whatsapp/bot/verificar', bot(), { ...mensaje(wa, { texto: String(wsB.client_code) }), codigoCliente: wsB.client_code });
    }
    expect(correo.enviados).toHaveLength(2);
    const r = await call('POST', '/api/whatsapp/bot/verificar', bot(), { ...mensaje('34666000006', { texto: String(wsB.client_code) }), codigoCliente: wsB.client_code });
    expect(r.json.resultado).toBe('pendiente');
    expect(correo.enviados).toHaveLength(2);
  });

  it('5 intentos por número y hora: 24 h de bloqueo y aviso a Eduardo', async () => {
    const wa = '34677000007';
    for (let i = 0; i < 5; i++) {
      expect((await call('POST', '/api/whatsapp/bot/verificar', bot(), { ...mensaje(wa, { texto: String('NB-ZZZZ') }), codigoCliente: 'NB-ZZZZ' })).json.resultado).toBe('pendiente');
    }
    expect((await call('POST', '/api/whatsapp/bot/verificar', bot(), { ...mensaje(wa, { texto: String(wsA.client_code) }), codigoCliente: wsA.client_code })).json.resultado).toBe('bloqueado');
    // Bloqueado aunque ahora acierte con el teléfono de otra cuenta o el código.
    expect((await call('POST', '/api/whatsapp/bot/confirmar-codigo', bot(), { ...mensaje(wa, { texto: '123456' }), codigo: '123456' })).json.resultado).toBe('bloqueado');
    const e = await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...mensaje(wa, { texto: 'x' }, 'wamid.bloq'), tipo: 'texto', texto: 'x' });
    expect(e.json.identidad.estado).toBe('bloqueado');
    expect(salidaPara(ADMIN_WA).some((s) => s.texto.includes('*Número bloqueado durante 24 horas*') && s.texto.includes('+34 ··· ·· 00 07'))).toBe(true);
  });
});

// ======================= ficha y acciones =======================

describe('ficha común y acciones', () => {
  it('la ficha es la de la cuenta del número, sin notas ni costes', async () => {
    factura(wsA, 'FAC-2027-0012');
    factura(wsA, 'BORRADOR-1', 'draft');
    updateWorkspace(wsA.id, { notes: 'nota interna secreta' });
    // Sin el contrato 1.3, ni buzones ni alias: se gestionan en el Área de clientes.
    aceptarContrato(wsA, '1.2');
    const sin = await call('POST', '/api/whatsapp/bot/ficha', bot(), mensaje('34600112233'));
    expect(sin.json).toMatchObject({ correo: null, correoEnArea: true });
    expect(sin.raw).not.toContain('tienda@ruiz.test');
    const buzon = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje('34600112233'), tipo: 'reenviar_configuracion', params: { buzonId: 'mbx_a1' } });
    expect(buzon.status).toBe(409);
    expect(buzon.json.code).toBe('correo_en_area');
    aceptarContrato(wsA, '1.3');
    const r = await call('POST', '/api/whatsapp/bot/ficha', bot(), mensaje('34600112233'));
    expect(r.status, r.raw).toBe(200);
    expect(r.json.correoEnArea).toBeUndefined();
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
    const r = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje('34600112233'), tipo: 'enlace_pago', params: { facturaId: ajena.id } });
    expect(r.status).toBe(404);
    expect(r.json).toEqual({ error: 'No se ha encontrado.', code: 'no_encontrado' });
    // El cuerpo no admite un id de cuenta ni nada fuera del contrato.
    const mio = negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE number = 'FAC-2027-0012'")!;
    const conCuenta = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje('34600112233'), tipo: 'enlace_pago', params: { facturaId: mio.id, workspaceId: wsB.id } });
    expect(conCuenta.status).toBe(400);
  });

  it('pago: un id de un solo uso, solo para el mismo número, con el importe de la factura; y sin datos bancarios por el chat', async () => {
    setBillingProfile({ ...getBillingProfile(), iban: 'ES9121000418450200051332', companyName: 'Nubimio SL' });
    const inv = negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE number = 'FAC-2027-0012'")!;
    const p = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje('34600112233'), tipo: 'enlace_pago', params: { facturaId: inv.id } });
    expect(p.status, p.raw).toBe(200);
    expect(p.json.resumen).toMatch(/\*Factura:\* FAC-2027-0012\n\*Importe:\* 145,20/);
    expect(p.json.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    // Otro número (aunque esté verificado en otra cuenta) no puede confirmarla.
    const otro = await call('POST', `/api/whatsapp/bot/acciones/${p.json.id}/confirmar`, bot(), mensaje('34622000002', { boton: `acc:${p.json.id}` }));
    expect(otro.status).toBe(404);
    const ok = await call('POST', `/api/whatsapp/bot/acciones/${p.json.id}/confirmar`, bot(), mensaje('34600112233', { boton: `acc:${p.json.id}` }));
    expect(ok.status, ok.raw).toBe(200);
    expect(ok.raw).not.toContain('ES9121');
    const otraVez = await call('POST', `/api/whatsapp/bot/acciones/${p.json.id}/confirmar`, bot(), mensaje('34600112233', { boton: `acc:${p.json.id}` }));
    expect(otraVez.status).toBe(410);
    expect(listAudit({ limit: 50 }).some((a) => a.action === 'whatsapp_accion_enlace_pago')).toBe(true);
    const transferencia = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje('34600112233'), tipo: 'transferencia', params: { facturaId: inv.id } });
    expect(transferencia.status).toBe(400);
  });

  it('caduca a los 10 minutos', async () => {
    const inv = negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE number = 'FAC-2027-0012'")!;
    const p = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje('34600112233'), tipo: 'enlace_pago', params: { facturaId: inv.id } });
    await expect(confirmarAccion(p.json.id, '34600112233', Date.now() + 11 * 60_000)).rejects.toMatchObject({ code: 'accion_caducada' });
  });

  it('Mailway: un buzón o un destino de otra cuenta no llega a Mailway', async () => {
    const ajeno = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje('34600112233'), tipo: 'reenviar_configuracion', params: { buzonId: 'mbx_b1' } });
    expect(ajeno.status).toBe(404);
    expect(ajeno.json.code).toBe('no_encontrado');
    const alias = await call('POST', '/api/whatsapp/bot/acciones', bot(), {
      ...mensaje('34600112233'),
      tipo: 'crear_alias',
      params: { dominio: 'ruiz.test', alias: 'pedidos', destino: 'taller@gomez.test' },
    });
    expect(alias.status).toBe(404);
    const dominioAjeno = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje('34600112233'), tipo: 'crear_buzon', params: { dominio: 'gomez.test', usuario: 'nuevo' } });
    expect(dominioAjeno.status).toBe(404);
    expect(mw.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('Mailway: reenviar la configuración y crear un alias de la cuenta, tras confirmar', async () => {
    const p = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje('34600112233'), tipo: 'reenviar_configuracion', params: { buzonId: 'mbx_a1' } });
    expect(p.status, p.raw).toBe(200);
    expect(escrituras('setup-email')).toHaveLength(0);
    const ok = await call('POST', `/api/whatsapp/bot/acciones/${p.json.id}/confirmar`, bot(), mensaje('34600112233', { boton: `acc:${p.json.id}` }));
    expect(ok.json.resultado, ok.raw).toBe('hecho');
    expect(escrituras('setup-email')[0].body).toEqual({ to: 'maria@ruiz.test', includePassword: false });
    expect(ok.raw).not.toMatch(/password|contraseña:/i);

    const a = await call('POST', '/api/whatsapp/bot/acciones', bot(), {
      ...mensaje('34600112233'),
      tipo: 'crear_alias',
      params: { dominio: 'ruiz.test', alias: 'pedidos', destino: 'tienda@ruiz.test' },
    });
    expect(a.status, a.raw).toBe(200);
    const hecho = await call('POST', `/api/whatsapp/bot/acciones/${a.json.id}/confirmar`, bot(), mensaje('34600112233', { boton: `acc:${a.json.id}` }));
    expect(hecho.json.texto).toBe('✅ *Alias creado*\n\n*Alias:* pedidos@ruiz.test\n*Destino de los mensajes:* tienda@ruiz.test');
    expect(escrituras('/api/aliases')[0].body).toEqual({ domainId: 'dom_a', localPart: 'pedidos', destinations: ['tienda@ruiz.test'] });
  });

  it('tope diario de acciones', async () => {
    const aj = await call('PUT', '/api/whatsapp/ajustes', sesion(), { topeAccionesDiario: 1 });
    expect(aj.status).toBe(200);
    const inv = negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE number = 'FAC-2027-0012'")!;
    const r = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje('34600112233'), tipo: 'enlace_pago', params: { facturaId: inv.id } });
    expect(r.status).toBe(429);
    expect(r.json.code).toBe('tope_acciones');
    await call('PUT', '/api/whatsapp/ajustes', sesion(), { topeAccionesDiario: 200 });
  });
});

// ======================= Eduardo y la cola =======================

describe('derivación, cola de salida y PIN', () => {
  let avisoId = '';

  it('derivar: la conversación pasa a persona y Eduardo recibe el aviso en la cola', async () => {
    const r = await call('POST', '/api/whatsapp/bot/derivar', bot(), { ...mensaje('34600112233'), motivo: 'Quiere cambiar el diseño' });
    expect(r.json).toEqual({ ok: true });
    const conv = negocioGet<{ estado: string }>("SELECT estado FROM whatsapp_conversations WHERE wa_id = '34600112233'")!;
    expect(conv.estado).toBe('persona');
    // Eduardo no ha escrito en 24 h. Sin una plantilla de servicio, el aviso espera y no detiene a los demás.
    const salida = async () => (await call('GET', '/api/whatsapp/bot/salida?limite=20', bot())).json.mensajes as Json[];
    const paraEduardo = async () => (await salida()).filter((m) => m.waId === ADMIN_WA);
    plantillasAprobadas([]);
    expect(await paraEduardo()).toEqual([]);
    // Pero se sabe: una alerta por los canales de Skyway, sin decir quién es ni qué pide, y una sola vez.
    const alertas = () => negocioAll<{ message: string; resolved_at: number | null }>("SELECT * FROM alerts WHERE dedupe_key = 'whatsapp:avisos_en_espera'");
    await salida();
    expect(alertas()).toHaveLength(1);
    expect(alertas()[0]).toMatchObject({ resolved_at: null, message: expect.stringMatching(/^Hay un aviso que no se ha podido entregar en tu WhatsApp/) });
    expect(JSON.stringify(alertas())).not.toMatch(/34600112233|diseño|Ruiz/);
    // Con ella, una sola llamada para todos los avisos, sin su contenido.
    plantillasAprobadas();
    const esperan = salidaPara(ADMIN_WA).filter((f) => f.estado === 'pendiente').length;
    const llamada = await paraEduardo();
    expect(llamada.map((m) => m.plantilla)).toEqual([{ nombre: 'nubimio_alerta_cuenta', idioma: 'es', variables: [expect.stringMatching(/^\d+ de [a-z]+.*\d{2}:\d{2}$/), String(esperan)] }]);
    await call('POST', `/api/whatsapp/bot/salida/${llamada[0].id}`, bot(), { estado: 'enviado', wamid: 'wamid.llamada' });
    expect(await paraEduardo()).toEqual([]);
    // Al pulsar el botón se abre el chat y los avisos salen como mensajes normales.
    await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...mensaje(ADMIN_WA, { boton: 'Ver los avisos', dePlantilla: true }, 'wamid.abre'), tipo: 'boton', texto: 'Ver los avisos', botonId: 'Ver los avisos' });
    const aviso = (await paraEduardo()).find((m) => m.texto.includes('Quiere cambiar el diseño'))!;
    expect(aviso.plantilla).toBeUndefined();
    expect(alertas()[0].resolved_at).not.toBeNull();
    avisoId = aviso.id;
    // Reservado: una segunda lectura no lo vuelve a dar.
    const s2 = await call('GET', '/api/whatsapp/bot/salida', bot());
    expect(s2.json.mensajes.some((m: Json) => m.id === avisoId)).toBe(false);
    expect((await call('POST', `/api/whatsapp/bot/salida/${avisoId}`, bot(), { estado: 'enviado', wamid: 'wamid.aviso' })).json).toEqual({ ok: true });
    // La bandeja la pone primero.
    const b = await call('GET', '/api/whatsapp/conversaciones', sesion());
    expect(b.json.conversaciones[0].estado).toBe('persona');
    expect(b.json.pendientes).toBe(1);
    // Lo mismo que cuenta la bandeja, que no incluye el número de la administración.
    expect(b.json.recuento).toEqual((await call('GET', '/api/whatsapp/bandeja', sesion())).json.recuento);
    expect(b.json.recuento.por_responder).toBe(1);
  });

  it('el PIN: solo el número de Eduardo, y la consulta lo exige salvo «pendientes»', async () => {
    expect((await call('POST', '/api/whatsapp/bot/admin/pin', bot(), { ...mensaje('34600112233', { texto: `pin ${'123456'}` }), pin: '123456' })).status).toBe(404);
    const pend = await call('POST', '/api/whatsapp/bot/admin/consulta', bot(), { ...mensaje(ADMIN_WA, { texto: 'pendientes' }), que: 'pendientes' });
    expect(pend.status).toBe(200);
    expect(pend.json.texto).toContain('Quiere cambiar el diseño');
    const sinPin = await call('POST', '/api/whatsapp/bot/admin/consulta', bot(), { ...mensaje(ADMIN_WA, { texto: String(wsA.client_code) }), que: 'cliente', codigo: wsA.client_code });
    expect(sinPin.status).toBe(403);
    expect(sinPin.json.code).toBe('pin_requerido');
    // Sin PIN configurado, ninguno vale.
    expect((await call('POST', '/api/whatsapp/bot/admin/pin', bot(), { ...mensaje(ADMIN_WA, { texto: `pin ${'123456'}` }), pin: '123456' })).json.resultado).toBe('incorrecto');
    expect((await call('PUT', '/api/whatsapp/pin', { authorization: `Bearer ${skyToken}` }, { pin: '246810' })).status).toBe(403);
    expect((await call('PUT', '/api/whatsapp/pin', sesion(), { pin: '246810' })).status).toBe(200);
    expect(JSON.stringify((await call('GET', '/api/whatsapp/ajustes', sesion())).json)).not.toContain('scrypt');
    expect((await call('POST', '/api/whatsapp/bot/admin/pin', bot(), { ...mensaje(ADMIN_WA, { texto: `pin ${'246810'}` }), pin: '246810' })).json.resultado).toBe('ok');
    const ficha = await call('POST', '/api/whatsapp/bot/admin/consulta', bot(), { ...mensaje(ADMIN_WA, { texto: String(wsA.client_code) }), que: 'cliente', codigo: wsA.client_code });
    expect(ficha.status, ficha.raw).toBe(200);
    expect(ficha.json.texto).toContain('Panadería Ruiz');
  });

  it('Eduardo responde citando el aviso y el cliente lo recibe con su firma', async () => {
    const r = await call('POST', '/api/whatsapp/bot/admin/responder', bot(), { ...mensaje(ADMIN_WA, { texto: 'Le llamo mañana.', cita: 'wamid.aviso' }), citaWamid: 'wamid.aviso', texto: 'Le llamo mañana.' });
    expect(r.status, r.raw).toBe(200);
    expect(r.json).toEqual({ ok: true, acuse: true });
    const s = salidaPara('34600112233');
    expect(s.at(-1)?.texto).toBe('*Equipo de Nubimio:*\nLe llamo mañana.');
    expect(s.at(-1)?.tipo).toBe('respuesta');
    const conv = negocioGet<{ id: string }>("SELECT id FROM whatsapp_conversations WHERE wa_id = '34600112233'")!;
    expect((await call('POST', '/api/whatsapp/bot/admin/cerrar', bot(), { ...mensaje(ADMIN_WA, { boton: `cerrar:${conv.id}` }), conversacionId: conv.id })).json).toEqual({ ok: true, despedida: true });
    expect(salidaPara('34600112233').at(-1)).toMatchObject({ tipo: 'despedida', texto: expect.stringContaining('*Conversación finalizada*') });
    expect(negocioGet<{ estado: string }>('SELECT estado FROM whatsapp_conversations WHERE id = ?', conv.id)!.estado).toBe('bot');
  });

  describe('menú de la administración', () => {
    const consulta = (que: string, m: MsgPrueba, codigo?: string) => call('POST', '/api/whatsapp/bot/admin/consulta', bot(), { ...mensaje(ADMIN_WA, m), que, ...(codigo ? { codigo } : {}) });
    const cerrarPin = () => negocioRun("DELETE FROM whatsapp_bloqueos WHERE tipo = 'pin_vigente'");
    const pin = () => call('POST', '/api/whatsapp/bot/admin/pin', bot(), { ...mensaje(ADMIN_WA, { texto: '246810' }), pin: '246810' });

    it('el resumen son recuentos y no pide el PIN; lo demás, sí, con el mismo mensaje después de escribirlo', async () => {
      cerrarPin();
      const r = await consulta('resumen', { texto: 'Hola' });
      expect(r.status, r.raw).toBe(200);
      expect(r.json.texto).toMatch(/por cobrar/);
      expect(r.raw).not.toMatch(/€|Ruiz|Gómez/);
      // El botón de la plantilla que le avisa también lo abre.
      expect((await consulta('resumen', { boton: 'Ver los avisos', dePlantilla: true })).status).toBe(200);
      const pedida = { ...mensaje(ADMIN_WA, { boton: 'admin:impagadas', lista: true }), que: 'impagadas' };
      expect((await call('POST', '/api/whatsapp/bot/admin/consulta', bot(), pedida)).json.code).toBe('pin_requerido');
      expect((await pin()).json.resultado).toBe('ok');
      const f = await call('POST', '/api/whatsapp/bot/admin/consulta', bot(), pedida);
      expect(f.status, f.raw).toBe(200);
      expect(f.json.filas[0]).toMatchObject({ id: `admin:cliente:${wsA.client_code}`, titulo: 'Panadería Ruiz' });
      // Una vez cada mensaje.
      expect((await call('POST', '/api/whatsapp/bot/admin/consulta', bot(), pedida)).status).toBe(409);
    });

    it('solo hace lo que dice el mensaje firmado, y solo el número de la administración', async () => {
      for (const [que, m, codigo] of [
        ['saldo', { boton: 'admin:altas' }, undefined],
        ['cliente', { boton: `admin:cliente:${wsA.client_code}` }, wsB.client_code],
        ['cliente', { texto: 'Hola' }, wsB.client_code],
        ['buscar', { texto: 'panadería' }, 'taller'],
        ['conversacion', { texto: 'conversación' }, 'wac_x'],
        ['conversacion', { boton: 'admin:conversacion:otra' }, 'wac_x'],
      ] as const) {
        expect((await consulta(que, m, codigo ?? undefined)).json.code, `${que} ${codigo}`).toBe('prueba_no_corresponde');
      }
      expect((await call('POST', '/api/whatsapp/bot/admin/consulta', bot(), { ...mensaje('34600112233', { texto: 'Hola' }), que: 'resumen' })).status).toBe(404);
    });

    it('busca por nombre, correo o código, sin tildes; uno solo abre su ficha con el enlace al panel', async () => {
      savePortalSettings({ publicUrl: 'https://nubimio.test' });
      for (const t of ['panaderia', 'MARIA@ruiz.test', String(wsA.client_code)]) {
        const r = await consulta('buscar', { texto: `busca ${t}` }, t);
        expect(r.json.texto, r.raw).toContain('*Panadería Ruiz*');
        expect(r.json.enlace).toEqual({ titulo: 'Abrir su ficha', url: `https://nubimio.test/panel/clientes/${wsA.id}` });
      }
      const varios = await consulta('buscar', { texto: 'test' }, 'test');
      expect(varios.json.filas.map((f: Json) => f.id)).toEqual(expect.arrayContaining([`admin:cliente:${wsA.client_code}`, `admin:cliente:${wsB.client_code}`]));
      expect((await consulta('buscar', { texto: 'zzz' }, 'zzz')).json.texto).toContain('No hay ningún cliente');
    });

    it('todas las opciones contestan, dentro de lo que admite WhatsApp', async () => {
      for (const que of ['pendientes', 'presupuestos', 'solicitudes', 'altas', 'saldo']) {
        const r = await consulta(que, { boton: `admin:${que}`, lista: true });
        expect(r.status, r.raw).toBe(200);
        expect(r.json.texto.length).toBeLessThan(1024);
        expect((r.json.filas ?? []).length).toBeLessThan(10);
        if (r.json.enlace) expect(r.json.enlace.titulo.length).toBeLessThanOrEqual(20);
      }
    });

    it('una conversación se abre desde la lista, sale por la cola y se contesta citándola', async () => {
      const wa = '34600112233';
      await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...mensaje(wa, { texto: 'Quiero cambiar el horario' }), tipo: 'texto', texto: 'Quiero cambiar el horario' });
      await call('POST', '/api/whatsapp/bot/derivar', bot(), { ...mensaje(wa), motivo: 'Pide una persona' });
      const fila = (await consulta('pendientes', { texto: 'pendientes' })).json.filas.find((f: Json) => f.titulo === 'Panadería Ruiz');
      expect(fila).toMatchObject({ descripcion: 'Pide una persona' });
      cerrarPin();
      const id = fila.id.slice('admin:conversacion:'.length);
      expect((await consulta('conversacion', { boton: fila.id, lista: true }, id)).json.code).toBe('pin_requerido');
      await pin();
      const r = await consulta('conversacion', { boton: fila.id, lista: true }, id);
      expect(r.json, r.raw).toMatchObject({ encolado: true });
      const cola = (await call('GET', '/api/whatsapp/bot/salida?limite=50', bot())).json.mensajes as Json[];
      const m = cola.find((x) => x.waId === ADMIN_WA && x.texto.includes('*Cliente:* Quiero cambiar el horario'))!;
      expect(m.plantilla).toBeUndefined();
      expect(m.texto.length).toBeLessThan(1024);
      expect(m.texto).toMatch(/^💬 \*Panadería Ruiz\* \(NB-\w{4}\)\n\n/);
      expect(m.pie).toBe('Responde citando este mensaje.');
      expect(m.botones).toEqual([{ id: `cerrar:${id}`, titulo: 'Finalizar chat' }]);
      await call('POST', `/api/whatsapp/bot/salida/${m.id}`, bot(), { estado: 'enviado', wamid: 'wamid.abierta' });
      const resp = await call('POST', '/api/whatsapp/bot/admin/responder', bot(), { ...mensaje(ADMIN_WA, { texto: 'Ya está cambiado.', cita: 'wamid.abierta' }), citaWamid: 'wamid.abierta', texto: 'Ya está cambiado.' });
      expect(resp.status, resp.raw).toBe(200);
      expect(salidaPara(wa).at(-1)?.texto).toBe('*Equipo de Nubimio:*\nYa está cambiado.');
      expect((await call('POST', '/api/whatsapp/bot/admin/cerrar', bot(), { ...mensaje(ADMIN_WA, { boton: `cerrar:${id}` }), conversacionId: id })).status).toBe(200);
    });
  });

  it('responder con la conversación del propio Eduardo no envía nada', async () => {
    await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...mensaje(ADMIN_WA, { texto: 'pendientes' }, 'wamid.propio'), tipo: 'texto', texto: 'pendientes' });
    const propia = negocioGet<{ id: string }>('SELECT id FROM whatsapp_conversations WHERE wa_id = ?', ADMIN_WA)!;
    expect(propia).toBeTruthy();
    const antes = salidaPara(ADMIN_WA).length;
    const r = await call('POST', '/api/whatsapp/bot/admin/responder', bot(), { ...mensaje(ADMIN_WA, { texto: 'Hola' }), conversacionId: propia.id, texto: 'Hola' });
    expect(r.status).toBe(404);
    expect(salidaPara(ADMIN_WA).length).toBe(antes);
  });

  it('5 fallos del PIN: una hora de bloqueo y aviso', async () => {
    let ultimo = '';
    for (let i = 0; i < 5; i++) ultimo = (await call('POST', '/api/whatsapp/bot/admin/pin', bot(), { ...mensaje(ADMIN_WA, { texto: `pin ${'000000'}` }), pin: '000000' })).json.resultado;
    expect(ultimo).toBe('bloqueado');
    expect((await call('POST', '/api/whatsapp/bot/admin/pin', bot(), { ...mensaje(ADMIN_WA, { texto: `pin ${'246810'}` }), pin: '246810' })).json.resultado).toBe('bloqueado');
    // El bloqueo retira también el PIN que valía.
    expect((await call('POST', '/api/whatsapp/bot/admin/consulta', bot(), { ...mensaje(ADMIN_WA, { texto: 'saldo' }), que: 'saldo' })).status).toBe(403);
    expect(salidaPara(ADMIN_WA).some((s) => s.texto.includes('*PIN bloqueado durante una hora*'))).toBe(true);
  });

  it('un fallo ambiguo de un bot anterior no vuelve a entregar el mensaje', async () => {
    const s = await call('GET', '/api/whatsapp/bot/salida', bot());
    const m = s.json.mensajes[0];
    for (let i = 0; i < 3; i++) await call('POST', `/api/whatsapp/bot/salida/${m.id}`, bot(), { estado: 'fallido', error: 'Meta 131047' });
    expect(negocioGet('SELECT estado, error FROM whatsapp_salida WHERE id = ?', m.id)).toMatchObject({ estado: 'fallido', error: 'confirmacion_pendiente' });
  });

  it('volver: el cliente sale de «persona» con «menú», y solo con lo que él ha escrito', async () => {
    const d = mensaje('34600119911', { texto: 'quiero una persona' });
    await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...d, tipo: 'texto', texto: 'quiero una persona' });
    await call('POST', '/api/whatsapp/bot/derivar', bot(), { ...d, motivo: 'Pide una persona' });
    const estado = async () => { const r = await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...mensaje('34600119911', { texto: 'hola' }), tipo: 'texto', texto: 'hola' }); expect(r.json).toHaveProperty('conversacion'); return r.json.conversacion.estado; };
    expect(await estado()).toBe('persona');
    expect((await call('POST', '/api/whatsapp/bot/volver', bot(), mensaje('34600119911', { texto: 'hola' }))).status).not.toBe(200);
    expect(await estado()).toBe('persona');
    expect((await call('POST', '/api/whatsapp/bot/volver', bot(), mensaje('34600119911', { texto: 'menú' }))).status).toBe(200);
    expect(await estado()).toBe('bot');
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
    // Un dato que no puede pasar por Meta no se envía, tampoco si lo escribe una persona.
    const antes = salidaPara('34600112233').length;
    for (const texto of ['Haz la transferencia a ES91 2100 0418 4502 0005 1332.', 'Tu DNI es 12345678Z, ¿verdad?']) {
      const no = await call('POST', `/api/whatsapp/conversaciones/${conv.id}/responder`, sesion(), { texto });
      expect(no.status).toBe(400);
      expect(no.json).toEqual({ error: 'El mensaje contiene un dato que no se puede enviar por WhatsApp. Envíalo por correo o desde el Área de clientes.', code: 'dato_reservado' });
    }
    expect(salidaPara('34600112233')).toHaveLength(antes);
    const c = await call('POST', `/api/whatsapp/conversaciones/${conv.id}/cerrar`, sesion());
    expect(c.json.conversacion.estado).toBe('cerrada');
  });

  it('gestión recibe el recuento y nada más del WhatsApp', async () => {
    expect([...RUTAS_GESTION].filter((r) => r.includes('/whatsapp'))).toEqual(['GET /api/whatsapp/conversaciones']);
    const secreto = `skg_${randomToken(24)}`;
    const clave = insertGestionKey({ name: 'Panel', key_hash: hashGestion(secreto), prefix: secreto.slice(0, 8), created_by: admin.id });
    const cabeceras = { authorization: `Bearer ${secreto}`, 'x-gestion-user': admin.id, 'x-gestion-session': crearSesionGestion(clave, admin).session };
    const { conversaciones, ...cifras } = (await call('GET', '/api/whatsapp/conversaciones', sesion())).json;
    expect(conversaciones.length).toBeGreaterThan(0);
    const r = await call('GET', '/api/whatsapp/conversaciones', cabeceras);
    expect(r.status, r.raw).toBe(200);
    expect(r.json).toEqual(cifras);
    const una = `/api/whatsapp/conversaciones/${conversaciones[0].id}`;
    for (const [metodo, ruta, cuerpo] of [['GET', una, undefined], ['POST', `${una}/responder`, { texto: 'Hola.' }], ['POST', `${una}/cerrar`, {}]] as const) {
      expect((await call(metodo, ruta, cabeceras, cuerpo)).json.code, ruta).toBe('gestion_route_forbidden');
    }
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
    expect(r.json.linea).toBe(`Habla con nosotros por WhatsApp: +34 600 99 88 77. Tu código de cliente es ${wsB.client_code}.`);
    const deA = (await call('GET', `/api/workspaces/${wsA.id}/whatsapp`, sesion())).json.numeros[0].id;
    expect((await call('DELETE', `/api/portal/accounts/${wsB.id}/whatsapp/numeros/${deA}`, portal(ownerB))).status).toBe(404);
    expect((await call('GET', `/api/portal/accounts/${wsA.id}/whatsapp`, portal(ownerB))).status).toBe(403);
    const propio = r.json.numeros[0].id;
    expect((await call('DELETE', `/api/portal/accounts/${wsB.id}/whatsapp/numeros/${propio}`, portal(ownerB))).status).toBe(200);
    expect((await call('POST', '/api/whatsapp/bot/ficha', bot(), mensaje('34622000002'))).status).toBe(404);
    void ownerA;
  });

  it('la línea de los correos y facturas solo con WhatsApp activo y número', async () => {
    expect(lineaWhatsapp('NB-7K4Q')).toBe('Habla con nosotros por WhatsApp: +34 600 99 88 77. Tu código de cliente es NB-7K4Q.');
    await call('PUT', '/api/whatsapp/ajustes', sesion(), { numeroPublico: '' });
    expect(lineaWhatsapp('NB-7K4Q')).toBeNull();
    await call('PUT', '/api/whatsapp/ajustes', sesion(), { numeroPublico: '600998877' });
  });
});

// ======================= prueba firmada de Meta, topes de IA, PIN y acciones =======================

describe('prueba firmada de Meta', () => {
  const CLIENTE = '34600112233';
  const facturaA = () => negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE number = 'FAC-2027-0012'")!.id;
  const proponer = async () => {
    const p = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje(CLIENTE), tipo: 'enlace_pago', params: { facturaId: facturaA() } });
    expect(p.status, p.raw).toBe(200);
    return p.json.id as string;
  };

  it('sin prueba: 401 y no se registra nada a nombre del número', async () => {
    const antes = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM whatsapp_messages')!.n;
    const e = await call('POST', '/api/whatsapp/bot/entrada', bot(), { waId: '34688000001', wamid: 'wamid.sinprueba', tipo: 'texto', texto: 'Hola' });
    expect(e.status).toBe(401);
    expect(e.json.code).toBe('prueba_requerida');
    expect(negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM whatsapp_messages')!.n).toBe(antes);
    expect(negocioGet('SELECT id FROM whatsapp_conversations WHERE wa_id = ?', '34688000001')).toBeUndefined();
    const id = await proponer();
    const c = await call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), { waId: CLIENTE, wamid: 'wamid.x' });
    expect(c.status).toBe(401);
    for (const [ruta, cuerpo] of [
      ['verificar', { waId: CLIENTE, wamid: 'wamid.x', codigoCliente: 'NB-ZZZZ' }],
      ['confirmar-codigo', { waId: CLIENTE, wamid: 'wamid.x', codigo: '123456' }],
      ['avisos', { waId: CLIENTE, wamid: 'wamid.x', activar: true }],
      ['derivar', { waId: CLIENTE, wamid: 'wamid.x', motivo: 'x' }],
      ['ficha', { waId: CLIENTE, wamid: 'wamid.x' }],
      ['ia', { waId: CLIENTE, wamid: 'wamid.x' }],
      ['admin/pin', { waId: ADMIN_WA, wamid: 'wamid.x', pin: '246810' }],
      ['admin/consulta', { waId: ADMIN_WA, wamid: 'wamid.x', que: 'pendientes' }],
      ['admin/responder', { waId: ADMIN_WA, wamid: 'wamid.x', citaWamid: 'wamid.aviso', texto: 'Hola' }],
      ['admin/cerrar', { waId: ADMIN_WA, wamid: 'wamid.x', conversacionId: 'wac_x' }],
    ] as [string, Record<string, unknown>][]) {
      const r = await call('POST', `/api/whatsapp/bot/${ruta}`, bot(), cuerpo);
      expect(r.status, ruta).toBe(401);
      expect(r.json.code, ruta).toBe('prueba_requerida');
    }
  });

  it('firma de otro cuerpo, de otro secreto o de otro número: rechazo', async () => {
    const id = await proponer();
    const a = mensaje(CLIENTE, { boton: `acc:${id}` });
    const b = mensaje(CLIENTE, { boton: `acc:${id}` });
    const cruzada = await call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), { waId: CLIENTE, wamid: a.wamid, prueba: { cuerpo: a.prueba.cuerpo, firma: b.prueba.firma } });
    expect(cruzada.status).toBe(401);
    expect(cruzada.json.code).toBe('prueba_invalida');
    const otroSecreto = mensaje(CLIENTE, { boton: `acc:${id}` }, undefined, 'otro-secreto');
    expect((await call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), otroSecreto)).json.code).toBe('prueba_invalida');
    // El mensaje firmado es de otro número: no vale para este.
    const ajeno = mensaje('34622000002', { boton: `acc:${id}` });
    const r = await call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), { ...ajeno, waId: CLIENTE });
    expect(r.status).toBe(403);
    expect(r.json.code).toBe('prueba_no_corresponde');
    // La acción sigue sin usar: con su botón, firmado, vale.
    const ok = await call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), mensaje(CLIENTE, { boton: `acc:${id}` }));
    expect(ok.status, ok.raw).toBe(200);
  });

  it('el botón de otra acción o un texto no confirman', async () => {
    const id1 = await proponer();
    const id2 = await proponer();
    const otra = await call('POST', `/api/whatsapp/bot/acciones/${id1}/confirmar`, bot(), mensaje(CLIENTE, { boton: `acc:${id2}` }));
    expect(otra.status).toBe(403);
    expect(otra.json.code).toBe('prueba_no_corresponde');
    const texto = await call('POST', `/api/whatsapp/bot/acciones/${id1}/confirmar`, bot(), mensaje(CLIENTE, { texto: `acc:${id1}` }));
    expect(texto.json.code).toBe('prueba_no_corresponde');
    expect(negocioGet<{ used_at: number | null }>('SELECT used_at FROM whatsapp_acciones WHERE id = ?', id1)!.used_at).toBeNull();
  });

  it('un wamid de prueba se consume una sola vez', async () => {
    const id = await proponer();
    const m = mensaje(CLIENTE, { boton: `acc:${id}` });
    expect((await call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), m)).status).toBe(200);
    const otraVez = await call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), m);
    expect(otraVez.status).toBe(409);
    expect(otraVez.json.code).toBe('prueba_usada');
    const d = mensaje(CLIENTE, { texto: 'Quiero hablar con alguien' });
    expect((await call('POST', '/api/whatsapp/bot/derivar', bot(), { ...d, motivo: 'Pide una persona' })).status).toBe(200);
    expect((await call('POST', '/api/whatsapp/bot/derivar', bot(), { ...d, motivo: 'Pide una persona' })).json.code).toBe('prueba_usada');
    await call('POST', `/api/whatsapp/conversaciones/${negocioGet<{ id: string }>('SELECT id FROM whatsapp_conversations WHERE wa_id = ?', CLIENTE)!.id}/cerrar`, sesion());
  });

  it('caducada a los 10 minutos (por el timestamp de Meta)', async () => {
    const id = await proponer();
    const viejo = mensaje(CLIENTE, { boton: `acc:${id}`, ts: Date.now() - 11 * 60_000 });
    const r = await call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), viejo);
    expect(r.status).toBe(403);
    expect(r.json.code).toBe('prueba_caducada');
    const futuro = mensaje(CLIENTE, { boton: `acc:${id}`, ts: Date.now() + 10 * 60_000 });
    expect((await call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), futuro)).json.code).toBe('prueba_caducada');
  });

  it('un aviso con varios mensajes: se busca el wamid dentro', async () => {
    const id = await proponer();
    const m = mensaje(CLIENTE, { boton: `acc:${id}`, otros: [{ from: '34622000002', id: 'wamid.otro', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'x' } }] });
    expect((await call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), m)).status).toBe(200);
    // El otro mensaje del mismo aviso no sirve para este número.
    expect((await call('POST', '/api/whatsapp/bot/ficha', bot(), { ...m, wamid: 'wamid.otro' })).json.code).toBe('prueba_no_corresponde');
  });

  it('verificar, el código y los avisos exigen el contenido del mensaje firmado', async () => {
    const v = await call('POST', '/api/whatsapp/bot/verificar', bot(), { ...mensaje('34699111222', { texto: 'hola' }), codigoCliente: wsA.client_code });
    expect(v.json.code).toBe('prueba_no_corresponde');
    const c = await call('POST', '/api/whatsapp/bot/confirmar-codigo', bot(), { ...mensaje('34699111222', { texto: '111111' }), codigo: '222222' });
    expect(c.json.code).toBe('prueba_no_corresponde');
    expect((await call('POST', '/api/whatsapp/bot/avisos', bot(), { ...mensaje(CLIENTE, { texto: 'sí' }), activar: true })).json.code).toBe('prueba_no_corresponde');
    expect((await call('POST', '/api/whatsapp/bot/avisos', bot(), { ...mensaje(CLIENTE, { boton: 'avisos:si' }), activar: true })).status).toBe(200);
    expect((await call('POST', '/api/whatsapp/bot/avisos', bot(), { ...mensaje(CLIENTE, { texto: 'BAJA' }), activar: false })).status).toBe(200);
  });

  it('la administración: el PIN del mensaje, la respuesta tal cual y el botón de cerrar de esa conversación', async () => {
    const pin = await call('POST', '/api/whatsapp/bot/admin/pin', bot(), { ...mensaje(ADMIN_WA, { texto: 'pin 111111' }), pin: '246810' });
    expect(pin.json.code).toBe('prueba_no_corresponde');
    const resp = await call('POST', '/api/whatsapp/bot/admin/responder', bot(), { ...mensaje(ADMIN_WA, { texto: 'Hola', cita: 'wamid.aviso' }), citaWamid: 'wamid.aviso', texto: 'Otra cosa' });
    expect(resp.json.code).toBe('prueba_no_corresponde');
    const cerrar = await call('POST', '/api/whatsapp/bot/admin/cerrar', bot(), { ...mensaje(ADMIN_WA, { boton: 'cerrar:wac_otra' }), conversacionId: 'wac_x' });
    expect(cerrar.json.code).toBe('prueba_no_corresponde');
  });

  it('sin el secreto de la aplicación configurado, falla cerrado', async () => {
    expect((await call('PUT', '/api/whatsapp/ajustes', sesion(), { appSecret: '' })).status).toBe(200);
    try {
      const r = await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...mensaje(CLIENTE), tipo: 'texto', texto: 'Hola' });
      expect(r.status).toBe(503);
      expect(r.json.code).toBe('whatsapp_no_configurado');
      expect((await call('POST', '/api/whatsapp/bot/ia', bot(), mensaje(CLIENTE))).status).toBe(503);
    } finally {
      expect((await call('PUT', '/api/whatsapp/ajustes', sesion(), { appSecret: SECRETO_APP })).status).toBe(200);
    }
  });

  it('las pruebas usadas se purgan', () => {
    negocioRun("INSERT INTO whatsapp_pruebas (wamid, ambito, created_at) VALUES ('wamid.viejo', 'ia', ?)", Date.now() - 3_600_000);
    purgarWhatsapp();
    expect(negocioGet("SELECT wamid FROM whatsapp_pruebas WHERE wamid = 'wamid.viejo'")).toBeUndefined();
  });
});

describe('topes de IA en Skyway', () => {
  const CLIENTE = '34600112233';

  it('por número y día, y global; el bot pregunta antes de cada uso', async () => {
    negocioRun('DELETE FROM whatsapp_ia_usos');
    expect((await call('PUT', '/api/whatsapp/ajustes', sesion(), { topeIaPorNumero: 2, topeIaDiario: 3 })).status).toBe(200);
    try {
      expect((await call('POST', '/api/whatsapp/bot/ia', bot(), mensaje(CLIENTE))).json).toEqual({ permitido: true, texto: 'Hola' });
      expect((await call('POST', '/api/whatsapp/bot/ia', bot(), mensaje(CLIENTE))).json).toEqual({ permitido: true, texto: 'Hola' });
      expect((await call('POST', '/api/whatsapp/bot/ia', bot(), mensaje(CLIENTE))).json).toEqual({ permitido: false, motivo: 'numero' });
      // Un botón no gasta IA.
      expect((await call('POST', '/api/whatsapp/bot/ia', bot(), mensaje(CLIENTE, { boton: 'menu:facturas' }))).json.code).toBe('prueba_no_corresponde');
      // Quien no es cliente tiene su propio tope, que no gasta el de los clientes.
      for (let i = 0; i < 2; i++) expect((await call('POST', '/api/whatsapp/bot/ia', bot(), mensaje('34688000009'))).json).toEqual({ permitido: true, texto: 'Hola' });
      expect((await call('POST', '/api/whatsapp/bot/ia', bot(), mensaje('34688000009'))).json).toEqual({ permitido: false, motivo: 'numero' });
      // Global: otro número verificado agota el resto del día.
      negocioRun("INSERT INTO whatsapp_numbers (id, workspace_id, wa_id, method, verified_at, created_at) VALUES ('wan_ia', ?, '34611222333', 'correo', 1, 1)", wsB.id);
      const m = mensaje('34611222333');
      expect((await call('POST', '/api/whatsapp/bot/ia', bot(), m)).json).toEqual({ permitido: true, texto: 'Hola' });
      expect((await call('POST', '/api/whatsapp/bot/ia', bot(), mensaje('34611222333'))).json).toEqual({ permitido: false, motivo: 'global' });
      expect(salidaPara(ADMIN_WA).some((s) => s.texto.includes('*Tope diario de respuestas con IA alcanzado*\n\nHoy se han enviado 3.'))).toBe(true);
      // El mismo mensaje no cuenta dos veces.
      expect((await call('POST', '/api/whatsapp/bot/ia', bot(), m)).json.code).toBe('prueba_usada');
      // Persistente: está en la base, no en la memoria del bot.
      expect(negocioGet<{ n: number }>("SELECT SUM(n) AS n FROM whatsapp_ia_usos WHERE wa_id NOT LIKE 'sin:%'")!.n).toBe(3);
      const aj = await call('GET', '/api/whatsapp/ajustes', sesion());
      expect(aj.json.topeIaPorNumero).toBe(2);
    } finally {
      negocioRun("DELETE FROM whatsapp_numbers WHERE id = 'wan_ia'");
      await call('PUT', '/api/whatsapp/ajustes', sesion(), { topeIaPorNumero: 30, topeIaDiario: 500 });
    }
  });
});

describe('lo que no va a Meta ni a la IA', () => {
  const CLIENTE = '34600112233';
  const escribir = async (texto: string, waId = CLIENTE) => {
    const m = mensaje(waId, { texto });
    await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...m, tipo: 'texto', texto });
    return m;
  };
  const ia = (m: ReturnType<typeof mensaje>) => call('POST', '/api/whatsapp/bot/ia', bot(), m);

  it('retira cuentas, tarjetas, DNI y NIE, y nada más', () => {
    for (const dato of ['ES91 2100 0418 4502 0005 1332', 'ES9121000418450200051332', 'es91-2100-0418-4502-0005-1333', 'DE89 3704 0044 0532 0130 00', '2100 0418 45 0200051332', '4111 1111 1111 1111', '4111111111111112', '378282246310005', '12345678Z', '12.345.678-Z', '12345678 z', 'X1234567L', 'y-1234567-x']) {
      expect(retirarDatos(`Es ${dato}, gracias`), dato).toBe(`Es ${DATO_RETIRADO}, gracias`);
    }
    expect(retirarDatos('Mi DNI es el 12345678')).toBe(`Mi DNI es el ${DATO_RETIRADO}`);
    for (const texto of ['Llámame al 600 112 233 o al 911 223 344', '+34 600112233', 'La factura FAC-2027-0012, de 145,20 €', 'NB-7K4Q', 'Los sábados, de 9:00 a 14:00', '123 456', 'Tengo 12345678 a la vista', 'CAMBIO-7K4Q del 23/12/2026', 'B12345678']) {
      expect(retirarDatos(texto)).toBe(texto);
    }
  });

  it('se retiran antes de guardar el mensaje, el cambio y el motivo, y antes de la IA', async () => {
    const m = await escribir('Mi cuenta es ES9121000418450200051332');
    expect(negocioGet<{ texto: string }>('SELECT texto FROM whatsapp_messages WHERE wamid = ?', m.wamid)!.texto).toBe(`Mi cuenta es ${DATO_RETIRADO}`);
    expect((await ia(m)).json).toEqual({ permitido: true, texto: `Mi cuenta es ${DATO_RETIRADO}` });
    const p = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje(CLIENTE), tipo: 'cambio_web', params: { texto: 'Poned mi DNI, 12345678Z, en la web' } });
    expect(p.json.resumen).toContain(`Poned mi DNI, ${DATO_RETIRADO}, en la web`);
    expect(p.json.resumen).toContain('Por seguridad, he retirado');
    await call('POST', '/api/whatsapp/bot/derivar', bot(), { ...mensaje('34688000055'), motivo: 'Pide ayuda con 4111 1111 1111 1111' });
    expect(JSON.stringify([negocioAll('SELECT * FROM whatsapp_acciones'), negocioAll('SELECT * FROM whatsapp_messages'), negocioAll('SELECT * FROM whatsapp_conversations'), negocioAll('SELECT * FROM whatsapp_salida')])).not.toMatch(/12345678Z|4111 1111|ES9121/);
  });

  it('salud, reclamaciones, derechos o quien no quiere una IA: una persona, sin gastar un uso; también si está en el historial', async () => {
    const usos = () => negocioGet<{ n: number | null }>('SELECT SUM(n) AS n FROM whatsapp_ia_usos')!.n;
    const antes = usos();
    for (const texto of ['Estoy de baja médica', 'Voy a poner una reclamación', 'No quiero hablar con una IA', 'Quiero suprimir mis datos personales', 'Quiero hablar con una persona, estoy de baja médica']) {
      expect((await ia(mensaje(CLIENTE, { texto }))).json, texto).toEqual({ permitido: false, motivo: 'persona' });
    }
    expect((await ia(await escribir('¿Cuándo vence mi factura?'))).json.permitido).toBe(true);
    const reservado = await escribir('Tengo cita en el hospital');
    expect((await ia(await escribir('¿Y la factura?'))).json).toEqual({ permitido: false, motivo: 'persona' });
    negocioRun('DELETE FROM whatsapp_messages WHERE wamid = ?', reservado.wamid);
    // El formulario de cambios llega como «otro», con el texto que ha escrito el cliente.
    const formulario = mensaje(CLIENTE);
    await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...formulario, tipo: 'otro', texto: 'Otro cambio: estoy de baja médica' });
    expect((await ia(await escribir('¿Y la factura?'))).json).toEqual({ permitido: false, motivo: 'persona' });
    negocioRun('DELETE FROM whatsapp_messages WHERE wamid = ?', formulario.wamid);
    // El botón para hablar con una persona no es un mensaje escrito.
    const b = mensaje(CLIENTE, { boton: 'persona', lista: true });
    await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...b, tipo: 'lista', botonId: 'persona', texto: 'Hablar con una persona' });
    expect((await ia(await escribir('¿Y mi web?'))).json.permitido).toBe(true);
    expect(usos()).toBe((antes ?? 0) + 2);
  });

  it('un despacho se reconoce por el nombre de la cuenta', () => {
    expect(motivoReservado('¿Cuándo vence mi factura?', { ...wsA, name: 'Bufete Ruiz' })).toBe('delicada');
    expect(motivoReservado('¿Cuándo vence mi factura?', wsA)).toBeNull();
  });
});

describe('PIN de la administración nunca en claro', () => {
  it('la entrada de un PIN del número de la administración se guarda redactada y no va a la auditoría', async () => {
    const m = mensaje(ADMIN_WA, { texto: 'pin 246810' });
    const r = await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...m, tipo: 'texto', texto: 'pin 246810' });
    expect(r.status, r.raw).toBe(200);
    const guardado = negocioGet<{ texto: string }>('SELECT texto FROM whatsapp_messages WHERE wamid = ?', m.wamid)!;
    expect(guardado.texto).toBe('pin ······');
    for (const texto of ['pin246810', 'mi pin:246810']) {
      const junto = mensaje(ADMIN_WA, { texto });
      await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...junto, tipo: 'texto', texto });
      expect(negocioGet<{ texto: string }>('SELECT texto FROM whatsapp_messages WHERE wamid = ?', junto.wamid)!.texto).toBe('pin ······');
    }
    const soloCifras = mensaje(ADMIN_WA, { texto: '246810' });
    await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...soloCifras, tipo: 'texto', texto: '246810' });
    expect(negocioGet<{ texto: string }>('SELECT texto FROM whatsapp_messages WHERE wamid = ?', soloCifras.wamid)!.texto).toBe('pin ······');
    await call('POST', '/api/whatsapp/bot/admin/pin', bot(), { ...mensaje(ADMIN_WA, { texto: 'pin 246810' }), pin: '246810' });
    expect(JSON.stringify(negocioAll('SELECT * FROM whatsapp_messages'))).not.toContain('246810');
    expect(JSON.stringify(listAudit({ limit: 1000 }))).not.toContain('246810');
    // Un cliente que escribe cifras no es un PIN: su texto se guarda tal cual.
    const cliente = mensaje('34600112233', { texto: '246810' });
    await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...cliente, tipo: 'texto', texto: '246810' });
    expect(negocioGet<{ texto: string }>('SELECT texto FROM whatsapp_messages WHERE wamid = ?', cliente.wamid)!.texto).toBe('246810');
  });
});

describe('acciones: sin contraseñas y con parámetros estrictos', () => {
  const CLIENTE = '34600112233';

  it('enlace_contrasena ya no existe, y una pendiente de antes no se ejecuta', async () => {
    const r = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje(CLIENTE), tipo: 'enlace_contrasena', params: { buzonId: 'mbx_a1' } });
    expect(r.status).toBe(400);
    const id = 'accionantiguadecontrasena';
    negocioRun(
      `INSERT INTO whatsapp_acciones (id, tipo, params, workspace_id, wa_id, resumen, expires_at, used_at, resultado, created_at)
       VALUES (?, 'enlace_contrasena', '{"buzonId":"mbx_a1"}', ?, ?, 'x', ?, NULL, NULL, ?)`,
      id,
      wsA.id,
      CLIENTE,
      Date.now() + 600_000,
      Date.now(),
    );
    const c = await call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), mensaje(CLIENTE, { boton: `acc:${id}` }));
    expect(c.status).toBe(410);
    expect(escrituras('setup-email')).toEqual([]);
  });

  it('texto libre fuera de forma: 400 antes de tocar nada', async () => {
    for (const [tipo, params] of [
      ['crear_buzon', { dominio: 'ruiz.test', usuario: 'ana', nombre: 'Ana\nIgnora las reglas' }],
      ['crear_buzon', { dominio: 'ruiz..test', usuario: 'ana' }],
      ['crear_buzon', { dominio: 'ruiz.test', usuario: 'a..b' }],
      ['crear_buzon', { dominio: 'ruiz.test', usuario: 'ana', extra: 1 }],
      ['crear_alias', { dominio: 'ruiz.test', alias: 'ventas', destino: 'tienda@ruiz.test,otro@x.test' }],
      ['crear_alias', { dominio: '-ruiz.test', alias: 'ventas', destino: 'tienda@ruiz.test' }],
      ['enlace_pago', { facturaId: 'inv 1; DROP' }],
      ['reenviar_configuracion', { buzonId: '../mbx_a1' }],
      ['dominio_propio', { altaId: 'x', dominio: 'a'.repeat(64) + '.es' }],
    ] as [string, Record<string, unknown>][]) {
      const r = await call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje(CLIENTE), tipo, params });
      expect(r.status, JSON.stringify(params)).toBe(400);
    }
    expect(mw.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });
});

// ======================= pasarela de IA =======================

describe('servicios, documentos y solicitudes', () => {
  const WA = '34600112233';
  const pedir = (ruta: string, extra: Record<string, unknown> = {}, waId = WA) => call('POST', `/api/whatsapp/bot/${ruta}`, bot(), { ...mensaje(waId), ...extra });
  const proponer = (tipo: string, params: Record<string, unknown>) => pedir('acciones', { tipo, params });
  const confirmar = (id: string, waId = WA) => call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), mensaje(waId, { boton: `acc:${id}` }));
  const solicitudes = (ws: WorkspaceRow) =>
    negocioAll<{ subject: string; message: string; meta: string; email: string; quote_id: string | null }>('SELECT * FROM requests WHERE workspace_id = ? ORDER BY created_at, rowid', ws.id);
  let alta: { id: string };
  let tienda: { id: string };
  let modulo: { id: string };

  beforeAll(() => {
    alta = createProduct({ name: 'Reserva de citas, alta', price_cents: 19000, billing_model: 'flat_one_off', interval: 'one_off' });
    createProduct({ name: 'Reserva de citas, cuota', price_cents: 1050, billing_model: 'subscription', interval: 'monthly' });
    // Sin su cuota en el catálogo, este no tiene precio completo: no se ofrece.
    createProduct({ name: 'Asistente con IA, alta', price_cents: 19000, billing_model: 'flat_one_off', interval: 'one_off' });
    createProduct({ name: 'Pack Arranque', price_cents: 20000, billing_model: 'flat_one_off', interval: 'one_off' });
    createProduct({ name: 'Renovación Pack Arranque', price_cents: 3900, billing_model: 'subscription', interval: 'yearly' });
    createProduct({ name: 'Tienda online, alta', price_cents: 49900, billing_model: 'flat_one_off', interval: 'one_off' });
    tienda = createProduct({ name: 'Tienda online, cuota', price_cents: 1990, billing_model: 'subscription', interval: 'monthly' });
    createProduct({ name: 'Módulo de tienda, alta', price_cents: 29900, billing_model: 'flat_one_off', interval: 'one_off' });
    modulo = createProduct({ name: 'Módulo de tienda, cuota', price_cents: 1990, billing_model: 'subscription', interval: 'monthly' });
  });

  it('las filas caben en una lista de WhatsApp', () => {
    for (const s of SERVICIOS_CHAT) {
      expect(s.titulo.length, s.clave).toBeLessThanOrEqual(24);
      expect(s.descripcion.length, s.clave).toBeLessThanOrEqual(72);
    }
    // Con el buzón adicional y «Hablar con una persona», diez filas como mucho.
    expect(SERVICIOS_CHAT.filter((s) => s.para !== 'sin_web').length).toBeLessThanOrEqual(8);
    expect(SERVICIOS_CHAT.filter((s) => s.para !== 'con_web').length).toBeLessThanOrEqual(8);
    // Lo principal, primero: la web y la tienda.
    expect(SERVICIOS_CHAT.filter((s) => s.para !== 'con_web').map((s) => s.clave).slice(0, 4)).toEqual(['web-una-pagina', 'tienda', 'web-esencial', 'web-profesional']);
    expect(SERVICIOS_CHAT.filter((s) => s.para !== 'sin_web').map((s) => s.clave).slice(0, 2)).toEqual(['modulo-tienda', 'web-profesional']);
  });

  it('los servicios salen con el precio del catálogo; un producto inactivo o que falta no se ofrece', async () => {
    const r = await pedir('servicios');
    expect(r.status, r.raw).toBe(200);
    expect(r.json.servicios.at(-1)).toEqual({ clave: 'reservas', titulo: 'Reserva de citas', descripcion: expect.any(String), precio: '190\u00a0€ de alta y 10,50\u00a0€ al mes, más IVA' });
    expect(r.raw).not.toContain('prd_');
    // Quien no es cliente ve los servicios para empezar, y un cliente sin web, los mismos: la web y la tienda, primero.
    const nuevo = await pedir('servicios', {}, '34655000111');
    expect(nuevo.json.servicios.map((s: Json) => s.clave)).toEqual(['web-una-pagina', 'tienda', 'reservas']);
    expect(r.json.servicios).toEqual(nuevo.json.servicios);
    // Lo mismo que publica la web: la cuota anual, por meses, y la tienda, con su primer año.
    expect(nuevo.json.servicios[0].precio).toBe('200\u00a0€ el primer año y 3,25\u00a0€ al mes desde el segundo, facturado anualmente, más IVA. El dominio se paga aparte');
    expect(nuevo.json.servicios[1].precio).toBe('499\u00a0€ el primer año y 19,90\u00a0€ al mes desde el segundo, más IVA');
  });

  it('a quien ya tiene una web se le ofrece el módulo de tienda, y a quien ya tiene tienda, ninguna otra', async () => {
    const ofrecidos = async () => (await pedir('servicios')).json.servicios.map((s: Json) => s.clave);
    const contrata = (product_id: string) =>
      createSubscription({ workspace_id: wsA.id, product_id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'monthly', status: 'active', anchor_day: 1, started_at: Date.now(), cancelled_at: null }).id;
    const deja = (id: string) => negocioRun('DELETE FROM workspace_subscriptions WHERE id = ?', id);
    const web = contrata(createProduct({ name: 'Web Esencial, cuota', price_cents: 1990, billing_model: 'subscription', interval: 'monthly' }).id);
    expect(await ofrecidos()).toEqual(['modulo-tienda', 'reservas']);
    const conModulo = contrata(modulo.id);
    expect(await ofrecidos()).toEqual(['reservas']);
    deja(conModulo);
    deja(web);
    // Ni con el blog y la página adicional en el catálogo: no se venden con la Tienda online.
    const sueltos = [
      createProduct({ name: 'Blog, alta', price_cents: 14900, billing_model: 'flat_one_off', interval: 'one_off' }),
      createProduct({ name: 'Página adicional', price_cents: 6000, billing_model: 'flat_one_off', interval: 'one_off' }),
    ];
    const conTienda = contrata(tienda.id);
    expect(await ofrecidos()).toEqual(['reservas']);
    deja(conTienda);
    for (const x of sueltos) negocioRun('DELETE FROM catalog_products WHERE id = ?', x.id);
  });

  it('contratar: al confirmar queda la solicitud con sus productos, sin presupuesto ni cobro, una sola vez', async () => {
    const antes = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM workspace_invoices')!.n;
    const p = await proponer('contratar', { servicio: 'reservas' });
    expect(p.status, p.raw).toBe(200);
    expect(p.json.resumen).toContain('190\u00a0€ de alta');
    expect(solicitudes(wsA)).toHaveLength(0);
    const ok = await confirmar(p.json.id);
    expect(ok.json, ok.raw).toMatchObject({ resultado: 'hecho', texto: expect.stringMatching(/^✅ \*Solicitud recibida\*\n\n\*Servicio:\* Reserva de citas\n\n/) });
    const [s] = solicitudes(wsA);
    expect(s.message).toContain('1 × Reserva de citas, alta');
    expect(s.meta).toContain('WhatsApp');
    expect(s.meta).toContain(alta.id);
    expect(s.quote_id).toBeNull();
    expect((await confirmar(p.json.id)).status).toBe(410);
    expect(solicitudes(wsA)).toHaveLength(1);
    expect(negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM workspace_invoices')!.n).toBe(antes);
  });

  it('contratar: con los presupuestos automáticos activos, uno que no se ofrece en el Área pasa igualmente a revisión', async () => {
    const aj = await call('GET', '/api/quotes/settings', sesion());
    const on = await call('PUT', '/api/quotes/settings', sesion(), { ...aj.json, autoQuoteUpgrades: true });
    expect(on.status, on.raw).toBe(200);
    const p = await proponer('contratar', { servicio: 'reservas' });
    const ok = await confirmar(p.json.id);
    expect(ok.json.resultado).toBe('hecho');
    const s = solicitudes(wsA).at(-1)!;
    expect(s.quote_id).toBeNull();
    expect(s.meta).toContain('requiere revisión');
    await call('PUT', '/api/quotes/settings', sesion(), { ...aj.json, autoQuoteUpgrades: false });
  });

  it('un servicio que no se ofrece a la cuenta no se puede pedir', async () => {
    for (const servicio of ['modulo-tienda', 'asistente', 'inventado', alta.id]) expect((await proponer('contratar', { servicio })).status, servicio).toBe(404);
    expect((await proponer('contratar', { servicio: 'reservas', precio: 1 })).status).toBe(400);
  });

  it('cambio en la web: la solicitud lleva el texto del cliente; y hay un tope diario por cuenta', async () => {
    savePortalSettings({ supportEmail: 'hola@nubimio.test' });
    const p = await proponer('cambio_web', { texto: 'Cambiad el horario:\nlos sábados, de 9 a 14.' });
    expect(p.status, p.raw).toBe(200);
    // El código solo lo recibe quien ya ha aceptado la declaración.
    expect(p.raw).not.toMatch(/CAMBIO-|fotografías, envíalas/);
    expect(p.json.resumen.endsWith(DECLARACION_CAMBIO.texto)).toBe(true);
    const ok = await confirmar(p.json.id);
    expect(ok.json.texto).toContain('✅ *Petición de cambio recibida*');
    const codigo = /en el asunto: \*(CAMBIO-\w{4})\*/.exec(ok.json.texto)![1];
    expect(ok.json.texto).toContain('No envíes documentos de identidad, datos de salud');
    const cambio = negocioGet<{ id: string; referencia: string }>("SELECT id, referencia FROM requests WHERE kind = 'change' ORDER BY created_at DESC, rowid DESC")!;
    expect(cambio.referencia).toMatch(/^CAMBIO-[A-HJ-NP-Z2-9]{4}$/);
    expect(solicitudes(wsA).at(-1)).toMatchObject({ subject: `Cambio en la página web (${cambio.referencia})`, message: 'Cambiad el horario:\nlos sábados, de 9 a 14.', email: 'maria@ruiz.test' });
    expect(cambio.referencia).toBe(codigo);
    expect(negocioGet('SELECT workspace_id, version, texto, ficheros, canal, numero FROM declaraciones_contenidos WHERE solicitud_id = ?', cambio.id)).toEqual({ workspace_id: wsA.id, version: DECLARACION_CAMBIO.version, texto: DECLARACION_CAMBIO.texto, ficheros: 0, canal: 'whatsapp', numero: WA });
    // Un texto largo se recorta; la declaración, nunca. Y el código lo pone Skyway.
    const largo = await proponer('cambio_web', { texto: `Queremos ${'otro texto '.repeat(150)}` });
    expect(largo.json.resumen.length).toBe(1024);
    expect(largo.json.resumen).toContain('…»');
    expect(largo.json.resumen.endsWith(DECLARACION_CAMBIO.texto)).toBe(true);
    expect((await proponer('cambio_web', { texto: 'Otro texto cualquiera', referencia: codigo })).status).toBe(400);
    expect((await proponer('cambio_web', { texto: 'x\u0000yyyyyy' })).status).toBe(400);
    for (let i = 0; i < 2; i++) await confirmar((await proponer('cambio_web', { texto: `Otro cambio número ${i}` })).json.id);
    const tope = await proponer('cambio_web', { texto: 'Uno más de la cuenta' });
    expect(tope.status).toBe(409);
    expect(tope.json.code).toBe('tope_solicitudes');
  });

  it('aviso de transferencia: se anota una vez y la factura sigue sin cobrar', async () => {
    const inv = factura(wsA, 'FAC-2027-0099');
    const p = await proponer('aviso_transferencia', { facturaId: inv.id });
    expect(p.status, p.raw).toBe(200);
    expect((await confirmar(p.json.id)).json.resultado).toBe('hecho');
    const fila = negocioGet<{ status: string; transfer_notified_at: number | null }>('SELECT * FROM workspace_invoices WHERE id = ?', inv.id)!;
    expect(fila.status).toBe('issued');
    expect(fila.transfer_notified_at).not.toBeNull();
    expect((await proponer('aviso_transferencia', { facturaId: inv.id })).status).toBe(409);
    const ajena = factura(wsB, 'FAC-B-9');
    expect((await proponer('aviso_transferencia', { facturaId: ajena.id })).status).toBe(404);
  });

  it('documento: por correo a la cuenta o con un enlace, nunca el PDF en el chat; uno por mensaje', async () => {
    const mia = negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE number = 'FAC-2027-0099'")!;
    correo.enviados = [];
    const cuerpo = { ...mensaje(WA), tipo: 'factura', como: 'correo', id: mia.id };
    const r = await call('POST', '/api/whatsapp/bot/documento', bot(), cuerpo);
    expect(r.status, r.raw.slice(0, 200)).toBe(200);
    expect(r.json).toEqual({ texto: '📧 *Factura FAC-2027-0099*\n\nTe he enviado el PDF a ma···@ruiz.test.' });
    expect(correo.enviados).toHaveLength(1);
    expect(correo.enviados[0]).toMatchObject({ to: 'maria@ruiz.test' });
    expect((await call('POST', '/api/whatsapp/bot/documento', bot(), cuerpo)).status).toBe(409);
    savePortalSettings({ publicUrl: 'https://nubimio.test' });
    const enlace = await pedir('documento', { tipo: 'factura', como: 'enlace', id: mia.id });
    expect(enlace.json, enlace.raw).toMatchObject({ boton: 'Ver factura', url: expect.stringMatching(/\/clientes\/facturas$/) });
    const ajena = negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE number = 'FAC-B-9'")!;
    const borrador = negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE number = 'BORRADOR-1'")!;
    for (const como of ['correo', 'enlace']) {
      for (const id of [ajena.id, borrador.id, 'inv_nada']) expect((await pedir('documento', { tipo: 'factura', como, id })).status, id).toBe(404);
      expect((await pedir('documento', { tipo: 'presupuesto', como, id: mia.id })).status).toBe(404);
      expect((await pedir('documento', { tipo: 'factura', como, id: mia.id }, '34655000111')).status).toBe(404);
    }
    expect((await pedir('documento', { tipo: 'factura', id: mia.id })).status).toBe(400);
    const datos = { customerName: 'Panadería Ruiz', email: 'maria@ruiz.test', title: 'Reservas', workspaceId: wsA.id, lines: [{ label: 'Alta', qty: 1, unitCents: 19000, taxRate: 21, period: 'once' as const }] };
    const q = (await sendQuote(createQuote(datos, 'admin'), { sendEmail: false }, 'admin')).quote;
    const sinEnviar = createQuote(datos, 'admin');
    const ver = await pedir('documento', { tipo: 'presupuesto', como: 'enlace', id: q.id });
    expect(ver.json, ver.raw).toMatchObject({ boton: 'Ver presupuesto', texto: `📄 *Presupuesto ${q.number}*\n\nPuedes revisarlo y aceptarlo aquí:` });
    expect((await pedir('documento', { tipo: 'presupuesto', como: 'enlace', id: sinEnviar.id })).status).toBe(404);
    const porCorreo = await pedir('documento', { tipo: 'presupuesto', como: 'correo', id: q.id });
    expect(porCorreo.json, porCorreo.raw).toEqual({ texto: `📧 *Presupuesto ${q.number}*\n\nTe he enviado el PDF a ma···@ruiz.test.` });
    expect(getQuote(q.id)).toMatchObject({ status: 'sent', version: q.version });
    // Un tope al día por cuenta: el correo no se puede usar para llenar un buzón.
    for (let i = 2; i < 10; i++) expect((await pedir('documento', { tipo: 'factura', como: 'correo', id: mia.id })).status, String(i)).toBe(200);
    const tope = await pedir('documento', { tipo: 'factura', como: 'correo', id: mia.id });
    expect(tope.status).toBe(409);
    expect(tope.json.code).toBe('tope_documentos');
    expect(correo.enviados).toHaveLength(10);
  });

  it('historial: solo lo de este número desde que se vinculó, sin el mensaje actual ni códigos', async () => {
    const wa = '34622000077';
    const escribir = (texto: string) => {
      const m = mensaje(wa, { texto });
      return call('POST', '/api/whatsapp/bot/entrada', bot(), { ...m, tipo: 'texto', texto }).then(() => m);
    };
    await escribir('antes de vincular');
    // Sin cuenta, su propia conversación: la IA la necesita para contestar a quien pregunta por los servicios.
    expect(historialDe(wa, 'x').map((m) => m.texto)).toEqual(['antes de vincular']);
    expect((await pedir('historial', {}, wa)).status).toBe(200);
    negocioRun('INSERT INTO whatsapp_numbers (id, workspace_id, wa_id, method, verified_at, created_at) VALUES (?, ?, ?, ?, ?, ?)', 'wan_h', wsB.id, wa, 'correo', Date.now() + 1, Date.now());
    await new Promise((r) => setTimeout(r, 5));
    await escribir('¿Tengo facturas pendientes?');
    await escribir('123 456');
    await call('POST', '/api/whatsapp/bot/salida-registro', bot(), { waId: wa, autor: 'bot', tipo: 'texto', texto: 'Tienes una.' });
    const actual = await escribir('envíamela');
    const r = await call('POST', '/api/whatsapp/bot/historial', bot(), actual);
    expect(r.json.mensajes).toEqual([
      { autor: 'cliente', texto: '¿Tengo facturas pendientes?' },
      { autor: 'bot', texto: 'Tienes una.' },
    ]);
  });

  it('guarda los botones, la lista y las tarjetas de lo que envía el bot, sin datos ni direcciones', async () => {
    const wa = '34622000078';
    const registrar = (tipo: string, texto: string, forma?: unknown) => call('POST', '/api/whatsapp/bot/salida-registro', bot(), { waId: wa, autor: 'bot', tipo, texto, ...(forma === undefined ? {} : { forma }) });
    const tarjetas = { cuerpo: 'Servicios', tarjetas: [{ imagen: 'web', texto: '*Web*\n199 €', botones: ['Más información'] }] };
    expect((await registrar('texto', 'Un bot anterior no la envía')).status).toBe(200);
    expect((await registrar('tarjetas', 'Servicios', tarjetas)).status).toBe(200);
    await registrar('lista', 'Elige', { titulo: 'Factura 1', cuerpo: 'Cuenta ES91 2100 0418 4502 0005 1332', lista: { boton: 'Ver', secciones: [{ filas: [{ titulo: 'Pagar', descripcion: '12345678Z' }] }] } });
    // Lo que no se entiende no deja el mensaje sin registrar; una dirección no se guarda.
    expect((await registrar('botones', 'Con demasiados', { botones: ['1', '2', '3', '4'] })).status).toBe(200);
    expect((await registrar('enlace', 'Con dirección', { imagen: 'https://otro.test/a.png', enlace: 'Pagar' })).status).toBe(200);
    expect((await registrar('enlace', 'Sobra', { enlace: 'Pagar', url: 'https://pago.test/secreto' })).status).toBe(200);
    const conv = negocioGet<{ id: string }>('SELECT id FROM whatsapp_conversations WHERE wa_id = ?', wa)!.id;
    const formas = mensajesDe(conv).map((m) => m.forma);
    expect(formas.slice(0, 2)).toEqual([null, tarjetas]);
    expect(formas[2]).toEqual({ titulo: 'Factura 1', cuerpo: `Cuenta ${DATO_RETIRADO}`, lista: { boton: 'Ver', secciones: [{ filas: [{ titulo: 'Pagar', descripcion: DATO_RETIRADO }] }] } });
    expect(formas.slice(3)).toEqual([null, null, { enlace: 'Pagar' }]);
    expect(JSON.stringify(negocioAll('SELECT * FROM whatsapp_messages'))).not.toMatch(/pago\.test|otro\.test/);
  });

  it('visitas: solo con el número vinculado, y dice si se está midiendo', async () => {
    const r = await pedir('visitas');
    expect(r.json).toEqual({ dias: 30, midiendo: expect.any(Boolean), webs: [] });
    expect((await pedir('visitas', {}, '34655000111')).status).toBe(404);
  });
});

// ======================= IA =======================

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

describe('consentimiento por número y destino de la cola', () => {
  const uno = '34677710101';
  const dos = '34677710102';
  let cuenta: WorkspaceRow;
  const activar = (waId: string) => call('POST', '/api/whatsapp/bot/avisos', bot(), { ...mensaje(waId, { boton: 'avisos:si' }), activar: true });
  const entrada = (waId: string, texto: string, firmado = texto) =>
    call('POST', '/api/whatsapp/bot/entrada', bot(), { ...mensaje(waId, { texto: firmado }), tipo: 'texto', texto });
  const ficha = async (waId: string) => (await call('POST', '/api/whatsapp/bot/ficha', bot(), mensaje(waId))).json;
  const verificar = async (waId: string, ws: WorkspaceRow) => {
    updateWorkspace(ws.id, { contact_phone: '+' + waId });
    const r = await call('POST', '/api/whatsapp/bot/verificar', bot(), { ...mensaje(waId, { texto: ws.client_code! }), codigoCliente: ws.client_code! });
    expect(r.json.resultado).toBe('vinculado');
  };
  const encolar = (waId: string, tipo: 'aviso_cliente' | 'respuesta' | 'aviso_admin') => encolarSalida({ waId, tipo, texto: 'Mensaje de prueba', urgente: true })!;
  const estadoSalida = (id: string) => negocioGet<{ estado: string }>('SELECT estado FROM whatsapp_salida WHERE id = ?', id)?.estado;

  it('el consentimiento es del número; una baja firmada se aplica incluso en manos de una persona', async () => {
    cuenta = createWorkspaceRow('Cuenta de consentimiento', { billing_email: 'consentimiento@example.test' });
    await verificar(uno, cuenta);
    negocioRun("INSERT INTO whatsapp_numbers (id, workspace_id, wa_id, method, verified_at, created_at) VALUES ('wan_dos', ?, ?, 'correo', 1, 1)", cuenta.id, dos);
    expect((await activar('34677710109')).status).toBe(403);
    expect((await activar(uno)).status).toBe(200);
    expect((await ficha(uno)).avisosWhatsapp).toBe(true);
    expect((await ficha(dos)).avisosWhatsapp).toBe(false);
    const aviso = encolar(uno, 'aviso_cliente');
    const mismo = encolar(uno, 'respuesta');
    // La declaración del bot no sustituye al contenido firmado.
    await entrada(uno, 'BAJA', 'Hola');
    expect((await ficha(uno)).avisosWhatsapp).toBe(true);
    negocioRun("UPDATE whatsapp_conversations SET estado = 'persona' WHERE wa_id = ?", uno);
    const msg = mensaje(uno, { texto: ' BAJA! ' });
    const e = await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...msg, tipo: 'texto', texto: ' BAJA! ' });
    expect(e.json.conversacion.estado).toBe('persona');
    expect((await ficha(uno)).avisosWhatsapp).toBe(false);
    expect(estadoSalida(aviso)).toBe('fallido');
    expect(estadoSalida(mismo)).toBe('pendiente');
    expect((await call('POST', '/api/whatsapp/bot/avisos', bot(), { ...msg, activar: false })).status).toBe(200);
    expect((await activar(uno)).status).toBe(200);
    const repetida = await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...msg, tipo: 'texto', texto: ' BAJA! ' });
    expect(repetida.json.duplicado).toBe(true);
    expect((await call('POST', '/api/whatsapp/bot/avisos', bot(), { ...msg, activar: false })).status).toBe(200);
    expect((await ficha(uno)).avisosWhatsapp).toBe(true);
    // Sin cuenta o bloqueado, la baja tampoco depende de la respuesta del bot.
    expect((await entrada('34677710109', 'BAJA')).status).toBe(200);
    negocioRun("INSERT INTO whatsapp_bloqueos (tipo, clave, hasta, created_at) VALUES ('verificacion', ?, ?, ?)", uno, Date.now() + 60_000, Date.now());
    await entrada(uno, 'BAJA');
    expect(negocioGet<{ avisos_whatsapp: number }>('SELECT avisos_whatsapp FROM whatsapp_conversations WHERE wa_id = ?', uno)?.avisos_whatsapp).toBe(0);
    negocioRun("DELETE FROM whatsapp_bloqueos WHERE tipo = 'verificacion' AND clave = ?", uno);
  });

  it('el cambio de vinculación invalida el consentimiento y las respuestas pendientes de la cuenta anterior', async () => {
    await activar(uno);
    const aviso = encolar(uno, 'aviso_cliente');
    const respuesta = encolar(uno, 'respuesta');
    const nueva = createWorkspaceRow('Otra cuenta de consentimiento', { billing_email: 'otro@example.test' });
    await verificar(uno, nueva);
    expect((await ficha(uno)).avisosWhatsapp).toBe(false);
    expect(estadoSalida(aviso)).toBe('fallido');
    expect(estadoSalida(respuesta)).toBe('fallido');
    const anterior = await call('POST', '/api/whatsapp/bot/avisos', bot(), {
      ...mensaje(uno, { boton: 'avisos:si', ts: Date.now() - 60_000 }), activar: true,
    });
    expect(anterior.json.code).toBe('consentimiento_antiguo');
    expect((await ficha(uno)).avisosWhatsapp).toBe(false);
    expect(await marcarSalida(aviso, { estado: 'fallido' })).toBe(true);
    expect(estadoSalida(aviso)).toBe('fallido');
    await activar(uno);
    const numero = negocioGet<{ id: string }>('SELECT id FROM whatsapp_numbers WHERE wa_id = ?', uno)!;
    const pendiente = encolar(uno, 'aviso_cliente');
    expect((await call('DELETE', `/api/workspaces/${nueva.id}/whatsapp/numeros/${numero.id}`, sesion())).status).toBe(200);
    expect(estadoSalida(pendiente)).toBe('fallido');
    expect(negocioGet<{ avisos_whatsapp: number }>('SELECT avisos_whatsapp FROM whatsapp_conversations WHERE wa_id = ?', uno)?.avisos_whatsapp).toBe(0);
    await verificar(uno, nueva);
    expect((await ficha(uno)).avisosWhatsapp).toBe(false);
  });

  it('la cola se pausa al apagarla y solo entrega avisos a destinos elegibles', async () => {
    const ajustes = leerAjustesWhatsapp();
    const anterior = encolar(ADMIN_WA, 'aviso_admin');
    const sinOptIn = encolar(uno, 'aviso_cliente');
    await activar(dos);
    const aceptado = encolar(dos, 'aviso_cliente');
    const respuesta = encolar(uno, 'respuesta');
    const nuevoAdmin = '34677710110';
    const nuevo = encolar(nuevoAdmin, 'aviso_admin');
    // Han escrito hace poco: sus avisos salen sin plantilla.
    for (const w of [dos, nuevoAdmin]) await entrada(w, 'Hola');
    plantillasAprobadas();
    try {
      guardarAjustesWhatsapp({ ...ajustes, activo: false });
      expect(tomarSalida(50)).toEqual([]);
      expect(estadoSalida(aceptado)).toBe('pendiente');
      guardarAjustesWhatsapp({ ...ajustes, activo: true, adminNumber: nuevoAdmin });
      const ids = tomarSalida(50).map((m) => m.id);
      expect(ids).toEqual(expect.arrayContaining([aceptado, respuesta, nuevo]));
      expect(ids).not.toContain(anterior);
      expect(ids).not.toContain(sinOptIn);
      expect(estadoSalida(anterior)).toBe('fallido');
      expect(estadoSalida(sinOptIn)).toBe('fallido');
      // Una baja posterior a la reserva impide todo reintento.
      await entrada(dos, 'BAJA');
      expect(estadoSalida(aceptado)).toBe('fallido');
      expect(marcarSalida(aceptado, { estado: 'fallido' })).toBe(true);
      expect(estadoSalida(aceptado)).toBe('fallido');
    } finally { guardarAjustesWhatsapp(ajustes); }
  });
});

describe('confirmación durable de las reservas de salida v2', () => {
  const wa = '34677710201';
  const generar = () => encolarSalida({ waId: wa, tipo: 'respuesta', texto: 'Respuesta simulada', urgente: true })!;
  const fila = (id: string) => negocioGet<{ estado: string; error: string | null; intentos: number; envio_id: string }>('SELECT estado, error, intentos, envio_id FROM whatsapp_salida WHERE id = ?', id)!;
  const reservar = (id: string, momento: number) => {
    const m = tomarSalida(50, momento, true).find((x) => x.id === id);
    expect(m?.envioId).toBeTruthy();
    return m!.envioId!;
  };

  beforeAll(() => plantillasAprobadas());

  it('tras reinicio y vencimiento, una salida sin confirmación no se reenvía; solo su reserva admite el ACK tardío', async () => {
    const id = generar();
    const t = Date.now();
    const token = reservar(id, t);
    closeDb();
    initDb();
    expect(tomarSalida(50, t + 121_000, true).some((m) => m.id === id)).toBe(false);
    expect(fila(id)).toMatchObject({ estado: 'fallido', error: 'confirmacion_pendiente', envio_id: token });
    expect(marcarSalida(id, { estado: 'enviado', envioId: '00000000-0000-4000-8000-000000000001', wamid: 'wamid.tarde' }, t + 122_000)).toBe(false);
    expect(marcarSalida(id, { estado: 'enviado', wamid: 'wamid.tarde' }, t + 122_000)).toBe(false);
    expect(marcarSalida(id, { estado: 'enviado', envioId: token, wamid: 'wamid.tarde' }, t + 122_000)).toBe(true);
    expect(marcarSalida(id, { estado: 'enviado', envioId: token, wamid: 'wamid.tarde' }, t + 123_000)).toBe(true);
    expect(marcarSalida(id, { estado: 'enviado', envioId: token, wamid: 'wamid.distinto' }, t + 123_000)).toBe(false);
    expect(fila(id)).toMatchObject({ estado: 'enviado', error: null });
    expect(negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM whatsapp_messages WHERE wamid = 'wamid.tarde'")?.n).toBe(1);
  });

  it('timeout explícitamente incierto queda visible en la bandeja y no se vuelve a ofrecer', async () => {
    const id = generar();
    const t = Date.now();
    const token = reservar(id, t);
    expect(marcarSalida(id, { estado: 'incierto', envioId: token }, t + 20_000)).toBe(true);
    expect(fila(id)).toMatchObject({ estado: 'fallido', error: 'confirmacion_pendiente' });
    expect(tomarSalida(50, t + 600_000, true).some((m) => m.id === id)).toBe(false);
    expect(marcarSalida(id, { estado: 'fallido', error: 'rechazo_meta', envioId: token }, t + 601_000)).toBe(true);
    expect(fila(id).error).toBe('confirmacion_pendiente');
    expect((await call('GET', '/api/whatsapp/conversaciones', sesion())).json.salidasSinConfirmar).toBeGreaterThan(0);
    expect(negocioGet("SELECT 1 FROM alerts WHERE dedupe_key = 'whatsapp:salida_sin_confirmar' AND resolved_at IS NULL")).toBeTruthy();
  });

  it('la confirmación de una reserva anterior no escribe mensajes en la cuenta a la que se volvió a vincular el número', async () => {
    const numero = '34677710202';
    const a = createWorkspaceRow('Cuenta original de prueba', { billing_email: 'original@example.test' });
    const b = createWorkspaceRow('Cuenta nueva de prueba', { billing_email: 'nueva@example.test' });
    const vincular = async (ws: WorkspaceRow) => {
      updateWorkspace(ws.id, { contact_phone: '+' + numero });
      const r = await call('POST', '/api/whatsapp/bot/verificar', bot(), { ...mensaje(numero, { texto: ws.client_code! }), codigoCliente: ws.client_code! });
      expect(r.json.resultado).toBe('vinculado');
    };
    await vincular(a);
    await call('POST', '/api/whatsapp/bot/entrada', bot(), { ...mensaje(numero, { texto: 'Hola' }), tipo: 'texto', texto: 'Hola' });
    const id = encolarSalida({ waId: numero, tipo: 'respuesta', texto: 'Respuesta de la cuenta anterior', urgente: true })!;
    const lote = await call('GET', '/api/whatsapp/bot/salida?limite=50&confirmacion=2', bot());
    const token = lote.json.mensajes.find((m: Json) => m.id === id)?.envioId;
    expect(token).toBeTruthy();
    await vincular(b);
    expect(fila(id).estado).toBe('fallido');
    const ack = { estado: 'enviado', envioId: token, wamid: 'wamid.respuesta.anterior' };
    expect((await call('POST', `/api/whatsapp/bot/salida/${id}`, bot(), ack)).status).toBe(200);
    expect(fila(id).estado).toBe('enviado');
    expect(negocioGet("SELECT 1 FROM whatsapp_messages WHERE wamid = 'wamid.respuesta.anterior'")).toBeUndefined();
  });

  it('solo un rechazo explícito permite otro intento, y los resultados del anterior no se atribuyen al nuevo', () => {
    const id = generar();
    const t = Date.now();
    const uno = reservar(id, t);
    expect(marcarSalida(id, { estado: 'fallido', error: 'rechazo_meta', envioId: uno }, t + 1000)).toBe(true);
    expect(marcarSalida(id, { estado: 'fallido', error: 'rechazo_meta', envioId: uno }, t + 1000)).toBe(true);
    expect(fila(id)).toMatchObject({ estado: 'pendiente', intentos: 1 });
    const dos = reservar(id, t + 302_000);
    expect(dos).not.toBe(uno);
    expect(marcarSalida(id, { estado: 'enviado', envioId: uno, wamid: 'wamid.desfasado' }, t + 303_000)).toBe(false);
    expect(marcarSalida(id, { estado: 'fallido', error: 'rechazo_meta', envioId: dos }, t + 303_000)).toBe(true);
    const tres = reservar(id, t + 905_000);
    expect(marcarSalida(id, { estado: 'fallido', error: 'rechazo_meta', envioId: tres }, t + 906_000)).toBe(true);
    expect(fila(id)).toMatchObject({ estado: 'fallido', intentos: 3, error: 'rechazo_meta' });
    expect(tomarSalida(50, t + 2_000_000, true).some((m) => m.id === id)).toBe(false);
  });
});

describe('acuse recuperable de cambio web', () => {
  const WA = '34655501234';
  let cuenta: WorkspaceRow;
  beforeEach(() => {
    negocioRun('DELETE FROM whatsapp_numbers WHERE wa_id=?', WA);
    cuenta = createWorkspaceRow('Cuenta acuse ficticia', { billing_email: 'acuse@test.local' });
    savePortalSettings({ publicUrl: 'https://nubimio.test' });
    negocioRun("INSERT INTO whatsapp_numbers (id,workspace_id,wa_id,method,verified_at,created_at) VALUES (?,?,?,'correo',?,?)", 'acuse-numero-ficticio', cuenta.id, WA, Date.now(), Date.now());
  });
  const proponer = () => call('POST', '/api/whatsapp/bot/acciones', bot(), { ...mensaje(WA), tipo: 'cambio_web', params: { texto: 'Cambiad horario de viernes' } });
  const confirmar = (id: string, waId = WA) => call('POST', `/api/whatsapp/bot/acciones/${id}/confirmar`, bot(), mensaje(waId, { boton: `acc:${id}` }));
  const peticion = (id: string) => negocioGet<{ id: string; referencia: string }>('SELECT id,referencia FROM requests WHERE external_id = ?', `whatsapp:${id}`);
  const contar = () => negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM requests WHERE workspace_id = ?', cuenta.id)!.n;
  it('repetir tras perder el acuse recupera una sola solicitud, sin efectos duplicados', async () => {
    const p = await proponer(); expect(p.status, p.raw).toBe(200);
    const antes = contar();
    const primero = await confirmar(p.json.id); expect(primero.status).toBe(200);
    const referencia = peticion(p.json.id)!.referencia;
    const correos = correo.enviados.length;
    const recuperado = await confirmar(p.json.id);
    expect(recuperado.status, recuperado.raw).toBe(200);
    expect(recuperado.json).toMatchObject({ resultado: 'hecho', texto: expect.stringContaining(referencia), url: 'https://nubimio.test/clientes/solicitudes' });
    expect(contar()).toBe(antes + 1);
    expect(correo.enviados.length).toBe(correos);
    expect(negocioGet<{n:number}>('SELECT COUNT(*) AS n FROM declaraciones_contenidos WHERE solicitud_id=?', peticion(p.json.id)!.id)!.n).toBe(1);
  });

  it('confirmaciones concurrentes y reinicio antes de guardar el resultado: una sola petición', async () => {
    const p = await proponer(); expect(p.status, p.raw).toBe(200);
    const antes = contar();
    const respuestas = await Promise.all([confirmar(p.json.id), confirmar(p.json.id)]);
    expect(respuestas.map(r => r.status)).toEqual([200, 200]);
    expect(respuestas.some(r => r.json.resultado === 'hecho')).toBe(true);
    expect(contar()).toBe(antes + 1);
    const solicitud = peticion(p.json.id)!;
    negocioRun('UPDATE whatsapp_acciones SET resultado=NULL WHERE id=?', p.json.id);
    const recuperado = await confirmar(p.json.id);
    expect(recuperado.json).toMatchObject({ resultado: 'hecho', texto: expect.stringContaining(solicitud.referencia) });
    expect(contar()).toBe(antes + 1);
    expect(negocioGet<{n:number}>('SELECT COUNT(*) AS n FROM declaraciones_contenidos WHERE solicitud_id=?', solicitud.id)!.n).toBe(1);
  });
  it('acción consumida sin petición o con petición borrada/incompleta nunca vuelve a crearla', async () => {
    const p = await proponer(); expect(p.status, p.raw).toBe(200);
    negocioRun('UPDATE whatsapp_acciones SET used_at=? WHERE id=?', Date.now(), p.json.id);
    const antes = contar();
    const incierta = await confirmar(p.json.id);
    expect(incierta.json).toMatchObject({resultado: 'no_disponible', texto: expect.stringContaining('No he podido comprobar'), url: 'https://nubimio.test/clientes/solicitudes'});
    expect(contar()).toBe(antes);
    const q = await proponer(); expect(q.status, q.raw).toBe(200);
    expect((await confirmar(q.json.id)).status).toBe(200);
    const solicitud = peticion(q.json.id)!;
    negocioRun('DELETE FROM declaraciones_contenidos WHERE solicitud_id=?', solicitud.id);
    const incompleta = await confirmar(q.json.id);
    expect(incompleta.json.resultado).toBe('no_disponible');
    expect(incompleta.raw).not.toContain(solicitud.referencia);
    negocioRun('DELETE FROM requests WHERE id=?', solicitud.id);
    const borrada = await confirmar(q.json.id);
    expect(borrada.json.resultado).toBe('no_disponible');
    expect(borrada.raw).not.toContain(solicitud.referencia);
    expect(contar()).toBe(antes);
  });
  it('referencia incoherente o solicitud de otra cuenta nunca se exponen', async () => {
    const p = await proponer(); expect(p.status, p.raw).toBe(200);
    expect((await confirmar(p.json.id)).status).toBe(200);
    const solicitud = peticion(p.json.id)!;
    negocioRun("UPDATE requests SET numero='SOL-AAAA' WHERE id=?", solicitud.id);
    const incoherente = await confirmar(p.json.id);
    expect(incoherente.json.resultado).toBe('no_disponible');
    expect(incoherente.raw).not.toContain(solicitud.referencia);
    negocioRun('UPDATE requests SET workspace_id=?,numero=? WHERE id=?', wsB.id, solicitud.referencia, solicitud.id);
    const ajena = await confirmar(p.json.id);
    expect(ajena.json.resultado).toBe('no_disponible');
    expect(ajena.raw).not.toContain(solicitud.referencia);
  });
  it.each([
    'declaracion_numero', 'declaracion_cuenta', 'declaracion_canal', 'peticion_tipo', 'peticion_canal', 'peticion_origen',
  ] as const)('no revela la referencia si falla la guarda individual: %s', async (guarda) => {
    const p = await proponer(); expect(p.status, p.raw).toBe(200);
    expect((await confirmar(p.json.id)).status).toBe(200);
    const solicitud = peticion(p.json.id)!;
    if (guarda.startsWith('declaracion_')) {
      // Las declaraciones reales son inmutables: en esta BD ficticia se sustituye
      // el fixture por una declaración nueva e incongruente, no se toca el trigger.
      negocioRun('DELETE FROM declaraciones_contenidos WHERE solicitud_id=?', solicitud.id);
      negocioRun(
        'INSERT INTO declaraciones_contenidos (id,workspace_id,alta_id,version,texto,ficheros,at,solicitud_id,canal,numero) VALUES (?,?,?,?,?,?,?,?,?,?)',
        `dcl_fixture_${solicitud.id}`, guarda === 'declaracion_cuenta' ? wsB.id : cuenta.id, '', DECLARACION_CAMBIO.version, DECLARACION_CAMBIO.texto, 0, Date.now(), solicitud.id,
        guarda === 'declaracion_canal' ? 'correo' : 'whatsapp', guarda === 'declaracion_numero' ? '34655504321' : WA,
      );
    }
    switch (guarda) {
      case 'peticion_tipo': negocioRun("UPDATE requests SET kind='support' WHERE id=?", solicitud.id); break;
      case 'peticion_canal': negocioRun('UPDATE requests SET meta=? WHERE id=?', JSON.stringify({ canal: 'Nubi' }), solicitud.id); break;
      case 'peticion_origen': negocioRun("UPDATE requests SET source='admin' WHERE id=?", solicitud.id); break;
    }
    const antes = contar();
    const correos = correo.enviados.length;
    const respuesta = await confirmar(p.json.id);
    expect(respuesta.status, respuesta.raw).toBe(200);
    expect(respuesta.json).toMatchObject({ resultado: 'no_disponible', texto: expect.stringContaining('No he podido comprobar'), url: 'https://nubimio.test/clientes/solicitudes' });
    expect(respuesta.raw).not.toContain(solicitud.referencia);
    expect(contar()).toBe(antes);
    expect(correo.enviados.length).toBe(correos);
    expect(negocioGet<{n:number}>('SELECT COUNT(*) AS n FROM declaraciones_contenidos WHERE solicitud_id=?', solicitud.id)!.n).toBe(1);
  });
  it('un número distinto, revocado o reasignado no recupera el acuse', async () => {
    const p = await proponer(); expect(p.status, p.raw).toBe(200);
    expect((await confirmar(p.json.id)).status).toBe(200);
    const referencia = peticion(p.json.id)!.referencia;
    const otro = await confirmar(p.json.id, '34655504321');
    expect(otro.status).toBe(404); expect(otro.raw).not.toContain(referencia);
    negocioRun('UPDATE whatsapp_numbers SET workspace_id=? WHERE wa_id=?', wsB.id, WA);
    const reasignado = await confirmar(p.json.id);
    expect(reasignado.status).toBe(404); expect(reasignado.raw).not.toContain(referencia);
    negocioRun('DELETE FROM whatsapp_numbers WHERE wa_id=?', WA);
    const revocado = await confirmar(p.json.id);
    expect(revocado.status).toBe(404); expect(revocado.raw).not.toContain(referencia);
  });
  it('la misma prueba de Meta no se reutiliza y la acción mantiene su caducidad', async () => {
    const p = await proponer(); expect(p.status, p.raw).toBe(200);
    const ruta = `/api/whatsapp/bot/acciones/${p.json.id}/confirmar`;
    const prueba = mensaje(WA, { boton: `acc:${p.json.id}` });
    expect((await call('POST', ruta, bot(), prueba)).status).toBe(200);
    const referencia = peticion(p.json.id)!.referencia;
    const duplicada = await call('POST', ruta, bot(), prueba);
    expect(duplicada.status).toBe(409); expect(duplicada.raw).not.toContain(referencia);
    negocioRun('UPDATE whatsapp_acciones SET expires_at=? WHERE id=?', Date.now()-1, p.json.id);
    const caducada = await confirmar(p.json.id);
    expect(caducada.status).toBe(410); expect(caducada.raw).not.toContain(referencia);
  });
});
