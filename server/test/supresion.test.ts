/**
 * Supresión de los datos de un cliente (RGPD 2): fin del contrato con aviso,
 * condiciones (contrato terminado, entrega o renuncia), orden de los pasos
 * (correo en Mailway antes que la cuenta), anonimizar con facturas, conservar
 * lo necesario para cobrar con deuda, eliminar sin facturas, reintento cuando
 * Mailway no responde, certificado y reaplicación tras restaurar una copia.
 */
import fs from 'fs';
import path from 'path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const correo = vi.hoisted(() => ({ falla: false, enviados: [] as { to: string; subject: string; kind?: string; paragraphs: string[] }[] }));
vi.mock('../src/brandmail', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/brandmail')>();
  return {
    ...real,
    canSendMail: () => true,
    sendBrandMail: async (m: { to: string; subject: string; kind?: string; paragraphs: string[] }) => {
      if (correo.falla) return { ok: false as const, error: 'sin servicio' };
      correo.enviados.push(m);
      return { ok: true as const };
    },
    notifyAdmin: async () => undefined,
  };
});
vi.mock('../src/correo', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/correo')>();
  return { ...real, mailReady: () => true };
});

import { buildApp } from '../src/app';
import { compactarBaseUnaVez, faltaEnMailway } from '../src/borradoreal';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { apuntarAviso } from '../src/avisosporenviar';
import { config } from '../src/config';
import { getAlta } from '../src/altaweb';
import { DECLARACION, subirContenidos } from '../src/contenidos';
import {
  closeDb,
  createInvoice,
  createProduct,
  createProject,
  createSubscription,
  createUser,
  createWorkspaceRow,
  getActiveGestionKeyByHash,
  getProject,
  getSubscription,
  getUserByEmail,
  getWorkspace,
  initDb,
  insertApiToken,
  insertAlert,
  insertGestionKey,
  insertMailwayLink,
  listWorkspaceUsers,
  negocioAll,
  negocioGet,
  negocioRun,
  setSetting,
  updateWorkspace,
} from '../src/db';
import { marcarEnOtroServidor } from '../src/enotroservidor';
import { RUTAS_GESTION, crearSesionGestion, hashGestion } from '../src/gestionauth';
import { textoConformidad } from '../src/conformidadweb';
import { getQuote } from '../src/quotes';
import { bloquearEncargo, conformidadDelCliente } from '../src/encargosweb';
import { aceptacionesDe } from '../src/legal';
import { registrarMinutos } from '../src/minutostrabajo';
import { haceMeses, purgarPlazos } from '../src/plazos';
import { archivarDocumento, getDocumento, leerFichero, subirDocumento } from '../src/documentos';
import { carpetaExportaciones, esperarExportaciones, pedirExportacion, rutaExportacion } from '../src/exportaciones';
import { listarPendientes } from '../src/pendientes';
import { importarSupresionesTrasRestaurar, revisarSupresiones, supresionesTick } from '../src/supresion';
import type { WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

type Json = any;
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let adminCookie = '';
let skyToken = '';
const admin = () => ({ cookie: adminCookie, ...SAME_ORIGIN });

async function post(url: string, headers: Record<string, string>, body: unknown) {
  const r = await app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin cuerpo */
  }
  return { status: r.statusCode, json };
}

/** Una cuenta de cliente con su dueña, WhatsApp, una solicitud, la aceptación del contrato y correo en Mailway. */
function cuenta(nombre: string, opciones: { factura?: 'paid' | 'issued'; correo?: boolean } = {}): WorkspaceRow {
  const ws = createWorkspaceRow(nombre);
  updateWorkspace(ws.id, { billing_email: `facturas@${ws.slug}.otro.test`, billing_tax_id: '12345678Z', billing_address: 'Calle Mayor 1', notes: 'nota interna' });
  createUser(`duena@${ws.slug}.test`, hashPassword('secreto123'), 'owner', ws.id);
  negocioRun(
    "INSERT INTO whatsapp_conversations (id, wa_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
    `wac_${ws.slug}`,
    `346${Math.floor(Math.random() * 1e8)}`,
    ws.id,
  );
  // Una nota sobre la cuenta en una conversación cuyo número ya no es suyo.
  negocioRun("INSERT INTO whatsapp_conversations (id, wa_id, created_at, updated_at) VALUES (?, ?, 1, 1)", `wac_antes_${ws.slug}`, `347${Math.floor(Math.random() * 1e8)}`);
  negocioRun("INSERT INTO whatsapp_notas (id, conversation_id, workspace_id, texto, autor, created_at) VALUES (?, ?, ?, 'Nota', 'admin@nubimio.test', 1)", `wan_${ws.slug}`, `wac_antes_${ws.slug}`, ws.id);
  negocioRun(
    "INSERT INTO requests (id, kind, status, source, workspace_id, name, email, message, created_at, updated_at) VALUES (?, 'support', 'new', 'portal', ?, 'Ana', 'ana@x.test', 'Mensaje con datos', 1, 1)",
    `req_${ws.slug}`,
    ws.id,
  );
  negocioRun(
    "INSERT INTO aceptaciones_legales (id, workspace_id, documento, version, url, at, via) VALUES (?, ?, 'encargo', '1', 'https://x.test', 1, 'portal')",
    `acl_${ws.slug}`,
    ws.id,
  );
  if (opciones.factura) {
    createInvoice({
      workspace_id: ws.id,
      period_start: 1,
      period_end: 2,
      currency: 'EUR',
      subtotal_cents: 10000,
      tax_cents: 2100,
      tax_rate: 21,
      total_cents: 12100,
      lines: '[]',
      status: opciones.factura,
      number: `F-${ws.slug}`,
      issued_at: Date.now(),
      locked: 1,
    });
  }
  if (opciones.correo) {
    mw.clients.push({ id: `cli_${ws.slug}`, name: nombre, slug: ws.slug, externalRef: `skyway:workspace:${ws.id}`, suspended: false, planId: 'pln_1' });
    mw.domains.push({ id: `dom_${ws.slug}`, clientId: `cli_${ws.slug}`, domain: `${ws.slug}.test`, status: 'active', ownershipVerifiedAt: 1 });
    mw.mailboxes.push({
      id: `mbx_${ws.slug}`,
      domainId: `dom_${ws.slug}`,
      domain: `${ws.slug}.test`,
      localPart: 'hola',
      email: `hola@${ws.slug}.test`,
      displayName: '',
      quotaMb: 1024,
      status: 'active',
      usedBytes: 0,
    });
  }
  return getWorkspace(ws.id)!;
}

async function terminarYSuprimir(ws: WorkspaceRow, extra: Record<string, unknown> = {}) {
  expect((await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name })).status).toBe(200);
  return post(`/api/workspaces/${ws.id}/supresion`, admin(), { confirm: ws.name, via: 'correo_cuenta', renuncia: 'Correo del cliente del 21-12: no quiere copia.', ...extra });
}

const DIA = 86_400_000;
/** Mailway con todo lo eliminado hasta `at` fuera de sus ficheros. */
function mailwayLimpio(at: number, cambios: { motoresAnteriores?: number; pendiente?: boolean } = {}) {
  const pendiente = cambios.pendiente ?? true;
  mw.infoOverride = {
    features: { cloudflare: true, borradoReal: true },
    borradoReal: {
      correo: { pendiente, inicioAt: at, terminadoAt: at + 1000, motoresAnteriores: cambios.motoresAnteriores ?? 0 },
      webmail: { pendiente, limpioAt: at },
      bases: { limpiasAt: at },
    },
  };
}
const filaDe = (ws: WorkspaceRow) => negocioGet<Record<string, any>>('SELECT * FROM supresiones WHERE workspace_id = ?', ws.id)!;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  initDb();
  expect(compactarBaseUnaVez()).toBe('hecha');
  expect(compactarBaseUnaVez()).toBe('ya');
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  app = buildApp();
  await app.ready();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: SAME_ORIGIN });
  expect(setup.statusCode, setup.body).toBe(200);
  adminCookie = String(setup.headers['set-cookie']).split(';')[0];
  const cfg = await app.inject({
    method: 'PUT',
    url: '/api/mailway/config',
    headers: { ...admin(), 'content-type': 'application/json' },
    payload: JSON.stringify({ baseUrl: MW_BASE, token: MW_TOKEN }),
  });
  expect(cfg.statusCode, cfg.body).toBe(200);
  skyToken = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: getUserByEmail('admin@example.com')!.id, name: 'pruebas', token_hash: hashApiToken(skyToken), prefix: skyToken.slice(0, 12), expires_at: null });
});

