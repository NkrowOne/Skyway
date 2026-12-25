/**
 * Solicitudes: límites de `meta`, idempotencia por `externalId` y la API de
 * administración (lista, cambio de estado, presupuesto desde la solicitud).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createUser, initDb, insertApiToken, negocioRun, negocioAll } from '../src/db';
import { QuoteError } from '../src/quotes';
import { _resetRequestMailThrottle, createRequest, getRequest } from '../src/requests';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

let app: FastifyInstance;
let headers: Record<string, string>;

async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.statusCode, json: r.body ? r.json() : null };
}

const base = { kind: 'quote' as const, source: 'web_form' as const, name: 'Ana', email: 'ana@cliente.test', message: 'Quiero una web para mi negocio.' };

function codigo(fn: () => unknown): { code: string; errors?: Record<string, string> } {
  try {
    fn();
  } catch (e) {
    if (e instanceof QuoteError) return { code: e.code, errors: e.errors };
    throw e;
  }
  return { code: '' };
}

beforeAll(async () => {
  initDb();
  _resetRequestMailThrottle();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${secret}` };
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('createRequest', () => {
  it('es idempotente por externalId', () => {
    const a = createRequest({ ...base, externalId: 'form-0001-abc' });
    const b = createRequest({ ...base, externalId: 'form-0001-abc', message: 'Otro texto distinto' });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.id).toBe(a.id);
    expect(getRequest(a.id)!.message).toBe(base.message);
  });

  it('rechaza un externalId mal formado', () => {
    expect(codigo(() => createRequest({ ...base, externalId: 'corto' })).code).toBe('validation');
    expect(codigo(() => createRequest({ ...base, externalId: 'con espacios dentro' })).code).toBe('validation');
  });

  it('acota meta: 30 claves, valores de 500 caracteres y listas de 20', () => {
    const muchas = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k${i}`, 'v']));
    expect(codigo(() => createRequest({ ...base, meta: muchas })).code).toBe('validation');
    expect(codigo(() => createRequest({ ...base, meta: { largo: 'x'.repeat(501) } })).code).toBe('validation');
    expect(codigo(() => createRequest({ ...base, meta: { lista: Array.from({ length: 21 }, () => 'a') } })).code).toBe('validation');
    const ok = createRequest({ ...base, meta: { servicios: ['web', 'correo'], plazo: '1 mes' } });
    expect(getRequest(ok.id)!.meta).toEqual({ servicios: ['web', 'correo'], plazo: '1 mes' });
  });

  it('valida correo, mensaje y tamaños', () => {
    expect(codigo(() => createRequest({ ...base, email: 'no-es-correo' })).code).toBe('validation');
    expect(codigo(() => createRequest({ ...base, message: '' })).code).toBe('validation');
    expect(codigo(() => createRequest({ ...base, message: 'x'.repeat(5001) })).code).toBe('validation');
    expect(codigo(() => createRequest({ ...base, name: 'x'.repeat(121) })).code).toBe('validation');
  });
});

describe('API de solicitudes', () => {
  it('lista, cambia el estado y crea un único presupuesto desde la solicitud', async () => {
    const { id } = createRequest({ ...base, company: 'Cliente SL', subject: 'Web nueva' });
    let r = await call('GET', '/api/requests?status=new');
    expect(r.status).toBe(200);
    expect(r.json.requests.some((x: Json) => x.id === id)).toBe(true);
    expect(r.json.counts.new).toBeGreaterThan(0);
    r = await call('PATCH', `/api/requests/${id}`, { status: 'in_progress', notes: 'Llamar el lunes' });
    expect(r.status).toBe(200);
    expect(r.json.request.status).toBe('in_progress');
    r = await call('POST', `/api/requests/${id}/quote`);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.created).toBe(true);
    expect(r.json.quote.status).toBe('draft');
    expect(r.json.quote.email).toBe(base.email);
    const quoteId = r.json.quote.id;
    r = await call('POST', `/api/requests/${id}/quote`);
    expect(r.status).toBe(200);
    expect(r.json.created).toBe(false);
    expect(r.json.quote.id).toBe(quoteId);
  });

  it('recupera un enlace perdido sin duplicar y no devuelve el presupuesto de otra solicitud', async () => {
    const { id } = createRequest(base);
    const url = `/api/requests/${id}/quote`;
    const first = await call('POST', url);
    expect(first.status).toBe(201);
    negocioRun('UPDATE requests SET quote_id = NULL WHERE id = ?', id);
    const recovered = await call('POST', url);
    expect(recovered.status).toBe(200);
    expect(recovered.json.created).toBe(false);
    expect(getRequest(id)?.quoteId).toBe(first.json.quote.id);
    expect(negocioAll('SELECT id FROM quotes WHERE request_id = ?', id)).toHaveLength(1);
    const other = createRequest({ ...base, email: 'otra@example.test' });
    negocioRun('UPDATE requests SET quote_id = ? WHERE id = ?', first.json.quote.id, other.id);
    const blocked = await call('POST', `/api/requests/${other.id}/quote`);
    expect(blocked.status).toBe(409);
    expect(blocked.json.code).toBe('request_quote_conflict');
    expect(blocked.json.quote).toBeUndefined();
    expect(negocioAll('SELECT id FROM quotes WHERE request_id = ?', other.id)).toHaveLength(0);
  });

  it('responde 404 con código estable y exige administrador', async () => {
    const r = await call('GET', '/api/requests/no-existe');
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('request_not_found');
    const anon = await app.inject({ method: 'GET', url: '/api/requests' });
    expect(anon.statusCode).toBe(401);
  });
});
