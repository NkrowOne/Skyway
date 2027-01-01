/**
 * Fin del contrato (decisión de Dirección, 23-12-2026): hasta la fecha elegida
 * todo sigue igual; ese día se retiran la web, el acceso al correo y la IA sin
 * borrar nada, y se puede deshacer mientras no se haya pedido la supresión.
 *
 * Docker y Mailway son dobles: parar y arrancar solo se anotan.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const correo = vi.hoisted(() => ({ falla: false, enviados: [] as { to: string; subject: string; kind?: string; paragraphs: string[] }[] }));
vi.mock('../src/brandmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/brandmail')>()),
  canSendMail: () => true,
  sendBrandMail: async (m: { to: string; subject: string; kind?: string; paragraphs: string[] }) => {
    if (correo.falla) return { ok: false as const, error: 'sin servicio' };
    correo.enviados.push(m);
    return { ok: true as const };
  },
  notifyAdmin: async () => undefined,
}));
vi.mock('../src/correo', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/correo')>()), mailReady: () => true }));
vi.mock('../src/docker/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/docker/client')>()),
  dockerAvailable: async (fresco?: boolean) => !fresco,
}));
vi.mock('../src/routes/services', async (importOriginal) => {
  const db = await import('../src/db');
  return {
    ...(await importOriginal<typeof import('../src/routes/services')>()),
    pararOArrancarServicio: async (_p: unknown, service: { id: string }, action: 'start' | 'stop') => {
      db.setServiceStopped(service.id, action === 'stop');
      return 1;
    },
  };
});

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { generateCycleDraft } from '../src/routes/billing';
import { billingAutomationTick, reactivateWorkspaceIfCurrent } from '../src/billingauto';
import { setBillingAutomation } from '../src/billingsettings';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { cortesImpagoTick } from '../src/corteimpago';
import { corteDeCuenta, TEXTOS_CORTE } from '../src/cortado';
import { crearAlias, crearBuzon } from '../src/cuentacorreo';
import {
  closeDb,
  createInvoice,
  createPlan,
  createProduct,
  createProject,
  createService,
  createSubscription,
  createUser,
  createWorkspaceRow,
  getService,
  getSubscription,
  pausasDeCuota,
  getWorkspace,
  initDb,
  insertApiToken,
  insertMailwayLink,
  insertPortalKey,
  listDeployments,
  listInvoices,
  negocioGet,
  negocioRun,
  transaction,
  setSetting,
  setServiceStopped,
  updateProduct,
  updatePlan,
  updateSubscription,
  updateWorkspace,
  updateWorkspaceAi,
} from '../src/db';
import { triggerDeploy } from '../src/deploy/deployer';
import { cambiarRecepcion, contratosPorRevisar, deshacerFin, finesDeContratoTick, ponerFinDeContrato, terminarContrato, textoFinDeServicios, textoFinPrevisto } from '../src/fincontrato';
import { diaMadrid } from '../src/fechamadrid';
import { finDeContrato, finDeDescarga, guardarDocumentoLegal, registrarFinContrato } from '../src/legal';
import { MAILWAY_SETTING } from '../src/mailway';
import { listarPendientes } from '../src/pendientes';
import { generatePortalKey } from '../src/portalauth';
import { aiKeyBlock, createPortalAiKey } from '../src/portalai';
import { fechaEs, pedirSupresion } from '../src/supresion';
import { hashPassword, randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const DIA = 86_400_000;
const MISMO = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let adminId = '';
/** Firmada en cada petición: los años que pasan en la prueba caducarían una sola. */
const admin = (): Record<string, string> => ({ cookie: `skyway_token=${signToken(adminId)}`, ...MISMO });
let token: Record<string, string> = {};
let portal: Record<string, string> = {};

async function pedir(method: 'GET' | 'POST', url: string, headers: Record<string, string>, payload?: object): Promise<{ status: number; json: Json }> {
  const r = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  return { status: r.statusCode, json: r.json() };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2027, 1, 10, 10) });
  initDb();
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio Pruebas', taxId: 'B12345674', address: 'Calle Mayor 1', email: 'admin@fin.test', paymentTermsDays: 7 });
  setBillingAutomation({ autoGenerate: true, autoIssue: true, emailOnOverdue: true, dunningGraceDays: 14, dunningCancelDays: 45 });
  app = buildApp();
  await app.ready();
  const u = createUser('admin@fin.test', hashPassword('secreto123'), 'admin');
  adminId = u.id;
  const sky = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: u.id, name: 'pruebas', token_hash: hashApiToken(sky), prefix: sky.slice(0, 12), expires_at: null });
  token = { authorization: `Bearer ${sky}` };
  const clave = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  portal = { authorization: `Bearer ${clave}` };
});
afterAll(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});
beforeEach(() => {
  vi.setSystemTime(Date.now() + 61_000); // el límite es de 5 peticiones por minuto
  correo.enviados.length = 0;
  correo.falla = false;
  mw.down = false;
  mw.recepcionSoportada = true;
  mw.fallarRecepcion = false;
  // Las cuentas de los casos anteriores no entran en el ciclo.
  negocioRun("UPDATE workspaces SET status = 'suspended'");
  negocioRun("UPDATE workspace_invoices SET status = 'void' WHERE status = 'issued'");
});

let n = 0;
/** Web, repositorio, base de datos, dos buzones, IA, un plan de pago y dos cuotas. */
async function cuenta() {
  n += 1;
  const nombre = `fin${n}`;
  const plan = createPlan(`Plan ${n}`, { price_cents: 2900, interval: 'monthly', currency: 'EUR', cpu_cores: 64, memory_mb: 65536, disk_mb: 10240, max_projects: 5, max_services: 99, max_members: 5, modules: '[]', is_default: 0, archived: 0, discount_pct: 0 });
  const ws = createWorkspaceRow(nombre, { billing_day: 1, billing_email: `${nombre}@cliente.test`, plan_id: plan.id });
  updateWorkspace(ws.id, { billing_tax_id: 'A11111119', billing_address: 'Calle Mayor 1, 28001 Madrid', last_billed_period_end: Date.now() });
  updateWorkspaceAi(ws.id, { ai_enabled: 1 });
  const titular = createUser(`titular${n}@fin.test`, hashPassword('secreto123'), 'owner', ws.id);
  const p = createProject('Web', `web-fin-${n}`, null, ws.id);
  const web = createService(p.id, 'web', 'web', 'image', { image: 'nginx:1.27.0', port: 80, domains: [] });
  const parada = createService(p.id, 'vieja', 'vieja', 'image', { image: 'nginx:1.27.0', port: 80, domains: [] });
  setServiceStopped(parada.id, true);
  const base = createService(p.id, 'db', 'db', 'database', { engine: 'postgres', version: '16', backupSchedule: 'off' } as never);
  const cuota = (cents: number, interval: 'monthly' | 'yearly', started_at = Date.now()) => {
    const prod = createProduct({ name: `Cuota ${interval} ${n}`, billing_model: 'subscription', interval, price_cents: cents, tax_rate: 21, currency: 'EUR' });
    return createSubscription({ workspace_id: ws.id, product_id: prod.id, service_id: null, qty: 1, unit_cents: cents, currency: 'EUR', interval, status: 'active', anchor_day: 1, started_at, cancelled_at: null }).id;
  };
  const mensual = cuota(1000, 'monthly');
  const correoWs = { id: `cli_${nombre}`, name: nombre, slug: nombre, externalRef: `skyway:workspace:${ws.id}`, suspended: false, planId: 'pln_1' };
  mw.clients.push(correoWs);
  mw.domains.push({ id: `dom_${nombre}`, clientId: correoWs.id, domain: `${nombre}.test`, status: 'active', ownershipVerifiedAt: 1 });
  const { secret } = createPortalAiKey(getWorkspace(ws.id)!, 'web', titular.id);
  return { ws, nombre, web, parada, base, mensual, cuota, correoWs, titular, claveIa: secret };
}
type Cuenta = Awaited<ReturnType<typeof cuenta>>;

