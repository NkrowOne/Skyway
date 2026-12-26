/**
 * Cuenta Nubimio: con la sesión del panel se abre también el correo (Mailway).
 * Solo la sesión del navegador pide el salto; un administrador entra en la
 * administración de Mailway y el propietario de una cuenta, en su correo.
 * Skyway se da a conocer a Mailway y, al salir, cierra allí lo que abrió.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { conectarCuentaEnMailway, cuentaAsentada, olvidarCuentaConectada } from '../src/cuentanubimio';
import { hashApiToken } from '../src/auth';
import { closeDb, createUser, createWorkspaceRow, initDb, insertPasswordLink, listAudit, setSetting } from '../src/db';
import { MAILWAY_SETTING, resetMailwayCaches } from '../src/mailway';
import { resetPortalMailCache } from '../src/routes/portal';
import { SKYWAY_URL_SETTING } from '../src/sso';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const MAILWAY = 'https://mail-panel.example.com';
const TOKEN = 'mwt_0123abcd_secreto';

let app: FastifyInstance;
let admin: UserRow;
let wsCorreo: WorkspaceRow;
let wsSinCorreo: WorkspaceRow;
let owner: UserRow;
let ownerSinCorreo: UserRow;
let member: UserRow;
let adminCookie = '';
let ownerCookie = '';

/** Lo que el Mailway de mentira recibe y cómo responde. */
interface Llamada {
  metodo: string;
  ruta: string;
  cuerpo: Json;
  autorizacion: string | null;
}
const llamadas: Llamada[] = [];
const mailway = {
  caido: false,
  features: { sso: true, cuentaNubimio: true } as Record<string, boolean>,
  rolDelToken: 'admin' as 'admin' | 'client',
  acceso: null as null | { status: number; body: Json },
  cuenta: { url: '', nombre: 'Nubimio', adminSso: true },
};
const realFetch = globalThis.fetch;

function reiniciarMailway(): void {
  llamadas.length = 0;
  mailway.caido = false;
  mailway.features = { sso: true, cuentaNubimio: true };
  mailway.rolDelToken = 'admin';
  mailway.acceso = null;
  mailway.cuenta = { url: '', nombre: 'Nubimio', adminSso: true };
  resetMailwayCaches();
  resetPortalMailCache();
  olvidarCuentaConectada();
}

async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) {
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

async function entrar(email: string): Promise<string> {
  const login = await call('POST', '/api/auth/login', SAME_ORIGIN, { email, password: 'secreto123' });
  expect(login.status, JSON.stringify(login.json)).toBe(200);
  const set = login.headers['set-cookie'];
  return (Array.isArray(set) ? set[0] : String(set)).split(';')[0];
}

const conSesion = (cookie: string) => ({ cookie, ...SAME_ORIGIN });
const rutas = (metodo: string, trozo: string) => llamadas.filter((l) => l.metodo === metodo && l.ruta.includes(trozo));

beforeAll(async () => {
  delete process.env.SKYWAY_DOMAIN;
  initDb();
  admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  wsCorreo = createWorkspaceRow('Cliente con correo');
  wsSinCorreo = createWorkspaceRow('Cliente sin correo');
  owner = createUser('duena@correo.test', hashPassword('secreto123'), 'owner', wsCorreo.id);
  ownerSinCorreo = createUser('dueno@sincorreo.test', hashPassword('secreto123'), 'owner', wsSinCorreo.id);
  member = createUser('miembro@correo.test', hashPassword('secreto123'), 'member', wsCorreo.id);
  app = buildApp();
  await app.ready();
  adminCookie = await entrar(admin.email);
  ownerCookie = await entrar(owner.email);

  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const metodo = init.method ?? 'GET';
    const cabeceras = new Headers(init.headers);
    const cuerpo = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null;
    llamadas.push({ metodo, ruta: url.pathname + url.search, cuerpo, autorizacion: cabeceras.get('authorization') });
    if (mailway.caido) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/api/integrations/info') {
      return json(200, {
        version: '1.11.0',
        brandName: 'Correo',
        mailHostname: 'mail.example.com',
        webmailUrl: 'https://webmail.example.com',
        panelUrl: MAILWAY,
        user: { id: 'u_admin', email: 'admin@test.local', name: 'Admin', role: mailway.rolDelToken, clientId: null },
        features: mailway.features,
        traefik: null,
      });
    }
    if (url.pathname === '/api/integrations/cuenta-nubimio/acceso' && metodo === 'POST') {
      if (mailway.acceso) return json(mailway.acceso.status, mailway.acceso.body);
      return json(200, { url: `${MAILWAY}/acceso/${'A'.repeat(43)}`, expiresAt: Date.now() + 120_000, user: { id: 'u_admin', email: cuerpo?.email } });
    }
    if (url.pathname === '/api/integrations/cuenta-nubimio/salida' && metodo === 'POST') return json(200, { ok: true, closed: 1 });
    if (url.pathname === '/api/integrations/cuenta-nubimio') {
      if (metodo === 'PUT') mailway.cuenta = { ...mailway.cuenta, url: cuerpo.url, nombre: cuerpo.nombre ?? mailway.cuenta.nombre };
      return json(200, mailway.cuenta);
    }
    if (url.pathname === '/api/integrations/clients/by-ref') {
      return url.search.includes(encodeURIComponent(`skyway:workspace:${wsCorreo.id}`))
        ? json(200, { client: { id: 'cli_a', name: 'Cliente con correo', slug: 'a', suspended: false } })
        : json(404, { error: 'No encontrado', code: 'not_found' });
    }
    if (url.pathname === '/api/integrations/clients/cli_a/sso' && metodo === 'POST') {
      // El panel de un cliente puede vivir en su dominio de marca blanca.
      return json(200, { url: `https://correo.cliente.test/acceso/${'B'.repeat(43)}`, expiresAt: Date.now() + 120_000, user: { id: 'u', email: cuerpo?.email, created: true } });
    }
    return json(404, { error: 'No encontrado', code: 'not_found' });
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await app.close();
  closeDb();
});

