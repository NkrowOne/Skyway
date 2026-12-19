// Tipos del gateway de IA con dos proveedores y cobro por modelo. En un fichero
// propio para no mezclarse con `types.ts`, que editan otras áreas a la vez.

export type AiBillingMode = 'catalog' | 'cost_plus';
export type AiProvider = 'gemini' | 'anthropic';

/** Valores por defecto de las cuentas (los aplica el servidor). */
export interface AiAccountDefaults {
  maxKeys: number;
  accountBudgetCents: number | null;
  accountRateRpm: number | null;
  keyBudgetCents: number | null;
  keyRateRpm: number | null;
}

/** Parte de `GET /api/ai/gateway/config` que añade el segundo proveedor. */
export interface AiProvidersConfig {
  hasAnthropicKey: boolean;
  anthropicBetas: string[];
  billingMode: AiBillingMode;
  accountDefaults: AiAccountDefaults;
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
  list_source: { provider: string; date: string; usd: AnthropicListPrice; fxRate: number; currency: string } | null;
  list_loaded_at: number | null;
}

export interface AiModelPricesFull {
  models: AiModelPriceFull[];
  anthropic_list_usd: Record<string, AnthropicListPrice>;
  anthropic_list_date: string;
  billing_currency: string;
  sync: { defaultMarginPct: number; currency: string };
}

export interface AnthropicLoadResult {
  loaded: string[];
  unknown: string[];
  currency: string;
  fxRate: number;
  date: string;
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
    billing: AiBillingMode;
  }[];
  byWorkspace?: { workspaceId: string; name: string; requests: number; costCents: number; saleCents: number }[];
}

export const BILLING_MODE_LABEL: Record<AiBillingMode, string> = {
  catalog: 'Catálogo (medidores)',
  cost_plus: 'Coste + margen por modelo',
};

export const PROVIDER_LABEL: Record<AiProvider, string> = { gemini: 'Gemini', anthropic: 'Anthropic' };
