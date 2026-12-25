/**
 * Skyway se apaga de golpe en cada punto del cobro (`apagados.ts`). Cada caso se
 * hace una vez entero y después se repite cortándolo tras cada escritura: se
 * arranca con lo que quedó guardado, quien había llamado repite su petición (o
 * Stripe reenvía su aviso) y pasan las tareas periódicas. El resultado tiene que
 * ser el mismo que sin el corte: un cobro, una factura y los servicios activos.
 *
 * Lo único que se admite de más es un correo repetido: entre enviarlo y anotarlo
 * no hay forma de saber si salió, y es mejor que llegue dos veces que ninguna.
 */
import './apagados';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { avisosTick } from '../src/avisoseguro';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { billingAutomationTick } from '../src/billingauto';
import { setBillingAutomation } from '../src/billingsettings';
import { savePortalSettings } from '../src/brandmail';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { cortesImpagoTick } from '../src/corteimpago';
import { closeDb, createUser, getInvoice, getWorkspace, initDb, insertApiToken, insertPortalKey, negocioAll, negocioGet, setSetting, transaction, trasGuardar } from '../src/db';
import { diaMadrid } from '../src/fechamadrid';
import { contratosAutomaticosTick } from '../src/firmaautomatica';
import { deshacerFin, finesDeContratoTick, ponerFinDeContrato } from '../src/fincontrato';
import { finDeContrato } from '../src/legal';
import { generatePortalKey } from '../src/portalauth';
import { fijarFetchQontoParaPruebas, guardarClaveQonto } from '../src/qonto';
import { getQuote, quotePublicUrl, quotesTick } from '../src/quotes';
import { solicitudesTick } from '../src/requests';
import { leerCobros } from '../src/scheduler';
import { sincronizarQonto } from '../src/transferencias';
import { hashPassword, hmacSha256, randomToken } from '../src/util';
import { arrancarCon, contenido, cortesDe, diferencias } from './apagados';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const correo = vi.hoisted(() => ({ fallar: false }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async () => {
      if (correo.fallar) throw new real.MailError('servidor caído');
    },
  };
});
/** Sin Docker, salvo en los casos que lo piden: no hay ningún contenedor que tocar. */
const docker = vi.hoisted(() => ({ disponible: false }));
vi.mock('../src/docker/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/docker/client')>()),
  dockerAvailable: async () => docker.disponible,
}));

const DIA = 86_400_000;
const COMIENZO = Date.UTC(2027, 1, 10, 10);
/** Registros, sesiones y ajustes: no dicen nada del negocio. El uso de los tokens se anota una vez por hora, así que no sale en todas las repeticiones. */
const SIN = ['audit_log', 'api_tokens', 'tokens_administrador_uso', 'portal_keys', 'settings', 'migrations', 'sessions'];

let app: FastifyInstance;
let admin: Record<string, string> = {};
let portal: Record<string, string> = {};
let sesion: Record<string, string> = {};
let movimientos: Record<string, unknown>[] = [];
/** Presupuestos enviados y sin aceptar: una web con su cuota, solo IA, y una web en dos pagos. */
let web = '';
let ia = '';
let dosPagos = '';
/** Producto que un cliente puede pedir desde su Área. */
let ampliable = '';
let inicial: Buffer;

const respuesta = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
async function api(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: unknown, headers = admin): Promise<{ status: number; json: Json }> {
  const r = await app.inject({ method, url, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { payload: JSON.stringify(body) } : {}) });
  return { status: r.statusCode, json: r.json() as Json };
}
async function bien(r: Promise<{ status: number; json: Json }>): Promise<Json> {
  const { status, json } = await r;
  expect(status, JSON.stringify(json)).toBeLessThan(300);
  return json;
}
/** Deja terminar lo que sigue en segundo plano. */
const espera = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 5));
};

