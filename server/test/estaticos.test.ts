import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { config } from '../src/config';
import { closeDb, initDb } from '../src/db';
import { paginaConSesion } from '../src/sesioninicial';

/**
 * La web compilada (`web/dist`) servida por @fastify/static con la vuelta a
 * `index.html` de la SPA. Se monta una web de prueba en una carpeta temporal,
 * con un fichero «secreto» FUERA de ella que ninguna ruta debe poder servir.
 */

const MARCA = 'MARCA-SECRETA-FUERA-DE-LA-WEB';
const INDEX = '<!doctype html><html><head><script type="module" src="/assets/app-abc123.js"></script></head><body><div id="root"></div></body></html>';
const GRANDE = 'console.log("panel");'.repeat(200);

let base = '';
let app: FastifyInstance;
let puerto = 0;
const webDistOriginal = config.webDist;

beforeAll(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-web-'));
  const dist = path.join(base, 'dist');
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), INDEX);
  fs.writeFileSync(path.join(dist, 'assets', 'app-abc123.js'), 'console.log("app");');
  fs.writeFileSync(path.join(dist, 'assets', 'estilo-abc123.css'), 'body{margin:0}');
  // Como la compilación: con copias en brotli y gzip. `estilo` se queda sin ellas.
  fs.writeFileSync(path.join(dist, 'assets', 'grande-abc123.js'), GRANDE);
  fs.writeFileSync(path.join(dist, 'assets', 'grande-abc123.js.br'), zlib.brotliCompressSync(GRANDE));
  fs.writeFileSync(path.join(dist, 'assets', 'grande-abc123.js.gz'), zlib.gzipSync(GRANDE));
  fs.writeFileSync(path.join(base, 'secreto.txt'), MARCA);
  config.webDist = dist;
  initDb();
  app = buildApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  puerto = (app.server.address() as net.AddressInfo).port;
});

afterAll(async () => {
  await app.close();
  closeDb();
  config.webDist = webDistOriginal;
  fs.rmSync(base, { recursive: true, force: true });
});

