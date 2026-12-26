/**
 * Buzones contratados (`buzonescontratados.ts`): un cliente crea los buzones que
 * paga y ninguno más. El caso del que sale: «Solo correo» con 2 buzones, y desde
 * el Área de clientes se creaban hasta los 5 del plan sin factura ni aviso.
 * Mailway y el correo saliente son dobles: nunca hay red.
 */
import './apagados';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ enviados: [] as { to: string; subject: string; html: string }[] }));
vi.mock('../src/mailer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mailer')>()),
  sendMail: async (_cfg: unknown, msg: Record<string, unknown>) => {
    smtp.enviados.push(msg as never);
  },
}));

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { deshacerFin, terminarContrato } from '../src/fincontrato';
import { alCambiarCantidad, asegurarClienteCorreo, buzonesContratados, buzonesContratadosTick, cuentasConBuzonesPorRevisar, ofertaBuzonAdicional, olvidarRevisionContratados } from '../src/buzonescontratados';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { olvidarCorreoCuenta } from '../src/cuentacorreo';
import { aniversario } from '../src/cuotaanual';
import {
  closeDb,
  createInvoice,
  createSubscription,
  createUser,
  createWorkspaceRow,
  deleteSubscription,
  getProduct,
  getSubscription,
  getWorkspace,
  initDb,
  insertApiToken,
  insertPortalKey,
  listSubscriptions,
  negocioAll,
  negocioGet,
  negocioRun,
  setSetting,
  updateProduct,
  updateSubscription,
} from '../src/db';
import { MAILWAY_SETTING, resetMailwayCaches, workspaceExternalRef } from '../src/mailway';
import { mesDe, resumenMinutos } from '../src/minutoscuenta';
import { listarPendientes } from '../src/pendientes';
import { generatePortalKey } from '../src/portalauth';
import { listProvisionJobs, runProvisionJobs } from '../src/provision';
import { getQuote, quotePublicUrl, saveQuoteSettings } from '../src/quotes';
import type { SubscriptionRow, UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { proponerAccion } from '../src/whatsapp';
import { arrancarCon, cortesDe } from './apagados';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const DIA = 86_400_000;
let app: FastifyInstance;
let admin: Record<string, string>;
let portalKey = '';
const prod: Record<string, string> = {};

async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; json: Json }> {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.statusCode, json: r.json() };
}
const portal = (u?: UserRow) => ({ authorization: `Bearer ${portalKey}`, ...(u ? { 'x-portal-user': u.id } : {}) });
const espera = () => new Promise((r) => setTimeout(r, 20));

interface Cuenta {
  ws: WorkspaceRow;
  owner: UserRow;
  clientId: string;
  domainId: string;
}
let n = 0;
/** Una cuenta con el correo en marcha y `creados` buzones. */
function cuentaConCorreo(creados = 0, planId = 'pln_5'): Cuenta {
  const i = ++n;
  const ws = createWorkspaceRow(`Cuenta ${i}`, { billing_email: `pago${i}@cliente.test` });
  const owner = createUser(`dueno${i}@cliente.test`, hashPassword('secreto123'), 'owner', ws.id);
  const c = { ws, owner, clientId: `cli_c${i}`, domainId: `dom_c${i}` };
  mw.clients.push({ id: c.clientId, name: ws.name, slug: `c${i}`, externalRef: workspaceExternalRef(ws.id), suspended: false, planId });
  mw.domains.push({ id: c.domainId, clientId: c.clientId, domain: `cuenta${i}.test`, status: 'active', ownershipVerifiedAt: 1 });
  for (let k = 0; k < creados; k++) ponerBuzon(c, `previo${k}`);
  return c;
}
function ponerBuzon(c: Cuenta, localPart: string): void {
  const d = mw.domains.find((x) => x.id === c.domainId)!;
  mw.mailboxes.push({ id: `mbx_${c.domainId}_${localPart}`, domainId: d.id, domain: d.domain, localPart, email: `${localPart}@${d.domain}`, displayName: '', quotaMb: 2048, status: 'active', usedBytes: 0 });
}
const cliente = (c: Cuenta) => mw.clients.find((x) => x.id === c.clientId)!;
const buzones = (c: Cuenta) => mw.mailboxes.filter((m) => m.domainId === c.domainId).length;

function cuota(c: Cuenta, productId: string, qty = 1, extra: Partial<SubscriptionRow> = {}): SubscriptionRow {
  const p = getProduct(productId)!;
  return createSubscription({
    workspace_id: c.ws.id, product_id: p.id, service_id: null, qty, unit_cents: p.price_cents, currency: 'EUR',
    interval: p.interval as 'yearly', status: 'active', anchor_day: 1, started_at: Date.now(), cancelled_at: null, ...extra,
  });
}
const crear = (c: Cuenta, localPart: string) => {
  olvidarCorreoCuenta();
  return call('POST', `/api/portal/accounts/${c.ws.id}/mail/mailboxes`, portal(c.owner), { domainId: c.domainId, localPart });
};
const correoDe = async (c: Cuenta) => {
  olvidarCorreoCuenta();
  return (await call('GET', `/api/portal/accounts/${c.ws.id}/mail`, portal(c.owner))).json;
};
const revisar = async (ahora = Date.now()) => {
  olvidarRevisionContratados();
  await buzonesContratadosTick(ahora);
};
/** El cliente acepta y paga un presupuesto ya enviado. */
async function pagar(quoteId: string): Promise<void> {
  const q = getQuote(quoteId)!;
  const token = quotePublicUrl(q)!.split('/presupuesto/')[1];
  const acepta = { version: q.version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL };
  let r = await call('POST', `/api/portal/quotes/by-token/${token}/accept`, portal(), acepta);
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  r = await call('POST', `/api/quotes/${quoteId}/paid`, admin, {});
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  await runProvisionJobs({ force: true });
  await espera();
}
const pedir = (c: Cuenta, qty: number, productId = prod.adicional) =>
  call('POST', `/api/portal/accounts/${c.ws.id}/upgrades`, portal(c.owner), { externalId: `ampliacion-${++n}-${randomToken(4)}`, items: [{ productId, qty }] });