beforeAll(async () => {
  // Solo la fecha: los temporizadores siguen siendo los de verdad.
  vi.useFakeTimers({ toFake: ['Date'], now: COMIENZO });
  initDb();
  configurarLegal();
  const u = createUser('admin@example.com', hashPassword('contraseña-de-prueba-1'), 'admin');
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: u.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${secreto}` };
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio', taxId: '12345678Z', email: 'hola@nubimio.test', iban: 'ES91 2100 0418 4502 0005 1332' });
  setSmtpSettings({ host: '127.0.0.1', port: 25, from: 'hola@nubimio.test' });
  setSetting('stripeSecretKey', 'sk_live_x');
  setSetting('stripeWebhookSecret', 'whsec_prueba');
  setSetting('qontoLogin', 'nubimio-1234');
  guardarClaveQonto('clave');
  setSetting('qontoBankAccountId', 'cta-1');
  setSetting('qontoCursor', String(Date.now()));
  setBillingAutomation({ autoIssue: true, emailOnIssue: true, emailOnPaid: true, emailOnOverdue: true });
  fijarFetchQontoParaPruebas(async () => respuesta(200, { transactions: movimientos, meta: { next_page: null } }));
  vi.stubGlobal('fetch', vi.fn(async () => respuesta(404, { error: { message: 'no existe' } })));
  const clave = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  portal = { authorization: `Bearer ${clave}` };
  savePortalSettings({ publicUrl: 'https://nubimio.test', supportEmail: 'hola@nubimio.test' });
  app = buildApp();
  await app.ready();
  const sitio = { 'sec-fetch-site': 'same-origin' };
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: sitio, payload: { email: u.email, password: 'contraseña-de-prueba-1' } });
  sesion = { cookie: String([login.headers['set-cookie']].flat()[0]).split(';')[0], ...sitio };

  await bien(api('PUT', '/api/quotes/settings', { onAccept: 'issue', autoQuoteUpgrades: true }));
  const producto = async (datos: Json): Promise<string> => (await bien(api('POST', '/api/products', { category: 'web', taxRate: 21, ...datos }))).product.id;
  const cuota = await producto({ name: 'Mantenimiento', billingModel: 'subscription', interval: 'monthly', priceCents: 3900 });
  const pagina = await producto({ name: 'Página web', priceCents: 20000, provision: { kind: 'web' } });
  ampliable = await producto({ name: 'Copias diarias', portalOffer: true, billingModel: 'subscription', interval: 'monthly', priceCents: 500 });
  const asistente = await producto({ name: 'Inteligencia artificial', priceCents: 5000, provision: { kind: 'ai', budgetCentsMonth: 1000 } });
  const mensual = { label: 'Mantenimiento', qty: 1, unitCents: 3900, taxRate: 21, period: 'monthly', productId: cuota };
  const presupuesto = async (nombre: string, extra: Json): Promise<string> => {
    const id = (await bien(api('POST', '/api/quotes', { customerName: nombre, email: `${nombre.toLowerCase()}@cliente.test`, title: 'Pack', ...extra }))).quote.id;
    await bien(api('POST', `/api/quotes/${id}/send`, { sendEmail: false }));
    return id;
  };
  web = await presupuesto('Web', { lines: [{ label: 'Página web', qty: 1, unitCents: 20000, taxRate: 21, period: 'once', productId: pagina }, mensual] });
  ia = await presupuesto('Ia', { lines: [{ label: 'Inteligencia artificial', qty: 1, unitCents: 5000, taxRate: 21, period: 'once', productId: asistente }, mensual] });
  dosPagos = await presupuesto('Dos', { depositPct: 50, lines: [{ label: 'Web a medida', qty: 1, unitCents: 90000, taxRate: 21, period: 'once' }] });
  inicial = (await cortesDe(async () => undefined))[0].base;
});
afterAll(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fijarFetchQontoParaPruebas(null);
  await app.close();
  closeDb();
});

/** Lo que Skyway hace por su cuenta: su tarea de cada 10 minutos, y otra pasadas las seis horas en que se repite un aviso de impago. */
async function tareas(): Promise<void> {
  await espera();
  for (const pausa of [11 * 60_000, 7 * 3_600_000]) {
    vi.setSystemTime(Date.now() + pausa);
    await leerCobros();
    await finesDeContratoTick(Date.now());
    billingAutomationTick(new Date());
    await espera();
    await quotesTick(Date.now());
    await contratosAutomaticosTick(Date.now());
    await cortesImpagoTick();
    await avisosTick(Date.now());
    await solicitudesTick(Date.now());
    await espera();
  }
}

const correoRepetido = (d: string) => /^sobra en (mail_log|altas_web_eventos): .*"(kind|tipo)":"/.test(d) && !d.includes('"status":"failed"');

/** Hace la operación entera, la repite cortándola en cada punto y devuelve lo que no ha quedado igual. */
async function probar(preparar: () => Promise<unknown>, operacion: () => Promise<{ status: number }>): Promise<{ cortes: number; fallos: string[] }> {
  arrancarCon(inicial);
  vi.setSystemTime(COMIENZO);
  movimientos = [];
  await preparar();
  const cuando = Date.now();
  let estado = 0;
  const cortes = await cortesDe(async () => {
    estado = (await operacion()).status;
    await espera();
  });
  expect(estado).toBeLessThan(300);
  await tareas();
  const esperado = contenido(SIN);

  const fallos: string[] = [];
  for (const c of cortes) {
    arrancarCon(c.base);
    vi.setSystemTime(cuando);
    await operacion();
    await tareas();
    for (const d of diferencias(esperado, contenido(SIN))) if (!correoRepetido(d)) fallos.push(`tras «${c.tras}»: ${d.slice(0, 400)}`);
  }
  return { cortes: cortes.length, fallos };
}

async function aceptar(quote: string): Promise<{ status: number; json: Json }> {
  const token = quotePublicUrl(getQuote(quote)!)!.split('/presupuesto/')[1];
  return api('POST', `/api/portal/quotes/by-token/${token}/accept`, { version: 1, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL }, portal);
}
/**
 * El aviso de la aceptación sale en segundo plano y dice si falta el cobro: hay
 * que esperarlo antes de cobrar, o el resultado depende de lo cargada que esté la máquina.
 */
const aceptado = (quote: string) => async (): Promise<void> => {
  await bien(aceptar(quote));
  const avisado = () => negocioGet('SELECT 1 FROM alerts WHERE dedupe_key = ?', `quote:${quote}:accepted`);
  for (let i = 0; i < 2000 && !avisado(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(avisado()).toBeTruthy();
  await espera();
};
const factura = (quote: string) => getInvoice(getQuote(quote)!.deposit_invoice_id!)!;
const cuenta = (quote: string) => getWorkspace(getQuote(quote)!.workspace_id!)!;

/** Stripe avisa del pago con tarjeta. */
async function avisoDeStripe(quote: string): Promise<{ status: number }> {
  const inv = factura(quote);
  const raw = JSON.stringify({
    id: 'evt_1',
    type: 'checkout.session.completed',
    livemode: true,
    data: { object: { id: 'cs_live_1', payment_status: 'paid', amount_total: inv.total_cents, currency: 'eur', metadata: { invoiceId: inv.id }, client_reference_id: inv.id } },
  });
  const t = Math.floor(Date.now() / 1000);
  const r = await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${hmacSha256('whsec_prueba', `${t}.${raw}`)}` }, payload: raw });
  return { status: r.statusCode };
}
async function transferencia(quote: string): Promise<{ status: number }> {
  const inv = factura(quote);
  movimientos = [
    { id: 'tx-1', amount_cents: inv.total_cents, currency: 'EUR', side: 'credit', status: 'completed', clean_counterparty_name: 'Ana', reference: inv.number, settled_at: new Date().toISOString(), updated_at: new Date(Date.now() + 1000).toISOString() },
  ];
  return { status: (await sincronizarQonto()).error ? 500 : 200 };
}
/** La tarea de facturación, sola, después de leer los cobros. */
async function ciclo(): Promise<{ status: number }> {
  await leerCobros();
  billingAutomationTick(new Date());
  return { status: 200 };
}
/** El cliente ya paga su cuota y pasan estos días, uno a uno. */
const activo = (quote: string, dias: number) => async (): Promise<void> => {
  await aceptado(quote)();
  await avisoDeStripe(quote);
  await espera();
  for (let i = 0; i < dias; i++) {
    vi.setSystemTime(Date.now() + DIA);
    // Sin los ingresos del banco al día no se suspende a nadie.
    movimientos = [];
    await sincronizarQonto();
    billingAutomationTick(new Date());
    await espera();
  }
};
/** La factura emitida y sin cobrar más antigua de la cuenta. */
const pendiente = (quote: string): string =>
  negocioGet<{ id: string }>("SELECT id FROM workspace_invoices WHERE workspace_id = ? AND status = 'issued' ORDER BY issued_at LIMIT 1", cuenta(quote).id)!.id;

