/**
 * Finanzas n.º 1: datos fiscales del cliente antes de cobrar. El NIF se
 * comprueba (forma y control) antes de guardarse, la factura completa exige
 * NIF y domicilio, y una factura cobrada sin ellos aparece en «Pendiente».
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createInvoice, createUser, createWorkspaceRow, getWorkspace, initDb, insertApiToken } from '../src/db';
import { errorNifCliente } from '../src/nif';
import { listarPendientes } from '../src/pendientes';
import { hashPassword, randomToken } from '../src/util';

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT';
// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

let app: FastifyInstance;
let headers: Record<string, string>;
const DOMICILIO = 'Calle Mayor 1, 28001 Madrid';

async function call(method: Method, url: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.statusCode, json: r.json() };
}

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${secret}` };
  app = buildApp();
  await app.ready();
  const perfil = await call('PUT', '/api/billing/profile', { companyName: 'Emisor SL', taxId: 'B12345674', currency: 'EUR' });
  expect(perfil.status).toBe(200);
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('NIF del cliente al guardarlo', () => {
  it('en España exige la letra de control; fuera, basta con que exista', () => {
    expect(errorNifCliente('12345678Z', 'ES')).toBeNull();
    expect(errorNifCliente('12345678A', 'ES')).toMatch(/no es válido/);
    expect(errorNifCliente('X1234567L', null)).toBeNull();
    expect(errorNifCliente('B22222228', '')).toBeNull();
    expect(errorNifCliente('B22222222', 'ES')).toMatch(/no es válido/);
    expect(errorNifCliente('FR12345678901', 'FR')).toBeNull();
    expect(errorNifCliente('', 'ES')).toBeNull();
  });

  it('la ficha de la cuenta rechaza un NIF mal escrito y guarda uno bueno', async () => {
    const ws = createWorkspaceRow('Bar Pepe');
    const mal = await call('PATCH', `/api/workspaces/${ws.id}`, { billingTaxId: '12345678A' });
    expect(mal.status).toBe(400);
    expect(mal.json.code).toBe('invalid_tax_id');
    expect(getWorkspace(ws.id)!.billing_tax_id ?? null).toBeNull();
    // De otro país, con su país en la misma petición, no se comprueba la letra.
    const fuera = await call('PATCH', `/api/workspaces/${ws.id}`, { billingTaxId: 'PT123456789', billingCountry: 'PT' });
    expect(fuera.status).toBe(200);
    const bien = await call('PATCH', `/api/workspaces/${ws.id}`, { billingTaxId: '12345678Z', billingCountry: 'ES' });
    expect(bien.status).toBe(200);
  });

  it('el alta de un cliente en un paso tampoco lo admite mal escrito', async () => {
    const r = await call('POST', '/api/clients/onboard', { account: { name: 'Cliente Malo', taxId: 'B22222222' } });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.json)).toMatch(/no es válido/);
  });
});

describe('factura completa', () => {
  it('no se emite sin el domicilio del cliente, y sí con él', async () => {
    const ws = createWorkspaceRow('Sin domicilio');
    expect((await call('PATCH', `/api/workspaces/${ws.id}`, { billingTaxId: 'A11111119' })).status).toBe(200);
    const crear = await call('POST', `/api/workspaces/${ws.id}/invoices`, {
      lines: [{ label: 'Web', qty: 1, unitCents: 12000 }],
      taxRate: 21,
      periodStart: Date.now() - 86_400_000,
      periodEnd: Date.now(),
    });
    expect(crear.status, JSON.stringify(crear.json)).toBe(201);
    const id = crear.json.invoice.id;
    const sin = await call('PATCH', `/api/invoices/${id}`, { status: 'issued' });
    expect(sin.status).toBe(409);
    expect(sin.json.error).toMatch(/domicilio fiscal/);
    expect((await call('PATCH', `/api/workspaces/${ws.id}`, { billingAddress: DOMICILIO })).status).toBe(200);
    const con = await call('PATCH', `/api/invoices/${id}`, { status: 'issued' });
    expect(con.status, JSON.stringify(con.json)).toBe(200);
  });
});

describe('cobrada sin datos fiscales', () => {
  it('aparece en «Pendiente» como urgente, y no una simplificada', async () => {
    const ws = createWorkspaceRow('Cobro sin datos');
    const base = { workspace_id: ws.id, period_start: 0, period_end: 1, currency: 'EUR', subtotal_cents: 10000, tax_cents: 2100, tax_rate: 21, total_cents: 12100, lines: '[]' };
    const completa = createInvoice({ ...base, status: 'paid', paid_at: Date.now(), number: 'FRA-2026-0099' });
    createInvoice({ ...base, status: 'paid', paid_at: Date.now(), invoice_type: 'simplificada', number: 'FS-2026-0001' });
    const r = await listarPendientes();
    const items = r.pendientes.filter((p: Json) => p.tipo === 'factura_sin_datos_fiscales');
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe(`factura:${completa.id}:sin_datos_fiscales`);
    expect(items[0].gravedad).toBe('urgente');
  });
});
