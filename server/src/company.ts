/**
 * Perfil fiscal de la empresa emisora (nosotros) y claves de Stripe. Se guardan
 * en `settings`; las claves secretas nunca se devuelven por la API (se exponen
 * como booleanos, igual que el token de GitHub).
 */
import { guardarSecreto, leerSecreto, secretoIlegible } from './ajustessecretos';
import { getSetting, setSetting } from './db';
import { BillingProfile } from './types';
import { safeParse } from './util';

export const DEFAULT_PROFILE: BillingProfile = {
  tradeName: '',
  companyName: '',
  taxId: '',
  address: '',
  email: '',
  phone: '',
  currency: 'EUR',
  vatRate: 21,
  invoicePrefix: 'FRA',
  paymentTermsDays: 30,
  defaultIrpfRate: 0,
  sifMode: 'no_verifactu',
  iban: '',
  bic: '',
  bankName: '',
  accountHolder: '',
  footer: '',
};

export function getBillingProfile(): BillingProfile {
  // `safeParse` exige además que lo guardado sea un objeto: extender una cadena o
  // una lista habría metido claves numéricas en el perfil sin que nadie lo viera.
  return { ...DEFAULT_PROFILE, ...safeParse<Partial<BillingProfile>>(getSetting('billingProfile'), {}) };
}

export function setBillingProfile(profile: BillingProfile): void {
  setSetting('billingProfile', JSON.stringify(profile));
}

export function getStripeSecretKey(): string | null {
  return leerSecreto('stripeSecretKey');
}

/** Si la clave secreta es de pruebas o real, solo por su prefijo: nunca sale nada de ella. `null` si no hay. */
export function getStripeKeyMode(): 'test' | 'live' | 'unknown' | null {
  const clave = getStripeSecretKey();
  if (!clave) return null;
  if (/^(sk|rk)_test_/.test(clave)) return 'test';
  return /^(sk|rk)_live_/.test(clave) ? 'live' : 'unknown';
}

/** Cuentas que pueden pagar con la tarjeta de prueba mientras la clave es de pruebas. Vacía de fábrica. */
export function getStripeTestAccounts(): string[] {
  const ids = safeParse<{ ids?: unknown }>(getSetting('stripeTestAccounts'), {}).ids;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

export function setStripeTestAccounts(ids: string[]): void {
  setSetting('stripeTestAccounts', ids.length ? JSON.stringify({ ids: [...new Set(ids)] }) : null);
}

/**
 * ¿Vale un cobro de Stripe para esta cuenta? Con la clave de pruebas, cualquiera
 * puede «pagar» con la tarjeta pública 4242…: solo se admite en las cuentas de
 * prueba. De lo contrario, un cliente activaría sus servicios sin pagar.
 */
export function stripeAdmiteCuenta(workspaceId: string | null): boolean {
  return getStripeKeyMode() !== 'test' || (!!workspaceId && getStripeTestAccounts().includes(workspaceId));
}

/**
 * ¿Se ofrece pagar con tarjeta? Con una cuenta (o `null` si todavía no la hay),
 * para esa cuenta; sin argumento, si se ofrece a alguna.
 */
export function stripeDisponible(workspaceId?: string | null): boolean {
  if (!getStripeSecretKey()) return false;
  if (workspaceId === undefined) return getStripeKeyMode() !== 'test' || getStripeTestAccounts().length > 0;
  return stripeAdmiteCuenta(workspaceId);
}

/**
 * ¿El aviso es del mismo modo que la clave guardada? Sin el dato no se puede
 * saber y no se admite: Stripe lo envía siempre.
 */
export function esDelModoDeStripe(livemode: unknown): boolean {
  return livemode === (getStripeKeyMode() !== 'test');
}

export function getStripeWebhookSecret(): string | null {
  return leerSecreto('stripeWebhookSecret');
}

export function getStripePublishableKey(): string | null {
  return getSetting('stripePublishableKey');
}

/**
 * Servidor de correo saliente para enviar la factura al cliente. Como las claves
 * de Stripe, vive en `settings` y la contraseña nunca se devuelve por la API (se
 * expone como booleano). Sin `host` o sin `from` no hay envío: es opcional.
 */
export interface SmtpSettings {
  host: string;
  port: number;
  /** true = TLS directo (465); false = texto plano con STARTTLS (587/25). */
  secure: boolean;
  user: string;
  pass: string;
  /** Dirección remitente. Debe ser una que el servidor autorice. */
  from: string;
  fromName: string;
}

/**
 * El servidor con el que se envía. Si la contraseña está guardada pero no se
 * puede descifrar, no hay servidor: no se intenta enviar sin ella.
 */
export function getSmtpSettings(): SmtpSettings | null {
  return secretoIlegible('smtpPass') ? null : getSmtpGuardado();
}

/** Lo guardado, para el formulario de Contabilidad: conserva el servidor aunque la contraseña no se pueda leer. */
export function getSmtpGuardado(): SmtpSettings | null {
  const host = getSetting('smtpHost');
  const from = getSetting('smtpFrom');
  if (!host || !from) return null;
  const port = parseInt(getSetting('smtpPort') ?? '', 10);
  return {
    host,
    port: Number.isFinite(port) && port > 0 ? port : 587,
    secure: getSetting('smtpSecure') === '1',
    user: getSetting('smtpUser') ?? '',
    pass: leerSecreto('smtpPass') ?? '',
    from,
    fromName: getSetting('smtpFromName') ?? '',
  };
}

export function setSmtpSettings(patch: Partial<SmtpSettings>): void {
  if (patch.host !== undefined) setSetting('smtpHost', patch.host || null);
  if (patch.port !== undefined) setSetting('smtpPort', String(patch.port));
  if (patch.secure !== undefined) setSetting('smtpSecure', patch.secure ? '1' : '0');
  if (patch.user !== undefined) setSetting('smtpUser', patch.user || null);
  if (patch.pass !== undefined) guardarSecreto('smtpPass', patch.pass || null);
  if (patch.from !== undefined) setSetting('smtpFrom', patch.from || null);
  if (patch.fromName !== undefined) setSetting('smtpFromName', patch.fromName || null);
}
