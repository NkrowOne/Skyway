/**
 * Transferencias con Qonto: firma del aviso, lectura de ingresos y
 * conciliación con las facturas y los presupuestos por el concepto. Qonto es
 * un doble de `fetch`.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, getInvoice, getSetting, getUserByEmail, initDb, insertApiToken, listAlerts, setSetting, negocioRun } from '../src/db';
import { fijarFetchQontoParaPruebas, getQontoWebhookSecret, guardarClaveQonto, verificarFirmaQonto } from '../src/qonto';
import { QuoteRow, acceptQuote, createQuote, getQuote, sendQuote } from '../src/quotes';
import { issueInvoice, markIssuedInvoicePaid } from '../src/routes/billing';
import { patronNumero, sincronizarQonto, transferenciasAlDia } from '../src/transferencias';
import { conceptoTransferencia } from '../src/util';
import { hmacSha256, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let cookie = '';
let token: Record<string, string> = {};

/** Movimientos que «tiene» la cuenta del doble de Qonto. */
let movimientos: Record<string, unknown>[] = [];
/** Peticiones recibidas por el doble (URL y cabecera de autorización). */
const peticiones: { url: string; auth: string | null; method: string; body: string | null }[] = [];
let qontoCaido = false;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function qontoFalso(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const headers = (init?.headers ?? {}) as Record<string, string>;
  peticiones.push({ url, auth: headers.Authorization ?? null, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : null });
  if (qontoCaido) return json(401, { errors: [{ code: 'unauthorized' }] });
  if (url === 'https://thirdparty.qonto.com/v2/organization') {
    return json(200, {
      organization: {
        slug: 'nubimio-1234',
        legal_name: 'Eduardo Pruebas',
        bank_accounts: [
          { id: 'cta-otra', iban: 'ES1111111111111111111111', currency: 'EUR', status: 'active', main: false },
          { id: 'cta-1', iban: 'ES9121000418450200051332', currency: 'EUR', status: 'active', main: true },
        ],
      },
    });
  }
  if (url.startsWith('https://thirdparty.qonto.com/v2/transactions?')) {
    const q = new URL(url).searchParams;
    expect(q.get('bank_account_id')).toBe('cta-1');
    expect(q.get('side')).toBe('credit');
    return json(200, { transactions: movimientos, meta: { current_page: 1, next_page: null } });
  }
  if (url === 'https://thirdparty.qonto.com/v2/webhook_subscriptions' && init?.method === 'POST') {
    return json(201, { id: 'sub-1', callback_url: JSON.parse(String(init.body)).callback_url });
  }
  return json(404, { errors: [{ code: 'not_found' }] });
}

let secuencia = 0;
/** Un ingreso completado, como lo da `GET /v2/transactions`. */
function ingreso(importeCents: number, referencia: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  secuencia++;
  return {
    id: `tx-${secuencia}`,
    transaction_id: `nubimio-${secuencia}`,
    amount: importeCents / 100,
    amount_cents: importeCents,
    currency: 'EUR',
    side: 'credit',
    operation_type: 'income',
    status: 'completed',
    label: 'ANA GARCIA',
    clean_counterparty_name: 'Ana García',
    reference: referencia,
    settled_at: '2027-01-05T10:00:00.000Z',
    updated_at: new Date(Date.now() + secuencia * 1000).toISOString(),
    ...extra,
  };
}

async function presupuestoAceptado(email: string): Promise<QuoteRow> {
  const q = createQuote(
    {
      customerName: 'Cliente Transferencia SL',
      email,
      title: 'Pack Arranque',
      lines: [{ label: 'Web y correo', qty: 1, unitCents: 12000, taxRate: 21, period: 'once' }],
    },
    'admin@example.com',
  );
  const enviado = (await sendQuote(q, { sendEmail: false }, 'admin@example.com')).quote;
  acceptQuote(
    enviado,
    { version: enviado.version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL },
    { via: 'client_link', ip: '', ua: '', userId: null },
  );
  return getQuote(q.id)!;
}

/** Factura emitida y pendiente (la del pago al aceptar de un presupuesto). */
async function facturaPendiente(email: string) {
  const q = await presupuestoAceptado(email);
  const inv = issueInvoice(q.deposit_invoice_id!)!;
  return { q, inv };
}

const alertas = (tipo: string) => listAlerts({ limit: 500 }).filter((a) => a.type === tipo);

beforeAll(async () => {
  initDb();
  configurarLegal();
  app = buildApp();
  await app.ready();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: SAME_ORIGIN });
  expect(setup.statusCode, setup.body).toBe(200);
  cookie = String(setup.headers['set-cookie']).split(';')[0];
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  const admin = getUserByEmail('admin@example.com')!;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  token = { authorization: `Bearer ${secreto}` };
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio', taxId: '12345678Z', email: 'hola@nubimio.test', iban: 'ES91 2100 0418 4502 0005 1332' });
  setSetting('portal.skywayUrl', 'https://panel.nubimio.test');
  fijarFetchQontoParaPruebas(qontoFalso);
});

