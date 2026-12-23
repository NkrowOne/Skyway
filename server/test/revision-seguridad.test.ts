/**
 * Revisión de seguridad del Área de clientes y del panel del propietario, y
 * fallos de la ficha del cliente. Una prueba por hallazgo, que falla sin su
 * arreglo:
 * - M1: el presupuesto automático de una ampliación, solo para lo prudente; lo
 *   demás va a revisión manual (nunca un error).
 * - M2: límite por cuenta de las altas de equipo y de las ampliaciones.
 * - M3: el autoservicio del equipo y de la IA rige también el panel.
 * - L1: el `externalId` de una ampliación no devuelve la solicitud de otra cuenta.
 * - L2: nadie agota el cupo de enlaces de contraseña de una persona de otra cuenta.
 * - L3: el propietario no ve la dirección interna de Mailway.
 * - (a): el vínculo local de un proyecto movido de cuenta no da su correo a la nueva.
 * - (b): la cuenta reservada `configuration@` ni se lista ni se toca.
 * - S1: con Mailway caído, la vista del correo es 502, no «sin correo».
 * - S2: el detalle de la cuenta trae su servidor (solo a la administración).
 * - S3: la actividad nunca titula con el nombre técnico ni con JSON.
 * - S4: la actividad de Mailway sin identificadores internos.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Correo de marca: se captura en vez de enviarse (no hay SMTP en las pruebas).
const correo = vi.hoisted(() => ({ enviados: [] as { to: string; subject: string }[] }));
vi.mock('../src/brandmail', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/brandmail')>();
  return {
    ...real,
    canSendMail: () => true,
    sendBrandMail: async (m: { to: string; subject: string }) => {
      correo.enviados.push(m);
      return { ok: true as const };
    },
    notifyAdmin: async () => undefined,
  };
});

import { PROXY_KEY_PREFIX } from '../src/aigateway';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { admiteAltas, detalleEnLinea } from '../src/cuentacorreo';
import {
  closeDb,
  createInvoice,
  createProject,
  createUser,
  createWorkspaceApiKey,
  createWorkspaceRow,
  getUser,
  getWorkspaceApiKey,
  initDb,
  insertApiToken,
  insertAudit,
  insertMailwayLink,
  insertPortalKey,
  negocioAll,
  negocioRun,
  setProjectWorkspace,
  setSetting,
  updateInvoice,
  updateWorkspace,
  updateWorkspaceAi,
} from '../src/db';
import { MAILWAY_SETTING, projectExternalRef, resetMailwayCaches, workspaceExternalRef } from '../src/mailway';
import { generatePortalKey } from '../src/portalauth';
import { saveQuoteSettings } from '../src/quotes';
import { resetPortalMailCache } from '../src/routes/portal';
import { createServer } from '../src/servers';
import { TIPO_CORREO, sinIpDelCliente, tituloAccion, tituloCorreo } from '../src/timeline';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

const SO = { 'sec-fetch-site': 'same-origin' };
const DIA = 24 * 60 * 60_000;
const HOST_MAILWAY = new URL(MW_BASE).host;

let app: FastifyInstance;
let portalKey = '';
let adminBearer: Record<string, string>;
let adminCookie: Record<string, string>;
const prod: Record<string, string> = {};

async function call(method: Method, url: string, headers: Record<string, string>, body?: unknown) {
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
  return { status: r.statusCode, json, raw: r.body, headers: r.headers };
}

function bearerFor(user: UserRow): Record<string, string> {
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: user.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secret}` };
}

async function sesion(email: string): Promise<Record<string, string>> {
  const r = await call('POST', '/api/auth/login', SO, { email, password: 'secreto123' });
  expect(r.status, r.raw).toBe(200);
  const set = r.headers['set-cookie'];
  return { cookie: String(Array.isArray(set) ? set[0] : set).split(';')[0], ...SO };
}

const portal = (u: UserRow) => ({ authorization: `Bearer ${portalKey}`, 'x-portal-user': u.id });

/** Cuenta nueva con su propietario y un miembro, para que cada prueba tenga sus propios cupos. */
let n = 0;
function cuenta(nombre: string): { ws: WorkspaceRow; owner: UserRow; member: UserRow } {
  n++;
  const ws = createWorkspaceRow(nombre, { billing_email: `facturas${n}@cuenta.test` });
  const owner = createUser(`dueno${n}@cuenta.test`, hashPassword('secreto123'), 'owner', ws.id);
  const member = createUser(`miembro${n}@cuenta.test`, hashPassword('secreto123'), 'member', ws.id);
  // Cupo de usuarios holgado: las pruebas de límites miden el límite por cuenta, no este.
  updateWorkspace(ws.id, { max_members: 100 });
  return { ws, owner, member };
}

/** Cliente de correo de una cuenta en el Mailway falso, con su dominio. */
function clienteDeCorreo(ws: WorkspaceRow, sufijo: string): void {
  mw.clients.push({ id: `cli_${sufijo}`, name: `Cuenta · ${sufijo}`, slug: sufijo, externalRef: workspaceExternalRef(ws.id), suspended: false, planId: 'pln_1' });
  mw.domains.push({ id: `dom_${sufijo}`, clientId: `cli_${sufijo}`, domain: `${sufijo}.test`, status: 'active', ownershipVerifiedAt: 1 });
}