/** Petición HTTP cruda: la ruta va tal cual, sin la normalización de `inject` ni de `fetch`. */
function cruda(ruta: string): Promise<{ status: number; headers: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(puerto, '127.0.0.1');
    let datos = '';
    socket.on('data', (d) => (datos += d.toString('latin1')));
    socket.on('end', () => {
      const corte = datos.indexOf('\r\n\r\n');
      const headers = datos.slice(0, corte);
      resolve({ status: Number(headers.split(' ')[1]), headers, body: datos.slice(corte + 4) });
    });
    socket.on('error', reject);
    socket.write(`GET ${ruta} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
  });
}

describe('web compilada', () => {
  it('la raíz sirve index.html sin caché y con las cabeceras de seguridad', async () => {
    const r = await app.inject({ method: 'GET', url: '/' });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe(INDEX);
    expect(r.headers['content-type']).toMatch(/^text\/html/);
    expect(r.headers['cache-control']).toBe('no-cache, no-store, must-revalidate');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['content-security-policy']).toContain("default-src 'self'");
  });

  it('los assets con hash llevan caché inmutable de un año', async () => {
    const js = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(js.statusCode).toBe(200);
    expect(js.body).toBe('console.log("app");');
    expect(js.headers['content-type']).toMatch(/^(application|text)\/javascript/);
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const css = await app.inject({ method: 'GET', url: '/assets/estilo-abc123.css' });
    expect(css.headers['content-type']).toMatch(/^text\/css/);
    expect(css.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it.each([
    ['gzip, deflate, br', 'br', (b: Buffer) => zlib.brotliDecompressSync(b)],
    ['gzip', 'gzip', (b: Buffer) => zlib.gunzipSync(b)],
  ] as const)('con «%s» sirve la copia en %s, con su tipo y su caché', async (acepta, codificacion, abrir) => {
    const r = await app.inject({ method: 'GET', url: '/assets/grande-abc123.js', headers: { 'accept-encoding': acepta } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-encoding']).toBe(codificacion);
    expect(r.headers['content-type']).toMatch(/^(application|text)\/javascript/);
    expect(r.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(String(r.headers.vary)).toContain('accept-encoding');
    expect(abrir(r.rawPayload).toString()).toBe(GRANDE);
  });

  it('sin compresión en el navegador, o sin copia, sale el fichero normal', async () => {
    const normal = await app.inject({ method: 'GET', url: '/assets/grande-abc123.js' });
    expect(normal.headers['content-encoding']).toBeUndefined();
    expect(normal.body).toBe(GRANDE);
    const sinCopia = await app.inject({ method: 'GET', url: '/assets/estilo-abc123.css', headers: { 'accept-encoding': 'br, gzip' } });
    expect(sinCopia.statusCode).toBe(200);
    expect(sinCopia.headers['content-encoding']).toBeUndefined();
    expect(sinCopia.body).toBe('body{margin:0}');
    const raiz = await app.inject({ method: 'GET', url: '/', headers: { 'accept-encoding': 'br, gzip' } });
    expect(raiz.body).toBe(INDEX);
  });

  it('un asset sin cambios responde 304 con su ETag', async () => {
    const primera = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    const r = await app.inject({ method: 'GET', url: '/assets/app-abc123.js', headers: { 'if-none-match': String(primera.headers.etag) } });
    expect(r.statusCode).toBe(304);
    expect(r.body).toBe('');
  });

  it('HEAD de la raíz responde sin cuerpo', async () => {
    const r = await app.inject({ method: 'HEAD', url: '/' });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe('');
  });

  it('las rutas de la SPA devuelven index.html sin caché', async () => {
    for (const url of ['/projects/abc', '/login?x=1', '/settings', '/assets/no-existe.js']) {
      const r = await app.inject({ method: 'GET', url });
      expect(r.statusCode, url).toBe(200);
      expect(r.body, url).toBe(INDEX);
      expect(r.headers['cache-control'], url).toBe('no-cache, no-store, must-revalidate');
    }
  });

  it('con sesión, la página lleva quién la pide: lo mismo que /api/auth/me, y nada en las públicas', async () => {
    const alta = await app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { email: 'admin@example.com', password: 'contraseña1' },
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    const cookie = String(alta.headers['set-cookie']).split(';')[0];
    const me = (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json();
    expect(me.user.email).toBe('admin@example.com');
    for (const url of ['/', '/?x=1', '/settings', '/web/abc']) {
      const r = await app.inject({ method: 'GET', url, headers: { cookie } });
      expect(r.headers['cache-control'], url).toBe('no-cache, no-store, must-revalidate');
      const dentro = /<script type="application\/json" id="sesion-inicial">(.*?)<\/script><\/head>/.exec(r.body)?.[1];
      expect(JSON.parse(dentro ?? 'null'), url).toEqual(me);
      // Ni la cookie ni su contenido.
      expect(r.body, url).not.toContain(cookie.split('=')[1]);
      expect(r.body.replace(/<script type="application\/json".*?<\/script>/, ''), url).toBe(INDEX);
    }
    for (const url of ['/status/abc', '/acceso?t=abc', '/crear-contrasena?t=abc']) {
      expect((await app.inject({ method: 'GET', url, headers: { cookie } })).body, url).toBe(INDEX);
    }
    // Una sesión que no vale: la página de siempre, y la web pregunta.
    expect((await app.inject({ method: 'GET', url: '/', headers: { cookie: `${cookie.split('=')[0]}=otra` } })).body).toBe(INDEX);
  });

  it('un nombre de cuenta no puede cerrar el bloque de la sesión ni alterar la página', () => {
    const sesion = { user: { id: 'u', workspaceName: '</script><script>alert(1)</script> $& $\'' } };
    const pagina = paginaConSesion(INDEX, sesion);
    expect(pagina).not.toContain('<script>alert');
    const dentro = /id="sesion-inicial">(.*?)<\/script>/.exec(pagina)![1];
    expect(JSON.parse(dentro)).toEqual(sesion);
    expect(paginaConSesion('sin cabecera', sesion)).toBe('sin cabecera');
  });

  it('lo que no existe bajo /api o con otro método es un 404 en JSON', async () => {
    for (const [method, url] of [['GET', '/api/no-existe'], ['POST', '/api/no-existe'], ['POST', '/projects/abc'], ['DELETE', '/']] as const) {
      const r = await app.inject({ method, url });
      expect(r.statusCode, `${method} ${url}`).toBe(404);
      expect(r.json(), `${method} ${url}`).toEqual({ error: 'No encontrado' });
    }
  });
});

describe('recorridos de ruta (peticiones crudas)', () => {
  const rutas = [
    '/../secreto.txt',
    '/assets/../../secreto.txt',
    '/%2e%2e/secreto.txt',
    '/%2E%2E/secreto.txt',
    '/..%2fsecreto.txt',
    '/assets/..%2f..%2fsecreto.txt',
    '/%2e%2e%2fsecreto.txt',
    '/..\\secreto.txt',
    '/%5c..%5csecreto.txt',
    '//../secreto.txt',
    '/assets/%2e%2e/%2e%2e/secreto.txt',
    `/${'../'.repeat(12)}etc/passwd`,
  ];

  it.each(rutas)('%s no sale de la carpeta de la web', async (ruta) => {
    const r = await cruda(ruta);
    expect(r.body).not.toContain(MARCA);
    expect(r.body).not.toMatch(/root:.*:0:0:/);
    expect([200, 400, 403, 404]).toContain(r.status);
    // Si responde 200 es la SPA, nunca otro fichero.
    if (r.status === 200) expect(r.body).toBe(INDEX);
  });

  it('una ruta no canónica no sirve ficheros: la rechaza @fastify/static 10', async () => {
    for (const ruta of ['//assets/app-abc123.js', '/./index.html', '/assets/../index.html', '/assets/./app-abc123.js']) {
      const r = await cruda(ruta);
      expect(r.status, ruta).toBe(403);
      expect(JSON.parse(r.body), ruta).toEqual({ error: 'Forbidden' });
    }
  });
});