// Compara dos borradores idénticos salvo por el cargo. Revierte cada simulación.
function aportacionAlBorrador(wsId: string, patron: string): number {
  const simular = (omitir: boolean) => {
    const revertir = new Error('simulación');
    let subtotal = 0;
    try {
      transaction(() => {
        if (omitir) expect(negocioRun("UPDATE pending_charges SET status = 'cancelled' WHERE workspace_id = ? AND status = 'pending' AND label LIKE ?", wsId, patron)).toBe(1);
        subtotal = generateCycleDraft(getWorkspace(wsId)!)?.subtotal_cents ?? 0;
        throw revertir;
      });
    } catch (error) {
      if (error !== revertir) throw error;
    }
    return subtotal;
  };
  return simular(false) - simular(true);
}

/** Lo que hace Skyway cada 10 minutos. */
async function tareas(): Promise<void> {
  const fin = finesDeContratoTick(Date.now());
  billingAutomationTick(new Date());
  await fin;
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 3));
    await cortesImpagoTick();
  }
}
const parado = (id: string): boolean => !!getService(id)?.stopped_at;
const estado = (c: Cuenta) => ({ web: !parado(c.web.id), base: !parado(c.base.id), vieja: !parado(c.parada.id), correo: !c.correoWs.suspended, cuota: getSubscription(c.mensual)!.status, plan: !!getWorkspace(c.ws.id)!.plan_id });
const EN_MARCHA = { web: true, base: true, vieja: false, correo: true, cuota: 'active', plan: true };
const RETIRADO = { web: false, base: true, vieja: false, correo: false, cuota: 'cancelled', plan: false };
const fin = (c: Cuenta, date?: string) => pedir('POST', `/api/workspaces/${c.ws.id}/fin-contrato`, admin(), { confirm: c.nombre, ...(date ? { date } : {}) });
const deshacer = (c: Cuenta) => pedir('POST', `/api/workspaces/${c.ws.id}/fin-contrato/deshacer`, admin(), { confirm: c.nombre });
const ficha = async (c: Cuenta) => (await pedir('GET', `/api/workspaces/${c.ws.id}/supresion`, admin())).json;
/** Lo que ve el cliente en su Área de clientes. */
const area = async (c: Cuenta) => (await pedir('GET', `/api/portal/accounts/${c.ws.id}/overview`, { ...portal, 'x-portal-user': c.titular.id })).json.account.contractEnd;
const correos = (c: Cuenta, kind: string) => correo.enviados.filter((m) => m.to === `${c.nombre}@cliente.test` && m.kind === kind);

describe('termina ahora', () => {
  it('retira la web, el acceso al correo y la IA, cancela el plan y las cuotas y no borra nada', async () => {
    const c = await cuenta();
    expect(estado(c)).toEqual(EN_MARCHA);
    expect(await ficha(c)).toMatchObject({ finContrato: null, finPrevisto: null, retirados: false, servicios: { web: true, correo: true, ia: true } });
    const r = await fin(c);
    expect([r.status, r.json]).toEqual([200, { finAt: Date.now(), avisado: true, previsto: false }]);
    await tareas();
    expect(estado(c)).toEqual(RETIRADO);
    expect(await ficha(c)).toMatchObject({ finContrato: r.json.finAt, retirados: true, avisado: true });
    expect(mw.clients).toContainEqual(expect.objectContaining({ id: c.correoWs.id }));
    expect(await area(c)).toEqual({ at: r.json.finAt, ended: true, downloadUntil: expect.closeTo(r.json.finAt + 30 * DIA, -4), mailClosedAt: null });
    expect(aiKeyBlock(getWorkspace(c.ws.id)!, true)).toBe('disabled');
    const ia = await pedir('POST', '/gw/anthropic/v1/messages', { 'x-api-key': c.claveIa }, { model: 'claude-haiku-4-5', max_tokens: 5, messages: [] });
    expect([ia.status, JSON.stringify(ia.json)]).toEqual([403, expect.stringContaining('El contrato de la cuenta ha terminado.')]);
    expect((await pedir('POST', `/api/workspaces/${c.ws.id}/keys`, admin(), { name: 'otra' })).json.code).toBe('contract_ended');
    const [aviso] = correos(c, 'legal_fin_contrato');
    expect(aviso.paragraphs[1]).toContain('Desde entonces, tu web ya no está publicada, el acceso a tus buzones está cerrado y tus claves de IA ya no funcionan. No hemos borrado nada.');
    expect(aviso.paragraphs[3]).toContain('La copia no incluye los mensajes de tus buzones.');
  });

  it('nada la vuelve a poner en marcha: ni un despliegue, ni el titular, ni pagar lo que debía', async () => {
    const c = await cuenta();
    await fin(c);
    await tareas();
    const d = triggerDeploy(c.web.id, 'webhook');
    expect(listDeployments(c.web.id)[0]).toMatchObject({ id: d.id, status: 'canceled', error: TEXTOS_CORTE.contrato.retenido });
    const suya = { cookie: `skyway_token=${signToken(c.titular.id)}`, ...MISMO };
    const r = await pedir('POST', `/api/services/${c.web.id}/start`, suya, {});
    expect([r.status, r.json]).toEqual([409, { error: TEXTOS_CORTE.contrato.error, code: 'contract_ended' }]);
    updateWorkspace(c.ws.id, { dunning_stage: 2 });
    reactivateWorkspaceIfCurrent(c.ws.id);
    await tareas();
    expect(getWorkspace(c.ws.id)!.dunning_stage).toBe(0);
    expect(estado(c)).toEqual(RETIRADO);
    expect(corteDeCuenta(c.ws.id)).toBe('contrato');
  });

  it('no se crean buzones ni alias aunque Mailway aún no lo sepa', async () => {
    const c = await cuenta();
    mw.down = true;
    await terminarContrato(c.ws.id);
    mw.down = false;
    const ws = getWorkspace(c.ws.id)!;
    await expect(crearBuzon(ws, { domainId: `dom_${c.nombre}`, localPart: 'nuevo' })).rejects.toMatchObject({ status: 409, code: 'contract_ended' });
    await expect(crearAlias(ws, { domainId: `dom_${c.nombre}`, localPart: 'nuevo', destinations: ['a@b.test'] })).rejects.toMatchObject({ code: 'contract_ended' });
    await tareas();
    expect(c.correoWs.suspended).toBe(true);
  });

  it('se factura hasta ese día y nada más, tampoco el plan', async () => {
    const c = await cuenta();
    vi.setSystemTime(Date.UTC(2027, 5, 1, 10));
    updateWorkspace(c.ws.id, { last_billed_period_end: new Date(2027, 5, 1).getTime() });
    negocioRun('UPDATE workspace_subscriptions SET started_at = ?, status_changed_at = ? WHERE workspace_id = ?', Date.UTC(2027, 4, 1), Date.UTC(2027, 4, 1), c.ws.id);
    vi.setSystemTime(Date.UTC(2027, 5, 16, 0));
    await terminarContrato(c.ws.id);
    vi.setSystemTime(Date.UTC(2027, 6, 1, 10));
    await tareas();
    const primera = listInvoices(c.ws.id);
    expect(primera).toHaveLength(1);
    // Medio mes de los 39 € de plan y cuota.
    expect(primera[0].subtotal_cents).toBeGreaterThan(1900);
    expect(primera[0].subtotal_cents).toBeLessThan(2000);
    for (const mes of [7, 8, 9]) {
      vi.setSystemTime(Date.UTC(2027, mes, 1, 10));
      await tareas();
    }
    expect(listInvoices(c.ws.id)).toHaveLength(1);
  });

  it('una factura sin pagar se reclama sin anunciar una suspensión, y el impago no pasa de ahí', async () => {
    const c = await cuenta();
    await fin(c);
    await tareas();
    createInvoice({ workspace_id: c.ws.id, period_start: 1, period_end: 2, currency: 'EUR', subtotal_cents: 1000, tax_cents: 210, tax_rate: 21, total_cents: 1210, lines: '[]', status: 'issued', number: `F-${c.nombre}`, issued_at: Date.now(), locked: 1 });
    for (let i = 0; i < 70; i++) {
      vi.setSystemTime(Date.now() + DIA);
      await tareas();
    }
    const avisos = correos(c, 'invoice_overdue');
    expect(avisos).toHaveLength(1);
    expect(avisos[0].paragraphs.join(' ')).not.toMatch(/suspend/i);
    expect(getWorkspace(c.ws.id)!.dunning_stage).toBe(1);
    expect((await listarPendientes()).pendientes.filter((p) => p.cuenta?.id === c.ws.id && /sin aviso/i.test(p.titulo))).toEqual([]);
  });

  it('si el correo no sale, se repite sin que nadie lo pida', async () => {
    const c = await cuenta();
    correo.falla = true;
    expect((await fin(c)).json.avisado).toBe(false);
    correo.falla = false;
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await tareas();
    await tareas();
    expect(correos(c, 'legal_fin_contrato')).toHaveLength(1);
  });
});

