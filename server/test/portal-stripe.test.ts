/**
 * Pago con tarjeta desde el Área de clientes: el enlace de Stripe se crea o se
 * reutiliza bajo demanda, para el presupuesto aceptado (por enlace público) y
 * para una factura emitida de la cuenta. Stripe es un doble de `fetch`.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createInvoice, createUser, createWorkspaceRow, getInvoice, getUserByEmail, initDb, insertPortalKey, listAudit, setSetting, updateInvoice } from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { QuoteRow, acceptQuote, createQuote, getQuote, quotePublicUrl, sendQuote } from '../src/quotes';
import { markInvoicePaidByStripeSession } from '../src/routes/billing';
import { urlsDeVuelta } from '../src/routes/portal';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

let app: FastifyInstance;
let portalKey = '';
let wsB: WorkspaceRow;
let ownerB: UserRow;

/** Sesiones de Checkout del doble: id → estado. */
const sesiones = new Map<string, 'open' | 'complete' | 'expired'>();
/** Parámetros de cada sesión creada, en orden. */
const creadas: URLSearchParams[] = [];

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (url === 'https://api.stripe.com/v1/checkout/sessions' && init?.method === 'POST') {
    const params = new URLSearchParams(String(init.body));
    creadas.push(params);
    const id = `cs_test_${creadas.length}`;
    sesiones.set(id, 'open');
    return json(200, { id, url: `https://checkout.stripe.com/c/pay/${id}` });
  }
  const m = /^https:\/\/api\.stripe\.com\/v1\/checkout\/sessions\/([A-Za-z0-9_]+)$/.exec(url);
  if (m) {
    const estado = sesiones.get(m[1]);
    return estado ? json(200, { id: m[1], status: estado, url: `https://checkout.stripe.com/c/pay/${m[1]}` }) : json(404, { error: { message: 'No such session' } });
  }
  return json(404, { error: { message: `sin doble para ${url}` } });
}

async function call(url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({
    method: 'POST',
    url,
    headers: { ...headers, 'content-type': 'application/json' },
    payload: JSON.stringify(body ?? {}),
  });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin JSON */
  }
  return { status: r.statusCode, json };
}

async function get(url: string, headers: Record<string, string>) {
  const r = await app.inject({ method: 'GET', url, headers });
  return { status: r.statusCode, json: r.json() as Json };
}

