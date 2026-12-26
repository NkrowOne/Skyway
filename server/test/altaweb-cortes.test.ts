/**
 * El alta aguanta un corte en cualquier punto (`altaweb.ts`). Cada operación de
 * fuera (Mailway, registrador, archivos de la web, despliegue, DNS y correo) se
 * corta una vez, antes de hacerse o justo después (hecha, pero sin respuesta), y
 * el alta tiene que terminar igual: un dominio, una web entera y desplegada, un
 * buzón y el cliente con su enlace. Todo simulado: ninguna prueba sale a la red.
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
    registrarDominio: (i: { dominio: string; maxCents: number }) =>
      corte.op('compra', () => {
        reg.alComprar?.();
        if (reg.error) throw new real.RegistradorError(reg.error.mensaje, reg.error.code as never, reg.error.reintentable);
        // Idempotente, como el de verdad: el que ya es nuestro no se vuelve a pagar.
        if (!reg.compras.includes(i.dominio)) reg.compras.push(i.dominio);
        reg.maximos.push(i.maxCents);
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

const sonda = vi.hoisted(() => ({ responde: true }));
vi.mock('../src/sondaweb', () => ({ webResponde: async () => sonda.responde }));

/** Despliegues pedidos de cada servicio. */
const despliegues = vi.hoisted(() => new Map<string, number>());
vi.mock('../src/sitios', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/sitios')>();
  return { ...real, escribirArchivo: (...args: Parameters<typeof real.escribirArchivo>) => corte.op(`archivo ${args[1]}`, () => real.escribirArchivo(...args)) };
});
vi.mock('../src/deploy/deployer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/deploy/deployer')>();
  return {
    ...real,
    triggerDeploy: (serviceId: string) => {
      const toca = ++corte.n === corte.en;
      corte.hechas.push('despliegue');
      if (toca && corte.modo !== 'después') throw new Error('corte antes de despliegue');
      despliegues.set(serviceId, (despliegues.get(serviceId) ?? 0) + 1);
      if (toca) throw new Error('corte después de despliegue');
      return { id: 'dep_1', service_id: serviceId } as never;
    },
  };
});

import { alCobrarDominio, altasTick, cancelarAlta, getAlta, listAltas } from '../src/altaweb';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { closeDb, createDeployment, createProject, createService, createUser, initDb, insertApiToken, insertPortalKey, listServices, listWorkspaceAlerts, negocioAll, negocioRun, setSetting, updateDeployment } from '../src/db';
import { MAILWAY_SETTING, createDomain, createMailbox, ensureClient, resetMailwayCaches, workspaceExternalRef } from '../src/mailway';
import { generatePortalKey } from '../src/portalauth';
import { runProvisionJobs } from '../src/provision';
import { getQuote, quotePublicUrl, quotesTick } from '../src/quotes';
import { MAX_BYTES_SITIO, escribirArchivo, listarSitio } from '../src/sitios';
import type { ImageConfig } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

type Json = any;

const MINUTO = 60_000;
const ARCHIVOS = ['aviso-legal.html', 'css/estilo.css', 'index.html', 'robots.txt', 'sitemap.xml'];
let app: FastifyInstance;
/** Mailway detenido, visto desde su dirección pública. */
let sinMailway = false;
let admin: Record<string, string>;
let portal: Record<string, string>;
const prod: Record<string, string> = {};

async function post(url: string, headers: Record<string, string>, body: unknown = {}): Promise<{ status: number; json: Json }> {
  // Una dirección por cliente: el límite de peticiones es por persona.
  const r = await app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body), remoteAddress: `10.0.${serie >> 8}.${serie & 255}` });
  return { status: r.statusCode, json: r.json() };
}

