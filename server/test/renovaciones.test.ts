/**
 * Renovaciones anuales y vencimiento por impago:
 * - recordatorio al cliente 30 y 7 días antes, una vez cada uno y solo con el
 *   ajuste activado;
 * - la suspensión por impago para la web y suspende el correo, y el pago
 *   arranca solo lo que paró el impago (nunca un servicio parado a mano);
 * - el dominio comprado solo se renueva con la renovación cobrada, una vez por
 *   año, y sin cobro se avisa a la administración.
 * Docker, Mailway, el correo saliente y Dondominio son dobles.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ fallar: false, enviados: [] as { msg: Record<string, unknown> }[] }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: Record<string, unknown>, msg: Record<string, unknown>) => {
      if (smtp.fallar) throw new Error('connect ECONNREFUSED');
      smtp.enviados.push({ msg });
    },
  };
});

const docker = vi.hoisted(() => ({ disponible: true, acciones: [] as string[] }));
vi.mock('../src/docker/client', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/docker/client')>();
  return { ...real, dockerAvailable: async () => docker.disponible };
});
vi.mock('../src/routes/services', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/routes/services')>();
  const db = await import('../src/db');
  return {
    ...real,
    // Sin Docker de verdad: se anota la acción y se marca el servicio como haría la real.
    pararOArrancarServicio: async (_p: unknown, service: { id: string }, action: 'start' | 'stop') => {
      docker.acciones.push(`${action}:${service.id}`);
      db.setServiceStopped(service.id, action === 'stop');
    },
  };
});

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken, signToken } from '../src/auth';
import { reactivateWorkspaceIfCurrent, dunningTick } from '../src/billingauto';
import { setBillingAutomation } from '../src/billingsettings';
import { cortesImpagoTick } from '../src/corteimpago';
import {
  closeDb,
  createInvoice,
  createPlan,
  getDefaultPlan,
  createProduct,
  createProject,
  createService,
  createSubscription,
  createUser,
  createWorkspaceRow,
  getService,
  getWorkspace,
  initDb,
  insertApiToken,
  listAudit,
  listWorkspaceAlerts,
  negocioAll,
  negocioGet,
  negocioRun,
  setServiceStopped,
  setSetting,
  updateInvoice,
  updateProduct,
} from '../src/db';
import { MAILWAY_SETTING } from '../src/mailway';
import { guardarAjustesRegistrador } from '../src/registrador';
import { aniversario } from '../src/cuotaanual';
import * as dominios from '../src/cuotadominio';
import { facturaDeRenovacion, proximasRenovaciones, recordatoriosRenovacionTick, renovacionesDominioTick, textoRecordatorioRenovacion } from '../src/renovaciones';
import { fechaCorreo } from '../src/brandmail';
import * as cuentacorreo from '../src/cuentacorreo';
import { ID_DOCUMENTOS } from '../src/legal';
import { resumenDeServicios } from '../src/resumenservicios';
import { diaDe } from '../src/visitasdatos';
import type { WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

type Json = any;

const DAY = 86_400_000;
const DD_CLAVE = 'ClaveDondominio-secreta';
let app: FastifyInstance;
let headers: Record<string, string>;

/** Doble de Dondominio: guarda cada orden y responde como su API. */
const dd = {
  ordenes: [] as { orden: string; params: Record<string, string> }[],
  caducidad: new Map<string, string>(),
  modos: new Map<string, string>(),
  pendiente: new Set<string>(),
  alRenovar: 'ok' as 'ok' | 'error' | 'red',
  /** Dominios que aún no están en plazo de renovación. */
  fueraDePlazo: new Set<string>(),
  alPreguntar: 'ok' as 'ok' | 'red',
  ns: new Map<string, string[]>(),
  /** Dondominio no aplica los servidores de nombres que se le mandan. */
  ignorarNs: false,
};
/** Servidores de nombres de cada zona en el doble de Cloudflare. */
const zonasCf = new Map<string, string[]>();
/** Doble del registrador de Cloudflare: las órdenes de encender o apagar la renovación automática. */
const cfRegistro = { ordenes: [] as boolean[], rechaza: false, modos: new Map<string, boolean>(), suspender: new Set<string>(), pendientes: new Set<string>() };

async function fetchDoble(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.host === 'simple-api.dondominio.net') {
    const params = Object.fromEntries(new URLSearchParams(String(init.body)));
    const orden = url.pathname.replace(/^\/|\/$/g, '');
    dd.ordenes.push({ orden, params });
    const ok = (responseData: unknown) => new Response(JSON.stringify({ success: true, errorCode: 0, responseData }), { status: 200 });
    if (orden === 'domain/update') {
      if (params.updateType === 'renewalMode') dd.modos.set(params.domain, params.renewalMode);
      if (params.updateType === 'nameservers' && !dd.ignorarNs) dd.ns.set(params.domain, params.nameservers.split(','));
      return ok({ name: params.domain });
    }
    if (orden === 'domain/getinfo' && params.infoType === 'nameservers') {
      return ok({ name: params.domain, nameservers: (dd.ns.get(params.domain) ?? []).map((name, i) => ({ order: i + 1, name })) });
    }
    if (orden === 'domain/getinfo') {
      if (dd.alPreguntar === 'red') throw new TypeError('fetch failed');
      return ok({ name: params.domain, status: 'active', renewalMode: dd.modos.get(params.domain) ?? 'autorenew', tsExpir: dd.caducidad.get(params.domain) ?? '', renewable: !dd.fueraDePlazo.has(params.domain) });
    }
    if (orden === 'domain/renew') {
      if (dd.alRenovar === 'red') throw new TypeError('fetch failed');
      if (dd.alRenovar === 'error') return new Response(JSON.stringify({ success: false, errorCode: 2100, errorCodeMsg: 'No renovable' }), { status: 200 });
      // Como la API real: la caducidad que se manda tiene que ser la vigente.
      const actual = dd.caducidad.get(params.domain)?.replace(/-/g, '');
      if (actual && actual !== params.curExpDate) return new Response(JSON.stringify({ success: false, errorCode: 2100, errorCodeMsg: 'curExpDate' }), { status: 200 });
      const nueva = `${Number(params.curExpDate.slice(0, 4)) + 1}-${params.curExpDate.slice(4, 6)}-${params.curExpDate.slice(6, 8)}`;
      if (dd.pendiente.has(params.domain)) return ok({ domains: [{ name: params.domain, status: 'renewed', tsExpir: nueva }] });
      dd.caducidad.set(params.domain, nueva);
      return ok({ domains: [{ name: params.domain, status: 'active', tsExpir: nueva }] });
    }
    return new Response(JSON.stringify({ success: false, errorCode: 9999, errorCodeMsg: 'orden' }), { status: 200 });
  }
  if (url.host === 'api.cloudflare.com' && url.pathname.includes('/registrar/registrations/')) {
    const match = /registrations\/([^/]+)(\/update-status)?$/.exec(url.pathname)!;
    const dominio = match[1];
    if (match[2] && cfRegistro.pendientes.has(dominio)) return new Response(JSON.stringify({success:true,result:{state:'in_progress',completed:false}}),{status:200});
    if (match[2]) return new Response(JSON.stringify({success:false, errors:[{code:10000,message:`No workflow found for ${dominio}`}]}), {status:404});
    if (init.method === 'PATCH') {
      if (cfRegistro.rechaza) return new Response(JSON.stringify({ success: false, errors: [{ code: 1, message: 'Método de pago rechazado' }] }), { status: 400 });
      const modo = (JSON.parse(String(init.body)) as { auto_renew: boolean }).auto_renew;
      cfRegistro.ordenes.push(modo);
      if (modo && cfRegistro.suspender.has(dominio)) { cfRegistro.pendientes.add(dominio); return new Response(JSON.stringify({success:true,result:{state:'pending',completed:false}}),{status:202}); }
      cfRegistro.modos.set(dominio, modo);
      return new Response(JSON.stringify({ success: true, errors: [], result: { state: 'succeeded', completed: true } }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, errors: [], result: { domain_name: dominio, auto_renew: cfRegistro.modos.get(dominio) ?? true, status: 'active' } }), { status: 200 });
  }
  if (url.host === 'api.cloudflare.com' && url.pathname.endsWith('/zones')) {
    const nombre = url.searchParams.get('name') ?? '';
    const ns = zonasCf.get(nombre);
    return new Response(JSON.stringify({ success: true, errors: [], result: ns ? [{ id: `zona-${nombre}`, name: nombre, name_servers: ns }] : [] }), { status: 200 });
  }
  return fakeFetch(input, init);
}

