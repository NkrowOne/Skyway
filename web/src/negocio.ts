/*
 * Presupuestos, solicitudes y Área de clientes: tipos de la API y utilidades
 * comunes de sus pantallas.
 *
 * Los tipos son el espejo del contrato de la integración (presupuestos,
 * solicitudes, alta de cliente, ajustes del portal). Viven aparte de `types.ts`
 * para que las pantallas de negocio no toquen el fichero de tipos de todo el
 * panel.
 */
import type { Columna } from './orden';
import { MILLARES_SIEMPRE, type Tone } from './utils';

// ---------- Presupuestos ----------

export type QuoteStatus = 'draft' | 'sent' | 'changes_requested' | 'accepted' | 'rejected' | 'expired' | 'cancelled';
export type QuotePeriod = 'once' | 'monthly' | 'yearly';

export interface QuoteLine {
  id: string;
  label: string;
  description?: string;
  qty: number;
  unitCents: number;
  taxRate: number;
  period: QuotePeriod;
  productId?: string | null;
  /** Lo que activa la línea, copiado del producto al guardar (solo administración). */
  provision?: import('./lanzamiento').Provision;
  /** Condición de consumo del plan de alojamiento de la línea (cerrado o ampliable); el cliente la ve. */
  condition?: string;
}

export interface QuoteBucket {
  subtotalCents: number;
  discountCents: number;
  baseCents: number;
  taxCents: number;
  /** Retención de IRPF que se resta del total (0 si no hay). */
  irpfCents?: number;
  totalCents: number;
  breakdown: { rate: number; baseCents: number; quotaCents: number }[];
}

export interface QuoteTotals {
  once: QuoteBucket;
  monthly: QuoteBucket;
  yearly: QuoteBucket;
  dueOnAccept: { baseCents: number; taxCents: number; irpfCents?: number; totalCents: number; firstYearCents?: number };
  /** Total mensual del primer año, cuando el servidor distingue la cuota posterior. */
  monthlyFirstYear?: QuoteBucket;
  /** Las cuotas anuales no se vuelven a pagar hasta el segundo año. */
  yearlyFromSecondYear?: true;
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
  lines: QuoteLine[];
  discountPct?: number;
  depositPct?: number;
  recurringStart?: RecurringStart;
  planId?: string | null;
  validUntil?: number | null;
  currency?: string;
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
  monthlyFirstYearCents?: number;
  monthlyFromSecondYear?: true;
  yearlyTotalCents: number;
  yearlyFromSecondYear?: true;
  currency: string;
  validUntil: number | null;
  sentAt: number | null;
  viewedAt: number | null;
  acceptedAt: number | null;
  paidAt: number | null;
  /** Aceptado y a la espera del cobro para iniciar las cuotas y los servicios. */
  awaitingPayment?: boolean;
  dirty: boolean;
  createdAt: number;
  updatedAt: number;
}

/** Columnas por las que se ordena la lista de presupuestos, con las claves del panel de Nubimio. */
export const COLUMNAS_PRESUPUESTOS: readonly Columna<QuoteSummary>[] = [
  { clave: 'fecha', texto: 'Fecha', tipo: 'fecha', valor: (q) => q.createdAt },
  { clave: 'total', texto: 'Importe', tipo: 'numero', valor: (q) => q.onceTotalCents || q.monthlyFirstYearCents || q.monthlyTotalCents || q.yearlyTotalCents },
  { clave: 'cliente', texto: 'Cliente', tipo: 'texto', valor: (q) => q.customerName },
];

