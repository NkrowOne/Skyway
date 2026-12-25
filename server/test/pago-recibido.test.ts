/**
 * Lo que se cuenta al llegar un pago (`pagorecibido.ts`): a la administración,
 * al cliente y en «Pendiente». Con el aviso repetido, el correo caído y el pago
 * que llega antes que la factura. Los apagados a mitad, en `cobro-apagados`.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Json = any;
type Correo = { to: string; subject: string; text: string; attachments?: { filename: string }[] };

const correo = vi.hoisted(() => ({ enviados: [] as Correo[], fallar: false, espera: null as Promise<void> | null }));
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: unknown, msg: Correo) => {
      if (correo.espera) await correo.espera;
      if (correo.fallar) throw new real.MailError('servidor caído');
      correo.enviados.push(msg);
    },
  };
});

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { DEFAULT_AUTOMATION, setBillingAutomation } from '../src/billingsettings';
import { savePortalSettings } from '../src/brandmail';
import { MotivoRetirada, registrarCobroRetirado } from '../src/cobroretirado';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { closeDb, createUser, getInvoice, initDb, insertApiToken, listAlerts, negocioAll, negocioGet, negocioRun, setSetting, updateInvoice, updateWorkspace } from '../src/db';
import { diaMadrid } from '../src/fechamadrid';
import { avisarPagoRecibido } from '../src/pagorecibido';
import { listarPendientes } from '../src/pendientes';
import { fijarFetchQontoParaPruebas, guardarClaveQonto } from '../src/qonto';
import { QuoteRow, acceptQuote, createQuote, getQuote, sendQuote } from '../src/quotes';
import { pendientesTick } from '../src/resumendiario';
import { enviarFacturasPendientes, programarEnvioFactura } from '../src/routes/billing';
import { sincronizarQonto } from '../src/transferencias';
import { hashPassword, hmacSha256, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

const HORA = 3_600_000;
const CLIENTE = 'ana@cliente.test';
const ADMIN = 'hola@nubimio.test';

let app: FastifyInstance;
let admin: Record<string, string> = {};
let web = '';
let movimientos: Record<string, unknown>[] = [];

const respuesta = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
async function api(method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: unknown): Promise<Json> {
  const r = await app.inject({ method, url, headers: { ...admin, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { payload: JSON.stringify(body) } : {}) });
  expect(r.statusCode, r.body).toBeLessThan(300);
  return r.json();
}
/** Deja terminar los correos, que salen en segundo plano. */
const respira = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
};

const PAGINA = { label: 'Página adicional', qty: 1, unitCents: 12_000, taxRate: 21, period: 'once' as const };

/** Presupuesto aceptado. Con `emitida`, con su factura; si no, en borrador. */
async function aceptado(emitida = true, lines: Json[] = [PAGINA]): Promise<QuoteRow> {
  await api('PUT', '/api/quotes/settings', { onAccept: emitida ? 'issue' : 'draft' });
  const q = createQuote({ customerName: 'Taller PRUEBA SL', email: CLIENTE, title: 'Ampliación de la web', lines }, 'admin');
  const enviado = (await sendQuote(q, { sendEmail: false }, 'admin')).quote;
  acceptQuote(
    enviado,
    { version: enviado.version, name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL },
    { via: 'client_link', ip: '', ua: '', userId: null },
  );
  await respira();
  correo.enviados.length = 0;
  return getQuote(q.id)!;
}