describe('Skyway se apaga a mitad del cobro', () => {
  it('trasGuardar espera al final de la transacción y no hace nada si se deshace', () => {
    const hecho: string[] = [];
    transaction(() => {
      trasGuardar(() => hecho.push('fuera'));
      expect(() =>
        transaction(() => {
          trasGuardar(() => hecho.push('deshecha'));
          throw new Error('no');
        }),
      ).toThrow('no');
      transaction(() => trasGuardar(() => hecho.push('dentro')));
      expect(hecho).toEqual([]);
    });
    expect(hecho).toEqual(['fuera', 'dentro']);
    trasGuardar(() => hecho.push('suelta'));
    expect(hecho).toEqual(['fuera', 'dentro', 'suelta']);
  });

  it('una transacción llega al disco antes de seguir; el resto de escrituras no espera', () => {
    const modo = () => negocioGet<{ synchronous: number }>('PRAGMA synchronous')!.synchronous;
    const [NORMAL, FULL] = [1, 2];
    expect(modo()).toBe(NORMAL);
    transaction(() => {
      transaction(() => undefined);
      expect(modo()).toBe(FULL);
    });
    expect(() =>
      transaction(() => {
        throw new Error('no');
      }),
    ).toThrow('no');
    expect(modo()).toBe(NORMAL);
  });

  it('el cliente acepta el presupuesto', async () => {
    const r = await probar(async () => undefined, () => aceptar(web));
    expect(r.fallos).toEqual([]);
    expect(r.cortes).toBeGreaterThan(5);
  });
  // Lo que solo dice el cliente: si se pierde el aviso, nadie se entera de que ha pagado o de lo que pide.
  it.each([
    ['avisa de su transferencia', 'transfer-notice', {}, aceptado],
    ['rechaza el presupuesto', 'reject', { reason: 'Es más de lo previsto.' }, () => async () => undefined],
    ['pide cambios', 'comment', { message: 'Añadid una página de contacto.' }, () => async () => undefined],
  ] as const)('el cliente %s', async (_, que, cuerpo, antes) => {
    const token = quotePublicUrl(getQuote(web)!)!.split('/presupuesto/')[1];
    const r = await probar(antes(web), () => api('POST', `/api/portal/quotes/by-token/${token}/${que}`, cuerpo, portal));
    expect(r.fallos).toEqual([]);
    expect(negocioAll("SELECT 1 FROM mail_log WHERE kind = 'admin_notice' AND status = 'sent'").length).toBeGreaterThan(0);
  });
  it('el cliente avisa de la transferencia de una factura desde su Área', async () => {
    const r = await probar(aceptado(web), () => {
      const ws = cuenta(web).id;
      const dueno = negocioGet<{ id: string }>("SELECT id FROM users WHERE workspace_id = ? AND role = 'owner'", ws)!.id;
      return api('POST', `/api/portal/accounts/${ws}/invoices/${factura(web).id}/transfer-notice`, {}, { ...portal, 'x-portal-user': dueno });
    });
    expect(r.fallos).toEqual([]);
    expect(negocioAll("SELECT 1 FROM alerts WHERE type = 'portal_invoice_transfer_notified'")).toHaveLength(1);
  });
  it('paga con tarjeta', async () => {
    const r = await probar(aceptado(web), () => avisoDeStripe(web));
    expect(r.fallos).toEqual([]);
    expect(r.cortes).toBeGreaterThan(5);
  });
  it('paga por transferencia', async () => {
    expect((await probar(aceptado(web), () => transferencia(web))).fallos).toEqual([]);
  });
  it('la administración marca la factura como cobrada', async () => {
    expect((await probar(aceptado(web), () => api('PATCH', `/api/invoices/${factura(web).id}`, { status: 'paid', paymentMethod: 'bank_transfer' }))).fallos).toEqual([]);
  });
  it('la administración registra el cobro del presupuesto', async () => {
    expect((await probar(aceptado(web), () => api('POST', `/api/quotes/${web}/paid`, {}))).fallos).toEqual([]);
  });
  // El banco devuelve al cliente lo que pagó: la factura vuelve a estar pendiente y se paga otra vez.
  const retirar = (quote: string) => api('POST', `/api/invoices/${factura(quote).id}/withdrawn-payment`, { reason: 'reclamacion', amountCents: factura(quote).total_cents, withdrawnOn: diaMadrid(Date.now()) }, sesion);
  const pagada = async (): Promise<void> => {
    await aceptado(web)();
    await avisoDeStripe(web);
    await espera();
  };
  it('la administración registra que el banco ha retirado el cobro', async () => {
    const r = await probar(pagada, () => retirar(web));
    expect(r.fallos).toEqual([]);
    expect(negocioAll('SELECT 1 FROM cobros_retirados')).toHaveLength(1);
    expect(factura(web).status).toBe('issued');
  });
  it('se vuelve a pagar la factura de un cobro retirado', async () => {
    const r = await probar(
      async () => {
        await pagada();
        await bien(retirar(web));
      },
      () => transferencia(web),
    );
    expect(r.fallos).toEqual([]);
    expect(factura(web)).toMatchObject({ status: 'paid', payment_method: 'bank_transfer' });
  });
  it('el cobro activa los servicios y el aviso de que están activos llega', async () => {
    const r = await probar(aceptado(ia), () => avisoDeStripe(ia));
    expect(r.fallos).toEqual([]);
    expect(negocioAll("SELECT 1 FROM mail_log WHERE kind = 'services_active'")).toHaveLength(1);
  });
});

