/**
 * Gateway de IA: configuración y medición. Skyway actúa de proxy multiplexado
 * ante los proveedores (Gemini, Anthropic y OpenAI; ver `aiproviders.ts`): guarda
 * UNA clave del operador por proveedor (en `settings`, nunca devuelta ni
 * registrada) y emite una clave `skai_…` por cliente que abre solo el proxy y
 * sirve para todos. Tras cada respuesta lee el uso que devuelve el proveedor y
 * lo registra, de modo que se factura por el catálogo o por modelo.
 */
import {
  getModelPrice,
  getProduct,
  getSetting,
  incrementWorkspaceApiKeySpend,
  ingestUsageEvent,
  listActiveSubscriptions,
  listTiers,
  recordAiUsageEvent,
  setSetting,
  workspaceAiSaleMicrosSince,
} from './db';
import { claveAdmite, precioRespetado } from './aialias';
import { cacheWriteFallback, getProviderApiKey, getProviderBaseUrl, providerOf, setProviderApiKey, setProviderBaseUrl } from './aiproviders';
import type { AiProvider } from './aiproviders';
import { getBillingProfile } from './company';
import { AiModelPriceRow, WorkspaceRow } from './types';
import { safeParse } from './util';

export {
  AI_PROVIDERS, anyProviderConfigured, asAiProvider, configuredProviders, getProviderApiKey, getProviderBaseUrl, isAiProvider, providerLabel, providerOf,
  providersStatus, providerVendor, setProviderApiKey, setProviderBaseUrl,
} from './aiproviders';
export type { AiProvider } from './aiproviders';

/** Prefijo de las claves de cliente. NO empieza por `sky_`: así nunca se resuelve como token de panel. */
export const PROXY_KEY_PREFIX = 'skai_';

/**
 * Modelos permitidos por defecto (allowlist global del operador). Solo modelos
 * facturados por tokens; los de imagen u otros se dejan fuera a propósito
 * (fail-closed) para no tarifar mal. El operador puede editar la lista.
 */
const DEFAULT_ALLOWED_MODELS = [
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-pro',
  'gemini-3-flash',
  'gemini-3-pro',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-pro',
];

// Atajos por proveedor sobre la tabla de `aiproviders.ts`, para el código que
// habla con uno concreto (su ruta del proxy, la explicación de fallos…).
export const getGeminiApiKey = (): string | null => getProviderApiKey('gemini');
export const setGeminiApiKey = (v: string | null): void => setProviderApiKey('gemini', v);
export const getGeminiBaseUrl = (): string => getProviderBaseUrl('gemini');
export const setGeminiBaseUrl = (v: string | null): void => setProviderBaseUrl('gemini', v);
export const setAnthropicApiKey = (v: string | null): void => setProviderApiKey('anthropic', v);
export const getAnthropicBaseUrl = (): string => getProviderBaseUrl('anthropic');
export const setOpenAIApiKey = (v: string | null): void => setProviderApiKey('openai', v);
export const getOpenAIBaseUrl = (): string => getProviderBaseUrl('openai');

export function getAllowedModels(): string[] {
  const raw = getSetting('ai.allowedModels');
  if (!raw) return [...DEFAULT_ALLOWED_MODELS];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [...DEFAULT_ALLOWED_MODELS];
  } catch {
    return [...DEFAULT_ALLOWED_MODELS];
  }
}
export function setAllowedModels(models: string[]): void {
  setSetting('ai.allowedModels', JSON.stringify(models));
}

/**
 * ¿Se permite este modelo para esta clave? Fail-closed: debe estar en el
 * allowlist global del operador y, si la clave restringe modelos, también en el suyo.
 */
export function isModelAllowed(model: string, keyAllowed: string[]): boolean {
  const global = getAllowedModels();
  if (!global.includes(model)) return false;
  return claveAdmite(keyAllowed, model);
}

export interface TokenBreakdown {
  in: number;
  cacheIn: number;
  out: number;
  total: number;
}

/** Traduce el `usageMetadata` de Gemini a tokens facturables (entrada/cache/salida). */
export function tokensFromUsageMetadata(u: any): TokenBreakdown {
  const prompt = Number(u?.promptTokenCount ?? 0) || 0;
  const cache = Number(u?.cachedContentTokenCount ?? 0) || 0;
  const cand = Number(u?.candidatesTokenCount ?? 0) || 0;
  const thoughts = Number(u?.thoughtsTokenCount ?? 0) || 0;
  // El resultado de las herramientas que Google vuelve a meter en el contexto se
  // tarifa como entrada y no va dentro de `promptTokenCount`: sin sumarlo se
  // regalaba esa parte de la entrada.
  const toolUse = Number(u?.toolUsePromptTokenCount ?? 0) || 0;
  return {
    in: Math.max(0, prompt - cache) + Math.max(0, toolUse), // entrada normal (la cache se tarifa aparte)
    cacheIn: Math.max(0, cache),
    out: Math.max(0, cand + thoughts), // el «thinking» se factura como salida
    total: Number(u?.totalTokenCount ?? prompt + cand + thoughts + toolUse) || 0,
  };
}

