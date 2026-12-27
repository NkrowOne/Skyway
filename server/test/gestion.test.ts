/**
 * Panel de Nubimio: clave de gestión `skg_` (lista cerrada, administrador y
 * `session_epoch` en cada petición), acceso de un solo uso y rutas propias.
 * Lo que una clave robada de la web pública NO puede hacer se comprueba con
 * rutas reales: Docker, credenciales y a dónde va el dinero.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../src/config';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, requireSession } from '../src/auth';
import {
  closeDb,
  createInvoice,
  createProject,
  createService,
  createUser,
  createWorkspaceRow,
  getActiveGestionKeyByHash,
  getGestionSessionByHash,
  getUser,
  getWorkspace,
  initDb,
  insertApiToken,
  insertGestionSession,
  insertGestionTicket,
  listApiTokens,
  listAudit,
  listGestionKeys,
  listUsers,
  listWorkspaces,
  negocioAll,
  setEnv,
  setSetting,
  updateUserPassword,
  updateUserRole,
  updateWorkspace,
} from '../src/db';
import {
  GESTION_SESSION_TTL_MS,
  RUTAS_GESTION,
  RUTAS_GESTION_SIN_PERSONA,
  crearSesionGestion,
  crearTicketGestion,
  hashGestion,
  reiniciarLimiteGestion,
} from '../src/gestionauth';
import { MAILWAY_SETTING, resetMailwayCaches, workspaceExternalRef } from '../src/mailway';
import { getBillingProfile, setBillingProfile } from '../src/company';
import type { ServiceRow, UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
type Metodo = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const DAY = 86_400_000;
const WEB = 'https://nubimio.test';
const ESTADO = 'estado-del-panel-0123456789';
const MAILWAY = 'https://mail-panel.example.com';
const MAILWAY_TOKEN = 'mwt_0123abcd_secreto-de-mailway';

/** Secretos que ninguna respuesta de la clave de gestión puede traer. */
const STRIPE = 'sk_live_secretisimo_0123456789';
const SMTP_PASS = 'contraseña-smtp-secretisima';
const VARIABLE = 'valor-de-variable-secretisimo';
const WEBHOOK = 'webhook-secretisimo-xyz';

let app: FastifyInstance;
const registradas = new Set<string>();
let admin: UserRow;
let admin2: UserRow;
let owner: UserRow;
let ws: WorkspaceRow;
let servicio: ServiceRow;
let adminCookie = '';
let ownerCookie = '';
let skyToken = '';
let clave = '';
const realFetch = globalThis.fetch;
const mailway = { caido: false, clientes: [] as Json[] };

async function call(method: Metodo, url: string, headers: Record<string, string>, body?: unknown) {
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
  return { status: r.statusCode, json, headers: r.headers, raw: r.body };
}

async function entrar(email: string): Promise<string> {
  const login = await call('POST', '/api/auth/login', SAME_ORIGIN, { email, password: 'secreto123' });
  expect(login.status, JSON.stringify(login.json)).toBe(200);
  const set = login.headers['set-cookie'];
  return (Array.isArray(set) ? set[0] : String(set)).split(';')[0];
}

const conSesion = (cookie: string) => ({ cookie, ...SAME_ORIGIN });
const soloClave = (k = clave) => ({ authorization: `Bearer ${k}` });
/** Una sesión que no existe, con la forma correcta. */
const SESION_INVENTADA = `sgs_${'0'.repeat(64)}`;
const sesiones = new Map<string, string>();
/**
 * Como llama el panel de Nubimio: la clave y la sesión que abrió la persona al
 * entrar. Cada persona entra una vez por clave y por `session_epoch`, como si
 * hubiera canjeado su acceso (pedirla de nuevo tras cambiar la contraseña es
 * «otro acceso»).
 */
const gestion = (u: UserRow = admin, k = clave) => {
  const actual = getUser(u.id) ?? u;
  const ficha = `${k}|${actual.id}|${actual.session_epoch}`;
  let sesion = sesiones.get(ficha);
  if (!sesion) {
    const fila = getActiveGestionKeyByHash(hashGestion(k));
    sesion = fila ? crearSesionGestion(fila, actual).session : SESION_INVENTADA;
    sesiones.set(ficha, sesion);
  }
  return { authorization: `Bearer ${k}`, 'x-gestion-user': actual.id, 'x-gestion-session': sesion };
};

async function crearClave(nombre: string): Promise<{ id: string; secret: string }> {
  const r = await call('POST', '/api/gestion-admin/keys', conSesion(adminCookie), { name: nombre });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return { id: r.json.key.id, secret: r.json.secret };
}

beforeAll(async () => {
  delete process.env.SKYWAY_DOMAIN;
  initDb();
  admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  admin2 = createUser('otra@test.local', hashPassword('secreto123'), 'admin');
  ws = createWorkspaceRow('Cliente Gestión');
  owner = createUser('duena@gestion.test', hashPassword('secreto123'), 'owner', ws.id);
  const proyecto = createProject('Tienda', 'tienda', null, ws.id);
  servicio = createService(proyecto.id, 'Web de la tienda', 'web', 'git', {
    repoUrl: 'https://github.com/cliente/tienda-privada',
    branch: 'main',
    port: 3000,
    domains: ['tienda.example.com'],
    webhookSecret: WEBHOOK,
  } as never);
  setEnv(servicio.id, { CLAVE_SECRETA: VARIABLE, DATABASE_URL: `postgres://u:${VARIABLE}@db/tienda` });
  const suelto = createProject('De la casa', 'de-la-casa');
  createService(suelto.id, 'Bot interno', 'bot', 'image', { image: 'nginx:1.27.0', port: 80, domains: [] } as never);

  app = buildApp();
  // Todas las rutas se registran al arrancar los plugins: se anotan para
  // comprobar después que la lista cerrada no nombra ninguna que no exista.
  app.addHook('onRoute', (r) => {
    for (const m of Array.isArray(r.method) ? r.method : [r.method]) registradas.add(`${m} ${r.url}`);
  });
  await app.ready();
  adminCookie = await entrar(admin.email);
  ownerCookie = await entrar(owner.email);
  skyToken = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(skyToken), prefix: skyToken.slice(0, 12), expires_at: null });

  // Mailway de mentira: solo lo que piden las rutas de gestión; el resto, 404.
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (mailway.caido) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/api/clients') return json(200, { clients: mailway.clientes });
    if (url.pathname === '/api/plans') {
      return json(200, { plans: [{ id: 'pln_1', name: 'Básico', maxDomains: 1, maxMailboxes: 5, maxAliases: 10, mailboxQuotaMb: 2048, notes: 'NOTA-INTERNA-DEL-PLAN' }] });
    }
    return json(404, { error: 'No encontrado', code: 'not_found' });
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await app.close();
  closeDb();
});

