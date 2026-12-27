import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { createProject, createService, createUser, initDb, insertApiToken, negocioAll } from '../src/db';
import { hashPassword, randomToken } from '../src/util';
import { AJUSTES_POR_DEFECTO, guardarAjustesWhatsapp, guardarSecretoWhatsapp, leerAjustesWhatsapp } from '../src/whatsappavisos';
import { vigilarPlantillas } from '../src/whatsappmeta';
import { estadoPlantillas, guardarEstadoPlantillas } from '../src/whatsappplantillas';

const TOKEN = 'EAAG-token-secreto';
const SECRETO = 'secreto-de-la-app';
const APP = '111';
const NUMERO = '222';
const CUENTA = '333';
const TODAS = ['respuesta_nubimio', 'nubimio_alerta_cuenta', 'nubimio_consulta', 'nubimio_falta_dato', 'nubimio_cambio_terminado'];
const URL_BOT = 'https://bot.ejemplo.test/webhook';

let app: FastifyInstance;
let cookie = '';
let sky = '';
let servicio = '';

/** Meta de mentira, con memoria: lo que se configura se lee después. */
let meta: { scopes: string[]; expira: number; secretoOk: boolean; estado: string; region: string; webhook: string | null; unida: boolean; plantillas: Record<string, string>; cuentaDelNumero: string; botCaido: boolean; plataforma: string; verificado: boolean; ignoraRegion: boolean; pin: string | null; publicidad: string[]; nombre: string; salud: Record<string, unknown> };
let escrituras: { camino: string; auth: string; cuerpo: Record<string, unknown> }[];

function fetchMeta(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  expect(url.origin).toBe('https://graph.facebook.com');
  const camino = url.pathname.replace(/^\/v[\d.]+\//, '');
  const auth = String((init.headers as Record<string, string>).Authorization);
  const r = (estado: number, c: unknown) => Promise.resolve(new Response(JSON.stringify(c), { status: estado }));
  const error = (code: number) => r(400, { error: { code, message: `Fallo con ${TOKEN}` } });
  if (init.method === 'POST') {
    const cuerpo = JSON.parse(String(init.body));
    escrituras.push({ camino, auth, cuerpo });
    if (camino === `${APP}/subscriptions`) {
      if (meta.botCaido) return error(2200);
      meta.webhook = cuerpo.callback_url;
    } else if (camino === `${CUENTA}/subscribed_apps`) meta.unida = true;
    else if (camino === `${CUENTA}/message_templates`) meta.plantillas[cuerpo.name] = 'PENDING';
    else if (camino === `${NUMERO}/settings`) meta.region = meta.ignoraRegion ? '' : cuerpo.storage_configuration.data_localization_region;
    else if (camino === `${NUMERO}/register`) {
      if (meta.pin && meta.pin !== cuerpo.pin) return error(133005);
      Object.assign(meta, { estado: 'CONNECTED', plataforma: 'CLOUD_API', pin: cuerpo.pin });
    } else if (camino === NUMERO) meta.pin = cuerpo.pin;
    // Como hace Meta: al retirarlo cambia el estado, no la plataforma.
    else if (camino === `${NUMERO}/deregister`) meta.estado = 'DISCONNECTED';
    else return error(100);
    return r(200, { success: true });
  }
  if (camino === 'app') return auth === `Bearer ${TOKEN}` ? r(200, { id: APP }) : error(190);
  if (camino === 'debug_token') return meta.secretoOk && auth === `Bearer ${APP}|${SECRETO}` ? r(200, { data: { is_valid: true, scopes: meta.scopes, expires_at: meta.expira } }) : error(190);
  if (camino === NUMERO) return r(200, { status: meta.estado, platform_type: meta.plataforma, code_verification_status: meta.verificado ? 'VERIFIED' : 'NOT_VERIFIED', name_status: meta.nombre, whatsapp_business_manager_messaging_limit: 'TIER_250', health_status: meta.salud, id: NUMERO });
  if (camino === `${NUMERO}/settings`) return r(200, meta.region ? { storage_configuration: { status: 'IN_COUNTRY_STORAGE_ENABLED', data_localization_region: meta.region } } : {});
  if (camino === `${CUENTA}/phone_numbers`) return r(200, { data: [{ id: meta.cuentaDelNumero }] });
  if (camino === `${APP}/subscriptions`) return r(200, { data: meta.webhook ? [{ object: 'whatsapp_business_account', active: true, callback_url: meta.webhook, fields: [{ name: 'messages' }] }] : [] });
  if (camino === `${CUENTA}/subscribed_apps`) return r(200, { data: meta.unida ? [{ whatsapp_business_api_data: { id: APP } }] : [] });
  if (camino === `${CUENTA}/message_templates`) return r(200, { data: Object.entries(meta.plantillas).map(([name, status]) => ({ name, language: 'es', status, category: meta.publicidad.includes(name) ? 'MARKETING' : 'UTILITY' })) });
  return error(100);
}

async function call(method: 'GET' | 'POST', url: string, headers: Record<string, string>, payload: object = {}) {
  const r = await app.inject({ method, url, headers, ...(method === 'POST' ? { payload } : {}) });
  return { status: r.statusCode, raw: r.body, json: r.json() };
}
const sesion = () => ({ cookie, 'sec-fetch-site': 'same-origin' });
const estados = (j: { puntos: { id: string; estado: string }[] }) => Object.fromEntries(j.puntos.map((p) => [p.id, p.estado]));

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const p = createProject('Bot', 'bot', null, null);
  const s = createService(p.id, 'WhatsApp', 'whatsapp', 'image', { domains: ['bot.ejemplo.test'] } as never);
  servicio = s.id;
  app = buildApp();
  await app.ready();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'sec-fetch-site': 'same-origin' }, payload: { email: admin.email, password: 'secreto123' } });
  cookie = String(login.headers['set-cookie']).split(';')[0];
  sky = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(sky), prefix: sky.slice(0, 12), expires_at: null });
});

