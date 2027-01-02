/**
 * Traer a Nubimio un dominio de otro proveedor (`trasladoentrada.ts`): cuándo se
 * pide al registrador y cuándo va con presupuesto, y que nadie consigue por aquí
 * un dominio que no es suyo. Dondominio y Cloudflare son dobles.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const falso = vi.hoisted(() => ({
  correos: [] as any[],
  avisos: [] as any[],
  ns: null as string[] | null,
  /** El correo no sale, o la cuenta no tiene dónde recibirlo. */
  sinCorreo: false,
  sinDireccion: false,
  /** Lo que ocurre, una vez, mientras sale un correo. */
  alEnviar: null as (() => Promise<unknown>) | null,
}));
vi.mock('../src/direccionaviso', async (o) => {
  const real = await o<typeof import('../src/direccionaviso')>();
  return { ...real, direccionDeAviso: async (ws: any) => (falso.sinDireccion ? { correo: null, buzonPropio: true } : real.direccionDeAviso(ws)) };
});
vi.mock('../src/dnspropio', async (o) => ({ ...(await o<object>()), leerServidores: async () => falso.ns }));
vi.mock('../src/brandmail', async (o) => ({
  ...(await o<object>()),
  canSendMail: () => true,
  sendBrandMail: async (m: any) => {
    const entretanto = falso.alEnviar;
    falso.alEnviar = null;
    await entretanto?.();
    if (falso.sinCorreo) return { ok: false, error: 'no sale' };
    falso.correos.push(m);
    return { ok: true };
  },
  notifyAdmin: async (n: any) => (falso.avisos.push(n), true),
}));

import { fireWorkspaceAlert } from '../src/alerts';
import { buildApp } from '../src/app';
import { renovacionDominioTick } from '../src/billingauto';
import { setBillingAutomation } from '../src/billingsettings';
import { getPortalSettings, savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createProduct, createProject, createService, createUser, createWorkspaceRow, initDb, listAudit, listProducts, listSubscriptions, negocioAll, negocioGet, negocioRun, setSetting, updateProduct, updateWorkspace } from '../src/db';
import { aceptacionesDe, getDocumentosLegales, guardarDocumentoLegal, registrarAceptacionesLegales } from '../src/legal';
import { lineaTraslado } from '../src/captacioncircuito';
import { createQuote, getQuote, getQuoteSettings } from '../src/quotes';
import { customerFromWorkspace } from '../src/routes/launch';
import { guardarAjustesRegistrador, sinDatosReservados } from '../src/registrador';
import { facturaDeRenovacion, renovacionesDominioTick } from '../src/renovaciones';
import { esFacturaSoloDeDominio } from '../src/cuotadominio';
import { iniciarTrasladosEntrada, trasladosEntradaTick } from '../src/trasladoentrada';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword } from '../src/util';

const DAY = 86_400_000;
const CODIGO = 'CODIGO-MUY-SECRETO-1';
const SO = { 'sec-fetch-site': 'same-origin' };
const dd = {
  enCuenta: new Map<string, { status: string; tsExpir?: string; transferStatus?: string }>(),
  ordenes: [] as { orden: string; params: Record<string, string> }[],
  trasladable: true,
  coste: '0.00',
  fallo: '' as '' | 'red' | 'codigo' | 'todo',
  /** Lo que dice de un traslado en camino ('': nada), y si admite otro código. */
  enCamino: new Set<string>(),
  estado: '',
  otroCodigo: '' as '' | 'red' | 'no' | 'cuenta',
  /** El estado que da al recibir el código aparte ('': no cambia). */
  trasEntrega: '',
  historial: [] as { ts: string; title: string; message: string }[],
  /** Lo que ocurre, una vez, mientras contesta por un dominio: su respuesta es la de antes. */
  alMirar: null as (() => Promise<unknown>) | null,
  rdap: null as object | null,
  antes: (): void => undefined,
};
const responder = (c: unknown, status = 200) => new Response(JSON.stringify(c), { status });
const CF = ['anna.ns.cloudflare.com', 'norm.ns.cloudflare.com'];
const rdap = (o: { alta?: number; caduca?: number; ns?: string[] } = {}) => ({
  status: ['client transfer prohibited'],
  entities: [{ roles: ['registrar'], publicIds: [{ identifier: '146' }] }],
  events: [{ eventAction: 'registration', eventDate: `${fecha(o.alta ?? -400)}T00:00:00Z` }, { eventAction: 'expiration', eventDate: `${fecha(o.caduca ?? 200)}T00:00:00Z` }],
  nameservers: (o.ns ?? CF).map((ldhName) => ({ ldhName })),
});
const fecha = (dias: number) => new Date(Date.now() + dias * DAY).toISOString().slice(0, 10);

async function fetchDoble(entrada: any, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(entrada?.url ?? entrada));
  if (url.host === 'rdap.verisign.com') return dd.rdap ? responder(dd.rdap) : responder({}, 404);
  if (url.host === 'api.cloudflare.com') return responder({ success: false, errors: [{ message: 'not found' }] }, 404);
  if (url.host !== 'simple-api.dondominio.net') throw new Error(`Petición inesperada: ${url.href}`);
  const params = Object.fromEntries(new URLSearchParams(String(init.body)));
  const orden = url.pathname.replace(/^\/|\/$/g, '');
  dd.ordenes.push({ orden, params });
  if (dd.fallo === 'todo') throw new TypeError('fetch failed');
  if (orden === 'domain/checkfortransfer') return responder({ success: true, errorCode: 0, responseData: { domains: [{ name: params.domain, transferavail: dd.trasladable, transfermsg: [] }] } });
  if (orden === 'domain/transfer') {
    dd.antes();
    if (dd.fallo === 'red') throw new TypeError('fetch failed');
    if (dd.fallo === 'codigo') return responder({ success: false, errorCode: 2005, errorCodeMsg: `Invalid authcode ${params.authcode}` });
    dd.enCamino.add(params.domain);
    return responder({ success: true, errorCode: 0, responseData: { billing: { total: dd.coste, currency: 'EUR' }, domains: [{ name: params.domain, status: 'transfer-init', domainID: 7 }] } });
  }
  if (orden === 'domain/transferrestart') {
    if (dd.otroCodigo === 'red') throw new TypeError('fetch failed');
    if (dd.trasEntrega && dd.otroCodigo === '') dd.estado = dd.trasEntrega;
    if (dd.otroCodigo === 'cuenta') return responder({ success: false, errorCode: 1100, errorCodeMsg: 'Insufficient balance' });
    return dd.otroCodigo === 'no' ? responder({ success: false, errorCode: 2012, errorCodeMsg: `Invalid authcode ${params.authcode}` }) : responder({ success: true, errorCode: 0, responseData: { name: params.domain, status: 'transfer-init', ...(dd.coste === '0.00' ? {} : { billing: { total: dd.coste, currency: 'EUR' } }) } });
  }
  if (orden === 'domain/gethistory') return responder({ success: true, errorCode: 0, responseData: { name: params.domain, history: dd.historial } });
  if (orden === 'domain/update' && params.updateType === 'renewalMode' && dd.enCuenta.has(params.domain)) Object.assign(dd.enCuenta.get(params.domain)!, {renewalMode: params.renewalMode});
  const d = dd.enCuenta.get(params.domain) ?? (dd.enCamino.has(params.domain) && dd.estado ? { status: 'transfer-init', transferStatus: dd.estado } : undefined);
  const entretanto = dd.alMirar;
  dd.alMirar = null;
  await entretanto?.();
  return d ? responder({ success: true, errorCode: 0, responseData: { name: params.domain, domainID: 7, renewable: true, ...d } }) : responder({ success: false, errorCode: 2001, errorCodeMsg: 'Domain not found' });
}

let app: FastifyInstance;
let clave = '';
let admin: Record<string, string> = {};
let n = 0;

function cuenta(o: { contrato?: boolean; datos?: boolean } = {}): { ws: WorkspaceRow; duena: UserRow } {
  n += 1;
  const ws = createWorkspaceRow(`Cuenta ${n}`, { billing_day: 1, billing_email: `cuenta${n}@cliente.test` });
  if (o.datos !== false) updateWorkspace(ws.id, { billing_tax_id: 'A11111119', billing_address: 'Calle Mayor 1, 28001 Madrid', contact_name: 'Ana Ruiz', contact_phone: '600000000', last_billed_period_end: Date.now() });
  if (o.contrato !== false) {
    registrarAceptacionesLegales(ws.id, Object.fromEntries(getDocumentosLegales().map((d) => [d.id, d])) as any, { via: 'client_link', ip: '', ua: '', nombre: 'Cliente', userId: null, quoteId: null });
  }
  return { ws, duena: createUser(`duena${n}@cliente.test`, hashPassword('secreto123'), 'owner', ws.id) };
}

async function llamar(c: { ws: WorkspaceRow; duena: UserRow }, method: 'GET' | 'POST', payload?: object) {
  const r = await app.inject({ method, url: `/api/portal/accounts/${c.ws.id}/traslados`, headers: { authorization: `Bearer ${clave}`, 'x-portal-user': c.duena.id }, ...(payload ? { payload } : {}) });
  return { status: r.statusCode, json: r.json() as any, raw: r.body };
}
const pedir = (c: Parameters<typeof llamar>[0], dominio: string, o: object = {}) =>
  llamar(c, 'POST', { dominio, caduca: fecha(200), codigo: CODIGO, cuotaCents: dominio.endsWith('.com') ? 2000 : 1200, titular: true, ...o });
async function preparar(c: { ws: WorkspaceRow; duena: UserRow }, payload: object, method: 'POST' | 'DELETE' = 'POST') {
  const r = await app.inject({ method, url: `/api/portal/accounts/${c.ws.id}/traslados/preparar`, headers: { authorization: `Bearer ${clave}`, 'x-portal-user': c.duena.id }, payload });
  return { status: r.statusCode, json: r.json() as any, raw: r.body };
}
const pedidos = () => dd.ordenes.filter((o) => o.orden === 'domain/transfer');
const filas = (dominio: string) => negocioAll<any>('SELECT * FROM traslados_entrada WHERE dominio = ?', dominio);