describe('claves de gestión', () => {
  it('un token sky_ de administrador no puede crearla: exige la sesión del navegador', async () => {
    const r = await call('POST', '/api/gestion-admin/keys', { authorization: `Bearer ${skyToken}` }, { name: 'Robada' });
    expect(r.status).toBe(403);
    expect(listGestionKeys()).toEqual([]);
    // Tampoco quien no es administrador, ni sin sesión.
    expect((await call('POST', '/api/gestion-admin/keys', conSesion(ownerCookie), { name: 'X' })).status).toBe(403);
    expect((await call('GET', '/api/gestion-admin/keys', {})).status).toBe(401);
    expect(listGestionKeys()).toEqual([]);
  });

  it('se crea con la sesión, el secreto sale una vez y solo se guarda su hash', async () => {
    const r = await call('POST', '/api/gestion-admin/keys', conSesion(adminCookie), { name: 'Panel de Nubimio' });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.secret).toMatch(/^skg_[0-9a-f]{48}$/);
    expect(r.json.key).toMatchObject({ name: 'Panel de Nubimio', status: 'active', lastUsedAt: null });
    expect(r.json.key.prefix).toBe(r.json.secret.slice(0, 12));
    clave = r.json.secret;

    const filas = negocioAll<Record<string, unknown>>('SELECT * FROM gestion_keys');
    expect(filas).toHaveLength(1);
    expect(filas[0].key_hash).toBe(hashGestion(clave));
    expect(JSON.stringify(filas)).not.toContain(clave);

    const lista = await call('GET', '/api/gestion-admin/keys', conSesion(adminCookie));
    expect(lista.status).toBe(200);
    expect(lista.json.keys).toHaveLength(1);
    expect(lista.raw).not.toContain(clave);
    expect(lista.raw).not.toContain(hashGestion(clave));

    const audit = listAudit({ action: 'gestion_key_created' });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(clave);
  });

  it('valida el nombre', async () => {
    const r = await call('POST', '/api/gestion-admin/keys', conSesion(adminCookie), { name: '  ' });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('validation');
  });

  it('revocarla corta el acceso al instante', async () => {
    const otra = await crearClave('Para revocar');
    expect((await call('GET', '/api/gestion/ping', gestion(admin, otra.secret))).status).toBe(200);
    // Ni un token ni la propia clave de gestión la revocan.
    expect((await call('DELETE', `/api/gestion-admin/keys/${otra.id}`, { authorization: `Bearer ${skyToken}` })).status).toBe(403);
    expect((await call('DELETE', `/api/gestion-admin/keys/${otra.id}`, gestion())).status).toBe(403);
    const r = await call('DELETE', `/api/gestion-admin/keys/${otra.id}`, conSesion(adminCookie));
    expect(r.status).toBe(200);
    const despues = await call('GET', '/api/gestion/ping', gestion(admin, otra.secret));
    expect(despues.status).toBe(401);
    expect(despues.json.code).toBe('gestion_key_invalid');
    const lista = await call('GET', '/api/gestion-admin/keys', conSesion(adminCookie));
    expect(lista.json.keys.find((k: Json) => k.id === otra.id).status).toBe('revoked');
    expect((await call('DELETE', '/api/gestion-admin/keys/gk_noexiste', conSesion(adminCookie))).status).toBe(404);
  });

  it('una clave que no existe o mal formada responde 401 en cualquier ruta', async () => {
    for (const k of [`skg_${'0'.repeat(48)}`, 'skg_corta', `skg_${'Z'.repeat(48)}`]) {
      for (const url of ['/api/gestion/ping', '/api/workspaces', '/api/projects']) {
        const r = await call('GET', url, gestion(admin, k));
        expect(r.status, `${k} ${url}`).toBe(401);
        expect(r.json.code).toBe('gestion_key_invalid');
      }
    }
  });
});