describe('Skyway se apaga mientras un cliente pide una ampliación', () => {
  const pedir = () => {
    const ws = cuenta(ia).id;
    const dueno = negocioGet<{ id: string }>("SELECT id FROM users WHERE workspace_id = ? AND role = 'owner'", ws)!.id;
    return api('POST', `/api/portal/accounts/${ws}/upgrades`, { externalId: 'ampliacion-1', items: [{ productId: ampliable, qty: 1 }] }, { ...portal, 'x-portal-user': dueno });
  };
  const enviados = () => negocioAll<{ status: string; envio_pendiente: number }>("SELECT status, envio_pendiente FROM quotes WHERE title = 'Ampliación de servicios'");
  it('la solicitud, su presupuesto y el correo salen una vez, repita o no la petición', async () => {
    const r = await probar(activo(ia, 1), pedir);
    expect(r.fallos).toEqual([]);
    expect(r.cortes).toBeGreaterThan(2);
    expect(enviados()).toEqual([{ status: 'sent', envio_pendiente: 0 }]);
    expect(negocioAll("SELECT 1 FROM mail_log WHERE kind = 'quote' AND status = 'sent'").length).toBeGreaterThan(0);
  });
  it('si el correo no responde, el presupuesto sale en cuanto vuelve, sin que nadie lo pida', async () => {
    arrancarCon(inicial);
    vi.setSystemTime(COMIENZO);
    await activo(ia, 1)();
    correo.fallar = true;
    expect((await pedir()).json.quote).toMatchObject({ status: 'sent' });
    expect(enviados()).toEqual([{ status: 'sent', envio_pendiente: 2 }]);
    correo.fallar = false;
    await quotesTick(Date.now());
    expect(enviados()).toEqual([{ status: 'sent', envio_pendiente: 0 }]);
    expect(negocioAll("SELECT 1 FROM mail_log WHERE kind = 'quote' AND status = 'sent'")).toHaveLength(1);
  });
});

