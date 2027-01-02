/**
 * Inicio «al cobrar»: con el modo por defecto, aceptar un presupuesto con pago
 * al aceptar no inicia nada; las cuotas y los servicios empiezan cuando se
 * registra el cobro (en la ficha del presupuesto o marcando pagada su factura),
 * una sola vez. Sin pago al aceptar no hay cobro que esperar. «Activar ya» de
 * «Lanzar cliente» inicia en el momento. Recordatorios de pago al cliente y el
 * caso en que el inicio falla tras el cobro.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ enviados: [] as { msg: Record<string, unknown> }[] }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: Record<string, unknown>, msg: Record<string, unknown>) => {
      smtp.enviados.push({ msg });
    },
  };
});

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, getBillingProfile, setBillingProfile, setSmtpSettings } from '../src/company';
import { closeDb, updateInvoice, createPlan, createUser, getInvoice, getWorkspace, initDb, insertApiToken, insertPortalKey, listAlerts, listSubscriptions, listWorkspaceAlerts, negocioAll, negocioRun, setSetting } from '../src/db';
import { generatePortalKey } from '../src/portalauth';
import { listProvisionJobs } from '../src/provision';
import { pedidosImpagadosTick } from '../src/pedidosimpagados';
import { dunningTick } from '../src/billingauto';
import { issueInvoice } from '../src/routes/billing';
import { getQuote, quotePublicUrl, quotesTick } from '../src/quotes';
import type { PlanRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { fijarFetchQontoParaPruebas, guardarClaveQonto } from '../src/qonto';
import { sincronizarQonto } from '../src/transferencias';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const DIA = 86_400_000;
let app: FastifyInstance;
let admin: Record<string, string>;
let portal: Record<string, string>;
let plan: PlanRow;
const prod: Record<string, string> = {};

async function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) {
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

let n = 0;
const correo = () => `cliente${++n}@cobro.test`;
const aceptar = (version: number) => ({ version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, Madrid', country: 'ES', acceptTerms: true as const, ...ACEPTA_LEGAL });

/** Líneas con un pago único (hay algo que cobrar al aceptar), una cuota y un plan que se activa. */
const lineasConPago = () => [
  { label: 'Diseño web', qty: 1, unitCents: 90000, period: 'once' },
  { label: 'Alojamiento Pro', qty: 1, unitCents: 2900, period: 'monthly', productId: prod.plan },
  { label: 'Mantenimiento', qty: 1, unitCents: 1500, period: 'monthly' },
];

/** Presupuesto creado y enviado por la API de administración. */
async function presupuesto(body: Record<string, unknown> = {}): Promise<Json> {
  let r = await call('POST', '/api/quotes', admin, { customerName: 'Cliente SL', title: 'Servicios', email: correo(), lines: lineasConPago(), ...body });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  r = await call('POST', `/api/quotes/${r.json.quote.id}/send`, admin, { sendEmail: false });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.quote;
}

/** El cliente acepta desde su enlace (la ruta real del Área de clientes). */
async function aceptarPorEnlace(q: Json): Promise<Json> {
  const token = quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1];
  const r = await call('POST', `/api/portal/quotes/by-token/${token}/accept`, portal, aceptar(q.version));
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json;
}

const detalle = async (id: string): Promise<Json> => (await call('GET', `/api/quotes/${id}`, admin)).json.quote;
const eventos = (id: string, type: string) => negocioAll<{ actor: string; message: string | null }>('SELECT actor, message FROM quote_events WHERE quote_id = ? AND type = ? ORDER BY ts', id, type);

function iniciado(id: string): { subs: number; jobs: number; planId: string | null } {
  const ws = getWorkspace(getQuote(id)!.workspace_id!)!;
  return { subs: listSubscriptions(ws.id).length, jobs: listProvisionJobs({ quoteId: id }).length, planId: ws.plan_id };
}

