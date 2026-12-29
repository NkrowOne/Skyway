/**
 * Cuota con la primera aplazada: una renovación anual que se vende con el
 * primer año incluido en el alta no se factura hasta que pasa ese año.
 *
 * Sin el aplazamiento, un presupuesto cobra la primera anualidad al aceptar, con
 * el pago único. Una suscripción dada de alta a mano la cobra en el ciclo en que se
 * contrata (`annualDueInCycle`): el cliente pagaría el alta y, a las pocas
 * semanas, la renovación. Aquí se comprueba el camino completo: el catálogo, la
 * línea del presupuesto (y lo que lee el cliente), la suscripción y el ciclo.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createUser, getInvoice, getWorkspace, initDb, insertApiToken, listAudit, listSubscriptions, negocioGet, negocioRun } from '../src/db';
import { QuoteActor, QuoteLine, acceptQuote, computeQuoteTotals, condicionPrimeraCuota, getQuote, portalQuoteSummaries, portalQuoteView, quoteSummary, totalsDetails } from '../src/quotes';
import { generateCycleDraft } from '../src/routes/billing';
import { hashPassword, randomToken, sumarMeses } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

let app: FastifyInstance;
let headers: Record<string, string>;

async function call(method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown): Promise<{ status: number; json: Json }> {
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
    /* sin JSON */
  }
  return { status: r.statusCode, json };
}

const cliente: QuoteActor = { via: 'client_link', ip: '203.0.113.5', ua: 'pruebas' };
const datosAceptacion = (version: number) => ({
  version,
  name: 'Ana García',
  taxId: 'B12345674',
  companyName: 'Cliente SL',
  address: 'Calle Mayor 1, 28001 Madrid',
  country: 'ES',
  acceptTerms: true as const, ...ACEPTA_LEGAL,
});

let emailN = 0;
const nuevoEmail = () => `cliente${++emailN}@cliente.test`;

async function crearProducto(body: Record<string, unknown>): Promise<Json> {
  const r = await call('POST', '/api/products', body);
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.product;
}

/** Ciclo mensual de la cuenta que contiene `ms`, anclado a su día de facturación. */
function cicloDe(ms: number, billingDay: number): { start: number; end: number } {
  const d = new Date(ms);
  let inicio = new Date(d.getFullYear(), d.getMonth(), billingDay).getTime();
  if (inicio > ms) inicio = new Date(d.getFullYear(), d.getMonth() - 1, billingDay).getTime();
  const i = new Date(inicio);
  return { start: inicio, end: new Date(i.getFullYear(), i.getMonth() + 1, billingDay).getTime() };
}

const etiquetas = (draft: { lines: string } | null): string[] => (draft ? (JSON.parse(draft.lines) as { label: string }[]).map((l) => l.label) : []);

