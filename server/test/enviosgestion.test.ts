/**
 * Un formulario del panel de Nubimio vale una sola vez (`enviosgestion.ts`): la
 * respuesta que se pierde, el doble clic, Skyway apagado a mitad y los datos que
 * se corrigen. Con cargos de verdad y con una ruta propia para los errores.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createUser, createWorkspaceRow, initDb, insertApiToken, insertGestionKey, listPendingCharges, negocioAll, negocioRun } from '../src/db';
import { olvidarEnviosEnMemoria } from '../src/enviosgestion';
import { RUTAS_GESTION, crearSesionGestion, generateGestionKey, hashGestion } from '../src/gestionauth';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

const PRUEBA = '/api/prueba-de-envios';
const CARGO = { label: 'Sesión de fotos', qty: 1, unitCents: 5000 };

let app: FastifyInstance;
let admin: UserRow;
let otra: UserRow;
let ws: WorkspaceRow;
let clave = '';
let skyToken = '';
const cabeceras = new Map<string, Record<string, string>>();
/** Lo que hace la ruta de prueba en cada llamada. */
let hacer: () => Promise<{ status: number; body?: unknown }>;
let veces = 0;
let n = 0;
const nuevoId = () => `formulario-de-prueba-${++n}`;

function enviar(url: string, cuerpo: unknown, id?: string, quien = admin) {
  return app.inject({
    method: 'POST',
    url,
    headers: { ...cabeceras.get(quien.id), ...(id ? { 'idempotency-key': id } : {}) },
    payload: cuerpo as object,
  });
}
const cargos = () => listPendingCharges(ws.id).length;
const cargo = (id?: string, extra: object = {}, quien = admin) => enviar(`/api/workspaces/${ws.id}/charges`, { ...CARGO, ...extra }, id, quien);

beforeAll(async () => {
  initDb();
  admin = createUser('admin@envios.test', hashPassword('secreto123'), 'admin');
  otra = createUser('otra@envios.test', hashPassword('secreto123'), 'admin');
  ws = createWorkspaceRow('Cliente Envíos');
  clave = generateGestionKey();
  const fila = insertGestionKey({ name: 'Panel', key_hash: hashGestion(clave), prefix: clave.slice(0, 12), created_by: admin.id });
  for (const u of [admin, otra]) {
    cabeceras.set(u.id, { authorization: `Bearer ${clave}`, 'x-gestion-session': crearSesionGestion(fila, u).session });
  }
  skyToken = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(skyToken), prefix: skyToken.slice(0, 12), expires_at: null });

  (RUTAS_GESTION as Set<string>).add(`POST ${PRUEBA}`);
  app = buildApp();
  app.post(PRUEBA, async (_req, reply) => {
    veces += 1;
    const r = await hacer();
    return r.body === undefined ? reply.code(r.status).send() : reply.code(r.status).send(r.body as object);
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
});

beforeEach(() => {
  veces = 0;
  hacer = async () => ({ status: 201, body: { ok: veces } });
});

afterAll(async () => {
  (RUTAS_GESTION as Set<string>).delete(`POST ${PRUEBA}`);
  await app.close();
  closeDb();
});