describe('datos extremos', () => {
  it('dos personas a la vez: un fin, un corte y un correo', async () => {
    const c = await cuenta();
    const [a, b] = await Promise.all([fin(c), fin(c)]);
    expect([a.status, b.status, a.json.finAt === b.json.finAt]).toEqual([200, 200, true]);
    expect(correos(c, 'legal_fin_contrato')).toHaveLength(1);
    const [x, y] = await Promise.all([deshacer(c), deshacer(c)]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    expect(correos(c, 'legal_fin_anulado')).toHaveLength(1);
    await tareas();
    expect(estado(c)).toEqual(EN_MARCHA);
  });

  it('terminar y deshacer varias veces seguidas, con las tareas en marcha, acaba como se pidió la última vez', async () => {
    const c = await cuenta();
    const antes = getSubscription(c.mensual);
    for (let i = 0; i < 4; i++) {
      await terminarContrato(c.ws.id);
      const corte = cortesImpagoTick();
      await deshacerFin(c.ws.id);
      await corte;
    }
    await tareas();
    expect(estado(c)).toEqual(EN_MARCHA);
    expect(getSubscription(c.mensual)).toEqual(antes);
    await terminarContrato(c.ws.id);
    await tareas();
    expect(estado(c)).toEqual(RETIRADO);
  });

  it('una cuenta sin servicios, sin cuotas y sin correo de facturación también termina', async () => {
    const ws = createWorkspaceRow(`Ñandú «Talleres & Hijos» ${'largo '.repeat(20)}`.trim(), { billing_day: 28 });
    expect((await pedir('POST', `/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name })).json).toMatchObject({ code: 'notice_address_needed', error: expect.stringMatching(/^La cuenta no tiene ningún correo/) });
    const r = await pedir('POST', `/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name, noticeVia: 'En persona, hoy' });
    expect([r.status, r.json]).toEqual([200, { finAt: Date.now(), avisado: true, previsto: false }]);
    await tareas();
    expect((await pedir('GET', `/api/workspaces/${ws.id}/supresion`, admin())).json).toMatchObject({ avisado: true, servicios: { web: false, correo: false, ia: false } });
    expect((await pedir('POST', `/api/workspaces/${ws.id}/fin-contrato/deshacer`, admin(), { confirm: ws.name })).json).toEqual({ cuotas: 0, avisado: false });
  });

  it('una cuenta con treinta webs: se paran todas y vuelven todas menos la que ya estaba parada', async () => {
    const c = await cuenta();
    const p = createProject('Muchas', `muchas-${n}`, null, c.ws.id);
    const webs = Array.from({ length: 30 }, (_, i) => createService(p.id, `web${i}`, `web${i}`, 'image', { image: 'nginx:1.27.0', port: 80, domains: [] }).id);
    await fin(c);
    await tareas();
    expect(webs.filter((id) => !parado(id))).toEqual([]);
    await deshacer(c);
    await tareas();
    expect(webs.filter(parado)).toEqual([]);
    expect(estado(c)).toEqual(EN_MARCHA);
  });
});

describe('termina en una fecha', () => {
  it('hasta ese día todo sigue igual, el cliente lo sabe y al acabar se retira', async () => {
    const c = await cuenta();
    vi.setSystemTime(Date.UTC(2028, 0, 10, 10));
    updateWorkspace(c.ws.id, { last_billed_period_end: Date.now() });
    const anual = c.cuota(3900, 'yearly', Date.UTC(2027, 0, 26));
    const r = await fin(c, '2028-01-25');
    // El último instante del 25 de enero en Madrid.
    expect([r.status, r.json]).toEqual([200, { finAt: Date.UTC(2028, 0, 25, 23) - 1, avisado: true, previsto: true }]);
    expect(correos(c, 'legal_fin_previsto')[0].paragraphs[1]).toBe('Los servicios de tu cuenta terminarán el 25 de enero de 2028. Hasta ese día, tu web y tu correo seguirán activos.');
    expect(await area(c)).toMatchObject({ at: r.json.finAt, ended: false });
    expect(await ficha(c)).toMatchObject({ finContrato: null, finPrevisto: r.json.finAt, finMaximo: '2029-01-09', pagadoHasta: '2028-01-25', anualidades: [{ venceAt: new Date(2028, 0, 26).getTime(), anualCents: 3900, facturada: null }] });
    vi.setSystemTime(Date.UTC(2028, 0, 25, 22, 50));
    await tareas();
    expect(estado(c)).toEqual(EN_MARCHA);
    vi.setSystemTime(Date.UTC(2028, 0, 25, 23, 5));
    await tareas();
    expect(estado(c)).toEqual(RETIRADO);
    expect(finDeContrato(c.ws.id)).toBe(r.json.finAt);
    expect(correos(c, 'legal_fin_contrato')[0].paragraphs[1]).toContain('han terminado el 25 de enero de 2028');
    // La anualidad que vencía al día siguiente no se cobra.
    expect(getSubscription(anual)!.status).toBe('cancelled');
    vi.setSystemTime(Date.UTC(2028, 1, 1, 10));
    await tareas();
    expect(listInvoices(c.ws.id).flatMap((f) => JSON.parse(f.lines)).filter((l: Json) => /anual/.test(l.label))).toEqual([]);
  });

  it('de hoy al mismo día del año que viene, y con el nombre de la cuenta', async () => {
    const c = await cuenta();
    vi.setSystemTime(Date.UTC(2028, 1, 20, 10));
    for (const date of ['2028-02-19', '2029-02-20', '2028-02-30']) expect([date, (await fin(c, date)).json.code]).toEqual([date, 'invalid_end_date']);
    expect((await pedir('POST', `/api/workspaces/${c.ws.id}/fin-contrato`, admin(), { confirm: 'otra', date: '2028-02-25' })).json.code).toBe('confirm_mismatch');
    expect((await pedir('POST', `/api/workspaces/${c.ws.id}/fin-contrato`, token, { confirm: c.nombre })).status).toBe(403);
    expect((await pedir('POST', `/api/workspaces/${c.ws.id}/fin-contrato/deshacer`, token, { confirm: c.nombre })).status).toBe(403);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await fin(c, '2029-02-19')).status).toBe(200);
    // Hoy termina hoy.
    expect((await fin(c, '2028-02-20')).json.previsto).toBe(false);
  });

  it('la misma fecha no repite el correo; otra, sí', async () => {
    const c = await cuenta();
    const dia = (mas: number) => new Date(Date.now() + mas * DIA).toISOString().slice(0, 10);
    await ponerFinDeContrato(c.ws.id, dia(10));
    await ponerFinDeContrato(c.ws.id, dia(10));
    expect(correos(c, 'legal_fin_previsto')).toHaveLength(1);
    await ponerFinDeContrato(c.ws.id, dia(12));
    expect(correos(c, 'legal_fin_previsto')).toHaveLength(2);
  });

  it('si antes de esa fecha contrata otra cosa, no se le quita: lo decide una persona', async () => {
    const c = await cuenta();
    await ponerFinDeContrato(c.ws.id, new Date(Date.now() + 5 * DIA).toISOString().slice(0, 10));
    vi.setSystemTime(Date.now() + DIA);
    c.cuota(500, 'monthly');
    vi.setSystemTime(Date.now() + 7 * DIA);
    await tareas();
    expect(estado(c)).toEqual(EN_MARCHA);
    const p = (await listarPendientes()).pendientes.filter((x) => x.cuenta?.id === c.ws.id && x.id.startsWith('fin-contrato'));
    expect(p.map((x) => x.tipo)).toEqual(['fin_contrato_sin_aplicar']);
  });
});

