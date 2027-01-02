import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { closeDb, createUser, initDb, insertApiToken, updateInvoice } from '../src/db';
import { hashPassword, randomToken } from '../src/util';

/*
 * Lo que «Contabilidad» necesita para decir qué hay que hacer hoy: borradores
 * por emitir, pendiente de cobro, vencido y lo expedido y cobrado en el mes.
 * El panel no recalcula nada: lo lee de aquí.
 */

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT';
// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const DAY = 86_400_000;

let app: FastifyInstance;
let headers: Record<string, string>;
let sesion: Record<string, string>;

async function call(method: Method, url: string, body?: unknown, h = headers): Promise<{ status: number; json: Json }> {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? h : { ...h, 'content-type': 'application/json' },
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

/**
 * Factura a medida de una sola línea, sin IVA para que el total sea el importe.
 * Con periodo propio (el mes anterior), para que cada una tenga el suyo.
 */
async function factura(wsId: string, cents: number, estado: 'draft' | 'issued' | 'paid', currency?: string): Promise<string> {
  const ahora = Date.now();
  let r = await call('POST', `/api/workspaces/${wsId}/invoices`, {
    lines: [{ label: 'Servicio', qty: 1, unitCents: cents }],
    taxRate: 0,
    periodStart: ahora - 30 * DAY,
    periodEnd: ahora,
    ...(currency ? { currency } : {}),
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const id = r.json.invoice.id as string;
  if (estado !== 'draft') {
    r = await call('PATCH', `/api/invoices/${id}`, { status: 'issued' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
  }
  if (estado === 'paid') {
    r = await call('PATCH', `/api/invoices/${id}`, { status: 'paid' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
  }
  return id;
}

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${secret}` };
  // El correo saliente solo se cambia con la sesión del navegador.
  sesion = { cookie: `skyway_token=${signToken(admin.id)}`, 'sec-fetch-site': 'same-origin' };
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('contabilidad: lo que hay que hacer hoy', () => {
  let alfa = '';
  let beta = '';
  let vencidaId = '';
  let enPlazoId = '';
  let antiguaId = '';
  let abonoId = '';

  it('sin facturas, el resumen sale a cero y con los campos nuevos', async () => {
    let r = await call('PUT', '/api/billing/profile', { companyName: 'Emisor SL', taxId: 'B12345674', currency: 'EUR', vatRate: 0, paymentTermsDays: 30 });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    r = await call('GET', '/api/accounting/summary');
    expect(r.status).toBe(200);
    expect(r.json.totals).toMatchObject({ draftCount: 0, pendingCount: 0, overdue: 0, overdueCount: 0, monthInvoiced: 0, monthPaid: 0 });
    expect(r.json.byClient).toEqual([]);
    expect(typeof r.json.monthStart).toBe('number');
  });

  it('prepara dos clientes con borradores, emitidas, vencidas y pagadas', async () => {
    let r = await call('POST', '/api/workspaces', { name: 'Alfa' });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    alfa = r.json.workspace.id;
    r = await call('PATCH', `/api/workspaces/${alfa}`, { billingTaxId: 'A11111119', billingAddress: 'Calle Mayor 1, 28001 Madrid' });
    expect(r.status).toBe(200);
    r = await call('POST', '/api/workspaces', { name: 'Beta' });
    beta = r.json.workspace.id;
    r = await call('PATCH', `/api/workspaces/${beta}`, { billingTaxId: 'B22222228', billingAddress: 'Calle Mayor 1, 28001 Madrid' });
    expect(r.status).toBe(200);

    await factura(alfa, 5000, 'draft');
    await factura(beta, 2500, 'draft');
    enPlazoId = await factura(alfa, 10000, 'issued');
    vencidaId = await factura(alfa, 20000, 'issued');
    await factura(beta, 30000, 'paid');
    // Vencida de verdad: el vencimiento congelado quedó hace diez días.
    updateInvoice(vencidaId, { due_at: Date.now() - 10 * DAY });
    // Anterior a la columna `due_at`: vence por la expedición más el plazo del perfil.
    antiguaId = await factura(beta, 40000, 'issued');
    updateInvoice(antiguaId, { due_at: null, issued_at: Date.now() - 45 * DAY });
  });

  it('el listado marca las vencidas y da el vencimiento que cuenta', async () => {
    const r = await call('GET', '/api/accounting/invoices');
    expect(r.status).toBe(200);
    const porId = new Map<string, Json>(r.json.invoices.map((i: Json) => [i.id, i]));
    expect(porId.get(vencidaId).overdue).toBe(true);
    expect(porId.get(enPlazoId).overdue).toBe(false);
    expect(porId.get(enPlazoId).effective_due_at).toBeGreaterThan(Date.now());
    // Sin `due_at` guardado, el vencimiento sale de la expedición + 30 días.
    const antigua = porId.get(antiguaId);
    expect(antigua.due_at).toBeNull();
    expect(antigua.effective_due_at).toBe(antigua.issued_at + 30 * DAY);
    expect(antigua.overdue).toBe(true);
    // Un borrador no vence y una pagada no está vencida.
    const borrador = r.json.invoices.find((i: Json) => i.status === 'draft');
    expect(borrador.effective_due_at).toBeNull();
    expect(borrador.overdue).toBe(false);
    expect(r.json.invoices.filter((i: Json) => i.status === 'paid').every((i: Json) => i.overdue === false)).toBe(true);
    expect(r.json.invoices.every((i: Json) => 'client_name' in i && typeof i.created_at === 'number')).toBe(true);
  });

  it('el resumen cuenta borradores, pendiente y vencido, y el mes en curso', async () => {
    const r = await call('GET', '/api/accounting/summary');
    expect(r.status).toBe(200);
    const t = r.json.totals;
    expect(t.draftCount).toBe(2);
    expect(t.draft).toBe(7500);
    expect(t.pendingCount).toBe(3);
    expect(t.pending).toBe(70000);
    expect(t.overdueCount).toBe(2);
    expect(t.overdue).toBe(60000);
    // Expedidas este mes: todas menos la antigua (movida 45 días atrás).
    expect(t.monthInvoiced).toBe(60000);
    expect(t.monthPaid).toBe(30000);
    // Los totales de siempre no cambian de significado.
    expect(t.invoiced).toBe(100000);
    expect(t.paid).toBe(30000);
  });

  it('el desglose por cliente trae pendiente, vencido y número de facturas, sin recortar', async () => {
    const r = await call('GET', '/api/accounting/summary');
    const clientes = new Map<string, Json>(r.json.byClient.map((c: Json) => [c.name, c]));
    expect(clientes.get('Alfa')).toMatchObject({ invoiced: 30000, paid: 0, pending: 30000, overdue: 20000, count: 2 });
    expect(clientes.get('Beta')).toMatchObject({ invoiced: 70000, paid: 30000, pending: 40000, overdue: 40000, count: 2 });
    // Ordenado por facturado, de más a menos.
    expect(r.json.byClient.map((c: Json) => c.name)).toEqual(['Beta', 'Alfa']);
  });

  it('un abono sin cobrar resta del pendiente, pero nunca cuenta como vencido', async () => {
    let r = await call('POST', `/api/invoices/${enPlazoId}/rectify`, { reason: 'Importe equivocado' });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    abonoId = r.json.invoice.id;
    r = await call('PATCH', `/api/invoices/${abonoId}`, { status: 'issued' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    updateInvoice(abonoId, { due_at: Date.now() - 5 * DAY });

    r = await call('GET', '/api/accounting/invoices');
    const abono = r.json.invoices.find((i: Json) => i.id === abonoId);
    expect(abono.total_cents).toBe(-10000);
    expect(abono.overdue).toBe(false);

    r = await call('GET', '/api/accounting/summary');
    expect(r.json.totals.pending).toBe(60000);
    expect(r.json.totals.overdue).toBe(60000);
    expect(r.json.totals.overdueCount).toBe(2);
    // La factura anulada entera ya no se debe: ni cuenta ni puede vencer.
    expect(r.json.totals.pendingCount).toBe(2);
    updateInvoice(enPlazoId, { due_at: Date.now() - DAY });
    r = await call('GET', '/api/accounting/invoices?status=issued');
    expect(r.json.invoices.find((i: Json) => i.id === enPlazoId)).toMatchObject({ pending_cents: 0, overdue: false });
  });

  it('el abono de una factura pagada es dinero por devolver y no resta de lo que deben otros', async () => {
    const pagada = await factura(beta, 15000, 'paid');
    const antes = (await call('GET', '/api/accounting/summary')).json.totals;
    const abono = await call('POST', `/api/invoices/${pagada}/rectify`, { reason: 'Servicio no prestado' });
    await call('PATCH', `/api/invoices/${abono.json.invoice.id}`, { status: 'issued' });
    const t = (await call('GET', '/api/accounting/summary')).json.totals;
    expect(t).toMatchObject({ pending: antes.pending, pendingCount: antes.pendingCount, overdue: antes.overdue, refund: 15000, refundCount: 1 });
  });

  it('al pagar la vencida deja de contar como vencida', async () => {
    let r = await call('PATCH', `/api/invoices/${vencidaId}`, { status: 'paid' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    r = await call('GET', '/api/accounting/summary');
    expect(r.json.totals.overdueCount).toBe(1);
    expect(r.json.totals.overdue).toBe(40000);
    expect(r.json.totals.monthPaid).toBe(65000);
  });

  it('las otras monedas llevan sus propios contadores y no se suman a la principal', async () => {
    const r0 = await call('GET', '/api/accounting/summary');
    const antes = r0.json.totals.draftCount;
    await factura(alfa, 9900, 'draft', 'USD');
    const s = await call('GET', '/api/accounting/summary');
    expect(s.json.totals.draftCount).toBe(antes);
    const usd = s.json.byCurrency.find((b: Json) => b.currency === 'USD');
    expect(usd).toMatchObject({ draftCount: 1, draft: 9900, pendingCount: 0, overdue: 0 });
  });
});

describe('envío automático de facturas y correo saliente', () => {
  it('no deja activarlo sin correo saliente, pero sí guardar otro ajuste', async () => {
    let r = await call('PUT', '/api/billing/automation', { emailOnIssue: true });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('correo saliente');
    // Guardar los días de impago no tiene que ver con el correo.
    r = await call('PUT', '/api/billing/automation', { dunningGraceDays: 10, dunningCancelDays: 40 });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.automation).toMatchObject({ dunningGraceDays: 10, dunningCancelDays: 40, emailOnIssue: false });
  });

  it('con servidor de correo se activa, y quitar el servidor lo apaga', async () => {
    let r = await call('PUT', '/api/billing/profile', { smtpHost: 'smtp.ejemplo.test', smtpPort: 587, smtpFrom: 'facturas@ejemplo.test' }, sesion);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    r = await call('PUT', '/api/billing/automation', { emailOnIssue: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.automation.emailOnIssue).toBe(true);
    // Con el envío ya activo, otro ajuste se sigue pudiendo guardar.
    r = await call('PUT', '/api/billing/automation', { dunningGraceDays: 14 });
    expect(r.status, JSON.stringify(r.json)).toBe(200);

    r = await call('PUT', '/api/billing/profile', { smtpHost: '' }, sesion);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    r = await call('GET', '/api/billing/automation');
    expect(r.json.automation.emailOnIssue).toBe(false);
  });
});
