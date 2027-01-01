/**
 * Aprovisionamiento: lo que activa en la cuenta del cliente cada producto del
 * catálogo cuando se inicia el servicio de un presupuesto aceptado.
 *
 * Reglas que sostienen el diseño:
 * - Todo cambio de servicio pasa por un presupuesto: es el rastro de
 *   facturación. Cada línea con `provision` deja UN trabajo en `provision_jobs`
 *   (clave única presupuesto + línea), encolado en la misma transacción que
 *   inicia las cuotas (`activateRecurringTx`): o nace todo o no nace nada.
 * - Los trabajos locales (plan, recursos, IA) se ejecutan nada más confirmar,
 *   cada uno en su propia transacción junto con la marca de «hecho»: ejecutarlo
 *   dos veces no suma dos veces. El de correo habla con Mailway y se reintenta
 *   con espera creciente; si se agota, queda `failed` y se avisa.
 * - Todas las ejecuciones van en fila (`cadena`): la tarea periódica, el
 *   arranque tras aceptar y el reintento manual nunca se pisan.
 * - Este módulo no importa `quotes.ts` (que sí lo importa a él): los eventos del
 *   presupuesto se escriben aquí con el mismo SQL.
 */
import { z } from 'zod';
import { auditSystem } from './audit';
import { brandName, canSendMail, notifyAdmin, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { getBillingProfile } from './company';
import { asegurarClienteCorreo } from './buzonescontratados';
import { programarBuzonesContratados } from './cuentacorreo';
import { siActivo } from './esperavigia';
import { DocumentoLegalId, cuentaConContrato } from './legal';
import { skywayPublicUrl } from './sso';
import {
  alertaAbierta,
  getPlan,
  getProduct,
  getWorkspace,
  listWorkspaceUsers,
  negocioAll,
  negocioGet,
  negocioRun,
  recordPlanChange,
  resolveAlertsByDedupe,
  transaction,
  trasGuardar,
  updateWorkspace,
  updateWorkspaceAi,
} from './db';
import { MailwayError, mailwayConfigured } from './mailway';
import { workspaceClientName } from './mailwaycuentas';
import { EffectiveQuota, effectiveQuota, productosDeExceso, workspacePlan } from './quota';
import { planNoCabe, suscribirExcesoDelPlan } from './tope';
import { PlanRow, ProductRow } from './types';
import { MILLARES_SIEMPRE, id as newId, safeParse } from './util';

// ---------------------------------------------------------------------------
// Tipos y validación
// ---------------------------------------------------------------------------

export const EXTENSIONES_DOMINIO = ['es', 'com'] as const;
export type ExtensionDominio = (typeof EXTENSIONES_DOMINIO)[number];

export type Provision =
  | { kind: 'none' }
  | { kind: 'hosting_plan'; planId: string }
  | { kind: 'resources'; cpuCores?: number; memoryMb?: number; diskMb?: number; projects?: number; services?: number; members?: number }
  | { kind: 'mail'; mailPlanId?: string | null }
  | { kind: 'ai'; budgetCentsMonth?: number | null }
  // Alta automática de la web (`altaweb.ts`): la maqueta pasa a ser la web del cliente,
  // con su dominio y un buzón. `domain`: el dominio lo compra Nubimio (o un sobrecoste). Con
  // `extension`, el precio pagado es el de esa terminación y solo se ofrecen nombres con ella.
  | { kind: 'web' }
  // Tienda online con dominio y buzones, montada desde la plantilla (`altatienda.ts`).
  | { kind: 'tienda' }
  | { kind: 'domain'; extension?: ExtensionDominio }
  // Buzones contratados (la cantidad de la línea): sin web en el presupuesto, el
  // alta es de «Solo correo» en el dominio que ya tiene el cliente.
  | { kind: 'mailboxes' };

export type ProvisionKind = Provision['kind'];

export const PROVISION_NONE: Provision = { kind: 'none' };

const RESOURCE_KEYS = ['cpuCores', 'memoryMb', 'diskMb', 'projects', 'services', 'members'] as const;
type ResourceKey = (typeof RESOURCE_KEYS)[number];
type Resources = Extract<Provision, { kind: 'resources' }>;

const entero = (max: number) => z.number().int('Debe ser un número entero.').positive('Debe ser mayor que cero.').max(max);

/** Forma de `provision` (sin comprobar referencias: eso es `provisionRefError`). */
export const provisionSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('none') }).strict(),
    z.object({ kind: z.literal('hosting_plan'), planId: z.string().trim().min(1, 'Elige un plan.').max(60) }).strict(),
    z
      .object({
        kind: z.literal('resources'),
        cpuCores: z
          .number()
          .positive('Debe ser mayor que cero.')
          .max(512)
          .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, 'Admite 2 decimales como máximo.')
          .optional(),
        memoryMb: entero(4_194_304).optional(),
        diskMb: entero(100_000_000).optional(),
        projects: entero(10_000).optional(),
        services: entero(10_000).optional(),
        members: entero(10_000).optional(),
      })
      .strict(),
    z.object({ kind: z.literal('mail'), mailPlanId: z.string().trim().min(1).max(60).nullable().optional() }).strict(),
    z.object({ kind: z.literal('ai'), budgetCentsMonth: z.number().int().min(0).max(10_000_000).nullable().optional() }).strict(),
    z.object({ kind: z.literal('web') }).strict(),
    z.object({ kind: z.literal('tienda') }).strict(),
    z.object({ kind: z.literal('domain'), extension: z.enum(EXTENSIONES_DOMINIO).optional() }).strict(),
    z.object({ kind: z.literal('mailboxes') }).strict(),
  ])
  .superRefine((p, ctx) => {
    if (p.kind === 'resources' && !RESOURCE_KEYS.some((k) => typeof p[k] === 'number' && p[k]! > 0)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Indica al menos un recurso que ampliar.', path: ['kind'] });
    }
  });

/** `provision` guardada en el catálogo o en una línea; si no es válida, `none` (nunca lanza). */
export function parseProvision(raw: unknown): Provision {
  const value = typeof raw === 'string' ? safeParse<unknown>(raw, null) : raw;
  const r = provisionSchema.safeParse(value);
  return r.success ? (r.data as Provision) : PROVISION_NONE;
}

