/**
 * Presupuestos: modelo, totales, versiones, enlace público y el flujo completo
 * de aceptación (cuenta, factura del pago único, cuotas y avisos).
 *
 * Reglas que sostienen el diseño:
 * - Lo que el cliente acepta coincide al céntimo con lo que luego se factura.
 *   Los totales salen de `computeTotals` (la misma regla que las facturas: la
 *   cuota de IVA se redondea una vez por tipo; el descuento rebaja la base de
 *   cada tipo) y lo recurrente se calcula con el precio unitario YA descontado y
 *   redondeado, que es el que se congela en la suscripción (`unit_cents`).
 * - El cliente ve siempre la última versión ENVIADA (`quote_versions`); editar
 *   un presupuesto ya enviado no cambia lo que ve hasta reenviarlo.
 * - Un presupuesto no es una factura (Verifactu): al aceptar, por defecto solo
 *   se crea el borrador de la factura y se avisa (`onAccept = 'draft'`).
 * - Aceptar es una única transacción local; correos y avisos van después, sin
 *   esperar y sin deshacer nada si fallan.
 */
import { fireAlert } from './alerts';
import { CONDICIONES_CORREO_CON_DOMINIO, CONDICIONES_CORREO_CON_TRASLADO, CONDICIONES_DOMINIO, CONDICIONES_SOLO_CORREO, CONDICIONES_TRASLADO, conMargenVigente } from './condicionescorreo';
import { baseAnualCobrable, cuotaMensual, tieneCuotaMensual } from './cuotascobrables';
import { Permiso, anotarPreciosAutorizados, casilla, enlaceSinGuardar, permisoAceptado, permisoTarjeta, permisosCuota, quitadaDesde, tarjetaActiva } from './tarjetaguardada';
import { clausulaDeCobro, conClausulasDeRenovacion } from './condicionesrenovacion';
import { nifEspanolValido } from './nif';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { auditSystem } from './audit';
import { brandName, canSendMail, fechaCorreo, notifyAdmin, portalPublicUrl, saludoCorreo, sendBrandMail, supportEmail } from './brandmail';
import { ClientAccountError, ensureClientAccount } from './clientaccounts';
import {
  AVISO_SIN_CONFIRMAR_MS,
  PLAZO_CONFIRMAR_MS,
  anotarAdminAvisado,
  anotarEmision,
  aplazarConfirmacion,
  apuntarPorConfirmar,
  porConfirmar,
  quitarPorConfirmar,
  reservarPorConfirmar,
} from './confirmaciones';
import { maquetas, urlMaqueta } from './captacioncircuito';
import { ResultadoConfirmacion, enviarConfirmacionAceptacion } from './correoaceptacion';
import { lecturaDeCobros } from './cobroporconfirmar';
import { cobrosRetiradosDe } from './cobroretirado';
import { getBillingProfile, stripeAdmiteCuenta, stripeDisponible } from './company';
import { config } from './config';
import { countryName, normalizeCountry } from './countries';
import {
  buzonesPorUnidad,
  createInvoice,
  createProduct,
  updateProduct,
  createSubscription,
  getInvoice,
  getCaptacionOportunidad,
  getPlan,
  getProduct,
  listProducts,
  getSetting,
  getUser,
  getWorkspace,
  negocioAll,
  negocioGet,
  negocioRun,
  recordPlanChange,
  resolveAlertsByDedupe,
  setSetting,
  transaction,
  updateWorkspace,
  listWorkspaceUsers,
} from './db';
import { renderInvoicePdf } from './invoicepdf';
import { diaMadrid } from './fechamadrid';
import { INTENTOS_ENVIO, LineDraft, applyAccountDiscount, computeTotals, cuota, esperaTrasIntento, issueInvoice, legalMention, markIssuedInvoicePaid, roundCents } from './routes/billing';
import { NOMBRES_RENOVACION, NOMBRES_WEB, PRODUCTO_WEB_RENOVACION, conAltaDeWebConDatos, plazoDelBorrador } from './nombrescatalogo';
import { getBillingAutomation } from './billingsettings';
import { alCobrarFactura, alEmitirFactura, presupuestoCobrado } from './pagos';
import { pendienteDeFactura } from './saldofacturas';
import {
  ETIQUETA_BIENVENIDA, MINIMO_TRAS_DESCUENTO_CENTS, ajustesRecomendaciones, bienvenidaDe, copiarRecomendacion, desvincularRecomendacion, huecoParaSaldo, lineasDeSaldo, mismoTitular, premioAnulado, premioVigente,
  nif, premiosVigentes, programaActivo, recomendacionDePresupuesto, saldos, vincularDesdeSolicitud, vincularRecomendacion, yaEraCliente,
} from './recomendaciones';
import { skywayPublicUrl } from './sso';
import { planNoCabe, suscribirExcesoDelPlan } from './tope';
import { Provision, condicionDelPlan, describeProvision, enqueueProvisionJobsTx, parseProvision, provisionAfterCommit, provisioningLines, runProvisionJobs } from './provision';
import { InvoiceLine, InvoiceRow, WorkspaceRow } from './types';
import { DOCUMENTOS_LEGALES, DocumentoLegalId, ID_DOCUMENTOS, LegalError, comprobarVersionesVistas, documentosParaAceptar, registrarAceptacionesLegales } from './legal';
import { anotarInformado } from './ofertas';
import { NOMBRES_CORREO_ALTA, PRODUCTOS_CORREO_NEGOCIO } from './nombrescatalogo';
import { conceptoTransferencia, fechaPrueba, id as newId, safeParse, slugify, sumarMeses, titularCuenta } from './util';

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

export type QuoteStatus = 'draft' | 'sent' | 'changes_requested' | 'accepted' | 'rejected' | 'expired' | 'cancelled';
export type QuotePeriod = 'once' | 'monthly' | 'yearly';
/**
 * Cuándo empiezan las cuotas y se activan los servicios de un presupuesto:
 * - `on_payment`: al registrar el cobro del pago al aceptar (lo normal). Si no
 *   hay nada que cobrar al aceptar, no hay a qué esperar y empiezan al aceptar.
 * - `on_accept`: al aceptar, antes de cobrar.
 * - `manual`: cuando la administración los inicie desde la ficha.
 */
export type RecurringStart = 'on_accept' | 'on_payment' | 'manual';
export const RECURRING_STARTS: readonly RecurringStart[] = ['on_payment', 'on_accept', 'manual'];

export interface QuoteLine {
  id: string;
  label: string;
  description?: string;
  qty: number;
  unitCents: number;
  taxRate: number;
  period: QuotePeriod;
  productId?: string | null;
  /**
   * Retención de IRPF (%) de la línea, resuelta al guardar: la del producto del
   * catálogo o, si no hay, la de por defecto del perfil fiscal. Es la que
   * llevará la factura, así que el presupuesto la enseña igual.
   */
  irpfRate?: number;
  /**
   * Qué activa la línea en la cuenta al iniciarse el servicio: instantánea de la
   * `provision` del producto, resuelta al guardar (como `irpfRate`) y congelada
   * en la versión enviada. Ausente = nada. El cliente no la ve nunca.
   */
  provision?: Provision;
  /**
   * Condición de consumo de una línea de plan de alojamiento, resuelta al
   * guardar: cerrado («no consume más de lo contratado») o ampliable («el uso
   * por encima se factura», con el precio). El cliente la ve junto a la línea.
   * Una cuota con la primera aplazada (`firstChargeMonths`) lo dice aquí también.
   */
  condition?: string;
  /**
   * Meses desde el inicio del servicio hasta la primera cuota de una línea
   * `monthly` o `yearly`: instantánea de `first_charge_months` del producto,
   * resuelta al guardar (como `provision`) y congelada en la versión enviada.
   * Ausente = se cobra desde el primer ciclo. Es lo que permite vender una
   * renovación anual con el primer año incluido en el alta.
   */
  firstChargeMonths?: number;
  /**
   * La primera anualidad se paga al aceptar, en la misma factura que el pago
   * único, y la siguiente llega a los 12 meses del inicio del servicio (que es
   * cuando nace su suscripción). La llevan las líneas `yearly` sin la primera
   * cuota aplazada; las guardadas antes de existir no la tienen y siguen
   * cobrándose en el ciclo, como se aceptaron.
   */
  firstYearOnAccept?: true;
  /** Premio de una invitación que gasta la línea. La añade `conDescuentoRecomendacion`, nunca quien edita. */
  recomendacionId?: string;
  /** Descuento de bienvenida de una invitación: va entero en el primer pago. Tampoco lo añade quien edita. */
  invitacionId?: string;
}

/** Línea tal como llega de la API (sin `id` o con él; `taxRate` y `period` opcionales). */
export interface QuoteLineInput {
  id?: string;
  label: string;
  description?: string;
  qty: number;
  unitCents: number;
  taxRate?: number;
  period?: QuotePeriod;
  productId?: string | null;
}

export interface QuoteBucket {
  subtotalCents: number;
  discountCents: number;
  baseCents: number;
  taxCents: number;
  /** Retención de IRPF del grupo (resta del total, como en la factura). */
  irpfCents: number;
  totalCents: number;
  breakdown: { rate: number; baseCents: number; quotaCents: number }[];
}

export interface QuoteTotals {
  once: QuoteBucket;
  monthly: QuoteBucket;
  yearly: QuoteBucket;
  /** `firstYearCents`: lo que es de primeras anualidades, impuestos incluidos (parte de `totalCents`). */
  dueOnAccept: { baseCents: number; taxCents: number; irpfCents: number; totalCents: number; firstYearCents: number };
  /**
   * Lo que se paga cada mes durante el primer año, si alguna cuota mensual empieza en el segundo (la tienda en línea
   * lleva el primero incluido). A cero, todas empiezan en el segundo: `monthly` no se paga hasta entonces.
   */
  monthlyFirstYear?: QuoteBucket;
  /** Ninguna cuota anual se vuelve a pagar hasta el segundo año, y alguna no se ha pagado al aceptar. */
  yearlyFromSecondYear?: true;
}

export interface QuoteRow {
  id: string;
  number: string;
  status: QuoteStatus;
  version: number;
  workspace_id: string | null;
  request_id: string | null;
  customer_name: string;
  contact_name: string;
  email: string;
  phone: string;
  tax_id: string;
  address: string;
  country: string;
  title: string;
  intro: string;
  terms: string;
  notes_internal: string;
  lines: string;
  discount_pct: number;
  deposit_pct: number;
  recurring_start: RecurringStart;
  plan_id: string | null;
  valid_until: number | null;
  currency: string;
  public_token_hash: string | null;
  public_token_enc: string | null;
  sent_at: number | null;
  viewed_at: number | null;
  reminder_sent_at: number | null;
  accepted_at: number | null;
  acceptance: string | null;
  rejected_at: number | null;
  reject_reason: string | null;
  expired_at: number | null;
  cancelled_at: number | null;
  paid_at: number | null;
  transfer_notified_at: number | null;
  /** Recordatorios de pago ya enviados al cliente (0–2) y cuándo fue el último. */
  payment_reminders: number;
  payment_reminder_at: number | null;
  /** Correo sin enviar de un presupuesto automático: el intento que toca (0, ninguno). */
  envio_pendiente: number;
  /** «cuenta correo» a los que una persona confirmó dar acceso al enviarlo (`accesoConfirmado`). */
  acceso_confirmado: string | null;
  deposit_invoice_id: string | null;
  balance_invoice_id: string | null;
  recurring_activated_at: number | null;
  /** Recuperación del inicio al cobrar: intentos, próximo intento y bloqueo manual. */
  start_attempts: number;
  start_retry_at: number | null;
  start_blocked: number;
  /** Aviso «Tus servicios están activos» enviado (o descartado); columna de `ensureProvisionSchema`. */
  provision_notified_at?: number | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  /** Maqueta que acompaña al presupuesto (servicio `maqueta-<slug>` del proyecto de maquetas). */
  propuesta_slug?: string | null;
  /** Dirección de la vista previa que recibe el cliente con el presupuesto. */
  preview_url?: string | null;
}

/** Lo que se congela en cada versión enviada: exactamente lo que ve y acepta el cliente. */
export interface QuoteContent {
  customerName: string;
  contactName: string;
  email: string;
  phone: string;
  taxId: string;
  address: string;
  country: string;
  title: string;
  intro: string;
  terms: string;
  lines: QuoteLine[];
  discountPct: number;
  depositPct: number;
  recurringStart: RecurringStart;
  planId: string | null;
  currency: string;
  /** Vista previa de la web que se propone. Ausente, y no vacía, para no cambiar la huella de los que no la llevan. */
  previewUrl?: string;
}

export interface QuoteInput {
  workspaceId?: string | null;
  requestId?: string | null;
  customerName: string;
  contactName?: string;
  email?: string;
  phone?: string;
  taxId?: string;
  address?: string;
  country?: string;
  title: string;
  intro?: string;
  terms?: string;
  notesInternal?: string;
  lines: QuoteLineInput[];
  discountPct?: number;
  depositPct?: number;
  recurringStart?: RecurringStart;
  planId?: string | null;
  validUntil?: number | null;
  currency?: string;
  /** Maqueta que se convierte en la web del cliente al cobrar (alta automática). */
  propuestaSlug?: string | null;
  /** Vista previa de su web (https). */
  previewUrl?: string | null;
}

export interface QuoteAcceptance {
  name: string;
  taxId: string;
  companyName: string;
  address: string;
  country: string;
  ip: string;
  ua: string;
  via: QuoteActor['via'];
  userId: string | null;
  version: number;
  hash: string;
  at: number;
  note?: string;
  /** Versiones aceptadas del contrato de encargo y las condiciones de dominios. */
  legal?: Partial<Record<DocumentoLegalId, string>>;
  /** Versión de la nota sobre recomendaciones que vio el cliente (`ofertas.ts`); ausente si no la vio. */
  offersNotice?: string;
}

export interface QuoteSettings {
  validDays: number;
  defaultIntro: string;
  defaultTerms: string;
  /** Condiciones de «Solo correo»: sustituyen enteras a las generales. */
  mailOnlyTerms: string;
  /** Las de «Solo correo» con un dominio nuevo. */
  mailDomainTerms: string;
  /** Las de «Solo correo» cuando el cliente traslada a Nubimio un dominio que ya tiene. */
  mailTransferTerms: string;
  /** Las de un dominio (o su sobrecoste) para quien ya es cliente. */
  domainTerms: string;
  /** Las del traslado de un dominio, sin nada más. */
  transferTerms: string;
  onAccept: 'draft' | 'issue' | 'none';
  reminderDays: number;
  /**
   * Inicio de cuotas y servicios de los presupuestos nuevos (cada presupuesto
   * puede cambiarlo). Por defecto, al cobrar.
   */
  defaultStart: RecurringStart;
  /**
   * Días tras la aceptación para recordar al cliente el pago pendiente (0 = no
   * recordar). Se manda otro a los 7 días del primero y ninguno más.
   */
  paymentReminderDays: number;
  /** Días tras la aceptación sin cobro en que se cancela un pedido que espera al pago (0 = nunca). */
  cancelUnpaidDays: number;
  notifyEmail: string;
  /**
   * Las ampliaciones que pide el cliente desde el Área de clientes crean y
   * envían el presupuesto solas (si todo lo pedido se ofrece allí).
   */
  autoQuoteUpgrades: boolean;
  /** Confirmar por correo a quien rellena el formulario de la web que su solicitud ha llegado (`acusesolicitud.ts`). */
  acuseSolicitudes: boolean;
}

export interface QuoteActor {
  via: 'client_link' | 'client_portal' | 'admin';
  ip: string;
  ua: string;
  userId?: string | null;
}

export interface QuoteAcceptInput {
  version: number;
  name: string;
  taxId: string;
  companyName?: string;
  address: string;
  country?: string;
  acceptTerms: true;
  /**
   * Contrato de encargo y condiciones de dominios (`legal.ts`): obligatorios
   * cuando acepta el cliente, con las versiones que ha visto.
   */
  acceptLegal?: boolean;
  legalVersions?: Partial<Record<DocumentoLegalId, string>>;
  /** El texto de la casilla con la que los acepta, tal como lo enseña la web. */
  legalText?: string;
  /** Versión de la nota sobre recomendaciones (`ofertas.ts`), si la página la ha mostrado. */
  offersNotice?: string;
}

export interface PaymentInstructions {
  method: 'bank_transfer';
  amountCents: number;
  currency: string;
  iban: string;
  bic: string;
  bankName: string;
  holder: string;
  concept: string;
  invoiceNumber: string | null;
  stripeUrl: string | null;
  /**
   * Se puede pedir el enlace de pago con tarjeta (`…/stripe-link`): Stripe está
   * configurado, la factura del anticipo está emitida (no en borrador), tiene
   * importe, no está cobrada y no hay un cobro de Stripe en curso.
   */
  cardPayment: boolean;
  /** Casilla para guardar la tarjeta y cobrar con ella las renovaciones; null si no procede. */
  autopay: ReturnType<typeof casilla>;
  paidAt: number | null;
  transferNotifiedAt: number | null;
}

export interface PortalQuote {
  id: string;
  number: string;
  version: number;
  status: QuoteStatus;
  title: string;
  intro: string;
  terms: string;
  /** Dirección de la vista previa de su web, o null. */
  previewUrl: string | null;
  customer: { name: string; contactName: string; email: string; taxId: string; address: string; country: string };
  /** `tradeName`: nombre comercial que encabeza el presupuesto ('' = la razón social). */
  issuer: { tradeName: string; companyName: string; taxId: string; address: string; email: string; phone: string };
  lines: (Omit<QuoteLine, 'productId' | 'provision' | 'condition'> & { amountCents: number })[];
  discountPct: number;
  depositPct: number;
  recurringStart: RecurringStart;
  currency: string;
  totals: QuoteTotals;
  validUntil: number | null;
  sentAt: number | null;
  expired: boolean;
  canAccept: boolean;
  /** Lo que se acepta junto al presupuesto (vacío si aún no se puede aceptar). */
  legalDocuments: { id: DocumentoLegalId; titulo: string; version: string; url: string }[];
  acceptance: null | { name: string; at: number; version: number };
  payment: PaymentInstructions | null;
  /** Aceptado y a la espera del cobro para iniciar las cuotas y los servicios. */
  awaitingPayment: boolean;
  rejectReason: string | null;
  /**
   * Invitaciones: `admite`, se puede escribir un código ahora; `ofertaCents`, el
   * descuento de bienvenida que daría; `descuentoCents`, lo que este presupuesto
   * ya descuenta por invitaciones. Sin IVA.
   */
  invitacion: { admite: boolean; ofertaCents: number; descuentoCents: number };
}

export interface PortalQuoteSummary {
  /** Lo pagado que aún no se ha entregado (las cuotas empiezan al publicar): los nombres, para el Área de clientes. */
  preparing?: string[];
  id: string;
  number: string;
  status: QuoteStatus;
  title: string;
  onceTotalCents: number;
  monthlyTotalCents: number;
  yearlyTotalCents: number;
  /** La cuota entera no se paga hasta el segundo año (con otra que empieza ya, el importe es el de entonces). */
  monthlyFirstYearCents?: number;
  monthlyFromSecondYear?: true;
  yearlyFromSecondYear?: true;
  currency: string;
  validUntil: number | null;
  sentAt: number | null;
  acceptedAt: number | null;
  paidAt: number | null;
  /**
   * Lo que queda por pagar del pago al aceptar (0 si no está aceptado, si ya
   * está cobrado o si no hay pago único). Con `invoiceNumber`, la factura ya
   * está emitida y el cliente la ve entre sus facturas por pagar.
   */
  dueCents: number;
  invoiceNumber: string | null;
  transferNotifiedAt: number | null;
  /** Aceptado y a la espera del cobro para iniciar las cuotas y los servicios. */
  awaitingPayment: boolean;
}

export interface QuoteEvent {
  id: string;
  ts: number;
  type: string;
  actor: string;
  message: string | null;
  version: number | null;
}

/** Error de negocio de presupuestos y solicitudes: la ruta lo traduce a `{ error, code }`. */
export class QuoteError extends Error {
  status: number;
  code: string;
  errors?: Record<string, string>;
  constructor(status: number, code: string, message: string, errors?: Record<string, string>) {
    super(message);
    this.name = 'QuoteError';
    this.status = status;
    this.code = code;
    if (errors) this.errors = errors;
  }
}

// ---------------------------------------------------------------------------
// Ajustes
// ---------------------------------------------------------------------------

const SETTINGS_KEY = 'quotes';

export const DEFAULT_QUOTE_SETTINGS: QuoteSettings = {
  validDays: 30,
  defaultIntro: '',
  defaultTerms: '',
  mailOnlyTerms: CONDICIONES_SOLO_CORREO,
  mailDomainTerms: CONDICIONES_CORREO_CON_DOMINIO,
  mailTransferTerms: CONDICIONES_CORREO_CON_TRASLADO,
  domainTerms: CONDICIONES_DOMINIO,
  transferTerms: CONDICIONES_TRASLADO,
  onAccept: 'draft',
  reminderDays: 3,
  defaultStart: 'on_payment',
  paymentReminderDays: 3,
  cancelUnpaidDays: 30,
  notifyEmail: '',
  autoQuoteUpgrades: false,
  acuseSolicitudes: false,
};

/** Vacías no valen: el presupuesto saldría sin condiciones. */
function condiciones(v: unknown, porDefecto: string): string {
  return typeof v === 'string' && v.trim() ? v.slice(0, 8000) : porDefecto;
}