const portal = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${portalKey}`, ...extra });

function tokenDe(q: QuoteRow): string {
  return quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1];
}

async function presupuestoAceptado(email: string): Promise<QuoteRow> {
  const q = createQuote(
    {
      customerName: 'Cliente Tarjeta SL',
      email,
      title: 'Web corporativa',
      lines: [{ label: 'Diseño y desarrollo', qty: 1, unitCents: 12000, taxRate: 21, period: 'once' }],
    },
    'admin@test.local',
  );
  const enviado = (await sendQuote(q, { sendEmail: false }, 'admin@test.local')).quote;
  acceptQuote(
    enviado,
    { version: enviado.version, name: 'Ana García', taxId: 'B12345678', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true },
    { via: 'client_link', ip: '', ua: '', userId: null },
  );
  return getQuote(q.id)!;
}

beforeAll(async () => {
  initDb();
  createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  wsB = createWorkspaceRow('Otra cuenta');
  ownerB = createUser('dueno@b.test', hashPassword('secreto123'), 'owner', wsB.id);
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});

describe('vuelta a la web', () => {
  it('solo el origen de la URL pública, en https', () => {
    const ok = urlsDeVuelta('https://www.nubimio.test/clientes/facturas?x=1#a', null)!;
    expect(ok.successUrl).toBe('https://www.nubimio.test/clientes/facturas?x=1&pago=ok');
    expect(ok.cancelUrl).toBe('https://www.nubimio.test/clientes/facturas?x=1&pago=cancelado');
    for (const mala of [
      'https://otra.test/clientes',
      'https://www.nubimio.test.otra.test/',
      'http://www.nubimio.test/clientes',
      'https://usuario@www.nubimio.test/',
      'javascript:alert(1)',
      '//otra.test/',
      'no es una url',
    ]) {
      expect(urlsDeVuelta(mala, null), mala).toBeNull();
    }
    expect(urlsDeVuelta(undefined, 'https://www.nubimio.test/presupuesto/x')!.successUrl).toBe('https://www.nubimio.test/presupuesto/x?pago=ok');
  });
});

describe('presupuesto aceptado por enlace público', () => {
  let q: QuoteRow;
  let token = '';
  const ruta = () => `/api/portal/quotes/by-token/${token}/stripe-link`;

  it('sin Stripe configurado: 409 stripe_unavailable y cardPayment false', async () => {
    q = await presupuestoAceptado('tarjeta@nuevo.test');
    token = tokenDe(q);
    const vista = await get(`/api/portal/quotes/by-token/${token}`, portal());
    expect(vista.json.quote.payment.cardPayment).toBe(false);
    const r = await call(ruta(), portal());
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('stripe_unavailable');
    expect(getInvoice(q.deposit_invoice_id!)!.status, 'no se emite').toBe('draft');
  });

  it('una vuelta de otro origen: 400 return_url_invalid, sin llamar a Stripe', async () => {
    setSetting('stripeSecretKey', 'sk_test_x');
    const r = await call(ruta(), portal(), { vuelta: 'https://atacante.test/presupuesto' });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('return_url_invalid');
    expect(creadas).toHaveLength(0);
  });

  it('crea el enlace: emite la factura del anticipo y vuelve a la web', async () => {
    const vista = await get(`/api/portal/quotes/by-token/${token}`, portal());
    expect(vista.json.quote.payment.cardPayment).toBe(true);
    const vuelta = `https://www.nubimio.test/presupuesto/${token}`;
    const r = await call(ruta(), portal({ 'x-portal-client-ip': '203.0.113.7' }), { vuelta });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
    const inv = getInvoice(q.deposit_invoice_id!)!;
    expect(inv.status).toBe('issued');
    expect(inv.number).toBeTruthy();
    expect(inv.stripe_session_id).toBe('cs_test_1');
    const params = creadas[0];
    expect(params.get('success_url')).toBe(`${vuelta}?pago=ok`);
    expect(params.get('cancel_url')).toBe(`${vuelta}?pago=cancelado`);
    expect(params.get('metadata[invoiceId]')).toBe(inv.id);
    expect(Number(params.get('line_items[0][price_data][unit_amount]'))).toBe(inv.total_cents);
    const auditoria = listAudit({ action: 'portal_invoice_stripe_link' });
    expect(auditoria.some((a) => a.target_id === inv.id)).toBe(true);
  });

  it('con la sesión abierta se reutiliza; caducada, se crea otra', async () => {
    let r = await call(ruta(), portal());
    expect(r.json.url).toBe('https://checkout.stripe.com/c/pay/cs_test_1');
    expect(creadas).toHaveLength(1);
    sesiones.set('cs_test_1', 'expired');
    r = await call(ruta(), portal());
    expect(r.status).toBe(200);
    expect(r.json.url).toBe('https://checkout.stripe.com/c/pay/cs_test_2');
    expect(listAudit({ action: 'portal_invoice_stripe_link_expired' })).toHaveLength(1);
    // Sin vuelta, la página del presupuesto en la web.
    expect(creadas[1].get('success_url')).toBe(`https://www.nubimio.test/presupuesto/${token}?pago=ok`);
  });

  it('desde la cuenta: la factura del anticipo es suya; otra cuenta no la ve', async () => {
    const owner = getUserByEmail('tarjeta@nuevo.test')!;
    const ws = getQuote(q.id)!.workspace_id!;
    const invId = q.deposit_invoice_id!;
    const propio = await call(`/api/portal/accounts/${ws}/invoices/${invId}/stripe-link`, portal({ 'x-portal-user': owner.id }));
    expect(propio.status, JSON.stringify(propio.json)).toBe(200);
    expect(propio.json.url).toBe('https://checkout.stripe.com/c/pay/cs_test_2');
    const resumen = await get(`/api/portal/accounts/${ws}/overview`, portal({ 'x-portal-user': owner.id }));
    expect(resumen.json.invoices.find((i: Json) => i.id === invId).cardPayment).toBe(true);

    const ajena = await call(`/api/portal/accounts/${wsB.id}/invoices/${invId}/stripe-link`, portal({ 'x-portal-user': ownerB.id }));
    expect(ajena.status).toBe(404);
    expect(ajena.json.code).toBe('invoice_not_found');
    const sinSerSuya = await call(`/api/portal/accounts/${ws}/invoices/${invId}/stripe-link`, portal({ 'x-portal-user': ownerB.id }));
    expect(sinSerSuya.status).toBe(403);
  });

  it('cobrada por el webhook: ya no hay nada que pagar', async () => {
    const inv = getInvoice(q.deposit_invoice_id!)!;
    expect(markInvoicePaidByStripeSession({ id: 'cs_test_2', metadata: { invoiceId: inv.id }, amount_total: inv.total_cents, currency: 'eur' }).result).toBe('pagada');
    const r = await call(ruta(), portal());
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('nothing_to_pay');
    const owner = getUserByEmail('tarjeta@nuevo.test')!;
    const ws = getQuote(q.id)!.workspace_id!;
    const cuenta = await call(`/api/portal/accounts/${ws}/invoices/${inv.id}/stripe-link`, portal({ 'x-portal-user': owner.id }));
    expect(cuenta.status).toBe(409);
    expect(cuenta.json.code).toBe('invoice_not_open');
  });
});

