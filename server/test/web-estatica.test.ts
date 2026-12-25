import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import zlib from 'zlib';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { cryptSha512 } from '../src/cryptsha512';
import { closeDb, getService, getSiteAccess, initDb, listDeployments, setSetting } from '../src/db';
import { cancelarPublicaciones, olvidarFallosDeAcceso, publicacionProgramada } from '../src/sitioacceso';
import { borrarSitio, carpetaContenido, esBasura, normalizarRuta } from '../src/sitios';
import { ImageConfig } from '../src/types';
import { fichaDe, paginaDeError } from '../src/paginaerror';
import { CODIGOS_DE_ERROR_PROPIOS, PAGINAS_DE_ERROR, confServidor, huellaOpciones, opcionesWeb, pareceWebEstatica, prepararContexto } from '../src/webestatica';
import { escribirZip } from '../src/zip';

/**
 * Webs estáticas: el almacén de contenido, el ZIP, la configuración de nginx
 * que se genera, las rutas del panel, las credenciales propias de la web y
 * WebDAV. Sin Docker: se prueba todo hasta el contexto de compilación, que es
 * lo que `docker build` recibe.
 */

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** ZIP creado con el `zip` de Info-ZIP: `mi-web/{index.html,css/estilo.css,.DS_Store}`. */
const ZIP_REAL = Buffer.from(
  'UEsDBAoAAAAAAHOVfV0AAAAAAAAAAAAAAAAHAAAAbWktd2ViL1BLAwQKAAAAAABzlX1dgxbcjAEAAAABAAAAEAAAAG1pLXdlYi8uRFNfU3RvcmV4UEsDBBQAAAAIAHOVfV19WZdrJwAAADAAAAARAAAAbWktd2ViL2luZGV4Lmh0bWyzUUzJTy6pLEhVyCjJzbGzKcksyUm188jPSbTRh7BtMgyhfCCDCwBQSwMECgAAAAAAc5V9XQAAAAAAAAAAAAAAAAsAAABtaS13ZWIvY3NzL1BLAwQKAAAAAABzlX1dv2itSg8AAAAPAAAAFQAAAG1pLXdlYi9jc3MvZXN0aWxvLmNzc2JvZHl7bWFyZ2luOjB9ClBLAQIeAwoAAAAAAHOVfV0AAAAAAAAAAAAAAAAHAAAAAAAAAAAAEADtQQAAAABtaS13ZWIvUEsBAh4DCgAAAAAAc5V9XYMW3IwBAAAAAQAAABAAAAAAAAAAAQAAAKSBJQAAAG1pLXdlYi8uRFNfU3RvcmVQSwECHgMUAAAACABzlX1dfVmXaycAAAAwAAAAEQAAAAAAAAABAAAApIFUAAAAbWktd2ViL2luZGV4Lmh0bWxQSwECHgMKAAAAAABzlX1dAAAAAAAAAAAAAAAACwAAAAAAAAAAABAA7UGqAAAAbWktd2ViL2Nzcy9QSwECHgMKAAAAAABzlX1dv2itSg8AAAAPAAAAFQAAAAAAAAABAAAApIHTAAAAbWktd2ViL2Nzcy9lc3RpbG8uY3NzUEsFBgAAAAAFAAUALgEAABUBAAAAAA==',
  'base64',
);

/** ZIP en memoria con el escritor propio. */
async function zipDe(archivos: Record<string, string | Buffer>): Promise<Buffer> {
  const salida = new PassThrough();
  const trozos: Buffer[] = [];
  salida.on('data', (d: Buffer) => trozos.push(d));
  const pendientes = Object.entries(archivos);
  await escribirZip(salida, async () => {
    const siguiente = pendientes.shift();
    return siguiente ? { nombre: siguiente[0], contenido: Buffer.from(siguiente[1]) } : null;
  });
  salida.end();
  return Buffer.concat(trozos);
}

/**
 * ZIP de una sola entrada escrito a mano, para poder mentir en lo que declara:
 * un nombre con `..` o un tamaño que no es el real.
 */
function zipAMano(nombre: string, contenido: Buffer, declarado = contenido.length): Buffer {
  const datos = zlib.deflateRawSync(contenido);
  const n = Buffer.from(nombre, 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x800, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(zlib.crc32(contenido), 14);
  local.writeUInt32LE(datos.length, 18);
  local.writeUInt32LE(declarado, 22);
  local.writeUInt16LE(n.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE((3 << 8) | 20, 4);
  central.writeUInt16LE(20, 6);
  local.copy(central, 8, 6, 30);
  const fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0);
  fin.writeUInt16LE(1, 8);
  fin.writeUInt16LE(1, 10);
  fin.writeUInt32LE(46 + n.length, 12);
  fin.writeUInt32LE(30 + n.length + datos.length, 16);
  return Buffer.concat([local, n, datos, central, n, fin]);
}

let app: FastifyInstance;
let cookie = '';
let projectId = '';
let webId = '';

async function crear(payload: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: `/api/projects/${projectId}/services`, headers: { cookie, ...SAME_ORIGIN }, payload });
}

async function subir(id: string, ruta: string, contenido: string | Buffer, tipo = 'application/octet-stream') {
  return app.inject({
    method: 'PUT',
    url: `/api/services/${id}/site/files?path=${encodeURIComponent(ruta)}`,
    headers: { cookie, ...SAME_ORIGIN, 'content-type': tipo },
    payload: Buffer.from(contenido),
  });
}

async function estado(id: string) {
  const r = await app.inject({ method: 'GET', url: `/api/services/${id}/site`, headers: { cookie } });
  expect(r.statusCode, r.body).toBe(200);
  return JSON.parse(r.body) as {
    files: { path: string; size: number }[];
    dirs: string[];
    bytes: number;
    index: string | null;
    pending: boolean;
    published: boolean;
    access: { username: string } | null;
    endpoints: { dav: string; deploy: string };
  };
}

const basic = (user: string, pass: string) => ({ authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });

