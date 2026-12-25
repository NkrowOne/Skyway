/**
 * Qué precio se cobra en la renovación de una cuota anual cuando el precio ha
 * cambiado (condición «Cambios de precio y de condiciones», Legal, 25-12-2026).
 *
 * Una subida solo se aplica si se avisó por correo al menos 30 días antes. Si el
 * aviso no salió a tiempo, ese año se cobra el precio anterior. Una rebaja se
 * aplica siempre. El correo lo envía `avisorenovacion.ts`; aquí solo se mira si
 * salió. Sin dependencias de la facturación, que lo usa al generar las facturas.
 */
import { negocioAll, negocioGet, negocioRun } from './db';
import { mismaAnualidad } from './cuotaanual';
import { safeParse } from './util';

const DAY = 86_400_000;

/** Días de aviso antes de cobrar o de aplicar una subida (Legal, 25-12-2026). */
export const DIAS_AVISO = 30;

/** Una cuota dentro de un aviso, con lo que se anunció al cliente. */
export interface LineaAvisada {
  subId: string;
  venceMs: number;
  concepto: string;
  qty: number;
  /** Precio por unidad anunciado y el que tenía antes, sin IVA. */
  unitCents: number;
  anteriorCents: number;
  /** Lo que se cobra por la cuota, con IVA. */
  totalCents: number;
}

export interface AvisoEnviado {
  id: string;
  /** La tarjeta que nombraba; vacío si no llevaba cobro. */
  tarjeta_id: string;
  cobrar_at: number | null;
  enviado_at: number;
  lineas: LineaAvisada[];
}

/** Avisos ya enviados a la cuenta. Uno que ha vuelto no lo ha recibido nadie: no cuenta. */
export function avisosEnviados(workspaceId: string): AvisoEnviado[] {
  return negocioAll<Omit<AvisoEnviado, 'lineas'> & { lineas: string }>(
    `SELECT a.id, a.tarjeta_id, a.cobrar_at, a.enviado_at, a.lineas
       FROM avisos_renovacion a LEFT JOIN mail_log m ON m.id = a.correo_id
      WHERE a.workspace_id = ? AND a.estado = 'enviado' AND m.devuelto_at IS NULL`,
    workspaceId,
  ).map((a) => ({ ...a, lineas: safeParse<LineaAvisada[]>(a.lineas, []) }));
}

/**
 * ¿Se ha dado de baja la cuota, o tiene la cuenta un fin de contrato con fecha?
 * Entonces nada se cobra con la tarjeta: lo que quede por pagar lo decide una persona.
 */
export function dadaDeBaja(subId: string): boolean {
  return !negocioGet(
    `SELECT 1 FROM workspace_subscriptions s WHERE s.id = ? AND s.status = 'active' AND s.cancelled_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM contratos_fin_previsto f WHERE f.workspace_id = s.workspace_id)`,
    subId,
  );
}

interface Cuota {
  id: string;
  workspace_id: string;
  unit_cents: number | null;
}

/** Precio por unidad de hoy, sin IVA: el pactado o el de tarifa con el descuento de la cuenta. */
export function precioDeHoy(sub: Pick<Cuota, 'unit_cents'>, tarifaCents: number, descuentoPct: number): number {
  return sub.unit_cents ?? Math.round(tarifaCents * (1 - Math.min(100, Math.max(0, descuentoPct)) / 100));
}

/** El último precio que conoce el cliente. La primera vez que se mira una cuota, el de hoy. */
export function precioConocido(sub: Pick<Cuota, 'id' | 'workspace_id'>, hoyCents: number): number {
  negocioRun('INSERT OR IGNORE INTO cuotas_vigentes (subscription_id, workspace_id, unit_cents, updated_at) VALUES (?, ?, ?, ?)', sub.id, sub.workspace_id, hoyCents, Date.now());
  return negocioGet<{ unit_cents: number }>('SELECT unit_cents FROM cuotas_vigentes WHERE subscription_id = ?', sub.id)!.unit_cents;
}

/**
 * Precio que se puede cobrar en la anualidad que vence en `venceMs`, si desde
 * `aplicaMs` (el día de la renovación o el del cobro, lo primero) han pasado los
 * días de aviso de una subida.
 */
export function precioDeRenovacion(sub: Cuota, hoyCents: number, venceMs: number, aplicaMs = venceMs): { unitCents: number; retenido: boolean } {
  const conocido = precioConocido(sub, hoyCents);
  if (hoyCents <= conocido) return { unitCents: hoyCents, retenido: false };
  const avisados = avisosEnviados(sub.workspace_id)
    .filter((a) => a.enviado_at <= aplicaMs - DIAS_AVISO * DAY)
    .flatMap((a) => a.lineas.filter((l) => l.subId === sub.id && mismaAnualidad(l.venceMs, venceMs)).map((l) => l.unitCents));
  const maximo = Math.max(conocido, ...avisados);
  return { unitCents: Math.min(hoyCents, maximo), retenido: hoyCents > maximo };
}

/** Al facturar la anualidad, ese es el precio que ya conoce el cliente. */
export function anotarPrecioFacturado(subId: string, unitCents: number): void {
  negocioRun('UPDATE cuotas_vigentes SET unit_cents = ?, updated_at = ? WHERE subscription_id = ?', unitCents, Date.now(), subId);
}

/** Apunta el precio de las cuotas anuales nuevas: una subida posterior se compara con él. */
export function apuntarCuotasNuevas(): void {
  negocioRun(
    `INSERT OR IGNORE INTO cuotas_vigentes (subscription_id, workspace_id, unit_cents, updated_at)
     SELECT s.id, s.workspace_id, COALESCE(s.unit_cents, CAST(ROUND(p.price_cents * (1 - MIN(100, COALESCE(w.discount_pct, l.discount_pct, 0)) / 100.0)) AS INTEGER)), ?
       FROM workspace_subscriptions s
       JOIN catalog_products p ON p.id = s.product_id
       JOIN workspaces w ON w.id = s.workspace_id
       LEFT JOIN plans l ON l.id = w.plan_id
      WHERE s.interval = 'yearly'`,
    Date.now(),
  );
}
