/**
 * Aprovisionamiento, lanzamiento y ampliaciones: lo que activa cada producto del
 * catálogo al iniciarse el servicio de un presupuesto (plan, cuota, IA, correo),
 * idempotente y con reintentos para Mailway; «Lanzar cliente» en sus tres modos;
 * las ampliaciones desde el Área de clientes, y que el cliente nunca ve la
 * instantánea `provision` ni lo de otra cuenta.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import {
  closeDb,
  createPlan,
  createUser,
  createWorkspaceRow,
  getWorkspace,
  initDb,
  insertApiToken,
  insertPortalKey,
  listAudit,
  listSubscriptions,
  listWorkspaceAlerts,
  negocioAll,
  setSetting,
  transaction,
} from '../src/db';
import { ponerEnEspera, quitarEspera } from '../src/espera';
import { MAILWAY_SETTING, resetMailwayCaches } from '../src/mailway';
import { generatePortalKey } from '../src/portalauth';
import { MAIL_MAX_ATTEMPTS, enqueueProvisionJobsTx, listProvisionJobs, runProvisionJobs } from '../src/provision';
import { QuoteRow, acceptQuote, getQuote, quotePublicUrl, saveQuoteSettings } from '../src/quotes';
import { createRequest } from '../src/requests';
import type { PlanRow, UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

let app: FastifyInstance;
let admin: Record<string, string>;
let portalKey = '';
let plan: PlanRow;
let wsA: WorkspaceRow;
let ownerA: UserRow;
let wsB: WorkspaceRow;
let ownerB: UserRow;
const prod: Record<string, string> = {};

function bearerFor(user: UserRow): Record<string, string> {
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: user.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secret}` };
}

async function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) {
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

const portal = (u: UserRow) => ({ authorization: `Bearer ${portalKey}`, 'x-portal-user': u.id });

async function producto(body: Record<string, unknown>): Promise<string> {
  const r = await call('POST', '/api/products', admin, { priceCents: 1000, ...body });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.product.id;
}

/** Presupuesto creado y enviado por la API de administración. */
async function presupuesto(body: Record<string, unknown>): Promise<Json> {
  let r = await call('POST', '/api/quotes', admin, { customerName: 'Cliente SL', title: 'Servicios', email: 'cliente@cliente.test', ...body });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  r = await call('POST', `/api/quotes/${r.json.quote.id}/send`, admin, { sendEmail: false });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.quote;
}

