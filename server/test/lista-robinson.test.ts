/**
 * Lista Robinson (`listarobinson.ts`), con el servicio de mentira. Las huellas y la firma se comparan con los ejemplos
 * de su documentación y de su cliente oficial: no hay entorno de pruebas y un error daría a todos por no inscritos.
 */
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { signToken } from '../src/auth';
import { hashCaptacion } from '../src/captacionauth';
import { listarConexiones } from '../src/conexiones';
import { closeDb, createUser, getSetting, initDb, insertCaptacionKey, negocioAll, negocioGet, negocioRun, setSetting } from '../src/db';
import { diaMadrid } from '../src/fechamadrid';
import { DIAS_VALIDEZ, TOPE_ANUAL, TOPE_DIARIO, anotarUsoRobinson, consultarRobinson, estadoRobinson, firmar, guardarCredencialesRobinson, huellaParaConsultar } from '../src/listarobinson';
import { purgarPlazos } from '../src/plazos';
import { descifrarSecreto } from '../src/registrador';
import { hashPassword, randomToken } from '../src/util';

const DIA = 86_400_000;
const CLAVES = { claveAcceso: 'AKIAPRUEBA0123456789', secreto: 'secreto/De+Prueba0123456789abcdefghijklmn' };
const clave = `skc_${randomToken(24)}`;
let app: FastifyInstance;
let cookie = '';
let propietario = '';

/** Lo que contesta el servicio: a cada huella, o un código para la petición entera. */
let responder: (huella: string) => unknown = () => ({ found: false, signature: 'firma', sectors: [] });
let estado = 200;
const peticiones: { url: string; metodo: string; cuerpo: string; cabeceras: Record<string, string>; redireccion?: string }[] = [];

const llamar = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) =>
  app.inject({ method, url, headers: { 'sec-fetch-site': 'same-origin', ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, ...(body ? { payload: JSON.stringify(body) } : {}) });
const consultar = (correos: string[]) => llamar('POST', '/api/captacion/lista-robinson', { authorization: `Bearer ${clave}` }, { correos });
const AJUSTES = '/api/captacion-admin/lista-robinson';
const guardar = (body: unknown = CLAVES, headers: Record<string, string> = { cookie }) => llamar('PUT', AJUSTES, headers, body);

beforeAll(async () => {
  initDb();
  cookie = `skyway_token=${signToken(createUser('admin@test.local', hashPassword('secreto123'), 'admin').id)}`;
  propietario = `skyway_token=${signToken(createUser('propietario@test.local', hashPassword('secreto123'), 'member').id)}`;
  insertCaptacionKey({ name: 'Prueba', key_hash: hashCaptacion(clave), prefix: clave.slice(0, 12), created_by: null, expires_at: Date.now() + DIA });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init: RequestInit = {}) => {
      const cuerpo = String(init.body ?? '');
      peticiones.push({ url: String(url), metodo: init.method ?? 'GET', cuerpo, cabeceras: init.headers as Record<string, string>, redireccion: init.redirect });
      if (estado === 0) throw new TypeError('fetch failed');
      if (estado !== 200) return Response.json({ message: 'no' }, { status: estado });
      return Response.json(cuerpo ? Object.fromEntries(cuerpo.split(',').map((h) => [h, responder(h)])) : { requests: 3, timestamp: 1 });
    }),
  );
  app = buildApp();
  await app.ready();
});

beforeEach(() => {
  negocioRun('DELETE FROM lista_robinson');
  setSetting('listaRobinson.pedidas', null);
  estado = 200;
  responder = () => ({ found: false, signature: 'firma', sectors: [] });
  guardarCredencialesRobinson(CLAVES);
  peticiones.length = 0;
});

afterAll(async () => {
  await app.close();
  closeDb();
  vi.unstubAllGlobals();
});

