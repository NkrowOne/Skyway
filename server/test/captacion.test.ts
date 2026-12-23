/**
 * Captación: oportunidades y bajas de la herramienta de prospección, con su
 * clave `skc_` de lista cerrada. Lo que una clave robada NO puede hacer se
 * comprueba con rutas reales: leer cuentas o facturas, crear credenciales,
 * borrar o listar bajas y pasar por una persona.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { RUTAS_CAPTACION, hashCaptacion, reiniciarLimiteCaptacion } from '../src/captacionauth';
import { closeDb, countCaptacionBajas, createUser, getSetting, initDb, insertApiToken, insertCaptacionKey, listAudit, listCaptacionKeys, marcarCaptacionRespondio, negocioGet, negocioRun } from '../src/db';
import { purgarPlazos } from '../src/plazos';
import { createHash } from 'crypto';
import { huellaBaja, normalizarDominio, olvidarSecretoBajas } from '../src/captacionbajas';
import type { UserRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
type Metodo = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
const registradas = new Set<string>();
let admin: UserRow;
let adminCookie = '';
let skyToken = '';
let clave = '';
let claveId = '';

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

const conSesion = (cookie: string) => ({ cookie, ...SAME_ORIGIN });
const conClave = (k = clave) => ({ authorization: `Bearer ${k}` });

const ficha = (nombre: string, extra: Record<string, unknown> = {}) => ({
  idFuente: `osm:node/${nombre.length}${nombre.charCodeAt(0)}`,
  nombre,
  estado: 'nueva',
  datos: { nombre, sector: 'restaurant', correo: 'hola@ejemplo.es', ...extra },
});

beforeAll(async () => {
  initDb();
  admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  createUser('duena@test.local', hashPassword('secreto123'), 'owner');
  app = buildApp();
  app.addHook('onRoute', (r) => {
    for (const m of Array.isArray(r.method) ? r.method : [r.method]) registradas.add(`${m} ${r.url}`);
  });
  await app.ready();
  const login = await call('POST', '/api/auth/login', SAME_ORIGIN, { email: admin.email, password: 'secreto123' });
  expect(login.status).toBe(200);
  const set = login.headers['set-cookie'];
  adminCookie = (Array.isArray(set) ? set[0] : String(set)).split(';')[0];
  skyToken = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(skyToken), prefix: skyToken.slice(0, 12), expires_at: null });
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('claves de captación', () => {
  it('solo se crean con la sesión del navegador de un administrador', async () => {
    expect((await call('POST', '/api/captacion-admin/keys', { authorization: `Bearer ${skyToken}` }, { name: 'X' })).status).toBe(403);
    expect((await call('GET', '/api/captacion-admin/keys', {})).status).toBe(401);
    expect(listCaptacionKeys()).toEqual([]);
  });

  it('caducan siempre, como mucho en 365 días, y el secreto sale una vez', async () => {
    expect((await call('POST', '/api/captacion-admin/keys', conSesion(adminCookie), { name: 'Larga', dias: 400 })).status).toBe(400);
    const r = await call('POST', '/api/captacion-admin/keys', conSesion(adminCookie), { name: 'Prospección' });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.secret).toMatch(/^skc_[0-9a-f]{48}$/);
    expect(r.headers['cache-control']).toBe('no-store');
    const dias = (r.json.key.expiresAt - Date.now()) / 86_400_000;
    expect(dias).toBeGreaterThan(89);
    expect(dias).toBeLessThanOrEqual(90);
    clave = r.json.secret;
    claveId = r.json.key.id;
    const guardada = listCaptacionKeys()[0];
    expect(guardada.key_hash).not.toContain(clave);
    expect(JSON.stringify((await call('GET', '/api/captacion-admin/keys', conSesion(adminCookie))).json)).not.toContain(clave);
  });

  it('la lista cerrada solo nombra rutas que existen', () => {
    for (const ruta of RUTAS_CAPTACION) expect(registradas.has(ruta), ruta).toBe(true);
  });

  it('no abre nada fuera de la lista ni cuenta como persona', async () => {
    for (const [m, url] of [
      ['GET', '/api/workspaces'],
      ['GET', '/api/accounting/invoices'],
      ['GET', '/api/billing/profile'],
      ['GET', '/api/projects'],
      ['POST', '/api/tokens'],
      ['GET', '/api/captacion-admin/keys'],
      ['POST', '/api/captacion-admin/keys'],
      ['DELETE', `/api/captacion-admin/keys/${claveId}`],
      ['GET', '/api/auth/me'],
    ] as [Metodo, string][]) {
      const r = await call(m, url, conClave(), m === 'POST' ? {} : undefined);
      expect(r.status, `${m} ${url}`).toBe(403);
      expect(r.json.code).toBe('captacion_route_forbidden');
    }
    // Con la clave, la cookie de un administrador no cuenta: sigue siendo la clave.
    const mixta = await call('GET', '/api/workspaces', { ...conClave(), ...conSesion(adminCookie) });
    expect(mixta.status).toBe(403);
  });

  it('una clave inventada, revocada o caducada no entra', async () => {
    const r = await call('GET', '/api/captacion/oportunidades', conClave(`skc_${'0'.repeat(48)}`));
    expect(r.status).toBe(401);
    expect(r.json.code).toBe('captacion_key_invalid');
    const vieja = `skc_${randomToken(24)}`;
    insertCaptacionKey({ name: 'Vieja', key_hash: hashCaptacion(vieja), prefix: vieja.slice(0, 12), created_by: null, expires_at: Date.now() - 1000 });
    expect((await call('GET', '/api/captacion/oportunidades', conClave(vieja))).status).toBe(401);
  });
});

describe('oportunidades', () => {
  it('se crean, se actualizan y se listan con la clave, y queda en la auditoría', async () => {
    reiniciarLimiteCaptacion();
    const a = await call('PUT', '/api/captacion/oportunidades/beer-66', conClave(), ficha('Beer 66'));
    expect(a.status, JSON.stringify(a.json)).toBe(201);
    expect(a.json).toMatchObject({ creada: true, oportunidad: { slug: 'beer-66', estado: 'nueva', noContactar: false } });
    const b = await call('PUT', '/api/captacion/oportunidades/beer-66', conClave(), { ...ficha('Beer 66'), estado: 'maqueta' });
    expect(b.status).toBe(200);
    expect(b.json.creada).toBe(false);
    await call('PUT', '/api/captacion/oportunidades/asador', conClave(), ficha('Asador'));
    const lista = await call('GET', '/api/captacion/oportunidades', conClave());
    expect(lista.json.oportunidades.map((o: Json) => o.slug)).toEqual(['beer-66', 'asador']);
    expect(lista.json.oportunidades[0].datos.sector).toBe('restaurant');
    const filtrada = await call('GET', '/api/captacion/oportunidades?estado=maqueta', conClave());
    expect(filtrada.json.oportunidades).toHaveLength(1);
    expect((await call('GET', '/api/captacion/oportunidades/nada', conClave())).status).toBe(404);
    const anotada = listAudit({ limit: 50 }).find((e) => e.action === 'captacion_oportunidad_estado');
    expect(anotada?.actor).toBe('captación:Prospección');
  });

  it('valida el slug, el estado, el tamaño y que el negocio no esté dos veces', async () => {
    expect((await call('PUT', '/api/captacion/oportunidades/Mal_Slug', conClave(), ficha('X'))).status).toBe(400);
    expect((await call('PUT', '/api/captacion/oportunidades/x', conClave(), { ...ficha('X'), estado: 'inventado' })).status).toBe(400);
    const grande = await call('PUT', '/api/captacion/oportunidades/grande', conClave(), ficha('Grande', { relleno: 'a'.repeat(300_000) }));
    expect(grande.status).toBe(413);
    const dup = await call('PUT', '/api/captacion/oportunidades/beer-66-bis', conClave(), ficha('Beer 66'));
    expect(dup.status).toBe(409);
    expect(dup.json.code).toBe('id_fuente_duplicado');
  });

  it('una copia antigua no borra lo que otra persona ha guardado después', async () => {
    const url = '/api/captacion/oportunidades/copia-antigua';
    const base = { ...ficha('Copia antigua'), idFuente: 'osm:node/copia', estado: 'maqueta' };
    // Se crea con `null`: si alguien la creó antes, no se pisa.
    const creada = await call('PUT', url, conClave(), { ...base, version: null });
    expect(creada.status, JSON.stringify(creada.json)).toBe(201);
    expect((await call('PUT', url, conClave(), { ...base, version: null })).json.code).toBe('ficha_cambiada');

    const leida = (await call('GET', url, conClave())).json.oportunidad.version;
    expect(leida).toBe(creada.json.oportunidad.version);
    // Otra persona apunta que el envío ha empezado, sin cambiar el estado.
    const nota = { ...base, datos: { ...base.datos, notas: ['Envío iniciado'] } };
    const otra = await call('PUT', url, conClave(), { ...nota, version: leida });
    expect(otra.status).toBe(200);
    const vieja = await call('PUT', url, conClave(), { ...base, version: leida });
    expect(vieja.status).toBe(409);
    expect(vieja.json.code).toBe('ficha_cambiada');
    expect((await call('GET', url, conClave())).json.oportunidad.datos.notas).toEqual(['Envío iniciado']);

    // Apuntar que respondió no cambia la ficha: quien la tenía abierta puede guardar.
    marcarCaptacionRespondio('copia-antigua', Date.now());
    expect((await call('PUT', url, conClave(), { ...base, version: otra.json.oportunidad.version })).status).toBe(200);
    // Una herramienta anterior, sin `version`, sigue funcionando.
    expect((await call('PUT', url, conClave(), nota)).status).toBe(200);
  });

  it('un negocio que ya ha recibido su propuesta no vuelve a una fase anterior', async () => {
    const url = '/api/captacion/oportunidades/ya-escrito';
    const pasar = (estado: string) => call('PUT', url, conClave(), { ...ficha('Ya escrito'), idFuente: 'osm:node/ya-escrito', estado });
    for (const estado of ['nueva', 'maqueta', 'nueva', 'maqueta', 'presentada']) expect((await pasar(estado)).status, estado).toBeLessThan(300);
    for (const estado of ['nueva', 'maqueta']) {
      const r = await pasar(estado);
      expect(r.status, estado).toBe(409);
      expect(r.json.code).toBe('ya_presentada');
    }
    // Tampoco pasando antes por un cierre: ya se le ha escrito.
    expect((await pasar('rechazada')).status).toBe(200);
    expect((await pasar('maqueta')).json.code).toBe('ya_presentada');
    expect((await pasar('aceptada')).status).toBe(200);
    expect((await pasar('presentada')).json.code).toBe('ya_presentada');
    expect((await call('GET', url, conClave())).json.oportunidad.estado).toBe('aceptada');
    negocioRun("DELETE FROM captacion_oportunidades WHERE slug IN ('ya-escrito', 'copia-antigua')");
  });

  it('un administrador con sesión también las ve', async () => {
    expect((await call('GET', '/api/captacion/oportunidades', conSesion(adminCookie))).status).toBe(200);
    expect((await call('GET', '/api/captacion/oportunidades', {})).status).toBe(401);
  });
});

describe('bajas', () => {
  it('guardan solo la huella, marcan la oportunidad y no tienen vuelta atrás', async () => {
    const r = await call('POST', '/api/captacion/bajas', conClave(), {
      slug: 'beer-66',
      correos: ['  Hola@Ejemplo.es '],
      dominios: ['https://www.ejemplo.es/contacto'],
      motivo: 'Respondió al correo',
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.registradas).toBe(3);
    expect(countCaptacionBajas()).toBe(2);
    // Repetirla no duplica nada.
    expect((await call('POST', '/api/captacion/bajas', conClave(), { correos: ['hola@ejemplo.es'] })).json.registradas).toBe(0);

    const o = await call('GET', '/api/captacion/oportunidades/beer-66', conClave());
    expect(o.json.oportunidad).toMatchObject({ noContactar: true, estado: 'descartada' });
    const reabrir = await call('PUT', '/api/captacion/oportunidades/beer-66', conClave(), { ...ficha('Beer 66'), estado: 'nueva' });
    expect(reabrir.status).toBe(409);
    expect(reabrir.json.code).toBe('baja');
    // Guardarla otra vez como descartada no le quita la baja.
    await call('PUT', '/api/captacion/oportunidades/beer-66', conClave(), { ...ficha('Beer 66'), estado: 'descartada' });
    expect((await call('GET', '/api/captacion/oportunidades/beer-66', conClave())).json.oportunidad.noContactar).toBe(true);

    // Ni el correo ni el dominio quedan en la auditoría.
    const anotada = listAudit({ limit: 50 }).find((e) => e.action === 'captacion_baja');
    expect(JSON.stringify(anotada)).not.toContain('ejemplo');
  });

  it('la consulta reconoce el correo, el dominio y la oportunidad', async () => {
    const si = await call('POST', '/api/captacion/bajas/consulta', conClave(), { correos: ['HOLA@ejemplo.es'], dominios: ['ejemplo.es'] });
    expect(si.json).toEqual({ deBaja: true, motivos: ['correo', 'dominio'] });
    const op = await call('POST', '/api/captacion/bajas/consulta', conClave(), { slug: 'beer-66' });
    expect(op.json).toEqual({ deBaja: true, motivos: ['oportunidad'] });
    const no = await call('POST', '/api/captacion/bajas/consulta', conClave(), { correos: ['otro@ejemplo.es'], slug: 'asador' });
    expect(no.json).toEqual({ deBaja: false, motivos: [] });
  });

  it('no hay forma de borrarlas ni de listarlas con la clave', async () => {
    for (const [m, url] of [
      ['GET', '/api/captacion/bajas'],
      ['DELETE', '/api/captacion/bajas'],
      ['DELETE', '/api/captacion/oportunidades/beer-66'],
    ] as [Metodo, string][]) {
      const r = await call(m, url, conClave());
      expect([403, 404], `${m} ${url}`).toContain(r.status);
    }
    expect(countCaptacionBajas()).toBe(2);
  });

  it('normaliza dominios y la huella es un HMAC con un secreto guardado cifrado', () => {
    expect(normalizarDominio('HTTPS://WWW.Ejemplo.es:443/a?b')).toBe('ejemplo.es');
    expect(normalizarDominio('no es dominio')).toBeNull();
    const h = huellaBaja('correo', 'hola@ejemplo.es');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toBe(createHash('sha256').update('captacion-baja:correo:hola@ejemplo.es').digest('hex'));
    const guardado = getSetting('captacion_bajas_hmac') ?? '';
    expect(guardado.startsWith('v1.')).toBe(true);
    // El mismo secreto tras olvidarlo en memoria: las bajas se siguen reconociendo.
    olvidarSecretoBajas();
    expect(huellaBaja('correo', 'hola@ejemplo.es')).toBe(h);
  });

  it('una baja de hace 2 años sigue bloqueando tras la purga de los plazos (RGPD 3)', async () => {
    const haceDosAnios = Date.now() - 730 * 86_400_000;
    negocioRun('UPDATE captacion_bajas SET created_at = ?', haceDosAnios);
    negocioRun("UPDATE captacion_oportunidades SET updated_at = ? WHERE slug = 'beer-66'", haceDosAnios);
    purgarPlazos();
    // La ficha del negocio se va; la lista de no contactar se queda entera.
    expect(negocioGet("SELECT 1 AS n FROM captacion_oportunidades WHERE slug = 'beer-66'")).toBeUndefined();
    expect(countCaptacionBajas()).toBe(2);
    const r = await call('POST', '/api/captacion/bajas/consulta', conClave(), { correos: ['hola@ejemplo.es'], dominios: ['www.ejemplo.es'] });
    expect(r.json).toEqual({ deBaja: true, motivos: ['correo', 'dominio'] });
  });

  it('una oportunidad nueva con un contacto de baja nace como «no contactar»', async () => {
    const r = await call('PUT', '/api/captacion/oportunidades/otro-bar', conClave(), {
      ...ficha('Otro bar'),
      idFuente: 'osm:node/999',
      correos: ['hola@ejemplo.es'],
    });
    expect(r.status).toBe(201);
    expect(r.json.oportunidad).toMatchObject({ noContactar: true, estado: 'descartada' });
  });
});

describe('revocar', () => {
  it('corta la clave al instante', async () => {
    expect((await call('DELETE', `/api/captacion-admin/keys/${claveId}`, conSesion(adminCookie))).status).toBe(200);
    expect((await call('GET', '/api/captacion/oportunidades', conClave())).status).toBe(401);
  });
});
