import { once } from 'node:events';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertWorkspaceAccess, currentUser, hashApiToken, requireAdmin, requireAdminSinGestion, requireAuth, requireSession } from '../auth';
import { esCuentaPropia } from '../cuentapropia';
import { fireAlert } from '../alerts';
import { audit } from '../audit';
import { anotarRebaja, rebajaDeTarifaIa } from '../avisoprecios';
import { exigirSesionDeSkyway } from '../gestionauth';
import { claveValida, estadoIaInterna, guardarIaInterna } from '../iainterna';
import {
  countLiveWorkspaceApiKeys,
  createWorkspaceApiKey,
  deleteModelPrice,
  getModelPrice,
  getWorkspace,
  getWorkspaceApiKey,
  getWorkspaceApiKeyByHash,
  listModelPrices,
  listProducts,
  listTiers,
  listWorkspaceApiKeys,
  resetWorkspaceApiKeyCycle,
  setModelPrice,
  setModelPriceExtras,
  touchWorkspaceApiKey,
  updateWorkspaceAi,
  updateWorkspaceApiKey,
} from '../db';
import { explicacionActivada, getModeloExplicacion, setExplicacionActivada, setModeloExplicacion } from '../deploy/explicacionia';
import {
  AI_PROVIDERS,
  AiBillingMode,
  AiProvider,
  AiUsage,
  DEFAULT_ANTHROPIC_VERSION,
  OpenAIApi,
  PROXY_KEY_PREFIX,
  accountBudgetCents,
  accountRateRpm,
  accountSpendCentsCycle,
  allowRate,
  anthropicRequestProblem,
  anthropicSegments,
  billingViaFor,
  costPlusPrice,
  currentCycleStartMs,
  estimateTokensFromChars,
  geminiUnmeteredTool,
  getAiAccountDefaults,
  getAllowedModels,
  getAnthropicBaseUrl,
  getAnthropicBetas,
  getGeminiBaseUrl,
  getGlobalBillingMode,
  getOpenAIBaseUrl,
  getProviderApiKey,
  hasCatalogPrices,
  isModelAllowed,
  openaiRequestProblem,
  openaiSegments,
  parseBetas,
  providerLabel,
  providerOf,
  providersStatus,
  recordAiRequest,
  recordGeminiUsage,
  setAiAccountDefaults,
  setAllowedModels,
  setAnthropicBetas,
  setGeminiBaseUrl,
  setGlobalBillingMode,
  setProviderApiKey,
  tokensFromUsageMetadata,
  workspaceBillingMode,
} from '../aigateway';
import { claveAdmite, cuerpoCompatible, modeloVigente } from '../aialias';
import { avisarSustitutoCaido, deshacerSustitucion, setSustitucionAutomatica, vistaSustituciones } from '../aisustitutos';
import { ANTHROPIC_LIST_DATE, ANTHROPIC_LIST_USD } from '../anthropicprices';
import { ProjectAiError, SIN_PRESUPUESTO, disableProjectAi, exigirTopeSinSesion } from '../projectai';
import { rateLimit } from '../ratelimit';
import { aiUsageBreakdown, aiUsageSummary } from '../aiusage';
import { estadoCicloIa, resumenCicloIa } from '../aiciclo';
import { estadoTopeIa, guardarTopeTotal, topeTotalAlcanzado } from '../topeia';
import { getPortalSettings } from '../brandmail';
import { getBillingProfile } from '../company';
import {
  allowAvailableModels, catalogDates, ensureFreshPrices, GEMINI_LIST_DATE, getAvailableModels, getListUsd, getPricesConfig, getSyncState, loadAnthropicTariff,
  setPricesConfig, syncAiModelPrices, syncPricesInBackground,
} from '../aiprices';
import { corteDeCuenta } from '../cortado';
import { WorkspaceApiKeyRow, WorkspaceRow } from '../types';
import { randomToken, safeParse } from '../util';

const GW_BODY_LIMIT = 8 * 1024 * 1024; // contexto largo/multimodal supera 1 MB

/** Ficha de una clave. Sin `admin`, una incluida en el servicio no enseña su presupuesto ni su gasto: no los paga el cliente. */
function publicKey(k: WorkspaceApiKeyRow, admin: boolean) {
  const reservado = !!k.incluida && !admin;
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    provider: k.provider,
    status: k.status,
    allowed_models: safeParse<string[]>(k.allowed_models, []),
    budget_cents_month: reservado ? null : k.budget_cents_month,
    spend_cents_cycle: reservado ? 0 : k.spend_cents_cycle,
    rate_limit_rpm: k.rate_limit_rpm,
    last_used_at: k.last_used_at,
    expires_at: k.expires_at,
    created_at: k.created_at,
    // Clave de «IA del proyecto»: la emite Skyway y la reciben sus servicios al desplegar.
    project_id: k.project_id ?? null,
    // Su consumo va incluido en el servicio: se mide y gasta presupuesto, pero no se factura.
    included: !!k.incluida,
  };
}