/**
 * Registra el consumo de una llamada como eventos de uso idempotentes, atribuidos
 * al workspace. La clave de idempotencia deriva del id de respuesta de Google para
 * no doblar el cobro si el gateway reintenta el registro. Se factura después con
 * los productos «metered» del catálogo (ai_tokens_in / ai_tokens_cache_in / ai_tokens_out).
 */
export function recordGeminiUsage(workspaceId: string, model: string, usageMetadata: any, requestId: string, estimated = false): TokenBreakdown {
  const t = tokensFromUsageMetadata(usageMetadata);
  const ts = Date.now();
  const meta = JSON.stringify({ model, estimated, breakdown: t });
  // Prefijo «gw:»: el espacio de nombres de la medición interna está separado del
  // de la ingesta por API (`routes/usage.ts`, prefijo «api:»). El id de respuesta
  // del que deriva la clave lo ve el cliente en el propio flujo SSE, así que sin
  // esta separación podría ocupar la clave con cantidad 0 y anular su consumo.
  const emit = (meter: string, quantity: number) => {
    if (quantity <= 0) return;
    ingestUsageEvent({ idempotencyKey: `gw:gemini:${requestId}:${meter}`, subjectType: 'workspace', subjectId: workspaceId, meter, quantity, productId: null, ts, metadata: meta });
  };
  emit('ai_tokens_in', t.in);
  emit('ai_tokens_cache_in', t.cacheIn);
  emit('ai_tokens_out', t.out);
  ingestUsageEvent({ idempotencyKey: `gw:gemini:${requestId}:req`, subjectType: 'workspace', subjectId: workspaceId, meter: 'ai_requests', quantity: 1, productId: null, ts, metadata: meta });
  return t;
}

// ---------- presupuesto y límite de ritmo (Fase 3) ----------

/** Inicio del ciclo de facturación actual anclado al día del workspace (para el reset del contador). */
export function currentCycleStartMs(billingDay: number): number {
  const now = new Date();
  let start = new Date(now.getFullYear(), now.getMonth(), billingDay);
  if (now < start) start = new Date(now.getFullYear(), now.getMonth() - 1, billingDay);
  return start.getTime();
}

/** Precio unitario y escala del medidor según la suscripción activa del workspace a un producto de ese medidor. */
function meterUnitPrice(workspaceId: string, meter: string): { unitCents: number; unitSize: number } | null {
  for (const sub of listActiveSubscriptions(workspaceId)) {
    const p = getProduct(sub.product_id);
    if (p && p.meter === meter && (p.billing_model === 'metered' || p.billing_model === 'tiered')) {
      if (p.billing_model === 'tiered') {
        const tiers = listTiers(p.id);
        return { unitCents: tiers.length ? tiers[0].unit_cents : p.price_cents, unitSize: p.unit_size };
      }
      return { unitCents: sub.unit_cents ?? p.price_cents, unitSize: p.unit_size };
    }
  }
  return null;
}

/**
 * Coste (en céntimos, CON fracción) que se imputará al cliente por los tokens de
 * una respuesta, según su catálogo. Aproximado para tramos (usa el primer tramo):
 * es guardarraíl del presupuesto, no el importe final de factura.
 */
export function estimateBudgetCostCents(workspaceId: string, b: TokenBreakdown): number {
  const price = (meter: string, tokens: number): number => {
    const pr = meterUnitPrice(workspaceId, meter);
    if (!pr || tokens <= 0) return 0;
    const units = pr.unitSize > 1 ? tokens / pr.unitSize : tokens;
    return units * pr.unitCents;
  };
  return price('ai_tokens_in', b.in) + price('ai_tokens_cache_in', b.cacheIn) + price('ai_tokens_out', b.out);
}

/**
 * Acumula fracciones de céntimo por clave y devuelve los céntimos ENTEROS a
 * persistir. Evita que peticiones de sub-céntimo (p. ej. 0,1 cént.) se pierdan al
 * redondear y nunca alcancen el presupuesto. El resto vive en memoria (aceptable
 * en un guardarraíl: se reinicia con el proceso, sin sobrecontar).
 */
