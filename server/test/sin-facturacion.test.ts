/**
 * Cuentas «Sin facturación» y borradores del ciclo que se eliminan sin que
 * vuelvan: ni se calculan los periodos pasados ni cambian límites o servicios.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { billingCycleTick } from '../src/billingauto';
import { setBillingAutomation } from '../src/billingsettings';
import { closeDb, createPlan, createUser, createWorkspaceRow, getWorkspace, initDb, insertApiToken, listInvoices, recordPlanChange, updateWorkspace } from '../src/db';
import { pendingPeriods } from '../src/routes/billing';
import { cuotaMensual, cuotasPorRenovar } from '../src/cuotascobrables';
import { hashPassword, randomToken } from '../src/util';

let app: FastifyInstance;
let auth: Record<string, string> = {};
let planId = '';

const ahora = new Date();
const haceTres = new Date(ahora.getFullYear(), ahora.getMonth() - 3, 1).getTime();

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'ci', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  auth = { authorization: `Bearer ${secret}` };
  app = buildApp();
  await app.ready();
  planId = createPlan('Pro', {
    price_cents: 10000, currency: 'EUR', interval: 'monthly', cpu_cores: 1, memory_mb: 1024, disk_mb: 10240,
    max_projects: 3, max_services: 10, max_members: 3, modules: '[]', is_default: 0, archived: 0, discount_pct: 0,
  }).id;
  setBillingAutomation({ autoGenerate: true, autoIssue: false });
});

afterAll(async () => {
  await app.close();
  closeDb();
});

/** Cuenta contratada hace tres meses, con tres periodos cerrados sin facturar. */
function cuenta(nombre: string): string {
  const ws = createWorkspaceRow(nombre, { billing_day: 1 });
  recordPlanChange(ws.id, planId, haceTres);
  updateWorkspace(ws.id, { plan_id: planId, plan_since: haceTres, last_billed_period_end: haceTres });
  return ws.id;
}

const borradores = (wsId: string) => listInvoices(wsId).sort((a, b) => a.period_start - b.period_start);

async function pedir(method: 'PATCH' | 'DELETE' | 'POST' | 'GET', url: string, body?: unknown) {
  const r = await app.inject({ method, url, headers: auth, payload: body as object | undefined });
  return { status: r.statusCode, json: r.json() as Record<string, any> };
}

describe('cuenta «Sin facturación»', () => {
  it('no calcula ni los periodos pasados, y conserva plan y límites', async () => {
    const id = cuenta('Personal');
    const antes = (await pedir('GET', `/api/workspaces/${id}`)).json;
    expect((await pedir('PATCH', `/api/workspaces/${id}`, { billingExempt: true })).status).toBe(200);

    billingCycleTick(new Date());
    expect(borradores(id)).toHaveLength(0);
    expect((await pedir('POST', `/api/workspaces/${id}/invoices/generate`)).status).toBe(409);
    expect(cuotasPorRenovar(getWorkspace(id)!, Date.now())).toEqual([]);
    expect(cuotaMensual(getWorkspace(id)!)).toBeNull();

    const despues = (await pedir('GET', `/api/workspaces/${id}`)).json;
    expect(despues.workspace.billing_exempt).toBe(1);
    expect(despues.workspace.plan_id).toBe(antes.workspace.plan_id);
    expect(despues.workspace.quota).toEqual(antes.workspace.quota);
  });

  it('al quitar la marca se factura desde hoy, sin cobrar lo anterior', async () => {
    const id = cuenta('Vuelve');
    await pedir('PATCH', `/api/workspaces/${id}`, { billingExempt: true });
    await pedir('PATCH', `/api/workspaces/${id}`, { billingExempt: false });
    expect(getWorkspace(id)!.billing_exempt).toBe(0);
    expect(pendingPeriods(getWorkspace(id)!)).toEqual([]);
    billingCycleTick(new Date());
    expect(borradores(id)).toHaveLength(0);
  });

  it('si el ancla retrocede después, los meses eximidos siguen sin facturarse', async () => {
    const id = cuenta('Retrocede');
    billingCycleTick(new Date());
    const [primero] = borradores(id);
    for (const f of borradores(id).slice(1)) await pedir('DELETE', `/api/invoices/${f.id}`);
    updateWorkspace(id, { last_billed_period_end: primero.period_end });
    await pedir('PATCH', `/api/workspaces/${id}`, { billingExempt: true });
    await pedir('PATCH', `/api/workspaces/${id}`, { billingExempt: false });
    const { skipped } = (await pedir('GET', `/api/workspaces/${id}/invoices`)).json;
    expect(skipped[0]).toMatchObject({ start: primero.period_end, reason: 'sin_facturacion', reason_text: 'Cuenta marcada «Sin facturación»' });

    // Eliminar el borrador antiguo devuelve el ancla a su inicio.
    await pedir('DELETE', `/api/invoices/${primero.id}`);
    expect(getWorkspace(id)!.last_billed_period_end).toBe(primero.period_start);
    billingCycleTick(new Date());
    expect(borradores(id).map((f) => f.period_start)).toEqual([primero.period_start]);
  });

  it('marcar y desmarcar con el periodo ya facturado no lo cobra otra vez', async () => {
    const id = cuenta('Adelantada');
    const despues = new Date(ahora.getFullYear(), ahora.getMonth() + 2, 1).getTime();
    updateWorkspace(id, { last_billed_period_end: despues });
    await pedir('PATCH', `/api/workspaces/${id}`, { billingExempt: true });
    await pedir('PATCH', `/api/workspaces/${id}`, { billingExempt: false });
    expect(getWorkspace(id)!.last_billed_period_end).toBe(despues);
    expect((await pedir('GET', `/api/workspaces/${id}/invoices`)).json.skipped).toHaveLength(0);
    billingCycleTick(new Date());
    expect(borradores(id)).toHaveLength(0);
  });
});

