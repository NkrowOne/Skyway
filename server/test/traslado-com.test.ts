/**
 * Traslado automático de un .com (`trasladodns.ts` y `trasladocom.ts`): nada se cobra sin comprobar antes que se
 * puede trasladar, el código solo se envía con el pago y la autorización, y al terminar entra en su cuenta.
 * El registro y Cloudflare son una copia simulada de su API: aquí nunca se llama a la de verdad.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const DAY = 86_400_000;
const HORA = 3_600_000;
const CODIGO = 'Codigo-Muy$ecreto-1';
const NUESTROS = ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
const SUYOS = ['ns1.dinahosting.com', 'ns2.dinahosting.com'];

const falso = vi.hoisted(() => ({ correos: [] as any[], avisos: [] as any[], sinCorreo: false, ns: [] as string[] | null, nsDe: {} as Record<string, string[]>, dnssecEnMemoria: false, registros: [] as any[], ilegible: false, lecturas: 0 }));
vi.mock('../src/dnspropio', async (o) => {
  const real = await o<typeof import('../src/dnspropio')>();
  return {
    ...real,
    leerServidores: async (d: string) => falso.nsDe[d] ?? falso.ns,
    servidoresActuales: async (d: string) => falso.nsDe[d] ?? falso.ns ?? [],
    tieneDnssec: async () => falso.dnssecEnMemoria,
    leerRegistros: async () => {
      falso.lecturas += 1;
      if (falso.ilegible) throw new real.DnsPropioError('no contesta');
      return falso.registros;
    },
  };
});
vi.mock('../src/cloudflareconfig', async (o) => ({ ...(await o<object>()), tokenCloudflareGuardado: () => 'token-dns-de-pruebas-0123456789' }));
vi.mock('../src/brandmail', async (o) => ({
  ...(await o<object>()),
  canSendMail: () => true,
  sendBrandMail: async (m: any) => (falso.sinCorreo ? { ok: false, error: 'no sale' } : (falso.correos.push(m), { ok: true })),
  notifyAdmin: async (n: any) => (falso.avisos.push(n), true),
}));

import { buildApp } from '../src/app';
import { getPortalSettings, savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createProduct, createUser, createWorkspaceRow, initDb, listAudit, listSubscriptions, negocioAll, negocioGet, negocioRun, updateProduct, updateWorkspace } from '../src/db';
import { getDocumentosLegales, guardarDocumentoLegal, registrarAceptacionesLegales } from '../src/legal';
import { listarPendientes } from '../src/pendientes';
import { guardarAjustesRegistrador } from '../src/registrador';
import { trasladosEntradaTick } from '../src/trasladoentrada';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword } from '../src/util';

const fecha = (dias: number) => new Date(Date.now() + dias * DAY).toISOString().slice(0, 10);
const responder = (c: unknown, status = 200) => new Response(JSON.stringify(c), { status });
const bien = (result: unknown, status = 200) => responder({ success: true, errors: [], result }, status);

/** La copia simulada de Cloudflare. */
const cf = {
  zonas: new Map<string, { id: string; name: string; status: string; name_servers: string[]; registros: any[] }>(),
  comprobaciones: [] as any[],
  solicitudes: [] as any[],
  motivos: [] as string[],
  buenos: [CODIGO],
  precio: '8.57' as string | null,
  estado: null as object | null,
  registrado: null as object | null,
  fallo: '' as '' | 'red' | 'rechaza' | 'red-y-llega',
  caida: false,
  zonaRechazada: false,
};
let rdap: Record<string, unknown> = {};
const registro = (o: { alta?: number; caduca?: number; estados?: string[]; dnssec?: boolean; registrador?: string } = {}) => ({
  status: o.estados ?? ['active'],
  entities: [{ roles: ['registrar'], publicIds: [{ identifier: o.registrador ?? '1262' }] }],
  events: [{ eventAction: 'registration', eventDate: `${fecha(o.alta ?? -400)}T00:00:00Z` }, { eventAction: 'expiration', eventDate: `${fecha(o.caduca ?? 200)}T00:00:00Z` }],
  nameservers: (falso.ns ?? []).map((ldhName) => ({ ldhName })),
  secureDNS: { delegationSigned: o.dnssec ?? false },
});

