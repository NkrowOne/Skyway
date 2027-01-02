/**
 * Lo que contestan negocios y clientes: qué pasa por la IA, qué ve un hilo y qué
 * solo ve una persona, y cómo se contesta. Mailway, JMAP y Anthropic son dobles.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAnthropicApiKey } from '../src/aigateway';
import { buildApp } from '../src/app';
import * as avisoseguro from '../src/avisoseguro';
import { savePortalSettings } from '../src/brandmail';
import { hashCaptacion } from '../src/captacionauth';
import { bajaLeidaPorIa, filaRespuesta, respuestasCaptacionTick, textoAviso, vistaSegura } from '../src/captacionrespuestas';
import { motivosDeBaja } from '../src/captacionbajas';
import {
  closeDb,
  createProduct,
  createWorkspaceRow,
  getCaptacionOportunidad,
  getSetting,
  guardarCaptacionOportunidad,
  initDb,
  insertCaptacionKey,
  listAlerts,
  listAudit,
  listProducts,
  negocioAll,
  negocioRun,
  setSetting,
  updateProduct,
  updateWorkspace,
} from '../src/db';
import { estadoIaInterna, gastoInternoCents, guardarIaInterna } from '../src/iainterna';
import { listarPendientes } from '../src/pendientes';
import { presupuestosPorSlug } from '../src/captacioncircuito';
import { pidePresupuesto, tieneDominio } from '../src/presupuestointeresado';
import { anularPrimerEnvio, createQuote, deleteQuote, getQuote, listQuoteEvents, quotePublicUrl, registrarEnvio, updateQuote, type QuoteInput } from '../src/quotes';
import { getRemitente, guardarRemitente } from '../src/remitente';
import { importesDesconocidos, motivoAMano, respuestasIaTick, resumenSeguro } from '../src/respuestasia';
import { referencias } from '../src/respuestasenvio';
import { TOPE_TOTAL_DEFECTO_CENTS, estadoTopeIa, guardarTopeTotal } from '../src/topeia';
import { randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

type Json = any;
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const CLAVE_IA = 'sk-ant-secreta-interna';
const CLAVE_CLIENTES = 'sk-ant-de-los-clientes';
const INTERNA = '/api/ai/interna';
const PENDIENTES = '/api/captacion/respuestas';
const ADMIN = '/api/captacion-admin/respuestas';
let app: FastifyInstance;
let cookie = '';
let tokenApi = '';
let claveLee = '';
const persona = () => ({ cookie, ...SAME_ORIGIN });
const con = (clave: string) => ({ authorization: `Bearer ${clave}` });

async function call(method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.statusCode, body: r.body, json: r.json() as Json };
}

let falloSpam = false;
const correos: { id: string; de: string; asunto: string; texto: string; at: number; dmarc: boolean | 'none'; para?: string; spam?: boolean; responde?: string; informe?: boolean }[] = [];
const ia = {
  peticiones: [] as { clave: string; cuerpo: Json }[],
  estado: 200,
  stop: 'end_turn',
  salida: { categoria: 'interesado', resumen: 'Quiere seguir adelante.', borrador: 'Hola:\n\nGracias por tu respuesta.' } as Json,
  uso: { input_tokens: 1_000_000, output_tokens: 100_000 },
};
const envios: { clave: string; cuerpo: Json; idempotencia: string }[] = [];
/** El estado con el que falla Mailway, o 0. */
let envioFalla = 0;
/** Mailway no sabe si ha salido: se cortó a mitad. */
let envioDudoso = false;

function jmap(url: string, init?: RequestInit): Response {
  if (url.endsWith('/.well-known/jmap')) return Response.json({ apiUrl: 'https://mail.example.com/jmap/', primaryAccounts: { 'urn:ietf:params:jmap:mail': 'c' } });
  let carpeta: string | null = null;
  const methodResponses = (JSON.parse(String(init?.body)).methodCalls as [string, Json, string][]).map(([m, args, tag]) => {
    if (falloSpam && m === 'Mailbox/query' && args.filter.role === 'junk') return ['error', { type: 'serverFail' }, tag];
    if (m === 'Mailbox/query') return [m, { ids: [args.filter.role] }, tag];
    if (m === 'Email/query') {
      carpeta = args.filter.inMailbox;
      return [m, { ids: [] }, tag];
    }
    const list = correos
      .filter((c) => carpeta === null || (carpeta === 'junk') === !!c.spam)
      .filter((c) => (args.ids ? args.ids.includes(c.id) : true))
      .map((c) => ({
        id: c.id,
        from: [{ email: c.de }],
        to: [{ email: c.para ?? 'respuestas@nubimio.test' }],
        subject: c.asunto,
        receivedAt: new Date(c.at).toISOString(),
        messageId: [`${c.id}@cliente.es`],
        references: [c.responde ?? 'propuesta@web.nubimio.test'],
        textBody: [{ partId: '1' }],
        bodyValues: { 1: { value: c.texto } },
        ...(c.informe ? { 'header:Content-Type:asText': 'multipart/report; report-type=feedback-report' } : {}),
        'header:Authentication-Results:asText:all': [c.dmarc === 'none' ? 'mail.example.com; spf=pass; dmarc=none' : c.dmarc ? 'mail.example.com; dmarc=pass' : 'mail.example.com; dmarc=fail'],
      }));
    return [m, { list }, tag];
  });
  return Response.json({ methodResponses });
}