describe('último día para descargar la copia', () => {
  // La segunda y la tercera pasan por los cambios de hora de octubre y de marzo.
  it.each([
    ['2028-07-15', '15 de agosto de 2028'],
    ['2028-10-10', '9 de noviembre de 2028'],
    ['2029-03-10', '10 de abril de 2029'],
  ])('termina el %s: es el mismo en el correo de la fecha, en el Área y en el correo del fin', async (dia, ultimo) => {
    const [a, m, d] = dia.split('-').map(Number);
    vi.setSystemTime(Date.UTC(a, m - 1, d - 5, 10));
    const c = await cuenta();
    const { finAt } = (await fin(c, dia)).json;
    const antes = (await area(c)).downloadUntil;
    vi.setSystemTime(finAt + 5 * 60_000);
    await tareas();
    const despues = await area(c);
    expect(despues.ended).toBe(true);
    const deLosCorreos = ['legal_fin_previsto', 'legal_fin_contrato'].map((k) => correos(c, k)[0].paragraphs.join(' ').match(/[Hh]asta el (\d+ de \S+ de \d+)(?= para descargar| puedes descargar)/)?.[1]);
    expect([fechaEs(antes), ...deLosCorreos, fechaEs(despues.downloadUntil)]).toEqual([ultimo, ultimo, ultimo, ultimo]);
  });
});

describe('una cuota anual que vence después de pedir la baja (Legal, 23-12-2026)', () => {
  const anuales = (c: Cuenta) => listInvoices(c.ws.id).filter((f) => f.status !== 'void').flatMap((f) => JSON.parse(f.lines) as Json[]).filter((l) => /yearly/.test(l.label));
  /** Una cuenta cuya cuota anual lleva casi un año: vence dentro de `faltan` días. */
  async function conAnual(faltan: number, cents = 36500) {
    const c = await cuenta();
    vi.setSystemTime(Date.now() + 365 * DIA);
    updateWorkspace(c.ws.id, { last_billed_period_end: Date.now() });
    const id = c.cuota(cents, 'yearly', new Date(new Date(Date.now() + faltan * DIA).setFullYear(new Date(Date.now() + faltan * DIA).getFullYear() - 1)).getTime());
    return { ...c, anual: id };
  }
  const enDias = (dias: number) => new Date(Date.now() + dias * DIA).toISOString().slice(0, 10);
  /** Pasan los días, con las tareas en marcha y el cliente al corriente de pago. */
  async function pasar(veces: number, dias = 1) {
    for (let d = 0; d < veces; d++) {
      vi.setSystemTime(Date.now() + dias * DIA);
      await tareas();
      negocioRun("UPDATE workspace_invoices SET status = 'paid', paid_at = ? WHERE status = 'issued'", Date.now());
    }
  }

  it('se propone el final de lo pagado; con el traslado dentro de los 30 días siguientes no se cobra nada', async () => {
    // Fecha fija al mediodía: el aniversario usa medianoche del servidor y el área muestra el día civil de Madrid.
    vi.setSystemTime(Date.UTC(2029, 2, 11, 12));
    const c = await conAnual(10);
    const f = await ficha(c);
    expect(diaMadrid(f.anualidades[0].venceAt)).toBe('2030-03-21');
    expect(f.pagadoHasta).toBe('2030-03-20');
    expect(f.anualidades).toMatchObject([{ dominio: false, anualCents: 36500 }]);
    await fin(c, enDias(35));
    expect(correos(c, 'legal_fin_previsto')[0].paragraphs.join(' ')).toMatch(/Tu cuota anual de «Cuota yearly \d+» vence el .+\. No te cobraremos otro año\. Si necesitas otra fecha/);
    expect((await ficha(c)).anualidades).toHaveLength(1);
    await pasar(45);
    expect(finDeContrato(c.ws.id)).not.toBeNull();
    expect(anuales(c)).toEqual([]);
  });

  it.each([
    ['hereda el descuento del plan', null, null, 27375],
    ['respeta el descuento explícito del 0 %', 0, null, 36500],
    ['respeta el precio pactado', null, 36500, 36500],
  ] as const)('la valoración y el cargo de los días restantes %s', async (_nombre, descuentoCuenta, pactado, anualCents) => {
    const c = await conAnual(5);
    updatePlan(c.ws.plan_id!, { discount_pct: 25 });
    updateWorkspace(c.ws.id, { discount_pct: descuentoCuenta });
    updateSubscription(c.anual, { unit_cents: pactado });
    const { anualidades } = await ficha(c);
    const r = await fin(c, enDias(45));
    expect(r.status).toBe(200);
    const dias = Math.max(0, Math.round((r.json.finAt - anualidades[0].venceAt) / DIA) - 30);
    expect(dias).toBeGreaterThan(0);
    const cents = Math.round(anualCents * dias / 365);
    const texto = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100);
    const previo = correos(c, 'legal_fin_previsto')[0].paragraphs.join(' ');
    vi.setSystemTime(r.json.finAt + 5 * 60_000);
    await finesDeContratoTick();
    const cargo = negocioGet<{ unit_cents: number }>("SELECT unit_cents FROM pending_charges WHERE workspace_id = ? AND label LIKE '%hasta el fin del contrato'", c.ws.id);
    expect({ visible: anualidades[0].anualCents, aviso: previo.includes(`${texto}\u00a0€ + IVA`), cargo: cargo?.unit_cents }).toEqual({ visible: anualCents, aviso: true, cargo: cents });
    expect(aportacionAlBorrador(c.ws.id, '%hasta el fin del contrato')).toBe(cents);
  });

  it('un año renovado cuenta como pagado cuando su factura está cobrada', async () => {
    const c = await conAnual(2);
    vi.setSystemTime(Date.now() + 4 * DIA);
    await tareas();
    vi.setSystemTime(Date.now() + 40 * DIA);
    await tareas();
    expect(anuales(c)).toHaveLength(1);
    expect((await ficha(c)).pagadoHasta).toBeNull();
    negocioRun("UPDATE workspace_invoices SET status = 'paid', paid_at = ? WHERE status = 'issued'", Date.now());
    updateWorkspace(c.ws.id, { dunning_stage: 0 });
    expect(Date.parse((await ficha(c)).pagadoHasta)).toBeGreaterThan(Date.now() + 300 * DIA);
  });

  it('pasados los 30 días, cobra solo los que faltan hasta el fin y el cliente lo sabe antes', async () => {
    const c = await conAnual(5);
    await fin(c, enDias(45));
    expect(correos(c, 'legal_fin_previsto')[0].paragraphs.join(' ')).toMatch(/No te cobraremos otro año ni los 30 días siguientes\. Los 1[01] días restantes hasta la fecha de fin tienen un coste de 1[01],00\u00a0€ \+ IVA\./);
    await pasar(80);
    const lineas = anuales(c);
    expect(lineas).toHaveLength(1);
    expect(lineas[0].label).toMatch(/: 1[01] días hasta el fin del contrato$/);
    expect([1000, 1100]).toContain(lineas[0].amountCents);
  });

  it('si el fin se anula antes de la fecha, el año que venció se cobra entero y una sola vez', async () => {
    const c = await conAnual(5);
    await fin(c, enDias(30));
    await pasar(12);
    expect(anuales(c)).toEqual([]);
    expect((await deshacer(c)).status).toBe(200);
    await pasar(60);
    expect(anuales(c).map((l) => l.amountCents)).toEqual([36500]);
  });

  it('si se anula después del fin, el cliente paga el año y nada más, estén o no facturados los días', async () => {
    for (const facturados of [false, true]) {
      const c = await conAnual(3);
      await fin(c, enDias(50));
      while (finDeContrato(c.ws.id) === null) await pasar(1);
      // El cargo entra en la factura del cierre del mes.
      while (facturados && anuales(c).length === 0) await pasar(1);
      vi.setSystemTime(Date.now() + 61_000);
      expect((await deshacer(c)).status).toBe(200);
      await pasar(60);
      const importes = anuales(c).map((l) => l.amountCents as number);
      expect(importes.reduce((x, y) => x + y, 0)).toBe(36500);
      if (facturados) expect(importes).toHaveLength(3);
    }
  });

  // La cuota vence un día 25 y el ciclo cierra el 1. Se anula el mismo mes, antes y después de la fecha de fin, y el mes anterior.
  it.each([[360, 355], [340, 362], [360, 320]])('con el fin a %i días, si se anula a los %i paga los dos años, cada uno una vez', async (diasDeFin, anulaEl) => {
    while (new Date(Date.now() + 370 * DIA).getDate() !== 25) vi.setSystemTime(Date.now() + DIA);
    const c = await conAnual(5);
    await fin(c, enDias(diasDeFin));
    for (let d = 0; d < anulaEl; d += 5) await pasar(1, Math.min(5, anulaEl - d));
    vi.setSystemTime(Date.now() + 61_000);
    expect((await deshacer(c)).status).toBe(200);
    await pasar(30, 3);
    // Los días del final (y su descuento, si ya estaban en una factura) se compensan entre sí.
    const importes = anuales(c).map((l) => l.amountCents as number);
    expect(importes.reduce((x, y) => x + y, 0)).toBe(2 * 36500);
    expect(importes.filter((x) => x === 36500)).toHaveLength(2);
  });

  it('al deshacer un fin recupera el descuento del plan restaurado en la anualidad anterior', async () => {
    // La siguiente anualidad cae dentro del ciclo que continúa tras la anulación.
    // La anterior, no facturada por haber solicitado la baja, requiere un cargo aparte.
    while (new Date(Date.now() + 370 * DIA).getDate() !== 25) vi.setSystemTime(Date.now() + DIA);
    const c = await conAnual(5);
    updatePlan(c.ws.plan_id!, { discount_pct: 25 });
    updateWorkspace(c.ws.id, { discount_pct: null });
    updateSubscription(c.anual, { unit_cents: null });
    expect((await fin(c, enDias(340))).status).toBe(200);
    vi.setSystemTime(Date.now() + 362 * DIA);
    await finesDeContratoTick();
    expect(getWorkspace(c.ws.id)!.plan_id).toBeNull();
    expect((await deshacer(c)).status).toBe(200);
    expect(getWorkspace(c.ws.id)!.plan_id).toBe(c.ws.plan_id);
    const cargo = negocioGet<{ unit_cents: number }>("SELECT unit_cents FROM pending_charges WHERE workspace_id = ? AND status = 'pending' AND label LIKE '%año desde%'", c.ws.id);
    expect(cargo?.unit_cents).toBe(27375);
    expect(aportacionAlBorrador(c.ws.id, '%año desde%')).toBe(27375);
  });

  it('cambiar la fecha después del vencimiento no convierte la baja en tardía', async () => {
    const c = await conAnual(5);
    await fin(c, enDias(10));
    await pasar(7);
    await fin(c, enDias(15));
    await pasar(60);
    expect(anuales(c)).toEqual([]);
  });

  it('sin pedir la baja, el año se cobra como siempre', async () => {
    const c = await conAnual(5);
    expect((await ficha(c)).anualidades).toHaveLength(1);
    await pasar(45);
    expect(anuales(c).map((l) => l.amountCents)).toEqual([36500]);
  });
});

