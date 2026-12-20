import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAllowedModels, PROXY_KEY_PREFIX, setAllowedModels, setAnthropicApiKey, setGeminiApiKey, setOpenAIApiKey } from '../src/aigateway';
import { setPricesConfig } from '../src/aiprices';
import { buildApp } from '../src/app';
import { hashApiToken, signToken } from '../src/auth';
import {
  aiUsageAggregate, closeDb, createUser, createWorkspaceApiKey, createWorkspaceRow, getModelPrice, getWorkspace, initDb, setModelPrice, updateWorkspaceAi,
} from '../src/db';
import { OPENAI_LIST_USD } from '../src/openaiprices';
import type { WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

/**
 * Gateway de IA con OpenAI: Chat Completions y Responses con y sin streaming,
 * velocidad estándar forzada, validación que falla cerrada, medición exacta
 * (caché leída, escrituras de 30 min y 12 h, tramo largo), errores en la forma
 * de OpenAI y los modelos de Gemini por la misma raíz. El proveedor se simula
 * con `fetch`.
 */

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SO = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let adminCookie = '';

type Llamada = { url: string; headers: Record<string, string>; body: Json };
let llamadas: Llamada[] = [];
let respuesta: () => Response = () => new Response('{}');

function json(body: Json, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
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

/** Flujo SSE de Responses (`event:` + `data:`) o de Chat Completions (solo `data:` y `[DONE]`). */
function sse(events: Json[], opts: { cortar?: boolean; chat?: boolean } = {}): Response {
  const text = events.map((e) => (opts.chat ? `data: ${JSON.stringify(e)}\n\n` : `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)).join('') + (opts.chat && !opts.cortar ? 'data: [DONE]\n\n' : '');
  return new Response(trozos([new TextEncoder().encode(text)], !!opts.cortar), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** Cuenta con la IA activada y una clave `skai_` propia: cada prueba mide en la suya. */
function cuentaNueva(nombre = 'Cuenta con OpenAI'): { ws: WorkspaceRow; clave: string } {
  const ws = createWorkspaceRow(nombre);
  updateWorkspaceAi(ws.id, { ai_enabled: 1 });
  const clave = `${PROXY_KEY_PREFIX}${randomToken(24)}`;
  createWorkspaceApiKey({ workspace_id: ws.id, name: 'pruebas', key_hash: hashApiToken(clave), prefix: clave.slice(0, 13) });
  return { ws: getWorkspace(ws.id)!, clave };
}

async function llamar(path: 'responses' | 'chat/completions', body: Json, clave: string) {
  const r = await app.inject({
    method: 'POST',
    url: `/gw/openai/v1/${path}`,
    payload: JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${clave}` },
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
const uso = (ws: WorkspaceRow, model: string) => aiUsageAggregate(ws.id, 0, Number.MAX_SAFE_INTEGER).filter((r) => r.model === model);

// Con 1 USD = 1 EUR, 1 USD por millón de tokens son 100 micro-céntimos por token.
const SOL = OPENAI_LIST_USD['gpt-6.2-sol'];
const porToken = (usd: number) => usd * 100;

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  adminCookie = `skyway_token=${signToken(admin.id)}`;
  app = buildApp();
  await app.ready();

  // La clave del operador se guarda por la configuración del gateway, como en el panel.
  const cfg = await app.inject({ method: 'PUT', url: '/api/ai/gateway/config', payload: { openaiApiKey: 'sk-operador-openai' }, headers: { cookie: adminCookie, ...SO } });
  expect(cfg.statusCode, cfg.body).toBe(200);
  expect(cfg.json()).toMatchObject({ hasOpenaiKey: true });
  expect(cfg.json().providers.find((p: Json) => p.id === 'openai')).toMatchObject({ label: 'OpenAI', hasKey: true, baseUrl: 'https://api.openai.com' });
  expect(cfg.body).not.toContain('sk-operador-openai');

  // «Permitir» con la tarifa del catálogo (sin salida a internet) y un cambio escrito a mano.
  setAllowedModels(['claude-sonnet-5-5']);
  setPricesConfig({ currency: 'EUR', fxRate: 1, defaultMarginPct: 20 });
  const r = await app.inject({ method: 'POST', url: '/api/ai/gateway/prices/allow', payload: { models: ['gpt-6.2-sol', 'gpt-5.5'] }, headers: { cookie: adminCookie, ...SO } });
  expect(r.statusCode, r.body).toBe(200);
  expect(getModelPrice('gpt-6.2-sol')).toMatchObject({ provider: 'openai', margin_pct: 20, cost_micros_in: porToken(SOL.in) * 1e6 });
});

beforeEach(() => {
  llamadas = [];
  respuesta = () => new Response('{}');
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

describe('Responses sin streaming', () => {
  // 1000 de entrada sin caché, 2000 leídos de caché y 700 escritos (500 a 30 min y 200 a 12 h).
  const USO = {
    input_tokens: 3700,
    input_tokens_details: { cached_tokens: 2000, cache_write_tokens: 700, cache_write_tokens_details: { ttl_30m_tokens: 500, ttl_12h_tokens: 200 } },
    output_tokens: 500,
    output_tokens_details: { reasoning_tokens: 120 },
    total_tokens: 4200,
  };
  const COSTE = 1000 * porToken(SOL.in) + 2000 * porToken(SOL.cache) + 500 * porToken(SOL.cacheWrite5m!) + 200 * porToken(SOL.cacheWrite1h!) + 500 * porToken(SOL.out);

  it('reenvía con la clave del operador, a velocidad estándar, y registra coste y venta exactos', async () => {
    const { ws, clave } = cuentaNueva();
    respuesta = () => json({ id: 'resp_1', object: 'response', status: 'completed', output: [], usage: USO });
    const r = await llamar('responses', { model: 'gpt-6.2-sol', input: 'hola', service_tier: 'auto' }, clave);
    expect(r.status, r.body).toBe(200);
    expect(r.json.id).toBe('resp_1');
    expect(llamadas).toHaveLength(1);
    expect(llamadas[0].url).toBe('https://api.openai.com/v1/responses');
    expect(llamadas[0].headers.Authorization).toBe('Bearer sk-operador-openai');
    // `auto` sería la velocidad del proyecto del operador: siempre se envía la estándar.
    expect(llamadas[0].body).toMatchObject({ model: 'gpt-6.2-sol', input: 'hola', service_tier: 'default' });
    expect(JSON.stringify(llamadas[0])).not.toContain(clave);

    expect(COSTE).toBe(945_000);
    const [row] = uso(ws, 'gpt-6.2-sol');
    expect(row).toMatchObject({
      provider: 'openai', billing: 'cost_plus', currency: 'EUR', requests: 1,
      tokens_in: 1000, tokens_cache_read: 2000, tokens_cache_write: 700, tokens_out: 500,
      cost_micros: COSTE, sale_micros: Math.round(COSTE / 0.8),
    });

    // Repetir el mismo id de respuesta no lo cobra dos veces.
    await llamar('responses', { model: 'gpt-6.2-sol', input: 'hola' }, clave);
    expect(uso(ws, 'gpt-6.2-sol')[0]).toMatchObject({ requests: 1, cost_micros: COSTE });
  });

  it('por encima del umbral de entrada cobra la petición entera a la tarifa larga', async () => {
    const { ws, clave } = cuentaNueva();
    respuesta = () => json({ id: 'resp_largo', usage: { input_tokens: 300_000, input_tokens_details: { cached_tokens: 100_000 }, output_tokens: 1000 } });
    const r = await llamar('responses', { model: 'gpt-6.2-sol', input: 'x' }, clave);
    expect(r.status).toBe(200);
    const largo = SOL.long!;
    expect(largo.threshold).toBe(272_000);
    expect(uso(ws, 'gpt-6.2-sol')[0]).toMatchObject({
      tokens_in: 200_000, tokens_cache_read: 100_000, tokens_out: 1000,
      cost_micros: 200_000 * porToken(largo.in) + 100_000 * porToken(largo.cache) + 1000 * porToken(largo.out),
    });
  });

  it('un modelo que no cobra la escritura de caché aparte la cobra como entrada', async () => {
    const { ws, clave } = cuentaNueva();
    respuesta = () => json({ id: 'resp_55', usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 400 }, output_tokens: 10 } });
    await llamar('responses', { model: 'gpt-5.5', input: 'x' }, clave);
    const p = OPENAI_LIST_USD['gpt-5.5'];
    expect(uso(ws, 'gpt-5.5')[0]).toMatchObject({ tokens_in: 600, tokens_cache_write: 400, cost_micros: 1000 * porToken(p.in) + 10 * porToken(p.out) });
  });

  it('un error de OpenAI se devuelve tal cual y no se cobra', async () => {
    const { ws, clave } = cuentaNueva();
    respuesta = () => json({ error: { message: 'Rate limit reached', type: 'rate_limit_error', param: null, code: 'rate_limit_exceeded' } }, 429);
    const r = await llamar('responses', { model: 'gpt-6.2-sol', input: 'x' }, clave);
    expect(r.status).toBe(429);
    expect(r.json.error.code).toBe('rate_limit_exceeded');
    expect(uso(ws, 'gpt-6.2-sol')).toEqual([]);
  });
});

describe('Chat Completions sin streaming', () => {
  it('mide `prompt_tokens` y `completion_tokens` descontando la caché', async () => {
    const { ws, clave } = cuentaNueva();
    respuesta = () =>
      json({
        id: 'chatcmpl_1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'hola' } }],
        usage: { prompt_tokens: 1500, completion_tokens: 100, total_tokens: 1600, prompt_tokens_details: { cached_tokens: 500, cache_write_tokens: 200 } },
      });
    const r = await llamar('chat/completions', { model: 'gpt-6.2-sol', messages: [{ role: 'user', content: 'hola' }], tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] }, clave);
    expect(r.status, r.body).toBe(200);
    expect(llamadas[0].url).toBe('https://api.openai.com/v1/chat/completions');
    expect(llamadas[0].body).toMatchObject({ service_tier: 'default' });
    expect(llamadas[0].body.stream_options).toBeUndefined();
    // Sin desglose, lo escrito en caché se cobra como de 30 min.
    expect(uso(ws, 'gpt-6.2-sol')[0]).toMatchObject({
      provider: 'openai', tokens_in: 800, tokens_cache_read: 500, tokens_cache_write: 200, tokens_out: 100,
      cost_micros: 800 * porToken(SOL.in) + 500 * porToken(SOL.cache) + 200 * porToken(SOL.cacheWrite5m!) + 100 * porToken(SOL.out),
    });
  });
});

describe('streaming', () => {
  it('Chat Completions: pide el uso al proveedor y lo cobra al llegar en el último trozo', async () => {
    const { ws, clave } = cuentaNueva();
    respuesta = () =>
      sse(
        [
          { id: 'chatcmpl_s1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'ho' } }] },
          { id: 'chatcmpl_s1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'la' }, finish_reason: 'stop' }] },
          { id: 'chatcmpl_s1', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 40, completion_tokens: 8 } },
        ],
        { chat: true },
      );
    const r = await llamar('chat/completions', { model: 'gpt-6.2-sol', stream: true, stream_options: { include_usage: false }, messages: [{ role: 'user', content: 'hola' }] }, clave);
    expect(r.status).toBe(200);
    // El flujo llega intacto al cliente.
    expect(r.body).toContain('"content":"ho"');
    expect(r.body).toContain('data: [DONE]');
    expect(llamadas[0].body.stream_options).toEqual({ include_usage: true });
    expect(uso(ws, 'gpt-6.2-sol')[0]).toMatchObject({ requests: 1, estimated_requests: 0, tokens_in: 40, tokens_out: 8, cost_micros: 40 * porToken(SOL.in) + 8 * porToken(SOL.out) });
  });

  it('Responses: cobra el uso de `response.completed`', async () => {
    const { ws, clave } = cuentaNueva();
    respuesta = () =>
      sse([
        { type: 'response.created', response: { id: 'resp_s1', status: 'in_progress' } },
        { type: 'response.output_text.delta', delta: 'hola' },
        { type: 'response.completed', response: { id: 'resp_s1', status: 'completed', usage: { input_tokens: 90, input_tokens_details: { cached_tokens: 30 }, output_tokens: 12 } } },
      ]);
    const r = await llamar('responses', { model: 'gpt-6.2-sol', stream: true, input: 'hola' }, clave);
    expect(r.status).toBe(200);
    expect(r.body).toContain('event: response.completed');
    expect(llamadas[0].body.stream_options).toBeUndefined();
    expect(uso(ws, 'gpt-6.2-sol')[0]).toMatchObject({ requests: 1, estimated_requests: 0, tokens_in: 60, tokens_cache_read: 30, tokens_out: 12 });
  });

  it('un flujo cortado antes del uso registra una estimación', async () => {
    const { ws, clave } = cuentaNueva();
    respuesta = () =>
      sse([{ type: 'response.created', response: { id: 'resp_corte' } }, { type: 'response.output_text.delta', delta: 'y'.repeat(80) }], { cortar: true });
    const r = await llamar('responses', { model: 'gpt-6.2-sol', stream: true, input: 'z'.repeat(40), instructions: 'w'.repeat(40) }, clave);
    expect(r.status).toBe(200);
    const [row] = uso(ws, 'gpt-6.2-sol');
    expect(row.estimated_requests).toBe(1);
    expect(row.tokens_in).toBeGreaterThanOrEqual(20);
    expect(row.tokens_out).toBeGreaterThanOrEqual(20);

    // En Chat Completions, igual.
    const otra = cuentaNueva();
    respuesta = () => sse([{ id: 'chatcmpl_corte', choices: [{ delta: { content: 'y'.repeat(80) } }] }], { chat: true, cortar: true });
    await llamar('chat/completions', { model: 'gpt-6.2-sol', stream: true, messages: [{ role: 'user', content: 'z'.repeat(40) }] }, otra.clave);
    expect(uso(otra.ws, 'gpt-6.2-sol')[0]).toMatchObject({ estimated_requests: 1 });
  });

  it('una respuesta que falla sin uso no se cobra', async () => {
    const { ws, clave } = cuentaNueva();
    respuesta = () =>
      sse([
        { type: 'response.created', response: { id: 'resp_falla' } },
        { type: 'response.failed', response: { id: 'resp_falla', status: 'failed', error: { code: 'server_error', message: 'fallo' } } },
      ]);
    const r = await llamar('responses', { model: 'gpt-6.2-sol', stream: true, input: 'hola' }, clave);
    expect(r.status).toBe(200);
    expect(uso(ws, 'gpt-6.2-sol')).toEqual([]);
  });

  it('un error antes de empezar el flujo se devuelve con su estado', async () => {
    const { clave } = cuentaNueva();
    respuesta = () => json({ error: { message: 'Invalid value', type: 'invalid_request_error', param: 'input', code: null } }, 400);
    const r = await llamar('responses', { model: 'gpt-6.2-sol', stream: true, input: 'hola' }, clave);
    expect(r.status).toBe(400);
    expect(r.json.error.param).toBe('input');
  });
});

describe('validación que falla cerrada', () => {
  let clave = '';
  beforeAll(() => {
    ({ clave } = cuentaNueva());
  });

  it('rechaza lo que cambia el precio sin que el uso lo refleje, con el error en la forma de OpenAI', async () => {
    const base = { model: 'gpt-6.2-sol', input: 'hola' };
    const casos: Json[] = [
      { ...base, service_tier: 'flex' },
      { ...base, service_tier: 'priority' },
      { ...base, service_tier: 'fast' },
      { ...base, background: true },
      { ...base, background_options: { completion_window: '24h' } },
      { ...base, prompt: { id: 'pmpt_1' } },
      { ...base, conversation: 'conv_1' },
      { ...base, tools: [{ type: 'web_search' }] },
      { ...base, tools: [{ type: 'file_search', vector_store_ids: ['vs_1'] }] },
      { ...base, tools: [{ type: 'code_interpreter', container: { type: 'auto' } }] },
      { ...base, tools: [{ type: 'image_generation' }] },
      { ...base, tools: [{ type: 'mcp', server_label: 'x', server_url: 'https://mcp.test' }] },
      { ...base, tools: [{ type: 'shell', environment: { type: 'container_auto' } }] },
      { ...base, tools: [{ type: 'tool_search' }] },
      { ...base, tools: [{ type: 'namespace', name: 'n', tools: [{ type: 'function', name: 'f' }, { type: 'web_search' }] }] },
      { ...base, tools: 'web_search' },
    ];
    for (const body of casos) {
      const r = await llamar('responses', body, clave);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.error).toMatchObject({ type: 'invalid_request_error', param: null, code: null });
      expect(typeof r.json.error.message).toBe('string');
    }
    const chat = { model: 'gpt-6.2-sol', messages: [] };
    for (const body of [
      { ...chat, web_search_options: {} },
      { ...chat, audio: { voice: 'alloy', format: 'wav' } },
      { ...chat, modalities: ['text', 'audio'] },
      { ...chat, service_tier: 'scale' },
      { ...chat, tools: [{ type: 'web_search' }] },
      { messages: [] },
    ]) {
      const r = await llamar('chat/completions', body, clave);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.json.error.type).toBe('invalid_request_error');
    }
    expect((await llamar('responses', [] as Json, clave)).status).toBe(400);
    expect(llamadas).toHaveLength(0);
  });

  it('las herramientas que ejecuta el cliente sí pasan', async () => {
    respuesta = () => json({ id: `resp_${randomToken(6)}`, usage: { input_tokens: 1, output_tokens: 1 } });
    const tools = [
      { type: 'function', name: 'f', parameters: { type: 'object', properties: { web_search: { type: 'string' } } } },
      { type: 'custom', name: 'c' },
      { type: 'apply_patch' },
      { type: 'shell', environment: { type: 'local' } },
      { type: 'tool_search', execution: 'client' },
      { type: 'namespace', name: 'n', tools: [{ type: 'function', name: 'g' }] },
    ];
    const r = await llamar('responses', { model: 'gpt-6.2-sol', input: 'hola', tools, service_tier: 'default', background: false, modalities: undefined }, clave);
    expect(r.status, r.body).toBe(200);
    expect(llamadas[0].body.tools).toHaveLength(tools.length);
  });
});

