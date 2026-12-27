/**
 * Invitaciones entre clientes: el camino entero (código, solicitud, presupuesto,
 * cobro, premio, saldo y factura) y lo que no debe dar premio. Con el programa
 * apagado no cambia nada.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { workspaceOverdueCents } from '../src/billingauto';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import {
  closeDb, createInvoice, createProduct, createSubscription, createUser, createWorkspaceRow, getInvoice, getWorkspace, initDb, insertApiToken, insertPortalKey,
  negocioAll, negocioGet, negocioRun, updateWorkspace,
} from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { recomendacionesTick } from '../src/premiosrecomendacion';
import { QuoteActor, QuoteRow, acceptQuote, avisoDescuentoAnulado, createQuote, duplicateQuote, getQuote, markQuotePaid, portalQuoteView, quoteAdminView, quotePublicUrl, rejectQuote, sendQuote, updateQuote } from '../src/quotes';
import {
  RecomendacionRow, codigoDeCuenta, guardarAjustesRecomendaciones, normalizarCodigo, premiosValidos, recomendacionDePresupuesto, saldoTotal, saldos, suprimirRecomendaciones, vincularRecomendacion, vistaCliente,
} from '../src/recomendaciones';
import { proximasRenovaciones, textoRecordatorioRenovacion } from '../src/renovaciones';
import { createRequest } from '../src/requests';
import { cutoffAfter, generateCycleDraft, issueInvoice, markIssuedInvoicePaid } from '../src/routes/billing';
import type { InvoiceLine, ProductRow, UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const DIA = 86_400_000;
const SO = { 'sec-fetch-site': 'same-origin' };
/** NIF de persona válido, distinto en cada llamada. */
const dni = (num: number) => `${String(num).padStart(8, '0')}${'TRWAGMYFPDXBNJZSQVHLCKE'[num % 23]}`;
const dia = (a: number, m: number, d: number) => new Date(a, m - 1, d).getTime();
const publico: QuoteActor = { via: 'client_link', ip: '203.0.113.5', ua: 'pruebas' };

let app: FastifyInstance;
let sesion: Record<string, string>;
let token: Record<string, string>;
let clavePortal = '';
let web: ProductRow;
let renovacion: ProductRow;
let esencial: ProductRow;
let profesional: ProductRow;
let n = 0;

async function call(method: 'GET' | 'PUT' | 'POST', url: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; json: Json }> {
  const r = await app.inject({ method, url, headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' }, payload: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.statusCode, json: r.body ? r.json() : null };
}

const activar = (extra = {}) => guardarAjustesRecomendaciones({ activo: true, productosWeb: [web.id], ...extra });
/** Las condiciones con un importe por web y descuento para quien llega invitado. */
const escalado = () =>
  activar({ productosWeb: [web.id, esencial.id, profesional.id], premios: { [web.id]: 1500, [esencial.id]: 2000, [profesional.id]: 2500 }, invitadoCents: 1500, condiciones: '2.0' });
/** Lo que le queda en el saldo. */
const saldo = (ws: string) => saldoTotal(saldos(ws));

/** Cliente con su renovación anual: contrató el 15-3-2025 y su primera renovación es el 15-3-2026. */
function recomendador(extra: { nif?: string; descuento?: number } = {}): { ws: WorkspaceRow; owner: UserRow; subId: string } {
  const k = ++n;
  const ws = createWorkspaceRow(`Recomendador ${k}`, { billing_day: 1 });
  updateWorkspace(ws.id, {
    billing_tax_id: extra.nif ?? dni(50_000 + k), billing_address: 'Calle Mayor 1, 28001 Madrid', billing_email: `cobros${k}@cliente.test`,
    last_billed_period_end: dia(2026, 3, 1), ...(extra.descuento ? { discount_pct: extra.descuento } : {}),
  });
  const owner = createUser(`dueno${k}@cliente.test`, hashPassword('secreto123'), 'owner', ws.id);
  const s = createSubscription({
    workspace_id: ws.id, product_id: renovacion.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR',
    interval: 'yearly', status: 'active', anchor_day: 1, started_at: dia(2026, 3, 15), cancelled_at: null,
  });
  // Primera cuota aplazada: el alta fue un año antes de la primera renovación.
  negocioRun('UPDATE workspace_subscriptions SET created_at = ? WHERE id = ?', dia(2025, 3, 15), s.id);
  return { ws: getWorkspace(ws.id)!, owner, subId: s.id };
}

interface Alta { codigo?: string; producto?: string; nif?: string; email?: string; depositPct?: number; workspaceId?: string }

async function presupuesto(a: Alta): Promise<QuoteRow> {
  const email = a.email ?? `nuevo${++n}@negocio.test`;
  const s = createRequest({ kind: 'quote', source: 'web_form', name: 'Negocio PRUEBA', email, message: 'Quiero una web.', meta: a.codigo ? { recomendacion: a.codigo } : {} } as never) as Json;
  const requestId: string = s.request?.id ?? s.id;
  return createQuote(
    {
      requestId, workspaceId: a.workspaceId ?? null, customerName: `Negocio ${n}`, email, title: 'Web', recurringStart: 'manual', depositPct: a.depositPct ?? 100,
      lines: [{ label: 'Web', qty: 1, unitCents: 12000, taxRate: 21, period: 'once', productId: a.producto ?? web.id }],
    } as never,
    'pruebas',
  );
}

/** Acepta, emite y, si se pide, cobra el alta. */
async function contratar(a: Alta, cobrar = true): Promise<QuoteRow> {
  const q = await presupuesto(a);
  await sendQuote(q, { sendEmail: false }, 'pruebas');
  acceptQuote(getQuote(q.id)!, {
    version: 1, name: 'Ana García', taxId: a.nif ?? dni(10_000 + n), companyName: `Negocio ${n} SL`, address: 'Calle Mayor 2, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL,
  } as never, publico);
  const f = getQuote(q.id)!.deposit_invoice_id!;
  issueInvoice(f);
  if (cobrar) markQuotePaid(getQuote(q.id)!, 'pruebas');
  return getQuote(q.id)!;
}

const rec = (q: QuoteRow): RecomendacionRow | null => recomendacionDePresupuesto(q.id);
const lineas = (inv: { lines: string }) => JSON.parse(inv.lines) as InvoiceLine[];
const ciclo = (wsId: string, start = dia(2026, 3, 1)) => generateCycleDraft(getWorkspace(wsId)!, { start, end: cutoffAfter(start, 1) });

beforeAll(async () => {
  initDb();
  configurarLegal();
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Emisor SL', taxId: 'B12345674', address: 'Calle Mayor 1', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', vatRate: 21 });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  token = { authorization: `Bearer ${secreto}` };
  sesion = { cookie: `skyway_token=${signToken(admin.id)}`, ...SO };
  clavePortal = generatePortalKey();
  insertPortalKey({ name: 'web', prefix: clavePortal.slice(0, 12), key_hash: hashApiToken(clavePortal), created_by: admin.id });
  web = createProduct({ name: 'Web de una página', billing_model: 'flat_one_off', interval: 'one_off', price_cents: 12000, tax_rate: 21, currency: 'EUR' });
  const unaVez = (name: string) => createProduct({ name, billing_model: 'flat_one_off', interval: 'one_off', price_cents: 12000, tax_rate: 21, currency: 'EUR' });
  esencial = unaVez('Web Esencial');
  profesional = unaVez('Web Profesional');
  renovacion = createProduct({ name: 'Renovación de la web', billing_model: 'subscription', interval: 'yearly', price_cents: 3900, tax_rate: 21, currency: 'EUR' });
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
});
beforeEach(() => {
  // Cada prueba, con las condiciones de partida: un importe no se cambia sin versión nueva.
  negocioRun("DELETE FROM settings WHERE key = 'recomendaciones'");
  activar();
});

