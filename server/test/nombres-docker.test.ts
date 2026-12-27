/**
 * Dos servicios nunca se llaman igual en Docker. Contenedores y volúmenes llevan
 * `skyway-<proyecto>-<servicio>` y los slugs admiten guiones: (acme, web-app) y
 * (acme-web, app) darían el mismo nombre, con lo que un despliegue sustituiría el
 * contenedor de otra cuenta y compartirían volumen.
 */
import { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { closeDb, createProject, createService, initDb, nombreDockerOcupado, uniqueServiceSlug } from '../src/db';
import { nombresDockerChocan } from '../src/util';

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };

let app: FastifyInstance;
let cookie = '';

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
  cookie = String(setup.headers['set-cookie']).split(';')[0];
});

afterAll(async () => {
  await app.close();
  closeDb();
});

const cfg = { image: 'nginx', port: 80, domains: [] };

describe('nombre en Docker', () => {
  it('reconoce la misma pareja escrita de dos formas y la copia de otro servicio', () => {
    expect(nombresDockerChocan('skyway-acme-web-app', 'skyway-acme-web-app')).toBe(true);
    expect(nombresDockerChocan('skyway-a-web', 'skyway-a-web-r2')).toBe(true);
    expect(nombresDockerChocan('skyway-a-web-r10', 'skyway-a-web')).toBe(true);
    // La copia 1 y las de más de 10 no existen.
    expect(nombresDockerChocan('skyway-a-web', 'skyway-a-web-r1')).toBe(false);
    expect(nombresDockerChocan('skyway-a-web', 'skyway-a-web-r11')).toBe(false);
    expect(nombresDockerChocan('skyway-a-web', 'skyway-a-web-2')).toBe(false);
  });

  it('dos proyectos distintos no comparten nombre', () => {
    const acme = createProject('Acme', 'acme');
    const acmeWeb = createProject('Acme Web', 'acme-web');
    createService(acme.id, 'Web app', uniqueServiceSlug(acme.id, 'Web app'), 'image', cfg);

    const slug = uniqueServiceSlug(acmeWeb.id, 'App');
    expect(slug).toBe('app-2');
    expect(nombreDockerOcupado(acmeWeb.id, 'app')).toBe(true);
    expect(() => createService(acmeWeb.id, 'App', 'app', 'image', cfg)).toThrow(/nombre equivalente/);
  });

  it('un servicio no puede llamarse como la segunda copia de otro, ni al revés', () => {
    const p = createProject('Copias', 'copias');
    createService(p.id, 'Web', 'web', 'image', cfg);
    expect(uniqueServiceSlug(p.id, 'Web R2')).toBe('web-r2-2');

    const q = createProject('Antes', 'antes');
    createService(q.id, 'Api R3', 'api-r3', 'image', cfg);
    expect(uniqueServiceSlug(q.id, 'Api')).toBe('api-2');
  });

  it('el alta por la API elige otro nombre sin error', async () => {
    const uno = createProject('Tienda', 'tienda');
    const otro = createProject('Tienda Online', 'tienda-online');
    createService(uno.id, 'Online web', uniqueServiceSlug(uno.id, 'Online web'), 'image', cfg);
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${otro.id}/services`,
      headers: { cookie, ...SAME_ORIGIN },
      payload: { type: 'image', name: 'Web', image: 'nginx', port: 80 },
    });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(res.json().service.slug).toBe('web-2');
  });
});
