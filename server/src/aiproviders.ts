/**
 * Proveedores del gateway de IA. Todo lo que distingue a un proveedor de otro
 * (cómo se llama, dónde está su API, en qué ajuste se guarda la clave del
 * operador y qué modelos son suyos) vive aquí, en una sola tabla. El resto del
 * código recorre `AI_PROVIDERS` o pregunta por un proveedor concreto: añadir
 * otro es añadir una fila, no repasar cada condición.
 *
 * La clave del operador se guarda cifrada (`ajustessecretos.ts`) y nunca se
 * devuelve ni se registra: hacia fuera solo sale si existe.
 */
import { AjusteSecreto, guardarSecreto, leerSecreto } from './ajustessecretos';
import { getSetting, setSetting } from './db';
import { probarClave } from './probarclave';

export type AiProvider = 'gemini' | 'anthropic' | 'openai';

interface ProviderDef {
  /** Nombre con el que se enseña el proveedor. */
  label: string;
  /** Quién publica su tarifa (para «tarifa oficial de …»). */
  vendor: string;
  /** Host de su API. Configurable para un proxy propio del operador o las pruebas. */
  defaultBaseUrl: string;
  keySetting: AjusteSecreto;
  baseUrlSetting: string;
  /** ¿Es suyo un modelo con este nombre? Gemini no lo define: se queda con el resto. */
  owns?: (model: string) => boolean;
  /**
   * Cuántas veces la entrada vale una escritura de caché corta y una larga cuando
   * la fila de precios no trae el suyo (una tarifa manual sin esas casillas). Es
   * el recargo que publica cada proveedor para sus modelos actuales.
   */
  cacheWrite: readonly [corta: number, larga: number];
  /** Una petición que solo lista modelos: dice si la clave vale, sin gastar. */
  modelos: { ruta: string; cabeceras: (key: string) => Record<string, string>; rechazo: readonly number[]; limitada?: RegExp };
}

const DEFS: Record<AiProvider, ProviderDef> = {
  gemini: {
    label: 'Gemini',
    vendor: 'Google',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    keySetting: 'ai.geminiApiKey',
    baseUrlSetting: 'ai.geminiBaseUrl',
    cacheWrite: [1.25, 2],
    // Google contesta 400 a una clave que no existe.
    modelos: { ruta: '/v1beta/models?pageSize=1', cabeceras: (key) => ({ 'x-goog-api-key': key }), rechazo: [400, 401, 403] },
  },
  anthropic: {
    label: 'Anthropic',
    vendor: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    keySetting: 'ai.anthropicApiKey',
    baseUrlSetting: 'ai.anthropicBaseUrl',
    owns: (model) => model.startsWith('claude-'),
    cacheWrite: [1.25, 2],
    modelos: { ruta: '/v1/models?limit=1', cabeceras: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }), rechazo: [401, 403] },
  },
  openai: {
    label: 'OpenAI',
    vendor: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com',
    keySetting: 'ai.openaiApiKey',
    baseUrlSetting: 'ai.openaiBaseUrl',
    // `gpt-…`, las series `o3`, `o4-mini`…, `chatgpt-…`, `codex-…` y el alias `chat-latest`.
    owns: (model) => /^(?:gpt-|chatgpt-|codex-|o[0-9])/.test(model) || model === 'chat-latest',
    cacheWrite: [1.25, 2.5],
    // A una clave sin permiso para listar modelos le contesta 401 o 403 con los permisos que le faltan, y aun así vale.
    modelos: { ruta: '/v1/models', cabeceras: (key) => ({ authorization: `Bearer ${key}` }), rechazo: [401, 403], limitada: /missing scopes/i },
  },
};

/** Orden fijo en el que se enseñan y se recorren. */
export const AI_PROVIDERS: readonly AiProvider[] = ['gemini', 'anthropic', 'openai'];

export const isAiProvider = (v: unknown): v is AiProvider => typeof v === 'string' && Object.prototype.hasOwnProperty.call(DEFS, v);

/** Proveedor guardado en una fila (`ai_usage_hourly`, `ai_model_prices`); lo que no se reconozca cuenta como Gemini, el primero que hubo. */
export const asAiProvider = (v: unknown): AiProvider => (isAiProvider(v) ? v : 'gemini');

/**
 * Proveedor de un modelo por su nombre. Gemini es el de por defecto porque fue
 * el primero: un nombre que nadie reclama se sigue tratando como suyo.
 */
export function providerOf(model: string): AiProvider {
  for (const p of AI_PROVIDERS) if (DEFS[p].owns?.(model)) return p;
  return 'gemini';
}

export const providerLabel = (p: AiProvider): string => DEFS[p].label;
export const providerVendor = (p: AiProvider): string => DEFS[p].vendor;
/** Recargo de una escritura de caché sin precio propio: [corta, larga] veces la entrada. */
export const cacheWriteFallback = (p: AiProvider): readonly [number, number] => DEFS[p].cacheWrite;

export function getProviderApiKey(p: AiProvider): string | null {
  return leerSecreto(DEFS[p].keySetting);
}
export function setProviderApiKey(p: AiProvider, v: string | null): void {
  guardarSecreto(DEFS[p].keySetting, v);
}
export function getProviderBaseUrl(p: AiProvider): string {
  return (getSetting(DEFS[p].baseUrlSetting) || DEFS[p].defaultBaseUrl).replace(/\/+$/, '');
}
export function setProviderBaseUrl(p: AiProvider, v: string | null): void {
  setSetting(DEFS[p].baseUrlSetting, v);
}

/** Dónde se guardan su clave y su dirección. */
export const ajustesDeProveedor = (p: AiProvider): readonly string[] => [DEFS[p].keySetting, DEFS[p].baseUrlSetting];

/** Pregunta al proveedor si la clave del operador vale. No gasta. */
export async function probarProveedor(p: AiProvider): Promise<void> {
  const key = getProviderApiKey(p);
  const { ruta, cabeceras, ...respuesta } = DEFS[p].modelos;
  if (key) await probarClave(DEFS[p].label, `${getProviderBaseUrl(p)}${ruta}`, { headers: cabeceras(key), ...respuesta });
}

/** ¿Puede la clave del operador usar este modelo? Lee su ficha, sin gastar. null si no se ha podido saber. */
export async function modeloEnProveedor(p: AiProvider, model: string): Promise<boolean | null> {
  const key = getProviderApiKey(p);
  if (!key) return null;
  const ruta = DEFS[p].modelos.ruta.split('?')[0];
  try {
    const r = await fetch(`${getProviderBaseUrl(p)}${ruta}/${encodeURIComponent(model)}`, { headers: DEFS[p].modelos.cabeceras(key), signal: AbortSignal.timeout(10_000) });
    await r.body?.cancel().catch(() => undefined);
    return r.ok ? true : r.status === 404 ? false : null;
  } catch {
    return null;
  }
}

/** Proveedores con clave del operador. */
export const configuredProviders = (): AiProvider[] => AI_PROVIDERS.filter((p) => !!getProviderApiKey(p));
/** Hay gateway utilizable: algún proveedor tiene clave. */
export const anyProviderConfigured = (): boolean => AI_PROVIDERS.some((p) => !!getProviderApiKey(p));

/** Estado de cada proveedor para los paneles (nunca la clave: solo si existe). */
export function providersStatus(): { id: AiProvider; label: string; hasKey: boolean; baseUrl: string }[] {
  return AI_PROVIDERS.map((id) => ({ id, label: DEFS[id].label, hasKey: !!getProviderApiKey(id), baseUrl: getProviderBaseUrl(id) }));
}
