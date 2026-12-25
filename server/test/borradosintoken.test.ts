/**
 * Con el token de un administrador no se borra ni se cambia de cuenta nada: se
 * prepara en «Por aprobar» y lo hace la sesión de una persona. La excepción son las
 * webs de prueba de la empresa (`borradosintoken.ts`).
 */
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../src/docker/client', async (original) => ({ ...((await original()) as object), dockerAvailable: async () => true }));
const restaurada = vi.hoisted(() => [] as string[]);
vi.mock('../src/backups', async (original) => ({
  ...((await original()) as object),
  restoreBackup: async (_p: unknown, _s: unknown, file: string) => void restaurada.push(file),
}));
vi.mock('../src/purge', async (original) => ({
  ...((await original()) as object),
  purgeService: async (_p: unknown, s: { id: string }) => (deleteService(s.id), INFORME),
  purgeProject: async (p: { id: string }) => (deleteProject(p.id), INFORME),
}));

import { buildApp } from '../src/app';
import { crearClaveAgentes } from '../src/agentesauth';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { estrenarWebsDePrueba } from '../src/borradosintoken';
import { config } from '../src/config';
import {
  closeDb, createProject, createService, createUser, createWorkspaceRow, deleteProject, deleteService, getProject, getService, getWorkspace, initDb,
  insertApiToken, listAlerts, negocioRun, setProjectWorkspace, setSetting,
} from '../src/db';
import { hashPassword, randomToken } from '../src/util';

const INFORME = { services: 1, volumes: [], images: [], backups: 0, warnings: [], containers: 0, networks: 0 };
type Json = Record<string, any>;
let app: FastifyInstance;
let sesion: Record<string, string>;
let token: Record<string, string>;
let n = 0;

