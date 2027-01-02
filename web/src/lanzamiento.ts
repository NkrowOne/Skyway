/*
 * «Lanzar cliente»: tipos de la API de lanzamiento y aprovisionamiento, y la
 * lógica pura de la pantalla (líneas a partir del catálogo, validación, cuerpo
 * de la petición, textos de «qué activa»).
 *
 * Aquí no se suma ningún importe: los totales los calcula el servidor
 * (`/quotes/preview`), igual que en el editor de presupuestos, para que lo que
 * se ve al lanzar sea exactamente lo que verá el cliente.
 */
import { decimalTexto, desdeFechaInput, dinero, eurosTexto, numero, parseDecimal, parseEuros } from './negocio';
import type { QuoteLine, QuotePeriod, RecurringStart } from './negocio';
import type { Product, ProductCategory } from './types';
import type { Tone } from './utils';

// ---------------------------------------------------------------------------
// Tipos de la API
// ---------------------------------------------------------------------------

/** Lo que activa un producto al contratarse (espejo de `server/src/provision.ts`). */
export type Provision =
  | { kind: 'none' }
  | { kind: 'hosting_plan'; planId: string }
  | { kind: 'resources'; cpuCores?: number; memoryMb?: number; diskMb?: number; projects?: number; services?: number; members?: number }
  | { kind: 'mail'; mailPlanId?: string | null }
  | { kind: 'ai'; budgetCentsMonth?: number | null }
  | { kind: 'web' }
  | { kind: 'tienda' }
  | { kind: 'domain'; extension?: 'es' | 'com' }
  | { kind: 'mailboxes' };

export type ProvisionKind = Provision['kind'];
export type ProvisionRecursos = Extract<Provision, { kind: 'resources' }>;

export const RECURSOS = ['cpuCores', 'memoryMb', 'diskMb', 'projects', 'services', 'members'] as const;
export type Recurso = (typeof RECURSOS)[number];

export interface LaunchPlan {
  id: string;
  name: string;
  priceCents: number;
  currency: string;
  interval: string;
  isDefault: boolean;
}

export interface MailPlan {
  id: string;
  name: string;
  maxMailboxes: number;
  maxDomains: number;
}

export interface LaunchOptions {
  products: Product[];
  plans: LaunchPlan[];
  mail: { configured: boolean; plans: MailPlan[]; error?: string };
  ai: { geminiConfigured: boolean; anthropicConfigured: boolean; openaiConfigured: boolean };
  quoteDefaults: { validDays: number; intro: string; terms: string; recurringStart?: RecurringStart };
  canSendMail: boolean;
  portalUrl: string | null;
}

export interface WorkspaceServices {
  account: { id: string; name: string; status: string; planId: string | null; planName: string | null };
  quota: { cpuCores: number; memoryMb: number; diskMb: number; maxProjects: number; maxServices: number; maxMembers: number };
  usage: { projects: number; services: number; members: number; cpuCores: number; memoryMb: number; diskMb: number };
  /** `serviceGroup`: el servicio al que pertenece la cuota (null = el propio producto). */
  subscriptions: { id: string; name: string; serviceGroup?: string | null; qty: number; unitCents: number; interval: string; status: string }[];
  mrrCents: number;
  currency: string;
  mail: { configured: boolean; clientId: string | null; plan: string | null; mailboxes: number; maxMailboxes: number; domains: number; error?: string };
  ai: { enabled: boolean; budgetCentsMonth: number | null; spendCentsCycle: number; liveKeys: number; maxKeys: number };
  openQuotes: { id: string; number: string; title: string; status: string }[];
  pendingJobs: number;
}

/**
 * Clave de la consulta de `GET /api/workspaces/:id/services`. Una sola para
 * «Lanzar cliente», la ficha de la cuenta y la ficha del presupuesto: así
 * comparten caché y lo que invalida una pantalla se refresca en las otras.
 */
export function serviciosQueryKey(workspaceId: string) {
  return ['workspace-services', workspaceId] as const;
}

export type ProvisionJobStatus = 'pending' | 'done' | 'failed' | 'cancelled';

export interface ProvisionJob {
  id: string;
  workspaceId: string;
  workspaceName: string | null;
  quoteId: string | null;
  quoteNumber: string | null;
  kind: string;
  label: string;
  detail: string;
  status: ProvisionJobStatus;
  attempts: number;
  lastError: string | null;
  result: Record<string, unknown> | null;
  createdAt: number;
  doneAt: number | null;
  nextAttemptAt: number | null;
}