export interface QuoteAdmin extends QuoteSummary {
  contactName: string;
  phone: string;
  taxId: string;
  address: string;
  country: string;
  requestId: string | null;
  intro: string;
  terms: string;
  notesInternal: string;
  lines: QuoteLine[];
  discountPct: number;
  depositPct: number;
  recurringStart: RecurringStart;
  planId: string | null;
  /** Descuentos de invitación, sin IVA: ya restados en `totals`. */
  descuentoRecomendacionCents?: number;
  totals: QuoteTotals;
  acceptance: null | { name: string; taxId: string; ip: string; ua?: string; via: string; version: number; hash: string; at: number; offersNotice?: string | null };
  rejectReason: string | null;
  depositInvoiceId: string | null;
  balanceInvoiceId: string | null;
  recurringActivatedAt: number | null;
  transferNotifiedAt: number | null;
  /** «Qué se activará»: una entrada por línea con `provision`. */
  provisionPlan?: import('./lanzamiento').ProvisionPlanItem[];
}

export interface QuoteEvent {
  id: string;
  ts: number;
  type: string;
  actor: string;
  message: string | null;
  version: number | null;
}

export interface QuoteDetailResponse {
  quote: QuoteAdmin;
  events: QuoteEvent[];
  versions: { version: number; sentAt: number }[];
  url: string | null;
}

export interface QuoteListResponse {
  quotes: QuoteSummary[];
  counts: Partial<Record<QuoteStatus, number>>;
}

export interface QuoteSendResponse {
  quote: QuoteAdmin;
  url: string | null;
  emailed: boolean;
  emailError?: string;
}

export interface QuotePreviewResponse {
  totals: QuoteTotals;
  lines: (QuoteLine & { amountCents: number })[];
}

/** Cuándo empiezan las cuotas y se activan los servicios de un presupuesto. */
export type RecurringStart = 'on_payment' | 'on_accept' | 'manual';

/** Las tres opciones de inicio, con el mismo texto en el editor, «Lanzar cliente» y los ajustes. */
export const INICIO_SERVICIOS: { key: RecurringStart; label: string; texto: string }[] = [
  {
    key: 'on_payment',
    label: 'Al cobrar',
    texto: 'Las cuotas y los servicios empiezan cuando registras el cobro del pago al aceptar. Si el presupuesto no tiene pago al aceptar, empiezan al aceptarlo.',
  },
  { key: 'on_accept', label: 'Al aceptar', texto: 'Las cuotas y los servicios empiezan en cuanto el cliente acepta, antes de cobrar.' },
  { key: 'manual', label: 'Manual', texto: 'Las cuotas y los servicios esperan a que los inicies desde la ficha del presupuesto.' },
];

export function inicioServicios(k: RecurringStart | undefined): { key: RecurringStart; label: string; texto: string } {
  return INICIO_SERVICIOS.find((o) => o.key === k) ?? INICIO_SERVICIOS[0];
}

/** Las mismas webs que en el servidor (`nombrescatalogo.ts`): salen en dos pagos y sin cuota hasta publicar. */
const WEBS_EN_DOS_PAGOS = ['Web Esencial', 'Web Profesional', 'Web a medida'];

export const conAltaDeWebEnDosPagos = (lineas: readonly { label: string; period: string; precio: number | null }[]): boolean =>
  lineas.some((l) => l.period === 'once' && (l.precio ?? 0) > 0 && WEBS_EN_DOS_PAGOS.some((n) => l.label.startsWith(n)));

/**
 * Al añadir el alta de una de esas webs, 50 % al aceptar y cuotas desde la publicación (inicio
 * manual); al quitarla, como estaba. Solo cambia lo que nadie haya tocado.
 */
export function condicionesDeWeb<C extends { depositPct: string; recurringStart: RecurringStart }>(c: C, habia: boolean, hay: boolean, porDefecto: RecurringStart): C {
  if (habia === hay) return c;
  if (hay && c.depositPct === '100' && c.recurringStart === porDefecto) return { ...c, depositPct: '50', recurringStart: 'manual' };
  if (!hay && c.depositPct === '50' && c.recurringStart === 'manual') return { ...c, depositPct: '100', recurringStart: porDefecto };
  return c;
}

