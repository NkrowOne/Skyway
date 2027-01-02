import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrandMail } from '../src/brandmail';

const correos: BrandMail[] = [];
let correoFalla = false;
let encoladoFalla = false;
vi.mock('../src/brandmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/brandmail')>()),
  canSendMail: () => true,
  sendBrandMail: async (m: BrandMail) => {
    if (correoFalla) return { ok: false, error: 'sin servidor' };
    correos.push(m);
    return { ok: true };
  },
}));
vi.mock('../src/deploy/deployer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/deploy/deployer')>()),
  triggerDeploy: (serviceId: string, trigger: string, opts: { imageTag?: string }) => {
    const d = createDeployment(serviceId, trigger, opts.imageTag);
    if (encoladoFalla) throw new Error('No se pudo completar la reserva');
    return d;
  },
}));
vi.mock('../src/notify', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/notify')>()), dispatchToChannelsDetailed: vi.fn(async () => []) }));

import { cuerpoCompatible, guardarSustitucion, modeloVigente, preciosRespetados, setSustitucionAutomatica, Sustitucion, sustituciones } from '../src/aialias';
import { cicloIaTick } from '../src/aiciclo';
import type { AvisoCiclo } from '../src/aiciclofuentes';
import { getAllowedModels, isModelAllowed, PROXY_KEY_PREFIX, setAllowedModels, setAnthropicApiKey, setGeminiApiKey, setOpenAIApiKey } from '../src/aigateway';
import { allowAvailableModels, getAvailableModels, getListUsd, setPricesConfig } from '../src/aiprices';
import { candidatosDe, Candidatos, cuandoAplicar, MAX_SUBIDA_PCT, serviciosSustitutosTick, textoCambioDeModelo } from '../src/aisustitutos';
import { buildApp } from '../src/app';
import { hashApiToken, signToken } from '../src/auth';
import {
  aiUsageAggregate, closeDb, createDeployment, createProject, createService, createUser, createWorkspaceApiKey, createWorkspaceRow, deleteModelPrice, getEnv, getModelPrice, getProjectVars, getService, initDb, latestDeployment,
  listAlerts, negocioRun, servicesWithPendingChanges, setEnv, setModelPrice, setProjectVars, setSetting, updateDeployment, updateWorkspaceAi,
} from '../src/db';
import { hashPassword, randomToken } from '../src/util';

type Json = any;
const DIA = 86_400_000;
const hoy = Date.parse('2026-12-26T04:30:00Z');
const RETIRADOS_OPENAI = ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini'];
const anuncio = (model: string, fecha = '2027-01-14', reemplazos = ['gpt-6-luna']): AvisoCiclo => ({ model, estado: 'anunciado', fecha, reemplazos });

let app: FastifyInstance;
let cookie = '';
let llamadas: { url: string; body: Json }[] = [];
let responder: (url: string, body: Json) => Response;
const json = (b: Json, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

/** Una pasada de la vigilancia con lo que publicaría cada proveedor. */
async function pasada(now: number, avisos: AvisoCiclo[]): Promise<void> {
  delete process.env.SKYWAY_AI_PRICES_SYNC;
  setSetting('ai.lifecycle.report.v1', null);
  try {
    await cicloIaTick(now, async (p) => avisos.filter((a) => (a.model.startsWith('claude') ? 'anthropic' : a.model.startsWith('gemini') ? 'gemini' : 'openai') === p));
  } finally {
    process.env.SKYWAY_AI_PRICES_SYNC = 'off';
  }
}
const abiertas = () => listAlerts({ openOnly: true }).filter((a) => a.type === 'ai_lifecycle');

function cuenta(nombre: string, modelos: string[] = []) {
  const ws = createWorkspaceRow(nombre);
  negocioRun('UPDATE workspaces SET billing_email = ? WHERE id = ?', `${randomToken(4)}@ejemplo.es`, ws.id);
  updateWorkspaceAi(ws.id, { ai_enabled: 1 });
  const clave = `${PROXY_KEY_PREFIX}${randomToken(24)}`;
  createWorkspaceApiKey({ workspace_id: ws.id, name: 'pruebas', key_hash: hashApiToken(clave), prefix: clave.slice(0, 13), allowed_models: JSON.stringify(modelos) });
  return { id: ws.id, clave };
}
const pedir = (clave: string, body: Json) => app.inject({ method: 'POST', url: '/gw/openai/v1/chat/completions', payload: body, headers: { authorization: `Bearer ${clave}` } });
const chat = (model: string) => json({ id: `chatcmpl-${randomToken(4)}`, model, choices: [], usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 } });

beforeAll(async () => {
  initDb();
  cookie = `skyway_token=${signToken(createUser('admin@test.local', hashPassword('secreto123'), 'admin').id)}`;
  app = buildApp();
  await app.ready();
  setOpenAIApiKey('sk-prueba');
  setPricesConfig({ currency: 'EUR', fxRate: 1, defaultMarginPct: 0 });
});
afterAll(async () => {
  await app.close();
  closeDb();
});
beforeEach(async () => {
  correos.length = 0;
  correoFalla = false;
  encoladoFalla = false;
  llamadas = [];
  responder = (_u, b) => (b ? chat(b.model) : json({}));
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    llamadas.push({ url: String(url), body });
    return responder(String(url), body);
  });
  setSetting('ai.sustituciones.v1', null);
  setSustitucionAutomatica(true);
  setAllowedModels([]);
  await allowAvailableModels([...RETIRADOS_OPENAI, 'gpt-5.1', 'gpt-6.2-sol']);
});
afterEach(() => {
  vi.unstubAllGlobals();
  setAnthropicApiKey(null);
  setGeminiApiKey(null);
  negocioRun('DELETE FROM workspace_api_keys');
  negocioRun('DELETE FROM ai_usage_hourly');
  negocioRun('DELETE FROM alerts');
  negocioRun('DELETE FROM services');
});

