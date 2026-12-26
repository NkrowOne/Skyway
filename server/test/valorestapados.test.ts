import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { hashApiToken, signToken } from '../src/auth';
import { closeDb, createProject, createService, createUser, getEnv, getProjectVars, initDb, insertApiToken, setEnv, setProjectVars, updateService } from '../src/db';
import { hashPassword, randomToken } from '../src/util';

/** Las variables que lee un token: los secretos, tapados; y devolverlos tapados no los borra. */

let app: FastifyInstance;
let cookie = '';
let token = '';
let proyecto = '';
let servicio = '';

const GUARDADAS = {
  NODE_ENV: 'production', PORT: '3000', MODELO: 'claude-haiku-5-5', DEBUG: 'false', PUBLIC_API: 'https://api.nubimio.test',
  DATABASE_URL: '${{db.DATABASE_URL}}', ORIGEN: '${{db.POSTGRES_PASSWORD}}',
  // Referencia de una referencia: ninguna de las dos se llama como un secreto.
  API_URL: '${{db.DB_HOST}}', DB_PW: 'melocoton', LLAVE: 'ciruela', CODIGO: '7788',
  ADMIN_PASSWORD: 'manzana', PIN: '1234', SMTP_USER: 'ana', AVISOS: 'https://hooks.test/T0/B0/xyz', CONEXION: 'postgres://ana:abc@db:5432/x', RARO: 'Zx9_kP2qLm81',
};
const SECRETOS = ['manzana', 'melocoton', 'ciruela', '7788', '1234', 'xyz', 'ana:abc', 'Zx9_kP2qLm81', 'clave-de-la-base', 'compartida-secreta'];

