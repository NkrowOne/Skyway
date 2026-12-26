/**
 * Servidores: la fila local no se borra, el token nunca se devuelve, borrar uno
 * con cuentas da 409, la comprobación marca ok/caído con un servidor HTTP falso
 * y dispara y resuelve la alerta, y la URL base se valida.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createUser, createWorkspaceRow, initDb, insertApiToken, listAlerts, negocioGet } from '../src/db';
import { descifrarToken, type ServerRow } from '../src/servers';
import type { WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

type Json = any;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const TOKEN = 'sky_0123456789abcdef0123456789abcdef';

let app: FastifyInstance;
let fake: http.Server;
let base = '';
/** Lo que responde el servidor falso. */
let modo: 'ok' | 'caido' | 'sin_acceso' = 'ok';
let autorizacionRecibida: string | undefined;
let rutaRecibida = '';
let adminToken: Record<string, string>;
let sesion: Record<string, string>;
let ws: WorkspaceRow;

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

beforeAll(async () => {
  fake = http.createServer((req, res) => {
    autorizacionRecibida = req.headers.authorization;
    rutaRecibida = req.url ?? '';
    if (modo === 'caido') {
      res.writeHead(503).end('{}');
    } else if (modo === 'sin_acceso') {
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"no"}');
    } else if (req.url === '/api/integrations/info') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: '0.20.1', brandName: 'Nubimio', user: { role: 'admin' } }));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ version: '9.9.9', docker: true, host: { cpus: 4, load: [0.5, 0.4, 0.3], totalMem: 8589934592, freeMem: 4294967296 }, disk: { total: 107374182400, free: 53687091200 } }));
    }
  });
  await new Promise<void>((ok) => fake.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  adminToken = { authorization: `Bearer ${secret}` };
  ws = createWorkspaceRow('Cliente S');
  app = buildApp();
  await app.ready();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...SAME_ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify({ email: 'admin@test.local', password: 'secreto123' }) });
  const set = login.headers['set-cookie'];
  sesion = { cookie: (Array.isArray(set) ? set[0] : String(set)).split(';')[0], ...SAME_ORIGIN };
});

afterAll(async () => {
  await app.close();
  await new Promise((ok) => fake.close(ok));
  closeDb();
});

let remotoId = '';