describe('la persona se comprueba en cada petición', () => {
  it('la clave sola, con el id y el epoch de un administrador o con una sesión que no vale: 401 gestion_session_expired', async () => {
    const epoch = String(getUser(admin.id)!.session_epoch);
    const buena = gestion()['x-gestion-session'];
    const casos: Record<string, string>[] = [
      soloClave(),
      // Lo que bastaba antes de las sesiones: nada de esto es un secreto.
      { ...soloClave(), 'x-gestion-user': admin.id, 'x-gestion-epoch': epoch },
      { ...soloClave(), 'x-gestion-user': admin.id },
      { ...soloClave(), 'x-gestion-session': SESION_INVENTADA },
      { ...soloClave(), 'x-gestion-session': 'sgs_corta' },
      { ...soloClave(), 'x-gestion-session': buena.toUpperCase() },
      { ...soloClave(), 'x-gestion-session': `${buena} ${buena}` },
      // La sesión es de una persona: no vale para decir que se es otra.
      { ...soloClave(), 'x-gestion-session': buena, 'x-gestion-user': admin2.id },
    ];
    for (const headers of casos) {
      const r = await call('GET', '/api/workspaces', headers);
      expect(r.status, JSON.stringify(headers)).toBe(401);
      expect(r.json.code).toBe('gestion_session_expired');
    }
    // Con la sesión basta: la persona sale de ella.
    expect((await call('GET', '/api/workspaces', { ...soloClave(), 'x-gestion-session': buena })).status).toBe(200);
  });

  it('una sesión es de su clave, caduca y no la abre quien no es administrador', async () => {
    const otra = await crearClave('Otra web');
    const filaOtra = getActiveGestionKeyByHash(hashGestion(otra.secret))!;
    const filaPanel = getActiveGestionKeyByHash(hashGestion(clave))!;
    // Abierta con otra clave: no sirve con la del panel, y al revés.
    const ajena = crearSesionGestion(filaOtra, getUser(admin.id)!).session;
    expect((await call('GET', '/api/workspaces', { ...soloClave(), 'x-gestion-session': ajena })).status).toBe(401);
    expect((await call('GET', '/api/workspaces', { ...soloClave(otra.secret), 'x-gestion-session': ajena })).status).toBe(200);
    // Revocar la clave se lleva sus sesiones.
    expect((await call('DELETE', `/api/gestion-admin/keys/${otra.id}`, conSesion(adminCookie))).status).toBe(200);
    expect(getGestionSessionByHash(hashGestion(ajena))).toBeUndefined();

    // Caducada.
    const vieja = `sgs_${'a'.repeat(64)}`;
    insertGestionSession({ token_hash: hashGestion(vieja), key_id: filaPanel.id, user_id: admin.id, epoch: getUser(admin.id)!.session_epoch, expires_at: Date.now() - 1 });
    const caducada = await call('GET', '/api/workspaces', { ...soloClave(), 'x-gestion-session': vieja });
    expect(caducada.status).toBe(401);
    expect(caducada.json.code).toBe('gestion_session_expired');

    // De un propietario (no debería existir: el canje solo la abre a administradores).
    const dePropietario = crearSesionGestion(filaPanel, owner).session;
    expect((await call('GET', '/api/workspaces', { ...soloClave(), 'x-gestion-session': dePropietario })).status).toBe(401);

    // Solo se guarda el hash, y dura 12 horas.
    const nueva = crearSesionGestion(filaPanel, getUser(admin.id)!);
    expect(nueva.session).toMatch(/^sgs_[0-9a-f]{64}$/);
    expect(JSON.stringify(negocioAll('SELECT * FROM gestion_sessions'))).not.toContain(nueva.session.slice(4));
    expect(nueva.expiresAt - Date.now()).toBeLessThanOrEqual(GESTION_SESSION_TTL_MS);
    expect(nueva.expiresAt - Date.now()).toBeGreaterThan(GESTION_SESSION_TTL_MS - 5000);
  });

  it('salir cierra la sesión en Skyway, no solo en la web', async () => {
    const fila = getActiveGestionKeyByHash(hashGestion(clave))!;
    const s = crearSesionGestion(fila, getUser(admin.id)!).session;
    const headers = { ...soloClave(), 'x-gestion-session': s };
    expect((await call('GET', '/api/gestion/ping', headers)).status).toBe(200);
    const salir = await call('POST', '/api/gestion/salir', headers);
    expect(salir.status).toBe(200);
    expect(salir.json).toEqual({ ok: true });
    const despues = await call('GET', '/api/gestion/ping', headers);
    expect(despues.status).toBe(401);
    expect(despues.json.code).toBe('gestion_session_expired');
    // Sin sesión no hay nada que cerrar.
    expect((await call('POST', '/api/gestion/salir', soloClave())).status).toBe(401);
    // Las demás sesiones de la persona siguen abiertas.
    expect((await call('GET', '/api/gestion/ping', gestion())).status).toBe(200);
  });

  it('cambiar la contraseña sube el epoch y corta la sesión del panel; quitar el rol, también', async () => {
    const antes = gestion(admin2);
    expect((await call('GET', '/api/workspaces', antes)).status).toBe(200);
    updateUserPassword(admin2.id, hashPassword('otra-secreta-123'));
    const cortada = await call('GET', '/api/workspaces', antes);
    expect(cortada.status).toBe(401);
    expect(cortada.json.code).toBe('gestion_session_expired');
    // Con el epoch nuevo (otro acceso) vuelve a pasar.
    expect((await call('GET', '/api/workspaces', gestion(admin2))).status).toBe(200);
    updateUserRole(admin2.id, 'member');
    expect((await call('GET', '/api/workspaces', gestion(admin2))).status).toBe(401);
    updateUserRole(admin2.id, 'admin');
  });

  it('la cookie de un administrador no completa una clave sin persona', async () => {
    const r = await call('GET', '/api/workspaces', { ...soloClave(), cookie: adminCookie });
    expect(r.status).toBe(401);
    expect(r.json.code).toBe('gestion_session_expired');
  });
});