describe('apagado por defecto', () => {
  it('no admite códigos, no enseña nada y no se activa sin sus productos', async () => {
    negocioRun("DELETE FROM settings WHERE key = 'recomendaciones'");
    const r = recomendador();
    const q = await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    expect(rec(q)).toBeNull();
    const portal = { authorization: `Bearer ${clavePortal}` };
    expect((await call('GET', '/api/portal/ping', portal)).json.features.recomendaciones).toBeNull();
    const v = await call('GET', `/api/portal/accounts/${r.ws.id}/recomendaciones`, { ...portal, 'x-portal-user': r.owner.id });
    expect(v.json).toMatchObject({ disponible: false, codigo: null, pendiente: null });
    expect(() => guardarAjustesRecomendaciones({ activo: true })).toThrow(/elige los productos/);
  });

  it('los ajustes exigen la sesión del navegador: un token de API no los cambia', async () => {
    expect((await call('PUT', '/api/recomendaciones/ajustes', token, { activo: false })).status).toBe(403);
    const r = await call('PUT', '/api/recomendaciones/ajustes', sesion, { activo: false });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ enMarcha: false, ajustes: { activo: false } });
    expect((await call('GET', '/api/recomendaciones', token)).status).toBe(200);
  });
});

describe('códigos', () => {
  it('son aleatorios, estables y no son el código de cliente', () => {
    const r = recomendador();
    const c = codigoDeCuenta(r.ws.id);
    expect(c).toMatch(/^[A-Z2-9]{8}$/);
    expect(codigoDeCuenta(r.ws.id)).toBe(c);
    expect((getWorkspace(r.ws.id) as Json).client_code ?? '').not.toContain(c);
    expect(normalizarCodigo(` ${c.slice(0, 4).toLowerCase()}-${c.slice(4)} `)).toBe(c);
    for (const malo of ['', 'NB-ABCD', `${c}A`, '0OIl1111', null, ['a'], 'x'.repeat(5000)]) expect(normalizarCodigo(malo)).toBeNull();
  });

  it('un código que no existe no estropea la solicitud ni el presupuesto', async () => {
    const q = await contratar({ codigo: 'ZZZZZZZZ' });
    expect(q.paid_at).not.toBeNull();
    expect(rec(q)).toBeNull();
  });

  it('la administración lo indica antes de aceptar, y la copia del presupuesto lo conserva', async () => {
    const r = recomendador();
    const q = await presupuesto({});
    const url = `/api/quotes/${q.id}/recomendacion`;
    expect((await call('PUT', url, token, { codigo: 'ZZZZZZZZ' })).json.code).toBe('codigo');
    const ok = await call('PUT', url, token, { codigo: codigoDeCuenta(r.ws.id) });
    expect(ok.json.recomendacion).toMatchObject({ estado: 'indicada', recomendador: { id: r.ws.id } });
    expect(rec(duplicateQuote(getQuote(q.id)!, 'pruebas'))?.workspace_id).toBe(r.ws.id);
    expect((await call('PUT', url, token, { codigo: null })).json.recomendacion).toBeNull();
    const aceptado = await contratar({}, false);
    expect((await call('PUT', `/api/quotes/${aceptado.id}/recomendacion`, token, { codigo: codigoDeCuenta(r.ws.id) })).json.code).toBe('aceptado');
  });
});

