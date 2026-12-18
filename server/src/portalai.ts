/**
 * Consumo de IA de una cuenta para el Área de clientes (`PortalOverview.ai`).
 *
 * Único punto de conexión del portal con el consumo de IA. El desglose por
 * modelo sale de `aiUsageSummary` (`ai_usage_hourly`), y de él solo viaja el
 * precio de VENTA: el coste del proveedor y el margen son del operador y el
 * cliente no los ve nunca. Las claves llevan su gasto del ciclo.
 */
import { currentCycleStartMs } from './aigateway';
import { aiUsageSummary } from './aiusage';
import { getBillingProfile } from './company';
import { getWorkspace, listWorkspaceApiKeys } from './db';

export interface PortalAi {
  cycleStart: number;
  cycleEnd: number;
  currency: string;
  /** Importe estimado del consumo del ciclo en curso (céntimos). */
  totalCents: number;
  byModel: {
    provider: 'gemini' | 'anthropic';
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
    spendCentsCycle: number;
    lastUsedAt: number | null;
  }[];
}

/** Fin del ciclo que empieza en `start` (siguiente corte en el mismo día del mes). */
function cycleEndFrom(start: number, billingDay: number): number {
  const d = new Date(start);
  return new Date(d.getFullYear(), d.getMonth() + 1, billingDay).getTime();
}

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
      budgetCentsMonth: k.budget_cents_month,
      // El contador es del ciclo en el que se reancló por última vez: si es de
      // uno anterior, en este todavía no ha gastado nada.
      spendCentsCycle: k.cycle_anchor === cycleStart ? k.spend_cents_cycle : 0,
      lastUsedAt: k.last_used_at,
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