beforeAll(async () => {
  initDb();
  app = buildApp();
  await app.ready();
  const setup = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    payload: { email: 'admin@example.com', password: 'contraseña1' },
    headers: SAME_ORIGIN,
  });
  expect(setup.statusCode, setup.body).toBe(200);
  cookie = String(setup.headers['set-cookie']).split(';')[0];
  const project = await app.inject({ method: 'POST', url: '/api/projects', headers: { cookie, ...SAME_ORIGIN }, payload: { name: 'Demo' } });
  projectId = JSON.parse(project.body).project.id as string;

  const web = await crear({ type: 'static', name: 'Mi web', deploy: false });
  expect(web.statusCode, web.body).toBe(201);
  webId = JSON.parse(web.body).service.id as string;
});

afterAll(async () => {
  cancelarPublicaciones();
  // Los despliegues lanzados (fallan sin Docker) terminan antes de cerrar la base.
  await sleep(300);
  await app.close();
  closeDb();
});

describe('contraseña de una web protegida', () => {
  it('genera el mismo hash $6$ que openssl passwd -6', () => {
    expect(cryptSha512('hola', 'abcdefgh')).toBe(
      '$6$abcdefgh$CngzAMEbanh10aE6hwRa1nCfvI2wopNTJKk6Cxrke74KljKqMxkIsIrWl7JAPB.77SCZAE8pVNSXbMOsWgySk0',
    );
  });

  it('con sal aleatoria, cada hash es distinto y tiene la forma que espera nginx', () => {
    const a = cryptSha512('secreto-largo');
    const b = cryptSha512('secreto-largo');
    expect(a).not.toBe(b);
    expect(a).toMatch(/^\$6\$[./0-9A-Za-z]{16}\$[./0-9A-Za-z]{86}$/);
  });
});

describe('rutas del almacén', () => {
  it('normaliza separadores, puntos y la forma Unicode', () => {
    expect(normalizarRuta('/css//estilo.css')).toBe('css/estilo.css');
    expect(normalizarRuta('a\\b\\c.html')).toBe('a/b/c.html');
    expect(normalizarRuta('./x/./y')).toBe('x/y');
    expect(normalizarRuta('')).toBe('');
    // «é» descompuesta (como la envía macOS) y compuesta son el mismo fichero.
    expect(normalizarRuta('cafe\u0301.html')).toBe('caf\u00e9.html');
  });

  it.each(['../fuera', 'a/../../b', 'a/..', 'nul\u0000o', 'salto\nde-linea'])('rechaza %j', (ruta) => {
    expect(() => normalizarRuta(ruta)).toThrow();
  });

  it('reconoce los restos del sistema operativo', () => {
    expect(esBasura('.DS_Store')).toBe(true);
    expect(esBasura('img/Thumbs.db')).toBe(true);
    expect(esBasura('__MACOSX/x')).toBe(true);
    expect(esBasura('img/._foto.png')).toBe(true);
    expect(esBasura('index.html')).toBe(false);
  });
});