describe('cuándo se concede', () => {
  it('al cobrar el alta, no antes', async () => {
    const r = recomendador();
    const q = await contratar({ codigo: codigoDeCuenta(r.ws.id) }, false);
    recomendacionesTick();
    expect(rec(q)?.estado).toBe('indicada');
    markIssuedInvoicePaid(q.deposit_invoice_id!);
    expect(rec(q)?.estado).toBe('concedida');
    expect(saldos(r.ws.id)).toMatchObject([{ id: rec(q)!.id, resto: 2000 }]);
  });

  it('con anticipo, al cobrar también el resto', async () => {
    const r = recomendador();
    const q = await contratar({ codigo: codigoDeCuenta(r.ws.id), depositPct: 50 });
    expect(rec(q)?.estado).toBe('indicada');
    const resto = (await call('POST', `/api/quotes/${q.id}/balance-invoice`, token)).json.invoiceId;
    issueInvoice(resto);
    recomendacionesTick();
    expect(rec(q)?.estado).toBe('indicada');
    markIssuedInvoicePaid(resto);
    expect(rec(q)?.estado).toBe('concedida');
  });

  it('cada invitación suma, sin límite', async () => {
    const r = recomendador();
    const codigo = codigoDeCuenta(r.ws.id);
    for (let i = 0; i < 3; i++) expect(rec(await contratar({ codigo }))?.estado).toBe('concedida');
    expect(saldo(r.ws.id)).toBe(6000);
  });

  it('no cuentan otro producto, el mismo titular ni quien ya era cliente', async () => {
    const r = recomendador({ nif: dni(77) });
    const codigo = codigoDeCuenta(r.ws.id);
    const otro = createProduct({ name: 'Solo correo', billing_model: 'flat_one_off', interval: 'one_off', price_cents: 5000, tax_rate: 21, currency: 'EUR' });
    expect(rec(await contratar({ codigo, producto: otro.id }))?.motivo).toBe('producto');
    expect(rec(await contratar({ codigo, nif: dni(77) }))?.motivo).toBe('mismo_titular');
    expect(rec(await contratar({ codigo, email: r.owner.email }))?.motivo).toBe('mismo_titular');

    const antiguo = createWorkspaceRow(`Antiguo ${++n}`, { billing_day: 1 });
    updateWorkspace(antiguo.id, { billing_tax_id: dni(99) });
    const f = createInvoice({ workspace_id: antiguo.id, period_start: 1, period_end: 1, status: 'paid', currency: 'EUR', subtotal_cents: 100, tax_cents: 21, tax_rate: 21, total_cents: 121, lines: '[]' } as never);
    negocioRun('UPDATE workspace_invoices SET paid_at = ? WHERE id = ?', Date.now() - 30 * DIA, f.id);
    expect(rec(await contratar({ codigo, nif: dni(99).toLowerCase() }))?.motivo).toBe('ya_cliente');
    expect(saldo(r.ws.id)).toBe(0);
  });

  it('con una factura vencida espera, y se concede cuando la paga', async () => {
    const r = recomendador();
    const f = createInvoice({ workspace_id: r.ws.id, period_start: 1, period_end: 1, status: 'issued', currency: 'EUR', subtotal_cents: 100, tax_cents: 21, tax_rate: 21, total_cents: 121, lines: '[]' } as never);
    negocioRun('UPDATE workspace_invoices SET issued_at = ?, due_at = ? WHERE id = ?', Date.now() - 90 * DIA, Date.now() - 60 * DIA, f.id);
    expect(workspaceOverdueCents(r.ws.id)).toBeGreaterThan(0);
    const q = await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    expect(rec(q)).toMatchObject({ estado: 'indicada', motivo: 'al_corriente' });
    markIssuedInvoicePaid(f.id);
    expect(rec(q)?.estado).toBe('concedida');
  });
});

