/**
 * Alta automática de la web tras el pago (`altaweb.ts`): el presupuesto con la
 * línea `web` deja un alta al cobrarse; el cliente elige dominio (o da el suyo)
 * desde su enlace o respondiendo al correo; se compra una sola vez y nunca por
 * encima del tope sin cobrar antes el sobrecoste; la maqueta se publica limpia
 * en la cuenta del cliente con su buzón; recordatorios, atención y las rutas de
 * la administración (también con la clave de gestión), que nunca devuelven
 * secretos. Registrador, DNS, despliegue y SMTP están simulados: nunca hay red.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ enviados: [] as { to: string; subject: string; html: string; text: string; replyTo?: string }[], caido: '' }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: Record<string, unknown>, msg: Record<string, unknown>) => {
      if (smtp.caido && msg.to === smtp.caido) throw new Error('No se ha podido enviar');
      smtp.enviados.push(msg as never);
    },
  };
});

const reg = vi.hoisted(() => ({
  precios: new Map<string, number>(),
  ocupados: new Set<string>(),
  compras: [] as { dominio: string; maxCents: number }[],
  caido: false,
  sinRegistrador: false,
  codigo: null as string | null,
  motivoCodigo: 'ok' as string,
}));
vi.mock('../src/registrador', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/registrador')>();
  return {
    ...real,
    registradorConfigurado: () => !reg.sinRegistrador,
    topeDominioCents: () => 1500,
    comprobarDominios: async (dominios: string[]) =>
      dominios.map((d) => ({
        dominio: d,
        libre: !reg.ocupados.has(d),
        precioCents: reg.precios.get(d) ?? 900,
        registrador: d.endsWith('.com') ? 'cloudflare' : 'dondominio',
        premium: false,
      })),
    registrarDominio: async (i: { dominio: string; maxCents: number }) => {
      // Un poco de espera: dos llamadas cruzadas tienen ocasión de pisarse.
      await new Promise((r) => setTimeout(r, 20));
      if (reg.caido) throw new real.RegistradorError('El registrador no responde.', 'red', true);
      reg.compras.push({ dominio: i.dominio, maxCents: i.maxCents });
      return { registrador: i.dominio.endsWith('.com') ? 'cloudflare' : 'dondominio', referencia: 'ref-1', precioCents: reg.precios.get(i.dominio) ?? 900, zonaId: 'zona-1' };
    },
    abrirZonaCliente: async (_d: string, i: { zonaId: string | null; anotar: (p: boolean) => void }) => {
      if (suDns.zonaAjena && !i.zonaId) return null;
      i.anotar(true);
      return { id: suDns.zona, nameServers: suDns.nuestros };
    },
    comprobarZonaCliente: async () => undefined,
    zonaClienteActiva: async (d: string, z: string) => suDns.activas.includes(d) && z === suDns.zona,
    eliminarZonaPendiente: async (d: string) => void suDns.eliminadas.push(d),
    obtenerCodigoTraslado: async () => ({ codigo: reg.codigo, motivo: reg.motivoCodigo }),
    panelRegistradorUrl: (d: string) => `https://dash.cloudflare.com/cuenta/${d}`,
  };
});

// El DNS que tiene hoy el dominio del cliente: nunca se pregunta de verdad.
const suDns = vi.hoisted(() => ({ ns: [] as string[], nuestros: ['ana.ns.cloudflare.com', 'bob.ns.cloudflare.com'], registros: [] as any[], dnssec: false, falla: false, zonaAjena: false, sinRespuesta: false, zona: '', eliminadas: [] as string[], activas: [] as string[] }));
vi.mock('../src/dnspropio', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/dnspropio')>();
  return {
    ...real,
    servidoresActuales: async () => suDns.ns,
    leerServidores: async () => (suDns.sinRespuesta ? null : suDns.ns),
    tieneDnssec: async () => suDns.dnssec,
    leerRegistros: async () => {
      if (suDns.falla) throw new real.DnsPropioError('sin respuesta');
      return suDns.registros;
    },
  };
});

const dns = vi.hoisted(() => ({ ok: new Set<string>() }));
vi.mock('../src/domains', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/domains')>();
  return {
    ...real,
    getServerIp: async () => ({ ip: '203.0.113.10', source: 'configurada' as const }),
    checkDomain: async (domain: string) => ({ domain, status: dns.ok.has(domain) ? 'ok' : 'no_record', resolvedIps: [] }),
  };
});

// El DNS simulado ya apunta aquí: la web contesta.
vi.mock('../src/sondaweb', () => ({ webResponde: async () => true }));

const despliegues = vi.hoisted(() => ({ servicios: [] as string[], corte: false }));
vi.mock('../src/deploy/deployer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/deploy/deployer')>();
  return {
    ...real,
    triggerDeploy: (serviceId: string) => {
      if (despliegues.corte) throw new Error('Skyway se reinicia');
      despliegues.servicios.push(serviceId);
      return { id: `dep_${despliegues.servicios.length}`, service_id: serviceId } as never;
    },
  };
});

const resp = vi.hoisted(() => ({ activas: false, cola: [] as { id: string; de: string; asunto: string; texto: string; recibidaAt: number; autenticado: boolean }[], procesadas: [] as string[] }));
vi.mock('../src/respuestascorreo', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/respuestascorreo')>();
  return {
    ...real,
    respuestasConfiguradas: () => resp.activas,
    buzonRespuestas: () => 'respuestas@nubimio.test',
    leerRespuestas: async () => resp.cola.filter((r) => !resp.procesadas.includes(r.id)),
    marcarProcesada: async (id: string) => {
      resp.procesadas.push(id);
    },
  };
});

import { alCobrarDominio, altasTick, cancelarAlta, conCanonica, enlaceAlta, enviar, getAlta, listAltas, recortarNombre, rehacerCookies, sinPropuesta, urlDePagina } from '../src/altaweb';
import { buildApp } from '../src/app';
import { vistaCorreoCuenta } from '../src/cuentacorreo';
import { contratosPorRevisar, deshacerFin, terminarContrato } from '../src/fincontrato';
import { registrarFinContrato } from '../src/legal';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import {
  closeDb,
  createProject,
  createService,
  createUser,
  getProject,
  getService,
  getWorkspace,
  guardarCaptacionOportunidad,
  initDb,
  insertApiToken,
  insertGestionKey,
  insertPortalKey,
  listAudit,
  listWorkspaceAlerts,
  negocioAll,
  negocioGet,
  negocioRun,
  listSubscriptions,
  setSetting,
  updateProduct,
  updateWorkspace,
} from '../src/db';
import { crearSesionGestion, generateGestionKey, hashGestion } from '../src/gestionauth';
import { MAILWAY_SETTING, ensureClient, resetMailwayCaches, workspaceExternalRef } from '../src/mailway';
import { generatePortalKey } from '../src/portalauth';
import { listProvisionJobs, runProvisionJobs } from '../src/provision';
import { getQuote, quotePublicUrl, saveQuoteSettings } from '../src/quotes';
import { guardarClave, guardarFicha, quitarFicha } from '../src/resenasgoogle';
import { escribirArchivo, leerArchivo, listarSitio, MAX_BYTES_SITIO } from '../src/sitios';
import type { ImageConfig, UserRow } from '../src/types';
import { hashPassword, randomToken, sumarMeses } from '../src/util';
import { guardarSecreto } from '../src/ajustessecretos';
import { CLOUDFLARE_SETTING } from '../src/cloudflareconfig';
import { CF_HOST, cf, cloudflareFetch, reiniciarCloudflare, zona } from './cloudflarefake';
import { MW_BASE, MW_TOKEN, fakeFetch, mw, registroPropiedad } from './mailwayfake';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const DIA = 86_400_000;
let app: FastifyInstance;
let admin: Record<string, string>;
let adminUser: UserRow;
let portal: Record<string, string>;
const prod: Record<string, string> = {};
let maquetaId = '';

async function call(method: 'GET' | 'POST', url: string, headers: Record<string, string>, body?: unknown) {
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
  return { status: r.statusCode, json, raw: r.body };
}

let n = 0;
const nuevoCorreo = () => `cliente${++n}@negocio.test`;
const aceptar = (version: number) => ({ version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true as const, ...ACEPTA_LEGAL });

/** Presupuesto enviado, aceptado por el enlace del cliente y cobrado. Devuelve su id y el correo del cliente. */
async function contratarYCobrar(opts: { conDominio: boolean; maqueta?: string | null; negocio?: string; extra?: Json; cliente?: Json; sinRevisar?: boolean }): Promise<{ quoteId: string; email: string; workspaceId: string }> {
  const email = nuevoCorreo();
  const lineas = [{ label: 'Pack Arranque', qty: 1, unitCents: 12000, period: 'once', productId: prod.web }];
  if (opts.conDominio) lineas.push({ label: 'Dominio nuevo', qty: 1, unitCents: 2000, period: 'once', productId: prod.dominio });
  if (opts.extra) lineas.push(opts.extra);
  let r = await call('POST', '/api/quotes', admin, {
    customerName: opts.negocio ?? 'Panadería Ruiz',
    title: 'Pack Arranque',
    email,
    phone: '600 123 456',
    ...opts.cliente,
    lines: lineas,
    ...(opts.maqueta === null ? {} : { propuestaSlug: opts.maqueta ?? 'panaderia-ruiz' }),
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const id = r.json.quote.id;
  r = await call('POST', `/api/quotes/${id}/send`, admin, { sendEmail: false });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  await pagar(id);
  if (!opts.sinRevisar) await revisar(id);
  return { quoteId: id, email, workspaceId: getQuote(id)!.workspace_id! };
}

/** La revisión completa, que hace una persona o un agente: sin ella el alta no publica la web. */
async function revisar(quoteId: string): Promise<void> {
  const alta = listAltas().find((a) => a.quote_id === quoteId);
  if (alta?.tipo === 'web') await call('POST', `/api/altas-web/${alta.id}/revisada`, admin, {});
}

/** El cliente acepta un presupuesto ya enviado y se registra el cobro; después, lo que queda en segundo plano. */
async function pagar(quoteId: string): Promise<void> {
  const q = getQuote(quoteId)!;
  const token = quotePublicUrl(q)!.split('/presupuesto/')[1];
  let r = await call('POST', `/api/portal/quotes/by-token/${token}/accept`, portal, aceptar(q.version));
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  r = await call('POST', `/api/quotes/${quoteId}/paid`, admin, {});
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  await runProvisionJobs({ force: true });
}

const verAlta = async (token: string) => (await call('GET', `/api/portal/altas/${token}`, portal)).json.alta;
const altaDe = (quoteId: string) => listAltas().find((a) => a.quote_id === quoteId)!;
const correosA = (to: string) => smtp.enviados.filter((m) => m.to === to);

function tokenDe(email: string): string {
  const m = correosA(email)
    .map((c) => /\/dominio\/([A-Za-z0-9_-]{43})/.exec(c.html)?.[1])
    .find(Boolean);
  expect(m, 'el correo lleva el enlace del alta').toBeTruthy();
  return m!;
}

const AVISO = { domicilio: 'Calle del Obrador 3, 28001 Madrid', registrales: 'Registro Mercantil de Madrid, tomo 1, folio 2, hoja M-3', autorizada: false, regulada: false };
const confirmarAviso = (token: string, body: unknown = AVISO) => call('POST', `/api/portal/altas/${token}/aviso`, portal, body);

beforeAll(async () => {
  initDb();
  configurarLegal();
  vi.stubGlobal('fetch', vi.fn((u: Parameters<typeof fakeFetch>[0], i?: RequestInit) => {
    const url = new URL(String(u));
    return url.host === CF_HOST ? cloudflareFetch(url, i) : fakeFetch(u, i);
  }));
  adminUser = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: adminUser.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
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

  const alta = async (body: Record<string, unknown>) => {
    const r = await call('POST', '/api/products', admin, body);
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    return r.json.product.id as string;
  };
  prod.web = await alta({ name: 'Pack Arranque', priceCents: 12000, provision: { kind: 'web' } });
  prod.correoAlta = await alta({ name: 'Solo correo: alta', priceCents: 4900, provision: { kind: 'mail', mailPlanId: 'pln_1' } });
  prod.buzon = await alta({ name: 'Solo correo: buzón al año', billingModel: 'subscription', interval: 'yearly', priceCents: 1500, provision: { kind: 'mailboxes' } });
  prod.dominio = await alta({ name: 'Dominio nuevo', priceCents: 2000, provision: { kind: 'domain' } });

  prod.espacio = await alta({ name: 'Espacio adicional', priceCents: 500, provision: { kind: 'resources', diskMb: 1024 } });

  // La maqueta publicada en el proyecto de maquetas, como la deja el generador.
  const proyecto = createProject('Maquetas', 'maquetas');
  const cfg: ImageConfig = { image: 'nginx:stable-alpine', port: 80, staticSite: { redirecciones: [{ desde: '/productos/*', hacia: '/' }] }, healthcheckPath: '/.skyway/health', domains: ['panaderia-ruiz.propuestas.example.com'] };
  maquetaId = createService(proyecto.id, 'maqueta-panaderia-ruiz', 'maqueta-panaderia-ruiz', 'image', cfg).id;
  const subir = (ruta: string, texto: string) => escribirArchivo(maquetaId, ruta, Buffer.from(texto, 'utf8'), { bytesSitio: MAX_BYTES_SITIO });
  await subir(
    'index.html',
    '<!DOCTYPE html><html><head><title>Panadería</title><!--nubimio:propuesta--><meta name="robots" content="noindex"><!--/nubimio:propuesta--></head><body><!--nubimio:propuesta--><div class="banda">Propuesta de diseño</div><!--/nubimio:propuesta--><h1>Panadería Ruiz</h1></body></html>',
  );
  await subir('propuesta.html', '<!DOCTYPE html><html><head><meta name="nubimio-solo-propuesta"></head><body>Propuesta</body></html>');
  await subir('robots.txt', '# nubimio:solo-propuesta\nUser-agent: *\nDisallow: /\n');
  await subir('404.html', '<!DOCTYPE html><html><head><title>No existe</title></head><body>Esta página no existe</body></html>');
  await subir('css/estilo.css', 'body{color:#131928}');
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});

beforeEach(() => {
  reg.caido = false;
  mw.down = false;
});

describe('inicio tras el cobro', () => {
  it('si el enlace ha caducado, el correo de alta dirige a Ayuda sin exponer el token', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true });
    const a = altaDe(quoteId);
    negocioRun('UPDATE altas_web SET created_at = ? WHERE id = ?', Date.now() - 91 * 86_400_000, a.id);
    expect(await enviar(getAlta(a.id)!, {
      subject: 'Gestión pendiente', label: 'Alta', preheader: 'Continúa tu alta',
      heading: 'Continúa tu alta', paragraphs: ['Conservamos la información del dominio.'],
    }, 'prueba-caducidad')).toBe(true);
    const correo = correosA(email).find((c) => c.subject.includes('Gestión pendiente'))!;
    expect(correo.text).toContain('El enlace de puesta en marcha ha caducado.');
    expect(correo.text).toContain('Conservamos la información del dominio.');
    expect(correo.html).toContain('/clientes/solicitudes');
    expect(correo.html).not.toContain('/dominio/');
  });

  it('retira solo enlaces a esta alta si caduca después de componer el correo', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true });
    const a = altaDe(quoteId);
    const url = enlaceAlta(a)!;
    const eleccion = enlaceAlta(a, 'demo.es')!;
    const pago = 'https://www.nubimio.test/presupuesto/pago-sintetico';
    const web = 'https://demo.test';
    const otro = 'https://www.nubimio.test/dominio/' + 'a'.repeat(43);
    const caducada = { ...a, created_at: Date.now() - 91 * 86_400_000 };
    const correo = {
      subject: 'Alta pendiente', label: 'Alta', preheader: 'Comprueba tu alta',
      heading: 'Continúa tu alta', paragraphs: ['Conservamos los datos.'],
      action: { label: 'Continuar', url: url + '?paso=activar#paso' },
      enlace: { label: 'Ver estado', url },
      choices: [{ label: 'Elegir', url: eleccion }, { label: 'Pagar presupuesto', url: pago }, { label: 'Otro enlace', url: otro }],
      showUrl: true,
    };
    expect(await enviar(caducada, correo, 'prueba-caducidad-tardia')).toBe(true);
    const enviado = correosA(email).find((c) => c.subject.includes('Alta pendiente'))!;
    expect(enviado.html + enviado.text).not.toContain(url);
    expect(enviado.html).toContain('/clientes/solicitudes');
    expect(enviado.html).toContain(pago);
    expect(enviado.html).toContain(otro);
    expect(await enviar(caducada, { ...correo, subject: 'Web publicada', action: { label: 'Ver la web', url: web }, enlace: { label: 'Presupuesto', url: pago } }, 'prueba-caducidad-web')).toBe(true);
    const publicada = correosA(email).find((c) => c.subject.includes('Web publicada'))!;
    expect(publicada.html).toContain(web);
    expect(publicada.html).toContain(pago);
    expect(publicada.html + publicada.text).not.toContain(url);
  });

  it('con «Dominio nuevo»: un alta en modo nuevo, opciones y correo con un botón por nombre', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true });
    const a = altaDe(quoteId);
    expect(a.modo).toBe('nuevo');
    expect(a.estado).toBe('esperando_dominio');
    const opciones = JSON.parse(a.opciones);
    expect(opciones.length).toBeGreaterThan(0);
    expect(opciones.every((o: Json) => o.sobrecosteCents === 0)).toBe(true);
    const correo = correosA(email).find((c) => c.subject.includes('Elige el nombre de tu web'))!;
    expect(correo.subject).toMatch(/\[ALTA-[A-Z0-9]{4,8}\]$/);
    expect(correo.replyTo).toBe('respuestas@nubimio.test');
    // Un botón por opción, que solo abre la confirmación (?elegir=).
    expect((correo.html.match(/\?elegir=/g) ?? []).length).toBe(opciones.length);
    // La dirección en texto solo se repite en los correos de acceso (el del buzón, al final).
    expect(correo.html).not.toContain('copia esta dirección');
    expect(listProvisionJobs({ quoteId }).every((j) => j.status === 'done')).toBe(true);

    // Repetir el trabajo no duplica el alta ni el correo.
    const antes = correosA(email).length;
    await runProvisionJobs({ force: true });
    const { iniciarAltaDesdePresupuesto } = await import('../src/altaweb');
    await iniciarAltaDesdePresupuesto(quoteId, a.workspace_id);
    expect(negocioAll('SELECT id FROM altas_web WHERE quote_id = ?', quoteId)).toHaveLength(1);
    expect(correosA(email).length).toBe(antes);
  });

  it('un dominio comprado conserva la cuota de la única línea anual aceptada de su alta', async () => {
    const prodAnual = await call('POST', '/api/products', admin, {
      name: 'Dominio anual propio', billingModel: 'subscription', interval: 'yearly', priceCents: 1400,
      provision: { kind: 'domain', extension: 'es' },
    });
    expect(prodAnual.status).toBe(201);
    try {
      const { quoteId, workspaceId } = await contratarYCobrar({ conDominio: false, negocio: 'Vinculo Anual', extra: {
        label: 'Dominio anual propio', qty: 1, unitCents: 1400, period: 'yearly', productId: prodAnual.json.product.id,
      } });
      const a = altaDe(quoteId);
      const origen = negocioGet<{ subscription_id: string; linea_id: string }>(
        'SELECT subscription_id, linea_id FROM origen_cuotas_dominio WHERE quote_id = ?', quoteId,
      );
      expect(origen?.subscription_id).toBeTruthy();
      const dominio = JSON.parse(a.opciones)[0].dominio as string;
      // El doble de registrador no guarda filas: reproduce una compra ya confirmada antes de un reinicio.
      negocioRun("INSERT INTO registros_dominio (id, dominio, alta_id, workspace_id, estado, registrador, created_at, updated_at) VALUES (?, ?, ?, ?, 'hecho', 'dondominio', ?, ?)",
        'dom_vinculo_anual', dominio, a.id, workspaceId, Date.now(), Date.now());
      negocioRun("UPDATE altas_web SET dominio = ?, estado = 'registrando', siguiente_at = 1 WHERE id = ?", dominio, a.id);
      await altasTick(Date.now());
      expect(negocioGet('SELECT cuota_id FROM registros_dominio WHERE id = ?', 'dom_vinculo_anual')).toEqual({ cuota_id: origen!.subscription_id });
      expect(altaDe(quoteId).registrador).toBeTruthy();
    } finally {
      updateProduct(prodAnual.json.product.id, { active: 0 });
    }
  });

  it('un presupuesto de 0 € arranca al aceptarlo, sin factura y sin agradecer un pago', async () => {
    const email = nuevoCorreo();
    let r = await call('POST', '/api/quotes', admin, { customerName: 'Sin importe', title: 'Web', email, phone: '600 123 456', depositPct: 0, lines: [{ label: 'Web', qty: 1, unitCents: 0, period: 'once', productId: prod.web }] });
    const id = r.json.quote.id;
    await call('POST', `/api/quotes/${id}/send`, admin, { sendEmail: false });
    const q = getQuote(id)!;
    r = await call('POST', `/api/portal/quotes/by-token/${quotePublicUrl(q)!.split('/presupuesto/')[1]}/accept`, portal, aceptar(q.version));
    expect(r.status, r.raw).toBe(200);
    await runProvisionJobs({ force: true });
    expect(getQuote(id)!.deposit_invoice_id).toBeNull();
    const correo = correosA(email).find((c) => c.subject.includes('¿Tienes ya un dominio'))!;
    expect(correo.text).toContain('Has aceptado el presupuesto.');
    expect(correo.text).not.toContain('recibido tu pago');
  });

  it('sin «Dominio nuevo»: modo pendiente y correo que pregunta por el dominio', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: false });
    const a = altaDe(quoteId);
    expect(a.modo).toBe('pendiente');
    expect(a.estado).toBe('esperando_dominio');
    expect(correosA(email).find((c) => c.subject.includes('¿Tienes ya un dominio'))?.text).toContain('Hemos recibido tu pago.');
  });

  it('con el alta en marcha no se dice que los servicios ya están activos', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true });
    expect(listProvisionJobs({ quoteId }).every((j) => j.status === 'done')).toBe(true);
    expect(correosA(email).some((c) => c.subject.includes('Tus servicios están activos'))).toBe(false);
  });

  it('con otro servicio ya activo, el correo solo anuncia ese y dice que el resto sigue en curso', async () => {
    const { email } = await contratarYCobrar({ conDominio: false, extra: { label: 'Espacio adicional', qty: 1, unitCents: 500, period: 'once', productId: prod.espacio } });
    const avisos = correosA(email).filter((c) => c.subject.includes('Tus servicios están activos'));
    expect(avisos).toHaveLength(1);
    expect(avisos[0].html).toContain('Espacio adicional');
    expect(avisos[0].html).toContain('sigue en curso');
    expect(avisos[0].html).not.toContain('Pack Arranque');
  });
});