beforeAll(async () => {
  initDb();
  configurarLegal();
  const adminUser = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: adminUser.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${secret}` };
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', currency: 'EUR', vatRate: 21 });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  plan = createPlan('Pro', {
    price_cents: 0,
    currency: 'EUR',
    interval: 'monthly',
    cpu_cores: 2,
    memory_mb: 2048,
    disk_mb: 20480,
    max_projects: 5,
    max_services: 10,
    max_members: 3,
    modules: '[]',
    is_default: 0,
    archived: 0,
    discount_pct: 0,
  });
  const key = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(key), prefix: key.slice(0, 12), created_by: null });
  portal = { authorization: `Bearer ${key}` };
  app = buildApp();
  await app.ready();
  const alta = async (body: Record<string, unknown>) => {
    const r = await call('POST', '/api/products', admin, { priceCents: 1000, ...body });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return r.json.product.id as string;
  };
  prod.plan = await alta({ name: 'Alojamiento Pro', billingModel: 'subscription', interval: 'monthly', priceCents: 2900, provision: { kind: 'hosting_plan', planId: plan.id } });
  prod.web = await alta({ name: 'Diseño web', priceCents: 90000 });
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('por defecto, las cuotas y los servicios empiezan al cobrar', () => {
  let q: Json;

  it('los ajustes nacen con «al cobrar» y recordatorio de pago a los 3 días', async () => {
    const r = await call('GET', '/api/quotes/settings', admin);
    expect(r.json).toMatchObject({ defaultStart: 'on_payment', paymentReminderDays: 3 });
  });

  it('un presupuesto nuevo toma el inicio de los ajustes', async () => {
    q = await presupuesto();
    expect(q.recurringStart).toBe('on_payment');
    expect(q.awaitingPayment).toBe(false); // todavía no está aceptado
  });

  it('aceptar no inicia nada: ni plan, ni cuotas, ni servicios', async () => {
    const r = await aceptarPorEnlace(q);
    expect(r.quote.status).toBe('accepted');
    expect(r.quote.awaitingPayment).toBe(true);
    expect(JSON.stringify(r)).not.toContain('recurringActivatedAt');
    expect(iniciado(q.id)).toEqual({ subs: 0, jobs: 0, planId: null });
    const d = await detalle(q.id);
    expect(d).toMatchObject({ awaitingPayment: true, recurringActivatedAt: null, paidAt: null });
    const lista = await call('GET', '/api/quotes?status=accepted', admin);
    expect(lista.json.quotes.find((x: Json) => x.id === q.id).awaitingPayment).toBe(true);
    // La factura del pago al aceptar sí existe (en borrador, por defecto).
    expect(getInvoice(d.depositInvoiceId)!.status).toBe('draft');
  });

  it('el tick no inicia nada mientras no conste el cobro', async () => {
    await quotesTick(Date.now() + DIA);
    expect(iniciado(q.id)).toEqual({ subs: 0, jobs: 0, planId: null });
  });

  it('registrar el cobro inicia las cuotas y los servicios, una sola vez', async () => {
    const r = await call('POST', `/api/quotes/${q.id}/paid`, admin);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.quote.paidAt).toBeTruthy();
    expect(r.json.quote.recurringActivatedAt).toBeTruthy();
    expect(r.json.quote.awaitingPayment).toBe(false);
    expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
    expect(eventos(q.id, 'paid')).toHaveLength(1);
    expect(eventos(q.id, 'paid')[0].actor).not.toBe('sistema');
    expect(eventos(q.id, 'recurring_activated')).toHaveLength(1);

    const otra = await call('POST', `/api/quotes/${q.id}/paid`, admin);
    expect(otra.status).toBe(200);
    await quotesTick();
    expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
    expect(eventos(q.id, 'paid')).toHaveLength(1);
    expect(eventos(q.id, 'recurring_activated')).toHaveLength(1);
  });

  it('el cliente ve que su presupuesto ya no espera el pago', async () => {
    const token = quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1];
    const r = await call('GET', `/api/portal/quotes/by-token/${token}`, portal);
    expect(r.status).toBe(200);
    expect(r.json.quote.awaitingPayment).toBe(false);
    // El cliente nunca ve la instantánea de lo que se activa.
    expect(JSON.stringify(r.json)).not.toContain('provision');
  });
});

describe('la factura cobrada en Contabilidad también inicia', () => {
  it('borrador marcado como pagado: el presupuesto queda cobrado y empieza', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    const d = await detalle(q.id);
    expect(iniciado(q.id).subs).toBe(0);
    const r = await call('PATCH', `/api/invoices/${d.depositInvoiceId}`, admin, { status: 'paid', paymentMethod: 'bank_transfer' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(getInvoice(d.depositInvoiceId)!.status).toBe('paid');
    const tras = await detalle(q.id);
    expect(tras.paidAt).toBeTruthy();
    expect(tras.recurringActivatedAt).toBeTruthy();
    expect(tras.awaitingPayment).toBe(false);
    expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
    expect(eventos(q.id, 'paid')).toEqual([{ actor: 'sistema', message: 'Factura cobrada' }]);
  });

  it('factura emitida al aceptar y cobrada después: igual, y sin duplicar al registrar el cobro', async () => {
    const antes = (await call('GET', '/api/quotes/settings', admin)).json;
    expect((await call('PUT', '/api/quotes/settings', admin, { ...antes, onAccept: 'issue' })).status).toBe(200);
    try {
      const q = await presupuesto();
      await aceptarPorEnlace(q);
      const d = await detalle(q.id);
      expect(getInvoice(d.depositInvoiceId)!.status).toBe('issued');
      expect(iniciado(q.id).subs).toBe(0);
      const r = await call('PATCH', `/api/invoices/${d.depositInvoiceId}`, admin, { status: 'paid', paymentMethod: 'bank_transfer' });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
      const p = await call('POST', `/api/quotes/${q.id}/paid`, admin);
      expect(p.status).toBe(200);
      expect(iniciado(q.id).subs).toBe(2);
      expect(eventos(q.id, 'paid')).toHaveLength(1);
    } finally {
      await call('PUT', '/api/quotes/settings', admin, antes);
    }
  });

  it('la factura dice de qué presupuesto sale y cuándo se ha enviado al cliente', async () => {
    const antes = (await call('GET', '/api/quotes/settings', admin)).json;
    await call('PUT', '/api/quotes/settings', admin, { ...antes, onAccept: 'issue' });
    try {
      const q = await presupuesto();
      await aceptarPorEnlace(q);
      const d = await detalle(q.id);
      const numero = getQuote(q.id)!.number;
      const enLista = async () => {
        const l = await call('GET', '/api/accounting/invoices', admin);
        expect(l.status).toBe(200);
        return (l.json.invoices as Record<string, unknown>[]).find((i) => i.id === d.depositInvoiceId)!;
      };
      const ws = getQuote(q.id)!.workspace_id!;
      const enFicha = async () => {
        const l = await call('GET', `/api/workspaces/${ws}/invoices`, admin);
        expect(l.status).toBe(200);
        return (l.json.invoices as Record<string, unknown>[]).find((i) => i.id === d.depositInvoiceId)!;
      };
      expect(await enLista()).toMatchObject({ quote_id: q.id, quote_number: numero });
      expect((await enFicha()).quote).toEqual({ id: q.id, number: numero });
      // Sin correo configurado el envío falla y no se anota nada.
      expect((await enLista()).emailed_at).toBeNull();
      expect((await call('POST', `/api/invoices/${d.depositInvoiceId}/email`, admin)).status).toBe(502);
      expect((await enLista()).emailed_at).toBeNull();
      // Con correo, el envío a mano queda anotado en la lista y en la ficha.
      setSmtpSettings({ host: 'smtp.test', from: 'avisos@nubimio.test' });
      try {
        const t0 = Date.now();
        const r = await call('POST', `/api/invoices/${d.depositInvoiceId}/email`, admin);
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        const tras = (await enLista()).emailed_at as number;
        expect(tras).toBeGreaterThanOrEqual(t0);
        expect((await enFicha()).emailed_at).toBe(tras);
        // La factura va con la plantilla de marca, de usted y sin la razón social ni el NIF del titular.
        const factura = smtp.enviados.filter((e) => String(e.msg.subject).startsWith('Factura ')).at(-1)!.msg;
        const cuerpo = `${String(factura.subject)}\n${String(factura.text)}\n${String(factura.html)}`;
        expect(String(factura.subject)).toMatch(/^Factura \S+ · /);
        expect(String(factura.text)).toContain('Te adjuntamos la factura en PDF.');
        expect(String(factura.text)).toContain('IBAN: ES0000000000000000000000');
        // La razón social solo sale como titular de la cuenta, junto al IBAN; el NIF, nunca.
        expect(String(factura.text)).toContain('Titular de la cuenta: Nubimio SL');
        expect(String(factura.text).split('Nubimio SL').length - 1).toBe(1);
        expect(String(factura.text)).toContain('Concepto: ' + String(factura.subject).split(' ')[1].replace(/[^A-Za-z0-9]/g, ''));
        expect(cuerpo).not.toContain('B00000000');
        expect((factura.attachments as { filename: string }[]).some((a) => a.filename.endsWith('.pdf'))).toBe(true);
      } finally {
        setSmtpSettings({ host: '', from: '' });
      }
      // Una factura que no nace de un presupuesto no enlaza ninguno.
      const otras = (await call('GET', '/api/accounting/invoices', admin)).json.invoices as Record<string, unknown>[];
      for (const i of otras.filter((x) => x.quote_id === null)) expect(i.quote_number).toBeNull();
    } finally {
      await call('PUT', '/api/quotes/settings', admin, antes);
    }
  });

  it('registrar el cobro en el presupuesto paga la factura emitida sin anotar dos cobros', async () => {
    const antes = (await call('GET', '/api/quotes/settings', admin)).json;
    await call('PUT', '/api/quotes/settings', admin, { ...antes, onAccept: 'issue' });
    try {
      const q = await presupuesto();
      await aceptarPorEnlace(q);
      const d = await detalle(q.id);
      const p = await call('POST', `/api/quotes/${q.id}/paid`, admin);
      expect(p.status).toBe(200);
      expect(getInvoice(d.depositInvoiceId)!.status).toBe('paid');
      expect(eventos(q.id, 'paid')).toHaveLength(1);
      expect(eventos(q.id, 'paid')[0].actor).not.toBe('sistema');
      expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
    } finally {
      await call('PUT', '/api/quotes/settings', admin, antes);
    }
  });

  it('una factura que no es de un presupuesto no inicia nada ajeno', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    const wsId = getQuote(q.id)!.workspace_id!;
    const f = await call('POST', `/api/workspaces/${wsId}/invoices`, admin, { lines: [{ label: 'Horas sueltas', qty: 1, unitCents: 5000 }] });
    expect(f.status, JSON.stringify(f.json)).toBeLessThan(300);
    const id = f.json.invoice?.id ?? f.json.id;
    const r = await call('PATCH', `/api/invoices/${id}`, admin, { status: 'paid', paymentMethod: 'bank_transfer' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(iniciado(q.id).subs).toBe(0);
    expect((await detalle(q.id)).awaitingPayment).toBe(true);
  });
});

describe('cuándo no hay cobro que esperar', () => {
  it('solo cuotas: empieza al aceptar', async () => {
    const q = await presupuesto({ lines: [{ label: 'Alojamiento Pro', qty: 1, unitCents: 2900, period: 'monthly', productId: prod.plan }] });
    expect(q.recurringStart).toBe('on_payment');
    const r = await aceptarPorEnlace(q);
    expect(r.quote.awaitingPayment).toBe(false);
    expect(iniciado(q.id)).toEqual({ subs: 1, jobs: 1, planId: plan.id });
  });

  it('anticipo del 0 %: empieza al aceptar', async () => {
    const q = await presupuesto({ depositPct: 0 });
    await aceptarPorEnlace(q);
    expect((await detalle(q.id)).awaitingPayment).toBe(false);
    expect(iniciado(q.id).subs).toBe(2);
  });

  it('«al aceptar» elegido a mano: empieza al aceptar aunque haya pago pendiente', async () => {
    const q = await presupuesto({ recurringStart: 'on_accept' });
    await aceptarPorEnlace(q);
    const d = await detalle(q.id);
    expect(d).toMatchObject({ awaitingPayment: false, paidAt: null });
    expect(d.recurringActivatedAt).toBeTruthy();
    expect(iniciado(q.id).subs).toBe(2);
  });

  it('«manual»: ni al aceptar ni al cobrar; solo con el botón', async () => {
    const q = await presupuesto({ recurringStart: 'manual' });
    await aceptarPorEnlace(q);
    expect((await detalle(q.id)).awaitingPayment).toBe(false);
    await call('POST', `/api/quotes/${q.id}/paid`, admin);
    await quotesTick();
    expect(iniciado(q.id).subs).toBe(0);
    const a = await call('POST', `/api/quotes/${q.id}/activate-recurring`, admin, {});
    expect(a.json.activated).toBe(true);
    expect(iniciado(q.id).subs).toBe(2);
  });
});

describe('iniciar sin esperar al cobro', () => {
  it('la administración puede iniciarlo antes; el cobro posterior no duplica', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    const a = await call('POST', `/api/quotes/${q.id}/activate-recurring`, admin, {});
    expect(a.status).toBe(200);
    expect(a.json.activated).toBe(true);
    expect(a.json.quote.awaitingPayment).toBe(false);
    expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
    const p = await call('POST', `/api/quotes/${q.id}/paid`, admin);
    expect(p.json.quote.paidAt).toBeTruthy();
    expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
    expect(eventos(q.id, 'recurring_activated')).toHaveLength(1);
  });
});

describe('«Lanzar cliente»', () => {
  it('las opciones traen el inicio por defecto', async () => {
    const r = await call('GET', '/api/launch/options', admin);
    expect(r.status).toBe(200);
    expect(r.json.quoteDefaults.recurringStart).toBe('on_payment');
  });

  it('borrador: nace «al cobrar»', async () => {
    const r = await call('POST', '/api/launch', admin, { customer: { name: 'Borrador SL', email: correo() }, items: [{ productId: prod.web, qty: 1 }, { productId: prod.plan, qty: 1 }], mode: 'draft' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.quote.recurringStart).toBe('on_payment');
  });

  it('«Activar ya» inicia en el momento, sin esperar al cobro', async () => {
    const r = await call('POST', '/api/launch', admin, {
      customer: { name: 'Ya SL', email: correo(), taxId: 'B12345674', address: 'Calle Mayor 1, Madrid' },
      items: [{ productId: prod.web, qty: 1 }, { productId: prod.plan, qty: 1 }],
      mode: 'activate',
      acceptedBy: 'Ana García',
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.accepted).toBe(true);
    expect(r.json.quote.recurringStart).toBe('on_accept');
    expect(r.json.quote.recurringActivatedAt).toBeTruthy();
    expect(r.json.quote.awaitingPayment).toBe(false);
    expect(iniciado(r.json.quote.id)).toEqual({ subs: 1, jobs: 1, planId: plan.id });
  });

  it('«Activar ya» con inicio manual respeta el manual', async () => {
    const r = await call('POST', '/api/launch', admin, {
      customer: { name: 'Manual SL', email: correo(), taxId: 'B12345674', address: 'Calle Mayor 1, Madrid' },
      items: [{ productId: prod.web, qty: 1 }, { productId: prod.plan, qty: 1 }],
      mode: 'activate',
      recurringStart: 'manual',
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.quote.recurringStart).toBe('manual');
    expect(r.json.quote.recurringActivatedAt).toBeNull();
    expect(iniciado(r.json.quote.id).subs).toBe(0);
  });
});

describe('ajustes', () => {
  it('se guardan el inicio por defecto y los días del recordatorio, y se validan', async () => {
    const antes = (await call('GET', '/api/quotes/settings', admin)).json;
    try {
      let r = await call('PUT', '/api/quotes/settings', admin, { ...antes, defaultStart: 'on_accept', paymentReminderDays: 5 });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json).toMatchObject({ defaultStart: 'on_accept', paymentReminderDays: 5 });
      const q = await presupuesto();
      expect(q.recurringStart).toBe('on_accept');
      r = await call('PUT', '/api/quotes/settings', admin, { ...antes, defaultStart: 'nunca' });
      expect(r.status).toBe(400);
      r = await call('PUT', '/api/quotes/settings', admin, { ...antes, paymentReminderDays: 61 });
      expect(r.status).toBe(400);
    } finally {
      const r = await call('PUT', '/api/quotes/settings', admin, antes);
      expect(r.json.defaultStart).toBe('on_payment');
    }
  });
});

describe('recordatorio de pago al cliente', () => {
  const recordatorios = (id: string) => eventos(id, 'payment_reminder').length;
  const enviadosA = (email: string) => smtp.enviados.filter((e) => e.msg.to === email && String(e.msg.subject).startsWith('Pago pendiente'));

  beforeAll(() => {
    setSmtpSettings({ host: 'smtp.test', from: 'avisos@nubimio.test' });
  });
  afterAll(() => {
    setSmtpSettings({ host: '', from: '' });
  });

  it('uno a los 3 días, otro a la semana y ninguno más', async () => {
    const email = correo();
    const q = await presupuesto({ email });
    await aceptarPorEnlace(q);
    const t0 = getQuote(q.id)!.accepted_at!;
    await quotesTick(t0 + 2 * DIA);
    expect(recordatorios(q.id)).toBe(0);
    await quotesTick(t0 + 3 * DIA + 1000);
    expect(recordatorios(q.id)).toBe(1);
    const [m] = enviadosA(email);
    expect(String(m.msg.text)).toContain('Los servicios comienzan al recibir el pago inicial.');
    expect(String(m.msg.text)).toContain('ES0000000000000000000000');
    expect(String(m.msg.text)).toContain(q.number);
    await quotesTick(t0 + 4 * DIA);
    expect(recordatorios(q.id)).toBe(1);
    await quotesTick(t0 + 10 * DIA + 2000);
    expect(recordatorios(q.id)).toBe(2);
    await quotesTick(t0 + 30 * DIA);
    await quotesTick(t0 + 60 * DIA);
    expect(recordatorios(q.id)).toBe(2);
    expect(enviadosA(email)).toHaveLength(2);
    // Recordar no cobra ni inicia nada.
    expect(iniciado(q.id).subs).toBe(0);
  });

  it('no se recuerda si el cliente ya avisó de la transferencia, ni si ya está cobrado', async () => {
    const avisa = await presupuesto();
    await aceptarPorEnlace(avisa);
    const token = quotePublicUrl(getQuote(avisa.id)!)!.split('/presupuesto/')[1];
    const aviso = await call('POST', `/api/portal/quotes/by-token/${token}/transfer-notice`, portal, {});
    expect(aviso.status, JSON.stringify(aviso.json)).toBe(200);
    const cobrado = await presupuesto();
    await aceptarPorEnlace(cobrado);
    await call('POST', `/api/quotes/${cobrado.id}/paid`, admin);
    await quotesTick(Date.now() + 5 * DIA);
    expect(recordatorios(avisa.id)).toBe(0);
    expect(recordatorios(cobrado.id)).toBe(0);
  });

  it('con 0 días no se recuerda; sin IBAN, tampoco', async () => {
    const antes = (await call('GET', '/api/quotes/settings', admin)).json;
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    await call('PUT', '/api/quotes/settings', admin, { ...antes, paymentReminderDays: 0 });
    await quotesTick(Date.now() + 5 * DIA);
    expect(recordatorios(q.id)).toBe(0);
    await call('PUT', '/api/quotes/settings', admin, antes);
    const perfil = getBillingProfile();
    setBillingProfile({ ...perfil, iban: '' });
    try {
      await quotesTick(Date.now() + 5 * DIA);
      expect(recordatorios(q.id)).toBe(0);
    } finally {
      setBillingProfile(perfil);
    }
    await quotesTick(Date.now() + 5 * DIA);
    expect(recordatorios(q.id)).toBe(1);
  });

  it('sin nada que cobrar al aceptar no se recuerda nunca', async () => {
    const q = await presupuesto({ lines: [{ label: 'Mantenimiento', qty: 1, unitCents: 1500, period: 'monthly' }] });
    await aceptarPorEnlace(q);
    await quotesTick(Date.now() + 5 * DIA);
    expect(recordatorios(q.id)).toBe(0);
    expect(getQuote(q.id)!.payment_reminders).toBe(2);
  });
});

describe('pedidos aceptados sin pagar', () => {
  const alertas = (id: string, tipo: string) => listWorkspaceAlerts(getQuote(id)!.workspace_id!, false).filter((a) => a.type === tipo);

  it('a los 30 días se cancela, sin activar nada, sin tocar la factura y con aviso a la administración', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    const inv = issueInvoice(getQuote(q.id)!.deposit_invoice_id!)!;
    const correos = smtp.enviados.length;
    const t0 = getQuote(q.id)!.accepted_at!;
    pedidosImpagadosTick(t0 + 30 * DIA - 1);
    expect(getQuote(q.id)!.status).toBe('accepted');
    pedidosImpagadosTick(t0 + 30 * DIA);
    pedidosImpagadosTick(t0 + 31 * DIA);
    expect(getQuote(q.id)!.status).toBe('cancelled');
    expect(eventos(q.id, 'cancelled')).toHaveLength(1);
    expect(iniciado(q.id)).toMatchObject({ subs: 0, jobs: 0 });
    expect(getInvoice(inv.id)!.status).toBe('issued');
    const [a] = alertas(q.id, 'quote_unpaid_cancelled');
    expect(a.explanation).toContain(inv.number!);
    expect(smtp.enviados.length).toBe(correos);

    // La factura del pedido cancelado no abre un impago, y si se cobra se avisa.
    updateInvoice(inv.id, { due_at: t0 });
    dunningTick(t0 + 60 * DIA);
    expect(getWorkspace(getQuote(q.id)!.workspace_id!)!.dunning_stage).toBe(0);
    const r = await call('PATCH', `/api/invoices/${inv.id}`, admin, { status: 'paid' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(iniciado(q.id).subs).toBe(0);
    expect(alertas(q.id, 'quote_paid_after_cancel')).toHaveLength(1);
  });

  it('un pedido sin empezar no entra en impago: no hay servicios que suspender', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    const inv = issueInvoice(getQuote(q.id)!.deposit_invoice_id!)!;
    const wsId = getQuote(q.id)!.workspace_id!;
    updateInvoice(inv.id, { due_at: Date.now() - 20 * DIA });
    dunningTick(Date.now());
    expect(getWorkspace(wsId)!.dunning_stage).toBe(0);
    // Con los servicios en marcha, la misma factura sí cuenta.
    negocioRun('UPDATE quotes SET recurring_activated_at = ? WHERE id = ?', Date.now(), q.id);
    dunningTick(Date.now());
    expect(getWorkspace(wsId)!.dunning_stage).toBe(1);
  });

  it('un pedido a medida (inicio manual) sin entregar no avisa ni corta; entregado, sí', async () => {
    const q = await presupuesto({ recurringStart: 'manual' });
    await aceptarPorEnlace(q);
    const inv = issueInvoice(getQuote(q.id)!.deposit_invoice_id!)!;
    const wsId = getQuote(q.id)!.workspace_id!;
    updateInvoice(inv.id, { due_at: Date.now() - 20 * DIA });
    dunningTick(Date.now());
    expect(getWorkspace(wsId)!.dunning_stage).toBe(0);
    const a = await call('POST', `/api/quotes/${q.id}/activate-recurring`, admin, {});
    expect(a.status, JSON.stringify(a.json)).toBe(200);
    dunningTick(Date.now());
    expect(getWorkspace(wsId)!.dunning_stage).toBe(1);
  });

  it('el abono de un pedido sin empezar no tapa otra deuda vencida de la cuenta', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    const inv = issueInvoice(getQuote(q.id)!.deposit_invoice_id!)!;
    const wsId = getQuote(q.id)!.workspace_id!;
    const abono = await call('POST', `/api/invoices/${inv.id}/rectify`, admin, { reason: 'Pedido cancelado' });
    expect(abono.status, JSON.stringify(abono.json)).toBeLessThan(300);
    const idAbono = abono.json.invoice.id as string;
    issueInvoice(idAbono);
    expect(getInvoice(idAbono)!.total_cents).toBe(-inv.total_cents);
    const otra = await call('POST', `/api/workspaces/${wsId}/invoices`, admin, {
      lines: [{ label: 'Servicio', qty: 1, unitCents: 1000 }],
      taxRate: 0,
      periodStart: Date.now() - 60 * DIA,
      periodEnd: Date.now() - 30 * DIA,
    });
    expect(otra.status, JSON.stringify(otra.json)).toBe(201);
    issueInvoice(otra.json.invoice.id);
    updateInvoice(otra.json.invoice.id, { due_at: Date.now() - 20 * DIA });
    dunningTick(Date.now());
    expect(getWorkspace(wsId)!.dunning_stage).toBe(1);
  });

  it('no se cancela nada mientras no se lee el banco, y sigue solo cuando vuelve a leerse', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    const ahora = getQuote(q.id)!.accepted_at! + 31 * DIA;
    const retenidos = () => listAlerts({ limit: 200 }).filter((a) => a.type === 'quote_unpaid_held' && !a.resolved_at);
    try {
      setSetting('qontoLogin', 'org-1');
      setSetting('qontoBankAccountId', 'cta-1');
      pedidosImpagadosTick(ahora); // conectado y nunca leído
      setSetting('qontoUltimaLectura', String(ahora - 25 * 3_600_000));
      pedidosImpagadosTick(ahora);
      expect(getQuote(q.id)!.status).toBe('accepted');
      expect(retenidos()).toHaveLength(1);
      // Leído hace poco, pero antes de arrancar: pudo pagar con el servidor parado.
      setSetting('qontoUltimaLectura', String(ahora - 600_000));
      pedidosImpagadosTick(ahora);
      expect(getQuote(q.id)!.status).toBe('accepted');
      expect(retenidos()).toHaveLength(0);
      guardarClaveQonto('clave-secreta-qonto');
      fijarFetchQontoParaPruebas(async () => new Response(JSON.stringify({ transactions: [], meta: { next_page: null } }), { status: 200, headers: { 'content-type': 'application/json' } }));
      vi.useFakeTimers({ toFake: ['Date'], now: ahora });
      expect((await sincronizarQonto()).error).toBeNull();
      pedidosImpagadosTick(ahora);
      expect(getQuote(q.id)!.status).toBe('cancelled');
    } finally {
      vi.useRealTimers();
      fijarFetchQontoParaPruebas(null);
      for (const k of ['qontoLogin', 'qontoSecretKey', 'qontoBankAccountId', 'qontoUltimaLectura']) setSetting(k, null);
    }
  });

  it('no se cancela lo cobrado, lo avisado, lo que empieza sin esperar al cobro ni lo que tiene dinero en camino', async () => {
    const nuevo = async (body = {}) => {
      const q = await presupuesto(body);
      await aceptarPorEnlace(q);
      return q.id as string;
    };
    const cobrado = await nuevo();
    await call('POST', `/api/quotes/${cobrado}/paid`, admin);
    const avisado = await nuevo();
    negocioRun('UPDATE quotes SET transfer_notified_at = ? WHERE id = ?', Date.now(), avisado);
    const avisadaFactura = await nuevo();
    issueInvoice(getQuote(avisadaFactura)!.deposit_invoice_id!);
    negocioRun('UPDATE workspace_invoices SET transfer_notified_at = ? WHERE id = ?', Date.now(), getQuote(avisadaFactura)!.deposit_invoice_id);
    const alAceptar = await nuevo({ recurringStart: 'on_accept' });
    const descuadrado = await nuevo();
    negocioRun(
      `INSERT INTO qonto_ingresos (id, qonto_id, importe_cents, moneda, referencia, ordenante, resultado, procesado_en)
       VALUES ('qin_1', 'tx-1', 100, 'EUR', ?, 'Ana', 'importe_distinto', ?)`,
      `pago ${getQuote(descuadrado)!.number.toLowerCase().replace(/-/g, ' ')}`,
      Date.now() + 1000,
    );
    pedidosImpagadosTick(Date.now() + 40 * DIA);
    for (const id of [cobrado, avisado, avisadaFactura, alAceptar, descuadrado]) expect(getQuote(id)!.status, id).toBe('accepted');
  });

  it('con inicio manual y sin el primer pago, también se cancela; ya iniciado a mano, no', async () => {
    const sinPagar = await presupuesto({ recurringStart: 'manual' });
    await aceptarPorEnlace(sinPagar);
    const iniciadoAMano = await presupuesto({ recurringStart: 'manual' });
    await aceptarPorEnlace(iniciadoAMano);
    const a = await call('POST', `/api/quotes/${iniciadoAMano.id}/activate-recurring`, admin, {});
    expect(a.status, JSON.stringify(a.json)).toBe(200);
    pedidosImpagadosTick(Date.now() + 40 * DIA);
    expect(getQuote(sinPagar.id)!.status).toBe('cancelled');
    expect(getQuote(iniciadoAMano.id)!.status).toBe('accepted');
  });

  it('con 0 días no se cancela', async () => {
    const antes = (await call('GET', '/api/quotes/settings', admin)).json;
    expect(antes.cancelUnpaidDays).toBe(30);
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    await call('PUT', '/api/quotes/settings', admin, { ...antes, cancelUnpaidDays: 0 });
    pedidosImpagadosTick(Date.now() + 90 * DIA);
    expect(getQuote(q.id)!.status).toBe('accepted');
    await call('PUT', '/api/quotes/settings', admin, antes);
  });
});

describe('si el inicio falla tras el cobro', () => {
  it('el cobro queda registrado, se avisa una vez y se inicia a mano', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    const wsId = getQuote(q.id)!.workspace_id!;
    const perfil = getBillingProfile();
    // La cuenta pasa a facturar en otra moneda: las cuotas ya no se pueden crear.
    setBillingProfile({ ...perfil, currency: 'USD' });
    try {
      const p = await call('POST', `/api/quotes/${q.id}/paid`, admin);
      expect(p.status, JSON.stringify(p.json)).toBe(200);
      expect(p.json.quote.paidAt).toBeTruthy();
      expect(p.json.quote.recurringActivatedAt).toBeNull();
      // Ya no «espera el cobro»: está cobrado y toca iniciarlo a mano.
      expect(p.json.quote.awaitingPayment).toBe(false);
      expect(iniciado(q.id).subs).toBe(0);
      expect(eventos(q.id, 'start_failed')).toHaveLength(1);
      expect(eventos(q.id, 'start_failed')[0].message).toContain('USD');
      await quotesTick();
      await call('POST', `/api/quotes/${q.id}/paid`, admin);
      expect(eventos(q.id, 'start_failed')).toHaveLength(1);
      await vi.waitFor(() => expect(listWorkspaceAlerts(wsId).filter((a) => a.type === 'quote_start_failed')).toHaveLength(1));
    } finally {
      setBillingProfile(perfil);
    }
    // Arreglada la causa, el tick no lo reintenta solo: lo inicia la administración.
    await quotesTick();
    expect(iniciado(q.id).subs).toBe(0);
    const a = await call('POST', `/api/quotes/${q.id}/activate-recurring`, admin, {});
    expect(a.status, JSON.stringify(a.json)).toBe(200);
    expect(a.json.activated).toBe(true);
    expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
  });
});

describe('recuperación automática de un inicio fallido', () => {
  it('guarda el cobro y reintenta tras la espera sin duplicar cuotas ni trabajos', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    const wsId = getQuote(q.id)!.workspace_id!;
    // Falla la segunda escritura, no la primera: la transacción de inicio
    // tiene que devolver también la primera cuota y el producto provisional.
    negocioRun(`CREATE TRIGGER prueba_fallo_inicio BEFORE INSERT ON workspace_subscriptions
      WHEN NEW.workspace_id = '${wsId}' AND EXISTS (SELECT 1 FROM workspace_subscriptions WHERE workspace_id = NEW.workspace_id)
      BEGIN SELECT RAISE(ABORT, 'fallo temporal de prueba'); END`);
    let siguiente = 0;
    try {
      const r = await call('POST', `/api/quotes/${q.id}/paid`, admin);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const guardado = getQuote(q.id)!;
      expect(guardado.paid_at).toBeTruthy();
      expect(guardado.start_attempts).toBe(1);
      expect(guardado.start_blocked).toBe(0);
      siguiente = guardado.start_retry_at!;
      expect(siguiente).toBeGreaterThan(Date.now());
      expect(iniciado(q.id)).toEqual({ subs: 0, jobs: 0, planId: null });
      // Repetir el cobro o ejecutar una pasada antes de tiempo no adelanta el trabajo.
      await call('POST', `/api/quotes/${q.id}/paid`, admin);
      await quotesTick(siguiente - 1);
      expect(getQuote(q.id)!.start_attempts).toBe(1);
    } finally {
      negocioRun('DROP TRIGGER prueba_fallo_inicio');
    }
    await quotesTick(siguiente);
    expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
    expect(getQuote(q.id)).toMatchObject({ start_attempts: 0, start_retry_at: null, start_blocked: 0 });
    expect(eventos(q.id, 'start_failed')).toHaveLength(1);
    await quotesTick(siguiente + DIA);
    await call('POST', `/api/quotes/${q.id}/paid`, admin);
    expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
    expect(eventos(q.id, 'recurring_activated')).toHaveLength(1);
    expect(listWorkspaceAlerts(wsId).filter((a) => a.type === 'quote_start_failed' && a.resolved_at == null)).toHaveLength(0);
  });

  it('pone un límite al fallo persistente y permite resolverlo manualmente', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    const wsId = getQuote(q.id)!.workspace_id!;
    negocioRun(`CREATE TRIGGER prueba_fallo_inicio BEFORE INSERT ON workspace_subscriptions
      WHEN NEW.workspace_id = '${wsId}' BEGIN SELECT RAISE(ABORT, 'fallo persistente de prueba'); END`);
    try {
      expect((await call('POST', `/api/quotes/${q.id}/paid`, admin)).status).toBe(200);
      for (let intento = 1; intento <= 5; intento++) {
        const actual = getQuote(q.id)!;
        expect(actual.start_attempts).toBe(intento);
        expect(actual.start_retry_at).not.toBeNull();
        await quotesTick(actual.start_retry_at!);
      }
      expect(getQuote(q.id)).toMatchObject({ start_attempts: 6, start_retry_at: null, start_blocked: 1 });
      expect(eventos(q.id, 'start_blocked')).toHaveLength(1);
      expect(iniciado(q.id)).toEqual({ subs: 0, jobs: 0, planId: null });
    } finally {
      negocioRun('DROP TRIGGER prueba_fallo_inicio');
    }
    await quotesTick(Date.now() + DIA);
    expect(iniciado(q.id).subs).toBe(0);
    expect((await call('POST', `/api/quotes/${q.id}/activate-recurring`, admin, {})).json.activated).toBe(true);
    expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
  });
});

describe('reconciliación', () => {
  it('respeta la versión aceptada incluso si la fila de borrador dice otro modo de inicio', async () => {
    const automatico = await presupuesto();
    const manual = await presupuesto({ recurringStart: 'manual' });
    await aceptarPorEnlace(automatico);
    await aceptarPorEnlace(manual);
    negocioRun("UPDATE quotes SET paid_at = ?, recurring_start = 'manual' WHERE id = ?", Date.now(), automatico.id);
    negocioRun("UPDATE quotes SET paid_at = ?, recurring_start = 'on_payment' WHERE id = ?", Date.now(), manual.id);
    await quotesTick();
    expect(iniciado(automatico.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
    expect(iniciado(manual.id)).toEqual({ subs: 0, jobs: 0, planId: null });
    // Restaurar la fila artificial para las demás pruebas.
    negocioRun("UPDATE quotes SET recurring_start = 'manual' WHERE id = ?", manual.id);
  });

  it('recupera un cobro de factura de inicio manual sin activar cuotas', async () => {
    const q = await presupuesto({ recurringStart: 'manual' });
    await aceptarPorEnlace(q);
    const factura = getQuote(q.id)!.deposit_invoice_id!;
    // Simula un corte entre persistir el cobro y notificar al presupuesto.
    updateInvoice(factura, { status: 'paid', paid_at: Date.now() });
    expect(getQuote(q.id)!.paid_at).toBeNull();
    await quotesTick();
    expect(getQuote(q.id)!.paid_at).toBeTruthy();
    expect(iniciado(q.id)).toEqual({ subs: 0, jobs: 0, planId: null });
  });

  it('un lote grande de presupuestos no elegibles no bloquea la recuperación de uno cobrado', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    const actual = getQuote(q.id)!;
    const viejo = (actual.accepted_at ?? Date.now()) - DIA;
    // Simula pedidos históricos. Los impagados tienen una factura, los
    // manuales ya están cobrados y los de solo pago único no activan nada.
    // Los tres grupos deben quedar fuera del límite de 200.
    negocioRun(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 240)
      INSERT INTO quotes (id, number, status, workspace_id, customer_name, title, recurring_start, lines, accepted_at, paid_at, deposit_invoice_id, created_at, updated_at)
      SELECT 'prueba_lote_' || i, 'PRUEBA-LOTE-' || i, 'accepted', ?, 'Cliente ficticio', 'Prueba',
        CASE WHEN i % 3 = 0 THEN 'manual' ELSE 'on_payment' END,
        CASE WHEN i % 3 = 1 THEN '[]' ELSE ? END,
        ?, CASE WHEN i % 3 = 2 THEN NULL ELSE ? END,
        CASE WHEN i % 3 = 2 THEN ? ELSE NULL END, ?, ? FROM n`,
      actual.workspace_id, actual.lines, viejo, viejo, actual.deposit_invoice_id, viejo, viejo);
    try {
      negocioRun('UPDATE quotes SET paid_at = ? WHERE id = ?', Date.now(), q.id);
      await quotesTick();
      expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
      expect(negocioAll("SELECT id FROM quotes WHERE id LIKE 'prueba_lote_%' AND recurring_activated_at IS NOT NULL")).toHaveLength(0);
    } finally {
      negocioRun("DELETE FROM quotes WHERE id LIKE 'prueba_lote_%'");
    }
  });

  it('cobrado sin iniciar (reinicio entre el cobro y el inicio): el tick lo inicia', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    // Como si el proceso hubiera caído justo después de anotar el cobro.
    negocioRun('UPDATE quotes SET paid_at = ? WHERE id = ?', Date.now(), q.id);
    expect(iniciado(q.id).subs).toBe(0);
    await quotesTick();
    expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
    expect((await detalle(q.id)).recurringActivatedAt).toBeTruthy();
  });
});