export function getQuoteSettings(): QuoteSettings {
  const raw = safeParse<Partial<QuoteSettings>>(getSetting(SETTINGS_KEY), {});
  const int = (v: unknown, min: number, max: number, def: number): number =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : def;
  const { cardRenewal } = getBillingAutomation();
  const conClausulas = (texto: string): string => conClausulasDeRenovacion(texto, cardRenewal);
  return {
    validDays: int(raw.validDays, 1, 365, DEFAULT_QUOTE_SETTINGS.validDays),
    defaultIntro: typeof raw.defaultIntro === 'string' ? raw.defaultIntro.slice(0, 4000) : '',
    defaultTerms: conClausulas(typeof raw.defaultTerms === 'string' ? raw.defaultTerms.slice(0, 8000) : ''),
    mailOnlyTerms: conClausulas(condiciones(raw.mailOnlyTerms, DEFAULT_QUOTE_SETTINGS.mailOnlyTerms)),
    mailDomainTerms: conClausulas(condiciones(raw.mailDomainTerms, DEFAULT_QUOTE_SETTINGS.mailDomainTerms)),
    mailTransferTerms: conClausulas(conMargenVigente(condiciones(raw.mailTransferTerms, DEFAULT_QUOTE_SETTINGS.mailTransferTerms))),
    domainTerms: conClausulas(condiciones(raw.domainTerms, DEFAULT_QUOTE_SETTINGS.domainTerms)),
    transferTerms: conClausulas(conMargenVigente(condiciones(raw.transferTerms, DEFAULT_QUOTE_SETTINGS.transferTerms))),
    onAccept: raw.onAccept === 'issue' || raw.onAccept === 'none' ? raw.onAccept : 'draft',
    reminderDays: int(raw.reminderDays, 0, 60, DEFAULT_QUOTE_SETTINGS.reminderDays),
    defaultStart: RECURRING_STARTS.includes(raw.defaultStart as RecurringStart) ? (raw.defaultStart as RecurringStart) : DEFAULT_QUOTE_SETTINGS.defaultStart,
    paymentReminderDays: int(raw.paymentReminderDays, 0, 60, DEFAULT_QUOTE_SETTINGS.paymentReminderDays),
    cancelUnpaidDays: int(raw.cancelUnpaidDays, 0, 365, DEFAULT_QUOTE_SETTINGS.cancelUnpaidDays),
    notifyEmail: typeof raw.notifyEmail === 'string' ? raw.notifyEmail.trim().slice(0, 200) : '',
    autoQuoteUpgrades: raw.autoQuoteUpgrades === true,
    acuseSolicitudes: raw.acuseSolicitudes === true,
  };
}

export function saveQuoteSettings(patch: Partial<QuoteSettings>): QuoteSettings {
  const next: QuoteSettings = { ...getQuoteSettings(), ...patch };
  setSetting(SETTINGS_KEY, JSON.stringify(next));
  return getQuoteSettings();
}

// ---------------------------------------------------------------------------
// Enlace público: 32 bytes aleatorios en base64url (43 caracteres)
// ---------------------------------------------------------------------------

/**
 * La clave que cifra los enlaces vive en un fichero aparte de la base (en la
 * carpeta de datos, solo legible por el proceso). Una copia de la base sin
 * este fichero no permite reconstruir ningún enlace; con él, el administrador
 * puede volver a copiar el enlace de un presupuesto cuando quiera.
 */
const LINK_KEY_FILE = 'quote-links.key';