export interface QuoteSettings {
  validDays: number;
  defaultIntro: string;
  defaultTerms: string;
  mailOnlyTerms: string;
  mailDomainTerms: string;
  mailTransferTerms: string;
  domainTerms: string;
  transferTerms: string;
  onAccept: 'draft' | 'issue' | 'none';
  reminderDays: number;
  /** Inicio de cuotas y servicios de los presupuestos nuevos. */
  defaultStart?: RecurringStart;
  /** Días tras aceptar para recordar el pago pendiente (0 = no recordar). */
  paymentReminderDays?: number;
  cancelUnpaidDays?: number;
  notifyEmail: string;
  /** Prepara al momento el presupuesto de las ampliaciones que pide el cliente. */
  autoQuoteUpgrades?: boolean;
  /** Confirma por correo a quien rellena el formulario de la web que su solicitud ha llegado. */
  acuseSolicitudes?: boolean;
}

type ClaveCondiciones = 'defaultTerms' | 'mailOnlyTerms' | 'mailDomainTerms' | 'mailTransferTerms' | 'domainTerms' | 'transferTerms';

/** Las condiciones de cada tipo de presupuesto, para elegirlas en el editor. */
export const TIPOS_CONDICIONES: { clave: ClaveCondiciones; label: string }[] = [
  { clave: 'defaultTerms', label: 'Web' },
  { clave: 'mailOnlyTerms', label: 'Solo correo' },
  { clave: 'mailDomainTerms', label: 'Solo correo, con dominio nuevo' },
  { clave: 'mailTransferTerms', label: 'Solo correo, con traslado de dominio' },
  { clave: 'domainTerms', label: 'Dominio nuevo' },
  { clave: 'transferTerms', label: 'Traslado de dominio' },
];

// ---------- Solicitudes ----------

export type RequestKind = 'quote' | 'change' | 'support' | 'other';
export type RequestStatus = 'new' | 'in_progress' | 'done' | 'archived';

export type RequestCanal = 'web' | 'area' | 'nubi' | 'whatsapp' | 'panel';

export interface RequestRow {
  id: string;
  /** «SOL-7K4Q»: el que ve el cliente. Las antiguas no tienen. */
  numero: string | null;
  canal: RequestCanal;
  kind: RequestKind;
  status: RequestStatus;
  source: 'web_form' | 'portal' | 'admin';
  workspaceId: string | null;
  workspaceName: string | null;
  userEmail: string | null;
  name: string;
  company: string;
  email: string;
  phone: string;
  subject: string;
  message: string;
  meta: Record<string, string | string[]>;
  quoteId: string | null;
  presupuestoCorreoAuto?: { estado:string; motivo:string|null };
  notes: string;
  createdAt: number;
  updatedAt: number;
}

/** Los cambios de «Gestión de tienda» que lleva una solicitud. */
export interface CambiosTienda {
  cambios: number;
  usadosMes: number;
  incluidosMes: number;
  /** Los de más que aceptó pagar, y a cuánto. */
  aceptados: number;
  extraCents: number;
  /** Los que se cobran, o se han cobrado, al resolverla. */
  cobro: number;
  cargo: 'pendiente' | 'facturado' | null;
}

export interface RequestListResponse {
  requests: RequestRow[];
  counts: { new: number };
}

// ---------- Alta de cliente ----------

export interface OnboardInput {
  account: {
    name: string;
    taxId?: string;
    address?: string;
    country?: string;
    billingEmail?: string;
    contactName?: string;
    contactPhone?: string;
    planId?: string;
    billingDay?: number;
    notes?: string;
  };
  owner?: { email: string; sendWelcome?: boolean };
  mail?: { planId?: string };
  ai?: { keyName?: string; budgetCentsMonth?: number | null; rateLimitRpm?: number | null };
}

export interface OnboardResponse {
  workspace: { id: string; name: string };
  owner: null | { id: string; email: string; created: boolean };
  welcomeSent: boolean;
  mail: null | { ok: boolean; clientId?: string; error?: string };
  aiKey: null | { id: string; prefix: string; key: string };
  warnings: string[];
}

