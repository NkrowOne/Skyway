import { once } from 'node:events';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertWorkspaceAccess, currentUser, hashApiToken, requireAdmin, requireAuth, requireSession } from '../auth';
import { audit } from '../audit';
import {
  createWorkspaceApiKey,
  deleteModelPrice,
  getModelPrice,
  getWorkspace,
  getWorkspaceApiKey,
  getWorkspaceApiKeyByHash,
  incrementWorkspaceApiKeySpend,
  listModelPrices,
  listProducts,
  listTiers,
  listWorkspaceApiKeys,
  resetWorkspaceApiKeyCycle,
  setModelPrice,
  touchWorkspaceApiKey,
  updateWorkspaceApiKey,
} from '../db';
import { explicacionActivada, getModeloExplicacion, setExplicacionActivada, setModeloExplicacion } from '../deploy/explicacionia';
import {
  PROXY_KEY_PREFIX,
  accrueSpendCents,
  allowRate,
  currentCycleStartMs,
  estimateBudgetCostCents,
  getAllowedModels,
  getGeminiApiKey,
  getGeminiBaseUrl,
  isModelAllowed,
  recordGeminiUsage,
  setAllowedModels,
  setGeminiApiKey,
  setGeminiBaseUrl,
} from '../aigateway';
import { GEMINI_LIST_DATE, GEMINI_LIST_USD, getPricesConfig, getSyncState, setPricesConfig, syncAiModelPrices } from '../aiprices';
import { WorkspaceApiKeyRow, WorkspaceRow } from '../types';
import { randomToken, safeParse } from '../util';

const GW_BODY_LIMIT = 8 * 1024 * 1024; // contexto largo/multimodal supera 1 MB

function publicKey(k: WorkspaceApiKeyRow) {
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    provider: k.provider,
    status: k.status,
    allowed_models: safeParse<string[]>(k.allowed_models, []),
    budget_cents_month: k.budget_cents_month,
    spend_cents_cycle: k.spend_cents_cycle,
    rate_limit_rpm: k.rate_limit_rpm,
    last_used_at: k.last_used_at,
    expires_at: k.expires_at,
    created_at: k.created_at,
  };
}

