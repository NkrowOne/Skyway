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
async function postIdempotente(secretKey: string, ruta: string, params: URLSearchParams, clave = `skyway-${randomToken(16)}`): Promise<Response> {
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
  /**
   * Cliente de Stripe en el que se guarda la tarjeta para cobrar después sin él
   * delante. Solo con su permiso (`tarjetaguardada.ts`).
   */
  guardarEn?: string | null;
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
  if (opts.customerEmail && !opts.transferencia && !opts.guardarEn) params.set('customer_email', opts.customerEmail);
  if (opts.guardarEn) {
    params.set('customer', opts.guardarEn);
    params.set('payment_intent_data[setup_future_usage]', 'off_session');
  }
  if (opts.transferencia && !opts.guardarEn) {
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

  return crearSesion(secretKey, params);
}

async function crearSesion(secretKey: string, params: URLSearchParams): Promise<{ id: string; url: string }> {
  const res = await postIdempotente(secretKey, '/checkout/sessions', params);
  const body: any = await res.json().catch(() => ({}));
  if (res.status === 401) throw new StripeError('Stripe rechazó la clave secreta (401).');
  if (!res.ok) throw new StripeError(body?.error?.message || `Stripe respondió HTTP ${res.status}`);
  if (!body?.id || !body?.url) throw new StripeError('Stripe no devolvió una sesión de pago válida.');
  return { id: body.id, url: body.url };
}

/** Sesión de Checkout que guarda una tarjeta o una cuenta bancaria sin cobrar nada (`mode=setup`). La orden de domiciliación la enseña y la registra Stripe. */
export async function crearSesionGuardarTarjeta(
  secretKey: string,
  opts: { customer: string; currency: string; tipo: 'card' | 'sepa_debit'; successUrl: string; cancelUrl: string },
): Promise<{ id: string; url: string }> {
  const params = new URLSearchParams();
  params.set('mode', 'setup');
  params.set('customer', opts.customer);
  params.set('currency', opts.currency.toLowerCase());
  params.set('success_url', opts.successUrl);
  params.set('cancel_url', opts.cancelUrl);
  params.set('allowed_payment_method_types[0]', opts.tipo);
  return crearSesion(secretKey, params);
}

/** Lo único que Skyway lee de una tarjeta o de una cuenta guardada en Stripe. */
export interface TarjetaDeStripe {
  paymentMethodId: string;
  marca: string;
  ultimos4: string;
  caducaMes: number;
  caducaAnio: number;
  /** Solo de una domiciliación: el código del banco y la referencia de la orden. */
  banco: string | null;
  mandato: string | null;
}

async function leerDeStripe(secretKey: string, ruta: string): Promise<{ status: number; body: any }> {
  let res: Response;
  try {
    res = await fetch(`${STRIPE_API}${ruta}`, { headers: cabeceras(secretKey), signal: AbortSignal.timeout(15_000) });
  } catch (err: any) {
    throw new StripeError(`No se pudo conectar con Stripe: ${err?.message || 'error de red'}`);
  }
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

/**
 * Tarjeta que ha dejado guardada una sesión de Checkout (de pago o de solo
 * guardar). `pendiente`: la sesión sigue abierta o el pago no se ha completado;
 * `ninguna`: caducó, o no dejó ninguna tarjeta.
 */
export async function tarjetaDeSesion(secretKey: string, sessionId: string): Promise<TarjetaDeStripe | 'pendiente' | 'ninguna'> {
  if (!/^[A-Za-z0-9_]+$/.test(sessionId)) throw new StripeError('Identificador de sesión de Stripe no válido.');
  const q = new URLSearchParams();
  q.append('expand[]', 'payment_intent.payment_method');
  q.append('expand[]', 'setup_intent.payment_method');
  q.append('expand[]', 'setup_intent.mandate');
  const { status, body } = await leerDeStripe(secretKey, `/checkout/sessions/${sessionId}?${q.toString()}`);
  if (status === 404) return 'ninguna';
  if (status !== 200) throw new StripeError(body?.error?.message || `Stripe respondió HTTP ${status}`);
  if (body?.status === 'open') return 'pendiente';
  if (body?.status !== 'complete') return 'ninguna';
  const intento = body.setup_intent ?? body.payment_intent;
  if (intento?.status !== 'succeeded') return 'pendiente';
  const pm = intento.payment_method;
  const cuenta = pm?.sepa_debit;
  if (typeof pm?.id === 'string' && typeof cuenta?.last4 === 'string') {
    const orden = intento.mandate;
    const mandato = orden?.payment_method_details?.sepa_debit?.reference ?? orden?.id ?? orden;
    return { paymentMethodId: pm.id, marca: '', ultimos4: cuenta.last4, caducaMes: 0, caducaAnio: 0, banco: cuenta.bank_code ? String(cuenta.bank_code) : null, mandato: typeof mandato === 'string' ? mandato : null };
  }
  const card = pm?.card;
  if (typeof pm?.id !== 'string' || typeof card?.last4 !== 'string') return 'ninguna';
  return {
    paymentMethodId: pm.id,
    marca: String(card.display_brand ?? card.brand ?? ''),
    ultimos4: card.last4,
    caducaMes: Number(card.exp_month) || 0,
    caducaAnio: Number(card.exp_year) || 0,
    banco: null,
    mandato: null,
  };
}

/** Elimina en Stripe una tarjeta guardada. Repetirlo con una ya eliminada no falla. */
export async function quitarTarjetaDeStripe(secretKey: string, paymentMethodId: string): Promise<void> {
  if (!/^[A-Za-z0-9_]+$/.test(paymentMethodId)) throw new StripeError('Identificador de tarjeta de Stripe no válido.');
  const res = await postIdempotente(secretKey, `/payment_methods/${paymentMethodId}/detach`, new URLSearchParams());
  // 400: ya no está asociada a ningún cliente; 404: no existe.
  if (res.ok || res.status === 400 || res.status === 404) return;
  throw new StripeError(`Stripe respondió HTTP ${res.status}`);
}

/**
 * Resultado de un cobro sin el cliente delante. `incierto`: no se sabe si se ha
 * cobrado (red, 5xx, 409 o 429), y hay que preguntarlo antes de repetirlo.
 * `sin_pedir`: Stripe no ha llegado a tramitarlo por la clave.
 */
export type CobroDeStripe =
  | { estado: 'cobrado'; id: string; importe: number; moneda: string }
  | { estado: 'en_curso'; id: string }
  | { estado: 'confirmar' | 'rechazado'; id: string | null; motivo: string }
  | { estado: 'incierto' | 'sin_pedir'; motivo: string };

function resultadoDeIntento(pi: any): CobroDeStripe {
  const id = String(pi?.id ?? '');
  const motivo = String(pi?.last_payment_error?.decline_code ?? pi?.last_payment_error?.code ?? pi?.status ?? '').slice(0, 100);
  switch (pi?.status) {
    case 'succeeded':
      return { estado: 'cobrado', id, importe: Number(pi.amount_received), moneda: String(pi.currency ?? '') };
    case 'processing':
      return { estado: 'en_curso', id };
    case 'requires_action':
      return { estado: 'confirmar', id, motivo };
    case 'requires_payment_method':
    case 'canceled':
      return { estado: pi?.last_payment_error?.code === 'authentication_required' ? 'confirmar' : 'rechazado', id, motivo };
    default:
      return { estado: 'incierto', motivo: `Estado de Stripe no previsto: ${String(pi?.status ?? 'ninguno').slice(0, 40)}` };
  }
}

/**
 * Cobra con una tarjeta guardada o por domiciliación, sin el cliente delante. Un adeudo
 * tarda varios días en confirmarse: mientras tanto es `en_curso`. La clave de
 * idempotencia sale de `cobroId`: repetir la llamada nunca cobra dos veces.
 */
export async function cobrarTarjetaGuardada(
  secretKey: string,
  opts: { cobroId: string; invoiceId: string; invoiceNumber: string; customer: string; paymentMethodId: string; tipo: 'card' | 'sepa_debit'; amountCents: number; currency: string },
): Promise<CobroDeStripe> {
  const params = new URLSearchParams();
  params.set('amount', String(stripeAmount(opts.amountCents, opts.currency)));
  params.set('currency', opts.currency.toLowerCase());
  params.set('customer', opts.customer);
  params.set('payment_method', opts.paymentMethodId);
  params.set('allowed_payment_method_types[0]', opts.tipo);
  params.set('off_session', 'true');
  params.set('confirm', 'true');
  params.set('description', `Factura ${opts.invoiceNumber}`);
  params.set('metadata[invoiceId]', opts.invoiceId);
  params.set('metadata[cobroId]', opts.cobroId);
  let res: Response;
  try {
    res = await postIdempotente(secretKey, '/payment_intents', params, `skyway-${opts.cobroId}`);
  } catch (err) {
    return { estado: 'incierto', motivo: err instanceof Error ? err.message : 'error de red' };
  }
  const body: any = await res.json().catch(() => null);
  if (res.ok && body) return resultadoDeIntento(body);
  const error = body?.error ?? {};
  const motivo = String(error.decline_code ?? error.code ?? error.message ?? `HTTP ${res.status}`).slice(0, 100);
  if (res.status === 401 || res.status === 403) return { estado: 'sin_pedir', motivo: 'Stripe rechaza la clave secreta.' };
  if (res.status === 402) return { estado: error.code === 'authentication_required' ? 'confirmar' : 'rechazado', id: error.payment_intent?.id ?? null, motivo };
  if (res.status === 400 || res.status === 404) return { estado: 'rechazado', id: error.payment_intent?.id ?? null, motivo };
  return { estado: 'incierto', motivo };
}

/** Busca en Stripe un cobro que se pidió y del que no se conoce el resultado. Null si Stripe no lo tiene. */
export async function buscarCobroGuardado(secretKey: string, opts: { cobroId: string; customer: string; desdeMs: number }): Promise<CobroDeStripe | null> {
  let despues: string | null = null;
  for (let pagina = 0; pagina < 10; pagina++) {
    // Un minuto de margen: el reloj de Stripe no es el del servidor.
    const q = new URLSearchParams({ customer: opts.customer, limit: '100', 'created[gte]': String(Math.floor(opts.desdeMs / 1000) - 60) });
    if (despues) q.set('starting_after', despues);
    const { status, body } = await leerDeStripe(secretKey, `/payment_intents?${q.toString()}`);
    if (status !== 200 || !Array.isArray(body?.data)) throw new StripeError(body?.error?.message || `Stripe respondió HTTP ${status}`);
    const pi = body.data.find((p: any) => p?.metadata?.cobroId === opts.cobroId);
    if (pi) return resultadoDeIntento(pi);
    despues = body.has_more ? String(body.data.at(-1)?.id ?? '') : null;
    if (!despues) return null;
  }
  throw new StripeError('El cliente tiene demasiados pagos en Stripe para comprobarlos.');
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
