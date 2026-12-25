/**
 * «Conexiones» (`conexiones.ts`, `routes/conexiones.ts`): el estado de cada
 * servicio sale de preguntarle, una clave cambiada se vuelve a comprobar, una
 * rechazada avisa con el enlace a su ajuste y nunca sale ninguna clave.
 */
import { generateKeyPairSync } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAnthropicApiKey, setGeminiApiKey } from '../src/aigateway';
import { setProviderApiKey } from '../src/aiproviders';
import { guardarSecreto } from '../src/ajustessecretos';
import { buildApp } from '../src/app';
import { signToken } from '../src/auth';
import { setSmtpSettings } from '../src/company';
import { type Conexion, comprobarConexiones, conexionesTick, listarConexiones, revisarConexiones } from '../src/conexiones';
import { closeDb, createProduct, createUser, initDb, listAlerts, negocioRun, setSetting } from '../src/db';
import { guardarIaInterna } from '../src/iainterna';
import { listarPendientes } from '../src/pendientes';
import { hashPassword } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch } from './mailwayfake';

const SO = { 'sec-fetch-site': 'same-origin' };
const HORA = 3_600_000;
const CLAVES = { anthropic: 'sk-ant-clave-del-operador', gemini: 'AIzaSy-clave-del-operador', telegram: '123456:token-del-canal' };

let app: FastifyInstance;
let cookie = '';
let propietario = '';
/** Lo que contesta cada servicio: por defecto, que la clave vale. */
const responde = new Map<string, number | 'corte' | 'limitada' | 'agotada'>();
const peticiones: { url: string; metodo: string; redireccion?: string }[] = [];

const pedir = (method: 'GET' | 'POST', url: string, quien = cookie) => app.inject({ method, url, headers: { cookie: quien, ...SO } });
const conexion = (id: string): Conexion => listarConexiones().find((c) => c.id === id)!;
const alertas = () => listAlerts({ openOnly: true }).filter((a) => a.type === 'conexion');

beforeAll(async () => {
  initDb();
  cookie = `skyway_token=${signToken(createUser('admin@test.local', hashPassword('secreto123'), 'admin').id)}`;
  propietario = `skyway_token=${signToken(createUser('propietario@test.local', hashPassword('secreto123'), 'member').id)}`;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (entrada: string | URL | Request, init: RequestInit = {}) => {
      const url = String(entrada instanceof Request ? entrada.url : entrada);
      peticiones.push({ url, metodo: init.method ?? 'GET', redireccion: init.redirect });
      if (url.startsWith(MW_BASE)) return fakeFetch(url, init as never);
      const estado = [...responde].find(([host]) => url.includes(host))?.[1] ?? 200;
      if (estado === 'corte') throw new TypeError('fetch failed');
      if (estado === 'limitada') return Response.json({ error: { message: 'Missing scopes: api.model.read.' } }, { status: 401 });
      if (estado === 'agotada') return Response.json({ message: 'API rate limit exceeded' }, { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
      return Response.json({ id: 'claude-sonnet-5-6', data: [] }, { status: estado });
    }),
  );
  app = buildApp();
  await app.ready();
});
beforeEach(() => {
  responde.clear();
  peticiones.length = 0;
  negocioRun('DELETE FROM alerts');
  for (const ajuste of [
    'conexiones.comprobadas', 'ai.anthropicApiKey', 'ai.geminiApiKey', 'ai.openaiApiKey', 'alertTelegramToken', 'alertTelegramChat',
    'githubToken', 'githubAppId', 'githubAppSlug', 'githubAppPrivateKey',
  ]) setSetting(ajuste, null);
  guardarIaInterna({ clave: '', compartida: false });
});
afterAll(async () => {
  await app.close();
  closeDb();
  vi.unstubAllGlobals();
});

