/**
 * Renovación anual con la tarjeta guardada, de punta a punta y con la fecha
 * simulada: el cliente la guarda, recibe el aviso 30 días antes, se le cobra lo
 * avisado y nada más, y puede quitarla. Stripe y el correo saliente son dobles.
 */
import './apagados';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ caido: false, incierto: false, enviados: [] as { at: number; to: string; subject: string; text: string }[] }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: unknown, msg: { to: string; subject: string; text: string }) => {
      if (smtp.caido) throw new real.MailError('servidor caído', smtp.incierto);
      smtp.enviados.push({ at: Date.now(), to: msg.to, subject: msg.subject, text: msg.text.replace(/\u00a0/g, ' ') });
    },
  };
});

/** Dominios cuyo correo lleva la propia cuenta, según Mailway. */
const mailway = vi.hoisted(() => ({ dominios: [] as string[] }));
vi.mock('../src/cuentacorreo', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/cuentacorreo')>();
  return {
    ...real,
    vistaCorreoCuenta: async (...a: Parameters<typeof real.vistaCorreoCuenta>) =>
      mailway.dominios.length > 0 ? { enabled: true, domains: mailway.dominios.map((domain) => ({ domain })) } : real.vistaCorreoCuenta(...a),
  };
});

/** El PDF de la factura tarda lo que tarde la máquina, y el correo que anuncia el cargo sale después. */
const pdf = vi.hoisted(() => ({ enCurso: 0 }));
vi.mock('../src/invoicepdf', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/invoicepdf')>();
  return {
    ...real,
    renderInvoicePdf: async (datos: Parameters<typeof real.renderInvoicePdf>[0]) => {
      pdf.enCurso++;
      try {
        return await real.renderInvoicePdf(datos);
      } finally {
        pdf.enCurso--;
      }
    },
  };
});

import { buildApp } from '../src/app';
import { conservarMarcas } from '../src/lineaseditadas';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { avisosRenovacionTick } from '../src/avisorenovacion';
import { billingAutomationTick } from '../src/billingauto';
import { setBillingAutomation } from '../src/billingsettings';
import { fechaCorreo, savePortalSettings } from '../src/brandmail';
import { prepararCargo } from '../src/cargocuota';
import { CobroTarjetaRow, cobroDeFactura, cobroPrevisto } from '../src/cobroprevisto';
import { cobrosTarjetaTick } from '../src/cobrotarjeta';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { clausulaDeCobro, conClausulasDeRenovacion } from '../src/condicionesrenovacion';
import { baseAnualCobrable } from '../src/cuotascobrables';
import {
  closeDb, createInvoice, createPendingCharge, createProduct, createSubscription, createUser, createWorkspaceRow, getInvoice, getWorkspace, initDb, insertApiToken, insertPortalKey, listAudit, negocioAll, negocioGet, negocioRun, reviveDunningSubscriptions, setSetting, setWorkspaceSubscriptionsStatus,
  updateInvoice, updateProduct, updateWorkspace,
} from '../src/db';
import { proximasRenovaciones, recordatoriosRenovacionTick } from '../src/renovaciones';
import { enlaceStripeFactura, sendInvoiceEmail } from '../src/routes/billing';
import { generatePortalKey } from '../src/portalauth';
import { acceptQuote, createQuote, getQuote, getQuoteSettings, quotePublicUrl, saveQuoteSettings, sendQuote } from '../src/quotes';
import { avisoDeStripe } from '../src/stripeavisos';
import { TarjetaRow, permisoTarjeta, retirarTarjeta, tarjetaActiva, tarjetasTick, textoPermiso, textoPermisoCuota } from '../src/tarjetaguardada';
import type { InvoiceLine, InvoiceRow } from '../src/types';
import { hashPassword, hmacSha256, randomToken } from '../src/util';
import { arrancarCon, cortesDe } from './apagados';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const DAY = 86_400_000;
const COMIENZO = new Date(2027, 0, 11, 10).getTime();
const WHSEC = 'whsec_prueba';

interface Sesion { mode: string; customer: string; status: string; invoiceId: string | null; amount: number; guarda: boolean; tipo: string }
interface Intento { id: string; clave: string; customer: string; amount: number; cobroId: string; status: string; tipo: string; error?: Json }
/** Lo que hay en Stripe. `responde` decide qué pasa con el próximo cobro. */
const stripe = {
  sesiones: new Map<string, Sesion>(),
  intentos: [] as Intento[],
  peticiones: [] as URLSearchParams[],
  quitadas: [] as string[],
  responde: 'cobra' as 'cobra' | 'confirmar' | 'rechaza' | 'red' | 'red_tras_cobrar' | 'clave' | 'procesando',
  buscar: true,
  ultimos4: '4242',
  /** Lo que pasa en Skyway mientras Stripe contesta: al cerrar un enlace o al preguntar por un cobro. */
  mientras: null as null | (() => void),
};
const interrumpir = (): void => {
  const f = stripe.mientras;
  stripe.mientras = null;
  f?.();
};

async function fakeStripe(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  if (url.host !== 'api.stripe.com') return json(404, { error: { message: 'sin doble' } });
  const ruta = url.pathname.replace('/v1/', '');
  const p = new URLSearchParams(String(init.body ?? ''));
  if (ruta === 'customers') return json(200, { id: `cus_${p.get('metadata[workspaceId]')?.replace(/\W/g, '')}` });
  if (ruta.startsWith('customers/')) return json(200, { id: ruta.split('/')[1] });
  if (ruta === 'checkout/sessions') {
    const id = `cs_live_${stripe.sesiones.size + 1}`;
    stripe.peticiones.push(p);
    stripe.sesiones.set(id, {
      mode: p.get('mode')!,
      customer: p.get('customer') ?? '',
      status: 'open',
      invoiceId: p.get('metadata[invoiceId]'),
      amount: Number(p.get('line_items[0][price_data][unit_amount]') ?? 0),
      guarda: p.get('mode') === 'setup' || p.get('payment_intent_data[setup_future_usage]') === 'off_session',
      tipo: p.get('allowed_payment_method_types[0]') ?? 'card',
    });
    return json(200, { id, url: `https://checkout.stripe.com/c/pay/${id}` });
  }
  const sesion = /^checkout\/sessions\/(\w+)(\/expire)?$/.exec(ruta);
  if (sesion) {
    const s = stripe.sesiones.get(sesion[1]);
    if (!s) return json(404, { error: {} });
    if (sesion[2]) {
      if (s.status !== 'open') return json(400, { error: {} });
      s.status = 'expired';
      interrumpir();
      return json(200, { id: sesion[1], status: 'expired' });
    }
    const sepa = s.tipo === 'sepa_debit';
    const medio = sepa ? { sepa_debit: { last4: '1332', bank_code: '2100', country: 'ES' } } : { card: { brand: 'visa', last4: stripe.ultimos4, exp_month: 8, exp_year: 2030 } };
    const intento = { id: `pi_${sesion[1]}`, status: 'succeeded', payment_method: { id: `pm_${sesion[1]}`, ...medio }, mandate: sepa ? { id: 'mandate_1', payment_method_details: { sepa_debit: { reference: 'NUBIMIO1' } } } : null };
    const hecha = s.status === 'complete';
    return json(200, {
      id: sesion[1], mode: s.mode, status: s.status, url: s.status === 'open' ? `https://checkout.stripe.com/c/pay/${sesion[1]}` : null, amount_total: s.amount, currency: 'eur',
      payment_status: hecha ? 'paid' : 'unpaid', metadata: { invoiceId: s.invoiceId }, client_reference_id: s.invoiceId,
      payment_intent: hecha && s.mode === 'payment' ? intento : null, setup_intent: hecha && s.mode === 'setup' ? intento : null,
    });
  }
  const quitar = /^payment_methods\/(\w+)\/detach$/.exec(ruta);
  if (quitar) return stripe.quitadas.push(quitar[1]), json(200, { id: quitar[1] });
  const publico = (i: Intento) => ({ id: i.id, status: i.status, amount_received: i.status === 'succeeded' ? i.amount : 0, currency: 'eur', metadata: { cobroId: i.cobroId }, last_payment_error: i.error });
  if (ruta === 'payment_intents' && init.method === 'POST') {
    if (stripe.responde === 'clave') return json(401, { error: {} });
    if (stripe.responde === 'red') throw new TypeError('fetch failed');
    const clave = new Headers(init.headers).get('idempotency-key')!;
    let i = stripe.intentos.find((x) => x.clave === clave);
    if (!i) {
      expect(p.get('off_session')).toBe('true');
      const estado = { confirmar: 'requires_payment_method', rechaza: 'requires_payment_method', procesando: 'processing' }[stripe.responde as string] ?? 'succeeded';
      const error = stripe.responde === 'confirmar' ? { code: 'authentication_required' } : stripe.responde === 'rechaza' ? { code: 'card_declined', decline_code: 'insufficient_funds' } : undefined;
      i = { id: `pi_${stripe.intentos.length + 1}`, clave, customer: p.get('customer')!, amount: Number(p.get('amount')), cobroId: p.get('metadata[cobroId]')!, status: estado, tipo: p.get('allowed_payment_method_types[0]')!, error };
      stripe.intentos.push(i);
    }
    if (stripe.responde === 'red_tras_cobrar') throw new TypeError('fetch failed');
    return i.error ? json(402, { error: { ...i.error, payment_intent: publico(i) } }) : json(200, publico(i));
  }
  if (ruta === 'payment_intents') {
    if (!stripe.buscar) throw new TypeError('fetch failed');
    interrumpir();
    return json(200, { data: stripe.intentos.filter((i) => i.customer === url.searchParams.get('customer')).map(publico), has_more: false });
  }
  return json(404, { error: { message: `sin doble para ${ruta}` } });
}

let app: FastifyInstance;
let adminToken = '';
let portalKey = '';
let limpia: Buffer;
let n = 0;

async function api(method: 'GET' | 'POST' | 'DELETE', url: string, usuario?: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const headers = { authorization: `Bearer ${portalKey}`, ...(usuario ? { 'x-portal-user': usuario } : {}) };
  const r = await app.inject({ method, url, headers: body ? { ...headers, 'content-type': 'application/json' } : headers, ...(body ? { payload: JSON.stringify(body) } : {}) });
  return { status: r.statusCode, json: r.json() as Json };
}
/** Con un PDF a medias, los días simulados pasarían antes de que saliera su correo y el cargo cambiaría de fecha. */
const segundoPlano = async () => {
  do {
    for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r));
  } while (pdf.enCurso > 0);
};

/** Una cuenta con la renovación de su web (39 €) dentro de `dias` y, si se pide, un dominio que caduca dentro de `dominio`. */
function cliente(o: { dias?: number; dominio?: number; mensual?: boolean } = {}) {
  const nombre = `cliente${++n}`;
  const ws = createWorkspaceRow(nombre, { billing_day: 1, billing_email: `${nombre}@cliente.test` });
  updateWorkspace(ws.id, { billing_tax_id: 'A11111119', billing_address: 'Calle Mayor 1, 28001 Madrid', last_billed_period_end: Date.now() });
  const dueno = createUser(`${nombre}@cliente.test`, 'x', 'owner', ws.id).id;
  const cuota = (producto: string, cents: number, cuando: number, interval: 'yearly' | 'monthly', provision: object) => {
    const p = createProduct({ name: `${producto} ${n}`, billing_model: 'subscription', interval, price_cents: cents, tax_rate: 21, currency: 'EUR' });
    updateProduct(p.id, { provision: JSON.stringify(provision) });
    return { producto: p.id, sub: createSubscription({ workspace_id: ws.id, product_id: p.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval, status: 'active', anchor_day: 1, started_at: cuando, cancelled_at: null }).id };
  };
  const vence = Date.now() + (o.dias ?? 60) * DAY;
  const web = cuota('Renovación de la web', 3900, vence, 'yearly', { kind: 'none' });
  // Contratada hace meses: la fecha es la de una renovación, no la del primer pago.
  negocioRun('UPDATE workspace_subscriptions SET created_at = ? WHERE id = ?', Date.now() - 200 * DAY, web.sub);
  if (o.mensual) cuota('Mantenimiento', 1000, Date.now(), 'monthly', { kind: 'none' });
  if (o.dominio) {
    const caduca = Date.now() + o.dominio * DAY;
    cuota('Dominio .es', 1200, caduca, 'yearly', { kind: 'domain', extension: 'es' });
    negocioRun(
      "INSERT INTO registros_dominio (id, dominio, alta_id, workspace_id, registrador, estado, expira_at, ns_comprobado_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'dondominio', 'hecho', ?, ?, ?, ?)",
      `dom_${nombre}`, `${nombre}.es`, `alta_${nombre}`, ws.id, caduca, Date.now(), Date.now(), Date.now(),
    );
  }
  return { ws: ws.id, nombre, dueno, vence, ...web, correo: `${nombre}@cliente.test`, ruta: `/api/portal/accounts/${ws.id}` };
}
type Cliente = ReturnType<typeof cliente>;
/** Lo que hace la suspensión por impago en la cuenta: la etapa y las cuotas en pausa. */
const suspender = (c: Cliente): void => {
  updateWorkspace(c.ws, { dunning_stage: 2 });
  setWorkspaceSubscriptionsStatus(c.ws, 'active', 'paused');
};

