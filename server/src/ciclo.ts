/**
 * Corte y ancla del ciclo de facturación. Va aparte de `routes/billing.ts` para
 * que otra ruta pueda usarlos sin cargar toda la facturación: cargarla antes
 * cambia el orden de sus oyentes de pago y el aviso de «Pago recibido» dejaba
 * de salir.
 */
import type { WorkspaceRow } from './types';

/**
 * Corte de facturación más reciente YA VENCIDO, anclado al día de facturación.
 * Es el fin del último periodo cerrado.
 */
export function lastCutoff(billingDay: number, now = new Date()): number {
  let cut = new Date(now.getFullYear(), now.getMonth(), billingDay);
  if (cut.getTime() > now.getTime()) cut = new Date(now.getFullYear(), now.getMonth() - 1, billingDay);
  return cut.getTime();
}

/**
 * Inicio del periodo a facturar: el ANCLA persistente (fin de lo último
 * facturado). Derivarlo de `billing_day` como se hacía antes refacturaba el tramo
 * solapado al cambiar el día de facturación y perdía el ciclo entero si el
 * servidor estaba caído justo el día de cierre. Sin ancla (cuentas anteriores a
 * la columna) se cae al comportamiento previo.
 */
export function cycleAnchor(ws: WorkspaceRow, now = new Date()): number {
  if (ws.last_billed_period_end != null) return ws.last_billed_period_end;
  const cut = lastCutoff(ws.billing_day, now);
  const prev = new Date(cut);
  return new Date(prev.getFullYear(), prev.getMonth() - 1, ws.billing_day).getTime();
}
