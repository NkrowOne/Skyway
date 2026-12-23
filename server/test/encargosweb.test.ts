/**
 * Encargos web: el recorrido de una web a medida, lo que cada paso exige y lo
 * que una clave `ske_` no puede hacer. Todo por las rutas reales.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { crearClaveAgentes } from '../src/agentesauth';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createUser, createWorkspaceRow, initDb, insertApiToken, insertPortalKey, negocioAll, negocioGet, negocioRun } from '../src/db';
import { textoConformidad } from '../src/conformidadweb';
import { getQuote } from '../src/quotes';
import { RESERVA_MS, encargosParaExportar } from '../src/encargosweb';
import { RUTAS_ENCARGOS } from '../src/encargoswebauth';
import { registrarMinutos } from '../src/minutostrabajo';
import { purgarPlazos } from '../src/plazos';
import { generatePortalKey } from '../src/portalauth';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
type Metodo = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
let app: FastifyInstance;
const registradas = new Set<string>();
let sesion: Record<string, string>;
let token: Record<string, string>;
let agente: Record<string, string>;
let portalKey = '';
let ws: WorkspaceRow;
let dueno: UserRow;
let otraWs: WorkspaceRow;
let otroDueno: UserRow;
let n = 0;

async function call(method: Metodo, url: string, headers: Record<string, string>, body?: unknown) {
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
  return { status: r.statusCode, json, headers: r.headers };
}

/** La petición tiene que salir bien; devuelve el encargo. */
async function ok(method: Metodo, url: string, headers: Record<string, string>, body?: unknown): Promise<Json> {
  const r = await call(method, url, headers, body);
  expect(r.status, `${method} ${url} ${JSON.stringify(r.json)}`).toBeLessThan(300);
  return r.json.encargo ?? r.json;
}

async function falla(code: string, method: Metodo, url: string, headers: Record<string, string>, body?: unknown): Promise<void> {
  const r = await call(method, url, headers, body);
  expect(r.json?.code, `${method} ${url} ${JSON.stringify(r.json)}`).toBe(code);
  expect(r.status).toBeGreaterThanOrEqual(400);
}

const comoCliente = (u: UserRow) => ({ authorization: `Bearer ${portalKey}`, 'x-portal-user': u.id });

function presupuesto(datos: { status?: string; pagado?: boolean } = {}): string {
  const id = `quo_${++n}`;
  negocioRun(
    `INSERT INTO quotes (id, number, status, customer_name, title, workspace_id, paid_at, created_at, updated_at)
     VALUES (?, ?, ?, 'Clínica Secreta SL', 'Web', ?, ?, ?, ?)`,
    id,
    `P-${n}`,
    datos.status ?? 'accepted',
    ws.id,
    datos.pagado === false ? null : Date.now(),
    Date.now(),
    Date.now(),
  );
  return id;
}

async function encargo(rasgos: string[] = [], quoteId = presupuesto()): Promise<string> {
  return (await ok('POST', '/api/encargos-web', sesion, { quoteId, titulo: 'Web PRUEBA', tipo: 'web', rasgos })).id;
}

const url = (id: string, resto = '') => `/api/encargos-web/${id}${resto}`;
const control = (id: string, c: string, superado = true, commit = A) =>
  call('POST', url(id, '/controles'), agente, { control: c, commit, superado });

/** Reserva y lleva el encargo hasta la revisión del commit A. */
async function hastaRevision(id: string): Promise<Record<string, string>> {
  const { reserva } = (await call('POST', url(id, '/reserva'), agente, { equipo: 'Equipo 1' })).json;
  const con = { ...agente, 'x-reserva': reserva };
  await ok('POST', url(id, '/etapa'), con, { a: 'construccion' });
  await ok('PATCH', url(id), con, { repositorio: 'NkrowOne/prueba', commit: A, urlPrueba: 'https://prueba.nubimio.test' });
  await ok('POST', url(id, '/etapa'), con, { a: 'revision' });
  return con;
}

async function hastaCliente(id: string): Promise<Record<string, string>> {
  const con = await hastaRevision(id);
  for (const c of ['pruebas', 'diseno', 'calidad']) expect((await control(id, c)).status).toBe(200);
  await ok('POST', url(id, '/etapa'), con, { a: 'cliente' });
  return con;
}

