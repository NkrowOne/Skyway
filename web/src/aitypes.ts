// Tipos del gateway de IA con varios proveedores y cobro por modelo. En un fichero
// propio para no mezclarse con `types.ts`, que editan otras áreas a la vez.

export type AiBillingMode = 'catalog' | 'cost_plus';
export type AiProvider = 'gemini' | 'anthropic' | 'openai';

/** Proveedores en el orden en que se enseñan. */
export const AI_PROVIDERS: AiProvider[] = ['gemini', 'anthropic', 'openai'];

/** De dónde sale la tarifa de un modelo: fuente propia, página oficial de su proveedor o catálogo interno. */
export type AiPriceSource = 'propia' | 'google' | 'anthropic' | 'openai' | 'catálogo';

/**
 * Proveedor de un modelo por su nombre, con la misma regla que el servidor
 * (`aiproviders.ts`): sirve para los modelos permitidos que aún no tienen precio.
 */
export function providerOfModel(model: string): AiProvider {
  if (model.startsWith('claude-')) return 'anthropic';
  if (/^(?:gpt-|chatgpt-|codex-|o[0-9])/.test(model) || model === 'chat-latest') return 'openai';
  return 'gemini';
}

/** Estado de un proveedor en el gateway (`providers` de la configuración y de los precios). */
export interface AiProviderStatus {
  id: AiProvider;
  label: string;
  /** Hay clave del operador guardada; la clave nunca se devuelve. */
  hasKey: boolean;
  baseUrl: string;
}

/** Valores por defecto de las cuentas (los aplica el servidor). */
export interface AiAccountDefaults {
  maxKeys: number;
  accountBudgetCents: number | null;
  accountRateRpm: number | null;
  keyBudgetCents: number | null;
  keyRateRpm: number | null;
}

/** Parte de `GET /api/ai/gateway/config` del cobro por modelo y de los límites. */
export interface AiProvidersConfig {
  providers: AiProviderStatus[];
  anthropicBetas: string[];
  billingMode: AiBillingMode;
  accountDefaults: AiAccountDefaults;
  /** Lo máximo que se gasta al mes con las claves del operador, sumando todas las cuentas. */
  topeTotal: { topeCents: number; gastoCents: number; alcanzado: boolean };
}

/** Tarifa de lista de Anthropic (USD por millón de tokens). */
export interface AnthropicListPrice {
  in: number;
  out: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  long?: { threshold: number; in: number; out: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number };
}

/** Fila de precio por modelo con las columnas del cobro por modelo (céntimos por millón de tokens). */
export interface AiModelPriceFull {
  model: string;
  provider: AiProvider;
  currency: string;
  margin_pct: number;
  cost_cents_mtok_in: number;
  cost_cents_mtok_cache: number;
  cost_cents_mtok_out: number;
  cost_cents_mtok_cache_write_5m: number | null;
  cost_cents_mtok_cache_write_1h: number | null;
  long_threshold_tokens: number | null;
  long_cost_cents_mtok_in: number | null;
  long_cost_cents_mtok_cache: number | null;
  long_cost_cents_mtok_out: number | null;
  long_cost_cents_mtok_cache_write_5m: number | null;
  long_cost_cents_mtok_cache_write_1h: number | null;
  source: 'auto' | 'manual';
  synced_at: number | null;
  updated_at: number;
  list_source: {
    provider: AiProvider;
    date: string;
    fxRate: number;
    currency: string;
    source?: AiPriceSource;
    usd: unknown;
  } | null;
  list_loaded_at: number | null;
}

export interface AiModelPricesFull {
  models: AiModelPriceFull[];
  anthropic_list_usd: Record<string, AnthropicListPrice>;
  anthropic_list_date: string;
  billing_currency: string;
  sync: { defaultMarginPct: number; currency: string };
  providers: AiProviderStatus[];
}

export interface AnthropicLoadResult {
  loaded: string[];
  unknown: string[];
  currency: string;
  fxRate: number;
  date: string;
  source: 'propia' | 'anthropic' | 'catálogo';
}

/** Ajustes de IA de una cuenta (`/api/workspaces/:id/ai/settings`). */
export interface WorkspaceAiSettings {
  enabled: boolean;
  billingMode: AiBillingMode | null;
  effectiveBillingMode: AiBillingMode;
  globalBillingMode: AiBillingMode;
  budgetCentsMonth: number | null;
  rateLimitRpm: number | null;
  effectiveBudgetCentsMonth: number | null;
  effectiveRateLimitRpm: number | null;
  spendCentsCycle: number;
  cycleStart: number;
  liveKeys: number;
  maxKeys: number;
  catalogReady: boolean;
  geminiConfigured: boolean;
  anthropicConfigured: boolean;
  openaiConfigured: boolean;
}