async function fetchDoble(entrada: any, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(entrada?.url ?? entrada));
  const m = init.method ?? 'GET';
  const cuerpo = init.body ? JSON.parse(String(init.body)) : {};
  if (url.host === 'rdap.verisign.com') return responder(rdap);
  if (url.host === 'simple-api.dondominio.net') return responder({ success: false, errorCode: 2001, errorCodeMsg: 'Domain not found' });
  if (url.host !== 'api.cloudflare.com') throw new Error(`Petición inesperada: ${url.href}`);
  if (cf.caida) throw new TypeError('fetch failed');
  const ruta = url.pathname.replace('/client/v4', '');
  if (ruta === '/zones' && m === 'GET') return bien([...cf.zonas.values()].filter((z) => z.name === url.searchParams.get('name')).map(({ registros: _r, ...z }) => z));
  if (ruta === '/zones' && m === 'POST') {
    if (cf.zonaRechazada) return responder({ success: false, errors: [{ code: 1118, message: 'too many pending zones' }] }, 400);
    const z = { id: `zona-${cuerpo.name}`, name: cuerpo.name, status: 'pending', name_servers: NUESTROS, registros: [] };
    cf.zonas.set(z.id, z);
    return bien(z);
  }
  const zona = /^\/zones\/([^/]+)(\/.*)?$/.exec(ruta);
  if (zona) {
    const z = cf.zonas.get(zona[1]);
    if (!z) return responder({ success: false, errors: [{ code: 7003, message: 'not found' }] }, 404);
    if (zona[2] === '/activation_check') return bien({ id: z.id });
    if (zona[2] === '/dns_records') return responder({ success: true, result: z.registros, result_info: { page: 1, total_pages: 1 } });
    if (zona[2] === '/dns_records/batch') {
      const posts = (cuerpo.posts ?? []).map((r: any, i: number) => ({ id: `r${z.registros.length + i}`, content: '', ...r }));
      z.registros.push(...posts);
      return bien({ posts });
    }
    if (m === 'DELETE') cf.zonas.delete(z.id);
    return bien(z);
  }
  if (ruta.endsWith('/registrar/domain-transfer-check')) {
    const [d] = cuerpo.domains;
    cf.comprobaciones.push(d);
    const codigo = d.auth_code === undefined ? null : Buffer.from(d.auth_code, 'base64').toString('utf8');
    const motivos = [...cf.motivos, ...(codigo !== null && !cf.buenos.includes(codigo) ? ['invalid_auth_code'] : [])];
    return bien({ domains: { [d.domain_name]: { name: d.domain_name, transferable: motivos.length === 0, reasons: motivos.map((code) => ({ code, message: `No: ${codigo}` })), ...(motivos.length === 0 && cf.precio ? { pricing: { currency: 'USD', transfer_cost: cf.precio, renewal_cost: '8.57' } } : {}) } } });
  }
  if (ruta.endsWith('/transfer-in')) {
    if (cf.fallo === 'red') throw new TypeError('fetch failed');
    if (cf.fallo === 'rechaza') return responder({ success: false, errors: [{ code: 10001, message: `bad ${cuerpo.auth_code}` }] }, 400);
    cf.solicitudes.push({ ruta, ...cuerpo });
    cf.estado = { state: 'pending', completed: false };
    if (cf.fallo === 'red-y-llega') throw new TypeError('fetch failed');
    return bien({ state: 'pending' }, 202);
  }
  if (ruta.endsWith('/transfer-in-status')) return cf.estado ? bien(cf.estado) : responder({ success: false, errors: [{ code: 404, message: 'no' }] }, 404);
  if (/\/registrar\/registrations\/[^/]+$/.test(ruta)) return cf.registrado ? bien(cf.registrado) : responder({ success: false, errors: [{ message: 'not found' }] }, 404);
  throw new Error(`Petición inesperada a Cloudflare: ${m} ${ruta}`);
}

let app: FastifyInstance;
let clave = '';
let admin: Record<string, string> = {};
let n = 0;
type Cuenta = { ws: WorkspaceRow; duena: UserRow };

function cuenta(o: { datos?: boolean } = {}): Cuenta {
  n += 1;
  const ws = createWorkspaceRow(`Cuenta ${n}`, { billing_day: 1, billing_email: `cuenta${n}@cliente.test` });
  if (o.datos !== false) updateWorkspace(ws.id, { billing_tax_id: 'A11111119', billing_address: 'Calle Mayor 1, 28001 Madrid', contact_name: 'Ana Ruiz', contact_phone: '600000000', last_billed_period_end: Date.now() });
  registrarAceptacionesLegales(ws.id, Object.fromEntries(getDocumentosLegales().map((d) => [d.id, d])) as any, { via: 'client_link', ip: '', ua: '', nombre: 'Cliente', userId: null, quoteId: null });
  return { ws, duena: createUser(`duena${n}@cliente.test`, hashPassword('secreto123'), 'owner', ws.id) };
}
async function llamar(c: Cuenta, method: 'GET' | 'POST' | 'DELETE', ruta: string, payload?: object) {
  const r = await app.inject({ method, url: `/api/portal/accounts/${c.ws.id}/${ruta}`, headers: { authorization: `Bearer ${clave}`, 'x-portal-user': c.duena.id }, ...(payload ? { payload } : {}) });
  return { status: r.statusCode, json: r.json() as any, raw: r.body };
}
const preparar = (c: Cuenta, dominio: string) => llamar(c, 'POST', 'traslados/preparar', { dominio });
const servidores = (c: Cuenta, dominio: string) => llamar(c, 'POST', 'traslados/servidores', { dominio });
const solicitar = (c: Cuenta, dominio: string, o: object = {}) => llamar(c, 'POST', 'traslados', { dominio, cuotaCents: 2000, titular: true, guiado: true, ...o });
const escribir = (c: Cuenta, dominio: string, codigo = CODIGO) => llamar(c, 'POST', 'traslados/codigo', { dominio, codigo });
const suyo = async (c: Cuenta) => (await llamar(c, 'GET', 'traslados')).json.traslados[0];
const autorizar = (c: Cuenta, dominio: string) => app.inject({ method: 'PUT', url: '/api/portal-admin/transfer-domains', headers: admin, payload: { dominio, cuenta: c.ws.id } });
const fila = (dominio: string) => negocioGet<any>('SELECT * FROM traslados_entrada WHERE dominio = ?', dominio);
const dns = (dominio: string) => negocioGet<any>('SELECT * FROM traslados_dns WHERE dominio = ?', dominio);
const tipos = () => falso.correos.map((m) => m.kind).filter((k) => k.startsWith('domain_'));
const porHacer = async (c: Cuenta) => (await listarPendientes()).pendientes.filter((p) => p.tipo === 'traslado_dominio' && p.titulo.endsWith(c.ws.name)).map((p) => p.titulo);
const activar = (dominio: string) => {
  falso.ns = NUESTROS;
  rdap = registro();
  cf.zonas.get(`zona-${dominio}`)!.status = 'active';
};
const pagar = (id: string) => negocioRun("UPDATE quotes SET status = 'accepted', paid_at = 1 WHERE id = ?", id);
/** Cambia sus servidores, lo solicita y lo paga. */
async function pagado(c: Cuenta, dominio: string) {
  await preparar(c, dominio);
  await servidores(c, dominio);
  activar(dominio);
  await servidores(c, dominio);
  const r = await solicitar(c, dominio);
  expect(r.status, r.raw).toBe(201);
  pagar(r.json.traslado.presupuesto);
  return r.json.traslado;
}