describe('a qué dirección se avisa (Legal, 23-12-2026)', () => {
  const buzon = (c: Cuenta, nombre = 'hola') => `${nombre}@${c.nombre}.test`;
  const a = (dir: string, kind: string) => correo.enviados.filter((m) => m.to === dir && m.kind === kind);
  const pedirFin = (c: Cuenta, extra: object) => pedir('POST', `/api/workspaces/${c.ws.id}/fin-contrato`, admin(), { confirm: c.nombre, ...extra });

  it('si el correo de la cuenta es uno de sus buzones, va al del titular, y desde el fin también las facturas', async () => {
    const c = await cuenta();
    updateWorkspace(c.ws.id, { billing_email: buzon(c) });
    expect((await ficha(c)).aviso).toEqual({ correo: c.titular.email, buzonPropio: true, elegida: null });
    expect((await fin(c)).json.avisado).toBe(true);
    expect(a(buzon(c), 'legal_fin_contrato')).toEqual([]);
    expect(a(c.titular.email, 'legal_fin_contrato')).toHaveLength(1);
    expect(getWorkspace(c.ws.id)!.billing_email).toBe(c.titular.email);
    await deshacer(c);
    expect(getWorkspace(c.ws.id)!.billing_email).toBe(buzon(c));
  });

  it('sin ninguna otra, no termina hasta indicar una o anotar cómo se le ha avisado', async () => {
    const c = await cuenta();
    updateWorkspace(c.ws.id, { billing_email: buzon(c) });
    negocioRun('UPDATE users SET email = ? WHERE id = ?', buzon(c, 'titular'), c.titular.id);
    expect((await fin(c)).json.code).toBe('notice_address_needed');
    expect((await pedirFin(c, { noticeEmail: buzon(c, 'otra') })).json.code).toBe('notice_address_closing');
    expect((await pedirFin(c, { noticeEmail: 'no-es-un-correo' })).json.code).toBe('validation');
    expect(finDeContrato(c.ws.id)).toBeNull();
    const dia = new Date(Date.now() + 5 * DIA).toISOString().slice(0, 10);
    vi.setSystemTime(Date.now() + 61_000);
    expect((await pedirFin(c, { date: dia, noticeEmail: 'Personal@Otro.test' })).json).toMatchObject({ avisado: true, previsto: true });
    expect(a('personal@otro.test', 'legal_fin_previsto')).toHaveLength(1);
    // Mientras los buzones siguen abiertos, las facturas van a donde siempre.
    expect(getWorkspace(c.ws.id)!.billing_email).toBe(buzon(c));
    vi.setSystemTime(Date.now() + 7 * DIA);
    await tareas();
    expect(a('personal@otro.test', 'legal_fin_contrato')).toHaveLength(1);
    expect(getWorkspace(c.ws.id)!.billing_email).toBe('personal@otro.test');
  });

  it('avisado por teléfono: consta, termina y no se escribe a un buzón cerrado', async () => {
    const c = await cuenta();
    updateWorkspace(c.ws.id, { billing_email: buzon(c) });
    negocioRun('UPDATE users SET email = ? WHERE id = ?', buzon(c, 'titular'), c.titular.id);
    expect((await pedirFin(c, { noticeVia: 'Teléfono, 5 de enero' })).json).toMatchObject({ avisado: true, previsto: false });
    vi.setSystemTime(Date.now() + 3 * DIA);
    await tareas();
    expect(correo.enviados.filter((m) => m.kind === 'legal_fin_contrato')).toEqual([]);
    expect(contratosPorRevisar().filter((x) => x.id === c.ws.id)).toEqual([]);
    expect(negocioGet<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'contrato_fin_avisado_otra_via' ORDER BY rowid DESC LIMIT 1")?.detail).toContain('Teléfono, 5 de enero');
  });

  it('si el aviso no sale en una hora, aparece en «Pendiente»', async () => {
    const c = await cuenta();
    correo.falla = true;
    await fin(c);
    vi.setSystemTime(Date.now() + 2 * 3_600_000);
    await tareas();
    const p = (await listarPendientes()).pendientes.filter((x) => x.cuenta?.id === c.ws.id && x.id.startsWith('fin-contrato'));
    expect(p.map((x) => x.tipo)).toEqual(['fin_contrato_sin_aviso']);
  });
});

describe('deshacer', () => {
  it('antes de la fecha solo quita la fecha', async () => {
    const c = await cuenta();
    await ponerFinDeContrato(c.ws.id, new Date(Date.now() + 5 * DIA).toISOString().slice(0, 10));
    const r = await deshacer(c);
    expect([r.status, r.json]).toEqual([200, { cuotas: 0, avisado: true }]);
    vi.setSystemTime(Date.now() + 8 * DIA);
    await tareas();
    expect(estado(c)).toEqual(EN_MARCHA);
    expect((await deshacer(c)).json.code).toBe('contract_active');
  });

  it('después devuelve la web, el correo, el plan y las cuotas, y solo cobra desde entonces', async () => {
    const c = await cuenta();
    const pausada = c.cuota(700, 'monthly');
    negocioRun("UPDATE workspace_subscriptions SET status = 'paused', paused_by = 'manual', status_changed_at = ? WHERE id = ?", Date.now() - 9 * DIA, pausada);
    const pausadaEl = getSubscription(pausada)!.status_changed_at;
    await fin(c);
    await tareas();
    vi.setSystemTime(Date.now() + 5 * DIA);
    const r = await deshacer(c);
    expect([r.status, r.json]).toEqual([200, { cuotas: 2, avisado: true }]);
    await tareas();
    expect(estado(c)).toEqual(EN_MARCHA);
    expect(getSubscription(pausada)).toMatchObject({ status: 'paused', paused_by: 'manual', status_changed_at: pausadaEl });
    expect(getSubscription(c.mensual)!.status_changed_at).toBeGreaterThan(Date.now() - DIA);
    // Los días sin contrato no se facturan; los de antes, sí.
    expect(pausasDeCuota(c.mensual)).toEqual([{ desde: expect.any(Number), hasta: getSubscription(c.mensual)!.status_changed_at }]);
    expect(pausasDeCuota(pausada)).toEqual([]);
    expect(finDeContrato(c.ws.id)).toBeNull();
    expect(correos(c, 'legal_fin_anulado')).toHaveLength(1);
  });

  it('corregido en el momento, se factura como si no hubiera pasado', async () => {
    const c = await cuenta();
    const antes = getSubscription(c.mensual);
    await fin(c);
    vi.setSystemTime(Date.now() + 3_600_000);
    await deshacer(c);
    await tareas();
    expect(getSubscription(c.mensual)).toEqual(antes);
    expect(estado(c)).toEqual(EN_MARCHA);
  });

  it('con la cuenta suspendida por impago, vuelve al pagar', async () => {
    const c = await cuenta();
    createInvoice({ workspace_id: c.ws.id, period_start: 1, period_end: 2, currency: 'EUR', subtotal_cents: 1000, tax_cents: 210, tax_rate: 21, total_cents: 1210, lines: '[]', status: 'issued', number: `D-${c.nombre}`, issued_at: Date.now() - 40 * DIA, locked: 1 });
    negocioRun("UPDATE workspace_subscriptions SET status = 'paused', paused_by = 'dunning' WHERE workspace_id = ?", c.ws.id);
    updateWorkspace(c.ws.id, { dunning_stage: 2 });
    await fin(c);
    await tareas();
    expect(corteDeCuenta(c.ws.id)).toBe('contrato');
    await deshacer(c);
    await tareas();
    expect(corteDeCuenta(c.ws.id)).toBe('impago');
    expect(estado(c)).toMatchObject({ web: false, correo: false, cuota: 'paused' });
    negocioRun("UPDATE workspace_invoices SET status = 'paid', paid_at = ? WHERE workspace_id = ?", Date.now(), c.ws.id);
    reactivateWorkspaceIfCurrent(c.ws.id);
    await tareas();
    expect(estado(c)).toEqual(EN_MARCHA);
  });

  it('con la supresión pedida ya no se puede', async () => {
    const c = await cuenta();
    await fin(c);
    await tareas();
    pedirSupresion(c.ws.id, { via: 'correo_cuenta', renuncia: 'No quiere copia de sus datos.', pedidaPor: 'admin' });
    await expect(deshacerFin(c.ws.id)).rejects.toMatchObject({ status: 409, code: 'deletion_requested' });
  });
});

describe('recepción del correo', () => {
  const recepcion = (c: Cuenta, closed: boolean, extra: object = {}) =>
    pedir('POST', `/api/workspaces/${c.ws.id}/fin-contrato/recepcion`, admin(), { confirm: c.nombre, closed, request: 'Correo del 5 de enero', ...extra });
  const cerrada = (c: Cuenta) => mw.clients.find((x) => x.id === c.correoWs.id)!.receptionClosedAt ?? null;
  const pasar = async (dias: number) => {
    vi.setSystemTime(Date.now() + dias * DIA);
    await tareas();
  };

  it('los buzones reciben durante todo el plazo de descarga y dejan de recibir al día siguiente', async () => {
    const c = await cuenta();
    await fin(c);
    await tareas();
    await pasar(30);
    expect(cerrada(c)).toBeNull();
    expect(await ficha(c)).toMatchObject({ recepcion: { cerradaAt: null, aplicada: true } });
    await pasar(1);
    expect(cerrada(c)).toBe(Date.now());
    expect(await ficha(c)).toMatchObject({ recepcion: { cerradaAt: Date.now(), aplicada: true } });
    expect((await area(c)).mailClosedAt).toBe(Date.now());
    // Una sola vez, y sin poder abrirla después del plazo.
    const veces = () => negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'contrato_recepcion_cerrada' AND target_id = ?", c.ws.id)!.n;
    await pasar(1);
    expect(veces()).toBe(1);
    expect((await recepcion(c, false)).json.code).toBe('download_ended');
  });

  it('si el cliente no ha recibido el aviso, su plazo no corre y los buzones siguen recibiendo', async () => {
    const c = await cuenta();
    correo.falla = true;
    await fin(c);
    await tareas();
    await pasar(40);
    expect(cerrada(c)).toBeNull();
    correo.falla = false;
    await pasar(1);
    await pasar(30);
    expect(cerrada(c)).toBeNull();
    await pasar(1);
    expect(cerrada(c)).not.toBeNull();
  });

  it('el cliente la cierra antes por escrito y puede pedir que se abra; queda registrado', async () => {
    const c = await cuenta();
    expect((await recepcion(c, true)).json.code).toBe('mail_not_closed');
    await fin(c);
    await tareas();
    expect((await recepcion(c, true, { confirm: 'otra' })).status).toBe(400);
    expect((await recepcion(c, true, { request: ' ' })).status).toBe(400);
    expect((await recepcion(c, true)).status).toBe(200);
    await tareas();
    expect(cerrada(c)).not.toBeNull();
    expect(negocioGet<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'contrato_recepcion_admin' AND target_id = ?", c.ws.id)!.detail).toContain('Correo del 5 de enero');
    vi.setSystemTime(Date.now() + 61_000);
    expect((await recepcion(c, false)).status).toBe(200);
    await tareas();
    expect(cerrada(c)).toBeNull();
    // Abierta de nuevo, se cierra igualmente al acabar el plazo.
    await pasar(31);
    expect(cerrada(c)).not.toBeNull();
  });

  describe('con su dominio en otro proveedor', () => {
    const fuera = (c: Cuenta, valor: boolean | undefined, i = 0) => {
      mw.domains.filter((d) => d.clientId === c.correoWs.id)[i].recepcionExterna = valor;
    };
    const cierreAt = async (c: Cuenta) => (await ficha(c)).recepcion.cierreAt;

    it('los buzones se cierran a los tres días, y la ficha dice cuándo', async () => {
      const c = await cuenta();
      fuera(c, true);
      // Antes de terminar no se mira: el cliente puede enviar desde aquí y recibir fuera.
      await pasar(10);
      await fin(c);
      await tareas();
      await pasar(1);
      const desde = Date.now();
      expect([cerrada(c), await cierreAt(c)]).toEqual([null, desde + 3 * DIA]);
      await pasar(2);
      expect(cerrada(c)).toBeNull();
      await pasar(1);
      expect(cerrada(c)).toBe(Date.now());
      expect((await area(c)).mailClosedAt).toBe(Date.now());
      // El plazo de la copia no cambia, y a los que se abren otra vez se les cuentan tres días más.
      expect((await ficha(c)).descargaHasta).toBeGreaterThan(Date.now() + 20 * DIA);
      expect((await recepcion(c, false)).status).toBe(200);
      await tareas();
      expect([cerrada(c), await cierreAt(c)]).toEqual([null, null]);
      await pasar(1);
      expect(cerrada(c)).toBeNull();
      await pasar(3);
      expect(cerrada(c)).not.toBeNull();
    });

    it('si vuelve antes de los tres días, si otro dominio sigue aquí o si Mailway no responde, siguen abiertos', async () => {
      const c = await cuenta();
      await fin(c);
      await tareas();
      fuera(c, true);
      await pasar(1);
      expect(await cierreAt(c)).not.toBeNull();
      fuera(c, false);
      await pasar(1);
      expect(await cierreAt(c)).toBeNull();
      fuera(c, true);
      mw.domains.push({ id: `dom2_${c.nombre}`, clientId: c.correoWs.id, domain: `otro-${c.nombre}.test`, status: 'active', ownershipVerifiedAt: 1 });
      await pasar(5);
      expect([cerrada(c), await cierreAt(c)]).toEqual([null, null]);
      fuera(c, true, 1);
      await pasar(1);
      const previsto = await cierreAt(c);
      mw.down = true;
      await pasar(4);
      expect([cerrada(c), await cierreAt(c)]).toEqual([null, previsto]);
      mw.down = false;
      await pasar(1);
      expect(cerrada(c)).not.toBeNull();
    });

    it('si el cliente no ha recibido el aviso, espera', async () => {
      const c = await cuenta();
      correo.falla = true;
      await fin(c);
      await tareas();
      fuera(c, true);
      await pasar(10);
      expect([cerrada(c), await cierreAt(c)]).toEqual([null, null]);
    });
  });

  it('una clave de acceso a la API no la cambia', async () => {
    const c = await cuenta();
    await fin(c);
    await tareas();
    const r = await pedir('POST', `/api/workspaces/${c.ws.id}/fin-contrato/recepcion`, token, { confirm: c.nombre, closed: true, request: 'Correo del 5 de enero' });
    expect(r.status).toBe(403);
    await tareas();
    expect(cerrada(c)).toBeNull();
  });

  it('anular el fin la abre; con un impago pendiente, los buzones vuelven a recibir aunque sigan cerrados', async () => {
    const a = await cuenta();
    const b = await cuenta();
    createInvoice({ workspace_id: b.ws.id, period_start: 1, period_end: 2, currency: 'EUR', subtotal_cents: 1000, tax_cents: 210, tax_rate: 21, total_cents: 1210, lines: '[]', status: 'issued', number: `R-${b.nombre}`, issued_at: Date.now() - 40 * DIA, locked: 1 });
    updateWorkspace(b.ws.id, { dunning_stage: 2 });
    for (const c of [a, b]) {
      vi.setSystemTime(Date.now() + 61_000);
      await fin(c);
      await tareas();
      await recepcion(c, true);
      await tareas();
      expect(cerrada(c)).not.toBeNull();
      await deshacer(c);
      await tareas();
      expect(cerrada(c)).toBeNull();
    }
    expect(estado(a)).toEqual(EN_MARCHA);
    expect(estado(b)).toMatchObject({ web: false, correo: false });
    expect(corteDeCuenta(b.ws.id)).toBe('impago');
  });

  it('con Mailway caído o una versión anterior, se repite hasta que Mailway lo tiene', async () => {
    const c = await cuenta();
    const error = () => negocioGet<{ ultimo_error: string | null }>('SELECT ultimo_error FROM cortes_impago WHERE workspace_id = ?', c.ws.id)!.ultimo_error;
    await fin(c);
    await tareas();
    mw.down = true;
    await pasar(31);
    expect(await ficha(c)).toMatchObject({ recepcion: { aplicada: false } });
    mw.down = false;
    mw.recepcionSoportada = false;
    vi.setSystemTime(Date.now() + 6 * 60_000); // lo que Mailway declara se recuerda 5 minutos
    await tareas();
    expect(error()).toContain('Hay que actualizarla');
    expect(await ficha(c)).toMatchObject({ recepcion: { aplicada: false } });
    mw.recepcionSoportada = true;
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await tareas();
    expect(cerrada(c)).not.toBeNull();
    expect(await ficha(c)).toMatchObject({ recepcion: { aplicada: true } });
    expect(error()).toBeNull();
  });

  it('si el motor falla, conserva la recepción pendiente hasta confirmar su aplicación', async () => {
    const c = await cuenta();
    await fin(c);
    await tareas();
    mw.fallarRecepcion = true;
    await pasar(31);
    expect(await ficha(c)).toMatchObject({ recepcion: { aplicada: false } });
    expect((await area(c)).mailClosedAt).toBeNull();
    const pedidas = () => mw.calls.filter((x) => x.method === 'PATCH' && x.path === `/api/clients/${c.correoWs.id}`).length;
    const antes = pedidas();
    await tareas();
    expect(pedidas()).toBeGreaterThan(antes);
    mw.fallarRecepcion = false;
    await tareas();
    expect(await ficha(c)).toMatchObject({ recepcion: { aplicada: true } });
    expect((await area(c)).mailClosedAt).not.toBeNull();
    const terminadas = pedidas();
    await tareas();
    expect(pedidas()).toBe(terminadas);
  });

  it('no termina la reactivación de un contrato mientras falte reabrir la recepción en el motor', async () => {
    const c = await cuenta();
    await fin(c);
    await tareas();
    await recepcion(c, true);
    await tareas();
    mw.fallarRecepcion = true;
    await deshacer(c);
    await tareas();
    expect(c.correoWs.suspended).toBe(false); // guardado, no confirmado del todo
    const fila = () => negocioGet<{ correo_hecho: number; correo_clientes: string }>('SELECT correo_hecho, correo_clientes FROM cortes_impago WHERE workspace_id = ?', c.ws.id);
    expect(fila()).toMatchObject({ correo_hecho: 0 });
    expect(fila()?.correo_clientes).toContain(c.correoWs.id);
    expect(correos(c, 'legal_fin_anulado')[0].paragraphs.join(' ')).not.toContain('unos minutos');
    mw.fallarRecepcion = false;
    await tareas();
    expect(fila()).toBeUndefined();
    expect(estado(c)).toEqual(EN_MARCHA);
  });

  it('con Mailway desconectado no confirma la suspensión de correo conocido, pero una cuenta sin correo no bloquea el corte', async () => {
    const c = await cuenta();
    const sinCorreo = await cuenta();
    mw.clients.splice(mw.clients.findIndex((x) => x.id === sinCorreo.correoWs.id), 1);
    const proyecto = negocioGet<{ id: string }>('SELECT id FROM projects WHERE workspace_id = ?', c.ws.id)!;
    insertMailwayLink({ project_id: proyecto.id, client_id: c.correoWs.id, client_name: c.correoWs.name, created_by: null });
    const hecho = (id: string) => negocioGet<{ correo_hecho: number }>('SELECT correo_hecho FROM cortes_impago WHERE workspace_id = ?', id)?.correo_hecho;
    setSetting(MAILWAY_SETTING.baseUrl, null);
    try {
      await fin(c);
      await fin(sinCorreo);
      await tareas();
      expect(hecho(c.ws.id)).toBe(0);
      expect(c.correoWs.suspended).toBe(false);
      expect(hecho(sinCorreo.ws.id)).toBe(1);
    } finally {
      setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
    }
    await tareas();
    expect(hecho(c.ws.id)).toBe(1);
    expect(c.correoWs.suspended).toBe(true);
  });

  it('una respuesta de intermediario no confirma que el cliente de correo haya desaparecido', async () => {
    const c = await cuenta();
    await fin(c);
    await tareas();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (init?.method === 'PATCH' && url.pathname === `/api/clients/${c.correoWs.id}`) return new Response('Not found', { status: 404 });
      return fakeFetch(input, init);
    }));
    try {
      await recepcion(c, true);
      await tareas();
      expect(await ficha(c)).toMatchObject({ recepcion: { aplicada: false } });
    } finally { vi.stubGlobal('fetch', vi.fn(fakeFetch)); }
    await tareas();
    expect(await ficha(c)).toMatchObject({ recepcion: { aplicada: true } });
  });

  it('reactiva con un Mailway anterior que no permite cerrar la recepción', async () => {
    mw.recepcionSoportada = false;
    vi.setSystemTime(Date.now() + 6 * 60_000);
    const c = await cuenta();
    await fin(c);
    await tareas();
    await deshacer(c);
    await tareas();
    expect(estado(c)).toEqual(EN_MARCHA);
    expect(negocioGet('SELECT 1 FROM cortes_impago WHERE workspace_id = ?', c.ws.id)).toBeUndefined();
  });

  it('un cliente eliminado en Mailway no la deja pendiente para siempre', async () => {
    const c = await cuenta();
    await fin(c);
    await tareas();
    mw.clients.splice(mw.clients.findIndex((x) => x.id === c.correoWs.id), 1);
    await pasar(31);
    expect(await ficha(c)).toMatchObject({ recepcion: { aplicada: true } });
  });

  it('cerrar y abrir varias veces seguidas, con las tareas en marcha, acaba como se pidió la última vez', async () => {
    const c = await cuenta();
    await fin(c);
    await tareas();
    for (let i = 0; i < 5; i++) {
      cambiarRecepcion(c.ws.id, true);
      const corte = cortesImpagoTick();
      cambiarRecepcion(c.ws.id, false);
      await corte;
    }
    await tareas();
    expect(cerrada(c)).toBeNull();
    cambiarRecepcion(c.ws.id, true);
    await tareas();
    expect(cerrada(c)).not.toBeNull();
  });

  it('sin buzones no hay nada que cerrar', async () => {
    const c = await cuenta();
    mw.clients.splice(mw.clients.findIndex((x) => x.id === c.correoWs.id), 1);
    await fin(c);
    await tareas();
    await pasar(31);
    expect(await ficha(c)).toMatchObject({ recepcion: null });
    expect((await recepcion(c, true)).json.code).toBe('mail_not_closed');
  });
});