afterAll(async () => {
  fijarFetchQontoParaPruebas(null);
  await app.close();
  closeDb();
});

beforeEach(() => {
  movimientos = [];
  qontoCaido = false;
});

const conSesion = () => ({ cookie, ...SAME_ORIGIN });

describe('firma del aviso de Qonto', () => {
  it('acepta el ejemplo de la documentación de Qonto y rechaza lo demás', () => {
    const cab = 't=1704110400,v1=56aff06dc227db80d6568a5070f912c601c31f20451745d257cbc0b5dfa93805';
    expect(verificarFirmaQonto('{"test":"data"}', cab, 'test-secret')).toBe(true);
    expect(verificarFirmaQonto('{"test":"datos"}', cab, 'test-secret')).toBe(false);
    expect(verificarFirmaQonto('{"test":"data"}', cab, 'otro-secreto')).toBe(false);
    expect(verificarFirmaQonto('{"test":"data"}', 'v1=56aff06dc227db80d6568a5070f912c601c31f20451745d257cbc0b5dfa93805', 'test-secret')).toBe(false);
    expect(verificarFirmaQonto('{"test":"data"}', undefined, 'test-secret')).toBe(false);
  });
});

describe('número de factura en el concepto', () => {
  it('admite separadores, mayúsculas y ceros, pero no otro número que empiece igual', () => {
    const p = patronNumero('FRA-2027-0001')!;
    expect(p.test('FACTURA FRA-2027-0001')).toBe(true);
    expect(p.test('PAGO FRA 2027 0001 NUBIMIO')).toBe(true);
    expect(p.test('FRA20270001')).toBe(true);
    expect(p.test('FRA-2027-1')).toBe(true);
    expect(p.test('FRA-2027-0010')).toBe(false);
    expect(p.test('FRA-2027-00011')).toBe(false);
    expect(p.test('XFRA-2027-0001')).toBe(false);
    expect(p.test('FRA-2026-0001')).toBe(false);
    expect(patronNumero('7')).toBeNull();
  });

  it('el concepto que se enseña al cliente (sin guiones) se reconoce', () => {
    expect(conceptoTransferencia('FAC-2026-0012')).toBe('FAC20260012');
    expect(patronNumero('FAC-2026-0012')!.test(conceptoTransferencia('FAC-2026-0012'))).toBe(true);
    expect(patronNumero('PRE-2026-0001')!.test(conceptoTransferencia('PRE-2026-0001'))).toBe(true);
  });
});

describe('conexión y rutas', () => {
  it('sin sesión del navegador no se cambia la conexión (un token no vale)', async () => {
    const r = await app.inject({ method: 'PUT', url: '/api/billing/qonto', headers: token, payload: { login: 'nubimio-1234', secretKey: 'clave' } });
    expect(r.statusCode).toBe(403);
    expect(getSetting('qontoSecretKey')).toBeNull();
  });

  it('con la sesión: prueba la conexión, elige la cuenta del IBAN de las facturas y no devuelve la clave', async () => {
    const r = await app.inject({ method: 'PUT', url: '/api/billing/qonto', headers: conSesion(), payload: { login: 'nubimio-1234', secretKey: 'clave-secreta-qonto' } });
    expect(r.statusCode, r.body).toBe(200);
    const j: Json = r.json();
    expect(j.conectado).toBe(true);
    expect(j.organizacion).toBe('Eduardo Pruebas');
    expect(j.ibanDistinto).toBe(false);
    expect(r.body).not.toContain('clave-secreta-qonto');
    expect(getSetting('qontoBankAccountId')).toBe('cta-1');
    // La clave se guarda cifrada, nunca en claro en la base.
    expect(getSetting('qontoSecretKey')).toMatch(/^v1\./);
    expect(getSetting('qontoSecretKey')).not.toContain('clave-secreta-qonto');
    expect(peticiones.at(-1)!.auth).toBe('nubimio-1234:clave-secreta-qonto');
    const g = await app.inject({ method: 'GET', url: '/api/billing/qonto', headers: token });
    expect(g.statusCode).toBe(200);
    expect(g.body).not.toContain('clave-secreta-qonto');
  });

  it('el aviso se da de alta con un secreto propio y nunca se devuelve', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/billing/qonto/aviso', headers: conSesion(), payload: {} });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().aviso).toEqual({ activo: true, url: 'https://panel.nubimio.test/api/webhooks/qonto' });
    const enviado = JSON.parse(peticiones.at(-1)!.body!);
    expect(enviado.types).toEqual(['v1/transactions']);
    expect(enviado.secret).toBe(getQontoWebhookSecret());
    // Guardado cifrado: el valor de la base no contiene el secreto.
    expect(getSetting('qontoWebhookSecret')).not.toContain(enviado.secret);
    expect(r.body).not.toContain(enviado.secret);
  });

  it('el webhook exige la firma y solo dispara una lectura', async () => {
    const secreto = getQontoWebhookSecret()!;
    const raw = JSON.stringify({ type: 'v1/transactions', data: { id: 'falso', amount: 999999, reference: 'FRA-2027-0001' } });
    const mala = await app.inject({ method: 'POST', url: '/api/webhooks/qonto', headers: { 'content-type': 'application/json', 'x-qonto-signature': 't=1,v1=00' }, payload: raw });
    expect(mala.statusCode).toBe(401);
    const antes = peticiones.length;
    const t = Math.floor(Date.now() / 1000);
    const buena = await app.inject({
      method: 'POST',
      url: '/api/webhooks/qonto',
      headers: { 'content-type': 'application/json', 'x-qonto-signature': `t=${t},v1=${hmacSha256(secreto, `${t}.${raw}`)}` },
      payload: raw,
    });
    expect(buena.statusCode).toBe(200);
    await vi.waitFor(() => expect(peticiones.slice(antes).some((p) => p.url.includes('/v2/transactions?'))).toBe(true));
  });
});