describe('Integración: moneda incompatible no bloquea la recuperación de cobros válidos',()=>{
  it('más de 200 discrepancias no ocupan la cola; se anotan sin atribuir cobro',async()=>{
    const q=await presupuesto();await aceptarPorEnlace(q);
    const actual=getQuote(q.id)!;
    const viejo=(actual.accepted_at??Date.now())-DIA;
    updateInvoice(actual.deposit_invoice_id!,{status:'paid',paid_at:Date.now()});
    negocioRun(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<205)
      INSERT INTO workspace_invoices (id,workspace_id,period_start,period_end,status,currency,subtotal_cents,total_cents,paid_at,created_at)
      SELECT 'int_moneda_inv_'||i,?,i,i,'paid','USD',10,10,?,? FROM n`,actual.workspace_id,viejo,viejo);
    negocioRun(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<205)
      INSERT INTO quotes (id,number,status,workspace_id,customer_name,title,currency,recurring_start,lines,accepted_at,deposit_invoice_id,created_at,updated_at)
      SELECT 'int_moneda_quote_'||i,'PRUEBA-MONEDA-'||i,'accepted',?,'Ficticio','Prueba','EUR','on_payment',?,?,'int_moneda_inv_'||i,?,? FROM n`,actual.workspace_id,actual.lines,viejo,viejo,viejo);
    try{
      await quotesTick();
      expect(getQuote(q.id)?.paid_at).not.toBeNull();
      expect(iniciado(q.id)).toEqual({subs:2,jobs:1,planId:plan.id});
      expect(negocioAll("SELECT id FROM quotes WHERE id LIKE 'int_moneda_quote_%' AND (paid_at IS NOT NULL OR recurring_activated_at IS NOT NULL)")).toHaveLength(0);
      await quotesTick();
      const avisos=negocioAll("SELECT id FROM alerts WHERE type='quote_paid_invoice_mismatch' AND message LIKE '%PRUEBA-MONEDA-%' AND resolved_at IS NULL");
      expect(avisos).toHaveLength(205);
      await quotesTick();
      expect(negocioAll("SELECT id FROM alerts WHERE type='quote_paid_invoice_mismatch' AND message LIKE '%PRUEBA-MONEDA-%' AND resolved_at IS NULL")).toHaveLength(205);
    }finally{
      negocioRun("DELETE FROM quotes WHERE id LIKE 'int_moneda_quote_%'");
      negocioRun("DELETE FROM workspace_invoices WHERE id LIKE 'int_moneda_inv_%'");
    }
  });
});


describe('con el borrador de la factura del pago eliminado', () => {
  const eliminarBorrador = async (q: Json) => {
    const { depositInvoiceId } = await detalle(q.id);
    const r = await app.inject({ method: 'DELETE', url: `/api/invoices/${depositInvoiceId}`, headers: admin });
    expect(r.statusCode, r.body).toBe(200);
  };

  it('registrar el cobro inicia las cuotas y los servicios', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    await eliminarBorrador(q);
    const r = await call('POST', `/api/quotes/${q.id}/paid`, admin);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.quote.recurringActivatedAt).toBeTruthy();
    expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
  });

  it('cobrado sin iniciar y sin factura: el tick lo inicia', async () => {
    const q = await presupuesto();
    await aceptarPorEnlace(q);
    await eliminarBorrador(q);
    negocioRun('UPDATE quotes SET paid_at = ? WHERE id = ?', Date.now(), q.id);
    await quotesTick();
    expect(iniciado(q.id)).toEqual({ subs: 2, jobs: 1, planId: plan.id });
  });
});
