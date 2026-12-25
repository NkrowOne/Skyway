import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { signToken } from '../src/auth';
import { closeDb, createProject, createUser, createWorkspaceRow, getSetting, initDb, setSetting, setUserProjects } from '../src/db';
import { guardarInformeImportacion, migrarInformesImportacion } from '../src/railway/report';
import { hashPassword } from '../src/util';

let app: FastifyInstance;
let projectId: string;
let admin: Record<string, string>;
let owner: Record<string, string>;
let member: Record<string, string>;
const informe = { projectName: 'Prueba', dataCopy: [{ note: 'Prueba', sourceUrl: 'fixture-solo-pruebas', command: 'fixture-comando' }] };
const origen = { 'sec-fetch-site': 'same-origin' };
const cookieDe = (id: string) => ({ ...origen, cookie: `skyway_token=${signToken(id)}` });

beforeAll(async () => {
  initDb();
  const ws = createWorkspaceRow('Prueba');
  const project = createProject('Prueba', 'prueba', null, ws.id);
  projectId = project.id;
  const a = createUser('admin@example.test', hashPassword('prueba-larga-1'), 'admin');
  const o = createUser('owner@example.test', hashPassword('prueba-larga-1'), 'owner', ws.id);
  const m = createUser('member@example.test', hashPassword('prueba-larga-1'), 'member', ws.id);
  setUserProjects(m.id, [projectId]);
  admin = cookieDe(a.id); owner = cookieDe(o.id); member = cookieDe(m.id);
  app = buildApp();
  await app.ready();
});
afterAll(async () => { await app.close(); closeDb(); });
const url = () => `/api/projects/${projectId}/import-report`;

describe('informe de importación', () => {
  it('conserva los datos para administración, sin guardarlos en texto claro', async () => {
    expect(guardarInformeImportacion(projectId, informe)).toBe(true);
    expect(getSetting(`importReport:${projectId}`)).toMatch(/^v1\./);
    expect(getSetting(`importReport:${projectId}`)).not.toContain('fixture-');
    const r = await app.inject({ method: 'GET', url: url(), headers: admin });
    expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.json().report).toEqual(informe);
    for (const headers of [member, owner]) {
      const denied = await app.inject({ method: 'GET', url: url(), headers });
      expect(denied.statusCode).toBe(403);
      expect(denied.body).not.toContain('fixture-');
      expect((await app.inject({ method: 'DELETE', url: url(), headers })).statusCode).toBe(403);
    }
    expect(getSetting(`importReport:${projectId}`)).not.toBeNull();
  });
  it('migra informes anteriores al leerlos o al arrancar y sigue permitiendo descartarlos', async () => {
    const key = `importReport:${projectId}`;
    setSetting(key, JSON.stringify(informe));
    expect(migrarInformesImportacion()).toBe(0);
    expect(getSetting(key)).toMatch(/^v1\./);
    setSetting(key, JSON.stringify(informe));
    const r = await app.inject({ method: 'GET', url: url(), headers: admin });
    expect(r.json().report).toEqual(informe);
    expect(getSetting(key)).toMatch(/^v1\./);
    expect((await app.inject({ method: 'DELETE', url: url(), headers: admin })).statusCode).toBe(200);
    expect(getSetting(key)).toBeNull();
  });
});