beforeAll(async () => {
  initDb();
  vi.stubGlobal('fetch', vi.fn(fetchDoble));
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Emisor SL', taxId: 'B12345674', address: 'Calle Mayor 1', paymentTermsDays: 7 });
  for (const d of getDocumentosLegales()) guardarDocumentoLegal(d.id, { version: '1.0', url: `https://nubimio.test/${d.id}` });
  guardarAjustesRegistrador({ cloudflare: { accountId: '0123456789abcdef0123456789abcdef', token: 'TokenRegistradorCloudflare0123456789abcd' } });
  const p = createProduct({ name: 'Dominio .com', billing_model: 'subscription', interval: 'yearly', price_cents: 2000, tax_rate: 21, currency: 'EUR' });
  updateProduct(p.id, { provision: JSON.stringify({ kind: 'domain', extension: 'com' }) });
  createUser('admin@com.test', hashPassword('secreto123'), 'admin');
  app = buildApp();
  await app.ready();
  const so = { 'sec-fetch-site': 'same-origin' };
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: so, payload: { email: 'admin@com.test', password: 'secreto123' } });
  admin = { cookie: String([r.headers['set-cookie']].flat()[0]).split(';')[0], ...so };
  clave = ((await app.inject({ method: 'POST', url: '/api/portal-admin/keys', headers: admin, payload: { name: 'web' } })).json() as any).key;
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});
beforeEach(() => {
  for (const t of ['traslados_dns', 'traslados_preparados', 'traslados_entrada']) negocioRun(`DELETE FROM ${t}`);
  Object.assign(falso, { correos: [], avisos: [], sinCorreo: false, ns: SUYOS, nsDe: {}, dnssecEnMemoria: false, ilegible: false, lecturas: 0, registros: [{ tipo: 'A', nombre: 'x.com', valor: '192.0.2.10' }, { tipo: 'MX', nombre: 'x.com', valor: 'mx.dinahosting.com', prioridad: 10 }] });
  Object.assign(cf, { zonas: new Map(), comprobaciones: [], solicitudes: [], motivos: [], buenos: [CODIGO], precio: '8.57', estado: null, registrado: null, fallo: '', caida: false, zonaRechazada: false });
  rdap = registro();
  savePortalSettings({ publicUrl: 'https://nubimio.test', selfService: { domains: true, transfers: false, transfersCom: false }, transferDomains: [] });
});

