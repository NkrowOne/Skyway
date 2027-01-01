/**
 * El año entero de un cliente, día a día y con la fecha simulada: factura de la
 * renovación, avisos, cobro, dominio, impago, recuperación y baja.
 *
 * Las demás pruebas miran una pieza en un día concreto. Esta ejecuta cada día
 * las tareas del planificador, en su orden, y comprueba lo que queda al final:
 * es donde se ven los fallos de un año para otro y los de un corte a mitad.
 * Docker, Mailway, el correo saliente y los registradores son dobles.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ caido: false, enviados: [] as { at: number; to: string; subject: string; text: string }[] }));
vi.mock('../src/mailer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mailer')>()),
  sendMail: async (_cfg: unknown, msg: { to: string; subject: string; text: string }) => {
    if (smtp.caido) throw new Error('connect ECONNREFUSED');
    smtp.enviados.push({ at: Date.now(), to: msg.to, subject: msg.subject, text: msg.text });
  },
}));
vi.mock('../src/docker/client', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/docker/client')>()), dockerAvailable: async () => true }));
vi.mock('../src/routes/services', async (importOriginal) => {
  const db = await import('../src/db');
  return {
    ...(await importOriginal<typeof import('../src/routes/services')>()),
    pararOArrancarServicio: async (_p: unknown, service: { id: string }, action: 'start' | 'stop') => db.setServiceStopped(service.id, action === 'stop'),
  };
});

vi.mock('../src/purge', async (importOriginal) => {
  const db = await import('../src/db');
  return { ...(await importOriginal<typeof import('../src/purge')>()), purgeProject: async (p: { id: string }) => db.deleteProject(p.id) };
});

import { avisosTick } from '../src/avisoseguro';
import { billingAutomationTick, reactivateWorkspaceIfCurrent } from '../src/billingauto';
import { setBillingAutomation } from '../src/billingsettings';
import { fechaCorreo } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { cortesImpagoTick, programarCorte } from '../src/corteimpago';
import {
  closeDb, createInvoice, createUser, createProduct, createProject, createService, createSubscription, createWorkspaceRow, getService, getWorkspace, initDb, listWorkspaceAlerts,
  negocioAll, negocioGet, negocioRun, setSetting, setWorkspaceSubscriptionsStatus, updateInvoice, updateProduct, updateWorkspace,
} from '../src/db';
import { MAILWAY_SETTING } from '../src/mailway';
import { guardarAjustesRegistrador } from '../src/registrador';
import { recordatoriosRenovacionTick, renovacionesDominioTick, renovacionesTick } from '../src/renovaciones';
import { listarPendientes } from '../src/pendientes';
import { getSupresion, pedirSupresion, supresionesTick } from '../src/supresion';
import { terminarContrato } from '../src/fincontrato';
import { olvidarLecturaParaPruebas } from '../src/transferencias';
import type { InvoiceLine, InvoiceRow } from '../src/types';
import { MW_BASE, MW_TOKEN, fakeFetch, mw } from './mailwayfake';

const DAY = 86_400_000;
const ADMIN = 'avisos@nubimio.test';

/** El registrador de verdad: lo que hay allí, que puede no coincidir con lo que Skyway tiene guardado. */
const registro = { caducidad: new Map<string, string>(), enCloudflare: new Set<string>(), renovaciones: [] as string[], /** Dominios de Cloudflare con la renovación automática encendida. Nace apagada. */ automatica: new Set<string>(), /** Cloudflare no llega a renovar (sin saldo en la tarjeta, por ejemplo). */ renuevaCloudflare: true, responde: 'ok' as 'ok' | 'sin_saldo' | 'red' | 'red_tras_renovar' | 'acceso' };
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const masUnAno = (d: string) => `${Number(d.slice(0, 4)) + 1}${d.slice(4)}`;

async function fetchDoble(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const update = /registrations\/([^/]+)\/update-status$/.exec(url.pathname);
  if (url.host === 'api.cloudflare.com' && update) return new Response(JSON.stringify({success:false,errors:[{code:10000,message:`No workflow found for ${update[1]}`}]}),{status:404});
  const cf = url.host === 'api.cloudflare.com' && /\/registrar\/registrations\/([^/]+)$/.exec(url.pathname);
  if (cf) {
    if (registro.responde === 'red') throw new TypeError('fetch failed');
    const auto = (JSON.parse(String(init.body ?? '{}')) as { auto_renew?: boolean }).auto_renew;
    if (init.method === 'PATCH') registro.automatica[auto ? 'add' : 'delete'](cf[1]);
    const registration = { domain_name: cf[1], expires_at: `${registro.caducidad.get(cf[1])}T00:00:00Z`, auto_renew: registro.automatica.has(cf[1]), status: 'active' };
    return new Response(JSON.stringify({ success: true, errors: [], result: init.method === 'PATCH' ? { state: 'succeeded', completed: true, context: { registration } } : registration }), { status: 200 });
  }
  if (url.host !== 'simple-api.dondominio.net') return fakeFetch(input, init);
  const p = Object.fromEntries(new URLSearchParams(String(init.body)));
  const orden = url.pathname.replace(/^\/|\/$/g, '');
  const ok = (responseData: unknown) => new Response(JSON.stringify({ success: true, errorCode: 0, responseData }), { status: 200 });
  const mal = (errorCodeMsg: string) => new Response(JSON.stringify({ success: false, errorCode: 2100, errorCodeMsg }), { status: 200 });
  if (registro.responde === 'red') throw new TypeError('fetch failed');
  if (registro.responde === 'acceso') return mal('Rechazo con un código que no se conoce');
  const actual = registro.caducidad.get(p.domain);
  if (orden === 'domain/renew') {
    if (registro.responde === 'sin_saldo') return mal('Saldo insuficiente');
    if (!actual || actual.replace(/-/g, '') !== p.curExpDate) return mal('curExpDate');
    registro.caducidad.set(p.domain, masUnAno(actual));
    registro.renovaciones.push(`${p.domain} ${iso(Date.now())}`);
    if (registro.responde === 'red_tras_renovar') throw new TypeError('fetch failed');
    return ok({ domains: [{ name: p.domain, tsExpir: masUnAno(actual), status: 'active' }] });
  }
  if (orden === 'domain/getinfo' && p.infoType === 'status') return actual ? ok({ name: p.domain, tsExpir: actual, renewable: true, status: 'active', renewalMode: 'manual', domainID: 77 }) : mal('No existe');
  return ok({ name: p.domain, nameservers: [] });
}