beforeEach(() => {
  // Cada prueba, en su propio minuto: el límite es de 5 peticiones por minuto.
  vi.setSystemTime(Date.now() + 61_000);
  correo.enviados.length = 0;
  correo.falla = false;
  mw.down = false;
  mailwayLimpio(Date.now() + DIA); // el borrado real ya está hecho, salvo en sus pruebas
  setSetting('supresionEnvioCertificados', '1'); // activado hace tiempo
});

afterAll(async () => {
  vi.useRealTimers();
  await app.close();
  closeDb();
});

describe('quién y cuándo', () => {
  it('ni un token sky_ ni la clave skg_: solo la sesión del navegador', async () => {
    const ws = cuenta('Guardas');
    expect((await post(`/api/workspaces/${ws.id}/fin-contrato`, { authorization: `Bearer ${skyToken}` }, { confirm: ws.name })).status).toBe(403);
    expect((await post(`/api/workspaces/${ws.id}/supresion`, { authorization: `Bearer ${skyToken}` }, { confirm: ws.name, via: 'correo_cuenta' })).status).toBe(403);
    expect([...RUTAS_GESTION].some((r) => r.includes('supresion') || r.includes('fin-contrato'))).toBe(false);
  });

  it('confirmar con otro nombre no hace nada', async () => {
    const ws = cuenta('Confirmar');
    const r = await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: 'otro' });
    expect(r.status).toBe(400);
    expect(negocioGet('SELECT * FROM contratos_fin WHERE workspace_id = ?', ws.id)).toBeUndefined();
  });

  it('sin el contrato terminado no se suprime', async () => {
    const ws = cuenta('Contrato vivo');
    const r = await post(`/api/workspaces/${ws.id}/supresion`, admin(), { confirm: ws.name, via: 'correo_cuenta', renuncia: 'No quiere copia de sus datos.' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('contract_active');
  });

  it('terminar el contrato avisa una vez, con la descarga y el código de traslado', async () => {
    const ws = cuenta('Aviso');
    expect((await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name })).json.avisado).toBe(true);
    expect((await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name })).json.avisado).toBe(false);
    const avisos = correo.enviados.filter((m) => m.kind === 'legal_fin_contrato');
    expect(avisos).toHaveLength(1);
    expect(avisos[0].paragraphs.join(' ')).toContain('código de traslado');
  });

  it('un cliente que vuelve: el fin anterior no vale para suprimir y al terminar otra vez se le avisa de nuevo', async () => {
    const ws = cuenta('Vuelve');
    const producto = createProduct({ name: 'Web' });
    const alta = () =>
      createSubscription({
        workspace_id: ws.id,
        product_id: producto.id,
        service_id: null,
        qty: 1,
        unit_cents: 2900,
        currency: 'EUR',
        interval: 'monthly',
        status: 'active',
        anchor_day: 1,
        started_at: Date.now(),
        cancelled_at: null,
      });
    const primera = alta();
    vi.setSystemTime(Date.now() + 1000);
    const terminar = () => post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name });
    expect((await terminar()).json.avisado).toBe(true);
    expect(getSubscription(primera.id)).toMatchObject({ status: 'cancelled', paused_by: null });

    vi.setSystemTime(Date.now() + 3_600_000);
    alta();
    const r = await post(`/api/workspaces/${ws.id}/supresion`, admin(), { confirm: ws.name, via: 'correo_cuenta', renuncia: 'No quiere copia de sus datos.' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('contract_active');

    vi.setSystemTime(Date.now() + 1000);
    const otra = await terminar();
    expect(otra.json).toEqual({ finAt: Date.now(), avisado: true, previsto: false });
    expect(correo.enviados.filter((m) => m.kind === 'legal_fin_contrato')).toHaveLength(2);
  });

  it('sin entrega de los datos ni renuncia por escrito, 409 (cláusula 13)', async () => {
    const ws = cuenta('Sin entrega');
    const r = await terminarYSuprimir(ws, { renuncia: undefined });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('delivery_missing');
  });

  it('una exportación descargada por el cliente vale como entrega', async () => {
    const ws = cuenta('Con entrega');
    negocioRun(
      "INSERT INTO exportaciones (id, workspace_id, estado, pedida_por, via, created_at, descargada_at) VALUES ('exp_entregada1', ?, 'caducada', 'x', 'portal', 1, 2)",
      ws.id,
    );
    // De hace años (se fue y volvió): no lleva lo de después, así que no vale.
    expect((await terminarYSuprimir(ws, { renuncia: undefined })).json.code).toBe('delivery_missing');
    negocioRun("UPDATE exportaciones SET descargada_at = ? WHERE id = 'exp_entregada1'", Date.now());
    const r = await terminarYSuprimir(ws, { renuncia: undefined });
    expect(r.status).toBe(200);
    expect(r.json.supresion.entrega).toBe('exportacion_descargada');
  });
});

describe('los 30 días de descarga (Reglamento de Datos)', () => {
  const DIA = 86_400_000;
  const suprimir = (ws: WorkspaceRow, extra: Record<string, unknown> = {}) =>
    post(`/api/workspaces/${ws.id}/supresion`, admin(), { confirm: ws.name, via: 'fin_contrato', ...extra });
  const mover = (ws: WorkspaceRow, dias: number) =>
    negocioRun('UPDATE contratos_fin SET fin_at = fin_at - ?, aviso_at = aviso_at - ? WHERE workspace_id = ?', dias * DIA, dias * DIA, ws.id);

  it('por el fin del contrato no se suprime antes de 30 días, ni con renuncia; después sí, sin descarga', async () => {
    const ws = cuenta('Plazo');
    await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name });
    mover(ws, 29);
    const antes = await suprimir(ws, { renuncia: 'No quiere copia de sus datos.' });
    expect([antes.status, antes.json.code]).toEqual([409, 'download_period']);
    mover(ws, 1);
    const despues = await suprimir(ws);
    expect(despues.status, JSON.stringify(despues.json)).toBe(200);
    expect(despues.json.supresion.entrega).toBe('plazo_de_descarga_terminado');
  });

  it('si el aviso no salió, el plazo no corre: se repite el aviso y cuenta desde entonces', async () => {
    const ws = cuenta('Sin aviso');
    correo.falla = true;
    expect((await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name })).json.avisado).toBe(false);
    mover(ws, 40);
    expect((await suprimir(ws)).json.code).toBe('notice_missing');
    correo.falla = false;
    expect((await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name })).json.avisado).toBe(true);
    expect((await suprimir(ws)).json.code).toBe('download_period');
  });
});

