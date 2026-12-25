/**
 * IA interna: la que usa la propia empresa (hoy, leer lo que contestan
 * negocios y clientes), aparte de la que se revende a los clientes.
 *
 * - Usa su propia clave o, si un administrador lo elige, la de los clientes
 *   (Legal, Finanzas y Ciberseguridad, 22-12-2026). Nunca pasa de una a otra sin
 *   que nadie lo elija: si falta la suya, o si la de los clientes cambia después
 *   de elegirla, se detiene. De la elección se guarda una huella, no la clave.
 * - Lo contrario no existe: ningún cliente usa la clave interna.
 * - La clave propia se guarda cifrada, solo se cambia con la sesión del
 *   navegador y nunca se devuelve.
 * - El gasto se mide con las tarifas del gateway (`getListUsd`) y se apunta en
 *   su registro con la «cuenta» `CUENTA_USO_INTERNO`, que nunca se factura. Con
 *   la clave de los clientes cuenta además en el tope total (`topeia.ts`).
 * - Tope al mes: al alcanzarlo no se hace ninguna petición más hasta el
 *   siguiente. Todo lo que depende de esta IA sigue funcionando a mano.
 */
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { modeloVigente } from './aialias';
import { anthropicSegments } from './aigateway';
import { getListUsd, getPricesConfig } from './aiprices';
import { getProviderApiKey, getProviderBaseUrl } from './aiproviders';
import { CLAVE_DE_CLIENTES, CUENTA_USO_INTERNO } from './aiusage';
import { aiUsageAggregate, getSetting, recordAiUsageEvent, resolveAlertsByDedupe, setSetting } from './db';
import type { TipoImagen } from './imagenlimpia';
import { ClaveRechazada } from './probarclave';
import { cifrarSecreto, descifrarSecreto } from './registrador';
import { estadoTopeIa } from './topeia';

const CLAVE = 'ai.interna.clave';
const TOPE = 'ai.interna.topeCents';
/** Huella de la clave de los clientes que se eligió usar. Vacío: no se comparte. */
const COMPARTIDA = 'ai.interna.compartida';
export const AJUSTES_IA_INTERNA: readonly string[] = [CLAVE, COMPARTIDA];
export const TOPE_DEFECTO_CENTS = 1_500;
const MODELO_ELEGIDO = 'claude-sonnet-5-6';
/** El elegido o, si su proveedor lo retira, su sustituto. Al cambiar, las pruebas que dependen de él se repiten (`pruebaia.ts`). */
export const modeloInterno = (): string => modeloVigente(MODELO_ELEGIDO);
/** La alerta de que se ha detenido. El nombre es de cuando solo leía respuestas. */
export const AVISO_IA_INTERNA = 'captacion:respuestas-ia';
const HORA_MS = 3_600_000;
const MAX_TOKENS = 8_000;
const TIMEOUT_MS = 90_000;

/** Por qué no puede hacer peticiones ahora. */
export type MotivoParada = 'sin_clave' | 'clave_cambiada' | 'tope' | 'tope_total';

const TEXTO_PARADA: Record<MotivoParada, string> = {
  sin_clave: 'Falta la clave de la IA interna.',
  clave_cambiada: 'La clave de la IA de los clientes ha cambiado: es necesario volver a elegirla.',
  tope: 'Se ha alcanzado el tope mensual de la IA interna.',
  tope_total: 'Se ha alcanzado el tope total de IA de este mes.',
};

export class IaInternaError extends Error {
  constructor(
    readonly code: MotivoParada | 'clave_rechazada' | 'sin_respuesta' | 'no_valida',
    message: string,
    /** La IA se ha negado a contestar: no es una respuesta mal hecha. */
    readonly negativa = false,
  ) {
    super(message);
  }

  /** No es un fallo de esa pregunta: la siguiente tampoco saldría. */
  get detiene(): boolean {
    return this.code === 'clave_rechazada' || this.code in TEXTO_PARADA;
  }
}

