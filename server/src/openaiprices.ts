/**
 * Tarifa de OpenAI. Se lee de su página oficial de precios (la versión en
 * Markdown) y, sin conexión, del catálogo interno fechado de este fichero. La
 * sincronización de `aiprices.ts` la aplica junto con las de Gemini y Anthropic.
 *
 * De la página solo cuenta la tarifa «Standard» por token de texto. Las demás
 * velocidades (Fast, Ultrafast, Batch, Flex) y lo que se cobra en otra unidad
 * (imagen, audio, sesiones, herramientas) no entran: el gateway solo deja pasar
 * peticiones estándar de texto, que son las que sabe medir.
 */
import type { ListPrice } from './aiprices';

/** Página oficial de precios en Markdown. */
export const OPENAI_PRICING_URL = 'https://developers.openai.com/api/docs/pricing.md';

/** Fecha de la tarifa recogida aquí (USD por millón de tokens). */
export const OPENAI_LIST_DATE = '2026-12-20';

/**
 * Entrada a partir de la cual toda la petición pasa a la tarifa «Long» (la
 * entrada cuenta entera, también la leída de caché). Es el valor de la página;
 * si esta publica otro, manda el suyo.
 */
export const OPENAI_LONG_THRESHOLD = 272_000;

/**
 * Tarifa de un modelo. La lectura de caché sin precio propio se cobra como
 * entrada (así lo factura OpenAI cuando no hay descuento), y lo mismo las
 * escrituras de caché de 30 min y de 12 h, que ocupan las columnas de escritura
 * corta y larga de `ai_model_prices`.
 */
function tarifa(input: number, output: number, cached?: number, w30m?: number, w12h?: number): Omit<ListPrice, 'long'> {
  return { in: input, cache: cached ?? input, out: output, cacheWrite5m: w30m ?? input, cacheWrite1h: w12h ?? input };
}

/** Modelo con tramo largo: la segunda tarifa rige desde `OPENAI_LONG_THRESHOLD` tokens de entrada. */
function conLargo(corta: Omit<ListPrice, 'long'>, larga: Omit<ListPrice, 'long'>, threshold = OPENAI_LONG_THRESHOLD): ListPrice {
  return { ...corta, long: { threshold, in: larga.in, cache: larga.cache, out: larga.out, cacheWrite5m: larga.cacheWrite5m, cacheWrite1h: larga.cacheWrite1h } };
}

/**
 * Catálogo interno: la tabla «Standard» de la página oficial en la fecha de
 * arriba. Ids exactos de la API. Solo modelos de texto de uso general; los de
 * acceso restringido o de otra modalidad no se recogen.
 */
export const OPENAI_LIST_USD: Record<string, ListPrice> = {
  'gpt-6.3-astra': conLargo(tarifa(8, 40, 0.4, 10, 20), tarifa(16, 60, 0.8, 20, 40)),
  'gpt-6.2-sol': conLargo(tarifa(2, 10, 0.1, 2.5, 5), tarifa(4, 15, 0.2, 5, 10)),
  'gpt-6.1-terra': conLargo(tarifa(1, 5, 0.05, 1.25, 2.5), tarifa(2, 7.5, 0.1, 2.5, 5)),
  'gpt-6-luna': conLargo(tarifa(0.1, 0.5, 0.01, 0.125, 0.25), tarifa(0.2, 0.75, 0.02, 0.25, 0.5)),
  'gpt-6.2-astra': conLargo(tarifa(8, 40, 0.4, 10, 20), tarifa(16, 60, 0.8, 20, 40)),
  'gpt-6-astra': conLargo(tarifa(10, 50, 1, 12.5, 25), tarifa(20, 75, 2, 25, 50)),
  'gpt-6.1-sol': conLargo(tarifa(2, 10, 0.1, 2.5, 5), tarifa(4, 15, 0.2, 5, 10)),
  'gpt-6-sol': conLargo(tarifa(2, 10, 0.2, 2.5, 5), tarifa(4, 15, 0.4, 5, 10)),
  'gpt-5.6-sol': conLargo(tarifa(5, 30, 0.5, 6.25, 12.5), tarifa(10, 45, 1, 12.5, 25)),
  'gpt-5.6-terra': conLargo(tarifa(2, 12, 0.2, 2.5, 5), tarifa(4, 18, 0.4, 5, 10)),
  'gpt-5.6-luna': conLargo(tarifa(0.2, 1.2, 0.02, 0.25, 0.5), tarifa(0.4, 1.8, 0.04, 0.5, 1)),
  'gpt-5.5': conLargo(tarifa(5, 30, 0.5), tarifa(10, 45, 1)),
  'gpt-5.5-pro': conLargo(tarifa(30, 180), tarifa(60, 270)),
  'gpt-5.4': conLargo(tarifa(2.5, 15, 0.25), tarifa(5, 22.5, 0.5)),
  'gpt-5.4-pro': conLargo(tarifa(30, 180), tarifa(60, 270)),
  'gpt-5.4-mini': tarifa(0.75, 4.5, 0.075),
  'gpt-5.4-nano': tarifa(0.2, 1.25, 0.02),
  'gpt-5.2': tarifa(1.75, 14, 0.175),
  'gpt-5.2-pro': tarifa(21, 168),
  'gpt-5.1': tarifa(1.25, 10, 0.125),
  'gpt-4.1': tarifa(2, 8, 0.5),
  'gpt-4.1-mini': tarifa(0.4, 1.6, 0.1),
  'gpt-4o': tarifa(2.5, 10, 1.25),
  'gpt-4o-mini': tarifa(0.15, 0.6, 0.075),
};