describe('página del dominio (portal)', () => {
  it('token malo: 404; bueno: la vista sin nada interno', async () => {
    expect((await call('GET', `/api/portal/altas/${'x'.repeat(43)}`, portal)).status).toBe(404);
    expect((await call('GET', '/api/portal/altas/corto', portal)).status).toBe(404);
    // Sin la clave del portal, nada.
    expect((await call('GET', `/api/portal/altas/${'x'.repeat(43)}`, {})).status).toBe(401);
  });

  it('una maqueta que conserva el aviso de propuesta no se publica', async () => {
    const ruta = 'index.html';
    const original = await leerArchivo(maquetaId, ruta, MAX_BYTES_SITIO);
    await escribirArchivo(maquetaId, ruta, Buffer.from('<!DOCTYPE html><html><head><meta name="robots" content="noindex, nofollow"></head><body>No es la web oficial.</body></html>'), { bytesSitio: MAX_BYTES_SITIO });
    try {
      const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Sin Marcas' });
      const token = tokenDe(email);
      dns.ok.add('sinmarcas.es');
      await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'sinmarcas.es' });
      await confirmarAviso(token);
      await altasTick(Date.now() + DIA);
      const a = altaDe(quoteId);
      expect(a).toMatchObject({ estado: 'atencion', servicio_id: null });
      expect(a.ultimo_error).toContain('conserva el aviso de propuesta');
    } finally {
      await escribirArchivo(maquetaId, ruta, original, { bytesSitio: MAX_BYTES_SITIO });
    }
  });

  it('dirección de cada página y su canónica, en el dominio del cliente', () => {
    expect(urlDePagina('a.es', 'index.html')).toBe('https://a.es/');
    expect(urlDePagina('a.es', 'carta/index.html')).toBe('https://a.es/carta/');
    expect(urlDePagina('a.es', 'menú & vinos.html')).toBe('https://a.es/men%C3%BA%20%26%20vinos.html');
    expect(conCanonica('<head><link rel="canonical" href="https://x.propuestas.test/"></head>', 'https://a.es/')).toBe('<head><link rel="canonical" href="https://a.es/">\n</head>');
  });

  it('sin ningún nombre libre que proponer: el alta sigue y el cliente escribe el suyo', async () => {
    for (const b of ['tallerlopez', 'taller-lopez', 'tallerlopezmadrid', 'tallerlopez-madrid']) for (const e of ['es', 'com']) reg.ocupados.add(`${b}.${e}`);
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Taller López' });
    const token = tokenDe(email);
    const r = await call('GET', `/api/portal/altas/${token}`, portal);
    expect(r.json.alta).toMatchObject({ estado: 'esperando_dominio', puedeElegir: true, opciones: [] });
    const correos = correosA(email).filter((c) => c.subject.includes('Elige el nombre de tu web'));
    expect(correos).toHaveLength(1);
    expect(correos[0].html).toContain('Escribe el que prefieras');
    expect(correos[0].html).not.toContain('entre estos nombres');
    const e = await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'motoreslopez.es' });
    expect(e.status, JSON.stringify(e.json)).toBe(200);
    expect(altaDe(quoteId)).toMatchObject({ dominio: 'motoreslopez.es', registrador: 'dondominio' });
  });

  it('una razón social larga llega entera a la cuenta', async () => {
    const largo = 'Panadería y Pastelería Artesanal Hermanos Fernández de Villavicencio y Sucesores de Jerez SL';
    const { workspaceId } = await contratarYCobrar({ conDominio: true, negocio: largo });
    expect(getWorkspace(workspaceId)!.name).toBe(largo);
  });

  it('el nombre visible del buzón se recorta por palabras enteras', () => {
    const largo = 'Panadería y Pastelería Artesanal Hermanos Fernández de Villavicencio y Sucesores de Jerez SL';
    expect(recortarNombre(largo, 80)).toBe('Panadería y Pastelería Artesanal Hermanos Fernández de Villavicencio y Sucesores');
    expect(recortarNombre('  Horno   San Blas ', 80)).toBe('Horno San Blas');
    expect(recortarNombre('Talleres García, Pérez y Asociados', 24)).toBe('Talleres García, Pérez');
    expect(recortarNombre('Taller Pérez', 12)).toBe('Taller Pérez');
    expect(recortarNombre('x'.repeat(90), 80)).toHaveLength(80);
    // Un emoji de varios códigos entra entero o no entra.
    expect(recortarNombre(`${'x'.repeat(78)}💇‍♀️`, 80)).toBe('x'.repeat(78));
    expect(recortarNombre(`${'x'.repeat(75)}💇‍♀️zz`, 80)).toBe(`${'x'.repeat(75)}💇‍♀️`);
    // Muchos signos seguidos no bloquean el proceso.
    const inicio = Date.now();
    recortarNombre('-'.repeat(60) + 'x '.repeat(20), 80);
    recortarNombre(`Taller ${'- '.repeat(70)}`, 80);
    recortarNombre(`Taller ${'-'.repeat(60)} ${'x'.repeat(40)}`, 80);
    expect(Date.now() - inicio).toBeLessThan(200);
  });

  it('elegir por debajo del tope: compra una sola vez, publica la maqueta limpia, crea el buzón y termina', async () => {
    const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: true, negocio: 'Horno Sevilla' });
    const token = tokenDe(email);
    let r = await call('GET', `/api/portal/altas/${token}`, portal);
    expect(r.status).toBe(200);
    expect(r.json.alta).toMatchObject({ negocio: 'Horno Sevilla', estado: 'esperando_dominio', modo: 'nuevo', puedeElegir: true });
    const texto = JSON.stringify(r.json);
    expect(texto).not.toContain(workspaceId);
    expect(texto).not.toContain('token');

    r = await call('POST', `/api/portal/altas/${token}/comprobar`, portal, { nombre: 'www.Horno Sevilla Ñ.ES' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ libre: true, precioCents: 900, sobrecosteCents: 0 });
    expect((await call('POST', `/api/portal/altas/${token}/comprobar`, portal, { nombre: 'Horno Nuevo' })).json.dominio).toBe('hornonuevo.es');
    expect((await call('POST', `/api/portal/altas/${token}/comprobar`, portal, { nombre: 'horno.cat' })).json.code).toBe('dominio_invalido');

    expect((await confirmarAviso(token)).json.alta.aviso.confirmado).toBe(true);
    dns.ok.add('hornosevilla.es');
    const compras = reg.compras.length;
    // Dos elecciones cruzadas: una sola compra.
    const [a1, a2] = await Promise.all([
      call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'hornosevilla.es' }),
      call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'hornosevilla.es' }),
    ]);
    expect([a1.status, a2.status].filter((s) => s === 200).length).toBeGreaterThanOrEqual(1);
    await altasTick(Date.now() + 60 * 60_000);
    expect(reg.compras.length - compras).toBe(1);
    expect(reg.compras.at(-1)).toEqual({ dominio: 'hornosevilla.es', maxCents: 1500 });

    const a = altaDe(quoteId);
    expect(a.estado, a.ultimo_error ?? '').toBe('hecho');
    expect(a.buzon).toBe('info@hornosevilla.es');
    // La web: proyecto y servicio en la cuenta del cliente, con la maqueta limpia.
    const servicio = getService(a.servicio_id!)!;
    expect(getProject(servicio.project_id)!.workspace_id).toBe(workspaceId);
    expect((servicio.config as ImageConfig).domains).toContain('hornosevilla.es');
    // Cuenta visitas, y su aviso legal lo dice.
    expect(servicio.config).toMatchObject({ visitas: 'auto' });
    // Las direcciones de su web anterior siguen con la web definitiva.
    expect((servicio.config as ImageConfig).staticSite).toEqual({ redirecciones: [{ desde: '/productos/*', hacia: '/' }] });
    expect(despliegues.servicios).toContain(servicio.id);
    const archivos = (await listarSitio(servicio.id)).files.map((f) => f.path).sort();
    expect(archivos).toEqual(['404.html', 'aviso-legal.html', 'css/estilo.css', 'index.html', 'robots.txt', 'sitemap.xml']);
    const index = (await leerArchivo(servicio.id, 'index.html', MAX_BYTES_SITIO)).toString('utf8');
    expect(index).not.toContain('nubimio:propuesta');
    expect(index).not.toContain('noindex');
    expect(index).not.toContain('banda');
    expect(index).toContain('<h1>Panadería Ruiz</h1>');
    expect(index).toContain('<a href="/aviso-legal.html">Aviso legal y privacidad</a>');
    const aviso = (await leerArchivo(servicio.id, 'aviso-legal.html', MAX_BYTES_SITIO)).toString('utf8');
    for (const dato of ['Horno Sevilla', 'B12345674', AVISO.domicilio, 'info@hornosevilla.es']) expect(aviso).toContain(dato);
    const robots = (await leerArchivo(servicio.id, 'robots.txt', MAX_BYTES_SITIO)).toString('utf8');
    expect(robots).toContain('Allow: /');
    expect(robots).not.toContain('Disallow');
    // El mapa que anuncia robots.txt existe, con el dominio del cliente y sin la página de error.
    expect(robots).toContain('Sitemap: https://hornosevilla.es/sitemap.xml');
    const mapa = (await leerArchivo(servicio.id, 'sitemap.xml', MAX_BYTES_SITIO)).toString('utf8');
    expect([...mapa.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1])).toEqual(['https://hornosevilla.es/']);
    expect(index).toContain('<link rel="canonical" href="https://hornosevilla.es/">');
    // La maqueta original no se toca.
    expect((await listarSitio(maquetaId)).files).toHaveLength(5);
    // Correo final, con un botón: su página, donde crea la contraseña. Ningún correo la lleva.
    const final = correosA(email).find((c) => c.subject.startsWith('Tu web y tu correo ya están activos'))!;
    expect(final.html).toContain('Crear mi contraseña');
    expect(final.html).toContain(`https://www.nubimio.test/dominio/${token}`);
    expect(final.html).not.toContain('/conectar/');
    expect(final.html).toContain('copia esta dirección');
    expect(final.html).toContain('href="https://www.nubimio.test/clientes/primeros-pasos"');
    expect(final.text).toContain('Guía de primeros pasos: https://www.nubimio.test/clientes/primeros-pasos');

    // Caduca: 14 días después de terminar el alta (7 si se cancela) el enlace ya no abre nada.
    const { enlaceCaducado } = await import('../src/altaweb');
    const cerrada = altaDe(quoteId);
    expect(enlaceCaducado(cerrada, Date.now())).toBe(false);
    expect(enlaceCaducado(cerrada, cerrada.hecha_at! + 13 * 86_400_000)).toBe(false);
    expect(enlaceCaducado(cerrada, cerrada.hecha_at! + 15 * 86_400_000)).toBe(true);
    expect(enlaceCaducado({ ...cerrada, estado: 'cancelada' }, cerrada.updated_at + 8 * 86_400_000)).toBe(true);
    expect(enlaceCaducado({ ...cerrada, estado: 'esperando_dominio' }, cerrada.created_at + 91 * 86_400_000)).toBe(true);

    // Cerrada: ya no se puede elegir otra vez.
    r = await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'otro.es' });
    expect(r.json.code).toBe('alta_cerrada');
  });

  it('elegir por encima del tope: presupuesto del sobrecoste y, al cobrarlo, la compra con ese máximo', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Taller Caro' });
    const token = tokenDe(email);
    reg.precios.set('caro.com', 3000);
    let r = await call('POST', `/api/portal/altas/${token}/comprobar`, portal, { nombre: 'caro.com' });
    expect(r.json).toMatchObject({ libre: true, precioCents: 3000, sobrecosteCents: 1500 });
    const compras = reg.compras.length;
    r = await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'caro.com' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.alta.estado).toBe('esperando_pago_extra');
    expect(r.json.presupuestoUrl).toMatch(/\/presupuesto\//);
    expect(reg.compras.length).toBe(compras);
    let a = altaDe(quoteId);
    const extra = getQuote(a.extra_quote_id!)!;
    expect(extra.terms).toContain('Si el que elige cuesta más, la diferencia se suma cada año');
    expect(JSON.parse(extra.lines)[0]).toMatchObject({ unitCents: 1500, provision: { kind: 'domain' } });
    // La página enseña el presupuesto pendiente.
    expect((await call('GET', `/api/portal/altas/${token}`, portal)).json.alta.presupuestoUrl).toMatch(/\/presupuesto\//);

    dns.ok.add('caro.com');
    await pagar(extra.id);
    a = altaDe(quoteId);
    expect(reg.compras.length - compras).toBe(1);
    expect(reg.compras.at(-1)).toEqual({ dominio: 'caro.com', maxCents: 3000 });
    expect(['publicando', 'hecho']).toContain(a.estado);
  });

  it('un dominio que no existe se acepta y se dice, por si está mal escrito; al aparecer, deja de decirse', async () => {
    const { email } = await contratarYCobrar({ conDominio: false, negocio: 'Mi Kiosco' });
    const token = tokenDe(email);
    mw.requireOwnership = true;
    mw.dnsDelDominio.set('mikiosko.net', {});
    const alta = async () => (await call('GET', `/api/portal/altas/${token}`, portal)).json.alta;
    try {
      expect((await call('POST', `/api/portal/altas/${token}/propio`, portal, { dominio: 'mikiosko.net' })).json.alta).toMatchObject({ estado: 'esperando_dns', dominioSinRegistrar: true });
      // Si no se ha podido saber, no se dice.
      suDns.sinRespuesta = true;
      await altasTick(Date.now() + 20 * 60_000);
      expect((await alta()).dominioSinRegistrar).toBe(false);
      suDns.sinRespuesta = false;
      suDns.ns = ['ns1.ejemplo.net'];
      await altasTick(Date.now() + 40 * 60_000);
      expect((await alta()).dominioSinRegistrar).toBe(false);
    } finally {
      mw.requireOwnership = false;
      Object.assign(suDns, { ns: [], sinRespuesta: false });
    }
  });

  it('dominio propio: el MX no se da hasta que los buzones existen, y solo entonces se activa el correo', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: false, negocio: 'Mi Tienda' });
    const token = tokenDe(email);
    const d = 'mitienda.net';
    mw.requireOwnership = true;
    mw.dnsDelDominio.set(d, {});
    let r = await call('POST', `/api/portal/altas/${token}/propio`, portal, { dominio: 'https://www.MiTienda.net/' });
    mw.requireOwnership = false;
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.alta).toMatchObject({ tipo: 'web', estado: 'esperando_dns', modo: 'propio', fase: 'preparar', dominio: d, puedeIndicarBuzones: true, puedePedirNuevo: true, buzonesMax: 1, buzones: [] });
    const tipos = () => r.json.alta.registros.map((x: Json) => `${x.tipo}:${x.para}`);
    // Sin su aviso legal, la web no se puede publicar: no se le dice que quite la que tiene.
    expect(tipos()).toEqual(['TXT:correo']);
    const primero = correosA(email).find((c) => c.subject.includes(`Conecta el dominio ${d}`))!;
    expect(primero.text).toContain('seguirás recibiéndolo en tu proveedor actual hasta que confirmes el cambio');
    expect(primero.text).not.toContain('No cambies');
    expect(primero.text).not.toContain('mail.example.com');

    // Aunque apunte aquí y sea suyo: sin las direcciones del cliente no hay buzones ni MX, ni correo que poner en el aviso.
    expect((await confirmarAviso(token)).status).toBe(200);
    dns.ok.add(d);
    mw.dnsDelDominio.set(d, { txt: true });
    await altasTick(Date.now() + 20 * 60_000);
    let a = altaDe(quoteId);
    expect(a.servicio_id).toBeNull();
    expect(a).toMatchObject({ estado: 'esperando_dns', fase: 'preparar', buzon_id: null });
    // Comprobado que es suyo, ya no se cambia por otro.
    expect((await call('POST', `/api/portal/altas/${token}/propio`, portal, { dominio: 'otro.net' })).json.code).toBe('ya_elegido');

    for (const [buzones, code] of [[['hola@otro.net'], 'buzones_invalidos'], [['con espacios'], 'buzones_invalidos'], [['configuration'], 'buzones_invalidos'], [['a', 'b'], 'demasiados_buzones'], [[], 'buzones_invalidos']] as const) {
      expect((await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones })).json.code, String(buzones)).toBe(code);
    }
    r = await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: [`Pedidos@${d}`] });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.alta).toMatchObject({ estado: 'esperando_dns', fase: 'cambiar', puedeIndicarBuzones: false, puedePedirNuevo: false, buzones: [`pedidos@${d}`] });
    expect(tipos()).toEqual(['A:web', 'CNAME:web', 'MX:correo']);
    // La web no espera al correo: con todo lo necesario, se publica antes de cambiar el MX.
    expect(altaDe(quoteId).servicio_id).toBeTruthy();
    expect(r.json.alta.registros[0].valor).toBe('203.0.113.10');
    expect(r.json.alta.registros[2]).toMatchObject({ prioridad: 10, valor: 'mail.example.com', listo: false });
    const segundo = correosA(email).find((c) => c.subject.includes(`Activa el correo de ${d}`))!;
    // Un solo botón: los registros, lo que supone el cambio y la contraseña están en su página.
    expect(segundo.text).toContain('seguirás recibiendo el correo en tu proveedor actual');
    expect(segundo.html).toContain('Activar mi correo');
    expect(segundo.html).not.toContain('/conectar/');
    expect(mw.calls.some((c) => c.method === 'POST' && /\/(password|setup-links)$/.test(c.path) && mw.mailboxes.some((m) => m.domain === d && c.path.includes(m.id)))).toBe(false);

    mw.dnsDelDominio.set(d, { txt: true, mx: true });
    await altasTick(Date.now() + 40 * 60_000);
    a = altaDe(quoteId);
    expect(a.estado, a.ultimo_error ?? '').toBe('hecho');
    expect(a).toMatchObject({ registrador: null, buzon: `pedidos@${d}` });
    expect(mw.mailboxes.filter((m) => m.domain === d).map((m) => m.email)).toEqual([`pedidos@${d}`]);
  });

  describe('crear la contraseña de su correo', () => {
    const BUENA = 'Olivo-Tren-Mesa-42';
    let d: string, token: string, email: string, quoteId: string;
    const activar = (ruta: 'contrasena' | 'dispositivos', body: Json) => call('POST', `/api/portal/altas/${token}/${ruta}`, portal, body);
    const buzon = () => mw.mailboxes.find((m) => m.email === `info@${d}`)!;
    let n = 0;
    beforeEach(async () => {
      d = `contrasena${++n}.es`;
      ({ quoteId, email } = await contratarYCobrar({ conDominio: false, negocio: `Contraseña ${n}` }));
      token = tokenDe(email);
      mw.dnsDelDominio.set(d, { txt: true });
      await call('POST', `/api/portal/altas/${token}/propio`, portal, { dominio: d });
      const r = await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: ['info'], correo: 'si' });
      expect(r.json.alta, r.raw).toMatchObject({ fase: 'cambiar', activarCorreo: { buzones: [{ email: `info@${d}`, estado: 'pendiente' }] } });
    });

    it('la crea el cliente, una sola vez, y no queda en ningún otro sitio', async () => {
      // Sin contraseña no hay nada que configurar.
      expect((await activar('dispositivos', { buzon: `info@${d}` })).json.code).toBe('falta_contrasena');
      const r = await activar('contrasena', { buzon: `INFO@${d}`, contrasena: BUENA });
      expect(r.status, r.raw).toBe(200);
      expect(r.raw).not.toContain(BUENA);
      expect(r.json.alta.activarCorreo.buzones).toEqual([{ email: `info@${d}`, estado: 'creada' }]);
      expect(buzon().contrasena).toBe(BUENA);

      expect((await activar('contrasena', { buzon: `info@${d}`, contrasena: 'Otra-Distinta-77' })).json.code).toBe('contrasena_creada');
      expect(buzon().contrasena).toBe(BUENA);
      const a = altaDe(quoteId);
      expect(JSON.stringify(a)).not.toContain(BUENA);
      const historial = negocioAll<{ mensaje: string }>('SELECT mensaje FROM altas_web_eventos WHERE alta_id = ?', a.id).map((e) => e.mensaje);
      expect(historial).toContain(`El cliente ha creado la contraseña de info@${d}.`);
      expect(historial.join()).not.toContain(BUENA);
      expect(correosA(email).map((c) => c.html).join()).not.toContain(BUENA);

      // Con ella, el correo web y los pasos de cada dispositivo. Ese enlace no la lleva.
      expect((await verAlta(token)).activarCorreo.correoWeb).toMatch(/^https:\/\//);
      const enlace = await activar('dispositivos', { buzon: `info@${d}` });
      expect(enlace.json.url).toContain('/conectar/');
      expect(mw.calls.at(-1)!.body).toEqual({ ttlHours: 24 });
    });

    it('dice si ya le llega el correo, aunque la web siga sin publicarse', async () => {
      expect((await verAlta(token)).activarCorreo.recibe).toBe(false);
      mw.dnsDelDominio.set(d, { txt: true, mx: true });
      await altasTick(Date.now() + 20 * 60_000);
      expect(await verAlta(token)).toMatchObject({ estado: 'publicando', activarCorreo: { buzones: [{ estado: 'pendiente' }], recibe: true } });
    });

    it('el titular recibe un solo aviso de que se ha creado, por si no ha sido él', async () => {
      const avisos = () => correosA(email).filter((c) => c.subject.startsWith(`Contraseña creada: info@${d}`));
      expect((await activar('contrasena', { buzon: `info@${d}`, contrasena: BUENA })).status).toBe(200);
      // Se espera unos minutos: quien tiene varios buzones los hace seguidos.
      await altasTick(Date.now() + 60_000);
      expect(avisos()).toHaveLength(0);
      await altasTick(Date.now() + 6 * 60_000);
      await altasTick(Date.now() + 12 * 60_000);
      expect(avisos()).toHaveLength(1);
      expect(avisos()[0]!.html).toContain('Si no la has creado tú ni nadie de tu equipo');
      expect(avisos()[0]!.html).toContain('/clientes/correo');
      expect(avisos()[0]!.html).not.toContain(BUENA);
    });

    it('en las altas anteriores solo se pide en las abiertas, y nunca en un buzón que ya utilizaba', async () => {
      const a = altaDe(quoteId);
      const antes = (estado: string, buzones: Json[]) => {
        negocioRun('UPDATE altas_web SET estado = ?, hecha_at = ?, buzones_creados = ? WHERE id = ?', estado, estado === 'hecho' ? Date.now() : null, JSON.stringify(buzones), a.id);
        initDb();
        return JSON.parse(negocioAll<{ b: string }>('SELECT buzones_creados AS b FROM altas_web WHERE id = ?', a.id)[0]!.b);
      };
      const { id } = buzon();
      const e = `info@${d}`;
      expect(antes('esperando_dns', [{ id, email: e }, { id: 'otro', email: `ana@${d}`, yaExistia: true }])).toEqual([
        { id, email: e, nuevo: true },
        { id: 'otro', email: `ana@${d}`, yaExistia: true, nuevo: false },
      ]);
      // El que tenía el enlace anterior: pudo utilizarlo, y no se le cambia la contraseña.
      expect(antes('esperando_dns', [{ id, email: e, enlace_enc: 'x' }])).toEqual([{ id, email: e, nuevo: false, yaExistia: true }]);
      // Repetirla no cambia lo que ya tiene la marca.
      expect(antes('esperando_dns', [{ id, email: e, nuevo: false }])).toEqual([{ id, email: e, nuevo: false }]);
      // Al cerrarse perdía cuáles ya utilizaba: no se pide en ninguno.
      expect(antes('hecho', [{ id, email: e }])).toEqual([{ id, email: e, nuevo: false, yaExistia: true }]);
      expect((await verAlta(token)).activarCorreo.buzones).toEqual([{ email: e, estado: 'suya' }]);
      expect((await activar('contrasena', { buzon: e, contrasena: BUENA })).json.code).toBe('contrasena_creada');
      expect((await activar('dispositivos', { buzon: e })).json.code).toBe('buzon_en_uso');
      expect(buzon().contrasena).toBeUndefined();
    });

    it('dos envíos a la vez no la cambian dos veces', async () => {
      const rs = await Promise.all([BUENA, 'Otra-Distinta-77'].map((contrasena) => activar('contrasena', { buzon: `info@${d}`, contrasena })));
      expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(mw.calls.filter((c) => c.path === `/api/mailboxes/${buzon().id}/password`)).toHaveLength(1);
    });

    it('rechaza la que no vale y la que es fácil de adivinar', async () => {
      const casos: [string, string][] = [
        ['corta', 'contrasena_invalida'],
        ['x'.repeat(201), 'contrasena_invalida'],
        ['1234567890', 'contrasena_debil'],
        ['aaaaaaaaaaab', 'contrasena_debil'],
        [`info@${d}`, 'contrasena_debil'],
        [`${d.split('.')[0]}2026`, 'contrasena_debil'],
      ];
      for (const [contrasena, codigo] of casos) {
        const r = await activar('contrasena', { buzon: `info@${d}`, contrasena });
        expect(r.status, contrasena).toBe(400);
        expect(r.json.code, contrasena).toBe(codigo);
      }
      expect(buzon().contrasena).toBeUndefined();
      expect((await verAlta(token)).activarCorreo).toMatchObject({ buzones: [{ estado: 'pendiente' }], correoWeb: null });
    });

    it('solo los buzones de esta alta, y con el alta en marcha o recién terminada', async () => {
      const ajeno = mw.mailboxes.find((m) => m.domain !== d)!;
      for (const otro of [ajeno.email, `nadie@${d}`]) {
        expect((await activar('contrasena', { buzon: otro, contrasena: BUENA })).json.code, otro).toBe('buzon_no_disponible');
        expect((await activar('dispositivos', { buzon: otro })).json.code, otro).toBe('buzon_no_disponible');
      }
      const a = altaDe(quoteId);
      negocioRun("UPDATE altas_web SET estado = 'cancelada' WHERE id = ?", a.id);
      expect((await activar('contrasena', { buzon: `info@${d}`, contrasena: BUENA })).json.code).toBe('buzon_no_disponible');
      // Con un dominio nuevo, el correo que se lo pide llega al terminar.
      negocioRun("UPDATE altas_web SET estado = 'hecho', hecha_at = ? WHERE id = ?", Date.now(), a.id);
      expect((await activar('contrasena', { buzon: `info@${d}`, contrasena: BUENA })).status).toBe(200);
    });

    it('si el correo no responde se le dice, y puede repetirlo', async () => {
      mw.down = true;
      const r = await activar('contrasena', { buzon: `info@${d}`, contrasena: BUENA });
      mw.down = false;
      expect(r.status).toBe(503);
      expect(r.json.code).toBe('correo_sin_respuesta');
      expect((await activar('contrasena', { buzon: `info@${d}`, contrasena: BUENA })).status).toBe(200);
    });

    it('si se cambia y se pierde la respuesta, el titular también lo sabe; si se rechaza, no se avisa de nada', async () => {
      const avisos = () => correosA(email).filter((c) => /^Contraseña (creada|solicitada): /.test(c.subject)).map((c) => c.subject);
      expect((await activar('contrasena', { buzon: `info@${d}`, contrasena: 'corta' })).json.code).toBe('contrasena_invalida');
      await altasTick(Date.now() + 6 * 60_000);
      expect(avisos()).toEqual([]);

      mw.cortarTrasContrasena = true;
      const r = await activar('contrasena', { buzon: `info@${d}`, contrasena: BUENA });
      mw.cortarTrasContrasena = false;
      expect(r.json.code).toBe('correo_sin_respuesta');
      expect(buzon().contrasena).toBe(BUENA);
      await altasTick(Date.now() + 6 * 60_000);
      await altasTick(Date.now() + 12 * 60_000);
      expect(avisos()).toEqual([expect.stringMatching(new RegExp(`^Contraseña solicitada: info@${d} `))]);
      // No consta que se haya creado: puede repetirla, y de esa también se le avisa.
      expect((await activar('contrasena', { buzon: `info@${d}`, contrasena: BUENA })).status).toBe(200);
      await altasTick(Date.now() + 6 * 60_000);
      await altasTick(Date.now() + 12 * 60_000);
      expect(avisos()).toHaveLength(2);
      expect(avisos()).toContainEqual(expect.stringMatching(new RegExp(`^Contraseña creada: info@${d} `)));
      // La versión anterior mira esta marca: si hubiera que volver a ella, no cambiaría la contraseña.
      expect(JSON.parse(altaDe(quoteId).buzones_creados)).toMatchObject([{ email: `info@${d}`, nuevo: true, yaExistia: true }]);
    });

    it('con el contrato terminado no se crea ni se configura nada', async () => {
      const { workspace_id } = altaDe(quoteId);
      expect((await activar('contrasena', { buzon: `info@${d}`, contrasena: BUENA })).status).toBe(200);
      await terminarContrato(workspace_id);
      for (const [ruta, body] of [['contrasena', { buzon: `info@${d}`, contrasena: 'Otra-Distinta-77' }], ['dispositivos', { buzon: `info@${d}` }]] as const) {
        const r = await activar(ruta, body);
        expect([ruta, r.status, r.json.code]).toEqual([ruta, 409, 'alta_cerrada']);
      }
      expect(buzon().contrasena).toBe(BUENA);
    });
  });

  describe('con sus servidores DNS en Nubimio', () => {
    const CF = 'token-de-cloudflare-de-prueba-0002';
    const TXT = { tipo: 'TXT', valor: 'v=spf1 include:_spf-eu.ionos.com ~all' };
    const preparar = async (d: string, negocio: string) => {
      reiniciarCloudflare();
      const z = zona(d);
      cf.tokens.set(CF, { kind: 'user', accountId: 'cuenta1', zoneIds: [z.id], status: 'active' });
      guardarSecreto(CLOUDFLARE_SETTING.token, CF);
      Object.assign(suDns, {
        ns: ['ns1045.ui-dns.org'], dnssec: false, falla: false, zonaAjena: false, zona: z.id, eliminadas: [],
        registros: [{ tipo: 'A', nombre: d, valor: '198.51.100.7' }, { tipo: 'CNAME', nombre: `www.${d}`, valor: d }, { tipo: 'MX', nombre: d, valor: 'mx00.ionos.es', prioridad: 10 }, { ...TXT, nombre: d }],
      });
      const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: false, negocio });
      const token = tokenDe(email);
      mw.requireOwnership = true;
      mw.dnsDelDominio.set(d, {});
      const r = await call('POST', `/api/portal/altas/${token}/propio`, portal, { dominio: d });
      mw.requireOwnership = false;
      return { quoteId, email, workspaceId, token, vista: r.json.alta, enviar: (ruta: string, body: unknown = {}) => call('POST', `/api/portal/altas/${token}/${ruta}`, portal, body) };
    };
    afterEach(() => {
      mw.calls.length = 0;
      suDns.ns = [];
      setSetting(CLOUDFLARE_SETTING.token, null);
    });

    it('copia sus registros, no toca el correo al cambiarlos y lo pasa solo cuando él lo pide', async () => {
      const d = 'floristeriasol.net';
      const x = await preparar(d, 'Floristería Sol');
      expect(x.vista).toMatchObject({ proveedor: 'ionos', dominioSinRegistrar: false, maquetaUrl: 'https://panaderia-ruiz.propuestas.example.com', servidores: { nameServers: [], activos: false } });

      const r = await x.enviar('servidores');
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.alta.servidores).toMatchObject({ nameServers: suDns.nuestros, activos: false, puedePasarCorreo: false });
      expect(r.json.alta.servidores.copiados).toHaveLength(4);
      // Hasta que los cambie, la guía sigue a la vista.
      expect(r.json.alta.registros.length).toBeGreaterThan(0);
      expect(cf.records.map((c) => c.type).sort()).toEqual(['A', 'CNAME', 'MX', 'TXT']);
      expect((await call('GET', `/api/portal/accounts/${x.workspaceId}/dominios`, { ...portal, 'x-portal-user': negocioAll<{ id: string }>("SELECT id FROM users WHERE workspace_id = ? AND role = 'owner'", x.workspaceId)[0].id })).json.dominios).toEqual([]);

      // Los cambia y lo dice: se comprueba en ese momento, sin esperar a la siguiente ronda. El TXT de la
      // propiedad lo ponemos nosotros y ya no se le piden registros.
      suDns.ns = [...suDns.nuestros].reverse();
      expect((await x.enviar('servidores')).status).toBe(200);
      await vi.waitFor(() => expect(altaDe(x.quoteId).servidores_at).not.toBeNull());
      await altasTick(Date.now() + 20 * 60_000);
      const prueba = cf.records.filter((c) => c.type === 'TXT' && c.comment === 'Skyway');
      expect(prueba).toHaveLength(1);
      expect((await verAlta(x.token)).registros).toEqual([]);
      mw.dnsDelDominio.set(d, { txt: true });

      // Con los buzones creados, el MX sigue siendo el de antes hasta que confirme.
      expect((await confirmarAviso(x.token)).status).toBe(200);
      const b = await x.enviar('buzones', { buzones: ['info'] });
      expect(b.json.alta).toMatchObject({ fase: 'cambiar', servidores: { activos: true, puedePasarCorreo: true }, registros: [] });
      expect(cf.records.find((c) => c.type === 'MX')!.content).toBe('mx00.ionos.es');
      expect(mw.calls.some((c) => c.path.endsWith('/cloudflare/apply'))).toBe(false);
      const correo = correosA(x.email).find((c) => c.subject.includes(`Activa el correo de ${d}`))!;
      expect(correo.text).toContain('seguirás recibiendo el correo en tu proveedor actual');
      expect(correo.html.match(/\/dominio\/[A-Za-z0-9_-]{43}/g)!.length).toBeGreaterThan(0);
      expect(correo.text).not.toContain('mail.example.com');
      // La web nueva ocupa el sitio de la anterior, que era una copia.
      expect(cf.records.filter((c) => c.type === 'A' && c.name === d).map((c) => c.content)).toEqual(['203.0.113.10']);

      const c = await x.enviar('correo');
      expect(c.status, JSON.stringify(c.json)).toBe(200);
      const aplicado = mw.calls.filter((k) => k.path.endsWith('/cloudflare/apply'));
      expect(aplicado).toHaveLength(1);
      expect(aplicado[0].body).toMatchObject({ replaceConflicts: true });
      expect((await x.enviar('correo')).json.code).toBe('correo_no_disponible');

      dns.ok.add(d);
      mw.dnsDelDominio.set(d, { txt: true, mx: true });
      await altasTick(Date.now() + 40 * 60_000);
      const a = altaDe(x.quoteId);
      expect(a.estado, a.ultimo_error ?? '').toBe('hecho');

      // Ya lo administra desde su Área; el de otra cuenta, no. Un dominio que no registramos no tiene código de traslado.
      const dueno = { ...portal, 'x-portal-user': negocioAll<{ id: string }>("SELECT id FROM users WHERE workspace_id = ? AND role = 'owner'", x.workspaceId)[0].id };
      const ruta = `/api/portal/accounts/${x.workspaceId}/dominios`;
      expect((await call('GET', ruta, dueno)).json.dominios).toMatchObject([{ id: a.id, dominio: d, externo: true }]);
      expect((await call('GET', `${ruta}/${a.id}/dns`, dueno)).json.registros.length).toBeGreaterThan(0);
      expect((await call('POST', `${ruta}/${a.id}/codigo-traslado`, dueno, { confirmar: d })).status).toBe(404);
      const { dominioConDns } = await import('../src/altaservidores');
      expect(dominioConDns('otra', a.id)).toBeUndefined();
    });

    it('no da los servidores si no puede copiarlo todo, si tiene DNSSEC, si la zona es de otro o con Cloudflare', async () => {
      const x = await preparar('talleresnorte.net', 'Talleres Norte');
      suDns.falla = true;
      expect((await x.enviar('servidores')).json.code).toBe('dns_sin_respuesta');
      Object.assign(suDns, { falla: false, dnssec: true });
      expect((await x.enviar('servidores')).json.code).toBe('dominio_con_dnssec');
      Object.assign(suDns, { dnssec: false, zonaAjena: true });
      expect((await x.enviar('servidores')).json.code).toBe('servidores_no_disponibles');
      expect(cf.records).toEqual([]);
      expect(altaDe(x.quoteId).servidores).toBeNull();
      suDns.zonaAjena = false;
      suDns.ns = ['eva.ns.cloudflare.com'];
      await altasTick(Date.now() + 20 * 60_000);
      expect((await verAlta(x.token)).servidores).toBeNull();
      expect((await x.enviar('servidores')).json.code).toBe('servidores_no_disponibles');
    });

    it('dice que no tiene correo: con el de serie de su proveedor, buzones y correo se activan sin preguntar más', async () => {
      const d = 'peluqueriaeva.net';
      const x = await preparar(d, 'Peluquería Eva');
      expect(x.vista).toMatchObject({ correoPrevio: null });
      const dos = await Promise.all([x.enviar('buzones', { buzones: ['info'], correo: 'no' }), x.enviar('servidores'), x.enviar('servidores')]);
      expect(dos.map((r) => r.status)).toEqual([200, 200, 200]);
      // Dos pulsaciones: una sola zona.
      expect(negocioAll("SELECT id FROM altas_web_eventos WHERE alta_id = ? AND tipo = 'servidores_pedidos'", altaDe(x.quoteId).id)).toHaveLength(1);
      mw.dnsDelDominio.set(d, { txt: true });
      suDns.ns = suDns.nuestros;
      await altasTick(Date.now() + 20 * 60_000);
      expect(altaDe(x.quoteId)).toMatchObject({ fase: 'cambiar', correo_previo: 'no' });
      expect(mw.mailboxes.filter((m) => m.domain === d).map((m) => m.localPart)).toEqual(['info']);
      expect(mw.calls.some((c) => c.path.endsWith('/cloudflare/apply'))).toBe(true);
      expect((await verAlta(x.token)).servidores).toMatchObject({ activos: true, puedePasarCorreo: false });
      negocioRun("UPDATE altas_web SET estado = 'cancelada' WHERE quote_id = ?", x.quoteId);
    });

    it('sigue en cuanto Cloudflare da la zona por activa, aunque este servidor aún vea los servidores anteriores', async () => {
      const d = 'fruteriaplaza.net';
      const x = await preparar(d, 'Frutería Plaza');
      await x.enviar('buzones', { buzones: ['info'], correo: 'no' });
      await x.enviar('servidores');
      const antes = suDns.ns;
      await altasTick(Date.now() + 20 * 60_000);
      expect(altaDe(x.quoteId).servidores_at).toBeNull();
      suDns.activas = [d];
      await altasTick(Date.now() + 60 * 60_000);
      expect(suDns.ns).toBe(antes);
      expect(altaDe(x.quoteId).servidores_at).not.toBeNull();
      suDns.activas = [];
      negocioRun("UPDATE altas_web SET estado = 'cancelada' WHERE quote_id = ?", x.quoteId);
    });

    it('dice que tiene correo y no se encuentra dónde lo recibe: se le pregunta antes de cambiarlo', async () => {
      const d = 'libreriaplaza.net';
      const x = await preparar(d, 'Librería Plaza');
      suDns.registros = suDns.registros.filter((r) => r.tipo !== 'MX');
      await x.enviar('buzones', { buzones: ['info'], correo: 'si' });
      await x.enviar('servidores');
      mw.dnsDelDominio.set(d, { txt: true });
      suDns.ns = suDns.nuestros;
      await altasTick(Date.now() + 20 * 60_000);
      expect((await verAlta(x.token)).servidores).toMatchObject({ puedePasarCorreo: true });
      expect(mw.calls.some((c) => c.path.endsWith('/cloudflare/apply'))).toBe(false);
      negocioRun("UPDATE altas_web SET estado = 'cancelada' WHERE quote_id = ?", x.quoteId);
    });

    it('dice que no, pero su dominio recibe el correo en otro servicio: se le pregunta antes', async () => {
      const d = 'asesoriaplaza.net';
      const x = await preparar(d, 'Asesoría Plaza');
      suDns.registros = [{ tipo: 'MX', nombre: d, valor: 'aspmx.l.google.com', prioridad: 1 }];
      await x.enviar('buzones', { buzones: ['info'], correo: 'no' });
      await x.enviar('servidores');
      mw.dnsDelDominio.set(d, { txt: true });
      suDns.ns = suDns.nuestros;
      await altasTick(Date.now() + 20 * 60_000);
      expect((await verAlta(x.token)).servidores).toMatchObject({ puedePasarCorreo: true, puedeDejarCorreo: true });
      expect(mw.calls.some((c) => c.path.endsWith('/cloudflare/apply'))).toBe(false);
      expect(cf.records.find((c) => c.type === 'MX')!.content).toBe('aspmx.l.google.com');

      // Lo deja donde está: la web se publica, el MX no se toca y no se le dice que el correo esté activo.
      expect((await x.enviar('correo-fuera')).status).toBe(200);
      expect((await verAlta(x.token))).toMatchObject({ correoFuera: true, servidores: { puedePasarCorreo: false, puedeDejarCorreo: false } });
      dns.ok.add(d);
      expect((await confirmarAviso(x.token)).status).toBe(200);
      await altasTick(Date.now() + 60 * 60_000);
      const a = altaDe(x.quoteId);
      expect(a.estado, a.ultimo_error ?? '').toBe('hecho');
      expect(mw.calls.some((c) => c.path.endsWith('/cloudflare/apply'))).toBe(false);
      const asuntos = correosA(x.email).map((c) => c.subject);
      expect(asuntos.some((s) => s.includes('Tu web ya está publicada'))).toBe(true);
      expect(asuntos.some((s) => s.includes('tu correo ya están activos'))).toBe(false);
    });

    it('una zona que nadie llega a usar se retira a los 30 días, y nunca sin saber qué servidores tiene', async () => {
      const x = await preparar('kioskorio.net', 'Kiosko Río');
      await x.enviar('servidores');
      const { retirarZonasSinUsar } = await import('../src/altaservidores');
      const plazo = () => correosA(x.email).filter((c) => c.subject.startsWith('Tienes hasta el'));
      const retirados = () => correosA(x.email).filter((c) => c.subject.includes('Los servidores DNS de kioskorio.net ya no están disponibles'));
      const evento = () => negocioAll<{ id: string }>("SELECT e.id FROM altas_web_eventos e JOIN altas_web a ON a.id = e.alta_id WHERE a.quote_id = ? AND e.tipo LIKE 'servidores_plazo:%'", x.quoteId);
      await retirarZonasSinUsar(Date.now() + 22 * DIA);
      expect(plazo()).toHaveLength(0);
      // Avisado tarde (el servidor estuvo parado): aun así, tiene su semana.
      await retirarZonasSinUsar(Date.now() + 31 * DIA);
      await retirarZonasSinUsar(Date.now() + 29 * DIA);
      expect(plazo()).toHaveLength(1);
      expect(suDns.eliminadas).toEqual([]);
      negocioRun('UPDATE altas_web_eventos SET created_at = ? WHERE id = ?', Date.now() + 31 * DIA, evento()[0].id);
      await retirarZonasSinUsar(Date.now() + 37 * DIA);
      expect(suDns.eliminadas).toEqual([]);
      suDns.sinRespuesta = true;
      await retirarZonasSinUsar(Date.now() + 39 * DIA);
      expect(suDns.eliminadas).toEqual([]);
      suDns.sinRespuesta = false;
      await retirarZonasSinUsar(Date.now() + 39 * DIA);
      expect(suDns.eliminadas).toEqual(['kioskorio.net']);
      expect(altaDe(x.quoteId)).toMatchObject({ zona_id: null, servidores: null });
      expect(plazo()).toHaveLength(1);
      expect(retirados()).toHaveLength(1);
      expect(listWorkspaceAlerts(x.workspaceId).some((n) => /servidores DNS/i.test(n.title) && /retirado/i.test(n.title))).toBe(true);
    });

    it('sin poder avisar al cliente, sus servidores DNS no se retiran', async () => {
      const x = await preparar('sinaviso.net', 'Sin Aviso');
      await x.enviar('servidores');
      const { retirarZonasSinUsar } = await import('../src/altaservidores');
      smtp.caido = x.email;
      await retirarZonasSinUsar(Date.now() + 40 * DIA);
      await retirarZonasSinUsar(Date.now() + 60 * DIA);
      smtp.caido = '';
      expect(suDns.eliminadas).toEqual([]);
    });

    it('si corrige el dominio, se olvida todo lo del anterior', async () => {
      const x = await preparar('barsur.net', 'Bar Sur');
      expect((await x.enviar('servidores')).status).toBe(200);
      const r = await x.enviar('propio', { dominio: 'bar-sur.net' });
      expect(r.json.alta).toMatchObject({ dominio: 'bar-sur.net', servidores: { nameServers: [], copiados: [] } });
      expect(altaDe(x.quoteId)).toMatchObject({ zona_id: null, servidores: null });
      expect(suDns.eliminadas).toEqual(['barsur.net']);
    });

    it('si otra cuenta tiene el dominio o lo ha pedido, ni da los servidores ni pone nada: lo decide una persona', async () => {
      const d = 'libreriamar.net';
      const x = await preparar(d, 'Librería Mar');
      const avisos = () => listWorkspaceAlerts(x.workspaceId).filter((n) => n.title.includes('puede ser de otro'));
      const registrar = (id: string, ws: string) =>
        negocioRun("INSERT INTO registros_dominio (id, dominio, workspace_id, registrador, estado, created_at, updated_at) VALUES (?, ?, ?, 'cloudflare', 'hecho', 1, 1)", id, d, ws);
      registrar('dom_ajeno', 'ws_ajena');
      expect((await x.enviar('servidores')).json.code).toBe('servidores_no_disponibles');
      expect(altaDe(x.quoteId)).toMatchObject({ zona_id: null, zona_pedida: null });
      expect(avisos()).toHaveLength(1);
      negocioRun("DELETE FROM registros_dominio WHERE id = 'dom_ajeno'");

      // Lo pide antes que nadie; cuando apunta aquí, ya lo ha pedido también otra.
      expect((await x.enviar('servidores')).status).toBe(200);
      const otra = await contratarYCobrar({ conDominio: false, negocio: 'Librería Mar de verdad' });
      expect((await call('POST', `/api/portal/altas/${tokenDe(otra.email)}/propio`, portal, { dominio: d })).status).toBe(200);
      suDns.ns = suDns.nuestros;
      await altasTick(Date.now() + 20 * 60_000);
      expect(altaDe(x.quoteId).servidores_at).toBeNull();
      expect(cf.records.filter((c) => c.comment === 'Skyway')).toEqual([]);
      negocioRun("UPDATE altas_web SET estado = 'cancelada' WHERE quote_id = ?", otra.quoteId);
      await altasTick(Date.now() + 40 * 60_000);
      expect(altaDe(x.quoteId).servidores_at).not.toBeNull();

      // Conectado, y después pasa a otra cuenta: deja de administrar su DNS, también si esa se lo lleva.
      const { dominioConDns, dominiosConDns, servidoresActivos } = await import('../src/altaservidores');
      const { retirarDeOtrasCuentas } = await import('../src/dominiodeotra');
      negocioRun("UPDATE altas_web SET mail_domain_id = 'dom_correo' WHERE quote_id = ?", x.quoteId);
      expect(dominiosConDns(x.workspaceId).map((c) => c.dominio)).toEqual([d]);
      registrar('dom_vendido', 'ws_ajena');
      expect(dominiosConDns(x.workspaceId)).toEqual([]);
      expect(dominioConDns(x.workspaceId, altaDe(x.quoteId).id)).toBeUndefined();
      expect(servidoresActivos(altaDe(x.quoteId))).toBe(false);
      retirarDeOtrasCuentas(d, 'ws_ajena');
      negocioRun("UPDATE registros_dominio SET trasladado_at = 1 WHERE id = 'dom_vendido'");
      expect(dominiosConDns(x.workspaceId)).toEqual([]);
      negocioRun("DELETE FROM registros_dominio WHERE id = 'dom_vendido'");
    });

    it('al cancelar el alta o pedir un dominio nuevo se elimina la zona, salvo que ya la esté utilizando', async () => {
      const cancelar = async (d: string, ns: string[]) => {
        const x = await preparar(d, d);
        expect((await x.enviar('servidores')).status).toBe(200);
        suDns.ns = ns;
        cancelarAlta(altaDe(x.quoteId).id);
        await new Promise((r) => setTimeout(r, 5));
        return suDns.eliminadas;
      };
      expect(await cancelar('cierra.net', ['ns1045.ui-dns.org'])).toEqual(['cierra.net']);
      expect(await cancelar('yacambiado.net', suDns.nuestros)).toEqual([]);
    });

    it('un alta no abre zonas sin límite', async () => {
      const x = await preparar('uno.net', 'Muchos Nombres');
      mw.requireOwnership = true;
      for (let i = 0; i < 5; i++) {
        mw.dnsDelDominio.set(`nombre${i}.net`, {});
        expect((await x.enviar('servidores')).status).toBe(200);
        expect((await x.enviar('propio', { dominio: `nombre${i}.net` })).status).toBe(200);
      }
      expect((await x.enviar('servidores')).json.code).toBe('servidores_no_disponibles');
      mw.requireOwnership = false;
    });
  });

  it('dominio propio: el TXT y el MX que dejó publicados otro cliente no demuestran que sea de este', async () => {
    const d = 'cambiodemanos.net';
    // Quien lo tuvo antes en Nubimio se fue sin tocar su DNS.
    mw.dnsDelDominio.set(d, { txt: registroPropiedad(d, 'cli_anterior').content, mx: true });
    const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: false, negocio: 'Relevo' });
    const token = tokenDe(email);
    let r = await call('POST', `/api/portal/altas/${token}/propio`, portal, { dominio: d });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const suyo = mw.clients.find((c) => c.externalRef === workspaceExternalRef(workspaceId))!;
    const registro = registroPropiedad(d, suyo.id);
    expect(r.json.alta.registros).toEqual([expect.objectContaining({ tipo: 'TXT', nombre: registro.name, valor: registro.content, listo: false })]);
    await altasTick(Date.now() + 20 * 60_000);
    expect(mw.domains.some((x) => x.domain === d)).toBe(false);
    expect(altaDe(quoteId)).toMatchObject({ fase: 'preparar', mail_domain_id: null });

    mw.dnsDelDominio.set(d, { txt: registro.content, mx: true });
    await altasTick(Date.now() + 40 * 60_000);
    const creado = mw.domains.find((x) => x.domain === d)!;
    // El dominio nace con el mismo TXT que ha publicado el cliente: no se le pide otro.
    expect(creado).toMatchObject({ clientId: suyo.id, propiedadRef: suyo.id });
    r = await call('GET', `/api/portal/altas/${token}`, portal);
    expect(r.json.alta.registros[0]).toMatchObject({ valor: registro.content, listo: true });
  });

  it('dominio propio: nunca un subdominio, y sin la propiedad comprobada no publica', async () => {
    const { email } = await contratarYCobrar({ conDominio: false, negocio: 'Sub Dominio' });
    const token = tokenDe(email);
    for (const d of ['tienda.nubimio.com', 'a.b.example.net', 'cliente.skyway.app']) {
      expect((await call('POST', `/api/portal/altas/${token}/propio`, portal, { dominio: d })).json.code, d).toBe('dominio_invalido');
    }
    expect((await call('POST', `/api/portal/altas/${token}/propio`, portal, { dominio: 'mitienda.com.es' })).status).toBe(200);
  });

  it('pide un dominio nuevo desde «pendiente»: presupuesto «Dominio nuevo» y, al cobrarlo, las opciones', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: false, negocio: 'Floristería Luz' });
    const token = tokenDe(email);
    const r = await call('POST', `/api/portal/altas/${token}/nuevo`, portal);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.alta).toMatchObject({ estado: 'esperando_pago_extra', modo: 'nuevo' });
    expect(r.json.presupuestoUrl).toMatch(/\/presupuesto\//);
    // Sin persona de contacto, el saludo lleva el nombre del negocio.
    expect(correosA(email).at(-1)!.text).toMatch(/Hola, (Ana García|Floristería Luz):/);
    const extra = getQuote(altaDe(quoteId).extra_quote_id!)!;
    expect(extra.terms).toContain('Condiciones aplicables. Se aplican las condiciones de dominios');
    // Los datos de facturación que dio al contratar la web no se le piden otra vez.
    const cuenta = getWorkspace(extra.workspace_id!)!;
    expect(extra.tax_id).toBeTruthy();
    expect(extra).toMatchObject({ tax_id: cuenta.billing_tax_id, address: cuenta.billing_address });
    expect(JSON.parse(extra.lines)[0]).toMatchObject({ unitCents: 2000, provision: { kind: 'domain' } });
    await pagar(extra.id);
    const a = altaDe(quoteId);
    expect(a.estado).toBe('esperando_dominio');
    expect(JSON.parse(a.opciones).length).toBeGreaterThan(0);
    expect(correosA(email).some((c) => c.subject.includes('Elige el nombre de tu web'))).toBe(true);
  });
});