function linkKey(create: boolean): Buffer | null {
  const file = path.join(config.dataDir, LINK_KEY_FILE);
  try {
    const hex = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, 'hex');
  } catch {
    /* no existe todavía */
  }
  if (!create) return null;
  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(file, key.toString('hex'), { mode: 0o600, flag: 'wx' });
    return key;
  } catch {
    // Otra llamada la ha creado entretanto: se usa la que quedó en disco.
    const hex = fs.readFileSync(file, 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null;
  }
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function encryptToken(token: string): string | null {
  const key = linkKey(true);
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return `v1.${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64url')}`;
}

function decryptToken(enc: string | null): string | null {
  if (!enc || !enc.startsWith('v1.')) return null;
  const key = linkKey(false);
  if (!key) return null;
  try {
    const raw = Buffer.from(enc.slice(3), 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

function newPublicToken(): { token: string; hash: string; enc: string | null } {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token), enc: encryptToken(token) };
}

/** Enlace público del presupuesto, o null si no hay URL pública o no se puede reconstruir. */
export function quotePublicUrl(q: QuoteRow): string | null {
  const base = portalPublicUrl();
  if (!base) return null;
  const token = decryptToken(q.public_token_enc);
  return token ? `${base}/presupuesto/${token}` : null;
}

// ---------------------------------------------------------------------------
// Líneas y totales
// ---------------------------------------------------------------------------

/**
 * Lo que lee el cliente junto a una cuota con la primera aplazada. Impersonal:
 * vale igual en la web y en los correos.
 */
export function condicionPrimeraCuota(meses: number): string {
  return meses === 1
    ? 'La primera cuota se factura al mes del inicio del servicio.'
    : `La primera cuota se factura a los ${meses} meses del inicio del servicio.`;
}

/** Lo mismo junto a una cuota anual que se paga por adelantado. */
export const CONDICION_PRIMERA_ANUALIDAD = 'La primera anualidad se paga al aceptar el presupuesto. La siguiente, a los 12 meses del inicio del servicio.';

/** Descripción de la línea para el cliente: la suya y, debajo, la condición de consumo del plan. */
function conCondicion(l: Pick<QuoteLine, 'description' | 'condition'>): string | undefined {
  return [l.description, l.condition].filter(Boolean).join('\n') || undefined;
}

/** Etiqueta de línea de factura: el esquema de facturas admite 120 caracteres. */
const invoiceLabel = (s: string): string => s.slice(0, 120);

/**
 * Resuelve las líneas: id estable, tipo de IVA (el indicado, el del producto o
 * el del perfil fiscal) y retención de IRPF (la del producto o la de por
 * defecto). Lanza `QuoteError` de validación si un producto no existe.
 */
export function normalizeLines(input: QuoteLineInput[]): QuoteLine[] {
  const profile = getBillingProfile();
  const vistos = new Set<string>();
  const errors: Record<string, string> = {};
  const out = input.map((l, i) => {
    let lineId = typeof l.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(l.id) && !vistos.has(l.id) ? l.id : newId('ql');
    vistos.add(lineId);
    const product = l.productId ? getProduct(l.productId) : undefined;
    if (l.productId && !product) errors[`lines.${i}.productId`] = 'El producto del catálogo no existe.';
    const productRate = product ? (product.tax_exempt ? 0 : product.tax_rate) : undefined;
    const line: QuoteLine = {
      id: lineId,
      label: l.label.trim(),
      qty: l.qty,
      unitCents: l.unitCents,
      taxRate: l.taxRate ?? productRate ?? profile.vatRate,
      period: l.period ?? 'once',
      productId: product ? product.id : null,
      irpfRate: product ? product.irpf_rate || 0 : profile.defaultIrpfRate,
    };
    // Sin descripción en la petición, la del catálogo: el presupuesto dice qué incluye. Vacía a propósito, ninguna.
    const desc = (l.description ?? product?.description ?? '').trim().slice(0, 600);
    if (desc) line.description = desc;
    // La instantánea solo sale del catálogo: lo que diga la petición se ignora.
    const provision = product ? parseProvision(product.provision) : null;
    if (provision && provision.kind !== 'none') line.provision = provision;
    // Un plan de alojamiento dice en la propia línea su condición de consumo
    // (cerrado o ampliable, con el precio del exceso): el cliente la ve y queda
    // congelada en la versión enviada, como el resto de la línea.
    if (provision?.kind === 'hosting_plan') {
      const plan = getPlan(provision.planId);
      if (plan) line.condition = condicionDelPlan(plan);
    }
    const plazo = plazoDelBorrador(line);
    if (plazo) line.condition = [line.condition, plazo].filter(Boolean).join('\n');
    // Cuota con la primera aplazada (una renovación anual con el primer año
    // incluido en el alta): sale del catálogo, como `provision`, y el cliente
    // la lee junto a la línea. Sin ella, la primera anualidad se facturaría en
    // el primer ciclo, a las pocas semanas de pagar el alta.
    const aplazada = product && line.period !== 'once' ? Math.trunc(product.first_charge_months ?? 0) : 0;
    if (aplazada > 0) {
      line.firstChargeMonths = aplazada;
      line.condition = [line.condition, condicionPrimeraCuota(aplazada)].filter(Boolean).join('\n');
    } else if (line.period === 'yearly') {
      line.firstYearOnAccept = true;
      line.condition = [line.condition, CONDICION_PRIMERA_ANUALIDAD].filter(Boolean).join('\n');
    }
    return line;
  });
  if (Object.keys(errors).length > 0) throw new QuoteError(400, 'validation', 'Revisa las líneas del presupuesto.', errors);
  return out;
}

const totalsOpts = () => {
  const profile = getBillingProfile();
  return { defaultTaxRate: profile.vatRate, irpfRate: profile.defaultIrpfRate, regime: 'general' as const };
};

/** Precio unitario de una cuota con el descuento aplicado (el que se congela en la suscripción). */
export function discountedUnit(unitCents: number, discountPct: number): number {
  if (!(discountPct > 0)) return unitCents;
  return unitCents - Math.min(unitCents, cuota(unitCents, Math.min(100, discountPct)));
}

/** Líneas de factura del pago único completo (con su línea de descuento por grupo de IVA/IRPF). */
function onceInvoiceLines(lines: QuoteLine[], discountPct: number): LineDraft[] {
  const raw: LineDraft[] = lines
    .filter((l) => l.period === 'once')
    .map((l) => ({
      label: invoiceLabel(l.label),
      kind: l.recomendacionId || l.invitacionId ? 'discount' : l.productId ? 'product' : 'custom',
      qty: l.qty,
      unitCents: l.unitCents,
      taxRate: l.taxRate,
      irpfRate: l.irpfRate ?? 0,
      ...(l.recomendacionId ? { recomendacionId: l.recomendacionId } : {}),
      ...(l.invitacionId ? { invitacionId: l.invitacionId } : {}),
      discountable: true,
    }));
  applyAccountDiscount(raw, discountPct, getBillingProfile().defaultIrpfRate);
  return raw.map(({ discountable: _d, ...rest }) => rest);
}

function fmtPct(p: number): string {
  return String(Math.round(p * 100) / 100).replace('.', ',');
}

/**
 * Líneas de la factura de anticipo: una por grupo (tipo de IVA, tipo de IRPF)
 * con el porcentaje de la base ya descontada de ese grupo. Al 100 % son las
 * líneas completas del pago único.
 */
function depositInvoiceLines(onceLines: LineDraft[], depositPct: number, number: string): LineDraft[] {
  if (depositPct >= 100) return onceLines;
  if (!(depositPct > 0)) return [];
  const grupos = new Map<string, { taxRate: number; irpfRate: number; base: number }>();
  for (const l of onceLines) {
    const taxRate = l.taxRate ?? 0;
    const irpfRate = l.irpfRate ?? 0;
    const key = `${taxRate}|${irpfRate}`;
    const g = grupos.get(key) ?? { taxRate, irpfRate, base: 0 };
    g.base += roundCents(l.qty * l.unitCents);
    grupos.set(key, g);
  }
  const lista = [...grupos.values()].filter((g) => g.base > 0);
  const multiVat = new Set(lista.map((g) => g.taxRate)).size > 1;
  const multiIrpf = new Set(lista.map((g) => g.irpfRate)).size > 1;
  const out: LineDraft[] = [];
  for (const g of lista) {
    const importe = Math.min(g.base, cuota(g.base, depositPct));
    if (importe <= 0) continue;
    const matices = [multiVat ? `IVA ${fmtPct(g.taxRate)} %` : '', multiIrpf ? `IRPF ${fmtPct(g.irpfRate)} %` : ''].filter(Boolean);
    out.push({
      label: invoiceLabel(`Anticipo del ${fmtPct(depositPct)} % · Presupuesto ${number}${matices.length ? ` (${matices.join(', ')})` : ''}`),
      kind: 'custom',
      qty: 1,
      unitCents: importe,
      taxRate: g.taxRate,
      irpfRate: g.irpfRate,
    });
  }
  return out;
}

/** Las primeras anualidades que se pagan al aceptar, enteras aunque el pago único lleve anticipo. */
function firstYearInvoiceLines(lines: QuoteLine[], discountPct: number): LineDraft[] {
  return recurringDraftLines(lines.filter((l) => l.firstYearOnAccept), 'yearly', discountPct).map((l) => ({
    ...l,
    label: `${invoiceLabel(l.label).slice(0, 106)} (primer año)`,
  }));
}

/**
 * El pago al aceptar del pago único. El descuento de invitación va entero aquí, no
 * a partes: es del primer pago. Si no cabe en el anticipo, se reparte como el resto.
 */
function primerPago(onceLines: LineDraft[], depositPct: number, number: string): LineDraft[] {
  const bienvenida = onceLines.filter((l) => l.invitacionId);
  if (depositPct >= 100 || !(depositPct > 0) || bienvenida.length === 0) return depositInvoiceLines(onceLines, depositPct, number);
  const anticipo = depositInvoiceLines(onceLines.filter((l) => !l.invitacionId), depositPct, number);
  const suma = [...anticipo, ...bienvenida].reduce((s, l) => s + roundCents(l.qty * l.unitCents), 0);
  return suma >= MINIMO_TRAS_DESCUENTO_CENTS ? [...anticipo, ...bienvenida] : depositInvoiceLines(onceLines, depositPct, number);
}

/** Todo lo que se factura al aceptar: el pago único (o su anticipo) y las primeras anualidades. */
function acceptInvoiceLines(lines: QuoteLine[], discountPct: number, depositPct: number, number: string): LineDraft[] {
  return [...primerPago(onceInvoiceLines(lines, discountPct), depositPct, number), ...firstYearInvoiceLines(lines, discountPct)];
}

function recurringDraftLines(lines: QuoteLine[], period: 'monthly' | 'yearly', discountPct: number): LineDraft[] {
  return lines
    .filter((l) => l.period === period)
    .map((l) => ({
      label: invoiceLabel(l.label),
      kind: 'subscription',
      qty: l.qty,
      unitCents: discountedUnit(l.unitCents, discountPct),
      taxRate: l.taxRate,
      irpfRate: l.irpfRate ?? 0,
    }));
}

function bucketFrom(raw: LineDraft[], subtotalBefore: number): QuoteBucket {
  const t = computeTotals(raw, totalsOpts());
  return {
    subtotalCents: subtotalBefore,
    discountCents: subtotalBefore - t.subtotal,
    baseCents: t.subtotal,
    taxCents: t.tax,
    irpfCents: t.irpf,
    totalCents: t.total,
    breakdown: t.taxBreakdown.map((b) => ({ rate: b.rate, baseCents: b.base_cents, quotaCents: b.quota_cents })),
  };
}

const lineAmount = (l: Pick<QuoteLine, 'qty' | 'unitCents'>): number => roundCents(l.qty * l.unitCents);

/**
 * Totales del presupuesto, siempre en servidor y con la regla de las facturas.
 * `number` solo sirve para rotular las líneas de anticipo.
 */
export function computeQuoteTotals(lines: QuoteLine[], discountPct: number, depositPct: number, number = ''): QuoteTotals {
  const sumBefore = (period: QuotePeriod): number => lines.filter((l) => l.period === period).reduce((s, l) => s + lineAmount(l), 0);
  const once = bucketFrom(onceInvoiceLines(lines, discountPct), sumBefore('once'));
  const monthly = bucketFrom(recurringDraftLines(lines, 'monthly', discountPct), sumBefore('monthly'));
  const yearly = bucketFrom(recurringDraftLines(lines, 'yearly', discountPct), sumBefore('yearly'));
  // Con las mismas líneas que la factura: lo anunciado es, al céntimo, lo que se factura.
  const t = computeTotals(acceptInvoiceLines(lines, discountPct, depositPct, number), totalsOpts());
  const firstYearCents = computeTotals(firstYearInvoiceLines(lines, discountPct), totalsOpts()).total;
  const dueOnAccept = { baseCents: t.subtotal, taxCents: t.tax, irpfCents: t.irpf, totalCents: t.total, firstYearCents };
  const cuotas = (period: QuotePeriod) => lines.filter((l) => l.period === period && lineAmount(l) !== 0);
  const aplazada = (l: QuoteLine): boolean => l.firstChargeMonths === 12;
  const primerAnio = lines.filter((l) => l.period === 'monthly' && !aplazada(l));
  const anuales = cuotas('yearly');
  return {
    once,
    monthly,
    yearly,
    dueOnAccept,
    ...(cuotas('monthly').some(aplazada)
      ? { monthlyFirstYear: bucketFrom(recurringDraftLines(primerAnio, 'monthly', discountPct), primerAnio.reduce((s, l) => s + lineAmount(l), 0)) }
      : {}),
    ...(anuales.some(aplazada) && anuales.every((l) => aplazada(l) || l.firstYearOnAccept) ? { yearlyFromSecondYear: true as const } : {}),
  };
}

/** Líneas con su importe (sin descuento: el descuento va aparte en los totales). */
export function linesWithAmounts(lines: QuoteLine[]): (QuoteLine & { amountCents: number })[] {
  return lines.map((l) => ({ ...l, amountCents: lineAmount(l) }));
}

// ---------------------------------------------------------------------------
// Lectura y vistas
// ---------------------------------------------------------------------------

export function getQuote(quoteId: string): QuoteRow | null {
  return negocioGet<QuoteRow>('SELECT * FROM quotes WHERE id = ?', quoteId) ?? null;
}

function parseLines(json: string): QuoteLine[] {
  return safeParse<QuoteLine[]>(json, []);
}

/** Contenido vivo (el del borrador en curso). */
export function quoteContent(q: QuoteRow): QuoteContent {
  return {
    customerName: q.customer_name,
    contactName: q.contact_name,
    email: q.email,
    phone: q.phone,
    taxId: q.tax_id,
    address: q.address,
    country: q.country,
    title: q.title,
    intro: q.intro,
    terms: q.terms,
    lines: parseLines(q.lines),
    discountPct: q.discount_pct,
    depositPct: q.deposit_pct,
    recurringStart: q.recurring_start,
    planId: q.plan_id,
    currency: q.currency,
    ...(q.preview_url ? { previewUrl: q.preview_url } : {}),
  };
}

/**
 * El contenido con los descuentos de invitación que le tocan: el de bienvenida, si
 * llegó invitado, y el saldo que haya acumulado la cuenta. Restan del pago único,
 * sin contar dominios, y del grupo de IVA e IRPF de mayor importe. Se calculan al
 * ver y al enviar: el editor no los recibe como líneas, y el cliente los lee en la
 * versión enviada antes de aceptar.
 */
function conDescuentoRecomendacion(q: QuoteRow, c: QuoteContent): QuoteContent {
  const elegibles: { cents: number; taxRate: number; irpfRate: number }[] = [];
  for (const l of c.lines) {
    if (l.period !== 'once' || parseProvision(l.provision).kind === 'domain') continue;
    elegibles.push({ cents: discountedUnit(lineAmount(l), c.discountPct), taxRate: l.taxRate, irpfRate: l.irpfRate ?? 0 });
  }
  const total = elegibles.reduce((s, l) => s + l.cents, 0);
  const lineas: QuoteLine[] = [];
  const nueva = (id: string, label: string, unitCents: number, taxRate: number, irpfRate: number, marca: Pick<QuoteLine, 'recomendacionId' | 'invitacionId'>): void => {
    lineas.push({ id, label, qty: 1, unitCents, taxRate, irpfRate, period: 'once', productId: null, ...marca });
  };

  const bienvenida = bienvenidaDe(q, c.lines);
  const suHueco = huecoParaSaldo(elegibles, total);
  const usa = bienvenida && suHueco ? Math.min(bienvenida.cents, suHueco.cents) : 0;
  if (bienvenida && suHueco && usa > 0) {
    nueva('descuento-invitacion', ETIQUETA_BIENVENIDA, -usa, suHueco.taxRate, suHueco.irpfRate, { invitacionId: bienvenida.id });
    elegibles.push({ cents: -usa, taxRate: suHueco.taxRate, irpfRate: suHueco.irpfRate });
  }

  if (q.workspace_id) {
    for (const [i, l] of lineasDeSaldo(saldos(q.workspace_id, q.id), huecoParaSaldo(elegibles, total - usa)).entries()) {
      nueva(`descuento-recomendacion${i ? `-${i + 1}` : ''}`, l.label, l.unitCents, l.taxRate, l.irpfRate, { recomendacionId: l.recomendacionId });
    }
  }
  return lineas.length ? { ...c, lines: [...c.lines, ...lineas] } : c;
}

const sinDescuentos = (c: QuoteContent): QuoteContent => ({ ...c, lines: c.lines.filter((l) => !l.recomendacionId && !l.invitacionId) });
const descuentoDeInvitacion = (lines: readonly QuoteLine[]): number => Math.abs(lines.filter((l) => l.recomendacionId || l.invitacionId).reduce((s, l) => s + lineAmount(l), 0));

/** El contenido vivo con el descuento que le toca: el que se enviaría ahora o, cerrado, el que llevó. */
export function contenidoConDescuento(q: QuoteRow): QuoteContent {
  const c = quoteContent(q);
  if (q.status === 'draft' || q.status === 'sent' || q.status === 'changes_requested') return conDescuentoRecomendacion(q, c);
  return { ...c, lines: [...c.lines, ...acceptedContent(q).lines.filter((l) => l.recomendacionId || l.invitacionId)] };
}

/** JSON canónico (claves ordenadas): la huella no puede depender del orden de inserción. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export function contentHash(c: QuoteContent): string {
  return crypto.createHash('sha256').update(canonical(c)).digest('hex');
}

interface VersionRow {
  quote_id: string;
  version: number;
  content: string;
  hash: string;
  sent_at: number;
}

function getVersion(quoteId: string, version: number): VersionRow | undefined {
  return negocioGet<VersionRow>('SELECT * FROM quote_versions WHERE quote_id = ? AND version = ?', quoteId, version);
}

/** Contenido que ve el cliente: la última versión enviada (o el vivo si nunca se envió). */
export function sentContent(q: QuoteRow): QuoteContent {
  if (q.version > 0) {
    const v = getVersion(q.id, q.version);
    if (v) return safeParse<QuoteContent>(v.content, quoteContent(q));
  }
  return quoteContent(q);
}

export function listQuoteVersions(quoteId: string): { version: number; sentAt: number }[] {
  return negocioAll<{ version: number; sent_at: number }>('SELECT version, sent_at FROM quote_versions WHERE quote_id = ? ORDER BY version ASC', quoteId).map(
    (v) => ({ version: v.version, sentAt: v.sent_at }),
  );
}

export function listQuoteEvents(quoteId: string): QuoteEvent[] {
  return negocioAll<QuoteEvent>('SELECT id, ts, type, actor, message, version FROM quote_events WHERE quote_id = ? ORDER BY ts ASC, rowid ASC', quoteId);
}

function addEvent(quoteId: string, type: string, actor: string, message: string | null = null, version: number | null = null): void {
  negocioRun(
    'INSERT INTO quote_events (id, quote_id, ts, type, actor, message, version) VALUES (?, ?, ?, ?, ?, ?, ?)',
    newId('qev'),
    quoteId,
    Date.now(),
    type,
    actor.slice(0, 200),
    message === null ? null : message.slice(0, 2000),
    version,
  );
}

function isDirty(q: QuoteRow): boolean {
  if (q.version === 0) return q.status === 'draft';
  const v = getVersion(q.id, q.version);
  return !v || v.hash !== contentHash(contenidoConDescuento(q));
}

export function acceptanceOf(q: QuoteRow): QuoteAcceptance | null {
  return q.acceptance ? safeParse<QuoteAcceptance | null>(q.acceptance, null) : null;
}

export interface QuoteSummary {
  id: string;
  number: string;
  status: QuoteStatus;
  version: number;
  title: string;
  customerName: string;
  email: string;
  workspaceId: string | null;
  workspaceName: string | null;
  onceTotalCents: number;
  monthlyTotalCents: number;
  yearlyTotalCents: number;
  monthlyFirstYearCents?: number;
  monthlyFromSecondYear?: true;
  yearlyFromSecondYear?: true;
  currency: string;
  validUntil: number | null;
  sentAt: number | null;
  viewedAt: number | null;
  acceptedAt: number | null;
  paidAt: number | null;
  /** Aceptado y a la espera del cobro para iniciar las cuotas y los servicios. */
  awaitingPayment: boolean;
  dirty: boolean;
  createdAt: number;
  updatedAt: number;
}

export function quoteSummary(q: QuoteRow): QuoteSummary {
  const c = contenidoConDescuento(q);
  const t = computeQuoteTotals(c.lines, c.discountPct, c.depositPct, q.number);
  return {
    id: q.id,
    number: q.number,
    status: q.status,
    version: q.version,
    title: q.title,
    customerName: q.customer_name,
    email: q.email,
    workspaceId: q.workspace_id,
    workspaceName: q.workspace_id ? getWorkspace(q.workspace_id)?.name ?? null : null,
    onceTotalCents: t.once.totalCents,
    monthlyTotalCents: t.monthly.totalCents,
    yearlyTotalCents: t.yearly.totalCents,
    ...(t.monthlyFirstYear ? { monthlyFromSecondYear: true as const, monthlyFirstYearCents: t.monthlyFirstYear.totalCents } : {}),
    ...(t.yearlyFromSecondYear ? { yearlyFromSecondYear: true as const } : {}),
    currency: q.currency,
    validUntil: q.valid_until,
    sentAt: q.sent_at,
    viewedAt: q.viewed_at,
    acceptedAt: q.accepted_at,
    paidAt: q.paid_at,
    awaitingPayment: awaitsPayment(q),
    dirty: isDirty(q),
    createdAt: q.created_at,
    updatedAt: q.updated_at,
  };
}

/** «Qué se activará»: una entrada por línea con `provision`, en texto listo para pintar. */
export function provisionPlanOf(lines: QuoteLine[]): { lineId: string; kind: Provision['kind']; label: string; detail: string }[] {
  return provisioningLines(lines).map((l) => {
    const p = parseProvision(l.provision);
    const d = describeProvision(p, l.qty);
    return { lineId: l.id, kind: p.kind, label: `${d.label} · ${l.label}`, detail: d.detail };
  });
}

export function quoteAdminView(q: QuoteRow) {
  const c = quoteContent(q);
  const conDescuento = contenidoConDescuento(q);
  const acc = acceptanceOf(q);
  return {
    ...quoteSummary(q),
    contactName: q.contact_name,
    phone: q.phone,
    taxId: q.tax_id,
    address: q.address,
    country: q.country,
    requestId: q.request_id,
    intro: q.intro,
    terms: q.terms,
    notesInternal: q.notes_internal,
    propuestaSlug: q.propuesta_slug ?? null,
    previewUrl: q.preview_url ?? null,
    // La solicitud pidió una web: no se puede enviar sin su vista previa.
    previewRequired: exigeVistaPrevia(q, c),
    lines: c.lines,
    discountPct: q.discount_pct,
    depositPct: q.deposit_pct,
    recurringStart: q.recurring_start,
    planId: q.plan_id,
    totals: computeQuoteTotals(conDescuento.lines, c.discountPct, c.depositPct, q.number),
    // Aparte de `lines`, que son las que se editan y vuelven. Ya está restado en `totals`.
    descuentoRecomendacionCents: descuentoDeInvitacion(conDescuento.lines),
    acceptance: acc ? { name: acc.name, taxId: acc.taxId, ip: acc.ip, ua: acc.ua ?? '', via: acc.via, version: acc.version, hash: acc.hash, at: acc.at, offersNotice: acc.offersNotice ?? null } : null,
    rejectReason: q.reject_reason,
    depositInvoiceId: q.deposit_invoice_id,
    balanceInvoiceId: q.balance_invoice_id,
    recurringActivatedAt: q.recurring_activated_at,
    transferNotifiedAt: q.transfer_notified_at,
    // Lo aceptado manda: es lo que se activa, aunque el borrador vivo cambiara.
    provisionPlan: provisionPlanOf(q.status === 'accepted' ? acceptedContent(q).lines : c.lines),
  };
}

export function listQuotes(filter: { status?: string; workspaceId?: string; q?: string } = {}): QuoteRow[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.status) {
    where.push('status = ?');
    params.push(filter.status);
  }
  if (filter.workspaceId) {
    where.push('workspace_id = ?');
    params.push(filter.workspaceId);
  }
  if (filter.q) {
    const like = `%${filter.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    where.push("(number LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR customer_name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\')");
    params.push(like, like, like, like);
  }
  return negocioAll<QuoteRow>(`SELECT * FROM quotes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 500`, ...params);
}

export function quoteStatusCounts(workspaceId?: string): Record<QuoteStatus, number> {
  const counts: Record<QuoteStatus, number> = { draft: 0, sent: 0, changes_requested: 0, accepted: 0, rejected: 0, expired: 0, cancelled: 0 };
  const rows = workspaceId
    ? negocioAll<{ status: QuoteStatus; n: number }>('SELECT status, COUNT(*) AS n FROM quotes WHERE workspace_id = ? GROUP BY status', workspaceId)
    : negocioAll<{ status: QuoteStatus; n: number }>('SELECT status, COUNT(*) AS n FROM quotes GROUP BY status');
  for (const r of rows) counts[r.status] = r.n;
  return counts;
}

// ---------------------------------------------------------------------------
// Portal: lectura
// ---------------------------------------------------------------------------

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** Presupuesto del enlace público; null si no existe o el cliente no lo puede ver (borrador o cancelado). */
export function getQuoteByPublicToken(token: string): QuoteRow | null {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const q = negocioGet<QuoteRow>('SELECT * FROM quotes WHERE public_token_hash = ?', hashToken(token));
  if (!q || q.status === 'draft' || q.status === 'cancelled' || q.version < 1) return null;
  return q;
}

/** Los códigos de los enlaces a presupuestos que lleva un texto, sin repetir. */
const codigosEnlazados = (texto: string): string[] => [...new Set([...texto.matchAll(/\/presupuesto\/([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g)].map((m) => m[1]))];

/** Los presupuestos en borrador cuyo enlace lleva un texto: quien lo reciba no podría abrirlos. */
export function borradoresEnlazados(texto: string): QuoteRow[] {
  return codigosEnlazados(texto).flatMap((c) => negocioAll<QuoteRow>("SELECT * FROM quotes WHERE public_token_hash = ? AND status = 'draft'", hashToken(c)));
}

/** ¿Lleva el enlace de uno eliminado o cancelado? Tampoco se abriría, y ya no se puede activar. */
export const enlazaUnoRetirado = (texto: string): boolean =>
  codigosEnlazados(texto).some((c) => !negocioGet("SELECT 1 FROM quotes WHERE public_token_hash = ? AND status <> 'cancelled'", hashToken(c)));

export function getPortalQuoteForWorkspace(workspaceId: string, quoteId: string): QuoteRow | null {
  const q = getQuote(quoteId);
  if (!q || q.workspace_id !== workspaceId || q.status === 'draft' || q.status === 'cancelled' || q.version < 1) return null;
  return q;
}

function isExpired(q: QuoteRow, now = Date.now()): boolean {
  if (q.status === 'expired') return true;
  return (q.status === 'sent' || q.status === 'changes_requested') && q.valid_until != null && q.valid_until < now;
}

function issuerOf() {
  const p = getBillingProfile();
  return { tradeName: p.tradeName, companyName: p.companyName || brandName(), taxId: p.taxId, address: p.address, email: supportEmail() || p.email, phone: p.phone };
}

/** Contenido aceptado (la versión que firmó el cliente); si no, la última enviada. */
export function acceptedContent(q: QuoteRow): QuoteContent {
  const acc = acceptanceOf(q);
  if (acc) {
    const v = getVersion(q.id, acc.version);
    if (v) return safeParse<QuoteContent>(v.content, sentContent(q));
  }
  return sentContent(q);
}

/** ¿Tiene el presupuesto algo que iniciar (cuotas, plan o servicios que se activan)? */
function hasSomethingToStart(c: QuoteContent): boolean {
  return c.lines.some((l) => l.period !== 'once') || !!c.planId || provisioningLines(c.lines).length > 0;
}

/**
 * ¿Empiezan las cuotas y los servicios al aceptar? Sí con `on_accept`, y también
 * con `on_payment` cuando no hay nada que cobrar al aceptar (solo cuotas, o un
 * anticipo del 0 %): no hay cobro al que esperar.
 */
export function startsOnAccept(c: QuoteContent, number: string): boolean {
  if (c.recurringStart === 'on_accept') return true;
  if (c.recurringStart !== 'on_payment') return false;
  return computeQuoteTotals(c.lines, c.discountPct, c.depositPct, number).dueOnAccept.totalCents <= 0;
}

/**
 * Aceptado, sin iniciar y a la espera del cobro (`on_payment`). Con el cobro ya
 * registrado deja de esperar: si aun así no ha empezado, se recupera o queda
 * para revisión manual desde la ficha del presupuesto.
 */
export function awaitsPayment(q: QuoteRow): boolean {
  if (q.status !== 'accepted' || q.recurring_activated_at || q.paid_at) return false;
  const c = acceptedContent(q);
  return c.recurringStart === 'on_payment' && hasSomethingToStart(c);
}

/** La cuota de cada mes, con la del presupuesto que se está pagando, que todavía no ha empezado. */
function cuotaTrasPagar(ws: WorkspaceRow, q: QuoteRow | null | undefined, c: QuoteContent | null): Permiso['cuota'] {
  const actual = cuotaMensual(ws);
  if (!q || !c) return actual;
  const plan = c.planId ? getPlan(c.planId) : undefined;
  if (plan?.interval === 'yearly' || c.currency.toUpperCase() !== 'EUR') return null;
  // Un plan nuevo sustituye al que hubiera.
  const base = plan && ws.plan_id ? cuotaMensual({ ...ws, plan_id: null }) : actual;
  const nueva = computeQuoteTotals(c.lines.filter((l) => l.period === 'monthly'), c.discountPct, c.depositPct, q.number).monthly.baseCents;
  return { monthlyBaseCents: (base?.monthlyBaseCents ?? 0) + nueva, precios: { ...base?.precios, ...(plan ? { [`plan:${plan.id}`]: plan.price_cents } : {}) } };
}

/** Lo que tarda en crear las cuotas de un presupuesto, de sobra. */
const MARGEN_ALTA_MS = 5 * 60_000;

/**
 * El presupuesto con el que el cliente ya autorizó guardar la tarjeta al pagar esa factura, o null si hace
 * falta la casilla. Solo vale para lo que se paga al aceptarlo (punto 1 de las condiciones; Legal, 25-12-2026) y si lo
 * aceptó el cliente, no la administración por él. El permiso cubre todo lo que se cobra a la cuenta: si algo
 * se contrató sin esa cláusula, o si ha quitado una tarjeta después de aceptarla, se le pregunta.
 */
function cobroAceptado(ws: WorkspaceRow, inv: InvoiceRow): { numero: string; clausula: string } | null {
  const conCuotas = negocioAll<QuoteRow>("SELECT * FROM quotes WHERE workspace_id = ? AND status = 'accepted' ORDER BY accepted_at", ws.id)
    .map((q) => ({ q, c: acceptedContent(q) }))
    .filter(({ c }) => !!c.planId || c.lines.some((l) => l.period !== 'once'));
  const este = conCuotas.find(({ q }) => q.deposit_invoice_id === inv.id);
  if (!este) return null;
  for (const { q, c } of conCuotas) {
    const via = acceptanceOf(q)?.via;
    if ((via !== 'client_link' && via !== 'client_portal') || !clausulaDeCobro(c.terms)) return null;
  }
  if (ws.plan_id && !conCuotas.some(({ c }) => c.planId)) return null;
  // Las cuotas que no nacen de esos presupuestos: anteriores o añadidas a mano.
  const altas = conCuotas.flatMap(({ q }) => (q.recurring_activated_at ? [q.recurring_activated_at] : []));
  const cuotas = negocioAll<{ created_at: number }>("SELECT created_at FROM workspace_subscriptions WHERE workspace_id = ? AND status <> 'cancelled'", ws.id);
  if (cuotas.some((s) => !altas.some((a) => Math.abs(s.created_at - a) <= MARGEN_ALTA_MS))) return null;
  if (quitadaDesde(ws.id, este.q.accepted_at ?? 0)) return null;
  return { numero: este.q.number, clausula: clausulaDeCobro(este.c.terms)! };
}

/** Lo que autoriza quien paga esa factura: con la casilla o, si ya lo aceptó con su presupuesto, sin ella. */
export function permisoDeFactura(inv: InvoiceRow): Permiso | null {
  const permiso = permisoAlPagar(inv);
  const ws = permiso && getWorkspace(inv.workspace_id);
  const aceptado = ws ? cobroAceptado(ws, inv) : null;
  return permiso && aceptado ? permisoAceptado(permiso, aceptado.numero, aceptado.clausula) : permiso;
}

/** null si ya tiene una tarjeta guardada o no hay nada que cobrar cada mes o cada año. */
function permisoAlPagar(inv: InvoiceRow): Permiso | null {
  const ws = getWorkspace(inv.workspace_id);
  if (!ws || tarjetaActiva(ws.id)) return null;
  const q = negocioGet<QuoteRow>("SELECT * FROM quotes WHERE deposit_invoice_id = ? AND status = 'accepted' AND recurring_activated_at IS NULL LIMIT 1", inv.id);
  const c = q ? acceptedContent(q) : null;
  const soloDominios = tieneCuotaMensual(ws) || (!!c && (!!c.planId || c.lines.some((l) => l.period === 'monthly')));
  if (soloDominios) {
    // Al pagar se guarda la tarjeta con la que se paga: la domiciliación se elige en el Área de clientes.
    const conCuota = permisosCuota(ws.id, cuotaTrasPagar(ws, q, c), inv.currency).find((p) => p.kind === 'card');
    if (conCuota) return conCuota;
  }
  let base = baseAnualCobrable(ws, Date.now(), soloDominios);
  if (q && c) {
    // Todavía no hay cuotas: se cuentan las del presupuesto que se está pagando.
    const anuales = c.lines.filter((l) => l.period === 'yearly' && (!soloDominios || l.provision?.kind === 'domain'));
    base += computeQuoteTotals(anuales, c.discountPct, c.depositPct, q.number).yearly.baseCents;
  }
  return permisoTarjeta(ws.id, base, inv.currency, soloDominios);
}

export function paymentInstructions(q: QuoteRow): PaymentInstructions | null {
  if (q.status !== 'accepted') return null;
  const profile = getBillingProfile();
  const c = acceptedContent(q);
  const inv = q.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined;
  const monedaDistinta = !!inv && inv.currency.toUpperCase() !== c.currency.toUpperCase();
  const viva = inv && !monedaDistinta && inv.status !== 'void' ? inv : undefined;
  const emitida = viva && viva.status !== 'draft' ? viva : undefined;
  // Con la factura anulada o rectificada por completo no queda nada que pedir.
  // La que aún es un borrador, o ya está cobrada, enseña su total.
  const amount = monedaDistinta ? 0 : !inv
    ? computeQuoteTotals(c.lines, c.discountPct, c.depositPct, q.number).dueOnAccept.totalCents
    : inv.status === 'void'
      ? 0
      : inv.status === 'issued'
        ? pendienteDeFactura(inv)
        : inv.total_cents;
  // Si el banco devolvió el pago, el presupuesto sigue cobrado (sus servicios ya empezaron), pero su factura se debe otra vez.
  const devuelto = emitida?.status === 'issued' && cobrosRetiradosDe(emitida.id).length > 0;
  const paidAt = devuelto ? null : (q.paid_at ?? emitida?.paid_at ?? null);
  const cardPayment =
    !!emitida && emitida.status === 'issued' && !emitida.stripe_pending_session && !paidAt && amount > 0 && stripeDisponible(emitida.workspace_id);
  return {
    method: 'bank_transfer',
    amountCents: amount,
    currency: c.currency,
    iban: monedaDistinta ? '' : profile.iban,
    bic: profile.bic,
    bankName: profile.bankName,
    holder: titularCuenta(profile),
    concept: conceptoTransferencia(emitida?.number ?? q.number),
    invoiceNumber: emitida?.number ?? null,
    stripeUrl: viva && stripeAdmiteCuenta(viva.workspace_id) ? enlaceSinGuardar(viva) : null,
    // Solo con la factura ya emitida (el cliente no emite borradores) y sin un
    // cobro de Stripe en curso sin conciliar (sería un segundo cobro).
    cardPayment,
    autopay: casilla(cardPayment ? permisoDeFactura(emitida!) : null),
    paidAt,
    transferNotifiedAt: q.transfer_notified_at,
  };
}

const ALTAS_DE_CORREO: readonly string[] = [...NOMBRES_CORREO_ALTA, ...PRODUCTOS_CORREO_NEGOCIO];

/**
 * Los documentos que se aceptan con estas líneas. Las condiciones de dominios no
 * se piden en un presupuesto de solo correo (Legal, 25-12-2026). Ante la duda se
 * piden: cualquier línea que no sea de correo (web, dominio, traslado o escrita a
 * mano) las incluye.
 */
export function documentosDelPresupuesto(lineas: readonly QuoteLine[]): DocumentoLegalId[] {
  const deCorreo = (l: QuoteLine) => l.provision?.kind === 'mail' || l.provision?.kind === 'mailboxes';
  const soloCorreo = lineas.some(deCorreo) && lineas.every((l) => deCorreo(l) || ALTAS_DE_CORREO.includes(l.label.trim()));
  return ID_DOCUMENTOS.filter((id) => id !== 'dominios' || !soloCorreo);
}

/** Lo que ve el cliente: SIEMPRE la última versión enviada (o la aceptada, si ya lo está). */
const abierto = (q: QuoteRow): boolean => (q.status === 'sent' || q.status === 'changes_requested') && !isExpired(q);

/** ¿Puede este presupuesto recibir ahora un código de invitación? El negocio tiene que ser nuevo y llevar una web. */
function admiteCodigo(q: QuoteRow, c: QuoteContent): boolean {
  const a = ajustesRecomendaciones();
  if (!abierto(q) || !programaActivo(a) || a.invitadoCents <= 0 || recomendacionDePresupuesto(q.id) || yaEraCliente(q)) return false;
  const tabla = premiosVigentes(a);
  return c.lines.some((l) => !!l.productId && (tabla[l.productId] ?? 0) > 0);
}

function invitacionDe(q: QuoteRow, c: QuoteContent): PortalQuote['invitacion'] {
  const admite = admiteCodigo(q, c);
  return { admite, ofertaCents: admite ? ajustesRecomendaciones().invitadoCents : 0, descuentoCents: descuentoDeInvitacion(c.lines) };
}

/** Deja como versión nueva lo ya enviado con los descuentos que le tocan ahora. Sin correo: lo está viendo. */
function versionarDescuentos(q: QuoteRow, actor: string, motivo: string): void {
  const antes = sentContent(q);
  const c = conDescuentoRecomendacion(q, sinDescuentos(antes));
  const hash = contentHash(c);
  if (hash === contentHash(antes)) return;
  const version = q.version + 1;
  const now = Date.now();
  negocioRun('INSERT INTO quote_versions (quote_id, version, content, hash, sent_at) VALUES (?, ?, ?, ?, ?)', q.id, version, JSON.stringify(c), hash, now);
  negocioRun('UPDATE quotes SET version = ?, updated_at = ? WHERE id = ?', version, now, q.id);
  addEvent(q.id, 'invitacion', actor, motivo, version);
}

/**
 * El cliente escribe en el presupuesto el código de quien le invitó, antes de
 * aceptar y pagar. Devuelve si el descuento ha quedado aplicado; no dice por qué no.
 */
export function indicarCodigoInvitacion(q: QuoteRow, codigo: unknown, actor: QuoteActor): boolean {
  return transaction(() => {
    const actual = getQuote(q.id);
    if (!actual || !abierto(actual) || actual.version === 0 || !admiteCodigo(actual, sentContent(actual))) return false;
    if (!vincularRecomendacion(actual.id, codigo)) return false;
    if (!bienvenidaDe(actual, sentContent(actual).lines)) {
      desvincularRecomendacion(actual.id);
      return false;
    }
    versionarDescuentos(actual, actorLabel(actor), 'Código de invitación aplicado');
    return true;
  });
}

/** ¿Ha aceptado ya este NIF otro presupuesto con el descuento de bienvenida? Se da una sola vez, aún sin cobrar. */
function bienvenidaYaAceptada(q: QuoteRow, taxId: string): boolean {
  const suyo = nif(taxId);
  return suyo !== '' && negocioAll<QuoteRow>("SELECT q.* FROM quotes q JOIN recomendaciones r ON r.quote_id = q.id WHERE q.id <> ? AND q.status = 'accepted'", q.id)
    .some((o) => nif(acceptanceOf(o)?.taxId) === suyo && acceptedContent(o).lines.some((l) => l.invitacionId));
}

/**
 * Al aceptar se conoce el NIF: si resulta ser de quien invita, de quien ya era
 * cliente o de quien ya tiene ese descuento en otro presupuesto, se quita y se
 * pide revisar la versión nueva.
 */
function retirarBienvenidaSiNoToca(q: QuoteRow, versionVista: number | undefined, taxId: string): void {
  const fuera = transaction(() => {
    const actual = getQuote(q.id);
    if (!actual || !abierto(actual) || actual.version !== versionVista || !sentContent(actual).lines.some((l) => l.invitacionId)) return false;
    const r = recomendacionDePresupuesto(actual.id);
    if (!r || (!mismoTitular(actual, r.workspace_id, taxId) && !yaEraCliente(actual, taxId) && !bienvenidaYaAceptada(actual, taxId))) return false;
    desvincularRecomendacion(actual.id);
    versionarDescuentos(actual, 'sistema', 'Descuento de invitación retirado: el negocio no es nuevo');
    return true;
  });
  if (fuera) throw new QuoteError(409, 'quote_changed', 'El descuento de invitación es solo para negocios nuevos. Revisa la versión actualizada antes de aceptar.');
}

export function portalQuoteView(q: QuoteRow): PortalQuote {
  const c = q.status === 'accepted' ? acceptedContent(q) : sentContent(q);
  const acc = acceptanceOf(q);
  const expired = isExpired(q);
  const version = q.status === 'accepted' && acc ? acc.version : q.version;
  return {
    id: q.id,
    number: q.number,
    version,
    status: expired && q.status !== 'expired' ? 'expired' : q.status,
    title: c.title,
    intro: c.intro,
    terms: c.terms,
    previewUrl: vistaPreviaDe(q, c),
    customer: { name: c.customerName, contactName: c.contactName, email: c.email, taxId: c.taxId, address: c.address, country: c.country },
    issuer: issuerOf(),
    // La condición de consumo va también dentro de la descripción: quien pinta
    // el presupuesto sin conocer `condition` la enseña igual.
    lines: linesWithAmounts(c.lines).map(({ productId: _p, provision: _v, condition: _c, recomendacionId: _r, invitacionId: _i, ...l }) => ({ ...l, description: conCondicion({ description: l.description, condition: _c }) })),
    discountPct: c.discountPct,
    depositPct: c.depositPct,
    recurringStart: c.recurringStart,
    currency: c.currency,
    totals: computeQuoteTotals(c.lines, c.discountPct, c.depositPct, q.number),
    validUntil: q.valid_until,
    sentAt: q.sent_at,
    expired,
    canAccept: (q.status === 'sent' || q.status === 'changes_requested') && !expired,
    legalDocuments: (q.status === 'sent' || q.status === 'changes_requested') && !expired ? documentosParaAceptar(documentosDelPresupuesto(c.lines)) : [],
    acceptance: acc ? { name: acc.name, at: acc.at, version: acc.version } : null,
    payment: paymentInstructions(q),
    awaitingPayment: awaitsPayment(q),
    rejectReason: q.reject_reason,
    invitacion: invitacionDe(q, c),
  };
}

export function portalQuoteSummaries(workspaceId: string, limite = 50): PortalQuoteSummary[] {
  const rows = negocioAll<QuoteRow>(
    "SELECT * FROM quotes WHERE workspace_id = ? AND status NOT IN ('draft','cancelled') AND version > 0 ORDER BY COALESCE(sent_at, created_at) DESC LIMIT ?",
    workspaceId,
    limite,
  );
  return rows.map((q) => {
    const c = q.status === 'accepted' ? acceptedContent(q) : sentContent(q);
    const t = computeQuoteTotals(c.lines, c.discountPct, c.depositPct, q.number);
    return {
      id: q.id,
      number: q.number,
      status: isExpired(q) ? 'expired' : q.status,
      title: c.title,
      onceTotalCents: t.once.totalCents,
      monthlyTotalCents: t.monthly.totalCents,
      yearlyTotalCents: t.yearly.totalCents,
      ...(t.monthlyFirstYear ? { monthlyFromSecondYear: true as const, monthlyFirstYearCents: t.monthlyFirstYear.totalCents } : {}),
      ...(t.yearlyFromSecondYear ? { yearlyFromSecondYear: true as const } : {}),
      currency: c.currency,
      validUntil: q.valid_until,
      sentAt: q.sent_at,
      acceptedAt: q.accepted_at,
      paidAt: q.paid_at,
      ...portalQuoteDue(q),
      awaitingPayment: awaitsPayment(q),
      ...sinEntregar(q, c),
    };
  });
}

/**
 * Pagado y todavía sin entregar: la web a medida o de plan cuyas cuotas empiezan al publicar. Hasta entonces no hay
 * cuota, plan ni servicio, y sin esto el Área de clientes parecería vacía justo después de pagar.
 */
function sinEntregar(q: QuoteRow, c: QuoteContent): Pick<PortalQuoteSummary, 'preparing'> {
  if (q.status !== 'accepted' || !q.paid_at || q.recurring_activated_at || c.recurringStart !== 'manual') return {};
  if (!c.lines.some((l) => l.period !== 'once')) return {};
  const nombres = c.lines
    .filter((l) => l.period === 'once' && l.unitCents > 0)
    .filter((l) => !l.productId || ['web', 'app', 'ia'].includes(getProduct(l.productId)?.category ?? ''))
    .map((l) => l.label);
  return nombres.length > 0 ? { preparing: nombres } : {};
}

/** Pago pendiente de un presupuesto aceptado, para el resumen del Área de clientes. */
function portalQuoteDue(q: QuoteRow): Pick<PortalQuoteSummary, 'dueCents' | 'invoiceNumber' | 'transferNotifiedAt'> {
  const pago = paymentInstructions(q);
  if (!pago || pago.paidAt) return { dueCents: 0, invoiceNumber: null, transferNotifiedAt: null };
  return { dueCents: Math.max(0, pago.amountCents), invoiceNumber: pago.invoiceNumber, transferNotifiedAt: pago.transferNotifiedAt };
}

/** Marca la primera vista de la versión enviada (se reinicia en cada envío). */
export function markQuoteViewed(q: QuoteRow): void {
  if (q.viewed_at) return;
  const t = Date.now();
  if (negocioRun('UPDATE quotes SET viewed_at = ? WHERE id = ? AND viewed_at IS NULL', t, q.id) === 1) {
    addEvent(q.id, 'viewed', 'cliente', null, q.version);
    q.viewed_at = t;
  }
}

// ---------------------------------------------------------------------------
// Administración: crear, editar, enviar…
// ---------------------------------------------------------------------------

function nextQuoteNumber(): string {
  const year = new Date().getFullYear();
  negocioRun('INSERT INTO quote_counters (year, next_seq) VALUES (?, 1) ON CONFLICT(year) DO NOTHING', year);
  const row = negocioGet<{ next_seq: number }>('SELECT next_seq FROM quote_counters WHERE year = ?', year)!;
  negocioRun('UPDATE quote_counters SET next_seq = next_seq + 1 WHERE year = ?', year);
  return `PRE-${year}-${String(row.next_seq).padStart(4, '0')}`;
}

function checkRefs(input: { workspaceId?: string | null; requestId?: string | null; planId?: string | null }): void {
  const errors: Record<string, string> = {};
  if (input.workspaceId && !getWorkspace(input.workspaceId)) errors.workspaceId = 'La cuenta no existe.';
  if (input.requestId && !negocioGet('SELECT 1 FROM requests WHERE id = ?', input.requestId)) errors.requestId = 'La solicitud no existe.';
  if (input.planId && !getPlan(input.planId)) errors.planId = 'El plan no existe.';
  if (Object.keys(errors).length > 0) throw new QuoteError(400, 'validation', 'Revisa los datos del presupuesto.', errors);
}

/** Quien figura en la línea de tiempo de un presupuesto de ampliación creado solo desde el Área de clientes. */
export const AUTO_UPGRADE_ACTOR = 'sistema (ampliación del Área de clientes)';

/**
 * Presupuestos de ampliación creados solos para una cuenta desde `sinceMs`. Se
 * cuentan en la base de datos (por su evento de creación), no en memoria: un
 * reinicio no reabre el cupo.
 */
export function countAutoUpgradeQuotes(workspaceId: string, sinceMs: number): number {
  return (
    negocioGet<{ n: number }>(
      `SELECT COUNT(*) AS n FROM quotes q
         JOIN quote_events e ON e.quote_id = q.id AND e.type = 'created' AND e.actor = ?
        WHERE q.workspace_id = ? AND q.created_at >= ?`,
      AUTO_UPGRADE_ACTOR,
      workspaceId,
      sinceMs,
    )?.n ?? 0
  );
}

/** Crea un presupuesto en borrador. `actor` es quien lo crea (para la línea de tiempo). */
export function createQuote(input: QuoteInput, actor: string, createdBy: string | null = null): QuoteRow {
  checkRefs(input);
  const settings = getQuoteSettings();
  const profile = getBillingProfile();
  const lines = normalizeLines(input.lines);
  const enDosPagos = conAltaDeWebConDatos(lines);
  const id = newId('quo');
  const t = Date.now();
  transaction(() => {
    const number = nextQuoteNumber();
    const tok = newPublicToken();
    negocioRun(
      `INSERT INTO quotes (id, number, status, version, workspace_id, request_id, customer_name, contact_name, email, phone, tax_id, address, country,
         title, intro, terms, notes_internal, lines, discount_pct, deposit_pct, recurring_start, plan_id, valid_until, currency,
         public_token_hash, public_token_enc, created_by, created_at, updated_at)
       VALUES (?, ?, 'draft', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      number,
      input.workspaceId ?? null,
      input.requestId ?? null,
      input.customerName.trim(),
      (input.contactName ?? '').trim(),
      (input.email ?? '').trim().toLowerCase(),
      (input.phone ?? '').trim(),
      (input.taxId ?? '').trim(),
      (input.address ?? '').trim(),
      normalizeCountry(input.country),
      input.title.trim(),
      input.intro ?? settings.defaultIntro,
      input.terms ?? settings.defaultTerms,
      input.notesInternal ?? '',
      JSON.stringify(lines),
      input.discountPct ?? 0,
      input.depositPct ?? (enDosPagos ? 50 : 100),
      // «manual»: las cuotas se inician desde la ficha al publicar la web.
      input.recurringStart ?? (enDosPagos ? 'manual' : settings.defaultStart),
      input.planId ?? null,
      input.validUntil ?? null,
      (input.currency ?? profile.currency).toUpperCase(),
      tok.hash,
      tok.enc,
      createdBy,
      t,
      t,
    );
    if (input.propuestaSlug) negocioRun('UPDATE quotes SET propuesta_slug = ? WHERE id = ?', input.propuestaSlug, id);
    if (input.previewUrl) negocioRun('UPDATE quotes SET preview_url = ? WHERE id = ?', input.previewUrl, id);
    addEvent(id, 'created', actor);
    if (input.requestId) {
      vincularDesdeSolicitud(id, input.requestId);
      negocioRun("UPDATE requests SET quote_id = COALESCE(quote_id, ?), status = CASE WHEN status = 'new' THEN 'in_progress' ELSE status END, updated_at = ? WHERE id = ?", id, t, input.requestId);
    }
  });
  return getQuote(id)!;
}