describe('lista cerrada', () => {
  it('una ruta de la lista funciona y la auditoría dice quién y por dónde', async () => {
    const lista = await call('GET', '/api/workspaces', gestion());
    expect(lista.status).toBe(200);
    expect(lista.json.workspaces.some((w: Json) => w.id === ws.id)).toBe(true);

    const r = await call('PUT', '/api/billing/profile', gestion(), { companyName: 'Nubimio SL', taxId: 'B12345674', currency: 'EUR', paymentTermsDays: 30 });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const audit = listAudit({ action: 'billing_profile_updated' });
    expect(audit[0].actor).toBe('admin@test.local · gestión:Panel de Nubimio');

    const alta = await call('POST', '/api/workspaces', gestion(), { name: 'Alta desde el panel' });
    expect(alta.status, JSON.stringify(alta.json)).toBe(201);
    expect((await call('GET', `/api/workspaces/${alta.json.workspace.id}/timeline`, gestion())).status).toBe(200);
    expect((await call('GET', '/api/quotes', gestion())).status).toBe(200);
    expect((await call('GET', '/api/ai/gateway/config', gestion())).status).toBe(200);
  });

  it('lo que controla el servidor, crea credenciales o es de otra credencial: 403 sin ejecutarse', async () => {
    const usuarios = listUsers().length;
    const tokens = listApiTokens(admin.id).length;
    const prohibidas: [Metodo, string, unknown?][] = [
      // Docker y lo que vive en él.
      ['GET', `/api/services/${servicio.id}/env`],
      ['PUT', `/api/services/${servicio.id}/env`, { vars: { X: '1' } }],
      ['GET', '/api/projects'],
      ['POST', '/api/projects', { name: 'Intruso' }],
      ['GET', `/api/services/${servicio.id}`],
      ['POST', `/api/services/${servicio.id}/deploy`, {}],
      ['GET', '/api/system'],
      ['POST', '/api/system/prune', {}],
      // Credenciales.
      ['POST', '/api/users', { email: 'intruso@test.local', password: 'secreto12345', role: 'admin' }],
      ['PATCH', `/api/users/${owner.id}`, { role: 'admin' }],
      ['DELETE', `/api/users/${owner.id}`],
      ['POST', '/api/tokens', { name: 'intruso' }],
      ['POST', `/api/workspaces/${ws.id}/keys`, { name: 'intrusa' }],
      ['POST', `/api/workspaces/${ws.id}/members`, { email: 'x@test.local', password: 'secreto12345' }],
      ['POST', '/api/portal-admin/keys', { name: 'intrusa' }],
      ['POST', '/api/gestion-admin/keys', { name: 'intrusa' }],
      ['GET', '/api/gestion-admin/keys'],
      ['POST', '/api/security/rotate-sessions', {}],
      // Conexiones y proveedores.
      ['PUT', '/api/ai/gateway/config', { geminiApiKey: 'intrusa' }],
      ['PUT', '/api/mailway/config', { baseUrl: 'https://malo.test', token: 'x' }],
      ['GET', '/api/mailway/config'],
      ['POST', '/api/mail/mailway/connect', {}],
      ['POST', '/api/billing/smtp/test', { host: 'malo.test' }],
      ['PUT', '/api/ai/interna', { clave: 'intrusa' }],
      ['POST', '/api/conexiones/comprobar', {}],
      // Lo irreversible y lo de otras credenciales.
      ['DELETE', `/api/workspaces/${ws.id}`],
      ['GET', '/api/portal/ping'],
      ['POST', '/api/cuenta/mailway', {}],
      ['POST', '/api/cuenta/panel', { state: ESTADO }],
      ['GET', '/api/cuenta'],
      ['GET', '/api/auth/me'],
      ['GET', '/api/audit'],
      // Un GET de la lista no abre su HEAD, y una ruta que no existe tampoco pasa.
      ['HEAD', '/api/workspaces'],
      ['GET', '/api/no-existe'],
      ['POST', '/gw/anthropic/v1/messages', {}],
      ['GET', '/gw/anthropic/v1/models'],
    ];
    for (const [method, url, body] of prohibidas) {
      const r = await call(method, url, gestion(), body);
      expect(r.status, `${method} ${url}`).toBe(403);
      if (method !== 'HEAD') expect(r.json.code, `${method} ${url}`).toBe('gestion_route_forbidden');
    }
    expect(listUsers()).toHaveLength(usuarios);
    expect(listApiTokens(admin.id)).toHaveLength(tokens);
    expect(getWorkspace(ws.id)).toBeDefined();
    expect(getUser(owner.id)?.role).toBe('owner');
  });

  it('cuenta el patrón de la ruta, no lo que diga la URL', async () => {
    for (const url of ['/api/tokens?ruta=/api/workspaces', '/api/workspaces/../tokens', '/api/workspaces/%2e%2e/tokens', '/api/workspaces//../projects']) {
      const r = await call('GET', url, gestion());
      expect([403, 404], url).toContain(r.status);
      expect(r.raw, url).not.toContain('"tokens"');
    }
  });

  it('la revisión completa de un alta se marca desde el panel', async () => {
    expect(RUTAS_GESTION.has('POST /api/altas-web/:id/revisada')).toBe(true);
    expect(RUTAS_GESTION.has('POST /api/altas-web/:id/maqueta')).toBe(true);
    // Pasa la lista y llega al manejador: lo que falta es el alta, no el permiso.
    const r = await call('POST', '/api/altas-web/no-existe/revisada', gestion(), {});
    expect(r.json.code).toBe('not_found');
  });

  it('todas las entradas de la lista son rutas registradas', () => {
    expect(RUTAS_GESTION.size).toBeGreaterThan(100);
    for (const ruta of RUTAS_GESTION) expect(registradas.has(ruta), ruta).toBe(true);
    for (const ruta of RUTAS_GESTION_SIN_PERSONA) expect(RUTAS_GESTION.has(ruta), ruta).toBe(true);
    expect([...RUTAS_GESTION_SIN_PERSONA]).toEqual(['POST /api/gestion/acceso']);
  });

  it('la lista no nombra ninguna zona prohibida', () => {
    const zonas = [
      '/api/projects', '/api/services', '/api/deployments', '/api/stacks', '/api/domains', '/api/github', '/api/webhooks', '/api/files',
      '/api/db', '/api/monitor', '/api/metrics', '/api/system', '/api/servers', '/api/security', '/api/tokens', '/api/passkeys', '/api/auth',
      '/api/cuenta', '/api/portal/', '/api/portal-admin/keys', '/api/gestion-admin', '/api/mailway/config', '/api/mail/mailway', '/api/audit',
      '/api/import', '/api/migrate', '/api/ops', '/api/cloudflare', '/api/connectors', '/gw/', '/dav',
      // WhatsApp: los ajustes (secretos de Meta), el PIN, la clave del bot y su API.
      '/api/whatsapp/ajustes', '/api/whatsapp/pin', '/api/whatsapp/clave', '/api/whatsapp/bot',
    ];
    for (const ruta of RUTAS_GESTION) {
      const [metodo, patron] = ruta.split(' ');
      for (const zona of zonas) expect(patron.startsWith(zona), ruta).toBe(false);
      expect(patron.includes('/members'), ruta).toBe(false);
      if (patron.startsWith('/api/users') && metodo !== 'GET') expect(ruta).toBe('POST /api/users/:id/password-link');
      // Crear claves de IA es crear una credencial.
      expect(ruta).not.toBe('POST /api/workspaces/:id/keys');
    }
    // Los datos de un número de visitante, solo con la sesión de un administrador.
    expect([...RUTAS_GESTION].filter((r) => r.includes('/visitors/'))).toEqual([]);
    expect(RUTAS_GESTION.has('DELETE /api/workspaces/:id')).toBe(false);
    expect(RUTAS_GESTION.has('PUT /api/ai/gateway/config')).toBe(false);
  });

  it('no pasa requireSession aunque actúe por un administrador', async () => {
    const enviado: { status?: number; body?: Json } = {};
    const reply = {
      code(s: number) {
        enviado.status = s;
        return reply;
      },
      send(b: Json) {
        enviado.body = b;
        return reply;
      },
      header: () => reply,
    };
    await requireSession({ headers: {}, authUser: admin, authMethod: 'gestion' } as never, reply as never);
    expect(enviado.status).toBe(403);
    expect(enviado.body.code).toBe('gestion_session_required');
  });

  it('la clave de IA del alta de un cliente sigue exigiendo la sesión del navegador', async () => {
    const r = await call('POST', '/api/clients/onboard', gestion(), { account: { name: 'Con IA' }, ai: { keyName: 'principal' } });
    expect(r.status, JSON.stringify(r.json)).toBe(403);
    expect(r.json.code).toBe('session_required');
    expect(listWorkspaces().some((w) => w.name === 'Con IA')).toBe(false);
    // Sin la clave de IA, el alta sí es cosa del panel.
    const alta = await call('POST', '/api/clients/onboard', gestion(), { account: { name: 'Sin IA' } });
    expect(alta.status, JSON.stringify(alta.json)).toBeLessThan(300);
    expect(listWorkspaces().some((w) => w.name === 'Sin IA')).toBe(true);
  });
});