const aceptar = (version: number) => ({ version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, Madrid', country: 'ES', acceptTerms: true as const, ...ACEPTA_LEGAL });
const jobsDe = (quoteId: string) => listProvisionJobs({ quoteId });

beforeAll(async () => {
  initDb();
  configurarLegal();
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  const adminUser = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  admin = { cookie: `skyway_token=${signToken(adminUser.id)}`, 'sec-fetch-site': 'same-origin' };
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  resetMailwayCaches();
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
  wsA = createWorkspaceRow('Cuenta A', { billing_email: 'a@cuenta-a.test' });
  ownerA = createUser('dueno@cuenta-a.test', hashPassword('secreto123'), 'owner', wsA.id);
  wsB = createWorkspaceRow('Cuenta B', { billing_email: 'b@cuenta-b.test' });
  ownerB = createUser('dueno@cuenta-b.test', hashPassword('secreto123'), 'owner', wsB.id);
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});

beforeEach(() => {
  mw.down = false;
});

describe('catálogo: provision y portalOffer', () => {
  it('valida la forma, el plan y el modelo de cobro', async () => {
    const malos: Record<string, unknown>[] = [
      { provision: { kind: 'hosting_plan', planId: 'pln_no_existe' } },
      { provision: { kind: 'resources' } },
      { provision: { kind: 'resources', cpuCores: -1 } },
      { provision: { kind: 'resources', memoryMb: 1.5 } },
      { provision: { kind: 'mail', mailPlanId: 'x'.repeat(61) } },
      { provision: { kind: 'ai', budgetCentsMonth: 10_000_001 } },
      { provision: { kind: 'otro' } },
      { billingModel: 'metered', meter: 'unit', interval: 'metered', provision: { kind: 'ai' } },
      { billingModel: 'metered', meter: 'unit', interval: 'metered', portalOffer: true },
    ];
    for (const extra of malos) {
      const r = await call('POST', '/api/products', admin, { name: 'Malo', priceCents: 100, ...extra });
      expect(r.status, JSON.stringify(extra)).toBe(400);
    }
    const archivado = createPlan('Viejo', { ...plan, archived: 1, is_default: 0 });
    const r = await call('POST', '/api/products', admin, { name: 'Malo', provision: { kind: 'hosting_plan', planId: archivado.id } });
    expect(r.status).toBe(400);
  });

  it('se guarda, se devuelve y se cambia (POST, GET, PATCH)', async () => {
    prod.plan = await producto({ name: 'Alojamiento Pro', billingModel: 'subscription', interval: 'monthly', priceCents: 2900, provision: { kind: 'hosting_plan', planId: plan.id }, portalOffer: true });
    prod.recursos = await producto({ name: 'Núcleo extra', billingModel: 'subscription', interval: 'monthly', priceCents: 500, provision: { kind: 'resources', cpuCores: 1, memoryMb: 1024 }, portalOffer: true });
    prod.ia = await producto({ name: 'Agente de IA', billingModel: 'subscription', interval: 'monthly', priceCents: 1500, provision: { kind: 'ai', budgetCentsMonth: 2000 } });
    prod.correo = await producto({ name: 'Correo profesional', billingModel: 'subscription', interval: 'yearly', priceCents: 6000, provision: { kind: 'mail', mailPlanId: 'pln_2' } });
    prod.web = await producto({ name: 'Diseño web', priceCents: 90000 });
    const lista = await call('GET', '/api/products', admin);
    const recursos = lista.json.products.find((p: Json) => p.id === prod.recursos);
    expect(recursos.provision).toEqual({ kind: 'resources', cpuCores: 1, memoryMb: 1024 });
    expect(recursos.portal_offer).toBe(1);
    expect(lista.json.products.find((p: Json) => p.id === prod.web)).toMatchObject({ provision: { kind: 'none' }, portal_offer: 0 });
    // Un producto que aprovisiona no puede pasar a ser por uso.
    const mal = await call('PATCH', `/api/products/${prod.recursos}`, admin, { billingModel: 'metered', meter: 'unit' });
    expect(mal.status).toBe(400);
    const ok = await call('PATCH', `/api/products/${prod.ia}`, admin, { portalOffer: true });
    expect(ok.status).toBe(200);
    expect(ok.json.product.portal_offer).toBe(1);
    expect(ok.json.product).toMatchObject({ price_cents: 1500, billing_model: 'subscription', interval: 'monthly', active: 1 });
  });
});

describe('presupuesto: instantánea y activación', () => {
  let q: Json;

  it('la línea congela la provision del producto; el portal no la ve', async () => {
    q = await presupuesto({
      email: 'ana@nueva.test',
      customerName: 'Nueva SL',
      lines: [
        { label: 'Alojamiento Pro', qty: 1, unitCents: 2900, period: 'monthly', productId: prod.plan },
        { label: 'Núcleo extra', qty: 2, unitCents: 500, period: 'monthly', productId: prod.recursos },
        { label: 'Agente de IA', qty: 1, unitCents: 1500, period: 'monthly', productId: prod.ia },
        { label: 'Correo', qty: 1, unitCents: 6000, period: 'yearly', productId: prod.correo },
        { label: 'Sin catálogo', qty: 1, unitCents: 100, period: 'once', provision: { kind: 'ai', budgetCentsMonth: 99999 } },
      ],
    });
    expect(q.lines[1].provision).toEqual({ kind: 'resources', cpuCores: 1, memoryMb: 1024 });
    // Lo que diga la petición no cuenta: solo el catálogo.
    expect(q.lines[4].provision).toBeUndefined();
    expect(q.provisionPlan.map((p: Json) => p.kind)).toEqual(['hosting_plan', 'resources', 'ai', 'mail']);
    expect(q.provisionPlan[1].detail).toContain('+2 núcleos de CPU');
    expect(q.provisionPlan[1].detail).toContain('+2048 MB de memoria');

    const token = quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1];
    const r = await call('GET', `/api/portal/quotes/by-token/${token}`, { authorization: `Bearer ${portalKey}` });
    expect(r.status).toBe(200);
    const texto = JSON.stringify(r.json);
    expect(texto).not.toContain('provision');
    expect(texto).not.toContain('hosting_plan');
    expect(texto).not.toContain('productId');

    // Cambiar el producto después no toca la versión enviada.
    await call('PATCH', `/api/products/${prod.recursos}`, admin, { provision: { kind: 'resources', cpuCores: 8 } });
    await call('PATCH', `/api/products/${prod.recursos}`, admin, { provision: { kind: 'resources', cpuCores: 1, memoryMb: 1024 } });
  });

  it('aceptar y cobrar deja la cuenta como debe: plan, cuota, IA y correo', async () => {
    const res = acceptQuote(getQuote(q.id)!, aceptar(q.version), { via: 'client_link', ip: '203.0.113.1', ua: 'pruebas' });
    // Hay un pago al aceptar y el inicio es «al cobrar»: todavía no se activa nada.
    const antes = getWorkspace(res.quote.workspace_id!)!;
    expect(antes.plan_id).toBeNull();
    expect(antes.ai_enabled).toBe(0);
    expect(jobsDe(q.id)).toHaveLength(0);
    expect(listSubscriptions(antes.id)).toHaveLength(0);
    const cobro = await call('POST', `/api/quotes/${q.id}/paid`, admin, {});
    expect(cobro.status, JSON.stringify(cobro.json)).toBe(200);
    const ws = getWorkspace(res.quote.workspace_id!)!;
    // Lo local ya está hecho al volver del cobro.
    expect(ws.plan_id).toBe(plan.id);
    expect(ws.cpu_cores).toBe(4);
    expect(ws.memory_mb).toBe(4096);
    expect(ws.disk_mb).toBeNull();
    expect(ws.ai_enabled).toBe(1);
    expect(ws.ai_budget_cents_month).toBe(2000);
    const recursos = jobsDe(q.id).find((j) => j.kind === 'resources')!;
    expect(JSON.parse(recursos.result!)).toEqual({ before: { cpuCores: 2, memoryMb: 2048 }, after: { cpuCores: 4, memoryMb: 4096 } });
    expect(listSubscriptions(ws.id)).toHaveLength(4);
    // El correo, en segundo plano.
    await runProvisionJobs();
    const cliente = mw.clients.find((c) => c.externalRef === `skyway:workspace:${ws.id}`)!;
    expect(cliente).toBeTruthy();
    expect(cliente.planId).toBe('pln_2');
    expect(jobsDe(q.id).every((j) => j.status === 'done')).toBe(true);
    expect(getQuote(q.id)!.provision_notified_at).toBeTruthy();
    const eventos = negocioAll<{ type: string; message: string }>('SELECT type, message FROM quote_events WHERE quote_id = ?', q.id);
    expect(eventos.filter((e) => e.type === 'provision').length).toBeGreaterThanOrEqual(4);
    const audit = listAudit({ action: 'provision_done' });
    expect(audit.some((a) => a.target_type === 'workspace' && a.target_id === ws.id)).toBe(true);
  });

  it('es idempotente: ejecutar otra vez ni duplica ni suma dos veces', async () => {
    const ws0 = getWorkspace(getQuote(q.id)!.workspace_id!)!;
    const quote = getQuote(q.id)!;
    const lineas = JSON.parse(quote.lines);
    expect(transaction(() => enqueueProvisionJobsTx(q.id, ws0.id, lineas))).toBe(0);
    await runProvisionJobs({ force: true });
    await runProvisionJobs({ now: Date.now() + 365 * 86_400_000 });
    const r = await call('POST', `/api/quotes/${q.id}/activate-recurring`, admin, {});
    expect(r.status).toBe(200);
    expect(r.json.activated).toBe(false);
    const ws = getWorkspace(ws0.id)!;
    expect(ws.cpu_cores).toBe(4);
    expect(ws.ai_budget_cents_month).toBe(2000);
    expect(jobsDe(q.id)).toHaveLength(4);
    expect(mw.clients.filter((c) => c.externalRef === `skyway:workspace:${ws.id}`)).toHaveLength(1);
    // Hecho: ni se reintenta ni se cancela.
    const job = jobsDe(q.id)[0];
    expect((await call('POST', `/api/provision/jobs/${job.id}/retry`, admin, {})).json.code).toBe('provision_job_not_retryable');
    expect((await call('POST', `/api/provision/jobs/${job.id}/cancel`, admin, {})).json.code).toBe('provision_job_done');
  });

  it('el cobro de correo con buzones gestionados los aplica al crear el cliente con el nuevo contrato de Mailway', async () => {
    mw.contratadosEnAltaSoportado = true;
    resetMailwayCaches();
    try {
      const productoCorreo = await producto({ name: 'Correo contratado por unidades', billingModel: 'subscription', interval: 'yearly', priceCents: 5000, mailboxes: 2, provision: { kind: 'mail', mailPlanId: 'pln_2' } });
      const ws = createWorkspaceRow('Cuenta correo gestionado', { billing_email: 'gestionado@correo.test' });
      const qq = await presupuesto({ workspaceId: ws.id, email: 'gestionado@correo.test', recurringStart: 'on_payment', lines: [{ label: 'Correo', qty: 1, unitCents: 5000, period: 'yearly', productId: productoCorreo }] });
      acceptQuote(getQuote(qq.id)!, aceptar(qq.version), { via: 'client_link', ip: '', ua: '' });
      expect(mw.clients.some((c) => c.externalRef === `skyway:workspace:${ws.id}`)).toBe(false);
      expect((await call('POST', `/api/quotes/${qq.id}/paid`, admin, {})).status).toBe(200);
      await runProvisionJobs({ quoteId: qq.id });
      const cliente = mw.clients.find((c) => c.externalRef === `skyway:workspace:${ws.id}`)!;
      expect(cliente.buzonesContratados).toBe(2);
      expect(cliente.planId).toBe('pln_2');
      expect(mw.calls.some((x) => x.path === '/api/integrations/clients/ensure' && (x.body as Json).externalRef === cliente.externalRef && (x.body as Json).buzonesContratados === 2)).toBe(true);
      expect(jobsDe(qq.id)[0].status).toBe('done');
    } finally {
      mw.contratadosEnAltaSoportado = false;
      resetMailwayCaches();
    }
  });

  it('el correo con Mailway caído se reintenta y acaba en failed con aviso; el reintento manual lo arregla', async () => {
    mw.down = true;
    const qq = await presupuesto({ workspaceId: wsB.id, email: 'b@cuenta-b.test', recurringStart: 'on_accept', lines: [{ label: 'Correo', qty: 1, unitCents: 6000, period: 'yearly', productId: prod.correo }] });
    acceptQuote(getQuote(qq.id)!, aceptar(qq.version), { via: 'client_link', ip: '', ua: '' });
    await runProvisionJobs();
    let job = jobsDe(qq.id)[0];
    expect(job.status).toBe('pending');
    expect(job.attempts).toBe(1);
    expect(job.next_attempt_at).toBeGreaterThan(Date.now());
    // Antes de la espera no se vuelve a intentar.
    await runProvisionJobs();
    expect(jobsDe(qq.id)[0].attempts).toBe(1);
    let t = Date.now();
    for (let i = 0; i < MAIL_MAX_ATTEMPTS; i++) {
      t += 7 * 3_600_000;
      await runProvisionJobs({ now: t });
    }
    job = jobsDe(qq.id)[0];
    expect(job.status).toBe('failed');
    expect(job.attempts).toBe(MAIL_MAX_ATTEMPTS);
    expect(job.last_error).toMatch(/conectar con Mailway/);
    expect(listWorkspaceAlerts(wsB.id).some((a) => a.type === 'quote_provision_failed')).toBe(true);
    expect(listAudit({ action: 'provision_failed' }).length).toBeGreaterThan(0);
    expect(getQuote(qq.id)!.provision_notified_at).toBeNull();
    // El motivo va entre paréntesis sin su punto final: nunca «….).».
    const eventos = negocioAll<{ message: string }>("SELECT message FROM quote_events WHERE quote_id = ? AND type = 'provision'", qq.id).map((e) => e.message);
    expect(eventos.some((m) => m.includes('todavía ('))).toBe(true);
    expect(eventos.some((m) => m.includes('no se ha podido activar ('))).toBe(true);
    expect(eventos.filter((m) => /\.\)/.test(m))).toEqual([]);

    const lista = await call('GET', `/api/provision/jobs?workspaceId=${wsB.id}&status=failed`, admin);
    expect(lista.status).toBe(200);
    expect(lista.json.jobs[0]).toMatchObject({ id: job.id, workspaceName: 'Cuenta B', quoteNumber: qq.number, kind: 'mail', status: 'failed' });

    mw.down = false;
    const r = await call('POST', `/api/provision/jobs/${job.id}/retry`, admin, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.job.status).toBe('done');
    expect(mw.clients.some((c) => c.externalRef === `skyway:workspace:${wsB.id}`)).toBe(true);
  });

  it('con Mailway caído al pagar, se repite al minuto y a los cinco, sin esperar a la tarea periódica; en espera, no', async () => {
    const ws = createWorkspaceRow('Cuenta con espera corta', { billing_email: 'e@cuenta-e.test' });
    const qq = await presupuesto({ workspaceId: ws.id, email: 'e@cuenta-e.test', recurringStart: 'on_accept', lines: [{ label: 'Correo', qty: 1, unitCents: 6000, period: 'yearly', productId: prod.correo }] });
    const job = () => jobsDe(qq.id)[0];
    // Solo el reloj y los temporizadores: aquí nadie llama a `runProvisionJobs` después del pago.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    mw.down = true;
    try {
      acceptQuote(getQuote(qq.id)!, aceptar(qq.version), { via: 'client_link', ip: '', ua: '' });
      await vi.waitFor(() => expect(job()).toMatchObject({ status: 'pending', attempts: 1, last_error: expect.any(String) }));
      await vi.advanceTimersByTimeAsync(50_000);
      expect(job().attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(job()).toMatchObject({ status: 'pending', attempts: 2 }));
      mw.down = false;
      ponerEnEspera('restauracion');
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(job()).toMatchObject({ status: 'pending', attempts: 2 });
      quitarEspera();
      // El aviso perdido en espera lo recupera la tarea periódica: el trabajo sigue anotado y vencido.
      expect(job().next_attempt_at).toBeLessThanOrEqual(Date.now());
      await runProvisionJobs();
      expect(job()).toMatchObject({ status: 'done', attempts: 3 });
    } finally {
      quitarEspera();
      mw.down = false;
      vi.useRealTimers();
    }
  });

  it.each([
    ['con la página de error de Skyway', '/api/public/error/sin-web'],
    ['con el texto de Traefik', null],
  ])('el correo pagado mientras se publica Mailway: un 404 (%s) no es un fallo, se repite', async (cual, pagina) => {
    const ws = createWorkspaceRow(`Cuenta ${cual}`, { billing_email: 'c@cuenta-c.test' });
    const qq = await presupuesto({ workspaceId: ws.id, email: 'c@cuenta-c.test', recurringStart: 'on_accept', lines: [{ label: 'Correo', qty: 1, unitCents: 6000, period: 'yearly', productId: prod.correo }] });
    // En la dirección pública contesta Traefik. Su respuesta es la que da de verdad la ruta de la página de error.
    const deTraefik = async (_url: unknown, init?: RequestInit) => {
      if (!pagina) return new Response('404 page not found\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
      const r = await app.inject({ method: 'GET', url: pagina, headers: { accept: new Headers(init?.headers).get('accept') ?? '*/*' } });
      return new Response(r.body, { status: r.statusCode, headers: { 'content-type': String(r.headers['content-type']) } });
    };
    vi.stubGlobal('fetch', vi.fn(deTraefik));
    try {
      acceptQuote(getQuote(qq.id)!, aceptar(qq.version), { via: 'client_link', ip: '', ua: '' });
      await runProvisionJobs();
      expect(jobsDe(qq.id)[0]).toMatchObject({ status: 'pending', attempts: 1, last_error: expect.stringContaining('Mailway no responde') });
      expect(listWorkspaceAlerts(ws.id).filter((a) => a.type === 'quote_provision_failed')).toEqual([]);
    } finally {
      vi.stubGlobal('fetch', vi.fn(fakeFetch));
    }
    await runProvisionJobs({ now: Date.now() + 7 * 3_600_000 });
    expect(jobsDe(qq.id)[0].status).toBe('done');
    expect(mw.clients.filter((c) => c.externalRef === `skyway:workspace:${ws.id}`)).toHaveLength(1);
  });

  it('con inicio manual no se activa nada hasta «Activar»; un presupuesto sin cuotas también se activa', async () => {
    const qq = await presupuesto({
      workspaceId: wsA.id,
      email: 'a@cuenta-a.test',
      recurringStart: 'manual',
      lines: [{ label: 'Ampliación', qty: 1, unitCents: 500, period: 'once', productId: prod.recursos }],
    });
    acceptQuote(getQuote(qq.id)!, aceptar(qq.version), { via: 'client_link', ip: '', ua: '' });
    expect(jobsDe(qq.id)).toHaveLength(0);
    expect(getWorkspace(wsA.id)!.cpu_cores).toBeNull();
    const r = await call('POST', `/api/quotes/${qq.id}/activate-recurring`, admin, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.activated).toBe(true);
    const ws = getWorkspace(wsA.id)!;
    expect(ws.cpu_cores).toBe(2); // 1 de respaldo + 1
    expect(jobsDe(qq.id)[0].status).toBe('done');
  });

  it('cancelar un trabajo pendiente', async () => {
    mw.down = true;
    const qq = await presupuesto({ workspaceId: wsA.id, email: 'a@cuenta-a.test', recurringStart: 'on_accept', lines: [{ label: 'Correo', qty: 1, unitCents: 6000, period: 'yearly', productId: prod.correo }] });
    acceptQuote(getQuote(qq.id)!, aceptar(qq.version), { via: 'client_link', ip: '', ua: '' });
    await runProvisionJobs();
    const job = jobsDe(qq.id)[0];
    const r = await call('POST', `/api/provision/jobs/${job.id}/cancel`, admin, {});
    expect(r.status).toBe(200);
    expect(r.json.job.status).toBe('cancelled');
    expect((await call('POST', '/api/provision/jobs/prv_no/cancel', admin, {})).status).toBe(404);
  });
});

describe('POST /api/launch', () => {
  it('borrador para un cliente nuevo, con las líneas del catálogo', async () => {
    const r = await call('POST', '/api/launch', admin, {
      customer: { name: 'Lanzada SL', email: 'hola@lanzada.test' },
      items: [{ productId: prod.web, qty: 1 }, { productId: prod.recursos, qty: 3, unitCents: 400 }],
      mode: 'draft',
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ sent: false, accepted: false, warnings: [] });
    expect(r.json.quote.status).toBe('draft');
    expect(r.json.quote.title).toBe('Alta de servicios');
    expect(r.json.quote.lines[0]).toMatchObject({ label: 'Diseño web', unitCents: 90000, period: 'once', taxRate: 21 });
    expect(r.json.quote.lines[1]).toMatchObject({ qty: 3, unitCents: 400, period: 'monthly', provision: { kind: 'resources' } });
  });

  it('exige una cuenta o un cliente nuevo, y al menos una línea; rechaza productos por uso', async () => {
    expect((await call('POST', '/api/launch', admin, { items: [{ productId: prod.web, qty: 1 }], mode: 'draft' })).status).toBe(400);
    expect((await call('POST', '/api/launch', admin, { workspaceId: wsA.id, customer: { name: 'X', email: 'x@x.test' }, items: [{ productId: prod.web, qty: 1 }], mode: 'draft' })).status).toBe(400);
    expect((await call('POST', '/api/launch', admin, { workspaceId: wsA.id, items: [], mode: 'draft' })).status).toBe(400);
    const medido = await producto({ name: 'Por uso', billingModel: 'metered', meter: 'unit', interval: 'metered' });
    const r = await call('POST', '/api/launch', admin, { workspaceId: wsA.id, items: [{ productId: medido, qty: 1 }], mode: 'draft' });
    expect(r.status).toBe(400);
    expect(r.json.errors['items.0.productId']).toBeTruthy();
  });

  it('enviar a una cuenta existente sin correo configurado: queda enviado y avisa', async () => {
    const r = await call('POST', '/api/launch', admin, { workspaceId: wsA.id, items: [{ productId: prod.web, qty: 1 }], mode: 'send' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.quote).toMatchObject({ status: 'sent', workspaceId: wsA.id, email: 'a@cuenta-a.test', title: 'Ampliación de servicios' });
    expect(r.json.sent).toBe(false);
    expect(r.json.warnings.length).toBe(1);
    expect(r.json.url).toContain('/presupuesto/');
  });

  it('activar ya un cliente nuevo: cuenta, cuotas y servicios', async () => {
    const r = await call('POST', '/api/launch', admin, {
      customer: { name: 'Activa SL', email: 'hola@activa.test', taxId: 'B11111119', address: 'Calle 1' },
      items: [{ productId: prod.plan, qty: 1 }, { productId: prod.ia, qty: 2 }],
      mode: 'activate',
      acceptedBy: 'Llamada con Ana',
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.accepted).toBe(true);
    expect(r.json.account.created).toBe(true);
    expect(r.json.quote.status).toBe('accepted');
    const ws = getWorkspace(r.json.quote.workspaceId)!;
    expect(ws.name).toBe('Activa SL');
    expect(ws.plan_id).toBe(plan.id);
    expect(ws.ai_enabled).toBe(1);
    expect(ws.ai_budget_cents_month).toBe(4000);
    expect(listSubscriptions(ws.id)).toHaveLength(2);
    expect(r.json.quote.provisionPlan).toHaveLength(2);
  });

  it('activar ya una ampliación de una cuenta existente suma a lo que tenía', async () => {
    const antes = getWorkspace(wsA.id)!.cpu_cores!;
    const r = await call('POST', '/api/launch', admin, { workspaceId: wsA.id, items: [{ productId: prod.recursos, qty: 1 }], mode: 'activate' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.accepted).toBe(true);
    expect(r.json.account.created).toBe(false);
    expect(getWorkspace(wsA.id)!.cpu_cores).toBe(antes + 1);
  });

  it('opciones del lanzamiento', async () => {
    const r = await call('GET', '/api/launch/options', admin);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.products.some((p: Json) => p.id === prod.recursos && p.provision.kind === 'resources')).toBe(true);
    expect(r.json.plans.some((p: Json) => p.id === plan.id)).toBe(true);
    expect(r.json.mail.configured).toBe(true);
    expect(r.json.mail.plans.map((p: Json) => p.id)).toEqual(['pln_1', 'pln_2']);
    expect(r.json).toMatchObject({ canSendMail: false, portalUrl: 'https://www.nubimio.test', ai: { geminiConfigured: false, anthropicConfigured: false } });
    expect(r.json.quoteDefaults.validDays).toBe(30);
  });
});

describe('qué tiene la cuenta', () => {
  it('administración y propietario la ven; otra cuenta no', async () => {
    const r = await call('GET', `/api/workspaces/${wsA.id}/services`, admin);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.account).toMatchObject({ id: wsA.id, name: 'Cuenta A' });
    expect(r.json.quota.cpuCores).toBe(getWorkspace(wsA.id)!.cpu_cores);
    expect(r.json.mail).toMatchObject({ configured: true });
    expect(r.json.ai).toHaveProperty('maxKeys');
    expect(typeof r.json.pendingJobs).toBe('number');
    const own = await call('GET', `/api/workspaces/${wsA.id}/services`, bearerFor(ownerA));
    expect(own.status).toBe(200);
    expect(own.json.openQuotes.every((q: Json) => q.status !== 'draft')).toBe(true);
    expect((await call('GET', `/api/workspaces/${wsA.id}/services`, bearerFor(ownerB))).status).toBe(403);
  });
});

describe('solicitud → presupuesto con meta.items', () => {
  it('rellena las líneas con los productos pedidos', async () => {
    const req = createRequest({
      kind: 'change',
      source: 'portal',
      name: 'Ana',
      email: 'a@cuenta-a.test',
      message: 'Quiero ampliar.',
      meta: { items: [JSON.stringify({ productId: prod.recursos, name: 'Núcleo extra', qty: 2 }), JSON.stringify({ productId: 'prd_no', name: 'Ya no', qty: 1 })] },
      workspaceId: wsA.id,
    });
    const r = await call('POST', `/api/requests/${req.id}/quote`, admin, {});
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.quote.lines).toHaveLength(1);
    expect(r.json.quote.lines[0]).toMatchObject({ productId: prod.recursos, qty: 2, period: 'monthly' });
    expect(r.json.quote.notesInternal).toContain('Ya no');
  });
});

describe('Área de clientes: catálogo y ampliaciones', () => {
  it('el catálogo solo trae lo ofrecido, a precio de venta', async () => {
    const r = await call('GET', `/api/portal/accounts/${wsA.id}/catalog`, portal(ownerA));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const ids = r.json.items.map((i: Json) => i.id);
    expect(ids).toContain(prod.recursos);
    expect(ids).not.toContain(prod.web);
    expect(ids).not.toContain(prod.correo);
    expect(r.json.items.find((i: Json) => i.id === prod.recursos)).toMatchObject({ kind: 'resources', priceCents: 500, interval: 'monthly', taxRate: 21 });
    expect(JSON.stringify(r.json)).not.toContain('cpuCores');
    expect(r.json.autoQuote).toBe(false);
  });

  it('otra cuenta: 403 en las dos rutas', async () => {
    expect((await call('GET', `/api/portal/accounts/${wsA.id}/catalog`, portal(ownerB))).status).toBe(403);
    const r = await call('POST', `/api/portal/accounts/${wsA.id}/upgrades`, portal(ownerB), { externalId: 'ampliacion-ajena-1', items: [{ productId: prod.recursos, qty: 1 }] });
    expect(r.status).toBe(403);
    expect((await call('GET', `/api/portal/accounts/${wsA.id}/catalog`, { authorization: `Bearer ${portalKey}` })).status).toBe(403);
  });

  it('un producto no ofrecido: 400 validation', async () => {
    const r = await call('POST', `/api/portal/accounts/${wsA.id}/upgrades`, portal(ownerA), { externalId: 'ampliacion-mala-1', items: [{ productId: prod.web, qty: 1 }] });
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('validation');
    expect(r.json.errors['items.0.productId']).toBeTruthy();
  });

  it('sin presupuesto automático: solicitud idempotente', async () => {
    const body = { externalId: 'ampliacion-0001', items: [{ productId: prod.recursos, qty: 2 }], message: 'Para la campaña.' };
    const r = await call('POST', `/api/portal/accounts/${wsA.id}/upgrades`, portal(ownerA), body);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ created: true, quote: null });
    const otra = await call('POST', `/api/portal/accounts/${wsA.id}/upgrades`, portal(ownerA), body);
    expect(otra.json).toMatchObject({ requestId: r.json.requestId, created: false, quote: null });
    const req = await call('GET', `/api/requests/${r.json.requestId}`, admin);
    expect(req.json.request).toMatchObject({ kind: 'change', source: 'portal', subject: 'Ampliación de servicios', workspaceId: wsA.id });
    expect(JSON.parse(req.json.request.meta.items[0])).toEqual({ productId: prod.recursos, name: 'Núcleo extra', qty: 2 });
  });

  it('con presupuesto automático: se crea y se envía, una sola vez', async () => {
    saveQuoteSettings({ autoQuoteUpgrades: true });
    const ajustes = await call('GET', '/api/quotes/settings', admin);
    expect(ajustes.json.autoQuoteUpgrades).toBe(true);
    const body = { externalId: 'ampliacion-0002', items: [{ productId: prod.recursos, qty: 1 }, { productId: prod.ia, qty: 1 }] };
    const r = await call('POST', `/api/portal/accounts/${wsA.id}/upgrades`, portal(ownerA), body);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.created).toBe(true);
    expect(r.json.quote).toMatchObject({ status: 'sent' });
    const q: QuoteRow = getQuote(r.json.quote.id)!;
    expect(q.workspace_id).toBe(wsA.id);
    expect(q.request_id).toBe(r.json.requestId);
    const otra = await call('POST', `/api/portal/accounts/${wsA.id}/upgrades`, portal(ownerA), body);
    expect(otra.json).toMatchObject({ created: false, quote: { id: q.id } });
    expect(negocioAll('SELECT id FROM quotes WHERE request_id = ?', r.json.requestId)).toHaveLength(1);
    // El cliente lo ve en sus presupuestos, sin la instantánea.
    const vista = await call('GET', `/api/portal/accounts/${wsA.id}/quotes/${q.id}`, portal(ownerA));
    expect(vista.status, JSON.stringify(vista.json)).toBe(200);
    expect(JSON.stringify(vista.json)).not.toContain('provision');
    saveQuoteSettings({ autoQuoteUpgrades: false });
  });
});
