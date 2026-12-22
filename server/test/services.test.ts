import { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { closeDb, getService, initDb } from '../src/db';
import { GitConfig } from '../src/types';

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const TAPADO = '•••';

let app: FastifyInstance;
let cookie = '';
let projectId = '';
let gitId = '';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function createService(payload: Record<string, unknown>) {
  const r = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/services`,
    headers: { cookie, ...SAME_ORIGIN },
    payload,
  });
  // Sin Docker el despliegue inicial falla en segundo plano: se le da margen
  // para que termine antes de seguir, y no se comprueba su resultado.
  if (r.statusCode === 201) await sleep(200);
  return r;
}

async function patchService(id: string, payload: Record<string, unknown>) {
  return app.inject({ method: 'PATCH', url: `/api/services/${id}`, headers: { cookie, ...SAME_ORIGIN }, payload });
}

async function readService(id: string) {
  const r = await app.inject({ method: 'GET', url: `/api/services/${id}`, headers: { cookie } });
  expect(r.statusCode, r.body).toBe(200);
  return JSON.parse(r.body).service as { id: string; config: Record<string, unknown> };
}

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

  const project = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie, ...SAME_ORIGIN },
    payload: { name: 'Demo' },
  });
  expect(project.statusCode, project.body).toBe(201);
  projectId = JSON.parse(project.body).project.id as string;

  const git = await createService({ type: 'git', name: 'api', repoUrl: 'https://github.com/x/y', branch: 'main' });
  expect(git.statusCode, git.body).toBe(201);
  gitId = JSON.parse(git.body).service.id as string;
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('dominios', () => {
  const invalidos = ['x`) || PathPrefix(`/', '-bad.com', 'a..b'];

  it.each(invalidos)('se rechaza el dominio %j al crear el servicio', async (dominio) => {
    const r = await createService({ type: 'git', name: 'malo', repoUrl: 'https://github.com/x/y', branch: 'main', domains: [dominio] });
    expect(r.statusCode, r.body).toBe(400);
  });

  it.each(invalidos)('se rechaza el dominio %j al editar el servicio', async (dominio) => {
    const r = await patchService(gitId, { config: { domains: [dominio] } });
    expect(r.statusCode, r.body).toBe(400);
  });

  it('los dominios válidos se guardan en minúsculas', async () => {
    const r = await patchService(gitId, { config: { domains: ['App.Example.COM', 'WWW.example.com'] } });
    expect(r.statusCode, r.body).toBe(200);
    const service = await readService(gitId);
    // Y en el orden del dominio principal: el de www primero. El www nuevo
    // llega con su pareja sin www.
    expect(service.config.domains).toEqual(['www.example.com', 'app.example.com', 'example.com']);
  });

  // Traefik es único para todo el servidor: dos servicios con el mismo host
  // compiten por él y gana la regla más larga.
  it('un dominio que ya usa otro servicio no se puede asignar, ni al crear ni al editar', async () => {
    let r = await createService({ type: 'git', name: 'copia', repoUrl: 'https://github.com/x/y', branch: 'main', domains: ['APP.example.com'] });
    expect(r.statusCode, r.body).toBe(409);
    expect(JSON.parse(r.body).error).toMatch(/ya está asignado/);

    r = await createService({ type: 'image', name: 'web2', image: 'nginx', port: 80 });
    expect(r.statusCode, r.body).toBe(201);
    const otro = JSON.parse(r.body).service.id as string;
    r = await patchService(otro, { config: { domains: ['www.example.com'] } });
    expect(r.statusCode, r.body).toBe(409);
    r = await patchService(otro, { config: { domains: ['libre.example.com'] } });
    expect(r.statusCode, r.body).toBe(200);

    // El propio servicio conserva los suyos al guardar cualquier otro cambio.
    r = await patchService(gitId, { config: { domains: ['app.example.com', 'www.example.com'], branch: 'main' } });
    expect(r.statusCode, r.body).toBe(200);
  });

  it('el dominio del panel de Skyway (SKYWAY_DOMAIN) no se puede asignar a un servicio', async () => {
    process.env.SKYWAY_DOMAIN = 'skyway.example.com';
    try {
      const r = await patchService(gitId, { config: { domains: ['app.example.com', 'Skyway.Example.com'] } });
      expect(r.statusCode, r.body).toBe(409);
      expect(JSON.parse(r.body).error).toMatch(/panel de Skyway/);
      const stack = await app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/stacks`,
        headers: { cookie, ...SAME_ORIGIN },
        payload: { stack: 'supabase', domain: 'skyway.example.com' },
      });
      expect(stack.statusCode, stack.body).toBe(409);
    } finally {
      delete process.env.SKYWAY_DOMAIN;
    }
  });
});