describe('fecha propuesta', () => {
  it('es el final de lo pagado y nunca menos de 30 días desde la solicitud', async () => {
    const c = await cuenta();
    const minima = diaMadrid(Date.now() + 30 * DIA);
    expect((await ficha(c)).fechaPropuesta).toBe(minima);
    c.cuota(36500, 'yearly', Date.now() - 350 * DIA);
    const corta = await ficha(c);
    expect(corta.pagadoHasta < minima).toBe(true);
    expect(corta.fechaPropuesta).toBe(minima);
    c.cuota(36500, 'yearly', Date.now() - 100 * DIA);
    const larga = await ficha(c);
    expect(larga.fechaPropuesta).toBe(larga.pagadoHasta);
    expect(larga.fechaPropuesta > minima).toBe(true);
    // Suspendida por impago, no se propone ninguna.
    updateWorkspace(c.ws.id, { dunning_stage: 2 });
    expect((await ficha(c)).fechaPropuesta).toBeNull();
  });
});

describe('un cliente que vuelve', () => {
  it('un documento suelto ni se ofrece ni se acepta con el contrato terminado, y nunca lo reactiva', async () => {
    guardarDocumentoLegal('encargo', { version: '1', url: 'https://nubimio.test/legal/contrato-encargo' });
    guardarDocumentoLegal('dominios', { version: '1', url: 'https://nubimio.test/legal/dominios' });
    const c = await cuenta();
    const cliente = { ...portal, 'x-portal-user': c.titular.id };
    const pendientes = async () => (await pedir('GET', `/api/portal/accounts/${c.ws.id}/legal`, cliente)).json.documentos.filter((d: Json) => d.pendiente).length;
    expect(await pendientes()).toBeGreaterThan(0);
    await fin(c);
    await tareas();
    vi.setSystemTime(Date.now() + 5 * DIA);
    const antes = [finDeContrato(c.ws.id), finDeDescarga(c.ws.id)];
    guardarDocumentoLegal('encargo', { version: '2', url: 'https://nubimio.test/legal/contrato-encargo' });
    expect(await pendientes()).toBe(0);
    const r = await pedir('POST', `/api/portal/accounts/${c.ws.id}/legal/accept`, cliente, { name: 'Ana', accept: true, versions: { encargo: '2' } });
    expect([r.status, r.json.code]).toEqual([409, 'contract_ended']);
    // Ni aunque la aceptación llegue por otra vía.
    negocioRun("INSERT INTO aceptaciones_legales (id, workspace_id, documento, version, url, at, via) VALUES (?, ?, 'encargo', '2', 'https://nubimio.test/legal/contrato-encargo', ?, 'client_portal')", `acl_${c.nombre}`, c.ws.id, Date.now());
    expect([finDeContrato(c.ws.id), finDeDescarga(c.ws.id)]).toEqual(antes);
    await tareas();
    expect(estado(c)).toEqual(RETIRADO);
  });

  it('recupera la web y el correo con una cuota nueva; aceptar un presupuesto o renovar solo el dominio no basta', async () => {
    const c = await cuenta();
    await fin(c);
    await tareas();
    vi.setSystemTime(Date.now() + 10 * DIA);
    const soloDominio = c.cuota(1200, 'yearly');
    updateProduct(getSubscription(soloDominio)!.product_id, { provision: JSON.stringify({ kind: 'domain', extension: 'es' }) });
    await tareas();
    expect(estado(c)).toMatchObject({ web: false, correo: false });
    c.cuota(2900, 'monthly');
    await tareas();
    expect(estado(c)).toMatchObject({ web: true, correo: true });
  });
});