// ---------- lectura de la página oficial ----------

/** Importe en dólares de una celda («$0.125» → 0.125); «-» y «Free» no son un precio. */
function usd(cell: string | undefined): number | null {
  const m = /^\$\s*([0-9]+(?:\.[0-9]+)?)$/.exec((cell ?? '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  // Misma cota de cordura que las otras tarifas: fuera de rango es un fallo de lectura.
  return Number.isFinite(n) && n > 0 && n <= 1000 ? n : null;
}

/** Celdas de una fila de tabla Markdown («| a | b |» → ['a', 'b']). */
function celdas(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

/**
 * Familias que no se tarifan por token de texto o que cobran algo más que los
 * tokens (imagen, audio, voz en directo, transcripción, embeddings, moderación
 * y los modelos con búsqueda integrada).
 */
const NO_TEXTO_RE = /(?:^|-)(?:image|audio|realtime|live|tts|transcribe|whisper|embedding|moderation|search|sora|dall)(?:-|$)/;

/** ¿Es un id de modelo de texto de OpenAI que este gateway sabe medir? */
export function esModeloDeTextoOpenAI(id: string): boolean {
  return /^(?:gpt-[a-z0-9][a-z0-9.-]*|o[0-9][a-z0-9.-]*|chat-latest)$/.test(id) && !NO_TEXTO_RE.test(id);
}

/** Nombre de la celda → id del modelo y, si la fila lo dice, su tramo («gpt-6-cyber (long context)»). */
function modelo(cell: string): { id: string; tramo: 'corto' | 'largo' | null } | null {
  const texto = cell.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]*>/g, '').trim();
  const id = texto.replace(/\(.*$/, '').trim().toLowerCase();
  if (!esModeloDeTextoOpenAI(id)) return null;
  const tramo = /\(\s*long context\s*\)/i.test(texto) ? 'largo' : /\(\s*short context\s*\)/i.test(texto) ? 'corto' : null;
  return { id, tramo };
}

/** Lo que se saca de la página: la tarifa y qué modelos son de la tabla de especializados. */
export interface LecturaOpenAI {
  prices: Record<string, ListPrice>;
  /**
   * Modelos de la tabla «Specialized models» (acceso restringido, configuraciones
   * por sector, Codex…). Tienen tarifa, pero no todas las claves los pueden usar:
   * solo se ofrecen si la clave del operador los lista.
   */
  especializados: Set<string>;
}

/** Tablas (cabecera en minúsculas y filas) de un trozo de Markdown. */
function tablas(md: string): { head: string[]; rows: string[][] }[] {
  const out: { head: string[]; rows: string[][] }[] = [];
  const lines = md.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim().startsWith('|')) continue;
    const head = celdas(lines[i]).map((c) => c.toLowerCase());
    const rows: string[][] = [];
    for (i += 1; i < lines.length && lines[i].trim().startsWith('|'); i++) {
      const row = celdas(lines[i]);
      if (!row.every((c) => /^:?-+:?$/.test(c))) rows.push(row);
    }
    out.push({ head, rows });
  }
  return out;
}

/**
 * Lee la tarifa «Standard» de la página de precios de OpenAI:
 *  - la sección «Standard pricing data», con una tabla de modelos con tarifa
 *    corta y larga y otra de modelos con una sola tarifa;
 *  - la primera tabla de «Specialized models», solo si va bajo la etiqueta
 *    «Standard»; ahí el tramo va en el nombre de la fila.
 * Las columnas se localizan por el texto de la cabecera. Es contenido ajeno:
 * una fila sin entrada o sin salida se descarta, y una tabla con columnas que
 * no se reconocen, también.
 */