const clavePropia = (): string | null => descifrarSecreto(getSetting(CLAVE));
/** Reconoce la clave elegida sin guardarla. */
const huella = (apiKey: string): string => crypto.createHash('sha256').update(`ia-interna:${apiKey}`).digest('hex').slice(0, 32);

interface ClaveEnUso {
  apiKey: string;
  origen: 'propia' | 'clientes';
}

function claveEnUso(): ClaveEnUso | null {
  const propia = clavePropia();
  if (propia) return { apiKey: propia, origen: 'propia' };
  const elegida = getSetting(COMPARTIDA);
  const deClientes = elegida ? getProviderApiKey('anthropic') : null;
  return deClientes && huella(deClientes) === elegida ? { apiKey: deClientes, origen: 'clientes' } : null;
}

function topeCents(): number {
  const n = Number(getSetting(TOPE) ?? NaN);
  return Number.isInteger(n) && n >= 0 ? n : TOPE_DEFECTO_CENTS;
}

/** Gasto del mes natural en curso, en céntimos. */
export function gastoInternoCents(now = Date.now()): number {
  const d = new Date(now);
  const desde = Math.floor(new Date(d.getFullYear(), d.getMonth(), 1).getTime() / HORA_MS);
  // La explicación de despliegues también es uso interno, pero va con la clave de Gemini de los clientes y solo gasta el tope total.
  const micros = aiUsageAggregate(CUENTA_USO_INTERNO, desde, Math.floor(now / HORA_MS) + 1).filter((r) => r.provider === 'anthropic').reduce((t, r) => t + r.cost_micros, 0);
  return micros / 1e6;
}

export interface EstadoIaInterna {
  configurada: boolean;
  /** La clave que usa: la suya, la de los clientes o ninguna. */
  origen: ClaveEnUso['origen'] | null;
  /** La IA de los clientes tiene clave de Anthropic: se puede elegir. */
  claveDeClientes: boolean;
  topeCents: number;
  gastoCents: number;
  modelo: string;
  /** Puede hacer peticiones ahora mismo. */
  disponible: boolean;
  /** Por qué no puede; null si puede. */
  motivo: MotivoParada | null;
}

function paradaPor(enUso: ClaveEnUso | null): MotivoParada | null {
  if (!enUso) return getSetting(COMPARTIDA) ? 'clave_cambiada' : 'sin_clave';
  if (gastoInternoCents() >= topeCents()) return 'tope';
  return enUso.origen === 'clientes' && estadoTopeIa().alcanzado ? 'tope_total' : null;
}

/** Lo que impide usarla ahora mismo, sin contar cómo contesta Anthropic; null si nada. */
export function paradaIaInterna(): IaInternaError | null {
  const motivo = paradaPor(claveEnUso());
  return motivo && new IaInternaError(motivo, TEXTO_PARADA[motivo]);
}

export function estadoIaInterna(): EstadoIaInterna {
  const enUso = claveEnUso();
  const motivo = paradaPor(enUso);
  return {
    configurada: !!enUso,
    origen: enUso?.origen ?? null,
    claveDeClientes: !!getProviderApiKey('anthropic'),
    topeCents: topeCents(),
    gastoCents: Math.ceil(gastoInternoCents()),
    modelo: modeloInterno(),
    disponible: !motivo,
    motivo,
  };
}

/** `clave` vacía la elimina, y guardar una propia deja de usar la de los clientes. Lo que no llega no cambia. */
export function guardarIaInterna(c: { clave?: string; compartida?: boolean; topeCents?: number }): EstadoIaInterna {
  if (c.clave !== undefined) setSetting(CLAVE, c.clave ? cifrarSecreto(c.clave) : null);
  if (c.clave || c.compartida !== undefined) {
    const deClientes = !c.clave && c.compartida ? getProviderApiKey('anthropic') : null;
    setSetting(COMPARTIDA, deClientes ? huella(deClientes) : null);
  }
  if (c.topeCents !== undefined) setSetting(TOPE, String(c.topeCents));
  const estado = estadoIaInterna();
  if (!estado.motivo || estado.motivo === 'sin_clave') resolveAlertsByDedupe(AVISO_IA_INTERNA);
  return estado;
}

