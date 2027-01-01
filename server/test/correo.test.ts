/**
 * Correo a clientes (`correo.ts`, `routes/correo.ts`): transporte Mailway con
 * un servidor falso detrás de `fetch`, respaldo por SMTP (el cliente SMTP se
 * sustituye por un espía), registro `mail_log` sin secretos, conexión y
 * desconexión de la clave de envío, y un envío real de una ruta existente.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ enviados: [] as { cfg: Record<string, unknown>; msg: Record<string, unknown> }[], fallar: null as string | null }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (cfg: Record<string, unknown>, msg: Record<string, unknown>) => {
      if (smtp.fallar) throw new real.MailError(smtp.fallar);
      smtp.enviados.push({ cfg, msg });
    },
  };
});

import fs from 'node:fs';
import path from 'node:path';
import { buildApp } from '../src/app';
import { savePortalSettings, sendBrandMail } from '../src/brandmail';
import { setSmtpSettings } from '../src/company';
import { config } from '../src/config';
import { MAIL_SETTING, ajustarEsperaReintentoMailway, confirmacionEnvioAutomatico, deliverMail, listMailLog, motivoDeEnvio } from '../src/correo';
import { construirMime } from '../src/mailer';
import { closeDb, createProduct, createWorkspaceRow, getSetting, guardarCaptacionOportunidad, initDb, negocioRun, setSetting, updateProduct } from '../src/db';
import { MAILWAY_SETTING, resetMailwayCaches } from '../src/mailway';
import { canSendMail } from '../src/brandmail';
import { createQuote, sendQuote } from '../src/quotes';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };

/** Lo que responde el /v1/send falso y lo que ha recibido. */
const envio = {
  llamadas: [] as { headers: Headers; body: Json }[],
  respuesta: (): Response => jsonResp(200, { id: 'msg_1', status: 'sent', messageId: '<abc@mail>' }),
  red: false,
};
function jsonResp(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
async function fetchFalso(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.origin === MW_BASE && url.pathname === '/v1/send') {
    envio.llamadas.push({ headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    if (envio.red) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    return envio.respuesta();
  }
  return fakeFetch(input, init);
}

let app: FastifyInstance;
let cookie = '';
const admin = () => ({ cookie, ...SAME_ORIGIN });

async function call(method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) {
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
  return { status: r.statusCode, json };
}

const pdf = Buffer.from('%PDF-1.4 prueba');
const mensaje = { to: 'ana@cliente.test', subject: 'Hola', text: 'Texto', html: '<p>Texto</p>' };

beforeAll(async () => {
  initDb();
  vi.stubGlobal('fetch', vi.fn(fetchFalso));
  ajustarEsperaReintentoMailway(1);
  app = buildApp();
  await app.ready();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: SAME_ORIGIN });
  expect(setup.statusCode, setup.body).toBe(200);
  cookie = String(setup.headers['set-cookie']).split(';')[0];

  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  mw.clients.push({ id: 'cli_1', name: 'Nubimio', slug: 'nubimio', externalRef: null, suspended: false, planId: 'pln_1' });
  mw.domains.push({ id: 'dom_1', clientId: 'cli_1', domain: 'nubimio.test', status: 'active', ownershipVerifiedAt: 1 });
  mw.mailboxes.push({
    id: 'box_1', domainId: 'dom_1', domain: 'nubimio.test', localPart: 'avisos', email: 'avisos@nubimio.test',
    displayName: 'Avisos', quotaMb: 100, status: 'active', usedBytes: null,
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});

beforeEach(() => {
  envio.llamadas = [];
  envio.red = false;
  envio.respuesta = () => jsonResp(200, { id: 'msg_1', status: 'sent', messageId: '<abc@mail>' });
  smtp.enviados = [];
  smtp.fallar = null;
});

function ultimoLog() {
  return listMailLog({ limit: 1 })[0];
}

describe('conexión con Mailway', () => {
  it('sin conectar: PUT transport mailway se rechaza y el estado lo dice', async () => {
    const r = await call('PUT', '/api/mail/settings', admin(), { transport: 'mailway' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('mailway_not_connected');
    const s = await call('GET', '/api/mail/settings', admin());
    expect(s.json).toMatchObject({ transport: 'smtp', fallbackSmtp: true, smtpConfigured: false, ready: false, mailway: { configured: true, connected: false } });
    expect(canSendMail()).toBe(false);
  });

  it('lista clientes y buzones', async () => {
    const c = await call('GET', '/api/mail/mailway/senders', admin());
    expect(c.json.clients).toEqual([{ id: 'cli_1', name: 'Nubimio' }]);
    const b = await call('GET', '/api/mail/mailway/senders?clientId=cli_1', admin());
    expect(b.json.mailboxes).toEqual([{ id: 'box_1', email: 'avisos@nubimio.test', status: 'active' }]);
  });

  it('conectar crea la clave, la guarda cifrada y no la devuelve; desconectar la revoca', async () => {
    const ajeno = await call('POST', '/api/mail/mailway/connect', admin(), { clientId: 'cli_1', mailboxId: 'otro' });
    expect(ajeno.status).toBe(404);

    const r = await call('POST', '/api/mail/mailway/connect', admin(), { clientId: 'cli_1', mailboxId: 'box_1' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({
      transport: 'mailway',
      ready: true,
      mailway: { connected: true, clientId: 'cli_1', clientName: 'Nubimio', senderEmail: 'avisos@nubimio.test', keyPrefix: 'mw_Clav' },
    });
    expect(JSON.stringify(r.json)).not.toContain('ClaveApiSecreta');
    expect(mw.apiKeys).toHaveLength(1);
    expect(mw.apiKeys[0].name).toBe('Skyway · avisos a clientes');
    const guardado = getSetting(MAIL_SETTING.keyEnc)!;
    expect(guardado.startsWith('v1.')).toBe(true);
    expect(guardado).not.toContain('ClaveApiSecreta');
    expect(fs.existsSync(path.join(config.dataDir, 'mail-secrets.key'))).toBe(true);
    expect(canSendMail()).toBe(true);
    // Los dos paneles miran aquí si pueden ofrecer un envío: sin SMTP, Mailway basta.
    expect((await call('GET', '/api/billing/profile', admin())).json.smtp).toMatchObject({ configured: true, host: '' });
  });

  it('crear y borrar la clave exige sesión de navegador', async () => {
    const r = await call('POST', '/api/mail/mailway/disconnect', { authorization: 'Bearer nada' });
    expect([401, 403]).toContain(r.status);
  });
});

describe('envío por Mailway', () => {
  it('cuerpo, cabeceras, adjunto PDF en base64 e Idempotency-Key; deja su fila en mail_log', async () => {
    savePortalSettings({ brandName: 'Nubimio', supportEmail: 'ayuda@nubimio.test' });
    const r = await deliverMail(
      { ...mensaje, attachments: [{ filename: 'f.pdf', contentType: 'application/pdf', content: pdf }] },
      { kind: 'invoice', workspaceId: null, idempotencyKey: 'invoice:1' },
    );
    expect(r).toEqual({ ok: true, transport: 'mailway', messageId: '<abc@mail>' });
    expect(envio.llamadas).toHaveLength(1);
    const { headers, body } = envio.llamadas[0];
    expect(headers.get('authorization')).toMatch(/^Bearer mw_ClaveApiSecreta_/);
    expect(headers.get('idempotency-key')).toBe('invoice:1');
    expect(body).toMatchObject({
      to: ['ana@cliente.test'], subject: 'Hola', text: 'Texto', html: '<p>Texto</p>', fromName: 'Nubimio', replyTo: 'ayuda@nubimio.test',
      attachments: [{ filename: 'f.pdf', contentType: 'application/pdf', content: pdf.toString('base64') }],
    });
    expect(ultimoLog()).toMatchObject({ kind: 'invoice', to: 'ana@cliente.test', transport: 'mailway', status: 'sent', error: null });
  });

  it('imagen en línea: con inlineImages va con su contentId; sin ella, fuera y con el HTML sin imágenes', async () => {
    const logo = Buffer.from('png');
    const conLogo = {
      ...mensaje,
      html: '<img src="cid:logo">',
      htmlSinImagenes: '<p>Marca</p>',
      attachments: [{ filename: 'logo.png', contentType: 'image/png', content: logo, contentId: 'logo' }],
    };
    mw.infoOverride = { features: { inlineImages: true } };
    resetMailwayCaches();
    expect((await deliverMail(conLogo, { kind: 'brand', workspaceId: null })).ok).toBe(true);
    expect(envio.llamadas[0].body).toMatchObject({ html: '<img src="cid:logo">', attachments: [{ filename: 'logo.png', contentId: 'logo' }] });

    mw.infoOverride = { features: {} };
    resetMailwayCaches();
    expect((await deliverMail(conLogo, { kind: 'brand', workspaceId: null })).ok).toBe(true);
    expect(envio.llamadas[1].body.html).toBe('<p>Marca</p>');
    expect(envio.llamadas[1].body.attachments).toBeUndefined();
    mw.infoOverride = {};
    resetMailwayCaches();
  });

  it('un correo de marca sin respuesta sale sin Reply-To, aunque haya correo de soporte', async () => {
    const antes = envio.llamadas.length;
    expect((await sendBrandMail({ to: 'ana@cliente.test', subject: 'Aviso', heading: 'Aviso', paragraphs: ['Texto'], noReply: true })).ok).toBe(true);
    expect(envio.llamadas[antes].body).not.toHaveProperty('replyTo');
    expect((await sendBrandMail({ to: 'ana@cliente.test', subject: 'Aviso', heading: 'Aviso', paragraphs: ['Texto'] })).ok).toBe(true);
    expect(envio.llamadas[antes + 1].body).toHaveProperty('replyTo', 'ayuda@nubimio.test');
  });

  it('las cabeceras propias viajan por los dos transportes', async () => {
    const msg = { to: 'ana@cliente.test', subject: 'Hola', text: 'Texto', headers: { 'X-Skyway-Aviso': 'abc' } };
    const antes = envio.llamadas.length;
    await deliverMail(msg, { kind: 'test' });
    expect(envio.llamadas[antes].body).toHaveProperty('headers', { 'X-Skyway-Aviso': 'abc' });
    expect(construirMime({ host: 'smtp.test', port: 587, from: 'hola@nubimio.test' } as never, msg)).toContain('\r\nX-Skyway-Aviso: abc\r\n');
  });

  it('sin clave propia, la Idempotency-Key es aleatoria y distinta en cada envío', async () => {
    await deliverMail(mensaje, { kind: 'test' });
    await deliverMail(mensaje, { kind: 'test' });
    const [a, b] = envio.llamadas.map((l) => l.headers.get('idempotency-key'));
    expect(a).toBeTruthy();
    expect(a).not.toBe(b);
  });

  it('status failed sin respaldo: fallo registrado, una sola llamada y sin la clave en el error', async () => {
    setSmtpSettings({ host: '', from: '' });
    envio.respuesta = () => jsonResp(200, { id: 'msg_2', status: 'failed', error: 'SMTP rechazó mw_ClaveApiSecreta_key_1' });
    const r = await deliverMail(mensaje, { kind: 'test' });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain('ClaveApiSecreta');
    // Mailway guarda el resultado con la clave de idempotencia: repetir la llamada no cambiaría nada.
    expect(envio.llamadas).toHaveLength(1);
    expect(smtp.enviados).toHaveLength(0);
    expect(ultimoLog()).toMatchObject({ transport: 'mailway', status: 'failed' });
    expect(JSON.stringify(ultimoLog())).not.toContain('ClaveApiSecreta');
    setSmtpSettings({ host: 'smtp.test', from: 'facturas@nubimio.test' });
  });

  it('status failed con SMTP de respaldo: Mailway no lo envió, así que sale por SMTP sin duplicar', async () => {
    setSmtpSettings({ host: 'smtp.test', from: 'facturas@nubimio.test' });
    envio.respuesta = () => jsonResp(200, { id: 'msg_3', status: 'failed', error: 'El motor de correo no responde mw_ClaveApiSecreta_key_1' });
    const r = await deliverMail(mensaje, { kind: 'quote' });
    expect(r).toEqual({ ok: true, transport: 'smtp' });
    expect(envio.llamadas).toHaveLength(1);
    expect(smtp.enviados).toHaveLength(1);
    expect(ultimoLog()).toMatchObject({ transport: 'smtp', status: 'sent' });
    expect(JSON.stringify(ultimoLog())).not.toContain('ClaveApiSecreta');
  });

  it('si no se sabe si ha salido, no se repite por SMTP: podría llegar dos veces', async () => {
    envio.respuesta = () => jsonResp(200, { id: 'msg_4', status: 'failed', code: 'delivery_unknown', error: 'La conexión se ha cortado a mitad del envío.' });
    expect(await deliverMail(mensaje, { kind: 'quote' })).toMatchObject({ ok: false, error: expect.stringContaining('cortado a mitad') });
    expect(envio.llamadas).toHaveLength(1);
    expect(smtp.enviados).toHaveLength(0);
  });

  it.each([400, 401, 403, 409, 413, 429])('%i no se reintenta por SMTP', async (status) => {
    envio.respuesta = () => jsonResp(status, { error: 'No', code: 'x' });
    const r = await deliverMail(mensaje, { kind: 'test' });
    expect(r.ok).toBe(false);
    expect(envio.llamadas).toHaveLength(1);
    expect(smtp.enviados).toHaveLength(0);
  });

  it('5xx: segundo intento con la misma clave y, si sigue, respaldo por SMTP', async () => {
    envio.respuesta = () => jsonResp(503, { error: 'Motor caído' });
    const r = await deliverMail(mensaje, { kind: 'quote', workspaceId: null });
    expect(r).toEqual({ ok: true, transport: 'smtp' });
    expect(envio.llamadas).toHaveLength(2);
    expect(envio.llamadas[0].headers.get('idempotency-key')).toBe(envio.llamadas[1].headers.get('idempotency-key'));
    expect(smtp.enviados).toHaveLength(1);
    expect(ultimoLog()).toMatchObject({ transport: 'smtp', status: 'sent' });
  });

  it('un aviso durable con error de Mailway repite con la misma clave y sale por SMTP', async () => {
    const clave = 'aviso-sintetico-motor-caido';
    envio.respuesta = () => jsonResp(503, { error: 'Motor caído' });
    expect(await deliverMail(mensaje, { kind: 'test', idempotencyKey: clave, antesDeEnviar: () => undefined })).toEqual({ ok: true, transport: 'smtp' });
    expect(envio.llamadas).toHaveLength(2);
    expect(envio.llamadas[0].headers.get('idempotency-key')).toBe(envio.llamadas[1].headers.get('idempotency-key'));
    expect(smtp.enviados).toHaveLength(1);
    // Sin respaldo no queda «sin confirmar»: se reintenta más tarde con la misma clave.
    await call('PUT', '/api/mail/settings', admin(), { fallbackSmtp: false });
    expect(await deliverMail(mensaje, { kind: 'test', idempotencyKey: clave + '-2', antesDeEnviar: () => undefined })).toMatchObject({ ok: false, incierto: false });
    await call('PUT', '/api/mail/settings', admin(), { fallbackSmtp: true });
  });

  it('un aviso durable no cambia a SMTP ante respuesta ambigua, ni registra aceptación falsa', async () => {
    const inicio = vi.fn();
    const clave = 'aviso-sintetico-incierto';
    envio.respuesta = () => jsonResp(200, { id: 'm', status: 'failed', code: 'delivery_unknown', error: 'Sin confirmación' });
    expect(await deliverMail(mensaje, { kind: 'test', idempotencyKey: clave, antesDeEnviar: inicio })).toMatchObject({ ok: false, incierto: true });
    expect(inicio).toHaveBeenCalledTimes(1);
    expect(envio.llamadas).toHaveLength(1);
    expect(smtp.enviados).toHaveLength(0);
    expect(confirmacionEnvioAutomatico(clave)).toBeNull();
    expect(JSON.stringify(ultimoLog())).not.toContain(clave);
  });

  it('conflicto de idempotencia no demuestra ausencia de entrega', async () => {
    envio.respuesta = () => jsonResp(409, { code: 'idempotency_in_progress', error: 'Otro intento en curso' });
    expect(await deliverMail(mensaje, { kind: 'test', idempotencyKey: 'en-curso', antesDeEnviar: () => undefined })).toMatchObject({ ok: false, incierto: true });
    expect(envio.llamadas).toHaveLength(1);
    expect(smtp.enviados).toHaveLength(0);
  });

  it('un aviso durable con rechazo inequívoco usa respaldo y registra confirmación de su clave', async () => {
    const inicio = vi.fn();
    const clave = 'aviso-sintetico-confirmado';
    envio.respuesta = () => jsonResp(200, { id: 'm', status: 'failed', error: 'Rechazado antes del envío' });
    expect(await deliverMail(mensaje, { kind: 'test', idempotencyKey: clave, antesDeEnviar: inicio })).toEqual({ ok: true, transport: 'smtp' });
    expect(inicio).toHaveBeenCalledTimes(1);
    expect(smtp.enviados).toHaveLength(1);
    expect(confirmacionEnvioAutomatico(clave)).toEqual(expect.any(Number));
    expect(confirmacionEnvioAutomatico('otro')).toBeNull();
    expect(JSON.stringify(ultimoLog())).not.toContain(clave);
  });

  it('si no se pudo registrar la reserva durable no se intenta transportar', async () => {
    const r = await deliverMail(mensaje, { kind: 'test', idempotencyKey: 'reserva-error', antesDeEnviar: () => { throw new Error('reserva perdida'); } });
    expect(r).toMatchObject({ ok: false, incierto: false });
    expect(envio.llamadas).toHaveLength(0);
    expect(smtp.enviados).toHaveLength(0);
    expect(confirmacionEnvioAutomatico('reserva-error')).toBeNull();
  });

  it('error de red: respaldo por SMTP; con el respaldo desactivado, falla', async () => {
    envio.red = true;
    expect((await deliverMail(mensaje, { kind: 'test' })).ok).toBe(true);
    const off = await call('PUT', '/api/mail/settings', admin(), { fallbackSmtp: false });
    expect(off.json.fallbackSmtp).toBe(false);
    smtp.enviados = [];
    const r = await deliverMail(mensaje, { kind: 'test' });
    expect(r.ok).toBe(false);
    expect(smtp.enviados).toHaveLength(0);
    expect(ultimoLog()).toMatchObject({ transport: 'mailway', status: 'failed' });
    await call('PUT', '/api/mail/settings', admin(), { fallbackSmtp: true });
  });

  it('sin SMTP configurado no hay respaldo', async () => {
    setSmtpSettings({ host: '', from: '' });
    envio.respuesta = () => jsonResp(502, { error: 'Puerta de enlace' });
    const r = await deliverMail(mensaje, { kind: 'test' });
    expect(r.ok).toBe(false);
    setSmtpSettings({ host: 'smtp.test', from: 'facturas@nubimio.test' });
  });

  it('un adjunto que Mailway no admite va por SMTP', async () => {
    const r = await deliverMail(
      { ...mensaje, attachments: [{ filename: 'x.exe', contentType: 'application/x-msdownload', content: pdf }] },
      { kind: 'invoice' },
    );
    expect(r).toEqual({ ok: true, transport: 'smtp' });
    expect(envio.llamadas).toHaveLength(0);
  });
});

describe('envío por SMTP y registro', () => {
  it('con transporte smtp no toca Mailway; un fallo queda registrado', async () => {
    await call('PUT', '/api/mail/settings', admin(), { transport: 'smtp' });
    expect(await deliverMail(mensaje, { kind: 'test' })).toEqual({ ok: true, transport: 'smtp' });
    expect(envio.llamadas).toHaveLength(0);
    smtp.fallar = 'Contraseña rechazada';
    const r = await deliverMail(mensaje, { kind: 'test' });
    expect(r).toEqual({ ok: false, error: 'Contraseña rechazada' });
    expect(ultimoLog()).toMatchObject({ transport: 'smtp', status: 'failed', error: 'Contraseña rechazada' });
    await call('PUT', '/api/mail/settings', admin(), { transport: 'mailway' });
  });

  it('GET /api/mail/log filtra por estado y por cuenta', async () => {
    const ws = createWorkspaceRow('Cliente Log');
    await deliverMail(mensaje, { kind: 'welcome', workspaceId: ws.id });
    const r = await call('GET', `/api/mail/log?workspaceId=${ws.id}&status=sent&limit=5`, admin());
    expect(r.json.items).toHaveLength(1);
    expect(r.json.items[0]).toMatchObject({ workspaceId: ws.id, workspaceName: 'Cliente Log', kind: 'welcome', status: 'sent' });
    const f = await call('GET', '/api/mail/log?status=failed', admin());
    expect(f.json.items.every((i: Json) => i.status === 'failed')).toBe(true);
  });

  it('GET /api/mail/log/:id enseña la copia del texto, sin el enlace de acceso', async () => {
    const ws = createWorkspaceRow('Cliente Copia');
    await deliverMail({ ...mensaje, text: 'Hola.\nAcceder: https://nubimio.com/clientes/acceso?t=SECRETO123' }, { kind: 'access', workspaceId: ws.id });
    const [fila] = (await call('GET', `/api/mail/log?workspaceId=${ws.id}`, admin())).json.items;
    expect(fila.hasText).toBe(true);
    expect((await call('GET', `/api/mail/log/${fila.id}`, admin())).json).toMatchObject({ id: fila.id, text: 'Hola.\nAcceder: https://nubimio.com/clientes/acceso?[oculto]' });
    expect((await call('GET', '/api/mail/log/ml_no_existe', admin())).status).toBe(404);
  });

  it('no guarda los avisos a la administración y un token no lee el texto', async () => {
    await deliverMail({ ...mensaje, subject: 'Aviso copia', text: 'Nombre y teléfono de quien escribe' }, { kind: 'admin_notice' });
    const fila = (await call('GET', '/api/mail/log?limit=1', admin())).json.items[0];
    expect(fila.hasText).toBe(false);
    const token = (await call('POST', '/api/tokens', admin(), { name: 'agente' })).json.token as string;
    expect((await call('GET', `/api/mail/log/${fila.id}`, { authorization: `Bearer ${token}` })).status).toBe(403);
  });

  it('el motivo de un fallo se lee en español y el original se conserva', async () => {
    const original = "No se ha podido entregar al servidor SMTP: Can't send mail - all recipients were rejected: 550 5.1.1 Mailbox does not exist.";
    const ws = createWorkspaceRow('Cliente Sin Buzón');
    negocioRun("INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status, error) VALUES ('mail_motivo', ?, ?, 'invoice', 'no@cliente.test', 'Tu factura', 'mailway', 'failed', ?)", Date.now(), ws.id, original);
    const r = await call('GET', `/api/mail/log?workspaceId=${ws.id}`, admin());
    expect(r.json.items).toMatchObject([{ error: 'La dirección de destino no existe.', errorOriginal: original }]);

    expect(motivoDeEnvio('452 4.2.2 Mailbox full')).toBe('El buzón de destino está lleno.');
    expect(motivoDeEnvio('452 4.2.2 Mailbox full', true)).toBe('el buzón de destino está lleno.');
    expect(motivoDeEnvio('No se ha podido conectar con Mailway (UND_ERR_CONNECT_TIMEOUT).')).toBe('No se ha podido conectar con Mailway.');
    // Lo que no se reconoce queda igual: es la única pista.
    for (const otro of ['Contraseña rechazada', 'Mailway ha rechazado la clave de envío (401).', '451 4.4.5 Rate limit exceeded (IP 192.0.2.5)']) expect(motivoDeEnvio(otro)).toBe(otro);
  });

  it('POST /api/mail/test envía por Mailway', async () => {
    const r = await call('POST', '/api/mail/test', admin(), { to: 'prueba@cliente.test' });
    expect(r.json).toEqual({ ok: true, to: 'prueba@cliente.test', transport: 'mailway' });
    expect(ultimoLog()).toMatchObject({ kind: 'test', to: 'prueba@cliente.test' });
  });
});

describe('una ruta existente que envía correo', () => {
  it('enviar un presupuesto sale por Mailway y deja kind y workspace_id', async () => {
    savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
    const ws = createWorkspaceRow('Cliente Presupuesto');
    const q = createQuote(
      { customerName: 'Cliente SL', email: 'cliente@cliente.test', workspaceId: ws.id, title: 'Web', lines: [{ label: 'Web', qty: 1, unitCents: 100000, taxRate: 21, period: 'once' }] },
      'admin@example.com',
    );
    const r = await sendQuote(q, {}, 'admin@example.com');
    expect(r.emailed, JSON.stringify(r)).toBe(true);
    const fila = listMailLog({ workspaceId: ws.id })[0];
    expect(fila).toMatchObject({ kind: 'quote', transport: 'mailway', status: 'sent', to: 'cliente@cliente.test' });
    const enviado = envio.llamadas.at(-1)!.body;
    expect(enviado.html).toContain('#0bb5d8');
    expect(enviado.html).not.toMatch(/<img\b/i);
  });

  it('de la oportunidad al correo: el borrador no envía nada; al enviarlo, sale uno solo, al negocio', async () => {
    updateProduct(createProduct({ name: 'Pack Arranque', price_cents: 12000, interval: 'one_off' }).id, { provision: '{"kind":"web"}' });
    updateProduct(createProduct({ name: 'Renovación Pack Arranque', price_cents: 3900, interval: 'yearly' }).id, { first_charge_months: 12 });
    guardarCaptacionOportunidad({ slug: 'asador', id_fuente: 'osm:asador', nombre: 'Asador', estado: 'presentada', datos: JSON.stringify({ correo: 'hola@asador.test' }) });
    const borrador = await call('POST', '/api/captacion-admin/oportunidades/asador/presupuesto', admin(), { oferta: 'pack' });
    expect(borrador.status, JSON.stringify(borrador.json)).toBe(201);
    expect(envio.llamadas).toHaveLength(0);
    const r = await call('POST', `/api/quotes/${borrador.json.quote.id}/send`, admin(), { sendEmail: true });
    expect(r.json, JSON.stringify(r.json)).toMatchObject({ emailed: true, quote: { status: 'sent', email: 'hola@asador.test' } });
    expect(envio.llamadas).toHaveLength(1);
    expect(JSON.stringify(envio.llamadas[0].body.to)).toContain('hola@asador.test');
    expect(envio.llamadas[0].body.html).toContain(r.json.url);
  });
});

describe('desconectar', () => {
  it('revoca la clave en Mailway y vuelve a SMTP', async () => {
    const r = await call('POST', '/api/mail/mailway/disconnect', admin());
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ transport: 'smtp', revoked: true, mailway: { connected: false, keyPrefix: null } });
    expect(mw.apiKeys[0].revokedAt).not.toBeNull();
    expect(getSetting(MAIL_SETTING.keyEnc)).toBeNull();
  });
});