/** Lee la clave del cliente de `x-goog-api-key`, `x-api-key` (SDK de Anthropic) o `Authorization: Bearer` (SDK de OpenAI). */
function readProxyKey(req: FastifyRequest): string | null {
  for (const name of ['x-goog-api-key', 'x-api-key']) {
    const h = req.headers[name];
    if (typeof h === 'string' && h.trim()) return h.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

/** Tipos de error de Anthropic que entienden sus SDK. */
type AnthropicErrorType = 'invalid_request_error' | 'authentication_error' | 'permission_error' | 'not_found_error' | 'rate_limit_error' | 'api_error';

const isAnthropicPath = (req: FastifyRequest) => (req.url || '').startsWith('/gw/anthropic/');

function anthropicTypeFor(status: number): AnthropicErrorType {
  if (status === 401) return 'authentication_error';
  if (status === 402 || status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'api_error';
  return 'invalid_request_error';
}

const isOpenAIPath = (req: FastifyRequest) => (req.url || '').startsWith('/gw/openai/');

/** Tipo y código de error de OpenAI que corresponden a un estado HTTP. */
function openaiErrorFor(status: number): { type: string; code: string | null } {
  if (status === 401) return { type: 'authentication_error', code: 'invalid_api_key' };
  if (status === 402) return { type: 'insufficient_quota', code: 'insufficient_quota' };
  if (status === 403) return { type: 'permission_error', code: null };
  if (status === 404) return { type: 'not_found_error', code: null };
  if (status === 429) return { type: 'rate_limit_error', code: 'rate_limit_exceeded' };
  if (status >= 500) return { type: 'api_error', code: null };
  return { type: 'invalid_request_error', code: null };
}

/**
 * Error propio del gateway en la forma del proveedor de la ruta: los SDK de
 * Anthropic esperan `{ type: 'error', error: { type, message } }`, los de OpenAI
 * `{ error: { message, type, param, code } }` y los de Google
 * `{ error: { code, message } }`. Con otra forma, el SDK no enseña el motivo.
 */
function gwError(req: FastifyRequest, reply: FastifyReply, status: number, message: string): FastifyReply {
  if (isAnthropicPath(req)) return reply.code(status).send({ type: 'error', error: { type: anthropicTypeFor(status), message } });
  if (isOpenAIPath(req)) return reply.code(status).send({ error: { message, param: null, ...openaiErrorFor(status) } });
  return reply.code(status).send({ error: { code: status, message } });
}

/**
 * Autenticación PROPIA del proxy (nunca `requireAuth`): valida la clave `skai_…`
 * contra `workspace_api_keys` en cada petición (sin caché → suspender surte efecto
 * al instante). Una clave que no empiece por `skai_` se rechaza (jamás toca el panel).
 */
export function resolveProxyKey(req: FastifyRequest, reply: FastifyReply): { key: WorkspaceApiKeyRow; workspace: WorkspaceRow } | null {
  const raw = readProxyKey(req);
  if (!raw || !raw.startsWith(PROXY_KEY_PREFIX)) {
    gwError(req, reply, 401, 'Clave de API no válida.');
    return null;
  }
  const key = getWorkspaceApiKeyByHash(hashApiToken(raw));
  if (!key || key.status === 'revoked' || key.revoked_at) {
    gwError(req, reply, 401, 'Clave de API no válida o revocada.');
    return null;
  }
  if (key.status === 'suspended') {
    gwError(req, reply, 403, 'Clave suspendida (impago o corte manual). Regulariza el pago para reactivarla.');
    return null;
  }
  if (key.expires_at && key.expires_at < Date.now()) {
    gwError(req, reply, 401, 'Clave caducada.');
    return null;
  }
  const ws = getWorkspace(key.workspace_id);
  if (!ws || ws.status !== 'active') {
    gwError(req, reply, 403, 'Cuenta suspendida.');
    return null;
  }
  // El corte por impago se comprueba por CUENTA, no solo por clave: si no, basta
  // con emitir una clave nueva (nace 'active') para seguir consumiendo sin pagar.
  if (ws.ai_suspended) {
    gwError(req, reply, 403, 'Cuenta suspendida por impago. Regulariza el pago para reanudar el servicio.');
    return null;
  }
  // Terminado el contrato, lo que gastara la clave se facturaría a quien ya no es cliente.
  if (corteDeCuenta(ws.id) === 'contrato') {
    gwError(req, reply, 403, 'El contrato de la cuenta ha terminado.');
    return null;
  }
  touchWorkspaceApiKey(key.id, key.last_used_at);
  return { key, workspace: ws };
}

type ProxyCtx = { key: WorkspaceApiKeyRow; workspace: WorkspaceRow };

/** Cómo se cobra una petición: se decide antes de reenviarla y no cambia hasta que se mide. */
interface Cobro {
  via: AiBillingMode;
  incluida: boolean;
  /** Modelo que pidió el cliente: distinto del que responde si su proveedor lo ha retirado. */
  pedido: string;
}

/** Límite propio de `count_tokens` por clave: no se cobra, pero gasta el cupo del operador con el proveedor. */
const COUNT_TOKENS_RPM = 60;

/**
 * Comprobaciones comunes antes de reenviar: modelo permitido y del proveedor de
 * la ruta, IA activada en la cuenta, precio con el que cobrar (falla cerrado),
 * presupuesto de la clave y de la cuenta, y clave del operador. Devuelve la
 * clave del proveedor y la vía de cobro congelada, o null con el error enviado.
 * Se aplica en cada petición, así que cubre también las claves ya emitidas.
 */
function preflight(
  req: FastifyRequest,
  ctx: ProxyCtx,
  pedido: string,
  provider: AiProvider,
  reply: FastifyReply,
  opts: { billable: boolean } = { billable: true },
): ({ apiKey: string; model: string } & Cobro) | null {
  // Un modelo que su proveedor retira lo atiende su sustituto, con los mismos límites.
  const model = modeloVigente(pedido);
  // Una allowlist ilegible se trata como vacía (= hereda la del operador), nunca como 500.
  const keyAllowed = safeParse<string[]>(ctx.key.allowed_models, []);
  if (!isModelAllowed(model, keyAllowed)) {
    gwError(req, reply, 403, `Modelo no permitido para esta clave: ${model}.`);
    return null;
  }
  if (providerOf(model) !== provider) {
    gwError(req, reply, 400, `El modelo ${model} no se sirve por esta ruta (es de otro proveedor).`);
    return null;
  }
  if (!ctx.workspace.ai_enabled) {
    gwError(req, reply, 403, 'La IA no está activada para esta cuenta. Solicita su activación a la administración.');
    return null;
  }
  // Una clave incluida nunca va por el catálogo: sus medidores generan líneas en la factura.
  const incluida = !!ctx.key.incluida;
  const via = incluida ? 'cost_plus' : billingViaFor(ctx.workspace, provider);
  if (via === 'cost_plus' && !costPlusPrice(model)) {
    gwError(req, reply, 402, `El modelo ${model} no tiene precio configurado: la petición no se puede cobrar y no se ha enviado.`);
    return null;
  }
  if (via === 'catalog' && opts.billable && !hasCatalogPrices(ctx.workspace.id)) {
    gwError(req, reply, 402, 'La cuenta no tiene contratados los productos de IA del catálogo (entrada, caché y salida): la petición no se puede cobrar y no se ha enviado.');
    return null;
  }
  if (opts.billable) {
    // Presupuesto mensual: reancla el contador al cambiar de ciclo y rechaza si se agotó.
    const cycleStart = currentCycleStartMs(ctx.workspace.billing_day);
    if (ctx.key.cycle_anchor !== cycleStart) {
      resetWorkspaceApiKeyCycle(ctx.key.id, cycleStart);
      ctx.key.spend_cents_cycle = 0;
      ctx.key.cycle_anchor = cycleStart;
    }
    if (ctx.key.budget_cents_month != null && ctx.key.spend_cents_cycle >= ctx.key.budget_cents_month) {
      gwError(req, reply, 402, 'Presupuesto mensual de la clave agotado.');
      return null;
    }
    // Lo incluido en un servicio gasta solo el presupuesto de su clave, que es
    // obligatorio: ni corta las claves que el cliente paga ni se corta por ellas.
    // Presupuesto de la CUENTA: suma de todas sus claves (también las revocadas),
    // para que repartir el consumo entre claves no esquive el tope.
    const budget = incluida ? null : accountBudgetCents(ctx.workspace);
    if (budget != null && accountSpendCentsCycle(ctx.workspace) >= budget) {
      gwError(req, reply, 402, 'Presupuesto mensual de IA de la cuenta agotado.');
      return null;
    }
  }
  // Tope total del operador: también para lo incluido, que se paga igual.
  if (opts.billable && topeTotalAlcanzado()) {
    gwError(req, reply, 402, 'La IA no está disponible: se ha alcanzado el límite de uso mensual del servicio.');
    return null;
  }
  const apiKey = getProviderApiKey(provider);
  if (!apiKey) {
    gwError(req, reply, 502, `El gateway de IA no está configurado (falta la clave de ${providerLabel(provider)} del operador).`);
    return null;
  }
  return { apiKey, model, pedido, via, incluida };
}

/**
 * Envía la petición al proveedor. Si responde un sustituto y rechaza el cuerpo
 * (400: no se cobra), se repite una vez sin los parámetros que los modelos
 * nuevos ya no admiten: el programa del cliente se escribió para el anterior.
 */
async function enviarAlProveedor(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
  provider: AiProvider,
  { model, pedido }: { model: string; pedido: string },
): Promise<Response> {
  const enviar = (b: unknown) => fetch(url, { method: 'POST', headers, body: JSON.stringify(b), signal });
  const res = await enviar(body);
  if (model === pedido) return res;
  if (res.status === 404) avisarSustitutoCaido(pedido, model);
  if (res.status !== 400) return res;
  const otro = cuerpoCompatible(provider, body as Record<string, unknown>);
  if (!otro) return res;
  await res.body?.cancel().catch(() => undefined);
  return enviar(otro);
}

/**
 * Mide SIEMPRE que Google devuelva uso (también en respuestas bloqueadas o
 * parciales: Google cobra la entrada aunque no haya salida). Por la vía del
 * catálogo alimenta además los medidores de tokens; el registro por modelo
 * (`recordAiRequest`) acumula el gasto en la clave.
 */
function billUsage(ctx: ProxyCtx, model: string, usageMetadata: any, responseId: string | null, { via, incluida, pedido }: Cobro, estimated = false): void {
  if (!usageMetadata) return;
  const requestId = responseId || randomToken(12);
  const t = tokensFromUsageMetadata(usageMetadata);
  // Una sola vía por petición: los medidores del catálogo solo reciben lo que se
  // cobra por catálogo; lo de `cost_plus` se factura por modelo y no pasa por ellos.
  if (via === 'catalog') recordGeminiUsage(ctx.workspace.id, model, usageMetadata, requestId, estimated);
  recordAiRequest({
    workspace: ctx.workspace,
    keyId: ctx.key.id,
    provider: 'gemini',
    model,
    segments: [{ in: t.in, cacheRead: t.cacheIn, cacheWrite5m: 0, cacheWrite1h: 0, out: t.out }],
    requestId,
    estimated,
    via,
    incluida,
    pedido,
  });
}

/** Sintetiza un `usageMetadata` estilo Gemini a partir del `usage` de la API OpenAI-compat. */
function usageMetadataFromOpenAI(usage: any): any | null {
  if (!usage) return null;
  const prompt = Number(usage.prompt_tokens ?? 0) || 0;
  const completion = Number(usage.completion_tokens ?? 0) || 0;
  const cached = Number(usage.prompt_tokens_details?.cached_tokens ?? 0) || 0;
  const total = Number(usage.total_tokens ?? prompt + completion) || 0;
  return { promptTokenCount: prompt, cachedContentTokenCount: cached, candidatesTokenCount: completion, totalTokenCount: total };
}

/**
 * Longitud de los textos de un objeto (sin firmas ni tipos): base de la
 * estimación de un flujo cortado. Una imagen o un fichero incrustados (URL
 * `data:` o `file_data`) no cuentan: son megas de base64 que el proveedor no
 * cobra por carácter, y contarlos inflaba la estimación hasta el tramo largo.
 */
function textChars(v: any, depth = 0): number {
  if (typeof v === 'string') return v.startsWith('data:') ? 0 : v.length;
  if (!v || typeof v !== 'object' || depth > 4) return 0;
  let n = 0;
  for (const [k, x] of Object.entries(v)) {
    if (k === 'type' || k === 'signature' || k === 'id' || k === 'index' || k === 'file_data') continue;
    n += textChars(x, depth + 1);
  }
  return n;
}

/**
 * Corte de la petición al proveedor atado a la respuesta al cliente.
 *
 * Sin él, cuando el navegador o el SDK se iban a mitad de un stream, Skyway
 * seguía leyendo el flujo del proveedor hasta el final (hasta 5 min) y facturando
 * al workspace tokens que nadie recibió. La señal se aborta al cerrarse la
 * respuesta al cliente y al vencer el tope global; la combinación se hace a
 * mano porque Node 20.0 no trae `AbortSignal.any`. `release` se llama al
 * terminar para no retener la petición durante los 5 min del temporizador.
 */
function abortWithClient(reply: FastifyReply, timeoutMs: number): { signal: AbortSignal; release: () => void } {
  const controller = new AbortController();
  const onClose = () => controller.abort();
  reply.raw.on('close', onClose);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref(); // como `AbortSignal.timeout`: no mantiene vivo el proceso
  return {
    signal: controller.signal,
    release: () => {
      clearTimeout(timer);
      reply.raw.off('close', onClose);
    },
  };
}

/**
 * Reenvía un cuerpo SSE de `upstream` al cliente byte a byte y, en paralelo, pasa
 * cada línea `data:` ya parseada a `onData`. Al cerrar el flujo (completo o
 * cortado) llama a `onEnd`, que mide con lo visto. Respeta la contrapresión del
 * cliente (no pide más al proveedor mientras el socket no drene) y se detiene en
 * cuanto `signal` aborta. Debe llamarse solo cuando `upstream.ok` y hay cuerpo;
 * toma control de la respuesta.
 *
 * Quien manda es `signal`. Si está atada al cliente (`abortWithClient`), el flujo
 * se corta cuando este se va. Si solo lleva el tope, se deja de reenviar y se
 * sigue leyendo del proveedor hasta el final: es lo que necesita el que solo
 * dice el uso en el último evento.
 */
async function pipeSse(upstream: Response, reply: FastifyReply, signal: AbortSignal, onData: (obj: any) => void, onEnd: () => void): Promise<void> {
  reply.hijack();
  const raw = reply.raw;
  let clienteFuera = raw.destroyed;
  const alCerrar = () => {
    clienteFuera = true;
  };
  raw.on('close', alCerrar);
  // Espera a que el cliente drene o se vaya, lo que ocurra antes (un socket
  // destruido no emite 'drain' jamás), sin dejar escuchas colgadas.
  const drenajeOCierre = async (): Promise<void> => {
    if (signal.aborted) return;
    const ac = new AbortController();
    const cortar = () => ac.abort();
    signal.addEventListener('abort', cortar, { once: true });
    const esperas = [once(raw, 'drain', { signal: ac.signal }), once(raw, 'close', { signal: ac.signal })];
    // La que pierde se cancela con `ac`: su rechazo no debe quedar sin atender.
    for (const e of esperas) e.catch(() => undefined);
    try {
      await Promise.race(esperas);
    } finally {
      signal.removeEventListener('abort', cortar);
      ac.abort();
    }
  };
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // desactiva el buffering de proxies intermedios (nginx)
  });
  const reader = upstream.body!.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      if (signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      if (!clienteFuera) {
        const drained = raw.write(Buffer.from(value)); // passthrough exacto (bytes) al cliente
        // `write` devuelve false cuando el cliente no da abasto: se espera al
        // 'drain' antes de pedir más al proveedor, en vez de acumularlo todo en
        // memoria. La espera termina también si el cliente se va o vence el tope.
        if (!drained) await drenajeOCierre();
      }
      pending += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let obj: any;
        try {
          obj = JSON.parse(payload);
        } catch {
          continue; // fragmento aún incompleto: se ignora, la línea completa llega después
        }
        try {
          onData(obj);
        } catch {
          /* un evento raro no debe cortar el reenvío */
        }
      }
    }
  } catch {
    /* corte del upstream, del cliente o del tope (`signal`): cerramos con lo que haya */
  } finally {
    raw.off('close', alCerrar);
    try {
      raw.end();
    } catch {
      /* respuesta ya cerrada */
    }
    try {
      await reader.cancel();
    } catch {
      /* nada que cancelar */
    }
  }
  // La respuesta ya está cerrada: un fallo al medir no debe propagarse (sería un
  // error sin salida posible). La medición es idempotente y reintentable.
  try {
    onEnd();
  } catch {
    /* la medición es best-effort tras cerrar el flujo */
  }
}

/**
 * Estado de un flujo de Anthropic mientras se reenvía. El uso llega en
 * `message_start` (entrada y caché) y en `message_delta` (acumulado: salida y,
 * a veces, la entrada definitiva e `iterations`); se combinan campo a campo.
 */
interface AnthropicStreamState {
  id: string | null;
  started: boolean;
  completed: boolean;
  startUsage: Record<string, unknown>;
  deltaUsage: Record<string, unknown>;
  outChars: number;
}

function onAnthropicEvent(st: AnthropicStreamState, obj: any): void {
  switch (obj?.type) {
    case 'message_start':
      st.started = true;
      st.id = typeof obj.message?.id === 'string' ? obj.message.id : st.id;
      if (obj.message?.usage && typeof obj.message.usage === 'object') st.startUsage = { ...obj.message.usage };
      break;
    case 'message_delta':
      if (obj.usage && typeof obj.usage === 'object') Object.assign(st.deltaUsage, obj.usage);
      // El último `message_delta` trae el uso definitivo: a partir de aquí ya no se estima.
      st.completed = true;
      break;
    case 'content_block_start':
      st.outChars += textChars(obj.content_block);
      break;
    case 'content_block_delta':
      st.outChars += textChars(obj.delta);
      break;
  }
}

