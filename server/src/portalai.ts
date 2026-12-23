/**
 * Consumo de IA de una cuenta para el Área de clientes (`PortalOverview.ai`).
 *
 * Único punto de conexión del portal con el consumo de IA. El desglose por
 * modelo sale de `aiUsageSummary` (`ai_usage_hourly`), y de él solo viaja el
 * precio de VENTA: el coste del proveedor y el margen son del operador y el
 * cliente no los ve nunca. Las claves llevan su gasto del ciclo.
 */
import { hashApiToken } from './auth';
import { PROXY_KEY_PREFIX, accountBudgetCents, currentCycleStartMs, getAiAccountDefaults, getProviderApiKey } from './aigateway';
import type { AiProvider } from './aigateway';
import { aiUsageBreakdown, aiUsageSummary } from './aiusage';
import { getBillingProfile } from './company';
import { countLiveWorkspaceApiKeys, createWorkspaceApiKey, getWorkspace, listWorkspaceApiKeys } from './db';
import { skywayPublicUrl } from './sso';
import { corteDeCuenta } from './cortado';
import { WorkspaceApiKeyRow, WorkspaceRow } from './types';
import { randomToken } from './util';

export interface PortalAi {
  cycleStart: number;
  cycleEnd: number;
  currency: string;
  /** Importe estimado del consumo del ciclo en curso (céntimos). */
  totalCents: number;
  byModel: {
    provider: AiProvider;
    model: string;
    requests: number;
    tokensIn: number;
    tokensCached: number;
    tokensOut: number;
    cents: number;
  }[];
  keys: {
    id: string;
    name: string;
    prefix: string;
    status: 'active' | 'suspended' | 'revoked';
    budgetCentsMonth: number | null;
    /** Su consumo va incluido en el servicio: no se factura y no suma en `totalCents`. */
    included: boolean;
    spendCentsCycle: number;
    lastUsedAt: number | null;
    createdAt: number;
    expiresAt: number | null;
  }[];
}

/**
 * Raíces del gateway que esperan los SDK, por la URL pública del panel (null si
 * no se conoce o falta la clave del proveedor). Gemini añade `/v1beta/…`;
 * Anthropic, `/v1/messages`; un SDK de OpenAI, `/chat/completions` o
 * `/responses`. La raíz de OpenAI sirve los modelos de OpenAI y, por Chat
 * Completions, también los de Gemini: por eso existe con la clave de cualquiera
 * de los dos.
 */
export function aiEndpoints(): { gemini: string | null; openai: string | null; anthropic: string | null } {
  const base = skywayPublicUrl();
  const con = (p: AiProvider) => !!base && !!getProviderApiKey(p);
  return {
    gemini: con('gemini') ? `${base}/gw` : null,
    openai: con('openai') || con('gemini') ? `${base}/gw/openai/v1` : null,
    anthropic: con('anthropic') ? `${base}/gw/anthropic` : null,
  };
}

/** Fin del ciclo que empieza en `start` (siguiente corte en el mismo día del mes). */
export function cycleEndFrom(start: number, billingDay: number): number {
  const d = new Date(start);
  return new Date(d.getFullYear(), d.getMonth() + 1, billingDay).getTime();
}

/**
 * Lo que la clave lleva gastado en el ciclo, como lo pagará el cliente: nada si va
 * incluida en el servicio. El contador es del ciclo en el que se reancló por última
 * vez: si es de uno anterior, en este todavía no ha gastado nada.
 */
const gastoFacturable = (k: WorkspaceApiKeyRow, cycleStart: number): number => (!k.incluida && k.cycle_anchor === cycleStart ? k.spend_cents_cycle : 0);

/** El presupuesto de una clave incluida lo pone y lo paga el operador: al cliente no se le enseña. */
const presupuestoDelCliente = (k: WorkspaceApiKeyRow): number | null => (k.incluida ? null : k.budget_cents_month);

/** null si la cuenta no tiene claves de IA (ni vivas ni con gasto) ni consumo en el ciclo. */
export function portalAiSummary(workspaceId: string): PortalAi | null {
  const ws = getWorkspace(workspaceId);
  if (!ws) return null;
  const cycleStart = currentCycleStartMs(ws.billing_day);
  const keys = listWorkspaceApiKeys(workspaceId)
    .map((k) => ({
      id: k.id,
      name: k.name,
      prefix: k.prefix,
      status: k.status,
      budgetCentsMonth: presupuestoDelCliente(k),
      included: !!k.incluida,
      spendCentsCycle: gastoFacturable(k, cycleStart),
      lastUsedAt: k.last_used_at,
      createdAt: k.created_at,
      expiresAt: k.expires_at,
    }))
    // Las revocadas solo cuentan si gastaron en este ciclo (se facturan igual).
    .filter((k) => k.status !== 'revoked' || k.spendCentsCycle > 0);

  // Un mismo modelo puede tener filas por las dos vías de cobro: para el
  // cliente es un solo renglón, con su importe de venta.
  const uso = aiUsageSummary(workspaceId, cycleStart, Date.now());
  const porModelo = new Map<string, PortalAi['byModel'][number]>();
  for (const m of uso.byModel) {
    const clave = `${m.provider}\u0000${m.model}`;
    const fila = porModelo.get(clave) ?? { provider: m.provider, model: m.model, requests: 0, tokensIn: 0, tokensCached: 0, tokensOut: 0, cents: 0 };
    fila.requests += m.requests;
    fila.tokensIn += m.tokensIn + m.tokensCacheWrite;
    fila.tokensCached += m.tokensCached;
    fila.tokensOut += m.tokensOut;
    fila.cents += m.saleCents;
    porModelo.set(clave, fila);
  }
  const byModel = [...porModelo.values()].sort((a, b) => b.cents - a.cents || b.requests - a.requests);

  if (keys.length === 0 && byModel.length === 0) return null;
  return {
    cycleStart,
    cycleEnd: cycleEndFrom(cycleStart, ws.billing_day),
    currency: uso.currency || getBillingProfile().currency || 'EUR',
    // Con desglose, el total es su suma (lo mismo que verá en la factura); sin
    // él (consumo anterior al desglose), el gasto acumulado de las claves.
    totalCents: byModel.length ? byModel.reduce((s, m) => s + m.cents, 0) : keys.reduce((s, k) => s + k.spendCentsCycle, 0),
    byModel,
    keys,
  };
}