async function webhook(tipo: string, id: string): Promise<number> {
  const s = stripe.sesiones.get(id)!;
  const object = { id, mode: s.mode, payment_status: s.mode === 'setup' ? 'no_payment_required' : 'paid', amount_total: s.amount, currency: 'eur', metadata: { invoiceId: s.invoiceId ?? undefined }, client_reference_id: s.invoiceId };
  const raw = JSON.stringify({ id: `evt_${Math.random().toString(36).slice(2)}`, type: tipo, livemode: true, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const r = await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${hmacSha256(WHSEC, `${t}.${raw}`)}` }, payload: raw });
  await segundoPlano();
  return r.statusCode;
}
const ultimaSesion = () => [...stripe.sesiones.keys()].at(-1)!;
/** El cliente guarda su tarjeta desde el Área de clientes, sin pagar nada. */
async function guardar(c: Cliente, kind = 'card'): Promise<TarjetaRow> {
  const { json } = await api('GET', `${c.ruta}/overview`, c.dueno);
  const r = await api('POST', `${c.ruta}/tarjeta/enlace`, c.dueno, { guardarTarjeta: json.autopay.consents.find((p: Json) => p.kind === kind).version });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  stripe.sesiones.get(ultimaSesion())!.status = 'complete';
  expect(await webhook('checkout.session.completed', ultimaSesion())).toBe(200);
  return tarjetaActiva(c.ws)!;
}

async function ciclo(): Promise<void> {
  billingAutomationTick(new Date());
  await segundoPlano();
  await tarjetasTick();
  await avisosRenovacionTick();
  await cobrosTarjetaTick();
  await segundoPlano();
}
async function vivir(dias: number, cadaDia: () => void | Promise<void> = () => undefined): Promise<void> {
  for (let i = 0; i < dias; i++) {
    vi.setSystemTime(Date.now() + DAY);
    await ciclo();
    await cadaDia();
  }
}
/** La sesión del navegador del administrador. */
async function entrar(): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@nubimio.test', password: 'secreto123' } });
  expect(r.statusCode, r.body).toBe(200);
  return String([r.headers['set-cookie']].flat()[0]).split(';')[0];
}
const conToken = () => ({ authorization: `Bearer ${adminToken}` });
const ajustar = (payload: object, headers: Record<string, string>) => app.inject({ method: 'PUT', url: '/api/billing/automation', headers, payload });
const editar = (id: string, payload: object) => app.inject({ method: 'PATCH', url: `/api/invoices/${id}`, headers: conToken(), payload });
const facturas = (c: Cliente) => negocioAll<InvoiceRow>("SELECT * FROM workspace_invoices WHERE workspace_id = ? AND status <> 'draft' ORDER BY issued_at", c.ws);
const correos = (c: Cliente, asunto = '') => smtp.enviados.filter((e) => e.to === c.correo && e.subject.includes(asunto));
const avisos = (c: Cliente) => smtp.enviados.filter((e) => e.to === c.correo && /Tu renovación del|Cambia el precio/.test(e.subject));
const alertas = (c: Cliente) => negocioAll<{ title: string }>('SELECT title FROM alerts WHERE workspace_id = ?', c.ws).map((a) => a.title);
/** Hasta que haya una factura cobrable y su cobro resuelto (o no). */
const hastaElCobro = (c: Cliente) => vivir(90, () => undefined).then(() => facturas(c)[0]);

/** El buzón donde contestan los clientes, recién leído durante toda la prueba salvo que se diga otra cosa. */
const buzon = (cambios: Json): void => setSetting('captacion.buzon.clientes', JSON.stringify({ buzon: 'soporte@nubimio.test', clave: 'x', leidoAt: COMIENZO + 9000 * DAY, error: null, ...cambios }));
/** Una transferencia que cita esa factura y que nadie ha resuelto. */
function ingresoSinResolver(facturaId: string, cents: number): void {
  negocioRun("INSERT INTO qonto_ingresos (id, qonto_id, importe_cents, moneda, resultado, facturas, procesado_en) VALUES ('ing_1', 'q1', ?, 'EUR', 'importe_distinto', ?, ?)", cents, facturaId, Date.now());
  negocioRun("INSERT INTO alerts (id, ts, severity, type, title, message, dedupe_key) VALUES ('al_q1', ?, 'warning', 'qonto', 'Q', 'x', 'qonto:qonto_importe_distinto:q1')", Date.now());
}
/** El cliente envía una solicitud desde «Gestionar mi contrato». */
const solicitar = (c: Cliente, accion: string, tipo: string, objetivoId?: string, estado = 'new'): void =>
  void negocioRun(
    "INSERT INTO requests (id, kind, status, source, workspace_id, name, email, message, meta, created_at, updated_at) VALUES (?, 'support', ?, 'portal', ?, 'Ana', ?, 'x', ?, ?, ?)",
    `req_${Math.random()}`, estado, c.ws, c.correo, JSON.stringify({ gestionPortal: accion, objetivoTipo: tipo, ...(objetivoId ? { objetivoId } : {}) }), Date.now(), Date.now(),
  );

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: COMIENZO });
  initDb();
  vi.stubGlobal('fetch', vi.fn(fakeStripe));
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio Pruebas', taxId: 'B12345674', address: 'Calle Mayor 1', email: 'hola@nubimio.test', paymentTermsDays: 7, iban: 'ES9121000418450200051332' });
  setSmtpSettings({ host: 'smtp.ejemplo.test', port: 587, from: 'facturas@ejemplo.test' });
  setSetting('stripeSecretKey', 'sk_live_x');
  setSetting('stripeWebhookSecret', WHSEC);
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  setBillingAutomation({ autoGenerate: true, autoIssue: true, emailOnIssue: true, emailOnOverdue: true, emailOnRenewal: false, dunningGraceDays: 14, dunningCancelDays: 45, cardRenewal: true });
  buzon({});
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  const jefe = createUser('admin@nubimio.test', hashPassword('secreto123'), 'admin');
  adminToken = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: jefe.id, name: 'pruebas', token_hash: hashApiToken(adminToken), prefix: adminToken.slice(0, 12), expires_at: null });
  app = buildApp();
  await app.ready();
  limpia = (await cortesDe(async () => undefined))[0].base;
});
afterAll(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});
beforeEach(() => {
  arrancarCon(limpia);
  vi.setSystemTime(COMIENZO);
  smtp.enviados.length = 0;
  smtp.caido = false;
  stripe.sesiones.clear();
  stripe.intentos.length = 0;
  stripe.peticiones.length = 0;
  stripe.quitadas.length = 0;
  stripe.responde = 'cobra';
  stripe.buscar = true;
  stripe.ultimos4 = '4242';
  stripe.mientras = null;
});

describe('guardar y quitar la tarjeta', () => {
  it('sin pagar nada: se guarda el permiso con su texto, y la tarjeta se ve sin su número', async () => {
    const c = cliente();
    let r = await api('GET', `${c.ruta}/overview`, c.dueno);
    expect(r.json.autopay).toMatchObject({ available: true, card: null, next: null, consent: { yearlyBaseCents: 3900, title: textoPermiso(3900, false), text: 'condiciones del cobro automático' } });
    expect(r.json.autopay.consent.title).toContain('39\u00a0€ + IVA');
    const t = await guardar(c);
    expect(stripe.peticiones[0].get('mode')).toBe('setup');
    expect(t).toMatchObject({ estado: 'activa', marca: 'visa', ultimos4: '4242', caduca_mes: 8, caduca_anio: 2030 });
    expect(t.permiso_texto).toBe(`${textoPermiso(3900, false)} Versión 1.1 de nubimio.com/condiciones-cobro.`);
    r = await api('GET', `${c.ruta}/overview`, c.dueno);
    expect(r.json.autopay.card).toMatchObject({ brand: 'Visa', last4: '4242', expMonth: 8, expYear: 2030 });
    expect(JSON.stringify(r.json)).not.toMatch(/pm_cs|cus_/);
  });

  it('al pagar una factura: solo se guarda si se marca la casilla, y con el texto que se ofrece', async () => {
    const c = cliente();
    const f = createInvoice({ workspace_id: c.ws, period_start: 0, period_end: 0, currency: 'EUR', subtotal_cents: 20000, tax_cents: 0, tax_rate: 0, total_cents: 20000, lines: '[]', status: 'issued', number: 'F-1', issued_at: Date.now() });
    const enlace = `${c.ruta}/invoices/${f.id}/stripe-link`;
    expect((await api('POST', enlace, c.dueno)).status).toBe(200);
    expect(stripe.sesiones.get(ultimaSesion())!.guarda).toBe(false);
    const mala = await api('POST', enlace, c.dueno, { guardarTarjeta: '1.1' });
    expect([mala.status, mala.json.code]).toEqual([409, 'card_consent_changed']);
    // Cambia de idea: el enlace que no guardaba se cierra y se crea otro.
    const casilla = (await api('GET', `${c.ruta}/overview`, c.dueno)).json.invoices[0].autopay;
    expect((await api('POST', enlace, c.dueno, { guardarTarjeta: casilla.version })).status).toBe(200);
    expect([...stripe.sesiones.values()].map((s) => [s.status, s.guarda])).toEqual([['expired', false], ['open', true]]);
    // Y al revés: sin marcarla, no se le da el que guarda.
    await api('POST', enlace, c.dueno);
    expect(stripe.sesiones.get(ultimaSesion())!.guarda).toBe(false);
    await api('POST', enlace, c.dueno, { guardarTarjeta: casilla.version });
    stripe.sesiones.get(ultimaSesion())!.status = 'complete';
    await webhook('checkout.session.completed', ultimaSesion());
    expect(facturas(c)[0].status).toBe('paid');
    expect(tarjetaActiva(c.ws)!.ultimos4).toBe('4242');
  });

  it('sin nada que renovar o con el ajuste apagado no hay casilla', async () => {
    const c = cliente();
    setBillingAutomation({ cardRenewal: false });
    expect((await api('GET', `${c.ruta}/overview`, c.dueno)).json.autopay).toMatchObject({ available: false, consent: null });
    const r = await api('POST', `${c.ruta}/tarjeta/enlace`, c.dueno, { guardarTarjeta: '1.3900' });
    expect(r.status).toBe(409);
    setBillingAutomation({ cardRenewal: true });
    negocioRun("UPDATE workspace_subscriptions SET status = 'cancelled' WHERE workspace_id = ?", c.ws);
    expect((await api('GET', `${c.ruta}/overview`, c.dueno)).json.autopay.consent).toBeNull();
  });

  it('cambiarla sustituye a la anterior; quitarla la elimina también en Stripe', async () => {
    const c = cliente();
    const primera = await guardar(c);
    stripe.ultimos4 = '1881';
    const segunda = await guardar(c);
    expect(segunda.ultimos4).toBe('1881');
    expect(stripe.quitadas).toEqual([primera.payment_method_id]);
    const r = await api('DELETE', `${c.ruta}/tarjeta`, c.dueno);
    expect(r.json).toEqual({ ok: true });
    await segundoPlano();
    expect(stripe.quitadas).toEqual([primera.payment_method_id, segunda.payment_method_id]);
    expect(tarjetaActiva(c.ws)).toBeNull();
    // La constancia del permiso se conserva, con la fecha en que se retiró.
    expect(negocioAll('SELECT estado, retirada_por FROM tarjetas_guardadas WHERE workspace_id = ? ORDER BY permiso_at, rowid', c.ws)).toEqual([
      { estado: 'retirada', retirada_por: 'sustituida' },
      { estado: 'retirada', retirada_por: 'cliente' },
    ]);
    expect((await api('DELETE', `${c.ruta}/tarjeta`, c.dueno)).status).toBe(404);
  });

  it('otra cuenta no puede guardarla ni quitarla', async () => {
    const c = cliente();
    const otra = cliente();
    await guardar(c);
    expect((await api('DELETE', `${c.ruta}/tarjeta`, otra.dueno)).status).toBe(403);
    expect((await api('POST', `${c.ruta}/tarjeta/enlace`, otra.dueno, { guardarTarjeta: '1.3900' })).status).toBe(403);
    expect(tarjetaActiva(c.ws)).not.toBeNull();
  });

  it('si el contrato termina, se quita', async () => {
    const c = cliente();
    await guardar(c);
    updateWorkspace(c.ws, { dunning_stage: 3 } as Json);
    await tarjetasTick();
    expect(tarjetaActiva(c.ws)).toBeNull();
    expect(stripe.quitadas).toHaveLength(1);
  });
});

describe('aviso y cobro', () => {
  it('avisa al menos 30 días antes, cobra una vez lo avisado y no pide el pago', async () => {
    const c = cliente();
    await guardar(c);
    const f = await hastaElCobro(c);
    expect(avisos(c)).toHaveLength(1);
    const [aviso] = avisos(c);
    expect(aviso.subject).toMatch(/^Tu renovación del .*: 47,19\s€$/);
    expect(aviso.text).toContain('tu tarjeta Visa acabada en 4242');
    expect(stripe.intentos.map((i) => [i.amount, i.status])).toEqual([[4719, 'succeeded']]);
    expect(facturas(c)).toHaveLength(1);
    expect(f).toMatchObject({ status: 'paid', total_cents: 4719, stripe_pending_session: null });
    expect(f.paid_at! - aviso.at).toBeGreaterThanOrEqual(30 * DAY);
    expect(negocioGet('SELECT payment_intent_id FROM stripe_cobros WHERE invoice_id = ?', f.id)).toEqual({ payment_intent_id: 'pi_1' });
    // Con su PDF, sale en segundo plano: con la máquina cargada tarda más que un ciclo.
    const factura = await vi.waitFor(() => {
      const [f1] = correos(c, 'Factura');
      expect(f1).toBeDefined();
      return f1;
    }, 10_000);
    expect(factura.text).toContain('cargaremos 47,19 € en tu tarjeta Visa acabada en 4242');
    expect(factura.text).not.toContain('ES91');
    expect(alertas(c).filter((a) => !a.startsWith('Factura emitida automáticamente'))).toEqual([]);
    expect(getWorkspace(c.ws)!.dunning_stage ?? 0).toBe(0);
  });

  it('al año siguiente, otra vez, con el precio nuevo avisado', async () => {
    const c = cliente();
    await guardar(c);
    await hastaElCobro(c);
    updateProduct(c.producto, { price_cents: 4500 });
    await vivir(365);
    expect(avisos(c)).toHaveLength(2);
    expect(avisos(c)[1].subject).toContain('Cambia el precio de tu renovación');
    expect(avisos(c)[1].text).toContain('pasa de 39,00 € a 45,00 € al año');
    expect(stripe.intentos.map((i) => i.amount)).toEqual([4719, 5445]);
    expect(facturas(c).map((x) => x.status)).toEqual(['paid', 'paid']);
  });

  it('un precio que sube después del aviso no se cobra ese año', async () => {
    const c = cliente();
    await guardar(c);
    await vivir(50);
    expect(avisos(c)).toHaveLength(1);
    updateProduct(c.producto, { price_cents: 9900 });
    await vivir(40);
    expect(stripe.intentos.map((i) => i.amount)).toEqual([4719]);
    expect(alertas(c)).toContain('Una subida de precio no se ha aplicado');
  });

  it('sin tarjeta, una subida también se avisa, y sin aviso no se aplica', async () => {
    const con = cliente();
    const sin = cliente({ dias: 20 });
    await ciclo();
    for (const c of [con, sin]) updateProduct(c.producto, { price_cents: 4500 });
    await vivir(90);
    expect(avisos(con)).toHaveLength(1);
    expect(avisos(con)[0].text).toContain('te daremos de baja sin coste');
    expect(facturas(con)[0].subtotal_cents).toBe(4500);
    expect(avisos(sin)).toHaveLength(0);
    expect(facturas(sin)[0].subtotal_cents).toBe(3900);
    expect(stripe.intentos).toEqual([]);
  });

  it('el dominio lleva su aviso y su factura aparte, y se cobra antes de caducar', async () => {
    const c = cliente({ dias: 60, dominio: 100 });
    const caduca = Date.now() + 100 * DAY;
    await guardar(c);
    await vivir(100);
    expect(stripe.intentos.map((i) => i.amount).sort()).toEqual([1452, 4719]);
    const dominio = facturas(c).find((f) => (JSON.parse(f.lines) as InvoiceLine[])[0].annualFee?.domain)!;
    expect(dominio.status).toBe('paid');
    expect(dominio.paid_at!).toBeLessThan(caduca - 7 * DAY);
    expect(avisos(c)).toHaveLength(2);
  });

  it('una cuenta con cuota mensual no recibe cargos por lo que no se avisó', async () => {
    const c = cliente({ mensual: true });
    expect(baseAnualCobrable(getWorkspace(c.ws)!)).toBe(0);
    expect((await api('GET', `${c.ruta}/overview`, c.dueno)).json.autopay.consent).toBeNull();
    expect(permisoTarjeta(c.ws, 1200, 'EUR', true)!.title).toContain('el cobro anual de mis dominios');
    expect(permisoTarjeta(c.ws, 1200, 'EUR', true)!.version).not.toBe(permisoTarjeta(c.ws, 1200, 'EUR', false)!.version);
  });

  it('guardada tarde: se retrasa el cobro para respetar los 30 días, o se paga con el enlace', async () => {
    const c = cliente({ dias: 20 }); // vence el 31-1, factura el 1-2
    await guardar(c);
    await vivir(60);
    expect(avisos(c)).toHaveLength(1);
    expect(stripe.intentos).toHaveLength(1);
    expect(facturas(c)[0].paid_at! - avisos(c)[0].at).toBeGreaterThanOrEqual(30 * DAY - 60_000);
    // Con menos de 30 días hasta la renovación, la baja se admite hasta el día del cargo.
    const cargo = negocioGet<{ cobrar_at: number }>('SELECT cobrar_at FROM avisos_renovacion WHERE workspace_id = ?', c.ws)!.cobrar_at;
    expect(JSON.stringify(avisos(c)[0])).toContain(`antes del ${fechaCorreo(cargo).replace(/\u00a0/g, ' ')}`);
    // La factura no vence antes del cargo, y mientras lo espera no es un impago.
    expect(facturas(c)[0].due_at!).toBeGreaterThan(facturas(c)[0].issued_at! + 7 * DAY);
    expect(correos(c, 'pendiente')).toEqual([]);
  });

  it('sin correo no hay aviso, y sin aviso no hay cobro', async () => {
    const c = cliente();
    await guardar(c);
    smtp.caido = true;
    await vivir(80);
    expect(stripe.intentos).toEqual([]);
    expect(alertas(c).some((a) => a.startsWith('No se ha podido avisar de la renovación') || a.startsWith('Aviso de renovación sin confirmar'))).toBe(true);
  });
});

describe('cuando el cobro no sale', () => {
  it.each([
    ['confirmar', 'Confirma el pago de tu renovación'],
    ['rechaza', 'No se ha podido cobrar tu renovación'],
  ] as const)('el banco %s: un solo intento, un correo y se paga con el enlace', async (responde, asunto) => {
    const c = cliente();
    await guardar(c);
    stripe.responde = responde;
    await vivir(82);
    const f = facturas(c)[0];
    expect(stripe.intentos).toHaveLength(1);
    expect(f).toMatchObject({ status: 'issued', stripe_pending_session: null });
    expect(correos(c, asunto)).toHaveLength(1);
    const vista = (await api('GET', `${c.ruta}/overview`, c.dueno)).json.invoices[0];
    expect(vista).toMatchObject({ cardPayment: true, autoCharge: null });
    expect((await api('POST', `${c.ruta}/invoices/${f.id}/stripe-link`, c.dueno)).status).toBe(200);
    // Los avisos de impago esperan unos días y después siguen su camino.
    expect(correos(c, 'Factura pendiente de pago')).toEqual([]);
    await vivir(20);
    expect(stripe.intentos).toHaveLength(1);
    expect(correos(c, 'Factura pendiente de pago').length).toBeGreaterThan(0);
  });

  it('tres ciclos a la vez cada día, como el planificador cuando uno se alarga: un aviso y un cargo', async () => {
    const c = cliente();
    await guardar(c);
    // El planificador no espera a esta cadena: la del ciclo siguiente puede empezar con la anterior a medias.
    const cadena = () => tarjetasTick().catch(() => undefined).then(() => avisosRenovacionTick()).then(() => cobrosTarjetaTick());
    for (let i = 0; i < 90; i++) {
      vi.setSystemTime(Date.now() + DAY);
      billingAutomationTick(new Date());
      billingAutomationTick(new Date());
      await segundoPlano();
      await Promise.all([cadena(), cadena(), cobrosTarjetaTick(), avisosRenovacionTick(), cadena()]);
      await segundoPlano();
    }
    expect(avisos(c)).toHaveLength(1);
    expect(stripe.intentos.map((i) => [i.amount, i.status])).toEqual([[4719, 'succeeded']]);
    expect(facturas(c)).toHaveLength(1);
    expect(facturas(c)[0]).toMatchObject({ status: 'paid', stripe_pending_session: null });
    expect(negocioAll('SELECT 1 FROM cobros_tarjeta WHERE workspace_id = ?', c.ws)).toHaveLength(1);
    expect(negocioAll('SELECT 1 FROM stripe_cobros WHERE invoice_id = ?', facturas(c)[0].id)).toHaveLength(1);
  });

  it('se pierde la respuesta de un cobro hecho: se pregunta y no se repite', async () => {
    const c = cliente();
    await guardar(c);
    stripe.responde = 'red_tras_cobrar';
    await vivir(82);
    const f = facturas(c)[0];
    expect(cobroDeFactura(f.id)!.estado).toBe('cobrado');
    expect(stripe.intentos).toHaveLength(1);
    expect(f.status).toBe('paid');
  });

  it('Stripe no contesta: no se ofrece otro pago con tarjeta y se cobra cuando vuelve', async () => {
    const c = cliente();
    await guardar(c);
    stripe.responde = 'red';
    stripe.buscar = false;
    while (!facturas(c).length || !cobroDeFactura(facturas(c)[0].id)) await vivir(1);
    const f = facturas(c)[0];
    expect(cobroDeFactura(f.id)!.estado).toBe('en_curso');
    expect((await api('POST', `${c.ruta}/invoices/${f.id}/stripe-link`, c.dueno)).status).toBe(409);
    await vivir(5);
    expect(alertas(c).some((a) => a.startsWith('Cobro sin confirmar'))).toBe(true);
    stripe.responde = 'cobra';
    stripe.buscar = true;
    await vivir(1);
    expect(stripe.intentos).toHaveLength(1);
    expect(facturas(c)[0].status).toBe('paid');
  });

  it('la clave de Stripe no vale: no se cobra nada y se repite al arreglarla', async () => {
    const c = cliente();
    await guardar(c);
    stripe.responde = 'clave';
    await vivir(82);
    expect(cobroDeFactura(facturas(c)[0].id)).toBeNull();
    expect(alertas(c).some((a) => a.startsWith('No se ha podido cobrar la factura'))).toBe(true);
    stripe.responde = 'cobra';
    await vivir(1);
    expect(facturas(c)[0].status).toBe('paid');
  });

  it('el cliente quita la tarjeta con la factura ya emitida: no se cobra y se le envía cómo pagar', async () => {
    const c = cliente({ dias: 20 });
    await guardar(c);
    await vivir(24); // factura el 1-2; el cobro espera a los 30 días del aviso
    const f = facturas(c)[0];
    expect(cobroPrevisto(f)?.estado).toBe('previsto');
    const vista = (await api('GET', `${c.ruta}/overview`, c.dueno)).json;
    expect(vista.invoices[0].autoCharge).toMatchObject({ brand: 'Visa', last4: '4242' });
    expect(vista.autopay.next.amountCents).toBe(4719);
    expect(vista.balance).toMatchObject({ dueCents: 0, overdueCents: 0 });
    await api('DELETE', `${c.ruta}/tarjeta`, c.dueno);
    await vivir(15);
    expect(stripe.intentos).toEqual([]);
    expect(correos(c, 'pago pendiente')).toHaveLength(1);
  });

  it('pagada antes por transferencia: no se cobra', async () => {
    const c = cliente({ dias: 20 });
    await guardar(c);
    await vivir(24);
    updateInvoice(facturas(c)[0].id, { status: 'paid', paid_at: Date.now() });
    await vivir(15);
    expect(stripe.intentos).toEqual([]);
  });

  it('la factura lleva algo que no es la renovación, o vale más de lo avisado: se retiene', async () => {
    const c = cliente({ dias: 20 });
    await guardar(c);
    await vivir(24);
    const f = facturas(c)[0];
    const lineas = JSON.parse(f.lines) as InvoiceLine[];
    expect(cobroPrevisto({ ...f, lines: JSON.stringify([...lineas, { ...lineas[0], annualFee: undefined }]) })).toMatchObject({ estado: 'retenido' });
    expect(cobroPrevisto({ ...f, total_cents: f.total_cents + 100 })).toMatchObject({ estado: 'retenido' });
    setBillingAutomation({ cardRenewal: false });
    await vivir(15);
    expect(stripe.intentos).toEqual([]);
    expect(correos(c, 'pago pendiente')).toHaveLength(1);
  });
});

describe('lo que frena un cobro', () => {
  it('con el servicio suspendido por impago no se carga una renovación ya avisada', async () => {
    const c = cliente({ dias: 20 });
    await guardar(c);
    await vivir(24);
    expect(cobroPrevisto(facturas(c)[0])?.estado).toBe('previsto');
    suspender(c);
    expect(cobroPrevisto(facturas(c)[0])).toMatchObject({ estado: 'retenido', baja: false });
    await cobrosTarjetaTick(Date.now() + 15 * DAY);
    expect(stripe.intentos).toEqual([]);
    // Se le dice que no se cobrará y dónde pagarla.
    expect(correos(c, 'pago pendiente')).toHaveLength(1);
    expect(correos(c, 'pago pendiente')[0].text).toContain('no se cobrará automáticamente en tu tarjeta');
    expect(correos(c, 'pago pendiente')[0].text).toContain('/clientes/facturas');
  });

  it('suspendida, el correo de «pago pendiente» sale a una dirección que el cliente pueda leer', async () => {
    const c = cliente({ dias: 20 });
    // Su correo de facturación es un buzón de la propia cuenta, cerrado durante la suspensión.
    updateWorkspace(c.ws, { billing_email: `hola@${c.nombre}.es` });
    mailway.dominios = [`${c.nombre}.es`];
    await guardar(c);
    await vivir(24);
    suspender(c);
    await cobrosTarjetaTick(Date.now());
    expect(correos(c, 'pago pendiente')).toHaveLength(1);
    expect(smtp.enviados.filter((e) => e.to === `hola@${c.nombre}.es` && e.subject.includes('pago pendiente'))).toEqual([]);
    mailway.dominios = [];
  });

  it('suspendida por impago, no se anuncia ni se enseña un cargo; al reactivarse, sí', async () => {
    const c = cliente({ dias: 60, dominio: 60 });
    await guardar(c);
    suspender(c);
    vi.setSystemTime(c.vence - 40 * DAY);
    await avisosRenovacionTick();
    expect(avisos(c)).toEqual([]);
    updateWorkspace(c.ws, { dunning_stage: 0 });
    reviveDunningSubscriptions(c.ws, 'paused');
    await avisosRenovacionTick();
    expect(avisos(c).length).toBeGreaterThan(0);
    const proximo = async () => (await api('GET', `${c.ruta}/overview`, c.dueno)).json.autopay.next;
    expect(await proximo()).not.toBeNull();
    expect(proximasRenovaciones(Date.now(), c.ws).find((r) => r.workspaceId === c.ws)?.cargo).toBeDefined();
    suspender(c);
    expect(await proximo()).toBeNull();
    expect(proximasRenovaciones(Date.now(), c.ws).find((r) => r.workspaceId === c.ws)?.cargo).toBeUndefined();
  });

  it('con la tarjeta guardada hay un solo recordatorio, unos 14 días antes del cargo', async () => {
    const c = cliente({ dias: 60 });
    await guardar(c);
    setBillingAutomation({ emailOnRenewal: true });
    const recordatorios = () => correos(c, 'Recordatorio: el ');
    await vivir(100, async () => {
      await recordatoriosRenovacionTick(Date.now());
    });
    expect(recordatorios()).toHaveLength(1);
    const [r] = recordatorios();
    expect(r.text).toContain('47,19 €');
    // El cargo llega después de la renovación: ya no hay plazo sin coste que prometer.
    expect(r.text).toContain('Si quieres darte de baja, responde a este correo.');
    const cargo = negocioGet<{ cobrar_at: number }>('SELECT cobrar_at FROM avisos_renovacion WHERE workspace_id = ?', c.ws)!.cobrar_at;
    expect(cargo - r.at).toBeGreaterThanOrEqual(7 * DAY);
    expect(cargo - r.at).toBeLessThanOrEqual(15 * DAY);
    // Los de 30 y 7 días antes de la renovación no salen.
    expect(negocioAll('SELECT 1 FROM recordatorios_renovacion WHERE workspace_id = ?', c.ws)).toEqual([]);
    expect(stripe.intentos).toHaveLength(1);
  });

  describe('el recordatorio antes del cargo', () => {
    const recordatorios = (c: Cliente) => correos(c, 'Recordatorio: el ');
    /** Cliente con la tarjeta guardada y el aviso de la renovación ya enviado. */
    async function avisado(o: Parameters<typeof cliente>[0] = { dias: 60 }): Promise<Cliente> {
      const c = cliente(o);
      await guardar(c);
      await vivir(30);
      expect(avisos(c)).toHaveLength(1);
      return c;
    }
    /** Vive hasta faltar esos días para el cargo avisado. */
    const hastaFaltar = async (c: Cliente, dias: number) => {
      const cargo = negocioGet<{ cobrar_at: number }>('SELECT cobrar_at FROM avisos_renovacion WHERE workspace_id = ?', c.ws)!.cobrar_at;
      await vivir(Math.max(0, Math.round((cargo - Date.now()) / DAY) - dias));
    };

    it('si la respuesta del servidor de correo se pierde, no se repite', async () => {
      const c = await avisado();
      await hastaFaltar(c, 16);
      Object.assign(smtp, { caido: true, incierto: true });
      await vivir(5);
      Object.assign(smtp, { caido: false, incierto: false });
      await vivir(5);
      expect(recordatorios(c)).toEqual([]);
      expect(negocioGet('SELECT recordado_at FROM avisos_renovacion WHERE workspace_id = ?', c.ws)).not.toEqual({ recordado_at: null });
    });

    it('si el envío falla claramente, sale cuando vuelve el correo', async () => {
      const c = await avisado();
      await hastaFaltar(c, 16);
      smtp.caido = true;
      await vivir(5);
      expect(recordatorios(c)).toEqual([]);
      smtp.caido = false;
      await vivir(3);
      expect(recordatorios(c)).toHaveLength(1);
    });

    it('un primer aviso devuelto no tiene recordatorio', async () => {
      const c = await avisado();
      negocioRun('UPDATE mail_log SET devuelto_at = ? WHERE id = (SELECT correo_id FROM avisos_renovacion WHERE workspace_id = ?)', Date.now(), c.ws);
      await vivir(40);
      expect(recordatorios(c)).toEqual([]);
    });

    it('con un servicio de dos dado de baja, solo se nombra y se suma el otro', async () => {
      const c = cliente();
      const web = negocioGet<{ started_at: number; created_at: number }>('SELECT started_at, created_at FROM workspace_subscriptions WHERE workspace_id = ?', c.ws)!;
      const p = createProduct({ name: `Buzones extra ${c.nombre}`, billing_model: 'subscription', interval: 'yearly', price_cents: 1000, tax_rate: 21, currency: 'EUR' });
      updateProduct(p.id, { provision: JSON.stringify({ kind: 'none' }) });
      const extra = createSubscription({ workspace_id: c.ws, product_id: p.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'yearly', status: 'active', anchor_day: 1, started_at: web.started_at, cancelled_at: null }).id;
      negocioRun('UPDATE workspace_subscriptions SET created_at = ? WHERE id = ?', web.created_at, extra);
      await guardar(c);
      await vivir(30);
      expect(avisos(c)[0].text).toContain('Buzones extra');
      negocioRun("UPDATE workspace_subscriptions SET status = 'cancelled', cancelled_at = ? WHERE id = ?", Date.now(), extra);
      await vivir(40);
      expect(recordatorios(c)).toHaveLength(1);
      expect(recordatorios(c)[0].text).not.toContain('Buzones extra');
      expect(recordatorios(c)[0].text).toContain('47,19 €');
    });

    it('con la cuota del mes, dice que se cobra además de la renovación', async () => {
      setBillingAutomation({ monthlyAutopay: true });
      const c = cliente({ mensual: true });
      await guardar(c);
      negocioRun("UPDATE tarjetas_guardadas SET cuota = 1 WHERE workspace_id = ?", c.ws);
      await vivir(75);
      expect(recordatorios(c)).toHaveLength(1);
      expect(recordatorios(c)[0].text).toContain('la cuota del mes');
    });

    it('con el servicio dado de baja no se recuerda el cargo', async () => {
      const c = await avisado();
      negocioRun("UPDATE workspace_subscriptions SET cancelled_at = ?, status = 'cancelled' WHERE workspace_id = ?", Date.now(), c.ws);
      await vivir(40);
      expect(recordatorios(c)).toEqual([]);
    });
  });

  it('sin la tarjeta, tras el aviso, no sale el recordatorio del cargo', async () => {
    const c = cliente({ dias: 60 });
    await guardar(c);
    await vivir(30);
    expect(avisos(c)).toHaveLength(1);
    await api('DELETE', `${c.ruta}/tarjeta`, c.dueno);
    await vivir(60);
    expect(correos(c, 'Recordatorio: el ')).toEqual([]);
  });

  /** Con la factura emitida y el cobro esperando a los 30 días del aviso. */
  async function esperandoElCobro(o: Parameters<typeof cliente>[0] = {}): Promise<{ c: Cliente; f: InvoiceRow }> {
    const c = cliente({ dias: 20, ...o });
    await guardar(c);
    await vivir(24);
    const f = facturas(c)[0];
    expect(cobroPrevisto(f)?.estado).toBe('previsto');
    return { c, f };
  }

  it('quitar la tarjeta anula también la que se estaba guardando, y la elimina en Stripe', async () => {
    const c = cliente();
    await guardar(c);
    const { json } = await api('GET', `${c.ruta}/overview`, c.dueno);
    await api('POST', `${c.ruta}/tarjeta/enlace`, c.dueno, { guardarTarjeta: json.autopay.consent.version });
    const otra = ultimaSesion();
    expect((await api('DELETE', `${c.ruta}/tarjeta`, c.dueno)).json).toEqual({ ok: true });
    stripe.sesiones.get(otra)!.status = 'complete';
    await webhook('checkout.session.completed', otra);
    await tarjetasTick();
    await segundoPlano();
    expect(tarjetaActiva(c.ws)).toBeNull();
    expect(stripe.quitadas).toContain(`pm_${otra}`);
    await vivir(90);
    expect(stripe.intentos).toEqual([]);
  });

  it('una tarjeta a medio leer no se activa si el cliente la quita, y sí la que guarda después', async () => {
    const c = cliente();
    const { json } = await api('GET', `${c.ruta}/overview`, c.dueno);
    await api('POST', `${c.ruta}/tarjeta/enlace`, c.dueno, { guardarTarjeta: json.autopay.consent.version });
    const primera = ultimaSesion();
    expect((await api('DELETE', `${c.ruta}/tarjeta`, c.dueno)).status).toBe(200);
    const segunda = await guardar(c);
    stripe.sesiones.get(primera)!.status = 'complete';
    await webhook('checkout.session.completed', primera);
    expect(tarjetaActiva(c.ws)!.id).toBe(segunda.id);
    expect(stripe.quitadas).toEqual([`pm_${primera}`]);
  });

  it('con permiso solo para los dominios no se avisa ni se cobra la web', async () => {
    const c = cliente({ dias: 60, dominio: 100 });
    const t = await guardar(c);
    negocioRun('UPDATE tarjetas_guardadas SET solo_dominios = 1 WHERE id = ?', t.id);
    await vivir(100);
    expect(stripe.intentos.map((i) => i.amount)).toEqual([1452]);
    expect(avisos(c)).toHaveLength(1);
  });

  it('el permiso guarda su alcance, y se comprueba también al cobrar', async () => {
    const { c, f } = await esperandoElCobro();
    expect(tarjetaActiva(c.ws)!.solo_dominios).toBe(0);
    negocioRun('UPDATE tarjetas_guardadas SET solo_dominios = 1 WHERE workspace_id = ?', c.ws);
    expect(cobroPrevisto(f)).toMatchObject({ estado: 'retenido' });
    await vivir(15);
    expect(stripe.intentos).toEqual([]);
  });

  it.each([
    ['una baja con fecha', (c: Cliente) => negocioRun('INSERT INTO contratos_fin_previsto (workspace_id, fin_at, created_at, pedido_at) VALUES (?, ?, ?, ?)', c.ws, Date.now() + 60 * DAY, Date.now(), Date.now())],
    ['una cuota cancelada', (c: Cliente) => negocioRun("UPDATE workspace_subscriptions SET status = 'cancelled', cancelled_at = ? WHERE id = ?", Date.now(), c.sub)],
  ])('%s: no se cobra, no se pide el pago al cliente y lo mira una persona', async (_nombre, baja) => {
    const { c } = await esperandoElCobro();
    baja(c);
    expect((await api('GET', `${c.ruta}/overview`, c.dueno)).json.autopay.next).toBeNull();
    await vivir(5);
    expect(stripe.intentos).toEqual([]);
    expect(correos(c, 'pago pendiente')).toEqual([]);
    expect(alertas(c).some((a) => a.includes('no se cobra automáticamente'))).toBe(true);
  });

  it('un enlace creado mientras se cierra el anterior: no se cobra con él abierto', async () => {
    const { c, f } = await esperandoElCobro();
    stripe.sesiones.set('cs_live_vieja', { mode: 'payment', customer: '', status: 'open', invoiceId: f.id, amount: 4719, guarda: false, tipo: 'card' });
    updateInvoice(f.id, { stripe_session_id: 'cs_live_vieja', stripe_url: 'https://checkout.stripe.com/c/pay/cs_live_vieja' });
    stripe.mientras = () => {
      stripe.sesiones.set('cs_live_nueva', { mode: 'payment', customer: '', status: 'open', invoiceId: f.id, amount: 4719, guarda: false, tipo: 'card' });
      updateInvoice(f.id, { stripe_session_id: 'cs_live_nueva' });
    };
    vi.setSystemTime(Date.now() + 8 * DAY);
    await cobrosTarjetaTick();
    expect(stripe.mientras).toBeNull();
    expect(stripe.intentos).toEqual([]);
    expect(facturas(c)[0].stripe_session_id).toBe('cs_live_nueva');
    // En la siguiente pasada se cierra ese y entonces sí.
    await cobrosTarjetaTick();
    expect(stripe.sesiones.get('cs_live_nueva')!.status).toBe('expired');
    expect(stripe.intentos).toHaveLength(1);
  });

  it.each<[string, (c: Cliente) => void, number]>([
    ['quita la tarjeta', (c: Cliente) => void negocioRun("UPDATE tarjetas_guardadas SET estado = 'retirada' WHERE workspace_id = ?", c.ws), 1],
    ['pide la baja', (c: Cliente) => void negocioRun('INSERT INTO contratos_fin_previsto (workspace_id, fin_at, created_at, pedido_at) VALUES (?, ?, ?, ?)', c.ws, Date.now() + 60 * DAY, Date.now(), Date.now()), 0],
    ['avisa de una transferencia', (c: Cliente) => void negocioRun('UPDATE workspace_invoices SET transfer_notified_at = ? WHERE workspace_id = ?', Date.now(), c.ws), 0],
  ])('un cobro sin respuesta no se repite si, mientras Stripe contesta, el cliente %s', async (_nombre, cambio, escritos) => {
    const { c, f } = await esperandoElCobro();
    stripe.responde = 'red';
    vi.setSystemTime(Date.now() + 8 * DAY);
    await cobrosTarjetaTick();
    expect(cobroDeFactura(f.id)!.estado).toBe('en_curso');
    stripe.responde = 'cobra';
    stripe.mientras = () => cambio(c);
    await cobrosTarjetaTick();
    expect(stripe.intentos).toEqual([]);
    expect(cobroDeFactura(f.id)).toMatchObject({ estado: 'retenido' });
    expect(facturas(c)[0].stripe_pending_session).toBeNull();
    expect(correos(c, 'pago pendiente')).toHaveLength(escritos);
  });

  it('un aviso devuelto no cuenta; con otra dirección se avisa otra vez y pasan 30 días', async () => {
    const c = cliente();
    await guardar(c);
    while (!avisos(c).length) await vivir(1);
    expect(negocioRun("UPDATE mail_log SET status = 'failed', devuelto_at = ? WHERE id = (SELECT correo_id FROM avisos_renovacion WHERE workspace_id = ?)", Date.now(), c.ws)).toBe(1);
    await vivir(3);
    expect(avisos(c)).toHaveLength(1);
    const nueva = `nueva-${c.correo}`;
    updateWorkspace(c.ws, { billing_email: nueva });
    await vivir(80);
    const segundo = smtp.enviados.filter((e) => e.to === nueva && e.subject.startsWith('Tu renovación del'));
    expect(segundo).toHaveLength(1);
    expect(stripe.intentos).toHaveLength(1);
    expect(facturas(c)[0].paid_at! - segundo[0].at).toBeGreaterThanOrEqual(30 * DAY - 60_000);
  });

  it('un aviso del que no consta si salió no cuenta ni se envía otra vez', async () => {
    const c = cliente();
    await guardar(c);
    Object.assign(smtp, { caido: true, incierto: true });
    while (!negocioGet("SELECT 1 FROM avisos_renovacion WHERE workspace_id = ? AND estado = 'enviando'", c.ws)) await vivir(1);
    Object.assign(smtp, { caido: false, incierto: false });
    await vivir(70);
    expect(avisos(c)).toEqual([]);
    expect(stripe.intentos).toEqual([]);
    expect(alertas(c).some((x) => x.startsWith('Aviso de renovación sin confirmar'))).toBe(true);
  });

  it('un aviso devuelto y sin otra dirección: no se cobra', async () => {
    const { c, f } = await esperandoElCobro();
    negocioRun("UPDATE mail_log SET status = 'failed', devuelto_at = ? WHERE id = (SELECT correo_id FROM avisos_renovacion WHERE workspace_id = ?)", Date.now(), c.ws);
    expect(cobroPrevisto(f)).toBeNull();
    await vivir(15);
    expect(stripe.intentos).toEqual([]);
  });

  it('si cambia de tarjeta con tiempo, la nueva lleva su propio aviso', async () => {
    const c = cliente();
    await guardar(c);
    while (!avisos(c).length) await vivir(1);
    stripe.ultimos4 = '1881';
    await guardar(c);
    await vivir(90);
    expect(avisos(c)).toHaveLength(2);
    expect(avisos(c)[1].text).toContain('acabada en 1881');
    expect(stripe.intentos).toHaveLength(1);
    expect(facturas(c)[0].paid_at! - avisos(c)[1].at).toBeGreaterThanOrEqual(30 * DAY - 60_000);
  });

  it('si cambia de tarjeta sin tiempo para avisar, no se cobra en la nueva', async () => {
    const { c, f } = await esperandoElCobro();
    stripe.ultimos4 = '1881';
    await guardar(c);
    expect(cobroPrevisto(f)).toMatchObject({ estado: 'retenido', motivo: 'la tarjeta ha cambiado después del aviso' });
    await vivir(15);
    expect(stripe.intentos).toEqual([]);
    expect(correos(c, 'pago pendiente')).toHaveLength(1);
  });
});

describe('lo que espera o frena un cobro: solicitudes, transferencias y correos', () => {
  async function esperando(o: Parameters<typeof cliente>[0] = {}): Promise<{ c: Cliente; f: InvoiceRow }> {
    const c = cliente({ dias: 20, ...o });
    await guardar(c);
    await vivir(24);
    const f = facturas(c)[0];
    expect(cobroPrevisto(f)?.estado).toBe('previsto');
    return { c, f };
  }

  it.each<[string, string, string, 'suya' | undefined, string]>([
    ['finalizar el contrato', 'finalizar', 'cuenta', undefined, 'new'],
    ['no renovar esa cuota', 'no_renovar', 'cuota', 'suya', 'in_progress'],
    ['no renovar el plan', 'no_renovar', 'plan', undefined, 'new'],
    ['no renovar el correo', 'no_renovar', 'correo', undefined, 'new'],
    ['no renovar la IA', 'no_renovar', 'ia', undefined, 'new'],
    ['no renovar esa cuota, ya cerrada y con la cuota activa', 'no_renovar', 'cuota', 'suya', 'done'],
  ])('ha pedido %s: no se cobra ni se le reclama', async (_nombre, accion, tipo, de, estado) => {
    const { c } = await esperando();
    solicitar(c, accion, tipo, de && c.sub, estado);
    await vivir(8);
    expect(stripe.intentos).toEqual([]);
    expect(correos(c, 'pago pendiente')).toEqual([]);
    expect(alertas(c).some((a) => a.includes('no se cobra automáticamente'))).toBe(true);
  });

  it('pedida antes del aviso: no se le anuncia ningún cobro', async () => {
    const c = cliente();
    await guardar(c);
    solicitar(c, 'no_renovar', 'cuota', c.sub);
    await vivir(90);
    expect(avisos(c)).toEqual([]);
    expect(stripe.intentos).toEqual([]);
  });

  it('otras gestiones, otra cuota o una de hace más de un año no lo impiden', async () => {
    const { c } = await esperando();
    solicitar(c, 'cambiar', 'plan');
    solicitar(c, 'no_renovar', 'cuota', 'sub_otra');
    solicitar(c, 'trasladar', 'dominio', 'dom_1');
    solicitar(c, 'finalizar', 'cuenta');
    negocioRun("UPDATE requests SET created_at = ? WHERE json_extract(meta, '$.gestionPortal') = 'finalizar'", Date.now() - 400 * DAY);
    await vivir(10);
    expect(stripe.intentos).toHaveLength(1);
  });

  it('pedir el traslado de un dominio retiene los dominios, no la web', async () => {
    const c = cliente({ dias: 60, dominio: 100 });
    await guardar(c);
    solicitar(c, 'trasladar', 'dominio', 'dom_1');
    await vivir(100);
    expect(stripe.intentos.map((i) => i.amount)).toEqual([4719]);
  });

  it.each([
    ['una transferencia que cubre la factura', 4719],
    ['una transferencia de menos', 1000],
  ])('ha llegado %s y no está resuelta: espera', async (_nombre, cents) => {
    const { c, f } = await esperando();
    ingresoSinResolver(f.id, cents);
    await vivir(10);
    expect(stripe.intentos).toEqual([]);
    expect(cobroDeFactura(f.id)).toBeNull();
    expect(alertas(c).some((a) => a.includes('cobro pendiente'))).toBe(true);
    negocioRun("UPDATE alerts SET resolved_at = ? WHERE dedupe_key = 'qonto:qonto_importe_distinto:q1'", Date.now());
    await ciclo();
    expect(stripe.intentos).toHaveLength(1);
  });

  it('tampoco se repite un cobro sin respuesta si la transferencia llega mientras tanto', async () => {
    const { f } = await esperando();
    stripe.responde = 'red';
    vi.setSystemTime(Date.now() + 8 * DAY);
    await cobrosTarjetaTick();
    stripe.responde = 'cobra';
    stripe.mientras = () => ingresoSinResolver(f.id, 4719);
    await cobrosTarjetaTick();
    expect(stripe.intentos).toEqual([]);
    expect(cobroDeFactura(f.id)).toMatchObject({ estado: 'en_curso' });
  });

  it('con el banco sin leer desde el arranque, espera', async () => {
    const { f } = await esperando();
    setSetting('qontoLogin', 'x');
    setSetting('qontoBankAccountId', 'x');
    setSetting('qontoUltimaLectura', String(Date.now() + 8 * DAY - 3 * 3_600_000));
    vi.setSystemTime(Date.now() + 8 * DAY);
    await cobrosTarjetaTick();
    expect(stripe.intentos).toEqual([]);
    expect(cobroDeFactura(f.id)).toBeNull();
  });

  it('ha contestado por correo y nadie lo ha atendido: espera hasta que se atienda', async () => {
    const { c } = await esperando();
    negocioRun("INSERT INTO captacion_respuestas (id, uso, jmap_id, tipo, recibida_at, created_at, cuentas) VALUES ('crp_1', 'clientes', 'j1', 'soporte', ?, ?, ?)", Date.now(), Date.now(), `,otra,${c.ws},`);
    await vivir(10);
    expect(stripe.intentos).toEqual([]);
    negocioRun("UPDATE captacion_respuestas SET atendida_at = ? WHERE id = 'crp_1'", Date.now());
    await ciclo();
    expect(stripe.intentos).toHaveLength(1);
  });

  it.each([['sin leer desde ayer', { leidoAt: COMIENZO }], ['con un error', { error: 'x' }]])('el buzón de clientes %s: espera y, pasados 15 días, lo paga el cliente', async (_nombre, estado) => {
    const { c } = await esperando();
    buzon(estado);
    await vivir(10);
    expect(stripe.intentos).toEqual([]);
    expect(correos(c, 'pago pendiente')).toEqual([]);
    await vivir(15);
    expect(stripe.intentos).toEqual([]);
    expect(correos(c, 'pago pendiente')).toHaveLength(1);
  });

  it('no se activa sin un buzón donde leer las bajas', async () => {
    const cookie = await entrar();
    const activar = async () => (await ajustar({ cardRenewal: true }, { cookie })).statusCode;
    expect(await activar()).toBe(200);
    setSetting('captacion.buzon.clientes', null);
    expect(await activar()).toBe(400);
  });

  it('el enlace que pide la administración no es el que marcó el titular', async () => {
    const c = cliente();
    const f = createInvoice({ workspace_id: c.ws, period_start: 0, period_end: 0, currency: 'EUR', subtotal_cents: 20000, tax_cents: 0, tax_rate: 0, total_cents: 20000, lines: '[]', status: 'issued', number: 'F-1', issued_at: Date.now() });
    const casilla = (await api('GET', `${c.ruta}/overview`, c.dueno)).json.invoices[0].autopay;
    await api('POST', `${c.ruta}/invoices/${f.id}/stripe-link`, c.dueno, { guardarTarjeta: casilla.version });
    const r = await enlaceStripeFactura(facturas(c)[0], { successUrl: 'https://x.test', cancelUrl: 'https://x.test', emitirBorrador: false, soloTarjeta: true, alRegistrar: () => undefined, guardar: null });
    expect(r).toMatchObject({ ok: true });
    expect([...stripe.sesiones.values()].map((s) => [s.status, s.guarda])).toEqual([['expired', true], ['open', false]]);
  });

  it('mientras Stripe no dice qué tarjeta es, el cliente ya puede quitarla', async () => {
    const c = cliente();
    await guardar(c);
    negocioRun("UPDATE tarjetas_guardadas SET estado = 'por_leer' WHERE workspace_id = ?", c.ws);
    expect((await api('GET', `${c.ruta}/overview`, c.dueno)).json.autopay).toMatchObject({ card: null, pending: true });
    expect((await api('DELETE', `${c.ruta}/tarjeta`, c.dueno)).status).toBe(200);
    expect((await api('GET', `${c.ruta}/overview`, c.dueno)).json.autopay.pending).toBe(false);
  });
});

describe('Skyway se apaga a mitad', () => {
  const estado = (c: Cliente) => ({
    factura: facturas(c).map((f) => [f.status, f.stripe_pending_session]),
    cobros: negocioAll<CobroTarjetaRow>('SELECT * FROM cobros_tarjeta').map((x) => [x.estado, x.importe_cents]),
  });
  it.each(['cobra', 'red_tras_cobrar'] as const)('al cobrar (%s): nunca dos veces', async (responde) => {
    const c = cliente();
    await guardar(c);
    while (!facturas(c).length) {
      vi.setSystemTime(Date.now() + DAY);
      billingAutomationTick(new Date());
      await avisosRenovacionTick();
    }
    vi.setSystemTime(Date.now() + DAY);
    const cuando = Date.now();
    stripe.responde = responde;
    const cortes = await cortesDe(() => cobrosTarjetaTick());
    expect(cortes.length).toBeGreaterThan(2);
    const cobrado = [...stripe.intentos];
    expect(cobrado).toHaveLength(1);
    for (const corte of cortes) {
      arrancarCon(corte.base);
      const anotado = negocioGet<{ estado: string }>('SELECT estado FROM cobros_tarjeta')?.estado;
      // Pedido y sin respuesta: puede que Stripe lo tenga o que no le haya llegado.
      for (const enStripe of anotado === 'en_curso' ? [cobrado, []] : [anotado ? cobrado : []]) {
        arrancarCon(corte.base);
        vi.setSystemTime(cuando);
        stripe.intentos.splice(0, stripe.intentos.length, ...enStripe);
        stripe.responde = 'cobra';
        await cobrosTarjetaTick();
        await vivir(2);
        expect(stripe.intentos, corte.tras).toHaveLength(1);
        expect(estado(c), corte.tras).toEqual({ factura: [['paid', null]], cobros: [['cobrado', 4719]] });
      }
    }
  });

  it('al enviar el aviso: ni se pierde ni se cobra sin él', async () => {
    const c = cliente();
    await guardar(c);
    vi.setSystemTime(Date.now() + 40 * DAY);
    const cuando = Date.now();
    const cortes = await cortesDe(() => avisosRenovacionTick());
    expect(avisos(c)).toHaveLength(1);
    for (const corte of cortes) {
      arrancarCon(corte.base);
      smtp.enviados.length = 0;
      stripe.intentos.length = 0;
      vi.setSystemTime(cuando);
      await vivir(60);
      const enviado = negocioGet("SELECT 1 FROM avisos_renovacion WHERE estado = 'enviado'");
      if (enviado) expect(stripe.intentos, corte.tras).toHaveLength(1);
      else {
        expect(stripe.intentos, corte.tras).toEqual([]);
        expect(alertas(c), corte.tras).toContain(`Aviso de renovación sin confirmar: ${c.nombre}`);
      }
    }
  });
});

describe('en el presupuesto', () => {
  /** Acepta un presupuesto con esas líneas y devuelve su ruta en la web. */
  const aceptar = async (datos: Json, via: 'client_link' | 'admin' = 'client_link') => {
    const q = createQuote({ title: 'Web', ...datos } as Parameters<typeof createQuote>[0], 'admin@nubimio.test');
    const enviado = (await sendQuote(q, { sendEmail: false }, 'admin@nubimio.test')).quote;
    acceptQuote(enviado, { version: enviado.version, name: 'Ana', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL }, { via, ip: '', ua: '', userId: null });
    const final = getQuote(q.id)!;
    return { q: final, ws: final.workspace_id!, ruta: `/api/portal/quotes/by-token/${quotePublicUrl(final)!.split('/presupuesto/')[1]}` };
  };
  const web = { label: 'Web', qty: 1, unitCents: 20000, taxRate: 21, period: 'once' };
  const anual = { label: 'Renovación', qty: 1, unitCents: 3900, taxRate: 21, period: 'yearly' };
  const permisoAlPagar = async (ruta: string) => (await api('GET', ruta)).json.quote.payment.autopay;
  const nuevo = (email: string) => ({ customerName: 'Nuevo SL', email });

  it('con cuota mensual también se autoriza al aceptar, y sin nada que renovar no se guarda', async () => {
    configurarLegal();
    saveQuoteSettings({ onAccept: 'issue' });
    setBillingAutomation({ monthlyAutopay: true });
    const terms = getQuoteSettings().domainTerms;
    const mes = await aceptar({ ...nuevo('mes@cliente.test'), terms, lines: [web, { ...anual, label: 'Mantenimiento', unitCents: 1000, period: 'monthly' }] });
    expect(await permisoAlPagar(mes.ruta)).toMatchObject({ accepted: true, version: 'P1.C2.card.1000', monthlyBaseCents: 1000 });
    const una = await aceptar({ ...nuevo('una@cliente.test'), terms, lines: [web] });
    expect(await permisoAlPagar(una.ruta)).toBeNull();
  });

  it('se pregunta con la casilla si algo se contrató sin la cláusula o si el cliente ha quitado su tarjeta', async () => {
    configurarLegal();
    saveQuoteSettings({ onAccept: 'issue' });
    const terms = getQuoteSettings().domainTerms;
    const sin = await aceptar({ ...nuevo('sin@cliente.test'), terms: 'Condiciones de antes.', lines: [web, anual] });
    expect(await permisoAlPagar(sin.ruta)).toMatchObject({ accepted: false, title: textoPermiso(3900, false) });
    // Una cuenta con servicios anteriores: el permiso también los cobraría.
    const c = cliente();
    const mas = await aceptar({ workspaceId: c.ws, customerName: c.nombre, email: c.correo, terms, lines: [web, anual] });
    expect(await permisoAlPagar(mas.ruta)).toMatchObject({ accepted: false });
    // Lo aceptó la administración por él: no es su permiso.
    const admin = await aceptar({ ...nuevo('admin@cliente.test'), terms, lines: [web, anual] }, 'admin');
    expect(await permisoAlPagar(admin.ruta)).toMatchObject({ accepted: false });
    const con = await aceptar({ ...nuevo('con@cliente.test'), terms, lines: [web, anual] });
    // Una cuota añadida a mano después de aceptar tampoco está en el presupuesto.
    const p = createProduct({ name: 'Añadida', billing_model: 'subscription', interval: 'yearly', price_cents: 1200, tax_rate: 21, currency: 'EUR' });
    const mano = createSubscription({ workspace_id: con.ws, product_id: p.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'yearly', status: 'active', anchor_day: 1, started_at: Date.now(), cancelled_at: null });
    expect(await permisoAlPagar(con.ruta)).toMatchObject({ accepted: false });
    negocioRun("UPDATE workspace_subscriptions SET status = 'cancelled' WHERE id = ?", mano.id);
    const aviso = await permisoAlPagar(con.ruta);
    expect(aviso.accepted).toBe(true);
    await api('POST', `${con.ruta}/stripe-link`, undefined, { guardarTarjeta: aviso.version });
    // Ese enlace guarda la tarjeta de quien lo abra: no sale en el correo, en la web ni en el panel.
    const factura = getInvoice(con.q.deposit_invoice_id!)!;
    expect(factura.stripe_url).toBeTruthy();
    await sendInvoiceEmail(factura);
    const correo = smtp.enviados.filter((e) => e.to === 'con@cliente.test' && e.subject.startsWith('Factura ')).at(-1)!;
    expect(correo.text).not.toContain(factura.stripe_url!);
    expect((await api('GET', con.ruta)).json.quote.payment.stripeUrl).toBeNull();
    // Si cambia el importe, la sesión abierta no sirve: el permiso guardado sería el de antes.
    const abierta = factura.stripe_session_id;
    negocioRun("UPDATE tarjetas_guardadas SET permiso_version = 'P1.4.0.1' WHERE session_id = ?", abierta);
    await api('POST', `${con.ruta}/stripe-link`, undefined, { guardarTarjeta: aviso.version });
    expect(getInvoice(factura.id)!.stripe_session_id).not.toBe(abierta);
    retirarTarjeta(con.ws, 'cliente');
    expect(await permisoAlPagar(con.ruta)).toMatchObject({ accepted: false });
  });

  it('la primera cuota mensual de lo contratado se carga en la tarjeta con la que se pagó el presupuesto', async () => {
    configurarLegal();
    saveQuoteSettings({ onAccept: 'issue' });
    setBillingAutomation({ monthlyAutopay: true });
    const { ws, ruta } = await aceptar({ ...nuevo('plan@cliente.test'), terms: getQuoteSettings().domainTerms, lines: [web, { ...anual, label: 'Mantenimiento', unitCents: 1000, period: 'monthly' }] });
    const { version } = await permisoAlPagar(ruta);
    expect((await api('POST', `${ruta}/stripe-link`, undefined, { guardarTarjeta: version })).status).toBe(200);
    stripe.sesiones.get(ultimaSesion())!.status = 'complete';
    await webhook('checkout.session.completed', ultimaSesion());
    const cuota = negocioGet<{ id: string }>('SELECT id FROM workspace_subscriptions WHERE workspace_id = ?', ws)!;
    expect(JSON.parse(tarjetaActiva(ws)!.cuota_precios!)).toEqual({ [`sub:${cuota.id}`]: 1000 });
    const mensual = () => negocioGet<{ status: string; total_cents: number }>("SELECT * FROM workspace_invoices WHERE workspace_id = ? AND total_cents < 2000 ORDER BY created_at LIMIT 1", ws);
    for (let i = 0; i < 60 && mensual()?.status !== 'paid'; i++) {
      await vivir(1);
      for (let n = 0; n < 200 && negocioGet('SELECT 1 FROM workspace_invoices WHERE workspace_id = ? AND envio_pendiente > 0', ws); n++) await new Promise((r) => setTimeout(r, 5));
    }
    expect(mensual()).toMatchObject({ status: 'paid' });
    expect(stripe.intentos.map((i) => i.amount)).toEqual([mensual()!.total_cents]);
  });

  it('la cláusula del presupuesto autoriza guardar la tarjeta al pagar, sin casilla', async () => {
    configurarLegal();
    saveQuoteSettings({ onAccept: 'issue' });
    const renovacion = createProduct({ name: 'Renovación de la web de una página', billing_model: 'subscription', interval: 'yearly', price_cents: 3900, tax_rate: 21, currency: 'EUR' });
    updateProduct(renovacion.id, { first_charge_months: 12 });
    const q = createQuote(
      {
        customerName: 'Nuevo SL', email: 'nuevo@cliente.test', title: 'Web',
        terms: getQuoteSettings().domainTerms,
        lines: [
          { label: 'Web de una página', qty: 1, unitCents: 20000, taxRate: 21, period: 'once' },
          { label: 'Renovación', qty: 1, unitCents: 3900, taxRate: 21, period: 'yearly', productId: renovacion.id },
        ],
      },
      'admin@nubimio.test',
    );
    const enviado = (await sendQuote(q, { sendEmail: false }, 'admin@nubimio.test')).quote;
    expect(getQuoteSettings().domainTerms).toMatch(/\d bis\. Cobro automático\.[^]*\d ter\. Cambios de precio y de condiciones/);
    acceptQuote(enviado, { version: enviado.version, name: 'Ana', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL }, { via: 'client_link', ip: '', ua: '', userId: null });
    const ruta = `/api/portal/quotes/by-token/${quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1]}`;
    const { json } = await api('GET', ruta);
    expect(json.quote.payment.autopay).toMatchObject({ yearlyBaseCents: 3900, accepted: true, title: textoPermiso(3900, false) });
    // Una web anterior enseña la casilla: sin marcarla, no manda la versión: paga sin guardar nada.
    await api('POST', `${ruta}/stripe-link`, undefined, {});
    expect(stripe.sesiones.get(ultimaSesion())).toMatchObject({ guarda: false });
    setBillingAutomation({ emailOnPaid: true });
    const r = await api('POST', `${ruta}/stripe-link`, undefined, { guardarTarjeta: json.quote.payment.autopay.version });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(stripe.sesiones.get(ultimaSesion())).toMatchObject({ mode: 'payment', guarda: true, amount: 24200 });
    stripe.sesiones.get(ultimaSesion())!.status = 'complete';
    await webhook('checkout.session.completed', ultimaSesion());
    const guardada = tarjetaActiva(getQuote(q.id)!.workspace_id!)!;
    expect(guardada).toMatchObject({ ultimos4: '4242', permiso_via: 'client_link' });
    // La prueba lleva la cláusula aceptada y la versión de las condiciones.
    expect(guardada.permiso_texto).toMatch(/^Presupuesto \S+, \d bis\. Cobro automático\. Al pagar con tarjeta[^]*orden SEPA\. Versión 1\.1 de nubimio\.com\/condiciones-cobro\.$/);
    const recibos = () => smtp.enviados.filter((e) => e.to === 'nuevo@cliente.test' && e.subject.startsWith('Pago recibido'));
    for (let i = 0; i < 200 && recibos().length === 0; i++) await new Promise((f) => setTimeout(f, 5));
    expect(recibos()[0].text).toContain('La tarjeta se ha guardado para los próximos cobros.');
  });

  it('con una cuota mensual en el presupuesto no se ofrece guardarla: esa renovación irá con el consumo', async () => {
    configurarLegal();
    saveQuoteSettings({ onAccept: 'issue' });
    const c = cliente();
    const q = createQuote(
      {
        workspaceId: c.ws, customerName: c.nombre, email: c.correo, title: 'Mantenimiento',
        lines: [
          { label: 'Alta', qty: 1, unitCents: 5000, taxRate: 21, period: 'once' },
          { label: 'Mantenimiento', qty: 1, unitCents: 1000, taxRate: 21, period: 'monthly' },
        ],
      },
      'admin@nubimio.test',
    );
    const enviado = (await sendQuote(q, { sendEmail: false }, 'admin@nubimio.test')).quote;
    acceptQuote(enviado, { version: enviado.version, name: 'Ana', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL }, { via: 'client_link', ip: '', ua: '', userId: null });
    const { json } = await api('GET', `/api/portal/quotes/by-token/${quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1]}`);
    expect(json.quote.payment).toMatchObject({ cardPayment: true, autopay: null });
  });

  it('las cláusulas entran una sola vez y la del cobro solo con el ajuste activado', () => {
    const base = '1. Precio.\nX.\n\n5. Renovación y baja.\nY.\n\n6. Datos.\nZ.';
    const sin = conClausulasDeRenovacion(base, false);
    const con = conClausulasDeRenovacion(base, true);
    expect(sin).toContain('5 bis. Cambios de precio y de condiciones');
    expect(sin).not.toContain('5 ter');
    expect(con).toContain('5 bis. Cobro automático. Al pagar con tarjeta, el Cliente autoriza a Nubimio a guardarla y a cargar en ella los siguientes cobros de los servicios contratados, con aviso previo por correo, según las condiciones publicadas en nubimio.com/condiciones-cobro. Puede eliminarla');
    expect(clausulaDeCobro(con)).toMatch(/^5 bis\. Cobro automático\.[^]*orden SEPA\.$/);
    // La anterior no autorizaba nada por sí sola.
    for (const t of [sin, '5 bis. Cobro automático. Es voluntario. Si lo autoriza, Nubimio cobra sus facturas.']) expect(clausulaDeCobro(t)).toBeNull();
    // Las cláusulas largas de antes se sustituyen.
    expect(conClausulasDeRenovacion(base.replace('\n\n6.', '\n\n5 bis. Cobro automático de las renovaciones. Largo.\n\n6.'), true)).toBe(con);
    expect(con).toContain('5 ter. Cambios de precio y de condiciones');
    expect(con.indexOf('5 ter')).toBeLessThan(con.indexOf('6. Datos'));
    expect(conClausulasDeRenovacion(con, true)).toBe(con);
    expect(conClausulasDeRenovacion('Sin cláusula de renovación.', true)).toBe('Sin cláusula de renovación.');
  });
});

describe('la cuota mensual, con tarjeta o por domiciliación', () => {
  const activar = (directDebit = true) => setBillingAutomation({ monthlyAutopay: true, directDebit });
  const anuncios = (c: Cliente) => smtp.enviados.filter((e) => e.to === c.correo && e.text.includes('No es necesaria ninguna gestión') && e.subject.startsWith('Factura '));
  const primera = async (c: Cliente) => {
    for (let i = 0; i < 40 && facturas(c).length === 0; i++) await vivir(1);
    // El PDF se genera de verdad: el correo sale un poco después.
    for (let i = 0; i < 100 && !facturas(c)[0]?.emailed_at && !smtp.caido; i++) await new Promise((f) => setTimeout(f, 5));
    return facturas(c)[0];
  };

  it('una casilla por forma de pago, con el texto de Legal; la domiciliación, solo con su ajuste', async () => {
    const c = cliente({ mensual: true, dias: 200 });
    activar(false);
    let { autopay } = (await api('GET', `${c.ruta}/overview`, c.dueno)).json;
    expect(autopay.consents.map((p: Json) => [p.kind, p.monthlyBaseCents])).toEqual([['card', 1000]]);
    activar();
    ({ autopay } = (await api('GET', `${c.ruta}/overview`, c.dueno)).json);
    expect(autopay.consents.map((p: Json) => p.kind)).toEqual(['card', 'sepa_debit']);
    expect(autopay.consents[1].title).toBe(textoPermisoCuota('sepa_debit', 1000));
    expect(autopay.consents[1].title).toContain('(cuota actual: 10\u00a0€ + IVA)');
    expect(autopay.consent.kind).toBe('card');
    const t = await guardar(c, 'sepa_debit');
    expect(stripe.peticiones.at(-1)!.get('allowed_payment_method_types[0]')).toBe('sepa_debit');
    expect(t).toMatchObject({ tipo: 'sepa_debit', cuota: 1, ultimos4: '1332', banco: '2100', mandato: 'NUBIMIO1', solo_dominios: 0 });
    const visto = (await api('GET', `${c.ruta}/overview`, c.dueno)).json.autopay;
    expect(visto.card).toMatchObject({ kind: 'sepa_debit', monthly: true, last4: '1332', brand: '' });
    expect(visto.removeText).toContain('Si anulas la domiciliación');
    expect(JSON.stringify(visto)).not.toMatch(/NUBIMIO1|mandate|pm_/);
  });

  it('con tarjeta: la factura dice el día, se cobra cinco días después y se repite cada mes', async () => {
    const c = cliente({ mensual: true, dias: 200 });
    activar();
    await guardar(c);
    const f = await primera(c);
    const p = cobroPrevisto(f)!;
    expect(p.estado).toBe('previsto');
    const at = (p as { at: number }).at;
    expect(anuncios(c)).toHaveLength(1);
    expect(at - anuncios(c)[0].at).toBeGreaterThanOrEqual(5 * DAY);
    expect(anuncios(c)[0].text).toContain(`El ${fechaCorreo(at).replace(/\u00a0/g, ' ')} cargaremos`);
    expect(anuncios(c)[0].text).toContain('en tu tarjeta Visa acabada en 4242');
    expect(anuncios(c)[0].text).not.toContain('ES91');
    expect(f.due_at!).toBeGreaterThanOrEqual(at);
    // El correo de cada factura sale en segundo plano y, con la CI cargada, tarda más que los días simulados:
    // sin él no hay aviso del cargo, así que se espera a que salga antes de pasar de día.
    const conCorreo = async () => {
      for (let i = 0; i < 1000 && negocioGet('SELECT 1 FROM workspace_invoices WHERE workspace_id = ? AND envio_pendiente > 0', c.ws); i++) await new Promise((r) => setTimeout(r, 10));
    };
    await vivir(4, conCorreo);
    expect(stripe.intentos).toEqual([]);
    await vivir(4, conCorreo);
    expect(facturas(c)[0]).toMatchObject({ status: 'paid' });
    expect(stripe.intentos.map((i) => [i.amount, i.tipo])).toEqual([[facturas(c)[0].total_cents, 'card']]);
    await vivir(62, conCorreo);
    expect(stripe.intentos).toHaveLength(3);
    expect(facturas(c).every((x) => x.status === 'paid')).toBe(true);
  });

  it('por domiciliación: mientras el banco la tramita no se pide otro pago ni cuenta como impago, y al confirmarse queda pagada', async () => {
    const c = cliente({ mensual: true, dias: 200 });
    activar();
    await guardar(c, 'sepa_debit');
    stripe.responde = 'procesando';
    await primera(c);
    expect(anuncios(c)[0].text).toContain('en tu cuenta bancaria acabada en 1332');
    await vivir(13);
    expect(stripe.intentos.map((i) => i.tipo)).toEqual(['sepa_debit']);
    const r = (await api('GET', `${c.ruta}/overview`, c.dueno)).json;
    expect(r.invoices[0]).toMatchObject({ overdue: false, cardPayment: false, autoCharge: { kind: 'sepa_debit', last4: '1332', processing: true } });
    expect(r.balance.dueCents).toBe(0);
    expect(alertas(c).filter((a) => a.startsWith('Cobro sin confirmar'))).toEqual([]);
    expect(getWorkspace(c.ws)!.dunning_stage ?? 0).toBe(0);
    stripe.intentos[0].status = 'succeeded';
    setBillingAutomation({ emailOnPaid: true });
    await vivir(1);
    expect(facturas(c)[0].status).toBe('paid');
    for (let i = 0; i < 100 && correos(c, 'Pago recibido').length === 0; i++) await new Promise((f) => setTimeout(f, 5));
    expect(correos(c, 'Pago recibido')[0].text).toContain('Domiciliación bancaria');
  });

  it('si el banco no acepta el recibo, se avisa una vez y se puede pagar de otra forma', async () => {
    const c = cliente({ mensual: true, dias: 200 });
    activar();
    await guardar(c, 'sepa_debit');
    stripe.responde = 'procesando';
    await primera(c);
    await vivir(8);
    Object.assign(stripe.intentos[0], { status: 'requires_payment_method', error: { code: 'insufficient_funds' } });
    await vivir(1);
    expect(correos(c, 'No se ha podido cobrar la factura')).toHaveLength(1);
    expect(correos(c, 'No se ha podido cobrar')[0].text).toContain('por domiciliación');
    await vivir(3);
    expect(stripe.intentos).toHaveLength(1);
    expect((await api('GET', `${c.ruta}/overview`, c.dueno)).json.invoices[0]).toMatchObject({ cardPayment: true, autoCharge: null });
  });

  it('sin el correo de la factura no se cobra; cuando sale, los cinco días cuentan desde entonces', async () => {
    const c = cliente({ mensual: true, dias: 200 });
    activar();
    await guardar(c);
    smtp.caido = true;
    await primera(c);
    await vivir(8);
    expect(stripe.intentos).toEqual([]);
    smtp.caido = false;
    const r = await app.inject({ method: 'POST', url: `/api/invoices/${facturas(c)[0].id}/email`, headers: { authorization: `Bearer ${adminToken}` } });
    expect(r.statusCode, r.body).toBe(200);
    const salio = anuncios(c)[0];
    await vivir(8);
    expect(stripe.intentos).toHaveLength(1);
    expect(facturas(c)[0].paid_at! - salio.at).toBeGreaterThanOrEqual(5 * DAY);
  });

  it('si cambia o quita la forma de pago después de la factura, no se carga en la nueva', async () => {
    const c = cliente({ mensual: true, dias: 200 });
    activar();
    await guardar(c);
    await primera(c);
    await guardar(c, 'sepa_debit');
    await vivir(8);
    expect(stripe.intentos).toEqual([]);
    expect(correos(c, 'pago pendiente')).toHaveLength(1);
    const d = cliente({ mensual: true, dias: 200 });
    await guardar(d, 'sepa_debit');
    await primera(d);
    expect((await api('DELETE', `${d.ruta}/tarjeta`, d.dueno)).status).toBe(200);
    await vivir(8);
    expect(negocioAll('SELECT 1 FROM cobros_tarjeta WHERE workspace_id = ? AND payment_intent_id IS NOT NULL', d.ws)).toEqual([]);
    expect(correos(d, 'pago pendiente')[0].text).toContain('Has anulado la domiciliación');
  });

  it('una subida sin aviso no se cobra automáticamente; una rebaja, sí', async () => {
    const c = cliente({ mensual: true, dias: 200 });
    activar();
    await guardar(c);
    const mensual = negocioGet<{ product_id: string }>("SELECT product_id FROM workspace_subscriptions WHERE workspace_id = ? AND interval = 'monthly'", c.ws)!.product_id;
    updateProduct(mensual, { price_cents: 1500 });
    await primera(c);
    await vivir(8);
    expect(stripe.intentos).toEqual([]);
    expect(anuncios(c)).toEqual([]);
    expect(correos(c, 'Factura ')[0].text).toContain('Esta factura no se cobrará automáticamente.');
    // La primera sigue sin pagar: con la cuenta suspendida por ella tampoco se cargaría la rebaja.
    updateWorkspace(c.ws, { dunning_exempt: 1 });
    updateProduct(mensual, { price_cents: 900 });
    await vivir(31);
    expect(stripe.intentos.map((i) => i.amount)).toEqual([facturas(c)[1].total_cents]);
  });

  it('una renovación anual entra en el cargo del mes solo con su aviso de 30 días', async () => {
    const c = cliente({ mensual: true, dias: 60 });
    activar();
    await guardar(c);
    await vivir(100);
    expect(avisos(c)).toHaveLength(1);
    expect(avisos(c)[0].text).toContain('junto con la cuota del mes');
    const conAnual = facturas(c).find((f) => (JSON.parse(f.lines) as InvoiceLine[]).some((l) => l.annualFee))!;
    expect(conAnual).toMatchObject({ status: 'paid' });
    expect(conAnual.paid_at! - avisos(c)[0].at).toBeGreaterThanOrEqual(30 * DAY);
    expect(stripe.intentos.some((i) => i.amount === conAnual.total_cents)).toBe(true);
    // Sin ese aviso, la factura entera se paga con el enlace.
    const d = cliente({ mensual: true, dias: 60 });
    await guardar(d);
    const anualDe = () => facturas(d).find((f) => (JSON.parse(f.lines) as InvoiceLine[]).some((l) => l.annualFee));
    await vivir(100, () => void negocioRun("UPDATE avisos_renovacion SET estado = 'pendiente', enviado_at = NULL, intentos = 40 WHERE workspace_id = ?", d.ws));
    expect(anualDe()).toMatchObject({ status: 'issued' });
    expect(cobroDeFactura(anualDe()!.id)).toBeNull();
  });

  it('apagar el ajuste detiene los cobros, y quien solo autorizó sus renovaciones no paga así la cuota', async () => {
    const c = cliente({ mensual: true, dias: 200 });
    activar();
    await guardar(c, 'sepa_debit');
    await primera(c);
    setBillingAutomation({ directDebit: false });
    await vivir(8);
    expect(stripe.intentos).toEqual([]);
    expect(correos(c, 'pago pendiente')).toHaveLength(1);
    const d = cliente({ dias: 200 });
    await guardar(d);
    expect(tarjetaActiva(d.ws)!.cuota).toBe(0);
    const p = createProduct({ name: 'Extra', billing_model: 'subscription', interval: 'monthly', price_cents: 500, tax_rate: 21, currency: 'EUR' });
    createSubscription({ workspace_id: d.ws, product_id: p.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'monthly', status: 'active', anchor_day: 1, started_at: Date.now(), cancelled_at: null });
    await vivir(45);
    expect(facturas(d).length).toBeGreaterThan(0);
    expect(stripe.intentos).toEqual([]);
  });

  it('activar un cobro automático exige la sesión del navegador; desactivarlo, no, y todo queda en la auditoría', async () => {
    setBillingAutomation({ cardRenewal: false, monthlyAutopay: false, directDebit: false });
    for (const k of ['cardRenewal', 'monthlyAutopay', 'directDebit']) {
      const r = await ajustar({ [k]: true, emailOnPaid: true }, conToken());
      expect([r.statusCode, r.json().code], k).toEqual([403, 'session_required']);
    }
    expect((await ajustar({ cardRenewal: true, monthlyAutopay: true, directDebit: true }, { cookie: await entrar() })).statusCode).toBe(200);
    // Guardar otro ajuste con los tres ya activados no los activa.
    expect((await ajustar({ cardRenewal: true, monthlyAutopay: true, directDebit: true, dunningGraceDays: 15 }, conToken())).statusCode).toBe(200);
    expect((await ajustar({ cardRenewal: false }, conToken())).json().automation).toMatchObject({ cardRenewal: false, monthlyAutopay: false, directDebit: false });
    const detalles = listAudit({}).filter((a) => a.action === 'billing_automation_updated').map((a) => a.detail ?? '');
    for (const estado of ['activado', 'desactivado']) {
      for (const que of ['renovaciones con la tarjeta guardada', 'cobro automático de la cuota mensual', 'domiciliación bancaria']) expect(detalles.some((d) => d.includes(`${que}: ${estado}`)), que).toBe(true);
    }
  });

  /** El borrador del mes, como lo devuelve el editor del panel: sin lo que solo sabe el servidor. */
  const borrador = async (c: Cliente) => {
    setBillingAutomation({ autoIssue: false });
    const leer = () => negocioGet<InvoiceRow>("SELECT * FROM workspace_invoices WHERE workspace_id = ? AND status = 'draft'", c.ws);
    for (let i = 0; i < 40 && !leer(); i++) await vivir(1);
    const inv = leer()!;
    const lineas = (JSON.parse(inv.lines) as InvoiceLine[]).map(({ label, kind, qty, unitCents, taxRate, irpfRate, chargeId }) => ({ label, kind, qty, unitCents, taxRate, irpfRate, chargeId }));
    return { inv, lineas };
  };
  const emitir = async (c: Cliente, id: string) => {
    setBillingAutomation({ autoIssue: true });
    const r = await editar(id, { status: 'issued' });
    expect(r.statusCode, r.body).toBe(200);
    return cobroPrevisto(facturas(c)[0]);
  };

  it('editar el borrador no borra lo que se comprueba antes de cobrar', async () => {
    activar();
    // Guardado sin cambiar nada: se carga igual.
    const c = cliente({ mensual: true, dias: 200 });
    await guardar(c);
    const uno = await borrador(c);
    expect((await editar(uno.inv.id, { lines: uno.lineas })).statusCode).toBe(200);
    expect((await emitir(c, uno.inv.id))?.estado).toBe('previsto');
    // Con una subida del catálogo: sigue sin cargarse después de guardar.
    const d = cliente({ mensual: true, dias: 200 });
    await guardar(d);
    updateProduct(negocioGet<{ product_id: string }>("SELECT product_id FROM workspace_subscriptions WHERE workspace_id = ? AND interval = 'monthly'", d.ws)!.product_id, { price_cents: 1500 });
    const dos = await borrador(d);
    expect((await editar(dos.inv.id, { lines: dos.lineas.map((l) => ({ ...l, monthlyFee: { key: 'x', cents: 1 } })) })).statusCode).toBe(200);
    expect(await emitir(d, dos.inv.id)).toBeNull();
  });

  it('una línea añadida o encarecida a mano, por el precio o por la cantidad, no se carga', async () => {
    activar();
    const cambios: ((ls: Json[]) => Json[])[] = [
      (ls) => ls.map((l) => ({ ...l, unitCents: l.unitCents + 100 })),
      (ls) => ls.map((l) => ({ ...l, qty: l.qty * 2 })),
      (ls) => [...ls, { label: 'Trabajo extra', kind: 'custom', qty: 1, unitCents: 5000, taxRate: 21 }],
      (ls) => ls.map((l) => ({ ...l, label: 'Otro concepto' })),
    ];
    for (const cambio of cambios) {
      const c = cliente({ mensual: true, dias: 200 });
      await guardar(c);
      const { inv, lineas } = await borrador(c);
      expect((await editar(inv.id, { lines: cambio(lineas) })).statusCode).toBe(200);
      expect(await emitir(c, inv.id)).toBeNull();
    }
    // Una rebaja sí se carga.
    const c = cliente({ mensual: true, dias: 200 });
    await guardar(c);
    const { inv, lineas } = await borrador(c);
    await editar(inv.id, { lines: lineas.map((l) => ({ ...l, unitCents: l.unitCents - 100 })) });
    expect((await emitir(c, inv.id))?.estado).toBe('previsto');
  });

  it('la anualidad del plan no entra en el cargo del mes aunque se edite el borrador', () => {
    const guardada: InvoiceLine = { label: 'Plan', kind: 'plan', qty: 1, unitCents: 9000, amountCents: 9000, annualPlan: true };
    expect(conservarMarcas([guardada], [{ label: 'Plan', kind: 'plan', qty: 1, unitCents: 9000 }])[0]).toMatchObject({ annualPlan: true });
    const rebajada: InvoiceLine = { label: 'Descuento', kind: 'discount', qty: 1, unitCents: -500, amountCents: -500 };
    expect(conservarMarcas([guardada, rebajada], [{ label: 'Plan', kind: 'plan', qty: 1, unitCents: 9000 }])[0]).toMatchObject({ noAceptada: true });
  });

  it('la subida se mira en lo que se paga: también cuenta una cantidad mayor o un descuento menor', async () => {
    activar();
    for (const sube of [
      (c: Cliente) => void negocioRun("UPDATE workspace_subscriptions SET qty = 2 WHERE workspace_id = ? AND interval = 'monthly'", c.ws),
      (c: Cliente) => void updateWorkspace(c.ws, { discount_pct: 0 }),
    ]) {
      const c = cliente({ mensual: true, dias: 200 });
      updateWorkspace(c.ws, { discount_pct: 20 });
      await guardar(c);
      sube(c);
      await primera(c);
      expect(cobroPrevisto(facturas(c)[0])).toBeNull();
      expect(cobroDeFactura(facturas(c)[0].id)).toBeNull();
    }
  });

  it('un cargo puesto por la administración no se carga; los minutos y el asistente, que el cliente contrató, sí', async () => {
    activar();
    for (const aceptado of [0, 1]) {
      const c = cliente({ mensual: true, dias: 200 });
      await guardar(c);
      createPendingCharge({ workspace_id: c.ws, product_id: null, label: 'Cambios', kind: 'custom', qty: 1, unit_cents: 2000, tax_rate: 21, irpf_rate: 0, aceptado });
      await primera(c);
      expect(cobroPrevisto(facturas(c)[0])?.estado ?? null).toBe(aceptado ? 'previsto' : null);
    }
  });

  it('una cuota añadida después del permiso no se carga hasta que el cliente la paga una vez', async () => {
    activar();
    const c = cliente({ mensual: true, dias: 200 });
    await guardar(c);
    const p = createProduct({ name: 'Extra', billing_model: 'subscription', interval: 'monthly', price_cents: 500, tax_rate: 21, currency: 'EUR' });
    createSubscription({ workspace_id: c.ws, product_id: p.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'monthly', status: 'active', anchor_day: 1, started_at: Date.now(), cancelled_at: null });
    await primera(c);
    expect(cobroPrevisto(facturas(c)[0])).toBeNull();
    expect((await editar(facturas(c)[0].id, { status: 'paid', payment_method: 'bank_transfer' })).statusCode).toBe(200);
    await vivir(40);
    expect(stripe.intentos.map((i) => i.amount)).toEqual([facturas(c)[1].total_cents]);
  });

  it('con el recibo en trámite, la factura no se anula, no se da por pagada ni se rectifica', async () => {
    const c = cliente({ mensual: true, dias: 200 });
    activar();
    await guardar(c, 'sepa_debit');
    stripe.responde = 'procesando';
    await primera(c);
    await vivir(8);
    const f = facturas(c)[0];
    expect(cobroDeFactura(f.id)?.estado).toBe('en_curso');
    for (const status of ['void', 'paid']) {
      const r = await editar(f.id, { status });
      expect([r.statusCode, r.json().code], status).toEqual([409, 'cobro_en_curso']);
    }
    const rect = await app.inject({ method: 'POST', url: `/api/invoices/${f.id}/rectify`, headers: conToken(), payload: { reason: 'Error en el importe', cause: 'R1' } });
    expect([rect.statusCode, rect.json().code], rect.body).toEqual([409, 'cobro_en_curso']);
    stripe.intentos[0].status = 'succeeded';
    await vivir(1);
    expect(facturas(c)[0].status).toBe('paid');
    await vivir(25);
    // Cada factura, un solo cargo: el de la primera y el del mes siguiente, que tiene otro importe.
    expect(stripe.intentos.map((i) => [i.cobroId, i.amount])).toEqual(facturas(c).map((x) => [cobroDeFactura(x.id)?.id, x.total_cents]));
    expect(stripe.intentos).toHaveLength(2);
  });

  it('con la cuenta suspendida o la baja pedida no se carga la cuota', async () => {
    activar();
    for (const frena of [(c: Cliente) => void updateWorkspace(c.ws, { status: 'suspended' }), (c: Cliente) => solicitar(c, 'finalizar', 'cuenta'), (c: Cliente) => solicitar(c, 'no_renovar', 'plan')]) {
      const c = cliente({ mensual: true, dias: 200 });
      await guardar(c);
      await primera(c);
      frena(c);
      expect(cobroPrevisto(facturas(c)[0])?.estado).toBe('retenido');
      await vivir(8);
      expect(stripe.intentos).toEqual([]);
    }
  });

  it('suspendida por impago después de la factura: no se carga y se avisa para pagarla con el enlace', async () => {
    activar();
    const c = cliente({ mensual: true, dias: 200 });
    await guardar(c);
    const f = await primera(c);
    expect(cobroPrevisto(f)?.estado).toBe('previsto');
    // La cuenta sigue activa durante la suspensión: solo cambia la etapa del impago.
    suspender(c);
    expect(getWorkspace(c.ws)!.status).toBe('active');
    expect(cobroPrevisto(facturas(c)[0])).toEqual({ estado: 'retenido', motivo: 'el servicio está suspendido por impago', baja: false });
    await cobrosTarjetaTick(Date.now() + 8 * DAY);
    expect(stripe.intentos).toEqual([]);
    expect(correos(c, 'pago pendiente')).toHaveLength(1);
  });

  it('suspendida antes de la factura: no se le anuncia ningún cargo; con un aviso de impago sin suspender, sí', async () => {
    activar();
    for (const [etapa, anunciados] of [[2, 0], [1, 1]]) {
      const c = cliente({ mensual: true, dias: 200 });
      await guardar(c);
      const f = await primera(c);
      negocioRun('DELETE FROM cargos_cuota WHERE invoice_id = ?', f.id);
      negocioRun('UPDATE workspace_invoices SET emailed_at = NULL WHERE id = ?', f.id);
      updateWorkspace(c.ws, { dunning_stage: etapa });
      prepararCargo(f.id);
      expect(negocioAll('SELECT 1 FROM cargos_cuota WHERE invoice_id = ?', f.id)).toHaveLength(anunciados);
    }
  });

  it('tras un recibo rechazado o devuelto hace falta un permiso nuevo', async () => {
    activar();
    for (const devuelto of [false, true]) {
      stripe.intentos.length = 0;
      const c = cliente({ mensual: true, dias: 200 });
      await guardar(c, 'sepa_debit');
      stripe.responde = 'procesando';
      await primera(c);
      await vivir(8);
      const i = stripe.intentos.at(-1)!;
      if (devuelto) {
        i.status = 'succeeded';
        await vivir(1);
        expect(facturas(c)[0].status).toBe('paid');
        expect(tarjetaActiva(c.ws)).not.toBeNull();
        avisoDeStripe({ id: 'evt_dev', type: 'charge.dispute.created', data: { object: { id: 'dp_1', charge: 'ch_1', payment_intent: i.id, amount: i.amount, currency: 'eur', reason: 'debit_not_authorized', status: 'lost' } } } as never);
      } else {
        Object.assign(i, { status: 'requires_payment_method', error: { code: 'insufficient_funds' } });
        await vivir(1);
      }
      expect(tarjetaActiva(c.ws) ?? null).toBeNull();
      await vivir(40);
      expect(stripe.intentos).toHaveLength(1);
    }
  });

  it('los ajustes dependen uno de otro, y apagar el primero apaga los demás', async () => {
    setBillingAutomation({ cardRenewal: true, monthlyAutopay: false, directDebit: false });
    const cookie = await entrar();
    const poner = (payload: object) => ajustar(payload, { cookie });
    expect((await poner({ directDebit: true })).statusCode).toBe(400);
    expect((await poner({ monthlyAutopay: true, directDebit: true })).json().automation).toMatchObject({ monthlyAutopay: true, directDebit: true });
    expect((await poner({ cardRenewal: false })).json().automation).toMatchObject({ cardRenewal: false, monthlyAutopay: false, directDebit: false });
  });
});

it('queda en la auditoría sin datos de la tarjeta', async () => {
  const c = cliente();
  await guardar(c);
  await hastaElCobro(c);
  const acciones = listAudit({}).map((a) => a.action);
  for (const a of ['portal_card_link', 'card_saved', 'renewal_notice_sent', 'card_charged']) expect(acciones).toContain(a);
  expect(JSON.stringify(listAudit({}))).not.toMatch(/4242|pm_cs|cus_/);
});