/** El de un presupuesto sin segundo pago, como los de estas pruebas. */
const TEXTO = () => textoConformidad(getQuote(presupuesto())!);
const conforme = (commit: string) => ({ commit, texto: TEXTO().huella, nombre: 'Ana Dueña' });
const cancelar = (id: string) => ok('POST', url(id, '/cancelar'), sesion, { motivo: 'Fin de la prueba' });

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  ws = createWorkspaceRow('Cuenta A', {});
  dueno = createUser('dueno@a.test', hashPassword('secreto123'), 'owner', ws.id);
  otraWs = createWorkspaceRow('Cuenta B', {});
  otroDueno = createUser('dueno@b.test', hashPassword('secreto123'), 'owner', otraWs.id);
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  app = buildApp();
  app.addHook('onRoute', (r) => {
    for (const m of Array.isArray(r.method) ? r.method : [r.method]) registradas.add(`${m} ${r.url}`);
  });
  await app.ready();
  const login = await call('POST', '/api/auth/login', SAME_ORIGIN, { email: admin.email, password: 'secreto123' });
  const set = login.headers['set-cookie'];
  sesion = { cookie: (Array.isArray(set) ? set[0] : String(set)).split(';')[0], ...SAME_ORIGIN };
  const sky = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(sky), prefix: sky.slice(0, 12), expires_at: null });
  token = { authorization: `Bearer ${sky}` };
  const clave = await ok('POST', '/api/encargos-web-admin/keys', sesion, {
    name: 'Agentes',
    permisos: ['construir', 'pruebas', 'diseno', 'calidad', 'ciberseguridad', 'legal', 'publicada'],
  });
  agente = { authorization: `Bearer ${clave.secret}` };
  await ok('PUT', '/api/encargos-web-admin/ajustes', sesion, { maxConstruccion: 50 });
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('clave de encargos', () => {
  it('todas las rutas de la lista existen', () => {
    for (const r of RUTAS_ENCARGOS) expect(registradas, r).toContain(r);
  });

  it('no abre nada más, tampoco con la cookie de un administrador', async () => {
    const id = await encargo();
    const cerradas: [Metodo, string][] = [
      ['GET', '/api/quotes'],
      ['GET', '/api/workspaces'],
      ['GET', '/api/services'],
      ['GET', `/api/portal/accounts/${ws.id}/encargos`],
      ['POST', '/api/encargos-web'],
      ['POST', url(id, '/cancelar')],
      ['POST', url(id, '/aprobacion')],
      ['DELETE', url(id, '/bloqueo')],
      ['GET', '/api/encargos-web-admin/resumen'],
      ['POST', '/api/encargos-web-admin/keys'],
    ];
    for (const [m, u] of cerradas) {
      const r = await call(m, u, { ...sesion, ...agente }, m === 'GET' ? undefined : {});
      expect(r.status, `${m} ${u}`).toBe(403);
      expect(r.json.code).toBe('encargos_route_forbidden');
    }
    await cancelar(id);
  });

  it('sin credencial, con otra o con una cuenta de cliente, no se entra', async () => {
    expect((await call('GET', '/api/encargos-web', {})).status).toBe(401);
    await falla('encargos_key_invalid', 'GET', '/api/encargos-web', { authorization: `Bearer ske_${'0'.repeat(48)}` });
    const cliente = `${API_TOKEN_PREFIX}${randomToken(24)}`;
    insertApiToken({ user_id: dueno.id, name: 'c', token_hash: hashApiToken(cliente), prefix: cliente.slice(0, 12), expires_at: null });
    expect((await call('GET', '/api/encargos-web', { authorization: `Bearer ${cliente}` })).status).toBe(403);
  });

  it('se crea solo con la sesión del navegador, se guarda con hash y respeta sus permisos', async () => {
    const datos = { name: 'Diseño', permisos: ['diseno'], dias: 1 };
    expect((await call('POST', '/api/encargos-web-admin/keys', token, datos)).status).toBe(403);
    await falla('validation', 'POST', '/api/encargos-web-admin/keys', sesion, { ...datos, dias: 366 });
    const { secret, key } = await ok('POST', '/api/encargos-web-admin/keys', sesion, datos);
    expect(JSON.stringify(negocioAll('SELECT * FROM encargos_web_keys'))).not.toContain(secret);
    expect(JSON.stringify((await call('GET', '/api/encargos-web-admin/keys', sesion)).json)).not.toContain(secret);
    const diseno = { authorization: `Bearer ${secret}` };
    const id = await encargo();
    await falla('sin_permiso', 'POST', url(id, '/reserva'), diseno, { equipo: 'X' });
    await hastaRevision(id);
    await falla('sin_permiso', 'POST', url(id, '/controles'), diseno, { control: 'legal', commit: A, superado: true });
    await ok('POST', url(id, '/controles'), diseno, { control: 'diseno', commit: A, superado: true });
    await ok('DELETE', `/api/encargos-web-admin/keys/${key.id}`, sesion);
    await falla('encargos_key_invalid', 'GET', '/api/encargos-web', diseno);
    await cancelar(id);
  });

  it('una clave caducada no entra', async () => {
    const { secret, key } = await ok('POST', '/api/encargos-web-admin/keys', sesion, { name: 'Corta', permisos: ['construir'], dias: 1 });
    negocioRun('UPDATE encargos_web_keys SET expires_at = ? WHERE id = ?', Date.now() - 1, key.id);
    await falla('encargos_key_invalid', 'GET', '/api/encargos-web', { authorization: `Bearer ${secret}` });
  });

  it('no ve al cliente, ni el presupuesto, ni quién dio cada «sí»', async () => {
    const id = await encargo();
    await hastaCliente(id);
    await ok('POST', `/api/portal/accounts/${ws.id}/encargos/${id}/conformidad`, comoCliente(dueno), conforme(A));
    await ok('POST', url(id, '/aprobacion'), sesion, { commit: A });
    const visto = JSON.stringify([(await call('GET', url(id), agente)).json, (await call('GET', '/api/encargos-web', agente)).json]);
    for (const dato of ['Clínica Secreta', 'P-', dueno.email, 'admin@test.local', ws.id]) expect(visto).not.toContain(dato);
    const admin = await ok('GET', url(id), sesion);
    expect(admin.presupuesto.cliente).toBe('Clínica Secreta SL');
    expect(admin.conformidadDe).toMatchObject({ commit: A, persona: dueno.email });
    expect(admin.aprobacionDe.persona).toBe('admin@test.local');
    await cancelar(id);
  });
});

