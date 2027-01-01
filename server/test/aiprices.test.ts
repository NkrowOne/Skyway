import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAllowedModels, setAllowedModels, setAnthropicApiKey, setGeminiApiKey, setOpenAIApiKey } from '../src/aigateway';
import {
  aiPricesTick, ensureFreshPrices, GEMINI_LIST_DATE, getAvailableModels, getListUsd, getSyncState, GOOGLE_PRICING_URL, GOOGLE_PRICING_URL_ALT,
  parseGooglePricingMarkdown, setPricesConfig, syncAiModelPrices,
} from '../src/aiprices';
import { ANTHROPIC_LIST_DATE, ANTHROPIC_PRICING_URL, loadAnthropicPrices, parseAnthropicPricingMarkdown } from '../src/anthropicprices';
import { leerPaginaOpenAI, OPENAI_LIST_DATE, OPENAI_LIST_USD, OPENAI_PRICING_URL, parseOpenAIPricingMarkdown } from '../src/openaiprices';
import { buildApp } from '../src/app';
import { signToken } from '../src/auth';
import { closeDb, createUser, deleteModelPrice, getModelPrice, getSetting, initDb, listModelPrices, setModelPrice, setSetting } from '../src/db';
import { hashPassword } from '../src/util';

/**
 * Tarifas de IA automáticas: lectura de las páginas oficiales de Google, de
 * Anthropic y de OpenAI (con el formato real que sirven), sincronización de los
 * tres proveedores con un solo tipo de cambio, oferta de los modelos que aún no
 * están permitidos y refresco al emitir una clave. Las páginas y el BCE se
 * simulan con `fetch`.
 */

// Una celda por línea, como la sirve Google.
const fila = (...celdas: string[]) => `<tr>\n${celdas.map((c) => `<td>\n\n${c}\n\n</td>`).join('\n')}\n</tr>`;
const tabla = (...filas: string[]) =>
  `<table>\n<thead>\n<tr>\n<th>\n\nFeature\n\n</th>\n<th>\n\nFree Tier\n\n</th>\n<th>\n\nPaid Tier, per 1M tokens in USD\n\n</th>\n</tr>\n</thead>\n<tbody>\n${filas.join('\n')}\n</tbody>\n</table>`;

const GOOGLE_MD = `# Gemini Developer API pricing

## Gemini Carbon {#gemini-4-carbon}

*[\`gemini-4-carbon\`](/docs/models/gemini-4-carbon)*

[Try it in Google AI Studio](https://aistudio.google.com/prompts/new_chat?model=gemini-4-carbon)

Standard

${tabla(
  fila('Input price', 'Not available', '$4.00'),
  fila('Output price (including thinking tokens)', 'Not available', '$20.00'),
  fila('Context caching price', 'Not available', '$0.20   \nImplicit caching only (explicit caching is not supported).'),
  fila('Grounding with Google Search*', 'Not available', '5,000 free search requests per month, then $14 per 1,000 requests.'),
)}

Batch

${tabla(fila('Input price', 'Not available', '$2.00'), fila('Output price (including thinking tokens)', 'Not available', '$10.00'))}

## Gemini 4 Live {#gemini-4-live}

*[\`gemini-4-live\`](/docs/models/gemini-4-live)*

Standard

${tabla(fila('Input price', 'Not available', '$3.00 (audio)'), fila('Output price', 'Not available', '$12.00 (audio)'))}

## Gemini 3.8 Flash {#gemini-3.8-flash}

*[\`gemini-3.8-flash\`](/docs/models/gemini-3.8-flash)*

Standard

${tabla(
  fila('Input price', 'Free of charge', '$0.75 through December 31, 2026.   \n$1.50 starting January 1, 2027.'),
  fila('Output price (including thinking tokens)', 'Free of charge', '$3.75 through December 31, 2026.   \n$7.50 starting January 1, 2027.'),
  fila(
    'Context caching price',
    'Free of charge',
    '$0.075 through December 31, 2026.   \n$0.15 starting January 1, 2027.   \n$0.50 / 1,000,000 tokens per hour (storage price) through December 31, 2026.   \n$1.00 / 1,000,000 tokens per hour (storage price) starting January 1, 2027.',
  ),
)}

## Gemini 3.1 Flash-Lite {#gemini-3.1-flash-lite}

*[\`gemini-3.1-flash-lite\`](/docs/models/gemini-3.1-flash-lite)*

Standard

${tabla(
  fila('Input price', 'Free of charge', '$0.25 (text / image / video)    \n$0.50 (audio)'),
  fila('Output price (including thinking tokens)', 'Free of charge', '$1.50'),
  fila('Context caching price', 'Not available', '$0.025 (text / image / video)    \n$0.05 (audio)    \n$1.00 / 1,000,000 tokens per hour (storage price)'),
)}

## Gemini 3.1 Pro Preview {#gemini-3.1-pro-preview}

*[\`gemini-3.1-pro-preview\`](/docs/models/gemini-3.1-pro-preview) and
[\`gemini-3.1-pro-preview-customtools\`](/docs/models/gemini-3.1-pro-preview#gemini-31-pro-preview-customtools)*

Standard

${tabla(
  fila('Input price', 'Not available', '$2.00, prompts <= 200k tokens    \n$4.00, prompts > 200k tokens'),
  fila('Output price (including thinking tokens)', 'Not available', '$12.00, prompts <= 200k tokens    \n$18.00, prompts > 200k'),
  fila('Context caching price', 'Not available', '$0.20, prompts <= 200k tokens    \n$0.40, prompts > 200k    \n$4.50 / 1,000,000 tokens per hour (storage price)'),
)}

## Gemini Nano Banana 3 🍌 {#gemini-nano-banana-3}

*[\`gemini-nano-banana-3\`](/docs/models/gemini-nano-banana-3)*

Standard

${tabla(fila('Input price', 'Not available', '$0.50 (text / image)'), fila('Output price', 'Not available', '$60.00 (images)'))}

## Pricing for tools {#pricing-for-tools}

${tabla(fila('Google Search', 'Not available', '$14 / 1,000 requests'))}
`;

const ANTHROPIC_MD = `# Pricing

## Model pricing

The following table shows pricing for all Claude models:

| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |
| :---- | :---- | :---- | :---- | :---- | :---- |
| Claude Fable 5.2 | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok<sup>1</sup> | $40 / MTok |
| Claude Mythos 5.2 ([limited availability](https://support.claude.com/articles/14604842)) | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok<sup>1</sup> | $40 / MTok |
| Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $20 / MTok |
| Claude Opus 4.1 ([retired, except on Claude Models on Google Cloud (Google managed) and Bedrock](https://platform.claude.com/docs/en/about-claude/model-deprecations)) | $15 / MTok | $18.75 / MTok | $30 / MTok | $1.50 / MTok | $75 / MTok |
| Claude Sonnet 5.5 | $2.50 / MTok | $3.125 / MTok | $5 / MTok | $0.125 / MTok<sup>2</sup> | $12.50 / MTok |
| Claude Sonnet 5 | $2 / MTok<sup>3</sup> | $2.50 / MTok | $4 / MTok | $0.20 / MTok | $10 / MTok<sup>3</sup> |
| Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |
| Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |
| Claude Haiku 4.5 | $1 / MTok | $1.25 / MTok | $2 / MTok | $0.10 / MTok | $5 / MTok |

*<sup>1 Cache hits and refreshes are priced at 0.025x the base input price.</sup>*

## Batch processing

| Model | Batch input | Batch output |
| :---- | :---- | :---- |
| Claude Opus 5.5 | $2 / MTok | $10 / MTok |
`;