describe('elegir el sustituto', () => {
  const tarifas = {
    'gpt-viejo': { in: 2, cache: 0, out: 8 }, 'gpt-caro': { in: 4, cache: 0, out: 16 }, 'gpt-mini-parecido': { in: 2, cache: 0, out: 9 }, 'gpt-otro': { in: 2, cache: 0, out: 8.1 },
    'claude-igual': { in: 2, cache: 0, out: 8 }, 'gpt-preview': { in: 2, cache: 0, out: 8 },
  } as unknown as Candidatos['tarifas'];
  const c = (salientes: AvisoCiclo[] = [], fuera: string[] = []): Candidatos => ({
    tarifas, salientes: new Map(salientes.map((a) => [a.model, a])), utilizables: new Set(Object.keys(tarifas).filter((m) => !fuera.includes(m))),
  });

  it('el que recomienda el proveedor, si no sube más del límite', () => {
    expect(candidatosDe(anuncio('gpt-viejo', '2027-01-14', ['gpt-mini-parecido']), c())[0].model).toBe('gpt-mini-parecido');
  });
  it('si el recomendado es mucho más caro, el más parecido del mismo proveedor; nunca otro proveedor ni una versión de prueba', () => {
    const r = candidatosDe(anuncio('gpt-viejo', '2027-01-14', ['gpt-caro']), c());
    expect(r[0].model).toBe('gpt-otro');
    expect(r.map((x) => x.model)).not.toContain('gpt-caro');
    expect(r.map((x) => x.model)).not.toContain('claude-igual');
    expect(r.map((x) => x.model)).not.toContain('gpt-preview');
    expect(r.every((x) => x.variacionPct! <= MAX_SUBIDA_PCT)).toBe(true);
  });
  it('sigue la cadena si el recomendado también se retira, y no elige lo que la clave no tiene', () => {
    const cadena = anuncio('gpt-caro', '2027-02-01', ['gpt-mini-parecido']);
    expect(candidatosDe(anuncio('gpt-viejo', '2027-01-14', ['gpt-caro']), c([cadena]))[0].model).toBe('gpt-mini-parecido');
    expect(candidatosDe(anuncio('gpt-viejo', '2027-01-14', ['gpt-otro']), c([], ['gpt-otro']))[0].model).toBe('gpt-mini-parecido');
  });
  it('sin el precio anterior no se elige nada; si el proveedor ya responde con otro, el que cabe y, si no, ese', () => {
    expect(candidatosDe(anuncio('gpt-desconocido', '2027-01-14', ['gpt-otro']), c())).toEqual([]);
    const redirigido = (model: string): AvisoCiclo => ({ model, estado: 'redirigido', fecha: null, reemplazos: ['gpt-caro'] });
    // Si hay uno que cabe en el límite, ese; el que impone el proveedor, solo si no hay otro.
    expect(candidatosDe(redirigido('gpt-viejo'), c())[0].model).toBe('gpt-otro');
    expect(candidatosDe(redirigido('gpt-viejo'), c([], ['gpt-otro', 'gpt-mini-parecido'])).map((x) => x.model)).toEqual(['gpt-caro']);
    expect(candidatosDe(redirigido('gpt-desconocido'), c())[0].model).toBe('gpt-caro');
  });
  it('7 días antes de la retirada, o ya si ha pasado', () => {
    expect(cuandoAplicar(anuncio('x'), hoy)).toBe(Date.parse('2027-01-07T00:00:00Z'));
    expect(cuandoAplicar(anuncio('x'), Date.parse('2027-01-10T00:00:00Z'))).toBe(Date.parse('2027-01-10T00:00:00Z'));
    expect(cuandoAplicar({ ...anuncio('x'), estado: 'retirado' }, hoy)).toBe(hoy);
  });
});