describe('configuración de nginx', () => {
  const base = { opciones: opcionesWeb({}), indice: null, pagina404: false };

  it('las imágenes y las letras se guardan diez minutos; las páginas y los estilos se comprueban siempre', () => {
    const conf = confServidor(base);
    const cache = (nombre: string) => {
      // Como nginx: la primera expresión regular que encaja y, si ninguna, el bloque general.
      for (const [, re, dentro] of conf.matchAll(/location ~\* "(.+?)" \{([\s\S]*?)\n    \}/g)) if (new RegExp(re, 'i').test(nombre)) return dentro;
      return conf.slice(conf.indexOf('location / {'));
    };
    expect(cache('/fotos/local.webp')).toContain('max-age=600, stale-while-revalidate=86400');
    expect(cache('/letra.woff2')).toContain('max-age=600');
    expect(cache('/foto-3f9a1c2b.webp')).toContain('immutable');
    for (const n of ['/index.html', '/estilos.css', '/app.js', '/']) expect(cache(n), n).toContain('max-age=0, must-revalidate');
  });

  it('con contraseña, ninguna caché compartida guarda nada', () => {
    const conf = confServidor({ ...base, opciones: { ...opcionesWeb({}), auth: { user: 'ana', hash: 'x' } } });
    expect(conf).toContain('"private, max-age=600, stale-while-revalidate=86400"');
    expect(conf).toContain('"private, max-age=31536000, immutable"');
    expect(conf).not.toContain('Cache-Control "public');
  });

  it('por defecto: URLs sin extensión, ocultos fuera y la sonda de Skyway', () => {
    const conf = confServidor(base);
    expect(conf).toContain('listen ${PORT};');
    expect(conf).toContain('try_files $uri $uri/ $uri.html =404;');
    expect(conf).toContain('location = /.skyway/health');
    expect(conf).toContain('location ~ /\\.(?!well-known/)');
    expect(conf).toContain('error_page 404 /.skyway/404.html;');
    expect(conf).toContain('text/javascript js mjs;');
    expect(conf).not.toContain('auth_basic_user_file');
  });

  it('aplicación de una sola página: lo que no existe sirve la página de inicio', () => {
    expect(confServidor({ ...base, opciones: opcionesWeb({ spa: true }) })).toContain('try_files $uri $uri/ /index.html;');
  });

  it('sin URLs limpias no se prueba con .html', () => {
    expect(confServidor({ ...base, opciones: opcionesWeb({ cleanUrls: false }) })).toContain('try_files $uri $uri/ =404;');
  });

  it('la protección por contraseña deja fuera la sonda', () => {
    const hash = cryptSha512('una-contraseña');
    const conf = confServidor({ ...base, opciones: opcionesWeb({ auth: { user: 'cliente', hash } }) });
    expect(conf).toContain('auth_basic_user_file /etc/nginx/skyway.htpasswd;');
    expect(conf).toMatch(/location = \/\.skyway\/health \{[^}]*auth_basic off;/);
  });

  it('un hash que no es de crypt no activa la protección', () => {
    expect(opcionesWeb({ auth: { user: 'x', hash: 'texto; include /etc/passwd' } }).auth).toBeNull();
  });

  it('la página 404 de la web y una página de inicio propia', () => {
    const conf = confServidor({ ...base, indice: 'informe.html', pagina404: true });
    expect(conf).toContain('index index.html index.htm "informe.html";');
    expect(conf).toContain('error_page 404 /404.html;');
    expect(conf).not.toContain('/usr/share/skyway/404.html');
    // Las demás páginas de error siguen siendo las de Skyway.
    expect(conf).toContain('error_page 403 =404 /404.html;');
    expect(conf).toContain('error_page 500 /.skyway/500.html;');
  });

  it('los errores que responde nginx salen con la página de Skyway, que no se puede pedir directamente', () => {
    const conf = confServidor(base);
    expect(conf).toContain('error_page 404 /.skyway/404.html;');
    // Una carpeta sin página de inicio es un «no encontrado» para quien visita.
    expect(conf).toContain('error_page 403 =404 /.skyway/404.html;');
    expect(conf).toContain('error_page 405 /.skyway/405.html;');
    expect(conf).toContain('error_page 500 /.skyway/500.html;');
    for (const codigo of [404, 405, 500]) {
      expect(conf).toContain(`location = /.skyway/${codigo}.html {\n        internal;\n        alias /usr/share/skyway/${codigo}.html;\n    }`);
    }
    // Sin contraseña no hay 401 que pintar.
    expect(conf).not.toContain('401');
    expect(conf).not.toContain('auth_basic_user_file');
    // Ningún código cambia: la página no convierte un error en un 200.
    expect(conf).not.toMatch(/error_page \d+ =200/);
  });

  it('con contraseña: la página de «Acceso restringido», y ninguna página de error la pide', () => {
    const conf = confServidor({ ...base, opciones: opcionesWeb({ auth: { user: 'cliente', hash: cryptSha512('una-contraseña') } }) });
    expect(conf).toContain('error_page 401 /.skyway/401.html;');
    for (const codigo of CODIGOS_DE_ERROR_PROPIOS) {
      expect(conf).toContain(
        `location = /.skyway/${codigo}.html {\n        internal;\n        auth_basic off;\n        alias /usr/share/skyway/${codigo}.html;\n    }`,
      );
    }
    // La web sí la pide.
    expect(conf).toMatch(/\n    auth_basic "Acceso restringido";\n    auth_basic_user_file \/etc\/nginx\/skyway\.htpasswd;\n/);
  });

  it('las páginas son las mismas que las de las demás webs alojadas', () => {
    expect([...PAGINAS_DE_ERROR.keys()]).toEqual([401, 404, 405, 500]);
    for (const [codigo, html] of PAGINAS_DE_ERROR) expect(html).toBe(paginaDeError(fichaDe(codigo)));
    // Cambiar lo que se genera obliga a reconstruir las webs: la huella lleva la versión del generador.
    expect(JSON.parse(huellaOpciones({}))[0]).toBe(4);
  });
});

describe('contexto de compilación', () => {
  let dir = '';
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyway-web-ctx-'));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('copia la web sin ocultos, sin restos y sin enlaces que salen de ella', async () => {
    const origen = path.join(dir, 'origen');
    fs.mkdirSync(path.join(origen, '.git'), { recursive: true });
    fs.mkdirSync(path.join(origen, '.well-known'), { recursive: true });
    fs.mkdirSync(path.join(origen, 'css'), { recursive: true });
    fs.writeFileSync(path.join(origen, 'index.html'), '<h1>hola</h1>');
    fs.writeFileSync(path.join(origen, 'css', 'a.css'), 'a{}');
    fs.writeFileSync(path.join(origen, '.env'), 'SECRETO=1');
    fs.writeFileSync(path.join(origen, '.git', 'config'), 'x');
    fs.writeFileSync(path.join(origen, '.well-known', 'security.txt'), 'Contact: x');
    fs.writeFileSync(path.join(origen, '.DS_Store'), 'x');
    fs.writeFileSync(path.join(dir, 'secreto.txt'), 'FUERA');
    fs.symlinkSync(path.join(dir, 'secreto.txt'), path.join(origen, 'enlace.txt'));
    fs.symlinkSync(path.join(origen, 'css', 'a.css'), path.join(origen, 'copia.css'));

    const destino = path.join(dir, 'ctx');
    const ctx = await prepararContexto({ origen, destino, opciones: { auth: { user: 'u', hash: cryptSha512('contraseña') } } });
    const sitio = path.join(destino, 'site');
    expect(fs.readdirSync(sitio).sort()).toEqual(['.well-known', 'copia.css', 'css', 'index.html']);
    expect(fs.readFileSync(path.join(sitio, 'copia.css'), 'utf8')).toBe('a{}');
    expect(fs.lstatSync(path.join(sitio, 'copia.css')).isSymbolicLink()).toBe(false);
    expect(ctx.files).toBe(4);
    expect(ctx.indice).toBe('index.html');
    expect(ctx.vacia).toBe(false);
    expect(ctx.avisos.join(' ')).toContain('enlaces simbólicos');

    const dockerfile = fs.readFileSync(path.join(destino, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('FROM nginx:stable-alpine');
    expect(dockerfile).toContain('COPY site/ /srv/www/');
    // El `$` del filtro va escapado: en un Dockerfile abriría una variable.
    expect(dockerfile).toContain('ENV NGINX_ENVSUBST_FILTER="^PORT\\$"');
    // Legible por el usuario con el que sirve nginx, sea cual sea la máscara del proceso.
    expect(fs.statSync(path.join(sitio, 'index.html')).mode & 0o777).toBe(0o644);
    expect(fs.statSync(path.join(sitio, 'css')).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(destino, 'skyway', '404.html')).mode & 0o777).toBe(0o644);
    expect(dockerfile).toContain('COPY htpasswd /etc/nginx/skyway.htpasswd');
    expect(fs.readFileSync(path.join(destino, 'htpasswd'), 'utf8')).toMatch(/^u:\$6\$/);
    expect(fs.existsSync(path.join(destino, 'default.conf.template'))).toBe(true);
    expect(fs.existsSync(path.join(destino, 'skyway', '404.html'))).toBe(true);
    // Todas las páginas de error van en la imagen, también las que esta web no usa.
    expect(fs.readdirSync(path.join(destino, 'skyway')).sort()).toEqual(['401.html', '404.html', '405.html', '500.html']);
    for (const [codigo, html] of PAGINAS_DE_ERROR) {
      expect(fs.readFileSync(path.join(destino, 'skyway', `${codigo}.html`), 'utf8')).toBe(html);
      expect(fs.statSync(path.join(destino, 'skyway', `${codigo}.html`)).mode & 0o777).toBe(0o644);
    }
    expect(dockerfile).toContain('skyway/ /usr/share/skyway/');
    const plantilla = fs.readFileSync(path.join(destino, 'default.conf.template'), 'utf8');
    expect(plantilla).toContain('error_page 401 /.skyway/401.html;');
  });

  it('una web vacía publica la página «Web en preparación»', async () => {
    const destino = path.join(dir, 'ctx-vacia');
    const ctx = await prepararContexto({ origen: path.join(dir, 'no-existe'), destino, opciones: {} });
    expect(ctx.vacia).toBe(true);
    expect(fs.readFileSync(path.join(destino, 'site', 'index.html'), 'utf8')).toContain('Web en preparación');
    expect(fs.existsSync(path.join(destino, 'htpasswd'))).toBe(false);
  });

  it('con una sola página y sin index.html, esa es la de inicio', async () => {
    const origen = path.join(dir, 'una');
    fs.mkdirSync(origen, { recursive: true });
    fs.writeFileSync(path.join(origen, 'informe.html'), '<p>informe</p>');
    const destino = path.join(dir, 'ctx-una');
    const ctx = await prepararContexto({ origen, destino, opciones: {} });
    expect(ctx.indice).toBe('informe.html');
    expect(fs.readFileSync(path.join(destino, 'default.conf.template'), 'utf8')).toContain('"informe.html"');
  });

  it('distingue una carpeta de solo páginas de una aplicación', () => {
    const web = path.join(dir, 'solo-web');
    fs.mkdirSync(web, { recursive: true });
    fs.writeFileSync(path.join(web, 'index.html'), 'x');
    expect(pareceWebEstatica(web)).toBe(true);
    fs.writeFileSync(path.join(web, 'package.json'), '{}');
    expect(pareceWebEstatica(web)).toBe(false);
    expect(pareceWebEstatica(path.join(dir, 'no-existe'))).toBe(false);
  });
});