const spendRemainder = new Map<string, number>();
export function accrueSpendCents(keyId: string, costCentsFloat: number): number {
  if (costCentsFloat <= 0) return 0;
  // Redondeo a micro-céntimo para que la suma de fracciones no derive por el error
  // de coma flotante (p. ej. 0,1 × 10 = 1,0 exacto, no 0,999…).
  const acc = Math.round(((spendRemainder.get(keyId) ?? 0) + costCentsFloat) * 1e6) / 1e6;
  const whole = Math.floor(acc);
  spendRemainder.set(keyId, acc - whole);
  return whole;
}

/** Token-bucket en memoria por clave (sin dependencias): limita peticiones por minuto. */
const rateBuckets = new Map<string, { tokens: number; ts: number }>();
export function allowRate(keyId: string, rpm: number | null): boolean {
  if (!rpm || rpm <= 0) return true; // null = sin límite
  const nowMs = Date.now();
  let b = rateBuckets.get(keyId);
  if (!b) {
    b = { tokens: rpm, ts: nowMs };
    rateBuckets.set(keyId, b);
  }
  b.tokens = Math.min(rpm, b.tokens + ((nowMs - b.ts) * rpm) / 60_000);
  b.ts = nowMs;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

// ---------- Anthropic, modo de cobro y límites por cuenta ----------

/** Versión de la API que se envía si el cliente no indica otra. */
export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
/**
 * Cabeceras `anthropic-beta` que se dejan pasar. Corta a propósito: una beta
 * puede cambiar lo que se cobra (otra velocidad, herramientas del servidor…) sin
 * que el uso devuelto lo refleje. Solo entran las que no alteran la tarifa.
 */
const DEFAULT_ANTHROPIC_BETAS = ['compact-2026-01-12', 'thinking-display-updates-2026-08-18'];

export function getAnthropicBetas(): string[] {
  const v = safeParse<unknown>(getSetting('ai.anthropicBetas'), null);
  return Array.isArray(v) ? v.map(String) : [...DEFAULT_ANTHROPIC_BETAS];
}
export function setAnthropicBetas(betas: string[] | null): void {
  setSetting('ai.anthropicBetas', betas ? JSON.stringify(betas) : null);
}

export type AiBillingMode = 'catalog' | 'cost_plus';
const isMode = (v: unknown): v is AiBillingMode => v === 'catalog' || v === 'cost_plus';

/** Modo de cobro global. `catalog` por defecto: es como se cobraba antes de existir el otro. */
export function getGlobalBillingMode(): AiBillingMode {
  const v = getSetting('ai.billingMode');
  return isMode(v) ? v : 'catalog';
}
export function setGlobalBillingMode(v: AiBillingMode): void {
  setSetting('ai.billingMode', v);
}
/** Modo de la cuenta: su excepción si la tiene; si no, el global. */
export function workspaceBillingMode(ws: WorkspaceRow): AiBillingMode {
  return isMode(ws.ai_billing_mode) ? ws.ai_billing_mode : getGlobalBillingMode();
}
/**
 * Vía por la que se cobra una petición. Solo Gemini puede ir por el catálogo: sus
 * medidores de tokens tienen un único precio, y mezclar en ellos las tarifas de
 * otro proveedor cobraría mal a uno de los dos. Anthropic y OpenAI van siempre
 * por `cost_plus`.
 */
export function billingViaFor(ws: WorkspaceRow, provider: AiProvider): AiBillingMode {
  return provider === 'gemini' ? workspaceBillingMode(ws) : 'cost_plus';
}

/** Valores por defecto de las cuentas (los aplica el servidor; el propietario no los elige). */
export interface AiAccountDefaults {
  /** Tope de claves no revocadas por cuenta. */
  maxKeys: number;
  /** Presupuesto mensual de la cuenta (céntimos; null = sin tope). */
  accountBudgetCents: number | null;
  /** Peticiones por minuto de la cuenta (null = sin tope). */
  accountRateRpm: number | null;
  /** Presupuesto y ritmo de una clave nueva creada por el propietario. */
  keyBudgetCents: number | null;
  keyRateRpm: number | null;
}
const DEFAULT_ACCOUNT_DEFAULTS: AiAccountDefaults = { maxKeys: 10, accountBudgetCents: null, accountRateRpm: null, keyBudgetCents: null, keyRateRpm: null };

export function getAiAccountDefaults(): AiAccountDefaults {
  const v = safeParse<Partial<AiAccountDefaults> | null>(getSetting('ai.accountDefaults'), null) ?? {};
  const intOrNull = (x: unknown, min: number) => (typeof x === 'number' && Number.isFinite(x) && x >= min ? Math.round(x) : null);
  return {
    maxKeys: intOrNull(v.maxKeys, 1) ?? DEFAULT_ACCOUNT_DEFAULTS.maxKeys,
    accountBudgetCents: intOrNull(v.accountBudgetCents, 0),
    accountRateRpm: intOrNull(v.accountRateRpm, 1),
    keyBudgetCents: intOrNull(v.keyBudgetCents, 0),
    keyRateRpm: intOrNull(v.keyRateRpm, 1),
  };
}
export function setAiAccountDefaults(patch: Partial<AiAccountDefaults>): AiAccountDefaults {
  const next = { ...getAiAccountDefaults(), ...patch };
  setSetting('ai.accountDefaults', JSON.stringify(next));
  return getAiAccountDefaults();
}

export function accountBudgetCents(ws: WorkspaceRow): number | null {
  return ws.ai_budget_cents_month ?? getAiAccountDefaults().accountBudgetCents;
}
export function accountRateRpm(ws: WorkspaceRow): number | null {
  return ws.ai_rate_limit_rpm ?? getAiAccountDefaults().accountRateRpm;
}
/** Venta de IA de la cuenta en el ciclo actual (céntimos enteros, todas sus claves, también las revocadas). */
export function accountSpendCentsCycle(ws: WorkspaceRow): number {
  const fromHour = Math.floor(currentCycleStartMs(ws.billing_day) / 3_600_000);
  return Math.floor(workspaceAiSaleMicrosSince(ws.id, fromHour) / 1e6);
}

/**
 * Hay con qué cobrar por el catálogo: la cuenta está suscrita a los TRES medidores
 * de tokens. Con alguno sin suscribir, ese consumo no se facturaría nunca (y el
 * presupuesto, que se estima con el mismo precio, no se agotaría).
 */
export function hasCatalogPrices(workspaceId: string): boolean {
  return ['ai_tokens_in', 'ai_tokens_cache_in', 'ai_tokens_out'].every((m) => meterUnitPrice(workspaceId, m) != null);
}

/**
 * Precio de venta del catálogo de la cuenta en céntimos por millón de tokens
 * (entrada, caché y salida); null si le falta algún medidor. Es el mismo precio
 * con el que se estima el presupuesto, para enseñárselo a quien va a consumir.
 */
export function catalogSalePerMtok(workspaceId: string): { inCentsMtok: number; cacheCentsMtok: number; outCentsMtok: number } | null {
  const per = (meter: string): number | null => {
    const pr = meterUnitPrice(workspaceId, meter);
    if (!pr) return null;
    return Math.round((pr.unitCents / (pr.unitSize > 1 ? pr.unitSize : 1)) * 1e6 * 10000) / 10000;
  };
  const inCentsMtok = per('ai_tokens_in');
  const cacheCentsMtok = per('ai_tokens_cache_in');
  const outCentsMtok = per('ai_tokens_out');
  if (inCentsMtok == null || cacheCentsMtok == null || outCentsMtok == null) return null;
  return { inCentsMtok, cacheCentsMtok, outCentsMtok };
}

/** Precio del modelo con el que cobrar por `cost_plus`; null si no tiene (entrada y salida a 0 = sin precio). */
export function costPlusPrice(model: string): AiModelPriceRow | null {
  const row = getModelPrice(model);
  if (!row || row.cost_micros_in <= 0 || row.cost_micros_out <= 0) return null;
  return row;
}

/** Tokens de UNA llamada al modelo, por tipo de tarifa. */
export interface AiUsage {
  in: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  out: number;
}
export const ZERO_USAGE: AiUsage = { in: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, out: 0 };

export function sumUsage(segments: AiUsage[]): AiUsage {
  return segments.reduce(
    (a, s) => ({ in: a.in + s.in, cacheRead: a.cacheRead + s.cacheRead, cacheWrite5m: a.cacheWrite5m + s.cacheWrite5m, cacheWrite1h: a.cacheWrite1h + s.cacheWrite1h, out: a.out + s.out }),
    { ...ZERO_USAGE },
  );
}

/**
 * Coste del proveedor (micro-céntimos, con fracción) de las llamadas de una
 * petición. El tramo de contexto largo se decide por llamada, con toda su
 * entrada (sin caché, leída y escrita), como lo tarifa el proveedor. Una
 * escritura de caché sin precio propio vale lo que recarga su proveedor sobre
 * la entrada (`cacheWriteFallback`: 1,25× y 2× en Anthropic, 1,25× y 2,5× en
 * OpenAI).
 */
export function providerCostMicros(row: AiModelPriceRow, segments: AiUsage[]): number {
  const [xCorta, xLarga] = cacheWriteFallback(providerOf(row.model));
  let total = 0;
  for (const s of segments) {
    const inputTotal = s.in + s.cacheRead + s.cacheWrite5m + s.cacheWrite1h;
    const long = row.long_threshold_tokens != null && row.long_threshold_tokens > 0 && inputTotal > row.long_threshold_tokens;
    const rIn = long ? row.long_cost_micros_in ?? row.cost_micros_in : row.cost_micros_in;
    const rOut = long ? row.long_cost_micros_out ?? row.cost_micros_out : row.cost_micros_out;
    const rCache = long
      ? row.long_cost_micros_cache ?? (row.cost_micros_in > 0 ? (row.cost_micros_cache * rIn) / row.cost_micros_in : row.cost_micros_cache)
      : row.cost_micros_cache;
    const rW5 = (long ? row.long_cost_micros_cache_write_5m : row.cost_micros_cache_write_5m) ?? rIn * xCorta;
    const rW1 = (long ? row.long_cost_micros_cache_write_1h : row.cost_micros_cache_write_1h) ?? rIn * xLarga;
    total += (s.in * rIn + s.cacheRead * rCache + s.cacheWrite5m * rW5 + s.cacheWrite1h * rW1 + s.out * rOut) / 1e6;
  }
  return total;
}

/**
 * Precio de venta a partir del coste con la MISMA semántica de margen que ya usa
 * `ai_model_prices` (y la calculadora «Beneficio por modelo»): margen sobre la
 * venta, venta = coste / (1 − margen/100). Un 30 % deja 30 de cada 100 de venta.
 */
export function saleFromCost(costMicros: number, marginPct: number): number {
  const m = Math.max(0, Math.min(95, marginPct || 0));
  return costMicros / (1 - m / 100);
}

/** Petición ya medida, lista para registrar y cobrar. */
export interface MeasuredAiRequest {
  workspace: WorkspaceRow;
  keyId: string;
  provider: AiProvider;
  model: string;
  /** El que pidió el cliente, si lo ha atendido su sustituto (`aialias.ts`). */
  pedido?: string;
  /** Una entrada por llamada al modelo (varias con `usage.iterations`). */
  segments: AiUsage[];
  requestId: string;
  estimated: boolean;
  /** Vía congelada al empezar la petición. */
  via: AiBillingMode;
  /** Clave incluida en el servicio, también congelado: se mide y gasta presupuesto, pero no se factura. */
  incluida: boolean;
}

/**
 * Registra el consumo de una petición en `ai_usage_hourly` (idempotente por
 * `requestId`) y acumula su precio de venta en la clave (guardarraíl del
 * presupuesto). Con `cost_plus`, este registro ES lo que se factura; con
 * `catalog`, se factura por los medidores y este registro sirve para informes.
 */
export function recordAiRequest(m: MeasuredAiRequest): { recorded: boolean; costMicros: number; saleMicros: number } {
  const t = sumUsage(m.segments);
  const row = getModelPrice(m.model) ?? null;
  const cost = row ? providerCostMicros(row, m.segments) : 0;
  let sale: number;
  let currency: string;
  if (m.via === 'cost_plus') {
    sale = row ? saleFromCost(cost, row.margin_pct) : 0;
    // Una subida por cambio de modelo no se cobra hasta que pasa su plazo de aviso.
    const respetado = m.pedido && m.pedido !== m.model ? precioRespetado(m.workspace.id, m.pedido) : null;
    const anterior = respetado ? costPlusPrice(respetado) : null;
    if (anterior && anterior.currency === row?.currency) sale = Math.min(sale, saleFromCost(providerCostMicros(anterior, m.segments), anterior.margin_pct));
    currency = row?.currency ?? getBillingProfile().currency;
  } else {
    sale = estimateBudgetCostCents(m.workspace.id, { in: t.in + t.cacheWrite5m + t.cacheWrite1h, cacheIn: t.cacheRead, out: t.out, total: 0 }) * 1e6;
    currency = getBillingProfile().currency;
  }
  const costMicros = Math.round(cost);
  const saleMicros = Math.round(sale);
  const recorded = recordAiUsageEvent({
    idempotencyKey: `gw:${m.provider}:${m.requestId}`,
    workspaceId: m.workspace.id,
    keyId: m.keyId,
    provider: m.provider,
    model: m.model,
    billing: m.via,
    incluida: m.incluida,
    currency: currency.toUpperCase(),
    tokensIn: t.in,
    tokensCacheRead: t.cacheRead,
    tokensCacheWrite5m: t.cacheWrite5m,
    tokensCacheWrite1h: t.cacheWrite1h,
    tokensOut: t.out,
    costMicros,
    saleMicros,
    estimated: m.estimated,
    ts: Date.now(),
  });
  if (recorded) {
    const whole = accrueSpendCents(m.keyId, saleMicros / 1e6);
    if (whole > 0) incrementWorkspaceApiKeySpend(m.keyId, whole);
  }
  return { recorded, costMicros, saleMicros };
}

/**
 * Traduce el `usage` de Anthropic a llamadas tarifables. Con `usage.iterations`
 * (compactación y otras llamadas internas) el uso de arriba no las incluye todas:
 * se suman las iteraciones, cada una con su propio tramo de contexto.
 */
export function anthropicSegments(u: any): AiUsage[] {
  if (!u || typeof u !== 'object') return [];
  const num = (x: unknown) => Math.max(0, Number(x ?? 0) || 0);
  const one = (x: any): AiUsage => {
    const written = num(x?.cache_creation_input_tokens);
    const cc = x?.cache_creation;
    let w5 = written;
    let w1 = 0;
    if (cc && typeof cc === 'object' && (cc.ephemeral_5m_input_tokens != null || cc.ephemeral_1h_input_tokens != null)) {
      w5 = num(cc.ephemeral_5m_input_tokens);
      w1 = num(cc.ephemeral_1h_input_tokens);
      // Desglose que no cuadra con el total: lo que falte se cobra como 5 min.
      if (w5 + w1 < written) w5 += written - w5 - w1;
    }
    return { in: num(x?.input_tokens), cacheRead: num(x?.cache_read_input_tokens), cacheWrite5m: w5, cacheWrite1h: w1, out: num(x?.output_tokens) };
  };
  if (Array.isArray(u.iterations) && u.iterations.length > 0) return u.iterations.map(one);
  return [one(u)];
}

/** Estimación grosera de tokens a partir de texto (≈ 4 caracteres por token). Solo para flujos cortados. */
export function estimateTokensFromChars(chars: number): number {
  return chars > 0 ? Math.ceil(chars / 4) : 0;
}

/**
 * Herramientas de Anthropic que se ejecutan en el CLIENTE (las paga el cliente
 * con su propia ejecución): sin `type`, `custom`, y las versiones de bash, editor
 * de texto, uso del ordenador y memoria. Las del servidor (búsqueda, lectura de
 * páginas, ejecución de código, MCP, asesor…) se cobran aparte, sin uso medible.
 */
function isClientTool(t: any): boolean {
  if (!t || typeof t !== 'object') return false;
  const type = t.type;
  if (type == null || type === 'custom') return true;
  return typeof type === 'string' && ['bash_', 'text_editor_', 'computer_', 'memory_'].some((p) => type.startsWith(p));
}

/**
 * Validación que falla cerrada: todo lo que cambia el precio de una petición de
 * Anthropic sin que el uso devuelto lo refleje se rechaza. Devuelve el motivo o null.
 */
export function anthropicRequestProblem(body: any, betaHeader: string | string[] | undefined): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'El cuerpo de la petición debe ser un objeto JSON.';
  if (typeof body.model !== 'string' || !body.model.trim()) return 'Falta el modelo en la petición.';
  if (body.speed !== undefined && body.speed !== 'standard') return 'El parámetro «speed» solo admite «standard» en este gateway.';
  if (body.fallbacks !== undefined) return 'El parámetro «fallbacks» no está disponible en este gateway.';
  if (body.inference_geo !== undefined && body.inference_geo !== 'global') return 'El parámetro «inference_geo» solo admite «global» en este gateway.';
  if (body.service_tier !== undefined && body.service_tier !== 'standard_only') return 'El parámetro «service_tier» solo admite «standard_only» en este gateway.';
  if (body.container !== undefined) return 'El parámetro «container» no está disponible en este gateway.';
  if (body.mcp_servers !== undefined) return 'El parámetro «mcp_servers» no está disponible en este gateway.';
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) return 'El parámetro «tools» debe ser una lista.';
    const bad = body.tools.find((t: any) => !isClientTool(t));
    if (bad) return `La herramienta «${String(bad?.type ?? bad?.name ?? '?')}» se ejecuta en el servidor del proveedor y no está disponible en este gateway.`;
  }
  const betas = parseBetas(betaHeader);
  const allowed = getAnthropicBetas();
  const badBeta = betas.find((b) => !allowed.includes(b));
  if (badBeta) return `La beta «${badBeta}» no está disponible en este gateway.`;
  return null;
}

