/**
 * Reseñas de Google en las webs: cómo se lee la ficha del enlace que pega el
 * cliente, qué recibe la web de un negocio, el tope de usos gratuitos y quién
 * puede cambiar qué.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createProject, createService, createUser, createWorkspaceRow, deleteService, getService, initDb, insertApiToken, listAlerts, listAudit, negocioAll, negocioRun, setSetting } from '../src/db';
import { placeIdDeEnlace, placeIdDePar, usarEsperaTotal, usarFetchDeEnlaces } from '../src/enlacegoogle';
import { mezclarConfiguracion } from '../src/redirecciones';
import { TOPE_DIARIO, configuracionDeResenas, claveDe, fichaDe, guardarClave, guardarFicha, quitarClave, quitarFicha, resenasParaLaWeb, usosDeHoy } from '../src/resenasgoogle';
import { setTraefikAcmeStateForTests } from '../src/tls';
import type { ProjectRow, ServiceRow, UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

/** La web, ocupada publicándose: el aviso de cookies no se puede rehacer. */
const ocupada = vi.hoisted(() => ({ si: false }));
vi.mock('../src/altaweb', async (original) => {
  const m = await original<typeof import('../src/altaweb')>();
  return {
    ...m,
    rehacerCookies: async (id: string) => {
      if (ocupada.si) throw new m.AltaError(409, 'web_ocupada', 'La web se está publicando.');
      return m.rehacerCookies(id);
    },
  };
});

const FICHA = 'ChIJmee0CCaIQQ0RmSOyOYB9J-0';
const PAR = '0xd41882608b4e799:0xed277d8039b22399';
const LARGO = `https://www.google.com/maps/place/Mi+Negocio/@40.3,-3.7,17z/data=!3m1!4b1!4m6!3m5!1s${PAR}!8m2!3d40.3!4d-3.7`;
const CLAVE = `AIza${'x'.repeat(35)}`;

/** Una red de mentira: cada dirección, con su destino. Lo que no esté, falla. */
const pedidas: string[] = [];
const red = (saltos: Record<string, string | number>) =>
  usarFetchDeEnlaces((async (u: URL) => {
    pedidas.push(String(u));
    const d = saltos[String(u)];
    if (d === undefined) throw new Error('sin red');
    return typeof d === 'number' ? new Response(null, { status: d }) : new Response(null, { status: 302, headers: { location: d } });
  }) as never);

afterEach(() => {
  usarFetchDeEnlaces(null);
  pedidas.length = 0;
});