describe('condiciones de Ciberseguridad', () => {
  it('tras el certificado no queda el nombre y, 30 días después, tampoco el contacto, ni en la fila ni en el registro de correo', async () => {
    const ws = cuenta('Nombre Reservado', { factura: 'paid', correo: true });
    negocioRun(
      "INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status) VALUES ('ml_cert', 1, NULL, 'legal_supresion', ?, 'x', 'smtp', 'sent')",
      `facturas@${ws.slug}.otro.test`,
    );
    expect((await terminarYSuprimir(ws, { renuncia: 'Correo de Marta Gil: no quiere copia.' })).status).toBe(200);
    // Legal: 30 días desde el envío.
    const enviado = filaDe(ws).certificado_at;
    await supresionesTick(enviado + 30 * DIA - 1);
    expect(filaDe(ws).contacto).toBe(`facturas@${ws.slug}.otro.test`);
    expect(JSON.stringify(filaDe(ws))).not.toContain('Nombre Reservado');
    await supresionesTick(enviado + 30 * DIA);
    const fila = filaDe(ws);
    expect(fila.contacto).toBeNull();
    expect(JSON.stringify(fila)).not.toContain('Nombre Reservado');
    expect(fila.entrega).toMatch(/^renuncia por escrito, anotada el \d/);
    expect(JSON.stringify(fila)).not.toContain('Marta');
    expect(fila.codigo).toBe(ws.client_code);
    expect(negocioGet<{ to_addr: string }>("SELECT to_addr FROM mail_log WHERE id = 'ml_cert'")!.to_addr).toBe('');
    const apuntes = negocioAll<{ action: string; detail: string | null }>(
      "SELECT action, detail FROM audit_log WHERE target_id = ? AND (action LIKE 'supresion%' OR action LIKE 'contrato_terminado%')",
      ws.id,
    );
    expect(apuntes.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(apuntes)).not.toContain('Nombre Reservado');
    expect(apuntes.find((a) => a.action === 'supresion_pedida')!.detail).toBe(ws.client_code);
    // Repetir la petición no falla aunque ya no haya nombre que confirmar.
    const otra = await post(`/api/workspaces/${ws.id}/supresion`, admin(), { confirm: ws.name, via: 'correo_cuenta' });
    expect([otra.status, otra.json.supresion.estado]).toEqual([200, 'hecha']);
  });

  it('de fábrica el certificado espera, visible en el panel y con el contacto; al activar el envío, sale', async () => {
    const leer = () => app.inject({ method: 'GET', url: '/api/supresiones/certificados', headers: admin() });
    const poner = (headers: Record<string, string>, envio: unknown) =>
      app.inject({ method: 'PUT', url: '/api/supresiones/certificados', headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify({ envio }) });
    setSetting('supresionEnvioCertificados', null);
    const ws = cuenta('En espera');
    expect((await terminarYSuprimir(ws)).json.supresion).toMatchObject({ estado: 'hecha', certificadoEn: null, certificadoEnEspera: true });
    // Ni a los 30 días se envía ni se pierde a quién enviarlo.
    negocioRun('UPDATE supresiones SET hecha_at = hecha_at - ? WHERE workspace_id = ?', 40 * 86_400_000, ws.id);
    await supresionesTick();
    expect(certificados(ws)).toBe(0);
    expect(negocioGet<{ contacto: string }>('SELECT contacto FROM supresiones WHERE workspace_id = ?', ws.id)!.contacto).toBe(`facturas@${ws.slug}.otro.test`);
    const r = await leer();
    expect(r.json()).toMatchObject({ envio: false, enEspera: [{ codigo: ws.client_code, falta: null }], fueraDePlazo: [] });
    expect(r.body).not.toContain('@');
    expect((await listarPendientes()).pendientes.find((p) => p.tipo === 'certificado_supresion')?.titulo).toBe('1 certificado de supresión en espera');

    expect((await poner({ authorization: `Bearer ${skyToken}` }, true)).statusCode).toBe(403);
    expect((await poner(admin(), 'si')).statusCode).toBe(400);
    correo.falla = true;
    expect((await poner(admin(), true)).json().envio).toBe(true);
    await supresionesTick();
    // Un primer fallo no lo da por vencido, aunque llevara 40 días esperando.
    expect((await leer()).json().enEspera).toHaveLength(1);
    correo.falla = false;
    await supresionesTick();
    expect(certificados(ws)).toBe(1);
    expect((await leer()).json()).toEqual({ envio: true, enEspera: [], fueraDePlazo: [] });
  });

  it('si el certificado no sale, a los 20 días se avisa y el contacto dura como mucho 90 desde la petición', async () => {
    const [a, b] = [cuenta('Reintento'), cuenta('Nunca sale')];
    const contacto = (ws: WorkspaceRow) => negocioGet<{ contacto: string | null }>('SELECT contacto FROM supresiones WHERE workspace_id = ?', ws.id)!.contacto;
    for (const ws of [a, b]) await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name });
    correo.falla = true;
    for (const ws of [a, b]) {
      await post(`/api/workspaces/${ws.id}/supresion`, admin(), { confirm: ws.name, via: 'correo_cuenta', renuncia: 'No quiere copia de sus datos.' });
      expect(contacto(ws)).toBe(`facturas@${ws.slug}.otro.test`);
    }
    const pedir = (ws: WorkspaceRow, dias: number) => negocioRun('UPDATE supresiones SET created_at = ? WHERE workspace_id = ?', Date.now() - dias * DIA, ws.id);
    const plazo = async () => (await listarPendientes()).pendientes.filter((p) => p.tipo === 'supresion_sin_certificado').map((p) => p.titulo);
    pedir(b, 19);
    expect(await plazo()).toEqual([]);
    pedir(b, 20);
    expect(await plazo()).toEqual([`Supresión sin certificado: ${b.client_code}`]);
    await supresionesTick();
    expect(filaDe(b).aviso_plazo_at).not.toBeNull();
    // El correo, bloqueado, solo se enseña para contestar a quien ya toca.
    const lista = await app.inject({ method: 'GET', url: '/api/supresiones/certificados', headers: admin() });
    expect(lista.json().fueraDePlazo).toEqual([{ id: filaDe(b).id, codigo: b.client_code, pedidaEn: filaDe(b).created_at, contacto: contacto(b) }]);
    // A los 90 días se borra siempre, también con el envío apagado.
    setSetting('supresionEnvioCertificados', null);
    pedir(b, 90);
    await supresionesTick();
    setSetting('supresionEnvioCertificados', '1');
    expect(contacto(a)).not.toBeNull();
    expect(contacto(b)).toBeNull();
    correo.falla = false;
    await supresionesTick();
    expect(filaDe(a)).toMatchObject({ nombre: 'Cuenta suprimida' });
    expect(filaDe(a).certificado_at).not.toBeNull();
    expect(correo.enviados.filter((m) => m.kind === 'legal_supresion').map((m) => m.to)).toEqual([`facturas@${a.slug}.otro.test`]);
  });

  it('un cliente de Mailway sin la referencia de la cuenta no se borra, aunque un proyecto esté vinculado a él', async () => {
    const ws = cuenta('Vínculo ajeno');
    mw.clients.push({ id: 'cli_ajeno', name: 'Otro', slug: 'otro', externalRef: null, suspended: false, planId: 'pln_1' });
    mw.clients.push({ id: 'cli_otra_cuenta', name: 'Otra', slug: 'otra', externalRef: 'skyway:workspace:wsp_otra', suspended: false, planId: 'pln_1' });
    mw.domains.push({ id: 'dom_ajeno', clientId: 'cli_ajeno', domain: 'ajeno.test', status: 'active', ownershipVerifiedAt: 1 });
    for (const cli of ['cli_ajeno', 'cli_otra_cuenta']) {
      const p = createProject(`Web ${cli}`, `web-${cli}`, null, ws.id);
      insertMailwayLink({ project_id: p.id, client_id: cli, client_name: 'x', created_by: null });
    }
    await terminarYSuprimir(ws);
    expect(mw.clients.map((c) => c.id)).toEqual(expect.arrayContaining(['cli_ajeno', 'cli_otra_cuenta']));
    expect(mw.domains.some((d) => d.id === 'dom_ajeno')).toBe(true);
  });

  it('5 peticiones por minuto', async () => {
    const ws = cuenta('Límite');
    const estados: number[] = [];
    for (let i = 0; i < 6; i++) estados.push((await post(`/api/workspaces/${ws.id}/supresion`, admin(), { confirm: 'otro', via: 'correo_cuenta' })).status);
    expect(estados).toEqual([400, 400, 400, 400, 400, 429]);
  });
});