let serie = 0;
/** Un cliente que ha pagado, con el aviso legal de su web confirmado. */
async function cliente(conDominio: boolean, nombre?: string): Promise<{ altaId: string; token: string; email: string; dominio: string; ws: string }> {
  const n = ++serie;
  const email = `corte${n}@negocio.test`;
  const lines = [{ label: 'Web', qty: 1, unitCents: 12000, period: 'once', productId: prod.web }];
  if (conDominio) lines.push({ label: 'Dominio', qty: 1, unitCents: 1200, period: 'once', productId: prod.dominio });
  const q = await post('/api/quotes', admin, { customerName: nombre ?? `Negocio ${n}`, title: 'Web', email, phone: '600 123 456', lines, propuestaSlug: 'panaderia' });
  expect(q.status, JSON.stringify(q.json)).toBe(201);
  const id = q.json.quote.id as string;
  await post(`/api/quotes/${id}/send`, admin, { sendEmail: false });
  const fila = getQuote(id)!;
  const enlace = quotePublicUrl(fila)!.split('/presupuesto/')[1];
  const acepta = { version: fila.version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL };
  expect((await post(`/api/portal/quotes/by-token/${enlace}/accept`, portal, acepta)).status).toBe(200);
  expect((await post(`/api/quotes/${id}/paid`, admin)).status).toBe(200);
  await runProvisionJobs({ force: true });
  const alta = listAltas().find((a) => a.quote_id === id)!;
  // La revisión completa: sin ella el alta no publica la web.
  expect((await post(`/api/altas-web/${alta.id}/revisada`, admin)).status).toBe(200);
  const token = smtp.enviados.filter((m) => m.to === email).map((m) => /\/dominio\/([A-Za-z0-9_-]{43})/.exec(m.html)?.[1]).find(Boolean)!;
  expect(token).toBeTruthy();
  const aviso = await post(`/api/portal/altas/${token}/aviso`, portal, { domicilio: 'Calle Mayor 1, 28001 Madrid', registrales: 'Registro Mercantil de Madrid, tomo 1, folio 2, hoja M-3', autorizada: false, regulada: false });
  expect(aviso.status, JSON.stringify(aviso.json)).toBe(200);
  return { altaId: alta.id, token, email, dominio: `negocio${n}${conDominio ? '.es' : '.net'}`, ws: alta.workspace_id };
}

/** Las pasadas de los dos días siguientes, una cada hora. */
async function pasadas(altaId: string, horas = 48): Promise<void> {
  for (let h = 1; h <= horas && getAlta(altaId)!.estado !== 'hecho'; h++) await altasTick(Date.now() + h * 60 * MINUTO);
}

/** Lo que no ha quedado bien; vacío si el alta ha terminado entera. */
async function defectos(c: { altaId: string; email: string; dominio: string }): Promise<string[]> {
  const a = getAlta(c.altaId)!;
  const mal: string[] = [];
  if (a.estado !== 'hecho') mal.push(`estado ${a.estado} (${a.ultimo_error ?? 'sin error'})`);
  const servicios = a.proyecto_id ? listServices(a.proyecto_id) : [];
  if (servicios.length !== 1) mal.push(`${servicios.length} webs`);
  if (a.servicio_id) {
    const files = (await listarSitio(a.servicio_id)).files.map((f) => f.path).sort();
    if (JSON.stringify(files) !== JSON.stringify(ARCHIVOS)) mal.push(`archivos: ${files.join(', ') || 'ninguno'}`);
    if (!despliegues.has(a.servicio_id)) mal.push('sin desplegar');
  }
  if (!dns.ok.has(c.dominio)) mal.push('sin DNS');
  const buzones = mw.mailboxes.filter((b) => b.domain === c.dominio);
  if (buzones.length !== 1) mal.push(`${buzones.length} buzones`);
  if (!smtp.enviados.some((m) => m.to === c.email && m.html.includes('Crear mi contraseña') && m.html.includes('/dominio/'))) mal.push('el cliente no ha recibido el enlace para crear su contraseña');
  if (!smtp.enviados.some((m) => m.to === c.email && m.subject.startsWith('Tu web y tu correo ya están activos'))) mal.push('sin correo final');
  return mal;
}

/** Repite el recorrido cortando cada operación, antes y después de hacerse. */
async function cortarTodo(recorrer: () => Promise<{ altaId: string; email: string; dominio: string }>): Promise<Record<string, string[]>> {
  corte.en = 0;
  const base = await recorrer();
  expect(await defectos(base), 'sin cortes').toEqual([]);
  const operaciones = [...corte.hechas];
  expect(operaciones.length).toBeGreaterThan(8);
  const fallos: Record<string, string[]> = {};
  for (let en = 1; en <= operaciones.length; en++) {
    for (const modo of ['antes', 'después', 'sin mailway'] as const) {
      if (modo === 'sin mailway' && !operaciones[en - 1].includes('/api/')) continue;
      corte.modo = modo;
      corte.en = en;
      const c = await recorrer();
      const mal = await defectos(c);
      if (mal.length > 0) fallos[`${en}. ${modo}: ${operaciones[en - 1]}`] = mal;
    }
  }
  return fallos;
}

