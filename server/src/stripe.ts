/**
 * Cliente mínimo de Stripe para cobrar facturas: crea una Checkout Session de
 * pago único y verifica la firma de los webhooks. Sin dependencias: usa la API
 * REST de Stripe con `fetch` (form-urlencoded, como espera Stripe).
 *
 * Todo es opcional: si no hay clave configurada, la ruta lo indica y sigue
 * ofreciéndose la transferencia bancaria. Nunca se registran las claves.
 */
import { getSetting } from './db';
import { hmacSha256, randomToken, safeEqual } from './util';

export const STRIPE_API = 'https://api.stripe.com/v1';

/**
 * Versión de la API de Stripe fijada en cada petición (cabecera
 * `Stripe-Version`). Sin ella manda la versión por defecto de la cuenta, que
 * en una cuenta nueva es la última: Endive (2026-09-30) quitó
 * `payment_method_types` de Checkout y la sesión «solo tarjeta» respondía 400.
 * Los webhooks llegan con la versión que tenga el endpoint en el panel de
 * Stripe: créalo con esta misma.
 */
export const STRIPE_API_VERSION = '2026-12-16.endive';

/** Cabeceras comunes: la clave y la versión fijada. */
export function cabeceras(secretKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${secretKey}`, 'Stripe-Version': STRIPE_API_VERSION, ...extra };
}

/**
 * POST a Stripe con clave de idempotencia. Si la red falla (no hay respuesta),
 * se reintenta una vez con la MISMA clave y los mismos parámetros: Stripe
 * devuelve el objeto de la primera petición si llegó a crearlo, en vez de un
 * segundo cliente o una segunda sesión de cobro.
 */
async function postIdempotente(secretKey: string, ruta: string, params: URLSearchParams): Promise<Response> {
  const clave = `skyway-${randomToken(16)}`;
  const enviar = () =>
    fetch(`${STRIPE_API}${ruta}`, {
      method: 'POST',
      headers: cabeceras(secretKey, { 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': clave }),
      body: params.toString(),
      signal: AbortSignal.timeout(15_000),
    });
  try {
    return await enviar();
  } catch {
    try {
      return await enviar();
    } catch (err: any) {
      throw new StripeError(`No se pudo conectar con Stripe: ${err?.message || 'error de red'}`);
    }
  }
}

export class StripeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StripeError';
  }
}

export interface StripeCheckoutOpts {
  amountCents: number;
  currency: string;
  invoiceNumber: string;
  invoiceId: string;
  successUrl: string;
  cancelUrl: string;
  customerEmail?: string | null;
  /**
   * Solo tarjeta (`allowed_payment_method_types[]=card`). Lo pide el Área de clientes,
   * cuyo botón es «Pagar con tarjeta»: sin esto Stripe ofrece también métodos
   * diferidos (adeudo SEPA) cuya sesión queda «complete» días antes de cobrarse.
   */
  soloTarjeta?: boolean;
  /**
   * Transferencia bancaria de Stripe (saldo del cliente): Stripe da al cliente un
   * IBAN virtual y una referencia, y concilia solo. Exige `customer`. Con
   * `soloTarjeta`, los métodos quedan en tarjeta + transferencia (nunca adeudo).
   */
  transferencia?: { customer: string; country: TransferCountry } | null;
}

/**
 * Países con IBAN virtual de Stripe para la transferencia europea. España no:
 * Stripe retira los IBAN españoles (aviso de Stripe sobre los VBAN de España).
 */
export const TRANSFER_COUNTRIES = ['BE', 'DE', 'FR', 'IE', 'NL'] as const;
export type TransferCountry = (typeof TRANSFER_COUNTRIES)[number];

export interface StripeBankTransferSettings {
  enabled: boolean;
  country: TransferCountry;
}

/**
 * Transferencia por Stripe: RETIRADA. Stripe solo da IBAN virtuales de otros
 * países, y a un negocio de aquí le da más confianza pagar a un IBAN español:
 * la transferencia va a la cuenta propia (Qonto) y la concilia
 * `transferencias.ts`. Queda siempre apagada aunque el ajuste antiguo siga
 * guardado; el código que la usaba se mantiene para leer un cobro que ya
 * estuviera en curso.
 */
export function getStripeBankTransfer(): StripeBankTransferSettings {
  const country = (getSetting('stripeBankTransferCountry') ?? '').toUpperCase();
  return {
    enabled: false,
    country: (TRANSFER_COUNTRIES as readonly string[]).includes(country) ? (country as TransferCountry) : 'NL',
  };
}

/**
 * Monedas SIN subdivisión decimal: su unidad mínima es la unidad, no la centésima.
 * Stripe siempre espera el importe en la unidad mínima, así que para estas hay que
 * enviar euros/yenes enteros; mandar los «céntimos» cobraría 100 veces la factura.
 * (Lista de Stripe: zero-decimal currencies.)
 */
const ZERO_DECIMAL = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'JPY', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);

/**
 * Convierte el importe interno (siempre en céntimos) a la unidad mínima que espera
 * Stripe para esa moneda. Se usa tanto al crear el cobro como al conciliar el
 * webhook, para comparar peras con peras.
 */
export function stripeAmount(cents: number, currency: string): number {
  return ZERO_DECIMAL.has(currency.toUpperCase()) ? Math.round(cents / 100) : Math.round(cents);
}

/** Crea una Checkout Session de pago único para una factura. Devuelve {id, url}. */
export async function createStripeCheckout(secretKey: string, opts: StripeCheckoutOpts): Promise<{ id: string; url: string }> {
  if (!secretKey) throw new StripeError('No hay ninguna clave secreta de Stripe configurada.');
  if (opts.amountCents <= 0) throw new StripeError('La factura no tiene importe a cobrar.');
  const params = new URLSearchParams();
  params.set('mode', 'payment');
  params.set('success_url', opts.successUrl);
  params.set('cancel_url', opts.cancelUrl);
  params.set('client_reference_id', opts.invoiceId);
  params.set('metadata[invoiceId]', opts.invoiceId);
  // También en el PaymentIntent: las devoluciones, las reclamaciones y las
  // transferencias incompletas llegan sobre él (o su cargo), no sobre la sesión.
  params.set('payment_intent_data[metadata][invoiceId]', opts.invoiceId);
  params.set('line_items[0][quantity]', '1');
  params.set('line_items[0][price_data][currency]', opts.currency.toLowerCase());
  params.set('line_items[0][price_data][unit_amount]', String(stripeAmount(opts.amountCents, opts.currency)));
  params.set('line_items[0][price_data][product_data][name]', `Factura ${opts.invoiceNumber}`);
  // `customer_email` y `customer` son excluyentes en Stripe: con cliente, el correo ya va en él.
  if (opts.customerEmail && !opts.transferencia) params.set('customer_email', opts.customerEmail);
  if (opts.transferencia) {
    params.set('customer', opts.transferencia.customer);
    params.set('payment_method_options[customer_balance][funding_type]', 'bank_transfer');
    params.set('payment_method_options[customer_balance][bank_transfer][type]', 'eu_bank_transfer');
    params.set('payment_method_options[customer_balance][bank_transfer][eu_bank_transfer][country]', opts.transferencia.country);
    // Con métodos dinámicos Stripe enseña lo que esté activo en el Dashboard.
    // Solo tarjeta + transferencia cuando se pide `soloTarjeta`: así nunca
    // entra un adeudo SEPA. `allowed_payment_method_types` filtra los métodos
    // activos (Endive ya no admite `payment_method_types` en Checkout).
    if (opts.soloTarjeta) {
      params.set('allowed_payment_method_types[0]', 'card');
      params.set('allowed_payment_method_types[1]', 'customer_balance');
    }
  } else if (opts.soloTarjeta) {
    params.set('allowed_payment_method_types[0]', 'card');
  }

  const res = await postIdempotente(secretKey, '/checkout/sessions', params);
  const body: any = await res.json().catch(() => ({}));
  if (res.status === 401) throw new StripeError('Stripe rechazó la clave secreta (401).');
  if (!res.ok) throw new StripeError(body?.error?.message || `Stripe respondió HTTP ${res.status}`);
  if (!body?.id || !body?.url) throw new StripeError('Stripe no devolvió una sesión de pago válida.');
  return { id: body.id, url: body.url };
}

/** Estado de una Checkout Session: `open` admite pago; `complete` ya se cerró (pagada o cobrándose); `expired` caducó. */
export type StripeCheckoutStatus = 'open' | 'complete' | 'expired';

/** Lo que se lee de una Checkout Session existente (`retrieveStripeCheckout`). */
export interface StripeCheckoutSession {
  id: string;
  status: StripeCheckoutStatus;
  url: string | null;
  /** `paid` solo cuando el dinero está cobrado; una sesión `complete` puede seguir en `unpaid` (método diferido). */
  paymentStatus: string | null;
  amountTotal: number | null;
  currency: string | null;
  clientReferenceId: string | null;
  metadata: { invoiceId?: string } | null;
  /**
   * Estado del PaymentIntent (`processing`, `succeeded`, `requires_payment_method`…).
   * Distingue un pago diferido en curso de uno que ha fallado: los dos dejan la
   * sesión `complete` y `unpaid`.
   */
  paymentIntentStatus: string | null;
}

/**
 * Consulta una Checkout Session existente. Sirve para no reutilizar un enlace
 * caducado (Stripe cierra las sesiones a las 24 h y un enlace guardado más
 * tiempo lleva a una página de error) y para saber si una sesión cerrada ya se
 * ha cobrado. El id va en la ruta ya codificado; el PaymentIntent se pide
 * expandido para conocer su estado.
 */
export async function retrieveStripeCheckout(secretKey: string, sessionId: string): Promise<StripeCheckoutSession> {
  if (!secretKey) throw new StripeError('No hay ninguna clave secreta de Stripe configurada.');
  if (!/^[A-Za-z0-9_]+$/.test(sessionId)) throw new StripeError('Identificador de sesión de Stripe no válido.');
  const query = new URLSearchParams({ 'expand[]': 'payment_intent' });
  let res: Response;
  try {
    res = await fetch(`${STRIPE_API}/checkout/sessions/${encodeURIComponent(sessionId)}?${query.toString()}`, {
      headers: cabeceras(secretKey),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err: any) {
    throw new StripeError(`No se pudo conectar con Stripe: ${err?.message || 'error de red'}`);
  }
  const body: any = await res.json().catch(() => ({}));
  if (res.status === 401) throw new StripeError('Stripe rechazó la clave secreta (401).');
  const vacia = { paymentStatus: null, amountTotal: null, currency: null, clientReferenceId: null, metadata: null, paymentIntentStatus: null };
  // Una sesión que Stripe ya no conoce (borrada, otra cuenta) se trata como caducada:
  // el llamante crea una nueva en vez de devolver un enlace que no lleva a nada.
  if (res.status === 404) return { id: sessionId, status: 'expired', url: null, ...vacia };
  if (!res.ok) throw new StripeError(body?.error?.message || `Stripe respondió HTTP ${res.status}`);
  const status: StripeCheckoutStatus = body?.status === 'open' ? 'open' : body?.status === 'complete' ? 'complete' : 'expired';
  const pi = body?.payment_intent;
  return {
    id: String(body?.id ?? sessionId),
    status,
    url: typeof body?.url === 'string' ? body.url : null,
    paymentStatus: typeof body?.payment_status === 'string' ? body.payment_status : null,
    amountTotal: typeof body?.amount_total === 'number' ? body.amount_total : null,
    currency: typeof body?.currency === 'string' ? body.currency : null,
    clientReferenceId: typeof body?.client_reference_id === 'string' ? body.client_reference_id : null,
    metadata: body?.metadata && typeof body.metadata === 'object' ? { invoiceId: typeof body.metadata.invoiceId === 'string' ? body.metadata.invoiceId : undefined } : null,
    paymentIntentStatus: pi && typeof pi === 'object' && typeof pi.status === 'string' ? pi.status : null,
  };
}

/**
 * Cierra una Checkout Session abierta para que ya no se pueda pagar. Devuelve
 * `false` si no estaba abierta (cobrada, caducada o desconocida para esta clave).
 */
export async function expireStripeCheckout(secretKey: string, sessionId: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_]+$/.test(sessionId)) throw new StripeError('Identificador de sesión de Stripe no válido.');
  const res = await postIdempotente(secretKey, `/checkout/sessions/${encodeURIComponent(sessionId)}/expire`, new URLSearchParams());
  if (res.ok) return true;
  // 400: ya no está abierta; 404: no es de esta cuenta o de este modo.
  if (res.status === 400 || res.status === 404) return false;
  throw new StripeError(`Stripe respondió HTTP ${res.status}`);
}

/**
 * Verifica la firma de un webhook de Stripe (cabecera `Stripe-Signature`, formato
 * `t=<ts>,v1=<hmac>`): HMAC-SHA256 de `${t}.${rawBody}` con el secreto del
 * endpoint, comparado en tiempo constante, y con tolerancia de tiempo (anti-replay).
 */
export function verifyStripeSignature(
  rawBody: string,
  sigHeader: string | undefined,
  secret: string,
  toleranceSec = 300,
): boolean {
  if (!sigHeader || !secret) return false;
  let t: string | undefined;
  // Durante una rotación del secreto de firma, Stripe manda VARIAS firmas `v1` en
  // la misma cabecera (una por secreto activo). Quedarse con la última descarta la
  // válida y rechaza webhooks legítimos: se aceptan todas las candidatas.
  const signatures: string[] = [];
  for (const seg of sigHeader.split(',')) {
    const i = seg.indexOf('=');
    if (i <= 0) continue;
    const key = seg.slice(0, i).trim();
    const value = seg.slice(i + 1).trim();
    if (key === 't') t = value;
    else if (key === 'v1') signatures.push(value);
  }
  if (!t || signatures.length === 0) return false;
  const ts = parseInt(t, 10);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(Date.now() / 1000 - ts) > toleranceSec) return false;
  const expected = hmacSha256(secret, `${t}.${rawBody}`);
  // safeEqual sobre TODAS: no se corta al primer acierto para no filtrar por tiempo.
  return signatures.reduce((ok, sig) => safeEqual(sig, expected) || ok, false);
}

/**
 * Cliente de Stripe de una cuenta: lo reutiliza si Stripe aún lo conoce y, si
 * no (borrado, de otra cuenta de Stripe o sin crear), crea otro. La
 * transferencia lo exige y así cada cuenta conserva su IBAN virtual. Devuelve
 * el id y si es nuevo (el llamante lo guarda).
 */
export async function ensureStripeCustomer(
  secretKey: string,
  input: { existingId: string | null | undefined; name: string; email: string | null; workspaceId: string },
): Promise<{ id: string; created: boolean }> {
  if (!secretKey) throw new StripeError('No hay ninguna clave secreta de Stripe configurada.');
  const auth = cabeceras(secretKey);
  if (input.existingId && /^cus_[A-Za-z0-9]+$/.test(input.existingId)) {
    let res: Response;
    try {
      res = await fetch(`${STRIPE_API}/customers/${encodeURIComponent(input.existingId)}`, { headers: auth, signal: AbortSignal.timeout(15_000) });
    } catch (err: any) {
      throw new StripeError(`No se pudo conectar con Stripe: ${err?.message || 'error de red'}`);
    }
    const body: any = await res.json().catch(() => ({}));
    if (res.status === 401) throw new StripeError('Stripe rechazó la clave secreta (401).');
    if (res.ok && body?.id === input.existingId && !body?.deleted) return { id: input.existingId, created: false };
    if (res.ok || res.status === 404) {
      // Borrado o desconocido: se crea otro abajo.
    } else {
      throw new StripeError(body?.error?.message || `Stripe respondió HTTP ${res.status}`);
    }
  }
  const params = new URLSearchParams();
  params.set('name', input.name.slice(0, 250));
  if (input.email) params.set('email', input.email);
  params.set('metadata[workspaceId]', input.workspaceId);
  const res = await postIdempotente(secretKey, '/customers', params);
  const body: any = await res.json().catch(() => ({}));
  if (res.status === 401) throw new StripeError('Stripe rechazó la clave secreta (401).');
  if (!res.ok || typeof body?.id !== 'string') throw new StripeError(body?.error?.message || `Stripe respondió HTTP ${res.status}`);
  return { id: body.id, created: true };
}
