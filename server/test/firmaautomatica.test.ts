/**
 * Firma automática (`firmaautomatica.ts`): quién la autoriza, qué contratos
 * salen firmados al aceptar un presupuesto, cuáles pasan a una persona y qué la
 * detiene.
 */
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Correo = { to: string; subject: string; paragraphs: string[]; attachments?: { filename: string; content: Buffer }[] };
/** Como un Mailway que admite pocos adjuntos. */
const transporte = vi.hoisted(() => ({ maxAdjuntos: Infinity }));
const correo = vi.hoisted(() => ({ enviados: [] as unknown[], avisos: [] as { heading: string; paragraphs: string[]; dedupeKey: string }[] }));
vi.mock('../src/brandmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/brandmail')>()),
  canSendMail: () => true,
  sendBrandMail: async (m: { attachments?: unknown[] }) => {
    if ((m.attachments?.length ?? 0) > transporte.maxAdjuntos) return { ok: false as const, error: 'Demasiados adjuntos.' };
    correo.enviados.push(m);
    return { ok: true as const };
  },
  notifyAdmin: async (n: (typeof correo.avisos)[number]) => {
    correo.avisos.push(n);
  },
}));

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createUser, initDb, insertApiToken, insertPortalKey, negocioAll, negocioGet, negocioRun } from '../src/db';
import { DocumentoRow, borrarFirmaTitular, documentosTick, eventosDe, firmasDe, guardarCasos, guardarFirmaTitular, leerFichero, registroIntegro } from '../src/documentos';
import { crearEsquemaDocumentos } from '../src/documentosesquema';
import { TOPE_DIARIO, contratosAutomaticosTick } from '../src/firmaautomatica';
import { activarLegalWeb, sincronizarLegalWeb } from '../src/legalweb';
import { plantillaDe, rellenar } from '../src/plantillasdocumentos';
import { generatePortalKey } from '../src/portalauth';
import { createQuote, getQuote, quotePublicUrl, sendQuote } from '../src/quotes';
import type { UserRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const RUTA = '/api/documentos/firma-automatica';
const LISTA = ['Servidor: Uno (Alemania).', 'Copias: Dos (Países Bajos).'];
const CASILLA = 'He leído y acepto el contrato. Contrato para mi actividad empresarial o profesional. Si acepto en nombre de una empresa, declaro que puedo representarla.';

function png(): Buffer {
  const trozo = (tipo: string, d: Buffer) => {
    const largo = Buffer.alloc(4);
    largo.writeUInt32BE(d.length);
    return Buffer.concat([largo, Buffer.from(tipo, 'latin1'), d, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), trozo('IHDR', ihdr), trozo('IDAT', zlib.deflateSync(Buffer.alloc(34))), trozo('IEND', Buffer.alloc(0))]);
}

let app: FastifyInstance;
let admin: UserRow;
let portalKey = '';
let skyToken = '';
const cookies: Record<string, string> = {};
const web = { version: '1.2', clausulas: '', subencargados: LISTA, caida: false };

async function call(method: 'GET' | 'POST' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({ method, url, headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' }, payload: body === undefined ? undefined : JSON.stringify(body) });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin JSON */
  }
  return { status: r.statusCode, json, headers: r.headers };
}
const sesion = (quien = 'titular') => ({ cookie: cookies[quien], ...SAME_ORIGIN });
const actor = () => ({ nombre: admin.email, userId: admin.id, ip: '', ua: '' });

async function autorizar(quien = 'titular', clave = 'secreto123') {
  const { huella } = (await call('GET', RUTA, sesion(quien))).json;
  return call('POST', RUTA, sesion(quien), { clave, huella });
}

let n = 0;
/** Un presupuesto enviado y aceptado por el cliente en la web. Devuelve su cuenta. */
async function aceptar(extra: Record<string, unknown> = {}, nombre = `Peluquería ${++n}`, linea = 'Web'): Promise<{ ws: string; numero: string }> {
  const q = createQuote({ customerName: nombre, email: `cliente${n}@negocio.test`, title: 'Página web', lines: [{ label: linea, qty: 1, unitCents: 10000, taxRate: 21, period: 'once' }] }, 'admin');
  const { quote } = await sendQuote(q, { sendEmail: false }, 'admin');
  const token = quotePublicUrl(getQuote(quote.id)!)!.split('/presupuesto/')[1];
  const r = await call('POST', `/api/portal/quotes/by-token/${token}/accept`, { authorization: `Bearer ${portalKey}`, 'x-portal-client-ip': '203.0.113.7', 'x-portal-client-ua': 'Navegador de prueba' }, {
    version: 1, name: 'Ana García Núñez', taxId: '12345678Z', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, acceptLegal: true,
    legalVersions: { encargo: web.version, dominios: web.version }, legalText: CASILLA, ...extra,
  });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return { ws: getQuote(q.id)!.workspace_id!, numero: q.number };
}
const contratos = (ws: string) => negocioAll<DocumentoRow>("SELECT * FROM documentos WHERE workspace_id = ? AND tipo = 'encargo'", ws);
/** La aceptación lanza la tarea sin esperarla; cuando acaba, otra pasada no añade nada. */
const esperarContrato = (ws: string) => vi.waitFor(() => expect(contratos(ws)[0]).toMatchObject({ estado: 'firmado', copia_pendiente: 0 }));
const pasada = async () => {
  // Si hay otra en marcha, esta vuelve sin hacer nada.
  await new Promise((r) => setTimeout(r, 60));
  await contratosAutomaticosTick();
};
const motivo = (ws: string) => negocioGet<{ motivo: string }>('SELECT m.motivo FROM contratos_a_mano m JOIN aceptaciones_legales a ON a.id = m.aceptacion_id WHERE a.workspace_id = ?', ws)?.motivo;

beforeAll(async () => {
  initDb();
  admin = createUser('titular@test.local', hashPassword('secreto123'), 'admin');
  createUser('otra@test.local', hashPassword('secreto123'), 'admin');
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Titular de Prueba', taxId: '12345678Z', address: 'Calle de Ejemplo, 1', email: 'hola@nubimio.test' });
  savePortalSettings({ publicUrl: 'https://nubimio.test', brandName: 'Nubimio' });
  configurarLegal();
  web.clausulas = rellenar(plantillaDe('encargo')!.cuerpo, { subencargados: 'LISTA' }).replace(/^(## |- )/gm, '');
  const RUTAS = { encargo: '/legal/contrato-encargo', dominios: '/legal/condiciones-dominios' };
  vi.stubGlobal('fetch', async (entrada: string | URL) => {
    if (web.caida) throw new TypeError('fetch failed');
    const { pathname } = new URL(String(entrada));
    if (pathname === '/publicado.json') return Response.json({ documentos: Object.entries(RUTAS).map(([id, ruta]) => ({ id, version: web.version, ruta, ...(id === 'encargo' ? { subencargados: web.subencargados } : {}) })) });
    return new Response(`<main><p>Versión ${web.version}</p><p>${web.clausulas.replace('LISTA', LISTA.join('</p><p>')).replace(/\n\n/g, '</p><p>')}</p></main>`);
  });
  expect(await sincronizarLegalWeb()).toBe(true);
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  skyToken = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(skyToken), prefix: skyToken.slice(0, 12), expires_at: null });
  app = buildApp();
  await app.ready();
  for (const quien of ['titular', 'otra']) {
    const r = await call('POST', '/api/auth/login', SAME_ORIGIN, { email: `${quien}@test.local`, password: 'secreto123' });
    const set = r.headers['set-cookie'];
    cookies[quien] = (Array.isArray(set) ? set[0] : String(set)).split(';')[0];
  }
});
afterAll(async () => {
  activarLegalWeb(false);
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});
beforeEach(() => {
  correo.enviados.length = 0;
  correo.avisos.length = 0;
});

describe('autorización', () => {
  it('sin firma guardada o sin autorizar, no se genera nada', async () => {
    expect((await autorizar()).json.code).toBe('signature_missing');
    await guardarFirmaTitular(png(), '', actor());
    const { ws } = await aceptar();
    await pasada();
    expect(contratos(ws)).toHaveLength(0);
    expect(motivo(ws)).toBeUndefined();
  });

  it('solo el titular de la firma, con la sesión del navegador, su contraseña y el texto vigente', async () => {
    const { huella } = (await call('GET', RUTA, sesion())).json;
    const cuerpo = { clave: 'secreto123', huella };
    expect((await call('POST', RUTA, { authorization: `Bearer ${skyToken}` }, cuerpo)).status).toBe(403);
    expect((await call('POST', RUTA, { authorization: `Bearer ${portalKey}` }, cuerpo)).status).toBe(401);
    expect((await autorizar('otra')).json.code).toBe('not_signature_owner');
    expect((await autorizar('titular', 'mala')).json.code).toBe('invalid_password');
    expect((await call('POST', RUTA, sesion(), { ...cuerpo, huella: 'a'.repeat(64) })).json.code).toBe('text_changed');
    // Cada texto que autoriza se puede leer entero, sin marcas de la plantilla.
    const { plantillas } = (await call('GET', RUTA, sesion())).json;
    expect(plantillas.map((p: Json) => p.tipo)).toEqual(['encargo', 'anexo_asistente', 'anexo_medida']);
    for (const p of plantillas) {
      expect(p.texto.length).toBeGreaterThan(1000);
      expect(p.texto).not.toMatch(/[{}]/);
    }
    // Un token tampoco cambia la imagen de la firma.
    expect((await call('POST', '/api/documentos/firma-titular', { authorization: `Bearer ${skyToken}` }, { png: png().toString('base64') })).json.code).toBe('session_required');
    const r = await autorizar();
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.autorizacion).toMatchObject({ persona: 'titular@test.local', problema: null });
    expect((await autorizar()).json.code).toBe('already_authorized');
  });

  it('lo autorizado no se cambia; la retirada se anota una vez', () => {
    expect(() => negocioRun("UPDATE firma_autorizaciones SET texto = 'otro'")).toThrow(/no se modifica/);
    expect(() => negocioRun("UPDATE firma_autorizaciones SET retirada_at = 1, persona = 'otra'")).toThrow(/no se modifica/);
  });
});

describe('al aceptar el presupuesto', () => {
  it('el contrato sale completo, con su justificante y su copia por correo, y una sola vez', async () => {
    const { ws, numero } = await aceptar();
    await esperarContrato(ws);
    await pasada();
    const [d, ...mas] = contratos(ws);
    expect(mas).toHaveLength(0);
    expect(d).toMatchObject({ estado: 'firmado', visible: 1, version: '1.2' });
    const [cliente, nuestra] = [firmasDe(d.id).find((f) => f.parte === 'cliente')!, firmasDe(d.id).find((f) => f.parte === 'nubimio')!];
    expect(cliente).toMatchObject({ metodo: 'aceptacion', ip: '203.0.113.7', codigo_validado_at: null, cargo: 'Titular, en su propio nombre' });
    expect(cliente.declaracion).toContain(`aceptó este contrato en línea`);
    expect(cliente.declaracion).toContain(`presupuesto ${numero}. Para ello marcó la casilla «${CASILLA}»`);
    expect(cliente.declaracion).not.toContain('en nombre de Peluquería');
    const { id } = (await call('GET', RUTA, sesion())).json.autorizacion;
    expect(nuestra).toMatchObject({ metodo: 'autorizacion', prueba_id: id, ip: '', user_id: null });
    expect(nuestra.declaracion).toContain(`(referencia ${id}) para esta plantilla`);
    expect(eventosDe(d.id).map((e) => e.tipo)).toEqual(['creado', 'aceptado_cliente', 'firma_estampada', 'firmado_nubimio', 'justificante', 'copia_enviada']);
    expect(registroIntegro(d.id)).toBe(true);
    // La firma va dentro del PDF.
    expect((await leerFichero(d.id, 'original')).toString('latin1')).toContain('/XObject << /Firma');
    // Un solo correo: el contrato va dentro de la confirmación de la aceptación.
    const enviados = correo.enviados as Correo[];
    expect(enviados.filter((c) => c.subject === 'Tu contrato con Nubimio')).toHaveLength(0);
    const [confirmacion, ...otras] = enviados.filter((c) => c.to === `cliente${n}@negocio.test`);
    expect(otras).toHaveLength(0);
    expect(confirmacion.subject).toBe(`Presupuesto ${numero} aceptado · Nubimio`);
    expect(confirmacion.paragraphs.join(' ')).toContain('una copia del contrato que has aceptado con este presupuesto');
    const nombres = confirmacion.attachments!.map((x) => x.filename);
    expect(nombres.filter((f) => f.startsWith(d.referencia))).toHaveLength(2);
  });

  it('si la confirmación no admite tantos adjuntos, sale sin el contrato y la copia va aparte', async () => {
    transporte.maxAdjuntos = 2;
    try {
      const { ws, numero } = await aceptar();
      await vi.waitFor(() => expect((correo.enviados as Correo[]).map((c) => c.subject)).toContain(`Presupuesto ${numero} aceptado · Nubimio`));
      await vi.waitFor(() => expect(negocioGet('SELECT 1 FROM aceptaciones_por_confirmar')).toBeUndefined());
      expect(contratos(ws)[0]).toMatchObject({ estado: 'firmado', copia_pendiente: 1 });
      await documentosTick();
      expect(contratos(ws)[0]).toMatchObject({ copia_pendiente: 0 });
      expect((correo.enviados as Correo[]).filter((c) => c.subject === 'Tu contrato con Nubimio')).toHaveLength(1);
    } finally {
      transporte.maxAdjuntos = Infinity;
    }
  });

  it('una empresa, solo si la casilla declara que puede representarla', async () => {
    const con = await aceptar({ taxId: 'B12345674', companyName: 'Muebles Ejemplo SL' });
    await esperarContrato(con.ws);
    expect(firmasDe(contratos(con.ws)[0].id).find((f) => f.parte === 'cliente')!.declaracion).toMatch(/Núñez, en nombre de .+, con NIF B12345674/);
    const sin = await aceptar({ taxId: 'A58818501', companyName: 'Otra SA', legalText: 'He leído y acepto el contrato.' });
    await pasada();
    expect(contratos(sin.ws)).toHaveLength(0);
    expect(motivo(sin.ws)).toContain('representación');
  });

  it('sin el texto de la casilla no se genera: la web todavía no lo envía', async () => {
    const { ws } = await aceptar({ legalText: undefined });
    await pasada();
    expect(contratos(ws)).toHaveLength(0);
  });

  it('despachos, clínicas y cuentas con un caso marcado pasan a una persona, con un solo aviso', async () => {
    for (const nombre of ['Abogados Ejemplo', 'Clínica Dental Sur', 'Psicología Norte']) {
      n++;
      const { ws } = await aceptar({}, nombre);
      await pasada();
      expect(contratos(ws), nombre).toHaveLength(0);
      expect(motivo(ws), nombre).toContain('jurídica o sanitaria');
    }
    expect(correo.avisos.filter((a) => a.heading === 'Contrato por preparar')).toHaveLength(3);
    await pasada();
    expect(correo.avisos.filter((a) => a.heading === 'Contrato por preparar')).toHaveLength(3);
  });

  it('un presupuesto con asistente o a medida pasa a una persona; «Asia» o «Medidas» no', async () => {
    for (const linea of ['Asistente para la web', 'Chatbot', 'Respuestas con IA', 'Inteligencia Artificial', 'Reservas a medida']) {
      const { ws } = await aceptar({}, undefined, linea);
      await vi.waitFor(() => expect(motivo(ws) ?? '', linea).toContain('otro documento'));
      expect(contratos(ws), linea).toHaveLength(0);
    }
    const { ws } = await aceptar({}, undefined, 'Página de viajes por Asia. Medidas estándar');
    await esperarContrato(ws);
  });

  it('una persona física con una razón social que no es su nombre pasa a una persona', async () => {
    const { ws } = await aceptar({ companyName: 'Comercial Ejemplo' });
    await vi.waitFor(() => expect(motivo(ws) ?? '').toContain('razón social'));
    expect(contratos(ws)).toHaveLength(0);
    const { ws: propia } = await aceptar({ companyName: 'Ana García Núñez' });
    await esperarContrato(propia);
  });
});

describe('lo que la detiene', () => {
  it('con la web caída espera, y con otra lista de subencargados pasa a una persona', async () => {
    web.subencargados = [LISTA[0]];
    const { ws } = await aceptar();
    await vi.waitFor(() => expect(motivo(ws) ?? '').toContain('subencargados'));
    expect(contratos(ws)).toHaveLength(0);
    web.subencargados = LISTA;
    // La aceptación se guarda y la web cae antes de generar el contrato.
    const { ws: otra } = await aceptar();
    await esperarContrato(otra);
    negocioRun("UPDATE documentos SET estado = 'anulado' WHERE workspace_id = ?", otra);
    negocioRun("DELETE FROM documentos WHERE workspace_id = ?", otra);
    web.caida = true;
    await pasada();
    expect([contratos(otra).length, motivo(otra)]).toEqual([0, undefined]);
    web.caida = false;
    await pasada();
    expect(contratos(otra)).toHaveLength(1);
  });

  it(`no pasa de ${TOPE_DIARIO} en 24 horas, y avisa`, async () => {
    const hechos = negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM documento_firmas WHERE metodo = 'autorizacion'")!.n;
    for (let i = hechos; i < TOPE_DIARIO; i++) await esperarContrato((await aceptar()).ws);
    const { ws } = await aceptar();
    await pasada();
    expect(contratos(ws)).toHaveLength(0);
    expect(correo.avisos.some((a) => a.heading === 'Firma automática en espera')).toBe(true);
    // Al día siguiente sigue.
    await contratosAutomaticosTick(Date.now() + 86_400_000 + 1000);
    // La transacción cuenta con la hora real: no se salta el tope por mirar otra fecha.
    expect(contratos(ws)).toHaveLength(0);
    negocioRun('DELETE FROM documentos WHERE id IN (SELECT documento_id FROM documento_firmas WHERE metodo = ? LIMIT 3)', 'autorizacion');
  });

  it('con otra firma guardada deja de valer; retirada, no firma, y la nueva no alcanza a lo anterior', async () => {
    borrarFirmaTitular();
    await guardarFirmaTitular(png(), '', { ...actor(), userId: negocioGet<{ id: string }>("SELECT id FROM users WHERE email = 'otra@test.local'")!.id });
    const { ws } = await aceptar();
    await pasada();
    expect(contratos(ws)).toHaveLength(0);
    expect((await call('GET', RUTA, sesion())).json.autorizacion.problema).toContain('ha cambiado');
    borrarFirmaTitular();
    await guardarFirmaTitular(png(), '', actor());
    // Retirarla, cualquier administrador; un token, no.
    expect((await call('DELETE', RUTA, { authorization: `Bearer ${skyToken}` })).status).toBe(403);
    expect((await call('DELETE', RUTA, sesion('otra'))).json.autorizacion).toBeNull();
    const { ws: retirada } = await aceptar();
    await pasada();
    expect(contratos(retirada)).toHaveLength(0);
    expect((await autorizar()).status).toBe(201);
    await pasada();
    expect([contratos(ws).length, contratos(retirada).length]).toEqual([0, 0]);
  });

  it('una cuenta con un caso marcado antes de firmar no sale', async () => {
    const { ws } = await aceptar();
    await esperarContrato(ws);
    const a = negocioGet<{ id: string }>("SELECT id FROM aceptaciones_legales WHERE workspace_id = ? AND documento = 'encargo'", ws)!;
    negocioRun('DELETE FROM documentos WHERE workspace_id = ?', ws);
    guardarCasos(ws, ['ia']);
    await pasada();
    expect(contratos(ws)).toHaveLength(0);
    expect(negocioGet('SELECT 1 FROM contratos_a_mano WHERE aceptacion_id = ?', a.id)).toBeTruthy();
  });
});

describe('base anterior', () => {
  it('la tabla de firmas se amplía sin perder ninguna, y sigue sin poder cambiarse', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE workspaces (id TEXT PRIMARY KEY); CREATE TABLE aceptaciones_legales (id TEXT PRIMARY KEY)');
    crearEsquemaDocumentos(db);
    const actual = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'documento_firmas'").pluck().get() as string;
    db.exec(`DROP TABLE documento_firmas; ${actual.replace(", 'autorizacion', 'aceptacion'", '').replace(/\s+-- La autorización \(firma[^\n]*\n\s+prueba_id TEXT,/, '')}`);
    db.exec(`INSERT INTO documentos (id, referencia, tipo, titulo, origen, estado, created_at, updated_at) VALUES ('d', 'DOC1', 'encargo', 't', 'plantilla', 'firmado', 1, 1);
      INSERT INTO documento_firmas (id, documento_id, parte, metodo, nombre, nif, cargo, sha256, at) VALUES ('f', 'd', 'cliente', 'codigo', 'Ana', 'X', 'c', 'h', 5)`);
    expect(() => db.exec("INSERT INTO documento_firmas (id, documento_id, parte, metodo, nombre, nif, cargo, sha256, at) VALUES ('g', 'd', 'nubimio', 'autorizacion', 'E', 'X', 'c', 'h', 5)")).toThrow(/CHECK/);
    crearEsquemaDocumentos(db);
    crearEsquemaDocumentos(db);
    expect(db.prepare('SELECT nombre, at, prueba_id FROM documento_firmas').all()).toEqual([{ nombre: 'Ana', at: 5, prueba_id: null }]);
    db.exec("INSERT INTO documento_firmas (id, documento_id, parte, metodo, nombre, nif, cargo, sha256, at) VALUES ('g', 'd', 'nubimio', 'autorizacion', 'E', 'X', 'c', 'h', 5)");
    expect(() => db.exec("UPDATE documento_firmas SET nombre = 'Otra'")).toThrow(/no se modifica/);
    db.close();
  });
});
