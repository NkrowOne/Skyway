/**
 * Precios de los modelos de IA autoactualizables. `ai_model_prices` guarda lo que
 * cada proveedor (Google, Anthropic y OpenAI) nos cobra por modelo; si esa cifra
 * se queda congelada, el margen y el precio de venta mienten. Este módulo la
 * refresca con la tarifa vigente de todos los proveedores y recalcula el PVP con
 * el margen que ya tenga cada modelo (el margen es del operador: nunca se toca).
 *
 * Tres fuentes, por orden: la que configure el operador (un JSON propio), la
 * página oficial de precios de cada proveedor y el catálogo interno (con fecha)
 * como red de seguridad sin conexión. Regla dura: **nunca se inventa un precio**.
 * El modelo que no aparece en ninguna fuente se queda exactamente como estaba y
 * se reporta como «sin tarifa». Un precio puesto a mano tampoco se pisa (queda
 * `manual`).
 *
 * Los modelos con tarifa conocida que aún no están permitidos se ofrecen con su
 * precio (`getAvailableModels`), sean del proveedor que sean: permitirlos es
 * decisión del operador, pero no tiene que ir a buscar el nombre ni el precio.
 *
 * Los tres proveedores pasan por el mismo camino: una lectura (`Lectura`) por
 * proveedor con la tarifa en el formato común `ListPrice`. Lo único propio de
 * cada uno es cómo se lee su página y qué catálogo tiene (`FUENTES`).
 */
import { estaSustituido, sustituciones } from './aialias';
import { auditSystem } from './audit';
import { getModelPrice, getSetting, listModelPrices, setModelPrice, setModelPriceExtras, setSetting } from './db';
import {
  AI_PROVIDERS, getAllowedModels, getGeminiBaseUrl, getProviderApiKey, getProviderBaseUrl, providerLabel, providerOf, setAllowedModels,
} from './aigateway';
import type { AiProvider } from './aigateway';
import {
  ANTHROPIC_LIST_DATE, ANTHROPIC_LIST_USD, ANTHROPIC_PRICING_URL, anthropicRowIsLegacyAuto, anthropicRowUpToDate, loadAnthropicPrices,
  parseAnthropicPricingMarkdown, writeAnthropicPrice,
} from './anthropicprices';
import type { AnthropicListPrice, AnthropicLoadResult, AnthropicSource } from './anthropicprices';
import { getBillingProfile } from './company';
import { esModeloDeTextoOpenAI, leerPaginaOpenAI, OPENAI_LIST_DATE, OPENAI_LIST_USD, OPENAI_PRICING_URL } from './openaiprices';
import type { AiModelPriceRow } from './types';
import { safeParse } from './util';

/** Tarifa de lista en USD por millón de tokens. */
export interface ListPrice {
  in: number;
  /** Lectura de caché. */
  cache: number;
  out: number;
  /**
   * Escritura de caché corta y larga: 5 min y 1 h en Anthropic, 30 min y 12 h en
   * OpenAI (Gemini no la cobra por token). Sin dato vale el recargo del
   * proveedor sobre la entrada (`cacheWriteFallback`).
   */
  cacheWrite5m?: number;
  cacheWrite1h?: number;
  /** Tramo de contexto largo: la tarifa cuando la entrada de la petición supera `threshold` tokens. */
  long?: { threshold: number; in: number; cache: number; out: number; cacheWrite5m?: number; cacheWrite1h?: number };
}

/**
 * Página oficial de Google en Markdown. La versión HTML ya no trae las tablas
 * (se pintan en el navegador), así que la legible por máquina es esta.
 */
export const GOOGLE_PRICING_URL = 'https://ai.google.dev/gemini-api/docs/pricing.md.txt';
/**
 * Google ha mudado la documentación a AI Studio y la dirección de arriba ya solo
 * redirige. Si un día deja de hacerlo, se lee de la nueva en vez de quedarse
 * (en silencio) con el catálogo.
 */
export const GOOGLE_PRICING_URL_ALT = 'https://aistudio.google.com/docs/pricing.md';
/** Referencia del BCE (sin clave ni registro) para convertir la tarifa a la moneda del operador. */
const FX_URL = 'https://api.frankfurter.app/latest';
const FETCH_TIMEOUT_MS = 15_000;
/** Periodo del refresco automático. Los proveedores no cambian la tarifa a diario. */
export const SYNC_INTERVAL_MS = 24 * 3600_000;
/** Al emitir una clave se da por buena una tarifa leída hace menos de esto. */
const FRESH_MS = 3600_000;
/** Tras un intento fallido no se vuelve a salir a internet por cada clave que se emita. */
const RETRY_MS = 5 * 60_000;
/** Lo máximo que una emisión de clave espera a la tarifa (si tarda más, sigue en segundo plano). */
const ISSUE_WAIT_MS = 8_000;

/**
 * `SKYWAY_AI_PRICES_SYNC=off`: las tarifas no salen a internet. No hay refrescos
 * automáticos (tic diario, emisión de claves) y las acciones explícitas
 * («Actualizar ahora», «Permitir», «Cargar tarifas de Anthropic») usan solo el catálogo
 * interno y el tipo de cambio guardado o escrito. Para instalaciones sin salida
 * y para las pruebas. Se lee en cada llamada.
 */
const sinRed = (): boolean => process.env.SKYWAY_AI_PRICES_SYNC === 'off';

/**
 * Catálogo interno de tarifas de lista (USD por millón de tokens), última red de
 * seguridad cuando no hay salida a internet. Solo modelos cuya tarifa está
 * verificada; los que no estén aquí se resuelven por la fuente remota o se dejan
 * en paz. Se marca con fecha porque envejece con cada anuncio de Google. De los
 * modelos con precio de lanzamiento hasta fin de 2026 (3.8 Flash, 3.6 Flash) se
 * recoge el precio definitivo: el catálogo se usa sobre todo cuando ya ha pasado
 * el tiempo, y quedarse corto en el coste es peor que pasarse.
 */
export const GEMINI_LIST_DATE = '2026-12-19';
const pro31: ListPrice = { in: 2, cache: 0.2, out: 12, long: { threshold: 200_000, in: 4, cache: 0.4, out: 18 } };
export const GEMINI_LIST_USD: Record<string, ListPrice> = {
  'gemini-4-carbon': { in: 4, cache: 0.2, out: 20 },
  'gemini-4-neon': { in: 3, cache: 0.15, out: 15 },
  'gemini-4-hydrogen': { in: 1.5, cache: 0.075, out: 7.5 },
  'gemini-helium': { in: 1.5, cache: 0.075, out: 7.5 },
  'gemini-3.8-flash': { in: 1.5, cache: 0.15, out: 7.5 },
  'gemini-3.6-flash': { in: 1.5, cache: 0.15, out: 7.5 },
  'gemini-3.5-flash': { in: 1.5, cache: 0.15, out: 9 },
  'gemini-3.5-flash-lite': { in: 0.3, cache: 0.03, out: 2.5 },
  'gemini-3.1-pro': pro31,
  'gemini-3.1-pro-preview': pro31,
  'gemini-3.1-flash-lite': { in: 0.25, cache: 0.025, out: 1.5 },
  'gemini-3-flash': { in: 0.5, cache: 0.05, out: 3 },
  'gemini-3-flash-preview': { in: 0.5, cache: 0.05, out: 3 },
  'gemini-2.5-pro': { in: 1.25, cache: 0.125, out: 10 },
  'gemini-2.5-flash': { in: 0.3, cache: 0.03, out: 2.5 },
  'gemini-2.5-flash-lite': { in: 0.1, cache: 0.01, out: 0.4 },
  'gemini-2.0-flash': { in: 0.1, cache: 0.025, out: 0.4 },
  'gemini-2.0-flash-lite': { in: 0.075, cache: 0, out: 0.3 },
};