beforeAll(async () => {
  process.env.SKYWAY_DOMAIN = 'panel.skyway.example';
  initDb();
  vi.stubGlobal('fetch', vi.fn(fakeFetch));
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000' });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  resetMailwayCaches();
  createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const admin2 = createUser('admin2@test.local', hashPassword('secreto123'), 'admin');
  portalKey = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(portalKey), prefix: portalKey.slice(0, 12), created_by: null });
  app = buildApp();
  await app.ready();
  adminBearer = bearerFor(admin2);
  adminCookie = await sesion('admin@test.local');
  const producto = async (body: Record<string, unknown>) => {
    const r = await call('POST', '/api/products', adminBearer, { billingModel: 'subscription', interval: 'monthly', priceCents: 1000, portalOffer: true, ...body });
    expect(r.status, r.raw).toBe(201);
    return r.json.product.id as string;
  };
  prod.ia = await producto({ name: 'Más tope de IA', provision: { kind: 'ai', budgetCentsMonth: 2000 } });
  prod.recursos = await producto({ name: 'Núcleo extra', provision: { kind: 'resources', cpuCores: 1 } });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  delete process.env.SKYWAY_DOMAIN;
  await app.close();
  closeDb();
});

// ======================= M1 =======================

describe('M1 · presupuesto automático de ampliaciones solo para lo prudente', () => {
  const pedir = (ws: WorkspaceRow, u: UserRow, externalId: string, items: { productId: string; qty: number }[]) =>
    call('POST', `/api/portal/accounts/${ws.id}/upgrades`, portal(u), { externalId, items });
  /** Lo que se le anuncia al cliente antes de pedir: si el presupuesto llega en el momento. */
  const anuncia = async (ws: WorkspaceRow, u: UserRow) => (await call('GET', `/api/portal/accounts/${ws.id}/catalog`, portal(u))).json.autoQuote;
  const presupuestosDe = (requestId: string) => negocioAll('SELECT id FROM quotes WHERE request_id = ?', requestId);
  const motivoDe = async (requestId: string) => (await call('GET', `/api/requests/${requestId}`, adminBearer)).json.request.meta.autoQuoteSkipped;

  it('más de 100 unidades en una línea: 400 validation', async () => {
    const { ws, owner } = cuenta('M1 tope');
    const r = await pedir(ws, owner, 'm1-tope-0001', [{ productId: prod.recursos, qty: 999 }]);
    expect(r.status).toBe(400);
    expect(r.json.code).toBe('validation');
  });

  it('cantidades imprudentes y cuentas que no están al corriente: solicitud para revisar, sin presupuesto', async () => {
    saveQuoteSettings({ autoQuoteUpgrades: true });
    try {
      const { ws, owner } = cuenta('M1 revisión');
      const casos: [string, { productId: string; qty: number }[]][] = [
        ['m1-ia-dos-0001', [{ productId: prod.ia, qty: 2 }]],
        // Repartir en líneas de una unidad no sortea el tope.
        ['m1-ia-lineas-01', [{ productId: prod.ia, qty: 1 }, { productId: prod.ia, qty: 1 }]],
        ['m1-recursos-011', [{ productId: prod.recursos, qty: 11 }]],
      ];
      for (const [externalId, items] of casos) {
        const r = await pedir(ws, owner, externalId, items);
        expect(r.status, r.raw).toBe(200);
        expect(r.json).toMatchObject({ created: true, quote: null });
        expect(presupuestosDe(r.json.requestId), externalId).toHaveLength(0);
        expect(await motivoDe(r.json.requestId)).toContain('revisión');
      }

      // Con una factura vencida, ni siquiera lo prudente se presupuesta solo.
      const inv = createInvoice({
        workspace_id: ws.id,
        period_start: 0,
        period_end: 1,
        status: 'issued',
        currency: 'EUR',
        subtotal_cents: 100,
        tax_cents: 21,
        tax_rate: 21,
        total_cents: 121,
        lines: '[]',
        issued_at: Date.now() - 60 * DIA,
        due_at: Date.now() - 30 * DIA,
      });
      let r = await pedir(ws, owner, 'm1-vencida-0001', [{ productId: prod.recursos, qty: 1 }]);
      expect(r.json).toMatchObject({ created: true, quote: null });
      expect(await motivoDe(r.json.requestId)).toBe('La cuenta tiene facturas vencidas.');
      expect(await anuncia(ws, owner)).toBe(false);
      updateInvoice(inv.id, { status: 'paid', paid_at: Date.now() });

      // Con avisos por impago, tampoco.
      updateWorkspace(ws.id, { dunning_stage: 1 });
      r = await pedir(ws, owner, 'm1-impago-0001', [{ productId: prod.recursos, qty: 1 }]);
      expect(r.json).toMatchObject({ created: true, quote: null });
      updateWorkspace(ws.id, { dunning_stage: 0 });

      // Al corriente y prudente: presupuesto enviado.
      expect(await anuncia(ws, owner)).toBe(true);
      r = await pedir(ws, owner, 'm1-buena-00001', [{ productId: prod.recursos, qty: 10 }, { productId: prod.ia, qty: 1 }]);
      expect(r.json.quote).toMatchObject({ status: 'sent' });
      expect(await motivoDe(r.json.requestId)).toBeUndefined();
    } finally {
      saveQuoteSettings({ autoQuoteUpgrades: false });
    }
  });

  it('como mucho 3 presupuestadas solas por cuenta en 24 horas; la cuarta va a revisión', async () => {
    saveQuoteSettings({ autoQuoteUpgrades: true });
    try {
      const { ws, owner } = cuenta('M1 cupo');
      for (let i = 1; i <= 3; i++) {
        const r = await pedir(ws, owner, `m1-cupo-000${i}`, [{ productId: prod.recursos, qty: 1 }]);
        expect(r.json.quote, `petición ${i}`).toMatchObject({ status: 'sent' });
      }
      const cuarta = await pedir(ws, owner, 'm1-cupo-0004', [{ productId: prod.recursos, qty: 1 }]);
      expect(cuarta.json).toMatchObject({ created: true, quote: null });
      expect(await motivoDe(cuarta.json.requestId)).toContain('24 horas');
      expect(await anuncia(ws, owner)).toBe(false);
      // Otra cuenta tiene su propio cupo.
      const otra = cuenta('M1 cupo otra');
      expect((await pedir(otra.ws, otra.owner, 'm1-cupo-otra-1', [{ productId: prod.recursos, qty: 1 }])).json.quote).toMatchObject({ status: 'sent' });
    } finally {
      saveQuoteSettings({ autoQuoteUpgrades: false });
    }
  });
});

