/**
 * Pago con tarjeta desde el Área de clientes: el enlace de Stripe se crea o se
 * reutiliza bajo demanda, para el presupuesto aceptado (por enlace público) y
 * para una factura emitida de la cuenta. Stripe es un doble de `fetch`.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createInvoice, createUser, createWorkspaceRow, getInvoice, getUserByEmail, initDb, insertApiToken, insertPortalKey, listAudit, setSetting, updateInvoice } from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { QuoteRow, acceptQuote, createQuote, getQuote, quotePublicUrl, saveQuoteSettings, sendQuote } from '../src/quotes';
import { issueInvoice, markInvoicePaidByStripeSession, markIssuedInvoicePaid } from '../src/routes/billing';
import { urlsDeVuelta } from '../src/routes/portal';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, hmacSha256, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

let app: FastifyInstance;
let portalKey = '';
let wsB: WorkspaceRow;
let ownerB: UserRow;
let admin: Record<string, string> = {};
let sesionAdmin: Record<string, string>;

/** Una sesión de Checkout del doble, como la devuelve Stripe al consultarla. */
interface SesionFalsa {
  status: 'open' | 'complete' | 'expired';
  payment_status: 'paid' | 'unpaid';
  /** Estado del PaymentIntent expandido (null: sin PaymentIntent). */
  pi: string | null;
  invoiceId: string;
  amount: number;
}

/** Sesiones de Checkout del doble: id → estado. */
const sesiones = new Map<string, SesionFalsa>();
/** Stripe no responde al cerrar una sesión. */
let stripeCaido = false;
/** Parámetros de cada sesión creada, en orden. */
const creadas: URLSearchParams[] = [];

/** Cambia el estado de una sesión del doble (Stripe la ha cerrado, cobrado o caducado). */
function stripeDice(id: string, cambio: Partial<SesionFalsa>): void {
  sesiones.set(id, { ...sesiones.get(id)!, ...cambio });
}

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (url === 'https://api.stripe.com/v1/checkout/sessions' && init?.method === 'POST') {
    const params = new URLSearchParams(String(init.body));
    creadas.push(params);
    const id = `cs_test_${creadas.length}`;
    sesiones.set(id, {
      status: 'open',
      payment_status: 'unpaid',
      pi: null,
      invoiceId: params.get('metadata[invoiceId]')!,
      amount: Number(params.get('line_items[0][price_data][unit_amount]')),
    });
    return json(200, { id, url: `https://checkout.stripe.com/c/pay/${id}` });
  }
  const cierre = /^https:\/\/api\.stripe\.com\/v1\/checkout\/sessions\/([A-Za-z0-9_]+)\/expire$/.exec(url);
  if (cierre) {
    if (stripeCaido) throw new Error('sin red');
    if (sesiones.get(cierre[1])?.status !== 'open') return json(400, { error: { message: 'Only open sessions can be expired' } });
    stripeDice(cierre[1], { status: 'expired' });
    return json(200, { id: cierre[1], status: 'expired' });
  }
  const m = /^https:\/\/api\.stripe\.com\/v1\/checkout\/sessions\/([A-Za-z0-9_]+)(\?expand%5B%5D=payment_intent)?$/.exec(url);
  if (m) {
    const s = sesiones.get(m[1]);
    if (!s) return json(404, { error: { message: 'No such session' } });
    return json(200, {
      id: m[1],
      status: s.status,
      payment_status: s.payment_status,
      url: s.status === 'open' ? `https://checkout.stripe.com/c/pay/${m[1]}` : null,
      amount_total: s.amount,
      currency: 'eur',
      client_reference_id: s.invoiceId,
      metadata: { invoiceId: s.invoiceId },
      // Solo se expande si se pide: sin `expand`, Stripe da el id.
      payment_intent: m[2] && s.pi ? { id: `pi_${m[1]}`, status: s.pi } : s.pi ? `pi_${m[1]}` : null,
    });
  }
  return json(404, { error: { message: `sin doble para ${url}` } });
}