export interface ProvisionPlanItem {
  lineId: string;
  kind: ProvisionKind;
  label: string;
  detail: string;
}

export type LaunchMode = 'draft' | 'send' | 'activate';

export interface LaunchInput {
  workspaceId?: string;
  customer?: { name: string; contactName?: string; email: string; phone?: string; taxId?: string; address?: string; country?: string };
  title?: string;
  notesInternal?: string;
  items: { productId: string; qty: number; unitCents?: number }[];
  extraLines?: { id: string; label: string; qty: number; unitCents: number; taxRate: number; period: QuotePeriod }[];
  discountPct?: number;
  depositPct?: number;
  recurringStart?: RecurringStart;
  validUntil?: number | null;
  mode: LaunchMode;
  acceptedBy?: string;
  note?: string;
}

export interface LaunchResponse {
  quote: { id: string; number: string };
  url: string | null;
  sent: boolean;
  accepted: boolean;
  account: { created: boolean; accessEmailSent: boolean } | null;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Catálogo
// ---------------------------------------------------------------------------

/** Los tipos de producto, con los mismos nombres y en el mismo orden que el panel de Nubimio. */
export const CATEGORIA_LABEL: Record<ProductCategory, string> = {
  web: 'Web',
  correo: 'Correo',
  dominio: 'Dominio',
  ia: 'IA',
  app: 'Aplicación',
  hosting: 'Alojamiento',
  bbdd: 'Base de datos',
  soporte: 'Soporte',
  custom: 'A medida',
};

export const CATEGORIA_ORDEN: ProductCategory[] = ['web', 'correo', 'dominio', 'ia', 'app', 'hosting', 'bbdd', 'soporte', 'custom'];

/** Productos que caben en un lanzamiento: activos, de precio fijo (pago único o cuota). */
export function productosLanzables(products: Product[]): Product[] {
  return products.filter(
    (p) => !p.archived && !!p.active && (p.billing_model === 'flat_one_off' || p.billing_model === 'subscription') && p.interval !== 'metered',
  );
}

export function periodoProducto(p: Pick<Product, 'billing_model' | 'interval'>): QuotePeriod {
  if (p.billing_model !== 'subscription') return 'once';
  return p.interval === 'yearly' ? 'yearly' : 'monthly';
}

/** «120,00 € al mes», «450,00 € pago único». */
export function precioProducto(p: Pick<Product, 'billing_model' | 'interval' | 'price_cents' | 'currency'>): string {
  const per = periodoProducto(p);
  return `${dinero(p.price_cents, p.currency)} ${per === 'monthly' ? 'al mes' : per === 'yearly' ? 'al año' : 'pago único'}`;
}

export function provisionDe(p: Pick<Product, 'provision'>): Provision {
  return p.provision ?? { kind: 'none' };
}

/** Lo que cuenta la cuota cuando no es una por cliente: «buzón». Un «mes» o un «año» son la periodicidad, no una unidad. */
function unidadDeCuota(p: Pick<Product, 'unit'>): string {
  const u = p.unit.trim();
  return /^(mes|año|ud|unidad)?$/i.test(u) ? '' : u;
}

/** Cómo se cobra un producto, en dos o tres palabras: «Pago único», «Cuota anual por buzón», «Por uso». */
export function cobroDe(p: Pick<Product, 'billing_model' | 'interval' | 'unit'>): string {
  if (p.billing_model === 'flat_one_off') return 'Pago único';
  if (p.billing_model === 'metered') return 'Por uso';
  if (p.billing_model === 'tiered') return 'Por tramos';
  const unidad = unidadDeCuota(p);
  return `Cuota ${p.interval === 'yearly' ? 'anual' : 'mensual'}${unidad ? ` por ${unidad}` : ''}`;
}

/** Un servicio del catálogo con todos sus productos: su pago único y sus cuotas. */
export interface ServicioDeCatalogo {
  nombre: string;
  items: Product[];
}

const ORDEN_DE_COBRO = (p: Product) => (p.billing_model === 'flat_one_off' ? 0 : p.billing_model !== 'subscription' ? 3 : p.interval === 'yearly' ? 2 : 1);

/**
 * Los productos por servicio: los que comparten nombre de servicio, juntos, y el
 * resto, cada uno como su propio servicio. Alfabético; dentro, primero el pago
 * único y después las cuotas.
 */
export function agruparPorServicio(products: Product[]): ServicioDeCatalogo[] {
  const porNombre = new Map<string, Product[]>();
  for (const p of products) {
    const nombre = p.service_group || p.name;
    const lista = porNombre.get(nombre);
    if (lista) lista.push(p);
    else porNombre.set(nombre, [p]);
  }
  return [...porNombre]
    .map(([nombre, items]) => ({ nombre, items: items.sort((a, b) => ORDEN_DE_COBRO(a) - ORDEN_DE_COBRO(b) || a.name.localeCompare(b.name, 'es')) }))
    .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));
}

