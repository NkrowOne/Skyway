import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const correo = vi.hoisted(() => ({ enviados: [] as { buzon: string; to: string; includePassword: boolean }[] }));
vi.mock('../src/cuentacorreo', async (original) => ({
  ...(await original<typeof import('../src/cuentacorreo')>()),
  crearBuzon: async () => ({ mailbox: { id: 'mbx_1', email: 'nuevo@nubimio.test' }, password: 'contraseña-del-buzon' }),
  enviarConfiguracionBuzon: async (_ws: unknown, buzon: string, opts: { to: string; includePassword: boolean }) => {
    correo.enviados.push({ buzon, ...opts });
    return { email: 'nuevo@nubimio.test' };
  },
}));

import { setAnthropicApiKey, setAllowedModels } from '../src/aigateway';
import { buildApp } from '../src/app';
import { encenderAsistente } from '../src/asistente';
import { hashApiToken, signToken } from '../src/auth';
import { esAvisoInterno } from '../src/brandmail';
import { closeDb, createProject, createUser, createWorkspaceRow, getProjectAiKey, initDb, insertApiToken, listAlerts, negocioRun, setModelPrice, setSetting, updateWorkspaceApiKey } from '../src/db';
import { topeDominioCents } from '../src/registrador';
import { createServer } from '../src/servers';
import { saveSkywayUrlSetting } from '../src/sso';
import { hashPassword, randomToken } from '../src/util';

/** Lo que un token puede cambiar sin la sesión de una persona: hasta dónde, con qué aviso y qué sigue cerrado. */

let app: FastifyInstance;
let cookie = '';
let token = '';
let empresa = '';
let cliente = '';

