import type { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { jwtSecret } from '../src/auth';
import { closeDb, createUser, initDb } from '../src/db';
import { hashPassword } from '../src/util';

const credenciales = { email: 'sesiones@example.test', password: 'contraseña-segura-1' };
const origen = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let userId: string;

beforeAll(async () => {
  initDb();
  userId = createUser(credenciales.email, hashPassword(credenciales.password), 'admin').id;
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
});

async function entrar(): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: origen, payload: credenciales });
  expect(r.statusCode, r.body).toBe(200);
  return String(r.headers['set-cookie']).split(';')[0];
}
async function quien(cookie: string): Promise<string | null> {
  const r = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { ...origen, cookie } });
  return r.json().user?.id ?? null;
}
async function salir(cookie: string): Promise<void> {
  const r = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { ...origen, cookie }, payload: {} });
  expect(r.statusCode, r.body).toBe(200);
  expect(String(r.headers['set-cookie'])).toContain('skyway_token=;');
}

describe('ciclo de vida de una sesión del navegador', () => {
  it('cierra una sesión concreta y mantiene la otra, incluso tras volver a abrir la BD', async () => {
    const [primera, segunda] = await Promise.all([entrar(), entrar()]);
    expect(primera).not.toBe(segunda);
    expect(await quien(primera)).toBe(userId);
    expect(await quien(segunda)).toBe(userId);
    await salir(primera);
    expect(await quien(primera)).toBeNull();
    expect(await quien(segunda)).toBe(userId);
    await salir(primera); // repetir la salida no afecta a la otra sesión
    await app.close();
    closeDb();
    initDb();
    app = buildApp();
    await app.ready();
    expect(await quien(primera)).toBeNull();
    expect(await quien(segunda)).toBe(userId);
  });

  it('admite una sesión anterior a la actualización y permite cerrarla', async () => {
    const antigua = `skyway_token=${jwt.sign({ sub: userId, epoch: 0 }, jwtSecret(), { expiresIn: '30d', algorithm: 'HS256' })}`;
    expect(await quien(antigua)).toBe(userId);
    await salir(antigua);
    expect(await quien(antigua)).toBeNull();
    expect(await quien(await entrar())).toBe(userId);
  });
});
