/**
 * La tienda se monta sin que intervenga nadie desde el pago hasta el correo de acceso
 * (`altatienda.ts`), también si Skyway se apaga en cualquier punto. Como en
 * `altaweb-cortes.test.ts`, cada operación de fuera se corta una vez, antes de hacerse o
 * justo después. Todo simulado: la plantilla se prueba en skyway-tools, con contenedores.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/** Cuenta las operaciones y corta la número `en`. */
const corte = vi.hoisted(() => {
  const c = {
    n: 0,
    en: 0,
    /** `sin mailway`: no llega y contesta Traefik (solo en sus peticiones; en las demás, como `antes`). */
    modo: 'antes' as 'antes' | 'después' | 'sin mailway',
    hechas: [] as string[],
    /** Las operaciones con este nombre fallan todas las veces, no solo una. */
    siempre: null as RegExp | null,
    async op<T>(nombre: string, hacer: () => T | Promise<T>): Promise<T> {
      if (c.siempre?.test(nombre)) throw new TypeError(`sin respuesta en ${nombre}`);
      const toca = ++c.n === c.en;
      c.hechas.push(nombre);
      if (toca && c.modo !== 'después') throw new TypeError(`corte antes de ${nombre}`);
      const r = await hacer();
      if (toca) throw new TypeError(`corte después de ${nombre}`);
      return r;
    },
  };
  return c;
});

const smtp = vi.hoisted(() => ({ caido: false, enviados: [] as { to: string; subject: string; html: string; text: string }[] }));
vi.mock('../src/mailer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mailer')>()),
  sendMail: (_cfg: unknown, msg: Record<string, unknown>) =>
    corte.op('correo', () => {
      if (smtp.caido) throw new Error('El servidor de correo no responde.');
      smtp.enviados.push(msg as never);
    }),
}));

const reg = vi.hoisted(() => ({ ocupados: new Set<string>(), precios: new Map<string, number>(), maximos: [] as number[], compras: [] as string[], error: null as null | { mensaje: string; code: string; reintentable: boolean }, caido: false, alComprar: null as null | (() => void), alComprobar: null as null | (() => Promise<unknown>) }));
vi.mock('../src/registrador', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/registrador')>();
  return {
    ...real,
    registradorConfigurado: () => true,
    topeDominioCents: () => 1500,
    comprobarDominios: async (dominios: string[]) => {
      await reg.alComprobar?.();
      return dominios.map((dominio) => reg.caido ? { dominio, libre: false, precioCents: null, registrador: null, premium: false, motivo: 'error' } : ({ dominio, libre: !reg.ocupados.has(dominio), precioCents: reg.precios.get(dominio) ?? 900, registrador: dominio.endsWith('.com') ? 'cloudflare' : 'dondominio', premium: false }));
    },
    registrarDominio: (i: { dominio: string; maxCents: number; altaId: string; workspaceId: string }) =>
      corte.op('compra', async () => {
        reg.alComprar?.();
        if (reg.error) throw new real.RegistradorError(reg.error.mensaje, reg.error.code as never, reg.error.reintentable);
        // Idempotente, como el de verdad: el que ya es nuestro no se vuelve a pagar.
        if (!reg.compras.includes(i.dominio)) reg.compras.push(i.dominio);
        reg.maximos.push(i.maxCents);
        const { negocioRun } = await import('../src/db');
        negocioRun("INSERT OR IGNORE INTO registros_dominio (id, dominio, alta_id, workspace_id, registrador, estado, created_at, updated_at) VALUES (?, ?, ?, ?, 'dondominio', 'hecho', ?, ?)",
          `dom_${i.dominio}`, i.dominio, i.altaId, i.workspaceId, Date.now(), Date.now());
        return { registrador: 'dondominio', referencia: 'ref', precioCents: 900, zonaId: 'z' };
      }),
  };
});

const dns = vi.hoisted(() => ({ ok: new Set<string>(), error: false }));
vi.mock('../src/domains', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/domains')>()),
  getServerIp: async () => ({ ip: '203.0.113.10', source: 'configurada' as const }),
  checkDomain: async (domain: string) => ({ domain, status: dns.ok.has(domain) ? 'ok' : 'no_record', resolvedIps: [] }),
}));
vi.mock('../src/cloudflareconfig', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/cloudflareconfig')>()),
  tokenCloudflareGuardado: () => 'token-de-pruebas-0123456789',
}));
vi.mock('../src/cloudflaredns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/cloudflaredns')>()),
  aplicarDnsDominios: (_token: string, dominios: string[]) =>
    corte.op('dns de la web', () => {
      if (dns.error) return dominios.map((domain) => ({ domain, action: 'error' as const, message: 'Cloudflare no responde.' }));
      for (const d of dominios) dns.ok.add(d);
      return dominios.map((domain) => ({ domain, action: 'created' as const, message: 'creado' }));
    }),
}));

const sonda = vi.hoisted(() => ({ responde: true, rutas: new Set<string>() }));
vi.mock('../src/sondaweb', () => ({ webResponde: async (_d: string, ruta: string) => (sonda.rutas.add(ruta), sonda.responde) }));