// ======================= M2 =======================

describe('M2 · límite por cuenta de altas de equipo y ampliaciones', () => {
  it('Área de clientes: 10 altas de equipo por hora y cuenta; la 11.ª, 429 rate_limited; otra cuenta no se ve afectada', async () => {
    const { ws, owner } = cuenta('M2 equipo');
    for (let i = 0; i < 10; i++) {
      const r = await call('POST', `/api/portal/accounts/${ws.id}/team`, portal(owner), { email: `invitado${i}@fuera.test` });
      expect(r.status, `alta ${i}: ${r.raw}`).not.toBe(429);
    }
    const r = await call('POST', `/api/portal/accounts/${ws.id}/team`, portal(owner), { email: 'otro@fuera.test' });
    expect(r.status).toBe(429);
    expect(r.json.code).toBe('rate_limited');
    expect(r.json.error).toContain('demasiadas personas');
    const otra = cuenta('M2 equipo otra');
    expect((await call('POST', `/api/portal/accounts/${otra.ws.id}/team`, portal(otra.owner), { email: 'x@fuera.test' })).status).not.toBe(429);
  });

  it('panel: el mismo límite para el propietario; la administración no lo tiene', async () => {
    const { ws, owner } = cuenta('M2 panel');
    const s = await sesion(owner.email);
    for (let i = 0; i < 10; i++) {
      const r = await call('POST', `/api/workspaces/${ws.id}/members`, s, { email: `p${i}@panel.test`, password: 'secreto123' });
      expect(r.status, `alta ${i}: ${r.raw}`).not.toBe(429);
    }
    const r = await call('POST', `/api/workspaces/${ws.id}/members`, s, { email: 'p-extra@panel.test', password: 'secreto123' });
    expect(r.status).toBe(429);
    expect(r.json.code).toBe('rate_limited');
    const a = await call('POST', `/api/workspaces/${ws.id}/members`, adminCookie, { email: 'p-admin@panel.test', password: 'secreto123' });
    expect(a.status).not.toBe(429);
  });

  it('ampliaciones: 10 por hora y cuenta', async () => {
    const { ws, owner } = cuenta('M2 ampliaciones');
    for (let i = 0; i < 10; i++) {
      const r = await call('POST', `/api/portal/accounts/${ws.id}/upgrades`, portal(owner), { externalId: `m2-ampl-${i}-xxxx`, items: [{ productId: prod.recursos, qty: 1 }] });
      expect(r.status, r.raw).toBe(200);
    }
    const r = await call('POST', `/api/portal/accounts/${ws.id}/upgrades`, portal(owner), { externalId: 'm2-ampl-extra-x', items: [{ productId: prod.recursos, qty: 1 }] });
    expect(r.status).toBe(429);
    expect(r.json.code).toBe('rate_limited');
  });
});

// ======================= M3 =======================

