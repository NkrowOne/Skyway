/**
 * Cobro con Stripe: la versión de la API va fijada en cada petición, las
 * altas llevan clave de idempotencia (y un corte de red se reintenta con la
 * misma) y la sesión «solo tarjeta» usa `allowed_payment_method_types`, que es
 * lo que admite Endive. Y el webhook avisa, sin tocar la factura, de las
 * devoluciones, las reclamaciones y las transferencias por otro importe.
 * Stripe es un doble de `fetch`.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { apuntarStripeCobro, closeDb, createInvoice, createWorkspaceRow, getInvoice, initDb, listAlerts, listWorkspaceAlerts, negocioGet, negocioRun, setSetting } from '../src/db';
import { STRIPE_API_VERSION, createStripeCheckout, ensureStripeCustomer } from '../src/stripe';
import { hmacSha256 } from '../src/util';

const WHSEC = 'whsec_avisos';
let app: FastifyInstance;

beforeAll(async () => {
  initDb();
  setSetting('stripeWebhookSecret', WHSEC);
  app = await buildApp();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

interface Peticion {
  url: string;
  headers: Record<string, string>;
  body: URLSearchParams;
}

/** Sustituye `fetch`: las `fallos` primeras peticiones se cortan (error de red) y el resto responden `respuesta`. */
function stripeFalso(respuesta: unknown, fallos = 0): Peticion[] {
  const vistas: Peticion[] = [];
  let n = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      vistas.push({ url, headers: { ...(init?.headers as Record<string, string>) }, body: new URLSearchParams(String(init?.body ?? '')) });
      if (n++ < fallos) throw new TypeError('fetch failed');
      return new Response(JSON.stringify(respuesta), { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
  return vistas;
}

const opcionesCobro = {
  amountCents: 14520,
  currency: 'EUR',
  invoiceNumber: 'F-2027-1',
  invoiceId: 'inv_x',
  successUrl: 'https://ejemplo.test/ok',
  cancelUrl: 'https://ejemplo.test/no',
};

describe('peticiones a Stripe', () => {
  it('fija la versión de la API, lleva clave de idempotencia y el id de factura en el PaymentIntent', async () => {
    const vistas = stripeFalso({ id: 'cs_1', url: 'https://checkout.stripe.test/cs_1' });
    await createStripeCheckout('sk_test_x', opcionesCobro);
    expect(vistas).toHaveLength(1);
    expect(vistas[0].headers['Stripe-Version']).toBe(STRIPE_API_VERSION);
    expect(vistas[0].headers['Idempotency-Key']).toMatch(/^skyway-/);
    expect(vistas[0].body.get('payment_intent_data[metadata][invoiceId]')).toBe('inv_x');
  });

  it('«solo tarjeta» usa allowed_payment_method_types y nunca payment_method_types', async () => {
    const vistas = stripeFalso({ id: 'cs_2', url: 'https://checkout.stripe.test/cs_2' });
    await createStripeCheckout('sk_test_x', { ...opcionesCobro, soloTarjeta: true });
    await createStripeCheckout('sk_test_x', {
      ...opcionesCobro,
      soloTarjeta: true,
      transferencia: { customer: 'cus_1', country: 'NL' },
    });
    expect(vistas[0].body.getAll('allowed_payment_method_types[0]')).toEqual(['card']);
    expect(vistas[1].body.get('allowed_payment_method_types[1]')).toBe('customer_balance');
    for (const v of vistas) expect([...v.body.keys()].some((k) => k.startsWith('payment_method_types'))).toBe(false);
  });

  it('un corte de red se reintenta una vez con la misma clave y los mismos parámetros', async () => {
    const vistas = stripeFalso({ id: 'cus_nuevo' }, 1);
    const r = await ensureStripeCustomer('sk_test_x', { existingId: null, name: 'Cliente', email: null, workspaceId: 'wsp_1' });
    expect(r).toEqual({ id: 'cus_nuevo', created: true });
    expect(vistas).toHaveLength(2);
    expect(vistas[1].headers['Idempotency-Key']).toBe(vistas[0].headers['Idempotency-Key']);
    expect(vistas[1].body.toString()).toBe(vistas[0].body.toString());
  });

  it('si la red falla dos veces, da un error de Stripe', async () => {
    stripeFalso({}, 2);
    await expect(createStripeCheckout('sk_test_x', opcionesCobro)).rejects.toThrow('No se pudo conectar con Stripe');
  });
});

/** Evento de webhook firmado. */
async function webhook(id: string, type: string, object: Record<string, unknown>): Promise<number> {
  const raw = JSON.stringify({ id, type, livemode: true, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const r = await app.inject({
    method: 'POST',
    url: '/api/webhooks/stripe',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${hmacSha256(WHSEC, `${t}.${raw}`)}` },
    payload: raw,
  });
  return r.statusCode;
}

const avisos = (tipo: string) => listAlerts({ limit: 500 }).filter((a) => a.type === tipo);

describe('avisos del webhook de Stripe', () => {
  it('una devolución avisa en la cuenta de la factura y no toca la factura', async () => {
    const ws = createWorkspaceRow('Cuenta Devolución');
    const inv = createInvoice({
      workspace_id: ws.id, period_start: 0, period_end: 1, status: 'paid', currency: 'EUR',
      subtotal_cents: 12000, tax_cents: 2520, tax_rate: 21, total_cents: 14520, lines: '[]', number: 'F-DEV-1',
    });
    const cargo = { id: 'ch_1', amount: 14520, amount_refunded: 14520, currency: 'eur', metadata: { invoiceId: inv.id } };
    expect(await webhook('evt_dev_1', 'charge.refunded', cargo)).toBe(200);
    // El mismo evento reenviado no duplica el aviso.
    expect(await webhook('evt_dev_1', 'charge.refunded', cargo)).toBe(200);
    const a = avisos('stripe_devolucion');
    expect(a).toHaveLength(1);
    expect(a[0].message).toContain('F-DEV-1');
    expect(a[0].message).toContain('145,20\u00a0€');
    expect(getInvoice(inv.id)!.status).toBe('paid');
  });

  /** Una factura pagada con tarjeta y ya cuadrada con su cargo. */
  function pagada(n: string) {
    const ws = createWorkspaceRow(`Cuenta ${n}`);
    const inv = createInvoice({
      workspace_id: ws.id, period_start: 0, period_end: 1, status: 'paid', currency: 'EUR',
      subtotal_cents: 3000, tax_cents: 630, tax_rate: 21, total_cents: 3630, lines: '[]', number: `F-${n}`,
    });
    apuntarStripeCobro({ invoice_id: inv.id, workspace_id: ws.id, session_id: `cs_${n}`, paid_at: Date.now() });
    negocioRun('UPDATE stripe_cobros SET charge_id = ?, payment_intent_id = ? WHERE session_id = ?', `ch_${n}`, `pi_${n}`, `cs_${n}`);
    const retirado = () => negocioGet<{ retirado: string | null }>('SELECT retirado FROM stripe_cobros WHERE session_id = ?', `cs_${n}`)!.retirado;
    return { ws, inv, retirado, disputa: { id: `dp_${n}`, charge: `ch_${n}`, payment_intent: `pi_${n}`, amount: 3630, currency: 'eur', reason: 'fraudulent' } };
  }
  const deDisputa = (texto: string) => avisos('stripe_disputa').filter((a) => a.message.includes(texto));

  it('una devolución deja anotado que ese dinero se ha ido, y la de un cobro duplicado no', async () => {
    const { inv, retirado } = pagada('DEV-2');
    // Con la sesión que pagó la factura se sabe cuál de los dos cobros es.
    negocioRun("UPDATE workspace_invoices SET stripe_session_id = 'cs_DEV-2' WHERE id = ?", inv.id);
    const cargo = { amount: 3630, amount_refunded: 3630, currency: 'eur', metadata: { invoiceId: inv.id } };
    await webhook('evt_dev_2', 'charge.refunded', { ...cargo, id: 'ch_otro', payment_intent: 'pi_otro' });
    expect(retirado()).toBeNull();
    await webhook('evt_dev_3', 'charge.refunded', { ...cargo, id: 'ch_DEV-2', payment_intent: 'pi_DEV-2' });
    expect(retirado()).toBe('devolucion');
  });

  it('una reclamación deja el pago en duda, y ganarla lo devuelve', async () => {
    const { disputa, retirado } = pagada('DIS-6');
    await webhook('evt_a_6', 'charge.dispute.created', { ...disputa, status: 'needs_response' });
    expect(retirado()).toBe('reclamacion');
    await webhook('evt_c_6', 'charge.dispute.closed', { ...disputa, status: 'won' });
    expect(retirado()).toBeNull();
    await webhook('evt_a_7', 'charge.dispute.created', { ...disputa, id: 'dp_7', status: 'needs_response' });
    await webhook('evt_c_7', 'charge.dispute.closed', { ...disputa, id: 'dp_7', status: 'lost' });
    expect(retirado()).toBe('perdida');
  });

  it('una reclamación dice de qué factura y cuenta es, el motivo y hasta cuándo se responde', async () => {
    const { ws, disputa } = pagada('DIS-1');
    const abierta = { ...disputa, status: 'needs_response', evidence_details: { due_by: Date.UTC(2027, 1, 9, 12) / 1000 } };
    expect(await webhook('evt_dis_1', 'charge.dispute.created', abierta)).toBe(200);
    expect(await webhook('evt_dis_1', 'charge.dispute.created', abierta)).toBe(200);
    const a = deDisputa('F-DIS-1');
    expect(a).toHaveLength(1);
    expect(listWorkspaceAlerts(ws.id).map((x) => x.id)).toContain(a[0].id);
    expect(a[0].message).toBe('Cuenta DIS-1 ha reclamado a su banco el pago de 36,30\u00a0€ de la factura F-DIS-1. Motivo: pago no reconocido. Puedes responder hasta el 9 de febrero de 2027.');
  });

  it('una reclamación de un cargo que Skyway no conoce avisa con el cargo', async () => {
    expect(await webhook('evt_dis_2', 'charge.dispute.created', { id: 'dp_9', charge: 'ch_9', amount: 3630, currency: 'eur', reason: 'fraudulent' })).toBe(200);
    expect(deDisputa('ch_9').map((a) => a.message)).toEqual([
      'El titular ha reclamado a su banco el pago de 36,30\u00a0€ del cargo ch_9 (sin factura de Skyway). Motivo: pago no reconocido.',
    ]);
  });

  it('una consulta del banco no dice que Stripe haya retenido el dinero', async () => {
    const { disputa } = pagada('DIS-3');
    expect(await webhook('evt_dis_3', 'charge.dispute.created', { ...disputa, reason: 'otro_codigo', status: 'warning_needs_response' })).toBe(200);
    const [a] = deDisputa('F-DIS-3');
    // Un motivo que aquí no se conoce no sale en inglés.
    expect(a.message).toBe('El banco de Cuenta DIS-3 ha solicitado información sobre el pago de 36,30\u00a0€ de la factura F-DIS-3. Motivo: sin especificar.');
    expect(a.explanation).toContain('no ha retenido');
  });

  it.each(['won', 'warning_closed'])('cerrada como «%s»: se resuelve su aviso y no sale otro', async (status) => {
    const { inv, disputa } = pagada(`DIS-${status}`);
    await webhook(`evt_a_${status}`, 'charge.dispute.created', { ...disputa, status: 'needs_response' });
    expect(await webhook(`evt_c_${status}`, 'charge.dispute.closed', { ...disputa, status })).toBe(200);
    const a = deDisputa(`F-DIS-${status}`);
    expect(a).toHaveLength(1);
    expect(a[0].resolved_at).not.toBeNull();
    expect(getInvoice(inv.id)!.status).toBe('paid');
  });

  it('perdida: se resuelve el aviso anterior y sale otro, una sola vez, sin tocar la factura', async () => {
    const { inv, disputa } = pagada('DIS-5');
    await webhook('evt_a_5', 'charge.dispute.created', { ...disputa, status: 'needs_response' });
    await webhook('evt_c_5', 'charge.dispute.closed', { ...disputa, status: 'lost' });
    expect(await webhook('evt_c_5', 'charge.dispute.closed', { ...disputa, status: 'lost' })).toBe(200);
    const abiertos = deDisputa('F-DIS-5').filter((a) => a.resolved_at === null);
    expect(deDisputa('F-DIS-5')).toHaveLength(2);
    expect(abiertos.map((a) => [a.title, a.message])).toEqual([
      ['Reclamación perdida en Stripe', 'El banco ha resuelto a favor de Cuenta DIS-5. Stripe ha devuelto 36,30\u00a0€ de la factura F-DIS-5.'],
    ]);
    expect(getInvoice(inv.id)!.status).toBe('paid');
  });

  it('una transferencia por menos importe dice cuánto falta', async () => {
    const ws = createWorkspaceRow('Cuenta Transferencia');
    const inv = createInvoice({
      workspace_id: ws.id, period_start: 0, period_end: 1, status: 'issued', currency: 'EUR',
      subtotal_cents: 3000, tax_cents: 630, tax_rate: 21, total_cents: 3630, lines: '[]', number: 'F-TR-1',
    });
    const pi = {
      id: 'pi_1', amount: 3630, currency: 'eur', metadata: { invoiceId: inv.id },
      next_action: { display_bank_transfer_instructions: { amount_remaining: 630 } },
    };
    expect(await webhook('evt_pf_1', 'payment_intent.partially_funded', pi)).toBe(200);
    const a = avisos('stripe_transferencia_incompleta');
    expect(a).toHaveLength(1);
    expect(a[0].message).toContain('F-TR-1');
    expect(a[0].message).toContain('6,30\u00a0€');
    expect(getInvoice(inv.id)!.status).toBe('issued');
  });

  it('el dinero sin aplicar avisa en la cuenta del cliente de Stripe', async () => {
    const ws = createWorkspaceRow('Cuenta Saldo');
    negocioRun('UPDATE workspaces SET stripe_customer_id = ? WHERE id = ?', 'cus_saldo', ws.id);
    expect(await webhook('evt_cb_1', 'cash_balance.funds_available', { object: 'cash_balance', customer: 'cus_saldo', available: { eur: 1000 } })).toBe(200);
    const a = avisos('stripe_saldo_sin_aplicar');
    expect(a).toHaveLength(1);
    expect(a[0].message).toContain('10,00\u00a0€');
  });

  it('un evento sin firma válida no avisa', async () => {
    const raw = JSON.stringify({ id: 'evt_x', type: 'charge.dispute.created', data: { object: { charge: 'ch_falso' } } });
    const r = await app.inject({
      method: 'POST',
      url: '/api/webhooks/stripe',
      headers: { 'content-type': 'application/json', 'stripe-signature': 't=1,v1=00' },
      payload: raw,
    });
    expect(r.statusCode).toBe(401);
    expect(avisos('stripe_disputa').some((a) => a.message.includes('ch_falso'))).toBe(false);
  });
});