function anthropic(url: string, init?: RequestInit): Response {
  const clave = (new Headers(init?.headers).get('authorization') ?? '').slice(7);
  if (url.includes('/v1/models/')) {
    return clave === CLAVE_IA || clave.startsWith(CLAVE_CLIENTES)
      ? Response.json({ id: 'claude-sonnet-5-6', type: 'model' })
      : Response.json({ type: 'error', error: { type: 'authentication_error', message: 'x' } }, { status: 401 });
  }
  ia.peticiones.push({ clave, cuerpo: JSON.parse(String(init?.body)) });
  if (ia.estado !== 200) return Response.json({ type: 'error', error: { type: 'invalid_request_error', message: 'el texto privado' } }, { status: ia.estado });
  return Response.json({
    id: `msg_${ia.peticiones.length}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-5-6',
    stop_reason: ia.stop,
    content: [{ type: 'text', text: JSON.stringify(ia.salida) }],
    usage: ia.uso,
  });
}

let n = 0;
/** Llega un correo, Skyway lo lee y, después, la IA. Devuelve el id de la respuesta. */
async function llega(c: { slug?: string; informe?: boolean; spam?: boolean; responde?: string; de?: string; asunto?: string; texto: string; dmarc?: boolean | 'none'; sector?: string; para?: string }): Promise<string> {
  const id = `m${++n}`;
  const slug = c.slug ?? `negocio-${n}`;
  if (!c.de) {
    guardarCaptacionOportunidad({ slug, id_fuente: `osm:${slug}`, nombre: `Negocio ${slug}`, estado: 'presentada', datos: JSON.stringify({ correo: `ana.lopez@${slug}.es`, sector: c.sector ?? 'taller' }) });
  }
  correos.push({ id, de: c.de ?? `ana.lopez@${slug}.es`, asunto: c.asunto ?? 'Re: Su web', texto: c.texto, at: Date.now() - 1000, dmarc: c.dmarc ?? true, para: c.para, spam: c.spam, responde: c.responde, informe: c.informe });
  await respuestasCaptacionTick();
  await respuestasIaTick();
  return negocioAll<{ id: string }>('SELECT id FROM captacion_respuestas WHERE jmap_id = ?', id)[0].id;
}
/** Sin pasar por la ruta, que pone en marcha otra lectura con la IA en segundo plano. */
const segura = async (id: string) => vistaSegura(filaRespuesta(id)!);
const alertaIa = () => listAlerts({ openOnly: true }).find((a) => a.dedupe_key === 'captacion:respuestas-ia');
const TEXTO = 'Hola:\n\nGracias por tu respuesta.\n\nUn saludo,\nEl equipo de Nubimio';

beforeAll(async () => {
  initDb();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (entrada: string | URL | Request, init?: RequestInit) => {
      const url = String(entrada instanceof Request ? entrada.url : entrada);
      if (url.startsWith('https://mail.example.com/')) return jmap(url, init);
      if (url.startsWith('https://api.anthropic.com/')) return anthropic(url, init);
      if (url === `${MW_BASE}/v1/send`) {
        const h = new Headers(init?.headers);
        envios.push({ clave: (h.get('authorization') ?? '').slice(7), cuerpo: JSON.parse(String(init?.body)), idempotencia: h.get('idempotency-key') ?? '' });
        if (envioDudoso) return Response.json({ id: 's1', status: 'failed', code: 'delivery_unknown', error: 'Se ha cortado a mitad.' });
        return envioFalla ? Response.json({ error: 'No disponible' }, { status: envioFalla }) : Response.json({ id: 's1', status: 'sent' });
      }
      return fakeFetch(url, init as never);
    }),
  );
  app = buildApp();
  await app.ready();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: SAME_ORIGIN });
  cookie = String(setup.headers['set-cookie']).split(';')[0];
  tokenApi = (await call('POST', '/api/tokens', persona(), { name: 'Agente' })).json.token;
  expect(tokenApi).toMatch(/^sky_/);
  expect((await call('PUT', '/api/mailway/config', persona(), { baseUrl: MW_BASE, token: MW_TOKEN })).status).toBe(200);
  savePortalSettings({ supportEmail: 'hola@nubimio.test' });
  mw.clients.push({ id: 'cli_n', name: 'Nubimio', slug: 'nubimio', externalRef: null, suspended: false, planId: 'pln_1' });
  mw.domains.push({ id: 'dom_n', clientId: 'cli_n', domain: 'nubimio.test', status: 'active', ownershipVerifiedAt: 1 });
  mw.mailboxes.push({ id: 'mbx_r', domainId: 'dom_n', domain: 'nubimio.test', localPart: 'respuestas', email: 'respuestas@nubimio.test', displayName: '', quotaMb: 1024, status: 'active', usedBytes: 0 });
  claveLee = `skc_${randomToken(24)}`;
  insertCaptacionKey({ name: 'Atención', key_hash: hashCaptacion(claveLee), prefix: claveLee.slice(0, 12), created_by: null, expires_at: Date.now() + 86_400_000, lee_respuestas: 1 });
  for (const [name, price_cents] of [['Dominio nuevo .es', 1200], ['Dominio nuevo .com', 2000]] as const) {
    createProduct({ name, category: 'dominio', billing_model: 'subscription', price_cents, interval: 'yearly', tax_rate: 21 } as never);
  }
  createProduct({ name: 'Pack Arranque', category: 'web', billing_model: 'flat_one_off', price_cents: 12000, interval: 'one_off', tax_rate: 21 } as never);
  expect((await call('POST', '/api/captacion-admin/buzones/captacion/conectar', persona(), { buzon: 'respuestas@nubimio.test' })).status).toBe(200);
});
beforeEach(() => {
  Object.assign(ia, { estado: 200, stop: 'end_turn', salida: { categoria: 'interesado', resumen: 'Quiere seguir adelante.', borrador: 'Hola:\n\nGracias por tu respuesta.' }, uso: { input_tokens: 1000, output_tokens: 100 } });
  envioFalla = 0;
  envioDudoso = false;
});
afterAll(async () => {
  await app.close();
  closeDb();
  vi.unstubAllGlobals();
});

describe('la clave de uso interno', () => {
  it('sin ella no se usa la de los clientes, y no tenerla no es una avería', async () => {
    setAnthropicApiKey(CLAVE_CLIENTES);
    const id = await llega({ texto: 'Me interesa' });
    expect(ia.peticiones).toHaveLength(0);
    expect(await segura(id)).toMatchObject({ lectura: 'pendiente', resumen: null });
    expect(estadoIaInterna()).toMatchObject({ configurada: false, origen: null, claveDeClientes: true, motivo: 'sin_clave' });
    expect(alertaIa()).toBeUndefined();
  });

  it('solo se cambia con la sesión del navegador, se comprueba, va cifrada y no se devuelve', async () => {
    expect((await call('PUT', INTERNA, con(tokenApi), { clave: CLAVE_IA })).status).toBe(403);
    expect((await call('PUT', INTERNA, persona(), { clave: 'sk-ant-mala' })).json.code).toBe('clave_no_valida');
    const r = await call('PUT', INTERNA, persona(), { clave: CLAVE_IA });
    expect(r.json).toMatchObject({ configurada: true, origen: 'propia', disponible: true, motivo: null });
    expect(r.body + (await call('GET', INTERNA, persona())).body + JSON.stringify(listAudit({ limit: 20 }))).not.toContain(CLAVE_IA);
    expect(getSetting('ai.interna.clave')).not.toContain(CLAVE_IA);
    await respuestasIaTick();
    expect(ia.peticiones.at(-1)!.clave).toBe(CLAVE_IA);
  });

  it('mide el gasto, no lo factura a nadie y se para al llegar al tope', async () => {
    const antes = gastoInternoCents();
    ia.uso = { input_tokens: 1_000_000, output_tokens: 100_000 };
    await llega({ texto: 'Me interesa' });
    // 2 $ de entrada y 1 $ de salida; sin cambio guardado, un dólar cuenta como un euro.
    expect(gastoInternoCents() - antes).toBeCloseTo(300, 5);
    expect(negocioAll<Json>("SELECT SUM(sale_micros) AS v FROM ai_usage_hourly WHERE workspace_id = 'interno'")[0].v).toBe(0);
    // Con su propia clave tiene su tope aparte: no gasta el de los clientes.
    expect(estadoTopeIa().gastoCents).toBe(0);
    await call('PUT', INTERNA, persona(), { topeCents: 100 });
    const hechas = ia.peticiones.length;
    const id = await llega({ texto: 'Me interesa' });
    expect(ia.peticiones).toHaveLength(hechas);
    expect(estadoIaInterna()).toMatchObject({ disponible: false, motivo: 'tope' });
    expect((await segura(id)).lectura).toBe('pendiente');
    expect(alertaIa()).toMatchObject({ type: 'ia_interna', message: expect.stringContaining('tope mensual') });
    await call('PUT', INTERNA, persona(), { topeCents: 100_000 });
    expect(alertaIa()).toBeUndefined();
    await respuestasIaTick();
    expect((await segura(id)).lectura).toBe('hecha');
  });
});

describe('la clave de los clientes, si un administrador la elige', () => {
  beforeAll(() => {
    negocioRun('DELETE FROM ai_usage_hourly');
  });
  afterAll(async () => {
    guardarTopeTotal(TOPE_TOTAL_DEFECTO_CENTS);
    expect((await call('PUT', INTERNA, persona(), { clave: CLAVE_IA })).json.origen).toBe('propia');
  });

  it('solo con la sesión del navegador, queda apuntado y no se guarda una copia', async () => {
    expect((await call('PUT', INTERNA, con(tokenApi), { compartida: true })).status).toBe(403);
    expect((await call('PUT', INTERNA, persona(), { clave: CLAVE_IA, compartida: true })).status).toBe(400);
    // Mientras tenga la suya, manda la suya; y quitarla no pasa a la de los clientes.
    expect((await call('PUT', INTERNA, persona(), { compartida: true })).json.code).toBe('clave_propia');
    expect((await call('PUT', INTERNA, persona(), { clave: '' })).json).toMatchObject({ origen: null, motivo: 'sin_clave' });
    const r = await call('PUT', INTERNA, persona(), { compartida: true });
    expect(r.json).toMatchObject({ configurada: true, origen: 'clientes', disponible: true });
    const [apunte] = listAudit({ limit: 1 });
    expect(apunte).toMatchObject({ action: 'ai_interna_actualizada', detail: 'usa la clave de los clientes', actor: 'admin@example.com' });
    expect(apunte.ts).toBeGreaterThan(Date.now() - 60_000);
    const guardado = negocioAll<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE 'ai.interna.%'");
    expect(guardado.map((s) => s.key)).toContain('ai.interna.compartida');
    expect(r.body + JSON.stringify(guardado)).not.toContain(CLAVE_CLIENTES);
  });

  it('el gasto se apunta como uso interno y cuenta en los dos topes', async () => {
    ia.uso = { input_tokens: 1_000_000, output_tokens: 100_000 };
    await llega({ texto: 'Me interesa' });
    expect(ia.peticiones.at(-1)!.clave).toBe(CLAVE_CLIENTES);
    expect(gastoInternoCents()).toBeCloseTo(300, 5);
    expect(estadoTopeIa().gastoCents).toBe(300);
    expect(negocioAll<Json>('SELECT DISTINCT workspace_id, sale_micros FROM ai_usage_hourly')).toEqual([{ workspace_id: 'interno', sale_micros: 0 }]);
    // Alcanzado el tope total, tampoco pregunta la IA interna.
    guardarTopeTotal(300);
    const hechas = ia.peticiones.length;
    const id = await llega({ texto: 'Me interesa' });
    expect(ia.peticiones).toHaveLength(hechas);
    expect((await segura(id)).lectura).toBe('pendiente');
    expect(alertaIa()!.message).toContain('tope total');
    guardarTopeTotal(TOPE_TOTAL_DEFECTO_CENTS);
    await respuestasIaTick();
    expect((await segura(id)).lectura).toBe('hecha');
    expect(alertaIa()).toBeUndefined();
  });

  it('si esa clave cambia o se quita, se detiene y avisa: nunca usa otra por su cuenta', async () => {
    const hechas = ia.peticiones.length;
    for (const nueva of [`${CLAVE_CLIENTES}-nueva`, null]) {
      setAnthropicApiKey(nueva);
      await llega({ texto: 'Me interesa' });
      expect(estadoIaInterna()).toMatchObject({ configurada: false, origen: null, motivo: 'clave_cambiada' });
      expect(alertaIa()!.message).toContain('es necesario volver a elegirla');
    }
    expect(ia.peticiones).toHaveLength(hechas);
    expect((await call('PUT', INTERNA, persona(), { compartida: true })).json.code).toBe('sin_clave_clientes');
    setAnthropicApiKey('sk-ant-mala');
    expect((await call('PUT', INTERNA, persona(), { compartida: true })).json.code).toBe('clave_no_valida');
    setAnthropicApiKey(`${CLAVE_CLIENTES}-nueva`);
    expect((await call('PUT', INTERNA, persona(), { compartida: true })).json.disponible).toBe(true);
    expect(alertaIa()).toBeUndefined();
    // Dejar de usarla es una elección, no una avería.
    expect((await call('PUT', INTERNA, persona(), { compartida: false })).json.motivo).toBe('sin_clave');
    await respuestasIaTick();
    expect(ia.peticiones).toHaveLength(hechas);
    expect(alertaIa()).toBeUndefined();
  });

  it('guardar una clave propia deja de usar la de los clientes', async () => {
    await call('PUT', INTERNA, persona(), { compartida: true });
    expect((await call('PUT', INTERNA, persona(), { clave: CLAVE_IA })).json.origen).toBe('propia');
    expect((await call('PUT', INTERNA, persona(), { clave: '' })).json).toMatchObject({ origen: null, motivo: 'sin_clave' });
  });
});

describe('qué ve cada uno', () => {
  it('la IA recibe el mensaje sin la dirección; el hilo, solo el tipo y el resumen', async () => {
    const id = await llega({ slug: 'taller-sur', texto: 'Soy Ana López, 600 123 123. Me interesa.' });
    const cuerpo = JSON.stringify(ia.peticiones.at(-1)!.cuerpo);
    expect(cuerpo).toContain('Me interesa.');
    expect(cuerpo).not.toContain('ana.lopez@');
    expect(cuerpo).toContain('Pack Arranque: 120,00 € + IVA (145,20 € con IVA)');
    // El dominio se paga aparte cada año, y sus precios salen del catálogo.
    expect(cuerpo).toContain('El dominio que registra Nubimio se paga aparte cada año, al precio de «Precios vigentes».');
    expect(cuerpo).toContain('Dominio nuevo .es: 12,00 € + IVA (14,52 € con IVA), al año');
    expect(cuerpo).toContain('Dominio nuevo .com: 20,00 € + IVA (24,20 € con IVA), al año');
    const r = await call('GET', PENDIENTES, con(claveLee));
    expect(r.json.respuestas.find((x: Json) => x.id === id)).toMatchObject({ slug: 'taller-sur', categoria: 'interesado', resumen: 'Quiere seguir adelante.', lectura: 'hecha' });
    expect(r.body).not.toMatch(/Ana|600 123|ana\.lopez|Gracias por tu respuesta|Negocio /);
    // El borrador, cifrado en la base.
    expect(negocioAll<Json>('SELECT borrador FROM captacion_respuestas WHERE id = ?', id)[0].borrador).toMatch(/^v1\./);
  });

  it('el mensaje y el borrador exigen una persona: ni la clave ni un token de API', async () => {
    const id = await llega({ texto: 'Me interesa' });
    for (const h of [con(claveLee), con(tokenApi)]) {
      for (const url of [ADMIN, `${ADMIN}/${id}`]) expect((await call('GET', url, h)).status, url).toBe(403);
      expect((await call('POST', `${ADMIN}/${id}/enviar`, h, { texto: TEXTO })).status).toBe(403);
    }
    expect((await call('GET', `${PENDIENTES}?todas=1`, con(tokenApi))).body).not.toContain('Me interesa');
    const r = await call('GET', `${ADMIN}/${id}`, persona());
    expect(r.json).toMatchObject({ correo: { texto: 'Me interesa', autenticado: true }, puedeEnviar: true, importesPorRevisar: [] });
    expect(r.json.borrador).toMatch(/^Hola:\n\nGracias por tu respuesta\.\n\nUn saludo,\nEl equipo de Nubimio$/);
  });

  it('la lista de una persona dice quién escribe si no es de un negocio conocido, y sale igual sin el buzón', async () => {
    const [sin, suyo, borrado] = [await llega({ de: 'pilar@herbolario.example', texto: 'Me interesa' }), await llega({ slug: 'taller-sur', texto: 'Me interesa' }), await llega({ de: 'otra@tienda.example', texto: 'Me interesa' })];
    correos.splice(correos.findIndex((c) => c.de === 'otra@tienda.example'), 1);
    const lista = async () => {
      const r = (await call('GET', `${ADMIN}?todas=1`, persona())).json.respuestas as Json[];
      return [sin, suyo, borrado].map((id) => r.find((x) => x.id === id)?.de);
    };
    expect(await lista()).toEqual(['pilar@herbolario.example', null, null]);
    // Un hilo no lo ve.
    for (const h of [con(claveLee), con(tokenApi)]) expect((await call('GET', `${PENDIENTES}?todas=1`, h)).body).not.toContain('herbolario');
    const buzon = getSetting('captacion.buzon.captacion')!;
    setSetting('captacion.buzon.captacion', JSON.stringify({ ...JSON.parse(buzon), clave: 'rota' }));
    try {
      expect(await lista()).toEqual([null, null, null]);
    } finally {
      setSetting('captacion.buzon.captacion', buzon);
    }
  });

  it('salud, despachos y reclamaciones no pasan por la IA', async () => {
    const hechas = ia.peticiones.length;
    const casos: [Parameters<typeof llega>[0], string][] = [
      [{ texto: 'No puedo: me operan, estoy de baja médica.' }, 'delicada'],
      [{ texto: 'Me interesa', sector: 'Abogados' }, 'delicada'],
      [{ texto: 'Voy a denunciarles ante la AEPD.' }, 'legal'],
    ];
    for (const [c, motivo] of casos) expect(await segura(await llega(c))).toMatchObject({ lectura: 'a_mano', motivo, resumen: null });
    expect(ia.peticiones).toHaveLength(hechas);
    const c = (texto: string, de = 'a@b.es') => motivoAMano({ asunto: '', texto, de, para: [] }, []);
    expect(c('Me interesa', 'info@ruizabogados.es')).toBe('delicada');
    expect(c('Un saludo y muchas gracias')).toBeNull();
    expect(c('¿Cuánto cuesta el dominio?')).toBeNull();
  });

  it('un informe de abuso no pasa por la IA: podría leerlo como la baja del negocio que nombra', async () => {
    const hechas = ia.peticiones.length;
    const id = await llega({ informe: true, de: 'staff@hotmail.com', asunto: 'Email Feedback Report', texto: 'This is an email abuse report.' });
    expect(await segura(id)).toMatchObject({ lectura: 'a_mano', motivo: 'ia', resumen: null });
    expect(ia.peticiones).toHaveLength(hechas);
  });

  it('una solicitud sobre datos personales la lleva una persona, también sin clave de IA', async () => {
    const hechas = ia.peticiones.length;
    const antes = getSetting('ai.interna.clave');
    setSetting('ai.interna.clave', null);
    const id = await llega({ texto: 'Quiero saber qué datos tienen de mí.' });
    const r = await call('GET', PENDIENTES, con(claveLee));
    expect(r.json.respuestas.find((x: Json) => x.id === id)).toMatchObject({ lectura: 'a_mano', motivo: 'datos', categoria: null, resumen: null });
    expect(r.body).not.toContain('qué datos tienen');
    setSetting('ai.interna.clave', antes);
    expect(await segura(await llega({ para: 'Privacidad@nubimio.test', texto: 'Buenos días, tengo una consulta.' }))).toMatchObject({ motivo: 'datos' });
    // El origen de su correo tiene texto fijo, y no sale sin completar la fuente.
    const origen = await llega({ texto: '¿De dónde han sacado mi correo?' });
    const { borrador } = (await call('GET', `${ADMIN}/${origen}`, persona())).json;
    expect(borrador).toContain('La dirección es la que tu negocio publica como contacto en [');
    expect((await call('POST', `${ADMIN}/${origen}/enviar`, persona(), { texto: borrador })).json.code).toBe('falta_dato');
    // La baja se registra, pero la supresión la contesta una persona.
    const baja = await llega({ slug: 'borra-datos', texto: 'Borren mis datos.' });
    expect(await segura(baja)).toMatchObject({ tipo: 'baja', motivo: 'datos', atendidaAt: null });
    expect((await call('GET', `${ADMIN}/${baja}`, persona())).json.borrador).toContain('No volveremos a escribirte');
    expect(getCaptacionOportunidad('borra-datos')).toMatchObject({ no_contactar: 1 });
    // Una fila anterior a esta regla tampoco llega a la IA.
    negocioRun('UPDATE captacion_respuestas SET ia_estado = NULL, ia_motivo = NULL WHERE id = ?', id);
    await respuestasIaTick();
    expect(await segura(id)).toMatchObject({ lectura: 'a_mano', motivo: 'datos' });
    expect(ia.peticiones).toHaveLength(hechas);
  });

  it('si es la IA quien lo detecta, queda para una persona y no se guarda nada de lo que ha escrito', async () => {
    ia.salida = { categoria: 'datos', resumen: 'Pregunta por sus datos.', borrador: 'Buenos días:\n\nEliminamos sus datos.' };
    const id = await llega({ texto: 'Me gustaría que olvidaseis que existo.' });
    expect(await segura(id)).toMatchObject({ lectura: 'a_mano', motivo: 'datos', categoria: null, resumen: null });
    expect(negocioAll<Json>('SELECT borrador FROM captacion_respuestas WHERE id = ?', id)[0].borrador).toBeNull();
    const hechas = ia.peticiones.length;
    await respuestasIaTick();
    expect(ia.peticiones).toHaveLength(hechas);
  });

  it('reconoce cada derecho y no aparta las preguntas normales', () => {
    const c = (texto: string) => motivoAMano({ asunto: '', texto, de: 'a@b.es', para: [] }, []);
    for (const t of [
      'Solicito una copia de los datos que conservan sobre mi negocio.',
      '¿Qué información tenéis guardada sobre mí?',
      'Ejerzo mi derecho de acceso.',
      'Quiero acceder a mis datos.',
      'Pido la rectificación de mis datos: el teléfono está mal.',
      'Corrijan mis datos, por favor.',
      'Solicito la supresión de toda la información.',
      'Eliminad todos los datos\nque tengáis de mi empresa.',
      'Que mis datos sean eliminados cuanto antes.',
      'Quiero ejercer el derecho al olvido.',
      'Me opongo a que usen mi correo para publicidad.',
      'Solicito la portabilidad.',
      'Pido la limitación del tratamiento.',
      '¿Cumplís el RGPD?',
      'Es una consulta de protección de datos.',
      '¿De dónde han sacado mis datos?',
      'Borren mis datos o les denuncio ante la AEPD.',
      'No quiero que tengáis mis datos',
      'Quiero que me borren',
      'Bórrenme de su lista',
      'Retiren mis datos',
      '¿Quién os ha dado mi email?',
      '¿De dónde han sacado mi correo?',
      '¿De dónde nos habéis sacado?',
      'Please delete my data',
      'Quiero ejercer mis derechos',
      'Eliminen mi email',
      'Quiero que eliminéis mi correo',
      '¿Por qué tenéis mi correo?',
      'No autorizo el uso de mi correo',
      'Quiero saber qué sabéis de mí',
      'I want my data deleted',
      'Quiero que borréis todo lo que tengáis mío.',
      'Borrad todo sobre nosotros.',
      'Borren cuanto sepan de mí.',
      'Exijo que me quiten de sus ficheros.',
      'Sáquenme de su base de datos.',
      'Mi correo no es público, ¿por qué me escribís?',
    ]) expect(c(t), t).toBe('datos');
    for (const t of [
      '¿Qué datos necesitáis para la web?',
      'Os paso los datos de facturación.',
      'No encuentro los datos de acceso al correo.',
      '¿Podéis cambiar el teléfono y quitar una foto?',
      'Eliminad la sección de precios, por favor.',
      '¿Cuánto cuesta el dominio?',
      '¿Hay límite de buzones?',
      'Borrad la foto de la portada',
      '¿Me borráis la foto de la portada?',
      '¿Quién me va a llamar?',
      '¿Dónde puedo ver mi correo?',
      '¿Cómo configuro mi correo en el móvil?',
      '¿Quién tiene que cambiar el dominio?',
      '¿Por qué no sale mi correo en la web?',
      '¿Qué sabéis hacer además de webs?',
      'No autorizo ningún cambio de precio.',
      'Borrad todo lo que pone en la portada.',
      'Borrad todo lo de mi portada y poned otra cosa.',
      'Eliminad todo nuestro texto y os paso otro.',
      'Borrad cuanto antes la foto.',
      'Quitadme de la portada.',
      '¿Por qué no me escribís mañana?',
      'Mi correo no está en la web.',
    ]) expect(c(t), t).toBeNull();
    expect(c('Les denunciaré ante la Agencia Española de Protección de Datos.')).toBe('legal');
  });

  it('un resumen que podría identificar a alguien se sustituye', () => {
    const generico = 'Le interesa la propuesta.';
    for (const t of ['Juan quiere la web.', 'Quiere que llamemos a María.', 'Escriba a ana@x.es', 'Pide que le llamen al 600 123 123.', 'Tiene la web en miweb.es.', 'Tiene el NIF 12345678Z.', '']) {
      expect(resumenSeguro(t, 'interesado'), t).toBe(generico);
    }
    for (const t of ['Pregunta si los 120 € llevan IVA.', 'Quiere empezar en enero. Pide cambiar el horario.', 'No tiene claro el precio.']) expect(resumenSeguro(t, 'interesado')).toBe(t);
  });

  it('si la IA falla tres veces, queda para leer a mano y sin rastro del error', async () => {
    ia.estado = 400;
    const id = await llega({ texto: 'Hola' });
    expect((await segura(id)).lectura).toBe('pendiente');
    await respuestasIaTick();
    await respuestasIaTick();
    expect(await segura(id)).toMatchObject({ lectura: 'a_mano', motivo: 'ia' });
    ia.estado = 200;
    ia.stop = 'refusal';
    const otra = await llega({ texto: 'Hola' });
    expect((await segura(otra)).lectura).toBe('pendiente');
    expect(JSON.stringify(listAlerts({}))).not.toContain('texto privado');
  });

  it('señala los importes que no están en el catálogo', () => {
    expect(importesDesconocidos('Son 120 € + IVA (145,20 € con IVA).')).toEqual([]);
    expect(importesDesconocidos('Se lo dejamos en 99 € o 1.250,50 euros.')).toEqual(['99 €', '1.250,50 euros']);
  });
});

describe('un «no» lo corta todo y solo se sigue con interés', () => {
  const borradorDe = (id: string) => negocioAll<Json>('SELECT borrador FROM captacion_respuestas WHERE id = ?', id)[0].borrador;
  const leida = (categoria: string) => {
    ia.salida = { categoria, resumen: 'Dice algo.', borrador: 'Hola:\n\nGracias por tu respuesta.' };
  };

  it('el rechazo que las reglas no reconocen lo lee la IA: baja registrada, cerrada y sin borrador', async () => {
    leida('baja');
    const id = await llega({ slug: 'ya-tiene', texto: 'Os lo agradezco, pero ya trabajamos con un informático.' });
    expect(await segura(id)).toMatchObject({ tipo: 'baja', categoria: 'baja', atendidaAt: expect.any(Number) });
    expect(getCaptacionOportunidad('ya-tiene')).toMatchObject({ no_contactar: 1, estado: 'descartada' });
    expect(borradorDe(id)).toBeNull();
    expect(listAlerts({ openOnly: true }).some((a) => a.dedupe_key === 'captacion:respuesta:captacion:ya-tiene')).toBe(false);
    expect(JSON.stringify(listAudit({ limit: 10 }))).toContain('rechazo leído por la IA');
  });

  it('sin saber de qué negocio es, la dirección queda de baja y el mensaje sigue pendiente', async () => {
    leida('baja');
    const id = await llega({ de: 'otra.persona@correo-suelto.es', texto: 'Os lo agradezco, pero estamos bien así.' });
    expect(await segura(id)).toMatchObject({ tipo: 'baja', slug: null, atendidaAt: null });
    expect((await call('POST', '/api/captacion/bajas/consulta', con(claveLee), { correos: ['otra.persona@correo-suelto.es'] })).json.deBaja).toBe(true);
  });

  it('no corta a quien pregunta, a un cliente ni a mitad de una conversación', async () => {
    leida('baja');
    for (const [slug, texto] of [
      ['pregunta-algo', 'Ya tenemos web. ¿Se puede contratar solo el correo?'],
      ['le-interesa-otra', 'La web no, pero nos interesa el correo.'],
      ['luego-quiza', 'Este mes imposible, más adelante os digo.'],
    ]) {
      expect(await segura(await llega({ slug, texto })), texto).toMatchObject({ tipo: 'respuesta', atendidaAt: null });
      expect(getCaptacionOportunidad(slug), texto).toMatchObject({ no_contactar: 0 });
    }
    const w = createWorkspaceRow('Cliente');
    updateWorkspace(w.id, { billing_email: 'ana.lopez@es-cliente.es' });
    expect(await segura(await llega({ slug: 'es-cliente', texto: 'Al final lo dejamos como está.' }))).toMatchObject({ tipo: 'respuesta', atendidaAt: null });
    expect(getCaptacionOportunidad('es-cliente')).toMatchObject({ no_contactar: 0 });

    leida('interesado');
    const primera = await llega({ slug: 'conversa', texto: 'Me interesa' });
    expect((await call('POST', `${ADMIN}/${primera}/enviar`, persona(), { texto: TEXTO })).status).toBe(200);
    // Responde a una pregunta nuestra, no a la propuesta.
    leida('baja');
    expect(await segura(await llega({ de: 'ana.lopez@conversa.es', texto: 'No.' }))).toMatchObject({ tipo: 'respuesta', atendidaAt: null });
    expect(getCaptacionOportunidad('conversa')).toMatchObject({ no_contactar: 0 });
    // Pedir que no se le escriba vale siempre.
    expect(await segura(await llega({ de: 'ana.lopez@conversa.es', texto: 'No me escribáis más.' }))).toMatchObject({ tipo: 'baja', atendidaAt: expect.any(Number) });
    expect(getCaptacionOportunidad('conversa')).toMatchObject({ no_contactar: 1 });
  });

  it('un «no» que además pide confirmación, pregunta o reclama se registra y queda para una persona', async () => {
    leida('baja');
    for (const [slug, texto, motivo] of [
      ['confirma', 'No me escribáis más y confirmadme la baja, por favor.', null],
      ['pregunta-no', 'No me escribáis más. ¿Quién sois?', null],
      ['reclama', 'Dejad de escribirme.\n\nSi seguís, os denuncio.', 'legal'],
      ['confirma-ia', 'Estamos bien así, confirmad que lo habéis anotado.', null],
      ['confirma-pregunta-ia', 'Estamos bien así. ¿Me confirmáis que no vais a escribir más?', null],
    ] as const) {
      const id = await llega({ slug, texto });
      expect(await segura(id), texto).toMatchObject({ tipo: 'baja', motivo, atendidaAt: null });
      expect(getCaptacionOportunidad(slug), texto).toMatchObject({ no_contactar: 1 });
      const { borrador } = (await call('GET', `${ADMIN}/${id}`, persona())).json;
      if (slug.startsWith('confirma')) expect(borrador, texto).toContain('No volveremos a escribirte');
      else expect(borrador, texto).not.toContain('No volveremos a escribirte');
    }
  });

  it('en soporte solo corta a un negocio con propuesta', async () => {
    leida('baja');
    guardarCaptacionOportunidad({ slug: 'escribe-a-hola', id_fuente: 'osm:escribe-a-hola', nombre: 'N', estado: 'presentada', datos: JSON.stringify({ correo: 'info@escribe-a-hola.es' }) });
    const fila = (de: string) => {
      const id = `s${++n}`;
      correos.push({ id, de, asunto: 'Re: Su web', texto: 'Estamos bien así, un saludo.', at: Date.now(), dmarc: true });
      negocioRun("INSERT INTO captacion_respuestas (id, uso, jmap_id, slug, tipo, recibida_at, created_at) VALUES (?, 'soporte', ?, NULL, 'soporte', 1, 1)", id, id);
      const f = filaRespuesta(id)!;
      return { f, c: { de, asunto: 'Re: Su web', texto: 'Estamos bien así, un saludo.', autenticado: true } as never };
    };
    const suya = fila('info@escribe-a-hola.es');
    expect(bajaLeidaPorIa(suya.f, suya.c)).toBe(true);
    expect(filaRespuesta(suya.f.id)).toMatchObject({ tipo: 'soporte', slug: 'escribe-a-hola', atendida_at: expect.any(Number) });
    const ajena = fila('alguien@otro-sitio.es');
    expect(bajaLeidaPorIa(ajena.f, ajena.c)).toBe(false);
    expect(filaRespuesta(ajena.f.id)).toMatchObject({ slug: null, atendida_at: null });
    negocioRun("DELETE FROM captacion_respuestas WHERE uso = 'soporte'");
  });

  it('una baja que dice algo más la lee la IA: si solo era una baja, se cierra sin repetirla; si es una queja, detiene los correos', async () => {
    const detiene = (id: string) => negocioAll("SELECT 1 FROM envio_comercial_paradas WHERE causa = 'queja' AND clave = ?", `queja:captacion:${filaRespuesta(id)!.jmap_id}`).length === 1;
    // Las pendientes de otras pruebas se leen también en esta pasada.
    const bajas = (slug: string) => listAudit({ limit: 200 }).filter((a) => a.action === 'captacion_baja' && a.target_id === slug).length;
    leida('baja');
    const simple = await llega({ slug: 'baja-larga', texto: 'No me escribáis más. Ya lo lleva mi cuñada.' });
    expect(await segura(simple)).toMatchObject({ tipo: 'baja', categoria: 'baja', atendidaAt: expect.any(Number) });
    expect(bajas('baja-larga')).toBe(1);
    expect(listAlerts({ openOnly: true }).some((a) => a.dedupe_key === 'captacion:respuesta:captacion:baja-larga')).toBe(false);
    expect(detiene(simple)).toBe(false);

    leida('queja');
    const queja = await llega({ slug: 'baja-enfado', texto: 'No me escribáis más. Menuda desfachatez la vuestra.' });
    expect(await segura(queja)).toMatchObject({ tipo: 'baja', categoria: 'queja', atendidaAt: null });
    expect(borradorDe(queja)).toBeNull();
    expect(bajas('baja-enfado')).toBe(1);
    expect(getCaptacionOportunidad('baja-enfado')).toMatchObject({ no_contactar: 1 });
    expect(detiene(queja)).toBe(true);
    expect(textoAviso(filaRespuesta(queja)!)).toEqual({ titulo: 'Negocio baja-enfado ha enviado una queja', mensaje: expect.stringContaining('La baja ya está registrada.') });
    negocioRun('DELETE FROM envio_comercial_paradas');
  });

  it('sin un interés claro no se prepara ningún texto', async () => {
    for (const categoria of ['otro', 'queja', 'automatico']) {
      leida(categoria);
      const id = await llega({ texto: 'Vale, recibido.' });
      expect(borradorDe(id), categoria).toBeNull();
      expect(await segura(id), categoria).toMatchObject({ tipo: 'respuesta', categoria, atendidaAt: null });
    }
    for (const categoria of ['interesado', 'pregunta', 'cambio', 'incidencia']) {
      leida(categoria);
      expect(borradorDe(await llega({ texto: 'Vale, recibido.' })), categoria).toMatch(/^v1\./);
    }
  });
});

describe('contestar', () => {
  it('sale en su hilo, desde el buzón, una sola vez, y borra el borrador', async () => {
    const id = await llega({ slug: 'taller-uno', asunto: 'Su web\r\nBcc: x@y.es', texto: 'Me interesa' });
    const mal = async (texto: string) => (await call('POST', `${ADMIN}/${id}/enviar`, persona(), { texto })).json.code;
    expect(await mal(' ')).toBe('texto_vacio');
    expect(await mal(TEXTO.replace('Gracias', 'El [fecha]'))).toBe('falta_dato');
    expect(await mal('Hola')).toBe('falta_firma');
    envioFalla = 503;
    expect((await call('POST', `${ADMIN}/${id}/enviar`, persona(), { texto: TEXTO })).status).toBe(409);
    expect((await segura(id)).atendidaAt).toBeNull();
    envioFalla = 0;
    envios.length = 0;
    expect((await call('POST', `${ADMIN}/${id}/enviar`, persona(), { texto: TEXTO })).status).toBe(200);
    expect(envios).toHaveLength(1);
    expect(envios[0].clave).toMatch(/^mw_ClaveApiSecreta_/);
    expect(envios[0].cuerpo).toMatchObject({
      to: 'ana.lopez@taller-uno.es',
      subject: 'Re: Su web Bcc: x@y.es',
      fromName: 'Nubimio',
      replyTo: 'respuestas@nubimio.test',
      headers: { References: expect.stringMatching(/^<propuesta@web\.nubimio\.test> <m\d+@cliente\.es>$/) },
    });
    // Siempre con la plantilla de Nubimio, y con su versión en texto.
    const { html, text } = envios[0].cuerpo as { html: string; text: string };
    expect(html).toContain('class="caja"');
    expect(html).toContain('mailto:hola@nubimio.test');
    expect(html).not.toContain('<h1');
    expect(html).not.toContain('cid:');
    expect(html.match(/El equipo de Nubimio/g)).toHaveLength(1);
    expect(text.startsWith(`${TEXTO}\n`)).toBe(true);
    expect((await call('POST', `${ADMIN}/${id}/enviar`, persona(), { texto: TEXTO })).json.code).toBe('atendida');
    expect(negocioAll<Json>('SELECT borrador, enviada_at FROM captacion_respuestas WHERE id = ?', id)[0]).toMatchObject({ borrador: null, enviada_at: expect.any(Number) });
    const rastro = JSON.stringify([negocioAll('SELECT * FROM mail_log'), listAudit({ limit: 100 })]);
    expect(rastro).toContain(id);
    expect(rastro).not.toMatch(/ana\.lopez@taller-uno/);
  });

  it('un remitente sin comprobar exige confirmarlo', async () => {
    const id = await llega({ texto: 'Me interesa', dmarc: false });
    expect((await call('POST', `${ADMIN}/${id}/enviar`, persona(), { texto: TEXTO })).json.code).toBe('sin_comprobar');
    expect((await call('POST', `${ADMIN}/${id}/enviar`, persona(), { texto: TEXTO, remitenteComprobado: true })).status).toBe(200);
  });

  it('una baja que ve una persona se registra sin proponer ningún texto; después no se le escribe', async () => {
    const id = await llega({ slug: 'no-quiere', texto: 'No nos encaja, dejen de escribir' });
    expect((await call('POST', `${ADMIN}/${id}/baja`, persona(), {})).status).toBe(200);
    expect(getCaptacionOportunidad('no-quiere')).toMatchObject({ no_contactar: 1 });
    expect((await call('GET', `${ADMIN}/${id}`, persona())).json.borrador).toMatch(/^Hola:\n\n\nUn saludo,/);
    // Un «no» lo corta todo: solo se le contesta por un motivo legal que confirma una persona, y queda en el rastro.
    expect((await call('POST', `${ADMIN}/${id}/enviar`, persona(), { texto: TEXTO })).json.code).toBe('baja');
    expect((await call('POST', `${ADMIN}/${id}/enviar`, persona(), { texto: TEXTO, excepcionBaja: true })).status).toBe(200);
    expect(JSON.stringify(listAudit({ limit: 5 }))).toContain('de baja: caso legal');
    expect((await call('POST', `${ADMIN}/${id}/enviar`, persona(), { texto: TEXTO, excepcionBaja: true })).json.code).toBe('atendida');
    const otro = await llega({ de: 'ana.lopez@no-quiere.es', texto: 'Una pregunta más' });
    expect((await call('POST', `${ADMIN}/${otro}/enviar`, persona(), { texto: TEXTO })).json.code).toBe('baja');
  });

  it('las referencias caben en la cabecera y acaban en el mensaje', () => {
    const r = referencias(Array.from({ length: 40 }, (_, i) => `mensaje-${i}@ejemplo.es`), 'ultimo@ejemplo.es');
    expect(r.length).toBeLessThanOrEqual(500);
    expect(r.startsWith('<mensaje-0@ejemplo.es>') && r.endsWith('<ultimo@ejemplo.es>')).toBe(true);
  });
});

describe('lo que enseña el panel', () => {
  const CON_HUECO = 'Hola:\n\nGracias. Aquí tienes el presupuesto de tu nueva web:\n[enlace del presupuesto]\n\nLos datos de facturación los escribes al aceptarlo.';
  const presupuesto = (slug: string, status: string) => {
    const q = createQuote({ title: 'Web PRUEBA', customerName: `Negocio ${slug}`, propuestaSlug: slug, lines: [{ label: 'Web', qty: 1, unitCents: 20000, taxRate: 21 }] } as never, 'prueba');
    negocioRun('UPDATE quotes SET status = ? WHERE id = ?', status, q.id);
    return quotePublicUrl(getQuote(q.id)!)!;
  };
  const ficha = async (id: string) => (await call('GET', `${ADMIN}/${id}`, persona())).json;

  it('a quien le interesa se le sugiere el enlace de su presupuesto y firma el titular', async () => {
    savePortalSettings({ publicUrl: 'https://nubimio.test' });
    guardarRemitente({ ...getRemitente(), titular: 'Nombre Apellido Segundo' });
    ia.salida.borrador = CON_HUECO;
    const id = await llega({ slug: 'con-presupuesto', texto: 'Me interesa, adelante' });
    const enlace = presupuesto('con-presupuesto', 'sent');
    const d = await ficha(id);
    expect(d.borrador).toContain(`\n${enlace}\n`);
    expect(d.borrador).toContain('\n\n¡Un saludo!\nNombre Apellido\nNubimio');
    expect(d.borrador).not.toContain('El equipo de Nubimio');
    expect(d.propuesta).toMatchObject({ sector: 'taller', noContactar: false, quote: { status: 'sent' } });
    guardarRemitente({ ...getRemitente(), titular: 'Nubimio' });
    expect((await ficha(id)).borrador).toContain('Un saludo,\nEl equipo de Nubimio');
    savePortalSettings({ publicUrl: '' });
  });

  it('sin presupuesto queda el corchete, y con un corchete no sale', async () => {
    ia.salida.borrador = CON_HUECO;
    // Al catálogo de esta prueba le falta la renovación: no se prepara ninguno.
    const id = await llega({ slug: 'sin-catalogo', texto: 'Me interesa' });
    const { borrador, presupuesto: q } = await ficha(id);
    expect(q).toBeNull();
    expect(borrador).toContain('[enlace del presupuesto]');
    expect((await call('POST', `${ADMIN}/${id}/enviar`, persona(), { texto: borrador })).status).toBe(400);
  });

  describe('el presupuesto de cada interesado', () => {
    const suyo = (slug: string) => presupuestosPorSlug(slug).get(slug);
    const enviar = (id: string, cuerpo: Json) => call('POST', `${ADMIN}/${id}/enviar`, persona(), cuerpo);
    beforeAll(() => {
      savePortalSettings({ publicUrl: 'https://nubimio.test' });
      const renovacion = createProduct({ name: 'Renovación Pack Arranque', price_cents: 3000, interval: 'yearly', tax_rate: 21 } as never);
      updateProduct(renovacion.id, { first_charge_months: 12 });
      const de = (nombre: string) => listProducts(false).find((p) => p.name === nombre)!.id;
      updateProduct(de('Pack Arranque'), { provision: '{"kind":"web"}' });
      updateProduct(de('Dominio nuevo .es'), { provision: '{"kind":"domain","extension":"es"}' });
    });
    afterAll(() => savePortalSettings({ publicUrl: '' }));
    beforeEach(() => {
      ia.salida.borrador = CON_HUECO;
    });

    it('se prepara al leer la respuesta y se activa al enviarla, si es el que se ha visto', async () => {
      const id = await llega({ slug: 'quiere-web', texto: 'Me interesa, adelante' });
      const q = suyo('quiere-web')!;
      expect(q).toMatchObject({ status: 'draft', version: 0, created_by: null, email: 'ana.lopez@quiere-web.es' });
      const d = await ficha(id);
      // Sin web propia, lleva el dominio nuevo.
      expect(d.presupuesto).toMatchObject({ id: q.id, numero: q.number, correo: 'ana.lopez@quiere-web.es', huella: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(d.presupuesto.lineas.map((l: Json) => l.concepto)).toEqual(expect.arrayContaining([expect.stringContaining('Pack Arranque'), expect.stringContaining('ominio')]));
      expect(d.borrador).toContain(quotePublicUrl(q)!);

      const texto = d.borrador;
      expect((await enviar(id, { texto })).json.code).toBe('presupuesto_sin_aprobar');
      expect((await enviar(id, { texto, presupuesto: '0'.repeat(64) })).json.code).toBe('presupuesto_cambiado');
      expect(getQuote(q.id)!.status).toBe('draft');
      const antes = envios.length;
      expect((await enviar(id, { texto, presupuesto: d.presupuesto.huella })).json).toEqual({ ok: true });
      expect(envios).toHaveLength(antes + 1);
      expect(getQuote(q.id)).toMatchObject({ status: 'sent', version: 1 });
      expect(listAudit({ limit: 3 }).map((a) => a.action)).toContain('quote_sent');
    });

    it('si es seguro que el correo no ha salido, vuelve a borrador; si no se sabe, se queda activo y lo dice', async () => {
      const id = await llega({ slug: 'falla-envio', texto: 'Me interesa' });
      const { borrador: texto, presupuesto: visto } = await ficha(id);
      const antes = getQuote(visto.id);
      envioFalla = 422;
      expect((await enviar(id, { texto, presupuesto: visto.huella })).json.code).toBe('envio');
      expect(getQuote(visto.id)).toEqual(antes);
      expect(listQuoteEvents(visto.id).map((e) => e.type)).toEqual(['created']);
      expect((await ficha(id)).presupuesto).toMatchObject({ huella: visto.huella });

      envioFalla = 503;
      const r = await enviar(id, { texto, presupuesto: visto.huella });
      expect(r.json).toMatchObject({ code: 'envio_incierto', error: expect.stringContaining('Su presupuesto figura como enviado.') });
      expect(getQuote(visto.id)).toMatchObject({ status: 'sent', version: 1 });
      envioFalla = 0;
      expect((await ficha(id)).presupuesto).toBeNull();
      expect((await enviar(id, { texto })).status).toBe(200);
      expect(getQuote(visto.id)).toMatchObject({ status: 'sent', version: 1 });
    });

    it('si Mailway se cortó a mitad del envío, el presupuesto se queda activo: puede haber llegado', async () => {
      const id = await llega({ slug: 'cortado', texto: 'Me interesa' });
      const { borrador: texto, presupuesto: visto } = await ficha(id);
      envioDudoso = true;
      expect((await enviar(id, { texto, presupuesto: visto.huella })).json.code).toBe('envio_incierto');
      expect(getQuote(visto.id)).toMatchObject({ status: 'sent', version: 1 });
    });

    it('el hueco del enlace se busca sin atascarse con un texto preparado a propósito', () => {
      expect(pidePresupuesto('[presupuesto'.repeat(20_000))).toBe(false);
      expect(pidePresupuesto('[enlace del presupuesto]')).toBe(true);
    });

    it('si alguien lo ha abierto mientras tanto, no vuelve a borrador', async () => {
      await llega({ slug: 'abierto', texto: 'Me interesa' });
      const q = suyo('abierto')!;
      registrarEnvio(q, {}, 'prueba');
      negocioRun('UPDATE quotes SET viewed_at = 1 WHERE id = ?', q.id);
      expect(anularPrimerEnvio(q)).toBe(false);
      expect(getQuote(q.id)).toMatchObject({ status: 'sent', version: 1 });
    });

    it('la huella cambia con todo lo que verá el cliente, y la página recibe lo mismo', async () => {
      const id = await llega({ slug: 'huella', texto: 'Me interesa' });
      const cambios: Partial<QuoteInput>[] = [
        { discountPct: 10 },
        { depositPct: 50 },
        { terms: 'Otras condiciones' },
        { intro: 'Una introducción' },
        { validUntil: Date.now() + 5 * 86_400_000 },
        { title: 'Otro título' },
        { customerName: 'Otro nombre' },
        { email: 'otro@huella.es' },
        { lines: [{ label: 'Web', description: 'Cinco páginas', qty: 2, unitCents: 1000, taxRate: 21 }] },
      ];
      const huellas = [(await ficha(id)).presupuesto.huella];
      for (const c of cambios) {
        updateQuote(suyo('huella')!, c, 'prueba');
        huellas.push((await ficha(id)).presupuesto.huella);
      }
      expect(new Set(huellas).size).toBe(cambios.length + 1);
      expect((await ficha(id)).presupuesto).toMatchObject({
        titulo: 'Otro título',
        cliente: 'Otro nombre',
        correo: 'otro@huella.es',
        introduccion: 'Una introducción',
        condiciones: 'Otras condiciones',
        descuentoPct: 10,
        validoHasta: cambios[4]!.validUntil,
        lineas: [{ concepto: 'Web', detalle: 'Cinco páginas', cantidad: 2, importeCents: 2000 }],
        totales: expect.arrayContaining([{ label: 'Al aceptar', value: expect.stringContaining('50 % del pago único') }]),
      });
      // La moneda no la cambia nadie por separado, pero también cuenta.
      negocioRun("UPDATE quotes SET currency = 'USD' WHERE id = ?", suyo('huella')!.id);
      expect(huellas).not.toContain((await ficha(id)).presupuesto.huella);
    });

    it('el enlace de un borrador no sale sin aprobarlo, tampoco el de otro negocio; y aprobarlo sin enlace no lo activa', async () => {
      const id = await llega({ slug: 'sin-enlace', texto: 'Me interesa' });
      await llega({ slug: 'vecino', texto: 'Me interesa' });
      const { huella } = (await ficha(id)).presupuesto;
      const ajeno = TEXTO.replace('Gracias', `${quotePublicUrl(suyo('vecino')!)} `);
      expect((await enviar(id, { texto: ajeno, presupuesto: huella })).json.code).toBe('presupuesto_sin_aprobar');
      expect((await enviar(id, { texto: TEXTO, presupuesto: huella })).status).toBe(200);
      expect([suyo('sin-enlace')?.status, suyo('vecino')!.status]).toEqual(['draft', 'draft']);
    });

    it('con el enlace de uno eliminado o cancelado mientras se revisaba, la respuesta no sale', async () => {
      for (const [slug, retirar] of [['eliminado', (id: string) => deleteQuote(getQuote(id)!)], ['cancelado', (id: string) => negocioRun("UPDATE quotes SET status = 'cancelled' WHERE id = ?", id)]] as const) {
        const id = await llega({ slug, texto: 'Me interesa' });
        const { borrador: texto, presupuesto: visto } = await ficha(id);
        const antes = envios.length;
        retirar(visto.id);
        expect((await enviar(id, { texto, presupuesto: visto.huella })).json.code).toBe('presupuesto_retirado');
        expect(envios).toHaveLength(antes);
      }
    });

    it('con una baja no se activa, ni por la excepción legal', async () => {
      const id = await llega({ slug: 'se-da-de-baja', texto: 'Me interesa' });
      const { borrador: texto, presupuesto: visto } = await ficha(id);
      expect((await enviar(id, { texto, presupuesto: visto.huella, excepcionBaja: true })).json.code).toBe('presupuesto_baja');
      negocioRun("UPDATE captacion_oportunidades SET no_contactar = 1 WHERE slug = 'se-da-de-baja'");
      expect((await enviar(id, { texto, presupuesto: visto.huella })).json.code).toBe('baja');
      expect((await enviar(id, { texto, presupuesto: visto.huella, excepcionBaja: true })).json.code).toBe('presupuesto_baja');
      expect(getQuote(visto.id)).toMatchObject({ status: 'draft', version: 0 });
      expect((await ficha(id)).borrador).toContain('[enlace del presupuesto]');
    });

    it('si ya tiene uno, no se prepara otro; quien pregunta también lo recibe, y sin su sitio en el texto no hay ninguno', async () => {
      const enlace = presupuesto('con-uno', 'draft');
      const id = await llega({ slug: 'con-uno', texto: 'Me interesa' });
      expect((await ficha(id)).borrador).toContain(enlace);
      ia.salida = { categoria: 'pregunta', resumen: 'Pregunta el plazo.', borrador: 'Hola:\n\nLo consultamos.' };
      await llega({ slug: 'solo-pregunta', texto: '¿Cuánto tardáis?' });
      expect(suyo('solo-pregunta')).toBeUndefined();
      ia.salida.borrador = CON_HUECO;
      await llega({ slug: 'pregunta-precio', texto: '¿Cuánto cuesta?' });
      expect(suyo('pregunta-precio')).toMatchObject({ status: 'draft' });
    });

    it('al asignar el negocio a mano, también', async () => {
      const id = await llega({ de: 'otra@persona.test', texto: 'Me interesa' });
      guardarCaptacionOportunidad({ slug: 'a-mano', id_fuente: 'osm:a-mano', nombre: 'A mano', estado: 'presentada', datos: '{}' });
      expect((await call('POST', `${ADMIN}/${id}/negocio`, persona(), { slug: 'a-mano' })).status).toBe(200);
      expect((await ficha(id)).presupuesto).toMatchObject({ id: suyo('a-mano')!.id });
    });

    it('mientras espera no cuenta como borrador olvidado, y sin usar se elimina; uno cambiado, no', async () => {
      const [sinUsar, cambiado, deOtro] = [await llega({ slug: 'sin-usar', texto: 'Me interesa' }), await llega({ slug: 'cambiado', texto: 'Me interesa' }), await llega({ slug: 'de-otro', texto: 'Hola' })];
      // Uno igual, pero creado por otra vía: no es de este proceso.
      deleteQuote(suyo('de-otro')!);
      createQuote({ title: 'Web', customerName: 'De otro', email: 'a@de-otro.es', propuestaSlug: 'de-otro', lines: [{ label: 'Web', qty: 1, unitCents: 1 }] }, 'sistema');
      updateQuote(suyo('cambiado')!, { notesInternal: 'Con rebaja' }, 'prueba');
      const hace = Date.now() - 5 * 86_400_000;
      negocioRun('UPDATE quotes SET created_at = ?, updated_at = ? WHERE id = ?', hace, hace, suyo('sin-usar')!.id);
      negocioRun('UPDATE quotes SET created_at = ?, updated_at = ? WHERE id = ?', hace - 1, hace, suyo('cambiado')!.id);
      const olvidados = (await listarPendientes()).pendientes.filter((i) => i.tipo === 'presupuesto_borrador').map((i) => i.enlace);
      expect(olvidados).toEqual([`/quotes/${suyo('cambiado')!.id}`]);
      negocioRun('UPDATE captacion_respuestas SET atendida_at = ? WHERE id IN (?, ?, ?)', Date.now(), sinUsar, cambiado, deOtro);
      await respuestasIaTick();
      expect(suyo('sin-usar')).toBeUndefined();
      expect(suyo('cambiado')).toMatchObject({ status: 'draft' });
      expect(suyo('de-otro')).toMatchObject({ status: 'draft' });
    });

    it('un dominio propio es suyo; una red social o una web gratuita, no', () => {
      expect(['https://taller.es', 'www.taller.com/inicio'].map(tieneDominio)).toEqual([true, true]);
      expect(['', 'https://facebook.com/taller', 'https://taller.wixsite.com/web', 'https://sites.google.com/view/taller'].map(tieneDominio)).toEqual([false, false, false, false]);
    });
  });

  it('las pendientes salen siempre, y las cerradas, treinta días; con las anteriores del mismo negocio', async () => {
    const vieja = await llega({ slug: 'dos-mensajes', texto: '¿Cuánto cuesta?' });
    const id = await llega({ de: 'ana.lopez@dos-mensajes.es', slug: 'dos-mensajes', texto: '¿Incluye el dominio?' });
    const enLista = async () => ((await call('GET', `${ADMIN}?todas=1`, persona())).json.respuestas as Json[]).filter((r) => r.negocio === 'Negocio dos-mensajes').map((r) => r.id);
    negocioRun('UPDATE captacion_respuestas SET recibida_at = ? WHERE id = ?', Date.now() - 45 * 86_400_000, vieja);
    expect((await enLista()).sort()).toEqual([id, vieja].sort());
    negocioRun('UPDATE captacion_respuestas SET atendida_at = ? WHERE id = ?', Date.now(), vieja);
    expect(await enLista()).toEqual([id]);
    expect((await ficha(id)).anteriores.map((r: Json) => r.id)).toEqual([vieja]);
  });
});

describe('se avisa antes de contestar', () => {
  /** Los avisos por correo a la administración que salen mientras se hace algo. */
  async function avisos(hacer: () => Promise<unknown>): Promise<{ titulo: string; mensaje: string }[]> {
    const espia = vi.spyOn(avisoseguro, 'avisarSeguro').mockResolvedValue(true);
    await hacer();
    const dichos = espia.mock.calls.map(([a]) => ({ titulo: a.correo.heading ?? '', mensaje: (a.correo.paragraphs ?? []).join(' ') }));
    espia.mockRestore();
    return dichos;
  }
  const limpia = () => negocioRun('UPDATE captacion_respuestas SET aviso_at = COALESCE(aviso_at, 1), atendida_at = COALESCE(atendida_at, 1)');
  /** Un mensaje ya apuntado en el buzón de soporte, que la IA lee en su pasada. */
  async function llegaASoporte(texto: string, para = 'hola@nubimio.test'): Promise<void> {
    const id = `s${++n}`;
    correos.push({ id, de: 'avisos@servicio.example', asunto: 'Aviso', texto, at: Date.now(), dmarc: true, para });
    negocioRun("INSERT INTO captacion_respuestas (id, uso, jmap_id, slug, tipo, recibida_at, created_at) VALUES (?, 'soporte', ?, NULL, 'soporte', ?, ?)", id, id, Date.now(), Date.now());
    setSetting('captacion.buzon.soporte', getSetting('captacion.buzon.captacion'));
    try {
      await respuestasIaTick();
    } finally {
      setSetting('captacion.buzon.soporte', null);
    }
  }
  beforeEach(() => {
    limpia();
    // Sin correo configurado, un aviso anterior que no salió deja una espera antes del siguiente.
    avisoseguro._reiniciarAvisos();
  });

  it.each([
    ['pregunta', '¿Qué incluye?', 'pide información'],
    ['interesado', 'Adelante', 'quiere seguir adelante'],
    ['cambio', '¿Podéis poner otra foto?', 'solicita cambios en su propuesta'],
    ['otro', 'Ya hablaremos', 'ha respondido a la propuesta'],
  ])('%s: dice qué quiere, sin el texto ni la dirección', async (categoria, texto, dice) => {
    ia.salida = { categoria, resumen: 'RESUMEN PRIVADO.', borrador: 'Hola:\n\nBORRADOR PRIVADO.' };
    const slug = `avisa-${categoria}`;
    const dichos = await avisos(() => llega({ slug, texto }));
    expect(dichos).toHaveLength(1);
    expect(dichos[0].titulo).toBe(`Negocio ${slug} ${dice}`);
    expect(JSON.stringify(dichos)).not.toMatch(/PRIVADO|ana\.lopez|Qué incluye/);
    if (categoria !== 'otro') expect(dichos[0].mensaje).toContain('no se envía hasta que la apruebes');
    expect(envios.filter((e) => JSON.stringify(e.cuerpo).includes(slug))).toHaveLength(0);
  });

  it('un «no», una respuesta automática o la IA sin leerlo todavía: ningún aviso', async () => {
    expect(await avisos(() => llega({ texto: 'No, gracias.' }))).toEqual([]);
    ia.salida = { categoria: 'automatico', resumen: 'Fuera de la oficina.', borrador: '' };
    expect(await avisos(() => llega({ texto: 'Estoy de vacaciones hasta el lunes' }))).toEqual([]);
    limpia();
    ia.estado = 500;
    let id = '';
    expect(await avisos(async () => (id = await llega({ slug: 'sin-leer', texto: 'Hola' })))).toEqual([]);
    // Una hora sin que la IA pueda leerlo: se avisa igual, sin decir qué quiere.
    negocioRun('UPDATE captacion_respuestas SET created_at = created_at - 3700000 WHERE id = ?', id);
    expect((await avisos(() => respuestasIaTick())).map((a) => a.titulo)).toEqual(['Negocio sin-leer ha respondido a la propuesta']);
  });

  it('sin la clave de la IA interna, lo nuevo se avisa igual y una sola vez', async () => {
    ia.estado = 500;
    expect(await avisos(() => llega({ slug: 'sin-clave', texto: 'Hola' }))).toEqual([]);
    guardarIaInterna({ clave: '' });
    try {
      // La pasada de la IA no tiene nada que leer, pero avisa de lo que estaba esperando.
      expect((await avisos(() => respuestasIaTick())).map((a) => a.titulo)).toEqual(['Negocio sin-clave ha respondido a la propuesta']);
      avisoseguro._reiniciarAvisos();
      expect((await avisos(() => llega({ slug: 'sin-clave-nueva', texto: '¿Qué incluye?' }))).map((a) => a.titulo)).toHaveLength(1);
      expect(await avisos(() => respuestasIaTick())).toEqual([]);
    } finally {
      guardarIaInterna({ clave: CLAVE_IA });
    }
  });

  it('«Pendiente» lo nombra y lleva a su respuesta', async () => {
    ia.salida = { categoria: 'pregunta', resumen: 'Pregunta el precio.', borrador: 'Hola:\n\nGracias.' };
    const id = await llega({ slug: 'quiere-saber', texto: '¿Qué precio tiene?' });
    const { pendientes } = await listarPendientes();
    expect(pendientes.find((p) => p.tipo === 'respuesta_por_aprobar')).toMatchObject({ titulo: 'Negocio quiere-saber pide información', enlace: `/client-area?respuesta=${id}#buzones` });
    expect(pendientes.some((p) => p.tipo === 'respuestas_sin_atender')).toBe(false);
  });

  it('«Pendiente» aparta lo automático: no cuenta como sin atender ni es urgente', async () => {
    const deCorreo = async () => (await listarPendientes({ ahora: Date.now() + 72 * 3_600_000 })).pendientes.filter((p) => p.tipo === 'respuestas_sin_atender');
    ia.salida = { categoria: 'automatico', resumen: 'Envía un código.', borrador: '' };
    for (const texto of ['Tu código es 1', 'Cuenta creada']) await llegaASoporte(texto);
    expect(await deCorreo()).toMatchObject([{ id: 'respuestas:automaticas', titulo: '2 mensajes automáticos por revisar', gravedad: 'info', enlace: '/client-area?ver=soporte&clase=automaticas#buzones' }]);
    ia.salida = { categoria: 'incidencia', resumen: 'No le llega el correo.', borrador: 'Hola:\n\nLo revisamos.' };
    await llegaASoporte('No me llega el correo');
    expect((await deCorreo()).map((p) => [p.titulo, p.gravedad, p.enlace])).toEqual([
      ['1 mensaje de correo sin atender', 'urgente', '/client-area?ver=soporte#buzones'],
      ['2 mensajes automáticos por revisar', 'info', '/client-area?ver=soporte&clase=automaticas#buzones'],
    ]);
  });

  it('lo que llega al buzón que lee una persona no se avisa por correo: queda en el panel', async () => {
    ia.salida = { categoria: 'incidencia', resumen: 'No le llega el correo.', borrador: 'Hola:\n\nLo revisamos.' };
    expect(await avisos(() => llegaASoporte('No me llega el correo'))).toEqual([]);
    // Tampoco lo que lleva una persona, sin la IA, ni al cabo de una hora sin poder leerlo.
    expect(await avisos(() => llegaASoporte('Quiero que borréis mis datos personales'))).toEqual([]);
    ia.estado = 500;
    expect(await avisos(() => llegaASoporte('¿Me podéis llamar?'))).toEqual([]);
    negocioRun("UPDATE captacion_respuestas SET created_at = created_at - 3700000 WHERE uso = 'soporte' AND atendida_at IS NULL");
    expect(await avisos(() => respuestasIaTick())).toEqual([]);
    expect((await listarPendientes()).pendientes.find((p) => p.id === 'respuestas:sin_atender')).toMatchObject({ titulo: '3 mensajes de correo sin atender' });
  });

  it('una denuncia de abuso espera a una persona aunque la envíe un programa', async () => {
    ia.salida = { categoria: 'automatico', resumen: 'Informe automático.', borrador: '' };
    const hechas = ia.peticiones.length;
    await llegaASoporte('Automated report: spam from your server', 'abuse@nubimio.test');
    expect(ia.peticiones).toHaveLength(hechas);
    const deCorreo = (await listarPendientes()).pendientes.filter((p) => p.tipo === 'respuestas_sin_atender');
    expect(deCorreo).toMatchObject([{ id: 'respuestas:sin_atender', titulo: '1 mensaje de correo sin atender' }]);
  });
});

