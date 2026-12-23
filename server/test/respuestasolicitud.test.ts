/**
 * Contestar una solicitud desde el panel (`respuestasolicitud.ts`): siempre con la
 * plantilla de Nubimio, igual que en la vista previa, y solo una persona.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { canSendMail } from '../src/brandmail';
import { ajustarEsperaReintentoMailway } from '../src/correo';
import { closeDb, getUserByEmail, initDb, insertApiToken, listAudit, setSetting } from '../src/db';
import { MAILWAY_SETTING } from '../src/mailway';
import { createRequest, getRequest } from '../src/requests';
import { comprobarTexto, vistaDeRespuesta } from '../src/respuestamarca';
import { randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

type Json = any;
const MISMO_ORIGEN = { 'sec-fetch-site': 'same-origin' };
const TEXTO = 'Hola, Ana:\n\nSí, <incluye> el dominio: https://nubimio.com/precios?a=1&b=2.\n\nUn saludo,\nEl equipo de Nubimio';

const envio = { llamadas: [] as { headers: Headers; body: Json }[], estado: 200 };
async function fetchFalso(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.origin === MW_BASE && url.pathname === '/v1/send') {
    const body = JSON.parse(String(init.body));
    if (body.to[0] !== 'ana@cliente.test') return Response.json({ id: 'msg_0', status: 'sent' });
    envio.llamadas.push({ headers: new Headers(init.headers), body });
    return Response.json(envio.estado === 200 ? { id: 'msg_1', status: 'sent' } : { error: 'fuera de servicio' }, { status: envio.estado });
  }
  return fakeFetch(input, init);
}

let app: FastifyInstance;
let sesion: Record<string, string>;
let token: Record<string, string>;
async function call(method: 'GET' | 'POST', url: string, headers: Record<string, string>, body?: unknown) {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.statusCode, json: r.json() as Json };
}
const solicitud = (): string =>
  createRequest({ kind: 'support', source: 'web_form', name: 'Ana', email: 'ana@cliente.test', subject: '¿Incluye dominio?', message: 'Una duda.' }).id;

beforeAll(async () => {
  initDb();
  vi.stubGlobal('fetch', vi.fn(fetchFalso));
  ajustarEsperaReintentoMailway(1);
  app = buildApp();
  await app.ready();
  const alta = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: MISMO_ORIGEN });
  sesion = { cookie: String(alta.headers['set-cookie']).split(';')[0], ...MISMO_ORIGEN };
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: getUserByEmail('admin@example.com')!.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  token = { authorization: `Bearer ${secreto}` };
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});
beforeEach(() => {
  envio.llamadas = [];
  envio.estado = 200;
});

it('sin Mailway lo dice antes de escribir, aunque haya un SMTP de respaldo', async () => {
  setSetting('smtpHost', 'smtp.respaldo.test');
  setSetting('smtpFrom', 'hola@nubimio.test');
  expect(canSendMail()).toBe(true);
  const { json } = await call('GET', `/api/requests/${solicitud()}`, sesion);
  expect(json.respuesta).toEqual({ texto: 'Hola, Ana:\n\n\n\nUn saludo,\nEl equipo de Nubimio', puedeEnviar: false });

  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  mw.infoOverride = { features: { inlineImages: true } };
  mw.clients.push({ id: 'cli_1', name: 'Nubimio', slug: 'nubimio', externalRef: null, suspended: false, planId: 'pln_1' });
  mw.domains.push({ id: 'dom_1', clientId: 'cli_1', domain: 'nubimio.test', status: 'active', ownershipVerifiedAt: 1 });
  mw.mailboxes.push({
    id: 'box_1', domainId: 'dom_1', domain: 'nubimio.test', localPart: 'hola', email: 'hola@nubimio.test',
    displayName: 'Nubimio', quotaMb: 100, status: 'active', usedBytes: null,
  });
  expect((await call('POST', '/api/mail/mailway/connect', sesion, { clientId: 'cli_1', mailboxId: 'box_1' })).status).toBe(200);
});

describe('contestar una solicitud', () => {
  it('sale con la plantilla, idéntica a la vista previa, y consta como contestada', async () => {
    const id = solicitud();
    expect((await call('GET', `/api/requests/${id}`, sesion)).json.respuesta.puedeEnviar).toBe(true);
    const vista = (await call('POST', `/api/requests/${id}/vista`, sesion, { texto: TEXTO })).json.html as string;
    expect(envio.llamadas).toHaveLength(0);

    const r = await call('POST', `/api/requests/${id}/responder`, sesion, { texto: TEXTO });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.request).toMatchObject({ status: 'in_progress', respondidaAt: expect.any(Number) });
    const { body } = envio.llamadas[0];
    expect(body).toMatchObject({ to: ['ana@cliente.test'], subject: 'Re: ¿Incluye dominio?' });
    const enviado = (body.attachments ?? []).reduce((h: string, a: Json) => h.replaceAll(`cid:${a.contentId}`, `data:image/png;base64,${a.content}`), body.html) as string;
    const cuerpo = (h: string) => h.slice(h.indexOf('<body'));
    expect(cuerpo(enviado)).toBe(cuerpo(vista));
    expect(enviado).toContain('&lt;incluye&gt;');
    expect(enviado).toContain('<a href="https://nubimio.com/precios?a=1&amp;b=2"');
    expect(body.text.startsWith(`${TEXTO}\n`)).toBe(true);
    expect(JSON.stringify(listAudit({ limit: 5 }))).toContain('request_replied');
  });

  it('un token de API no contesta ni ve la vista previa', async () => {
    const id = solicitud();
    for (const ruta of ['responder', 'vista']) expect((await call('POST', `/api/requests/${id}/${ruta}`, token, { texto: TEXTO })).status).toBe(403);
    expect(envio.llamadas).toHaveLength(0);
  });

  it('un fallo no la da por contestada, y repetir el mismo texto usa la misma clave', async () => {
    const id = solicitud();
    envio.estado = 503;
    const fallo = await call('POST', `/api/requests/${id}/responder`, sesion, { texto: TEXTO });
    expect(fallo).toMatchObject({ status: 409, json: { code: 'envio', error: expect.stringMatching(/^No se ha enviado\. ./) } });
    expect(getRequest(id)).toMatchObject({ status: 'new', respondidaAt: null });
    envio.estado = 200;
    expect((await call('POST', `/api/requests/${id}/responder`, sesion, { texto: TEXTO })).status).toBe(200);
    expect(new Set(envio.llamadas.map((l) => l.headers.get('idempotency-key'))).size).toBe(1);
  });

  it('no sale con un dato sin completar ni sin firma', async () => {
    const id = solicitud();
    const codigo = async (texto: string) => (await call('POST', `/api/requests/${id}/responder`, sesion, { texto })).json.code;
    expect(await codigo(TEXTO.replace('Sí', '[fecha]'))).toBe('falta_dato');
    expect(await codigo('Hola')).toBe('falta_firma');
    expect(envio.llamadas).toHaveLength(0);
  });
});

it('una respuesta larga llega entera', () => {
  const texto = `${Array.from({ length: 45 }, (_, i) => `Párrafo ${i + 1}.`).join('\n\n')}\n\nNubimio`;
  expect(vistaDeRespuesta(comprobarTexto(texto)).html).toContain('Párrafo 45.');
  expect(() => comprobarTexto(`${'a'.repeat(5001)}\n\nNubimio`)).toThrow('demasiado largo');
});