/** Lista de betas de la cabecera `anthropic-beta` (separadas por comas, también repetida). */
export function parseBetas(h: string | string[] | undefined): string[] {
  const raw = Array.isArray(h) ? h.join(',') : h ?? '';
  return raw.split(',').map((b) => b.trim()).filter(Boolean);
}

// ---------- OpenAI ----------

/** API de OpenAI por la que llega una petición: cada una tiene su forma de cuerpo y de uso. */
export type OpenAIApi = 'chat' | 'responses';

/**
 * Traduce el `usage` de OpenAI a una llamada tarifable. Cada API lo da con sus
 * nombres: Chat Completions, `prompt_tokens` y `completion_tokens`; Responses,
 * `input_tokens` y `output_tokens`. En ambas la entrada total incluye lo leído
 * y lo escrito en caché, que se tarifan aparte y por eso se restan. La escritura
 * de 30 min ocupa la columna de escritura corta y la de 12 h, la larga; lo que
 * no venga desglosado se cobra como 30 min, que es la de por defecto.
 */
export function openaiSegments(u: any, api: OpenAIApi): AiUsage[] {
  if (!u || typeof u !== 'object') return [];
  const num = (x: unknown) => Math.max(0, Number(x ?? 0) || 0);
  const chat = api === 'chat';
  const total = num(chat ? u.prompt_tokens : u.input_tokens);
  const d = (chat ? u.prompt_tokens_details : u.input_tokens_details) ?? {};
  const cacheRead = Math.min(num(d.cached_tokens), total);
  const written = Math.min(num(d.cache_write_tokens), total - cacheRead);
  const w12h = Math.min(num(d.cache_write_tokens_details?.ttl_12h_tokens), written);
  return [{ in: total - cacheRead - written, cacheRead, cacheWrite5m: written - w12h, cacheWrite1h: w12h, out: num(chat ? u.completion_tokens : u.output_tokens) }];
}