describe('suprimir', () => {
  it('con facturas cobradas: borra el correo en Mailway, las personas y WhatsApp, anonimiza la cuenta y certifica', async () => {
    const ws = cuenta('Panadería Ñandú', { factura: 'paid', correo: true });
    const r = await terminarYSuprimir(ws);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.supresion).toMatchObject({ estado: 'hecha', anonimizada: true, deuda: false });
    expect(r.json.supresion.pasos.correo).toMatchObject({ hecho: true, clientes: 1, dominios: 1 });
    // Mailway: ni cliente, ni dominio, ni buzón.
    expect(mw.clients.some((c) => c.externalRef === `skyway:workspace:${ws.id}`)).toBe(false);
    expect(mw.domains.some((d) => d.domain === `${ws.slug}.test`)).toBe(false);
    expect(mw.mailboxes.some((b) => b.email === `hola@${ws.slug}.test`)).toBe(false);
    // Skyway: cuenta anonimizada y bloqueada, sin personas ni WhatsApp; solicitud vaciada.
    const w = getWorkspace(ws.id)!;
    expect(w.name).toMatch(/^Cliente suprimido /);
    expect([w.billing_email, w.billing_tax_id, w.billing_address, w.notes]).toEqual([null, null, null, null]);
    expect(w.status).toBe('suspended');
    expect(listWorkspaceUsers(ws.id)).toHaveLength(0);
    expect(negocioGet('SELECT id FROM whatsapp_conversations WHERE workspace_id = ?', ws.id)).toBeUndefined();
    expect(negocioGet('SELECT id FROM whatsapp_notas WHERE workspace_id = ?', ws.id)).toBeUndefined();
    expect(negocioGet<{ message: string; email: string }>('SELECT message, email FROM requests WHERE id = ?', `req_${ws.slug}`)).toEqual({ message: '', email: '' });
    // Se conservan la factura (con su copia de los datos) y la aceptación del contrato.
    expect(negocioGet('SELECT id FROM workspace_invoices WHERE workspace_id = ?', ws.id)).toBeDefined();
    expect(negocioGet('SELECT id FROM aceptaciones_legales WHERE workspace_id = ?', ws.id)).toBeDefined();
    // Certificado al contacto guardado antes de borrar, con el plazo de las copias.
    const cert = correo.enviados.find((m) => m.kind === 'legal_supresion')!;
    expect(cert.to).toBe(`facturas@${ws.slug}.otro.test`);
    // Todo de tú y con el texto de Legal (22-12-2026).
    expect(cert.paragraphs.join(' ')).not.toMatch(/\b(usted|le confirmamos|su cuenta|su correo:|sus webs|sus conversaciones|no tenía|a su nombre)\b/i);
    expect(cert.paragraphs.join(' ')).toContain('Se conserva solo lo siguiente, bloqueado cuando la ley lo exige:');
    expect(cert.paragraphs.join(' ')).toContain('no quedará en ellas ninguno de los datos suprimidos. Si antes se restaura una copia, la supresión se vuelve a aplicar.');
    expect(cert.paragraphs.join(' ')).toContain('copias de seguridad');
    expect(cert.paragraphs.join(' ')).toContain('Ley 25/2007');
  });

  it('contratos: se queda bloqueado lo que prueba el contrato y se borra el resto, con sus PDF; el alta y las respuestas se vacían', async () => {
    const ws = cuenta('Con contratos');
    const actor = { nombre: 'admin', userId: null, ip: '', ua: '' };
    const subir = (titulo: string, tipo = 'otro') => subirDocumento({ workspaceId: ws.id, tipo, titulo, notas: 'NOTA INTERNA', pdf: Buffer.from('%PDF-1.4\n%%EOF\n') }, actor);
    const archivar = async (titulo: string, tipo: string) => {
      const d = await subir(titulo, tipo);
      archivarDocumento(d.id, true, actor);
      return d;
    };
    const archivado = await archivar('Contrato en papel', 'encargo');
    const recibo = await archivar('Justificante', 'pago');
    const suelto = await archivar('Folleto', 'otro');
    const borrador = await subir('Sin enviar');
    const reclamado = await subir('Con reclamación');
    negocioRun("UPDATE documentos SET estado = 'anulado', conservar = 1 WHERE id = ?", reclamado.id);
    negocioRun("INSERT INTO captacion_oportunidades (id, slug, nombre, estado, datos, created_at, updated_at) VALUES ('cop_doc', 'con-contratos', 'Con contratos', 'aceptada', '{\"tel\":\"600\"}', 1, 1)");
    negocioRun(
      "INSERT INTO captacion_respuestas (id, uso, jmap_id, slug, tipo, recibida_at, created_at, resumen, borrador) VALUES ('cre_doc', 'captacion', 'j1', 'con-contratos', 'respuesta', 1, 1, 'Quiere la web', 'cifrado')",
    );
    negocioRun(
      `INSERT INTO altas_web (id, workspace_id, quote_id, propuesta_slug, negocio, token_hash, buzones, buzones_creados, aviso_legal, dominio, estado_dns, created_at, updated_at)
       VALUES ('alt_doc', ?, 'quo_doc', 'con-contratos', 'Con contratos', 'h_doc', '["ana"]', '[{"email":"ana@x.test"}]', '{"nif":"1"}', 'suyo-de-antes.es', '{"registros":[{"nombre":"suyo-de-antes.es"}]}', 1, 1)`,
      ws.id,
    );
    // Su primer presupuesto salió antes de tener cuenta; el de otro negocio no se toca.
    const anterior = "INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status) VALUES (?, 1, NULL, 'quote', ?, 'Tu presupuesto', 'smtp', 'sent')";
    negocioRun(anterior, 'ml_previo', ws.billing_email!.toUpperCase());
    negocioRun(anterior, 'ml_ajeno', 'otro-negocio@x.test');

    const estado = await app.inject({ method: 'GET', url: `/api/workspaces/${ws.id}/supresion`, headers: admin() });
    expect(estado.json().archivadosQueSeBorran).toBe(1);

    expect((await terminarYSuprimir(ws)).json.supresion).toMatchObject({ estado: 'hecha', stripe: null });

    expect(getDocumento(recibo.id).estado).toBe('archivado');
    expect(() => getDocumento(suelto.id)).toThrow();
    expect(getDocumento(archivado.id)).toMatchObject({ estado: 'archivado', notas: '', visible: 0 });
    expect((await leerFichero(archivado.id, 'original')).subarray(0, 5).toString()).toBe('%PDF-');
    expect(getDocumento(reclamado.id).conservar).toBe(1);
    expect(() => getDocumento(borrador.id)).toThrow();
    await expect(leerFichero(borrador.id, 'original')).rejects.toThrow();
    expect(negocioGet("SELECT nombre, datos FROM captacion_oportunidades WHERE id = 'cop_doc'")).toEqual({ nombre: 'Suprimida', datos: '{}' });
    expect(negocioGet("SELECT resumen, borrador FROM captacion_respuestas WHERE id = 'cre_doc'")).toEqual({ resumen: null, borrador: null });
    expect(negocioGet("SELECT negocio, buzones, buzones_creados, aviso_legal, dominio, estado_dns FROM altas_web WHERE id = 'alt_doc'")).toEqual({
      negocio: '', buzones: null, buzones_creados: '[]', aviso_legal: null, dominio: null, estado_dns: null,
    });
    const destinatario = (id: string) => negocioGet<{ to_addr: string; subject: string }>('SELECT to_addr, subject FROM mail_log WHERE id = ?', id);
    expect(destinatario('ml_previo')).toEqual({ to_addr: '', subject: '' });
    expect(destinatario('ml_ajeno')?.to_addr).toBe('otro-negocio@x.test');
    const cert = correo.enviados.find((m) => m.kind === 'legal_supresion')!;
    const texto = cert.paragraphs.join(' ');
    expect(texto).toContain('Los contratos y documentos firmados, y los archivados que los justifican');
    expect(texto).toContain('Las facturas y sus justificantes');
    expect(texto).toContain('reclamación abierta, bloqueados hasta que se resuelva');
    expect(texto).not.toContain('Stripe');
  });

  it('fotografías y textos de su web: se borran las filas y los ficheros, y queda la declaración como prueba', async () => {
    const ws = cuenta('Con fotografias');
    const otra = cuenta('Otra con fotografias');
    const foto = Buffer.from('ffd8ffdb0004aaaaffda0004bbbb0102ffd9', 'hex');
    for (const w of [ws, otra]) {
      negocioRun("INSERT INTO aceptaciones_legales (id, workspace_id, documento, version, url, at, via) VALUES (?, ?, 'encargo', '1.2', 'https://nubimio.test/c', ?, 'client_link')", `ac_${w.id}`, w.id, Date.now());
      negocioRun(
        "INSERT INTO altas_web (id, workspace_id, quote_id, negocio, modo, estado, token_hash, tipo, created_at, updated_at) VALUES (?, ?, ?, 'Horno', 'nuevo', 'esperando_dominio', ?, 'web', 1, 1)",
        `alt_${w.id}`, w.id, `quo_${w.id}`, `h_${w.id}`,
      );
      await subirContenidos(getAlta(`alt_${w.id}`)!, { fotos: [{ nombre: 'a.jpg', datos: foto }], texto: 'Abrimos a las 9.', declaracion: DECLARACION.version, ip: '203.0.113.9', ua: 'x' });
    }
    const carpeta = path.join(config.dataDir, 'contenidos');
    expect(fs.readdirSync(carpeta)).toHaveLength(4);

    expect((await terminarYSuprimir(ws)).json.supresion).toMatchObject({ estado: 'hecha' });

    expect(negocioAll<{ workspace_id: string }>('SELECT DISTINCT workspace_id FROM alta_contenidos')).toEqual([{ workspace_id: otra.id }]);
    expect(fs.readdirSync(carpeta)).toHaveLength(2);
    expect(negocioGet('SELECT version FROM declaraciones_contenidos WHERE workspace_id = ?', ws.id)).toEqual({ version: DECLARACION.version });
    const texto = correo.enviados.find((m) => m.kind === 'legal_supresion')!.paragraphs.join(' ');
    expect(texto).toContain('Las fotografías y los textos que enviaste');
    expect(texto).toContain('Tu declaración sobre los derechos');
  });

  it('con deuda: conserva bloqueados los datos para cobrar', async () => {
    const ws = cuenta('Moroso', { factura: 'issued' });
    const r = await terminarYSuprimir(ws);
    expect(r.json.supresion).toMatchObject({ estado: 'hecha', deuda: true });
    const w = getWorkspace(ws.id)!;
    expect(w.name).toBe('Moroso');
    expect(w.billing_tax_id).toBe('12345678Z');
    expect(w.notes).toBeNull();
    expect(listWorkspaceUsers(ws.id)).toHaveLength(0);
    const cert = correo.enviados.find((m) => m.kind === 'legal_supresion')!;
    expect(cert.paragraphs.join(' ')).toContain('importes pendientes');
  });

  it('sin facturas: la cuenta se elimina y la fila de la supresión queda', async () => {
    const ws = cuenta('Sin facturas');
    const r = await terminarYSuprimir(ws);
    expect(r.json.supresion).toMatchObject({ estado: 'hecha', anonimizada: false });
    expect(getWorkspace(ws.id)).toBeUndefined();
    expect(negocioGet('SELECT id FROM supresiones WHERE workspace_id = ?', ws.id)).toBeDefined();
  });

  it('Mailway sin responder: queda pendiente, no toca la cuenta ni certifica; el tick la termina', async () => {
    const ws = cuenta('Correo caído', { factura: 'paid', correo: true });
    mw.down = true;
    const r = await terminarYSuprimir(ws);
    expect(r.status).toBe(202);
    expect(r.json.supresion.estado).toBe('pendiente');
    expect(r.json.supresion.motivo).toMatch(/Mailway/);
    expect(getWorkspace(ws.id)!.name).toBe('Correo caído');
    expect(listWorkspaceUsers(ws.id)).toHaveLength(1);
    expect(correo.enviados.some((m) => m.kind === 'legal_supresion')).toBe(false);
    mw.down = false;
    // El tick espera 15 min entre intentos.
    await supresionesTick(Date.now() + 16 * 60_000);
    const fila = negocioGet<{ estado: string }>('SELECT estado FROM supresiones WHERE workspace_id = ?', ws.id)!;
    expect(fila.estado).toBe('hecha');
    expect(mw.clients.some((c) => c.externalRef === `skyway:workspace:${ws.id}`)).toBe(false);
    expect(correo.enviados.filter((m) => m.kind === 'legal_supresion')).toHaveLength(1);
  });
});