// Cada prueba empieza un minuto largo después de la anterior: el salto admite
// 12 peticiones por persona y minuto, y aquí se piden muchas seguidas.
const ahoraReal = Date.now.bind(Date);
let adelanto = 0;

beforeEach(() => {
  adelanto += 61_000;
  const desfase = adelanto;
  vi.spyOn(Date, 'now').mockImplementation(() => ahoraReal() + desfase);
  setSetting(MAILWAY_SETTING.baseUrl, MAILWAY);
  setSetting(MAILWAY_SETTING.token, TOKEN);
  reiniciarMailway();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('quién puede pedir el salto', () => {
  it('sin Mailway conectado no se ofrece ni se abre', async () => {
    setSetting(MAILWAY_SETTING.baseUrl, null);
    setSetting(MAILWAY_SETTING.token, null);
    resetMailwayCaches();
    // `panel` es la dirección del panel de Nubimio (`gestion.test.ts`): aquí no hay web ni clave de gestión.
    expect((await call('GET', '/api/cuenta', conSesion(adminCookie))).json).toEqual({ correo: false, panel: null });
    const r = await call('POST', '/api/cuenta/mailway', conSesion(adminCookie), {});
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('mail_not_configured');
    expect(llamadas).toHaveLength(0);
  });

  it('solo la sesión del navegador: un token de API o una clave del Área de clientes no pueden', async () => {
    const tok = await call('POST', '/api/tokens', conSesion(adminCookie), { name: 'agente' });
    expect(tok.status, JSON.stringify(tok.json)).toBe(201);
    const conToken = await call('POST', '/api/cuenta/mailway', { authorization: `Bearer ${tok.json.token}` }, {});
    expect(conToken.status).toBe(403);
    const clave = await call('POST', '/api/portal-admin/keys', conSesion(adminCookie), { name: 'Nubimio' });
    const conClave = await call('POST', '/api/cuenta/mailway', { authorization: `Bearer ${clave.json.key}`, 'x-portal-user': admin.id }, {});
    expect(conClave.status).toBe(401);
    const sinNada = await call('POST', '/api/cuenta/mailway', SAME_ORIGIN, {});
    expect(sinNada.status).toBe(401);
    expect((await call('GET', '/api/cuenta', { authorization: `Bearer ${tok.json.token}` })).status).toBe(403);
    expect(rutas('POST', '/acceso')).toHaveLength(0);
    expect(rutas('POST', '/sso')).toHaveLength(0);
  });

  it('como mucho 12 saltos por persona y minuto', async () => {
    for (let i = 0; i < 12; i += 1) {
      expect((await call('POST', '/api/cuenta/mailway', conSesion(adminCookie), {})).status, String(i)).toBe(200);
    }
    const deMas = await call('POST', '/api/cuenta/mailway', conSesion(adminCookie), {});
    expect(deMas.status).toBe(429);
    expect(deMas.json.code).toBe('rate_limited');
    expect(rutas('POST', '/cuenta-nubimio/acceso')).toHaveLength(12);
    // El cupo es de cada persona: la propietaria sigue pudiendo.
    expect((await call('POST', '/api/cuenta/mailway', conSesion(ownerCookie), {})).status).toBe(200);
  });

  it('desde otro sitio no se pide (la guarda de origen del panel)', async () => {
    const r = await call('POST', '/api/cuenta/mailway', { cookie: adminCookie, origin: 'https://otro.example', 'sec-fetch-site': 'cross-site' }, {});
    expect(r.status).toBe(403);
    expect(rutas('POST', '/acceso')).toHaveLength(0);
  });
});

describe('administración', () => {
  it('abre la administración de Mailway con su mismo correo y el token de gestión', async () => {
    expect((await call('GET', '/api/cuenta', conSesion(adminCookie))).json).toEqual({ correo: true, panel: null });
    const r = await call('POST', '/api/cuenta/mailway', conSesion(adminCookie), {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.url).toBe(`${MAILWAY}/acceso/${'A'.repeat(43)}`);
    expect(r.json.expiresAt).toBeGreaterThan(Date.now());
    expect(r.headers['cache-control']).toBe('no-store');
    const [pedido] = rutas('POST', '/cuenta-nubimio/acceso');
    expect(pedido.cuerpo).toEqual({ email: 'admin@test.local' });
    expect(pedido.autorizacion).toBe(`Bearer ${TOKEN}`);
    // Queda anotado, sin el acceso.
    const anotado = listAudit({ limit: 20, action: 'cuenta_correo' });
    expect(anotado.length).toBeGreaterThan(0);
    expect(JSON.stringify(listAudit({ limit: 200 }))).not.toContain('A'.repeat(43));
  });

  it('explica por qué no se puede: correo distinto, acceso apagado en Mailway, demasiados, caído', async () => {
    const casos: [{ status: number; body: Json }, number, string][] = [
      [{ status: 404, body: { error: 'No hay ningún administrador', code: 'admin_not_found' } }, 409, 'mail_admin_missing'],
      [{ status: 409, body: { error: 'Desactivado', code: 'admin_sso_disabled' } }, 409, 'mail_admin_sso_disabled'],
      [{ status: 429, body: { error: 'Demasiados', code: 'rate_limited' } }, 429, 'rate_limited'],
      [{ status: 403, body: { error: 'Reservado al token', code: 'token_required' } }, 502, 'mail_token_invalid'],
      [{ status: 409, body: { error: 'Falta la URL', code: 'panel_url_missing' } }, 409, 'mail_url_missing'],
      [{ status: 500, body: { error: 'Fallo interno' } }, 502, 'mail_unavailable'],
    ];
    for (const [respuesta, status, code] of casos) {
      mailway.acceso = respuesta;
      const r = await call('POST', '/api/cuenta/mailway', conSesion(adminCookie), {});
      expect(r.status, code).toBe(status);
      expect(r.json.code).toBe(code);
      expect(r.json.url).toBeUndefined();
    }
    mailway.acceso = { status: 404, body: { error: 'x', code: 'admin_not_found' } };
    const distinto = await call('POST', '/api/cuenta/mailway', conSesion(adminCookie), {});
    expect(distinto.json.error).toContain('admin@test.local');
    mailway.acceso = null;
    mailway.caido = true;
    resetMailwayCaches();
    const caido = await call('POST', '/api/cuenta/mailway', conSesion(adminCookie), {});
    expect(caido.status).toBe(502);
    expect(caido.json.code).toBe('mail_unavailable');
  });

  it('no entrega al navegador una dirección que no sea la del panel de Mailway', async () => {
    for (const url of [`https://otro-sitio.example/acceso/${'A'.repeat(43)}`, 'javascript:alert(1)', 'http://mailway-panel:4100/acceso/x', '']) {
      mailway.acceso = { status: 200, body: { url, expiresAt: Date.now() + 120_000, user: { id: 'u', email: 'admin@test.local' } } };
      const r = await call('POST', '/api/cuenta/mailway', conSesion(adminCookie), {});
      expect(r.status, url).toBe(502);
      expect(['mail_url_mismatch', 'mail_unavailable']).toContain(r.json.code);
      expect(JSON.stringify(r.json)).not.toContain('acceso/');
    }
  });

  it('con un Mailway anterior (sin la cuenta) no se pide nada', async () => {
    mailway.features = { sso: true };
    const r = await call('POST', '/api/cuenta/mailway', conSesion(adminCookie), {});
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('mail_unsupported');
    expect(rutas('POST', '/cuenta-nubimio/acceso')).toHaveLength(0);
  });
});

describe('propietario de una cuenta', () => {
  it('abre el correo de su cuenta, nunca la administración', async () => {
    expect((await call('GET', '/api/cuenta', conSesion(ownerCookie))).json).toEqual({ correo: true, panel: null });
    const r = await call('POST', '/api/cuenta/mailway', conSesion(ownerCookie), {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.url).toBe(`https://correo.cliente.test/acceso/${'B'.repeat(43)}`);
    const [pedido] = rutas('POST', '/clients/cli_a/sso');
    expect(pedido.cuerpo).toEqual({ email: 'duena@correo.test', name: 'Cliente con correo' });
    expect(rutas('POST', '/cuenta-nubimio/acceso')).toHaveLength(0);
  });

  it('respeta el acceso directo del Área de clientes', async () => {
    await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { ssoEnabled: false });
    try {
      expect((await call('GET', '/api/cuenta', conSesion(ownerCookie))).json).toEqual({ correo: false, panel: null });
      const r = await call('POST', '/api/cuenta/mailway', conSesion(ownerCookie), {});
      expect(r.status).toBe(409);
      expect(r.json.code).toBe('sso_unavailable');
      expect(rutas('POST', '/sso')).toHaveLength(0);
      // A la administración no le afecta.
      expect((await call('POST', '/api/cuenta/mailway', conSesion(adminCookie), {})).status).toBe(200);
    } finally {
      await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { ssoEnabled: true });
    }
  });

  it('sin correo contratado, o siendo miembro, no hay salto', async () => {
    const sinCorreo = await entrar(ownerSinCorreo.email);
    expect((await call('GET', '/api/cuenta', conSesion(sinCorreo))).json).toEqual({ correo: false, panel: null });
    const a = await call('POST', '/api/cuenta/mailway', conSesion(sinCorreo), {});
    expect(a.status).toBe(409);
    expect(a.json.code).toBe('mail_not_contracted');

    const miembro = await entrar(member.email);
    expect((await call('GET', '/api/cuenta', conSesion(miembro))).json).toEqual({ correo: false, panel: null });
    const b = await call('POST', '/api/cuenta/mailway', conSesion(miembro), {});
    expect(b.status).toBe(403);
    expect(b.json.code).toBe('mail_owner_only');
    expect(rutas('POST', '/sso')).toHaveLength(0);
    expect(rutas('POST', '/acceso')).toHaveLength(0);
  });
});

describe('Skyway se da a conocer a Mailway', () => {
  it('sin URL pública del panel no hay nada que guardar', async () => {
    await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { skywayUrl: '' });
    await cuentaAsentada();
    expect(await conectarCuentaEnMailway()).toBe('no-aplica');
    expect(llamadas).toHaveLength(0);
  });

  it('no se presenta si la cuenta la lleva otro Skyway: el del servidor de correo no le quita el puesto', async () => {
    olvidarCuentaConectada();
    setSetting(SKYWAY_URL_SETTING, 'https://servidor-de-correo.test');
    setSetting('mailway.cuenta', 'no');
    const antes = llamadas.length;
    expect(await conectarCuentaEnMailway()).toBe('no-aplica');
    expect(llamadas.length).toBe(antes);
    setSetting('mailway.cuenta', null);
  });

  it('guarda su origen y su nombre una vez, y no vuelve a escribir si no cambia', async () => {
    // Sin dirección del panel todavía no hay nada que presentar.
    olvidarCuentaConectada();
    setSetting(SKYWAY_URL_SETTING, null);
    expect(await conectarCuentaEnMailway()).toBe('no-aplica');
    setSetting(SKYWAY_URL_SETTING, 'https://panel.skyway.test');
    expect(await conectarCuentaEnMailway()).toBe('conectada');
    expect(mailway.cuenta).toMatchObject({ url: 'https://panel.skyway.test', nombre: 'Nubimio' });
    const [guardado] = rutas('PUT', '/api/integrations/cuenta-nubimio');
    expect(guardado.cuerpo).toEqual({ url: 'https://panel.skyway.test', nombre: 'Nubimio' });
    expect(guardado.autorizacion).toBe(`Bearer ${TOKEN}`);

    // Mismo panel, mismo nombre: ni una petición.
    const antes = llamadas.length;
    expect(await conectarCuentaEnMailway()).toBe('sin-cambios');
    expect(llamadas.length).toBe(antes);

    // Tras reiniciar se pregunta, pero no se reescribe lo que ya está bien.
    olvidarCuentaConectada();
    expect(await conectarCuentaEnMailway()).toBe('sin-cambios');
    expect(rutas('PUT', '/api/integrations/cuenta-nubimio')).toHaveLength(1);
  });

  it('al guardar la dirección del panel o la marca, se presenta ya a Mailway, sin esperar al planificador', async () => {
    await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { skywayUrl: '' });
    await cuentaAsentada();
    reiniciarMailway();

    const s = await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { skywayUrl: 'https://panel.skyway.test/', brandName: 'Nubimio' });
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    await cuentaAsentada();
    expect(mailway.cuenta).toMatchObject({ url: 'https://panel.skyway.test', nombre: 'Nubimio' });
    expect(rutas('PUT', '/api/integrations/cuenta-nubimio')).toHaveLength(1);
    // Ya está dicho: el paso del planificador no repite nada.
    expect(await conectarCuentaEnMailway()).toBe('sin-cambios');

    // Cambia el nombre de la marca: se actualiza, recortado y sin marcas de HTML.
    await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { brandName: 'Nubimio <b>Hosting</b> con un nombre larguísimo que no cabe' });
    await cuentaAsentada();
    expect(rutas('PUT', '/api/integrations/cuenta-nubimio')).toHaveLength(2);
    expect(mailway.cuenta.nombre.length).toBeLessThanOrEqual(40);
    expect(mailway.cuenta.nombre).not.toMatch(/[<>]/);

    // Un ajuste que no se presenta a Mailway no le escribe ni le pregunta.
    const antes = llamadas.length;
    await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { loginEnabled: true });
    await cuentaAsentada();
    expect(llamadas.length).toBe(antes);

    await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { brandName: 'Nubimio' });
    await cuentaAsentada();
    expect(mailway.cuenta.nombre).toBe('Nubimio');
  });

  it('dos avisos seguidos no se pisan: el segundo espera y se repite con los ajustes nuevos', async () => {
    await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { brandName: 'Primera' });
    await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { brandName: 'Segunda' });
    await cuentaAsentada();
    expect(mailway.cuenta.nombre).toBe('Segunda');
    await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { brandName: 'Nubimio' });
    await cuentaAsentada();
    expect(mailway.cuenta.nombre).toBe('Nubimio');
  });

  it('con un Mailway anterior, o un token que no es de administración, no escribe', async () => {
    mailway.features = { sso: true };
    expect(await conectarCuentaEnMailway()).toBe('no-aplica');
    reiniciarMailway();
    mailway.rolDelToken = 'client';
    expect(await conectarCuentaEnMailway()).toBe('no-aplica');
    expect(rutas('PUT', '/api/integrations/cuenta-nubimio')).toHaveLength(0);
  });
});