/** Despliegues pedidos de cada servicio: quedan en marcha hasta `terminar()`. */
const despliegues = vi.hoisted(() => ({ pedidos: [] as string[], fallan: 0 }));
vi.mock('../src/deploy/deployer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/deploy/deployer')>();
  const db = await import('../src/db');
  return {
    ...real,
    triggerDeploy: (serviceId: string, trigger: string) => {
      const toca = ++corte.n === corte.en;
      corte.hechas.push('despliegue');
      if (toca && corte.modo !== 'después') throw new Error('corte antes de despliegue');
      despliegues.pedidos.push(serviceId);
      const d = db.createDeployment(serviceId, trigger as never);
      db.updateDeployment(d.id, { status: 'building' });
      if (toca) throw new Error('corte después de despliegue');
      return d;
    },
  };
});

/** La tienda, que envía el acceso una sola vez aunque se le pida dos. */
const tienda = vi.hoisted(() => ({ ordenes: [] as string[], accesos: [] as string[], falla: false }));
vi.mock('../src/docker/containers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/docker/containers')>()),
  execInContainer: (nombre: string, orden: string) =>
    corte.op('acceso', () => {
      tienda.ordenes.push(orden);
      const ok = !tienda.falla;
      if (ok && !tienda.accesos.includes(nombre)) tienda.accesos.push(nombre);
      return { output: 'https://secreto.test/?key=NO-DEBE-SALIR', exitCode: ok ? 0 : 1, truncated: false, timedOut: false, durationMs: 1 };
    }),
}));

import os from 'node:os';
import { cambiaPlantilla, datosTienda } from '../src/altatienda';
import { altasTick, avanzarAlta, eventosDeAlta, getAlta, listAltas } from '../src/altaweb';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { closeDb, createUser, deleteService, getEnv, getService, getWorkspace, initDb, insertApiToken, insertPortalKey, listServices, negocioAll, negocioRun, setSetting, updateProduct, updateWorkspace } from '../src/db';
import { MAILWAY_SETTING, resetMailwayCaches } from '../src/mailway';
import { PRODUCTO_COM_EN_LUGAR_DE_ES } from '../src/nombrescatalogo';
import { generatePortalKey } from '../src/portalauth';
import { runProvisionJobs } from '../src/provision';
import { workspaceAllocation } from '../src/quota';
import { getQuote, quotePublicUrl } from '../src/quotes';
import type { DatabaseConfig, GitConfig } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

type Json = any;

const MINUTO = 60_000;
let app: FastifyInstance;
const sinMailway = false;
let admin: Record<string, string>;
let portal: Record<string, string>;
const prod: Record<string, string> = {};

async function post(url: string, headers: Record<string, string>, body: unknown = {}): Promise<{ status: number; json: Json }> {
  // Una dirección por cliente: el límite de peticiones es por persona.
  const r = await app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body), remoteAddress: `10.0.${serie >> 8}.${serie & 255}` });
  return { status: r.statusCode, json: r.json() };
}

let serie = 0;
interface Cliente {
  altaId: string;
  token: string;
  email: string;
  dominio: string;
  ws: string;
}

