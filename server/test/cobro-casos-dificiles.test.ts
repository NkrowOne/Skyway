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
import { estadoAviso } from '../src/avisosimpago';
import { dunningTick, workspaceOverdueCents } from '../src/billingauto';
import { savePortalSettings } from '../src/brandmail';
import { cobrosRetiradosDe } from '../src/cobroretirado';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createInvoice, createUser, createWorkspaceRow, getInvoice, getWorkspace, initDb, insertApiToken, insertPortalKey, listAlerts, listUsers, negocioAll, negocioRun, resolveAlert, setSetting, updateInvoice, updateWorkspace } from '../src/db';
import { diaMadrid } from '../src/fechamadrid';
import { generatePortalKey } from '../src/portalauth';
import { listarPendientes } from '../src/pendientes';
import { fijarFetchQontoParaPruebas, guardarClaveQonto } from '../src/qonto';
import { QuoteRow, acceptQuote, createQuote, getQuote, paymentInstructions, quotesTick, sendQuote, updateQuote } from '../src/quotes';
import { invoicePdf, issueInvoice, markIssuedInvoicePaid, repasarPagosStripe } from '../src/routes/billing';
import { saldosDeFacturas } from '../src/saldofacturas';
import { leerCobros } from '../src/scheduler';
import { olvidarSesionesParaPruebas } from '../src/sesionesstripe';
import { olvidarLecturaParaPruebas, sincronizarQonto } from '../src/transferencias';
import { hashPassword, hmacSha256, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';
import { textoPdf } from './textopdf';

type Json = any;

let app: FastifyInstance;
let admin: Record<string, string> = {};
/** La misma persona con la sesión del navegador: hay acciones que no admiten un token. */
let sesion: Record<string, string> = {};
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
/** Sesión que Stripe no sabe leer, aunque conteste por las demás. */
let stripeFalla = '';
/** Sesiones que no son de la clave actual: Stripe contesta 404, como con las creadas en pruebas. */
const deOtraClave = new Set<string>();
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
  if (!m || !s || deOtraClave.has(m[1])) return json(404, { error: { code: 'resource_missing', message: 'no existe' } });
  if (m[2]) {
    if (s.status !== 'open') return json(400, { error: { message: 'cerrada' } });
    s.status = 'expired';
    return json(200, { id: m[1], status: 'expired' });
  }
  if (m[1] === stripeFalla) return json(500, { error: { message: 'fallo interno' } });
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
const api = async (method: 'POST' | 'PATCH', url: string, body: unknown = {}, quien = admin) => {
  const r = await app.inject({ method, url, headers: { ...quien, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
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
  const sitio = { 'sec-fetch-site': 'same-origin' };
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: sitio, payload: { email: u.email, password: 'contraseña-de-prueba-1' } });
  sesion = { cookie: String([r.headers['set-cookie']].flat()[0]).split(';')[0], ...sitio };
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
    const aviso = alertas('stripe_importe_descuadrado').find((x) => x.explanation?.includes(id));
    expect(aviso?.message).toBe(`Factura ${getInvoice(a.id)!.number}: se han cobrado 242,00\u00a0€ y quedaban 0,00\u00a0€ por pagar.`);
  });
  it('un pago de más avisa con la factura y sin el código de Stripe en la primera frase', async () => {
    const a = factura(24200);
    await enlace(a.id);
    const id = getInvoice(a.id)!.stripe_session_id!;
    markIssuedInvoicePaid(a.id, 'bank_transfer', Date.now());
    paga(id);
    expect(await webhook('checkout.session.completed', evento(id))).toBe(200);
    const aviso = alertas('stripe_cobro_duplicado').find((x) => x.explanation?.includes(id));
    expect(aviso?.message).toBe(`La factura ${getInvoice(a.id)!.number}, que ya estaba cobrada (transferencia), se ha cobrado otra vez con Stripe.`);
    // La sesión que guardaba la factura era este mismo enlace, no otro pago.
    expect(aviso?.explanation).toMatch(new RegExp(`Pago en Stripe: ${id}\\.$`));
  });
  it('dos pagos con tarjeta de la misma factura: el aviso lleva los dos códigos', async () => {
    const a = factura(24200);
    await enlace(a.id);
    const primero = getInvoice(a.id)!.stripe_session_id!;
    paga(primero);
    expect(await webhook('checkout.session.completed', evento(primero))).toBe(200);
    const segundo = `${primero}b`;
    sesiones.set(segundo, { ...sesiones.get(primero)! });
    expect(await webhook('checkout.session.completed', evento(segundo))).toBe(200);
    const aviso = alertas('stripe_cobro_duplicado').find((x) => x.explanation?.includes(segundo));
    expect(aviso?.message).toBe(`La factura ${getInvoice(a.id)!.number}, que ya estaba cobrada (tarjeta), se ha cobrado otra vez con Stripe.`);
    expect(aviso?.explanation).toMatch(new RegExp(`Pago en Stripe: ${segundo}\\. Pago anterior: ${primero}\\.$`));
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
  it('el aviso dos veces, el repaso, el cobro a mano y la tarea periódica, todo a la vez: un cobro y un inicio', async () => {
    const q0 = createQuote(
      {
        customerName: 'Cliente SL', email: `c${++n}@nuevo.test`, title: 'Web y cuota', recurringStart: 'on_payment',
        lines: [
          { label: 'Web', qty: 1, unitCents: 20000, taxRate: 21, period: 'once' },
          { label: 'Mantenimiento', qty: 1, unitCents: 1900, taxRate: 21, period: 'monthly' },
        ],
      },
      'admin@example.com',
    );
    const e = (await sendQuote(q0, { sendEmail: false }, 'admin@example.com')).quote;
    acceptQuote(e, { version: e.version, name: 'Ana', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL }, { via: 'client_link', ip: '', ua: '', userId: null });
    const q = getQuote(q0.id)!;
    const inv = issueInvoice(q.deposit_invoice_id!)!;
    await enlace(inv.id);
    const id = getInvoice(inv.id)!.stripe_session_id!;
    paga(id);
    const r = await Promise.all([
      webhook('checkout.session.completed', evento(id)),
      webhook('checkout.session.completed', evento(id)),
      repasarPagosStripe(),
      api('POST', `/api/quotes/${q.id}/paid`),
      quotesTick(),
      quotesTick(),
    ]);
    expect(r[0]).toBe(200);
    expect(r[1]).toBe(200);
    await quotesTick();
    const fin = getQuote(q.id)!;
    expect(fin.paid_at).not.toBeNull();
    expect(fin.recurring_activated_at).not.toBeNull();
    expect(getInvoice(inv.id)!.status).toBe('paid');
    expect(negocioAll('SELECT id FROM workspace_subscriptions WHERE workspace_id = ?', fin.workspace_id)).toHaveLength(1);
    const hechos = negocioAll<{ type: string }>('SELECT type FROM quote_events WHERE quote_id = ?', q.id).map((x) => x.type);
    expect(hechos.filter((t) => t === 'paid')).toHaveLength(1);
    expect(hechos.filter((t) => t === 'recurring_activated')).toHaveLength(1);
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

  describe('el servidor vuelve tras unas horas parado y el cliente pagó mientras tanto (A-48)', () => {
    /** Como recién arrancado: la última lectura es de antes de la parada. */
    function vuelve(horas = 3) {
      olvidarLecturaParaPruebas();
      olvidarSesionesParaPruebas();
      const antes = String(Date.now() - horas * 3_600_000);
      setSetting('qontoUltimaLectura', antes);
      setSetting('stripeUltimoRepaso', antes);
    }
    const avisos = (id: string) => negocioAll<Json>('SELECT etapa FROM avisos_impago WHERE workspace_id = ? ORDER BY etapa', getInvoice(id)!.workspace_id).map((x) => x.etapa);

    it('ni suspende ni termina el contrato antes de leer el banco; al leerlo, la factura queda pagada', async () => {
      const a = aPuntoDeSuspender();
      const b = aPuntoDeSuspender();
      updateInvoice(b.id, { due_at: Date.now() - 90 * 86_400_000 });
      updateWorkspace(b.workspace_id, { dunning_stage: 2 });
      negocioRun('UPDATE avisos_impago SET etapa = 2 WHERE workspace_id = ?', b.workspace_id);
      const c = aPuntoDeSuspender();
      vuelve();
      dunningTick(Date.now());
      expect([a, b, c].map((x) => etapa(x.id))).toEqual([1, 2, 1]);
      await llega(ingreso(24200, a.number!), ingreso(24200, b.number!));
      dunningTick(Date.now());
      expect([a, b].map((x) => getInvoice(x.id)!.status)).toEqual(['paid', 'paid']);
      // Quien no ha pagado se suspende en cuanto se sabe.
      expect([a, b, c].map((x) => etapa(x.id))).toEqual([0, 0, 2]);
    });
    it('tampoco envía el primer aviso de una factura vencida', async () => {
      const a = factura(24200);
      const b = factura(24200);
      for (const x of [a, b]) updateInvoice(x.id, { due_at: Date.now() - 2 * 86_400_000 });
      vuelve();
      dunningTick(Date.now());
      expect([a, b].map((x) => etapa(x.id))).toEqual([0, 0]);
      expect(avisos(a.id)).toEqual([]);
      await llega(ingreso(24200, a.number!));
      dunningTick(Date.now());
      expect([a, b].map((x) => etapa(x.id))).toEqual([0, 1]);
    });
    it('si pagó con tarjeta y el aviso de Stripe todavía no ha llegado, tampoco', async () => {
      const a = aPuntoDeSuspender();
      const b = aPuntoDeSuspender();
      for (const x of [a, b]) await enlace(x.id);
      paga(getInvoice(a.id)!.stripe_session_id!);
      vuelve();
      await llega(); // el banco ya se ha leído; Stripe, no
      dunningTick(Date.now());
      expect([a, b].map((x) => etapa(x.id))).toEqual([1, 1]);
      stripeCaido = true;
      await repasarPagosStripe();
      dunningTick(Date.now());
      expect([a, b].map((x) => etapa(x.id))).toEqual([1, 1]);
      stripeCaido = false;
      await repasarPagosStripe();
      dunningTick(Date.now());
      expect([a, b].map((x) => etapa(x.id))).toEqual([0, 2]);
    });
    it('una sesión que Stripe no sabe leer no deja sin mirar a las demás', async () => {
      const a = aPuntoDeSuspender();
      const b = aPuntoDeSuspender();
      for (const x of [a, b]) await enlace(x.id);
      paga(getInvoice(a.id)!.stripe_session_id!);
      vuelve();
      await llega();
      stripeFalla = getInvoice(b.id)!.stripe_session_id!;
      await repasarPagosStripe();
      stripeFalla = '';
      dunningTick(Date.now());
      expect(getInvoice(a.id)!.status).toBe('paid');
      expect([a, b].map((x) => etapa(x.id))).toEqual([0, 1]);
    });
    it('tres sesiones que Stripe no conoce (creadas con otra clave) no detienen el repaso', async () => {
      const perdidas = [aPuntoDeSuspender(), aPuntoDeSuspender(), aPuntoDeSuspender()];
      const a = aPuntoDeSuspender();
      // La pagada, la última en preguntarse: el repaso va de la emitida más tarde a la más antigua.
      updateInvoice(a.id, { issued_at: Date.now() - 400 * 86_400_000 });
      for (const x of [...perdidas, a]) await enlace(x.id);
      paga(getInvoice(a.id)!.stripe_session_id!);
      for (const x of perdidas) deOtraClave.add(getInvoice(x.id)!.stripe_session_id!);
      vuelve(26);
      await llega();
      await repasarPagosStripe();
      expect(getInvoice(a.id)!.status).toBe('paid');
      // El repaso cuenta como terminado: ni queda parado ni se avisa de que Stripe no contesta.
      dunningTick(Date.now());
      expect([...perdidas, a].map((x) => etapa(x.id))).toEqual([2, 2, 2, 0]);
      for (const x of perdidas) expect(alertas('overdue_unconfirmed').some((y) => y.message.includes(x.number!))).toBe(false);
    });
    it('Stripe lleva más de un día sin contestar: no suspende y avisa a la administración', async () => {
      const a = aPuntoDeSuspender();
      await enlace(a.id);
      vuelve(26);
      await llega();
      dunningTick(Date.now());
      expect(etapa(a.id)).toBe(1);
      expect(alertas('overdue_unconfirmed').some((x) => x.message.includes(`no es posible comprobar si la factura ${a.number} está pagada`))).toBe(true);
    });
    it('una lectura de hace más de un cuarto de hora no vale: también si es la red lo que ha fallado', async () => {
      const a = aPuntoDeSuspender();
      await llega();
      dunningTick(Date.now() + 16 * 60_000);
      expect(etapa(a.id)).toBe(1);
      dunningTick(Date.now() + 14 * 60_000);
      expect(etapa(a.id)).toBe(2);
    });
    it('cada ciclo lee antes el banco y Stripe', async () => {
      const a = aPuntoDeSuspender();
      const b = aPuntoDeSuspender();
      await enlace(b.id);
      paga(getInvoice(b.id)!.stripe_session_id!);
      vuelve();
      movimientos = [ingreso(24200, a.number!)];
      await leerCobros();
      dunningTick(Date.now());
      expect([a, b].map((x) => getInvoice(x.id)!.status)).toEqual(['paid', 'paid']);
    });
  });
});

describe('cobro que el banco devuelve al cliente', () => {
  const retirar = (id: string, body: Json, quien = sesion) => api('POST', `/api/invoices/${id}/withdrawn-payment`, { withdrawnOn: diaMadrid(Date.now()), ...body }, quien);
  const reclamada = (amountCents = 24200) => ({ reason: 'reclamacion', amountCents });
  /** Factura pagada con tarjeta: su sesión de Stripe y su cargo. */
  async function pagadaConTarjeta(inv = factura()) {
    await enlace(inv.id);
    const cs = getInvoice(inv.id)!.stripe_session_id!;
    paga(cs);
    expect(await webhook('checkout.session.completed', evento(cs))).toBe(200);
    expect(getInvoice(inv.id)!.status).toBe('paid');
    negocioRun('UPDATE stripe_cobros SET charge_id = ?, fee_cents = 60, amount_cents = 24200, net_cents = 24140 WHERE session_id = ?', `ch_${cs}`, cs);
    return { inv: getInvoice(inv.id)!, cs };
  }
  /** Transferencia recibida hoy: la fecha de la devolución no puede ser anterior. */
  const ingresoHoy = (importeCents: number, referencia: string) => ({ ...ingreso(importeCents, referencia), settled_at: new Date().toISOString() });
  const perdida = (cs: string) => webhook('charge.dispute.closed', { id: `dp_${cs}`, charge: `ch_${cs}`, payment_intent: `pi_${cs}`, amount: 24200, currency: 'eur', reason: 'fraudulent', status: 'lost' });

  it('la factura vuelve a estar pendiente siete días, con su número y su PDF; su aviso se resuelve', async () => {
    const { inv, cs } = await pagadaConTarjeta();
    await perdida(cs);
    const aviso = () => alertas('stripe_disputa').find((a) => a.message.includes(inv.number!))!;
    expect(aviso().resolved_at).toBeNull();
    const pdf = textoPdf(await invoicePdf({ ...inv, status: 'issued', payment_method: null, paid_at: null }));
    const r = await retirar(inv.id, reclamada());
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const ahora = getInvoice(inv.id)!;
    expect(ahora).toMatchObject({ status: 'issued', number: inv.number, total_cents: 24200, lines: inv.lines, issued_at: inv.issued_at, paid_at: null, payment_method: null, stripe_session_id: null, stripe_url: null });
    expect(Math.round((ahora.due_at! - Date.now()) / 86_400_000)).toBe(7);
    expect(r.json.invoice.pending_cents).toBe(24200);
    expect(aviso().resolved_at).not.toBeNull();
    // El vencimiento impreso es el de siempre: el plazo nuevo no cambia la factura.
    updateInvoice(inv.id, { due_at: Date.now() + 90 * 86_400_000 });
    expect(textoPdf(await invoicePdf(getInvoice(inv.id)!))).toBe(pdf);
  });

  it('el mismo pago reenviado por Stripe no la da por pagada; un pago nuevo, sí, y sin aviso de duplicado', async () => {
    const { inv, cs } = await pagadaConTarjeta();
    await retirar(inv.id, reclamada());
    expect(await webhook('checkout.session.completed', evento(cs))).toBe(200);
    await repasarPagosStripe();
    expect(getInvoice(inv.id)!.status).toBe('issued');
    const r = await enlace(inv.id);
    const otra = getInvoice(inv.id)!.stripe_session_id!;
    expect(r.status).toBe(200);
    expect(otra).not.toBe(cs);
    paga(otra);
    await webhook('checkout.session.completed', evento(otra));
    // El aviso antiguo, también después de volver a pagarla.
    await webhook('checkout.session.completed', evento(cs));
    expect(getInvoice(inv.id)).toMatchObject({ status: 'paid', payment_method: 'stripe', stripe_session_id: otra });
    expect(alertas('stripe_cobro_duplicado').filter((a) => a.message.includes(inv.number!))).toHaveLength(0);
  });

  it('se vuelve a pagar por transferencia con el mismo número', async () => {
    const a = factura();
    await llega(ingresoHoy(24200, a.number!));
    expect(getInvoice(a.id)!.status).toBe('paid');
    expect((await retirar(a.id, { reason: 'transferencia_devuelta', amountCents: 24200 })).status).toBe(200);
    await llega(ingresoHoy(24200, a.number!));
    expect(getInvoice(a.id)).toMatchObject({ status: 'paid', payment_method: 'bank_transfer' });
    expect(alertas('qonto_cobro_duplicado').filter((x) => x.message.includes(a.number!))).toHaveLength(0);
  });

  it('el pago nuevo anotado a mano antes de leer el banco no es un duplicado; uno más después, sí', async () => {
    const a = factura();
    const duplicados = () => alertas('qonto_cobro_duplicado').filter((x) => x.message.includes(a.number!));
    await llega(ingresoHoy(24200, a.number!));
    await retirar(a.id, { reason: 'transferencia_devuelta', amountCents: 24200 });
    markIssuedInvoicePaid(a.id, 'bank_transfer');
    await llega(ingresoHoy(24200, a.number!));
    expect(duplicados()).toHaveLength(0);
    await llega(ingresoHoy(24200, a.number!));
    expect(duplicados()).toHaveLength(1);
  });

  it('la transferencia devuelta que se lee tarde no paga la factura otra vez', async () => {
    const hace = (dias: number) => new Date(Date.now() - dias * 86_400_000).toISOString();
    const a = factura();
    // Qonto no responde: el cobro se anota a mano y, días después, también su devolución.
    markIssuedInvoicePaid(a.id, 'bank_transfer', Date.now() - 5 * 86_400_000);
    expect((await retirar(a.id, { reason: 'transferencia_devuelta', amountCents: 24200 })).status).toBe(200);
    await llega({ ...ingreso(24200, a.number!), settled_at: hace(5) });
    expect(getInvoice(a.id)!.status).toBe('issued');
    // El pago nuevo, sí; y otro más avisa.
    await llega(ingresoHoy(24200, a.number!));
    expect(getInvoice(a.id)!.status).toBe('paid');
    const duplicados = () => alertas('qonto_cobro_duplicado').filter((x) => x.message.includes(a.number!));
    expect(duplicados()).toHaveLength(0);
    await llega(ingresoHoy(24200, a.number!));
    expect(duplicados()).toHaveLength(1);
  });

  it('pagada dos veces, una devuelta y las dos leídas tarde: la otra paga la factura', async () => {
    const hace = (dias: number) => new Date(Date.now() - dias * 86_400_000).toISOString();
    const a = factura();
    const duplicados = () => alertas('qonto_cobro_duplicado').filter((x) => x.message.includes(a.number!));
    markIssuedInvoicePaid(a.id, 'bank_transfer', Date.now() - 5 * 86_400_000);
    await retirar(a.id, { reason: 'transferencia_devuelta', amountCents: 24200 });
    await llega({ ...ingreso(24200, a.number!), settled_at: hace(5) });
    await llega({ ...ingreso(24200, a.number!), settled_at: hace(3) });
    expect(getInvoice(a.id)!.status).toBe('paid');
    expect(duplicados()).toHaveLength(0);
    await llega(ingresoHoy(24200, a.number!));
    expect(duplicados()).toHaveLength(1);
  });

  it('repetir la petición no la retira dos veces ni mueve el plazo', async () => {
    const { inv } = await pagadaConTarjeta();
    await retirar(inv.id, reclamada());
    const vence = getInvoice(inv.id)!.due_at;
    expect((await retirar(inv.id, reclamada())).status).toBe(200);
    expect(getInvoice(inv.id)!.due_at).toBe(vence);
    expect(cobrosRetiradosDe(inv.id)).toHaveLength(1);
  });

  it('solo lo que se cobró, como se cobró y con una fecha posible', async () => {
    const { inv } = await pagadaConTarjeta();
    const no = async (body: Json, code: string) => expect((await retirar(inv.id, { ...reclamada(), ...body })).json.code).toBe(code);
    await no({ amountCents: 12000 }, 'amount_mismatch');
    await no({ withdrawnOn: diaMadrid(Date.now() + 86_400_000) }, 'validation');
    await no({ withdrawnOn: diaMadrid(Date.now() - 86_400_000) }, 'validation');
    await no({ withdrawnOn: '2026-02-30' }, 'validation');
    await no({ reason: 'otro' }, 'validation');
    const sinCobrar = factura();
    expect((await retirar(sinCobrar.id, reclamada())).json.code).toBe('invoice_not_paid');
    const porBanco = factura();
    markIssuedInvoicePaid(porBanco.id, 'bank_transfer');
    expect((await retirar(porBanco.id, reclamada())).json.code).toBe('payment_method_mismatch');
    const enEfectivo = factura();
    markIssuedInvoicePaid(enEfectivo.id, 'cash');
    expect((await retirar(enEfectivo.id, { reason: 'transferencia_devuelta', amountCents: 24200 })).json.code).toBe('payment_method_mismatch');
    expect([inv, porBanco, enEfectivo].map((f) => getInvoice(f.id)!.status)).toEqual(['paid', 'paid', 'paid']);
  });

  it('lo hace una persona con su sesión: ni un token de administración ni el cliente', async () => {
    const { inv } = await pagadaConTarjeta();
    expect((await retirar(inv.id, reclamada(), admin)).status).toBe(403);
    expect((await retirar(inv.id, reclamada(), {})).status).toBe(401);
    expect(getInvoice(inv.id)!.status).toBe('paid');
  });

  it('rectificada: se debe lo que se había pagado, también para el impago', async () => {
    const ws = cuenta();
    const a = factura(24200, ws);
    const abono = await abonar(a.id, 14200);
    await llega(ingresoHoy(14200, a.number!));
    expect(getInvoice(abono.id)!.status).toBe('paid');
    expect((await retirar(a.id, { reason: 'transferencia_devuelta', amountCents: 24200 })).json.error).toContain('142,00');
    expect((await retirar(a.id, { reason: 'transferencia_devuelta', amountCents: 14200 })).json.invoice.pending_cents).toBe(14200);
    expect(workspaceOverdueCents(ws.id, Date.now() + 8 * 86_400_000)).toBe(14200);
    await llega(ingresoHoy(14200, a.number!));
    expect([a.id, abono.id].map((id) => getInvoice(id)!.status)).toEqual(['paid', 'paid']);
  });

  it('pagada entera y rectificada después: se debe la diferencia, y el abono ya no se devuelve', async () => {
    const a = factura();
    markIssuedInvoicePaid(a.id, 'bank_transfer');
    const abono = await abonar(a.id, 14200);
    expect((await retirar(a.id, { reason: 'transferencia_devuelta', amountCents: 24200 })).json.invoice.pending_cents).toBe(14200);
    const saldos = saldosDeFacturas([getInvoice(a.id)!, getInvoice(abono.id)!]);
    expect([...saldos.porCobrar.values()]).toEqual([14200]);
    expect(saldos.porDevolver.size).toBe(0);
  });

  it('el cliente la ve pendiente y puede pagarla; el historial conserva el pago y su devolución', async () => {
    const { inv } = await pagadaConTarjeta();
    await retirar(inv.id, reclamada());
    const suya = await cliente(inv.workspace_id);
    const [f] = (await suya.get('overview')).json.invoices;
    expect(f).toMatchObject({ status: 'issued', pendingCents: 24200, paidAt: null, cardPayment: true, overdue: false });
    const titulos = (await suya.get('activity')).json.items.map((i: Json) => i.title);
    expect(titulos).toEqual(expect.arrayContaining([`Factura ${inv.number} pagada`, `Pago de la factura ${inv.number} devuelto por el banco`]));
  });

  it('la de un presupuesto: su página vuelve a pedir el pago y admite el aviso de otra transferencia', async () => {
    const q = await presupuestoAceptado();
    const inv = issueInvoice(q.deposit_invoice_id!)!;
    const suya = await cliente(q.workspace_id!);
    expect((await suya.post(`quotes/${q.id}/transfer-notice`)).status).toBe(200);
    await llega(ingresoHoy(24200, q.number));
    expect(paymentInstructions(getQuote(q.id)!)!.paidAt).not.toBeNull();
    expect((await retirar(inv.id, { reason: 'transferencia_devuelta', amountCents: 24200 })).status).toBe(200);
    expect(paymentInstructions(getQuote(q.id)!)).toMatchObject({ amountCents: 24200, paidAt: null, transferNotifiedAt: null, cardPayment: true, invoiceNumber: inv.number });
    expect((await suya.post(`quotes/${q.id}/transfer-notice`)).status).toBe(200);
    // El cliente usa otra vez el número del presupuesto como concepto.
    await llega(ingresoHoy(24200, q.number));
    expect(getInvoice(inv.id)!.status).toBe('paid');
    expect(paymentInstructions(getQuote(q.id)!)!.paidAt).not.toBeNull();
  });

  it('impago: no se avisa ni se suspende hasta que pasa el plazo nuevo', async () => {
    const { inv } = await pagadaConTarjeta();
    // Emitida hace dos meses: con el plazo anterior ya estaría suspendida.
    updateInvoice(inv.id, { issued_at: Date.now() - 60 * 86_400_000, due_at: Date.now() - 53 * 86_400_000 });
    // El aviso de aquel impago no sirve para suspender por este.
    negocioRun('INSERT INTO avisos_impago (workspace_id, etapa, invoice_id, intento_en, enviado_en, limite_en) VALUES (?, 1, ?, 1, 1, 2)', inv.workspace_id, inv.id);
    await retirar(inv.id, reclamada());
    const etapa = () => getWorkspace(inv.workspace_id)!.dunning_stage;
    dunningTick(Date.now() + 6 * 86_400_000);
    expect(etapa()).toBe(0);
    dunningTick(Date.now() + 8 * 86_400_000);
    expect(etapa()).toBe(1);
    expect(estadoAviso(inv.workspace_id, 1, inv.id, Date.now() + 8 * 86_400_000)).toBe('sin_enviar');
  });

  it('el cuadre conserva el cobro y su comisión, y dice que se devolvió', async () => {
    const { inv } = await pagadaConTarjeta();
    const cuadre = async () => (await app.inject({ method: 'GET', url: `/api/accounting/stripe?year=${new Date().getFullYear()}`, headers: admin })).json() as Json;
    const antes = (await cuadre()).totales[0].retirado;
    await retirar(inv.id, reclamada());
    const { cobros, totales } = await cuadre();
    expect(cobros.find((c: Json) => c.invoiceId === inv.id)).toMatchObject({ amountCents: 24200, feeCents: 60, withdrawnAt: expect.any(Number) });
    expect(totales[0].retirado - antes).toBe(24200);
  });
});

describe('Moneda de una factura vinculada a un presupuesto aceptado',()=>{
  it('no cambia moneda tras aceptar, pero sigue dejando editar líneas en borrador',async()=>{
    const q=await presupuestoAceptado();
    const id=q.deposit_invoice_id!;
    const cambio=await api('PATCH',`/api/invoices/${id}`,{currency:'USD'});
    expect(cambio.status).toBe(409);expect(getInvoice(id)?.currency).toBe('EUR');
    const lineas=await api('PATCH',`/api/invoices/${id}`,{lines:[{label:'Concepto corregido',kind:'custom',qty:1,unitCents:20000,taxRate:21}]});
    expect(lineas.status).toBe(200);
  });
  it('una factura histórica en otra moneda no nace cobrada por un pago anterior del mismo importe nominal',async()=>{
    const q=await presupuestoAceptado();
    await llega(ingreso(24200,q.number));
    expect(getQuote(q.id)?.paid_at).not.toBeNull();
    updateInvoice(q.deposit_invoice_id!,{currency:'USD'}); // simula dato de versión anterior
    const inv=issueInvoice(q.deposit_invoice_id!)!;
    expect(inv.status).toBe('issued');expect(inv.paid_at).toBeNull();
    expect(alertas('quote_paid_invoice_mismatch').some(x=>x.message.includes(q.number))).toBe(true);
    expect(paymentInstructions(getQuote(q.id)!)?.cardPayment).toBe(false);
  });
  it('pago real de una factura histórica en otra moneda no confirma el presupuesto ni lo activa',async()=>{
    const q=await presupuestoAceptado();
    updateInvoice(q.deposit_invoice_id!,{currency:'USD'});
    expect(paymentInstructions(getQuote(q.id)!)).toMatchObject({amountCents:0,cardPayment:false});
    const inv=issueInvoice(q.deposit_invoice_id!)!;
    expect(markIssuedInvoicePaid(inv.id,'bank_transfer')?.status).toBe('paid');
    expect(getQuote(q.id)?.paid_at).toBeNull();
    expect(getQuote(q.id)?.recurring_activated_at).toBeNull();
    expect(alertas('quote_paid_invoice_mismatch').some(x=>x.message.includes(q.number))).toBe(true);
  });
  it('el borrador sigue editable pero al aceptar prevalece la moneda de la versión enviada',async()=>{
    const q=createQuote({customerName:'Cliente',email:'version-moneda@example.test',title:'Servicio',currency:'EUR',lines:[{label:'Servicio',qty:1,unitCents:20000,taxRate:21,period:'once'}]},'admin');
    const enviado=(await sendQuote(q,{sendEmail:false},'admin')).quote;
    updateQuote(enviado,{currency:'USD'},'admin');
    expect(getQuote(q.id)?.currency).toBe('USD');
    acceptQuote(getQuote(q.id)!,{version:enviado.version,name:'Ana',taxId:'B12345674',address:'Calle Mayor 1, Madrid',country:'ES',acceptTerms:true,...ACEPTA_LEGAL},{via:'client_link',ip:'',ua:'',userId:null});
    const aceptado=getQuote(q.id)!;
    expect(aceptado.currency).toBe('EUR');expect(getInvoice(aceptado.deposit_invoice_id!)?.currency).toBe('EUR');
  });

});

