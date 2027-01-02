/**
 * Los límites de la API del portal: quien abre páginas sin parar se queda sin
 * respuesta él, no los demás clientes, aunque todos lleguen con la misma clave
 * de la web.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { hashApiToken } from '../src/auth';
import { closeDb, initDb, insertPortalKey } from '../src/db';
import { PETICIONES_POR_PERSONA, generatePortalKey } from '../src/portalauth';

let app: FastifyInstance;
let clave = '';
const ping = async (ip?: string) =>
  (await app.inject({ method: 'GET', url: '/api/portal/ping', headers: { authorization: `Bearer ${clave}`, ...(ip ? { 'x-portal-client-ip': ip } : {}) } })).statusCode;

beforeAll(async () => {
  initDb();
  clave = generatePortalKey();
  insertPortalKey({ name: 'Web', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

it('el límite de una persona no corta a las demás ni a la propia web', async () => {
  for (let i = 0; i < PETICIONES_POR_PERSONA; i++) expect(await ping('203.0.113.7')).toBe(200);
  expect(await ping('203.0.113.7')).toBe(429);
  expect(await ping('203.0.113.8')).toBe(200);
  expect(await ping()).toBe(200);
});

it('una IPv6 cuenta por su red: cambiar de dirección no da otro cupo', async () => {
  for (let i = 0; i < PETICIONES_POR_PERSONA; i++) expect(await ping(`2001:db8:1:2::${(i + 1).toString(16)}`)).toBe(200);
  expect(await ping('2001:db8:1:2::ffff')).toBe(429);
  expect(await ping('2001:db8:1:3::1')).toBe(200);
});