describe('recorrido', () => {
  it('uno por presupuesto, y solo con el presupuesto aceptado', async () => {
    await falla('quote_not_accepted', 'POST', '/api/encargos-web', sesion, { quoteId: presupuesto({ status: 'sent' }), titulo: 'X', tipo: 'web', rasgos: [] });
    await falla('quote_not_found', 'POST', '/api/encargos-web', sesion, { quoteId: 'quo_no', titulo: 'X', tipo: 'web', rasgos: [] });
    const q = presupuesto();
    const id = await encargo([], q);
    await falla('ya_existe', 'POST', '/api/encargos-web', sesion, { quoteId: q, titulo: 'X', tipo: 'web', rasgos: [] });
    await cancelar(id);
  });

  it('sin cobro no hay construcción, ni para la administración', async () => {
    const id = await encargo([], presupuesto({ pagado: false }));
    await falla('sin_cobro', 'POST', url(id, '/etapa'), sesion, { a: 'construccion' });
    await cancelar(id);
  });

  it('de la ficha a la entrega, con cada puerta en su sitio', async () => {
    const id = await encargo();
    await falla('paso_no_valido', 'POST', url(id, '/etapa'), sesion, { a: 'publicacion' });
    await falla('sin_reserva', 'POST', url(id, '/etapa'), agente, { a: 'construccion' });
    const con = await hastaRevision(id);
    // Repetir un paso ya dado no hace nada.
    const eventos = (await ok('GET', url(id), sesion)).eventos.length;
    expect((await ok('POST', url(id, '/etapa'), con, { a: 'revision' })).etapa).toBe('revision');
    expect((await ok('GET', url(id), sesion)).eventos.length).toBe(eventos);

    await falla('faltan_controles', 'POST', url(id, '/etapa'), con, { a: 'cliente' });
    await falla('otra_version', 'POST', url(id, '/controles'), agente, { control: 'pruebas', commit: B, superado: true });
    await falla('version_cerrada', 'PATCH', url(id), con, { commit: B });
    await falla('version_cerrada', 'PATCH', url(id), con, { urlPrueba: 'https://otra.nubimio.test' });
    for (const c of ['pruebas', 'diseno', 'calidad']) await control(id, c);
    await ok('POST', url(id, '/etapa'), con, { a: 'cliente' });

    // Lo que abre el cliente es lo revisado: la dirección tampoco cambia, ni desde la administración.
    await falla('version_cerrada', 'PATCH', url(id), con, { urlPrueba: 'https://otra.nubimio.test' });
    await falla('version_cerrada', 'PATCH', url(id), sesion, { urlPrueba: 'https://otra.nubimio.test' });

    // Los dos «sí» son distintos: con uno solo no se publica.
    await ok('POST', url(id, '/aprobacion'), sesion, { commit: A });
    await falla('sin_conformidad', 'POST', url(id, '/etapa'), con, { a: 'publicacion' });
    expect((await ok('GET', url(id), agente)).publicable).toBe(false);
    await ok('POST', `/api/portal/accounts/${ws.id}/encargos/${id}/conformidad`, comoCliente(dueno), conforme(A));
    expect((await ok('GET', url(id), agente)).publicable).toBe(true);
    await ok('POST', url(id, '/etapa'), con, { a: 'publicacion' });

    await falla('faltan_controles', 'POST', url(id, '/etapa'), con, { a: 'entregado' });
    await control(id, 'publicada');
    const fin = await ok('POST', url(id, '/etapa'), con, { a: 'entregado' });
    expect(fin).toMatchObject({ etapa: 'entregado', equipo: null });
    expect(fin.entregado).toBeGreaterThan(0);
    await falla('cerrado', 'POST', url(id, '/reserva'), agente, { equipo: 'Otro' });

    const resumen = await ok('GET', '/api/encargos-web-admin/resumen', sesion);
    expect(resumen.porEtapa.entregado).toBe(1);
    expect(resumen.entregados).toEqual([expect.objectContaining({ tipo: 'web', cantidad: 1, aLaPrimera: 1, diasDesdeElCobro: 0 })]);
  });

  it('la aprobación exige la sesión del navegador: un token no aprueba', async () => {
    const id = await encargo();
    await hastaCliente(id);
    expect((await call('POST', url(id, '/aprobacion'), token, { commit: A })).status).toBe(403);
    await falla('otra_version', 'POST', url(id, '/aprobacion'), sesion, { commit: B });
    await cancelar(id);
  });

  it('con datos personales, también Ciberseguridad y Legal; un agente no puede quitar el rasgo', async () => {
    const id = await encargo(['datos_personales']);
    const con = await hastaRevision(id);
    expect((await ok('PATCH', url(id), con, { rasgos: ['ia'] })).rasgos).toEqual(['datos_personales', 'ia']);
    for (const c of ['pruebas', 'diseno', 'calidad']) await control(id, c);
    expect((await ok('GET', url(id), agente)).controlesPendientes).toEqual(['ciberseguridad', 'legal']);
    await falla('faltan_controles', 'POST', url(id, '/etapa'), con, { a: 'cliente' });
    await cancelar(id);
  });

  it('sale en «Pendiente» entre la conformidad del cliente y la aprobación', async () => {
    const id = await encargo();
    await hastaCliente(id);
    const pendiente = async () => (await ok('GET', '/api/pendientes', sesion)).pendientes.find((p: Json) => p.enlace === `/custom-webs?id=${id}`);
    expect(await pendiente()).toBeUndefined();
    await ok('POST', `/api/portal/accounts/${ws.id}/encargos/${id}/conformidad`, comoCliente(dueno), conforme(A));
    expect(await pendiente()).toMatchObject({ tipo: 'encargo_por_aprobar', gravedad: 'atencion', cuenta: { id: ws.id, nombre: 'Cuenta A' } });
    await ok('POST', url(id, '/aprobacion'), sesion, { commit: A });
    expect(await pendiente()).toBeUndefined();
    await cancelar(id);
  });

  it('una versión nueva vuelve a pasar todos los controles y los dos «sí»', async () => {
    const id = await encargo();
    const con = await hastaCliente(id);
    await ok('POST', `/api/portal/accounts/${ws.id}/encargos/${id}/conformidad`, comoCliente(dueno), conforme(A));
    await ok('POST', url(id, '/aprobacion'), sesion, { commit: A });
    await ok('POST', url(id, '/etapa'), con, { a: 'construccion', motivo: 'Cambio pedido' });
    await ok('PATCH', url(id), con, { commit: B });
    await ok('POST', url(id, '/etapa'), con, { a: 'revision' });
    expect(await ok('GET', url(id), agente)).toMatchObject({ conformidad: false, aprobacion: false, devoluciones: 1, controlesPendientes: ['pruebas', 'diseno', 'calidad'] });
    await cancelar(id);
  });
});