/** Una persona que está en la base sin pasar por `createUser`: la trajo una copia o se coló por otra vía. */
function reaparece(ws: WorkspaceRow, creada: number): void {
  negocioRun("INSERT INTO users (id, email, password_hash, role, workspace_id, created_at) VALUES (?, ?, 'x', 'owner', ?, ?)", `usr_${ws.slug}_r`, `vuelve@${ws.slug}.test`, ws.id, creada);
}
const fila = (ws: WorkspaceRow) =>
  negocioGet<{ estado: string; motivo: string | null; deuda: number; cobro_cerrado_at: number | null }>('SELECT * FROM supresiones WHERE workspace_id = ?', ws.id)!;
const certificados = (ws: WorkspaceRow) => correo.enviados.filter((m) => m.kind === 'legal_supresion' && m.to === `facturas@${ws.slug}.otro.test`).length;

describe('una cuenta suprimida no vuelve', () => {
  it('no se reactiva ni recibe datos, personas, proyectos o suscripciones', async () => {
    const ws = cuenta('No vuelve', { factura: 'issued' });
    await terminarYSuprimir(ws);
    const producto = createProduct({ name: 'Otra web' });
    const intentos = [
      () => updateWorkspace(ws.id, { status: 'active' }),
      () => updateWorkspace(ws.id, { billing_tax_id: '87654321X' }),
      () => createUser('nueva@vuelve.test', 'x', 'owner', ws.id),
      () => createProject('Web nueva', 'web-nueva-vuelve', null, ws.id),
      () =>
        createSubscription({
          workspace_id: ws.id, product_id: producto.id, service_id: null, qty: 1, unit_cents: 100, currency: 'EUR',
          interval: 'monthly', status: 'active', anchor_day: 1, started_at: Date.now(), cancelled_at: null,
        }),
    ];
    for (const intento of intentos) expect(intento).toThrow(/se han suprimido/);
    const r = await app.inject({ method: 'PATCH', url: `/api/workspaces/${ws.id}`, headers: admin(), payload: { status: 'active' } });
    expect(r.statusCode).toBe(409);
    expect(getWorkspace(ws.id)!.status).toBe('suspended');
  });

  it('con datos posteriores a la supresión no se borra nada, ni al arrancar ni tras importar', async () => {
    const [a, b] = [cuenta('Cliente activo', { factura: 'paid' }), cuenta('Importada activa', { factura: 'paid', correo: true })];
    await terminarYSuprimir(a);
    vi.setSystemTime(Date.now() + 1000);
    reaparece(a, Date.now());
    revisarSupresiones();
    await supresionesTick(Date.now() + 16 * 60_000);
    expect(listWorkspaceUsers(a.id)).toHaveLength(1);
    expect(fila(a).estado).toBe('hecha');

    fs.writeFileSync(
      path.join(config.dataDir, 'supresiones-tras-restaurar.json'),
      JSON.stringify([{ id: 'sup_importada02', workspace_id: b.id, via: 'correo_cuenta', created_at: 1, hecha_at: b.created_at - 1, certificado_at: 3 }]),
    );
    expect(importarSupresionesTrasRestaurar(config.dataDir)).toBe(1);
    await supresionesTick(Date.now() + 32 * 60_000);
    expect(getWorkspace(b.id)!.name).toBe('Importada activa');
    expect(listWorkspaceUsers(b.id)).toHaveLength(1);
    expect(mw.domains.some((d) => d.domain === `${b.slug}.test`)).toBe(true);
    expect(fila(b)).toMatchObject({ estado: 'pendiente', motivo: expect.stringContaining('posteriores') });
  });
});