describe('M3 · el autoservicio de equipo y de IA rige también el panel', () => {
  it('apagado: el propietario no gestiona su equipo ni crea claves de IA; revocar y lo propio siguen; la administración, igual que antes', async () => {
    const { ws, owner, member } = cuenta('M3');
    updateWorkspaceAi(ws.id, { ai_enabled: 1 });
    const s = await sesion(owner.email);
    savePortalSettings({ selfService: { team: false, ai: false } });
    try {
      const prohibidas: [Method, string, unknown][] = [
        ['POST', `/api/workspaces/${ws.id}/members`, { email: 'nuevo@m3.test', password: 'secreto123' }],
        ['PATCH', `/api/workspaces/${ws.id}/members/${member.id}`, { projectIds: [] }],
        ['DELETE', `/api/workspaces/${ws.id}/members/${member.id}`, undefined],
        ['POST', `/api/workspaces/${ws.id}/members/${member.id}/password-link`, undefined],
        ['POST', `/api/workspaces/${ws.id}/keys`, { name: 'clave' }],
      ];
      for (const [m, url, body] of prohibidas) {
        const r = await call(m, url, s, body);
        expect(r.status, `${m} ${url}`).toBe(403);
        expect(r.json.code).toBe('self_service_disabled');
      }
      expect(getUser(member.id)).toBeTruthy();
      // El enlace para uno mismo sigue (como en el Área de clientes).
      expect((await call('POST', `/api/workspaces/${ws.id}/members/${owner.id}/password-link`, s)).status).toBe(200);
      // Revocar una clave filtrada siempre se puede; leer, también.
      const secret = `${PROXY_KEY_PREFIX}${randomToken(24)}`;
      const key = createWorkspaceApiKey({ workspace_id: ws.id, name: 'filtrada', key_hash: hashApiToken(secret), prefix: secret.slice(0, 13) });
      expect((await call('DELETE', `/api/workspaces/${ws.id}/keys/${key.id}`, s)).status).toBe(200);
      expect(getWorkspaceApiKey(key.id)!.status).toBe('revoked');
      expect((await call('GET', `/api/workspaces/${ws.id}/keys`, s)).status).toBe(200);
      // La administración no cambia.
      expect((await call('POST', `/api/workspaces/${ws.id}/members`, adminCookie, { email: 'admin-alta@m3.test', password: 'secreto123' })).status).toBe(201);
      expect((await call('POST', `/api/workspaces/${ws.id}/keys`, adminCookie, { name: 'de la administración' })).status).toBe(201);
    } finally {
      savePortalSettings({ selfService: { team: true, ai: true } });
    }
    // Encendido, el propietario vuelve a poder.
    expect((await call('POST', `/api/workspaces/${ws.id}/keys`, s, { name: 'clave' })).status).toBe(201);
    expect((await call('PATCH', `/api/workspaces/${ws.id}/members/${member.id}`, s, { projectIds: [] })).status).toBe(200);
  });
});

// ======================= L1 =======================

describe('L1 · el externalId de una ampliación es de su cuenta', () => {
  it('el de otra cuenta: 409 conflict sin datos de la otra; el de la propia sigue siendo idempotente', async () => {
    const a = cuenta('L1 A');
    const b = cuenta('L1 B');
    const body = { externalId: 'l1-compartido-01', items: [{ productId: prod.recursos, qty: 1 }] };
    const r = await call('POST', `/api/portal/accounts/${a.ws.id}/upgrades`, portal(a.owner), body);
    expect(r.json.created).toBe(true);
    const otra = await call('POST', `/api/portal/accounts/${b.ws.id}/upgrades`, portal(b.owner), body);
    expect(otra.status).toBe(409);
    expect(otra.json.code).toBe('conflict');
    expect(otra.raw).not.toContain(r.json.requestId);
    expect(otra.json).not.toHaveProperty('requestId');
    expect(otra.json).not.toHaveProperty('quote');
    // El formulario público tampoco recibe la solicitud de la cuenta.
    const publica = await call('POST', '/api/portal/requests', { authorization: `Bearer ${portalKey}` }, {
      externalId: body.externalId,
      kind: 'quote',
      name: 'Visitante',
      email: 'visitante@web.test',
      message: 'Hola',
    });
    expect(publica.status).toBe(409);
    expect(publica.raw).not.toContain(r.json.requestId);
    const misma = await call('POST', `/api/portal/accounts/${a.ws.id}/upgrades`, portal(a.owner), body);
    expect(misma.json).toMatchObject({ requestId: r.json.requestId, created: false });
  });
});

// ======================= L2 =======================

describe('L2 · el cupo de enlaces de contraseña no se agota desde otra cuenta', () => {
  it('Área de clientes: los intentos ajenos responden 404 y no cuentan', async () => {
    const a = cuenta('L2 A');
    const b = cuenta('L2 B');
    for (let i = 0; i < 6; i++) {
      const r = await call('POST', `/api/portal/accounts/${b.ws.id}/team/${a.member.id}/password-link`, portal(b.owner));
      expect(r.status).toBe(404);
    }
    const propio = await call('POST', `/api/portal/accounts/${a.ws.id}/team/${a.member.id}/password-link`, portal(a.owner));
    expect(propio.status, propio.raw).toBe(200);
  });

  it('panel: igual', async () => {
    const a = cuenta('L2 panel A');
    const b = cuenta('L2 panel B');
    const sb = await sesion(b.owner.email);
    for (let i = 0; i < 6; i++) {
      const r = await call('POST', `/api/workspaces/${b.ws.id}/members/${a.member.id}/password-link`, sb);
      expect(r.status).toBe(404);
    }
    const sa = await sesion(a.owner.email);
    const propio = await call('POST', `/api/workspaces/${a.ws.id}/members/${a.member.id}/password-link`, sa);
    expect(propio.status, propio.raw).toBe(200);
  });
});

