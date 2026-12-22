/**
 * Nombre comercial del emisor (`tradeName`): encabeza facturas y presupuestos y
 * debajo, en pequeño, van el titular, el NIF y la dirección. En la factura esos
 * tres datos siguen siendo obligatorios: la marca solo se añade encima.
 */
import type { FastifyInstance } from 'fastify';
import { inflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createUser, getInvoice, initDb, insertApiToken } from '../src/db';
import { InvoicePdfData, renderInvoicePdf } from '../src/invoicepdf';
import { invoicePdf } from '../src/routes/billing';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

let app: FastifyInstance;
let headers: Record<string, string>;

async function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: unknown): Promise<{ status: number; json: Json }> {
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
  return { status: r.statusCode, json };
}

/** Texto de los flujos de contenido del PDF (descomprimidos), tal como se dibuja. */
function textoPdf(pdf: Buffer): string {
  const bruto = pdf.toString('latin1');
  const partes: string[] = [];
  const re = /stream\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(bruto))) {
    const inicio = m.index + m[0].length;
    const fin = bruto.indexOf('\nendstream', inicio);
    if (fin < 0) break;
    try {
      partes.push(inflateSync(pdf.subarray(inicio, fin)).toString('latin1'));
    } catch {
      /* un flujo que no es de contenido */
    }
    re.lastIndex = fin;
  }
  return partes.join('\n');
}

const base: InvoicePdfData = {
  number: 'FRA-2026-0001',
  invoiceType: 'normal',
  status: 'issued',
  issuedAt: Date.UTC(2026, 11, 1),
  operationDate: null,
  periodStart: Date.UTC(2026, 11, 1),
  periodEnd: Date.UTC(2026, 11, 1),
  dueAt: null,
  currency: 'EUR',
  issuer: { companyName: 'Ana Ejemplo', taxId: '00000000T', address: 'Calle Ejemplo 1\n28000 Madrid', email: 'hola@example.com', phone: '' },
  client: { name: 'Cliente Ejemplo', taxId: 'B00000000', address: null },
  lines: [{ label: 'Servicio', qty: 1, unitCents: 1000, amountCents: 1000, taxRate: 21 }],
  subtotalCents: 1000,
  taxBreakdown: [{ rate: 21, base_cents: 1000, quota_cents: 210 }],
  taxCents: 210,
  irpfRate: 0,
  irpfCents: 0,
  totalCents: 1210,
  legalMentions: null,
  notes: null,
  paymentMethod: null,
  bank: { iban: '', bic: '', bankName: '' },
  footer: '',
};

beforeAll(async () => {
  initDb();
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

describe('cabecera del PDF', () => {
  it('sin nombre comercial, como siempre: la razón social arriba y el NIF debajo', async () => {
    const t = textoPdf(await renderInvoicePdf(base));
    expect(t).toContain('(Ana Ejemplo)');
    expect(t).toContain('(NIF: 00000000T)');
    expect(t).not.toContain('Titular:');
  });

  it('con nombre comercial: la marca arriba y debajo el titular, el NIF y la dirección completos', async () => {
    const t = textoPdf(await renderInvoicePdf({ ...base, issuer: { ...base.issuer, tradeName: 'Marca Ejemplo' } }));
    expect(t).toContain('(Marca Ejemplo)');
    // «·» va en WinAnsi como \267.
    expect(t).toContain('(Titular: Ana Ejemplo \\267 NIF 00000000T \\267 Calle Ejemplo 1, 28000 Madrid)');
    expect(t).not.toContain('(NIF: 00000000T)');
    expect(t).toContain('(hola@example.com)');
  });

  it('un nombre comercial igual a la razón social no duplica la cabecera', async () => {
    const t = textoPdf(await renderInvoicePdf({ ...base, issuer: { ...base.issuer, tradeName: ' Ana Ejemplo ' } }));
    expect(t).toContain('(NIF: 00000000T)');
    expect(t).not.toContain('Titular:');
  });
});

describe('perfil y factura', () => {
  it('el perfil nace sin nombre comercial y lo guarda recortado', async () => {
    let r = await call('GET', '/api/billing/profile');
    expect(r.status).toBe(200);
    expect(r.json.profile.tradeName).toBe('');
    r = await call('PUT', '/api/billing/profile', { tradeName: '  Marca Ejemplo ', companyName: 'Ana Ejemplo', taxId: '00000000T', address: 'Calle Ejemplo 1, 28000 Madrid' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    r = await call('GET', '/api/billing/profile');
    expect(r.json.profile.tradeName).toBe('Marca Ejemplo');
    // Un PUT que no lo trae no lo borra.
    r = await call('PUT', '/api/billing/profile', { phone: '600000000' });
    expect(r.status).toBe(200);
    r = await call('GET', '/api/billing/profile');
    expect(r.json.profile.tradeName).toBe('Marca Ejemplo');
  });

  it('rechaza un nombre comercial demasiado largo', async () => {
    const r = await call('PUT', '/api/billing/profile', { tradeName: 'x'.repeat(121) });
    expect(r.status).toBe(400);
  });

  it('la factura emitida congela el nombre comercial y su PDF lo lleva encima del titular', async () => {
    let r = await call('POST', '/api/workspaces', { name: 'Cliente Ejemplo' });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const wsId = r.json.workspace.id;
    r = await call('PATCH', `/api/workspaces/${wsId}`, { billingTaxId: 'B00000000', billingAddress: 'Calle Otra 2, 28000 Madrid' });
    expect(r.status).toBe(200);
    r = await call('POST', `/api/workspaces/${wsId}/invoices`, { lines: [{ label: 'Servicio', qty: 1, unitCents: 1000, taxRate: 21 }] });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const invId = r.json.invoice.id;
    r = await call('PATCH', `/api/invoices/${invId}`, { status: 'issued' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.invoice.issuer_snapshot).toMatchObject({ tradeName: 'Marca Ejemplo', companyName: 'Ana Ejemplo', taxId: '00000000T' });

    // Cambiar la marca después no toca la factura emitida.
    r = await call('PUT', '/api/billing/profile', { tradeName: 'Otra Marca' });
    expect(r.status).toBe(200);
    const t = textoPdf(await invoicePdf(getInvoice(invId)!));
    expect(t).toContain('(Marca Ejemplo)');
    expect(t).not.toContain('Otra Marca');
    expect(t).toContain('Titular: Ana Ejemplo \\267 NIF 00000000T');
  });
});
