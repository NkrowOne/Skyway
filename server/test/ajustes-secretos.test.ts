/**
 * Las claves que se guardan en Ajustes (GitHub y Telegram): cifradas en la
 * base de datos, legibles solo para quien las usa, y convertidas al arrancar
 * si las guardó una versión anterior.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AJUSTES_SECRETOS, guardarSecreto, leerSecreto, prepararSecretos } from '../src/ajustessecretos';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { config } from '../src/config';
import { closeDb, createUser, getSetting, initDb, insertApiToken, negocioAll, setSetting } from '../src/db';
import { channelsConfigured } from '../src/notify';
import { hashPassword, randomToken } from '../src/util';

const GITHUB = 'ghp_secretoDePrueba0123456789';
const TELEGRAM = '123456:secreto-de-telegram';
let app: FastifyInstance;
let headers: Record<string, string>;

const enLaBase = () => JSON.stringify(negocioAll('SELECT key, value FROM settings'));

beforeAll(async () => {
  initDb();
  app = buildApp();
  await app.ready();
  const admin = createUser('admin-secretos@ejemplo.com', hashPassword('secreta'), 'admin');
  const token = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'prueba', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${token}` };
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  for (const a of AJUSTES_SECRETOS) setSetting(a, null);
});

describe('claves guardadas en Ajustes', () => {
  it('se guardan cifradas, se leen en claro solo por dentro y la API dice si están puestas', async () => {
    const r = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers,
      payload: { githubToken: GITHUB, alertTelegramToken: TELEGRAM, alertTelegramChat: '42' },
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(enLaBase()).not.toContain(GITHUB);
    expect(enLaBase()).not.toContain(TELEGRAM);
    expect(leerSecreto('githubToken')).toBe(GITHUB);
    expect(leerSecreto('alertTelegramToken')).toBe(TELEGRAM);
    expect(channelsConfigured()).toContain('telegram');
    const g = await app.inject({ method: 'GET', url: '/api/settings', headers });
    expect(g.json().settings).toMatchObject({ hasGithubToken: true, hasTelegramToken: true });
    expect(g.body).not.toContain(GITHUB);
    expect(g.body).not.toContain(TELEGRAM);
  });

  it('una clave vacía la borra, y no enviarla la conserva', async () => {
    guardarSecreto('githubToken', GITHUB);
    guardarSecreto('alertTelegramToken', TELEGRAM);
    await app.inject({ method: 'PUT', url: '/api/settings', headers, payload: { alertTelegramToken: '' } });
    expect(getSetting('alertTelegramToken')).toBeNull();
    expect(leerSecreto('githubToken')).toBe(GITHUB);
    await app.inject({ method: 'DELETE', url: '/api/settings/github', headers });
    expect(getSetting('githubToken')).toBeNull();
  });

  it('al arrancar cifra lo guardado en claro, una sola vez', () => {
    setSetting('githubToken', GITHUB);
    expect(leerSecreto('githubToken')).toBe(GITHUB);
    expect(prepararSecretos()).toEqual([]);
    const cifrado = getSetting('githubToken');
    expect(enLaBase()).not.toContain(GITHUB);
    expect(leerSecreto('githubToken')).toBe(GITHUB);
    expect(prepararSecretos()).toEqual([]);
    expect(getSetting('githubToken')).toBe(cifrado);
  });

  it('sin el fichero de la clave no se usa ni se borra: se avisa al arrancar', () => {
    guardarSecreto('githubToken', GITHUB);
    const cifrado = getSetting('githubToken');
    const fichero = path.join(config.dataDir, 'registrador-secrets.key');
    const clave = fs.readFileSync(fichero);
    fs.rmSync(fichero);
    try {
      expect(prepararSecretos()).toEqual(['githubToken']);
      expect(leerSecreto('githubToken')).toBeNull();
      expect(getSetting('githubToken')).toBe(cifrado);
    } finally {
      fs.writeFileSync(fichero, clave, { mode: 0o600 });
    }
    expect(leerSecreto('githubToken')).toBe(GITHUB);
  });
});
