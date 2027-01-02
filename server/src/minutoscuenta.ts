/**
 * Minutos de cambios y soporte de una cuenta: los incluidos cada mes, los
 * gastados y los que quedan por cobrar.
 *
 * Regla de Finanzas (22-12-2026):
 * - Cada cuota incluye unos minutos al mes (`change_minutes` del producto). No
 *   se acumulan de un mes a otro.
 * - Un fallo nuestro y una duda contestada en un correo se anotan, pero no
 *   gastan minutos ni se cobran. La construcción de una web tampoco: va en su
 *   presupuesto.
 * - Un mes terminado conserva sus minutos incluidos aunque después cambien la
 *   cuota o el catálogo.
 * - El exceso del mes se cobra por tramos de 30 minutos al precio de la hora de
 *   cambios del catálogo, y solo si se avisó del precio antes de empezar.
 *
 * Nada se cobra sin una persona: `crearCargoMinutos` deja un cargo pendiente
 * para la próxima factura. Sin una hora de cambios en el catálogo se enseñan
 * los minutos, pero no hay importe ni cargo.
 */
import { stripeDisponible } from './company';
import { tieneCuotaMensual } from './cuotascobrables';
import { createPendingCharge, getWorkspace, listProducts, negocioAll, negocioGet, negocioRun, transaction } from './db';
import { diaMadrid, inicioDiaMadrid } from './fechamadrid';
import type { ConceptoMinutos, MotivoSinCobro, QuienMinutos } from './minutostrabajo';
import { PendingChargeRow, ProductRow } from './types';

export const MINUTOS_HORA = 60;
export const TRAMO_MINUTOS = 30;
/** Meses que enseña la ficha, con el actual. */
export const MESES_VISIBLES = 12;

/** El producto de pago único que vale una hora de cambios. El catálogo solo admite uno a la venta. */
export function tarifaHoraCambios(): ProductRow | null {
  return listProducts().find((p) => p.active && p.billing_model === 'flat_one_off' && p.change_minutes === MINUTOS_HORA) ?? null;
}

/** Lo que ve el cliente antes de solicitar un cambio. El precio va sin IVA. */
export interface TarifaCambios {
  blockMinutes: number;
  blockCents: number;
  currency: string;
  /** Minutos incluidos que le quedan este mes. */
  minutesLeft: number;
  /** `minutes`: le quedan minutos. `build`: su web a medida está en construcción y lleva una ronda de ajustes. `null`: se cobra. */
  included: 'minutes' | 'build' | null;
  /** Cómo se paga: en su próxima factura, si la recibe cada mes, o con un pago único. */
  billing: 'invoice' | 'once';
  /** El pago único se puede hacer con tarjeta. */
  card: boolean;
}

/** ¿Tiene una web a medida pagada y sin entregar? Su precio incluye una ronda de ajustes (Condiciones a medida, 5). */
const enConstruccion = (workspaceId: string): boolean =>
  !!negocioGet(
    `SELECT 1 FROM encargos_web e JOIN quotes q ON q.id = e.quote_id
      WHERE q.workspace_id = ? AND e.etapa NOT IN ('entregado', 'cancelado') LIMIT 1`,
    workspaceId,
  );

/** `null`: sin la hora de cambios en el catálogo, o en una cuenta que no se factura, no hay precio que decir. */
export function tarifaCambios(workspaceId: string, ahora = Date.now()): TarifaCambios | null {
  const hora = tarifaHoraCambios();
  const ws = getWorkspace(workspaceId);
  if (!ws || ws.billing_exempt || !hora || hora.price_cents <= 0) return null;
  const { incluidos, gastados } = resumenMinutos(workspaceId, [mesDe(ahora)])[0];
  const minutesLeft = Math.max(0, incluidos - gastados);
  return {
    blockMinutes: TRAMO_MINUTOS,
    blockCents: Math.round((hora.price_cents * TRAMO_MINUTOS) / MINUTOS_HORA),
    currency: hora.currency.toUpperCase(),
    minutesLeft,
    included: minutesLeft > 0 ? 'minutes' : enConstruccion(workspaceId) ? 'build' : null,
    billing: tieneCuotaMensual(ws) ? 'invoice' : 'once',
    card: stripeDisponible(workspaceId),
  };
}

/** El mes en Madrid, AAAA-MM. */
export const mesDe = (ms: number): string => diaMadrid(ms).slice(0, 7);