describe('Mailway: solo él puede decir que no hay correo', () => {
  it('un 404 en texto de otro (Traefik) no cuenta como borrado', async () => {
    const ws = cuenta('Proxy', { factura: 'paid', correo: true });
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async () => new Response('404 page not found\n', { status: 404, headers: { 'content-type': 'text/plain' } })));
    let r;
    try {
      r = await terminarYSuprimir(ws);
    } finally {
      vi.stubGlobal('fetch', real);
    }
    expect(r.status).toBe(202);
    expect(r.json.supresion.pasos).toEqual({});
    expect(getWorkspace(ws.id)!.name).toBe('Proxy');
    expect(listWorkspaceUsers(ws.id)).toHaveLength(1);
    expect(certificados(ws)).toBe(0);
  });

  it('si el 404 llega a mitad, tampoco: ni en la búsqueda ni al borrar', async () => {
    const ws = cuenta('Proxy a mitad', { factura: 'paid', correo: true });
    const real = globalThis.fetch;
    for (const corte of ['/by-ref', '/summary', '/api/domains/']) {
      vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => (String(url).includes(corte) ? new Response('404 page not found', { status: 404 }) : real(url, init))));
      try {
        if (corte === '/by-ref') await terminarYSuprimir(ws);
        else await supresionesTick(Date.now() + 16 * 60_000);
      } finally {
        vi.stubGlobal('fetch', real);
      }
      expect([corte, fila(ws).estado]).toEqual([corte, 'pendiente']);
      negocioRun('UPDATE supresiones SET intento_at = NULL WHERE workspace_id = ?', ws.id);
    }
    expect(listWorkspaceUsers(ws.id)).toHaveLength(1);
  });

  it('con su web en otro servidor no se da por hecha, y dice cuál es', async () => {
    const ws = cuenta('Trasladada', { factura: 'paid', correo: false });
    const p = createProject('Web trasladada', 'web-trasladada', null, ws.id);
    marcarEnOtroServidor(p.id, { servidor: '203.0.113.9', desde: Date.now(), enMarcha: [] });
    const r = await terminarYSuprimir(ws);
    expect(r.json.supresion).toMatchObject({ estado: 'pendiente', motivo: 'El proyecto «Web trasladada» está en otro servidor: elimínalo allí y después aquí.' });
    expect(getProject(p.id)).toBeDefined();
  });

  it('sin la conexión configurada, una cuenta con un proyecto vinculado espera', async () => {
    const ws = cuenta('Sin conexión', { factura: 'paid' });
    const p = createProject('Web con correo', 'web-con-correo', null, ws.id);
    insertMailwayLink({ project_id: p.id, client_id: 'cli_x', client_name: 'x', created_by: null });
    const antes = negocioAll<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE 'mailway.%'");
    negocioRun("DELETE FROM settings WHERE key LIKE 'mailway.%'");
    try {
      const r = await terminarYSuprimir(ws);
      expect(r.json.supresion).toMatchObject({ estado: 'pendiente', motivo: expect.stringContaining('no está configurada') });
    } finally {
      for (const f of antes) negocioRun('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', f.key, f.value);
    }
    expect(listWorkspaceUsers(ws.id)).toHaveLength(1);
  });
});