describe('lista de conexiones', () => {
  it('solo la ve y la comprueba la administración', async () => {
    for (const [metodo, url] of [['GET', '/api/conexiones'], ['POST', '/api/conexiones/comprobar']] as const) {
      expect((await app.inject({ method: metodo, url, headers: SO })).statusCode).toBe(401);
      expect((await pedir(metodo, url, propietario)).statusCode).toBe(403);
      expect((await pedir(metodo, url)).statusCode).toBe(200);
    }
  });

  it('distingue lo que falta de lo opcional', () => {
    const con = (estado: Conexion['estado']) => listarConexiones().filter((c) => c.estado === estado).map((c) => c.id);
    expect(con('falta')).toEqual(['mailway', 'correo_saliente', 'github', 'avisos', 'copias', 'web']);
    expect(con('opcional')).toEqual(expect.arrayContaining(['ia_anthropic', 'ia_interna', 'stripe', 'qonto', 'whatsapp', 'dondominio']));
    for (const c of listarConexiones()) expect(c.enlace, c.id).toMatch(/^\/[a-z-]+(\?tab=[a-z]+)?(#[a-z-]+)?$/);
    // Al vender IA hace falta la clave de algún proveedor; con una basta.
    createProduct({ name: 'Asistente', category: 'ia', billing_model: 'subscription', price_cents: 900, interval: 'monthly', tax_rate: 21 } as never);
    expect(con('falta')).toEqual(expect.arrayContaining(['ia_gemini', 'ia_anthropic', 'ia_openai']));
    setGeminiApiKey(CLAVES.gemini);
    expect(con('falta')).not.toContain('ia_anthropic');
    expect(conexion('ia_gemini').estado).toBe('sin_comprobar');
  });

  it('una clave guardada que no se puede leer no pasa por ausente', () => {
    setSetting('ai.anthropicApiKey', 'v1.roto.roto.roto');
    expect(conexion('ia_anthropic')).toMatchObject({ estado: 'error', detalle: 'La clave guardada no se puede leer.' });
  });
});

describe('comprobar', () => {
  it('pregunta sin gastar ni enviar nada, y no devuelve ninguna clave', async () => {
    setAnthropicApiKey(CLAVES.anthropic);
    guardarSecreto('alertTelegramToken', CLAVES.telegram);
    setSetting('alertTelegramChat', '42');
    setSmtpSettings({ host: 'smtp.test', from: 'avisos@nubimio.test', user: 'avisos', pass: 'clave-smtp' });
    setSetting('mailway.baseUrl', MW_BASE);
    guardarSecreto('mailway.token', MW_TOKEN);
    const r = await pedir('POST', '/api/conexiones/comprobar');
    const estados = Object.fromEntries((r.json().conexiones as Conexion[]).map((c) => [c.id, c.estado]));
    expect(estados).toMatchObject({ ia_anthropic: 'conectada', avisos: 'conectada', mailway: 'conectada', correo_saliente: 'conectada' });
    expect(peticiones.length).toBeGreaterThan(2);
    expect(peticiones.every((p) => p.metodo === 'GET')).toBe(true);
    expect(peticiones.some((p) => /sendMessage|messages/.test(p.url))).toBe(false);
    for (const secreto of [...Object.values(CLAVES), MW_TOKEN, 'clave-smtp']) expect(r.body).not.toContain(secreto);
    expect(conexion('ia_anthropic').comprobadaEn).toBeGreaterThan(Date.now() - 60_000);
  });

  it('una clave rechazada avisa una vez, con el enlace a su ajuste, y se cierra al corregirla', async () => {
    setAnthropicApiKey(CLAVES.anthropic);
    responde.set('api.anthropic.com', 401);
    await comprobarConexiones();
    await comprobarConexiones();
    expect(conexion('ia_anthropic')).toMatchObject({ estado: 'error', detalle: 'La clave no es válida o no tiene permiso.' });
    expect(alertas()).toHaveLength(1);
    const pendiente = (await listarPendientes()).pendientes.find((p) => p.tipo === 'alertas_abiertas');
    expect(pendiente).toMatchObject({ titulo: 'Clave rechazada: Anthropic', enlace: '/accounting?tab=ia#gateway' });
    // Al cambiarla, el resultado de la anterior deja de valer aunque aún no se haya comprobado.
    setAnthropicApiKey('sk-ant-clave-nueva');
    expect(conexion('ia_anthropic')).toMatchObject({ estado: 'sin_comprobar', comprobadaEn: null });
    responde.clear();
    await conexionesTick();
    expect(conexion('ia_anthropic').estado).toBe('conectada');
    expect(alertas()).toHaveLength(0);
  });

  it('una clave con permisos limitados vale, aunque no pueda listar los modelos', async () => {
    setProviderApiKey('openai', 'sk-clave-limitada');
    responde.set('api.openai.com', 'limitada');
    await comprobarConexiones();
    expect(conexion('ia_openai').estado).toBe('conectada');
    responde.set('api.openai.com', 401);
    await comprobarConexiones();
    expect(conexion('ia_openai').estado).toBe('error');
  });

  it('no sigue una redirección, que llevaría la clave a otra dirección', async () => {
    setAnthropicApiKey(CLAVES.anthropic);
    responde.set('api.anthropic.com', 302);
    await comprobarConexiones();
    expect(peticiones.filter((p) => p.url.includes('api.anthropic.com')).map((p) => p.redireccion)).toEqual(['manual']);
    expect(conexion('ia_anthropic')).toMatchObject({ estado: 'error', detalle: 'Anthropic ha respondido con un error (302).' });
  });

  it('un corte del servicio se enseña, pero no avisa, y se repite a la hora', async () => {
    const ahora = Date.now();
    setAnthropicApiKey(CLAVES.anthropic);
    responde.set('api.anthropic.com', 'corte');
    await conexionesTick(ahora);
    expect(conexion('ia_anthropic')).toMatchObject({ estado: 'error', detalle: 'Anthropic no ha respondido.' });
    expect(alertas()).toHaveLength(0);
    responde.clear();
    peticiones.length = 0;
    const preguntas = () => peticiones.filter((p) => p.url.includes('api.anthropic.com')).length;
    await conexionesTick(ahora + HORA / 2);
    expect(preguntas()).toBe(0);
    await conexionesTick(ahora + HORA);
    expect(conexion('ia_anthropic').estado).toBe('conectada');
    // Correcta, no se repite hasta seis horas después.
    await conexionesTick(ahora + 6 * HORA);
    expect(preguntas()).toBe(1);
    await conexionesTick(ahora + 7 * HORA);
    expect(preguntas()).toBe(2);
  });

  it('la revisión de un traslado dice qué ha dejado de funcionar, sin guardar ni avisar', async () => {
    setAnthropicApiKey(CLAVES.anthropic);
    setGeminiApiKey(CLAVES.gemini);
    await comprobarConexiones();
    const guardado = listarConexiones();
    responde.set('anthropic', 401);
    const revision = await revisarConexiones();
    expect(revision.find((c) => c.id === 'ia_anthropic')).toEqual({ id: 'ia_anthropic', nombre: 'Anthropic', funcionaba: true, error: expect.stringContaining('no es válida') });
    expect(revision.find((c) => c.id === 'ia_gemini')).toMatchObject({ funcionaba: true, error: null });
    expect(revision.find((c) => c.id === 'stripe')).toBeUndefined();
    expect(JSON.stringify(revision)).not.toContain(CLAVES.anthropic);
    expect(listarConexiones()).toEqual(guardado);
    expect(alertas()).toEqual([]);
  });

  it('quitar la clave cierra su aviso', async () => {
    setAnthropicApiKey(CLAVES.anthropic);
    responde.set('api.anthropic.com', 401);
    await comprobarConexiones();
    expect(alertas()).toHaveLength(1);
    setAnthropicApiKey(null);
    await conexionesTick();
    expect(alertas()).toHaveLength(0);
  });

  it('la IA interna dice qué clave usa y no avisa dos veces de la misma', async () => {
    setAnthropicApiKey(CLAVES.anthropic);
    expect(conexion('ia_interna').estado).toBe('opcional');
    guardarIaInterna({ compartida: true });
    await comprobarConexiones();
    expect(conexion('ia_interna')).toMatchObject({ estado: 'conectada', detalle: 'Con la clave de los clientes' });
    responde.set('api.anthropic.com', 401);
    await comprobarConexiones();
    expect(conexion('ia_interna').estado).toBe('error');
    expect(alertas().map((a) => a.dedupe_key)).toEqual(['conexion:ia_anthropic']);
    // Si la de los clientes cambia, lo dice sin preguntar a nadie.
    setAnthropicApiKey('sk-ant-otra');
    expect(conexion('ia_interna')).toMatchObject({ estado: 'error', detalle: expect.stringContaining('ha cambiado') });
  });
});

describe('GitHub: la App y el token global', () => {
  const conApp = () => {
    setSetting('githubAppId', '1234');
    setSetting('githubAppSlug', 'skyway-prueba');
    setSetting('githubAppPrivateKey', generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'pkcs1', format: 'pem' } }).privateKey);
  };

  it('con la App, un token caducado no dice que GitHub no funciona ni avisa', async () => {
    guardarSecreto('githubToken', 'ghp_token-antiguo');
    conApp();
    responde.set('api.github.com/user', 401);
    await comprobarConexiones();
    expect(conexion('github')).toMatchObject({ estado: 'conectada', detalle: 'skyway-prueba' });
    expect(conexion('github_token')).toMatchObject({ estado: 'error', detalle: 'Ya no es válido. Si no lo necesitas, elimínalo.', enlace: '/settings#github-token' });
    expect(alertas()).toHaveLength(0);
    expect((await listarPendientes()).pendientes.filter((p) => p.tipo === 'alertas_abiertas')).toEqual([]);
    // Al eliminarlo, su fila desaparece.
    setSetting('githubToken', null);
    expect(conexion('github_token')).toBeUndefined();
    expect(conexion('github').estado).toBe('sin_comprobar');
  });

  it('la App rechazada sí avisa, aunque haya un token', async () => {
    guardarSecreto('githubToken', 'ghp_token');
    conApp();
    responde.set('api.github.com/app', 401);
    await comprobarConexiones();
    expect(conexion('github').estado).toBe('error');
    expect(alertas().map((a) => a.title)).toEqual(['Clave rechazada: GitHub']);
  });

  it('sin la App, el token es la conexión y no sale dos veces', async () => {
    guardarSecreto('githubToken', 'ghp_token');
    responde.set('api.github.com/user', 401);
    await comprobarConexiones();
    expect(conexion('github')).toMatchObject({ estado: 'error', detalle: 'La clave no es válida o no tiene permiso.' });
    expect(conexion('github_token')).toBeUndefined();
    expect(alertas()).toHaveLength(1);
  });

  it('un token sin peticiones disponibles no es un token rechazado', async () => {
    guardarSecreto('githubToken', 'ghp_token');
    responde.set('api.github.com/user', 'agotada');
    await comprobarConexiones();
    expect(conexion('github').detalle).toMatch(/^GitHub ha limitado las peticiones/);
    expect(alertas()).toHaveLength(0);
  });
});

describe('«Pendiente» y las conexiones', () => {
  it('la IA interna sin clave es un paso corto y solo si hay correos que leer', async () => {
    const paso = async () => (await listarPendientes()).pendientes.find((p) => p.id === 'config:ia_interna');
    expect(await paso()).toBeUndefined();
    setSetting('captacion.buzon.captacion', JSON.stringify({ buzon: 'respuestas@nubimio.test', clave: 'cifrada' }));
    expect(await paso()).toMatchObject({ titulo: 'Falta la clave de la IA interna', accion: 'Añadir', enlace: '/accounting?tab=ia#ia-interna', gravedad: 'info', omitible: true });
    guardarIaInterna({ clave: 'sk-ant-interna' });
    expect(await paso()).toBeUndefined();
  });
});