describe('el enlace de Google Maps', () => {
  it('forma el identificador con los dos números de la dirección', () => {
    expect(placeIdDePar('d41882608b4e799', 'ed277d8039b22399')).toBe(FICHA);
  });

  it.each([
    ['la dirección del navegador', LARGO],
    ['con el nombre delante, como lo copia el móvil', `Mi Negocio\n${LARGO}`],
    ['codificada', `https://www.google.com/maps?q=Mi+Negocio&ftid=${encodeURIComponent(PAR)}`],
    ['el enlace para pedir reseñas', `https://search.google.com/local/writereview?placeid=${FICHA}`],
    ['con la ciudad de la búsqueda delante', `https://www.google.es/maps/place/X/data=!4m9!1m2!2m1!1s0xd422f:0x1!3m5!1s${PAR}!8m2`],
  ])('lee %s sin pedir nada a la red', async (_n, enlace) => {
    red({});
    expect(await placeIdDeEnlace(enlace)).toEqual({ placeId: FICHA });
    expect(pedidas).toEqual([]);
  });

  it('sigue el enlace corto y la página de consentimiento de Google', async () => {
    red({ 'https://maps.app.goo.gl/AbC': `https://consent.google.com/m?continue=${encodeURIComponent(LARGO)}&gl=ES` });
    expect(await placeIdDeEnlace('maps.app.goo.gl/AbC')).toEqual({ placeId: FICHA });
    expect(pedidas).toHaveLength(1);
    red({ 'https://g.page/r/x/review': `https://accounts.google.com/ServiceLogin?continue=https://search.google.com/local/writereview?placeid%3D${FICHA}` });
    expect(await placeIdDeEnlace('https://g.page/r/x/review')).toEqual({ placeId: FICHA });
  });

  it('solo se conecta a Google, también después de un salto', async () => {
    red({ 'https://maps.app.goo.gl/malo': 'http://169.254.169.254/latest', 'https://maps.app.goo.gl/otro': `https://malo.test/?placeid=${FICHA}` });
    for (const e of ['http://127.0.0.1/', 'https://google.com.malo.test/maps', 'https://a@www.google.com/', 'https://www.google.com:8443/', 'file:///etc/passwd', 'hola']) {
      expect(await placeIdDeEnlace(e), e).toEqual({ fallo: 'no_es_google' });
    }
    expect(pedidas).toEqual([]);
    expect(await placeIdDeEnlace('https://maps.app.goo.gl/malo')).toEqual({ fallo: 'sin_ficha' });
    expect(await placeIdDeEnlace('https://maps.app.goo.gl/otro')).toEqual({ fallo: 'sin_ficha' });
    expect(pedidas).toHaveLength(2);
  });

  it('distingue un enlace sin negocio de un fallo de Google', async () => {
    red({ 'https://www.google.com/maps': 200, 'https://maps.app.goo.gl/caido': 503, 'https://goo.gl/vuelta': 'https://goo.gl/vuelta' });
    expect(await placeIdDeEnlace('https://www.google.com/maps')).toEqual({ fallo: 'sin_ficha' });
    expect(await placeIdDeEnlace('https://maps.app.goo.gl/caido')).toEqual({ fallo: 'sin_respuesta' });
    expect(await placeIdDeEnlace('https://maps.app.goo.gl/sinred')).toEqual({ fallo: 'sin_respuesta' });
    expect(await placeIdDeEnlace('https://goo.gl/vuelta')).toEqual({ fallo: 'sin_ficha' });
    red({ [`https://www.google.com/maps/dir/A/B/data=!1s${PAR}!1s0x1:0x2`]: 200 });
    expect(await placeIdDeEnlace(`https://www.google.com/maps/dir/A/B/data=!1s${PAR}!1s0x1:0x2`)).toEqual({ fallo: 'sin_ficha' });
  });
});

describe('Google sin responder', () => {
  it('corta por el tiempo total, no solo por salto', async () => {
    usarEsperaTotal(30);
    let saltos = 0;
    // Cada salto tarda menos que su límite, pero juntos pasan del total.
    usarFetchDeEnlaces(((_u: URL, init: RequestInit) =>
      new Promise((bien, mal) => {
        saltos++;
        const t = setTimeout(() => bien(new Response(null, { status: 302, headers: { location: `https://goo.gl/${saltos}` } })), 20);
        init.signal!.addEventListener('abort', () => { clearTimeout(t); mal(new Error('plazo')); });
      })) as never);
    expect(await placeIdDeEnlace('https://goo.gl/0')).toEqual({ fallo: 'sin_respuesta' });
    expect(saltos).toBeLessThan(4);
    usarEsperaTotal();
  });
});