// Mismo formato que la página de OpenAI: una sección por velocidad y, en la
// estándar, una tabla con tarifa corta y larga y otra con una sola tarifa.
const OPENAI_LARGA = '| Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input | Long context 30m write | Long context 12h write |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |';
const OPENAI_MD = `# Pricing

<a id="text-tokens"></a>

For models and service tiers with **Long** rates, use **Short** for requests with up to 272,000 input tokens, including cached input. Above 272,000 input tokens, Long rates apply to all input and output tokens in that request.

Standard

### Standard pricing data

${OPENAI_LARGA}
| gpt-6.2-sol | $2.00 | $10.00 | $0.10 | $2.50 | $5.00 | $4.00 | $15.00 | $0.20 | $5.00 | $10.00 |
| gpt-6-luna | $0.10 | $0.50 | $0.01 | $0.125 | $0.25 | $0.20 | $0.75 | $0.02 | $0.25 | $0.50 |
| gpt-5.5 (<272K context length) | $5.00 | $30.00 | $0.50 | - | - | $10.00 | $45.00 | $1.00 | - | - |
| gpt-5.5-pro (<272K context length) | $30.00 | $180.00 | - | - | - | $60.00 | $270.00 | - | - | - |

| Model | Input | Output | Cached input |
| --- | --- | --- | --- |
| gpt-5.4-mini | $0.75 | $4.50 | $0.075 |
| gpt-5.2-pro | $21.00 | $168.00 | - |
| gpt-image-2.6-sunburst | $5.00 | $40.00 | $1.25 |

<a id="background-completion-windows"></a>

Fast

### Fast pricing data

${OPENAI_LARGA}
| gpt-6.2-sol | $4.00 | $20.00 | $0.20 | $5.00 | $10.00 | $8.00 | $30.00 | $0.40 | $10.00 | $20.00 |
| gpt-6-fast-only | $4.00 | $20.00 | $0.20 | $5.00 | $10.00 | $8.00 | $30.00 | $0.40 | $10.00 | $20.00 |

### Batch pricing data

| Model | Input | Output | Cached input |
| --- | --- | --- | --- |
| gpt-5.4-mini | $0.375 | $2.25 | $0.0375 |

<a id="specialized-models"></a>

Specialized models

Standard

### Grouped Pricing Table data

| Category | Model | Input | Output | Cached input | 30m write | 12h write |
| --- | --- | --- | --- | --- | --- | --- |
| <a id="cyber-models"></a>Cyber — Trusted Access: [Daybreak](https://openai.com/daybreak/) | gpt-6-cyber (short context) | $20.00 | $100.00 | $2.00 | $25.00 | $50.00 |
| Cyber — Trusted Access: [Daybreak](https://openai.com/daybreak/) | gpt-6-cyber (long context) | $40.00 | $150.00 | $4.00 | $50.00 | $100.00 |
| Cyber — Trusted Access: [Daybreak](https://openai.com/daybreak/) | gpt-5.6-cyber (short context) | $12.50 | $75.00 | $1.25 | $15.625 | $31.25 |
| Cyber — Trusted Access: [Daybreak](https://openai.com/daybreak/) | gpt-5.6-cyber (long context) | - | - | - | - | - |
| Codex | gpt-5.3-codex | $1.75 | $14.00 | $0.175 | - | - |
| Search | gpt-5-search-api | $1.25 | $10.00 | $0.125 | - | - |
| Embedding | text-embedding-3-small | $0.02 | - | - | - | - |
| Moderation | omni-moderation-latest | Free | - | - | - | - |

Fast

### Grouped Pricing Table data

| Category | Model | Input | Output | Cached input |
| --- | --- | --- | --- | --- |
| Codex | gpt-5.3-codex | $3.50 | $28.00 | $0.35 |

<a id="built-in-tools"></a>

| Tool | Details | Pricing |
| --- | --- | --- |
| Web search | All models | $10.00 / 1k calls |
`;

const DIC_2026 = Date.UTC(2026, 11, 19);

describe('lectura de la página de precios de Google (Markdown)', () => {
  const precios = parseGooglePricingMarkdown(GOOGLE_MD, DIC_2026);

  it('toma la tarifa estándar de pago, no la de batch', () => {
    expect(precios['gemini-4-carbon']).toEqual({ in: 4, cache: 0.2, out: 20 });
  });

  it('de un precio con vigencia aplica el que rige en la fecha', () => {
    expect(precios['gemini-3.8-flash']).toEqual({ in: 0.75, cache: 0.075, out: 3.75 });
    // El último día del precio de lanzamiento todavía cuenta; al siguiente, el nuevo.
    expect(parseGooglePricingMarkdown(GOOGLE_MD, Date.UTC(2026, 11, 31, 23))['gemini-3.8-flash'].in).toBe(0.75);
    expect(parseGooglePricingMarkdown(GOOGLE_MD, Date.UTC(2027, 0, 1, 1))['gemini-3.8-flash']).toEqual({ in: 1.5, cache: 0.15, out: 7.5 });
  });

  it('de los precios por modalidad toma el de texto y nunca el almacenamiento de la caché', () => {
    expect(precios['gemini-3.1-flash-lite']).toEqual({ in: 0.25, cache: 0.025, out: 1.5 });
  });

  it('el precio por tamaño del prompt se convierte en tramo largo, para todos los ids de la sección', () => {
    const esperado = { in: 2, cache: 0.2, out: 12, long: { threshold: 200_000, in: 4, cache: 0.4, out: 18 } };
    expect(precios['gemini-3.1-pro-preview']).toEqual(esperado);
    expect(precios['gemini-3.1-pro-preview-customtools']).toEqual(esperado);
    // El nombre estable de una preview hereda su tarifa mientras no tenga sección propia.
    expect(precios['gemini-3.1-pro']).toEqual(esperado);
  });

  it('descarta las familias que no se tarifan por token de texto y las secciones que no son modelos', () => {
    expect(Object.keys(precios).sort()).toEqual([
      'gemini-3.1-flash-lite', 'gemini-3.1-pro', 'gemini-3.1-pro-preview', 'gemini-3.1-pro-preview-customtools', 'gemini-3.8-flash', 'gemini-4-carbon',
    ]);
  });

  it('de una página que no se entiende no saca nada (manda el catálogo)', () => {
    expect(parseGooglePricingMarkdown('<!doctype html><html><body><app-root></app-root></body></html>')).toEqual({});
    expect(parseGooglePricingMarkdown(`## Gemini X {#gemini-9-pro}\n\n${tabla(fila('Input price', 'n/a', 'Contact sales'))}`)).toEqual({});
  });
});

describe('lectura de la página de precios de Anthropic (Markdown)', () => {
  const precios = parseAnthropicPricingMarkdown(ANTHROPIC_MD);

  it('convierte el nombre comercial en el id de la API y lee las cinco tarifas', () => {
    expect(precios['claude-opus-5-5']).toEqual({ in: 4, out: 20, cacheRead: 0.2, cacheWrite5m: 5, cacheWrite1h: 8 });
    expect(precios['claude-sonnet-5']).toEqual({ in: 2, out: 10, cacheRead: 0.2, cacheWrite5m: 2.5, cacheWrite1h: 4 });
  });

  it('los paréntesis y enlaces del nombre no forman parte del id', () => {
    expect(precios['claude-mythos-5-2']).toBeDefined();
    expect(precios['claude-opus-4-1']?.in).toBe(15);
  });

  it('las dos filas de Haiku 5.5 son un modelo con tramo largo', () => {
    expect(precios['claude-haiku-5-5']).toEqual({
      in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite5m: 0.125, cacheWrite1h: 0.2,
      long: { threshold: 100_000, in: 0.5, out: 2.5, cacheRead: 0.05, cacheWrite5m: 0.625, cacheWrite1h: 1 },
    });
  });

  it('solo lee la tabla de tarifa de lista, no la de batch', () => {
    expect(Object.keys(precios)).toHaveLength(8);
    expect(parseAnthropicPricingMarkdown('| Model | Batch input | Batch output |\n| :-- | :-- | :-- |\n| Claude Opus 5.5 | $2 / MTok | $10 / MTok |')).toEqual({});
  });
});