describe('altas y datos', () => {
  it('la fila local existe y no se puede borrar ni cambiar su conexión', async () => {
    const r = await call('GET', '/api/servers', adminToken);
    expect(r.status).toBe(200);
    expect(r.json.servers[0]).toMatchObject({ id: 'srv_local', name: 'Este servidor', isLocal: true, kind: 'skyway' });
    expect(r.json.servers[0].accounts).toBeGreaterThanOrEqual(1);
    expect((await call('DELETE', '/api/servers/srv_local', sesion)).status).toBe(400);
    const p = await call('PATCH', '/api/servers/srv_local', sesion, { baseUrl: 'https://otro.test' });
    expect(p.status).toBe(400);
    expect(p.json.code).toBe('server_local');
  });

  it('dar de alta, cambiar algo más que el nombre y borrar exige sesión de navegador; listar, administrador', async () => {
    const cuerpo = { name: 'Madrid 2', kind: 'skyway', baseUrl: base, token: TOKEN };
    expect((await call('POST', '/api/servers', adminToken, cuerpo)).status).toBe(403);
    expect((await call('PATCH', '/api/servers/srv_local', adminToken, { baseUrl: 'https://otro.test' })).status).toBe(403);
    expect((await call('DELETE', '/api/servers/x', adminToken)).status).toBe(403);
    expect((await call('GET', '/api/servers', {})).status).toBe(401);
  });

  it('valida la URL base y el token', async () => {
    const intento = (baseUrl: string, token = TOKEN, kind = 'skyway') => call('POST', '/api/servers', sesion, { name: 'X', kind, baseUrl, token });
    for (const mala of ['no es una url', 'ftp://servidor.test', 'https://u:p@servidor.test', 'https://servidor.test/?a=1', 'https://servidor.test/#x']) {
      const r = await intento(mala);
      expect(r.status, mala).toBe(400);
      expect(r.json.code).toBe('invalid_base_url');
    }
    expect((await intento(base, 'mwt_12345678')).json.code).toBe('invalid_token');
    expect((await intento(base, 'sky_1', 'skyway')).json.code).toBe('invalid_token');
    expect((await call('POST', '/api/servers', sesion, { name: '', kind: 'skyway', baseUrl: base, token: TOKEN })).json.code).toBe('validation');
  });

  it('el token se guarda cifrado y no se devuelve nunca', async () => {
    const r = await call('POST', '/api/servers', sesion, { name: 'Madrid 2', kind: 'skyway', baseUrl: `${base}/`, token: TOKEN, region: 'eu-madrid' });
    expect(r.status, r.text).toBe(201);
    remotoId = r.json.server.id;
    expect(r.json.server).toMatchObject({ baseUrl: base, hasToken: true, status: 'unknown', isLocal: false, accounts: 0 });
    expect(r.text).not.toContain(TOKEN);
    const lista = await call('GET', '/api/servers', adminToken);
    expect(lista.text).not.toContain(TOKEN);
    expect(lista.text).not.toContain('token_enc');
    const fila = negocioGet<ServerRow>('SELECT * FROM servers WHERE id = ?', remotoId)!;
    expect(fila.token_enc).not.toContain(TOKEN);
    expect(descifrarToken(fila.token_enc)).toBe(TOKEN);
    const p = await call('PATCH', `/api/servers/${remotoId}`, sesion, { notes: 'nota', token: `${TOKEN}zz` });
    expect(p.status).toBe(200);
    expect(p.text).not.toContain(TOKEN);
    expect(p.json.server.notes).toBe('nota');
    await call('PATCH', `/api/servers/${remotoId}`, sesion, { token: TOKEN });
    expect((await call('POST', '/api/servers', sesion, { name: 'Dup', kind: 'skyway', baseUrl: base, token: TOKEN })).json.code).toBe('server_exists');
  });

  it('llevar el servidor a otro origen exige el token en el mismo cambio; el guardado no viaja a la dirección nueva', async () => {
    const antes = negocioGet<ServerRow>('SELECT * FROM servers WHERE id = ?', remotoId)!;
    const sinToken = await call('PATCH', `/api/servers/${remotoId}`, sesion, { baseUrl: 'https://atacante.test', notes: 'cambiada' });
    expect(sinToken.status).toBe(400);
    expect(sinToken.json.code).toBe('token_required');
    // No cambia nada: ni la dirección ni el resto del cambio.
    const igual = negocioGet<ServerRow>('SELECT * FROM servers WHERE id = ?', remotoId)!;
    expect(igual.base_url).toBe(antes.base_url);
    expect(igual.notes).toBe(antes.notes);
    expect(igual.token_enc).toBe(antes.token_enc);
    // Mismo origen (otra ruta): el token sigue yendo al mismo sitio y no hace falta.
    const ruta = await call('PATCH', `/api/servers/${remotoId}`, sesion, { baseUrl: `${base}/skyway` });
    expect(ruta.status, ruta.text).toBe(200);
    // Con el token del servidor nuevo, sí.
    const conToken = await call('PATCH', `/api/servers/${remotoId}`, sesion, { baseUrl: 'https://nodo-nuevo.test', token: `${TOKEN}nn` });
    expect(conToken.status, conToken.text).toBe(200);
    expect(conToken.json.server.baseUrl).toBe('https://nodo-nuevo.test');
    // Vuelta a la dirección de las pruebas, también con su token.
    expect((await call('PATCH', `/api/servers/${remotoId}`, sesion, { baseUrl: base, token: TOKEN })).status).toBe(200);
  });
});

describe('cuentas y borrado', () => {
  it('asignar una cuenta, 409 al borrar con cuentas y borrar al liberarla', async () => {
    expect((await call('PUT', `/api/workspaces/${ws.id}/server`, adminToken, { serverId: 'no-existe' })).status).toBe(404);
    const a = await call('PUT', `/api/workspaces/${ws.id}/server`, adminToken, { serverId: remotoId });
    expect(a.status, a.text).toBe(200);
    expect(a.json.serverId).toBe(remotoId);
    const lista = await call('GET', '/api/servers', adminToken);
    expect(lista.json.servers.find((s: Json) => s.id === remotoId).accounts).toBe(1);
    const d = await call('DELETE', `/api/servers/${remotoId}`, sesion);
    expect(d.status).toBe(409);
    expect(d.json.code).toBe('server_in_use');
    // El servidor local cuenta las cuentas sin servidor asignado.
    const local = lista.json.servers.find((s: Json) => s.id === 'srv_local');
    const vuelta = await call('PUT', `/api/workspaces/${ws.id}/server`, adminToken, { serverId: null });
    expect(vuelta.json.serverId).toBeNull();
    expect((await call('GET', '/api/servers', adminToken)).json.servers[0].accounts).toBe(local.accounts + 1);
    expect((await call('PUT', `/api/workspaces/${ws.id}/server`, adminToken, { serverId: 'srv_local' })).json.serverId).toBeNull();
  });
});

