/**
 * Ninguna ruta sigue adelante después de rechazar una petición: quien no puede
 * pedirla recibe su 401 o su 403 y el manejador no llega a ejecutarse.
 *
 * Fastify decide si sigue mirando si la respuesta ya ha salido. Un gancho
 * `onSend` asíncrono la retrasa: con dos en la misma ruta, la guarda termina antes
 * y el manejador se ejecuta con la petición ya rechazada. Las rutas se leen de la
 * aplicación, así que una nueva se prueba sin añadirla aquí.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

const visto = vi.hoisted(() => ({ rutas: [] as { m: string; url: string }[], tarde: [] as string[], ejecutadas: 0 }));
const RESPONDIDA = Symbol('respondida');

vi.mock('fastify', async (original) => {
  const m = (await original()) as any;
  const fabrica = (...args: unknown[]) => {
    const app = m.default(...args);
    app.addHook('onRequest', (req: any, reply: any, seguir: () => void) => {
      const enviar = reply.send;
      reply.send = function (cuerpo: unknown) {
        req[RESPONDIDA] = true;
        return enviar.call(this, cuerpo);
      };
      seguir();
    });
    app.addHook('onRoute', (ruta: any) => {
      const manejador = ruta.handler;
      for (const metodo of [ruta.method].flat()) {
        if (metodo !== 'HEAD' && metodo !== 'OPTIONS') visto.rutas.push({ m: metodo, url: ruta.url });
      }
      ruta.handler = function (req: any, reply: any) {
        visto.ejecutadas++;
        if (req[RESPONDIDA]) visto.tarde.push(`${req.method} ${ruta.url}`);
        return manejador.call(this, req, reply);
      };
    });
    return app;
  };
  return { ...m, default: Object.assign(fabrica, m.default) };
});
vi.mock('../src/ratelimit', async (o) => ({ ...(await o<object>()), rateLimit: () => async () => undefined, dentroDelLimite: () => true }));

import { buildApp } from '../src/app';
import { hashApiToken } from '../src/auth';
import { closeDb, createUser, createWorkspaceRow, initDb, insertApiToken } from '../src/db';
import { ponerEnEspera, quitarEspera } from '../src/espera';
import { hashPassword } from '../src/util';

let app: FastifyInstance;
const TOKEN = `sky_${'c'.repeat(48)}`;

beforeAll(async () => {
  initDb();
  const ws = createWorkspaceRow('Prueba SL');
  const cliente = createUser('cliente@prueba.test', hashPassword('secreto123'), 'owner', ws.id);
  insertApiToken({ user_id: cliente.id, name: 't', token_hash: hashApiToken(TOKEN), prefix: TOKEN.slice(0, 12), expires_at: null });
  app = await buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
});

afterEach(quitarEspera);

it.each([
  ['sin sesión', {} as Record<string, string>, 401],
  ['con el token de un cliente', { authorization: `Bearer ${TOKEN}` }, 403],
  ['con el servidor en espera', {} as Record<string, string>, 503],
])('%s, una petición rechazada no ejecuta su manejador', async (_quien, cabeceras, rechazo) => {
  if (rechazo === 503) ponerEnEspera('mudanza');
  visto.tarde = [];
  visto.ejecutadas = 0;
  let rechazadas = 0;
  for (const { m, url } of visto.rutas) {
    if (!url.startsWith('/api/')) continue;
    const r = await app.inject({
      method: m as 'GET',
      url: url.replace(/:[a-zA-Z]+/g, 'no-existe').replace('*', 'x'),
      headers: { 'sec-fetch-site': 'same-origin', ...cabeceras },
      ...(m === 'GET' ? {} : { payload: {} }),
    });
    if (r.statusCode === rechazo) rechazadas++;
  }
  // Si esto baja, la prueba ha dejado de probar algo: no hay tantas rutas públicas.
  expect(rechazadas).toBeGreaterThan(100);
  expect(visto.ejecutadas).toBeGreaterThan(0);
  expect(visto.tarde).toEqual([]);
}, 60_000);