let evento = 0;
async function pagaConTarjeta(q: QuoteRow, id = `evt_${++evento}`): Promise<void> {
  const inv = getInvoice(q.deposit_invoice_id!)!;
  const raw = JSON.stringify({
    id,
    type: 'checkout.session.completed',
    livemode: true,
    data: { object: { id: `cs_live_${id}`, payment_status: 'paid', amount_total: inv.total_cents, currency: 'eur', metadata: { invoiceId: inv.id }, client_reference_id: inv.id } },
  });
  const t = Math.floor(Date.now() / 1000);
  const r = await app.inject({ method: 'POST', url: '/api/webhooks/stripe', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${hmacSha256('whsec_prueba', `${t}.${raw}`)}` }, payload: raw });
  expect(r.statusCode, r.body).toBe(200);
  await respira();
}
async function transfiere(cents: number, concepto: string): Promise<void> {
  const n = ++evento;
  movimientos = [
    { id: `tx-${n}`, amount_cents: cents, currency: 'EUR', side: 'credit', status: 'completed', clean_counterparty_name: 'Ana', reference: concepto, settled_at: new Date().toISOString(), updated_at: new Date(Date.now() + n * 1000).toISOString() },
  ];
  await sincronizarQonto();
  await respira();
}

const alCliente = () => correo.enviados.filter((c) => c.to === CLIENTE);
const aLaAdministracion = () => correo.enviados.filter((c) => c.to === ADMIN && c.subject.startsWith('Pago recibido'));
const abierta = (tipo: string, clave: string) => listAlerts({ openOnly: true, limit: 500 }).find((a) => a.type === tipo && a.dedupe_key === clave);
const porEnviar = (id: string) => negocioGet<{ n: number }>('SELECT envio_pendiente AS n FROM workspace_invoices WHERE id = ?', id)!.n;

beforeAll(async () => {
  initDb();
  configurarLegal();
  const u = createUser('admin@example.com', hashPassword('contraseña-de-prueba-1'), 'admin');
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: u.id, name: 'pruebas', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${secreto}` };
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio', taxId: '12345678Z', email: ADMIN, iban: 'ES91 2100 0418 4502 0005 1332' });
  setSmtpSettings({ host: '127.0.0.1', port: 25, from: ADMIN });
  savePortalSettings({ publicUrl: 'https://nubimio.test', supportEmail: ADMIN });
  setSetting('stripeSecretKey', 'sk_live_x');
  setSetting('stripeWebhookSecret', 'whsec_prueba');
  setSetting('qontoLogin', 'nubimio-1234');
  guardarClaveQonto('clave');
  setSetting('qontoBankAccountId', 'cta-1');
  setSetting('qontoCursor', String(Date.now()));
  fijarFetchQontoParaPruebas(async () => respuesta(200, { transactions: movimientos, meta: { next_page: null } }));
  vi.stubGlobal('fetch', vi.fn(async () => respuesta(404, { error: { message: 'no existe' } })));
  app = buildApp();
  await app.ready();
  web = (await api('POST', '/api/products', { category: 'web', taxRate: 21, name: 'Página web', priceCents: 20_000, provision: { kind: 'web' } })).product.id;
});
beforeEach(() => {
  setBillingAutomation({ ...DEFAULT_AUTOMATION, emailOnPaid: true });
  correo.enviados.length = 0;
  correo.fallar = false;
  correo.espera = null;
  movimientos = [];
});
afterAll(async () => {
  vi.unstubAllGlobals();
  fijarFetchQontoParaPruebas(null);
  await app.close();
  closeDb();
});

