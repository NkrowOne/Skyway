/**
 * Canal de avisos «Incidencias de GitHub»: cada aviso crítico o de atención
 * abre un encargo a Programación con su arreglo propuesto. La API de GitHub es
 * un `fetch` simulado; la clave nunca sale por `/api/settings`.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { closeDb, getSetting, initDb, setSetting } from '../src/db';
import { channelsConfigured, claveIncidenciasGithub, dispatchToChannelsDetailed, guardarClaveIncidenciasGithub, tituloIncidencia } from '../src/notify';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const CLAVE = 'github_pat_secreto_de_prueba';

let app: FastifyInstance;
let adminCookie = '';
let abiertas: { number: number; title: string }[] = [];
/** Lo que GitHub dice del repositorio. */
let repositorio: Record<string, unknown> = {};
const llamadas: { metodo: string; url: string; cuerpo: Json; auth: string | null }[] = [];

function respuesta(cuerpo: unknown, estado = 200): Response {
  return new Response(JSON.stringify(cuerpo), { status: estado, headers: { 'content-type': 'application/json' } });
}

beforeAll(async () => {
  initDb();
  app = await buildApp();
  const setup = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    payload: { email: 'admin@example.com', password: 'contraseña1' },
    headers: SAME_ORIGIN,
  });
  adminCookie = String(setup.headers['set-cookie']).split(';')[0];
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});

beforeEach(() => {
  llamadas.length = 0;
  abiertas = [];
  repositorio = { private: true };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const metodo = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      llamadas.push({ metodo, url, cuerpo: init?.body ? JSON.parse(String(init.body)) : null, auth: headers.get('authorization') });
      if (/\/repos\/[^/]+\/[^/]+$/.test(url)) return respuesta(repositorio);
      if (metodo === 'GET') return respuesta(abiertas);
      return respuesta({ number: 99 }, 201);
    }),
  );
});

const admin = () => ({ cookie: adminCookie, ...SAME_ORIGIN });

describe('ajustes del canal', () => {
  it('guarda repositorio y clave, y la clave nunca se devuelve', async () => {
    const put = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: admin(),
      payload: { alertGithubRepo: 'NkrowOne/Nubimio', alertGithubIssuesToken: CLAVE },
    });
    expect(put.statusCode, put.body).toBe(200);
    const get = await app.inject({ method: 'GET', url: '/api/settings', headers: admin() });
    expect(get.json().settings.alertGithubRepo).toBe('NkrowOne/Nubimio');
    expect(get.json().settings.hasGithubIssuesToken).toBe(true);
    expect(get.body).not.toContain(CLAVE);
    expect(channelsConfigured()).toContain('github');
  });

  it('guarda la clave cifrada, y una vacía la quita', async () => {
    guardarClaveIncidenciasGithub(CLAVE);
    const guardada = getSetting('alertGithubIssuesToken');
    expect(guardada).toMatch(/^v1\./);
    expect(guardada).not.toContain(CLAVE);
    expect(claveIncidenciasGithub()).toBe(CLAVE);

    const put = await app.inject({ method: 'PUT', url: '/api/settings', headers: admin(), payload: { alertGithubIssuesToken: '' } });
    expect(put.statusCode, put.body).toBe(200);
    expect(getSetting('alertGithubIssuesToken')).toBeNull();
    expect(channelsConfigured()).not.toContain('github');
  });

  it('un valor sin cifrar no se usa nunca', () => {
    setSetting('alertGithubIssuesToken', CLAVE);
    expect(claveIncidenciasGithub()).toBeNull();
    expect(channelsConfigured()).not.toContain('github');
  });

  it('rechaza un repositorio que no es «propietario/nombre»', async () => {
    const put = await app.inject({
      method: 'PUT',
      url: '/api/settings',
      headers: admin(),
      payload: { alertGithubRepo: 'https://github.com/NkrowOne/Nubimio' },
    });
    expect(put.statusCode).toBe(400);
  });
});

describe('envío', () => {
  beforeAll(() => {
    setSetting('alertGithubRepo', 'NkrowOne/Nubimio');
    guardarClaveIncidenciasGithub(CLAVE);
  });

  const aviso = {
    severity: 'critical' as const,
    title: 'Servicio no disponible',
    message: '"web" se ha detenido.',
    explanation: 'Revisa el registro del servicio y vuelve a la versión anterior.',
    project: 'Nubimio',
    service: 'web',
  };

  it('abre una incidencia con el arreglo propuesto y las etiquetas', async () => {
    const fallos = await dispatchToChannelsDetailed(aviso);
    expect(fallos).toEqual([]);
    const post = llamadas.find((l) => l.metodo === 'POST');
    expect(post?.url).toBe('https://api.github.com/repos/NkrowOne/Nubimio/issues');
    expect(post?.auth).toBe(`Bearer ${CLAVE}`);
    expect(post?.cuerpo.title).toBe('[Skyway] Servicio no disponible (Nubimio / web)');
    expect(post?.cuerpo.labels).toEqual(['skyway', 'incidencia']);
    expect(post?.cuerpo.body).toContain('**Arreglo propuesto:** Revisa el registro');
    expect(post?.cuerpo.body).not.toContain(CLAVE);
  });

  it('si ya hay una abierta con el mismo título, comenta en ella', async () => {
    abiertas = [{ number: 12, title: tituloIncidencia(aviso) }];
    await dispatchToChannelsDetailed(aviso);
    const posts = llamadas.filter((l) => l.metodo === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('https://api.github.com/repos/NkrowOne/Nubimio/issues/12/comments');
  });

  it('una recuperación (información) no abre nada', async () => {
    await dispatchToChannelsDetailed({ severity: 'info', title: 'Servicio recuperado', message: 'Vuelve a estar en ejecución.' });
    expect(llamadas.filter((l) => l.url.includes('api.github.com'))).toEqual([]);
  });

  it('la prueba de Ajustes solo lee las incidencias, sin abrir ninguna', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/settings/alerts/test', headers: admin() });
    expect(r.statusCode, r.body).toBe(200);
    const gh = llamadas.filter((l) => l.url.includes('api.github.com'));
    expect(gh.map((l) => l.metodo)).toEqual(['GET', 'GET']);
  });

  it.each([['público', { private: false }], ['sin decirlo', {}]])('en un repositorio %s no escribe nada, y la prueba de Ajustes lo dice', async (_, dice) => {
    repositorio = dice;
    for (const prueba of [undefined, true]) {
      const fallos = await dispatchToChannelsDetailed({ ...aviso, prueba });
      expect(fallos).toEqual([{ channel: 'github', error: 'el repositorio no es privado y los avisos pueden incluir nombres de clientes' }]);
    }
    expect(llamadas.filter((l) => l.metodo !== 'GET')).toEqual([]);
  });

  it('un error de GitHub sale como fallo del canal, sin la clave', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respuesta({ message: 'Bad credentials' }, 401)));
    const fallos = await dispatchToChannelsDetailed(aviso);
    expect(fallos).toHaveLength(1);
    expect(fallos[0].channel).toBe('github');
    expect(fallos[0].error).toMatch(/HTTP 401/);
    expect(fallos[0].error).not.toContain(CLAVE);
  });
});