beforeAll(async () => {
  initDb();
  configurarLegal();
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  const u = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: u.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${secreto}` };
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', currency: 'EUR', vatRate: 21 });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio', selfService: { domains: true, mail: true, ai: true, panel: true } } as never);
  setSmtpSettings({ host: 'smtp.test', from: 'avisos@nubimio.test' });
  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  resetMailwayCaches();
  mw.exigirPlan = true;
  mw.plans.push({ id: 'pln_5', name: 'Hasta 5', maxDomains: 3, maxMailboxes: 5, maxAliases: 50, mailboxQuotaMb: 2048 });
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  app = buildApp();
  await app.ready();

  const alta = async (body: Record<string, unknown>) => {
    const r = await call('POST', '/api/products', admin, body);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return r.json.product.id as string;
  };
  const anual = { billingModel: 'subscription', interval: 'yearly' };
  prod.adicional = await alta({ name: 'Buzón adicional 2 GB', category: 'correo', priceCents: 600, mailboxes: 1, provision: { kind: 'mailboxes' }, ...anual });
  prod.adicionalGrande = await alta({ name: 'Buzón adicional 5 GB', category: 'correo', priceCents: 1200, mailboxes: 1, ...anual });
  prod.web = await alta({ name: 'Renovación de la web', priceCents: 3900, mailboxes: 1, extraMailboxProductId: prod.adicional, ...anual });
  prod.esencial = await alta({ name: 'Renovación Esencial', priceCents: 9900, mailboxes: 3, extraMailboxProductId: prod.adicional, ...anual });
  prod.profesional = await alta({ name: 'Renovación Profesional', priceCents: 19900, mailboxes: 10, extraMailboxProductId: prod.adicionalGrande, ...anual });
  prod.soloCorreo = await alta({ name: 'Solo correo: buzón al año', category: 'correo', priceCents: 1500, provision: { kind: 'mailboxes' }, ...anual });
  prod.mensual = await alta({ name: 'Correo al mes', category: 'correo', priceCents: 200, mailboxes: 2, billingModel: 'subscription', interval: 'monthly' });
  prod.alojamiento = await alta({ name: 'Alojamiento', priceCents: 1000, ...anual });
  // El buzón de «Solo correo» es su propio adicional.
  const r = await call('PATCH', `/api/products/${prod.soloCorreo}`, admin, { mailboxes: 1, extraMailboxProductId: prod.soloCorreo });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
});
afterAll(async () => {
  mw.exigirPlan = false;
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});
beforeEach(() => {
  mw.down = false;
  mw.fallarContratados = false;
  mw.contratadosSoportado = true;
  mw.contratadosEnAltaSoportado = false;
  resetMailwayCaches();
  smtp.enviados.length = 0;
  saveQuoteSettings({ autoQuoteUpgrades: false });
});

describe('cuántos buzones tiene contratados una cuenta', () => {
  it('sin cuotas con buzones no hay número: manda su plan', () => {
    const c = cuentaConCorreo();
    expect(buzonesContratados(c.ws.id)).toBeNull();
    cuota(c, prod.alojamiento);
    expect(buzonesContratados(c.ws.id)).toBeNull();
  });

  it('suma los de cada cuota: los de la web más los adicionales', () => {
    const c = cuentaConCorreo();
    cuota(c, prod.esencial);
    cuota(c, prod.adicional, 2);
    cuota(c, prod.alojamiento);
    expect(buzonesContratados(c.ws.id)).toBe(5);
  });

  it('un producto que activa buzones da uno por unidad aunque el catálogo no lo diga', () => {
    negocioRun('UPDATE catalog_products SET mailboxes = 0 WHERE id = ?', prod.soloCorreo);
    try {
      const c = cuentaConCorreo();
      cuota(c, prod.soloCorreo, 2);
      expect(buzonesContratados(c.ws.id)).toBe(2);
    } finally {
      negocioRun('UPDATE catalog_products SET mailboxes = 1 WHERE id = ?', prod.soloCorreo);
    }
  });

  it('cambiar el catálogo no altera lo ya contratado', async () => {
    const c = cuentaConCorreo();
    cuota(c, prod.esencial);
    await call('PATCH', `/api/products/${prod.esencial}`, admin, { mailboxes: 2 });
    expect(buzonesContratados(c.ws.id)).toBe(3);
    await call('PATCH', `/api/products/${prod.esencial}`, admin, { mailboxes: 3 });
  });

  it('una cuota pausada, también por impago, sigue contando', () => {
    const c = cuentaConCorreo();
    const s = cuota(c, prod.soloCorreo, 2);
    updateSubscription(s.id, { status: 'paused', paused_by: 'dunning' });
    expect(buzonesContratados(c.ws.id)).toBe(2);
  });

  it('una cuota cancelada cuenta hasta su renovación, anual o mensual', () => {
    const inicio = Date.UTC(2026, 2, 10);
    const cancelada = Date.UTC(2026, 8, 1);
    const c = cuentaConCorreo();
    cuota(c, prod.web);
    const s = cuota(c, prod.adicional, 2, { started_at: inicio });
    updateSubscription(s.id, { status: 'cancelled', cancelled_at: cancelada });
    expect(buzonesContratados(c.ws.id, cancelada + DIA)).toBe(3);
    expect(buzonesContratados(c.ws.id, Date.UTC(2027, 2, 9))).toBe(3);
    expect(buzonesContratados(c.ws.id, Date.UTC(2027, 2, 11))).toBe(1);

    const m = cuentaConCorreo();
    const sm = cuota(m, prod.mensual, 1, { started_at: inicio });
    updateSubscription(sm.id, { status: 'cancelled', cancelled_at: cancelada });
    expect(buzonesContratados(m.ws.id, Date.UTC(2026, 8, 9))).toBe(2);
    // Ya no paga ninguno: el número es cero, no el de su plan.
    expect(buzonesContratados(m.ws.id, Date.UTC(2026, 8, 11))).toBe(0);
  });

  it('con el primer año ya pagado al contratar, la baja cuenta desde el inicio de la cuota', () => {
    const c = cuentaConCorreo();
    const primera = Date.UTC(2027, 5, 1);
    const s = cuota(c, prod.web, 1, { started_at: primera });
    updateSubscription(s.id, { status: 'cancelled', cancelled_at: Date.UTC(2026, 11, 1) });
    expect(buzonesContratados(c.ws.id, primera - DIA)).toBe(1);
    expect(buzonesContratados(c.ws.id, primera + DIA)).toBe(0);
  });

  it('bajar la cantidad: los que no se renuevan cuentan hasta el final del periodo pagado', async () => {
    const c = cuentaConCorreo();
    const inicio = Date.now() - 100 * DIA;
    const s = cuota(c, prod.soloCorreo, 4, { started_at: inicio });
    const poner = async (qty: number) => expect((await call('PATCH', `/api/subscriptions/${s.id}`, admin, { qty })).status).toBe(200);
    await poner(2);
    expect(buzonesContratados(c.ws.id)).toBe(4);
    const fin = getSubscription(s.id)!.mailboxes_extra_until!;
    expect(Math.abs(fin - (inicio + 365 * DIA))).toBeLessThan(2 * DIA);
    expect(buzonesContratados(c.ws.id, fin + 1)).toBe(2);
    // Otra bajada, volver a subir y pasarse no cuentan dos veces lo pagado.
    await poner(1);
    expect(buzonesContratados(c.ws.id)).toBe(4);
    await poner(3);
    expect(buzonesContratados(c.ws.id)).toBe(4);
    await poner(5);
    expect(buzonesContratados(c.ws.id)).toBe(5);
    expect(getSubscription(s.id)).toMatchObject({ mailboxes_extra: 0, mailboxes_extra_until: null });
  });

  /** La factura con la que se paga la anualidad `dueAt` de la cuota. */
  const factura = (c: Cuenta, s: SubscriptionRow, dueAt: number, qty: number, status = 'paid') =>
    createInvoice({
      workspace_id: c.ws.id, period_start: dueAt, period_end: dueAt, status, currency: 'EUR', subtotal_cents: 0, tax_cents: 0, tax_rate: 21, total_cents: 0, issued_at: dueAt,
      lines: JSON.stringify([{ label: 'Buzón (anual)', kind: 'subscription', qty, unitCents: 600, amountCents: 600 * qty, annualFee: { subscriptionId: s.id, dueAt } }]),
    } as never);

  it('una cuota cancelada con la renovación sin pagar deja de contar, y vuelve si se paga', () => {
    const c = cuentaConCorreo();
    const inicio = Date.now();
    const vence = aniversario(inicio, 1);
    cuota(c, prod.web, 1, { started_at: inicio });
    const s = cuota(c, prod.adicional, 2, { started_at: inicio });
    updateSubscription(s.id, { status: 'cancelled', cancelled_at: vence + 20 * DIA });
    expect(buzonesContratados(c.ws.id, vence - DIA)).toBe(3);
    expect(buzonesContratados(c.ws.id, vence + 21 * DIA)).toBe(1);
    const f = factura(c, s, vence, 2, 'issued');
    expect(buzonesContratados(c.ws.id, vence + 21 * DIA)).toBe(1);
    negocioRun("UPDATE workspace_invoices SET status = 'paid' WHERE id = ?", f.id);
    expect(buzonesContratados(c.ws.id, vence + 21 * DIA)).toBe(3);
    expect(buzonesContratados(c.ws.id, aniversario(inicio, 2) + DIA)).toBe(1);
  });

  it('con el primer año pagado al contratar, el día en que empieza la cuota ya es una renovación', () => {
    const c = cuentaConCorreo();
    const vence = aniversario(Date.now(), 1);
    const s = cuota(c, prod.web, 1, { started_at: vence });
    updateSubscription(s.id, { status: 'cancelled', cancelled_at: vence + 5 * DIA });
    expect(buzonesContratados(c.ws.id, vence + 6 * DIA)).toBe(0);
    factura(c, s, vence, 1);
    expect(buzonesContratados(c.ws.id, vence + 6 * DIA)).toBe(1);
  });

  it('una cuota que ya tenía años al apuntarla en Skyway no exige una factura que no existe', () => {
    const c = cuentaConCorreo();
    const s = cuota(c, prod.adicional, 1, { started_at: Date.now() - 800 * DIA });
    updateSubscription(s.id, { status: 'cancelled', cancelled_at: Date.now() });
    expect(buzonesContratados(c.ws.id, Date.now() + DIA)).toBe(1);
  });

  it('bajar la cantidad tras la renovación: cuentan los que se hayan pagado', () => {
    const c = cuentaConCorreo();
    const inicio = Date.now();
    const vence = aniversario(inicio, 1);
    const hoy = vence + 10 * DIA;
    const s = cuota(c, prod.adicional, 4, { started_at: inicio });
    const poner = (qty: number) => updateSubscription(s.id, { qty, ...alCambiarCantidad(getSubscription(s.id)!, qty, hoy) });
    poner(1);
    expect(buzonesContratados(c.ws.id, hoy)).toBe(1);
    poner(2);
    // La factura sale con la cantidad nueva: no se ha pagado ninguno más.
    const f = factura(c, s, vence, 2);
    expect(buzonesContratados(c.ws.id, hoy)).toBe(2);
    // La factura ya había salido con los cuatro.
    negocioRun('DELETE FROM workspace_invoices WHERE id = ?', f.id);
    factura(c, s, vence, 4);
    expect(buzonesContratados(c.ws.id, hoy)).toBe(4);
    expect(buzonesContratados(c.ws.id, aniversario(inicio, 2) + DIA)).toBe(2);
  });

  it('un alta abierta nunca cuenta menos de los buzones que va a crear', () => {
    const c = cuentaConCorreo();
    cuota(c, prod.web);
    const q = `quo_${c.ws.id}`;
    negocioRun("INSERT INTO quotes (id, number, status, version, workspace_id, customer_name, title, lines, public_token_hash, public_token_enc, created_at, updated_at) VALUES (?, ?, 'accepted', 1, ?, 'x', 'x', '[]', ?, 'x', 1, 1)", q, `P-${n}`, c.ws.id, q);
    negocioRun("INSERT INTO altas_web (id, quote_id, workspace_id, negocio, token_hash, buzones_max, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 3, 1, 1)", `alt_${n}`, q, c.ws.id, `h${n}`);
    expect(buzonesContratados(c.ws.id)).toBe(3);
    negocioRun("UPDATE altas_web SET estado = 'hecho' WHERE quote_id = ?", q);
    expect(buzonesContratados(c.ws.id)).toBe(1);
  });
});

describe('Área de clientes: crear buzones', () => {
  it('el fallo: con 2 contratados y un plan de 5, no se crea el tercero', async () => {
    const c = cuentaConCorreo(1);
    cuota(c, prod.soloCorreo, 2);
    expect((await correoDe(c)).limits.maxMailboxes).toBe(2);
    expect((await crear(c, 'ana')).status).toBe(201);
    // Mailway también lo sabe antes de crear: quien entra en su panel tampoco pasa de ahí.
    expect(cliente(c).buzonesContratados).toBe(2);
    const r = await crear(c, 'luis');
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('mail_limit');
    expect(r.json.error).toContain('buzones contratados');
    expect(buzones(c)).toBe(2);
  });

  it.each([true, false])('varias altas a la vez no pasan de los contratados (Mailway con el límite: %s)', async (soportado) => {
    mw.contratadosSoportado = soportado;
    mw.retrasoResumenMs = 5;
    try {
      const c = cuentaConCorreo(1);
      cuota(c, prod.soloCorreo, 4);
      const otra = cuentaConCorreo();
      cuota(otra, prod.soloCorreo, 1);
      const altas = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => crear(c, `buzon-${x}`));
      const [r, deOtra] = await Promise.all([Promise.all(altas), crear(otra, 'ana')]);
      expect(r.map((x) => x.status).sort()).toEqual([201, 201, 201, 409, 409, 409]);
      expect(r.filter((x) => x.status === 409).every((x) => x.json.code === 'mail_limit')).toBe(true);
      expect(buzones(c)).toBe(4);
      expect(deOtra.status).toBe(201);
    } finally {
      mw.retrasoResumenMs = 0;
    }
  });

  it('tampoco con un Mailway anterior, al que no se le envía el dato', async () => {
    mw.contratadosSoportado = false;
    const c = cuentaConCorreo(2);
    cuota(c, prod.soloCorreo, 2);
    expect((await crear(c, 'luis')).json.code).toBe('mail_limit');
    await revisar();
    expect(mw.calls.some((x) => x.path === `/api/clients/${c.clientId}` && x.method === 'PATCH')).toBe(false);
    expect((await correoDe(c)).limits.maxMailboxes).toBe(2);
  });

  it('eliminar uno permite crear otro en su lugar', async () => {
    const c = cuentaConCorreo(2);
    cuota(c, prod.soloCorreo, 2);
    const id = mw.mailboxes.find((m) => m.domainId === c.domainId)!.id;
    mw.mailboxes = mw.mailboxes.filter((m) => m.id !== id);
    expect((await crear(c, 'nuevo')).status).toBe(201);
    expect((await crear(c, 'otro')).json.code).toBe('mail_limit');
  });

  it('una cuenta sin cuotas de buzones sigue con los de su plan, y no se le envía nada', async () => {
    const c = cuentaConCorreo(4);
    cuota(c, prod.alojamiento);
    expect((await crear(c, 'quinto')).status).toBe(201);
    expect((await crear(c, 'sexto')).json.code).toBe('mail_limit');
    await revisar();
    expect(cliente(c).buzonesContratados).toBeUndefined();
    expect(negocioGet('SELECT * FROM buzones_cuenta WHERE workspace_id = ?', c.ws.id)).toBeUndefined();
  });

  it('si Mailway no acepta el número, no se crea el buzón', async () => {
    const c = cuentaConCorreo();
    cuota(c, prod.soloCorreo, 2);
    mw.fallarContratados = true;
    expect((await crear(c, 'ana')).status).toBe(502);
    expect(buzones(c)).toBe(0);
    mw.fallarContratados = false;
    expect((await crear(c, 'ana')).status).toBe(201);
  });
});

describe('buzón adicional', () => {
  const catalogo = async (c: Cuenta) => (await call('GET', `/api/portal/accounts/${c.ws.id}/catalog`, portal(c.owner))).json.items as Json[];

  it('se ofrece a quien le corresponde, con su precio y hasta lo que admite su plan', async () => {
    const web = cuentaConCorreo();
    cuota(web, prod.web);
    const correo = cuentaConCorreo();
    cuota(correo, prod.soloCorreo, 2);
    const profesional = cuentaConCorreo(0, 'pln_2');
    cuota(profesional, prod.profesional);
    const ninguna = cuentaConCorreo();
    await revisar();
    expect(await catalogo(web)).toEqual([expect.objectContaining({ id: prod.adicional, priceCents: 600, extraMailbox: true, maxQty: 4 })]);
    expect(await catalogo(correo)).toEqual([expect.objectContaining({ id: prod.soloCorreo, priceCents: 1500, extraMailbox: true, maxQty: 3 })]);
    expect(await catalogo(profesional)).toEqual([expect.objectContaining({ id: prod.adicionalGrande, priceCents: 1200, extraMailbox: true })]);
    expect(await catalogo(ninguna)).toEqual([]);
  });

  it('no se ofrece con el plan lleno ni antes de saber cuántos admite', async () => {
    const c = cuentaConCorreo();
    cuota(c, prod.soloCorreo, 5);
    expect(ofertaBuzonAdicional(c.ws.id, 'EUR')).toBeNull();
    await revisar();
    expect(ofertaBuzonAdicional(c.ws.id, 'EUR')).toBeNull();
    expect(await catalogo(c)).toEqual([]);
  });

  it('pedirlo: ni el de otra cuenta ni más de los que caben', async () => {
    const c = cuentaConCorreo();
    cuota(c, prod.web);
    await revisar();
    const ajeno = await pedir(c, 1, prod.soloCorreo);
    expect(ajeno.status).toBe(400);
    expect(ajeno.json.errors['items.0.productId']).toBeTruthy();
    const muchos = await pedir(c, 5);
    expect(muchos.status).toBe(400);
    expect(muchos.json.errors['items.0.qty']).toBe('La cantidad máxima es 4.');
    expect((await pedir(c, 4)).status).toBe(200);
  });

  it('se crea cuando está pagado: ni al pedirlo ni al aceptarlo', async () => {
    // Aunque las cuotas de los presupuestos empiecen al aceptar, la de un buzón empieza al cobrar.
    saveQuoteSettings({ autoQuoteUpgrades: true, defaultStart: 'on_accept' });
    try {
      const c = cuentaConCorreo(1);
      cuota(c, prod.web);
      await revisar();
      expect((await crear(c, 'segundo')).json.code).toBe('mail_limit');
      const r = await pedir(c, 1);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const quoteId = r.json.quote.id;
      expect((await crear(c, 'segundo')).json.code).toBe('mail_limit');

      const q = getQuote(quoteId)!;
      const token = quotePublicUrl(q)!.split('/presupuesto/')[1];
      const acepta = { version: q.version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL };
      expect((await call('POST', `/api/portal/quotes/by-token/${token}/accept`, portal(), acepta)).status).toBe(200);
      expect((await crear(c, 'segundo')).json.code).toBe('mail_limit');
      expect(cliente(c).buzonesContratados).toBe(1);

      expect((await call('POST', `/api/quotes/${quoteId}/paid`, admin, {})).status).toBe(200);
      await runProvisionJobs({ force: true });
      await espera();
      expect(listProvisionJobs({ quoteId }).map((j) => [j.kind, j.status])).toEqual([['mailboxes', 'done']]);
      expect(cliente(c).buzonesContratados).toBe(2);
      const aviso = smtp.enviados.find((m) => m.to === getWorkspace(c.ws.id)!.billing_email && m.subject.includes('Tus servicios están activos'));
      expect(aviso?.html).toContain('Ya puedes crearlo en el Área de clientes');
      expect((await crear(c, 'segundo')).status).toBe(201);
      expect((await crear(c, 'tercero')).json.code).toBe('mail_limit');
    } finally {
      saveQuoteSettings({ defaultStart: 'on_payment' });
    }
  });

  it('un precio pactado sigue dando su buzón y sus minutos de cambios', async () => {
    updateProduct(prod.adicional, { change_minutes: 15 });
    const c = cuentaConCorreo(1);
    cuota(c, prod.web);
    const r = await call('POST', '/api/quotes', admin, {
      workspaceId: c.ws.id, customerName: c.ws.name, title: 'Buzón', email: 'pacto@cliente.test',
      lines: [{ label: 'Buzón con precio pactado', qty: 1, unitCents: 0, period: 'yearly', productId: prod.adicional }, { label: 'Gestión', qty: 1, unitCents: 100, period: 'once' }],
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    await call('POST', `/api/quotes/${r.json.quote.id}/send`, admin, { sendEmail: false });
    await pagar(r.json.quote.id);
    expect(buzonesContratados(c.ws.id)).toBe(2);
    expect(resumenMinutos(c.ws.id, [mesDe(Date.now())])[0].incluidos).toBe(15);
    updateProduct(prod.adicional, { change_minutes: 0 });
  });

  it('WhatsApp dice el precio y dónde pedirlo', async () => {
    const c = cuentaConCorreo(1);
    cuota(c, prod.web);
    await revisar();
    const waId = `346000009${String(n).padStart(2, '0')}`;
    negocioRun("INSERT INTO whatsapp_numbers (id, workspace_id, wa_id, method, verified_at, created_at) VALUES (?, ?, ?, 'telefono', ?, 1)", `wan_${n}`, c.ws.id, waId, Date.now());
    // Por WhatsApp, los buzones exigen el contrato de encargo 1.3.
    negocioRun("INSERT INTO aceptaciones_legales (id, workspace_id, documento, version, url, at, via) VALUES (?, ?, 'encargo', '1.3', 'https://nubimio.test/c', ?, 'client_link')", `ac_${n}`, c.ws.id, Date.now());
    const d = mw.domains.find((x) => x.id === c.domainId)!.domain;
    olvidarCorreoCuenta();
    const pedirBuzon = () => proponerAccion(waId, 'crear_buzon', { dominio: d, usuario: 'ana' });
    await expect(pedirBuzon()).rejects.toMatchObject({ code: 'limite_plan', message: expect.stringMatching(/Otro buzón cuesta 6,00\s€ al año, más IVA/) });
    ponerBuzon(c, 'demas');
    olvidarCorreoCuenta();
    await expect(pedirBuzon()).rejects.toMatchObject({ message: expect.stringMatching(/contrata 2 más por 6,00\s€ al año cada uno, más IVA\. Puedes solicitarlos/) });
  });
});

describe('alta idempotente del cliente con sus buzones contratados', () => {
  const cuentaSinCliente = () => {
    const c = cuentaConCorreo();
    mw.clients = mw.clients.filter((x) => x.id !== c.clientId);
    mw.domains = mw.domains.filter((x) => x.clientId !== c.clientId);
    return c;
  };
  const alta = (c: Cuenta) => asegurarClienteCorreo(c.ws.id, { name: c.ws.name, planId: 'pln_5' });

  it('el nuevo contrato lleva el límite exacto al crear, sin PATCH posterior', async () => {
    mw.contratadosEnAltaSoportado = true;
    const c = cuentaSinCliente();
    cuota(c, prod.soloCorreo, 2);
    const antes = mw.calls.length;
    const r = await alta(c);
    expect(r.created).toBe(true);
    expect(r.client.buzonesContratados).toBe(2);
    expect(mw.calls.slice(antes).find((x) => x.path === '/api/integrations/clients/ensure')?.body).toMatchObject({ buzonesContratados: 2, planId: 'pln_5' });
    expect(mw.calls.slice(antes).filter((x) => x.method === 'PATCH')).toHaveLength(0);
    const otra = await alta(c);
    expect(otra.created).toBe(false);
    expect(otra.client.id).toBe(r.client.id);
    expect(mw.clients.filter((x) => x.externalRef === workspaceExternalRef(c.ws.id))).toHaveLength(1);
  });

  it('con un Mailway anterior que admite PATCH, reconcilia el límite antes de seguir', async () => {
    const c = cuentaSinCliente();
    cuota(c, prod.soloCorreo, 2);
    const inicio = mw.calls.length;
    const r = await alta(c);
    const peticiones = mw.calls.slice(inicio);
    expect(peticiones.find((x) => x.path === '/api/integrations/clients/ensure')?.body).not.toHaveProperty('buzonesContratados');
    expect(peticiones.find((x) => x.path === `/api/clients/${r.client.id}` && x.method === 'PATCH')?.body).toEqual({ buzonesContratados: 2 });
    expect(r.client.buzonesContratados).toBe(2);
  });

  it('un cliente existente conserva la idempotencia de ensure y se corrige un límite anterior', async () => {
    mw.contratadosEnAltaSoportado = true;
    const c = cuentaConCorreo();
    cuota(c, prod.soloCorreo, 2);
    cliente(c).buzonesContratados = 1;
    const r = await alta(c);
    expect(r.created).toBe(false);
    expect(r.client.id).toBe(c.clientId);
    expect(cliente(c).buzonesContratados).toBe(2);
    // Ni aunque la base local ya diga 2: una copia antigua de Mailway se reconcilia.
    cliente(c).buzonesContratados = 1;
    mw.fallarContratados = true;
    await expect(alta(c)).rejects.toMatchObject({ status: 502 });
    mw.fallarContratados = false;
    await alta(c);
    expect(cliente(c).buzonesContratados).toBe(2);
  });

  it('si no se admite el límite o el plan no cabe, no confirma un alta gestionada', async () => {
    const c = cuentaSinCliente();
    cuota(c, prod.soloCorreo, 6);
    await expect(alta(c)).rejects.toThrow('no permite todos los buzones');
    expect(mw.clients.some((x) => x.externalRef === workspaceExternalRef(c.ws.id))).toBe(false);
    mw.contratadosSoportado = false;
    resetMailwayCaches();
    await expect(alta(c)).rejects.toThrow('actualizar Mailway');
    expect(mw.clients.some((x) => x.externalRef === workspaceExternalRef(c.ws.id))).toBe(false);
  });

  it('una cuenta sin cuotas de buzones no envía ni impone el límite', async () => {
    mw.contratadosEnAltaSoportado = true;
    const c = cuentaSinCliente();
    const antes = mw.calls.length;
    const r = await alta(c);
    expect(r.created).toBe(true);
    expect(mw.calls.slice(antes).find((x) => x.path === '/api/integrations/clients/ensure')?.body).not.toHaveProperty('buzonesContratados');
  });
});

describe('lo contratado llega a Mailway', () => {
  it('al crear, cambiar y cancelar una cuota desde el panel', async () => {
    const c = cuentaConCorreo();
    let r = await call('POST', `/api/workspaces/${c.ws.id}/subscriptions`, admin, { productId: prod.soloCorreo, qty: 2 });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    await espera();
    expect(cliente(c).buzonesContratados).toBe(2);
    const id = listSubscriptions(c.ws.id)[0].id;
    r = await call('PATCH', `/api/subscriptions/${id}`, admin, { qty: 3 });
    await espera();
    expect(cliente(c).buzonesContratados).toBe(3);
    await call('PATCH', `/api/subscriptions/${id}`, admin, { status: 'cancelled' });
    await espera();
    // Pagada hasta su renovación: no baja antes.
    expect(cliente(c).buzonesContratados).toBe(3);
  });

  it('con Mailway sin respuesta, lo corrige la revisión; y con todo igual no sale a la red', async () => {
    const c = cuentaConCorreo();
    mw.down = true;
    await call('POST', `/api/workspaces/${c.ws.id}/subscriptions`, admin, { productId: prod.soloCorreo, qty: 2 });
    await espera();
    await revisar();
    expect(cliente(c).buzonesContratados).toBeUndefined();
    mw.down = false;
    await revisar();
    expect(cliente(c).buzonesContratados).toBe(2);
    const antes = mw.calls.filter((x) => x.method === 'PATCH').length;
    await revisar();
    expect(mw.calls.filter((x) => x.method === 'PATCH')).toHaveLength(antes);
    // Un Mailway restaurado de una copia pierde el número: se vuelve a poner.
    cliente(c).buzonesContratados = null;
    await revisar();
    expect(cliente(c).buzonesContratados).toBe(2);
  });

  it('la revisión baja el número al terminar el periodo pagado y no elimina ningún buzón', async () => {
    const c = cuentaConCorreo(3);
    cuota(c, prod.web);
    const s = cuota(c, prod.adicional, 2, { started_at: Date.now() - 400 * DIA });
    await revisar();
    expect(cliente(c).buzonesContratados).toBe(3);
    updateSubscription(s.id, { status: 'cancelled', cancelled_at: Date.now() - 100 * DIA });
    await revisar();
    expect(cliente(c).buzonesContratados).toBe(1);
    expect(buzones(c)).toBe(3);
    expect(mw.calls.some((x) => x.method === 'DELETE' && x.path.startsWith('/api/mailboxes/'))).toBe(false);
  });

  it('borrar la única cuota por error devuelve la cuenta a las reglas de su plan', async () => {
    const c = cuentaConCorreo();
    const s = cuota(c, prod.soloCorreo, 2);
    await revisar();
    deleteSubscription(s.id);
    await revisar();
    expect(cliente(c).buzonesContratados).toBeNull();
    expect(negocioGet('SELECT * FROM buzones_cuenta WHERE workspace_id = ?', c.ws.id)).toBeUndefined();
  });

  it('dos cambios seguidos dejan el último', async () => {
    const c = cuentaConCorreo();
    const s = cuota(c, prod.soloCorreo, 1);
    await Promise.all([2, 3, 4].map((qty) => call('PATCH', `/api/subscriptions/${s.id}`, admin, { qty })));
    await espera();
    expect(cliente(c).buzonesContratados).toBe(buzonesContratados(c.ws.id));
  });

  it('el trabajo del buzón pagado espera a Mailway y se completa después', async () => {
    const c = cuentaConCorreo(1);
    cuota(c, prod.web);
    await revisar();
    saveQuoteSettings({ autoQuoteUpgrades: true });
    const quoteId = (await pedir(c, 1)).json.quote.id;
    mw.fallarContratados = true;
    await pagar(quoteId);
    expect(listProvisionJobs({ quoteId })[0].status).toBe('pending');
    expect(smtp.enviados.some((m) => m.subject.includes('Tus servicios están activos'))).toBe(false);
    mw.fallarContratados = false;
    await runProvisionJobs({ force: true });
    expect(listProvisionJobs({ quoteId })[0].status).toBe('done');
    expect(cliente(c).buzonesContratados).toBe(2);
  });
});

describe('cuentas por revisar', () => {
  it('más buzones que contratados y un plan de correo pequeño salen en «Pendientes», sin tocar nada', async () => {
    const exceso = cuentaConCorreo(4);
    cuota(exceso, prod.esencial);
    const plan = cuentaConCorreo();
    cuota(plan, prod.soloCorreo, 7);
    const bien = cuentaConCorreo(2);
    cuota(bien, prod.soloCorreo, 2);
    await revisar();
    const suyas = cuentasConBuzonesPorRevisar(100).map((x) => x.id);
    expect(suyas).toEqual(expect.arrayContaining([exceso.ws.id, plan.ws.id]));
    expect(suyas).not.toContain(bien.ws.id);
    const { pendientes } = await listarPendientes();
    const de = (c: Cuenta) => pendientes.filter((i) => i.cuenta?.id === c.ws.id && i.id.startsWith('buzones:'));
    expect(de(exceso)).toEqual([expect.objectContaining({ tipo: 'buzones_sin_contratar', omitible: true, enlace: `/workspaces/${exceso.ws.id}?tab=correo` })]);
    expect(de(exceso)[0].detalle).toContain('4 buzones creados y 3 contratados');
    expect(de(plan)).toEqual([expect.objectContaining({ tipo: 'plan_correo_insuficiente', gravedad: 'urgente' })]);
    expect(de(bien)).toEqual([]);
    expect(buzones(exceso)).toBe(4);
  });

  it('con el contrato terminado no se pide acordar nada, y si se anula el fin vuelve a salir', async () => {
    const c = cuentaConCorreo(4);
    cuota(c, prod.soloCorreo, 2);
    await revisar();
    const porRevisar = () => cuentasConBuzonesPorRevisar(100).some((x) => x.id === c.ws.id);
    expect(porRevisar()).toBe(true);
    await terminarContrato(c.ws.id);
    await revisar();
    expect(porRevisar()).toBe(false);
    expect(buzones(c)).toBe(4);
    await deshacerFin(c.ws.id);
    await revisar();
    expect(buzonesContratados(c.ws.id)).toBe(2);
    expect(porRevisar()).toBe(true);
  });
});

describe('catálogo', () => {
  const nuevo = (body: Record<string, unknown>) => call('POST', '/api/products', admin, { name: 'Prueba', priceCents: 100, ...body });

  it('los buzones solo van en una cuota', async () => {
    expect((await nuevo({ mailboxes: 1 })).status).toBe(400);
    const r = await nuevo({ mailboxes: 2, billingModel: 'subscription', interval: 'monthly' });
    expect(r.json.product).toMatchObject({ mailboxes: 2, extra_mailbox_product_id: null });
    // Al pasar a pago único deja de darlos.
    const cambio = await call('PATCH', `/api/products/${r.json.product.id}`, admin, { billingModel: 'flat_one_off' });
    expect(cambio.json.product.mailboxes).toBe(0);
  });

  it('el adicional es un producto a la venta, anual y de un buzón', async () => {
    const anual = { billingModel: 'subscription', interval: 'yearly' };
    for (const malo of [prod.mensual, prod.alojamiento, prod.esencial, 'prd_no_existe']) {
      expect((await nuevo({ mailboxes: 1, extraMailboxProductId: malo, ...anual })).status, malo).toBe(400);
    }
    expect((await nuevo({ mailboxes: 1, extraMailboxProductId: prod.adicional, ...anual })).status).toBe(201);
    // Cambiar otra cosa no obliga a revisar el adicional de siempre.
    expect((await call('PATCH', `/api/products/${prod.web}`, admin, { description: 'Otra descripción' })).status).toBe(200);
  });
});

/** Al final: cada corte vuelve a arrancar con una base anterior. */
describe('Skyway se apaga durante el cobro de un buzón adicional', () => {
  it('desde cualquier punto acaba con un cobro, una cuota y el número en Mailway', async () => {
    saveQuoteSettings({ autoQuoteUpgrades: true });
    const c = cuentaConCorreo(1);
    cuota(c, prod.web);
    await revisar();
    const quoteId = (await pedir(c, 1)).json.quote.id;
    const q = getQuote(quoteId)!;
    const token = quotePublicUrl(q)!.split('/presupuesto/')[1];
    const acepta = { version: q.version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL };
    expect((await call('POST', `/api/portal/quotes/by-token/${token}/accept`, portal(), acepta)).status).toBe(200);
    const cobrar = async () => {
      await call('POST', `/api/quotes/${quoteId}/paid`, admin, {});
      await runProvisionJobs({ force: true });
      await espera();
    };
    const cortes = await cortesDe(cobrar);
    expect(cortes.length).toBeGreaterThan(5);
    for (const { tras, base } of cortes) {
      arrancarCon(base);
      olvidarCorreoCuenta();
      // Lo peor: Mailway no llegó a enterarse de nada.
      cliente(c).buzonesContratados = 1;
      await cobrar();
      await revisar();
      expect(cliente(c).buzonesContratados, tras).toBe(2);
      expect(listSubscriptions(c.ws.id).filter((s) => s.product_id === prod.adicional), tras).toHaveLength(1);
      expect(negocioAll('SELECT id FROM provision_jobs WHERE quote_id = ? AND status <> ?', quoteId, 'done'), tras).toEqual([]);
    }
  });
});
