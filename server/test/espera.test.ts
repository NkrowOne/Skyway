/**
 * Servidor en espera: una copia restaurada, o el servidor anterior que vuelve,
 * enseña el panel pero no cobra, no factura y no escribe a nadie.
 *
 * - La marca (`en-espera.json`) y su herramienta de terminal.
 * - Las rutas: se leen de la aplicación, así que una nueva queda cerrada en
 *   espera sin añadirla aquí.
 * - Quién atiende el nombre del panel y qué hace este servidor con la respuesta.
 * - Activarlo: solo una persona, y solo si el nombre ya llega aquí.
 * - Todo temporizador del servidor está clasificado: el que sale al mundo,
 *   detrás de `siActivo`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireAlert } from '../src/alerts';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { deliverMail } from '../src/correo';
import { closeDb, createUser, initDb, insertApiToken, listAudit, negocioAll, setSetting } from '../src/db';
import { admitidaEnEspera, enEspera, INSTANCIA, ponerEnEspera, quitarEspera, rutaMarcaEspera } from '../src/espera';
import { ajustarPausaConfirmar, cuandoActivo, iniciarVigilanciaEspera, olvidarVigilanciaEspera, quienAtiende, siActivo, trabajoPermitido } from '../src/esperavigia';
import { ejecutarEspera } from '../src/tools/espera';
import { hashPassword, randomToken } from '../src/util';

const PANEL = 'panel.prueba.test';
const CLAVE = 'contraseña-de-prueba-1';
const MISMO_SITIO = { 'sec-fetch-site': 'same-origin' };

let app: FastifyInstance;
let admin: Record<string, string>;
let cliente: Record<string, string>;
let sesion: Record<string, string>;
const rutas: { m: string; url: string }[] = [];

/** Lo que contesta el nombre del panel. `null`: no contesta. */
let salud: Record<string, unknown> | null | (() => Record<string, unknown> | null) = null;
let pedidas: string[] = [];