describe('uso en la factura', () => {
  it('resta 20 € de la renovación, antes del IVA, y no se repite', async () => {
    const r = recomendador();
    const q = await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    const inv = ciclo(r.ws.id)!;
    expect(lineas(inv).map((l) => [l.kind, l.amountCents])).toEqual([['subscription', 3900], ['discount', -2000]]);
    expect(lineas(inv)[1].recomendacionId).toBe(rec(q)!.id);
    expect(lineas(inv)[1].label).toBe('Descuento por tus invitaciones');
    expect([inv.subtotal_cents, inv.total_cents]).toEqual([1900, 2299]);
    // Queda algo que cobrar: se emite y se cobra como cualquiera.
    expect(issueInvoice(inv.id)!.status).toBe('issued');
    // La renovación del año siguiente se cobra normal.
    expect(ciclo(r.ws.id, dia(2027, 3, 1))!.subtotal_cents).toBe(3900);
    const panel = (await call('GET', '/api/recomendaciones', token)).json.recomendaciones.find((x: Json) => x.id === rec(q)!.id);
    expect(panel).toMatchObject({ estado: 'utilizada', facturaId: inv.id });
  });

  it('dos borradores no gastan el mismo premio; borrado o anulado, vuelve a estar pendiente', async () => {
    const r = recomendador();
    await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    const a = ciclo(r.ws.id)!;
    const b = ciclo(r.ws.id)!;
    expect([a.subtotal_cents, b.subtotal_cents]).toEqual([1900, 3900]);
    expect(saldo(r.ws.id)).toBe(0);
    const borrar = await app.inject({ method: 'DELETE', url: `/api/invoices/${a.id}`, headers: token });
    expect(borrar.statusCode).toBe(200);
    expect(saldo(r.ws.id)).toBe(2000);
    negocioRun("UPDATE workspace_invoices SET status = 'void' WHERE id = ?", b.id);
    expect(ciclo(r.ws.id)!.subtotal_cents).toBe(1900);
  });

  it('no toca el dominio, y se suma al descuento de la cuenta', async () => {
    const r = recomendador({ descuento: 20 });
    const dominio = createProduct({ name: 'Dominio .es', billing_model: 'subscription', interval: 'yearly', price_cents: 1200, tax_rate: 21, currency: 'EUR' });
    const s = createSubscription({ workspace_id: r.ws.id, product_id: dominio.id, service_id: null, qty: 1, unit_cents: 1200, currency: 'EUR', interval: 'yearly', status: 'active', anchor_day: 1, started_at: dia(2026, 3, 15), cancelled_at: null });
    negocioRun('UPDATE workspace_subscriptions SET created_at = ? WHERE id = ?', dia(2025, 3, 15), s.id);
    await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    expect(proximasRenovaciones(dia(2026, 3, 1), r.ws.id)[0].baseCents).toBe(1120 + 1200);
    const inv = ciclo(r.ws.id)!;
    // 39 € − 20 % = 31,20 €; menos 20 €, 11,20 €. El dominio, entero.
    expect(inv.subtotal_cents).toBe(1120 + 1200);
  });

  it('lo que no cabe en una factura queda para la siguiente, y ninguna baja de 1 €', async () => {
    const r = recomendador({ descuento: 50 });
    await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    // 39 € − 50 % = 19,50 €: se descuentan 18,50 y quedan 1,50 en el saldo.
    expect(ciclo(r.ws.id)!.subtotal_cents).toBe(100);
    expect(saldo(r.ws.id)).toBe(150);
    expect(ciclo(r.ws.id, dia(2027, 3, 1))!.subtotal_cents).toBe(1800);
    expect(saldo(r.ws.id)).toBe(0);
  });

  it('también se gasta en la cuota de cada mes', async () => {
    const r = recomendador();
    const mensual = createProduct({ name: 'Plan de mantenimiento', billing_model: 'subscription', interval: 'monthly', price_cents: 900, tax_rate: 21, currency: 'EUR' });
    const s = createSubscription({ workspace_id: r.ws.id, product_id: mensual.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'monthly', status: 'active', anchor_day: 1, started_at: dia(2026, 2, 1), cancelled_at: null });
    negocioRun('UPDATE workspace_subscriptions SET created_at = ? WHERE id = ?', dia(2026, 2, 1), s.id);
    await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    const abril = ciclo(r.ws.id, dia(2026, 4, 1))!;
    expect(lineas(abril).filter((l) => l.recomendacionId).map((l) => l.amountCents)).toEqual([-800]);
    expect(saldo(r.ws.id)).toBe(1200);
  });

  it('editar el borrador en el panel conserva el premio', async () => {
    const r = recomendador();
    await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    const inv = ciclo(r.ws.id)!;
    const editada = await app.inject({ method: 'PATCH', url: `/api/invoices/${inv.id}`, headers: { ...token, 'content-type': 'application/json' }, payload: JSON.stringify({ lines: lineas(inv) }) });
    expect(editada.statusCode).toBe(200);
    expect(saldo(r.ws.id)).toBe(0);
  });

  it('una factura hecha en el panel solo gasta saldo de verdad, de esa cuenta y hasta lo que quede', async () => {
    const r = recomendador();
    const otro = recomendador();
    const q = await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    const premio = rec(q)!.id;
    const lines = (...usos: [string, number][]) => ({
      lines: [{ label: 'Alojamiento', qty: 1, unitCents: 3900 }, ...usos.map(([recomendacionId, cents]) => ({ label: 'Descuento', kind: 'discount', qty: 1, unitCents: -cents, recomendacionId }))],
    });
    const crear = (ws: string, ...usos: [string, number][]) => call('POST', `/api/workspaces/${ws}/invoices`, token, lines(...usos));
    expect((await crear(r.ws.id, ['rec_inventado', 100])).status).toBe(400);
    expect((await crear(otro.ws.id, [premio, 100])).status).toBe(400);
    expect((await crear(r.ws.id, [premio, 1500], [premio, 600])).status).toBe(400);
    const buena = await crear(r.ws.id, [premio, 1500]);
    expect(buena.status).toBe(201);
    // Quedan 5 €: otra factura puede gastarlos, pero no más.
    expect((await crear(r.ws.id, [premio, 600])).status).toBe(400);
    const editar = async (id: string, body: unknown) =>
      (await app.inject({ method: 'PATCH', url: `/api/invoices/${id}`, headers: { ...token, 'content-type': 'application/json' }, payload: JSON.stringify(body) })).statusCode;
    expect(await editar(buena.json.invoice.id, lines([premio, 2000]))).toBe(200);
    expect(await editar(buena.json.invoice.id, lines([premio, 2001]))).toBe(400);
    expect(await editar(buena.json.invoice.id, lines(['rec_inventado', 100]))).toBe(400);
    expect(saldo(r.ws.id)).toBe(0);
  });

  it('el recordatorio anuncia el importe con el descuento', async () => {
    const r = recomendador();
    await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    const [aviso] = proximasRenovaciones(dia(2026, 3, 1), r.ws.id);
    expect(aviso).toMatchObject({ baseCents: 1900, totalCents: 2299, descuentoCents: 2000 });
    expect(textoRecordatorioRenovacion(aviso, 30, 'Nubimio', null).paragraphs.join(' ')).toMatch(/descuento de 20,00\s€ sin IVA por tus invitaciones a Nubimio/);
    issueInvoice(ciclo(r.ws.id)!.id);
    expect(proximasRenovaciones(dia(2027, 3, 1), r.ws.id)[0]).toMatchObject({ baseCents: 3900 });
  });

  it('con el programa apagado, un premio ya concedido se respeta', async () => {
    const r = recomendador();
    await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    guardarAjustesRecomendaciones({ activo: false });
    expect(ciclo(r.ws.id)!.subtotal_cents).toBe(1900);
  });

  it('cambiar el importe exige una versión nueva de las condiciones, y lo ya indicado conserva el suyo', async () => {
    const r = recomendador();
    await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    expect(() => guardarAjustesRecomendaciones({ descuentoCents: 1000 })).toThrow(/versión nueva/);
    guardarAjustesRecomendaciones({ descuentoCents: 1000, condiciones: '1.1' });
    expect(ciclo(r.ws.id)!.subtotal_cents).toBe(1900);
    guardarAjustesRecomendaciones({ descuentoCents: 2000, condiciones: '1.0' });
  });
});

