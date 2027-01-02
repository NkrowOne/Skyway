/**
 * El circuito completo de un cliente, de principio a fin y con las rutas de
 * verdad: oportunidad → presupuesto → aceptación → cobro con tarjeta → alta
 * (aviso legal, dominio, web y buzón) → un año de servicio → factura y
 * renovación del dominio → cuota anual de la web.
 *
 * Cada pieza tiene ya sus pruebas; esta comprueba las uniones: que lo que deja
 * un paso es lo que necesita el siguiente. Por eso no prepara filas a mano entre
 * un paso y otro, y solo se sustituye lo que está fuera de Skyway: Stripe,
 * Dondominio, Cloudflare, Mailway, el DNS, el correo saliente y Docker. El
 * reloj avanza día a día y en cada uno pasan las tareas del planificador.
 *
 * Los pasos dependen unos de otros: si falla uno, el primero en rojo es el
 * eslabón roto. Los demás fallan por arrastre.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ enviados: [] as { to: string; subject: string; html: string; text: string }[] }));
// El DNS simulado ya apunta aquí: la web contesta.
vi.mock('../src/sondaweb', () => ({ webResponde: async () => true }));

vi.mock('../src/mailer', async (original) => ({
  ...(await original<typeof import('../src/mailer')>()),
  sendMail: async (_cfg: unknown, msg: never) => {
    smtp.enviados.push(msg);
  },
}));

const docker = vi.hoisted(() => ({ desplegados: [] as string[], borrados: [] as string[] }));
vi.mock('../src/docker/client', async (original) => ({
  ...(await original<typeof import('../src/docker/client')>()),
  dockerAvailable: async () => true,
}));
vi.mock('../src/deploy/deployer', async (original) => ({
  ...(await original<typeof import('../src/deploy/deployer')>()),
  triggerDeploy: (serviceId: string) => {
    docker.desplegados.push(serviceId);
    return { id: `dep_${docker.desplegados.length}`, service_id: serviceId };
  },
}));
vi.mock('../src/purge', async (original) => ({
  ...(await original<typeof import('../src/purge')>()),
  purgeService: async (_p: unknown, s: { id: string; slug: string }) => {
    docker.borrados.push(s.slug);
    (await import('../src/db')).deleteService(s.id);
    return { volumes: [], images: 0, backups: 0, warnings: [] };
  },
}));

import { guardarSecreto } from '../src/ajustessecretos';
import { altasTick, listAltas } from '../src/altaweb';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { billingAutomationTick } from '../src/billingauto';
import { savePortalSettings } from '../src/brandmail';
import { hashCaptacion } from '../src/captacionauth';
import { cierreCaptacionTick } from '../src/captacioncircuito';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import {
  closeDb,
  createProject,
  createService,
  createUser,
  getInvoice,
  getProject,
  getService,
  getUserByEmail,
  getWorkspace,
  initDb,
  insertApiToken,
  insertCaptacionKey,
  insertPortalKey,
  negocioAll,
  setSetting,
} from '../src/db';
import { MAILWAY_SETTING, resetMailwayCaches } from '../src/mailway';
import { pedidosImpagadosTick } from '../src/pedidosimpagados';
import { generatePortalKey } from '../src/portalauth';
import { runProvisionJobs } from '../src/provision';
import { getQuote, quotesTick } from '../src/quotes';
import { guardarAjustesRegistrador } from '../src/registrador';
import { renovacionesTick } from '../src/renovaciones';
import { MAX_BYTES_SITIO, escribirArchivo, leerArchivo } from '../src/sitios';
import type { ImageConfig, InvoiceRow } from '../src/types';
import { hashPassword, hmacSha256, randomToken } from '../src/util';
import { cf, cloudflareFetch, CF_HOST, zona } from './cloudflarefake';
import { dnsFalso } from './dnsfake';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const DIA = 86_400_000;
const INICIO = new Date(2027, 0, 15, 10, 0).getTime();
const IP = '203.0.113.10';
const CUENTA_CF = '0123456789abcdef0123456789abcdef';
const TOKEN_REGISTRO = 'TokenRegistradorCloudflare0123456789abcd';
const TOKEN_DNS = 'TokenDnsCloudflare0123456789abcdefghijkl';
const WHSEC = 'whsec_prueba';
const SLUG = 'panaderia-ruiz';
const EMAIL = 'hola@panaderia-ruiz.test';
const DOMINIO = 'panaderiaruizsevilla.es';
const NS = ['ana.ns.cloudflare.com', 'bob.ns.cloudflare.com'];

const json = (status: number, cuerpo: unknown) => new Response(JSON.stringify(cuerpo), { status, headers: { 'content-type': 'application/json' } });

// ---------- lo que está fuera de Skyway ----------

const stripe = { sesiones: new Map<string, { invoiceId: string; amount: number }>() };

function stripeFalso(url: URL, init: RequestInit): Response {
  if (url.pathname === '/v1/checkout/sessions' && init.method === 'POST') {
    const p = new URLSearchParams(String(init.body));
    const id = `cs_test_${stripe.sesiones.size + 1}`;
    stripe.sesiones.set(id, { invoiceId: p.get('metadata[invoiceId]')!, amount: Number(p.get('line_items[0][price_data][unit_amount]')) });
    return json(200, { id, url: `https://checkout.stripe.com/c/pay/${id}` });
  }
  return json(404, { error: { message: `sin doble para ${url.pathname}` } });
}

const dd = { comprados: [] as Record<string, string>[], renovados: [] as Record<string, string>[], caducidad: new Map<string, string>(), ns: new Map<string, string>(), auto: new Map<string, string>() };
const fechaDd = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function dondominioFalso(url: URL, init: RequestInit): Response {
  const p = Object.fromEntries(new URLSearchParams(String(init.body)));
  const ok = (responseData: unknown) => json(200, { success: true, errorCode: 0, responseData });
  switch (url.pathname.replace(/^\/|\/$/g, '')) {
    case 'account/info':
      return ok({ balance: 50, threshold: 10, currency: 'EUR' });
    case 'domain/check':
      return ok({ domains: [{ name: p.domain, available: !dd.caducidad.has(p.domain), premium: false, price: 6.5, currency: 'EUR' }] });
    case 'domain/create': {
      const caduca = new Date(Date.now());
      caduca.setUTCFullYear(caduca.getUTCFullYear() + 1);
      dd.comprados.push(p);
      dd.caducidad.set(p.domain, fechaDd(caduca.getTime()));
      dd.ns.set(p.domain, p.nameservers);
      return ok({ domains: [{ name: p.domain, domainID: 4242, tsExpir: dd.caducidad.get(p.domain) }] });
    }
    case 'domain/update':
      if (p.updateType === 'renewalMode') dd.auto.set(p.domain, p.renewalMode);
      return ok({ name: p.domain });
    case 'domain/getinfo':
      return p.infoType === 'nameservers'
        ? ok({ name: p.domain, nameservers: (dd.ns.get(p.domain) ?? '').split(',') })
        : ok({ name: p.domain, tsExpir: dd.caducidad.get(p.domain), status: 'active', renewable: true, renewalMode: dd.auto.get(p.domain) ?? 'autorenew', domainID: 4242 });
    case 'domain/renew': {
      dd.renovados.push(p);
      const nueva = `${Number(p.curExpDate.slice(0, 4)) + 1}-${p.curExpDate.slice(4, 6)}-${p.curExpDate.slice(6, 8)}`;
      dd.caducidad.set(p.domain, nueva);
      return ok({ domains: [{ name: p.domain, tsExpir: nueva, status: 'active' }] });
    }
    default:
      return json(200, { success: false, errorCode: 9999, errorCodeMsg: 'orden' });
  }
}

/** El token de registro solo crea y busca zonas; el del DNS usa el doble común, y lo que crea se resuelve al momento. */
async function cloudflareFalso(url: URL, init: RequestInit): Promise<Response> {
  if (new Headers(init.headers).get('authorization') === `Bearer ${TOKEN_REGISTRO}`) {
    const vista = (z: { id: string; name: string }) => ({ id: z.id, name: z.name, name_servers: NS });
    if (url.pathname !== '/client/v4/zones') return json(404, { success: false, errors: [{ code: 7003, message: 'ruta' }] });
    if (init.method === 'POST') {
      const z = zona(JSON.parse(String(init.body)).name, { accountId: CUENTA_CF });
      cf.tokens.get(TOKEN_DNS)!.zoneIds.push(z.id);
      return json(200, { success: true, result: vista(z) });
    }
    return json(200, { success: true, result: cf.zones.filter((z) => z.name === url.searchParams.get('name')).map(vista) });
  }
  const r = await cloudflareFetch(url, init);
  for (const reg of cf.records) if (reg.type === 'A') dnsFalso.a.set(reg.name, [reg.content]);
  return r;
}