describe('fallos, reserva y límite', () => {
  it('un control no superado devuelve a construcción; tres seguidos bloquean y avisan', async () => {
    const id = await encargo();
    const con = await hastaRevision(id);
    // En construcción, una prueba que falla no cuenta.
    await control(id, 'pruebas', false);
    expect((await ok('GET', url(id), agente)).etapa).toBe('construccion');
    await control(id, 'pruebas', false);
    for (let i = 0; i < 2; i++) {
      expect((await ok('GET', url(id), agente)).bloqueo).toBeNull();
      await ok('POST', url(id, '/etapa'), con, { a: 'revision' });
      await control(id, 'pruebas', false);
    }
    expect((await ok('GET', url(id), agente)).bloqueo).toContain('3 controles');
    await falla('bloqueado', 'POST', url(id, '/etapa'), con, { a: 'revision' });
    expect(negocioGet("SELECT 1 FROM alerts WHERE type = 'encargo_web_bloqueado'")).toBeTruthy();
    await ok('DELETE', url(id, '/bloqueo'), sesion);
    await ok('POST', url(id, '/etapa'), con, { a: 'revision' });
    await cancelar(id);
  });

  it('quien construye no anota su revisión: ni con su reserva, ni con el nombre de un equipo que la haya tenido', async () => {
    const id = await encargo();
    const con = await hastaRevision(id);
    const revisar = (c: string, cabeceras: Record<string, string>, equipo?: string) =>
      call('POST', url(id, '/controles'), cabeceras, { control: c, commit: A, superado: true, ...(equipo ? { equipo } : {}) });
    for (const c of ['diseno', 'calidad', 'ciberseguridad', 'legal']) {
      expect((await revisar(c, con)).json.code, c).toBe('revision_propia');
      expect((await revisar(c, agente, ' equipo  1')).json.code, c).toBe('revision_propia');
    }
    // Sus pruebas sí las anota.
    expect((await revisar('pruebas', con)).status).toBe(200);
    // Soltarlo no lo convierte en otro equipo, tampoco si después lo ha llevado alguien más.
    await ok('DELETE', url(id, '/reserva'), con);
    await call('POST', url(id, '/reserva'), agente, { equipo: 'Equipo 2' });
    expect((await revisar('diseno', agente, 'Equipo 1')).json.code).toBe('revision_propia');
    expect((await revisar('diseno', agente, 'Diseño')).status).toBe(200);
    // En el historial consta quién la ha hecho.
    expect(negocioGet<{ actor: string }>("SELECT actor FROM encargos_web_controles WHERE encargo_id = ? AND control = 'diseno'", id)!.actor).toBe('encargos:Agentes · Diseño');
    await cancelar(id);
  });

  it('con la clave de los agentes hay que decir quién revisa y, en Ciberseguridad y Legal, dónde está el veredicto', async () => {
    const id = await encargo(['datos_personales']);
    const { 'x-reserva': reserva } = await hastaRevision(id);
    const ska = { authorization: `Bearer ${crearClaveAgentes({ name: 'PRUEBA', projectId: null, dominio: null, createdBy: null }).secret}` };
    const revisar = (c: string, extra: object = {}, cabeceras: object = {}) =>
      call('POST', url(id, '/controles'), { ...ska, ...cabeceras }, { control: c, commit: A, superado: true, ...extra });
    expect((await revisar('diseno')).json.code).toBe('falta_equipo');
    expect((await revisar('diseno', { equipo: 'Equipo 1' })).json.code).toBe('revision_propia');
    for (const c of ['pruebas', 'diseno', 'calidad']) expect((await revisar(c, { equipo: 'Calidad' })).status, c).toBe(200);
    for (const c of ['ciberseguridad', 'legal']) {
      const sin = await revisar(c, { equipo: 'Otro' });
      expect([sin.status, sin.json.code], c).toEqual([400, 'falta_nota']);
      const nota = `seguridad/webs/${c}.md, fila 4`;
      // Quien construye lleva siempre su reserva: con ella no se da por revisado.
      expect((await revisar(c, { equipo: 'Otro', nota }, { 'x-reserva': reserva })).json.code, c).toBe('revision_propia');
      expect((await revisar(c, { equipo: 'Otro', nota })).status, c).toBe(200);
      // Quien aprueba lo lee en la ficha.
      expect((await ok('GET', url(id), sesion)).controles).toContainEqual(expect.objectContaining({ control: c, nota, actor: 'agentes:PRUEBA · Otro' }));
    }
    // Aprobar, cancelar, desbloquear y dar la conformidad siguen cerrados.
    for (const [m, u] of [
      ['POST', url(id, '/aprobacion')],
      ['POST', url(id, '/cancelar')],
      ['DELETE', url(id, '/bloqueo')],
      ['POST', `/api/portal/accounts/${ws.id}/encargos/${id}/conformidad`],
    ] as const) {
      const r = await call(m, u, { ...sesion, ...ska }, {});
      expect([r.status, r.json.code], u).toEqual([403, 'agentes_route_forbidden']);
    }
    await cancelar(id);
  });

  it('la reserva es de quien tiene el secreto, se renueva y caduca', async () => {
    const id = await encargo();
    const { reserva } = (await call('POST', url(id, '/reserva'), agente, { equipo: 'Uno' })).json;
    await falla('reservado', 'POST', url(id, '/reserva'), agente, { equipo: 'Dos' });
    const renovada = await call('POST', url(id, '/reserva'), { ...agente, 'x-reserva': reserva }, { equipo: 'Uno' });
    expect(renovada.status).toBe(200);
    expect(renovada.json.reserva).toBeUndefined();
    negocioRun('UPDATE encargos_web SET reserva_hasta = ? WHERE id = ?', Date.now() - 1, id);
    await falla('sin_reserva', 'POST', url(id, '/etapa'), { ...agente, 'x-reserva': reserva }, { a: 'construccion' });
    const otra = (await call('POST', url(id, '/reserva'), agente, { equipo: 'Dos' })).json;
    expect(otra.encargo.equipo).toBe('Dos');
    expect(otra.encargo.reservadoHasta).toBeGreaterThan(Date.now() + RESERVA_MS - 60_000);
    await falla('sin_reserva', 'DELETE', url(id, '/reserva'), { ...agente, 'x-reserva': reserva });
    expect((await ok('DELETE', url(id, '/reserva'), sesion)).equipo).toBeNull();
    await cancelar(id);
  });

  it('no se empiezan más encargos de los que marca el límite', async () => {
    await ok('PUT', '/api/encargos-web-admin/ajustes', sesion, { maxConstruccion: 1 });
    const [uno, dos] = [await encargo(), await encargo()];
    await ok('POST', url(uno, '/etapa'), sesion, { a: 'construccion' });
    await falla('limite_construccion', 'POST', url(dos, '/etapa'), sesion, { a: 'construccion' });
    await cancelar(uno);
    await ok('POST', url(dos, '/etapa'), sesion, { a: 'construccion' });
    await cancelar(dos);
    await ok('PUT', '/api/encargos-web-admin/ajustes', sesion, { maxConstruccion: 50 });
  });

  it('valida lo que recibe', async () => {
    const id = await encargo();
    for (const mal of [{ commit: 'abc' }, { urlPrueba: 'javascript:alert(1)' }, { urlPrueba: 'http://x.test' }, { repositorio: 'sin-barra' }, { otro: 1 }]) {
      await falla('validation', 'PATCH', url(id), sesion, mal);
    }
    const roto = await app.inject({ method: 'PATCH', url: url(id), headers: { ...sesion, 'content-type': 'application/json' }, payload: '{' });
    expect(roto.statusCode).toBe(400);
    await falla('not_found', 'GET', url('enc_no'), agente);
    await cancelar(id);
  });
});