async function call(method: 'GET' | 'PUT', url: string, body?: unknown, h = headers): Promise<{ status: number; json: Json }> {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? h : { ...h, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.statusCode, json: r.json() };
}

/** Cuenta con una cuota anual de 30 € + IVA cuyo próximo aniversario es `aniversarioMs`. */
function cuentaConCuota(nombre: string, aniversarioMs: number, email = `${nombre.toLowerCase().replace(/\W/g, '')}@cliente.test`): { ws: WorkspaceRow; producto: string } {
  const ws = createWorkspaceRow(nombre, { billing_email: email });
  const a = new Date(aniversarioMs);
  const producto = `Renovación anual ${nombre}`;
  const p = createProduct({ name: producto, billing_model: 'subscription', interval: 'yearly', price_cents: 3000, tax_rate: 21, currency: 'EUR' });
  createSubscription({
    workspace_id: ws.id,
    product_id: p.id,
    service_id: null,
    qty: 1,
    unit_cents: 3000,
    currency: 'EUR',
    interval: 'yearly',
    status: 'active',
    anchor_day: 1,
    started_at: new Date(a.getFullYear() - 1, a.getMonth(), a.getDate(), 10).getTime(),
    cancelled_at: null,
  });
  return { ws, producto };
}

const correosA = (email: string) => smtp.enviados.filter((e) => e.msg.to === email);

/** Deja correr el trabajo en segundo plano y los reintentos del ciclo hasta que no queda nada pendiente. */
async function asentarCortes(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    await cortesImpagoTick();
    const pendientes = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM cortes_impago WHERE web_hecho = 0 OR correo_hecho = 0')?.n ?? 0;
    if (pendientes === 0) return;
    await new Promise((r) => setTimeout(r, 5));
  }
}