beforeAll(async () => {
  initDb();
  vi.stubGlobal('fetch', vi.fn(fetchDoble));
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Emisor SL', taxId: 'B12345674', address: 'Calle Mayor 1', paymentTermsDays: 7 });
  for (const d of getDocumentosLegales()) guardarDocumentoLegal(d.id, { version: '1.0', url: `https://nubimio.test/${d.id}` });
  guardarAjustesRegistrador({ cloudflare: { accountId: '0123456789abcdef0123456789abcdef', token: 'TokenRegistradorCloudflare0123456789abcd' }, dondominio: { usuario: 'nubimio', clave: 'ClaveDondominio-secreta' } });
  for (const [ext, price] of [['es', 1200], ['com', 2000]] as const) {
    const p = createProduct({ name: `Dominio .${ext}`, billing_model: 'subscription', interval: 'yearly', price_cents: price, tax_rate: 21, currency: 'EUR' });
    updateProduct(p.id, { provision: JSON.stringify({ kind: 'domain', extension: ext }) });
  }
  createUser('admin@entrada.test', hashPassword('secreto123'), 'admin');
  app = buildApp();
  await app.ready();
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: SO, payload: { email: 'admin@entrada.test', password: 'secreto123' } });
  admin = { cookie: String([r.headers['set-cookie']].flat()[0]).split(';')[0], ...SO };
  clave = ((await app.inject({ method: 'POST', url: '/api/portal-admin/keys', headers: admin, payload: { name: 'web' } })).json() as any).key;
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});
beforeEach(() => {
  Object.assign(dd, { ordenes: [], trasladable: true, coste: '0.00', fallo: '', rdap: rdap(), antes: () => undefined, enCamino: new Set(), estado: '', otroCodigo: '', trasEntrega: '', historial: [], alMirar: null });
  Object.assign(falso, { ns: CF, sinCorreo: false, sinDireccion: false, alEnviar: null });
  negocioRun('DELETE FROM traslados_preparados');
  dd.enCuenta.clear();
  negocioRun('DELETE FROM traslados_entrada');
  falso.correos.length = 0;
  falso.avisos.length = 0;
  savePortalSettings({ selfService: { domains: true, transfers: true }, transferDomains: [] });
});