/**
 * Segmentos tarifables de un flujo de Anthropic. Cortado antes del uso final se
 * cobra lo medido (la entrada ya llegó en `message_start`) y, de salida, lo que
 * se reenvió estimado por sus caracteres; se marca `estimated`.
 */
function anthropicStreamSegments(st: AnthropicStreamState): { segments: AiUsage[]; estimated: boolean } {
  const segments = anthropicSegments({ ...st.startUsage, ...st.deltaUsage });
  if (st.completed || segments.length === 0) return { segments, estimated: false };
  const last = segments[segments.length - 1];
  last.out = Math.max(last.out, estimateTokensFromChars(st.outChars));
  return { segments, estimated: true };
}

/** Qué proveedores tienen clave del operador, con los nombres que ya usan los paneles (`geminiConfigured`…). */
function proveedoresConfigurados(): { geminiConfigured: boolean; anthropicConfigured: boolean; openaiConfigured: boolean } {
  return {
    geminiConfigured: !!getProviderApiKey('gemini'),
    anthropicConfigured: !!getProviderApiKey('anthropic'),
    openaiConfigured: !!getProviderApiKey('openai'),
  };
}

const CON_SESION = { error: 'Este cambio exige la sesión del navegador, no un token de API.', code: 'session_required' };

/**
 * Administración, con su sesión o desde el panel de Nubimio (que lleva la de una
 * persona). Lo usan los costes de los modelos: con un token, un coste a cero dejaría
 * cualquier presupuesto sin efecto.
 */
async function requireAdminSinToken(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  await requireAdmin(req, reply);
  if (!reply.sent && req.authMethod === 'token') reply.code(403).send(CON_SESION);
}

/** «nombre: anterior → nuevo» de cada campo que cambia. */
function cambiosDe(campos: [nombre: string, antes: unknown, ahora: unknown][]): string {
  const ver = (v: unknown) => (v === null || (Array.isArray(v) && v.length === 0) ? 'sin límite' : Array.isArray(v) ? v.join(', ') : String(v));
  return campos.filter(([, antes, ahora]) => ahora !== undefined && ver(antes) !== ver(ahora)).map(([nombre, antes, ahora]) => `${nombre}: ${ver(antes)} → ${ver(ahora)}`).join('; ');
}

const enEuros = (cents: number | null | undefined) => (cents == null ? cents : `${(cents / 100).toFixed(2).replace('.', ',')} €`);
const enFecha = (ms: number | null | undefined) => (ms == null ? ms : new Date(ms).toISOString().slice(0, 10));

/** La administración se entera de lo que un token cambia en la IA, con el valor anterior para poder volver a él. */
function avisarCambioConToken(req: FastifyRequest, donde: string, cambios: string, projectId: string | null = null): void {
  if (req.authMethod !== 'token' || !cambios) return;
  fireAlert({
    severity: 'info',
    type: 'ia_sin_sesion',
    projectId,
    title: `Límites de la IA cambiados: ${donde}`,
    message: `${cambios}. Lo ha hecho ${req.authActor ?? 'un token de API'}.`,
    explanation: 'Si no lo reconoces, vuelve a poner el valor anterior en Contabilidad → IA y revoca el token.',
    dedupe: false,
  });
}

/** Si el valor nuevo de un límite permite más que el actual (`null` es sin límite; sin valor, no cambia). */
const subeLimite = (nuevo: number | null | undefined, actual: number | null): boolean => nuevo !== undefined && actual !== null && (nuevo === null || nuevo > actual);

/**
 * Por qué un token `sky_` no puede hacer este cambio en una clave (null si puede).
 * Sin una persona delante, una clave solo se restringe: menos modelos, menos ritmo
 * o antes su caducidad. El presupuesto se sube solo en la cuenta de la empresa y
 * dentro de su tope (`TOPE_SIN_SESION_CENTS`). El panel de Nubimio no pasa por aquí:
 * su clave de gestión lleva la sesión de una persona.
 */
function rechazoConToken(
  key: WorkspaceApiKeyRow,
  body: { allowedModels?: string[]; budgetCentsMonth?: number | null; rateLimitRpm?: number | null; expiresDays?: number | null },
): { status: number; message: string; code: string } | null {
  const conSesion = { status: 403, message: CON_SESION.error, code: CON_SESION.code };
  // Una lista vacía son todos los modelos permitidos.
  const modelos = safeParse<string[]>(key.allowed_models, []);
  const amplia = modelos.length > 0 && !!body.allowedModels && (body.allowedModels.length === 0 || body.allowedModels.some((m) => !modelos.includes(m)));
  const caduca = body.expiresDays == null ? body.expiresDays : Date.now() + body.expiresDays * 24 * 3600 * 1000;
  if (amplia || subeLimite(body.rateLimitRpm, key.rate_limit_rpm) || subeLimite(caduca, key.expires_at)) return conSesion;
  if (!subeLimite(body.budgetCentsMonth, key.budget_cents_month)) return null;
  if (!esCuentaPropia(key.workspace_id)) return conSesion;
  try {
    exigirTopeSinSesion(key.project_id ?? key.id, body.budgetCentsMonth);
    return null;
  } catch (err) {
    if (err instanceof ProjectAiError) return { status: err.status, message: err.message, code: err.code };
    throw err;
  }
}