describe('los cuatro modelos de OpenAI que se retiran el 14 de enero', () => {
  it('sin uso, salen de los permitidos sin avisos ni correos y nada los vuelve a permitir', async () => {
    await pasada(hoy, RETIRADOS_OPENAI.map((m) => anuncio(m)));
    expect(getAllowedModels().sort()).toEqual(['gpt-5.1', 'gpt-6-luna', 'gpt-6.2-sol']);
    expect(abiertas()).toEqual([]);
    expect(correos).toEqual([]);
    for (const m of RETIRADOS_OPENAI) expect(modeloVigente(m)).toBe('gpt-6-luna');
    expect(getAvailableModels().map((m) => m.model)).not.toContain('gpt-4.1');
    // Una petición tardía al anterior no falla: la atiende el nuevo.
    const { id, clave } = cuenta('Tardía');
    llamadas = [];
    const r = await pedir(clave, { model: 'gpt-4.1', messages: [] });
    expect(r.statusCode, r.body).toBe(200);
    expect(llamadas[0].body.model).toBe('gpt-6-luna');
    expect(aiUsageAggregate(id, 0, Number.MAX_SAFE_INTEGER).map((x) => x.model)).toEqual(['gpt-6-luna']);
  });

  it('en uso, avisa una vez a la cuenta, espera hasta 7 días antes y entonces cambia', async () => {
    const { id, clave } = cuenta('Con uso', ['gpt-4.1']);
    await pasada(hoy, [anuncio('gpt-4.1')]);
    expect(sustituciones()['gpt-4.1']).toMatchObject({ estado: 'programada', sustituto: 'gpt-6-luna', aplicarAt: Date.parse('2027-01-07T00:00:00Z') });
    expect(getAllowedModels()).toContain('gpt-4.1');
    expect(correos.map((c) => [c.workspaceId, c.kind])).toEqual([[id, 'ai_model_change']]);
    expect(abiertas()).toEqual([]);
    await pasada(hoy + DIA, [anuncio('gpt-4.1')]);
    expect(correos).toHaveLength(1);
    await pasada(Date.parse('2027-01-07T05:00:00Z'), [anuncio('gpt-4.1')]);
    expect(sustituciones()['gpt-4.1'].estado).toBe('aplicada');
    expect(correos).toHaveLength(1);
    // La clave limitada al modelo anterior sirve para su sustituto y para ninguno más.
    expect(isModelAllowed('gpt-6-luna', ['gpt-4.1'])).toBe(true);
    expect(isModelAllowed('gpt-6.2-sol', ['gpt-4.1'])).toBe(false);
    const lista = await app.inject({ method: 'GET', url: '/gw/openai/v1/models', headers: { authorization: `Bearer ${clave}` } });
    expect(lista.json().data.map((m: Json) => m.id)).toEqual(['gpt-6-luna']);
  });

  it('el sustituto nace con el margen del modelo que releva, y uno que ya tenía el suyo lo conserva', async () => {
    deleteModelPrice('gpt-6-luna');
    setModelPrice({ ...getModelPrice('gpt-4.1')!, margin_pct: 40 });
    setModelPrice({ ...getModelPrice('gpt-6.2-sol')!, margin_pct: 15 });
    setAllowedModels(['gpt-4.1', 'gpt-5.1']);
    cuenta('Margen', ['gpt-4.1', 'gpt-5.1']);
    await pasada(hoy, [anuncio('gpt-4.1'), anuncio('gpt-5.1', '2027-01-14', ['gpt-6.2-sol'])]);
    expect(getModelPrice('gpt-6-luna')!.margin_pct).toBe(40);
    expect(getModelPrice('gpt-6.2-sol')!.margin_pct).toBe(15);
    for (const m of ['gpt-6-luna', 'gpt-4.1', 'gpt-6.2-sol']) deleteModelPrice(m);
  });

  it('un correo que falla se repite al día siguiente', async () => {
    cuenta('Correo caído', ['gpt-4.1']);
    correoFalla = true;
    await pasada(hoy, [anuncio('gpt-4.1')]);
    correoFalla = false;
    await pasada(hoy + DIA, [anuncio('gpt-4.1')]);
    expect(correos).toHaveLength(1);
  });

  it('si el proveedor no contesta no decide nada y avisa a la administración', async () => {
    cuenta('Sin respuesta', ['gpt-4.1']);
    responder = () => json({}, 500);
    await pasada(hoy, [anuncio('gpt-4.1')]);
    expect(sustituciones()).toEqual({});
    expect(abiertas()).toHaveLength(1);
  });

  it('una fecha mínima, un modelo antiguo o un anuncio sin fecha no se cambian: avisan a la administración', async () => {
    cuenta('Pendiente de fecha', ['gpt-4.1', 'gpt-4o', 'gpt-5.1']);
    await pasada(hoy, [{ ...anuncio('gpt-4.1'), estado: 'fecha_minima' }, { ...anuncio('gpt-4o'), estado: 'heredado', fecha: null }, { ...anuncio('gpt-5.1'), fecha: null }]);
    expect(sustituciones()).toEqual({});
    expect(abiertas()).toHaveLength(3);
    expect(correos).toEqual([]);
  });

  it('con el cambio automático desactivado todo sigue como antes', async () => {
    setSustitucionAutomatica(false);
    await pasada(hoy, RETIRADOS_OPENAI.map((m) => anuncio(m)));
    expect(getAllowedModels()).toContain('gpt-4o');
    expect(abiertas()).toHaveLength(1);
  });
});