/**
 * El nombre y el precio de un producto junto a los de su servicio: «Solo correo
 * Negocio», «Pago único · 79,00 €». Si dos productos del servicio se cobran
 * igual («Buzón adicional» de 2 y de 5 GB), cada uno lleva su propio nombre.
 */
export function enSuServicio(p: Product, servicio: ServicioDeCatalogo): { nombre: string; precio: string } {
  if (p.billing_model === 'metered') return { nombre: servicio.nombre, precio: `${dinero(p.price_cents, p.currency)} por ${p.unit || 'unidad'}` };
  if (p.billing_model === 'tiered') return { nombre: servicio.nombre, precio: 'Por tramos' };
  const repetido = servicio.items.filter((x) => cobroDe(x) === cobroDe(p)).length > 1;
  if (!p.service_group || repetido) return { nombre: p.name, precio: precioProducto(p) };
  return { nombre: servicio.nombre, precio: `${cobroDe(p)} · ${dinero(p.price_cents, p.currency)}` };
}

/** Por categoría, en el orden de `CATEGORIA_ORDEN`; dentro, por servicio. */
export function agruparPorCategoria(products: Product[]): { cat: ProductCategory; label: string; items: Product[]; servicios: ServicioDeCatalogo[] }[] {
  return CATEGORIA_ORDEN.map((cat) => {
    const items = products.filter((p) => p.category === cat);
    return { cat, label: CATEGORIA_LABEL[cat], items, servicios: agruparPorServicio(items) };
  }).filter((g) => g.items.length > 0);
}

export function hayProductosConActivacion(products: Product[]): boolean {
  return products.some((p) => provisionDe(p).kind !== 'none');
}

// ---------------------------------------------------------------------------
// Textos de «qué activa»
// ---------------------------------------------------------------------------

export interface ContextoTextos {
  plans?: { id: string; name: string }[];
  mailPlans?: { id: string; name: string }[];
  currency?: string;
}

/** 2048 → «2 GB»; 1536 → «1,5 GB»; 500 → «500 MB». */
export function fmtCapacidad(mb: number): string {
  if (mb >= 1024) {
    const gb = Math.round((mb / 1024) * 100) / 100;
    return `${numero(gb)} GB`;
  }
  return `${numero(mb)} MB`;
}

function plural(n: number, uno: string, varios: string): string {
  return `${numero(n)} ${n === 1 ? uno : varios}`;
}

const TEXTO_RECURSO: Record<Recurso, (n: number) => string> = {
  cpuCores: (n) => `${plural(n, 'núcleo', 'núcleos')} de CPU`,
  memoryMb: (n) => `${fmtCapacidad(n)} de memoria`,
  diskMb: (n) => `${fmtCapacidad(n)} de disco`,
  projects: (n) => plural(n, 'proyecto', 'proyectos'),
  services: (n) => plural(n, 'servicio', 'servicios'),
  members: (n) => plural(n, 'usuario', 'usuarios'),
};

/** «a, b y c». */
export function enumerar(partes: string[]): string {
  if (partes.length <= 1) return partes[0] ?? '';
  return `${partes.slice(0, -1).join(', ')} y ${partes[partes.length - 1]}`;
}

/** Recursos de la línea multiplicados por la cantidad (como los suma el servidor). */
export function recursosPorCantidad(p: ProvisionRecursos, qty: number): Partial<Record<Recurso, number>> {
  const out: Partial<Record<Recurso, number>> = {};
  for (const k of RECURSOS) {
    const v = p[k];
    if (typeof v !== 'number' || !(v > 0)) continue;
    out[k] = k === 'cpuCores' ? Math.round(v * qty * 100) / 100 : Math.round(v * qty);
  }
  return out;
}

export function nombrePlanCorreo(id: string, mailPlans: { id: string; name: string }[] | undefined): string {
  return mailPlans?.find((p) => p.id === id)?.name ?? id;
}

/**
 * Qué hace un producto al activarse, en una frase corta. `null` si no activa
 * nada. `qty` multiplica los recursos y el tope de IA, como hace el servidor.
 */
