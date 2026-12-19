/**
 * Tarifa de Anthropic como catálogo interno fechado. A diferencia de Gemini, no
 * se descarga: Anthropic no publica una tarifa legible por máquina, así que la
 * administración la carga a mano con «Cargar tarifas de Anthropic» y un tipo de
 * cambio que escribe ella misma (nunca un valor oculto). Cada fila guarda la
 * tarifa de origen y la fecha, para que se vea de dónde sale el coste. Todo es
 * editable después: las tarifas cambian y esta tabla envejece.
 */
import { getModelPrice, setModelPrice, setModelPriceExtras } from './db';
import { getAllowedModels, setAllowedModels } from './aigateway';

/** Fecha de la tarifa recogida aquí (USD por millón de tokens). */
export const ANTHROPIC_LIST_DATE = '2026-11-03';

/** Tarifa de lista de un modelo de Anthropic (USD/Mtok). */
export interface AnthropicListPrice {
  in: number;
  out: number;
  /** Lectura de caché. */
  cacheRead: number;
  /** Escritura de caché de 5 min (1,25× la entrada) y de 1 h (2× la entrada). */
  cacheWrite5m: number;
  cacheWrite1h: number;
  /** Tramo de contexto largo: se aplica cuando la entrada de la petición supera `threshold` tokens. */
  long?: { threshold: number; in: number; out: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number };
}

/** Escrituras de caché estándar a partir de la entrada; la lectura, la indicada o 0,1×. */
function tarifa(input: number, output: number, cacheRead = input * 0.1): AnthropicListPrice {
  return { in: input, out: output, cacheRead, cacheWrite5m: input * 1.25, cacheWrite1h: input * 2 };
}

const haiku55Corto = tarifa(0.1, 0.5);
const haiku55Largo = tarifa(0.5, 2.5);

/**
 * Ids exactos, sin sufijo de fecha: son los que acepta la API y los que el
 * gateway exige en la petición.
 */
export const ANTHROPIC_LIST_USD: Record<string, AnthropicListPrice> = {
  'claude-fable-5-2': tarifa(8, 40, 0.2),
  'claude-fable-5-1': tarifa(10, 50, 0.25),
  'claude-fable-5': tarifa(10, 50),
  'claude-opus-5-5': tarifa(4, 20, 0.2),
  'claude-opus-5': tarifa(5, 25),
  'claude-opus-4-8': tarifa(5, 25),
  'claude-opus-4-7': tarifa(5, 25),
  'claude-opus-4-6': tarifa(5, 25),
  'claude-sonnet-5-5': tarifa(2, 10, 0.1),
  'claude-sonnet-5': tarifa(2, 10),
  'claude-sonnet-4-6': tarifa(3, 15),
  'claude-haiku-5-5': { ...haiku55Corto, long: { threshold: 100_000, ...haiku55Largo } },
  'claude-haiku-4-5': tarifa(1, 5),
};

export interface AnthropicLoadInput {
  /** Unidades de la moneda de facturación por 1 USD. Obligatorio: lo escribe la administración. */
  fxRate: number;
  /** Moneda en la que se guarda el coste (la de facturación). */
  currency: string;
  /** Margen (sobre venta) para los modelos que aún no tienen fila; los existentes conservan el suyo. */
  defaultMarginPct: number;
  /** Añadir los modelos cargados a la lista de modelos permitidos. */
  allow: boolean;
  /** Solo estos modelos (por defecto, todo el catálogo). */
  models?: string[];
}

export interface AnthropicLoadResult {
  loaded: string[];
  unknown: string[];
  currency: string;
  fxRate: number;
  date: string;
}

/**
 * Rellena `ai_model_prices` con la tarifa de Anthropic convertida a la moneda de
 * facturación. Es una acción explícita de la administración: sobrescribe el
 * coste (también uno manual) pero conserva el margen de cada modelo.
 */
export function loadAnthropicPrices(input: AnthropicLoadInput): AnthropicLoadResult {
  const fx = input.fxRate;
  const currency = input.currency.toUpperCase();
  // USD/Mtok → micro-céntimos/Mtok en la moneda de facturación.
  const micros = (usd: number) => Math.round(usd * fx * 100 * 1e6);
  const wanted = input.models?.length ? input.models : Object.keys(ANTHROPIC_LIST_USD);
  const loaded: string[] = [];
  const unknown: string[] = [];
  const at = Date.now();
  for (const model of wanted) {
    const list = ANTHROPIC_LIST_USD[model];
    if (!list) {
      unknown.push(model);
      continue;
    }
    const prev = getModelPrice(model);
    setModelPrice({
      model,
      cost_micros_in: micros(list.in),
      cost_micros_cache: micros(list.cacheRead),
      cost_micros_out: micros(list.out),
      margin_pct: prev?.margin_pct ?? input.defaultMarginPct,
      currency,
      source: 'manual', // la sincronización de Google nunca la toca
      synced_at: null,
    });
    setModelPriceExtras(model, {
      provider: 'anthropic',
      cost_micros_cache_write_5m: micros(list.cacheWrite5m),
      cost_micros_cache_write_1h: micros(list.cacheWrite1h),
      long_threshold_tokens: list.long?.threshold ?? null,
      long_cost_micros_in: list.long ? micros(list.long.in) : null,
      long_cost_micros_cache: list.long ? micros(list.long.cacheRead) : null,
      long_cost_micros_out: list.long ? micros(list.long.out) : null,
      long_cost_micros_cache_write_5m: list.long ? micros(list.long.cacheWrite5m) : null,
      long_cost_micros_cache_write_1h: list.long ? micros(list.long.cacheWrite1h) : null,
      list_source: JSON.stringify({ provider: 'anthropic', date: ANTHROPIC_LIST_DATE, usd: list, fxRate: fx, currency }),
      list_loaded_at: at,
    });
    loaded.push(model);
  }
  if (input.allow && loaded.length) {
    const allowed = getAllowedModels();
    const missing = loaded.filter((m) => !allowed.includes(m));
    if (missing.length) setAllowedModels([...allowed, ...missing]);
  }
  return { loaded, unknown, currency, fxRate: fx, date: ANTHROPIC_LIST_DATE };
}