async function pide(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; json: Json }> {
  const r = await app.inject({ method, url, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { payload: JSON.stringify(body) } : {}) });
  return { status: r.statusCode, json: r.json() };
}
const conToken = (userId: string) => {
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: userId, name: 'agentes', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secreto}` };
};
/** Prepara la acción con el token y la aprueba la persona. */
async function aprobada(accion: string, datos: Json): Promise<Json> {
  const a = await pide('POST', '/api/aprobaciones', token, { accion, datos });
  expect(a.status, JSON.stringify(a.json)).toBe(201);
  const { huella } = (await pide('GET', `/api/aprobaciones/${a.json.id}`, sesion)).json;
  const r = await pide('POST', `/api/aprobaciones/${a.json.id}/aprobar`, sesion, { huella });
  expect(r.json.estado, JSON.stringify(r.json)).toBe('hecha');
  return a.json;
}
const web = (projectId: string, name: string, domains: string[]) => createService(projectId, name, name, 'image', { image: 'x', staticSite: true, domains } as never);
const borra = (s: { id: string; name: string }, h = token) => pide('DELETE', `/api/services/${s.id}?confirm=${s.name}`, h);
const pr = (name: string, ws: string | null = null) => {
  const p = createProject(name, `p${++n}`, null);
  if (ws) setProjectWorkspace(p.id, ws, name);
  return getProject(p.id)!;
};

beforeAll(async () => {
  initDb();
  const u = createUser('admin@example.com', hashPassword('contraseña-de-prueba-1'), 'admin');
  sesion = { cookie: `skyway_token=${signToken(u.id)}`, 'sec-fetch-site': 'same-origin' };
  token = conToken(u.id);
  app = buildApp();
  await app.ready();
});
beforeEach(() => {
  negocioRun("DELETE FROM alerts");
  negocioRun("DELETE FROM settings WHERE key = 'webs-prueba:proyecto'");
});
afterAll(async () => {
  await app.close();
  closeDb();
});

it('servicio, proyecto, cuenta y copia: con el token, no; aprobado por una persona, sí', async () => {
  const ws = createWorkspaceRow('Taller Sol', {});
  const p = pr('Taller', ws.id);
  const s = web(p.id, 'tienda', ['taller.test']);
  const dir = path.join(config.dataDir, 'backups', s.id);
  fs.mkdirSync(dir, { recursive: true });
  const fichero = 'copia-1.dump';
  fs.writeFileSync(path.join(dir, fichero), 'x');

  for (const [url, accion] of [
    [`/api/services/${s.id}?confirm=tienda`, 'borrar_servicio'],
    [`/api/projects/${p.id}?confirm=Taller`, 'borrar_proyecto'],
    [`/api/services/${s.id}/backups/${fichero}`, 'borrar_copia'],
    [`/api/workspaces/${ws.id}`, 'borrar_cuenta'],
  ]) {
    expect(await pide('DELETE', url, token), url).toMatchObject({ status: 403, json: { code: 'approval_required', accion } });
  }
  expect(getService(s.id) && getProject(p.id) && getWorkspace(ws.id)).toBeTruthy();

  await aprobada('borrar_copia', { serviceId: s.id, fichero });
  expect(fs.existsSync(path.join(dir, fichero))).toBe(false);
  await aprobada('borrar_servicio', { serviceId: s.id });
  expect(getService(s.id)).toBeUndefined();
  await aprobada('borrar_proyecto', { projectId: p.id });
  expect(getProject(p.id)).toBeUndefined();
  await aprobada('borrar_cuenta', { workspaceId: ws.id });
  expect(getWorkspace(ws.id)).toBeUndefined();
});

it('restaurar una copia sobre los datos en uso también lo aprueba una persona', async () => {
  const p = pr('Reservas');
  const s = createService(p.id, 'base', 'base', 'database', { template: 'postgres' } as never);
  const dir = path.join(config.dataDir, 'backups', s.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'copia-2.dump'), 'x');
  const url = `/api/services/${s.id}/backups/copia-2.dump/restore`;
  expect((await pide('POST', url, token, { confirm: true })).json).toMatchObject({ code: 'approval_required', accion: 'restaurar_copia' });
  expect(restaurada).toEqual([]);
  await aprobada('restaurar_copia', { serviceId: s.id, fichero: 'copia-2.dump' });
  expect(restaurada).toEqual(['copia-2.dump']);
});

it('un token no saca un proyecto de su cuenta, ni por el identificador ni por el nombre', async () => {
  const ws = createWorkspaceRow('Panadería', {});
  const p = pr('Web pan', ws.id);
  expect((await pide('PATCH', `/api/projects/${p.id}`, token, { name: 'Web del pan' })).status).toBe(200);
  for (const body of [{ workspaceId: null }, { client: 'Otra cuenta que no existe' }, { client: '' }]) {
    expect((await pide('PATCH', `/api/projects/${p.id}`, token, body)).json.code, JSON.stringify(body)).toBe('approval_required');
  }
  expect(getProject(p.id)!.workspace_id).toBe(ws.id);
  await aprobada('cuenta_de_proyecto', { projectId: p.id, workspaceId: null });
  expect(getProject(p.id)!.workspace_id).toBeNull();
});

it('el propietario de una cuenta sigue borrando lo suyo con su token', async () => {
  const ws = createWorkspaceRow('Autónoma', {});
  const dueno = createUser('dueno@cliente.test', hashPassword('contraseña-de-prueba-1'), 'owner', ws.id);
  const p = pr('Suyo', ws.id);
  const s = web(p.id, 'suya', []);
  expect((await borra(s, conToken(dueno.id))).status).toBe(200);
});

it('las webs de prueba se retiran con el token y dejan aviso, y nada más pasa por una', async () => {
  const p = pr('Maquetas');
  const [a, b, c] = ['maqueta-a', 'maqueta-b', 'maqueta-c'].map((x) => web(p.id, x, [`${x}.propuestas.nubimio.test`]));
  // Sin el proyecto anotado ni una clave de agentes, no hay excepción.
  expect((await borra(a)).status).toBe(403);
  estrenarWebsDePrueba();
  expect((await borra(a)).status).toBe(200);
  expect(listAlerts({ openOnly: true, limit: 50 }).find((x) => x.type === 'cambio_sin_sesion')?.message).toContain('maqueta-a');

  // Con un dominio propio ya es la web de alguien.
  negocioRun('UPDATE services SET config = ? WHERE id = ?', JSON.stringify({ image: 'x', staticSite: true, domains: ['maqueta-b.propuestas.nubimio.test', 'negocio.test'] }), b.id);
  expect((await borra(b)).status).toBe(403);
  // Otro proyecto con el mismo nombre no hereda la excepción.
  const otro = pr('Maquetas');
  const d = web(otro.id, 'maqueta-d', ['maqueta-d.propuestas.nubimio.test']);
  expect((await borra(d)).status).toBe(403);
  // Con algo que no sea una web subida, el proyecto entero la pierde.
  const app2 = createService(p.id, 'base', 'base', 'database', { template: 'postgres' } as never);
  expect((await borra(c)).status).toBe(403);
  deleteService(app2.id);
  // Asignado a la cuenta de un cliente, también.
  setProjectWorkspace(p.id, createWorkspaceRow('Cliente', {}).id, 'Cliente');
  expect((await borra(c)).status).toBe(403);
});

it('el proyecto asignado a una clave de agentes también vale, mientras la clave esté viva', async () => {
  setSetting('webs-prueba:proyecto', '-');
  const p = pr('Pruebas');
  const [a, b] = ['uno', 'dos'].map((x) => web(p.id, x, [`${x}.pruebas.nubimio.test`]));
  const { key } = crearClaveAgentes({ name: 'k', projectId: p.id, dominio: 'pruebas.nubimio.test', createdBy: null });
  expect((await borra(a)).status).toBe(200);
  negocioRun('UPDATE agentes_keys SET expires_at = 1 WHERE id = ?', key.id);
  expect((await borra(b)).status).toBe(403);
});

it('un presupuesto hecho con el token no da acceso a una cuenta sin propietario', async () => {
  const ws = createWorkspaceRow('Sin dueño', { billing_email: 'antiguo@cliente.test' });
  const cuerpo = (workspaceId: string | null) => ({ workspaceId, customerName: 'X', email: 'otro@fuera.test', title: 'Web', lines: [{ label: 'Web', qty: 1, unitCents: 100, taxRate: 21 }] });
  expect((await pide('POST', '/api/quotes', token, cuerpo(ws.id))).json.code).toBe('session_required');
  const q = (await pide('POST', '/api/quotes', token, cuerpo(null))).json.quote;
  expect((await pide('PATCH', `/api/quotes/${q.id}`, token, { workspaceId: ws.id })).json.code).toBe('session_required');
  expect((await pide('POST', '/api/quotes', sesion, cuerpo(ws.id))).status).toBe(201);
  createUser('dueno2@cliente.test', hashPassword('contraseña-de-prueba-1'), 'owner', ws.id);
  expect((await pide('POST', '/api/quotes', token, cuerpo(ws.id))).status).toBe(201);
});
