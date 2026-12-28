/**
 * «Pendiente» (`pendientes.ts`, `resumendiario.ts`, `routes/pendientes.ts`): la
 * bandeja del propietario con cada tipo de elemento sacado de datos reales, sus
 * permisos (solo administración), que no enseña secretos ni costes, la lista de
 * puesta en marcha que se vacía sola, el resumen diario (una vez al día, se
 * puede apagar, no sale si no hay nada), las alertas que abre y cierra sola y
 * los avisos de negocio que cierra cuando su asunto ya está atendido.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ enviados: [] as { cfg: Record<string, unknown>; msg: Record<string, unknown> }[], fallar: null as string | null, incierto: false }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (cfg: Record<string, unknown>, msg: Record<string, unknown>) => {
      if (smtp.fallar) throw new real.MailError(smtp.fallar, smtp.incierto);
      smtp.enviados.push({ cfg, msg });
    },
  };
});

import { setGeminiApiKey, setGlobalBillingMode } from '../src/aigateway';
import { guardarTopeTotal } from '../src/topeia';
import { buildApp } from '../src/app';
import { auditSystem } from '../src/audit';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { closeDb, createProject, createService, createUser, createWorkspaceRow, getSetting, initDb, insertAlert, insertApiToken, insertPortalKey, listAlerts, negocioAll, negocioGet, negocioRun, resolveAlert, setSetting, updateWorkspaceAi } from '../src/db';
import { fijarLectorDiscoParaPruebas, listarPendientes } from '../src/pendientes';
import { generatePortalKey } from '../src/portalauth';
import { createQuote } from '../src/quotes';
import { createRequest } from '../src/requests';
import { cerrarAvisosAtendidos, enviarResumenDiario, pendientesTick, saveAjustesResumen, sincronizarAlertas } from '../src/resumendiario';
import type { UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const HORA = 3_600_000;
const DIA = 86_400_000;
const IBAN = 'ES7620770024003102575766';
const CLAVE_SMTP = 'clave-smtp-que-no-debe-salir';
const CLAVE_GEMINI = 'AIzaSy-clave-gemini-que-no-debe-salir';

let app: FastifyInstance;
let admin: Record<string, string>;
let dueno: Record<string, string>;
let ws: WorkspaceRow;
let clavePortal = '';
/** Disco del servidor que ven las pruebas: no puede depender de la máquina que las pasa. */
let disco = { total: 100, free: 90 };

function bearerFor(user: UserRow): Record<string, string> {
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: user.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${secret}` };
}

async function call(method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) {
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
  return { status: r.statusCode, json, texto: r.body };
}

const bandeja = async (qs = ''): Promise<Json> => {
  const r = await call('GET', `/api/pendientes${qs}`, admin);
  expect(r.status).toBe(200);
  return r.json;
};
const ids = (b: Json): string[] => b.pendientes.map((p: Json) => p.id);
const el = (b: Json, id: string): Json => b.pendientes.find((p: Json) => p.id === id);
const deTipo = (b: Json, tipo: string): Json[] => b.pendientes.filter((p: Json) => p.tipo === tipo);

/** Lo que sale por los canales de alertas (Discord), sin tocar la red. */
const canal: { url: string; cuerpo: string }[] = [];
/** Correos del resumen diario; las solicitudes mandan los suyos aparte y a destiempo. */
const resumenes = () => smtp.enviados.filter((e) => String(e.msg.subject).startsWith('Resumen diario'));
/** Avisos inmediatos de «Pendiente» (ni resúmenes ni los de solicitudes nuevas). */
const avisos = () => smtp.enviados.filter((e) => !/^Resumen diario|olicitud/.test(String(e.msg.subject)));

let n = 0;
const uid = (p: string): string => `${p}_prueba_${++n}`;

function factura(o: { status: string; total: number; ws?: string; issuedAt?: number; dueAt?: number; paidAt?: number; notified?: number; origin?: string; periodEnd?: number; number?: string }): string {
  const id = uid('inv');
  const t = Date.now();
  negocioRun(
    `INSERT INTO workspace_invoices (id, workspace_id, period_start, period_end, status, currency, total_cents, number, issued_at, due_at, paid_at, transfer_notified_at, origin, created_at)
     VALUES (?, ?, ?, ?, ?, 'EUR', ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    o.ws ?? ws.id,
    t - 30 * DIA,
    o.periodEnd ?? t - DIA,
    o.status,
    o.total,
    o.number ?? null,
    o.issuedAt ?? null,
    o.dueAt ?? null,
    o.paidAt ?? null,
    o.notified ?? null,
    o.origin ?? 'manual',
    t - 2 * DIA,
  );
  return id;
}

function correo(status: 'sent' | 'failed', ts: number, error: string | null = null, asunto = 'Tu presupuesto', tipo = 'quote'): void {
  negocioRun(
    "INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status, error) VALUES (?, ?, NULL, ?, 'cliente@cliente.test', ?, 'smtp', ?, ?)",
    uid('mail'),
    ts,
    tipo,
    asunto,
    status,
    error,
  );
}

function trabajo(status: 'pending' | 'failed', creado: number, error: string | null = null): string {
  const id = uid('pjob');
  negocioRun(
    'INSERT INTO provision_jobs (id, workspace_id, quote_id, line_id, kind, payload, status, attempts, last_error, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?, 2, ?, ?, ?)',
    id,
    ws.id,
    id,
    'mail',
    JSON.stringify({ provision: { kind: 'mail', mailPlanId: 'pln_2' }, qty: 1, label: 'Correo profesional' }),
    status,
    error,
    creado,
    creado,
  );
  return id;
}

/** Deja la base sin nada pendiente (la configuración se queda como esté). */
function limpiar(): void {
  for (const tabla of ['quotes', 'requests', 'provision_jobs', 'workspace_invoices', 'mail_log', 'alerts', 'ai_usage_hourly']) negocioRun(`DELETE FROM ${tabla}`);
  negocioRun("DELETE FROM servers WHERE id <> 'srv_local'");
  negocioRun("DELETE FROM audit_log WHERE action = 'billing_cycle_error'");
  negocioRun('UPDATE workspaces SET dunning_stage = 0, ai_enabled = 0, ai_budget_cents_month = NULL');
  setSetting('pendientes.omitidos', null);
  disco = { total: 100, free: 90 };
}

/** Espera a que el registro de correo deje de crecer (envíos en segundo plano). */
async function correoAsentado(): Promise<void> {
  const cuantos = (): number => negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM mail_log')?.n ?? 0;
  let antes = -1;
  let quietos = 0;
  for (let i = 0; i < 100 && quietos < 5; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const ahora = cuantos();
    quietos = ahora === antes ? quietos + 1 : 0;
    antes = ahora;
  }
}

/** Todo lo que hace falta para que la puesta en marcha quede completa. */
function completarPuestaEnMarcha(): void {
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', address: 'Calle Mayor 1, Madrid', email: 'propietario@nubimio.test', iban: IBAN });
  setSmtpSettings({ host: 'smtp.test', from: 'avisos@nubimio.test', user: 'avisos', pass: CLAVE_SMTP });
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio', selfService: { mail: true } });
  setSetting('portal.skywayUrl', 'https://panel.nubimio.test');
}

beforeAll(async () => {
  initDb();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
      canal.push({ url: String(url), cuerpo: String(init.body ?? '') });
      return new Response('', { status: 204 });
    }),
  );
  fijarLectorDiscoParaPruebas(async () => disco);
  admin = bearerFor(createUser('admin@test.local', hashPassword('secreto123'), 'admin'));
  ws = createWorkspaceRow('Cuenta A', { billing_email: 'a@cuenta-a.test' });
  dueno = bearerFor(createUser('dueno@cuenta-a.test', hashPassword('secreto123'), 'owner', ws.id));
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  fijarLectorDiscoParaPruebas(null);
  vi.unstubAllGlobals();
  await app.close();
  closeDb();
});

beforeEach(() => {
  smtp.enviados.length = 0;
  smtp.fallar = null;
  smtp.incierto = false;
  canal.length = 0;
});

describe('permisos', () => {
  it('sin sesión responde 401 y a quien no es administrador, 403', async () => {
    const rutas: ['GET' | 'POST' | 'PUT', string, unknown?][] = [
      ['GET', '/api/pendientes'],
      ['POST', '/api/pendientes/omitir', { id: 'config:iban', omitido: true }],
      ['GET', '/api/pendientes/resumen'],
      ['PUT', '/api/pendientes/resumen', { activado: false }],
      ['POST', '/api/pendientes/resumen/enviar', {}],
    ];
    for (const [metodo, url, cuerpo] of rutas) {
      expect((await call(metodo, url, {}, cuerpo)).status, `${metodo} ${url} sin sesión`).toBe(401);
      const r = await call(metodo, url, dueno, cuerpo);
      expect(r.status, `${metodo} ${url} como propietario`).toBe(403);
      expect(r.texto).not.toContain('pendientes"');
    }
    // El 403 no ha cambiado nada: el resumen sigue activado.
    expect((await call('GET', '/api/pendientes/resumen', admin)).json.resumen).toMatchObject({ activado: true, hora: 8 });
  });
});

