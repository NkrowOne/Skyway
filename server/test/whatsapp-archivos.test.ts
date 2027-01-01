/**
 * Imágenes, stickers y audios de WhatsApp: qué se descarga de Meta y qué no, cómo se
 * sirven en la bandeja, los topes, y que se eliminan y se exportan cuando toca.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { tipoAudio } from '../src/audiocomprobado';
import { config } from '../src/config';
import { cambiarEstadoCaptacion, closeDb, createUser, createWorkspaceRow, getCaptacionOportunidad, guardarCaptacionOportunidad, initDb, insertApiToken, negocioAll, negocioGet, negocioRun } from '../src/db';
import { hashPassword, randomToken } from '../src/util';
import { generateWhatsappKey, hashWhatsapp } from '../src/whatsappauth';
import { AUDIOS_AL_DIA, MAX_NUMERO_BYTES, MAX_TOTAL_BYTES, anotarArchivo, archivosDeCuenta, descargarArchivos, purgarArchivos, suprimirArchivosDeCuenta } from '../src/whatsapparchivos';
import { quitarNumero, registrarEntrada } from '../src/whatsapp';
import { guardarAjustesWhatsapp, guardarSecretoWhatsapp, leerAjustesWhatsapp } from '../src/whatsappavisos';
import { comprobarPrueba } from '../src/whatsappprueba';
import { bandejaWhatsappTick } from '../src/whatsappresumen';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
const DIA = 86_400_000;
const MB = 1024 * 1024;
const WA = '34600000001';
const ADMIN_WA = '34699000111';
const TOKEN = 'token-de-meta';
const SECRETO = 'secreto-de-la-app';
const LOOKASIDE = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1&hash=abc';

const u16 = (x: number) => Buffer.from([x >> 8, x & 0xff]);
/** Un JPEG mínimo con un dato oculto delante de la imagen. */
const jpeg = (lado = 600) =>
  Buffer.concat([
    Buffer.from('ffd8ffe1000a', 'hex'), Buffer.from('SECRETO!'), Buffer.from('ffc0000b08', 'hex'), u16(lado), u16(lado),
    Buffer.from('01011100', 'hex'), Buffer.from('ffda0004bbbb', 'hex'), Buffer.alloc(16, 0x11), Buffer.from('ffd9', 'hex'),
  ]);
const ogg = (largo = 1000) => Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('OpusHead'), Buffer.alloc(largo, 7)]);
const caja = (clase: string) => Buffer.concat([Buffer.from('hdlr'), Buffer.alloc(8), Buffer.from(clase), Buffer.alloc(16)]);
const mp4 = (...clases: string[]) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypM4A '), Buffer.alloc(16), ...clases.map(caja)]);

let app: FastifyInstance;
let cookie = '';
let token = '';
let claveBot = '';
let n = 0;
/** Lo que se ha pedido fuera, y lo que contesta Meta. */
let pedidas: { url: string; autorizacion: string | null; redirect?: string }[] = [];
let meta: { url: string; archivo: () => Response };

async function call(method: 'GET' | 'POST' | 'DELETE', url: string, headers: Record<string, string> = { cookie, 'sec-fetch-site': 'same-origin' }, body?: unknown) {
  const r = await app.inject({ method, url, headers: body ? { ...headers, 'content-type': 'application/json' } : headers, payload: body ? JSON.stringify(body) : undefined });
  return { status: r.statusCode, headers: r.headers, datos: r.rawPayload, json: () => r.json() as Json };
}

const fila = (id: string) => negocioGet<Json>('SELECT * FROM whatsapp_archivos WHERE id = ?', id);
const carpeta = () => { const c = path.join(config.dataDir, 'whatsapp'); return fs.existsSync(c) ? fs.readdirSync(c) : []; };

