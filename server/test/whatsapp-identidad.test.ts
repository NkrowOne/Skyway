/**
 * Clientes con nombre de usuario en WhatsApp: Meta deja de dar su teléfono y manda un
 * identificador. Sus mensajes entran, se les contesta, y quien ya se conocía sigue siendo el mismo.
 */
import crypto from 'crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const correo = vi.hoisted(() => ({ enviados: [] as { to: string; paragraphs: string[] }[] }));
vi.mock('../src/brandmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/brandmail')>()),
  canSendMail: () => true,
  sendBrandMail: async (m: (typeof correo.enviados)[number]) => {
    correo.enviados.push(m);
    return { ok: true as const };
  },
  notifyAdmin: async () => undefined,
}));
vi.mock('../src/correo', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/correo')>()), mailReady: () => true }));

import { buildApp } from '../src/app';
import { closeDb, createUser, createWorkspaceRow, getWorkspace, initDb, negocioAll, negocioGet, negocioRun, updateWorkspace } from '../src/db';
import { hashPassword } from '../src/util';
import { derivar, purgarWhatsapp, RETENCION_MENSAJES_MS } from '../src/whatsapp';
import { generateWhatsappKey, hashWhatsapp } from '../src/whatsappauth';
import { AJUSTES_POR_DEFECTO, encolarSalida, guardarAjustesWhatsapp, guardarSecretoWhatsapp } from '../src/whatsappavisos';
import { esWaId, personaDe, usuarioDe } from '../src/whatsappidentidad';
import { historialDe } from '../src/whatsappservicios';
import { mensajesDeParte, partesDeCuenta, suprimirConversaciones } from '../src/whatsapptramos';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
const SECRETO = 'secreto-de-la-app';
const DIA = 86_400_000;
const TEL = '34600112233';
const USU = 'ES.13491208655302741918';
const TABLAS = ['whatsapp_salida', 'whatsapp_messages', 'whatsapp_conversations', 'whatsapp_intentos', 'whatsapp_bloqueos', 'whatsapp_numbers', 'whatsapp_usuarios', 'whatsapp_verifications', 'whatsapp_acciones', 'whatsapp_ia_usos'];

let app: FastifyInstance;
let clave = '';
let cookie = '';
let codigo = '';
let ws = '';
let n = 0;

/** Lo que manda el bot: el aviso firmado de Meta y quién escribe. */
function mensaje(quien: { telefono?: string; usuario?: string; nombre?: string }, texto = 'Hola') {
  const wamid = `wamid.u${++n}`;
  const raw = { id: wamid, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: texto }, ...(quien.telefono ? { from: quien.telefono } : {}), ...(quien.usuario ? { from_user_id: quien.usuario } : {}) };
  const contacto = { profile: { name: 'María', ...(quien.nombre ? { username: quien.nombre } : {}) }, ...(quien.telefono ? { wa_id: quien.telefono } : {}), ...(quien.usuario ? { user_id: quien.usuario } : {}) };
  const cuerpo = JSON.stringify({ entry: [{ changes: [{ value: { contacts: [contacto], messages: [raw] } }] }] });
  return { waId: quien.telefono ?? quien.usuario!, wamid, prueba: { cuerpo: Buffer.from(cuerpo).toString('base64'), firma: `sha256=${crypto.createHmac('sha256', SECRETO).update(cuerpo).digest('hex')}` } };
}
async function bot(ruta: string, payload: object): Promise<{ status: number; json: Json }> {
  const r = await app.inject({ method: 'POST', url: `/api/whatsapp/bot/${ruta}`, headers: { authorization: `Bearer ${clave}` }, payload });
  return { status: r.statusCode, json: r.json() };
}
async function escribe(quien: Parameters<typeof mensaje>[0], texto = 'Hola') {
  const r = await bot('entrada', { ...mensaje(quien, texto), tipo: 'texto', texto });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json;
}
const ver = async (url: string): Promise<Json> => (await app.inject({ method: 'GET', url, headers: { cookie, 'sec-fetch-site': 'same-origin' } })).json();
const conversaciones = () => negocioAll<{ wa_id: string }>('SELECT wa_id FROM whatsapp_conversations ORDER BY wa_id').map((c) => c.wa_id);
/** Vincula a quien no enseña su teléfono con el código que recibe por correo. */
async function vincularPorCorreo(quien: Parameters<typeof mensaje>[0]) {
  expect((await bot('verificar', { ...mensaje(quien, codigo), codigoCliente: codigo })).json.resultado).toBe('pendiente');
  const seis = correo.enviados.at(-1)!.paragraphs.join(' ').match(/\b\d{6}\b/)![0];
  return (await bot('confirmar-codigo', { ...mensaje(quien, seis), codigo: seis })).json.resultado;
}