describe('uso en una contratación', () => {
  /** Presupuesto para la propia cuenta de quien recomienda. */
  const nuevo = (ws: WorkspaceRow, extra: Record<string, unknown> = {}, cents = 5000) =>
    createQuote(
      {
        workspaceId: ws.id, customerName: ws.name, email: ws.billing_email, title: 'Ampliación', recurringStart: 'manual', depositPct: 100,
        lines: [{ label: 'Trabajo', qty: 1, unitCents: cents, taxRate: 21, period: 'once' }], ...extra,
      } as never,
      'pruebas',
    );
  const aceptar = (id: string, ws: WorkspaceRow) =>
    acceptQuote(getQuote(id)!, {
      version: getQuote(id)!.version, name: 'Ana García', taxId: ws.billing_tax_id, address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL,
    } as never, publico);
  const conDescuento = async () => {
    const r = recomendador();
    await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    return r;
  };

  it('el cliente lo ve antes de aceptar, y va en la factura', async () => {
    const r = await conDescuento();
    const q = nuevo(r.ws);
    // La administración lo ve ya en el borrador, y no como una línea que se pueda editar.
    const borrador = (await call('GET', `/api/quotes/${q.id}`, token)).json.quote;
    expect(borrador).toMatchObject({ descuentoRecomendacionCents: 2000, totals: { dueOnAccept: { baseCents: 3000 } } });
    expect(borrador.lines).toHaveLength(1);
    await sendQuote(q, { sendEmail: false }, 'pruebas');
    const vista = portalQuoteView(getQuote(q.id)!);
    expect(vista.lines.map((l) => [l.label, l.amountCents])).toEqual([['Trabajo', 5000], ['Descuento por tus invitaciones', -2000]]);
    expect(JSON.stringify(vista)).not.toContain('rec_');
    expect(vista.totals.dueOnAccept.totalCents).toBe(3630);
    expect(quoteAdminView(getQuote(q.id)!).dirty).toBe(false);
    aceptar(q.id, r.ws);
    const inv = getInvoice(getQuote(q.id)!.deposit_invoice_id!)!;
    expect([inv.subtotal_cents, inv.total_cents]).toEqual([3000, 3630]);
    expect(quoteAdminView(getQuote(q.id)!)).toMatchObject({ dirty: false, descuentoRecomendacionCents: 2000 });
    expect(saldo(r.ws.id)).toBe(0);
    // El borrador de esa factura se puede editar; otra factura no puede llevarlo.
    expect(premiosValidos(r.ws.id, lineas(inv), [inv.id])).toBe(true);
    expect(premiosValidos(r.ws.id, lineas(inv))).toBe(false);
    expect(ciclo(r.ws.id)!.subtotal_cents).toBe(3900);
  });

  it('enviado queda reservado: ni la renovación ni otro presupuesto lo gastan; rechazado, vuelve', async () => {
    const r = await conDescuento();
    const q = nuevo(r.ws);
    await sendQuote(q, { sendEmail: false }, 'pruebas');
    expect(ciclo(r.ws.id)!.subtotal_cents).toBe(3900);
    expect(quoteAdminView(nuevo(r.ws)).descuentoRecomendacionCents).toBe(0);
    // Reenviarlo sin cambios no crea otra versión.
    expect((await sendQuote(getQuote(q.id)!, { sendEmail: false }, 'pruebas')).newVersion).toBe(false);
    rejectQuote(getQuote(q.id)!, 'No', publico);
    expect(saldo(r.ws.id)).toBe(2000);
  });

  it('si el alta recomendada se devuelve antes de aceptar, pide una versión nueva; aceptado, no cambia', async () => {
    const devolver = async (q: QuoteRow) => {
      issueInvoice((await call('POST', `/api/invoices/${q.deposit_invoice_id}/rectify`, token, { reason: 'Devolución del alta' })).json.invoice.id);
      recomendacionesTick();
    };
    const r = recomendador();
    const alta = await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    const q = nuevo(r.ws);
    await sendQuote(q, { sendEmail: false }, 'pruebas');
    await devolver(alta);
    expect(rec(alta)?.estado).toBe('anulada');
    expect(() => aceptar(q.id, r.ws)).toThrow(/versión nueva/);
    expect(negocioGet<{ title: string }>("SELECT title FROM alerts WHERE dedupe_key = ?", `recomendacion_anulada:${q.id}`)?.title).toContain(q.number);
    expect(quoteAdminView(getQuote(q.id)!)).toMatchObject({ dirty: true, descuentoRecomendacionCents: 0 });
    expect((await sendQuote(getQuote(q.id)!, { sendEmail: false }, 'pruebas')).newVersion).toBe(true);
    expect(avisoDescuentoAnulado(getQuote(q.id)!)).toContain('ya no está disponible');
    aceptar(q.id, r.ws);
    expect(getInvoice(getQuote(q.id)!.deposit_invoice_id!)!.subtotal_cents).toBe(5000);

    const r2 = recomendador();
    const alta2 = await contratar({ codigo: codigoDeCuenta(r2.ws.id) });
    const q2 = nuevo(r2.ws);
    await sendQuote(q2, { sendEmail: false }, 'pruebas');
    expect(avisoDescuentoAnulado(getQuote(q2.id)!)).toBeNull();
    aceptar(q2.id, r2.ws);
    await devolver(alta2);
    expect(rec(alta2)?.estado).toBe('concedida');
    expect(getInvoice(getQuote(q2.id)!.deposit_invoice_id!)!.subtotal_cents).toBe(3000);
  });

  it('si cambia la cuenta del presupuesto enviado, el descuento no se utiliza dos veces', async () => {
    const r = recomendador();
    const alta = await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    const otra = recomendador();
    const q = nuevo(r.ws);
    await sendQuote(q, { sendEmail: false }, 'pruebas');
    updateQuote(getQuote(q.id)!, { workspaceId: otra.ws.id }, 'pruebas');
    expect(() => aceptar(q.id, otra.ws)).toThrow(/versión nueva/);
    expect(getQuote(q.id)!.deposit_invoice_id).toBeNull();

    // El descuento, libre de nuevo, va a otro presupuesto de su cuenta: el primero no lo recupera.
    const segundo = nuevo(r.ws);
    await sendQuote(segundo, { sendEmail: false }, 'pruebas');
    aceptar(segundo.id, r.ws);
    expect(getInvoice(getQuote(segundo.id)!.deposit_invoice_id!)!.lines).toContain(rec(alta)!.id);
    updateQuote(getQuote(q.id)!, { workspaceId: r.ws.id }, 'pruebas');
    expect(() => aceptar(q.id, r.ws)).toThrow(/versión nueva/);
    await sendQuote(getQuote(q.id)!, { sendEmail: false }, 'pruebas');
    aceptar(q.id, r.ws);
    expect(getInvoice(getQuote(q.id)!.deposit_invoice_id!)!.subtotal_cents).toBe(5000);
  });

  it('con anticipo, el resto lo descuenta una sola vez', async () => {
    const r = await conDescuento();
    const q = nuevo(r.ws, { depositPct: 50 }, 10_000);
    await sendQuote(q, { sendEmail: false }, 'pruebas');
    aceptar(q.id, r.ws);
    const anticipo = getInvoice(getQuote(q.id)!.deposit_invoice_id!)!;
    expect(saldo(r.ws.id)).toBe(0);
    issueInvoice(anticipo.id);
    markIssuedInvoicePaid(anticipo.id);
    const resto = getInvoice((await call('POST', `/api/quotes/${q.id}/balance-invoice`, token)).json.invoiceId)!;
    expect([anticipo.subtotal_cents, resto.subtotal_cents]).toEqual([4000, 4000]);
    expect(premiosValidos(r.ws.id, lineas(resto), [resto.id])).toBe(true);
  });

  it('no se gasta en un dominio ni en una cuota del presupuesto, y deja siempre 1 €', async () => {
    const r = await conDescuento();
    const dominio = createProduct({ name: 'Dominio .com', billing_model: 'flat_one_off', interval: 'one_off', price_cents: 5000, tax_rate: 21, currency: 'EUR' });
    negocioRun('UPDATE catalog_products SET provision = ? WHERE id = ?', JSON.stringify({ kind: 'domain' }), dominio.id);
    const linea = (extra: Record<string, unknown>) => ({ lines: [{ label: 'Línea', qty: 1, unitCents: 5000, taxRate: 21, period: 'once', ...extra }] });
    for (const extra of [linea({ productId: dominio.id }), linea({ period: 'monthly' }), linea({ unitCents: 100 })]) {
      expect(quoteAdminView(nuevo(r.ws, extra)).descuentoRecomendacionCents).toBe(0);
    }
    expect(quoteAdminView(nuevo(r.ws, linea({ unitCents: 1500 }))).descuentoRecomendacionCents).toBe(1400);
    expect(saldo(r.ws.id)).toBe(2000);
  });
});