describe('.es automático', () => {
  it('se pide a nombre del cliente, con sus DNS y sin guardar el código; al llegar, entra con su cuota', async () => {
    const c = cuenta();
    dd.estado = 'set-auth';
    const r = await pedir(c, 'Panaderia.es');
    expect(r.status, r.raw).toBe(201);
    expect(r.json.traslado).toMatchObject({ dominio: 'panaderia.es', estado: 'en_curso', presupuesto: null });
    expect(pedidos()).toHaveLength(1);
    expect(pedidos()[0].params).toMatchObject({ domain: 'panaderia.es', nameservers: 'keepns', authcode: CODIGO, ownerContactIdentNumber: 'A11111119', ownerContactEmail: c.duena.email });
    expect(falso.avisos).toHaveLength(0);
    expect(aceptacionesDe(c.ws.id).filter((x) => x.documento === 'dominios')).toMatchObject([{ version: '1.0' }]);
    expect(JSON.stringify([filas('panaderia.es'), listAudit({ limit: 100 }), r.json])).not.toContain(CODIGO);

    await trasladosEntradaTick(Date.now(), true);
    expect(filas('panaderia.es')[0].estado).toBe('en_curso');
    // Su web se acaba de mirar: al llegar el dominio se mira otra vez, sin esperar seis horas.
    const web = createService(createProject('Web', 'web-panaderia', null, c.ws.id).id, 'Web', 'web', 'image', { image: 'nginx:1.27.0', port: 80, domains: ['panaderia.es'] });
    negocioRun('INSERT INTO domain_watch (host, service_id, created_at, checked_at) VALUES (?, ?, ?, ?)', 'panaderia.es', web.id, Date.now(), Date.now());
    dd.enCuenta.set('panaderia.es', { status: 'active', tsExpir: fecha(200) });
    await trasladosEntradaTick(Date.now(), true);
    expect(filas('panaderia.es')[0].estado).toBe('hecho');
    expect(negocioGet("SELECT checked_at FROM domain_watch WHERE host = 'panaderia.es'")).toEqual({ checked_at: null });
    expect(listSubscriptions(c.ws.id)).toMatchObject([{ unit_cents: 1200, interval: 'yearly', started_at: Date.parse(fecha(200)) }]);
    expect(falso.correos.map((m) => m.kind)).toEqual(['domain_transfer_requested', 'domain_transferred_in']);
    expect(JSON.stringify(falso.correos[1])).toMatch(/12,00/);
    await trasladosEntradaTick(Date.now(), true);
    expect(falso.correos).toHaveLength(2);
    expect(pedidos()).toHaveLength(1);
  });

  it('al pedirlo, el cliente recibe lo que ha aceptado: cuota, desde cuándo, cómo dejarlo y las condiciones', async () => {
    const c = cuenta();
    dd.estado = 'set-auth';
    await pedir(c, 'confirmado.es');
    expect(falso.correos).toHaveLength(1);
    const correo = JSON.stringify(falso.correos[0]);
    expect(falso.correos[0]).toMatchObject({ kind: 'domain_transfer_requested', workspaceId: c.ws.id });
    for (const dato of ['confirmado.es', '12,00', new Date(fecha(200)).toLocaleDateString('es-ES', { timeZone: 'UTC', dateStyle: 'long' }), 'darte de baja', 'https://nubimio.test/dominios', 'versión 1.0', 'no se cobra']) expect(correo).toContain(dato);
    expect(correo).not.toContain(CODIGO);
    falso.correos.length = 0;
    dd.fallo = 'codigo';
    await pedir(c, 'rechazado.es');
    expect(falso.correos).toHaveLength(0);
  });

  it('lo primero es aceptar el correo de Dominios.es: quién lo envía, dónde llega y hasta cuándo', async () => {
    const c = cuenta();
    dd.estado = 'set-auth';
    await preparar(c, { dominio: 'aceptar.es', empresa: 'ionos' });
    await pedir(c, 'aceptar.es');
    const [m] = falso.correos;
    const [anio, mes, dia] = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid' }).format(filas('aceptar.es')[0].created_at).split('-').map(Number);
    const hasta = new Date(Date.UTC(anio, mes - 1, dia + 10)).toLocaleDateString('es-ES', { timeZone: 'UTC', dateStyle: 'long' });
    expect(m.details[0]).toEqual({ label: 'Fecha límite', value: hasta });
    expect(m.subject).toBe('Falta un paso: acepta el traslado de aceptar.es');
    expect(m.pasos[0].texto).toMatch(/plandedominios@red\.es.*contacto que tienes en IONOS/);
    // Red.es exige iniciar sesión y volver después al correo (26-12-2026): sin el segundo «Acepte» no se acepta.
    expect(m.pasos.at(-1).texto).toMatch(/Vuelve al correo y pulsa «Acepte» de nuevo/);
    expect(m.pasos[1].enlace.url).toMatch(/^https:\/\/www\.nic\.es\//);
    expect(m.pasos.every((p: any) => p.dibujo)).toBe(true);
    falso.correos.length = 0;
    await pedir(c, 'sin-empresa.es');
    expect(falso.correos[0].pasos[0].texto).toContain('contacto que tienes en tu proveedor actual');
  });

  it('el correo del titular nunca es del dominio que se trae: si se suspende, no leería el mensaje', async () => {
    const c = cuenta();
    const suyo = 'correo-propio.es';
    negocioRun('UPDATE users SET email = ? WHERE id = ?', `ana@${suyo}`, c.duena.id);
    updateWorkspace(c.ws.id, { billing_email: `facturas@${suyo}` } as never);
    expect((await pedir(c, suyo)).json.code).toBe('transfer_holder_email');
    expect(pedidos()).toHaveLength(0);
    updateWorkspace(c.ws.id, { billing_email: 'ana@otro.test' } as never);
    expect((await pedir(c, suyo)).status).toBe(201);
    expect(pedidos()[0].params.ownerContactEmail).toBe('ana@otro.test');
  });

  it('si no sirve el correo de quien lo pide, antes el del acceso del propietario que el de facturación', async () => {
    const c = cuenta();
    updateWorkspace(c.ws.id, { billing_email: 'facturas@gestoria.test' } as never);
    const socia = createUser('socia@con-socia.es', hashPassword('secreto123'), 'owner', c.ws.id);
    expect((await pedir({ ...c, duena: socia }, 'con-socia.es')).status).toBe(201);
    expect(pedidos()[0].params.ownerContactEmail).toBe(c.duena.email);
  });

  it('dos pulsaciones no piden dos traslados', async () => {
    const c = cuenta();
    const r = await Promise.all([pedir(c, 'doble.es'), pedir(c, 'doble.es')]);
    expect(r.map((x) => x.status).sort()).toEqual([201, 409]);
    expect(pedidos()).toHaveLength(1);
  });

  it('un código rechazado no deja rastro y se puede volver a pedir', async () => {
    const c = cuenta();
    dd.fallo = 'codigo';
    const r = await pedir(c, 'codigo.es');
    expect([r.status, r.json.code]).toEqual([409, 'transfer_rejected']);
    expect(r.raw).not.toContain(CODIGO);
    expect(filas('codigo.es')).toHaveLength(0);
    dd.fallo = '';
    dd.trasladable = false;
    expect((await pedir(c, 'codigo.es')).json.code).toBe('transfer_not_allowed');
    dd.trasladable = true;
    expect((await pedir(c, 'codigo.es')).status).toBe(201);
  });

  it('sin respuesta del registrador no se repite ni se añade sin una persona', async () => {
    const c = cuenta();
    dd.fallo = 'red';
    expect((await pedir(c, 'corte.es')).json.traslado.estado).toBe('en_curso');
    expect(falso.avisos).toHaveLength(1);
    dd.fallo = '';
    expect((await pedir(c, 'corte.es')).json.code).toBe('transfer_exists');
    dd.enCuenta.set('corte.es', { status: 'active', tsExpir: fecha(200) });
    await trasladosEntradaTick(Date.now(), true);
    expect(listSubscriptions(c.ws.id)).toHaveLength(0);
  });

  it('a los 15 días sin llegar se avisa; si el registrador no contesta, no se da por perdido', async () => {
    const c = cuenta();
    dd.estado = 'set-auth';
    await pedir(c, 'tarde.es');
    dd.fallo = 'todo';
    await trasladosEntradaTick(Date.now() + 16 * DAY, true);
    expect(filas('tarde.es')[0].estado).toBe('en_curso');
    expect(falso.correos).toHaveLength(1);
    Object.assign(dd, { fallo: '', estado: '' });
    await trasladosEntradaTick(Date.now() + 16 * DAY, true);
    expect(filas('tarde.es')[0].estado).toBe('fallido');
    expect(falso.correos.map((m) => m.kind)).toEqual(['domain_transfer_requested', 'domain_transfer_failed']);
  });

  it('si el registrador cobra algo, se avisa', async () => {
    dd.coste = '6.95';
    await pedir(cuenta(), 'coste.es');
    expect(falso.avisos[0].subject).toContain('coste.es');
  });

  it('sin código o sin los datos del titular no se pide nada', async () => {
    expect((await pedir(cuenta(), 'sincodigo.es', { codigo: '' })).json.code).toBe('transfer_code');
    expect((await pedir(cuenta({ datos: false }), 'sindatos.es')).json.code).toBe('transfer_holder_data');
    expect(pedidos()).toHaveLength(0);
    expect([...filas('sincodigo.es'), ...filas('sindatos.es')]).toHaveLength(0);
  });
});

describe('qué ha sido del código', () => {
  const MIN = 60_000;
  const suyo = async (c: Parameters<typeof llamar>[0]) => (await llamar(c, 'GET')).json.traslados[0];
  const otroCodigo = async (c: Parameters<typeof llamar>[0], dominio: string, codigo = 'OTRO-CODIGO-2') => {
    const r = await app.inject({ method: 'POST', url: `/api/portal/accounts/${c.ws.id}/traslados/codigo`, headers: { authorization: `Bearer ${clave}`, 'x-portal-user': c.duena.id }, payload: { dominio, codigo } });
    return { status: r.statusCode, json: r.json() as any, raw: r.body };
  };
  const tipos = () => falso.correos.map((m) => m.kind);
  beforeEach(() => {
    dd.estado = 'set-auth';
    savePortalSettings({ publicUrl: 'https://nubimio.test' });
  });

  it('si se sabe al momento, se dice al momento; «comunicado» no es «aceptado»', async () => {
    const c = cuenta();
    expect((await pedir(c, 'momento.es')).json.traslado).toMatchObject({ codigo: 'comunicado', lento: false });
    expect(falso.correos[0].paragraphs[1]).toMatch(/ya tiene el código/);
    expect(JSON.stringify(falso.correos[0])).not.toMatch(/ha aceptado el código/);
    dd.estado = 'queued';
    await trasladosEntradaTick(Date.now() + 40 * MIN, true);
    expect((await suyo(c)).codigo).toBe('aceptado');
    // Y no vuelve atrás ni escribe otra vez.
    dd.estado = 'set-auth';
    await trasladosEntradaTick(Date.now() + 80 * MIN, true);
    expect((await suyo(c)).codigo).toBe('aceptado');
    expect(tipos()).toEqual(['domain_transfer_requested']);
    const d = cuenta();
    dd.estado = 'queued';
    await pedir(d, 'aceptado.es');
    expect(falso.correos[1].paragraphs[1]).toMatch(/ha aceptado el código/);
  });

  it('si tarda, se pregunta cada dos minutos y el correo sale cuando se sabe', async () => {
    const c = cuenta();
    dd.estado = 'init';
    expect((await pedir(c, 'espera.es')).json.traslado.codigo).toBe('comprobando');
    // Al momento: que tarde es normal, y lo que ha aceptado. El de los pasos no lo repite.
    expect(tipos()).toEqual(['domain_transfer_waiting']);
    const [espera] = falso.correos;
    for (const dato of ['Puede tardar varias horas', 'espera.es', '12,00', 'darte de baja', 'https://nubimio.test/dominios', 'no se cobra']) expect(JSON.stringify(espera)).toContain(dato);
    // Muy por delante de las pasadas que fuerzan otras pruebas.
    const ahora = Date.now() + 60 * DAY;
    negocioRun("UPDATE traslados_entrada SET codigo_at = ? WHERE dominio = 'espera.es'", ahora);
    // La primera es la pasada completa; las demás, solo por los códigos.
    await trasladosEntradaTick(ahora + 31 * MIN);
    const hasta = dd.ordenes.length;
    await trasladosEntradaTick(ahora + 32 * MIN);
    expect(dd.ordenes).toHaveLength(hasta);
    dd.estado = 'set-auth';
    await trasladosEntradaTick(ahora + 34 * MIN);
    expect((await suyo(c)).codigo).toBe('comunicado');
    expect(tipos()).toEqual(['domain_transfer_waiting', 'domain_transfer_requested']);
    expect(JSON.stringify(falso.correos[1])).not.toMatch(/12,00|darte de baja/);
    const estados = listAudit({ limit: 100 }).filter((a) => a.action === 'domain_transfer_status' && a.detail?.startsWith('espera.es')).map((a) => a.detail);
    expect(estados.sort()).toEqual(['espera.es: init', 'espera.es: set-auth']);
    // Ya se sabe: hasta la siguiente pasada completa no se pregunta más.
    const antes = dd.ordenes.length;
    await trasladosEntradaTick(ahora + 40 * MIN);
    expect(dd.ordenes).toHaveLength(antes);
  });

  it('sin respuesta en seis horas: lo ve el cliente y se avisa una vez; al saberse, recibe los pasos', async () => {
    const c = cuenta();
    dd.estado = '';
    await pedir(c, 'lento.es');
    await trasladosEntradaTick(Date.now() + 5 * 60 * MIN, true);
    expect([tipos(), falso.avisos]).toEqual([['domain_transfer_waiting'], []]);
    await trasladosEntradaTick(Date.now() + 6.1 * 60 * MIN, true);
    expect(falso.avisos).toMatchObject([{ subject: 'Código de traslado sin respuesta: lento.es', workspaceId: c.ws.id }]);
    negocioRun("UPDATE traslados_entrada SET codigo_at = codigo_at - ? WHERE dominio = 'lento.es'", 6.1 * 60 * MIN);
    expect(await suyo(c)).toMatchObject({ codigo: 'comprobando', lento: true });
    dd.estado = 'queued';
    await trasladosEntradaTick(Date.now() + 7 * 60 * MIN, true);
    await trasladosEntradaTick(Date.now() + 8 * 60 * MIN, true);
    expect(tipos()).toEqual(['domain_transfer_waiting', 'domain_transfer_requested']);
  });

  it('el caso de nbmio.es: rechazado con la solicitud, entregado otra vez y horas pendiente; el código valía', async () => {
    const c = cuenta();
    dd.estado = 'init';
    await pedir(c, 'nbmio.es');
    const nota = (ms: number, message: string) => ({ ts: new Date(ms).toLocaleString('sv-SE', { timeZone: 'Europe/Madrid' }), title: 'Transfer process', message });
    // A los siete minutos lo rechaza: se entrega aparte y no se le dice al cliente.
    dd.estado = 'pending-auth';
    dd.historial = [nota(Date.now() + 7 * MIN, "Transfer not initiated. AuthCode is invalid or hasn't been specified.")];
    for (const min of [8, 20, 60, 130, 23 * 60]) {
      await trasladosEntradaTick(Date.now() + min * MIN, true);
      expect((await suyo(c)).codigo).toBe('comprobando');
    }
    expect(entregas('nbmio.es')).toHaveLength(1);
    expect(tipos()).toEqual(['domain_transfer_waiting']);
    dd.historial.unshift(nota(Date.now() + 23.2 * 60 * MIN, 'Transfer approved. Pending Registrar'));
    dd.estado = 'queued';
    await trasladosEntradaTick(Date.now() + 23.5 * 60 * MIN, true);
    expect(await suyo(c)).toMatchObject({ codigo: 'aceptado' });
    expect(tipos()).toEqual(['domain_transfer_waiting', 'domain_transfer_requested']);
  });

  const entregas = (dominio: string) => dd.ordenes.filter((o) => o.orden === 'domain/transferrestart' && o.params.domain === dominio);

  it('si Dondominio espera el código aparte, se le entrega sin que el cliente lo repita', async () => {
    const c = cuenta();
    dd.estado = 'pending-auth';
    dd.trasEntrega = 'set-auth';
    const r = await pedir(c, 'aparte.es');
    expect(r.json.traslado.codigo).toBe('comunicado');
    expect(entregas('aparte.es').map((o) => o.params.authcode)).toEqual([CODIGO]);
    expect(tipos()).toEqual(['domain_transfer_requested']);
    // Entregado: ya no se recuerda, aunque lo vuelva a pedir.
    dd.estado = 'pending-auth';
    await trasladosEntradaTick(Date.now() + 5 * MIN, true);
    expect(entregas('aparte.es')).toHaveLength(1);
    expect(listAudit({ limit: 100 }).filter((a) => a.action === 'domain_transfer_code_sent' && a.detail === 'aparte.es: Dondominio contesta «transfer-init»')).toHaveLength(1);
    for (const x of [r.raw, JSON.stringify([filas('aparte.es'), falso.correos, falso.avisos, listAudit({ limit: 100 })])]) expect(x).not.toContain(CODIGO);
  });

  it('lo que anota Dondominio queda en la actividad, una vez y sin el código ni direcciones', async () => {
    const c = cuenta();
    dd.estado = 'pending-auth';
    const linea = (hora: string, message: string) => ({ ts: `2026-12-26 ${hora}`, title: 'Transferencia', ip: '1.1.1.1', user: 'nubimio', message });
    dd.historial = [linea('20:41:00', `El AuthCode "${CODIGO}" de anotado.es no es correcto.`), linea('20:40:00', 'Solicitada por ana@cliente.test el 26/12')];
    await pedir(c, 'anotado.es');
    const copiado = () => listAudit({ limit: 100 }).filter((a) => a.detail?.startsWith('anotado.es (historial')).map((a) => a.detail).sort();
    const primeras = [
      'anotado.es (historial, 2026-12-26 20:40:00): Transferencia: Solicitada por ··· el ···',
      'anotado.es (historial, 2026-12-26 20:41:00): Transferencia: El AuthCode ··· de anotado.es no es correcto.',
    ];
    expect(copiado()).toEqual(primeras);
    dd.historial.unshift(linea('20:50:00', 'Pendiente de authcode'));
    await trasladosEntradaTick(Date.now() + 5 * MIN, true);
    await trasladosEntradaTick(Date.now() + 7 * MIN, true);
    expect(copiado()).toEqual([...primeras, 'anotado.es (historial, 2026-12-26 20:50:00): Transferencia: Pendiente de authcode']);
    expect(JSON.stringify(listAudit({ limit: 100 }))).not.toContain(CODIGO);
  });

  it('si Dondominio anota que el código no vale, el cliente lo sabe en ese momento y no lo envía otra vez sin saberlo', async () => {
    const c = cuenta();
    dd.estado = 'pending-auth';
    const madrid = (ms: number) => new Date(ms).toLocaleString('sv-SE', { timeZone: 'Europe/Madrid' });
    const rechazo = (ms: number) => ({ ts: madrid(ms), title: 'Transfer process', message: "Transfer not initiated. AuthCode is invalid or hasn't been specified." });
    // El de un intento anterior no cuenta para este código.
    dd.historial = [rechazo(Date.now() - 60 * MIN)];
    expect((await pedir(c, 'rechazado.es')).json.traslado.codigo).toBe('comprobando');
    dd.historial = [rechazo(Date.now() + 2 * MIN), ...dd.historial];
    await trasladosEntradaTick(Date.now() + 3 * MIN, true);
    expect((await suyo(c)).codigo).toBe('no_valido');
    expect(tipos()).toEqual(['domain_transfer_waiting', 'domain_transfer_code_rejected']);
    expect(JSON.stringify(falso.correos.at(-1))).toContain('Busca «AuthCode»');
    expect(listAudit({ limit: 100 }).some((a) => a.detail?.endsWith("AuthCode is invalid or hasn't been specified."))).toBe(true);

    const antes = entregas('rechazado.es').length;
    const mismo = await otroCodigo(c, 'rechazado.es', ` ${CODIGO} `);
    expect([mismo.status, mismo.json.code]).toEqual([409, 'transfer_code_same']);
    expect(entregas('rechazado.es')).toHaveLength(antes);
    expect((await suyo(c)).codigo).toBe('no_valido');
    // Avisado, si insiste se envía: el fallo podía no ser del código.
    expect((await otroCodigo(c, 'rechazado.es', CODIGO)).json.traslado.codigo).toBe('comprobando');
    expect(entregas('rechazado.es')).toHaveLength(antes + 1);
    expect(JSON.stringify([filas('rechazado.es'), falso.correos, listAudit({ limit: 100 })])).not.toContain(CODIGO);
  });

  it('del historial se tapa lo que puede ser un código, una dirección o un teléfono', () => {
    const casos: [string, string][] = [
      ['AuthCode incorrecto. Código: abcdefgh', 'AuthCode incorrecto. Código: ···'],
      ['El código «casa verde» de negocio.es ha caducado', 'El código ··· de negocio.es ha caducado'],
      ['AuthCode ABCDEFGH enviado', 'AuthCode ··· enviado'],
      ['Transferencia pendiente de authcode', 'Transferencia pendiente de authcode'],
      ['Contacto <b>ana@cliente.test</b>, +34.600000000', 'Contacto ··· , ···'],
      ['El AuthCode no es válido', 'El AuthCode no es válido'],
    ];
    for (const [entra, sale] of casos) expect(sinDatosReservados(entra, 'negocio.es')).toBe(sale);
  });

  it('si lo pide más tarde o falla la red, se entrega en una pasada; a la media hora se olvida', async () => {
    const c = cuenta();
    dd.estado = 'init';
    await pedir(c, 'tarde.es');
    await trasladosEntradaTick(Date.now() + 2 * MIN, true);
    expect(entregas('tarde.es')).toHaveLength(0);
    dd.estado = 'pending-auth';
    for (const fallo of ['red', 'cuenta', 'cuenta', 'cuenta'] as const) {
      dd.otroCodigo = fallo;
      await trasladosEntradaTick(Date.now() + 12 * MIN, true);
      expect((await suyo(c)).codigo).toBe('comprobando');
    }
    dd.otroCodigo = '';
    dd.trasEntrega = 'queued';
    await trasladosEntradaTick(Date.now() + 14 * MIN, true);
    expect((await suyo(c)).codigo).toBe('aceptado');
    expect(entregas('tarde.es')).toHaveLength(5);
    // Lo de nuestra cuenta de Dondominio (aquí, el saldo) lo sabe la administración, una vez.
    expect(new Set(falso.avisos.map((a) => a.dedupeKey)).size).toBe(1);
    expect(falso.avisos[0].subject).toBe('Código de traslado sin entregar: tarde.es');
    expect(falso.avisos[0].paragraphs[0]).toContain('error 1100');
    expect(tipos()).toEqual(['domain_transfer_waiting', 'domain_transfer_requested']);

    const d = cuenta();
    Object.assign(dd, { estado: 'init', trasEntrega: '' });
    await pedir(d, 'olvidado.es');
    dd.estado = 'pending-auth';
    await trasladosEntradaTick(Date.now() + 31 * MIN, true);
    expect(entregas('olvidado.es')).toHaveLength(0);
    // Sin nada anotado, un día entero de margen antes de solicitarle otro.
    await trasladosEntradaTick(Date.now() + 23 * 60 * MIN, true);
    expect((await suyo(d)).codigo).toBe('comprobando');
    await trasladosEntradaTick(Date.now() + 25 * 60 * MIN, true);
    expect((await suyo(d)).codigo).toBe('no_valido');
  });

  it('si se ha cancelado, se ha cerrado o no queda cuenta, el código no se entrega', async () => {
    const c = cuenta();
    dd.estado = 'init';
    await pedir(c, 'cerrado.es');
    dd.estado = 'pending-auth';
    dd.alMirar = async () => negocioRun("DELETE FROM traslados_entrada WHERE dominio = 'cerrado.es'");
    await trasladosEntradaTick(Date.now() + 2 * MIN, true);
    expect(entregas('cerrado.es')).toHaveLength(0);

    dd.estado = 'init';
    await pedir(c, 'anulado.es');
    dd.enCuenta.set('anulado.es', { status: 'transfer-cancel', transferStatus: 'pending-auth' });
    await trasladosEntradaTick(Date.now() + 12 * MIN, true);
    expect(entregas('anulado.es')).toHaveLength(0);
    expect(filas('anulado.es')).toMatchObject([{ estado: 'fallido' }]);
  });

  it('tiene su propio reloj: el planificador pasa cada diez minutos y el código no puede esperar tanto', () => {
    const reloj = vi.spyOn(globalThis, 'setInterval');
    iniciarTrasladosEntrada();
    expect(reloj.mock.calls.map((x) => x[1])).toEqual([MIN]);
    clearInterval(reloj.mock.results[0]!.value);
    reloj.mockRestore();
  });

  it('uno que sin respuesta no se sabe si llegó también se entrega después', async () => {
    const c = cuenta();
    dd.estado = 'pending-auth';
    await pedir(c, 'dudoso.es');
    await trasladosEntradaTick(Date.now() + 25 * 60 * MIN, true);
    dd.otroCodigo = 'red';
    expect((await otroCodigo(c, 'dudoso.es')).json.traslado.codigo).toBe('comprobando');
    Object.assign(dd, { otroCodigo: '', trasEntrega: 'set-auth' });
    await trasladosEntradaTick(Date.now() + 2 * MIN, true);
    expect((await suyo(c)).codigo).toBe('comunicado');
    expect(entregas('dudoso.es').at(-1)!.params.authcode).toBe('OTRO-CODIGO-2');
  });

  it('uno no válido: a los tres rechazos se avisa, y con otro código sigue el mismo traslado', async () => {
    const c = cuenta();
    dd.estado = 'pending-auth';
    dd.otroCodigo = 'no';
    expect((await pedir(c, 'malo.es')).json.traslado.codigo).toBe('comprobando');
    expect((await otroCodigo(c, 'malo.es')).json.code).toBe('transfer_code_sent');
    await trasladosEntradaTick(Date.now() + 2 * MIN, true);
    expect((await suyo(c)).codigo).toBe('comprobando');
    await trasladosEntradaTick(Date.now() + 4 * MIN, true);
    expect(entregas('malo.es')).toHaveLength(3);
    expect(JSON.stringify(listAudit({ limit: 100 }))).toContain('error 2012');
    expect((await suyo(c)).codigo).toBe('no_valido');
    expect(tipos()).toEqual(['domain_transfer_waiting', 'domain_transfer_code_rejected']);
    expect(falso.correos[1].action.url).toContain('dominio=malo.es');
    await trasladosEntradaTick(Date.now() + 45 * MIN, true);
    expect(falso.correos).toHaveLength(2);

    const no = await otroCodigo(c, 'malo.es');
    expect([no.status, no.json.code]).toEqual([409, 'transfer_rejected']);
    dd.otroCodigo = 'cuenta';
    expect((await otroCodigo(c, 'malo.es', 'OTRO-CODIGO-3')).status).toBe(502);
    expect(falso.avisos.map((x) => x.paragraphs[0])).toEqual([expect.stringContaining('No se vuelve a intentar automáticamente')]);
    expect((await suyo(c)).codigo).toBe('no_valido');
    dd.otroCodigo = '';
    dd.estado = 'set-auth';
    const si = await otroCodigo(c, 'malo.es');
    expect(si.json.traslado).toMatchObject({ codigo: 'comunicado', presupuesto: null });
    expect(tipos()).toEqual(['domain_transfer_waiting', 'domain_transfer_code_rejected', 'domain_transfer_requested']);
    expect(pedidos()).toHaveLength(1);
    expect(filas('malo.es')).toHaveLength(1);
    expect(dd.ordenes.filter((o) => o.orden === 'domain/transferrestart').at(-1)!.params).toMatchObject({ domain: 'malo.es', authcode: 'OTRO-CODIGO-2' });
    for (const x of [no.raw, si.raw, JSON.stringify([filas('malo.es'), falso.correos, listAudit({ limit: 100 })])]) expect(x).not.toContain('OTRO-CODIGO-2');
  });

  it('sin respuesta al enviar otro, se sigue comprobando; y nadie cambia el código de otra cuenta', async () => {
    const c = cuenta();
    dd.estado = 'pending-auth';
    await pedir(c, 'ajeno.es');
    await trasladosEntradaTick(Date.now() + 25 * 60 * MIN, true);
    const otra = cuenta();
    expect((await otroCodigo(otra, 'ajeno.es')).status).toBe(404);
    expect((await otroCodigo(c, 'ajeno.es', ' ')).json.code).toBe('transfer_code');
    dd.otroCodigo = 'red';
    const antes = entregas('ajeno.es').length;
    expect((await otroCodigo(c, 'ajeno.es')).json.traslado.codigo).toBe('comprobando');
    expect(entregas('ajeno.es')).toHaveLength(antes + 1);
  });

  it('cancelado en el registrador: se dice hoy y se puede volver a solicitar', async () => {
    const c = cuenta();
    await pedir(c, 'cancelado.es');
    dd.enCuenta.set('cancelado.es', { status: 'transfer-cancel', transferStatus: 'cancelled' });
    await trasladosEntradaTick(Date.now() + 40 * MIN, true);
    expect(filas('cancelado.es')[0].estado).toBe('fallido');
    expect(tipos()).toEqual(['domain_transfer_requested', 'domain_transfer_failed']);
    expect(falso.avisos).toMatchObject([{ subject: 'Traslado de dominio cancelado: cancelado.es' }]);
    // El registrador puede contestar aún con el intento anterior: no cancela el nuevo.
    expect((await pedir(c, 'cancelado.es')).json.traslado.codigo).toBe('comprobando');
    expect(filas('cancelado.es').map((f) => f.estado).sort()).toEqual(['en_curso', 'fallido']);
  });

  it('un «cancelado» o un plazo del intento anterior no cierran el traslado que se acaba de reenviar', async () => {
    for (const [dominio, espera] of [['reenviado.es', 26 * 60 * MIN], ['vencido.es', 16 * DAY]] as const) {
      const c = cuenta();
      dd.estado = 'pending-auth';
      await pedir(c, dominio);
      await trasladosEntradaTick(Date.now() + 25 * 60 * MIN, true);
      falso.correos.length = 0;
      if (dominio === 'reenviado.es') dd.enCuenta.set(dominio, { status: 'transfer-cancel', transferStatus: 'cancelled' });
      else dd.enCamino.delete(dominio);
      dd.alMirar = async () => {
        dd.enCuenta.delete(dominio);
        dd.enCamino.add(dominio);
        dd.estado = 'set-auth';
        expect((await otroCodigo(c, dominio)).json.traslado.codigo).toBe('comunicado');
      };
      await trasladosEntradaTick(Date.now() + espera, true);
      expect(filas(dominio)).toMatchObject([{ estado: 'en_curso', codigo_estado: 'comunicado' }]);
      expect(tipos()).toEqual(['domain_transfer_requested']);
      expect(falso.avisos).toEqual([]);
      negocioRun('DELETE FROM traslados_entrada');
    }
  });

  it('otro código: no con la cuenta suspendida ni cerca de la caducidad, y si cuesta algo se avisa', async () => {
    const c = cuenta();
    dd.estado = 'pending-auth';
    await pedir(c, 'limites.es');
    await trasladosEntradaTick(Date.now() + 25 * 60 * MIN, true);
    const antes = entregas('limites.es').length;
    updateWorkspace(c.ws.id, { status: 'suspended' });
    expect((await otroCodigo(c, 'limites.es')).json.code).toBe('account_suspended');
    updateWorkspace(c.ws.id, { status: 'active' });
    for (const [dias, code] of [[20, 'transfer_not_available'], [-1, 'transfer_expired']] as const) {
      negocioRun('UPDATE traslados_entrada SET caduca_ms = ?', Date.now() + dias * DAY);
      expect((await otroCodigo(c, 'limites.es')).json.code).toBe(code);
    }
    expect(entregas('limites.es')).toHaveLength(antes);
    expect((await suyo(c)).codigo).toBe('no_valido');
    negocioRun('UPDATE traslados_entrada SET caduca_ms = ?', Date.now() + 200 * DAY);
    falso.avisos.length = 0;
    dd.coste = '9.50';
    expect((await otroCodigo(c, 'limites.es')).json.traslado.estado).toBe('en_curso');
    expect(falso.avisos).toMatchObject([{ subject: 'Traslado con coste: limites.es' }]);
  });

  it('con presupuesto no hay código del que hablar', async () => {
    const c = cuenta();
    await pedir(c, 'presupuestado.com');
    expect(await suyo(c)).toMatchObject({ codigo: null, lento: false, hasta: null });
  });
});

describe('la confirmación de lo que ha aceptado', () => {
  const HORA = 3_600_000;
  const LO_ACEPTADO = ['12,00', 'darte de baja', 'https://nubimio.test/dominios', 'versión 1.0', 'no se cobra'];
  const tipos = () => falso.correos.map((m) => m.kind);
  const fallos = (dominio: string) => listAudit({ limit: 200 }).filter((a) => a.action === 'domain_transfer_unconfirmed_mail' && a.detail === dominio);
  const llevaLoAceptado = (m: unknown) => LO_ACEPTADO.every((dato) => JSON.stringify(m).includes(dato));
  beforeEach(() => {
    dd.estado = 'init';
  });

  it('si el correo no sale, no consta como enviado: se repite cada hora hasta que sale, y solo una vez', async () => {
    const c = cuenta();
    falso.sinCorreo = true;
    expect((await pedir(c, 'repetido.es')).status).toBe(201);
    expect(filas('repetido.es')[0]).toMatchObject({ avisado: null, aceptado_at: null });
    await trasladosEntradaTick(Date.now() + 0.5 * HORA, true);
    falso.sinCorreo = false;
    await trasladosEntradaTick(Date.now() + 0.8 * HORA, true);
    expect(falso.correos).toEqual([]);
    await trasladosEntradaTick(Date.now() + 1.1 * HORA, true);
    await trasladosEntradaTick(Date.now() + 9 * HORA, true);
    expect(tipos()).toEqual(['domain_transfer_waiting']);
    expect(llevaLoAceptado(falso.correos[0])).toBe(true);
    expect(filas('repetido.es')[0]).toMatchObject({ avisado: 'espera', aviso_intento_at: null, aceptado_at: expect.any(Number) });
    expect(fallos('repetido.es')).toHaveLength(1);
  });

  it('si mientras tanto se sabe del código, va en el correo que sale primero, sea cual sea', async () => {
    for (const [dominio, estado, kind] of [['sigue.es', 'queued', 'domain_transfer_requested'], ['otro.es', 'pending-auth', 'domain_transfer_code_rejected']] as const) {
      falso.correos.length = 0;
      dd.estado = 'init';
      falso.sinCorreo = true;
      const c = cuenta();
      await pedir(c, dominio);
      falso.sinCorreo = false;
      dd.estado = estado;
      negocioRun("UPDATE traslados_entrada SET codigo_estado = ? WHERE dominio = ?", estado === 'queued' ? 'comprobando' : 'no_valido', dominio);
      await trasladosEntradaTick(Date.now() + 1.1 * HORA, true);
      expect(tipos()).toEqual([kind]);
      expect(llevaLoAceptado(falso.correos[0])).toBe(true);
      negocioRun('DELETE FROM traslados_entrada');
    }
  });

  it('no depende de que el registrador conteste', async () => {
    const c = cuenta();
    dd.fallo = 'red';
    await pedir(c, 'mudo.es');
    dd.fallo = 'todo';
    await trasladosEntradaTick(Date.now() + 1.5 * HORA, true);
    expect(falso.correos).toEqual([]);
    await trasladosEntradaTick(Date.now() + 2.1 * HORA, true);
    expect(tipos()).toEqual(['domain_transfer_waiting']);
    expect(llevaLoAceptado(falso.correos[0])).toBe(true);
  });

  it('a las 12 horas sin salir lo envía una persona, con el texto y la hora límite; si después sale, el aviso se cierra', async () => {
    const c = cuenta();
    falso.sinCorreo = true;
    await pedir(c, 'atascado.es');
    const deEsto = () => falso.avisos.filter((x) => x.subject === 'Confirmación de un traslado sin enviar: atascado.es');
    await trasladosEntradaTick(Date.now() + 11.5 * HORA, true);
    expect(deEsto()).toEqual([]);
    await trasladosEntradaTick(Date.now() + 12.1 * HORA, true);
    expect(deEsto()).toMatchObject([{ workspaceId: c.ws.id }]);
    const [aviso] = deEsto();
    expect(llevaLoAceptado(aviso)).toBe(true);
    const limite = new Date(filas('atascado.es')[0].created_at + DAY).toLocaleTimeString('es-ES', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit' });
    expect(aviso.paragraphs[1]).toContain(`a las ${limite}**`);
    // El texto para copiar va entero: sin el dominio, la cuota y la fecha, la confirmación quedaría incompleta.
    for (const dato of ['atascado.es', '12,00', 'Desde: ']) expect(aviso.paragraphs[2]).toContain(dato);
    // Con la alerta ya creada, no se repite.
    fireWorkspaceAlert({ workspaceId: c.ws.id, severity: 'warning', type: 'negocio', title: aviso.heading, message: '', dedupeKey: aviso.dedupeKey });
    await trasladosEntradaTick(Date.now() + 14 * HORA, true);
    expect(deEsto()).toHaveLength(1);
    falso.sinCorreo = false;
    await trasladosEntradaTick(Date.now() + 25 * HORA, true);
    expect(falso.correos.filter(llevaLoAceptado)).toHaveLength(1);
    expect(negocioGet<any>('SELECT resolved_at FROM alerts WHERE dedupe_key = ?', aviso.dedupeKey).resolved_at).not.toBeNull();
  });

  it('sin una dirección a la que escribir, se avisa en el momento; al añadirla, sale', async () => {
    const c = cuenta();
    falso.sinDireccion = true;
    await pedir(c, 'sindireccion.es');
    expect(falso.avisos).toMatchObject([{ subject: 'Confirmación de un traslado sin enviar: sindireccion.es' }]);
    expect(falso.avisos[0].paragraphs[0]).toContain('no tiene una dirección de correo');
    falso.sinDireccion = false;
    await trasladosEntradaTick(Date.now() + 1.1 * HORA, true);
    expect(falso.correos.map(llevaLoAceptado)).toEqual([true]);
  });

  it('si ya ha llegado y no hay dirección, el aviso no promete un correo que no va a salir', async () => {
    const c = cuenta();
    falso.sinCorreo = true;
    await pedir(c, 'llegado.es');
    falso.sinDireccion = true;
    dd.enCuenta.set('llegado.es', { status: 'active', tsExpir: fecha(200) });
    await trasladosEntradaTick(Date.now() + 0.5 * HORA, true);
    expect(filas('llegado.es')[0].estado).toBe('hecho');
    expect(falso.avisos).toMatchObject([{ subject: 'Confirmación de un traslado sin enviar: llegado.es' }]);
    expect(falso.avisos[0].paragraphs[0]).toBe('Ha solicitado un traslado y su cuenta no tiene una dirección de correo a la que escribirle.');
  });

  it('dice la versión que aceptó, aunque se haya publicado otra antes de salir', async () => {
    const c = cuenta();
    falso.sinCorreo = true;
    await pedir(c, 'version.es');
    falso.sinCorreo = false;
    guardarDocumentoLegal('dominios', { version: '1.1', url: 'https://nubimio.test/dominios-nuevas' });
    await trasladosEntradaTick(Date.now() + 1.1 * HORA, true);
    guardarDocumentoLegal('dominios', { version: '1.0', url: 'https://nubimio.test/dominios' });
    expect(falso.correos.map(llevaLoAceptado)).toEqual([true]);
  });

  it('dos a la vez no escriben dos veces, y si escribe otro código mientras sale el aviso, el nuevo tiene el suyo', async () => {
    const c = cuenta();
    // La pasada periódica coincide con la solicitud.
    falso.alEnviar = () => trasladosEntradaTick(Date.now() + 1000, true);
    await pedir(c, 'coincide.es');
    expect(tipos()).toEqual(['domain_transfer_waiting']);
    negocioRun("UPDATE traslados_entrada SET codigo_estado = 'no_valido' WHERE dominio = 'coincide.es'");
    dd.estado = 'pending-auth';
    falso.alEnviar = async () => {
      dd.estado = 'set-auth';
      await app.inject({ method: 'POST', url: `/api/portal/accounts/${c.ws.id}/traslados/codigo`, headers: { authorization: `Bearer ${clave}`, 'x-portal-user': c.duena.id }, payload: { dominio: 'coincide.es', codigo: 'OTRO-CODIGO-2' } });
    };
    await trasladosEntradaTick(Date.now() + 2.1 * HORA, true);
    expect(tipos()).toEqual(['domain_transfer_waiting', 'domain_transfer_requested', 'domain_transfer_code_rejected']);
    expect(filas('coincide.es')[0]).toMatchObject({ codigo_estado: 'comunicado', avisado: 'aceptar' });
  });
});

describe('«¿Caduca en los próximos 45 días?»', () => {
  const sinFecha = { caduca: undefined };
  const no = { ...sinFecha, caducaPronto: false };
  const lineas = (id: string) => negocioGet<{ lines: string }>('SELECT lines FROM quotes WHERE id = ?', id)!.lines;
  const facturas = (ws: string) => negocioAll<any>('SELECT * FROM workspace_invoices WHERE workspace_id = ?', ws);
  /** Solicitado hace `hace` días, llega con `quedan` por delante. */
  const llega = async (dominio: string, hace: number, quedan: number) => {
    negocioRun('UPDATE traslados_entrada SET created_at = ? WHERE dominio = ?', Date.now() - hace * DAY, dominio);
    dd.enCuenta.set(dominio, { status: 'active', tsExpir: fecha(quedan) });
    await trasladosEntradaTick(Date.now(), true);
  };

  it('.es: con «No» se solicita al momento, sin fecha; con «Sí», se paga antes un año; sin respuesta, se pregunta', async () => {
    const c = cuenta();
    dd.estado = 'set-auth';
    expect((await pedir(c, 'tranquilo.es', no)).json.traslado).toMatchObject({ estado: 'en_curso', presupuesto: null });
    expect(filas('tranquilo.es')[0].caduca_ms).toBeNull();
    expect(JSON.stringify(falso.correos[0].details)).toContain('La fecha de caducidad que ya tiene');
    const si = await pedir(c, 'justo.es', { ...sinFecha, caducaPronto: true, codigo: undefined });
    expect(si.status, si.raw).toBe(201);
    expect(lineas(si.json.traslado.presupuesto)).toMatch(/con un año de renovación.*1200/);
    expect(getQuote(si.json.traslado.presupuesto)!.notes_internal).toContain('hay que renovarlo antes de añadirlo');
    expect(pedidos().map((p) => p.params.domain)).toEqual(['tranquilo.es']);
    const r = await pedir(c, 'callado.es', sinFecha);
    expect([r.status, r.json.code]).toEqual([400, 'transfer_expiry']);
    expect(r.raw).toContain('45 días');
  });

  it('la web anterior, que envía la fecha, usa el mismo margen', async () => {
    const c = cuenta();
    expect((await pedir(c, 'cuarentaycuatro.es', { caduca: fecha(44) })).json.traslado.estado).toBe('por_aceptar');
    expect((await pedir(c, 'cuarentaysiete.es', { caduca: fecha(47) })).json.traslado.estado).toBe('en_curso');
    expect((await llamar(c, 'GET')).json.margenDias).toBe(45);
  });

  it('.com: no se pregunta nada, aunque el registro no diga su fecha', async () => {
    dd.rdap = { ...rdap(), events: [{ eventAction: 'registration', eventDate: '2020-01-01T00:00:00Z' }] };
    const r = await pedir(cuenta(), 'sinfecha.com', sinFecha);
    expect(r.status, r.raw).toBe(201);
    expect(lineas(r.json.traslado.presupuesto)).toMatch(/\.com, con un año de renovación/);
  });

  it('«No» con 30 días o menos: el registrador lo renueva y cobra, y la factura de ese año sale al momento, una vez', async () => {
    setBillingAutomation({ autoGenerate: true, autoIssue: true, emailOnIssue: false });
    const c = cuenta();
    dd.coste = '6.95';
    await pedir(c, 'apurado.es', no);
    expect(falso.avisos).toMatchObject([{ subject: 'Traslado con coste: apurado.es' }]);
    falso.correos.length = 0;
    await llega('apurado.es', 5, 380);
    await trasladosEntradaTick(Date.now(), true);
    renovacionDominioTick(Date.now());
    renovacionDominioTick(Date.now() + 60 * DAY);
    expect(facturas(c.ws.id)).toMatchObject([{ status: 'issued', subtotal_cents: 1200, tax_rate: 21 }]);
    expect(facturas(c.ws.id)[0].lines).toContain('apurado.es (año incluido en el traslado)');
    // Va aparte, como las demás del dominio: su impago no corta la web.
    expect(esFacturaSoloDeDominio(facturas(c.ws.id)[0])).toBe(true);
    // Pagada, no renueva el dominio otra vez: el año siguiente tiene su propia factura, 30 días antes.
    negocioRun("UPDATE workspace_invoices SET status = 'paid', issued_at = ? WHERE workspace_id = ?", Date.now(), c.ws.id);
    expect(facturaDeRenovacion(c.ws.id, 'apurado.es', Date.parse(fecha(380)))).toBeNull();
    renovacionDominioTick(Date.now() + 352 * DAY);
    expect(facturas(c.ws.id)).toHaveLength(2);
    expect(listSubscriptions(c.ws.id)).toMatchObject([{ started_at: Date.parse(fecha(380)) }]);
    expect(falso.correos.map((m) => m.kind)).toEqual(['domain_transferred_in']);
    expect(falso.correos[0].paragraphs[2]).toMatch(/30 días o menos.*renovación hasta el .*12,00.*su factura se emite ahora/);
    // Lo que cobra sin renovarlo no lo paga el cliente: ya lo sabe la administración.
    const d = cuenta();
    await pedir(d, 'cobrado.es', no);
    await llega('cobrado.es', 5, 200);
    renovacionDominioTick(Date.now());
    expect([facturas(d.ws.id), listSubscriptions(d.ws.id).length]).toEqual([[], 1]);
    setBillingAutomation({ autoGenerate: false, autoIssue: false });
  });

  it('«No» con 31 a 45 días: se añade igual y la factura de ese año sale al momento, una sola vez', async () => {
    setBillingAutomation({ autoGenerate: true, autoIssue: true, emailOnIssue: false });
    const c = cuenta();
    await pedir(c, 'ajustado.es', no);
    falso.correos.length = 0;
    await llega('ajustado.es', 12, 22);
    expect(filas('ajustado.es')[0].estado).toBe('hecho');
    expect(falso.correos[0].paragraphs[2]).toContain('la de este año se emite ahora');
    renovacionDominioTick(Date.now());
    renovacionDominioTick(Date.now() + 5 * DAY);
    renovacionDominioTick(Date.now() + 60 * DAY);
    expect(facturas(c.ws.id)).toMatchObject([{ status: 'issued', subtotal_cents: 1200 }]);
    expect(JSON.parse(facturas(c.ws.id)[0].lines)[0].annualFee.dueAt).toBe(new Date(`${fecha(22)}T00:00:00`).getTime());
    // Con menos tiempo del que hace falta para cobrarlo y renovarlo, o sin margen al solicitarlo, una persona.
    for (const [dominio, hace, quedan] of [['agotado.es', 30, 5], ['tarde.es', 5, 20]] as const) {
      await pedir(c, dominio, no);
      falso.avisos.length = 0;
      await llega(dominio, hace, quedan);
      expect(filas(dominio)[0].estado).toBe('en_curso');
      expect(falso.avisos).toMatchObject([{ subject: `Traslado de dominio por revisar: ${dominio}` }]);
      dd.enCuenta.delete(dominio);
    }
    setBillingAutomation({ autoGenerate: false, autoIssue: false });
  });

  it('si ya pagó un año y el registrador no lo ha renovado, no se añade hasta renovarlo', async () => {
    const c = cuenta();
    const q = (await pedir(c, 'pagado.es', { ...sinFecha, caducaPronto: true })).json.traslado.presupuesto;
    negocioRun("UPDATE quotes SET status = 'accepted', paid_at = 1 WHERE id = ?", q);
    const anadir = () => app.inject({ method: 'POST', url: `/api/workspaces/${c.ws.id}/dominios-trasladados`, headers: admin, payload: { dominio: 'pagado.es' } });
    dd.enCuenta.set('pagado.es', { status: 'active', tsExpir: fecha(35) });
    expect((await anadir()).json().code).toBe('sin_renovar');
    dd.enCuenta.set('pagado.es', { status: 'active', tsExpir: fecha(400) });
    expect((await anadir()).statusCode).toBe(201);
  });

  it('tampoco si lo pagó con un presupuesto que no dice el dominio (correo y traslado): vale para uno solo', async () => {
    const c = cuenta();
    const anadir = async (dominio: string, quedan: number) => {
      dd.enCuenta.set(dominio, { status: 'active', tsExpir: fecha(quedan) });
      const r = await app.inject({ method: 'POST', url: `/api/workspaces/${c.ws.id}/dominios-trasladados`, headers: admin, payload: { dominio } });
      return r.statusCode === 201 ? 'añadido' : r.json().code;
    };
    // El que ya tenía no lo pagó ese presupuesto.
    expect(await anadir('primero.es', 200)).toBe('añadido');
    negocioRun('UPDATE registros_dominio SET created_at = created_at - 1000 WHERE dominio = ?', 'primero.es');
    const q = createQuote({ ...customerFromWorkspace(c.ws), title: 'Correo profesional', lines: [lineaTraslado(listProducts(false), 'es', true)], currency: 'EUR' }, 'Prueba');
    expect(await anadir('borrador.es', 200)).toBe('añadido');
    negocioRun("UPDATE quotes SET status = 'accepted', accepted_at = ? WHERE id = ?", Date.now() + 1, q.id);
    await new Promise((r) => setTimeout(r, 5));
    expect(await anadir('correo.es', 35)).toBe('sin_renovar');
    // Lo que se pide desde el Área se sabe si se ha pagado: no lo retiene el presupuesto de otro.
    await pedir(c, 'aparte.es', no);
    await llega('aparte.es', 5, 200);
    expect(filas('aparte.es')[0].estado).toBe('hecho');
    expect(await anadir('correo.es', 400)).toBe('añadido');
    expect(await anadir('segundo.es', 200)).toBe('añadido');
  });

  it('si lo añade una persona, el año renovado al trasladar se factura igual', async () => {
    setBillingAutomation({ autoGenerate: true, autoIssue: true, emailOnIssue: false });
    const c = cuenta();
    dd.coste = '6.95';
    await pedir(c, 'amano.es', no);
    dd.enCuenta.set('amano.es', { status: 'active', tsExpir: fecha(380) });
    expect((await app.inject({ method: 'POST', url: `/api/workspaces/${c.ws.id}/dominios-trasladados`, headers: admin, payload: { dominio: 'amano.es' } })).statusCode).toBe(201);
    renovacionDominioTick(Date.now());
    expect(facturas(c.ws.id)).toMatchObject([{ status: 'issued', subtotal_cents: 1200 }]);
    setBillingAutomation({ autoGenerate: false, autoIssue: false });
  });

  it('las condiciones dicen lo mismo, también si se guardaron con el límite anterior', () => {
    const { transferTerms, mailTransferTerms } = getQuoteSettings();
    setSetting('quotes', JSON.stringify({
      transferTerms: transferTerms.replace('Si caduca en 45 días o menos, se paga antes del traslado, con un año de renovación incluido.', 'Si caduca en 30 días o menos, se paga antes del traslado, que incluye un año de renovación.'),
      mailTransferTerms: mailTransferTerms.replace('45 días o menos', '30 días o menos'),
    }));
    expect(getQuoteSettings()).toMatchObject({ transferTerms, mailTransferTerms });
    expect(transferTerms).toContain('45 días o menos');
    expect(mailTransferTerms).toContain('al trasladarlo si caduca en 45 días o menos');
    setSetting('quotes', '{}');
  });
});

describe('con presupuesto', () => {
  it('.com: se envía con las condiciones de traslado y solo lo añade una persona', async () => {
    const c = cuenta();
    const r = await pedir(c, 'taller.com');
    expect(r.status, r.raw).toBe(201);
    expect(r.json.traslado.estado).toBe('por_aceptar');
    const q = getQuote(r.json.traslado.presupuesto)!;
    expect(q.status).toBe('sent');
    expect(JSON.stringify(q)).toMatch(/Traslado del dominio \.com, con un año de renovación/);
    expect(pedidos()).toHaveLength(0);
    // Pagarlo no demuestra que sea suyo: aunque el dominio llegue, no se le da.
    negocioRun("UPDATE quotes SET status = 'accepted', paid_at = 1 WHERE id = ?", q.id);
    dd.enCuenta.set('taller.com', { status: 'active', tsExpir: fecha(500) });
    await trasladosEntradaTick(Date.now(), true);
    expect(listSubscriptions(c.ws.id)).toHaveLength(0);
    expect((await llamar(c, 'GET')).json.traslados[0].estado).toBe('en_curso');
  });

  it('.es: sin contrato, con el interruptor apagado (0 €) o a punto de caducar (con su renovación)', async () => {
    const precio = async (c: any, dominio: string, o = {}) => {
      const r = await pedir(c, dominio, { codigo: undefined, ...o });
      expect(r.status, r.raw).toBe(201);
      return (getQuote(r.json.traslado.presupuesto) as any).totals?.net ?? JSON.stringify(negocioGet('SELECT lines FROM quotes WHERE id = ?', r.json.traslado.presupuesto));
    };
    expect(String(await precio(cuenta({ contrato: false }), 'sincontrato.es'))).toContain('unitCents\\":0');
    expect(String(await precio(cuenta(), 'pronto.es', { caduca: fecha(20) }))).toContain('unitCents\\":1200');
    savePortalSettings({ selfService: { domains: true, transfers: false } });
    expect(String(await precio(cuenta(), 'apagado.es'))).toContain('unitCents\\":0');
    expect(pedidos()).toHaveLength(0);
  });

  it('uno cancelado se puede volver a pedir', async () => {
    const c = cuenta();
    const a = (await pedir(c, 'otra.com')).json.traslado;
    expect((await pedir(c, 'otra.com')).json.code).toBe('transfer_exists');
    negocioRun("UPDATE quotes SET status = 'rejected' WHERE id = ?", a.presupuesto);
    expect((await llamar(c, 'GET')).json.traslados[0].estado).toBe('cancelado');
    expect((await pedir(c, 'otra.com')).status).toBe(201);
  });
});

describe('aislado', () => {
  it('un dominio que ya está en Nubimio no se le da a nadie, conste o no en Skyway', async () => {
    const c = cuenta();
    dd.enCuenta.set('nubimio.es', { status: 'active', tsExpir: fecha(300) });
    expect((await pedir(c, 'nubimio.es')).json.code).toBe('transfer_not_allowed');
    const b = cuenta();
    await pedir(b, 'deotra.es');
    expect((await pedir(c, 'deotra.es')).json.code).toBe('transfer_not_allowed');
    // Ni se nota: responde lo mismo que un dominio bloqueado en su proveedor.
    const deOtra = await pedir(c, 'deotra.es');
    dd.trasladable = false;
    expect((await pedir(c, 'bloqueado.es')).raw).toBe(deOtra.raw);
    expect(filas('nubimio.es')).toHaveLength(0);
    expect((await llamar(c, 'GET')).raw).not.toContain('deotra.es');
  });

  it('si otra cuenta también lo ha pedido, no se añade a ninguna sin una persona', async () => {
    const c = cuenta();
    const otra = cuenta({ contrato: false });
    await pedir(c, 'disputado.es');
    await pedir(otra, 'disputado.es', { codigo: undefined });
    dd.enCuenta.set('disputado.es', { status: 'active', tsExpir: fecha(200) });
    await trasladosEntradaTick(Date.now(), true);
    expect([...listSubscriptions(c.ws.id), ...listSubscriptions(otra.ws.id)]).toHaveLength(0);
    expect(falso.avisos.some((a) => a.subject.includes('disputado.es'))).toBe(true);
    // Mientras se mira, no se renueva a cargo de Nubimio.
    expect(dd.ordenes.some((o) => o.orden === 'domain/update' && o.params.renewalMode === 'manual')).toBe(true);
  });

  it('si lo que ha llegado no es lo que pidió esta cuenta, tampoco', async () => {
    const c = cuenta();
    await pedir(c, 'referencia.es');
    negocioRun("UPDATE traslados_entrada SET referencia = '99' WHERE dominio = 'referencia.es'");
    dd.enCuenta.set('referencia.es', { status: 'active', tsExpir: fecha(200) });
    await trasladosEntradaTick(Date.now(), true);
    expect(listSubscriptions(c.ws.id)).toHaveLength(0);
    expect(falso.avisos).toHaveLength(1);
  });

  it('sin la referencia del registrador no se sabe si es el suyo; el aviso sale una vez', async () => {
    const c = cuenta();
    await pedir(c, 'sinreferencia.es');
    negocioRun("UPDATE traslados_entrada SET referencia = NULL WHERE dominio = 'sinreferencia.es'");
    dd.enCuenta.set('sinreferencia.es', { status: 'active', tsExpir: fecha(200) });
    await trasladosEntradaTick(Date.now(), true);
    expect(listSubscriptions(c.ws.id)).toHaveLength(0);
    expect(falso.avisos).toHaveLength(1);
    fireWorkspaceAlert({ severity: 'info', workspaceId: c.ws.id, type: 'negocio', title: 'x', message: 'x', dedupeKey: falso.avisos[0].dedupeKey, quiet: true });
    await trasladosEntradaTick(Date.now(), true);
    expect(falso.avisos).toHaveLength(1);
  });

  it('uno que se fue y lo trae quien lo compró: entra en su cuenta con su cuota, y no vuelve a la anterior', async () => {
    const [a, b] = [cuenta(), cuenta()];
    const suya = async (c: typeof a) => {
      expect((await pedir(c, 'vendido.es')).status).toBe(201);
      dd.enCuenta.set('vendido.es', { status: 'active', tsExpir: fecha(200) });
      await trasladosEntradaTick(Date.now(), true);
    };
    await suya(a);
    const seVa = (dominio: string) => {
      dd.enCuenta.delete(dominio);
      const cuota = listSubscriptions(a.ws.id).find((s) => s.status === 'active')!.id;
      negocioRun("UPDATE workspace_subscriptions SET status = 'cancelled' WHERE id = ?", cuota);
      negocioRun('UPDATE registros_dominio SET trasladado_at = ?, fuera_desde = ?, cuota_terminada = ? WHERE dominio = ?', Date.now() - 1000, Date.now() - 1000, cuota, dominio);
    };
    seVa('vendido.es');
    // Pedido y todavía en camino: que el registrador ya responda no lo devuelve a la primera.
    expect((await pedir(b, 'vendido.es')).status).toBe(201);
    dd.enCuenta.set('vendido.es', { status: 'active', tsExpir: fecha(200) });
    falso.avisos.length = 0;
    await renovacionesDominioTick(Date.now() + DAY);
    expect(listSubscriptions(a.ws.id).filter((s) => s.status === 'active')).toHaveLength(0);
    expect(falso.avisos.map((x) => x.subject)).toEqual(['Dominio trasladado que vuelve a estar en Nubimio: vendido.es']);
    await trasladosEntradaTick(Date.now(), true);
    expect(negocioAll<any>("SELECT workspace_id, trasladado_at FROM registros_dominio WHERE dominio = 'vendido.es'")).toEqual([{ workspace_id: b.ws.id, trasladado_at: null }]);
    expect(listSubscriptions(b.ws.id).map((s) => s.status)).toEqual(['active']);
    // Y si vuelve a la misma cuenta que lo tuvo, también con cuota nueva y su correo.
    await pedir(a, 'vuelve.es');
    dd.enCuenta.set('vuelve.es', { status: 'active', tsExpir: fecha(200) });
    await trasladosEntradaTick(Date.now(), true);
    seVa('vuelve.es');
    falso.correos.length = 0;
    expect((await pedir(a, 'vuelve.es')).status).toBe(201);
    await trasladosEntradaTick(Date.now(), true);
    expect(filas('vuelve.es').map((f) => f.estado).sort()).toEqual(['en_curso', 'hecho']);
    dd.enCuenta.set('vuelve.es', { status: 'active', tsExpir: fecha(200) });
    await trasladosEntradaTick(Date.now(), true);
    expect(listSubscriptions(a.ws.id).filter((s) => s.status === 'active')).toHaveLength(1);
    // Ha llegado antes de saberse nada del código: las condiciones van en el primero y no se repiten.
    expect(falso.correos.map((m) => m.kind)).toEqual(['domain_transfer_waiting', 'domain_transferred_in']);
    expect(falso.correos.map((m) => /darte de baja.*versión 1\.0/.test(JSON.stringify(m)))).toEqual([true, false]);
  });

  it('si reaparece con otra referencia o con otra caducidad, lo decide una persona', async () => {
    for (const [dominio, cambio] of [['otraref.es', "referencia = '99'"], ['sinref.es', 'referencia = NULL'], ['otrafecha.es', `expira_at = expira_at + ${90 * DAY}`]]) {
      const c = cuenta();
      await pedir(c, dominio);
      dd.enCuenta.set(dominio, { status: 'active', tsExpir: fecha(200) });
      await trasladosEntradaTick(Date.now(), true);
      const ido = Date.now() + 1000;
      negocioRun(`UPDATE registros_dominio SET trasladado_at = ?, fuera_desde = ?, ${cambio} WHERE dominio = ?`, ido, ido, dominio);
      falso.avisos.length = 0;
      await renovacionesDominioTick(Date.now() + DAY);
      expect(negocioGet<any>('SELECT trasladado_at FROM registros_dominio WHERE dominio = ?', dominio).trasladado_at).toBe(ido);
      expect(falso.avisos.filter((x) => x.subject.includes(dominio))).toHaveLength(1);
    }
  });

  it('el presupuesto de una cuenta no impide que otra pida el mismo dominio', async () => {
    await pedir(cuenta(), 'comun.com');
    expect((await pedir(cuenta(), 'comun.com')).status).toBe(201);
  });
});

describe('lo que no se admite', () => {
  it('caducado, otra cuota, otra extensión, sin declararse titular, suspendida o con la gestión apagada', async () => {
    const c = cuenta();
    expect((await pedir(c, 'viejo.es', { caduca: fecha(-3) })).json.code).toBe('transfer_expired');
    expect((await pedir(c, 'caro.es', { cuotaCents: 1 })).json.code).toBe('transfer_price');
    expect((await pedir(c, 'casa.net')).json.code).toBe('transfer_domain');
    expect((await pedir(c, 'no.es', { titular: false })).json.code).toBe('validation');
    const s = cuenta();
    negocioRun("UPDATE workspaces SET status = 'suspended' WHERE id = ?", s.ws.id);
    expect((await pedir(s, 'susp.es')).status).toBe(409);
    savePortalSettings({ selfService: { domains: false, transfers: true } });
    expect((await pedir(cuenta(), 'off.es')).json.code).toBe('self_service_disabled');
    expect(dd.ordenes).toHaveLength(0);
  });
});

describe('la guía: preparar antes de solicitar', () => {
  it('comprueba el dominio, recuerda la empresa y se retira de la lista al solicitarlo', async () => {
    const c = cuenta();
    falso.ns = ['ns1023.ui-dns.org'];
    const r = await preparar(c, { dominio: 'Guiado.es' });
    expect(r.status, r.raw).toBe(200);
    expect(r.json.preparado).toMatchObject({ dominio: 'guiado.es', empresa: 'ionos', segura: false, caduca: null, bloqueado: false, modo: 'presupuesto', faltan: [] });
    // Con el DNS ya en Nubimio, se solicita con el código.
    falso.ns = CF;
    expect((await preparar(c, { dominio: 'guiado.es' })).json.preparado).toMatchObject({ empresa: null, modo: 'directo' });
    expect((await preparar(c, { dominio: 'guiado.es', empresa: 'ionos' })).json.preparado).toMatchObject({ empresa: 'ionos', segura: true, modo: 'directo' });
    // Lo que ha elegido no lo cambia otra comprobación.
    expect((await preparar(c, { dominio: 'guiado.es' })).json.preparado).toMatchObject({ empresa: 'ionos', segura: true });
    expect((await preparar(c, { dominio: 'guiado.es', empresa: 'otra' })).json.preparado).toMatchObject({ empresa: null, opciones: [], segura: true, dnsAparte: true });
    expect((await preparar(c, { dominio: 'guiado.es' })).json.preparado).toMatchObject({ empresa: null, segura: true });
    await preparar(c, { dominio: 'guiado.es', empresa: 'ionos' });
    expect((await llamar(c, 'GET')).json.preparados).toMatchObject([{ dominio: 'guiado.es', empresa: 'ionos' }]);
    expect((await llamar(cuenta(), 'GET')).json.preparados).toEqual([]);
    await pedir(c, 'guiado.es');
    const despues = (await llamar(c, 'GET')).json;
    expect(despues.preparados).toEqual([]);
    expect(despues.traslados).toMatchObject([{ dominio: 'guiado.es', estado: 'en_curso', empresa: 'ionos' }]);
    expect((await preparar(c, { dominio: 'guiado.es' })).json.code).toBe('transfer_exists');
  });

  it('dice qué falta en sus datos, y el código no se guarda en ningún paso', async () => {
    const c = cuenta({ datos: false });
    const r = await preparar(c, { dominio: 'sindatos.es' });
    expect(r.json.preparado).toMatchObject({ modo: 'directo', faltan: ['nif', 'telefono', 'domicilio'] });
    expect((await preparar(c, { dominio: 'sindatos.es', codigo: CODIGO })).status).toBe(400);
    expect(JSON.stringify(negocioAll('SELECT * FROM traslados_preparados'))).not.toContain(CODIGO);
  });

  it('un dominio que no se puede trasladar se dice en el primer paso', async () => {
    const c = cuenta();
    falso.ns = [];
    expect((await preparar(c, { dominio: 'noexiste.es' })).json.code).toBe('transfer_unregistered');
    falso.ns = null;
    expect((await preparar(c, { dominio: 'sinrespuesta.es' })).json.code).toBe('transfer_lookup_failed');
    dd.rdap = rdap({ caduca: -2 });
    expect((await preparar(c, { dominio: 'caducado.com' })).json.code).toBe('transfer_expired');
    dd.rdap = rdap({ alta: -10 });
    expect((await preparar(c, { dominio: 'reciente.com' })).json).toMatchObject({ code: 'transfer_recent', desde: fecha(50) });
    expect((await pedir(c, 'reciente.com')).json.code).toBe('transfer_recent');
    expect((await preparar(c, { dominio: 'negocio.net' })).json.code).toBe('transfer_domain');
    expect((await preparar(c, { dominio: 'negocio.es', empresa: 'inventada' })).status).toBe(400);
    expect((await llamar(c, 'GET')).json.preparados).toEqual([]);
  });

  it('uno que tiene otra cuenta no se revela: responde como cualquiera hasta solicitarlo', async () => {
    const a = cuenta();
    const b = cuenta();
    await pedir(a, 'deotra.es');
    dd.enCuenta.set('deotra.es', { status: 'active', tsExpir: fecha(200) });
    await trasladosEntradaTick(Date.now(), true);
    expect((await preparar(a, { dominio: 'deotra.es' })).json.code).toBe('transfer_already_here');
    expect((await preparar(b, { dominio: 'deotra.es' })).json.preparado).toMatchObject({ dominio: 'deotra.es', modo: 'directo' });
    expect((await pedir(b, 'deotra.es')).json.code).toBe('transfer_not_allowed');
  });

  it('.com: la empresa, el bloqueo y la caducidad los dice el registro, y no hace falta escribirla', async () => {
    const c = cuenta();
    expect((await preparar(c, { dominio: 'registro.com' })).json.preparado).toMatchObject({ empresa: 'godaddy', segura: true, caduca: fecha(200), bloqueado: true, modo: 'presupuesto' });
    const r = await pedir(c, 'registro.com', { caduca: undefined });
    expect(r.status, r.raw).toBe(201);
    expect((await pedir(c, 'sinfecha.es', { caduca: undefined })).json.code).toBe('transfer_expiry');
  });

  it('dejar de prepararlo solo quita el suyo; uno abandonado se elimina a los 60 días', async () => {
    const a = cuenta();
    const b = cuenta();
    await preparar(a, { dominio: 'dejado.es' });
    await preparar(b, { dominio: 'dejado.es' });
    expect((await preparar(a, { dominio: 'dejado.es' }, 'DELETE')).json).toEqual({ ok: true });
    expect((await preparar(a, { dominio: 'dejado.es' }, 'DELETE')).json).toEqual({ ok: false });
    expect((await llamar(b, 'GET')).json.preparados).toHaveLength(1);
    await trasladosEntradaTick(Date.now() + 61 * DAY, true);
    expect((await llamar(b, 'GET')).json.preparados).toEqual([]);
  });

  it('con la gestión de dominios desactivada no se comprueba nada', async () => {
    savePortalSettings({ selfService: { domains: false } });
    expect((await preparar(cuenta(), { dominio: 'apagado.es' })).json.code).toBe('self_service_disabled');
  });
});

describe('con el DNS en la empresa del dominio', () => {
  it('no se pide al momento: la web y el correo dejarían de funcionar. Una persona copia antes los registros', async () => {
    const c = cuenta();
    falso.ns = ['ns1023.ui-dns.org'];
    const r = await pedir(c, 'condns.es');
    expect(r.status, r.raw).toBe(201);
    expect(r.json.traslado.estado).toBe('por_aceptar');
    expect(pedidos()).toHaveLength(0);
    expect(getQuote(r.json.traslado.presupuesto)!.notes_internal).toContain('copia antes sus registros');
    falso.ns = CF;
    expect(getQuote((await pedir(c, 'aparte.com')).json.traslado.presupuesto)!.notes_internal).not.toContain('copia antes');
  });
});

describe('un dominio autorizado para una cuenta, con el general desactivado', () => {
  const autorizados = () => getPortalSettings().transferDomains.map((t) => t.dominio);
  async function autorizar(dominio: string, cuentaId: string, headers: Record<string, string> = admin) {
    const r = await app.inject({ method: 'PUT', url: '/api/portal-admin/transfer-domains', headers, payload: { dominio, cuenta: cuentaId } });
    return { status: r.statusCode, json: r.json() as any };
  }
  const quitar = async (dominio: string) => (await app.inject({ method: 'DELETE', url: `/api/portal-admin/transfer-domains/${dominio}`, headers: admin })).statusCode;
  beforeEach(() => void savePortalSettings({ selfService: { transfers: false } }));

  it('vale para ese dominio y una vez; si el registrador rechaza el código, se puede corregir', async () => {
    const c = cuenta();
    expect((await autorizar('Prueba.es', c.ws.id)).json.transferDomains).toEqual([{ dominio: 'prueba.es', cuenta: c.ws.id, nombre: c.ws.name }]);
    expect((await preparar(c, { dominio: 'prueba.es' })).json.preparado.modo).toBe('directo');
    expect((await preparar(c, { dominio: 'distinto.es' })).json.preparado.modo).toBe('presupuesto');
    dd.fallo = 'codigo';
    expect((await pedir(c, 'prueba.es')).json.code).toBe('transfer_rejected');
    expect(autorizados()).toEqual(['prueba.es']);
    dd.fallo = '';
    expect((await pedir(c, 'prueba.es')).json.traslado.estado).toBe('en_curso');
    expect(autorizados()).toEqual([]);
    expect((await pedir(c, 'distinto.es')).json.traslado.estado).toBe('por_aceptar');
    expect(pedidos()).toHaveLength(2);
  });

  it('otra cuenta recibe lo mismo que con un dominio sin autorizar, y no gasta la autorización', async () => {
    const c = cuenta();
    const otra = cuenta();
    await autorizar('prueba.es', c.ws.id);
    const sinNombre = (r: { status: number; raw: string }, dominio: string) => [r.status, r.raw.replaceAll(dominio, 'X').replace(/"(id|presupuesto|creado|solicitado|desde)":("[^"]*"|\d+)/g, '"$1":0')];
    expect(sinNombre(await preparar(otra, { dominio: 'prueba.es' }), 'prueba.es')).toEqual(sinNombre(await preparar(otra, { dominio: 'libre.es' }), 'libre.es'));
    expect(sinNombre(await pedir(otra, 'prueba.es'), 'prueba.es')).toEqual(sinNombre(await pedir(otra, 'libre.es'), 'libre.es'));
    expect(pedidos()).toHaveLength(0);
    expect(autorizados()).toEqual(['prueba.es']);
  });

  it('se gasta antes de llamar al registrador, y sin respuesta no vuelve', async () => {
    const c = cuenta();
    await autorizar('corte.es', c.ws.id);
    dd.antes = () => expect(autorizados()).toEqual([]);
    dd.fallo = 'red';
    expect((await pedir(c, 'corte.es')).json.traslado.estado).toBe('en_curso');
    expect(pedidos()).toHaveLength(1);
    expect(autorizados()).toEqual([]);
    expect((await autorizar('corte.es', c.ws.id)).json.code).toBe('transfer_exists');
  });

  it('se autoriza de uno en uno, a una cuenta con el contrato aceptado, y la actividad dice cuál', async () => {
    const c = cuenta();
    expect((await autorizar('otro.net', c.ws.id)).status).toBe(400);
    expect((await autorizar('prueba.es', 'ws_no_existe')).status).toBe(404);
    expect((await autorizar('prueba.es', cuenta({ contrato: false }).ws.id)).json.code).toBe('transfer_contract');
    expect((await autorizar('prueba.es', c.ws.id, { authorization: `Bearer ${clave}` })).status).toBe(401);
    // Con el resto de ajustes no: una pantalla abierta desde antes devolvería uno ya usado.
    const lista = await app.inject({ method: 'PUT', url: '/api/portal-admin/settings', headers: admin, payload: { transferDomains: ['prueba.es'] } });
    expect(lista.statusCode).toBe(400);
    expect(autorizados()).toEqual([]);
    expect((await autorizar('prueba.es', c.ws.id)).status).toBe(200);
    expect([await quitar('prueba.es'), await quitar('prueba.es')]).toEqual([200, 404]);
    expect(listAudit({ limit: 100 }).filter((a) => a.target_id === c.ws.id && a.action.startsWith('transfer_domain_')).map((a) => [a.action, a.detail]).sort()).toEqual([['transfer_domain_allowed', 'prueba.es'], ['transfer_domain_revoked', 'prueba.es']]);
  });

  it('una entrada antigua, sin cuenta, no autoriza a nadie', async () => {
    setSetting('portal', JSON.stringify({ ...getPortalSettings(), transferDomains: ['prueba.es'] }));
    expect(autorizados()).toEqual([]);
    expect((await preparar(cuenta(), { dominio: 'prueba.es' })).json.preparado.modo).toBe('presupuesto');
  });
});