describe('área de clientes', () => {
  it('el propietario ve lo suyo, sin nada interno, y solo él da su conformidad', async () => {
    const id = await encargo();
    const lista = async (u: UserRow, w: WorkspaceRow) => (await call('GET', `/api/portal/accounts/${w.id}/encargos`, comoCliente(u))).json.encargos as Json[];
    expect((await lista(dueno, ws)).find((e) => e.id === id)).toMatchObject({ estado: 'preparacion', urlPrueba: null, version: null });
    await falla('paso_no_valido', 'POST', `/api/portal/accounts/${ws.id}/encargos/${id}/conformidad`, comoCliente(dueno), conforme(A));
    await hastaCliente(id);
    const visto = (await lista(dueno, ws)).find((e) => e.id === id);
    expect(visto).toMatchObject({ estado: 'para_ti', urlPrueba: 'https://prueba.nubimio.test', version: A, conformidad: null });
    expect(Object.keys(visto).sort()).toEqual(['conformidad', 'entregado', 'estado', 'id', 'texto', 'tipo', 'titulo', 'urlPrueba', 'version']);

    // Otra cuenta: ni lo ve ni puede aceptarlo.
    expect(await lista(otroDueno, otraWs)).toEqual([]);
    await falla('not_found', 'POST', `/api/portal/accounts/${otraWs.id}/encargos/${id}/conformidad`, comoCliente(otroDueno), conforme(A));
    expect((await call('POST', `/api/portal/accounts/${ws.id}/encargos/${id}/conformidad`, comoCliente(otroDueno), conforme(A))).status).toBe(403);

    expect(visto.texto).toEqual(TEXTO());
    await falla('otro_texto', 'POST', `/api/portal/accounts/${ws.id}/encargos/${id}/conformidad`, comoCliente(dueno), { ...conforme(A), texto: 'f'.repeat(64) });
    await falla('otra_version', 'POST', `/api/portal/accounts/${ws.id}/encargos/${id}/conformidad`, comoCliente(dueno), conforme(B));
    await ok('POST', `/api/portal/accounts/${ws.id}/encargos/${id}/conformidad`, comoCliente(dueno), conforme(A));
    expect((await lista(dueno, ws)).find((e) => e.id === id).conformidad).toBeGreaterThan(0);

    // La prueba: quién, qué versión, qué texto y qué presupuesto. Repetirla no la cambia.
    const q = negocioGet<{ id: string; number: string }>('SELECT q.id, q.number FROM quotes q JOIN encargos_web e ON e.quote_id = q.id WHERE e.id = ?', id)!;
    await ok('POST', `/api/portal/accounts/${ws.id}/encargos/${id}/conformidad`, comoCliente(dueno), { ...conforme(A), nombre: 'Otra persona' });
    const pruebas = (await call('GET', `/api/workspaces/${ws.id}/legal`, sesion)).json.aceptaciones.filter((x: Json) => x.quoteId === q.id);
    expect(pruebas).toHaveLength(1);
    expect(pruebas[0]).toMatchObject({
      documento: 'conformidad_web',
      version: `${q.number} · ${A}`,
      url: 'https://prueba.nubimio.test',
      nombre: `Ana Dueña <${dueno.email}>`,
      huella: TEXTO().huella,
      presupuesto: { numero: q.number, cliente: 'Clínica Secreta SL', titulo: 'Web' },
    });
    expect(negocioGet<{ texto: string }>('SELECT texto FROM textos_legales WHERE huella = ?', TEXTO().huella)!.texto).toBe(`${TEXTO().contenido}\n${TEXTO().nota}`);
    await cancelar(id);
    expect((await lista(dueno, ws)).find((e) => e.id === id)).toBeUndefined();
  });
});