describe('sin dominio: nombres propuestos antes de pagar', () => {
  const NOMBRES = [{ extension: 'es', priceCents: 1200 }, { extension: 'com', priceCents: 2000 }] as const;
  const ids: string[] = [];
  beforeAll(async () => {
    for (const { extension, priceCents } of NOMBRES) {
      const r = await call('POST', '/api/products', admin, { name: `Dominio nuevo .${extension}`, billingModel: 'subscription', interval: 'yearly', priceCents, provision: { kind: 'domain', extension } });
      ids.push(r.json.product.id);
    }
  });
  afterAll(() => {
    for (const id of ids) updateProduct(id, { active: 0 });
  });

  it('propone nombres libres con el precio del catálogo y sin reservar nada', async () => {
    reg.ocupados.add('merceriaalba.es');
    reg.precios.set('merceriaalba.com', 9000);
    const { quoteId, email } = await contratarYCobrar({ conDominio: false, negocio: 'Mercería Alba' });
    const url = `/api/portal/altas/${tokenDe(email)}`;
    const r = await call('GET', `${url}/propuestas`, portal);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.propuestas).toContainEqual({ dominio: 'merceria-alba.es', extension: 'es', priceCents: 1200, anual: true });
    expect(r.json.propuestas).toContainEqual({ dominio: 'merceria-alba.com', extension: 'com', priceCents: 2000, anual: true });
    expect(r.json.propuestas.length).toBeLessThanOrEqual(6);
    // Ni el ocupado ni el que cuesta más que el tope.
    expect(r.raw).not.toMatch(/"merceriaalba\./);
    expect(altaDe(quoteId)).toMatchObject({ estado: 'esperando_dominio', modo: 'pendiente', dominio: null, dominio_pedido: null });
  });

  it('a un negocio de captación se le proponen con el nombre de su ficha, y nunca con la marca de otro', async () => {
    guardarCaptacionOportunidad({ slug: 'taller-prado', nombre: 'Taller Prado Renault', id_fuente: null, estado: 'nueva', datos: JSON.stringify({ zona: 'Getafe' }) });
    const { email } = await contratarYCobrar({ conDominio: false, negocio: 'Reparaciones Integrales del Sur SL', maqueta: 'taller-prado' });
    const nombres = (await call('GET', `/api/portal/altas/${tokenDe(email)}/propuestas`, portal)).json.propuestas.map((p: Json) => p.dominio) as string[];
    expect(nombres).toContain('tallerprado.es');
    expect(nombres).toContain('tallerpradogetafe.es');
    expect(nombres.join(' ')).not.toMatch(/renault|reparaciones/);
  });

  it('el presupuesto lleva el nombre y al cobrarlo se compra ese, una vez y sin volver a preguntar', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: false, negocio: 'Lámparas Vera' });
    const url = `/api/portal/altas/${tokenDe(email)}`;
    const compras = reg.compras.length;
    const r = await call('POST', `${url}/nuevo`, portal, { dominio: 'lamparasvera.com' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.alta).toMatchObject({ estado: 'esperando_pago_extra', dominio: null, dominioPedido: 'lamparasvera.com', extension: 'com' });
    const extra = getQuote(altaDe(quoteId).extra_quote_id!)!;
    expect(JSON.parse(extra.lines)).toMatchObject([{ label: 'Dominio lamparasvera.com', unitCents: 2000, period: 'yearly' }]);
    expect(reg.compras.length).toBe(compras);
    await pagar(extra.id);
    expect(reg.compras.slice(compras)).toEqual([{ dominio: 'lamparasvera.com', maxCents: 1500 }]);
    expect(altaDe(quoteId)).toMatchObject({ dominio: 'lamparasvera.com', dominio_pedido: null });
    expect(correosA(email).some((c) => c.subject.includes('Elige el nombre'))).toBe(false);
  });

  it('ocupado o más caro antes de pagar: no hay presupuesto; ocupado después: elige otro y no se compra', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: false, negocio: 'Cristalería Mar' });
    const url = `/api/portal/altas/${tokenDe(email)}`;
    reg.ocupados.add('ocupadomar.es');
    reg.precios.set('caromar.com', 4000);
    for (const [dominio, code] of [['ocupadomar.es', 'dominio_ocupado'], ['caromar.com', 'dominio_caro']]) {
      const r = await call('POST', `${url}/nuevo`, portal, { dominio });
      expect([r.status, r.json.code]).toEqual([409, code]);
    }
    expect(altaDe(quoteId)).toMatchObject({ modo: 'pendiente', extra_quote_id: null });

    await call('POST', `${url}/nuevo`, portal, { dominio: 'cristaleriamar.es' });
    reg.ocupados.add('cristaleriamar.es');
    const compras = reg.compras.length;
    await pagar(altaDe(quoteId).extra_quote_id!);
    expect(reg.compras.length).toBe(compras);
    expect(altaDe(quoteId)).toMatchObject({ estado: 'esperando_dominio', modo: 'nuevo', dominio: null, dominio_pedido: null });
    expect((await call('GET', url, portal)).json.alta).toMatchObject({ puedeElegir: true, nombrePerdido: 'cristaleriamar.es' });
    expect(correosA(email).some((c) => c.subject.includes('Elige otro dominio'))).toBe(true);
  });

  it('sin registrador o sin producto se le dice que le escribiremos, y la administración lo sabe una sola vez', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: false, negocio: 'Relojería Sanz' });
    const url = `/api/portal/altas/${tokenDe(email)}`;
    const avisos = () => negocioAll<{ message: string }>("SELECT message FROM alerts WHERE dedupe_key = ?", `alta_web_registrador:${altaDe(quoteId).id}`);
    reg.sinRegistrador = true;
    for (let i = 0; i < 2; i++) {
      const r = await call('POST', `${url}/comprobar`, portal, { nombre: 'relojeriasanz' });
      expect([r.status, r.json.code]).toEqual([503, 'registrador_no_configurado']);
    }
    reg.sinRegistrador = false;
    expect(avisos()).toHaveLength(1);
    expect(avisos()[0].message).toContain('relojeriasanz.es');
    expect(altaDe(quoteId)).toMatchObject({ estado: 'esperando_dominio', modo: 'pendiente' });
  });

  it('sin pagar, vuelve a la primera pregunta: nunca queda un dominio sin cobrar por elegir', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: false, negocio: 'Sastrería Gil' });
    const url = `/api/portal/altas/${tokenDe(email)}`;
    await call('POST', `${url}/nuevo`, portal, { dominio: 'sastreriagil.es' });
    negocioRun("UPDATE quotes SET status = 'rejected' WHERE id = ?", altaDe(quoteId).extra_quote_id);
    await altasTick();
    expect(altaDe(quoteId)).toMatchObject({ estado: 'esperando_dominio', modo: 'pendiente', dominio_pedido: null, extension: null });
    expect((await call('GET', url, portal)).json.alta).toMatchObject({ puedeIndicarPropio: true, puedeElegir: false, dominioPedido: null });
  });

  it('pagado y sin teléfono: se le pide y, al darlo, se registra el nombre solicitado', async () => {
    const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: false, negocio: 'Tintorería Paz' });
    const url = `/api/portal/altas/${tokenDe(email)}`;
    await call('POST', `${url}/nuevo`, portal, { dominio: 'tintoreriapaz.es' });
    const extra = altaDe(quoteId).extra_quote_id!;
    const compras = reg.compras.length;
    negocioRun("UPDATE quotes SET phone = '' WHERE id = ?", extra);
    negocioRun('UPDATE workspaces SET contact_phone = NULL WHERE id = ?', workspaceId);
    await pagar(extra);
    expect(reg.compras.length).toBe(compras);
    expect((await call('GET', url, portal)).json.alta).toMatchObject({ puedeElegir: false, faltaTitular: ['telefono'], dominioPedido: 'tintoreriapaz.es' });
    expect(correosA(email).at(-1)!.subject).toContain('Completa los datos de tintoreriapaz.es');
    const r = await call('POST', `${url}/titular`, portal, { telefono: '600 11 22 33' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(reg.compras.slice(compras).map((c) => c.dominio)).toEqual(['tintoreriapaz.es']);
  });

  it('pagado y sin teléfono: si lo completa en su perfil o en administración, también se registra', async () => {
    const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: false, negocio: 'Zapatería Río' });
    await call('POST', `/api/portal/altas/${tokenDe(email)}/nuevo`, portal, { dominio: 'zapateriario.es' });
    const extra = altaDe(quoteId).extra_quote_id!;
    const compras = reg.compras.length;
    negocioRun("UPDATE quotes SET phone = '' WHERE id = ?", extra);
    negocioRun('UPDATE workspaces SET contact_phone = NULL WHERE id = ?', workspaceId);
    await pagar(extra);
    await altasTick();
    expect(reg.compras.length).toBe(compras);
    // Con un nombre ya pagado, no se elige otro.
    const otro = await call('POST', `/api/portal/altas/${tokenDe(email)}/elegir`, portal, { dominio: 'otrozapato.es' });
    expect([otro.status, otro.json.code]).toEqual([409, 'ya_elegido']);
    negocioRun("UPDATE workspaces SET contact_phone = '600 11 22 33' WHERE id = ?", workspaceId);
    await altasTick();
    expect(reg.compras.slice(compras).map((c) => c.dominio)).toEqual(['zapateriario.es']);
  });

  it('sin cobrar no se compra, aunque el alta se detenga y alguien pulse «Reintentar»', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: false, negocio: 'Relojería Sol' });
    await call('POST', `/api/portal/altas/${tokenDe(email)}/nuevo`, portal, { dominio: 'relojeriasol.es' });
    const { id, extra_quote_id: extra } = altaDe(quoteId);
    const compras = reg.compras.length;
    for (const estado of ['atencion', 'esperando_dominio']) {
      negocioRun('UPDATE altas_web SET estado = ?, siguiente_at = NULL WHERE id = ?', estado, id);
      const r = await call('POST', `/api/altas-web/${id}/reintentar`, admin, {});
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(altaDe(quoteId)).toMatchObject({ estado: 'esperando_pago_extra', dominio: null, dominio_pedido: 'relojeriasol.es' });
    }
    expect(reg.compras.length).toBe(compras);
    await pagar(extra!);
    expect(reg.compras.slice(compras).map((c) => c.dominio)).toEqual(['relojeriasol.es']);
  });
});

