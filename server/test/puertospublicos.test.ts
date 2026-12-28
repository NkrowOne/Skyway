/** Puertos públicos adicionales de un servicio, TCP o UDP (puertospublicos.ts). */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** Lo que se le pide a Docker al crear cada contenedor. */
const creados = vi.hoisted(() => [] as any[]);
vi.mock('../src/docker/client', async (original) => {
  const real = await original<typeof import('../src/docker/client')>();
  const docker = {
    getContainer: () => ({ remove: async () => undefined, inspect: async () => Promise.reject(Object.assign(new Error('no existe'), { statusCode: 404 })) }),
    getNetwork: () => ({ connect: async () => undefined }),
    createContainer: async (o: unknown) => (creados.push(o), { id: 'c1', start: async () => undefined }),
  };
  return { ...real, docker, dockerQuery: docker };
});

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { createProject, createService, createUser, getService, initDb, insertApiToken, listAlerts, negocioAll, negocioRun, setSetting, setUserProjects } from '../src/db';
import { runServiceContainer } from '../src/docker/containers';
import type { ImageConfig, ProjectRow, PuertoExtra, ServiceRow, UserRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { guardarLectura } from '../src/vigiaaccesos';

let app: FastifyInstance;
let proj: ProjectRow;
let admin: UserRow;
let miembro: UserRow;
let juego: ServiceRow;
const cookie = (u: UserRow) => ({ cookie: `skyway_token=${signToken(u.id)}`, 'sec-fetch-site': 'same-origin' });

const BEDROCK: PuertoExtra = { protocol: 'udp', port: 19132, hostPort: 19132 };
const VOZ: PuertoExtra = { protocol: 'udp', port: 24454, hostPort: 24454 };

async function guardar(config: object, o: { quien?: Record<string, string>; id?: string } = {}) {
  const r = await app.inject({
    method: 'PATCH',
    url: `/api/services/${o.id ?? juego.id}`,
    headers: o.quien ?? cookie(admin),
    payload: { config },
  });
  return { status: r.statusCode, body: r.json() as { error?: string; needsRedeploy?: boolean } };
}
const cfg = (id = juego.id) => getService(id)!.config as ImageConfig;
const imagen = (nombre: string, c: Partial<ImageConfig> = {}, tipo: ServiceRow['type'] = 'image') =>
  createService(proj.id, nombre, nombre.toLowerCase(), tipo, { image: 'x', domains: [], ...c } as ImageConfig);

beforeAll(async () => {
  initDb();
  app = buildApp();
  await app.ready();
  admin = createUser('admin@example.com', hashPassword('contraseña1'), 'admin');
  miembro = createUser('miembro@example.com', hashPassword('contraseña1'), 'member');
  proj = createProject('Juegos', 'juegos');
  setUserProjects(miembro.id, [proj.id]);
});
afterAll(() => app.close());

beforeEach(() => {
  creados.length = 0;
  negocioRun('DELETE FROM services');
  negocioRun('DELETE FROM alerts');
  setSetting('accesos.lectura', null);
  juego = imagen('Calvos', { port: 25565, hostPort: 25565 });
});

describe('guardar los puertos adicionales', () => {
  it('guarda varios UDP junto al TCP principal, que no cambia', async () => {
    expect(await guardar({ hostPort: 25565, extraPorts: [BEDROCK, VOZ] })).toMatchObject({ status: 200, body: { needsRedeploy: true } });
    expect(cfg()).toMatchObject({ hostPort: 25565, port: 25565, extraPorts: [BEDROCK, VOZ] });
    // Guardar lo mismo no pide desplegar; retirarlos deja la configuración como al principio.
    expect((await guardar({ hostPort: 25565, extraPorts: [VOZ, BEDROCK] })).body.needsRedeploy).toBe(false);
    expect((await guardar({ extraPorts: [] })).body.needsRedeploy).toBe(true);
    expect(cfg()).not.toHaveProperty('extraPorts');
  });

  it('un servicio sin adicionales no cambia ni pide desplegar al guardar el formulario', async () => {
    const antes = getService(juego.id)!;
    expect((await guardar({ hostPort: 25565, extraPorts: [] })).body.needsRedeploy).toBe(false);
    expect(getService(juego.id)!.config).toEqual(antes.config);
  });

  it('sin puerto público asigna uno libre y lo conserva', async () => {
    guardarLectura({ formato: 1, puertos: ['20000/udp'], ssh: null, fail2ban: false });
    imagen('Otro', { extraPorts: [{ protocol: 'udp', port: 1, hostPort: 20001 }] });
    const pedido = { extraPorts: [{ protocol: 'udp', port: 19132 }, { protocol: 'udp', port: 24454, hostPort: 20002 }] };
    expect((await guardar(pedido)).status).toBe(200);
    expect(cfg().extraPorts).toEqual([{ ...BEDROCK, hostPort: 20003 }, { ...VOZ, hostPort: 20002 }]);
    expect((await guardar(pedido)).body.needsRedeploy).toBe(false);
    expect(cfg().extraPorts![0].hostPort).toBe(20003);
  });

  it('dos servicios no publican el mismo puerto, salvo con distinto protocolo', async () => {
    const otro = imagen('Otro', { port: 80, extraPorts: [BEDROCK] });
    expect(await guardar({ extraPorts: [BEDROCK] })).toMatchObject({ status: 409, body: { error: 'El puerto 19132/udp ya lo utiliza el servicio «Otro».' } });
    expect((await guardar({ extraPorts: [{ ...BEDROCK, protocol: 'tcp' }] })).status).toBe(200);
    // El principal es TCP: choca con el 25565/tcp del juego, no con el UDP.
    expect((await guardar({ extraPorts: [{ protocol: 'tcp', port: 1, hostPort: 25565 }] }, { id: otro.id })).status).toBe(409);
    expect((await guardar({ extraPorts: [{ protocol: 'udp', port: 1, hostPort: 25565 }] }, { id: otro.id })).status).toBe(200);
    // Y un principal nuevo no ocupa el adicional de otro.
    expect(await guardar({ hostPort: 19132 }, { id: otro.id })).toMatchObject({ status: 409, body: { error: expect.stringContaining('19132/tcp') } });
  });

  it('dos servicios que ya comparten el puerto principal siguen pudiendo hacerlo', async () => {
    const otro = imagen('Reserva', { port: 25565 });
    expect((await guardar({ hostPort: 25565 }, { id: otro.id })).status).toBe(200);
  });

  it('un puerto repetido en el propio servicio se rechaza', async () => {
    expect((await guardar({ extraPorts: [BEDROCK, { ...VOZ, hostPort: 19132 }] })).status).toBe(400);
    expect((await guardar({ extraPorts: [{ protocol: 'tcp', port: 1, hostPort: 25565 }] })).status).toBe(400);
  });

  it.each([
    ['los anteriores al 1024', { protocol: 'udp', port: 5000, hostPort: 443 }],
    ['el correo de Mailway', { protocol: 'tcp', port: 5000, hostPort: 4190 }],
    ['el SFTP', { protocol: 'tcp', port: 5000, hostPort: 2222 }],
    ['el panel', { protocol: 'tcp', port: 5000, hostPort: 4000 }],
    ['SSH en otro puerto', { protocol: 'tcp', port: 5000, hostPort: 2022 }],
    ['un UDP amplificable, por fuera', { protocol: 'udp', port: 5000, hostPort: 11211 }],
    ['un UDP amplificable, por dentro', { protocol: 'udp', port: 53, hostPort: 20053 }],
    ['un UDP amplificable sin elegir el público', { protocol: 'udp', port: 53 }],
    ['un puerto que no existe', { protocol: 'udp', port: 5000, hostPort: 70000 }],
    ['otro protocolo', { protocol: 'sctp', port: 5000, hostPort: 5000 }],
    ['una fila sin puerto del servicio', { protocol: 'udp', port: null, hostPort: 5000 }],
  ])('no admite %s', async (_caso, puerto) => {
    guardarLectura({ formato: 1, puertos: [], ssh: { puertos: [2022], contrasena: false, interactivo: false, root: 'no' }, fail2ban: true });
    expect((await guardar({ extraPorts: [puerto] })).status).toBe(400);
    expect(cfg().extraPorts).toBeUndefined();
  });

  it('admite 10 puertos como máximo', async () => {
    const n = (cuantos: number) => Array.from({ length: cuantos }, (_, i) => ({ protocol: 'udp', port: 6000 + i }));
    expect((await guardar({ extraPorts: n(11) })).status).toBe(400);
    expect((await guardar({ extraPorts: n(10) })).status).toBe(200);
  });

  it('solo los cambia un administrador; el mismo valor no molesta', async () => {
    const quien = cookie(miembro);
    expect((await guardar({ extraPorts: [BEDROCK] }, { quien })).status).toBe(403);
    await guardar({ extraPorts: [BEDROCK] });
    expect((await guardar({ extraPorts: [BEDROCK], healthcheckPath: null }, { quien })).status).toBe(200);
    expect((await guardar({ extraPorts: [] }, { quien })).status).toBe(403);
    expect(cfg().extraPorts).toEqual([BEDROCK]);
  });

  it('queda en la auditoría y, con un token, avisa', async () => {
    const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
    insertApiToken({ user_id: admin.id, name: 'agente', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
    await guardar({ extraPorts: [BEDROCK] });
    expect(listAlerts()).toHaveLength(0);
    expect((await guardar({ extraPorts: [VOZ] }, { quien: { authorization: `Bearer ${secreto}` } })).status).toBe(200);
    expect(listAlerts().map((a) => a.message)).toEqual([expect.stringContaining('Antes: 19132/udp → 19132. Ahora: 24454/udp → 24454')]);
    expect(negocioAll("SELECT 1 FROM audit_log WHERE action = 'service_ports' AND target_id = ?", juego.id)).toHaveLength(2);
  });

  it('las réplicas no los admiten, y una base de datos los ignora', async () => {
    const web = imagen('Web', { port: 80 });
    expect((await guardar({ replicas: 2, extraPorts: [BEDROCK] }, { id: web.id })).status).toBe(400);
    const bd = createService(proj.id, 'Base', 'base', 'database', { template: 'postgres', version: '16' });
    expect((await guardar({ extraPorts: [BEDROCK] }, { id: bd.id })).status).toBe(200);
    expect(getService(bd.id)!.config).not.toHaveProperty('extraPorts');
  });
});

describe('el contenedor', () => {
  const crear = (o: object) =>
    runServiceContainer({ project: proj, service: juego, image: 'x', env: {}, deploymentId: 'd', internalPort: 25565, domains: [], hostPort: 25565, ...o });

  it('sin adicionales se crea igual que siempre', async () => {
    await crear({});
    await crear({ extraPorts: [] });
    expect(creados[0].ExposedPorts).toEqual({ '25565/tcp': {} });
    expect(creados[0].HostConfig.PortBindings).toEqual({ '25565/tcp': [{ HostPort: '25565' }] });
    expect(creados[1]).toEqual(creados[0]);
  });

  it('añade cada adicional con su protocolo, solo por IPv4', async () => {
    await crear({ extraPorts: [BEDROCK, { protocol: 'tcp', port: 25565, hostPort: 25570 }] });
    expect(creados[0].HostConfig.PortBindings).toEqual({
      '25565/tcp': [{ HostPort: '25565' }, { HostIp: '0.0.0.0', HostPort: '25570' }],
      '19132/udp': [{ HostIp: '0.0.0.0', HostPort: '19132' }],
    });
    expect(Object.keys(creados[0].ExposedPorts).sort()).toEqual(['19132/udp', '25565/tcp']);
  });

  it('funcionan sin puerto interno, y la copia de validación no los publica', async () => {
    await crear({ internalPort: null, hostPort: null, extraPorts: [VOZ] });
    await crear({ extraPorts: [VOZ], withHostPort: false });
    expect(creados[0].HostConfig.PortBindings).toEqual({ '24454/udp': [{ HostIp: '0.0.0.0', HostPort: '24454' }] });
    expect(creados[1].HostConfig.PortBindings).toBeUndefined();
  });
});