describe('puesta en marcha', () => {
  it('una instalación nueva solo tiene pasos de configuración, todos informativos y con enlace', async () => {
    const b = await bandeja();
    expect(b.totales).toMatchObject({ urgente: 0, atencion: 0 });
    expect(b.totales.info).toBe(b.pendientes.length);
    expect(b.totales.total).toBe(b.pendientes.length);
    expect(ids(b)).toEqual(expect.arrayContaining(['config:fiscal', 'config:iban', 'config:correo', 'config:aviso_correo', 'config:panel_url', 'config:portal_url', 'config:portal_clave', 'config:catalogo', 'config:mailway', 'config:canales']));
    for (const p of b.pendientes) {
      expect(p.grupo).toBe('puesta_en_marcha');
      expect(p.gravedad).toBe('info');
      expect(p.enlace).toMatch(/^\/[a-z]/);
      expect(p.accion.length).toBeGreaterThan(3);
      expect(p.titulo.length).toBeGreaterThan(5);
      expect(p.detalle.length).toBeGreaterThan(10);
    }
    // Lo imprescindible va primero y no se puede omitir.
    expect(b.pendientes[0].id).toBe('config:fiscal');
    expect(b.pendientes[1].id).toBe('config:correo');
    // Después, lo que falta por configurar; al final, lo que solo ahorra trabajo.
    const pesos = b.pendientes.map((p: Json) => (!p.omitible ? 0 : p.tipo === 'configuracion' ? 1 : 2));
    expect(pesos).toEqual([...pesos].sort((x: number, y: number) => x - y));
    expect(el(b, 'config:fiscal').omitible).toBe(false);
    expect(el(b, 'config:correo').omitible).toBe(false);
    expect(el(b, 'config:mailway').omitible).toBe(true);
  });

  it('cada paso desaparece solo al completarlo', async () => {
    completarPuestaEnMarcha();
    let b = await bandeja();
    for (const hecho of ['config:fiscal', 'config:iban', 'config:correo', 'config:aviso_correo', 'config:panel_url', 'config:portal_url', 'config:autoservicio']) {
      expect(ids(b), hecho).not.toContain(hecho);
    }
    expect(ids(b)).toContain('config:portal_clave');
    clavePortal = generatePortalKey();
    insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(clavePortal), prefix: clavePortal.slice(0, 12), created_by: null });
    setSetting('alertDiscordUrl', 'https://discord.test/api/webhooks/1/secreto-del-canal');
    b = await bandeja();
    expect(ids(b)).not.toContain('config:portal_clave');
    expect(ids(b)).not.toContain('config:canales');

    // El catálogo: sin productos pide crearlos; con un plan que no activa nada, lo dice.
    expect(ids(b)).toContain('config:catalogo');
    const prod = await call('POST', '/api/products', admin, { name: 'Alojamiento Pro', category: 'hosting', billingModel: 'subscription', interval: 'monthly', priceCents: 2900 });
    expect(prod.status, JSON.stringify(prod.json)).toBe(201);
    b = await bandeja();
    expect(ids(b)).not.toContain('config:catalogo');
    expect(el(b, 'config:catalogo_activacion')).toMatchObject({ tipo: 'automatizacion', enlace: '/catalog' });
    expect(el(b, 'config:catalogo_activacion').detalle).toContain('Alojamiento Pro');
    const cambio = await call('POST', '/api/products', admin, { name: 'Recursos extra', category: 'hosting', billingModel: 'subscription', interval: 'monthly', priceCents: 500, provision: { kind: 'resources', cpuCores: 1 } });
    expect(cambio.status, JSON.stringify(cambio.json)).toBe(201);
    negocioRun("UPDATE catalog_products SET provision = ? WHERE name = 'Alojamiento Pro'", JSON.stringify({ kind: 'resources', memoryMb: 1024 }));
    // El asistente con IA no tiene nada que activar desde el catálogo: no se pide.
    const asistente = await call('POST', '/api/products', admin, { name: 'Asistente con IA, cuota', category: 'ia', billingModel: 'subscription', interval: 'monthly', priceCents: 3900 });
    expect(asistente.status, JSON.stringify(asistente.json)).toBe(201);
    expect(ids(await bandeja())).not.toContain('config:catalogo_activacion');

    // Las recomendaciones de automatización siguen la misma regla.
    expect(ids(b)).toEqual(expect.arrayContaining(['config:auto_emitir', 'config:auto_factura_presupuesto', 'config:auto_ampliaciones']));
    setSetting('billing.autoIssue', '1');
    b = await bandeja();
    expect(ids(b)).not.toContain('config:auto_emitir');
    expect(ids(b)).toContain('config:auto_enviar_factura');
    setSetting('billing.emailOnIssue', '1');
    expect(ids(await bandeja())).not.toContain('config:auto_enviar_factura');
    // Y el aviso de impago al cliente, que lleva a su sección de Contabilidad.
    b = await bandeja();
    expect(el(b, 'config:auto_aviso_impago')).toMatchObject({ tipo: 'automatizacion', enlace: '/accounting?tab=ajustes#impago' });
    setSetting('billing.emailOnOverdue', '1');
    expect(ids(await bandeja())).not.toContain('config:auto_aviso_impago');
    setSetting('billing.emailOnOverdue', '0');
  });

  it('un paso que no aplica se omite y se recupera; lo imprescindible, no', async () => {
    expect(ids(await bandeja())).toContain('config:mailway');
    let r = await call('POST', '/api/pendientes/omitir', admin, { id: 'config:mailway', omitido: true });
    expect(r.status).toBe(200);
    let b = await bandeja();
    expect(ids(b)).not.toContain('config:mailway');
    expect(b.omitidos).toBe(1);
    // Lo omitido no cuenta en los totales, pero se puede volver a ver.
    const conOmitidos = await bandeja('?omitidos=1');
    expect(el(conOmitidos, 'config:mailway')).toMatchObject({ omitido: true });
    expect(conOmitidos.totales).toEqual(b.totales);

    r = await call('POST', '/api/pendientes/omitir', admin, { id: 'config:mailway', omitido: false });
    expect(r.status).toBe(200);
    b = await bandeja();
    expect(ids(b)).toContain('config:mailway');
    expect(b.omitidos).toBe(0);

    // Ni lo que no existe ni lo que no es omitible; y el cuerpo se valida.
    setSmtpSettings({ host: '', from: '' });
    expect(ids(await bandeja())).toContain('config:correo');
    expect((await call('POST', '/api/pendientes/omitir', admin, { id: 'config:correo', omitido: true })).status).toBe(409);
    expect((await call('POST', '/api/pendientes/omitir', admin, { id: 'no:existe', omitido: true })).status).toBe(409);
    expect((await call('POST', '/api/pendientes/omitir', admin, { id: 'config:mailway' })).status).toBe(400);
    expect(ids(await bandeja())).toContain('config:correo');
    completarPuestaEnMarcha();
  });
});

