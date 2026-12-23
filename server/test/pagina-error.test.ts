/**
 * Páginas de error de las webs alojadas: la página (`paginaerror.ts`), la ruta
 * que la sirve (`routes/paginaerror.ts`) y cómo llega Traefik a ella
 * (`paginaerrortraefik.ts`): el middleware de cada servicio en sus etiquetas y
 * las rutas de último recurso del proveedor HTTP.
 *
 * Aquí no hay Traefik: se comprueba lo que Skyway le entrega. Lo que más
 * importa es lo que no puede pasar: que una web deje de servirse por culpa de
 * su página de error.
 */
import crypto from 'crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { closeDb, createProject, createService, initDb, setSetting } from '../src/db';
import { dockerQuery } from '../src/docker/client';
import { traefikLabels, traefikRouter, traefikServiceName } from '../src/docker/containers';
import { EDGE_NETWORK } from '../src/docker/networks';
import {
  CODIGOS_CON_FICHA,
  CSP_PAGINA_ERROR,
  FICHA_PARADA,
  FICHA_SIN_WEB,
  FichaError,
  TEXTOS_ERROR,
  fichaDe,
  formatoDeError,
  paginaDeError,
  tituloDe,
} from '../src/paginaerror';
import { rememberContainerHosts } from '../src/mailway';
import { LETRA_BYTES, LETRA_CARACTERES, LETRA_WOFF2_BASE64 } from '../src/paginaerrorletra';
import {
  PRIORIDAD_PARADA,
  PRIORIDAD_SIN_WEB,
  RUTA_ERROR,
  RUTA_PARADA,
  RUTA_SIN_WEB,
  SIN_ERRORES,
  TRAEFIK_MINIMO,
  configuracionDeErrores,
  erroresDeServicio,
  paginasDeErrorActivas,
  urlDeErrores,
} from '../src/paginaerrortraefik';
import { ConfigSkyway, mezclarConfiguracion } from '../src/redirecciones';
import { PRIORIDAD_RELEVO, planDeRelevo } from '../src/relevotraefik';
import { refreshTraefikAcme, setTraefikAcmeStateForTests, setTraefikVersionForTests, traefikAlMenos, versionDeTraefik } from '../src/tls';
import type { ProjectRow, ServiceRow } from '../src/types';

let app: FastifyInstance;
let p: ProjectRow;
let s: ServiceRow;
let base = '';

const conTls = () => {
  setSetting('letsencryptEmail', 'ops@acme.es');
  setTraefikAcmeStateForTests({ status: 'ok', email: 'ops@acme.es', checkedAt: Date.now() });
};
const sinTls = () => {
  setSetting('letsencryptEmail', null);
  setTraefikAcmeStateForTests({ status: 'ok', email: 'ops@acme.es', checkedAt: Date.now() });
};
/** Un Traefik que admite las páginas de error (el del docker-compose). */
const traefikActual = () => setTraefikVersionForTests([3, 7, 22]);

beforeAll(async () => {
  initDb();
  p = createProject('Tienda', 'tienda');
  s = createService(p.id, 'Web', 'web', 'git', {
    visitas: false, // un servicio anterior: medirlas cambia sus etiquetas (visitas.test.ts)
    repoUrl: 'https://github.com/acme/web',
    branch: 'main',
    port: 3000,
    domains: ['www.dominio.es'],
    webhookSecret: 'x',
  } as never);
  base = traefikServiceName(p, s);
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  conTls();
  traefikActual();
  delete process.env.SKYWAY_ERROR_PAGES;
  delete process.env.SKYWAY_ERROR_PAGES_URL;
});

afterEach(() => {
  delete process.env.SKYWAY_ERROR_PAGES;
  delete process.env.SKYWAY_ERROR_PAGES_URL;
});

const TODAS: readonly FichaError[] = [...CODIGOS_CON_FICHA.map(fichaDe), fichaDe(418), fichaDe(507), FICHA_SIN_WEB, FICHA_PARADA];

describe('las fichas', () => {
  it('cada código con ficha propia tiene título, texto y lo que se puede hacer', () => {
    expect(CODIGOS_CON_FICHA).toEqual([400, 401, 403, 404, 405, 429, 500, 502, 503, 504]);
    for (const codigo of CODIGOS_CON_FICHA) {
      const ficha = fichaDe(codigo);
      expect(ficha.codigo).toBe(codigo);
      expect(ficha.titulo.grueso.length).toBeGreaterThan(0);
      expect(ficha.titulo.resto.length).toBeGreaterThan(0);
      expect(ficha.texto.endsWith('.')).toBe(true);
    }
    expect(tituloDe(fichaDe(404))).toBe('Esta página no existe');
    expect(tituloDe(fichaDe(502))).toBe('Error de conexión');
    expect(tituloDe(fichaDe(504))).toBe('Tiempo de espera agotado');
  });

  it('un código sin ficha sale con la de su familia y con su número', () => {
    expect(fichaDe(418)).toMatchObject({ codigo: 418, titulo: { grueso: 'Página', resto: 'no disponible' }, acciones: 'inicio' });
    expect(fichaDe(507)).toMatchObject({ codigo: 507, titulo: { grueso: 'Error', resto: 'del servidor' }, acciones: 'reintentar' });
  });

  it('lo que no es un código de error sale como un 500', () => {
    for (const raro of [200, 302, 399, 600, 0, -1, 404.5, Number.NaN]) expect(fichaDe(raro).codigo).toBe(500);
  });

  it('un dominio sin web es un 404 sin botones; una web parada, un 503 que solo se reintenta', () => {
    expect(FICHA_SIN_WEB).toMatchObject({ codigo: 404, acciones: 'ninguna' });
    expect(tituloDe(FICHA_SIN_WEB)).toBe('Web no encontrada');
    expect(FICHA_PARADA).toMatchObject({ codigo: 503, acciones: 'solo-reintentar' });
    expect(tituloDe(FICHA_PARADA)).toBe('Servicio no disponible');
  });
});

