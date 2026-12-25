/**
 * Una web cortada por impago no vuelve a funcionar sin pagar.
 *
 * El corte para la web una vez, y nada impedía ponerla otra vez en marcha: el
 * propietario con «Iniciar» o «Desplegar», o un aviso de GitHub sin que nadie
 * pulsara nada. Se comprueba cada origen, que lo publicado durante el corte no
 * se pierde y que al pagar vuelve todo.
 *
 * Docker y Mailway son dobles: parar y arrancar solo se anotan.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const docker = vi.hoisted(() => ({ acciones: [] as string[], despliegue: null as Promise<void> | null, sinContenedor: new Set<string>(), imagenes: new Set<string>() }));
vi.mock('../src/docker/containers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/docker/containers')>()),
  imageExists: async (tag: string) => docker.imagenes.has(tag),
}));
vi.mock('../src/docker/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/docker/client')>()),
  // El despliegue pregunta con `true`: aquí termina sin clonar ni construir
  // nada, y `despliegue` lo deja a medias el tiempo que haga falta.
  dockerAvailable: async (fresco?: boolean) => {
    if (fresco && docker.despliegue) await docker.despliegue;
    return !fresco;
  },
}));
vi.mock('../src/routes/services', async (importOriginal) => {
  const db = await import('../src/db');
  return {
    ...(await importOriginal<typeof import('../src/routes/services')>()),
    pararOArrancarServicio: async (_p: unknown, service: { id: string }, action: 'start' | 'stop') => {
      docker.acciones.push(`${action}:${service.id}`);
      if (action === 'start' && docker.sinContenedor.has(service.id)) return 0;
      db.setServiceStopped(service.id, action === 'stop');
      return 1;
    },
  };
});

import { buildApp } from '../src/app';
import { cortesImpagoTick, programarCorte } from '../src/corteimpago';
import { corteDeServicio, TEXTOS_CORTE } from '../src/cortado';
import { marcarEnOtroServidor } from '../src/enotroservidor';
import {
  closeDb,
  createDeployment,
  createProject,
  createService,
  createUser,
  createWorkspaceRow,
  getService,
  initDb,
  listDeployments,
  negocioGet,
  setServiceStopped,
  setSetting,
  updateDeployment,
} from '../src/db';
import { triggerDeploy } from '../src/deploy/deployer';
import { MAILWAY_SETTING } from '../src/mailway';
import { publicarWeb } from '../src/sitioacceso';
import { hashPassword } from '../src/util';

const MISMO = { origin: 'http://localhost', host: 'localhost' };
const SECRETO = 'secreto-del-webhook';
let app: FastifyInstance;
let admin: string;

async function sesion(email: string): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: MISMO, payload: { email, password: 'secreto123' } });
  return String([r.headers['set-cookie']].flat()[0]).split(';')[0];
}

beforeAll(async () => {
  initDb();
  app = buildApp();
  await app.ready();
  createUser('admin@cortado.test', hashPassword('secreto123'), 'admin');
  admin = await sesion('admin@cortado.test');
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  docker.acciones = [];
  docker.despliegue = null;
  docker.sinContenedor.clear();
  docker.imagenes.clear();
});

let n = 0;
async function cuenta() {
  n += 1;
  const ws = createWorkspaceRow(`Cuenta ${n}`);
  createUser(`titular${n}@cortado.test`, hashPassword('secreto123'), 'owner', ws.id);
  const p = createProject('Web', `web-cortado-${n}`, null, ws.id);
  const web = createService(p.id, 'web', 'web', 'image', { image: 'nginx:1.27.0', port: 80, domains: [] });
  const repo = createService(p.id, 'app', 'app', 'git', {
    repoUrl: 'https://github.com/acme/web',
    branch: 'main',
    port: 3000,
    domains: [],
    webhookSecret: SECRETO,
    autoDeploy: true,
  } as never);
  const base = createService(p.id, 'db', 'db', 'database', { engine: 'postgres', version: '16', backupSchedule: 'off' } as never);
  return { ws, p, web, repo, base, titular: await sesion(`titular${n}@cortado.test`) };
}

async function llevarA(workspaceId: string, objetivo: 'suspendido' | 'activo'): Promise<void> {
  programarCorte(workspaceId, objetivo);
  for (let i = 0; i < 100; i++) {
    await cortesImpagoTick();
    const f = negocioGet<{ web_hecho: number; correo_hecho: number }>('SELECT web_hecho, correo_hecho FROM cortes_impago WHERE workspace_id = ?', workspaceId);
    if (!f || (f.web_hecho && f.correo_hecho)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('El corte no ha terminado');
}

const pedir = (url: string, cookie: string, payload: object = {}) => app.inject({ method: 'POST', url, headers: { cookie, ...MISMO }, payload });

async function avisoDeGithub(serviceId: string, sha: string) {
  const body = JSON.stringify({ ref: 'refs/heads/main', after: sha });
  const firma = 'sha256=' + crypto.createHmac('sha256', SECRETO).update(body).digest('hex');
  return app.inject({
    method: 'POST',
    url: `/api/webhooks/github/${serviceId}`,
    payload: body,
    headers: { 'content-type': 'application/json', 'x-github-event': 'push', 'x-hub-signature-256': firma },
  });
}

describe('web cortada por impago', () => {
  it('el titular no la pone en marcha con ningún botón', async () => {
    const c = await cuenta();
    await llevarA(c.ws.id, 'suspendido');
    expect(docker.acciones.sort()).toEqual([`stop:${c.web.id}`, `stop:${c.repo.id}`].sort());

    for (const url of [
      `/api/services/${c.web.id}/start`,
      `/api/services/${c.web.id}/restart`,
      `/api/services/${c.web.id}/deploy`,
      `/api/projects/${c.p.id}/deploy-all`,
      `/api/projects/${c.p.id}/stacks`,
    ]) {
      const r = await pedir(url, c.titular);
      expect([url, r.statusCode, r.json()]).toEqual([url, 409, { error: TEXTOS_CORTE.impago.error, code: 'suspended_for_nonpayment' }]);
    }
    expect(getService(c.web.id)?.stopped_at).toBeTruthy();
    expect(listDeployments(c.web.id)).toHaveLength(0);

    const anterior = createDeployment(c.repo.id, 'manual', 'skyway/app:1', { conservarParada: true });
    updateDeployment(anterior.id, { status: 'success' });
    const vuelta = await pedir(`/api/deployments/${anterior.id}/rollback`, c.titular);
    expect([vuelta.statusCode, vuelta.json().code]).toEqual([409, 'suspended_for_nonpayment']);
    expect(getService(c.repo.id)?.stopped_at).toBeTruthy();
  });

  it('la administración puede iniciarla, y una base de datos nunca se bloquea', async () => {
    const c = await cuenta();
    await llevarA(c.ws.id, 'suspendido');
    // Sin contenedores de verdad la acción no llega a buen fin: lo que cuenta es que el impago no la rechaza.
    expect((await pedir(`/api/services/${c.web.id}/start`, admin)).json().code).toBeUndefined();
    expect((await pedir(`/api/services/${c.base.id}/restart`, c.titular)).json().code).toBeUndefined();
    expect(corteDeServicio(c.web)).toBe('impago');
    expect(corteDeServicio(c.base)).toBeNull();
  });

  it('un aviso de GitHub queda retenido, no borra la parada y se despliega una sola vez al pagar', async () => {
    const c = await cuenta();
    await llevarA(c.ws.id, 'suspendido');
    expect((await avisoDeGithub(c.repo.id, 'a'.repeat(40))).statusCode).toBe(200);
    expect((await avisoDeGithub(c.repo.id, 'b'.repeat(40))).statusCode).toBe(200);
    expect(getService(c.repo.id)?.stopped_at).toBeTruthy();
    const retenidos = listDeployments(c.repo.id);
    expect(retenidos.map((d) => [d.status, d.error])).toEqual([
      ['canceled', TEXTOS_CORTE.impago.retenido],
      ['canceled', TEXTOS_CORTE.impago.retenido],
    ]);

    docker.acciones = [];
    await llevarA(c.ws.id, 'activo');
    // Vuelve la versión que había y después se despliega lo último que se publicó.
    expect(docker.acciones.sort()).toEqual([`start:${c.web.id}`, `start:${c.repo.id}`].sort());
    const nuevos = listDeployments(c.repo.id).filter((d) => !retenidos.some((r) => r.id === d.id));
    expect(nuevos.map((d) => d.trigger)).toEqual(['webhook']);
    expect(listDeployments(c.web.id)).toHaveLength(0);

    // Otro impago y otro pago: lo ya desplegado no se repite.
    await llevarA(c.ws.id, 'suspendido');
    const antes = listDeployments(c.repo.id).length;
    await llevarA(c.ws.id, 'activo');
    expect(listDeployments(c.repo.id)).toHaveLength(antes);
  });

  it('publicar una web subida también queda retenido', async () => {
    const c = await cuenta();
    const sitio = createService(c.p.id, 'sitio', 'sitio', 'image', { image: 'nginx:1.27.0', port: 8080, domains: [], staticSite: {} } as never);
    await llevarA(c.ws.id, 'suspendido');
    const d = publicarWeb(sitio.id, 'manual');
    expect(d?.error).toBe(TEXTOS_CORTE.impago.retenido);
    expect(getService(sitio.id)?.stopped_at).toBeTruthy();
  });

  it('las variables de correo no hacen perder el código publicado antes', async () => {
    const c = await cuenta();
    await llevarA(c.ws.id, 'suspendido');
    await avisoDeGithub(c.repo.id, 'c'.repeat(40));
    triggerDeploy(c.repo.id, 'mailway', { imageTag: 'skyway/app:vieja' });
    await llevarA(c.ws.id, 'activo');
    const [ultimo] = listDeployments(c.repo.id);
    // Con la imagen antigua, el push de antes no llegaría nunca a la web.
    expect([ultimo.trigger, ultimo.image_tag]).toEqual(['webhook', null]);
  });

  it('un despliegue a medias se corta antes de parar la web y queda retenido', async () => {
    const c = await cuenta();
    let seguir = () => {};
    docker.despliegue = new Promise<void>((r) => (seguir = r));
    const d = triggerDeploy(c.web.id, 'manual');
    await new Promise((r) => setTimeout(r, 20));
    programarCorte(c.ws.id, 'suspendido');
    await new Promise((r) => setTimeout(r, 50));
    // Con el despliegue vivo no se da la web por parada: crearía su contenedor después.
    expect(docker.acciones).not.toContain(`stop:${c.web.id}`);
    seguir();
    await llevarA(c.ws.id, 'suspendido');
    expect(docker.acciones).toContain(`stop:${c.web.id}`);
    const fila = listDeployments(c.web.id).find((x) => x.id === d.id);
    expect([fila?.status, fila?.error]).toEqual(['canceled', TEXTOS_CORTE.impago.retenido]);
    expect(getService(c.web.id)?.stopped_at).toBeTruthy();
  });

  it('si al pagar falta el contenedor, se recrea la versión que había, y nunca la cabeza de la rama', async () => {
    const c = await cuenta();
    const publicado = (id: string, imagen: string, commit: string | null) => {
      const d = createDeployment(id, 'manual', imagen, { conservarParada: true });
      updateDeployment(d.id, { status: 'success', commit_sha: commit });
    };
    publicado(c.repo.id, 'skyway/app:1', 'd'.repeat(40));
    publicado(c.web.id, 'nginx:1.27.0', null);
    await llevarA(c.ws.id, 'suspendido');
    docker.sinContenedor.add(c.repo.id).add(c.web.id);

    // Con su imagen en el servidor no se compila nada; una imagen pública se vuelve a descargar.
    docker.imagenes.add('skyway/app:1');
    await llevarA(c.ws.id, 'activo');
    const ultimo = (id: string) => listDeployments(id)[0];
    expect(ultimo(c.repo.id)).toMatchObject({ trigger: 'sin-contenedor', image_tag: 'skyway/app:1', target_commit: null });
    expect(ultimo(c.web.id)).toMatchObject({ trigger: 'sin-contenedor', image_tag: null, target_commit: null });
    expect([getService(c.repo.id)?.stopped_at, getService(c.web.id)?.stopped_at]).toEqual([null, null]);
    expect(negocioGet('SELECT 1 FROM cortes_impago_servicios WHERE workspace_id = ?', c.ws.id)).toBeUndefined();

    // Sin la imagen (`docker system prune -a`), se reconstruye el mismo commit; y lo publicado durante el corte sale después.
    await llevarA(c.ws.id, 'suspendido');
    await avisoDeGithub(c.repo.id, 'e'.repeat(40));
    docker.imagenes.clear();
    const antes = listDeployments(c.repo.id).length;
    await llevarA(c.ws.id, 'activo');
    const nuevos = listDeployments(c.repo.id);
    expect(nuevos.slice(0, nuevos.length - antes).map((d) => [d.trigger, d.target_commit])).toEqual([
      ['webhook', null],
      ['sin-contenedor', 'd'.repeat(40)],
    ]);
  });

  it('un servicio que nunca se desplegó no bloquea la vuelta ni crea despliegues', async () => {
    const c = await cuenta();
    await llevarA(c.ws.id, 'suspendido');
    docker.sinContenedor.add(c.repo.id);
    await llevarA(c.ws.id, 'activo');
    expect(listDeployments(c.repo.id)).toHaveLength(0);
    expect(getService(c.repo.id)?.stopped_at).toBeFalsy();
  });

  it('el proyecto de Mailway sigue funcionando aunque sea de la cuenta', async () => {
    const c = await cuenta();
    setSetting(MAILWAY_SETTING.serviceId, c.web.id);
    try {
      await llevarA(c.ws.id, 'suspendido');
      expect(docker.acciones).toEqual([]);
      expect(corteDeServicio(c.web)).toBeNull();
    } finally {
      setSetting(MAILWAY_SETTING.serviceId, '');
    }
  });

  it('con la web en otro servidor el corte no se da por hecho, y al pagar termina', async () => {
    const c = await cuenta();
    marcarEnOtroServidor(c.p.id, { servidor: '203.0.113.9', desde: Date.now(), enMarcha: [] });
    programarCorte(c.ws.id, 'suspendido');
    const corte = () => negocioGet<{ web_hecho: number; ultimo_error: string }>('SELECT web_hecho, ultimo_error FROM cortes_impago WHERE workspace_id = ?', c.ws.id);
    await vi.waitFor(async () => {
      await cortesImpagoTick();
      expect(corte()).toEqual({ web_hecho: 0, ultimo_error: 'web: El proyecto «Web» está en otro servidor: hay que detenerlo allí.' });
    });
    expect(docker.acciones).toEqual([]);
    await llevarA(c.ws.id, 'activo');
    expect(corte()).toBeUndefined();
  });

  it('un servicio parado por su dueño antes del impago sigue parado al pagar', async () => {
    const c = await cuenta();
    setServiceStopped(c.web.id, true);
    await llevarA(c.ws.id, 'suspendido');
    await llevarA(c.ws.id, 'activo');
    expect(getService(c.web.id)?.stopped_at).toBeTruthy();
  });
});

it('ningún despliegue se crea sin pasar por la comprobación del impago', () => {
  const raiz = path.join(__dirname, '../src');
  const con = (fs.readdirSync(raiz, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.ts') && /(?<!function )\bcreateDeployment\(/.test(fs.readFileSync(path.join(raiz, f), 'utf8')))
    .map((f) => f.replace(/\\/g, '/'))
    .sort();
  // `stackdeploy.ts` solo lo usa para anotar los servicios que no se han llegado a desplegar.
  expect(con).toEqual(['deploy/deployer.ts', 'deploy/stackdeploy.ts']);
});