const cliente = (apiKey: string) => new Anthropic({ apiKey, authToken: null, baseURL: getProviderBaseUrl('anthropic'), timeout: TIMEOUT_MS, maxRetries: 1, logLevel: 'off' });

/** Pregunta a Anthropic si la clave vale (no gasta). Sin red no se puede saber: null. */
export async function claveValida(apiKey: string): Promise<boolean | null> {
  try {
    await cliente(apiKey).models.retrieve(modeloInterno());
    return true;
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return false;
    return null;
  }
}

/** Comprueba la clave en uso, sin gastar. */
export async function probarIaInterna(): Promise<void> {
  const enUso = claveEnUso();
  const vale = enUso ? await claveValida(enUso.apiKey) : true;
  if (vale === false) throw new ClaveRechazada('Anthropic ha rechazado la clave.');
  if (vale === null) throw new Error('Anthropic no ha respondido.');
}

function apuntarGasto(r: Anthropic.Message, origen: ClaveEnUso['origen']): void {
  const cfg = getPricesConfig();
  const usd = getListUsd()[modeloInterno()];
  // Sin cambio guardado se cuenta un dólar como un euro: si falla, que sea por exceso.
  const cambio = cfg.fxRate ?? 1;
  const usos = anthropicSegments(r.usage);
  const t = usos.reduce((a, u) => ({ in: a.in + u.in, cr: a.cr + u.cacheRead, w5: a.w5 + u.cacheWrite5m, w1: a.w1 + u.cacheWrite1h, out: a.out + u.out }), { in: 0, cr: 0, w5: 0, w1: 0, out: 0 });
  const dolares = (t.in * usd.in + t.cr * usd.cache + t.w5 * (usd.cacheWrite5m ?? usd.in * 1.25) + t.w1 * (usd.cacheWrite1h ?? usd.in * 2) + t.out * usd.out) / 1e6;
  recordAiUsageEvent({
    idempotencyKey: `interno:${r.id}`,
    workspaceId: CUENTA_USO_INTERNO,
    keyId: origen === 'clientes' ? CLAVE_DE_CLIENTES : null,
    provider: 'anthropic',
    model: modeloInterno(),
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
export async function preguntarJson(p: { sistema: string; mensaje: string; imagen?: { tipo: TipoImagen; base64: string }; esquema: Record<string, unknown> }): Promise<unknown> {
  const parada = paradaIaInterna();
  if (parada) throw parada;
  const enUso = claveEnUso()!;
  let r: Anthropic.Message;
  try {
    r = await cliente(enUso.apiKey).messages.create({
      model: modeloInterno(),
      max_tokens: MAX_TOKENS,
      system: p.sistema,
      messages: [{ role: 'user', content: p.imagen ? [{ type: 'image', source: { type: 'base64', media_type: p.imagen.tipo, data: p.imagen.base64 } }, { type: 'text', text: p.mensaje }] : p.mensaje }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: p.esquema } },
    });
  } catch (err) {
    // Nunca el mensaje de la API: podría repetir parte de lo enviado.
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      throw new IaInternaError('clave_rechazada', 'Anthropic ha rechazado la clave de la IA interna.');
    }
    const estado = err instanceof Anthropic.APIError && err.status ? ` (${err.status})` : '';
    throw new IaInternaError('sin_respuesta', `La IA no ha respondido${estado}.`);
  }
  apuntarGasto(r, enUso.origen);
  if (r.stop_reason !== 'end_turn') throw new IaInternaError('no_valida', `La IA no ha dado una respuesta que se pueda usar (${r.stop_reason ?? 'sin motivo'}).`, r.stop_reason === 'refusal');
  try {
    return JSON.parse(r.content.map((b) => (b.type === 'text' ? b.text : '')).join(''));
  } catch {
    throw new IaInternaError('no_valida', 'La IA no ha dado una respuesta que se pueda usar.');
  }
}