/** Comprueba lo que la forma no puede: el plan de alojamiento existe y no está archivado. */
export function provisionRefError(p: Provision): string | null {
  if (p.kind === 'hosting_plan') {
    const plan = getPlan(p.planId);
    if (!plan) return 'El plan de alojamiento no existe.';
    if (plan.archived) return 'El plan de alojamiento está archivado.';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Textos («qué se activará»)
// ---------------------------------------------------------------------------

function fmtNum(n: number): string {
  return new Intl.NumberFormat('es-ES', { maximumFractionDigits: 2 }).format(n);
}

function fmtEur(cents: number): string {
  const currency = getBillingProfile().currency || 'EUR';
  return new Intl.NumberFormat('es-ES', { style: 'currency', currency, ...MILLARES_SIEMPRE }).format(cents / 100);
}

/** Los recursos de la línea multiplicados por la cantidad (redondeados como los guarda la cuenta). */
export function scaledResources(p: Resources, qty: number): Partial<Record<ResourceKey, number>> {
  const out: Partial<Record<ResourceKey, number>> = {};
  for (const k of RESOURCE_KEYS) {
    const v = p[k];
    if (typeof v !== 'number' || !(v > 0)) continue;
    out[k] = k === 'cpuCores' ? Math.round(v * qty * 100) / 100 : Math.round(v * qty);
  }
  return out;
}

const RESOURCE_TEXT: Record<ResourceKey, (n: number) => string> = {
  cpuCores: (n) => `+${fmtNum(n)} ${n === 1 ? 'núcleo' : 'núcleos'} de CPU`,
  memoryMb: (n) => `+${fmtNum(n)} MB de memoria`,
  diskMb: (n) => `+${fmtNum(n)} MB de disco`,
  projects: (n) => `+${fmtNum(n)} ${n === 1 ? 'proyecto' : 'proyectos'}`,
  services: (n) => `+${fmtNum(n)} ${n === 1 ? 'servicio' : 'servicios'}`,
  members: (n) => `+${fmtNum(n)} ${n === 1 ? 'usuario' : 'usuarios'}`,
};

/** Precio de un producto por uso, para la condición del plan («0,05 € por núcleo·h»). */
function precioDeExceso(productId: string): string | null {
  const prod = getProduct(productId);
  if (!prod || prod.archived) return null;
  const queMide = prod.meter === 'cpu_core_hour_overage' ? 'CPU' : prod.meter === 'mem_gb_hour_overage' ? 'RAM' : null;
  if (!queMide) return null;
  const moneda = new Intl.NumberFormat('es-ES', { style: 'currency', currency: prod.currency || 'EUR', maximumFractionDigits: 4, ...MILLARES_SIEMPRE }).format(prod.price_cents / 100);
  // Por tramos no hay un precio único que citar: se remite a la tarifa.
  if (prod.billing_model === 'tiered') return `${queMide}: según la tarifa por tramos de «${prod.name}»`;
  const unidad = prod.unit || (queMide === 'CPU' ? 'núcleo·h' : 'GB·h');
  return `${queMide}: ${moneda} por ${prod.unit_size > 1 ? `${fmtNum(prod.unit_size)} ` : ''}${unidad}`;
}

/**
 * Condición de consumo de un plan de alojamiento, en claro y para el cliente:
 * cerrado (no consume más de lo contratado) o ampliable (el uso por encima se
 * factura, con el precio del catálogo). Va en la línea del presupuesto.
 */
export function condicionDelPlan(plan: PlanRow): string {
  const cuota = `${fmtNum(plan.cpu_cores)} ${plan.cpu_cores === 1 ? 'núcleo' : 'núcleos'} de CPU y ${fmtNum(plan.memory_mb)} MB de RAM`;
  if (plan.consumption_mode !== 'ampliable') {
    return `Consumo cerrado: el servicio no consume más de lo contratado (${cuota}) y no se factura uso.`;
  }
  const techoCpu = plan.cpu_ceiling ?? plan.cpu_cores;
  const techoMem = plan.memory_ceiling_mb ?? plan.memory_mb;
  const precios = productosDeExceso(plan).map(precioDeExceso).filter((x): x is string => !!x);
  if (precios.length === 0 || (techoCpu <= plan.cpu_cores && techoMem <= plan.memory_mb)) {
    return `Consumo cerrado: el servicio no consume más de lo contratado (${cuota}) y no se factura uso.`;
  }
  return `Consumo ampliable: incluye ${cuota}; puede llegar a ${fmtNum(techoCpu)} ${techoCpu === 1 ? 'núcleo' : 'núcleos'} y ${fmtNum(techoMem)} MB, y el uso por encima de lo incluido se factura (${precios.join('; ')}; impuestos no incluidos).`;
}

const KIND_LABEL: Record<ProvisionKind, string> = {
  none: 'Sin activación',
  hosting_plan: 'Plan de alojamiento',
  resources: 'Ampliación de recursos',
  mail: 'Correo profesional',
  ai: 'Inteligencia artificial',
  web: 'Web con dominio y buzón',
  tienda: 'Tienda online con dominio y buzones',
  domain: 'Dominio nuevo',
  mailboxes: 'Buzones de correo',
};

/** Qué hará una línea, en texto listo para el panel. */
export function describeProvision(p: Provision, qty: number): { label: string; detail: string } {
  const label = KIND_LABEL[p.kind];
  switch (p.kind) {
    case 'none':
      return { label, detail: '' };
    case 'hosting_plan': {
      const plan = getPlan(p.planId);
      return { label, detail: plan ? `Asigna el plan «${plan.name}» a la cuenta. ${condicionDelPlan(plan)}` : 'Asigna un plan que ya no existe.' };
    }
    case 'resources': {
      const r = scaledResources(p, qty);
      return { label, detail: `Amplía la cuota: ${RESOURCE_KEYS.filter((k) => r[k]).map((k) => RESOURCE_TEXT[k](r[k]!)).join(', ')}.` };
    }
    case 'mail':
      return { label, detail: p.mailPlanId ? `Activa el correo con el plan ${p.mailPlanId} de Mailway.` : 'Activa el correo con el plan por defecto de Mailway.' };
    case 'ai': {
      const extra = p.budgetCentsMonth ? Math.round(p.budgetCentsMonth * qty) : 0;
      return { label, detail: extra > 0 ? `Activa la IA y suma ${fmtEur(extra)} al tope mensual de la cuenta.` : 'Activa la IA en la cuenta.' };
    }
    case 'web':
      return { label, detail: 'Publica la maqueta del presupuesto como web del cliente en su dominio y crea su buzón (alta automática).' };
    case 'tienda':
      return { label, detail: 'Monta la tienda en el dominio del cliente, crea sus buzones y le envía el acceso (alta automática).' };
    case 'domain':
      return { label, detail: `Nubimio compra el dominio${p.extension ? ` .${p.extension}` : ''} que elija el cliente entre los propuestos, a su nombre.` };
    case 'mailboxes':
      return { label, detail: `Solicita al cliente su dominio y sus direcciones y crea ${qty === 1 ? 'el buzón' : `los ${fmtNum(qty)} buzones`} (alta automática).` };
  }
}

/**
 * El producto activo que registra un dominio con esa terminación: el suyo o, si
 * no lo hay, el que vale para cualquiera. Sin terminación, solo este último.
 */
export function productoDominio(productos: readonly ProductRow[], extension: ExtensionDominio | null): ProductRow | null {
  let general: ProductRow | null = null;
  for (const producto of productos) {
    const p = parseProvision(producto.provision);
    // Con la primera cuota aplazada, el dominio se compraría sin haberlo cobrado.
    if (p.kind !== 'domain' || !producto.active || (producto.first_charge_months ?? 0) > 0) continue;
    if (extension && p.extension === extension) return producto;
    if (!p.extension) general ??= producto;
  }
  return general;
}

/** Cada cuánto se cobra un dominio: con el producto anual, su renovación va en la misma línea. */
export function periodoDominio(p: Pick<ProductRow, 'interval'>): 'once' | 'yearly' {
  return p.interval === 'yearly' ? 'yearly' : 'once';
}

/** Lo que cuesta registrar un dominio nuevo con cada terminación que se vende por separado, y si es cada año. */
export function preciosDominio(productos: readonly ProductRow[]): { extension: ExtensionDominio; priceCents: number; anual: boolean }[] {
  return EXTENSIONES_DOMINIO.flatMap((extension) => {
    const p = productoDominio(productos, extension);
    return p && (parseProvision(p.provision) as { extension?: string }).extension === extension ? [{ extension, priceCents: p.price_cents, anual: periodoDominio(p) === 'yearly' }] : [];
  });
}

// ---------------------------------------------------------------------------
// Trabajos
// ---------------------------------------------------------------------------

export type ProvisionJobStatus = 'pending' | 'done' | 'failed' | 'cancelled';

export interface ProvisionJobRow {
  id: string;
  workspace_id: string;
  quote_id: string | null;
  line_id: string | null;
  kind: string;
  payload: string;
  status: ProvisionJobStatus;
  attempts: number;
  last_error: string | null;
  result: string | null;
  created_at: number;
  updated_at: number;
  done_at: number | null;
  next_attempt_at: number | null;
}

interface JobPayload {
  provision: Provision;
  qty: number;
  label: string;
}

/** Línea de presupuesto tal como la necesita el encolado (subconjunto de `QuoteLine`). */
export interface ProvisionLine {
  id: string;
  label: string;
  qty: number;
  provision?: Provision;
}

/** Intentos del trabajo de correo antes de darlo por fallido. */
export const MAIL_MAX_ATTEMPTS = 8;
/** Espera tras cada intento fallido (1 min, 5, 15, 60 y después 6 h). */
const MAIL_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 3_600_000, 6 * 3_600_000, 6 * 3_600_000];
/** Cada cuánto pasa la tarea periódica (`scheduler.ts`): una espera más corta necesita su propio aviso. */
const CICLO_MS = 10 * 60_000;
/** Orden de ejecución: el plan antes que los recursos (que se suman a la cuota del plan). */
const KIND_ORDER: Record<string, number> = { hosting_plan: 0, resources: 1, ai: 2, mail: 3, web: 4, tienda: 4, domain: 5, mailboxes: 6 };

const LOCAL_KINDS = new Set(['hosting_plan', 'resources', 'ai']);
/** Los que pone en marcha el alta automática (`altaweb.ts`). */
export const KINDS_DEL_ALTA = new Set(['web', 'tienda', 'domain', 'mailboxes']);

function payloadOf(job: ProvisionJobRow): JobPayload {
  const raw = safeParse<Partial<JobPayload>>(job.payload, {});
  return {
    provision: parseProvision(raw.provision),
    qty: typeof raw.qty === 'number' && raw.qty > 0 ? raw.qty : 1,
    label: typeof raw.label === 'string' ? raw.label : KIND_LABEL[job.kind as ProvisionKind] ?? job.kind,
  };
}

export function getProvisionJob(jobId: string): ProvisionJobRow | null {
  return negocioGet<ProvisionJobRow>('SELECT * FROM provision_jobs WHERE id = ?', jobId) ?? null;
}

function quoteEvent(quoteId: string | null, message: string): void {
  if (!quoteId) return;
  try {
    negocioRun(
      'INSERT INTO quote_events (id, quote_id, ts, type, actor, message, version) VALUES (?, ?, ?, ?, ?, ?, NULL)',
      newId('qev'),
      quoteId,
      Date.now(),
      'provision',
      'sistema',
      message.slice(0, 2000),
    );
  } catch {
    /* el registro nunca rompe el trabajo */
  }
}

/**
 * Encola los trabajos de las líneas con `provision`. Debe llamarse DENTRO de la
 * transacción que inicia el servicio. Idempotente por (presupuesto, línea).
 * Devuelve cuántos trabajos nuevos ha creado.
 */
export function enqueueProvisionJobsTx(quoteId: string, workspaceId: string, lines: ProvisionLine[]): number {
  const t = Date.now();
  let n = 0;
  for (const l of lines) {
    const p = l.provision ? parseProvision(l.provision) : PROVISION_NONE;
    if (p.kind === 'none') continue;
    const payload: JobPayload = { provision: p, qty: l.qty, label: l.label.slice(0, 160) };
    n += negocioRun(
      `INSERT OR IGNORE INTO provision_jobs (id, workspace_id, quote_id, line_id, kind, payload, status, attempts, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
      newId('prv'),
      workspaceId,
      quoteId,
      l.id,
      p.kind,
      JSON.stringify(payload),
      t,
      t,
    );
  }
  return n;
}

/** Líneas que aprovisionan algo (las que encolan un trabajo). */
export function provisioningLines<L extends ProvisionLine>(lines: L[]): L[] {
  return lines.filter((l) => l.provision && parseProvision(l.provision).kind !== 'none');
}

// ---------- ejecución local ----------

interface LocalOutcome {
  result: Record<string, unknown>;
  summary: string;
}

class ProvisionFailure extends Error {
  retry: boolean;
  constructor(message: string, retry: boolean) {
    super(message);
    this.retry = retry;
  }
}

const QUOTA_FIELD: Record<ResourceKey, { col: string; quota: keyof EffectiveQuota }> = {
  cpuCores: { col: 'cpu_cores', quota: 'cpuCores' },
  memoryMb: { col: 'memory_mb', quota: 'memoryMb' },
  diskMb: { col: 'disk_mb', quota: 'diskMb' },
  projects: { col: 'max_projects', quota: 'maxProjects' },
  services: { col: 'max_services', quota: 'maxServices' },
  members: { col: 'max_members', quota: 'maxMembers' },
};

const QUOTA_TEXT: Record<string, string> = {
  cpuCores: 'CPU (núcleos)',
  memoryMb: 'memoria (MB)',
  diskMb: 'disco (MB)',
  maxProjects: 'proyectos',
  maxServices: 'servicios',
  maxMembers: 'usuarios',
};

function applyLocal(job: ProvisionJobRow, pl: JobPayload): LocalOutcome {
  const ws = getWorkspace(job.workspace_id);
  if (!ws) throw new ProvisionFailure('La cuenta ya no existe.', false);
  const p = pl.provision;
  const ahora = Date.now();
  if (p.kind === 'hosting_plan') {
    const plan = getPlan(p.planId);
    if (!plan) throw new ProvisionFailure('El plan de alojamiento ya no existe.', false);
    if (ws.plan_id === plan.id) return { result: { planId: plan.id, planName: plan.name, changed: false }, summary: `la cuenta ya tenía el plan «${plan.name}»` };
    // Cuenta con tope real: sus límites tienen que caber en el plan nuevo. Si
    // no caben, el trabajo falla con el motivo y se reintenta al corregirlo.
    const noCabe = planNoCabe(ws, plan);
    if (noCabe) throw new ProvisionFailure(`El plan «${plan.name}» no se ha asignado: ${noCabe}`, false);
    updateWorkspace(ws.id, { plan_id: plan.id, plan_since: ahora });
    recordPlanChange(ws.id, plan.id, ahora);
    // Un plan `ampliable` trae los productos que cobran su exceso: la cuenta queda suscrita.
    const exceso = suscribirExcesoDelPlan(getWorkspace(ws.id)!, plan, ahora);
    return {
      result: { planId: plan.id, planName: plan.name, previousPlanId: ws.plan_id, changed: true, overageSubscriptions: exceso.map((s) => s.id) },
      summary: `plan «${plan.name}»${exceso.length ? ` (con ${exceso.length === 1 ? 'el producto' : 'los productos'} que cobra${exceso.length === 1 ? '' : 'n'} el exceso)` : ''}`,
    };
  }
  if (p.kind === 'resources') {
    const antes = effectiveQuota(ws, workspacePlan(ws));
    const delta = scaledResources(p, pl.qty);
    const fields: Record<string, number> = {};
    const before: Record<string, number> = {};
    const after: Record<string, number> = {};
    for (const k of RESOURCE_KEYS) {
      const d = delta[k];
      if (!d) continue;
      const { col, quota } = QUOTA_FIELD[k];
      const valor = k === 'cpuCores' ? Math.round((antes[quota] + d) * 100) / 100 : antes[quota] + d;
      fields[col] = valor;
      before[quota] = antes[quota];
      after[quota] = valor;
    }
    updateWorkspace(ws.id, fields);
    return {
      result: { before, after },
      summary: Object.keys(after)
        .map((k) => `${QUOTA_TEXT[k] ?? k} ${fmtNum(before[k])} → ${fmtNum(after[k])}`)
        .join(', '),
    };
  }
  if (p.kind === 'ai') {
    const fields: Record<string, unknown> = { ai_enabled: 1 };
    const extra = p.budgetCentsMonth ? Math.round(p.budgetCentsMonth * pl.qty) : 0;
    const budgetBefore = ws.ai_budget_cents_month ?? null;
    let budgetAfter = budgetBefore;
    if (extra > 0) {
      budgetAfter = (budgetBefore ?? 0) + extra;
      fields.ai_budget_cents_month = budgetAfter;
    }
    updateWorkspaceAi(ws.id, fields);
    return {
      result: { enabledBefore: !!ws.ai_enabled, budgetBefore, budgetAfter },
      summary: extra > 0 ? `IA activada, tope ${budgetBefore == null ? 'sin fijar' : fmtEur(budgetBefore)} → ${fmtEur(budgetAfter!)}` : 'IA activada',
    };
  }
  throw new ProvisionFailure('Tipo de trabajo desconocido.', false);
}

function markDone(job: ProvisionJobRow, pl: JobPayload, outcome: LocalOutcome): void {
  const t = Date.now();
  transaction(() => {
    negocioRun(
      "UPDATE provision_jobs SET status = 'done', result = ?, last_error = NULL, next_attempt_at = NULL, done_at = ?, updated_at = ? WHERE id = ?",
      JSON.stringify(outcome.result),
      t,
      t,
      job.id,
    );
    quoteEvent(job.quote_id, `${pl.label}: activado (${motivoEnFrase(outcome.summary)}).`);
  });
  auditSystem('provision_done', `${pl.label} · ${outcome.summary}`, { type: 'workspace', id: job.workspace_id });
}

/**
 * Motivo para meterlo entre paréntesis dentro de una frase: sin el punto final
 * que ya traen los mensajes de error, o la frase acaba en «….).».
 */
export function motivoEnFrase(motivo: string): string {
  return motivo.trim().replace(/[.\s]+$/, '');
}

function markFailed(job: ProvisionJobRow, pl: JobPayload, message: string): void {
  const t = Date.now();
  negocioRun("UPDATE provision_jobs SET status = 'failed', last_error = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ?", message.slice(0, 1000), t, job.id);
  quoteEvent(job.quote_id, `${pl.label}: no se ha podido activar (${motivoEnFrase(message)}).`);
  auditSystem('provision_failed', `${pl.label} · ${message}`.slice(0, 1000), { type: 'workspace', id: job.workspace_id });
  const ws = getWorkspace(job.workspace_id);
  const presupuesto = job.quote_id ? negocioGet<{ number: string }>('SELECT number FROM quotes WHERE id = ?', job.quote_id)?.number : undefined;
  const panel = skywayPublicUrl();
  void notifyAdmin({
    subject: `No se ha podido activar un servicio · ${ws?.name ?? 'cuenta'}`,
    label: 'Activación',
    preheader: `«${pl.label}» no se ha activado y necesita revisión.`,
    heading: 'No se ha podido activar un servicio',
    paragraphs: ['La activación ha fallado y no se reintentará automáticamente. Revisa el motivo y reinténtala desde la lista de activaciones.'],
    details: [
      { label: 'Servicio', value: pl.label },
      { label: 'Cuenta', value: ws?.name ?? job.workspace_id },
      { label: 'Presupuesto', value: presupuesto ?? '' },
      { label: 'Motivo', value: message.slice(0, 500) },
    ],
    action: panel ? { label: 'Revisar la activación', url: `${panel}${job.quote_id ? `/quotes/${job.quote_id}` : `/workspaces/${job.workspace_id}?tab=actividad`}` } : undefined,
    alertTitle: `No se ha podido activar «${pl.label}»`,
    alertMessage: `${ws?.name ?? job.workspace_id}: ${message}`,
    workspaceId: job.workspace_id,
    type: 'quote_provision_failed',
    dedupeKey: `provision:${job.id}:failed`,
  });
}

/**
 * Ejecuta un trabajo local. El efecto y la marca de «hecho» van en la misma
 * transacción y se reclaman con `status = 'pending'`: si dos ejecuciones se
 * cruzan, solo una aplica el cambio.
 */
function runLocalJob(jobId: string): void {
  let failure: { job: ProvisionJobRow; pl: JobPayload; message: string } | null = null;
  try {
    transaction(() => {
      const job = getProvisionJob(jobId);
      if (!job || job.status !== 'pending') return;
      const pl = payloadOf(job);
      negocioRun('UPDATE provision_jobs SET attempts = attempts + 1, updated_at = ? WHERE id = ?', Date.now(), job.id);
      try {
        // Punto de guardado: si el efecto falla a medias, se deshace solo él.
        const outcome = transaction(() => applyLocal(job, pl));
        markDone(job, pl, outcome);
      } catch (err) {
        failure = { job, pl, message: err instanceof Error ? err.message : 'Error desconocido.' };
      }
    });
  } catch {
    return;
  }
  const f = failure as { job: ProvisionJobRow; pl: JobPayload; message: string } | null;
  if (f) markFailed(f.job, f.pl, f.message);
}

// ---------- correo (Mailway) ----------

function ownerEmail(workspaceId: string): string | undefined {
  const owner = listWorkspaceUsers(workspaceId).find((u) => u.role === 'owner');
  const ws = getWorkspace(workspaceId);
  const email = owner?.email || ws?.billing_email || '';
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined;
}

/** Un error de Mailway que puede arreglarse solo (red, caída, configuración pendiente) se reintenta. */
function mailFailure(err: unknown): ProvisionFailure {
  if (err instanceof ProvisionFailure) return err;
  if (err instanceof MailwayError) {
    const retry =
      err.kind === 'config' ||
      err.kind === 'auth' ||
      err.kind === 'network' ||
      err.kind === 'timeout' ||
      (err.kind === 'http' && (err.status == null || err.status >= 500 || err.status === 408 || err.status === 429));
    return new ProvisionFailure(err.message, retry);
  }
  return new ProvisionFailure(err instanceof Error ? err.message : 'Error desconocido.', true);
}

async function applyMail(job: ProvisionJobRow, pl: JobPayload): Promise<LocalOutcome> {
  const p = pl.provision;
  if (p.kind !== 'mail') throw new ProvisionFailure('Tipo de trabajo desconocido.', false);
  const ws = getWorkspace(job.workspace_id);
  if (!ws) throw new ProvisionFailure('La cuenta ya no existe.', false);
  if (!mailwayConfigured()) throw new ProvisionFailure('Mailway no está configurado.', true);
  const planId = p.mailPlanId || undefined;
  // `ensure` es idempotente en Mailway: repetirlo devuelve el mismo cliente.
  const res = await asegurarClienteCorreo(ws.id, { name: workspaceClientName(ws), contactEmail: ownerEmail(ws.id), planId });
  const planChanged = res.planChanged;
  return {
    result: { clientId: res.client.id, created: res.created, planId: planId ?? res.client.planId ?? null, planChanged },
    summary: res.created ? 'cliente de correo creado' : planChanged ? `plan de correo cambiado a ${planId}` : 'el cliente de correo ya existía',
  };
}

/**
 * Anota la espera tras un intento fallido. Las esperas cortas llevan su propio
 * temporizador: el cliente acaba de pagar y, sin él, el minuto anotado eran
 * hasta diez, los que tarda en volver la tarea periódica. Esa tarea sigue siendo
 * la que lo retoma tras un reinicio, y si llega antes aquí ya no queda nada que hacer.
 */
function anotarEspera(job: ProvisionJobRow, intento: number, now: number, motivo: string): void {
  const espera = MAIL_BACKOFF_MS[Math.min(intento - 1, MAIL_BACKOFF_MS.length - 1)];
  negocioRun('UPDATE provision_jobs SET last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?', motivo.slice(0, 1000), now + espera, Date.now(), job.id);
  if (espera >= CICLO_MS) return;
  setTimeout(() => void siActivo(() => runProvisionJobs({ jobId: job.id })).catch(() => undefined), espera).unref();
}

async function runMailJob(jobId: string, now: number): Promise<void> {
  const job = getProvisionJob(jobId);
  if (!job || job.status !== 'pending') return;
  const pl = payloadOf(job);
  const intento = job.attempts + 1;
  negocioRun('UPDATE provision_jobs SET attempts = ?, updated_at = ? WHERE id = ?', intento, Date.now(), job.id);
  try {
    const outcome = await applyMail(job, pl);
    // Lo cancelado mientras se hablaba con Mailway no se marca como hecho.
    if (getProvisionJob(job.id)?.status !== 'pending') return;
    markDone(job, pl, outcome);
    programarBuzonesContratados(job.workspace_id);
  } catch (err) {
    const f = mailFailure(err);
    if (getProvisionJob(job.id)?.status !== 'pending') return;
    if (f.retry && intento < MAIL_MAX_ATTEMPTS) {
      anotarEspera(job, intento, now, f.message);
      if (intento === 1) quoteEvent(job.quote_id, `${pl.label}: no se ha podido activar todavía (${motivoEnFrase(f.message)}). Se reintentará.`);
    } else {
      markFailed(job, pl, f.message);
    }
  }
}

/**
 * Trabajos del alta automática (`web`, `tienda`, `domain` y `mailboxes`). Solo dejan en marcha el alta
 * (`altaweb.ts`), que sigue sola durante días (dominio, DNS, web y buzón) con su
 * propio estado y su tarea periódica: el trabajo no espera a que acabe. Se
 * importa en diferido porque `altaweb.ts` usa `quotes.ts`, que importa este
 * módulo. Se reintenta como el correo si Mailway o la red fallan.
 */
async function runAltaJob(jobId: string, now: number): Promise<void> {
  const job = getProvisionJob(jobId);
  if (!job || job.status !== 'pending') return;
  const pl = payloadOf(job);
  const intento = job.attempts + 1;
  negocioRun('UPDATE provision_jobs SET attempts = ?, updated_at = ? WHERE id = ?', intento, Date.now(), job.id);
  try {
    if (!job.quote_id) throw new ProvisionFailure('El trabajo no tiene presupuesto.', false);
    const alta = await import('./altaweb');
    const r =
      pl.provision.kind === 'web' || pl.provision.kind === 'tienda'
        ? await alta.iniciarAltaDesdePresupuesto(job.quote_id, job.workspace_id, pl.provision.kind)
        : pl.provision.kind === 'mailboxes'
          ? await alta.alCobrarBuzones(job.quote_id, job.workspace_id, Math.max(1, Math.trunc(pl.qty)))
          : await alta.alCobrarDominio(job.quote_id, job.workspace_id);
    if (getProvisionJob(job.id)?.status !== 'pending') return;
    markDone(job, pl, { result: r.result, summary: r.summary });
  } catch (err) {
    const f = err instanceof ProvisionFailure ? err : new ProvisionFailure((err as Error)?.message || 'Error desconocido.', !(err as { definitivo?: boolean })?.definitivo);
    if (getProvisionJob(job.id)?.status !== 'pending') return;
    if (f.retry && intento < MAIL_MAX_ATTEMPTS) {
      anotarEspera(job, intento, now, f.message);
      if (intento === 1) quoteEvent(job.quote_id, `${pl.label}: no se ha podido poner en marcha todavía (${motivoEnFrase(f.message)}). Se reintentará.`);
    } else {
      markFailed(job, pl, f.message);
    }
  }
}

// ---------- contrato de encargo ----------

/**
 * Lo que trata datos por cuenta del cliente (buzones, web) o le registra un
 * dominio a su nombre no se activa sin que la cuenta haya aceptado el contrato
 * de encargo y las condiciones de dominios (`legal.ts`). Pasa en las cuentas
 * que da de alta el administrador: el cliente lo acepta en el Área de clientes.
 */
const CONTRATO_DE: Partial<Record<string, readonly DocumentoLegalId[]>> = {
  // El correo no registra ningún dominio: le basta el contrato de protección de datos.
  mail: ['encargo'],
  mailboxes: ['encargo'],
  web: ['encargo', 'dominios'],
  tienda: ['encargo', 'dominios'],
  domain: ['encargo', 'dominios'],
};
const ESPERA_CONTRATO_MS = 15 * 60_000;
export const MOTIVO_SIN_CONTRATO = 'Falta que el cliente acepte el contrato de encargo y las condiciones de dominios en el Área de clientes.';

/** El trabajo espera sin gastar intentos; el aviso en el presupuesto, una sola vez. */
function esperarContrato(job: ProvisionJobRow, now: number): void {
  const primera = job.last_error !== MOTIVO_SIN_CONTRATO;
  negocioRun(
    "UPDATE provision_jobs SET last_error = ?, next_attempt_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
    MOTIVO_SIN_CONTRATO,
    now + ESPERA_CONTRATO_MS,
    Date.now(),
    job.id,
  );
  if (primera) quoteEvent(job.quote_id, `${payloadOf(job).label}: en espera. ${MOTIVO_SIN_CONTRATO}`);
  avisarEsperaContrato(job, now);
}

const AVISO_CONTRATO_MS = 24 * 60 * 60_000;
const MARCA_AVISO_CONTRATO = 'Aviso a la administración: el cliente no ha aceptado el contrato en 24 horas.';
const claveEsperaContrato = (job: ProvisionJobRow): string => `provision:contrato:${job.quote_id ?? job.workspace_id}`;

/**
 * Una activación no puede esperar en silencio: pasado un día, la administración lo
 * sabe y se lo recuerda al cliente. Un aviso por presupuesto, aunque se cierre a mano.
 */
function avisarEsperaContrato(job: ProvisionJobRow, now: number): void {
  if (now - job.created_at < AVISO_CONTRATO_MS) return;
  if (job.quote_id ? negocioGet('SELECT 1 FROM quote_events WHERE quote_id = ? AND message = ?', job.quote_id, MARCA_AVISO_CONTRATO) : alertaAbierta(claveEsperaContrato(job))) return;
  quoteEvent(job.quote_id, MARCA_AVISO_CONTRATO);
  const ws = getWorkspace(job.workspace_id);
  const presupuesto = job.quote_id ? negocioGet<{ number: string }>('SELECT number FROM quotes WHERE id = ?', job.quote_id)?.number : undefined;
  const panel = skywayPublicUrl();
  void notifyAdmin({
    subject: `Activación en espera del contrato · ${ws?.name ?? 'cuenta'}`,
    label: 'Activación',
    preheader: 'El cliente no ha aceptado el contrato: sus servicios siguen sin activar.',
    heading: 'Activación en espera del contrato',
    paragraphs: ['La activación lleva más de un día en espera: el cliente todavía no ha aceptado el contrato de encargo y las condiciones de dominios en el Área de clientes. Hasta entonces, los servicios no se activan. Conviene enviarle un recordatorio.'],
    details: [
      { label: 'Servicio', value: payloadOf(job).label },
      { label: 'Cuenta', value: ws?.name ?? job.workspace_id },
      { label: 'Presupuesto', value: presupuesto ?? '' },
    ],
    action: panel ? { label: 'Ver la cuenta', url: `${panel}/workspaces/${job.workspace_id}` } : undefined,
    alertTitle: 'Activación en espera del contrato',
    alertMessage: `${ws?.name ?? job.workspace_id}: el cliente no ha aceptado el contrato de encargo y las condiciones de dominios.`,
    workspaceId: job.workspace_id,
    dedupeKey: claveEsperaContrato(job),
  });
}

// ---------- fila de ejecución ----------

let cadena: Promise<unknown> = Promise.resolve();

/**
 * Ejecuta los trabajos pendientes que toca (o solo los de un presupuesto o uno
 * concreto, con `force` sin mirar la espera). Nunca lanza. Va en fila con las
 * demás ejecuciones.
 */
export function runProvisionJobs(opts: { now?: number; quoteId?: string; jobId?: string; workspaceId?: string; force?: boolean } = {}): Promise<void> {
  const run = cadena.then(() => runNow(opts)).catch(() => undefined);
  cadena = run;
  return run;
}

async function runNow(opts: { now?: number; quoteId?: string; jobId?: string; workspaceId?: string; force?: boolean }): Promise<void> {
  const now = opts.now ?? Date.now();
  const where = ["status = 'pending'"];
  const params: unknown[] = [];
  if (!opts.force) {
    where.push('(next_attempt_at IS NULL OR next_attempt_at <= ?)');
    params.push(now);
  }
  if (opts.quoteId) {
    where.push('quote_id = ?');
    params.push(opts.quoteId);
  }
  if (opts.jobId) {
    where.push('id = ?');
    params.push(opts.jobId);
  }
  if (opts.workspaceId) {
    where.push('workspace_id = ?');
    params.push(opts.workspaceId);
  }
  const jobs = negocioAll<ProvisionJobRow>(`SELECT * FROM provision_jobs WHERE ${where.join(' AND ')} ORDER BY created_at ASC LIMIT 200`, ...params).sort(
    (a, b) => (a.quote_id ?? '').localeCompare(b.quote_id ?? '') || (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9),
  );
  const quotes = new Set<string>();
  for (const j of jobs) {
    try {
      const contrato = CONTRATO_DE[j.kind];
      if (contrato && !cuentaConContrato(j.workspace_id, contrato)) {
        esperarContrato(j, now);
        continue;
      }
      if (j.last_error === MOTIVO_SIN_CONTRATO) resolveAlertsByDedupe(claveEsperaContrato(j));
      if (LOCAL_KINDS.has(j.kind)) runLocalJob(j.id);
      else if (j.kind === 'mail') await runMailJob(j.id, now);
      else if (KINDS_DEL_ALTA.has(j.kind)) await runAltaJob(j.id, now);
      else markFailed(j, payloadOf(j), 'Tipo de trabajo desconocido.');
    } catch {
      /* aislado: un trabajo nunca para a los demás */
    }
    if (j.quote_id) quotes.add(j.quote_id);
  }
  if (!opts.quoteId && !opts.jobId && !opts.workspaceId) for (const q of avisosSinSalir(now)) quotes.add(q);
  for (const q of quotes) await notifyIfAllDone(q);
}

/**
 * Tras iniciar el servicio de un presupuesto (ya confirmada la transacción):
 * los trabajos locales se ejecutan aquí mismo, para que la respuesta ya refleje
 * la cuenta como queda; el de correo sigue en segundo plano sin esperar.
 */
export function provisionAfterCommit(quoteId: string): void {
  trasGuardar(() => {
    try {
      const locales = negocioAll<{ id: string; kind: string }>("SELECT id, kind FROM provision_jobs WHERE quote_id = ? AND status = 'pending'", quoteId)
        .filter((j) => LOCAL_KINDS.has(j.kind))
        .sort((a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9));
      for (const j of locales) runLocalJob(j.id);
    } catch {
      /* lo que quede pendiente lo recoge la tarea periódica */
    }
    // Un buzón adicional no siempre tiene trabajo propio: con su cuota ya creada, sube el límite de la cuenta.
    const cuenta = negocioGet<{ ws: string | null }>('SELECT workspace_id AS ws FROM quotes WHERE id = ?', quoteId)?.ws;
    if (cuenta) programarBuzonesContratados(cuenta);
    void runProvisionJobs({ quoteId });
  });
}

// ---------- reintentar y cancelar ----------

export class ProvisionError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Vuelve a poner en marcha un trabajo fallido (o adelanta uno pendiente) y lo ejecuta. */
export async function retryProvisionJob(jobId: string): Promise<ProvisionJobRow> {
  const job = getProvisionJob(jobId);
  if (!job) throw new ProvisionError(404, 'provision_job_not_found', 'El trabajo no existe.');
  if (job.status === 'done' || job.status === 'cancelled') {
    throw new ProvisionError(409, 'provision_job_not_retryable', job.status === 'done' ? 'El trabajo ya está hecho.' : 'El trabajo está cancelado.');
  }
  // Un reintento manual empieza la cuenta de intentos de cero.
  negocioRun("UPDATE provision_jobs SET status = 'pending', attempts = 0, next_attempt_at = NULL, updated_at = ? WHERE id = ? AND status IN ('pending','failed')", Date.now(), job.id);
  await runProvisionJobs({ jobId: job.id, force: true });
  return getProvisionJob(job.id)!;
}

export async function cancelProvisionJob(jobId: string): Promise<ProvisionJobRow> {
  const job = getProvisionJob(jobId);
  if (!job) throw new ProvisionError(404, 'provision_job_not_found', 'El trabajo no existe.');
  if (job.status === 'done') throw new ProvisionError(409, 'provision_job_done', 'La activación ya se ha completado: no se puede cancelar.');
  if (job.status !== 'cancelled') {
    const t = Date.now();
    if (negocioRun("UPDATE provision_jobs SET status = 'cancelled', next_attempt_at = NULL, updated_at = ? WHERE id = ? AND status IN ('pending','failed')", t, job.id) === 1) {
      const pl = payloadOf(job);
      quoteEvent(job.quote_id, `${pl.label}: activación cancelada.`);
    }
    if (job.quote_id) await notifyIfAllDone(job.quote_id);
  }
  return getProvisionJob(job.id)!;
}

// ---------- correo «Tus servicios están activos» ----------

/** Texto de lo activado para el cliente: nada interno (ni ids de Mailway ni costes). */
function customerLine(pl: JobPayload): { label: string; value: string } {
  const p = pl.provision;
  if (p.kind === 'resources') {
    const r = scaledResources(p, pl.qty);
    return { label: pl.label, value: RESOURCE_KEYS.filter((k) => r[k]).map((k) => RESOURCE_TEXT[k](r[k]!)).join(', ') };
  }
  if (p.kind === 'hosting_plan') {
    const plan = getPlan(p.planId);
    return { label: pl.label, value: plan ? `Plan «${plan.name}»` : 'Plan de alojamiento' };
  }
  if (p.kind === 'mail') return { label: pl.label, value: 'Correo profesional activo' };
  if (p.kind === 'ai') return { label: pl.label, value: 'Inteligencia artificial activa' };
  if (p.kind === 'mailboxes') return { label: pl.label, value: `Ya ${pl.qty === 1 ? 'puedes crearlo' : 'puedes crearlos'} en el Área de clientes, en «Correo»` };
  return { label: pl.label, value: 'Activo' };
}

/**
 * Cuando todos los trabajos de un presupuesto han terminado (hechos o
 * cancelados, y al menos uno hecho), un único correo al cliente. Se marca al
 * terminar: si Skyway se reinicia a mitad, el aviso sale después
 * (`avisosSinSalir`) en vez de perderse. Dos ejecuciones que se crucen no mandan
 * dos (`avisando`). Nunca lanza.
 *
 * El trabajo de una web, un dominio o unos buzones termina al ponerse en marcha
 * su alta, no al acabarla: esos servicios aún no están activos y el alta escribe
 * sus propios correos (el dominio y «Tu web y tu correo ya están activos»). Aquí
 * solo se anuncia lo demás y, si no hay nada más, no se envía este correo. Los
 * buzones que se suman a un correo ya en marcha no abren ningún alta: se anuncian.
 */
const enUnAlta = (j: ProvisionJobRow): boolean => KINDS_DEL_ALTA.has(j.kind) && !safeParse<{ enSuArea?: unknown }>(j.result ?? '', {})?.enSuArea;
const avisando = new Set<string>();

async function notifyIfAllDone(quoteId: string): Promise<void> {
  if (avisando.has(quoteId)) return;
  avisando.add(quoteId);
  try {
    const estados = negocioAll<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM provision_jobs WHERE quote_id = ? GROUP BY status', quoteId);
    const n = (s: string) => estados.find((e) => e.status === s)?.n ?? 0;
    if (n('pending') > 0 || n('failed') > 0 || n('done') === 0) return;
    const q = negocioGet<{ id: string; number: string; email: string; contact_name: string; workspace_id: string | null }>(
      'SELECT id, number, email, contact_name, workspace_id FROM quotes WHERE id = ? AND provision_notified_at IS NULL',
      quoteId,
    );
    if (!q) return;
    const hechos = negocioAll<ProvisionJobRow>("SELECT * FROM provision_jobs WHERE quote_id = ? AND status = 'done' ORDER BY created_at ASC", quoteId);
    const conAlta = hechos.some(enUnAlta);
    // El plan de correo que acompaña a un alta no sirve hasta que esta crea los buzones.
    const activos = hechos.filter((j) => !enUnAlta(j) && !(conAlta && j.kind === 'mail'));
    if (!activos.length) {
      avisado(quoteId, 'Alta en marcha. El aviso de servicios activos llegará al cliente con el último correo del alta.');
      return;
    }
    const ws = q.workspace_id ? getWorkspace(q.workspace_id) : undefined;
    const to = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q.email) ? q.email : ws?.billing_email ?? '';
    if (!to || !canSendMail()) {
      avisado(quoteId, 'Servicios activos. No se ha enviado el aviso al cliente: no hay correo configurado o falta su dirección.');
      return;
    }
    const base = portalPublicUrl();
    const marca = brandName();
    const res = await sendBrandMail({
      to,
      subject: `Tus servicios están activos · ${marca}`,
      label: 'Servicios',
      preheader: conAlta ? 'Ya puedes utilizar estos servicios. El resto sigue en curso.' : 'Los servicios que contrataste ya están activos.',
      heading: 'Tus servicios están activos',
      paragraphs: [
        saludoCorreo(q.contact_name?.trim() || ws?.contact_name?.trim() || ws?.name),
        conAlta
          ? 'Ya puedes utilizar los servicios del resumen. El resto de tu contratación sigue en curso: recibirás un correo cuando esté disponible.'
          : 'Los servicios que contrataste ya están activos. En el resumen figura el estado de cada uno.',
        ...(base ? ['Puedes consultarlos en cualquier momento desde el Área de clientes.'] : []),
      ],
      details: [
        { label: 'Presupuesto', value: q.number },
        ...(ws ? [{ label: 'Cuenta', value: ws.name }] : []),
        ...activos.map((j) => customerLine(payloadOf(j))),
      ].slice(0, 30),
      action: base ? { label: 'Acceder al Área de clientes', url: `${base}/clientes` } : undefined,
      kind: 'services_active',
      workspaceId: ws?.id ?? null,
    });
    avisado(quoteId, res.ok ? `Aviso de servicios activos enviado a ${to}.` : `No se ha podido enviar el aviso de servicios activos: ${res.error}`);
  } catch {
    /* aislado */
  } finally {
    avisando.delete(quoteId);
  }
}

/** Cierra el aviso con su línea en el historial: no vuelve a intentarse. */
function avisado(quoteId: string, texto: string): void {
  transaction(() => {
    negocioRun('UPDATE quotes SET provision_notified_at = ? WHERE id = ?', Date.now(), quoteId);
    quoteEvent(quoteId, texto);
  });
}

/** Días en los que aún tiene sentido enviar un aviso que un reinicio dejó sin salir. */
const DIAS_AVISO_ATRASADO = 3;

/** Presupuestos con todo terminado y sin cerrar su aviso: Skyway se reinició justo antes. */
function avisosSinSalir(now: number): string[] {
  return negocioAll<{ id: string }>(
    `SELECT DISTINCT q.id FROM provision_jobs j JOIN quotes q ON q.id = j.quote_id
      WHERE j.status = 'done' AND j.done_at > ? AND q.provision_notified_at IS NULL`,
    now - DIAS_AVISO_ATRASADO * 86_400_000,
  ).map((q) => q.id);
}

// ---------- consultas ----------

export interface ProvisionJobView {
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

export function provisionJobView(j: ProvisionJobRow): ProvisionJobView {
  const pl = payloadOf(j);
  const q = j.quote_id ? negocioGet<{ number: string }>('SELECT number FROM quotes WHERE id = ?', j.quote_id) : undefined;
  return {
    id: j.id,
    workspaceId: j.workspace_id,
    workspaceName: getWorkspace(j.workspace_id)?.name ?? null,
    quoteId: j.quote_id,
    quoteNumber: q?.number ?? null,
    kind: j.kind,
    label: pl.label,
    detail: describeProvision(pl.provision, pl.qty).detail,
    status: j.status,
    attempts: j.attempts,
    lastError: j.last_error,
    result: j.result ? safeParse<Record<string, unknown> | null>(j.result, null) : null,
    createdAt: j.created_at,
    doneAt: j.done_at,
    nextAttemptAt: j.next_attempt_at,
  };
}

export function listProvisionJobs(filter: { workspaceId?: string; quoteId?: string; status?: string } = {}): ProvisionJobRow[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.workspaceId) {
    where.push('workspace_id = ?');
    params.push(filter.workspaceId);
  }
  if (filter.quoteId) {
    where.push('quote_id = ?');
    params.push(filter.quoteId);
  }
  if (filter.status) {
    where.push('status = ?');
    params.push(filter.status);
  }
  return negocioAll<ProvisionJobRow>(`SELECT * FROM provision_jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 500`, ...params);
}

export function countPendingProvisionJobs(workspaceId: string): number {
  return negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM provision_jobs WHERE workspace_id = ? AND status = 'pending'", workspaceId)?.n ?? 0;
}