describe('repetir un formulario ya enviado', () => {
  it('el mismo formulario dos veces crea un solo cargo y da la misma respuesta', async () => {
    const antes = cargos();
    const id = nuevoId();
    const primera = await cargo(id);
    expect(primera.statusCode, primera.body).toBeLessThan(300);
    const segunda = await cargo(id);
    expect(segunda.statusCode).toBe(primera.statusCode);
    expect(segunda.body).toBe(primera.body);
    expect(segunda.headers['content-type']).toBe(primera.headers['content-type']);
    expect(segunda.headers['idempotent-replayed']).toBe('true');
    expect(cargos()).toBe(antes + 1);
  });

  it('dos formularios distintos con los mismos datos son dos cargos', async () => {
    const antes = cargos();
    await cargo(nuevoId());
    await cargo(nuevoId());
    expect(cargos()).toBe(antes + 2);
  });

  it('una web anterior, que no envía el identificador, funciona como antes', async () => {
    const antes = cargos();
    await cargo();
    await cargo();
    expect(cargos()).toBe(antes + 2);
    expect(negocioAll("SELECT 1 FROM gestion_envios WHERE estado = 'en_curso'")).toEqual([]);
  });

  it('con otros datos no se repite: lo comprueba una persona', async () => {
    const antes = cargos();
    const id = nuevoId();
    await cargo(id);
    const r = await cargo(id, { unitCents: 9900 });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'envio_ya_hecho', error: expect.stringContaining('otros datos') });
    expect(cargos()).toBe(antes + 1);
  });

  it('el identificador es de cada persona', async () => {
    const antes = cargos();
    const id = nuevoId();
    await cargo(id);
    const r = await cargo(id, {}, otra);
    expect(r.headers['idempotent-replayed']).toBeUndefined();
    expect(cargos()).toBe(antes + 2);
  });

  it('solo cuenta con la clave del panel: un token de API no cambia', async () => {
    const antes = cargos();
    for (let i = 0; i < 2; i += 1) {
      await app.inject({
        method: 'POST',
        url: `/api/workspaces/${ws.id}/charges`,
        headers: { authorization: `Bearer ${skyToken}`, 'idempotency-key': 'el-mismo-identificador' },
        payload: CARGO,
      });
    }
    expect(cargos()).toBe(antes + 2);
  });

  it('un identificador mal formado se rechaza sin ejecutar nada', async () => {
    const antes = cargos();
    for (const id of ['corto', 'con espacios y más de dieciséis', 'x'.repeat(101)]) {
      const r = await cargo(encodeURI(id));
      expect(r.statusCode, id).toBe(400);
      expect(r.json().code).toBe('envio_no_valido');
    }
    expect(cargos()).toBe(antes);
  });
});

describe('a la vez y a mitad', () => {
  it('el doble clic espera a la primera y recibe su respuesta', async () => {
    let soltar = (): void => undefined;
    const puerta = new Promise<void>((r) => {
      soltar = r;
    });
    hacer = async () => {
      await puerta;
      return { status: 201, body: { ok: veces } };
    };
    const id = nuevoId();
    const todas = [enviar(PRUEBA, { a: 1 }, id), enviar(PRUEBA, { a: 1 }, id), enviar(PRUEBA, { a: 1 }, id)];
    await vi.waitFor(() => expect(veces).toBe(1));
    soltar();
    const r = await Promise.all(todas);
    expect(r.map((x) => [x.statusCode, x.json()])).toEqual([[201, { ok: 1 }], [201, { ok: 1 }], [201, { ok: 1 }]]);
    expect(veces).toBe(1);
  });

  it('si la primera se rechaza, la que esperaba se ejecuta', async () => {
    hacer = async () => {
      const esta = veces;
      await new Promise((r) => setTimeout(r, 20));
      return esta === 1 ? { status: 502, body: { error: 'Mailway no responde' } } : { status: 201, body: { ok: true } };
    };
    const id = nuevoId();
    const r = await Promise.all([enviar(PRUEBA, {}, id), enviar(PRUEBA, {}, id), enviar(PRUEBA, {}, id)]);
    expect(r.map((x) => x.statusCode).sort()).toEqual([201, 201, 502]);
    expect(veces).toBe(2);
  });

  it('quien envía corta la conexión: la acción termina y al repetir llega su respuesta', async () => {
    let soltar = (): void => undefined;
    const puerta = new Promise<void>((r) => {
      soltar = r;
    });
    hacer = async () => {
      await puerta;
      return { status: 201, body: { ok: veces } };
    };
    const id = nuevoId();
    const { port } = app.server.address() as AddressInfo;
    const peticion = http.request({
      host: '127.0.0.1',
      port,
      path: PRUEBA,
      method: 'POST',
      headers: { ...cabeceras.get(admin.id), 'idempotency-key': id, 'content-type': 'application/json' },
    });
    peticion.on('error', () => undefined);
    peticion.end('{}');
    await vi.waitFor(() => expect(veces).toBe(1));
    peticion.destroy();
    await new Promise((r) => setTimeout(r, 30));
    const repetida = enviar(PRUEBA, {}, id);
    soltar();
    const r = await repetida;
    expect([r.statusCode, r.json()]).toEqual([201, { ok: 1 }]);
    expect(veces).toBe(1);
  });

  it('Skyway se reinicia después: ya no tiene la respuesta, pero no lo repite', async () => {
    const antes = cargos();
    const id = nuevoId();
    await cargo(id);
    olvidarEnviosEnMemoria();
    const r = await cargo(id);
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('envio_ya_hecho');
    expect(cargos()).toBe(antes + 1);
  });

  it('Skyway se apaga a mitad: pide comprobarlo en vez de repetirlo a ciegas', async () => {
    hacer = () => new Promise(() => undefined);
    const id = nuevoId();
    void enviar(PRUEBA, {}, id);
    await vi.waitFor(() => expect(veces).toBe(1));
    olvidarEnviosEnMemoria();
    const r = await enviar(PRUEBA, {}, id);
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('envio_dudoso');
    expect(veces).toBe(1);
  });
});