describe('datos del titular del dominio', () => {
  it('sin teléfono se le pide antes de elegir: no se compra ni se detiene nada', async () => {
    const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: true, negocio: 'Horno San Blas', cliente: { phone: '' } });
    const token = tokenDe(email);
    const compras = reg.compras.length;
    // Los nombres llevan el municipio, no la calle.
    const opciones = JSON.parse(altaDe(quoteId).opciones).map((o: Json) => o.dominio) as string[];
    expect(opciones.join(' ')).not.toMatch(/calle|28001/);
    const correo = correosA(email).find((c) => c.subject.includes('Elige el nombre'))!;
    expect(correo.text).toContain('la página te solicitará un teléfono');
    expect(correo.text).not.toContain('responde a este correo');

    expect((await call('GET', `/api/portal/altas/${token}`, portal)).json.alta).toMatchObject({ puedeElegir: true, faltaTitular: ['telefono'] });
    let r = await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: opciones[0] });
    expect([r.status, r.json.code]).toEqual([409, 'faltan_datos_titular']);
    expect(altaDe(quoteId)).toMatchObject({ estado: 'esperando_dominio', dominio: null });

    for (const telefono of ['', '12345', 'no tengo']) {
      r = await call('POST', `/api/portal/altas/${token}/titular`, portal, { telefono });
      expect([r.status, r.json.code], telefono).toEqual([400, 'telefono_invalido']);
    }
    r = await call('POST', `/api/portal/altas/${token}/titular`, portal, { telefono: '600 11 22 33', direccion: 'Otra calle 9', codigoPostal: '08001', ciudad: 'Barcelona' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.alta.faltaTitular).toEqual([]);
    // El domicilio ya servía: no se cambia con el enlace del alta.
    expect(getWorkspace(workspaceId)).toMatchObject({ contact_phone: '600 11 22 33', billing_address: 'Calle Mayor 1, 28001 Madrid' });
    r = await call('POST', `/api/portal/altas/${token}/titular`, portal, { telefono: '611 11 11 11' });
    expect([r.status, r.json.code]).toEqual([409, 'titular_completo']);

    r = await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: opciones[0] });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(reg.compras.length).toBe(compras + 1);
    expect(JSON.stringify(negocioAll('SELECT mensaje FROM altas_web_eventos'))).not.toContain('600 11 22 33');
  });

  it('un alta que ya se había detenido por eso continúa al completar los datos', async () => {
    const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: true, negocio: 'Taller Norte' });
    const token = tokenDe(email);
    const a = altaDe(quoteId);
    const elegido = JSON.parse(a.opciones)[0].dominio as string;
    negocioRun("UPDATE workspaces SET contact_phone = NULL, billing_address = 'Calle Mayor 1, Madrid' WHERE id = ?", workspaceId);
    negocioRun("UPDATE altas_web SET dominio = ?, estado = 'registrando', siguiente_at = 1 WHERE id = ?", elegido, a.id);
    await altasTick(Date.now());
    expect(altaDe(quoteId).estado).toBe('atencion');
    expect((await call('GET', `/api/portal/altas/${token}`, portal)).json.alta).toMatchObject({ estado: 'atencion', faltaTitular: ['telefono', 'domicilio'] });

    let r = await call('POST', `/api/portal/altas/${token}/titular`, portal, { telefono: '600112233', direccion: 'Calle Mayor 1', codigoPostal: '2800', ciudad: 'Madrid' });
    expect([r.status, r.json.code]).toEqual([400, 'domicilio_invalido']);
    r = await call('POST', `/api/portal/altas/${token}/titular`, portal, { telefono: '600112233', direccion: 'Calle Mayor 1', codigoPostal: '28001', ciudad: 'Madrid' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(getWorkspace(workspaceId)!.billing_address).toBe('Calle Mayor 1, 28001 Madrid');
    expect(altaDe(quoteId)).toMatchObject({ dominio: elegido, registrador: expect.any(String) });
  });

  it('detenida por los datos del titular: si se completan fuera del alta, continúa en la siguiente pasada', async () => {
    const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: true, negocio: 'Taller Sur' });
    const a = altaDe(quoteId);
    const elegido = JSON.parse(a.opciones)[0].dominio as string;
    negocioRun('UPDATE workspaces SET contact_phone = NULL WHERE id = ?', workspaceId);
    negocioRun("UPDATE altas_web SET dominio = ?, estado = 'registrando', siguiente_at = 1 WHERE id = ?", elegido, a.id);
    await altasTick(Date.now());
    expect(altaDe(quoteId).estado).toBe('atencion');
    // Sin los datos no continúa.
    await altasTick(Date.now());
    expect(altaDe(quoteId).estado).toBe('atencion');
    // El cliente los pone en «Mis datos» o la administración en la cuenta: ahí nadie avisa al alta.
    negocioRun("UPDATE workspaces SET contact_phone = '600 11 22 33' WHERE id = ?", workspaceId);
    await altasTick(Date.now());
    expect(altaDe(quoteId)).toMatchObject({ dominio: elegido, registrador: expect.any(String) });
    expect(correosA(email).length).toBeGreaterThan(0);
  });

  it('con los datos completos no se reanuda un alta muy antigua ni una con la venta anulada', async () => {
    const vieja = await contratarYCobrar({ conDominio: true, negocio: 'Taller Viejo' });
    const anulada = await contratarYCobrar({ conDominio: true, negocio: 'Taller Anulado' });
    const compras = reg.compras.length;
    for (const x of [vieja, anulada]) {
      const a = altaDe(x.quoteId);
      negocioRun("UPDATE altas_web SET dominio = ?, estado = 'registrando', siguiente_at = 1 WHERE id = ?", JSON.parse(a.opciones)[0].dominio, a.id);
      negocioRun('UPDATE workspaces SET contact_phone = NULL WHERE id = ?', x.workspaceId);
    }
    await altasTick(Date.now());
    negocioRun('UPDATE altas_web SET created_at = ? WHERE id = ?', Date.now() - 100 * 24 * 60 * 60_000, altaDe(vieja.quoteId).id);
    negocioRun("UPDATE workspace_invoices SET status = 'void' WHERE id = ?", getQuote(anulada.quoteId)!.deposit_invoice_id);
    for (const x of [vieja, anulada]) negocioRun("UPDATE workspaces SET contact_phone = '600 11 22 33' WHERE id = ?", x.workspaceId);
    await altasTick(Date.now());
    expect(altaDe(vieja.quoteId).estado).toBe('atencion');
    expect(altaDe(anulada.quoteId).estado).toBe('atencion');
    expect(altaDe(anulada.quoteId).ultimo_error).toContain('La factura de la contratación está anulada');
    expect(reg.compras.length).toBe(compras);
  });
});

