/** El código al entrar en el panel con contraseña: a quién se le pide, por dónde llega y qué equipo se recuerda. */
import { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrandMail } from '../src/brandmail';

const correos: BrandMail[] = [];
vi.mock('../src/brandmail', async (original) => ({
  ...(await original<typeof import('../src/brandmail')>()),
  canSendMail: () => true,
  sendBrandMail: async (m: BrandMail) => {
    correos.push(m);
    return { ok: true };
  },
}));

import { guardarSecreto } from '../src/ajustessecretos';
import { buildApp } from '../src/app';
import { clearLoginFailures } from '../src/auth';
import { closeDb, createUser, createWorkspaceRow, getUser, initDb, negocioRun, updateUserPassword } from '../src/db';
import { UserRow } from '../src/types';
import { hashPassword } from '../src/util';
import { guardarAjustesSms } from '../src/verificacionmovil';

const CLAVE = 'contrasena-larga';
let app: FastifyInstance;
let ana: UserRow;
let ws: string;
let n = 0;
const sms: string[] = [];

const ajustes = (exigirCodigo: boolean): void => guardarAjustesSms({ activo: true, usuario: 'prueba@ejemplo.com', remitente: '34600000000', exigirCodigo });
const verificar = (): void => void negocioRun('INSERT OR REPLACE INTO sms_moviles (workspace_id, numero, verificado_at, user_id) VALUES (?, ?, ?, ?)', ws, '34612345678', Date.now(), ana.id);

interface Codigo {
  solicitud: string;
  canal: string;
  destino: string;
}
async function post(ruta: string, payload: object, cookies: Record<string, string> = {}) {
  const r = await app.inject({ method: 'POST', url: `/api/auth/${ruta}`, payload, cookies });
  const puestas = Object.fromEntries(r.cookies.map((c) => [c.name, c.value]));
  return { estado: r.statusCode, json: r.json() as { codigo?: Codigo; user?: { email: string }; code?: string }, sesion: puestas.skyway_token, equipo: puestas.skyway_equipo };
}
const entrar = (cookies = {}, email = ana.email, password = CLAVE) => post('login', { email, password }, cookies);
const delSms = (): string => /\b(\d{6})\b/.exec(sms.at(-1)!)![1];
const delCorreo = (): string => correos.at(-1)!.details![0].value;

beforeAll(async () => {
  initDb();
  createUser('admin@example.com', hashPassword(CLAVE), 'admin');
  guardarSecreto('sms.labsmobileToken', 'token-de-prueba');
  app = await buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
});
beforeEach(() => {
  n += 1;
  correos.length = 0;
  sms.length = 0;
  clearLoginFailures('127.0.0.1');
  ws = createWorkspaceRow(`Bar ${n}`).id;
  ana = createUser(`ana${n}@example.com`, hashPassword(CLAVE), 'owner', ws);
  ajustes(true);
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    sms.push((JSON.parse(String(init.body)) as { message: string }).message);
    return new Response(JSON.stringify({ code: '0' }), { status: 200 });
  });
});

describe('a quién se le pide', () => {
  it('apagado, se entra como siempre', async () => {
    ajustes(false);
    const r = await entrar();
    expect(r.estado).toBe(200);
    expect(r.sesion).toBeTruthy();
    expect(r.json.codigo).toBeUndefined();
    expect(correos).toHaveLength(0);
  });

  it('a la administración, no', async () => {
    expect((await entrar({}, 'admin@example.com')).sesion).toBeTruthy();
  });

  it('con la contraseña mal, ni código ni pista', async () => {
    const r = await entrar({}, ana.email, 'otra-contrasena');
    expect(r.estado).toBe(401);
    expect(correos.length + sms.length).toBe(0);
  });
});

