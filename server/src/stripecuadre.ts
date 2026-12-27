/**
 * Cuadre de los cobros de Stripe (encargo de Finanzas n.º 3): por cada cobro
 * imputado a una factura, lo que Stripe se queda (comisión), lo que llega
 * (neto) y en qué ingreso al banco (payout). Sin esto, la contabilidad ve
 * 121 € cobrados y el banco 118,32 €, y la comisión no entra como gasto.
 *
 * - Al cobrar (`conciliarCobroStripe`, desde el webhook o el enlace) se apunta
 *   la sesión y, en segundo plano, se pide a Stripe la balance transaction del
 *   cargo (`payment_intent.latest_charge.balance_transaction`).
 * - Si Stripe no responde o aún no la tiene (una transferencia tarda), un
 *   repaso cada 15 minutos lo vuelve a intentar, hasta 20 veces.
 * - El evento `payout.paid` dice qué cargos van en cada ingreso al banco: se
 *   piden las balance transactions de ese payout. `payout.failed` avisa.
 *
 * Solo lee de Stripe: nunca cambia una factura ni mueve dinero. Las
 * devoluciones y reclamaciones las avisa `stripeavisos.ts`.
 */
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { getStripeSecretKey } from './company';
import {
  StripeCobroRow,
  actualizarStripeCobro,
  apuntarStripeCobro,
  asignarPayoutStripeCobros,
  getInvoice,
  stripeCobrosSinCuadre,
  trasGuardar,
} from './db';
import { siActivo } from './esperavigia';
import { STRIPE_API_VERSION } from './stripe';

const STRIPE_API = 'https://api.stripe.com/v1';
const MAX_INTENTOS = 20;
const REPASO_MS = 15 * 60_000;
const ID_RE = /^[A-Za-z0-9_]+$/;

/** Para las pruebas: el `fetch` con el que se habla con Stripe. */
let pedir: typeof fetch = (...a) => fetch(...a);
export function fijarFetchCuadreParaPruebas(f: typeof fetch | null): void {
  pedir = f ?? ((...a) => fetch(...a));
}