describe('lo que la clave no puede cambiar dentro de una ruta permitida', () => {
  it('perfil fiscal: con otro IBAN, Stripe o correo saliente responde 403; con los mismos datos, 200', async () => {
    const base = await call('PUT', '/api/billing/profile', conSesion(adminCookie), {
      iban: 'ES9121000418450200051332',
      bic: 'CAIXESBBXXX',
      stripeSecretKey: STRIPE,
      smtpHost: 'smtp.nubimio.test',
      smtpPort: 587,
      smtpFrom: 'facturas@nubimio.test',
      smtpPass: SMTP_PASS,
    });
    expect(base.status, JSON.stringify(base.json)).toBe(200);

    const rechazados: Record<string, unknown>[] = [
      { iban: 'ES7620770024003102575766' },
      { iban: '' },
      { bic: 'OTROESMMXXX' },
      { bankName: 'Banco del intruso' },
      { accountHolder: 'Intruso SL' },
      { stripeSecretKey: 'sk_live_del_intruso' },
      { stripeSecretKey: '' },
      { stripeWebhookSecret: 'whsec_intruso' },
      { stripePublishableKey: 'pk_live_intruso' },
      { stripeTestAccounts: ['wsp_intruso'] },
      { smtpHost: 'smtp.malo.test' },
      { smtpHost: '' },
      { smtpPort: 2525 },
      { smtpSecure: true },
      { smtpUser: 'intruso' },
      { smtpPass: 'otra' },
      { smtpFrom: 'intruso@malo.test' },
      { smtpFromName: 'Intruso' },
      { companyName: 'Nombre bueno', iban: 'ES7620770024003102575766' },
    ];
    for (const body of rechazados) {
      const r = await call('PUT', '/api/billing/profile', gestion(), body);
      expect(r.status, JSON.stringify(body)).toBe(403);
      expect(r.json.code).toBe('gestion_session_required');
      expect(r.json.error).toBe('La cuenta bancaria, Stripe y el correo saliente se cambian en Skyway, con la sesión iniciada.');
    }
    // Nada de lo rechazado se guardó, tampoco lo que venía junto al IBAN.
    expect(getBillingProfile().iban).toBe('ES9121000418450200051332');
    expect(getBillingProfile().companyName).toBe('Nubimio SL');

    const igual = await call('PUT', '/api/billing/profile', gestion(), {
      companyName: 'Nubimio Servicios SL',
      iban: 'ES9121000418450200051332',
      bic: 'CAIXESBBXXX',
      bankName: '',
      smtpHost: 'smtp.nubimio.test',
      smtpPort: 587,
      smtpSecure: false,
      smtpFrom: 'facturas@nubimio.test',
    });
    expect(igual.status, JSON.stringify(igual.json)).toBe(200);
    expect(getBillingProfile().companyName).toBe('Nubimio Servicios SL');

    // Un secreto no se envía con la clave ni aunque sea el guardado: responder
    // 200 al acertar dejaría adivinarlo a base de probar.
    for (const body of [{ smtpPass: SMTP_PASS }, { stripeSecretKey: STRIPE }, { stripeWebhookSecret: '' }]) {
      const r = await call('PUT', '/api/billing/profile', gestion(), body);
      expect(r.status, JSON.stringify(Object.keys(body))).toBe(403);
      expect(r.json.code).toBe('gestion_session_required');
    }

    // El perfil que lee la clave no trae la clave de Stripe ni la contraseña del correo.
    const leido = await call('GET', '/api/billing/profile', gestion());
    expect(leido.status).toBe(200);
    expect(leido.raw).not.toContain(STRIPE);
    expect(leido.raw).not.toContain(SMTP_PASS);
  });

  it('Área de clientes: la dirección de la web y la del panel no se cambian con la clave', async () => {
    const base = await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { publicUrl: `${WEB}/`, skywayUrl: 'https://skyway.nubimio.test' });
    expect(base.status, JSON.stringify(base.json)).toBe(200);
    for (const body of [{ publicUrl: 'https://malo.test' }, { publicUrl: '' }, { skywayUrl: 'https://malo.test' }]) {
      const r = await call('PUT', '/api/portal-admin/settings', gestion(), body);
      expect(r.status, JSON.stringify(body)).toBe(403);
      expect(r.json.code).toBe('gestion_session_required');
    }
    const r = await call('PUT', '/api/portal-admin/settings', gestion(), { publicUrl: WEB, skywayUrl: 'https://skyway.nubimio.test/', brandName: 'Nubimio' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ publicUrl: WEB, skywayUrl: 'https://skyway.nubimio.test', brandName: 'Nubimio' });
  });

  it('Área de clientes: el traslado automático de dominios se desactiva con la clave, pero no se activa', async () => {
    const poner = (h: Record<string, string>, selfService: object) => call('PUT', '/api/portal-admin/settings', h, { selfService });
    for (const k of ['transfers', 'transfersCom']) {
      const r = await poner(gestion(), { mail: true, [k]: true });
      expect([r.status, r.json.code], k).toEqual([403, 'gestion_session_required']);
      expect((await poner(conSesion(adminCookie), { [k]: true })).json.selfService[k]).toBe(true);
      // Repetir lo que ya está no lo activa: la pantalla envía los ajustes enteros.
      expect((await poner(gestion(), { [k]: true })).status).toBe(200);
      expect((await poner(gestion(), { [k]: false })).json.selfService[k]).toBe(false);
    }
    expect((await call('PUT', '/api/portal-admin/transfer-domains', gestion(), { dominio: 'algo.com', cuenta: 'ws' })).status).toBe(403);
  });

  it('tarifas de IA: márgenes sí, la fuente que descarga el servidor no', async () => {
    const r = await call('PUT', '/api/ai/gateway/prices/config', gestion(), { url: 'https://malo.test/tarifas.json' });
    expect(r.status).toBe(403);
    expect(r.json.code).toBe('gestion_session_required');
    const ok = await call('PUT', '/api/ai/gateway/prices/config', gestion(), { defaultMarginPct: 25, url: '' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.sync.defaultMarginPct).toBe(25);
  });
});