describe('alta de una web estática', () => {
  it('es un servicio de imagen con sus opciones, su puerto y su sonda, sin desplegar', async () => {
    const service = getService(webId)!;
    const cfg = service.config as ImageConfig;
    expect(service.type).toBe('image');
    expect(cfg.staticSite).toEqual({});
    expect(cfg.port).toBe(80);
    expect(cfg.healthcheckPath).toBe('/.skyway/health');
    expect(listDeployments(webId)).toHaveLength(0);
    const e = await estado(webId);
    expect(e.files).toEqual([]);
    expect(e.published).toBe(false);
    expect(e.endpoints.dav).toMatch(/\/dav\/$/);
  });

  it('sin `deploy: false` se despliega al crearla', async () => {
    const r = await crear({ type: 'static', name: 'Otra web', spa: true });
    expect(r.statusCode, r.body).toBe(201);
    const body = JSON.parse(r.body);
    expect(body.deployment).not.toBeNull();
    expect(body.service.config.staticSite).toEqual({ spa: true });
    await sleep(200);
  });

  it('con `autoDomain` y dominio raíz, la web nace con su dirección', async () => {
    setSetting('rootDomain', 'webs.example.com');
    try {
      const una = await crear({ type: 'static', name: 'Floristería Luna', deploy: false, autoDomain: true });
      expect(una.statusCode, una.body).toBe(201);
      expect(JSON.parse(una.body).service.config.domains).toEqual(['floristeria-luna.webs.example.com']);
      // Otra con el mismo nombre: la dirección ya está en uso y recibe un sufijo.
      const otra = await crear({ type: 'static', name: 'Floristería Luna', deploy: false, autoDomain: true });
      const dominios = JSON.parse(otra.body).service.config.domains as string[];
      expect(dominios).toHaveLength(1);
      expect(dominios[0]).toMatch(/^floristeria-luna-[a-z0-9]{4}\.webs\.example\.com$/);
      // Con un dominio escrito a mano, ese es el que vale.
      const propia = await crear({ type: 'static', name: 'Con dominio', deploy: false, autoDomain: true, domains: ['tienda.example.org'] });
      expect(JSON.parse(propia.body).service.config.domains).toEqual(['tienda.example.org']);
    } finally {
      setSetting('rootDomain', null);
    }
    // Sin dominio raíz no hay dirección que dar: se crea sin ella.
    const sin = await crear({ type: 'static', name: 'Sin raíz', deploy: false, autoDomain: true });
    expect(JSON.parse(sin.body).service.config.domains).toEqual([]);
  });

  it('las rutas del contenido no existen para otros servicios', async () => {
    const img = await crear({ type: 'image', name: 'nginx', image: 'nginx:alpine', port: 80 });
    const id = JSON.parse(img.body).service.id as string;
    await sleep(200);
    const r = await app.inject({ method: 'GET', url: `/api/services/${id}/site`, headers: { cookie } });
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.body).code).toBe('no_es_web');
  });

  it('sin sesión no se puede leer ni subir', async () => {
    expect((await app.inject({ method: 'GET', url: `/api/services/${webId}/site` })).statusCode).toBe(401);
    const r = await app.inject({
      method: 'PUT',
      url: `/api/services/${webId}/site/files?path=x.html`,
      headers: { 'content-type': 'text/html' },
      payload: 'x',
    });
    expect(r.statusCode).toBe(401);
    expect(fs.existsSync(path.join(carpetaContenido(webId), 'x.html'))).toBe(false);
  });
});