export function textoActiva(p: Provision, qty: number, ctx: ContextoTextos = {}): string | null {
  switch (p.kind) {
    case 'none':
      return null;
    case 'hosting_plan': {
      const plan = ctx.plans?.find((x) => x.id === p.planId);
      return plan ? `Asigna el plan «${plan.name}»` : 'Asigna un plan de hosting que ya no existe';
    }
    case 'resources': {
      const r = recursosPorCantidad(p, qty);
      const partes = RECURSOS.filter((k) => r[k]).map((k) => TEXTO_RECURSO[k](r[k]!));
      return partes.length ? `Añade ${enumerar(partes)}` : null;
    }
    case 'mail':
      return p.mailPlanId ? `Activa el correo (plan «${nombrePlanCorreo(p.mailPlanId, ctx.mailPlans)}»)` : 'Activa el correo (plan por defecto de Mailway)';
    case 'ai': {
      const tope = p.budgetCentsMonth ? Math.round(p.budgetCentsMonth * qty) : 0;
      return tope > 0 ? `Activa la IA con ${dinero(tope, ctx.currency ?? 'EUR')} de tope al mes` : 'Activa la IA';
    }
    case 'web':
      return 'Publica la web propuesta con su dominio y un buzón';
    case 'tienda':
      return 'Monta la tienda online con su dominio y sus buzones';
    case 'domain':
      return `Registra un dominio nuevo${p.extension ? ` .${p.extension}` : ''} a nombre del cliente`;
    case 'mailboxes':
      return qty === 1 ? 'Crea un buzón en el dominio del cliente' : `Crea ${numero(qty)} buzones en el dominio del cliente`;
  }
}

/**
 * Si el producto activa algo que la cuenta ya tiene, lo dice (sin impedirlo):
 * el correo ya activo, el mismo plan, la IA ya encendida.
 */
export function avisoYaTiene(p: Provision, s: WorkspaceServices | null | undefined): string | null {
  if (!s) return null;
  switch (p.kind) {
    case 'hosting_plan':
      if (s.account.planId === p.planId) return 'La cuenta ya tiene este plan.';
      return s.account.planId ? `Sustituye el plan actual${s.account.planName ? ` («${s.account.planName}»)` : ''}.` : null;
    case 'mail':
      return s.mail.clientId ? `La cuenta ya tiene el correo activo${s.mail.plan ? ` (plan «${s.mail.plan}»)` : ''}.` : null;
    case 'ai':
      if (!s.ai.enabled) return null;
      return p.budgetCentsMonth ? 'La IA ya está activa: el importe se suma a su tope mensual.' : 'La IA ya está activa en esta cuenta.';
    default:
      return null;
  }
}

/**
 * El servidor describe el plan de correo por su id («plan pln_2 de Mailway»):
 * se cambia por su nombre cuando se conoce.
 */
export function traducirPlanCorreo(texto: string, mailPlans: { id: string; name: string }[] | undefined): string {
  if (!mailPlans?.length) return texto;
  return texto.replace(/plan (\S+) de Mailway/g, (todo, id: string) => {
    const plan = mailPlans.find((p) => p.id === id);
    return plan ? `plan «${plan.name}» de Mailway` : todo;
  });
}

export const JOB_ESTADO_LABEL: Record<ProvisionJobStatus, string> = {
  pending: 'Pendiente',
  done: 'Hecho',
  failed: 'Fallido',
  cancelled: 'Cancelado',
};

export const JOB_ESTADO_TONE: Record<ProvisionJobStatus, Tone> = {
  pending: 'info',
  done: 'ok',
  failed: 'err',
  cancelled: 'neutral',
};

// ---------------------------------------------------------------------------
// Estado de la pantalla
// ---------------------------------------------------------------------------

/** Producto elegido: cantidad y, si se ha retocado, el precio unitario escrito. */
export interface Eleccion {
  qty: number;
  /** Texto del precio unitario retocado; `null` = el del catálogo. */
  precio: string | null;
}

export interface LineaLibre {
  id: string;
  label: string;
  qty: string;
  precio: string;
  taxRate: string;
  period: QuotePeriod;
}

export interface ClienteNuevo {
  name: string;
  contactName: string;
  email: string;
  phone: string;
  taxId: string;
  address: string;
  country: string;
}

export interface Condiciones {
  title: string;
  discountPct: string;
  depositPct: string;
  /** `YYYY-MM-DD` (valor de un `<input type="date">`). */
  validUntil: string;
  recurringStart: RecurringStart;
  notesInternal: string;
}