describe('conciliación de los ingresos', () => {
  // Cada prueba de este bloque puede ejecutarse sola: la conexión se pone aquí.
  beforeEach(() => {
    setSetting('qontoLogin', 'nubimio-1234');
    guardarClaveQonto('clave-secreta-qonto');
    setSetting('qontoBankAccountId', 'cta-1');
    if (!getSetting('qontoCursor')) setSetting('qontoCursor', String(Date.now()));
  });

  it('importe exacto y número en el concepto: la factura queda cobrada por transferencia, con la fecha de Qonto', async () => {
    const { q, inv } = await facturaPendiente('exacta@nuevo.test');
    movimientos = [ingreso(inv.total_cents, `Pago factura ${inv.number!.replace(/-/g, ' ')}`)];
    const r = await sincronizarQonto();
    expect(r).toMatchObject({ leidos: 1, cobradas: 1, error: null });
    const pagada = getInvoice(inv.id)!;
    expect(pagada.status).toBe('paid');
    expect(pagada.payment_method).toBe('bank_transfer');
    expect(pagada.paid_at).toBe(Date.parse('2027-01-05T10:00:00.000Z'));
    // El presupuesto también queda cobrado (lo que arranca el alta «al cobrar»).
    expect(getQuote(q.id)!.paid_at).not.toBeNull();
    // Leer otra vez el mismo movimiento no hace nada.
    expect((await sincronizarQonto()).cobradas).toBe(0);
  });

  it('un ingreso que no se puede procesar deja la lectura sin dar por buena', async () => {
    const { inv } = await facturaPendiente('atasco@nuevo.test');
    movimientos = [];
    await sincronizarQonto();
    expect(transferenciasAlDia()).toBe(true);
    const buena = String(Date.now() - 2 * 86_400_000);
    setSetting('qontoUltimaLectura', buena);
    negocioRun("CREATE TRIGGER falla_ingreso BEFORE INSERT ON qonto_ingresos BEGIN SELECT RAISE(ABORT, 'prueba'); END");
    try {
      movimientos = [ingreso(inv.total_cents, inv.number!)];
      await sincronizarQonto();
      expect(getSetting('qontoUltimaLectura')).toBe(buena);
      expect(transferenciasAlDia()).toBe(false);
    } finally {
      negocioRun('DROP TRIGGER falla_ingreso');
    }
    await sincronizarQonto();
    expect(transferenciasAlDia()).toBe(true);
    expect(getInvoice(inv.id)!.status).toBe('paid');
  });

  it('una transferencia de un pedido ya cancelado no se pierde: avisa y no cobra nada', async () => {
    const q = await presupuestoAceptado('tarde@nuevo.test');
    negocioRun("UPDATE quotes SET status = 'cancelled' WHERE id = ?", q.id);
    movimientos = [ingreso(12345, `Pago ${q.number}`)];
    expect((await sincronizarQonto()).cobradas).toBe(0);
    expect(alertas('quote_paid_after_cancel').some((a) => a.title.includes(q.number))).toBe(true);
    expect(getQuote(q.id)!.paid_at).toBeNull();
  });

  it('otro ingreso para una factura ya cobrada por Qonto: aviso de posible duplicado', async () => {
    const { inv } = await facturaPendiente('doble@nuevo.test');
    movimientos = [ingreso(inv.total_cents, inv.number!)];
    await sincronizarQonto();
    movimientos = [ingreso(inv.total_cents, inv.number!)];
    await sincronizarQonto();
    expect(alertas('qonto_cobro_duplicado').some((a) => a.message.includes(inv.number!))).toBe(true);
  });

  it('una factura cobrada a mano por transferencia: el ingreso es el mismo pago, sin aviso', async () => {
    const { inv } = await facturaPendiente('mano@nuevo.test');
    markIssuedInvoicePaid(inv.id, 'bank_transfer');
    expect(getInvoice(inv.id)!.status).toBe('paid');
    const antes = alertas('qonto_cobro_duplicado').length;
    movimientos = [ingreso(inv.total_cents, inv.number!)];
    await sincronizarQonto();
    expect(alertas('qonto_cobro_duplicado')).toHaveLength(antes);
  });

  it('un importe distinto no marca nada y avisa', async () => {
    const { inv } = await facturaPendiente('menos@nuevo.test');
    movimientos = [ingreso(inv.total_cents - 100, inv.number!)];
    await sincronizarQonto();
    expect(getInvoice(inv.id)!.status).toBe('issued');
    expect(alertas('qonto_importe_distinto').some((a) => a.message.includes(inv.number!))).toBe(true);
  });

  it('dos facturas en una transferencia: se cobran las dos si suman lo recibido', async () => {
    const a = await facturaPendiente('dos@nuevo.test');
    const b = await facturaPendiente('dos@nuevo.test');
    movimientos = [ingreso(a.inv.total_cents + b.inv.total_cents, `${a.inv.number} y ${b.inv.number}`)];
    await sincronizarQonto();
    expect(getInvoice(a.inv.id)!.status).toBe('paid');
    expect(getInvoice(b.inv.id)!.status).toBe('paid');
  });

  it('el número del presupuesto con la factura aún en borrador: se registra el cobro del presupuesto', async () => {
    const q = await presupuestoAceptado('borrador@nuevo.test');
    expect(getInvoice(q.deposit_invoice_id!)!.status).toBe('draft');
    const importe = getInvoice(q.deposit_invoice_id!)!.total_cents;
    movimientos = [ingreso(importe, `Presupuesto ${q.number}`)];
    await sincronizarQonto();
    expect(getQuote(q.id)!.paid_at).toBe(Date.parse('2027-01-05T10:00:00.000Z'));
    // La factura en borrador no se emite sola: emitir es una decisión aparte.
    expect(getInvoice(q.deposit_invoice_id!)!.status).toBe('draft');
  });

  it('sin número en el concepto: no se marca nada; solo avisa si el importe coincide con una pendiente', async () => {
    const { inv } = await facturaPendiente('sinref@nuevo.test');
    movimientos = [ingreso(inv.total_cents, 'transferencia nubimio'), ingreso(123, 'STRIPE PAYOUT')];
    await sincronizarQonto();
    expect(getInvoice(inv.id)!.status).toBe('issued');
    const avisos = alertas('qonto_sin_referencia');
    expect(avisos.some((a) => a.message.includes(inv.number!))).toBe(true);
    expect(avisos.some((a) => a.message.includes('STRIPE'))).toBe(false);
  });

  it('un ingreso pendiente no cuenta hasta que Qonto lo completa', async () => {
    const { inv } = await facturaPendiente('pendiente@nuevo.test');
    const mov = ingreso(inv.total_cents, inv.number!, { status: 'pending' });
    movimientos = [mov];
    await sincronizarQonto();
    expect(getInvoice(inv.id)!.status).toBe('issued');
    movimientos = [{ ...mov, status: 'completed' }];
    await sincronizarQonto();
    expect(getInvoice(inv.id)!.status).toBe('paid');
  });

  it('si Qonto no responde, se guarda el error y se avisa una vez', async () => {
    qontoCaido = true;
    const r = await sincronizarQonto();
    expect(r.error).toContain('Qonto no acepta');
    expect(getSetting('qontoUltimoError')).toContain('Qonto no acepta');
    await sincronizarQonto();
    expect(alertas('qonto_lectura_fallida')).toHaveLength(1);
    qontoCaido = false;
    expect((await sincronizarQonto()).error).toBeNull();
    expect(getSetting('qontoUltimoError')).toBeNull();
  });

  it('desconectar borra las claves', async () => {
    const r = await app.inject({ method: 'DELETE', url: '/api/billing/qonto', headers: conSesion() });
    expect(r.statusCode, r.body).toBe(200);
    expect(getSetting('qontoSecretKey')).toBeNull();
    expect(getSetting('qontoWebhookSecret')).toBeNull();
    expect(r.json().conectado).toBe(false);
  });
});