describe('llega el pago de un presupuesto', () => {
  it('el aviso conserva la moneda aceptada aunque cambie la fila del presupuesto', async () => {
    const q = await aceptado();
    avisarPagoRecibido({ ...q, paid_at: Date.now(), currency: 'USD' }, 'tarjeta');
    await respira();
    expect(aLaAdministracion()).toHaveLength(1);
    expect(aLaAdministracion()[0].text).toContain('145,20 €');
    expect(aLaAdministracion()[0].text).not.toContain('145,20 USD');
  });

  it('un anticipo de otra moneda bloquea la transferencia agrupada antes de pagar la otra factura', async () => {
    const emitida = await aceptado();
    const borrador = await aceptado(false);
    const factura = getInvoice(emitida.deposit_invoice_id!)!;
    negocioRun("UPDATE workspace_invoices SET currency = 'USD' WHERE id = ?", borrador.deposit_invoice_id);
    await transfiere(factura.total_cents, factura.number + ' ' + borrador.number);
    expect(abierta('qonto_otra_moneda', 'qonto:qonto_otra_moneda:tx-' + evento)).toBeTruthy();
    expect(getInvoice(factura.id)?.status).toBe('issued');
    expect(getQuote(borrador.id)?.paid_at).toBeNull();
    expect(aLaAdministracion()).toHaveLength(0);
  });

  it('con tarjeta: lo saben la administración y el cliente, una vez cada uno aunque Stripe repita el aviso', async () => {
    const q = await aceptado();
    await pagaConTarjeta(q, 'evt_repetido');
    await pagaConTarjeta(q, 'evt_repetido');
    const inv = getInvoice(q.deposit_invoice_id!)!;

    expect(aLaAdministracion()).toHaveLength(1);
    expect(aLaAdministracion()[0].subject).toContain(q.number);
    for (const dato of ['con tarjeta', '145,20 €', 'Página adicional', inv.number!]) expect(aLaAdministracion()[0].text).toContain(dato);

    expect(alCliente()).toHaveLength(1);
    const [c] = alCliente();
    expect(c.subject).toContain(`Pago recibido: factura ${inv.number}`);
    for (const dato of ['Hemos recibido tu pago', '145,20', 'Tarjeta', 'https://nubimio.test/clientes/facturas']) expect(c.text).toContain(dato);
    // Está pagada: ni datos para la transferencia ni enlace de pago.
    expect(c.text).not.toMatch(/IBAN|Pagar/);
    expect(c.attachments?.filter((a) => a.filename.endsWith('.pdf'))).toHaveLength(1);
    expect(inv.emailed_at).toBeTruthy();
  });

  it('por transferencia, con el número de la factura', async () => {
    const q = await aceptado();
    const inv = getInvoice(q.deposit_invoice_id!)!;
    await transfiere(inv.total_cents, inv.number!);
    expect(getInvoice(inv.id)!.status).toBe('paid');
    expect(aLaAdministracion()).toHaveLength(1);
    expect(aLaAdministracion()[0].text).toContain('por transferencia');
    expect(alCliente()).toHaveLength(1);
    expect(alCliente()[0].text).toContain('Transferencia');
  });

  it('antes de emitir la factura: la administración lo sabe ya y el cliente recibe un solo correo, al emitirla', async () => {
    setBillingAutomation({ emailOnIssue: true });
    const q = await aceptado(false);
    await transfiere(14_520, q.number);
    expect(getQuote(q.id)!.paid_at).toBeTruthy();
    expect(aLaAdministracion()).toHaveLength(1);
    expect(abierta('trabajo_pagado', `quote:${q.id}:trabajo`)).toBeTruthy();
    expect(alCliente()).toHaveLength(0);

    await api('PATCH', `/api/invoices/${q.deposit_invoice_id}`, { status: 'issued' });
    await respira();
    expect(getInvoice(q.deposit_invoice_id!)!.status).toBe('paid');
    // Ni la factura por un lado y la confirmación por otro, ni otro aviso a la administración.
    expect(alCliente().map((c) => c.subject)).toEqual([expect.stringContaining('Pago recibido')]);
    expect(aLaAdministracion()).toHaveLength(1);
  });

  it('registrado a mano: la administración ya lo sabe, el cliente no', async () => {
    const q = await aceptado();
    await api('POST', `/api/quotes/${q.id}/paid`, {});
    await respira();
    expect(aLaAdministracion()).toHaveLength(0);
    expect(alCliente()).toHaveLength(1);
    expect(abierta('trabajo_pagado', `quote:${q.id}:trabajo`)).toBeTruthy();
  });

  it('de una web: el primer correo del alta ya confirma el pago, y no hay trabajo a mano', async () => {
    const q = await aceptado(true, [{ label: 'Página web', qty: 1, unitCents: 20_000, taxRate: 21, period: 'once', productId: web }]);
    await pagaConTarjeta(q);
    expect(aLaAdministracion()).toHaveLength(1);
    expect(aLaAdministracion()[0].text).not.toContain('Por hacer');
    expect(alCliente().filter((c) => c.subject.startsWith('Pago recibido'))).toHaveLength(0);
    expect(abierta('trabajo_pagado', `quote:${q.id}:trabajo`)).toBeUndefined();
  });

  it('un traslado de dominio tiene su propia fila en «Pendiente»: no sale dos veces', async () => {
    const q = await aceptado(true, [PAGINA, { label: 'Traslado del dominio .com, con un año de renovación', qty: 1, unitCents: 1_500, taxRate: 21, period: 'once' }]);
    await pagaConTarjeta(q);
    expect(abierta('trabajo_pagado', `quote:${q.id}:trabajo`)?.message).toBe('Taller PRUEBA SL: Página adicional');
    const solo = await aceptado(true, [{ label: 'Traslado del dominio .com, con un año de renovación', qty: 1, unitCents: 1_500, taxRate: 21, period: 'once' }]);
    await pagaConTarjeta(solo);
    expect(abierta('trabajo_pagado', `quote:${solo.id}:trabajo`)).toBeUndefined();
    expect((await listarPendientes({ ahora: Date.now() })).pendientes.filter((p) => p.id === `traslado:${solo.id}`)).toHaveLength(1);
  });

  it('sin activarlo, el cliente no recibe nada; la administración sí', async () => {
    setBillingAutomation({ emailOnPaid: false });
    const q = await aceptado();
    await pagaConTarjeta(q);
    expect(alCliente()).toHaveLength(0);
    expect(aLaAdministracion()).toHaveLength(1);
  });

  it('el pago pasa al historial al día siguiente; el trabajo sigue en «Pendiente» hasta que alguien lo resuelve', async () => {
    const q = await aceptado();
    await pagaConTarjeta(q);
    await pendientesTick(new Date());
    expect(abierta('quote_paid', `quote:${q.id}:paid`)).toBeTruthy();
    await pendientesTick(new Date(Date.now() + 25 * HORA));
    expect(abierta('quote_paid', `quote:${q.id}:paid`)).toBeUndefined();
    const enBandeja = async () => (await listarPendientes({ ahora: Date.now() })).pendientes.find((p) => p.titulo === `Trabajo pagado pendiente: ${q.number}`);
    expect((await enBandeja())?.detalle).toContain('Página adicional');
    await api('POST', `/api/alerts/${abierta('trabajo_pagado', `quote:${q.id}:trabajo`)!.id}/resolve`, {});
    expect(await enBandeja()).toBeUndefined();
  });
});