// ---------- IA en el Área de clientes (gestión) ----------

export type PortalAiBlock = 'not_enabled' | 'suspended' | 'limit' | 'disabled';

/** Por qué la cuenta no puede crear una clave ahora (o null si puede). Mismo orden que los errores del alta. */
export function aiKeyBlock(ws: WorkspaceRow, selfService: boolean): PortalAiBlock | null {
  if (!selfService || corteDeCuenta(ws.id) === 'contrato') return 'disabled';
  if (!ws.ai_enabled) return 'not_enabled';
  if (ws.ai_suspended) return 'suspended';
  if (countLiveWorkspaceApiKeys(ws.id) >= getAiAccountDefaults().maxKeys) return 'limit';
  return null;
}

/**
 * Detalle de IA de la cuenta para el Área de clientes: estado, claves, consumo
 * del ciclo por modelo, por clave y por día, y las URL de la pasarela. Solo el
 * precio de venta; `byKey` y `byDay` suman exactamente `spendCentsCycle`.
 */
export function portalAiDetail(ws: WorkspaceRow, selfService: boolean) {
  const resumen = portalAiSummary(ws.id);
  const cycleStart = currentCycleStartMs(ws.billing_day);
  const spendCentsCycle = resumen?.totalCents ?? 0;
  const { byKey, byDay } = aiUsageBreakdown(ws.id, cycleStart, Date.now(), { costCents: 0, saleCents: spendCentsCycle });
  const block = aiKeyBlock(ws, selfService);
  return {
    enabled: !!ws.ai_enabled,
    selfService,
    canCreate: block === null,
    ...(block ? { reason: block } : {}),
    maxKeys: getAiAccountDefaults().maxKeys,
    liveKeys: countLiveWorkspaceApiKeys(ws.id),
    budgetCentsMonth: accountBudgetCents(ws),
    spendCentsCycle,
    cycleStart,
    cycleEnd: resumen?.cycleEnd ?? cycleEndFrom(cycleStart, ws.billing_day),
    currency: resumen?.currency ?? (getBillingProfile().currency || 'EUR'),
    // Raíces que esperan los SDK (las mismas que reciben los servicios de un proyecto).
    endpoints: aiEndpoints(),
    keys: resumen?.keys ?? [],
    byModel: resumen?.byModel ?? [],
    byKey: byKey.map((k) => ({ keyId: k.keyId, name: k.name, requests: k.requests, cents: k.saleCents })),
    byDay: byDay.map((d) => ({ day: d.day, requests: d.requests, cents: d.saleCents })),
  };
}

/**
 * ¿Hay ya una clave sin revocar con ese nombre? El Área de clientes no lleva
 * JavaScript: una doble pulsación o una respuesta que se pierde repiten el alta,
 * y la primera clave quedaría viva sin que nadie hubiera visto su secreto.
 */
export function tieneClaveConNombre(workspaceId: string, name: string): boolean {
  const igual = (n: string) => n.trim().toLocaleLowerCase('es');
  return listWorkspaceApiKeys(workspaceId).some((k) => igual(k.name) === igual(name));
}

/**
 * Alta de una clave de IA con las reglas de un propietario en el panel: solo
 * el nombre; presupuesto y ritmo, los de por defecto de las cuentas; todos los
 * modelos permitidos. El secreto se devuelve aquí y no se guarda (solo su hash).
 * Quien llama ya ha comprobado `aiKeyBlock` sin `await` de por medio.
 */
export function createPortalAiKey(ws: WorkspaceRow, name: string, createdBy: string | null): { secret: string; row: WorkspaceApiKeyRow } {
  const defaults = getAiAccountDefaults();
  const secret = `${PROXY_KEY_PREFIX}${randomToken(24)}`;
  const row = createWorkspaceApiKey({
    workspace_id: ws.id,
    name,
    key_hash: hashApiToken(secret),
    prefix: secret.slice(0, PROXY_KEY_PREFIX.length + 8),
    allowed_models: '[]',
    budget_cents_month: defaults.keyBudgetCents,
    rate_limit_rpm: defaults.keyRateRpm,
    expires_at: null,
    created_by: createdBy,
  });
  return { secret, row };
}

/** Vista de una clave para el Área de clientes (sin hash ni datos internos). */
export function portalAiKeyView(k: WorkspaceApiKeyRow, cycleStart: number) {
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    status: k.status,
    budgetCentsMonth: presupuestoDelCliente(k),
    included: !!k.incluida,
    spendCentsCycle: gastoFacturable(k, cycleStart),
    lastUsedAt: k.last_used_at,
    createdAt: k.created_at,
    expiresAt: k.expires_at,
  };
}