type Metodo = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
async function pedir(method: Metodo, url: string, payload?: object, sesion = false) {
  const headers: Record<string, string> = sesion ? { cookie, 'sec-fetch-site': 'same-origin' } : { authorization: `Bearer ${token}` };
  const r = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  return { status: r.statusCode, json: r.json(), raw: r.body };
}
const avisos = () => listAlerts({ limit: 50 }).filter((a) => a.type === 'cambio_sin_sesion').map((a) => a.message);
async function cerrado(method: Metodo, url: string, cuerpo: object) {
  const r = await pedir(method, url, cuerpo);
  expect(r, `${method} ${url} ${JSON.stringify(cuerpo)}: ${r.raw}`).toMatchObject({ status: 403 });
  expect(avisos()).toEqual([]);
}
async function abierto(method: Metodo, url: string, cuerpo: object, aviso: string) {
  const r = await pedir(method, url, cuerpo);
  expect(r.status, `${method} ${url}: ${r.raw}`).toBeLessThan(300);
  expect(avisos()).toHaveLength(1);
  expect(avisos()[0]).toContain(aviso);
  expect(avisos()[0]).toContain('token:agentes');
  negocioRun('DELETE FROM alerts');
  return r;
}

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  cookie = `skyway_token=${signToken(admin.id)}`;
  token = `sky_${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'agentes', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  empresa = createWorkspaceRow('Empresa', { max_projects: 100, max_services: 100 }).id;
  cliente = createWorkspaceRow('Cliente SL', { max_projects: 100, max_services: 100 }).id;
  setSetting('cuentaPropia', empresa);
  app = buildApp();
  await app.ready();
});
beforeEach(() => {
  negocioRun('DELETE FROM alerts');
  correo.enviados.length = 0;
});
afterAll(async () => {
  await app.close();
  closeDb();
});

it('contabilidad: actividad, plazos y régimen de IVA, con el valor anterior', async () => {
  await abierto('PUT', '/api/accounting/regimen-iva', { regimen: 'anual' }, 'regimen: trimestral → anual');
  await pedir('PUT', '/api/accounting/regimen-iva', { regimen: 'anual' });
  await pedir('PUT', '/api/accounting/regimen-iva', { regimen: 'trimestral' }, true);
  expect(avisos()).toEqual([]);
  await abierto('PUT', '/api/accounting/actividad', { codigo: 'A', tipo: '05', epigrafe: '763' }, 'epigrafe: sin valor → 763');
  const plazo = (await pedir('GET', '/api/accounting/plazos?year=2027')).json.plazos[0];
  const hasta = `${plazo.hasta.slice(0, 8)}${plazo.hasta.endsWith('15') ? '16' : '15'}`;
  await abierto('PUT', `/api/accounting/plazos/${plazo.id}`, { desde: plazo.desde, hasta }, `hasta: ${plazo.hasta} → ${hasta}`);
});

it('legal: leer la versión de la web sí; escribir un documento, no', async () => {
  await cerrado('PUT', '/api/legal/web', { activo: false });
  expect((await pedir('PUT', '/api/legal/web', { activo: false }, true)).status).toBe(200);
  await abierto('PUT', '/api/legal/web', { activo: true }, 'leer de la web: false → true');
  await cerrado('PUT', '/api/legal/documentos/encargo', { version: '9', url: 'https://nubimio.test/x' });
});

it('WhatsApp: silencio y topes a la baja; ni subirlos ni nada más', async () => {
  const url = '/api/whatsapp/ajustes';
  const antes = (await pedir('GET', url)).json;
  const tope = antes.topeIaDiario ?? antes.ajustes?.topeIaDiario;
  await abierto('PUT', url, { topeIaDiario: tope - 1 }, `respuestas con IA al día: ${tope} → ${tope - 1}`);
  for (const cuerpo of [{ topeIaDiario: tope }, { token: 'x' }, { appSecret: 'x' }, { activo: true }, { adminNumber: '' }, { correoCambios: '' }, { dondominioUmbralCents: 0 }, { serviceId: '' }]) await cerrado('PUT', url, cuerpo);
});

it('dominios: el tope de compra solo baja, por las dos rutas, y el cambio del dólar no se toca', async () => {
  const tope = topeDominioCents();
  await abierto('PATCH', '/api/registrador/ajustes', { topeCents: tope - 100 }, `céntimos: ${tope} → ${tope - 100}`);
  await abierto('PUT', '/api/registrador/limites', { topeCents: tope - 200 }, `céntimos: ${tope - 100} → ${tope - 200}`);
  for (const [metodo, url] of [['PATCH', '/api/registrador/ajustes'], ['PUT', '/api/registrador/limites']] as const) {
    for (const cuerpo of [{ topeCents: tope }, { usdEurCents: 100 }]) await cerrado(metodo, url, cuerpo);
  }
  await cerrado('PATCH', '/api/registrador/ajustes', { cloudflare: null });
  expect(topeDominioCents()).toBe(tope - 200);
  expect((await pedir('PUT', '/api/registrador/limites', { topeCents: tope, usdEurCents: 100 }, true)).status).toBe(200);
});

it('ofertas: anotar un rechazo sí, retirarlo no', async () => {
  const url = `/api/workspaces/${cliente}/offers`;
  const request = 'Lo pide por correo el 25-12-2026';
  await abierto('PUT', url, { rejected: true, request }, 'ofertas: permitidas → rechazadas');
  await cerrado('PUT', url, { rejected: false, request });
});

it('servidores: solo el nombre', async () => {
  const s = createServer({ name: 'Uno', kind: 'skyway', baseUrl: 'https://otro.test', token: `sky_${randomToken(24)}` } as never);
  await abierto('PATCH', `/api/servers/${s.id}`, { name: 'Dos' }, 'nombre: Uno → Dos');
  for (const cuerpo of [{ baseUrl: 'https://malo.test' }, { token: 'x' }, { name: 'Tres', notes: 'x' }]) await cerrado('PATCH', `/api/servers/${s.id}`, cuerpo);
});

it('registros y datos sin proyecto: se consultan, no se activa el recorte ni se borra', async () => {
  expect((await pedir('GET', '/api/system/registros')).status).toBe(200);
  expect((await pedir('GET', '/api/system/orphans')).status).toBe(200);
  await cerrado('PUT', '/api/system/registros', { activo: true });
  await cerrado('POST', '/api/system/orphans/purge', { confirm: 'x' });
});

it('buzones: solo en la cuenta de la empresa, y ni la contraseña ni el enlace en la respuesta', async () => {
  const cuerpo = { domainId: 'dom_1', localPart: 'nuevo' };
  const r = await abierto('POST', `/api/workspaces/${empresa}/mail/mailboxes`, cuerpo, 'nuevo@nubimio.test');
  expect(r.json).toEqual({ mailbox: { id: 'mbx_1', email: 'nuevo@nubimio.test' }, password: null, configuracionEnviada: true });
  expect(correo.enviados).toEqual([{ buzon: 'mbx_1', to: 'admin@test.local', includePassword: true }]);
  await cerrado('POST', `/api/workspaces/${cliente}/mail/mailboxes`, cuerpo);
  await cerrado('POST', `/api/workspaces/${empresa}/mail/mailboxes/mbx_1/password`, {});
  expect((await pedir('POST', `/api/workspaces/${cliente}/mail/mailboxes`, cuerpo, true)).json.password).toBe('contraseña-del-buzon');
});

it('asistente: solo en un proyecto de la empresa y si su IA cabe en el tope', async () => {
  encenderAsistente(true);
  setAnthropicApiKey('sk-ant-operador');
  saveSkywayUrlSetting('https://panel.test');
  setAllowedModels(['claude-haiku-5-5']);
  setModelPrice({ model: 'claude-haiku-5-5', cost_micros_in: 200e6, cost_micros_cache: 10e6, cost_micros_out: 1000e6, margin_pct: 20, currency: 'EUR', source: 'auto' });
  const propio = createProject('Web', 'web', null, empresa);
  const url = `/api/projects/${propio.id}/asistente`;
  expect((await pedir('POST', `/api/projects/${propio.id}/ai`, { budgetCentsMonth: 3000 })).status).toBe(201);
  updateWorkspaceApiKey(getProjectAiKey(propio.id)!.id, { budget_cents_month: 9000 });
  expect((await pedir('POST', url, {})).json.code).toBe('budget_over_cap');
  updateWorkspaceApiKey(getProjectAiKey(propio.id)!.id, { budget_cents_month: 3000 });
  negocioRun('DELETE FROM alerts');
  const r = await abierto('POST', url, {}, 'desactivado → activado');
  const topes = r.json.asistente.topes.map((t: { conversaciones: number }) => t.conversaciones);
  await abierto('PUT', `${url}/tope`, { conversaciones: topes[1] }, `${topes[0]} → ${topes[1]}`);
  await abierto('DELETE', url, {}, 'activado → desactivado');

  const suyo = createProject('Suya', 'suya', null, cliente);
  await cerrado('POST', `/api/projects/${suyo.id}/asistente`, {});
  await cerrado('PUT', `/api/projects/${suyo.id}/asistente/tope`, { conversaciones: topes[0] });
  await cerrado('DELETE', `/api/projects/${suyo.id}/asistente`, {});
});

it('la misma acción repetida no llena la campana, y un cambio distinto entre medias sí se anota', async () => {
  const { topeCents } = { topeCents: topeDominioCents() };
  const bajar = (n: number) => pedir('PUT', '/api/registrador/limites', { topeCents: n });
  const subirATope = () => pedir('PUT', '/api/registrador/limites', { topeCents }, true);
  await bajar(topeCents - 100);
  await subirATope();
  await bajar(topeCents - 100);
  expect(avisos()).toHaveLength(1);
  expect(listAlerts({ limit: 5 })[0].read_at).toBeNull();
  await subirATope();
  await bajar(topeCents - 200);
  await subirATope();
  await bajar(topeCents - 100);
  expect(avisos()).toHaveLength(3);
  await subirATope();
});

it('la campana no cuenta lo ya cerrado, y un token no da por leídos sus avisos', async () => {
  await pedir('PUT', '/api/registrador/limites', { topeCents: Math.max(100, topeDominioCents() - 1) });
  const [aviso] = listAlerts({ limit: 5 }).filter((a) => a.type === 'cambio_sin_sesion');
  const sinLeer = async () => (await pedir('GET', '/api/alerts', undefined, true)).json.unread as number;
  expect(await sinLeer()).toBe(1);
  expect((await pedir('POST', '/api/alerts/read-all', {})).status).toBe(200);
  expect(await sinLeer()).toBe(1);
  expect((await pedir('POST', '/api/alerts/read-all', {}, true)).status).toBe(200);
  expect(await sinLeer()).toBe(0);
  negocioRun('UPDATE alerts SET read_at = NULL');
  expect((await pedir('POST', `/api/alerts/${aviso.id}/resolve`, {}, true)).status).toBe(200);
  expect(await sinLeer()).toBe(0);
});

it('el aviso es interno: el cliente no lo ve', () => expect(esAvisoInterno('cambio_sin_sesion')).toBe(true));

it('un token no crea, cambia ni elimina a quien puede acceder', async () => {
  const otro = createUser('persona@test.local', hashPassword('secreto123'), 'member', cliente);
  await cerrado('POST', '/api/users', { email: 'intruso@test.local', password: 'secreto12345', role: 'admin' });
  for (const cuerpo of [{ role: 'admin' }, { password: 'secreto12345' }, { workspaceId: empresa }]) await cerrado('PATCH', `/api/users/${otro.id}`, cuerpo);
  await cerrado('DELETE', `/api/users/${otro.id}`, {});
  await cerrado('PATCH', `/api/workspaces/${cliente}/members/${otro.id}`, { role: 'owner' });
  expect((await pedir('POST', '/api/users', { email: 'alta@test.local', password: 'secreto12345', role: 'member' }, true)).status).toBe(201);
});

it('un token no apaga ni cierra los avisos de lo que hace', async () => {
  setSetting('alertWebhookUrl', 'https://hooks.test/T0/abretesesamo');
  for (const cuerpo of [{ alertWebhookUrl: '' }, { alertTelegramChat: '1' }, { alertCpuPercent: 100 }]) await cerrado('PUT', '/api/settings', cuerpo);
  expect((await pedir('GET', '/api/settings')).raw).not.toContain('abretesesamo');
  expect((await pedir('GET', '/api/settings', undefined, true)).raw).toContain('abretesesamo');
  setSetting('alertWebhookUrl', null);
  await pedir('PUT', '/api/registrador/limites', { topeCents: Math.max(100, topeDominioCents() - 1) });
  const [aviso] = listAlerts({ limit: 5 }).filter((a) => a.type === 'cambio_sin_sesion');
  expect((await pedir('POST', `/api/alerts/${aviso.id}/resolve`, {})).status).toBe(403);
  expect((await pedir('POST', `/api/alerts/${aviso.id}/resolve`, {}, true)).status).toBe(200);
});

it('el enlace de configuración y la contraseña de un buzón no salen por un token', async () => {
  const proyecto = createProject('Correo', 'correo', null, empresa).id;
  await cerrado('POST', `/api/workspaces/${empresa}/mail/mailboxes/mbx_1/setup-link`, {});
  await cerrado('POST', `/api/projects/${proyecto}/mail/mailboxes`, { domainId: 'dom_1', localPart: 'nuevo' });
  await cerrado('POST', `/api/projects/${proyecto}/mail/mailboxes/mbx_1/password`, {});
  await cerrado('POST', `/api/projects/${proyecto}/mail/mailboxes/mbx_1/setup-link`, {});
});

it('un token no devuelve a uso un modelo de IA que se ha sustituido', async () => {
  await cerrado('POST', '/api/ai/gateway/sustituciones/deshacer', { model: 'gpt-4.1' });
});