// ---------- configuración ----------

export interface PricesConfig {
  /** Refresco automático diario (por defecto, sí). */
  auto: boolean;
  /** Fuente propia (JSON o HTML con el mismo formato que Google). Vacío = página oficial. */
  url: string | null;
  /** Moneda en la que se guarda el coste. Los proveedores tarifan en USD. */
  currency: string;
  /** Unidades de `currency` por 1 USD. 1 si la moneda es USD. */
  fxRate: number | null;
  /** Cuándo se obtuvo el cambio (para saber si está rancio). */
  fxAt: number | null;
  /** Margen que se aplica a un modelo que aparece por primera vez. */
  defaultMarginPct: number;
  /** Añadir a los permitidos los modelos nuevos de los proveedores que tengan tarifa conocida. */
  autoAllow: boolean;
}

const S = {
  auto: 'ai.prices.auto',
  url: 'ai.prices.url',
  currency: 'ai.prices.currency',
  fx: 'ai.prices.fx',
  fxAt: 'ai.prices.fxAt',
  margin: 'ai.prices.defaultMarginPct',
  autoAllow: 'ai.prices.autoAllow',
  lastAt: 'ai.prices.lastAt',
  last: 'ai.prices.last',
  lectura: 'ai.prices.lists',
  /** Lectura de cuando solo se guardaba la de Gemini: vale hasta el primer pase y se elimina al guardar la nueva. */
  lecturaAntigua: 'ai.prices.geminiList',
} as const;

const numOr = (raw: string | null, fallback: number | null): number | null => {
  const n = Number(raw);
  return raw != null && raw !== '' && Number.isFinite(n) ? n : fallback;
};

/** Moneda del coste: la que fije el operador o, si no ha fijado ninguna, la de facturación. */
const monedaGuardada = (): string => (getSetting(S.currency) || getBillingProfile().currency || 'EUR').toUpperCase().slice(0, 3);

export function getPricesConfig(): PricesConfig {
  const currency = monedaGuardada();
  return {
    auto: getSetting(S.auto) !== '0', // por defecto activado
    url: getSetting(S.url),
    currency,
    fxRate: currency === 'USD' ? 1 : numOr(getSetting(S.fx), null),
    fxAt: numOr(getSetting(S.fxAt), null),
    defaultMarginPct: Math.max(0, Math.min(95, numOr(getSetting(S.margin), 0) ?? 0)),
    autoAllow: getSetting(S.autoAllow) === '1',
  };
}

export function setPricesConfig(p: Partial<Omit<PricesConfig, 'fxAt'>>): void {
  if (p.auto !== undefined) setSetting(S.auto, p.auto ? '1' : '0');
  if (p.url !== undefined) setSetting(S.url, p.url || null);
  if (p.currency !== undefined) {
    const next = p.currency.toUpperCase().slice(0, 3);
    // El cambio guardado es de USD a la moneda anterior: al cambiarla se tira,
    // porque aplicarlo a otra divisa falsearía todos los costes de golpe.
    if (next !== monedaGuardada()) {
      setSetting(S.fx, null);
      setSetting(S.fxAt, null);
    }
    setSetting(S.currency, next || null);
  }
  if (p.defaultMarginPct !== undefined) setSetting(S.margin, String(Math.max(0, Math.min(95, p.defaultMarginPct))));
  if (p.autoAllow !== undefined) setSetting(S.autoAllow, p.autoAllow ? '1' : '0');
  if (p.fxRate !== undefined) {
    // Un cambio puesto a mano se sella con la fecha de hoy: así el aviso de «cambio
    // rancio» cuenta desde que el operador lo fijó, no desde la última descarga.
    setSetting(S.fx, p.fxRate && p.fxRate > 0 ? String(p.fxRate) : null);
    setSetting(S.fxAt, p.fxRate && p.fxRate > 0 ? String(Date.now()) : null);
  }
}

// ---------- lectura de la tarifa ----------