// ---------- Área de clientes ----------

export interface PortalSettings {
  publicUrl: string;
  brandName: string;
  supportEmail: string;
  /** Actividad que acompaña a la marca en el pie de los correos. */
  activity?: string;
  /** Los correos llevan un logotipo subido (si no, el de Nubimio). */
  customLogo?: boolean;
  loginEnabled: boolean;
  ssoEnabled: boolean;
  /** Dirección del panel de Skyway a la que salta el cliente desde su área. */
  skywayUrl?: string;
  /** La dirección la fija el dominio del servidor (SKYWAY_DOMAIN): no se edita. */
  skywayUrlFromEnv?: boolean;
  /** Qué gestiona el propio cliente desde su área. */
  selfService?: PortalSelfService;
  /** Dominios que se trasladan automáticamente con el general desactivado, cada uno para una cuenta. Un .es sale de la lista al solicitarse; un .com, al terminar. */
  transferDomains?: { dominio: string; cuenta: string; nombre: string }[];
}

/** Un .com que una cuenta está preparando o trasladando. */
export interface TrasladoCom {
  dominio: string;
  cuenta: string;
  nombre: string;
  situacion: keyof typeof TRASLADO_COM;
  desde: number;
}

/** En ámbar, lo que espera a la administración. */
export const TRASLADO_COM = {
  preparando: { label: 'En preparación', tone: 'info' },
  otra_cuenta: { label: 'Consta en otra cuenta', tone: 'warn' },
  por_aceptar: { label: 'Presupuesto por aceptar', tone: 'info' },
  por_pagar: { label: 'Por pagar', tone: 'info' },
  por_autorizar: { label: 'Por autorizar', tone: 'warn' },
  codigo: { label: 'Falta el código del cliente', tone: 'info' },
  devuelto: { label: 'Pago devuelto', tone: 'warn' },
  en_duda: { label: 'Pago por revisar', tone: 'warn' },
  solicitado: { label: 'Solicitado a Cloudflare', tone: 'info' },
} satisfies Record<string, { label: string; tone: Tone }>;

export interface PortalSelfService {
  ai: boolean;
  mail: boolean;
  team: boolean;
  hosting: boolean;
  files: boolean;
  domains: boolean;
  transfers: boolean;
  /** Un Skyway anterior no lo da. */
  transfersCom?: boolean;
}

export interface PortalKey {
  id: string;
  name: string;
  prefix: string;
  status: string;
  createdAt: number;
  lastUsedAt: number | null;
}

// ---------- Textos y tonos ----------

export const QUOTE_STATUS_LABEL: Record<QuoteStatus, string> = {
  draft: 'Borrador',
  sent: 'Enviado',
  changes_requested: 'Cambios solicitados',
  accepted: 'Aceptado',
  rejected: 'Rechazado',
  expired: 'Caducado',
  cancelled: 'Cancelado',
};

export const QUOTE_STATUS_TONE: Record<QuoteStatus, Tone> = {
  draft: 'neutral',
  sent: 'info',
  changes_requested: 'warn',
  accepted: 'ok',
  rejected: 'err',
  // Caducado pide decidir: volver a enviarlo o cerrarlo.
  expired: 'warn',
  cancelled: 'neutral',
};

/** El color depende de quién lo lee: lo enviado, para el cliente, está por aprobar. */
export function estadoPresupuesto(status: QuoteStatus, esAdmin: boolean): { label: string; tone: Tone } {
  if (!esAdmin && status === 'sent') return { label: 'Por aprobar', tone: 'warn' };
  if (!esAdmin && status === 'changes_requested') return { label: 'Cambios solicitados', tone: 'info' };
  if (!esAdmin && status === 'expired') return { label: 'Caducado', tone: 'neutral' };
  return { label: QUOTE_STATUS_LABEL[status] ?? status, tone: QUOTE_STATUS_TONE[status] ?? 'neutral' };
}