describe('la deuda y las exportaciones', () => {
  const pagar = (ws: WorkspaceRow) => negocioRun("UPDATE workspace_invoices SET status = 'paid', paid_at = ? WHERE workspace_id = ?", Date.now(), ws.id);
  const presupuesto = (ws: WorkspaceRow) =>
    negocioRun(
      `INSERT INTO quotes (id, number, status, workspace_id, customer_name, email, title, lines, currency, created_at, updated_at) VALUES (?, ?, 'accepted', ?, 'Ana Ruiz', 'ana@x.test', 'Web', '[]', 'EUR', 1, 1)`,
      `quo_${ws.slug}`,
      `P-${ws.slug}`,
      ws.id,
    );

  it('la conformidad con una web a medida se conserva con su presupuesto; los minutos y el aviso no dicen de quién eran', async () => {
    const ws = cuenta('Con web a medida', { factura: 'paid' });
    presupuesto(ws);
    const [enc, quo, commit] = [`enc_${ws.slug}`, `quo_${ws.slug}`, 'a'.repeat(40)];
    negocioRun(
      "INSERT INTO encargos_web (id, quote_id, titulo, tipo, etapa, commit_sha, url_prueba, created_at, updated_at) VALUES (?, ?, 'Web de Ana', 'web', 'cliente', ?, 'https://prueba.test', 1, 1)",
      enc,
      quo,
      commit,
    );
    const duena = listWorkspaceUsers(ws.id)[0];
    const { huella } = textoConformidad(getQuote(quo)!);
    conformidadDelCliente(enc, ws.id, { commit, texto: huella, nombre: 'Ana Ruiz' }, duena);
    registrarMinutos({ workspaceId: ws.id, encargoId: enc, concepto: 'construccion', quien: 'agente', minutos: 45, referencia: `panel-${ws.slug}`, actor: 'x' });
    bloquearEncargo(enc, 'Ana no contesta', { nombre: 'administración', admin: true });
    const avisos = () => negocioAll('SELECT id FROM alerts WHERE dedupe_key GLOB ?', `encargo_web:${enc}:*`);
    expect(avisos()).toHaveLength(1);

    // Activa, la administración la consulta también desde el panel de Nubimio; suprimida, solo con su sesión.
    const legal = async (headers: Record<string, string>, id = ws.id) => (await app.inject({ url: `/api/workspaces/${id}/legal`, headers })).statusCode;
    const token = { authorization: `Bearer ${skyToken}` };
    const usuario = getUserByEmail('admin@example.com')!;
    const secreto = `skg_${'a'.repeat(48)}`;
    insertGestionKey({ name: 'Panel', key_hash: hashGestion(secreto), prefix: secreto.slice(0, 12), created_by: usuario.id });
    const clave = () => ({
      authorization: `Bearer ${secreto}`,
      'x-gestion-user': usuario.id,
      'x-gestion-session': crearSesionGestion(getActiveGestionKeyByHash(hashGestion(secreto))!, usuario).session,
    });
    expect([await legal(admin()), await legal(token), await legal(clave())]).toEqual([200, 200, 200]);

    await terminarYSuprimir(ws);

    expect(getWorkspace(ws.id)).toBeDefined();
    expect([await legal(admin()), await legal(token), await legal(clave())]).toEqual([200, 404, 404]);
    expect(await legal(admin(), 'wsp_no_existe')).toBe(404);
    expect(avisos()).toHaveLength(0);
    expect(negocioGet<{ customer_name: string }>('SELECT customer_name FROM quotes WHERE id = ?', quo)!.customer_name).toBe('Cliente suprimido');
    const prueba = () => aceptacionesDe(ws.id).find((a) => a.documento === 'conformidad_web');
    expect(prueba()).toMatchObject({ nombre: `Ana Ruiz <${duena.email}>`, huella });
    expect(JSON.parse(prueba()!.presupuesto!)).toMatchObject({ numero: `P-${ws.slug}`, cliente: 'Ana Ruiz', titulo: 'Web' });
    expect(correo.enviados.find((m) => m.kind === 'legal_supresion')!.paragraphs.join(' ')).toContain('La conformidad con la web entregada');
    expect(negocioAll('SELECT minutos FROM minutos_trabajo WHERE workspace_id = ? OR encargo_id = ? OR referencia = ?', ws.id, enc, `panel-${ws.slug}`)).toHaveLength(0);
    expect(negocioAll('SELECT minutos FROM minutos_trabajo WHERE minutos = 45')).toHaveLength(1);

    // A los 5 años del fin del contrato se borra.
    purgarPlazos(haceMeses(Date.now(), -59));
    expect(prueba()).toBeDefined();
    purgarPlazos(haceMeses(Date.now(), -61));
    expect(prueba()).toBeUndefined();
  });

  it('no queda ningún aviso con su nombre, aunque no lleve la cuenta, y los de otros siguen', async () => {
    const ws = cuenta('Bar Olvido', { factura: 'paid' });
    presupuesto(ws);
    negocioRun("UPDATE quotes SET propuesta_slug = 'bar-olvido' WHERE workspace_id = ?", ws.id);
    negocioRun("UPDATE workspaces SET contact_name = 'Marta' WHERE id = ?", ws.id);
    const aviso = (title: string, dedupe_key: string, message = '.') => insertAlert({ severity: 'info', type: 'prueba', title, message, dedupe_key })!.id;
    const suyos = [
      aviso('Un cliente ha subido contenidos para su web', 'alta:contenidos:alt_x', 'BAR OLVIDO: los archivos están en su alta.'),
      aviso('Correo de propuesta devuelto (Otro nombre)', 'captacion:envio:rebote:bar-olvido'),
      aviso('Correo devuelto: Bar Olvido', 'pendiente:correo'),
      aviso('Pedido sin pagar', 'pedidos', `Presupuesto P-${ws.slug}, de Ana Ruiz.`),
    ];
    const ajenos = [aviso('Bar Olvidos ha respondido a la propuesta', 'captacion:respuesta:captacion:bar-olvidos'), aviso('Marta Gil ha pedido una llamada', 'solicitud:otra'), aviso('Disco del servidor al 90 %', 'system:disco-prueba')];
    // Los correos de esos avisos que aún no han salido.
    const correoDe = (heading: string, paragraphs: string[], url = 'https://panel.test/pendiente') => apuntarAviso({ subject: 'Aviso', heading, paragraphs, action: { label: 'Abrir', url } });
    const correosSuyos = [correoDe('Respuesta a una propuesta', ['Ha escrito esto:\nBar Olvido quiere la web.']), correoDe('Contenidos recibidos', ['Están en su alta.'], 'https://panel.test/captacion?slug=bar-olvido')];
    const correosAjenos = [correoDe('Respuesta a una propuesta', ['Bar Olvidos quiere la web.'], 'https://panel.test/captacion?slug=bar-olvidos')];
    await terminarYSuprimir(ws);
    const cola = new Set(negocioAll<{ id: string }>('SELECT id FROM avisos_por_enviar').map((a) => a.id));
    expect(correosSuyos.filter((id) => cola.has(id))).toEqual([]);
    expect(correosAjenos.filter((id) => cola.has(id))).toEqual(correosAjenos);
    const quedan = new Set(negocioAll<{ id: string }>('SELECT id FROM alerts').map((a) => a.id));
    expect(suyos.filter((id) => quedan.has(id))).toEqual([]);
    expect(ajenos.filter((id) => quedan.has(id))).toEqual(ajenos);
  });

  it('al cobrarse se borran los datos que se guardaban para cobrar, sin repetir el certificado', async () => {
    const ws = cuenta('Paga después', { factura: 'issued' });
    presupuesto(ws);
    negocioRun(
      "INSERT INTO encargos_web (id, quote_id, titulo, tipo, etapa, repositorio, url_prueba, conformidad_por, created_at, updated_at) VALUES (?, ?, 'Web de Paga', 'web', 'cliente', 'casa/paga', 'https://paga.test', 'ana@x.test', 1, 1)",
      `enc_${ws.slug}`,
      `quo_${ws.slug}`,
    );
    negocioRun("INSERT INTO encargos_web_eventos (encargo_id, tipo, etapa, actor, detalle, created_at) VALUES (?, 'nota', 'cliente', 'x', 'Ana pide otro color', 1)", `enc_${ws.slug}`);
    const encargo = () => negocioGet<Record<string, unknown>>('SELECT titulo, etapa, repositorio, url_prueba, conformidad_por FROM encargos_web WHERE quote_id = ?', `quo_${ws.slug}`);
    await terminarYSuprimir(ws);
    await supresionesTick();
    expect(getWorkspace(ws.id)!.billing_tax_id).toBe('12345678Z');
    // El encargo sigue a su presupuesto: con deuda, los dos esperan al cobro.
    expect(encargo()).toMatchObject({ titulo: 'Web de Paga', conformidad_por: 'ana@x.test' });
    expect(certificados(ws)).toBe(1);
    pagar(ws);
    await supresionesTick();
    expect(encargo()).toEqual({ titulo: 'Suprimido', etapa: 'cancelado', repositorio: null, url_prueba: null, conformidad_por: null });
    expect(negocioGet('SELECT id FROM encargos_web_eventos WHERE encargo_id = ?', `enc_${ws.slug}`)).toBeUndefined();
    const w = getWorkspace(ws.id)!;
    expect([w.billing_tax_id, w.billing_email, w.billing_address]).toEqual([null, null, null]);
    expect(w.name).toMatch(/^Cliente suprimido /);
    expect(negocioGet<{ customer_name: string }>('SELECT customer_name FROM quotes WHERE id = ?', `quo_${ws.slug}`)!.customer_name).toBe('Cliente suprimido');
    expect(fila(ws).cobro_cerrado_at).not.toBeNull();
    expect(certificados(ws)).toBe(1);
    expect(revisarSupresiones()).toBe(0);
  });

  it('sin cobrar, se borran a los 5 años', async () => {
    const ws = cuenta('No paga', { factura: 'issued' });
    await terminarYSuprimir(ws);
    const dentroDe = (anios: number) => {
      const d = new Date();
      return d.setUTCFullYear(d.getUTCFullYear() + anios);
    };
    await supresionesTick(dentroDe(5) - 2 * 86_400_000);
    expect(getWorkspace(ws.id)!.name).toBe('No paga');
    await supresionesTick(dentroDe(5) + 2 * 86_400_000);
    expect(getWorkspace(ws.id)!.name).toMatch(/^Cliente suprimido /);
  });

  it('cuenta la deuda que hay al aplicarla, no la que había al pedirla', async () => {
    const [paga, debe] = [cuenta('Paga entre medias', { factura: 'issued', correo: true }), cuenta('Debe entre medias', { factura: 'paid', correo: true })];
    mw.down = true;
    for (const ws of [paga, debe]) expect((await terminarYSuprimir(ws)).status).toBe(202);
    pagar(paga);
    negocioRun("UPDATE workspace_invoices SET status = 'issued' WHERE workspace_id = ?", debe.id);
    mw.down = false;
    await supresionesTick(Date.now() + 16 * 60_000);
    expect([fila(paga).deuda, fila(debe).deuda]).toEqual([0, 1]);
    const [certPaga, certDebe] = [paga, debe].map((ws) => correo.enviados.find((m) => m.to === `facturas@${ws.slug}.otro.test` && m.kind === 'legal_supresion')!.paragraphs.join(' '));
    expect(certPaga).not.toContain('importes pendientes');
    expect(certDebe).toContain('importes pendientes');
    expect(revisarSupresiones()).toBe(0);
  });

  it('el ZIP de la exportación se borra al suprimir, también el que quedó a medias', async () => {
    const ws = cuenta('Con ZIP', { factura: 'paid' });
    fs.mkdirSync(carpetaExportaciones(), { recursive: true });
    const [entero, parcial] = [rutaExportacion('exp_conzip0001')!, `${rutaExportacion('exp_conzip0002')!}.parcial`];
    for (const f of [entero, parcial]) fs.writeFileSync(f, 'datos');
    negocioRun("INSERT INTO exportaciones (id, workspace_id, estado, pedida_por, via, created_at, expires_at) VALUES ('exp_conzip0001', ?, 'lista', 'ana@x.test', 'portal', 1, ?), ('exp_conzip0002', ?, 'preparando', 'ana@x.test', 'portal', 1, NULL)", ws.id, Date.now() + 1e9, ws.id);
    expect((await terminarYSuprimir(ws)).status).toBe(200);
    expect([fs.existsSync(entero), fs.existsSync(parcial)]).toEqual([false, false]);
    expect(negocioAll('SELECT DISTINCT estado, pedida_por FROM exportaciones WHERE workspace_id = ?', ws.id)).toEqual([{ estado: 'caducada', pedida_por: '' }]);
  });

  it('con una exportación preparándose no se suprime, y suprimida no se puede pedir otra', async () => {
    const ws = cuenta('Preparando', { factura: 'paid' });
    await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name });
    await pedirExportacion(ws.id, 'admin', 'admin');
    const pedir = () => post(`/api/workspaces/${ws.id}/supresion`, admin(), { confirm: ws.name, via: 'correo_cuenta', renuncia: 'No quiere copia de sus datos.' });
    expect((await pedir()).json.code).toBe('export_in_progress');
    await esperarExportaciones();
    await new Promise((r) => setImmediate(r));
    expect((await pedir()).status).toBe(200);
    await expect(pedirExportacion(ws.id, 'admin', 'admin')).rejects.toThrow(/se han suprimido/);
  });
});