beforeAll(async () => {
  initDb();
  vi.stubGlobal('fetch', vi.fn(fetchDoble));
  const admin = createUser('admin@renovaciones.test', hashPassword('secreto123'), 'admin');
  const token = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${token}` };
  app = buildApp();
  await app.ready();
  const r = await call('PUT', '/api/billing/profile', {
    companyName: 'Nubimio Pruebas',
    taxId: 'B12345674',
    address: 'Calle Mayor 1, 28001 Madrid',
    smtpHost: 'smtp.ejemplo.test',
    smtpPort: 587,
    smtpFrom: 'facturas@ejemplo.test',
    // El correo saliente solo se cambia con la sesión del navegador.
  }, { cookie: `skyway_token=${signToken(admin.id)}`, 'sec-fetch-site': 'same-origin' });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  guardarAjustesRegistrador({
    cloudflare: { accountId: '0123456789abcdef0123456789abcdef', token: 'TokenRegistradorCloudflare0123456789abcd' },
    dondominio: { usuario: 'nubimio', clave: DD_CLAVE },
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});

beforeEach(() => {
  smtp.enviados.length = 0;
  docker.disponible = true;
  docker.acciones = [];
  dd.ordenes = [];
  dd.alRenovar = 'ok';
  mw.fallarSuspension = false;
});

describe('recordatorio de la renovación anual', () => {
  it('apagado por defecto: no se escribe a nadie', async () => {
    const auto = await call('GET', '/api/billing/automation');
    expect(auto.json.automation.emailOnRenewal).toBe(false);
    const ahora = Date.now();
    const { ws } = cuentaConCuota('Apagada', ahora + 20 * DAY);
    await recordatoriosRenovacionTick(ahora);
    expect(correosA(ws.billing_email!)).toHaveLength(0);
    expect(negocioAll('SELECT * FROM recordatorios_renovacion WHERE workspace_id = ?', ws.id)).toHaveLength(0);
  });

  it('una reserva sin transporte se retoma; una aceptación anotada se concilia sin reenvío', async () => {
    setBillingAutomation({ emailOnRenewal: true });
    const ahora = Date.now();
    const { ws } = cuentaConCuota('Recuperable renovacion', ahora + 24 * DAY);
    const vence = proximasRenovaciones(ahora).find((r) => r.workspaceId === ws.id)!.venceMs;
    const viejo = ahora - 10 * 60_000;
    negocioRun("INSERT INTO recordatorios_renovacion (id, workspace_id, vence_at, dias, estado, created_at, updated_at, envio_iniciado_at) VALUES ('rren_recuperable', ?, ?, 30, 'enviando', ?, ?, NULL)", ws.id, vence, viejo, viejo);
    await Promise.all([recordatoriosRenovacionTick(ahora), recordatoriosRenovacionTick(ahora)]);
    expect(correosA(ws.billing_email!)).toHaveLength(1);
    expect(negocioGet("SELECT estado FROM recordatorios_renovacion WHERE id = 'rren_recuperable'")).toMatchObject({ estado: 'enviado' });
    expect(negocioGet("SELECT length(operacion_hash) AS longitud FROM mail_log WHERE workspace_id = ? AND kind = 'renewal_reminder' AND status = 'sent'", ws.id)).toMatchObject({ longitud: 64 });
    // Caída justo después del recibo, antes del cambio de estado de la tarea.
    negocioRun("UPDATE recordatorios_renovacion SET estado = 'enviando', envio_iniciado_at = ?, updated_at = ? WHERE id = 'rren_recuperable'", viejo, viejo);
    await recordatoriosRenovacionTick(ahora);
    expect(correosA(ws.billing_email!)).toHaveLength(1);
    expect(negocioGet("SELECT estado FROM recordatorios_renovacion WHERE id = 'rren_recuperable'")).toMatchObject({ estado: 'enviado' });
  });

  it('reserva de transporte sin confirmación y registro antiguo requieren revisión, no otro envío', async () => {
    setBillingAutomation({ emailOnRenewal: true });
    const ahora = Date.now();
    for (const [id, marca] of [['rren_incierto', ahora - 10 * 60_000], ['rren_legacy', -1]] as const) {
      const { ws } = cuentaConCuota(id, ahora + 24 * DAY);
      const vence = proximasRenovaciones(ahora).find((r) => r.workspaceId === ws.id)!.venceMs;
      negocioRun("INSERT INTO recordatorios_renovacion (id, workspace_id, vence_at, dias, estado, created_at, updated_at, envio_iniciado_at) VALUES (?, ?, ?, 30, 'enviando', ?, ?, ?)", id, ws.id, vence, ahora, ahora - 10 * 60_000, marca);
      await recordatoriosRenovacionTick(ahora);
      await recordatoriosRenovacionTick(ahora);
      expect(correosA(ws.billing_email!)).toHaveLength(0);
      expect(negocioGet("SELECT estado, ultimo_error FROM recordatorios_renovacion WHERE id = ?", id)).toMatchObject({ estado: 'enviando', ultimo_error: expect.stringContaining('No hay confirmación') });
      expect(negocioGet("SELECT count(*) AS n FROM alerts WHERE dedupe_key = ? AND resolved_at IS NULL", 'recordatorio_renovacion:' + id + ':incierto')).toMatchObject({ n: 1 });
    }
  });

  it('activado, avisa a los 30 y a los 7 días, una vez cada uno, de tú y con el importe', async () => {
    const r = await call('PUT', '/api/billing/automation', { emailOnRenewal: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const ahora = Date.now();
    const vence = ahora + 25 * DAY;
    const { ws, producto } = cuentaConCuota('Panaderia Ruiz', vence);
    negocioRun(
      "INSERT INTO registros_dominio (id, dominio, workspace_id, registrador, estado, expira_at, created_at, updated_at) VALUES ('dom_rec', 'panaderiaruiz.es', ?, 'dondominio', 'hecho', ?, ?, ?)",
      ws.id,
      vence + 3 * DAY,
      ahora,
      ahora,
    );

    await recordatoriosRenovacionTick(ahora);
    await recordatoriosRenovacionTick(ahora + 3600_000);
    let enviados = correosA(ws.billing_email!);
    expect(enviados).toHaveLength(1);
    expect(String(enviados[0].msg.subject)).toContain('Próxima renovación anual');
    const texto = String(enviados[0].msg.text);
    expect(texto).toContain(producto);
    expect(texto).toMatch(/30,00\s€ \+ IVA/);
    expect(texto).toMatch(/Importe con IVA: 36,30\s€/);
    expect(texto).toContain('panaderiaruiz.es');
    expect(texto).toContain('Recibirás la factura');
    expect(texto).not.toMatch(/\bpuede pagarl?a?\b|\busted\b|\bsus\b/i);

    // En la última semana, el de 7 días; y tampoco se repite.
    await recordatoriosRenovacionTick(vence - 5 * DAY);
    await recordatoriosRenovacionTick(vence - 4 * DAY);
    enviados = correosA(ws.billing_email!);
    expect(enviados).toHaveLength(2);
    expect(String(enviados[1].msg.subject)).toContain('dentro de una semana');
    expect(listAudit({ limit: 500 }).filter((a) => a.action === 'renewal_reminder_sent' && a.target_id === ws.id)).toHaveLength(2);
    negocioRun("DELETE FROM registros_dominio WHERE id = 'dom_rec'");
  });

  it('el de 30 días lleva lo que está activo y las visitas del año; el de 7, no', async () => {
    const ahora = Date.now();
    const vence = ahora + 25 * DAY;
    const { ws } = cuentaConCuota('Taller Sol', vence);
    const p = createProject('Web Taller Sol', `web-${ws.id}`, null, ws.id);
    const web = createService(p.id, 'web', 'web', 'image', { image: 'nginx:1.27.0', port: 80, domains: ['tallersol.es', 'www.tallersol.es'], visitas: true } as never);
    // Ni una propuesta ni un servicio parado cuentan como activos.
    createService(p.id, 'maqueta', 'maqueta-taller-sol', 'image', { image: 'nginx:1.27.0', port: 80, domains: ['taller-sol.propuestas.test'], visitas: 'auto' } as never);
    const parada = createService(p.id, 'vieja', 'vieja', 'image', { image: 'nginx:1.27.0', port: 80, domains: ['vieja.tallersol.es'] });
    setServiceStopped(parada.id, true);
    const visitas = (dias: number, n: number) =>
      negocioRun('INSERT INTO visitas_dia (service_id, dia, visitas, paginas) VALUES (?, ?, ?, ?)', web.id, diaDe(ahora - dias * DAY), n, n * 2);
    visitas(500, 9000); // de hace más de un año: no suma
    visitas(200, 1200);
    visitas(3, 84);

    // Medida activada a mano, pero sin el contrato de encargo: las visitas no salen.
    expect((await resumenDeServicios(ws.id, ahora)).map((l) => l.label)).toEqual(['Web activa']);
    for (const d of ID_DOCUMENTOS) {
      negocioRun("INSERT INTO aceptaciones_legales (id, workspace_id, documento, version, url, at, via) VALUES (?, ?, ?, '1', 'https://n.test', 1, 'portal')", `${ws.id}-${d}`, ws.id, d);
    }

    await recordatoriosRenovacionTick(ahora);
    const texto = String(correosA(ws.billing_email!)[0].msg.text);
    // El importe y la baja, antes que las líneas nuevas.
    expect(texto.indexOf('Importe con IVA')).toBeLessThan(texto.indexOf('Web activa'));
    expect(texto.indexOf('dar de baja')).toBeLessThan(texto.indexOf('Web activa'));
    expect(texto).toMatch(/Web activa: (www\.)?tallersol\.es/);
    expect(texto).not.toMatch(/propuestas\.test|vieja\./);
    expect(texto).toContain('Visitas en los últimos 12 meses: 1.284');
    // Sin correo contratado (o si Mailway no responde), la línea no sale.
    expect(texto).not.toContain('Buzones');

    await recordatoriosRenovacionTick(vence - 5 * DAY);
    expect(String(correosA(ws.billing_email!)[1].msg.text)).not.toContain('Visitas');

    // Con menos de un año de recuento se dice desde cuándo, y sin visitas no hay línea.
    negocioRun('DELETE FROM visitas_dia WHERE visitas = 9000');
    expect((await resumenDeServicios(ws.id, ahora)).at(-1)).toEqual({ label: `Visitas desde el ${fechaCorreo(ahora - 200 * DAY)}`, value: '1.284' });
    negocioRun('DELETE FROM visitas_dia WHERE service_id = ?', web.id);
    expect(await resumenDeServicios(ws.id, ahora)).toHaveLength(1);
  });

  it('con la web y su dominio .es el mismo día, el importe suma los dos', async () => {
    const ahora = Date.now();
    const { ws } = cuentaConCuota('Con Dominio', ahora + 25 * DAY);
    const p = createProduct({ name: 'Dominio .es', billing_model: 'subscription', interval: 'yearly', price_cents: 1200, tax_rate: 21, currency: 'EUR' });
    updateProduct(p.id, { provision: JSON.stringify({ kind: 'domain', extension: 'es' }) });
    negocioRun('UPDATE workspace_subscriptions SET unit_cents = 3900 WHERE workspace_id = ?', ws.id);
    const { started_at } = negocioGet<{ started_at: number }>('SELECT started_at FROM workspace_subscriptions WHERE workspace_id = ?', ws.id)!;
    createSubscription({ workspace_id: ws.id, product_id: p.id, service_id: null, qty: 1, unit_cents: 1200, currency: 'EUR', interval: 'yearly', status: 'active', anchor_day: 1, started_at, cancelled_at: null });
    await recordatoriosRenovacionTick(ahora);
    const texto = String(correosA(ws.billing_email!)[0].msg.text);
    expect(texto).toMatch(/Importe: 51,00\s€ \+ IVA/);
    expect(texto).toMatch(/Importe con IVA: 61,71\s€/);
    expect(texto).toContain('El dominio se renueva una vez cobrada su factura');
  });

  it('cuenta los buzones activos de la cuenta en Mailway', async () => {
    const correo = vi.spyOn(cuentacorreo, 'vistaCorreoCuenta');
    const buzon = (status: string) => ({ status });
    correo.mockResolvedValueOnce({ enabled: true, mailboxes: [buzon('active'), buzon('active'), buzon('suspended')] } as never);
    const ws = createWorkspaceRow('Con correo');
    expect(await resumenDeServicios(ws.id)).toEqual([{ label: 'Buzones de correo activos', value: '2' }]);
    correo.mockRejectedValueOnce(new Error('caído'));
    expect(await resumenDeServicios(ws.id)).toEqual([]);
    correo.mockRestore();
  });

  it('fuera de la ventana no avisa, y el texto agrupa los servicios del mismo día', async () => {
    const ahora = Date.now();
    const { ws } = cuentaConCuota('Lejana', ahora + 60 * DAY);
    await recordatoriosRenovacionTick(ahora);
    expect(correosA(ws.billing_email!)).toHaveLength(0);
    const t = textoRecordatorioRenovacion(
      { workspaceId: 'w', venceMs: new Date(2027, 0, 15).getTime(), conceptos: ['Web', 'Correo'], baseCents: 6000, totalCents: 7260, currency: 'EUR' },
      30,
      'Nubimio',
      null,
    );
    expect(t.paragraphs[0]).toContain('Los servicios del resumen se renuevan por un año el ');
    expect(t.details.slice(0, 2)).toEqual([
      { label: 'Servicios', value: 'Web y Correo' },
      { label: 'Fecha de renovación', value: '15 de enero de 2027' },
    ]);
  });
});

describe('primera cuota aplazada (Pack Arranque: a los 12 meses)', () => {
  it('la primera renovación también se recuerda, y su factura cobrada renueva el dominio', () => {
    const ahora = Date.now();
    const { ws, producto } = cuentaConCuota('Aplazada', ahora + 25 * DAY);
    const vence = aniversario(ahora + 25 * DAY, 0);
    // Contratada hace casi un año, con el primer cargo a los 12 meses.
    negocioRun('UPDATE workspace_subscriptions SET created_at = ?, started_at = ? WHERE workspace_id = ?', ahora - 340 * DAY, vence, ws.id);
    expect(proximasRenovaciones(ahora, ws.id).map((r) => r.venceMs)).toEqual([vence]);
    const f = createInvoice({
      workspace_id: ws.id,
      period_start: vence - 10 * DAY,
      period_end: vence + 20 * DAY,
      status: 'paid',
      currency: 'EUR',
      subtotal_cents: 3000,
      tax_cents: 630,
      tax_rate: 21,
      total_cents: 3630,
      lines: JSON.stringify([{ label: `${producto} (anual)`, kind: 'subscription', qty: 1, unitCents: 3000, amountCents: 3000 }]),
      issued_at: vence + 20 * DAY,
    });
    expect(facturaDeRenovacion(ws.id, 'aplazada.es', vence + 3 * DAY)).toBe(f.id);
    // La primera anualidad de una cuota que empieza al contratar no es una renovación.
    negocioRun('UPDATE workspace_subscriptions SET created_at = started_at WHERE workspace_id = ?', ws.id);
    expect(facturaDeRenovacion(ws.id, 'aplazada.es', vence + 3 * DAY)).toBeNull();
  });
});

describe('vencimiento por impago: web y correo', () => {
  function cuentaConWeb(nombre: string) {
    const ws = createWorkspaceRow(nombre, { billing_email: `${nombre.toLowerCase().replace(/\W/g, '')}@cliente.test` });
    const p = createProject(`Web ${nombre}`, `web-${ws.id}`, null, ws.id);
    const web = createService(p.id, 'web', 'web', 'image', { image: 'nginx:1.27.0', port: 80, domains: [] });
    const api = createService(p.id, 'api', 'api', 'image', { image: 'nginx:1.27.0', port: 80, domains: [] });
    const base = createService(p.id, 'db', 'db', 'database', { engine: 'postgres', version: '16', backupSchedule: 'off' } as never);
    const aMano = createService(p.id, 'manual', 'manual', 'image', { image: 'nginx:1.27.0', port: 80, domains: [] });
    setServiceStopped(aMano.id, true); // parado por el operador antes del impago
    const cliente = { id: `cli_${ws.id}`, name: nombre, slug: ws.id, externalRef: `skyway:workspace:${ws.id}`, suspended: false, planId: 'pln_1' };
    mw.clients.push(cliente);
    const factura = createInvoice({
      workspace_id: ws.id,
      period_start: Date.now() - 60 * DAY,
      period_end: Date.now() - 30 * DAY,
      status: 'issued',
      currency: 'EUR',
      subtotal_cents: 3000,
      tax_cents: 630,
      tax_rate: 21,
      total_cents: 3630,
      lines: '[]',
      issued_at: Date.now() - 40 * DAY,
      due_at: Date.now() - 20 * DAY,
    });
    // El aviso previo ya se envió y su plazo ha pasado: es lo que permite suspender.
    negocioRun('UPDATE workspaces SET dunning_stage = 1 WHERE id = ?', ws.id);
    negocioRun(
      'INSERT INTO avisos_impago (workspace_id, etapa, invoice_id, intento_en, enviado_en, limite_en) VALUES (?, 1, ?, ?, ?, ?)',
      ws.id,
      factura.id,
      Date.now() - 19 * DAY,
      Date.now() - 19 * DAY,
      Date.now() - 6 * DAY,
    );
    return { ws, web, api, base, aMano, cliente, factura };
  }

  it('la suspensión para la web y suspende el correo; el pago arranca solo lo que paró el impago', async () => {
    const c = cuentaConWeb('Taller Gómez');
    dunningTick(Date.now());
    expect(getWorkspace(c.ws.id)?.dunning_stage).toBe(2);
    await asentarCortes();

    expect(c.cliente.suspended).toBe(true);
    expect(docker.acciones.sort()).toEqual([`stop:${c.api.id}`, `stop:${c.web.id}`].sort());
    expect(getService(c.web.id)?.stopped_at).toBeTruthy();
    expect(getService(c.base.id)?.stopped_at).toBeFalsy();
    expect(negocioAll<{ service_id: string }>('SELECT service_id FROM cortes_impago_servicios WHERE workspace_id = ?', c.ws.id).map((x) => x.service_id).sort()).toEqual(
      [c.api.id, c.web.id].sort(),
    );
    const acciones = listAudit({ limit: 500 }).filter((a) => a.action.startsWith('dunning_'));
    expect(acciones.some((a) => a.action === 'dunning_mail_suspended' && a.target_id === c.ws.id)).toBe(true);
    expect(acciones.filter((a) => a.action === 'dunning_service_stopped').length).toBeGreaterThanOrEqual(2);

    // El ciclo vuelve a pasar: no se repite nada.
    docker.acciones = [];
    dunningTick(Date.now());
    await asentarCortes();
    expect(docker.acciones).toEqual([]);

    // Pago: se reactivan el correo y los dos servicios; el parado a mano sigue parado.
    updateInvoice(c.factura.id, { status: 'paid', paid_at: Date.now() });
    reactivateWorkspaceIfCurrent(c.ws.id);
    await asentarCortes();
    expect(getWorkspace(c.ws.id)?.dunning_stage).toBe(0);
    expect(c.cliente.suspended).toBe(false);
    expect(docker.acciones.sort()).toEqual([`start:${c.api.id}`, `start:${c.web.id}`].sort());
    expect(getService(c.web.id)?.stopped_at).toBeFalsy();
    expect(getService(c.aMano.id)?.stopped_at).toBeTruthy();
    expect(negocioGet('SELECT * FROM cortes_impago WHERE workspace_id = ?', c.ws.id)).toBeUndefined();
    expect(negocioAll('SELECT * FROM cortes_impago_servicios WHERE workspace_id = ?', c.ws.id)).toHaveLength(0);
  });

  const suspenderYPagar = async (nombre: string, alPagar: () => void) => {
    const c = cuentaConWeb(nombre);
    dunningTick(Date.now());
    await asentarCortes();
    alPagar();
    updateInvoice(c.factura.id, { status: 'paid', paid_at: Date.now() });
    reactivateWorkspaceIfCurrent(c.ws.id);
    await asentarCortes();
    return c;
  };
  const deVuelta = (c: { ws: { billing_email: string | null } }) => correosA(c.ws.billing_email!).filter((e) => String(e.msg.subject).startsWith('Servicio reactivado'));

  it('el cliente sabe que sus servicios han vuelto cuando ya han vuelto, una sola vez', async () => {
    setBillingAutomation({ emailOnOverdue: true });
    try {
      const c = await suspenderYPagar('Panadería Alba', () => (mw.fallarSuspension = true));
      // El correo sigue cerrado: todavía no se le dice nada.
      expect(deVuelta(c)).toHaveLength(0);
      mw.fallarSuspension = false;
      await asentarCortes();
      expect(c.cliente.suspended).toBe(false);
      await asentarCortes();
      expect(deVuelta(c)).toHaveLength(1);
      expect(deVuelta(c)[0].msg.text).toContain('el acceso al correo');
      expect(negocioGet('SELECT 1 FROM cortes_impago WHERE workspace_id = ?', c.ws.id)).toBeUndefined();
      expect(listAudit({ limit: 50, action: 'reactivated_notice_sent' }).filter((a) => a.target_id === c.ws.id)).toHaveLength(1);
    } finally {
      mw.fallarSuspension = false;
      setBillingAutomation({ emailOnOverdue: false });
    }
  });

  it('si Mailway guarda la reactivación pero el motor sigue pendiente, no anuncia la entrega', async () => {
    setBillingAutomation({ emailOnOverdue: true });
    try {
      const c = await suspenderYPagar('Tienda Norte', () => (mw.suspensionPendiente = true));
      expect(deVuelta(c)).toHaveLength(0);
      expect(negocioGet('SELECT 1 FROM cortes_impago WHERE workspace_id = ?', c.ws.id)).toBeTruthy();
      mw.suspensionPendiente = false;
      await asentarCortes();
      await asentarCortes();
      expect(deVuelta(c)).toHaveLength(1);
      expect(negocioGet('SELECT 1 FROM cortes_impago WHERE workspace_id = ?', c.ws.id)).toBeUndefined();
    } finally {
      mw.suspensionPendiente = false;
      setBillingAutomation({ emailOnOverdue: false });
    }
  });

  it('la apertura de la recepción pendiente tampoco anuncia una reactivación prematura', async () => {
    setBillingAutomation({ emailOnOverdue: true });
    try {
      const c = await suspenderYPagar('Tienda Recepción', () => (mw.fallarRecepcion = true));
      expect(deVuelta(c)).toHaveLength(0);
      expect(negocioGet<{ correo_hecho: number }>('SELECT correo_hecho FROM cortes_impago WHERE workspace_id = ?', c.ws.id)).toMatchObject({ correo_hecho: 0 });
      mw.fallarRecepcion = false;
      await asentarCortes();
      await asentarCortes();
      expect(deVuelta(c)).toHaveLength(1);
      expect(negocioGet('SELECT 1 FROM cortes_impago WHERE workspace_id = ?', c.ws.id)).toBeUndefined();
    } finally {
      mw.fallarRecepcion = false;
      setBillingAutomation({ emailOnOverdue: false });
    }
  });

  it('si los servicios tardan días en volver, el cliente lo sabe ese día', async () => {
    setBillingAutomation({ emailOnOverdue: true });
    const t0 = Date.now();
    try {
      const c = await suspenderYPagar('Vivero Sur', () => (mw.fallarSuspension = true));
      mw.fallarSuspension = false;
      vi.spyOn(Date, 'now').mockImplementation(() => t0 + 3 * DAY);
      await asentarCortes();
      expect(c.cliente.suspended).toBe(false);
      expect(deVuelta(c)).toHaveLength(1);
    } finally {
      vi.mocked(Date.now).mockRestore?.();
      mw.fallarSuspension = false;
      setBillingAutomation({ emailOnOverdue: false });
    }
  });

  it('si ese correo no sale, se repite cada hora durante un día y la administración lo ve', async () => {
    setBillingAutomation({ emailOnOverdue: true });
    const ahora = vi.spyOn(Date, 'now');
    try {
      const c = await suspenderYPagar('Óptica Mar', () => (smtp.fallar = true));
      const t0 = Date.now();
      const alerta = () => listWorkspaceAlerts(c.ws.id).filter((a) => a.type === 'portal_mail_failed' && !a.resolved_at);
      expect(alerta()).toHaveLength(1);
      smtp.fallar = false;
      await cortesImpagoTick();
      expect(deVuelta(c)).toHaveLength(0); // aún no ha pasado una hora
      ahora.mockImplementation(() => t0 + 3_700_000);
      await cortesImpagoTick();
      expect(deVuelta(c)).toHaveLength(1);
      expect(alerta()).toHaveLength(0);
      expect(negocioGet('SELECT 1 FROM cortes_impago WHERE workspace_id = ?', c.ws.id)).toBeUndefined();

      ahora.mockRestore();
      const otra = await suspenderYPagar('Óptica Sol', () => (smtp.fallar = true));
      const t1 = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => t1 + 25 * 3_600_000);
      smtp.fallar = false;
      await cortesImpagoTick();
      expect(deVuelta(otra)).toHaveLength(0); // un día después ya no es noticia
      expect(negocioGet('SELECT 1 FROM cortes_impago WHERE workspace_id = ?', otra.ws.id)).toBeUndefined();
    } finally {
      vi.mocked(Date.now).mockRestore?.();
      smtp.fallar = false;
      setBillingAutomation({ emailOnOverdue: false });
    }
  });

  it('sin los avisos de impago activados, o con el contrato terminado, no sale ese correo', async () => {
    const sinAvisos = await suspenderYPagar('Zapatería Luz', () => undefined);
    setBillingAutomation({ emailOnOverdue: true });
    try {
      const c = await suspenderYPagar('Zapatería Rey', () => undefined);
      expect(deVuelta(c)).toHaveLength(1);
      const terminada = await suspenderYPagar('Zapatería Sur', () => negocioRun("UPDATE workspaces SET dunning_stage = 3 WHERE name = 'Zapatería Sur'"));
      expect(terminada.cliente.suspended).toBe(false);
      expect(deVuelta(terminada)).toHaveLength(0);
    } finally {
      setBillingAutomation({ emailOnOverdue: false });
    }
    expect(deVuelta(sinAvisos)).toHaveLength(0);
  });

  it('un servicio que el operador arranca durante la suspensión no se toca al pagar', async () => {
    const c = cuentaConWeb('Bar Lucía');
    dunningTick(Date.now());
    await asentarCortes();
    setServiceStopped(c.web.id, false); // el operador lo vuelve a arrancar a mano
    docker.acciones = [];
    updateInvoice(c.factura.id, { status: 'paid', paid_at: Date.now() });
    reactivateWorkspaceIfCurrent(c.ws.id);
    await asentarCortes();
    expect(docker.acciones).toEqual([`start:${c.api.id}`]);
  });

  it('un cliente de correo que ya estaba suspendido por el operador no se reactiva al pagar', async () => {
    const c = cuentaConWeb('Clínica Sol');
    c.cliente.suspended = true;
    dunningTick(Date.now());
    await asentarCortes();
    updateInvoice(c.factura.id, { status: 'paid', paid_at: Date.now() });
    reactivateWorkspaceIfCurrent(c.ws.id);
    await asentarCortes();
    expect(c.cliente.suspended).toBe(true);
  });

  it('sin Docker o con Mailway fallando, queda pendiente y se completa en un ciclo posterior', async () => {
    docker.disponible = false;
    mw.fallarSuspension = true;
    const c = cuentaConWeb('Floristería Paz');
    dunningTick(Date.now());
    for (let i = 0; i < 3; i++) {
      await cortesImpagoTick();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(docker.acciones).toEqual([]);
    const fila = negocioGet<{ web_hecho: number; correo_hecho: number }>('SELECT web_hecho, correo_hecho FROM cortes_impago WHERE workspace_id = ?', c.ws.id);
    expect(fila).toMatchObject({ web_hecho: 0, correo_hecho: 0 });
    expect(listWorkspaceAlerts(c.ws.id).some((a) => a.type === 'dunning_cut_failed')).toBe(true);

    docker.disponible = true;
    mw.fallarSuspension = false;
    await asentarCortes();
    expect(c.cliente.suspended).toBe(true);
    expect(docker.acciones.sort()).toEqual([`stop:${c.api.id}`, `stop:${c.web.id}`].sort());
    expect(listWorkspaceAlerts(c.ws.id).some((a) => a.type === 'dunning_cut_failed' && !a.resolved_at)).toBe(false);
  });
});

describe('renovación del dominio solo tras cobrar', () => {
  function dominioConCuota(dominio: string, registrador: 'dondominio' | 'cloudflare', expiraMs: number) {
    const { ws, producto } = cuentaConCuota(`Cuenta ${dominio}`, expiraMs - 3 * DAY, `pagos@${dominio}`);
    negocioRun(
      "INSERT INTO registros_dominio (id, dominio, alta_id, workspace_id, registrador, estado, expira_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'hecho', ?, ?, ?)",
      `dom_${dominio}`,
      dominio,
      `alta_${dominio}`,
      ws.id,
      registrador,
      expiraMs,
      Date.now() - 300 * DAY,
      Date.now(),
    );
    if (registrador === 'dondominio') dd.caducidad.set(dominio, new Date(expiraMs).toISOString().slice(0, 10));
    // La factura del ciclo que cobra la anualidad: su periodo contiene el aniversario.
    const sub = negocioGet<{ started_at: number }>('SELECT started_at FROM workspace_subscriptions WHERE workspace_id = ?', ws.id)!;
    const a = aniversario(sub.started_at, 1);
    const factura = createInvoice({
      workspace_id: ws.id,
      period_start: a - 10 * DAY,
      period_end: a + 20 * DAY,
      status: 'issued',
      currency: 'EUR',
      subtotal_cents: 3000,
      tax_cents: 630,
      tax_rate: 21,
      total_cents: 3630,
      lines: JSON.stringify([{ label: `${producto} (anual)`, kind: 'subscription', qty: 1, unitCents: 3000, amountCents: 3000 }]),
      issued_at: a + 20 * DAY,
      due_at: a + 50 * DAY,
    });
    return { ws, factura };
  }

  const renovaciones = (dominio: string) => dd.ordenes.filter((o) => o.orden === 'domain/renew' && o.params.domain === dominio);

  it('apaga la renovación automática; sin cobro no renueva y avisa una vez a la administración', async () => {
    const ahora = Date.now();
    const expira = ahora + 40 * DAY;
    const { ws } = dominioConCuota('sincobro.es', 'dondominio', expira);

    await renovacionesDominioTick(ahora);
    expect(dd.ordenes.some((o) => o.orden === 'domain/update' && o.params.domain === 'sincobro.es' && o.params.renewalMode === 'manual')).toBe(true);
    expect(negocioGet<{ renovacion_auto: string }>("SELECT renovacion_auto FROM registros_dominio WHERE dominio = 'sincobro.es'")?.renovacion_auto).toBe('desactivada');

    // A 10 días de caducar, con la factura emitida pero sin pagar: nada se renueva.
    await renovacionesDominioTick(expira - 10 * DAY);
    await renovacionesDominioTick(expira - 9 * DAY);
    expect(renovaciones('sincobro.es')).toHaveLength(0);
    const avisos = listWorkspaceAlerts(ws.id).filter((a) => a.title.includes('sincobro.es'));
    expect(avisos).toHaveLength(1);
    expect(avisos[0].title).toContain('sin renovar');
    expect(listAudit({ limit: 500 }).some((a) => a.action === 'domain_renewal_unpaid' && (a.detail ?? '').includes('sincobro.es'))).toBe(true);

    // Pasada la gracia sin pagar: caducado y sin más llamadas.
    await renovacionesDominioTick(expira + 31 * DAY);
    expect(negocioGet<{ estado: string }>("SELECT estado FROM renovaciones_dominio WHERE dominio = 'sincobro.es'")?.estado).toBe('caducado');
    expect(renovaciones('sincobro.es')).toHaveLength(0);
  });

  it('con la renovación cobrada, renueva una sola vez y avanza la caducidad', async () => {
    const ahora = Date.now();
    const expira = Date.UTC(new Date(ahora + 40 * DAY).getUTCFullYear(), new Date(ahora + 40 * DAY).getUTCMonth(), new Date(ahora + 40 * DAY).getUTCDate());
    const { ws, factura } = dominioConCuota('cobrado.es', 'dondominio', expira);
    expect(facturaDeRenovacion(ws.id, 'cobrado.es', expira)).toBeNull(); // emitida, no pagada

    updateInvoice(factura.id, { status: 'paid', paid_at: ahora });
    expect(facturaDeRenovacion(ws.id, 'cobrado.es', expira)).toBe(factura.id);
    await renovacionesDominioTick(ahora);
    await renovacionesDominioTick(ahora + DAY);
    await renovacionesDominioTick(expira - DAY);
    const r = renovaciones('cobrado.es');
    expect(r).toHaveLength(1);
    const e = new Date(expira);
    expect(r[0].params).toMatchObject({ period: '1', curExpDate: `${e.getUTCFullYear()}${String(e.getUTCMonth() + 1).padStart(2, '0')}${String(e.getUTCDate()).padStart(2, '0')}` });
    const fila = negocioGet<{ expira_at: number }>("SELECT expira_at FROM registros_dominio WHERE dominio = 'cobrado.es'")!;
    expect(fila.expira_at).toBe(Date.UTC(e.getUTCFullYear() + 1, e.getUTCMonth(), e.getUTCDate()));
    expect(negocioGet<{ estado: string; factura_id: string }>('SELECT estado, factura_id FROM renovaciones_dominio WHERE dominio = ? AND expira_at = ?', 'cobrado.es', expira)).toMatchObject({
      estado: 'hecha',
      factura_id: factura.id,
    });
    expect(listAudit({ limit: 500 }).some((a) => a.action === 'domain_renewed' && (a.detail ?? '').includes('cobrado.es'))).toBe(true);
  });

  it('si la caducidad guardada es calculada, renueva con la real del registrador', async () => {
    const expira = Date.UTC(2027, 1, 10, 9, 30);
    const { factura } = dominioConCuota('calculada.es', 'dondominio', expira);
    updateInvoice(factura.id, { status: 'paid', paid_at: Date.now() });
    dd.caducidad.set('calculada.es', '2027-02-11');
    await renovacionesDominioTick(expira - 25 * DAY);
    expect(renovaciones('calculada.es').map((o) => o.params.curExpDate)).toEqual(['20270211']);
    expect(negocioGet<{ expira_at: number }>("SELECT expira_at FROM registros_dominio WHERE dominio = 'calculada.es'")?.expira_at).toBe(Date.UTC(2028, 1, 11));
    expect(negocioGet<{ estado: string }>("SELECT estado FROM renovaciones_dominio WHERE dominio = 'calculada.es'")?.estado).toBe('hecha');
  });

  it('si ya se renovó a mano en el registrador, no paga otro año', async () => {
    const expira = Date.UTC(2027, 1, 10);
    const { factura } = dominioConCuota('amano.es', 'dondominio', expira);
    updateInvoice(factura.id, { status: 'paid', paid_at: Date.now() });
    dd.caducidad.set('amano.es', '2028-02-10');
    await renovacionesDominioTick(expira - 25 * DAY);
    expect(renovaciones('amano.es')).toHaveLength(0);
    expect(negocioGet<{ expira_at: number }>("SELECT expira_at FROM registros_dominio WHERE dominio = 'amano.es'")?.expira_at).toBe(Date.UTC(2028, 1, 10));
  });

  it('fuera de plazo o sin respuesta espera incluso cerca de caducar; consulta otra vez', async () => {
    const expira = Date.UTC(2027, 1, 10);
    const { factura } = dominioConCuota('espera.es', 'dondominio', expira);
    updateInvoice(factura.id, { status: 'paid', paid_at: Date.now() });
    dd.caducidad.set('espera.es', '2027-02-10');
    dd.fueraDePlazo.add('espera.es');
    await renovacionesDominioTick(expira - 60 * DAY);
    expect(renovaciones('espera.es')).toHaveLength(0);
    dd.fueraDePlazo.delete('espera.es');
    dd.alPreguntar = 'red';
    await renovacionesDominioTick(expira - 40 * DAY);
    expect(renovaciones('espera.es')).toHaveLength(0);
    dd.alPreguntar = 'ok';
    dd.fueraDePlazo.add('espera.es');
    await renovacionesDominioTick(expira - 14 * DAY);
    expect(renovaciones('espera.es')).toHaveLength(0);
    dd.fueraDePlazo.delete('espera.es');
    await renovacionesDominioTick(expira - 13 * DAY);
    expect(renovaciones('espera.es')).toHaveLength(1);
  });

  it('una orden admitida pero aún renovándose no adelanta la caducidad ni vuelve a cobrar', async () => {
    const expira = Date.UTC(2027, 1, 10);
    const { factura } = dominioConCuota('pendiente.es', 'dondominio', expira);
    updateInvoice(factura.id, { status: 'paid', paid_at: Date.now() });
    dd.pendiente.add('pendiente.es');
    await renovacionesDominioTick(expira - 20 * DAY);
    expect(renovaciones('pendiente.es')).toHaveLength(1);
    expect(negocioGet("SELECT estado FROM renovaciones_dominio WHERE dominio = 'pendiente.es'")).toMatchObject({ estado: 'en_curso' });
    expect(negocioGet("SELECT expira_at FROM registros_dominio WHERE dominio = 'pendiente.es'")).toMatchObject({ expira_at: expira });
    dd.caducidad.set('pendiente.es', '2028-02-10');
    dd.pendiente.delete('pendiente.es');
    await renovacionesDominioTick(expira - 19 * DAY);
    expect(renovaciones('pendiente.es')).toHaveLength(1);
    expect(negocioGet("SELECT estado FROM renovaciones_dominio WHERE dominio = 'pendiente.es'")).toMatchObject({ estado: 'hecha' });
  });

  it('un corte de red al renovar no repite la orden: pregunta al registrador', async () => {
    const ahora = Date.now();
    const expira = Date.UTC(2027, 1, 10);
    const { factura } = dominioConCuota('corte.es', 'dondominio', expira);
    updateInvoice(factura.id, { status: 'paid', paid_at: ahora });
    dd.alRenovar = 'red';
    await renovacionesDominioTick(expira - 20 * DAY);
    expect(renovaciones('corte.es')).toHaveLength(1);
    expect(negocioGet<{ estado: string }>("SELECT estado FROM renovaciones_dominio WHERE dominio = 'corte.es'")?.estado).toBe('en_curso');
    // Sí se renovó: el registrador ya da la caducidad nueva y no se vuelve a pedir.
    dd.caducidad.set('corte.es', '2028-02-10');
    dd.alRenovar = 'ok';
    await renovacionesDominioTick(expira - 19 * DAY);
    expect(renovaciones('corte.es')).toHaveLength(1);
    expect(negocioGet<{ expira_at: number }>("SELECT expira_at FROM registros_dominio WHERE dominio = 'corte.es'")?.expira_at).toBe(Date.UTC(2028, 1, 10));
  });

  it('servidores de nombres: corrige los de Dondominio si no son los de la zona de Cloudflare, y avisa si no se aplican', async () => {
    const ahora = Date.now();
    // Recién comprado: la comprobación solo vale los primeros días.
    const comprado = (dominio: string, haceDias = 0) => {
      dominioConCuota(dominio, 'dondominio', ahora + 200 * DAY);
      negocioRun('UPDATE registros_dominio SET created_at = ? WHERE dominio = ?', ahora - haceDias * DAY, dominio);
    };
    const cf = ['ana.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
    // Bien desde la compra: solo se comprueba una vez.
    comprado('bien-ns.es');
    zonasCf.set('bien-ns.es', cf);
    dd.ns.set('bien-ns.es', ['BOB.ns.cloudflare.com.', 'ana.ns.cloudflare.com']);
    await renovacionesDominioTick(ahora);
    expect(negocioGet<{ ns_comprobado_at: number }>("SELECT ns_comprobado_at FROM registros_dominio WHERE dominio = 'bien-ns.es'")?.ns_comprobado_at).toBe(ahora);
    expect(dd.ordenes.some((o) => o.orden === 'domain/update' && o.params.domain === 'bien-ns.es' && o.params.updateType === 'nameservers')).toBe(false);

    // Con los de Dondominio: se ponen los de Cloudflare y se confirma en el ciclo siguiente.
    comprado('mal-ns.es');
    zonasCf.set('mal-ns.es', cf);
    dd.ns.set('mal-ns.es', ['dns1.dondominio.com', 'dns2.dondominio.com']);
    await renovacionesDominioTick(ahora);
    expect(dd.ns.get('mal-ns.es')).toEqual(cf);
    expect(negocioGet<{ ns_comprobado_at: number | null }>("SELECT ns_comprobado_at FROM registros_dominio WHERE dominio = 'mal-ns.es'")?.ns_comprobado_at).toBeNull();
    await renovacionesDominioTick(ahora + 1);
    expect(negocioGet<{ ns_comprobado_at: number }>("SELECT ns_comprobado_at FROM registros_dominio WHERE dominio = 'mal-ns.es'")?.ns_comprobado_at).toBe(ahora + 1);

    // Dondominio no los aplica: tres intentos, un aviso y se para.
    comprado('terco-ns.es');
    zonasCf.set('terco-ns.es', cf);
    dd.ignorarNs = true;
    try {
      for (let i = 0; i < 5; i++) await renovacionesDominioTick(ahora + i);
    } finally {
      dd.ignorarNs = false;
    }
    const puestas = dd.ordenes.filter((o) => o.orden === 'domain/update' && o.params.domain === 'terco-ns.es' && o.params.updateType === 'nameservers');
    expect(puestas).toHaveLength(3);
    expect(listAudit({ limit: 50, action: 'domain_nameservers_fixed' }).filter((a) => a.detail?.startsWith('terco-ns.es: '))).toHaveLength(3);
    // La auditoría dice los de antes y los de después.
    expect(listAudit({ limit: 50, action: 'domain_nameservers_fixed' }).map((a) => a.detail)).toContain(
      'mal-ns.es: dns1.dondominio.com, dns2.dondominio.com → ana.ns.cloudflare.com, bob.ns.cloudflare.com',
    );

    // El cliente los cambia después a propósito: ni el ya comprobado ni uno antiguo se pisan.
    const propios = ['ns1.otro.example', 'ns2.otro.example'];
    dd.ns.set('bien-ns.es', propios);
    comprado('antiguo-ns.es', 10);
    zonasCf.set('antiguo-ns.es', cf);
    dd.ns.set('antiguo-ns.es', propios);
    await renovacionesDominioTick(ahora + 2);
    expect(dd.ns.get('bien-ns.es')).toEqual(propios);
    expect(dd.ns.get('antiguo-ns.es')).toEqual(propios);

    // Un nombre que no es un host (con una coma colada) no se envía.
    comprado('raro-ns.es');
    zonasCf.set('raro-ns.es', ['ana.ns.cloudflare.com,ns.malo.example', 'bob.ns.cloudflare.com']);
    dd.ns.set('raro-ns.es', ['dns1.dondominio.com']);
    await renovacionesDominioTick(ahora + 3);
    expect(dd.ns.get('raro-ns.es')).toEqual(['dns1.dondominio.com']);
    // Sigue pendiente (se reintenta dentro del plazo): se quita para no ensuciar las demás pruebas.
    negocioRun("DELETE FROM registros_dominio WHERE dominio = 'raro-ns.es'");
  });

  it('Cloudflare: la renovación automática solo se enciende al cobrar, y si no la acepta se avisa', async () => {
    const ahora = Date.now();
    const expira = ahora + 30 * DAY;
    const { ws, factura } = dominioConCuota('nube.com', 'cloudflare', expira);
    const estado = () => negocioGet<{ estado: string }>("SELECT estado FROM renovaciones_dominio WHERE dominio = 'nube.com'")?.estado;
    await renovacionesDominioTick(ahora);
    expect(cfRegistro.ordenes).toEqual([false]);
    updateInvoice(factura.id, { status: 'paid', paid_at: ahora });
    await renovacionesDominioTick(ahora);
    await renovacionesDominioTick(ahora + 1);
    expect(cfRegistro.ordenes).toEqual([false, true]);
    expect(estado()).toBe('automatica');
    expect(dd.ordenes).toEqual([]);
    // La caducidad no avanza hasta que Cloudflare la confirma.
    expect(negocioGet<{ expira_at: number }>("SELECT expira_at FROM registros_dominio WHERE dominio = 'nube.com'")?.expira_at).toBe(expira);

    negocioRun("DELETE FROM renovaciones_dominio WHERE dominio = 'nube.com'");
    cfRegistro.modos.set('nube.com', false);
    negocioRun("UPDATE registros_dominio SET renovacion_auto = 'desactivada' WHERE dominio = 'nube.com'");
    cfRegistro.rechaza = true;
    await renovacionesDominioTick(ahora + 2);
    expect(estado()).toBe('fallida');
    expect(listWorkspaceAlerts(ws.id).some((a) => a.title.includes('No se ha podido renovar el dominio: nube.com'))).toBe(true);
  });
  it('Cloudflare: espera el PATCH pendiente sin invertirlo; si desaparece el cobro desactiva y no vuelve a encender', async () => {
    const ahora = Date.now(), expira = ahora + 40 * DAY;
    const { factura } = dominioConCuota('nube-pendiente.com', 'cloudflare', expira);
    cfRegistro.rechaza = false;
    await renovacionesDominioTick(ahora);
    cfRegistro.ordenes.length = 0;
    updateInvoice(factura.id, { status: 'paid', paid_at: ahora });
    cfRegistro.suspender.add('nube-pendiente.com');
    await renovacionesDominioTick(ahora + 1);
    expect(negocioGet("SELECT renovacion_auto FROM registros_dominio WHERE dominio = 'nube-pendiente.com'")).toMatchObject({renovacion_auto:'activando'});
    await renovacionesDominioTick(ahora + 2);
    expect(cfRegistro.ordenes).toEqual([true]);
    cfRegistro.pendientes.delete('nube-pendiente.com');
    cfRegistro.suspender.delete('nube-pendiente.com');
    cfRegistro.modos.set('nube-pendiente.com', true);
    await renovacionesDominioTick(ahora + 3);
    expect(cfRegistro.ordenes).toEqual([true]);
    expect(negocioGet("SELECT estado FROM renovaciones_dominio WHERE dominio = 'nube-pendiente.com'")).toMatchObject({estado:'automatica'});
    updateInvoice(factura.id, { status: 'issued', paid_at: null });
    await renovacionesDominioTick(ahora + 4);
    expect(cfRegistro.modos.get('nube-pendiente.com')).toBe(false);
    expect(negocioGet("SELECT estado, factura_id FROM renovaciones_dominio WHERE dominio = 'nube-pendiente.com'")).toMatchObject({estado:'sin_cobrar',factura_id:null});
    expect(cfRegistro.ordenes).toEqual([true,false]);
    await renovacionesDominioTick(ahora + 5);
    expect(cfRegistro.ordenes).toEqual([true,false]);
    updateInvoice(factura.id, { status: 'paid', paid_at: ahora + 6 });
    await renovacionesDominioTick(ahora + 6);
    expect(cfRegistro.ordenes).toEqual([true,false,true]);
    expect(cfRegistro.modos.get('nube-pendiente.com')).toBe(true);
  });

  const estadoDe = (dominio: string) => negocioGet<{ estado: string }>('SELECT estado FROM renovaciones_dominio WHERE dominio = ?', dominio)?.estado;

  it('Cloudflare cobrada y fallida: no apaga la renovación que una persona enciende en el registrador', async () => {
    const ahora = Date.now(), expira = ahora + 40 * DAY;
    const { factura } = dominioConCuota('encendida.com', 'cloudflare', expira);
    await renovacionesDominioTick(ahora);
    updateInvoice(factura.id, { status: 'paid', paid_at: ahora });
    cfRegistro.rechaza = true;
    await renovacionesDominioTick(ahora + 1);
    cfRegistro.rechaza = false;
    expect(estadoDe('encendida.com')).toBe('fallida');
    cfRegistro.modos.set('encendida.com', true);
    cfRegistro.ordenes.length = 0;
    await renovacionesDominioTick(ahora + DAY);
    await renovacionesDominioTick(ahora + 2 * DAY);
    expect(cfRegistro.modos.get('encendida.com')).toBe(true);
    expect(cfRegistro.ordenes).toEqual([]);
  });

  it('Dondominio cobrada y en curso: no vuelve a poner en manual lo cambiado en su panel', async () => {
    const expira = Date.UTC(2027, 1, 10);
    const { factura } = dominioConCuota('encurso.es', 'dondominio', expira);
    await renovacionesDominioTick(expira - 40 * DAY);
    updateInvoice(factura.id, { status: 'paid', paid_at: Date.now() });
    dd.pendiente.add('encurso.es');
    await renovacionesDominioTick(expira - 20 * DAY);
    expect(estadoDe('encurso.es')).toBe('en_curso');
    dd.modos.set('encurso.es', 'autorenew');
    dd.ordenes.length = 0;
    await renovacionesDominioTick(expira - 19 * DAY);
    await renovacionesDominioTick(expira - 18 * DAY);
    expect(dd.modos.get('encurso.es')).toBe('autorenew');
    expect(dd.ordenes.filter((o) => o.params.updateType === 'renewalMode')).toEqual([]);
    dd.pendiente.delete('encurso.es');
  });

  it('Dondominio cobrada sin lectura válida: ni apaga su ajuste ni renueva, y avisa a 7 días', async () => {
    const expira = Date.UTC(2027, 1, 10);
    const { ws, factura } = dominioConCuota('sinlectura.es', 'dondominio', expira);
    await renovacionesDominioTick(expira - 40 * DAY);
    updateInvoice(factura.id, { status: 'paid', paid_at: Date.now() });
    dd.modos.set('sinlectura.es', 'autorenew');
    dd.ordenes.length = 0;
    const deSieteDias = () => listWorkspaceAlerts(ws.id).filter((a) => a.title.includes('a punto de caducar'));
    await renovacionesDominioTick(expira - 10 * DAY);
    expect(deSieteDias()).toHaveLength(0);
    await renovacionesDominioTick(expira - 6 * DAY);
    await renovacionesDominioTick(expira - 5 * DAY);
    expect(deSieteDias()).toHaveLength(1);
    expect(dd.modos.get('sinlectura.es')).toBe('autorenew');
    expect(dd.ordenes.filter((o) => o.params.updateType === 'renewalMode')).toEqual([]);
    expect(renovaciones('sinlectura.es')).toHaveLength(0);
  });

  it('una reactivación externa sin cobro se detecta y desactiva sin renovar', async () => {
    const ahora = Date.now(), expira = ahora + 40 * DAY;
    dominioConCuota('externa.com', 'cloudflare', expira);
    await renovacionesDominioTick(ahora);
    expect(cfRegistro.modos.get('externa.com')).toBe(false);
    cfRegistro.ordenes.length = 0;
    cfRegistro.modos.set('externa.com', true);
    await renovacionesDominioTick(ahora + DAY);
    expect(cfRegistro.modos.get('externa.com')).toBe(false);
    expect(cfRegistro.ordenes).toContain(false);
    expect(cfRegistro.ordenes).not.toContain(true);
  });

});

describe('coherencia de los avisos con la facturación anual', () => {
  it.each([
    [null, null, 2250],
    [0, null, 3000],
    [null, 1800, 1800],
  ] as const)('cuenta %s, precio pactado %s', (propio, pactado, esperado) => {
    const ahora = Date.now();
    const { ws } = cuentaConCuota('Precio anual', ahora + 24 * DAY);
    const plan = createPlan('Descuento anual', { ...getDefaultPlan()!, is_default: 0, discount_pct: 25 });
    negocioRun('UPDATE workspaces SET plan_id = ?, discount_pct = ? WHERE id = ?', plan.id, propio, ws.id);
    negocioRun('UPDATE workspace_subscriptions SET unit_cents = ? WHERE workspace_id = ?', pactado, ws.id);
    expect(proximasRenovaciones(ahora, ws.id)).toMatchObject([{ baseCents: esperado, totalCents: esperado + Math.round(esperado * 0.21) }]);
    expect(negocioGet('SELECT unit_cents FROM cuotas_vigentes WHERE workspace_id = ?', ws.id)).toEqual({ unit_cents: esperado });
  });

  it('resuelve todos los dominios de la cuenta una sola vez por pasada y vuelve a leerlos en la siguiente', () => {
    const ahora = Date.now();
    const { ws } = cuentaConCuota('Mapa temporal', ahora + 24 * DAY);
    const p = createProduct({ name: 'Dominio anual', billing_model: 'subscription', interval: 'yearly', price_cents: 1200, tax_rate: 21, currency: 'EUR' });
    updateProduct(p.id, { provision: JSON.stringify({ kind: 'domain', extension: 'es' }) });
    for (let i = 0; i < 10; i++) {
      createSubscription({ workspace_id: ws.id, product_id: p.id, service_id: null, qty: 1, unit_cents: 1200, currency: 'EUR', interval: 'yearly', status: 'active', anchor_day: 1, started_at: ahora, cancelled_at: null });
    }
    const mapa = vi.spyOn(dominios, 'dominiosPorCuota');
    try {
      proximasRenovaciones(ahora, ws.id);
      expect(mapa).toHaveBeenCalledTimes(1);
      expect(mapa).toHaveBeenCalledWith(ws.id);
      proximasRenovaciones(ahora, ws.id);
      expect(mapa).toHaveBeenCalledTimes(2);
    } finally {
      mapa.mockRestore();
    }
  });

  it('separa monedas históricas sin enviar un aviso parcial y recupera el aviso una vez al corregirlas', async () => {
    setBillingAutomation({ emailOnRenewal: true });
    const ahora = Date.now();
    const { ws } = cuentaConCuota('Dos monedas', ahora + 23 * DAY);
    const original = negocioGet<{ started_at: number }>('SELECT started_at FROM workspace_subscriptions WHERE workspace_id = ?', ws.id)!;
    const p = createProduct({ name: 'Servicio antiguo', billing_model: 'subscription', interval: 'yearly', price_cents: 500, tax_rate: 21, currency: 'EUR' });
    const sub = createSubscription({ workspace_id: ws.id, product_id: p.id, service_id: null, qty: 1, unit_cents: 500, currency: 'USD', interval: 'yearly', status: 'active', anchor_day: 1, started_at: original.started_at, cancelled_at: null });
    const grupos = proximasRenovaciones(ahora, ws.id);
    expect(grupos).toHaveLength(2);
    expect(Object.fromEntries(grupos.map((r) => [r.currency, r.baseCents]))).toEqual({ EUR: 3000, USD: 500 });
    await recordatoriosRenovacionTick(ahora);
    await recordatoriosRenovacionTick(ahora);
    expect(correosA(ws.billing_email!)).toHaveLength(0);
    const abiertas = () => listWorkspaceAlerts(ws.id).filter((a) => !a.resolved_at && a.title.includes('monedas'));
    expect(abiertas()).toHaveLength(1);
    expect(negocioAll('SELECT id FROM recordatorios_renovacion WHERE workspace_id = ?', ws.id)).toHaveLength(0);
    negocioRun("UPDATE workspace_subscriptions SET currency = 'EUR' WHERE id = ?", sub.id);
    await recordatoriosRenovacionTick(ahora);
    await recordatoriosRenovacionTick(ahora);
    expect(abiertas()).toHaveLength(0);
    expect(correosA(ws.billing_email!)).toHaveLength(1);
  });
});
