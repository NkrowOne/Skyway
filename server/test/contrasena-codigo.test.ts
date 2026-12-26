/** Restablecer la contraseña, la del panel y la de la tienda: con el móvil verificado, el enlace del correo no basta. */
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

import { aplicarAccesoTienda } from '../src/accesotienda';
import { guardarSecreto } from '../src/ajustessecretos';
import { buildApp } from '../src/app';
import { clearLoginFailures } from '../src/auth';
import { closeDb, createProject, createService, createUser, createWorkspaceRow, initDb, negocioRun, setEnv, setSetting } from '../src/db';
import { createPasswordLink } from '../src/passwordlinks';
import { SKYWAY_URL_SETTING } from '../src/sso';
import { ServiceConfig, UserRow } from '../src/types';
import { hashPassword } from '../src/util';
import { guardarAjustesSms } from '../src/verificacionmovil';

const NUEVA = 'contrasena-nueva';
let app: FastifyInstance;
let ana: UserRow;
let ws: string;
let n = 0;
let ip = 0;
let t = 0;
let labsmobile: 'bien' | 'caido' = 'bien';
const sms: string[] = [];

const ajustes = (exigirCodigo: boolean): void => guardarAjustesSms({ activo: true, usuario: 'prueba@ejemplo.com', remitente: '34600000000', exigirCodigo });
const verificar = (): void => void negocioRun('INSERT OR REPLACE INTO sms_moviles (workspace_id, numero, verificado_at, user_id) VALUES (?, ?, ?, ?)', ws, `346120000${String(n).padStart(2, '0')}`, Date.now(), ana.id);
const delSms = (): string => /\b(\d{6})\b/.exec(sms.at(-1)!)![1];
const otro = (codigo: string): string => (codigo === '000000' ? '111111' : '000000');
const pasaUnMinuto = (): void => void negocioRun('UPDATE codigos_seguridad SET enviado_at = enviado_at - 60001 WHERE user_id = ?', ana.id);

interface Respuesta {
  ok?: boolean;
  codigo?: { canal: string; destino: string };
  code?: string;
  necesario?: boolean;
  canal?: string;
  destino?: string;
  caduca?: number;
}

beforeAll(async () => {
  initDb();
  createUser('admin@example.com', hashPassword(NUEVA), 'admin');
  setSetting(SKYWAY_URL_SETTING, 'https://panel.example.com');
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
  ip += 1;
  correos.length = 0;
  sms.length = 0;
  labsmobile = 'bien';
  clearLoginFailures('127.0.0.1');
  ws = createWorkspaceRow(`Bar ${n}`).id;
  ana = createUser(`ana${n}@example.com`, hashPassword('contrasena-vieja'), 'owner', ws);
  ajustes(true);
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    if (labsmobile === 'caido') return new Response('', { status: 500 });
    sms.push((JSON.parse(String(init.body)) as { message: string }).message);
    return new Response(JSON.stringify({ code: '0' }), { status: 200 });
  });
});