// ======================= L3 y S1 =======================

describe('L3 · el propietario no ve la dirección interna de Mailway', () => {
  it('GET /services: texto fijo para el propietario; el detalle, solo para la administración', async () => {
    const { ws, owner } = cuenta('L3');
    mw.down = true;
    try {
      const own = await call('GET', `/api/workspaces/${ws.id}/services`, bearerFor(owner));
      expect(own.status, own.raw).toBe(200);
      expect(own.json.mail.error).toBe('El servicio de correo no responde en este momento.');
      expect(own.raw).not.toContain(HOST_MAILWAY);
      const adm = await call('GET', `/api/workspaces/${ws.id}/services`, adminBearer);
      expect(adm.json.mail.error).toContain(HOST_MAILWAY);
      // El correo de la cuenta en el panel y en el Área de clientes tampoco la enseñan.
      expect((await call('GET', `/api/workspaces/${ws.id}/mail`, bearerFor(owner))).raw).not.toContain(HOST_MAILWAY);
      expect((await call('GET', `/api/portal/accounts/${ws.id}/mail`, portal(owner))).raw).not.toContain(HOST_MAILWAY);
    } finally {
      mw.down = false;
    }
  });
});

describe('S1 · con Mailway caído, el correo de la cuenta es 502, no «sin correo»', () => {
  it('panel y Área de clientes: 502 mail_unavailable; con Mailway de vuelta, la vista normal', async () => {
    const { ws, owner } = cuenta('S1');
    clienteDeCorreo(ws, 's1');
    mw.down = true;
    try {
      const panel = await call('GET', `/api/workspaces/${ws.id}/mail`, adminCookie);
      expect([panel.status, panel.json.code]).toEqual([502, 'mail_unavailable']);
      const p = await call('GET', `/api/portal/accounts/${ws.id}/mail`, portal(owner));
      expect([p.status, p.json.code]).toEqual([502, 'mail_unavailable']);
    } finally {
      mw.down = false;
    }
    const ok = await call('GET', `/api/workspaces/${ws.id}/mail`, adminCookie);
    expect(ok.status, ok.raw).toBe(200);
    expect(ok.json.enabled).toBe(true);
    // Una cuenta sin cliente, con Mailway respondiendo: sin correo, como siempre.
    const sin = cuenta('S1 sin correo');
    expect((await call('GET', `/api/workspaces/${sin.ws.id}/mail`, adminCookie)).json).toEqual({ enabled: false });
  });
});

// ======================= (a) =======================

describe('(a) · el vínculo local de un proyecto movido de cuenta no da el correo de la anterior', () => {
  it('la cuenta nueva no ve ni toca los buzones de la anterior, ni salta a su Mailway', async () => {
    const vieja = cuenta('Correo vieja');
    const nueva = cuenta('Correo nueva');
    clienteDeCorreo(vieja.ws, 'vieja');
    mw.mailboxes.push({ id: 'mbx_vieja', domainId: 'dom_vieja', domain: 'vieja.test', localPart: 'ana', email: 'ana@vieja.test', displayName: 'Ana', quotaMb: 1024, status: 'active', usedBytes: 1 });
    const proyecto = createProject('Web vieja', 'web-vieja', null, vieja.ws.id);
    insertMailwayLink({ project_id: proyecto.id, client_id: 'cli_vieja', client_name: 'Cuenta · vieja', created_by: null });
    // La administración mueve el proyecto; el vínculo local se queda.
    setProjectWorkspace(proyecto.id, nueva.ws.id, nueva.ws.name);
    resetPortalMailCache();

    const vista = await call('GET', `/api/portal/accounts/${nueva.ws.id}/mail`, portal(nueva.owner));
    expect(vista.status, vista.raw).toBe(200);
    expect(vista.json).toEqual({ enabled: false });
    expect(vista.raw).not.toContain('vieja.test');
    const antes = mw.calls.length;
    const clave = await call('POST', `/api/portal/accounts/${nueva.ws.id}/mail/mailboxes/mbx_vieja/password`, portal(nueva.owner));
    expect(clave.json.code).toBe('mail_not_enabled');
    expect(mw.calls.slice(antes).filter((c) => c.method !== 'GET')).toEqual([]);
    const sso = await call('POST', `/api/portal/accounts/${nueva.ws.id}/sso`, portal(nueva.owner), { target: 'mailway' });
    expect(sso.status).toBe(409);
    expect(sso.json.code).toBe('sso_unavailable');
  });

  it('el cliente propio de un proyecto de la cuenta (referencia del proyecto) sigue valiendo', async () => {
    const c = cuenta('Correo propio');
    const proyecto = createProject('Web propia', 'web-propia', null, c.ws.id);
    mw.clients.push({ id: 'cli_propio', name: 'Proyecto propio', slug: 'propio', externalRef: projectExternalRef(proyecto.id), suspended: false, planId: 'pln_1' });
    mw.domains.push({ id: 'dom_propio', clientId: 'cli_propio', domain: 'propio.test', status: 'active', ownershipVerifiedAt: 1 });
    insertMailwayLink({ project_id: proyecto.id, client_id: 'cli_propio', client_name: 'Proyecto propio', created_by: null });
    const vista = await call('GET', `/api/portal/accounts/${c.ws.id}/mail`, portal(c.owner));
    expect(vista.status, vista.raw).toBe(200);
    expect(vista.json.enabled).toBe(true);
    expect(vista.json.domains.map((d: Json) => d.domain)).toEqual(['propio.test']);
  });
});