/** Llega un mensaje con un archivo, sin descargarlo todavía. */
function llega(clase: 'imagen' | 'sticker' | 'audio' | 'video' | 'documento', o: { waId?: string; at?: number; nombre?: string; pie?: string } = {}) {
  const wamid = `wamid.a${++n}`;
  const waId = o.waId ?? WA;
  const conv = registrarEntrada({ waId, wamid, tipo: 'otro' }, o.at ?? Date.now()).conversacion.id;
  anotarArchivo(waId, wamid, { clase, mediaId: String(1000 + n), nombre: o.nombre ?? null, pie: o.pie ?? '' }, o.at ?? Date.now());
  const id = negocioGet<{ id: string }>('SELECT a.id FROM whatsapp_archivos a JOIN whatsapp_messages m ON m.id = a.message_id WHERE m.wamid = ?', wamid)?.id ?? '';
  return { conv, id, wamid, url: `/api/whatsapp/bandeja/${conv}/archivos/${id}` };
}
async function recibido(clase: 'imagen' | 'sticker' | 'audio', datos: Buffer) {
  meta.archivo = () => new Response(new Uint8Array(datos));
  const a = llega(clase);
  await descargarArchivos();
  return a;
}

/** El aviso firmado de Meta, como lo reenvía el bot. */
function prueba(wamid: string, mensaje: Record<string, unknown>) {
  const cuerpo = Buffer.from(JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ from: WA, id: wamid, timestamp: String(Math.floor(Date.now() / 1000)), ...mensaje }] } }] }] }));
  return { cuerpo: cuerpo.toString('base64'), firma: `sha256=${crypto.createHmac('sha256', SECRETO).update(cuerpo).digest('hex')}` };
}