describe('el recorrido completo', () => {
  it('prepara el DNS, comprueba, cobra, solicita el código, traslada y lo añade a su cuenta', async () => {
    const c = cuenta();
    const d = 'recorrido.com';
    expect((await preparar(c, d)).json.preparado).toMatchObject({ empresa: 'dinahosting', modo: 'presupuesto', bloqueado: false, faltan: [], com: { dnssec: null, nameServers: [], cambio: 'pendiente' } });
    // Escribir el dominio no crea nada en Cloudflare: la zona nace cuando sigue adelante.
    expect(cf.zonas.size).toBe(0);
    const p = (await servidores(c, d)).json.preparado.com;
    expect(p).toMatchObject({ nameServers: NUESTROS, cambio: 'pendiente', copiados: [{ tipo: 'A', valor: '192.0.2.10' }, { tipo: 'MX', prioridad: 10 }] });
    expect(cf.zonas.get(`zona-${d}`)!.registros).toHaveLength(2);
    expect((await solicitar(c, d)).json.code).toBe('transfer_dns_pending');

    // Los ha cambiado, y Cloudflare todavía no ha dado la zona por activa.
    falso.ns = NUESTROS;
    expect((await servidores(c, d)).json.preparado.com.cambio).toBe('visto');
    activar(d);
    expect((await servidores(c, d)).json.preparado.com.cambio).toBe('activo');

    const r = await solicitar(c, d);
    expect(r.status, r.raw).toBe(201);
    expect(r.json.traslado).toMatchObject({ estado: 'por_aceptar', com: { paso: 'presupuesto', rechazado: null } });
    // Cloudflare lo ha confirmado antes, sin el código, y no se ha solicitado nada.
    expect(cf.comprobaciones).toEqual([{ domain_name: d }]);
    expect(cf.solicitudes).toEqual([]);
    expect(falso.avisos.map((a) => a.subject)).toEqual([`Autoriza el traslado de un .com: ${d}`]);
    expect((await escribir(c, d)).json.code).toBe('transfer_unpaid');

    pagar(r.json.traslado.presupuesto);
    await trasladosEntradaTick(Date.now(), true);
    expect((await suyo(c)).com.paso).toBe('revision');
    expect((await escribir(c, d)).json.code).toBe('transfer_review');
    expect(tipos()).toEqual([]);
    expect(await porHacer(c)).toEqual([expect.stringContaining(`Traslado por autorizar: ${d}`)]);

    expect((await autorizar(c, d)).statusCode).toBe(200);
    await trasladosEntradaTick(Date.now(), true);
    await trasladosEntradaTick(Date.now(), true);
    expect(tipos()).toEqual(['domain_transfer_code_needed']);
    expect(falso.correos.at(-1).action.url).toBe(`https://nubimio.test/clientes/dominios/traer?dominio=${d}&paso=continuar`);
    expect((await suyo(c)).com).toEqual({ paso: 'codigo', rechazado: null });
    expect(await porHacer(c)).toEqual([]);

    const t = await escribir(c, d);
    expect(t.status, t.raw).toBe(200);
    expect(t.json.traslado).toMatchObject({ estado: 'en_curso', codigo: null, com: { paso: 'solicitado', rechazado: null } });
    expect(cf.solicitudes).toEqual([{
      ruta: `/accounts/0123456789abcdef0123456789abcdef/registrar/registrations/${d}/transfer-in`,
      auth_code: Buffer.from(CODIGO).toString('base64'), auto_renew: false, privacy_mode: 'redaction',
      contacts: { registrant: { email: c.duena.email, phone: '+34.600000000', postal_info: { name: 'Ana Ruiz', organization: c.ws.name, address: { street: 'Calle Mayor 1', city: 'Madrid', state: expect.any(String), postal_code: '28001', country_code: 'ES' } } } },
    }]);
    expect(tipos()).toEqual(['domain_transfer_code_needed', 'domain_transfer_waiting']);
    expect((await escribir(c, d)).json.code).toBe('transfer_code_sent');

    // Terminado en Cloudflare, pero el dominio todavía no consta activo: se espera.
    cf.estado = { state: 'succeeded', completed: true };
    await trasladosEntradaTick(Date.now() + HORA, true);
    expect(fila(d).estado).toBe('en_curso');
    cf.registrado = { domain_name: d, status: 'active', expires_at: `${fecha(565)}T00:00:00Z` };
    await trasladosEntradaTick(Date.now() + 2 * HORA, true);
    expect(fila(d).estado).toBe('hecho');
    expect(listSubscriptions(c.ws.id)).toMatchObject([{ unit_cents: 2000, interval: 'yearly', started_at: Date.parse(fecha(565)) }]);
    expect(negocioGet('SELECT registrador, zona_id, estado FROM registros_dominio WHERE dominio = ?', d)).toEqual({ registrador: 'cloudflare', zona_id: `zona-${d}`, estado: 'hecho' });
    expect([dns(d), getPortalSettings().transferDomains]).toEqual([undefined, []]);
    expect(tipos()).toEqual(['domain_transfer_code_needed', 'domain_transfer_waiting', 'domain_transferred_in']);
    // Ni el código ni lo que Cloudflare repite de él.
    const todo = JSON.stringify([negocioAll('SELECT * FROM traslados_entrada'), listAudit({ limit: 200 }), falso.correos, falso.avisos, t.json]);
    for (const x of [CODIGO, Buffer.from(CODIGO).toString('base64')]) expect(todo).not.toContain(x);
  });

  it('con el traslado automático de los .com activado no espera a nadie', async () => {
    savePortalSettings({ selfService: { transfersCom: true } });
    const c = cuenta();
    await pagado(c, 'general.com');
    expect(falso.avisos).toEqual([]);
    await trasladosEntradaTick(Date.now(), true);
    expect(tipos()).toEqual(['domain_transfer_code_needed']);
  });

  it('recién pagado, el correo sale en la pasada corta', async () => {
    savePortalSettings({ selfService: { transfersCom: true } });
    const ahora = Date.now() + 100 * DAY;
    await trasladosEntradaTick(ahora, true);
    await pagado(cuenta(), 'corta.com');
    await trasladosEntradaTick(ahora + 3 * 60_000);
    expect(tipos()).toEqual(['domain_transfer_code_needed']);
  });
});