/** Un cliente que ha pagado su tienda: el alta con su primer año y la cuota desde el segundo. */
async function cliente(terminacion: 'es' | 'com' | 'net', nombre?: string): Promise<Cliente> {
  const n = ++serie;
  const email = `tienda${n}@negocio.test`;
  const lines = [
    { label: 'Tienda online, alta', qty: 1, unitCents: 49900, period: 'once', productId: prod.tienda },
    { label: 'Tienda online, cuota', qty: 1, unitCents: 1990, period: 'monthly', productId: prod.cuota },
  ];
  const q = await post('/api/quotes', admin, { customerName: nombre ?? `Tienda ${n}`, title: 'Tienda online', email, phone: '600 123 456', lines });
  expect(q.status, JSON.stringify(q.json)).toBe(201);
  const id = q.json.quote.id as string;
  await post(`/api/quotes/${id}/send`, admin, { sendEmail: false });
  const fila = getQuote(id)!;
  const enlace = quotePublicUrl(fila)!.split('/presupuesto/')[1];
  const acepta = { version: fila.version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 41001 Sevilla', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL };
  expect((await post(`/api/portal/quotes/by-token/${enlace}/accept`, portal, acepta)).status).toBe(200);
  // Sin pagar no se monta nada.
  await runProvisionJobs({ force: true });
  expect(listAltas().some((a) => a.quote_id === id)).toBe(false);
  expect((await post(`/api/quotes/${id}/paid`, admin)).status).toBe(200);
  await runProvisionJobs({ force: true });
  const alta = listAltas().find((a) => a.quote_id === id)!;
  expect(alta).toMatchObject({ tipo: 'tienda', modo: 'pendiente', buzones_max: 3 });
  const token = smtp.enviados.filter((m) => m.to === email).map((m) => /\/dominio\/([A-Za-z0-9_-]{43})/.exec(m.html)?.[1]).find(Boolean)!;
  expect(token).toBeTruthy();
  return { altaId: alta.id, token, email, dominio: `tienda${n}.${terminacion}`, ws: alta.workspace_id };
}

/** Termina lo que se estaba desplegando. */
function terminar(): void {
  for (const d of negocioAll<{ id: string }>("SELECT id FROM deployments WHERE status = 'building'")) {
    const falla = despliegues.fallan > 0;
    if (falla) despliegues.fallan--;
    negocioRun('UPDATE deployments SET status = ?, error = ? WHERE id = ?', falla ? 'failed' : 'success', falla ? 'Sin conexión con GitHub.' : null, d.id);
  }
}

async function pasadas(altaId: string, horas = 48): Promise<void> {
  for (let h = 1; h <= horas && getAlta(altaId)!.estado !== 'hecho'; h++) {
    terminar();
    await altasTick(Date.now() + h * 60 * MINUTO);
  }
}

const vista = async (c: { token: string }): Promise<Json> => (await app.inject({ method: 'GET', url: `/api/portal/altas/${c.token}`, headers: portal })).json().alta;
const correosA = (email: string, asunto: string) => smtp.enviados.filter((m) => m.to === email && m.subject.includes(asunto));

/** Lo que no ha quedado bien; vacío si la tienda está entera. */
function defectos(c: Cliente): string[] {
  const a = getAlta(c.altaId)!;
  const mal: string[] = [];
  if (a.estado !== 'hecho') mal.push(`estado ${a.estado} (${a.ultimo_error ?? 'sin error'})`);
  const proyectos = negocioAll<{ id: string }>('SELECT id FROM projects WHERE workspace_id = ?', c.ws);
  if (proyectos.length !== 1) mal.push(`${proyectos.length} proyectos`);
  const servicios = a.proyecto_id ? listServices(a.proyecto_id) : [];
  if (servicios.map((s) => s.type).sort().join() !== 'database,git') mal.push(`servicios: ${servicios.map((s) => s.type).join()}`);
  const env = a.servicio_id ? getEnv(a.servicio_id) : {};
  if (!env.MAILWAY_API_KEY || !env.MAILWAY_API_URL) mal.push('sin correo en la tienda');
  const claves = mw.apiKeys.filter((k: Json) => !k.revokedAt && k.clientId === mw.domains.find((d: Json) => d.domain === c.dominio)?.clientId);
  if (claves.length !== 1) mal.push(`${claves.length} claves de correo activas`);
  if (!dns.ok.has(c.dominio)) mal.push('sin DNS');
  if (mw.mailboxes.filter((b) => b.domain === c.dominio).length !== 1) mal.push('buzones');
  if (tienda.accesos.filter((n) => n.includes(getService(a.servicio_id ?? '')?.slug ?? '—') && n.includes(`tienda-${serieDe(c)}`)).length !== 1) mal.push(`accesos: ${tienda.accesos.at(-1)}`);
  if (correosA(c.email, 'Tu tienda y tu correo ya están activos').length === 0) mal.push('sin correo final');
  return mal;
}
const serieDe = (c: Cliente) => /\d+/.exec(c.email)![0];

beforeAll(async () => {
  initDb();
  configurarLegal();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (sinMailway || (corte.modo === 'sin mailway' && corte.n + 1 === corte.en)) {
        corte.n++;
        return new Response('404 page not found\n', { status: 404, headers: { 'content-type': 'text/plain' } });
      }
      return corte.op(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname.replace(/_\d+/g, '_n')}`, () => fakeFetch(url as never, init));
    }),
  );
  const user = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: user.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${secret}` };
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', currency: 'EUR', vatRate: 21 });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  setSmtpSettings({ host: 'smtp.test', from: 'avisos@nubimio.test' });
  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  resetMailwayCaches();
  const key = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(key), prefix: key.slice(0, 12), created_by: null });
  portal = { authorization: `Bearer ${key}` };
  app = buildApp();
  await app.ready();
  const alta = async (clave: string, body: Json) => {
    const r = await post('/api/products', admin, body);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    prod[clave] = r.json.product.id;
  };
  await alta('tienda', { name: 'Tienda online, alta', priceCents: 49900, billingModel: 'flat_one_off', serviceGroup: 'Tienda online', provision: { kind: 'tienda' } });
  await alta('cuota', { name: 'Tienda online, cuota', priceCents: 1990, billingModel: 'subscription', interval: 'monthly', firstChargeMonths: 12, mailboxes: 3, serviceGroup: 'Tienda online' });
  await alta('es', { name: 'Dominio .es', priceCents: 1200, billingModel: 'subscription', interval: 'yearly', provision: { kind: 'domain', extension: 'es' } });
  await alta('com', { name: 'Dominio .com', priceCents: 2000, billingModel: 'subscription', interval: 'yearly', provision: { kind: 'domain', extension: 'com' } });
  await alta('comEnLugar', { name: PRODUCTO_COM_EN_LUGAR_DE_ES, priceCents: 1000, billingModel: 'subscription', interval: 'yearly' });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});