/** Empieza a contar desde aquí, y no lo que haya hecho falta para llegar. */
async function contando<T>(hacer: () => Promise<T>): Promise<T> {
  corte.n = 0;
  corte.hechas = [];
  return hacer();
}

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
  for (const [clave, kind] of [['web', 'web'], ['dominio', 'domain']] as const) {
    const r = await post('/api/products', admin, { name: clave, priceCents: 1200, provision: { kind } });
    prod[clave] = r.json.product.id;
  }
  const proyecto = createProject('Maquetas', 'maquetas');
  const cfg: ImageConfig = { image: 'nginx:stable-alpine', port: 80, staticSite: {}, healthcheckPath: '/.skyway/health', domains: ['panaderia.propuestas.example.com'] };
  const maqueta = createService(proyecto.id, 'maqueta-panaderia', 'maqueta-panaderia', 'image', cfg).id;
  const subir = (ruta: string, texto: string) => escribirArchivo(maqueta, ruta, Buffer.from(texto, 'utf8'), { bytesSitio: MAX_BYTES_SITIO });
  await subir('index.html', '<!DOCTYPE html><html><head><title>Panadería</title></head><body><h1>Panadería</h1></body></html>');
  await subir('css/estilo.css', 'body{color:#131928}');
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
  sinMailway = false;
  mw.exigirPlan = false;
  smtp.caido = false;
  sonda.responde = true;
  reg.error = null;
  reg.precios.clear();
  reg.ocupados.clear();
  dns.error = false;
  mw.down = false;
  mw.requireOwnership = false;
});

describe('un corte en cada paso', () => {
  // Un plan con lo justo: al repetir, Mailway dice que está completo antes que el nombre existe.
  const planes = mw.plans;
  beforeEach(() => {
    mw.plans = planes.map((p) => ({ ...p, maxDomains: 1, maxMailboxes: 1 }));
    mw.exigirPlan = true;
  });
  afterEach(() => void (mw.plans = planes));

  it('dominio nuevo: siempre termina entero', { timeout: 240_000 }, async () => {
    const fallos = await cortarTodo(async () => {
      const en = corte.en;
      corte.en = 0;
      const c = await cliente(true);
      corte.en = en;
      await contando(async () => {
        await post(`/api/portal/altas/${c.token}/elegir`, portal, { dominio: c.dominio });
        await pasadas(c.altaId);
      });
      corte.en = 0;
      return c;
    });
    expect(fallos).toEqual({});
  });

  it('dominio propio: siempre termina entero', { timeout: 240_000 }, async () => {
    const fallos = await cortarTodo(async () => {
      const en = corte.en;
      corte.en = 0;
      const c = await cliente(false);
      mw.requireOwnership = true;
      mw.dnsDelDominio.set(c.dominio, { txt: true });
      corte.en = en;
      await contando(async () => {
        await post(`/api/portal/altas/${c.token}/propio`, portal, { dominio: c.dominio });
        for (let i = 0; i < 3 && getAlta(c.altaId)!.estado === 'esperando_dominio'; i++) await post(`/api/portal/altas/${c.token}/propio`, portal, { dominio: c.dominio });
        await post(`/api/portal/altas/${c.token}/buzones`, portal, { buzones: ['hola'] });
        await altasTick(Date.now() + 60 * MINUTO);
        await altasTick(Date.now() + 120 * MINUTO);
        // El cliente cambia los registros cuando los recibe.
        mw.dnsDelDominio.set(c.dominio, { txt: true, mx: true });
        dns.ok.add(c.dominio);
        await pasadas(c.altaId);
      });
      corte.en = 0;
      return c;
    });
    expect(fallos).toEqual({});
  });
});

