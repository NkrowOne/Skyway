/**
 * El trabajo diario de los agentes (`agentesoperacion.ts`): qué pueden pedir y qué
 * se queda en el panel. Lo que se ve de un cliente se prueba también con datos
 * marcados en `aislamiento-rutas.test.ts`.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const docker = vi.hoisted(() => ({ disponible: true, lineas: [] as { cursor: string | null; line: string }[], leidos: [] as string[] }));
vi.mock('../src/docker/client', async (o) => ({ ...(await o<object>()), dockerAvailable: async () => docker.disponible }));
vi.mock('../src/docker/containers', async (o) => ({
  ...(await o<object>()),
  getRuntime: async () => ({ state: 'running' }),
  fetchLogsBefore: async (nombre: string) => (docker.leidos.push(nombre), { lines: docker.lineas, hasMore: false }),
}));

import { crearClaveAgentes } from '../src/agentesauth';
import { buildApp } from '../src/app';
import { savePortalSettings } from '../src/brandmail';
import { fijarCuentaPropia } from '../src/cuentapropia';
import { registrarBaja } from '../src/captacionbajas';
import { config } from '../src/config';
import { MAIL_SETTING } from '../src/correo';
import { closeDb, createProject, createService, createWorkspaceRow, initDb, negocioAll, negocioRun, setSetting } from '../src/db';

type Json = any;
let app: FastifyInstance;
let clave = '';
let interna = '';
let cliente = '';
const servicios: Record<string, string> = {};
const peticiones = path.join(config.dataDir, 'copias', 'peticiones');

const web = (nombre: string, cuenta: string | null, tipo: 'git' | 'image' = 'git') =>
  createService(createProject(nombre, nombre, null, cuenta).id, nombre, nombre, tipo, { repoUrl: 'https://github.com/x/y', branch: 'main', port: 3000, domains: [`${nombre}.test`] } as never).id;

async function pedir(method: 'GET' | 'POST', url: string, body?: unknown): Promise<{ status: number; json: Json; texto: string }> {
  const r = await app.inject({ method, url, headers: { authorization: `Bearer ${clave}` }, payload: body as object });
  return { status: r.statusCode, json: r.json(), texto: r.body };
}
const pendientesDelHost = (): Json[] => fs.readdirSync(peticiones).map((f) => JSON.parse(fs.readFileSync(path.join(peticiones, f), 'utf8')));

beforeAll(async () => {
  initDb();
  interna = createWorkspaceRow('Interna', {}).id;
  cliente = createWorkspaceRow('Ana García SL', {}).id;
  servicios.nubimio = web('nubimio', interna);
  servicios.otra = web('otra', null);
  // Sin contrato todavía: sigue siendo la web de un cliente.
  servicios.cliente = web('cliente', cliente);
  servicios.base = web('base', null, 'image');
  clave = crearClaveAgentes({ name: 'PRUEBA', projectId: null, dominio: null, createdBy: null }).secret;
  app = buildApp();
  await app.ready();
});
beforeEach(() => {
  Object.assign(docker, { disponible: true, lineas: [], leidos: [] });
  savePortalSettings({ publicUrl: 'https://nubimio.test' });
  fijarCuentaPropia();
  fs.rmSync(path.join(config.dataDir, 'copias'), { recursive: true, force: true });
  fs.mkdirSync(peticiones, { recursive: true });
  fs.writeFileSync(path.join(config.dataDir, 'copias', 'estado.json'), JSON.stringify({ formato: 1, configuradas: true, programacion: { activa: true, hora: '03:30' } }));
});
afterAll(async () => {
  await app.close();
  closeDb();
});

it('lo pendiente dice qué es y de qué cuenta, no de quién ni qué ha pedido', async () => {
  negocioRun("INSERT INTO requests (id, kind, source, status, workspace_id, name, email, message, created_at, updated_at) VALUES ('req_1', 'change', 'portal', 'new', ?, 'Ana García', 'ana@cliente.test', 'Cambia mi teléfono', 1, 1)", cliente);
  const r = await pedir('GET', '/api/agentes/pendientes');
  expect(r.status, r.texto).toBe(200);
  const suyo = r.json.pendientes.find((p: Json) => p.cuenta === cliente);
  expect(suyo).toMatchObject({ grupo: 'ventas', gravedad: 'urgente', desde: 1, omitido: false });
  expect(Object.keys(suyo).sort()).toEqual(['cuenta', 'desde', 'gravedad', 'grupo', 'omitido', 'tipo']);
  expect(r.json.totales.total).toBeGreaterThan(0);
  expect(r.texto).not.toMatch(/Ana|teléfono/);
});

it('de los correos enviados, si han salido; ni a quién ni el asunto', async () => {
  const fila = 'INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status, error, devuelto_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
  const ahora = Date.now();
  negocioRun(fila, 'm1', ahora - 1000, cliente, 'welcome', 'ana@cliente.test', 'Hola, Ana', 'mailway', 'sent', null, null);
  negocioRun(fila, 'm2', ahora - 2000, cliente, 'quote', 'ana@cliente.test', 'Hola, Ana', 'mailway', 'failed', 'ana@cliente.test no existe', ahora);
  negocioRun(fila, 'm3', ahora - 9 * 86_400_000, null, 'quote', 'ana@cliente.test', 'Hola, Ana', 'mailway', 'failed', null, null);
  const r = await pedir('GET', '/api/agentes/envios');
  expect(r.json).toEqual({
    envios: [
      { fecha: ahora - 1000, tipo: 'welcome', estado: 'sent', via: 'mailway', cuenta: cliente, devuelto: null },
      { fecha: ahora - 2000, tipo: 'quote', estado: 'failed', via: 'mailway', cuenta: cliente, devuelto: ahora },
    ],
    hayMas: false,
  });
  expect((await pedir('GET', '/api/agentes/envios?estado=failed&dias=30')).json.envios).toHaveLength(2);
  expect((await pedir('GET', '/api/agentes/envios?dias=31')).status).toBe(400);
});

it('pide una copia, una comprobación o el ensayo de la web propia, y nada más', async () => {
  expect(await pedir('POST', '/api/agentes/copias', { accion: 'copia' })).toMatchObject({ status: 202 });
  expect(pendientesDelHost()).toEqual([expect.objectContaining({ accion: 'copia', solicitadoPor: 'agentes:PRUEBA' })]);
  // Una a la vez.
  expect((await pedir('POST', '/api/agentes/copias', { accion: 'comprobar' })).json.code).toBe('copias_ocupadas');

  fs.rmSync(peticiones, { recursive: true });
  fs.mkdirSync(peticiones);
  expect((await pedir('POST', '/api/agentes/copias', { accion: 'ensayo' })).status).toBe(202);
  const [ensayo] = pendientesDelHost();
  expect(ensayo).toMatchObject({ accion: 'ensayo', web: servicios.nubimio });
  expect(ensayo.buzon).toBeUndefined();

  for (const cuerpo of [{ accion: 'kit', alcance: 'todo' }, { accion: 'configurar' }, { accion: 'ajustes', borradoCorreo: false }, { accion: 'segunda-contrasena' }, { accion: 'ensayo', proyecto: 'prj_1' }, {}]) {
    expect((await pedir('POST', '/api/agentes/copias', cuerpo)).status, JSON.stringify(cuerpo)).toBe(400);
  }
  expect(pendientesDelHost()).toHaveLength(1);
});

it('sin web propia no hay ensayo', async () => {
  savePortalSettings({ publicUrl: 'https://nadie.test' });
  expect(await pedir('POST', '/api/agentes/copias', { accion: 'ensayo' })).toMatchObject({ status: 404, json: { code: 'web_no_encontrada' } });
  expect(pendientesDelHost()).toEqual([]);
});

it('anota los minutos de un cambio una sola vez, sin texto y como agente', async () => {
  const ruta = `/api/agentes/cuentas/${cliente}/minutos`;
  const apunte = { concepto: 'cambio', minutos: 20, referencia: 'req_0011aabb' };
  const r = await pedir('POST', ruta, apunte);
  expect(r).toMatchObject({ status: 201, json: { anotado: true, cuenta: cliente } });
  expect(r.json.meses[0]).toMatchObject({ gastados: 20, sinCobro: 0, incluidos: 0, deMas: 20 });
  expect(await pedir('POST', ruta, apunte)).toMatchObject({ status: 200, json: { anotado: false } });
  expect((await pedir('POST', ruta, { ...apunte, referencia: 'req_fallo001', motivo: 'fallo' })).json.meses[0]).toMatchObject({ gastados: 20, sinCobro: 20 });
  expect((await pedir('GET', ruta)).json.meses).toHaveLength(3);
  expect(negocioAll('SELECT quien, actor, detalle FROM minutos_trabajo')).toEqual(Array(2).fill({ quien: 'agente', actor: 'agentes:PRUEBA', detalle: '' }));

  for (const mal of [{ detalle: 'Ana García' }, { quien: 'persona' }, { minutos: 481 }, { minutos: 0 }, { referencia: 'cambio de Ana' }, { dia: '2099-01-01' }, { concepto: 'construccion' }]) {
    expect((await pedir('POST', ruta, { ...apunte, referencia: 'req_otro0001', ...mal })).status, JSON.stringify(mal)).toBe(400);
  }
  expect((await pedir('GET', '/api/agentes/cuentas/wsp_nadie/minutos')).json.code).toBe('cuenta_no_encontrada');
  expect(negocioAll('SELECT 1 FROM minutos_trabajo')).toHaveLength(2);
});

it('ve qué falla en una aplicación propia, sin una línea de su registro, y nada de la de un cliente', async () => {
  docker.lineas = [
    { cursor: '2026-12-23T10:00:00Z', line: 'TypeError: el cliente Ana García no tiene correo' },
    { cursor: '2026-12-23T10:00:00Z', line: '    at leer (/app/dist/server/entry.mjs:4:7)' },
  ];
  const r = await pedir('GET', `/api/agentes/servicios/${servicios.nubimio}/errores`);
  expect(r.json).toEqual({
    errores: [{ modulo: null, clase: 'TypeError', codigo: null, lugares: ['dist/server/entry.mjs:4'], veces: 1, primera: '2026-12-23T10:00:00Z', ultima: '2026-12-23T10:00:00Z' }],
    lineas: 2,
    desde: '2026-12-23T10:00:00Z',
  });
  expect((await pedir('GET', `/api/agentes/servicios/${servicios.otra}/errores`)).status).toBe(200);
  docker.leidos.length = 0;
  for (const s of ['cliente', 'base']) expect((await pedir('GET', `/api/agentes/servicios/${servicios[s]}/errores`)).status, s).toBe(404);
  // Sin saber cuál es la cuenta de la empresa, una cuenta interna tampoco se da por propia.
  setSetting('cuentaPropia', null);
  expect((await pedir('GET', `/api/agentes/servicios/${servicios.nubimio}/errores`)).status).toBe(404);
  expect(docker.leidos).toEqual([]);
  docker.disponible = false;
  expect((await pedir('GET', `/api/agentes/servicios/${servicios.otra}/errores`)).status).toBe(503);
});

it('prepara un correo para que una persona lo revise: ni lo envía ni lo vuelve a leer', async () => {
  const correo = { para: 'ana@despacho.test', asunto: 'Tu web', titulo: 'Tu web', parrafos: ['Hola, Ana:'] };
  // Sin un buzón conectado no se prepara nada.
  expect((await pedir('POST', '/api/agentes/correos', correo)).json.code).toBe('mailway_not_connected');
  for (const [ajuste, valor] of [['transport', 'mailway'], ['keyEnc', 'x'], ['senderEmail', 'hola@nubimio.test']] as const) setSetting(MAIL_SETTING[ajuste], valor);
  const r = await pedir('POST', '/api/agentes/correos', correo);
  expect(r.status, r.texto).toBe(201);
  expect(r.json.correo).toMatchObject({ estado: 'borrador', enviado: null, enlace: expect.stringContaining(`/settings?correo=${r.json.correo.id}#correo`) });
  const uno = await pedir('GET', `/api/agentes/correos/${r.json.correo.id}`);
  expect(uno.json).toEqual(r.json);
  expect(uno.texto + r.texto).not.toMatch(/ana@|Hola|Tu web/);
  expect((await pedir('POST', `/api/mail/preparados/${r.json.correo.id}/enviar`, { huella: 'a'.repeat(64) })).json.code).toBe('agentes_route_forbidden');

  registrarBaja({ correos: ['no@quiere.test'], dominios: ['bajaweb.test'] });
  for (const para of ['no@quiere.test', 'info@bajaweb.test']) {
    expect((await pedir('POST', '/api/agentes/correos', { ...correo, para })).json.code, para).toBe('baja');
  }
  expect(negocioAll('SELECT 1 FROM correos_preparados')).toHaveLength(1);
  expect((await pedir('GET', '/api/agentes/correos/cp_nada')).status).toBe(404);
});

it('con doce peticiones en un día, la siguiente espera', async () => {
  const codigos = new Set<string>();
  for (let i = 0; i < 12; i++) codigos.add((await pedir('POST', '/api/agentes/copias', { accion: 'copia' })).json.code);
  expect(codigos).toContain('rate_limited');
});