describe('página de precios de OpenAI', () => {
  const { prices, especializados } = leerPaginaOpenAI(OPENAI_MD);

  it('lee la tarifa estándar con su tramo largo y las escrituras de caché de 30 min y 12 h', () => {
    expect(prices['gpt-6.2-sol']).toEqual({
      in: 2, cache: 0.1, out: 10, cacheWrite5m: 2.5, cacheWrite1h: 5,
      long: { threshold: 272_000, in: 4, cache: 0.2, out: 15, cacheWrite5m: 5, cacheWrite1h: 10 },
    });
    expect(prices['gpt-5.4-mini']).toEqual({ in: 0.75, cache: 0.075, out: 4.5, cacheWrite5m: 0.75, cacheWrite1h: 0.75 });
    expect(parseOpenAIPricingMarkdown(OPENAI_MD)).toEqual(prices);
  });

  it('lo que no tiene precio propio («-») se cobra como entrada, y el paréntesis no es parte del nombre', () => {
    expect(prices['gpt-5.5']).toMatchObject({ in: 5, cache: 0.5, cacheWrite5m: 5, cacheWrite1h: 5, long: { in: 10, cache: 1, out: 45, cacheWrite5m: 10 } });
    expect(prices['gpt-5.5-pro']).toMatchObject({ in: 30, cache: 30, out: 180, long: { in: 60, cache: 60 } });
    expect(prices['gpt-5.2-pro']).toMatchObject({ in: 21, cache: 21, out: 168 });
  });

  it('no toma las tarifas de otra velocidad (Fast, Batch) ni los modelos que no son de texto', () => {
    expect(prices['gpt-6.2-sol'].in).toBe(2);
    expect(prices['gpt-5.4-mini'].in).toBe(0.75);
    expect(prices['gpt-6-fast-only']).toBeUndefined();
    for (const m of ['gpt-image-2.6-sunburst', 'gpt-5-search-api', 'text-embedding-3-small', 'omni-moderation-latest']) expect(prices[m]).toBeUndefined();
  });

  it('de los especializados lee la tabla estándar y junta el tramo corto con el largo', () => {
    expect([...especializados].sort()).toEqual(['gpt-5.3-codex', 'gpt-5.6-cyber', 'gpt-6-cyber']);
    expect(prices['gpt-6-cyber']).toMatchObject({ in: 20, out: 100, cacheWrite1h: 50, long: { threshold: 272_000, in: 40, out: 150 } });
    // Un tramo largo sin precio no crea tramo.
    expect(prices['gpt-5.6-cyber'].long).toBeUndefined();
    expect(prices['gpt-5.3-codex']).toMatchObject({ in: 1.75, cache: 0.175, out: 14 });
  });

  it('si la primera tabla de especializados pasa a ser de otra velocidad, no se lee', () => {
    const otraVelocidad = leerPaginaOpenAI(OPENAI_MD.replace('Specialized models\n\nStandard\n', 'Specialized models\n\nStandard\n\nBatch\n'));
    expect([...otraVelocidad.especializados]).toEqual([]);
    expect(otraVelocidad.prices['gpt-6-cyber']).toBeUndefined();
    // El resto de la página se lee igual.
    expect(otraVelocidad.prices['gpt-6.2-sol']).toEqual(prices['gpt-6.2-sol']);
    const sinEtiqueta = leerPaginaOpenAI(OPENAI_MD.replace('Specialized models\n\nStandard\n', 'Specialized models\n'));
    expect([...sinEtiqueta.especializados]).toEqual([]);
  });

  it('el umbral del tramo largo solo sale de su frase; otra cifra de tokens no lo cambia', () => {
    const md = OPENAI_MD.replace('# Pricing', '# Pricing\n\nSearch content is billed as a fixed block of up to 8,000 input tokens per call.');
    expect(md).not.toBe(OPENAI_MD);
    expect(leerPaginaOpenAI(md).prices['gpt-6.2-sol'].long?.threshold).toBe(272_000);
    const otro = OPENAI_MD.replace(/requests with up to [0-9,]+ input tokens/, 'requests with up to 400,000 input tokens');
    expect(otro).not.toBe(OPENAI_MD);
    expect(leerPaginaOpenAI(otro).prices['gpt-6.2-sol'].long?.threshold).toBe(400_000);
  });

  it('una página sin la sección estándar no da ninguna tarifa, y el catálogo interno es coherente', () => {
    expect(leerPaginaOpenAI('# Pricing\n\n### Fast pricing data\n\n| Model | Input | Output |\n| --- | --- | --- |\n| gpt-6.2-sol | $4 | $20 |').prices).toEqual({});
    for (const [model, p] of Object.entries(OPENAI_LIST_USD)) {
      expect(p.in, model).toBeGreaterThan(0);
      expect(p.out, model).toBeGreaterThan(p.in);
      expect(p.cache, model).toBeLessThanOrEqual(p.in);
      expect(p.cacheWrite5m, model).toBeGreaterThanOrEqual(p.in);
      if (p.long) expect(p.long.in, model).toBeGreaterThan(p.in);
    }
    // El catálogo dice lo mismo que la página para los modelos que comparten.
    expect(OPENAI_LIST_USD['gpt-6.2-sol']).toEqual(prices['gpt-6.2-sol']);
    expect(OPENAI_LIST_USD['gpt-5.5-pro']).toEqual(prices['gpt-5.5-pro']);
  });
});

// ---------- sincronización ----------

type Red = {
  google?: string | null;
  /** La dirección nueva de la página de Google (por defecto no responde). */
  googleAlt?: string | null;
  anthropic?: string | null;
  openai?: string | null;
  fx?: number | null;
  propia?: string | null;
  /** Páginas de la lista de modelos de Google; sin ellas, una sola con dos modelos. */
  paginasGoogle?: string[][];
};
let red: Red = {};
let llamadas: string[] = [];