/** Inicio y fin (sin incluir) de un mes AAAA-MM en Madrid. */
function limitesDeMes(mes: string): { desde: number; hasta: number } {
  const [anio, m] = mes.split('-').map(Number);
  return { desde: inicioDiaMadrid(anio, m, 1), hasta: m === 12 ? inicioDiaMadrid(anio + 1, 1, 1) : inicioDiaMadrid(anio, m + 1, 1) };
}

const mesSiguiente = (mes: string): string => {
  const [anio, m] = mes.split('-').map(Number);
  return m === 12 ? `${anio + 1}-01` : `${anio}-${String(m + 1).padStart(2, '0')}`;
};

export function mesesHasta(ahora: number, n: number): string[] {
  const [anio, m] = mesDe(ahora).split('-').map(Number);
  return Array.from({ length: n }, (_, i) => {
    const total = anio * 12 + (m - 1) - i;
    return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
  });
}

interface CuotaConMinutos {
  qty: number;
  minutos: number;
  inicio: number;
  /** Desde cuándo dejó de estar activa; null = sigue. */
  fin: number | null;
}

/**
 * Las cuotas con minutos y el tiempo en que estuvieron activas. Una cuota
 * cancelada o en pausa a mitad de mes cuenta ese mes entero: ante la duda, a
 * favor del cliente. El inicio es el alta, no la primera cuota: con la primera
 * anualidad pagada en el presupuesto, `started_at` es la fecha de la siguiente.
 */
function cuotasConMinutos(workspaceId: string): CuotaConMinutos[] {
  return negocioAll<CuotaConMinutos>(
    `SELECT s.qty, p.change_minutes AS minutos, MIN(s.created_at, s.started_at) AS inicio,
            CASE s.status WHEN 'active' THEN NULL
                          WHEN 'cancelled' THEN COALESCE(s.cancelled_at, s.status_changed_at, s.started_at)
                          ELSE COALESCE(s.status_changed_at, s.started_at) END AS fin
       FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
      WHERE s.workspace_id = ? AND p.change_minutes > 0 AND p.billing_model = 'subscription'`,
    workspaceId,
  );
}

/** Los minutos que dan esas cuotas en un mes. */
function incluidosEn(mes: string, cuotas: CuotaConMinutos[]): number {
  const { desde, hasta } = limitesDeMes(mes);
  return Math.floor(cuotas.filter((c) => c.inicio < hasta && (c.fin === null || c.fin >= desde)).reduce((n, c) => n + c.qty * c.minutos, 0));
}

/**
 * Guarda los minutos incluidos de los meses ya terminados. Va antes de cambiar o
 * eliminar una cuota y de cambiar los minutos de un producto: sin esto, el
 * cambio se aplicaría también hacia atrás y aparecería un exceso en un mes en el
 * que el cliente no se pasó. El primer valor guardado es el que vale.
 */
export function guardarMesesTerminados(workspaceId: string, ahora = Date.now()): void {
  const cuotas = cuotasConMinutos(workspaceId);
  if (cuotas.length === 0) return;
  for (const mes of mesesHasta(ahora, MESES_VISIBLES).slice(1)) {
    const minutos = incluidosEn(mes, cuotas);
    if (minutos > 0) negocioRun('INSERT OR IGNORE INTO minutos_incluidos (workspace_id, mes, minutos) VALUES (?, ?, ?)', workspaceId, mes, minutos);
  }
}

/** Lo mismo, en todas las cuentas que tienen contratado ese producto. */
export function guardarMesesDeProducto(productId: string): void {
  const cuentas = negocioAll<{ workspace_id: string }>('SELECT DISTINCT workspace_id FROM workspace_subscriptions WHERE product_id = ?', productId);
  for (const c of cuentas) guardarMesesTerminados(c.workspace_id);
}

export interface MesDeMinutos {
  mes: string;
  incluidos: number;
  /** Los que gastan lo incluido. */
  gastados: number;
  /** Fallos nuestros y dudas: anotados, sin cobro. */
  sinCobro: number;
  /** Minutos por encima de lo incluido. */
  deMas: number;
  /** Tramos de más ya pasados a un cargo que sigue en pie o pagados con el presupuesto de un cambio, de ese mes o anterior. */
  tramosCobrados: number;
  /** Tramos de 30 minutos que faltan por cobrar. */
  tramosPorCobrar: number;
}