beforeEach(() => {
  corte.en = 0;
  corte.modo = 'antes';
  corte.siempre = null;
  mw.exigirPlan = false;
  mw.down = false;
  mw.requireOwnership = false;
  smtp.caido = false;
  sonda.responde = true;
  reg.error = null;
  dns.error = false;
  tienda.falla = false;
  despliegues.fallan = 0;
  vi.spyOn(os, 'freemem').mockReturnValue(8 * 1024 ** 3);
});

afterEach(() => void vi.restoreAllMocks());

/** Pide el .es que incluye su tienda. */
const pedir = (c: Cliente) => post(`/api/portal/altas/${c.token}/nuevo`, portal, { dominio: c.dominio });

/** Pide un .com en lugar del .es y contesta a su presupuesto. Devuelve el identificador, sin pagar. */
async function pedirCom(c: Cliente, responde: 'accept' | 'reject' = 'accept'): Promise<string> {
  // Si se corta, el cliente vuelve a pulsar.
  let ultima: unknown;
  for (let i = 0; i < 4 && !getAlta(c.altaId)!.extra_quote_id; i++) ultima = await pedir(c);
  expect(getAlta(c.altaId)!.extra_quote_id, JSON.stringify(ultima)).toBeTruthy();
  const q = getQuote(getAlta(c.altaId)!.extra_quote_id!)!;
  const acepta = { version: q.version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 41001 Sevilla', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL };
  for (let i = 0; i < 4 && getQuote(q.id)!.status === 'sent'; i++) await post(`/api/portal/quotes/by-token/${quotePublicUrl(q)!.split('/presupuesto/')[1]}/${responde}`, portal, responde === 'accept' ? acepta : {});
  return q.id;
}
/** Cobra ese presupuesto. */
async function pagarCom(id: string): Promise<void> {
  for (let i = 0; i < 4 && !getQuote(id)!.paid_at; i++) await post(`/api/quotes/${id}/paid`, admin);
  await runProvisionJobs({ force: true });
}

/** Conecta el suyo: demuestra que es suyo, dice sus direcciones y, cuando se le piden, añade los registros. */
async function conectar(c: Cliente): Promise<void> {
  mw.requireOwnership = true;
  mw.dnsDelDominio.set(c.dominio, { txt: true });
  for (let i = 0; i < 4 && getAlta(c.altaId)!.estado === 'esperando_dominio'; i++) await post(`/api/portal/altas/${c.token}/propio`, portal, { dominio: c.dominio });
  await post(`/api/portal/altas/${c.token}/buzones`, portal, { buzones: ['hola'] });
}
function anadirRegistros(c: Cliente): void {
  mw.dnsDelDominio.set(c.dominio, { txt: true, mx: true });
  dns.ok.add(c.dominio);
  dns.ok.add(`www.${c.dominio}`);
}

describe('del pago al acceso, sin que intervenga nadie', () => {
  it('con el dominio .es incluido', async () => {
    const c = await cliente('es', 'Tienda 1 de ${{x.Y}}');
    expect(correosA(c.email, '¿Tienes ya un dominio para tu tienda?')).toHaveLength(1);
    // El correo del alta ya confirma el pago: no se le pide nada a mano.
    expect(correosA(c.email, 'Pago recibido')).toHaveLength(0);
    expect((await vista(c)).preciosDominio).toEqual([{ extension: 'es', priceCents: 0, anual: true }, { extension: 'com', priceCents: 1000, anual: true }]);

    const r = await pedir(c);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.presupuestoUrl ?? null).toBeNull();
    expect(reg.compras).toContain(c.dominio);
    let a = getAlta(c.altaId)!;
    expect(a.estado).toBe('publicando');
    expect(await vista(c)).toMatchObject({ tipo: 'tienda', preparandoTienda: true });
    await pasadas(c.altaId);
    expect(defectos(c)).toEqual([]);

    a = getAlta(c.altaId)!;
    const [base, web] = [listServices(a.proyecto_id!).find((s) => s.type === 'database')!, getService(a.servicio_id!)!];
    expect(base.config as DatabaseConfig).toMatchObject({ template: 'mysql', memoryMb: 512, cpus: 0.5 });
    expect(web.config as GitConfig).toMatchObject({ rootDir: 'tienda', cpus: 2, memoryMb: 512, autoDeploy: false, origenAdmin: true, port: 80, healthcheckPath: '/salud.php', domains: [`www.${c.dominio}`, c.dominio] });
    const env = getEnv(web.id);
    expect(env).toMatchObject({ OWNER_EMAIL: c.email, TIENDA_ACCESO: 'skyway', WORDPRESS_DB_HOST: `\${{${base.name}.MYSQL_HOST}}` });
    expect(env.TIENDA_MUESTRA).toBeUndefined();
    // El nombre lo escribe el cliente: no puede leer una variable de otro servicio.
    expect(env.TIENDA_DATOS).not.toContain('$');
    expect(JSON.parse(env.TIENDA_DATOS)).toEqual({
      nombre: 'Tienda 1 de ${{x.Y}}',
      codigoPostal: '41001',
      contacto: { correo: `info@${c.dominio}`, telefono: '600 123 456' },
      legal: { titular: getWorkspace(c.ws)!.name, nif: 'B12345674', domicilio: 'Calle Mayor 1, 41001 Sevilla' },
    });
    // La cuota del dominio va incluida, y es la que lo renueva.
    const [cuota, ...otras] = negocioAll<Json>('SELECT id, unit_cents, interval, started_at, created_at FROM workspace_subscriptions WHERE workspace_id = ? AND product_id = ?', c.ws, prod.es);
    expect(otras).toEqual([]);
    expect(cuota).toMatchObject({ unit_cents: 0, interval: 'yearly' });
    expect(negocioAll<Json>('SELECT cuota_id FROM registros_dominio WHERE dominio = ?', c.dominio)).toEqual([{ cuota_id: cuota.id }]);
    // Empieza al año: si empezara hoy, el cliente recibiría ahora una factura de 0 €.
    expect(cuota.started_at).toBeGreaterThan(cuota.created_at + 364 * 86_400_000);
    // El enlace de acceso no sale de la tienda.
    expect(JSON.stringify([eventosDeAlta(c.altaId), a, smtp.enviados.filter((m) => m.to === c.email)])).not.toContain('NO-DEBE-SALIR');
    expect(tienda.ordenes.at(-1)).toBe('runuser -u www-data -- env HOME=/tmp wp --path=/srv/tienda eval-file /srv/montar/acceso.php');
    expect(sonda.rutas).toEqual(new Set(['/salud.php']));
    const final = correosA(c.email, 'ya están activos')[0];
    expect(final.text).toContain(`https://${c.dominio}/wp-login.php?action=lostpassword`);
    // Primero el dueño puede acceder; después se le dice que está todo activo.
    expect(eventosDeAlta(c.altaId).map((e: Json) => e.tipo).filter((t: string) => ['tienda_acceso', 'hecho'].includes(t)).sort()).toEqual(['hecho', 'tienda_acceso']);
    // Cabe en su cuenta, que se ha ampliado lo justo.
    expect(workspaceAllocation(c.ws)).toMatchObject({ projects: 1, services: 2 });
  });

  it('con un .com en lugar del .es: paga su diferencia y se registra sin que intervenga nadie', async () => {
    const c = await cliente('com');
    const id = await pedirCom(c);
    const q = getQuote(id)!;
    expect(JSON.parse(q.lines)[0]).toMatchObject({ label: `Dominio ${c.dominio}`, unitCents: 1000 });
    expect(q.terms).toContain('1. Precio. Su plan incluye un dominio .es. Si elige un .com en su lugar, cuesta 10,00\u00a0€ + IVA al año. El precio es el mismo el primer año y en cada renovación.');
    expect(q.terms).not.toContain('20 €');
    // Sin pagarlo no se registra ni se monta nada.
    await altasTick(Date.now() + 60 * MINUTO);
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'esperando_pago_extra', extension: 'com', servicio_id: null });
    expect(reg.compras).not.toContain(c.dominio);
    await pagarCom(id);
    expect(reg.compras).toContain(c.dominio);
    await pasadas(c.altaId);
    expect(defectos(c)).toEqual([]);
    // Su cuota renueva el .com cada año al mismo precio, y no queda ninguna de un .es.
    const cuotas = negocioAll<Json>("SELECT product_id, unit_cents FROM workspace_subscriptions WHERE workspace_id = ? AND interval = 'yearly'", c.ws);
    expect(cuotas).toEqual([{ product_id: prod.com, unit_cents: 1000 }]);
  });

  it('un .com que no se paga: puede elegir el .es incluido', async () => {
    const c = await cliente('com');
    expect(getQuote(await pedirCom(c, 'reject'))!.status).toBe('rejected');
    await altasTick(Date.now() + 60 * MINUTO);
    expect(getAlta(c.altaId)).toMatchObject({ modo: 'pendiente', estado: 'esperando_dominio', extension: null, extra_quote_id: null });
    c.dominio = c.dominio.replace('.com', '.es');
    expect((await pedir(c)).json.presupuestoUrl ?? null).toBeNull();
    await pasadas(c.altaId);
    expect(defectos(c)).toEqual([]);
  });

  it('sin su precio en el catálogo, el .com no se ofrece', async () => {
    const c = await cliente('com');
    updateProduct(prod.comEnLugar, { active: 0 });
    try {
      expect((await vista(c)).preciosDominio.map((p: Json) => p.extension)).toEqual(['es']);
      expect(await pedir(c)).toMatchObject({ status: 400, json: { code: 'otra_extension' } });
    } finally {
      updateProduct(prod.comEnLugar, { active: 1 });
    }
  });

  it('con su dominio: no se le dan los registros hasta que la tienda está montada', async () => {
    const c = await cliente('net');
    await conectar(c);
    const v = await vista(c);
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'esperando_dns', fase: 'cambiar', web_at: null });
    expect(v).toMatchObject({ preparandoTienda: true, registros: [] });
    expect(correosA(c.email, 'Publica tu tienda')).toHaveLength(0);
    // La base de datos, antes que la tienda.
    const a = getAlta(c.altaId)!;
    const base = listServices(a.proyecto_id!).find((s) => s.type === 'database')!;
    expect(despliegues.pedidos.slice(-1)).toEqual([base.id]);
    for (let h = 1; h <= 3; h++) {
      terminar();
      await altasTick(Date.now() + h * 60 * MINUTO);
    }
    expect(correosA(c.email, `Publica tu tienda y activa el correo de ${c.dominio}`)).toHaveLength(1);
    const lista = await vista(c);
    expect(lista.preparandoTienda).toBe(false);
    expect(lista.registros.map((r: Json) => r.tipo)).toEqual(expect.arrayContaining(['A', 'CNAME', 'MX']));
    expect(tienda.accesos.some((n) => n.includes(`tienda-${serieDe(c)}`))).toBe(false);
    anadirRegistros(c);
    await pasadas(c.altaId);
    expect(defectos(c)).toEqual([]);
  });

  it('con su dominio, si falta el certificado, se vuelve a desplegar una sola vez', async () => {
    const c = await cliente('net');
    await conectar(c);
    for (let h = 1; h <= 3; h++) {
      terminar();
      await altasTick(Date.now() + h * 60 * MINUTO);
    }
    const { servicio_id: id } = getAlta(c.altaId)!;
    const antes = despliegues.pedidos.filter((s) => s === id).length;
    sonda.responde = false;
    anadirRegistros(c);
    dns.ok.delete(`www.${c.dominio}`);
    await pasadas(c.altaId, 6);
    // Falta el registro de «www»: el certificado no saldría.
    expect(despliegues.pedidos.filter((s) => s === id).length).toBe(antes);
    dns.ok.add(`www.${c.dominio}`);
    await pasadas(c.altaId, 6);
    expect(despliegues.pedidos.filter((s) => s === id).length).toBe(antes + 1);
    expect(getAlta(c.altaId)!.estado).toBe('publicando');
    expect(correosA(c.email, 'ya están activos')).toHaveLength(0);
    sonda.responde = true;
    await pasadas(c.altaId);
    expect(defectos(c)).toEqual([]);
  });
});