export function leerPaginaOpenAI(md: string): LecturaOpenAI {
  const prices: Record<string, ListPrice> = {};
  const especializados = new Set<string>();
  // El umbral del tramo largo lo dice la propia página («use Short for requests
  // with up to 272,000 input tokens»). Otra frase con otra cifra de tokens no vale:
  // un umbral mal leído y bajo cobraría casi todo a la tarifa larga.
  const umbralTexto = /requests with up to\s+([0-9][0-9,]*)\s+input tokens/i.exec(md)?.[1];
  const umbralLeido = umbralTexto ? Number(umbralTexto.replace(/,/g, '')) : NaN;
  const threshold = Number.isFinite(umbralLeido) && umbralLeido >= 100_000 ? umbralLeido : OPENAI_LONG_THRESHOLD;

  const col = (head: string[], name: string) => head.indexOf(name);
  const fila = (row: string[], c: { in: number; out: number; cache: number; w30: number; w12: number }) => {
    const input = usd(row[c.in]);
    const output = usd(row[c.out]);
    if (input == null || output == null) return null;
    return tarifa(input, output, usd(row[c.cache]) ?? undefined, usd(row[c.w30]) ?? undefined, usd(row[c.w12]) ?? undefined);
  };

  // Sección principal: desde su título hasta el siguiente (el de otra velocidad).
  const inicio = /^#{2,4}\s+Standard pricing data\s*$/m.exec(md);
  if (inicio) {
    const resto = md.slice(inicio.index + inicio[0].length);
    const fin = /^#{1,6}\s/m.exec(resto);
    for (const t of tablas(fin ? resto.slice(0, fin.index) : resto)) {
      const m = col(t.head, 'model');
      if (m < 0) continue;
      const corta = {
        in: col(t.head, 'short context input'), out: col(t.head, 'short context output'), cache: col(t.head, 'short context cached input'),
        w30: col(t.head, 'short context 30m write'), w12: col(t.head, 'short context 12h write'),
      };
      const larga = {
        in: col(t.head, 'long context input'), out: col(t.head, 'long context output'), cache: col(t.head, 'long context cached input'),
        w30: col(t.head, 'long context 30m write'), w12: col(t.head, 'long context 12h write'),
      };
      const simple = { in: col(t.head, 'input'), out: col(t.head, 'output'), cache: col(t.head, 'cached input'), w30: col(t.head, '30m write'), w12: col(t.head, '12h write') };
      const conTramos = corta.in >= 0 && corta.out >= 0;
      if (!conTramos && (simple.in < 0 || simple.out < 0)) continue;
      for (const row of t.rows) {
        const mod = modelo(row[m] ?? '');
        if (!mod || prices[mod.id]) continue;
        const base = fila(row, conTramos ? corta : simple);
        if (!base) continue;
        const largo = conTramos && larga.in >= 0 && larga.out >= 0 ? fila(row, larga) : null;
        prices[mod.id] = largo ? conLargo(base, largo, threshold) : base;
      }
    }
  }

  // Modelos especializados: la primera tabla tras el ancla, que va bajo la
  // etiqueta «Standard». Si la página cambia el orden y la primera pasa a ser de
  // otra velocidad, no se lee: esos precios no son los que cobra el gateway.
  const ancla = md.indexOf('id="specialized-models"');
  if (ancla >= 0) {
    const seccion = md.slice(ancla);
    const primera = /^[ \t]*\|/m.exec(seccion);
    const etiquetas = (primera ? seccion.slice(0, primera.index) : '').match(/^[ \t]*(?:Standard|Fast|Ultrafast|Priority|Batch|Flex)[ \t]*$/gim) ?? [];
    const estandar = etiquetas.length > 0 && etiquetas[etiquetas.length - 1].trim().toLowerCase() === 'standard';
    const t = estandar ? tablas(seccion)[0] : undefined;
    if (t && col(t.head, 'model') >= 0 && col(t.head, 'input') >= 0 && col(t.head, 'output') >= 0) {
      const m = col(t.head, 'model');
      const c = { in: col(t.head, 'input'), out: col(t.head, 'output'), cache: col(t.head, 'cached input'), w30: col(t.head, '30m write'), w12: col(t.head, '12h write') };
      const cortas = new Map<string, Omit<ListPrice, 'long'>>();
      const largas = new Map<string, Omit<ListPrice, 'long'>>();
      for (const row of t.rows) {
        const mod = modelo(row[m] ?? '');
        const precio = mod ? fila(row, c) : null;
        if (!mod || !precio) continue;
        const destino = mod.tramo === 'largo' ? largas : cortas;
        if (!destino.has(mod.id)) destino.set(mod.id, precio);
      }
      // Un tramo largo sin su tramo corto no es una tarifa completa: no se guarda.
      for (const [id, base] of cortas) {
        if (prices[id]) continue;
        const largo = largas.get(id);
        prices[id] = largo ? conLargo(base, largo, threshold) : base;
        especializados.add(id);
      }
    }
  }
  return { prices, especializados };
}

/** Tarifa de la página oficial de OpenAI (ver `leerPaginaOpenAI`). */
export function parseOpenAIPricingMarkdown(md: string): Record<string, ListPrice> {
  return leerPaginaOpenAI(md).prices;
}