describe('el gateway con un sustituto', () => {
  const aplicada = (extra: Partial<Sustitucion> = {}) =>
    guardarSustitucion({ model: 'gpt-5.1', provider: 'openai', sustituto: 'gpt-6.2-sol', estado: 'aplicada', fecha: null, detectadaAt: 1, aplicarAt: 1, aplicadaAt: 1, variacionPct: 16, permitido: true, afectadas: [], avisadas: {}, servicios: [], ...extra });

  it('repite una vez sin los parámetros que el nuevo no admite, solo si lo ha rechazado', async () => {
    aplicada();
    const { clave } = cuenta('Parámetros');
    responder = (_u, b) => (b.temperature !== undefined ? json({ error: { message: 'Unsupported parameter' } }, 400) : chat(b.model));
    const r = await pedir(clave, { model: 'gpt-5.1', messages: [], temperature: 0.2, max_tokens: 50 });
    expect(r.statusCode, r.body).toBe(200);
    expect(llamadas).toHaveLength(2);
    expect(llamadas[1].body).toMatchObject({ model: 'gpt-6.2-sol', max_completion_tokens: 50 });
    // Sin sustitución de por medio, el error es del cliente y llega tal cual.
    llamadas = [];
    expect((await pedir(clave, { model: 'gpt-6.2-sol', messages: [], temperature: 0.2 })).statusCode).toBe(400);
    expect(llamadas).toHaveLength(1);
  });

  it('la subida no se cobra hasta 30 días después del aviso, y el coste es siempre el real', async () => {
    const antes = getListUsd()['gpt-5.1'];
    const ahora = getListUsd()['gpt-6.2-sol'];
    expect(ahora.in + ahora.out).toBeGreaterThan(antes.in + antes.out);
    const venta = async (avisadaHace: number | null) => {
      const { id, clave } = cuenta(`Venta ${avisadaHace}`);
      updateWorkspaceAi(id, { ai_billing_mode: 'cost_plus' });
      aplicada({ afectadas: [id], avisadas: avisadaHace === null ? {} : { [id]: Date.now() - avisadaHace } });
      expect((await pedir(clave, { model: 'gpt-5.1', messages: [] })).statusCode).toBe(200);
      const [f] = aiUsageAggregate(id, 0, Number.MAX_SAFE_INTEGER) as Json[];
      return f;
    };
    // Quien empieza a pedir el nombre antiguo cuando ya se ha cambiado no tiene nada que respetar.
    const nueva = cuenta('Llega después');
    updateWorkspaceAi(nueva.id, { ai_billing_mode: 'cost_plus' });
    aplicada();
    await pedir(nueva.clave, { model: 'gpt-5.1', messages: [] });
    const llegaDespues = (aiUsageAggregate(nueva.id, 0, Number.MAX_SAFE_INTEGER) as Json[])[0];
    negocioRun('DELETE FROM ai_usage_hourly');
    const sinAviso = await venta(null);
    const enPlazo = await venta(10 * DIA);
    const pasado = await venta(31 * DIA);
    expect(sinAviso.sale_micros).toBe(enPlazo.sale_micros);
    expect(pasado.sale_micros).toBeGreaterThan(enPlazo.sale_micros);
    expect(enPlazo.cost_micros).toBe(pasado.cost_micros);
    expect(llegaDespues.sale_micros).toBe(pasado.sale_micros);
  });

  it('tampoco se cobra si el servicio ya pide el modelo nuevo, avisada la cuenta o no', async () => {
    const venta = async (afectada: boolean, avisadaHace: number | null) => {
      negocioRun('DELETE FROM ai_usage_hourly'); // cada petición gasta casi todo el tope total
      const { id, clave } = cuenta(`Directa ${afectada} ${avisadaHace}`);
      updateWorkspaceAi(id, { ai_billing_mode: 'cost_plus' });
      aplicada({ afectadas: afectada ? [id] : [], avisadas: avisadaHace === null ? {} : { [id]: Date.now() - avisadaHace } });
      expect((await pedir(clave, { model: 'gpt-6.2-sol', messages: [] })).statusCode).toBe(200);
      return (aiUsageAggregate(id, 0, Number.MAX_SAFE_INTEGER) as Json[])[0].sale_micros as number;
    };
    const normal = await venta(false, null);
    expect(await venta(true, null)).toBeLessThan(normal);
    expect(await venta(true, 10 * DIA)).toBeLessThan(normal);
    expect(await venta(true, 31 * DIA)).toBe(normal);
  });

  it('en una cadena de cambios manda el primero que sigue en plazo', () => {
    aplicada({ afectadas: ['a', 'b'], avisadas: { a: 0 } });
    guardarSustitucion({ ...sustituciones()['gpt-5.1'], model: 'gpt-6.2-sol', sustituto: 'gpt-7', avisadas: { a: 40 * DIA } });
    expect(modeloVigente('gpt-5.1')).toBe('gpt-7');
    expect(preciosRespetados('a', 'gpt-5.1', 'gpt-7', 50 * DIA)).toEqual(['gpt-6.2-sol']);
    expect(preciosRespetados('a', 'gpt-5.1', 'gpt-7', 80 * DIA)).toEqual([]);
    expect(preciosRespetados('b', 'gpt-5.1', 'gpt-7', 80 * DIA)).toEqual(['gpt-5.1', 'gpt-6.2-sol']);
    expect(preciosRespetados('c', 'gpt-5.1', 'gpt-7', 80 * DIA)).toEqual([]);
  });

  it('si el proveedor no reconoce el sustituto, avisa; deshacer devuelve el anterior y no se repite', async () => {
    await pasada(hoy, [anuncio('gpt-4.1')]);
    const { clave } = cuenta('Caído');
    responder = () => json({ error: { message: 'model_not_found' } }, 404);
    expect((await pedir(clave, { model: 'gpt-4.1', messages: [] })).statusCode).toBe(404);
    expect(abiertas().map((a) => a.title)).toEqual(['El modelo gpt-6-luna no responde']);
    const r = await app.inject({ method: 'POST', url: '/api/ai/gateway/sustituciones/deshacer', payload: { model: 'gpt-4.1' }, headers: { cookie, 'sec-fetch-site': 'same-origin' } });
    expect(r.statusCode, r.body).toBe(200);
    expect(modeloVigente('gpt-4.1')).toBe('gpt-4.1');
    expect(getAllowedModels()).toContain('gpt-4.1');
    expect(abiertas()).toEqual([]);
    responder = () => json({});
    await pasada(hoy + DIA, [anuncio('gpt-4.1')]);
    expect(getAllowedModels()).toContain('gpt-4.1');
  });

  it('las rutas son de administración y rechazan un modelo sin cambio', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/ai/gateway/sustituciones' })).statusCode).toBe(401);
    const h = { cookie, 'sec-fetch-site': 'same-origin' };
    expect((await app.inject({ method: 'POST', url: '/api/ai/gateway/sustituciones/deshacer', payload: { model: '__proto__' }, headers: h })).statusCode).toBe(404);
    const off = await app.inject({ method: 'PUT', url: '/api/ai/gateway/sustituciones', payload: { activas: false }, headers: h });
    expect(off.json()).toMatchObject({ activas: false, cambios: [] });
  });

  it('quita solo lo que cada proveedor ha dejado de admitir', () => {
    expect(cuerpoCompatible('anthropic', { model: 'x', max_tokens: 5, temperature: 1, thinking: {} })).toEqual({ model: 'x', max_tokens: 5 });
    expect(cuerpoCompatible('gemini', { contents: [], generationConfig: { temperature: 1, thinkingConfig: {} } })).toEqual({ contents: [], generationConfig: { temperature: 1 } });
    expect(cuerpoCompatible('openai', { model: 'x', messages: [] })).toBeNull();
  });
});

