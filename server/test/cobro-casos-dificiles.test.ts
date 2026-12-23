/**
 * Casos difíciles del cobro: el aviso de Stripe que no llega, la factura con
 * un abono, la transferencia de otro importe o que nombra varios documentos,
 * el pago repetido y la factura que se emite después de cobrada. La regla:
 * una factura, un cobro, y ningún dinero que entre sin que nadie se entere.
 * Stripe y Qonto son dobles de `fetch`.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { dunningTick } from '../src/billingauto';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createInvoice, createUser, createWorkspaceRow, getInvoice, getWorkspace, initDb, insertApiToken, insertPortalKey, listAlerts, listUsers, negocioRun, resolveAlert, setSetting, updateInvoice, updateWorkspace } from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { listarPendientes } from '../src/pendientes';
import { fijarFetchQontoParaPruebas, guardarClaveQonto } from '../src/qonto';
import { QuoteRow, acceptQuote, createQuote, getQuote, paymentInstructions, sendQuote } from '../src/quotes';
import { invoicePdf, issueInvoice, markIssuedInvoicePaid, repasarPagosStripe } from '../src/routes/billing';
import { saldosDeFacturas } from '../src/saldofacturas';
import { sincronizarQonto } from '../src/transferencias';
import { hashPassword, hmacSha256, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';
import { textoPdf } from './textopdf';

type Json = any;

let app: FastifyInstance;
let admin: Record<string, string> = {};
let portalKey = '';
let movimientos: Record<string, unknown>[] = [];
let n = 0;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface Sesion {
  status: 'open' | 'complete' | 'expired';
  payment_status: 'paid' | 'unpaid';
  invoiceId: string;
  amount: number;
}
const sesiones = new Map<string, Sesion>();
let stripeCaido = false;
let consultas = 0;

async function stripeFalso(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  if (stripeCaido) throw new Error('sin red');
  if (url === 'https://api.stripe.com/v1/checkout/sessions' && init?.method === 'POST') {
    const p = new URLSearchParams(String(init.body));
    const id = `cs_live_${sesiones.size + 1}`;
    sesiones.set(id, { status: 'open', payment_status: 'unpaid', invoiceId: p.get('metadata[invoiceId]')!, amount: Number(p.get('line_items[0][price_data][unit_amount]')) });
    return json(200, { id, url: `https://checkout.stripe.com/c/pay/${id}` });
  }
  const m = /\/checkout\/sessions\/([A-Za-z0-9_]+)(\/expire)?/.exec(url);
  const s = m && sesiones.get(m[1]);
  if (!m || !s) return json(404, { error: { message: 'no existe' } });
  if (m[2]) {
    if (s.status !== 'open') return json(400, { error: { message: 'cerrada' } });
    s.status = 'expired';
    return json(200, { id: m[1], status: 'expired' });
  }
  consultas++;
  return json(200, {
    id: m[1],
    status: s.status,
    payment_status: s.payment_status,
    amount_total: s.amount,
    currency: 'eur',
    metadata: { invoiceId: s.invoiceId },
    payment_intent: s.payment_status === 'paid' ? { id: `pi_${m[1]}`, status: 'succeeded' } : null,
  });
}

function ingreso(importeCents: number, referencia: string): Record<string, unknown> {
  n++;
  return {
    id: `tx-${n}`, amount_cents: importeCents, currency: 'EUR', side: 'credit', status: 'completed', clean_counterparty_name: 'Ana García',
    reference: referencia, settled_at: '2027-01-05T10:00:00.000Z', updated_at: new Date(Date.now() + n * 1000).toISOString(),
  };
}
async function llega(...ms: Record<string, unknown>[]): Promise<void> {
  movimientos = ms;
  expect((await sincronizarQonto()).error).toBeNull();
}
const alertas = (tipo: string) => listAlerts({ limit: 1000 }).filter((a) => a.type === tipo);

/** Cuenta con NIF y dirección: sin ellos no se puede emitir la rectificativa. */
function cuenta(nombre = `Cuenta ${++n}`) {
  const ws = createWorkspaceRow(nombre);
  updateWorkspace(ws.id, { billing_tax_id: 'B12345674', billing_address: 'Calle Mayor 1, 28001 Madrid', billing_country: 'ES' });
  return ws;
}

