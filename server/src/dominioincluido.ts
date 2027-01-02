/**
 * El dominio que va incluido en un plan (su cuota es de 0 €): cuándo se renueva
 * sin una factura propia. Regla de Finanzas y Legal (26-12-2026).
 *
 * Con cuota mensual, el año del dominio lo pagan los meses: exigir una factura
 * reciente lo perdía en la tienda, cuya primera cuota llega en el mes 13. Se
 * renueva si la cuota del plan sigue contratada, el cliente no ha pedido la baja
 * y no debe ninguna factura vencida. En un plan de pago anual sigue haciendo falta
 * la factura del año nuevo pagada: la comprueba `renovaciones.ts`.
 */
import { cuotaDelDominio, estaIncluida } from './cuotadominio';
import { getWorkspace, negocioAll, negocioGet } from './db';
import type { InvoiceRow } from './types';

export type Cobertura =
  /** Se renueva sin más. */
  | { motivo: 'cubierto' }
  /** Hay una factura vencida: si la paga a tiempo, se renueva. */
  | { motivo: 'vencida'; factura: InvoiceRow }
  /** Ha pedido la baja y todavía no tiene fecha de fin. */
  | { motivo: 'baja' }
  /** La cuota que lo incluía ya no está activa. */
  | { motivo: 'sin_plan' }
  /** El plan es de pago anual (lo decide su factura), o nunca se ha cobrado nada. */
  | { motivo: 'por_factura' };

/** Cuotas activas de un plan: las que llevan buzones. Las de un extra (otro idioma, citas) no incluyen ningún dominio. */
const cuotasDePlan = (workspaceId: string): { id: string; interval: string }[] =>
  negocioAll<{ id: string; interval: string }>(
    `SELECT s.id, s.interval FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
      WHERE s.workspace_id = ? AND s.status = 'active' AND COALESCE(p.mailboxes, 0) > 0 AND COALESCE(s.unit_cents, p.price_cents) > 0`,
    workspaceId,
  );

/** ¿Ha pedido en su Área terminar el contrato, el plan o una de esas cuotas, y nadie lo ha resuelto todavía? */
function bajaPedida(workspaceId: string, cuotas: readonly string[]): boolean {
  return negocioAll<{ tipo: string; objetivo: string | null }>(
    `SELECT json_extract(meta, '$.objetivoTipo') AS tipo, json_extract(meta, '$.objetivoId') AS objetivo FROM requests
      WHERE workspace_id = ? AND status IN ('new', 'in_progress') AND json_extract(meta, '$.gestionPortal') IN ('finalizar', 'no_renovar')`,
    workspaceId,
  ).some((r) => r.tipo === 'cuenta' || r.tipo === 'plan' || (r.tipo === 'cuota' && !!r.objetivo && cuotas.includes(r.objetivo)));
}

/** Qué pasa con la renovación de un dominio incluido en un plan, o null si tiene su propia cuota (o ninguna). */
export function coberturaDelPlan(workspaceId: string, dominio: string, ahora: number): Cobertura | null {
  const suya = cuotaDelDominio(workspaceId, dominio);
  if (!suya || !estaIncluida(suya)) return null;
  const planes = cuotasDePlan(workspaceId);
  if (bajaPedida(workspaceId, [suya.id, ...planes.map((p) => p.id)])) return { motivo: 'baja' };
  // Antes que el plan: un impago pausa las cuotas, y pagarla las devuelve.
  const vencida = negocioGet<InvoiceRow>(
    "SELECT * FROM workspace_invoices WHERE workspace_id = ? AND status = 'issued' AND total_cents > 0 AND due_at < ? ORDER BY due_at LIMIT 1",
    workspaceId,
    ahora,
  );
  if (vencida) return { motivo: 'vencida', factura: vencida };
  if (suya.status !== 'active' || planes.length === 0) return { motivo: 'sin_plan' };
  const pagada = negocioGet("SELECT 1 FROM workspace_invoices WHERE workspace_id = ? AND status = 'paid' AND total_cents > 0 LIMIT 1", workspaceId);
  if (!pagada || (getWorkspace(workspaceId)?.dunning_stage ?? 0) > 0 || !planes.some((p) => p.interval === 'monthly')) return { motivo: 'por_factura' };
  return { motivo: 'cubierto' };
}