describe('antes de cobrar', () => {
  const listo = async (d: string, o: { datos?: boolean } = {}) => {
    const c = cuenta(o);
    falso.ns = SUYOS;
    await preparar(c, d);
    await servidores(c, d);
    activar(d);
    await servidores(c, d);
    return c;
  };
  const presupuestos = (c: Cuenta) => negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM quotes WHERE workspace_id = ?', c.ws.id)!.n;

  it.each([
    ['menos de 60 días desde el registro', { alta: -20 }, 'transfer_recent', 40],
    ['caducado y en rescate, aunque muestre otra fecha', { estados: ['redemption period'] }, 'transfer_expired', null],
    ['por eliminar', { estados: ['pending delete'] }, 'transfer_expired', null],
    ['a punto de caducar', { caduca: 10 }, 'transfer_expiring', null],
    ['retenido por el registro', { estados: ['server transfer prohibited'] }, 'transfer_not_allowed', null],
    ['ya en otro traslado', { estados: ['pending transfer'] }, 'transfer_not_allowed', null],
  ])('%s: lo dice al escribirlo y al solicitarlo', async (_n, o, code, desde) => {
    const c = await listo('antes.com');
    rdap = registro(o);
    const r = await preparar(c, 'antes.com');
    expect(r.json).toMatchObject({ code, ...(desde === null ? {} : { desde: fecha(desde) }) });
    expect((await solicitar(c, 'antes.com')).json.code).toBe(code);
    expect(presupuestos(c)).toBe(0);
  });

  it('recién renovado al caducar: dice desde cuándo no pierde ese año', async () => {
    rdap = registro({ caduca: 355, estados: ['auto renew period'] });
    const r = await preparar(cuenta(), 'renovado.com');
    expect(r.json.code).toBe('transfer_renewed');
    const caducaba = new Date(`${fecha(355)}T00:00:00Z`);
    caducaba.setUTCFullYear(caducaba.getUTCFullYear() - 1);
    expect(r.json.desde).toBe(new Date(caducaba.getTime() + 45 * DAY).toISOString().slice(0, 10));
  });

  it('bloqueado: se prepara el DNS y no se cobra hasta que lo desbloquea', async () => {
    const c = await listo('bloqueado.com');
    rdap = registro({ estados: ['client transfer prohibited'] });
    expect((await servidores(c, 'bloqueado.com')).json.preparado).toMatchObject({ bloqueado: true, com: { cambio: 'activo' } });
    expect((await solicitar(c, 'bloqueado.com')).json.code).toBe('transfer_locked');
    rdap = registro();
    expect((await solicitar(c, 'bloqueado.com')).status).toBe(201);
  });

  it('con DNSSEC no se le dan los servidores, ni mientras siga en la memoria de los demás', async () => {
    const c = cuenta();
    rdap = registro({ dnssec: true });
    expect((await preparar(c, 'firmado.com')).json.preparado.com.dnssec).toBe('activo');
    expect((await servidores(c, 'firmado.com')).json.preparado.com).toMatchObject({ dnssec: 'activo', nameServers: [] });
    rdap = registro();
    falso.dnssecEnMemoria = true;
    expect((await servidores(c, 'firmado.com')).json.preparado.com).toMatchObject({ dnssec: 'quitando', nameServers: [] });
    expect(cf.zonas.size).toBe(0);
    falso.dnssecEnMemoria = false;
    expect((await servidores(c, 'firmado.com')).json.preparado.com).toMatchObject({ dnssec: null, nameServers: NUESTROS });
  });

  it('cuando DNSSEC deja de verse y él ya no está, se le escribe para que siga, una vez', async () => {
    const c = cuenta();
    rdap = registro({ dnssec: true });
    await preparar(c, 'espera.com');
    await servidores(c, 'espera.com');
    rdap = registro();
    await trasladosEntradaTick(Date.now(), true);
    expect([tipos(), JSON.parse(dns('espera.com').servidores).nameServers]).toEqual([[], NUESTROS]);
    falso.sinCorreo = true;
    await trasladosEntradaTick(Date.now() + HORA, true);
    falso.sinCorreo = false;
    await trasladosEntradaTick(Date.now() + 2 * HORA, true);
    await trasladosEntradaTick(Date.now() + 3 * HORA, true);
    expect(tipos()).toEqual(['domain_transfer_ready']);
    expect(falso.correos.at(-1).subject).toBe('Ya puedes cambiar los servidores DNS de espera.com');
  });

  it.each([
    ['domain_locked', 'transfer_locked'],
    ['dnssec_enabled', 'transfer_dnssec'],
    ['zone_status_invalid', 'transfer_dns_pending'],
    ['domain_outside_transfer_window', 'transfer_recent'],
    ['domain_premium', 'transfer_not_allowed'],
  ])('si Cloudflare contesta %s, no se cobra', async (motivo, code) => {
    const c = await listo('motivo.com');
    cf.motivos = [motivo];
    expect((await solicitar(c, 'motivo.com')).json.code).toBe(code);
    expect(presupuestos(c)).toBe(0);
  });

  it.each([['más caro que el máximo por dominio', '19.90'], ['sin precio', null]])('%s: no se cobra y lo mira una persona', async (_n, precio) => {
    const c = await listo('caro.com');
    cf.precio = precio;
    expect((await solicitar(c, 'caro.com')).json.code).toBe('transfer_not_available');
    expect([presupuestos(c), falso.avisos.length]).toEqual([0, 1]);
    // Desde ahí, el presupuesto de siempre, que traslada una persona.
    expect((await llamar(c, 'GET', 'traslados')).json.preparados[0].com).toBeNull();
    const r = await solicitar(c, 'caro.com', { guiado: undefined });
    expect([r.status, r.json.traslado.com]).toEqual([201, null]);
  });

  it('sin los datos del titular o sin respuesta de Cloudflare, tampoco', async () => {
    const c = await listo('incompleto.com', { datos: false });
    expect((await llamar(c, 'GET', 'traslados')).json.preparados[0].faltan).toEqual(['nif', 'telefono', 'domicilio']);
    expect((await solicitar(c, 'incompleto.com')).json.code).toBe('transfer_holder_data');
    const otra = await listo('caida.com');
    cf.caida = true;
    expect((await solicitar(otra, 'caida.com')).json.code).toBe('transfer_unavailable');
    expect([presupuestos(c), presupuestos(otra)]).toEqual([0, 0]);
  });

  it('una web anterior, que no lo conoce, sigue con el presupuesto que traslada una persona', async () => {
    const c = cuenta();
    await preparar(c, 'antigua.com');
    const r = await solicitar(c, 'antigua.com', { guiado: undefined });
    expect([r.status, r.json.traslado.com, fila('antigua.com').via, cf.zonas.size]).toEqual([201, null, null, 0]);
    pagar(r.json.traslado.presupuesto);
    await trasladosEntradaTick(Date.now(), true);
    expect(tipos()).toEqual([]);
    expect(await porHacer(c)).toEqual([expect.stringMatching(/^Traslado de dominio por hacer/)]);
    expect((await escribir(c, 'antigua.com')).json.code).toBe('transfer_not_found');
  });
});

