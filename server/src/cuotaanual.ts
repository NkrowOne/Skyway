/**
 * Cuotas anuales de catálogo: cuándo toca cobrar cada anualidad.
 *
 * Cada línea de factura que cobra una anualidad lleva `annualFee` (suscripción y
 * vencimiento). La propia factura es así el registro de lo cobrado: no hay una
 * segunda marca que pueda contradecirla, y una factura anulada devuelve la
 * anualidad a pendiente sin tocar nada más.
 */
import { negocioAll, negocioGet } from './db';
import type { InvoiceLine, SubscriptionRow } from './types';
import { safeParse } from './util';

const DAY = 86_400_000;

/** Aniversario `k` de una fecha, a medianoche local (el alta es el 0). */
export function aniversario(desdeMs: number, k: number): number {
  const d = new Date(desdeMs);
  return new Date(d.getFullYear() + k, d.getMonth(), d.getDate()).getTime();
}

/**
 * ¿Son la misma anualidad? El vencimiento no siempre se guarda igual: la primera
 * cuota lleva la hora a la que se contrató y los aniversarios, la medianoche.
 * Dos anualidades de una suscripción distan un año, así que un margen de días basta.
 */
export function mismaAnualidad(a: number, b: number): boolean {
  return Math.abs(a - b) < 2 * DAY;
}

/**
 * Primer aniversario que es una RENOVACIÓN. Con la primera cuota aplazada
 * («a los 12 meses»), `started_at` es ya la fecha de ese primer cargo y el
 * cliente lleva un año de servicio: la renovación es el propio alta. Si la cuota
 * empezó al contratar, el alta es la primera anualidad y se renueva al año.
 */
export function primeraRenovacion(sub: Pick<SubscriptionRow, 'started_at' | 'created_at'>): 0 | 1 {
  return sub.started_at - sub.created_at >= 30 * DAY ? 0 : 1;
}

/** Con el fin del contrato, los días de traslado que no se cobran (Legal, 23-12-2026; Reglamento (UE) 2023/2854, art. 25). */
export const DIAS_TRASLADO = 30;

/**
 * Baja pedida antes de que venza la anualidad: no se cobra otro año. Los días que
 * pasen de los de traslado se cobran al terminar (`fincontrato.ts`), y la
 * renovación de un dominio va aparte (`cuotadominio.ts`).
 */
export function sinOtroAnio(sub: Pick<SubscriptionRow, 'workspace_id' | 'created_at'>, venceAt: number): boolean {
  const fin = negocioGet<{ fin_at: number; pedido_at: number | null; previsto: number }>(
    `SELECT fin_at, pedido_at, 1 AS previsto FROM contratos_fin_previsto WHERE workspace_id = ?
     UNION ALL SELECT fin_at, pedido_at, 0 FROM contratos_fin WHERE workspace_id = ? ORDER BY previsto DESC LIMIT 1`,
    sub.workspace_id,
    sub.workspace_id,
  );
  // Lo contratado después de pedir la baja se cobra como siempre.
  if (!fin || fin.pedido_at === null || sub.created_at > fin.pedido_at || venceAt <= fin.pedido_at) return false;
  // El fin de un contrato anterior no dice nada de lo que venció después.
  return !!fin.previsto || venceAt <= fin.fin_at;
}

/** Última anualidad que vence antes de `antesDe` (el alta es la primera), o null. */
function ultimaAnualidad(startedAt: number, antesDe: number): number | null {
  if (startedAt >= antesDe) return null;
  let vence = startedAt;
  for (let k = 1; k < 200; k++) {
    const a = aniversario(startedAt, k);
    if (a >= antesDe) break;
    vence = a;
  }
  return vence;
}

/**
 * ¿Está ya esa anualidad en una factura? Un borrador del mismo periodo no
 * cuenta: es una previsión que la factura definitiva sustituye. Las facturas
 * anteriores a `annualFee` se reconocen por su línea («<producto> (anual)») y
 * porque su periodo contiene el vencimiento.
 */
function yaFacturada(sub: SubscriptionRow, producto: string, dueAt: number, cycleStart: number): boolean {
  const facturas = negocioAll<{ lines: string; period_start: number; period_end: number }>(
    `SELECT lines, period_start, period_end FROM workspace_invoices
      WHERE workspace_id = ? AND (status IN ('issued','paid') OR (status = 'draft' AND period_start <> ?))`,
    sub.workspace_id,
    cycleStart,
  );
  return facturas.some((f) => {
    const lineas = safeParse<InvoiceLine[]>(f.lines, []);
    if (!Array.isArray(lineas)) return false;
    return lineas.some((l) =>
      l.annualFee
        ? l.annualFee.subscriptionId === sub.id && mismaAnualidad(l.annualFee.dueAt, dueAt)
        : l.kind === 'subscription' && l.label.startsWith(`${producto} (anual)`) && f.period_start <= dueAt && dueAt < f.period_end,
    );
  });
}

/** Unidades cobradas de la anualidad que vence en `dueAt`: 0 si no hay una factura pagada con ella. */
export function unidadesCobradas(sub: Pick<SubscriptionRow, 'id' | 'workspace_id'>, dueAt: number): number {
  const pagadas = negocioAll<{ lines: string }>("SELECT lines FROM workspace_invoices WHERE workspace_id = ? AND status = 'paid'", sub.workspace_id);
  const lineas = pagadas.flatMap((f) => {
    const l = safeParse<InvoiceLine[]>(f.lines, []);
    return Array.isArray(l) ? l : [];
  });
  return Math.max(0, ...lineas.filter((l) => l.annualFee?.subscriptionId === sub.id && mismaAnualidad(l.annualFee.dueAt, dueAt)).map((l) => l.qty));
}

/**
 * Vencimiento de la anualidad que hay que cobrar en este ciclo, o null.
 *
 * - Si vence dentro del ciclo, se cobra, salvo que la suscripción ya estuviera
 *   parada ese día.
 * - Si venció durante una pausa, se cobra en el ciclo en que se reanuda: antes
 *   se perdía entera, porque ningún ciclo posterior contenía el aniversario.
 * - Nunca dos veces: ni si la pausa y la reanudación caen después de cobrarla.
 */
export function anualidadDelCiclo(sub: SubscriptionRow, producto: string, cycle: { start: number; end: number }): number | null {
  const dueAt = ultimaAnualidad(sub.started_at, cycle.end);
  if (dueAt === null) return null;
  const cambio = sub.status_changed_at ?? sub.cancelled_at;
  if (dueAt >= cycle.start) {
    if (sub.status !== 'active' && cambio !== null && cambio < dueAt) return null;
  } else {
    const reanudada = sub.status === 'active' && cambio !== null && cambio >= cycle.start && cambio < cycle.end;
    if (!reanudada) return null;
  }
  return sinOtroAnio(sub, dueAt) || yaFacturada(sub, producto, dueAt, cycle.start) ? null : dueAt;
}