describe('aviso legal de la web', () => {
  it('sin revisarlo hay correo pero no web: se pide, se recuerda y, al confirmarlo, se publica', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Óptica Vega' });
    const token = tokenDe(email);
    dns.ok.add('opticavega.es');
    const r = await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'opticavega.es' });
    expect(r.json.alta).toMatchObject({ estado: 'publicando', aviso: { confirmado: false, titular: 'Óptica Vega', nif: 'B12345674', domicilio: 'Calle Mayor 1, 28001 Madrid', sociedad: true, registro: 'obligatorio', autorizacion: null } });
    let a = altaDe(quoteId);
    expect(a).toMatchObject({ servicio_id: null, buzon: 'info@opticavega.es' });
    const pedidos = () => correosA(email).filter((c) => c.subject.includes('Revisa tu web antes de la publicación'));
    expect(pedidos()).toHaveLength(1);
    expect(pedidos()[0].html).toContain(`/dominio/${token}?paso=aviso#paso`);
    // Confirmar publica la web: antes se le enseña y se le ofrece la ronda de ajustes que ha pagado.
    expect(pedidos()[0].html).toContain('una ronda de ajustes');
    expect(pedidos()[0].html).toContain(r.json.alta.aviso.maquetaUrl);
    expect(r.json.alta.aviso.maquetaUrl).toMatch(/^https:/);
    await altasTick(Date.now() + 20 * 60_000);
    expect(pedidos()).toHaveLength(1);
    await altasTick(Date.now() + 4 * DIA);
    expect(pedidos()).toHaveLength(2);
    await altasTick(Date.now() + 8 * DIA);
    await altasTick(Date.now() + 15 * DIA);
    a = altaDe(quoteId);
    expect(a).toMatchObject({ estado: 'atencion', servicio_id: null });
    expect(a.ultimo_error).toContain('aviso legal');

    for (const mal of [{ domicilio: 'Calle Uno 1' }, { ...AVISO, domicilio: ' ' }, { ...AVISO, regulada: true }, { ...AVISO, regulada: true, profesion: { titulo: 'Óptica', colegiado: null, normas: 'javascript:alert(1)' } }, { ...AVISO, regulada: true, profesion: { titulo: 'Óptica', normas: 'https://colegio.test' } }]) {
      expect((await confirmarAviso(token, mal)).json.code, JSON.stringify(mal)).toBe('aviso_invalido');
    }
    // Detenida por otra causa: confirmar guarda los datos, pero la reanuda una persona.
    const motivo = a.ultimo_error;
    negocioRun("UPDATE altas_web SET ultimo_error = 'El servidor de correo no responde.' WHERE id = ?", a.id);
    expect((await confirmarAviso(token)).json.alta.estado).toBe('atencion');
    negocioRun('UPDATE altas_web SET ultimo_error = ?, aviso_legal = NULL WHERE id = ?', motivo, a.id);

    const profesion = { titulo: 'Grado en Óptica <b>España</b>', colegiado: { colegio: 'Colegio de Ópticos', numero: '123' }, normas: 'https://colegio.test/normas' };
    expect((await confirmarAviso(token, { ...AVISO, regulada: true, profesion, autorizada: true, autorizacion: { datos: 'Centro sanitario n.º CS 123.', organo: 'Consejería de Sanidad' } })).status).toBe(200);
    a = altaDe(quoteId);
    expect(a.estado, a.ultimo_error ?? '').toBe('hecho');
    const eventos = negocioAll<{ mensaje: string }>('SELECT mensaje FROM altas_web_eventos WHERE alta_id = ?', a.id).map((e) => e.mensaje);
    expect(eventos).toContain('El alta continúa: el cliente ha revisado el aviso legal.');
    expect(eventos).not.toContain('Reintento pedido desde el panel.');
    const pagina = (await leerArchivo(a.servicio_id!, 'aviso-legal.html', MAX_BYTES_SITIO)).toString('utf8');
    expect(pagina).toContain('Grado en Óptica &lt;b&gt;España&lt;/b&gt;');
    expect(pagina).toContain('Registro Mercantil de Madrid');
    expect(pagina).toContain('Colegio profesional: Colegio de Ópticos y número de colegiado: 123.');
    expect(pagina).toContain('Centro sanitario n.º CS 123. Órgano supervisor: Consejería de Sanidad.');
    expect(pagina).toContain('Estadísticas de visitas');
    expect((await confirmarAviso(token)).status).toBe(409);
  });

  it('una asociación puede declarar que no está inscrita, y su página no lleva esa línea', async () => {
    const { workspaceId, email, quoteId } = await contratarYCobrar({ conDominio: true, negocio: 'Coro Alba' });
    negocioRun("UPDATE workspaces SET billing_tax_id = 'G28029643' WHERE id = ?", workspaceId);
    const token = tokenDe(email);
    expect((await call('GET', `/api/portal/altas/${token}`, portal)).json.alta.aviso).toMatchObject({ registro: 'declarado', sinRegistro: false });
    expect((await confirmarAviso(token, { ...AVISO, registrales: undefined })).json.code).toBe('faltan_registrales');
    const r = await confirmarAviso(token, { ...AVISO, registrales: undefined, sinRegistro: true });
    expect(r.json.alta.aviso).toMatchObject({ confirmado: true, registrales: '', sinRegistro: true });
    await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'coroalba.es' });
    dns.ok.add('coroalba.es');
    await altasTick(Date.now() + 20 * 60_000);
    const pagina = (await leerArchivo(altaDe(quoteId).servicio_id!, 'aviso-legal.html', MAX_BYTES_SITIO)).toString('utf8');
    expect(pagina).toContain('G28029643');
    expect(pagina).not.toContain('Datos registrales');
  });

  it('a un autónomo no se le exige el registro, y una profesión puede no tener colegio', async () => {
    const { exigeRegistro } = await import('../src/registrador');
    for (const nif of ['B12345674', 'A58818501', 'F12345678', 'R1234567A']) expect(exigeRegistro(nif), nif).toBe('obligatorio');
    for (const nif of ['G28029643', 'v12345678']) expect(exigeRegistro(nif), nif).toBe('declarado');
    for (const nif of ['12345678Z', 'X1234567L', 'E12345678', 'J12345678', 'P2807900B', '']) expect(exigeRegistro(nif), nif).toBe('opcional');

    const { workspaceId, email, quoteId } = await contratarYCobrar({ conDominio: true, negocio: 'Clases Ana' });
    const token = tokenDe(email);
    await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'clasesana.es' });
    // La autorización se pregunta siempre, y sus datos van solo con un sí.
    for (const mal of [{ ...AVISO, autorizada: undefined }, { ...AVISO, autorizada: true }, { ...AVISO, autorizacion: { datos: 'N.º 1', organo: 'Consejería' } }]) expect((await confirmarAviso(token, mal)).json.code).toBe('aviso_invalido');
    // Una sociedad, sin sus datos registrales, no puede seguir.
    for (const registrales of [undefined, ' ', 'no lo sé']) expect((await confirmarAviso(token, { ...AVISO, registrales })).json.code).toBe('faltan_registrales');
    // Tampoco diciendo que no está inscrita: eso solo vale para una asociación o una fundación.
    const sinRegistro = { ...AVISO, registrales: undefined, sinRegistro: true };
    expect((await confirmarAviso(token, sinRegistro)).json.code).toBe('faltan_registrales');
    expect((await confirmarAviso(token, { ...AVISO, sinRegistro: true })).json.code).toBe('aviso_invalido');
    negocioRun("UPDATE workspaces SET billing_tax_id = '12345678Z' WHERE id = ?", workspaceId);
    // Lo que se confirmó antes de preguntar por la autorización se pide otra vez.
    const id = altaDe(quoteId).id;
    negocioRun('UPDATE altas_web SET aviso_legal = ? WHERE id = ?', JSON.stringify({ domicilio: 'x', registrales: '', autorizacion: '', profesion: null, confirmadoAt: 1 }), id);
    expect((await call('GET', `/api/portal/altas/${token}`, portal)).json.alta.aviso).toMatchObject({ confirmado: false, registro: 'opcional' });
    const profesion = { titulo: 'Licence en Lettres, Francia', colegiado: null, normas: 'https://normas.test', homologacion: 'Homologado en 2020' };
    const r = await confirmarAviso(token, { domicilio: AVISO.domicilio, autorizada: false, regulada: true, profesion });
    expect(r.status).toBe(200);
    dns.ok.add('clasesana.es');
    await altasTick(Date.now() + 20 * 60_000);
    const textos = (await leerArchivo(altaDe(quoteId).servicio_id!, 'aviso-legal.html', MAX_BYTES_SITIO)).toString('utf8');
    expect(textos).toContain('Título: Licence en Lettres, Francia. Homologación o reconocimiento del título: Homologado en 2020. Las normas');
    expect(textos).not.toMatch(/colegiado|Datos registrales|Autorización administrativa/);
  });

  it('dominio propio con el correo ya cambiado: al revisarlo recibe los registros de la web', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: false, negocio: 'Bar Norte' });
    const token = tokenDe(email);
    const d = 'barnorte.net';
    mw.dnsDelDominio.set(d, { txt: true });
    await call('POST', `/api/portal/altas/${token}/propio`, portal, { dominio: d });
    await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: ['info'] });
    mw.dnsDelDominio.set(d, { txt: true, mx: true });
    await altasTick(Date.now() + 20 * 60_000);
    expect(altaDe(quoteId)).toMatchObject({ estado: 'publicando', servicio_id: null });
    const r = await confirmarAviso(token);
    expect(r.json.alta.estado).toBe('esperando_dns');
    const correo = correosA(email).find((c) => c.subject.includes(`Publica tu web en ${d}`))!;
    expect(correo.text).toContain('203.0.113.10');
    dns.ok.add(d);
    await altasTick(Date.now() + 40 * 60_000);
    expect(altaDe(quoteId).estado).toBe('hecho');
  });

  it('una web con formulario o sin datos fiscales no se publica: pasa a una persona', async () => {
    const { fueraDelModelo } = await import('../src/avisoweb');
    expect(fueraDelModelo('<form action="/x">')).toBe('un formulario');
    expect(fueraDelModelo('<iframe src="https://mapa.test">')).toContain('incrustado');
    expect(fueraDelModelo('<script src="https://otra.test/a.js"></script>')).toContain('otra web');
    expect(fueraDelModelo('document.cookie = "a=1"')).toContain('cookies');
    expect(fueraDelModelo('<script src="sitio.js" defer></script><a href="https://otra.test">x</a>')).toBeNull();
    // Lo que se descarga de otra web le da la IP del visitante, venga de donde venga.
    for (const externo of [
      '<img alt="a > b" src="https://fotos.test/a.jpg">',
      "<img src='a.jpg' srcset='a.jpg 1x, //fotos.test/b.jpg 2x'>",
      '<img src=https://fotos.test/a.jpg>',
      '<link rel="stylesheet" href="https://fonts.test/css2?family=X">',
      '<link href="https://fonts.test" rel="preconnect">',
      '<video poster="https://fotos.test/a.jpg"></video>',
      '<div style="background:url(https://fotos.test/a.jpg)">',
      '@font-face{src:url("//letras.test/a.woff2")}',
      '@import "https://letras.test/a.css";',
      'fetch("https://api.test/x")',
      'foto.src = "https://fotos.test/a.jpg"',
    ]) {
      expect(fueraDelModelo(externo), externo).toContain('otra web');
    }
    for (const propio of [
      '<img src="fotos/a.jpg" srcset="fotos/a.jpg 1x, fotos/b.jpg 2x" alt="https://no.es">',
      '<link rel="canonical" href="https://horno.test/"><meta property="og:image" content="https://horno.test/a.jpg">',
      '<link rel="stylesheet" href="css/estilo.css">',
      "a{background:url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E\")}",
      '<svg xmlns="http://www.w3.org/2000/svg"><use href="#icono"/></svg>',
      'window.open("https://mapa.test")',
    ]) {
      expect(fueraDelModelo(propio), propio).toBeNull();
    }

    const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: true, negocio: 'Sin Datos' });
    const token = tokenDe(email);
    await confirmarAviso(token);
    negocioRun('UPDATE workspaces SET billing_tax_id = NULL WHERE id = ?', workspaceId);
    // Con el dominio ya registrado: sin NIF, tampoco se llega a registrar.
    negocioRun("UPDATE altas_web SET dominio = 'sindatos.es', registrador = 'dondominio', estado = 'publicando', siguiente_at = 1 WHERE quote_id = ?", quoteId);
    mw.dnsDelDominio.set('sindatos.es', { txt: true, mx: true });
    await altasTick(Date.now());
    const a = altaDe(quoteId);
    expect(a).toMatchObject({ estado: 'atencion', servicio_id: null, proyecto_id: null });
    expect(a.ultimo_error).toContain('Falta el NIF');
  });
});

describe('aviso de cookies de la web', () => {
  const cabeza = '<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"></head><body><h1>Horno</h1>';
  const mapa = '<div data-cookies-bloque="mapa"><button type="button" data-cookies-cargar hidden>Ver el mapa</button><template><iframe src="https://www.google.com/maps?q=Calle%20Mayor&output=embed" title="Mapa" loading="lazy"></iframe></template></div>';
  const resenas = '<section data-cookies-bloque="resenas" hidden><template><h2>Reseñas</h2></template></section>';

  async function publicar(negocio: string, dominio: string, contenido: string) {
    const original = await leerArchivo(maquetaId, 'index.html', MAX_BYTES_SITIO);
    await escribirArchivo(maquetaId, 'index.html', Buffer.from(`${cabeza}${contenido}<footer><p>Pie</p></footer></body></html>`), { bytesSitio: MAX_BYTES_SITIO });
    try {
      const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio });
      const token = tokenDe(email);
      dns.ok.add(dominio);
      await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio });
      await confirmarAviso(token);
      await altasTick(Date.now() + DIA);
      const a = altaDe(quoteId);
      expect(a.estado, a.ultimo_error ?? '').toBe('hecho');
      return a.servicio_id!;
    } finally {
      await escribirArchivo(maquetaId, 'index.html', original, { bytesSitio: MAX_BYTES_SITIO });
    }
  }
  const leer = async (id: string, ruta: string) => (await leerArchivo(id, ruta, MAX_BYTES_SITIO)).toString('utf8');
  const rutas = async (id: string) => (await listarSitio(id)).files.map((f) => f.path);

  it('con un mapa: aviso, política, párrafos legales y prueba del permiso', async () => {
    const id = await publicar('Horno Mapa', 'hornomapa.es', mapa);
    expect(getService(id)!.config).toMatchObject({ pruebaCookies: true });
    expect(await rutas(id)).toEqual(expect.arrayContaining(['aviso-cookies.js', 'cookies.html']));
    expect(await leer(id, 'index.html')).toContain('data-cookies-ajustes');
    const legal = await leer(id, 'aviso-legal.html');
    expect(legal).not.toContain('Esta web no utiliza cookies');
    expect(legal).toContain('href="/cookies.html"');
    expect(await leer(id, 'sitemap.xml')).not.toContain('cookies');
  });

  it('las reseñas piden permiso solo mientras hay una ficha elegida', async () => {
    const id = await publicar('Horno Reseñas', 'hornoresenas.es', resenas);
    const antes = await leer(id, 'index.html');
    expect(antes).not.toContain('data-cookies-ajustes');
    expect(getService(id)!.config).not.toHaveProperty('pruebaCookies');
    expect(getService(id)!.config).toMatchObject({ resenasGoogle: true });
    expect(await leer(id, 'aviso-legal.html')).toContain('Esta web no utiliza cookies');

    const despliegue = () => despliegues.servicios.filter((s) => s === id).length;
    const previos = despliegue();
    // Sin la clave de Google no hay nada que mostrar.
    guardarFicha(id, 'ChIJN1t_tDeuEmsRUsoyG83frY4');
    expect(await rehacerCookies(id)).toBe(false);
    guardarClave(id, `AIza${'x'.repeat(35)}`);
    expect(await rehacerCookies(id)).toBe(true);
    expect(await rehacerCookies(id)).toBe(false);
    expect(despliegue()).toBe(previos + 1);
    expect(await leer(id, 'index.html')).toContain('data-cookies-ajustes');
    expect(await leer(id, 'cookies.html')).toContain('Google');
    expect(await leer(id, 'aviso-legal.html')).toContain('<p id="resenas"><strong>Reseñas.</strong>');
    expect(getService(id)!.config).toMatchObject({ pruebaCookies: true });

    quitarFicha(id);
    expect(await rehacerCookies(id)).toBe(true);
    expect(await leer(id, 'index.html')).toBe(antes);
    expect(await rutas(id)).not.toContain('cookies.html');
    expect(await leer(id, 'aviso-legal.html')).toContain('Esta web no utiliza cookies');
    // Una web que no viene de un alta lleva su propio aviso.
    expect(await rehacerCookies(maquetaId)).toBe(false);
  });

  it('si Skyway se reinicia antes de desplegar, la siguiente pasada lo termina una vez', async () => {
    const id = await publicar('Horno Corte', 'hornocorte.es', resenas);
    const despliegue = () => despliegues.servicios.filter((s) => s === id).length;
    const previos = despliegue();
    guardarFicha(id, 'ChIJN1t_tDeuEmsRUsoyG83frY4');
    guardarClave(id, `AIza${'x'.repeat(35)}`);
    despliegues.corte = true;
    try {
      await expect(rehacerCookies(id)).rejects.toThrow('se reinicia');
      // Mientras siga fallando, no se da por terminado.
      await altasTick();
    } finally {
      despliegues.corte = false;
    }
    expect(await leer(id, 'index.html')).toContain('data-cookies-ajustes');
    expect(despliegue()).toBe(previos);
    await altasTick();
    await altasTick();
    expect(despliegue()).toBe(previos + 1);
    expect(await rehacerCookies(id)).toBe(false);
  });
});

describe('terminación del dominio pagada', () => {
  it('con un precio por terminación se elige antes de pagar y después solo valen nombres con ella', async () => {
    const crea = async (extension: 'es' | 'com', priceCents: number) =>
      (await call('POST', '/api/products', admin, { name: `Dominio nuevo .${extension}`, billingModel: 'subscription', interval: 'yearly', priceCents, provision: { kind: 'domain', extension } })).json.product.id as string;
    const ids = [await crea('es', 1200), await crea('com', 2000)];
    try {
      const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: false, negocio: 'Zapatería Lola' });
      const url = `/api/portal/altas/${tokenDe(email)}`;
      expect((await call('GET', url, portal)).json.alta).toMatchObject({
        extension: null,
        preciosDominio: [
          { extension: 'es', priceCents: 1200, anual: true },
          { extension: 'com', priceCents: 2000, anual: true },
        ],
      });
      const r = await call('POST', `${url}/nuevo`, portal, { extension: 'es' });
      expect(r.json.alta).toMatchObject({ extension: 'es', estado: 'esperando_pago_extra' });
      const extra = getQuote(altaDe(quoteId).extra_quote_id!)!;
      expect(JSON.parse(extra.lines)[0]).toMatchObject({ label: 'Dominio nuevo .es', unitCents: 1200, period: 'yearly', firstYearOnAccept: true, provision: { kind: 'domain', extension: 'es' } });
      await pagar(extra.id);
      const cuotas = listSubscriptions(workspaceId).filter((s) => s.product_id === ids[0]);
      // Se renueva al año de pagarlo, con su propia factura.
      expect(cuotas.map((s) => [s.unit_cents, s.interval, s.started_at])).toEqual([[1200, 'yearly', sumarMeses(getQuote(extra.id)!.recurring_activated_at!, 12)]]);
      const opciones = JSON.parse(altaDe(quoteId).opciones) as Json[];
      expect(opciones.length).toBeGreaterThan(0);
      expect(opciones.every((o) => o.dominio.endsWith('.es'))).toBe(true);
      for (const [accion, campo] of [['comprobar', 'nombre'], ['elegir', 'dominio']]) {
        const mal = await call('POST', `${url}/${accion}`, portal, { [campo]: 'zapaterialola.com' });
        expect([mal.status, mal.json.code], JSON.stringify(mal.json)).toEqual([400, 'otra_extension']);
      }
      expect((await call('POST', `${url}/comprobar`, portal, { nombre: 'zapaterialola' })).json.dominio).toBe('zapaterialola.es');
    } finally {
      for (const id of ids) updateProduct(id, { active: 0 });
    }
  });
});

