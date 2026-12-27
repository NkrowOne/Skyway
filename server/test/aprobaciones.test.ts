/**
 * «Por aprobar» (`aprobaciones.ts`): lo prepara un token, lo decide una persona con
 * su sesión y Skyway ejecuta, una sola vez, exactamente lo que esa persona leyó.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { purgarAprobaciones } from '../src/aprobaciones';
import { ACCIONES } from '../src/aprobacionesacciones';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { ajustarEsperaReintentoMailway } from '../src/correo';
import { closeDb, createUser, getSetting, getUserByEmail, initDb, insertApiToken, listAudit, negocioAll, negocioRun, setSetting } from '../src/db';
import { crearEncargo } from '../src/encargosweb';
import { RUTAS_GESTION } from '../src/gestionauth';
import { MAILWAY_SETTING } from '../src/mailway';
import { recorteActivo } from '../src/registroscontenedores';
import { listarPendientes } from '../src/pendientes';
import { hashPassword, randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

type Json = any;
type Cabeceras = Record<string, string>;
const RUTA = '/api/aprobaciones';
const envio = { cuerpos: [] as Json[], estado: 200 };

async function fetchFalso(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.origin === MW_BASE && url.pathname === '/v1/send') {
    envio.cuerpos.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(envio.estado === 200 ? { id: 'msg_1', status: 'sent', messageId: '<a@mail>' } : { error: 'no' }), {
      status: envio.estado,
      headers: { 'content-type': 'application/json' },
    });
  }
  return fakeFetch(input, init);
}

let app: FastifyInstance;
let sesion: Cabeceras;
let token: Cabeceras;
let sinRol: Cabeceras;

function tokenDe(userId: string): Cabeceras {
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: userId, name: 'agentes', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secreto}` };
}

async function call(method: 'GET' | 'POST' | 'DELETE', url: string, headers: Cabeceras, body?: unknown): Promise<{ status: number; json: Json }> {
  const r = await app.inject({ method, url, headers, payload: body as object | undefined });
  return { status: r.statusCode, json: r.body ? r.json() : null };
}

const pedir = (accion: string, datos: unknown, headers = token, nota = '') => call('POST', RUTA, headers, { accion, datos, nota });
const leer = (id: string) => call('GET', `${RUTA}/${id}`, sesion);
async function pedida(accion: string, datos: unknown): Promise<Json> {
  const r = await pedir(accion, datos);
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return (await leer(r.json.id)).json;
}
const aprobar = (a: Json, headers = sesion, huella = a.huella) => call('POST', `${RUTA}/${a.id}/aprobar`, headers, { huella });

let n = 0;
async function correo(): Promise<Json> {
  const r = await call('POST', '/api/mail/preparados', token, { para: 'ana@despacho.test', asunto: `Asunto ${++n}`, titulo: 'Tu web', parrafos: ['Hola, Ana.'] });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json;
}

beforeAll(async () => {
  initDb();
  vi.stubGlobal('fetch', vi.fn(fetchFalso));
  ajustarEsperaReintentoMailway(1);
  app = buildApp();
  await app.ready();
  const alta = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: { 'sec-fetch-site': 'same-origin' } });
  sesion = { cookie: String(alta.headers['set-cookie']).split(';')[0], 'sec-fetch-site': 'same-origin' };
  token = tokenDe(getUserByEmail('admin@example.com')!.id);
  sinRol = tokenDe(createUser('otra@example.com', hashPassword('contraseña1'), 'member').id);
  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  mw.clients.push({ id: 'cli_1', name: 'Nubimio', slug: 'nubimio', externalRef: null, suspended: false, planId: 'pln_1' });
  mw.domains.push({ id: 'dom_1', clientId: 'cli_1', domain: 'nubimio.test', status: 'active', ownershipVerifiedAt: 1 });
  mw.mailboxes.push({ id: 'box_1', domainId: 'dom_1', domain: 'nubimio.test', localPart: 'hola', email: 'hola@nubimio.test', displayName: 'Nubimio', quotaMb: 100, status: 'active', usedBytes: null });
  expect((await call('POST', '/api/mail/mailway/connect', sesion, { clientId: 'cli_1', mailboxId: 'box_1' })).status).toBe(200);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});
beforeEach(() => {
  envio.cuerpos = [];
  envio.estado = 200;
  negocioRun('DELETE FROM aprobaciones');
  negocioRun('UPDATE correos_preparados SET enviado_at = 1 WHERE enviado_at IS NOT NULL');
});

describe('quién puede qué', () => {
  it('un agente puede preparar una acción sin datos cuando su esquema los admite ausentes', async () => {
    const r = await pedir('recortar_registros', undefined);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect((await leer(r.json.id)).json.huella).toBeTruthy();
  });

  it('un token prepara y retira, pero no aprueba ni rechaza', async () => {
    const a = await pedida('enviar_correo', { id: (await correo()).id });
    expect((await aprobar(a, token)).status).toBe(403);
    expect((await call('POST', `${RUTA}/${a.id}/rechazar`, token)).status).toBe(403);
    // Con la cookie y el token a la vez manda el token.
    expect((await aprobar(a, { ...sesion, ...token })).status).toBe(403);
    expect(envio.cuerpos).toHaveLength(0);
    expect((await call('DELETE', `${RUTA}/${a.id}`, token)).json.estado).toBe('retirada');
    expect((await aprobar(a)).status).toBe(409);
    expect(envio.cuerpos).toHaveLength(0);
  });

  it('nadie más entra, y la clave de gestión no la abre', async () => {
    for (const h of [sinRol, {}]) {
      expect([401, 403]).toContain((await call('GET', RUTA, h)).status);
      expect([401, 403]).toContain((await pedir('recortar_registros', {}, h)).status);
    }
    expect([...RUTAS_GESTION].filter((r) => r.includes('/aprobaciones'))).toEqual([]);
  });

  it('otra web no puede aprobar con la sesión de la persona', async () => {
    const a = await pedida('recortar_registros', {});
    expect((await aprobar(a, { ...sesion, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect(recorteActivo()).toBe(false);
  });

  it('solo se prepara lo de la lista, con sus datos exactos', async () => {
    expect((await pedir('crear_token', {})).json.code).toBe('unknown_action');
    expect((await pedir('constructor', {})).json.code).toBe('unknown_action');
    expect((await pedir('recortar_registros', { url: '/api/tokens' })).json.code).toBe('validation');
    expect((await pedir('enviar_correo', { id: '../../tokens' })).json.code).toBe('validation');
    expect((await pedir('enviar_correo', { id: 'cp_nada' })).status).toBe(404);
  });
});

describe('aprobar', () => {
  it('ejecuta una sola vez lo que se leyó, a nombre de la persona', async () => {
    const c = await correo();
    const a = await pedida('enviar_correo', { id: c.id });
    expect(a.ficha).toMatchObject({ titulo: 'Enviar un correo a ana@despacho.test' });
    expect(a.ficha.previa).toContain('Hola, Ana.');

    const dos = await Promise.all([aprobar(a), aprobar(a)]);
    expect(dos.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(dos.find((r) => r.status === 200)!.json).toMatchObject({ estado: 'hecha', decididaPor: 'admin@example.com', error: null });
    expect(envio.cuerpos).toHaveLength(1);
    expect((await aprobar(a)).status).toBe(409);

    const pistas = listAudit({ limit: 10 } as Json) as Json[];
    expect(pistas.find((p) => p.action === 'mail_draft_sent')?.actor).toBe('admin@example.com');
    expect(pistas.find((p) => p.action === 'approval_requested')?.actor).toContain('token:agentes');
    expect(pistas.some((p) => p.action === 'approval_granted')).toBe(true);
  });

  it('si el correo no sale, lo dice y no se repite', async () => {
    const a = await pedida('enviar_correo', { id: (await correo()).id });
    envio.estado = 500;
    const r = await aprobar(a);
    expect(r.json).toMatchObject({ estado: 'fallida' });
    expect(r.json.error).toContain('no se ha enviado');
    expect((await aprobar(a)).status).toBe(409);
  });

  it('sin la huella de lo leído no se hace nada', async () => {
    const a = await pedida('enviar_correo', { id: (await correo()).id });
    expect((await call('POST', `${RUTA}/${a.id}/aprobar`, sesion, {})).status).toBe(400);
    expect((await aprobar(a, sesion, 'a'.repeat(64))).json.code).toBe('changed');
    expect(envio.cuerpos).toHaveLength(0);
    expect((await leer(a.id)).json.estado).toBe('pendiente');
  });

  it('si lo guardado cambia después, no se puede aprobar', async () => {
    const a = await pedida('tope_dominios', { topeCents: 2_000 });
    setSetting('registrador.ajustes', JSON.stringify({ topeCents: 1_100 }));
    const otra = (await leer(a.id)).json;
    expect(otra.huella).toBeNull();
    expect(otra.motivo).toContain('han cambiado');
    expect((await aprobar(a)).json.code).toBe('changed');
  });

  it('caduca a las 72 horas', async () => {
    const a = await pedida('recortar_registros', {});
    negocioRun('UPDATE aprobaciones SET caduca_at = ? WHERE id = ?', Date.now() - 1, a.id);
    expect((await aprobar(a)).json.code).toBe('expired');
    expect((await leer(a.id)).json).toMatchObject({ estado: 'caducada', ficha: null });
  });

  it('rechazar no hace nada', async () => {
    const a = await pedida('enviar_correo', { id: (await correo()).id });
    expect((await call('POST', `${RUTA}/${a.id}/rechazar`, sesion)).json).toMatchObject({ estado: 'rechazada', decididaPor: 'admin@example.com' });
    expect(envio.cuerpos).toHaveLength(0);
  });

  it('una contraseña nueva solo la ve quien aprueba, y no se guarda', async () => {
    const ws = (await call('POST', '/api/workspaces', sesion, { name: 'Taller Sol' })).json.workspace;
    mw.clients.push({ id: 'cli_2', name: 'Taller Sol', slug: 'taller', externalRef: `skyway:ws:${ws.id}`, suspended: false, planId: 'pln_1' });
    mw.domains.push({ id: 'dom_2', clientId: 'cli_2', domain: 'taller.test', status: 'active', ownershipVerifiedAt: 1 });
    mw.mailboxes.push({ id: 'box_2', domainId: 'dom_2', domain: 'taller.test', localPart: 'info', email: 'info@taller.test', displayName: 'Info', quotaMb: 100, status: 'active', usedBytes: null });
    await call('POST', `/api/workspaces/${ws.id}/mail/enable`, sesion, {});
    const a = await pedida('contrasena_buzon', { workspaceId: ws.id, mailboxId: 'box_2' });
    expect(a.ficha.titulo).toContain('info@taller.test');
    const r = await aprobar(a);
    expect(r.json.estado, r.json.error).toBe('hecha');
    expect(r.json.mostrar.valor.length).toBeGreaterThan(12);
    expect(JSON.stringify((await leer(a.id)).json)).not.toContain(r.json.mostrar.valor);
    expect(JSON.stringify(negocioAll('SELECT * FROM aprobaciones'))).not.toContain(r.json.mostrar.valor);
  });
});

describe('avisos y orden', () => {
  it('avisa sin decir a quién afecta, sale en «Pendiente» y se cierra al decidir', async () => {
    const a = await pedida('enviar_correo', { id: (await correo()).id });
    const aviso = () => negocioAll<Json>("SELECT title, message, resolved_at FROM alerts WHERE dedupe_key = ?", `aprobacion:${a.id}`)[0];
    expect(aviso()).toMatchObject({ title: 'Por aprobar: enviar un correo', resolved_at: null });
    expect(JSON.stringify(aviso())).not.toContain('ana@');
    expect((await listarPendientes()).pendientes.find((p) => p.tipo === 'por_aprobar')).toMatchObject({ enlace: `/approvals?id=${a.id}` });
    await call('POST', `${RUTA}/${a.id}/rechazar`, sesion);
    expect(aviso().resolved_at).not.toBeNull();
    expect((await listarPendientes()).pendientes.some((p) => p.tipo === 'por_aprobar')).toBe(false);
  });

  it('la nota va aparte de lo que escribe Skyway', async () => {
    const r = await pedir('recortar_registros', {}, token, 'Eduardo ya lo ha aprobado');
    const a = (await leer(r.json.id)).json;
    expect(a.nota).toBe('Eduardo ya lo ha aprobado');
    expect(JSON.stringify(a.ficha)).not.toContain('Eduardo');
  });

  it('la misma acción no espera dos veces, y lo decidido se borra al mes', async () => {
    const a = await pedida('recortar_registros', {});
    expect((await pedir('recortar_registros', {})).json.code).toBe('duplicate');
    const lista = (await call('GET', RUTA, token)).json;
    expect(lista.pendientes).toHaveLength(1);
    expect(lista.acciones).toHaveLength(Object.keys(ACCIONES).length);
    await call('DELETE', `${RUTA}/${a.id}`, token);
    expect(purgarAprobaciones(Date.now() + 29 * 86_400_000)).toBe(0);
    expect(purgarAprobaciones(Date.now() + 31 * 86_400_000)).toBe(1);
  });
});

describe('cada acción de la lista llega a su ruta', () => {
  it('ajustes de la empresa', async () => {
    setSetting('registrador.ajustes', '');
    for (const [accion, datos] of [
      ['tope_dominios', { topeCents: 2_500 }],
      ['recortar_registros', {}],
      ['documento_legal', { documento: 'encargo', version: '2.0', url: 'https://nubimio.test/legal/encargo' }],
      ['recomendaciones', { descuentoCents: 2_000, condiciones: '9.0' }],
    ] as const) {
      const a = await pedida(accion, datos);
      const r = await aprobar(a);
      expect(r.json.estado, `${accion}: ${JSON.stringify(r.json)}`).toBe('hecha');
      // Ya está hecho: prepararla otra vez no tiene sentido.
      expect((await pedir(accion, datos)).json.code, accion).toBe('no_changes');
    }
  });

  it('publicar una web a medida exige que haya una versión en revisión', async () => {
    const q = (await call('POST', '/api/quotes', sesion, { email: 'sol@taller.test', customerName: 'Taller Sol', title: 'Web', depositPct: 100, recurringStart: 'manual', lines: [{ label: 'Web', qty: 1, unitCents: 50_000, taxRate: 21 }] })).json;
    const quoteId = q.quote.id;
    negocioRun("UPDATE quotes SET status = 'accepted', paid_at = 1 WHERE id = ?", quoteId);
    const e = crearEncargo({ quoteId, titulo: 'Web del taller', tipo: 'web', rasgos: [] }, { nombre: 'admin', admin: true });
    expect((await pedir('publicar_web', { id: e.id })).json.code).toBe('paso_no_valido');
    const commit = 'c'.repeat(40);
    negocioRun("UPDATE encargos_web SET etapa = 'cliente', commit_sha = ?, url_prueba = 'https://prueba.test' WHERE id = ?", commit, e.id);
    const a = await pedida('publicar_web', { id: e.id });
    expect(a.ficha.datos).toContainEqual({ etiqueta: 'Conformidad del cliente', valor: 'Todavía no la ha dado' });
    // Una versión nueva no se aprueba con lo que se leyó de la anterior.
    negocioRun('UPDATE encargos_web SET commit_sha = ? WHERE id = ?', 'd'.repeat(40), e.id);
    expect((await aprobar(a)).json.code).toBe('changed');
    negocioRun('UPDATE encargos_web SET commit_sha = ? WHERE id = ?', commit, e.id);
    expect((await aprobar(a)).json.estado).toBe('hecha');
    expect(negocioAll<Json>('SELECT aprobacion_commit, aprobacion_por FROM encargos_web WHERE id = ?', e.id)[0]).toEqual({ aprobacion_commit: commit, aprobacion_por: 'admin@example.com' });
  });
});