export interface EstadoLanzamiento {
  modo: 'nuevo' | 'existente';
  workspaceId: string;
  cliente: ClienteNuevo;
  /** Por id de producto, en el orden en que se eligieron. */
  elecciones: Record<string, Eleccion>;
  libres: LineaLibre[];
  condiciones: Condiciones;
}

export type Errores = Record<string, string>;

export const CANTIDAD_MAX = 999;

export function estadoInicial(validUntil: string, workspaceId = '', recurringStart: RecurringStart = 'on_payment'): EstadoLanzamiento {
  return {
    modo: workspaceId ? 'existente' : 'nuevo',
    workspaceId,
    cliente: { name: '', contactName: '', email: '', phone: '', taxId: '', address: '', country: 'ES' },
    elecciones: {},
    libres: [],
    condiciones: { title: '', discountPct: '0', depositPct: '100', validUntil, recurringStart, notesInternal: '' },
  };
}

/** Pone la cantidad de un producto (0 lo quita). Conserva el precio retocado. */
export function ponerCantidad(elecciones: Record<string, Eleccion>, productId: string, qty: number): Record<string, Eleccion> {
  const n = Math.max(0, Math.min(CANTIDAD_MAX, Math.round(Number.isFinite(qty) ? qty : 0)));
  const next = { ...elecciones };
  if (n === 0) delete next[productId];
  else next[productId] = { qty: n, precio: elecciones[productId]?.precio ?? null };
  return next;
}

export function ponerPrecio(elecciones: Record<string, Eleccion>, productId: string, precio: string | null): Record<string, Eleccion> {
  const actual = elecciones[productId];
  if (!actual) return elecciones;
  return { ...elecciones, [productId]: { ...actual, precio } };
}

export interface LineaCatalogo {
  productId: string;
  product: Product;
  qty: number;
  /** Precio unitario en céntimos; `null` si el precio retocado no se puede leer. */
  unitCents: number | null;
  retocado: boolean;
}

/** Las líneas del catálogo elegidas, en el orden en que se eligieron. */
export function lineasCatalogo(e: EstadoLanzamiento, productos: Product[]): LineaCatalogo[] {
  const out: LineaCatalogo[] = [];
  for (const [productId, el] of Object.entries(e.elecciones)) {
    const product = productos.find((p) => p.id === productId);
    if (!product) continue;
    const retocado = el.precio != null;
    out.push({ productId, product, qty: el.qty, unitCents: retocado ? parseEuros(el.precio!) : product.price_cents, retocado });
  }
  return out;
}

function lineaLibreValida(l: LineaLibre): { qty: number; unitCents: number; taxRate: number } | null {
  const qty = parseDecimal(l.qty);
  const unitCents = parseEuros(l.precio);
  const taxRate = parseDecimal(l.taxRate);
  if (!l.label.trim() || qty == null || qty <= 0 || unitCents == null || taxRate == null || taxRate > 100) return null;
  return { qty: Math.round(qty * 1000) / 1000, unitCents, taxRate };
}

/**
 * Líneas para pedir los totales al servidor (`/quotes/preview`). Las del
 * catálogo van con su producto y sin IVA: el servidor toma el del producto,
 * igual que al crear el presupuesto. Lo que todavía no se puede leer se omite.
 */
export type LineaTotales = Omit<QuoteLine, 'taxRate'> & { taxRate?: number };