function simularRed(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = String(url);
      llamadas.push(u);
      const texto = (body: string | null | undefined) => (body == null ? new Response('', { status: 503 }) : new Response(body, { status: 200 }));
      if (u === GOOGLE_PRICING_URL) return texto(red.google);
      if (u === GOOGLE_PRICING_URL_ALT) return texto(red.googleAlt);
      if (u === ANTHROPIC_PRICING_URL) return texto(red.anthropic);
      if (u === OPENAI_PRICING_URL) return texto(red.openai);
      if (u.startsWith('https://api.frankfurter.app/')) return red.fx == null ? new Response('', { status: 503 }) : texto(JSON.stringify({ base: 'USD', rates: { EUR: red.fx } }));
      if (u === 'https://precios.test/tarifa.json') return texto(red.propia);
      if (u.includes('/v1beta/models') && red.paginasGoogle) {
        const n = Number(new URL(u).searchParams.get('pageToken') ?? 0);
        const models = (red.paginasGoogle[n] ?? []).map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent'] }));
        return texto(JSON.stringify(n + 1 < red.paginasGoogle.length ? { models, nextPageToken: String(n + 1) } : { models }));
      }
      if (u.includes('/v1beta/models')) return texto(JSON.stringify({ models: [{ name: 'models/gemini-4-carbon', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-sin-tarifa' }] }));
      // La lista de OpenAI trae de todo: versiones con fecha, modelos de imagen y alguno sin tarifa.
      if (u === 'https://api.openai.com/v1/models') {
        const ids = ['gpt-6-luna', 'gpt-5.5-2026-04-23', 'gpt-5.3-codex', 'gpt-image-2.6-sunburst', 'gpt-sin-tarifa-9'];
        return texto(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model', created: 1, owned_by: 'openai' })) }));
      }
      if (u.includes('/v1/models')) return texto(JSON.stringify({ data: [{ id: 'claude-opus-5-5' }, { id: 'claude-haiku-4-5-20251001' }, { id: 'claude-sin-tarifa-9' }], has_more: false }));
      return new Response('', { status: 404 });
    }),
  );
}

/** micro-céntimos por Mtok de un precio en USD con un cambio dado. */
const micros = (usd: number, fx: number) => Math.round(usd * fx * 100 * 1e6);

const SO = { 'sec-fetch-site': 'same-origin' };
let app: FastifyInstance;
let adminCookie = '';

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  adminCookie = `skyway_token=${signToken(admin.id)}`;
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  // Este fichero sí ejercita la salida a internet (simulada).
  delete process.env.SKYWAY_AI_PRICES_SYNC;
  red = { google: GOOGLE_MD, anthropic: ANTHROPIC_MD, openai: OPENAI_MD, fx: 0.9 };
  llamadas = [];
  simularRed();
  for (const p of listModelPrices()) deleteModelPrice(p.model);
  setAllowedModels(['gemini-4-carbon', 'gemini-3.1-pro-preview', 'claude-opus-5-5', 'claude-haiku-5-5']);
  setPricesConfig({ auto: true, url: '', currency: 'EUR', defaultMarginPct: 20, autoAllow: false });
  setGeminiApiKey(null);
  setAnthropicApiKey(null);
  setOpenAIApiKey(null);
  for (const k of ['ai.prices.lastAt', 'ai.prices.last', 'ai.prices.fx', 'ai.prices.fxAt', 'ai.prices.lists']) setSetting(k, null);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  process.env.SKYWAY_AI_PRICES_SYNC = 'off';
});

describe('sincronización de precios de los proveedores', () => {
  it('escribe el coste de Gemini y de Anthropic con la tarifa oficial y un solo tipo de cambio', async () => {
    const r = await syncAiModelPrices('manual');
    expect(r.ok, r.error ?? '').toBe(true);
    expect(r.sources).toEqual({ gemini: 'google', anthropic: 'anthropic', openai: 'openai' });
    expect(r.fxRate).toBe(0.9);
    expect(r.added.sort()).toEqual(['claude-haiku-5-5', 'claude-opus-5-5', 'gemini-3.1-pro-preview', 'gemini-4-carbon']);

    const carbon = getModelPrice('gemini-4-carbon')!;
    expect(carbon).toMatchObject({ source: 'auto', currency: 'EUR', margin_pct: 20, cost_micros_in: micros(4, 0.9), cost_micros_cache: micros(0.2, 0.9), cost_micros_out: micros(20, 0.9) });
    expect(JSON.parse(carbon.list_source!)).toMatchObject({ provider: 'gemini', source: 'google', fxRate: 0.9, currency: 'EUR' });

    // El tramo largo de Gemini queda guardado y se cobra a partir de su umbral.
    expect(getModelPrice('gemini-3.1-pro-preview')).toMatchObject({ long_threshold_tokens: 200_000, long_cost_micros_in: micros(4, 0.9), long_cost_micros_out: micros(18, 0.9) });

    const opus = getModelPrice('claude-opus-5-5')!;
    expect(opus).toMatchObject({
      source: 'auto', provider: 'anthropic', cost_micros_in: micros(4, 0.9), cost_micros_out: micros(20, 0.9), cost_micros_cache: micros(0.2, 0.9),
      cost_micros_cache_write_5m: micros(5, 0.9), cost_micros_cache_write_1h: micros(8, 0.9),
    });
    expect(JSON.parse(opus.list_source!)).toMatchObject({ provider: 'anthropic', source: 'anthropic' });
    expect(getModelPrice('claude-haiku-5-5')).toMatchObject({ long_threshold_tokens: 100_000, long_cost_micros_in: micros(0.5, 0.9) });
  });

  it('un segundo pase sin cambios no reescribe nada; un cambio de tarifa conserva el margen', async () => {
    await syncAiModelPrices('manual');
    setModelPrice({ ...getModelPrice('claude-opus-5-5')!, margin_pct: 35 });
    const igual = await syncAiModelPrices('manual');
    expect(igual.added).toEqual([]);
    expect(igual.updated).toEqual([]);
    expect(igual.unchanged).toHaveLength(4);

    red.anthropic = ANTHROPIC_MD.replace('| Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20', '| Claude Opus 5.5 | $6 / MTok | $7.50 / MTok | $12 / MTok | $0.30');
    const cambio = await syncAiModelPrices('auto');
    expect(cambio.updated).toEqual(['claude-opus-5-5']);
    expect(getModelPrice('claude-opus-5-5')).toMatchObject({ cost_micros_in: micros(6, 0.9), margin_pct: 35, source: 'auto' });
  });

  it('un coste fijado a mano no se pisa, tampoco el de un modelo de Anthropic', async () => {
    setModelPrice({ model: 'claude-opus-5-5', cost_micros_in: 111, cost_micros_cache: 11, cost_micros_out: 999, margin_pct: 10, currency: 'EUR', source: 'manual' });
    const r = await syncAiModelPrices('manual');
    expect(r.manual).toEqual(['claude-opus-5-5']);
    expect(getModelPrice('claude-opus-5-5')).toMatchObject({ cost_micros_in: 111, source: 'manual' });
  });

  it('las tarifas de Anthropic cargadas antes de la sincronización automática pasan a mantenerse solas', async () => {
    // Así las dejaba «Cargar tarifas de Anthropic»: `manual`, con la tarifa de origen.
    loadAnthropicPrices({ fxRate: 1, currency: 'EUR', defaultMarginPct: 25, allow: false, models: ['claude-opus-5-5', 'claude-haiku-5-5'] });
    for (const m of ['claude-opus-5-5', 'claude-haiku-5-5']) setModelPrice({ ...getModelPrice(m)!, source: 'manual', synced_at: null });
    // Una de ellas la corrigió después la administración: esa sí es manual de verdad.
    setModelPrice({ ...getModelPrice('claude-haiku-5-5')!, cost_micros_in: 123456, source: 'manual' });

    const r = await syncAiModelPrices('auto');
    expect(r.updated).toContain('claude-opus-5-5');
    expect(r.manual).toEqual(['claude-haiku-5-5']);
    expect(getModelPrice('claude-opus-5-5')).toMatchObject({ source: 'auto', cost_micros_in: micros(4, 0.9), margin_pct: 25 });
    expect(getModelPrice('claude-haiku-5-5')).toMatchObject({ source: 'manual', cost_micros_in: 123456 });
  });

  it('sin página oficial manda el catálogo interno, y el modelo sin tarifa se queda como estaba', async () => {
    red.google = '<html><body>sin tablas</body></html>';
    red.anthropic = null;
    red.openai = null;
    setAllowedModels([...getAllowedModels(), 'gemini-inventado-9', 'claude-inventado-9']);
    const r = await syncAiModelPrices('manual');
    expect(r.ok).toBe(true);
    expect(r.sources).toEqual({ gemini: 'catálogo', anthropic: 'catálogo', openai: 'catálogo' });
    expect(r.source).toBe('catálogo');
    expect(r.missing.sort()).toEqual(['claude-inventado-9', 'gemini-inventado-9']);
    expect(getModelPrice('claude-inventado-9')).toBeUndefined();
    expect(JSON.parse(getModelPrice('claude-opus-5-5')!.list_source!)).toMatchObject({ source: 'catálogo' });
  });

  it('sin tipo de cambio (ni descargado ni guardado) no escribe ningún precio', async () => {
    red.fx = null;
    const r = await syncAiModelPrices('manual');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('USD→EUR');
    expect(listModelPrices()).toEqual([]);

    // Con un cambio guardado (el último descargado o el escrito a mano) sí se puede convertir.
    setPricesConfig({ fxRate: 0.95 });
    const r2 = await syncAiModelPrices('manual');
    expect(r2.ok).toBe(true);
    expect(getModelPrice('gemini-4-carbon')).toMatchObject({ cost_micros_in: micros(4, 0.95) });
  });

  it('avisa de los modelos nuevos de los dos proveedores con tarifa conocida y solo los permite si se pidió', async () => {
    setGeminiApiKey('clave-google');
    setAnthropicApiKey('sk-ant-operador');
    setAllowedModels(['gemini-3.1-pro-preview', 'claude-haiku-5-5']);
    const r = await syncAiModelPrices('manual');
    // El id con sufijo de fecha se reconoce por su nombre sin sufijo.
    expect(r.discovered).toEqual(['claude-haiku-4-5', 'claude-opus-5-5', 'gemini-4-carbon']);
    expect(getAllowedModels()).not.toContain('claude-opus-5-5');

    setPricesConfig({ autoAllow: true });
    const r2 = await syncAiModelPrices('manual');
    expect(r2.discovered).toEqual([]);
    expect(getAllowedModels()).toEqual(expect.arrayContaining(['claude-opus-5-5', 'claude-haiku-4-5', 'gemini-4-carbon']));
    expect(getModelPrice('claude-opus-5-5')).toMatchObject({ source: 'auto', cost_micros_in: micros(4, 0.9) });
  });

  it('la lista de modelos de Google se lee entera, no solo su primera página', async () => {
    setGeminiApiKey('clave-google');
    red.paginasGoogle = [['gemini-2.5-flash-lite'], ['gemini-sin-tarifa'], ['gemini-3.8-flash']];
    const r = await syncAiModelPrices('manual');
    // El de la tercera página también se avisa (el de la primera tiene tarifa en el catálogo).
    expect(r.discovered).toEqual(['gemini-2.5-flash-lite', 'gemini-3.8-flash']);
    expect(llamadas.filter((u) => u.includes('/v1beta/models'))).toHaveLength(3);
  });

  it('si la dirección de siempre de Google no responde, se lee la página de la nueva', async () => {
    red.google = null;
    red.googleAlt = GOOGLE_MD;
    const r = await syncAiModelPrices('manual');
    expect(r.sources.gemini).toBe('google');
    expect(getModelPrice('gemini-4-carbon')).toMatchObject({ cost_micros_in: micros(4, 0.9) });
  });

  it('una fuente propia con modelos de un proveedor sustituye solo la página de ese proveedor', async () => {
    red.propia = JSON.stringify({ 'claude-opus-5-5': { in: 3, out: 15, cache: 0.3 } });
    setPricesConfig({ url: 'https://precios.test/tarifa.json' });
    const r = await syncAiModelPrices('manual');
    expect(r.sources).toEqual({ gemini: 'google', anthropic: 'propia', openai: 'openai' });
    expect(llamadas).not.toContain(ANTHROPIC_PRICING_URL);
    // Lo que la fuente propia no trae se completa con los multiplicadores estándar.
    expect(getModelPrice('claude-opus-5-5')).toMatchObject({ cost_micros_in: micros(3, 0.9), cost_micros_cache_write_5m: micros(3.75, 0.9), cost_micros_cache_write_1h: micros(6, 0.9) });
    expect(getModelPrice('gemini-4-carbon')).toMatchObject({ cost_micros_in: micros(4, 0.9) });
  });
});

describe('sincronización de los precios de OpenAI', () => {
  it('escribe el coste con las escrituras de caché y el tramo largo, como en los demás proveedores', async () => {
    setAllowedModels([...getAllowedModels(), 'gpt-6.2-sol', 'gpt-5.5', 'gpt-5.4-mini']);
    const r = await syncAiModelPrices('manual');
    expect(r.ok, r.error ?? '').toBe(true);
    expect(r.added).toEqual(expect.arrayContaining(['gpt-6.2-sol', 'gpt-5.5', 'gpt-5.4-mini']));

    const sol = getModelPrice('gpt-6.2-sol')!;
    expect(sol).toMatchObject({
      source: 'auto', provider: 'openai', currency: 'EUR', margin_pct: 20,
      cost_micros_in: micros(2, 0.9), cost_micros_cache: micros(0.1, 0.9), cost_micros_out: micros(10, 0.9),
      // Las escrituras de 30 min y de 12 h ocupan las columnas de las de 5 min y 1 h.
      cost_micros_cache_write_5m: micros(2.5, 0.9), cost_micros_cache_write_1h: micros(5, 0.9),
      long_threshold_tokens: 272_000, long_cost_micros_in: micros(4, 0.9), long_cost_micros_cache: micros(0.2, 0.9), long_cost_micros_out: micros(15, 0.9),
      long_cost_micros_cache_write_5m: micros(5, 0.9), long_cost_micros_cache_write_1h: micros(10, 0.9),
    });
    expect(JSON.parse(sol.list_source!)).toMatchObject({ provider: 'openai', source: 'openai', fxRate: 0.9, currency: 'EUR' });
    // Un modelo que no cobra la escritura aparte la lleva al precio de la entrada.
    expect(getModelPrice('gpt-5.5')).toMatchObject({ cost_micros_in: micros(5, 0.9), cost_micros_cache_write_5m: micros(5, 0.9), cost_micros_cache_write_1h: micros(5, 0.9) });
    expect(getModelPrice('gpt-5.4-mini')).toMatchObject({ provider: 'openai', long_threshold_tokens: null, cost_micros_cache: micros(0.075, 0.9) });

    // Un segundo pase no reescribe nada.
    const r2 = await syncAiModelPrices('manual');
    expect(r2.unchanged).toEqual(expect.arrayContaining(['gpt-6.2-sol', 'gpt-5.5', 'gpt-5.4-mini']));
  });

  it('sin su página manda el catálogo interno; un coste fijado a mano no se pisa', async () => {
    red.openai = null;
    setAllowedModels([...getAllowedModels(), 'gpt-6.2-sol', 'gpt-4.1', 'gpt-inventado-9']);
    setModelPrice({ model: 'gpt-4.1', cost_micros_in: 111, cost_micros_cache: 11, cost_micros_out: 999, margin_pct: 10, currency: 'EUR', source: 'manual' });
    const r = await syncAiModelPrices('manual');
    expect(r.sources.openai).toBe('catálogo');
    expect(r.manual).toContain('gpt-4.1');
    expect(r.missing).toContain('gpt-inventado-9');
    expect(getModelPrice('gpt-4.1')).toMatchObject({ source: 'manual', cost_micros_in: 111 });
    const sol = getModelPrice('gpt-6.2-sol')!;
    expect(sol).toMatchObject({ cost_micros_in: micros(OPENAI_LIST_USD['gpt-6.2-sol'].in, 0.9) });
    expect(JSON.parse(sol.list_source!)).toMatchObject({ provider: 'openai', source: 'catálogo', date: OPENAI_LIST_DATE });
  });

  it('avisa de los modelos que lista la clave (sin la fecha de la versión) y los permite si se pidió', async () => {
    setOpenAIApiKey('sk-operador');
    const r = await syncAiModelPrices('manual');
    // Ni el de imagen ni el que no tiene tarifa; `gpt-5.5-2026-04-23` es `gpt-5.5`.
    expect(r.discovered).toEqual(['gpt-5.3-codex', 'gpt-5.5', 'gpt-6-luna']);
    expect(llamadas).toContain('https://api.openai.com/v1/models');

    setPricesConfig({ autoAllow: true });
    await syncAiModelPrices('manual');
    expect(getAllowedModels()).toEqual(expect.arrayContaining(['gpt-5.3-codex', 'gpt-5.5', 'gpt-6-luna']));
    expect(getModelPrice('gpt-6-luna')).toMatchObject({ source: 'auto', provider: 'openai', cost_micros_in: micros(0.1, 0.9) });
  });

  it('una fuente propia con un modelo de OpenAI sustituye su página y completa lo que no trae', async () => {
    red.propia = JSON.stringify({ 'gpt-6.2-sol': { in: 3, out: 12 } });
    setPricesConfig({ url: 'https://precios.test/tarifa.json' });
    setAllowedModels([...getAllowedModels(), 'gpt-6.2-sol']);
    const r = await syncAiModelPrices('manual');
    expect(r.sources).toEqual({ gemini: 'google', anthropic: 'anthropic', openai: 'propia' });
    expect(llamadas).not.toContain(OPENAI_PRICING_URL);
    expect(getModelPrice('gpt-6.2-sol')).toMatchObject({ cost_micros_in: micros(3, 0.9), cost_micros_cache: micros(3, 0.9), cost_micros_cache_write_5m: micros(3, 0.9), cost_micros_out: micros(12, 0.9) });
  });
});

describe('modelos de Gemini disponibles', () => {
  const deGemini = () => getAvailableModels().filter((m) => m.provider === 'gemini');
  const nombres = () => deGemini().map((m) => m.model);

  it('ofrece con su precio lo que Google publica y aún no está permitido, sin depender de la clave', async () => {
    // La página lleva precios con vigencia: sin fijar la fecha, la prueba falla desde el 1-1-2027.
    vi.useFakeTimers({ toFake: ['Date'], now: DIC_2026 });
    await syncAiModelPrices('manual');
    const flash = deGemini().find((m) => m.model === 'gemini-3.8-flash');
    // El precio es el de la página (el de lanzamiento), no el del catálogo; sin clave no se sabe si la lista.
    expect(flash).toMatchObject({ usd: { in: 0.75, cache: 0.075, out: 3.75 }, source: 'google', listed: null });
    expect(nombres()).toEqual(['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-3.1-pro-preview-customtools']);
  });

  it('no ofrece lo ya permitido, ni el nombre estable que solo hereda de su «preview», ni lo que Google ya no publica', async () => {
    await syncAiModelPrices('manual');
    expect(nombres()).not.toContain('gemini-4-carbon');
    expect(nombres()).not.toContain('gemini-3.1-pro');
    // Está en el catálogo interno, pero no en la página de hoy.
    expect(nombres()).not.toContain('gemini-2.5-pro');
  });

  it('con clave de Gemini dice si la clave lista cada modelo', async () => {
    setGeminiApiKey('clave-google');
    red.paginasGoogle = [['gemini-3.8-flash', 'gemini-3.1-pro', 'gemini-2.5-pro']];
    await syncAiModelPrices('manual');
    const por = new Map(deGemini().map((m) => [m.model, m]));
    expect(por.get('gemini-3.8-flash')?.listed).toBe(true);
    expect(por.get('gemini-3.1-flash-lite')?.listed).toBe(false);
    // Si la clave los lista, también se ofrecen el nombre estable y el modelo que solo queda en el catálogo.
    expect(por.get('gemini-3.1-pro')).toMatchObject({ source: 'google', listed: true });
    expect(por.get('gemini-2.5-pro')).toMatchObject({ source: 'catálogo', date: GEMINI_LIST_DATE, listed: true });
  });

  it('sin ningún pase (o sin página oficial) ofrece el catálogo interno', async () => {
    expect(deGemini().find((m) => m.model === 'gemini-4-neon')).toMatchObject({ usd: { in: 3, cache: 0.15, out: 15 }, source: 'catálogo', date: GEMINI_LIST_DATE });
    expect(nombres()).not.toContain('gemini-3.1-pro');

    red.google = null;
    await syncAiModelPrices('manual');
    expect(nombres()).toContain('gemini-4-neon');
    expect(nombres()).toContain('gemini-2.5-pro');
  });
});

describe('modelos de Anthropic y de OpenAI disponibles', () => {
  const de = (provider: string) => getAvailableModels().filter((m) => m.provider === provider);
  const nombres = (provider: string) => de(provider).map((m) => m.model).sort();

  it('ofrece con su precio lo que publica cada proveedor y aún no está permitido', async () => {
    await syncAiModelPrices('manual');
    expect(nombres('anthropic')).toEqual(['claude-fable-5-2', 'claude-haiku-4-5', 'claude-mythos-5-2', 'claude-opus-4-1', 'claude-sonnet-5', 'claude-sonnet-5-5']);
    expect(de('anthropic').find((m) => m.model === 'claude-sonnet-5-5')).toMatchObject({
      usd: { in: 2.5, cache: 0.125, out: 12.5, cacheWrite5m: 3.125, cacheWrite1h: 5 }, source: 'anthropic', listed: null,
    });
    // Los especializados de OpenAI no se ofrecen sin saber si la clave los tiene.
    expect(nombres('openai')).toEqual(['gpt-5.2-pro', 'gpt-5.4-mini', 'gpt-5.5', 'gpt-5.5-pro', 'gpt-6-luna', 'gpt-6.2-sol']);
    expect(de('openai').find((m) => m.model === 'gpt-6.2-sol')).toMatchObject({ usd: { in: 2, out: 10, long: { threshold: 272_000, in: 4 } }, source: 'openai', listed: null });
  });

  it('con la clave del proveedor dice si la lista cada modelo y ofrece los especializados que sí lista', async () => {
    setAnthropicApiKey('sk-ant-operador');
    setOpenAIApiKey('sk-operador');
    await syncAiModelPrices('manual');
    const anthropic = new Map(de('anthropic').map((m) => [m.model, m]));
    // `claude-opus-5-5` ya está permitido; el de sufijo de fecha se reconoce por su nombre.
    expect(anthropic.get('claude-haiku-4-5')?.listed).toBe(true);
    expect(anthropic.get('claude-sonnet-5-5')?.listed).toBe(false);

    const openai = new Map(de('openai').map((m) => [m.model, m]));
    expect(openai.get('gpt-6-luna')?.listed).toBe(true);
    expect(openai.get('gpt-5.5')?.listed).toBe(true);
    expect(openai.get('gpt-6.2-sol')?.listed).toBe(false);
    expect(openai.get('gpt-5.3-codex')).toMatchObject({ source: 'openai', listed: true, usd: { in: 1.75, out: 14 } });
    expect(openai.has('gpt-6-cyber')).toBe(false);
  });

  it('sin ningún pase ofrece los catálogos internos, con su fecha', () => {
    expect(de('openai').find((m) => m.model === 'gpt-6.2-sol')).toMatchObject({ source: 'catálogo', date: OPENAI_LIST_DATE, listed: null });
    expect(de('anthropic').find((m) => m.model === 'claude-sonnet-5-5')).toMatchObject({ source: 'catálogo', date: ANTHROPIC_LIST_DATE, listed: null });
    expect(nombres('anthropic')).not.toContain('claude-opus-5-5');
  });

  it('«Permitir» guarda el coste de un modelo de cada proveedor y lo añade a los permitidos', async () => {
    await syncAiModelPrices('manual');
    const admin = { cookie: adminCookie, ...SO };
    const r = await app.inject({ method: 'POST', url: '/api/ai/gateway/prices/allow', payload: { models: ['gpt-6.2-sol', 'claude-sonnet-5-5'] }, headers: admin });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().allowed).toEqual(['gpt-6.2-sol', 'claude-sonnet-5-5']);
    expect(getAllowedModels()).toEqual(expect.arrayContaining(['gpt-6.2-sol', 'claude-sonnet-5-5']));
    expect(getModelPrice('gpt-6.2-sol')).toMatchObject({
      source: 'auto', provider: 'openai', margin_pct: 20, cost_micros_in: micros(2, 0.9), cost_micros_cache_write_1h: micros(5, 0.9), long_threshold_tokens: 272_000,
    });
    expect(getModelPrice('claude-sonnet-5-5')).toMatchObject({ source: 'auto', provider: 'anthropic', cost_micros_in: micros(2.5, 0.9), cost_micros_cache_write_5m: micros(3.125, 0.9) });

    // El listado dice de qué proveedor es cada modelo y cuáles tienen clave, sin devolver ninguna.
    const lista = (await app.inject({ method: 'GET', url: '/api/ai/gateway/prices', headers: admin })).json();
    expect(lista.models.find((m: { model: string }) => m.model === 'gpt-6.2-sol')).toMatchObject({ provider: 'openai' });
    expect(lista.available.map((m: { model: string }) => m.model)).not.toContain('gpt-6.2-sol');
    expect(lista.available.find((m: { model: string }) => m.model === 'gpt-6-luna')).toMatchObject({ provider: 'openai', source: 'openai' });
    expect(lista.providers.map((p: { id: string; hasKey: boolean }) => [p.id, p.hasKey])).toEqual([['gemini', false], ['anthropic', false], ['openai', false]]);
    expect(lista.sync.catalogDates).toEqual({ gemini: GEMINI_LIST_DATE, anthropic: ANTHROPIC_LIST_DATE, openai: OPENAI_LIST_DATE });
    expect(JSON.stringify(lista)).not.toContain('sk-');
  });
});

