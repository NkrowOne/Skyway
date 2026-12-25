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
  getUserByEmail, insertApiToken, insertPortalKey, listAlerts, negocioGet, negocioRun, setProjectWorkspace, setSetting,
} from '../src/db';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { MAILWAY_SETTING, resetMailwayCaches, workspaceExternalRef } from '../src/mailway';
import { generatePortalKey } from '../src/portalauth';
import { getQuote, quotePublicUrl } from '../src/quotes';
import { savePortalSettings } from '../src/brandmail';
import { createRequest } from '../src/requests';
import { carpetaContenido } from '../src/sitios';
import { systemBackupDir } from '../src/sysbackup';
import { hashPassword, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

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

it('sin dirección no es una web de prueba, y las suyas se cambian sin aprobación', async () => {
  const p = pr('Maquetas');
  const s = web(p.id, 'suelta', ['suelta.propuestas.nubimio.test']);
  setSetting('webs-prueba:proyecto', `${p.id} propuestas.nubimio.test`);
  expect((await pide('PATCH', `/api/services/${s.id}`, token, { config: { domains: [] } })).status).toBe(200);
  expect((await borra(s)).json).toMatchObject({ code: 'approval_required', accion: 'borrar_servicio' });
});

it('quitar direcciones, carpetas de datos o copias de un servicio lo aprueba una persona', async () => {
  const p = pr('Tienda', createWorkspaceRow('Tienda', {}).id);
  const s = createService(p.id, 'web', 'web', 'image', { image: 'x', domains: ['a.test', 'b.test'], volumes: [{ name: 'v1', containerPath: '/datos' }, { name: 'v2', containerPath: '/fotos' }] } as never);
  const base = createService(p.id, 'base', 'base', 'database', { template: 'postgres' } as never);
  const cambia = (id: string, config: Json) => pide('PATCH', `/api/services/${id}`, token, { config });
  for (const [id, config] of [[s.id, { domains: [] }], [s.id, { domains: ['b.test'] }], [s.id, { volumes: [] }], [base.id, { backupRetention: 1 }]] as const) {
    expect((await cambia(id, config)).json, JSON.stringify(config)).toMatchObject({ code: 'approval_required', accion: 'quitar_de_servicio' });
  }
  // Lo que no quita nada sigue abierto.
  expect((await cambia(base.id, { backupRetention: 14 })).status).toBe(200);
  expect((await cambia(s.id, { volumes: [{ containerPath: '/datos' }, { containerPath: '/fotos' }, { containerPath: '/mas' }] })).status).toBe(200);

  await aprobada('quitar_de_servicio', { serviceId: s.id, dominios: ['a.test'], carpetas: ['/fotos'] });
  const cfg = getService(s.id)!.config as Json;
  expect(cfg.domains).toEqual(['b.test']);
  expect(cfg.volumes.map((v: Json) => v.containerPath)).toEqual(['/datos', '/mas']);
  await aprobada('quitar_de_servicio', { serviceId: base.id, copias: 3 });
  expect((getService(base.id)!.config as Json).backupRetention).toBe(3);
});

it('la ficha lleva lo que no se puede imitar y no lleva caracteres invisibles', async () => {
  const ws = createWorkspaceRow('Bar\u200b \u202eLuna', {});
  createUser('luna@cliente.test', hashPassword('contraseña-de-prueba-1'), 'owner', ws.id);
  const p = pr('Web\u2060 luna', ws.id);
  const ficha = async (accion: string, datos: Json) => {
    const a = await pide('POST', '/api/aprobaciones', token, { accion, datos });
    return JSON.stringify((await pide('GET', `/api/aprobaciones/${a.json.id}`, sesion)).json);
  };
  const deProyecto = await ficha('borrar_proyecto', { projectId: p.id });
  for (const x of [p.id, ws.id, 'luna@cliente.test', 'creado el', 'Bar Luna', 'Web luna']) expect(deProyecto).toContain(x);
  expect(deProyecto).not.toMatch(/[\u200b\u202e\u2060]/);
  const deCuenta = await ficha('borrar_cuenta', { workspaceId: ws.id });
  for (const x of ['Cuotas en vigor que se eliminan', 'Cobros pendientes que se eliminan', 'Claves de IA que se eliminan']) expect(deCuenta).toContain(x);
});

it('un buzón se borra solo si lo aprueba una persona, desde la cuenta y desde el proyecto', async () => {
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  resetMailwayCaches();
  const ws = createWorkspaceRow('Con correo', {});
  const p = pr('Correo', ws.id);
  mw.clients.push({ id: 'cli_x', name: 'Con correo', slug: 'x', externalRef: workspaceExternalRef(ws.id), suspended: false, planId: 'pln_1' } as never);
  mw.domains.push({ id: 'dom_x', clientId: 'cli_x', domain: 'x.test', status: 'active', ownershipVerifiedAt: 1 } as never);
  for (const l of ['ana', 'bea']) mw.mailboxes.push({ id: `mbx_${l}`, domainId: 'dom_x', domain: 'x.test', localPart: l, email: `${l}@x.test`, displayName: l, quotaMb: 1024, status: 'active' } as never);
  negocioRun('INSERT INTO mailway_links (project_id, client_id, client_name, created_at) VALUES (?, ?, ?, ?)', p.id, 'cli_x', 'Con correo', 1);
  const quedan = () => mw.mailboxes.filter((m) => m.domainId === 'dom_x').map((m) => m.id);

  expect((await pide('DELETE', `/api/workspaces/${ws.id}/mail/mailboxes/mbx_ana`, token, { confirm: 'ana@x.test' })).json).toMatchObject({ code: 'approval_required', accion: 'borrar_buzon' });
  expect((await pide('DELETE', `/api/projects/${p.id}/mail/mailboxes/mbx_bea`, token)).json).toMatchObject({ code: 'approval_required', accion: 'borrar_buzon' });
  expect(quedan()).toEqual(['mbx_ana', 'mbx_bea']);
  await aprobada('borrar_buzon', { workspaceId: ws.id, mailboxId: 'mbx_ana' });
  await aprobada('borrar_buzon', { projectId: p.id, mailboxId: 'mbx_bea' });
  expect(quedan()).toEqual([]);
  vi.unstubAllGlobals();
});

it('archivos de una web, solicitudes y copias de Skyway: aprobación; copiar sobre una base en uso: sesión', async () => {
  const p = pr('Varios');
  const s = web(p.id, 'publica', ['publica.test']);
  const dir = carpetaContenido(s.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), 'x');
  expect((await pide('POST', `/api/services/${s.id}/site/delete`, token, { paths: ['index.html'] })).json.accion).toBe('borrar_archivos');
  expect(fs.existsSync(path.join(dir, 'index.html'))).toBe(true);
  await aprobada('borrar_archivos', { serviceId: s.id, rutas: ['index.html'] });
  expect(fs.existsSync(path.join(dir, 'index.html'))).toBe(false);

  fs.mkdirSync(systemBackupDir(), { recursive: true });
  const copia = path.join(systemBackupDir(), 'skyway-prueba.db');
  fs.writeFileSync(copia, 'x');
  expect((await pide('DELETE', '/api/system/backups/skyway-prueba.db', token)).json.accion).toBe('borrar_copia_panel');
  await aprobada('borrar_copia_panel', { fichero: 'skyway-prueba.db' });
  expect(fs.existsSync(copia)).toBe(false);

  const r = createRequest({ kind: 'other', source: 'admin', name: 'Eva', email: 'eva@fuera.test', message: 'Hola' } as never) as Json;
  const idSolicitud = (r.request ?? r).id as string;
  expect((await pide('DELETE', `/api/requests/${idSolicitud}`, token)).json.accion).toBe('borrar_solicitud');
  await aprobada('borrar_solicitud', { requestId: idSolicitud });
  expect(negocioGet('SELECT id FROM requests WHERE id = ?', idSolicitud)).toBeUndefined();

  expect((await pide('POST', `/api/projects/${p.id}/domain-migrations/mig_x/retire`, token, { confirm: 'x.test' })).json.accion).toBe('baja_dominio');
  const base = createService(p.id, 'base', 'base', 'database', { template: 'postgres' } as never);
  expect((await pide('POST', `/api/services/${base.id}/data-migration`, token, { sourceUrl: 'postgres://u:p@example.org:5432/x' })).json.code).toBe('session_required');
});