/**
 * Herramientas que ejecuta el CLIENTE; el resto las ejecuta OpenAI y las cobra
 * aparte (por llamada o por sesión). La lectura de vídeo queda fuera aunque la
 * ejecute el cliente: su audio no se puede cobrar con la tarifa de texto.
 */
function isOpenAIClientTool(t: any, api: OpenAIApi, depth = 0): boolean {
  if (!t || typeof t !== 'object') return false;
  const type = t.type ?? 'function';
  if (type === 'function' || type === 'custom') return true;
  if (api === 'chat') return false;
  if (type === 'apply_patch' || type === 'computer' || type === 'computer_use_preview') return true;
  // Un espacio de nombres solo agrupa herramientas: valen si valen las de dentro.
  if (type === 'namespace') return depth < 2 && Array.isArray(t.tools) && t.tools.every((x: any) => isOpenAIClientTool(x, api, depth + 1));
  // Con contenedor, el shell corre en OpenAI (se cobra por sesión); en local, en el cliente.
  if (type === 'shell') return t.environment?.type === 'local';
  if (type === 'tool_search') return t.execution === 'client';
  return false;
}

const herramientaNoDisponible = (t: any): string =>
  `La herramienta «${String(t?.type ?? t?.name ?? '?')}» se ejecuta en el servidor del proveedor y no está disponible en este gateway.`;