describe('Skyway se apaga a mitad de la facturación y del impago', () => {
  // Contratado el 10 de febrero: el 1 de marzo sale la primera cuota, que vence, se avisa y suspende la cuenta.
  it('emite y envía la cuota del mes', async () => {
    const r = await probar(async () => {
      await activo(ia, 18)();
      vi.setSystemTime(Date.UTC(2027, 2, 1, 6));
    }, ciclo);
    expect(r.fallos).toEqual([]);
    expect(r.cortes).toBeGreaterThan(3);
    expect(negocioAll("SELECT 1 FROM workspace_invoices WHERE status = 'issued' AND emailed_at IS NOT NULL")).toHaveLength(1);
  });
  it('factura el resto de un presupuesto en dos pagos', async () => {
    const r = await probar(
      async () => {
        await aceptado(dosPagos)();
        await avisoDeStripe(dosPagos);
        await espera();
      },
      () => api('POST', `/api/quotes/${dosPagos}/balance-invoice`),
    );
    expect(r.fallos).toEqual([]);
  });

  /** Una factura emitida con un cargo puntual, además de la cuota. */
  const conCargo = (emitir: boolean, alTerminar: (id: string) => void) => async (): Promise<void> => {
    await activo(ia, 1)();
    await bien(api('POST', `/api/workspaces/${cuenta(ia).id}/charges`, { label: 'Hora de soporte', qty: 1, unitCents: 4000 }));
    const { invoice } = await bien(api('POST', `/api/workspaces/${cuenta(ia).id}/invoices/generate`, {}));
    if (emitir) await bien(api('PATCH', `/api/invoices/${invoice.id}`, { status: 'issued' }));
    await espera();
    alTerminar(invoice.id);
  };
  it('anula una factura: su cargo vuelve a estar pendiente', async () => {
    let id = '';
    const r = await probar(
      conCargo(true, (f) => (id = f)),
      () => api('PATCH', `/api/invoices/${id}`, { status: 'void' }),
    );
    expect(r.fallos).toEqual([]);
    expect(getInvoice(id)!.status).toBe('void');
    expect(negocioAll('SELECT status FROM pending_charges')).toEqual([{ status: 'pending' }]);
  });
  it('quita un cargo de un borrador: sale en la factura siguiente', async () => {
    let id = '';
    const r = await probar(
      conCargo(false, (f) => (id = f)),
      () => api('PATCH', `/api/invoices/${id}`, { lines: [{ label: 'Mantenimiento', qty: 1, unitCents: 3900 }] }),
    );
    expect(r.fallos).toEqual([]);
    expect(negocioAll('SELECT status FROM pending_charges')).toEqual([{ status: 'pending' }]);
  });

  const DIAS_HASTA_SUSPENDER = 62;
  it('suspende la cuenta por impago', async () => {
    const r = await probar(async () => {
      await activo(ia, DIAS_HASTA_SUSPENDER)();
      expect(cuenta(ia).dunning_stage).toBe(1);
      vi.setSystemTime(Date.now() + DIA);
    }, ciclo);
    expect(r.fallos).toEqual([]);
    expect(cuenta(ia)).toMatchObject({ dunning_stage: 2, ai_suspended: 1 });
  });
  it('una cuenta suspendida paga y vuelve a estar activa', async () => {
    let vencida = '';
    const r = await probar(
      async () => {
        await activo(ia, DIAS_HASTA_SUSPENDER + 1)();
        expect(cuenta(ia).dunning_stage).toBe(2);
        vencida = pendiente(ia);
      },
      () => api('PATCH', `/api/invoices/${vencida}`, { status: 'paid', paymentMethod: 'bank_transfer' }),
    );
    expect(r.fallos).toEqual([]);
    expect(cuenta(ia)).toMatchObject({ dunning_stage: 0, ai_suspended: 0 });
    expect(negocioGet('SELECT objetivo FROM cortes_impago WHERE workspace_id = ?', cuenta(ia).id)).toEqual({ objetivo: 'activo' });
  });
  it('sus servicios vuelven y el correo que se lo dice llega', async () => {
    docker.disponible = true;
    try {
      const avisos = () => negocioAll("SELECT 1 FROM mail_log WHERE kind = 'services_active' AND subject LIKE 'Servicio reactivado%' AND status = 'sent'").length;
      let vencida = '';
      const r = await probar(
        async () => {
          await activo(ia, DIAS_HASTA_SUSPENDER + 1)();
          await cortesImpagoTick();
          vencida = pendiente(ia);
        },
        () => api('PATCH', `/api/invoices/${vencida}`, { status: 'paid', paymentMethod: 'bank_transfer' }),
      );
      expect(r.fallos).toEqual([]);
      expect(r.cortes).toBeGreaterThan(5);
      expect(avisos()).toBeGreaterThan(0);
      expect(negocioAll('SELECT 1 FROM cortes_impago WHERE workspace_id = ?', cuenta(ia).id)).toHaveLength(0);
    } finally {
      docker.disponible = false;
    }
  });
});

