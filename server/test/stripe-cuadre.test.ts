/**
 * Finanzas n.º 3: cuadre de los cobros de Stripe. Al cobrar se apunta la
 * sesión y se piden a Stripe la comisión y el neto; el ingreso al banco llega
 * con `payout.paid`. Solo lectura: nunca cambia una factura. Stripe es un
 * doble de `fetch`.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createInvoice, createUser, createWorkspaceRow, getInvoice, initDb, insertApiToken, listAlerts, listStripeCobros, setSetting } from '../src/db';
import { conciliarCobroStripe } from '../src/routes/billing';
import { fijarFetchCuadreParaPruebas, repasarCuadreStripe } from '../src/stripecuadre';
import { hashPassword, hmacSha256, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const WHSEC = 'whsec_cuadre';
let app: FastifyInstance;
let admin: Record<string, string>;
const vistas: string[] = [];
/** Lo que responde el Stripe falso a cada ruta (por prefijo). */
const respuestas = new Map<string, { status: number; body: unknown }>();

async function asentar(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

async function webhook(type: string, object: Record<string, unknown>): Promise<number> {
  const raw = JSON.stringify({ id: `evt_${randomToken(4)}`, type, livemode: true, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const r = await app.inject({
    method: 'POST',
    url: '/api/webhooks/stripe',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${hmacSha256(WHSEC, `${t}.${raw}`)}` },
    payload: raw,
  });
  return r.statusCode;
}

function factura(cents: number) {
  const ws = createWorkspaceRow(`Cliente ${randomToken(3)}`);
  return createInvoice({
    workspace_id: ws.id,
    period_start: 0,
    period_end: 1,
    status: 'issued',
    number: `FRA-2026-${randomToken(2)}`,
    issued_at: Date.now(),
    currency: 'EUR',
    subtotal_cents: cents,
    tax_cents: 0,
    tax_rate: 0,
    total_cents: cents,
    lines: '[]',
  });
}

beforeAll(async () => {
  initDb();
  setSetting('stripeWebhookSecret', WHSEC);
  setSetting('stripeSecretKey', 'sk_live_cuadre');
  const u = createUser('admin@cuadre.test', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: u.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${secret}` };
  fijarFetchCuadreParaPruebas((async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    vistas.push(url);
    for (const [prefijo, r] of respuestas) {
      if (url.startsWith(`https://api.stripe.com/v1${prefijo}`)) {
        return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
      }
    }
    return new Response(JSON.stringify({ error: { message: 'No encontrado' } }), { status: 404 });
  }) as typeof fetch);
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  fijarFetchCuadreParaPruebas(null);
  await app.close();
  closeDb();
});

const sesionConMovimiento = (cs: string, ch: string, importe: number, comision: number) => ({
  id: cs,
  payment_intent: {
    id: `pi_${cs}`,
    latest_charge: { id: ch, balance_transaction: { id: `txn_${ch}`, amount: importe, fee: comision, net: importe - comision, currency: 'eur', available_on: 1_800_000_000 } },
  },
});

describe('cuadre de un cobro', () => {
  it('al cobrar apunta la sesión y guarda la comisión y el neto, sin tocar la factura', async () => {
    const inv = factura(12100);
    respuestas.set('/checkout/sessions/cs_uno', { status: 200, body: sesionConMovimiento('cs_uno', 'ch_uno', 12100, 199) });
    const r = conciliarCobroStripe({ id: 'cs_uno', client_reference_id: inv.id, metadata: { invoiceId: inv.id }, amount_total: 12100, currency: 'eur' });
    expect(r.result).toBe('pagada');
    await asentar();
    const [c] = listStripeCobros(0, Date.now() + 1000).filter((x) => x.session_id === 'cs_uno');
    expect(c).toMatchObject({ invoice_id: inv.id, charge_id: 'ch_uno', amount_cents: 12100, fee_cents: 199, net_cents: 11901, currency: 'EUR' });
    expect(vistas.some((u) => u.includes('expand%5B%5D=payment_intent.latest_charge.balance_transaction'))).toBe(true);
    expect(getInvoice(inv.id)!.total_cents).toBe(12100);
    // Repetir la conciliación no apunta otro cobro.
    conciliarCobroStripe({ id: 'cs_uno', client_reference_id: inv.id, metadata: { invoiceId: inv.id }, amount_total: 12100, currency: 'eur' });
    expect(listStripeCobros(0, Date.now() + 1000).filter((x) => x.session_id === 'cs_uno')).toHaveLength(1);
  });

  it('si Stripe aún no tiene el movimiento, el repaso lo completa después', async () => {
    const inv = factura(5000);
    respuestas.set('/checkout/sessions/cs_dos', { status: 200, body: { id: 'cs_dos', payment_intent: { id: 'pi_dos', latest_charge: null } } });
    conciliarCobroStripe({ id: 'cs_dos', client_reference_id: inv.id, metadata: { invoiceId: inv.id }, amount_total: 5000, currency: 'eur' });
    await asentar();
    let [c] = listStripeCobros(0, Date.now() + 1000).filter((x) => x.session_id === 'cs_dos');
    expect(c.fee_cents).toBeNull();
    expect(c.intentos).toBe(1);
    respuestas.set('/checkout/sessions/cs_dos', { status: 200, body: sesionConMovimiento('cs_dos', 'ch_dos', 5000, 95) });
    expect(await repasarCuadreStripe()).toBe(1);
    [c] = listStripeCobros(0, Date.now() + 1000).filter((x) => x.session_id === 'cs_dos');
    expect(c).toMatchObject({ fee_cents: 95, net_cents: 4905 });
  });
});

describe('ingreso al banco', () => {
  it('payout.paid marca los cobros que lleva', async () => {
    respuestas.set('/balance_transactions', {
      status: 200,
      body: { has_more: false, data: [{ id: 'txn_ch_uno', source: 'ch_uno' }, { id: 'txn_ch_dos', source: 'ch_dos' }, { id: 'txn_x', source: 'po_otro' }] },
    });
    expect(await webhook('payout.paid', { id: 'po_1', status: 'paid', arrival_date: 1_800_100_000 })).toBe(200);
    await asentar();
    const cobros = listStripeCobros(0, Date.now() + 1000);
    expect(cobros.filter((c) => c.payout_id === 'po_1')).toHaveLength(2);
    expect(cobros.find((c) => c.charge_id === 'ch_uno')).toMatchObject({ payout_status: 'paid', payout_arrival_at: 1_800_100_000_000 });
    expect(vistas.some((u) => u.includes('/balance_transactions?payout=po_1'))).toBe(true);
  });

  it('payout.failed avisa como crítico', async () => {
    expect(await webhook('payout.failed', { id: 'po_2', status: 'failed', failure_message: 'Cuenta cerrada' })).toBe(200);
    await asentar();
    const alerta = listAlerts({ limit: 50 }).find((a) => a.type === 'stripe_ingreso_fallido');
    expect(alerta).toBeTruthy();
    expect(alerta!.severity).toBe('critical');
  });
});

describe('informe del mes', () => {
  it('da cada cobro y los totales por moneda: bruto, comisión, neto e ingresado', async () => {
    const hoy = new Date();
    const r = await app.inject({ method: 'GET', url: `/api/accounting/stripe?year=${hoy.getFullYear()}&month=${hoy.getMonth() + 1}`, headers: admin });
    expect(r.statusCode).toBe(200);
    const j: Json = r.json();
    expect(j.cobros).toHaveLength(2);
    expect(j.totales).toEqual([{ currency: 'EUR', bruto: 17100, comision: 294, neto: 16806, ingresado: 16806, sinCuadrar: 0, retirado: 0 }]);
    expect((await app.inject({ method: 'GET', url: '/api/accounting/stripe?year=1999', headers: admin })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/accounting/stripe?year=2026' })).statusCode).toBe(401);
  });
});
