/**
 * `POST /api/captacion/dominios`: si un dominio se puede registrar ahora, con el registrador de mentira. Quien envía un
 * correo que dice «está libre a día de hoy» distingue libre, ocupado y «no se sabe».
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Disponibilidad } from '../src/registrador';

const respuestas = new Map<string, Partial<Disponibilidad>>();
vi.mock('../src/registrador', async (original) => ({
  ...(await original<typeof import('../src/registrador')>()),
  comprobarDominios: async (dominios: string[]) =>
    dominios.map((dominio) => ({ dominio, libre: false, precioCents: 700, registrador: 'dondominio', premium: false, ...respuestas.get(dominio) })),
}));

import { buildApp } from '../src/app';
import { hashCaptacion } from '../src/captacionauth';
import { closeDb, initDb, insertCaptacionKey } from '../src/db';
import { randomToken } from '../src/util';

let app: FastifyInstance;
const clave = `skc_${randomToken(24)}`;

const consultar = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${clave}` }) =>
  app.inject({ method: 'POST', url: '/api/captacion/dominios', headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body) });

beforeAll(async () => {
  initDb();
  insertCaptacionKey({ name: 'Prueba', key_hash: hashCaptacion(clave), prefix: clave.slice(0, 12), created_by: null, expires_at: Date.now() + 86_400_000 });
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('POST /api/captacion/dominios', () => {
  it('distingue libre, ocupado, de precio especial y sin poder consultar, y no devuelve el precio', async () => {
    respuestas.set('libre.es', { libre: true });
    respuestas.set('ocupado.es', { motivo: 'no_disponible' });
    respuestas.set('especial.es', { libre: true, premium: true });
    respuestas.set('caido.es', { motivo: 'error' });
    respuestas.set('sin-registrador.es', { motivo: 'no_configurado' });
    const r = await consultar({ dominios: ['LIBRE.es', 'ocupado.es', 'especial.es', 'caido.es', 'sin-registrador.es'] });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({
      resultados: [
        { dominio: 'libre.es', libre: true },
        { dominio: 'ocupado.es', libre: false },
        { dominio: 'especial.es', libre: false },
        { dominio: 'caido.es', libre: null },
        { dominio: 'sin-registrador.es', libre: null },
      ],
    });
  });

  it('exige la clave y una lista de uno a diez dominios', async () => {
    expect((await consultar({ dominios: ['libre.es'] }, {})).statusCode).toBe(401);
    for (const mal of [{}, { dominios: [] }, { dominios: Array(11).fill('libre.es') }, { dominios: ['libre.es'], comprar: true }]) {
      expect((await consultar(mal)).statusCode).toBe(400);
    }
  });
});