describe('borrado real', () => {
  it('el certificado espera a que lo eliminado no esté en los ficheros, y su fecha y la de las copias son las de ese día', async () => {
    const ws = cuenta('Con ficheros', { correo: true });
    mailwayLimpio(Date.now() - 1000); // la última limpieza, anterior
    expect((await terminarYSuprimir(ws)).json.supresion).toMatchObject({ estado: 'hecha', certificadoEnEspera: true, borradoRealEn: null });
    expect(certificados(ws)).toBe(0);
    expect(filaDe(ws).borrado_real_falta).toContain('ficheros del motor');
    const at = JSON.parse(filaDe(ws).pasos).correo.at as number;

    // Antes de 15 minutos no se vuelve a preguntar.
    mailwayLimpio(at + 5 * DIA);
    await supresionesTick(Date.now() + 60_000);
    expect(certificados(ws)).toBe(0);
    vi.setSystemTime(at + 6 * DIA);
    await supresionesTick();
    const texto = correo.enviados.find((m) => m.kind === 'legal_supresion')!.paragraphs.join(' ');
    const dia = (ms: number) => new Intl.DateTimeFormat('es-ES', { dateStyle: 'long', timeZone: 'Europe/Madrid' }).format(new Date(ms));
    expect(texto).toContain(`el ${dia(at + 6 * DIA)} se suprimieron`);
    expect(texto).toContain(`como tarde el ${dia(at + 6 * DIA + 210 * DIA)}`);
  });

  it('falla cerrado: sin saberlo todo, no está hecho', async () => {
    const t = 1_000_000;
    const falta = (o: Record<string, unknown> = {}) => faltaEnMailway({ ...mw.infoOverride, ...o } as any, t);
    mailwayLimpio(t + 1);
    expect(falta()).toBeNull();
    expect(falta({ features: {} })).toContain('versión de Mailway');
    expect(falta({ borradoReal: null })).toContain('versión de Mailway');
    for (const parte of ['correo', 'webmail', 'bases']) {
      expect(falta({ borradoReal: { ...(mw.infoOverride.borradoReal as object), [parte]: undefined } }), parte).not.toBeNull();
    }
    mailwayLimpio(t + 1, { motoresAnteriores: 1 });
    expect(falta()).toContain('motor de correo anterior');
    mailwayLimpio(t - 1);
    expect(falta()).toContain('ficheros del motor');
    // Nada eliminado desde la última limpieza: aquel borrado ya entró en ella.
    mailwayLimpio(t - 1, { pendiente: false });
    expect(falta()).toContain('base de datos de Mailway');

    const ws = cuenta('Sin respuesta', { correo: true });
    expect((await terminarYSuprimir(ws)).status).toBe(200);
    negocioRun('UPDATE supresiones SET borrado_real_at = NULL, borrado_real_intento_at = NULL, certificado_at = NULL WHERE workspace_id = ?', ws.id);
    correo.enviados.length = 0;
    mw.down = true;
    await supresionesTick();
    expect([certificados(ws), filaDe(ws).borrado_real_falta]).toEqual([0, 'Mailway no responde: no se puede comprobar el borrado del correo.']);
  });

  it('si el correo vuelve al restaurar Mailway, no hay certificado', async () => {
    // Por la referencia de la cuenta y, con otra (la de un proyecto ya borrado), por el id que tenía.
    for (const [nombre, otraReferencia] of [['Vuelve una', null], ['Vuelve dos', 'skyway:project:prj_borrado']] as const) {
      const ws = cuenta(nombre, { correo: true });
      const cliente = { ...mw.clients.find((c) => c.id === `cli_${ws.slug}`)! };
      mailwayLimpio(Date.now() - 1000);
      await terminarYSuprimir(ws);
      mw.clients.push({ ...cliente, externalRef: otraReferencia ?? cliente.externalRef });
      mailwayLimpio(Date.now() + DIA);
      vi.setSystemTime(Date.now() + 16 * 60_000);
      await supresionesTick();
      expect([certificados(ws), filaDe(ws).borrado_real_at], nombre).toEqual([0, null]);
      expect(filaDe(ws).borrado_real_falta, nombre).toContain('ha vuelto a Mailway');

      mw.clients = mw.clients.filter((c) => c.id !== cliente.id);
      vi.setSystemTime(Date.now() + 16 * 60_000);
      await supresionesTick();
      expect(certificados(ws), nombre).toBe(1);
      correo.enviados.length = 0;
    }
  });

  it('sin la base de Skyway compactada tampoco sale', async () => {
    const compactada = negocioGet<{ value: string }>("SELECT value FROM settings WHERE key = 'baseCompactadaAt'")!.value;
    setSetting('baseCompactadaAt', null);
    const ws = cuenta('Sin compactar');
    await terminarYSuprimir(ws);
    expect([certificados(ws), filaDe(ws).borrado_real_at]).toEqual([0, null]);
    setSetting('baseCompactadaAt', compactada);
  });

  it('si el correo se eliminó en un intento anterior, no pasa por «no tenía correo»', async () => {
    const ws = cuenta('A medias', { correo: true });
    mailwayLimpio(Date.now() - 1000);
    await terminarYSuprimir(ws);
    // Mailway lo eliminó, pero el paso no llegó a anotarse como hecho.
    negocioRun("UPDATE supresiones SET estado = 'pendiente', intento_at = NULL, pasos = ? WHERE workspace_id = ?", JSON.stringify({ correo: { hecho: false, clientes: 1, dominios: 1 } }), ws.id);
    await supresionesTick();
    expect(JSON.parse(filaDe(ws).pasos).correo).toMatchObject({ hecho: true, sinCorreo: false, clientes: 1, dominios: 1 });
    expect(certificados(ws)).toBe(0);
  });

  it('lo suprimido desaparece de los ficheros de la base', async () => {
    const marca = 'marca-que-no-debe-quedar';
    const ws = cuenta('Con marca');
    negocioRun('UPDATE requests SET message = ? WHERE id = ?', `${marca} `.repeat(500), `req_${ws.slug}`);
    const enFicheros = () => ['skyway.db', 'skyway.db-wal'].map((f) => path.join(config.dataDir, f)).some((f) => fs.existsSync(f) && fs.readFileSync(f).includes(marca));
    expect(enFicheros()).toBe(true);
    await terminarYSuprimir(ws);
    expect(filaDe(ws).borrado_real_at).not.toBeNull();
    expect(enFicheros()).toBe(false);
  });

  it('la dirección del aviso de fin y la anterior no quedan en ninguna tabla que se conserva', async () => {
    const ws = cuenta('Direccion Del Aviso', { factura: 'paid', correo: true });
    expect((await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name, noticeEmail: 'ana.particular@casa.test' })).status).toBe(200);
    expect((await post(`/api/workspaces/${ws.id}/supresion`, admin(), { confirm: ws.name, via: 'correo_cuenta', renuncia: 'Correo del cliente del 21-12: no quiere copia.' })).status).toBe(200);
    const fin = negocioGet<Record<string, unknown>>('SELECT * FROM contratos_fin WHERE workspace_id = ?', ws.id)!;
    expect(fin.fin_at).toBeTypeOf('number');
    expect(JSON.stringify(fin)).not.toContain('@');
  });
});

describe('restaurar una copia', () => {
  it('si reaparecen datos de una cuenta suprimida, la supresión se reabre y se vuelve a aplicar sin repetir el certificado', async () => {
    const ws = cuenta('Restaurada', { factura: 'paid' });
    await terminarYSuprimir(ws);
    correo.enviados.length = 0;
    // La copia trae otra vez a la dueña y los datos de facturación.
    reaparece(ws, ws.created_at);
    negocioRun("UPDATE workspaces SET name = 'Restaurada', billing_tax_id = '12345678Z' WHERE id = ?", ws.id);
    expect(revisarSupresiones()).toBe(1);
    await supresionesTick(Date.now() + 16 * 60_000);
    expect(getWorkspace(ws.id)!.billing_tax_id).toBeNull();
    expect(listWorkspaceUsers(ws.id)).toHaveLength(0);
    expect(certificados(ws)).toBe(0);
  });

  it('importa las supresiones que la copia restaurada no tenía y las aplica', async () => {
    const ws = cuenta('Posterior a la copia', { factura: 'paid' });
    const ruta = path.join(config.dataDir, 'supresiones-tras-restaurar.json');
    fs.writeFileSync(
      ruta,
      JSON.stringify([{ id: 'sup_importada01', workspace_id: ws.id, nombre: ws.name, via: 'correo_cuenta', entrega: 'renuncia', created_at: 1, hecha_at: Date.now(), certificado_at: 3 }]),
    );
    expect(importarSupresionesTrasRestaurar(config.dataDir)).toBe(1);
    expect(fs.existsSync(ruta)).toBe(false);
    await supresionesTick(Date.now() + 16 * 60_000);
    expect(getWorkspace(ws.id)!.name).toMatch(/^Cliente suprimido /);
    expect(certificados(ws)).toBe(0);
  });

  it('borra el fichero de supresiones aunque no se pueda leer, sin importar nada', () => {
    const ruta = path.join(config.dataDir, 'supresiones-tras-restaurar.json');
    fs.writeFileSync(ruta, '{roto');
    expect(importarSupresionesTrasRestaurar(config.dataDir)).toBe(0);
    expect(fs.existsSync(ruta)).toBe(false);
    expect(fs.readdirSync(config.dataDir).some((f) => f.startsWith('supresiones-tras-restaurar'))).toBe(false);
  });
});