describe('el spam', () => {
  const estaDeBaja = (correo: string) => motivosDeBaja([correo], []).size > 0;
  const VENTA = 'Hola: ofrecemos posicionamiento web para tu negocio con resultados en tres meses.';
  const SPAM = { categoria: 'spam', resumen: 'Ofrece posicionamiento en buscadores.', borrador: '' };
  const fila = (id: string) => filaRespuesta(id)!;
  const sinRelacion = { asunto: 'Más visitas', responde: 'x@otra-casa.test' };
  const noSpam = (id: string, quien = persona()) => call('POST', `${ADMIN}/${id}/no-spam`, quien, {});

  beforeAll(() => {
    // Sin lo que han dejado las pruebas anteriores: la IA lee diez por pasada.
    correos.length = 0;
    negocioRun('UPDATE captacion_respuestas SET atendida_at = 1 WHERE atendida_at IS NULL');
    setSetting('captacion.buzon.soporte', getSetting('captacion.buzon.captacion'));
  });
  afterAll(() => setSetting('captacion.buzon.soporte', null));
  /** Los dos buzones del doble enseñan los mismos correos: aquí se mira el de captación. */
  const deCaptacion = async (c: Parameters<typeof llega>[0]) => {
    const id = await llega({ ...sinRelacion, ...c });
    return negocioAll<{ id: string }>("SELECT id FROM captacion_respuestas WHERE uso = 'captacion' AND jmap_id = ?", fila(id).jmap_id)[0].id;
  };
  const deSoporte = async (c: Parameters<typeof llega>[0]) => {
    const id = await llega({ ...sinRelacion, ...c });
    return negocioAll<{ id: string }>("SELECT id FROM captacion_respuestas WHERE uso = 'soporte' AND jmap_id = ?", fila(id).jmap_id)[0].id;
  };

  it('lo que la IA lee como spam se cierra con su motivo, sin borrador ni aviso, y se puede recuperar', async () => {
    ia.salida = SPAM;
    const id = await deSoporte({ de: 'ventas@agencia-uno.test', texto: VENTA });
    expect(await segura(id)).toMatchObject({ categoria: 'spam', resumen: SPAM.resumen });
    expect(fila(id)).toMatchObject({ borrador: null, atendida_at: expect.any(Number) });
    expect(listPendientesDe(id)).toBe(false);
    // Un agente no decide qué es spam ni lo recupera.
    expect((await noSpam(id, con(claveLee) as never)).status).not.toBe(200);
    expect((await noSpam(id)).status).toBe(200);
    expect(fila(id)).toMatchObject({ categoria: null, atendida_at: null, resumen: null });
    expect(listPendientesDe(id)).toBe(true);
    // La IA lo lee, pero ya no puede apartarlo ni ponerle la nota; repetirlo no hace nada.
    await respuestasIaTick();
    expect(fila(id)).toMatchObject({ categoria: 'otro', resumen: null, atendida_at: null });
    expect((await noSpam(id)).json.code).toBe('no_es_spam');
    // Lo siguiente de esa dirección ya no se aparta; la dirección no se guarda en claro.
    expect(JSON.stringify(fila(id))).not.toContain('agencia-uno');
    const otra = await deSoporte({ de: 'ventas@agencia-uno.test', texto: VENTA });
    expect(fila(otra)).toMatchObject({ categoria: 'otro', atendida_at: null, resumen: 'Puede ser publicidad no solicitada.' });
  });

  it('en la duda no se aparta: un negocio, un cliente, una respuesta o quien nombra la propuesta', async () => {
    const ws = createWorkspaceRow('Cliente Spam');
    updateWorkspace(ws.id, { billing_email: 'ana@cliente-spam.test' } as never);
    ia.salida = SPAM;
    for (const id of [
      await deCaptacion({ texto: VENTA }),
      await deSoporte({ de: 'ana@cliente-spam.test', texto: VENTA }),
      await deSoporte({ de: 'x@uno.test', asunto: 'Re: Más visitas', texto: VENTA }),
      await deSoporte({ de: 'x@dos.test', para: 'privacidad@nubimio.test', texto: VENTA }),
      await deCaptacion({ de: 'x@tres.test', texto: 'He visto vuestra propuesta y quiero venderos algo.' }),
    ]) {
      expect(fila(id).atendida_at).toBeNull();
      expect(fila(id).categoria).not.toBe('spam');
    }
  });

  it('lo que apartó el servidor de correo se ve en el panel, sin IA; lo de un conocido vuelve a los pendientes', async () => {
    const peticiones = ia.peticiones.length;
    const id = await deSoporte({ spam: true, de: 'x@estafa.test', texto: VENTA });
    expect(ia.peticiones).toHaveLength(peticiones);
    expect(await segura(id)).toMatchObject({ categoria: 'spam', resumen: 'Apartado por el filtro del servidor de correo.' });
    expect(listPendientesDe(id)).toBe(false);
    const conocido = await deSoporte({ spam: true, de: 'ana@cliente-spam.test', texto: 'No me funciona el correo.' });
    expect(fila(conocido).atendida_at).toBeNull();
    // Quien se hace pasar por un cliente sigue apartado.
    const falso = await deSoporte({ spam: true, de: 'ana@cliente-spam.test', texto: VENTA, dmarc: false });
    expect(fila(falso).categoria).toBe('spam');
    const datos = await deSoporte({ spam: true, de: 'x@alguien.test', texto: 'Quiero que eliminéis todos mis datos personales.' });
    expect(fila(datos)).toMatchObject({ atendida_at: null, ia_motivo: 'datos' });
  });

  it('no poder comprobar al remitente no lo hace falso, y un buzón reservado no se cierra nunca', async () => {
    const cliente = await deSoporte({ spam: true, de: 'ana@cliente-spam.test', texto: 'No me funciona el correo.', dmarc: 'none' });
    expect(fila(cliente).atendida_at).toBeNull();
    for (const dmarc of ['none', false] as const) {
      const abuso = await deSoporte({ spam: true, de: 'x@denuncia.test', para: 'abuse@nubimio.test', texto: 'Una web vuestra envía mensajes falsos.', dmarc });
      expect(fila(abuso)).toMatchObject({ atendida_at: null, ia_motivo: 'legal' });
    }
  });

  it('una reclamación o una baja en la carpeta de spam no se cierran sin leer', async () => {
    for (const dmarc of [true, 'none', false] as const) {
      const denuncia = await deSoporte({ spam: true, de: 'x@enfadado.test', texto: 'Voy a presentar una denuncia.', dmarc });
      expect(fila(denuncia)).toMatchObject({ atendida_at: null, categoria: null, ia_motivo: 'legal' });
    }
    ia.salida = { categoria: 'baja', resumen: 'Pide que no se le escriba.', borrador: '' };
    const baja = await deCaptacion({ spam: true, de: 'x@basta-uno.test', texto: 'No me escribáis más.', dmarc: 'none' });
    expect(fila(baja).tipo).toBe('baja');
    expect(estaDeBaja('x@basta-uno.test')).toBe(true);
    expect(fila(baja).atendida_at).toBeNull();
  });

  it('con el remitente falso, lo que cita un mensaje nuestro queda pendiente y no registra una baja al llegar', async () => {
    ia.salida = { categoria: 'otro', resumen: 'No está claro qué quiere.', borrador: '' };
    const id = await deCaptacion({ spam: true, de: 'x@victima.test', responde: 'propuesta@web.nubimio.test', texto: 'No me escribáis más.', dmarc: false });
    expect(fila(id)).toMatchObject({ atendida_at: null, tipo: 'sin_identificar' });
    expect(estaDeBaja('x@victima.test')).toBe(false);
  });

  it('al recuperarlo se repite lo que nadie había mirado', async () => {
    const apartado = async (texto: string) => {
      const id = await deCaptacion({ spam: true, de: 'x@luego-si.test', texto: VENTA });
      expect(fila(id)).toMatchObject({ categoria: 'spam', ia_estado: null });
      // Como si lo hubiera apartado una versión anterior, que no miraba el texto.
      correos.find((c) => c.id === fila(id).jmap_id)!.texto = texto;
      expect((await noSpam(id)).status).toBe(200);
      return fila(id);
    };
    expect(await apartado('Voy a presentar una denuncia.')).toMatchObject({ atendida_at: null, ia_estado: 'a_mano', ia_motivo: 'legal' });
    negocioRun('UPDATE captacion_respuestas SET no_spam = NULL');
    expect(await apartado('No me escribáis más.')).toMatchObject({ atendida_at: null, tipo: 'baja' });
    expect(estaDeBaja('x@luego-si.test')).toBe(true);
  });

  const sinLeer = () => listAlerts({ openOnly: true }).filter((a) => a.type === 'captacion_buzon_sin_leer' && a.dedupe_key?.endsWith(':spam') && a.dedupe_key.includes('soporte'));

  it('si falla la carpeta de spam, la bandeja de entrada consta como leída', async () => {
    falloSpam = true;
    try {
      const id = await deSoporte({ de: 'x@entra.test', texto: 'Hola, ¿tenéis horario de tarde?' });
      expect(fila(id)).toBeDefined();
      expect(JSON.parse(getSetting('captacion.buzon.soporte')!)).toMatchObject({ error: null });
      expect(getSetting('captacion.spam_error.soporte')).not.toBeNull();
      // Pasada una hora se avisa una vez, y las pasadas siguientes no cierran ni repiten el aviso.
      setSetting('captacion.spam_error.soporte', String(Date.now() - 2 * 60 * 60_000));
      await respuestasCaptacionTick();
      const aviso = sinLeer();
      expect(aviso).toHaveLength(1);
      await respuestasCaptacionTick();
      expect(sinLeer().map((a) => a.id)).toEqual(aviso.map((a) => a.id));
    } finally {
      falloSpam = false;
    }
    await respuestasCaptacionTick();
    expect(getSetting('captacion.spam_error.soporte')).toBeNull();
    expect(sinLeer()).toHaveLength(0);
  });

  function listPendientesDe(id: string): boolean {
    return negocioAll<{ id: string }>('SELECT id FROM captacion_respuestas WHERE atendida_at IS NULL').some((f) => f.id === id);
  }
});