describe('acceso de un solo uso al panel de Nubimio', () => {
  let ticket = '';

  it('solo lo pide la sesión del navegador de un administrador', async () => {
    const body = { state: ESTADO };
    expect((await call('POST', '/api/cuenta/panel', {}, body)).status).toBe(401);
    expect((await call('POST', '/api/cuenta/panel', { authorization: `Bearer ${skyToken}` }, body)).status).toBe(403);
    const deOwner = await call('POST', '/api/cuenta/panel', conSesion(ownerCookie), body);
    expect(deOwner.status).toBe(403);
    expect(deOwner.json.code).toBe('admin_only');
    expect(deOwner.json.error).toBe('El panel de Nubimio es solo para la administración.');
    for (const state of [undefined, '', 'corto', 'con espacios 0123456789', 'a'.repeat(129), 7]) {
      const r = await call('POST', '/api/cuenta/panel', conSesion(adminCookie), { state });
      expect(r.status, String(state)).toBe(400);
    }
    expect(negocioAll('SELECT id FROM gestion_tickets')).toEqual([]);
  });

  it('sin dirección de la web o sin clave activa responde 409 y dice qué falta', async () => {
    await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { publicUrl: '' });
    const r = await call('POST', '/api/cuenta/panel', conSesion(adminCookie), { state: ESTADO });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('panel_unavailable');
    expect(r.json.error).toContain('indicar la dirección de la web');
    expect(r.json.error).not.toContain('clave de gestión');
    expect((await call('GET', '/api/cuenta', conSesion(adminCookie))).json.panel).toBeNull();
    await call('PUT', '/api/portal-admin/settings', conSesion(adminCookie), { publicUrl: WEB });
  });

  it('devuelve la dirección de la web con el ticket y el mismo estado, y no deja el ticket en ningún sitio', async () => {
    const antes = Date.now();
    const r = await call('POST', '/api/cuenta/panel', conSesion(adminCookie), { state: ESTADO });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    const url = new URL(r.json.url);
    expect(`${url.origin}${url.pathname}`).toBe(`${WEB}/panel/acceso`);
    expect(url.searchParams.get('estado')).toBe(ESTADO);
    ticket = url.searchParams.get('ticket')!;
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.json.expiresAt).toBeGreaterThanOrEqual(antes + 59_000);
    expect(r.json.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);

    const filas = negocioAll<Record<string, unknown>>('SELECT * FROM gestion_tickets');
    expect(filas).toHaveLength(1);
    expect(filas[0].ticket_hash).toBe(hashGestion(ticket));
    expect(JSON.stringify(filas)).not.toContain(ticket);
    const audit = listAudit({ action: 'cuenta_panel' });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(ticket);
    expect(JSON.stringify(audit)).not.toContain(ESTADO);

    // El menú del panel ya puede ofrecerlo, solo a la administración.
    expect((await call('GET', '/api/cuenta', conSesion(adminCookie))).json.panel).toBe(`${WEB}/panel`);
    expect((await call('GET', '/api/cuenta', conSesion(ownerCookie))).json.panel).toBeNull();
  });

  it('solo lo canjea una clave de gestión', async () => {
    const sinClave: Record<string, string>[] = [{}, conSesion(adminCookie), { authorization: `Bearer ${skyToken}` }];
    for (const headers of sinClave) {
      const r = await call('POST', '/api/gestion/acceso', headers, { ticket });
      expect(r.status).toBe(401);
      expect(r.json.code).toBe('gestion_key_invalid');
    }
  });

  it('el canje devuelve la persona y su sesión, una sola vez', async () => {
    const r = await call('POST', '/api/gestion/acceso', soloClave(), { ticket });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.json).toEqual({
      user: { id: admin.id, email: 'admin@test.local', name: 'admin' },
      epoch: getUser(admin.id)!.session_epoch,
      session: expect.stringMatching(/^sgs_[0-9a-f]{64}$/),
      sessionExpiresAt: expect.any(Number),
    });
    // Lo que devuelve es lo que el panel enviará en cada petición.
    const sesion = { ...soloClave(), 'x-gestion-user': r.json.user.id, 'x-gestion-session': r.json.session };
    expect((await call('GET', '/api/gestion/ping', sesion)).status).toBe(200);

    const otraVez = await call('POST', '/api/gestion/acceso', soloClave(), { ticket });
    expect(otraVez.status).toBe(401);
    expect(otraVez.json.code).toBe('invalid_ticket');

    const audit = listAudit({ action: 'login_gestion' });
    expect(audit).toHaveLength(1);
    expect(audit[0].actor).toBe('admin@test.local · gestión:Panel de Nubimio');
    expect(JSON.stringify(audit)).not.toContain(ticket);
    expect(JSON.stringify(audit)).not.toContain(r.json.session);
  });

  it('caducado, inventado o mal formado: 401 invalid_ticket', async () => {
    const caducado = 'c'.repeat(43);
    insertGestionTicket({ ticket_hash: hashGestion(caducado), user_id: admin.id, expires_at: Date.now() - 1 });
    for (const t of [caducado, 'x'.repeat(43), 'corto', '', 7, undefined]) {
      const r = await call('POST', '/api/gestion/acceso', soloClave(), { ticket: t });
      expect(r.status, String(t)).toBe(401);
      expect(r.json.code).toBe('invalid_ticket');
    }
    expect(crearTicketGestion(admin.id).expiresAt - Date.now()).toBeLessThanOrEqual(60_000);
  });

  it('si la persona ya no es administradora al canjear, no entra', async () => {
    const t = crearTicketGestion(admin2.id).ticket;
    updateUserRole(admin2.id, 'member');
    const r = await call('POST', '/api/gestion/acceso', soloClave(), { ticket: t });
    expect(r.status).toBe(401);
    expect(r.json.code).toBe('invalid_ticket');
    // Y el ticket se ha gastado: recuperar el rol no lo revive.
    updateUserRole(admin2.id, 'admin');
    expect((await call('POST', '/api/gestion/acceso', soloClave(), { ticket: t })).status).toBe(401);
  });

  it('dos canjes a la vez: solo uno entra', async () => {
    const t = crearTicketGestion(admin.id).ticket;
    const rs = await Promise.all([1, 2, 3, 4].map(() => call('POST', '/api/gestion/acceso', soloClave(), { ticket: t })));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 401)).toHaveLength(3);
  });
});