function token(email: string, role: 'admin' | 'member'): Record<string, string> {
  const user = createUser(email, hashPassword(CLAVE), role);
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: user.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secreto}` };
}
const pedir = (method: string, url: string, headers: Record<string, string> = {}, payload: object = {}) =>
  app.inject({ method: method as 'POST', url, headers, ...(method === 'GET' ? {} : { payload }) });
const alertasDeEspera = (abiertas = true) =>
  negocioAll<{ id: string }>(`SELECT id FROM alerts WHERE type = 'servidor_en_espera' ${abiertas ? 'AND resolved_at IS NULL' : ''}`);
async function herramienta(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await ejecutarEspera(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, json: out[0] ? JSON.parse(out[0]) : null, err: err.join('\n') };
}

beforeAll(async () => {
  initDb();
  app = buildApp();
  app.addHook('onRoute', (r) => {
    for (const m of [r.method].flat()) if (!rutas.some((x) => x.m === m && x.url === r.url)) rutas.push({ m, url: r.url });
  });
  await app.ready();
  admin = token('admin@example.com', 'admin');
  cliente = token('cliente@example.com', 'member');
  const r = await pedir('POST', '/api/auth/login', MISMO_SITIO, { email: 'admin@example.com', password: CLAVE });
  expect(r.statusCode, r.body).toBe(200);
  sesion = { cookie: String(r.headers['set-cookie']).split(';')[0], ...MISMO_SITIO };
});
afterAll(async () => {
  await app.close();
  closeDb();
});
beforeEach(() => {
  process.env.SKYWAY_DOMAIN = PANEL;
  ajustarPausaConfirmar(0);
  olvidarVigilanciaEspera();
  salud = null;
  pedidas = [];
  vi.stubGlobal('fetch', async (url: string | URL) => {
    const u = new URL(String(url));
    pedidas.push(`${u.host}${u.pathname}`);
    if (u.hostname === '127.0.0.1') return Response.json({ ok: true, version: '1', instancia: INSTANCIA });
    if (u.hostname === 'discord.example') return new Response(null, { status: 204 });
    if (u.hostname !== PANEL) throw new Error('fetch failed');
    const cuerpo = typeof salud === 'function' ? salud() : salud;
    if (!cuerpo) throw new Error('fetch failed');
    return Response.json(cuerpo);
  });
});
afterEach(() => {
  delete process.env.SKYWAY_DOMAIN;
  quitarEspera();
  olvidarVigilanciaEspera();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ESTE = { ok: true, name: 'skyway', version: '1.0.0', instancia: INSTANCIA, enEspera: false };
const OTRO = { ok: true, name: 'skyway', version: '1.0.0', instancia: 'ffffffffffffffff', enEspera: false };

describe('la marca', () => {
  it('se pone antes de arrancar, conserva la primera fecha y la salud la dice', async () => {
    expect((await herramienta('estado')).json).toEqual({ ok: true, enEspera: false });
    const r = await herramienta('poner', '--motivo', 'restauracion', '--copia', '20261223-033000');
    expect(r).toMatchObject({ code: 0, json: { ok: true, enEspera: true, motivo: 'restauracion', copia: '20261223-033000' } });
    const desde = enEspera()!.desde;
    ponerEnEspera('mudanza');
    expect(enEspera()).toEqual({ motivo: 'mudanza', desde, copia: '20261223-033000' });
    expect((await pedir('GET', '/api/health')).json()).toMatchObject({ ok: true, instancia: INSTANCIA, enEspera: true });
    quitarEspera();
    expect((await pedir('GET', '/api/health')).json()).toMatchObject({ enEspera: false });
  });

  it('un fichero que no se entiende también deja el servidor en espera', () => {
    for (const texto of ['', '{', '{"formato":2}', '{"formato":1,"motivo":"otra","desde":1}']) {
      fs.writeFileSync(rutaMarcaEspera(), texto);
      expect(enEspera(), texto).not.toBeNull();
    }
  });

  it('la herramienta rechaza lo que no conoce', async () => {
    for (const argv of [[], ['otra'], ['poner'], ['poner', '--motivo', 'otro_servidor'], ['poner', '--motivo', 'mudanza', '--copia', '../x'], ['activar', '--sin-comprobar', 'no']]) {
      expect((await herramienta(...argv)).code, argv.join(' ')).toBe(1);
    }
    expect(enEspera()).toBeNull();
  });
});

describe('rutas en espera', () => {
  const LEEN = ['GET', 'HEAD', 'OPTIONS', 'PROPFIND'];
  /** Una dirección concreta para cada patrón. */
  const concreta = (url: string) => url.replace(/:[A-Za-z]+/g, 'x1').replace(/\*/g, 'x');

  it('lo que cambia el negocio se rechaza a todos, y lo técnico solo lo hace un administrador', async () => {
    ponerEnEspera('restauracion');
    const cambian = rutas.filter((r) => !LEEN.includes(r.m));
    expect(cambian.length).toBeGreaterThan(250);
    let cerradas = 0;
    for (const { m, url } of cambian) {
      const paraTodos = admitidaEnEspera(m, url, () => false);
      const paraAdmin = admitidaEnEspera(m, url, () => true);
      if (paraTodos) continue;
      const r = await pedir(m, concreta(url), cliente);
      // Alguna ruta comprueba quién llama antes de leer nada: su «no» también vale.
      if (![401, 403].includes(r.statusCode)) expect([r.statusCode, r.json().code], `${m} ${url} como cliente`).toEqual([503, 'en_espera']);
      if (paraAdmin) continue;
      const a = await pedir(m, concreta(url), admin);
      // Las de otros programas (IA, Área de clientes, WhatsApp…) piden antes su propia clave.
      if (a.statusCode === 401) continue;
      expect([a.statusCode, a.json().code, a.headers['retry-after']], `${m} ${url} como administrador`).toEqual([503, 'en_espera', '300']);
      cerradas++;
    }
    expect(cerradas).toBeGreaterThan(150);
  });

  it('dinero, clientes, correos y avisos de otros programas: cerrados', () => {
    for (const ruta of [
      '/api/billing/run', '/api/invoices/:id/send', '/api/quotes/:id/send', '/api/workspaces/:id/invoices', '/api/subscriptions/:id', '/api/launch',
      '/api/provision/jobs/:id/retry', '/api/onboarding', '/api/portal/*', '/api/gestion/acceso', '/api/captacion/leads', '/api/whatsapp/acciones',
      '/api/agentes/ordenes', '/api/encargos-web', '/api/webhooks/stripe', '/api/webhooks/github/:id', '/api/mail/preparados/:id/enviar', '/gw/anthropic/v1/messages',
      '/api/hosting/deploy', '/dav/*', '/api/users', '/api/ruta-que-se-invente-manana',
    ]) expect(admitidaEnEspera('POST', ruta, () => true), ruta).toBe(false);
  });

  it('lo que usa la restauración sigue abierto a un administrador', async () => {
    ponerEnEspera('restauracion');
    for (const [m, url] of [['POST', '/api/services/svc_x/deploy'], ['POST', '/api/deployments/dep_x/rollback'], ['PATCH', '/api/services/svc_x']] as const) {
      expect((await pedir(m, url, admin)).statusCode, url).toBe(404);
    }
    expect((await pedir('PUT', '/api/settings', admin, { serverIp: '192.0.2.10' })).statusCode).toBe(200);
    expect((await pedir('POST', '/api/auth/login', MISMO_SITIO, { email: 'admin@example.com', password: CLAVE })).statusCode).toBe(200);
    expect((await pedir('GET', '/api/system', admin)).json().espera).toMatchObject({ motivo: 'restauracion' });
    expect((await pedir('POST', '/api/no-existe', admin)).statusCode).toBe(404);
  });

  it('sin la marca, todo sigue igual', async () => {
    expect((await pedir('POST', '/api/webhooks/stripe')).statusCode).not.toBe(503);
    expect((await pedir('POST', '/api/users', cliente)).statusCode).toBe(403);
  });
});

describe('quién atiende el nombre del panel', () => {
  it('distingue este servidor, otro, el silencio y la instalación sin dominio', async () => {
    salud = ESTE;
    expect(await quienAtiende()).toEqual({ quien: 'este' });
    salud = OTRO;
    expect(await quienAtiende()).toEqual({ quien: 'otro', enEspera: false, version: '1.0.0' });
    // Una versión anterior a la espera no dice quién es: seguro que no es este.
    salud = { ok: true, version: '0.76.0' };
    expect(await quienAtiende()).toEqual({ quien: 'otro', enEspera: null, version: '0.76.0' });
    // Una web cualquiera en ese nombre no detiene nada, tampoco otro programa que diga que está bien.
    for (const ajeno of [{ hola: 'mundo' }, { ok: true }, { ok: true, name: 'mailway', version: '1.17.1' }]) {
      salud = ajeno;
      expect(await quienAtiende()).toEqual({ quien: 'desconocido' });
    }
    salud = null;
    expect(await quienAtiende()).toEqual({ quien: 'desconocido' });
    expect(new Set(pedidas)).toEqual(new Set([`${PANEL}/api/health`]));
    delete process.env.SKYWAY_DOMAIN;
    expect(await quienAtiende()).toEqual({ quien: 'sin_nombre' });
    expect(await trabajoPermitido()).toBe(true);
  });

  it('si contesta otro servidor, deja de trabajar y avisa una vez, también por los canales', async () => {
    setSetting('alertDiscordUrl', 'https://discord.example/aviso');
    salud = ESTE;
    iniciarVigilanciaEspera(() => undefined);
    const hecho = vi.fn();
    await siActivo(hecho);
    expect(hecho).toHaveBeenCalledTimes(1);

    // Cuatro minutos después, el nombre lo atiende el servidor nuevo.
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60_000);
    salud = OTRO;
    await siActivo(hecho);
    expect(hecho).toHaveBeenCalledTimes(1);
    expect(enEspera()).toMatchObject({ motivo: 'otro_servidor' });
    expect(alertasDeEspera()).toHaveLength(1);
    expect(listAudit({ limit: 5 }).filter((a) => a.action === 'servidor_en_espera')).toMatchObject([{ actor: 'sistema' }]);
    await vi.waitFor(() => expect(pedidas).toContain('discord.example/aviso'));

    // Ninguna otra alerta sale de un servidor en espera.
    pedidas = [];
    fireAlert({ severity: 'critical', type: 'prueba', title: 'Otra', message: 'Otra' });
    await new Promise((r) => setTimeout(r, 20));
    expect(pedidas).toEqual([]);
    setSetting('alertDiscordUrl', null);
  });

  it('un «otro» que no se confirma no detiene el servidor', async () => {
    let n = 0;
    salud = () => (++n < 3 ? OTRO : ESTE);
    expect(await trabajoPermitido()).toBe(true);
    expect(n).toBe(3);
    expect(enEspera()).toBeNull();
  });

  it('sin respuesta, espera unos minutos tras arrancar y después trabaja', async () => {
    const uptime = vi.spyOn(process, 'uptime').mockReturnValue(30);
    expect(await trabajoPermitido()).toBe(false);
    expect(enEspera()).toBeNull();
    uptime.mockReturnValue(6 * 60);
    expect(await trabajoPermitido()).toBe(true);
  });

  it('en espera no pregunta nada ni envía correos', async () => {
    ponerEnEspera('restauracion');
    salud = OTRO;
    expect(await trabajoPermitido()).toBe(false);
    expect(await deliverMail({ to: 'cliente@example.com', subject: 'Factura', text: 'Hola' }, { kind: 'invoice' })).toEqual({
      ok: false,
      error: 'Este servidor está en espera y no envía correos.',
    });
    expect(pedidas).toEqual([]);
  });
});

describe('activar', () => {
  const activar = (headers: Record<string, string>, payload: object = {}) => pedir('POST', '/api/espera/activar', headers, payload);

  it('solo una persona con su sesión del navegador: ni un token ni un cliente', async () => {
    ponerEnEspera('restauracion');
    salud = ESTE;
    expect((await activar({})).statusCode).toBe(401);
    expect((await activar(admin)).statusCode).toBe(403);
    expect((await activar(cliente)).statusCode).toBe(403);
    expect((await pedir('GET', '/api/espera', cliente)).statusCode).toBe(403);
    expect(enEspera()).not.toBeNull();
  });

  it('no se activa mientras el nombre lo atienda otro, esté cerrado o no', async () => {
    ponerEnEspera('restauracion');
    for (const s of [OTRO, { ...OTRO, enEspera: true }]) {
      salud = s;
      const r = await activar(sesion, { sinComprobar: true });
      expect([r.statusCode, r.json().code]).toEqual([409, 'otro_servidor']);
    }
    expect((await pedir('GET', '/api/espera', admin)).json()).toMatchObject({ dominio: PANEL, atiende: { quien: 'otro' }, impedimento: { code: 'otro_servidor' } });
    expect((await herramienta('activar', '--sin-comprobar', 'si')).code).toBe(1);
    expect(enEspera()).not.toBeNull();
  });

  it('con el nombre ya aquí, se activa y se hace lo que esperaba', async () => {
    ponerEnEspera('otro_servidor');
    iniciarVigilanciaEspera(() => undefined);
    const pendiente = vi.fn();
    cuandoActivo(pendiente);
    await new Promise((r) => setTimeout(r, 5));
    expect(pendiente).not.toHaveBeenCalled();
    salud = ESTE;
    const r = await activar(sesion);
    expect([r.statusCode, r.json()]).toEqual([200, { ok: true }]);
    expect(enEspera()).toBeNull();
    await vi.waitFor(() => expect(pendiente).toHaveBeenCalledTimes(1));
    expect(alertasDeEspera()).toEqual([]);
    expect(listAudit({ limit: 5 }).filter((a) => a.action === 'servidor_activado')).toMatchObject([{ actor: 'admin@example.com' }]);
    expect((await activar(sesion)).statusCode).toBe(200);
  });

  it('sin poder comprobarlo, pide que la persona lo confirme', async () => {
    ponerEnEspera('restauracion');
    const r = await activar(sesion);
    expect([r.statusCode, r.json().code]).toEqual([409, 'sin_comprobar']);
    expect((await activar(sesion, { sinComprobar: true })).statusCode).toBe(200);
    expect(enEspera()).toBeNull();
  });

  it('desde la terminal, con la misma comprobación; el panel en marcha se entera', async () => {
    ponerEnEspera('restauracion');
    iniciarVigilanciaEspera(() => undefined);
    const sin = await herramienta('activar');
    expect(sin.code).toBe(1);
    expect(sin.err).toContain('--sin-comprobar si');
    salud = ESTE;
    expect(await herramienta('activar')).toMatchObject({ code: 0, json: { ok: true, enEspera: false } });
    expect(await trabajoPermitido()).toBe(true);
  });
});

describe('temporizadores del servidor', () => {
  /** Lo que se repite. «sale»: habla con clientes, bancos, registradores, GitHub o Mailway y va detrás de `siActivo`. */
  const TEMPORIZADORES: Record<string, 'sale' | 'interno'> = {
    'scheduler.ts': 'sale',
    'autodeploy.ts': 'sale',
    'stripecuadre.ts': 'sale',
    'transferencias.ts': 'sale',
    'routes/billing.ts': 'sale',
    'legalweb.ts': 'sale',
    'trasladoentrada.ts': 'sale',
    'incidenciascorreo.ts': 'sale',
    // Métricas, redes, proxy y conexiones de este mismo servidor. Sus alertas se quedan en el panel.
    'esperavigia.ts': 'interno',
    'index.ts': 'interno',
    'medidor.ts': 'interno',
    'sse.ts': 'interno',
    'monitor.ts': 'interno',
    'trasreinicio.ts': 'interno',
    'visitas.ts': 'interno',
    'hilobase.ts': 'interno',
    'servers.ts': 'interno',
    'proxyconfianza.ts': 'interno',
    'redesborde.ts': 'interno',
    'routes/services.ts': 'interno',
    'routes/streams.ts': 'interno',
    'deploy/deployer.ts': 'interno',
    'deploy/paqueterepo.ts': 'interno',
    'medicion/webs.ts': 'interno',
  };

  it('ninguno nuevo sin decidir si trabaja en espera', () => {
    const src = path.resolve(__dirname, '../src');
    const con = (fs.readdirSync(src, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts'))
      .map((f) => ({ f: f.split(path.sep).join('/'), texto: fs.readFileSync(path.join(src, f), 'utf8') }))
      .filter(({ texto }) => /\bsetInterval\(/.test(texto));
    expect(con.map((x) => x.f).filter((f) => !(f in TEMPORIZADORES))).toEqual([]);
    for (const [f, clase] of Object.entries(TEMPORIZADORES)) {
      const texto = fs.readFileSync(path.join(src, f), 'utf8');
      if (clase === 'sale') expect(texto, `${f}: falta siActivo`).toMatch(/siActivo\(/);
    }
  });
});