describe('un corte en cada paso', () => {
  async function cortarTodo(recorrer: () => Promise<Cliente>): Promise<Record<string, string[]>> {
    const base = await recorrer();
    expect(defectos(base), 'sin cortes').toEqual([]);
    const operaciones = [...corte.hechas];
    expect(operaciones).toEqual(expect.arrayContaining(['despliegue', 'acceso', 'correo']));
    const fallos: Record<string, string[]> = {};
    for (let en = 1; en <= operaciones.length; en++) {
      for (const modo of ['antes', 'después'] as const) {
        const c = await (corte.modo = modo, (proximo = en), recorrer());
        const mal = defectos(c);
        if (mal.length > 0) fallos[`${en}. ${modo}: ${operaciones[en - 1]}`] = mal;
      }
    }
    return fallos;
  }
  let proximo = 0;
  const desdeAqui = async (hacer: () => Promise<void>) => {
    corte.n = 0;
    corte.hechas = [];
    corte.en = proximo;
    await hacer();
    corte.en = 0;
  };
  beforeEach(() => void (proximo = 0));

  it('dominio incluido: siempre termina entera', { timeout: 240_000 }, async () => {
    const fallos = await cortarTodo(async () => {
      const c = await cliente('es');
      await desdeAqui(async () => {
        await pedir(c);
        await pasadas(c.altaId);
      });
      return c;
    });
    expect(fallos).toEqual({});
  });

  it('un .com: siempre termina entera, y se compra una sola vez', { timeout: 240_000 }, async () => {
    const fallos = await cortarTodo(async () => {
      const c = await cliente('com');
      await desdeAqui(async () => {
        await pagarCom(await pedirCom(c));
        await pasadas(c.altaId);
      });
      return c;
    });
    expect(fallos).toEqual({});
  });

  it('dominio propio: siempre termina entera', { timeout: 240_000 }, async () => {
    const fallos = await cortarTodo(async () => {
      const c = await cliente('net');
      await desdeAqui(async () => {
        await conectar(c);
        for (let h = 1; h <= 6; h++) {
          terminar();
          await altasTick(Date.now() + h * 60 * MINUTO);
        }
        anadirRegistros(c);
        await pasadas(c.altaId);
      });
      return c;
    });
    expect(fallos).toEqual({});
  });
});