describe('cuándo se refresca la tarifa', () => {
  it('al emitir una clave se refresca si la última lectura es antigua, y no si es reciente', async () => {
    await ensureFreshPrices();
    expect(getSyncState().last?.ok).toBe(true);
    expect(getModelPrice('gemini-4-carbon')).toBeDefined();

    llamadas = [];
    await ensureFreshPrices();
    expect(llamadas).toEqual([]);

    setSetting('ai.prices.lastAt', String(Date.now() - 2 * 3600_000));
    await ensureFreshPrices();
    expect(llamadas).toContain(GOOGLE_PRICING_URL);
  });

  it('con el automático desactivado o sin salida a internet no se refresca sola', async () => {
    setPricesConfig({ auto: false });
    await ensureFreshPrices();
    await aiPricesTick(new Date());
    expect(llamadas).toEqual([]);

    setPricesConfig({ auto: true });
    process.env.SKYWAY_AI_PRICES_SYNC = 'off';
    await ensureFreshPrices();
    await aiPricesTick(new Date());
    expect(llamadas).toEqual([]);
    expect(getSyncState().lastAt).toBeNull();
  });

  it('el tic diario no repite el pase, salvo que aparezca un modelo permitido sin precio', async () => {
    await aiPricesTick(new Date());
    expect(getSyncState().last?.added).toHaveLength(4);
    llamadas = [];
    await aiPricesTick(new Date());
    expect(llamadas).toEqual([]);

    setAllowedModels([...getAllowedModels(), 'gemini-3.8-flash']);
    await aiPricesTick(new Date());
    expect(getModelPrice('gemini-3.8-flash')).toBeDefined();

    // Un modelo sin tarifa en ninguna fuente no dispara un pase en cada tic.
    setAllowedModels([...getAllowedModels(), 'gemini-inventado-9']);
    await aiPricesTick(new Date());
    expect(getSyncState().last?.missing).toEqual(['gemini-inventado-9']);
    llamadas = [];
    await aiPricesTick(new Date());
    expect(llamadas).toEqual([]);
  });

  it('una instalación recién actualizada, sin la lectura de las tarifas guardada, la obtiene en el siguiente tic', async () => {
    await aiPricesTick(new Date());
    setSetting('ai.prices.lists', null);
    llamadas = [];
    await aiPricesTick(new Date());
    expect(llamadas).toContain(GOOGLE_PRICING_URL);
    llamadas = [];
    await aiPricesTick(new Date());
    expect(llamadas).toEqual([]);
  });

  it('la lectura que guardó una versión anterior (solo la de Gemini) vale hasta el primer pase', async () => {
    await aiPricesTick(new Date());
    setSetting('ai.prices.lists', null);
    setSetting(
      'ai.prices.geminiList',
      JSON.stringify({ at: Date.now(), source: 'google', date: '2026-12-01', prices: { 'gemini-9-de-antes': { in: 1, cache: 0.1, out: 4 } }, heredados: [], listados: null }),
    );
    expect(getListUsd()['gemini-9-de-antes']).toMatchObject({ in: 1, out: 4 });
    // Se ofrece lo que Google publicaba entonces, no el catálogo entero con los modelos retirados.
    const gemini = getAvailableModels().filter((m) => m.provider === 'gemini');
    expect(gemini.map((m) => m.model)).toEqual(['gemini-9-de-antes']);
    expect(gemini[0]).toMatchObject({ source: 'google', date: '2026-12-01', listed: null });

    // El siguiente tic hace el pase que la sustituye por la de todos los proveedores.
    llamadas = [];
    await aiPricesTick(new Date());
    expect(llamadas).toContain(GOOGLE_PRICING_URL);
    expect(getSetting('ai.prices.geminiList')).toBeNull();
    expect(getSetting('ai.prices.lists')).not.toBeNull();
    expect(getListUsd()['gemini-9-de-antes']).toBeUndefined();
  });
});