describe('contenido desde el panel', () => {
  it('sube archivos de cualquier tipo, crea las carpetas y los lista', async () => {
    expect((await subir(webId, 'index.html', '<h1>Hola</h1>', 'text/html')).statusCode).toBe(201);
    // Un JSON y un texto se guardan tal cual: no se analizan como cuerpo de la API.
    expect((await subir(webId, 'datos/config.json', '{"a":1}', 'application/json')).statusCode).toBe(201);
    expect((await subir(webId, 'notas.txt', 'hola', 'text/plain')).statusCode).toBe(201);
    const repetido = await subir(webId, 'index.html', '<h1>Hola de nuevo</h1>', 'text/html');
    expect(repetido.statusCode).toBe(200);
    expect(JSON.parse(repetido.body).created).toBe(false);

    const e = await estado(webId);
    expect(e.files.map((f) => f.path)).toEqual(['datos/config.json', 'index.html', 'notas.txt']);
    expect(e.dirs).toEqual(['datos']);
    expect(e.index).toBe('index.html');
    expect(e.pending).toBe(true);
    expect(fs.readFileSync(path.join(carpetaContenido(webId), 'datos', 'config.json'), 'utf8')).toBe('{"a":1}');
  });

  it('rechaza las rutas que salen de la web', async () => {
    for (const ruta of ['../fuera.html', 'a/../../b.html']) {
      const r = await subir(webId, ruta, 'x');
      expect(r.statusCode, ruta).toBe(400);
    }
    expect(fs.existsSync(path.join(carpetaContenido(webId), '..', 'fuera.html'))).toBe(false);
  });

  it('un archivo no puede ocupar el sitio de una carpeta, ni al revés', async () => {
    expect((await subir(webId, 'datos', 'x')).statusCode).toBe(409);
    expect((await subir(webId, 'index.html/dentro.txt', 'x')).statusCode).toBe(409);
  });

  it('descarga un archivo como adjunto, nunca como página', async () => {
    const r = await app.inject({ method: 'GET', url: `/api/services/${webId}/site/file?path=index.html`, headers: { cookie } });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe('<h1>Hola de nuevo</h1>');
    expect(r.headers['content-type']).toBe('application/octet-stream');
    expect(r.headers['content-disposition']).toContain('attachment');
    const falta = await app.inject({ method: 'GET', url: `/api/services/${webId}/site/file?path=no.html`, headers: { cookie } });
    expect(falta.statusCode).toBe(404);
  });

  it('mueve, crea carpetas y elimina', async () => {
    const post = (accion: string, payload: unknown) =>
      app.inject({ method: 'POST', url: `/api/services/${webId}/site/${accion}`, headers: { cookie, ...SAME_ORIGIN }, payload: payload as object });
    expect((await post('move', { from: 'notas.txt', to: 'docs/notas.txt' })).statusCode).toBe(200);
    expect((await post('move', { from: 'docs/notas.txt', to: 'index.html' })).statusCode).toBe(409);
    expect((await post('mkdir', { path: 'img/iconos' })).statusCode).toBe(200);
    expect((await post('delete', { paths: ['datos', 'no-existe.txt'] })).statusCode).toBe(200);
    const e = await estado(webId);
    expect(e.files.map((f) => f.path)).toEqual(['docs/notas.txt', 'index.html']);
    expect(e.dirs).toEqual(['docs', 'img', 'img/iconos']);
    expect((await post('delete', { paths: ['../../skyway.db'] })).statusCode).toBe(400);
  });

  it('publicar lanza un despliegue normal del servicio', async () => {
    const r = await app.inject({ method: 'POST', url: `/api/services/${webId}/site/publish`, headers: { cookie, ...SAME_ORIGIN } });
    expect(r.statusCode, r.body).toBe(202);
    const dep = JSON.parse(r.body).deployment;
    expect(dep.trigger).toBe('publicacion');
    await sleep(300);
    // Sin Docker el despliegue falla, pero existe y es del servicio.
    expect(listDeployments(webId).map((d) => d.id)).toContain(dep.id);
  });
});