describe('el código', () => {
  it('por correo sin móvil verificado; no hay sesión hasta escribirlo', async () => {
    const r = await entrar();
    expect(r.sesion).toBeUndefined();
    expect(r.json.user).toBeUndefined();
    expect(r.json.codigo).toMatchObject({ canal: 'correo' });
    expect(sms).toHaveLength(0);
    const mal = await post('login/codigo', { solicitud: r.json.codigo!.solicitud, codigo: delCorreo() === '000000' ? '111111' : '000000' });
    expect(mal).toMatchObject({ estado: 400, json: { code: 'codigo_incorrecto' } });
    expect(mal.sesion).toBeUndefined();
    const bien = await post('login/codigo', { solicitud: r.json.codigo!.solicitud, codigo: delCorreo() });
    expect(bien.json.user?.email).toBe(ana.email);
    expect(bien.sesion).toBeTruthy();
    expect(bien.equipo).toBeUndefined();
    // Un solo uso.
    expect((await post('login/codigo', { solicitud: r.json.codigo!.solicitud, codigo: delCorreo() })).estado).toBe(409);
  });

  it('por SMS con el móvil verificado, y nada al correo', async () => {
    verificar();
    const r = await entrar();
    expect(r.json.codigo).toMatchObject({ canal: 'sms', destino: '612 ••• •••' });
    expect(correos).toHaveLength(0);
    expect((await post('login/codigo', { solicitud: r.json.codigo!.solicitud, codigo: delSms() })).sesion).toBeTruthy();
  });

  it('volver a escribir la contraseña no gasta otro SMS', async () => {
    verificar();
    await entrar();
    const r = await entrar();
    expect(sms).toHaveLength(1);
    expect((await post('login/codigo', { solicitud: r.json.codigo!.solicitud, codigo: delSms() })).sesion).toBeTruthy();
  });

  it('la solicitud no se falsifica, no vale como sesión y cae al cambiar la contraseña', async () => {
    const { solicitud } = (await entrar()).json.codigo!;
    const codigo = delCorreo();
    const [, ...resto] = solicitud.split('.');
    const otro = createUser(`otro${n}@example.com`, hashPassword(CLAVE), 'owner', ws);
    expect((await post('login/codigo', { solicitud: [otro.id, ...resto].join('.'), codigo })).estado).toBe(401);
    expect((await post('login/reenviar', { solicitud: 'x' })).estado).toBe(401);
    const yo = await app.inject({ method: 'GET', url: '/api/auth/me', cookies: { skyway_token: solicitud } });
    expect(yo.json()).toMatchObject({ user: null });
    updateUserPassword(ana.id, hashPassword('otra-contrasena'));
    expect((await post('login/codigo', { solicitud, codigo })).json.code).toBe('acceso_caducado');
  });

  it('reenviar espera un minuto y deja sin valor el anterior', async () => {
    const { solicitud } = (await entrar()).json.codigo!;
    const primero = delCorreo();
    expect((await post('login/reenviar', { solicitud })).estado).toBe(429);
    negocioRun('UPDATE codigos_seguridad SET enviado_at = enviado_at - 60001 WHERE user_id = ?', ana.id);
    const r = await post('login/reenviar', { solicitud });
    expect(r.estado).toBe(200);
    if (primero !== delCorreo()) expect((await post('login/codigo', { solicitud, codigo: primero })).estado).toBe(400);
    expect((await post('login/codigo', { solicitud: r.json.codigo!.solicitud, codigo: delCorreo() })).sesion).toBeTruthy();
  });
});

describe('equipos recordados', () => {
  const recordado = async (): Promise<{ sesion: string; equipo: string }> => {
    const r = await entrar();
    const canal = r.json.codigo!.canal;
    const e = await post('login/codigo', { solicitud: r.json.codigo!.solicitud, codigo: canal === 'sms' ? delSms() : delCorreo(), recordar: true });
    expect(e.equipo).toBeTruthy();
    return { sesion: e.sesion!, equipo: e.equipo! };
  };

  it('30 días sin código, solo en ese equipo y para esa persona', async () => {
    const { equipo } = await recordado();
    expect((await entrar({ skyway_equipo: equipo })).sesion).toBeTruthy();
    expect((await entrar()).sesion).toBeUndefined();
    const otro = createUser(`eva${n}@example.com`, hashPassword(CLAVE), 'owner', ws);
    expect((await entrar({ skyway_equipo: equipo }, otro.email)).sesion).toBeUndefined();
    negocioRun('UPDATE equipos_recordados SET creado_at = creado_at - ?', 30 * 86_400_000);
    expect((await entrar({ skyway_equipo: equipo })).sesion).toBeUndefined();
  });

  it('se olvida al cambiar la contraseña y con «Olvidar todos»', async () => {
    const uno = await recordado();
    updateUserPassword(ana.id, getUser(ana.id)!.password_hash);
    expect((await entrar({ skyway_equipo: uno.equipo })).sesion).toBeUndefined();
    negocioRun('DELETE FROM codigos_seguridad');
    const dos = await recordado();
    const cabeceras = { cookies: { skyway_token: dos.sesion }, headers: { 'sec-fetch-site': 'same-origin' } };
    expect((await app.inject({ method: 'GET', url: '/api/auth/equipos', ...cabeceras })).json()).toEqual({ total: 1 });
    expect((await app.inject({ method: 'DELETE', url: '/api/auth/equipos', ...cabeceras })).statusCode).toBe(200);
    expect((await entrar({ skyway_equipo: dos.equipo })).sesion).toBeUndefined();
  });

  it('recordado con un código del correo, no basta cuando ya tiene el móvil verificado', async () => {
    const { equipo } = await recordado();
    verificar();
    const r = await entrar({ skyway_equipo: equipo });
    expect(r.sesion).toBeUndefined();
    expect(r.json.codigo?.canal).toBe('sms');
  });
});
