import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROXY_KEY_PREFIX, setAnthropicApiKey } from '../src/aigateway';
import { CLAVE_DE_CLIENTES, CUENTA_USO_INTERNO } from '../src/aiusage';
import { buildApp } from '../src/app';
import { hashApiToken, signToken } from '../src/auth';
import {
  closeDb, createUser, createWorkspaceApiKey, createWorkspaceRow, getSetting, initDb, negocioAll, negocioRun, recordAiUsageEvent, updateWorkspaceAi, updateWorkspaceApiKey,
} from '../src/db';
import { TOPE_DEFECTO_CENTS, guardarIaInterna, paradaIaInterna } from '../src/iainterna';
import { TOPE_TOTAL_DEFECTO_CENTS, estadoTopeIa, guardarTopeTotal } from '../src/topeia';
import { hashPassword, randomToken } from '../src/util';

/** Tope total de la IA: corta a todas las cuentas a la vez y no se puede quitar. */
const SO = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let cookie = '';
let propietario = '';
const claves: { secret: string; id: string }[] = [];
const cuentas: string[] = [];
const proveedor = vi.fn();

const config = (payload?: object, quien = cookie) =>
  app.inject({ method: payload ? 'PUT' : 'GET', url: '/api/ai/gateway/config', headers: { cookie: quien, ...SO }, ...(payload ? { payload } : {}) });

const pedir = (secret: string, ruta = '/gw/anthropic/v1/messages') =>
  app.inject({
    method: 'POST',
    url: ruta,
    headers: { 'x-api-key': secret, 'content-type': 'application/json' },
    payload: { model: 'claude-sonnet-5-5', max_tokens: 10, messages: [{ role: 'user', content: 'hola' }] },
  });

let n = 0;
function gasto(workspaceId: string, cents: number, extra: { provider?: 'gemini' | 'anthropic'; incluida?: boolean; ts?: number; keyId?: string } = {}): void {
  recordAiUsageEvent({
    idempotencyKey: `prueba:${n++}`, workspaceId, keyId: extra.keyId ?? null, provider: extra.provider ?? 'anthropic', model: 'claude-sonnet-5-5', billing: 'cost_plus', currency: 'EUR',
    tokensIn: 1, tokensCacheRead: 0, tokensCacheWrite5m: 0, tokensCacheWrite1h: 0, tokensOut: 1, costMicros: cents * 1e6, saleMicros: 0,
    incluida: extra.incluida ?? false, estimated: false, ts: extra.ts ?? Date.now(),
  });
}
const avisos = () => negocioAll<{ resolved_at: number | null }>("SELECT resolved_at FROM alerts WHERE type = 'ia_tope_total'");

beforeAll(async () => {
  initDb();
  cookie = `skyway_token=${signToken(createUser('admin@test.local', hashPassword('secreto123'), 'admin').id)}`;
  propietario = `skyway_token=${signToken(createUser('propietario@test.local', hashPassword('secreto123'), 'member').id)}`;
  app = buildApp();
  await app.ready();
  setAnthropicApiKey('sk-ant-operador');
  const r = await app.inject({
    method: 'POST', url: '/api/ai/gateway/prices/anthropic/load', payload: { fxRate: 1, currency: 'EUR', marginPct: 20 }, headers: { cookie, ...SO },
  });
  expect(r.statusCode, r.body).toBe(200);
  for (const nombre of ['Una', 'Otra']) {
    const ws = createWorkspaceRow(nombre);
    updateWorkspaceAi(ws.id, { ai_enabled: 1 });
    const secret = `${PROXY_KEY_PREFIX}${randomToken(24)}`;
    claves.push({ secret, id: createWorkspaceApiKey({ workspace_id: ws.id, name: 'pruebas', key_hash: hashApiToken(secret), prefix: secret.slice(0, 13) }).id });
    cuentas.push(ws.id);
  }
});