describe('devolución del alta recomendada', () => {
  async function devolver(q: QuoteRow): Promise<void> {
    const r = await call('POST', `/api/invoices/${q.deposit_invoice_id}/rectify`, token, { reason: 'Devolución del alta' });
    expect(r.status).toBe(201);
    issueInvoice(r.json.invoice.id);
    recomendacionesTick();
  }

  it('sin aplicar queda sin efecto; ya aplicado no se retira', async () => {
    const r = recomendador();
    const q = await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    await devolver(q);
    expect(rec(q)).toMatchObject({ estado: 'anulada', motivo: 'devuelta' });
    expect(ciclo(r.ws.id)!.subtotal_cents).toBe(3900);

    const r2 = recomendador();
    const q2 = await contratar({ codigo: codigoDeCuenta(r2.ws.id) });
    const inv = issueInvoice(ciclo(r2.ws.id)!.id)!;
    await devolver(q2);
    expect(rec(q2)?.estado).toBe('concedida');
    expect(getInvoice(inv.id)!.subtotal_cents).toBe(1900);
  });

  it('gastado en parte, se retira solo lo que queda', async () => {
    const r = recomendador();
    const q = await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    const f = await call('POST', `/api/workspaces/${r.ws.id}/invoices`, token, {
      lines: [{ label: 'Trabajo', qty: 1, unitCents: 3000 }, { label: 'Descuento', kind: 'discount', qty: 1, unitCents: -800, recomendacionId: rec(q)!.id }],
    });
    expect(f.status).toBe(201);
    await devolver(q);
    expect(rec(q)).toMatchObject({ estado: 'concedida', descuento_cents: 800 });
    expect(saldo(r.ws.id)).toBe(0);
  });
});

