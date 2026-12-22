/**
 * IA de uso interno: la que usa la propia empresa (hoy, leer lo que contestan
 * negocios y clientes), aparte del gateway que se revende.
 *
 * - Su clave es otra, y solo vale para esto. No cae a la del gateway si falta:
 *   el saldo de una no debe pagar lo de la otra (Legal, 22-12-2026). Se guarda
 *   cifrada, solo se cambia con la sesión del navegador y nunca se devuelve.
 * - El gasto se mide con las tarifas del gateway (`getListUsd`) y se apunta en
 *   su registro con la «cuenta» `CUENTA_USO_INTERNO`, que nunca se factura.
 * - Tope al mes: al alcanzarlo no se hace ninguna petición más hasta el
 *   siguiente. Todo lo que depende de esta IA sigue funcionando a mano.
 */
import Anthropic from '@anthropic-ai/sdk';
import { anthropicSegments } from './aigateway';
import { getListUsd, getPricesConfig } from './aiprices';
import { getProviderBaseUrl } from './aiproviders';
import { CUENTA_USO_INTERNO } from './aiusage';
import { aiUsageAggregate, getSetting, recordAiUsageEvent, setSetting } from './db';
import { cifrarSecreto, descifrarSecreto } from './registrador';

const CLAVE = 'ai.interna.clave';
const TOPE = 'ai.interna.topeCents';
export const TOPE_DEFECTO_CENTS = 1_500;
export const MODELO_INTERNO = 'claude-sonnet-5-6';
const HORA_MS = 3_600_000;
const MAX_TOKENS = 8_000;
const TIMEOUT_MS = 90_000;

export class IaInternaError extends Error {
  constructor(
    readonly code: 'sin_clave' | 'tope' | 'clave_rechazada' | 'sin_respuesta' | 'no_valida',
    message: string,
  ) {
    super(message);
  }
}

const clave = (): string | null => descifrarSecreto(getSetting(CLAVE));

function topeCents(): number {
  const n = Number(getSetting(TOPE) ?? NaN);
  return Number.isInteger(n) && n >= 0 ? n : TOPE_DEFECTO_CENTS;
}

/** Gasto del mes natural en curso, en céntimos. */
export function gastoInternoCents(now = Date.now()): number {
  const d = new Date(now);
  const desde = Math.floor(new Date(d.getFullYear(), d.getMonth(), 1).getTime() / HORA_MS);
  // La explicación de despliegues también es uso interno, pero va con la clave del gateway y gasta el tope total.
  const micros = aiUsageAggregate(CUENTA_USO_INTERNO, desde, Math.floor(now / HORA_MS) + 1).filter((r) => r.provider === 'anthropic').reduce((t, r) => t + r.cost_micros, 0);
  return micros / 1e6;
}

export interface EstadoIaInterna {
  configurada: boolean;
  topeCents: number;
  gastoCents: number;
  modelo: string;
  /** Puede hacer peticiones ahora mismo. */
  disponible: boolean;
}

export function estadoIaInterna(): EstadoIaInterna {
  const configurada = !!clave();
  const gasto = gastoInternoCents();
  return { configurada, topeCents: topeCents(), gastoCents: Math.ceil(gasto), modelo: MODELO_INTERNO, disponible: configurada && gasto < topeCents() };
}

/** `clave` vacía la elimina; sin el campo no cambia. */
export function guardarIaInterna(c: { clave?: string; topeCents?: number }): EstadoIaInterna {
  if (c.clave !== undefined) setSetting(CLAVE, c.clave ? cifrarSecreto(c.clave) : null);
  if (c.topeCents !== undefined) setSetting(TOPE, String(c.topeCents));
  return estadoIaInterna();
}

const cliente = (apiKey: string) => new Anthropic({ apiKey, authToken: null, baseURL: getProviderBaseUrl('anthropic'), timeout: TIMEOUT_MS, maxRetries: 1, logLevel: 'off' });

/** Pregunta a Anthropic si la clave vale (no gasta). Sin red no se puede saber: null. */
export async function claveValida(apiKey: string): Promise<boolean | null> {
  try {
    await cliente(apiKey).models.retrieve(MODELO_INTERNO);
    return true;
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return false;
    return null;
  }
}

function apuntarGasto(r: Anthropic.Message): void {
  const cfg = getPricesConfig();
  const usd = getListUsd()[MODELO_INTERNO];
  // Sin cambio guardado se cuenta un dólar como un euro: si falla, que sea por exceso.
  const cambio = cfg.fxRate ?? 1;
  const usos = anthropicSegments(r.usage);
  const t = usos.reduce((a, u) => ({ in: a.in + u.in, cr: a.cr + u.cacheRead, w5: a.w5 + u.cacheWrite5m, w1: a.w1 + u.cacheWrite1h, out: a.out + u.out }), { in: 0, cr: 0, w5: 0, w1: 0, out: 0 });
  const dolares = (t.in * usd.in + t.cr * usd.cache + t.w5 * (usd.cacheWrite5m ?? usd.in * 1.25) + t.w1 * (usd.cacheWrite1h ?? usd.in * 2) + t.out * usd.out) / 1e6;
  recordAiUsageEvent({
    idempotencyKey: `interno:${r.id}`,
    workspaceId: CUENTA_USO_INTERNO,
    keyId: null,
    provider: 'anthropic',
    model: MODELO_INTERNO,
    billing: 'cost_plus',
    currency: cfg.currency,
    tokensIn: t.in,
    tokensCacheRead: t.cr,
    tokensCacheWrite5m: t.w5,
    tokensCacheWrite1h: t.w1,
    tokensOut: t.out,
    costMicros: Math.round(dolares * cambio * 100 * 1e6),
    saleMicros: 0,
    incluida: false,
    estimated: false,
    ts: Date.now(),
  });
}

/**
 * Una pregunta con respuesta en JSON según `esquema` (JSON Schema). Devuelve el
 * JSON sin validar: lo valida quien llama. Lanza `IaInternaError`.
 */
export async function preguntarJson(p: { sistema: string; mensaje: string; esquema: Record<string, unknown> }): Promise<unknown> {
  const apiKey = clave();
  if (!apiKey) throw new IaInternaError('sin_clave', 'Falta la clave de Anthropic para uso interno.');
  if (gastoInternoCents() >= topeCents()) throw new IaInternaError('tope', 'Se ha alcanzado el tope mensual de la IA de uso interno.');
  let r: Anthropic.Message;
  try {
    r = await cliente(apiKey).messages.create({
      model: MODELO_INTERNO,
      max_tokens: MAX_TOKENS,
      system: p.sistema,
      messages: [{ role: 'user', content: p.mensaje }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: p.esquema } },
    });
  } catch (err) {
    // Nunca el mensaje de la API: podría repetir parte de lo enviado.
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      throw new IaInternaError('clave_rechazada', 'Anthropic ha rechazado la clave de uso interno.');
    }
    const estado = err instanceof Anthropic.APIError && err.status ? ` (${err.status})` : '';
    throw new IaInternaError('sin_respuesta', `La IA no ha respondido${estado}.`);
  }
  apuntarGasto(r);
  if (r.stop_reason !== 'end_turn') throw new IaInternaError('no_valida', `La IA no ha dado una respuesta que se pueda usar (${r.stop_reason ?? 'sin motivo'}).`);
  try {
    return JSON.parse(r.content.map((b) => (b.type === 'text' ? b.text : '')).join(''));
  } catch {
    throw new IaInternaError('no_valida', 'La IA no ha dado una respuesta que se pueda usar.');
  }
}
