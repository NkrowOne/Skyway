/**
 * Cliente mínimo de la Business API de Qonto: la cuenta con IBAN español a la
 * que el cliente paga por transferencia. Skyway solo LEE de Qonto (la
 * organización, sus cuentas y los movimientos de entrada) y, si se pide,
 * da de alta el aviso (webhook) de movimientos. Nunca mueve dinero.
 *
 * Autenticación con la clave de API de la organización: cabecera
 * `Authorization: <identificador>:<clave secreta>` (sin Base64; no es Basic).
 * Las credenciales se guardan en `settings`, como las de Stripe, y nunca se
 * devuelven ni se registran.
 *
 * Documentación: https://docs.qonto.com (API key, transactions, webhooks).
 */
import { getSetting, setSetting } from './db';
import { cifrarSecreto, descifrarSecreto } from './registrador';
import { hmacSha256, safeEqual } from './util';

const QONTO_API = 'https://thirdparty.qonto.com/v2';

export class QontoError extends Error {
  constructor(
    message: string,
    /** Código HTTP de Qonto, o 0 si no hubo respuesta. */
    readonly status = 0,
  ) {
    super(message);
    this.name = 'QontoError';
  }
}

/** Para las pruebas: el `fetch` con el que se habla con Qonto. */
let pedir: typeof fetch = (...a) => fetch(...a);
export function fijarFetchQontoParaPruebas(f: typeof fetch | null): void {
  pedir = f ?? ((...a) => fetch(...a));
}

// ---------- Ajustes ----------

export interface QontoAjustes {
  /** Identificador de la organización («sign-in» en Ajustes → Integraciones → Clave de API). */
  login: string;
  hasSecretKey: boolean;
  /** Cuenta de Qonto cuyos ingresos se leen (la elige Skyway al probar la conexión). */
  bankAccountId: string | null;
  /** IBAN de esa cuenta tal como lo da Qonto (puede venir enmascarado). */
  iban: string | null;
  organizacion: string | null;
  /** Aviso de movimientos dado de alta en Qonto (id de la suscripción). */
  webhookId: string | null;
  hasWebhookSecret: boolean;
}

export function getQontoAjustes(): QontoAjustes {
  return {
    login: getSetting('qontoLogin') ?? '',
    hasSecretKey: !!getSetting('qontoSecretKey'),
    bankAccountId: getSetting('qontoBankAccountId'),
    iban: getSetting('qontoIban'),
    organizacion: getSetting('qontoOrganizacion'),
    webhookId: getSetting('qontoWebhookId'),
    hasWebhookSecret: !!getSetting('qontoWebhookSecret'),
  };
}

/** Credenciales para la cabecera, o null si falta alguna. */
export function credencialesQonto(): { login: string; secret: string } | null {
  const login = getSetting('qontoLogin');
  const secret = descifrarSecreto(getSetting('qontoSecretKey'));
  return login && secret ? { login, secret } : null;
}

/** ¿Está Qonto conectado y con la cuenta elegida? Solo entonces se concilian las transferencias. */
export function qontoConectado(): boolean {
  return !!credencialesQonto() && !!getSetting('qontoBankAccountId');
}

export function getQontoWebhookSecret(): string | null {
  return descifrarSecreto(getSetting('qontoWebhookSecret'));
}

/**
 * Los dos secretos de Qonto hay que recuperarlos (para llamar a su API y para
 * comprobar la firma del aviso), así que se guardan cifrados con AES-256-GCM y
 * la clave en un fichero aparte de la base de datos: una copia de la base sola
 * no los revela. Un valor que no se puede descifrar cuenta como ausente.
 */
export function guardarClaveQonto(secret: string): void {
  setSetting('qontoSecretKey', cifrarSecreto(secret));
}

export function guardarSecretoAvisoQonto(secreto: string): void {
  setSetting('qontoWebhookSecret', cifrarSecreto(secreto));
}

/** La clave secreta guardada, descifrada (solo para llamar a Qonto). */
export function claveQontoGuardada(): string | null {
  return descifrarSecreto(getSetting('qontoSecretKey'));
}

