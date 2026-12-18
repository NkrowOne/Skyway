import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROXY_KEY_PREFIX, setAnthropicApiKey, setGeminiApiKey } from '../src/aigateway';
import { aiUsageSummary } from '../src/aiusage';
import { buildApp } from '../src/app';
import { hashApiToken, signToken } from '../src/auth';
import {
  aiUsageAggregate,
  closeDb,
  createProduct,
  createSubscription,
  createUser,
  createWorkspaceApiKey,
  createWorkspaceRow,
  getWorkspace,
  getWorkspaceApiKey,
  initDb,
  setModelPrice,
  updateWorkspace,
  updateWorkspaceAi,
} from '../src/db';
import { generateCycleDraft } from '../src/routes/billing';
import type { InvoiceLine, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

/**
 * Gateway de IA con dos proveedores y cobro por modelo: Anthropic con y sin
 * streaming, validación que falla cerrada, medición exacta en `ai_usage_hourly`,
 * límites por cuenta y factura del ciclo. El proveedor se simula con `fetch`.
 */

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SO = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let adminCookie = '';
let ws: WorkspaceRow;
let clave = '';
let keyId = '';

type Llamada = { url: string; headers: Record<string, string>; body: Json };
let llamadas: Llamada[] = [];
let respuesta: () => Response = () => new Response('{}');

function nuevaClave(workspaceId: string): { secret: string; id: string } {
  const secret = `${PROXY_KEY_PREFIX}${randomToken(24)}`;
  const row = createWorkspaceApiKey({ workspace_id: workspaceId, name: 'pruebas', key_hash: hashApiToken(secret), prefix: secret.slice(0, 13) });
  return { secret, id: row.id };
}

function json(body: Json, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function sse(events: Json[], opts: { cortar?: boolean } = {}): Response {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const enc = new TextEncoder();
  return new Response(trozos([enc.encode(text)], !!opts.cortar), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** Flujo que entrega los trozos y, si `cortar`, termina con error a mitad (como un cliente que se va). */
function trozos(chunks: Uint8Array[], cortar: boolean): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) controller.enqueue(chunks[i++]);
      else if (cortar) controller.error(new Error('cortado'));
      else controller.close();
    },
  });
}

async function anthropic(body: Json, headers: Record<string, string> = {}, secret = clave) {
  const r = await app.inject({
    method: 'POST',
    url: '/gw/anthropic/v1/messages',
    payload: JSON.stringify(body),
    headers: { 'content-type': 'application/json', 'x-api-key': secret, ...headers },
  });
  let data: Json = null;
  try {
    data = r.json();
  } catch {
    /* SSE */
  }
  return { status: r.statusCode, json: data, body: r.body };
}

/** Fila agregada (todas las horas) de un modelo de la cuenta. */
function uso(model: string, workspaceId = ws.id) {
  return aiUsageAggregate(workspaceId, 0, Number.MAX_SAFE_INTEGER).filter((r) => r.model === model);
}

const USO = {
  input_tokens: 1000,
  cache_read_input_tokens: 2000,
  cache_creation_input_tokens: 400,
  cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 100 },
  output_tokens: 500,
};
// Sonnet 5.5 con 1 USD = 1 EUR: 200 µc/token de entrada, 10 de caché leída,
// 250 de escritura de 5 min, 400 de escritura de 1 h y 1000 de salida.
const COSTE_USO = 1000 * 200 + 2000 * 10 + 300 * 250 + 100 * 400 + 500 * 1000; // 835 000 µc
const VENTA_USO = COSTE_USO / 0.8; // margen del 20 % sobre la venta

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  adminCookie = `skyway_token=${signToken(admin.id)}`;
  app = buildApp();
  await app.ready();
  setAnthropicApiKey('sk-ant-operador');
  setGeminiApiKey('clave-google-operador');
  // Tarifa de Anthropic convertida con un cambio escrito por la administración.
  const r = await app.inject({
    method: 'POST',
    url: '/api/ai/gateway/prices/anthropic/load',
    payload: { fxRate: 1, currency: 'EUR', marginPct: 20 },
    headers: { cookie: adminCookie, ...SO },
  });
  expect(r.statusCode, r.body).toBe(200);
  expect(r.json().loaded).toContain('claude-sonnet-5-5');

  ws = createWorkspaceRow('Cuenta con IA');
  updateWorkspaceAi(ws.id, { ai_enabled: 1 });
  ws = getWorkspace(ws.id)!;
  ({ secret: clave, id: keyId } = nuevaClave(ws.id));
});