/** Consumo de IA por modelo (contrato §4). */
export interface AiUsageSummary {
  from: number;
  to: number;
  currency: string;
  totals: { requests: number; costCents: number; saleCents: number };
  byModel: {
    provider: AiProvider;
    model: string;
    requests: number;
    tokensIn: number;
    tokensCached: number;
    tokensCacheWrite: number;
    tokensOut: number;
    costCents: number;
    saleCents: number;
    billing: AiBillingMode | 'included';
  }[];
  byWorkspace?: { workspaceId: string; name: string; requests: number; costCents: number; saleCents: number }[];
}

export const BILLING_MODE_LABEL: Record<AiBillingMode | 'included', string> = {
  catalog: 'Catálogo (medidores)',
  cost_plus: 'Coste + margen por modelo',
  included: 'Incluida en el servicio',
};

export const PROVIDER_LABEL: Record<AiProvider, string> = { gemini: 'Gemini', anthropic: 'Anthropic', openai: 'OpenAI' };
/** Empresa que publica la tarifa de cada proveedor. */
export const PROVIDER_VENDOR: Record<AiProvider, string> = { gemini: 'Google', anthropic: 'Anthropic', openai: 'OpenAI' };
/** Duración de las dos escrituras de caché que tarifa cada proveedor (corta y larga). */
export const CACHE_WRITE_LABEL: Record<AiProvider, { corta: string; larga: string }> = {
  gemini: { corta: '5 min', larga: '1 h' },
  anthropic: { corta: '5 min', larga: '1 h' },
  openai: { corta: '30 min', larga: '12 h' },
};
/**
 * Cuántas veces la entrada vale cada escritura de caché cuando no se escribe su
 * precio. Los mismos valores que aplica el servidor al cobrar
 * (`cacheWrite` en `server/src/aiproviders.ts`): si cambian allí, cambian aquí.
 */
export const CACHE_WRITE_FALLBACK: Record<AiProvider, { corta: string; larga: string }> = {
  gemini: { corta: '1,25', larga: '2' },
  anthropic: { corta: '1,25', larga: '2' },
  openai: { corta: '1,25', larga: '2,5' },
};

// ---------- IA del proyecto ----------

export type ProjectAiReason =
  | 'no_workspace' | 'no_gateway' | 'no_panel_url' | 'not_enabled' | 'suspended'
  | 'self_service_disabled' | 'account_inactive' | 'forbidden' | 'not_billable';

/** `GET /ai/availability`: ¿puede el usuario actual activar la IA en un proyecto? */
export interface AiAvailability {
  /** Hay pasarela utilizable: algún proveedor configurado y dirección pública del panel conocida. */
  available: boolean;
  /** El usuario actual puede activarla (administrador en cualquier proyecto con cuenta; propietario en los de su cuenta con la IA activada). */
  canActivate: boolean;
  reason: ProjectAiReason | null;
  /** Motivo ya redactado para enseñar; null si puede. */
  reasonText: string | null;
}

export interface ProjectAiView {
  /** El proyecto tiene una clave viva (activa o suspendida). */
  enabled: boolean;
  canManage: boolean;
  canActivate: boolean;
  reason: ProjectAiReason | null;
  reasonText: string | null;
  isAdmin: boolean;
  account: { id: string; name: string; aiEnabled: boolean; billingMode: AiBillingMode } | null;
  key: {
    id: string;
    prefix: string;
    status: 'active' | 'suspended';
    /** Su consumo va en el servicio contratado: se mide, pero no se factura. */
    included: boolean;
    budgetCentsMonth: number | null;
    spendCentsCycle: number;
    rateLimitRpm: number | null;
    lastUsedAt: number | null;
    createdAt: number;
  } | null;
  /** Variables que Skyway inyecta en los servicios del proyecto. `value` null = secreto (la clave). */
  variables: { name: string; value: string | null }[];
  endpoints: { gemini: string | null; openai: string | null; anthropic: string | null };
  providers: { provider: AiProvider; configured: boolean; billable: boolean; models: number; problem: string | null }[];
  /** Tarifa de venta vigente por modelo, en céntimos por millón de tokens (con decimales). */
  prices: { provider: AiProvider; model: string; currency: string; inCentsMtok: number; cacheCentsMtok: number; outCentsMtok: number }[];
  /** Nota cuando Gemini se cobra por el catálogo (no hay tarifa por modelo). */
  pricesNote: string | null;
  /** Última actualización automática de la tarifa (ms). */
  pricesUpdatedAt: number | null;
  services: { id: string; name: string; deployed: boolean; pending: boolean }[];
  usage: {
    cycleStart: number;
    cycleEnd: number;
    currency: string;
    requests: number;
    saleCents: number;
    /** Solo llega al administrador. */
    costCents?: number;
    byModel: {
      provider: AiProvider;
      model: string;
      requests: number;
      tokensIn: number;
      tokensCached: number;
      tokensOut: number;
      saleCents: number;
      costCents?: number;
    }[];
    /** `day` = 'YYYY-MM-DD'. */
    byDay: { day: string; requests: number; saleCents: number }[];
  };
}

/** Resultado de activar la IA al crear un proyecto (`POST /projects` con `ai: true`). */
export type ProjectAiCreateResult =
  | { ok: true; key: string; notices: string[] }
  | { ok: false; error: string; code: string };
