import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { currentCycleStartMs, getAllowedModels, setAiAccountDefaults, setAllowedModels, setAnthropicApiKey } from '../src/aigateway';
import { buildApp } from '../src/app';
import { hashApiToken, signToken } from '../src/auth';
import { esAvisoInterno, savePortalSettings } from '../src/brandmail';
import { esCuentaPropia, estrenarCuentaPropia, fijarCuentaPropia } from '../src/cuentapropia';
import {
  closeDb, createProject, createService, createUser, createWorkspaceApiKey, createWorkspaceRow, getModelPrice, getProjectAiKey, getWorkspace, initDb, insertApiToken, listAlerts, listAudit, negocioAll,
  negocioRun, setModelPrice, setSetting, updateWorkspaceApiKey,
} from '../src/db';
import { registrarAceptacionesLegales } from '../src/legal';
import { TOPE_SIN_SESION_CENTS } from '../src/projectai';
import { saveSkywayUrlSetting } from '../src/sso';
import { hashPassword, randomToken } from '../src/util';

/** Activar la IA de los proyectos de la empresa con un token: tope, aviso y nada para los clientes. */

let app: FastifyInstance;
let cookie = '';
let token = '';
let empresa = '';
let cliente = '';
let n = 0;

const proyecto = (cuenta: string) => createProject(`Proyecto ${++n}`, `proyecto-${n}`, null, cuenta);