describe('huella y firma', () => {
  it('coincide con el ejemplo de la documentación (7.1.5.3)', () => {
    expect(huellaParaConsultar('Ejemplo_$Testing123@listarobinson.net')).toBe('45d6758764e9c0925283b6dc3aab97b344314ec2492473fae3d6a73d523539f9');
  });

  it('normaliza como el cliente oficial (SLRUtils.test.js)', () => {
    const h = (normalizado: string) => crypto.createHash('sha256').update(`02${normalizado}`).digest('hex');
    for (const [original, normalizado] of [
      ['SIMPLEEMAILINMAYUS@SIMPLEDOMAININMAYUS.NET', 'simpleemailinmayus@simpledomaininmayus.net'],
      ['ejemplo#mail-conGuion@dominio.com', 'ejemplomail-conguion@dominio.com'],
      ['"this mail is also correct"@mail.com', 'thismailisalsocorrect@mail.com'],
      ['nombre+tienda@mail.com', 'nombre+tienda@mail.com'],
    ]) {
      expect(huellaParaConsultar(original), original).toBe(h(normalizado));
    }
  });

  it('firma como el ejemplo de la documentación (3.2.2)', () => {
    const cuerpo = 'd47b1054350b5b3c8ccf923b13da089a396bd18f298489bcab90e21baf23a98d,25a60cf567fb3fd948bc65f70e275a8d6077e6b38e01e54aa56ac87626438315';
    const c = firmar('POST', '/v1/api/user', cuerpo, { claveAcceso: 'AKIAXXXXXXXXXXXXXXXX', secreto: 'xxxxxxxxxx' }, new Date('2020-05-18T12:23:16Z'));
    expect(c['X-Amz-Date']).toBe('20200518T122316Z');
    expect(c.Authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAXXXXXXXXXXXXXXXX/20200518/eu-west-1/execute-api/aws4_request, SignedHeaders=host, Signature=d832d636b4f05040283f0e14626b1aea532cf954c6c401ebf8a699b0256425ff',
    );
  });
});