function calcularMes(mes: string, incluidos: number, gasto: { cuentan: number; sin_cobro: number } | undefined, cobrados: number): MesDeMinutos {
  const gastados = gasto?.cuentan ?? 0;
  const deMas = Math.max(0, gastados - incluidos);
  return {
    mes,
    incluidos,
    gastados,
    sinCobro: gasto?.sin_cobro ?? 0,
    deMas,
    tramosCobrados: cobrados,
    tramosPorCobrar: Math.max(0, Math.ceil(deMas / TRAMO_MINUTOS) - cobrados),
  };
}

/**
 * Tramos que el cliente ya ha aceptado con el presupuesto de una solicitud de
 * cambio (`POST /api/requests/:id/quote`). Sin restarlos, se cobrarían otra vez en la
 * factura. Van por el mes en que lo aceptó. Los demás presupuestos con horas son trabajos a medida: no cuentan aquí.
 */
function tramosPresupuestados(workspaceId: string): Map<string, number> {
  const horas = new Map<string, number>();
  // El catálogo está en otra base: los productos que valen una hora, también los que ya no se venden.
  const productos = new Set(listProducts(true).filter((p) => p.billing_model === 'flat_one_off' && p.change_minutes === MINUTOS_HORA).map((p) => p.id));
  const filas = negocioAll<{ accepted_at: number; producto: string | null; qty: number }>(
    `SELECT q.accepted_at, json_extract(l.value, '$.productId') AS producto, json_extract(l.value, '$.qty') AS qty
       FROM quotes q JOIN requests r ON r.id = q.request_id JOIN json_each(q.lines) l
      WHERE q.workspace_id = ? AND q.status = 'accepted' AND q.accepted_at IS NOT NULL AND r.kind = 'change'`,
    workspaceId,
  ).filter((f) => f.producto && productos.has(f.producto));
  for (const f of filas) horas.set(mesDe(f.accepted_at), (horas.get(mesDe(f.accepted_at)) ?? 0) + f.qty);
  return new Map([...horas].map(([mes, h]) => [mes, Math.floor((h * MINUTOS_HORA) / TRAMO_MINUTOS)]));
}

export function resumenMinutos(workspaceId: string, meses: string[]): MesDeMinutos[] {
  const cuotas = cuotasConMinutos(workspaceId);
  const guardados = new Map(
    negocioAll<{ mes: string; minutos: number }>('SELECT mes, minutos FROM minutos_incluidos WHERE workspace_id = ?', workspaceId).map((f) => [f.mes, f.minutos]),
  );
  const cobrados = new Map(
    negocioAll<{ mes: string; n: number }>(
      `SELECT m.mes, SUM(m.tramos) AS n FROM minutos_cargos m JOIN pending_charges c ON c.id = m.charge_id
        WHERE m.workspace_id = ? AND c.status <> 'cancelled' GROUP BY m.mes`,
      workspaceId,
    ).map((f) => [f.mes, f.n]),
  );
  const calcular = (mes: string, pagados = 0): MesDeMinutos => {
    const { desde, hasta } = limitesDeMes(mes);
    const gasto = negocioGet<{ cuentan: number; sin_cobro: number }>(
      `SELECT COALESCE(SUM(CASE WHEN motivo IS NULL THEN minutos END), 0) AS cuentan,
              COALESCE(SUM(CASE WHEN motivo IS NOT NULL THEN minutos END), 0) AS sin_cobro
         FROM minutos_trabajo
        WHERE workspace_id = ? AND concepto <> 'construccion' AND created_at >= ? AND created_at < ?`,
      workspaceId,
      desde,
      hasta,
    );
    return calcularMes(mes, guardados.get(mes) ?? incluidosEn(mes, cuotas), gasto, (cobrados.get(mes) ?? 0) + pagados);
  };
  // Un cambio aceptado en un mes se puede hacer en otro: lo pagado y sin gastar pasa al mes siguiente.
  const presupuestados = tramosPresupuestados(workspaceId);
  const pagados = new Map<string, number>();
  const ultimo = meses.reduce((a, b) => (a > b ? a : b), '');
  const primero = [...presupuestados.keys()].sort()[0];
  let saldo = 0;
  for (let mes = primero; mes && mes <= ultimo; mes = mesSiguiente(mes)) {
    saldo += presupuestados.get(mes) ?? 0;
    const usa = Math.min(saldo, calcular(mes).tramosPorCobrar);
    pagados.set(mes, usa);
    saldo -= usa;
  }
  return meses.map((mes) => calcular(mes, pagados.get(mes)));
}