beforeAll(async () => {
  initDb();
  app = await buildApp();
  await app.ready();
  const admin = createUser('admin@nubimio.test', hashPassword('Clave-larga-123'), 'admin');
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'sec-fetch-site': 'same-origin' }, payload: { email: 'admin@nubimio.test', password: 'Clave-larga-123' } });
  cookie = r.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  token = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'agente', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  claveBot = generateWhatsappKey();
  negocioRun("INSERT INTO whatsapp_keys (id, name, key_hash, prefix, created_at, expires_at) VALUES ('wk_1', 'bot', ?, 'skw_', ?, ?)", hashWhatsapp(claveBot), Date.now(), Date.now() + DIA);
});
afterAll(async () => {
  await app.close();
  closeDb();
});
beforeEach(() => {
  for (const t of ['whatsapp_conversations', 'whatsapp_numbers', 'whatsapp_salida']) negocioRun(`DELETE FROM ${t}`);
  fs.rmSync(path.join(config.dataDir, 'whatsapp'), { recursive: true, force: true });
  guardarAjustesWhatsapp({ ...leerAjustesWhatsapp(), activo: true, adminNumber: ADMIN_WA, phoneNumberId: '555' });
  guardarSecretoWhatsapp('token', TOKEN);
  guardarSecretoWhatsapp('appSecret', SECRETO);
  pedidas = [];
  meta = { url: LOOKASIDE, archivo: () => new Response(new Uint8Array(jpeg())) };
  vi.stubGlobal('fetch', async (url: string | URL, o: RequestInit = {}) => {
    pedidas.push({ url: String(url), autorizacion: new Headers(o.headers).get('authorization'), redirect: o.redirect });
    return String(url).startsWith('https://graph.facebook.com/') ? Response.json({ url: meta.url, mime_type: 'text/html' }) : meta.archivo();
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('audio por su contenido', () => {
  it('reconoce lo que reproduce un navegador y nada más', () => {
    const con = (hex: string) => Buffer.concat([Buffer.from(hex, 'hex'), Buffer.alloc(64)]);
    expect(tipoAudio(ogg())).toBe('audio/ogg');
    expect(tipoAudio(con('494433'))).toBe('audio/mpeg');
    expect(tipoAudio(con('fffb9000'))).toBe('audio/mpeg');
    expect(tipoAudio(con('fff15080'))).toBe('audio/aac');
    expect(tipoAudio(mp4('soun'))).toBe('audio/mp4');
    expect(tipoAudio(mp4('soun', 'vide'))).toBeNull();
    expect(tipoAudio(mp4())).toBeNull();
    expect(tipoAudio(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(24), Buffer.from('theora'), Buffer.alloc(64)]))).toBeNull();
    expect(tipoAudio(Buffer.from(`#!AMR\n${'x'.repeat(64)}`))).toBeNull();
    expect(tipoAudio(Buffer.from(`<html><script>alert(1)</script>${' '.repeat(64)}`))).toBeNull();
    expect(tipoAudio(jpeg())).toBeNull();
    expect(tipoAudio(Buffer.alloc(0))).toBeNull();
  });
});

describe('descarga', () => {
  it('el mensaje firmado se contesta sin esperar a Meta, con su pie como texto', async () => {
    let soltar = () => {};
    const espera = new Promise<void>((r) => (soltar = r));
    const normal = globalThis.fetch;
    vi.stubGlobal('fetch', async (u: string, o: RequestInit) => (await espera, normal(u, o)));
    const wamid = `wamid.b${++n}`;
    const r = await call('POST', '/api/whatsapp/bot/entrada', { authorization: `Bearer ${claveBot}` }, {
      waId: WA, wamid, tipo: 'otro', prueba: prueba(wamid, { type: 'image', image: { id: '90919293949596979', mime_type: 'image/svg+xml', caption: 'El horario nuevo' } }),
    });
    expect(r.status).toBe(200);
    const conv = r.json().conversacion.id;
    const pendiente = (await call('GET', `/api/whatsapp/bandeja/${conv}`)).json().mensajes[0];
    expect(pendiente).toMatchObject({ texto: 'El horario nuevo', archivo: { clase: 'imagen', estado: 'pendiente', tipo: null } });
    soltar();
    await vi.waitFor(async () => expect((await call('GET', `/api/whatsapp/bandeja/${conv}`)).json().mensajes[0].archivo).toMatchObject({ estado: 'guardado', tipo: 'image/jpeg' }));
    expect(pedidas.map((p) => p.url)).toEqual([expect.stringMatching(/^https:\/\/graph\.facebook\.com\/v[\d.]+\/90919293949596979\?phone_number_id=555$/), LOOKASIDE]);
    expect(pedidas.every((p) => p.autorizacion === `Bearer ${TOKEN}` && p.redirect === 'error')).toBe(true);
    const cuerpo = JSON.stringify((await call('GET', `/api/whatsapp/bandeja/${conv}`)).json());
    for (const secreto of [TOKEN, '90919293949596979', 'lookaside', 'sha256']) expect(cuerpo).not.toContain(secreto);
  });

  it('un «no» debajo de una imagen registra la baja de un negocio con propuesta', async () => {
    guardarCaptacionOportunidad({ slug: 'ruiz', id_fuente: null, nombre: 'Bar Ruiz', estado: 'maqueta', datos: JSON.stringify({ telefono: '600000001', correo: 'hola@ruiz.test' }) });
    cambiarEstadoCaptacion('ruiz', 'maqueta', 'presentada');
    const wamid = `wamid.b${++n}`;
    const r = await call('POST', '/api/whatsapp/bot/entrada', { authorization: `Bearer ${claveBot}` }, {
      waId: WA, wamid, tipo: 'otro', prueba: prueba(wamid, { type: 'image', image: { id: '778', caption: 'No me interesa, gracias.' } }),
    });
    expect(r.json().conversacion.estado).toBe('persona');
    expect(getCaptacionOportunidad('ruiz')).toMatchObject({ no_contactar: 1, estado: 'descartada' });
    expect(negocioGet('SELECT texto FROM whatsapp_messages WHERE wamid = ?', wamid)).toEqual({ texto: 'No me interesa, gracias.' });
    await vi.waitFor(() => expect(carpeta()).toHaveLength(1));
    negocioRun('DELETE FROM captacion_oportunidades');
  });

  it('un identificador que no es de Meta no se anota, y el nombre de un documento llega limpio', () => {
    const lee = (mensaje: Record<string, unknown>) => comprobarPrueba(prueba('wamid.z', mensaje), { waId: WA, wamid: 'wamid.z' }).archivo;
    expect(lee({ type: 'image', image: { id: '1/../../me' } })).toBeNull();
    expect(lee({ type: 'image' })).toBeNull();
    expect(lee({ type: 'constructor', constructor: { id: '1' } })).toBeNull();
    expect(lee({ type: 'document', document: { id: '1', filename: 'factura\u202efdp.exe\n' } })).toEqual({ clase: 'documento', mediaId: '1', nombre: 'facturafdp.exe', pie: '' });
  });

  it('nunca envía el token a otra dirección', async () => {
    for (const url of ['https://lookaside.fbsbx.com.malo.test/a', 'http://lookaside.fbsbx.com/a', 'https://lookaside.fbsbx.com:8443/a', 'https://x@lookaside.fbsbx.com/a', 'https://169.254.169.254/', 'nada']) {
      meta.url = url;
      const { id } = llega('imagen');
      pedidas = [];
      await descargarArchivos();
      expect(pedidas.map((p) => new URL(p.url).hostname), url).toEqual(['graph.facebook.com']);
      expect(fila(id)).toMatchObject({ estado: 'pendiente', intentos: 1 });
      negocioRun('DELETE FROM whatsapp_archivos');
    }
  });

  it('lo que no es lo que dice ser, o es demasiado grande, queda sin guardar y no se repite', async () => {
    const casos: ['imagen' | 'sticker' | 'audio', Buffer, string][] = [
      ['imagen', Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>${' '.repeat(64)}`), 'formato'],
      ['imagen', jpeg(20_000), 'tamano'],
      ['imagen', Buffer.concat([jpeg(), Buffer.alloc(5 * MB)]), 'tamano'],
      ['sticker', Buffer.concat([jpeg(), Buffer.alloc(500 * 1024)]), 'tamano'],
      ['audio', jpeg(), 'formato'],
      ['audio', ogg(16 * MB), 'tamano'],
    ];
    for (const [clase, datos, motivo] of casos) {
      const { id } = await recibido(clase, datos);
      expect(fila(id), `${clase} ${motivo}`).toMatchObject({ estado: 'no_disponible', motivo });
    }
    expect(carpeta()).toEqual([]);
  });

  it('corta la descarga al pasar el tope, sin leer el resto', async () => {
    let servidos = 0;
    let cancelada = false;
    const sinFin = new ReadableStream<Uint8Array>({
      pull(c) { servidos += MB; c.enqueue(new Uint8Array(MB)); },
      cancel() { cancelada = true; },
    });
    meta.archivo = () => new Response(sinFin);
    const { id } = llega('imagen');
    await descargarArchivos();
    expect(fila(id)).toMatchObject({ estado: 'no_disponible', motivo: 'tamano' });
    expect(cancelada).toBe(true);
    expect(servidos).toBeLessThan(10 * MB);
  });

  it('si Meta falla se repite más tarde, y tras cinco intentos se da por perdido', async () => {
    meta.archivo = () => new Response('', { status: 500 });
    const { id } = llega('audio');
    let ahora = Date.now();
    await descargarArchivos(ahora);
    await descargarArchivos(ahora);
    expect(fila(id)).toMatchObject({ estado: 'pendiente', intentos: 1 });
    for (let i = 0; i < 4; i++) await descargarArchivos((ahora += 4 * 3_600_000));
    expect(fila(id)).toMatchObject({ estado: 'no_disponible', motivo: 'descarga' });
  });

  it('un vídeo y un documento, solo tipo y nombre; lo de la administración no se anota', async () => {
    const doc = llega('documento', { nombre: 'carta.pdf' });
    const video = llega('video');
    expect(llega('imagen', { waId: ADMIN_WA }).id).toBe('');
    await descargarArchivos();
    expect(pedidas).toEqual([]);
    expect(fila(doc.id)).toMatchObject({ estado: 'solo_nombre', nombre: 'carta.pdf' });
    expect((await call('GET', video.url)).status).toBe(404);
  });

  it('el tope de audios es por número y día, y eliminar uno no lo amplía', async () => {
    for (let i = 0; i < AUDIOS_AL_DIA; i++) llega('audio');
    expect(fila(llega('audio').id)).toMatchObject({ estado: 'no_disponible', motivo: 'tope' });
    expect(fila(llega('audio', { waId: '34600000002' }).id).estado).toBe('pendiente');
    expect(fila(llega('imagen').id).estado).toBe('pendiente');
    negocioRun('DELETE FROM whatsapp_archivos');

    const primero = await recibido('audio', ogg());
    negocioRun('UPDATE whatsapp_archivos SET bytes = ? WHERE id = ?', 50 * MB - 10, primero.id);
    expect((await call('DELETE', primero.url)).status).toBe(200);
    expect(fila((await recibido('audio', ogg())).id)).toMatchObject({ estado: 'no_disponible', motivo: 'tope' });
  });

  it('un número no puede ocupar el sitio de los demás, y ni se pide a Meta', async () => {
    const primera = await recibido('imagen', jpeg());
    negocioRun('UPDATE whatsapp_archivos SET bytes = ? WHERE id = ?', MAX_NUMERO_BYTES - MB, primera.id);
    pedidas = [];
    expect(fila((await recibido('imagen', jpeg())).id)).toMatchObject({ estado: 'no_disponible', motivo: 'tope' });
    expect(pedidas).toEqual([]);
    const otro = llega('imagen', { waId: '34600000002' });
    await descargarArchivos();
    expect(fila(otro.id).estado).toBe('guardado');
    // Al eliminar lo suyo vuelve a tener sitio.
    await call('DELETE', primera.url);
    expect(fila((await recibido('imagen', jpeg())).id).estado).toBe('guardado');
  });

  it('sin sitio no se pide a Meta, avisa y se repite cuando lo hay, hasta 6 días', async () => {
    const lleno = llega('imagen', { waId: '34600000003' });
    negocioRun("UPDATE whatsapp_archivos SET estado = 'guardado', bytes = ? WHERE id = ?", MAX_TOTAL_BYTES - MB, lleno.id);
    const [a, b] = [llega('imagen'), llega('audio')];
    const ahora = Date.now();
    for (let i = 0; i < 8; i++) await descargarArchivos(ahora + i * 4 * 3_600_000);
    expect(pedidas).toEqual([]);
    expect(fila(a.id)).toMatchObject({ estado: 'pendiente', motivo: 'sin_sitio', intentos: 0 });
    expect(negocioGet("SELECT title FROM alerts WHERE type = 'whatsapp_archivos'")).toEqual({ title: 'Archivos de WhatsApp detenidos' });
    negocioRun('UPDATE whatsapp_archivos SET created_at = ? WHERE id = ?', ahora - 7 * DIA, b.id);
    await descargarArchivos(ahora + 2 * DIA);
    expect(fila(b.id)).toMatchObject({ estado: 'no_disponible', motivo: 'sin_sitio' });
    negocioRun('UPDATE whatsapp_archivos SET bytes = 1 WHERE id = ?', lleno.id);
    await descargarArchivos(ahora + 3 * DIA);
    expect(fila(a.id)).toMatchObject({ estado: 'guardado', motivo: null });
  });
});

describe('ver y eliminar', () => {
  it('se sirve cifrado en el disco, sin datos ocultos y con las cabeceras cerradas', async () => {
    const a = await recibido('imagen', jpeg());
    const r = await call('GET', a.url);
    expect(r.status).toBe(200);
    expect(r.headers).toMatchObject({
      'content-type': 'image/jpeg', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'", 'content-disposition': 'inline',
    });
    expect(r.datos.includes('SECRETO!')).toBe(false);
    const [fichero] = carpeta();
    expect(fs.readFileSync(path.join(config.dataDir, 'whatsapp', fichero)).includes(r.datos)).toBe(false);
  });

  it('un audio se puede pedir por tramos', async () => {
    const datos = ogg();
    const a = await recibido('audio', datos);
    const pedir = (range: string) => call('GET', a.url, { cookie, range });
    const t = await pedir('bytes=10-19');
    expect([t.status, t.headers['content-range'], t.headers['content-type'], t.headers['cache-control']]).toEqual([206, `bytes 10-19/${datos.length}`, 'audio/ogg', 'private, no-store']);
    expect(t.datos.equals(datos.subarray(10, 20))).toBe(true);
    expect((await pedir('bytes=1000-')).datos.equals(datos.subarray(1000))).toBe(true);
    expect((await pedir('bytes=-5')).datos.equals(datos.subarray(-5))).toBe(true);
    expect((await pedir('bytes=0-999999')).headers['content-range']).toBe(`bytes 0-${datos.length - 1}/${datos.length}`);
    for (const fuera of [`bytes=${datos.length}-`, 'bytes=9-3', 'bytes=-0']) expect((await pedir(fuera)).status, fuera).toBe(416);
    for (const entero of ['bytes=0-1,5-6', 'bytes=-', 'lineas=1-2']) expect((await pedir(entero)).status, entero).toBe(200);
  });

  it('solo con la sesión de un administrador y en su conversación', async () => {
    const a = await recibido('imagen', jpeg());
    const otra = registrarEntrada({ waId: '34600000009', wamid: `wamid.o${++n}`, tipo: 'texto', texto: 'Hola' }).conversacion.id;
    expect((await call('GET', a.url, {})).status).toBe(401);
    for (const metodo of ['GET', 'DELETE'] as const) {
      expect((await call(metodo, a.url, { authorization: `Bearer ${token}` })).status).toBe(403);
      expect((await call(metodo, `/api/whatsapp/bandeja/${otra}/archivos/${a.id}`)).status).toBe(404);
    }
    expect(carpeta()).toHaveLength(1);
  });

  it('al eliminarlo desaparecen el fichero y lo que lo identifica', async () => {
    const a = await recibido('imagen', jpeg());
    expect((await call('DELETE', a.url)).status).toBe(200);
    expect(carpeta()).toEqual([]);
    expect(fila(a.id)).toMatchObject({ estado: 'eliminado', media_id: '', sha256: null });
    expect((await call('GET', a.url)).status).toBe(404);
  });

  it('a los 30 días se elimina, también el nombre de un documento, y el mensaje sigue', async () => {
    const a = await recibido('audio', ogg());
    const doc = llega('documento', { nombre: 'carta.pdf' });
    purgarArchivos(Date.now() + 29 * DIA);
    expect(fila(a.id).estado).toBe('guardado');
    purgarArchivos(Date.now() + 31 * DIA);
    expect(fila(a.id).estado).toBe('eliminado');
    expect(fila(doc.id)).toMatchObject({ estado: 'eliminado', nombre: null });
    expect(carpeta()).toEqual([]);
    expect(negocioAll('SELECT id FROM whatsapp_messages')).toHaveLength(2);
  });

  it('si la conversación se elimina mientras se descarga, no queda el fichero', async () => {
    meta.archivo = () => { negocioRun('DELETE FROM whatsapp_conversations'); return new Response(new Uint8Array(jpeg())); };
    llega('imagen');
    await descargarArchivos();
    expect(carpeta()).toEqual([]);
  });

  it('con la cuenta: sale en su exportación y se elimina al suprimirla', async () => {
    const ws = createWorkspaceRow('Panadería');
    negocioRun("INSERT INTO whatsapp_numbers (id, workspace_id, wa_id, method, verified_at, created_at) VALUES ('wan_1', ?, ?, 'telefono', 1, 1)", ws.id, WA);
    const a = await recibido('audio', ogg());
    negocioRun('UPDATE whatsapp_conversations SET workspace_id = ? WHERE id = ?', ws.id, a.conv);
    const [suyo] = archivosDeCuenta(ws.id);
    expect(suyo.nombre).toBe(`audio-${a.id}.ogg`);
    expect((await suyo.leer()).equals(ogg())).toBe(true);
    // Sigue siendo suyo cuando deja el número, y no de quien lo tenga después.
    quitarNumero(ws.id, 'wan_1');
    const otra = createWorkspaceRow('Zapatería');
    negocioRun('UPDATE whatsapp_conversations SET workspace_id = ? WHERE id = ?', otra.id, a.conv);
    expect([archivosDeCuenta(ws.id).length, archivosDeCuenta(otra.id).length]).toEqual([1, 0]);
    expect(suprimirArchivosDeCuenta(ws.id)).toBe(1);
    expect(archivosDeCuenta(ws.id)).toEqual([]);
    expect(carpeta()).toEqual([]);
  });

  it('al eliminar la cuenta desde el panel se eliminan los suyos', async () => {
    const ws = createWorkspaceRow('Floristería');
    const a = await recibido('imagen', jpeg());
    negocioRun('UPDATE whatsapp_conversations SET workspace_id = ? WHERE id = ?', ws.id, a.conv);
    expect((await call('DELETE', `/api/workspaces/${ws.id}`)).status).toBe(200);
    expect(fila(a.id).estado).toBe('eliminado');
    expect(carpeta()).toEqual([]);
  });

  it('si no se puede eliminar lo vencido, avisa y el resto del ciclo sigue', async () => {
    const a = await recibido('imagen', jpeg());
    const borrar = vi.spyOn(fs, 'rmSync').mockImplementation(() => { throw new Error('disco'); });
    await bandejaWhatsappTick(Date.now() + 31 * DIA);
    borrar.mockRestore();
    expect(fila(a.id).estado).toBe('guardado');
    expect(negocioGet("SELECT title FROM alerts WHERE title LIKE '%sin eliminar'")).toEqual({ title: 'Archivos de WhatsApp sin eliminar' });
    await bandejaWhatsappTick(Date.now() + 31 * DIA);
    expect(fila(a.id).estado).toBe('eliminado');
  });
});