describe('lo que ve el cliente y sus datos', () => {
  it('ve su código y que tiene un descuento, nunca a quién ha recomendado', async () => {
    const r = recomendador();
    const q = await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    const h = { authorization: `Bearer ${clavePortal}`, 'x-portal-user': r.owner.id };
    const v = await call('GET', `/api/portal/accounts/${r.ws.id}/recomendaciones`, h);
    expect(v.json).toMatchObject({ disponible: true, codigo: codigoDeCuenta(r.ws.id), descuentoCents: 2000, utilizados: [] });
    expect(v.json.pendiente.obtenidoEn).toBeGreaterThan(0);
    for (const secreto of [q.customer_name, q.email, q.number, q.id]) expect(JSON.stringify(v.json)).not.toContain(secreto);
    const otra = recomendador();
    expect([403, 404]).toContain((await call('GET', `/api/portal/accounts/${otra.ws.id}/recomendaciones`, h)).status);
    expect((await call('GET', '/api/portal/ping', { authorization: h.authorization })).json.features.recomendaciones).toMatchObject({ activo: true, descuentoCents: 2000, condiciones: '1.0' });
    // Apagado después de haberse activado: la web mantiene condiciones y privacidad.
    guardarAjustesRecomendaciones({ activo: false });
    expect((await call('GET', '/api/portal/ping', { authorization: h.authorization })).json.features.recomendaciones).toMatchObject({ activo: false, condiciones: '1.0' });
    guardarAjustesRecomendaciones({ activo: true });
  });

  it('al suprimir al recomendado se borra la relación y el premio concedido se respeta', async () => {
    const r = recomendador();
    const q = await contratar({ codigo: codigoDeCuenta(r.ws.id) });
    suprimirRecomendaciones(q.workspace_id!);
    expect(rec(q)).toBeNull();
    expect(negocioAll('SELECT * FROM recomendaciones WHERE workspace_id = ?', r.ws.id)).toMatchObject([{ quote_id: null, estado: 'concedida' }]);
    suprimirRecomendaciones(r.ws.id);
    expect(negocioAll('SELECT * FROM recomendaciones WHERE workspace_id = ?', r.ws.id)).toHaveLength(0);
    expect(negocioGet('SELECT * FROM recomendaciones_codigos WHERE workspace_id = ?', r.ws.id)).toBeUndefined();
  });

  it('una recomendación que no sale adelante se borra a los 90 días', async () => {
    const r = recomendador();
    const q = await presupuesto({ codigo: codigoDeCuenta(r.ws.id) });
    negocioRun("UPDATE quotes SET status = 'expired', updated_at = ? WHERE id = ?", Date.now() - 91 * DIA, q.id);
    expect(vincularRecomendacion(q.id, codigoDeCuenta(r.ws.id))).not.toBeNull();
    recomendacionesTick();
    expect(rec(q)).toBeNull();
  });
});