/**
 * Herramientas que llegan DENTRO de la entrada de Responses y no en `tools`: un
 * elemento puede añadirlas a mitad de conversación (`additional_tools`), darlas
 * como resultado de una búsqueda (`tool_search_output`) o cambiarlas
 * (`configuration_update`, con `add`/`replace`). Pasan el mismo filtro que
 * `tools`; si no, cualquiera activaría por ahí las que ejecuta OpenAI. Se mira
 * todo elemento que traiga `tools`, sea del tipo que sea, y lo que no se
 * reconoce se rechaza.
 */
function openaiInputToolsProblem(item: any): string | null {
  const tools = item.tools;
  if (tools == null) return null;
  if (Array.isArray(tools)) {
    const bad = tools.find((t: any) => !isOpenAIClientTool(t, 'responses'));
    return bad === undefined ? null : herramientaNoDisponible(bad);
  }
  if (typeof tools !== 'object') return 'El campo «tools» de un elemento de la entrada no es válido.';
  for (const k of Object.keys(tools)) {
    // Quitar herramientas no cambia el precio.
    if (k === 'remove') continue;
    if ((k !== 'add' && k !== 'replace') || !Array.isArray(tools[k])) return `El cambio de herramientas «${k}» no está disponible en este gateway.`;
    for (const e of tools[k]) {
      if (e?.definition != null) {
        if (!isOpenAIClientTool(e.definition, 'responses')) return herramientaNoDisponible(e.definition);
        continue;
      }
      // Una referencia reactiva una herramienta ya declarada: solo las del cliente.
      const ref = e?.reference;
      if (!ref || typeof ref !== 'object' || !['function', 'custom', 'namespace'].includes(ref.type)) return herramientaNoDisponible(ref ?? e);
    }
  }
  return null;
}