/** Lo que hace Cloudflare cada día: renueva entre 30 días y la víspera de caducar lo que tenga la renovación automática encendida. Después, nunca. */
function renovacionesDeCloudflare(): void {
  if (!registro.renuevaCloudflare) return;
  for (const dominio of registro.automatica) {
    const actual = registro.caducidad.get(dominio)!;
    if (Date.parse(actual) - Date.now() > 30 * DAY || Date.parse(actual) - Date.now() < DAY) continue;
    registro.caducidad.set(dominio, masUnAno(actual));
    registro.renovaciones.push(`${dominio} ${iso(Date.now())}`);
  }
}

/** Lo que hace el registro de los .es: a los 10 días de caducar sin renovar, elimina el dominio. */
function eliminarCaducados(): void {
  for (const [dominio, caduca] of registro.caducidad) if (!registro.enCloudflare.has(dominio) && Date.now() > Date.parse(caduca) + 10 * DAY) registro.caducidad.delete(dominio);
}

/** Las tareas del planificador que intervienen, en su orden. */
async function ciclo(): Promise<void> {
  renovacionesDeCloudflare();
  eliminarCaducados();
  billingAutomationTick(new Date());
  await renovacionesTick(Date.now());
  // Los avisos de impago y los cortes van en segundo plano.
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  await cortesImpagoTick();
  await avisosTick(Date.now());
}

/** Lejos de toda renovación basta con mirar una vez por semana. */
let cuentaActual: { expira: number } | null = null;
const pasoDe = (hasta: number): number => (cuentaActual && Date.now() + 60 * DAY < cuentaActual.expira && Date.now() + 7 * DAY <= hasta ? 7 * DAY : DAY);

/** Deja pasar los días hasta `hasta`; `cadaDia` hace lo que haga el cliente o la administración. */
async function vivirHasta(hasta: number, cadaDia: () => void | Promise<void> = () => undefined): Promise<void> {
  while (Date.now() + DAY <= hasta) {
    vi.setSystemTime(Date.now() + pasoDe(hasta));
    await ciclo();
    await cadaDia();
  }
}

let n = 0;
/** Pack de una página recién entregado: web, correo, un dominio .es comprado y sus dos cuotas anuales, que empiezan al año. */
function cliente(opciones: { registrador?: 'dondominio' | 'cloudflare' } = {}) {
  const nombre = `cliente${++n}`;
  const alta = Date.now();
  const alAno = new Date(alta);
  alAno.setFullYear(alAno.getFullYear() + 1);
  const ws = createWorkspaceRow(nombre, { billing_day: 1, billing_email: `${nombre}@cliente.test` });
  updateWorkspace(ws.id, { billing_tax_id: 'A11111119', billing_address: 'Calle Mayor 1, 28001 Madrid', last_billed_period_end: alta });
  const cuota = (producto: string, cents: number, provision: object) => {
    const p = createProduct({ name: `${producto} ${n}`, billing_model: 'subscription', interval: 'yearly', price_cents: cents, tax_rate: 21, currency: 'EUR' });
    updateProduct(p.id, { provision: JSON.stringify(provision) });
    return createSubscription({ workspace_id: ws.id, product_id: p.id, service_id: null, qty: 1, unit_cents: cents, currency: 'EUR', interval: 'yearly', status: 'active', anchor_day: 1, started_at: alAno.getTime(), cancelled_at: null }).id;
  };
  const cuotaWeb = cuota('Renovación de la web', 3900, { kind: 'none' });
  const cuotaDominio = cuota('Dominio .es', 1200, { kind: 'domain', extension: 'es' });
  const dominio = `${nombre}.es`;
  const expira = Date.UTC(alAno.getFullYear(), alAno.getMonth(), alAno.getDate() + 2);
  registro.caducidad.set(dominio, iso(expira));
  if (opciones.registrador === 'cloudflare') registro.enCloudflare.add(dominio);
  cuentaActual = { expira };
  negocioRun(
    "INSERT INTO registros_dominio (id, dominio, alta_id, workspace_id, registrador, estado, referencia, expira_at, ns_comprobado_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'hecho', ?, ?, ?, ?, ?)",
    `dom_${nombre}`, dominio, `alta_${nombre}`, ws.id, opciones.registrador ?? 'dondominio', opciones.registrador === 'cloudflare' ? null : '77', expira, alta, alta, alta,
  );
  const proyecto = createProject(`Web ${nombre}`, `web-${nombre}`, null, ws.id);
  const web = createService(proyecto.id, 'web', 'web', 'image', { image: 'nginx:1.27.0', port: 80, domains: [] });
  const buzones = { id: `cli_${nombre}`, name: nombre, slug: nombre, externalRef: `skyway:workspace:${ws.id}`, suspended: false, planId: 'pln_1' };
  mw.clients.push(buzones);
  return { ws, nombre, dominio, expira, alta, cuotaWeb, cuotaDominio, web, buzones, correo: `${nombre}@cliente.test` };
}
type Cliente = ReturnType<typeof cliente>;

const facturas = (c: Cliente) => negocioAll<InvoiceRow>('SELECT * FROM workspace_invoices WHERE workspace_id = ? ORDER BY issued_at', c.ws.id);
const esDominio = (f: InvoiceRow) => (JSON.parse(f.lines) as InvoiceLine[]).every((l) => l.annualFee?.domain);
const pagar = (c: Cliente, cuales: (f: InvoiceRow) => boolean = () => true) => {
  for (const f of facturas(c)) if (f.status === 'issued' && cuales(f)) updateInvoice(f.id, { status: 'paid', paid_at: Date.now() });
  reactivateWorkspaceIfCurrent(c.ws.id);
};
const correos = (c: Cliente, asunto = '') => smtp.enviados.filter((e) => e.to === c.correo && e.subject.includes(asunto));
const alAdmin = (c: Cliente) => smtp.enviados.filter((e) => e.to === ADMIN && e.subject.includes(c.dominio));
const caducidad = (c: Cliente) => negocioGet<{ expira_at: number }>('SELECT expira_at FROM registros_dominio WHERE dominio = ?', c.dominio)!.expira_at;
const fila = (c: Cliente) => negocioGet<{ titular_nombre: string | null; titular_correo: string | null; trasladado_at: number | null }>('SELECT titular_nombre, titular_correo, trasladado_at FROM registros_dominio WHERE dominio = ?', c.dominio);
/** Avisos de caducidad al titular cuyos servicios han terminado. */
const avisosDominio = (c: Cliente) => correos(c, `Tu dominio ${c.dominio} caduca el `);
const diasAntes = (c: Cliente, avisos: { at: number }[]) => avisos.map((e) => Math.floor((c.expira - e.at) / DAY) + 1);
const etapa = (c: Cliente) => getWorkspace(c.ws.id)!.dunning_stage ?? 0;

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2027, 0, 11, 10));
  initDb();
  vi.stubGlobal('fetch', vi.fn(fetchDoble));
  // Los ajustes de producción: pago a 7 días, suspensión a los 14 y fin del contrato a los 45.
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio Pruebas', taxId: 'B12345674', address: 'Calle Mayor 1', email: ADMIN, paymentTermsDays: 7 });
  setSmtpSettings({ host: 'smtp.ejemplo.test', port: 587, from: 'facturas@ejemplo.test' });
  setBillingAutomation({ autoGenerate: true, autoIssue: true, emailOnIssue: true, emailOnOverdue: true, emailOnRenewal: true, dunningGraceDays: 14, dunningCancelDays: 45 });
  setSetting(MAILWAY_SETTING.baseUrl, MW_BASE);
  setSetting(MAILWAY_SETTING.token, MW_TOKEN);
  guardarAjustesRegistrador({ cloudflare: { accountId: '0123456789abcdef0123456789abcdef', token: 'TokenRegistradorCloudflare0123456789abcd' }, dondominio: { usuario: 'nubimio', clave: 'ClaveDondominio-secreta' } });
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  closeDb();
});
beforeEach(() => {
  // Cada caso empieza sin las cuentas de los anteriores en el ciclo.
  negocioRun("UPDATE workspaces SET status = 'suspended'");
  negocioRun("UPDATE registros_dominio SET estado = 'fallido'");
  negocioRun("UPDATE workspace_invoices SET status = 'void' WHERE status = 'issued'");
  smtp.enviados.length = 0;
  smtp.caido = false;
  registro.renovaciones.length = 0;
  registro.automatica.clear();
  registro.renuevaCloudflare = true;
  registro.responde = 'ok';
});

