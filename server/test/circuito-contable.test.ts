/**
 * El dinero de un cliente, de principio a fin y con las rutas de verdad:
 * presupuesto → factura → PDF → cobro → abono → libro registro, CSV y resumen.
 * La misma cifra, al céntimo, en todos los sitios; y cada factura, en el año y
 * el trimestre que le tocan, también cuando cambia el año entre un paso y otro.
 *
 * Todos los datos son inventados. Solo se sustituye la firma del aviso de Stripe.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { renovacionDominioTick } from '../src/billingauto';
import { setBillingAutomation } from '../src/billingsettings';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createProduct, createSubscription, createUser, createWorkspaceRow, getInvoice, getWorkspace, initDb, insertApiToken, insertPortalKey, negocioAll, negocioRun, setSetting, updateProduct, updateWorkspace } from '../src/db';
import { inicioDiaMadrid } from '../src/fechamadrid';
import { generatePortalKey } from '../src/portalauth';
import { QuoteLineInput, createBalanceInvoice, createQuote, getQuote, quotePublicUrl, saveQuoteSettings, sendQuote } from '../src/quotes';
import type { InvoiceRow } from '../src/types';
import { hashPassword, hmacSha256, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';
import { textoPdf } from './textopdf';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const DIA = 86_400_000;
const WHSEC = 'whsec_prueba';
let app: FastifyInstance;
let admin: Record<string, string>;
let portal: Record<string, string>;
let n = 0;

/** Un instante en Madrid: día AAAA-MM-DD, hora y minuto. */
const madrid = (dia: string, h = 12, m = 0): number => {
  const [a, mes, d] = dia.split('-').map(Number);
  return inicioDiaMadrid(a, mes, d) + (h * 60 + m) * 60_000;
};
const es = (dia: string, h = 12, m = 0): void => void vi.setSystemTime(madrid(dia, h, m));