describe('el correo al cliente no sale a la primera', () => {
  it('se repite hasta que sale; avisa a la tercera y retira el aviso al salir', async () => {
    const q = await aceptado();
    const clave = `invoice:${q.deposit_invoice_id}:email_failed`;
    correo.fallar = true;
    await pagaConTarjeta(q);
    await enviarFacturasPendientes();
    expect(abierta('invoice_email_failed', clave)).toBeUndefined();
    await enviarFacturasPendientes();
    expect(abierta('invoice_email_failed', clave)?.title).toContain('confirmar al cliente el pago');

    correo.fallar = false;
    await enviarFacturasPendientes();
    expect(alCliente()).toHaveLength(1);
    expect(abierta('invoice_email_failed', clave)).toBeUndefined();
    await enviarFacturasPendientes(Date.now() + 48 * HORA);
    expect(alCliente()).toHaveLength(1);
  });

  it('la primera hora, en cada pasada; después, cada hora y durante un día', async () => {
    const q = await aceptado();
    correo.fallar = true;
    await pagaConTarjeta(q);
    const id = q.deposit_invoice_id!;
    for (let i = 0; i < 5; i++) await enviarFacturasPendientes();
    expect(porEnviar(id)).toBe(7);
    await enviarFacturasPendientes();
    expect(porEnviar(id)).toBe(7);
    let horas = 0;
    while (porEnviar(id) > 0 && horas < 100) await enviarFacturasPendientes(Date.now() + ++horas * HORA + 60_000);
    expect(horas).toBe(22);
    expect(abierta('invoice_email_failed', `invoice:${id}:email_failed`)).toBeTruthy();
  });

  it('sin dirección de facturación no se repite: avisa a la primera', async () => {
    const q = await aceptado();
    negocioRun('UPDATE workspaces SET billing_email = NULL WHERE id = ?', q.workspace_id);
    await pagaConTarjeta(q);
    expect(porEnviar(q.deposit_invoice_id!)).toBe(0);
    expect(abierta('invoice_email_failed', `invoice:${q.deposit_invoice_id}:email_failed`)?.message).toContain('no tiene email de facturación');
  });

  it('se paga mientras sale la factura: la confirmación no se pierde', async () => {
    const q = await aceptado();
    let soltar = () => undefined as void;
    correo.espera = new Promise<void>((r) => (soltar = r));
    programarEnvioFactura(q.deposit_invoice_id!);
    await pagaConTarjeta(q);
    correo.espera = null;
    soltar();
    await respira();
    await enviarFacturasPendientes();
    expect(alCliente().map((c) => c.subject.split(':')[0])).toEqual([expect.stringMatching(/^Factura /), 'Pago recibido']);
  });
});