it('quitar al propietario y presupuestar después no da acceso, tampoco por el enlace público', async () => {
  configurarLegal();
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  const clave = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  const portal = { authorization: `Bearer ${clave}`, 'x-portal-client-ip': '203.0.113.7' };
  const ws = createWorkspaceRow('Con dueño', {});
  const dueno = createUser('dueno3@cliente.test', hashPassword('contraseña-de-prueba-1'), 'owner', ws.id);
  const cuerpo = (email: string) => ({ workspaceId: ws.id, customerName: 'X', email, title: 'Web', lines: [{ label: 'Web', qty: 1, unitCents: 100, taxRate: 21 }] });
  const crea = async (h: Record<string, string>, email: string) => (await pide('POST', '/api/quotes', h, cuerpo(email))).json.quote.id as string;
  const envia = (id: string, h: Record<string, string>) => pide('POST', `/api/quotes/${id}/send`, h, { sendEmail: false });
  const acepta = (id: string) =>
    pide('POST', `/api/portal/quotes/by-token/${quotePublicUrl(getQuote(id)!)!.split('/presupuesto/')[1]}/accept`, portal, {
      version: 1, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL,
    });

  expect((await pide('DELETE', `/api/workspaces/${ws.id}/members/${dueno.id}`, token)).json.code).toBe('session_required');
  // Enviado con el token mientras la cuenta tenía propietario; una persona lo quita después.
  const enviado = await crea(token, 'ajeno@fuera.test');
  const borrador = await crea(token, 'ajeno@fuera.test');
  expect((await envia(enviado, token)).status).toBe(200);
  expect((await pide('DELETE', `/api/workspaces/${ws.id}/members/${dueno.id}`, sesion)).status).toBe(200);

  expect((await envia(borrador, token)).json.code).toBe('session_required');
  expect((await pide('POST', `/api/quotes/${enviado}/accept`, token, {})).json.code).toBe('session_required');
  const r = await acepta(enviado);
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  expect(getUserByEmail('ajeno@fuera.test')).toBeUndefined();

  // Si una persona lo envía a ese correo y para esa cuenta, sí.
  const bueno = await crea(sesion, 'nueva@cliente.test');
  expect((await envia(bueno, sesion)).status).toBe(200);
  expect((await acepta(bueno)).status).toBe(200);
  expect(getUserByEmail('nueva@cliente.test')?.workspace_id).toBe(ws.id);
});