describe('«Solo correo»', () => {
  async function contratarCorreo(buzones: number, workspaceId?: string): Promise<{ quoteId: string; email: string; workspaceId: string }> {
    const email = nuevoCorreo();
    let r = await call('POST', '/api/quotes', admin, {
      ...(workspaceId ? { workspaceId } : {}),
      customerName: 'Gestoría Sol',
      title: 'Correo profesional',
      email,
      phone: '600 123 456',
      lines: [
        { label: 'Solo correo: alta', qty: 1, unitCents: 4900, period: 'once', productId: prod.correoAlta },
        { label: 'Solo correo: buzón al año', qty: buzones, unitCents: 1500, period: 'yearly', productId: prod.buzon },
      ],
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const id = r.json.quote.id;
    r = await call('POST', `/api/quotes/${id}/send`, admin, { sendEmail: false });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    await pagar(id);
    return { quoteId: id, email, workspaceId: getQuote(id)!.workspace_id! };
  }

  /** Dominio indicado y con la propiedad comprobada; el MX sigue en su proveedor. */
  async function conDominio(token: string, d: string): Promise<Json> {
    mw.dnsDelDominio.set(d, { txt: true });
    return (await call('POST', `/api/portal/altas/${token}/propio`, portal, { dominio: d })).json.alta;
  }

  it('con la cuenta suspendida no se compra el dominio, aunque el cliente lo elija', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Bazar Suspendido' });
    const a = altaDe(quoteId);
    const nombre = JSON.parse(a.opciones)[0].dominio;
    negocioRun("UPDATE workspaces SET status = 'suspended' WHERE id = ?", a.workspace_id);
    await call('POST', `/api/portal/altas/${tokenDe(email)}/elegir`, portal, { dominio: nombre });
    expect(altaDe(quoteId)).toMatchObject({ registrador: null });
    expect(altaDe(quoteId).ultimo_error).toContain('La cuenta está suspendida');
    negocioRun("UPDATE workspaces SET status = 'active' WHERE id = ?", a.workspace_id);
    await altasTick(Date.now() + 24 * 60 * 60_000);
    expect(altaDe(quoteId).registrador).toBeTruthy();
  });

  it('parada por tardar: si el cliente añade el registro en su proveedor, continúa sola', async () => {
    const { quoteId, email } = await contratarCorreo(1);
    const d = 'rezagada-propio.es';
    const token = tokenDe(email);
    mw.requireOwnership = true;
    mw.dnsDelDominio.set(d, {});
    expect((await call('POST', `/api/portal/altas/${token}/propio`, portal, { dominio: d })).status).toBe(200);
    mw.requireOwnership = false;
    const t0 = Date.now() - 20 * DIA;
    negocioRun('UPDATE altas_web SET created_at = ?, fase_at = ?, recordatorio_at = ?, recordatorios = 2, siguiente_at = NULL WHERE id = ?', t0, t0, t0, altaDe(quoteId).id);
    await altasTick(Date.now());
    expect(altaDe(quoteId).estado).toBe('atencion');
    // Sin cambios en su dominio, sigue detenida.
    await altasTick(Date.now() + 1000);
    expect(altaDe(quoteId).estado).toBe('atencion');
    mw.dnsDelDominio.set(d, { txt: true });
    await altasTick(Date.now() + 7 * 60 * 60_000);
    expect(altaDe(quoteId).estado).toBe('esperando_dns');
  });

  it('tras el cobro pide el dominio, crea los buzones, da los registros y termina, sin web y sin tocar su DNS', async () => {
    const { quoteId, email } = await contratarCorreo(2);
    expect(listProvisionJobs({ quoteId }).every((j) => j.status === 'done')).toBe(true);
    let a = altaDe(quoteId);
    expect(a).toMatchObject({ tipo: 'correo', estado: 'esperando_dominio', modo: 'pendiente', buzones_max: 2 });
    expect(correosA(email).some((c) => c.subject.includes('Indica el dominio de tu correo'))).toBe(true);
    const token = tokenDe(email);


    const d = 'gestoriasol-propio.es';
    const vista = await conDominio(token, d);
    expect(vista).toMatchObject({ tipo: 'correo', puedePedirNuevo: true, puedeIndicarBuzones: true, buzonesMax: 2 });
    expect(vista.registros.map((x: Json) => x.tipo)).toEqual(['TXT']);
    const r = await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: ['info', 'ana', 'INFO'] });
    expect(r.json.alta).toMatchObject({ fase: 'cambiar', buzones: [`info@${d}`, `ana@${d}`] });
    expect(altaDe(quoteId).estado).toBe('esperando_dns');

    mw.dnsDelDominio.set(d, { txt: true, mx: true });
    await altasTick(Date.now() + 20 * 60_000);
    a = altaDe(quoteId);
    expect(a.estado, a.ultimo_error ?? '').toBe('hecho');
    expect(a).toMatchObject({ servicio_id: null, proyecto_id: null });
    expect(correosA(email).some((c) => c.subject.startsWith('Tu correo ya está activo'))).toBe(true);
    // Nunca se pide a Mailway que escriba en el DNS del cliente.
    expect(mw.calls.filter((c) => c.path === '/api/domains' && (c.body as Json)?.domain === d).every((c) => (c.body as Json).autoDns === false)).toBe(true);
    expect(mw.calls.some((c) => c.path.includes('/cloudflare/apply'))).toBe(false);
  });

  it('añade los registros nuevos y deja los anteriores: se le dice cuál sobra, una vez, y no se da por activo', async () => {
    const { quoteId, email } = await contratarCorreo(1);
    const token = tokenDe(email);
    const d = 'conresto.es';
    await conDominio(token, d);
    await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: ['info'] });
    const ver = async () => (await call('GET', `/api/portal/altas/${token}`, portal)).json.alta;
    const mx = (await ver()).registros.find((r: Json) => r.tipo === 'MX');
    const dominio = mw.domains.find((x) => x.domain === d)!;
    const medir = (min: number) => altasTick(Date.now() + min * 60_000);
    const avisos = () => correosA(email).filter((c) => c.subject.startsWith('Falta un cambio'));
    const check = (found: string) => ({ id: 'mx', label: 'MX', type: 'MX', name: d, expected: `${mx.prioridad} ${mx.valor}`, found, status: 'mismatch', required: true });

    // Solo el de antes: todavía no ha hecho nada y «Pendiente» lo dice todo.
    dominio.checks = [check('5 mx.anterior.test')];
    await medir(20);
    expect((await ver()).registros.some((r: Json) => r.aviso)).toBe(false);

    dominio.checks = [check(`5 mx.anterior.test., ${mx.prioridad} ${mx.valor}`)];
    await medir(40);
    expect((await ver()).registros.find((r: Json) => r.tipo === 'MX').aviso).toContain('(mx.anterior.test)');
    // Puede estar a mitad del cambio: se espera una hora antes de escribirle.
    expect(avisos()).toHaveLength(0);
    const hace = (h: number) => {
      const dns = { ...JSON.parse(altaDe(quoteId).estado_dns!), corregirDesde: Date.now() - h * 3_600_000 };
      negocioRun('UPDATE altas_web SET estado_dns = ? WHERE quote_id = ?', JSON.stringify(dns), quoteId);
    };
    hace(2);
    await medir(60);
    await medir(80);
    expect(avisos()).toHaveLength(1);
    expect(avisos()[0].html).toContain('mx.anterior.test');
    expect(altaDe(quoteId)).toMatchObject({ estado: 'esperando_dns', fase: 'cambiar' });

    dominio.checks = [];
    mw.dnsDelDominio.set(d, { txt: true, mx: true });
    await medir(100);
    expect(altaDe(quoteId).estado, altaDe(quoteId).ultimo_error ?? '').toBe('hecho');
    expect((await ver()).registros.some((r: Json) => r.aviso)).toBe(false);
  });

  it.each([
    ['SPF', 'v=spf1 mx -all', 'v=spf1 include:otro.test -all | v=spf1 mx -all'],
    ['DMARC', 'v=DMARC1; p=none', 'v=DMARC1; p=reject | v=DMARC1; p=none'],
  ])('dos registros %s: su página dice que solo puede haber uno', async (nombre, valor, found) => {
    const { email } = await contratarCorreo(1);
    const token = tokenDe(email);
    const d = `dos-${nombre.toLowerCase()}.es`;
    await conDominio(token, d);
    await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: ['info'] });
    const host = nombre === 'DMARC' ? `_dmarc.${d}` : d;
    const real = globalThis.fetch;
    // El Mailway de mentira no da este TXT: se añade a su lista de registros.
    globalThis.fetch = (async (u: string | URL, init?: RequestInit) => {
      const r = await real(u, init);
      if (!/^\/api\/domains\/[^/]+\/dns$/.test(new URL(String(u)).pathname)) return r;
      const cuerpo = (await r.json()) as { records: Json[] };
      return new Response(JSON.stringify({ ...cuerpo, records: [...cuerpo.records, { type: 'TXT', name: host, content: valor }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      mw.domains.find((x) => x.domain === d)!.checks = [{ id: nombre, label: nombre, type: 'TXT', name: host, expected: valor, found, status: 'mismatch', required: true }];
      await altasTick(Date.now() + 20 * 60_000);
    } finally {
      globalThis.fetch = real;
    }
    const vista = (await call('GET', `/api/portal/altas/${token}`, portal)).json.alta;
    expect(vista.registros.find((r: Json) => r.valor === valor).aviso).toContain(`más de un registro ${nombre}`);
  });

  it('lo que crea el alta se ve en el Área de clientes sin esperar a que caduque lo guardado', async () => {
    const { email, workspaceId } = await contratarCorreo(1);
    const token = tokenDe(email);
    const enSuArea = async () => {
      const v = await vistaCorreoCuenta(workspaceId, { canManage: true });
      return v.enabled ? [v.domains.map((d) => d.domain), v.mailboxes.map((b) => b.email)] : null;
    };
    expect(await enSuArea()).toEqual([[], []]);
    const d = 'gestoria-al-momento.es';
    await conDominio(token, d);
    expect(await enSuArea()).toEqual([[d], []]);
    await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: ['ana'] });
    expect(await enSuArea()).toEqual([[d], [`ana@${d}`]]);
  });

  it('sin dominio propio pide uno nuevo: se compra tras el cobro y el correo queda activo, sin web', async () => {
    const { quoteId, email } = await contratarCorreo(1);
    const token = tokenDe(email);
    const r = await call('POST', `/api/portal/altas/${token}/nuevo`, portal);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    await pagar(altaDe(quoteId).extra_quote_id!);
    expect(correosA(email).some((c) => c.subject.includes('Elige el nombre de tu dominio'))).toBe(true);
    const d = JSON.parse(altaDe(quoteId).opciones)[0].dominio as string;
    mw.dnsDelDominio.set(d, { txt: true, mx: true });
    expect((await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: d })).status).toBe(200);
    await altasTick(Date.now() + 20 * 60_000);
    const a = altaDe(quoteId);
    expect(a.estado, a.ultimo_error ?? '').toBe('hecho');
    expect(a).toMatchObject({ dominio: d, servicio_id: null, buzon: `info@${d}` });
  });

  describe('dominio nuevo: las direcciones se eligen con el nombre', () => {
    /** Con el dominio nuevo pagado y los nombres propuestos. */
    async function conDominioNuevo(buzones: number, d: string) {
      const c = await contratarCorreo(buzones);
      const token = tokenDe(c.email);
      expect((await call('POST', `/api/portal/altas/${token}/nuevo`, portal)).status).toBe(200);
      await pagar(altaDe(c.quoteId).extra_quote_id!);
      mw.dnsDelDominio.set(d, { txt: true, mx: true });
      const elegir = (cuerpo: Json) => call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: d, ...cuerpo });
      return { ...c, token, elegir };
    }

    it('crea las que indica, no «info», y el correo final no dice que falte ninguna', async () => {
      const d = 'dosdirecciones.es';
      const { quoteId, email, workspaceId, token, elegir } = await conDominioNuevo(2, d);
      const antes = (await call('GET', `/api/portal/altas/${token}`, portal)).json.alta;
      expect(antes).toMatchObject({ puedeElegir: true, direccionesAlElegir: ['info'], buzones: [], buzonesMax: 2 });

      const r = await elegir({ buzones: ['Hola', `citas@${d}`, 'hola'] });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.alta).toMatchObject({ direccionesAlElegir: null, buzones: [`hola@${d}`, `citas@${d}`] });
      await altasTick(Date.now() + 20 * 60_000);
      const a = altaDe(quoteId);
      expect(a.estado, a.ultimo_error ?? '').toBe('hecho');
      expect(mw.mailboxes.filter((m) => m.domain === d).map((m) => m.localPart).sort()).toEqual(['citas', 'hola']);
      const fin = correosA(email).find((c) => c.subject.startsWith('Tu correo ya está activo'))!;
      expect(fin.html).toContain(`hola@${d}`);
      expect(fin.html).not.toContain('sin crear');
      expect(listAltas({ workspaceId })).toHaveLength(1);
    });

    it.each(['portal', 'token'])('correo final sin enlace por falta de %s ofrece ayuda para crear contraseña', async (motivo) => {
      const d = `sinenlace-${motivo}.es`;
      const { quoteId, email, elegir } = await conDominioNuevo(1, d);
      if (motivo === 'portal') savePortalSettings({ publicUrl: '' });
      else negocioRun('UPDATE altas_web SET token_enc = ? WHERE id = ?', 'no_descifrable', altaDe(quoteId).id);
      try {
        expect((await elegir({ buzones: ['info'] })).status).toBe(200);
        await altasTick(Date.now() + 20 * 60_000);
        expect(altaDe(quoteId).estado).toBe('hecho');
        const fin = correosA(email).find((c) => c.subject.startsWith('Tu correo ya está activo'))!;
        expect(fin.text).toContain('Solicita ayuda para configurar la contraseña de tu correo.');
        expect(fin.html).not.toContain('Crear mi contraseña');
        expect(fin.html).not.toContain('/dominio/');
        expect(fin.text).not.toContain('ha caducado');
      } finally {
        savePortalSettings({ publicUrl: 'https://www.nubimio.test' });
      }
    });

    it('una dirección que no vale o de más se corrige antes de comprar nada', async () => {
      const d = 'unadireccion.es';
      const { quoteId, elegir } = await conDominioNuevo(1, d);
      const compras = reg.compras.length;
      for (const [buzones, code] of [
        [['hola', 'citas'], 'demasiados_buzones'],
        [['hola@otro.es'], 'buzones_invalidos'],
        [['con espacios'], 'buzones_invalidos'],
        [['configuration'], 'buzones_invalidos'],
        [[], 'buzones_invalidos'],
      ] as const) {
        const r = await elegir({ buzones });
        expect([r.status, r.json.code], JSON.stringify(buzones)).toEqual([400, code]);
      }
      expect(altaDe(quoteId)).toMatchObject({ estado: 'esperando_dominio', dominio: null, buzones: null });
      expect(reg.compras.length).toBe(compras);
      expect((await elegir({ buzones: ['hola'] })).json.alta.buzones).toEqual([`hola@${d}`]);
    });

    it('al contratar otro buzón a mitad del alta no se crea «info» además de las elegidas', async () => {
      const d = 'otradireccion.es';
      const { quoteId, workspaceId, email, elegir } = await conDominioNuevo(1, d);
      reg.caido = true;
      try {
        await elegir({ buzones: ['hola'] });
        await contratarCorreo(1, workspaceId);
        expect(altaDe(quoteId)).toMatchObject({ estado: 'registrando', buzones_max: 2, buzones: '["hola"]' });
      } finally {
        reg.caido = false;
      }
      await altasTick(Date.now() + 20 * 60_000);
      expect(altaDe(quoteId).estado).toBe('hecho');
      expect(mw.mailboxes.filter((m) => m.domain === d).map((m) => m.localPart)).toEqual(['hola']);
      expect(correosA(email).find((c) => c.subject.startsWith('Tu correo ya está activo'))!.html).toContain('un buzón contratado sin crear');
    });
  });

  it('utiliza más direcciones de las contratadas: se para, avisa y sigue sola al cobrar las que faltan', async () => {
    const { quoteId, email, workspaceId } = await contratarCorreo(1);
    const token = tokenDe(email);
    await conDominio(token, 'muchas.es');
    let r = await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: ['info'], faltan: true });
    expect(r.json.alta.estado).toBe('atencion');
    expect(listWorkspaceAlerts(workspaceId).some((x) => x.type === 'alta_web')).toBe(true);
    expect(mw.mailboxes.some((m) => m.domain === 'muchas.es')).toBe(false);

    const extra = await contratarCorreo(2, workspaceId);
    let a = altaDe(quoteId);
    expect(a).toMatchObject({ estado: 'esperando_dns', fase: 'preparar', buzones_max: 3, buzones: null });
    expect(listAltas({ workspaceId })).toHaveLength(1);
    // Repetir el trabajo no suma dos veces.
    const { alCobrarBuzones } = await import('../src/altaweb');
    await alCobrarBuzones(extra.quoteId, workspaceId, 2);
    a = altaDe(quoteId);
    expect(a.buzones_max).toBe(3);
    r = await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: ['info', 'ana', 'luis'] });
    expect(r.json.alta).toMatchObject({ fase: 'cambiar', buzonesMax: 3 });

    // Con el correo ya en marcha, el buzón pagado amplía los que puede crear y el cliente recibe dónde hacerlo.
    const otra = await contratarCorreo(1, workspaceId);
    const trabajo = listProvisionJobs({ quoteId: otra.quoteId }).find((j) => j.kind === 'mailboxes')!;
    expect(trabajo).toMatchObject({ status: 'done', last_error: null });
    expect(listAltas({ workspaceId })).toHaveLength(1);
  });

  describe('más direcciones que buzones contratados', () => {
    const anterior = { mailboxes: 0, extra_mailbox_product_id: null as string | null };
    beforeAll(async () => {
      const { getProduct, updateProduct } = await import('../src/db');
      const p = getProduct(prod.buzon)!;
      Object.assign(anterior, { mailboxes: p.mailboxes, extra_mailbox_product_id: p.extra_mailbox_product_id });
      updateProduct(prod.buzon, { mailboxes: 1, extra_mailbox_product_id: prod.buzon });
      saveQuoteSettings({ autoQuoteUpgrades: true });
    });
    afterAll(async () => {
      const { updateProduct } = await import('../src/db');
      updateProduct(prod.buzon, anterior);
      saveQuoteSettings({ autoQuoteUpgrades: false });
    });

    it('le da el precio, crea los contratados, no toca el correo hasta el pago y después crea los demás', async () => {
      const d = 'tresbuzones.es';
      const { quoteId, email } = await contratarCorreo(1);
      const token = tokenDe(email);
      const vista = await conDominio(token, d);
      expect(vista).toMatchObject({ buzonesMax: 1, buzonAdicional: { priceCents: 1500, anual: true }, buzonesEnEspera: null });
      const enviar = (body: Json) => call('POST', `/api/portal/altas/${token}/buzones`, portal, body);
      expect((await enviar({ buzones: ['info', 'ana', 'luis'], correo: 'si' })).json.code).toBe('demasiados_buzones');

      let r = await enviar({ buzones: ['info', 'ana', 'luis'], correo: 'si', anadir: true });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.presupuestoUrl).toMatch(/\/presupuesto\//);
      expect(r.json.alta).toMatchObject({ estado: 'esperando_dns', fase: 'preparar', buzones: [`info@${d}`], buzonesEnEspera: { direcciones: [`ana@${d}`, `luis@${d}`], presupuestoUrl: r.json.presupuestoUrl } });
      expect(r.json.alta.registros.some((x: Json) => x.tipo === 'MX')).toBe(false);
      expect(mw.mailboxes.filter((m) => m.domain === d).map((m) => m.localPart)).toEqual(['info']);
      const q = getQuote(altaDe(quoteId).buzones_quote_id!)!;
      expect(JSON.parse(q.lines)).toMatchObject([{ productId: prod.buzon, qty: 2, unitCents: 1500 }]);
      expect(q.status).toBe('sent');

      // Volver a pedir lo mismo no crea otro presupuesto, y el buzón creado no se cambia por otro.
      r = await enviar({ buzones: ['info', 'ana', 'luis'], anadir: true });
      expect(altaDe(quoteId).buzones_quote_id).toBe(q.id);
      expect((await enviar({ buzones: ['ana'] })).json.code).toBe('buzones_cerrados');

      await pagar(q.id);
      const a = altaDe(quoteId);
      expect(a).toMatchObject({ fase: 'cambiar', buzones_max: 3, buzones_extra: null });
      expect(mw.mailboxes.filter((m) => m.domain === d).map((m) => m.localPart).sort()).toEqual(['ana', 'info', 'luis']);
      const correo = correosA(email).find((c) => c.subject.includes(`Activa el correo de ${d}`))!;
      for (const n of ['info', 'ana', 'luis']) expect(correo.text).toContain(`${n}@${d}`);
    });

    it('si el alta había parado por tardar, al pagar los que faltan continúa sin recordarle nada', async () => {
      const d = 'tardeypaga.es';
      const { quoteId, email } = await contratarCorreo(1);
      const token = tokenDe(email);
      await conDominio(token, d);
      await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: ['info', 'ana'], correo: 'si', anadir: true });
      const a = altaDe(quoteId);
      negocioRun("UPDATE altas_web SET estado = 'atencion', ultimo_error = ? WHERE id = ?", 'El cliente no ha contratado los buzones que le faltan ni ha elegido con cuáles seguir en 14 días.', a.id);
      await pagar(a.buzones_quote_id!);
      expect(altaDe(quoteId)).toMatchObject({ fase: 'cambiar', buzones_max: 2 });
      expect(altaDe(quoteId).estado).not.toBe('atencion');
      const { negocioGet } = await import('../src/db');
      expect(negocioGet("SELECT 1 FROM altas_web_eventos WHERE alta_id = ? AND tipo = 'recordatorio'", a.id)).toBeUndefined();
    });

    it('prefiere seguir con el contratado: se retira el presupuesto y el alta continúa', async () => {
      const d = 'solouno.es';
      const { quoteId, email } = await contratarCorreo(1);
      const token = tokenDe(email);
      await conDominio(token, d);
      const enviar = (body: Json) => call('POST', `/api/portal/altas/${token}/buzones`, portal, body);
      await enviar({ buzones: ['info', 'ana'], correo: 'si', anadir: true });
      const q = altaDe(quoteId).buzones_quote_id!;
      const r = await enviar({ buzones: ['info'], correo: 'si' });
      expect(r.json.alta).toMatchObject({ fase: 'cambiar', buzones: [`info@${d}`], buzonesEnEspera: null });
      expect(getQuote(q)!.status).toBe('cancelled');
    });

    it('la contraseña no se pide hasta que están todos los buzones, y nunca se cambia la de uno que ya utiliza', async () => {
      const d = 'yausado.es';
      const { quoteId, email, workspaceId } = await contratarCorreo(1);
      const token = tokenDe(email);
      await conDominio(token, d);
      const enviar = (body: Json) => call('POST', `/api/portal/altas/${token}/buzones`, portal, body);
      const crear = (n: string) => call('POST', `/api/portal/altas/${token}/contrasena`, portal, { buzon: `${n}@${d}`, contrasena: 'Olivo-Tren-Mesa-42' });
      const r = await enviar({ buzones: ['info', 'ana', 'luis'], correo: 'si', anadir: true });
      expect(r.json.alta.activarCorreo).toBeNull();
      expect((await crear('info')).json.code).toBe('buzon_no_disponible');
      await pagar(altaDe(quoteId).buzones_quote_id!);

      const buzon = (n: string) => mw.mailboxes.find((m) => m.email === `${n}@${d}`)!;
      const cambios = (id: string) => mw.calls.filter((c) => c.method === 'POST' && c.path === `/api/mailboxes/${id}/password`).length;
      // Uno lo configura el titular por su cuenta; otro lo cambia desde el Área de clientes.
      buzon('info').configuredAt = Date.now();
      const { nuevaContrasenaBuzon } = await import('../src/cuentacorreo');
      const { getWorkspace } = await import('../src/db');
      await nuevaContrasenaBuzon(getWorkspace(workspaceId)!, buzon('ana').id);
      const antes = cambios(buzon('ana').id);
      expect((await crear('info')).json.code).toBe('contrasena_creada');
      expect((await crear('ana')).json.code).toBe('contrasena_creada');
      expect(cambios(buzon('info').id)).toBe(0);
      expect(cambios(buzon('ana').id)).toBe(antes);
      expect((await crear('luis')).json.alta.activarCorreo.buzones).toEqual([
        { email: `info@${d}`, estado: 'suya' },
        { email: `ana@${d}`, estado: 'suya' },
        { email: `luis@${d}`, estado: 'creada' },
      ]);
    });

    it('alternar direcciones no crea presupuestos sin fin: al llegar al tope lo lleva una persona', async () => {
      const { quoteId, email, workspaceId } = await contratarCorreo(1);
      const token = tokenDe(email);
      await conDominio(token, 'alternar.es');
      const enviar = (n: number) => call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: ['info', 'ana', 'luis'].slice(0, n), correo: 'si', anadir: true });
      const cuantos = () => negocioAll('SELECT id FROM quotes WHERE workspace_id = ?', workspaceId).length;
      const antes = cuantos();
      for (const n of [2, 3, 2, 3, 2, 3]) await enviar(n);
      expect(cuantos() - antes).toBe(3);
      expect(altaDe(quoteId).estado).toBe('atencion');
    });

    it('con las ampliaciones automáticas desactivadas no hay precio ni presupuesto', async () => {
      const { quoteId, email } = await contratarCorreo(1);
      const token = tokenDe(email);
      saveQuoteSettings({ autoQuoteUpgrades: false });
      const vista = await conDominio(token, 'sinautomatico.es');
      const r = await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: ['info', 'ana'], correo: 'si', anadir: true });
      saveQuoteSettings({ autoQuoteUpgrades: true });
      expect(vista.buzonAdicional).toBeNull();
      expect(r.status).toBe(200);
      expect(altaDe(quoteId)).toMatchObject({ estado: 'atencion', buzones_quote_id: null });
    });

    it('uno aceptado y sin pagar no se olvida ni se cambia por otro', async () => {
      const { quoteId, email } = await contratarCorreo(1);
      const token = tokenDe(email);
      await conDominio(token, 'aceptado.es');
      const enviar = (buzones: string[]) => call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones, correo: 'si', anadir: true });
      await enviar(['info', 'ana']);
      const q = altaDe(quoteId).buzones_quote_id!;
      negocioRun("UPDATE quotes SET status = 'accepted' WHERE id = ?", q);
      await enviar(['info', 'ana', 'luis']);
      expect(altaDe(quoteId).buzones_quote_id).toBe(q);
      await enviar(['info']);
      expect(altaDe(quoteId).buzones_quote_id).toBe(q);
      expect(getQuote(q)!.status).toBe('accepted');
    });

    it('con dos altas abiertas, el pago va a la que lo pidió, también si el trabajo se repite', async () => {
      const una = await contratarYCobrar({ conDominio: false, negocio: 'Dos Altas' });
      const otra = await contratarYCobrar({ conDominio: false, negocio: 'Dos Altas', cliente: { workspaceId: una.workspaceId } });
      expect(otra.workspaceId).toBe(una.workspaceId);
      const { alCobrarBuzones } = await import('../src/altaweb');
      // El orden de la lista no decide: se prueba con las dos.
      for (const [suya, ajena] of [[una, otra], [otra, una]]) {
        const nuevo = await call('POST', '/api/quotes', admin, { workspaceId: una.workspaceId, customerName: 'Dos Altas', title: 'Buzón adicional', email: una.email, lines: [{ label: 'Solo correo: buzón al año', qty: 1, unitCents: 1500, period: 'yearly', productId: prod.buzon }] });
        const quoteId = nuevo.json.quote.id;
        negocioRun('UPDATE altas_web SET buzones_quote_id = ? WHERE quote_id = ?', quoteId, suya.quoteId);
        const antes = [altaDe(suya.quoteId).buzones_max, altaDe(ajena.quoteId).buzones_max];
        await alCobrarBuzones(quoteId, una.workspaceId, 1);
        negocioRun('UPDATE altas_web SET buzones_quote_id = NULL WHERE quote_id = ?', suya.quoteId);
        await alCobrarBuzones(quoteId, una.workspaceId, 1);
        expect([altaDe(suya.quoteId).buzones_max, altaDe(ajena.quoteId).buzones_max]).toEqual([antes[0] + 1, antes[1]]);
      }
    });

    it('al cancelar el alta se retira el presupuesto de los buzones', async () => {
      const { quoteId, email } = await contratarCorreo(1);
      const token = tokenDe(email);
      await conDominio(token, 'cancelada-buzones.es');
      await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones: ['info', 'ana'], correo: 'si', anadir: true });
      const a = altaDe(quoteId);
      const { cancelarAlta } = await import('../src/altaweb');
      cancelarAlta(a.id);
      expect(getQuote(a.buzones_quote_id!)!.status).toBe('cancelled');
    });

    it('más de los que admite su plan: lo decide una persona y no se crea nada', async () => {
      const { quoteId, email } = await contratarCorreo(1);
      const token = tokenDe(email);
      await conDominio(token, 'demasiadas.es');
      const buzones = Array.from({ length: 45 }, (_, i) => `b${i}`);
      const { getProduct, updateProduct } = await import('../src/db');
      updateProduct(prod.buzon, { extra_mailbox_product_id: null });
      const r = await call('POST', `/api/portal/altas/${token}/buzones`, portal, { buzones, correo: 'si', anadir: true });
      updateProduct(prod.buzon, { extra_mailbox_product_id: prod.buzon });
      expect(getProduct(prod.buzon)!.extra_mailbox_product_id).toBe(prod.buzon);
      expect(r.json).not.toHaveProperty('presupuestoUrl');
      expect(altaDe(quoteId)).toMatchObject({ estado: 'atencion', buzones_quote_id: null });
      expect(mw.mailboxes.some((m) => m.domain === 'demasiadas.es')).toBe(false);
    });
  });
});

