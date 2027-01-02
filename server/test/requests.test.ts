/**
 * Solicitudes: límites de `meta`, idempotencia por `externalId` y la API de
 * administración (lista, cambio de estado, presupuesto desde la solicitud).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createProduct, createSubscription, createUser, createWorkspaceRow, initDb, insertApiToken, updateProduct } from '../src/db';
import { PRODUCTO_SOPORTE_PRIORITARIO, PRODUCTO_WEB, PRODUCTO_WEB_RENOVACION } from '../src/nombrescatalogo';
import { algunaConSoportePrioritario } from '../src/soporteprioritario';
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
  it('sin correo solo entra una solicitud de llamada de la web, con un teléfono al que llamar', async () => {
    const llamada = { ...base, kind: 'other' as const, email: '', phone: '600 123 456', subject: 'Solicitud de llamada', message: 'Sin mensaje.', meta: { respuesta: 'Llamada' } };
    const { id } = createRequest(llamada);
    expect(getRequest(id)).toMatchObject({ email: '', phone: '600 123 456', kind: 'other' });
    // Sin teléfono (o con uno al que no se puede llamar), con otro tipo o de otro origen, el correo hace falta.
    for (const cambio of [{ phone: '' }, { phone: '12' }, { phone: 'llámame' }, { kind: 'quote' as const }, { source: 'admin' as const }]) {
      expect(codigo(() => createRequest({ ...llamada, ...cambio })).errors).toHaveProperty('email');
    }
    // Convertirla en presupuesto deja el correo por rellenar: se exige al enviarlo.
    const q = await call('POST', `/api/requests/${id}/quote`, {});
    expect(q.status).toBe(201);
    expect(q.json.quote.email).toBe('');
  });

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
    expect(r.json.quote.notesInternal).toBe(`Solicitud del ${new Date(getRequest(id)!.createdAt).toISOString().slice(0, 10)}:\n${base.message}`);
    const quoteId = r.json.quote.id;
    r = await call('POST', `/api/requests/${id}/quote`);
    expect(r.status).toBe(200);
    expect(r.json.created).toBe(false);
    expect(r.json.quote.id).toBe(quoteId);
  });

  it('sin nota de gestión, conserva orden y texto de solicitud y productos omitidos', async () => {
    const { id } = createRequest({ ...base, meta: { items: [JSON.stringify({ productId: 'prd_no_disponible', name: 'Producto anterior', qty: 1 })] } });
    const solicitud = getRequest(id)!;
    const q = await call('POST', `/api/requests/${id}/quote`);
    expect(q.status).toBe(201);
    expect(q.json.quote).toMatchObject({ requestId: id, status: 'draft', lines: [] });
    expect(q.json.quote.notesInternal).toBe(`Solicitud del ${new Date(solicitud.createdAt).toISOString().slice(0, 10)}:\n${solicitud.message}\n\nProductos solicitados que ya no se ofrecen: Producto anterior.`);
  });

  it('responde 404 con código estable y exige administrador', async () => {
    const r = await call('GET', '/api/requests/no-existe');
    expect(r.status).toBe(404);
    expect(r.json.code).toBe('request_not_found');
    const anon = await app.inject({ method: 'GET', url: '/api/requests' });
    expect(anon.statusCode).toBe(401);
  });
});

describe('soporte prioritario', () => {
  const soporte = { ...base, kind: 'support' as const, source: 'portal' as const };

  function cuenta(nombre: string, estado?: 'active' | 'paused' | 'cancelled'): string {
    const ws = createWorkspaceRow(nombre).id;
    if (!estado) return ws;
    const p = createProduct({ name: PRODUCTO_SOPORTE_PRIORITARIO, category: 'soporte', billing_model: 'subscription', price_cents: 900, interval: 'monthly' });
    createSubscription({
      workspace_id: ws, product_id: p.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR',
      interval: 'monthly', status: estado, anchor_day: 1, started_at: Date.now(), cancelled_at: null,
    });
    return ws;
  }
  const asunto = (workspaceId: string, extra: Partial<Parameters<typeof createRequest>[0]> = {}): string =>
    getRequest(createRequest({ ...soporte, workspaceId, subject: 'No llega el correo', ...extra }).id)!.subject;

  it('marca las peticiones de quien tiene la cuota', () => {
    const ws = cuenta('Con prioridad', 'active');
    expect(asunto(ws)).toBe('Prioritario · No llega el correo');
    expect(asunto(ws, { kind: 'quote' })).toBe('No llega el correo');
    expect(algunaConSoportePrioritario(`,${ws},`)).toBe(true);
  });

  it('no marca sin la cuota al corriente, tampoco si la marca la escribe quien envía', () => {
    for (const ws of [cuenta('Sin prioridad'), cuenta('Con impago', 'paused'), cuenta('De baja', 'cancelled')]) {
      expect(asunto(ws, { subject: 'PRIORITARIO: No llega el correo' })).toBe('No llega el correo');
      expect(algunaConSoportePrioritario(`,${ws},`)).toBe(false);
    }
  });
});

describe('borrador de la web de una página desde el formulario', () => {
  const crear = (meta: Record<string, string>) => createRequest({ ...base, meta }).id;
  const lineas = async (id: string) => {
    const r = await call('POST', `/api/requests/${id}/quote`, {});
    expect(r.status).toBe(201);
    return { lineas: r.json.quote.lines as Json[], notas: r.json.quote.notesInternal as string };
  };

  beforeAll(() => {
    createProduct({ name: PRODUCTO_WEB, category: 'web', billing_model: 'flat_one_off', interval: 'one_off', price_cents: 19900, currency: 'EUR' });
    const renovacion = createProduct({ name: PRODUCTO_WEB_RENOVACION, category: 'web', billing_model: 'subscription', interval: 'yearly', price_cents: 9480, currency: 'EUR' });
    updateProduct(renovacion.id, { first_charge_months: 12 });
    const es = createProduct({ name: 'Dominio .es', category: 'dominio', billing_model: 'subscription', interval: 'yearly', price_cents: 1200, currency: 'EUR' });
    updateProduct(es.id, { provision: JSON.stringify({ kind: 'domain', extension: 'es' }) });
  });

  it('sin dominio, la línea del dominio va en el mismo presupuesto', async () => {
    const { lineas: l, notas } = await lineas(crear({ plan: PRODUCTO_WEB, dominio: 'No, quiere un .es' }));
    expect(l.map((x) => x.label)).toEqual([PRODUCTO_WEB, 'Dominio .es', PRODUCTO_WEB_RENOVACION]);
    expect(notas).toContain('Dominio: No, quiere un .es.');
  });

  it('con dominio propio, sin esa línea; y sin plan, sin líneas pero con la respuesta a la vista', async () => {
    expect((await lineas(crear({ plan: PRODUCTO_WEB, dominio: 'Ya tiene dominio' }))).lineas).toHaveLength(2);
    const sinPlan = await lineas(crear({ dominio: 'No, quiere un .com' }));
    expect(sinPlan.lineas).toHaveLength(0);
    expect(sinPlan.notas).toContain('Dominio: No, quiere un .com.');
  });

  it('el asistente sin web en la solicitud se avisa en las notas; con web, no', async () => {
    const aviso = 'requiere una web de Nubimio';
    const solo = createRequest({ ...base, meta: { servicios: ['Asistente con IA'] } }).id;
    expect((await lineas(solo)).notas).toContain(aviso);
    const conWeb = createRequest({ ...base, meta: { servicios: ['Página web', 'Asistente con IA'] } }).id;
    expect((await lineas(conWeb)).notas).not.toContain(aviso);
  });
});
