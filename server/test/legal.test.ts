/**
 * Contrato de encargo y condiciones de dominios (RGPD 6): sin versión
 * configurada no se acepta ningún presupuesto; al aceptar, la prueba queda en
 * la ficha (versión, URL, fecha, IP); sin contrato aceptado no se activa el
 * correo, la web ni el dominio; el Área de clientes lo deja aceptar; y el
 * panel guarda las versiones y avisa de un cambio con 30 días.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { alertaAbierta, closeDb, createUser, createWorkspaceRow, initDb, insertApiToken, insertPortalKey, negocioAll, negocioGet, transaction } from '../src/db';
import { aceptacionesDe, cuentaConContrato, estadoLegalDe, guardarDocumentoLegal } from '../src/legal';
import { RUTAS_GESTION } from '../src/gestionauth';
import { listarPendientes } from '../src/pendientes';
import { generatePortalKey } from '../src/portalauth';
import { MOTIVO_SIN_CONTRATO, enqueueProvisionJobsTx, runProvisionJobs } from '../src/provision';
import { QuoteRow, adminAcceptQuote, createQuote, getQuote, quotePublicUrl, sendQuote } from '../src/quotes';
import type { UserRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
type Metodo = 'GET' | 'POST' | 'PUT';

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let portalKey = '';
let admin: UserRow;
let adminCookie = '';
let skyToken = '';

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
  return { status: r.statusCode, json };
}

const portal = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${portalKey}`, 'x-portal-client-ip': '203.0.113.7', ...extra });
const conSesion = () => ({ cookie: adminCookie, ...SAME_ORIGIN });
const conToken = () => ({ authorization: `Bearer ${skyToken}` });

const aceptar = (version: number, extra: Record<string, unknown> = {}) => ({
  version,
  name: 'Ana García',
  taxId: 'B12345674',
  address: 'Calle Mayor 1, 28001 Madrid',
  country: 'ES',
  acceptTerms: true,
  ...ACEPTA_LEGAL,
  ...extra,
});

async function presupuestoEnviado(email: string): Promise<QuoteRow> {
  const q = createQuote(
    { customerName: 'Cliente SL', email, title: 'Web', lines: [{ label: 'Web', qty: 1, unitCents: 12000, taxRate: 21, period: 'once' }] },
    'admin@test.local',
  );
  return (await sendQuote(q, { sendEmail: false }, 'admin@test.local')).quote;
}

const tokenDe = (q: QuoteRow) => quotePublicUrl(getQuote(q.id)!)!.split('/presupuesto/')[1];

beforeAll(async () => {
  initDb();
  admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  app = buildApp();
  await app.ready();
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { ...SAME_ORIGIN, 'content-type': 'application/json' }, payload: JSON.stringify({ email: admin.email, password: 'secreto123' }) });
  expect(r.statusCode).toBe(200);
  const set = r.headers['set-cookie'];
  adminCookie = (Array.isArray(set) ? set[0] : String(set)).split(';')[0];
  skyToken = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(skyToken), prefix: skyToken.slice(0, 12), expires_at: null });
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('aceptar un presupuesto', () => {
  it('sin versiones, «Pendiente» lo avisa y el aviso se va al guardarlas', async () => {
    const antes = await listarPendientes();
    expect(antes.pendientes.some((p) => p.id === 'config:documentos_legales')).toBe(true);
  });

  it('sin versiones configuradas no se puede aceptar (falla cerrado)', async () => {
    const q = await presupuestoEnviado('sin@config.test');
    const ver = await call('GET', `/api/portal/quotes/by-token/${tokenDe(q)}`, portal());
    expect(ver.json.quote.legalDocuments).toEqual([]);
    const r = await call('POST', `/api/portal/quotes/by-token/${tokenDe(q)}/accept`, portal(), aceptar(1));
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('legal_not_configured');
    expect(getQuote(q.id)!.status).toBe('sent');
  });

  it('con versiones: sin la casilla es 400 y con otra versión 409 legal_changed', async () => {
    configurarLegal();
    const q = await presupuestoEnviado('casilla@cliente.test');
    const ver = await call('GET', `/api/portal/quotes/by-token/${tokenDe(q)}`, portal());
    expect(ver.json.quote.legalDocuments.map((d: Json) => [d.id, d.version])).toEqual([
      ['encargo', '1'],
      ['dominios', '1'],
    ]);
    const sinCasilla = await call('POST', `/api/portal/quotes/by-token/${tokenDe(q)}/accept`, portal(), aceptar(1, { acceptLegal: false }));
    expect(sinCasilla.status).toBe(400);
    const vieja = await call('POST', `/api/portal/quotes/by-token/${tokenDe(q)}/accept`, portal(), aceptar(1, { legalVersions: { encargo: '0', dominios: '1' } }));
    expect(vieja.status).toBe(409);
    expect(vieja.json.code).toBe('legal_changed');
    expect(getQuote(q.id)!.status).toBe('sent');
  });

  it('aceptado: la ficha guarda versión, URL, fecha, IP y presupuesto de cada documento', async () => {
    const q = await presupuestoEnviado('acepta@cliente.test');
    const r = await call('POST', `/api/portal/quotes/by-token/${tokenDe(q)}/accept`, portal({ 'x-portal-client-ua': 'Navegador de prueba' }), aceptar(1));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const wsId = getQuote(q.id)!.workspace_id!;
    const filas = aceptacionesDe(wsId);
    expect(filas.map((f) => f.documento).sort()).toEqual(['dominios', 'encargo']);
    for (const f of filas) {
      expect(f).toMatchObject({ version: '1', via: 'client_link', nombre: 'Ana García', quote_id: q.id, ua: 'Navegador de prueba' });
      expect(f.url).toMatch(/^https:\/\/nubimio\.test\/legal\//);
      expect(f.at).toBeGreaterThan(0);
      expect(f.ip).toBe('203.0.113.7');
    }
    expect(JSON.parse(getQuote(q.id)!.acceptance!).legal).toEqual({ encargo: '1', dominios: '1' });
    expect(cuentaConContrato(wsId)).toBe(true);
  });
});

describe('sin contrato no se activa nada con datos del cliente', () => {
  it('la aceptación del administrador no cuenta: el correo espera sin gastar intentos', async () => {
    const q = await presupuestoEnviado('admin@alta.test');
    adminAcceptQuote(getQuote(q.id)!, { name: 'Administrador' }, admin.id, '127.0.0.1');
    const wsId = getQuote(q.id)!.workspace_id!;
    expect(aceptacionesDe(wsId)).toEqual([]);
    transaction(() => enqueueProvisionJobsTx(q.id, wsId, [{ id: 'l-correo', qty: 1, label: 'Correo profesional', provision: { kind: 'mail' } }]));
    await runProvisionJobs({ force: true });
    const job = negocioGet<{ status: string; attempts: number; last_error: string }>("SELECT status, attempts, last_error FROM provision_jobs WHERE quote_id = ? AND kind = 'mail'", q.id)!;
    expect(job).toMatchObject({ status: 'pending', attempts: 0, last_error: MOTIVO_SIN_CONTRATO });
  });

  it.each(['mail', 'mailboxes', 'web', 'domain'] as const)('«%s» espera al contrato', async (kind) => {
    const ws = createWorkspaceRow(`Sin contrato ${kind}`);
    const q = createQuote({ customerName: 'Cuenta', email: `${kind}@alta.test`, title: 'Alta', lines: [{ label: 'Alta', qty: 1, unitCents: 100, taxRate: 21, period: 'once' }] }, 'admin');
    transaction(() => enqueueProvisionJobsTx(q.id, ws.id, [{ id: `l-${kind}`, qty: 1, label: 'Alta', provision: { kind } }]));
    await runProvisionJobs({ workspaceId: ws.id, force: true });
    const job = negocioGet<{ status: string; attempts: number; last_error: string }>('SELECT status, attempts, last_error FROM provision_jobs WHERE quote_id = ?', q.id)!;
    expect(job).toMatchObject({ status: 'pending', attempts: 0, last_error: MOTIVO_SIN_CONTRATO });
  });

  it('si la activación espera más de un día, la administración lo sabe una vez y el aviso se cierra al aceptar', async () => {
    const ws = createWorkspaceRow('Cuenta que no acepta');
    const owner = createUser('tarda@alta.test', hashPassword('secreto123'), 'owner', ws.id);
    const q = createQuote({ customerName: 'Cuenta', email: 'tarda@alta.test', title: 'Correo', lines: [{ label: 'Correo', qty: 1, unitCents: 100, taxRate: 21, period: 'once' }] }, 'admin');
    transaction(() => enqueueProvisionJobsTx(q.id, ws.id, [{ id: 'l-tarda', qty: 1, label: 'Correo', provision: { kind: 'mail' } }]));
    const abiertas = () => negocioAll<{ id: string }>('SELECT id FROM quote_events WHERE quote_id = ? AND message LIKE ?', q.id, 'Aviso a la administración:%').length;
    await runProvisionJobs({ workspaceId: ws.id, force: true });
    expect(abiertas()).toBe(0);
    const manana = Date.now() + 25 * 60 * 60_000;
    await runProvisionJobs({ workspaceId: ws.id, force: true, now: manana });
    await runProvisionJobs({ workspaceId: ws.id, force: true, now: manana + 60 * 60_000 });
    expect(abiertas()).toBe(1);
    expect(alertaAbierta(`provision:contrato:${q.id}`)).toBe(true);

    const cab = portal({ 'x-portal-user': owner.id });
    await call('POST', `/api/portal/accounts/${ws.id}/legal/accept`, cab, { name: 'Dueña', accept: true, versions: { encargo: '1', dominios: '1' } });
    await runProvisionJobs({ workspaceId: ws.id, force: true, now: manana + 2 * 60 * 60_000 });
    expect(alertaAbierta(`provision:contrato:${q.id}`)).toBe(false);
  });

  it('el cliente lo acepta en el Área de clientes y el trabajo se pone en marcha', async () => {
    const ws = createWorkspaceRow('Cuenta del administrador');
    const owner = createUser('duena@alta.test', hashPassword('secreto123'), 'owner', ws.id);
    const q = createQuote({ customerName: 'Cuenta', email: 'duena@alta.test', title: 'Correo', lines: [{ label: 'Correo', qty: 1, unitCents: 100, taxRate: 21, period: 'once' }] }, 'admin');
    transaction(() => enqueueProvisionJobsTx(q.id, ws.id, [{ id: 'l-web', qty: 1, label: 'Correo', provision: { kind: 'mail' } }]));
    await runProvisionJobs({ force: true });

    const cab = portal({ 'x-portal-user': owner.id });
    const estado = await call('GET', `/api/portal/accounts/${ws.id}/legal`, cab);
    expect(estado.status).toBe(200);
    expect(estado.json.documentos.every((d: Json) => d.pendiente && d.aceptada === null)).toBe(true);

    const sinCasilla = await call('POST', `/api/portal/accounts/${ws.id}/legal/accept`, cab, { name: 'Dueña', accept: false, versions: { encargo: '1', dominios: '1' } });
    expect(sinCasilla.status).toBe(400);
    const otra = createWorkspaceRow('Ajena');
    const ajena = await call('POST', `/api/portal/accounts/${otra.id}/legal/accept`, cab, { name: 'Dueña', accept: true, versions: { encargo: '1', dominios: '1' } });
    expect(ajena.status).toBe(403);

    const ok = await call('POST', `/api/portal/accounts/${ws.id}/legal/accept`, cab, { name: 'Dueña', accept: true, versions: { encargo: '1', dominios: '1' } });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.documentos.every((d: Json) => !d.pendiente && d.aceptada?.version === '1')).toBe(true);
    expect(aceptacionesDe(ws.id).every((a) => a.via === 'client_portal' && a.user_id === owner.id)).toBe(true);
    await runProvisionJobs({ workspaceId: ws.id, force: true });
    const job = negocioGet<{ attempts: number; last_error: string }>('SELECT attempts, last_error FROM provision_jobs WHERE quote_id = ?', q.id)!;
    // Ya no espera al contrato: lo intenta (y aquí falla porque no hay Mailway).
    expect(job.attempts).toBeGreaterThan(0);
    expect(job.last_error).not.toBe(MOTIVO_SIN_CONTRATO);

    // Aceptar otra vez la misma versión no duplica la prueba.
    await call('POST', `/api/portal/accounts/${ws.id}/legal/accept`, cab, { name: 'Dueña', accept: true, versions: { encargo: '1', dominios: '1' } });
    expect(aceptacionesDe(ws.id)).toHaveLength(2);

    // Una versión nueva queda pendiente, pero lo que ya funciona sigue.
    guardarDocumentoLegal('encargo', { version: '2', url: 'https://nubimio.test/legal/contrato-encargo' });
    expect(estadoLegalDe(ws.id).find((d) => d.documento === 'encargo')).toMatchObject({ pendiente: true, aceptada: { version: '1' } });
    expect(cuentaConContrato(ws.id)).toBe(true);
    guardarDocumentoLegal('encargo', { version: '1', url: 'https://nubimio.test/legal/contrato-encargo' });
  });
});

describe('panel: versiones, aviso y ficha', () => {
  it('guardar exige la sesión del navegador y una URL https', async () => {
    const conTok = await call('PUT', '/api/legal/documentos/encargo', conToken(), { version: '2', url: 'https://nubimio.test/legal/contrato-encargo' });
    expect(conTok.status).toBe(403);
    const http = await call('PUT', '/api/legal/documentos/encargo', conSesion(), { version: '2', url: 'http://otro.test/contrato' });
    expect(http.status).toBe(400);
    const raro = await call('PUT', '/api/legal/documentos/otro', conSesion(), { version: '2', url: 'https://nubimio.test/x' });
    expect(raro.status).toBe(404);
    const ok = await call('PUT', '/api/legal/documentos/encargo', conSesion(), { version: '2', url: 'https://nubimio.test/legal/contrato-encargo' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json).toMatchObject({ versionNueva: true, configurado: true, documento: { version: '2' } });
    expect((await listarPendientes()).pendientes.some((p) => p.id === 'config:documentos_legales')).toBe(false);
    const lista = await call('GET', '/api/legal/documentos', conToken());
    expect(lista.json.documentos.find((d: Json) => d.id === 'encargo').version).toBe('2');
  });

  it('el aviso de cambio exige 30 días de preaviso y la sesión', async () => {
    const pronto = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
    const tarde = new Date(Date.now() + 31 * 86_400_000).toISOString().slice(0, 10);
    const conTok = await call('POST', '/api/legal/documentos/encargo/avisar', conToken(), { cambios: 'Se añade un proveedor de copias.', desde: tarde });
    expect(conTok.status).toBe(403);
    const corto = await call('POST', '/api/legal/documentos/encargo/avisar', conSesion(), { cambios: 'Se añade un proveedor de copias.', desde: pronto });
    expect(corto.status).toBe(400);
    // Sin correo saliente configurado no se marca como avisado.
    const sinCorreo = await call('POST', '/api/legal/documentos/encargo/avisar', conSesion(), { cambios: 'Se añade un proveedor de copias.', desde: tarde });
    expect(sinCorreo.status).toBe(409);
    expect(sinCorreo.json.code).toBe('mail_not_configured');
  });

  it('la ficha de la cuenta enseña cada aceptación con su prueba', async () => {
    const q = await presupuestoEnviado('ficha@cliente.test');
    guardarDocumentoLegal('encargo', { version: '1', url: 'https://nubimio.test/legal/contrato-encargo' });
    const r = await call('POST', `/api/portal/quotes/by-token/${tokenDe(q)}/accept`, portal(), aceptar(1));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const wsId = getQuote(q.id)!.workspace_id!;
    const ficha = await call('GET', `/api/workspaces/${wsId}/legal`, conToken());
    expect(ficha.status).toBe(200);
    expect(ficha.json.aceptaciones).toHaveLength(2);
    expect(ficha.json.aceptaciones[0]).toMatchObject({ version: '1', via: 'client_link', quoteId: q.id });
  });
});

describe('la prueba no se toca', () => {
  it('la clave de gestión solo lee los documentos y las aceptaciones; nadie las borra ni las cambia', () => {
    const legales = [...RUTAS_GESTION].filter((r) => /legal/.test(r));
    expect(legales.sort()).toEqual(['GET /api/legal/documentos', 'GET /api/workspaces/:id/legal']);
    const rutas = app.printRoutes({ commonPrefix: false });
    expect(rutas).not.toMatch(/aceptaciones/);
  });
});