describe('importe según la web y descuento de invitación', () => {
  beforeEach(() => {
    escalado();
  });

  const aceptar = (id: string, taxId: string, version = getQuote(id)!.version) =>
    acceptQuote(getQuote(id)!, {
      version, name: 'Ana García', taxId, companyName: 'Negocio SL', address: 'Calle Mayor 2, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL,
    } as never, publico);
  const factura = (id: string) => getInvoice(getQuote(id)!.deposit_invoice_id!)!;
  const conceptos = (q: QuoteRow) => portalQuoteView(getQuote(q.id)!).lines.map((l) => [l.label, l.amountCents]);
  const enlace = (q: QuoteRow) => quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1];
  const escribir = (q: QuoteRow, codigo: string) => call('POST', `/api/portal/quotes/by-token/${enlace(q)}/codigo`, { authorization: `Bearer ${clavePortal}` }, { codigo });

  it('quien invita gana según la web contratada', async () => {
    const r = recomendador();
    const codigo = codigoDeCuenta(r.ws.id);
    await contratar({ codigo });
    await contratar({ codigo, producto: esencial.id });
    await contratar({ codigo, producto: profesional.id });
    expect(saldos(r.ws.id).map((s) => s.resto)).toEqual([1500, 2000, 2500]);
    // Una renovación de 39 € gasta los dos primeros y 4 del tercero, y deja 1 € por cobrar.
    expect(ciclo(r.ws.id)!.subtotal_cents).toBe(100);
    expect(saldo(r.ws.id)).toBe(6000 - 3800);
  });

  it('el negocio invitado lo ve en su presupuesto y lo paga descontado', async () => {
    const r = recomendador();
    const q = await presupuesto({ codigo: codigoDeCuenta(r.ws.id) });
    await sendQuote(q, { sendEmail: false }, 'pruebas');
    expect(conceptos(q)).toEqual([['Web', 12000], ['Descuento de invitación', -1500]]);
    expect(portalQuoteView(getQuote(q.id)!).invitacion).toEqual({ admite: false, ofertaCents: 0, descuentoCents: 1500 });
    aceptar(q.id, dni(20_001));
    expect(factura(q.id).subtotal_cents).toBe(10500);
    expect(lineas(factura(q.id)).find((l) => l.invitacionId)?.amountCents).toBe(-1500);
  });

  it('con anticipo va entero en el primer pago, y el resto no lo repite', async () => {
    const r = recomendador();
    const q = await presupuesto({ codigo: codigoDeCuenta(r.ws.id), depositPct: 50 });
    await sendQuote(q, { sendEmail: false }, 'pruebas');
    aceptar(q.id, dni(20_002));
    const anticipo = factura(q.id);
    expect(anticipo.subtotal_cents).toBe(6000 - 1500);
    issueInvoice(anticipo.id);
    markIssuedInvoicePaid(anticipo.id);
    const resto = getInvoice((await call('POST', `/api/quotes/${q.id}/balance-invoice`, token)).json.invoiceId)!;
    expect(resto.subtotal_cents).toBe(6000);
  });

  it('quien ya era cliente lo pierde al dar su NIF, y acepta la versión nueva', async () => {
    const r = recomendador();
    const antiguo = createWorkspaceRow(`Antiguo ${++n}`, { billing_day: 1 });
    updateWorkspace(antiguo.id, { billing_tax_id: dni(20_003) });
    const f = createInvoice({ workspace_id: antiguo.id, period_start: 1, period_end: 1, status: 'paid', currency: 'EUR', subtotal_cents: 100, tax_cents: 21, tax_rate: 21, total_cents: 121, lines: '[]' } as never);
    negocioRun('UPDATE workspace_invoices SET paid_at = ? WHERE id = ?', Date.now() - 30 * DIA, f.id);
    const q = await presupuesto({ codigo: codigoDeCuenta(r.ws.id) });
    await sendQuote(q, { sendEmail: false }, 'pruebas');
    expect(() => aceptar(q.id, dni(20_003), 1)).toThrow(/negocios nuevos/);
    expect(getQuote(q.id)!.version).toBe(2);
    expect(conceptos(q)).toEqual([['Web', 12000]]);
    aceptar(q.id, dni(20_003), 2);
    expect(factura(q.id).subtotal_cents).toBe(12000);
  });

  it('un negocio con dos presupuestos abiertos recibe el descuento una sola vez', async () => {
    const r = recomendador();
    const codigo = codigoDeCuenta(r.ws.id);
    const uno = await presupuesto({ codigo });
    const otro = await presupuesto({ codigo });
    await sendQuote(uno, { sendEmail: false }, 'pruebas');
    await sendQuote(otro, { sendEmail: false }, 'pruebas');
    aceptar(uno.id, dni(20_004));
    expect(() => aceptar(otro.id, dni(20_004), 1)).toThrow(/negocios nuevos/);
    expect(conceptos(otro)).toEqual([['Web', 12000]]);
    aceptar(otro.id, dni(20_004), 2);
    expect(factura(otro.id).subtotal_cents).toBe(12000);
    expect(factura(uno.id).subtotal_cents).toBe(10500);
  });

  it('el código se puede escribir en el propio presupuesto, antes de aceptar', async () => {
    const r = recomendador();
    const q = await presupuesto({});
    await sendQuote(q, { sendEmail: false }, 'pruebas');
    expect(portalQuoteView(getQuote(q.id)!).invitacion).toEqual({ admite: true, ofertaCents: 1500, descuentoCents: 0 });
    expect((await escribir(q, 'ZZZZZZZZ')).json).toMatchObject({ aplicado: false });
    const ok = await escribir(q, codigoDeCuenta(r.ws.id).toLowerCase());
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ aplicado: true, quote: { version: 2, invitacion: { admite: false, descuentoCents: 1500 } } });
    expect(rec(q)?.workspace_id).toBe(r.ws.id);
    expect((await escribir(q, codigoDeCuenta(recomendador().ws.id))).json.aplicado).toBe(false);
  });

  it('el propio código no da descuento', async () => {
    const r = recomendador();
    const q = await presupuesto({ email: r.owner.email });
    await sendQuote(q, { sendEmail: false }, 'pruebas');
    expect((await escribir(q, codigoDeCuenta(r.ws.id))).json.aplicado).toBe(false);
    expect(rec(q)).toBeNull();
  });

  it('se cuentan las visitas al enlace, y se publican los importes por web', async () => {
    const r = recomendador();
    const portal = { authorization: `Bearer ${clavePortal}` };
    const visita = (codigo: string) => call('POST', '/api/portal/recomendaciones/visita', portal, { codigo });
    await visita(codigoDeCuenta(r.ws.id));
    await visita(codigoDeCuenta(r.ws.id));
    await visita('ZZZZZZZZ');
    expect(vistaCliente(r.ws.id)).toMatchObject({
      visitas: 2, enCurso: 0, conseguidas: 0, saldoCents: 0, invitadoCents: 1500, descuentoCents: 2500,
      premios: [{ servicio: 'Web de una página', cents: 1500 }, { servicio: 'Web Esencial', cents: 2000 }, { servicio: 'Web Profesional', cents: 2500 }],
    });
    expect((await call('GET', '/api/portal/ping', portal)).json.features.recomendaciones).toMatchObject({ condiciones: '2.0', descuentoCents: 2500, invitadoCents: 1500 });
  });

  it('la ficha del cliente enseña su código, lo acumulado y sus invitaciones', async () => {
    const r = recomendador();
    await contratar({ codigo: codigoDeCuenta(r.ws.id), producto: esencial.id });
    await presupuesto({ codigo: codigoDeCuenta(r.ws.id) });
    const v = await call('GET', `/api/workspaces/${r.ws.id}/recomendaciones`, token);
    expect(v.status).toBe(200);
    expect(v.json).toMatchObject({ enMarcha: true, cliente: { codigo: codigoDeCuenta(r.ws.id), saldoCents: 2000, enCurso: 1, conseguidas: 1 } });
    expect(v.json.invitaciones).toHaveLength(2);
    expect((await call('GET', '/api/workspaces/ws_inventado/recomendaciones', token)).status).toBe(404);
  });
});