describe('los servicios que nombran el modelo', () => {
  const madrugada = Date.parse('2026-12-27T04:30:00Z'); // 05:30 en Madrid
  const existe = async () => true;
  /** Un servicio desplegado, con la revisión de configuración al día. */
  function servicio(projectId: string, nombre: string, env: Record<string, string> = {}, tipo: 'git' | 'image' = 'git', config: Json = { repoUrl: 'https://github.com/x/y', branch: 'main', port: 3000, domains: [] }) {
    const s = createService(projectId, nombre, nombre.toLowerCase(), tipo, config as any);
    setEnv(s.id, env);
    const d = createDeployment(s.id, 'manual', 'skyway/propia:1');
    updateDeployment(d.id, { status: 'success', finished_at: Date.now() });
    return s;
  }
  const proyecto = () => {
    const ws = createWorkspaceRow(`Cliente ${randomToken(3)}`);
    negocioRun('UPDATE workspaces SET billing_email = ? WHERE id = ?', 'cliente@ejemplo.es', ws.id);
    const p = createProject(`Proyecto ${randomToken(3)}`, `p-${randomToken(3).toLowerCase()}`);
    negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', ws.id, p.id);
    return p;
  };
  const retirado = (): AvisoCiclo => ({ ...anuncio('gpt-4.1'), estado: 'retirado', fecha: '2026-12-20' });

  it('cambia la variable y despliega, de uno en uno y solo de madrugada', async () => {
    const p = proyecto();
    const a = servicio(p.id, 'Uno', { OPENAI_MODEL: 'gpt-4.1' });
    const b = servicio(p.id, 'Dos', { AI_MODEL: 'gpt-4.1' });
    await pasada(hoy, [retirado()]);
    expect(correos[0].paragraphs!.join(' ')).toContain('El nuevo modelo es facturado según la tarifa del proveedor.');
    await serviciosSustitutosTick(Date.parse('2026-12-27T11:00:00Z'), existe);
    expect(getEnv(a.id).OPENAI_MODEL).toBe('gpt-4.1');
    await serviciosSustitutosTick(madrugada, existe);
    await serviciosSustitutosTick(madrugada, existe);
    const cambiados = [getEnv(a.id).OPENAI_MODEL, getEnv(b.id).AI_MODEL];
    expect(cambiados.filter((m) => m === 'gpt-6-luna')).toHaveLength(1);
    const primero = getEnv(a.id).OPENAI_MODEL === 'gpt-6-luna' ? a : b;
    expect(latestDeployment(primero.id)!.trigger).toBe('modelo-ia');
    updateDeployment(latestDeployment(primero.id)!.id, { status: 'success' });
    await serviciosSustitutosTick(madrugada, existe);
    expect([getEnv(a.id).OPENAI_MODEL, getEnv(b.id).AI_MODEL]).toEqual(['gpt-6-luna', 'gpt-6-luna']);
  });

  it('si el despliegue falla, restablece la variable, avisa y no insiste', async () => {
    const s = servicio(proyecto().id, 'Falla', { OPENAI_MODEL: 'gpt-4.1' });
    await pasada(hoy, [retirado()]);
    await serviciosSustitutosTick(madrugada, existe);
    const dep = latestDeployment(s.id)!;
    updateDeployment(dep.id, { status: 'failed' });
    await serviciosSustitutosTick(madrugada, existe);
    expect(getEnv(s.id).OPENAI_MODEL).toBe('gpt-4.1');
    expect(latestDeployment(s.id)!.id).toBe(dep.id);
    // Queda como estaba: sin «cambios sin desplegar» que frenen el siguiente cambio.
    expect(servicesWithPendingChanges([getService(s.id)!]).size).toBe(0);
    expect(abiertas().map((a) => a.title)).toEqual(['«Falla» sigue con el modelo gpt-4.1']);
    // Lo cambia una persona: el aviso se cierra.
    setEnv(s.id, { OPENAI_MODEL: 'gpt-6.2-sol' });
    await serviciosSustitutosTick(madrugada, existe);
    expect(abiertas()).toEqual([]);
  });

  it('no toca un servicio con cambios sin desplegar, ni arranca uno parado', async () => {
    const p = proyecto();
    const pendiente = servicio(p.id, 'Pendiente', { OPENAI_MODEL: 'gpt-4.1' });
    negocioRun('UPDATE services SET config_rev = config_rev + 1 WHERE id = ?', pendiente.id);
    const parado = servicio(p.id, 'Parado', { OPENAI_MODEL: 'gpt-4.1' });
    negocioRun('UPDATE services SET stopped_at = 1 WHERE id = ?', parado.id);
    await pasada(hoy, [retirado()]);
    await serviciosSustitutosTick(madrugada, existe);
    expect(getEnv(pendiente.id).OPENAI_MODEL).toBe('gpt-4.1');
    expect(getEnv(parado.id).OPENAI_MODEL).toBe('gpt-6-luna');
    expect(latestDeployment(parado.id)!.trigger).toBe('manual');
    expect(abiertas()).toHaveLength(1);
  });

  it.each(['variable', 'parada', 'despliegue', 'desactivado'] as const)('no pisa el cambio %s durante la consulta de imagen', async (cambio) => {
    const s = servicio(proyecto().id, 'Concurrencia', { OPENAI_MODEL: 'gpt-4.1' });
    const base = latestDeployment(s.id)!.id;
    let manual: string | null = null;
    await pasada(hoy, [retirado()]);
    await serviciosSustitutosTick(madrugada, async () => {
      if (cambio === 'variable') {
        setEnv(s.id, { OPENAI_MODEL: 'gpt-6.2-sol' });
        negocioRun('UPDATE services SET config_rev = config_rev + 1 WHERE id = ?', s.id);
      } else if (cambio === 'parada') {
        negocioRun('UPDATE services SET stopped_at = 1 WHERE id = ?', s.id);
      } else if (cambio === 'despliegue') {
        manual = createDeployment(s.id, 'manual').id;
      } else setSustitucionAutomatica(false);
      return true;
    });
    expect(getEnv(s.id).OPENAI_MODEL).toBe(cambio === 'variable' ? 'gpt-6.2-sol' : 'gpt-4.1');
    expect(latestDeployment(s.id)!.id).toBe(manual ?? base);
    expect(sustituciones()['gpt-4.1'].servicios).toHaveLength(0);
  });

  it('al fallar una variable heredada, vuelve a heredar en vez de dejar una variable local', async () => {
    const p = proyecto();
    setProjectVars(p.id, { OPENAI_MODEL: 'gpt-4.1' });
    const s = servicio(p.id, 'Heredada');
    await pasada(hoy, [retirado()]);
    await serviciosSustitutosTick(madrugada, existe);
    expect(getEnv(s.id).OPENAI_MODEL).toBe('gpt-6-luna');
    const dep = latestDeployment(s.id)!;
    updateDeployment(dep.id, { status: 'failed' });
    await serviciosSustitutosTick(madrugada, existe);
    expect(Object.hasOwn(getEnv(s.id), 'OPENAI_MODEL')).toBe(false);
    expect(getProjectVars(p.id).OPENAI_MODEL).toBe('gpt-4.1');
    expect(servicesWithPendingChanges([getService(s.id)!]).size).toBe(0);
  });

  it('si falla la reserva, no deja la variable cambiada ni un despliegue huérfano', async () => {
    const s = servicio(proyecto().id, 'Reserva', { OPENAI_MODEL: 'gpt-4.1' });
    const base = latestDeployment(s.id)!.id;
    const rev = getService(s.id)!.config_rev;
    await pasada(hoy, [retirado()]);
    encoladoFalla = true;
    await expect(serviciosSustitutosTick(madrugada, existe)).rejects.toThrow('No se pudo completar la reserva');
    expect(getEnv(s.id).OPENAI_MODEL).toBe('gpt-4.1');
    expect(getService(s.id)!.config_rev).toBe(rev);
    expect(latestDeployment(s.id)!.id).toBe(base);
    expect(sustituciones()['gpt-4.1'].servicios).toHaveLength(0);
    encoladoFalla = false;
    await serviciosSustitutosTick(madrugada, existe);
    expect(getEnv(s.id).OPENAI_MODEL).toBe('gpt-6-luna');
    expect(latestDeployment(s.id)!.trigger).toBe('modelo-ia');
  });

  it('restaura el valor propio literal si el sustituto cambia otra vez durante el despliegue', async () => {
    const s = servicio(proyecto().id, 'Cambio de alias', { OPENAI_MODEL: ' gpt-4.1 ' });
    await pasada(hoy, [retirado()]);
    await serviciosSustitutosTick(madrugada, existe);
    const dep = latestDeployment(s.id)!;
    guardarSustitucion({ ...sustituciones()['gpt-4.1'], sustituto: 'gpt-6.2-sol' });
    updateDeployment(dep.id, { status: 'failed' });
    await serviciosSustitutosTick(madrugada, existe);
    expect(getEnv(s.id).OPENAI_MODEL).toBe(' gpt-4.1 ');
    expect(sustituciones()['gpt-4.1'].servicios[0].estado).toBe('fallido');
  });

  it('despliega siempre la imagen en marcha, también en una web subida; un servicio de imagen no se toca', async () => {
    const p = proyecto();
    const subida = servicio(p.id, 'Subida', { OPENAI_MODEL: 'gpt-4.1' }, 'image', { image: '', staticSite: {} });
    const imagen = servicio(p.id, 'Imagen', { OPENAI_MODEL: 'gpt-4.1' }, 'image', { image: 'alpine:latest' });
    await pasada(hoy, [retirado()]);
    await serviciosSustitutosTick(madrugada, existe);
    expect(latestDeployment(subida.id)).toMatchObject({ trigger: 'modelo-ia', image_tag: 'skyway/propia:1' });
    updateDeployment(latestDeployment(subida.id)!.id, { status: 'success' });
    await serviciosSustitutosTick(madrugada, existe);
    expect(getEnv(imagen.id).OPENAI_MODEL).toBe('gpt-4.1');
    expect(latestDeployment(imagen.id)!.trigger).toBe('manual');
    expect(abiertas().map((a) => a.title)).toEqual(['«Imagen» sigue con el modelo gpt-4.1']);
  });

  it('mira su despliegue: si salió bien, el fallo de otro posterior no lo deshace; si se cortó, vale el que lo repite', async () => {
    const p = proyecto();
    const s = servicio(p.id, 'Posterior', { OPENAI_MODEL: 'gpt-4.1' });
    await pasada(hoy, [retirado()]);
    await serviciosSustitutosTick(madrugada, existe);
    updateDeployment(latestDeployment(s.id)!.id, { status: 'success' });
    updateDeployment(createDeployment(s.id, 'manual').id, { status: 'failed' });
    await serviciosSustitutosTick(madrugada, existe);
    expect(getEnv(s.id).OPENAI_MODEL).toBe('gpt-6-luna');
    expect(sustituciones()['gpt-4.1'].servicios[0].estado).toBe('hecho');

    const cortado = servicio(p.id, 'Cortado', { OPENAI_MODEL: 'gpt-4.1' });
    await serviciosSustitutosTick(madrugada, existe);
    updateDeployment(latestDeployment(cortado.id)!.id, { status: 'failed' });
    const repetido = createDeployment(cortado.id, 'reintento');
    await serviciosSustitutosTick(madrugada, existe);
    expect(getEnv(cortado.id).OPENAI_MODEL).toBe('gpt-6-luna');
    updateDeployment(repetido.id, { status: 'success' });
    await serviciosSustitutosTick(madrugada, existe);
    expect(sustituciones()['gpt-4.1'].servicios.map((x) => x.estado)).toEqual(['hecho', 'hecho']);
  });

  it('una variable compartida se cambia servicio a servicio, sin dejar a los demás con cambios a medias', async () => {
    const p = proyecto();
    setProjectVars(p.id, { OPENAI_MODEL: 'gpt-4.1' });
    const a = servicio(p.id, 'Web');
    const b = servicio(p.id, 'Bot');
    await pasada(hoy, [retirado()]);
    for (let i = 0; i < 2; i++) {
      await serviciosSustitutosTick(madrugada, existe);
      for (const s of [a, b]) if (latestDeployment(s.id)!.trigger === 'modelo-ia') updateDeployment(latestDeployment(s.id)!.id, { status: 'success' });
    }
    expect(getProjectVars(p.id).OPENAI_MODEL).toBe('gpt-4.1');
    expect([getEnv(a.id).OPENAI_MODEL, getEnv(b.id).OPENAI_MODEL]).toEqual(['gpt-6-luna', 'gpt-6-luna']);
  });

  it('si el sustituto también se retira, el servicio pasa al que responde hoy', async () => {
    const s = servicio(proyecto().id, 'Cadena', { OPENAI_MODEL: 'gpt-4.1' });
    await pasada(hoy, [retirado(), { ...anuncio('gpt-6-luna', '2026-12-20', ['gpt-6.2-sol']), estado: 'redirigido' }]);
    guardarSustitucion({ ...sustituciones()['gpt-4.1'], model: 'gpt-6-luna', sustituto: 'gpt-6.2-sol' });
    guardarSustitucion({ ...sustituciones()['gpt-4.1'], sustituto: 'gpt-6-luna' });
    await serviciosSustitutosTick(madrugada, existe);
    expect(getEnv(s.id).OPENAI_MODEL).toBe('gpt-6.2-sol');
  });

  it('un modelo escrito en el código no se puede cambiar: sigue avisando', async () => {
    servicio(proyecto().id, 'Codigo', { SKYWAY_WATCHDOG_MODELS: '["gpt-4.1"]' });
    await pasada(hoy, [retirado()]);
    expect(abiertas()).toHaveLength(1);
  });
});

