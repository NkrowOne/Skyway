/**
 * Transferencia por Stripe: con el ajuste activo, el Checkout de una factura
 * lleva el cliente de Stripe de la cuenta (creado o reutilizado) y las opciones
 * de la transferencia europea; el cobro diferido solo se registra cuando Stripe
 * lo da por pagado. Stripe es un doble de `fetch`.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createUser, getInvoice, getWorkspace, initDb, insertApiToken, insertPortalKey, listAudit, setSetting } from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { QuoteRow, acceptQuote, createQuote, getQuote, quotePublicUrl, saveQuoteSettings, sendQuote } from '../src/quotes';
import { issueInvoice } from '../src/routes/billing';
import { hashPassword, hmacSha256, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

let app: FastifyInstance;
let portalKey = '';
let admin: Record<string, string> = {};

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
/** Parámetros de cada sesión creada, en orden. */
const creadas: URLSearchParams[] = [];
/** Clientes de Stripe del doble: id → borrado. */
const clientes = new Map<string, { deleted: boolean }>();
/** Parámetros de cada cliente creado, en orden. */
const clientesCreados: URLSearchParams[] = [];
/** Si es true, crear un cliente falla con 500. */
let clientesRotos = false;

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
  if (url === 'https://api.stripe.com/v1/customers' && init?.method === 'POST') {
    if (clientesRotos) return json(500, { error: { message: 'fallo interno' } });
    const params = new URLSearchParams(String(init.body));
    clientesCreados.push(params);
    const id = `cus_prueba${clientesCreados.length}`;
    clientes.set(id, { deleted: false });
    return json(200, { id, object: 'customer' });
  }
  const c = /^https:\/\/api\.stripe\.com\/v1\/customers\/([A-Za-z0-9_]+)$/.exec(url);
  if (c) {
    const cl = clientes.get(c[1]);
    if (!cl) return json(404, { error: { message: 'No such customer' } });
    return json(200, cl.deleted ? { id: c[1], deleted: true } : { id: c[1], object: 'customer' });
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
async function webhook(type: string, object: Record<string, unknown>) {
  const raw = JSON.stringify({ id: `evt_${Math.random().toString(36).slice(2)}`, type, data: { object } });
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
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  setSetting('stripeWebhookSecret', WHSEC);
  setSetting('stripeSecretKey', 'sk_test_x');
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

async function put(url: string, headers: Record<string, string>, body: unknown) {
  const r = await app.inject({ method: 'PUT', url, headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  return { status: r.statusCode, json: r.json() as Json };
}

/** Presupuesto aceptado con la factura del anticipo emitida: listo para pagar. */
async function listoParaPagar(email: string) {
  const q = await presupuestoAceptado(email);
  issueInvoice(q.deposit_invoice_id!);
  return { q, token: tokenDe(q), invId: q.deposit_invoice_id! };
}

const enlace = (token: string) => call(`/api/portal/quotes/by-token/${token}/stripe-link`, portal());

describe('transferencia por Stripe', () => {
  it('apagada por defecto: solo tarjeta, sin cliente de Stripe, y el ping lo dice', async () => {
    const ping = await get('/api/portal/ping', portal());
    expect(ping.json.features.payments).toEqual({ card: true, bankTransfer: false });
    const { token, invId } = await listoParaPagar('apagada@nuevo.test');
    const r = await enlace(token);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const p = creadas.at(-1)!;
    expect(p.get('allowed_payment_method_types[0]')).toBe('card');
    expect(p.get('allowed_payment_method_types[1]')).toBeNull();
    expect(p.get('customer')).toBeNull();
    expect(p.get('customer_email')).toBe('apagada@nuevo.test');
    expect(clientesCreados).toHaveLength(0);
    expect(getWorkspace(getInvoice(invId)!.workspace_id)!.stripe_customer_id ?? null).toBeNull();
  });

  it('se activa en el perfil de facturación; España no se admite como país del IBAN', async () => {
    const mal = await put('/api/billing/profile', admin, { stripeBankTransfer: true, stripeBankTransferCountry: 'ES' });
    expect(mal.status).toBe(400);
    const ok = await put('/api/billing/profile', admin, { stripeBankTransfer: true, stripeBankTransferCountry: 'IE' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    const perfil = await get('/api/billing/profile', admin);
    expect(perfil.json.stripe.bankTransfer).toBe(true);
    expect(perfil.json.stripe.bankTransferCountry).toBe('IE');
    const ping = await get('/api/portal/ping', portal());
    expect(ping.json.features.payments).toEqual({ card: true, bankTransfer: true });
    // Reenviar el perfil sin los campos no la apaga.
    await put('/api/billing/profile', admin, { companyName: 'Nubimio SL' });
    expect((await get('/api/billing/profile', admin)).json.stripe.bankTransfer).toBe(true);
  });

  let invTransferencia = '';
  let sesionTransferencia = '';

  it('activa: crea el cliente de Stripe, lo guarda y la sesión lleva la transferencia europea', async () => {
    const { token, invId } = await listoParaPagar('transferencia@nuevo.test');
    const r = await enlace(token);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(clientesCreados).toHaveLength(1);
    expect(clientesCreados[0].get('email')).toBe('transferencia@nuevo.test');
    const ws = getWorkspace(getInvoice(invId)!.workspace_id)!;
    expect(clientesCreados[0].get('metadata[workspaceId]')).toBe(ws.id);
    expect(ws.stripe_customer_id).toBe('cus_prueba1');
    const p = creadas.at(-1)!;
    expect(p.get('customer')).toBe('cus_prueba1');
    expect(p.get('customer_email'), 'customer y customer_email son excluyentes').toBeNull();
    expect(p.get('payment_method_options[customer_balance][funding_type]')).toBe('bank_transfer');
    expect(p.get('payment_method_options[customer_balance][bank_transfer][type]')).toBe('eu_bank_transfer');
    expect(p.get('payment_method_options[customer_balance][bank_transfer][eu_bank_transfer][country]')).toBe('IE');
    // El Área de clientes: tarjeta y transferencia, nunca el adeudo SEPA.
    expect(p.getAll('allowed_payment_method_types[0]')).toEqual(['card']);
    expect(p.get('allowed_payment_method_types[1]')).toBe('customer_balance');
    expect(p.get('allowed_payment_method_types[2]')).toBeNull();
    invTransferencia = invId;
    sesionTransferencia = getInvoice(invId)!.stripe_session_id!;
  });

  it('el cobro diferido: «completed» sin pagar no marca la factura; «async_payment_succeeded» sí', async () => {
    const total = getInvoice(invTransferencia)!.total_cents;
    expect(
      await webhook('checkout.session.completed', { id: sesionTransferencia, payment_status: 'unpaid', metadata: { invoiceId: invTransferencia } }),
    ).toBe(200);
    let inv = getInvoice(invTransferencia)!;
    expect(inv.status).toBe('issued');
    expect(inv.paid_at).toBeNull();
    expect(inv.stripe_pending_session).toBe(sesionTransferencia);
    expect(
      await webhook('checkout.session.async_payment_succeeded', {
        id: sesionTransferencia,
        payment_status: 'paid',
        metadata: { invoiceId: invTransferencia },
        client_reference_id: invTransferencia,
        amount_total: total,
        currency: 'eur',
      }),
    ).toBe(200);
    inv = getInvoice(invTransferencia)!;
    expect(inv.status).toBe('paid');
    expect(inv.payment_method).toBe('stripe');
    expect(inv.stripe_pending_session).toBeNull();
  });

  it('la siguiente factura de la misma cuenta reutiliza el cliente; si Stripe lo borró, crea otro', async () => {
    const wsId = getInvoice(invTransferencia)!.workspace_id;
    // Otra factura de la misma cuenta: la administración pide su enlace.
    const { q } = await listoParaPagar('transferencia@nuevo.test');
    expect(getInvoice(q.deposit_invoice_id!)!.workspace_id).toBe(wsId);
    let r = await call(`/api/invoices/${q.deposit_invoice_id}/stripe-link`, admin);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(clientesCreados).toHaveLength(1);
    let p = creadas.at(-1)!;
    expect(p.get('customer')).toBe('cus_prueba1');
    // La administración no limita los métodos: los dinámicos del Dashboard.
    expect(p.get('allowed_payment_method_types[0]')).toBeNull();
    expect(p.get('payment_method_options[customer_balance][bank_transfer][type]')).toBe('eu_bank_transfer');

    clientes.set('cus_prueba1', { deleted: true });
    const otro = await listoParaPagar('transferencia@nuevo.test');
    r = await enlace(otro.token);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(clientesCreados).toHaveLength(2);
    expect(getWorkspace(wsId)!.stripe_customer_id).toBe('cus_prueba2');
    p = creadas.at(-1)!;
    expect(p.get('customer')).toBe('cus_prueba2');
  });

  it('si Stripe no deja crear el cliente, el enlace sale solo con tarjeta y queda anotado', async () => {
    clientesRotos = true;
    try {
      const { token } = await listoParaPagar('roto@nuevo.test');
      const r = await enlace(token);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const p = creadas.at(-1)!;
      expect(p.get('customer')).toBeNull();
      expect(p.get('allowed_payment_method_types[0]')).toBe('card');
      expect(p.get('allowed_payment_method_types[1]')).toBeNull();
      const notas = listAudit({ action: 'stripe_cliente_fallido' });
      expect(notas).toHaveLength(1);
      expect(JSON.stringify(notas)).not.toContain('sk_test_x');
    } finally {
      clientesRotos = false;
    }
  });
});