describe('Skyway se apaga a mitad del fin de un contrato', () => {
  const corte = () => negocioGet('SELECT objetivo, motivo FROM cortes_impago WHERE workspace_id = ?', cuenta(ia).id);
  const cuotas = () => negocioAll<{ status: string }>('SELECT status FROM workspace_subscriptions WHERE workspace_id = ?', cuenta(ia).id).map((x) => x.status);
  /** Quien lo pide repite su petición: si ya estaba hecha, la respuesta es un aviso y no un fallo. */
  const pedir = (accion: () => Promise<unknown>) => async (): Promise<{ status: number }> => {
    await accion().catch((e: { status?: number }) => {
      if (e.status !== 409) throw e;
    });
    return { status: 200 };
  };

  it('lo termina hoy: cancela, corta y avisa una vez', async () => {
    const r = await probar(activo(ia, 3), pedir(() => ponerFinDeContrato(cuenta(ia).id, null)));
    expect(r.fallos).toEqual([]);
    expect(r.cortes).toBeGreaterThan(2);
    expect(finDeContrato(cuenta(ia).id)).not.toBeNull();
    expect([corte(), cuotas()]).toEqual([{ objetivo: 'suspendido', motivo: 'contrato' }, ['cancelled']]);
    expect(negocioAll("SELECT 1 FROM mail_log WHERE kind = 'legal_fin_contrato' AND status = 'sent'")).toHaveLength(1);
  });
  it('llega la fecha de fin', async () => {
    const r = await probar(
      async () => {
        await activo(ia, 3)();
        await ponerFinDeContrato(cuenta(ia).id, new Date(Date.now() + 2 * DIA).toISOString().slice(0, 10));
        await espera();
        vi.setSystemTime(Date.now() + 4 * DIA);
      },
      pedir(() => finesDeContratoTick(Date.now())),
    );
    expect(r.fallos).toEqual([]);
    expect([corte(), cuotas()]).toEqual([{ objetivo: 'suspendido', motivo: 'contrato' }, ['cancelled']]);
  });
  it('se deshace', async () => {
    const r = await probar(
      async () => {
        await activo(ia, 3)();
        await ponerFinDeContrato(cuenta(ia).id, null);
        await espera();
        await cortesImpagoTick();
        vi.setSystemTime(Date.now() + 2 * DIA);
      },
      pedir(() => deshacerFin(cuenta(ia).id)),
    );
    expect(r.fallos).toEqual([]);
    expect(finDeContrato(cuenta(ia).id)).toBeNull();
    expect([corte(), cuotas()]).toEqual([{ objetivo: 'activo', motivo: 'contrato' }, ['active']]);
  });
});