describe('salida encadenada', () => {
  it('el canje de un enlace actualiza también el acceso integrado', async () => {
    const u = createUser('enlace@correo.test', hashPassword('secreto123'), 'owner', wsCorreo.id);
    const token = 'd'.repeat(64);
    const t = Date.now();
    insertPasswordLink({ user_id: u.id, token_hash: hashApiToken(token), purpose: 'reset', created_by: null, created_at: t, expires_at: t + 60_000 });
    expect((await call('POST', '/api/auth/password-link/x', SAME_ORIGIN, { password: 'otra-clave-456' })).status).toBe(404);
    expect(rutas('POST', '/cuenta-nubimio/salida')).toHaveLength(0);
    const r = await call('POST', `/api/auth/password-link/${token}`, SAME_ORIGIN, { password: 'otra-clave-456' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(rutas('POST', '/cuenta-nubimio/salida').map((l) => l.cuerpo.email)).toEqual([u.email]);
    expect((await call('POST', `/api/auth/password-link/${token}`, SAME_ORIGIN, { password: 'otra-clave-789' })).status).toBe(404);
    expect(rutas('POST', '/cuenta-nubimio/salida')).toHaveLength(1);
  });
  it('al cerrar sesión en Skyway se cierran en Mailway las sesiones de la cuenta', async () => {
    const cookie = await entrar(owner.email);
    const r = await call('POST', '/api/auth/logout', conSesion(cookie), {});
    expect(r.status).toBe(200);
    const [salida] = rutas('POST', '/cuenta-nubimio/salida');
    expect(salida.cuerpo).toEqual({ email: 'duena@correo.test' });
    expect(salida.autorizacion).toBe(`Bearer ${TOKEN}`);
  });

  it('con Mailway caído se sale igual, y sin sesión no se llama a nadie', async () => {
    mailway.caido = true;
    const cookie = await entrar(owner.email);
    const r = await call('POST', '/api/auth/logout', conSesion(cookie), {});
    expect(r.status).toBe(200);
    expect(String(r.headers['set-cookie'])).toContain('skyway_token=;');

    reiniciarMailway();
    const anonimo = await call('POST', '/api/auth/logout', SAME_ORIGIN, {});
    expect(anonimo.status).toBe(200);
    expect(rutas('POST', '/cuenta-nubimio/salida')).toHaveLength(0);
  });

  it('cambiar la contraseña también cierra las sesiones del correo abiertas con la cuenta', async () => {
    const u = createUser('cambia@correo.test', hashPassword('secreto123'), 'owner', wsSinCorreo.id);
    const cookie = await entrar(u.email);
    const r = await call('POST', '/api/auth/password', conSesion(cookie), { current: 'secreto123', next: 'otra-clave-456' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rutas('POST', '/cuenta-nubimio/salida').map((l) => l.cuerpo.email)).toContain('cambia@correo.test');
  });

  it('cambiar el rol o la contraseña de un propietario desde su cuenta, o quitarlo, cierra sus sesiones del correo', async () => {
    const ws = createWorkspaceRow('Cuenta con dos propietarios');
    const clave = createUser('clave@correo.test', hashPassword('secreto123'), 'owner', ws.id);
    const rol = createUser('rol@correo.test', hashPassword('secreto123'), 'owner', ws.id);
    const baja = createUser('baja@correo.test', hashPassword('secreto123'), 'owner', ws.id);
    const cerradas = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const correos = rutas('POST', '/cuenta-nubimio/salida').map((l) => l.cuerpo.email);
      reiniciarMailway();
      return correos;
    };
    const ruta = (id: string) => `/api/workspaces/${ws.id}/members/${id}`;

    // Un cambio que no toca ni rol ni contraseña no cierra nada.
    expect((await call('PATCH', ruta(clave.id), conSesion(adminCookie), { projectIds: [] })).status).toBe(200);
    expect(await cerradas()).toEqual([]);
    expect((await call('PATCH', ruta(clave.id), conSesion(adminCookie), { password: 'otra-clave-456' })).status).toBe(200);
    expect(await cerradas()).toEqual(['clave@correo.test']);
    expect((await call('PATCH', ruta(rol.id), conSesion(adminCookie), { role: 'member' })).status).toBe(200);
    expect(await cerradas()).toEqual(['rol@correo.test']);
    expect((await call('DELETE', ruta(baja.id), conSesion(adminCookie))).status).toBe(200);
    expect(await cerradas()).toEqual(['baja@correo.test']);
    expect((await call('DELETE', `/api/workspaces/${ws.id}`, conSesion(adminCookie))).status).toBe(200);
    expect((await cerradas()).sort()).toEqual(['clave@correo.test', 'rol@correo.test']);
  });
});