describe('rutas propias del panel', () => {
  it('ni la cookie ni un token sky_ las abren', async () => {
    for (const url of ['/api/gestion/ping', '/api/gestion/resumen', '/api/gestion/correo', '/api/gestion/alojamiento']) {
      const sinClave: Record<string, string>[] = [{}, conSesion(adminCookie), { authorization: `Bearer ${skyToken}` }];
      for (const headers of sinClave) {
        const r = await call('GET', url, headers);
        expect(r.status, url).toBe(401);
        expect(r.json.code).toBe('gestion_key_invalid');
      }
      const sinPersona = await call('GET', url, soloClave());
      expect(sinPersona.status, url).toBe(401);
      expect(sinPersona.json.code).toBe('gestion_session_expired');
    }
  });

  it('ping: versión, marca, persona, direcciones y qué hay configurado', async () => {
    const r = await call('GET', '/api/gestion/ping', gestion());
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.json).toEqual({
      ok: true,
      version: config.version,
      brand: 'Nubimio',
      user: { id: admin.id, email: 'admin@test.local', name: 'admin' },
      urls: { skyway: 'https://skyway.nubimio.test', mailway: null },
      features: { mailway: false, ai: false, mail: true },
    });
  });

  it('resumen: las mismas cifras que Contabilidad, Presupuestos y Solicitudes', async () => {
    const base = { workspace_id: ws.id, period_start: 0, period_end: 1, currency: 'EUR', subtotal_cents: 0, tax_cents: 0, tax_rate: 0, lines: '[]' };
    createInvoice({ ...base, status: 'draft', total_cents: 5000 });
    createInvoice({ ...base, status: 'issued', number: 'F-1', total_cents: 10_000, issued_at: Date.now(), due_at: Date.now() + 30 * DAY });
    createInvoice({ ...base, status: 'issued', number: 'F-2', total_cents: 20_000, issued_at: Date.now() - 45 * DAY, due_at: null });
    createInvoice({ ...base, status: 'paid', number: 'F-3', total_cents: 30_000, issued_at: Date.now(), paid_at: Date.now() });
    // En otra divisa cuenta en el número, no en la suma en euros.
    createInvoice({ ...base, currency: 'USD', status: 'issued', number: 'F-4', total_cents: 99_999, issued_at: Date.now(), due_at: Date.now() + 30 * DAY });
    updateWorkspace(ws.id, { status: 'suspended' });
    const q = await call('POST', '/api/quotes', gestion(), { customerName: 'Cliente SL', title: 'Web corporativa', email: 'cliente@quotes.test', lines: [{ label: 'Web', qty: 1, unitCents: 1000 }] });
    expect(q.status, JSON.stringify(q.json)).toBe(201);

    const r = await call('GET', '/api/gestion/resumen', gestion());
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toEqual({
      accounts: { total: listWorkspaces().length, suspended: 1 },
      quotes: { draft: 1, sent: 0, accepted: 0, awaitingPaymentCents: 0 },
      invoices: { draft: 1, issuedUnpaid: { count: 3, cents: 30_000 }, overdue: { count: 1, cents: 20_000 }, toRefund: { count: 0, cents: 0 }, paidThisMonthCents: 30_000 },
      requests: { new: 0 },
      currency: 'EUR',
    });
    // El cuadro de mando solo va si se pide: el menú pide el resumen en cada página.
    const { cuadro, ...igual } = (await call('GET', '/api/gestion/resumen?cuadro=1', gestion())).json;
    expect(igual).toEqual(r.json);
    expect(Object.keys(cuadro).sort()).toEqual(['altas', 'captacion', 'copias', 'dinero', 'renovaciones', 'servicios']);
    expect(cuadro.dinero.cobradoAnioCents).toBe(30_000);
    const conta = await call('GET', '/api/accounting/summary', gestion());
    expect(conta.status).toBe(200);
    expect(r.json.invoices.issuedUnpaid.cents).toBe(conta.json.totals.pending);
    expect(r.json.invoices.overdue.cents).toBe(conta.json.totals.overdue);
    expect(r.json.invoices.toRefund.cents).toBe(conta.json.totals.refund);
    expect(r.json.invoices.paidThisMonthCents).toBe(conta.json.totals.monthPaid);
    expect(r.json.invoices.draft).toBe(conta.json.totals.draftCount);
    updateWorkspace(ws.id, { status: 'active' });
  });

  it('correo sin Mailway: 200 con las listas vacías', async () => {
    const r = await call('GET', '/api/gestion/correo', gestion());
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ configured: false, status: 'not_configured', plans: [], accounts: [], unlinked: 0 });
  });

  it('correo con Mailway: cada cuenta con su cliente, plan y uso; el resto, sin enlazar', async () => {
    setSetting(MAILWAY_SETTING.baseUrl, MAILWAY);
    setSetting(MAILWAY_SETTING.token, MAILWAY_TOKEN);
    resetMailwayCaches();
    mailway.clientes = [
      {
        id: 'cli_a',
        name: 'Cliente Gestión',
        slug: 'cliente-gestion',
        suspended: false,
        planId: 'pln_1',
        externalRef: workspaceExternalRef(ws.id),
        contactEmail: 'contacto@cliente.test',
        plan: { id: 'pln_1', name: 'Básico', maxMailboxes: 5 },
        usage: { domains: 1, mailboxes: 3, aliases: 2, apiKeys: 1, messagesLast30d: 120 },
      },
      { id: 'cli_b', name: 'De otro sitio', slug: 'otro', suspended: true, planId: 'pln_1', externalRef: null },
      { id: 'cli_c', name: 'Cuenta borrada', slug: 'borrada', suspended: false, planId: 'pln_1', externalRef: 'skyway:workspace:wsp_noexiste' },
    ];
    const r = await call('GET', '/api/gestion/correo', gestion());
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toEqual({
      configured: true,
      status: 'ok',
      plans: [{ id: 'pln_1', name: 'Básico', maxDomains: 1, maxMailboxes: 5, maxAliases: 10, mailboxQuotaMb: 2048 }],
      accounts: [
        {
          workspaceId: ws.id,
          workspaceName: 'Cliente Gestión',
          clientId: 'cli_a',
          plan: { id: 'pln_1', name: 'Básico' },
          suspended: false,
          domains: 1,
          mailboxes: 3,
          aliases: 2,
          messagesLast30d: 120,
        },
      ],
      unlinked: 2,
    });
    // Ni el token de Mailway ni lo que no se pidió (correo de contacto, notas del plan).
    expect(r.raw).not.toContain(MAILWAY_TOKEN);
    expect(r.raw).not.toContain('contacto@cliente.test');
    expect(r.raw).not.toContain('NOTA-INTERNA-DEL-PLAN');

    const ping = await call('GET', '/api/gestion/ping', gestion());
    expect(ping.json.urls.mailway).toBe(MAILWAY);
    expect(ping.json.features.mailway).toBe(true);
    expect(ping.raw).not.toContain(MAILWAY_TOKEN);
  });

  it('correo con Mailway caído: 200 con el estado, nunca un 500', async () => {
    mailway.caido = true;
    try {
      const r = await call('GET', '/api/gestion/correo', gestion());
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({ configured: true, status: 'unavailable', plans: [], accounts: [], unlinked: 0 });
      expect(typeof r.json.error).toBe('string');
      expect(r.raw).not.toContain('ECONNREFUSED');
      expect(r.raw).not.toContain('mail-panel.example.com');
    } finally {
      mailway.caido = false;
    }
  });

  it('alojamiento: proyectos y servicios de cada cuenta con su plan, y los que no tienen cuenta', async () => {
    const r = await call('GET', '/api/gestion/alojamiento', gestion());
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const cuenta = r.json.accounts.find((a: Json) => a.workspaceId === ws.id);
    expect(cuenta).toMatchObject({ workspaceName: 'Cliente Gestión', status: 'active' });
    // Sin plan contratado sale el predeterminado, y se dice que no lo está: el panel no lo da por vendido.
    expect(cuenta.plan).toMatchObject({ contracted: false });
    updateWorkspace(ws.id, { plan_id: cuenta.plan.id });
    try {
      const conPlan = await call('GET', '/api/gestion/alojamiento', gestion());
      expect(conPlan.json.accounts.find((a: Json) => a.workspaceId === ws.id).plan).toEqual({ ...cuenta.plan, contracted: true });
    } finally {
      updateWorkspace(ws.id, { plan_id: null });
    }
    expect(cuenta.usage).toMatchObject({ projects: 1, services: 1 });
    expect(Object.keys(cuenta.quota).sort()).toEqual(['cpuCores', 'diskMb', 'maxMembers', 'maxProjects', 'maxServices', 'memoryMb']);
    expect(cuenta.projects).toHaveLength(1);
    expect(cuenta.projects[0].name).toBe('Tienda');
    expect(cuenta.projects[0].services).toEqual([{ id: servicio.id, name: 'Web de la tienda', type: 'web', status: 'unknown', domains: ['tienda.example.com'] }]);
    expect(r.json.unassigned).toHaveLength(1);
    expect(r.json.unassigned[0]).toMatchObject({ name: 'De la casa', services: [{ name: 'Bot interno', type: 'app', status: 'unknown', domains: [] }] });
    // Cada servicio trae cinco campos y ninguno es su configuración.
    for (const p of [...r.json.accounts.flatMap((a: Json) => a.projects), ...r.json.unassigned]) {
      for (const s of p.services) expect(Object.keys(s).sort()).toEqual(['domains', 'id', 'name', 'status', 'type']);
    }
  });

  it('ninguna de las cuatro trae secretos: variables, tokens, claves ni cadenas de conexión', async () => {
    const secretos = [VARIABLE, 'CLAVE_SECRETA', 'DATABASE_URL', 'postgres://', WEBHOOK, 'webhookSecret', 'tienda-privada', 'repoUrl', STRIPE, SMTP_PASS, MAILWAY_TOKEN, clave, hashGestion(clave), skyToken, process.env.JWT_SECRET!];
    for (const url of ['/api/gestion/ping', '/api/gestion/resumen?cuadro=1', '/api/gestion/correo', '/api/gestion/alojamiento']) {
      const r = await call('GET', url, gestion());
      expect(r.status, url).toBe(200);
      for (const secreto of secretos) expect(r.raw.includes(secreto), `${url} trae ${secreto}`).toBe(false);
    }
  });
});