const elegir = (c: { token: string }, dominio: string) => post(`/api/portal/altas/${c.token}/elegir`, portal, { dominio });
const vista = async (c: { token: string }): Promise<Json> => (await app.inject({ method: 'GET', url: `/api/portal/altas/${c.token}`, headers: portal })).json().alta;
const correosA = (email: string, asunto: string) => smtp.enviados.filter((m) => m.to === email && m.subject.includes(asunto));
const avisosA = (asunto: string, negocio: string) => smtp.enviados.filter((m) => m.to === 'hola@nubimio.test' && m.subject.includes(asunto) && m.subject.includes(negocio));
const alertas = (ws: string) => listWorkspaceAlerts(ws).filter((x) => x.type === 'alta_web' && !x.resolved_at);
const negocio = (altaId: string) => getAlta(altaId)!.negocio;
/** Como si la publicación llevara ese tiempo en marcha. */
const publicandoDesde = (altaId: string, horas: number) => negocioRun('UPDATE altas_web SET publicando_at = ? WHERE id = ?', Date.now() - horas * 60 * MINUTO, altaId);

describe('el dominio elegido se pierde antes de comprarlo', () => {
  it('ocupado: el cliente recibe otros nombres y termina con el segundo', async () => {
    const c = await cliente(true);
    reg.error = { mensaje: 'El dominio ya no está disponible.', code: 'no_disponible', reintentable: false };
    await elegir(c, c.dominio);
    reg.ocupados.add(c.dominio);
    const a = getAlta(c.altaId)!;
    expect(a).toMatchObject({ estado: 'esperando_dominio', dominio: null, intentos: 0 });
    expect(alertas(c.ws)).toHaveLength(0);
    expect(await vista(c)).toMatchObject({ puedeElegir: true, nombrePerdido: c.dominio });
    const correo = correosA(c.email, 'Elige otro dominio para tu web');
    expect(correo).toHaveLength(1);
    expect(correo[0].text).toMatch(new RegExp(`El dominio que elegiste, ${c.dominio}, ya no está disponible\\. No se ha comprado\\. Puedes elegir otro, .* para que te devolvamos el importe del dominio\\.`));

    reg.error = null;
    expect((await elegir(c, `otro-${c.dominio}`)).status).toBe(200);
    await pasadas(c.altaId);
    expect(await defectos({ ...c, dominio: `otro-${c.dominio}` })).toEqual([]);
    expect(reg.compras).not.toContain(c.dominio);
  });

  it('ocupado y pulsado dos veces a la vez: un solo intento de compra y un solo correo', async () => {
    const c = await cliente(true);
    let intentos = 0;
    reg.alComprar = () => intentos++;
    reg.error = { mensaje: 'El dominio ya no está disponible.', code: 'no_disponible', reintentable: false };
    // Las dos comprueban el nombre a la vez, y la segunda termina cuando la primera ya lo ha perdido.
    let primera: Promise<unknown> = Promise.resolve();
    let comprobaciones = 0;
    reg.alComprobar = async () => {
      const mia = ++comprobaciones;
      if (mia === 1) await vi.waitFor(() => expect(comprobaciones).toBe(2));
      if (mia === 2) await primera;
    };
    primera = elegir(c, c.dominio);
    const segunda = await elegir(c, c.dominio);
    reg.alComprobar = null;
    reg.alComprar = null;
    reg.error = null;
    expect(segunda).toMatchObject({ status: 409, json: { code: 'dominio_ocupado' } });
    expect(intentos).toBe(1);
    expect(correosA(c.email, 'Elige otro dominio')).toHaveLength(1);
    // Más tarde sí puede volver a intentarlo: quizá ya esté libre.
    expect((await elegir(c, c.dominio)).status).toBe(200);
    await pasadas(c.altaId);
    expect(await defectos(c)).toEqual([]);
  });

  it('con el sobrecoste ya pagado: se descuenta del nombre nuevo y la administración lo sabe', async () => {
    const c = await cliente(true);
    const caro = `caro-${c.dominio}`;
    reg.precios.set(caro, 4000);
    const r = await elegir(c, caro);
    expect(r.json.presupuestoUrl).toBeTruthy();
    const extra = getAlta(c.altaId)!.extra_quote_id!;
    const q = getQuote(extra)!;
    expect((await post(`/api/portal/quotes/by-token/${quotePublicUrl(q)!.split('/presupuesto/')[1]}/accept`, portal, { version: q.version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL })).status).toBe(200);
    reg.error = { mensaje: 'El dominio ya no está disponible.', code: 'no_disponible', reintentable: false };
    expect((await post(`/api/quotes/${extra}/paid`, admin)).status).toBe(200);
    await runProvisionJobs({ force: true });
    reg.error = null;
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'esperando_dominio', sobrecoste_pagado_cents: 2500 });
    await vi.waitFor(() => expect(avisosA('sobrecoste', negocio(c.altaId))).toHaveLength(1));
    expect(correosA(c.email, 'Elige otro dominio')[0].text).toContain('el importe que ya has pagado se aplicará a él');

    // Otro nombre caro, dentro de lo ya pagado: no se le cobra otra vez.
    const otro = `bien-${c.dominio}`;
    reg.precios.set(otro, 3500);
    const s = await elegir(c, otro);
    expect(s.json.presupuestoUrl ?? null).toBeNull();
    await pasadas(c.altaId);
    expect(await defectos({ ...c, dominio: otro })).toEqual([]);
    expect(reg.maximos.at(-1)).toBe(3500);
  });

  it('un nombre ocupado sale de la lista; si no se puede comprobar, no se da por ocupado', async () => {
    const c = await cliente(true);
    const primera = JSON.parse(getAlta(c.altaId)!.opciones)[0].dominio as string;
    reg.ocupados.add(primera);
    expect((await elegir(c, primera)).json.code).toBe('dominio_ocupado');
    expect((await vista(c)).opciones.map((o: Json) => o.dominio)).not.toContain(primera);
    reg.caido = true;
    const r = await elegir(c, c.dominio);
    reg.caido = false;
    expect(r).toMatchObject({ status: 502, json: { code: 'registrador' } });
    expect(getAlta(c.altaId)!.estado).toBe('esperando_dominio');
  });
});