describe('todo a la vez', () => {
  // La tarea, el cliente en su página y «Reintentar» del panel pueden coincidir en el mismo minuto.
  const aLaVez = (c: Cliente, ahora: number) =>
    Promise.all([
      altasTick(ahora),
      avanzarAlta(c.altaId),
      pedir(c),
      vista(c),
      post(`/api/altas-web/${c.altaId}/reintentar`, admin),
      altasTick(ahora),
      avanzarAlta(c.altaId),
      pedir(c),
    ]);

  it('dominio incluido: un dominio, una tienda, una clave, un acceso y un correo final', { timeout: 60_000 }, async () => {
    const c = await cliente('es');
    const compras = reg.compras.length;
    for (let h = 0; h <= 48 && getAlta(c.altaId)!.estado !== 'hecho'; h++) {
      terminar();
      await aLaVez(c, Date.now() + h * 60 * MINUTO);
    }
    // Y otra vez con todo terminado: nada se repite.
    await aLaVez(c, Date.now() + 49 * 60 * MINUTO);
    expect(defectos(c)).toEqual([]);
    expect(reg.compras.slice(compras)).toEqual([c.dominio]);
    expect(correosA(c.email, 'ya están activos')).toHaveLength(1);
    expect(eventosDeAlta(c.altaId).filter((e: Json) => e.tipo === 'tienda' || e.tipo === 'tienda_acceso' || e.tipo === 'hecho')).toHaveLength(3);
    expect(workspaceAllocation(c.ws)).toMatchObject({ projects: 1, services: 2 });
  });

  it('dominio propio: lo mismo, con los registros añadidos a mitad', { timeout: 60_000 }, async () => {
    const c = await cliente('net');
    await Promise.all([conectar(c), altasTick(Date.now()), avanzarAlta(c.altaId)]);
    const ronda = () => Promise.all([altasTick(Date.now()), avanzarAlta(c.altaId), vista(c), post(`/api/altas-web/${c.altaId}/reintentar`, admin), altasTick(Date.now())]);
    for (let h = 1; h <= 6; h++) {
      terminar();
      await ronda();
      await altasTick(Date.now() + h * 60 * MINUTO);
    }
    anadirRegistros(c);
    for (let h = 7; h <= 54 && getAlta(c.altaId)!.estado !== 'hecho'; h++) {
      terminar();
      await Promise.all([ronda(), altasTick(Date.now() + h * 60 * MINUTO)]);
    }
    await ronda();
    expect(defectos(c)).toEqual([]);
    expect(correosA(c.email, 'ya están activos')).toHaveLength(1);
    expect(workspaceAllocation(c.ws)).toMatchObject({ projects: 1, services: 2 });
  });
});