describe('elementos de la bandeja', () => {
  beforeEach(() => limpiar());

  it('solicitudes nuevas y ampliaciones del Área de clientes', async () => {
    const nueva = createRequest({ kind: 'quote', source: 'web_form', name: 'Marta Ruiz', company: 'Ruiz Asesores', email: 'marta@ruiz.test', subject: 'Web nueva', message: 'Quiero una web.' });
    const ampliacion = createRequest({ kind: 'change', source: 'portal', name: 'Dueño', email: 'dueno@cuenta-a.test', subject: 'Más buzones', message: 'Necesito 5 buzones más.', workspaceId: ws.id });
    let b = await bandeja();
    expect(el(b, `solicitud:${nueva.id}`)).toMatchObject({ tipo: 'solicitud_nueva', grupo: 'ventas', gravedad: 'atencion', enlace: `/requests?id=${nueva.id}`, cuenta: null });
    expect(el(b, `solicitud:${nueva.id}`).titulo).toContain('Ruiz Asesores');
    expect(el(b, `solicitud:${ampliacion.id}`)).toMatchObject({ tipo: 'ampliacion', gravedad: 'atencion', cuenta: { id: ws.id, nombre: 'Cuenta A' } });
    expect(b.totales.atencion).toBe(2);

    // Doce horas sin contestar: urgente, con tiempo para cumplir las 24 que promete la web.
    negocioRun('UPDATE requests SET created_at = ? WHERE id = ?', Date.now() - 11 * HORA, nueva.id);
    expect(el(await bandeja(), `solicitud:${nueva.id}`).gravedad).toBe('atencion');
    negocioRun('UPDATE requests SET created_at = ? WHERE id = ?', Date.now() - 13 * HORA, nueva.id);
    b = await bandeja();
    expect(el(b, `solicitud:${nueva.id}`).gravedad).toBe('urgente');
    expect(b.pendientes[0].id).toBe(`solicitud:${nueva.id}`);

    // Atendida, deja de estar pendiente.
    negocioRun("UPDATE requests SET status = 'in_progress' WHERE id = ?", nueva.id);
    expect(ids(await bandeja())).not.toContain(`solicitud:${nueva.id}`);
  });

  it('presupuestos: cambios pedidos, a punto de caducar y borradores olvidados', async () => {
    const base = { customerName: 'Cliente SL', title: 'Servicios', email: 'cliente@cliente.test', lines: [{ label: 'Diseño web', qty: 1, unitCents: 100_000 }] };
    const ahora = Date.now();
    const cambios = createQuote(base, 'pruebas');
    negocioRun("UPDATE quotes SET status = 'changes_requested', updated_at = ? WHERE id = ?", ahora - DIA, cambios.id);
    const caduca = createQuote(base, 'pruebas');
    negocioRun("UPDATE quotes SET status = 'sent', sent_at = ?, valid_until = ? WHERE id = ?", ahora - 10 * DIA, ahora + 2 * DIA - HORA, caduca.id);
    const lejos = createQuote(base, 'pruebas');
    negocioRun("UPDATE quotes SET status = 'sent', sent_at = ?, valid_until = ? WHERE id = ?", ahora - DIA, ahora + 20 * DIA, lejos.id);
    const borrador = createQuote(base, 'pruebas');
    negocioRun('UPDATE quotes SET updated_at = ? WHERE id = ?', ahora - 5 * DIA, borrador.id);
    const reciente = createQuote(base, 'pruebas');

    const b = await bandeja();
    expect(el(b, `presupuesto:${cambios.id}:cambios`)).toMatchObject({ tipo: 'presupuesto_cambios', gravedad: 'atencion', enlace: `/quotes/${cambios.id}` });
    expect(el(b, `presupuesto:${caduca.id}:caduca`)).toMatchObject({ tipo: 'presupuesto_caduca', gravedad: 'atencion' });
    expect(el(b, `presupuesto:${caduca.id}:caduca`).titulo).toContain('Caduca en 2 días');
    expect(el(b, `presupuesto:${caduca.id}:caduca`).detalle).toContain('todavía no ha abierto el presupuesto');
    expect(el(b, `presupuesto:${borrador.id}:borrador`)).toMatchObject({ tipo: 'presupuesto_borrador', gravedad: 'info' });
    // Ni el enviado con margen ni el borrador de hoy son algo pendiente.
    expect(ids(b).filter((i) => i.includes(lejos.id) || i.includes(reciente.id))).toEqual([]);
  });

  it('presupuesto aceptado: sin cobrar, con la transferencia avisada, cobrado y con los servicios sin iniciar', async () => {
    let r = await call('POST', '/api/quotes', admin, {
      customerName: 'Cliente Nuevo SL',
      title: 'Web y alojamiento',
      email: 'nuevo@cliente.test',
      taxId: 'B12345674',
      address: 'Calle Mayor 1, Madrid',
      recurringStart: 'manual',
      lines: [
        { label: 'Diseño web', qty: 1, unitCents: 100_000 },
        { label: 'Alojamiento', qty: 1, unitCents: 2900, period: 'monthly' },
      ],
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const id = r.json.quote.id as string;
    r = await call('POST', `/api/quotes/${id}/send`, admin, { sendEmail: false });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    // Enviado y sin aceptar todavía no es un cobro.
    expect(deTipo(await bandeja(), 'cobro')).toEqual([]);
    r = await call('POST', `/api/quotes/${id}/accept`, admin, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const cuenta = r.json.quote.workspaceId as string;

    let b = await bandeja();
    const cobro = el(b, `cobro:${id}`);
    expect(cobro).toMatchObject({ tipo: 'cobro', grupo: 'cobros', gravedad: 'atencion', enlace: `/quotes/${id}`, cuenta: { id: cuenta } });
    // 1.000 € + 21 % de IVA: el importe del pago al aceptar, no el de las cuotas.
    expect(cobro.detalle).toContain('1.210,00');
    expect(cobro.detalle).toContain('Su factura sigue en borrador');
    expect(el(b, `servicios:${id}`)).toMatchObject({ tipo: 'servicios_sin_iniciar', grupo: 'servicios', gravedad: 'atencion' });
    // El borrador de esa factura no se cuenta otra vez como «por emitir».
    expect(deTipo(b, 'facturas_borrador')).toEqual([]);

    // Una semana sin cobrar: urgente.
    negocioRun('UPDATE quotes SET accepted_at = ? WHERE id = ?', Date.now() - 8 * DIA, id);
    expect(el(await bandeja(), `cobro:${id}`).gravedad).toBe('urgente');

    // El cliente avisa de la transferencia: lo primero de la lista.
    negocioRun('UPDATE quotes SET accepted_at = ?, transfer_notified_at = ? WHERE id = ?', Date.now() - DIA, Date.now() - HORA, id);
    b = await bandeja();
    expect(b.pendientes[0]).toMatchObject({ id: `cobro:${id}`, tipo: 'cobro_avisado', gravedad: 'urgente', accion: 'Registrar el cobro' });
    expect(b.pendientes[0].detalle).toContain('Comprueba el banco y registra el cobro');

    // Registrado el cobro, desaparece; el borrador de la factura pasa a «por emitir».
    r = await call('POST', `/api/quotes/${id}/paid`, admin, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    b = await bandeja();
    expect(ids(b)).not.toContain(`cobro:${id}`);
    expect(el(b, `borradores:${cuenta}`)).toMatchObject({ tipo: 'facturas_borrador', enlace: `/workspaces/${cuenta}?tab=facturacion` });
    expect(el(b, `servicios:${id}`).detalle).toContain('está cobrado');

    // Iniciados los servicios, tampoco queda eso.
    r = await call('POST', `/api/quotes/${id}/activate-recurring`, admin, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(ids(await bandeja())).not.toContain(`servicios:${id}`);
  });

  it('«al cobrar» (el modo por defecto): avisa de que los servicios esperan al cobro y, cobrado, no queda nada', async () => {
    let r = await call('POST', '/api/quotes', admin, {
      customerName: 'Al Cobrar SL',
      title: 'Web y alojamiento',
      email: 'alcobrar@cliente.test',
      taxId: 'B87654323',
      address: 'Calle Mayor 2, Madrid',
      lines: [
        { label: 'Diseño web', qty: 1, unitCents: 50_000 },
        { label: 'Alojamiento', qty: 1, unitCents: 2900, period: 'monthly' },
      ],
    });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const id = r.json.quote.id as string;
    expect(r.json.quote.recurringStart).toBe('on_payment');
    r = await call('POST', `/api/quotes/${id}/send`, admin, { sendEmail: false });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    r = await call('POST', `/api/quotes/${id}/accept`, admin, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);

    let b = await bandeja();
    expect(el(b, `cobro:${id}`).detalle).toContain('Los servicios y las cuotas se inician al registrar el cobro');
    // Mientras se espera el cobro no es «servicios sin iniciar»: nadie tiene que iniciarlos a mano.
    expect(ids(b)).not.toContain(`servicios:${id}`);

    // Al registrar el cobro se inician solos: ni cobro ni servicios pendientes.
    r = await call('POST', `/api/quotes/${id}/paid`, admin, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    b = await bandeja();
    expect(ids(b)).not.toContain(`cobro:${id}`);
    expect(ids(b)).not.toContain(`servicios:${id}`);
    // El inicio «al cobrar» avisa al cliente en segundo plano: se espera a que
    // ese correo quede anotado para que no caiga en el registro de otra prueba.
    await correoAsentado();
  });

  it('un presupuesto solo de cuotas, ya iniciado, no deja nada pendiente', async () => {
    const q = createQuote({ customerName: 'Cliente SL', title: 'Alojamiento', workspaceId: ws.id, lines: [{ label: 'Alojamiento', qty: 1, unitCents: 2900, period: 'monthly' }] }, 'pruebas');
    negocioRun("UPDATE quotes SET status = 'accepted', accepted_at = ?, recurring_activated_at = ? WHERE id = ?", Date.now() - 20 * DIA, Date.now() - 20 * DIA, q.id);
    const b = await bandeja();
    expect(ids(b).filter((i) => i.includes(q.id))).toEqual([]);
  });

  it('un traslado de dominio pagado se avisa hasta que el dominio está en la cuenta', async () => {
    const quote = (unitCents: number, ext: string) => createQuote({ customerName: 'Cliente SL', title: 'Traslado', workspaceId: ws.id, lines: [{ label: `Traslado del dominio .${ext}`, qty: 1, unitCents, period: 'once' }] }, 'pruebas');
    const aceptar = (id: string, pagado: number | null) => negocioRun("UPDATE quotes SET status = 'accepted', accepted_at = ?, paid_at = ? WHERE id = ?", Date.now() - DIA, pagado, id);
    const com = quote(2000, 'com');
    aceptar(com.id, null);
    // Sin pagar, solo se reclama el cobro.
    expect(ids(await bandeja())).not.toContain(`traslado:${com.id}`);
    aceptar(com.id, Date.now() - HORA);
    // Un .es no se paga hasta que caduque: basta con que esté aceptado.
    const es = quote(0, 'es');
    aceptar(es.id, null);
    const b = await bandeja();
    expect(el(b, `traslado:${com.id}`)).toMatchObject({ tipo: 'traslado_dominio', grupo: 'servicios', omitible: true, cuenta: { id: ws.id } });
    expect(el(b, `traslado:${com.id}`).detalle).toContain('Pagado');
    expect(el(b, `traslado:${es.id}`).detalle).toContain('Aceptado');
    // Cada dominio añadido resuelve su traslado, no los demás.
    const incorporar = (dominio: string) =>
      negocioRun(
        "INSERT INTO registros_dominio (id, dominio, workspace_id, registrador, estado, moneda, expira_at, created_at, updated_at) VALUES (?, ?, ?, 'cloudflare', 'hecho', 'EUR', ?, ?, ?)",
        `reg_${dominio}`, dominio, ws.id, Date.now() + 400 * DIA, Date.now(), Date.now(),
      );
    const traslados = async () => ids(await bandeja()).filter((i) => i.startsWith('traslado:'));
    incorporar('trasladado.com');
    expect(await traslados()).toEqual([`traslado:${es.id}`]);
    incorporar('trasladado.es');
    expect(await traslados()).toEqual([]);
  });

  it('activaciones fallidas y atascadas', async () => {
    const fallida = trabajo('failed', Date.now() - 2 * HORA, 'Mailway ha rechazado el plan de correo.');
    const atascada = trabajo('pending', Date.now() - 2 * HORA, 'Mailway no responde.');
    const enCurso = trabajo('pending', Date.now() - 60_000);
    const b = await bandeja();
    expect(el(b, `activacion:${fallida}`)).toMatchObject({ tipo: 'activacion_fallida', grupo: 'servicios', gravedad: 'urgente', cuenta: { id: ws.id } });
    expect(el(b, `activacion:${fallida}`).titulo).toContain('Correo profesional');
    expect(el(b, `activacion:${fallida}`).detalle).toContain('Mailway ha rechazado');
    expect(el(b, `activacion:${atascada}`)).toMatchObject({ tipo: 'activacion_pendiente', gravedad: 'atencion' });
    expect(el(b, `activacion:${atascada}`).detalle).toContain('2 intentos');
    // Un trabajo recién encolado está en curso, no pendiente de nadie.
    expect(ids(b)).not.toContain(`activacion:${enCurso}`);
  });

  it('facturas: transferencia avisada, vencidas (con sus abonos), borradores y cuentas cortadas', async () => {
    const ahora = Date.now();
    const avisada = factura({ status: 'issued', total: 12_100, number: 'FRA-2026-0007', issuedAt: ahora - 5 * DIA, dueAt: ahora + 25 * DIA, notified: ahora - HORA });
    factura({ status: 'issued', total: 50_000, number: 'FRA-2026-0003', issuedAt: ahora - 60 * DIA, dueAt: ahora - 30 * DIA });
    factura({ status: 'issued', total: -20_000, number: 'R-2026-0001', issuedAt: ahora - 10 * DIA });
    factura({ status: 'paid', total: 99_900, number: 'FRA-2026-0001', issuedAt: ahora - 90 * DIA, dueAt: ahora - 60 * DIA, paidAt: ahora - 70 * DIA });
    factura({ status: 'draft', total: 3_509, origin: 'cycle', periodEnd: ahora - DIA });
    factura({ status: 'draft', total: 1_000, origin: 'manual' });
    // Una previsión a mitad de ciclo no es un borrador por emitir.
    factura({ status: 'draft', total: 77_700, origin: 'cycle', periodEnd: ahora + 10 * DIA });

    let b = await bandeja();
    expect(el(b, `factura:${avisada}:avisada`)).toMatchObject({ tipo: 'factura_avisada', grupo: 'cobros', gravedad: 'urgente', enlace: `/workspaces/${ws.id}?tab=facturacion` });
    expect(el(b, `factura:${avisada}:avisada`).titulo).toContain('FRA-2026-0007');
    const vencidas = el(b, `vencidas:${ws.id}`);
    expect(vencidas).toMatchObject({ tipo: 'factura_vencida', grupo: 'facturacion', gravedad: 'atencion' });
    // 500 € vencidos menos un abono de 200 €.
    expect(vencidas.detalle).toContain('1 factura vencida');
    expect(vencidas.detalle).toContain('300,00');
    const borradores = el(b, `borradores:${ws.id}`);
    expect(borradores.detalle).toContain('2 borradores por emitir');
    expect(borradores.detalle).toContain('45,09');

    // Suspendida por impago: urgente, y ya no se repite como «facturas vencidas».
    negocioRun('UPDATE workspaces SET dunning_stage = 2, last_dunning_action_at = ? WHERE id = ?', ahora - DIA, ws.id);
    b = await bandeja();
    expect(el(b, `cortada:${ws.id}`)).toMatchObject({ tipo: 'cuenta_cortada', gravedad: 'urgente' });
    expect(el(b, `cortada:${ws.id}`).titulo).toContain('Servicio suspendido por impago');
    expect(el(b, `cortada:${ws.id}`).detalle).toContain('300,00');
    expect(ids(b)).not.toContain(`vencidas:${ws.id}`);

    // Cancelada y ya pagada: hay que volver a dar de alta lo que se dio de baja.
    negocioRun("UPDATE workspace_invoices SET status = 'paid', paid_at = ? WHERE status = 'issued'", ahora);
    negocioRun('UPDATE workspaces SET dunning_stage = 3 WHERE id = ?', ws.id);
    b = await bandeja();
    expect(el(b, `cortada:${ws.id}`)).toMatchObject({ gravedad: 'atencion' });
    expect(el(b, `cortada:${ws.id}`).detalle).toContain('no se reactivan automáticamente');
    expect(ids(b)).not.toContain(`factura:${avisada}:avisada`);
  });

  it('el ciclo que no se puede facturar deja de estar solo en el registro', async () => {
    auditSystem('billing_cycle_error', `${ws.name}: [revisar] La cuenta mezcla monedas (EUR y USD).`, { type: 'workspace', id: ws.id });
    let b = await bandeja();
    expect(el(b, `ciclo:${ws.id}`)).toMatchObject({ tipo: 'ciclo_error', grupo: 'facturacion', gravedad: 'atencion', cuenta: { id: ws.id } });
    expect(el(b, `ciclo:${ws.id}`).detalle).toContain('La cuenta mezcla monedas');
    expect(el(b, `ciclo:${ws.id}`).detalle).not.toContain('[revisar]');
    // Un error de hace horas ya se resolvió (se reintenta cada 10 minutos).
    negocioRun("UPDATE audit_log SET ts = ? WHERE action = 'billing_cycle_error'", Date.now() - 3 * HORA);
    b = await bandeja();
    expect(ids(b)).not.toContain(`ciclo:${ws.id}`);
  });

  it('correos que no salen: urgente si el último falló, y se puede dar por revisado', async () => {
    const ahora = Date.now();
    correo('sent', ahora - 3 * HORA);
    correo('failed', ahora - 2 * HORA, 'Invalid login: 535 Authentication failed');
    correo('failed', ahora - 10 * DIA, 'antiguo'); // fuera de la ventana
    let b = await bandeja();
    let item = deTipo(b, 'correo_fallido')[0];
    expect(item).toMatchObject({ grupo: 'correo', gravedad: 'urgente', enlace: '/settings#correo', omitible: true, titulo: 'El correo no se está enviando' });
    expect(item.detalle).toContain('1 envío fallido');
    expect(item.detalle).toContain('Authentication failed');

    // Sale otro: el correo funciona, pero aquel no llegó.
    correo('sent', ahora - HORA, null, 'Tu factura');
    b = await bandeja();
    item = deTipo(b, 'correo_fallido')[0];
    // El número va una vez, en el título.
    expect(item).toMatchObject({
      gravedad: 'atencion',
      titulo: '1 correo sin entregar',
      detalle: 'En los últimos 7 días. El último, «Tu presupuesto» para cliente@cliente.test: Invalid login: 535 Authentication failed',
    });

    // Revisado: desaparece hasta el siguiente fallo.
    expect((await call('POST', '/api/pendientes/omitir', admin, { id: item.id, omitido: true })).status).toBe(200);
    expect(deTipo(await bandeja(), 'correo_fallido')).toEqual([]);
    correo('failed', ahora - 90_000, "Can't send mail - all recipients were rejected: 550 5.1.1 Mailbox does not exist.");
    expect(deTipo(await bandeja(), 'correo_fallido')[0].detalle).toMatch(/ para cliente@cliente\.test: la dirección de destino no existe\.$/);
    correo('failed', ahora - 60_000, 'Connection timeout');
    item = deTipo(await bandeja(), 'correo_fallido')[0];
    expect(item).toMatchObject({ gravedad: 'urgente', omitido: false });
    expect(item.detalle).toContain('3 envíos fallidos');

    // Enviado otra vez, ya lo tienen.
    correo('sent', ahora - 30_000);
    expect(deTipo(await bandeja(), 'correo_fallido')).toEqual([]);
  });

  it('los avisos internos que salen después, varios en uno, no son correos sin entregar', async () => {
    const hace = (minutos: number) => Date.now() - minutos * 60_000;
    for (const minutos of [60, 50, 40]) correo('failed', hace(minutos), 'Connection timeout', 'No se pueden leer los documentos legales de la web', 'admin_notice');
    expect(deTipo(await bandeja(), 'correo_fallido')[0]).toMatchObject({ gravedad: 'urgente' });
    correo('sent', hace(30), null, '3 avisos que no se pudieron enviar', 'admin_notice');
    expect(deTipo(await bandeja(), 'correo_fallido')).toEqual([]);

    // Uno de un cliente que falla no se da por entregado porque salga un aviso interno.
    correo('failed', hace(20), 'Connection timeout');
    correo('sent', hace(15), null, 'Resumen diario', 'admin_notice');
    expect(deTipo(await bandeja(), 'correo_fallido')[0]).toMatchObject({ gravedad: 'atencion', titulo: '1 correo sin entregar' });

    // Dados por revisados los dos, que salga el aviso no devuelve el otro a la lista.
    correo('failed', hace(10), 'Connection timeout', 'Resumen diario', 'admin_notice');
    const item = deTipo(await bandeja(), 'correo_fallido')[0];
    expect(item.detalle).toContain('2 envíos fallidos');
    await call('POST', '/api/pendientes/omitir', admin, { id: item.id, omitido: true });
    correo('sent', hace(5), null, 'Resumen diario', 'admin_notice');
    expect(deTipo(await bandeja(), 'correo_fallido')).toEqual([]);
    expect(deTipo(await bandeja('?omitidos=1'), 'correo_fallido')).toMatchObject([{ omitido: true, titulo: '1 correo sin entregar' }]);
  });

  it('IA: cerca del tope, en el tope, sin tope y modelos sin precio, siempre a precio de venta', async () => {
    const hora = Math.floor(Date.now() / HORA);
    const uso = (saleMicros: number, costMicros: number): void => {
      negocioRun('DELETE FROM ai_usage_hourly');
      negocioRun(
        "INSERT INTO ai_usage_hourly (workspace_id, hour, provider, model, key_id, billing, currency, requests, sale_micros, cost_micros) VALUES (?, ?, 'gemini', 'gemini-3-pro', 'k1', 'cost_plus', 'EUR', 10, ?, ?)",
        ws.id,
        hora,
        saleMicros,
        costMicros,
      );
    };
    const otra = createWorkspaceRow('Cuenta sin tope');
    updateWorkspaceAi(ws.id, { ai_enabled: 1, ai_budget_cents_month: 10_000 });
    updateWorkspaceAi(otra.id, { ai_enabled: 1 });

    // 50 € de 100 €: nada que avisar. La otra cuenta no tiene tope.
    uso(5_000 * 1e6, 1_234 * 1e6);
    let b = await bandeja();
    expect(deTipo(b, 'ia_tope')).toEqual([]);
    expect(el(b, 'ia:sin_tope')).toMatchObject({ tipo: 'ia_sin_tope', gravedad: 'info', omitible: true, cuenta: { id: otra.id } });

    // 90 € de 100 €: atención. Sale la venta, nunca el coste.
    uso(9_000 * 1e6, 1_234 * 1e6);
    b = await bandeja();
    expect(el(b, `ia:tope:${ws.id}`)).toMatchObject({ tipo: 'ia_tope', grupo: 'ia', gravedad: 'atencion', enlace: `/workspaces/${ws.id}?tab=facturacion` });
    expect(el(b, `ia:tope:${ws.id}`).titulo).toContain('90 %');
    expect(el(b, `ia:tope:${ws.id}`).detalle).toContain('90,00');
    expect(JSON.stringify(b)).not.toContain('12,34');
    expect(deTipo(b, 'ia_tope_total')).toEqual([]);

    // Tope total del operador: primero el aviso y, al alcanzarlo, urgente. Nunca el importe.
    guardarTopeTotal(1_500);
    expect(el(await bandeja(), 'ia:tope_total')).toMatchObject({ gravedad: 'atencion', titulo: 'IA al 82 % del tope total' });
    guardarTopeTotal(1_234);
    expect(el(await bandeja(), 'ia:tope_total')).toMatchObject({ gravedad: 'urgente' });
    expect(JSON.stringify(await bandeja())).not.toContain('12,34');
    guardarTopeTotal(5_000);

    // 100 €: el servicio del cliente está parado.
    uso(10_000 * 1e6, 1_234 * 1e6);
    b = await bandeja();
    expect(el(b, `ia:tope:${ws.id}`)).toMatchObject({ gravedad: 'urgente' });
    expect(el(b, `ia:tope:${ws.id}`).titulo).toContain('Tope de IA alcanzado');

    // Modelos sin precio: solo importan si hay clave y se cobra por coste más margen.
    expect(deTipo(b, 'ia_modelo_sin_precio')).toEqual([]);
    setGeminiApiKey(CLAVE_GEMINI);
    setGlobalBillingMode('cost_plus');
    setSetting('ai.allowedModels', JSON.stringify(['gemini-3-pro', 'gemini-3.6-flash']));
    negocioRun("INSERT INTO ai_model_prices (model, cost_micros_in, cost_micros_cache, cost_micros_out, updated_at) VALUES ('gemini-3-pro', 100, 10, 400, ?)", Date.now());
    b = await bandeja();
    expect(el(b, 'ia:modelos_sin_precio')).toMatchObject({ tipo: 'ia_modelo_sin_precio', gravedad: 'atencion', titulo: '1 modelo de IA sin precio' });
    expect(el(b, 'ia:modelos_sin_precio').detalle).toContain('gemini-3.6-flash');
    expect(el(b, 'ia:modelos_sin_precio').detalle).not.toContain('gemini-3-pro');
    setGlobalBillingMode('catalog');
    negocioRun('DELETE FROM workspaces WHERE id = ?', otra.id);
  });

  it('plataforma: servidores caídos, disco y alertas abiertas', async () => {
    negocioRun(
      "INSERT INTO servers (id, name, kind, base_url, is_local, status, last_error, last_ok_at, stats, created_at) VALUES ('srv_caido', 'Madrid 2', 'skyway', 'https://madrid2.test', 0, 'down', 'Tiempo de espera agotado', ?, ?, ?)",
      Date.now() - 2 * DIA,
      JSON.stringify({ diskTotalMb: 100_000, diskFreeMb: 3_000 }),
      Date.now(),
    );
    insertAlert({ severity: 'critical', type: 'backup_failed', title: 'La copia de «tienda-db» ha fallado', message: 'pg_dump: sin espacio' });
    insertAlert({ severity: 'warning', type: 'system_backup_failed', title: 'La copia del sistema ha fallado', message: 'disco lleno' });
    // Ni lo informativo ni lo que ya sale por sus datos se repite aquí.
    insertAlert({ severity: 'info', type: 'invoice_auto_issued', title: 'Factura emitida', message: 'FRA-1', workspace_id: ws.id });
    insertAlert({ severity: 'warning', type: 'ws_invoice_overdue', title: 'Factura vencida', message: 'FRA-2', workspace_id: ws.id });
    insertAlert({ severity: 'critical', type: 'server_down', title: 'Servidor sin respuesta', message: 'Madrid 2' });
    disco = { total: 1000, free: 110 };

    let b = await bandeja();
    expect(el(b, 'servidor:srv_caido')).toMatchObject({ tipo: 'servidor_caido', grupo: 'plataforma', gravedad: 'urgente', enlace: '/network' });
    expect(el(b, 'servidor:srv_caido').detalle).toContain('Tiempo de espera agotado');
    expect(el(b, 'disco:srv_caido')).toMatchObject({ tipo: 'disco', gravedad: 'urgente', titulo: 'Disco al 97 %: Madrid 2' });
    expect(el(b, 'disco:srv_local')).toMatchObject({ tipo: 'disco', gravedad: 'atencion', titulo: 'Disco al 89 %: este servidor', enlace: '/monitor' });
    expect(el(b, 'alertas:copias')).toMatchObject({ tipo: 'alertas_abiertas', gravedad: 'urgente', enlace: '/alerts', titulo: '2 copias de seguridad fallidas' });
    expect(deTipo(b, 'alertas_abiertas')).toHaveLength(1);

    disco = { total: 1000, free: 30 };
    b = await bandeja();
    expect(el(b, 'disco:srv_local')).toMatchObject({ gravedad: 'urgente' });
    disco = { total: 1000, free: 500 };
    expect(ids(await bandeja())).not.toContain('disco:srv_local');
  });

  it('cada alerta va en su fila, con el enlace al sitio donde se arregla', async () => {
    limpiar();
    const proyecto = createProject('Tienda', 'tienda');
    const servicio = createService(proyecto.id, 'web', 'web', 'image', {} as never);
    insertAlert({ severity: 'critical', type: 'service_down', project_id: proyecto.id, service_id: servicio.id, title: 'web se ha detenido', message: 'Código de salida 1' });
    insertAlert({ severity: 'warning', type: 'dondominio_saldo', title: 'Queda poco saldo en Dondominio', message: 'Quedan 4 €.' });
    insertAlert({ severity: 'warning', type: 'ia_interna', title: 'La IA interna está detenida', message: 'Anthropic ha rechazado la clave.' });
    insertAlert({ severity: 'warning', type: 'conexion', dedupe_key: 'conexion:stripe', title: 'Stripe ha dejado de funcionar', message: 'La clave no es válida o no tiene permiso.' });
    insertAlert({ severity: 'warning', type: 'algo_nuevo', title: 'Aviso sin sitio propio', message: 'Detalle.' });

    const b = await bandeja();
    const fila = (titulo: string): Json => deTipo(b, 'alertas_abiertas').find((p: Json) => p.titulo === titulo);
    expect(fila('web se ha detenido')).toMatchObject({ gravedad: 'urgente', alerta: 'service_down', detalle: 'Código de salida 1', enlace: `/projects/${proyecto.id}?s=${servicio.id}&tab=logs` });
    expect(fila('Queda poco saldo en Dondominio').enlace).toBe('/settings#dominios');
    expect(fila('La IA interna está detenida').enlace).toBe('/accounting?tab=ia#ia-interna');
    expect(fila('Stripe ha dejado de funcionar').enlace).toBe('/accounting?tab=ajustes#stripe');
    expect(fila('Aviso sin sitio propio').enlace).toBe('/alerts');

    // Varios servicios caídos a la vez son un solo asunto: la lista completa está en Alertas.
    insertAlert({ severity: 'critical', type: 'crash_loop', title: 'api se reinicia sin parar', message: '5 reinicios' });
    expect(el(await bandeja(), 'alertas:servicios')).toMatchObject({ titulo: '2 servicios interrumpidos', alerta: 'service_down', detalle: 'web se ha detenido, api se reinicia sin parar', enlace: '/alerts' });
    limpiar();
  });

  it('cada elemento trae lo que promete y nada que no deba salir', async () => {
    // Un poco de todo, con secretos configurados alrededor.
    createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', email: 'marta@ruiz.test', message: 'Hola' });
    factura({ status: 'issued', total: 50_000, issuedAt: Date.now() - 60 * DIA, dueAt: Date.now() - 30 * DIA });
    trabajo('failed', Date.now() - HORA, 'fallo');
    correo('failed', Date.now() - HORA, 'fallo');
    const r = await call('GET', '/api/pendientes?omitidos=1', admin);
    expect(r.status).toBe(200);
    expect(Object.keys(r.json).sort()).toEqual(['generadoEn', 'hayMas', 'incompleta', 'omitidos', 'pendientes', 'totales']);
    expect(r.json.incompleta).toBe(false);
    expect(r.json.totales.total).toBe(r.json.totales.urgente + r.json.totales.atencion + r.json.totales.info);
    expect(r.json.pendientes.length).toBeGreaterThan(4);
    for (const p of r.json.pendientes) {
      const claves = ['accion', 'cuenta', 'desde', 'detalle', 'enlace', 'gravedad', 'grupo', 'id', 'omitible', 'omitido', 'tipo', 'titulo'];
      expect(Object.keys(p).sort()).toEqual(p.tipo === 'alertas_abiertas' ? ['alerta', ...claves].sort() : claves);
      expect(['urgente', 'atencion', 'info']).toContain(p.gravedad);
      expect(p.enlace.startsWith('/')).toBe(true);
    }
    // Ordenados: primero lo urgente, al final lo informativo.
    const orden = r.json.pendientes.map((p: Json) => ['urgente', 'atencion', 'info'].indexOf(p.gravedad));
    expect(orden).toEqual([...orden].sort((a: number, c: number) => a - c));
    // Ni el IBAN, ni las contraseñas, ni las claves, ni la URL del canal, ni costes.
    for (const secreto of [IBAN, CLAVE_SMTP, CLAVE_GEMINI, clavePortal, 'secreto-del-canal', 'cost']) {
      expect(r.texto, secreto).not.toContain(secreto);
    }
  });
});

describe('resumen diario', () => {
  const a = (dia: string, hora: number): Date => new Date(`${dia}T${String(hora).padStart(2, '0')}:30:00`);

  beforeEach(() => {
    limpiar();
    completarPuestaEnMarcha();
    saveAjustesResumen({ activado: true, hora: 8 });
    setSetting('pendientes.resumen.ultimoDia', null);
    setSetting('pendientes.resumen.intento', null);
  });

  it('se envía una vez al día, a partir de la hora elegida, con lo más urgente', async () => {
    const solicitud = createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', company: 'Ruiz Asesores', email: 'marta@ruiz.test', subject: 'Web nueva', message: 'Hola' });
    trabajo('failed', Date.now() - HORA, 'Mailway ha rechazado el plan.');

    expect(await enviarResumenDiario(a('2026-03-10', 7))).toEqual({ enviado: false, motivo: 'antes_de_hora' });
    expect(resumenes()).toHaveLength(0);

    expect(await enviarResumenDiario(a('2026-03-10', 8))).toEqual({ enviado: true, asuntos: 2 });
    expect(resumenes()).toHaveLength(1);
    const { msg } = resumenes()[0];
    expect(msg.to).toBe('propietario@nubimio.test');
    expect(msg.subject).toBe('Resumen diario: 2 asuntos pendientes, 1 urgente');
    const texto = String(msg.text);
    expect(texto).toContain('Hay 2 asuntos pendientes en el panel: 1 urgente y 1 que requiere atención.');
    expect(texto).toContain('Servicios: 1 urgente');
    expect(texto).toContain('Clientes y ventas: 1 que requiere atención');
    expect(texto).toContain('Abrir el panel: https://panel.nubimio.test');
    // Ni un nombre ni un asunto escrito por un cliente: solo cifras.
    for (const ajeno of ['Ruiz Asesores', 'Cuenta A']) expect(texto).not.toContain(ajeno);
    expect(texto).not.toContain(IBAN);
    expect(solicitud.id).toBeTruthy();

    // Las pasadas siguientes del mismo día no repiten el correo.
    expect(await enviarResumenDiario(a('2026-03-10', 9))).toEqual({ enviado: false, motivo: 'ya_enviado' });
    expect(await enviarResumenDiario(a('2026-03-10', 23))).toEqual({ enviado: false, motivo: 'ya_enviado' });
    expect(resumenes()).toHaveLength(1);
    // Al día siguiente, otra vez.
    expect(await enviarResumenDiario(a('2026-03-11', 8))).toMatchObject({ enviado: true });
    expect(resumenes()).toHaveLength(2);
    expect(negocioAll("SELECT id FROM mail_log WHERE status = 'sent' AND kind = 'admin_notice' AND subject LIKE 'Resumen diario%'")).toHaveLength(2);
  });

  it('se puede desactivar y cambiar de hora', async () => {
    createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', email: 'marta@ruiz.test', message: 'Hola' });
    let r = await call('PUT', '/api/pendientes/resumen', admin, { activado: false });
    expect(r.status).toBe(200);
    expect(r.json.resumen).toMatchObject({ activado: false, hora: 8, destino: 'propietario@nubimio.test', correoListo: true });
    expect(await enviarResumenDiario(a('2026-03-12', 12))).toEqual({ enviado: false, motivo: 'desactivado' });
    expect(resumenes()).toHaveLength(0);
    // Apagado no gasta el día: al volver a activarlo, sale.
    r = await call('PUT', '/api/pendientes/resumen', admin, { activado: true, hora: 18 });
    expect(r.json.resumen).toMatchObject({ activado: true, hora: 18 });
    expect(await enviarResumenDiario(a('2026-03-12', 17))).toEqual({ enviado: false, motivo: 'antes_de_hora' });
    expect(await enviarResumenDiario(a('2026-03-12', 18))).toMatchObject({ enviado: true });
    expect(resumenes()).toHaveLength(1);

    for (const malo of [{ hora: 24 }, { hora: -1 }, { hora: 8.5 }, { activado: 'si' }]) {
      expect((await call('PUT', '/api/pendientes/resumen', admin, malo)).status, JSON.stringify(malo)).toBe(400);
    }
    expect((await call('GET', '/api/pendientes/resumen', admin)).json.resumen).toMatchObject({ activado: true, hora: 18 });
  });

  it('no se envía si no hay nada pendiente (la puesta en marcha no cuenta)', async () => {
    const b = await listarPendientes();
    expect(b.totales.urgente + b.totales.atencion).toBe(0);
    expect(b.totales.info).toBeGreaterThan(0);
    expect(await enviarResumenDiario(a('2026-03-13', 9))).toEqual({ enviado: false, motivo: 'nada_pendiente' });
    expect(resumenes()).toHaveLength(0);
    // El resumen es de una hora fija: lo que aparezca después espera al de mañana.
    createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', email: 'marta@ruiz.test', message: 'Hola' });
    expect(await enviarResumenDiario(a('2026-03-13', 15))).toEqual({ enviado: false, motivo: 'ya_enviado' });
    expect(await enviarResumenDiario(a('2026-03-14', 9))).toMatchObject({ enviado: true, asuntos: 1 });
    expect(resumenes()).toHaveLength(1);
  });

  it('un envío ambiguo queda sin confirmar y no se repite; el próximo día sí', async () => {
    createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', email: 'marta@ruiz.test', message: 'Hola' });
    smtp.fallar = 'Connection timeout';
    smtp.incierto = true;
    const r = await enviarResumenDiario(a('2026-03-15', 9));
    expect(r).toMatchObject({ enviado: false, motivo: 'fallo' });
    expect(getSetting('pendientes.resumen.ultimoDia')).toBeNull();
    expect(JSON.parse(getSetting('pendientes.resumen.intento')!)).toMatchObject({ dia: '2026-03-15', inicio: expect.any(Number) });
    expect(negocioGet("SELECT id FROM alerts WHERE dedupe_key = 'resumen-diario:2026-03-15:sin-confirmar' AND resolved_at IS NULL")).toBeTruthy();
    smtp.fallar = null;
    expect(await enviarResumenDiario(a('2026-03-15', 10))).toMatchObject({ enviado: false, motivo: 'fallo' });
    expect(resumenes()).toHaveLength(0);
    // Dos pasadas a la vez tampoco mandan dos correos.
    const [x, y] = await Promise.all([enviarResumenDiario(a('2026-03-16', 9)), enviarResumenDiario(a('2026-03-16', 9))]);
    expect([x.enviado, y.enviado].filter(Boolean)).toHaveLength(1);
    expect(resumenes()).toHaveLength(1);
  });

  it('recupera reserva anterior al transporte; si hay recibo no reenvía al reiniciar', async () => {
    createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', email: 'marta@ruiz.test', message: 'Hola' });
    const viejo = Date.now() - 10 * 60_000;
    setSetting('pendientes.resumen.intento', JSON.stringify({ dia: '2026-03-20', actualizado: viejo, inicio: null, intentos: 0 }));
    expect(await enviarResumenDiario(a('2026-03-20', 9))).toMatchObject({ enviado: true });
    expect(resumenes()).toHaveLength(1);
    // El transporte confirmó y se anotó; se perdió la actualización de la tarea.
    setSetting('pendientes.resumen.ultimoDia', null);
    setSetting('pendientes.resumen.ultimoEnvio', null);
    setSetting('pendientes.resumen.intento', JSON.stringify({ dia: '2026-03-20', actualizado: viejo, inicio: viejo, intentos: 0 }));
    expect(await enviarResumenDiario(a('2026-03-20', 10))).toEqual({ enviado: false, motivo: 'ya_enviado' });
    expect(resumenes()).toHaveLength(1);
    expect(getSetting('pendientes.resumen.ultimoDia')).toBe('2026-03-20');
    expect(getSetting('pendientes.resumen.ultimoEnvio')).not.toBeNull();
  });

  it('reanuda fallo inequívoco tras backoff, no antes', async () => {
    createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', email: 'marta@ruiz.test', message: 'Hola' });
    smtp.fallar = 'No se pudo conectar';
    expect(await enviarResumenDiario(a('2026-03-21', 9))).toMatchObject({ enviado: false, motivo: 'fallo' });
    expect(getSetting('pendientes.resumen.ultimoDia')).toBeNull();
    const intento = JSON.parse(getSetting('pendientes.resumen.intento')!);
    expect(intento).toMatchObject({ inicio: null, intentos: 1 });
    smtp.fallar = null;
    expect(await enviarResumenDiario(a('2026-03-21', 10))).toMatchObject({ enviado: false, motivo: 'fallo' });
    expect(resumenes()).toHaveLength(0);
    setSetting('pendientes.resumen.intento', JSON.stringify({ ...intento, actualizado: Date.now() - 2 * HORA }));
    expect(await enviarResumenDiario(a('2026-03-21', 11))).toMatchObject({ enviado: true });
    expect(resumenes()).toHaveLength(1);
  });

  it('una lectura parcial sin asuntos no gasta el resumen del día', async () => {
    const parcial = { ...(await listarPendientes()), incompleta: true };
    expect(parcial.totales.urgente + parcial.totales.atencion).toBe(0);
    expect(await enviarResumenDiario(a('2026-03-22', 9), { resultado: parcial })).toMatchObject({ enviado: false, motivo: 'fallo' });
    expect(getSetting('pendientes.resumen.ultimoDia')).toBeNull();
    createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', email: 'marta@ruiz.test', message: 'Hola' });
    expect(await enviarResumenDiario(a('2026-03-22', 10))).toMatchObject({ enviado: true });
  });

  it('sin correo o sin destinatario no se marca el día: sale en cuanto se configura', async () => {
    createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', email: 'marta@ruiz.test', message: 'Hola' });
    setSmtpSettings({ host: '', from: '' });
    expect(await enviarResumenDiario(a('2026-03-17', 9))).toEqual({ enviado: false, motivo: 'sin_destino' });
    expect(getSetting('pendientes.resumen.ultimoDia')).toBeNull();
    completarPuestaEnMarcha();
    expect(await enviarResumenDiario(a('2026-03-17', 9))).toMatchObject({ enviado: true });
  });

  it('con muchos asuntos da la cifra, sin enumerarlos', async () => {
    for (let i = 0; i < 13; i++) createRequest({ kind: 'quote', source: 'web_form', name: `Cliente ${i}`, email: `c${i}@cliente.test`, message: 'Hola' });
    expect(await enviarResumenDiario(a('2026-03-18', 9))).toEqual({ enviado: true, asuntos: 13 });
    const texto = String(resumenes()[0].msg.text);
    expect(texto).toContain('Clientes y ventas: 13 que requieren atención');
    expect(texto).not.toContain('Cliente 1');
  });

  it('«Enviar ahora» lo manda sin gastar el envío del día', async () => {
    let r = await call('POST', '/api/pendientes/resumen/enviar', admin, {});
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ enviado: false });
    expect(resumenes()).toHaveLength(0);
    createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', email: 'marta@ruiz.test', message: 'Hola' });
    saveAjustesResumen({ activado: false });
    r = await call('POST', '/api/pendientes/resumen/enviar', admin, {});
    expect(r.json).toMatchObject({ enviado: true, asuntos: 1, destino: 'propietario@nubimio.test' });
    expect(resumenes()).toHaveLength(1);
    expect(getSetting('pendientes.resumen.ultimoDia')).toBeNull();
    expect((await call('GET', '/api/pendientes/resumen', admin)).json.resumen.ultimoEnvio).toBeGreaterThan(Date.now() - 60_000);
    setSmtpSettings({ host: '', from: '' });
    r = await call('POST', '/api/pendientes/resumen/enviar', admin, {});
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('resumen_sin_destino');
  });
});

describe('alertas que se abren y se cierran solas', () => {
  const abiertas = (): { type: string; severity: string; dedupe_key: string }[] =>
    negocioAll("SELECT type, severity, dedupe_key FROM alerts WHERE resolved_at IS NULL AND type LIKE 'pendiente_%' ORDER BY type");

  beforeEach(() => {
    limpiar();
    completarPuestaEnMarcha();
    saveAjustesResumen({ activado: false });
  });

  it('abre una alerta por asunto, no la repite, la sube de nivel y la cierra al resolverse', async () => {
    disco = { total: 1000, free: 110 };
    trabajo('pending', Date.now() - 2 * HORA, 'Mailway no responde.');
    // Lo que ya avisa en su origen (una solicitud) no abre otra alerta aquí.
    createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', email: 'marta@ruiz.test', message: 'Hola' });

    expect(await sincronizarAlertas(await listarPendientes())).toEqual({ abiertas: 2, cerradas: 0 });
    expect(abiertas().map((x) => `${x.type}:${x.severity}`)).toEqual(['pendiente_activacion_pendiente:warning', 'pendiente_disco:warning']);
    // «Atención» no manda un correo aparte: va en el resumen.
    expect(avisos()).toHaveLength(0);
    // Pero sí llega al momento por los canales de alertas.
    expect(canal.filter((c) => c.url.includes('discord.test')).map((c) => c.cuerpo).join('\n')).toContain('Disco al 89 %: este servidor');
    expect(await sincronizarAlertas(await listarPendientes())).toEqual({ abiertas: 0, cerradas: 0 });
    expect(abiertas()).toHaveLength(2);
    // Las alertas propias no vuelven a entrar en la bandeja como «alertas abiertas».
    expect((await listarPendientes()).pendientes.filter((p) => p.tipo === 'alertas_abiertas')).toEqual([]);

    // El disco pasa a urgente: alerta crítica nueva, la de aviso se cierra y sale un correo.
    disco = { total: 1000, free: 20 };
    expect(await sincronizarAlertas(await listarPendientes())).toEqual({ abiertas: 1, cerradas: 1 });
    expect(abiertas().find((x) => x.type === 'pendiente_disco')).toMatchObject({ severity: 'critical' });
    expect(avisos()).toHaveLength(1);
    expect(avisos()[0].msg.subject).toBe('Disco al 98 %: este servidor');
    expect(avisos()[0].msg.to).toBe('propietario@nubimio.test');
    expect(String(avisos()[0].msg.text)).toContain('https://panel.nubimio.test/monitor');

    // Resuelto todo, se cierran solas.
    disco = { total: 1000, free: 600 };
    negocioRun('DELETE FROM provision_jobs');
    expect(await sincronizarAlertas(await listarPendientes())).toEqual({ abiertas: 0, cerradas: 2 });
    expect(abiertas()).toEqual([]);
  });

  it('el correo falla, sale y vuelve a fallar: es una incidencia y se envía un mensaje', async () => {
    const mensajes = () => canal.filter((c) => c.url.includes('discord.test')).length;
    const antes = mensajes();
    const hace = (minutos: number) => Date.now() - minutos * 60_000;
    const pasada = async () => sincronizarAlertas(await listarPendientes());

    correo('failed', hace(60), 'Connection timeout', 'Tu factura');
    expect(await pasada()).toEqual({ abiertas: 1, cerradas: 0 });
    expect(abiertas()).toMatchObject([{ type: 'pendiente_correo_fallido', severity: 'critical' }]);
    expect(mensajes() - antes).toBe(1);

    for (const minutos of [50, 30, 10]) {
      // Uno sale: queda la factura que no se entregó, a la vista y sin otro mensaje.
      correo('sent', hace(minutos));
      await pasada();
      expect(abiertas()).toMatchObject([{ severity: 'warning' }]);
      correo('failed', hace(minutos - 5), 'Connection timeout');
      await pasada();
      expect(abiertas()).toMatchObject([{ severity: 'critical' }]);
    }
    expect(mensajes() - antes).toBe(1);
    expect(negocioAll("SELECT 1 FROM alerts WHERE type = 'pendiente_correo_fallido'")).toHaveLength(2);

    // La que cierra una persona no vuelve a los diez minutos, aunque siga fallando.
    resolveAlert(listAlerts({ openOnly: true })[0].id);
    await pasada();
    expect(abiertas()).toEqual([]);
    expect(mensajes() - antes).toBe(1);

    // Ha seguido fallando después de cerrarla: pasada una hora es otra incidencia, y se avisa.
    negocioRun('UPDATE alerts SET resolved_at = resolved_at - ?, dismissed_at = dismissed_at - ?', 2 * HORA, 2 * HORA);
    expect(await pasada()).toEqual({ abiertas: 1, cerradas: 0 });
    expect(mensajes() - antes).toBe(2);
  });

  it('una alerta abierta dice lo mismo que «Pendiente», sin otro mensaje', async () => {
    const titulos = () => negocioAll<{ title: string }>("SELECT title FROM alerts WHERE resolved_at IS NULL ORDER BY title").map((a) => a.title);
    const pasada = async () => sincronizarAlertas(await listarPendientes());
    disco = { total: 1000, free: 140 };
    correo('failed', Date.now() - 3 * HORA, 'Connection timeout', 'Tu factura');
    correo('failed', Date.now() - 2 * HORA, 'Connection timeout', 'Tu acceso');
    correo('sent', Date.now() - HORA);
    expect(await pasada()).toEqual({ abiertas: 2, cerradas: 0 });
    expect(titulos()).toEqual(['2 correos sin entregar', 'Disco al 86 %: este servidor']);
    const enviados = canal.length;

    // Sale una de las dos y el disco sigue subiendo.
    correo('sent', Date.now() - HORA / 2, null, 'Tu factura');
    disco = { total: 1000, free: 110 };
    expect(await pasada()).toEqual({ abiertas: 0, cerradas: 0 });
    expect(titulos()).toEqual(['1 correo sin entregar', 'Disco al 89 %: este servidor']);
    expect(canal).toHaveLength(enviados);
  });

  it('la que cierra una persona no vuelve mientras no pase nada nuevo', async () => {
    const tipos = () => abiertas().map((x) => x.type);
    const pasada = async () => sincronizarAlertas(await listarPendientes());
    const cerrarTodas = () => listAlerts({ openOnly: true }).forEach((a) => resolveAlert(a.id));
    const pasan = (horas: number) => {
      const ms = horas * HORA;
      negocioRun('UPDATE alerts SET ts = ts - ?, resolved_at = resolved_at - ?, dismissed_at = dismissed_at - ?', ms, ms, ms);
    };
    disco = { total: 1000, free: 120 };
    correo('failed', Date.now() - 40 * HORA, 'Connection timeout', 'Tu factura');
    correo('sent', Date.now() - 39 * HORA);
    expect(await pasada()).toEqual({ abiertas: 2, cerradas: 0 });
    const enviados = canal.length;

    // A los diez minutos y a las pocas horas, nada.
    cerrarTodas();
    expect(await pasada()).toEqual({ abiertas: 0, cerradas: 0 });
    pasan(5);
    expect(await pasada()).toEqual({ abiertas: 0, cerradas: 0 });
    expect(tipos()).toEqual([]);
    expect(canal).toHaveLength(enviados);

    // Al día siguiente, el disco sigue igual y se recuerda. Los correos son los mismos: no.
    pasan(20);
    expect(await pasada()).toEqual({ abiertas: 1, cerradas: 0 });
    expect(tipos()).toEqual(['pendiente_disco']);

    // Se libera espacio y se vuelve a llenar: es otro problema, aunque una persona cerrara el anterior.
    cerrarTodas();
    disco = { total: 1000, free: 600 };
    await pasada();
    disco = { total: 1000, free: 120 };
    pasan(2);
    expect(await pasada()).toEqual({ abiertas: 1, cerradas: 0 });

    // Falla otro correo: vuelve, con los dos.
    correo('failed', Date.now() - 2 * 60_000, 'Connection timeout', 'Tu acceso');
    correo('sent', Date.now() - 60_000);
    expect(await pasada()).toEqual({ abiertas: 1, cerradas: 0 });
    expect(listAlerts({ openOnly: true }).map((a) => a.title)).toContain('2 correos sin entregar');
  });

  it('el disco que sube y baja del límite en menos de una hora es una sola alerta', async () => {
    const pasada = async () => sincronizarAlertas(await listarPendientes());
    const antes = canal.length;
    for (const libre of [140, 160, 140, 160, 140]) {
      disco = { total: 1000, free: libre };
      await pasada();
    }
    expect(abiertas().map((x) => x.type)).toEqual(['pendiente_disco']);
    expect(negocioAll("SELECT 1 FROM alerts WHERE type = 'pendiente_disco'")).toHaveLength(1);
    expect(canal.length - antes).toBe(1);
  });

  it('la tarea periódica nunca lanza y hace las dos cosas', async () => {
    saveAjustesResumen({ activado: true, hora: 0 });
    setSetting('pendientes.resumen.ultimoDia', null);
    correo('failed', Date.now() - HORA, 'Connection timeout');
    await expect(pendientesTick(new Date())).resolves.toBeUndefined();
    expect(abiertas().map((x) => x.type)).toEqual(['pendiente_correo_fallido']);
    // Un fallo del correo no se avisa por correo aparte; el resumen del día sí sale.
    expect(avisos()).toHaveLength(0);
    expect(resumenes().map((e) => e.msg.subject)).toEqual(['Resumen diario: 1 asunto pendiente, 1 urgente']);
    await pendientesTick(new Date());
    expect(resumenes()).toHaveLength(1);
    // Con el lector del disco roto, la tarea sigue sin lanzar.
    fijarLectorDiscoParaPruebas(async () => {
      throw new Error('statfs roto');
    });
    await expect(pendientesTick(new Date())).resolves.toBeUndefined();
    fijarLectorDiscoParaPruebas(async () => disco);
  });
});

describe('avisos de negocio que se cierran al atenderlos', () => {
  const abiertos = (): string[] =>
    negocioAll<{ dedupe_key: string }>('SELECT dedupe_key FROM alerts WHERE resolved_at IS NULL AND dedupe_key IS NOT NULL ORDER BY dedupe_key').map((x) => x.dedupe_key);
  const cerrar = async (ahora = Date.now()): Promise<number> => cerrarAvisosAtendidos(await listarPendientes({ ahora }), ahora);

  beforeEach(() => {
    limpiar();
    completarPuestaEnMarcha();
    saveAjustesResumen({ activado: false });
  });

  it('la solicitud contestada, la transferencia comprobada y la activación reintentada cierran su aviso', async () => {
    const solicitud = createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', email: 'marta@ruiz.test', message: 'Hola' });
    const fallida = trabajo('failed', Date.now() - HORA, 'Mailway ha rechazado el plan.');
    insertAlert({ severity: 'info', type: 'quote_provision_failed', title: 'No se ha podido activar «Correo profesional»', message: 'fallo', workspace_id: ws.id, dedupe_key: `provision:${fallida}:failed` });
    const avisada = factura({ status: 'issued', total: 12_100, number: 'FRA-2026-0007', issuedAt: Date.now() - DIA, dueAt: Date.now() + 29 * DIA, notified: Date.now() - HORA });
    insertAlert({ severity: 'info', type: 'portal_invoice_transfer_notified', title: 'Transferencia avisada', message: 'Cuenta A', workspace_id: ws.id, dedupe_key: `invoice:${avisada}:transfer` });
    // Lo que no es de estos avisos no se toca: ni las alertas de la plataforma ni un rechazo.
    insertAlert({ severity: 'critical', type: 'backup_failed', title: 'La copia ha fallado', message: 'sin espacio', dedupe_key: 'svc_1:backup_failed' });
    insertAlert({ severity: 'info', type: 'quote_rejected', title: 'Presupuesto rechazado', message: 'Cliente SL', dedupe_key: 'quote:quo_x:rejected:123' });
    insertAlert({ severity: 'warning', type: 'ws_invoice_overdue', title: 'Factura vencida', message: 'FRA-2', workspace_id: ws.id, dedupe_key: `ws:${ws.id}:overdue` });
    const ajenas = ['quote:quo_x:rejected:123', 'svc_1:backup_failed', `ws:${ws.id}:overdue`];

    // Mientras siguen pendientes, siguen abiertos.
    expect(await cerrar()).toBe(0);
    expect(abiertos()).toEqual([`invoice:${avisada}:transfer`, `provision:${fallida}:failed`, ...ajenas.slice(0, 1), `request:${solicitud.id}`, ...ajenas.slice(1)].sort());

    // Atendido cada asunto, su aviso pasa al historial.
    negocioRun("UPDATE requests SET status = 'in_progress' WHERE id = ?", solicitud.id);
    expect(await cerrar()).toBe(1);
    negocioRun("UPDATE workspace_invoices SET status = 'paid', paid_at = ? WHERE id = ?", Date.now(), avisada);
    negocioRun("UPDATE provision_jobs SET status = 'done' WHERE id = ?", fallida);
    expect(await cerrar()).toBe(2);
    expect(abiertos()).toEqual([...ajenas].sort());
    expect(await cerrar()).toBe(0);
  });

  it('presupuesto aceptado: abierto mientras falte el cobro, cerrado al registrarlo', async () => {
    let r = await call('POST', '/api/quotes', admin, { customerName: 'Cliente Nuevo SL', title: 'Web', email: 'nuevo@cliente.test', taxId: 'B12345674', address: 'Calle Mayor 1, Madrid', lines: [{ label: 'Diseño web', qty: 1, unitCents: 100_000 }] });
    const id = r.json.quote.id as string;
    await call('POST', `/api/quotes/${id}/send`, admin, { sendEmail: false });
    r = await call('POST', `/api/quotes/${id}/accept`, admin, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    await vi.waitFor(() => expect(abiertos()).toContain(`quote:${id}:accepted`));
    negocioRun('UPDATE quotes SET transfer_notified_at = ? WHERE id = ?', Date.now(), id);
    insertAlert({ severity: 'info', type: 'quote_transfer_notified', title: 'Transferencia avisada', message: 'Cliente Nuevo SL', dedupe_key: `quote:${id}:transfer` });

    expect(await cerrar()).toBe(0);
    r = await call('POST', `/api/quotes/${id}/paid`, admin, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(await cerrar()).toBe(2);
    // Queda el trabajo pagado: lo cierra quien lo entrega.
    expect(abiertos().filter((k) => k.startsWith('quote:'))).toEqual([`quote:${id}:trabajo`]);
  });

  it('el aviso de «cambios pedidos» se cierra al dejar de estar pendiente el presupuesto', async () => {
    const q = createQuote({ customerName: 'Cliente SL', title: 'Servicios', email: 'cliente@cliente.test', lines: [{ label: 'Diseño web', qty: 1, unitCents: 100_000 }] }, 'pruebas');
    negocioRun("UPDATE quotes SET status = 'changes_requested', updated_at = ? WHERE id = ?", Date.now() - HORA, q.id);
    insertAlert({ severity: 'info', type: 'quote_changes_requested', title: 'Cambios pedidos', message: 'Cliente SL', workspace_id: ws.id, dedupe_key: `quote:${q.id}:changes:1` });
    // Mientras siga con cambios pedidos, el aviso se queda.
    expect(await cerrar()).toBe(0);
    expect(abiertos()).toEqual([`quote:${q.id}:changes:1`]);
    // Enviada la versión nueva, ya no hay nada que atender.
    negocioRun("UPDATE quotes SET status = 'sent', sent_at = ?, valid_until = ? WHERE id = ?", Date.now(), Date.now() + 20 * DIA, q.id);
    expect(await cerrar()).toBe(1);
    expect(abiertos()).toEqual([]);
  });

  it('un aceptado que no pide nada se deja a la vista un día', async () => {
    const q = createQuote({ customerName: 'Cliente SL', title: 'Alojamiento', workspaceId: ws.id, lines: [{ label: 'Alojamiento', qty: 1, unitCents: 2900, period: 'monthly' }] }, 'pruebas');
    negocioRun("UPDATE quotes SET status = 'accepted', accepted_at = ?, recurring_activated_at = ? WHERE id = ?", Date.now(), Date.now(), q.id);
    insertAlert({ severity: 'info', type: 'quote_accepted', title: 'Presupuesto aceptado', message: 'Cliente SL', workspace_id: ws.id, dedupe_key: `quote:${q.id}:accepted` });
    expect(await cerrar()).toBe(0);
    expect(abiertos()).toEqual([`quote:${q.id}:accepted`]);
    expect(await cerrar(Date.now() + 25 * HORA)).toBe(1);
    expect(abiertos()).toEqual([]);
  });

  it('si una revisión falla, no se cierra nada: no ver un asunto no es que esté resuelto', async () => {
    const solicitud = createRequest({ kind: 'quote', source: 'web_form', name: 'Marta', email: 'marta@ruiz.test', message: 'Hola' });
    disco = { total: 1000, free: 110 };
    await sincronizarAlertas(await listarPendientes());
    const antes = abiertos();
    expect(antes).toEqual(expect.arrayContaining([`request:${solicitud.id}`, 'pendiente:disco:srv_local:atencion']));

    const aviso = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    negocioRun('ALTER TABLE requests RENAME TO requests_rota');
    try {
      const b = await listarPendientes();
      expect(b.incompleta).toBe(true);
      // El resto de la bandeja sigue saliendo.
      expect(b.pendientes.map((p) => p.id)).toContain('disco:srv_local');
      expect(b.pendientes.map((p) => p.id)).not.toContain(`solicitud:${solicitud.id}`);
      expect(cerrarAvisosAtendidos(b)).toBe(0);
      disco = { total: 1000, free: 600 };
      expect(await sincronizarAlertas(await listarPendientes())).toEqual({ abiertas: 0, cerradas: 0 });
      expect(abiertos()).toEqual(antes);
      expect((await call('GET', '/api/pendientes', admin)).json.incompleta).toBe(true);
      expect(aviso).toHaveBeenCalledWith(expect.stringContaining('no se ha podido revisar «ventas»'));
    } finally {
      negocioRun('ALTER TABLE requests_rota RENAME TO requests');
      aviso.mockRestore();
    }
    // Con la revisión completa otra vez, cada cosa se cierra cuando toca.
    expect((await listarPendientes()).incompleta).toBe(false);
    expect(await sincronizarAlertas(await listarPendientes())).toEqual({ abiertas: 0, cerradas: 1 });
    expect(abiertos()).toEqual([`request:${solicitud.id}`]);
  });
});

describe('recorte explícito: lo que queda fuera no se da por resuelto', () => {
  beforeEach(() => limpiar());
  afterAll(() => limpiar());

  it('distingue 25 y 26 aprobaciones pendientes', async () => {
    const ahora = Date.now();
    const preparar = (i: number) => negocioRun(
      "INSERT INTO aprobaciones (id, accion, datos, titulo, huella, estado, creada_por, created_at, caduca_at) VALUES (?, 'prueba', '{}', 'Acción de prueba', ?, 'pendiente', 'pruebas', ?, ?)",
      `recorte-aprobacion-${i}`, `huella-recorte-${i}`, ahora - HORA + i, ahora + HORA,
    );
    try {
      for (let i = 0; i < 25; i++) preparar(i);
      let b = await bandeja();
      expect(deTipo(b, 'por_aprobar')).toHaveLength(25);
      expect(b.hayMas).toBe(false);
      preparar(25);
      b = await bandeja();
      expect(deTipo(b, 'por_aprobar')).toHaveLength(25);
      expect(b.hayMas).toBe(true);
      expect(b.incompleta).toBe(false);
    } finally {
      negocioRun("DELETE FROM aprobaciones WHERE id LIKE 'recorte-aprobacion-%'");
    }
  });

  it('al entrar más correos devueltos no cierra una alerta antigua que sigue pendiente', async () => {
    const ahora = Date.now();
    const devolver = (i: number) => negocioRun(
      "INSERT INTO mail_log (id,ts,workspace_id,kind,to_addr,subject,transport,status,devuelto_at) VALUES (?, ?, ?, 'quote', ?, 'Presupuesto', 'smtp', 'sent', ?)",
      `recorte-devuelto-${i}`, ahora - 2 * HORA + i, null, `devuelto-${i}@cliente.test`, ahora - HORA + i,
    );
    devolver(0);
    const clave = 'pendiente:correo:devuelto:recorte-devuelto-0:atencion';
    await sincronizarAlertas(await listarPendientes());
    const abierta = () => negocioGet("SELECT id FROM alerts WHERE dedupe_key = ? AND resolved_at IS NULL", clave);
    expect(abierta()).toBeTruthy();
    for (let i = 1; i < 25; i++) devolver(i);
    let b = await bandeja();
    expect(b.hayMas).toBe(false);
    expect(deTipo(b, 'correo_devuelto')).toHaveLength(25);
    devolver(25);
    b = await bandeja();
    expect(deTipo(b, 'correo_devuelto')).toHaveLength(25);
    expect(ids(b)).not.toContain('correo:devuelto:recorte-devuelto-0');
    // La alerta sigue viva aunque su fila se haya quedado fuera del límite.
    await sincronizarAlertas(b);
    expect(abierta()).toBeTruthy();
    expect(b.hayMas).toBe(true);
    // Una revisión completa y sin esa devolución sí permite cerrarla.
    negocioRun("DELETE FROM mail_log WHERE id IN ('recorte-devuelto-0','recorte-devuelto-25')");
    b = await bandeja();
    expect(b.hayMas).toBe(false);
    await sincronizarAlertas(b);
    expect(abierta()).toBeFalsy();
  });

  it('indica si quedan errores de ciclo por leer', async () => {
    const cuentas: string[] = [];
    const preparar = () => {
      const w = createWorkspaceRow('Cuenta de prueba del recorte');
      cuentas.push(w.id);
      auditSystem('billing_cycle_error', 'Error simulado', { type: 'workspace', id: w.id });
    };
    try {
      for (let i = 0; i < 25; i++) preparar();
      let b = await bandeja();
      expect(deTipo(b, 'ciclo_error')).toHaveLength(25);
      expect(b.hayMas).toBe(false);
      preparar();
      b = await bandeja();
      expect(deTipo(b, 'ciclo_error')).toHaveLength(25);
      expect(b.hayMas).toBe(true);
    } finally {
      negocioRun("DELETE FROM audit_log WHERE action = 'billing_cycle_error'");
      for (const id of cuentas) negocioRun('DELETE FROM workspaces WHERE id = ?', id);
    }
  });

  it('indica si quedan servidores por revisar incluso si los primeros están sanos', async () => {
    const servidor = (i: number) => negocioRun(
      "INSERT INTO servers (id, name, kind, is_local, status, created_at) VALUES (?, ?, 'skyway', 0, 'ok', ?)",
      `recorte-servidor-${i}`, `Servidor prueba ${i.toString().padStart(3, '0')}`, Date.now(),
    );
    for (let i = 0; i < 99; i++) servidor(i);
    expect((await bandeja()).hayMas).toBe(false);
    servidor(99);
    expect((await bandeja()).hayMas).toBe(true);
  });

  it('indica si el catálogo supera el límite de inspección de la puesta en marcha', async () => {
    const existentes = negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM catalog_products WHERE active = 1 AND archived = 0")!.n;
    const producto = (i: number) => negocioRun(
      "INSERT INTO catalog_products (id, name, slug, created_at) VALUES (?, ?, ?, ?)",
      `recorte-producto-${i}`, `Producto de prueba ${i}`, `recorte-producto-${i}`, Date.now(),
    );
    try {
      for (let i = 0; i < 500 - existentes; i++) producto(i);
      expect((await bandeja()).hayMas).toBe(false);
      producto(500);
      expect((await bandeja()).hayMas).toBe(true);
    } finally {
      negocioRun("DELETE FROM catalog_products WHERE id LIKE 'recorte-producto-%'");
    }
  });
});