async function pedir(method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload: object, sesion = false) {
  const headers: Record<string, string> = sesion ? { cookie, 'sec-fetch-site': 'same-origin' } : { authorization: `Bearer ${token}` };
  const r = await app.inject({ method, url, headers, payload });
  return { status: r.statusCode, json: r.json(), raw: r.body };
}
const activar = (id: string, cuerpo: object) => pedir('POST', `/api/projects/${id}/ai`, cuerpo);

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  cookie = `skyway_token=${signToken(admin.id)}`;
  token = `sky_${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'agentes', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  empresa = createWorkspaceRow('Empresa', { max_projects: 100, max_services: 100 }).id;
  cliente = createWorkspaceRow('Cliente SL', { max_projects: 100, max_services: 100 }).id;
  registrarAceptacionesLegales(cliente, { encargo: { id: 'encargo', titulo: 'Contrato', version: '1.2', url: 'https://nubimio.test/c' } as never }, { via: 'client_portal', ip: '', ua: '', nombre: '', userId: null, quoteId: null });
  createService(proyecto(empresa).id, 'web', 'web', 'git', { domains: ['www.nubimio.test'] } as never);
  setAnthropicApiKey('sk-ant-operador');
  saveSkywayUrlSetting('https://panel.test');
  setAllowedModels(['claude-sonnet-5-5']);
  setModelPrice({ model: 'claude-sonnet-5-5', cost_micros_in: 200e6, cost_micros_cache: 10e6, cost_micros_out: 1000e6, margin_pct: 20, currency: 'EUR', source: 'auto' });
  app = buildApp();
  await app.ready();
});
beforeEach(() => {
  negocioRun('DELETE FROM workspace_api_keys');
  negocioRun('DELETE FROM alerts');
  savePortalSettings({ publicUrl: 'https://www.nubimio.test' });
  fijarCuentaPropia();
});
afterAll(async () => {
  await app.close();
  closeDb();
});

describe('la IA de un proyecto de la empresa, con un token', () => {
  it('se activa incluida y con su presupuesto, avisa y no entrega el secreto', async () => {
    const p = proyecto(empresa);
    const r = await activar(p.id, { budgetCentsMonth: 3000 });
    expect(r.status, r.raw).toBe(201);
    expect(r.json.key).toBeNull();
    expect(r.raw).not.toMatch(/skai_[A-Za-z0-9_-]{20,}/);
    expect(getProjectAiKey(p.id)).toMatchObject({ incluida: 1, budget_cents_month: 3000 });
    const aviso = listAlerts({ limit: 50 }).find((a) => a.type === 'ia_sin_sesion')!;
    expect(aviso.message).toContain('30,00 €');
    expect(aviso.message).toContain('token:agentes');
    expect(negocioAll<{ actor: string }>("SELECT actor FROM audit_log WHERE action = 'project_ai_enabled'").at(-1)!.actor).toContain('token:agentes');
    // Y se deshace igual.
    expect((await pedir('DELETE', `/api/projects/${p.id}/ai`, {})).status).toBe(200);
    expect(getProjectAiKey(p.id)).toBeUndefined();
  });

  it('exige presupuesto, no la factura y no pasa del tope', async () => {
    const p = proyecto(empresa);
    expect((await activar(p.id, {})).json.code).toBe('budget_required');
    expect((await activar(p.id, { budgetCentsMonth: 0 })).json.code).toBe('budget_required');
    expect((await activar(p.id, { budgetCentsMonth: 1000, included: false })).json.code).toBe('included_only');
    expect((await activar(p.id, { budgetCentsMonth: TOPE_SIN_SESION_CENTS + 1 })).json.code).toBe('budget_over_cap');
    expect(getProjectAiKey(p.id)).toBeUndefined();
    expect(listAlerts({ limit: 50 }).some((a) => a.type === 'ia_sin_sesion')).toBe(false);
  });

  it('el tope es de todos los proyectos juntos, también con dos a la vez', async () => {
    const [a, b, c] = [proyecto(empresa), proyecto(empresa), proyecto(empresa)];
    const dos = await Promise.all([activar(a.id, { budgetCentsMonth: 2000 }), activar(b.id, { budgetCentsMonth: 2000 })]);
    expect(dos.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await activar(c.id, { budgetCentsMonth: 1000 })).status).toBe(201);
  });

  it('desactivarla no estrena tope: lo gastado este mes sigue contando', async () => {
    const [a, b] = [proyecto(empresa), proyecto(empresa)];
    await activar(a.id, { budgetCentsMonth: 3000 });
    const clave = getProjectAiKey(a.id)!;
    updateWorkspaceApiKey(clave.id, { spend_cents_cycle: 2500, cycle_anchor: currentCycleStartMs(getWorkspace(empresa)!.billing_day) });
    await pedir('DELETE', `/api/projects/${a.id}/ai`, {});
    expect((await activar(b.id, { budgetCentsMonth: 1000 })).json.code).toBe('budget_over_cap');
    expect((await activar(b.id, { budgetCentsMonth: 500 })).status).toBe(201);
  });

  it('cambia el presupuesto dentro del tope, por las dos rutas', async () => {
    const p = proyecto(empresa);
    await activar(p.id, { budgetCentsMonth: 1000 });
    const clave = getProjectAiKey(p.id)!;
    const marcar = (cuerpo: object) => pedir('PATCH', `/api/projects/${p.id}/ai`, cuerpo);
    expect((await marcar({ included: true, budgetCentsMonth: 2000 })).status).toBe(200);
    expect((await marcar({ included: true, budgetCentsMonth: 3001 })).json.code).toBe('budget_over_cap');
    expect((await marcar({ included: false })).json.code).toBe('included_only');
    const porClave = (budgetCentsMonth: number) => pedir('PATCH', `/api/workspaces/${empresa}/keys/${clave.id}`, { budgetCentsMonth });
    expect((await porClave(3001)).json.code).toBe('budget_over_cap');
    expect((await porClave(3000)).status).toBe(200);
    expect((await pedir('PATCH', `/api/workspaces/${empresa}/keys/${clave.id}`, { allowedModels: ['claude-haiku-5-5'] })).status).toBe(200);
    expect(getProjectAiKey(p.id)).toMatchObject({ budget_cents_month: 3000 });
  });

  it('en un proyecto de un cliente, y para renovar la clave, hace falta la sesión', async () => {
    const suyo = proyecto(cliente);
    expect((await activar(suyo.id, { budgetCentsMonth: 100 })).status).toBe(403);
    expect(getProjectAiKey(suyo.id)).toBeUndefined();
    expect((await pedir('POST', `/api/projects/${suyo.id}/ai`, { included: true, budgetCentsMonth: 1000 }, true)).status).toBe(201);
    const clave = getProjectAiKey(suyo.id)!;
    expect((await pedir('PATCH', `/api/projects/${suyo.id}/ai`, { included: true, budgetCentsMonth: 500 })).status).toBe(403);
    expect((await pedir('PATCH', `/api/workspaces/${cliente}/keys/${clave.id}`, { budgetCentsMonth: 1001 })).json.code).toBe('session_required');
    expect((await pedir('PATCH', `/api/workspaces/${cliente}/keys/${clave.id}`, { budgetCentsMonth: 900 })).status).toBe(200);

    const propio = proyecto(empresa);
    await activar(propio.id, { budgetCentsMonth: 1000 });
    expect((await pedir('POST', `/api/projects/${propio.id}/ai/rotate`, {})).status).toBe(403);
  });
  it('las claves creadas con sesión también ocupan el tope; una sin presupuesto, entero', async () => {
    const suelta = createWorkspaceApiKey({ workspace_id: empresa, name: 'a mano', key_hash: 'h1', prefix: 'skai_x', budget_cents_month: 2500 });
    const p = proyecto(empresa);
    expect((await activar(p.id, { budgetCentsMonth: 501 })).json.code).toBe('budget_over_cap');
    updateWorkspaceApiKey(suelta.id, { budget_cents_month: null });
    expect((await activar(p.id, { budgetCentsMonth: 1 })).json.code).toBe('budget_over_cap');
    updateWorkspaceApiKey(suelta.id, { status: 'revoked' });
    expect((await activar(p.id, { budgetCentsMonth: 3000 })).status).toBe(201);
  });

  it('volver a activarla hereda lo gastado, aunque antes se facturase', async () => {
    const p = proyecto(empresa);
    expect((await pedir('POST', `/api/projects/${p.id}/ai`, { budgetCentsMonth: 9000 }, true)).status).toBe(201);
    updateWorkspaceApiKey(getProjectAiKey(p.id)!.id, { spend_cents_cycle: 1200, cycle_anchor: 5 });
    await pedir('DELETE', `/api/projects/${p.id}/ai`, {});
    expect((await activar(p.id, { budgetCentsMonth: 3000 })).status).toBe(201);
    expect(getProjectAiKey(p.id)).toMatchObject({ incluida: 1, spend_cents_cycle: 1200, cycle_anchor: 5 });
  });

  it('si el proyecto pasa a la cuenta de un cliente, su clave se revoca', async () => {
    const p = proyecto(empresa);
    await activar(p.id, { budgetCentsMonth: 1000 });
    const r = await pedir('PATCH', `/api/projects/${p.id}`, { name: p.name, workspaceId: cliente }, true);
    expect(r.status, r.raw).toBe(200);
    expect(getProjectAiKey(p.id)).toBeUndefined();
  });
});

describe('con un token, una clave solo se restringe', () => {
  it('ni más modelos, ni más ritmo, ni más tarde su caducidad', async () => {
    const p = proyecto(empresa);
    setAiAccountDefaults({ keyRateRpm: 30 });
    expect((await activar(p.id, { budgetCentsMonth: 1000, rateLimitRpm: 31 })).json.code).toBe('session_required');
    expect((await activar(p.id, { budgetCentsMonth: 1000, rateLimitRpm: null })).json.code).toBe('session_required');
    expect((await activar(p.id, { budgetCentsMonth: 1000, rateLimitRpm: 20 })).status).toBe(201);
    setAiAccountDefaults({ keyRateRpm: null });
    const url = `/api/workspaces/${empresa}/keys/${getProjectAiKey(p.id)!.id}`;
    expect((await pedir('PATCH', url, { allowedModels: ['a', 'b'], expiresDays: 10 })).status).toBe(200);
    for (const cuerpo of [{ allowedModels: [] }, { allowedModels: ['a', 'c'] }, { rateLimitRpm: 21 }, { rateLimitRpm: null }, { expiresDays: 20 }, { expiresDays: null }]) {
      expect((await pedir('PATCH', url, cuerpo)).json.code, JSON.stringify(cuerpo)).toBe('session_required');
    }
    expect((await pedir('PATCH', url, { allowedModels: ['a'], rateLimitRpm: 10, expiresDays: 5 })).status).toBe(200);
    expect((await pedir('PATCH', url, { allowedModels: [], rateLimitRpm: null }, true)).status).toBe(200);
  });

  it('en la cuenta de un cliente no se activa, no se amplía ni se desbloquea', async () => {
    const p = proyecto(cliente);
    await pedir('POST', `/api/projects/${p.id}/ai`, { budgetCentsMonth: 1000 }, true);
    const url = `/api/workspaces/${cliente}/keys/${getProjectAiKey(p.id)!.id}`;
    expect((await pedir('POST', `${url}/block`, {})).status).toBe(200);
    expect((await pedir('POST', `${url}/unblock`, {})).json.code).toBe('session_required');
    expect((await pedir('POST', `${url}/unblock`, {}, true)).status).toBe(200);

    const ajustes = `/api/workspaces/${cliente}/ai/settings`;
    expect((await pedir('PUT', ajustes, { enabled: true, billingMode: null, budgetCentsMonth: 1000, rateLimitRpm: 10 }, true)).status).toBe(200);
    for (const cuerpo of [{ billingMode: 'cost_plus' }, { budgetCentsMonth: 1001 }, { budgetCentsMonth: null }, { rateLimitRpm: 11 }]) {
      expect((await pedir('PUT', ajustes, cuerpo)).json.code, JSON.stringify(cuerpo)).toBe('session_required');
    }
    expect((await pedir('PUT', ajustes, { enabled: false, budgetCentsMonth: 500 })).status).toBe(200);
    expect((await pedir('PUT', ajustes, { enabled: true })).json.code).toBe('session_required');
  });

  it('no cambia las claves de los proveedores, su dirección ni los topes generales', async () => {
    const url = '/api/ai/gateway/config';
    const reservados = [
      { geminiApiKey: 'x' }, { anthropicApiKey: '' }, { openaiApiKey: 'x' }, { baseUrl: 'https://otro.test' }, { topeTotalCents: 100000 }, { accountDefaults: { maxKeys: 50 } },
      { billingMode: 'cost_plus' }, { anthropicBetas: [] }, { anthropicBetas: null },
    ];
    for (const cuerpo of reservados) expect((await pedir('PUT', url, cuerpo)).json.code, JSON.stringify(cuerpo)).toBe('session_required');
    expect((await pedir('PUT', url, { accountDefaults: { maxKeys: 50 } }, true)).status).toBe(200);
  });

  it('de los modelos permitidos solo quita', async () => {
    const url = '/api/ai/gateway/config';
    setAllowedModels(['claude-sonnet-5-5', 'claude-haiku-5-5']);
    expect((await pedir('PUT', url, { allowedModels: ['claude-sonnet-5-5', 'claude-opus-5-5'] })).json.code).toBe('session_required');
    expect(getAllowedModels()).toEqual(['claude-sonnet-5-5', 'claude-haiku-5-5']);
    expect((await pedir('PUT', url, { allowedModels: ['claude-sonnet-5-5'] })).json.allowedModels).toEqual(['claude-sonnet-5-5']);
    expect((await pedir('PUT', url, { allowedModels: ['claude-sonnet-5-5', 'claude-haiku-5-5'] })).json.code).toBe('session_required');
  });

  it('avisa y anota el valor anterior y el nuevo, en una clave y en una cuenta', async () => {
    const p = proyecto(empresa);
    await activar(p.id, { budgetCentsMonth: 1000 });
    const url = `/api/workspaces/${empresa}/keys/${getProjectAiKey(p.id)!.id}`;
    const anotado = (action: string) => listAudit({ action })[0].detail;
    const avisos = () => listAlerts({ limit: 50 }).filter((a) => a.type === 'ia_sin_sesion' && a.title.startsWith('Límites'));

    await pedir('PATCH', url, { budgetCentsMonth: 2000, allowedModels: ['claude-sonnet-5-5'] });
    const deLaClave = 'modelos: sin límite → claude-sonnet-5-5; presupuesto: 10,00 € → 20,00 €';
    expect(anotado('ws_api_key_updated')).toContain(deLaClave);
    expect(avisos()[0].message).toContain(deLaClave);
    expect(avisos()[0].message).toContain('token:agentes');
    // Sin cambios, o con una persona delante, no hay aviso.
    await pedir('PATCH', url, { budgetCentsMonth: 2000 });
    await pedir('PATCH', url, { budgetCentsMonth: 1500 }, true);
    expect(avisos()).toHaveLength(1);

    const ajustes = `/api/workspaces/${empresa}/ai/settings`;
    await pedir('PUT', ajustes, { enabled: true, budgetCentsMonth: 4000 }, true);
    await pedir('PUT', ajustes, { budgetCentsMonth: 2500 });
    expect(JSON.parse(anotado('ws_ai_settings_updated')!)).toMatchObject({ budgetCentsMonth: 2500, antes: { budgetCentsMonth: 4000 } });
    expect(avisos().some((a) => a.message.startsWith('presupuesto: 40,00 € → 25,00 €'))).toBe(true);
    expect(avisos()).toHaveLength(2);
    // Tampoco en la cuenta de la empresa se amplía ni se cambia el modo de cobro.
    for (const cuerpo of [{ budgetCentsMonth: 2501 }, { budgetCentsMonth: null }, { billingMode: 'cost_plus' }]) {
      expect((await pedir('PUT', ajustes, cuerpo)).json.code, JSON.stringify(cuerpo)).toBe('session_required');
    }
    expect(esAvisoInterno('ia_sin_sesion')).toBe(true);
  });
});

describe('un token no anula el tope por otra vía', () => {
  it('ni con los costes, el margen, el cambio del dólar, la moneda o la fuente', async () => {
    const base = '/api/ai/gateway/prices';
    const antes = getModelPrice('claude-sonnet-5-5');
    const intentos: ['POST' | 'PUT' | 'DELETE', string, object][] = [
      ['PUT', `${base}/claude-sonnet-5-5`, { costCentsMtokIn: 0, costCentsMtokOut: 0 }],
      ['DELETE', `${base}/claude-sonnet-5-5`, {}],
      ['PUT', `${base}/config`, { fxRate: 0.0001 }],
      ['PUT', `${base}/config`, { url: 'https://otro.test/tarifas.json' }],
      ['POST', `${base}/anthropic/load`, { fxRate: 0.0001 }],
      ['POST', `${base}/allow`, { models: ['claude-opus-5-5'] }],
      ['PUT', '/api/billing/profile', { currency: 'KWD' }],
    ];
    for (const [metodo, url, cuerpo] of intentos) {
      const r = await pedir(metodo, url, cuerpo);
      expect(r, `${metodo} ${url}`).toMatchObject({ status: 403, json: { code: 'session_required' } });
    }
    expect(getModelPrice('claude-sonnet-5-5')).toEqual(antes);
    expect((await pedir('PUT', `${base}/config`, { defaultMarginPct: 20 }, true)).status).toBe(200);
  });

  it('ni cambiando el día de facturación, que pone el gasto a cero', async () => {
    const url = `/api/workspaces/${empresa}`;
    const dia = getWorkspace(empresa)!.billing_day;
    expect((await pedir('PATCH', url, { billingDay: dia + 1 })).json.code).toBe('session_required');
    expect(getWorkspace(empresa)!.billing_day).toBe(dia);
    // El mismo día no cambia nada, y el resto de la ficha sigue abierto.
    expect((await pedir('PATCH', url, { billingDay: dia, notes: 'x' })).status).toBe(200);
    expect((await pedir('PATCH', url, { billingDay: dia + 1 }, true)).status).toBe(200);
    await pedir('PATCH', url, { billingDay: dia }, true);
  });

  it('ni haciendo pasar otra cuenta por la de la empresa', async () => {
    const ajustes = '/api/portal-admin/settings';
    const otra = createWorkspaceRow('Sin contrato todavía', { max_projects: 10, max_services: 10 }).id;
    const suyo = proyecto(otra);
    createService(suyo.id, 'web', 'web', 'git', { domains: ['otra.test'] } as never);
    expect((await pedir('PUT', ajustes, { publicUrl: 'https://otra.test' })).status).toBe(403);
    expect((await pedir('PUT', ajustes, { publicUrl: 'https://www.nubimio.test', activity: 'Webs' })).status).toBe(200);

    // Aunque la dirección o el dominio acabaran en otra cuenta, la fijada no cambia.
    savePortalSettings({ publicUrl: 'https://otra.test' });
    estrenarCuentaPropia();
    expect([esCuentaPropia(otra), esCuentaPropia(empresa)]).toEqual([false, true]);
    expect((await activar(suyo.id, { budgetCentsMonth: 100 })).status).toBe(403);

    // Guardar los ajustes sin cambiar la dirección tampoco.
    expect((await pedir('PUT', ajustes, { publicUrl: 'https://otra.test' }, true)).status).toBe(200);
    expect(esCuentaPropia(empresa)).toBe(true);
    savePortalSettings({ publicUrl: 'https://www.nubimio.test' });
    // La cambia una persona al cambiar la dirección, y nunca a la de un cliente con contrato.
    expect((await pedir('PUT', ajustes, { publicUrl: 'https://otra.test' }, true)).status).toBe(200);
    expect([esCuentaPropia(otra), esCuentaPropia(empresa)]).toEqual([true, false]);
    setSetting('cuentaPropia', cliente);
    expect(esCuentaPropia(cliente)).toBe(false);
  });

  it('al estrenar el ajuste se busca una vez; si no se encuentra, ninguna cuenta es de la empresa', () => {
    setSetting('cuentaPropia', null);
    savePortalSettings({ publicUrl: 'https://nadie.test' });
    estrenarCuentaPropia();
    savePortalSettings({ publicUrl: 'https://www.nubimio.test' });
    estrenarCuentaPropia();
    expect(esCuentaPropia(empresa)).toBe(false);
    setSetting('cuentaPropia', null);
    estrenarCuentaPropia();
    expect(esCuentaPropia(empresa)).toBe(true);
  });
});