describe('POST /api/captacion/lista-robinson', () => {
  it('dice sí o no con la fecha, y al servicio solo le llegan las huellas', async () => {
    const inscrita = huellaParaConsultar('ana@bar.es');
    responder = (h) => ({ found: h === inscrita ? 'true' : false, signature: 'firma-secreta', sectors: [] });
    const r = await consultar(['Ana@bar.es', 'hola@cafe.es', 'hola@cafe.es']);
    expect(r.statusCode, r.body).toBe(200);
    const fecha = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid' }).format(new Date());
    expect(r.json()).toEqual({
      resultados: [
        { correo: 'Ana@bar.es', inscrito: true, fecha },
        { correo: 'hola@cafe.es', inscrito: false, fecha },
        { correo: 'hola@cafe.es', inscrito: false, fecha },
      ],
      error: null,
    });
    expect(peticiones).toHaveLength(1);
    expect(peticiones[0]).toMatchObject({ url: 'https://api.listarobinson.es/v1/api/user', metodo: 'POST', redireccion: 'manual' });
    expect(peticiones[0].cuerpo).toBe(`${inscrita},${huellaParaConsultar('hola@cafe.es')}`);
    expect(JSON.stringify(peticiones)).not.toContain(CLAVES.secreto);
  });

  it('guarda el comprobante cifrado y ninguna dirección, tampoco en la actividad', async () => {
    responder = () => ({ found: false, signature: 'comprobante-de-prueba', sectors: [] });
    await consultar(['hola@cafe.es']);
    const filas = negocioAll<{ huella: string; comprobante: string }>('SELECT * FROM lista_robinson');
    expect(filas).toHaveLength(1);
    expect(descifrarSecreto(filas[0].comprobante)).toBe('comprobante-de-prueba');
    // Con la huella que se envía, quien tuviera la base podría probar direcciones una a una.
    expect(filas[0].huella).not.toBe(huellaParaConsultar('hola@cafe.es'));
    expect(JSON.stringify([filas, negocioAll("SELECT * FROM audit_log WHERE action LIKE 'lista_robinson%'")])).not.toMatch(/cafe|comprobante-de-prueba/);
    expect(negocioAll<{ detail: string }>("SELECT detail FROM audit_log WHERE action = 'lista_robinson_consultada' ORDER BY rowid DESC LIMIT 1")[0].detail).toBe('1 dirección');
  });

  it('no repite la consulta en treinta días, tampoco con dos preguntas a la vez, y después sí', async () => {
    const now = Date.now();
    await Promise.all([consultarRobinson(['hola@cafe.es'], now), consultarRobinson(['HOLA@cafe.es'], now)]);
    await consultarRobinson(['hola@cafe.es'], now + (DIAS_VALIDEZ - 1) * DIA);
    expect(peticiones).toHaveLength(1);
    await consultarRobinson(['hola@cafe.es'], now + DIAS_VALIDEZ * DIA);
    expect(peticiones).toHaveLength(2);
    // La anterior no se borra: es la prueba del envío de entonces.
    expect(negocioAll('SELECT id FROM lista_robinson')).toHaveLength(2);
  });

  it.each([
    ['sin conexión', 0, 'sin_respuesta'],
    ['clave rechazada', 403, 'clave_rechazada'],
    ['sobrecarga', 429, 'sin_respuesta'],
    ['error del servicio', 500, 'sin_respuesta'],
  ])('%s: no se sabe, y no se reintenta', async (_caso, codigo, code) => {
    estado = codigo;
    const r = await consultar(['hola@cafe.es']);
    expect(r.json()).toMatchObject({ resultados: [{ correo: 'hola@cafe.es', inscrito: null, fecha: null }], error: { code } });
    expect(peticiones).toHaveLength(1);
    expect(listarConexiones().find((c) => c.id === 'lista_robinson')).toMatchObject({ estado: 'error', enlace: '/client-area#lista-robinson' });
  });

  it('una respuesta sin comprobante o que no es sí ni no, no vale; lo demás de la petición, sí', async () => {
    const rotas: Record<string, unknown> = { [huellaParaConsultar('a@a.es')]: { found: false }, [huellaParaConsultar('b@b.es')]: { found: 'quizá', signature: 'x' }, [huellaParaConsultar('c@c.es')]: undefined };
    responder = (h) => (h in rotas ? rotas[h] : { found: false, signature: 'x' });
    const r = await consultar(['a@a.es', 'b@b.es', 'c@c.es', 'd@d.es', 'sin-arroba']);
    expect(r.json().resultados.map((x: { inscrito: boolean | null }) => x.inscrito)).toEqual([null, null, null, false, null]);
    expect(r.json().error.code).toBe('sin_respuesta');
  });

  it('no pasa del tope diario ni pregunta sin claves, pero lo ya consultado sigue valiendo', async () => {
    await consultar(['hola@cafe.es']);
    await consultarRobinson(Array.from({ length: 100 }, (_, i) => `a${i}@a.es`));
    await consultarRobinson(Array.from({ length: TOPE_DIARIO - 101 }, (_, i) => `b${i}@b.es`));
    peticiones.length = 0;
    expect((await consultar(['hola@cafe.es', 'otra@cafe.es'])).json()).toMatchObject({ resultados: [{ inscrito: false }, { inscrito: null }], error: { code: 'tope' } });
    expect((await llamar('DELETE', AJUSTES, { cookie })).statusCode).toBe(200);
    expect((await consultar(['hola@cafe.es', 'otra@cafe.es'])).json()).toMatchObject({ resultados: [{ inscrito: false }, { inscrito: null }], error: { code: 'sin_configurar' } });
    expect(peticiones).toHaveLength(0);
  });

  it.each([
    ['no contesta', () => (estado = 0)],
    ['contesta sin comprobante', () => (responder = () => ({ found: false }))],
  ])('si el servicio %s, también cuenta para el tope: repetir no gasta sin límite', async (_caso, romper) => {
    romper();
    const lote = Array.from({ length: 100 }, (_, i) => `a${i}@a.es`);
    for (let i = 0; i < 5; i++) await consultarRobinson(lote);
    expect(peticiones).toHaveLength(TOPE_DIARIO / 100);
    expect((await consultarRobinson(lote)).error?.code).toBe('tope');
    // Al día siguiente se puede volver a preguntar.
    await consultarRobinson(lote, Date.now() + DIA);
    expect(peticiones).toHaveLength(TOPE_DIARIO / 100 + 1);
  });

  it('no pasa de las 30.000 al año de la tarifa gratuita, y el año siguiente empieza en cero', async () => {
    const dia = diaMadrid(Date.now());
    setSetting('listaRobinson.pedidas', JSON.stringify({ dia: `${dia.slice(0, 4)}-01-01`, n: 5, anual: TOPE_ANUAL - 1 }));
    expect((await consultarRobinson(['uno@a.es', 'dos@a.es'])).error?.code).toBe('tope_anual');
    expect((await consultarRobinson(['uno@a.es'])).error).toBeNull();
    // Comprobar las claves también cuenta, salvo si las rechaza.
    expect((await guardar()).json().consultasAnio).toBe(TOPE_ANUAL + 1);
    estado = 403;
    await guardar();
    expect(estadoRobinson().consultasAnio).toBe(TOPE_ANUAL + 1);
    expect(estadoRobinson(Date.UTC(Number(dia.slice(0, 4)) + 1, 5, 1)).consultasAnio).toBe(0);
  });

  it('solo se conserva como prueba la consulta de una dirección a la que se escribe', async () => {
    const now = Date.now();
    responder = (h) => ({ found: h === huellaParaConsultar('si@a.es'), signature: 'firma' });
    await consultarRobinson(['escrita@a.es', 'sin@a.es', 'si@a.es'], now);
    anotarUsoRobinson(['escrita@a.es', 'si@a.es', 'nunca@a.es'], now + DIA);
    const quedan = () => negocioGet<{ n: number; con: number }>('SELECT count(*) AS n, count(usada_at) AS con FROM lista_robinson')!;
    expect(quedan()).toEqual({ n: 3, con: 1 });
    purgarPlazos(now + 27 * DIA);
    expect(quedan().n).toBe(3);
    purgarPlazos(now + 32 * DIA);
    expect(quedan()).toEqual({ n: 1, con: 1 });
    purgarPlazos(now + 36 * 30 * DIA);
    expect(quedan().n).toBe(1);
    purgarPlazos(now + 38 * 31 * DIA);
    expect(quedan().n).toBe(0);
  });

  it('las claves rechazadas no gastan el tope', async () => {
    estado = 403;
    const lote = Array.from({ length: 100 }, (_, i) => `a${i}@a.es`);
    for (let i = 0; i < 3; i++) await consultarRobinson(lote);
    estado = 200;
    expect((await consultarRobinson(lote)).error).toBeNull();
  });

  it('exige la clave de captación y una lista de direcciones', async () => {
    expect((await llamar('POST', '/api/captacion/lista-robinson', {}, { correos: ['hola@cafe.es'] })).statusCode).toBe(401);
    expect((await llamar('POST', '/api/captacion/lista-robinson', { cookie: propietario }, { correos: ['hola@cafe.es'] })).statusCode).toBe(403);
    expect((await consultar([])).statusCode).toBe(400);
    expect((await consultar(Array.from({ length: 101 }, (_, i) => `a${i}@a.es`))).statusCode).toBe(400);
    expect(peticiones).toHaveLength(0);
  });
});