describe('las credenciales de los buzones', () => {
  const RUTA = '/api/captacion-admin/buzones/captacion';
  const vivas = () => ({ claves: mw.apiKeys.filter((k) => !k.revokedAt).length, contrasenas: mw.appPasswords.filter((a) => !a.revokedAt).length });

  it('la clave de envío lleva un límite diario, y volver a conectar deja solo las nuevas', async () => {
    const r = await call('POST', `${RUTA}/conectar`, persona(), { buzon: 'respuestas@nubimio.test' });
    expect(r.json.sinRevocar).toEqual([]);
    expect(vivas()).toEqual({ claves: 1, contrasenas: 1 });
    const alta = mw.calls.filter((p) => p.path === '/api/apikeys' && p.method === 'POST').at(-1)!;
    expect(alta.body).toMatchObject({ dailyLimit: 100 });
  });

  it('si falla una revocación, la otra se hace igual y se dice cuál queda', async () => {
    mw.fallarRevocacionContrasena = true;
    const r = await app.inject({ method: 'DELETE', url: RUTA, headers: persona() });
    mw.fallarRevocacionContrasena = false;
    expect(r.json().sinRevocar).toEqual(['contrasena']);
    expect(vivas()).toEqual({ claves: 0, contrasenas: 1 });
    expect(JSON.stringify(listAudit({ limit: 5 }))).toContain('sin revocar en Mailway: la contraseña de aplicación');
  });
});
