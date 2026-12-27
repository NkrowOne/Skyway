import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { closeDb, initDb } from '../src/db';

let app: FastifyInstance;
const navegador = { host: 'localhost:4000', origin: 'http://localhost:4000', 'sec-fetch-site': 'same-origin' };

beforeAll(async () => {
  initDb();
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
});

it('una respuesta ausente se rechaza y consume el reto de acceso', async () => {
  const opciones = await app.inject({ method: 'POST', url: '/api/auth/passkey-login/options', payload: {}, headers: navegador });
  expect(opciones.statusCode).toBe(200);
  const { challengeId } = opciones.json();
  const login = (payload: object) => app.inject({ method: 'POST', url: '/api/auth/passkey-login', payload, headers: navegador });
  const r = await login({ challengeId });
  expect(r.statusCode).toBe(401);
  expect(r.headers['set-cookie']).toBeUndefined();
  expect((await login({ challengeId, response: {} })).statusCode).toBe(400);
});