/** Direcciones a las que se ha llamado sin que haya un doble: tiene que quedarse vacía. */
const sinDoble: string[] = [];

async function fetchDoble(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.host === 'api.stripe.com') return stripeFalso(url, init);
  if (url.host === 'simple-api.dondominio.net') return dondominioFalso(url, init);
  if (url.host === CF_HOST) return cloudflareFalso(url, init);
  if (url.origin === new URL(MW_BASE).origin) return fakeFetch(input, init);
  sinDoble.push(url.host);
  throw new TypeError('fetch failed');
}

// ---------- ayudas ----------

let app: FastifyInstance;
let admin: Record<string, string>;
let portal: Record<string, string>;
let captacion: Record<string, string>;

async function call(method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown): Promise<Json> {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(r.statusCode, `${method} ${url}: ${r.body.slice(0, 500)}`).toBeLessThan(300);
  return r.json();
}

/** Paga con tarjeta desde el enlace que se pide en `ruta`: lo que cobra Stripe lo confirma su webhook firmado. */
async function pagarConTarjeta(ruta: string, headers: Record<string, string>): Promise<InvoiceRow> {
  const { url } = await call('POST', ruta, headers, {});
  const id = String(url).split('/').pop()!;
  const s = stripe.sesiones.get(id)!;
  const objeto = { id, payment_status: 'paid', client_reference_id: s.invoiceId, metadata: { invoiceId: s.invoiceId }, amount_total: s.amount, currency: 'eur' };
  const raw = JSON.stringify({ id: `evt_${id}`, type: 'checkout.session.completed', livemode: true, data: { object: objeto } });
  const t = Math.floor(Date.now() / 1000);
  const r = await app.inject({
    method: 'POST',
    url: '/api/webhooks/stripe',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${hmacSha256(WHSEC, `${t}.${raw}`)}` },
    payload: raw,
  });
  expect(r.statusCode).toBe(200);
  return getInvoice(s.invoiceId)!;
}

/** Las tareas del planificador que mueven el circuito, en su orden (`scheduler.ts`). */
async function pasada(): Promise<void> {
  billingAutomationTick(new Date());
  await quotesTick(Date.now());
  pedidosImpagadosTick(Date.now());
  await altasTick(Date.now());
  await cierreCaptacionTick();
  await renovacionesTick(Date.now());
}

/** Avanza el reloj de día en día hasta que se cumpla `hasta`, con un tope para no dar vueltas sin fin. */
async function pasanLosDias(hasta: () => boolean, tope: number): Promise<number> {
  for (let d = 1; d <= tope; d++) {
    vi.setSystemTime(Date.now() + DIA);
    await pasada();
    if (hasta()) return d;
  }
  throw new Error(`Han pasado ${tope} días sin que ocurra.`);
}

const correos = (asunto?: RegExp) => smtp.enviados.filter((m) => m.to === EMAIL && (!asunto || asunto.test(m.subject)));
const facturas = () => negocioAll<InvoiceRow>("SELECT * FROM workspace_invoices WHERE workspace_id = ? AND status <> 'draft' ORDER BY issued_at, rowid", cuenta());
/** La factura sale por correo en segundo plano, después de emitirse. */
const llegaLaFactura = (f: InvoiceRow) => vi.waitFor(() => expect(correos().some((m) => m.subject.includes(f.number!)), f.number!).toBe(true));
const oportunidad = async () => (await call('GET', `/api/captacion/oportunidades/${SLUG}`, captacion)).oportunidad;
const alta = () => listAltas().find((a) => a.quote_id === presupuestoId)!;
const cuenta = () => getQuote(presupuestoId)!.workspace_id!;
/** El cliente en el Área de clientes. */
const cliente = () => ({ ...portal, 'x-portal-user': getUserByEmail(EMAIL)!.id });

let presupuestoId = '';
let tokenPresupuesto = '';

beforeAll(async () => {
  // Solo la fecha: los temporizadores siguen siendo reales.
  vi.useFakeTimers({ toFake: ['Date'], now: INICIO });
  initDb();
  configurarLegal();
  vi.stubGlobal('fetch', vi.fn(fetchDoble));

  const usuario = createUser('admin@nubimio.test', hashPassword('secreto123'), 'admin');
  const token = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: usuario.id, name: 'pruebas', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${token}` };
  const clavePortal = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(clavePortal), prefix: clavePortal.slice(0, 12), created_by: null });
  portal = { authorization: `Bearer ${clavePortal}` };
  const claveCaptacion = `skc_${randomToken(24)}`;
  insertCaptacionKey({ name: 'Prospección', key_hash: hashCaptacion(claveCaptacion), prefix: claveCaptacion.slice(0, 12), created_by: null, expires_at: INICIO + 90 * DIA, lee_respuestas: 0 });
  captacion = { authorization: `Bearer ${claveCaptacion}` };

  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio', taxId: 'B00000000', address: 'Calle de Prueba 1, 28001 Madrid', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', currency: 'EUR', vatRate: 21 });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  setSmtpSettings({ host: 'smtp.test', from: 'avisos@nubimio.test' });
  setSetting('serverIp', IP);
  setSetting('stripeSecretKey', 'sk_live_x');
  setSetting('stripeWebhookSecret', WHSEC);
  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  resetMailwayCaches();
  guardarAjustesRegistrador({ cloudflare: { accountId: CUENTA_CF, token: TOKEN_REGISTRO }, dondominio: { usuario: 'nubimio', clave: 'ClaveDondominio' } });

  app = buildApp();
  await app.ready();

  cf.tokens.set(TOKEN_DNS, { kind: 'user', accountId: CUENTA_CF, zoneIds: [zona('nubimio.test', { accountId: CUENTA_CF }).id], status: 'active' });
  guardarSecreto('cloudflare.token', TOKEN_DNS);

  // Los ajustes con los que trabaja Nubimio desde el 1-1-2027.
  await call('PUT', '/api/billing/automation', admin, { autoGenerate: true, autoIssue: true, emailOnIssue: true, emailOnRenewal: true });
  await call('PUT', '/api/quotes/settings', admin, { onAccept: 'issue' });
  await call('POST', '/api/products', admin, { name: 'Web de una página', priceCents: 12000, provision: { kind: 'web' } });
  await call('POST', '/api/products', admin, { name: 'Dominio nuevo .es', category: 'dominio', billingModel: 'subscription', interval: 'yearly', priceCents: 1200, provision: { kind: 'domain', extension: 'es' } });
  await call('POST', '/api/products', admin, { name: 'Renovación de la web de una página', billingModel: 'subscription', interval: 'yearly', priceCents: 3900, firstChargeMonths: 12 });

  // La maqueta, como la deja el generador en el proyecto de maquetas.
  const cfg: ImageConfig = { image: 'nginx:stable-alpine', port: 80, staticSite: {}, healthcheckPath: '/.skyway/health', domains: [`${SLUG}.propuestas.nubimio.test`] };
  const maqueta = createService(createProject('Maquetas', 'maquetas').id, `maqueta-${SLUG}`, `maqueta-${SLUG}`, 'image', cfg);
  await escribirArchivo(
    maqueta.id,
    'index.html',
    Buffer.from('<!DOCTYPE html><html><head><title>Panadería</title><!--nubimio:propuesta--><meta name="robots" content="noindex"><!--/nubimio:propuesta--></head><body><h1>Panadería Ruiz</h1></body></html>'),
    { bytesSitio: MAX_BYTES_SITIO },
  );
});