describe('lo que falla', () => {
  it('un despliegue fallido se repite; a la tercera lo mira una persona, y «Reintentar» la termina', async () => {
    const c = await cliente('es');
    despliegues.fallan = 3;
    await pedir(c);
    await pasadas(c.altaId, 8);
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'atencion', ultimo_error: 'La base de datos no se ha podido desplegar: Sin conexión con GitHub.' });
    expect((await post(`/api/altas-web/${c.altaId}/reintentar`, admin)).status).toBe(200);
    await pasadas(c.altaId);
    expect(defectos(c)).toEqual([]);
  });

  it('la tienda no puede enviar el acceso: el alta no termina sin él', async () => {
    const c = await cliente('es');
    tienda.falla = true;
    await pedir(c);
    await pasadas(c.altaId, 4);
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'publicando', ultimo_error: 'La tienda no ha podido enviar al cliente su correo de acceso.' });
    expect(correosA(c.email, 'ya están activos')).toHaveLength(0);
    tienda.falla = false;
    await pasadas(c.altaId);
    expect(defectos(c)).toEqual([]);
  });

  it('sin memoria libre en el servidor no se crea nada: espera y avisa', async () => {
    const c = await cliente('es');
    vi.mocked(os.freemem).mockReturnValue(700 * 1024 ** 2);
    await pedir(c);
    expect(getAlta(c.altaId)).toMatchObject({ servicio_id: null, ultimo_error: 'El servidor tiene 700 MB de memoria libre y una tienda nueva necesita 1536 MB.' });
    vi.mocked(os.freemem).mockReturnValue(8 * 1024 ** 3);
    await pasadas(c.altaId);
    expect(defectos(c)).toEqual([]);
  });

  it('con la factura devuelta no se compra el dominio incluido', async () => {
    const c = await cliente('es');
    negocioRun("UPDATE workspace_invoices SET status = 'issued' WHERE id = ?", getQuote(getAlta(c.altaId)!.quote_id)!.deposit_invoice_id);
    expect(await pedir(c)).toMatchObject({ status: 503 });
    expect(reg.compras).not.toContain(c.dominio);
    expect(getAlta(c.altaId)).toMatchObject({ modo: 'pendiente', estado: 'esperando_dominio' });
  });

  it('una cuenta sin sitio se amplía lo justo, y se anota', async () => {
    const c = await cliente('es');
    updateWorkspace(c.ws, { cpu_cores: 0.5, memory_mb: 256, max_projects: 1, max_services: 1 });
    await pedir(c);
    await pasadas(c.altaId);
    expect(defectos(c)).toEqual([]);
    expect(getWorkspace(c.ws)).toMatchObject({ cpu_cores: 2.5, memory_mb: 1024, max_projects: 1, max_services: 2 });
    expect(eventosDeAlta(c.altaId).filter((e: Json) => e.tipo === 'cuota')).toHaveLength(1);
  });

  it('si el cliente elimina su tienda, no se monta otra ni crece su cuenta: lo decide una persona', async () => {
    const c = await cliente('net');
    updateWorkspace(c.ws, { cpu_cores: 2.5, memory_mb: 1024, max_projects: 1, max_services: 2 });
    await conectar(c);
    await pasadas(c.altaId, 3);
    const proyecto = getAlta(c.altaId)!.proyecto_id!;
    const eliminar = (tipo?: string) => listServices(proyecto).filter((s) => !tipo || s.type === tipo).forEach((s) => deleteService(s.id));
    const cuota = () => getWorkspace(c.ws);
    const antes = cuota();
    eliminar();
    await pasadas(c.altaId, 4);
    expect(listServices(proyecto)).toEqual([]);
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'atencion', ultimo_error: expect.stringContaining('ya no existe') });
    // Con el sitio ocupado, ni siquiera el reintento la amplía.
    updateWorkspace(c.ws, { cpu_cores: 0.5 });
    await post(`/api/altas-web/${c.altaId}/reintentar`, admin);
    expect(listServices(proyecto)).toEqual([]);
    expect(cuota()).toMatchObject({ cpu_cores: 0.5, memory_mb: antes!.memory_mb, max_services: antes!.max_services });
    // Con sitio, «Reintentar» la monta una vez; si vuelve a desaparecer, se vuelve a parar.
    updateWorkspace(c.ws, { cpu_cores: 2.5 });
    await post(`/api/altas-web/${c.altaId}/reintentar`, admin);
    expect(listServices(proyecto)).toHaveLength(2);
    eliminar('git');
    await pasadas(c.altaId, 4);
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'atencion', ultimo_error: expect.stringContaining('ya no existe') });
    // Con la base de datos anterior todavía ahí, no se crea otra al lado.
    await post(`/api/altas-web/${c.altaId}/reintentar`, admin);
    expect(getAlta(c.altaId)!.ultimo_error).toContain('conserva la base de datos');
    eliminar();
    await post(`/api/altas-web/${c.altaId}/reintentar`, admin);
    anadirRegistros(c);
    await pasadas(c.altaId);
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'hecho' });
    expect(cuota()).toMatchObject({ cpu_cores: 2.5, memory_mb: 1024, max_projects: 1, max_services: 2 });
  });

  it('con el cobro retirado después de empezar, la tienda espera; cobrada otra vez, termina', async () => {
    const c = await cliente('net');
    const factura = getQuote(getAlta(c.altaId)!.quote_id)!.deposit_invoice_id;
    negocioRun("UPDATE workspace_invoices SET status = 'issued' WHERE id = ?", factura);
    await conectar(c);
    await pasadas(c.altaId, 3);
    expect(getAlta(c.altaId)).toMatchObject({ servicio_id: null, ultimo_error: 'La factura de la tienda no está cobrada: la tienda no se monta hasta que lo esté.' });
    negocioRun("UPDATE workspace_invoices SET status = 'paid' WHERE id = ?", factura);
    anadirRegistros(c);
    await pasadas(c.altaId);
    expect(defectos(c)).toEqual([]);
  });

  it('con un correo que WordPress cambiaría, no se monta: el acceso llegaría a otra persona', async () => {
    const c = await cliente('es');
    negocioRun("UPDATE users SET email = 'peña@negocio.test' WHERE email = ?", c.email);
    await pedir(c);
    await pasadas(c.altaId, 2);
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'atencion', servicio_id: null, ultimo_error: expect.stringContaining('caracteres que su tienda no admite') });
  });
});