beforeAll(async () => {
  initDb();
  createUser('admin@nubimio.test', hashPassword('Clave-larga-123'), 'admin');
  const cuenta = createWorkspaceRow('Panadería Ruiz', { billing_email: 'maria@ruiz.test' });
  updateWorkspace(cuenta.id, { contact_phone: '600 11 22 33', contact_name: 'María' });
  ws = cuenta.id;
  codigo = getWorkspace(ws)!.client_code!;
  app = buildApp();
  await app.ready();
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'sec-fetch-site': 'same-origin' }, payload: { email: 'admin@nubimio.test', password: 'Clave-larga-123' } });
  cookie = String(r.headers['set-cookie']).split(';')[0];
  clave = generateWhatsappKey();
  negocioRun("INSERT INTO whatsapp_keys (id, name, key_hash, prefix, created_at, expires_at) VALUES ('wk_1', 'bot', ?, 'skw_', ?, ?)", hashWhatsapp(clave), Date.now(), Date.now() + DIA);
});
afterAll(async () => {
  await app.close();
  closeDb();
});
beforeEach(() => {
  for (const t of TABLAS) negocioRun(`DELETE FROM ${t}`);
  guardarAjustesWhatsapp({ ...AJUSTES_POR_DEFECTO, activo: true, adminNumber: '34699000111' });
  guardarSecretoWhatsapp('appSecret', SECRETO);
  correo.enviados = [];
});

describe('quien escribe sin enseñar su teléfono', () => {
  it('entra en la bandeja con su nombre de usuario y se le contesta a su identificador', async () => {
    const r = await escribe({ usuario: USU, nombre: 'maria.ruiz' });
    expect(r.identidad.estado).toBe('sin_verificar');
    expect(r.primeraVez).toBe(true);
    derivar(r.conversacion.id, 'Consulta');
    const lista = await ver('/api/whatsapp/bandeja');
    expect(JSON.stringify(lista)).toContain('"numero":"@maria.ruiz"');
    expect(JSON.stringify(lista)).not.toContain(USU);
    expect(JSON.stringify(await ver('/api/whatsapp/bandeja?buscar=maria.ruiz'))).toContain(r.conversacion.id);
    expect((await bot('salida-registro', { waId: USU, autor: 'bot', tipo: 'texto', texto: 'Hola, María' })).status).toBe(200);
    expect(negocioAll('SELECT id FROM whatsapp_messages WHERE wa_id = ?', USU)).toHaveLength(2);
  });

  it('sin nombre de usuario se dice que no se ve su teléfono', async () => {
    const r = await escribe({ usuario: USU });
    derivar(r.conversacion.id, 'Consulta');
    expect(JSON.stringify(await ver('/api/whatsapp/bandeja'))).toContain('"numero":"Sin teléfono visible"');
  });

  it('se identifica con el código por correo; el aviso no enseña su identificador entero', async () => {
    expect(await vincularPorCorreo({ usuario: USU })).toBe('vinculado');
    expect((await escribe({ usuario: USU })).identidad).toMatchObject({ estado: 'verificado', cuenta: { codigo } });
    const aviso = correo.enviados.at(-1)!.paragraphs.join(' ');
    expect(aviso).toContain('Se ha vinculado el usuario ···1918 a tu cuenta');
    expect(aviso).not.toContain(USU);
  });

  it('nadie habla por otro: el identificador sale del mensaje firmado', async () => {
    const m = mensaje({ usuario: USU });
    expect((await bot('entrada', { ...m, waId: 'ES.999', tipo: 'texto', texto: 'Hola' })).status).toBe(403);
    expect((await bot('entrada', { ...m, waId: TEL, tipo: 'texto', texto: 'Hola' })).status).toBe(403);
    expect((await bot('entrada', { ...m, waId: "ES.1' OR 1=1", tipo: 'texto', texto: 'Hola' })).status).toBe(400);
    expect(conversaciones()).toEqual([]);
    expect(['34600112233', USU].every(esWaId)).toBe(true);
    expect(['es.123', 'ES.', 'ES123', '0600112233', ''].some(esWaId)).toBe(false);
  });
});