/** Quita la conexión entera (credenciales, cuenta, aviso y posición de lectura). */
export function borrarAjustesQonto(): void {
  for (const k of [
    'qontoLogin',
    'qontoSecretKey',
    'qontoBankAccountId',
    'qontoIban',
    'qontoOrganizacion',
    'qontoWebhookId',
    'qontoWebhookSecret',
    'qontoCursor',
    'qontoUltimaLectura',
    'qontoUltimoError',
  ]) {
    setSetting(k, null);
  }
}

// ---------- Peticiones ----------

async function llamar(cred: { login: string; secret: string }, metodo: 'GET' | 'POST' | 'DELETE', ruta: string, cuerpo?: unknown): Promise<any> {
  let res: Response;
  try {
    res = await pedir(`${QONTO_API}${ruta}`, {
      method: metodo,
      headers: {
        Authorization: `${cred.login}:${cred.secret}`,
        Accept: 'application/json',
        ...(cuerpo !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new QontoError(`No se ha podido conectar con Qonto: ${err instanceof Error ? err.message : 'error de red'}`);
  }
  if (res.status === 204) return null;
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) throw new QontoError('Qonto no acepta el identificador o la clave secreta. Revísalos en Qonto → Ajustes → Integraciones → Clave de API.', 401);
    if (res.status === 403) throw new QontoError('La clave de API de Qonto no tiene permiso para esta operación.', 403);
    const detalle = Array.isArray(body?.errors) ? body.errors.map((e: any) => e?.detail || e?.code).filter(Boolean).join('; ') : body?.message;
    throw new QontoError(`Qonto ha respondido con un error (HTTP ${res.status})${typeof detalle === 'string' && detalle ? `: ${detalle.slice(0, 200)}` : ''}.`, res.status);
  }
  return body;
}

export interface QontoCuenta {
  id: string;
  iban: string;
  nombre: string;
  principal: boolean;
  activa: boolean;
  moneda: string;
}

export interface QontoOrganizacion {
  nombre: string;
  cuentas: QontoCuenta[];
}

/** `GET /v2/organization`: la organización de la clave y sus cuentas. Sirve también de prueba de conexión. */
export async function leerOrganizacion(cred: { login: string; secret: string }): Promise<QontoOrganizacion> {
  const body = await llamar(cred, 'GET', '/organization');
  const org = body?.organization ?? {};
  const cuentas: QontoCuenta[] = (Array.isArray(org.bank_accounts) ? org.bank_accounts : [])
    .filter((c: any) => typeof c?.id === 'string')
    .map((c: any) => ({
      id: c.id as string,
      iban: typeof c.iban === 'string' ? c.iban : '',
      nombre: typeof c.name === 'string' ? c.name : '',
      principal: c.main === true,
      activa: c.status === undefined || c.status === 'active',
      moneda: typeof c.currency === 'string' ? c.currency.toUpperCase() : 'EUR',
    }));
  const nombre = [org.legal_name, org.name, org.slug].find((v) => typeof v === 'string' && v) as string | undefined;
  return { nombre: nombre ?? '', cuentas };
}

/** IBAN sin espacios y en mayúsculas, para comparar. */
export function normalizarIban(iban: string): string {
  return iban.replace(/\s+/g, '').toUpperCase();
}

/**
 * Elige la cuenta cuyos ingresos se leen: la que tiene el IBAN de las facturas
 * y, si Qonto lo da enmascarado o no coincide ninguna, la principal activa.
 */
export function elegirCuenta(cuentas: QontoCuenta[], ibanFacturas: string): QontoCuenta | null {
  const activas = cuentas.filter((c) => c.activa && c.moneda === 'EUR');
  const buscado = normalizarIban(ibanFacturas);
  if (buscado) {
    const exacta = activas.find((c) => normalizarIban(c.iban) === buscado);
    if (exacta) return exacta;
  }
  return activas.find((c) => c.principal) ?? activas[0] ?? null;
}

/** Un movimiento de entrada de Qonto, con lo que necesita la conciliación. */
export interface QontoMovimiento {
  /** Id único del movimiento (uuid): la clave de la idempotencia. */
  id: string;
  importeCents: number;
  moneda: string;
  /** Concepto que escribió quien transfiere. */
  referencia: string;
  /** Nombre de quien transfiere. */
  ordenante: string;
  estado: string;
  lado: string;
  liquidadoEn: number | null;
  actualizadoEn: number | null;
}

function fecha(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function movimiento(t: any): QontoMovimiento | null {
  if (typeof t?.id !== 'string') return null;
  const cents = typeof t.amount_cents === 'number' ? Math.round(t.amount_cents) : typeof t.amount === 'number' ? Math.round(t.amount * 100) : NaN;
  if (!Number.isFinite(cents)) return null;
  return {
    id: t.id,
    importeCents: cents,
    moneda: typeof t.currency === 'string' ? t.currency.toUpperCase() : '',
    referencia: typeof t.reference === 'string' ? t.reference : '',
    ordenante: typeof t.clean_counterparty_name === 'string' && t.clean_counterparty_name ? t.clean_counterparty_name : typeof t.label === 'string' ? t.label : '',
    estado: typeof t.status === 'string' ? t.status : '',
    lado: typeof t.side === 'string' ? t.side : '',
    liquidadoEn: fecha(t.settled_at),
    actualizadoEn: fecha(t.updated_at),
  };
}

const MAX_PAGINAS = 20;

/**
 * Ingresos completados de la cuenta cambiados desde `desde` (ms), del más
 * antiguo al más reciente. Hasta 2000 por lectura; el resto, en la siguiente.
 */
export async function leerIngresos(cred: { login: string; secret: string }, bankAccountId: string, desde: number): Promise<QontoMovimiento[]> {
  const out: QontoMovimiento[] = [];
  for (let pagina = 1; pagina <= MAX_PAGINAS; pagina++) {
    const q = new URLSearchParams();
    q.set('bank_account_id', bankAccountId);
    q.set('side', 'credit');
    q.append('status[]', 'completed');
    q.set('updated_at_from', new Date(desde).toISOString());
    q.set('sort_by', 'updated_at:asc');
    q.set('per_page', '100');
    q.set('page', String(pagina));
    const body = await llamar(cred, 'GET', `/transactions?${q.toString()}`);
    for (const t of Array.isArray(body?.transactions) ? body.transactions : []) {
      const m = movimiento(t);
      if (m) out.push(m);
    }
    const siguiente = body?.meta?.next_page;
    if (typeof siguiente !== 'number' || siguiente <= pagina) break;
  }
  return out;
}

/**
 * Da de alta en Qonto el aviso de movimientos (`v1/transactions`) hacia
 * `callbackUrl`, firmado con `secreto`. Devuelve el id de la suscripción.
 */
export async function crearAvisoQonto(cred: { login: string; secret: string }, callbackUrl: string, secreto: string): Promise<string> {
  const body = await llamar(cred, 'POST', '/webhook_subscriptions', {
    callback_url: callbackUrl,
    types: ['v1/transactions'],
    secret: secreto,
    description: 'Skyway: conciliación de transferencias',
  });
  const id = body?.id ?? body?.webhook_subscription?.id ?? body?.data?.id;
  if (typeof id !== 'string' || !id) throw new QontoError('Qonto no ha devuelto el aviso creado.');
  return id;
}

/** Borra un aviso de movimientos. Si ya no existe, no es un error. */
export async function borrarAvisoQonto(cred: { login: string; secret: string }, id: string): Promise<void> {
  try {
    await llamar(cred, 'DELETE', `/webhook_subscriptions/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err instanceof QontoError && err.status === 404) return;
    throw err;
  }
}

/**
 * Verifica la cabecera `X-Qonto-Signature` (`t=<marca>,v1=<firma>`): HMAC-SHA256
 * de `<marca>.<cuerpo>` con el secreto del aviso. El cuerpo NO se usa para
 * conciliar (solo dispara una lectura por la API), así que no hace falta
 * acotar la marca de tiempo: Qonto reintenta durante días con la misma firma.
 */
export function verificarFirmaQonto(cuerpo: string, cabecera: string | undefined, secreto: string): boolean {
  if (!cabecera || !secreto) return false;
  let t: string | null = null;
  const firmas: string[] = [];
  for (const parte of cabecera.split(',')) {
    const i = parte.indexOf('=');
    if (i <= 0) continue;
    const k = parte.slice(0, i).trim();
    const v = parte.slice(i + 1).trim();
    if (k === 't') t = v;
    else if (k === 'v1') firmas.push(v);
  }
  if (!t || !/^\d+$/.test(t) || firmas.length === 0) return false;
  const esperada = hmacSha256(secreto, `${t}.${cuerpo}`);
  return firmas.some((f) => safeEqual(f, esperada));
}