describe('acceso y modelos', () => {
  it('sin clave, o con una que no es `skai_`, responde 401 en la forma de OpenAI', async () => {
    for (const authorization of ['', 'Bearer sk-de-otro-sitio', `Bearer ${PROXY_KEY_PREFIX}inventada`]) {
      const r = await app.inject({ method: 'POST', url: '/gw/openai/v1/responses', payload: { model: 'gpt-6.2-sol', input: 'x' }, headers: authorization ? { authorization } : {} });
      expect(r.statusCode).toBe(401);
      expect(r.json().error).toMatchObject({ type: 'authentication_error', code: 'invalid_api_key' });
    }
    expect(llamadas).toHaveLength(0);
  });

  it('un modelo no permitido, sin precio o de otro proveedor no se envía', async () => {
    const { clave } = cuentaNueva();
    const noPermitido = await llamar('responses', { model: 'gpt-6.3-astra', input: 'x' }, clave);
    expect(noPermitido.status).toBe(403);
    expect(noPermitido.json.error).toMatchObject({ type: 'permission_error' });

    setAllowedModels([...getAllowedModels(), 'gpt-sin-precio-9']);
    const sinPrecio = await llamar('responses', { model: 'gpt-sin-precio-9', input: 'x' }, clave);
    expect(sinPrecio.status).toBe(402);
    expect(sinPrecio.json.error).toMatchObject({ type: 'insufficient_quota', code: 'insufficient_quota' });

    // Responses es solo de OpenAI: un modelo de Anthropic o de Gemini no entra por ahí.
    for (const model of ['claude-sonnet-5-5', 'gemini-2.5-flash']) {
      setAllowedModels([...new Set([...getAllowedModels(), model])]);
      const r = await llamar('responses', { model, input: 'x' }, clave);
      expect(r.status, model).toBe(400);
      expect(r.json.error.message).toContain('otro proveedor');
    }
    expect(llamadas).toHaveLength(0);
  });

  it('una cuenta sin la IA activada no pasa', async () => {
    const { ws, clave } = cuentaNueva('Cuenta sin IA');
    updateWorkspaceAi(ws.id, { ai_enabled: 0 });
    const r = await llamar('responses', { model: 'gpt-6.2-sol', input: 'x' }, clave);
    expect(r.status).toBe(403);
    expect(llamadas).toHaveLength(0);
  });

  it('un modelo de Gemini entra por Chat Completions de la misma raíz y se cobra como Gemini', async () => {
    setGeminiApiKey('clave-google-operador');
    setAllowedModels([...new Set([...getAllowedModels(), 'gemini-2.5-flash'])]);
    setModelPrice({ model: 'gemini-2.5-flash', cost_micros_in: 30e6, cost_micros_cache: 3e6, cost_micros_out: 250e6, margin_pct: 0, currency: 'EUR' });
    const { ws, clave } = cuentaNueva('Gemini por la raíz de OpenAI');
    updateWorkspaceAi(ws.id, { ai_billing_mode: 'cost_plus' });
    respuesta = () => json({ id: 'gem_1', choices: [{ message: { role: 'assistant', content: 'hola' } }], usage: { prompt_tokens: 100, completion_tokens: 10 } });
    const r = await llamar('chat/completions', { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hola' }] }, clave);
    expect(r.status, r.body).toBe(200);
    expect(llamadas[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
    expect(llamadas[0].headers.Authorization).toBe('Bearer clave-google-operador');
    // La velocidad de OpenAI no se envía a Google.
    expect(llamadas[0].body.service_tier).toBeUndefined();
    expect(uso(ws, 'gemini-2.5-flash')[0]).toMatchObject({ provider: 'gemini', tokens_in: 100, tokens_out: 10, cost_micros: 100 * 30 + 10 * 250 });

    // Su error también sale en la forma de OpenAI por esta raíz.
    const mal = await llamar('chat/completions', { model: 'gemini-2.5-flash', messages: [], web_search_options: {} }, clave);
    expect(mal.status).toBe(400);
    expect(mal.json.error).toMatchObject({ type: 'invalid_request_error', param: null });
  });

  it('la lista de modelos es propia: los de OpenAI con precio y los de Gemini permitidos', async () => {
    setAnthropicApiKey('sk-ant-operador');
    const { clave } = cuentaNueva();
    const headers = { authorization: `Bearer ${clave}` };
    const lista = await app.inject({ method: 'GET', url: '/gw/openai/v1/models', headers });
    expect(lista.statusCode).toBe(200);
    expect(lista.json().object).toBe('list');
    const ids = new Map<string, Json>(lista.json().data.map((m: Json) => [m.id, m]));
    expect(ids.get('gpt-6.2-sol')).toMatchObject({ object: 'model', owned_by: 'openai' });
    expect(ids.get('gemini-2.5-flash')).toMatchObject({ object: 'model', owned_by: 'google' });
    expect(ids.has('gpt-sin-precio-9')).toBe(false);
    expect(ids.has('claude-sonnet-5-5')).toBe(false);
    expect(llamadas).toHaveLength(0);

    const uno = await app.inject({ method: 'GET', url: '/gw/openai/v1/models/gpt-6.2-sol', headers });
    expect(uno.json()).toMatchObject({ id: 'gpt-6.2-sol', object: 'model' });
    const no = await app.inject({ method: 'GET', url: '/gw/openai/v1/models/gpt-no-existe', headers });
    expect(no.statusCode).toBe(404);
    expect(no.json().error).toMatchObject({ type: 'not_found_error', param: null });
  });

  it('sin la clave de OpenAI del operador no se envía nada, y la configuración lo refleja', async () => {
    const { clave } = cuentaNueva();
    setOpenAIApiKey(null);
    try {
      const r = await llamar('responses', { model: 'gpt-6.2-sol', input: 'x' }, clave);
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.json.error.message).toContain('OpenAI');
      expect(llamadas).toHaveLength(0);
      const cfg = await app.inject({ method: 'GET', url: '/api/ai/gateway/config', headers: { cookie: adminCookie } });
      expect(cfg.json()).toMatchObject({ hasOpenaiKey: false });
    } finally {
      setOpenAIApiKey('sk-operador-openai');
    }
  });
});
