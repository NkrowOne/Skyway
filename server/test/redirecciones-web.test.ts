/**
 * Redirecciones de una web estática: qué reglas valen, cuáles se publican y
 * qué contesta un nginx de verdad (si está instalado) con la configuración que
 * recibe `docker build`.
 */
import { ChildProcess, spawn, spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { closeDb, getService, initDb } from '../src/db';
import { MAX_REDIRECCIONES, Redireccion, mapaRedirecciones, normalizarRedirecciones, redireccionesCsv, redireccionesGuardadas, reglasPublicables } from '../src/redireccionesweb';
import type { ImageConfig, StaticSiteOptions } from '../src/types';
import { huellaOpciones, prepararContexto } from '../src/webestatica';

const una = (desde: string, hacia = '/productos.html') => normalizarRedirecciones([{ desde, hacia }])[0];
const falla = (desde: string, hacia?: string) => expect(() => una(desde, hacia), `${desde} → ${hacia}`).toThrow();
const temporales: string[] = [];
const temporal = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-redir-'));
  temporales.push(d);
  return d;
};
/** Una web con estos archivos y su contexto de compilación. */
async function contexto(archivos: string[], opciones: StaticSiteOptions) {
  const origen = temporal();
  for (const f of archivos) {
    fs.mkdirSync(path.dirname(path.join(origen, f)), { recursive: true });
    fs.writeFileSync(path.join(origen, f), `<!doctype html>${f}`);
  }
  const destino = temporal();
  const ctx = await prepararContexto({ origen, destino, opciones });
  return { ...ctx, destino, conf: fs.readFileSync(path.join(destino, 'default.conf.template'), 'utf8') };
}
afterAll(() => temporales.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

describe('reglas', () => {
  it('admite direcciones antiguas con extensión, parámetros, tildes y espacios, y su forma es estable', () => {
    expect(una('/inmuebles.asp?categoria=1').desde).toBe('/inmuebles.asp?categoria=1');
    expect(una('/index.php?b=2&a=1').desde).toBe('/index.php?a=1&b=2');
    expect(una('/%C3%A1rea%20de%20ni%C3%B1os.html').desde).toBe('/área de niños.html');
    // La misma, como la escribía un servidor antiguo (Latin-1).
    expect(una('/%E1rea%20de%20ni%F1os.html').desde).toBe('/área de niños.html');
    expect(una('/100%25.html?q=a%26b+c').desde).toBe('/100%25.html?q=a%26b c');
    expect(una('/productos/*', '/#contacto')).toEqual({ desde: '/productos/*', hacia: '/#contacto' });
    for (const desde of ['/100%25.html?q=a%26b+c', '/a%3Fb%23c%2Ad', '/área/*', "/o'brien.php"]) {
      const r = una(desde);
      expect(normalizarRedirecciones([r])).toEqual([r]);
    }
  });

  it('el destino es siempre una ruta de la misma web', () => {
    for (const hacia of ['https://otra.web/', '//otra.web/', 'otra', '', '/\\otra.web', '/%5Cotra.web', '/%2Fotra.web', '/a//b', '/../x', '/.git', '/x?y=1', '/x*', '/x#a#b', '/x#"', '/x\ny', '/%0d%0aSet-Cookie:x']) {
      falla('/antigua.php', hacia);
    }
  });

  it('rechaza orígenes que no son una dirección o cubren la web entera', () => {
    for (const desde of ['', 'antigua', '/', '/*', '/?p=1', '/x#y', '/a*b', '/a/*/b', '/a/*?x=1', '/x?', '/x?=1', '/x%', '/x%zz', '/..%2Fx', '/.env', '/a\u0000', '/a\\b', `/${'x'.repeat(500)}`]) falla(desde);
  });

  it('sin repetidas, sin encadenar y con un tope', () => {
    expect(() => normalizarRedirecciones([{ desde: '/A.asp', hacia: '/' }, { desde: '/a.asp', hacia: '/x' }])).toThrow('repetida');
    expect(() => normalizarRedirecciones([{ desde: '/a', hacia: '/b' }, { desde: '/b', hacia: '/c' }])).toThrow('destino final');
    expect(() => una('/a', '/a')).toThrow('destino final');
    const muchas = (n: number) => Array.from({ length: n }, (_, i) => ({ desde: `/a${i}.php`, hacia: '/' }));
    expect(normalizarRedirecciones(muchas(MAX_REDIRECCIONES))).toHaveLength(MAX_REDIRECCIONES);
    expect(() => normalizarRedirecciones(muchas(MAX_REDIRECCIONES + 1))).toThrow('hasta');
  });

  it('rechaza las que, codificadas, no caben en un parámetro de nginx', () => {
    for (const desde of [`/a.asp?x=${'-'.repeat(480)}`, `/${'ñ'.repeat(400)}`]) {
      expect(() => una(desde)).toThrow('Regla 1: la dirección antigua');
      expect(() => una(desde)).toThrow('es demasiado larga para el servidor web');
    }
    expect(() => una('/a.php', `/${'語'.repeat(490)}`)).toThrow('la dirección nueva');
    // Una larga corriente sí cabe.
    una(`/${'a-b-c/'.repeat(60)}x.html?${'id=12345&nombre=casa-en-la-sierra'}`);
  });

  it('una lista guardada que no vale se queda sin efecto', () => {
    expect(redireccionesGuardadas([{ desde: '/a', hacia: '//mal' }])).toEqual([]);
    expect(redireccionesGuardadas('x')).toEqual([]);
    expect(() => mapaRedirecciones([{ patron: '^/a"; } server {', destino: '/' }])).toThrow();
    expect(() => mapaRedirecciones([{ patron: '^/a', destino: '/$host' }])).toThrow();
  });

  it('el CSV lleva las direcciones y el código', () => {
    expect(redireccionesCsv([{ desde: '/a "b".php', hacia: '/' }])).toBe('\ufeff"direccion_antigua";"direccion_nueva";"codigo"\r\n"/a ""b"".php";"/";"301"\r\n');
  });
});

describe('publicación', () => {
  it('no publica la que lleva a una página que no existe ni la que taparía un archivo, y lo dice', async () => {
    const r = await contexto(['index.html', 'productos.html', 'fotos/a.jpg'], {
      redirecciones: [
        { desde: '/vieja.php', hacia: '/no-existe.html' },
        { desde: '/a-carpeta.php', hacia: '/fotos/' },
        { desde: '/productos', hacia: '/' },
        { desde: '/buena.php', hacia: '/productos.html' },
      ],
    });
    expect(r.avisos.join('\n')).toMatch(/vieja\.php.*no existe/);
    expect(r.avisos.join('\n')).toMatch(/a-carpeta\.php.*no existe/);
    expect(r.avisos.join('\n')).toMatch(/«\/productos» existe/);
    expect(r.conf.match(/"~\*/g)).toHaveLength(1);
  });

  it('deja fuera, con su aviso, la que nginx no podría leer y publica las demás', () => {
    const largas = [`/a.asp?x=${'-'.repeat(480)}`, `/${'ñ'.repeat(400)}`].map((desde) => ({ desde, hacia: '/' }));
    const sitio = temporal();
    fs.writeFileSync(path.join(sitio, 'index.html'), 'x');
    const r = reglasPublicables([...largas, { desde: '/vieja.php', hacia: '/' }], sitio, { cleanUrls: true, indicePropio: null });
    expect(r.reglas).toHaveLength(1);
    expect(r.avisos).toHaveLength(2);
    expect(r.avisos[0]).toContain('es demasiado larga para el servidor web');
  });

  it('nada de lo escrito llega tal cual a nginx', async () => {
    const r = await contexto(['index.html'], { redirecciones: [{ desde: '/a";}${PORT}$host{ñ|(.*)', hacia: '/' }].map((x) => ({ ...x, desde: x.desde.replace('*', '%2A') })) });
    const linea = r.conf.split('\n').find((l) => l.includes('"~*'))!;
    expect(linea).toMatch(/^ {4}"~\*\^[\\A-Za-z0-9/()?:|]+" "\/";$/);
  });

  it('sin redirecciones, ni la configuración ni la huella cambian', async () => {
    const sin = await contexto(['index.html'], {});
    expect(sin.conf).not.toContain('redirecciones');
    expect((await contexto(['index.html'], { redirecciones: [] })).conf).toBe(sin.conf);
    expect(huellaOpciones({ redirecciones: [] })).toBe(huellaOpciones({}));
    expect(huellaOpciones({ redirecciones: [{ desde: '/a', hacia: '/' }] })).not.toBe(huellaOpciones({}));
  });
});

const hayNginx = spawnSync('nginx', ['-v']).status === 0;
describe.skipIf(!hayNginx)('con un nginx real', () => {
  const procesos: ChildProcess[] = [];
  afterAll(() => procesos.forEach((p) => p.kill('SIGKILL')));

  async function servir(archivos: string[], opciones: StaticSiteOptions): Promise<(ruta: string) => Promise<{ status: number; location?: string; body: string }>> {
    const { destino, conf } = await contexto(archivos, opciones);
    const libre = http.createServer().listen(0, '127.0.0.1');
    await new Promise((r) => libre.once('listening', r));
    const puerto = (libre.address() as AddressInfo).port;
    await new Promise((r) => libre.close(r));
    // Lo mismo que hace la imagen al arrancar: sustituir el puerto. Y las rutas de la imagen, a la carpeta temporal.
    const servidor = conf
      .replaceAll('${PORT}', `127.0.0.1:${puerto}`)
      .replaceAll('/srv/www', path.join(destino, 'site'))
      .replaceAll('/usr/share/skyway', path.join(destino, 'skyway'))
      .replaceAll('/etc/nginx/skyway.htpasswd', path.join(destino, 'htpasswd'));
    const temporales = ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi'].map((t) => `${t}_temp_path ${destino}/${t};`).join('\n');
    fs.writeFileSync(path.join(destino, 'prueba.conf'), `daemon off;\nmaster_process off;\npid ${destino}/pid;\nerror_log ${destino}/error.log;\nevents {}\nhttp {\naccess_log off;\n${temporales}\n${servidor}\n}\n`);
    fs.chmodSync(destino, 0o755);
    const p = spawn('nginx', ['-c', path.join(destino, 'prueba.conf'), '-e', path.join(destino, 'error.log')], { stdio: 'pipe' });
    procesos.push(p);
    let salida = '';
    p.stderr!.on('data', (d) => (salida += d));
    // `http.request` con la ruta tal cual: `fetch` la normalizaría.
    const pedir = (ruta: string) =>
      new Promise<{ status: number; location?: string; body: string }>((ok, mal) => {
        http
          .get({ host: '127.0.0.1', port: puerto, path: ruta, agent: false }, (res) => {
            let body = '';
            res.on('data', (d) => (body += d));
            res.on('end', () => ok({ status: res.statusCode!, location: res.headers.location, body }));
          })
          .on('error', mal);
      });
    for (let i = 0; ; i++) {
      try {
        await pedir('/.skyway/health');
        return pedir;
      } catch (err) {
        if (i > 50) throw new Error(`nginx no arranca: ${salida || String(err)}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  const ARCHIVOS = ['index.html', 'productos.html', 'obras.html', 'niños.html', 'fotos/a.jpg', 'productos/ficha.html', 'blog/index.html'];
  const REGLAS: Redireccion[] = [
    { desde: '/inmuebles.asp?categoria=1', hacia: '/productos.html' },
    { desde: '/inmuebles.asp?categoria=1&zona=ávila sur', hacia: '/obras.html' },
    { desde: '/inmuebles.asp', hacia: '/' },
    { desde: '/productos/*', hacia: '/productos.html' },
    { desde: '/productos/obra.php', hacia: '/obras.html' },
    { desde: '/área de niños.html', hacia: '/niños.html' },
    { desde: '/contacto.php', hacia: '/#contacto' },
    { desde: '/noticias/*', hacia: '/blog' },
    { desde: '/fotos/*', hacia: '/obras.html' },
    { desde: '/Obras.html', hacia: '/obras.html' },
    { desde: '/foto-1a2b3c4d.jpg', hacia: '/obras.html' },
    { desde: `/${'larga-'.repeat(70)}.php`, hacia: '/' },
  ];

  it('cada dirección antigua responde 301 a su página, y ninguna encadena otra', async () => {
    const pedir = await servir(ARCHIVOS, { redirecciones: REGLAS });
    const casos: [string, string][] = [
      ['/inmuebles.asp', '/'],
      ['/inmuebles.asp?otra=3', '/'],
      ['/inmuebles.asp?categoria=1', '/productos.html'],
      ['/INMUEBLES.ASP?utm=x&categoria=1', '/productos.html'],
      ['/inmuebles.asp?categoria=10', '/'],
      ['/inmuebles.asp?subcategoria=1', '/'],
      ['/inmuebles.asp?zona=%C3%A1vila+sur&categoria=1', '/obras.html'],
      ['/inmuebles.asp?zona=%E1vila%20sur&categoria=1', '/obras.html'],
      ['/productos/', '/productos.html'],
      ['/productos/a/b/c.php?id=3', '/productos.html'],
      ['/productos/obra.php', '/obras.html'],
      ['/%C3%A1rea%20de%20ni%C3%B1os.html', '/ni%C3%B1os.html'],
      ['/%e1rea%20de%20ni%f1os.html', '/ni%C3%B1os.html'],
      ['/contacto.php', '/#contacto'],
      ['/contacto.php/', '/#contacto'],
      ['/noticias/2014/05', '/blog/'],
      ['/fotos/', '/obras.html'],
      ['/Obras.html', '/obras.html'],
      ['/foto-1a2b3c4d.jpg', '/obras.html'],
      [`/${'larga-'.repeat(70)}.php`, '/'],
    ];
    for (const [ruta, destino] of casos) {
      const r = await pedir(ruta);
      expect([r.status, r.location], ruta).toEqual([301, destino]);
      expect((await pedir(destino.split('#')[0])).status, destino).toBe(200);
    }
  });

  it('lo que existe se sirve, y lo que nadie cubre sigue siendo un 404 con la página de Skyway', async () => {
    const pedir = await servir(ARCHIVOS, { redirecciones: REGLAS });
    for (const ruta of ['/', '/productos.html', '/productos/ficha.html', '/productos/ficha', '/fotos/a.jpg', '/blog/']) expect((await pedir(ruta)).status, ruta).toBe(200);
    const nada = await pedir('/nada.php');
    expect(nada.status).toBe(404);
    expect(nada.body).not.toContain('nginx');
    // Una carpeta sin página que ninguna regla cubre: 404, también con la página de Skyway.
    const otra = await servir(['index.html', 'img/a.jpg'], { redirecciones: [{ desde: '/a.php', hacia: '/' }] });
    const carpeta = await otra('/img/');
    expect(carpeta.status).toBe(404);
    expect(carpeta.body).not.toContain('nginx');
    expect((await otra('/.git/config')).status).toBe(404);
  });

  it('en una aplicación de una sola página, y con contraseña', async () => {
    const spa = await servir(['index.html'], { spa: true, redirecciones: [{ desde: '/vieja.php', hacia: '/' }] });
    expect((await spa('/vieja.php')).location).toBe('/');
    expect(await spa('/ruta/de/la/app')).toMatchObject({ status: 200, body: expect.stringContaining('index.html') });
    const hash = `$6$sal$${'a'.repeat(86)}`;
    const cerrada = await servir(['index.html'], { auth: { user: 'ana', hash }, redirecciones: [{ desde: '/vieja.php', hacia: '/' }] });
    expect((await cerrada('/vieja.php')).status).toBe(401);
  });
});

describe('API', () => {
  let app: FastifyInstance;
  let cookie = '';
  const call = async (method: 'POST' | 'PATCH' | 'GET', url: string, body?: unknown) => {
    const r = await app.inject({ method, url, headers: { 'sec-fetch-site': 'same-origin', ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined });
    const c = r.headers['set-cookie'];
    if (c) cookie = String(Array.isArray(c) ? c[0] : c).split(';')[0];
    // El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
    return { status: r.statusCode, json: r.json() as any };
  };
  beforeAll(async () => {
    initDb();
    app = await buildApp();
    await app.ready();
    await call('POST', '/api/auth/setup', { email: 'admin@skyway.test', password: 'contraseña-larga-1' });
  });
  afterAll(async () => {
    await app.close();
    closeDb();
  });

  it('se guardan normalizadas, se leen, se conservan al cambiar otra opción y se retiran con una lista vacía', async () => {
    const p = (await call('POST', '/api/projects', { name: 'Webs' })).json.project.id;
    const alta = await call('POST', `/api/projects/${p}/services`, { type: 'static', name: 'Tienda', deploy: false, redirecciones: [{ desde: '/a%C3%B1o.php', hacia: '/' }] });
    expect(alta.status).toBeLessThan(300);
    const id = alta.json.service.id;
    const guardadas = () => (getService(id)!.config as ImageConfig).staticSite!.redirecciones;
    expect(guardadas()).toEqual([{ desde: '/año.php', hacia: '/' }]);
    const parche = (staticSite: unknown) => call('PATCH', `/api/services/${id}`, { config: { staticSite } });
    expect((await parche({ cleanUrls: false })).status).toBe(200);
    expect(guardadas()).toHaveLength(1);
    const mala = await parche({ redirecciones: [{ desde: '/a.php', hacia: 'https://otra.web' }] });
    expect(mala.status).toBe(400);
    expect(JSON.stringify(mala.json)).toContain('ruta de la misma web');
    expect(guardadas()).toHaveLength(1);
    expect((await parche({ redirecciones: [{ desde: '/b/*', hacia: '/' }] })).json.needsRedeploy).toBe(true);
    expect((await call('GET', `/api/services/${id}`)).json.service.config.staticSite.redirecciones).toEqual([{ desde: '/b/*', hacia: '/' }]);
    await parche({ redirecciones: [] });
    expect(guardadas()).toBeUndefined();
  });
});