describe('quien ya se conocía y después oculta su teléfono', () => {
  it('sigue con su cuenta y su conversación', async () => {
    expect((await bot('verificar', { ...mensaje({ telefono: TEL, usuario: USU }, codigo), codigoCliente: codigo })).json.resultado).toBe('vinculado');
    const antes = await escribe({ telefono: TEL, usuario: USU });
    expect(antes.identidad.estado).toBe('verificado');
    const despues = await escribe({ usuario: USU, nombre: 'maria.ruiz' });
    expect(despues.identidad).toMatchObject({ estado: 'verificado', cuenta: { codigo } });
    expect(despues.conversacion.id).toBe(antes.conversacion.id);
    expect(conversaciones()).toEqual([TEL]);
    expect(usuarioDe(TEL)).toEqual({ identificador: USU, nombre: 'maria.ruiz' });
  });

  it('su baja vale también sin su teléfono', async () => {
    await bot('verificar', { ...mensaje({ telefono: TEL, usuario: USU }, codigo), codigoCliente: codigo });
    await escribe({ telefono: TEL, usuario: USU });
    negocioRun('UPDATE whatsapp_conversations SET avisos_whatsapp = 1');
    await escribe({ usuario: USU }, 'BAJA');
    expect(negocioGet('SELECT avisos_whatsapp AS a FROM whatsapp_conversations WHERE wa_id = ?', TEL)).toEqual({ a: 0 });
  });

  it('un teléfono que cambia de manos no se lleva la cuenta, lo hablado ni lo que estaba a medias', async () => {
    await bot('verificar', { ...mensaje({ telefono: TEL, usuario: USU }, codigo), codigoCliente: codigo });
    const antes = await escribe({ telefono: TEL, usuario: USU }, 'Mi factura de enero');
    encolarSalida({ waId: TEL, texto: 'Respuesta', tipo: 'respuesta', conversationId: antes.conversacion.id, urgente: true });
    negocioRun("INSERT INTO whatsapp_acciones (id, tipo, params, workspace_id, wa_id, resumen, expires_at, created_at) VALUES ('a1', 'baja', '{}', ?, ?, 'Baja', ?, ?)", ws, TEL, Date.now() + DIA, Date.now());
    negocioRun("INSERT INTO whatsapp_verifications (id, wa_id, workspace_id, code_hash, expires_at, created_at) VALUES ('v1', ?, ?, 'x', ?, ?)", TEL, ws, Date.now() + DIA, Date.now());
    const m = mensaje({ telefono: TEL, usuario: 'ES.777' });
    const r = await bot('entrada', { ...m, tipo: 'texto', texto: 'Hola' });
    expect(r.json.identidad.estado).toBe('sin_verificar');
    expect(personaDe(USU)).toBe(USU);
    expect(personaDe('ES.777')).toBe(TEL);
    expect(historialDe(TEL, m.wamid)).toEqual([]);
    for (const t of ['whatsapp_acciones', 'whatsapp_verifications', 'whatsapp_numbers']) expect(negocioAll(`SELECT 1 FROM ${t}`), t).toEqual([]);
    expect(negocioGet('SELECT estado FROM whatsapp_salida')).toEqual({ estado: 'fallido' });
    // Lo que habló el titular anterior sigue siendo de su cuenta, y solo eso.
    const textos = partesDeCuenta(ws).flatMap(mensajesDeParte).map((x) => x.texto);
    expect(textos).toContain('Mi factura de enero');
    expect(textos).not.toContain('Hola');
    // Quien lo tenía, si oculta su teléfono, tampoco conserva la cuenta: se identifica otra vez.
    expect((await escribe({ usuario: USU })).identidad.estado).toBe('sin_verificar');
    // Y aunque quien lo tiene ahora conozca el código de cliente, el teléfono de la ficha ya no basta: el código va al correo.
    const v = await bot('verificar', { ...mensaje({ telefono: TEL, usuario: 'ES.777' }, codigo), codigoCliente: codigo });
    expect(v.json.resultado).toBe('pendiente');
    expect(correo.enviados.at(-1)?.paragraphs.join(' ')).toContain('Tu código de verificación de WhatsApp');
    // Si la cuenta cambia su teléfono, el nuevo sí vale.
    updateWorkspace(ws, { contact_phone: '600 55 66 77' });
    expect((await bot('verificar', { ...mensaje({ telefono: '34600556677' }, codigo), codigoCliente: codigo })).json.resultado).toBe('vinculado');
    updateWorkspace(ws, { contact_phone: '600 11 22 33' });
  });

  it('sin cuenta tampoco hereda lo hablado, y se elimina a los 30 días igual que antes', async () => {
    await escribe({ telefono: TEL, usuario: USU }, 'Quiero una web');
    const m = mensaje({ telefono: TEL, usuario: 'ES.777' });
    await bot('entrada', { ...m, tipo: 'texto', texto: 'Hola' });
    expect(historialDe(TEL, m.wamid)).toEqual([]);
    purgarWhatsapp(Date.now() + 31 * DIA);
    expect(conversaciones()).toEqual([]);
  });

  it('el nuevo titular con su cuenta ya vinculada la conserva en el teléfono', async () => {
    await escribe({ telefono: TEL, usuario: USU });
    expect(await vincularPorCorreo({ usuario: 'ES.777' })).toBe('vinculado');
    expect((await escribe({ telefono: TEL, usuario: 'ES.777' })).identidad).toMatchObject({ estado: 'verificado', cuenta: { codigo } });
  });

  it('recibir por primera vez el identificador de un teléfono conocido no lo desvincula', async () => {
    await bot('verificar', { ...mensaje({ telefono: TEL }, codigo), codigoCliente: codigo });
    expect((await escribe({ telefono: TEL, usuario: USU })).identidad.estado).toBe('verificado');
  });
});