export function lineasParaTotales(e: EstadoLanzamiento, productos: Product[]): LineaTotales[] {
  const out: LineaTotales[] = [];
  lineasCatalogo(e, productos).forEach((l, i) => {
    if (l.unitCents == null) return;
    out.push({
      id: `c${i}`,
      label: l.product.name,
      qty: l.qty,
      unitCents: l.unitCents,
      period: periodoProducto(l.product),
      productId: l.productId,
    });
  });
  for (const l of e.libres) {
    const v = lineaLibreValida(l);
    if (!v) continue;
    out.push({ id: l.id, label: l.label.trim(), qty: v.qty, unitCents: v.unitCents, taxRate: v.taxRate, period: l.period });
  }
  return out;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Validación en el navegador: lo que el servidor rechazaría igual, dicho antes y en su campo. */
export function validarLanzamiento(e: EstadoLanzamiento, productos: Product[], hoy: number = Date.now()): Errores {
  const err: Errores = {};
  if (e.modo === 'nuevo') {
    if (!e.cliente.name.trim()) err['customer.name'] = 'Escribe el nombre o la razón social.';
    if (!e.cliente.email.trim()) err['customer.email'] = 'El correo electrónico es obligatorio.';
    else if (!EMAIL_RE.test(e.cliente.email.trim())) err['customer.email'] = 'El correo electrónico no es válido.';
  } else if (!e.workspaceId) {
    err.workspaceId = 'Elige la cuenta del cliente.';
  }
  const catalogo = lineasCatalogo(e, productos);
  for (const l of catalogo) {
    if (l.unitCents == null) err[`item.${l.productId}`] = 'Precio no válido.';
  }
  e.libres.forEach((l) => {
    if (!l.label.trim()) err[`libre.${l.id}.label`] = 'Escribe el concepto.';
    const qty = parseDecimal(l.qty);
    if (qty == null || qty <= 0) err[`libre.${l.id}.qty`] = 'Mayor que 0.';
    if (parseEuros(l.precio) == null) err[`libre.${l.id}.precio`] = 'Importe no válido.';
    const t = parseDecimal(l.taxRate);
    if (t == null || t > 100) err[`libre.${l.id}.taxRate`] = 'Entre 0 y 100.';
  });
  if (catalogo.length + e.libres.length === 0) err.items = 'Elige al menos un producto o añade una línea libre.';
  const c = e.condiciones;
  if (c.title.trim().length > 160) err.title = 'Máximo 160 caracteres.';
  const disc = parseDecimal(c.discountPct || '0');
  if (disc == null || disc > 100) err.discountPct = 'Entre 0 y 100.';
  const dep = parseDecimal(c.depositPct || '100');
  if (dep == null || dep > 100) err.depositPct = 'Entre 0 y 100.';
  if (c.validUntil) {
    const v = desdeFechaInput(c.validUntil);
    if (v == null) err.validUntil = 'Fecha no válida.';
    else if (v < hoy) err.validUntil = 'La fecha ya ha pasado.';
  }
  return err;
}

/** Cuerpo de `POST /api/launch`. Llamar solo con el estado ya validado. */
export function cuerpoLanzamiento(
  e: EstadoLanzamiento,
  productos: Product[],
  mode: LaunchMode,
  aceptacion?: { acceptedBy?: string; note?: string },
): LaunchInput {
  const body: LaunchInput = { mode, items: [] };
  if (e.modo === 'existente') body.workspaceId = e.workspaceId;
  else {
    const c = e.cliente;
    const opt = (v: string) => (v.trim() ? v.trim() : undefined);
    body.customer = {
      name: c.name.trim(),
      email: c.email.trim(),
      contactName: opt(c.contactName),
      phone: opt(c.phone),
      taxId: opt(c.taxId),
      address: opt(c.address),
      country: c.country || undefined,
    };
  }
  body.items = lineasCatalogo(e, productos).map((l) => ({
    productId: l.productId,
    qty: l.qty,
    // Solo si se ha retocado: si no, manda el precio del catálogo.
    ...(l.retocado && l.unitCents != null && l.unitCents !== l.product.price_cents ? { unitCents: l.unitCents } : {}),
  }));
  const libres = e.libres.map((l) => ({ l, v: lineaLibreValida(l) })).filter((x) => x.v);
  if (libres.length) {
    body.extraLines = libres.map(({ l, v }) => ({ id: l.id, label: l.label.trim(), qty: v!.qty, unitCents: v!.unitCents, taxRate: v!.taxRate, period: l.period }));
  }
  const c = e.condiciones;
  if (c.title.trim()) body.title = c.title.trim();
  if (c.notesInternal.trim()) body.notesInternal = c.notesInternal.trim();
  body.discountPct = parseDecimal(c.discountPct || '0') ?? 0;
  body.depositPct = parseDecimal(c.depositPct || '100') ?? 100;
  body.recurringStart = c.recurringStart;
  body.validUntil = c.validUntil ? desdeFechaInput(c.validUntil) : null;
  if (mode === 'activate') {
    if (aceptacion?.acceptedBy?.trim()) body.acceptedBy = aceptacion.acceptedBy.trim();
    if (aceptacion?.note?.trim()) body.note = aceptacion.note.trim();
  }
  return body;
}

/**
 * Lleva los errores por campo del servidor a las claves de la pantalla:
 * `items.N.*` al producto N elegido, `extraLines.N.*` a la línea libre N.
 */
export function erroresDelServidor(errors: Record<string, string>, e: EstadoLanzamiento, productos: Product[]): Errores {
  const out: Errores = {};
  const catalogo = lineasCatalogo(e, productos);
  const libres = e.libres.filter((l) => lineaLibreValida(l));
  for (const [k, v] of Object.entries(errors)) {
    let m = /^items\.(\d+)(?:\.|$)/.exec(k);
    if (m) {
      const l = catalogo[Number(m[1])];
      out[l ? `item.${l.productId}` : 'items'] = v;
      continue;
    }
    m = /^extraLines\.(\d+)\.?(\w*)/.exec(k);
    if (m) {
      const l = libres[Number(m[1])];
      const campo = m[2] === 'unitCents' ? 'precio' : m[2] || 'label';
      out[l ? `libre.${l.id}.${campo}` : 'items'] = v;
      continue;
    }
    out[k] = v;
  }
  return out;
}

export interface Activacion {
  productId: string;
  nombre: string;
  texto: string;
  aviso: string | null;
}

/** Lo que se activará con lo elegido (solo los productos que activan algo). */
export function planDeActivacion(e: EstadoLanzamiento, productos: Product[], ctx: ContextoTextos, servicios?: WorkspaceServices | null): Activacion[] {
  const out: Activacion[] = [];
  for (const l of lineasCatalogo(e, productos)) {
    const p = provisionDe(l.product);
    const texto = textoActiva(p, l.qty, ctx);
    if (!texto) continue;
    out.push({ productId: l.productId, nombre: l.product.name, texto, aviso: e.modo === 'existente' ? avisoYaTiene(p, servicios) : null });
  }
  return out;
}

/** Resumen de una línea de las condiciones, para cuando están plegadas. */
export function resumenCondiciones(c: Condiciones, modo: EstadoLanzamiento['modo']): string {
  const partes: string[] = [c.title.trim() || (modo === 'existente' ? 'Ampliación de servicios' : 'Alta de servicios')];
  const disc = parseDecimal(c.discountPct || '0');
  if (disc) partes.push(`${numero(disc)} % de descuento`);
  const dep = parseDecimal(c.depositPct || '100');
  if (dep != null && dep < 100) partes.push(`anticipo del ${numero(dep)} %`);
  partes.push(c.recurringStart === 'on_accept' ? 'servicios al aceptar' : c.recurringStart === 'on_payment' ? 'servicios al cobrar' : 'servicios cuando los actives');
  return partes.join(' · ');
}

// ---------------------------------------------------------------------------
// Solicitudes de ampliación
// ---------------------------------------------------------------------------

export interface ProductoPedido {
  productId: string;
  name: string;
  qty: number;
}

/**
 * Productos que pide una solicitud de ampliación (`meta.items`): una lista de
 * JSON `{"productId","name","qty"}`, o un único texto con la lista entera
 * (mismo criterio que `requestItems` del servidor). Lo que no se entiende se ignora.
 */
export function productosDeSolicitud(meta: Record<string, string | string[]> | null | undefined): ProductoPedido[] {
  const raw = meta?.items;
  const leer = (t: string): unknown => {
    try {
      return JSON.parse(t);
    } catch {
      return null;
    }
  };
  let lista: unknown[] = [];
  if (Array.isArray(raw)) lista = raw.map(leer);
  else if (typeof raw === 'string') {
    const v = leer(raw);
    lista = Array.isArray(v) ? v : [];
  }
  const out: ProductoPedido[] = [];
  for (const x of lista) {
    if (!x || typeof x !== 'object') continue;
    const o = x as Record<string, unknown>;
    const productId = typeof o.productId === 'string' ? o.productId.trim() : '';
    const qty = typeof o.qty === 'number' ? o.qty : Number(o.qty);
    if (!productId || !Number.isFinite(qty) || qty <= 0) continue;
    out.push({ productId, name: typeof o.name === 'string' && o.name.trim() ? o.name.trim() : productId, qty });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Catálogo: bloque «Al contratarlo»
// ---------------------------------------------------------------------------

/** Lo que se escribe en el formulario del producto (texto mientras se edita). */
export interface BorradorProvision {
  kind: ProvisionKind;
  planId: string;
  cpuCores: string;
  /** En GB: es como se piensa la memoria y el disco al venderlos. */
  memoryGb: string;
  diskGb: string;
  projects: string;
  services: string;
  members: string;
  /** '' = el plan por defecto de Mailway. */
  mailPlanId: string;
  /** Tope mensual de IA en euros; '' = sin tope. */
  aiBudget: string;
  /** Terminación del dominio nuevo; vacía = la que elija el cliente. */
  extension: '' | 'es' | 'com';
}

export const PROVISION_KIND_LABEL: Record<ProvisionKind, string> = {
  none: 'No activa servicios',
  hosting_plan: 'Asigna un plan de hosting',
  resources: 'Amplía recursos',
  mail: 'Activa el correo',
  ai: 'Activa la IA',
  web: 'Web con dominio y buzón',
  tienda: 'Tienda online con dominio y buzones',
  domain: 'Dominio nuevo',
  mailboxes: 'Buzones de correo',
};

const sinCeros = (n: number) => decimalTexto(Math.round(n * 1000) / 1000);

export function borradorProvision(p: Provision | undefined): BorradorProvision {
  const b: BorradorProvision = { kind: p?.kind ?? 'none', planId: '', cpuCores: '', memoryGb: '', diskGb: '', projects: '', services: '', members: '', mailPlanId: '', aiBudget: '', extension: '' };
  if (!p) return b;
  if (p.kind === 'hosting_plan') b.planId = p.planId;
  if (p.kind === 'resources') {
    if (p.cpuCores) b.cpuCores = sinCeros(p.cpuCores);
    if (p.memoryMb) b.memoryGb = sinCeros(p.memoryMb / 1024);
    if (p.diskMb) b.diskGb = sinCeros(p.diskMb / 1024);
    if (p.projects) b.projects = String(p.projects);
    if (p.services) b.services = String(p.services);
    if (p.members) b.members = String(p.members);
  }
  if (p.kind === 'mail') b.mailPlanId = p.mailPlanId ?? '';
  if (p.kind === 'domain') b.extension = p.extension ?? '';
  if (p.kind === 'ai' && p.budgetCentsMonth != null) b.aiBudget = eurosTexto(p.budgetCentsMonth);
  return b;
}

/**
 * Del formulario a `provision`, con el error de su campo si algo no vale
 * (las mismas reglas que valida el servidor).
 */
export function provisionDeBorrador(b: BorradorProvision): { provision: Provision | null; errores: Errores } {
  const errores: Errores = {};
  switch (b.kind) {
    case 'none':
      return { provision: { kind: 'none' }, errores };
    case 'hosting_plan':
      if (!b.planId) errores.planId = 'Elige el plan.';
      return { provision: b.planId ? { kind: 'hosting_plan', planId: b.planId } : null, errores };
    case 'resources': {
      const out: ProvisionRecursos = { kind: 'resources' };
      const leer = (k: keyof BorradorProvision, entero: boolean, max: number): number | undefined => {
        const raw = (b[k] as string).trim();
        if (!raw) return undefined;
        const n = parseDecimal(raw);
        if (n == null || n <= 0 || n > max) {
          errores[k] = `Entre 0 y ${numero(max)}.`;
          return undefined;
        }
        if (entero && !Number.isInteger(n)) {
          errores[k] = 'Un número entero.';
          return undefined;
        }
        return n;
      };
      const cpu = leer('cpuCores', false, 512);
      if (cpu != null) out.cpuCores = Math.round(cpu * 100) / 100;
      const mem = leer('memoryGb', false, 4096);
      if (mem != null) out.memoryMb = Math.round(mem * 1024);
      const disk = leer('diskGb', false, 97_656);
      if (disk != null) out.diskMb = Math.round(disk * 1024);
      const projects = leer('projects', true, 10_000);
      if (projects != null) out.projects = projects;
      const services = leer('services', true, 10_000);
      if (services != null) out.services = services;
      const members = leer('members', true, 10_000);
      if (members != null) out.members = members;
      if (Object.keys(errores).length > 0) return { provision: null, errores };
      if (!RECURSOS.some((k) => (out[k] ?? 0) > 0)) {
        errores.resources = 'Indica al menos un recurso que ampliar.';
        return { provision: null, errores };
      }
      return { provision: out, errores };
    }
    case 'mail':
      return { provision: { kind: 'mail', mailPlanId: b.mailPlanId || null }, errores };
    case 'ai': {
      if (!b.aiBudget.trim()) return { provision: { kind: 'ai', budgetCentsMonth: null }, errores };
      const c = parseEuros(b.aiBudget);
      if (c == null || c > 10_000_000) {
        errores.aiBudget = 'Importe no válido.';
        return { provision: null, errores };
      }
      return { provision: { kind: 'ai', budgetCentsMonth: c }, errores };
    }
    case 'web':
      return { provision: { kind: 'web' }, errores };
    case 'tienda':
      return { provision: { kind: 'tienda' }, errores };
    case 'domain':
      return { provision: { kind: 'domain', ...(b.extension ? { extension: b.extension } : {}) }, errores };
    case 'mailboxes':
      return { provision: { kind: 'mailboxes' }, errores };
  }
}