describe('lo que tarda o falla durante días', () => {
  it('sin saldo en el registrador: espera a la recarga y avisa una vez', async () => {
    const c = await cliente(true);
    reg.error = { mensaje: 'Saldo insuficiente en Dondominio.', code: 'saldo', reintentable: true };
    await elegir(c, c.dominio);
    await pasadas(c.altaId, 72);
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'registrando', dominio: c.dominio });
    await vi.waitFor(() => expect(avisosA('se está retrasando', negocio(c.altaId))).toHaveLength(1));
    expect(alertas(c.ws)).toHaveLength(1);
    expect(getAlta(c.altaId)!.siguiente_at! - Date.now()).toBeLessThanOrEqual(30 * MINUTO);
    reg.error = null;
    await pasadas(c.altaId);
    expect(await defectos(c)).toEqual([]);
    expect(alertas(c.ws)).toHaveLength(0);
  });

  it.each([
    ['el DNS de la web no se puede crear', () => (dns.error = true), () => (dns.error = false), 'todavía no apunta a este servidor'],
    ['la web no responde en su dominio', () => (sonda.responde = false), () => (sonda.responde = true), 'la web no responde'],
  ])('%s: no se dice que está activa, se avisa a las 6 horas y termina al arreglarse', async (_n, romper, arreglar, motivo) => {
    const c = await cliente(true);
    romper();
    await elegir(c, c.dominio);
    await pasadas(c.altaId, 5);
    expect(getAlta(c.altaId)!.estado).toBe('publicando');
    expect(correosA(c.email, 'ya están activos')).toHaveLength(0);
    expect(alertas(c.ws)).toHaveLength(0);
    publicandoDesde(c.altaId, 7);
    await pasadas(c.altaId, 5);
    const avisos = await vi.waitFor(() => { const x = avisosA('se está retrasando', negocio(c.altaId)); expect(x).toHaveLength(1); return x; });
    expect(avisos[0].text).toContain(motivo);
    arreglar();
    await pasadas(c.altaId);
    expect(await defectos(c)).toEqual([]);
    expect(alertas(c.ws)).toHaveLength(0);
  });

  it.each(['sin conexión', '404 de Traefik'])('Mailway detenido (%s): la web se publica igual y el correo continúa cuando vuelve', async (como) => {
    const c = await cliente(true);
    if (como === 'sin conexión') mw.down = true;
    else sinMailway = true;
    await elegir(c, c.dominio);
    await pasadas(c.altaId, 5);
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'publicando', mail_domain_id: null });
    expect(getAlta(c.altaId)!.web_at).toBeTruthy();
    await vi.waitFor(() => expect(avisosA('se está retrasando', negocio(c.altaId))).toHaveLength(1));
    sinMailway = false;
    mw.down = false;
    await pasadas(c.altaId);
    expect(await defectos(c)).toEqual([]);
  });

  it('Mailway detenido con dominio propio: el cliente conserva sus registros en la página', async () => {
    const c = await cliente(false);
    mw.requireOwnership = true;
    mw.dnsDelDominio.set(c.dominio, {});
    await post(`/api/portal/altas/${c.token}/propio`, portal, { dominio: c.dominio });
    const antes = (await vista(c)).registros;
    expect(antes.length).toBeGreaterThan(0);
    mw.down = true;
    await altasTick(Date.now() + 60 * MINUTO);
    expect((await vista(c)).registros).toEqual(antes);
  });

  // El dominio se crea, se comprueba y recibe sus buzones en el mismo paso: si Mailway deja de
  // contestar en medio, lo guardado es de antes de crearlo y no sirve para seguir.
  it.each([
    ['al comprobar el dominio recién creado', /\/verify$/],
    ['al dar los registros del correo', /\/dns$/],
  ])('Mailway deja de contestar %s: el alta espera y el cliente recibe el MX', async (_caso, ruta) => {
    const c = await cliente(false);
    mw.requireOwnership = true;
    mw.dnsDelDominio.set(c.dominio, {});
    await post(`/api/portal/altas/${c.token}/propio`, portal, { dominio: c.dominio });
    mw.dnsDelDominio.set(c.dominio, { txt: true });
    corte.siempre = ruta;
    await post(`/api/portal/altas/${c.token}/buzones`, portal, { buzones: ['hola'] });
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'esperando_dns', ultimo_error: 'Mailway no ha contestado al comprobar el dominio.' });
    for (let h = 1; h <= 3; h++) await altasTick(Date.now() + h * 60 * MINUTO);
    // El aviso sale sin que el alta lo espere.
    await vi.waitFor(() => expect(avisosA('se está retrasando', negocio(c.altaId))).toHaveLength(1));
    expect(correosA(c.email, 'Activa el correo')).toEqual([]);
    corte.siempre = null;
    await altasTick(Date.now() + 4 * 60 * MINUTO);
    expect(alertas(c.ws)).toHaveLength(0);
    expect(correosA(c.email, 'Activa el correo')).toHaveLength(1);
    expect((await vista(c)).registros).toContainEqual(expect.objectContaining({ tipo: 'MX', nombre: c.dominio, prioridad: 10, valor: 'mail.example.com' }));
    mw.dnsDelDominio.set(c.dominio, { txt: true, mx: true });
    dns.ok.add(c.dominio);
    await pasadas(c.altaId);
    expect(await defectos(c)).toEqual([]);
  });

  it('el correo al cliente no sale: el alta no termina sin él', async () => {
    const c = await cliente(true);
    smtp.caido = true;
    await elegir(c, c.dominio);
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'publicando', intentos: 1 });
    smtp.caido = false;
    await pasadas(c.altaId);
    expect(await defectos(c)).toEqual([]);
    expect(correosA(c.email, 'ya están activos')).toHaveLength(1);
  });

  it('un despliegue fallido se repite', async () => {
    const c = await cliente(true);
    sonda.responde = false;
    await elegir(c, c.dominio);
    const servicio = getAlta(c.altaId)!.servicio_id!;
    expect(despliegues.get(servicio)).toBe(1);
    const dep = createDeployment(servicio, 'initial');
    updateDeployment(dep.id, { status: 'failed', error: 'Sin conexión con el registro de imágenes.', finished_at: Date.now() });
    await altasTick(Date.now() + 60 * MINUTO);
    expect(despliegues.get(servicio)).toBe(2);
    expect(getAlta(c.altaId)!.ultimo_error).toContain('Sin conexión con el registro de imágenes');
    updateDeployment(dep.id, { status: 'success', error: null });
    sonda.responde = true;
    await pasadas(c.altaId);
    expect(await defectos(c)).toEqual([]);
  });
});