describe('la página', () => {
  it('lleva el código, el título en dos pesos, el texto y nada de fuera', () => {
    for (const ficha of TODAS) {
      const html = paginaDeError(ficha);
      expect(html.startsWith('<!doctype html>\n<html lang="es">')).toBe(true);
      expect(html).toContain('<meta name="robots" content="noindex">');
      expect(html).toContain(`<title>${tituloDe(ficha)} · Error ${ficha.codigo}</title>`);
      // Un lector de pantalla oye «Error 404»; las cifras son decorativas.
      expect(html).toContain(`<span class="sr">Error ${ficha.codigo}</span><span class="cifras" aria-hidden="true">`);
      const cifras = [...html.matchAll(/<span class="cifra cifra--\d">(\d)<\/span>/g)].map((m) => m[1]).join('');
      expect(cifras).toBe(String(ficha.codigo));
      expect(html).toContain(`codigo--${String(ficha.codigo)[0]}"`);
      expect(html).toMatch(new RegExp(`<h1><b[^>]*>${ficha.titulo.grueso}</b> ${ficha.titulo.resto}</h1>`));
      expect(html).toContain(`<p class="texto">${ficha.texto}</p>`);
      // Autocontenida: ni scripts, ni ficheros de fuera, ni estilos en línea (los pararía la política de contenido).
      expect(html).not.toMatch(/<script|<link|<img|<iframe|\ssrc=|\sstyle=|https?:\/\//i);
      // Nada de marca: sale en webs de clientes.
      expect(html.replace(/base64,[A-Za-z0-9+/=]+/, '')).not.toMatch(/nubimio|skyway/i);
    }
  });

  it('los botones: reintentar es un enlace a la misma dirección; el inicio, a la raíz', () => {
    const enlaces = (ficha: FichaError) => [...paginaDeError(ficha).matchAll(/<a class="([^"]+)" href="([^"]*)">([^<]+)<\/a>/g)].map((m) => m.slice(1));
    expect(enlaces(fichaDe(404))).toEqual([['boton', '/', TEXTOS_ERROR.inicio]]);
    expect(enlaces(fichaDe(502))).toEqual([
      ['boton', '', TEXTOS_ERROR.reintentar],
      ['boton boton--contorno', '/', TEXTOS_ERROR.inicio],
    ]);
    expect(enlaces(FICHA_PARADA)).toEqual([['boton', '', TEXTOS_ERROR.reintentar]]);
    expect(enlaces(fichaDe(401))).toEqual([['boton', '', TEXTOS_ERROR.reintentar]]);
    expect(enlaces(FICHA_SIN_WEB)).toEqual([]);
    expect(paginaDeError(FICHA_SIN_WEB)).not.toContain('class="acciones"');
  });

  it('respeta el movimiento reducido y el modo oscuro, y no anima nada que mueva la página', () => {
    const html = paginaDeError(fichaDe(404));
    expect(html).toContain('@media (prefers-reduced-motion:no-preference)');
    expect(html).toContain('@media (prefers-color-scheme:dark)');
    // Fuera de ese bloque no hay ninguna animación (solo las definiciones).
    const sinBloque = html.replace(/@media \(prefers-reduced-motion:no-preference\)\{.*\}\}\n/, '');
    expect(sinBloque).not.toMatch(/animation:(?!none)/);
    // Las animaciones solo tocan opacidad y transform.
    for (const cuadro of html.matchAll(/@keyframes \w+\{(.*)\}\n/g)) {
      expect(cuadro[1].replace(/opacity:[\d.]+|transform:translateX\(calc\([^;{}]*\)\)\)?/g, '')).not.toMatch(/[a-z-]+:/);
    }
  });

  it('la política de contenido lleva la huella exacta de la hoja', () => {
    const hoja = /<style>([\s\S]*)<\/style>/.exec(paginaDeError(fichaDe(500)))![1];
    const huella = crypto.createHash('sha256').update(hoja).digest('base64');
    expect(CSP_PAGINA_ERROR).toBe(
      `default-src 'none'; style-src 'sha256-${huella}'; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
    // La misma hoja en todas las páginas: una sola huella vale para todas.
    for (const ficha of TODAS) expect(/<style>([\s\S]*)<\/style>/.exec(paginaDeError(ficha))![1]).toBe(hoja);
  });

  it('lo que se pinta va escapado', () => {
    const html = paginaDeError({ codigo: 500, titulo: { grueso: '<b>A&B</b>', resto: '"x"' }, texto: "<script>alert('x')</script>", acciones: 'ninguna' });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;b&gt;A&amp;B&lt;/b&gt; &quot;x&quot;');
    expect(html).toContain('&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;');
  });

  it('la letra: un WOFF2 del tamaño anotado, con todos los caracteres de los textos', () => {
    const datos = Buffer.from(LETRA_WOFF2_BASE64, 'base64');
    expect(datos.length).toBe(LETRA_BYTES);
    expect(datos.subarray(0, 4).toString('latin1')).toBe('wOF2');
    // La página entera, con la letra dentro, cabe en una respuesta pequeña.
    expect(Buffer.byteLength(paginaDeError(fichaDe(504)))).toBeLessThan(24_000);
    const textos = [
      ...TODAS.flatMap((f) => [f.titulo.grueso, f.titulo.resto, f.texto, TEXTOS_ERROR.codigo(f.codigo)]),
      TEXTOS_ERROR.inicio,
      TEXTOS_ERROR.reintentar,
      ' · ',
    ].join('');
    const fuera = [...new Set(textos)].filter((c) => !LETRA_CARACTERES.includes(c));
    expect(fuera, 'caracteres que la letra recortada no trae: hay que volver a generarla').toEqual([]);
  });

  it('a quien no pide HTML no se le manda una página', () => {
    expect(formatoDeError('text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8')).toBe('html');
    expect(formatoDeError('application/xhtml+xml')).toBe('html');
    expect(formatoDeError('application/json, text/plain, */*')).toBe('json');
    expect(formatoDeError('application/problem+json')).toBe('json');
    expect(formatoDeError('*/*')).toBe('texto');
    expect(formatoDeError(undefined)).toBe('texto');
    expect(formatoDeError(['text/html'])).toBe('texto');
  });
});

describe('la ruta que sirve las páginas', () => {
  const NAVEGADOR = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };

  it('sin sesión: la página del código, con ese código y sus cabeceras', async () => {
    for (const codigo of [404, 500, 502, 503, 504, 418]) {
      const r = await app.inject({ method: 'GET', url: `${RUTA_ERROR}/${codigo}`, headers: NAVEGADOR });
      expect(r.statusCode).toBe(codigo);
      expect(r.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(r.body).toBe(paginaDeError(fichaDe(codigo)));
      expect(r.headers['content-security-policy']).toBe(CSP_PAGINA_ERROR);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['x-robots-tag']).toBe('noindex');
      expect(r.headers.vary).toBe('Accept');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['set-cookie']).toBeUndefined();
    }
  });

  it('un dominio sin web y una web parada', async () => {
    const sinWeb = await app.inject({ method: 'GET', url: RUTA_SIN_WEB, headers: NAVEGADOR });
    expect(sinWeb.statusCode).toBe(404);
    expect(sinWeb.body).toBe(paginaDeError(FICHA_SIN_WEB));
    const parada = await app.inject({ method: 'GET', url: RUTA_PARADA, headers: NAVEGADOR });
    expect(parada.statusCode).toBe(503);
    expect(parada.body).toBe(paginaDeError(FICHA_PARADA));
  });

  it('nunca manda HSTS: la página se ve en el dominio de la web del cliente', async () => {
    // Por HTTPS detrás del proxy, el panel sí lo manda en sus propias respuestas.
    const https = { ...NAVEGADOR, 'x-forwarded-proto': 'https', host: 'www.cliente.es' };
    const panel = await app.inject({ method: 'GET', url: '/api/health', headers: https });
    expect(panel.headers['strict-transport-security']).toContain('includeSubDomains');
    for (const url of [`${RUTA_ERROR}/502`, RUTA_SIN_WEB, RUTA_PARADA]) {
      const r = await app.inject({ method: 'GET', url, headers: https });
      expect(r.statusCode).toBeGreaterThanOrEqual(400);
      expect(r.headers['strict-transport-security']).toBeUndefined();
      expect(r.headers['cross-origin-opener-policy']).toBeUndefined();
    }
  });

  it('a un script le llega el título, en JSON o en texto, con el mismo código', async () => {
    const json = await app.inject({ method: 'GET', url: `${RUTA_ERROR}/502`, headers: { accept: 'application/json' } });
    expect(json.statusCode).toBe(502);
    expect(json.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(JSON.parse(json.body)).toEqual({ error: 'Error de conexión' });
    const texto = await app.inject({ method: 'GET', url: `${RUTA_ERROR}/504` });
    expect(texto.statusCode).toBe(504);
    expect(texto.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(texto.body).toBe('504 Tiempo de espera agotado\n');
    expect(texto.headers['strict-transport-security']).toBeUndefined();
  });

  it('lo que no es un código de error no existe, y solo se atiende GET', async () => {
    for (const raro of ['200', '302', '399', '600', '4040', '40', 'abc', '404.html', '%34%30%34x']) {
      const r = await app.inject({ method: 'GET', url: `${RUTA_ERROR}/${raro}`, headers: NAVEGADOR });
      expect(r.statusCode, raro).toBe(404);
      expect(r.body).not.toContain('<html');
    }
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH'] as const) {
      const r = await app.inject({ method, url: `${RUTA_ERROR}/502`, headers: NAVEGADOR });
      expect(r.statusCode, method).toBe(404);
      expect(r.body).not.toContain('<html');
    }
  });

  it('la respuesta no depende de quién pregunta ni de por qué dominio', async () => {
    const a = await app.inject({ method: 'GET', url: `${RUTA_ERROR}/502`, headers: NAVEGADOR });
    const b = await app.inject({
      method: 'GET',
      url: `${RUTA_ERROR}/502?x=<script>`,
      headers: { ...NAVEGADOR, host: 'otra.web.es', cookie: 'sesion=abc', referer: 'https://otra.web.es/<b>', 'user-agent': '<i>x</i>' },
    });
    expect(b.statusCode).toBe(502);
    expect(b.body).toBe(a.body);
  });
});

describe('versión de Traefik', () => {
  it('sale de la etiqueta de la imagen oficial o, si no, de la etiqueta de la imagen', () => {
    expect(versionDeTraefik({ 'org.opencontainers.image.version': 'v3.7.22' }, 'traefik:latest')).toEqual([3, 7, 22]);
    expect(versionDeTraefik({ 'org.opencontainers.image.version': '3.6.1' }, null)).toEqual([3, 6, 1]);
    expect(versionDeTraefik({}, 'traefik:v3.7.22')).toEqual([3, 7, 22]);
    expect(versionDeTraefik(null, 'registro.acme.es:5000/proxy/traefik:v3.8.0-rc.1@sha256:abc')).toEqual([3, 8, 0]);
    // Una etiqueta flotante cuenta como la más antigua que puede ser.
    expect(versionDeTraefik(undefined, 'traefik:v3.7')).toEqual([3, 7, 0]);
    expect(versionDeTraefik(undefined, 'traefik:3.4')).toEqual([3, 4, 0]);
  });

  it('si no se reconoce, no se sabe', () => {
    for (const imagen of ['traefik', 'traefik:latest', 'registro.acme.es:5000/traefik', 'traefik@sha256:abc', 'traefik:v3', '', null]) {
      expect(versionDeTraefik({}, imagen), String(imagen)).toBeNull();
    }
    expect(versionDeTraefik({ 'org.opencontainers.image.version': 'experimental' }, 'traefik:mio')).toBeNull();
  });

  it('las páginas solo se activan con un Traefik que se sabe que las admite', () => {
    expect(TRAEFIK_MINIMO).toEqual([3, 7, 0]);
    for (const [version, vale] of [
      [[3, 7, 0], true],
      [[3, 7, 22], true],
      [[3, 8, 0], true],
      [[4, 0, 0], true],
      [[3, 6, 26], false],
      [[3, 4, 0], false],
      [[2, 11, 66], false],
    ] as const) {
      setTraefikVersionForTests(version);
      expect(traefikAlMenos(TRAEFIK_MINIMO), version.join('.')).toBe(vale);
      expect(paginasDeErrorActivas(), version.join('.')).toBe(vale);
    }
    // Sin saber la versión (Docker sin responder, otro contenedor): no.
    setTraefikVersionForTests(null);
    expect(paginasDeErrorActivas()).toBe(false);
  });

  it('se lee del contenedor de Traefik; si Docker no contesta vale la última, y si el contenedor no existe no se sabe', async () => {
    const contenedor = (inspect: () => Promise<unknown>) => vi.spyOn(dockerQuery, 'getContainer').mockReturnValue({ inspect } as never);
    setTraefikVersionForTests(null);
    let espia = contenedor(async () => ({
      Config: { Image: 'traefik:v3.7.22', Labels: { 'org.opencontainers.image.version': 'v3.7.22' }, Cmd: ['--certificatesresolvers.le.acme.email=ops@acme.es'] },
      Args: [],
    }));
    try {
      await refreshTraefikAcme({ force: true });
      expect(espia).toHaveBeenCalledWith('skyway-traefik');
      expect(paginasDeErrorActivas()).toBe(true);

      // Docker sin contestar: no se apagan las páginas por un tropiezo.
      espia.mockRestore();
      espia = contenedor(async () => {
        throw Object.assign(new Error('connect ENOENT /var/run/docker.sock'), { code: 'ENOENT' });
      });
      await refreshTraefikAcme({ force: true });
      expect(paginasDeErrorActivas()).toBe(true);

      // Un Traefik anterior a las opciones que hacen falta.
      espia.mockRestore();
      espia = contenedor(async () => ({ Config: { Image: 'traefik:v3.6.26', Labels: {}, Cmd: [] }, Args: [] }));
      await refreshTraefikAcme({ force: true });
      expect(paginasDeErrorActivas()).toBe(false);

      // El contenedor no existe: Traefik no es el de Skyway.
      setTraefikVersionForTests([3, 7, 22]);
      espia.mockRestore();
      espia = contenedor(async () => {
        throw Object.assign(new Error('no such container'), { statusCode: 404 });
      });
      await refreshTraefikAcme({ force: true });
      expect(paginasDeErrorActivas()).toBe(false);
    } finally {
      espia.mockRestore();
    }
  });

  it('SKYWAY_ERROR_PAGES las desactiva', () => {
    for (const valor of ['off', 'OFF', 'false', '0', ' off ']) {
      process.env.SKYWAY_ERROR_PAGES = valor;
      expect(paginasDeErrorActivas(), valor).toBe(false);
    }
    for (const valor of ['', 'on', 'true', '1']) {
      process.env.SKYWAY_ERROR_PAGES = valor;
      expect(paginasDeErrorActivas(), valor).toBe(true);
    }
  });
});

/** Las claves `traefik.http.<tipo>.<nombre>` de unas etiquetas, con el nombre de cada objeto. */
function nombres(labels: Record<string, string>, tipo: 'routers' | 'middlewares' | 'services'): string[] {
  const out = new Set<string>();
  for (const k of Object.keys(labels)) {
    const m = new RegExp(`^traefik\\.http\\.${tipo}\\.([^.]+)\\.`).exec(k);
    if (m) out.add(m[1]);
  }
  return [...out].sort();
}

/**
 * Lo que haría Traefik al juntar dos contenedores: un router o un middleware
 * que aparece en los dos con valores distintos se borra. Los servicios no: sus
 * servidores se suman. Devuelve los nombres que se borrarían.
 */
function enConflicto(a: Record<string, string>, b: Record<string, string>): string[] {
  const conflicto = new Set<string>();
  const objeto = (k: string) => /^traefik\.http\.(?:routers|middlewares)\.[^.]+/.exec(k)?.[0];
  for (const obj of new Set(Object.keys(a).map(objeto).filter(Boolean))) {
    const claves = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => objeto(k) === obj);
    if (claves.some((k) => k in b) && claves.some((k) => a[k] !== b[k])) conflicto.add(obj!);
  }
  return [...conflicto];
}

/** Las etiquetas de antes de las páginas de error: las de un contenedor que ya está en marcha al actualizar Skyway. */
function etiquetasAnteriores(dominios: string[]): Record<string, string> {
  process.env.SKYWAY_ERROR_PAGES = 'off';
  try {
    return traefikLabels(p, s, dominios, 3000);
  } finally {
    delete process.env.SKYWAY_ERROR_PAGES;
  }
}

describe('etiquetas de un servicio', () => {
  it('con TLS: el router que sirve lleva el middleware de errores por fuera del «retry»', () => {
    const labels = traefikLabels(p, s, ['www.dominio.es'], 3000);
    const { router } = traefikRouter(p, s, ['www.dominio.es']);
    const errores = erroresDeServicio(base)!;
    expect(errores.middleware).toMatch(new RegExp(`^${base}-errores-[0-9a-f]{6}$`));
    expect(labels[`traefik.http.routers.${router}-secure.middlewares`]).toBe(`${errores.middleware},${base}-retry`);
    // El router del puerto 80 solo redirige.
    expect(labels[`traefik.http.routers.${router}.middlewares`]).toBe(`${base}-https`);
    expect(nombres(labels, 'middlewares')).toEqual([errores.middleware, `${base}-https`, `${base}-retry`].sort());
    expect(nombres(labels, 'services')).toEqual([base, `${base}-errores`]);
    expect(nombres(labels, 'routers')).toEqual([router, `${router}-secure`]);
    expect(labels[`traefik.http.middlewares.${errores.middleware}.errors.status`]).toBe('502,504');
    expect(labels[`traefik.http.middlewares.${errores.middleware}.errors.service`]).toBe(`${base}-errores`);
    expect(labels[`traefik.http.middlewares.${errores.middleware}.errors.query`]).toBe('/api/public/error/{status}');
    // De la petición original solo llega `Accept`: ni cookies ni autorización de la web del cliente.
    expect(labels[`traefik.http.middlewares.${errores.middleware}.errors.errorrequestheaders`]).toBe('Accept');
    // El servicio de la página va en el propio contenedor: no depende de otro contenedor ni de otro proveedor.
    expect(labels[`traefik.http.services.${base}-errores.loadbalancer.server.url`]).toBe('http://skyway:4000');
    expect(labels[`traefik.http.services.${base}.loadbalancer.server.port`]).toBe('3000');
    expect(Object.values(labels).some((v) => v.includes('@'))).toBe(false);
  });

  it('sin TLS: lo lleva el router de `web`', () => {
    sinTls();
    const labels = traefikLabels(p, s, ['www.dominio.es'], 3000);
    const { router } = traefikRouter(p, s, ['www.dominio.es']);
    expect(nombres(labels, 'routers')).toEqual([router]);
    expect(labels[`traefik.http.routers.${router}.middlewares`]).toBe(`${erroresDeServicio(base)!.middleware},${base}-retry`);
  });

  it('sin páginas de error (desactivadas, Traefik antiguo o desconocido), las etiquetas de siempre', () => {
    const anteriores = etiquetasAnteriores(['www.dominio.es']);
    const huella = crypto.createHash('sha256').update('www.dominio.es').digest('hex').slice(0, 8);
    expect(nombres(anteriores, 'routers')).toEqual([`${base}-${huella}`, `${base}-${huella}-secure`]);
    expect(anteriores[`traefik.http.routers.${base}-${huella}-secure.middlewares`]).toBe(`${base}-retry`);
    expect(Object.keys(anteriores).some((k) => k.includes('errores'))).toBe(false);

    setTraefikVersionForTests([3, 6, 26]);
    expect(traefikLabels(p, s, ['www.dominio.es'], 3000)).toEqual(anteriores);
    setTraefikVersionForTests(null);
    expect(traefikLabels(p, s, ['www.dominio.es'], 3000)).toEqual(anteriores);
    expect(erroresDeServicio(base)).toBeNull();
  });

  it('tras actualizar Skyway, el contenedor anterior y el nuevo no chocan: otros routers, mismo servicio', () => {
    for (const tls of [true, false]) {
      if (tls) conTls();
      else sinTls();
      const viejo = etiquetasAnteriores(['www.dominio.es']);
      const nuevo = traefikLabels(p, s, ['www.dominio.es'], 3000);
      expect(enConflicto(viejo, nuevo)).toEqual([]);
      expect(enConflicto(nuevo, viejo)).toEqual([]);
      // Ningún router en común: Traefik borraría el que dos contenedores definen distinto.
      expect(nombres(viejo, 'routers').filter((r) => nombres(nuevo, 'routers').includes(r))).toEqual([]);
      // Los dos sirven el mismo nombre hacia el mismo servicio, que Traefik fusiona.
      const reglas = (l: Record<string, string>) => Object.entries(l).filter(([k]) => k.endsWith('.rule')).map(([, v]) => v);
      expect(new Set([...reglas(viejo), ...reglas(nuevo)])).toEqual(new Set(['Host(`www.dominio.es`)']));
      expect(viejo[`traefik.http.services.${base}.loadbalancer.server.port`]).toBe(nuevo[`traefik.http.services.${base}.loadbalancer.server.port`]);
    }
  });

  it('dos copias de la misma versión llevan etiquetas idénticas, también si cambia la dirección de Skyway', () => {
    const a = traefikLabels(p, s, ['www.dominio.es'], 3000);
    expect(traefikLabels(p, s, ['www.dominio.es'], 3000)).toEqual(a);
    // Otra dirección solo cambia el servidor del servicio, que Traefik suma: ni routers ni middlewares.
    process.env.SKYWAY_ERROR_PAGES_URL = 'http://panel:4100';
    const b = traefikLabels(p, s, ['www.dominio.es'], 3000);
    expect(enConflicto(a, b)).toEqual([]);
    expect(nombres(b, 'routers')).toEqual(nombres(a, 'routers'));
    expect(b[`traefik.http.services.${base}-errores.loadbalancer.server.url`]).toBe('http://panel:4100');
  });

  it('la dirección de Skyway: la del docker-compose, o la de SKYWAY_ERROR_PAGES_URL si es válida', () => {
    expect(urlDeErrores()).toBe('http://skyway:4000');
    for (const [valor, esperada] of [
      ['http://panel:4100', 'http://panel:4100'],
      ['HTTP://Panel.Interno:4000/', 'http://panel.interno:4000'],
      ['http://10.0.0.5:4000', 'http://10.0.0.5:4000'],
      ['https://panel:4000', 'http://skyway:4000'],
      ['http://panel:4000/ruta', 'http://skyway:4000'],
      ['http://pa nel', 'http://skyway:4000'],
      ['http://panel`,Host(`x', 'http://skyway:4000'],
      ['panel:4000', 'http://skyway:4000'],
      ['', 'http://skyway:4000'],
    ]) {
      process.env.SKYWAY_ERROR_PAGES_URL = valor;
      expect(urlDeErrores(), valor).toBe(esperada);
    }
  });

  it('en un relevo, la ruta temporal copia el middleware de errores y solo manda tráfico al contenedor', () => {
    const etiquetas = { 'skyway.service': s.id, 'skyway.deployment': 'dep-nuevo', ...traefikLabels(p, s, ['www.dominio.es'], 3000) };
    const plan = planDeRelevo({
      base,
      copias: [
        { nombre: 'web', etiquetas, ips: { [EDGE_NETWORK]: '172.18.0.5' } },
        { nombre: 'web--prev', etiquetas: { 'skyway.service': s.id, ...etiquetasAnteriores(['www.dominio.es']) }, ips: { [EDGE_NETWORK]: '172.18.0.4' } },
      ],
      apartadas: new Set(['web--prev']),
      despliegue: 'dep-nuevo',
    });
    const { router } = traefikRouter(p, s, ['www.dominio.es']);
    // El servidor es el contenedor, no la dirección de la página de error.
    expect(plan?.servidores).toEqual(['http://172.18.0.5:3000']);
    expect(plan?.routers[`skyway-relevo-${router}-secure`]).toEqual({
      rule: 'Host(`www.dominio.es`)',
      entryPoints: ['websecure'],
      service: `skyway-relevo-${base}`,
      priority: PRIORIDAD_RELEVO,
      middlewares: [`${erroresDeServicio(base)!.middleware}@docker`, `${base}-retry@docker`],
      tls: { certResolver: 'le' },
    });
    // Un gemelo por punto de entrada, aunque las dos copias publiquen el nombre con routers distintos.
    expect(Object.keys(plan?.routers ?? {}).sort()).toEqual([`skyway-relevo-${router}`, `skyway-relevo-${router}-secure`]);
  });
});

describe('rutas de último recurso', () => {
  it('sin páginas de error no se publica nada', () => {
    process.env.SKYWAY_ERROR_PAGES = 'off';
    expect(configuracionDeErrores({ hosts: ['www.dominio.es'], tls: true })).toBe(SIN_ERRORES);
    delete process.env.SKYWAY_ERROR_PAGES;
    setTraefikVersionForTests(null);
    expect(configuracionDeErrores({ hosts: ['www.dominio.es'], tls: true })).toBe(SIN_ERRORES);
    expect(SIN_ERRORES).toEqual({ http: { routers: {}, services: {}, middlewares: {} } });
  });

  it('sin servicios con dominio: solo la de «Web no encontrada», por debajo de todo', () => {
    const c = configuracionDeErrores({ hosts: [], tls: false });
    expect(c).toEqual({
      http: {
        routers: {
          'skyway-error-sin-web': {
            rule: 'PathPrefix(`/`)',
            entryPoints: ['web'],
            service: 'noop@internal',
            priority: PRIORIDAD_SIN_WEB,
            middlewares: ['skyway-error-sin-web'],
          },
        },
        services: { 'skyway-error': { loadBalancer: { servers: [{ url: 'http://skyway:4000' }] } } },
        middlewares: {
          'skyway-error-sin-web': {
            errors: {
              status: ['418'],
              statusRewrites: { '418': 404 },
              service: 'skyway-error',
              query: RUTA_SIN_WEB,
              errorRequestHeaders: ['Accept'],
            },
          },
        },
      },
    });
    // Por debajo de las redirecciones y de la prepublicación (1) y de cualquier regla de etiquetas (su longitud).
    expect(PRIORIDAD_SIN_WEB).toBeLessThan(PRIORIDAD_PARADA);
    expect(PRIORIDAD_PARADA).toBeLessThan(0);
  });

  it('con TLS: también en `websecure`, sin pedir certificados', () => {
    const c = configuracionDeErrores({ hosts: ['www.dominio.es'], tls: true });
    expect(Object.keys(c.http.routers).sort()).toEqual([
      'skyway-error-parada-1',
      'skyway-error-parada-1-secure',
      'skyway-error-sin-web',
      'skyway-error-sin-web-secure',
    ]);
    for (const nombre of ['skyway-error-sin-web-secure', 'skyway-error-parada-1-secure']) {
      expect(c.http.routers[nombre].entryPoints).toEqual(['websecure']);
      // Sin `certResolver`: un dominio ajeno que apunte al servidor no hace que se pidan certificados.
      expect(c.http.routers[nombre].tls).toEqual({});
    }
    expect(JSON.stringify(c)).not.toContain('certResolver');
  });

  it('los nombres de los servicios responden «Servicio no disponible» (503), ordenados y sin repetir', () => {
    const c = configuracionDeErrores({ hosts: ['www.dominio.es', 'app.acme.es', ' WWW.Dominio.es ', 'app.acme.es'], tls: false });
    expect(c.http.routers['skyway-error-parada-1']).toEqual({
      rule: 'Host(`app.acme.es`) || Host(`www.dominio.es`)',
      entryPoints: ['web'],
      service: 'noop@internal',
      priority: PRIORIDAD_PARADA,
      middlewares: ['skyway-error-parada'],
    });
    expect(c.http.middlewares['skyway-error-parada'].errors).toMatchObject({
      status: ['418'],
      statusRewrites: { '418': 503 },
      query: RUTA_PARADA,
      service: 'skyway-error',
    });
  });

  it('un nombre que no es un host no entra en la regla', () => {
    const c = configuracionDeErrores({
      hosts: ['bueno.acme.es', 'malo.es`) || PathPrefix(`/', 'con espacio.es', '*.comodin.es', 'sinpunto', 'ñandú.es', ''],
      tls: false,
    });
    expect(c.http.routers['skyway-error-parada-1'].rule).toBe('Host(`bueno.acme.es`)');
    const soloMalos = configuracionDeErrores({ hosts: ['malo.es`)', 'sinpunto'], tls: false });
    expect(Object.keys(soloMalos.http.routers)).toEqual(['skyway-error-sin-web']);
    expect(soloMalos.http.middlewares['skyway-error-parada']).toBeUndefined();
  });

  it('muchos nombres se reparten en varias rutas', () => {
    const hosts = Array.from({ length: 85 }, (_, i) => `web${String(i).padStart(3, '0')}.acme.es`);
    const c = configuracionDeErrores({ hosts, tls: false });
    const paradas = Object.entries(c.http.routers).filter(([n]) => n.startsWith('skyway-error-parada-'));
    expect(paradas.map(([n]) => n).sort()).toEqual(['skyway-error-parada-1', 'skyway-error-parada-2', 'skyway-error-parada-3']);
    const enReglas = paradas.flatMap(([, r]) => [...r.rule.matchAll(/Host\(`([^`]+)`\)/g)].map((m) => m[1]));
    expect(enReglas.sort()).toEqual(hosts);
    expect(c.http.routers['skyway-error-parada-3'].rule.match(/Host\(/g)).toHaveLength(5);
  });

  it('se mezclan con lo demás sin quitarle nada a Mailway', () => {
    const errores = configuracionDeErrores({ hosts: ['www.dominio.es', 'correo.cliente.es'], tls: true });
    const propia: ConfigSkyway = { http: { routers: {}, middlewares: {} } };
    const mailway = {
      http: {
        routers: {
          // Un router de Mailway para un nombre que también está en la ruta de «parada»: se queda.
          webmail: { rule: 'Host(`correo.cliente.es`)', entryPoints: ['websecure'], service: 'mw', tls: { certResolver: 'le' } },
          // Mailway no puede usar los nombres de Skyway.
          'skyway-error-sin-web': { rule: 'Host(`robado.es`)', entryPoints: ['web'], service: 'mw' },
        },
        services: {
          mw: { loadBalancer: { servers: [{ url: 'http://mailway:8080' }] } },
          'skyway-error': { loadBalancer: { servers: [{ url: 'http://mailway:8080' }] } },
        },
      },
    };
    const m = mezclarConfiguracion(mailway as never, propia, {}, undefined, errores) as { http: Record<string, Record<string, any>> };
    expect(m.http.routers.webmail.rule).toBe('Host(`correo.cliente.es`)');
    expect(m.http.routers['skyway-error-sin-web']).toEqual(errores.http.routers['skyway-error-sin-web']);
    expect(m.http.services['skyway-error']).toEqual({ loadBalancer: { servers: [{ url: 'http://skyway:4000' }] } });
    expect(m.http.services.mw).toBeDefined();
    expect(m.http.middlewares['skyway-error-parada']).toEqual(errores.http.middlewares['skyway-error-parada']);
    // Sin páginas de error y sin nada más, la respuesta vacía de siempre.
    expect(mezclarConfiguracion({}, propia)).toEqual({});
    expect(mezclarConfiguracion({}, propia, {}, undefined, SIN_ERRORES)).toEqual({});
  });

  it('mientras se actualizan el panel o Mailway, sus nombres responden 503: nunca 404, que se leería como «eso no existe»', async () => {
    const entorno = { SKYWAY_DOMAIN: process.env.SKYWAY_DOMAIN, SKYWAY_DOMAIN_EXTRA: process.env.SKYWAY_DOMAIN_EXTRA };
    process.env.SKYWAY_DOMAIN = 'panel.operador.es';
    process.env.SKYWAY_DOMAIN_EXTRA = 'panel.anterior.es';
    setSetting('mailway.baseUrl', 'https://correo.operador.es');
    rememberContainerHosts(['webmail.operador.es', 'mail.operador.es']);
    try {
      const { http } = JSON.parse((await app.inject({ method: 'GET', url: '/api/traefik/mailway' })).body);
      // La misma elección que haría Traefik cuando nadie más sirve el nombre: la ruta y, de ella, la página y el código.
      const contesta = async (host: string) => {
        const [, ruta] = Object.entries<any>(http.routers)
          .filter(([, r]) => r.service === 'noop@internal' && r.entryPoints.includes('websecure') && (r.rule === 'PathPrefix(`/`)' || r.rule.split(' || ').includes(`Host(\`${host}\`)`)))
          .sort(([, a], [, b]) => b.priority - a.priority)[0];
        const { errors } = http.middlewares[ruta.middlewares[0]];
        const pagina = await app.inject({ method: 'GET', url: errors.query, headers: { accept: 'application/json' } });
        return [errors.statusRewrites['418'], pagina.json()];
      };
      for (const host of ['panel.operador.es', 'panel.anterior.es', 'correo.operador.es', 'webmail.operador.es', 'mail.operador.es', 'www.dominio.es']) {
        expect(await contesta(host), host).toEqual([503, { error: 'Servicio no disponible' }]);
      }
      expect(await contesta('ajeno.es')).toEqual([404, { error: 'Web no encontrada' }]);
    } finally {
      for (const [k, v] of Object.entries(entorno)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      setSetting('mailway.baseUrl', null);
      rememberContainerHosts([]);
    }
  });

  it('GET /api/traefik/mailway las publica con los dominios de los servicios', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/traefik/mailway' });
    expect(r.statusCode).toBe(200);
    const http = JSON.parse(r.body).http;
    expect(http.routers['skyway-error-sin-web']).toMatchObject({ rule: 'PathPrefix(`/`)', priority: PRIORIDAD_SIN_WEB, service: 'noop@internal' });
    expect(http.routers['skyway-error-sin-web-secure']).toMatchObject({ entryPoints: ['websecure'], tls: {} });
    expect(http.routers['skyway-error-parada-1']).toMatchObject({ rule: 'Host(`www.dominio.es`)', priority: PRIORIDAD_PARADA });
    expect(http.services['skyway-error']).toEqual({ loadBalancer: { servers: [{ url: 'http://skyway:4000' }] } });
    expect(http.middlewares['skyway-error-sin-web'].errors.statusRewrites).toEqual({ '418': 404 });
    expect(http.middlewares['skyway-error-parada'].errors.statusRewrites).toEqual({ '418': 503 });

    // Sin TLS, solo en `web`.
    sinTls();
    const claro = JSON.parse((await app.inject({ method: 'GET', url: '/api/traefik/mailway' })).body).http;
    expect(Object.keys(claro.routers).sort()).toEqual(['skyway-error-parada-1', 'skyway-error-sin-web']);

    // Con un Traefik del que no se sabe la versión, nada: una opción que no conociera tiraría toda la configuración.
    setTraefikVersionForTests(null);
    expect(JSON.parse((await app.inject({ method: 'GET', url: '/api/traefik/mailway' })).body)).toEqual({});
  });
});
