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

const correo = vi.hoisted(() => ({ falla: false, enviados: [] as { to: string; subject: string; kind?: string; paragraphs: string[]; formal?: boolean }[] }));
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
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { config } from '../src/config';
import {
  closeDb,
  createInvoice,
  createProduct,
  createProject,
  createSubscription,
  createUser,
  createWorkspaceRow,
  getSubscription,
  getUserByEmail,
  getWorkspace,
  initDb,
  insertApiToken,
  insertMailwayLink,
  listWorkspaceUsers,
  negocioAll,
  negocioGet,
  negocioRun,
  updateWorkspace,
} from '../src/db';
import { RUTAS_GESTION } from '../src/gestionauth';
import { archivarDocumento, getDocumento, leerFichero, subirDocumento } from '../src/documentos';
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
  updateWorkspace(ws.id, { billing_email: `facturas@${ws.slug}.test`, billing_tax_id: '12345678Z', billing_address: 'Calle Mayor 1', notes: 'nota interna' });
  createUser(`duena@${ws.slug}.test`, hashPassword('secreto123'), 'owner', ws.id);
  negocioRun(
    "INSERT INTO whatsapp_conversations (id, wa_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, 1, 1)",
    `wac_${ws.slug}`,
    `346${Math.floor(Math.random() * 1e8)}`,
    ws.id,
  );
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

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  initDb();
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

  it('terminar el contrato avisa de usted una vez, con la descarga y el código de traslado', async () => {
    const ws = cuenta('Aviso');
    expect((await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name })).json.avisado).toBe(true);
    expect((await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name })).json.avisado).toBe(false);
    const avisos = correo.enviados.filter((m) => m.kind === 'legal_fin_contrato');
    expect(avisos).toHaveLength(1);
    expect(avisos[0].formal).toBe(true);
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
    expect(otra.json).toEqual({ finAt: Date.now(), avisado: true });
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
  it('tras el certificado no quedan ni el contacto ni el nombre, tampoco en la auditoría ni en el registro de correo', async () => {
    const ws = cuenta('Nombre Reservado', { factura: 'paid', correo: true });
    negocioRun(
      "INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status) VALUES ('ml_cert', 1, NULL, 'legal_supresion', ?, 'x', 'smtp', 'sent')",
      `facturas@${ws.slug}.test`,
    );
    expect((await terminarYSuprimir(ws, { renuncia: 'Correo de Marta Gil: no quiere copia.' })).status).toBe(200);
    const fila = negocioGet<{ entrega: string; contacto: string | null; nombre: string; codigo: string }>('SELECT * FROM supresiones WHERE workspace_id = ?', ws.id)!;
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

  it('si el certificado no sale, el contacto espera al reintento y como mucho 30 días', async () => {
    const [a, b] = [cuenta('Reintento'), cuenta('Nunca sale')];
    const contacto = (ws: WorkspaceRow) => negocioGet<{ contacto: string | null }>('SELECT contacto FROM supresiones WHERE workspace_id = ?', ws.id)!.contacto;
    for (const ws of [a, b]) await post(`/api/workspaces/${ws.id}/fin-contrato`, admin(), { confirm: ws.name });
    correo.falla = true;
    for (const ws of [a, b]) {
      await post(`/api/workspaces/${ws.id}/supresion`, admin(), { confirm: ws.name, via: 'correo_cuenta', renuncia: 'No quiere copia de sus datos.' });
      expect(contacto(ws)).toBe(`facturas@${ws.slug}.test`);
    }
    negocioRun('UPDATE supresiones SET hecha_at = hecha_at - ? WHERE workspace_id = ?', 30 * 86_400_000, b.id);
    await supresionesTick();
    expect(contacto(a)).not.toBeNull();
    expect(contacto(b)).toBeNull();
    correo.falla = false;
    await supresionesTick();
    expect(contacto(a)).toBeNull();
    expect(correo.enviados.filter((m) => m.kind === 'legal_supresion').map((m) => m.to)).toEqual([`facturas@${a.slug}.test`]);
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
    expect(negocioGet<{ message: string; email: string }>('SELECT message, email FROM requests WHERE id = ?', `req_${ws.slug}`)).toEqual({ message: '', email: '' });
    // Se conservan la factura (con su copia de los datos) y la aceptación del contrato.
    expect(negocioGet('SELECT id FROM workspace_invoices WHERE workspace_id = ?', ws.id)).toBeDefined();
    expect(negocioGet('SELECT id FROM aceptaciones_legales WHERE workspace_id = ?', ws.id)).toBeDefined();
    // Certificado de usted al contacto guardado antes de borrar, con el plazo de las copias.
    const cert = correo.enviados.find((m) => m.kind === 'legal_supresion')!;
    expect(cert.to).toBe(`facturas@${ws.slug}.test`);
    expect(cert.formal).toBe(true);
    expect(cert.paragraphs.join(' ')).toContain('copias de seguridad');
    expect(cert.paragraphs.join(' ')).toContain('Ley 25/2007');
  });

  it('contratos: se queda bloqueado lo que prueba el contrato y se borra el resto, con sus PDF; el alta y las respuestas se vacían', async () => {
    const ws = cuenta('Con contratos');
    const actor = { nombre: 'admin', userId: null, ip: '', ua: '' };
    const subir = (titulo: string) => subirDocumento({ workspaceId: ws.id, tipo: 'otro', titulo, notas: 'NOTA INTERNA', pdf: Buffer.from('%PDF-1.4\n%%EOF\n') }, actor);
    const archivado = await subir('Contrato en papel');
    archivarDocumento(archivado.id, true, actor);
    const borrador = await subir('Sin enviar');
    const reclamado = await subir('Con reclamación');
    negocioRun("UPDATE documentos SET estado = 'anulado', conservar = 1 WHERE id = ?", reclamado.id);
    negocioRun("INSERT INTO captacion_oportunidades (id, slug, nombre, estado, datos, created_at, updated_at) VALUES ('cop_doc', 'con-contratos', 'Con contratos', 'aceptada', '{\"tel\":\"600\"}', 1, 1)");
    negocioRun(
      "INSERT INTO captacion_respuestas (id, uso, jmap_id, slug, tipo, recibida_at, created_at, resumen, borrador) VALUES ('cre_doc', 'captacion', 'j1', 'con-contratos', 'respuesta', 1, 1, 'Quiere la web', 'cifrado')",
    );
    negocioRun(
      `INSERT INTO altas_web (id, workspace_id, quote_id, propuesta_slug, negocio, token_hash, buzones, buzones_creados, created_at, updated_at)
       VALUES ('alt_doc', ?, 'quo_doc', 'con-contratos', 'Con contratos', 'h_doc', '["ana"]', '[{"email":"ana@x.test"}]', 1, 1)`,
      ws.id,
    );

    expect((await terminarYSuprimir(ws)).json.supresion).toMatchObject({ estado: 'hecha' });

    expect(getDocumento(archivado.id)).toMatchObject({ estado: 'archivado', notas: '', visible: 0 });
    expect((await leerFichero(archivado.id, 'original')).subarray(0, 5).toString()).toBe('%PDF-');
    expect(getDocumento(reclamado.id).conservar).toBe(1);
    expect(() => getDocumento(borrador.id)).toThrow();
    await expect(leerFichero(borrador.id, 'original')).rejects.toThrow();
    expect(negocioGet("SELECT nombre, datos FROM captacion_oportunidades WHERE id = 'cop_doc'")).toEqual({ nombre: 'Suprimida', datos: '{}' });
    expect(negocioGet("SELECT resumen, borrador FROM captacion_respuestas WHERE id = 'cre_doc'")).toEqual({ resumen: null, borrador: null });
    expect(negocioGet("SELECT negocio, buzones, buzones_creados FROM altas_web WHERE id = 'alt_doc'")).toEqual({ negocio: '', buzones: null, buzones_creados: '[]' });
    const cert = correo.enviados.find((m) => m.kind === 'legal_supresion')!;
    expect(cert.paragraphs.join(' ')).toContain('contratos y documentos firmados');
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

describe('restaurar una copia', () => {
  it('si reaparecen datos de una cuenta suprimida, la supresión se reabre y se vuelve a aplicar sin repetir el certificado', async () => {
    const ws = cuenta('Restaurada', { factura: 'paid' });
    await terminarYSuprimir(ws);
    correo.enviados.length = 0;
    // La copia trae otra vez a la dueña y los datos de facturación.
    createUser(`duena2@${ws.slug}.test`, hashPassword('secreto123'), 'owner', ws.id);
    updateWorkspace(ws.id, { name: 'Restaurada', billing_tax_id: '12345678Z' });
    expect(revisarSupresiones()).toBe(1);
    await supresionesTick(Date.now() + 16 * 60_000);
    expect(getWorkspace(ws.id)!.billing_tax_id).toBeNull();
    expect(listWorkspaceUsers(ws.id)).toHaveLength(0);
    expect(correo.enviados.some((m) => m.kind === 'legal_supresion')).toBe(false);
  });

  it('importa las supresiones que la copia restaurada no tenía y las aplica', async () => {
    const ws = cuenta('Posterior a la copia', { factura: 'paid' });
    const ruta = path.join(config.dataDir, 'supresiones-tras-restaurar.json');
    fs.writeFileSync(
      ruta,
      JSON.stringify([{ id: 'sup_importada01', workspace_id: ws.id, nombre: ws.name, via: 'correo_cuenta', entrega: 'renuncia', created_at: 1, hecha_at: 2, certificado_at: 3 }]),
    );
    expect(importarSupresionesTrasRestaurar(config.dataDir)).toBe(1);
    expect(fs.existsSync(ruta)).toBe(false);
    await supresionesTick(Date.now() + 16 * 60_000);
    expect(getWorkspace(ws.id)!.name).toMatch(/^Cliente suprimido /);
    expect(correo.enviados.some((m) => m.kind === 'legal_supresion')).toBe(false);
  });

  it('borra el fichero de supresiones aunque no se pueda leer, sin importar nada', () => {
    const ruta = path.join(config.dataDir, 'supresiones-tras-restaurar.json');
    fs.writeFileSync(ruta, '{roto');
    expect(importarSupresionesTrasRestaurar(config.dataDir)).toBe(0);
    expect(fs.existsSync(ruta)).toBe(false);
    expect(fs.readdirSync(config.dataDir).some((f) => f.startsWith('supresiones-tras-restaurar'))).toBe(false);
  });
});