// ======================= (b) =======================

describe('(b) · la cuenta reservada configuration@ ni se lista ni se toca', () => {
  it('no sale en la vista y crear, cambiar la contraseña, suspender o eliminar responde 409 mail_reserved sin escribir en Mailway', async () => {
    const c = cuenta('Correo reservado');
    clienteDeCorreo(c.ws, 'res');
    const buzon = (id: string, localPart: string) => ({
      id,
      domainId: 'dom_res',
      domain: 'res.test',
      localPart,
      email: `${localPart}@res.test`,
      displayName: localPart,
      quotaMb: 1024,
      status: 'active' as const,
      usedBytes: 1,
    });
    mw.mailboxes.push(buzon('mbx_res_conf', 'configuration'), buzon('mbx_res_ana', 'ana'));

    const vista = await call('GET', `/api/portal/accounts/${c.ws.id}/mail`, portal(c.owner));
    expect(vista.json.mailboxes.map((m: Json) => m.email)).toEqual(['ana@res.test']);
    const s = await sesion(c.owner.email);
    expect((await call('GET', `/api/workspaces/${c.ws.id}/mail`, s)).raw).not.toContain('configuration@');

    const antes = mw.calls.length;
    const A = (p: string) => `/api/portal/accounts/${c.ws.id}${p}`;
    const ops: [Method, string, unknown][] = [
      ['POST', A('/mail/mailboxes'), { domainId: 'dom_res', localPart: 'configuration' }],
      ['POST', A('/mail/mailboxes/mbx_res_conf/password'), undefined],
      ['POST', A('/mail/mailboxes/mbx_res_conf/suspend'), undefined],
      ['DELETE', A('/mail/mailboxes/mbx_res_conf'), { confirm: 'configuration@res.test' }],
      ['POST', `/api/workspaces/${c.ws.id}/mail/mailboxes/mbx_res_conf/password`, undefined],
    ];
    for (const [m, url, body] of ops) {
      const r = await call(m, url, url.startsWith('/api/portal') ? portal(c.owner) : s, body);
      expect(r.status, `${m} ${url}: ${r.raw}`).toBe(409);
      expect(r.json.code).toBe('mail_reserved');
    }
    expect(mw.calls.slice(antes).filter((x) => x.method !== 'GET')).toEqual([]);
    expect(mw.mailboxes.find((x) => x.id === 'mbx_res_conf')!.status).toBe('active');
  });
});

// ======================= S2 =======================

describe('S2 · el detalle de la cuenta trae su servidor, solo a la administración', () => {
  it('server_id en el detalle y en la lista para la administración; el propietario no lo recibe', async () => {
    const { ws, owner } = cuenta('S2');
    const srv = createServer({ name: 'Nodo 2', kind: 'skyway', baseUrl: 'https://nodo2.example.test', token: 'sky_0123456789abcdef0123456789abcdef' });
    expect((await call('GET', `/api/workspaces/${ws.id}`, adminBearer)).json.workspace).toHaveProperty('server_id', null);
    const put = await call('PUT', `/api/workspaces/${ws.id}/server`, adminBearer, { serverId: srv.id });
    expect(put.status, put.raw).toBe(200);
    expect((await call('GET', `/api/workspaces/${ws.id}`, adminBearer)).json.workspace.server_id).toBe(srv.id);
    const lista = await call('GET', '/api/workspaces', adminBearer);
    expect(lista.json.workspaces.find((w: Json) => w.id === ws.id).server_id).toBe(srv.id);
    const propio = await call('GET', `/api/workspaces/${ws.id}`, bearerFor(owner));
    expect(propio.json.workspace).not.toHaveProperty('server_id');
    expect((await call('GET', '/api/workspaces', bearerFor(owner))).json.workspaces[0]).not.toHaveProperty('server_id');
  });
});

// ======================= S3 =======================