describe('sus servidores DNS', () => {
  it('no se le dan si no se han podido copiar todos sus registros', async () => {
    const c = cuenta();
    await preparar(c, 'ilegible.com');
    falso.ilegible = true;
    expect((await servidores(c, 'ilegible.com')).json.code).toBe('transfer_dns_failed');
    expect((await llamar(c, 'GET', 'traslados')).json.preparados[0].com.nameServers).toEqual([]);
    falso.ilegible = false;
    expect((await servidores(c, 'ilegible.com')).json.preparado.com.nameServers).toEqual(NUESTROS);
  });

  it.each([
    ['con el DNS en otra cuenta de Cloudflare', () => void (falso.ns = ['x.ns.cloudflare.com', 'y.ns.cloudflare.com']), 0],
    ['con una zona que no es suya', () => void cf.zonas.set('ajena', { id: 'ajena', name: 'ajeno.com', status: 'pending', name_servers: NUESTROS, registros: [] }), 1],
    ['si Cloudflare rechaza la zona', () => void (cf.zonaRechazada = true), 1],
    ['si lo tiene otra cuenta', () => void negocioRun("INSERT INTO traslados_dns (id, workspace_id, dominio, zona_id, created_at, updated_at) VALUES ('tdn_otra', ?, 'ajeno.com', 'z', 1, 1)", cuenta().ws.id), 1],
  ])('%s, lo hace una persona sin decirle por qué', async (_n, antes, avisos) => {
    const c = cuenta();
    await preparar(c, 'ajeno.com');
    antes();
    const r = await servidores(c, 'ajeno.com');
    expect([r.status, r.json.preparado.com, r.json.preparado.modo]).toEqual([200, null, 'presupuesto']);
    expect(falso.avisos).toHaveLength(avisos);
    expect(cf.zonas.get('ajena')?.registros ?? []).toEqual([]);
    expect((await solicitar(c, 'ajeno.com')).json.code).toBe('transfer_not_prepared');
  });

  it('en Wix no se pueden cambiar: ni se ofrece', async () => {
    rdap = registro({ registrador: '3817' });
    expect((await preparar(cuenta(), 'wix.com')).json.preparado.com).toBeNull();
  });

  it('dos pulsaciones no crean dos zonas ni copian dos veces', async () => {
    const c = cuenta();
    await preparar(c, 'doble.com');
    const [a, b] = await Promise.all([servidores(c, 'doble.com'), servidores(c, 'doble.com')]);
    expect([a.json.preparado.com.nameServers, b.json.preparado.com.nameServers]).toEqual([NUESTROS, NUESTROS]);
    expect([cf.zonas.size, falso.lecturas]).toEqual([1, 1]);
  });

  it('si lo deja a medias, se le escribe cuando ya puede continuar, una vez', async () => {
    const c = cuenta();
    await preparar(c, 'medias.com');
    await servidores(c, 'medias.com');
    activar('medias.com');
    await trasladosEntradaTick(Date.now(), true);
    expect([dns('medias.com').activa_at !== null, tipos()]).toEqual([true, []]);
    await trasladosEntradaTick(Date.now() + 2 * HORA, true);
    await trasladosEntradaTick(Date.now() + 3 * HORA, true);
    expect(tipos()).toEqual(['domain_transfer_ready']);
  });

  it('mientras llega, el cliente administra sus registros', async () => {
    const c = cuenta();
    await preparar(c, 'registros.com');
    await servidores(c, 'registros.com');
    const lista = async () => (await llamar(c, 'GET', 'dominios')).json.dominios.map((d: any) => [d.dominio, d.externo]);
    expect(await lista()).toEqual([]);
    activar('registros.com');
    await servidores(c, 'registros.com');
    expect(await lista()).toEqual([['registros.com', true]]);
    const { id } = (await llamar(c, 'GET', 'dominios')).json.dominios[0];
    expect((await llamar(cuenta(), 'GET', `dominios/${id}/dns`)).status).toBe(404);
  });

  it('sin cambiarlos en 30 días se retiran, con aviso una semana antes; si ya los ha cambiado, nunca', async () => {
    const c = cuenta();
    for (const d of ['olvidado.com', 'cambiado.com']) {
      await preparar(c, d);
      await servidores(c, d);
    }
    const ir = async (dias: number) => {
      negocioRun('UPDATE traslados_preparados SET updated_at = ?', Date.now() + dias * DAY);
      await trasladosEntradaTick(Date.now() + dias * DAY, true);
    };
    await ir(20);
    expect(tipos()).toEqual([]);
    await ir(24);
    expect(tipos()).toEqual(['domain_transfer_dns_deadline', 'domain_transfer_dns_deadline']);
    await ir(29);
    expect(cf.zonas.size).toBe(2);
    falso.nsDe['cambiado.com'] = NUESTROS;
    await ir(32);
    expect([...cf.zonas.keys()]).toEqual(['zona-cambiado.com']);
    expect([dns('olvidado.com'), tipos().at(-1)]).toEqual([undefined, 'domain_transfer_dns_removed']);
  });

  it('al descartarlo se va la zona que nadie usa, y nunca la que ya da servicio', async () => {
    const c = cuenta();
    for (const d of ['fuera.com', 'dentro.com']) {
      await preparar(c, d);
      await servidores(c, d);
    }
    await llamar(c, 'DELETE', 'traslados/preparar', { dominio: 'fuera.com' });
    await vi.waitFor(() => expect([...cf.zonas.keys()]).toEqual(['zona-dentro.com']));
    activar('dentro.com');
    await servidores(c, 'dentro.com');
    await llamar(c, 'DELETE', 'traslados/preparar', { dominio: 'dentro.com' });
    await new Promise((r) => setTimeout(r, 20));
    expect([cf.zonas.size, dns('dentro.com').activa_at !== null]).toEqual([1, true]);
  });
});

