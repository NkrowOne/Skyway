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
import { intencionDominioPrevia } from './intenciondominio';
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
 * Una baja del contrato que llega por WhatsApp de una cuenta sin usuario del Área: no hay a nombre
 * de quién registrarla como gestión (`gestionPortal`), pero detiene los cobros igual (Legal, 26-12-2026).
 */
export const META_BAJA = 'bajaContrato';
const ACCION_PEDIDA = `CASE WHEN json_extract(meta, '$.${META_BAJA}') IS NOT NULL THEN 'finalizar' ELSE json_extract(meta, '$.gestionPortal') END`;

/**
 * ¿Se ha dado de baja la cuota, o la ha pedido el cliente? Entonces nada se cobra con
 * la tarjeta: lo que quede por pagar lo decide una persona.
 *
 * Cuenta desde que envía «Finalizar contrato», «No renovar» o «Trasladar dominio» en su
 * Área de clientes, sin esperar a que alguien lo tramite, porque es lo que allí se le dice.
 * Vale en cualquier estado, también cerrada: si la cuota sigue activa, cerrarla no dice
 * que el cliente haya cambiado de idea. Solo la del último año, para que una que se
 * resolvió siguiendo con el servicio no impida la renovación del año siguiente.
 */
export function dadaDeBaja(subId: string, venceMs: number): boolean {
  const sub = negocioGet<{ workspace_id: string; es_dominio: number }>(
    `SELECT s.workspace_id, COALESCE(json_extract(p.provision, '$.kind'), '') = 'domain' AS es_dominio
       FROM workspace_subscriptions s LEFT JOIN catalog_products p ON p.id = s.product_id
      WHERE s.id = ? AND (s.status = 'active' OR (s.status = 'paused' AND s.paused_by = 'dunning')) AND s.cancelled_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM contratos_fin_previsto f WHERE f.workspace_id = s.workspace_id)`,
    subId,
  );
  if (!sub) return true;
  if (sub.es_dominio && intencionDominioPrevia(sub.workspace_id, subId, venceMs)) return true;
  const pedidas = negocioAll<{ accion: string; tipo: string; objetivo: string | null }>(
    `SELECT ${ACCION_PEDIDA} AS accion, json_extract(meta, '$.objetivoTipo') AS tipo, json_extract(meta, '$.objetivoId') AS objetivo
       FROM requests
      WHERE workspace_id = ? AND source = 'portal' AND created_at >= ? AND ${ACCION_PEDIDA} IN ('finalizar', 'no_renovar', 'trasladar')`,
    sub.workspace_id,
    venceMs - 365 * DAY,
  );
  return pedidas.some((r) => {
    if (r.accion === 'finalizar') return true;
    // No todos los dominios tienen un vínculo acreditado; por ahora, se retienen todas las cuotas de dominio de la cuenta.
    if (r.accion === 'trasladar') return !!sub.es_dominio;
    // La no renovación de dominio solo vale para la intención individual acreditada arriba.
    if (r.tipo === 'dominio') return false;
    // El plan, el correo y la IA no dicen qué cuotas llevan dentro.
    return r.tipo !== 'cuota' || r.objetivo === subId;
  });
}

/** ¿Ha pedido el cliente terminar el contrato o no renovar el plan, el correo o la IA? Lo mismo que `dadaDeBaja`, para la cuota del mes. */
export function bajaDeCuentaPedida(workspaceId: string, ahora: number): boolean {
  return !!negocioGet(
    `SELECT 1 FROM contratos_fin_previsto WHERE workspace_id = ?
      UNION ALL
     SELECT 1 FROM requests WHERE workspace_id = ? AND source = 'portal' AND created_at >= ?
        AND (${ACCION_PEDIDA} = 'finalizar'
          OR (json_extract(meta, '$.gestionPortal') = 'no_renovar' AND COALESCE(json_extract(meta, '$.objetivoTipo'), '') NOT IN ('cuota','dominio')))
      LIMIT 1`,
    workspaceId,
    workspaceId,
    ahora - 365 * DAY,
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