beforeAll(async () => {
  initDb();
  configurarLegal();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${secret}` };
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', currency: 'EUR', vatRate: 21 });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('una cuota que empieza el segundo año lo dice', () => {
  const linea = (label: string, unitCents: number, period: 'once' | 'monthly' | 'yearly', mas: Partial<QuoteLine> = {}): QuoteLine => ({ id: label, label, qty: 1, unitCents, taxRate: 21, period, productId: null, irpfRate: 0, ...mas });
  const detalles = (lines: QuoteLine[]) => totalsDetails(computeQuoteTotals(lines, 0, 100), 'EUR', 100).map((d) => `${d.label}: ${d.value}`);

  it('la tienda, con el primer año incluido: la cuota mensual, desde el segundo', () => {
    const lines = [linea('Tienda en línea', 49900, 'once'), linea('Cuota de la tienda', 1990, 'monthly', { firstChargeMonths: 12 })];
    expect(computeQuoteTotals(lines, 0, 100).monthlyFirstYear?.totalCents).toBe(0);
    expect(detalles(lines)).toEqual(['Pago único: 603,79 € (impuestos incluidos)', 'Cuota mensual: 24,08 € al mes, desde el segundo año (impuestos incluidos)']);
  });

  it('con otra cuota que empieza ya, lo que se paga el primer año y lo que se paga después', () => {
    const lines = [linea('Cuota de la tienda', 1990, 'monthly', { firstChargeMonths: 12 }), linea('Soporte prioritario', 900, 'monthly')];
    expect(detalles(lines)).toEqual(['Cuota mensual, primer año: 10,89 € al mes (impuestos incluidos)', 'Cuota mensual: 34,97 € al mes, desde el segundo año (impuestos incluidos)']);
  });

  it('la web de una página con su dominio: la cuota anual, desde el segundo', () => {
    const lines = [linea('Web', 19900, 'once'), linea('Dominio .es', 1200, 'yearly', { firstYearOnAccept: true }), linea('Renovación', 9480, 'yearly', { firstChargeMonths: 12 })];
    expect(detalles(lines)[1]).toBe('Cuota anual: 129,23 € al año, desde el segundo (impuestos incluidos)');
  });

  it('una cuota que se paga desde el principio no cambia', () => {
    const t = computeQuoteTotals([linea('Esencial', 1990, 'monthly'), linea('Correo', 1500, 'yearly', { firstYearOnAccept: true })], 0, 100);
    expect(Object.keys(t)).toEqual(['once', 'monthly', 'yearly', 'dueOnAccept']);
    expect(totalsDetails(t, 'EUR', 100).slice(0, 2).map((d) => d.value)).toEqual(['24,08 € al mes (impuestos incluidos)', '18,15 € al año (impuestos incluidos)']);
  });
});

describe('sumarMeses', () => {
  it('conserva el día y recorta al último del mes cuando no existe', () => {
    const f = (a: number, m: number, d: number) => new Date(a, m, d, 10, 30).getTime();
    expect(sumarMeses(f(2026, 11, 21), 12)).toBe(f(2027, 11, 21));
    expect(sumarMeses(f(2027, 0, 31), 1)).toBe(f(2027, 1, 28));
    expect(sumarMeses(f(2028, 1, 29), 12)).toBe(f(2029, 1, 28));
    expect(sumarMeses(f(2026, 9, 31), 4)).toBe(f(2027, 1, 28));
    expect(sumarMeses(f(2026, 5, 15), 0)).toBe(f(2026, 5, 15));
  });
});

describe('catálogo', () => {
  it('guarda y devuelve los meses de la primera cuota de un producto de cuota', async () => {
    const p = await crearProducto({ name: 'Renovación anual', billingModel: 'subscription', interval: 'yearly', priceCents: 3000, firstChargeMonths: 12 });
    expect(p.first_charge_months).toBe(12);
    const lista = await call('GET', '/api/products');
    expect(lista.json.products.find((x: Json) => x.id === p.id).first_charge_months).toBe(12);
    const r = await call('PATCH', `/api/products/${p.id}`, { firstChargeMonths: 0 });
    expect(r.status).toBe(200);
    expect(r.json.product.first_charge_months).toBe(0);
  });

  it('un producto sin el dato nace sin aplazamiento', async () => {
    const p = await crearProducto({ name: 'Mantenimiento', billingModel: 'subscription', interval: 'monthly', priceCents: 1500 });
    expect(p.first_charge_months).toBe(0);
  });

  it('rechaza aplazar lo que no es una cuota, y más de cinco años', async () => {
    let r = await call('POST', '/api/products', { name: 'Alta', billingModel: 'flat_one_off', interval: 'one_off', priceCents: 12000, firstChargeMonths: 12 });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('validation');
    r = await call('POST', '/api/products', { name: 'Cuota', billingModel: 'subscription', interval: 'yearly', priceCents: 3000, firstChargeMonths: 61 });
    expect(r.status).toBe(400);
    r = await call('POST', '/api/products', { name: 'Cuota', billingModel: 'subscription', interval: 'yearly', priceCents: 3000, firstChargeMonths: 1.5 });
    expect(r.status).toBe(400);
  });

  it('un producto que deja de ser de cuota pierde el aplazamiento', async () => {
    const p = await crearProducto({ name: 'Cuota que cambia', billingModel: 'subscription', interval: 'yearly', priceCents: 3000, firstChargeMonths: 6 });
    const r = await call('PATCH', `/api/products/${p.id}`, { billingModel: 'flat_one_off', interval: 'one_off' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.product.first_charge_months).toBe(0);
  });
});

describe('presupuesto con el primer año incluido', () => {
  it('web, renovación y dominio anual: el dominio se paga al aceptar y, a los 12 meses, todo va en la misma factura', async () => {
    const web = await crearProducto({ name: 'Web', billingModel: 'flat_one_off', interval: 'one_off', priceCents: 12000 });
    const renovacion = await crearProducto({ name: 'Renovación de la web', billingModel: 'subscription', interval: 'yearly', priceCents: 3900, firstChargeMonths: 12 });
    const dominio = await crearProducto({ name: 'Dominio nuevo .es', billingModel: 'subscription', interval: 'yearly', priceCents: 1200, provision: { kind: 'domain', extension: 'es' } });
    // Incluido en un plan: la misma línea a 0 € lo registra y no se cobra nunca.
    const crear = (unitCents: number) =>
      call('POST', '/api/quotes', {
        customerName: 'Cliente SL',
        title: 'Web',
        email: nuevoEmail(),
        recurringStart: 'on_accept',
        lines: [
          { label: 'Web', qty: 1, unitCents: 12000, taxRate: 21, productId: web.id },
          { label: 'Dominio nuevo .es', qty: 1, unitCents, taxRate: 21, period: 'yearly', productId: dominio.id },
          { label: 'Renovación de la web', qty: 1, unitCents: 3900, taxRate: 21, period: 'yearly', productId: renovacion.id },
        ],
      });
    for (const [precio, alAceptar, alAno] of [[1200, 13200, 5100], [0, 12000, 3900]]) {
      const r = await crear(precio);
      expect(r.status, JSON.stringify(r.json)).toBe(201);
      expect(r.json.quote.totals.dueOnAccept.totalCents).toBe(Math.round(alAceptar * 1.21));
      expect(r.json.quote.lines[1].provision).toEqual({ kind: 'domain', extension: 'es' });
      await call('POST', `/api/quotes/${r.json.quote.id}/send`, { sendEmail: false });
      const ws = getWorkspace(acceptQuote(getQuote(r.json.quote.id)!, datosAceptacion(1), cliente).quote.workspace_id!)!;
      const subs = listSubscriptions(ws.id);
      expect(new Set(subs.map((s) => s.started_at)).size).toBe(1);
      const factura = generateCycleDraft(ws, cicloDe(subs[0].started_at, ws.billing_day))!;
      const lineas = JSON.parse(factura.lines) as { label: string; qty: number; unitCents: number }[];
      expect(lineas.filter((l) => l.unitCents > 0).reduce((t, l) => t + l.qty * l.unitCents, 0)).toBe(alAno);
      expect(etiquetas(generateCycleDraft(ws, cicloDe(sumarMeses(Date.now(), 1), ws.billing_day))).some((l) => l.includes('Dominio'))).toBe(false);
    }
  });

  it('la línea lo lleva del catálogo, el cliente lo lee y la renovación no se factura hasta el segundo año', async () => {
    const alta = await crearProducto({ name: 'Pack de alta', billingModel: 'flat_one_off', interval: 'one_off', priceCents: 12000 });
    const renovacion = await crearProducto({ name: 'Renovación del pack', billingModel: 'subscription', interval: 'yearly', priceCents: 3000, firstChargeMonths: 12 });

    let r = await call('POST', '/api/quotes', {
      customerName: 'Cliente SL',
      title: 'Web y correo profesional',
      email: nuevoEmail(),
      recurringStart: 'on_accept',
      lines: [
        { label: 'Pack de alta', qty: 1, unitCents: 12000, taxRate: 21, productId: alta.id },
        // Lo que diga la petición se ignora: el aplazamiento sale del catálogo.
        { label: 'Renovación del pack', qty: 1, unitCents: 3000, taxRate: 21, period: 'yearly', productId: renovacion.id, firstChargeMonths: 0 },
        { label: 'Cuota a medida', qty: 1, unitCents: 500, taxRate: 21, period: 'monthly', firstChargeMonths: 12 },
      ],
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const id = r.json.quote.id;
    const lineas = r.json.quote.lines as Json[];
    expect(lineas[0].firstChargeMonths).toBeUndefined();
    expect(lineas[1].firstChargeMonths).toBe(12);
    expect(lineas[1].condition).toBe(condicionPrimeraCuota(12));
    expect(lineas[2].firstChargeMonths).toBeUndefined();
    // El pago al aceptar no cambia: solo el alta.
    expect(r.json.quote.totals.dueOnAccept.totalCents).toBe(14520);

    r = await call('POST', `/api/quotes/${id}/send`, { sendEmail: false });
    expect(r.status, JSON.stringify(r.json)).toBe(200);

    // El cliente lo lee junto a la línea, sin conocer el campo.
    const vista = portalQuoteView(getQuote(id)!);
    expect(vista.lines[1].description).toContain('La primera cuota se factura a los 12 meses del inicio del servicio.');
    expect(vista.lines[0].description ?? '').not.toContain('primera cuota');

    const antes = Date.now();
    const aceptado = acceptQuote(getQuote(id)!, datosAceptacion(1), cliente);
    const despues = Date.now();
    const wsId = aceptado.quote.workspace_id!;
    const subs = listSubscriptions(wsId);
    expect(subs).toHaveLength(2);
    const anual = subs.find((s) => s.interval === 'yearly')!;
    const mensual = subs.find((s) => s.interval === 'monthly')!;
    expect(anual.status).toBe('active');
    expect(anual.started_at).toBeGreaterThanOrEqual(sumarMeses(antes, 12));
    expect(anual.started_at).toBeLessThanOrEqual(sumarMeses(despues, 12));
    // La cuota a medida, sin producto, empieza ya.
    expect(mensual.started_at).toBeLessThanOrEqual(despues);

    const ws = getWorkspace(wsId)!;
    // Primer ciclo: la renovación no aparece (la mensual sí).
    const primero = etiquetas(generateCycleDraft(ws, cicloDe(Date.now(), ws.billing_day)));
    expect(primero.some((l) => l.includes('Renovación del pack'))).toBe(false);
    expect(primero.some((l) => l.includes('Cuota a medida'))).toBe(true);
    // A mitad del primer año tampoco.
    const medio = etiquetas(generateCycleDraft(ws, cicloDe(sumarMeses(Date.now(), 6), ws.billing_day)));
    expect(medio.some((l) => l.includes('Renovación del pack'))).toBe(false);
    // En el ciclo del primer aniversario se factura entera, una vez.
    const aniversario = generateCycleDraft(ws, cicloDe(anual.started_at, ws.billing_day));
    const lineasAniversario = (JSON.parse(aniversario!.lines) as { label: string; unitCents?: number; unit_cents?: number; qty: number }[]).filter((l) => l.label.includes('Renovación del pack'));
    expect(lineasAniversario).toHaveLength(1);
    expect(lineasAniversario[0].label).toContain('(anual)');
    // El mes siguiente no se repite, y al año siguiente vuelve a tocar.
    const siguiente = etiquetas(generateCycleDraft(ws, cicloDe(sumarMeses(anual.started_at, 1), ws.billing_day)));
    expect(siguiente.some((l) => l.includes('Renovación del pack'))).toBe(false);
    const segundo = etiquetas(generateCycleDraft(ws, cicloDe(sumarMeses(anual.started_at, 12), ws.billing_day)));
    expect(segundo.filter((l) => l.includes('Renovación del pack'))).toHaveLength(1);
  });

  /** Alta de 49 € y dos buzones de 15 € al año, sin aplazar («Solo correo»). */
  async function altaConAnualidad(extra: Record<string, unknown> = {}, lineas?: Json[]) {
    const cuota = await crearProducto({ name: 'Buzón al año', billingModel: 'subscription', interval: 'yearly', priceCents: 1500 });
    let r = await call('POST', '/api/quotes', {
      customerName: 'Cliente SL',
      title: 'Correo profesional',
      email: nuevoEmail(),
      recurringStart: 'on_payment',
      lines: lineas ?? [
        { label: 'Alta', qty: 1, unitCents: 4900, taxRate: 21, period: 'once' },
        { label: 'Buzón al año', qty: 2, unitCents: 1500, taxRate: 21, period: 'yearly', productId: cuota.id },
      ],
      ...extra,
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const id = r.json.quote.id as string;
    r = await call('POST', `/api/quotes/${id}/send`, { sendEmail: false });
    expect(r.status).toBe(200);
    return { id, quote: r.json.quote };
  }
  const facturaDe = (invoiceId: string | null) => {
    const f = getInvoice(invoiceId!)!;
    return { total: f.total_cents, lineas: (JSON.parse(f.lines) as Json[]).map((l) => [l.label, l.qty, l.unitCents]) };
  };

  it('sin aplazamiento, la primera anualidad se paga al aceptar, en la misma factura que el alta', async () => {
    const { id, quote } = await altaConAnualidad();
    // (49 + 2 × 15) + 21 % = 95,59 €.
    expect(quote.totals.dueOnAccept).toMatchObject({ totalCents: 9559, firstYearCents: 3630 });
    const vista = portalQuoteView(getQuote(id)!);
    expect(vista.lines[1].description).toContain('La primera anualidad se paga al aceptar');
    const { quote: q } = acceptQuote(getQuote(id)!, datosAceptacion(1), cliente);
    expect(facturaDe(q.deposit_invoice_id)).toEqual({ total: 9559, lineas: [['Alta', 1, 4900], ['Buzón al año (primer año)', 2, 1500]] });
    // Nada empieza hasta el cobro; con él, la cuota siguiente queda a 12 meses.
    expect(listSubscriptions(q.workspace_id!)).toHaveLength(0);
    const antes = Date.now();
    const r = await call('POST', `/api/quotes/${id}/paid`, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const [sub] = listSubscriptions(q.workspace_id!);
    expect(sub.started_at).toBeGreaterThanOrEqual(sumarMeses(antes, 12));
    const ws = getWorkspace(q.workspace_id!)!;
    expect(etiquetas(generateCycleDraft(ws, cicloDe(Date.now(), ws.billing_day))).some((l) => l.includes('Buzón al año'))).toBe(false);
    expect(etiquetas(generateCycleDraft(ws, cicloDe(sub.started_at, ws.billing_day))).filter((l) => l.includes('Buzón al año'))).toHaveLength(1);
  });

  it('solo con una cuota anual, también se cobra al aceptar', async () => {
    const { id } = await altaConAnualidad({}, [{ label: 'Dominio', qty: 1, unitCents: 1500, taxRate: 21, period: 'yearly' }]);
    const { quote: q } = acceptQuote(getQuote(id)!, datosAceptacion(1), cliente);
    expect(facturaDe(q.deposit_invoice_id).total).toBe(1815);
    expect(q.recurring_activated_at).toBeNull();
  });

  it('con anticipo y descuento: la anualidad va entera al aceptar y la factura del resto no la repite', async () => {
    const { id, quote } = await altaConAnualidad({ depositPct: 50, discountPct: 10 });
    // Alta con descuento 44,10 €, la mitad 22,05 €; buzones 2 × 13,50 €.
    const { quote: q } = acceptQuote(getQuote(id)!, datosAceptacion(1), cliente);
    const anticipo = facturaDe(q.deposit_invoice_id);
    expect(anticipo.total).toBe(Math.round((2205 + 2700) * 1.21));
    expect(anticipo.total).toBe(quote.totals.dueOnAccept.totalCents);
    const r = await call('POST', `/api/quotes/${id}/balance-invoice`, {});
    expect(r.status, JSON.stringify(r.json)).toBeLessThan(300);
    expect(getInvoice(getQuote(id)!.balance_invoice_id!)!.subtotal_cents).toBe(2205);
  });

  it('un presupuesto guardado antes conserva lo aceptado: la anualidad vence en el ciclo', async () => {
    const { id } = await altaConAnualidad({ recurringStart: 'on_accept' });
    const sinMarca = (json: string) => json.replace(/,"firstYearOnAccept":true/g, '');
    const v = negocioGet<{ content: string }>('SELECT content FROM quote_versions WHERE quote_id = ?', id)!;
    negocioRun('UPDATE quote_versions SET content = ? WHERE quote_id = ?', sinMarca(v.content), id);
    negocioRun('UPDATE quotes SET lines = ? WHERE id = ?', sinMarca(getQuote(id)!.lines), id);
    const { quote: q } = acceptQuote(getQuote(id)!, datosAceptacion(1), cliente);
    expect(facturaDe(q.deposit_invoice_id).total).toBe(5929);
    const ws = getWorkspace(q.workspace_id!)!;
    expect(etiquetas(generateCycleDraft(ws, cicloDe(Date.now(), ws.billing_day))).filter((l) => l.includes('Buzón al año'))).toHaveLength(1);
  });

  it('una línea de pago único de un producto de cuota aplazada no arrastra el aplazamiento', async () => {
    const cuota = await crearProducto({ name: 'Soporte anual', billingModel: 'subscription', interval: 'yearly', priceCents: 9000, firstChargeMonths: 12 });
    const r = await call('POST', '/api/quotes/preview', { lines: [{ label: 'Soporte, primer año', qty: 1, unitCents: 9000, taxRate: 21, period: 'once', productId: cuota.id }] });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.lines[0].firstChargeMonths).toBeUndefined();
  });

  it.each([
    { extra: 0, primerAno: 0, renovacion: 2408 },
    { extra: 900, primerAno: 1089, renovacion: 3497 },
  ])('panel y portal distinguen el primer año de la renovación con $extra céntimos de cuota inmediata', async ({ extra, primerAno, renovacion }) => {
    const web = await crearProducto({ name: 'Alta web', billingModel: 'flat_one_off', interval: 'one_off', priceCents: 19900 });
    const cuota = await crearProducto({ name: 'Mantenimiento', billingModel: 'subscription', interval: 'monthly', priceCents: 1990, firstChargeMonths: 12 });
    const lines = [
      { label: 'Alta', qty: 1, unitCents: 19900, taxRate: 21, period: 'once', productId: web.id },
      { label: 'Mantenimiento', qty: 1, unitCents: 1990, taxRate: 21, period: 'monthly', productId: cuota.id },
    ];
    if (extra) {
      const soporte = await crearProducto({ name: 'Soporte', billingModel: 'subscription', interval: 'monthly', priceCents: extra });
      lines.push({ label: 'Soporte', qty: 1, unitCents: extra, taxRate: 21, period: 'monthly', productId: soporte.id });
    }
    const r = await call('POST', '/api/quotes', { customerName: 'Cliente SL', title: 'Web con renovación', email: nuevoEmail(), recurringStart: 'on_accept', lines });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const id = r.json.quote.id;
    await call('POST', `/api/quotes/${id}/send`, { sendEmail: false });
    const { quote } = acceptQuote(getQuote(id)!, datosAceptacion(1), cliente);
    const esperado = { currency: 'EUR', monthlyFirstYearCents: primerAno, monthlyTotalCents: renovacion, monthlyFromSecondYear: true };
    expect(quoteSummary(quote)).toMatchObject(esperado);
    expect(portalQuoteSummaries(quote.workspace_id!).find((q) => q.id === id)).toMatchObject(esperado);
    expect(portalQuoteSummaries('otra-cuenta')).toHaveLength(0);
  });
});

describe('pausa, baja y días que no existen dentro del plazo', () => {
  /** Cuenta con una renovación anual aplazada 12 meses, contratada por la vía directa. */
  async function cuentaConRenovacion(nombre: string): Promise<{ wsId: string; subId: string; primera: number }> {
    const cuota = await crearProducto({ name: `Renovación ${nombre}`, billingModel: 'subscription', interval: 'yearly', priceCents: 3000, firstChargeMonths: 12 });
    const ws = await call('POST', '/api/workspaces', { name: `Cuenta ${nombre}` });
    const wsId = ws.json.workspace?.id ?? ws.json.id;
    const r = await call('POST', `/api/workspaces/${wsId}/subscriptions`, { productId: cuota.id });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return { wsId, subId: r.json.subscription.id, primera: r.json.subscription.started_at };
  }
  const lineasDe = (wsId: string, ms: number, texto: string): string[] => {
    const ws = getWorkspace(wsId)!;
    return etiquetas(generateCycleDraft(ws, cicloDe(ms, ws.billing_day))).filter((l) => l.includes(texto));
  };

  it('pausada y reanudada antes de la primera cuota: se factura en su fecha, una vez', async () => {
    const { wsId, subId, primera } = await cuentaConRenovacion('pausa');
    let r = await call('PATCH', `/api/subscriptions/${subId}`, { status: 'paused' });
    expect(r.status).toBe(200);
    expect(lineasDe(wsId, Date.now(), 'Renovación pausa')).toHaveLength(0);
    r = await call('PATCH', `/api/subscriptions/${subId}`, { status: 'active' });
    expect(r.status).toBe(200);
    // Reanudar no mueve la fecha de la primera cuota.
    expect(listSubscriptions(wsId)[0].started_at).toBe(primera);
    expect(lineasDe(wsId, Date.now(), 'Renovación pausa')).toHaveLength(0);
    expect(lineasDe(wsId, primera, 'Renovación pausa')).toHaveLength(1);
    expect(lineasDe(wsId, sumarMeses(primera, 1), 'Renovación pausa')).toHaveLength(0);
  });

  it('cancelada antes de la primera cuota: no se factura ni ahora ni en su fecha', async () => {
    const { wsId, subId, primera } = await cuentaConRenovacion('baja');
    const r = await call('PATCH', `/api/subscriptions/${subId}`, { status: 'cancelled' });
    expect(r.status).toBe(200);
    expect(lineasDe(wsId, Date.now(), 'Renovación baja')).toHaveLength(0);
    expect(lineasDe(wsId, primera, 'Renovación baja')).toHaveLength(0);
    expect(lineasDe(wsId, sumarMeses(primera, 12), 'Renovación baja')).toHaveLength(0);
  });

  it('una primera cuota a fin de febrero vence una vez cada año, también en bisiesto', async () => {
    const { wsId } = await cuentaConRenovacion('febrero');
    // Contratada un 31 de enero con un mes de plazo: la primera cuota es el 28 de febrero.
    const primera = sumarMeses(new Date(2027, 0, 31, 12).getTime(), 1);
    expect(new Date(primera).getDate()).toBe(28);
    negocioRun('UPDATE workspace_subscriptions SET started_at = ?, status_changed_at = ? WHERE workspace_id = ?', primera, primera, wsId);
    for (const anio of [2027, 2028, 2029]) {
      const aniversario = new Date(anio, 1, 28, 12).getTime();
      expect(lineasDe(wsId, aniversario, 'Renovación febrero'), String(anio)).toHaveLength(1);
      // Ni el mes anterior ni el siguiente.
      expect(lineasDe(wsId, sumarMeses(aniversario, -1), 'Renovación febrero'), `${anio} antes`).toHaveLength(0);
      expect(lineasDe(wsId, sumarMeses(aniversario, 1), 'Renovación febrero'), `${anio} después`).toHaveLength(0);
    }
  });
});

describe('auditoría', () => {
  it('editar el precio o la primera cuota deja el antes y el después', async () => {
    const p = await crearProducto({ name: 'Renovación auditada', billingModel: 'subscription', interval: 'yearly', priceCents: 3000, firstChargeMonths: 12 });
    const r = await call('PATCH', `/api/products/${p.id}`, { priceCents: 0, firstChargeMonths: 0 });
    expect(r.status).toBe(200);
    const fila = listAudit({ action: 'product_updated', limit: 5 }).find((a) => a.target_id === p.id)!;
    expect(fila.detail).toContain('Renovación auditada');
    expect(fila.detail).toContain('precio 30,00 EUR → 0,00 EUR');
    expect(fila.detail).toContain('primera cuota 12 → 0 meses');
    // Una edición que no toca el cobro no añade detalle.
    await call('PATCH', `/api/products/${p.id}`, { description: 'Texto nuevo' });
    const filas = listAudit({ action: 'product_updated', limit: 10 }).filter((a) => a.target_id === p.id);
    expect(filas).toHaveLength(2);
    expect(filas.filter((a) => (a.detail ?? '').includes('precio'))).toHaveLength(1);
  });
});

describe('suscripción directa', () => {
  it('aplica los meses del producto y admite indicar otros', async () => {
    const cuota = await crearProducto({ name: 'Renovación directa', billingModel: 'subscription', interval: 'yearly', priceCents: 3000, firstChargeMonths: 12 });
    const ws = await call('POST', '/api/workspaces', { name: 'Cuenta directa' });
    expect(ws.status, JSON.stringify(ws.json)).toBeLessThan(300);
    const wsId = ws.json.workspace?.id ?? ws.json.id;

    const antes = Date.now();
    let r = await call('POST', `/api/workspaces/${wsId}/subscriptions`, { productId: cuota.id });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.subscription.started_at).toBeGreaterThanOrEqual(sumarMeses(antes, 12));

    r = await call('POST', `/api/workspaces/${wsId}/subscriptions`, { productId: cuota.id, firstChargeMonths: 0 });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.subscription.started_at).toBeLessThanOrEqual(Date.now());
    expect(r.json.subscription.started_at).toBeGreaterThanOrEqual(antes);
  });
});