describe('cliente que paga', () => {
  it.each(['dondominio', 'cloudflare'] as const)('tres años seguidos en %s: cada año dos recordatorios, dos facturas y una renovación, siempre antes de caducar', async (registrador) => {
    const c = cliente({ registrador });
    for (let ano = 1; ano <= 3; ano++) {
      const antes = caducidad(c);
      smtp.enviados.length = 0;
      await vivirHasta(antes + 45 * DAY, () => {
        if (Date.now() < antes) expect(iso(caducidad(c)) >= iso(Date.now())).toBe(true);
        // Paga a los tres días de recibir cada factura.
        for (const f of facturas(c)) if (f.status === 'issued' && Date.now() - f.issued_at! >= 3 * DAY) pagar(c, (x) => x.id === f.id);
      });
      expect(correos(c, 'renovación anual').map((e) => e.subject)).toHaveLength(2);
      expect(facturas(c)).toHaveLength(ano * 2);
      expect(registro.renovaciones).toHaveLength(ano);
      expect(iso(caducidad(c))).toBe(registro.caducidad.get(c.dominio));
      expect(caducidad(c)).toBeGreaterThan(antes + 360 * DAY);
      expect(correos(c, 'pendiente')).toHaveLength(0);
      expect(alAdmin(c)).toHaveLength(0);
      // En Cloudflare, apagada otra vez: el año siguiente también se cobra antes.
      expect(registro.automatica.has(c.dominio)).toBe(false);
    }
    expect(etapa(c)).toBe(0);
  });
});