describe('texto de la conformidad', () => {
  it('con un segundo pago pendiente lo avisa en otra línea, y es otra huella', () => {
    const q = presupuesto();
    const sin = textoConformidad(getQuote(q)!);
    expect(sin.nota.split('\n')).toHaveLength(1);
    const linea = { id: 'l1', label: 'Web', qty: 1, unitCents: 50000, taxable: true, period: 'once' };
    negocioRun('UPDATE quotes SET deposit_pct = 50, lines = ? WHERE id = ?', JSON.stringify([linea]), q);
    const con = textoConformidad(getQuote(q)!);
    expect(con.nota).toBe(`${sin.nota}\nAl publicar la web se emitirá la factura del segundo pago, según tu presupuesto.`);
    expect(con.contenido).toBe(sin.contenido);
    expect(con.huella).not.toBe(sin.huella);
    // Con pago único no hay segundo pago, aunque el presupuesto tenga líneas.
    negocioRun('UPDATE quotes SET deposit_pct = 100 WHERE id = ?', q);
    expect(textoConformidad(getQuote(q)!)).toEqual(sin);
  });
});

describe('copia de los datos de la cuenta', () => {
  it('lleva todos los encargos: los cancelados y más de los que caben en una lista', async () => {
    const antes = encargosParaExportar(otraWs.id).length;
    for (let i = 0; i < 52; i++) {
      const q = presupuesto();
      negocioRun('UPDATE quotes SET workspace_id = ? WHERE id = ?', otraWs.id, q);
      const id = await encargo([], q);
      if (i === 0) await cancelar(id);
    }
    const todos = encargosParaExportar(otraWs.id) as { etapa: string }[];
    expect(todos.length).toBe(antes + 52);
    expect(todos.some((e) => e.etapa === 'cancelado')).toBe(true);
  });
});