describe('el cliente sabe que se retrasa', () => {
  const TARDA = 'tardará más de lo previsto';

  it('sin saldo: su página lo dice en cuanto lo sabe la administración, y a las 24 horas recibe un solo correo', async () => {
    const c = await cliente(true);
    reg.error = { mensaje: 'Saldo insuficiente en Dondominio.', code: 'saldo', reintentable: true };
    await elegir(c, c.dominio);
    expect((await vista(c)).retrasada).toBe(false);
    await pasadas(c.altaId, 20);
    expect((await vista(c)).retrasada).toBe(true);
    expect(correosA(c.email, TARDA)).toHaveLength(0);
    await pasadas(c.altaId, 72);
    const correos = correosA(c.email, `Tu web ${TARDA}`);
    expect(correos).toHaveLength(1);
    expect(correos[0].text).toContain(`en ${c.dominio} está tardando más de lo habitual`);
    expect(correos[0].html).toContain(`/dominio/${c.token}`);
    reg.error = null;
    await pasadas(c.altaId);
    expect(await defectos(c)).toEqual([]);
    expect(correosA(c.email, TARDA)).toHaveLength(1);
  });

  it('detenida por un fallo nuestro: también se le escribe; si espera algo de él, no', async () => {
    const [nuestra, suya] = [await cliente(true), await cliente(true)];
    const detener = (altaId: string, motivo: string) => {
      negocioRun("UPDATE altas_web SET estado = 'atencion', ultimo_error = ?, siguiente_at = NULL WHERE id = ?", motivo, altaId);
      negocioRun("INSERT INTO altas_web_eventos (id, alta_id, tipo, mensaje, created_at) VALUES (?, ?, 'atencion', ?, ?)", `ev_${altaId}`, altaId, motivo, Date.now());
    };
    detener(nuestra.altaId, 'El despliegue de la web ha fallado.');
    detener(suya.altaId, 'El cliente no ha elegido dominio en 14 días.');
    await altasTick(Date.now() + 23 * 60 * MINUTO);
    expect(correosA(nuestra.email, TARDA)).toHaveLength(0);
    await altasTick(Date.now() + 25 * 60 * MINUTO);
    await altasTick(Date.now() + 26 * 60 * MINUTO);
    expect(correosA(nuestra.email, TARDA)).toHaveLength(1);
    expect(correosA(suya.email, TARDA)).toHaveLength(0);
  });
});