beforeEach(() => {
  meta = { scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'], expira: 0, secretoOk: true, estado: 'CONNECTED', region: 'DE', webhook: null, unida: false, plantillas: {}, cuentaDelNumero: NUMERO, botCaido: false, plataforma: 'CLOUD_API', verificado: true, ignoraRegion: false, pin: null, publicidad: [], nombre: 'PENDING_REVIEW', salud: { can_send_message: 'AVAILABLE' } };
  escrituras = [];
  guardarAjustesWhatsapp({ ...AJUSTES_POR_DEFECTO, phoneNumberId: NUMERO, wabaId: CUENTA, serviceId: servicio });
  guardarSecretoWhatsapp('token', TOKEN);
  guardarSecretoWhatsapp('appSecret', SECRETO);
  vi.stubGlobal('fetch', vi.fn(fetchMeta));
});
afterEach(() => vi.unstubAllGlobals());

describe('WhatsApp en Meta', () => {
  it('sin datos dice cuáles faltan y no llama a Meta', async () => {
    guardarSecretoWhatsapp('token', '');
    guardarAjustesWhatsapp({ ...AJUSTES_POR_DEFECTO, wabaId: CUENTA });
    const r = await call('GET', '/api/whatsapp/meta', sesion());
    expect(estados(r.json)).toEqual({ datos: 'falta' });
    expect(r.json.puntos[0].detalle).toContain('el token de acceso, el identificador del número');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('comprobar solo lee; preparar configura lo que falta, y repetirlo no escribe nada', async () => {
    const antes = await call('GET', '/api/whatsapp/meta', { authorization: `Bearer ${sky}` });
    expect(antes.status, antes.raw).toBe(200);
    expect(estados(antes.json)).toEqual({ datos: 'bien', token: 'bien', secreto: 'bien', numero: 'bien', envio: 'bien', nombre: 'aviso', almacenamiento: 'bien', webhook: 'falta', suscripcion: 'falta', plantilla: 'falta' });
    expect(escrituras).toHaveLength(0);

    const r = await call('POST', '/api/whatsapp/meta/preparar', sesion());
    expect(r.json.errores).toEqual([]);
    expect(r.json.hechos).toEqual(['webhook', 'suscripcion', 'plantilla']);
    expect(estados(r.json)).toMatchObject({ webhook: 'bien', suscripcion: 'bien', plantilla: 'aviso' });
    expect(escrituras[0]).toMatchObject({ camino: `${APP}/subscriptions`, auth: `Bearer ${APP}|${SECRETO}`, cuerpo: { callback_url: URL_BOT, fields: 'messages' } });
    // Preparar nunca registra el número.
    expect(escrituras.some((e) => /register/.test(e.camino))).toBe(false);
    expect(escrituras.filter((e) => e.camino.endsWith('message_templates')).map((e) => e.cuerpo.name)).toEqual(TODAS);

    escrituras = [];
    expect((await call('POST', '/api/whatsapp/meta/preparar', sesion())).json.hechos).toEqual([]);
    expect(escrituras).toHaveLength(0);
  });

  it('preparar exige la sesión del navegador', async () => {
    expect((await call('POST', '/api/whatsapp/meta/preparar', { authorization: `Bearer ${sky}` })).status).toBe(403);
    expect(escrituras).toHaveLength(0);
  });

  it('distingue el token caducado, el secreto equivocado, el permiso que falta y el número de otra cuenta', async () => {
    guardarSecretoWhatsapp('token', 'otro');
    expect(estados((await call('GET', '/api/whatsapp/meta', sesion())).json)).toEqual({ datos: 'bien', token: 'falta' });
    guardarSecretoWhatsapp('token', TOKEN);

    meta.secretoOk = false;
    const mal = await call('POST', '/api/whatsapp/meta/preparar', sesion());
    expect(estados(mal.json)).toMatchObject({ secreto: 'falta', webhook: 'falta' });
    expect(escrituras).toHaveLength(0);
    meta.secretoOk = true;

    meta.scopes = ['whatsapp_business_messaging'];
    meta.cuentaDelNumero = '999';
    meta.region = '';
    const r = await call('GET', '/api/whatsapp/meta', sesion());
    expect(estados(r.json)).toMatchObject({ token: 'falta', numero: 'falta', almacenamiento: 'aviso' });
    expect(r.raw).toContain('whatsapp_business_management');
  });

  it('un fallo de Meta se explica sin repetir su mensaje ni los secretos', async () => {
    meta.botCaido = true;
    meta.expira = Math.floor(Date.now() / 1000) + 3600;
    const r = await call('POST', '/api/whatsapp/meta/preparar', sesion());
    expect(r.json.errores).toHaveLength(1);
    expect(r.json.errores[0]).toContain('error 2200');
    expect(r.json.hechos).toEqual(['suscripcion', 'plantilla']);
    expect(estados(r.json).token).toBe('aviso');
    for (const s of [TOKEN, SECRETO]) expect(r.raw).not.toContain(s);
  });

  it('registra un número nuevo solo después de fijar y confirmar Alemania', async () => {
    Object.assign(meta, { estado: 'PENDING', plataforma: 'NOT_APPLICABLE', region: '' });
    const registrar = (pin = '493817') => call('POST', '/api/whatsapp/meta/registrar', sesion(), { pin });

    meta.verificado = false;
    expect((await registrar()).json.registrado).toBe(false);
    expect(escrituras).toHaveLength(0);
    meta.verificado = true;

    // Meta acepta el cambio, pero al leerlo no está: no se registra.
    meta.ignoraRegion = true;
    const sinConfirmar = await registrar();
    expect(sinConfirmar.json).toMatchObject({ registrado: false });
    expect(sinConfirmar.json.error).toContain('no confirma');
    expect(escrituras.map((e) => e.camino)).toEqual([`${NUMERO}/settings`]);
    meta.ignoraRegion = false;

    escrituras = [];
    const bien = await registrar();
    expect(bien.json, bien.raw).toMatchObject({ registrado: true, error: null });
    expect(escrituras.map((e) => e.camino)).toEqual([`${NUMERO}/settings`, `${NUMERO}/register`]);
    expect(estados(bien.json)).toMatchObject({ numero: 'bien', almacenamiento: 'bien' });
    expect(bien.raw).not.toContain('493817');
    expect(JSON.stringify(negocioAll('SELECT * FROM audit_log'))).not.toContain('493817');

    // Ya registrado: no se toca.
    escrituras = [];
    expect((await registrar()).json.registrado).toBe(false);
    expect(escrituras).toHaveLength(0);

    expect((await registrar('12')).status).toBe(400);
    expect((await call('POST', '/api/whatsapp/meta/registrar', { authorization: `Bearer ${sky}` }, { pin: '493817' })).status).toBe(403);
  });

  it('retirar el número es la vuelta atrás: solo con la sesión y solo si está registrado', async () => {
    const retirar = (h = sesion()) => call('POST', '/api/whatsapp/meta/retirar', h as Record<string, string>);
    expect((await retirar({ authorization: `Bearer ${sky}` } as never)).status).toBe(403);
    expect(escrituras).toHaveLength(0);
    const r = await retirar();
    expect(r.json, r.raw).toMatchObject({ retirado: true, error: null });
    expect(escrituras.map((e) => e.camino)).toEqual([`${NUMERO}/deregister`]);
    expect(estados(r.json).numero).toBe('aviso');
    escrituras = [];
    expect((await retirar()).json).toMatchObject({ retirado: false });
    expect(escrituras).toHaveLength(0);
  });

  it('un número retirado se registra otra vez, con Alemania y aunque tuviera otro PIN', async () => {
    Object.assign(meta, { region: '', pin: '111111', verificado: false });
    expect((await call('POST', '/api/whatsapp/meta/retirar', sesion())).json.retirado).toBe(true);
    expect(meta).toMatchObject({ estado: 'DISCONNECTED', plataforma: 'CLOUD_API' });
    escrituras = [];
    const r = await call('POST', '/api/whatsapp/meta/registrar', sesion(), { pin: '493817' });
    expect(r.json, r.raw).toMatchObject({ registrado: true, error: null });
    expect(escrituras.map((e) => e.camino)).toEqual([`${NUMERO}/settings`, `${NUMERO}/register`, NUMERO, `${NUMERO}/register`]);
    expect(escrituras[2].cuerpo).toEqual({ pin: '493817' });
    expect(estados(r.json)).toMatchObject({ numero: 'bien', almacenamiento: 'bien' });
    expect(r.raw).not.toContain('493817');
  });

  it('un número en uso no se registra encima, diga lo que diga Meta de su estado', async () => {
    for (const estado of ['CONNECTED', 'FLAGGED', 'RESTRICTED', 'PENDING']) {
      meta.estado = estado;
      expect((await call('POST', '/api/whatsapp/meta/registrar', sesion(), { pin: '493817' })).json.registrado).toBe(false);
    }
    expect(escrituras).toHaveLength(0);
  });

  it('una plantilla rechazada no se vuelve a enviar; la que falta, sí se crea', async () => {
    meta.plantillas = { nubimio_alerta_cuenta: 'REJECTED' };
    const r = await call('POST', '/api/whatsapp/meta/preparar', sesion());
    expect(estados(r.json).plantilla).toBe('falta');
    expect(escrituras.filter((e) => e.camino.endsWith('message_templates')).map((e) => e.cuerpo.name)).toEqual(TODAS.filter((n) => n !== 'nubimio_alerta_cuenta'));
  });

  it('cada hora crea las que faltan, una sola vez, y solo utiliza las aprobadas como de servicio', async () => {
    const ajustes = { ...leerAjustesWhatsapp(), activo: true };
    const creadas = () => escrituras.map((e) => [e.camino, e.cuerpo.name]);
    const T = Date.now() + 40 * 24 * 3_600_000;
    await vigilarPlantillas(T);
    expect(fetch).not.toHaveBeenCalled();

    guardarAjustesWhatsapp(ajustes);
    guardarEstadoPlantillas({ revisado: 0, utiles: ['nubimio_alerta_cuenta'], creadas: [], fallos: {} });
    meta.plantillas = { respuesta_nubimio: 'APPROVED' };
    await vigilarPlantillas(T);
    expect(creadas()).toEqual(TODAS.slice(1).map((n) => [`${CUENTA}/message_templates`, n]));
    // Todas de servicio, sin nada que ocupe solo una variable.
    for (const e of escrituras) {
      expect(e.cuerpo.category).toBe('UTILITY');
      const cuerpo = (e.cuerpo.components as { type: string; text: string; example?: { body_text: string[][] } }[])[0];
      // Meta exige un ejemplo por variable, y ninguna al principio ni al final del texto.
      expect(cuerpo.example?.body_text[0].length ?? 0).toBe(new Set(cuerpo.text.match(/\{\{\d\}\}/g)).size);
      expect(cuerpo.text).not.toMatch(/^\{\{|\}\}$/);
    }
    expect(estadoPlantillas().utiles).toEqual(['respuesta_nubimio']);

    // Meta rechaza una y la elimina una persona: no vuelve a crearse. Otra pasa a ser publicidad.
    meta.plantillas = { respuesta_nubimio: 'APPROVED', nubimio_alerta_cuenta: 'APPROVED', nubimio_consulta: 'PENDING' };
    meta.publicidad = ['respuesta_nubimio'];
    guardarEstadoPlantillas({ ...estadoPlantillas(), revisado: 0 });
    escrituras = [];
    await vigilarPlantillas(T);
    expect(escrituras).toEqual([]);
    expect(estadoPlantillas().utiles).toEqual(['nubimio_alerta_cuenta']);

    // Antes de una hora no vuelve a preguntar; si Meta falla, se queda con lo último que dijo.
    vi.mocked(fetch).mockClear();
    await vigilarPlantillas(Date.now() + 60_000);
    expect(fetch).not.toHaveBeenCalled();
    guardarSecretoWhatsapp('token', 'otro');
    await vigilarPlantillas(T);
    expect(estadoPlantillas().utiles).toEqual(['nubimio_alerta_cuenta']);
  });

  it('dice qué plantilla no admite Meta y con qué error; la que se queda sin respuesta se vuelve a crear', async () => {
    guardarAjustesWhatsapp({ ...leerAjustesWhatsapp(), activo: true });
    guardarEstadoPlantillas({ revisado: 0, utiles: [], creadas: [], fallos: {} });
    const [avisos, consulta] = ['nubimio_alerta_cuenta', 'nubimio_consulta'];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
      const nombre = init.method === 'POST' ? JSON.parse(String(init.body)).name : '';
      if (nombre === avisos) return new Response(JSON.stringify({ error: { code: 100, message: 'texto de Meta' } }), { status: 400 });
      if (nombre === consulta) throw new Error('sin red');
      return fetchMeta(input, init);
    }));
    const T = Date.now() + 40 * 24 * 3_600_000;
    await vigilarPlantillas(T);
    const detalle = async () => (await call('GET', '/api/whatsapp/meta', sesion())).json.puntos.find((p: { id: string }) => p.id === 'plantilla').detalle;
    expect(await detalle()).toBe('Falta crear nubimio_alerta_cuenta (error 100 de Meta), nubimio_consulta.');

    // Comprobar no retrasa la siguiente revisión: la rechazada espera a una persona y la otra se crea.
    vi.stubGlobal('fetch', vi.fn(fetchMeta));
    escrituras = [];
    await vigilarPlantillas(T);
    expect(escrituras.map((e) => e.cuerpo.name)).toEqual([consulta]);
    await call('POST', '/api/whatsapp/meta/preparar', sesion());
    expect(await detalle()).toBe('En revisión por Meta.');
  });

  it('dice qué plantilla considera Meta publicidad y si el nombre se ve ya en los chats', async () => {
    meta.plantillas = Object.fromEntries(TODAS.map((n) => [n, 'APPROVED']));
    meta.publicidad = ['nubimio_consulta'];
    const punto = async (id: string) => (await call('GET', '/api/whatsapp/meta', sesion())).json.puntos.find((p: { id: string }) => p.id === id);
    expect(await punto('plantilla')).toMatchObject({ estado: 'aviso', detalle: 'Meta considera publicidad la plantilla nubimio_consulta, por lo que Skyway no la envía.' });
    meta.plantillas.nubimio_falta_dato = 'PENDING';
    expect((await punto('plantilla')).detalle).toBe('Meta considera publicidad la plantilla nubimio_consulta, por lo que Skyway no la envía. Plantilla en revisión por Meta: nubimio_falta_dato.');
    meta.plantillas.nubimio_falta_dato = 'APPROVED';
    meta.publicidad = [];
    expect(await punto('plantilla')).toMatchObject({ estado: 'bien' });
    expect(await punto('nombre')).toMatchObject({ estado: 'aviso', detalle: 'Meta todavía no lo ha aprobado (estado: PENDING_REVIEW). Mientras tanto, se muestra el teléfono. Límite actual: 250 clientes nuevos al día.' });
    // Lo que devuelve Meta en el número de Nubimio (27-12-2026): el nombre vale y falta verificar la empresa.
    meta.nombre = 'AVAILABLE_WITHOUT_REVIEW';
    expect(await punto('nombre')).toMatchObject({ estado: 'aviso', detalle: 'Meta lo admite sin revisión. En la lista de chats se muestra el teléfono hasta que Meta verifique la empresa. Límite actual: 250 clientes nuevos al día.' });
    meta.nombre = 'APPROVED';
    expect(await punto('nombre')).toMatchObject({ estado: 'bien' });
    meta.nombre = 'DECLINED';
    expect(await punto('nombre')).toMatchObject({ estado: 'falta' });
    meta.nombre = '<b>Fallo</b>';
    expect((await punto('nombre')).detalle).toContain('estado: desconocido');
  });

  it('dice si Meta limita o bloquea los envíos, en qué pieza y con qué error, sin repetir su texto', async () => {
    const envio = async (salud: Record<string, unknown>) => {
      meta.salud = salud;
      const r = await call('GET', '/api/whatsapp/meta', sesion());
      expect(r.raw).not.toContain('Texto de Meta');
      return r.json.puntos.find((p: { id: string }) => p.id === 'envio');
    };
    expect(await envio({ can_send_message: 'AVAILABLE' })).toMatchObject({ estado: 'bien', detalle: 'Meta no limita los envíos.' });
    expect(
      await envio({
        can_send_message: 'LIMITED',
        entities: [
          { entity_type: 'PHONE_NUMBER', can_send_message: 'LIMITED', additional_info: ['Texto de Meta'] },
          { entity_type: 'WABA', can_send_message: 'AVAILABLE' },
        ],
      }),
    ).toMatchObject({ estado: 'aviso', detalle: 'Meta limita los envíos del número. El motivo se encuentra en el administrador de WhatsApp.' });
    expect(
      await envio({
        can_send_message: 'BLOCKED',
        entities: [
          { entity_type: 'PHONE_NUMBER', can_send_message: 'LIMITED' },
          { entity_type: 'WABA', can_send_message: 'BLOCKED', errors: [{ error_code: 141006, error_description: 'Texto de Meta' }] },
          { entity_type: 'BUSINESS', can_send_message: 'BLOCKED', errors: [{ error_code: 141006 }, { error_code: 'Texto de Meta' }] },
        ],
      }),
    ).toMatchObject({ estado: 'falta', detalle: 'Meta ha bloqueado los envíos en la cuenta de mensajes y en la empresa (error 141006). El motivo se encuentra en el administrador de WhatsApp.' });
    // Lo que devuelve Meta con el número de Nubimio (27-12-2026): falta verificar la empresa, y un error de las llamadas que no cuenta.
    expect(
      await envio({
        can_send_message: 'LIMITED',
        entities: [
          { entity_type: 'PHONE_NUMBER', can_send_message: 'LIMITED', errors: [{ error_code: 138024, error_description: 'Texto de Meta' }] },
          { entity_type: 'BUSINESS', can_send_message: 'LIMITED', errors: [{ error_code: 141010 }] },
        ],
      }),
    ).toMatchObject({ estado: 'aviso', detalle: 'Meta limita los envíos del número y de la empresa (error 141010): falta verificar la empresa. Se puede responder con normalidad a quien escribe.' });
    // Si Meta retira el campo, no se afirma que todo está bien.
    expect(await envio({})).toMatchObject({ estado: 'aviso', detalle: 'Meta no indica si limita los envíos.' });
  });
});
