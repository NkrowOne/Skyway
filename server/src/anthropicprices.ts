/**
 * Tarifa de Anthropic. Se lee de su página oficial de precios (la versión en
 * Markdown, que es estable y legible por máquina) y, sin conexión, del catálogo
 * interno fechado de este fichero. La sincronización de `aiprices.ts` la aplica
 * sola junto con la de Gemini; «Cargar tarifas de Anthropic» hace lo mismo a
 * petición. Cada fila guarda la tarifa de origen y la fecha, para que se vea de
 * dónde sale el coste. Todo es editable después: un coste escrito a mano manda
 * sobre el automático.
 */
import { getModelPrice, setModelPrice, setModelPriceExtras } from './db';
import { getAllowedModels, setAllowedModels } from './aigateway';
import type { AiModelPriceRow } from './types';

/** Página oficial de precios en Markdown. */
export const ANTHROPIC_PRICING_URL = 'https://platform.claude.com/docs/en/about-claude/pricing.md';

/** Fecha de la tarifa recogida aquí (USD por millón de tokens). */
export const ANTHROPIC_LIST_DATE = '2026-12-22';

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

/** De dónde sale la tarifa aplicada. */
export type AnthropicSource = 'propia' | 'anthropic' | 'catálogo';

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
  'claude-opus-5-6': tarifa(4, 20, 0.2),
  'claude-opus-5-5': tarifa(4, 20, 0.2),
  'claude-opus-5': tarifa(5, 25),
  'claude-opus-4-8': tarifa(5, 25),
  'claude-opus-4-7': tarifa(5, 25),
  'claude-opus-4-6': tarifa(5, 25),
  'claude-sonnet-5-6': tarifa(2, 10, 0.1),
  'claude-sonnet-5-5': tarifa(2, 10, 0.1),
  'claude-sonnet-5': tarifa(2, 10),
  'claude-sonnet-4-6': tarifa(3, 15),
  'claude-haiku-5-5': { ...haiku55Corto, long: { threshold: 100_000, ...haiku55Largo } },
  'claude-haiku-4-5': tarifa(1, 5),
};

// ---------- lectura de la página oficial ----------

/** Importe en dólares de una celda («$0.20 / MTok<sup>1</sup>» → 0.2). */
function usd(cell: string | undefined): number | null {
  const m = /\$\s*([0-9]+(?:\.[0-9]+)?)/.exec(cell ?? '');
  if (!m) return null;
  const n = Number(m[1]);
  // Misma cota de cordura que la tarifa de Google: fuera de rango es un fallo de lectura.
  return Number.isFinite(n) && n > 0 && n <= 1000 ? n : null;
}

/** Celdas de una fila de tabla Markdown («| a | b |» → ['a', 'b']). */
function celdas(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

/**
 * Nombre comercial → id de la API («Claude Opus 5.5» → `claude-opus-5-5`). Los
 * paréntesis («limited availability», «retired…», el tramo de Haiku) y los
 * enlaces no forman parte del nombre.
 */
function modelId(name: string): string | null {
  const id = name
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]*>/g, '')
    .replace(/\(.*$/, '')
    .replace(/\*/g, '')
    .trim()
    .toLowerCase()
    .replace(/[.\s]+/g, '-');
  return /^claude-[a-z]+(?:-[a-z0-9]+)+$/.test(id) ? id : null;
}

/** Tramo por tamaño del prompt de una fila («for prompts over 100,000 tokens»). */
function tramo(name: string): { kind: 'corto' | 'largo'; threshold: number } | null {
  const m = /prompts?\s+(up to|over|above|under|below)\s+([0-9][0-9,.]*)\s*(k)?\s*tokens/i.exec(name);
  if (!m) return null;
  const n = Number(m[2].replace(/[,.]/g, '')) * (m[3] ? 1000 : 1);
  if (!Number.isFinite(n) || n <= 0) return null;
  return { kind: /over|above/i.test(m[1]) ? 'largo' : 'corto', threshold: n };
}

/**
 * Lee la tabla «Model pricing» de la página de Anthropic: una fila por modelo
 * con entrada, escrituras de caché de 5 min y 1 h, lectura de caché y salida.
 * Las columnas se localizan por el texto de la cabecera, no por posición. Es
 * contenido ajeno: una fila que no se entiende entera se descarta, y un modelo
 * con tramo largo pero sin tramo corto también.
 */