/** Tipo de la primera parte de audio o de vídeo de una lista de contenido, o null. */
function openaiMediaPart(parts: unknown): string | null {
  if (!Array.isArray(parts)) return null;
  for (const p of parts) if (p && typeof p === 'object' && typeof p.type === 'string' && /audio|video/.test(p.type)) return p.type;
  return null;
}

/**
 * Audio o vídeo en lo que se envía (mensajes, entrada y resultados de
 * herramientas). OpenAI los cuenta con otra regla que el texto y el uso que
 * devuelve no basta para cobrarlos, así que no pasan.
 */
function openaiMediaProblem(body: any, api: OpenAIApi): string | null {
  const items = api === 'chat' ? body.messages : body.input;
  if (!Array.isArray(items)) return null;
  // La entrada de Responses puede ser también una lista directa de partes.
  let found = openaiMediaPart(items);
  for (const it of items) {
    if (found) break;
    if (!it || typeof it !== 'object') continue;
    found = openaiMediaPart(it.content) ?? openaiMediaPart(it.output) ?? (api === 'chat' && it.audio != null ? 'audio' : null);
  }
  return found ? `El contenido de tipo «${found}» (audio o vídeo) no está disponible en este gateway.` : null;
}

/**
 * Validación que falla cerrada para OpenAI: todo lo que cambia el precio de una
 * petición sin que el uso devuelto lo refleje se rechaza (otra velocidad, modo en
 * segundo plano con descuento, herramientas que ejecuta OpenAI, audio y vídeo…), y
 * también lo que usa estado guardado en la cuenta del operador que no se creó
 * por este gateway. Devuelve el motivo o null.
 */