describe('eliminar un borrador del ciclo', () => {
  it('por defecto se vuelve a calcular; con «no facturar» no vuelve', async () => {
    const id = cuenta('Cliente');
    billingCycleTick(new Date());
    const [primero, segundo, tercero] = borradores(id);
    expect(tercero).toBeDefined();
    const lista = (await pedir('GET', `/api/workspaces/${id}/invoices`)).json.invoices;
    expect(lista.every((f: { cycle_draft: boolean }) => f.cycle_draft)).toBe(true);

    expect((await pedir('DELETE', `/api/invoices/${segundo.id}?periodo=no_facturar`)).status).toBe(400);
    expect((await pedir('DELETE', `/api/invoices/${segundo.id}?periodo=no_facturar&motivo=personal`)).status).toBe(200);
    billingCycleTick(new Date());
    expect(borradores(id).map((f) => f.period_start)).toEqual([primero.period_start, tercero.period_start]);

    // Volver a calcular un periodo anterior no resucita el que se dejó sin facturar.
    expect((await pedir('DELETE', `/api/invoices/${primero.id}`)).status).toBe(200);
    billingCycleTick(new Date());
    expect(borradores(id).map((f) => f.period_start)).toEqual([primero.period_start, tercero.period_start]);

    // La generación a mano tampoco lo ofrece.
    expect((await pedir('POST', `/api/workspaces/${id}/invoices/generate`)).status).not.toBe(201);
    expect(borradores(id)).toHaveLength(2);
  });

  it('dejar sin facturar todos los borradores no genera ninguno nuevo', async () => {
    const id = cuenta('Todos');
    billingCycleTick(new Date());
    for (const f of borradores(id)) await pedir('DELETE', `/api/invoices/${f.id}?periodo=no_facturar&motivo=mes_regalo`);
    billingCycleTick(new Date());
    expect(borradores(id)).toHaveLength(0);
  });

  it('«no facturar» solo vale para un borrador del ciclo, y la opción se valida', async () => {
    const id = cuenta('Manual');
    const creada = await pedir('POST', `/api/workspaces/${id}/invoices`, { lines: [{ label: 'Trabajo', qty: 1, unitCents: 1000 }] });
    expect(creada.status).toBe(201);
    const invoiceId = creada.json.invoice.id;
    expect((await pedir('DELETE', `/api/invoices/${invoiceId}?periodo=no_facturar&motivo=error`)).status).toBe(400);
    expect((await pedir('DELETE', `/api/invoices/${invoiceId}?periodo=otra`)).status).toBe(400);
    expect((await pedir('DELETE', `/api/invoices/${invoiceId}`)).status).toBe(200);
  });

  it('guarda el motivo y la base, y al reabrirlo el ciclo lo vuelve a calcular', async () => {
    const id = cuenta('Reabre');
    billingCycleTick(new Date());
    const [primero] = borradores(id);
    await pedir('DELETE', `/api/invoices/${primero.id}?periodo=no_facturar&motivo=no_prestado`);
    const { skipped } = (await pedir('GET', `/api/workspaces/${id}/invoices`)).json;
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ start: primero.period_start, reason: 'no_prestado', reason_text: 'Servicio no prestado o suspendido', base_cents: 10000, currency: 'EUR' });
    expect(skipped[0].created_by).toBeTruthy();

    const reabierto = await pedir('DELETE', `/api/workspaces/${id}/skipped-periods/${primero.period_start}`);
    expect(reabierto.status).toBe(200);
    billingCycleTick(new Date());
    expect(borradores(id).map((f) => f.period_start)).toContain(primero.period_start);
    expect((await pedir('DELETE', `/api/workspaces/${id}/skipped-periods/${primero.period_start}`)).status).toBe(404);
  });
});