export function parseAnthropicPricingMarkdown(md: string): Record<string, AnthropicListPrice> {
  const out: Record<string, AnthropicListPrice> = {};
  const largos = new Map<string, { threshold: number; price: AnthropicListPrice }>();
  const lines = md.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().startsWith('|')) continue;
    const head = celdas(lines[i]).map((c) => c.toLowerCase());
    const col = {
      model: head.findIndex((c) => c === 'model'),
      in: head.findIndex((c) => c.includes('base input')),
      w5: head.findIndex((c) => c.includes('5m cache write')),
      w1: head.findIndex((c) => c.includes('1h cache write')),
      read: head.findIndex((c) => c.includes('cache hit')),
      out: head.findIndex((c) => c.includes('output token')),
    };
    // Solo la tabla principal tiene las seis columnas (las de batch o de modo
    // rápido tienen otras): así no se confunde una tarifa con descuento con la de lista.
    if (Object.values(col).some((idx) => idx < 0)) continue;
    for (i += 1; i < lines.length && lines[i].trim().startsWith('|'); i++) {
      const row = celdas(lines[i]);
      if (row.every((c) => /^:?-+:?$/.test(c))) continue; // separador de cabecera
      const id = modelId(row[col.model] ?? '');
      const price = {
        in: usd(row[col.in]),
        out: usd(row[col.out]),
        cacheRead: usd(row[col.read]),
        cacheWrite5m: usd(row[col.w5]),
        cacheWrite1h: usd(row[col.w1]),
      };
      if (!id || Object.values(price).some((v) => v == null)) continue;
      const completo = price as AnthropicListPrice;
      const t = tramo(row[col.model]);
      if (t?.kind === 'largo') largos.set(id, { threshold: t.threshold, price: completo });
      else out[id] ??= completo;
    }
  }
  for (const [id, largo] of largos) {
    if (out[id]) out[id] = { ...out[id], long: { threshold: largo.threshold, ...largo.price } };
  }
  return out;
}

// ---------- escritura en `ai_model_prices` ----------

/** USD/Mtok → micro-céntimos/Mtok en la moneda de facturación. */
const aMicros = (usdMtok: number, fx: number) => Math.round(usdMtok * fx * 100 * 1e6);

/** Columnas de coste de una tarifa ya convertida (las básicas y las del cobro por modelo). */
function columnas(list: AnthropicListPrice, fx: number) {
  const m = (v: number) => aMicros(v, fx);
  return {
    cost_micros_in: m(list.in),
    cost_micros_cache: m(list.cacheRead),
    cost_micros_out: m(list.out),
    cost_micros_cache_write_5m: m(list.cacheWrite5m),
    cost_micros_cache_write_1h: m(list.cacheWrite1h),
    long_threshold_tokens: list.long?.threshold ?? null,
    long_cost_micros_in: list.long ? m(list.long.in) : null,
    long_cost_micros_cache: list.long ? m(list.long.cacheRead) : null,
    long_cost_micros_out: list.long ? m(list.long.out) : null,
    long_cost_micros_cache_write_5m: list.long ? m(list.long.cacheWrite5m) : null,
    long_cost_micros_cache_write_1h: list.long ? m(list.long.cacheWrite1h) : null,
  };
}

/** La fila ya tiene exactamente esta tarifa en esta moneda (no hay nada que escribir). */
export function anthropicRowUpToDate(row: AiModelPriceRow, list: AnthropicListPrice, fx: number, currency: string): boolean {
  if (row.currency !== currency) return false;
  const next = columnas(list, fx) as Record<string, number | null>;
  const prev = row as unknown as Record<string, number | null | undefined>;
  return Object.keys(next).every((k) => (prev[k] ?? null) === next[k]);
}

/**
 * Fila cargada con «Cargar tarifas de Anthropic» antes de que existiera la
 * sincronización automática: quedaba como `manual` solo para que la de Google no
 * la tocara. Si su coste sigue siendo el de la tarifa que se cargó (nadie lo ha
 * corregido a mano), la mantiene la sincronización como a cualquier fila `auto`.
 */
export function anthropicRowIsLegacyAuto(row: AiModelPriceRow): boolean {
  if (row.source !== 'manual' || !row.list_source) return false;
  try {
    const src = JSON.parse(row.list_source) as { provider?: string; usd?: AnthropicListPrice; fxRate?: number };
    if (src.provider !== 'anthropic' || !src.usd || !(Number(src.fxRate) > 0)) return false;
    const fx = Number(src.fxRate);
    return (
      row.cost_micros_in === aMicros(src.usd.in, fx) &&
      row.cost_micros_cache === aMicros(src.usd.cacheRead, fx) &&
      row.cost_micros_out === aMicros(src.usd.out, fx)
    );
  } catch {
    return false;
  }
}