it('de una factura corregida no se dice un importe que no es el pagado', async () => {
  const q = await aceptado();
  const inv = getInvoice(q.deposit_invoice_id!)!;
  const { invoice } = await api('POST', `/api/invoices/${inv.id}/rectify`, { reason: 'Descuento acordado', lines: [{ label: 'Página adicional', qty: 1, unitCents: 10_000, taxRate: 21 }] });
  await api('PATCH', `/api/invoices/${invoice.id}`, { status: 'issued' });
  await api('PATCH', `/api/invoices/${inv.id}`, { status: 'paid', paymentMethod: 'cash' });
  await respira();
  const pagos = alCliente().filter((c) => c.subject.startsWith('Pago recibido'));
  expect(pagos).toHaveLength(1);
  expect(pagos[0].text).not.toContain('145,20');
  expect(pagos[0].text).toContain('Efectivo');
  expect(negocioAll("SELECT 1 FROM workspace_invoices WHERE envio_pendiente > 0 AND envio_motivo = 'pago' AND id = ?", inv.id)).toHaveLength(0);
});

describe('el banco devuelve el pago al cliente', () => {
  /** Factura pagada y devuelta; el correo que se le envía al pedirle otra vez el pago. */
  async function correoTras(motivo: MotivoRetirada, lines: Json[], preparar: (q: QuoteRow) => void = () => undefined): Promise<Correo> {
    const q = await aceptado(true, lines);
    if (motivo === 'reclamacion') await pagaConTarjeta(q);
    else await transfiere(14_520, q.number);
    const inv = getInvoice(q.deposit_invoice_id!)!;
    updateInvoice(inv.id, { stripe_url: 'https://checkout.stripe.test/cs_antigua' });
    const r = registrarCobroRetirado(inv.id, { motivo, importeCents: 14_520, dia: diaMadrid(Date.now()) }, String);
    expect(r).toMatchObject({ ok: true, invoice: { status: 'issued', stripe_url: null } });
    negocioRun('UPDATE workspace_invoices SET due_at = ? WHERE id = ?', Date.UTC(2027, 1, 10, 11), inv.id);
    // Un enlace de tarjeta creado después no se ofrece en este correo.
    updateInvoice(inv.id, { stripe_url: 'https://checkout.stripe.test/cs_nueva' });
    preparar(q);
    correo.enviados.length = 0;
    await api('POST', `/api/invoices/${inv.id}/email`);
    const [c] = alCliente();
    return { ...c, text: c.text.replace(/\s+/g, ' ').replaceAll(inv.number!, 'FRA') };
  }

  it('con tarjeta: el texto de Legal, por transferencia y con las tres fechas', async () => {
    const c = await correoTras('reclamacion', [{ ...PAGINA, label: 'Página web', productId: web }]);
    expect(c.subject).toMatch(/^Pago devuelto de tu factura FRA/);
    expect(c.attachments!.filter((a) => a.filename.endsWith('.pdf'))).toHaveLength(1);
    expect(c.text).toContain('Tu banco nos ha retirado el pago con tarjeta de la factura FRA, de 145,20 €, correspondiente a «Página web». El servicio se ha prestado, así que la factura vuelve a estar pendiente.');
    expect(c.text).toContain('Puedes pagarla por transferencia hasta el 10 de febrero de 2027 con los datos del resumen.');
    expect(c.text).toContain('Si no reconoces el cobro o no estás de acuerdo con la factura, responde a este correo. Mientras lo revisamos, tu servicio seguirá activo.');
    expect(c.text).toContain('el 24 de febrero de 2027 se detendrán tu web y el acceso a tu correo, y el 26 de marzo de 2027 terminará el contrato. Desde entonces tendrás 30 días para descargar tus datos.');
    expect(c.text).toContain('ES91 2100 0418 4502 0005 1332');
    expect(c.text).not.toContain('checkout.stripe.test');
  });

  it.each([
    ['un trabajo suelto', () => PAGINA, () => undefined],
    ['una cuenta exenta de la suspensión', () => ({ ...PAGINA, productId: web }), (q: QuoteRow) => updateWorkspace(q.workspace_id!, { dunning_exempt: 1 })],
  ])('por transferencia, de %s: no anuncia una suspensión que no va a ocurrir', async (_, linea, preparar) => {
    const c = await correoTras('transferencia_devuelta', [linea()], preparar);
    expect(c.text).toContain('El banco nos ha retirado la transferencia con la que pagaste la factura FRA, de 145,20 €');
    expect(c.text).toContain('Si no estás de acuerdo con la factura, responde a este correo.');
    expect(c.text).not.toContain('se detendrán');
  });
});