describe('la plantilla es de Nubimio', () => {
  const cfg = { repoUrl: 'https://github.com/NkrowOne/skyway-tools', branch: 'main', rootDir: 'tienda', origenAdmin: true, port: 80, domains: ['a.es'] } as GitConfig;
  it('un cliente no puede publicar otra carpeta ni otra rama; sí cambiar lo demás', () => {
    expect(cambiaPlantilla(cfg, { ...cfg, rootDir: '' })).toBe(true);
    expect(cambiaPlantilla(cfg, { ...cfg, branch: 'otra' })).toBe(true);
    expect(cambiaPlantilla(cfg, { ...cfg, builder: 'static' })).toBe(true);
    expect(cambiaPlantilla(cfg, { ...cfg, domains: ['b.es'] })).toBe(false);
    expect(cambiaPlantilla({ ...cfg, origenAdmin: false }, { ...cfg, rootDir: '' })).toBe(false);
  });

  it('faltan datos en la cuenta: la tienda se crea y los pide su asistente', () => {
    const ws = { name: 'Ana', billing_address: null, billing_tax_id: null, contact_phone: null } as never;
    expect(JSON.parse(datosTienda({ negocio: 'Ana' }, ws, 'info@a.es'))).toMatchObject({ codigoPostal: '', legal: { titular: 'Ana', nif: '', domicilio: '' } });
  });
});