describe('minutos y plazos', () => {
  it('repetir la referencia no suma dos veces', async () => {
    const id = await encargo();
    const m = { referencia: 'sesion-1', quien: 'agente', minutos: 30 };
    expect((await call('POST', url(id, '/minutos'), agente, m)).json).toEqual({ anotado: true });
    expect((await call('POST', url(id, '/minutos'), agente, m)).json).toEqual({ anotado: false });
    await ok('POST', url(id, '/minutos'), sesion, { referencia: 'revision', quien: 'persona', minutos: 5 });
    expect((await ok('GET', url(id), agente)).minutos).toEqual({ agente: 30, persona: 5 });
    expect(negocioGet('SELECT workspace_id FROM minutos_trabajo WHERE encargo_id = ?', id)).toEqual({ workspace_id: ws.id });
    await cancelar(id);
  });

  it('los minutos de soporte, sin encargo, usan la misma tabla', () => {
    const t = Date.now();
    negocioRun("INSERT INTO requests (id, kind, source, name, email, message, created_at, updated_at) VALUES ('req_1', 'support', 'portal', 'Ana', 'a@b.test', 'Duda', ?, ?)", t, t);
    const m = { workspaceId: ws.id, requestId: 'req_1', concepto: 'soporte', quien: 'agente', minutos: 10, referencia: 'r1', actor: 'prueba' } as const;
    expect(registrarMinutos(m)).toBe(true);
    expect(registrarMinutos(m)).toBe(false);
  });

  it('la purga borra el historial de los cerrados y conserva el de los abiertos', async () => {
    const [cerrado, abierto] = [await encargo(), await encargo()];
    await cancelar(cerrado);
    const cuenta = (id: string) => negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM encargos_web_eventos WHERE encargo_id = ?', id)!.n;
    expect(cuenta(cerrado)).toBeGreaterThan(0);
    const dentroDe13Meses = Date.now() + 396 * 86_400_000;
    purgarPlazos(dentroDe13Meses);
    expect(cuenta(cerrado)).toBe(0);
    expect(cuenta(abierto)).toBeGreaterThan(0);
    expect(negocioGet('SELECT 1 FROM minutos_trabajo LIMIT 1')).toBeTruthy();
    purgarPlazos(Date.now() + 800 * 86_400_000);
    expect(negocioGet('SELECT 1 FROM minutos_trabajo LIMIT 1')).toBeUndefined();
  });

  it('demasiadas peticiones en un minuto: 429 con espera', async () => {
    let r = await call('GET', '/api/encargos-web', agente);
    for (let i = 0; i < 601 && r.status === 200; i++) r = await call('GET', '/api/encargos-web', agente);
    expect(r.status).toBe(429);
    expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
  });
});