export function openaiRequestProblem(body: any, api: OpenAIApi): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'El cuerpo de la petición debe ser un objeto JSON.';
  if (typeof body.model !== 'string' || !body.model.trim()) return 'Falta el modelo en la petición.';
  // `auto` es la velocidad configurada en el proyecto del operador: el gateway envía siempre `default`.
  if (body.service_tier != null && body.service_tier !== 'default' && body.service_tier !== 'auto') {
    return 'El parámetro «service_tier» solo admite «default» en este gateway.';
  }
  const noDisponibles = api === 'chat' ? ['web_search_options', 'audio', 'moderation'] : ['background_options', 'prompt', 'conversation', 'access_programs', 'moderation', 'storage_routing'];
  for (const k of noDisponibles) if (body[k] != null) return `El parámetro «${k}» no está disponible en este gateway.`;
  if (api === 'responses' && body.background != null && body.background !== false) return 'El parámetro «background» no está disponible en este gateway.';
  if (api === 'chat' && body.modalities != null && (!Array.isArray(body.modalities) || body.modalities.some((m: unknown) => m !== 'text'))) {
    return 'El parámetro «modalities» solo admite «text» en este gateway.';
  }
  if (body.tools != null) {
    if (!Array.isArray(body.tools)) return 'El parámetro «tools» debe ser una lista.';
    const bad = body.tools.find((t: any) => !isOpenAIClientTool(t, api));
    if (bad !== undefined) return herramientaNoDisponible(bad);
  }
  if (api === 'responses' && Array.isArray(body.input)) {
    for (const item of body.input) {
      const problem = item && typeof item === 'object' ? openaiInputToolsProblem(item) : null;
      if (problem) return problem;
    }
  }
  return openaiMediaProblem(body, api);
}

/** Claves de herramientas de Gemini sin tarifa medible por tokens (búsqueda, URL, ejecución, mapas). */
const GEMINI_UNMETERED_TOOLS = new Set([
  'googleSearch', 'google_search', 'googleSearchRetrieval', 'google_search_retrieval', 'urlContext', 'url_context',
  'codeExecution', 'code_execution', 'googleMaps', 'google_maps', 'web_search_options',
]);

/**
 * Busca herramientas de Gemini que se cobran aparte (por consulta, no por
 * token). Recorre las herramientas, su configuración y `extra_body`/`google` de
 * la ruta compatible con OpenAI; no mira el contenido de los mensajes.
 */
export function geminiUnmeteredTool(body: any): string | null {
  if (!body || typeof body !== 'object') return null;
  const walk = (v: any, depth: number): string | null => {
    if (depth > 8 || v == null || typeof v !== 'object') return null;
    if (Array.isArray(v)) {
      for (const x of v) {
        const hit = walk(x, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    for (const k of Object.keys(v)) {
      if (GEMINI_UNMETERED_TOOLS.has(k)) return k;
      // El esquema de una función propia puede tener un campo que se llame igual.
      if (k === 'function' || k === 'functionDeclarations' || k === 'function_declarations' || k === 'parameters') continue;
      if (k === 'type' && typeof v[k] === 'string' && GEMINI_UNMETERED_TOOLS.has(v[k])) return v[k];
      const hit = walk(v[k], depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  if (body.web_search_options !== undefined) return 'web_search_options';
  for (const k of ['tools', 'toolConfig', 'tool_config', 'extra_body', 'extraBody', 'google']) {
    const hit = walk(body[k], 0);
    if (hit) return hit;
  }
  return null;
}