describe('un nombre de negocio extremo', () => {
  it('un emoji en el límite de 80 caracteres no se parte: el buzón se crea', async () => {
    const c = await cliente(true, `${'P'.repeat(79)}💇‍♀️`);
    await elegir(c, c.dominio);
    await pasadas(c.altaId);
    expect(getAlta(c.altaId)!.estado).toBe('hecho');
    expect(mw.mailboxes.find((b) => b.domain === c.dominio)!.displayName).toBe('P'.repeat(79));
  });
});

describe('lo que hace una persona a la vez', () => {
  it('un buzón que el cliente ya utilizaba conserva su contraseña', async () => {
    const c = await cliente(true);
    sonda.responde = false;
    mw.down = true;
    await elegir(c, c.dominio);
    mw.down = false;
    // Mientras tanto, el correo de la cuenta ya tenía ese buzón, configurado.
    const cli = await ensureClient({ externalRef: workspaceExternalRef(c.ws), name: 'Cliente' });
    const { domain } = await createDomain(cli.client.id, c.dominio, {});
    const { mailbox } = await createMailbox({ domainId: domain.id, localPart: 'info', displayName: 'Ana' });
    mw.mailboxes.find((b) => b.id === mailbox.id)!.configuredAt = 1;
    sonda.responde = true;
    const desde = mw.calls.length;
    await pasadas(c.altaId);
    expect(getAlta(c.altaId)).toMatchObject({ estado: 'hecho', buzon_id: mailbox.id });
    expect(mw.calls.slice(desde).filter((x) => x.path.includes('/password'))).toHaveLength(0);
    expect(mw.mailboxes.filter((b) => b.domain === c.dominio)).toHaveLength(1);
  });

  it('cancelada mientras se compra el dominio: no se vuelve a abrir', async () => {
    const c = await cliente(true);
    reg.alComprar = () => cancelarAlta(c.altaId);
    await elegir(c, c.dominio);
    reg.alComprar = null;
    await pasadas(c.altaId, 5);
    expect(getAlta(c.altaId)!.estado).toBe('cancelada');
    expect(correosA(c.email, 'ya están activos')).toHaveLength(0);
  });

  it('«dominio nuevo» pulsado dos veces a la vez: un solo presupuesto', async () => {
    const c = await cliente(false);
    const antes = correosA(c.email, 'resupuesto').length;
    const r = await Promise.all([post(`/api/portal/altas/${c.token}/nuevo`, portal, { extension: 'es' }), post(`/api/portal/altas/${c.token}/nuevo`, portal, { extension: 'com' })]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
    const extras = negocioAll<{ id: string }>("SELECT id FROM quotes WHERE workspace_id = ? AND id <> ? AND status <> 'cancelled'", c.ws, getAlta(c.altaId)!.quote_id!);
    expect(extras.map((q) => q.id)).toEqual([getAlta(c.altaId)!.extra_quote_id]);
    expect(correosA(c.email, 'resupuesto').slice(antes).filter((m) => m.subject.startsWith('Tu presupuesto'))).toHaveLength(1);
  });

  it('«dominio nuevo» con el correo caído: su presupuesto llega cuando vuelve, una sola vez', async () => {
    const c = await cliente(false);
    const suyos = () => correosA(c.email, 'resupuesto').filter((m) => m.subject.startsWith('Tu presupuesto')).length;
    const antes = suyos();
    smtp.caido = true;
    expect((await post(`/api/portal/altas/${c.token}/nuevo`, portal, { extension: 'es' })).status).toBe(200);
    smtp.caido = false;
    expect(suyos()).toBe(antes);
    await quotesTick();
    await quotesTick();
    expect(suyos()).toBe(antes + 1);
    expect(getQuote(getAlta(c.altaId)!.extra_quote_id!)).toMatchObject({ status: 'sent', envio_pendiente: 0 });
  });

  it('un dominio cobrado que ningún alta espera avisa siempre a la administración', async () => {
    const c = await cliente(false);
    await post(`/api/portal/altas/${c.token}/nuevo`, portal, { extension: 'es' });
    const extra = getAlta(c.altaId)!.extra_quote_id!;
    negocioRun('UPDATE altas_web SET extra_quote_id = NULL WHERE id = ?', c.altaId);
    await alCobrarDominio(extra, c.ws);
    await alCobrarDominio(extra, c.ws);
    expect(listWorkspaceAlerts(c.ws).filter((x) => x.type === 'quote_alta_extra_tardio')).toHaveLength(1);
  });
});

describe('dominio propio escrito por error', () => {
  const propio = (c: { token: string }, dominio: string) => post(`/api/portal/altas/${c.token}/propio`, portal, { dominio });

  it.each(['gmail.com', 'hotmail.es', 'nubimio.test'])('%s se rechaza y no llega a Mailway', async (dominio) => {
    const c = await cliente(false);
    const r = await propio(c, dominio);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.json.code).toBe(dominio === 'nubimio.test' ? 'dominio_en_uso' : 'dominio_publico');
    expect(getAlta(c.altaId)!.estado).toBe('esperando_dominio');
    expect(mw.domains.some((d) => d.domain === dominio)).toBe(false);
  });

  it('no se crea en Mailway hasta comprobar que es suyo, y se puede corregir', async () => {
    const c = await cliente(false);
    const mal = `mal-${c.dominio}`;
    mw.dnsDelDominio.set(mal, {});
    mw.dnsDelDominio.set(c.dominio, {});
    expect((await propio(c, mal)).status).toBe(200);
    await altasTick(Date.now() + 60 * MINUTO);
    expect(mw.domains.some((d) => d.domain === mal)).toBe(false);
    expect(await vista(c)).toMatchObject({ dominio: mal, puedeCorregirDominio: true });

    expect((await propio(c, c.dominio)).status).toBe(200);
    const v = await vista(c);
    expect(v.registros.map((r: Json) => r.nombre)).toEqual([`_mailway.${c.dominio}`]);
    expect(correosA(c.email, `Conecta el dominio ${c.dominio}`)).toHaveLength(1);

    mw.dnsDelDominio.set(c.dominio, { txt: true });
    await altasTick(Date.now() + 60 * MINUTO);
    expect(mw.domains.filter((d) => d.domain === c.dominio)).toHaveLength(1);
    expect((await vista(c)).puedeCorregirDominio).toBe(false);
    expect((await propio(c, mal)).status).toBe(409);
  });
});