describe('comprobación', () => {
  const alertasAbiertas = () => listAlerts({ openOnly: true, limit: 200 }).filter((a) => a.type === 'server_down');

  it('un Skyway que responde queda ok con su versión y sus estadísticas', async () => {
    modo = 'ok';
    const r = await call('POST', `/api/servers/${remotoId}/check`, adminToken);
    expect(r.status, r.text).toBe(200);
    expect(r.json.server).toMatchObject({ status: 'ok', version: '9.9.9', lastError: null });
    expect(r.json.server.stats).toMatchObject({ docker: true, cpus: 4, memTotalMb: 8192 });
    expect(r.json.server.lastCheckedAt).toBeGreaterThan(0);
    expect(rutaRecibida).toBe('/api/system');
    expect(autorizacionRecibida).toBe(`Bearer ${TOKEN}`);
    expect(alertasAbiertas()).toHaveLength(0);
  });

  it('al caer se marca down y dispara una sola alerta; al volver se resuelve', async () => {
    modo = 'caido';
    let r = await call('POST', `/api/servers/${remotoId}/check`, adminToken);
    expect(r.json.server.status).toBe('down');
    expect(r.json.server.lastError).toContain('503');
    r = await call('POST', `/api/servers/${remotoId}/check`, adminToken);
    expect(alertasAbiertas()).toHaveLength(1);
    expect(alertasAbiertas()[0].title).toContain('Madrid 2');
    modo = 'ok';
    r = await call('POST', `/api/servers/${remotoId}/check`, adminToken);
    expect(r.json.server.status).toBe('ok');
    expect(alertasAbiertas()).toHaveLength(0);
  });

  it('un token rechazado cuenta como caído sin filtrar el token', async () => {
    modo = 'sin_acceso';
    const r = await call('POST', `/api/servers/${remotoId}/check`, adminToken);
    expect(r.json.server.status).toBe('down');
    expect(r.json.server.lastError).toContain('rechazado');
    expect(r.text).not.toContain(TOKEN);
    expect(alertasAbiertas()).toHaveLength(1);
    modo = 'ok';
    await call('POST', `/api/servers/${remotoId}/check`, adminToken);
  });

  it('un servidor inalcanzable queda caído', async () => {
    const r = await call('POST', '/api/servers', sesion, { name: 'Muerto', kind: 'skyway', baseUrl: 'http://127.0.0.1:1', token: TOKEN });
    const c = await call('POST', `/api/servers/${r.json.server.id}/check`, adminToken);
    expect(c.json.server.status).toBe('down');
    expect(c.json.server.lastError).toBeTruthy();
    await call('DELETE', `/api/servers/${r.json.server.id}`, sesion);
    expect(alertasAbiertas()).toHaveLength(0);
  });

  it('un Mailway se sondea en /api/integrations/info con su token mwt_', async () => {
    const r = await call('POST', '/api/servers', sesion, { name: 'Correo 2', kind: 'mailway', baseUrl: base, token: 'mwt_abcdefgh12345' });
    expect(r.status, r.text).toBe(201);
    const c = await call('POST', `/api/servers/${r.json.server.id}/check`, adminToken);
    expect(c.json.server).toMatchObject({ status: 'ok', version: '0.20.1' });
    expect(rutaRecibida).toBe('/api/integrations/info');
    expect(autorizacionRecibida).toBe('Bearer mwt_abcdefgh12345');
  });

  it('el servidor local se comprueba sin red', async () => {
    const c = await call('POST', '/api/servers/srv_local/check', adminToken);
    expect(c.json.server).toMatchObject({ status: 'ok', isLocal: true });
    expect(c.json.server.version).toBeTruthy();
    expect((await call('POST', '/api/servers/nada/check', adminToken)).status).toBe(404);
  });

  it('borrar un servidor caído retira su alerta', async () => {
    modo = 'caido';
    await call('POST', `/api/servers/${remotoId}/check`, adminToken);
    expect(alertasAbiertas()).toHaveLength(1);
    expect((await call('DELETE', `/api/servers/${remotoId}`, sesion)).status).toBe(200);
    expect(alertasAbiertas()).toHaveLength(0);
  });
});