afterAll(async () => {
  await app.close();
  closeDb();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('del negocio encontrado a la renovación', () => {
  it('1. la prospección guarda el negocio y lo da por presentado', async () => {
    const ficha = { nombre: 'Panadería Ruiz', datos: { correo: EMAIL, telefono: '600 123 456', direccion: 'Calle Mayor 1, 41001 Sevilla', segmento: 'B' }, correos: [EMAIL] };
    for (const estado of ['nueva', 'maqueta', 'presentada']) await call('PUT', `/api/captacion/oportunidades/${SLUG}`, captacion, { ...ficha, estado });
    expect(await oportunidad()).toMatchObject({ estado: 'presentada', noContactar: false });
  });

  it('2. de la oportunidad sale el presupuesto, y al enviarlo el cliente recibe su enlace', async () => {
    const { quote } = await call('POST', `/api/captacion-admin/oportunidades/${SLUG}/presupuesto`, admin, { dominioNuevo: true, extension: 'es' });
    presupuestoId = quote.id;
    expect(correos()).toHaveLength(0);
    await call('POST', `/api/quotes/${presupuestoId}/send`, admin, { sendEmail: true });
    expect(correos()).toHaveLength(1);
    tokenPresupuesto = /\/presupuesto\/([A-Za-z0-9_-]+)/.exec(correos()[0].html)![1];
    const { quote: vista } = await call('GET', `/api/portal/quotes/by-token/${tokenPresupuesto}`, portal);
    expect(vista.status).toBe('sent');
  });

  it('3. el cliente acepta: cuenta nueva y una sola factura, con la web y el primer año del dominio', async () => {
    const q = getQuote(presupuestoId)!;
    await call('POST', `/api/portal/quotes/by-token/${tokenPresupuesto}/accept`, portal, {
      version: q.version,
      name: 'Ana Ruiz',
      taxId: '12345678Z',
      address: 'Calle Mayor 1, 41001 Sevilla',
      country: 'ES',
      acceptTerms: true,
      ...ACEPTA_LEGAL,
    });
    expect(getUserByEmail(EMAIL)).toMatchObject({ role: 'owner', workspace_id: cuenta() });
    expect(facturas()).toHaveLength(1);
    // 120 € + 12 €, más el 21 % de IVA. La renovación de 39 € no se cobra hasta el segundo año.
    expect(facturas()[0]).toMatchObject({ status: 'issued', subtotal_cents: 13200, total_cents: 15972 });
    // Nada se pone en marcha ni se compra sin cobrar.
    await runProvisionJobs({ force: true });
    await pasada();
    expect(alta()).toBeUndefined();
    expect(dd.comprados).toHaveLength(0);
    expect((await oportunidad()).estado).toBe('aceptada');
  });

  it('4. paga con tarjeta y empieza el alta: el cliente recibe el enlace para elegir su dominio', async () => {
    const f = await pagarConTarjeta(`/api/portal/quotes/by-token/${tokenPresupuesto}/stripe-link`, portal);
    expect(f).toMatchObject({ status: 'paid', payment_method: 'stripe' });
    await runProvisionJobs({ force: true });
    await vi.waitFor(() => expect(alta()?.recordatorio_at).toBeTruthy());
    expect(alta()).toMatchObject({ estado: 'esperando_dominio', modo: 'nuevo', extension: 'es' });
    expect(dd.comprados).toHaveLength(0);
  });

  it('5. confirma el aviso legal y elige el dominio: se compra una vez y a su nombre', async () => {
    const token = correos().map((m) => /\/dominio\/([A-Za-z0-9_-]{43})/.exec(m.html)?.[1]).find(Boolean)!;
    await call('GET', `/api/portal/altas/${token}`, portal);
    await call('POST', `/api/portal/altas/${token}/aviso`, portal, { domicilio: 'Calle Mayor 1, 41001 Sevilla', regulada: false, autorizada: false });
    expect(await call('POST', `/api/portal/altas/${token}/comprobar`, portal, { nombre: DOMINIO })).toMatchObject({ libre: true, sobrecosteCents: 0 });
    await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: DOMINIO });
    // Cobrada y sin revisar: el dominio se compra, pero la web no sale.
    await vi.waitFor(() => expect(alta().estado, alta().ultimo_error ?? '').toBe('publicando'));
    expect(alta().web_at).toBeNull();
    expect(docker.desplegados).toEqual([]);
    await call('POST', `/api/altas-web/${alta().id}/revisada`, admin, {});
    await vi.waitFor(() => expect(alta().estado, alta().ultimo_error ?? '').toBe('hecho'));
    expect(dd.comprados).toHaveLength(1);
    expect(dd.comprados[0]).toMatchObject({ domain: DOMINIO, ownerContactIdentNumber: '12345678Z', ownerContactEmail: EMAIL, nameservers: NS.join(',') });
  });

  it('6. la web queda publicada en su cuenta, sin nada de la propuesta, con su DNS y su buzón', async () => {
    const web = getService(alta().servicio_id!)!;
    expect(getProject(web.project_id)!.workspace_id).toBe(cuenta());
    expect((web.config as ImageConfig).domains).toContain(DOMINIO);
    expect(docker.desplegados).toEqual([web.id]);
    const portada = (await leerArchivo(web.id, 'index.html', MAX_BYTES_SITIO)).toString('utf8');
    expect(portada).toContain('<h1>Panadería Ruiz</h1>');
    expect(portada).not.toMatch(/noindex|nubimio:propuesta/);
    expect(cf.records.find((r) => r.name === DOMINIO)).toMatchObject({ type: 'A', content: IP });
    expect(mw.mailboxes.map((b) => b.email)).toEqual([`info@${DOMINIO}`]);
    expect(correos().at(-1)!.html).toContain('Crear mi contraseña');
    // La maqueta ya no hace falta.
    await pasada();
    expect(docker.borrados).toEqual([`maqueta-${SLUG}`]);
    expect(getService(web.id)).toBeTruthy();
  });

  it('7. un año de servicio sin más cargos, y la factura del dominio 30 días antes', async () => {
    const dias = await pasanLosDias(() => facturas().length > 1, 400);
    expect(dias).toBeGreaterThanOrEqual(334);
    expect(dias).toBeLessThanOrEqual(336);
    const f = facturas()[1];
    expect(f).toMatchObject({ status: 'issued', subtotal_cents: 1200, total_cents: 1452 });
    expect(f.lines).toContain(DOMINIO);
    await llegaLaFactura(f);
    // Recordatorio con la fecha de las dos renovaciones, y la renovación automática del registrador, apagada.
    expect(correos(/renovación/i).length).toBeGreaterThanOrEqual(1);
    expect(dd.auto.get(DOMINIO)).toBe('manual');
    // Sin cobrar no se renueva.
    await pasanLosDias(() => true, 1);
    expect(dd.renovados).toHaveLength(0);
  });

  it('8. paga la factura desde el Área de clientes y el dominio se renueva, una sola vez', async () => {
    const antes = dd.caducidad.get(DOMINIO)!;
    const f = await pagarConTarjeta(`/api/portal/accounts/${cuenta()}/invoices/${facturas()[1].id}/stripe-link`, cliente());
    expect(f.status).toBe('paid');
    await pasanLosDias(() => dd.renovados.length > 0, 2);
    expect(dd.renovados[0]).toMatchObject({ domain: DOMINIO, curExpDate: antes.replaceAll('-', ''), period: '1' });
    expect(Number(dd.caducidad.get(DOMINIO)!.slice(0, 4))).toBe(Number(antes.slice(0, 4)) + 1);
  });

  it('9. al cumplir el año llega la cuota de 39 €; pagada, todo sigue activo', async () => {
    await pasanLosDias(() => facturas().length > 2, 70);
    // La anualidad vence a los doce meses del alta y se cobra al cerrar ese ciclo.
    expect(Date.now()).toBeGreaterThanOrEqual(new Date(2028, 0, 15).getTime());
    // Solo la web: el dominio ya tuvo su factura.
    expect(facturas()[2]).toMatchObject({ status: 'issued', subtotal_cents: 3900, total_cents: 4719 });
    await llegaLaFactura(facturas()[2]);
    await pagarConTarjeta(`/api/portal/accounts/${cuenta()}/invoices/${facturas()[2].id}/stripe-link`, cliente());

    await pasanLosDias(() => false, 60).catch(() => undefined);
    expect(facturas().map((f) => [f.total_cents, f.status])).toEqual([[15972, 'paid'], [1452, 'paid'], [4719, 'paid']]);
    expect(dd.comprados).toHaveLength(1);
    expect(dd.renovados).toHaveLength(1);
    expect(getWorkspace(cuenta())).toMatchObject({ status: 'active' });
    expect(getService(alta().servicio_id!)).toBeTruthy();
    expect(sinDoble).toEqual([]);
  });
});