describe('cliente que no paga', () => {
  it('la web y el correo: aviso, segundo aviso, suspensión, recuperación al pagar y, al año, otra vez desde el principio', async () => {
    const c = cliente();
    await vivirHasta(c.expira + 120 * DAY, () => {
      pagar(c, esDominio);
      if (etapa(c) === 2 && c.buzones.suspended && Date.now() - (getWorkspace(c.ws.id)!.last_dunning_action_at ?? 0) > 5 * DAY) pagar(c);
    });
    const asuntos = correos(c).map((e) => e.subject);
    expect(asuntos.filter((a) => a.startsWith('Factura pendiente de pago'))).toHaveLength(1);
    expect(asuntos.filter((a) => a.startsWith('Recordatorio: factura pendiente'))).toHaveLength(1);
    expect(asuntos.filter((a) => a.startsWith('Servicio suspendido'))).toHaveLength(1);
    expect(asuntos.filter((a) => a.startsWith('Contrato terminado'))).toHaveLength(0);
    expect(asuntos.filter((a) => a.startsWith('Servicio reactivado'))).toHaveLength(1);
    expect(etapa(c)).toBe(0);
    expect(c.buzones.suspended).toBe(false);
    expect(getService(c.web.id)?.stopped_at).toBeFalsy();
  });

  it.each(['dondominio', 'cloudflare'] as const)('el dominio en %s: el cliente y la administración lo saben antes de caducar, aunque el correo falle ese día, y no se renueva', async (registrador) => {
    const c = cliente({ registrador });
    if (registrador === 'cloudflare') registro.automatica.add(c.dominio); // encendida a mano o por un cambio del registrador
    await vivirHasta(c.expira - DAY, () => {
      const faltan = (c.expira - Date.now()) / DAY;
      smtp.caido = faltan <= 16 && faltan > 10;
    });
    expect(correos(c, c.dominio).map((e) => e.subject)).toHaveLength(1);
    expect(alAdmin(c).length).toBeGreaterThan(0);
    expect(registro.renovaciones).toHaveLength(0);
  });

  const caducado = (c: Cliente) => smtp.enviados.filter((e) => e.to !== ADMIN && e.subject.startsWith(`Tu dominio ${c.dominio} ha caducado`));
  const sinAvisar = (c: Cliente) => alAdmin(c).filter((e) => e.subject.startsWith('Cliente sin avisar de la caducidad de su dominio'));

  it.each([['dondominio', 9], ['cloudflare', 29]] as const)('el dominio caduca en %s: el cliente lo sabe ese día, una vez y con la fecha límite, aunque el correo falle al principio', async (registrador, plazo) => {
    const c = cliente({ registrador });
    await vivirHasta(c.expira + 50 * DAY, () => {
      pagar(c, (f) => !esDominio(f));
      smtp.caido = Date.now() > c.expira - DAY && Date.now() < c.expira + 2 * DAY;
    });
    expect(caducado(c)).toHaveLength(1);
    expect(caducado(c)[0].to).toBe(c.correo);
    expect(caducado(c)[0].text).toContain(fechaCorreo(c.expira + plazo * DAY));
    // El primer día en que el correo vuelve a salir.
    expect(Math.floor((caducado(c)[0].at - c.expira) / DAY)).toBe(3);
    expect(listWorkspaceAlerts(c.ws.id).filter((a) => a.title.startsWith('Cliente sin avisar de la caducidad de su dominio') && !a.resolved_at)).toHaveLength(0);
    // Quien no lo quiere no debe ese año, y la administración sabe que tiene que anular la factura.
    expect(caducado(c)[0].text).toContain('no tienes que pagar esta factura');
    expect(alAdmin(c).at(-1)!.text).toContain('No se reclama: emite su rectificativa.');
    // Sin otra renovación que facturar, no queda nada vivo.
    expect(alAdmin(c).at(-1)!.subject).toBe(`Dominio caducado sin pagar: ${c.dominio}`);
  });

  it('si la factura cobra además otro dominio, ningún aviso dice que se pueda dejar sin pagar', async () => {
    const c = cliente();
    await vivirHasta(c.expira - 20 * DAY, () => pagar(c, (f) => !esDominio(f)));
    const f = facturas(c).find((x) => x.status === 'issued' && esDominio(x))!;
    const lineas = JSON.parse(f.lines) as { annualFee?: { subscriptionId: string } }[];
    lineas.push({ ...lineas[0], annualFee: { ...lineas[0].annualFee!, subscriptionId: 'sub_otro_dominio' } });
    negocioRun('UPDATE workspace_invoices SET lines = ? WHERE id = ?', JSON.stringify(lineas), f.id);
    await vivirHasta(c.expira + 15 * DAY, () => pagar(c, (x) => !esDominio(x)));
    const avisos = [...correos(c, c.dominio)];
    expect(avisos.map((e) => e.subject.replace(/ · .*/, ''))).toEqual([`Tu dominio ${c.dominio} está pendiente de pago`, `Tu dominio ${c.dominio} ha caducado`]);
    for (const e of avisos) {
      expect(e.text).toContain('Esta factura incluye también otros servicios de tu cuenta.');
      expect(e.text).not.toMatch(/no tienes que pagar|demás servicios no cambian/);
    }
    expect(alAdmin(c).at(-1)!.text).toContain('Si no se va a reclamar, emite su rectificativa.');
  });

  it('el servidor vuelve tras unas horas parado: sin haber leído los cobros, ni reclama ni da el dominio por perdido', async () => {
    const c = cliente();
    await vivirHasta(c.expira - 20 * DAY);
    setSetting('qontoLogin', 'login');
    setSetting('qontoBankAccountId', 'cuenta');
    try {
      // A 14 días de caducar, recién caducado y terminado el plazo para recuperarlo.
      for (const dias of [7, 15, 10]) {
        vi.setSystemTime(Date.now() + dias * DAY);
        olvidarLecturaParaPruebas();
        setSetting('qontoUltimaLectura', String(Date.now() - 3 * 3_600_000));
        await ciclo();
        expect(correos(c, c.dominio)).toHaveLength(0);
        expect(alAdmin(c)).toHaveLength(0);
      }
    } finally {
      setSetting('qontoLogin', '');
    }
    await vivirHasta(Date.now() + DAY);
    expect(alAdmin(c).map((e) => e.subject)).toContain(`Dominio caducado sin pagar: ${c.dominio}`);
  });

  it('quien paga antes de la fecha límite del aviso recupera su .es', async () => {
    const c = cliente();
    await vivirHasta(c.expira + 8 * DAY);
    expect(caducado(c)).toHaveLength(1);
    pagar(c);
    await vivirHasta(Date.now() + DAY);
    expect(registro.renovaciones).toHaveLength(1);
    expect(caducidad(c)).toBeGreaterThan(c.expira + 360 * DAY);
  });

  it('si su dirección es del dominio que ha caducado, el aviso va a la de su acceso; sin otra, lo sabe la administración una vez', async () => {
    const [c, otro, ninguna] = [cliente(), cliente(), cliente()];
    for (const x of [c, otro]) updateWorkspace(x.ws.id, { billing_email: `info@${x.dominio}` });
    updateWorkspace(ninguna.ws.id, { billing_email: null });
    createUser(`acceso@${c.nombre}.test`, 'x', 'owner', c.ws.id);
    await vivirHasta(c.expira + 5 * DAY);
    expect(caducado(c).map((e) => e.to)).toEqual([`acceso@${c.nombre}.test`]);
    expect(sinAvisar(c)).toHaveLength(0);
    expect(caducado(otro)).toHaveLength(0);
    expect(sinAvisar(otro).map((e) => e.text)).toEqual([expect.stringContaining('la única dirección que consta es de este dominio')]);
    expect(sinAvisar(ninguna).map((e) => e.text)).toEqual([expect.stringContaining('falta su correo de facturación')]);
    // Con otra dirección, el aviso sale.
    updateWorkspace(otro.ws.id, { billing_email: otro.correo });
    await vivirHasta(Date.now() + DAY);
    expect(caducado(otro).map((e) => e.to)).toEqual([otro.correo]);
    expect(sinAvisar(otro)).toHaveLength(1);
  });

  it('trasladado o renovado sin pasar por Skyway: al cliente no se le dice que ha caducado', async () => {
    const [trasladado, renovado, mudo] = [cliente(), cliente(), cliente()];
    await vivirHasta(trasladado.expira - DAY);
    registro.caducidad.delete(trasladado.dominio);
    registro.caducidad.set(renovado.dominio, masUnAno(registro.caducidad.get(renovado.dominio)!));
    await vivirHasta(trasladado.expira + 3 * DAY);
    expect([caducado(trasladado).length, sinAvisar(trasladado).length]).toEqual([0, 1]);
    expect([caducado(renovado).length, sinAvisar(renovado).length]).toEqual([0, 0]);
    expect([caducado(mudo).length, sinAvisar(mudo).length]).toEqual([1, 0]);
  });

  it('el registrador no responde al caducar: se pregunta otra vez y, a los dos días, lo comprueba una persona', async () => {
    const c = cliente();
    await vivirHasta(c.expira - DAY);
    registro.responde = 'red';
    await vivirHasta(c.expira + DAY);
    expect([caducado(c).length, sinAvisar(c).length]).toEqual([0, 0]);
    await vivirHasta(c.expira + 4 * DAY);
    expect([caducado(c).length, sinAvisar(c).length]).toEqual([0, 1]);
    registro.responde = 'ok';
    await vivirHasta(c.expira + 6 * DAY);
    expect([caducado(c).length, sinAvisar(c).length]).toEqual([1, 1]);
  });

  it('con la cuenta suspendida, el aviso de los 15 días no va a uno de sus buzones cerrados', async () => {
    const c = cliente();
    createUser(`acceso@${c.nombre}.test`, 'x', 'owner', c.ws.id);
    updateWorkspace(c.ws.id, { billing_email: `info@${c.dominio}` });
    mw.domains.push({ id: `dom_${c.nombre}`, clientId: c.buzones.id, domain: c.dominio, status: 'active', ownershipVerifiedAt: 1 });
    await vivirHasta(c.expira - 20 * DAY, () => pagar(c, (f) => !esDominio(f)));
    programarCorte(c.ws.id, 'suspendido');
    await vivirHasta(c.expira - 10 * DAY);
    expect(smtp.enviados.filter((e) => e.subject.startsWith(`Tu dominio ${c.dominio} está pendiente de pago`)).map((e) => e.to)).toEqual([`acceso@${c.nombre}.test`]);
  });

  it.each([[-1], [0], [12]])('un .com pagado con la caducidad a %i días: Cloudflare ya no lo renueva y la administración lo sabe ese mismo día', async (tras) => {
    const c = cliente({ registrador: 'cloudflare' });
    await vivirHasta(c.expira + tras * DAY);
    const sinCobro = alAdmin(c).find((e) => e.subject.includes('por falta de cobro'))!;
    expect(sinCobro.text).toContain('al menos dos días antes de caducar');
    smtp.enviados.length = 0;
    pagar(c, esDominio);
    await vivirHasta(Date.now() + DAY);
    expect(alAdmin(c).map((e) => e.subject)).toEqual([`Dominio cobrado: renovación manual necesaria: ${c.dominio}`]);
    expect(registro.automatica.has(c.dominio)).toBe(false);
    await vivirHasta(Date.now() + 3 * DAY);
    registro.caducidad.set(c.dominio, masUnAno(registro.caducidad.get(c.dominio)!));
    await vivirHasta(Date.now() + 40 * DAY);
    expect(caducidad(c)).toBeGreaterThan(c.expira + 360 * DAY);
    expect(alAdmin(c)).toHaveLength(1);
  });

  it('un .com pagado tras el último aviso por falta de cobro que Cloudflare no renueva: la administración recibe otro', async () => {
    const c = cliente({ registrador: 'cloudflare' });
    setBillingAutomation({ emailOnOverdue: false }); // el cliente no recibe avisos: el último va a la administración
    await vivirHasta(c.expira - 5 * DAY);
    expect(alAdmin(c).filter((e) => e.subject.includes('a punto de caducar'))).toHaveLength(1);
    registro.renuevaCloudflare = false;
    pagar(c, esDominio);
    await vivirHasta(c.expira - DAY);
    const ultimos = alAdmin(c).filter((e) => e.subject.includes('a punto de caducar'));
    expect(ultimos).toHaveLength(2);
    expect(ultimos[1].text).toContain('está cobrada');
    setBillingAutomation({ emailOnOverdue: true });
  });

  it('fin del contrato por impago: el cliente recibe dos avisos de su dominio y sabe que la deuda no lo retiene', async () => {
    const c = cliente();
    createInvoice({ workspace_id: c.ws.id, period_start: Date.now(), period_end: Date.now(), currency: 'EUR', subtotal_cents: 1000, tax_cents: 210, total_cents: 1210, tax_rate: 21, lines: '[]', status: 'issued', issued_at: Date.now() });
    updateWorkspace(c.ws.id, { dunning_stage: 3, dunning_since: Date.now() });
    negocioRun("UPDATE workspace_subscriptions SET status = 'cancelled', cancelled_at = ? WHERE workspace_id = ?", Date.now(), c.ws.id);
    await vivirHasta(c.expira - DAY);
    expect(diasAntes(c, avisosDominio(c))).toEqual([45, 15]);
    expect(avisosDominio(c)[0].text).toContain('Puedes trasladarlo aunque tengas facturas pendientes.');
  });
});