beforeEach(() => {
  negocioRun('DELETE FROM ai_usage_hourly');
  negocioRun('DELETE FROM alerts');
  guardarTopeTotal(TOPE_TOTAL_DEFECTO_CENTS);
  proveedor.mockReset().mockImplementation(async () =>
    new Response(JSON.stringify({ id: `msg_${n++}`, type: 'message', content: [], usage: { input_tokens: 10, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', proveedor);
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await app.close();
  closeDb();
});

describe('tope total de IA', () => {
  it('hay tope aunque nadie lo haya elegido o el ajuste no se entienda', () => {
    negocioRun("DELETE FROM settings WHERE key = 'ai.topeTotalCents'");
    expect(estadoTopeIa()).toEqual({ topeCents: TOPE_TOTAL_DEFECTO_CENTS, gastoCents: 0, alcanzado: false });
  });

  it('suma todas las cuentas y, al alcanzarlo, rechaza a todas sin llamar al proveedor', async () => {
    gasto(cuentas[0], 3_000);
    expect((await pedir(claves[1].secret)).statusCode).toBe(200);
    gasto(cuentas[1], 2_000, { incluida: true });
    proveedor.mockClear();
    for (const c of claves) {
      const r = await pedir(c.secret);
      expect(r.statusCode, r.body).toBe(402);
      // El cliente no ve cuánto gasta el operador ni cuál es su tope.
      expect(r.body).not.toMatch(/tope|€|5000/);
    }
    expect(proveedor).not.toHaveBeenCalled();
    expect(avisos()).toHaveLength(1);
  });

  it('una clave incluida en el servicio también se detiene', async () => {
    updateWorkspaceApiKey(claves[0].id, { incluida: 1, budget_cents_month: 1_500 });
    gasto(cuentas[1], 5_000);
    const r = await pedir(claves[0].secret);
    updateWorkspaceApiKey(claves[0].id, { incluida: 0, budget_cents_month: null });
    expect(r.statusCode).toBe(402);
    expect(proveedor).not.toHaveBeenCalled();
  });

  it('no cuenta el mes anterior ni el uso interno con clave propia, pero sí la explicación de despliegues', () => {
    const hoy = new Date();
    gasto(cuentas[0], 9_000, { ts: new Date(hoy.getFullYear(), hoy.getMonth(), 0, 12).getTime() });
    gasto(CUENTA_USO_INTERNO, 9_000);
    expect(estadoTopeIa().gastoCents).toBe(0);
    gasto(CUENTA_USO_INTERNO, 7, { provider: 'gemini' });
    expect(estadoTopeIa().gastoCents).toBe(7);
  });

  it('ampliarlo reanuda el servicio y cierra la alerta', async () => {
    gasto(cuentas[0], 5_000);
    expect((await pedir(claves[0].secret)).statusCode).toBe(402);
    const r = await config({ topeTotalCents: 6_000 });
    expect(r.json().topeTotal).toEqual({ topeCents: 6_000, gastoCents: 5_000, alcanzado: false });
    expect(avisos()[0].resolved_at).not.toBeNull();
    expect((await pedir(claves[0].secret)).statusCode).toBe(200);
  });

  it('no se puede quitar, cero detiene la IA sin avisar y un propietario no lo ve ni lo cambia', async () => {
    expect((await config({ topeTotalCents: -1 })).statusCode).toBe(400);
    expect((await config({ topeTotalCents: 0 })).statusCode).toBe(200);
    expect((await pedir(claves[0].secret)).statusCode).toBe(402);
    expect(avisos()).toHaveLength(0);
    expect((await config(undefined, propietario)).statusCode).toBe(403);
    expect((await config({ topeTotalCents: 9_000 }, propietario)).statusCode).toBe(403);
  });
});

describe('la IA interna y la de los clientes', () => {
  afterEach(() => {
    guardarIaInterna({ clave: '', compartida: false });
    setAnthropicApiKey('sk-ant-operador');
  });

  it('ningún cliente usa la clave interna, tampoco si falta la suya', async () => {
    guardarIaInterna({ clave: 'sk-ant-interna' });
    expect((await pedir(claves[0].secret)).statusCode).toBe(200);
    expect(JSON.stringify(proveedor.mock.calls)).toContain('sk-ant-operador');
    expect(JSON.stringify(proveedor.mock.calls)).not.toContain('sk-ant-interna');
    proveedor.mockClear();
    setAnthropicApiKey(null);
    expect((await pedir(claves[0].secret)).statusCode).toBeGreaterThanOrEqual(400);
    expect(proveedor).not.toHaveBeenCalled();
  });

  it('con la misma clave, el gasto de las dos suma en el tope total y corta a las dos', async () => {
    guardarIaInterna({ compartida: true });
    gasto(CUENTA_USO_INTERNO, 1_000, { keyId: CLAVE_DE_CLIENTES });
    gasto(cuentas[0], 3_999);
    expect(estadoTopeIa()).toMatchObject({ gastoCents: 4_999, alcanzado: false });
    expect(paradaIaInterna()).toBeNull();
    gasto(cuentas[1], 1);
    expect(paradaIaInterna()?.code).toBe('tope_total');
    expect((await pedir(claves[0].secret)).statusCode).toBe(402);
    // Con su propia clave, el tope total no la detiene.
    guardarIaInterna({ clave: 'sk-ant-interna' });
    expect(paradaIaInterna()).toBeNull();
  });

  it('al alcanzar su propio tope se detiene ella, no la de los clientes', async () => {
    guardarIaInterna({ compartida: true });
    gasto(CUENTA_USO_INTERNO, TOPE_DEFECTO_CENTS, { keyId: CLAVE_DE_CLIENTES });
    expect(paradaIaInterna()?.code).toBe('tope');
    expect((await pedir(claves[0].secret)).statusCode).toBe(200);
  });
});

describe('claves de los proveedores', () => {
  it('se guardan cifradas y siguen llegando al proveedor', async () => {
    const r = await config({ anthropicApiKey: 'sk-ant-nueva-de-prueba' });
    expect(r.body).not.toContain('sk-ant-nueva');
    expect(getSetting('ai.anthropicApiKey')).toMatch(/^v1\./);
    proveedor.mockClear();
    expect((await pedir(claves[0].secret)).statusCode).toBe(200);
    const llamada = proveedor.mock.calls.find(([url]) => String(url).endsWith('/v1/messages'));
    expect(llamada?.[1].headers['x-api-key']).toBe('sk-ant-nueva-de-prueba');
  });
});
