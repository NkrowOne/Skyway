/**
 * Lectura del consumo de IA por modelo para los paneles (contrato §4). Sale de
 * `ai_usage_hourly`, que tiene una fila por cuenta, hora, proveedor, modelo,
 * clave, vía de cobro y moneda; aquí se agrega por modelo y, en la vista global,
 * también por cuenta. Los importes se guardan en micro-céntimos y se redondean
 * a céntimos una sola vez, al final de cada agregado.
 */
import { aiUsageAggregate, getPlan, getWorkspace, listWorkspaces } from './db';
import { getBillingProfile } from './company';

export interface AiUsageByModel {
  provider: 'gemini' | 'anthropic';
  model: string;
  requests: number;
  tokensIn: number;
  tokensCached: number;
  tokensCacheWrite: number;
  tokensOut: number;
  costCents: number;
  saleCents: number;
  billing: 'catalog' | 'cost_plus';
}

export interface AiUsageSummary {
  from: number;
  to: number;
  currency: string;
  totals: { requests: number; costCents: number; saleCents: number };
  byModel: AiUsageByModel[];
  byWorkspace?: { workspaceId: string; name: string; requests: number; costCents: number; saleCents: number }[];
}

const HOUR_MS = 3_600_000;
const cents = (micros: number) => Math.round(micros / 1e6);

/**
 * Consumo de IA de una cuenta (o de todas, con `null`) en `[fromMs, toMs)`.
 * La hora en curso cuenta entera: el cubo horario no se puede partir.
 */
export function aiUsageSummary(workspaceId: string | null, fromMs: number, toMs: number): AiUsageSummary {
  const rows = aiUsageAggregate(workspaceId, Math.floor(fromMs / HOUR_MS), Math.ceil(toMs / HOUR_MS));
  const ws = workspaceId ? getWorkspace(workspaceId) : undefined;
  const plan = ws?.plan_id ? getPlan(ws.plan_id) : undefined;
  const currency = plan?.currency ?? getBillingProfile().currency;

  const models = new Map<string, AiUsageByModel & { costMicros: number; saleMicros: number }>();
  const accounts = new Map<string, { requests: number; costMicros: number; saleMicros: number }>();
  let requests = 0;
  let costMicros = 0;
  let saleMicros = 0;
  for (const r of rows) {
    const k = `${r.provider}\u0000${r.model}\u0000${r.billing}`;
    const m =
      models.get(k) ??
      {
        provider: r.provider === 'anthropic' ? 'anthropic' : 'gemini',
        model: r.model,
        requests: 0,
        tokensIn: 0,
        tokensCached: 0,
        tokensCacheWrite: 0,
        tokensOut: 0,
        costCents: 0,
        saleCents: 0,
        billing: r.billing === 'cost_plus' ? 'cost_plus' : 'catalog',
        costMicros: 0,
        saleMicros: 0,
      };
    m.requests += r.requests;
    m.tokensIn += r.tokens_in;
    m.tokensCached += r.tokens_cache_read;
    m.tokensCacheWrite += r.tokens_cache_write;
    m.tokensOut += r.tokens_out;
    m.costMicros += r.cost_micros;
    m.saleMicros += r.sale_micros;
    models.set(k, m);
    const a = accounts.get(r.workspace_id) ?? { requests: 0, costMicros: 0, saleMicros: 0 };
    a.requests += r.requests;
    a.costMicros += r.cost_micros;
    a.saleMicros += r.sale_micros;
    accounts.set(r.workspace_id, a);
    requests += r.requests;
    costMicros += r.cost_micros;
    saleMicros += r.sale_micros;
  }

  const byModel = [...models.values()]
    .map(({ costMicros: c, saleMicros: s, ...m }) => ({ ...m, costCents: cents(c), saleCents: cents(s) }))
    .sort((a, b) => b.saleCents - a.saleCents || a.model.localeCompare(b.model));
  const summary: AiUsageSummary = {
    from: fromMs,
    to: toMs,
    currency,
    totals: { requests, costCents: cents(costMicros), saleCents: cents(saleMicros) },
    byModel,
  };
  if (!workspaceId) {
    const names = new Map(listWorkspaces().map((w) => [w.id, w.name]));
    summary.byWorkspace = [...accounts.entries()]
      .map(([id, a]) => ({ workspaceId: id, name: names.get(id) ?? id, requests: a.requests, costCents: cents(a.costMicros), saleCents: cents(a.saleMicros) }))
      .sort((a, b) => b.saleCents - a.saleCents || a.name.localeCompare(b.name));
  }
  return summary;
}

/**
 * Venta de IA cobrada por modelo (`cost_plus`) de una cuenta en un rango de
 * horas, agrupada por modelo y moneda. Es lo que se convierte en líneas de la
 * factura del ciclo; el rango es el mismo que el de los medidores.
 */
export function aiCostPlusLines(workspaceId: string, fromHour: number, toHour: number): { model: string; currency: string; requests: number; sale_micros: number }[] {
  const out = new Map<string, { model: string; currency: string; requests: number; sale_micros: number }>();
  for (const r of aiUsageAggregate(workspaceId, fromHour, toHour)) {
    if (r.billing !== 'cost_plus') continue;
    const k = `${r.model}\u0000${r.currency}`;
    const e = out.get(k) ?? { model: r.model, currency: r.currency, requests: 0, sale_micros: 0 };
    e.requests += r.requests;
    e.sale_micros += r.sale_micros;
    out.set(k, e);
  }
  return [...out.values()].sort((a, b) => a.model.localeCompare(b.model));
}