describe('S3 · la actividad de la cuenta habla en español', () => {
  it('credenciales revocadas, ajustes de IA, rol del equipo y actor de los presupuestos', async () => {
    const { ws, member } = cuenta('S3');
    expect((await call('PUT', `/api/workspaces/${ws.id}/ai/settings`, adminBearer, { enabled: true, budgetCentsMonth: 2000 })).status).toBe(200);
    expect((await call('POST', `/api/workspaces/${ws.id}/members`, adminCookie, { email: 'nuevo@s3.test', password: 'secreto123', role: 'member' })).status).toBe(201);
    insertAudit({ actor: 'admin@test.local', action: 'user_credentials_revoked', target_type: 'user', target_id: member.id, detail: `${member.email}: 1 tokens y 0 llaves de acceso`, ip: null });
    const q = await call('POST', '/api/quotes', adminCookie, { workspaceId: ws.id, customerName: 'S3 SL', title: 'Servicios', email: 's3@cuenta.test' });
    expect(q.status, q.raw).toBe(201);

    const t = await call('GET', `/api/workspaces/${ws.id}/timeline?limit=100`, adminBearer);
    expect(t.status, t.raw).toBe(200);
    const items: Json[] = t.json.items;
    const de = (title: string) => items.find((i) => i.title === title);
    expect(de('Sesiones, tokens y llaves de acceso revocados')).toBeTruthy();
    expect(de('Ajustes de IA modificados').detail).toMatch(/^IA activada · tope de 20,00\s€ al mes$/);
    expect(de('Persona añadida al equipo').detail).toContain('(miembro)');
    const creado = items.find((i) => /^Presupuesto .* creado$/.test(i.title));
    expect(creado.actor).toBe('admin@test.local');
    for (const i of items) {
      expect(i.title, JSON.stringify(i)).not.toMatch(/^[a-z]+( [a-z]+)+$|_|\{/);
      expect(i.detail, JSON.stringify(i)).not.toMatch(/^\{/);
      expect(i.actor).not.toMatch(/^admin:/);
    }
  });

  it('toda acción que se audita tiene título en español (nunca su nombre técnico)', () => {
    const raiz = path.join(__dirname, '..', 'src');
    const acciones = new Set<string>();
    const recorrer = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) recorrer(p);
        else if (e.name.endsWith('.ts')) {
          const src = fs.readFileSync(p, 'utf8');
          // La acción es el 2.º argumento de `audit`/`portalAudit`, el 1.º de `auditSystem` y de los `auditar` de configuración.
          const re = /\b(?:audit|portalAudit)\(\s*req,\s*([^,]+),|\b(?:auditSystem|auditar)\(\s*([^,)]+)[,)]/g;
          for (const m of src.matchAll(re)) {
            // Sin los literales que solo se comparan (`status === 'suspended' ? … : …`).
            for (const lit of (m[1] ?? m[2]).matchAll(/(?<!=== )'([a-z][a-z0-9_]+)'/g)) acciones.add(lit[1]);
          }
        }
      }
    };
    recorrer(raiz);
    // Las que se componen: arrancar, parar y reiniciar un servicio.
    for (const a of ['service_start', 'service_stop', 'service_restart']) acciones.add(a);
    expect(acciones.size).toBeGreaterThan(200);
    const sinTitulo = [...acciones].filter((a) => tituloAccion(a) === 'Acción registrada');
    expect(sinTitulo).toEqual([]);
  });
});

// ======================= S4 =======================

describe('S4 · la actividad de Mailway sin identificadores internos', () => {
  it('solo dirección, dominio y lo que se entiende; nunca ids, tokens ni referencias', () => {
    expect(detalleEnLinea({ id: 'mbx_0123456789abcdef', email: 'ana@a.test', via: 'token:Skyway', externalRef: 'skyway:workspace:ws_1', clientId: 'cli_fedcba9876543210' })).toBe('ana@a.test');
    expect(detalleEnLinea({ address: 'info@a.test', destinations: ['ana@a.test', 'bea@a.test'], domainId: 'dom_0123456789abcdef' })).toBe('info@a.test · destinos: ana@a.test, bea@a.test');
    const libre = detalleEnLinea('Buzón mbx_0123456789abcdef creado con token:Skyway');
    expect(libre).not.toMatch(/mbx_|token:/);
    expect(libre).toContain('Buzón');
    // Una dirección con guion bajo no es un identificador: se enseña entera.
    expect(detalleEnLinea({ email: 'ana_martinez@a.test', destinations: ['web_pedidos@a.test'] })).toBe('ana_martinez@a.test · destinos: web_pedidos@a.test');
    expect(detalleEnLinea('Alias ventas_madrid@a.test creado')).toBe('Alias ventas_madrid@a.test creado');
  });
});

// ======================= E1 =======================

describe('E1 · el cliente nunca ve la IP que registra el portal', () => {
  it('ni la actividad del portal ni la línea de tiempo del propietario la muestran; la administración sí', async () => {
    const { ws, owner } = cuenta('Panadería IP');
    updateWorkspaceAi(ws.id, { ai_enabled: 1 });
    const conIp = { ...portal(owner), 'x-portal-client-ip': '203.0.113.77' };
    const c = await call('POST', `/api/portal/accounts/${ws.id}/ai/keys`, conIp, { name: 'Web de la panadería' });
    expect(c.status, c.raw).toBe(201);
    const d = await call('DELETE', `/api/portal/accounts/${ws.id}/ai/keys/${c.json.apiKey.id}`, conIp);
    expect(d.status).toBe(200);

    const actividad = await call('GET', `/api/portal/accounts/${ws.id}/activity?limit=100`, portal(owner));
    expect(actividad.status).toBe(200);
    const titulos = actividad.json.items.map((i: Json) => i.title);
    expect(titulos).toContain('Clave de IA creada');
    expect(titulos).toContain('Clave de IA revocada');
    expect(actividad.raw).not.toContain('IP del cliente');
    expect(actividad.raw).not.toContain('203.0.113.77');

    const propia = await call('GET', `/api/workspaces/${ws.id}/timeline?limit=100`, await sesion(owner.email));
    expect(propia.status).toBe(200);
    expect(propia.raw).toContain('Clave de IA revocada');
    expect(propia.raw).not.toContain('IP del cliente');
    expect(propia.raw).not.toContain('203.0.113.77');

    // La administración sigue viendo de dónde llegó.
    const admin = await call('GET', `/api/workspaces/${ws.id}/timeline?limit=100`, adminBearer);
    expect(admin.raw).toContain('IP del cliente 203.0.113.77');
  });

  it('sinIpDelCliente quita el sufijo de cualquier detalle', () => {
    expect(sinIpDelCliente('Web (skai_5c818af2…) · IP del cliente 127.0.0.1')).toBe('Web (skai_5c818af2…)');
    expect(sinIpDelCliente('IP del cliente 2001:db8::1')).toBe('');
    expect(sinIpDelCliente('sin IP')).toBe('sin IP');
    expect(sinIpDelCliente(null)).toBeNull();
  });
});