/** Descarga texto con tiempo máximo; devuelve null ante cualquier fallo (es best-effort). */
async function fetchText(url: string): Promise<string | null> {
  if (sinRed()) return null;
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json, text/markdown;q=0.9, text/plain;q=0.9, text/html;q=0.8', 'User-Agent': 'Skyway/price-sync' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

const stripTags = (html: string): string =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();

/** Primer importe en dólares de un texto («$1.25 (prompts ≤ 200k)» → 1.25). */
function firstUsd(text: string): number | null {
  const m = /\$\s*([0-9]+(?:[.,][0-9]+)?)/.exec(text);
  if (!m) return null;
  const n = Number(m[1].replace(',', '.'));
  // Cota de cordura: una tarifa por millón de tokens fuera de este rango es un
  // fallo de lectura (o una fila que no era un precio por token).
  return Number.isFinite(n) && n > 0 && n <= 1000 ? n : null;
}

/** Familias que se tarifan por token; lo demás (imagen, TTS, audio nativo, embeddings) no encaja aquí. */
const MODEL_ID_RE = /^gemini-[0-9]+(?:\.[0-9]+)?-(?:pro|flash|flash-lite)$/;

/**
 * Normaliza el identificador de una sección de la página («Gemini 2.5 Flash-Lite»
 * o el propio `id="gemini-2.5-flash-lite"`) al nombre de modelo de la API.
 */
function normalizeModelId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[‐-―]/g, '-') // guiones tipográficos
    .replace(/[^a-z0-9.\- ]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

/** Importe de una fila: se prefiere la última columna (tarifa de pago; la gratuita no lleva importe). */
function rowPrice(cells: string[]): number | null {
  for (let i = cells.length - 1; i >= 1; i--) {
    const v = firstUsd(cells[i]);
    if (v != null) return v;
  }
  return null;
}

/**
 * Lee la tabla de precios de la página HTML de Google tal como se servía antes:
 * un `<h2 id="gemini-…">` por modelo y, dentro, la PRIMERA tabla, que es la
 * tarifa estándar. Se conserva para las fuentes propias que copian ese formato;
 * la página oficial se lee hoy en Markdown (`parseGooglePricingMarkdown`). Es
 * HTML ajeno: ante la mínima duda se descarta la fila y, si no sale nada, se cae
 * al catálogo. De los precios por tramo se toma el primero (contexto corto, texto).
 */
export function parsePricingHtml(html: string): Record<string, ListPrice> {
  const out: Record<string, ListPrice> = {};
  // Modelos cuya tarifa se ha heredado de su sección «preview»: una sección
  // exacta posterior (la versión estable) sí puede sobrescribirlos.
  const inherited = new Set<string>();
  for (const [, attrs, body] of html.matchAll(/<h2\b([^>]*)>([\s\S]*?)(?=<h2\b|$)/gi)) {
    const heading = /\bid="([^"]+)"/i.exec(attrs)?.[1] || /\bdata-text="([^"]+)"/i.exec(attrs)?.[1] || '';
    const id = normalizeModelId(heading);
    // El nombre en la API de una preview lleva el sufijo; se guarda también sin él
    // para cubrir a quien tenga permitido el nombre estable antes de que exista.
    const base = id.replace(/-preview$/, '');
    if (!MODEL_ID_RE.test(base)) continue;
    const end = body.indexOf('</table>');
    if (end < 0) continue;
    const table = body.slice(0, end);

    let inUsd: number | null = null;
    let cacheUsd: number | null = null;
    let outUsd: number | null = null;
    for (const [, rawRow] of table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...rawRow.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(([, c]) => stripTags(c));
      if (cells.length < 2) continue;
      const label = cells[0].toLowerCase();
      // El almacenamiento de la caché se cobra por hora, no por token consumido.
      if (/storage|hour|hora|almacenamiento/.test(label)) continue;
      if (/cach/.test(label)) cacheUsd ??= rowPrice(cells);
      else if (/input|entrada/.test(label)) inUsd ??= rowPrice(cells);
      else if (/output|salida/.test(label)) outUsd ??= rowPrice(cells);
    }
    // Entrada y salida son obligatorias: una lectura a medias no es una tarifa.
    if (inUsd == null || outUsd == null) continue;
    const price: ListPrice = { in: inUsd, cache: cacheUsd ?? 0, out: outUsd };
    if (!out[id] || inherited.has(id)) {
      out[id] = price;
      inherited.delete(id);
    }
    if (base !== id && !out[base]) {
      out[base] = price;
      inherited.add(base);
    }
  }
  return out;
}

/**
 * Familias de Gemini que no se tarifan por token de texto (voz, imagen, vídeo,
 * transcripción, embeddings…). Sus secciones tienen filas de «entrada» y «salida»
 * con otra unidad, así que se descartan por el nombre del modelo.
 */
const NO_TEXTO_RE = /(?:^|-)(?:live|duplex|tts|image|transcribe|translate|embedding|robotics|omni|banana|decision|audio|lyria|genie|gemma|veo|imagen)(?:-|$)/;
const esModeloDeTexto = (id: string): boolean => /^gemini-[a-z0-9][a-z0-9.-]*$/.test(id) && !NO_TEXTO_RE.test(id);

const MESES: Record<string, number> = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
};
/** «December 31, 2026» → medianoche UTC de ese día; null si no es una fecha. */
function fechaInglesa(text: string): number | null {
  const m = /([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/.exec(text);
  const mes = m ? MESES[m[1].toLowerCase()] : undefined;
  return m && mes !== undefined ? Date.UTC(Number(m[3]), mes, Number(m[2])) : null;
}

interface Importe {
  base: number;
  long?: { threshold: number; value: number };
}

/**
 * Importe de una celda de la tarifa de pago. Google mete varias líneas en la
 * misma celda y hay que quedarse con la que toca:
 *  - precios con vigencia («through December 31, 2026» / «starting January 1,
 *    2027»): el que rige hoy;
 *  - por modalidad («(text / image / video)» y «(audio)»): el de texto;
 *  - por tamaño del prompt («prompts <= 200k» y «prompts > 200k»): el corto es
 *    la tarifa base y el otro, el tramo largo;
 *  - el almacenamiento de la caché (por hora) no es un precio por token.
 */
function importeDeCelda(cell: string, now: number): Importe | null {
  let base: number | null = null;
  let long: Importe['long'];
  const lineas: { usd: number; soloAudio: boolean; tramo: RegExpExecArray | null }[] = [];
  for (const raw of cell.split('\n')) {
    const line = raw.trim();
    if (!line || /storage|per hour|\/\s*hour/i.test(line)) continue;
    const usd = firstUsd(line);
    if (usd == null) continue;
    const hasta = /through\s+([A-Za-z]+\s+\d{1,2},\s*\d{4})/i.exec(line);
    const desde = /starting\s+([A-Za-z]+\s+\d{1,2},\s*\d{4})/i.exec(line);
    const finVigencia = hasta ? fechaInglesa(hasta[1]) : null;
    const inicioVigencia = desde ? fechaInglesa(desde[1]) : null;
    // «through» incluye el día entero.
    if (finVigencia != null && now >= finVigencia + 24 * 3600_000) continue;
    if (inicioVigencia != null && now < inicioVigencia) continue;
    lineas.push({
      usd,
      soloAudio: /audio/i.test(line) && !/text/i.test(line),
      tramo: /prompts?\s*(<=|≤|<|>=|≥|>)\s*([0-9]+(?:\.[0-9]+)?)\s*([km])?/i.exec(line),
    });
  }
  for (const l of lineas.filter((x) => !x.soloAudio)) {
    const largo = l.tramo && l.tramo[1].startsWith('>');
    if (largo) {
      const unidad = l.tramo![3]?.toLowerCase();
      const threshold = Number(l.tramo![2]) * (unidad === 'm' ? 1e6 : unidad === 'k' ? 1e3 : 1);
      if (threshold > 0) long ??= { threshold: Math.round(threshold), value: l.usd };
    } else {
      base ??= l.usd;
    }
  }
  return base == null ? null : { base, long };
}

/**
 * Lee la página de precios de Google en Markdown: una sección `## … {#ancla}`
 * por modelo, una línea en cursiva con los ids de la API («*[`gemini-…`](…)*»,
 * a veces varios) y, dentro, la PRIMERA tabla, que es la tarifa estándar (las
 * siguientes son variantes —batch, flex, prioridad— con otra tarifa). La última
 * columna es la de pago. Es contenido ajeno: una sección que no se entiende
 * entera se descarta y, si no sale nada, manda el catálogo.
 */
export function parseGooglePricingMarkdown(md: string, now = Date.now()): Record<string, ListPrice> {
  return leerPaginaGoogle(md, now).prices;
}

/** Lo que se saca de la página de Google: la tarifa y qué nombres la heredan de su «preview». */
interface LecturaGoogle {
  prices: Record<string, ListPrice>;
  /**
   * Nombres estables sin sección propia, cubiertos con la tarifa de su «preview».
   * Sirven para tarifar a quien ya los tenga permitidos, pero no son modelos que
   * Google anuncie: no se ofrecen como novedad.
   */
  heredados: Set<string>;
}

function leerPaginaGoogle(md: string, now: number): LecturaGoogle {
  const out: Record<string, ListPrice> = {};
  // Tarifa heredada de la sección «preview»: la sección exacta posterior manda.
  const inherited = new Set<string>();
  for (const section of md.split(/^## /m).slice(1)) {
    const heading = section.slice(0, section.indexOf('\n') < 0 ? section.length : section.indexOf('\n'));
    const start = section.indexOf('<table');
    const end = section.indexOf('</table>');
    if (start < 0 || end < start) continue;
    const intro = section.slice(0, start);
    const cursiva = /^\*\[`[\s\S]*?\)\*\s*$/m.exec(intro)?.[0];
    const ids = cursiva
      ? [...cursiva.matchAll(/\[`([^`]+)`\]\(/g)].map(([, id]) => id.trim().toLowerCase())
      : [(/\{#([^}]+)\}/.exec(heading)?.[1] ?? '').trim().toLowerCase()];
    const modelos = ids.filter(esModeloDeTexto);
    if (!modelos.length) continue;

    let entrada: Importe | null = null;
    let cache: Importe | null = null;
    let salida: Importe | null = null;
    for (const [, rawRow] of section.slice(start, end).matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...rawRow.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(([, c]) => c.trim());
      if (cells.length < 2) continue;
      const label = cells[0].replace(/\s+/g, ' ').toLowerCase();
      if (/storage|per hour/.test(label) || (/audio/.test(label) && !/text/.test(label))) continue;
      const paid = cells[cells.length - 1];
      if (/^(context )?cach/.test(label)) cache ??= importeDeCelda(paid, now);
      else if (/^input price/.test(label)) entrada ??= importeDeCelda(paid, now);
      else if (/^output price/.test(label)) salida ??= importeDeCelda(paid, now);
    }
    // Entrada y salida son obligatorias: una lectura a medias no es una tarifa.
    if (!entrada || !salida) continue;
    const price: ListPrice = { in: entrada.base, cache: cache?.base ?? 0, out: salida.base };
    const largo = entrada.long ?? salida.long;
    if (largo) {
      price.long = {
        threshold: largo.threshold,
        in: entrada.long?.value ?? entrada.base,
        cache: cache?.long?.value ?? cache?.base ?? 0,
        out: salida.long?.value ?? salida.base,
      };
    }
    for (const id of modelos) {
      if (!out[id] || inherited.has(id)) {
        out[id] = price;
        inherited.delete(id);
      }
      // El nombre estable de una preview se cubre con su tarifa mientras no tenga sección propia.
      const base = id.replace(/-preview$/, '');
      if (base !== id && !out[base]) {
        out[base] = price;
        inherited.add(base);
      }
    }
  }
  return { prices: out, heredados: inherited };
}

/**
 * Acepta también una fuente propia en JSON, con modelos de cualquier proveedor:
 * `{ "gemini-2.5-pro": { "in": 1.25, "cache": 0.31, "out": 10 } }`.
 * Opcionales: `cacheWrite5m`, `cacheWrite1h` y `long` (`threshold` y sus precios).
 */
export function parsePricingJson(raw: string): Record<string, ListPrice> {
  const data = JSON.parse(raw);
  const src = (data && typeof data === 'object' && data.models && typeof data.models === 'object' ? data.models : data) as Record<string, any>;
  const out: Record<string, ListPrice> = {};
  const pick = (n: any) => (n != null && n !== '' && Number.isFinite(Number(n)) && Number(n) >= 0 && Number(n) <= 1000 ? Number(n) : null);
  for (const [model, v] of Object.entries(src ?? {})) {
    if (!model || !v || typeof v !== 'object') continue;
    const i = pick(v.in ?? v.input);
    const o = pick(v.out ?? v.output);
    if (i == null || o == null || i <= 0 || o <= 0) continue;
    const price: ListPrice = { in: i, cache: pick(v.cache ?? v.cached ?? v.cacheRead) ?? 0, out: o };
    const w5 = pick(v.cacheWrite5m);
    const w1 = pick(v.cacheWrite1h);
    if (w5 != null) price.cacheWrite5m = w5;
    if (w1 != null) price.cacheWrite1h = w1;
    const l = v.long;
    if (l && typeof l === 'object') {
      const threshold = Number(l.threshold);
      const li = pick(l.in ?? l.input);
      const lo = pick(l.out ?? l.output);
      if (Number.isFinite(threshold) && threshold > 0 && li != null && lo != null && li > 0 && lo > 0) {
        price.long = { threshold: Math.round(threshold), in: li, cache: pick(l.cache ?? l.cached ?? l.cacheRead) ?? 0, out: lo };
        const lw5 = pick(l.cacheWrite5m);
        const lw1 = pick(l.cacheWrite1h);
        if (lw5 != null) price.long.cacheWrite5m = lw5;
        if (lw1 != null) price.long.cacheWrite1h = lw1;
      }
    }
    out[model.trim()] = price;
  }
  return out;
}

/** De dónde sale una tarifa: la fuente propia del operador, la página oficial del proveedor o el catálogo interno. */
export type PriceSource = 'propia' | 'google' | 'anthropic' | 'openai' | 'catálogo';
/** Se conservan los nombres por proveedor para quien ya los usaba. */
export type GeminiSource = PriceSource;

/**
 * Tarifa de un modelo de Anthropic a partir del formato común. Lo que no venga
 * se rellena con los multiplicadores estándar de Anthropic sobre la entrada
 * (lectura 0,1×, escritura 1,25× y 2×).
 */
function comoAnthropic(p: ListPrice): AnthropicListPrice {
  const completa = (x: { in: number; cache: number; out: number; cacheWrite5m?: number; cacheWrite1h?: number }) => ({
    in: x.in,
    out: x.out,
    cacheRead: x.cache > 0 ? x.cache : x.in * 0.1,
    cacheWrite5m: x.cacheWrite5m ?? x.in * 1.25,
    cacheWrite1h: x.cacheWrite1h ?? x.in * 2,
  });
  return p.long ? { ...completa(p), long: { threshold: p.long.threshold, ...completa(p.long) } } : completa(p);
}

/** Tarifa de Anthropic en el formato común (ida y vuelta exacta con `comoAnthropic`). */
function deAnthropic(p: AnthropicListPrice): ListPrice {
  const comun = (x: { in: number; out: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number }) => ({
    in: x.in, cache: x.cacheRead, out: x.out, cacheWrite5m: x.cacheWrite5m, cacheWrite1h: x.cacheWrite1h,
  });
  return p.long ? { ...comun(p), long: { threshold: p.long.threshold, ...comun(p.long) } } : comun(p);
}
const deAnthropicTodas = (prices: Record<string, AnthropicListPrice>): Record<string, ListPrice> =>
  Object.fromEntries(Object.entries(prices).map(([m, p]) => [m, deAnthropic(p)]));

/**
 * Tarifa de un modelo de OpenAI a partir de una fuente propia. OpenAI cobra como
 * entrada lo que no tiene precio propio: la lectura de caché sin descuento y las
 * escrituras de caché de los modelos que no las tarifan aparte.
 */
function comoOpenAI(p: ListPrice): ListPrice {
  const completa = <T extends { in: number; cache: number; out: number; cacheWrite5m?: number; cacheWrite1h?: number }>(x: T): T => ({
    ...x, cache: x.cache > 0 ? x.cache : x.in, cacheWrite5m: x.cacheWrite5m ?? x.in, cacheWrite1h: x.cacheWrite1h ?? x.in,
  });
  return p.long ? { ...completa(p), long: completa(p.long) } : completa(p);
}

/** Lo que se saca de una fuente remota para un proveedor. */
interface Lectura {
  prices: Record<string, ListPrice>;
  /**
   * Modelos con tarifa que solo se ofrecen si la clave del operador los lista: en
   * Gemini, los nombres estables que heredan la tarifa de su «preview» (pueden no
   * existir en la API); en OpenAI, los de la tabla de especializados (no todas
   * las claves tienen acceso). Sirven siempre para tarifar a quien ya los permita.
   */
  condicionados: Set<string>;
}
const LECTURA_VACIA = (): Lectura => ({ prices: {}, condicionados: new Set() });

/** Lo propio de cada proveedor: su catálogo interno y cómo se lee su página oficial. */
interface FuenteProveedor {
  /** Nombre de su página oficial como origen de una tarifa. */
  oficial: Exclude<PriceSource, 'propia' | 'catálogo'>;
  catalogo: Record<string, ListPrice>;
  fechaCatalogo: string;
  /** Un modelo del catálogo que solo se ofrece si la clave lo lista (ver `Lectura.condicionados`). */
  catalogoCondicionado: (model: string) => boolean;
  leerOficial: (at: number) => Promise<Lectura>;
}

/** Página oficial de Google: la dirección de siempre y, si no responde, la nueva. */
async function fetchGooglePage(): Promise<string | null> {
  return (await fetchText(GOOGLE_PRICING_URL)) ?? (await fetchText(GOOGLE_PRICING_URL_ALT));
}

const FUENTES: Record<AiProvider, FuenteProveedor> = {
  gemini: {
    oficial: 'google',
    catalogo: GEMINI_LIST_USD,
    fechaCatalogo: GEMINI_LIST_DATE,
    catalogoCondicionado: (model) => `${model}-preview` in GEMINI_LIST_USD,
    leerOficial: async (at) => {
      const body = await fetchGooglePage();
      if (!body) return LECTURA_VACIA();
      const { prices, heredados } = leerPaginaGoogle(body, at);
      return { prices, condicionados: heredados };
    },
  },
  anthropic: {
    oficial: 'anthropic',
    catalogo: deAnthropicTodas(ANTHROPIC_LIST_USD),
    fechaCatalogo: ANTHROPIC_LIST_DATE,
    catalogoCondicionado: () => false,
    leerOficial: async () => {
      const body = await fetchText(ANTHROPIC_PRICING_URL);
      return body ? { prices: deAnthropicTodas(parseAnthropicPricingMarkdown(body)), condicionados: new Set() } : LECTURA_VACIA();
    },
  },
  openai: {
    oficial: 'openai',
    catalogo: OPENAI_LIST_USD,
    fechaCatalogo: OPENAI_LIST_DATE,
    catalogoCondicionado: () => false,
    leerOficial: async () => {
      const body = await fetchText(OPENAI_PRICING_URL);
      if (!body) return LECTURA_VACIA();
      const { prices, especializados } = leerPaginaOpenAI(body);
      return { prices, condicionados: especializados };
    },
  },
};

/** Fecha del catálogo interno de cada proveedor (dice cómo de viejo es un coste tomado de él). */
export function catalogDates(): Record<AiProvider, string> {
  return { gemini: FUENTES.gemini.fechaCatalogo, anthropic: FUENTES.anthropic.fechaCatalogo, openai: FUENTES.openai.fechaCatalogo };
}

/** Tarifa vigente de un modelo y de dónde sale (para guardarlo junto al coste). */
interface Tarifa {
  price: ListPrice;
  source: PriceSource;
  date: string;
}
interface TarifaProveedor {
  /** Fuente de lo remoto; `catálogo` si no respondió ninguna. */
  source: PriceSource;
  /** Catálogo interno corregido con lo remoto. */
  byModel: Map<string, Tarifa>;
  /** Lo que traía la fuente remota (vacío si no respondió). */
  remoto: Record<string, ListPrice>;
  condicionados: Set<string>;
}
type Tarifas = Record<AiProvider, TarifaProveedor>;

/** Fuente propia del operador, repartida por proveedor. null si no hay, no responde o no se entiende. */
async function fetchOwnPrices(url: string | null): Promise<Record<AiProvider, Lectura> | null> {
  if (!url) return null;
  const body = await fetchText(url);
  if (!body) return null;
  let prices: Record<string, ListPrice> = {};
  let heredados = new Set<string>();
  if (body.trimStart().startsWith('{')) {
    try {
      prices = parsePricingJson(body);
    } catch {
      return null;
    }
  } else {
    // Copia de la página de Google, en su formato de hoy o en el anterior.
    ({ prices, heredados } = leerPaginaGoogle(body, Date.now()));
    if (!Object.keys(prices).length) prices = parsePricingHtml(body);
  }
  const out: Record<AiProvider, Lectura> = { gemini: { prices: {}, condicionados: heredados }, anthropic: LECTURA_VACIA(), openai: LECTURA_VACIA() };
  for (const [model, price] of Object.entries(prices)) {
    const p = providerOf(model);
    // Lo que la fuente no traiga se completa como lo tarifa cada proveedor.
    out[p].prices[model] = p === 'anthropic' ? deAnthropic(comoAnthropic(price)) : p === 'openai' ? comoOpenAI(price) : price;
  }
  return out;
}

/**
 * Las páginas oficiales no siempre se sirven igual. Si de una tabla con decenas
 * de modelos salen dos, la lectura es defectuosa, no una rebaja: se descarta
 * entera y manda el catálogo.
 */
const lecturaFiable = (prices: Record<string, unknown>): boolean => Object.keys(prices).length >= 3;

/**
 * Tarifa vigente de cada proveedor: la fuente propia si trae modelos suyos; si
 * no, su página oficial; y el catálogo interno rellena los huecos (nunca pisa
 * una lectura remota). Con `solo`, las páginas de los demás no se descargan.
 */
async function fetchTariffs(url: string | null, at: number, solo?: AiProvider[]): Promise<Tarifas> {
  const hoy = new Date(at).toISOString().slice(0, 10);
  const own = await fetchOwnPrices(url);
  const una = async (p: AiProvider): Promise<TarifaProveedor> => {
    const f = FUENTES[p];
    const propia = own && Object.keys(own[p].prices).length ? own[p] : null;
    let remoto: (Lectura & { source: PriceSource }) | null = propia ? { ...propia, source: 'propia' } : null;
    if (!remoto && (!solo || solo.includes(p))) {
      const oficial = await f.leerOficial(at);
      if (lecturaFiable(oficial.prices)) remoto = { ...oficial, source: f.oficial };
    }
    const byModel = new Map<string, Tarifa>();
    for (const [model, price] of Object.entries(f.catalogo)) byModel.set(model, { price, source: 'catálogo', date: f.fechaCatalogo });
    for (const [model, price] of Object.entries(remoto?.prices ?? {})) byModel.set(model, { price, source: remoto!.source, date: hoy });
    return { source: remoto?.source ?? 'catálogo', byModel, remoto: remoto?.prices ?? {}, condicionados: remoto?.condicionados ?? new Set() };
  };
  const [gemini, anthropic, openai] = await Promise.all([una('gemini'), una('anthropic'), una('openai')]);
  return { gemini, anthropic, openai };
}

/**
 * Cambio USD → moneda del operador. Se refresca con la referencia del BCE y, si no
 * hay red, se reutiliza el último conocido (o el que fijó el operador a mano).
 * null = no hay cambio fiable; entonces la sincronización NO se ejecuta, porque
 * guardar dólares como si fueran euros falsearía el margen un 8 %.
 */
async function resolveFxRate(cfg: PricesConfig): Promise<number | null> {
  if (cfg.currency === 'USD') return 1;
  const raw = await fetchText(`${FX_URL}?from=USD&to=${encodeURIComponent(cfg.currency)}`);
  if (raw) {
    try {
      const rate = Number(JSON.parse(raw)?.rates?.[cfg.currency]);
      if (Number.isFinite(rate) && rate > 0.01 && rate < 100) {
        setSetting(S.fx, String(rate));
        setSetting(S.fxAt, String(Date.now()));
        return rate;
      }
    } catch {
      /* respuesta inesperada: se usa el cambio guardado */
    }
  }
  return cfg.fxRate && cfg.fxRate > 0 ? cfg.fxRate : null;
}

/**
 * Modelos que la clave del operador puede usar hoy en Google. Sirve para detectar
 * altas y bajas del catálogo de Gemini sin mirar la web. Best-effort: sin clave o
 * sin red devuelve null (no es un error de sincronización).
 */
async function fetchGoogleModels(): Promise<string[] | null> {
  const key = getProviderApiKey('gemini');
  if (!key || sinRed()) return null;
  try {
    const ids = new Set<string>();
    let pageToken = '';
    // La lista viene paginada: quedarse con la primera página deja fuera modelos
    // (y los que faltan no se avisan). Tope de páginas por si el token se repite.
    for (let pagina = 0; pagina < 20; pagina++) {
      const res = await fetch(`${getGeminiBaseUrl()}/v1beta/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, {
        headers: { 'x-goog-api-key': key },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const data: any = await res.json();
      if (!Array.isArray(data?.models)) return null;
      for (const m of data.models) {
        if (Array.isArray(m?.supportedGenerationMethods) && !m.supportedGenerationMethods.includes('generateContent')) continue;
        const id = String(m?.name || '').replace(/^models\//, '').trim();
        if (id) ids.add(id);
      }
      pageToken = typeof data.nextPageToken === 'string' ? data.nextPageToken : '';
      if (!pageToken) break;
    }
    return [...ids];
  } catch {
    return null;
  }
}

/**
 * Modelos que la clave del operador puede usar hoy en Anthropic. La API devuelve
 * algunos ids con sufijo de fecha (`claude-haiku-4-5-20251001`); la tarifa y el
 * gateway trabajan con el id sin sufijo. Best-effort, como la de Google.
 */
async function fetchAnthropicModels(): Promise<string[] | null> {
  const key = getProviderApiKey('anthropic');
  if (!key || sinRed()) return null;
  try {
    const res = await fetch(`${getProviderBaseUrl('anthropic')}/v1/models?limit=1000`, {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    if (!Array.isArray(data?.data)) return null;
    const ids: string[] = data.data.map((m: any) => String(m?.id || '').trim().replace(/-\d{8}$/, '')).filter((id: string) => id.startsWith('claude-'));
    return [...new Set(ids)];
  } catch {
    return null;
  }
}

/**
 * Modelos que la clave del operador puede usar hoy en OpenAI. La lista trae de
 * todo (imagen, audio, embeddings…) y versiones con fecha
 * (`gpt-5.5-2026-04-23`): se queda con los de texto y con el id sin fecha, que
 * es el de la tarifa. Best-effort, como las otras.
 */
async function fetchOpenAIModels(): Promise<string[] | null> {
  const key = getProviderApiKey('openai');
  if (!key || sinRed()) return null;
  try {
    const res = await fetch(`${getProviderBaseUrl('openai')}/v1/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    if (!Array.isArray(data?.data)) return null;
    const ids: string[] = data.data.map((m: any) => String(m?.id || '').trim().replace(/-\d{4}-\d{2}-\d{2}$/, '')).filter(esModeloDeTextoOpenAI);
    return [...new Set(ids)];
  } catch {
    return null;
  }
}

/** Modelos que lista la clave del operador en cada proveedor (null = no se pudo preguntar). */
async function fetchProviderModels(): Promise<Record<AiProvider, string[] | null>> {
  const [gemini, anthropic, openai] = await Promise.all([fetchGoogleModels(), fetchAnthropicModels(), fetchOpenAIModels()]);
  return { gemini, anthropic, openai };
}

// ---------- modelos disponibles ----------

/**
 * Lo que publicaba la fuente remota de cada proveedor en el último pase. Se
 * guarda para ofrecer los modelos nuevos con su precio al pintar el panel, sin
 * salir a internet en cada consulta. El catálogo interno no se guarda: se lee
 * siempre del código, que es donde se actualiza.
 */
interface LecturaGuardada {
  at: number;
  date: string;
  providers: Partial<Record<AiProvider, {
    /** Fuente de `prices`; null si en el último pase no respondió ninguna. */
    source: Exclude<PriceSource, 'catálogo'> | null;
    prices: Record<string, ListPrice>;
    condicionados: string[];
    /** Modelos con tarifa que la clave del operador lista en el proveedor; null si no se pudo preguntar. */
    listados: string[] | null;
  }>>;
}

function guardarLectura(tarifas: Tarifas, listados: Record<AiProvider, string[] | null>, at: number): void {
  const lectura: LecturaGuardada = { at, date: new Date(at).toISOString().slice(0, 10), providers: {} };
  for (const p of AI_PROVIDERS) {
    const t = tarifas[p];
    lectura.providers[p] = {
      source: t.source === 'catálogo' ? null : t.source,
      prices: t.remoto,
      condicionados: [...t.condicionados],
      listados: listados[p] ? listados[p]!.filter((m) => t.byModel.has(m)) : null,
    };
  }
  setSetting(S.lectura, JSON.stringify(lectura));
  setSetting(S.lecturaAntigua, null);
}

/** Lectura del último pase de esta versión (la de todos los proveedores). */
function lecturaNueva(): LecturaGuardada | null {
  const l = safeParse<LecturaGuardada | null>(getSetting(S.lectura), null);
  return l && typeof l === 'object' && l.providers && typeof l.providers === 'object' ? l : null;
}

function lecturaGuardada(): LecturaGuardada | null {
  return lecturaNueva() ?? lecturaAntigua();
}

/**
 * Lectura guardada por una versión anterior, que solo recogía la de Gemini. Sin
 * ella, tras actualizar Skyway y hasta el primer pase, se ofrecería el catálogo
 * de Gemini entero, con los modelos que Google ya no publica.
 */
function lecturaAntigua(): LecturaGuardada | null {
  type Antigua = { at: number; source: Exclude<PriceSource, 'catálogo'> | null; date: string; prices: Record<string, ListPrice>; heredados?: string[]; listados?: string[] | null };
  const a = safeParse<Antigua | null>(getSetting(S.lecturaAntigua), null);
  if (!a || typeof a !== 'object' || !a.prices || typeof a.prices !== 'object') return null;
  return {
    at: Number(a.at) || 0,
    date: String(a.date ?? ''),
    providers: {
      gemini: {
        source: a.source ?? null,
        prices: a.prices,
        condicionados: Array.isArray(a.heredados) ? a.heredados : [],
        listados: Array.isArray(a.listados) ? a.listados : null,
      },
    },
  };
}

/** Tarifa de lista conocida hoy de cada modelo (USD/Mtok): los catálogos, corregidos con la última lectura remota. */
export function getListUsd(): Record<string, ListPrice> {
  const lectura = lecturaGuardada();
  const out: Record<string, ListPrice> = {};
  for (const p of AI_PROVIDERS) Object.assign(out, FUENTES[p].catalogo, lectura?.providers[p]?.prices ?? {});
  return out;
}

/** Modelo con tarifa conocida que el operador todavía no permite. */
export interface ModeloDisponible {
  provider: AiProvider;
  model: string;
  /** Tarifa de lista (USD por millón de tokens), de dónde sale y su fecha. */
  usd: ListPrice;
  source: PriceSource;
  date: string;
  /** ¿Lo lista la clave del operador en su proveedor? null si no se pudo preguntar. */
  listed: boolean | null;
}

/**
 * Modelos que se pueden ofrecer hoy y aún no están permitidos, con su precio, de
 * todos los proveedores. Salen de la tarifa publicada, no de la lista de modelos
 * de la clave: así se ofrecen aunque el proveedor no la deje listar. Con lectura
 * remota solo cuenta lo que el proveedor publica hoy (el catálogo guarda también
 * modelos retirados, que solo se ofrecen si la clave los sigue listando); sin
 * ella, el catálogo entero. Nunca se inventa un precio: sin tarifa no hay oferta.
 */
export function getAvailableModels(): ModeloDisponible[] {
  const lectura = lecturaGuardada();
  const permitidos = new Set(getAllowedModels());
  const cambiados = sustituciones();
  const out: ModeloDisponible[] = [];
  for (const provider of AI_PROVIDERS) {
    const f = FUENTES[provider];
    const l = lectura?.providers[provider];
    const remoto = l?.source ? l.prices : {};
    const hayRemoto = Object.keys(remoto).length > 0;
    const condicionados = new Set(l?.condicionados ?? []);
    const listados = l?.listados ? new Set(l.listados) : null;
    const ofrecer = (model: string, usd: ListPrice, source: PriceSource, date: string, condicionado: boolean) => {
      if (permitidos.has(model) || estaSustituido(model, cambiados)) return;
      // Un modelo condicionado puede no estar al alcance de esta clave: se ofrece solo si la clave lo lista.
      if (condicionado && !listados?.has(model)) return;
      out.push({ provider, model, usd, source, date, listed: listados ? listados.has(model) : null });
    };
    for (const [model, usd] of Object.entries(remoto)) ofrecer(model, usd, l!.source!, lectura!.date, condicionados.has(model));
    for (const [model, usd] of Object.entries(f.catalogo)) {
      if (model in remoto) continue;
      if (hayRemoto && !listados?.has(model)) continue;
      ofrecer(model, usd, 'catálogo', f.fechaCatalogo, f.catalogoCondicionado(model));
    }
  }
  return out;
}

// ---------- sincronización ----------

export interface SyncResult {
  ok: boolean;
  at: number;
  /** De dónde salió la tarifa de Gemini (se conserva por compatibilidad; ver `sources`). */
  source: PriceSource;
  /** De dónde salió la tarifa de cada proveedor. */
  sources: Record<AiProvider, PriceSource>;
  currency: string;
  fxRate: number | null;
  /** Modelos con coste nuevo (alta) y con coste corregido. */
  added: string[];
  updated: string[];
  /** Ya estaban al día. */
  unchanged: string[];
  /** Coste fijado a mano: no se toca. */
  manual: string[];
  /** Sin tarifa en ninguna fuente: se dejan como estaban. */
  missing: string[];
  /** Modelos que el proveedor ofrece a esta clave, con tarifa conocida, y no están en la allowlist. */
  discovered: string[];
  error: string | null;
}

/** Última sincronización (para pintarla en el panel sin volver a salir a internet). */
export function getSyncState(): { lastAt: number | null; last: SyncResult | null } {
  const lastAt = numOr(getSetting(S.lastAt), null);
  return { lastAt, last: safeParse<SyncResult | null>(getSetting(S.last), null) };
}

function remember(result: SyncResult): SyncResult {
  setSetting(S.lastAt, String(result.at));
  setSetting(S.last, JSON.stringify(result));
  return result;
}

/** USD/Mtok → micro-céntimos/Mtok en la moneda del operador (×100 céntimos, ×1e6 micros). */
const aMicros = (usd: number, fxRate: number) => Math.round(usd * fxRate * 100 * 1e6);

/**
 * Columnas de coste de una tarifa ya convertida. Las de escritura de caché solo
 * van si la tarifa las trae: en Gemini no existen y se dejan como estén.
 */
function columnasLista(list: ListPrice, fxRate: number) {
  const m = (v: number | undefined) => (v == null ? null : aMicros(v, fxRate));
  const cols: Record<string, number | null> = {
    cost_micros_in: aMicros(list.in, fxRate),
    cost_micros_cache: aMicros(list.cache, fxRate),
    cost_micros_out: aMicros(list.out, fxRate),
    long_threshold_tokens: list.long?.threshold ?? null,
    long_cost_micros_in: m(list.long?.in),
    long_cost_micros_cache: m(list.long?.cache),
    long_cost_micros_out: m(list.long?.out),
  };
  if (list.cacheWrite5m != null || list.cacheWrite1h != null) {
    cols.cost_micros_cache_write_5m = m(list.cacheWrite5m);
    cols.cost_micros_cache_write_1h = m(list.cacheWrite1h);
    cols.long_cost_micros_cache_write_5m = m(list.long?.cacheWrite5m);
    cols.long_cost_micros_cache_write_1h = m(list.long?.cacheWrite1h);
  }
  return cols;
}

/** La fila ya tiene exactamente esta tarifa en esta moneda (no hay nada que escribir). */
function filaAlDia(provider: AiProvider, row: AiModelPriceRow, list: ListPrice, fxRate: number, currency: string): boolean {
  if (provider === 'anthropic') return anthropicRowUpToDate(row, comoAnthropic(list), fxRate, currency);
  if (row.currency !== currency) return false;
  const next = columnasLista(list, fxRate);
  const prev = row as unknown as Record<string, number | null | undefined>;
  return Object.keys(next).every((k) => (prev[k] ?? null) === next[k]);
}

/**
 * Escribe el coste de un modelo con su tarifa, sea del proveedor que sea, y deja
 * guardado de dónde sale. La fila queda `auto`: la mantiene la sincronización.
 */
function escribirPrecio(provider: AiProvider, model: string, t: Tarifa, o: { fxRate: number; currency: string; marginPct: number; at: number }): void {
  if (provider === 'anthropic') {
    // Anthropic conserva su escritura (y la forma de su tarifa de origen), que es la que leen las filas ya guardadas.
    writeAnthropicPrice(model, comoAnthropic(t.price), {
      fxRate: o.fxRate, currency: o.currency, defaultMarginPct: o.marginPct, source: t.source as AnthropicSource, date: t.date, at: o.at,
    });
    return;
  }
  const { cost_micros_in, cost_micros_cache, cost_micros_out, ...extras } = columnasLista(t.price, o.fxRate);
  setModelPrice({
    model,
    cost_micros_in: cost_micros_in!,
    cost_micros_cache: cost_micros_cache!,
    cost_micros_out: cost_micros_out!,
    margin_pct: o.marginPct,
    currency: o.currency,
    source: 'auto',
    synced_at: o.at,
  });
  setModelPriceExtras(model, {
    provider,
    ...extras,
    list_source: JSON.stringify({ provider, date: t.date, source: t.source, usd: t.price, fxRate: o.fxRate, currency: o.currency }),
    list_loaded_at: o.at,
  });
}

/** Sincronización en curso: dos disparos a la vez (tic y emisión de clave) comparten el mismo pase. */
let enCurso: Promise<SyncResult> | null = null;

/**
 * Refresca el coste de cada modelo (de todos los proveedores) con la tarifa
 * vigente. Solo toca las filas `auto`: lo que el operador escribió a mano es su
 * decisión y prevalece sobre la automática (para devolver un modelo al
 * automático, basta con borrar su fila). El margen de cada modelo se conserva,
 * así que el precio de venta se recalcula solo.
 */
export function syncAiModelPrices(trigger: 'manual' | 'auto' = 'manual'): Promise<SyncResult> {
  enCurso ??= runSync(trigger).finally(() => {
    enCurso = null;
  });
  return enCurso;
}

async function runSync(trigger: 'manual' | 'auto'): Promise<SyncResult> {
  const cfg = getPricesConfig();
  const at = Date.now();
  const base: SyncResult = {
    ok: false, at, source: 'catálogo', sources: { gemini: 'catálogo', anthropic: 'catálogo', openai: 'catálogo' }, currency: cfg.currency, fxRate: cfg.fxRate,
    added: [], updated: [], unchanged: [], manual: [], missing: [], discovered: [], error: null,
  };

  const [tarifas, listados] = await Promise.all([fetchTariffs(cfg.url, at), fetchProviderModels()]);
  base.source = tarifas.gemini.source;
  base.sources = { gemini: tarifas.gemini.source, anthropic: tarifas.anthropic.source, openai: tarifas.openai.source };
  // Antes de mirar el cambio de divisa: lo que se ofrece va en USD y no depende de él.
  guardarLectura(tarifas, listados, at);

  const fxRate = await resolveFxRate(cfg);
  if (fxRate == null) {
    return remember({
      ...base,
      error: `No se pudo obtener el cambio USD→${cfg.currency} y no hay ninguno guardado. Establécelo manualmente para poder convertir la tarifa de los proveedores.`,
    });
  }
  base.fxRate = fxRate;

  const existing = new Map(listModelPrices().map((r) => [r.model, r]));
  const models = [...new Set([...getAllowedModels(), ...existing.keys()])].sort();

  /** Escribe la tarifa de un modelo si la hay; `sin tarifa` cuando no aparece en ninguna fuente. */
  const aplicar = (model: string, row: AiModelPriceRow | undefined): 'escrito' | 'al día' | 'sin tarifa' => {
    const provider = providerOf(model);
    const t = tarifas[provider].byModel.get(model);
    if (!t) return 'sin tarifa';
    if (row && row.source === 'auto' && filaAlDia(provider, row, t.price, fxRate, cfg.currency)) return 'al día';
    // El margen es del operador: se conserva tal cual y solo se estrena en las altas.
    escribirPrecio(provider, model, t, { fxRate, currency: cfg.currency, marginPct: row?.margin_pct ?? cfg.defaultMarginPct, at });
    return 'escrito';
  };

  for (const model of models) {
    const row = existing.get(model);
    if (row && row.source === 'manual' && !anthropicRowIsLegacyAuto(row)) {
      base.manual.push(model);
      continue;
    }
    const r = aplicar(model, row);
    if (r === 'sin tarifa') base.missing.push(model);
    else if (r === 'al día') base.unchanged.push(model);
    else (row ? base.updated : base.added).push(model);
  }

  // Altas de los proveedores: se avisan siempre; solo se permiten solas si el
  // operador lo pidió Y sabemos tarifarlas (permitir un modelo sin precio sería
  // facturar a ciegas).
  const allowed = getAllowedModels();
  const conTarifa = (m: string) => tarifas[providerOf(m)].byModel.has(m);
  const cambiados = sustituciones();
  base.discovered = [...new Set(AI_PROVIDERS.flatMap((p) => listados[p] ?? []))].filter((m) => !allowed.includes(m) && conTarifa(m) && !estaSustituido(m, cambiados)).sort();
  if (cfg.autoAllow && base.discovered.length) {
    setAllowedModels([...allowed, ...base.discovered]);
    for (const model of base.discovered) {
      const row = existing.get(model);
      // Un coste que ya estaba fijado a mano se respeta también al permitir el modelo.
      if (row && row.source === 'manual' && !anthropicRowIsLegacyAuto(row)) continue;
      if (aplicar(model, row) === 'escrito' && !base.added.includes(model) && !base.updated.includes(model)) base.added.push(model);
    }
    base.discovered = [];
  }

  base.ok = true;
  const changed = base.added.length + base.updated.length;
  const fuentes = AI_PROVIDERS.map((p) => `${providerLabel(p)}: fuente ${base.sources[p]}`).join('; ');
  auditSystem(
    'ai_prices_synced',
    `Precios de IA (${trigger === 'auto' ? 'automático' : 'manual'}; ${fuentes}): ${changed} modelo(s) actualizado(s), ${base.unchanged.length} sin cambios, ${base.missing.length} sin tarifa`,
  );
  return remember(base);
}

/**
 * «Permitir» modelos de los que se ofrecen, de cualquier proveedor: guarda su
 * coste con la tarifa conocida y el margen para modelos nuevos y, después, los
 * añade a los permitidos. En ese orden y sin esperar al pase diario: un modelo
 * permitido sin precio no se sirve. Solo acepta modelos con tarifa (para el
 * resto está «Modelos permitidos», con el coste escrito a mano) y respeta un
 * coste que ya estuviera fijado a mano. `margenNuevo`: el margen de los que aún
 * no tienen fila (un sustituto hereda el del modelo que releva).
 */
export async function allowAvailableModels(models: string[], margenNuevo?: number): Promise<{ allowed: string[]; currency: string; fxRate: number }> {
  const yaPermitidos = getAllowedModels();
  const pedidos = [...new Set(models)].filter((m) => !yaPermitidos.includes(m));
  const disponibles = new Map(getAvailableModels().map((m) => [m.model, m]));
  const sinTarifa = pedidos.filter((m) => !disponibles.has(m));
  // 400: lo arregla quien llama; no es un fallo del servidor.
  if (sinTarifa.length) {
    throw Object.assign(new Error(`No hay tarifa conocida para ${sinTarifa.join(', ')}. Para ofrecerlo, añádelo en «Modelos permitidos» e indica su coste.`), { statusCode: 400 });
  }
  const cfg = getPricesConfig();
  const fxRate = await resolveFxRate(cfg);
  if (fxRate == null) {
    throw Object.assign(new Error(`No se ha podido obtener el tipo de cambio USD→${cfg.currency} y no hay ninguno guardado. Indícalo en «Cambio 1 USD → ${cfg.currency}» para calcular el coste.`), { statusCode: 400 });
  }
  const at = Date.now();
  for (const model of pedidos) {
    const row = getModelPrice(model);
    if (row && row.source === 'manual' && !anthropicRowIsLegacyAuto(row)) continue;
    const d = disponibles.get(model)!;
    escribirPrecio(d.provider, model, { price: d.usd, source: d.source, date: d.date }, { fxRate, currency: cfg.currency, marginPct: row?.margin_pct ?? margenNuevo ?? cfg.defaultMarginPct, at });
  }
  if (pedidos.length) setAllowedModels([...yaPermitidos, ...pedidos]);
  return { allowed: pedidos, currency: cfg.currency, fxRate };
}

/**
 * «Cargar tarifas de Anthropic»: aplica ahora la tarifa vigente de Anthropic (su
 * página oficial o, sin conexión, el catálogo interno) y permite sus modelos.
 * Sin tipo de cambio escrito se usa el de referencia del BCE, como en la
 * sincronización; si tampoco hay ninguno guardado, falla con un mensaje claro.
 * Se conserva para quien ya la usa por la API: en el panel, los modelos de
 * Anthropic se permiten como los de cualquier proveedor.
 */
export async function loadAnthropicTariff(input: {
  fxRate?: number;
  currency: string;
  defaultMarginPct: number;
  allow: boolean;
  models?: string[];
}): Promise<AnthropicLoadResult> {
  const cfg = getPricesConfig();
  const currency = input.currency.toUpperCase();
  const fxRate = input.fxRate ?? (await resolveFxRate({ ...cfg, currency, fxRate: currency === cfg.currency ? cfg.fxRate : null }));
  if (fxRate == null) {
    // 400: lo arregla quien llama escribiendo el cambio; no es un fallo del servidor.
    throw Object.assign(new Error(`No se ha podido obtener el tipo de cambio USD→${currency}. Escríbelo para cargar las tarifas: cuántas unidades de tu moneda vale 1 USD.`), { statusCode: 400 });
  }
  const at = Date.now();
  const { anthropic } = await fetchTariffs(cfg.url, at, ['anthropic']);
  const prices: Record<string, AnthropicListPrice> = {};
  for (const [model, t] of anthropic.byModel) prices[model] = comoAnthropic(t.price);
  return loadAnthropicPrices({
    fxRate,
    currency,
    defaultMarginPct: input.defaultMarginPct,
    allow: input.allow,
    models: input.models,
    prices,
    source: anthropic.source as AnthropicSource,
    date: anthropic.source === 'catálogo' ? ANTHROPIC_LIST_DATE : new Date(at).toISOString().slice(0, 10),
  });
}

/**
 * Deja la tarifa al día antes de emitir una clave de IA: quien la recibe debe
 * ver (y pagar) el precio vigente, no el del último pase diario. Espera un
 * tiempo acotado; si el proveedor tarda, la emisión sigue con la tarifa guardada
 * y el refresco termina en segundo plano. Nunca falla: es best-effort.
 */
export async function ensureFreshPrices(maxAgeMs = FRESH_MS): Promise<void> {
  if (sinRed() || !getPricesConfig().auto) return;
  const { lastAt, last } = getSyncState();
  const edad = lastAt ? Date.now() - lastAt : Infinity;
  if (edad < (last?.ok ? maxAgeMs : RETRY_MS)) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    syncAiModelPrices('auto').catch(() => null),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ISSUE_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
}

/**
 * Refresco en segundo plano tras un cambio que deja modelos sin precio (una
 * clave de proveedor nueva, un modelo recién permitido). No espera ni falla.
 */
export function syncPricesInBackground(): void {
  if (sinRed() || !getPricesConfig().auto) return;
  void syncAiModelPrices('auto').catch(() => null);
}

/**
 * Tic del planificador: refresca la tarifa una vez al día si el automático está
 * activo, y antes si aparece un modelo permitido sin precio (no se espera un día
 * entero para poder cobrarlo) o si falta la lectura con la que se ofrecen los
 * modelos nuevos. Silencioso por diseño (el panel muestra el
 * resultado); un fallo de red no debe generar ruido ni tumbar el resto del tic.
 */
export async function aiPricesTick(now: Date): Promise<void> {
  if (sinRed()) return;
  const cfg = getPricesConfig();
  if (!cfg.auto) return;
  const { lastAt, last } = getSyncState();
  if (lastAt && now.getTime() - lastAt < SYNC_INTERVAL_MS) {
    const conPrecio = new Set(listModelPrices().map((r) => r.model));
    const yaAvisados = new Set(last?.missing ?? []);
    // Una instalación recién actualizada aún no ha guardado lo que publican los
    // proveedores: sin esa lectura, los modelos nuevos se ofrecerían con el
    // catálogo hasta mañana. La de una versión anterior (solo Gemini) no basta.
    const sinLectura = !lecturaNueva();
    // Tras un pase fallido (sin cambio de divisa) no se reintenta en cada tic.
    if (!last?.ok || !(sinLectura || getAllowedModels().some((m) => !conPrecio.has(m) && !yaAvisados.has(m)))) return;
  }
  await syncAiModelPrices('auto');
}