export interface ApunteMinutos {
  id: string;
  concepto: ConceptoMinutos;
  quien: QuienMinutos;
  minutos: number;
  motivo: MotivoSinCobro | null;
  detalle: string;
  created_at: number;
}

/** Los cambios y el soporte anotados en los meses que enseña la ficha, del más reciente al más antiguo. */
export function apuntesDeCuenta(workspaceId: string, desdeMes: string, limite = 200): ApunteMinutos[] {
  return negocioAll<ApunteMinutos>(
    `SELECT id, concepto, quien, minutos, motivo, detalle, created_at FROM minutos_trabajo
      WHERE workspace_id = ? AND concepto <> 'construccion' AND created_at >= ? ORDER BY created_at DESC, id DESC LIMIT ?`,
    workspaceId,
    limitesDeMes(desdeMes).desde,
    limite,
  );
}

/**
 * Elimina un apunte equivocado. Devuelve `cobrado` si el mes ya tiene un cargo
 * en pie: primero se elimina el cargo, o la factura no cuadraría con lo anotado.
 */
export function eliminarApunte(workspaceId: string, apunteId: string): 'eliminado' | 'no_existe' | 'cobrado' {
  return transaction(() => {
    const a = negocioGet<{ created_at: number; motivo: string | null }>(
      "SELECT created_at, motivo FROM minutos_trabajo WHERE id = ? AND workspace_id = ? AND concepto <> 'construccion'",
      apunteId,
      workspaceId,
    );
    if (!a) return 'no_existe';
    const conCargo = negocioGet(
      "SELECT 1 FROM minutos_cargos m JOIN pending_charges c ON c.id = m.charge_id WHERE m.workspace_id = ? AND m.mes = ? AND c.status <> 'cancelled' LIMIT 1",
      workspaceId,
      mesDe(a.created_at),
    );
    if (a.motivo === null && conCargo) return 'cobrado';
    negocioRun('DELETE FROM minutos_trabajo WHERE id = ?', apunteId);
    return 'eliminado';
  });
}

const nombreMes = (mes: string): string => {
  const { desde } = limitesDeMes(mes);
  return new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', month: 'long', year: 'numeric' }).format(desde);
};

export type ResultadoCargo = { cargo: PendingChargeRow; tramos: number } | { error: 'sin_tarifa' | 'moneda' | 'nada_por_cobrar' };

/**
 * Pasa a un cargo pendiente los tramos que faltan por cobrar de un mes. Va en
 * horas (medio tramo de hora = 0,5) para que el precio sea siempre el del
 * catálogo. En una transacción: dos pulsaciones no cobran dos veces.
 */
export function crearCargoMinutos(workspaceId: string, mes: string, moneda: string): ResultadoCargo {
  return transaction((): ResultadoCargo => {
    if (!getWorkspace(workspaceId)) return { error: 'nada_por_cobrar' };
    const tramos = resumenMinutos(workspaceId, [mes])[0].tramosPorCobrar;
    if (tramos === 0) return { error: 'nada_por_cobrar' };
    const hora = tarifaHoraCambios();
    if (!hora || hora.price_cents <= 0) return { error: 'sin_tarifa' };
    if (hora.currency.toUpperCase() !== moneda.toUpperCase()) return { error: 'moneda' };
    const cargo = createPendingCharge({
      workspace_id: workspaceId,
      product_id: hora.id,
      label: `Cambios y soporte de ${nombreMes(mes)}: ${tramos * TRAMO_MINUTOS} minutos adicionales, en tramos de ${TRAMO_MINUTOS} minutos`,
      kind: 'product',
      qty: (tramos * TRAMO_MINUTOS) / MINUTOS_HORA,
      unit_cents: hora.price_cents,
      tax_rate: hora.tax_exempt ? 0 : hora.tax_rate,
      irpf_rate: hora.irpf_rate,
      aceptado: 1,
    });
    negocioRun('INSERT INTO minutos_cargos (charge_id, workspace_id, mes, tramos) VALUES (?, ?, ?, ?)', cargo.id, workspaceId, mes, tramos);
    return { cargo, tramos };
  });
}
