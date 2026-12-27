import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountSpendCentsCycle, setAllowedModels, setAnthropicApiKey, setGeminiApiKey, setOpenAIApiKey } from '../src/aigateway';
import { aiCostPlusLines } from '../src/aiusage';
import { buildApp } from '../src/app';
import { hashApiToken, signToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import {
  closeDb, createProject, createService, createUser, createWorkspaceRow, getProjectAiKey, getService, getWorkspace, getWorkspaceApiKey, initDb,
  insertApiToken, setModelPrice, setSetting, updateWorkspace, updateWorkspaceAi, updateWorkspaceApiKey, aiUsageAggregate, workspaceMeterUsage,
} from '../src/db';
import { portalAiSummary } from '../src/portalai';
import { applyProjectAiEnv } from '../src/projectai';
import { saveSkywayUrlSetting } from '../src/sso';
import type { ProjectRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { guardarTopeTotal } from '../src/topeia';

/**
 * «IA del proyecto»: la opción que emite la clave del gateway al crear un
 * proyecto, la entrega a sus servicios al desplegar y mide su consumo. El
 * proveedor se simula con `fetch`; no hay Docker.
 */

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SO = { 'sec-fetch-site': 'same-origin' };
const PANEL = 'https://panel.test';
let app: FastifyInstance;
let adminCookie = '';
let adminToken = '';
let ownerCookie = '';
let ws: WorkspaceRow;

const admin = () => ({ cookie: adminCookie, ...SO });
const owner = () => ({ cookie: ownerCookie, ...SO });

async function call(method: 'GET' | 'POST' | 'DELETE' | 'PATCH', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin cuerpo JSON */
  }
  return { status: r.statusCode, json, raw: r.body };
}

let n = 0;
/** Proyecto nuevo en la cuenta de pruebas, sin IA. */
function proyecto(workspace: WorkspaceRow | null = ws): ProjectRow {
  n += 1;
  return createProject(`Proyecto ${n}`, `proyecto-${n}`, workspace?.name ?? null, workspace?.id ?? null);
}

/** Respuesta de Anthropic sin streaming con un uso conocido. */
function respuestaAnthropic(id: string): Response {
  return new Response(
    JSON.stringify({
      id, type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'hola' }], stop_reason: 'end_turn',
      usage: { input_tokens: 1_000_000, output_tokens: 500_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

async function pedir(secret: string, id: string) {
  vi.stubGlobal('fetch', vi.fn(async () => respuestaAnthropic(id)));
  return app.inject({
    method: 'POST',
    url: '/gw/anthropic/v1/messages',
    payload: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 64, messages: [{ role: 'user', content: 'hola' }] }),
    headers: { 'content-type': 'application/json', 'x-api-key': secret },
  });
}

beforeAll(async () => {
  initDb();
  const adminUser = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  adminCookie = `skyway_token=${signToken(adminUser.id)}`;
  const secret = `sky_${randomToken(24)}`;
  insertApiToken({ user_id: adminUser.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  adminToken = secret;
  ws = createWorkspaceRow('Cliente con IA');
  // El plan por defecto solo admite 2 proyectos y aquí se crean bastantes más.
  updateWorkspace(ws.id, { max_projects: 100, max_services: 200 });
  const ownerUser = createUser('duena@a.test', hashPassword('secreto123'), 'owner', ws.id);
  ownerCookie = `skyway_token=${signToken(ownerUser.id)}`;
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  setAnthropicApiKey('sk-ant-operador');
  setGeminiApiKey(null);
  // Las peticiones de estas pruebas son grandes y se acumulan: el tope total tiene las suyas (`topeia.test.ts`).
  guardarTopeTotal(1_000_000);
  setOpenAIApiKey(null);
  saveSkywayUrlSetting(PANEL);
  setAllowedModels(['claude-sonnet-5-5']);
  // 2 €/M de entrada y 10 €/M de salida, con un 20 % de margen sobre la venta.
  setModelPrice({ model: 'claude-sonnet-5-5', cost_micros_in: 200e6, cost_micros_cache: 10e6, cost_micros_out: 1000e6, margin_pct: 20, currency: 'EUR', source: 'auto' });
  savePortalSettings({ selfService: { ai: true } });
  updateWorkspace(ws.id, { ai_suspended: 0 });
  updateWorkspaceAi(ws.id, { ai_enabled: 1, ai_billing_mode: null });
  ws = getWorkspace(ws.id)!;
});
afterEach(() => vi.unstubAllGlobals());

describe('si se puede ofrecer la IA al crear un proyecto', () => {
  it('con el gateway y la dirección del panel listos, sí', async () => {
    const a = await call('GET', '/api/ai/availability', admin());
    expect(a.json).toEqual({ available: true, canActivate: true, reason: null, reasonText: null });
    const o = await call('GET', '/api/ai/availability', owner());
    expect(o.json).toMatchObject({ available: true, canActivate: true });
  });

  it('sin clave de ningún proveedor o sin dirección pública del panel, no', async () => {
    setAnthropicApiKey(null);
    expect((await call('GET', '/api/ai/availability', admin())).json).toMatchObject({ available: false, canActivate: false, reason: 'no_gateway' });
    setAnthropicApiKey('sk-ant-operador');
    setSetting('skyway.publicUrl', null);
    saveSkywayUrlSetting('');
    const r = (await call('GET', '/api/ai/availability', admin())).json;
    expect(r).toMatchObject({ available: false, reason: 'no_panel_url' });
    expect(r.reasonText).toContain('dirección pública del panel');
  });

  it('al propietario se le explica por qué no puede', async () => {
    updateWorkspaceAi(ws.id, { ai_enabled: 0 });
    expect((await call('GET', '/api/ai/availability', owner())).json).toMatchObject({ available: true, canActivate: false, reason: 'not_enabled' });
    updateWorkspaceAi(ws.id, { ai_enabled: 1 });
    savePortalSettings({ selfService: { ai: false } });
    expect((await call('GET', '/api/ai/availability', owner())).json).toMatchObject({ canActivate: false, reason: 'self_service_disabled' });
    savePortalSettings({ selfService: { ai: true } });
    updateWorkspace(ws.id, { ai_suspended: 1 });
    expect((await call('GET', '/api/ai/availability', owner())).json).toMatchObject({ canActivate: false, reason: 'suspended' });
  });
});

describe('crear un proyecto con la IA activada', () => {
  it('emite la clave, la devuelve una sola vez y la deja lista para los despliegues', async () => {
    const r = await call('POST', '/api/projects', owner(), { name: 'Bot de ventas', ai: true });
    expect(r.status, r.raw).toBe(201);
    expect(r.json.ai.ok).toBe(true);
    const secret: string = r.json.ai.key;
    expect(secret).toMatch(/^skai_[0-9a-f]{48}$/);
    const projectId: string = r.json.project.id;

    const key = getProjectAiKey(projectId)!;
    expect(key).toMatchObject({ workspace_id: ws.id, project_id: projectId, status: 'active', name: 'IA del proyecto Bot de ventas' });
    // En la base solo quedan el hash y el secreto cifrado: nunca en claro.
    expect(key.key_hash).toBe(hashApiToken(secret));
    expect(key.secret_enc).toMatch(/^v1\./);
    expect(JSON.stringify(key)).not.toContain(secret);

    // La clave funciona en el gateway y el consumo queda medido en el proyecto.
    const g = await pedir(secret, 'msg_bot_1');
    expect(g.statusCode, g.body).toBe(200);
    vi.unstubAllGlobals();
    const vista = await call('GET', `/api/projects/${projectId}/ai`, owner());
    expect(vista.status, vista.raw).toBe(200);
    expect(vista.json).toMatchObject({ enabled: true, canManage: true, isAdmin: false });
    // Coste: 1 M × 2 € + 0,5 M × 10 € = 7 €; venta con 20 % de margen: 8,75 €.
    expect(vista.json.usage).toMatchObject({ requests: 1, saleCents: 875, currency: 'EUR' });
    expect(vista.json.usage.byModel).toEqual([
      { provider: 'anthropic', model: 'claude-sonnet-5-5', requests: 1, tokensIn: 1_000_000, tokensCached: 0, tokensOut: 500_000, saleCents: 875 },
    ]);
    expect(vista.json.usage.byDay).toHaveLength(1);
    expect(vista.json.usage.byDay[0]).toMatchObject({ requests: 1, saleCents: 875 });
    expect(vista.json.key).toMatchObject({ prefix: secret.slice(0, 13), status: 'active', spendCentsCycle: 875 });
    // El propietario ve precios de venta, nunca el coste del proveedor ni el secreto.
    expect(vista.json.prices).toEqual([{ provider: 'anthropic', model: 'claude-sonnet-5-5', currency: 'EUR', inCentsMtok: 250, cacheCentsMtok: 12.5, outCentsMtok: 1250 }]);
    expect(vista.raw).not.toContain('costCents');
    expect(vista.raw).not.toContain(secret);
    expect(vista.raw).not.toContain('secret_enc');

    // La administración sí ve el coste.
    const vistaAdmin = await call('GET', `/api/projects/${projectId}/ai`, admin());
    expect(vistaAdmin.json.usage).toMatchObject({ saleCents: 875, costCents: 700 });
    expect(vistaAdmin.json.usage.byModel[0].costCents).toBe(700);
    expect(vistaAdmin.raw).not.toContain(secret);
  });

  it('con un token de API el proyecto se crea, pero la clave no se emite', async () => {
    const r = await call('POST', '/api/projects', { authorization: `Bearer ${adminToken}` }, { name: 'Desde la API', workspaceId: ws.id, ai: true });
    expect(r.status, r.raw).toBe(201);
    expect(r.json.project.name).toBe('Desde la API');
    expect(r.json.ai).toMatchObject({ ok: false, code: 'session_required' });
    expect(getProjectAiKey(r.json.project.id)).toBeUndefined();
  });

  it('si la IA no se puede activar, el proyecto queda creado y se dice por qué', async () => {
    updateWorkspaceAi(ws.id, { ai_enabled: 0 });
    const r = await call('POST', '/api/projects', owner(), { name: 'Sin IA todavía', ai: true });
    expect(r.status, r.raw).toBe(201);
    expect(r.json.ai).toMatchObject({ ok: false, code: 'not_enabled' });
    expect(r.json.ai.error).toContain('no está activada');
    expect(getProjectAiKey(r.json.project.id)).toBeUndefined();
  });

  it('sin pedir la IA la respuesta es la de siempre', async () => {
    const r = await call('POST', '/api/projects', owner(), { name: 'Normal' });
    expect(r.status).toBe(201);
    expect(r.json.ai).toBeUndefined();
    expect(getProjectAiKey(r.json.project.id)).toBeUndefined();
  });

  it('la administración activa de paso la IA de la cuenta y, si no hay productos del catálogo, el cobro por modelo', async () => {
    const otra = createWorkspaceRow('Cuenta nueva');
    setGeminiApiKey('clave-google');
    setAllowedModels(['claude-sonnet-5-5', 'gemini-4-carbon']);
    setModelPrice({ model: 'gemini-4-carbon', cost_micros_in: 400e6, cost_micros_cache: 20e6, cost_micros_out: 2000e6, margin_pct: 0, currency: 'EUR', source: 'auto' });
    const r = await call('POST', '/api/projects', admin(), { name: 'Web con chat', workspaceId: otra.id, ai: true });
    expect(r.status, r.raw).toBe(201);
    expect(r.json.ai.ok).toBe(true);
    expect(r.json.ai.notices.join(' ')).toContain('Se ha activado la IA en la cuenta Cuenta nueva');
    expect(r.json.ai.notices.join(' ')).toContain('se cobra por modelo');
    expect(getWorkspace(otra.id)).toMatchObject({ ai_enabled: 1, ai_billing_mode: 'cost_plus' });

    const vista = await call('GET', `/api/projects/${r.json.project.id}/ai`, admin());
    expect(vista.json.account).toMatchObject({ id: otra.id, aiEnabled: true, billingMode: 'cost_plus' });
    expect(vista.json.providers).toEqual([
      { provider: 'gemini', configured: true, billable: true, models: 1, problem: null },
      { provider: 'anthropic', configured: true, billable: true, models: 1, problem: null },
      { provider: 'openai', configured: false, billable: false, models: 0, problem: 'Falta la clave de OpenAI del operador.' },
    ]);
    expect(vista.json.endpoints).toEqual({ gemini: `${PANEL}/gw`, openai: `${PANEL}/gw/openai/v1`, anthropic: `${PANEL}/gw/anthropic` });
  });
});

describe('activar, renovar y desactivar desde el proyecto', () => {
  it('el propietario la activa; no puede fijar presupuesto ni repetir la activación', async () => {
    const p = proyecto();
    const limite = await call('POST', `/api/projects/${p.id}/ai`, owner(), { budgetCentsMonth: 5000 });
    expect(limite.status).toBe(403);
    expect(limite.json.code).toBe('ai_key_limits_admin_only');

    const r = await call('POST', `/api/projects/${p.id}/ai`, owner(), {});
    expect(r.status, r.raw).toBe(201);
    expect(r.json.key).toMatch(/^skai_/);
    expect(r.json.redeployed).toBe(0);
    expect(r.json.ai.enabled).toBe(true);
    expect(r.json.ai.variables.map((v: Json) => v.name)).toEqual(['SKYWAY_AI_API_KEY', 'SKYWAY_AI_ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']);
    // Las variables con la clave no enseñan su valor.
    expect(r.json.ai.variables.find((v: Json) => v.name === 'SKYWAY_AI_API_KEY').value).toBeNull();
    expect(r.json.ai.variables.find((v: Json) => v.name === 'ANTHROPIC_BASE_URL').value).toBe(`${PANEL}/gw/anthropic`);

    const otraVez = await call('POST', `/api/projects/${p.id}/ai`, owner(), {});
    expect(otraVez.status).toBe(409);
    expect(otraVez.json.code).toBe('already_enabled');
  });

  it('la administración puede fijar el presupuesto y el ritmo de la clave', async () => {
    const p = proyecto();
    const r = await call('POST', `/api/projects/${p.id}/ai`, admin(), { budgetCentsMonth: 5000, rateLimitRpm: 30 });
    expect(r.status, r.raw).toBe(201);
    expect(getProjectAiKey(p.id)).toMatchObject({ budget_cents_month: 5000, rate_limit_rpm: 30 });
    expect(r.json.ai.key).toMatchObject({ budgetCentsMonth: 5000, rateLimitRpm: 30 });
  });

  it('exige sesión de navegador para emitir y gestionar el proyecto para todo', async () => {
    const p = proyecto();
    const conToken = await call('POST', `/api/projects/${p.id}/ai`, { authorization: `Bearer ${adminToken}` }, {});
    expect(conToken.status).toBe(403);
    expect(getProjectAiKey(p.id)).toBeUndefined();

    // Un proyecto de otra cuenta: el propietario ni lo ve ni lo activa.
    const ajeno = proyecto(createWorkspaceRow('Otra cuenta'));
    expect((await call('GET', `/api/projects/${ajeno.id}/ai`, owner())).status).toBe(403);
    expect((await call('POST', `/api/projects/${ajeno.id}/ai`, owner(), {})).status).toBe(403);
    expect((await call('DELETE', `/api/projects/${ajeno.id}/ai`, owner())).status).toBe(403);
    expect(getProjectAiKey(ajeno.id)).toBeUndefined();
  });

  it('sin cuenta de cliente o sin ningún modelo con precio no se emite la clave', async () => {
    const suelto = proyecto(null);
    const r = await call('POST', `/api/projects/${suelto.id}/ai`, admin(), {});
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('no_workspace');

    setAllowedModels(['claude-sin-precio-9']);
    const p = proyecto();
    const r2 = await call('POST', `/api/projects/${p.id}/ai`, admin(), {});
    expect(r2.status).toBe(409);
    expect(r2.json.code).toBe('not_billable');
    expect(getProjectAiKey(p.id)).toBeUndefined();
    // Y al propietario se le avisa antes de intentarlo.
    expect((await call('GET', `/api/projects/${p.id}/ai`, owner())).json).toMatchObject({ canActivate: false, reason: 'not_billable' });
  });

  it('renovar revoca la clave anterior, conserva los topes y el gasto, y el consumo sigue siendo del proyecto', async () => {
    const p = proyecto();
    const alta = await call('POST', `/api/projects/${p.id}/ai`, admin(), { budgetCentsMonth: 9000 });
    const vieja: string = alta.json.key;
    expect((await pedir(vieja, 'msg_renovar_1')).statusCode).toBe(200);
    vi.unstubAllGlobals();

    const r = await call('POST', `/api/projects/${p.id}/ai/rotate`, admin(), {});
    expect(r.status, r.raw).toBe(200);
    const nueva: string = r.json.key;
    expect(nueva).toMatch(/^skai_/);
    expect(nueva).not.toBe(vieja);
    expect(getProjectAiKey(p.id)).toMatchObject({ budget_cents_month: 9000, spend_cents_cycle: 875, key_hash: hashApiToken(nueva) });

    expect((await pedir(vieja, 'msg_renovar_2')).statusCode).toBe(401);
    expect((await pedir(nueva, 'msg_renovar_3')).statusCode).toBe(200);
    vi.unstubAllGlobals();
    // Lo que consumió la clave revocada no desaparece del proyecto.
    const vista = await call('GET', `/api/projects/${p.id}/ai`, admin());
    expect(vista.json.usage).toMatchObject({ requests: 2, saleCents: 1750 });
    expect(vista.json.key.spendCentsCycle).toBe(1750);
  });

  it('desactivar revoca la clave al instante, borra el secreto guardado y deja los servicios pendientes de desplegar', async () => {
    const p = proyecto();
    const web = createService(p.id, 'web', 'web', 'image', { image: 'nginx:alpine', port: 80, domains: [] });
    // Una base de datos no recibe la IA: no puede quedar «sin desplegar» por ella.
    const base = createService(p.id, 'base', 'base', 'database', { template: 'postgres', version: '16-alpine' });
    const rev0 = getService(web.id)!.config_rev ?? 0;
    const alta = await call('POST', `/api/projects/${p.id}/ai`, owner(), {});
    const keyId: string = alta.json.ai.key.id;
    expect(getService(web.id)!.config_rev).toBe(rev0 + 1);
    expect(alta.json.ai.services).toEqual([{ id: web.id, name: 'web', deployed: false, pending: false }]);

    const r = await call('DELETE', `/api/projects/${p.id}/ai`, owner());
    expect(r.status, r.raw).toBe(200);
    expect(r.json).toMatchObject({ ok: true, ai: { enabled: false, key: null } });
    expect(getWorkspaceApiKey(keyId)).toMatchObject({ status: 'revoked', secret_enc: null });
    expect(getService(web.id)!.config_rev).toBe(rev0 + 2);
    expect(getService(base.id)!.config_rev ?? 0).toBe(0);
    expect((await pedir(alta.json.key, 'msg_baja_1')).statusCode).toBe(401);
    vi.unstubAllGlobals();
    expect(applyProjectAiEnv({}, p.id)).toEqual([]);

    // Idempotente, y se puede volver a activar.
    expect((await call('DELETE', `/api/projects/${p.id}/ai`, owner())).status).toBe(200);
    expect((await call('POST', `/api/projects/${p.id}/ai`, owner(), {})).status).toBe(201);
  });

  it('al pasar el proyecto a otra cuenta se revoca su clave', async () => {
    const p = proyecto();
    await call('POST', `/api/projects/${p.id}/ai`, admin(), {});
    const keyId = getProjectAiKey(p.id)!.id;
    const destino = createWorkspaceRow('Cuenta destino');
    const r = await call('PATCH', `/api/projects/${p.id}`, admin(), { workspaceId: destino.id });
    expect(r.status, r.raw).toBe(200);
    expect(getProjectAiKey(p.id)).toBeUndefined();
    expect(getWorkspaceApiKey(keyId)).toMatchObject({ status: 'revoked', workspace_id: ws.id });
  });
});

describe('IA incluida en el servicio', () => {
  const lineas = () => aiCostPlusLines(ws.id, 0, Math.ceil(Date.now() / 3_600_000) + 1).reduce((s, l) => s + l.requests, 0);
  const marcar = (id: string, body: unknown, quien = admin()) => call('PATCH', `/api/projects/${id}/ai`, quien, body);

  it('se mide y gasta presupuesto, pero no llega a la factura ni al Área de clientes', async () => {
    const p = proyecto();
    const { json } = await call('POST', `/api/projects/${p.id}/ai`, admin(), { included: true, budgetCentsMonth: 1000 });
    const facturadas = lineas();
    const antes = portalAiSummary(ws.id)!.totalCents;
    const cuenta = accountSpendCentsCycle(getWorkspace(ws.id)!);
    expect((await pedir(json.key, 'msg_incluida_1')).statusCode).toBe(200);

    expect(lineas()).toBe(facturadas);
    expect(portalAiSummary(ws.id)!.totalCents).toBe(antes);
    expect(portalAiSummary(ws.id)!.keys.find((k) => k.id === json.ai.key.id)).toMatchObject({ included: true, spendCentsCycle: 0, budgetCentsMonth: null });
    expect(accountSpendCentsCycle(getWorkspace(ws.id)!)).toBe(cuenta);
    const vista = (await call('GET', `/api/projects/${p.id}/ai`, admin())).json;
    expect(vista).toMatchObject({ key: { included: true, spendCentsCycle: 875, budgetCentsMonth: 1000 }, usage: { requests: 1, saleCents: 0, costCents: 700 } });
    // El cliente ve que está incluida; ni el presupuesto ni las tarifas del operador.
    const suya = (await call('GET', `/api/projects/${p.id}/ai`, owner())).json;
    expect(suya).toMatchObject({ key: { included: true, spendCentsCycle: 0, budgetCentsMonth: null }, prices: [], usage: { requests: 1, saleCents: 0 } });

    const clave = async (quien: Record<string, string>) =>
      (await call('GET', `/api/workspaces/${ws.id}/keys`, quien)).json.keys.find((k: Json) => k.id === json.ai.key.id);
    expect(await clave(owner())).toMatchObject({ included: true, budget_cents_month: null, spend_cents_cycle: 0 });
    expect(await clave(admin())).toMatchObject({ included: true, budget_cents_month: 1000, spend_cents_cycle: 875 });

    // El presupuesto corta igual.
    expect((await pedir(json.key, 'msg_incluida_2')).statusCode).toBe(200);
    expect((await pedir(json.key, 'msg_incluida_3')).statusCode).toBe(402);
  });

  it('no gasta el presupuesto de la cuenta ni se corta cuando se agota', async () => {
    const otra = createWorkspaceRow('Cuenta con tope');
    const incluida = (await call('POST', `/api/projects/${proyecto(otra).id}/ai`, admin(), { included: true, budgetCentsMonth: 9000 })).json.key;
    const pagada = (await call('POST', `/api/projects/${proyecto(otra).id}/ai`, admin(), {})).json.key;
    updateWorkspaceAi(otra.id, { ai_budget_cents_month: 800 });
    expect((await pedir(incluida, 'msg_tope_1')).statusCode).toBe(200);
    expect((await pedir(pagada, 'msg_tope_2')).statusCode).toBe(200);
    expect((await pedir(pagada, 'msg_tope_3')).statusCode).toBe(402);
    expect((await pedir(incluida, 'msg_tope_4')).statusCode).toBe(200);
  });

  it('cambiar la marca vale desde la petición siguiente y no toca lo ya medido', async () => {
    const p = proyecto();
    const { json } = await call('POST', `/api/projects/${p.id}/ai`, admin(), {});
    const facturadas = lineas();
    await pedir(json.key, 'msg_marca_1');
    expect((await marcar(p.id, { included: true })).json.code).toBe('included_needs_budget');
    expect((await marcar(p.id, { included: true, budgetCentsMonth: 5000 })).json.ai.key).toMatchObject({ included: true, budgetCentsMonth: 5000 });
    await pedir(json.key, 'msg_marca_2');
    expect(lineas()).toBe(facturadas + 1);
    // Mientras está incluida no se le puede quitar el presupuesto.
    expect((await call('PATCH', `/api/workspaces/${ws.id}/keys/${json.ai.key.id}`, admin(), { budgetCentsMonth: null })).json.code).toBe('included_needs_budget');
    await marcar(p.id, { included: false });
    await pedir(json.key, 'msg_marca_3');
    expect(lineas()).toBe(facturadas + 2);
  });

  it('una petición en marcha conserva el cobro con el que empezó', async () => {
    const p = proyecto();
    const { json } = await call('POST', `/api/projects/${p.id}/ai`, admin(), { included: true, budgetCentsMonth: 5000 });
    const facturadas = lineas();
    vi.stubGlobal('fetch', vi.fn(async () => {
      updateWorkspaceApiKey(json.ai.key.id, { incluida: 0 });
      return respuestaAnthropic('msg_en_marcha');
    }));
    const r = await app.inject({
      method: 'POST',
      url: '/gw/anthropic/v1/messages',
      payload: JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 64, messages: [{ role: 'user', content: 'hola' }] }),
      headers: { 'content-type': 'application/json', 'x-api-key': json.key },
    });
    expect(r.statusCode).toBe(200);
    expect(lineas()).toBe(facturadas);
  });

  it('en una cuenta que cobra Gemini por el catálogo, tampoco pasa por los medidores', async () => {
    setGeminiApiKey('clave-google');
    setAllowedModels(['claude-sonnet-5-5', 'gemini-4-carbon']);
    setModelPrice({ model: 'gemini-4-carbon', cost_micros_in: 400e6, cost_micros_cache: 20e6, cost_micros_out: 2000e6, margin_pct: 0, currency: 'EUR', source: 'auto' });
    const otra = createWorkspaceRow('Cuenta con catálogo');
    updateWorkspaceAi(otra.id, { ai_billing_mode: 'catalog' });
    const p = proyecto(otra);
    const { json } = await call('POST', `/api/projects/${p.id}/ai`, admin(), { included: true, budgetCentsMonth: 5000 });
    // Una clave incluida no necesita cambiar el cobro de la cuenta.
    expect(getWorkspace(otra.id)!.ai_billing_mode).toBe('catalog');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ responseId: 'gem_1', candidates: [{ content: { parts: [{ text: 'hola' }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500, totalTokenCount: 1500 } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )));
    const r = await app.inject({
      method: 'POST',
      url: '/gw/v1beta/models/gemini-4-carbon:generateContent',
      payload: JSON.stringify({ contents: [{ parts: [{ text: 'hola' }] }] }),
      headers: { 'content-type': 'application/json', 'x-goog-api-key': json.key },
    });
    expect(r.statusCode, r.body).toBe(200);
    const hasta = Math.ceil(Date.now() / 3_600_000) + 1;
    expect(aiUsageAggregate(otra.id, 0, hasta)).toMatchObject([{ billing: 'included', requests: 1, sale_micros: 0 }]);
    for (const medidor of ['ai_tokens_in', 'ai_tokens_out', 'ai_requests']) expect(workspaceMeterUsage(otra.id, medidor, 0, hasta)).toBe(0);
  });

  it('solo la marca la administración con su sesión', async () => {
    const p = proyecto();
    expect((await call('POST', `/api/projects/${p.id}/ai`, owner(), { included: true })).status).toBe(403);
    await call('POST', `/api/projects/${p.id}/ai`, owner(), {});
    expect((await marcar(p.id, { included: true, budgetCentsMonth: 100 }, owner())).status).toBe(403);
    expect((await marcar(p.id, { included: true, budgetCentsMonth: 100 }, { authorization: `Bearer ${adminToken}` } as never)).status).toBe(403);
    expect(getProjectAiKey(p.id)!.incluida).toBe(0);
  });

  it('se conserva al renovar la clave y al desactivar y volver a activar', async () => {
    const p = proyecto();
    const { json } = await call('POST', `/api/projects/${p.id}/ai`, admin(), { included: true, budgetCentsMonth: 5000 });
    await pedir(json.key, 'msg_conserva_1');
    await call('POST', `/api/projects/${p.id}/ai/rotate`, owner(), {});
    expect(getProjectAiKey(p.id)).toMatchObject({ incluida: 1, budget_cents_month: 5000, spend_cents_cycle: 875 });
    await call('DELETE', `/api/projects/${p.id}/ai`, owner());
    await call('POST', `/api/projects/${p.id}/ai`, owner(), {});
    expect(getProjectAiKey(p.id)).toMatchObject({ incluida: 1, budget_cents_month: 5000, spend_cents_cycle: 875 });
  });
});

describe('variables que reciben los servicios', () => {
  it('entrega la clave y las URL públicas del gateway de los proveedores configurados', async () => {
    setGeminiApiKey('clave-google');
    const p = proyecto();
    const { json } = await call('POST', `/api/projects/${p.id}/ai`, admin(), {});
    const env: Record<string, string> = { PORT: '3000' };
    const added = applyProjectAiEnv(env, p.id);
    expect(env).toEqual({
      PORT: '3000',
      SKYWAY_AI_API_KEY: json.key,
      SKYWAY_AI_GEMINI_BASE_URL: `${PANEL}/gw`,
      SKYWAY_AI_OPENAI_BASE_URL: `${PANEL}/gw/openai/v1`,
      SKYWAY_AI_ANTHROPIC_BASE_URL: `${PANEL}/gw/anthropic`,
      ANTHROPIC_API_KEY: json.key,
      ANTHROPIC_BASE_URL: `${PANEL}/gw/anthropic`,
      GEMINI_API_KEY: json.key,
      GOOGLE_GEMINI_BASE_URL: `${PANEL}/gw`,
    });
    expect(added).toHaveLength(8);
  });

  it('con la clave de OpenAI del operador entrega también las variables de su SDK, y solo entonces', async () => {
    const p = proyecto();
    const { json } = await call('POST', `/api/projects/${p.id}/ai`, admin(), {});
    // Solo con Anthropic no hay raíz compatible con OpenAI que entregar.
    const sin: Record<string, string> = {};
    applyProjectAiEnv(sin, p.id);
    expect(Object.keys(sin).filter((k) => k.includes('OPENAI'))).toEqual([]);

    setOpenAIApiKey('sk-operador');
    const env: Record<string, string> = {};
    applyProjectAiEnv(env, p.id);
    expect(env).toMatchObject({ SKYWAY_AI_OPENAI_BASE_URL: `${PANEL}/gw/openai/v1`, OPENAI_API_KEY: json.key, OPENAI_BASE_URL: `${PANEL}/gw/openai/v1` });
    expect(env.GEMINI_API_KEY).toBeUndefined();

    // Una clave de OpenAI propia del servicio gana, y no se le cambia la dirección.
    const propio: Record<string, string> = { OPENAI_API_KEY: 'sk-del-cliente' };
    applyProjectAiEnv(propio, p.id);
    expect(propio.OPENAI_API_KEY).toBe('sk-del-cliente');
    expect(propio.OPENAI_BASE_URL).toBeUndefined();

    const vista = await call('GET', `/api/projects/${p.id}/ai`, admin());
    expect(vista.json.providers.find((x: { provider: string }) => x.provider === 'openai')).toMatchObject({ configured: true, billable: false, models: 0 });
    expect(vista.json.endpoints.openai).toBe(`${PANEL}/gw/openai/v1`);
  });

  it('no mezcla la URL del gateway con una clave propia del servicio', async () => {
    setGeminiApiKey('clave-google');
    const p = proyecto();
    const { json } = await call('POST', `/api/projects/${p.id}/ai`, admin(), {});
    const env: Record<string, string> = { ANTHROPIC_API_KEY: 'sk-ant-del-cliente', GOOGLE_API_KEY: 'clave-del-cliente', SKYWAY_AI_OPENAI_BASE_URL: 'https://otra.test' };
    applyProjectAiEnv(env, p.id);
    expect(env).toEqual({
      ANTHROPIC_API_KEY: 'sk-ant-del-cliente',
      GOOGLE_API_KEY: 'clave-del-cliente',
      SKYWAY_AI_OPENAI_BASE_URL: 'https://otra.test',
      SKYWAY_AI_API_KEY: json.key,
      SKYWAY_AI_GEMINI_BASE_URL: `${PANEL}/gw`,
      SKYWAY_AI_ANTHROPIC_BASE_URL: `${PANEL}/gw/anthropic`,
    });
  });

  it('un proyecto sin IA no recibe nada', () => {
    expect(applyProjectAiEnv({}, proyecto().id)).toEqual([]);
  });
});

describe('la clave del proyecto entre las de la cuenta', () => {
  it('aparece marcada con su proyecto, no gasta el cupo de claves y se puede revocar desde la cuenta', async () => {
    const cuenta = createWorkspaceRow('Cuenta con cupo');
    updateWorkspaceAi(cuenta.id, { ai_enabled: 1 });
    const p = proyecto(cuenta);
    await call('POST', `/api/projects/${p.id}/ai`, admin(), {});
    const projectKey = getProjectAiKey(p.id)!;

    const lista = await call('GET', `/api/workspaces/${cuenta.id}/keys`, admin());
    expect(lista.status, lista.raw).toBe(200);
    expect(lista.json.keys).toHaveLength(1);
    expect(lista.json.keys[0]).toMatchObject({ id: projectKey.id, project_id: p.id });
    expect(lista.raw).not.toContain('secret_enc');
    expect(lista.raw).not.toContain('key_hash');

    // El tope por defecto es de 10 claves creadas a mano: la del proyecto no cuenta.
    for (let i = 0; i < 10; i++) {
      const r = await call('POST', `/api/workspaces/${cuenta.id}/keys`, admin(), { name: `manual ${i}` });
      expect(r.status, r.raw).toBe(201);
      expect(r.json.apiKey.project_id).toBeNull();
    }
    expect((await call('POST', `/api/workspaces/${cuenta.id}/keys`, admin(), { name: 'la undécima' })).status).toBe(409);

    const baja = await call('DELETE', `/api/workspaces/${cuenta.id}/keys/${projectKey.id}`, admin());
    expect(baja.status).toBe(200);
    expect(getProjectAiKey(p.id)).toBeUndefined();
    expect(getWorkspaceApiKey(projectKey.id)).toMatchObject({ status: 'revoked', secret_enc: null });
    expect((await call('GET', `/api/projects/${p.id}/ai`, admin())).json.enabled).toBe(false);
  });
});