describe('límites por clave', () => {
  it('el canje admite 30 intentos por minuto y clave', async () => {
    const k = await crearClave('Canjes');
    for (let i = 0; i < 30; i++) {
      const r = await call('POST', '/api/gestion/acceso', soloClave(k.secret), { ticket: 'x'.repeat(43) });
      expect(r.status).toBe(401);
    }
    const r = await call('POST', '/api/gestion/acceso', soloClave(k.secret), { ticket: 'x'.repeat(43) });
    expect(r.status).toBe(429);
    expect(r.json.code).toBe('rate_limited');
    // Va por clave: la del panel sigue canjeando.
    const t = crearTicketGestion(admin.id).ticket;
    expect((await call('POST', '/api/gestion/acceso', soloClave(), { ticket: t })).status).toBe(200);
  });

  it('1200 peticiones por minuto y clave; la siguiente, 429 con Retry-After', async () => {
    reiniciarLimiteGestion();
    const k = await crearClave('Bucle');
    const headers = gestion(admin, k.secret);
    for (let i = 0; i < 1200; i++) {
      const r = await app.inject({ method: 'GET', url: '/api/modules', headers });
      if (r.statusCode !== 200) throw new Error(`La petición ${i + 1} respondió ${r.statusCode}`);
    }
    const r = await call('GET', '/api/modules', headers);
    expect(r.status).toBe(429);
    expect(r.json.code).toBe('rate_limited');
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
    // También las rechazadas cuentan y también se frenan.
    expect((await call('GET', '/api/projects', headers)).status).toBe(429);
    // El límite es de cada clave.
    expect((await call('GET', '/api/modules', gestion())).status).toBe(200);
  });
});

describe('desde dónde actúa quien usa el panel', () => {
  beforeAll(() => setBillingProfile({ ...getBillingProfile(), companyName: 'Titular de Ejemplo', taxId: '12345678Z', address: 'Calle de Ejemplo 1, 28001 Madrid' }));

  const borrador = async (cabeceras: Record<string, string>) => {
    const cuenta = createWorkspaceRow('Cuenta con documento');
    updateWorkspace(cuenta.id, { billing_tax_id: '12345678Z', billing_address: 'Calle Mayor 1, 28001 Madrid' });
    const r = await call('POST', '/api/documentos/generar', cabeceras, {
      workspaceId: cuenta.id,
      tipo: 'permiso_web',
      nombre: 'Ana García Núñez',
      nif: '12345678Z',
      calidad: 'Titular, en su propio nombre',
      campos: { del_negocio: 'del negocio', imagenes: 'imágenes de su web' },
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return r.json.documento.eventos[0].ip;
  };
  const dicha = { 'x-gestion-client-ip': '203.0.113.9', 'x-gestion-client-ua': 'Navegador' };

  it('con la clave de gestión, el documento guarda la IP de la persona; sin ella o mal escrita, la de la petición', async () => {
    expect(await borrador({ ...gestion(), ...dicha })).toBe('203.0.113.9');
    expect(await borrador(gestion())).toBe('127.0.0.1');
    expect(await borrador({ ...gestion(), 'x-gestion-client-ip': 'no-es-una-ip' })).toBe('127.0.0.1');
  });

  it('nadie más puede decir otra IP', async () => {
    expect(await borrador({ ...conSesion(adminCookie), ...dicha })).toBe('127.0.0.1');
  });
});