/** Evento de webhook de Stripe firmado con el secreto del endpoint. */
async function webhook(type: string, object: Record<string, unknown>, livemode: boolean | undefined = true) {
  const raw = JSON.stringify({ id: `evt_${Math.random().toString(36).slice(2)}`, type, livemode, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const r = await app.inject({
    method: 'POST',
    url: '/api/webhooks/stripe',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${hmacSha256(WHSEC, `${t}.${raw}`)}` },
    payload: raw,
  });
  return r.statusCode;
}

const WHSEC = 'whsec_prueba';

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
    { version: enviado.version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL },
    { via: 'client_link', ip: '', ua: '', userId: null },
  );
  return getQuote(q.id)!;
}

beforeAll(async () => {
  initDb();
  configurarLegal();
  const adminUser = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: adminUser.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${secreto}` };
  // Las cuentas de prueba de Stripe solo se cambian con la sesión del navegador.
  sesionAdmin = { cookie: `skyway_token=${signToken(adminUser.id)}`, 'sec-fetch-site': 'same-origin' };
  wsB = createWorkspaceRow('Otra cuenta');
  ownerB = createUser('dueno@b.test', hashPassword('secreto123'), 'owner', wsB.id);
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  setSetting('stripeWebhookSecret', WHSEC);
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
    setSetting('stripeSecretKey', 'sk_live_x');
    const r = await call(ruta(), portal(), { vuelta: 'https://atacante.test/presupuesto' });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('return_url_invalid');
    expect(creadas).toHaveLength(0);
  });

  it('con la factura del anticipo en borrador: 409 card_payment_not_ready, cardPayment false y no se emite', async () => {
    // Antes el clic del cliente emitía el borrador (y se saltaba la revisión que
    // pide `onAccept = 'draft'`): ahora solo la administración lo emite.
    const vista = await get(`/api/portal/quotes/by-token/${token}`, portal());
    expect(vista.json.quote.payment.cardPayment).toBe(false);
    const r = await call(ruta(), portal());
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('card_payment_not_ready');
    const inv = getInvoice(q.deposit_invoice_id!)!;
    expect(inv.status).toBe('draft');
    expect(inv.number).toBeNull();
    expect(creadas).toHaveLength(0);
  });

  it('emitida por la administración: crea el enlace solo con tarjeta y vuelve a la web', async () => {
    expect(issueInvoice(q.deposit_invoice_id!)!.status).toBe('issued');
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
    expect(params.get('allowed_payment_method_types[0]')).toBe('card');
    expect(Number(params.get('line_items[0][price_data][unit_amount]'))).toBe(inv.total_cents);
    const auditoria = listAudit({ action: 'portal_invoice_stripe_link' });
    expect(auditoria.some((a) => a.target_id === inv.id)).toBe(true);
  });

  it('con la sesión abierta se reutiliza; caducada, se crea otra', async () => {
    let r = await call(ruta(), portal());
    expect(r.json.url).toBe('https://checkout.stripe.com/c/pay/cs_test_1');
    expect(creadas).toHaveLength(1);
    stripeDice('cs_test_1', { status: 'expired' });
    r = await call(ruta(), portal());
    expect(r.status).toBe(200);
    expect(r.json.url).toBe('https://checkout.stripe.com/c/pay/cs_test_2');
    expect(creadas[1].get('allowed_payment_method_types[0]')).toBe('card');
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

describe('sesión cerrada en Stripe («complete»): nunca se trata como caducada', () => {
  /** Presupuesto aceptado con la factura del anticipo emitida y un enlace ya creado. */
  async function conEnlace(email: string) {
    const q = await presupuestoAceptado(email);
    issueInvoice(q.deposit_invoice_id!);
    const token = tokenDe(q);
    const ruta = `/api/portal/quotes/by-token/${token}/stripe-link`;
    const r = await call(ruta, portal());
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const inv = getInvoice(q.deposit_invoice_id!)!;
    return { q, token, ruta, invId: inv.id, sesion: inv.stripe_session_id! };
  }
  const vista = async (token: string) => (await get(`/api/portal/quotes/by-token/${token}`, portal())).json.quote.payment;

  it('cobrada y sin webhook: se concilia al pedir el enlace, no se crea otra y el webhook posterior no la cobra dos veces', async () => {
    const { token, ruta, invId, sesion } = await conEnlace('cobrada@nuevo.test');
    const antes = creadas.length;
    const pagadasAntes = listAudit({ action: 'invoice_paid_stripe' }).length;
    stripeDice(sesion, { status: 'complete', payment_status: 'paid', pi: 'succeeded' });
    const r = await call(ruta, portal());
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('invoice_not_open');
    expect(creadas).toHaveLength(antes);
    const inv = getInvoice(invId)!;
    expect(inv.status).toBe('paid');
    expect(inv.payment_method).toBe('stripe');
    expect(inv.stripe_session_id).toBe(sesion);
    expect((await vista(token)).cardPayment).toBe(false);
    expect(listAudit({ action: 'invoice_paid_stripe' })).toHaveLength(pagadasAntes + 1);

    // Llega después el webhook del mismo cobro: idempotente.
    const estado = await webhook('checkout.session.completed', {
      id: sesion,
      payment_status: 'paid',
      client_reference_id: invId,
      metadata: { invoiceId: invId },
      amount_total: inv.total_cents,
      currency: 'eur',
    });
    expect(estado).toBe(200);
    expect(getInvoice(invId)!.paid_at).toBe(inv.paid_at);
    expect(listAudit({ action: 'invoice_paid_stripe' })).toHaveLength(pagadasAntes + 1);
    expect(listAudit({ action: 'invoice_paid_duplicado' })).toHaveLength(0);
  });

  it('cerrada con el cobro en curso: 409 payment_processing, cardPayment false y no se crea otra; si el cobro falla, se puede volver a pagar', async () => {
    const { token, ruta, invId, sesion } = await conEnlace('encurso@nuevo.test');
    const antes = creadas.length;
    stripeDice(sesion, { status: 'complete', payment_status: 'unpaid', pi: 'processing' });
    const r = await call(ruta, portal());
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('payment_processing');
    expect(creadas).toHaveLength(antes);
    expect(getInvoice(invId)!.status).toBe('issued');
    expect(getInvoice(invId)!.stripe_pending_session).toBe(sesion);
    expect((await vista(token)).cardPayment).toBe(false);
    // También en la lista de facturas de la cuenta.
    const owner = getUserByEmail('encurso@nuevo.test')!;
    const ws = getInvoice(invId)!.workspace_id;
    const resumen = await get(`/api/portal/accounts/${ws}/overview`, portal({ 'x-portal-user': owner.id }));
    expect(resumen.json.invoices.find((i: Json) => i.id === invId).cardPayment).toBe(false);
    const desdeCuenta = await call(`/api/portal/accounts/${ws}/invoices/${invId}/stripe-link`, portal({ 'x-portal-user': owner.id }));
    expect(desdeCuenta.status).toBe(409);
    expect(desdeCuenta.json.code).toBe('payment_processing');
    expect(creadas).toHaveLength(antes);

    // El cobro diferido falla (webhook firmado): vuelve a ofrecerse la tarjeta.
    expect(await webhook('checkout.session.async_payment_failed', { id: sesion, payment_status: 'unpaid', metadata: { invoiceId: invId } })).toBe(200);
    expect(getInvoice(invId)!.stripe_pending_session).toBeNull();
    expect((await vista(token)).cardPayment).toBe(true);
    stripeDice(sesion, { pi: 'requires_payment_method' });
    const otra = await call(ruta, portal());
    expect(otra.status, JSON.stringify(otra.json)).toBe(200);
    expect(creadas).toHaveLength(antes + 1);
  });

  it('el webhook marca el cobro en curso y lo concilia cuando se liquida', async () => {
    const { token, invId, sesion } = await conEnlace('diferido@nuevo.test');
    expect(await webhook('checkout.session.completed', { id: sesion, payment_status: 'unpaid', metadata: { invoiceId: invId } })).toBe(200);
    expect(getInvoice(invId)!.stripe_pending_session).toBe(sesion);
    expect((await vista(token)).cardPayment).toBe(false);
    const total = getInvoice(invId)!.total_cents;
    expect(
      await webhook('checkout.session.async_payment_succeeded', {
        id: sesion,
        payment_status: 'paid',
        metadata: { invoiceId: invId },
        amount_total: total,
        currency: 'eur',
      }),
    ).toBe(200);
    const inv = getInvoice(invId)!;
    expect(inv.status).toBe('paid');
    expect(inv.stripe_pending_session).toBeNull();
  });
});

describe('al aceptar: emitir', () => {
  it('la factura del anticipo nace emitida y el pago con tarjeta está disponible', async () => {
    saveQuoteSettings({ onAccept: 'issue' });
    try {
      const q = await presupuestoAceptado('emitir@nuevo.test');
      const inv = getInvoice(q.deposit_invoice_id!)!;
      expect(inv.status).toBe('issued');
      const token = tokenDe(q);
      const vista = await get(`/api/portal/quotes/by-token/${token}`, portal());
      expect(vista.json.quote.payment.cardPayment).toBe(true);
      const r = await call(`/api/portal/quotes/by-token/${token}/stripe-link`, portal());
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(getInvoice(inv.id)!.number).toBe(inv.number);
    } finally {
      saveQuoteSettings({ onAccept: 'draft' });
    }
  });
});

describe('enlace creado por la administración', () => {
  it('vuelve al Área de clientes, no al panel, y puede emitir el borrador', async () => {
    const q = await presupuestoAceptado('admin-enlace@nuevo.test');
    const antes = creadas.length;
    const r = await app.inject({ method: 'POST', url: `/api/invoices/${q.deposit_invoice_id}/stripe-link`, headers: { ...admin, host: 'panel.interno.test' } });
    expect(r.statusCode, r.body).toBe(200);
    expect(getInvoice(q.deposit_invoice_id!)!.status).toBe('issued');
    const params = creadas[antes];
    expect(params.get('success_url')).toBe('https://www.nubimio.test/clientes/facturas?pago=ok');
    expect(params.get('cancel_url')).toBe('https://www.nubimio.test/clientes/facturas?pago=cancelado');
    expect(params.get('success_url')).not.toContain('panel.interno.test');
    // La administración no limita los métodos de pago.
    expect(params.get('allowed_payment_method_types[0]')).toBeNull();
  });

  it('con un cobro en curso, la administración tampoco crea otra sesión', async () => {
    const q = await presupuestoAceptado('admin-encurso@nuevo.test');
    const ruta = `/api/invoices/${q.deposit_invoice_id}/stripe-link`;
    let r = await app.inject({ method: 'POST', url: ruta, headers: admin });
    expect(r.statusCode, r.body).toBe(200);
    const sesion = getInvoice(q.deposit_invoice_id!)!.stripe_session_id!;
    stripeDice(sesion, { status: 'complete', payment_status: 'unpaid', pi: 'processing' });
    const antes = creadas.length;
    r = await app.inject({ method: 'POST', url: ruta, headers: admin });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/en curso/);
    expect(creadas).toHaveLength(antes);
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

describe('modo de prueba y cobro doble', () => {
  let n = 100;
  const factura = (ws = wsB) => {
    n++;
    return createInvoice({
      period_start: 0, period_end: 0, currency: 'EUR', subtotal_cents: 3000, tax_cents: 0, tax_rate: 0, total_cents: 3000, lines: '[]',
      workspace_id: ws.id, status: 'issued', number: `FRA-2026-0${n}`, issued_at: Date.now(),
    });
  };
  const pedirEnlace = (id: string) => call(`/api/portal/accounts/${wsB.id}/invoices/${id}/stripe-link`, portal({ 'x-portal-user': ownerB.id }));
  const pagada = (id: string, sesion: string) => ({ id: sesion, payment_status: 'paid', metadata: { invoiceId: id }, amount_total: 3000, currency: 'eur' });
  const vista = async (id: string) =>
    (await get(`/api/portal/accounts/${wsB.id}/overview`, portal({ 'x-portal-user': ownerB.id }))).json.invoices.find((i: Json) => i.id === id);
  const perfil = (body: unknown) =>
    app.inject({ method: 'PUT', url: '/api/billing/profile', headers: { ...sesionAdmin, 'content-type': 'application/json' }, payload: JSON.stringify(body) });

  afterEach(() => {
    stripeCaido = false;
    setSetting('stripeSecretKey', 'sk_live_x');
    setSetting('stripeTestAccounts', null);
  });

  it('un aviso de otro modo, o sin modo, no cobra la factura', async () => {
    const inv = factura();
    setSetting('stripeSecretKey', 'sk_live_x');
    expect(await webhook('checkout.session.completed', pagada(inv.id, 'cs_test_z'), false)).toBe(200);
    expect(getInvoice(inv.id)!.status).toBe('issued');
    setSetting('stripeSecretKey', 'rk_test_x');
    setSetting('stripeTestAccounts', JSON.stringify({ ids: [wsB.id] }));
    expect(await webhook('checkout.session.completed', pagada(inv.id, 'cs_live_z'), true)).toBe(200);
    expect(getInvoice(inv.id)!.status).toBe('issued');
    expect(listAudit({ limit: 50 }).filter((a) => a.action === 'stripe_aviso_otro_modo')).toHaveLength(2);
  });

  it('con la clave de pruebas, la tarjeta solo existe en las cuentas de prueba', async () => {
    const inv = factura();
    setSetting('stripeSecretKey', 'sk_test_x');
    expect((await vista(inv.id)).cardPayment).toBe(false);
    expect((await pedirEnlace(inv.id)).json.code).toBe('stripe_unavailable');
    const deAdmin = await call(`/api/invoices/${inv.id}/stripe-link`, admin);
    expect(deAdmin.status).toBe(409);
    // Un enlace anterior, pagado con la tarjeta de prueba, tampoco cobra.
    expect(await webhook('checkout.session.completed', pagada(inv.id, 'cs_test_viejo'), false)).toBe(200);
    expect(getInvoice(inv.id)!.status).toBe('issued');

    expect((await perfil({ stripeTestAccounts: ['wsp_no_existe'] })).statusCode).toBe(400);
    expect((await perfil({ stripeTestAccounts: [wsB.id] })).statusCode).toBe(200);
    expect((await vista(inv.id)).cardPayment).toBe(true);
    expect((await pedirEnlace(inv.id)).status).toBe(200);
    expect(await webhook('checkout.session.completed', pagada(inv.id, getInvoice(inv.id)!.stripe_session_id!), false)).toBe(200);
    expect(getInvoice(inv.id)!.status).toBe('paid');
  });

  it('transferencia con el enlace abierto: guarda la forma real, cierra la sesión y avisa del segundo pago', async () => {
    const inv = factura();
    expect((await pedirEnlace(inv.id)).status).toBe(200);
    expect(getInvoice(inv.id)!.payment_method).toBeNull();
    const sesion = getInvoice(inv.id)!.stripe_session_id!;
    markIssuedInvoicePaid(inv.id, 'bank_transfer');
    expect(getInvoice(inv.id)).toMatchObject({ status: 'paid', payment_method: 'bank_transfer' });
    await vi.waitFor(() => expect(sesiones.get(sesion)!.status).toBe('expired'));
    expect(markInvoicePaidByStripeSession(pagada(inv.id, sesion)).result).toBe('cobro_duplicado');
  });

  it('si Stripe no responde al cerrar la sesión, el cobro se guarda igual y queda anotado', async () => {
    const inv = factura();
    await pedirEnlace(inv.id);
    stripeCaido = true;
    markIssuedInvoicePaid(inv.id, 'bank_transfer');
    expect(getInvoice(inv.id)!.status).toBe('paid');
    await vi.waitFor(() => expect(listAudit({ limit: 50 }).some((a) => a.action === 'stripe_sesion_sin_cerrar' && a.target_id === inv.id)).toBe(true));
  });

  it('anular la factura cierra su sesión; pagarla con ella, no', async () => {
    const anulada = factura();
    await pedirEnlace(anulada.id);
    const r = await app.inject({ method: 'PATCH', url: `/api/invoices/${anulada.id}`, headers: { ...admin, 'content-type': 'application/json' }, payload: JSON.stringify({ status: 'void' }) });
    expect(r.statusCode).toBe(200);
    await vi.waitFor(() => expect(sesiones.get(getInvoice(anulada.id)!.stripe_session_id!)!.status).toBe('expired'));

    const cobrada = factura();
    await pedirEnlace(cobrada.id);
    const sesion = getInvoice(cobrada.id)!.stripe_session_id!;
    expect(markInvoicePaidByStripeSession(pagada(cobrada.id, sesion)).result).toBe('pagada');
    expect(markInvoicePaidByStripeSession(pagada(cobrada.id, sesion)).result).toBe('ya_pagada');
    await new Promise((ok) => setTimeout(ok, 20));
    expect(sesiones.get(sesion)!.status).toBe('open');
  });

  it('sin importe no se da por cobrada', () => {
    const inv = factura();
    expect(markInvoicePaidByStripeSession({ ...pagada(inv.id, 'cs_test_sin'), amount_total: null }).result).toBe('importe_no_cuadra');
  });
});