describe('secretos en la configuración', () => {
  it('el detalle conserva webhookSecret y tapa los buildArgs', async () => {
    const r = await patchService(gitId, { config: { buildArgs: { TOKEN: 'secreto' } } });
    expect(r.statusCode, r.body).toBe(200);
    expect(JSON.parse(r.body).service.config.buildArgs).toEqual({ TOKEN: TAPADO });

    const service = await readService(gitId);
    expect(typeof service.config.webhookSecret).toBe('string');
    expect(String(service.config.webhookSecret).length).toBeGreaterThan(0);
    expect(service.config.buildArgs).toEqual({ TOKEN: TAPADO });
  });

  it('reenviar los buildArgs tapados conserva el valor real', async () => {
    const r = await patchService(gitId, { config: { buildArgs: { TOKEN: TAPADO } } });
    expect(r.statusCode, r.body).toBe(200);
    const cfg = getService(gitId)!.config as GitConfig;
    expect(cfg.buildArgs).toEqual({ TOKEN: 'secreto' });
  });

  it('el listado de proyectos no incluye webhookSecret en la config de los servicios', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie } });
    expect(r.statusCode, r.body).toBe(200);
    const projects = JSON.parse(r.body).projects as { id: string; services: { id: string; config: Record<string, unknown> }[] }[];
    const project = projects.find((p) => p.id === projectId);
    expect(project).toBeDefined();
    const git = project!.services.find((s) => s.id === gitId);
    expect(git).toBeDefined();
    expect(git!.config).not.toHaveProperty('webhookSecret');
    expect(git!.config.buildArgs).toEqual({ TOKEN: TAPADO });
  });

  it('con ?resumen=1 de cada servicio solo viaja su origen, y lo demás no cambia', async () => {
    const leer = async (url: string) => JSON.parse((await app.inject({ method: 'GET', url, headers: { cookie } })).body).projects as { services: { config: Record<string, unknown> }[] }[];
    const completo = await leer('/api/projects');
    const resumen = await leer('/api/projects?resumen=1');
    const soloOrigen = completo.map((p) => ({
      ...p,
      services: p.services.map((s) => ({ ...s, config: Object.fromEntries(
          Object.entries(s.config).filter(([k]) => ['repoUrl', 'image', 'template', 'icon', 'staticSite'].includes(k)).map(([k, v]) => [k, k === 'staticSite' ? true : v]),
        ) })),
    }));
    expect(resumen).toEqual(soloOrigen);
    expect(resumen.flatMap((p) => p.services).some((s) => s.config.repoUrl)).toBe(true);
  });
});

describe('servicios de imagen', () => {
  it('añadir un dominio a un servicio sin puerto interno responde 400 con el aviso de Traefik', async () => {
    const created = await createService({ type: 'image', name: 'worker', image: 'busybox' });
    expect(created.statusCode, created.body).toBe(201);
    const id = JSON.parse(created.body).service.id as string;

    const r = await patchService(id, { config: { domains: ['worker.example.com'] } });
    expect(r.statusCode, r.body).toBe(400);
    expect(JSON.parse(r.body).error).toContain('Traefik');
  });
});

describe('acciones sobre el contenedor sin Docker', () => {
  it.each(['start', 'stop', 'restart'])('POST /api/services/:id/%s responde 503', async (action) => {
    const r = await app.inject({ method: 'POST', url: `/api/services/${gitId}/${action}`, headers: { cookie, ...SAME_ORIGIN } });
    expect(r.statusCode, r.body).toBe(503);
    expect(JSON.parse(r.body).error).toBe('Docker no está disponible');
  });
});

describe('directorio raíz (rootDir)', () => {
  const FUERA = 'El directorio raíz debe estar dentro del repositorio (por ejemplo, apps/api).';

  it('al crear se guarda normalizado: «/» y «/apps/api» como los escribe Railway', async () => {
    const casos: [string, string | undefined][] = [
      ['/', undefined],
      ['/apps/api', 'apps/api'],
      ['./', undefined],
      ['', undefined],
      ['apps/api/', 'apps/api'],
    ];
    for (const [i, [rootDir, esperado]] of casos.entries()) {
      const r = await createService({ type: 'git', name: `raiz-${i}`, repoUrl: 'https://github.com/x/y', branch: 'main', rootDir });
      expect(r.statusCode, r.body).toBe(201);
      const cfg = getService(JSON.parse(r.body).service.id)!.config as GitConfig;
      expect(cfg.rootDir, rootDir).toBe(esperado);
    }
  });

  it('al crear rechaza lo que se sale del repositorio', async () => {
    for (const rootDir of ['..', '../x', 'a/../../b']) {
      const r = await createService({ type: 'git', name: 'fuera', repoUrl: 'https://github.com/x/y', branch: 'main', rootDir });
      expect(r.statusCode, rootDir).toBe(400);
      expect(JSON.parse(r.body).error).toBe(FUERA);
    }
  });

  it('al editar se guarda normalizado y «/» vuelve a la raíz', async () => {
    let r = await patchService(gitId, { config: { rootDir: '/apps/api/' } });
    expect(r.statusCode, r.body).toBe(200);
    expect((getService(gitId)!.config as GitConfig).rootDir).toBe('apps/api');

    // Reenviar el mismo directorio escrito de otra forma no es un cambio.
    r = await patchService(gitId, { config: { rootDir: '/apps/api' } });
    expect(r.statusCode, r.body).toBe(200);
    expect(JSON.parse(r.body).needsRedeploy).toBeFalsy();

    r = await patchService(gitId, { config: { rootDir: '/' } });
    expect(r.statusCode, r.body).toBe(200);
    expect(getService(gitId)!.config).not.toHaveProperty('rootDir');
  });

  it('al editar rechaza lo que se sale del repositorio y no toca lo guardado', async () => {
    await patchService(gitId, { config: { rootDir: 'apps/api' } });
    for (const rootDir of ['..', '../x', 'a/../../b']) {
      const r = await patchService(gitId, { config: { rootDir } });
      expect(r.statusCode, rootDir).toBe(400);
      expect(JSON.parse(r.body).error).toBe(FUERA);
    }
    expect((getService(gitId)!.config as GitConfig).rootDir).toBe('apps/api');
    await patchService(gitId, { config: { rootDir: null } });
    expect(getService(gitId)!.config).not.toHaveProperty('rootDir');
  });
});