describe('presupuesto aparte del dominio que no se paga', () => {
  const cerrar = (id: string, estado: string) => negocioRun('UPDATE quotes SET status = ? WHERE id = ?', estado, id);
  it('«Dominio nuevo» caducado: el cliente vuelve a poder indicar el suyo o pedir otro', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: false, negocio: 'Librería Sol' });
    const token = tokenDe(email);
    await call('POST', `/api/portal/altas/${token}/nuevo`, portal);
    const extra = altaDe(quoteId).extra_quote_id!;
    await altasTick();
    expect(altaDe(quoteId).estado).toBe('esperando_pago_extra');
    const correos = correosA(email).length;
    cerrar(extra, 'expired');
    await altasTick();
    await altasTick();
    expect(altaDe(quoteId)).toMatchObject({ estado: 'esperando_dominio', modo: 'pendiente', extra_quote_id: null });
    expect(correosA(email).slice(correos).map((c) => c.subject)).toEqual([expect.stringContaining('¿Tienes ya un dominio')]);
    expect(await verAlta(token)).toMatchObject({ puedeIndicarPropio: true, presupuestoUrl: null });
    const r = await call('POST', `/api/portal/altas/${token}/nuevo`, portal);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(altaDe(quoteId).extra_quote_id).not.toBe(extra);
  });

  it('sobrecoste rechazado: puede elegir otro nombre y no se compra nada', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Taller Luna' });
    const token = tokenDe(email);
    reg.precios.set('lunacara.com', 3000);
    const compras = reg.compras.length;
    await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'lunacara.com' });
    cerrar(altaDe(quoteId).extra_quote_id!, 'rejected');
    await altasTick();
    expect(altaDe(quoteId)).toMatchObject({ estado: 'esperando_dominio', modo: 'nuevo', dominio: null });
    expect(await verAlta(token)).toMatchObject({ puedeElegir: true });
    expect(reg.compras.length).toBe(compras);
  });

  it('aceptado y sin pagar: la página sigue llevando a pagarlo; cobrado tarde, se avisa y no se compra', async () => {
    const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: false, negocio: 'Bar Tarde' });
    const token = tokenDe(email);
    await call('POST', `/api/portal/altas/${token}/nuevo`, portal);
    const extra = altaDe(quoteId).extra_quote_id!;
    cerrar(extra, 'accepted');
    await altasTick();
    expect((await verAlta(token)).presupuestoUrl).toMatch(/\/presupuesto\//);
    cerrar(extra, 'cancelled');
    await altasTick();
    expect(altaDe(quoteId).estado).toBe('esperando_dominio');
    const compras = reg.compras.length;
    await alCobrarDominio(extra, workspaceId);
    expect(listWorkspaceAlerts(workspaceId).filter((x) => x.type === 'quote_alta_extra_tardio')).toHaveLength(1);
    expect(reg.compras.length).toBe(compras);
  });
});

describe('errores', () => {
  it('sin maqueta: pasa a atención y avisa a la administración', async () => {
    const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: true, maqueta: null, negocio: 'Sin Maqueta' });
    const token = tokenDe(email);
    await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'sinmaqueta.es' });
    const a = altaDe(quoteId);
    expect(a.estado).toBe('atencion');
    expect(a.ultimo_error).toContain('maqueta');
    expect(listWorkspaceAlerts(workspaceId).some((x) => x.type === 'alta_web')).toBe(true);
  });

  it('con el contrato terminado no se compra, no se recuerda y la página no pide nada; al anular el fin, sigue', async () => {
    const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: true, negocio: 'Mercería Final' });
    const token = tokenDe(email);
    const alta = altaDe(quoteId);
    const t0 = Date.now();
    negocioRun('UPDATE altas_web SET recordatorio_at = ?, fase_at = ? WHERE id = ?', t0, t0, alta.id);
    const compras = reg.compras.length;
    await terminarContrato(workspaceId);
    const vista = await verAlta(token);
    expect(vista).toMatchObject({ estado: 'cancelada', contratoTerminado: true, opciones: [], puedeElegir: false, puedeIndicarPropio: false, puedePedirNuevo: false, presupuestoUrl: null });
    for (const [ruta, body] of [['elegir', { dominio: 'merceriafinal.es' }], ['propio', { dominio: 'merceria-final.com' }], ['nuevo', undefined]] as const) {
      const r = await call('POST', `/api/portal/altas/${token}/${ruta}`, portal, body);
      expect([ruta, r.status, r.json.code]).toEqual([ruta, 409, 'alta_cerrada']);
    }
    expect((await call('POST', `/api/altas-web/${alta.id}/reintentar`, admin, {})).status).toBe(409);
    for (const dias of [4, 8, 15, 29]) await altasTick(t0 + dias * DIA);
    expect(correosA(email).filter((c) => c.subject.startsWith('Recordatorio:'))).toEqual([]);
    expect(reg.compras.length).toBe(compras);
    // Está pagado y sin entregar: lo decide una persona.
    expect(contratosPorRevisar().filter((x) => x.id === workspaceId)).toMatchObject([{ motivo: 'alta_a_medias' }]);

    await deshacerFin(workspaceId);
    expect(contratosPorRevisar().filter((x) => x.id === workspaceId)).toEqual([]);
    expect(await verAlta(token)).toMatchObject({ estado: 'esperando_dominio', contratoTerminado: false, puedeElegir: true });
    expect((await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'merceriafinal.es' })).status).toBe(200);
    expect(reg.compras.length).toBe(compras + 1);
  });

  it('si el contrato termina con la compra en marcha, no se repite y «Pendiente» dice qué dominio comprobar', async () => {
    const { quoteId, email, workspaceId } = await contratarYCobrar({ conDominio: true, negocio: 'Bar Cortado' });
    const token = tokenDe(email);
    reg.caido = true;
    await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'barcortado.es' });
    expect(altaDe(quoteId).estado).toBe('registrando');
    await terminarContrato(workspaceId);
    reg.caido = false;
    const compras = reg.compras.length;
    for (const h of [1, 5, 24, 72]) await altasTick(Date.now() + h * 3_600_000);
    expect(reg.compras.length).toBe(compras);
    expect(contratosPorRevisar().find((x) => x.id === workspaceId)?.motivo).toBe('alta_a_medias');
  });

  it('registrador caído: sigue registrando, con un reintento programado', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Bar Caido' });
    const token = tokenDe(email);
    reg.caido = true;
    const antes = Date.now();
    const r = await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'barcaido.es' });
    expect(r.status).toBe(200);
    const a = altaDe(quoteId);
    expect(a.estado).toBe('registrando');
    expect(a.intentos).toBe(1);
    expect(a.siguiente_at!).toBeGreaterThan(antes);
    expect(a.ultimo_error).toContain('no responde');
  });
});

describe('recordatorios y respuestas por correo', () => {
  it('recuerda a los 3 y 7 días y pasa a atención a los 14', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Zapatería Lenta' });
    const a = altaDe(quoteId);
    const t0 = Date.now();
    negocioRun('UPDATE altas_web SET created_at = ?, recordatorio_at = ? WHERE id = ?', t0, t0, a.id);
    const recordatorios = () => correosA(email).filter((c) => c.subject.startsWith('Recordatorio:')).length;
    await altasTick(t0 + 2 * DIA);
    expect(recordatorios()).toBe(0);
    await altasTick(t0 + 3 * DIA + 1000);
    expect(recordatorios()).toBe(1);
    await altasTick(t0 + 3 * DIA + 2000);
    expect(recordatorios()).toBe(1);
    await altasTick(t0 + 7 * DIA + 1000);
    expect(recordatorios()).toBe(2);
    await altasTick(t0 + 14 * DIA + 1000);
    expect(getAlta(a.id)!.estado).toBe('atencion');
    expect(recordatorios()).toBe(2);
  });

  it('el cliente que vuelve tarde ve sus opciones y elige sin que nadie tenga que reanudar nada', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Mercería Rezagada' });
    const a = altaDe(quoteId);
    const token = tokenDe(email);
    const t0 = Date.now() - 20 * DIA;
    negocioRun('UPDATE altas_web SET created_at = ?, fase_at = ?, recordatorio_at = ?, recordatorios = 2 WHERE id = ?', t0, t0, t0, a.id);
    await altasTick(Date.now());
    expect(getAlta(a.id)!.estado).toBe('atencion');
    // Abrir la página no reanuda nada: solo enseña lo que puede hacer.
    expect(await verAlta(token)).toMatchObject({ estado: 'esperando_dominio', puedeElegir: true });
    expect(getAlta(a.id)!.estado).toBe('atencion');
    const antes = correosA(email).length;
    const r = await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: JSON.parse(a.opciones)[0].dominio });
    expect(r.status).toBe(200);
    expect(getAlta(a.id)!.estado).not.toBe('atencion');
    expect(correosA(email).slice(antes).filter((c) => c.subject.startsWith('Recordatorio:'))).toHaveLength(0);
  });

  it('«Reintentar» a un cliente que no contestó le escribe otra vez y le da otros 14 días', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Ferretería Tardona' });
    const a = altaDe(quoteId);
    const t0 = Date.now() - 20 * DIA;
    negocioRun('UPDATE altas_web SET created_at = ?, fase_at = ?, recordatorio_at = ?, recordatorios = 2 WHERE id = ?', t0, t0, t0, a.id);
    await altasTick(Date.now());
    expect(getAlta(a.id)!.estado).toBe('atencion');
    const antes = correosA(email).length;
    expect((await call('POST', `/api/altas-web/${a.id}/reintentar`, admin, {})).status).toBe(200);
    expect(getAlta(a.id)).toMatchObject({ estado: 'esperando_dominio', recordatorios: 0 });
    const nuevos = correosA(email).slice(antes);
    expect(nuevos).toHaveLength(1);
    expect(nuevos[0].subject).toMatch(/^Recordatorio:/);
    // La pasada siguiente no la devuelve a «atención».
    await altasTick(Date.now() + 1000);
    expect(getAlta(a.id)!.estado).toBe('esperando_dominio');
  });

  it('el número que responde el cliente elige; otro remitente no cuenta', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Peluquería Marta' });
    const a = altaDe(quoteId);
    const asunto = correosA(email).find((c) => c.subject.includes('Elige el nombre'))!.subject;
    const opciones = JSON.parse(a.opciones);
    resp.activas = true;
    try {
      resp.cola.push({ id: 'm-ajeno', de: 'otro@ajeno.test', asunto: `Re: ${asunto}`, texto: '1', recibidaAt: Date.now(), autenticado: true });
      // Su dirección, pero sin DMARC: se pasa a una persona y no se compra nada.
      resp.cola.push({ id: 'm-falso', de: email, asunto: `Re: ${asunto}`, texto: '1', recibidaAt: Date.now(), autenticado: false });
      // Su dirección y autenticado, pero un nombre que no estaba en la lista: tampoco.
      resp.cola.push({ id: 'm-libre', de: email, asunto: `Re: ${asunto}`, texto: 'caro-de-verdad.com', recibidaAt: Date.now(), autenticado: true });
      await altasTick(Date.now());
      expect(getAlta(a.id)!.dominio).toBeNull();
      expect(resp.procesadas).toEqual(expect.arrayContaining(['m-ajeno', 'm-falso', 'm-libre']));

      resp.cola.push({ id: 'm-bueno', de: email.toUpperCase(), asunto: `RE: ${asunto}`, texto: '2\n\nEl mié., Nubimio escribió:\n> 1. otro', recibidaAt: Date.now(), autenticado: true });
      await altasTick(Date.now());
      const despues = getAlta(a.id)!;
      expect(despues.dominio).toBe(opciones[1].dominio);
      expect(resp.procesadas).toContain('m-bueno');
    } finally {
      resp.activas = false;
    }
  });

  it('la respuesta con los ajustes, o después de terminar, llega a la administración y no cambia nada', async () => {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Carnicería Ajustes' });
    const a = altaDe(quoteId);
    const asunto = correosA(email).find((c) => c.subject.includes('Elige el nombre'))!.subject;
    resp.activas = true;
    try {
      for (const estado of ['publicando', 'hecho', 'cancelada']) {
        negocioRun('UPDATE altas_web SET estado = ?, siguiente_at = NULL, recordatorio_at = NULL WHERE id = ?', estado, a.id);
        resp.cola.push({ id: `m-${estado}`, de: email, asunto: `Re: ${asunto}`, texto: `Cambiad el horario (${estado})`, recibidaAt: Date.now(), autenticado: true });
        await altasTick(Date.now());
        expect(resp.procesadas).toContain(`m-${estado}`);
        expect(smtp.enviados.some((c) => c.to !== email && c.text.includes(`Cambiad el horario (${estado})`))).toBe(true);
        expect(getAlta(a.id)).toMatchObject({ estado, dominio: null });
      }
    } finally {
      resp.activas = false;
    }
  });

  it('primeros pasos: uno a los 7 días, solo con los buzones sin configurar', async () => {
    const terminada = async (negocio: string) => {
      const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio });
      const a = altaDe(quoteId);
      const d = `${negocio.toLowerCase().replace(/[^a-z]/g, '')}.es`;
      const cliente = await ensureClient({ externalRef: workspaceExternalRef(a.workspace_id), name: negocio });
      const dom = { ...mw.domains[0], id: `dom_${a.id}`, clientId: cliente.client.id, domain: d } as (typeof mw.domains)[number];
      mw.domains.push(dom);
      const buzones = ['info', 'ana'].map((l) => ({ id: `mbx_${l}_${a.id}`, domainId: dom.id, domain: d, localPart: l, email: `${l}@${d}`, displayName: l, quotaMb: 1, status: 'active' as const, usedBytes: 0, configuredAt: null as number | null }));
      mw.mailboxes.push(...buzones);
      const t0 = Date.now();
      negocioRun("UPDATE altas_web SET estado = 'hecho', dominio = ?, hecha_at = ?, siguiente_at = NULL, recordatorio_at = NULL, buzones_creados = ? WHERE id = ?", d, t0, JSON.stringify(buzones.map((b) => ({ id: b.id, email: b.email }))), a.id);
      const recibidos = () => correosA(email).filter((c) => /Primeros pasos|Ayuda y cambios/.test(c.subject));
      return { id: a.id, ws: a.workspace_id, d, t0, email, buzones, recibidos };
    };

    const uno = await terminada('Primeros Uno');
    uno.buzones[0].configuredAt = 1;
    await altasTick(uno.t0 + 7 * DIA - 1000);
    expect(uno.recibidos()).toHaveLength(0);
    await altasTick(uno.t0 + 7 * DIA + 1000);
    await altasTick(uno.t0 + 8 * DIA);
    expect(uno.recibidos()).toHaveLength(1);
    expect(uno.recibidos()[0].text).toContain(`ana@${uno.d}`);
    expect(uno.recibidos()[0].text).not.toContain(`info@${uno.d}`);
    expect(getAlta(uno.id)!.primeros_pasos).toBe('enviado');
    expect((await call('POST', `/api/altas-web/${uno.id}/primeros-pasos`, admin, { enviar: false })).json.code).toBe('primeros_pasos_cerrado');

    // Con todos los buzones configurados no queda nada que contar: no se envía.
    const lista = await terminada('Primeros Lista');
    for (const b of lista.buzones) b.configuredAt = 1;
    await altasTick(lista.t0 + 7 * DIA + 1000);
    expect(lista.recibidos()).toHaveLength(0);
    expect(getAlta(lista.id)!.primeros_pasos).toBe('omitido');

    // El cliente no lo quiere.
    const no = await terminada('Primeros No');
    expect((await call('POST', `/api/altas-web/${no.id}/primeros-pasos`, admin, { enviar: false })).json.alta.primerosPasos).toBe('no_enviar');
    // Contrato terminado: no sale nunca.
    const baja = await terminada('Primeros Baja');
    registrarFinContrato(baja.ws, Date.now() + 1);
    // Suspendida: espera, y pasado el margen ya no sale.
    const suspendida = await terminada('Primeros Suspendida');
    updateWorkspace(suspendida.ws, { dunning_stage: 2 });
    const caido = await terminada('Primeros Caido');
    mw.down = true;
    await altasTick(caido.t0 + 7 * DIA + 1000);
    mw.down = false;
    expect(caido.recibidos()).toHaveLength(0);
    await altasTick(caido.t0 + 7 * DIA + 2000);
    expect(caido.recibidos(), 'no se repite en cada ciclo').toHaveLength(0);
    await altasTick(caido.t0 + 7 * DIA + 7 * 3_600_000);
    expect(caido.recibidos()).toHaveLength(1);
    expect(getAlta(suspendida.id)!.primeros_pasos).toBeNull();
    await altasTick(caido.t0 + 11 * DIA);
    expect(getAlta(suspendida.id)!.primeros_pasos).toBe('omitido');
    expect(getAlta(baja.id)!.primeros_pasos).toBe('omitido');
    for (const x of [no, baja, suspendida]) expect(x.recibidos()).toHaveLength(0);
  });
});