describe('la contraseña del panel', () => {
  const enlace = (): string => new URL(createPasswordLink(ana, 'reset', null).url).searchParams.get('t')!;
  async function guardar(t: string, codigo?: string) {
    const r = await app.inject({ method: 'POST', url: `/api/auth/password-link/${t}`, payload: { password: NUEVA, codigo }, remoteAddress: `10.0.0.${ip}` });
    return { estado: r.statusCode, json: r.json() as Respuesta, sesion: r.cookies.some((c) => c.name === 'skyway_token') };
  }
  const entra = async (password: string): Promise<boolean> =>
    (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: ana.email, password } })).statusCode === 200;

  it('sin móvil verificado, o apagado, basta el enlace y no se inicia sesión', async () => {
    expect(await guardar(enlace())).toMatchObject({ estado: 200, json: { ok: true }, sesion: false });
    verificar();
    ajustes(false);
    expect(await guardar(enlace())).toMatchObject({ estado: 200, json: { ok: true }, sesion: false });
    expect(sms.length + correos.length).toBe(0);
  });

  it('con él, no cambia nada hasta escribir el código del SMS, y entonces inicia sesión', async () => {
    verificar();
    const t = enlace();
    const r = await guardar(t);
    expect(r.json).toMatchObject({ codigo: { canal: 'sms', destino: '612 ••• •••' } });
    expect(r.json.ok).toBeUndefined();
    expect(correos).toHaveLength(0);
    expect(sms[0]).toContain('cambiar tu contrasena del panel');
    expect(await guardar(t, otro(delSms()))).toMatchObject({ estado: 400, json: { code: 'codigo_incorrecto' }, sesion: false });
    expect(await entra(NUEVA)).toBe(false);
    expect(await guardar(t, delSms())).toMatchObject({ estado: 200, json: { ok: true }, sesion: true });
    expect(await entra(NUEVA)).toBe(true);
    // El enlace y el código, un solo uso.
    expect((await guardar(t, delSms())).estado).toBe(404);
  });

  it('repetir no gasta otro SMS hasta pasado un minuto, y el nuevo deja sin valor el anterior', async () => {
    verificar();
    const t = enlace();
    await guardar(t);
    await guardar(t);
    expect(sms).toHaveLength(1);
    const primero = delSms();
    pasaUnMinuto();
    await guardar(t);
    expect(sms).toHaveLength(2);
    if (primero !== delSms()) expect((await guardar(t, primero)).estado).toBe(400);
    expect((await guardar(t, delSms())).json.ok).toBe(true);
  });

  it('el código de entrar en el panel no sirve para cambiar la contraseña', async () => {
    verificar();
    const t = enlace();
    await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: ana.email, password: 'contrasena-vieja' } });
    expect(await guardar(t, delSms())).toMatchObject({ estado: 409, json: { code: 'codigo_caducado' } });
  });

  it('abrir el enlace no envía nada', async () => {
    verificar();
    const r = await app.inject({ method: 'GET', url: `/api/auth/password-link/${enlace()}`, remoteAddress: `10.0.0.${ip}` });
    expect(r.statusCode).toBe(200);
    expect(sms).toHaveLength(0);
  });

  it('si falla LabsMobile, el código va al correo; al llegar a un tope, no', async () => {
    verificar();
    labsmobile = 'caido';
    const t = enlace();
    expect((await guardar(t)).json.codigo?.canal).toBe('reserva');
    const codigo = correos.find((c) => c.kind === 'access_codigo')!;
    expect(codigo.paragraphs?.join(' ')).toContain('cambiar tu contraseña del panel');
    for (let i = 0; i < 6; i += 1) {
      pasaUnMinuto();
      await guardar(t);
    }
    pasaUnMinuto();
    expect(await guardar(t)).toMatchObject({ estado: 429, json: { code: 'codigo_tope' } });
    expect(await entra(NUEVA)).toBe(false);
  });
});