/** Los mismos estados como filtro de la lista. */
export const QUOTE_STATUS_PLURAL: Record<QuoteStatus, string> = {
  draft: 'Borradores',
  sent: 'Enviados',
  changes_requested: 'Cambios solicitados',
  accepted: 'Aceptados',
  rejected: 'Rechazados',
  expired: 'Caducados',
  cancelled: 'Cancelados',
};

/** Orden de los filtros de la lista: el del recorrido de un presupuesto. */
export const QUOTE_STATUS_ORDER: QuoteStatus[] = ['draft', 'sent', 'changes_requested', 'accepted', 'rejected', 'expired', 'cancelled'];

export const PERIOD_LABEL: Record<QuotePeriod, string> = { once: 'Pago único', monthly: 'Al mes', yearly: 'Al año' };

export const REQUEST_KIND_LABEL: Record<RequestKind, string> = {
  quote: 'Presupuesto',
  change: 'Cambio',
  support: 'Soporte',
  other: 'Otra',
};

export const REQUEST_STATUS_LABEL: Record<RequestStatus, string> = {
  new: 'Nueva',
  in_progress: 'En curso',
  done: 'Resuelta',
  archived: 'Archivada',
};

/** Los mismos estados como filtro de la lista. */
export const REQUEST_STATUS_PLURAL: Record<RequestStatus, string> = { new: 'Nuevas', in_progress: 'En curso', done: 'Resueltas', archived: 'Archivadas' };

export const REQUEST_STATUS_TONE: Record<RequestStatus, Tone> = {
  new: 'warn',
  in_progress: 'info',
  done: 'ok',
  archived: 'neutral',
};

export const REQUEST_CANAL_LABEL: Record<RequestCanal, string> = {
  web: 'Formulario de la web',
  area: 'Área de clientes',
  nubi: 'Nubi',
  whatsapp: 'WhatsApp',
  panel: 'Panel',
};

/** Nombre legible de los campos de `meta` que manda el formulario de la web. */
const META_LABEL: Record<string, string> = {
  servicios: 'Servicios',
  presupuesto: 'Presupuesto orientativo',
  plazo: 'Plazo',
  plan: 'Plan',
  extras: 'Extras',
  web: 'Web actual',
  respuesta: 'Respuesta preferida',
  sector: 'Sector',
  origen: 'Origen del contacto',
  empleados: 'Tamaño de la empresa',
};

export function metaLabel(key: string): string {
  if (META_LABEL[key]) return META_LABEL[key];
  // Claves desconocidas: «tipo_de_web» → «Tipo de web».
  const t = key.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim().toLowerCase();
  return t ? t[0].toUpperCase() + t.slice(1) : key;
}

export function metaValue(v: string | string[]): string {
  return Array.isArray(v) ? v.join(', ') : v;
}

// ---------- Importes ----------

const DINERO = new Map<string, Intl.NumberFormat>();

/** Importe en céntimos con el formato de España («1.234,50 €»). */
export function dinero(cents: number, currency = 'EUR'): string {
  let f = DINERO.get(currency);
  if (!f) {
    try {
      f = new Intl.NumberFormat('es-ES', { style: 'currency', currency, ...MILLARES_SIEMPRE });
    } catch {
      f = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR', ...MILLARES_SIEMPRE });
    }
    DINERO.set(currency, f);
  }
  return f.format(cents / 100);
}

const NUMERO = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 3 });
export function numero(n: number): string {
  return NUMERO.format(n);
}

/**
 * Lee un importe escrito a mano («1.234,56», «1234.56», «12») y lo devuelve en
 * céntimos, o null si no es un número válido. La coma es el decimal de España;
 * un punto seguido de tres cifras se toma como separador de miles.
 */