describe('baja', () => {
  const pendiente = async (c: Cliente) => (await listarPendientes()).pendientes.filter((p) => p.id === `fin-contrato:${c.ws.id}`).map((p) => `${p.tipo} ${p.gravedad}`);

  it('tras el impago: la administración sabe que falta anotar el fin y, pasada la descarga, que hay que suprimir; suprimida la cuenta, el dominio sigue vigilado', async () => {
    const c = cliente();
    await vivirHasta(c.alta + 210 * DAY);
    updateWorkspace(c.ws.id, { dunning_stage: 3, last_dunning_action_at: Date.now() });
    expect(await pendiente(c)).toEqual(['fin_contrato_sin_anotar atencion']);
    await terminarContrato(c.ws.id);
    expect(await pendiente(c)).toEqual([]);
    expect(() => pedirSupresion(c.ws.id, { via: 'fin_contrato', pedidaPor: 'admin' })).toThrow(/hasta el/);
    await vivirHasta(Date.now() + 31 * DAY);
    expect(await pendiente(c)).toEqual(['datos_por_suprimir atencion']);
    await vivirHasta(Date.now() + 23 * DAY);
    expect(await pendiente(c)).toEqual(['datos_por_suprimir urgente']);

    // Mailway no responde a la primera: no se borra nada más y se termina cuando vuelve.
    const caido = vi.mocked(fetch).mockImplementation(async () => { throw new TypeError('fetch failed'); });
    const s = pedirSupresion(c.ws.id, { via: 'fin_contrato', pedidaPor: 'admin' });
    await supresionesTick(Date.now());
    expect(getSupresion(c.ws.id)?.estado).toBe('pendiente');
    expect(getWorkspace(c.ws.id)?.billing_email).toBe(c.correo);
    caido.mockImplementation(fetchDoble);
    vi.setSystemTime(Date.now() + DAY);
    await supresionesTick(Date.now());
    expect(getSupresion(c.ws.id)).toMatchObject({ id: s.id, estado: 'hecha' });
    expect(mw.clients.some((x) => x.id === c.buzones.id)).toBe(false);
    expect(await pendiente(c)).toEqual([]);
    smtp.enviados.length = 0;
    await vivirHasta(c.expira - DAY, () => supresionesTick(Date.now()));
    // Los dos avisos llegan a su titular con la cuenta ya suprimida, y de él solo queda lo necesario para enviarlos.
    expect(diasAntes(c, avisosDominio(c))).toEqual([45, 15]);
    expect(avisosDominio(c)[0].text).toContain(`Hola, ${c.nombre}`);
    expect(alAdmin(c).length).toBeGreaterThan(0);
    expect(getWorkspace(c.ws.id)).toBeUndefined();
    expect(fila(c)).toMatchObject({ titular_nombre: c.nombre, titular_correo: c.correo });
    await vivirHasta(c.expira + 29 * DAY, () => supresionesTick(Date.now()));
    expect(fila(c)?.titular_correo).toBe(c.correo);
    await vivirHasta(c.expira + 32 * DAY, () => supresionesTick(Date.now()));
    expect(fila(c)).toBeUndefined();
    for (const tabla of ['renovaciones_dominio', 'altas_web']) expect(negocioAll(`SELECT 1 FROM ${tabla} WHERE dominio = ?`, c.dominio)).toHaveLength(0);
    expect(negocioAll("SELECT 1 FROM mail_log WHERE to_addr = ? AND kind = 'renewal_reminder'", c.correo)).toHaveLength(0);
    expect(negocioAll('SELECT 1 FROM mail_log WHERE instr(subject, ?) > 0', c.dominio)).toHaveLength(0);
    expect(negocioAll('SELECT 1 FROM alerts WHERE instr(title || message, ?) > 0', c.dominio)).toHaveLength(0);
  });

  it('con el contrato terminado, el cliente sabe desde el primer día cuándo caduca su dominio y recibe dos avisos antes', async () => {
    const c = cliente();
    await vivirHasta(c.alta + 200 * DAY);
    await terminarContrato(c.ws.id);
    await vivirHasta(c.expira - DAY);
    expect(facturas(c)).toHaveLength(0);
    expect(correos(c, 'Fin de los servicios')).toHaveLength(1);
    expect(correos(c, 'Fin de los servicios')[0].text).toContain(`Tu dominio ${c.dominio} caduca el ${fechaCorreo(c.expira)} y no se renovará si no contratas su renovación.`);
    expect(diasAntes(c, avisosDominio(c))).toEqual([45, 15]);
    expect(avisosDominio(c)[0].text).not.toContain('facturas pendientes');
    // Dado por caducado, el aviso a la administración se cierra: ya no hay nada que hacer.
    const abierta = () => listWorkspaceAlerts(c.ws.id).some((a) => a.dedupe_key?.startsWith(`renovacion-dominio:${c.dominio}`));
    expect(abierta()).toBe(true);
    await vivirHasta(c.expira + 32 * DAY);
    expect(abierta()).toBe(false);
  });

  it.each([
    [30, [30, 15]],
    [18, [18, 11]],
    [10, [10]],
  ])('si termina a %i días de la caducidad, el primer aviso sale ese día', async (dias, esperados) => {
    const c = cliente();
    await vivirHasta(c.expira - (dias - 1) * DAY);
    await terminarContrato(c.ws.id);
    await ciclo();
    await vivirHasta(c.expira - DAY);
    expect(diasAntes(c, avisosDominio(c))).toEqual(esperados);
  });

  it('si traslada su dominio no recibe más avisos; un rechazo suelto del registrador no cuenta como traslado', async () => {
    const c = cliente();
    await vivirHasta(c.alta + 200 * DAY);
    await terminarContrato(c.ws.id);
    const suyo = registro.caducidad.get(c.dominio)!;
    registro.caducidad.delete(c.dominio);
    await vivirHasta(Date.now() + DAY);
    registro.caducidad.set(c.dominio, suyo);
    await vivirHasta(c.expira - 40 * DAY);
    expect(diasAntes(c, avisosDominio(c))).toEqual([45]);
    expect(fila(c)?.trasladado_at).toBeNull();
    smtp.enviados.length = 0;
    registro.caducidad.delete(c.dominio);
    await vivirHasta(c.expira + 40 * DAY);
    expect(fila(c)?.trasladado_at).toBeLessThan(c.expira - 34 * DAY);
    expect(correos(c)).toHaveLength(0);
    expect(alAdmin(c).map((e) => e.subject)).toEqual([`Dominio trasladado a otro proveedor: ${c.dominio}`]);
  });

  it('un traslado con dos dominios históricos de la misma extensión no cancela cuotas por orden', async () => {
    const c = cliente();
    const otro = cliente();
    negocioRun('UPDATE workspace_subscriptions SET workspace_id = ? WHERE id = ?', c.ws.id, otro.cuotaDominio);
    negocioRun('UPDATE registros_dominio SET workspace_id = ? WHERE dominio = ?', c.ws.id, otro.dominio);
    registro.caducidad.delete(c.dominio);
    await vivirHasta(c.alta + 10 * DAY);
    expect(fila(c)?.trasladado_at).toBeTruthy();
    expect(negocioGet('SELECT cuota_terminada FROM registros_dominio WHERE dominio = ?', c.dominio)).toEqual({ cuota_terminada: null });
    expect(listWorkspaceAlerts(c.ws.id).filter((a) => a.title.includes('Revisa la cuota del dominio'))).toHaveLength(1);
    const estados = () => negocioAll('SELECT status FROM workspace_subscriptions WHERE id IN (?, ?)', c.cuotaDominio, otro.cuotaDominio);
    expect(estados()).toEqual([{ status: 'active' }, { status: 'active' }]);
    registro.caducidad.delete(otro.dominio);
    await vivirHasta(c.alta + 20 * DAY);
    expect(fila(otro)?.trasladado_at).toBeTruthy();
    expect(estados()).toEqual([{ status: 'active' }, { status: 'active' }]);
  });

  it('con los servicios contratados, un dominio que se va no se vuelve a cobrar; si reaparece, sigue su cuota', async () => {
    const c = cliente();
    const cuota = () => negocioGet<{ status: string }>('SELECT status FROM workspace_subscriptions WHERE id = ?', c.cuotaDominio)!.status;
    await vivirHasta(c.alta + 200 * DAY);
    expect(cuota()).toBe('active');
    const suyo = registro.caducidad.get(c.dominio)!;
    registro.caducidad.delete(c.dominio);
    await vivirHasta(Date.now() + 5 * DAY);
    expect(cuota()).toBe('cancelled');
    registro.caducidad.set(c.dominio, suyo);
    await vivirHasta(Date.now() + 3 * DAY);
    expect(fila(c)?.trasladado_at).toBeNull();
    expect(cuota()).toBe('active');
    registro.caducidad.delete(c.dominio);
    await vivirHasta(c.expira + 40 * DAY);
    expect(cuota()).toBe('cancelled');
    expect(facturas(c).filter(esDominio)).toHaveLength(0);
    expect(facturas(c).length).toBeGreaterThan(0);
    expect(avisosDominio(c)).toHaveLength(0);
    expect(alAdmin(c).some((e) => e.subject.startsWith('Dominio trasladado a otro proveedor'))).toBe(true);
  });

  it('si se va con la cuenta suspendida por impago tampoco se factura; si reaparece, su cuota sigue en pausa', async () => {
    const c = cliente();
    const cuota = () => negocioGet<{ status: string; paused_by: string | null }>('SELECT status, paused_by FROM workspace_subscriptions WHERE id = ?', c.cuotaDominio)!;
    await vivirHasta(c.expira - 50 * DAY);
    // Debe una factura del mes: sin deuda, las tareas levantarían la suspensión.
    createInvoice({ workspace_id: c.ws.id, period_start: 1, period_end: 2, currency: 'EUR', subtotal_cents: 1000, tax_cents: 210, tax_rate: 21, total_cents: 1210, lines: '[]', status: 'issued', number: `DEUDA-${c.dominio}`, issued_at: Date.now() - 22 * DAY, due_at: Date.now() - 15 * DAY, locked: 1 });
    updateWorkspace(c.ws.id, { dunning_stage: 2, dunning_since: Date.now() });
    setWorkspaceSubscriptionsStatus(c.ws.id, 'active', 'paused');
    const suyo = registro.caducidad.get(c.dominio)!;
    registro.caducidad.delete(c.dominio);
    await vivirHasta(Date.now() + 5 * DAY);
    expect(cuota().status).toBe('cancelled');
    registro.caducidad.set(c.dominio, suyo);
    await vivirHasta(Date.now() + 3 * DAY);
    expect(getWorkspace(c.ws.id)!.dunning_stage).toBe(2);
    expect(fila(c)?.trasladado_at).toBeNull();
    expect(cuota()).toEqual({ status: 'paused', paused_by: 'dunning' });
    registro.caducidad.delete(c.dominio);
    // Pasado el día en que saldría su factura, 30 antes de caducar.
    await vivirHasta(c.expira - 26 * DAY);
    expect(getWorkspace(c.ws.id)!.dunning_stage).toBe(2);
    expect(cuota().status).toBe('cancelled');
    expect(facturas(c).filter((f) => f.lines.includes(c.cuotaDominio))).toHaveLength(0);
  });

  it.each([
    ['solo de ese dominio', 5, true],
    ['de toda la cuenta de Dondominio', 12, false],
  ])('un rechazo %s con un código desconocido no borra al titular ni le quita sus avisos', async (_caso, dias, consta) => {
    const c = cliente();
    await vivirHasta(c.alta + 200 * DAY);
    await terminarContrato(c.ws.id);
    vi.setSystemTime(Date.now() + 31 * DAY);
    pedirSupresion(c.ws.id, { via: 'fin_contrato', pedidaPor: 'prueba' });
    await supresionesTick(Date.now());
    await vivirHasta(c.expira - 50 * DAY, () => supresionesTick(Date.now()));
    expect(fila(c)).toMatchObject({ titular_correo: c.correo, trasladado_at: null });
    smtp.enviados.length = 0;
    const suyo = registro.caducidad.get(c.dominio)!;
    if (consta) registro.caducidad.delete(c.dominio);
    else registro.responde = 'acceso';
    await vivirHasta(Date.now() + dias * DAY, () => supresionesTick(Date.now()));
    expect(fila(c)?.titular_correo).toBe(c.correo);
    expect(fila(c)?.trasladado_at !== null).toBe(consta);
    registro.caducidad.set(c.dominio, suyo);
    registro.responde = 'ok';
    await vivirHasta(c.expira - DAY, () => supresionesTick(Date.now()));
    expect(fila(c)?.trasladado_at).toBeNull();
    expect(diasAntes(c, avisosDominio(c))).toEqual([45, 15]);
    expect(alAdmin(c).some((e) => e.subject.startsWith('Dominio trasladado'))).toBe(consta);
  });

  it('suprimida la cuenta y trasladado el dominio, sus datos se borran a los 30 días del traslado', async () => {
    const c = cliente();
    await vivirHasta(c.alta + 200 * DAY);
    await terminarContrato(c.ws.id);
    registro.caducidad.delete(c.dominio);
    await vivirHasta(Date.now() + 6 * DAY);
    const traslado = fila(c)!.trasladado_at!;
    await vivirHasta(traslado + 25 * DAY);
    vi.setSystemTime(traslado + 26 * DAY);
    pedirSupresion(c.ws.id, { via: 'correo_cuenta', renuncia: 'Renuncia por escrito de prueba', pedidaPor: 'prueba' });
    await supresionesTick(Date.now());
    expect(fila(c)?.titular_correo).toBe(c.correo);
    // Otra cuenta, con un dominio que contiene el nombre del primero.
    const otra = createWorkspaceRow('Otra cuenta', { billing_day: 1 });
    const anotar = (ws: string, asunto: string) =>
      negocioRun("INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status) VALUES (?, ?, ?, 'admin_notice', 'a@b.test', ?, 'smtp', 'sent')", asunto, Date.now(), ws, asunto);
    anotar(otra.id, `Tu dominio su${c.dominio} está pendiente de pago`);
    anotar(c.ws.id, `Dominio trasladado: ${c.dominio}`);
    await vivirHasta(traslado + 32 * DAY, () => supresionesTick(Date.now()));
    expect(fila(c)).toBeUndefined();
    expect(avisosDominio(c)).toHaveLength(0);
    expect(negocioAll<{ subject: string }>('SELECT subject FROM mail_log WHERE instr(subject, ?) > 0', c.dominio).map((m) => m.subject)).toEqual([
      `Tu dominio su${c.dominio} está pendiente de pago`,
    ]);
  });

  it('si contrata otra vez la renovación con los servicios terminados, se renueva y no hay más avisos', async () => {
    const c = cliente();
    await vivirHasta(c.alta + 200 * DAY);
    await terminarContrato(c.ws.id);
    await vivirHasta(c.expira - 40 * DAY);
    registro.caducidad.set(c.dominio, masUnAno(registro.caducidad.get(c.dominio)!));
    await vivirHasta(c.expira - DAY);
    expect(caducidad(c)).toBeGreaterThan(c.expira + 360 * DAY);
    expect(avisosDominio(c)).toHaveLength(1);
  });
});