describe('ZIP', () => {
  it('un ZIP de escritorio: quita la carpeta que lo envuelve y los restos del sistema', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/services/${webId}/site/zip?replace=1`,
      headers: { cookie, ...SAME_ORIGIN, 'content-type': 'application/zip' },
      payload: ZIP_REAL,
    });
    expect(r.statusCode, r.body).toBe(201);
    const body = JSON.parse(r.body);
    expect(body.files).toBe(2);
    expect(body.strippedRoot).toBe('mi-web');
    expect(body.skipped).toBe(1);
    const e = await estado(webId);
    // `replace` sustituye todo: lo que había antes ya no está.
    expect(e.files.map((f) => f.path)).toEqual(['css/estilo.css', 'index.html']);
    expect(fs.readFileSync(path.join(carpetaContenido(webId), 'index.html'), 'utf8')).toContain('<h1>Hola</h1>');
  });

  it('sin `replace`, añade y pisa lo que se llame igual', async () => {
    const zip = await zipDe({ 'index.html': '<h1>Nueva</h1>', 'img/logo.svg': '<svg/>' });
    const r = await app.inject({
      method: 'POST',
      url: `/api/services/${webId}/site/zip`,
      headers: { cookie, ...SAME_ORIGIN, 'content-type': 'application/zip' },
      payload: zip,
    });
    expect(r.statusCode, r.body).toBe(201);
    const e = await estado(webId);
    expect(e.files.map((f) => f.path)).toEqual(['css/estilo.css', 'img/logo.svg', 'index.html']);
    expect(fs.readFileSync(path.join(carpetaContenido(webId), 'index.html'), 'utf8')).toBe('<h1>Nueva</h1>');
  });

  it('un ZIP con `..` no extrae nada', async () => {
    const antes = (await estado(webId)).files.length;
    const r = await app.inject({
      method: 'POST',
      url: `/api/services/${webId}/site/zip`,
      headers: { cookie, ...SAME_ORIGIN, 'content-type': 'application/zip' },
      payload: zipAMano('../../fuera.html', Buffer.from('x')),
    });
    expect(r.statusCode, r.body).toBe(400);
    expect(JSON.parse(r.body).error).toContain('ruta no válida');
    expect((await estado(webId)).files.length).toBe(antes);
  });

  it('una entrada que se expande más de lo que declara se rechaza', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/services/${webId}/site/zip`,
      headers: { cookie, ...SAME_ORIGIN, 'content-type': 'application/zip' },
      payload: zipAMano('bomba.html', Buffer.alloc(5_000_000, 0x61), 10),
    });
    expect(r.statusCode, r.body).toBe(400);
    expect(fs.existsSync(path.join(carpetaContenido(webId), 'bomba.html'))).toBe(false);
  });

  it('lo que no es un ZIP se dice con claridad', async () => {
    const r = await app.inject({
      method: 'POST',
      url: `/api/services/${webId}/site/zip`,
      headers: { cookie, ...SAME_ORIGIN, 'content-type': 'application/zip' },
      payload: Buffer.from('esto no es un zip, es texto de relleno para pasar del mínimo'),
    });
    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.body).error).toContain('ZIP válido');
  });

  it('descarga la web entera en un ZIP que se puede volver a subir', async () => {
    const r = await app.inject({ method: 'GET', url: `/api/services/${webId}/site/download`, headers: { cookie } });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('application/zip');
    const otra = await crear({ type: 'static', name: 'Copia', deploy: false });
    const copiaId = JSON.parse(otra.body).service.id as string;
    const subida = await app.inject({
      method: 'POST',
      url: `/api/services/${copiaId}/site/zip?replace=1`,
      headers: { cookie, ...SAME_ORIGIN, 'content-type': 'application/zip' },
      payload: r.rawPayload,
    });
    expect(subida.statusCode, subida.body).toBe(201);
    expect((await estado(copiaId)).files.map((f) => f.path)).toEqual(['css/estilo.css', 'img/logo.svg', 'index.html']);
  });
});

describe('opciones de la web en Ajustes', () => {
  const patch = (payload: Record<string, unknown>) =>
    app.inject({ method: 'PATCH', url: `/api/services/${webId}`, headers: { cookie, ...SAME_ORIGIN }, payload });

  it('la contraseña se guarda como hash y la API no lo devuelve', async () => {
    const r = await patch({ config: { staticSite: { spa: true, auth: { user: 'cliente', password: 'contraseña-segura' } } } });
    expect(r.statusCode, r.body).toBe(200);
    const body = JSON.parse(r.body);
    expect(body.needsRedeploy).toBe(true);
    expect(body.service.config.staticSite).toEqual({ spa: true, auth: { user: 'cliente' } });
    expect(r.body).not.toContain('$6$');
    const guardado = (getService(webId)!.config as ImageConfig).staticSite!;
    expect(guardado.auth!.hash).toMatch(/^\$6\$/);

    const leido = await app.inject({ method: 'GET', url: `/api/services/${webId}`, headers: { cookie } });
    expect(leido.body).not.toContain('$6$');
    const lista = await app.inject({ method: 'GET', url: `/api/projects/${projectId}`, headers: { cookie } });
    expect(lista.body).not.toContain('$6$');
  });

  it('cambiar el usuario sin contraseña conserva la que había; null la quita', async () => {
    const antes = (getService(webId)!.config as ImageConfig).staticSite!.auth!.hash;
    expect((await patch({ config: { staticSite: { auth: { user: 'otro' } } } })).statusCode).toBe(200);
    expect((getService(webId)!.config as ImageConfig).staticSite!.auth).toEqual({ user: 'otro', hash: antes });
    expect((await patch({ config: { staticSite: { auth: null, spa: false } } })).statusCode).toBe(200);
    // Sin opciones, el objeto sigue: es lo que marca al servicio como web.
    expect((getService(webId)!.config as ImageConfig).staticSite).toEqual({});
  });

  it('sin contraseña previa, proteger exige una; y corta no vale', async () => {
    expect((await patch({ config: { staticSite: { auth: { user: 'x' } } } })).statusCode).toBe(400);
    expect((await patch({ config: { staticSite: { auth: { user: 'x', password: 'corta' } } } })).statusCode).toBe(400);
    expect((await patch({ config: { staticSite: { auth: { user: 'con espacio', password: 'contraseña-segura' } } } })).statusCode).toBe(400);
  });

  it('la imagen, el puerto y el comando de una web no se cambian', async () => {
    const r = await patch({ config: { image: 'alpine', port: 9999, startCmd: 'sh', volumes: [{ containerPath: '/data' }] } });
    expect(r.statusCode, r.body).toBe(200);
    const cfg = getService(webId)!.config as ImageConfig;
    expect(cfg.image).toBe('nginx:stable-alpine');
    expect(cfg.port).toBe(80);
    expect(cfg.startCmd).toBeUndefined();
    expect(cfg.volumes).toBeUndefined();
  });

  it('un repositorio se puede publicar como web estática', async () => {
    const r = await crear({ type: 'git', name: 'landing', repoUrl: 'https://github.com/x/landing', builder: 'static', staticSite: { spa: true } });
    expect(r.statusCode, r.body).toBe(201);
    const cfg = JSON.parse(r.body).service.config;
    expect(cfg.builder).toBe('static');
    expect(cfg.staticSite).toEqual({ spa: true });
    await sleep(200);
  });
});

