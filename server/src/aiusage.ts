/**
 * Lectura del consumo de IA por modelo para los paneles (contrato §4). Sale de
 * `ai_usage_hourly`, que tiene una fila por cuenta, hora, proveedor, modelo,
 * clave, vía de cobro y moneda; aquí se agrega por modelo y, en la vista global,
 * también por cuenta. Los importes se guardan en micro-céntimos y se redondean
 * a céntimos una sola vez, al final de cada agregado.
 */
import { aiUsageAggregate, aiUsageByHourAndKey, getPlan, getWorkspace, listWorkspaceApiKeys, listWorkspaces } from './db';
import { asAiProvider } from './aiproviders';
import type { AiProvider } from './aiproviders';
import type { CobroIa } from './db';
import { getBillingProfile } from './company';

export interface AiUsageByModel {
  provider: AiProvider;
  model: string;
  requests: number;
  tokensIn: number;
  tokensCached: number;
  tokensCacheWrite: number;
  tokensOut: number;
  costCents: number;
  saleCents: number;
  /** `included`: medido y con coste, pero sin venta (va en el servicio contratado). */
  billing: CobroIa;
}

export interface AiUsageSummary {
  from: number;
  to: number;
  currency: string;
  totals: { requests: number; costCents: number; saleCents: number };
  byModel: AiUsageByModel[];
  byWorkspace?: { workspaceId: string; name: string; requests: number; costCents: number; saleCents: number }[];
}

/** «Cuenta» con la que se mide la IA que usa la propia empresa (`iainterna.ts`): no es un workspace y nunca se factura. */
export const CUENTA_USO_INTERNO = 'interno';
/** Con qué clave se apunta el uso interno hecho con la clave de los clientes: ese gasto cuenta también en el tope total (`topeia.ts`). */
export const CLAVE_DE_CLIENTES = 'clientes';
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
        provider: asAiProvider(r.provider),
        model: r.model,
        requests: 0,
        tokensIn: 0,
        tokensCached: 0,
        tokensCacheWrite: 0,
        tokensOut: 0,
        costCents: 0,
        saleCents: 0,
        billing: r.billing,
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
    names.set(CUENTA_USO_INTERNO, 'Uso interno');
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

/**
 * Reparte un total en céntimos entre partidas medidas en micro-céntimos
 * (método del resto mayor): cada partida se redondea hacia abajo y los
 * céntimos que faltan (o sobran) van a las de mayor resto. Así la suma de las
 * filas es EXACTAMENTE el total que se enseña, sin el céntimo de diferencia
 * que deja redondear cada fila por separado.
 */
export function repartirCentimos(micros: number[], totalCents: number): number[] {
  const base = micros.map((m) => Math.floor(Math.max(0, m) / 1e6));
  let falta = totalCents - base.reduce((s, c) => s + c, 0);
  if (micros.length === 0) return base;
  const orden = micros
    .map((m, i) => ({ i, resto: Math.max(0, m) / 1e6 - base[i] }))
    .sort((a, b) => (falta >= 0 ? b.resto - a.resto : a.resto - b.resto) || a.i - b.i);
  for (let k = 0; falta !== 0 && k < orden.length * 4; k++) {
    const { i } = orden[k % orden.length];
    if (falta > 0) {
      base[i] += 1;
      falta -= 1;
    } else if (base[i] > 0) {
      base[i] -= 1;
      falta += 1;
    }
  }
  return base;
}

export interface AiUsageBreakdown {
  byKey: { keyId: string; name: string; requests: number; costCents: number; saleCents: number }[];
  byDay: { day: string; requests: number; costCents: number; saleCents: number }[];
}

/** Día natural (hora local del servidor, como los ciclos) de una hora de `ai_usage_hourly`. */
function diaDe(hour: number): string {
  const d = new Date(hour * HOUR_MS);
  const dd = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${dd(d.getMonth() + 1)}-${dd(d.getDate())}`;
}

/**
 * Consumo de una cuenta por clave y por día en `[fromMs, toMs)`. Las dos listas
 * suman exactamente `totals` (coste y venta), que se pasan ya redondeados: el
 * total de la vista que las acompaña.
 */
export function aiUsageBreakdown(
  workspaceId: string,
  fromMs: number,
  toMs: number,
  totals: { costCents: number; saleCents: number },
): AiUsageBreakdown {
  const rows = aiUsageByHourAndKey(workspaceId, Math.floor(fromMs / HOUR_MS), Math.ceil(toMs / HOUR_MS));
  const nombres = new Map(listWorkspaceApiKeys(workspaceId).map((k) => [k.id, k.name]));
  const keys = new Map<string, { requests: number; cost: number; sale: number }>();
  const days = new Map<string, { requests: number; cost: number; sale: number }>();
  for (const r of rows) {
    for (const [map, k] of [[keys, r.key_id], [days, diaDe(r.hour)]] as const) {
      const e = map.get(k) ?? { requests: 0, cost: 0, sale: 0 };
      e.requests += r.requests;
      e.cost += r.cost_micros;
      e.sale += r.sale_micros;
      map.set(k, e);
    }
  }
  const keyList = [...keys.entries()];
  const keyCost = repartirCentimos(keyList.map(([, e]) => e.cost), totals.costCents);
  const keySale = repartirCentimos(keyList.map(([, e]) => e.sale), totals.saleCents);
  const byKey = keyList
    .map(([keyId, e], i) => ({
      keyId,
      // Sin clave: consumo registrado sin clave (anterior al desglose por clave).
      name: keyId ? nombres.get(keyId) ?? 'Clave eliminada' : 'Sin clave',
      requests: e.requests,
      costCents: keyCost[i],
      saleCents: keySale[i],
    }))
    .sort((a, b) => b.saleCents - a.saleCents || b.requests - a.requests || a.name.localeCompare(b.name));
  const dayList = [...days.entries()].sort(([a], [b]) => a.localeCompare(b));
  const dayCost = repartirCentimos(dayList.map(([, e]) => e.cost), totals.costCents);
  const daySale = repartirCentimos(dayList.map(([, e]) => e.sale), totals.saleCents);
  const byDay = dayList.map(([day, e], i) => ({ day, requests: e.requests, costCents: dayCost[i], saleCents: daySale[i] }));
  return { byKey, byDay };
}