describe('dominio renovado fuera de Skyway', () => {
  /** El segundo año tiene que ser como otro cualquiera: factura, cobro y renovación. */
  async function segundoAnoNormal(c: Cliente) {
    const segunda = Date.UTC(new Date(c.expira).getUTCFullYear() + 1, new Date(c.expira).getUTCMonth(), new Date(c.expira).getUTCDate());
    expect(iso(caducidad(c))).toBe(iso(segunda));
    registro.renovaciones.length = 0;
    await vivirHasta(segunda + 35 * DAY, () => pagar(c));
    expect(registro.renovaciones).toHaveLength(1);
    expect(caducidad(c)).toBeGreaterThan(segunda + 360 * DAY);
  }

  it('sin saldo en el registrador: avisa, y al renovarlo a mano el año siguiente sigue vigilado', async () => {
    const c = cliente();
    await vivirHasta(c.expira - 20 * DAY, () => {
      registro.responde = 'sin_saldo';
      pagar(c);
    });
    expect(alAdmin(c)).toHaveLength(1);
    registro.responde = 'ok';
    registro.caducidad.set(c.dominio, masUnAno(registro.caducidad.get(c.dominio)!));
    await vivirHasta(c.expira + 40 * DAY, () => pagar(c));
    await segundoAnoNormal(c);
  });

  it('sin saldo y sin que nadie lo renueve: se vuelve a avisar antes de caducar', async () => {
    const c = cliente();
    await vivirHasta(c.expira - DAY, () => {
      registro.responde = 'sin_saldo';
      pagar(c);
    });
    expect(alAdmin(c).length).toBeGreaterThan(1);
  });

  it('sin cobrar, pero renovado a mano por la administración: no se da por caducado ni termina su cuota', async () => {
    const c = cliente();
    await vivirHasta(c.expira - 5 * DAY, () => pagar(c, (f) => !esDominio(f)));
    registro.caducidad.set(c.dominio, masUnAno(registro.caducidad.get(c.dominio)!));
    await vivirHasta(c.expira + 40 * DAY, () => pagar(c, (f) => !esDominio(f)));
    expect(negocioGet<{ status: string }>('SELECT status FROM workspace_subscriptions WHERE id = ?', c.cuotaDominio)?.status).toBe('active');
    await segundoAnoNormal(c);
  });
});

