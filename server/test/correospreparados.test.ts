/**
 * Correos preparados (`correospreparados.ts`): se envía exactamente lo revisado,
 * una sola vez, desde el buzón conectado y solo con la sesión del navegador.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { setSmtpSettings } from '../src/company';
import { config } from '../src/config';
import { ajustarEsperaReintentoMailway } from '../src/correo';
import { MAX_ENVIOS_DIA } from '../src/correospreparados';
import { closeDb, createUser, getUserByEmail, initDb, insertApiToken, listAudit, negocioAll, negocioRun, setSetting } from '../src/db';
import { RUTAS_GESTION } from '../src/gestionauth';
import { MAILWAY_SETTING } from '../src/mailway';
import { purgarPlazos } from '../src/plazos';
import { hashPassword, randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

type Json = any;
const MISMO_ORIGEN = { 'sec-fetch-site': 'same-origin' };
const RUTA = '/api/mail/preparados';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
const DIA = 86_400_000;

const envio = { llamadas: [] as { headers: Headers; body: Json }[], estado: 200 };
async function fetchFalso(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.origin === MW_BASE && url.pathname === '/v1/send') {
    envio.llamadas.push({ headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    const cuerpo = envio.estado === 200 ? { id: 'msg_1', status: 'sent', messageId: '<abc@mail>' } : { error: 'fuera de servicio' };
    return new Response(JSON.stringify(cuerpo), { status: envio.estado, headers: { 'content-type': 'application/json' } });
  }
  return fakeFetch(input, init);
}

let app: FastifyInstance;
let sesion: Record<string, string>;
let token: Record<string, string>;
let deOtro: Record<string, string>;

function tokenDe(userId: string): Record<string, string> {
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: userId, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secreto}` };
}
async function call(method: 'GET' | 'POST' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) {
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
  return { status: r.statusCode, json, raw: r.rawPayload, headers: r.headers };
}

let n = 0;
const borrador = (cambios: Json = {}): Json => ({
  para: 'ana@despacho.test',
  asunto: `Actualización de tu web ${++n}`,
  etiqueta: 'Actualización',
  titulo: 'Hemos actualizado tu web',
  parrafos: ['Buenas tardes:', 'Texto **reservado** del correo.', 'Un saludo,\nEl equipo de Nubimio'],
  sinFirma: true,
  pieBreve: true,
  adjunto: { nombre: 'Política de privacidad.pdf', contenido: PDF.toString('base64') },
  ...cambios,
});
async function preparar(cambios: Json = {}): Promise<Json> {
  const r = await call('POST', RUTA, token, borrador(cambios));
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json;
}
const enviar = (c: Json, headers = sesion, huella = c.huella) => call('POST', `${RUTA}/${c.id}/enviar`, headers, { huella });

beforeAll(async () => {
  initDb();
  vi.stubGlobal('fetch', vi.fn(fetchFalso));
  ajustarEsperaReintentoMailway(1);
  app = buildApp();
  await app.ready();
  const alta = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: MISMO_ORIGEN });
  sesion = { cookie: String(alta.headers['set-cookie']).split(';')[0], ...MISMO_ORIGEN };
  token = tokenDe(getUserByEmail('admin@example.com')!.id);
  deOtro = tokenDe(createUser('otra@example.com', hashPassword('contraseña1'), 'member').id);
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});
beforeEach(() => {
  envio.llamadas = [];
  envio.estado = 200;
  // Cada prueba empieza sin envíos en las últimas 24 horas.
  negocioRun('UPDATE correos_preparados SET enviado_at = 1 WHERE enviado_at IS NOT NULL');
});

it('sin un buzón de Mailway conectado no se prepara nada', async () => {
  const r = await call('POST', RUTA, token, borrador());
  expect([r.status, r.json.code]).toEqual([409, 'mailway_not_connected']);

  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  mw.clients.push({ id: 'cli_1', name: 'Nubimio', slug: 'nubimio', externalRef: null, suspended: false, planId: 'pln_1' });
  mw.domains.push({ id: 'dom_1', clientId: 'cli_1', domain: 'nubimio.test', status: 'active', ownershipVerifiedAt: 1 });
  mw.mailboxes.push({
    id: 'box_1', domainId: 'dom_1', domain: 'nubimio.test', localPart: 'hola', email: 'hola@nubimio.test',
    displayName: 'Nubimio', quotaMb: 100, status: 'active', usedBytes: null,
  });
  const c = await call('POST', '/api/mail/mailway/connect', sesion, { clientId: 'cli_1', mailboxId: 'box_1' });
  expect(c.status).toBe(200);
});

describe('acceso', () => {
  it('solo la administración, y enviar solo con la sesión del navegador', async () => {
    const c = await preparar();
    expect((await call('GET', RUTA, deOtro)).status).toBe(403);
    expect((await call('GET', RUTA, {})).status).toBe(401);
    expect((await enviar(c, token)).status).toBe(403);
    expect((await enviar(c, deOtro)).status).toBe(403);
    expect(envio.llamadas).toHaveLength(0);
    expect([...RUTAS_GESTION].filter((r) => r.includes('/mail/preparados'))).toEqual([]);
  });
});

describe('revisión y envío', () => {
  it('envía una sola vez lo que enseña la vista previa, con su adjunto', async () => {
    const c = await preparar();
    const v = await call('GET', `${RUTA}/${c.id}`, sesion);
    expect(v.json).toMatchObject({ estado: 'borrador', de: 'hola@nubimio.test', para: 'ana@despacho.test', huella: c.huella });
    expect(v.json.html).toContain('data:image/png;base64,');
    expect(v.json.html).not.toContain('cid:');
    expect(v.json.texto.match(/El equipo de Nubimio/g)).toHaveLength(1);
    const pdf = await call('GET', `${RUTA}/${c.id}/pdf`, sesion);
    expect(pdf.raw.equals(PDF)).toBe(true);
    expect(pdf.headers['content-disposition']).toMatch(/^attachment/);

    // Dos pulsaciones a la vez: solo una sale.
    const dos = await Promise.all([enviar(c), enviar(c)]);
    expect(dos.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(dos.find((r) => r.status === 200)!.json).toMatchObject({ estado: 'enviado', messageId: '<abc@mail>' });
    expect((await enviar(c)).json.code).toBe('already_used');
    expect(envio.llamadas).toHaveLength(1);
    const { body, headers } = envio.llamadas[0];
    expect(body.to).toEqual(['ana@despacho.test']);
    expect(body.replyTo).toBe('hola@nubimio.test');
    expect(body.text).toBe(v.json.texto);
    expect(body.attachments.at(-1)).toMatchObject({ filename: 'Política de privacidad.pdf', contentType: 'application/pdf', content: PDF.toString('base64') });
    expect(headers.get('idempotency-key')).toContain(c.id);
  });

  it('el mismo correo no se prepara dos veces, ni después de enviarlo', async () => {
    const datos = borrador();
    const c = (await call('POST', RUTA, token, datos)).json;
    expect((await call('POST', RUTA, token, datos)).json.code).toBe('duplicate');
    await enviar(c);
    expect((await call('POST', RUTA, token, datos)).json.code).toBe('duplicate');
  });

  it('otra huella, otro remitente o un contenido cambiado no salen', async () => {
    const c = await preparar();
    expect((await enviar(c, sesion, 'a'.repeat(64))).json.code).toBe('changed');
    negocioRun("UPDATE correos_preparados SET destinatario = 'otra@persona.test' WHERE id = ?", c.id);
    expect((await enviar(c)).json.code).toBe('changed');

    const d = await preparar();
    const f = path.join(config.dataDir, 'correos', `${d.id}-contenido.enc`);
    const crudo = fs.readFileSync(f);
    crudo[crudo.length - 1] ^= 1;
    fs.writeFileSync(f, crudo);
    expect((await enviar(d)).json.code).toBe('unreadable');
    expect(envio.llamadas).toHaveLength(0);
  });

  it('un fallo no se repite ni sale por el SMTP de respaldo', async () => {
    setSmtpSettings({ host: 'smtp.test', port: 587, security: 'starttls', user: 'u', pass: 'p', from: 'otro@nubimio.test' } as Json);
    const c = await preparar();
    envio.estado = 503;
    const r = await enviar(c);
    expect(r.json).toMatchObject({ estado: 'fallido' });
    expect(r.json.error).not.toContain('SMTP');
    // Los reintentos de la misma llamada llevan la misma clave: Mailway no los duplica.
    expect(new Set(envio.llamadas.map((l) => l.headers.get('idempotency-key'))).size).toBe(1);
    envio.estado = 200;
    expect((await enviar(c)).json.code).toBe('already_used');
  });

  it('tope de envíos en 24 horas', async () => {
    for (let i = 0; i < MAX_ENVIOS_DIA; i++) expect((await enviar(await preparar())).status).toBe(200);
    const c = await preparar();
    const r = await enviar(c);
    expect([r.status, r.json.code]).toEqual([429, 'daily_limit']);
    expect((await call('GET', `${RUTA}/${c.id}`, sesion)).json.estado).toBe('borrador');
  });

  it('descartado no se puede enviar y su contenido desaparece', async () => {
    const c = await preparar();
    expect((await call('DELETE', `${RUTA}/${c.id}`, token)).json).toMatchObject({ estado: 'descartado', disponible: false });
    expect((await enviar(c)).json.code).toBe('already_used');
    expect((await call('GET', `${RUTA}/${c.id}`, sesion)).status).toBe(410);
    expect(fs.readdirSync(path.join(config.dataDir, 'correos')).filter((x) => x.startsWith(c.id))).toEqual([]);
  });
});

it('valida destinatario, saltos de línea y PDF', async () => {
  for (const mal of [
    { para: 'a@b.test, c@d.test' },
    { asunto: 'Hola\r\nBcc: otro@d.test' },
    { parrafos: [] },
    { otro: 1 },
    { adjunto: { nombre: 'a.exe', contenido: PDF.toString('base64') } },
    { adjunto: { nombre: 'a.pdf', contenido: Buffer.from('MZ no es un PDF').toString('base64') } },
  ]) {
    expect((await call('POST', RUTA, token, borrador(mal))).status, JSON.stringify(mal)).toBe(400);
  }
});

it('ni la base ni la auditoría guardan el texto, y la auditoría tampoco la dirección', async () => {
  const c = await preparar({ para: 'privada@despacho.test' });
  await enviar(c);
  expect(JSON.stringify(negocioAll('SELECT * FROM correos_preparados'))).not.toContain('reservado');
  const crudo = fs.readFileSync(path.join(config.dataDir, 'correos', `${c.id}-contenido.enc`));
  expect(crudo.includes('reservado')).toBe(false);
  const actividad = listAudit({ limit: 200 }).filter((a) => a.action.startsWith('mail_draft_'));
  expect(actividad.some((a) => a.action === 'mail_draft_sent')).toBe(true);
  expect(JSON.stringify(actividad)).not.toMatch(/privada@despacho|reservado/);
});

it('borra el contenido a los 30 días y la fila a los 12 meses', async () => {
  const c = await preparar();
  purgarPlazos(Date.now() + 29 * DIA);
  expect((await call('GET', `${RUTA}/${c.id}`, sesion)).status).toBe(200);
  purgarPlazos(Date.now() + 31 * DIA);
  expect(negocioAll('SELECT estado, vaciado_at IS NOT NULL AS v FROM correos_preparados WHERE id = ?', c.id)).toEqual([{ estado: 'descartado', v: 1 }]);
  expect(fs.readdirSync(path.join(config.dataDir, 'correos'))).toEqual([]);
  purgarPlazos(Date.now() + 370 * DIA);
  expect(negocioAll('SELECT 1 FROM correos_preparados')).toEqual([]);
});