export function parseEuros(raw: string): number | null {
  const s = raw.trim().replace(/\s|€/g, '');
  if (!s) return null;
  let norm: string;
  if (s.includes(',')) norm = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) norm = s.replace(/\./g, '');
  else norm = s;
  if (!/^\d+(\.\d+)?$/.test(norm)) return null;
  const n = Number(norm);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

/** Céntimos → texto editable («1234,5» → «1234,50»). */
export function eurosTexto(cents: number): string {
  return (cents / 100).toFixed(2).replace('.', ',');
}

/** Cantidad o porcentaje escrito a mano («1,5» o «1.5»). */
export function parseDecimal(raw: string): number | null {
  const s = raw.trim().replace(',', '.');
  if (!s) return null;
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function decimalTexto(n: number): string {
  return String(n).replace('.', ',');
}

// ---------- Fechas ----------

const FECHA = new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'short', year: 'numeric' });
const FECHA_HORA = new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export function fecha(ts: number): string {
  return FECHA.format(new Date(ts));
}

export function fechaHora(ts: number): string {
  return FECHA_HORA.format(new Date(ts));
}

/** «2026-12-18» de un instante, en hora local: el valor de un `<input type="date">`. */
export function fechaInput(ts: number | null): string {
  if (ts == null) return '';
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Fin del día elegido (23:59:59 local): un presupuesto «válido hasta el 31» vale todo el 31. */
export function desdeFechaInput(v: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59).getTime();
}

export const DIA_MS = 24 * 60 * 60 * 1000;

/** Días que faltan hasta `ts` (negativo si ya pasó), redondeando hacia arriba. */
export function diasHasta(ts: number): number {
  return Math.ceil((ts - Date.now()) / DIA_MS);
}

/** Identificador local de una línea nueva (el servidor lo conserva). */
export function idLinea(): string {
  return `l${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** Lo que dice un evento de la línea de tiempo del presupuesto. */
export const QUOTE_EVENT_LABEL: Record<string, string> = {
  created: 'Presupuesto creado',
  updated: 'Presupuesto modificado',
  sent: 'Enviado al cliente',
  resent: 'Reenviado al cliente',
  viewed: 'Visto por el cliente',
  comment: 'El cliente ha solicitado cambios',
  changes_requested: 'El cliente ha solicitado cambios',
  accepted: 'Aceptado',
  rejected: 'Rechazado',
  expired: 'Caducado',
  cancelled: 'Cancelado',
  duplicated: 'Duplicado',
  reminder: 'Recordatorio enviado al cliente',
  reminder_sent: 'Recordatorio enviado al cliente',
  payment_reminder: 'Recordatorio de pago enviado al cliente',
  start_failed: 'Cobro registrado, servicios sin iniciar',
  confirmation_failed: 'Confirmación al cliente sin enviar',
  paid: 'Cobro registrado',
  transfer_notice: 'El cliente notifica que ha realizado la transferencia',
  transfer_notified: 'El cliente notifica que ha realizado la transferencia',
  invoice_created: 'Factura creada',
  deposit_invoice: 'Factura del anticipo creada',
  balance_invoice: 'Factura del resto creada',
  recurring_activated: 'Servicios y cuotas iniciados',
  provision: 'Activación de servicios',
  email_failed: 'No se ha podido enviar el correo',
  emailed: 'Correo enviado al cliente',
  note: 'Nota',
  invoice_issued: 'Factura emitida',
};

export const QUOTE_ACTOR_LABEL: Record<string, string> = {
  admin: 'Administración',
  client: 'Cliente',
  client_link: 'Cliente (enlace)',
  client_portal: 'Cliente (Área de clientes)',
  system: 'Sistema',
  scheduler: 'Sistema',
};

export const ACCEPT_VIA_LABEL: Record<string, string> = {
  client_link: 'Enlace del presupuesto',
  client_portal: 'Área de clientes',
  admin: 'Registrada por la administración',
};
