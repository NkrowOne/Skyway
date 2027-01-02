/**
 * Ajustes de automatización de facturación. Se guardan en `settings` como claves
 * `billing.*` sueltas (leídas también por `billingauto.ts`). Fuente única para el
 * scheduler y para el endpoint de configuración, con valores por defecto seguros:
 * se genera el borrador automáticamente, pero NO se emite sin intervención humana.
 */
import { getSetting, setSetting } from './db';

export interface BillingAutomation {
  /** Generar el borrador del ciclo en el día de facturación de cada cuenta. */
  autoGenerate: boolean;
  /** Emitir (numerar y bloquear) el borrador generado. Acto legal: opt-in. */
  autoIssue: boolean;
  /** Días de impago (desde el vencimiento) para suspender el servicio. */
  dunningGraceDays: number;
  /** Días de impago (desde el vencimiento) para cancelar la cuenta. */
  dunningCancelDays: number;
  /** Enviar la factura en PDF al cliente por email al emitirla. Requiere SMTP. */
  emailOnIssue: boolean;
  /**
   * Avisar al cliente por correo en cada etapa de impago (vencida, suspendida,
   * cancelada). Opt-in: es un correo a un tercero y lo decide quien factura.
   */
  emailOnOverdue: boolean;
  /**
   * Recordar al cliente por correo, 30 y 7 días antes, cada cuota anual que se
   * renueva (web, dominio, correo). Opt-in por la misma razón que el aviso de
   * impago: es un correo a un tercero.
   */
  emailOnRenewal: boolean;
  /** Confirmar al cliente por correo cada pago recibido, con su factura. Opt-in, como los anteriores. */
  emailOnPaid: boolean;
  /** Avisar al cliente por correo cuando un buzón alcanza el 80 % y el 95 % de su espacio. Opt-in, como los anteriores. */
  emailOnMailboxFull: boolean;
  /**
   * Ofrecer al cliente guardar su tarjeta y cobrar con ella las renovaciones
   * anuales, con aviso 30 días antes (`tarjetaguardada.ts`). Apagado por defecto:
   * mueve dinero, y las condiciones y la privacidad tienen que decirlo antes.
   */
  cardRenewal: boolean;
  /**
   * Ofrecer, en las cuentas con cuota mensual, cobrar cada factura en la tarjeta
   * guardada, 5 días después de enviarla (`cargocuota.ts`). Pide `cardRenewal`.
   */
  monthlyAutopay: boolean;
  /**
   * Ofrecer además la domiciliación bancaria. Aparte, porque hay que activarla
   * antes en la cuenta de Stripe. Pide `monthlyAutopay`.
   */
  directDebit: boolean;
}

export const DEFAULT_AUTOMATION: BillingAutomation = {
  autoGenerate: true,
  autoIssue: false,
  dunningGraceDays: 14,
  dunningCancelDays: 44,
  emailOnIssue: false,
  emailOnOverdue: false,
  emailOnRenewal: false,
  emailOnPaid: false,
  emailOnMailboxFull: false,
  cardRenewal: false,
  monthlyAutopay: false,
  directDebit: false,
};

/** Lee un booleano de settings admitiendo «1»/«true»; ausente = valor por defecto. */
function boolSetting(key: string, fallback: boolean): boolean {
  const v = getSetting(key);
  if (v === null) return fallback;
  return v === '1' || v === 'true';
}

/** Lee un entero de settings admitiendo el 0; ausente/no numérico = valor por defecto. */
function intSetting(key: string, fallback: number): number {
  const n = parseInt(getSetting(key) ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

export function getBillingAutomation(): BillingAutomation {
  return {
    autoGenerate: boolSetting('billing.autoGenerate', DEFAULT_AUTOMATION.autoGenerate),
    autoIssue: boolSetting('billing.autoIssue', DEFAULT_AUTOMATION.autoIssue),
    dunningGraceDays: intSetting('billing.dunningGraceDays', DEFAULT_AUTOMATION.dunningGraceDays),
    dunningCancelDays: intSetting('billing.dunningCancelDays', DEFAULT_AUTOMATION.dunningCancelDays),
    emailOnIssue: boolSetting('billing.emailOnIssue', DEFAULT_AUTOMATION.emailOnIssue),
    emailOnOverdue: boolSetting('billing.emailOnOverdue', DEFAULT_AUTOMATION.emailOnOverdue),
    emailOnRenewal: boolSetting('billing.emailOnRenewal', DEFAULT_AUTOMATION.emailOnRenewal),
    emailOnPaid: boolSetting('billing.emailOnPaid', DEFAULT_AUTOMATION.emailOnPaid),
    emailOnMailboxFull: boolSetting('billing.emailOnMailboxFull', DEFAULT_AUTOMATION.emailOnMailboxFull),
    cardRenewal: boolSetting('billing.cardRenewal', DEFAULT_AUTOMATION.cardRenewal),
    monthlyAutopay: boolSetting('billing.monthlyAutopay', DEFAULT_AUTOMATION.monthlyAutopay),
    directDebit: boolSetting('billing.directDebit', DEFAULT_AUTOMATION.directDebit),
  };
}

export function setBillingAutomation(patch: Partial<BillingAutomation>): BillingAutomation {
  if (patch.autoGenerate !== undefined) setSetting('billing.autoGenerate', patch.autoGenerate ? '1' : '0');
  if (patch.autoIssue !== undefined) setSetting('billing.autoIssue', patch.autoIssue ? '1' : '0');
  if (patch.dunningGraceDays !== undefined) setSetting('billing.dunningGraceDays', String(patch.dunningGraceDays));
  if (patch.dunningCancelDays !== undefined) setSetting('billing.dunningCancelDays', String(patch.dunningCancelDays));
  if (patch.emailOnIssue !== undefined) setSetting('billing.emailOnIssue', patch.emailOnIssue ? '1' : '0');
  if (patch.emailOnOverdue !== undefined) setSetting('billing.emailOnOverdue', patch.emailOnOverdue ? '1' : '0');
  if (patch.emailOnRenewal !== undefined) setSetting('billing.emailOnRenewal', patch.emailOnRenewal ? '1' : '0');
  if (patch.emailOnPaid !== undefined) setSetting('billing.emailOnPaid', patch.emailOnPaid ? '1' : '0');
  if (patch.emailOnMailboxFull !== undefined) setSetting('billing.emailOnMailboxFull', patch.emailOnMailboxFull ? '1' : '0');
  if (patch.cardRenewal !== undefined) setSetting('billing.cardRenewal', patch.cardRenewal ? '1' : '0');
  if (patch.monthlyAutopay !== undefined) setSetting('billing.monthlyAutopay', patch.monthlyAutopay ? '1' : '0');
  if (patch.directDebit !== undefined) setSetting('billing.directDebit', patch.directDebit ? '1' : '0');
  return getBillingAutomation();
}