describe('credenciales propias de la web', () => {
  let usuario = '';
  let clave = '';

  it('se crean desde el panel y la contraseña solo se ve entonces', async () => {
    const r = await app.inject({ method: 'POST', url: `/api/services/${webId}/site/access`, headers: { cookie, ...SAME_ORIGIN } });
    expect(r.statusCode, r.body).toBe(200);
    ({ username: usuario, password: clave } = JSON.parse(r.body));
    expect(usuario).toMatch(/^mi-web-[a-z0-9]{5}$/);
    expect(clave).toHaveLength(28);
    expect(getSiteAccess(webId)!.secret_hash).not.toContain(clave);
    const e = await estado(webId);
    expect(e.access!.username).toBe(usuario);
    expect(JSON.stringify(e)).not.toContain(clave);
  });

  it('publican la web con un ZIP: sustituye el contenido y despliega', async () => {
    const zip = await zipDe({ 'index.html': '<h1>Desde un script</h1>', 'a/b.html': 'b' });
    const antes = listDeployments(webId).length;
    const r = await app.inject({
      method: 'POST',
      url: '/api/hosting/deploy',
      headers: { ...basic(usuario, clave), 'content-type': 'application/zip' },
      payload: zip,
    });
    expect(r.statusCode, r.body).toBe(201);
    const body = JSON.parse(r.body);
    expect(body.files).toBe(2);
    expect(body.deploymentId).toBeTruthy();
    expect((await estado(webId)).files.map((f) => f.path)).toEqual(['a/b.html', 'index.html']);
    await sleep(300);
    const deps = listDeployments(webId);
    expect(deps.length).toBe(antes + 1);
    expect(deps[0].trigger).toBe('credenciales');
  });

  it('sin credenciales o con otras, 401 y nada cambia', async () => {
    const zip = await zipDe({ 'index.html': 'intruso' });
    const sin = await app.inject({ method: 'POST', url: '/api/hosting/deploy', headers: { 'content-type': 'application/zip' }, payload: zip });
    expect(sin.statusCode).toBe(401);
    expect(sin.headers['www-authenticate']).toContain('Basic');
    const mal = await app.inject({
      method: 'POST',
      url: '/api/hosting/deploy',
      headers: { ...basic(usuario, 'no-es-la-clave'), 'content-type': 'application/zip' },
      payload: zip,
    });
    expect(mal.statusCode).toBe(401);
    expect(fs.readFileSync(path.join(carpetaContenido(webId), 'index.html'), 'utf8')).toBe('<h1>Desde un script</h1>');
    olvidarFallosDeAcceso();
  });

  it('una página de otro sitio no puede usar las credenciales que recuerda el navegador', async () => {
    const zip = await zipDe({ 'index.html': 'desde otra página' });
    for (const cabeceras of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'https://sitio-ajeno.example' }]) {
      const r = await app.inject({
        method: 'POST',
        url: '/api/hosting/deploy',
        headers: { ...basic(usuario, clave), ...cabeceras, 'content-type': 'text/plain' },
        payload: zip,
      });
      expect(r.statusCode, JSON.stringify(cabeceras)).toBe(403);
    }
    const dav = await app.inject({
      method: 'DELETE',
      url: '/dav/index.html',
      headers: { ...basic(usuario, clave), 'sec-fetch-site': 'cross-site' },
    });
    expect(dav.statusCode).toBe(403);
    expect(fs.readFileSync(path.join(carpetaContenido(webId), 'index.html'), 'utf8')).toBe('<h1>Desde un script</h1>');
  });

  it('las credenciales de una web no sirven para el panel', async () => {
    const r = await app.inject({ method: 'GET', url: `/api/services/${webId}/site`, headers: basic(usuario, clave) });
    expect(r.statusCode).toBe(401);
  });

  it('una contraseña nueva conserva el usuario e invalida la anterior', async () => {
    const r = await app.inject({ method: 'POST', url: `/api/services/${webId}/site/access`, headers: { cookie, ...SAME_ORIGIN } });
    const nuevas = JSON.parse(r.body);
    expect(nuevas.username).toBe(usuario);
    expect(nuevas.password).not.toBe(clave);
    const vieja = await app.inject({ method: 'PROPFIND' as 'GET', url: '/dav/', headers: basic(usuario, clave) });
    expect(vieja.statusCode).toBe(401);
    clave = nuevas.password;
    olvidarFallosDeAcceso();
  });

  it('tras muchos fallos, la IP queda bloqueada también con la contraseña buena', async () => {
    for (let i = 0; i < 20; i++) {
      await app.inject({ method: 'PROPFIND' as 'GET', url: '/dav/', headers: basic(usuario, `mal-${i}`) });
    }
    const r = await app.inject({ method: 'PROPFIND' as 'GET', url: '/dav/', headers: basic(usuario, clave) });
    expect(r.statusCode).toBe(429);
    olvidarFallosDeAcceso();
    expect((await app.inject({ method: 'PROPFIND' as 'GET', url: '/dav/', headers: basic(usuario, clave) })).statusCode).toBe(207);
  });

  describe('WebDAV', () => {
    const dav = (method: string, url: string, extra: Record<string, string> = {}, payload?: string | Buffer) =>
      app.inject({ method: method as 'GET', url, headers: { ...basic(usuario, clave), ...extra }, ...(payload !== undefined ? { payload } : {}) });

    it('OPTIONS anuncia WebDAV sin pedir credenciales; lo demás las pide', async () => {
      const o = await app.inject({ method: 'OPTIONS', url: '/dav/' });
      expect(o.statusCode).toBe(200);
      expect(o.headers.dav).toBe('1, 2');
      expect(String(o.headers.allow)).toContain('PROPFIND');
      const p = await app.inject({ method: 'PROPFIND' as 'GET', url: '/dav/' });
      expect(p.statusCode).toBe(401);
      expect(p.headers['www-authenticate']).toContain('Basic');
    });

    it('lista la raíz de la web con sus carpetas y archivos', async () => {
      const r = await dav('PROPFIND', '/dav/', { depth: '1', 'content-type': 'application/xml' }, '<?xml version="1.0"?><propfind xmlns="DAV:"><allprop/></propfind>');
      expect(r.statusCode).toBe(207);
      expect(r.headers['content-type']).toContain('application/xml');
      expect(r.body).toContain('<D:href>/dav/</D:href>');
      expect(r.body).toContain('<D:href>/dav/index.html</D:href>');
      expect(r.body).toContain('<D:href>/dav/a/</D:href>');
      expect(r.body).not.toContain('/dav/a/b.html');
      const cero = await dav('PROPFIND', '/dav/', { depth: '0' });
      expect(cero.body).not.toContain('index.html');
    });

    it('sube, lee, crea carpetas, mueve, copia y elimina', async () => {
      const put = await dav('PUT', '/dav/nueva%20p%C3%A1gina.html', { 'content-type': 'text/html' }, '<p>dav</p>');
      expect(put.statusCode).toBe(201);
      expect(fs.readFileSync(path.join(carpetaContenido(webId), 'nueva página.html'), 'utf8')).toBe('<p>dav</p>');
      expect((await dav('PUT', '/dav/nueva%20p%C3%A1gina.html', {}, '<p>dav 2</p>')).statusCode).toBe(204);

      const get = await dav('GET', '/dav/nueva%20p%C3%A1gina.html');
      expect(get.statusCode).toBe(200);
      expect(get.body).toBe('<p>dav 2</p>');
      // Contenido del usuario en el origen del panel: adjunto y sin ejecutar nada.
      expect(get.headers['content-type']).toBe('application/octet-stream');
      expect(get.headers['content-security-policy']).toContain('sandbox');

      expect((await dav('MKCOL', '/dav/docs/')).statusCode).toBe(201);
      expect((await dav('MKCOL', '/dav/docs/')).statusCode).toBe(405);
      expect((await dav('MKCOL', '/dav/no/existe/')).statusCode).toBe(409);

      const mover = await dav('MOVE', '/dav/nueva%20p%C3%A1gina.html', { destination: 'https://panel.example.com/dav/docs/pagina.html' });
      expect(mover.statusCode).toBe(201);
      const copiar = await dav('COPY', '/dav/docs/pagina.html', { destination: '/dav/copia.html' });
      expect(copiar.statusCode).toBe(201);
      const sinPisar = await dav('COPY', '/dav/docs/pagina.html', { destination: '/dav/copia.html', overwrite: 'F' });
      expect(sinPisar.statusCode).toBe(412);
      expect(fs.readFileSync(path.join(carpetaContenido(webId), 'copia.html'), 'utf8')).toBe('<p>dav 2</p>');

      expect((await dav('DELETE', '/dav/docs/')).statusCode).toBe(204);
      expect((await dav('DELETE', '/dav/docs/')).statusCode).toBe(404);
      expect((await dav('GET', '/dav/docs/pagina.html')).statusCode).toBe(404);
      expect((await dav('DELETE', '/dav/')).statusCode).toBe(403);
    });

    it('los bloqueos se conceden (Finder y Windows los exigen para escribir)', async () => {
      const lock = await dav('LOCK', '/dav/bloqueado.txt', { 'content-type': 'application/xml' }, '<lockinfo xmlns="DAV:"/>');
      expect(lock.statusCode).toBe(201);
      expect(String(lock.headers['lock-token'])).toMatch(/^<opaquelocktoken:/);
      expect(lock.body).toContain('<D:lockdiscovery>');
      expect((await dav('UNLOCK', '/dav/bloqueado.txt')).statusCode).toBe(204);
      const patch = await dav('PROPPATCH', '/dav/bloqueado.txt', {}, '<propertyupdate xmlns="DAV:"/>');
      expect(patch.statusCode).toBe(207);
    });

    it('no se sale de la web ni con rutas codificadas', async () => {
      // Con la barra codificada: un `/../` literal lo resuelve el propio cliente HTTP antes de enviar.
      for (const url of ['/dav/..%2F..%2Fskyway.db', '/dav/a%2F..%2F..%2F..%2Fx', '/dav/%2E%2E%2Fskyway.db']) {
        const r = await dav('GET', url);
        expect(r.statusCode, url).toBe(400);
      }
      const subir = await dav('PUT', '/dav/..%2Ffuera.html', {}, 'x');
      expect(subir.statusCode).toBe(400);
      expect(fs.existsSync(path.join(carpetaContenido(webId), '..', 'fuera.html'))).toBe(false);
      const mover = await dav('MOVE', '/dav/copia.html', { destination: '/api/x' });
      expect(mover.statusCode).toBe(400);
    });

    it('los cambios por WebDAV se publican solos al calmarse', () => {
      expect(publicacionProgramada(webId)).toBe(true);
    });
  });

  it('al retirarlas dejan de valer', async () => {
    const r = await app.inject({ method: 'DELETE', url: `/api/services/${webId}/site/access`, headers: { cookie, ...SAME_ORIGIN } });
    expect(r.statusCode).toBe(200);
    expect((await app.inject({ method: 'PROPFIND' as 'GET', url: '/dav/', headers: basic(usuario, clave) })).statusCode).toBe(401);
    expect((await estado(webId)).access).toBeNull();
    olvidarFallosDeAcceso();
  });
});

describe('borrado', () => {
  // La ruta de borrado exige Docker (borra contenedores y volúmenes); aquí se
  // prueba el paso que añade una web: su carpeta en el almacén.
  it('el contenido de la web se borra del disco con ella', async () => {
    const r = await crear({ type: 'static', name: 'Efímera', deploy: false });
    const id = JSON.parse(r.body).service.id as string;
    await subir(id, 'index.html', 'x');
    const dir = path.dirname(carpetaContenido(id));
    expect(fs.existsSync(dir)).toBe(true);
    expect(borrarSitio(id)).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
    expect(borrarSitio(id)).toBe(false);
    // Un id que no es de un servicio no toca nada.
    expect(borrarSitio('../../skyway')).toBe(false);
  });
});
