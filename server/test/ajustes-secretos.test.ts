/**
 * Las claves que se guardan en Ajustes (GitHub y Telegram): cifradas en la
 * base de datos, legibles solo para quien las usa, y convertidas al arrancar
 * si las guardó una versión anterior.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AJUSTES_SECRETOS, AjusteSecreto, guardarSecreto, leerSecreto, prepararSecretos } from '../src/ajustessecretos';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { avisarSecretosIlegibles } from '../src/avisosecretos';
import { tokenCloudflareGuardado } from '../src/cloudflareconfig';
import { getSmtpSettings, getStripeKeyMode, getStripeSecretKey } from '../src/company';
import { config } from '../src/config';
import { closeDb, createUser, getSetting, initDb, insertApiToken, negocioAll, setSetting } from '../src/db';
import { clearGithubApp, githubAppConfig } from '../src/github/app';
import { readMailwayConfig } from '../src/mailway';
import { guardarConfigMailway } from '../src/mailwayconfig';
import { channelsConfigured } from '../src/notify';
import { cifrarSecreto } from '../src/registrador';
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
  it('las de la aplicación de GitHub se leen igual en claro y cifradas', () => {
    const claves = { githubAppPrivateKey: '-----BEGIN RSA PRIVATE KEY-----\nPRUEBA\n', githubAppClientSecret: 'cliente-prueba', githubAppWebhookSecret: 'webhook-prueba' };
    setSetting('githubAppId', '1');
    setSetting('githubAppSlug', 'aplicacion-prueba');
    const leidas = () => {
      const c = githubAppConfig();
      return c && { githubAppPrivateKey: c.privateKey, githubAppClientSecret: c.clientSecret, githubAppWebhookSecret: c.webhookSecret };
    };
    for (const [a, v] of Object.entries(claves)) setSetting(a, v);
    expect(leidas()).toEqual(claves);
    for (const [a, v] of Object.entries(claves)) setSetting(a, cifrarSecreto(v));
    expect(enLaBase()).not.toContain('PRUEBA');
    expect(leidas()).toEqual(claves);
    clearGithubApp();
  });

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

describe('claves de cobro, correo, Mailway y Cloudflare', () => {
  const VALOR: Record<AjusteSecreto, string> = {
    githubToken: GITHUB,
    alertTelegramToken: TELEGRAM,
    stripeSecretKey: 'sk_test_secretoDePrueba',
    stripeWebhookSecret: 'whsec_secretoDePrueba',
    smtpPass: 'contraseña-del-correo',
    'mailway.token': 'mwt_0123abcd_secretoDePrueba',
    'mailway.traefikToken': 'traefik-secreto-de-prueba',
    'cloudflare.token': 'TokenDeCloudflareDePrueba0123456789',
    'ai.geminiApiKey': 'clave-de-gemini-de-prueba',
    'ai.anthropicApiKey': 'sk-ant-secretoDePrueba',
    'ai.openaiApiKey': 'sk-secretoDePruebaDeOpenAI',
    'listaRobinson.claveAcceso': 'AKIACLAVEDEPRUEBA0001',
    'listaRobinson.secreto': 'secretoDePruebaDeLaListaRobinson/0123456',
  };
  const conCorreo = () => {
    setSetting('smtpHost', 'smtp.ejemplo.com');
    setSetting('smtpFrom', 'facturas@ejemplo.com');
  };
  const sinClave = async (fn: () => Promise<void> | void) => {
    const fichero = path.join(config.dataDir, 'registrador-secrets.key');
    const clave = fs.readFileSync(fichero);
    fs.rmSync(fichero);
    try {
      await fn();
    } finally {
      fs.writeFileSync(fichero, clave, { mode: 0o600 });
    }
  };

  it.each(AJUSTES_SECRETOS)('al arrancar cifra %s guardado por una versión anterior, y se sigue leyendo', (ajuste) => {
    setSetting(ajuste, VALOR[ajuste]);
    expect(leerSecreto(ajuste)).toBe(VALOR[ajuste]);
    expect(prepararSecretos()).toEqual([]);
    expect(getSetting(ajuste)).toMatch(/^v1\./);
    expect(enLaBase()).not.toContain(VALOR[ajuste]);
    expect(leerSecreto(ajuste)).toBe(VALOR[ajuste]);
  });

  it('Contabilidad las guarda cifradas y dice si la clave de Stripe es de pruebas, sin enseñarla', async () => {
    conCorreo();
    const payload = { stripeSecretKey: VALOR.stripeSecretKey, stripeWebhookSecret: VALOR.stripeWebhookSecret, smtpPass: VALOR.smtpPass };
    const r = await app.inject({ method: 'PUT', url: '/api/billing/profile', headers, payload });
    expect(r.statusCode, r.body).toBe(200);
    for (const v of Object.values(payload)) expect(enLaBase()).not.toContain(v);
    expect(getStripeSecretKey()).toBe(VALOR.stripeSecretKey);
    expect(getSmtpSettings()?.pass).toBe(VALOR.smtpPass);
    const g = await app.inject({ method: 'GET', url: '/api/billing/profile', headers });
    expect(g.json().stripe).toMatchObject({ hasSecretKey: true, hasWebhookSecret: true, secretKeyMode: 'test' });
    expect(g.json().smtp).toMatchObject({ configured: true, hasPassword: true });
    for (const v of Object.values(payload)) expect(g.body).not.toContain(v);
  });

  it.each([
    ['rk_test_x', 'test'],
    ['sk_live_x', 'live'],
    ['rk_live_x', 'live'],
    ['otra', 'unknown'],
    [null, null],
  ])('el modo de la clave %s es %s', (clave, modo) => {
    guardarSecreto('stripeSecretKey', clave);
    expect(getStripeKeyMode()).toBe(modo);
  });

  it('si no se pueden descifrar, no se cobra ni se envía, no se tocan y se avisa', async () => {
    conCorreo();
    for (const a of AJUSTES_SECRETOS) guardarSecreto(a, VALOR[a]);
    const antes = AJUSTES_SECRETOS.map((a) => getSetting(a));
    await sinClave(async () => {
      expect(getStripeSecretKey()).toBeNull();
      expect(getSmtpSettings()).toBeNull();
      expect(readMailwayConfig().token).toBeNull();
      expect(tokenCloudflareGuardado()).toBeNull();
      const w = await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'stripe-signature': 't=1,v1=00' }, payload: { type: 'checkout.session.completed' } });
      expect(w.statusCode).toBe(400);
      // El formulario conserva el servidor: guardarlo no debe borrarlo.
      const g = await app.inject({ method: 'GET', url: '/api/billing/profile', headers });
      expect(g.json().smtp).toMatchObject({ configured: false, host: 'smtp.ejemplo.com', hasPassword: false });

      const ilegibles = prepararSecretos();
      expect(ilegibles).toEqual(AJUSTES_SECRETOS);
      avisarSecretosIlegibles(ilegibles);
      avisarSecretosIlegibles(ilegibles);
    });
    expect(AJUSTES_SECRETOS.map((a) => getSetting(a))).toEqual(antes);
    const avisos = negocioAll("SELECT message FROM alerts WHERE type = 'secret_unreadable'") as { message: string }[];
    expect(avisos).toHaveLength(1);
    expect(avisos[0].message).toContain('la clave secreta de Stripe');
    expect(avisos[0].message).toContain('la contraseña del correo saliente');
    expect(getStripeSecretKey()).toBe(VALOR.stripeSecretKey);
  });

  it('quitar el token de Mailway funciona aunque no se pueda descifrar', async () => {
    guardarSecreto('mailway.token', VALOR['mailway.token']);
    await sinClave(() => {
      const { cambios } = guardarConfigMailway({ token: '' }, () => {});
      expect(cambios).toContain('token de gestión (eliminado)');
      expect(getSetting('mailway.token')).toBeNull();
    });
  });
});