describe('administración y panel de Nubimio', () => {
  it('lista, ficha, reintentar y cancelar; la clave de gestión las abre', async () => {
    const lista = await call('GET', '/api/altas-web?estado=atencion', admin);
    expect(lista.status).toBe(200);
    expect(lista.json.altas.length).toBeGreaterThan(0);
    expect(lista.json.altas.every((x: Json) => x.estado === 'atencion')).toBe(true);
    const id = lista.json.altas[0].id;
    const ficha = await call('GET', `/api/altas-web/${id}`, admin);
    expect(ficha.json.alta.eventos.length).toBeGreaterThan(0);
    expect(JSON.stringify(ficha.json)).not.toMatch(/token|token_enc|token_hash/);
    expect((await call('GET', '/api/altas-web/alw_no_existe', admin)).status).toBe(404);

    const clave = generateGestionKey();
    const fila = insertGestionKey({ name: 'Panel', key_hash: hashGestion(clave), prefix: clave.slice(0, 12), created_by: adminUser.id });
    const sesion = crearSesionGestion(fila, adminUser).session;
    const gestion = { authorization: `Bearer ${clave}`, 'x-gestion-user': adminUser.id, 'x-gestion-session': sesion };
    expect((await call('GET', '/api/altas-web', gestion)).status).toBe(200);
    expect((await call('GET', `/api/altas-web/${id}`, gestion)).status).toBe(200);
    const re = await call('POST', `/api/altas-web/${id}/reintentar`, gestion, {});
    expect(re.status, JSON.stringify(re.json)).toBe(200);
    expect((await call('POST', `/api/altas-web/${id}/primeros-pasos`, gestion, { enviar: false })).json.alta.primerosPasos).toBe('no_enviar');
    const can = await call('POST', `/api/altas-web/${id}/cancelar`, gestion, {});
    expect(can.status).toBe(200);
    expect(can.json.alta.estado).toBe('cancelada');
    expect((await call('POST', `/api/altas-web/${id}/cancelar`, gestion, {})).json.code).toBe('alta_cerrada');
    // Sin sesión de administrador, nada.
    expect((await call('GET', '/api/altas-web', {})).status).toBe(401);
  });

  it('código de traslado: va por correo al titular y nunca en la respuesta', async () => {
    const hecha = listAltas({ estado: 'hecho' }).find((a) => a.registrador)!;
    expect(hecha).toBeTruthy();
    reg.codigo = 'AUTH-SECRETO-123';
    reg.motivoCodigo = 'ok';
    const antes = smtp.enviados.length;
    const r = await call('POST', `/api/altas-web/${hecha.id}/codigo-traslado`, admin, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toEqual({ enviado: true, motivo: 'enviado' });
    expect(r.raw).not.toContain('AUTH-SECRETO-123');
    const correo = smtp.enviados.slice(antes).find((c) => c.subject.includes('Código de traslado'))!;
    expect(correo.text).toContain('AUTH-SECRETO-123');
    expect(correo.text).not.toContain('DNSSEC');

    // Con DNSSEC puesto se avisa de la espera, y a quien lo envía a mano también.
    negocioRun(
      "INSERT OR IGNORE INTO registros_dominio (id, dominio, registrador, estado, expira_at, created_at, updated_at) VALUES ('dom_dnssec', ?, ?, 'hecho', 1, 1, 1)",
      hecha.dominio, hecha.registrador,
    );
    const conDnssec = () => negocioRun("UPDATE registros_dominio SET dnssec_quiere = 1, dnssec_estado = 'activo' WHERE dominio = ?", hecha.dominio);
    conDnssec();
    const previos = smtp.enviados.length;
    await call('POST', `/api/altas-web/${hecha.id}/codigo-traslado`, admin, {});
    expect(smtp.enviados.slice(previos).find((c) => c.subject.includes('Código de traslado'))!.text).toContain('Puedes solicitar el traslado cuando quieras.');
    conDnssec();

    reg.codigo = null;
    reg.motivoCodigo = 'manual_cloudflare';
    const manual = await call('POST', `/api/altas-web/${hecha.id}/codigo-traslado`, admin, {});
    expect(manual.json).toMatchObject({ enviado: false, motivo: 'manual_cloudflare', dnssecRetirado: true });
    expect(manual.json.panelUrl).toMatch(/^https:\/\/dash\.cloudflare\.com\//);
  });
});

describe('registro de peticiones', () => {
  it('no guarda los tokens de los enlaces del cliente', async () => {
    const { ocultarTokensDeRuta } = await import('../src/app');
    const t = 'A'.repeat(43);
    expect(ocultarTokensDeRuta(`/api/portal/altas/${t}/elegir`)).toBe('/api/portal/altas/***/elegir');
    expect(ocultarTokensDeRuta(`/api/portal/quotes/by-token/${t}`)).toBe('/api/portal/quotes/by-token/***');
    expect(ocultarTokensDeRuta('/api/altas-web/alta_1')).toBe('/api/altas-web/alta_1');
    expect(ocultarTokensDeRuta('/api/whatsapp/bandeja?buscar=Ana%20Ruiz&monton=resueltas')).toBe('/api/whatsapp/bandeja?buscar=***&monton=resueltas');
  });
});

describe('sinPropuesta', () => {
  it('quita todos los bloques marcados y nada más', () => {
    expect(sinPropuesta('a<!--nubimio:propuesta-->x\ny<!--/nubimio:propuesta-->b<!--nubimio:propuesta-->z<!--/nubimio:propuesta-->c')).toBe('abc');
    expect(sinPropuesta('<p>sin marcas</p>')).toBe('<p>sin marcas</p>');
  });
});

describe('remitente y límites del registrador', () => {
  async function put(url: string, headers: Record<string, string>, body: unknown) {
    const r = await app.inject({ method: 'PUT', url, headers: { ...headers, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
    return { status: r.statusCode, json: r.json() as Json };
  }

  it('el remitente sale del perfil fiscal hasta que se guarda, y solo lo cambia la administración', async () => {
    expect((await call('GET', '/api/remitente', {})).status).toBe(401);
    const antes = await call('GET', '/api/remitente', admin);
    expect(antes.status).toBe(200);
    expect(Object.keys(antes.json.remitente).sort()).toEqual(['correo', 'direccion', 'nif', 'titular', 'whatsapp']);
    const r = await put('/api/remitente', admin, { titular: 'Nubimio S.L.', nif: 'B00000000', direccion: 'Calle Uno 1, 28001 Madrid', correo: 'hola@nubimio.test', whatsapp: '+34600000000' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.remitente.titular).toBe('Nubimio S.L.');
    expect((await put('/api/remitente', admin, { titular: 'X', nif: '', direccion: '', correo: 'no-es-correo', whatsapp: '' })).status).toBe(400);
    expect((await put('/api/remitente', admin, { titular: 'X\nY', nif: '', direccion: '', correo: '', whatsapp: '' })).status).toBe(400);

    const clave = generateGestionKey();
    const fila = insertGestionKey({ name: 'Panel 2', key_hash: hashGestion(clave), prefix: clave.slice(0, 12), created_by: adminUser.id });
    const gestion = { authorization: `Bearer ${clave}`, 'x-gestion-user': adminUser.id, 'x-gestion-session': crearSesionGestion(fila, adminUser).session };
    expect((await call('GET', '/api/remitente', gestion)).json.remitente.nif).toBe('B00000000');
    expect((await put('/api/registrador/limites', gestion, { topeCents: 1800 })).json.ajustes.topeCents).toBe(1800);
    // Topes estrechos: ni la clave de gestión ni un token suben el tope a lo grande.
    expect((await put('/api/registrador/limites', gestion, { topeCents: 50_000 })).status).toBe(400);
    expect((await put('/api/registrador/limites', gestion, { usdEurCents: 150 })).status).toBe(400);
    // La clave de gestión ve el estado del registrador, nunca sus secretos, y no puede cambiarlos.
    const ajustes = await call('GET', '/api/registrador/ajustes', gestion);
    expect(ajustes.status).toBe(200);
    expect(JSON.stringify(ajustes.json)).not.toMatch(/"token"|"clave"/);
    const r2 = await app.inject({ method: 'PATCH', url: '/api/registrador/ajustes', headers: { ...gestion, 'content-type': 'application/json' }, payload: JSON.stringify({ cloudflare: { accountId: 'x', token: 'y' } }) });
    expect(r2.statusCode).toBe(403);
    await put('/api/registrador/limites', admin, { topeCents: 1500 });
  });
});

describe('revisión completa antes de publicar', () => {
  const conAsunto = (re: RegExp) => smtp.enviados.filter((m) => re.test(m.subject));
  const enHoras = (h: number) => altasTick(Date.now() + h * 60 * 60_000);
  const revisarAlta = (id: string) => call('POST', `/api/altas-web/${id}/revisada`, admin, {});
  async function contratarYElegir(negocio: string, dominio: string, sinRevisar: boolean) {
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio, sinRevisar });
    const token = tokenDe(email);
    dns.ok.add(dominio);
    expect((await confirmarAviso(token)).status).toBe(200);
    expect((await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio })).status).toBe(200);
    await enHoras(1);
    return { quoteId, token };
  }

  it('cobrada y sin revisar: el correo no espera, la web no sale y se avisa; al marcarla se publica', async () => {
    const { quoteId, token } = await contratarYElegir('Sin Revisar', 'sinrevisar.es', true);
    let a = altaDe(quoteId);
    expect(a).toMatchObject({ estado: 'publicando', servicio_id: null, web_at: null, retraso_avisado_at: null });
    expect(a.buzon_id).toBeTruthy();
    expect((await call('GET', `/api/portal/altas/${token}`, portal)).json.alta.enRevision).toBe(true);
    await vi.waitFor(() => expect(conAsunto(/Sin Revisar: revisar la web/)).toHaveLength(1));

    // Pasado un día, un segundo aviso y ninguno más. Nunca se publica por el plazo.
    await enHoras(25);
    await enHoras(49);
    await vi.waitFor(() => expect(conAsunto(/Sin Revisar: la web sigue sin revisar/)).toHaveLength(1));
    expect(altaDe(quoteId).web_at).toBeNull();

    // La marca vale para lo que se ha mirado: con otra huella se rechaza.
    const huella = (await call('GET', `/api/altas-web/${a.id}`, admin)).json.alta.maquetaHuella;
    expect(huella).toMatch(/^[0-9a-f]{64}$/);
    expect((await call('POST', `/api/altas-web/${a.id}/revisada`, admin, { huella: '0'.repeat(64) })).json.code).toBe('maqueta_cambiada');
    const r = await call('POST', `/api/altas-web/${a.id}/revisada`, admin, { huella });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.alta).toMatchObject({ esperaRevision: false, revisadaPor: expect.stringContaining('@') });
    await enHoras(50);
    a = altaDe(quoteId);
    expect(a.estado, a.ultimo_error ?? '').toBe('hecho');
    expect((await revisarAlta(a.id)).json.code).toBe('alta_cerrada');
  });

  it('si el titular o el NIF cambian tras confirmar el aviso, el cliente lo confirma otra vez', async () => {
    const { quoteId, token } = await contratarYElegir('Titular Nuevo', 'titularnuevo.es', true);
    const a = altaDe(quoteId);
    negocioRun("UPDATE workspaces SET name = name || ' SL' WHERE id = ?", a.workspace_id);
    expect((await revisarAlta(a.id)).status).toBe(200);
    await enHoras(2);
    expect(altaDe(quoteId)).toMatchObject({ aviso_legal: null, servicio_id: null, web_at: null });
    expect((await call('GET', `/api/portal/altas/${token}`, portal)).json.alta.aviso.confirmado).toBe(false);
    expect((await confirmarAviso(token)).status).toBe(200);
    await enHoras(3);
    expect(altaDe(quoteId).estado, altaDe(quoteId).ultimo_error ?? '').toBe('hecho');
  });

  /** Otra maqueta publicada, copia de la primera: cada negocio tiene la suya. */
  async function crearMaqueta(slug: string, fuera = false): Promise<string> {
    // La del proyecto «Maquetas»; `fuera` la pone en otro proyecto, como la de un cliente.
    const proyecto = fuera ? createProject(`Otra web ${slug}`, `otra-${slug}`) : getProject(getService(maquetaId)!.project_id)!;
    const cfg: ImageConfig = { image: 'nginx:stable-alpine', port: 80, staticSite: {}, healthcheckPath: '/.skyway/health', domains: [`${slug}.propuestas.example.com`] };
    const id = createService(proyecto.id, `maqueta-${slug}`, `maqueta-${slug}`, 'image', cfg).id;
    for (const f of (await listarSitio(maquetaId)).files) await escribirArchivo(id, f.path, await leerArchivo(maquetaId, f.path, MAX_BYTES_SITIO), { bytesSitio: MAX_BYTES_SITIO });
    return id;
  }
  const asignar = (id: string, slug: string) => call('POST', `/api/altas-web/${id}/maqueta`, admin, { slug });
  const ficha = async (id: string) => (await call('GET', `/api/altas-web/${id}`, admin)).json.alta;

  it('solo admite maquetas del proyecto «Maquetas» y nunca la de un presupuesto vivo de otra cuenta', async () => {
    const { quoteId } = await contratarYCobrar({ conDominio: true, negocio: 'Frutería Sola', maqueta: null, sinRevisar: true });
    const id = altaDe(quoteId).id;
    await crearMaqueta('fuera-del-proyecto', true);
    expect((await asignar(id, 'fuera-del-proyecto')).json.code).toBe('maqueta_no_encontrada');
    await crearMaqueta('propuesta-ajena');
    const otra = await contratarYCobrar({ conDominio: false, negocio: 'Otro Negocio', maqueta: null, sinRevisar: true });
    negocioRun("UPDATE quotes SET propuesta_slug = 'propuesta-ajena', status = 'sent' WHERE id = ?", otra.quoteId);
    expect((await asignar(id, 'propuesta-ajena')).json.code).toBe('maqueta_de_otra_cuenta');
    expect((await ficha(id)).maquetas).not.toContain('propuesta-ajena');
    expect((await ficha(id)).maquetas).not.toContain('fuera-del-proyecto');
  });

  it('sin maqueta: se avisa, se asigna en la ficha y el alta continúa hasta publicar', async () => {
    await contratarYCobrar({ conDominio: false, negocio: 'Otra Panadería' });
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Sin Maqueta', maqueta: null, sinRevisar: true });
    await vi.waitFor(() => expect(conAsunto(/Sin Maqueta: falta la maqueta/).length).toBeGreaterThan(0));
    const token = tokenDe(email);
    dns.ok.add('faltamaqueta.es');
    expect((await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'faltamaqueta.es' })).status).toBe(200);
    await enHoras(1);
    let a = altaDe(quoteId);
    expect(a.estado).toBe('atencion');
    expect(await ficha(a.id)).toMatchObject({ faltaMaqueta: true, puedeAsignarMaqueta: true, propuestaSlug: null });
    expect((await revisarAlta(a.id)).json.code).toBe('sin_maqueta');

    await crearMaqueta('sin-maqueta');
    expect((await ficha(a.id)).maquetas).toContain('sin-maqueta');
    expect((await asignar(a.id, 'Mal Nombre')).status).toBe(400);
    expect((await asignar(a.id, 'no-existe')).json.code).toBe('maqueta_no_encontrada');
    // La de otro cliente no puede acabar en su dominio.
    expect((await ficha(a.id)).maquetas).not.toContain('panaderia-ruiz');
    expect((await asignar(a.id, 'panaderia-ruiz')).json.code).toBe('maqueta_de_otra_cuenta');

    const r = await asignar(a.id, 'sin-maqueta');
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.alta).toMatchObject({ faltaMaqueta: false, propuestaSlug: 'sin-maqueta', esperaRevision: true });
    expect(r.json.alta.estado).not.toBe('atencion');
    expect(r.json.alta.eventos.map((e: Json) => e.mensaje)).toContainEqual(expect.stringMatching(/Maqueta «sin-maqueta» asignada por .+@/));
    expect(listAudit({ limit: 20 }).map((x) => x.action)).toContain('alta_web_maqueta');
    await vi.waitFor(() => expect(conAsunto(/Sin Maqueta: revisar la web/)).toHaveLength(1));

    expect((await confirmarAviso(token)).status).toBe(200);
    expect((await revisarAlta(a.id)).status).toBe(200);
    await enHoras(2);
    a = altaDe(quoteId);
    expect(a.estado, a.ultimo_error ?? '').toBe('hecho');
    expect((await asignar(a.id, 'sin-maqueta')).json.code).toBe('alta_cerrada');
  });

  it('cambiar la maqueta anula la revisión y retira lo que se copió a medias', async () => {
    const { quoteId } = await contratarYCobrar({ conDominio: true, negocio: 'Cambio De Maqueta', sinRevisar: false });
    let a = altaDe(quoteId);
    expect(a.revisada_at).toBeTruthy();
    await crearMaqueta('cambio-de-maqueta');
    // Un corte dejó la web creada con archivos de la anterior, sin publicar.
    const proyecto = createProject('A medias', 'a-medias');
    const medias = createService(proyecto.id, 'web-a-medias', 'web-a-medias', 'image', { image: 'nginx:stable-alpine', port: 80, staticSite: {} } as ImageConfig).id;
    await escribirArchivo(medias, 'sobra.html', Buffer.from('<!DOCTYPE html><p>de la anterior</p>'), { bytesSitio: MAX_BYTES_SITIO });
    negocioRun('UPDATE altas_web SET servicio_id = ? WHERE id = ?', medias, a.id);

    const r = await asignar(a.id, 'cambio-de-maqueta');
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.alta).toMatchObject({ propuestaSlug: 'cambio-de-maqueta', esperaRevision: true, revisadaAt: null });
    expect((await listarSitio(medias)).files).toHaveLength(0);
    await vi.waitFor(() => expect(conAsunto(/Cambio De Maqueta: revisar otra vez/)).toHaveLength(1));
    a = altaDe(quoteId);
    expect(a.web_at).toBeNull();
  });

  it('si la maqueta cambia después de revisarla, hay que revisarla otra vez', async () => {
    const original = await leerArchivo(maquetaId, 'index.html', MAX_BYTES_SITIO);
    const { quoteId, email } = await contratarYCobrar({ conDominio: true, negocio: 'Cambiada' });
    try {
      await escribirArchivo(maquetaId, 'index.html', Buffer.concat([original, Buffer.from('<!-- otro texto -->')]), { bytesSitio: MAX_BYTES_SITIO });
      const token = tokenDe(email);
      dns.ok.add('cambiada.es');
      await confirmarAviso(token);
      await call('POST', `/api/portal/altas/${token}/elegir`, portal, { dominio: 'cambiada.es' });
      await enHoras(1);
      const a = altaDe(quoteId);
      expect(a).toMatchObject({ web_at: null, revisada_at: null, servicio_id: null });
      await vi.waitFor(() => expect(conAsunto(/Cambiada: revisar otra vez/)).toHaveLength(1));
      expect((await revisarAlta(a.id)).status).toBe(200);
      await enHoras(2);
      expect(altaDe(quoteId).estado).toBe('hecho');
    } finally {
      await escribirArchivo(maquetaId, 'index.html', original, { bytesSitio: MAX_BYTES_SITIO });
    }
  });
});
