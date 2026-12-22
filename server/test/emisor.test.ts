/**
 * Datos del titular para los textos legales de la web (`GET /api/portal/emisor`):
 * solo con la clave del portal, solo los tres campos que la ley obliga a publicar
 * y con aviso si cambian cuando ya hay contratos aceptados con ellos.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { getBillingProfile, setBillingProfile } from '../src/company';
import { closeDb, getUserByEmail, initDb, insertApiToken, negocioAll, setSetting } from '../src/db';
import { randomToken } from '../src/util';

const SAME = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let skp = '';
let sky = '';

beforeAll(async () => {
  initDb();
  app = buildApp();
  await app.ready();
  const alta = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: SAME });
  const cookie = String(alta.headers['set-cookie']).split(';')[0];
  sky = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: getUserByEmail('admin@example.com')!.id, name: 'x', token_hash: hashApiToken(sky), prefix: sky.slice(0, 12), expires_at: null });
  skp = (await app.inject({ method: 'POST', url: '/api/portal-admin/keys', payload: { name: 'web' }, headers: { cookie, ...SAME } })).json().key;
  setBillingProfile({
    ...getBillingProfile(),
    tradeName: 'Marca',
    companyName: ' Titular de Prueba ',
    taxId: '12345678Z',
    address: 'Calle Falsa 1',
    email: 'facturas@secreto.test',
    phone: '600000000',
    iban: 'ES0000000000000000000000',
    accountHolder: 'Titular de la Cuenta',
    bankName: 'Banco Secreto',
  });
});
afterAll(async () => {
  await app.close();
  closeDb();
});

const pedir = (clave?: string) => app.inject({ method: 'GET', url: '/api/portal/emisor', headers: clave ? { authorization: `Bearer ${clave}` } : {} });

it('devuelve exactamente titular, NIF y domicilio: nada más del perfil de facturación', async () => {
  const r = await pedir(skp);
  expect(r.statusCode).toBe(200);
  expect(r.json()).toStrictEqual({ titular: 'Titular de Prueba', nif: '12345678Z', domicilio: 'Calle Falsa 1' });
  expect(r.headers['cache-control']).toBe('no-store');
});

it('solo con la clave del portal', async () => {
  expect((await pedir()).statusCode).toBe(401);
  expect((await pedir(sky)).statusCode).toBe(401);
});

it('cambiar el titular avisa si los documentos legales ya están publicados; otro dato o completarlo, no', async () => {
  const avisos = () => negocioAll("SELECT id FROM alerts WHERE type = 'legal_emisor'").length;
  const cambiar = async (payload: object) =>
    expect((await app.inject({ method: 'PUT', url: '/api/billing/profile', payload, headers: { authorization: `Bearer ${sky}` } })).statusCode).toBe(200);
  await cambiar({ address: 'Calle Falsa 2' });
  expect(avisos()).toBe(0); // sin documentos publicados
  setSetting('legal_documentos', JSON.stringify(Object.fromEntries(['encargo', 'dominios'].map((d) => [d, { version: '1.0', url: 'https://x.test/a' }]))));
  await cambiar({ phone: '611111111' });
  expect(avisos()).toBe(0);
  await cambiar({ address: 'Calle Falsa 3' });
  expect(avisos()).toBe(1);
});