/** Se limita a propuestas de captación no aceptadas; no modifica el circuito contractual. */
function bajaDePropuesta(q: QuoteRow): boolean {
  return !!q.propuesta_slug && q.status !== 'accepted' && getCaptacionOportunidad(q.propuesta_slug)?.no_contactar === 1;
}

const AVISO_BAJA_PROPUESTA = 'La oportunidad de captación está de baja. No se envía la propuesta.';

function assertEditable(q: QuoteRow): void {
  if (q.status === 'accepted' || q.status === 'cancelled') {
    throw new QuoteError(409, 'quote_locked', q.status === 'accepted' ? 'Un presupuesto aceptado no se puede modificar.' : 'Un presupuesto cancelado no se puede modificar.');
  }
}

export function updateQuote(q: QuoteRow, patch: Partial<QuoteInput>, actor: string): QuoteRow {
  assertEditable(q);
  checkRefs(patch);
  const fields: Record<string, unknown> = {};
  if (patch.workspaceId !== undefined) fields.workspace_id = patch.workspaceId || null;
  if (patch.requestId !== undefined) fields.request_id = patch.requestId || null;
  if (patch.customerName !== undefined) fields.customer_name = patch.customerName.trim();
  if (patch.contactName !== undefined) fields.contact_name = patch.contactName.trim();
  if (patch.email !== undefined) fields.email = patch.email.trim().toLowerCase();
  if (patch.phone !== undefined) fields.phone = patch.phone.trim();
  if (patch.taxId !== undefined) fields.tax_id = patch.taxId.trim();
  if (patch.address !== undefined) fields.address = patch.address.trim();
  if (patch.country !== undefined) fields.country = normalizeCountry(patch.country);
  if (patch.title !== undefined) fields.title = patch.title.trim();
  if (patch.intro !== undefined) fields.intro = patch.intro;
  if (patch.terms !== undefined) fields.terms = patch.terms;
  if (patch.notesInternal !== undefined) fields.notes_internal = patch.notesInternal;
  if (patch.lines !== undefined) fields.lines = JSON.stringify(normalizeLines(patch.lines));
  if (patch.discountPct !== undefined) fields.discount_pct = patch.discountPct;
  if (patch.depositPct !== undefined) fields.deposit_pct = patch.depositPct;
  if (patch.recurringStart !== undefined) fields.recurring_start = patch.recurringStart;
  if (patch.planId !== undefined) fields.plan_id = patch.planId || null;
  if (patch.validUntil !== undefined) fields.valid_until = patch.validUntil;
  if (patch.currency !== undefined) fields.currency = patch.currency.toUpperCase();
  if (patch.propuestaSlug !== undefined) fields.propuesta_slug = patch.propuestaSlug || null;
  if (patch.previewUrl !== undefined) fields.preview_url = patch.previewUrl || null;
  const keys = Object.keys(fields);
  if (keys.length === 0) return q;
  fields.updated_at = Date.now();
  const all = Object.keys(fields);
  transaction(() => {
    // Se relee dentro de la transacción: un presupuesto aceptado entretanto ya no se toca.
    const actual = getQuote(q.id);
    if (!actual) throw new QuoteError(404, 'quote_not_found', 'El presupuesto no existe.');
    assertEditable(actual);
    negocioRun(`UPDATE quotes SET ${all.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...all.map((k) => fields[k]), q.id);
    if (actual.version > 0) addEvent(q.id, 'updated', actor, 'Cambios sin enviar al cliente.', null);
  });
  return getQuote(q.id)!;
}

/** Moneda en la que factura la cuenta (o el emisor, si aún no hay cuenta). */
function expectedCurrency(workspaceId: string | null): string {
  const ws = workspaceId ? getWorkspace(workspaceId) : undefined;
  const plan = ws?.plan_id ? getPlan(ws.plan_id) : undefined;
  return (plan?.currency ?? getBillingProfile().currency).toUpperCase();
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

/**
 * Quien solicita una web o una tienda en el formulario recibe siempre su vista previa con el
 * presupuesto (decisión del usuario, 25-12-2026; condición de Legal). Lo dice la
 * solicitud (`meta.vistaPrevia`). Si al final solo se le presupuesta correo o un
 * dominio, no hay web que enseñar.
 */
function exigeVistaPrevia(q: Pick<QuoteRow, 'request_id'>, c: QuoteContent): boolean {
  if (!q.request_id) return false;
  const meta = safeParse<Record<string, unknown>>(negocioGet<{ meta: string }>('SELECT meta FROM requests WHERE id = ?', q.request_id)?.meta ?? '', {});
  const activa = c.lines.map((l) => parseProvision(l.provision).kind);
  return !!meta.vistaPrevia && activa.some((k) => !['mail', 'mailboxes', 'domain'].includes(k));
}

/** La dirección indicada o, sin ella, la de la maqueta que acompaña al presupuesto mientras esté publicada. */
function vistaPreviaDe(q: QuoteRow, c: QuoteContent): string | null {
  return c.previewUrl ?? (q.propuesta_slug ? urlMaqueta(maquetas(q.propuesta_slug).get(q.propuesta_slug)) : null);
}

/** Lo que tiene que cumplir un presupuesto para enviarse (y, después, aceptarse). */
/**
 * Una web de una página se presupuesta siempre con su renovación desde el segundo año: sin ella, el cliente
 * aceptaría sin ver lo que pagará después. Rige cuando el catálogo tiene la renovación activa y con la primera
 * cuota aplazada. Se mira el producto de la línea y, en una escrita a mano, cómo empieza su texto. Una línea a
 * 0 € no cuenta.
 */
function faltaRenovacionWeb(lines: QuoteLine[]): boolean {
  const es = (l: QuoteLine, nombres: readonly string[]) => {
    const producto = l.productId ? getProduct(l.productId)?.name : undefined;
    return nombres.some((n) => producto === n || l.label.startsWith(n));
  };
  const hayWeb = lines.some((l) => l.period === 'once' && l.unitCents > 0 && es(l, NOMBRES_WEB));
  const enCatalogo = () => listProducts(false).some((p) => p.active && (p.first_charge_months ?? 0) > 0 && NOMBRES_RENOVACION.includes(p.name));
  return hayWeb && enCatalogo() && !lines.some((l) => l.period === 'yearly' && (l.firstChargeMonths ?? 0) > 0 && es(l, NOMBRES_RENOVACION));
}

/** Solo al congelar una versión nueva: lo que un cliente ya recibió no cambia. Como al guardar
 * un borrador (normalizeLines), una línea que selecciona un producto no puede referirse a uno
 * inexistente: revisarla o convertirla expresamente en libre evita perder prestaciones del catálogo.
 * La oferta estándar moderna identifica ambos productos mediante el grupo comercial explícito
 * «Web de una página» del catálogo (además de slug o nombre conocido). Los productos antiguos
 * desagrupados conservan su circuito histórico. La pareja moderna es una alta y una renovación
 * anual a los 12 meses. Los importes se negocian: incluso un alta de promoción a 0 €
 * es válida, siempre que la renovación tenga un precio positivo tras el descuento global. Otros
 * productos o líneas libres pueden tener las condiciones que se pacten, sin deducirlas del texto. */
function assertNuevaVersion(c: QuoteContent): void {
  const productos = c.lines.map((l) => l.productId ? getProduct(l.productId) : undefined);
  const faltan: Record<string, string> = {};
  c.lines.forEach((l, i) => {
    if (l.productId && !productos[i]) faltan[`lines.${i}.productId`] = 'El producto ya no existe. Elige otro o utiliza una línea libre.';
  });
  if (Object.keys(faltan).length) {
    throw new QuoteError(409, 'quote_product_deleted', 'Hay líneas con productos que ya no están en el catálogo. Revísalas antes de enviar el presupuesto.', faltan);
  }
  const lineasDe = (slug: string, nombres: readonly string[]) => c.lines.filter((_, i) => {
    const p = productos[i];
    return !!p && p.service_group === 'Web de una página' && (p.slug === slug || nombres.includes(p.name) || nombres.some((n) => slugify(n) === p.slug));
  });
  const altas = lineasDe('pack-arranque', NOMBRES_WEB);
  if (!altas.length) return; // Por sí sola, la renovación de un cliente existente es válida.
  const renovaciones = lineasDe('renovacion-pack-arranque', NOMBRES_RENOVACION);
  if (altas.length !== 1 || altas[0]!.qty !== 1 || altas[0]!.period !== 'once' || renovaciones.length !== 1 || renovaciones[0]!.qty !== 1) {
    throw new QuoteError(409, 'falta_renovacion', 'La oferta estándar necesita exactamente una alta de pago único y una renovación (cantidad 1 cada una). Para varias webs, prepara presupuestos separados o usa un circuito personalizado.');
  }
  const r = renovaciones[0]!;
  if (r.period !== 'yearly' || r.firstChargeMonths !== 12 || r.firstYearOnAccept || discountedUnit(r.unitCents, c.discountPct) <= 0) {
    throw new QuoteError(409, 'falta_renovacion', `La web de una página necesita su renovación anual «${PRODUCTO_WEB_RENOVACION}» con importe positivo después de descuentos y primera cuota a los 12 meses. Revisa las líneas y el catálogo, o utiliza un producto personalizado si las condiciones son distintas.`);
  }
}

function assertSendable(q: QuoteRow, c: QuoteContent): void {
  const errors: Record<string, string> = {};
  if (!c.customerName.trim()) errors.customerName = 'Indica el cliente.';
  if (!c.title.trim()) errors.title = 'Indica el título.';
  if (!EMAIL_RE.test(c.email)) errors.email = 'Indica un correo electrónico válido para enviar el presupuesto.';
  if (c.lines.length === 0) errors.lines = 'Añade al menos una línea.';
  if (Object.keys(errors).length > 0) throw new QuoteError(400, 'validation', 'Completa el presupuesto antes de enviarlo.', errors);
  if (exigeVistaPrevia(q, c) && !vistaPreviaDe(q, c)) {
    throw new QuoteError(409, 'falta_vista_previa', 'Falta la vista previa de la web o de la tienda. Añade su dirección antes de enviar el presupuesto.');
  }
  if (faltaRenovacionWeb(c.lines)) {
    throw new QuoteError(409, 'falta_renovacion', `Falta la renovación de la web. Añade la línea «${PRODUCTO_WEB_RENOVACION}», con la primera cuota aplazada, antes de enviar el presupuesto.`);
  }
  const moneda = expectedCurrency(q.workspace_id);
  if (c.currency.toUpperCase() !== moneda) {
    throw new QuoteError(409, 'quote_currency_mismatch', `El presupuesto está en ${c.currency} y la cuenta factura en ${moneda}. Una factura no puede mezclar monedas.`);
  }
  if (c.planId) {
    const plan = getPlan(c.planId);
    if (!plan) throw new QuoteError(400, 'validation', 'El plan no existe.', { planId: 'El plan no existe.' });
    // La cuota de un plan con precio se facturaría además de lo presupuestado:
    // el cliente pagaría algo que no ha visto en el presupuesto.
    if (plan.price_cents > 0) {
      throw new QuoteError(409, 'quote_plan_priced', `El plan «${plan.name}» tiene precio propio y se facturaría aparte. Elige un plan sin precio o añade su cuota como línea del presupuesto.`);
    }
  }
}

/** Importe con formato español («1.234,50 €»). Lo usan también los avisos del Área de clientes. */
export function fmtEur(cents: number, currency: string): string {
  const abs = Math.abs(cents);
  const entero = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${cents < 0 ? '-' : ''}${entero},${String(abs % 100).padStart(2, '0')} ${currency === 'EUR' ? '€' : currency}`;
}

function fmtFecha(ms: number | null): string {
  return ms == null ? '' : diaMadrid(ms).split('-').reverse().join('/');
}

/** Una cuota que no se paga el primer año lo dice junto a su importe: sin ello, se lee como si empezara ya. */
const desdeSegundo = (aplazada: unknown, anual = false): string => (aplazada ? `, desde el segundo${anual ? '' : ' año'}` : '');

export function totalsDetails(t: QuoteTotals, currency: string, depositPct: number): { label: string; value: string }[] {
  const d: { label: string; value: string }[] = [];
  if (t.once.subtotalCents !== 0) d.push({ label: 'Pago único', value: `${fmtEur(t.once.totalCents, currency)} (impuestos incluidos)` });
  if (t.monthlyFirstYear?.subtotalCents) d.push({ label: 'Cuota mensual, primer año', value: `${fmtEur(t.monthlyFirstYear.totalCents, currency)} al mes (impuestos incluidos)` });
  if (t.monthly.subtotalCents !== 0) d.push({ label: 'Cuota mensual', value: `${fmtEur(t.monthly.totalCents, currency)} al mes${desdeSegundo(t.monthlyFirstYear)} (impuestos incluidos)` });
  if (t.yearly.subtotalCents !== 0) d.push({ label: 'Cuota anual', value: `${fmtEur(t.yearly.totalCents, currency)} al año${desdeSegundo(t.yearlyFromSecondYear, true)} (impuestos incluidos)` });
  const partes = [t.once.subtotalCents === 0 ? '' : depositPct < 100 ? `${fmtPct(depositPct)} % del pago único` : 'pago único', t.dueOnAccept.firstYearCents > 0 ? 'primera anualidad' : ''].filter(Boolean);
  if (t.dueOnAccept.firstYearCents > 0 || (depositPct < 100 && t.once.subtotalCents !== 0)) {
    d.push({ label: 'Al aceptar', value: `${fmtEur(t.dueOnAccept.totalCents, currency)} (${partes.join(' y ')})` });
  }
  return d;
}

/** Saludo de los correos al cliente: de usted, con su nombre si lo hay. */
function saludo(nombre: string | null | undefined): string {
  return saludoCorreo(nombre);
}

/** Enlace al panel de Skyway para los avisos a la administración, o undefined si no se conoce su URL. */
export function enlacePanel(label: string, ruta: string): { label: string; url: string } | undefined {
  const base = skywayPublicUrl();
  return base ? { label, url: `${base}${ruta}` } : undefined;
}

/** Cliente y cuenta del resumen de un aviso a la administración. */
export function quienDetails(customerName: string, workspaceId: string | null): { label: string; value: string }[] {
  const cuenta = workspaceId ? getWorkspace(workspaceId)?.name : undefined;
  return [
    { label: 'Cliente', value: customerName },
    ...(cuenta && cuenta !== customerName ? [{ label: 'Cuenta', value: cuenta }] : []),
  ];
}

/** Cómo se paga, en las palabras de siempre: con tarjeta solo si hay enlace de pago. */
export function frasePago(conTarjeta: boolean): string {
  return conTarjeta
    ? 'Puedes pagar con tarjeta desde un enlace de pago, en la página del presupuesto, o por transferencia bancaria con los datos del resumen.'
    : 'Puedes pagar por transferencia bancaria con los datos del resumen.';
}

/**
 * Datos de la transferencia para el resumen, con el titular de la cuenta: el
 * banco del cliente comprueba que coincide con el IBAN (decisión del
 * presidente, 21-12-2026; es la única vez que el nombre sale en un correo).
 */
export function datosTransferencia(pago: PaymentInstructions): { label: string; value: string }[] {
  return [
    { label: 'Importe', value: fmtEur(pago.amountCents, pago.currency) },
    { label: 'IBAN', value: pago.iban },
    ...(pago.holder ? [{ label: 'Titular de la cuenta', value: pago.holder }] : []),
    ...(pago.bic ? [{ label: 'BIC', value: pago.bic }] : []),
    { label: 'Concepto', value: pago.concept },
  ];
}

function pdfFilename(q: QuoteRow): string {
  return `presupuesto-${q.number.replace(/[^A-Za-z0-9._-]/g, '-')}.pdf`;
}

export function quoteFilename(q: QuoteRow): string {
  return pdfFilename(q);
}

/** Envía (o reenvía) el presupuesto: congela la versión y, si se pide, manda el correo. */
export async function sendQuote(
  q: QuoteRow,
  opts: { sendEmail?: boolean; message?: string; validDays?: number; persona?: boolean },
  actor: string,
): Promise<{ quote: QuoteRow; url: string | null; emailed: boolean; emailError?: string; newVersion: boolean }> {
  assertEditable(q);
  const newVersion = registrarEnvio(q, opts, actor);
  const sent = getQuote(q.id)!;
  const url = quotePublicUrl(sent);
  if (opts.sendEmail === false) return { quote: sent, url, emailed: false, newVersion };
  const res = await emailQuoteToClient(sent, url, { mensaje: opts.message });
  if (res.ok) addEvent(sent.id, 'emailed', 'sistema', `Enviado a ${sent.email}`, sent.version);
  return res.ok ? { quote: sent, url, emailed: true, newVersion } : { quote: sent, url, emailed: false, emailError: res.error, newVersion };
}

/** Hasta cuándo vale, si se ha elegido una fecha que no ha pasado; null, los días de siempre desde el envío. */
export const validezPropia = (q: QuoteRow, ahora: number): number | null => (q.valid_until && q.valid_until > ahora ? q.valid_until : null);

const marcaDeAcceso = (workspaceId: string | null, email: string): string => `${workspaceId ?? ''} ${email.trim().toLowerCase()}`;

/**
 * Aceptar un presupuesto crea el propietario de su cuenta si no tiene. En una cuenta
 * que ya existe eso es dar acceso a sus datos: solo vale si una persona envió el
 * presupuesto a ese correo y para esa cuenta, o si lo acepta la administración (su
 * ruta lo comprueba). Lo que haya cambiado un token entretanto no cuenta.
 */
const accesoConfirmado = (q: QuoteRow, email: string, via: QuoteActor['via']): boolean =>
  !q.workspace_id || via === 'admin' || q.acceso_confirmado === marcaDeAcceso(q.workspace_id, email);

/**
 * Lo que se guarda al enviar un presupuesto. `automatico`: lo envía Skyway sin nadie
 * delante; el correo queda anotado aquí mismo y sale con `enviarPresupuestoPendiente`,
 * aunque Skyway se reinicie o el correo falle. `persona`: lo envía alguien con su sesión,
 * que así confirma a quién se da acceso (`accesoConfirmado`). Devuelve si la versión es nueva.
 */
export function registrarEnvio(q: QuoteRow, opts: { validDays?: number; automatico?: boolean; persona?: boolean }, actor: string): boolean {
  let newVersion = false;
  transaction(() => {
    const actual = getQuote(q.id);
    if (!actual) throw new QuoteError(404, 'quote_not_found', 'El presupuesto no existe.');
    assertEditable(actual);
    if (bajaDePropuesta(actual)) throw new QuoteError(409, 'baja', AVISO_BAJA_PROPUESTA);
    const c = conDescuentoRecomendacion(actual, quoteContent(actual));
    const now = Date.now();
    const hash = contentHash(c);
    let version = actual.version;
    const ultima = version > 0 ? getVersion(actual.id, version) : undefined;
    const nuevaVersion = !ultima || ultima.hash !== hash;
    if (nuevaVersion) assertNuevaVersion(c);
    assertSendable(actual, c);
    if (nuevaVersion) {
      // El aprovisionamiento web encola por línea, pero altas_web tiene una sola alta por
      // quote_id y no consume qty. No ofrecer dos altas que solo podrían entregar una.
      // Solo al enviar una versión nueva; no se reescribe lo que el cliente ya recibió.
      const webs = c.lines.filter((l) => l.provision && parseProvision(l.provision).kind === 'web');
      if (webs.length > 1 || webs.some((l) => l.qty !== 1)) {
        throw new QuoteError(409, 'quote_web_multiple', 'Cada presupuesto permite una sola web con alta automática (cantidad 1). Para varias webs, prepara presupuestos separados o un circuito personalizado manual.');
      }
      version += 1;
      newVersion = true;
      negocioRun('INSERT INTO quote_versions (quote_id, version, content, hash, sent_at) VALUES (?, ?, ?, ?, ?)', actual.id, version, JSON.stringify(c), hash, now);
    }
    const validUntil = opts.validDays ? now + opts.validDays * DAY_MS : (validezPropia(actual, now) ?? now + getQuoteSettings().validDays * DAY_MS);
    // Un presupuesto antiguo sin enlace (o con la clave perdida) recibe uno nuevo.
    let tokenSql = '';
    const tokenParams: unknown[] = [];
    if (!actual.public_token_hash || !decryptToken(actual.public_token_enc)) {
      if (!actual.public_token_hash || actual.version === 0) {
        const tok = newPublicToken();
        tokenSql = ', public_token_hash = ?, public_token_enc = ?';
        tokenParams.push(tok.hash, tok.enc);
      }
    }
    negocioRun(
      `UPDATE quotes SET status = 'sent', version = ?, sent_at = ?, viewed_at = NULL, reminder_sent_at = NULL, valid_until = ?,
         rejected_at = NULL, reject_reason = NULL, expired_at = NULL, updated_at = ?, envio_pendiente = ?, envio_intento_at = 0, acceso_confirmado = ?${tokenSql} WHERE id = ?`,
      version,
      now,
      validUntil,
      now,
      opts.automatico ? 1 : 0,
      opts.persona ? marcaDeAcceso(actual.workspace_id, c.email) : null,
      ...tokenParams,
      actual.id,
    );
    const tipo = actual.version === 0 ? 'sent' : 'resent';
    addEvent(actual.id, tipo, actor, newVersion ? `Versión ${version}` : `Versión ${version} (sin cambios)`, version);
  });
  return newVersion;
}

/**
 * Deja un presupuesto como estaba antes de su primer envío. Solo cuando es seguro que
 * el correo con su enlace no ha salido: nadie ha podido verlo. Si alguien lo ha
 * abierto o ha cambiado, se queda enviado y devuelve false.
 */
export function anularPrimerEnvio(antes: QuoteRow): boolean {
  if (antes.status !== 'draft' || antes.version !== 0) return false;
  return transaction(() => {
    const q = getQuote(antes.id);
    if (!q || q.status !== 'sent' || q.version !== 1 || q.viewed_at !== null) return false;
    negocioRun('DELETE FROM quote_versions WHERE quote_id = ?', q.id);
    negocioRun('DELETE FROM quote_events WHERE quote_id = ? AND version = 1', q.id);
    negocioRun("UPDATE quotes SET status = 'draft', version = 0, sent_at = NULL, valid_until = ?, updated_at = ? WHERE id = ?", antes.valid_until, antes.updated_at, q.id);
    return true;
  });
}

/** Presupuestos cuyo correo se está enviando ahora mismo. */
const enviandoPresupuesto = new Set<string>();

/** Envía el correo de un presupuesto automático, si sigue pendiente. Si no sale, se repite durante un día. */
export async function enviarPresupuestoPendiente(quoteId: string): Promise<void> {
  if (enviandoPresupuesto.has(quoteId)) return;
  enviandoPresupuesto.add(quoteId);
  try {
    const q = getQuote(quoteId);
    if (!q || q.envio_pendiente === 0) return;
    let siguiente = 0;
    let enviado = false;
    // Si el cliente ya ha respondido, el enlace no le dice nada nuevo.
    if (q.status === 'sent' && !bajaDePropuesta(q)) {
      // Con clave: si el corte llegó después de entregarlo, Mailway no lo envía otra vez.
      const r = await emailQuoteToClient(q, quotePublicUrl(q), { clave: `quote:${q.id}:v${q.version}` });
      enviado = r.ok;
      if (!r.ok && !bajaDePropuesta(getQuote(q.id) ?? q) && q.envio_pendiente < INTENTOS_ENVIO) siguiente = q.envio_pendiente + 1;
    }
    transaction(() => {
      if (enviado) addEvent(q.id, 'emailed', 'sistema', `Enviado a ${q.email}`, q.version);
      // Con la versión: si alguien lo ha enviado a mano mientras tanto, manda ese envío.
      negocioRun(
        'UPDATE quotes SET envio_pendiente = ?, envio_intento_at = ? WHERE id = ? AND version = ? AND envio_pendiente = ?',
        siguiente,
        siguiente > 0 ? Date.now() + esperaTrasIntento(q.envio_pendiente) : 0,
        q.id,
        q.version,
        q.envio_pendiente,
      );
    });
  } finally {
    enviandoPresupuesto.delete(quoteId);
  }
}

/**
 * El cliente recibió antes una versión con el descuento por invitación y la de
 * ahora no lo lleva porque se anuló: el correo le dice el motivo. Texto de Legal,
 * que no nombra al otro negocio (`docs/RECOMENDACIONES.md`).
 */
export function avisoDescuentoAnulado(q: QuoteRow): string | null {
  if (sentContent(q).lines.some((l) => l.recomendacionId)) return null;
  const anteriores = negocioAll<{ content: string }>('SELECT content FROM quote_versions WHERE quote_id = ? AND version < ?', q.id, q.version);
  const anulado = anteriores.some((v) =>
    (safeParse<Partial<QuoteContent>>(v.content, {}).lines ?? []).some((l) => l.recomendacionId && premioAnulado(l.recomendacionId)),
  );
  return anulado ? 'El descuento por invitación ya no está disponible, porque la contratación invitada se ha anulado.' : null;
}

/** El mismo presupuesto, otra vez a su correo (lo pide el cliente por WhatsApp). No cambia su estado ni su versión. */
export async function reenviarPresupuesto(q: QuoteRow): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await emailQuoteToClient(q, quotePublicUrl(q));
  if (r.ok) addEvent(q.id, 'emailed', 'sistema', `Enviado a ${q.email}, a petición del cliente`, q.version);
  return r;
}

async function emailQuoteToClient(q: QuoteRow, url: string | null, opts: { mensaje?: string; clave?: string } = {}): Promise<{ ok: true } | { ok: false; error: string }> {
  if (bajaDePropuesta(getQuote(q.id) ?? q)) return { ok: false, error: AVISO_BAJA_PROPUESTA };
  if (!url) return { ok: false, error: 'Configura la URL pública del Área de clientes para enviar el enlace del presupuesto.' };
  if (!canSendMail()) return { ok: false, error: 'Falta configurar el correo saliente.' };
  const c = sentContent(q);
  const t = computeQuoteTotals(c.lines, c.discountPct, c.depositPct, q.number);
  const marca = brandName();
  let pdf: Buffer | null = null;
  try {
    pdf = await quotePdf(q);
  } catch {
    pdf = null;
  }
  const alAceptar = t.dueOnAccept.totalCents > 0;
  const activa = c.lines.map((l) => parseProvision(l.provision).kind);
  const pagina = activa.includes('tienda') && !activa.includes('web') ? 'tienda' : 'web';
  const parrafos = [
    saludo(c.contactName || c.customerName),
    vistaPreviaDe(q, c)
      ? `Te enviamos tu presupuesto con la vista previa de tu ${pagina}. Puedes ver la ${pagina}, aceptar el presupuesto en línea o solicitar cambios desde la misma página.${pdf ? ' También te adjuntamos el presupuesto en PDF.' : ''}`
      : `Te enviamos tu presupuesto. Puedes revisarlo y aceptarlo en línea, o solicitar cambios desde la misma página.${pdf ? ' También te lo adjuntamos en PDF.' : ''}`,
  ];
  if (alAceptar) parrafos.push(stripeDisponible(q.workspace_id) ? 'Puedes pagar con tarjeta, desde un enlace de pago, o por transferencia bancaria.' : 'Puedes pagar por transferencia bancaria.');
  const anulado = avisoDescuentoAnulado(q);
  if (anulado) parrafos.push(anulado);
  if (opts.mensaje?.trim()) parrafos.push(opts.mensaje.trim().slice(0, 2000));
  // El PDF se prepara de forma asíncrona: comprobar la baja justo antes de entregar el correo.
  if (bajaDePropuesta(getQuote(q.id) ?? q)) return { ok: false, error: AVISO_BAJA_PROPUESTA };
  return sendBrandMail({
    to: q.email,
    kind: 'quote',
    idempotencyKey: opts.clave,
    workspaceId: q.workspace_id,
    label: 'Presupuesto',
    preheader: `Tu presupuesto «${c.title}». Puedes revisarlo y aceptarlo en línea.`,
    subject: `Tu presupuesto ${q.number} · ${marca}`,
    heading: `Tu presupuesto ${q.number}`,
    paragraphs: parrafos,
    details: [{ label: 'Concepto', value: c.title }, ...totalsDetails(t, c.currency, c.depositPct), ...(q.valid_until ? [{ label: 'Válido hasta', value: fechaCorreo(q.valid_until) }] : [])],
    action: { label: 'Revisar y aceptar el presupuesto', url },
    footnote: 'Este presupuesto no es una factura: la factura se emite cuando se acepta. Si tienes cualquier duda, responde a este correo y te atenderemos personalmente.',
    attachments: pdf ? [{ filename: pdfFilename(q), content: pdf, contentType: 'application/pdf' }] : undefined,
  });
}

export function duplicateQuote(q: QuoteRow, actor: string, createdBy: string | null = null): QuoteRow {
  const c = quoteContent(q);
  const copia = createQuote(
    {
      workspaceId: q.workspace_id,
      requestId: null,
      customerName: c.customerName,
      contactName: c.contactName,
      email: c.email,
      phone: c.phone,
      taxId: c.taxId,
      address: c.address,
      country: c.country,
      title: c.title,
      intro: c.intro,
      terms: c.terms,
      notesInternal: q.notes_internal,
      lines: c.lines.map(({ id: _id, ...l }) => l),
      discountPct: c.discountPct,
      depositPct: c.depositPct,
      recurringStart: c.recurringStart,
      planId: c.planId,
      validUntil: null,
      currency: c.currency,
      previewUrl: c.previewUrl,
    },
    actor,
    createdBy,
  );
  copiarRecomendacion(q.id, copia.id);
  addEvent(copia.id, 'duplicated', actor, `Copia de ${q.number}`);
  return copia;
}

export function cancelQuote(q: QuoteRow, actor: string): QuoteRow {
  if (q.status === 'cancelled') return q;
  if (q.status === 'accepted') throw new QuoteError(409, 'quote_locked', 'Un presupuesto aceptado no se puede cancelar.');
  transaction(() => {
    const t = Date.now();
    if (negocioRun("UPDATE quotes SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ? AND status NOT IN ('accepted','cancelled')", t, t, q.id) === 1) {
      addEvent(q.id, 'cancelled', actor);
    }
  });
  const r = getQuote(q.id)!;
  if (r.status === 'accepted') throw new QuoteError(409, 'quote_locked', 'Un presupuesto aceptado no se puede cancelar.');
  return r;
}

export function deleteQuote(q: QuoteRow): void {
  if (q.status !== 'draft' || q.version > 0) {
    throw new QuoteError(409, 'quote_not_deletable', 'Solo se pueden eliminar los borradores que nunca se han enviado. Cancela el presupuesto en su lugar.');
  }
  transaction(() => {
    desvincularRecomendacion(q.id);
    negocioRun("DELETE FROM quotes WHERE id = ? AND status = 'draft' AND version = 0", q.id);
    negocioRun('UPDATE requests SET quote_id = NULL WHERE quote_id = ?', q.id);
  });
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

/**
 * Quién aceptó, cuándo y por dónde. Sin esto, el PDF de un presupuesto aceptado
 * se lee igual que uno pendiente. Lo que registra la administración no es una
 * aceptación del cliente.
 */
function textoAceptacion(a: QuoteAcceptance): string {
  const cuando = fechaPrueba(a.at);
  if (a.via === 'admin') return `Nubimio registró este presupuesto como aceptado el ${cuando}, a nombre de ${a.name}. No es una factura.`;
  // Sin el NIF: el PDF también se descarga desde el enlace público. El dato queda guardado con la aceptación.
  const quien = a.companyName && a.companyName !== a.name ? `${a.name}, en nombre de ${a.companyName},` : a.name;
  const donde = a.via === 'client_portal' ? 'en el Área de clientes' : 'en el enlace del presupuesto';
  const documentos = DOCUMENTOS_LEGALES.flatMap((d) => (a.legal?.[d.id] ? [`${d.titulo}, versión ${a.legal[d.id]}`] : []));
  return [`${quien} aceptó este presupuesto el ${cuando}, ${donde}, según los datos indicados al aceptar.`, ...(documentos.length ? [`También aceptó: ${documentos.join('; ')}.`] : []), 'No es una factura.'].join(' ');
}

/** PDF de la última versión enviada (o del borrador si nunca se envió). */
export async function quotePdf(q: QuoteRow): Promise<Buffer> {
  const c = q.status === 'accepted' ? acceptedContent(q) : sentContent(q);
  const t = computeQuoteTotals(c.lines, c.discountPct, c.depositPct, q.number);
  const profile = getBillingProfile();
  const issuer = issuerOf();
  const borrador = q.version === 0;
  const PERIODO: Record<QuotePeriod, string> = { once: '', monthly: ' (mensual)', yearly: ' (anual)' };
  const lines = c.lines.map((l) => ({
    label: `${l.label}${PERIODO[l.period]}`,
    description: conCondicion(l),
    qty: l.qty,
    unitCents: l.unitCents,
    amountCents: lineAmount(l),
    taxRate: l.taxRate,
  }));
  // Los totales principales son los del pago único; si no hay pago único, los
  // de la cuota mensual (o anual). El resto va en un bloque aparte.
  const principal: { bucket: QuoteBucket; label: string } =
    t.once.subtotalCents !== 0 || (t.monthly.subtotalCents === 0 && t.yearly.subtotalCents === 0)
      ? { bucket: t.once, label: 'Total' }
      : t.monthly.subtotalCents !== 0
        ? { bucket: t.monthly, label: t.monthlyFirstYear ? 'Total mensual, desde el segundo año' : 'Total mensual' }
        : { bucket: t.yearly, label: t.yearlyFromSecondYear ? 'Total anual, desde el segundo año' : 'Total anual' };
  const resumen: string[] = [];
  const resumenBucket = (nombre: string, b: QuoteBucket, sufijo: string): void => {
    if (b.subtotalCents === 0 || b === principal.bucket) return;
    const partes = [`base ${fmtEur(b.baseCents, c.currency)}`, `IVA ${fmtEur(b.taxCents, c.currency)}`];
    if (b.irpfCents) partes.push(`retención IRPF -${fmtEur(b.irpfCents, c.currency)}`);
    resumen.push(`${nombre}: ${fmtEur(b.totalCents, c.currency)}${sufijo} (${partes.join(', ')}).`);
  };
  resumenBucket('Pago único', t.once, '');
  if (t.monthlyFirstYear) resumenBucket('Cuota mensual, primer año', t.monthlyFirstYear, ' al mes');
  resumenBucket('Cuota mensual', t.monthly, ` al mes${desdeSegundo(t.monthlyFirstYear)}`);
  resumenBucket('Cuota anual', t.yearly, ` al año${desdeSegundo(t.yearlyFromSecondYear, true)}`);
  if (c.discountPct > 0) resumen.push(`Descuento del ${fmtPct(c.discountPct)} % aplicado a todas las líneas${t.monthly.subtotalCents || t.yearly.subtotalCents ? ' (en las cuotas, sobre el precio unitario)' : ''}.`);
  const conAnualidad = t.dueOnAccept.firstYearCents > 0;
  if (t.once.subtotalCents !== 0 || conAnualidad) {
    const anticipo = t.once.subtotalCents !== 0 && c.depositPct < 100;
    const partes = [t.once.subtotalCents === 0 ? '' : anticipo ? `un anticipo del ${fmtPct(c.depositPct)} % del pago único` : 'el pago único', conAnualidad ? 'la primera anualidad' : ''].filter(Boolean);
    resumen.push(`Al aceptar se ${partes.length > 1 ? 'facturan' : 'factura'} ${partes.join(' y ')}: ${fmtEur(t.dueOnAccept.totalCents, c.currency)}.${anticipo ? ' El resto se factura al terminar.' : ''}`);
  }
  const hayCuotas = !!(t.monthly.subtotalCents || t.yearly.subtotalCents);
  if (c.recurringStart === 'on_payment' && !startsOnAccept(c, q.number) && hasSomethingToStart(c)) {
    // Frase del usuario (25-12-2026), la misma que en la web.
    resumen.push('Los servicios comienzan al recibir el pago inicial.');
  } else if (hayCuotas) {
    resumen.push(c.recurringStart === 'manual' ? 'Las cuotas comienzan al activar el servicio.' : 'Las cuotas comienzan al aceptar el presupuesto.');
  }
  const aceptacion = q.status === 'accepted' ? acceptanceOf(q) : null;
  const blocks: { rotulo: string; texto: string }[] = [];
  if (aceptacion) blocks.push({ rotulo: 'Aceptación', texto: textoAceptacion(aceptacion) });
  if (c.intro.trim()) blocks.push({ rotulo: 'Descripción', texto: c.intro });
  if (resumen.length) blocks.push({ rotulo: 'Resumen', texto: resumen.join('\n') });
  if (c.terms.trim()) blocks.push({ rotulo: 'Condiciones', texto: c.terms });
  // Ya aceptado, el aviso va con la aceptación: en bloque aparte abre una página más.
  if (!aceptacion) blocks.push({ rotulo: 'Importante', texto: 'Este documento es un presupuesto y no tiene validez como factura. La factura se emite cuando se acepta.' });
  const headerLines = [
    ...(q.version > 0 ? [`Versión ${aceptacion?.version ?? q.version}`] : []),
    ...(q.sent_at ? [`Fecha: ${fmtFecha(q.sent_at)}`] : []),
    ...(aceptacion ? [`Aceptado: ${fmtFecha(aceptacion.at)}`] : q.valid_until ? [`Válido hasta: ${fmtFecha(q.valid_until)}`] : []),
  ];
  return renderInvoicePdf({
    number: q.number,
    invoiceType: 'normal',
    status: 'draft',
    issuedAt: q.sent_at,
    operationDate: null,
    periodStart: q.created_at,
    periodEnd: q.created_at,
    dueAt: null,
    currency: c.currency,
    issuer,
    client: { name: c.customerName, taxId: c.taxId || null, address: c.address || null, country: countryName(c.country) },
    lines,
    subtotalCents: principal.bucket.baseCents,
    taxBreakdown: principal.bucket.breakdown.map((b) => ({ rate: b.rate, base_cents: b.baseCents, quota_cents: b.quotaCents })),
    taxCents: principal.bucket.taxCents,
    irpfRate: 0,
    irpfMixed: true,
    irpfCents: principal.bucket.irpfCents,
    totalCents: principal.bucket.totalCents,
    legalMentions: null,
    notes: null,
    paymentMethod: null,
    bank: { iban: '', bic: '', bankName: '' },
    footer: profile.footer,
    title: aceptacion ? 'Presupuesto aceptado' : borrador ? 'Borrador de presupuesto' : 'Presupuesto',
    headerLines,
    clientHeading: 'Presupuesto para',
    periodHeading: c.contactName ? 'Contacto' : ' ',
    periodText: c.contactName || '',
    totalLabel: principal.label,
    extraBlocks: blocks,
  });
}

// ---------------------------------------------------------------------------
// Aceptar, rechazar, comentar
// ---------------------------------------------------------------------------

function actorLabel(actor: QuoteActor): string {
  if (actor.via === 'admin') {
    const u = actor.userId ? getUser(actor.userId) : undefined;
    return u ? `admin:${u.email}` : 'admin';
  }
  return actor.via === 'client_portal' ? 'cliente (Área de clientes)' : 'cliente (enlace)';
}

function validateAcceptInput(input: QuoteAcceptInput, via: QuoteActor['via']): { name: string; taxId: string; companyName: string; address: string; country: string } {
  const errors: Record<string, string> = {};
  const raw = (input ?? {}) as unknown as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '');
  const name = str(raw.name);
  const taxId = str(raw.taxId);
  const companyName = str(raw.companyName);
  const address = str(raw.address);
  const country = str(raw.country).toUpperCase();
  if (!Number.isInteger(raw.version)) errors.version = 'Falta la versión del presupuesto.';
  if (name.length < 2 || name.length > 120) errors.name = 'Indica el nombre de quien acepta (entre 2 y 120 caracteres).';
  if (via !== 'admin') {
    if (!taxId || taxId.length > 40) errors.taxId = 'Indica el NIF/CIF.';
    // En España se comprueba el carácter de control: con un NIF mal escrito la
    // factura que se emite al cobrar no sería completa.
    else if ((country === '' || country === 'ES') && !nifEspanolValido(taxId)) errors.taxId = 'El NIF/CIF no es válido. Revisa los números y la letra.';
    if (!address || address.length > 400) errors.address = 'Indica el domicilio fiscal.';
    if (raw.acceptTerms !== true) errors.acceptTerms = 'Es necesario aceptar las condiciones.';
    if (raw.acceptLegal !== true) errors.acceptLegal = 'Es necesario aceptar el contrato de encargo del tratamiento y las condiciones de dominios.';
  }
  if (companyName.length > 160) errors.companyName = 'La razón social es demasiado larga.';
  if (country && !/^[A-Z]{2}$/.test(country)) errors.country = 'El país no es válido.';
  if (Object.keys(errors).length > 0) throw new QuoteError(400, 'validation', 'Revisa los datos de la aceptación.', errors);
  return { name, taxId: taxId.slice(0, 40), companyName, address: address.slice(0, 400), country };
}

/**
 * Crea el borrador de una factura ligada al presupuesto (pago único, anticipo o resto).
 * `operacion`: día en que se hizo el trabajo. Al aceptar aún no se ha hecho nada (null):
 * cuenta el día en que se emite, no el del borrador, que puede ser de otro año.
 */
function createQuoteInvoice(currency: string, ws: WorkspaceRow, raw: LineDraft[], notes: string, operacion: number | null): InvoiceRow {
  const profile = getBillingProfile();
  const t = computeTotals(raw, totalsOpts());
  const at = Date.now();
  // El inicio del periodo no puede coincidir con el ancla de facturación de la
  // cuenta: la facturación del ciclo daría ese periodo por facturado.
  const inicio = at === ws.last_billed_period_end ? at + 1 : at;
  return createInvoice({
    workspace_id: ws.id,
    period_start: inicio,
    period_end: inicio,
    operation_date: operacion,
    status: 'draft',
    currency,
    subtotal_cents: t.subtotal,
    tax_cents: t.tax,
    tax_rate: profile.vatRate,
    tax_breakdown: JSON.stringify(t.taxBreakdown),
    vat_regime: 'general',
    legal_mentions: legalMention('general'),
    irpf_rate: t.irpfRate,
    irpf_cents: t.irpf,
    total_cents: t.total,
    lines: JSON.stringify(t.lines),
    plan_name: null,
    notes: notes.slice(0, 2000),
  });
}

/**
 * Inicia las cuotas: una suscripción por línea recurrente con el precio pactado
 * (ya descontado) y, si lo hay, el plan de alojamiento. Síncrona; idempotente
 * por `recurring_activated_at`. Debe llamarse dentro de una transacción.
 */
function activateRecurringTx(q: QuoteRow, c: QuoteContent, workspaceId: string, actor: string): boolean {
  const actual = getQuote(q.id)!;
  if (actual.recurring_activated_at) return false;
  const ws = getWorkspace(workspaceId);
  if (!ws) throw new QuoteError(409, 'quote_no_account', 'El presupuesto no tiene cuenta asociada.');
  const recurrentes = c.lines.filter((l) => l.period !== 'once');
  const aprovisionan = provisioningLines(c.lines);
  if (recurrentes.length === 0 && !c.planId && aprovisionan.length === 0) return false;
  const moneda = c.currency.toUpperCase();
  if (recurrentes.length > 0 && expectedCurrency(ws.id) !== moneda) {
    throw new QuoteError(409, 'quote_currency_mismatch', `La cuenta factura en ${expectedCurrency(ws.id)} y el presupuesto está en ${moneda}.`);
  }
  const ahora = Date.now();
  const autorizados: Record<string, number> = {};
  for (const l of recurrentes) {
    const period = l.period as 'monthly' | 'yearly';
    const prod = l.productId ? getProduct(l.productId) : undefined;
    const irpf = l.irpfRate ?? 0;
    // El producto del catálogo solo se reutiliza si factura EXACTAMENTE como la
    // línea (mismo tipo de IVA y de IRPF, periodicidad y moneda); si no, la
    // factura del ciclo no cuadraría con lo aceptado y se crea uno a medida.
    const usable =
      prod &&
      prod.billing_model === 'subscription' &&
      prod.interval === period &&
      (prod.tax_exempt ? 0 : prod.tax_rate) === l.taxRate &&
      (prod.irpf_rate || 0) === irpf &&
      prod.currency.toUpperCase() === moneda;
    const product = usable
      ? prod
      : createProduct({
          name: l.label.slice(0, 120),
          // Se cobra distinto, pero sigue siendo el mismo servicio del catálogo.
          category: prod?.category ?? 'custom',
          billing_model: 'subscription',
          price_cents: l.unitCents,
          currency: moneda,
          interval: period,
          unit: period === 'monthly' ? 'mes' : 'año',
          tax_rate: l.taxRate,
          irpf_rate: irpf,
          tax_exempt: 0,
          description: `Línea del presupuesto ${q.number}`,
          // Archivado: es de este cliente y no se ofrece para contrataciones nuevas.
          archived: 1,
        });
    // Un dominio conserva sus reglas de renovación e impago aunque su línea sea a medida (`cuotadominio.ts`).
    if (product !== prod && l.provision?.kind === 'domain') updateProduct(product.id, { provision: JSON.stringify(l.provision) });
    if (product !== prod && prod?.service_group) updateProduct(product.id, { service_group: prod.service_group });
    // Y sigue dando los mismos buzones: si no, quien paga un precio pactado no podría crearlos (`buzonescontratados.ts`).
    if (product !== prod && buzonesPorUnidad(prod) > 0) updateProduct(product.id, { mailboxes: buzonesPorUnidad(prod), extra_mailbox_product_id: prod!.extra_mailbox_product_id ?? null });
    // Igual con los minutos de cambios: sin ellos, todo lo que pida contaría como exceso (`minutoscuenta.ts`).
    if (product !== prod && prod?.billing_model === 'subscription' && prod.change_minutes) updateProduct(product.id, { change_minutes: prod.change_minutes });
    const cuotaNueva = createSubscription({
      workspace_id: ws.id,
      product_id: product.id,
      service_id: null,
      qty: l.qty,
      unit_cents: discountedUnit(l.unitCents, c.discountPct),
      currency: moneda,
      interval: period,
      status: 'active',
      anchor_day: ws.billing_day,
      // Con la primera cuota aplazada, la suscripción empieza en esa fecha: el
      // ciclo no la cobra antes y la anualidad vence cada año ese día. Igual con
      // el primer año ya pagado al aceptar.
      started_at: sumarMeses(ahora, l.firstYearOnAccept ? 12 : l.firstChargeMonths ?? 0),
      cancelled_at: null,
    });
    // La cuota conoce la línea aceptada; el alta puede vincular el registro sin
    // deducirlo por la terminación o el orden de otras contrataciones de la cuenta.
    if (period === 'yearly' && l.provision?.kind === 'domain') {
      negocioRun('INSERT INTO origen_cuotas_dominio (subscription_id, quote_id, linea_id) VALUES (?, ?, ?)', cuotaNueva.id, q.id, l.id);
    }
    if (period === 'monthly' && q.deposit_invoice_id) autorizados[`sub:${cuotaNueva.id}`] = Math.round(cuotaNueva.unit_cents! * l.qty);
  }
  if (Object.keys(autorizados).length > 0) anotarPreciosAutorizados(q.deposit_invoice_id!, autorizados);
  const planNuevo = c.planId && ws.plan_id !== c.planId ? getPlan(c.planId) : undefined;
  if (planNuevo) {
    // Cuenta con tope real: si sus límites no caben en el plan nuevo, el plan
    // no se asigna (las cuotas sí se inician) y queda dicho en el historial.
    const noCabe = planNoCabe(ws, planNuevo);
    if (noCabe) {
      addEvent(q.id, 'note', 'system', `El plan «${planNuevo.name}» no se ha asignado a la cuenta: ${noCabe}`);
    } else {
      updateWorkspace(ws.id, { plan_id: planNuevo.id, plan_since: ahora });
      recordPlanChange(ws.id, planNuevo.id, ahora);
      suscribirExcesoDelPlan(getWorkspace(ws.id)!, planNuevo, ahora);
    }
  }
  // Los trabajos de aprovisionamiento nacen con las cuotas, en la misma
  // transacción: «servicios y cuotas iniciados» es una sola marca.
  const encolados = enqueueProvisionJobsTx(q.id, ws.id, aprovisionan);
  negocioRun('UPDATE quotes SET recurring_activated_at = ?, updated_at = ?, start_attempts = 0, start_retry_at = NULL, start_blocked = 0 WHERE id = ?', ahora, ahora, q.id);
  resolveAlertsByDedupe(`quote:${q.id}:start_failed`);
  addEvent(
    q.id,
    'recurring_activated',
    actor,
    `${recurrentes.length} cuota(s) iniciada(s)${aprovisionan.length ? ` · ${encolados} servicio(s) por activar` : ''}`,
  );
  return true;
}

/**
 * Aceptación (cliente por enlace, cliente desde el Área de clientes o
 * administrador). Todo lo local en UNA transacción; los correos y avisos salen
 * después, sin esperar. Lanza `QuoteError`.
 */
export function acceptQuote(q: QuoteRow, input: QuoteAcceptInput, actor: QuoteActor): { quote: QuoteRow; account: { created: boolean; accessEmailSent: boolean } } {
  const datos = validateAcceptInput(input, actor.via);
  // El cliente acepta también el contrato de encargo y las condiciones de
  // dominios vigentes (`legal.ts`). La aceptación manual del administrador no
  // los da por aceptados: el cliente lo hará en el Área de clientes, y hasta
  // entonces no se activa el correo, la web ni el dominio.
  let legal: ReturnType<typeof comprobarVersionesVistas> | null = null;
  if (actor.via !== 'admin') {
    try {
      legal = comprobarVersionesVistas(input.legalVersions, documentosDelPresupuesto(sentContent(q).lines));
    } catch (err) {
      if (err instanceof LegalError) throw new QuoteError(err.status, err.code, err.message);
      throw err;
    }
  }
  retirarBienvenidaSiNoToca(q, input.version, datos.taxId);
  const settings = getQuoteSettings();
  const who = actorLabel(actor);
  let ownerCreatedId: string | null = null;
  let warnings: string[] = [];
  let workspaceId = '';
  let invoiceId: string | null = null;

  transaction(() => {
    const actual = getQuote(q.id);
    if (!actual) throw new QuoteError(404, 'quote_not_found', 'El presupuesto no existe.');
    // El estado se comprueba DENTRO de la transacción: dos aceptaciones a la vez
    // solo pueden aceptar una (SQLite serializa las escrituras).
    if (actual.status !== 'sent' && actual.status !== 'changes_requested') {
      throw new QuoteError(409, actual.status === 'expired' ? 'quote_expired' : 'quote_not_open', actual.status === 'expired' ? 'El presupuesto ha caducado.' : 'El presupuesto ya no admite cambios de estado.');
    }
    if (isExpired(actual)) throw new QuoteError(409, 'quote_expired', 'El presupuesto ha caducado.');
    if (input.version !== actual.version) {
      throw new QuoteError(409, 'quote_changed', 'El presupuesto ha cambiado. Revisa la versión nueva antes de aceptarlo.');
    }
    const v = getVersion(actual.id, actual.version);
    if (!v) throw new QuoteError(409, 'quote_changed', 'No se encuentra la versión enviada del presupuesto.');
    const c = safeParse<QuoteContent>(v.content, quoteContent(actual));
    assertSendable(actual, c);
    if (c.lines.some((l) => l.recomendacionId && !premioVigente(l.recomendacionId, actual.workspace_id, actual.id, -lineAmount(l)))) {
      throw new QuoteError(409, 'quote_changed', 'El descuento por invitación de este presupuesto ya no está disponible. Recibirás una versión nueva para aceptarla.');
    }
    const now = Date.now();

    // 3. Cuenta.
    const conDueno = !!actual.workspace_id && listWorkspaceUsers(actual.workspace_id).some((u) => u.role === 'owner');
    const conAcceso = conDueno || accesoConfirmado(actual, c.email, actor.via);
    let account;
    try {
      account = ensureClientAccount({
        workspaceId: actual.workspace_id,
        name: datos.companyName || c.customerName,
        taxId: datos.taxId || c.taxId,
        address: datos.address || c.address,
        country: datos.country || c.country,
        billingEmail: c.email,
        contactName: c.contactName || datos.name,
        contactPhone: c.phone,
        ownerEmail: conAcceso ? c.email : undefined,
      });
    } catch (err) {
      if (err instanceof ClientAccountError) throw new QuoteError(409, err.code, err.message);
      throw err;
    }
    warnings = account.warnings;
    workspaceId = account.workspace.id;
    if (!conAcceso) {
      warnings.push(`La cuenta «${account.workspace.name}» no tiene propietario y no se ha dado acceso a ${c.email}. Si es su cliente, créale el acceso desde la cuenta.`);
    }
    if (account.ownerCreated && account.owner) ownerCreatedId = account.owner.id;
    if (account.workspace.billing_email == null || account.workspace.billing_email === '') {
      updateWorkspace(account.workspace.id, { billing_email: c.email });
    }

    // 2. Evidencia.
    const acceptance: QuoteAcceptance = {
      name: datos.name,
      taxId: datos.taxId || c.taxId,
      companyName: datos.companyName,
      address: datos.address || c.address,
      country: datos.country || c.country,
      ip: (actor.ip ?? '').slice(0, 100),
      ua: (actor.ua ?? '').slice(0, 400),
      via: actor.via,
      userId: actor.userId ?? null,
      version: actual.version,
      hash: v.hash,
      at: now,
    };
    if (legal && (actor.via === 'client_link' || actor.via === 'client_portal')) {
      acceptance.legal = registrarAceptacionesLegales(
        workspaceId,
        legal,
        { via: actor.via, ip: acceptance.ip, ua: acceptance.ua, nombre: datos.name, userId: actor.userId ?? null, quoteId: actual.id, casilla: input.legalText },
        now,
      );
      // Solo si acepta el propio cliente: la administración no puede darse por informada en su nombre.
      if (input.offersNotice) {
        acceptance.offersNotice = input.offersNotice;
        anotarInformado(workspaceId, now);
      }
    }

    // 4. Cobro del pago único y de las primeras anualidades, en una factura.
    if (settings.onAccept !== 'none') {
      const raw = acceptInvoiceLines(c.lines, c.discountPct, c.depositPct, actual.number);
      if (raw.length > 0) {
        const inv = createQuoteInvoice(
          c.currency,
          getWorkspace(workspaceId)!,
          raw,
          c.depositPct >= 100 ? `Presupuesto ${actual.number} (versión ${actual.version}).` : `Anticipo del ${fmtPct(c.depositPct)} % del presupuesto ${actual.number} (versión ${actual.version}).`,
          null,
        );
        invoiceId = inv.id;
        addEvent(actual.id, 'deposit_invoice', 'sistema', c.depositPct >= 100 ? 'Borrador de la factura del pago único' : 'Borrador de la factura de anticipo', actual.version);
      }
    }

    negocioRun(
      `UPDATE quotes SET status = 'accepted', accepted_at = ?, acceptance = ?, workspace_id = ?, deposit_invoice_id = ?, currency = ?, updated_at = ? WHERE id = ?`,
      now,
      JSON.stringify(acceptance),
      workspaceId,
      invoiceId,
      c.currency,
      now,
      actual.id,
    );
    addEvent(actual.id, 'accepted', who, `Aceptado por ${datos.name}`, actual.version);
    // Una cuenta «Sin facturación» no genera cuotas: que la administración lo sepa.
    if (getWorkspace(workspaceId)?.billing_exempt && (c.planId || c.lines.some((l) => l.period !== 'once'))) {
      warnings.push('La cuenta está marcada «Sin facturación»: sus cuotas no se facturan. Si deben cobrarse, desmarca la casilla.');
    }
    // La factura, la confirmación y el aviso van después: apuntados aquí, un corte no los pierde.
    apuntarPorConfirmar({ quoteId: actual.id, emitir: !!invoiceId && settings.onAccept === 'issue', propietarioId: ownerCreatedId, avisos: warnings }, now);

    // 5. Cuotas y servicios. «Al cobrar» espera al cobro (`startOnPayment`),
    // salvo que no haya nada que cobrar al aceptar.
    if (startsOnAccept(c, actual.number)) activateRecurringTx(getQuote(actual.id)!, c, workspaceId, 'sistema');
  });

  // Servicios: lo local se activa ya; el correo sigue en segundo plano.
  provisionAfterCommit(q.id);
  const accepted = getQuote(q.id)!;
  // 4 bis. Emisión, fuera de la transacción: nunca deshace la aceptación.
  emitirAlAceptar(accepted);

  const accessEmailSent = !!ownerCreatedId && canSendMail() && !!portalPublicUrl();
  void terminarAceptacion(accepted.id).catch(() => undefined);
  auditSystem('quote_accepted', `${accepted.number} · ${who}`, { type: 'quote', id: accepted.id });
  return { quote: accepted, account: { created: !!ownerCreatedId, accessEmailSent } };
}

/**
 * Emite la factura del pago al aceptar, si toca y sigue pendiente. Si faltan
 * datos fiscales se queda en borrador y se avisa: repetirlo no lo arregla.
 */
function emitirAlAceptar(q: QuoteRow): void {
  const pendiente = porConfirmar(q.id);
  if (!pendiente?.emitir || !q.deposit_invoice_id) return;
  const factura = q.deposit_invoice_id;
  const avisos = safeParse<string[]>(pendiente.avisos, []);
  let porEnviar: string | null = null;
  transaction(() => {
    try {
      const issued = issueInvoice(factura);
      if (issued && issued.status !== 'draft') {
        addEvent(q.id, 'invoice_issued', 'sistema', issued.number ?? null, null);
        // Va dentro de la confirmación al cliente (`correoaceptacion.ts`), no en un correo aparte.
        if (getBillingAutomation().emailOnIssue) porEnviar = issued.id;
      }
    } catch (err) {
      avisos.push(`La factura ha quedado en borrador: ${err instanceof Error ? err.message : 'No se ha podido emitir la factura.'}`);
    }
    anotarEmision(q.id, porEnviar, avisos);
  });
}

/**
 * Lo que sigue a la aceptación: factura, confirmación al cliente y aviso a la
 * administración (§1.2.6). La llama quien acepta, sin esperarla, y la repite la
 * tarea periódica si algo ha quedado a medias (`confirmaciones.ts`).
 */
async function terminarAceptacion(quoteId: string, ahora = Date.now()): Promise<void> {
  const q = getQuote(quoteId);
  if (!q || q.status !== 'accepted') return quitarPorConfirmar(quoteId);
  emitirAlAceptar(q);
  const pendiente = porConfirmar(quoteId);
  if (!pendiente) return;
  if (q.request_id) {
    // Lo que acepta en el presupuesto se paga con él: los cambios de más de su tienda no se cobran además si se reabre y se resuelve.
    negocioRun("UPDATE requests SET status = 'done', tienda_extra = 0, updated_at = ? WHERE id = ? AND status IN ('new','in_progress')", ahora, q.request_id);
  }
  // Al cliente, un solo correo. Un fallo suyo no deja sin aviso a la administración.
  // La factura solo si sigue haciendo falta: una persona ha podido enviarla o anularla entre dos intentos.
  const factura = pendiente.factura_id ? getInvoice(pendiente.factura_id) : undefined;
  const facturaId = factura && factura.status !== 'void' && !factura.emailed_at ? factura.id : null;
  const opciones = { facturaId, propietarioId: pendiente.propietario_id };
  let r: ResultadoConfirmacion;
  try {
    r = await enviarConfirmacionAceptacion(q, opciones, pendiente.intentos > 1);
  } catch (err) {
    r = { enviada: false, error: err instanceof Error ? err.message : 'error desconocido', opciones };
    auditSystem('quote_email_failed', `${q.number} (aceptado): ${r.error}`, { type: 'quote', id: q.id });
  }
  if (!r.enviada) aplazarConfirmacion(quoteId, r.opciones, ahora);
  if (!pendiente.admin_avisado) {
    // El aviso queda apuntado antes de enviarse y desde ahí se repite por su cuenta (`avisosporenviar.ts`). Se marca a la vez: un corte no lo da dos veces.
    let aviso: Promise<void> | undefined;
    transaction(() => {
      aviso = avisarAceptacion(q, safeParse<string[]>(pendiente.avisos, []));
      anotarAdminAvisado(quoteId);
    });
    await aviso;
  }
  if (r.enviada) {
    resolveAlertsByDedupe(claveSinConfirmar(quoteId));
    return quitarPorConfirmar(quoteId);
  }
  const espera = ahora - pendiente.created_at;
  if (espera >= AVISO_SIN_CONFIRMAR_MS) await avisarSinConfirmar(q, r.error);
  if (espera >= PLAZO_CONFIRMAR_MS) quitarPorConfirmar(quoteId);
}

const claveSinConfirmar = (quoteId: string): string => `quote:${quoteId}:confirmation_failed`;

/** El cliente tiene que recibir su confirmación en 24 horas: a las 6 sin conseguirlo, una persona se entera. Una vez. */
async function avisarSinConfirmar(q: QuoteRow, error: string): Promise<void> {
  const yaAvisado = !!negocioGet("SELECT 1 FROM quote_events WHERE quote_id = ? AND type = 'confirmation_failed' LIMIT 1", q.id);
  if (yaAvisado) return;
  addEvent(q.id, 'confirmation_failed', 'sistema', `No se ha podido enviar la confirmación al cliente: ${error}`.slice(0, 2000), null);
  await notifyAdmin({
    subject: `Presupuesto ${q.number}: confirmación sin enviar`,
    heading: `Presupuesto ${q.number}: confirmación sin enviar`,
    preheader: 'El cliente ha aceptado y no ha recibido la confirmación.',
    paragraphs: ['El cliente ha aceptado el presupuesto y **no se le ha podido enviar la confirmación**, que tiene que recibir en las 24 horas siguientes.', 'Comprueba su dirección de correo y el servidor de correo. Skyway sigue intentándolo.'],
    details: [...quienDetails(q.customer_name, q.workspace_id), { label: 'Presupuesto', value: q.number }, { label: 'Motivo', value: error }],
    action: enlacePanel('Abrir el presupuesto', `/quotes/${q.id}`),
    workspaceId: q.workspace_id,
    type: 'quote_confirmation_failed',
    dedupeKey: claveSinConfirmar(q.id),
  });
}

/** Repite lo que quedó a medias tras una aceptación. Nunca lanza. */
async function confirmacionesTick(ahora: number): Promise<void> {
  try {
    for (const id of reservarPorConfirmar(ahora)) await terminarAceptacion(id, ahora).catch(() => undefined);
  } catch {
    /* aislado */
  }
}

/** Alerta y correo a la administración. Nunca lanza. */
async function avisarAceptacion(q: QuoteRow, avisos: string[]): Promise<void> {
  const c = acceptedContent(q);
  const t = computeQuoteTotals(c.lines, c.discountPct, c.depositPct, q.number);
  const pago = paymentInstructions(q);
  if (pago && !pago.iban && pago.amountCents > 0) avisos.push('El perfil fiscal no tiene IBAN: envía al cliente los datos de pago.');
  if (awaitsPayment(q)) avisos.push('Los servicios y las cuotas empezarán cuando registres el cobro.');
  const acc = acceptanceOf(q);
  const factura = q.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined;
  const borrador = factura?.status === 'draft';
  const fichaFacturas = q.workspace_id ? `/workspaces/${q.workspace_id}?tab=facturacion` : null;
  await notifyAdmin({
    subject: `Presupuesto ${q.number} aceptado`,
    heading: `Presupuesto ${q.number} aceptado`,
    preheader: `${acc?.name ?? c.customerName} ha aceptado ${q.number}.${borrador ? ' Factura en borrador creada.' : ''}`,
    paragraphs: [
      factura
        ? borrador
          ? '**Se ha creado el borrador de la factura.** Revisa el borrador antes de emitir la factura.'
          : 'Se ha emitido la factura del pago al aceptar. Comprueba el cobro cuando llegue.'
        : 'El cliente ha aceptado el presupuesto.',
      ...avisos,
    ].filter(Boolean),
    details: [
      ...quienDetails(c.customerName, q.workspace_id),
      ...(acc?.name && acc.name !== c.customerName ? [{ label: 'Aceptado por', value: acc.name }] : []),
      { label: 'Presupuesto', value: c.title },
      ...(factura?.number ? [{ label: 'Factura', value: factura.number }] : []),
      ...totalsDetails(t, c.currency, c.depositPct),
    ],
    action:
      factura && fichaFacturas
        ? enlacePanel(borrador ? 'Ver la factura en borrador' : 'Ver la factura', fichaFacturas)
        : enlacePanel('Abrir el presupuesto', `/quotes/${q.id}`),
    alertTitle: `Presupuesto ${q.number} aceptado`,
    alertMessage: `${c.customerName} · ${c.title}${avisos.length ? ` · ${avisos.join(' ')}` : ''}`,
    workspaceId: q.workspace_id,
    type: 'quote_accepted',
    dedupeKey: `quote:${q.id}:accepted`,
  });
}

/** `version`: la que tenía delante quien rechaza. Con otra ya enviada, primero tiene que verla. */
export function rejectQuote(q: QuoteRow, reason: string | undefined, actor: QuoteActor, version?: number): QuoteRow {
  const motivo = (reason ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, 1000);
  transaction(() => {
    const actual = getQuote(q.id);
    if (!actual) throw new QuoteError(404, 'quote_not_found', 'El presupuesto no existe.');
    if (actual.status !== 'sent' && actual.status !== 'changes_requested') {
      throw new QuoteError(409, 'quote_not_open', 'El presupuesto ya no admite cambios de estado.');
    }
    if (version !== undefined && version !== actual.version) {
      throw new QuoteError(409, 'quote_changed', 'El presupuesto ha cambiado. Revisa la versión nueva antes de rechazarlo.');
    }
    const t = Date.now();
    negocioRun("UPDATE quotes SET status = 'rejected', rejected_at = ?, reject_reason = ?, updated_at = ? WHERE id = ?", t, motivo || null, t, actual.id);
    addEvent(actual.id, 'rejected', actorLabel(actor), motivo || null, actual.version);
    avisarRechazo(getQuote(actual.id)!, motivo);
  });
  return getQuote(q.id)!;
}

function avisarRechazo(r: QuoteRow, motivo: string): void {
  const c = sentContent(r);
  void notifyAdmin({
    subject: `Presupuesto ${r.number} rechazado`,
    heading: `Presupuesto ${r.number} rechazado`,
    preheader: `${c.customerName} ha rechazado el presupuesto.`,
    paragraphs: motivo ? ['El cliente ha rechazado el presupuesto e indica este motivo:', motivo] : ['El cliente ha rechazado el presupuesto sin indicar el motivo.'],
    details: [...quienDetails(c.customerName, r.workspace_id), { label: 'Presupuesto', value: c.title }],
    action: enlacePanel('Abrir el presupuesto', `/quotes/${r.id}`),
    alertTitle: `Presupuesto ${r.number} rechazado`,
    alertMessage: `${c.customerName}${motivo ? `: ${motivo.slice(0, 300)}` : ''}`,
    workspaceId: r.workspace_id,
    type: 'quote_rejected',
    dedupeKey: `quote:${r.id}:rejected:${r.rejected_at}`,
  });
}

const COMMENTS_PER_HOUR = 10;

export function commentQuote(q: QuoteRow, message: string, actor: QuoteActor): QuoteRow {
  const texto = (typeof message === 'string' ? message : '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (texto.length < 10 || texto.length > 2000) {
    throw new QuoteError(400, 'validation', 'Escribe entre 10 y 2000 caracteres.', { message: 'Escribe entre 10 y 2000 caracteres.' });
  }
  transaction(() => {
    const actual = getQuote(q.id);
    if (!actual) throw new QuoteError(404, 'quote_not_found', 'El presupuesto no existe.');
    if (actual.status !== 'sent' && actual.status !== 'changes_requested') {
      throw new QuoteError(409, 'quote_not_open', 'El presupuesto ya no admite cambios de estado.');
    }
    if (isExpired(actual)) throw new QuoteError(409, 'quote_expired', 'El presupuesto ha caducado.');
    // El mismo texto otra vez: un doble clic, o quien no recibió la respuesta y lo envía de nuevo.
    const ultimo = negocioGet<{ message: string | null; ts: number }>("SELECT message, ts FROM quote_events WHERE quote_id = ? AND type = 'comment' AND version = ? ORDER BY ts DESC, rowid DESC LIMIT 1", actual.id, actual.version);
    if (ultimo?.message === texto && Date.now() - ultimo.ts < 3_600_000) return;
    const recientes = negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM quote_events WHERE quote_id = ? AND type = 'comment' AND ts >= ?", actual.id, Date.now() - 3_600_000)!.n;
    if (recientes >= COMMENTS_PER_HOUR) {
      throw new QuoteError(429, 'rate_limited', 'Se han enviado demasiados comentarios. Vuelve a intentarlo dentro de una hora.');
    }
    const t = Date.now();
    negocioRun("UPDATE quotes SET status = 'changes_requested', updated_at = ? WHERE id = ?", t, actual.id);
    addEvent(actual.id, 'comment', actorLabel(actor), texto, actual.version);
    avisarCambiosPedidos(getQuote(actual.id)!, texto);
  });
  return getQuote(q.id)!;
}

function avisarCambiosPedidos(r: QuoteRow, texto: string): void {
  const c = sentContent(r);
  void notifyAdmin({
    subject: `Cambios solicitados en el presupuesto ${r.number}`,
    heading: `Cambios solicitados en el presupuesto ${r.number}`,
    preheader: `${c.customerName} solicita cambios en el presupuesto.`,
    paragraphs: ['El cliente ha solicitado estos cambios:', texto, 'Revisa el presupuesto y envíale una versión nueva.'],
    details: [...quienDetails(c.customerName, r.workspace_id), { label: 'Presupuesto', value: c.title }],
    action: enlacePanel('Revisar el presupuesto', `/quotes/${r.id}`),
    alertTitle: `Cambios solicitados en el presupuesto ${r.number}`,
    alertMessage: `${c.customerName}: ${texto.slice(0, 300)}`,
    workspaceId: r.workspace_id,
    type: 'quote_changes_requested',
    // Con clave propia (por versión): «Pendiente» cierra el aviso al enviar la versión nueva.
    dedupeKey: `quote:${r.id}:changes:${r.version}`,
  });
}

export function notifyQuoteTransfer(q: QuoteRow, actor: QuoteActor): { transferNotifiedAt: number } {
  const actual = getQuote(q.id);
  if (!actual) throw new QuoteError(404, 'quote_not_found', 'El presupuesto no existe.');
  if (actual.status !== 'accepted') throw new QuoteError(409, 'quote_not_open', 'Solo se puede notificar el pago de un presupuesto aceptado.');
  if (actual.transfer_notified_at) return { transferNotifiedAt: actual.transfer_notified_at };
  const debido = paymentInstructions(actual);
  if (!debido || debido.paidAt || debido.amountCents <= 0) throw new QuoteError(409, 'quote_not_open', 'Este presupuesto no tiene ningún pago pendiente.');
  const t = Date.now();
  return transaction(() => {
    if (negocioRun('UPDATE quotes SET transfer_notified_at = ?, updated_at = ? WHERE id = ? AND transfer_notified_at IS NULL', t, t, actual.id) !== 1) {
      return { transferNotifiedAt: getQuote(q.id)!.transfer_notified_at ?? t };
    }
    addEvent(actual.id, 'transfer_notified', actorLabel(actor), null, null);
    avisarTransferencia(getQuote(q.id)!);
    return { transferNotifiedAt: t };
  });
}

function avisarTransferencia(actual: QuoteRow): void {
  const pago = paymentInstructions(actual);
  void notifyAdmin({
    subject: `Transferencia notificada · presupuesto ${actual.number}`,
    heading: 'El cliente indica que ha realizado la transferencia',
    preheader: `${actual.customer_name} indica que ha pagado por transferencia.`,
    paragraphs: ['El cliente indica que ha realizado la transferencia del presupuesto. Comprueba el ingreso en el banco y registra el cobro en el presupuesto.'],
    details: [
      ...quienDetails(actual.customer_name, actual.workspace_id),
      { label: 'Presupuesto', value: actual.number },
      ...(pago ? [{ label: 'Importe', value: fmtEur(pago.amountCents, pago.currency) }, { label: 'Concepto', value: pago.concept }] : []),
    ],
    action: enlacePanel('Abrir el presupuesto', `/quotes/${actual.id}`),
    alertTitle: `Transferencia notificada: ${actual.number}`,
    alertMessage: `${actual.customer_name}${pago ? ` · ${fmtEur(pago.amountCents, pago.currency)}` : ''}`,
    workspaceId: actual.workspace_id,
    type: 'quote_transfer_notified',
    dedupeKey: `quote:${actual.id}:transfer`,
  });
}

// ---------------------------------------------------------------------------
// Después de aceptar: resto, cuotas y cobro (administración)
// ---------------------------------------------------------------------------

function assertAccepted(q: QuoteRow): void {
  if (q.status !== 'accepted') throw new QuoteError(409, 'quote_not_accepted', 'El presupuesto todavía no está aceptado.');
  if (!q.workspace_id || !getWorkspace(q.workspace_id)) throw new QuoteError(409, 'quote_no_account', 'El presupuesto no tiene cuenta asociada.');
}

/** Aceptación manual del administrador (vía `admin`, con la versión vigente). */
export function adminAcceptQuote(q: QuoteRow, body: { name?: string; note?: string }, userId: string | null, ip: string): ReturnType<typeof acceptQuote> {
  const u = userId ? getUser(userId) : undefined;
  const name = (body.name?.trim() || u?.email || 'Administrador').slice(0, 120);
  const r = acceptQuote(q, { version: q.version, name: name.length >= 2 ? name : 'Administrador', taxId: q.tax_id, address: q.address, country: q.country, acceptTerms: true }, { via: 'admin', ip, ua: '', userId });
  if (body.note?.trim()) addEvent(q.id, 'note', u ? `admin:${u.email}` : 'admin', body.note.trim().slice(0, 2000), null);
  return r;
}

/** Queda por facturar la segunda parte de un pago dividido (`createBalanceInvoice`). */
export function segundoPagoPendiente(q: QuoteRow): boolean {
  const c = acceptedContent(q);
  if (c.depositPct >= 100 || onceInvoiceLines(c.lines, c.discountPct).length === 0) return false;
  const factura = q.balance_invoice_id ? getInvoice(q.balance_invoice_id) : undefined;
  return !factura || factura.status === 'void';
}

/** Borrador de la factura del resto: líneas completas menos el anticipo facturado. Idempotente. */
export function createBalanceInvoice(q: QuoteRow, actor: string): { quote: QuoteRow; invoice: InvoiceRow; created: boolean } {
  let created = false;
  let invoiceId = '';
  transaction(() => {
    const actual = getQuote(q.id);
    if (!actual) throw new QuoteError(404, 'quote_not_found', 'El presupuesto no existe.');
    assertAccepted(actual);
    const previa = actual.balance_invoice_id ? getInvoice(actual.balance_invoice_id) : undefined;
    if (previa && previa.status !== 'void') {
      invoiceId = previa.id;
      return;
    }
    const c = acceptedContent(actual);
    if (c.depositPct >= 100) throw new QuoteError(409, 'quote_no_balance', 'El pago único se factura íntegramente al aceptar: no hay resto que facturar.');
    let onceLines = onceInvoiceLines(c.lines, c.discountPct);
    if (onceLines.length === 0) throw new QuoteError(409, 'quote_no_balance', 'El presupuesto no tiene pago único.');
    const deposito = actual.deposit_invoice_id ? getInvoice(actual.deposit_invoice_id) : undefined;
    const depositoVivo = deposito && deposito.status !== 'void' ? deposito : undefined;
    if (c.depositPct > 0 && !depositoVivo) {
      throw new QuoteError(409, 'quote_deposit_missing', 'No hay factura de anticipo en Skyway. Crea manualmente la factura del resto o factura primero el anticipo.');
    }
    if (depositoVivo && depositoVivo.currency.toUpperCase() !== c.currency.toUpperCase()) {
      throw new QuoteError(409, 'quote_currency_mismatch', 'La factura del anticipo está en otra moneda; revisa la conciliación antes de facturar el resto.');
    }
    // El descuento de invitación que ya fue en el anticipo ni se repite ni se suma de vuelta.
    const delAnticipo = depositoVivo ? safeParse<InvoiceLine[]>(depositoVivo.lines, []) : [];
    if (delAnticipo.some((l) => l.invitacionId)) onceLines = onceLines.filter((l) => !l.invitacionId);
    const restar: LineDraft[] = depositoVivo
      ? delAnticipo.filter((l) => !l.invitacionId).map((l) => ({
          label: invoiceLabel(`Anticipo facturado${depositoVivo.number ? ` en ${depositoVivo.number}` : ''}`),
          kind: 'custom',
          qty: 1,
          // Se resta el IMPORTE ya calculado de cada línea (como la reversa de una rectificativa).
          // Lleva también las primeras anualidades, que van arriba enteras y se anulan.
          unitCents: -(l.amountCents ?? roundCents(l.qty * l.unitCents)),
          taxRate: l.taxRate,
          irpfRate: l.irpfRate,
        }))
      : [];
    const ws = getWorkspace(actual.workspace_id!)!;
    const inv = createQuoteInvoice(c.currency, ws, [...onceLines, ...firstYearInvoiceLines(c.lines, c.discountPct), ...restar], `Resto del presupuesto ${actual.number} (versión ${acceptanceOf(actual)?.version ?? actual.version}).`, Date.now());
    negocioRun('UPDATE quotes SET balance_invoice_id = ?, updated_at = ? WHERE id = ?', inv.id, Date.now(), actual.id);
    addEvent(actual.id, 'balance_invoice', actor, 'Borrador de la factura del resto', null);
    invoiceId = inv.id;
    created = true;
  });
  return { quote: getQuote(q.id)!, invoice: getInvoice(invoiceId)!, created };
}

/**
 * Inicia las cuotas y los servicios a mano: con `recurringStart = manual`, o sin
 * esperar al cobro con `on_payment` (la administración decide fiarse). Idempotente.
 */
export function activateRecurring(q: QuoteRow, actor: string): { quote: QuoteRow; activated: boolean } {
  let activated = false;
  transaction(() => {
    const actual = getQuote(q.id);
    if (!actual) throw new QuoteError(404, 'quote_not_found', 'El presupuesto no existe.');
    assertAccepted(actual);
    const c = acceptedContent(actual);
    if (!c.lines.some((l) => l.period !== 'once') && !c.planId && provisioningLines(c.lines).length === 0) {
      throw new QuoteError(409, 'quote_no_recurring', 'El presupuesto no tiene cuotas ni servicios que iniciar.');
    }
    activated = activateRecurringTx(actual, c, actual.workspace_id!, actor);
  });
  if (activated) provisionAfterCommit(q.id);
  return { quote: getQuote(q.id)!, activated };
}

// Se conserva el hecho del cobro. Un fallo interno de la transacción local
// se puede reintentar sin repetir sus efectos; un conflicto de negocio se
// deja a una persona. Cinco esperas, seis intentos en total.
const ESPERAS_INICIO_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 4 * 60 * 60_000];

/**
 * «Al cobrar»: con el cobro registrado, inicia cuotas y servicios una sola
 * vez. La fecha del próximo intento queda guardada incluso si se reinicia.
 * Un inicio manual explícito sigue disponible en activateRecurring.
 */
function startOnPayment(quoteId: string, actor: string, ahora = Date.now()): boolean {
  let activated = false;
  try {
    transaction(() => {
      const actual = getQuote(quoteId);
      if (!actual || actual.status !== 'accepted' || actual.paid_at == null || actual.recurring_activated_at || actual.start_blocked) return;
      if (actual.start_retry_at != null && actual.start_retry_at > ahora) return;
      const c = acceptedContent(actual);
      if (c.recurringStart !== 'on_payment' || !hasSomethingToStart(c)) return;
      // Un borrador de anticipo eliminado no tiene moneda que comparar: el cobro consta y los servicios empiezan.
      const factura = actual.deposit_invoice_id ? getInvoice(actual.deposit_invoice_id) : undefined;
      if (factura && !comprobarMonedaFactura(actual, factura)) return;
      if (!actual.workspace_id) throw new QuoteError(409, 'quote_no_account', 'El presupuesto no tiene cuenta asociada.');
      activated = activateRecurringTx(actual, c, actual.workspace_id, actor);
    });
  } catch (err) {
    // Si la base tampoco permite anotar el fallo, no deshacer el cobro: el
    // siguiente repaso encuentra de nuevo el presupuesto cobrado sin iniciar.
    try {
      transaction(() => {
        const q = getQuote(quoteId);
        if (!q || q.status !== 'accepted' || q.paid_at == null || q.recurring_activated_at || q.start_blocked) return;
        const intento = q.start_attempts + 1;
        const bloqueado = err instanceof QuoteError || intento > ESPERAS_INICIO_MS.length;
        const motivo = err instanceof QuoteError ? err.message : 'Fallo interno al iniciar las cuotas y servicios.';
        negocioRun('UPDATE quotes SET start_attempts = ?, start_retry_at = ?, start_blocked = ? WHERE id = ?',
          intento, bloqueado ? null : ahora + ESPERAS_INICIO_MS[intento - 1], bloqueado ? 1 : 0, quoteId);
        if (intento === 1) {
          addEvent(quoteId, 'start_failed', 'sistema', `Cobro registrado, pero no se han podido iniciar los servicios: ${motivo}`.slice(0, 2000), null);
        } else if (bloqueado) {
          addEvent(quoteId, 'start_blocked', 'sistema', `Inicio detenido tras ${intento} intentos. ${motivo}`.slice(0, 2000), null);
        }
        // Un aviso inicial y otro al agotar los reintentos, no en cada pasada.
        if (intento === 1 || bloqueado) {
          void notifyAdmin({
            subject: `Presupuesto ${q.number}: cobrado, pero los servicios no se han iniciado`,
            heading: `Presupuesto ${q.number}: servicios sin iniciar`,
            preheader: 'El cobro está registrado, pero el inicio de los servicios ha fallado.',
            paragraphs: ['El cobro está registrado, pero **no se han podido iniciar las cuotas y los servicios**.',
              bloqueado ? 'Revisa la cuenta e inícialos desde la ficha del presupuesto.' : 'El sistema volverá a intentarlo automáticamente.'],
            details: [...quienDetails(q.customer_name, q.workspace_id), { label: 'Presupuesto', value: q.number }, { label: 'Motivo', value: motivo }],
            action: enlacePanel('Abrir el presupuesto', `/quotes/${q.id}`),
            alertTitle: `Presupuesto ${q.number}: servicios sin iniciar`,
            alertMessage: `${motivo} ${bloqueado ? 'Revisión necesaria.' : 'Se reintentará.'}`.slice(0, 500),
            workspaceId: q.workspace_id,
            type: 'quote_start_failed',
            dedupeKey: `quote:${q.id}:start_failed`,
          });
        }
      });
    } catch {
      /* el cobro no se deshace por un fallo al anotar el inicio */
    }
    return false;
  }
  if (activated) provisionAfterCommit(quoteId);
  return activated;
}

/**
 * Una factura ha pasado a cobrada (en el panel, por Stripe o al registrar el
 * cobro del presupuesto). Si es la del pago al aceptar de un presupuesto, el
 * presupuesto queda cobrado y, con «al cobrar», empiezan sus servicios.
 */
function comprobarMonedaFactura(q: QuoteRow, inv: InvoiceRow): boolean {
  const moneda=acceptedContent(q).currency.toUpperCase();
  if (inv.currency.toUpperCase() === moneda) return true;
  fireAlert({
    severity: 'critical',
    type: 'quote_paid_invoice_mismatch',
    title: `Moneda de factura distinta del presupuesto: ${inv.number ?? inv.id}`,
    message: `El presupuesto ${q.number} está en ${moneda} y la factura en ${inv.currency}.`,
    explanation: 'No se ha conciliado el cobro con el presupuesto. Revisa el ingreso y los documentos; no conviertas ni marques pagado automáticamente.',
    dedupeKey: `quote:${q.id}:invoice_mismatch`,
  });
  return false;
}

function onInvoicePaid(invoiceId: string, ahora = Date.now()): void {
  // Va dentro de la transacción del cobro (`performEmission`): se guardan juntos.
  const q = negocioGet<QuoteRow>("SELECT * FROM quotes WHERE deposit_invoice_id = ? AND status = 'accepted' LIMIT 1", invoiceId);
  if (!q) return;
  const inv = getInvoice(invoiceId);
  if (!inv || !comprobarMonedaFactura(q, inv)) return;
  const t = Date.now();
  if (negocioRun('UPDATE quotes SET paid_at = ?, updated_at = ? WHERE id = ? AND paid_at IS NULL', getInvoice(invoiceId)?.paid_at ?? t, t, q.id) === 1) {
    addEvent(q.id, 'paid', 'sistema', 'Factura cobrada', null);
    presupuestoCobrado(q.id);
  }
  startOnPayment(q.id, 'sistema', ahora);
}

alCobrarFactura(onInvoicePaid);

/**
 * La factura del pago al aceptar se emite cuando el presupuesto ya está cobrado
 * (el cliente pagó con el número del presupuesto): nace cobrada. Si quedara
 * pendiente, se le volvería a pedir y acabaría en impago.
 */
function onInvoiceIssued(invoiceId: string): void {
  const q = negocioGet<QuoteRow>("SELECT * FROM quotes WHERE deposit_invoice_id = ? AND status = 'accepted' LIMIT 1", invoiceId);
  const inv = getInvoice(invoiceId);
  if (!q || !inv || inv.status !== 'issued') return;
  if (!comprobarMonedaFactura(q, inv) || !q.paid_at) return;
  const c = acceptedContent(q);
  const cobrado = computeQuoteTotals(c.lines, c.discountPct, c.depositPct, q.number).dueOnAccept.totalCents;
  if (cobrado === inv.total_cents) {
    markIssuedInvoicePaid(inv.id, 'bank_transfer', q.paid_at!);
    return;
  }
  // El borrador se cambió después de cobrar: alguien tiene que ver la diferencia.
  fireAlert({
    severity: 'critical',
    type: 'quote_paid_invoice_mismatch',
    title: `Factura distinta de lo cobrado: ${inv.number ?? inv.id}`,
    message: `El presupuesto ${q.number} consta cobrado por ${fmtEur(cobrado, q.currency)} y su factura se ha emitido por ${fmtEur(inv.total_cents, inv.currency)}.`,
    explanation: 'La factura no se ha marcado como cobrada. Comprueba el ingreso y rectifica la factura o registra el cobro manualmente.',
    dedupeKey: `quote:${q.id}:invoice_mismatch`,
  });
}

alEmitirFactura(onInvoiceIssued);

/**
 * Con la factura del presupuesto anulada, o compensada entera por su rectificativa,
 * no hay ninguna que recoja el dinero: marcarlo como cobrado iniciaría los servicios
 * y dejaría el ingreso fuera de la contabilidad sin que nadie lo viera. La factura
 * suelta ya lo rechaza (`PATCH /api/invoices/:id`). Un presupuesto sin factura es
 * otra cosa: los ajustes permiten no crearla.
 */
function exigirFacturaCobrable(q: QuoteRow): void {
  const inv = q.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined;
  if (inv?.status === 'void') {
    const servicios = awaitsPayment(q) ? ' Después, inicia los servicios desde el presupuesto.' : '';
    throw new QuoteError(409, 'invoice_void', `La factura de este presupuesto está anulada y el cobro no constaría en la contabilidad. Crea una factura nueva en la cuenta del cliente y registra en ella el cobro.${servicios}`);
  }
  if (inv?.status === 'issued' && inv.total_cents > 0 && pendienteDeFactura(inv) === 0) {
    throw new QuoteError(409, 'nothing_due', 'La factura de este presupuesto no tiene importe pendiente: una rectificativa la compensa por completo. Si el cliente pagó antes de la rectificación, registra el cobro en la propia factura e indica el importe.');
  }
}

/**
 * Registra el cobro del pago al aceptar (y marca la factura como pagada si está
 * emitida). Con «al cobrar», aquí empiezan las cuotas y los servicios.
 * Idempotente.
 */
export function markQuotePaid(q: QuoteRow, actor: string, paidAt?: number): QuoteRow {
  const actual = getQuote(q.id);
  if (!actual) throw new QuoteError(404, 'quote_not_found', 'El presupuesto no existe.');
  if (actual.status !== 'accepted') throw new QuoteError(409, 'quote_not_accepted', 'El presupuesto todavía no está aceptado.');
  const factura = actual.deposit_invoice_id ? getInvoice(actual.deposit_invoice_id) : undefined;
  if (factura && !comprobarMonedaFactura(actual, factura)) {
    throw new QuoteError(409, 'quote_currency_mismatch', 'La factura del presupuesto está en otra moneda. Revisa la conciliación antes de registrar el pago.');
  }
  // De una vez: con el presupuesto cobrado y su factura pendiente, repetirlo no la
  // cobraría y el cliente recibiría avisos de impago de algo que ha pagado.
  transaction(() => {
    if (!actual.paid_at) {
      exigirFacturaCobrable(actual);
      // El presupuesto se marca ANTES que la factura: el aviso de «factura
      // cobrada» ya lo encuentra cobrado y no lo anota como cobro del sistema.
      const t = Date.now();
      // `paidAt`: la fecha real del cobro, cuando se registra otro día (una transferencia que llegó ayer).
      if (negocioRun('UPDATE quotes SET paid_at = ?, updated_at = ? WHERE id = ? AND paid_at IS NULL', paidAt ?? t, t, actual.id) === 1) {
        addEvent(actual.id, 'paid', actor, null, null);
        presupuestoCobrado(actual.id);
      }
      if (actual.deposit_invoice_id) markIssuedInvoicePaid(actual.deposit_invoice_id, 'bank_transfer', paidAt);
    }
    // Si ya estaba cobrado, respeta la espera de recuperación (o la revisión manual).
    startOnPayment(actual.id, actor);
  });
  return getQuote(q.id)!;
}

/** Recordatorios de pago por presupuesto, y espera entre el primero y el segundo. */
const PAYMENT_REMINDERS_MAX = 2;
const PAYMENT_REMINDER_GAP_MS = 7 * DAY_MS;

/**
 * Recuerda al cliente el pago pendiente de un presupuesto aceptado: uno a los
 * `paymentReminderDays` días de aceptar y otro a los 7 días del primero. No se
 * escribe a quien ya avisó de su transferencia (le toca a la administración
 * comprobarla) ni cuando no hay IBAN que dar. Nunca lanza.
 */
async function paymentRemindersTick(now: number): Promise<void> {
  try {
    const settings = getQuoteSettings();
    if (settings.paymentReminderDays <= 0 || !canSendMail()) return;
    const candidatos = negocioAll<QuoteRow>(
      `SELECT * FROM quotes WHERE status = 'accepted' AND paid_at IS NULL AND transfer_notified_at IS NULL
         AND payment_reminders < ? AND accepted_at IS NOT NULL AND accepted_at <= ?
         AND (payment_reminder_at IS NULL OR payment_reminder_at <= ?)
       ORDER BY accepted_at ASC LIMIT 200`,
      PAYMENT_REMINDERS_MAX,
      now - settings.paymentReminderDays * DAY_MS,
      now - PAYMENT_REMINDER_GAP_MS,
    );
    for (const q of candidatos) {
      const pago = paymentInstructions(q);
      if (!pago || pago.paidAt || pago.amountCents <= 0) {
        // Nada que cobrar (o ya cobrado por la factura): no vuelve a mirarse.
        negocioRun('UPDATE quotes SET payment_reminders = ? WHERE id = ?', PAYMENT_REMINDERS_MAX, q.id);
        continue;
      }
      const c = acceptedContent(q);
      if (!pago.iban || !EMAIL_RE.test(c.email)) continue;
      const factura = q.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined;
      // Pudo pagar con el servidor parado: no se le reclama hasta haber leído los cobros.
      if (lecturaDeCobros(factura ? [factura] : [], now) === 'esperar') continue;
      // Se cuenta ANTES de enviar: un tick que se solape no manda dos.
      if (negocioRun('UPDATE quotes SET payment_reminders = payment_reminders + 1, payment_reminder_at = ? WHERE id = ? AND payment_reminders = ? AND paid_at IS NULL', now, q.id, q.payment_reminders) !== 1) continue;
      const url = quotePublicUrl(q);
      const res = await sendBrandMail({
        to: c.email,
        kind: 'quote_payment_reminder',
        workspaceId: q.workspace_id,
        label: 'Pago',
        preheader: `Queda pendiente el pago de ${fmtEur(pago.amountCents, pago.currency)}.`,
        subject: `Pago pendiente del presupuesto ${q.number} · ${brandName()}`,
        heading: `Pago pendiente del presupuesto ${q.number}`,
        paragraphs: [
          saludo(c.contactName || c.customerName),
          'Tu presupuesto está aceptado y **queda pendiente el pago**.',
          frasePago(pago.cardPayment),
          ...(awaitsPayment(q) ? ['Los servicios comienzan al recibir el pago inicial.'] : []),
          `Si ya has realizado la transferencia, no es necesaria ninguna otra gestión${url ? '; también puedes notificárnoslo desde la página del presupuesto' : ''}.`,
        ],
        details: [{ label: 'Presupuesto', value: `${q.number} · ${c.title}` }, ...datosTransferencia(pago)],
        action: url ? { label: 'Realizar el pago', url: `${url}#pago` } : undefined,
      });
      addEvent(q.id, 'payment_reminder', 'sistema', res.ok ? null : `No se ha podido enviar: ${res.error}`, null);
    }
  } catch {
    /* aislado */
  }
}

/**
 * Repasa únicamente presupuestos cobrados con inicio automático y algún
 * servicio por iniciar. La selección usa la versión aceptada: un borrador
 * posterior que no llegó al cliente no puede cambiar la regla de inicio.
 */
function startPaidQuotesTick(ahora: number): void {
  // La reconciliación trabaja con la moneda pactada, no con el borrador de otra versión.
  const monedaPactada = "UPPER(COALESCE(CASE WHEN json_valid(v.content) THEN json_extract(v.content, '$.currency') END, q.currency))";
  const versionAceptada = "COALESCE(CASE WHEN json_valid(q.acceptance) THEN json_extract(q.acceptance, '$.version') END, q.version)";
  const monedaCoincide = `UPPER(i.currency) = ${monedaPactada}`;
  // Un lote propio de discrepancias mantiene la revisión visible sin ocupar el
  // cupo de cobros correctos ni el de inicios. Una alerta abierta es durable.
  try {
    const revisar = negocioAll<{ quote_id:string; invoice_id:string }>(
      `SELECT q.id AS quote_id, i.id AS invoice_id FROM quotes q
         JOIN workspace_invoices i ON i.id = q.deposit_invoice_id
         LEFT JOIN quote_versions v ON v.quote_id = q.id AND v.version = ${versionAceptada}
         WHERE q.status = 'accepted' AND NOT (${monedaCoincide})
           AND NOT EXISTS (SELECT 1 FROM alerts a WHERE a.dedupe_key = 'quote:' || q.id || ':invoice_mismatch'
             AND a.resolved_at IS NULL)
         ORDER BY q.accepted_at ASC, q.id ASC LIMIT 200`,
    );
    for (const f of revisar) {
      try {
        transaction(() => {
          const q = getQuote(f.quote_id), inv = getInvoice(f.invoice_id);
          if (q?.status === 'accepted' && q.deposit_invoice_id === f.invoice_id && inv) comprobarMonedaFactura(q, inv);
        });
      } catch { /* revisar el resto aunque falle una alerta */ }
    }
  } catch { /* una revisión nunca impide cobrar los documentos coherentes */ }
  try {
    // Si quedó pendiente registrar el cobro de la factura, se recupera también
    // en los presupuestos de inicio manual o sin servicios. Esta cola no puede
    // ocupar el lote dedicado a las activaciones que ya constan cobradas.
    const pendientes = negocioAll<{ invoice_id: string }>(
      `SELECT q.deposit_invoice_id AS invoice_id FROM quotes q
         JOIN workspace_invoices i ON i.id = q.deposit_invoice_id
         LEFT JOIN quote_versions v ON v.quote_id = q.id AND v.version = ${versionAceptada}
        WHERE q.status = 'accepted' AND q.paid_at IS NULL AND i.status = 'paid' AND (${monedaCoincide})
        ORDER BY q.accepted_at ASC, q.id ASC LIMIT 200`,
    );
    for (const f of pendientes) {
      try {
        transaction(() => onInvoicePaid(f.invoice_id, ahora));
      } catch {
        /* no impedir recuperar los demás cobros */
      }
    }
  } catch {
    /* aislado */
  }
  try {
    const filas = negocioAll<{ id: string; paid_at: number | null; deposit_invoice_id: string | null }>(
      `WITH candidatos AS (
        SELECT q.id, q.paid_at, q.deposit_invoice_id, q.accepted_at,
          CASE WHEN json_valid(v.content) THEN v.content
            ELSE json_object('recurringStart', q.recurring_start, 'planId', q.plan_id,
              'lines', json(CASE WHEN json_valid(q.lines) THEN q.lines ELSE '[]' END))
          END AS contenido
        FROM quotes q
        LEFT JOIN workspace_invoices i ON i.id = q.deposit_invoice_id
        LEFT JOIN quote_versions v ON v.quote_id = q.id AND v.version =
          COALESCE(CASE WHEN json_valid(q.acceptance) THEN json_extract(q.acceptance, '$.version') END, q.version)
        WHERE q.status = 'accepted' AND q.recurring_activated_at IS NULL
          AND q.paid_at IS NOT NULL AND q.start_blocked = 0
          AND (i.id IS NULL OR (${monedaCoincide}))
          AND (q.start_retry_at IS NULL OR q.start_retry_at <= ?)
      )
      SELECT id, paid_at, deposit_invoice_id FROM candidatos
      WHERE json_extract(contenido, '$.recurringStart') = 'on_payment'
        AND (json_extract(contenido, '$.planId') IS NOT NULL OR EXISTS (
          SELECT 1 FROM json_each(contenido, '$.lines') l
          WHERE CASE WHEN l.type = 'object' THEN
            json_extract(l.value, '$.period') <> 'once'
            OR COALESCE(json_extract(l.value, '$.provision.kind'), 'none') <> 'none'
          ELSE 0 END
        ))
      ORDER BY accepted_at ASC, id ASC LIMIT 200`,
      ahora,
    );
    for (const f of filas) {
      try {
        if (f.paid_at != null) startOnPayment(f.id, 'sistema', ahora);
      } catch {
        /* un presupuesto no impide repasar los demás */
      }
    }
  } catch {
    /* aislado */
  }
}

// ---------------------------------------------------------------------------
// Tarea periódica: caducar y recordar
// ---------------------------------------------------------------------------

/**
 * Caduca los presupuestos vencidos y envía UN recordatorio `reminderDays` antes
 * de caducar (solo si se enviaron hace más de un día: un presupuesto con una
 * validez corta no recibe el recordatorio justo después del envío). Nunca lanza.
 */
export async function quotesTick(now = Date.now()): Promise<void> {
  try {
    const vencidos = negocioAll<QuoteRow>("SELECT * FROM quotes WHERE status IN ('sent','changes_requested') AND valid_until IS NOT NULL AND valid_until < ?", now);
    for (const q of vencidos) {
      if (negocioRun("UPDATE quotes SET status = 'expired', expired_at = ?, updated_at = ? WHERE id = ? AND status IN ('sent','changes_requested')", now, now, q.id) === 1) {
        addEvent(q.id, 'expired', 'sistema', null, q.version);
      }
    }
  } catch {
    /* aislado */
  }
  // Presupuestos automáticos cuyo correo no salió por un reinicio o un fallo.
  for (const q of negocioAll<{ id: string }>('SELECT id FROM quotes WHERE envio_pendiente > 0 AND envio_intento_at <= ? ORDER BY sent_at', now)) await enviarPresupuestoPendiente(q.id).catch(() => undefined);
  // «Al cobrar»: lo cobrado que aún no ha empezado. Antes de las activaciones,
  // para que lo que encole se ejecute en esta misma pasada.
  startPaidQuotesTick(now);
  // Activaciones pendientes (el correo que esperaba su reintento). Nunca lanza.
  await runProvisionJobs({ now });
  // Antes que los recordatorios: nadie recibe el del pago sin su confirmación.
  await confirmacionesTick(now);
  await paymentRemindersTick(now);
  try {
    const settings = getQuoteSettings();
    if (settings.reminderDays <= 0 || !canSendMail() || !portalPublicUrl()) return;
    const limite = now + settings.reminderDays * DAY_MS;
    const candidatos = negocioAll<QuoteRow>(
      `SELECT * FROM quotes WHERE status IN ('sent','changes_requested') AND reminder_sent_at IS NULL
         AND valid_until IS NOT NULL AND valid_until > ? AND valid_until <= ? AND sent_at IS NOT NULL AND sent_at <= ?`,
      now,
      limite,
      now - DAY_MS,
    );
    for (const q of candidatos) {
      const actual = getQuote(q.id);
      if (!actual || bajaDePropuesta(actual) || !['sent', 'changes_requested'].includes(actual.status)) continue;
      // Se marca ANTES de enviar: un tick que se solape no manda un segundo recordatorio.
      if (negocioRun('UPDATE quotes SET reminder_sent_at = ? WHERE id = ? AND reminder_sent_at IS NULL', now, q.id) !== 1) continue;
      const url = quotePublicUrl(q);
      if (!url || !EMAIL_RE.test(q.email)) continue;
      const c = sentContent(q);
      const res = await sendBrandMail({
        to: q.email,
        kind: 'quote_reminder',
        workspaceId: q.workspace_id,
        label: 'Presupuesto',
        preheader: `Tu presupuesto es válido hasta el ${q.valid_until != null ? fechaCorreo(q.valid_until) : ''}.`,
        subject: `El presupuesto ${q.number} caduca pronto · ${brandName()}`,
        heading: `El presupuesto ${q.number} caduca pronto`,
        paragraphs: [
          saludo(c.contactName || c.customerName),
          'Te recordamos que tu presupuesto caduca pronto. Si quieres seguir adelante, puedes aceptarlo o solicitar cambios en línea antes de esa fecha.',
        ],
        details: [
          { label: 'Concepto', value: c.title },
          { label: 'Válido hasta', value: q.valid_until != null ? fechaCorreo(q.valid_until) : '' },
        ],
        action: { label: 'Revisar y aceptar el presupuesto', url },
        footnote: 'Si tienes cualquier duda, responde a este correo y te atenderemos personalmente.',
      });
      addEvent(q.id, 'reminder', 'sistema', res.ok ? null : `No se ha podido enviar: ${res.error}`, q.version);
    }
  } catch {
    /* aislado */
  }
}