describe('las claves', () => {
  it('se guardan cifradas, tras comprobarlas, y nunca se devuelven', async () => {
    const r = await guardar();
    expect(r.json()).toMatchObject({ configurada: true, problema: null, consultasAnio: 1, topeAnual: TOPE_ANUAL });
    expect(peticiones).toHaveLength(1);
    expect(peticiones[0]).toMatchObject({ url: 'https://api.listarobinson.es/v1/api/requests', metodo: 'GET' });
    const salidas = [r.body, (await llamar('GET', AJUSTES, { cookie })).body, JSON.stringify(listarConexiones()), JSON.stringify(negocioAll('SELECT * FROM settings')), JSON.stringify(negocioAll('SELECT * FROM audit_log'))];
    for (const s of salidas) for (const c of Object.values(CLAVES)) expect(s).not.toContain(c);
    expect(listarConexiones().find((c) => c.id === 'lista_robinson')).toMatchObject({ estado: 'conectada' });
  });

  it('vale aunque todavía no haya ninguna consulta (404)', async () => {
    estado = 404;
    expect((await guardar()).statusCode).toBe(200);
  });

  it('las rechazadas y las que no se han podido comprobar no sustituyen a las anteriores', async () => {
    const antes = getSetting('listaRobinson.secreto');
    const otras = { claveAcceso: 'AKIAOTRA012345678901', secreto: 'x'.repeat(40) };
    estado = 403;
    expect((await guardar(otras)).json().code).toBe('clave_rechazada');
    estado = 0;
    expect((await guardar(otras)).json().code).toBe('sin_respuesta');
    peticiones.length = 0;
    expect((await guardar({ claveAcceso: CLAVES.secreto, secreto: CLAVES.claveAcceso })).statusCode).toBe(400);
    expect(peticiones).toHaveLength(0);
    expect(getSetting('listaRobinson.secreto')).toBe(antes);
  });

  it('solo las cambia un administrador con la sesión del navegador', async () => {
    expect((await guardar(CLAVES, {})).statusCode).toBe(401);
    expect((await guardar(CLAVES, { cookie: propietario })).statusCode).toBe(403);
    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      expect((await llamar(method, AJUSTES, { authorization: `Bearer ${clave}` }, method === 'PUT' ? CLAVES : undefined)).statusCode, method).toBe(403);
    }
    expect((await llamar('GET', AJUSTES, { cookie: propietario })).statusCode).toBe(403);
  });

  it('si no se pueden descifrar, avisa de que hay que guardarlas de nuevo', () => {
    setSetting('listaRobinson.secreto', 'v1.roto');
    expect(listarConexiones().find((c) => c.id === 'lista_robinson')).toMatchObject({ estado: 'error', detalle: 'No se han podido leer las claves guardadas. Introduce las claves de nuevo.' });
  });
});