describe('contratos terminados antes de este cambio', () => {
  it('no se cortan por su cuenta: salen en «Pendiente» y los retira una persona', async () => {
    const c = await cuenta();
    registrarFinContrato(c.ws.id, Date.now());
    negocioRun("UPDATE workspace_subscriptions SET status = 'cancelled' WHERE workspace_id = ?", c.ws.id);
    vi.setSystemTime(Date.now() + 2 * DIA);
    await tareas();
    expect(estado(c)).toMatchObject({ web: true, correo: true });
    expect(correos(c, 'legal_fin_contrato')).toEqual([]);
    expect(await area(c)).toBeNull();
    expect(contratosPorRevisar().filter((x) => x.id === c.ws.id)).toMatchObject([{ motivo: 'en_marcha' }]);
    const p = (await listarPendientes()).pendientes.filter((x) => x.cuenta?.id === c.ws.id && x.id.startsWith('fin-contrato'));
    expect(p.map((x) => x.tipo)).toEqual(['contrato_con_servicios']);
    expect((await fin(c)).status).toBe(200);
    await tareas();
    expect(estado(c)).toMatchObject({ web: false, correo: false });
    expect(contratosPorRevisar().filter((x) => x.id === c.ws.id)).toEqual([]);
  });
});

describe('textos', () => {
  const hasta = Date.UTC(2027, 1, 20, 12);
  it('solo dicen lo que tenía la cuenta', () => {
    const base = { finAt: Date.UTC(2027, 0, 21, 12), hasta, dominios: [] };
    const texto = (web: boolean, conCorreo: boolean) => textoFinDeServicios({ ...base, retirada: { web, correo: conCorreo, ia: false } }).join(' ');
    expect(texto(true, false)).toContain('Desde entonces, tu web ya no está publicada. No hemos borrado nada.');
    expect(texto(true, false)).not.toMatch(/buz[oó]n/);
    expect(texto(false, true)).toContain('Desde entonces, el acceso a tus buzones está cerrado.');
    expect(texto(false, true)).not.toContain('tu web');
    expect(texto(false, false)).toMatch(/^Los servicios de tu cuenta han terminado el 21 de enero de 2027\. Hasta el/);
    expect(textoFinPrevisto({ finAt: base.finAt, retirada: { web: false, correo: true, ia: false }, dominios: 0 })[0]).toContain('Hasta ese día, tu correo seguirá activo.');
  });
});
