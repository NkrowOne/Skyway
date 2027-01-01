/**
 * Dominio que el cliente ya tenía y ha trasladado a Nubimio
 * (`dominiotrasladado.ts`): entra con la caducidad del registrador, su cuota
 * empieza ese día, se factura 30 días antes y solo se renueva cobrada. Nunca
 * compra, traslada ni renueva al añadirlo. Los registradores son dobles.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { renovacionDominioTick } from '../src/billingauto';
import { setBillingAutomation } from '../src/billingsettings';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { cuotaDelDominio } from '../src/cuotadominio';
import {
  closeDb,
  createProduct,
  createSubscription,
  createUser,
  createWorkspaceRow,
  initDb,
  insertApiToken,
  listAudit,
  listSubscriptions,
  negocioAll,
  negocioGet,
  negocioRun,
  updateInvoice,
  updateProduct,
  updateWorkspace,
} from '../src/db';
import { getDocumentosLegales, guardarDocumentoLegal, registrarAceptacionesLegales } from '../src/legal';
import { guardarAjustesRegistrador } from '../src/registrador';
import { renovacionesDominioTick } from '../src/renovaciones';
import type { InvoiceRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

type Json = any;
const DAY = 86_400_000;
const CUENTA = '0123456789abcdef0123456789abcdef';

const dd = {
  dominios: new Map<string, { status: string; tsExpir: string; renewalMode?: string }>(),
  ordenes: [] as { orden: string; params: Record<string, string> }[],
  red: false,
};
const cf = new Map<string, { status: string; expires_at: string | null; auto_renew: boolean }>();
const cfMetodos: string[] = [];

const responder = (cuerpo: unknown, status = 200) => new Response(JSON.stringify(cuerpo), { status });

async function fetchDoble(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.host === 'simple-api.dondominio.net') {
    if (dd.red) throw new TypeError('fetch failed');
    const params = Object.fromEntries(new URLSearchParams(String(init.body)));
    const orden = url.pathname.replace(/^\/|\/$/g, '');
    dd.ordenes.push({ orden, params });
    const d = dd.dominios.get(params.domain);
    if (!d) return responder({ success: false, errorCode: 2001, errorCodeMsg: 'Domain not found' });
    if (orden === 'domain/update') d.renewalMode = params.renewalMode;
    if (orden === 'domain/renew') d.tsExpir = `${Number(d.tsExpir.slice(0, 4)) + 1}${d.tsExpir.slice(4)}`;
    const fila = { name: params.domain, status: d.status, tsExpir: d.tsExpir, domainID: 77, renewable: true, renewalMode: d.renewalMode ?? 'autorenew' };
    return responder({ success: true, errorCode: 0, responseData: orden === 'domain/renew' ? { domains: [fila] } : fila });
  }
  const update = /registrations\/([^/]+)\/update-status$/.exec(url.pathname);
  if (url.host === 'api.cloudflare.com' && update) return responder({success:false,errors:[{code:10000,message:`No workflow found for ${update[1]}`}]},404);
  const m = /\/registrar\/registrations\/([^/]+)$/.exec(url.pathname);
  if (url.host === 'api.cloudflare.com' && m) {
    cfMetodos.push(init.method ?? 'GET');
    const d = cf.get(m[1]);
    if (d && init.method === 'PATCH') { d.auto_renew = JSON.parse(String(init.body)).auto_renew; return responder({ success:true, result:{state:'succeeded',completed:true} }); }
    return d ? responder({ success: true, result: { domain_name: m[1], ...d } }) : responder({ success: false, errors: [{ message: 'not found' }] }, 404);
  }
  throw new Error(`Petición inesperada: ${url.href}`);
}

const fecha = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const enDias = (n: number) => Date.parse(fecha(Date.now() + n * DAY));

let app: FastifyInstance;
let headers: Record<string, string>;
let productoEs: string;

function cuenta(nombre: string, conContrato = true): WorkspaceRow {
  const ws = createWorkspaceRow(nombre, { billing_day: 1, billing_email: `${nombre.toLowerCase()}@cliente.test` });
  updateWorkspace(ws.id, { billing_tax_id: 'A11111119', billing_address: 'Calle Mayor 1, 28001 Madrid', last_billed_period_end: Date.now() });
  if (conContrato) {
    const docs = Object.fromEntries(getDocumentosLegales().map((d) => [d.id, d]));
    registrarAceptacionesLegales(ws.id, docs, { via: 'client_link', ip: '', ua: '', nombre: 'Cliente', userId: null, quoteId: null });
  }
  return ws;
}

async function incorporar(ws: WorkspaceRow, body: Json): Promise<{ status: number; json: Json }> {
  const r = await app.inject({ method: 'POST', url: `/api/workspaces/${ws.id}/dominios-trasladados`, headers, payload: JSON.stringify(body) });
  return { status: r.statusCode, json: r.json() };
}

beforeAll(async () => {
  initDb();
  vi.stubGlobal('fetch', vi.fn(fetchDoble));
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Emisor SL', taxId: 'B12345674', address: 'Calle Mayor 1', paymentTermsDays: 7 });
  setBillingAutomation({ autoGenerate: true, autoIssue: true, emailOnIssue: false });
  for (const d of getDocumentosLegales()) guardarDocumentoLegal(d.id, { version: '1.0', url: `https://nubimio.test/${d.id}` });
  guardarAjustesRegistrador({
    cloudflare: { accountId: CUENTA, token: 'TokenRegistradorCloudflare0123456789abcd' },
    dondominio: { usuario: 'nubimio', clave: 'ClaveDondominio-secreta' },
  });
  for (const [ext, price] of [['es', 1200], ['com', 2000]] as const) {
    const p = createProduct({ name: `Dominio .${ext}`, billing_model: 'subscription', interval: 'yearly', price_cents: price, tax_rate: 21, currency: 'EUR' });
    updateProduct(p.id, { provision: JSON.stringify({ kind: 'domain', extension: ext }) });
    if (ext === 'es') productoEs = p.id;
  }
  const admin = createUser('admin@traslados.test', hashPassword('secreto123'), 'admin');
  const token = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});
beforeEach(() => {
  dd.ordenes.length = 0;
  dd.red = false;
  cfMetodos.length = 0;
});

describe('dominio trasladado a Nubimio', () => {
  it('.es: cuota desde su caducidad, factura 30 días antes y renovación solo al cobrar', async () => {
    const ws = cuenta('Horno');
    const expira = enDias(200);
    dd.dominios.set('horno.es', { status: 'active', tsExpir: fecha(expira) });
    const r = await incorporar(ws, { dominio: 'Horno.es' });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json).toMatchObject({ dominio: 'horno.es', registrador: 'dondominio', expiraAt: expira, subscription: { unit_cents: 1200, started_at: expira, interval: 'yearly' } });
    // Solo se ha leído: nada comprado, trasladado ni renovado, y ningún trabajo que compre.
    expect(dd.ordenes.map((o) => o.orden)).toEqual(['domain/getinfo']);
    expect(negocioAll('SELECT id FROM provision_jobs WHERE workspace_id = ?', ws.id)).toHaveLength(0);
    expect(listAudit({ limit: 20, action: 'domain_transferred_in' })[0].detail).toContain('horno.es');

    const facturas = () => negocioAll<InvoiceRow>('SELECT * FROM workspace_invoices WHERE workspace_id = ?', ws.id);
    renovacionDominioTick(expira - 40 * DAY);
    expect(facturas()).toHaveLength(0);
    renovacionDominioTick(expira - 29 * DAY);
    expect(facturas()).toHaveLength(1);
    expect(facturas()[0]).toMatchObject({ status: 'issued', subtotal_cents: 1200 });
    expect(facturas()[0].lines).toContain('horno.es');

    const renovadas = () => dd.ordenes.filter((o) => o.orden === 'domain/renew');
    await renovacionesDominioTick(expira - 25 * DAY);
    expect(renovadas()).toHaveLength(0);
    // Sus servidores de nombres los eligió el cliente: no se tocan.
    expect(dd.ordenes.some((o) => o.params.updateType === 'nameservers' || o.params.infoType === 'nameservers')).toBe(false);
    updateInvoice(facturas()[0].id, { status: 'paid', paid_at: expira - 24 * DAY });
    await renovacionesDominioTick(expira - 24 * DAY);
    await renovacionesDominioTick(expira - 23 * DAY);
    expect(renovadas()).toHaveLength(1);
    expect(renovadas()[0].params.curExpDate).toBe(fecha(expira).replace(/-/g, ''));
  });

  it('.com en Cloudflare: el año del traslado no se vuelve a cobrar y Cloudflare solo renueva lo cobrado', async () => {
    const ws = cuenta('Taller');
    const expira = enDias(600);
    cf.set('taller.com', { status: 'active', expires_at: new Date(expira).toISOString(), auto_renew: true });
    const r = await incorporar(ws, { dominio: 'taller.com' });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json).toMatchObject({ registrador: 'cloudflare', subscription: { unit_cents: 2000, started_at: expira } });
    expect(cfMetodos).toEqual(['GET']);
    renovacionDominioTick(Date.now() + 365 * DAY);
    const facturas = () => negocioAll<{ id: string }>('SELECT id FROM workspace_invoices WHERE workspace_id = ?', ws.id);
    expect(facturas()).toHaveLength(0);
    // Llega con la renovación automática que tenía el cliente: se apaga hasta que pague.
    await renovacionesDominioTick(Date.now());
    expect(cf.get('taller.com')!.auto_renew).toBe(false);
    renovacionDominioTick(expira - 30 * DAY);
    expect(facturas()).toHaveLength(1);
    await renovacionesDominioTick(expira - 25 * DAY);
    expect(cf.get('taller.com')!.auto_renew).toBe(false);
    updateInvoice(facturas()[0].id, { status: 'paid', paid_at: expira - 24 * DAY });
    await renovacionesDominioTick(expira - 24 * DAY);
    expect(cf.get('taller.com')!.auto_renew).toBe(true);
  });

  it('dos dominios trasladados mantienen su cuota aunque cambie el orden de las cuotas', async () => {
    const ws = cuenta('DosIdentidades');
    dd.dominios.set('identidadprimera.es', { status: 'active', tsExpir: fecha(enDias(200)) });
    dd.dominios.set('identidadsegunda.es', { status: 'active', tsExpir: fecha(enDias(300)) });
    const a = await incorporar(ws, { dominio: 'identidadprimera.es', unitCents: 1200 });
    const b = await incorporar(ws, { dominio: 'identidadsegunda.es', unitCents: 1900 });
    expect([a.status, b.status]).toEqual([201, 201]);
    // Un traslado incorporado con fecha anterior o la reparación de una fecha de
    // alta no debe cambiar la identidad del dominio que cobra cada cuota.
    negocioRun('UPDATE workspace_subscriptions SET created_at = ? WHERE id = ?', 100, b.json.subscription.id);
    expect(cuotaDelDominio(ws.id, 'identidadprimera.es')?.id).toBe(a.json.subscription.id);
    expect(cuotaDelDominio(ws.id, 'identidadsegunda.es')?.id).toBe(b.json.subscription.id);
    expect(dd.ordenes.map((o) => o.orden)).toEqual(['domain/getinfo', 'domain/getinfo']);
    renovacionDominioTick(enDias(200) - 29 * DAY);
    const facturas = negocioAll<InvoiceRow>('SELECT * FROM workspace_invoices WHERE workspace_id = ?', ws.id);
    expect(facturas).toHaveLength(1);
    expect(facturas[0].subtotal_cents).toBe(1200);
    expect(facturas[0].lines).toContain('identidadprimera.es');
    expect(facturas[0].lines).not.toContain('identidadsegunda.es');
  });

  it('incluido en un plan: cuota a 0 €', async () => {
    dd.dominios.set('plan.es', { status: 'active', tsExpir: fecha(enDias(100)) });
    expect((await incorporar(cuenta('Plan'), { dominio: 'plan.es', unitCents: 0 })).json.subscription.unit_cents).toBe(0);
  });

  it('no crea nada si falta el contrato, el traslado no ha terminado o la caducidad está cerca', async () => {
    const ws = cuenta('Nada');
    dd.dominios.set('curso.es', { status: 'transfer-pending', tsExpir: fecha(enDias(100)) });
    dd.dominios.set('cerca.es', { status: 'active', tsExpir: fecha(enDias(20)) });
    dd.dominios.set('firma.es', { status: 'active', tsExpir: fecha(enDias(100)) });
    expect((await incorporar(cuenta('SinFirma', false), { dominio: 'firma.es' })).json.code).toBe('sin_contrato');
    expect((await incorporar(ws, { dominio: 'curso.es' })).json.code).toBe('traslado_en_curso');
    expect((await incorporar(ws, { dominio: 'cerca.es' })).json.code).toBe('caducidad_proxima');
    expect((await incorporar(ws, { dominio: 'ajeno.es' })).json.code).toBe('no_trasladado');
    expect((await incorporar(ws, { dominio: 'asador.net' })).json.code).toBe('dominio_no_valido');
    expect((await incorporar(ws, { dominio: 'a,b.es' })).status).toBe(400);
    // Sin respuesta no se sabe si está: no se dice que no lo esté.
    dd.red = true;
    expect((await incorporar(ws, { dominio: 'firma.es' })).json.code).toBe('registrador_red');
    expect(listSubscriptions(ws.id)).toHaveLength(0);
    expect(negocioGet('SELECT id FROM registros_dominio WHERE workspace_id = ?', ws.id)).toBeUndefined();
  });

  it('un dominio no entra dos veces, ni con una cuota que no se sabría de quién es', async () => {
    const ws = cuenta('Doble');
    dd.dominios.set('doble.es', { status: 'active', tsExpir: fecha(enDias(100)) });
    expect((await incorporar(ws, { dominio: 'doble.es' })).status).toBe(201);
    expect((await incorporar(cuenta('Otra'), { dominio: 'doble.es' })).json.code).toBe('dominio_existente');
    // Un segundo dominio de la misma cuenta sí, cada uno con su cuota.
    dd.dominios.set('segundo.es', { status: 'active', tsExpir: fecha(enDias(300)) });
    expect((await incorporar(ws, { dominio: 'segundo.es' })).status).toBe(201);

    // Cuota creada antes a mano, sin dominio: se deshace todo.
    const manual = cuenta('Manual');
    createSubscription({ workspace_id: manual.id, product_id: productoEs, service_id: null, qty: 1, unit_cents: 1200, currency: 'EUR', interval: 'yearly', status: 'active', anchor_day: 1, started_at: enDias(90), cancelled_at: null });
    dd.dominios.set('manual.es', { status: 'active', tsExpir: fecha(enDias(100)) });
    expect((await incorporar(manual, { dominio: 'manual.es' })).json.code).toBe('cuotas_sin_cuadrar');
    expect(listSubscriptions(manual.id)).toHaveLength(1);
    expect(negocioGet("SELECT id FROM registros_dominio WHERE dominio = 'manual.es'")).toBeUndefined();
  });
});