describe('cuando por fin llega el teléfono de alguien', () => {
  it('su cuenta, su conversación y sus topes pasan a su teléfono', async () => {
    expect(await vincularPorCorreo({ usuario: USU })).toBe('vinculado');
    const antes = await escribe({ usuario: USU });
    negocioRun("INSERT INTO whatsapp_ia_usos (dia, wa_id, n) VALUES ('2027-01-01', ?, 3), ('2027-01-01', ?, 2)", USU, TEL);
    const despues = await escribe({ telefono: TEL, usuario: USU });
    expect(despues.conversacion.id).toBe(antes.conversacion.id);
    expect(despues.identidad.estado).toBe('verificado');
    expect(negocioAll("SELECT wa_id, n FROM whatsapp_ia_usos WHERE dia = '2027-01-01'")).toEqual([{ wa_id: TEL, n: 5 }]);
    for (const t of TABLAS.filter((x) => !['whatsapp_intentos', 'whatsapp_bloqueos', 'whatsapp_usuarios'].includes(x))) expect(negocioAll(`SELECT wa_id FROM ${t} WHERE wa_id = ?`, USU), t).toEqual([]);
  });

  it('vinculado sin conversación todavía, el vínculo pasa a su teléfono', async () => {
    expect(await vincularPorCorreo({ usuario: USU })).toBe('vinculado');
    negocioRun('DELETE FROM whatsapp_conversations');
    expect((await escribe({ telefono: TEL, usuario: USU })).identidad.estado).toBe('verificado');
  });

  it('con dos conversaciones, la suya sigue saliendo con los datos de su cuenta', async () => {
    await escribe({ telefono: TEL }, 'Desde el teléfono');
    expect(await vincularPorCorreo({ usuario: USU })).toBe('vinculado');
    await escribe({ usuario: USU }, 'Desde el usuario');
    expect((await escribe({ telefono: TEL, usuario: USU }, 'Con los dos')).identidad.estado).toBe('verificado');
    const textos = partesDeCuenta(ws).flatMap(mensajesDeParte).map((x) => x.texto);
    expect(textos).toEqual(expect.arrayContaining(['Desde el usuario', 'Con los dos']));
    negocioRun('DELETE FROM whatsapp_numbers');
    suprimirConversaciones(ws);
    expect(conversaciones()).toEqual([]);
  });

  it('el tope de la IA de quien no tiene cuenta y el bloqueo más largo también pasan', async () => {
    await escribe({ usuario: USU });
    negocioRun("INSERT INTO whatsapp_ia_usos (dia, wa_id, n) VALUES ('2027-01-01', ?, 9)", `sin:${USU}`);
    const hasta = Date.now() + DIA;
    for (const [clave, fin] of [[TEL, hasta], [USU, hasta - 1000]] as const) negocioRun("INSERT INTO whatsapp_bloqueos (clave, tipo, hasta, created_at) VALUES (?, 'verificacion', ?, 1)", clave, fin);
    await escribe({ telefono: TEL, usuario: USU });
    expect(negocioAll("SELECT wa_id, n FROM whatsapp_ia_usos WHERE dia = '2027-01-01'")).toEqual([{ wa_id: `sin:${TEL}`, n: 9 }]);
    expect(negocioAll("SELECT clave, hasta FROM whatsapp_bloqueos WHERE tipo = 'verificacion'")).toEqual([{ clave: TEL, hasta }]);
  });

  it('un bloqueo por probar códigos no se evita enseñando el teléfono', async () => {
    for (let i = 0; i < 6; i++) await bot('verificar', { ...mensaje({ usuario: USU }, 'NB-0000'), codigoCliente: 'NB-0000' });
    expect((await escribe({ usuario: USU })).identidad.estado).toBe('bloqueado');
    expect((await escribe({ telefono: TEL, usuario: USU })).identidad.estado).toBe('bloqueado');
  });

  it('si el teléfono ya tenía conversación, no se mezclan, pero la baja vale en las dos', async () => {
    await escribe({ telefono: TEL });
    const suya = await escribe({ usuario: USU });
    negocioRun('UPDATE whatsapp_conversations SET baja_at = 5 WHERE id = ?', suya.conversacion.id);
    await escribe({ telefono: TEL, usuario: USU });
    expect(conversaciones()).toEqual([TEL, USU]);
    expect(negocioGet('SELECT baja_at, avisos_whatsapp AS a FROM whatsapp_conversations WHERE wa_id = ?', TEL)).toEqual({ baja_at: 5, a: 0 });
  });
});

describe('lo que se guarda, se elimina', () => {
  it('con la conversación, al vencer el plazo', async () => {
    await escribe({ usuario: USU, nombre: 'maria.ruiz' });
    purgarWhatsapp(Date.now() + DIA);
    expect(usuarioDe(USU)).not.toBeNull();
    purgarWhatsapp(Date.now() + RETENCION_MENSAJES_MS + DIA);
    expect(negocioAll('SELECT * FROM whatsapp_usuarios')).toEqual([]);
  });

  it('con la cuenta, al suprimirla', async () => {
    expect(await vincularPorCorreo({ usuario: USU, nombre: 'maria.ruiz' })).toBe('vinculado');
    await escribe({ usuario: USU, nombre: 'maria.ruiz' });
    negocioRun('DELETE FROM whatsapp_numbers WHERE workspace_id = ?', ws);
    suprimirConversaciones(ws);
    expect(conversaciones()).toEqual([]);
    expect(negocioAll('SELECT * FROM whatsapp_usuarios')).toEqual([]);
  });
});
