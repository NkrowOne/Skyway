/**
 * Qué modelo responde por otro que su proveedor ha retirado. Solo guarda y lee:
 * cuándo y por cuál se cambia lo decide `aisustitutos.ts`. Va aparte porque lo
 * consultan el gateway, la IA interna y la explicación de fallos, y desde aquí
 * no se importa a ninguno.
 */
import { getSetting, setSetting } from './db';
import type { AiProvider } from './aiproviders';
import { safeParse } from './util';

const AJUSTE = 'ai.sustituciones.v1';
const AJUSTE_ACTIVO = 'ai.sustituciones.activas';

/**
 * `programada`: elegida y avisada, con fecha. `aplicada`: ya responde el
 * sustituto. `deshecha`: la ha deshecho una persona y no se repite.
 * `sin_sustituto`: no hay ninguno equivalente; la decide una persona.
 */
export type EstadoSustitucion = 'programada' | 'aplicada' | 'deshecha' | 'sin_sustituto';

/** Variable de un servicio que nombraba el modelo anterior. */
export interface CambioServicio {
  serviceId: string;
  clave: string;
  despliegue: string | null;
  estado: 'desplegando' | 'hecho' | 'fallido';
}

export interface Sustitucion {
  model: string;
  provider: AiProvider;
  /** null: nadie lo usaba y solo se ha dejado de ofrecer, o no hay ninguno equivalente. */
  sustituto: string | null;
  estado: EstadoSustitucion;
  /** Día en que lo retira el proveedor (AAAA-MM-DD), si lo ha publicado. */
  fecha: string | null;
  detectadaAt: number;
  aplicarAt: number;
  aplicadaAt: number | null;
  /** Cuánto cambia el precio, en %. null: no se conoce el del modelo anterior. */
  variacionPct: number | null;
  /** El anterior estaba en «Modelos permitidos» (para devolverlo al deshacer). */
  permitido: boolean;
  /** Cuándo se avisó a cada cuenta que lo usa. */
  avisadas: Record<string, number>;
  servicios: CambioServicio[];
}

export function sustituciones(): Record<string, Sustitucion> {
  const v = safeParse<Record<string, Sustitucion> | null>(getSetting(AJUSTE), null);
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
/** Relee antes de escribir: entre medias puede haber cambiado otra (una espera de red, una persona). */
export function guardarSustitucion(s: Sustitucion): void {
  setSetting(AJUSTE, JSON.stringify({ ...sustituciones(), [s.model]: s }));
}

export const sustitucionAutomatica = (): boolean => getSetting(AJUSTE_ACTIVO) !== '0';
export const setSustitucionAutomatica = (v: boolean): void => setSetting(AJUSTE_ACTIVO, v ? null : '0');

/** El modelo que atiende hoy lo que se pide a `model`. Un sustituto puede retirarse a su vez. */
export function modeloVigente(model: string, todas = sustituciones()): string {
  let m = model;
  for (let i = 0; i < 5; i++) {
    const s = Object.hasOwn(todas, m) ? todas[m] : undefined;
    if (s?.estado !== 'aplicada' || !s.sustituto || s.sustituto === model) break;
    m = s.sustituto;
  }
  return m;
}

/** ¿Esta clave puede usar el modelo? Una limitada al modelo anterior sirve para su sustituto. */
export function claveAdmite(keyAllowed: string[], model: string): boolean {
  if (keyAllowed.length === 0 || keyAllowed.includes(model)) return true;
  const todas = sustituciones();
  return keyAllowed.some((m) => modeloVigente(m, todas) === model);
}

/** Lo que tarda en aplicarse una subida de precio desde que se avisa. */
export const PLAZO_SUBIDA_MS = 30 * 86_400_000;

/**
 * Modelo con cuyo precio se compara la venta mientras no hayan pasado 30 días
 * desde el aviso a la cuenta: hasta entonces paga, como mucho, lo de antes.
 */
export function precioRespetado(workspaceId: string, pedido: string, now = Date.now()): string | null {
  const todas = sustituciones();
  let m = pedido;
  // Cada cambio de la cadena tiene su propio aviso: manda el primero que aún está en plazo.
  for (let i = 0; i < 5; i++) {
    const s = Object.hasOwn(todas, m) ? todas[m] : undefined;
    if (s?.estado !== 'aplicada' || !s.sustituto) return null;
    const aviso = s.avisadas[workspaceId];
    if (aviso === undefined || now - aviso < PLAZO_SUBIDA_MS) return m;
    m = s.sustituto;
  }
  return null;
}

/** Ya no se ofrece porque lo ha retirado su proveedor: nada debe volver a permitirlo automáticamente. */
export const estaSustituido = (model: string, todas = sustituciones()): boolean => Object.hasOwn(todas, model) && todas[model].estado === 'aplicada';

/**
 * El mismo cuerpo sin los parámetros que los modelos nuevos ya no admiten. Se
 * usa solo si el sustituto ha rechazado el original (400, que no se cobra).
 * Devuelve null si no hay nada que quitar.
 */
export function cuerpoCompatible(provider: AiProvider, body: Record<string, unknown>): Record<string, unknown> | null {
  const out = { ...body };
  const quitar = provider === 'anthropic'
    ? ['temperature', 'top_p', 'top_k', 'thinking']
    : ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'logit_bias', 'logprobs', 'top_logprobs'];
  let cambia = false;
  if (provider === 'gemini') {
    const g = out.generationConfig as Record<string, unknown> | undefined;
    if (g && typeof g === 'object' && 'thinkingConfig' in g) {
      const { thinkingConfig: _fuera, ...resto } = g;
      out.generationConfig = resto;
      cambia = true;
    }
    if ('reasoning_effort' in out) {
      delete out.reasoning_effort;
      cambia = true;
    }
    return cambia ? out : null;
  }
  for (const k of quitar) {
    if (k in out) {
      delete out[k];
      cambia = true;
    }
  }
  if (provider === 'openai' && 'max_tokens' in out) {
    out.max_completion_tokens ??= out.max_tokens;
    delete out.max_tokens;
    cambia = true;
  }
  return cambia ? out : null;
}