export async function aiGatewayRoutes(app: FastifyInstance): Promise<void> {
  // ---- Proxy de IA (auth propia; SIN requireAuth; cuerpo grande) ----
  app.register(async (proxy) => {
    // Autenticación en onRequest: se rechaza la clave inválida ANTES de que Fastify
    // bufferice/parsee el cuerpo (hasta 8 MB), evitando amplificación DoS pre-auth.
    proxy.addHook('onRequest', async (req, reply) => {
      const ctx = resolveProxyKey(req, reply);
      if (!ctx) return reply; // 401/403 ya enviado; corta el ciclo sin leer el cuerpo
      // Límite de ritmo por clave y por cuenta (token-bucket), antes de bufferizar
      // el cuerpo. El de la cuenta suma todas sus claves: emitir más claves no
      // multiplica el ritmo permitido.
      if (!allowRate(ctx.key.id, ctx.key.rate_limit_rpm)) {
        return gwError(req, reply, 429, 'Límite de peticiones por minuto de la clave superado.');
      }
      if (!allowRate(`ws:${ctx.workspace.id}`, accountRateRpm(ctx.workspace))) {
        return gwError(req, reply, 429, 'Límite de peticiones por minuto de la cuenta superado.');
      }
      (req as any).proxyCtx = ctx;
    });

    // generateContent y streamGenerateContent. El modelo y la acción se construyen
    // en servidor: nunca se reenvía el path del cliente (anti-SSRF).
    proxy.post('/gw/v1beta/models/*', { bodyLimit: GW_BODY_LIMIT }, async (req, reply) => {
      const ctx = (req as any).proxyCtx as ProxyCtx;
      const rest = ((req.params as Record<string, string>)['*'] || '').trim();
      const colon = rest.lastIndexOf(':');
      if (colon < 0) return reply.code(404).send({ error: { code: 404, message: 'Ruta no válida.' } });
      const pedido = rest.slice(0, colon);
      const action = rest.slice(colon + 1);
      if (action !== 'generateContent' && action !== 'streamGenerateContent') {
        return reply.code(501).send({ error: { code: 501, message: `Acción no soportada: ${action}.` } });
      }
      const tool = geminiUnmeteredTool(req.body);
      if (tool) return gwError(req, reply, 400, `La herramienta «${tool}» se cobra aparte del uso por tokens y no está disponible en este gateway.`);
      const pre = preflight(req, ctx, pedido, 'gemini', reply);
      if (!pre) return reply;
      const { model, apiKey: geminiKey } = pre;

      // Streaming: SSE de Google (?alt=sse) reenviado tal cual, midiendo al cerrar.
      if (action === 'streamGenerateContent') {
        const url = `${getGeminiBaseUrl()}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
        const link = abortWithClient(reply, 300_000);
        try {
          let upstream: Response;
          try {
            upstream = await enviarAlProveedor(url, { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey }, req.body ?? {}, link.signal, 'gemini', pre);
          } catch (err: any) {
            return reply.code(502).send({ error: { code: 502, message: `No se pudo contactar con Gemini: ${err?.message || 'error de red'}` } });
          }
          // Error antes del stream: Google responde JSON (no SSE); se reenvía tal cual.
          if (!upstream.ok || !upstream.body) {
            const data = await upstream.json().catch(() => ({}));
            return reply.code(upstream.status).send(data);
          }
          // Google emite el uso ACUMULADO en cada trozo: se factura el último
          // recibido, que en un flujo cortado es el de lo que de verdad se reenvió.
          let lastUsage: any = null;
          let id: string | null = null;
          await pipeSse(
            upstream,
            reply,
            link.signal,
            (obj) => {
              if (obj.usageMetadata) lastUsage = obj.usageMetadata;
              if (obj.responseId) id = obj.responseId;
            },
            () => billUsage(ctx, model, lastUsage, id, pre),
          );
          return reply;
        } finally {
          link.release();
        }
      }

      // generateContent (sin streaming).
      const url = `${getGeminiBaseUrl()}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      let res: Response;
      let data: any;
      try {
        res = await enviarAlProveedor(url, { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey }, req.body ?? {}, AbortSignal.timeout(120_000), 'gemini', pre);
        data = await res.json().catch(() => ({}));
      } catch (err: any) {
        return reply.code(502).send({ error: { code: 502, message: `No se pudo contactar con Gemini: ${err?.message || 'error de red'}` } });
      }
      billUsage(ctx, model, data?.usageMetadata, (data?.responseId as string) || null, pre);
      // No se reenvía ninguna cabecera de Google (evita filtrar credenciales/estado).
      return reply.code(res.status).send(data);
    });

    // Chat Completions sobre Gemini (la API de Google compatible con OpenAI). El
    // modelo viaja en el cuerpo. Lo usan dos rutas: la de siempre
    // (`/gw/v1beta/openai`) y la raíz única de OpenAI (`/gw/openai/v1`), que
    // reparte por el proveedor del modelo; el error sale en la forma de cada una.
    const geminiChatCompletions = async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
      const ctx = (req as any).proxyCtx as ProxyCtx;
      const body = (req.body ?? {}) as any;
      const pedido = String(body.model || '').replace(/^models\//, '').trim();
      if (!pedido) return gwError(req, reply, 400, 'Falta el modelo en la petición.');
      const tool = geminiUnmeteredTool(body);
      if (tool) return gwError(req, reply, 400, `La herramienta «${tool}» se cobra aparte del uso por tokens y no está disponible en este gateway.`);
      const pre = preflight(req, ctx, pedido, 'gemini', reply);
      if (!pre) return reply;
      const { model, apiKey: geminiKey } = pre;

      const stream = body.stream === true;
      const outBody = { ...body, model };
      // Forzamos el uso en el último chunk del stream para poder facturar.
      if (stream) outBody.stream_options = { ...(body.stream_options || {}), include_usage: true };
      const url = `${getGeminiBaseUrl()}/v1beta/openai/chat/completions`;
      // En streaming, la petición al proveedor muere con la respuesta al cliente
      // (ver abortWithClient). Sin streaming basta el tope: Google cobra la
      // respuesta entera se espere o no a recibirla, y así queda facturada.
      const link = stream ? abortWithClient(reply, 300_000) : null;
      const signal = link ? link.signal : AbortSignal.timeout(120_000);
      try {
        let upstream: Response;
        try {
          upstream = await enviarAlProveedor(url, { 'Content-Type': 'application/json', Authorization: `Bearer ${geminiKey}` }, outBody, signal, 'gemini', pre);
        } catch (err: any) {
          return gwError(req, reply, 502, `No se pudo contactar con Gemini: ${err?.message || 'error de red'}`);
        }

        if (!stream) {
          // Cuerpo del proveedor sin tipar: `Response.json()` de Node devuelve `unknown`.
          const data: any = await upstream.json().catch(() => ({}));
          billUsage(ctx, model, usageMetadataFromOpenAI(data?.usage), (data?.id as string) || null, pre);
          return reply.code(upstream.status).send(data);
        }
        if (!upstream.ok || !upstream.body) {
          const data = await upstream.json().catch(() => ({}));
          return reply.code(upstream.status).send(data);
        }
        // Esta API solo da el uso en el ÚLTIMO trozo. Si el cliente corta antes,
        // Google ya ha cobrado la entrada y lo generado: se registra una
        // estimación (entrada por el tamaño de los mensajes, salida por lo
        // reenviado) marcada `estimated`, en vez de no cobrar nada.
        let lastUsage: any = null;
        let id: string | null = null;
        let outChars = 0;
        await pipeSse(
          upstream,
          reply,
          signal,
          (obj) => {
            if (obj.usage) lastUsage = obj.usage;
            if (obj.id) id = obj.id;
            if (Array.isArray(obj.choices)) for (const c of obj.choices) outChars += textChars(c?.delta);
          },
          () => {
            if (lastUsage) return billUsage(ctx, model, usageMetadataFromOpenAI(lastUsage), id, pre);
            const promptChars = textChars(body.messages ?? '');
            const estimate = { promptTokenCount: estimateTokensFromChars(promptChars), candidatesTokenCount: estimateTokensFromChars(outChars) };
            billUsage(ctx, model, estimate, id ? `${id}:est` : null, pre, true);
          },
        );
        return reply;
      } finally {
        link?.release();
      }
    };
    proxy.post('/gw/v1beta/openai/chat/completions', { bodyLimit: GW_BODY_LIMIT }, geminiChatCompletions);

    // Lista de modelos de Gemini que esta clave puede usar (allowlist del operador ∩ de la clave).
    proxy.get('/gw/v1beta/models', async (req) => {
      const ctx = (req as any).proxyCtx as ProxyCtx;
      const keyAllowed = safeParse<string[]>(ctx.key.allowed_models, []);
      const models = getAllowedModels().filter((m) => providerOf(m) === 'gemini' && claveAdmite(keyAllowed, m));
      return { models: models.map((name) => ({ name: `models/${name}` })) };
    });

    // ---- Anthropic (Messages API). Un SDK de Anthropic funciona con
    // baseURL = <panel>/gw/anthropic y apiKey = skai_…. Proxy de paso con fetch.
    const anthropicHeaders = (req: FastifyRequest, apiKey: string): Record<string, string> => {
      const version = req.headers['anthropic-version'];
      const h: Record<string, string> = {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': typeof version === 'string' && version.trim() ? version.trim() : DEFAULT_ANTHROPIC_VERSION,
      };
      const betas = parseBetas(req.headers['anthropic-beta']);
      if (betas.length) h['anthropic-beta'] = betas.join(',');
      return h;
    };

    proxy.post('/gw/anthropic/v1/messages', { bodyLimit: GW_BODY_LIMIT }, async (req, reply) => {
      const ctx = (req as any).proxyCtx as ProxyCtx;
      const body = req.body as any;
      const problem = anthropicRequestProblem(body, req.headers['anthropic-beta']);
      if (problem) return gwError(req, reply, 400, problem);
      const pre = preflight(req, ctx, String(body.model).trim(), 'anthropic', reply);
      if (!pre) return reply;
      const { model } = pre;
      const outBody = { ...body, model };
      const url = `${getAnthropicBaseUrl()}/v1/messages`;
      const headers = anthropicHeaders(req, pre.apiKey);
      const bill = (segments: AiUsage[], id: string | null, estimated: boolean) => {
        if (segments.length === 0) return;
        recordAiRequest({ workspace: ctx.workspace, keyId: ctx.key.id, provider: 'anthropic', model, segments, requestId: id || randomToken(12), estimated, via: pre.via, incluida: pre.incluida, pedido: pre.pedido });
      };

      if (body.stream === true) {
        const link = abortWithClient(reply, 600_000);
        try {
          let upstream: Response;
          try {
            upstream = await enviarAlProveedor(url, headers, outBody, link.signal, 'anthropic', pre);
          } catch (err: any) {
            return gwError(req, reply, 502, `No se pudo contactar con Anthropic: ${err?.message || 'error de red'}`);
          }
          if (!upstream.ok || !upstream.body) {
            const data = await upstream.json().catch(() => ({ type: 'error', error: { type: 'api_error', message: 'Respuesta no válida de Anthropic.' } }));
            return reply.code(upstream.status).send(data);
          }
          const st: AnthropicStreamState = { id: null, started: false, completed: false, startUsage: {}, deltaUsage: {}, outChars: 0 };
          await pipeSse(
            upstream,
            reply,
            link.signal,
            (obj) => onAnthropicEvent(st, obj),
            () => {
              // Sin `message_start` no llegó a crearse el mensaje: no hay nada que medir.
              if (!st.started) return;
              const { segments, estimated } = anthropicStreamSegments(st);
              bill(segments, st.id, estimated);
            },
          );
          return reply;
        } finally {
          link.release();
        }
      }

      // Sin streaming: el proveedor cobra la respuesta entera aunque el cliente se
      // vaya, así que se espera a ella (con tope) y se factura completa.
      let res: Response;
      let data: any;
      try {
        res = await enviarAlProveedor(url, headers, outBody, AbortSignal.timeout(600_000), 'anthropic', pre);
        data = await res.json().catch(() => ({ type: 'error', error: { type: 'api_error', message: 'Respuesta no válida de Anthropic.' } }));
      } catch (err: any) {
        return gwError(req, reply, 502, `No se pudo contactar con Anthropic: ${err?.message || 'error de red'}`);
      }
      if (res.ok && data?.usage) bill(anthropicSegments(data.usage), typeof data.id === 'string' ? data.id : null, false);
      return reply.code(res.status).send(data);
    });

    // Recuento de tokens: se reenvía y no se cobra (Anthropic no lo cobra), pero
    // tiene su propio límite de ritmo porque gasta el cupo del operador.
    proxy.post('/gw/anthropic/v1/messages/count_tokens', { bodyLimit: GW_BODY_LIMIT }, async (req, reply) => {
      const ctx = (req as any).proxyCtx as ProxyCtx;
      if (!allowRate(`ct:${ctx.key.id}`, COUNT_TOKENS_RPM)) {
        return gwError(req, reply, 429, `Límite de recuentos de tokens por minuto superado (${COUNT_TOKENS_RPM}).`);
      }
      const body = req.body as any;
      if (!body || typeof body !== 'object' || typeof body.model !== 'string' || !body.model.trim()) {
        return gwError(req, reply, 400, 'Falta el modelo en la petición.');
      }
      const badBeta = parseBetas(req.headers['anthropic-beta']).find((b) => !getAnthropicBetas().includes(b));
      if (badBeta) return gwError(req, reply, 400, `La beta «${badBeta}» no está disponible en este gateway.`);
      const pre = preflight(req, ctx, String(body.model).trim(), 'anthropic', reply, { billable: false });
      if (!pre) return reply;
      let res: Response;
      let data: any;
      try {
        res = await enviarAlProveedor(`${getAnthropicBaseUrl()}/v1/messages/count_tokens`, anthropicHeaders(req, pre.apiKey), { ...body, model: pre.model }, AbortSignal.timeout(60_000), 'anthropic', pre);
        data = await res.json().catch(() => ({ type: 'error', error: { type: 'api_error', message: 'Respuesta no válida de Anthropic.' } }));
      } catch (err: any) {
        return gwError(req, reply, 502, `No se pudo contactar con Anthropic: ${err?.message || 'error de red'}`);
      }
      return reply.code(res.status).send(data);
    });

    // Lista PROPIA (no se reenvía): los modelos de Anthropic que esta clave puede
    // usar y que tienen precio, en la forma de la API de Anthropic.
    const anthropicModelsFor = (ctx: ProxyCtx) => {
      const keyAllowed = safeParse<string[]>(ctx.key.allowed_models, []);
      return getAllowedModels()
        .filter((m) => providerOf(m) === 'anthropic' && claveAdmite(keyAllowed, m))
        .map((m) => ({ m, price: costPlusPrice(m) }))
        .filter((x) => !!x.price)
        .map(({ m, price }) => ({ type: 'model', id: m, display_name: m, created_at: new Date(price!.updated_at).toISOString() }));
    };
    proxy.get('/gw/anthropic/v1/models', async (req) => {
      const data = anthropicModelsFor((req as any).proxyCtx as ProxyCtx);
      return { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data[data.length - 1]?.id ?? null };
    });
    proxy.get('/gw/anthropic/v1/models/:model', async (req, reply) => {
      const { model } = req.params as { model: string };
      const found = anthropicModelsFor((req as any).proxyCtx as ProxyCtx).find((x) => x.id === model);
      if (!found) return gwError(req, reply, 404, `Modelo no disponible: ${model}.`);
      return found;
    });

    // ---- OpenAI (Chat Completions y Responses). Un SDK de OpenAI funciona con
    // baseURL = <panel>/gw/openai/v1 y apiKey = skai_…. Proxy de paso con fetch:
    // la ruta de destino la decide el servidor, nunca el cliente.
    const openaiProxy = (api: OpenAIApi) => async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
      const ctx = (req as any).proxyCtx as ProxyCtx;
      const body = req.body as any;
      // La misma raíz sirve los modelos de Gemini con un SDK de OpenAI (solo Chat Completions).
      if (api === 'chat' && typeof body?.model === 'string' && providerOf(body.model.replace(/^models\//, '').trim()) === 'gemini') {
        return geminiChatCompletions(req, reply);
      }
      const problem = openaiRequestProblem(body, api);
      if (problem) return gwError(req, reply, 400, problem);
      const pre = preflight(req, ctx, String(body.model).trim(), 'openai', reply);
      if (!pre) return reply;
      const { model } = pre;
      const stream = body.stream === true;
      // Siempre a velocidad estándar: sin indicarla, OpenAI aplica la del proyecto
      // del operador, que puede ser otra (y otro precio).
      const outBody = { ...body, model, service_tier: 'default' };
      // Chat Completions solo da el uso de un flujo si se pide.
      if (api === 'chat' && stream) outBody.stream_options = { ...(body.stream_options || {}), include_usage: true };
      const url = `${getOpenAIBaseUrl()}/v1/${api === 'chat' ? 'chat/completions' : 'responses'}`;
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${pre.apiKey}` };
      const invalida = () => ({ error: { message: 'Respuesta no válida de OpenAI.', param: null, ...openaiErrorFor(502) } });
      // Un 401 de OpenAI es por la clave del OPERADOR y su mensaje trae parte de
      // ella: el cliente recibe un error propio, y no un 401 que achacaría a su clave.
      const claveRechazada = () => gwError(req, reply, 502, 'El gateway de IA no ha podido autenticarse en OpenAI: revisa la clave de OpenAI del operador.');
      const bill = (usage: any, id: string | null, estimated: boolean) => {
        const segments = openaiSegments(usage, api);
        if (segments.length === 0) return;
        recordAiRequest({ workspace: ctx.workspace, keyId: ctx.key.id, provider: 'openai', model, segments, requestId: id || randomToken(12), estimated, via: pre.via, incluida: pre.incluida, pedido: pre.pedido });
      };

      if (!stream) {
        // Sin streaming: el proveedor cobra la respuesta entera aunque el cliente se
        // vaya, así que se espera a ella (con tope) y se factura completa.
        let res: Response;
        let data: any;
        try {
          res = await enviarAlProveedor(url, headers, outBody, AbortSignal.timeout(600_000), 'openai', pre);
          data = await res.json().catch(invalida);
        } catch (err: any) {
          return gwError(req, reply, 502, `No se pudo contactar con OpenAI: ${err?.message || 'error de red'}`);
        }
        if (res.status === 401) return claveRechazada();
        if (data?.usage) bill(data.usage, typeof data.id === 'string' ? data.id : null, false);
        return reply.code(res.status).send(data);
      }

      // A diferencia de Gemini y de Anthropic, este flujo NO se corta cuando el
      // cliente se va. OpenAI solo dice el uso en el último evento: cortando, lo ya
      // gastado (la entrada, el razonamiento, el contexto de una respuesta
      // anterior) se cobraría por una estimación muy por debajo del coste. Se deja
      // de reenviar y se lee hasta el final, con el mismo tope que una petición sin
      // streaming, que tampoco se interrumpe.
      const signal = AbortSignal.timeout(600_000);
      let upstream: Response;
      try {
        upstream = await enviarAlProveedor(url, headers, outBody, signal, 'openai', pre);
      } catch (err: any) {
        return gwError(req, reply, 502, `No se pudo contactar con OpenAI: ${err?.message || 'error de red'}`);
      }
      if (upstream.status === 401) {
        await upstream.body?.cancel().catch(() => undefined);
        return claveRechazada();
      }
      if (!upstream.ok || !upstream.body) {
        const data = await upstream.json().catch(invalida);
        return reply.code(upstream.status).send(data);
      }
      // El uso llega al final: en Chat Completions, en el último trozo; en
      // Responses, en `response.completed`. Si no llega (OpenAI corta o vence el
      // tope), la entrada y lo generado ya están cobrados: se registra una
      // estimación (entrada por el tamaño de lo enviado, herramientas incluidas;
      // salida por lo recibido) marcada `estimated`. Una respuesta que falla sin
      // uso no se cobra.
      let usage: any = null;
      let id: string | null = null;
      let started = false;
      let failed = false;
      let outChars = 0;
      await pipeSse(
        upstream,
        reply,
        signal,
        (obj) => {
          if (api === 'chat') {
            // Un trozo con `error` es un fallo a mitad de flujo, no una respuesta.
            if (obj.error) failed = true;
            if (obj.usage) usage = obj.usage;
            if (typeof obj.id === 'string') id = obj.id;
            if (Array.isArray(obj.choices)) {
              started = true;
              for (const c of obj.choices) outChars += textChars(c?.delta);
            }
            return;
          }
          const r = obj.response;
          if (r && typeof r === 'object') {
            started = true;
            if (typeof r.id === 'string') id = r.id;
            if (r.usage && typeof r.usage === 'object') usage = r.usage;
          }
          if (obj.type === 'response.failed' || obj.type === 'error') failed = true;
          else if (typeof obj.type === 'string' && obj.type.endsWith('.delta')) outChars += textChars(obj.delta);
        },
        () => {
          if (usage) return bill(usage, id, false);
          if (!started || failed) return;
          const herramientas = Array.isArray(body.tools) ? JSON.stringify(body.tools).length : 0;
          const enviado = herramientas + (api === 'chat' ? textChars(body.messages ?? '') : textChars(body.input ?? '') + textChars(body.instructions ?? ''));
          const estimate =
            api === 'chat'
              ? { prompt_tokens: estimateTokensFromChars(enviado), completion_tokens: estimateTokensFromChars(outChars) }
              : { input_tokens: estimateTokensFromChars(enviado), output_tokens: estimateTokensFromChars(outChars) };
          bill(estimate, id ? `${id}:est` : null, true);
        },
      );
      return reply;
    };
    proxy.post('/gw/openai/v1/chat/completions', { bodyLimit: GW_BODY_LIMIT }, openaiProxy('chat'));
    proxy.post('/gw/openai/v1/responses', { bodyLimit: GW_BODY_LIMIT }, openaiProxy('responses'));

    // Lista PROPIA (no se reenvía), en la forma de la API de OpenAI: los modelos
    // de OpenAI que esta clave puede usar y que tienen precio y, como la raíz
    // sirve también Chat Completions de Gemini, los de Gemini permitidos.
    const openaiModelsFor = (ctx: ProxyCtx) => {
      const keyAllowed = safeParse<string[]>(ctx.key.allowed_models, []);
      const hayGemini = !!getProviderApiKey('gemini');
      return getAllowedModels()
        .filter((m) => claveAdmite(keyAllowed, m))
        .map((m) => ({ m, provider: providerOf(m), price: costPlusPrice(m) }))
        .filter((x) => (x.provider === 'openai' ? !!x.price : x.provider === 'gemini' && hayGemini))
        .map(({ m, provider, price }) => ({ id: m, object: 'model', created: Math.floor((price?.updated_at ?? 0) / 1000), owned_by: provider === 'openai' ? 'openai' : 'google' }));
    };
    proxy.get('/gw/openai/v1/models', async (req) => ({ object: 'list', data: openaiModelsFor((req as any).proxyCtx as ProxyCtx) }));
    proxy.get('/gw/openai/v1/models/:model', async (req, reply) => {
      const { model } = req.params as { model: string };
      const found = openaiModelsFor((req as any).proxyCtx as ProxyCtx).find((x) => x.id === model);
      if (!found) return gwError(req, reply, 404, `Modelo no disponible: ${model}.`);
      return found;
    });
  });

  // ---- Gestión de claves y configuración del gateway (requireAuth) ----
  app.register(async (mgmt) => {
    mgmt.addHook('preHandler', requireAuth);

    mgmt.get('/api/workspaces/:id/keys', async (req, reply) => {
      const { id } = req.params as { id: string };
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
      if (!assertWorkspaceAccess(req, reply, id)) return reply;
      return {
        keys: listWorkspaceApiKeys(id).map((k) => publicKey(k, currentUser(req)?.role === 'admin')),
        ...proveedoresConfigurados(),
        aiEnabled: !!ws.ai_enabled,
        maxKeys: getAiAccountDefaults().maxKeys,
      };
    });

    // Crear exige sesión de navegador: una clave robada no puede emitir más claves.
    mgmt.post('/api/workspaces/:id/keys', { preHandler: requireSession }, async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!getWorkspace(id)) return reply.code(404).send({ error: 'Cuenta no encontrada' });
      if (!assertWorkspaceAccess(req, reply, id)) return reply;
      // Quien recibe una clave paga la tarifa vigente: se refresca antes de emitirla.
      // Es la única espera de la ruta; la cuenta se lee después, para que ninguna
      // comprobación (suspensión, tope de claves) se haga con datos de antes.
      await ensureFreshPrices();
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
      // El autoservicio de la IA («Área de clientes») rige también el panel
      // para quien no es administrador. Solo para CREAR: revocar sigue abierto
      // (es lo que corta una clave filtrada) y leer también.
      if (currentUser(req)?.role !== 'admin' && !getPortalSettings().selfService.ai) {
        return reply.code(403).send({ error: 'La gestión de las claves de IA está desactivada. Solicítala a la administración.', code: 'self_service_disabled' });
      }
      // Defensa en profundidad del corte por impago: no se emiten claves nuevas
      // mientras la cuenta esté suspendida (el proxy también lo comprueba).
      if (ws.ai_suspended) {
        return reply.code(409).send({ error: 'La cuenta está suspendida por impago: no se pueden emitir claves nuevas hasta regularizar el pago.' });
      }
      if (corteDeCuenta(ws.id) === 'contrato') {
        return reply.code(409).send({ error: 'El contrato de la cuenta ha terminado: no se pueden emitir claves nuevas.', code: 'contract_ended' });
      }
      const body = z
        .object({
          name: z.string().trim().min(1).max(60),
          allowedModels: z.array(z.string().trim()).max(50).optional(),
          budgetCentsMonth: z.coerce.number().int().min(0).max(100_000_00).nullable().optional(),
          rateLimitRpm: z.coerce.number().int().min(1).max(100_000).nullable().optional(),
          expiresDays: z.coerce.number().int().min(1).max(3650).nullable().optional(),
        })
        .parse(req.body);
      // Solo la administración fija presupuesto, ritmo o modelos de una clave. Antes
      // un propietario podía crearse claves sin tope y consumir sin facturar; ahora
      // las suyas nacen con los valores por defecto de las cuentas, y solo si la IA
      // está activada para su cuenta.
      const isAdmin = currentUser(req)?.role === 'admin';
      const defaults = getAiAccountDefaults();
      if (!isAdmin) {
        if (!ws.ai_enabled) {
          return reply.code(403).send({ error: 'La IA no está activada para esta cuenta. Solicita su activación a la administración.', code: 'ai_not_enabled' });
        }
        const fija = (body.allowedModels !== undefined && body.allowedModels.length > 0) || body.budgetCentsMonth != null || body.rateLimitRpm != null;
        if (fija) {
          return reply.code(403).send({ error: 'Solo la administración puede fijar el presupuesto, el ritmo o los modelos de una clave.', code: 'ai_key_limits_admin_only' });
        }
      }
      // Tope de claves vivas por cuenta (también para la administración: se sube en los ajustes).
      if (countLiveWorkspaceApiKeys(id) >= defaults.maxKeys) {
        return reply.code(409).send({ error: `La cuenta ya tiene el máximo de ${defaults.maxKeys} claves activas. Revoca alguna antes de crear otra.`, code: 'ai_key_limit' });
      }
      const secret = `${PROXY_KEY_PREFIX}${randomToken(24)}`;
      const row = createWorkspaceApiKey({
        workspace_id: id,
        name: body.name,
        key_hash: hashApiToken(secret),
        prefix: secret.slice(0, PROXY_KEY_PREFIX.length + 8),
        allowed_models: JSON.stringify(isAdmin ? body.allowedModels ?? [] : []),
        budget_cents_month: isAdmin ? body.budgetCentsMonth ?? null : defaults.keyBudgetCents,
        rate_limit_rpm: isAdmin ? body.rateLimitRpm ?? null : defaults.keyRateRpm,
        expires_at: body.expiresDays ? Date.now() + body.expiresDays * 24 * 3600 * 1000 : null,
        created_by: currentUser(req)?.id ?? null,
      });
      audit(req, 'ws_api_key_created', { type: 'workspace', id, detail: body.name });
      reply.code(201);
      // El secreto solo viaja aquí; se guarda hasheado.
      return { key: secret, apiKey: publicKey(row, currentUser(req)?.role === 'admin') };
    });

    mgmt.patch('/api/workspaces/:id/keys/:keyId', { preHandler: requireAdmin }, async (req, reply) => {
      const { id, keyId } = req.params as { id: string; keyId: string };
      const key = getWorkspaceApiKey(keyId);
      if (!key || key.workspace_id !== id) return reply.code(404).send({ error: 'Clave no encontrada' });
      const body = z
        .object({
          name: z.string().trim().min(1).max(60).optional(),
          allowedModels: z.array(z.string().trim()).max(50).optional(),
          budgetCentsMonth: z.coerce.number().int().min(0).max(100_000_00).nullable().optional(),
          rateLimitRpm: z.coerce.number().int().min(1).max(100_000).nullable().optional(),
          expiresDays: z.coerce.number().int().min(1).max(3650).nullable().optional(),
        })
        .parse(req.body);
      if (key.incluida && body.budgetCentsMonth === null) return reply.code(409).send({ error: SIN_PRESUPUESTO, code: 'included_needs_budget' });
      if (req.authMethod === 'token') {
        const rechazo = rechazoConToken(key, body);
        if (rechazo) return reply.code(rechazo.status).send({ error: rechazo.message, code: rechazo.code });
      }
      const fields: Record<string, unknown> = {};
      if (body.name !== undefined) fields.name = body.name;
      if (body.allowedModels !== undefined) fields.allowed_models = JSON.stringify(body.allowedModels);
      if (body.budgetCentsMonth !== undefined) fields.budget_cents_month = body.budgetCentsMonth;
      if (body.rateLimitRpm !== undefined) fields.rate_limit_rpm = body.rateLimitRpm;
      if (body.expiresDays !== undefined) fields.expires_at = body.expiresDays ? Date.now() + body.expiresDays * 24 * 3600 * 1000 : null;
      updateWorkspaceApiKey(keyId, fields);
      const cambios = cambiosDe([
        ['nombre', key.name, body.name],
        ['modelos', safeParse<string[]>(key.allowed_models, []), body.allowedModels],
        ['presupuesto', enEuros(key.budget_cents_month), enEuros(body.budgetCentsMonth)],
        ['peticiones por minuto', key.rate_limit_rpm, body.rateLimitRpm],
        ['caducidad', enFecha(key.expires_at), enFecha(fields.expires_at as number | null | undefined)],
      ]);
      audit(req, 'ws_api_key_updated', { type: 'workspace', id, detail: `«${key.name}»: ${cambios || 'sin cambios'}` });
      avisarCambioConToken(req, `clave «${key.name}»`, cambios, key.project_id);
      return { apiKey: publicKey(getWorkspaceApiKey(keyId)!, true) };
    });

    // Corte / reactivación manual (operador).
    const setStatus = (status: 'active' | 'suspended') => async (req: FastifyRequest, reply: FastifyReply) => {
      const { id, keyId } = req.params as { id: string; keyId: string };
      const key = getWorkspaceApiKey(keyId);
      if (!key || key.workspace_id !== id) return reply.code(404).send({ error: 'Clave no encontrada' });
      if (key.status === 'revoked') return reply.code(409).send({ error: 'La clave está revocada.' });
      if (status === 'active' && req.authMethod === 'token' && !esCuentaPropia(id)) return reply.code(403).send(CON_SESION);
      // El actor se reescribe SIEMPRE: un corte manual queda marcado como tal (y no
      // revive al pagar), y un desbloqueo manual limpia la marca de morosidad para
      // que un bloqueo posterior no herede el 'dunning' de hace meses.
      updateWorkspaceApiKey(keyId, { status, suspended_by: status === 'active' ? null : 'manual' });
      audit(req, status === 'suspended' ? 'ws_api_key_block' : 'ws_api_key_unblock', { type: 'workspace', id });
      return { apiKey: publicKey(getWorkspaceApiKey(keyId)!, true) };
    };
    mgmt.post('/api/workspaces/:id/keys/:keyId/block', { preHandler: requireAdmin }, setStatus('suspended'));
    mgmt.post('/api/workspaces/:id/keys/:keyId/unblock', { preHandler: requireAdmin }, setStatus('active'));

    mgmt.delete('/api/workspaces/:id/keys/:keyId', async (req, reply) => {
      const { id, keyId } = req.params as { id: string; keyId: string };
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
      if (!assertWorkspaceAccess(req, reply, id)) return reply;
      const key = getWorkspaceApiKey(keyId);
      if (!key || key.workspace_id !== id) return reply.code(404).send({ error: 'Clave no encontrada' });
      // La de «IA del proyecto» se revoca por su camino: borra el secreto guardado
      // y deja los servicios con cambios sin aplicar (aún tienen las variables).
      if (key.project_id && key.status !== 'revoked') disableProjectAi(key.project_id);
      else updateWorkspaceApiKey(keyId, { status: 'revoked', revoked_at: Date.now() });
      audit(req, 'ws_api_key_revoked', { type: 'workspace', id });
      return { ok: true };
    });

    // Configuración del gateway (claves de los proveedores, modelos permitidos y
    // cobro). Una clave nunca se devuelve: solo si existe. La explicación de
    // fallos con IA usa la clave de Gemini del operador.
    const configActual = () => ({
      // Estado de cada proveedor, en el orden en que se enseñan.
      providers: providersStatus(),
      hasGeminiKey: !!getProviderApiKey('gemini'),
      hasAnthropicKey: !!getProviderApiKey('anthropic'),
      hasOpenaiKey: !!getProviderApiKey('openai'),
      baseUrl: getGeminiBaseUrl(),
      allowedModels: getAllowedModels(),
      explainEnabled: explicacionActivada(),
      explainModel: getModeloExplicacion(),
      anthropicBetas: getAnthropicBetas(),
      billingMode: getGlobalBillingMode(),
      accountDefaults: getAiAccountDefaults(),
      topeTotal: estadoTopeIa(),
    });

    mgmt.get('/api/ai/gateway/lifecycle/summary', { preHandler: requireAdminSinGestion }, async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return { informe: resumenCicloIa(), alcance: 'gateway y modelos declarados; no cubre tráfico directo no declarado' };
    });
    mgmt.get('/api/ai/gateway/lifecycle', { preHandler: requireAdminSinGestion }, async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return { informe: estadoCicloIa(), alcance: 'gateway de IA y modelos declarados en servicios; el tráfico directo no declarado queda fuera' };
    });

    // Cambio automático de los modelos retirados. Deshacerlo decide con qué se
    // responde a los clientes: la clave de gestión no puede.
    mgmt.get('/api/ai/gateway/sustituciones', { preHandler: requireAdminSinGestion }, async () => vistaSustituciones());
    mgmt.put('/api/ai/gateway/sustituciones', { preHandler: requireAdminSinGestion }, async (req) => {
      const body = z.object({ activas: z.boolean() }).strict().parse(req.body ?? {});
      setSustitucionAutomatica(body.activas);
      audit(req, 'ai_model_replacement_toggled', { type: 'system', id: 'ai-gateway', detail: body.activas ? 'activado' : 'desactivado' });
      return vistaSustituciones();
    });
    mgmt.post('/api/ai/gateway/sustituciones/deshacer', { preHandler: [requireAdminSinGestion, requireSession] }, async (req, reply) => {
      const { model } = z.object({ model: z.string().trim().min(1).max(150) }).strict().parse(req.body ?? {});
      if (!deshacerSustitucion(model)) return reply.code(404).send({ error: 'No hay ningún cambio de ese modelo que deshacer.' });
      audit(req, 'ai_model_replacement_undone', { type: 'system', id: 'ai-gateway', detail: model });
      return vistaSustituciones();
    });

    mgmt.get('/api/ai/gateway/config', { preHandler: requireAdmin }, async () => configActual());

    mgmt.put('/api/ai/gateway/config', { preHandler: requireAdmin }, async (req, reply) => {
      const body = z
        .object({
          // Una clave por proveedor; vacía la elimina y sin el campo no cambia.
          geminiApiKey: z.string().trim().max(500).optional(),
          anthropicApiKey: z.string().trim().max(500).optional(),
          openaiApiKey: z.string().trim().max(500).optional(),
          baseUrl: z.string().trim().url().optional(),
          allowedModels: z.array(z.string().trim().min(1)).max(100).optional(),
          explainEnabled: z.boolean().optional(),
          // Vacío vuelve al modelo por defecto.
          explainModel: z
            .string()
            .trim()
            .max(100)
            .regex(/^$|^[a-z0-9][a-z0-9.\-]*$/, 'Nombre de modelo no válido (p. ej. gemini-4-hydrogen)')
            .optional(),
          anthropicBetas: z.array(z.string().trim().min(1).max(80).regex(/^[a-z0-9-]+$/)).max(20).nullable().optional(),
          billingMode: z.enum(['catalog', 'cost_plus']).optional(),
          // Tope de gasto de todas las cuentas al mes; no se puede quitar, solo cambiar.
          topeTotalCents: z.coerce.number().int().min(0).max(100_000_00).optional(),
          accountDefaults: z
            .object({
              maxKeys: z.coerce.number().int().min(1).max(1000).optional(),
              accountBudgetCents: z.coerce.number().int().min(0).max(100_000_00).nullable().optional(),
              accountRateRpm: z.coerce.number().int().min(1).max(100_000).nullable().optional(),
              keyBudgetCents: z.coerce.number().int().min(0).max(100_000_00).nullable().optional(),
              keyRateRpm: z.coerce.number().int().min(1).max(100_000).nullable().optional(),
            })
            .optional(),
        })
        .parse(req.body ?? {});
      // Con un token no se cambia a dónde van la clave del operador y las preguntas, ni cuánto se puede gastar.
      const reservado = [
        body.geminiApiKey, body.anthropicApiKey, body.openaiApiKey, body.baseUrl, body.topeTotalCents, body.accountDefaults, body.billingMode, body.anthropicBetas,
      ];
      if (req.authMethod !== 'cookie' && reservado.some((v) => v !== undefined)) return reply.code(403).send(CON_SESION);
      // Los modelos permitidos solo se quitan: uno nuevo puede ser mucho más caro.
      const permitidos = getAllowedModels();
      if (req.authMethod !== 'cookie' && body.allowedModels?.some((m) => !permitidos.includes(m))) return reply.code(403).send(CON_SESION);
      const claves = { gemini: body.geminiApiKey, anthropic: body.anthropicApiKey, openai: body.openaiApiKey };
      for (const p of AI_PROVIDERS) if (claves[p] !== undefined) setProviderApiKey(p, claves[p] || null);
      if (body.anthropicBetas !== undefined) setAnthropicBetas(body.anthropicBetas);
      if (body.billingMode !== undefined) setGlobalBillingMode(body.billingMode);
      if (body.accountDefaults !== undefined) setAiAccountDefaults(body.accountDefaults);
      if (body.topeTotalCents !== undefined) guardarTopeTotal(body.topeTotalCents);
      if (body.baseUrl !== undefined) setGeminiBaseUrl(body.baseUrl || null);
      if (body.allowedModels !== undefined) setAllowedModels(body.allowedModels);
      if (body.explainEnabled !== undefined) setExplicacionActivada(body.explainEnabled);
      if (body.explainModel !== undefined) setModeloExplicacion(body.explainModel || null);
      audit(req, 'ai_gateway_config_updated', { type: 'system', id: 'ai-gateway' });
      // Una clave de proveedor o un modelo recién permitido pueden no tener precio
      // todavía: se busca ya, sin esperar al pase diario (y sin retrasar la respuesta).
      if (body.allowedModels !== undefined || AI_PROVIDERS.some((p) => !!claves[p])) syncPricesInBackground();
      return configActual();
    });

    // IA interna: su clave, o la de los clientes si un administrador lo
    // elige, y su tope. Solo con la sesión del navegador, y la clave nunca se devuelve.
    mgmt.get('/api/ai/interna', { preHandler: requireAdmin }, async () => estadoIaInterna());
    mgmt.put('/api/ai/interna', { preHandler: [requireAdmin, requireSession] }, async (req, reply) => {
      const body = z
        .object({ clave: z.string().trim().max(500).optional(), compartida: z.boolean().optional(), topeCents: z.number().int().min(0).max(100_000).optional() })
        .strict()
        .refine((b) => !(b.clave && b.compartida), 'Indica una clave propia o elige la de los clientes, no las dos.')
        .parse(req.body ?? {});
      if (body.clave && (await claveValida(body.clave)) === false) {
        return reply.code(400).send({ error: 'Anthropic no reconoce esa clave. Comprueba que esté completa y activa.', code: 'clave_no_valida' });
      }
      if (body.compartida) {
        const antes = estadoIaInterna();
        if (antes.origen === 'propia' && body.clave === undefined) {
          return reply.code(409).send({ error: 'La IA interna tiene su propia clave. Elimínala antes de elegir la de los clientes.', code: 'clave_propia' });
        }
        const deClientes = getProviderApiKey('anthropic');
        if (!deClientes) return reply.code(409).send({ error: 'La IA de los clientes no tiene clave de Anthropic.', code: 'sin_clave_clientes' });
        if ((await claveValida(deClientes)) === false) {
          return reply.code(400).send({ error: 'Anthropic no reconoce la clave de la IA de los clientes.', code: 'clave_no_valida' });
        }
      }
      const estado = guardarIaInterna(body);
      const cambios = [
        body.clave !== undefined && (body.clave ? 'clave propia' : 'clave propia eliminada'),
        body.compartida !== undefined && (body.compartida ? 'usa la clave de los clientes' : 'deja de usar la clave de los clientes'),
        body.topeCents !== undefined && 'tope',
      ];
      audit(req, 'ai_interna_actualizada', { type: 'system', id: 'ai-interna', detail: cambios.filter(Boolean).join(', ') });
      return estado;
    });

    // Coste del operador por modelo y margen frente al PVP del catálogo (informativo).
    // El coste se maneja en la UI como céntimos por millón de tokens (p. ej. 30 = 0,30 €/M);
    // se persiste en micro-céntimos por Mtok (×1e6) para no perder decimales.
    mgmt.get('/api/ai/gateway/prices', { preHandler: requireAdmin }, async () => {
      const toc = (micros: number) => Math.round((micros / 1e6) * 10000) / 10000; // micro-cent/Mtok → cent/Mtok
      const tocN = (micros: number | null | undefined) => (micros == null ? null : toc(micros));
      // PVP sugerido para un margen objetivo sobre venta: PVP = coste/(1−m/100).
      // Coherente con el margen que muestra la UI (beneficio/venta). null si m=0.
      const sug = (centsM: number, m: number) => (m > 0 && m < 100 ? Math.round((centsM / (1 - m / 100)) * 10000) / 10000 : null);
      const sell = catalogSellPer1M();
      const cfg = getPricesConfig();
      const state = getSyncState();
      return {
        models: listModelPrices().map((p) => ({
          model: p.model,
          currency: p.currency,
          margin_pct: p.margin_pct,
          cost_cents_mtok_in: toc(p.cost_micros_in),
          cost_cents_mtok_cache: toc(p.cost_micros_cache),
          cost_cents_mtok_out: toc(p.cost_micros_out),
          // PVP sugerido (céntimos/Mtok) según el margen objetivo del modelo.
          pvp_cents_mtok_in: sug(toc(p.cost_micros_in), p.margin_pct),
          pvp_cents_mtok_cache: sug(toc(p.cost_micros_cache), p.margin_pct),
          pvp_cents_mtok_out: sug(toc(p.cost_micros_out), p.margin_pct),
          source: p.source,
          synced_at: p.synced_at,
          updated_at: p.updated_at,
          // Cobro por modelo: proveedor (lo dice el nombre), escritura de caché y tramo de contexto largo.
          provider: providerOf(p.model),
          cost_cents_mtok_cache_write_5m: tocN(p.cost_micros_cache_write_5m),
          cost_cents_mtok_cache_write_1h: tocN(p.cost_micros_cache_write_1h),
          long_threshold_tokens: p.long_threshold_tokens ?? null,
          long_cost_cents_mtok_in: tocN(p.long_cost_micros_in),
          long_cost_cents_mtok_cache: tocN(p.long_cost_micros_cache),
          long_cost_cents_mtok_out: tocN(p.long_cost_micros_out),
          long_cost_cents_mtok_cache_write_5m: tocN(p.long_cost_micros_cache_write_5m),
          long_cost_cents_mtok_cache_write_1h: tocN(p.long_cost_micros_cache_write_1h),
          // Tarifa de origen (proveedor, fecha, USD/Mtok y cambio aplicado) para ver de dónde sale el coste.
          list_source: safeParse<unknown>(p.list_source ?? null, null),
          list_loaded_at: p.list_loaded_at ?? null,
        })),
        anthropic_list_usd: ANTHROPIC_LIST_USD,
        anthropic_list_date: ANTHROPIC_LIST_DATE,
        billing_currency: getBillingProfile().currency,
        // Referencia de venta (céntimos por millón de tokens) tomada del catálogo activo.
        sell_cents_mtok: sell,
        // Autoactualización con la tarifa de los proveedores: ajustes y resultado del
        // último pase. `catalogDate` es la del catálogo de Gemini (se conserva por
        // compatibilidad); `catalogDates`, la de cada proveedor.
        sync: { ...cfg, lastAt: state.lastAt, last: state.last, catalogDate: GEMINI_LIST_DATE, catalogDates: catalogDates() },
        // Tarifa de lista (USD/Mtok) conocida de cada modelo, para comparar con el coste real.
        list_usd: getListUsd(),
        // Modelos con tarifa conocida que aún no están permitidos, con su precio y su proveedor.
        available: getAvailableModels(),
        providers: providersStatus(),
      };
    });

    // «Permitir» modelos de los ofrecidos en `available`: guarda su coste con la
    // tarifa conocida y los añade a los permitidos. No acepta un modelo sin tarifa.
    mgmt.post('/api/ai/gateway/prices/allow', { preHandler: requireAdminSinToken }, async (req) => {
      const body = z.object({ models: z.array(z.string().trim().min(1).max(100)).min(1).max(50) }).parse(req.body ?? {});
      const result = await allowAvailableModels(body.models);
      audit(req, 'ai_models_allowed', { type: 'system', id: 'ai-gateway', detail: result.allowed.join(', ') || 'sin cambios' });
      return result;
    });

    // Refresco de la tarifa bajo demanda («Actualizar ahora»). Sale a internet: con límite.
    const limiteTarifas = rateLimit({ max: 6, windowMs: 10 * 60_000, code: 'rate_limited' });
    mgmt.post('/api/ai/gateway/prices/sync', { preHandler: [requireAdminSinGestion, limiteTarifas] }, async (req) => {
      const result = await syncAiModelPrices('manual');
      audit(req, 'ai_prices_sync', { type: 'system', id: 'ai-gateway', detail: result.ok ? `fuente ${result.source}` : result.error ?? 'error' });
      return result;
    });

    // Ajustes de la autoactualización (periodicidad fija: una vez al día).
    mgmt.put('/api/ai/gateway/prices/config', { preHandler: requireAdminSinToken }, async (req, reply) => {
      const body = z
        .object({
          auto: z.boolean().optional(),
          // Fuente propia (JSON con `{modelo: {in,cache,out}}` en USD/Mtok); vacío = página oficial.
          url: z.string().trim().url().or(z.literal('')).optional(),
          currency: z.string().trim().length(3).optional(),
          // Cambio USD → moneda del operador, por si no hay salida a internet.
          fxRate: z.coerce.number().min(0).max(100).optional(),
          defaultMarginPct: z.coerce.number().min(0).max(95).optional(),
          autoAllow: z.boolean().optional(),
        })
        .parse(req.body ?? {});
      // La fuente propia es una dirección que el servidor descarga cada día.
      // Con la clave de gestión (panel de Nubimio) se ajustan márgenes y
      // moneda, pero no a dónde sale el servidor a buscar las tarifas.
      if (req.authMethod === 'gestion' && body.url !== undefined && body.url !== (getPricesConfig().url ?? '')) {
        return exigirSesionDeSkyway(reply, 'La fuente de las tarifas se cambia en Skyway, con la sesión iniciada.');
      }
      const antes = getPricesConfig();
      setPricesConfig(body);
      audit(req, 'ai_prices_config_updated', { type: 'system', id: 'ai-gateway' });
      const ahora = getPricesConfig();
      anotarRebaja(
        req,
        'Tarifas de IA',
        [
          ahora.defaultMarginPct < antes.defaultMarginPct ? `margen predeterminado ${antes.defaultMarginPct} % → ${ahora.defaultMarginPct} %` : '',
          antes.currency !== ahora.currency ? `moneda ${antes.currency} → ${ahora.currency}` : '',
          antes.fxRate !== null && ahora.fxRate !== null && ahora.fxRate < antes.fxRate ? `cambio del dólar ${antes.fxRate} → ${ahora.fxRate}` : '',
        ].filter(Boolean),
        { type: 'system', id: 'ai-gateway' },
      );
      return { sync: getPricesConfig() };
    });

    mgmt.put('/api/ai/gateway/prices/:model', { preHandler: requireAdminSinToken }, async (req, reply) => {
      const { model } = req.params as { model: string };
      const m = String(model || '').trim();
      if (!m) return reply.code(400).send({ error: 'Modelo no válido' });
      const body = z
        .object({
          // Céntimos por millón de tokens (admite decimales, p. ej. 7,5 para la cache).
          costCentsMtokIn: z.coerce.number().min(0).max(1_000_000).default(0),
          costCentsMtokCache: z.coerce.number().min(0).max(1_000_000).default(0),
          costCentsMtokOut: z.coerce.number().min(0).max(1_000_000).default(0),
          // Margen objetivo sobre venta (%); tope <100 para no dividir por cero.
          marginPct: z.coerce.number().min(0).max(95).default(0),
          currency: z.string().trim().length(3).optional(),
          // Cobro por modelo (opcionales: si no llegan, se conservan los guardados).
          costCentsMtokCacheWrite5m: z.coerce.number().min(0).max(1_000_000).nullable().optional(),
          costCentsMtokCacheWrite1h: z.coerce.number().min(0).max(1_000_000).nullable().optional(),
          longThresholdTokens: z.coerce.number().int().min(1).max(100_000_000).nullable().optional(),
          longCostCentsMtokIn: z.coerce.number().min(0).max(1_000_000).nullable().optional(),
          longCostCentsMtokCache: z.coerce.number().min(0).max(1_000_000).nullable().optional(),
          longCostCentsMtokOut: z.coerce.number().min(0).max(1_000_000).nullable().optional(),
          longCostCentsMtokCacheWrite5m: z.coerce.number().min(0).max(1_000_000).nullable().optional(),
          longCostCentsMtokCacheWrite1h: z.coerce.number().min(0).max(1_000_000).nullable().optional(),
        })
        .parse(req.body ?? {});
      const cost = {
        in: Math.round(body.costCentsMtokIn * 1e6),
        cache: Math.round(body.costCentsMtokCache * 1e6),
        out: Math.round(body.costCentsMtokOut * 1e6),
      };
      // Cambiar SOLO el margen no rompe la autoactualización: la fila sigue siendo
      // `auto` mientras el coste enviado sea el que puso la última sincronización.
      // Tocar el coste sí la fija a mano (para volver al automático, se borra la fila).
      // El panel redondea a la centésima de céntimo, así que la comparación tolera
      // esa granularidad y conserva el coste exacto que guardó la sincronización.
      const prev = getModelPrice(m);
      const near = (a: number, b: number) => Math.abs(a - b) <= 1e4;
      const micros = (v: number | null | undefined) => (v == null ? null : Math.round(v * 1e6));
      const extras: Record<string, unknown> = { provider: providerOf(m) };
      const pairs: [keyof typeof body, string][] = [
        ['costCentsMtokCacheWrite5m', 'cost_micros_cache_write_5m'],
        ['costCentsMtokCacheWrite1h', 'cost_micros_cache_write_1h'],
        ['longCostCentsMtokIn', 'long_cost_micros_in'],
        ['longCostCentsMtokCache', 'long_cost_micros_cache'],
        ['longCostCentsMtokOut', 'long_cost_micros_out'],
        ['longCostCentsMtokCacheWrite5m', 'long_cost_micros_cache_write_5m'],
        ['longCostCentsMtokCacheWrite1h', 'long_cost_micros_cache_write_1h'],
      ];
      for (const [from, to] of pairs) if (body[from] !== undefined) extras[to] = micros(body[from] as number | null);
      if (body.longThresholdTokens !== undefined) extras.long_threshold_tokens = body.longThresholdTokens;
      // La escritura de caché y el tramo largo también son coste: cambiarlos fija
      // la fila a mano igual que cambiar la entrada o la salida.
      const prevExtras = (prev ?? {}) as unknown as Record<string, number | null | undefined>;
      const extrasIguales = Object.entries(extras).every(([k, v]) => {
        if (k === 'provider') return true;
        const antes = prevExtras[k] ?? null;
        return antes == null || v == null ? antes === v : k === 'long_threshold_tokens' ? antes === v : near(antes, v as number);
      });
      const untouched =
        !!prev && prev.source === 'auto' && near(prev.cost_micros_in, cost.in) && near(prev.cost_micros_cache, cost.cache) && near(prev.cost_micros_out, cost.out) && extrasIguales;
      setModelPrice({
        model: m,
        cost_micros_in: untouched ? prev.cost_micros_in : cost.in,
        cost_micros_cache: untouched ? prev.cost_micros_cache : cost.cache,
        cost_micros_out: untouched ? prev.cost_micros_out : cost.out,
        margin_pct: body.marginPct,
        currency: body.currency ?? prev?.currency,
        source: untouched ? 'auto' : 'manual',
        synced_at: untouched ? prev?.synced_at ?? null : null,
      });
      // Sin tocar el coste, los extras se quedan como los dejó la sincronización
      // (los del panel vienen redondeados y perderían precisión).
      if (!untouched) setModelPriceExtras(m, extras);
      audit(req, 'ai_model_price_set', { type: 'system', id: 'ai-gateway', detail: m });
      anotarRebaja(req, `Tarifa de IA de «${m}»`, rebajaDeTarifaIa(prev, getModelPrice(m)), { type: 'system', id: 'ai-gateway' });
      return { ok: true };
    });

    // «Cargar tarifas de Anthropic»: aplica ahora la tarifa vigente (su página
    // oficial o, sin conexión, el catálogo interno) y permite sus modelos. El tipo
    // de cambio es opcional: sin él se usa el de referencia del BCE, como en la
    // sincronización diaria, que mantiene después estos costes al día.
    mgmt.post('/api/ai/gateway/prices/anthropic/load', { preHandler: requireAdminSinToken }, async (req) => {
      const body = z
        .object({
          fxRate: z.coerce
            .number({ error: (issue) => issue.code === 'invalid_type' ? (issue.input === undefined ? undefined : 'El tipo de cambio debe ser un número: cuántas unidades de tu moneda vale 1 USD.') : undefined })
            .positive('El tipo de cambio debe ser mayor que cero.')
            .max(1000, 'El tipo de cambio no puede superar 1000.')
            .optional(),
          currency: z.string().trim().length(3).toUpperCase().optional(),
          marginPct: z.coerce.number().min(0).max(95).optional(),
          allow: z.boolean().default(true),
          models: z.array(z.string().trim().min(1)).max(50).optional(),
        })
        .parse(req.body ?? {});
      const result = await loadAnthropicTariff({
        fxRate: body.fxRate,
        currency: body.currency ?? getBillingProfile().currency,
        defaultMarginPct: body.marginPct ?? getPricesConfig().defaultMarginPct,
        allow: body.allow,
        models: body.models,
      });
      audit(req, 'ai_prices_anthropic_loaded', {
        type: 'system',
        id: 'ai-gateway',
        detail: `${result.loaded.length} modelo(s), tarifa ${result.date} (fuente ${result.source}), 1 USD = ${result.fxRate} ${result.currency}`,
      });
      return result;
    });

    // ---- Ajustes de IA de una cuenta: activación, modo de cobro, presupuesto y ritmo ----
    const wsAiView = (ws: WorkspaceRow) => {
      const d = getAiAccountDefaults();
      return {
        enabled: !!ws.ai_enabled,
        billingMode: ws.ai_billing_mode === 'catalog' || ws.ai_billing_mode === 'cost_plus' ? ws.ai_billing_mode : null,
        effectiveBillingMode: workspaceBillingMode(ws),
        globalBillingMode: getGlobalBillingMode(),
        budgetCentsMonth: ws.ai_budget_cents_month ?? null,
        rateLimitRpm: ws.ai_rate_limit_rpm ?? null,
        effectiveBudgetCentsMonth: accountBudgetCents(ws),
        effectiveRateLimitRpm: accountRateRpm(ws),
        spendCentsCycle: accountSpendCentsCycle(ws),
        cycleStart: currentCycleStartMs(ws.billing_day),
        liveKeys: countLiveWorkspaceApiKeys(ws.id),
        maxKeys: d.maxKeys,
        catalogReady: hasCatalogPrices(ws.id),
        ...proveedoresConfigurados(),
      };
    };

    mgmt.get('/api/workspaces/:id/ai/settings', async (req, reply) => {
      const { id } = req.params as { id: string };
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
      if (!assertWorkspaceAccess(req, reply, id)) return reply;
      return wsAiView(ws);
    });

    mgmt.put('/api/workspaces/:id/ai/settings', { preHandler: requireAdmin }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
      const body = z
        .object({
          enabled: z.boolean().optional(),
          billingMode: z.enum(['catalog', 'cost_plus']).nullable().optional(),
          budgetCentsMonth: z.coerce.number().int().min(0).max(100_000_00).nullable().optional(),
          rateLimitRpm: z.coerce.number().int().min(1).max(100_000).nullable().optional(),
        })
        .parse(req.body ?? {});
      // Con un token solo se restringe (como en las claves, `rechazoConToken`); en la cuenta de la empresa, además, se activa.
      if (req.authMethod === 'token') {
        const amplia =
          (body.enabled === true && !ws.ai_enabled && !esCuentaPropia(id)) ||
          (body.billingMode !== undefined && body.billingMode !== ws.ai_billing_mode) ||
          subeLimite(body.budgetCentsMonth, ws.ai_budget_cents_month ?? null) ||
          subeLimite(body.rateLimitRpm, ws.ai_rate_limit_rpm ?? null);
        if (amplia) return reply.code(403).send(CON_SESION);
      }
      const fields: Record<string, unknown> = {};
      if (body.enabled !== undefined) fields.ai_enabled = body.enabled ? 1 : 0;
      if (body.billingMode !== undefined) fields.ai_billing_mode = body.billingMode;
      if (body.budgetCentsMonth !== undefined) fields.ai_budget_cents_month = body.budgetCentsMonth;
      if (body.rateLimitRpm !== undefined) fields.ai_rate_limit_rpm = body.rateLimitRpm;
      updateWorkspaceAi(id, fields);
      const cambios = cambiosDe([
        ['IA', ws.ai_enabled ? 'activada' : 'desactivada', body.enabled === undefined ? undefined : body.enabled ? 'activada' : 'desactivada'],
        ['modo de cobro', ws.ai_billing_mode ?? 'el general', body.billingMode === null ? 'el general' : body.billingMode],
        ['presupuesto', enEuros(ws.ai_budget_cents_month ?? null), enEuros(body.budgetCentsMonth)],
        ['peticiones por minuto', ws.ai_rate_limit_rpm ?? null, body.rateLimitRpm],
      ]);
      // La actividad de la cuenta lee estos campos (`timeline.ts`); `antes` es solo para la auditoría.
      const antes = { enabled: !!ws.ai_enabled, billingMode: ws.ai_billing_mode ?? null, budgetCentsMonth: ws.ai_budget_cents_month ?? null, rateLimitRpm: ws.ai_rate_limit_rpm ?? null };
      audit(req, 'ws_ai_settings_updated', { type: 'workspace', id, detail: JSON.stringify({ ...body, antes }) });
      avisarCambioConToken(req, `cuenta «${ws.name}»`, cambios);
      return wsAiView(getWorkspace(id)!);
    });

    // ---- Consumo de IA por modelo (forma del contrato §4) ----
    const rango = (q: unknown) => {
      const p = z
        .object({ from: z.coerce.number().int().min(0).optional(), to: z.coerce.number().int().min(0).optional() })
        .parse(q ?? {});
      const now = new Date();
      const from = p.from ?? new Date(now.getFullYear(), now.getMonth(), 1).getTime();
      const to = p.to ?? Date.now();
      return { from, to: Math.max(from, to) };
    };
    mgmt.get('/api/workspaces/:id/ai/usage', async (req, reply) => {
      const { id } = req.params as { id: string };
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
      if (!assertWorkspaceAccess(req, reply, id)) return reply;
      const { from, to } = rango(req.query);
      const summary = aiUsageSummary(id, from, to);
      const { byKey, byDay } = aiUsageBreakdown(id, from, to, summary.totals);
      if (currentUser(req)?.role === 'admin') return { ...summary, byKey, byDay };
      // El propietario solo ve el precio de venta: el coste del proveedor es del operador.
      return {
        from: summary.from,
        to: summary.to,
        currency: summary.currency,
        totals: { requests: summary.totals.requests, saleCents: summary.totals.saleCents },
        byModel: summary.byModel.map(({ costCents: _c, ...m }) => m),
        byKey: byKey.map(({ costCents: _c, ...k }) => k),
        byDay: byDay.map(({ costCents: _c, ...d }) => d),
      };
    });
    mgmt.get('/api/ai/usage', { preHandler: requireAdmin }, async (req) => {
      const { from, to } = rango(req.query);
      return aiUsageSummary(null, from, to);
    });

    mgmt.delete('/api/ai/gateway/prices/:model', { preHandler: requireAdminSinToken }, async (req, reply) => {
      const { model } = req.params as { model: string };
      const prev = getModelPrice(String(model || '').trim());
      deleteModelPrice(String(model || '').trim());
      audit(req, 'ai_model_price_deleted', { type: 'system', id: 'ai-gateway', detail: String(model) });
      anotarRebaja(req, `Tarifa de IA de «${model}»`, rebajaDeTarifaIa(prev, undefined), { type: 'system', id: 'ai-gateway' });
      // Un modelo permitido sin precio no se sirve con el cobro por coste + margen:
      // desde el panel, la tarifa automática se repone ahora. Con un token o una
      // clave de gestión no se sale a internet (como en «Actualizar ahora»): la
      // repone el siguiente tic del planificador.
      if (req.authMethod === 'cookie') syncPricesInBackground();
      return reply.send({ ok: true });
    });
  });
}

/**
 * Precio de venta de referencia (céntimos por millón de tokens) por medidor de IA,
 * tomado del primer producto activo del catálogo que lo tarifa. Sirve para calcular
 * el margen frente al coste del operador; null si no hay producto para ese medidor.
 */
function catalogSellPer1M(): { in: number | null; cache: number | null; out: number | null } {
  const per1M = (meter: string): number | null => {
    for (const p of listProducts(false)) {
      if (!p.active || p.meter !== meter || (p.billing_model !== 'metered' && p.billing_model !== 'tiered')) continue;
      const size = p.unit_size > 0 ? p.unit_size : 1;
      const unitCents = p.billing_model === 'tiered' ? listTiers(p.id)[0]?.unit_cents ?? p.price_cents : p.price_cents;
      return Math.round((unitCents / size) * 1e6 * 100) / 100; // céntimos por 1M tokens
    }
    return null;
  };
  return { in: per1M('ai_tokens_in'), cache: per1M('ai_tokens_cache_in'), out: per1M('ai_tokens_out') };
}