describe('el código y lo que contesta Cloudflare', () => {
  const conPago = async (d: string) => {
    const c = cuenta();
    await pagado(c, d);
    await autorizar(c, d);
    await trasladosEntradaTick(Date.now(), true);
    falso.correos.length = 0;
    falso.avisos.length = 0;
    return c;
  };

  it('un código malo se sabe al momento, no solicita nada y se puede corregir', async () => {
    const c = await conPago('codigo.com');
    const r = await escribir(c, 'codigo.com', 'Otro-codigo-malo');
    expect([r.status, r.json.code]).toEqual([409, 'transfer_code_invalid']);
    expect(r.raw).not.toContain('Otro-codigo-malo');
    expect(cf.solicitudes).toEqual([]);
    expect((await suyo(c)).com).toEqual({ paso: 'codigo', rechazado: null });
    expect((await escribir(c, 'codigo.com')).status).toBe(200);
    expect(tipos()).toEqual(['domain_transfer_waiting']);
  });

  it('si ha vuelto a bloquearlo o ha cambiado los servidores, lo dice y no se solicita', async () => {
    const c = await conPago('cambia.com');
    rdap = registro({ estados: ['client transfer prohibited'] });
    expect((await escribir(c, 'cambia.com')).json.code).toBe('transfer_locked');
    rdap = registro();
    cf.motivos = ['zone_status_invalid'];
    expect((await escribir(c, 'cambia.com')).json.code).toBe('transfer_dns_pending');
    expect(cf.solicitudes).toEqual([]);
  });

  it('dos pulsaciones no solicitan dos traslados', async () => {
    const c = await conPago('pulsa.com');
    const r = await Promise.all([escribir(c, 'pulsa.com'), escribir(c, 'pulsa.com')]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(cf.solicitudes).toHaveLength(1);
  });

  it('si Cloudflare rechaza la solicitud con el código bueno, lo mira una persona y el cliente no pierde el turno', async () => {
    const c = await conPago('rechaza.com');
    cf.fallo = 'rechaza';
    const r = await escribir(c, 'rechaza.com');
    expect(r.json.code).toBe('transfer_review');
    expect(falso.avisos).toHaveLength(1);
    expect(JSON.stringify([falso.avisos, listAudit({ limit: 50 }), r.raw])).not.toContain(Buffer.from(CODIGO).toString('base64'));
    cf.fallo = '';
    expect((await escribir(c, 'rechaza.com')).status).toBe(200);
  });

  it('sin respuesta al solicitarlo, no se repite: se pregunta por él', async () => {
    const c = await conPago('corte.com');
    cf.fallo = 'red-y-llega';
    expect((await escribir(c, 'corte.com')).json.traslado.com.paso).toBe('solicitado');
    cf.fallo = '';
    await trasladosEntradaTick(Date.now(), true);
    expect([cf.solicitudes.length, fila('corte.com').confirmado, tipos()]).toEqual([1, 1, ['domain_transfer_waiting']]);
  });

  it('si no llegó a solicitarse, escribe el código otra vez, sin otro pago', async () => {
    const c = await conPago('perdido.com');
    cf.fallo = 'red';
    await escribir(c, 'perdido.com');
    cf.fallo = '';
    await trasladosEntradaTick(Date.now(), true);
    expect(tipos()).toEqual([]);
    await trasladosEntradaTick(Date.now() + 11 * 60_000, true);
    expect(tipos()).toEqual(['domain_transfer_code_rejected']);
    expect((await suyo(c)).com).toEqual({ paso: 'codigo', rechazado: 'codigo' });
    expect((await escribir(c, 'perdido.com')).status).toBe(200);
    expect(cf.solicitudes).toHaveLength(1);
  });

  it('si tiene que confirmarlo en un correo, se le dice una vez; aprobado, no se le vuelve a escribir', async () => {
    const c = await conPago('confirma.com');
    await escribir(c, 'confirma.com');
    cf.estado = { state: 'action_required', context: { transfer_status: 'awaiting_foa', foa_required: true } };
    await trasladosEntradaTick(Date.now(), true);
    await trasladosEntradaTick(Date.now() + HORA, true);
    expect((await suyo(c)).com.paso).toBe('aceptar');
    cf.estado = { state: 'blocked', context: { transfer_status: 'awaiting_approval' } };
    await trasladosEntradaTick(Date.now() + 2 * HORA, true);
    expect((await suyo(c)).com.paso).toBe('solicitado');
    expect(tipos()).toEqual(['domain_transfer_waiting', 'domain_transfer_requested']);
  });

  it('rechazado por su empresa: permanece allí, no paga de nuevo y se avisa a la administración', async () => {
    const c = await conPago('negado.com');
    await escribir(c, 'negado.com');
    cf.estado = { state: 'failed', completed: true, error: { code: 'transfer_rejected', message: `no ${CODIGO}` } };
    await trasladosEntradaTick(Date.now() + HORA, true);
    await trasladosEntradaTick(Date.now() + 2 * HORA, true);
    expect((await suyo(c)).com).toEqual({ paso: 'codigo', rechazado: 'traslado' });
    expect(tipos()).toEqual(['domain_transfer_waiting', 'domain_transfer_code_rejected']);
    expect(JSON.stringify(falso.correos.at(-1))).toContain('No es necesario pagar de nuevo');
    expect(falso.avisos).toHaveLength(1);
    expect(JSON.stringify([falso.avisos, falso.correos])).not.toContain(CODIGO);
    // El nuevo no lo confunde el fallo del anterior.
    await escribir(c, 'negado.com');
    expect((await suyo(c)).com).toEqual({ paso: 'solicitado', rechazado: null });
    expect(cf.solicitudes).toHaveLength(2);
    expect(negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM quotes WHERE workspace_id = ?', c.ws.id)!.n).toBe(1);
  });

  it('si Cloudflare no contesta no cambia nada, y a los 15 días lo mira una persona', async () => {
    const c = await conPago('lento.com');
    await escribir(c, 'lento.com');
    cf.caida = true;
    await trasladosEntradaTick(Date.now() + DAY, true);
    expect([(await suyo(c)).com.paso, falso.avisos.length]).toEqual(['solicitado', 0]);
    await trasladosEntradaTick(Date.now() + 16 * DAY, true);
    expect([fila('lento.com').estado, falso.avisos.length]).toEqual(['en_curso', 1]);
  });

  it('lo termina una persona a mano: se da por hecho y no se le cobra otra vez', async () => {
    const c = await conPago('mano.com');
    await escribir(c, 'mano.com');
    cf.registrado = { domain_name: 'mano.com', status: 'active', expires_at: `${fecha(565)}T00:00:00Z` };
    const r = await app.inject({ method: 'POST', url: `/api/workspaces/${c.ws.id}/dominios-trasladados`, headers: admin, payload: { dominio: 'mano.com' } });
    expect(r.statusCode, r.body).toBe(201);
    await trasladosEntradaTick(Date.now(), true);
    expect([fila('mano.com').estado, dns('mano.com'), listSubscriptions(c.ws.id).length]).toEqual(['hecho', undefined, 1]);
    expect(negocioGet('SELECT zona_id FROM registros_dominio WHERE dominio = ?', 'mano.com')).toEqual({ zona_id: 'zona-mano.com' });
  });
});