describe('facturas de la cuenta', () => {
  const base = { period_start: 0, period_end: 0, currency: 'EUR', subtotal_cents: 3000, tax_cents: 0, tax_rate: 0, total_cents: 3000, lines: '[]' };

  it('un borrador no existe para el cliente: 404 y no se emite', async () => {
    const borrador = createInvoice({ ...base, workspace_id: wsB.id, status: 'draft' });
    const r = await call(`/api/portal/accounts/${wsB.id}/invoices/${borrador.id}/stripe-link`, portal({ 'x-portal-user': ownerB.id }));
    expect(r.status).toBe(404);
    expect(getInvoice(borrador.id)!.status).toBe('draft');
  });

  it('una factura emitida (la renovación anual) se paga; vuelve a la vuelta pedida', async () => {
    const emitida = createInvoice({ ...base, workspace_id: wsB.id, status: 'issued', number: 'FRA-2026-0099', issued_at: Date.now() });
    const antes = creadas.length;
    const r = await call(`/api/portal/accounts/${wsB.id}/invoices/${emitida.id}/stripe-link`, portal({ 'x-portal-user': ownerB.id }), {
      vuelta: 'https://www.nubimio.test/clientes/facturas',
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(creadas).toHaveLength(antes + 1);
    expect(creadas[antes].get('success_url')).toBe('https://www.nubimio.test/clientes/facturas?pago=ok');
    // Anulada: 409.
    updateInvoice(emitida.id, { status: 'void' });
    const anulada = await call(`/api/portal/accounts/${wsB.id}/invoices/${emitida.id}/stripe-link`, portal({ 'x-portal-user': ownerB.id }));
    expect(anulada.status).toBe(409);
    expect(anulada.json.code).toBe('invoice_not_open');
  });

  it('una vuelta demasiado larga: 400 validation', async () => {
    const emitida = createInvoice({ ...base, workspace_id: wsB.id, status: 'issued', number: 'FRA-2026-0100', issued_at: Date.now() });
    const r = await call(`/api/portal/accounts/${wsB.id}/invoices/${emitida.id}/stripe-link`, portal({ 'x-portal-user': ownerB.id }), {
      vuelta: `https://www.nubimio.test/${'a'.repeat(2100)}`,
    });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('validation');
  });
});

describe('límite de peticiones', () => {
  it('más de 10 por minuto sobre el mismo presupuesto: 429 rate_limited', async () => {
    const ruta = `/api/portal/quotes/by-token/${'B'.repeat(43)}/stripe-link`;
    for (let i = 0; i < 10; i++) {
      const r = await call(ruta, portal());
      expect(r.status).toBe(404);
    }
    const r = await call(ruta, portal());
    expect(r.status).toBe(429);
    expect(r.json.code).toBe('rate_limited');
  });
});