// ======================= E2 =======================

describe('E2 · el tipo de correo nunca sale como código', () => {
  it('cada tipo que se registra tiene su texto y uno desconocido se queda en «Correo enviado»', async () => {
    // Todos los `kind` que pasan los envíos del servidor.
    const raiz = path.resolve(__dirname, '../src');
    const tipos = new Set<string>();
    const recorrer = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) recorrer(p);
        else if (e.name.endsWith('.ts')) {
          const src = fs.readFileSync(p, 'utf8');
          for (const m of src.matchAll(/(?:sendBrandMail|deliverMail)\(\{[\s\S]{0,1200}?\bkind:\s*([^,\n]+)/g)) {
            for (const lit of m[1].matchAll(/'([a-z_]+)'/g)) tipos.add(lit[1]);
          }
        }
      }
    };
    recorrer(raiz);
    expect([...tipos]).toEqual(expect.arrayContaining(['quote', 'invite', 'password', 'admin_notice', 'test', 'welcome', 'services_active', 'ai_key', 'portal_access', 'invoice']));
    expect([...tipos].filter((t) => !TIPO_CORREO[t])).toEqual([]);
    expect(tituloCorreo('admin_notice', true)).toBe('Correo enviado: aviso a la administración');
    expect(tituloCorreo('invite', false)).toBe('Envío de correo fallido: invitación al panel');
    expect(tituloCorreo('brand', true)).toBe('Correo enviado');
    expect(tituloCorreo('otro_tipo_nuevo', false)).toBe('Envío de correo fallido');

    // En la línea de tiempo real: ni el código ni el tipo entre paréntesis.
    const { ws } = cuenta('Correo con tipo');
    negocioRun(
      `INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status, error, message_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'ml_e2prueba', Date.now(), ws.id, 'admin_notice', 'admin@skyway.test', 'Solicitud nueva', 'smtp', 'sent', null, null,
    );
    const t = await call('GET', `/api/workspaces/${ws.id}/timeline?limit=100`, adminBearer);
    expect(t.raw).toContain('Correo enviado: aviso a la administración');
    expect(t.raw).not.toContain('admin_notice');
  });
});

// ======================= dominios que admiten altas =======================

describe('correo · en qué dominios se pueden crear buzones y alias', () => {
  const dominio = (extra: Record<string, unknown>) => ({ id: 'dom_1', clientId: 'cli_1', domain: 'a.test', status: 'pending_dns' as const, ...extra });

  it('con la propiedad comprobada, aunque falten registros DNS; sin comprobar, no', () => {
    expect(admiteAltas(dominio({ ownershipVerifiedAt: 1 }))).toBe(true);
    expect(admiteAltas(dominio({ ownershipVerifiedAt: null }))).toBe(false);
    expect(admiteAltas(dominio({ status: 'active', ownershipVerifiedAt: null }))).toBe(false);
  });

  it('un Mailway anterior no dice la propiedad: se decide por el estado', () => {
    expect(admiteAltas(dominio({ status: 'active' }))).toBe(true);
    expect(admiteAltas(dominio({}))).toBe(false);
  });

  it('en un cambio de dominio: ni el anterior ni el nuevo hasta que se pasa a él', () => {
    const cambio = (rol: 'origen' | 'destino', estado: string) => ({ id: 'dmg_1', rol, estado, pareja: 'b.test', cuentaEnPlan: rol === 'destino' });
    expect(admiteAltas(dominio({ ownershipVerifiedAt: 1, migracion: cambio('origen', 'listo') }))).toBe(false);
    expect(admiteAltas(dominio({ ownershipVerifiedAt: 1, migracion: cambio('origen', 'pasado') }))).toBe(false);
    expect(admiteAltas(dominio({ ownershipVerifiedAt: 1, migracion: cambio('destino', 'preparando') }))).toBe(false);
    expect(admiteAltas(dominio({ ownershipVerifiedAt: 1, migracion: cambio('destino', 'pasado') }))).toBe(true);
    expect(admiteAltas(dominio({ ownershipVerifiedAt: 1, migracion: null }))).toBe(true);
  });
});