beforeEach(() => {
  llamadas = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      llamadas.push({ url: String(url), headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : null });
      return respuesta();
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('Anthropic sin streaming', () => {
  it('reenvía con la clave del operador y registra coste y venta exactos', async () => {
    respuesta = () => json({ id: 'msg_simple', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hola' }], usage: USO });
    const r = await anthropic({ model: 'claude-sonnet-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'hola' }] });
    expect(r.status, r.body).toBe(200);
    expect(r.json.id).toBe('msg_simple');
    expect(llamadas).toHaveLength(1);
    expect(llamadas[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(llamadas[0].headers['x-api-key']).toBe('sk-ant-operador');
    expect(llamadas[0].headers['anthropic-version']).toBe('2023-06-01');
    expect(llamadas[0].body.model).toBe('claude-sonnet-5-5');

    const [row] = uso('claude-sonnet-5-5');
    expect(row).toMatchObject({
      provider: 'anthropic',
      billing: 'cost_plus',
      currency: 'EUR',
      requests: 1,
      tokens_in: 1000,
      tokens_cache_read: 2000,
      tokens_cache_write: 400,
      tokens_out: 500,
      cost_micros: COSTE_USO,
      sale_micros: Math.round(VENTA_USO),
    });
    // El gasto de la clave sigue al precio de venta (1,04375 céntimos → 1 entero).
    expect(getWorkspaceApiKey(keyId)!.spend_cents_cycle).toBe(1);
  });

  it('repetir el mismo id de mensaje no lo cobra dos veces', async () => {
    respuesta = () => json({ id: 'msg_simple', type: 'message', usage: USO });
    await anthropic({ model: 'claude-sonnet-5-5', max_tokens: 100, messages: [] });
    const [row] = uso('claude-sonnet-5-5');
    expect(row.requests).toBe(1);
    expect(row.cost_micros).toBe(COSTE_USO);
  });

  it('con `usage.iterations` suma todas las iteraciones', async () => {
    respuesta = () =>
      json({
        id: 'msg_iter',
        type: 'message',
        usage: {
          input_tokens: 10,
          output_tokens: 10,
          iterations: [
            { type: 'compaction', input_tokens: 5000, output_tokens: 300 },
            { type: 'message', input_tokens: 1000, cache_read_input_tokens: 100, output_tokens: 50 },
          ],
        },
      });
    const r = await anthropic({ model: 'claude-opus-5-5', max_tokens: 100, messages: [] });
    expect(r.status).toBe(200);
    const [row] = uso('claude-opus-5-5');
    // Opus 5.5: 4 USD entrada (400 µc/token), 20 salida (2000), caché 0,20 (20).
    expect(row).toMatchObject({ tokens_in: 6000, tokens_cache_read: 100, tokens_out: 350 });
    expect(row.cost_micros).toBe(6000 * 400 + 100 * 20 + 350 * 2000);
  });

  it('Haiku 5.5 cobra el tramo largo a partir de 100 000 tokens de entrada', async () => {
    respuesta = () => json({ id: 'msg_haiku_corto', type: 'message', usage: { input_tokens: 50_000, output_tokens: 1000 } });
    await anthropic({ model: 'claude-haiku-5-5', max_tokens: 100, messages: [] });
    respuesta = () => json({ id: 'msg_haiku_largo', type: 'message', usage: { input_tokens: 150_000, output_tokens: 1000 } });
    await anthropic({ model: 'claude-haiku-5-5', max_tokens: 100, messages: [] });
    const [row] = uso('claude-haiku-5-5');
    expect(row.requests).toBe(2);
    // Corto: 0,10/0,50 USD (10 y 50 µc/token). Largo: 0,50/2,50 USD (50 y 250).
    expect(row.cost_micros).toBe(50_000 * 10 + 1000 * 50 + (150_000 * 50 + 1000 * 250));
  });
});

describe('Anthropic con streaming', () => {
  const eventos = (id: string, completo: boolean) => [
    { type: 'message_start', message: { id, type: 'message', role: 'assistant', content: [], usage: { ...USO, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(400) } },
    ...(completo
      ? [
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 500 } },
          { type: 'message_stop' },
        ]
      : []),
  ];

  it('mide `message_start` + `message_delta` y reenvía el flujo tal cual', async () => {
    respuesta = () => sse(eventos('msg_stream', true));
    const r = await anthropic({ model: 'claude-sonnet-5', stream: true, max_tokens: 100, messages: [] });
    expect(r.status).toBe(200);
    expect(r.body).toContain('event: message_stop');
    const [row] = uso('claude-sonnet-5');
    // Sonnet 5: 2 USD entrada, 0,2 caché, 2,5 y 4 escritura, 10 salida (igual que Sonnet 5.5 salvo la caché).
    expect(row).toMatchObject({ tokens_in: 1000, tokens_cache_read: 2000, tokens_cache_write: 400, tokens_out: 500, estimated_requests: 0 });
    expect(row.cost_micros).toBe(1000 * 200 + 2000 * 20 + 300 * 250 + 100 * 400 + 500 * 1000);
  });

  it('un flujo cortado cobra la entrada y estima la salida reenviada', async () => {
    respuesta = () => sse(eventos('msg_cortado', false), { cortar: true });
    await anthropic({ model: 'claude-opus-4-8', stream: true, max_tokens: 100, messages: [] });
    const [row] = uso('claude-opus-4-8');
    // 400 caracteres reenviados ≈ 100 tokens de salida.
    expect(row).toMatchObject({ requests: 1, estimated_requests: 1, tokens_in: 1000, tokens_cache_read: 2000, tokens_out: 100 });
  });
});

describe('validación que falla cerrada', () => {
  const base = { model: 'claude-sonnet-5-5', max_tokens: 10, messages: [] };
  const casos: [string, Json, Record<string, string>?][] = [
    ['speed rápido', { ...base, speed: 'fast' }],
    ['fallbacks', { ...base, fallbacks: 'default' }],
    ['inference_geo', { ...base, inference_geo: 'us' }],
    ['service_tier', { ...base, service_tier: 'auto' }],
    ['container', { ...base, container: { skills: [] } }],
    ['mcp_servers', { ...base, mcp_servers: [{ type: 'url', url: 'https://x', name: 'x' }] }],
    ['búsqueda web', { ...base, tools: [{ type: 'web_search_20260318', name: 'web_search' }] }],
    ['lectura web', { ...base, tools: [{ type: 'web_fetch_20260318', name: 'web_fetch' }] }],
    ['ejecución de código', { ...base, tools: [{ type: 'code_execution_20260521', name: 'code_execution' }] }],
    ['beta no permitida', base, { 'anthropic-beta': 'fast-mode-2026-02-01' }],
  ];
  for (const [nombre, body, headers] of casos) {
    it(`rechaza ${nombre} con 400 y no lo reenvía`, async () => {
      const r = await anthropic(body, headers);
      expect(r.status).toBe(400);
      expect(r.json.type).toBe('error');
      expect(r.json.error.type).toBe('invalid_request_error');
      expect(llamadas).toHaveLength(0);
    });
  }

  it('admite herramientas del cliente y las betas de la lista', async () => {
    respuesta = () => json({ id: 'msg_herr', type: 'message', usage: { input_tokens: 1, output_tokens: 1 } });
    const r = await anthropic(
      {
        ...base,
        speed: 'standard',
        service_tier: 'standard_only',
        tools: [{ name: 'propia', input_schema: { type: 'object' } }, { type: 'custom', name: 'otra', input_schema: { type: 'object' } }, { type: 'bash_20250124', name: 'bash' }, { type: 'memory_20250818', name: 'memory' }],
      },
      { 'anthropic-beta': 'compact-2026-01-12' },
    );
    expect(r.status, r.body).toBe(200);
    expect(llamadas[0].headers['anthropic-beta']).toBe('compact-2026-01-12');
  });

  it('un modelo sin precio no se reenvía', async () => {
    await app.inject({ method: 'DELETE', url: '/api/ai/gateway/prices/claude-haiku-4-5', headers: { cookie: adminCookie, ...SO } });
    const r = await anthropic({ ...base, model: 'claude-haiku-4-5' });
    expect(r.status).toBe(402);
    expect(r.json.error.type).toBe('permission_error');
    expect(llamadas).toHaveLength(0);
  });

  it('un modelo de otro proveedor no se sirve por la ruta de Anthropic', async () => {
    const r = await anthropic({ ...base, model: 'gemini-2.5-flash' });
    expect(r.status).toBe(400);
    expect(llamadas).toHaveLength(0);
  });

  it('una clave inválida responde en la forma de Anthropic', async () => {
    const r = await anthropic(base, {}, 'skai_no-existe');
    expect(r.status).toBe(401);
    expect(r.json).toEqual({ type: 'error', error: { type: 'authentication_error', message: 'Clave de API no válida o revocada.' } });
  });
});

describe('count_tokens y modelos', () => {
  it('count_tokens se reenvía y no se cobra', async () => {
    respuesta = () => json({ input_tokens: 42 });
    const antes = uso('claude-sonnet-5-5')[0].requests;
    const r = await app.inject({
      method: 'POST',
      url: '/gw/anthropic/v1/messages/count_tokens',
      payload: { model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'hola' }] },
      headers: { authorization: `Bearer ${clave}` },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ input_tokens: 42 });
    expect(llamadas[0].url).toBe('https://api.anthropic.com/v1/messages/count_tokens');
    expect(uso('claude-sonnet-5-5')[0].requests).toBe(antes);
  });

  it('la lista de modelos es propia: solo los permitidos con precio', async () => {
    const r = await app.inject({ method: 'GET', url: '/gw/anthropic/v1/models', headers: { 'x-api-key': clave } });
    expect(r.statusCode).toBe(200);
    const ids = r.json().data.map((m: Json) => m.id);
    expect(ids).toContain('claude-sonnet-5-5');
    expect(ids).not.toContain('claude-haiku-4-5'); // se le quitó el precio
    expect(ids.every((m: string) => m.startsWith('claude-'))).toBe(true);
    expect(llamadas).toHaveLength(0);
  });
});

describe('límites por cuenta (auditoría)', () => {
  it('una cuenta sin la IA activada no consume, aunque tenga clave', async () => {
    const otra = createWorkspaceRow('Sin IA');
    const k = nuevaClave(otra.id);
    const r = await anthropic({ model: 'claude-sonnet-5-5', max_tokens: 10, messages: [] }, {}, k.secret);
    expect(r.status).toBe(403);
    expect(r.json.error.message).toMatch(/no está activada/);
    expect(llamadas).toHaveLength(0);
  });

  it('el propietario no fija presupuesto y sus claves nacen con los valores por defecto', async () => {
    const cuenta = createWorkspaceRow('Del propietario');
    const owner = createUser('owner@test.local', hashPassword('secreto123'), 'owner', cuenta.id);
    const cookie = `skyway_token=${signToken(owner.id)}`;
    const crear = (payload: Json) => app.inject({ method: 'POST', url: `/api/workspaces/${cuenta.id}/keys`, payload, headers: { cookie, ...SO } });

    // Sin IA activada no puede crear claves.
    expect((await crear({ name: 'a' })).statusCode).toBe(403);
    updateWorkspaceAi(cuenta.id, { ai_enabled: 1 });
    const conPresupuesto = await crear({ name: 'b', budgetCentsMonth: 100000 });
    expect(conPresupuesto.statusCode).toBe(403);
    expect(conPresupuesto.json().code).toBe('ai_key_limits_admin_only');

    await app.inject({
      method: 'PUT',
      url: '/api/ai/gateway/config',
      payload: { accountDefaults: { keyBudgetCents: 500, keyRateRpm: 30, maxKeys: 2 } },
      headers: { cookie: adminCookie, ...SO },
    });
    const ok = await crear({ name: 'c' });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json().apiKey).toMatchObject({ budget_cents_month: 500, rate_limit_rpm: 30, allowed_models: [] });

    // Tope de claves vivas por cuenta.
    expect((await crear({ name: 'd' })).statusCode).toBe(201);
    const tope = await crear({ name: 'e' });
    expect(tope.statusCode).toBe(409);
    expect(tope.json().code).toBe('ai_key_limit');
    await app.inject({ method: 'PUT', url: '/api/ai/gateway/config', payload: { accountDefaults: { maxKeys: 10, keyBudgetCents: null, keyRateRpm: null } }, headers: { cookie: adminCookie, ...SO } });
  });

  it('el presupuesto de la cuenta suma todas sus claves', async () => {
    const cuenta = createWorkspaceRow('Con presupuesto');
    updateWorkspaceAi(cuenta.id, { ai_enabled: 1, ai_budget_cents_month: 1 });
    const a = nuevaClave(cuenta.id);
    const b = nuevaClave(cuenta.id);
    respuesta = () => json({ id: `msg_pres_${randomToken(4)}`, type: 'message', usage: USO });
    expect((await anthropic({ model: 'claude-sonnet-5-5', max_tokens: 10, messages: [] }, {}, a.secret)).status).toBe(200);
    // La otra clave no tiene tope propio, pero la cuenta ya ha gastado su céntimo.
    const r = await anthropic({ model: 'claude-sonnet-5-5', max_tokens: 10, messages: [] }, {}, b.secret);
    expect(r.status).toBe(402);
    expect(r.json.error.message).toMatch(/cuenta agotado/);
  });
});

describe('Gemini', () => {
  let cuenta: WorkspaceRow;
  let k: { secret: string; id: string };
  beforeAll(() => {
    cuenta = createWorkspaceRow('Gemini por modelo');
    updateWorkspaceAi(cuenta.id, { ai_enabled: 1, ai_billing_mode: 'cost_plus' });
    // 0,30 USD entrada, 0,03 caché, 2,50 salida (en céntimos/Mtok ×1e6).
    setModelPrice({ model: 'gemini-2.5-flash', cost_micros_in: 30e6, cost_micros_cache: 3e6, cost_micros_out: 250e6, margin_pct: 0, currency: 'EUR' });
    k = nuevaClave(cuenta.id);
  });
  const gen = (body: Json) =>
    app.inject({ method: 'POST', url: '/gw/v1beta/models/gemini-2.5-flash:generateContent', payload: body, headers: { 'x-goog-api-key': k.secret } });

  it('suma `toolUsePromptTokenCount` a la entrada', async () => {
    respuesta = () => json({ responseId: 'g1', usageMetadata: { promptTokenCount: 100, toolUsePromptTokenCount: 50, candidatesTokenCount: 10, thoughtsTokenCount: 5 } });
    const r = await gen({ contents: [] });
    expect(r.statusCode).toBe(200);
    const [row] = uso('gemini-2.5-flash', cuenta.id);
    expect(row).toMatchObject({ billing: 'cost_plus', tokens_in: 150, tokens_out: 15, cost_micros: 150 * 30 + 15 * 250 });
  });

  it('rechaza las herramientas sin tarifa medible', async () => {
    for (const tools of [[{ googleSearch: {} }], [{ url_context: {} }], [{ codeExecution: {} }], [{ googleMaps: {} }], [{ googleSearchRetrieval: {} }]]) {
      const r = await gen({ contents: [], tools });
      expect(r.statusCode).toBe(400);
    }
    const compat = await app.inject({
      method: 'POST',
      url: '/gw/v1beta/openai/chat/completions',
      payload: { model: 'gemini-2.5-flash', messages: [], extra_body: { google: { tools: [{ google_search: {} }] } } },
      headers: { authorization: `Bearer ${k.secret}` },
    });
    expect(compat.statusCode).toBe(400);
    expect(llamadas).toHaveLength(0);
  });

  it('una función propia con un campo de nombre parecido sí pasa', async () => {
    respuesta = () => json({ responseId: 'g2', usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } });
    const r = await gen({ contents: [], tools: [{ functionDeclarations: [{ name: 'f', parameters: { type: 'object', properties: { code_execution: { type: 'string' } } } }] }] });
    expect(r.statusCode).toBe(200);
  });

  it('la ruta compatible con OpenAI cortada antes del uso registra una estimación', async () => {
    const enc = new TextEncoder();
    respuesta = () =>
      new Response(trozos([enc.encode(`data: ${JSON.stringify({ id: 'oa1', choices: [{ delta: { content: 'y'.repeat(80) } }] })}\n\n`)], true), { status: 200 });
    const r = await app.inject({
      method: 'POST',
      url: '/gw/v1beta/openai/chat/completions',
      payload: { model: 'gemini-2.5-flash', stream: true, messages: [{ role: 'user', content: 'z'.repeat(40) }] },
      headers: { authorization: `Bearer ${k.secret}` },
    });
    expect(r.statusCode).toBe(200);
    const [row] = uso('gemini-2.5-flash', cuenta.id);
    expect(row.estimated_requests).toBe(1);
    expect(row.tokens_out).toBeGreaterThanOrEqual(15 + 20);
  });

  it('por catálogo sin suscripción a los medidores falla cerrado', async () => {
    const sinCatalogo = createWorkspaceRow('Catálogo sin productos');
    updateWorkspaceAi(sinCatalogo.id, { ai_enabled: 1, ai_billing_mode: 'catalog' });
    const kk = nuevaClave(sinCatalogo.id);
    const r = await app.inject({ method: 'POST', url: '/gw/v1beta/models/gemini-2.5-flash:generateContent', payload: { contents: [] }, headers: { 'x-goog-api-key': kk.secret } });
    expect(r.statusCode).toBe(402);
    expect(llamadas).toHaveLength(0);
  });
});

describe('factura del ciclo', () => {
  it('una línea por modelo `cost_plus` y sin doble cobro con el catálogo', async () => {
    const cuenta = createWorkspaceRow('Factura mixta', { billing_day: 1 });
    const haceUnMes = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1).getTime();
    updateWorkspace(cuenta.id, { last_billed_period_end: haceUnMes });
    updateWorkspaceAi(cuenta.id, { ai_enabled: 1, ai_billing_mode: 'catalog' });
    // Catálogo: 1 céntimo por cada 1000 tokens de cada medidor.
    for (const meter of ['ai_tokens_in', 'ai_tokens_cache_in', 'ai_tokens_out'] as const) {
      const p = createProduct({ name: `IA ${meter}`, billing_model: 'metered', price_cents: 1, unit_size: 1000, meter, currency: 'EUR', category: 'ia' });
      createSubscription({ workspace_id: cuenta.id, product_id: p.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'monthly', status: 'active', anchor_day: 1, started_at: haceUnMes, cancelled_at: null });
    }
    const kk = nuevaClave(cuenta.id);
    respuesta = () => json({ responseId: 'cat1', usageMetadata: { promptTokenCount: 10_000, candidatesTokenCount: 2000 } });
    const g = await app.inject({ method: 'POST', url: '/gw/v1beta/models/gemini-2.5-flash:generateContent', payload: { contents: [] }, headers: { 'x-goog-api-key': kk.secret } });
    expect(g.statusCode, g.body).toBe(200);
    // Anthropic: siempre `cost_plus` aunque la cuenta vaya por catálogo.
    for (const id of ['msg_f1', 'msg_f2']) {
      respuesta = () => json({ id, type: 'message', usage: { input_tokens: 1_000_000, output_tokens: 100_000 } });
      expect((await anthropic({ model: 'claude-sonnet-5-5', max_tokens: 10, messages: [] }, {}, kk.secret)).status).toBe(200);
    }

    const cycle = { start: haceUnMes, end: Date.now() + 3_600_000 };
    const inv = generateCycleDraft(getWorkspace(cuenta.id)!, cycle)!;
    const lines = JSON.parse(inv.lines) as InvoiceLine[];
    const ia = lines.filter((l) => l.label.startsWith('IA · '));
    expect(ia).toHaveLength(1);
    // 2 × (1M × 200 µc + 100k × 1000 µc) = 600 000 000 µc de coste; venta /0,8 = 750 céntimos.
    expect(ia[0].label).toBe('IA · claude-sonnet-5-5 (2 peticiones)');
    expect(ia[0].unitCents).toBe(750);
    // Gemini por catálogo: solo por los medidores (10 + 2 céntimos), nunca como línea por modelo.
    expect(lines.some((l) => l.label.includes('gemini'))).toBe(false);
    const medidos = lines.filter((l) => l.label.startsWith('IA ai_tokens'));
    expect(medidos.reduce((s, l) => s + Math.round(l.qty * l.unitCents), 0)).toBe(12);
    // Regenerar el borrador del mismo ciclo da lo mismo: se lee de lo medido.
    const otra = JSON.parse(generateCycleDraft(getWorkspace(cuenta.id)!, cycle)!.lines) as InvoiceLine[];
    expect(otra.filter((l) => l.label.startsWith('IA · '))).toEqual(ia);

    const resumen = aiUsageSummary(cuenta.id, haceUnMes, Date.now());
    expect(resumen.byModel.find((m) => m.model === 'claude-sonnet-5-5')).toMatchObject({ billing: 'cost_plus', requests: 2, costCents: 600, saleCents: 750 });
    expect(resumen.byModel.find((m) => m.model === 'gemini-2.5-flash')).toMatchObject({ billing: 'catalog', requests: 1, saleCents: 12 });
  });

  it('las rutas de consumo devuelven la forma del contrato', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/ai/usage?from=0', headers: { cookie: adminCookie, ...SO } });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ from: 0, currency: 'EUR' });
    expect(Array.isArray(body.byWorkspace)).toBe(true);
    const r2 = await app.inject({ method: 'GET', url: `/api/workspaces/${ws.id}/ai/usage?from=0`, headers: { cookie: adminCookie, ...SO } });
    expect(r2.statusCode).toBe(200);
    expect(r2.json().byWorkspace).toBeUndefined();
    expect(r2.json().totals.requests).toBeGreaterThan(0);
  });
});

describe('cargar tarifas de Anthropic', () => {
  it('sin tipo de cambio responde con un mensaje claro, no con el error en crudo', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/ai/gateway/prices/anthropic/load',
      payload: {},
      headers: { cookie: adminCookie, ...SO },
    });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('tipo de cambio');
    expect(r.json().error).not.toMatch(/Expected|nan/i);
  });
});