describe('cortes a mitad', () => {
  it('la renovación se hace y la respuesta se pierde: se pregunta y no se paga otra vez', async () => {
    const c = cliente();
    await vivirHasta(c.expira - 26 * DAY);
    registro.responde = 'red_tras_renovar';
    pagar(c);
    vi.setSystemTime(Date.now() + 600_000);
    await ciclo();
    registro.responde = 'ok';
    await vivirHasta(c.expira + 10 * DAY, () => pagar(c));
    expect(registro.renovaciones).toHaveLength(1);
    expect(caducidad(c)).toBeGreaterThan(c.expira + 360 * DAY);
  });

  it('el registrador no responde en un mes: la administración lo sabe antes de caducar', async () => {
    const c = cliente();
    await vivirHasta(c.expira - DAY, () => {
      if (Date.now() > c.expira - 40 * DAY) registro.responde = 'red';
      pagar(c);
    });
    expect(alAdmin(c).length).toBeGreaterThan(0);
  });

  it('el servidor parado dos meses: al volver no corta a nadie sin avisar antes', async () => {
    const c = cliente();
    // Se para con la factura de la web emitida y sin vencer.
    while (!facturas(c).some((f) => !esDominio(f))) await vivirHasta(Date.now() + DAY, () => pagar(c, esDominio));
    vi.setSystemTime(Date.now() + 60 * DAY);
    await ciclo();
    expect(etapa(c)).toBe(1);
    expect(c.buzones.suspended).toBe(false);
    await vivirHasta(Date.now() + 6 * DAY);
    expect(etapa(c)).toBe(1);
  });

  it.each([['dondominio', 12], ['dondominio', 32], ['cloudflare', 32]] as const)('en %s, paga el dominio a %i días de caducar: la administración sabe que se ha cobrado algo que ya no se puede renovar', async (registrador, dias) => {
    const c = cliente({ registrador });
    await vivirHasta(c.expira + dias * DAY, () => pagar(c, (f) => !esDominio(f)));
    smtp.enviados.length = 0;
    pagar(c);
    await vivirHasta(Date.now() + 3 * DAY);
    expect(alAdmin(c).map((e) => e.subject)).toEqual([`Dominio cobrado fuera de plazo: ${c.dominio}`]);
    expect(registro.renovaciones).toHaveLength(0);
    expect(listWorkspaceAlerts(c.ws.id).some((a) => a.title.includes(c.dominio) && !a.resolved_at)).toBe(true);
  });

  it('dos pasadas a la vez y un reinicio cada día: ni un aviso, una factura ni una renovación de más', async () => {
    const c = cliente();
    await vivirHasta(c.expira + 45 * DAY, async () => {
      billingAutomationTick(new Date());
      await Promise.all([renovacionesDominioTick(Date.now()), renovacionesDominioTick(Date.now()), recordatoriosRenovacionTick(Date.now()), recordatoriosRenovacionTick(Date.now())]);
      for (const f of facturas(c)) if (f.status === 'issued' && Date.now() - f.issued_at! >= 3 * DAY) pagar(c, (x) => x.id === f.id);
    });
    expect(registro.renovaciones).toHaveLength(1);
    expect(facturas(c)).toHaveLength(2);
    expect(correos(c, 'renovación anual')).toHaveLength(2);
  });

  it.each([-1, 5, 9])('paga un .es a %i días de la caducidad: se renueva', async (dias) => {
    const c = cliente();
    await vivirHasta(c.expira + dias * DAY);
    expect(registro.renovaciones).toHaveLength(0);
    pagar(c);
    await vivirHasta(Date.now() + 2 * DAY);
    expect(registro.renovaciones).toHaveLength(1);
    expect(caducidad(c)).toBeGreaterThan(c.expira + 360 * DAY);
  });
});