function factura(total = 24200, ws = cuenta()) {
  n++;
  return createInvoice({
    period_start: 0, period_end: 0, currency: 'EUR', subtotal_cents: total, tax_cents: 0, tax_rate: 0, total_cents: total,
    lines: JSON.stringify([{ label: 'Web', kind: 'custom', qty: 1, unitCents: total, amountCents: total, taxRate: 0 }]),
    workspace_id: ws.id, status: 'issued', number: `FRA-2027-${String(n).padStart(4, '0')}`, issued_at: Date.now(), due_at: Date.now() + 7 * 86_400_000,
  });
}
const api = async (method: 'POST' | 'PATCH', url: string, body: unknown = {}) => {
  const r = await app.inject({ method, url, headers: { ...admin, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  return { status: r.statusCode, json: r.json() as Json };
};
/** Abono emitido de una factura: la deja en `queda` céntimos. */
async function abonar(id: string, queda: number) {
  const lines = queda ? [{ label: 'Web', kind: 'custom', qty: 1, unitCents: queda, taxRate: 0 }] : [];
  const r = await api('POST', `/api/invoices/${id}/rectify`, { reason: 'Precio corregido', lines });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const e = await api('PATCH', `/api/invoices/${r.json.invoice.id}`, { status: 'issued' });
  expect(e.status, JSON.stringify(e.json)).toBe(200);
  return getInvoice(r.json.invoice.id)!;
}
async function presupuestoAceptado(): Promise<QuoteRow> {
  const q = createQuote(
    { customerName: 'Cliente SL', email: `c${++n}@nuevo.test`, title: 'Pack', lines: [{ label: 'Web', qty: 1, unitCents: 20000, taxRate: 21, period: 'once' }] },
    'admin@example.com',
  );
  const e = (await sendQuote(q, { sendEmail: false }, 'admin@example.com')).quote;
  acceptQuote(e, { version: e.version, name: 'Ana', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL }, { via: 'client_link', ip: '', ua: '', userId: null });
  return getQuote(q.id)!;
}
/** El cliente termina el pago en la página de Stripe. */
function paga(id: string): void {
  Object.assign(sesiones.get(id)!, { status: 'complete', payment_status: 'paid' });
}
/** La sesión tal como la manda Stripe en `checkout.session.completed`. */
const evento = (id: string) => {
  const s = sesiones.get(id)!;
  return { id, payment_status: s.payment_status, amount_total: s.amount, currency: 'eur', metadata: { invoiceId: s.invoiceId }, client_reference_id: s.invoiceId };
};
async function webhook(type: string, object: Record<string, unknown>): Promise<number> {
  const raw = JSON.stringify({ id: `evt_${++n}`, type, livemode: true, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const r = await app.inject({
    method: 'POST',
    url: '/api/webhooks/stripe',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${hmacSha256('whsec_prueba', `${t}.${raw}`)}` },
    payload: raw,
  });
  return r.statusCode;
}
/** El Área de clientes de una cuenta, como la llama la web de Nubimio. */
async function cliente(ws: string) {
  const u = listUsers().find((x) => x.workspace_id === ws) ?? createUser(`dueno${++n}@cliente.test`, hashPassword('secreto-123'), 'owner', ws);
  const headers = { authorization: `Bearer ${portalKey}`, 'x-portal-user': u.id };
  const pedir = async (method: 'GET' | 'POST', ruta: string) => {
    const r = await app.inject({ method, url: `/api/portal/accounts/${ws}/${ruta}`, headers: method === 'POST' ? { ...headers, 'content-type': 'application/json' } : headers, ...(method === 'POST' ? { payload: '{}' } : {}) });
    return { status: r.statusCode, json: r.json() as Json };
  };
  return { get: (ruta: string) => pedir('GET', ruta), post: (ruta: string) => pedir('POST', ruta) };
}
const enlace = (id: string) => api('POST', `/api/invoices/${id}/stripe-link`);

beforeAll(async () => {
  initDb();
  configurarLegal();
  const u = createUser('admin@example.com', hashPassword('contraseña-de-prueba-1'), 'admin');
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: u.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${secreto}` };
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio', taxId: '12345678Z', email: 'hola@nubimio.test', iban: 'ES91 2100 0418 4502 0005 1332' });
  setSetting('stripeSecretKey', 'sk_live_x');
  setSetting('qontoLogin', 'nubimio-1234');
  guardarClaveQonto('clave');
  setSetting('qontoBankAccountId', 'cta-1');
  setSetting('qontoCursor', String(Date.now()));
  fijarFetchQontoParaPruebas(async () => json(200, { transactions: movimientos, meta: { next_page: null } }));
  vi.stubGlobal('fetch', vi.fn(stripeFalso));
  setSetting('stripeWebhookSecret', 'whsec_prueba');
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  savePortalSettings({ publicUrl: 'https://nubimio.test', supportEmail: 'hola@nubimio.test' });
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  fijarFetchQontoParaPruebas(null);
  await app.close();
  closeDb();
});
beforeEach(() => {
  stripeCaido = false;
});

describe('transferencias', () => {
  it('nombra una factura ya registrada a mano y otra pendiente', async () => {
    const ws = cuenta('Dos facturas');
    const a = factura(24200, ws);
    const b = factura(12100, ws);
    markIssuedInvoicePaid(a.id, 'bank_transfer');
    await llega(ingreso(36300, `${a.number} ${b.number}`));
    expect(getInvoice(b.id)!.status).toBe('paid');
  });
  it('una registrada a mano y otra pendiente, con un importe dudoso: avisa y no marca', async () => {
    const ws = cuenta('Dos facturas');
    const a = factura(24200, ws);
    const b = factura(12100, ws);
    markIssuedInvoicePaid(a.id, 'bank_transfer');
    await llega(ingreso(12100, `${a.number} ${b.number}`));
    expect(alertas('qonto_importe_distinto').some((x) => x.message.includes(b.number!))).toBe(true);
    expect(getInvoice(b.id)!.status).toBe('issued');
  });
  it('un pago en dos partes se cobra al completarse, una sola vez', async () => {
    const a = factura(24200);
    await llega(ingreso(20000, a.number!));
    expect(getInvoice(a.id)!.status).toBe('issued');
    await llega(ingreso(4200, a.number!));
    expect(getInvoice(a.id)!.status).toBe('paid');
    // Las partes ya están gastadas: otra transferencia igual es dinero de más.
    await llega(ingreso(4200, a.number!));
    expect(alertas('qonto_cobro_duplicado').some((x) => x.message.includes(a.number!))).toBe(true);
  });
  it('una parte devuelta (su alerta resuelta) no completa el pago', async () => {
    const a = factura(12100);
    await llega(ingreso(5000, a.number!));
    resolveAlert(alertas('qonto_importe_distinto').find((x) => x.message.includes(a.number!))!.id);
    await llega(ingreso(7100, a.number!));
    expect(getInvoice(a.id)!.status).toBe('issued');
    await llega(ingreso(5000, a.number!));
    expect(getInvoice(a.id)!.status).toBe('paid');
  });
  it('registrada a mano y pagada dos veces: la segunda transferencia avisa', async () => {
    const a = factura(24200);
    markIssuedInvoicePaid(a.id, 'bank_transfer');
    await llega(ingreso(24200, a.number!));
    expect(alertas('qonto_cobro_duplicado').some((x) => x.message.includes(a.number!))).toBe(false);
    await llega(ingreso(24200, a.number!));
    expect(alertas('qonto_cobro_duplicado').some((x) => x.message.includes(a.number!))).toBe(true);
  });
  it('registrada a mano por su total, pero llega menos: avisa', async () => {
    const a = factura(24200);
    markIssuedInvoicePaid(a.id, 'bank_transfer');
    await llega(ingreso(20000, a.number!));
    expect(alertas('qonto_importe_distinto').some((x) => x.message.includes(a.number!))).toBe(true);
  });
  it('una con su propio pago y otra pendiente por el importe justo: cobra la pendiente', async () => {
    const ws = cuenta();
    const a = factura(24200, ws);
    const b = factura(12100, ws);
    await llega(ingreso(24200, a.number!));
    await llega(ingreso(12100, `${a.number} ${b.number}`));
    expect(getInvoice(b.id)!.status).toBe('paid');
  });
  it('paga de más: no marca nada, avisa y conserva el ingreso', async () => {
    const a = factura(24200);
    await llega(ingreso(30000, a.number!));
    expect(getInvoice(a.id)!.status).toBe('issued');
    expect(alertas('qonto_importe_distinto').some((x) => x.message.includes(a.number!))).toBe(true);
  });
  it('la cuota pagada con el número de un presupuesto ya cobrado no es un pago repetido', async () => {
    const q = await presupuestoAceptado();
    await llega(ingreso(24200, q.number));
    await llega(ingreso(2420, q.number));
    expect(alertas('qonto_cobro_duplicado').some((x) => x.message.includes(q.number))).toBe(false);
  });
  it('factura con un abono total: el dinero que llega avisa', async () => {
    const a = factura(24200);
    await abonar(a.id, 0);
    await llega(ingreso(24200, a.number!));
    expect(getInvoice(a.id)!.status).toBe('issued');
    expect(alertas('qonto_factura_saldada').some((x) => x.message.includes(a.number!))).toBe(true);
  });
  it('segundo pago con el número del presupuesto', async () => {
    const q = await presupuestoAceptado();
    await llega(ingreso(24200, q.number));
    expect(getQuote(q.id)!.paid_at).not.toBeNull();
    await llega(ingreso(24200, q.number));
    expect(alertas('qonto_cobro_duplicado').some((x) => x.message.includes(q.number))).toBe(true);
  });
  it('tarjeta y después transferencia con el número del presupuesto', async () => {
    const q = await presupuestoAceptado();
    const inv = issueInvoice(q.deposit_invoice_id!)!;
    markIssuedInvoicePaid(inv.id, 'stripe');
    await llega(ingreso(24200, q.number));
    expect(alertas('qonto_cobro_duplicado').some((x) => x.message.includes(inv.number!) || x.message.includes(q.number))).toBe(true);
  });
  it('factura con abono: el cliente paga la diferencia', async () => {
    const a = factura(24200);
    const rec = await abonar(a.id, 18150);
    await llega(ingreso(18150, a.number!));
    expect(getInvoice(a.id)!.status).toBe('paid');
    expect(getInvoice(rec.id)!.status).toBe('paid');
  });

  // Con el número de la factura o, si se anuló en borrador y no llegó a tenerlo, con el del presupuesto.
  it.each([true, false])('a un presupuesto con su factura anulada (emitida: %s): avisa y no marca nada', async (emitida) => {
    const q = await presupuestoAceptado();
    const id = q.deposit_invoice_id!;
    if (emitida) issueInvoice(id);
    expect((await api('PATCH', `/api/invoices/${id}`, { status: 'void' })).status).toBe(200);
    const antes = alertas('qonto_factura_anulada').length;
    await llega(ingreso(24200, q.number), ingreso(5000, q.number));
    expect(alertas('qonto_factura_anulada')).toHaveLength(antes + 2);
    expect(getQuote(q.id)!.paid_at).toBeNull();
  });
});

describe('factura emitida después de cobrada', () => {
  it('nace cobrada, con la fecha del pago', async () => {
    const q = await presupuestoAceptado();
    await llega(ingreso(24200, q.number));
    const inv = issueInvoice(q.deposit_invoice_id!)!;
    expect(inv.status).toBe('paid');
    expect(inv.paid_at).toBe(getQuote(q.id)!.paid_at);
    expect((await enlace(inv.id)).status).toBe(400);
  });
  it('el PDF da los datos de la transferencia mientras quede algo por pagar, y nunca después', async () => {
    const f = factura();
    const pdf = async () => textoPdf(await invoicePdf(getInvoice(f.id)!));
    expect(await pdf()).toContain(`Concepto de la transferencia: ${f.number!.replaceAll('-', '')}`);
    await abonar(f.id, 12100);
    expect(await pdf()).toContain('IBAN: ');
    await llega(ingreso(12100, f.number!));
    const cobrada = await pdf();
    for (const dato of ['IBAN: ', 'BIC', 'Concepto de la transferencia', 'Titular de la cuenta']) expect(cobrada).not.toContain(dato);
    expect(cobrada).toContain('Transferencia bancaria. Pagada el 5 de enero de 2027');
    expect(cobrada).not.toContain('bank_transfer');
    const saldada = factura();
    const abono = await abonar(saldada.id, 0);
    for (const id of [saldada.id, abono.id]) expect(textoPdf(await invoicePdf(getInvoice(id)!))).not.toContain('IBAN: ');
  });
  it('si el borrador ya no es de lo cobrado, avisa y queda pendiente', async () => {
    const q = await presupuestoAceptado();
    await llega(ingreso(24200, q.number));
    const r = await api('PATCH', `/api/invoices/${q.deposit_invoice_id}`, { lines: [{ label: 'Web', kind: 'custom', qty: 1, unitCents: 30000, taxRate: 21 }] });
    expect(r.status).toBe(200);
    expect(issueInvoice(q.deposit_invoice_id!)!.status).toBe('issued');
    expect(alertas('quote_paid_invoice_mismatch').some((x) => x.message.includes(q.number))).toBe(true);
  });
});

describe('Stripe', () => {
  it('factura anulada con un abono total: no se puede pagar', async () => {
    const a = factura(24200);
    await abonar(a.id, 0);
    const r = await enlace(a.id);
    expect(r.status, JSON.stringify(r.json)).toBe(400);
    expect(getInvoice(a.id)!.stripe_session_id).toBeNull();
  });
  it('abono parcial: se cobra lo que queda', async () => {
    const a = factura(24200);
    await abonar(a.id, 18150);
    const r = await enlace(a.id);
    expect(r.status).toBe(200);
    expect(sesiones.get(getInvoice(a.id)!.stripe_session_id!)!.amount).toBe(18150);
  });
  it('el abono cierra el enlace que ya estaba abierto', async () => {
    const a = factura(24200);
    await enlace(a.id);
    const s = getInvoice(a.id)!.stripe_session_id!;
    await abonar(a.id, 18150);
    await vi.waitFor(() => expect(sesiones.get(s)!.status).toBe('expired'));
  });
  it('si el enlace no se cierra a tiempo y se paga el total anterior, avisa y no cobra la factura', async () => {
    const a = factura(24200);
    await enlace(a.id);
    const id = getInvoice(a.id)!.stripe_session_id!;
    paga(id);
    await abonar(a.id, 0);
    expect(await webhook('checkout.session.completed', evento(id))).toBe(200);
    expect(getInvoice(a.id)!.status).toBe('issued');
    expect(alertas('stripe_importe_descuadrado').some((x) => x.message.includes(id))).toBe(true);
  });
  it('un enlace abierto con el importe anterior se cambia por otro con el correcto', async () => {
    const a = factura(24200);
    await enlace(a.id);
    const viejo = getInvoice(a.id)!.stripe_session_id!;
    stripeCaido = true; // el cierre al rectificar no llega a Stripe
    await abonar(a.id, 18150);
    await new Promise((r) => setTimeout(r, 20));
    stripeCaido = false;
    expect((await enlace(a.id)).status).toBe(200);
    const nuevo = getInvoice(a.id)!.stripe_session_id!;
    expect(nuevo).not.toBe(viejo);
    expect(sesiones.get(viejo)!.status).toBe('expired');
    expect(sesiones.get(nuevo)!.amount).toBe(18150);
  });
  it('se paga la diferencia: factura y abono quedan saldados', async () => {
    const a = factura(24200);
    const rec = await abonar(a.id, 18150);
    await enlace(a.id);
    const id = getInvoice(a.id)!.stripe_session_id!;
    paga(id);
    await webhook('checkout.session.completed', evento(id));
    expect(getInvoice(a.id)!.status).toBe('paid');
    expect(getInvoice(rec.id)).toMatchObject({ status: 'paid', paid_at: getInvoice(a.id)!.paid_at });
  });
  it('tarjeta rechazada: la factura sigue pendiente y se paga con el mismo enlace', async () => {
    const a = factura(24200);
    await enlace(a.id);
    const id = getInvoice(a.id)!.stripe_session_id!;
    expect(await webhook('payment_intent.payment_failed', { id: `pi_${id}`, status: 'requires_payment_method', metadata: { invoiceId: a.id } })).toBe(200);
    expect(getInvoice(a.id)).toMatchObject({ status: 'issued', stripe_pending_session: null });
    expect((await enlace(a.id)).json.url).toContain(id);
    paga(id);
    await webhook('checkout.session.completed', evento(id));
    expect(getInvoice(a.id)!.status).toBe('paid');
  });
  it('el aviso no llega: el repaso lo cobra, y el aviso tardío y repetido no cambian nada', async () => {
    const a = factura(24200);
    await enlace(a.id);
    const id = getInvoice(a.id)!.stripe_session_id!;
    expect(await repasarPagosStripe()).toBe(0);
    paga(id);
    stripeCaido = true;
    expect(await repasarPagosStripe()).toBe(0);
    stripeCaido = false;
    expect(await repasarPagosStripe()).toBe(1);
    const cobrada = getInvoice(a.id)!;
    expect(cobrada).toMatchObject({ status: 'paid', payment_method: 'stripe' });
    await webhook('checkout.session.completed', evento(id));
    await webhook('checkout.session.completed', evento(id));
    expect(getInvoice(a.id)).toEqual(cobrada);
    expect(alertas('stripe_cobro_duplicado').some((x) => x.message.includes(id))).toBe(false);
  });
  it('el repaso no vuelve a preguntar por una sesión caducada', async () => {
    const a = factura(24200);
    await enlace(a.id);
    sesiones.get(getInvoice(a.id)!.stripe_session_id!)!.status = 'expired';
    await repasarPagosStripe();
    const antes = consultas;
    sesiones.forEach((x) => (x.status = x.status === 'open' ? 'expired' : x.status));
    await repasarPagosStripe();
    const segunda = consultas - antes;
    await repasarPagosStripe();
    expect(consultas - antes).toBe(segunda);
  });
});

describe('lo que ve el cliente', () => {
  it('rectificada por completo: sin nada que pagar en el presupuesto ni en la cuenta', async () => {
    const q = await presupuestoAceptado();
    const inv = issueInvoice(q.deposit_invoice_id!)!;
    expect(paymentInstructions(getQuote(q.id)!)!.amountCents).toBe(24200);
    const enBandeja = async () => (await listarPendientes()).pendientes.some((i) => i.id === `cobro:${q.id}`);
    expect(await enBandeja()).toBe(true);
    await abonar(inv.id, 0);
    expect(await enBandeja()).toBe(false);
    expect(paymentInstructions(getQuote(q.id)!)).toMatchObject({ amountCents: 0, cardPayment: false });
    const c = await cliente(q.workspace_id!);
    const r = (await c.get('overview')).json;
    expect(r.balance).toMatchObject({ dueCents: 0, overdueCents: 0 });
    const f = r.invoices.find((i: Json) => i.id === inv.id);
    expect(f).toMatchObject({ pendingCents: 0, cardPayment: false, overdue: false, stripeUrl: null });
    expect((await c.post(`invoices/${inv.id}/transfer-notice`)).status).toBe(409);
    expect((await c.post(`invoices/${inv.id}/stripe-link`)).status).toBe(409);
  });
  it('anulada: el presupuesto deja de pedir el pago', async () => {
    const q = await presupuestoAceptado();
    const inv = issueInvoice(q.deposit_invoice_id!)!;
    expect((await api('PATCH', `/api/invoices/${inv.id}`, { status: 'void' })).status).toBe(200);
    expect(paymentInstructions(getQuote(q.id)!)).toMatchObject({ amountCents: 0, cardPayment: false });
    const c = await cliente(q.workspace_id!);
    expect((await c.post(`quotes/${q.id}/transfer-notice`)).status).toBe(409);
    expect(alertas('quote_transfer_notified')).toHaveLength(0);
  });
  it('el abono de una factura pagada no se paga ni admite el aviso de transferencia', async () => {
    const a = factura(24200);
    markIssuedInvoicePaid(a.id, 'bank_transfer');
    const rec = await abonar(a.id, 0);
    const c = await cliente(a.workspace_id);
    const f = (await c.get('overview')).json.invoices.find((i: Json) => i.id === rec.id);
    expect(f).toMatchObject({ pendingCents: 0, cardPayment: false, overdue: false });
    expect((await c.post(`invoices/${rec.id}/transfer-notice`)).status).toBe(409);
    expect(alertas('portal_invoice_transfer_notified')).toHaveLength(0);
  });
  it('abono parcial: se pide lo que queda', async () => {
    const a = factura(24200);
    await abonar(a.id, 18150);
    const r = (await (await cliente(a.workspace_id)).get('overview')).json;
    expect(r.balance.dueCents).toBe(18150);
    expect(r.invoices.find((i: Json) => i.id === a.id)).toMatchObject({ totalCents: 24200, pendingCents: 18150 });
  });
});

describe('cobro registrado a mano de una factura rectificada', () => {
  const DIA = 86_400_000;
  /** Emitidas hace `dias` días, para poder cobrarlas con una fecha anterior o posterior a la corrección. */
  async function rectificada(queda: number) {
    const a = factura(24200);
    updateInvoice(a.id, { issued_at: Date.now() - 20 * DIA });
    const rec = await abonar(a.id, queda);
    updateInvoice(rec.id, { issued_at: Date.now() - 10 * DIA });
    return { a, rec };
  }
  const cobrar = (id: string, body: Json = {}) => api('PATCH', `/api/invoices/${id}`, { status: 'paid', paymentMethod: 'bank_transfer', ...body });
  /** [por cobrar, por devolver] de la factura y su rectificativa. */
  const saldo = (...ids: string[]) => {
    const s = saldosDeFacturas(ids.map((i) => getInvoice(i)!));
    const suma = (m: Map<string, number>) => [...m.values()].reduce((x, y) => x + y, 0);
    return [suma(s.porCobrar), suma(s.porDevolver)];
  };

  it.each([
    ['abono parcial', 18150],
    ['aumento', 30000],
  ])('%s: se cobra lo pendiente y no queda nada por cobrar ni por devolver', async (_caso, queda) => {
    const { a, rec } = await rectificada(queda);
    const r = await cobrar(a.id);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.invoice.pending_cents).toBe(0);
    expect(getInvoice(rec.id)).toMatchObject({ status: 'paid', payment_method: 'bank_transfer', paid_at: getInvoice(a.id)!.paid_at });
    expect(saldo(a.id, rec.id)).toEqual([0, 0]);
    // La transferencia, leída después del banco, es ese mismo cobro: ni avisa ni se duplica.
    await llega(ingreso(queda, a.number!));
    expect(alertas('qonto_importe_distinto').filter((x) => x.message.includes(a.number!))).toEqual([]);
    expect(alertas('qonto_cobro_duplicado').filter((x) => x.message.includes(a.number!))).toEqual([]);
  });

  it.each([
    ['abono parcial', 18150, [0, 6050]],
    ['aumento', 30000, [5800, 0]],
  ])('%s, pagada por su total antes de corregirla: la rectificativa sigue pendiente', async (_caso, queda, esperado) => {
    for (const body of [{ paidAt: Date.now() - 15 * DIA }, { paidCents: 24200 }]) {
      const { a, rec } = await rectificada(queda as number);
      expect((await cobrar(a.id, body)).status).toBe(200);
      expect(getInvoice(rec.id)!.status).toBe('issued');
      expect(saldo(a.id, rec.id)).toEqual(esperado);
    }
  });

  it('el importe indicado tiene que ser el pendiente o el total', async () => {
    const { a, rec } = await rectificada(18150);
    const mal = await cobrar(a.id, { paidCents: 20000 });
    expect(mal.status).toBe(409);
    expect(mal.json.code).toBe('amount_mismatch');
    expect(getInvoice(a.id)!.status).toBe('issued');
    expect((await cobrar(a.id, { paidCents: 18150 })).status).toBe(200);
    expect(getInvoice(rec.id)!.status).toBe('paid');
    const sinCorregir = factura(24200);
    expect((await cobrar(sinCorregir.id, { paidCents: 100 })).json.code).toBe('amount_mismatch');
    expect((await cobrar(sinCorregir.id, { paidCents: 24200 })).status).toBe(200);
  });

  it('abono total: no se marca como cobrada sin decir que se pagó', async () => {
    const { a, rec } = await rectificada(0);
    const mal = await cobrar(a.id);
    expect(mal.status).toBe(409);
    expect(mal.json.code).toBe('nothing_due');
    expect((await cobrar(a.id, { paidCents: 24200 })).status).toBe(200);
    expect(saldo(a.id, rec.id)).toEqual([0, 24200]);
  });

  it('desde el presupuesto: el cobro salda la factura y su rectificativa', async () => {
    const q = await presupuestoAceptado();
    const inv = issueInvoice(q.deposit_invoice_id!)!;
    const rec = await abonar(inv.id, 10000);
    expect((await api('POST', `/api/quotes/${q.id}/paid`)).status).toBe(200);
    expect(getInvoice(inv.id)!.status).toBe('paid');
    expect(getInvoice(rec.id)!.status).toBe('paid');
    expect(saldo(inv.id, rec.id)).toEqual([0, 0]);
  });

  // Ese dinero no saldría en la contabilidad: la factura es lo único que lo recoge.
  it('desde el presupuesto: con la factura anulada o compensada no se registra el cobro', async () => {
    const anulado = await presupuestoAceptado();
    expect((await api('PATCH', `/api/invoices/${issueInvoice(anulado.deposit_invoice_id!)!.id}`, { status: 'void' })).status).toBe(200);
    const compensado = await presupuestoAceptado();
    const inv = issueInvoice(compensado.deposit_invoice_id!)!;
    await abonar(inv.id, 0);
    for (const [q, code] of [[anulado, 'invoice_void'], [compensado, 'nothing_due']] as const) {
      const r = await api('POST', `/api/quotes/${q.id}/paid`);
      expect([r.status, r.json.code]).toEqual([409, code]);
      expect(getQuote(q.id)).toMatchObject({ paid_at: null, recurring_activated_at: null });
    }
    // Lo pagó antes de corregirla: el cobro se registra en la factura y el presupuesto queda cobrado.
    expect((await cobrar(inv.id, { paidCents: 24200 })).status).toBe(200);
    expect(getQuote(compensado.id)!.paid_at).toBeTruthy();
  });
});

describe('impago con un pago por confirmar', () => {
  /** Cuenta vencida, avisada y con el plazo de suspensión cumplido. */
  function aPuntoDeSuspender() {
    const a = factura(24200);
    const t = Date.now();
    updateInvoice(a.id, { due_at: t - 40 * 86_400_000 });
    updateWorkspace(a.workspace_id, { dunning_stage: 1, dunning_since: t });
    negocioRun('INSERT INTO avisos_impago (workspace_id, etapa, invoice_id, intento_en, enviado_en, limite_en) VALUES (?, 1, ?, ?, ?, ?)', a.workspace_id, a.id, t - 2, t - 2, t - 1);
    return a;
  }
  const etapa = (id: string) => (getWorkspace(getInvoice(id)!.workspace_id) as Json).dunning_stage;

  it('sin ningún pago, suspende', () => {
    const a = aPuntoDeSuspender();
    dunningTick(Date.now());
    expect(etapa(a.id)).toBe(2);
  });
  it('ha pagado de más y nadie lo ha resuelto: no suspende y avisa; con un pago de menos, sí', async () => {
    const a = aPuntoDeSuspender();
    const b = aPuntoDeSuspender();
    await llega(ingreso(30000, a.number!));
    await llega(ingreso(10000, b.number!));
    dunningTick(Date.now());
    expect(etapa(a.id)).toBe(1);
    expect(etapa(b.id)).toBe(2);
    expect(alertas('overdue_unconfirmed').filter((x) => x.message.includes(a.number!))).toHaveLength(1);
  });
  it('pago de Stripe en curso, o transferencia notificada hace poco: espera', () => {
    const a = aPuntoDeSuspender();
    const b = aPuntoDeSuspender();
    const c = aPuntoDeSuspender();
    updateInvoice(a.id, { stripe_pending_session: 'cs_live_x' });
    negocioRun('UPDATE workspace_invoices SET transfer_notified_at = ? WHERE id = ?', Date.now() - 6 * 86_400_000, b.id);
    negocioRun('UPDATE workspace_invoices SET transfer_notified_at = ? WHERE id = ?', Date.now() - 8 * 86_400_000, c.id);
    dunningTick(Date.now());
    expect([a, b, c].map((x) => etapa(x.id))).toEqual([1, 1, 2]);
  });
  it('sin leer el banco desde hace más de un día: no suspende a nadie; al volver a leerlo, sigue', async () => {
    const a = aPuntoDeSuspender();
    setSetting('qontoUltimaLectura', String(Date.now() - 2 * 86_400_000));
    dunningTick(Date.now());
    expect(etapa(a.id)).toBe(1);
    await llega();
    dunningTick(Date.now());
    expect(etapa(a.id)).toBe(2);
  });
});
