/**
 * Consumo de IA de una cuenta para el Área de clientes (`PortalOverview.ai`).
 *
 * Único punto de conexión del portal con el consumo de IA: hoy sale de las
 * claves `skai_` de la cuenta y su gasto del ciclo (lo que ya existe); el
 * desglose por modelo (`byModel`) va vacío hasta que haya dato por modelo, y
 * entonces esta función se reconecta a `aiUsageSummary` sin tocar el portal.
 */
import { currentCycleStartMs } from './aigateway';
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

/** null si la cuenta no tiene claves de IA (ni vivas ni con gasto en el ciclo). */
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
  if (keys.length === 0) return null;
  return {
    cycleStart,
    cycleEnd: cycleEndFrom(cycleStart, ws.billing_day),
    currency: getBillingProfile().currency || 'EUR',
    totalCents: keys.reduce((s, k) => s + k.spendCentsCycle, 0),
    byModel: [],
    keys,
  };
}