describe('impago hasta el final', () => {
  it('fin del contrato a los 45 días con sus tres avisos y sus fechas; si paga después, vuelven la web y el correo y la administración lo sabe', async () => {
    const c = cliente();
    const etapas: number[] = [];
    let suspendida = 0;
    let terminada = 0;
    await vivirHasta(c.expira + 100 * DAY, () => {
      pagar(c, esDominio);
      const e = etapa(c);
      if (e !== etapas.at(-1)) etapas.push(e);
      if (e === 2 && !suspendida) suspendida = Date.now();
      if (e === 3 && !terminada) terminada = Date.now();
    });
    expect(etapas).toEqual([0, 1, 2, 3]);
    const vence = facturas(c).find((f) => !esDominio(f))!.due_at!;
    expect(Math.round((suspendida - vence) / DAY)).toBeGreaterThanOrEqual(14);
    expect(Math.round((terminada - vence) / DAY)).toBeGreaterThanOrEqual(45);
    expect(c.buzones.suspended).toBe(true);
    expect(getService(c.web.id)?.stopped_at).toBeTruthy();
    const avisos = correos(c).filter((e) => /pago/.test(e.subject));
    expect(avisos).toHaveLength(4);
    // Cada corte ocurre en la fecha comunicada o después, nunca antes.
    expect(avisos[0].at).toBeLessThan(suspendida - 7 * DAY);
    expect(facturas(c)).toHaveLength(2);

    pagar(c);
    await vivirHasta(Date.now() + 2 * DAY);
    expect(etapa(c)).toBe(0);
    expect(c.buzones.suspended).toBe(false);
    expect(getService(c.web.id)?.stopped_at).toBeFalsy();
    expect(listWorkspaceAlerts(c.ws.id).some((a) => a.type === 'ws_cancelled_paid')).toBe(true);
  });
});