describe('errores', () => {
  it('los datos rechazados se corrigen y se envían con el mismo formulario', async () => {
    const antes = cargos();
    const id = nuevoId();
    expect((await cargo(id, { qty: 'muchas' })).statusCode).toBe(400);
    expect(cargos()).toBe(antes);
    expect((await cargo(id)).statusCode).toBeLessThan(300);
    expect(cargos()).toBe(antes + 1);
  });

  it('un servicio que no responde se puede repetir', async () => {
    hacer = async () => (veces === 1 ? { status: 503, body: { error: 'No disponible' } } : { status: 200, body: { ok: true } });
    const id = nuevoId();
    expect((await enviar(PRUEBA, {}, id)).statusCode).toBe(503);
    expect((await enviar(PRUEBA, {}, id)).statusCode).toBe(200);
    expect(veces).toBe(2);
  });

  it('un error no previsto no se repite a ciegas: pudo guardar parte', async () => {
    hacer = async () => {
      throw new Error('fallo inventado');
    };
    const id = nuevoId();
    expect((await enviar(PRUEBA, {}, id)).statusCode).toBe(500);
    const r = await enviar(PRUEBA, {}, id);
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('envio_dudoso');
    expect(veces).toBe(1);
  });

  it('una respuesta sin cuerpo también se repite igual', async () => {
    hacer = async () => ({ status: 204 });
    const id = nuevoId();
    await enviar(PRUEBA, {}, id);
    const r = await enviar(PRUEBA, {}, id);
    expect([r.statusCode, r.body]).toEqual([204, '']);
    expect(veces).toBe(1);
  });
});

describe('lo que se guarda', () => {
  it('calcular un presupuesto no guarda nada y se pide las veces que haga falta', async () => {
    const id = nuevoId();
    const filas = () => negocioAll('SELECT 1 FROM gestion_envios').length;
    const antes = filas();
    const a = await enviar('/api/quotes/preview', { items: [] }, id);
    const b = await enviar('/api/quotes/preview', { items: [{ description: 'Web', quantity: 1, unitCents: 100 }] }, id);
    expect([a.json().code, b.json().code]).toEqual([undefined, undefined]);
    expect(filas()).toBe(antes);
  });

  it('en la base no queda ningún dato, y a la semana se olvida', async () => {
    const id = nuevoId();
    await cargo(id);
    const filas = negocioAll<{ clave: string; cuerpo: string }>('SELECT * FROM gestion_envios');
    for (const f of filas) expect([f.clave, f.cuerpo]).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/)]);
    expect(JSON.stringify(filas)).not.toContain(id);
    negocioRun('UPDATE gestion_envios SET at = at - ?', 8 * 86_400_000);
    olvidarEnviosEnMemoria();
    await cargo(nuevoId());
    expect(negocioAll('SELECT 1 FROM gestion_envios')).toHaveLength(1);
  });
});