async function getStripe(secret: string, ruta: string): Promise<any> {
  const res = await pedir(`${STRIPE_API}${ruta}`, {
    headers: { Authorization: `Bearer ${secret}`, 'Stripe-Version': STRIPE_API_VERSION },
    signal: AbortSignal.timeout(15_000),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || `Stripe respondió HTTP ${res.status}`);
  return body;
}

function entero(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;
}

/**
 * Pide a Stripe la comisión y el neto de un cobro apuntado. Devuelve true si
 * quedó cuadrado. Los fallos se anotan en la fila y los repite el repaso.
 */
export async function completarCuadre(cobro: StripeCobroRow, secret = getStripeSecretKey()): Promise<boolean> {
  if (!secret || cobro.fee_cents !== null) return cobro.fee_cents !== null;
  if (!ID_RE.test(cobro.session_id)) return false;
  try {
    // El cobro de una renovación con la tarjeta guardada no tiene sesión: su referencia es el propio pago.
    const directo = cobro.session_id.startsWith('pi_');
    const q = new URLSearchParams({ 'expand[]': `${directo ? '' : 'payment_intent.'}latest_charge.balance_transaction` });
    const s = await getStripe(secret, `/${directo ? 'payment_intents' : 'checkout/sessions'}/${encodeURIComponent(cobro.session_id)}?${q.toString()}`);
    const pi = directo ? s : s?.payment_intent;
    const charge = pi && typeof pi === 'object' ? pi.latest_charge : null;
    const bt = charge && typeof charge === 'object' ? charge.balance_transaction : null;
    if (!bt || typeof bt !== 'object' || entero(bt.fee) === null || entero(bt.net) === null) {
      // Aún sin movimiento en el saldo (p. ej. una transferencia que no ha llegado).
      actualizarStripeCobro(cobro.id, { intentos: cobro.intentos + 1, ultimo_error: 'Stripe todavía no tiene el movimiento del cobro.' });
      return false;
    }
    actualizarStripeCobro(cobro.id, {
      payment_intent_id: typeof pi.id === 'string' ? pi.id : null,
      charge_id: typeof charge.id === 'string' ? charge.id : null,
      balance_transaction_id: typeof bt.id === 'string' ? bt.id : null,
      currency: typeof bt.currency === 'string' ? bt.currency.toUpperCase() : null,
      amount_cents: entero(bt.amount),
      fee_cents: entero(bt.fee),
      net_cents: entero(bt.net),
      available_at: entero(bt.available_on) !== null ? entero(bt.available_on)! * 1000 : null,
      ultimo_error: null,
      intentos: cobro.intentos + 1,
    });
    return true;
  } catch (err) {
    actualizarStripeCobro(cobro.id, { intentos: cobro.intentos + 1, ultimo_error: (err instanceof Error ? err.message : String(err)).slice(0, 300) });
    return false;
  }
}

/** Apunta un cobro recién imputado y pide su cuadre sin esperar. */
export function apuntarCobroStripe(invoiceId: string, sessionId: string): void {
  try {
    const inv = getInvoice(invoiceId);
    const cobro = apuntarStripeCobro({ invoice_id: invoiceId, workspace_id: inv?.workspace_id ?? null, session_id: sessionId, paid_at: inv?.paid_at ?? Date.now() });
    trasGuardar(() => void completarCuadre(cobro).catch(() => undefined));
  } catch {
    // El cuadre nunca puede romper el registro del cobro.
  }
}

/** Repasa los cobros sin cuadrar. Devuelve cuántos ha cuadrado. */
export async function repasarCuadreStripe(): Promise<number> {
  const secret = getStripeSecretKey();
  if (!secret) return 0;
  let n = 0;
  for (const c of stripeCobrosSinCuadre(20, MAX_INTENTOS)) {
    if (await completarCuadre(c, secret)) n++;
    else if (c.intentos + 1 >= MAX_INTENTOS) {
      fireAlert({
        severity: 'warning',
        type: 'stripe_cuadre_pendiente',
        title: 'Cobro de Stripe sin comisión conocida',
        message: `No se ha podido saber la comisión ni el neto del cobro de la sesión ${c.session_id}.`,
        explanation: 'Consulta el cobro en el panel de Stripe y registra manualmente la comisión como gasto.',
        dedupeKey: `stripe:cuadre:${c.id}`,
      });
    }
  }
  return n;
}

export function iniciarRepasoCuadreStripe(): void {
  setInterval(() => void siActivo(repasarCuadreStripe).catch(() => undefined), REPASO_MS).unref();
}

/**
 * `payout.paid` / `payout.failed`: qué cargos van en ese ingreso al banco. Se
 * leen sus balance transactions (paginadas de 100 en 100, hasta 2000).
 */
export async function ingresoStripe(event: { id?: unknown; type: string; data?: { object?: any } }): Promise<number> {
  const payout = event.data?.object;
  const payoutId = typeof payout?.id === 'string' && ID_RE.test(payout.id) ? (payout.id as string) : null;
  if (!payoutId) return 0;
  if (event.type === 'payout.failed') {
    fireAlert({
      severity: 'critical',
      type: 'stripe_ingreso_fallido',
      title: 'Stripe no ha podido ingresar el dinero en el banco',
      message: `El ingreso ${payoutId} ha fallado${typeof payout.failure_message === 'string' ? `: ${payout.failure_message.slice(0, 200)}` : ''}.`,
      explanation: 'Revisa la cuenta bancaria en el panel de Stripe. El dinero sigue en el saldo de Stripe.',
      dedupeKey: `stripe:payout:${payoutId}`,
    });
    return 0;
  }
  const secret = getStripeSecretKey();
  if (!secret) return 0;
  const llegada = entero(payout.arrival_date);
  const estado = typeof payout.status === 'string' ? payout.status : 'paid';
  const cargos: string[] = [];
  let despues: string | null = null;
  for (let pagina = 0; pagina < 20; pagina++) {
    const q = new URLSearchParams({ payout: payoutId, limit: '100' });
    if (despues) q.set('starting_after', despues);
    const r = await getStripe(secret, `/balance_transactions?${q.toString()}`);
    const datos: any[] = Array.isArray(r?.data) ? r.data : [];
    for (const bt of datos) {
      const fuente = typeof bt?.source === 'string' ? bt.source : typeof bt?.source?.id === 'string' ? bt.source.id : null;
      if (fuente && (fuente.startsWith('ch_') || fuente.startsWith('py_'))) cargos.push(fuente);
    }
    const ultimo = datos[datos.length - 1];
    if (!r?.has_more || typeof ultimo?.id !== 'string') break;
    despues = ultimo.id;
  }
  const n = asignarPayoutStripeCobros(cargos, { id: payoutId, arrival_at: llegada !== null ? llegada * 1000 : null, status: estado });
  auditSystem('stripe_ingreso_banco', `${payoutId} · ${n} cobro(s)`);
  return n;
}

export const EVENTOS_INGRESO_STRIPE = ['payout.paid', 'payout.failed'] as const;
export function esEventoIngresoStripe(tipo: unknown): tipo is (typeof EVENTOS_INGRESO_STRIPE)[number] {
  return typeof tipo === 'string' && (EVENTOS_INGRESO_STRIPE as readonly string[]).includes(tipo);
}