describe('las webs', () => {
  let app: FastifyInstance;
  let wsA: WorkspaceRow;
  let web: ServiceRow;
  let apagada: ServiceRow;
  let ajena: ServiceRow;
  let duena: UserRow;
  let admin = '';
  let tokenDuena = '';
  let cookie = '';
  let portal: Record<string, string>;

  const tokenDe = (u: UserRow): string => {
    const t = `${API_TOKEN_PREFIX}${randomToken(24)}`;
    insertApiToken({ user_id: u.id, name: 'p', token_hash: hashApiToken(t), prefix: t.slice(0, 12), expires_at: null });
    return t;
  };
  const crear = (p: ProjectRow, slug: string, dominio: string, resenasGoogle: boolean) =>
    createService(p.id, slug, slug, 'git', { repoUrl: 'https://github.com/a/b', branch: 'main', port: 3000, domains: [dominio, `www.${dominio}`], webhookSecret: 'x', resenasGoogle } as never);
  const pedir = async (method: 'GET' | 'PUT' | 'PATCH' | 'DELETE', url: string, headers: Record<string, string> = {}, payload?: object) => {
    const r = await app.inject({ method, url, headers, payload });
    return { status: r.statusCode, json: r.body ? (r.json() as any) : null, cabeceras: r.headers, body: r.body };
  };
  const base = () => `/api/portal/accounts/${wsA.id}/reviews`;
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  const deLaWeb = (host: string, mas = {}) => pedir('GET', '/.nubimio/resenas', { host, 'sec-fetch-site': 'same-origin', ...mas });

  beforeAll(async () => {
    initDb();
    setSetting('letsencryptEmail', 'ops@acme.es');
    setTraefikAcmeStateForTests({ status: 'ok', email: 'ops@acme.es', checkedAt: Date.now() });
    admin = tokenDe(createUser('admin@r.test', hashPassword('secreto123'), 'admin'));
    wsA = createWorkspaceRow('Bar');
    const wsB = createWorkspaceRow('Otra');
    duena = createUser('a@r.test', hashPassword('secreto123'), 'owner', wsA.id);
    tokenDuena = tokenDe(duena);
    const pA = createProject('Bar', 'bar', wsA.id);
    const pB = createProject('Otra', 'otra', wsB.id);
    negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', wsA.id, pA.id);
    negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', wsB.id, pB.id);
    web = crear(pA, 'web', 'bar.test', true);
    apagada = crear(pA, 'clinica', 'clinica.test', false);
    ajena = crear(pB, 'web', 'otra.test', true);
    app = buildApp();
    await app.ready();
    const origen = { 'sec-fetch-site': 'same-origin' };
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: origen, payload: { email: 'admin@r.test', password: 'secreto123' } });
    cookie = String([login.headers['set-cookie']].flat()[0]).split(';')[0];
    const k = await app.inject({ method: 'POST', url: '/api/portal-admin/keys', headers: { ...origen, cookie }, payload: { name: 'web' } });
    portal = { ...bearer(k.json().token ?? k.json().key), 'x-portal-user': duena.id };
  });
  afterAll(async () => {
    await app.close();
    closeDb();
  });

  it('sin la clave de Google no hay nada: ni ruta, ni datos, ni herramienta', async () => {
    guardarFicha(web.id, FICHA);
    expect(configuracionDeResenas()).toEqual({});
    expect((await deLaWeb('bar.test')).status).toBe(204);
    expect((await pedir('GET', base(), portal)).json.sites).toEqual([]);
    negocioRun('DELETE FROM resenas_google');
  });

  it('la clave se guarda cifrada con la sesión de un administrador y no se devuelve', async () => {
    const url = `/api/google-reviews/${web.id}/key`;
    const sesion = { cookie, 'sec-fetch-site': 'same-origin' };
    expect((await pedir('PUT', url, bearer(admin), { key: CLAVE })).status).toBe(403);
    expect((await pedir('GET', '/api/google-reviews', bearer(tokenDuena))).status).toBe(403);
    expect((await pedir('PUT', url, sesion, { key: 'otra' })).status).toBe(400);
    expect((await pedir('PUT', `/api/google-reviews/${apagada.id}/key`, sesion, { key: CLAVE })).status).toBe(404);
    const r = await pedir('PUT', url, sesion, { key: CLAVE });
    expect(r).toMatchObject({ status: 200, json: { usedToday: 0, dailyLimit: TOPE_DIARIO } });
    expect(r.json.sites.map((s: any) => [s.id, s.hasKey])).toEqual(expect.arrayContaining([[web.id, true], [ajena.id, false]]));
    expect(r.body).not.toContain(CLAVE);
    expect(JSON.stringify(negocioAll('SELECT * FROM resenas_google_claves'))).not.toContain(CLAVE);
    expect(JSON.stringify(listAudit({ limit: 50 }))).not.toContain(CLAVE);
  });

  it('el cliente elige su negocio pegando el enlace, solo en sus webs activadas', async () => {
    red({});
    const lista = await pedir('GET', base(), portal);
    expect(lista.json).toEqual({ sites: [{ id: web.id, name: 'web', domain: 'bar.test', listing: null }] });
    for (const id of [ajena.id, apagada.id, 'svc_nada']) {
      expect((await pedir('PUT', `${base()}/${id}`, portal, { link: LARGO, textsVersion: '2026-12-23' })).status, id).toBe(404);
      expect((await pedir('DELETE', `${base()}/${id}`, portal)).status, id).toBe(404);
    }
    expect((await pedir('PUT', `${base()}/${web.id}`, portal, { link: 'https://malo.test', textsVersion: '2026-12-23' })).json.code).toBe('link_invalid');
    expect((await pedir('PUT', `${base()}/${web.id}`, portal, { link: 'https://goo.gl/x', textsVersion: '2026-12-23' })).status).toBe(502);
    expect((await pedir('PUT', `${base()}/${web.id}`, portal, {})).status).toBe(400);
    // Sin la versión de los textos que ha leído, no hay prueba de lo que pidió.
    expect((await pedir('PUT', `${base()}/${web.id}`, portal, { link: LARGO })).status).toBe(400);
    expect(fichaDe(web.id)).toBeUndefined();
    expect(negocioAll('SELECT * FROM resenas_google_peticiones')).toEqual([]);
    const r = await pedir('PUT', `${base()}/${web.id}`, portal, { link: LARGO, textsVersion: '2026-12-23' });
    expect(r.json.listing.url).toContain(`query_place_id=${FICHA}`);
    expect(negocioAll('SELECT workspace_id, service_id, textos_version FROM resenas_google_peticiones')).toEqual([
      { workspace_id: base().split('/')[4], service_id: web.id, textos_version: '2026-12-23' },
    ]);
    // De lo que dice Google, solo se conserva el identificador.
    expect(Object.keys(fichaDe(web.id)!)).toEqual(['place_id', 'elegida_at']);
  });

  it('si la web no se puede rehacer, queda la ficha que tenía', async () => {
    const elegir = () => pedir('PUT', `${base()}/${web.id}`, portal, { link: LARGO, textsVersion: '2026-12-23' });
    const actual = fichaDe(web.id)!;
    ocupada.si = true;
    try {
      guardarFicha(web.id, 'ChIJN1t_tDeuEmsRUsoyG83frY4', 5);
      expect(await elegir()).toMatchObject({ status: 409, json: { code: 'web_ocupada' } });
      expect(fichaDe(web.id)).toEqual({ place_id: 'ChIJN1t_tDeuEmsRUsoyG83frY4', elegida_at: 5 });
      quitarFicha(web.id);
      expect((await elegir()).status).toBe(409);
      expect(fichaDe(web.id)).toBeUndefined();
    } finally {
      ocupada.si = false;
      guardarFicha(web.id, actual.place_id, actual.elegida_at);
    }
  });

  it('la web recibe su ficha y la clave, y nadie más', async () => {
    const r = await deLaWeb('www.bar.test');
    expect(r).toMatchObject({ status: 200, json: { placeId: FICHA, key: CLAVE } });
    expect(r.cabeceras['cache-control']).toBe('no-store');
    const antes = usosDeHoy();
    expect((await deLaWeb('otra.test')).status).toBe(204);
    expect((await deLaWeb('clinica.test')).status).toBe(204);
    expect((await deLaWeb('panel.test')).status).toBe(204);
    expect((await deLaWeb('bar.test', { 'sec-fetch-site': 'cross-site' })).status).toBe(204);
    expect(usosDeHoy()).toBe(antes);
  });

  it('una sola conexión no agota los usos del día', async () => {
    const estados: number[] = [];
    for (let i = 0; i < 25; i++) estados.push((await deLaWeb('bar.test')).status);
    expect(estados).toContain(429);
    expect(usosDeHoy()).toBeLessThanOrEqual(20);
  });

  it('nunca pasa del tope diario: después va solo el enlace, y al día siguiente vuelve', () => {
    const dia = Date.UTC(2027, 4, 10, 12);
    let conRecuadro = 0;
    for (let i = 0; i < TOPE_DIARIO + 30; i++) if (resenasParaLaWeb('bar.test', dia)!.key) conRecuadro++;
    expect(conRecuadro).toBe(TOPE_DIARIO);
    expect(resenasParaLaWeb('bar.test', dia)).toEqual({ url: expect.stringContaining(FICHA) });
    expect(usosDeHoy(dia)).toBe(TOPE_DIARIO);
    expect(listAlerts().filter((a) => a.type === 'resenas')).toHaveLength(1);
    expect(resenasParaLaWeb('bar.test', dia + 86_400_000)!.key).toBe(CLAVE);
    // Un mes entero al tope no llega a los usos de pago.
    expect(TOPE_DIARIO * 31).toBeLessThan(10_000);
  });

  it('Traefik lleva una ruta exacta de cada web con negocio elegido, sin las cookies de la web', () => {
    const c = configuracionDeResenas() as any;
    expect(Object.values(c.http.routers)).toEqual([
      expect.objectContaining({ rule: '(Host(`bar.test`) || Host(`www.bar.test`)) && Method(`GET`) && Path(`/.nubimio/resenas`)', entryPoints: ['websecure'] }),
    ]);
    expect(c.http.middlewares['skyway-resenas-limpia'].headers.customRequestHeaders).toEqual({ Cookie: '', Authorization: '' });
    const otra = { http: { routers: { a: {} }, services: { s: {} }, middlewares: { m: {} } } };
    const m = mezclarConfiguracion({}, { http: { routers: {}, services: {}, middlewares: {} } } as never, {}, undefined, undefined, otra as never, c) as any;
    expect(Object.keys(m.http.routers)).toEqual(expect.arrayContaining(['a', ...Object.keys(c.http.routers)]));
    expect(Object.keys(m.http.services)).toEqual(expect.arrayContaining(['s', 'skyway-resenas']));
  });

  it('las activa un administrador, y sin desplegar', async () => {
    const cambiar = (t: string, v: boolean) => pedir('PATCH', `/api/services/${apagada.id}`, bearer(t), { config: { resenasGoogle: v } });
    expect((await cambiar(tokenDuena, true)).status).toBe(403);
    const rev = (getService(apagada.id) as any).config_rev;
    expect((await cambiar(admin, true)).status).toBe(200);
    expect((getService(apagada.id) as any).config_rev).toBe(rev);
    // Guardar otra cosa desde la cuenta del cliente reenvía el mismo valor.
    expect((await cambiar(tokenDuena, true)).status).toBe(200);
    expect((await cambiar(admin, false)).status).toBe(200);
  });

  it('se quita al pedirlo y al eliminar la web', async () => {
    expect((await pedir('DELETE', `${base()}/${web.id}`, portal)).json.listing).toBeNull();
    expect(configuracionDeResenas()).toEqual({});
    guardarFicha(web.id, FICHA);
    quitarClave(web.id);
    expect(resenasParaLaWeb('bar.test')).toBeNull();
    guardarClave(web.id, CLAVE);
    deleteService(web.id);
    expect(claveDe(web.id)).toBeNull();
    expect(fichaDe(web.id)).toBeUndefined();
  });
});