/** Escribe el coste de un modelo de Anthropic. El margen es del operador: se conserva. */
export function writeAnthropicPrice(
  model: string,
  list: AnthropicListPrice,
  o: { fxRate: number; currency: string; defaultMarginPct: number; source: AnthropicSource; date: string; at: number },
): void {
  const prev = getModelPrice(model);
  const cols = columnas(list, o.fxRate);
  setModelPrice({
    model,
    cost_micros_in: cols.cost_micros_in,
    cost_micros_cache: cols.cost_micros_cache,
    cost_micros_out: cols.cost_micros_out,
    margin_pct: prev?.margin_pct ?? o.defaultMarginPct,
    currency: o.currency,
    // `auto`: la sincronización diaria la mantiene al día con la tarifa vigente.
    source: 'auto',
    synced_at: o.at,
  });
  setModelPriceExtras(model, {
    provider: 'anthropic',
    cost_micros_cache_write_5m: cols.cost_micros_cache_write_5m,
    cost_micros_cache_write_1h: cols.cost_micros_cache_write_1h,
    long_threshold_tokens: cols.long_threshold_tokens,
    long_cost_micros_in: cols.long_cost_micros_in,
    long_cost_micros_cache: cols.long_cost_micros_cache,
    long_cost_micros_out: cols.long_cost_micros_out,
    long_cost_micros_cache_write_5m: cols.long_cost_micros_cache_write_5m,
    long_cost_micros_cache_write_1h: cols.long_cost_micros_cache_write_1h,
    list_source: JSON.stringify({ provider: 'anthropic', date: o.date, source: o.source, usd: list, fxRate: o.fxRate, currency: o.currency }),
    list_loaded_at: o.at,
  });
}

export interface AnthropicLoadInput {
  /** Unidades de la moneda de facturación por 1 USD. */
  fxRate: number;
  /** Moneda en la que se guarda el coste (la de facturación). */
  currency: string;
  /** Margen (sobre venta) para los modelos que aún no tienen fila; los existentes conservan el suyo. */
  defaultMarginPct: number;
  /** Añadir los modelos cargados a la lista de modelos permitidos. */
  allow: boolean;
  /** Solo estos modelos (por defecto, todo el catálogo). */
  models?: string[];
  /** Tarifa que se aplica y de dónde sale (por defecto, el catálogo interno). */
  prices?: Record<string, AnthropicListPrice>;
  source?: AnthropicSource;
  date?: string;
}

export interface AnthropicLoadResult {
  loaded: string[];
  unknown: string[];
  currency: string;
  fxRate: number;
  date: string;
  source: AnthropicSource;
}

/**
 * Rellena `ai_model_prices` con la tarifa de Anthropic convertida a la moneda de
 * facturación. Es una acción explícita de la administración: sobrescribe el
 * coste (también uno manual) pero conserva el margen de cada modelo. Por defecto
 * carga los modelos del catálogo interno, que son los vigentes; con `models` se
 * puede pedir cualquier otro que tenga tarifa.
 */
export function loadAnthropicPrices(input: AnthropicLoadInput): AnthropicLoadResult {
  const prices = input.prices ?? ANTHROPIC_LIST_USD;
  const source = input.source ?? 'catálogo';
  const date = input.date ?? ANTHROPIC_LIST_DATE;
  const currency = input.currency.toUpperCase();
  const wanted = input.models?.length ? input.models : Object.keys(ANTHROPIC_LIST_USD).filter((m) => prices[m]);
  const loaded: string[] = [];
  const unknown: string[] = [];
  const at = Date.now();
  for (const model of wanted) {
    const list = prices[model];
    if (!list) {
      unknown.push(model);
      continue;
    }
    writeAnthropicPrice(model, list, { fxRate: input.fxRate, currency, defaultMarginPct: input.defaultMarginPct, source, date, at });
    loaded.push(model);
  }
  if (input.allow && loaded.length) {
    const allowed = getAllowedModels();
    const missing = loaded.filter((m) => !allowed.includes(m));
    if (missing.length) setAllowedModels([...allowed, ...missing]);
  }
  return { loaded, unknown, currency, fxRate: input.fxRate, date, source };
}