/** Lee la clave del cliente de `x-goog-api-key` o `Authorization: Bearer`. */
function readProxyKey(req: FastifyRequest): string | null {
  const h = req.headers['x-goog-api-key'];
  if (typeof h === 'string' && h.trim()) return h.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

/**
 * Autenticación PROPIA del proxy (nunca `requireAuth`): valida la clave `skai_…`
 * contra `workspace_api_keys` en cada petición (sin caché → suspender surte efecto
 * al instante). Una clave que no empiece por `skai_` se rechaza (jamás toca el panel).
 */
function resolveProxyKey(req: FastifyRequest, reply: FastifyReply): { key: WorkspaceApiKeyRow; workspace: WorkspaceRow } | null {
  const raw = readProxyKey(req);
  if (!raw || !raw.startsWith(PROXY_KEY_PREFIX)) {
    reply.code(401).send({ error: { code: 401, message: 'Clave de API no válida.' } });
    return null;
  }
  const key = getWorkspaceApiKeyByHash(hashApiToken(raw));
  if (!key || key.status === 'revoked' || key.revoked_at) {
    reply.code(401).send({ error: { code: 401, message: 'Clave de API no válida o revocada.' } });
    return null;
  }
  if (key.status === 'suspended') {
    reply.code(403).send({ error: { code: 403, message: 'Clave suspendida (impago o corte manual). Regulariza el pago para reactivarla.' } });
    return null;
  }
  if (key.expires_at && key.expires_at < Date.now()) {
    reply.code(401).send({ error: { code: 401, message: 'Clave caducada.' } });
    return null;
  }
  const ws = getWorkspace(key.workspace_id);
  if (!ws || ws.status !== 'active') {
    reply.code(403).send({ error: { code: 403, message: 'Cuenta suspendida.' } });
    return null;
  }
  // El corte por impago se comprueba por CUENTA, no solo por clave: si no, basta
  // con emitir una clave nueva (nace 'active') para seguir consumiendo sin pagar.
  if (ws.ai_suspended) {
    reply.code(403).send({ error: { code: 403, message: 'Cuenta suspendida por impago. Regulariza el pago para reanudar el servicio.' } });
    return null;
  }
  touchWorkspaceApiKey(key.id, key.last_used_at);
  return { key, workspace: ws };
}

type ProxyCtx = { key: WorkspaceApiKeyRow; workspace: WorkspaceRow };

/**
 * Valida el modelo (allowlist) y el presupuesto de la clave, reanclando el
 * contador al ciclo actual. Devuelve la clave de Gemini del operador o `null`
 * (con el error ya enviado). Compartido por generateContent, streaming y OpenAI.
 */
function preflight(ctx: ProxyCtx, model: string, reply: FastifyReply): string | null {
  // Una allowlist ilegible se trata como vacía (= hereda la del operador), nunca como 500.
  const keyAllowed = safeParse<string[]>(ctx.key.allowed_models, []);
  if (!isModelAllowed(model, keyAllowed)) {
    reply.code(403).send({ error: { code: 403, message: `Modelo no permitido para esta clave: ${model}.` } });
    return null;
  }
  // Presupuesto mensual: reancla el contador al cambiar de ciclo y rechaza si se agotó.
  const cycleStart = currentCycleStartMs(ctx.workspace.billing_day);
  if (ctx.key.cycle_anchor !== cycleStart) {
    resetWorkspaceApiKeyCycle(ctx.key.id, cycleStart);
    ctx.key.spend_cents_cycle = 0;
    ctx.key.cycle_anchor = cycleStart;
  }
  if (ctx.key.budget_cents_month != null && ctx.key.spend_cents_cycle >= ctx.key.budget_cents_month) {
    reply.code(402).send({ error: { code: 402, message: 'Presupuesto mensual de la clave agotado.' } });
    return null;
  }
  const geminiKey = getGeminiApiKey();
  if (!geminiKey) {
    reply.code(502).send({ error: { code: 502, message: 'El gateway de IA no está configurado (falta la clave de Gemini del operador).' } });
    return null;
  }
  return geminiKey;
}

/**
 * Mide SIEMPRE que Google devuelva uso (también en respuestas bloqueadas o
 * parciales: Google cobra la entrada aunque no haya salida). Registra el consumo
 * y acumula el gasto tarifado en la clave (guardarraíl del presupuesto).
 */
function billUsage(ctx: ProxyCtx, model: string, usageMetadata: any, responseId: string | null): void {
  if (!usageMetadata) return;
  const requestId = responseId || randomToken(12);
  const t = recordGeminiUsage(ctx.workspace.id, model, usageMetadata, requestId);
  const whole = accrueSpendCents(ctx.key.id, estimateBudgetCostCents(ctx.workspace.id, t));
  if (whole > 0) incrementWorkspaceApiKeySpend(ctx.key.id, whole);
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
 * Corte de la petición al proveedor atado a la respuesta al cliente.
 *
 * Sin él, cuando el navegador o el SDK se iban a mitad de un stream, Skyway
 * seguía leyendo el flujo de Gemini hasta el final (hasta 5 min) y facturando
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
 * Reenvía un cuerpo SSE de `upstream` al cliente byte a byte y, en paralelo, parsea
 * las líneas `data:` para quedarse con el ÚLTIMO uso (Google/OpenAI lo emiten al
 * final). Al cerrar el flujo, `onUsage` recibe ese uso y su id para facturar.
 * Respeta la contrapresión del cliente (no pide más al proveedor mientras el
 * socket no drene) y se detiene en cuanto `signal` aborta (cliente cerrado o
 * tope vencido). Debe llamarse solo cuando `upstream.ok` y hay cuerpo; toma
 * control de la respuesta.
 */
async function pipeSse(
  upstream: Response,
  reply: FastifyReply,
  signal: AbortSignal,
  onUsage: (usage: any, id: string | null) => void,
  pick: (obj: any) => { usage?: any; id?: string },
): Promise<void> {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // desactiva el buffering de proxies intermedios (nginx)
  });
  const reader = upstream.body!.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let lastUsage: any = null;
  let id: string | null = null;
  try {
    for (;;) {
      if (signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      const drained = raw.write(Buffer.from(value)); // passthrough exacto (bytes) al cliente
      // `write` devuelve false cuando el cliente no da abasto: se espera al
      // 'drain' antes de pedir más al proveedor, en vez de acumularlo todo en
      // memoria. Si mientras tanto el cliente se va o vence el tope, `signal`
      // corta la espera (un socket destruido no emite 'drain' jamás).
      if (!drained) await once(raw, 'drain', { signal });
      pending += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, nl).trim();
        pending = pending.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const picked = pick(JSON.parse(payload));
          if (picked.usage) lastUsage = picked.usage;
          if (picked.id) id = picked.id;
        } catch {
          /* fragmento aún incompleto: se ignora, la línea completa llega después */
        }
      }
    }
  } catch {
    /* corte del upstream, del cliente o del tope (`signal`): cerramos con lo que haya */
  } finally {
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
  // Se factura el último uso recibido. Si el flujo se cortó antes del final es
  // el de lo que de verdad se reenvió: Google lo emite acumulado en cada trozo;
  // la API compatible con OpenAI solo en el último, y entonces no hay nada que
  // medir. La respuesta ya está cerrada: un fallo al medir no debe propagarse
  // (sería un error sin salida posible). Se registra en la medición idempotente,
  // reintentable.
  try {
    onUsage(lastUsage, id);
  } catch {
    /* la medición es best-effort tras cerrar el flujo */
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
      // Límite de ritmo por clave (token-bucket), antes de bufferizar el cuerpo.
      if (!allowRate(ctx.key.id, ctx.key.rate_limit_rpm)) {
        return reply.code(429).send({ error: { code: 429, message: 'Límite de peticiones por minuto de la clave superado.' } });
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
      const model = rest.slice(0, colon);
      const action = rest.slice(colon + 1);
      if (action !== 'generateContent' && action !== 'streamGenerateContent') {
        return reply.code(501).send({ error: { code: 501, message: `Acción no soportada: ${action}.` } });
      }
      const geminiKey = preflight(ctx, model, reply);
      if (!geminiKey) return reply;

      // Streaming: SSE de Google (?alt=sse) reenviado tal cual, midiendo al cerrar.
      if (action === 'streamGenerateContent') {
        const url = `${getGeminiBaseUrl()}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
        const link = abortWithClient(reply, 300_000);
        try {
          let upstream: Response;
          try {
            upstream = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
              body: JSON.stringify(req.body ?? {}),
              signal: link.signal,
            });
          } catch (err: any) {
            return reply.code(502).send({ error: { code: 502, message: `No se pudo contactar con Gemini: ${err?.message || 'error de red'}` } });
          }
          // Error antes del stream: Google responde JSON (no SSE); se reenvía tal cual.
          if (!upstream.ok || !upstream.body) {
            const data = await upstream.json().catch(() => ({}));
            return reply.code(upstream.status).send(data);
          }
          await pipeSse(
            upstream,
            reply,
            link.signal,
            (usage, id) => billUsage(ctx, model, usage, id),
            (obj) => ({ usage: obj.usageMetadata, id: obj.responseId }),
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
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
          body: JSON.stringify(req.body ?? {}),
          signal: AbortSignal.timeout(120_000),
        });
        data = await res.json().catch(() => ({}));
      } catch (err: any) {
        return reply.code(502).send({ error: { code: 502, message: `No se pudo contactar con Gemini: ${err?.message || 'error de red'}` } });
      }
      billUsage(ctx, model, data?.usageMetadata, (data?.responseId as string) || null);
      // No se reenvía ninguna cabecera de Google (evita filtrar credenciales/estado).
      return reply.code(res.status).send(data);
    });

    // Compatible con la API de OpenAI (chat/completions): permite reutilizar SDKs de
    // OpenAI apuntando el baseURL al gateway. El modelo viaja en el cuerpo.
    proxy.post('/gw/v1beta/openai/chat/completions', { bodyLimit: GW_BODY_LIMIT }, async (req, reply) => {
      const ctx = (req as any).proxyCtx as ProxyCtx;
      const body = (req.body ?? {}) as any;
      const model = String(body.model || '').replace(/^models\//, '').trim();
      if (!model) return reply.code(400).send({ error: { code: 400, message: 'Falta el modelo en la petición.' } });
      const geminiKey = preflight(ctx, model, reply);
      if (!geminiKey) return reply;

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
          upstream = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${geminiKey}` },
            body: JSON.stringify(outBody),
            signal,
          });
        } catch (err: any) {
          return reply.code(502).send({ error: { code: 502, message: `No se pudo contactar con Gemini: ${err?.message || 'error de red'}` } });
        }

        if (!stream) {
          // Cuerpo del proveedor sin tipar: `Response.json()` de Node devuelve `unknown`.
          const data: any = await upstream.json().catch(() => ({}));
          billUsage(ctx, model, usageMetadataFromOpenAI(data?.usage), (data?.id as string) || null);
          return reply.code(upstream.status).send(data);
        }
        if (!upstream.ok || !upstream.body) {
          const data = await upstream.json().catch(() => ({}));
          return reply.code(upstream.status).send(data);
        }
        await pipeSse(
          upstream,
          reply,
          signal,
          (usage, id) => billUsage(ctx, model, usageMetadataFromOpenAI(usage), id),
          (obj) => ({ usage: obj.usage, id: obj.id }),
        );
        return reply;
      } finally {
        link?.release();
      }
    });

    // Lista de modelos que esta clave puede usar (allowlist del operador ∩ de la clave).
    proxy.get('/gw/v1beta/models', async (req) => {
      const ctx = (req as any).proxyCtx as ProxyCtx;
      const keyAllowed = safeParse<string[]>(ctx.key.allowed_models, []);
      const models = getAllowedModels().filter((m) => keyAllowed.length === 0 || keyAllowed.includes(m));
      return { models: models.map((name) => ({ name: `models/${name}` })) };
    });
  });

  // ---- Gestión de claves y configuración del gateway (requireAuth) ----
  app.register(async (mgmt) => {
    mgmt.addHook('preHandler', requireAuth);

    mgmt.get('/api/workspaces/:id/keys', async (req, reply) => {
      const { id } = req.params as { id: string };
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'Workspace no encontrado' });
      if (!assertWorkspaceAccess(req, reply, id)) return reply;
      return { keys: listWorkspaceApiKeys(id).map(publicKey), geminiConfigured: !!getGeminiApiKey() };
    });

    // Crear exige sesión de navegador: una clave robada no puede emitir más claves.
    mgmt.post('/api/workspaces/:id/keys', { preHandler: requireSession }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'Workspace no encontrado' });
      if (!assertWorkspaceAccess(req, reply, id)) return reply;
      // Defensa en profundidad del corte por impago: no se emiten claves nuevas
      // mientras la cuenta esté suspendida (el proxy también lo comprueba).
      if (ws.ai_suspended) {
        return reply.code(409).send({ error: 'La cuenta está suspendida por impago: no se pueden emitir claves nuevas hasta regularizar el pago.' });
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
      const secret = `${PROXY_KEY_PREFIX}${randomToken(24)}`;
      const row = createWorkspaceApiKey({
        workspace_id: id,
        name: body.name,
        key_hash: hashApiToken(secret),
        prefix: secret.slice(0, PROXY_KEY_PREFIX.length + 8),
        allowed_models: JSON.stringify(body.allowedModels ?? []),
        budget_cents_month: body.budgetCentsMonth ?? null,
        rate_limit_rpm: body.rateLimitRpm ?? null,
        expires_at: body.expiresDays ? Date.now() + body.expiresDays * 24 * 3600 * 1000 : null,
        created_by: currentUser(req)?.id ?? null,
      });
      audit(req, 'ws_api_key_created', { type: 'workspace', id, detail: body.name });
      reply.code(201);
      // El secreto solo viaja aquí; se guarda hasheado.
      return { key: secret, apiKey: publicKey(row) };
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
      const fields: Record<string, unknown> = {};
      if (body.name !== undefined) fields.name = body.name;
      if (body.allowedModels !== undefined) fields.allowed_models = JSON.stringify(body.allowedModels);
      if (body.budgetCentsMonth !== undefined) fields.budget_cents_month = body.budgetCentsMonth;
      if (body.rateLimitRpm !== undefined) fields.rate_limit_rpm = body.rateLimitRpm;
      if (body.expiresDays !== undefined) fields.expires_at = body.expiresDays ? Date.now() + body.expiresDays * 24 * 3600 * 1000 : null;
      updateWorkspaceApiKey(keyId, fields);
      audit(req, 'ws_api_key_updated', { type: 'workspace', id });
      return { apiKey: publicKey(getWorkspaceApiKey(keyId)!) };
    });

    // Corte / reactivación manual (operador).
    const setStatus = (status: 'active' | 'suspended') => async (req: FastifyRequest, reply: FastifyReply) => {
      const { id, keyId } = req.params as { id: string; keyId: string };
      const key = getWorkspaceApiKey(keyId);
      if (!key || key.workspace_id !== id) return reply.code(404).send({ error: 'Clave no encontrada' });
      if (key.status === 'revoked') return reply.code(409).send({ error: 'La clave está revocada.' });
      // El actor se reescribe SIEMPRE: un corte manual queda marcado como tal (y no
      // revive al pagar), y un desbloqueo manual limpia la marca de morosidad para
      // que un bloqueo posterior no herede el 'dunning' de hace meses.
      updateWorkspaceApiKey(keyId, { status, suspended_by: status === 'active' ? null : 'manual' });
      audit(req, status === 'suspended' ? 'ws_api_key_block' : 'ws_api_key_unblock', { type: 'workspace', id });
      return { apiKey: publicKey(getWorkspaceApiKey(keyId)!) };
    };
    mgmt.post('/api/workspaces/:id/keys/:keyId/block', { preHandler: requireAdmin }, setStatus('suspended'));
    mgmt.post('/api/workspaces/:id/keys/:keyId/unblock', { preHandler: requireAdmin }, setStatus('active'));

    mgmt.delete('/api/workspaces/:id/keys/:keyId', async (req, reply) => {
      const { id, keyId } = req.params as { id: string; keyId: string };
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'Workspace no encontrado' });
      if (!assertWorkspaceAccess(req, reply, id)) return reply;
      const key = getWorkspaceApiKey(keyId);
      if (!key || key.workspace_id !== id) return reply.code(404).send({ error: 'Clave no encontrada' });
      updateWorkspaceApiKey(keyId, { status: 'revoked', revoked_at: Date.now() });
      audit(req, 'ws_api_key_revoked', { type: 'workspace', id });
      return { ok: true };
    });

    // Configuración del gateway (clave de Gemini del operador, host y modelos permitidos).
    // La explicación de fallos con IA usa la misma clave del operador.
    const configActual = () => ({
      hasGeminiKey: !!getGeminiApiKey(),
      baseUrl: getGeminiBaseUrl(),
      allowedModels: getAllowedModels(),
      explainEnabled: explicacionActivada(),
      explainModel: getModeloExplicacion(),
    });

    mgmt.get('/api/ai/gateway/config', { preHandler: requireAdmin }, async () => configActual());

    mgmt.put('/api/ai/gateway/config', { preHandler: requireAdmin }, async (req) => {
      const body = z
        .object({
          geminiApiKey: z.string().trim().optional(),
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
        })
        .parse(req.body ?? {});
      if (body.geminiApiKey !== undefined) setGeminiApiKey(body.geminiApiKey || null);
      if (body.baseUrl !== undefined) setGeminiBaseUrl(body.baseUrl || null);
      if (body.allowedModels !== undefined) setAllowedModels(body.allowedModels);
      if (body.explainEnabled !== undefined) setExplicacionActivada(body.explainEnabled);
      if (body.explainModel !== undefined) setModeloExplicacion(body.explainModel || null);
      audit(req, 'ai_gateway_config_updated', { type: 'system', id: 'ai-gateway' });
      return configActual();
    });

    // Coste del operador por modelo y margen frente al PVP del catálogo (informativo).
    // El coste se maneja en la UI como céntimos por millón de tokens (p. ej. 30 = 0,30 €/M);
    // se persiste en micro-céntimos por Mtok (×1e6) para no perder decimales.
    mgmt.get('/api/ai/gateway/prices', { preHandler: requireAdmin }, async () => {
      const toc = (micros: number) => Math.round((micros / 1e6) * 10000) / 10000; // micro-cent/Mtok → cent/Mtok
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
        })),
        // Referencia de venta (céntimos por millón de tokens) tomada del catálogo activo.
        sell_cents_mtok: sell,
        // Autoactualización con la tarifa de Google: ajustes y resultado del último pase.
        sync: { ...cfg, lastAt: state.lastAt, last: state.last, catalogDate: GEMINI_LIST_DATE },
        // Tarifa de lista de Google (USD/Mtok) conocida, para comparar con el coste real.
        list_usd: GEMINI_LIST_USD,
      };
    });

    // Refresco de la tarifa bajo demanda («Actualizar ahora»). Sale a internet, así
    // que exige sesión de navegador además de admin (no se dispara con un token).
    mgmt.post('/api/ai/gateway/prices/sync', { preHandler: [requireAdmin, requireSession] }, async (req) => {
      const result = await syncAiModelPrices('manual');
      audit(req, 'ai_prices_sync', { type: 'system', id: 'ai-gateway', detail: result.ok ? `fuente ${result.source}` : result.error ?? 'error' });
      return result;
    });

    // Ajustes de la autoactualización (periodicidad fija: una vez al día).
    mgmt.put('/api/ai/gateway/prices/config', { preHandler: requireAdmin }, async (req) => {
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
      setPricesConfig(body);
      audit(req, 'ai_prices_config_updated', { type: 'system', id: 'ai-gateway' });
      return { sync: getPricesConfig() };
    });

    mgmt.put('/api/ai/gateway/prices/:model', { preHandler: requireAdmin }, async (req, reply) => {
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
      const untouched = !!prev && prev.source === 'auto' && near(prev.cost_micros_in, cost.in) && near(prev.cost_micros_cache, cost.cache) && near(prev.cost_micros_out, cost.out);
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
      audit(req, 'ai_model_price_set', { type: 'system', id: 'ai-gateway', detail: m });
      return { ok: true };
    });

    mgmt.delete('/api/ai/gateway/prices/:model', { preHandler: requireAdmin }, async (req, reply) => {
      const { model } = req.params as { model: string };
      deleteModelPrice(String(model || '').trim());
      audit(req, 'ai_model_price_deleted', { type: 'system', id: 'ai-gateway', detail: String(model) });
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