async function pedir(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: object, sesion = false) {
  const headers: Record<string, string> = sesion ? { cookie, 'sec-fetch-site': 'same-origin' } : { authorization: `Bearer ${token}` };
  const r = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  return { status: r.statusCode, json: r.json(), raw: r.body };
}
const sinSecretos = (texto: string) => SECRETOS.forEach((s) => expect(texto, s).not.toContain(s));

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  cookie = `skyway_token=${signToken(admin.id)}`;
  token = `sky_${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'agentes', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  proyecto = createProject('Tienda', 'tienda').id;
  servicio = createService(proyecto, 'web', 'web', 'git', { webhookSecret: 'secreto-del-webhook', buildArgs: { NPM: 'x' } } as never).id;
  const db = createService(proyecto, 'db', 'db', 'database', { template: 'postgres' } as never).id;
  setEnv(db, { POSTGRES_PASSWORD: 'clave-de-la-base', DB_HOST: '${{shared.STRIPE_KEY}}', DATABASE_URL: 'postgres://x:clave-de-la-base@db:5432/x' });
  app = buildApp();
  await app.ready();
});
beforeEach(() => {
  setEnv(servicio, GUARDADAS);
  setProjectVars(proyecto, { STRIPE_KEY: 'compartida-secreta', REGION: 'eu' });
});
afterAll(async () => {
  await app.close();
  closeDb();
});

it('un token ve qué variables hay y lo inofensivo, nunca un secreto', async () => {
  const r = await pedir('GET', `/api/services/${servicio}/env`);
  expect(r.status, r.raw).toBe(200);
  sinSecretos(r.raw);
  expect(r.json.vars).toEqual({
    ...GUARDADAS, DB_PW: '•••', LLAVE: '•••', CODIGO: '•••', ADMIN_PASSWORD: '•••', PIN: '•••', SMTP_USER: '•••', AVISOS: '•••', CONEXION: '•••', RARO: '•••',
  });
  expect(r.json.resolved).toMatchObject({ NODE_ENV: 'production', DATABASE_URL: '•••', ORIGEN: '•••', API_URL: '•••', STRIPE_KEY: '•••', REGION: 'eu' });
  sinSecretos((await pedir('PATCH', `/api/services/${servicio}/env`, { set: { DEBUG: 'true' } })).raw);
  const compartidas = await pedir('GET', `/api/projects/${proyecto}/vars`);
  expect(compartidas.json.vars).toEqual({ STRIPE_KEY: '•••', REGION: 'eu' });
  sinSecretos((await pedir('PATCH', `/api/projects/${proyecto}/vars`, { set: { REGION: 'us' } })).raw);
});

it('con la sesión del navegador se ven enteras', async () => {
  const r = await pedir('GET', `/api/services/${servicio}/env`, undefined, true);
  expect(r.json.vars).toEqual(GUARDADAS);
  expect(r.json.resolved.ORIGEN).toBe('clave-de-la-base');
  expect((await pedir('GET', `/api/projects/${proyecto}/vars`, undefined, true)).json.vars.STRIPE_KEY).toBe('compartida-secreta');
});

it('lo que vuelve tapado conserva su valor, con PUT y con PATCH', async () => {
  const { vars } = (await pedir('GET', `/api/services/${servicio}/env`)).json;
  expect((await pedir('PUT', `/api/services/${servicio}/env`, { vars: { ...vars, DEBUG: 'true' } })).status).toBe(200);
  expect(getEnv(servicio)).toEqual({ ...GUARDADAS, DEBUG: 'true' });
  expect((await pedir('PATCH', `/api/services/${servicio}/env`, { set: { ADMIN_PASSWORD: '•••' } })).status).toBe(200);
  expect(getEnv(servicio).ADMIN_PASSWORD).toBe('manzana');
  const compartidas = (await pedir('GET', `/api/projects/${proyecto}/vars`)).json.vars;
  await pedir('PUT', `/api/projects/${proyecto}/vars`, { vars: compartidas });
  expect(getProjectVars(proyecto)).toEqual({ STRIPE_KEY: 'compartida-secreta', REGION: 'eu' });
});

it('el secreto del webhook, que lanza despliegues, solo sale con la sesión', async () => {
  const url = `/api/services/${servicio}`;
  const r = await pedir('GET', url);
  expect(r.status, r.raw).toBe(200);
  expect(r.raw).not.toContain('secreto-del-webhook');
  expect(r.json.service.config.buildArgs).toEqual({ NPM: '•••' });
  expect((await pedir('PATCH', url, { name: 'web2' })).raw).not.toContain('secreto-del-webhook');
  expect((await pedir('GET', url, undefined, true)).json.service.config.webhookSecret).toBe('secreto-del-webhook');
});

it('no guarda «•••» como valor de una variable que no existe', async () => {
  for (const [metodo, cuerpo] of [['PUT', { vars: { NUEVA: '•••' } }], ['PATCH', { set: { NUEVA: '•••' } }]] as const) {
    for (const url of [`/api/services/${servicio}/env`, `/api/projects/${proyecto}/vars`]) {
      expect((await pedir(metodo, url, cuerpo)).json.code, `${metodo} ${url}`).toBe('masked_value');
    }
  }
  expect(getEnv(servicio)).toEqual(GUARDADAS);
});

it('el plan de un cambio de dominio tampoco los enseña', async () => {
  updateService(servicio, 'web', { domains: ['tienda.test'] } as never);
  setEnv(servicio, { WEB_URL: 'https://tienda.test', AVISOS: 'https://tienda.test/hooks/abretesesamo' });
  const cuerpo = { fromDomain: 'tienda.test', toDomain: 'nueva.test', soloWeb: true };
  const url = `/api/projects/${proyecto}/domain-migrations/plan`;
  const deToken = await pedir('POST', url, cuerpo);
  expect(deToken.status, deToken.raw).toBe(200);
  expect(deToken.raw).not.toContain('abretesesamo');
  const cambio = (r: typeof deToken, key: string) => r.json.variables.cambios.find((c: { key: string }) => c.key === key);
  expect(cambio(deToken, 'AVISOS')).toMatchObject({ antes: '•••', despues: '•••' });
  expect(cambio(deToken, 'WEB_URL')).toMatchObject({ antes: 'https://tienda.test', despues: 'https://nueva.test' });
  const deSesion = await pedir('POST', url, cuerpo, true);
  expect(cambio(deSesion, 'AVISOS').despues).toBe('https://nueva.test/hooks/abretesesamo');
  // La huella es la misma: lo que revisa un token es lo que se aplica.
  expect(deToken.json.expect).toBe(deSesion.json.expect);
});