async function pedir(method: 'GET' | 'POST' | 'PATCH', url: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; json: Json; texto: string; bruto: Buffer }> {
  const r = await app.inject({ method, url, headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' }, payload: body === undefined ? undefined : JSON.stringify(body) });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin JSON */
  }
  return { status: r.statusCode, json, texto: r.body, bruto: r.rawPayload };
}
async function bien(method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown, headers = admin): Promise<Json> {
  const r = await pedir(method, url, headers, body);
  expect(r.status, `${method} ${url}: ${r.texto.slice(0, 400)}`).toBeLessThan(300);
  return r.json;
}

const linea = (label: string, unitCents: number, period: 'once' | 'monthly' | 'yearly' = 'once', extra: Partial<QuoteLineInput> = {}): QuoteLineInput => ({ label, qty: 1, unitCents, taxRate: 21, period, ...extra });

/** Presupuesto enviado y aceptado por el cliente con su enlace; `vista` es lo que leyó antes de aceptar. */
async function aceptar(lines: QuoteLineInput[], extra: Json = {}): Promise<{ quoteId: string; vista: Json; factura: InvoiceRow }> {
  const q = createQuote({ customerName: `Cliente ${++n} SL`, email: `cliente${n}@cliente.test`, title: 'Web', lines, ...extra }, 'admin@test.local');
  await sendQuote(q, { sendEmail: false }, 'admin@test.local');
  const token = quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1];
  const { quote: vista } = await bien('GET', `/api/portal/quotes/by-token/${token}`, undefined, portal);
  await bien('POST', `/api/portal/quotes/by-token/${token}/accept`, { version: vista.version, name: 'Ana Prueba', taxId: 'B12345674', address: 'Calle Falsa 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL }, portal);
  return { quoteId: q.id, vista, factura: getInvoice(getQuote(q.id)!.deposit_invoice_id!)! };
}

function cuenta(): string {
  const ws = createWorkspaceRow(`Cliente ${++n} SL`, { billing_day: 1 });
  updateWorkspace(ws.id, { billing_tax_id: 'A11111119', billing_address: 'Calle Falsa 2, 28001 Madrid', last_billed_period_end: Date.now() });
  return ws.id;
}
async function borrador(wsId: string, lines: Json[], extra: Json = {}): Promise<string> {
  return (await bien('POST', `/api/workspaces/${wsId}/invoices`, { lines, taxRate: 21, ...extra })).invoice.id;
}
const cambiar = (id: string, body: Json) => pedir('PATCH', `/api/invoices/${id}`, admin, body);
async function emitida(wsId: string, lines: Json[], extra: Json = {}): Promise<InvoiceRow> {
  const id = await borrador(wsId, lines, extra);
  expect((await cambiar(id, { status: 'issued' })).status).toBe(200);
  return getInvoice(id)!;
}
async function abono(originalId: string, body: Json = {}): Promise<InvoiceRow> {
  const { invoice } = await bien('POST', `/api/invoices/${originalId}/rectify`, { reason: 'Prueba de abono', ...body });
  const r = await cambiar(invoice.id, { status: 'issued' });
  expect(r.status, r.texto).toBe(200);
  return getInvoice(invoice.id)!;
}

/** El aviso firmado de Stripe de que se ha pagado una factura. */
async function avisoStripe(f: InvoiceRow, sesion: string, amount = f.total_cents): Promise<void> {
  const raw = JSON.stringify({ id: `evt_${sesion}`, type: 'checkout.session.completed', livemode: true, data: { object: { id: sesion, payment_status: 'paid', client_reference_id: f.id, metadata: { invoiceId: f.id }, amount_total: amount, currency: 'eur' } } });
  const t = Math.floor(Date.now() / 1000);
  const r = await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${hmacSha256(WHSEC, `${t}.${raw}`)}` }, payload: raw });
  expect(r.statusCode).toBe(200);
}

const libro = async (year: number, q: number): Promise<Json> => bien('GET', `/api/accounting/libros?year=${year}&q=${q}`);
const totales = async (year: number, q = 4) => (await libro(year, q)).emitidas.total;
const trimestres = async (year: number): Promise<number[]> => (await libro(year, 4)).emitidas.trimestres.map((t: Json) => t.baseCents);
const euros = (c: number) => (c / 100).toFixed(2);
/** Como se imprime en el PDF y en la web: «1.234,50». */
const impreso = (c: number) => new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: 'always' as never }).format(c / 100);

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: madrid('2027-01-04') });
  initDb();
  configurarLegal();
  const u = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const token = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: u.id, name: 'pruebas', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${token}` };
  const clave = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  portal = { authorization: `Bearer ${clave}` };
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Emisor de Prueba', taxId: '00000000T', address: 'Calle Falsa 1, 28001 Madrid', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', currency: 'EUR', vatRate: 21, paymentTermsDays: 7 });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  setSetting('stripeSecretKey', 'sk_live_x');
  setSetting('stripeWebhookSecret', WHSEC);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
  setBillingAutomation({ autoGenerate: true, autoIssue: true, emailOnIssue: false });
  app = buildApp();
  await app.ready();
});
beforeEach(() => {
  es('2027-01-04');
  saveQuoteSettings({ onAccept: 'issue' });
  negocioRun('DELETE FROM quotes');
  negocioRun('DELETE FROM workspace_invoices');
  negocioRun('DELETE FROM invoice_series');
});
afterAll(async () => {
  await app.close();
  closeDb();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('la misma cifra en presupuesto, factura, PDF, libro, CSV y resumen', () => {
  const web = linea('Web de una página', 20000);
  const dominioEs = linea('Dominio .es', 1200, 'yearly');
  const dominioCom = linea('Dominio .com', 2000, 'yearly');
  const casos: [string, QuoteLineInput[], Json, number, number][] = [
    ['web de una página', [web], {}, 20000, 24200],
    ['con dominio .es', [web, dominioEs], {}, 21200, 25652],
    ['con dominio .com', [web, dominioCom], {}, 22000, 26620],
    ['dos páginas', [web, linea('Página adicional', 4900)], {}, 24900, 30129],
    ['tres páginas', [web, linea('Página adicional', 4900, 'once', { qty: 2 })], {}, 29800, 36058],
    ['solo correo: alta y tres buzones', [linea('Alta del correo', 4900), linea('Buzón', 1500, 'yearly', { qty: 3 })], {}, 9400, 11374],
    ['céntimos que no dividen bien', [linea('Horas', 3333, 'once', { qty: 3 }), linea('Suplemento', 1)], {}, 10000, 12100],
    ['un céntimo', [linea('Ajuste', 1)], {}, 1, 1],
    ['importe muy grande', [linea('Proyecto', 987_654_321)], {}, 987_654_321, 1_195_061_728],
    ['con descuento del 7,5 %', [web, linea('Página adicional', 4900)], { discountPct: 7.5 }, 23032, 27869],
  ];
  it.each(casos)('%s', async (_nombre, lines, extra, base, total) => {
    const { vista, factura } = await aceptar(lines, extra);
    expect(vista.totals.dueOnAccept).toMatchObject({ baseCents: base, taxCents: total - base, totalCents: total });
    expect(factura).toMatchObject({ status: 'issued', subtotal_cents: base, tax_cents: total - base, total_cents: total });

    const pdf = textoPdf((await pedir('GET', `/api/invoices/${factura.id}/pdf`, admin)).bruto);
    for (const c of [base, total - base, total]) expect(pdf, impreso(c)).toContain(impreso(c));

    const l = await libro(2027, 1);
    expect(l.emitidas.total).toEqual({ baseCents: base, ivaCents: total - base, retencionCents: 0, totalCents: total });
    expect(l.comprobaciones.map((c: Json) => c.clave)).toEqual(['actividad']);
    const csv = (await pedir('GET', '/api/accounting/export.csv', admin)).texto.split('\n');
    expect(csv).toHaveLength(2);
    expect(csv[1]).toContain(`${euros(base)},${euros(total - base)},0.00,${euros(total)},EUR`);
    expect((await bien('GET', '/api/accounting/summary')).totals).toMatchObject({ invoiced: total, pending: total, paid: 0, count: 1 });
  });

  it('con anticipo, las dos facturas suman el presupuesto al céntimo', async () => {
    for (const [unitCents, depositPct] of [[45001, 50], [190_003, 33.33], [89_999, 50]]) {
      const { quoteId, vista, factura } = await aceptar([linea('Web a medida', unitCents)], { depositPct });
      const { invoice } = createBalanceInvoice(getQuote(quoteId)!, 'admin');
      expect(createBalanceInvoice(getQuote(quoteId)!, 'admin').created, 'pedirla dos veces no crea otra').toBe(false);
      expect(factura.subtotal_cents + invoice.subtotal_cents).toBe(unitCents);
      expect(Math.abs(factura.total_cents + invoice.total_cents - vista.totals.once.totalCents), `${unitCents} al ${depositPct} %`).toBeLessThanOrEqual(1);
    }
  });

  it('varios tipos de IVA, retención y una línea en negativo cuadran en el libro', async () => {
    const ws = cuenta();
    await emitida(ws, [{ label: 'A', unitCents: 33333 }, { label: 'B', unitCents: 10001, taxRate: 10 }, { label: 'Descuento', unitCents: -777 }, { label: 'C', unitCents: 505, taxRate: 0 }], { irpfRate: 15 });
    const f = negocioAll<InvoiceRow>('SELECT * FROM workspace_invoices')[0];
    const l = await libro(2027, 1);
    expect(l.emitidas.filas).toBe(3);
    expect(l.emitidas.total).toEqual({ baseCents: f.subtotal_cents, ivaCents: f.tax_cents, retencionCents: f.irpf_cents, totalCents: f.total_cents + f.irpf_cents });
    // El 0 % en una operación sujeta no lo admite la Agencia: avisa, y las sumas cuadran.
    expect(l.comprobaciones.map((c: Json) => c.clave)).toEqual(['actividad', 'tipo_iva']);
  });
});

describe('cobro', () => {
  it('el aviso repetido de Stripe no cobra dos veces ni mueve la fecha; otro importe no la da por cobrada', async () => {
    const { factura } = await aceptar([linea('Web de una página', 20000)]);
    await avisoStripe(factura, 'cs_corto', 24199);
    expect(getInvoice(factura.id)!.status).toBe('issued');
    es('2027-01-05');
    await avisoStripe(factura, 'cs_1');
    es('2027-01-09');
    await avisoStripe(factura, 'cs_1');
    expect(getInvoice(factura.id)).toMatchObject({ status: 'paid', paid_at: madrid('2027-01-05'), number: factura.number });
    expect((await bien('GET', '/api/accounting/summary')).totals).toMatchObject({ invoiced: 24200, paid: 24200, pending: 0, count: 1 });
    expect(await totales(2027)).toMatchObject({ baseCents: 20000, totalCents: 24200 });
  });

  it('si el cobro llega antes de emitir, la factura se numera y se cobra en el mismo paso, una sola vez', async () => {
    saveQuoteSettings({ onAccept: 'draft' });
    const { factura } = await aceptar([linea('Web de una página', 20000)]);
    expect(factura).toMatchObject({ status: 'draft', number: null });
    await avisoStripe(factura, 'cs_b');
    await avisoStripe(factura, 'cs_b');
    expect(getInvoice(factura.id)).toMatchObject({ status: 'paid', number: 'FRA-2027-0001' });
  });
});

describe('corte a mitad de la emisión', () => {
  it('si faltan datos fiscales no se emite ni se gasta un número', async () => {
    const ws = createWorkspaceRow(`Cliente ${++n} SL`).id;
    const id = await borrador(ws, [{ label: 'A', unitCents: 10000 }]);
    expect((await cambiar(id, { status: 'issued' })).status).toBe(409);
    expect(getInvoice(id)).toMatchObject({ status: 'draft', number: null, issued_at: null });
    updateWorkspace(ws, { billing_tax_id: 'A11111119', billing_address: 'Calle Falsa 2, 28001 Madrid' });
    expect((await cambiar(id, { status: 'issued' })).status).toBe(200);
    expect(getInvoice(id)!.number).toBe('FRA-2027-0001');
  });

  it('dos pulsaciones y el aviso de Stripe a la vez: un número y un cobro', async () => {
    const id = await borrador(cuenta(), [{ label: 'A', unitCents: 10000 }]);
    await Promise.all([cambiar(id, { status: 'issued' }), cambiar(id, { status: 'issued' }), avisoStripe(getInvoice(id)!, 'cs_z'), avisoStripe(getInvoice(id)!, 'cs_z')]);
    expect(getInvoice(id)).toMatchObject({ status: 'paid', number: 'FRA-2027-0001', payment_method: 'stripe' });
    const otra = await emitida(cuenta(), [{ label: 'B', unitCents: 10000 }]);
    expect(otra.number).toBe('FRA-2027-0002');
    expect((await libro(2027, 1)).comprobaciones.map((c: Json) => c.clave)).toEqual(['actividad']);
  });
});

describe('abono', () => {
  it('total: deja la operación a cero, hasta el último céntimo', async () => {
    const ws = cuenta();
    const f = await emitida(ws, [{ label: 'Horas', qty: 3, unitCents: 3333 }, { label: 'B', unitCents: 1005, taxRate: 10 }, { label: 'C', unitCents: 505 }], { irpfRate: 7 });
    const a = await abono(f.id);
    expect(a).toMatchObject({ number: 'REC-2027-0001', subtotal_cents: -f.subtotal_cents, tax_cents: -f.tax_cents, irpf_cents: -f.irpf_cents, total_cents: -f.total_cents });
    expect(await totales(2027)).toEqual({ baseCents: 0, ivaCents: 0, retencionCents: 0, totalCents: 0 });
    expect((await bien('GET', '/api/accounting/summary')).totals).toMatchObject({ pending: 0, refund: 0 });
  });

  it('parcial sobre una factura cobrada: queda lo correcto en el libro y la diferencia por devolver', async () => {
    const { factura } = await aceptar([linea('Web de una página', 20000)]);
    await avisoStripe(factura, 'cs_p');
    await abono(factura.id, { lines: [{ label: 'Web de una página, con descuento', unitCents: 18000 }] });
    expect(await totales(2027)).toMatchObject({ baseCents: 18000, ivaCents: 3780, totalCents: 21780 });
    expect((await bien('GET', '/api/accounting/summary')).totals).toMatchObject({ refund: 2420, pending: 0 });
  });
});

describe('una factura que se corrige más de una vez', () => {
  it('la segunda parte de lo que dejó la primera; al abonarla entera, todo queda a cero', async () => {
    const ws = cuenta();
    // 10,03 €: con dos correcciones, redondear cada cuota por su lado dejaría un céntimo.
    const f = await emitida(ws, [{ label: 'Trabajo', unitCents: 1003 }, { label: 'Libro', unitCents: 777, taxRate: 4 }], { irpfRate: 7 });
    const rutaAbono = `/api/invoices/${f.id}/rectify`;
    const uno = await bien('POST', rutaAbono, { reason: 'Descuento', lines: [{ label: 'Trabajo', unitCents: 502 }, { label: 'Libro', unitCents: 777, taxRate: 4 }] });
    // Sin emitir la primera no hay segunda: se abonaría dos veces lo mismo.
    expect((await pedir('POST', rutaAbono, admin, { reason: 'Devolución' })).status).toBe(409);
    expect((await cambiar(uno.invoice.id, { status: 'issued' })).status).toBe(200);
    expect(await totales(2027)).toMatchObject({ baseCents: 1279 });

    const dos = await abono(f.id);
    expect(dos).toMatchObject({ number: 'REC-2027-0002', subtotal_cents: -1279 });
    expect((JSON.parse(dos.lines) as Json[]).map((l) => [l.label, l.amountCents])).toEqual([['Anula: Trabajo', -502], ['Anula: Libro', -777]]);
    expect(await totales(2027)).toEqual({ baseCents: 0, ivaCents: 0, retencionCents: 0, totalCents: 0 });
    const r = await pedir('POST', rutaAbono, admin, { reason: 'Otra vez' });
    expect(r.status).toBe(409);
    expect(r.json.error).toContain('abonada por completo');
  });
});

describe('cambio de año', () => {
  it('la última factura del año y la primera del siguiente llevan su serie y su libro', async () => {
    const ws = cuenta();
    es('2027-12-31', 23, 30);
    const vieja = await emitida(ws, [{ label: 'A', unitCents: 10000 }]);
    es('2028-01-01', 0, 30);
    const nueva = await emitida(ws, [{ label: 'B', unitCents: 20000 }]);
    expect([vieja.number, nueva.number]).toEqual(['FRA-2027-0001', 'FRA-2028-0001']);
    expect(await trimestres(2027)).toEqual([0, 0, 0, 10000]);
    expect(await trimestres(2028)).toEqual([20000, 0, 0, 0]);
    // El papel dice el mismo día que el número y el libro.
    const fechas = async (f: InvoiceRow) => /Fecha de expedici.{1,4}n: (\d\d\/\d\d\/\d{4})/.exec(textoPdf((await pedir('GET', `/api/invoices/${f.id}/pdf`, admin)).bruto))?.[1];
    expect([await fechas(vieja), await fechas(nueva)]).toEqual(['31/12/2027', '01/01/2028']);
    expect((await bien('GET', '/api/accounting/summary')).totals.monthInvoiced).toBe(24200);
  });

  it('una factura de un trimestre terminado no se anula: se rectifica, y su libro no cambia', async () => {
    es('2027-12-15');
    const f = await emitida(cuenta(), [{ label: 'A', unitCents: 10000 }]);
    es('2027-12-31', 23, 30);
    const mismoTrimestre = await emitida(cuenta(), [{ label: 'B', unitCents: 5000 }]);
    expect((await cambiar(mismoTrimestre.id, { status: 'void' })).status).toBe(200);
    es('2028-01-01', 0, 30);
    const r = await cambiar(f.id, { status: 'void' });
    expect([r.status, r.json.code]).toEqual([409, 'closed_quarter']);
    expect(getInvoice(f.id)!.status).toBe('issued');
    const a = await abono(f.id);
    es('2028-04-02');
    expect((await cambiar(a.id, { status: 'void' })).status).toBe(409);
    expect(await trimestres(2027)).toEqual([0, 0, 0, 10000]);
    expect(await trimestres(2028)).toEqual([-10000, 0, 0, 0]);
  });

  it('un abono de enero va a enero: el año anterior no cambia', async () => {
    es('2027-12-15');
    // Con y sin fecha de operación guardada: las del presupuesto la han llevado siempre.
    const { factura } = await aceptar([linea('Web de una página', 20000)]);
    const suelta = await emitida(cuenta(), [{ label: 'A', unitCents: 10000 }], { operationDate: madrid('2027-12-10') });
    const antes = await libro(2027, 4);
    es('2028-01-20');
    await abono(factura.id);
    await abono(suelta.id);
    expect(await libro(2027, 4)).toEqual(antes);
    expect(await trimestres(2028)).toEqual([-30000, 0, 0, 0]);
  });

  it('un pedido de diciembre que se factura al cobrar, en enero, es de enero', async () => {
    saveQuoteSettings({ onAccept: 'draft' });
    es('2027-12-30');
    const { factura } = await aceptar([linea('Web de una página', 20000)]);
    es('2028-01-03');
    await avisoStripe(factura, 'cs_e');
    expect(getInvoice(factura.id)).toMatchObject({ status: 'paid', number: 'FRA-2028-0001' });
    expect(await trimestres(2027)).toEqual([0, 0, 0, 0]);
    expect(await trimestres(2028)).toEqual([20000, 0, 0, 0]);
  });

  // El cliente paga con el número del presupuesto y su factura sigue en borrador.
  it('un pedido cobrado en diciembre es de diciembre aunque su factura se emita en enero', async () => {
    saveQuoteSettings({ onAccept: 'draft' });
    es('2027-12-30');
    const { quoteId, factura } = await aceptar([linea('Web de una página', 20000)]);
    es('2027-12-31', 23, 30);
    await bien('POST', `/api/quotes/${quoteId}/paid`, {});
    es('2028-01-03');
    expect((await cambiar(factura.id, { status: 'issued' })).status).toBe(200);

    const f = getInvoice(factura.id)!;
    expect(f).toMatchObject({ number: 'FRA-2028-0001', issued_at: madrid('2028-01-03'), operation_date: madrid('2027-12-31', 23, 30) });
    expect(await trimestres(2027)).toEqual([0, 0, 0, 20000]);
    expect(await trimestres(2028)).toEqual([0, 0, 0, 0]);
    const pdf = textoPdf((await pedir('GET', `/api/invoices/${f.id}/pdf`, admin)).bruto);
    expect(pdf).toMatch(/Fecha de expedici.{1,4}n: 03\/01\/2028/);
    expect(pdf).toMatch(/Fecha de operaci.{1,4}n: 31\/12\/2027/);
  });

  it('la fecha de operación es la del cobro solo si es anterior a la factura y no hay otra previa', async () => {
    saveQuoteSettings({ onAccept: 'draft' });
    es('2027-12-30', 9);
    const a = await aceptar([linea('Web de una página', 20000)]);
    const b = await aceptar([linea('Web de una página', 20000)]);
    for (const x of [a, b]) await bien('POST', `/api/quotes/${x.quoteId}/paid`, {});
    es('2027-12-30', 18);
    expect((await cambiar(a.factura.id, { status: 'issued' })).status).toBe(200);
    expect(getInvoice(a.factura.id)!.operation_date).toBeNull();
    es('2028-01-03');
    expect((await cambiar(b.factura.id, { operationDate: madrid('2027-12-15'), status: 'issued' })).status).toBe(200);
    expect(getInvoice(b.factura.id)!.operation_date).toBe(madrid('2027-12-15'));
    // Un borrador que se registra como cobrado, con la fecha de un cobro anterior.
    const c = await borrador(cuenta(), [{ label: 'Web', kind: 'custom', qty: 1, unitCents: 10000, taxRate: 21 }]);
    expect((await cambiar(c, { status: 'paid', paidAt: madrid('2027-12-31') })).status).toBe(200);
    expect(getInvoice(c)).toMatchObject({ number: 'FRA-2028-0002', operation_date: madrid('2027-12-31'), paid_at: madrid('2027-12-31') });
  });
});

describe('cuota anual por adelantado', () => {
  it('la del dominio que se cobra en diciembre va entera a diciembre, y en enero no se repite', async () => {
    es('2027-12-20');
    const ws = cuenta();
    const p = createProduct({ name: 'Dominio .es', billing_model: 'subscription', interval: 'yearly', price_cents: 1200, tax_rate: 21, currency: 'EUR' });
    updateProduct(p.id, { provision: JSON.stringify({ kind: 'domain', extension: 'es' }) });
    const s = createSubscription({ workspace_id: ws, product_id: p.id, service_id: null, qty: 1, unit_cents: 1200, currency: 'EUR', interval: 'yearly', status: 'active', anchor_day: 1, started_at: madrid('2028-01-14', 10, 30), cancelled_at: null });
    negocioRun('UPDATE workspace_subscriptions SET created_at = ? WHERE id = ?', madrid('2027-01-14'), s.id);
    const suyas = () => negocioAll<InvoiceRow>('SELECT * FROM workspace_invoices WHERE workspace_id = ? ORDER BY created_at', ws);

    renovacionDominioTick(Date.now());
    const [f] = suyas();
    expect(f).toMatchObject({ status: 'issued', number: 'FRA-2027-0001', total_cents: 1452 });
    await avisoStripe(f, 'cs_d');
    for (let d = 1; d <= 60; d++) {
      vi.setSystemTime(madrid('2027-12-20') + d * DIA);
      renovacionDominioTick(Date.now());
      const g = await pedir('POST', `/api/workspaces/${ws}/invoices/generate`, admin, {});
      expect(g.status, g.texto).toBeLessThan(500);
    }
    expect(suyas().filter((x) => x.total_cents > 0)).toHaveLength(1);
    expect(await trimestres(2027)).toEqual([0, 0, 0, 1200]);
    expect(await trimestres(2028)).toEqual([0, 0, 0, 0]);
    expect(getWorkspace(ws)!.status).toBe('active');
  });
});
