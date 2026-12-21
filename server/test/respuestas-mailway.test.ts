/**
 * Buzón de respuestas en un paso: Skyway crea la contraseña de aplicación en
 * Mailway, la guarda cifrada y no la enseña; solo con la sesión del navegador
 * (nunca con un token `sky_` ni con la clave `skg_`), y revoca la anterior.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, getSetting, getUserByEmail, initDb, insertApiToken, listAudit } from '../src/db';
import { RUTAS_GESTION } from '../src/gestionauth';
import { contrasenaMailwayDeRespuestas, vistaAjustesRespuestas } from '../src/respuestascorreo';
import { randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let adminCookie = '';
let skyToken = '';
const admin = () => ({ cookie: adminCookie, ...SAME_ORIGIN });

async function call(method: 'POST' | 'PUT' | 'PATCH', url: string, headers: Record<string, string>, body: unknown) {
  const r = await app.inject({ method, url, headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  return { status: r.statusCode, body: r.body, json: r.json() as Record<string, any> };
}

beforeAll(async () => {
  initDb();
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  app = buildApp();
  await app.ready();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: SAME_ORIGIN });
  expect(setup.statusCode, setup.body).toBe(200);
  adminCookie = String(setup.headers['set-cookie']).split(';')[0];
  expect((await call('PUT', '/api/mailway/config', admin(), { baseUrl: MW_BASE, token: MW_TOKEN })).status).toBe(200);
  skyToken = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: getUserByEmail('admin@example.com')!.id, name: 'pruebas', token_hash: hashApiToken(skyToken), prefix: skyToken.slice(0, 12), expires_at: null });
  mw.clients.push({ id: 'cli_nubimio', name: 'Nubimio', slug: 'nubimio', externalRef: null, suspended: false, planId: 'pln_1' });
  mw.domains.push({ id: 'dom_nubimio', clientId: 'cli_nubimio', domain: 'nubimio.test', status: 'active', ownershipVerifiedAt: 1 });
  mw.mailboxes.push({ id: 'mbx_resp', domainId: 'dom_nubimio', domain: 'nubimio.test', localPart: 'respuestas', email: 'respuestas@nubimio.test', displayName: '', quotaMb: 1024, status: 'active', usedBytes: 0 });
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('conectar el buzón de respuestas con Mailway', () => {
  it('con token sky_ o sin sesión no se puede, y la clave de gestión no la abre', async () => {
    const r = await call('POST', '/api/registrador/respuestas/conectar', { authorization: `Bearer ${skyToken}` }, { buzon: 'respuestas@nubimio.test' });
    expect(r.status).toBe(403);
    expect(RUTAS_GESTION.has('POST /api/registrador/respuestas/conectar')).toBe(false);
    expect(mw.appPasswords.filter((a) => a.mailboxId === 'mbx_resp')).toHaveLength(0);
  });

  it('un buzón que no existe es 404', async () => {
    const r = await call('POST', '/api/registrador/respuestas/conectar', admin(), { buzon: 'nadie@nubimio.test' });
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('mailbox_not_found');
  });

  it('crea la contraseña en Mailway, la guarda cifrada y no la devuelve ni la anota', async () => {
    const r = await call('POST', '/api/registrador/respuestas/conectar', admin(), { buzon: 'Respuestas@nubimio.test' });
    expect(r.status, r.body).toBe(200);
    const creada = mw.appPasswords.find((a) => a.mailboxId === 'mbx_resp' && !a.revokedAt)!;
    expect(creada.name).toBe('Skyway: lectura de respuestas');
    const secreto = `ContraseñaDeAplicacion-Secreta-${creada.id}`;
    expect(r.body).not.toContain(secreto);
    expect(r.json.ajustes.respuestas).toEqual({
      configurado: true,
      sessionUrl: 'https://mail.example.com/.well-known/jmap',
      usuario: 'respuestas@nubimio.test',
      buzon: 'respuestas@nubimio.test',
    });
    expect(getSetting('respuestas.clave')).not.toContain(secreto);
    expect(JSON.stringify(listAudit({ limit: 50 }))).not.toContain(secreto);
    expect(listAudit({ limit: 50 }).some((e) => e.action === 'respuestas_conectadas')).toBe(true);
    expect(contrasenaMailwayDeRespuestas()).toEqual({ mailboxId: 'mbx_resp', appPasswordId: creada.id });
  });

  it('conectar otra vez revoca la contraseña anterior', async () => {
    const anterior = contrasenaMailwayDeRespuestas()!;
    const r = await call('POST', '/api/registrador/respuestas/conectar', admin(), { buzon: 'respuestas@nubimio.test' });
    expect(r.status, r.body).toBe(200);
    expect(mw.appPasswords.find((a) => a.id === anterior.appPasswordId)!.revokedAt).not.toBeNull();
    expect(contrasenaMailwayDeRespuestas()!.appPasswordId).not.toBe(anterior.appPasswordId);
    expect(mw.appPasswords.filter((a) => a.mailboxId === 'mbx_resp' && !a.revokedAt)).toHaveLength(1);
  });

  it('poner una contraseña a mano olvida la creada por Skyway; guardar sin clave la conserva', async () => {
    const base = { sessionUrl: 'https://mail.example.com/.well-known/jmap', usuario: 'respuestas@nubimio.test', buzon: 'respuestas@nubimio.test' };
    expect((await call('PATCH', '/api/registrador/ajustes', admin(), { respuestas: base })).status).toBe(200);
    expect(contrasenaMailwayDeRespuestas()).not.toBeNull();
    expect((await call('PATCH', '/api/registrador/ajustes', admin(), { respuestas: { ...base, clave: 'otra-clave-larga' } })).status).toBe(200);
    expect(contrasenaMailwayDeRespuestas()).toBeNull();
    expect(vistaAjustesRespuestas().configurado).toBe(true);
  });
});