describe('rutas de precios', () => {
  const admin = () => ({ cookie: adminCookie, ...SO });

  it('«Cargar tarifas de Anthropic» sin tipo de cambio usa el del BCE y la página oficial', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/ai/gateway/prices/anthropic/load', payload: { marginPct: 30 }, headers: admin() });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ source: 'anthropic', fxRate: 0.9, currency: 'EUR' });
    expect(r.json().loaded).toContain('claude-sonnet-5-5');
    // La página trae Sonnet 5.5 a 2,50 $; el catálogo interno, a 2 $: manda la página.
    expect(getModelPrice('claude-sonnet-5-5')).toMatchObject({ source: 'auto', cost_micros_in: micros(2.5, 0.9), margin_pct: 30 });
    expect(getAllowedModels()).toContain('claude-sonnet-5-5');
    expect(llamadas).not.toContain(GOOGLE_PRICING_URL);
  });

  it('con el tipo de cambio escrito se aplica ese', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/ai/gateway/prices/anthropic/load', payload: { fxRate: 1.1, models: ['claude-opus-5-5'] }, headers: admin() });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().fxRate).toBe(1.1);
    expect(getModelPrice('claude-opus-5-5')).toMatchObject({ cost_micros_in: micros(4, 1.1) });
  });

  it('«Actualizar ahora» devuelve la fuente de cada proveedor y el listado la enseña', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/ai/gateway/prices/sync', headers: admin() });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().sources).toEqual({ gemini: 'google', anthropic: 'anthropic', openai: 'openai' });
    const lista = await app.inject({ method: 'GET', url: '/api/ai/gateway/prices', headers: admin() });
    expect(lista.json().sync.last.sources).toEqual({ gemini: 'google', anthropic: 'anthropic', openai: 'openai' });
    const opus = lista.json().models.find((m: { model: string }) => m.model === 'claude-opus-5-5');
    expect(opus).toMatchObject({ source: 'auto', provider: 'anthropic' });
    expect(opus.list_source).toMatchObject({ provider: 'anthropic', source: 'anthropic', fxRate: 0.9 });
  });

  it('el listado ofrece los modelos disponibles y «Permitir» guarda su coste y lo añade a los permitidos', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: DIC_2026 });
    await syncAiModelPrices('manual');
    const leer = async () => (await app.inject({ method: 'GET', url: '/api/ai/gateway/prices', headers: admin() })).json();
    const antes = await leer();
    expect(antes.available.map((m: { model: string }) => m.model)).toContain('gemini-3.8-flash');
    // La referencia de lista es la tarifa leída, no la del catálogo interno.
    expect(antes.list_usd['gemini-3.8-flash']).toMatchObject({ in: 0.75, out: 3.75 });
    expect(getModelPrice('gemini-3.8-flash')).toBeUndefined();

    const r = await app.inject({ method: 'POST', url: '/api/ai/gateway/prices/allow', payload: { models: ['gemini-3.8-flash'] }, headers: admin() });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ allowed: ['gemini-3.8-flash'], currency: 'EUR', fxRate: 0.9 });
    expect(getAllowedModels()).toContain('gemini-3.8-flash');
    const fila = getModelPrice('gemini-3.8-flash')!;
    expect(fila).toMatchObject({ source: 'auto', currency: 'EUR', margin_pct: 20, cost_micros_in: micros(0.75, 0.9), cost_micros_out: micros(3.75, 0.9) });
    expect(JSON.parse(fila.list_source!)).toMatchObject({ provider: 'gemini', source: 'google' });
    expect((await leer()).available.map((m: { model: string }) => m.model)).not.toContain('gemini-3.8-flash');

    // El pase siguiente la encuentra ya escrita, y repetir la petición no cambia nada.
    expect((await syncAiModelPrices('manual')).unchanged).toContain('gemini-3.8-flash');
    const otra = await app.inject({ method: 'POST', url: '/api/ai/gateway/prices/allow', payload: { models: ['gemini-3.8-flash'] }, headers: admin() });
    expect(otra.json().allowed).toEqual([]);
  });

  it('«Permitir» respeta un coste fijado a mano y rechaza un modelo sin tarifa', async () => {
    await syncAiModelPrices('manual');
    setModelPrice({ model: 'gemini-3.1-flash-lite', cost_micros_in: 111, cost_micros_cache: 11, cost_micros_out: 999, margin_pct: 10, currency: 'EUR', source: 'manual' });
    const r = await app.inject({ method: 'POST', url: '/api/ai/gateway/prices/allow', payload: { models: ['gemini-3.1-flash-lite'] }, headers: admin() });
    expect(r.statusCode, r.body).toBe(200);
    expect(getAllowedModels()).toContain('gemini-3.1-flash-lite');
    expect(getModelPrice('gemini-3.1-flash-lite')).toMatchObject({ source: 'manual', cost_micros_in: 111, margin_pct: 10 });

    // Ni uno de los pedidos se permite si alguno no tiene tarifa.
    const mal = await app.inject({ method: 'POST', url: '/api/ai/gateway/prices/allow', payload: { models: ['gemini-3.8-flash', 'gemini-inventado-9'] }, headers: admin() });
    expect(mal.statusCode).toBe(400);
    expect(mal.json().error).toContain('gemini-inventado-9');
    expect(getAllowedModels()).not.toContain('gemini-3.8-flash');
    expect(getAllowedModels()).not.toContain('gemini-inventado-9');
  });

  it('«Permitir» sin tipo de cambio no permite el modelo: no se sirve sin precio', async () => {
    await syncAiModelPrices('manual');
    red.fx = null;
    for (const k of ['ai.prices.fx', 'ai.prices.fxAt']) setSetting(k, null);
    const r = await app.inject({ method: 'POST', url: '/api/ai/gateway/prices/allow', payload: { models: ['gemini-3.8-flash'] }, headers: admin() });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('USD→EUR');
    expect(getAllowedModels()).not.toContain('gemini-3.8-flash');
    expect(getModelPrice('gemini-3.8-flash')).toBeUndefined();
  });

  it('guardar solo el margen desde el panel no saca la fila del automático; tocar el tramo largo, sí', async () => {
    await syncAiModelPrices('manual');
    const leer = async () => (await app.inject({ method: 'GET', url: '/api/ai/gateway/prices', headers: admin() })).json().models.find((m: { model: string }) => m.model === 'claude-haiku-5-5');
    const fila = await leer();
    const cuerpo = {
      costCentsMtokIn: fila.cost_cents_mtok_in, costCentsMtokCache: fila.cost_cents_mtok_cache, costCentsMtokOut: fila.cost_cents_mtok_out, marginPct: 40,
      costCentsMtokCacheWrite5m: fila.cost_cents_mtok_cache_write_5m, costCentsMtokCacheWrite1h: fila.cost_cents_mtok_cache_write_1h,
      longThresholdTokens: fila.long_threshold_tokens, longCostCentsMtokIn: fila.long_cost_cents_mtok_in, longCostCentsMtokCache: fila.long_cost_cents_mtok_cache,
      longCostCentsMtokOut: fila.long_cost_cents_mtok_out, longCostCentsMtokCacheWrite5m: fila.long_cost_cents_mtok_cache_write_5m,
      longCostCentsMtokCacheWrite1h: fila.long_cost_cents_mtok_cache_write_1h,
    };
    const r = await app.inject({ method: 'PUT', url: '/api/ai/gateway/prices/claude-haiku-5-5', payload: cuerpo, headers: admin() });
    expect(r.statusCode, r.body).toBe(200);
    expect(getModelPrice('claude-haiku-5-5')).toMatchObject({ source: 'auto', margin_pct: 40, long_cost_micros_in: micros(0.5, 0.9) });

    const r2 = await app.inject({ method: 'PUT', url: '/api/ai/gateway/prices/claude-haiku-5-5', payload: { ...cuerpo, longThresholdTokens: 50_000 }, headers: admin() });
    expect(r2.statusCode, r2.body).toBe(200);
    expect(getModelPrice('claude-haiku-5-5')).toMatchObject({ source: 'manual', long_threshold_tokens: 50_000 });
  });
});