describe('la contraseña de la tienda', () => {
  function tienda(dueno = ana.email): { clave: string; servicio: string; proyecto: string } {
    const p = createProject(`Tienda ${n}`, `tienda-${(t += 1)}`, null, ws);
    const s = createService(p.id, 'tienda', 'tienda', 'image', { image: 'tienda' } as ServiceConfig);
    const env: Record<string, string> = { WORDPRESS_DB_HOST: 'base', OWNER_EMAIL: dueno };
    setEnv(s.id, env);
    expect(aplicarAccesoTienda(env, s.id, ws)).toBe(true);
    expect(env.SKYWAY_CODIGO_URL).toBe('https://panel.example.com/gw/acceso-tienda');
    return { clave: env.SKYWAY_CODIGO_KEY, servicio: s.id, proyecto: p.id };
  }
  async function llamar(ruta: 'enviar' | 'comprobar', clave: string, payload?: object) {
    const r = await app.inject({ method: 'POST', url: `/gw/acceso-tienda/${ruta}`, headers: { authorization: `Bearer ${clave}` }, payload });
    return { estado: r.statusCode, json: r.json() as Respuesta };
  }

  it('solo las tiendas reciben la clave, y no se pisa lo que ya definan', () => {
    const web: Record<string, string> = { OWNER_EMAIL: ana.email };
    expect(aplicarAccesoTienda(web, 'x', ws)).toBe(false);
    expect(Object.keys(web)).toEqual(['OWNER_EMAIL']);
    const propia: Record<string, string> = { WORDPRESS_DB_HOST: 'b', OWNER_EMAIL: ana.email, SKYWAY_CODIGO_KEY: 'mia' };
    expect(aplicarAccesoTienda(propia, 'x', ws)).toBe(false);
    expect(propia.SKYWAY_CODIGO_URL).toBeUndefined();
  });

  it('sin móvil verificado, o apagado, no hace falta', async () => {
    const { clave } = tienda();
    expect(await llamar('enviar', clave)).toEqual({ estado: 200, json: { necesario: false } });
    verificar();
    ajustes(false);
    expect(await llamar('enviar', clave)).toEqual({ estado: 200, json: { necesario: false } });
    expect(sms).toHaveLength(0);
  });

  it('con él, un SMS que vale una vez', async () => {
    verificar();
    const { clave } = tienda();
    const r = await llamar('enviar', clave);
    expect(r.json).toEqual({ necesario: true, canal: 'sms', destino: '612 ••• •••', caduca: expect.any(Number) });
    await llamar('enviar', clave);
    expect(sms).toHaveLength(1);
    expect(sms[0]).toContain('cambiar la contrasena de tu tienda');
    expect(await llamar('comprobar', clave, { codigo: otro(delSms()) })).toMatchObject({ estado: 400, json: { code: 'codigo_incorrecto' } });
    expect(await llamar('comprobar', clave, { codigo: delSms() })).toEqual({ estado: 200, json: { ok: true } });
    expect(await llamar('comprobar', clave, { codigo: delSms() })).toMatchObject({ estado: 409, json: { code: 'codigo_caducado' } });
  });

  it('si el dueño de la tienda ya no usa ese correo en su cuenta, el código va a quien verificó el móvil', async () => {
    verificar();
    expect((await llamar('enviar', tienda('buzon-antiguo@example.com').clave)).json.necesario).toBe(true);
  });

  it('a otra persona del equipo no se le pide el código de quien verificó el móvil', async () => {
    verificar();
    createUser(`eva${n}@example.com`, hashPassword(NUEVA), 'owner', ws);
    expect((await llamar('enviar', tienda(`eva${n}@example.com`).clave)).json).toEqual({ necesario: false });
  });

  it('la clave no se falsifica, no vale para otra tienda ni otra cuenta y no abre nada más', async () => {
    verificar();
    const una = tienda();
    const firma = una.clave.split('.')[1];
    const dos = tienda();
    for (const mala of ['', 'skt_', `skt_${dos.servicio}.${firma}`, `skt_${una.servicio}.${'A'.repeat(43)}`]) {
      expect((await llamar('enviar', mala)).estado).toBe(401);
      expect((await llamar('comprobar', mala, { codigo: '000000' })).estado).toBe(401);
    }
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: { authorization: `Bearer ${una.clave}` } })).statusCode).toBe(401);
    negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', createWorkspaceRow(`Otra ${n}`).id, una.proyecto);
    expect((await llamar('enviar', una.clave)).estado).toBe(401);
    expect(sms).toHaveLength(0);
  });

  it('el cuerpo no dice de quién es', async () => {
    verificar();
    const { clave } = tienda();
    await llamar('enviar', clave, { email: 'otra@example.com', numero: '34699999999' });
    expect(sms).toHaveLength(1);
    expect((await llamar('comprobar', clave, { codigo: delSms(), email: 'otra@example.com' })).estado).toBe(400);
  });
});