describe('texto del aviso', () => {
  const base = { proveedor: 'OpenAI', antes: 'a', despues: 'b', aplicarAt: Date.parse('2027-01-07T00:00:00Z'), retirada: '2027-01-14', subeDesde: Date.parse('2027-01-25T12:00:00Z'), hecho: false };
  it('dice qué cambia, cuándo, cuánto sube y cómo darse de baja', () => {
    expect(textoCambioDeModelo({ ...base, precio: 'igual' }).paragraphs!.join(' ')).toContain('El precio que pagas a Nubimio no aumenta.');
    const t = textoCambioDeModelo({ ...base, precio: { pct: 16, antes: '1 €, + IVA', despues: '2 €, + IVA' } });
    const texto = t.paragraphs!.join(' ');
    expect(texto).toContain('aumenta alrededor de un 16 % de media');
    expect(texto).toContain('25 de enero de 2027');
    expect(texto).toContain('La baja será efectiva desde el día de tu respuesta');
    expect(t.details!.map((d) => d.label)).toEqual(expect.arrayContaining(['Precio actual', 'Nuevo precio']));
  });
  it('si ya se ha cambiado, lo dice en pasado', () => {
    expect(textoCambioDeModelo({ ...base, hecho: true, precio: 'igual' }).paragraphs![0]).toContain('Se ha sustituido por un modelo equivalente');
  });

  it('un modelo que Skyway no ofrece lo cobra el proveedor: se avisa aunque la cuenta tenga clave de Skyway', async () => {
    const { id } = cuenta('Clave propia y de Skyway');
    updateWorkspaceAi(id, { ai_billing_mode: 'cost_plus' });
    setAllowedModels(['gpt-6.2-sol']);
    const p = createProject('Bot directo', 'bot-directo');
    negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', id, p.id);
    const s = createService(p.id, 'Bot', 'bot', 'image', { image: 'alpine' } as any);
    setEnv(s.id, { OPENAI_MODEL: 'gpt-4o-2024-05-13' });
    await pasada(hoy, [{ ...anuncio('gpt-4o-2024-05-13'), estado: 'redirigido', fecha: null }]);
    expect(correos.map((c) => c.workspaceId)).toEqual([id]);
    expect(correos[0].paragraphs!.join(' ')).toContain('El nuevo modelo es facturado según la tarifa del proveedor.');
  });

  it('a quien paga por modelo le llega cuánto sube; un correo devuelto no cuenta como aviso', async () => {
    const { id } = cuenta('Paga por modelo', ['gpt-5.1']);
    updateWorkspaceAi(id, { ai_billing_mode: 'cost_plus' });
    const retirada = anuncio('gpt-5.1', '2027-01-14', ['gpt-6.2-sol']);
    await pasada(hoy, [retirada]);
    expect(correos[0].paragraphs!.join(' ')).toMatch(/aumenta alrededor de un 1\d % de media/);
    expect(correos[0].details!.find((d) => d.label === 'Nuevo precio')!.value).toContain('+ IVA');
    const destino = String(correos[0].to);
    negocioRun("INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status, devuelto_at) VALUES ('m1', ?, ?, 'ai_model_change', ?, 's', 'smtp', 'sent', ?)", hoy, id, destino, hoy + 1);
    await pasada(hoy + DIA, [retirada]);
    expect(sustituciones()['gpt-5.1'].avisadas).toEqual({});
    expect(correos).toHaveLength(1);
    // Con otra dirección se avisa de nuevo y el plazo empieza ahí.
    negocioRun("UPDATE workspaces SET billing_email = 'nueva@ejemplo.es' WHERE id = ?", id);
    await pasada(hoy + 2 * DIA, [retirada]);
    expect(correos).toHaveLength(2);
    expect(sustituciones()['gpt-5.1'].avisadas[id]).toBe(hoy + 2 * DIA);
  });
});
