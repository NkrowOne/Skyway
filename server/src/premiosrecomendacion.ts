/**
 * Cuándo se concede el premio de una recomendación (`recomendaciones.ts`).
 *
 * Se evalúa al cobrar una factura y, por si algo cambia sin un cobro (quien
 * recomienda se pone al corriente, el alta se devuelve), en cada pasada del
 * planificador. Evaluar dos veces da lo mismo. No envía ningún correo.
 *
 * - El alta tiene que estar cobrada entera: con anticipo, también el resto.
 * - Si el alta se anula o se devuelve antes de aplicar el descuento, el premio
 *   queda sin efecto, también si está en un presupuesto sin aceptar. En una factura o
 *   en un presupuesto aceptado ya no se retira.
 */
import { auditSystem } from './audit';
import { workspaceOverdueCents } from './billingauto';
import { getInvoice, insertAlert, listRectificationsOf, negocioAll, negocioGet, negocioRun, transaction } from './db';
import { alCobrarFactura } from './pagos';
import { QuoteRow, acceptedContent, getQuote } from './quotes';
import { RecomendacionRow, aplicado, mismoTitular, participa, premioDe, presupuestosDelPremio, yaEraCliente } from './recomendaciones';
import { InvoiceRow } from './types';
import { safeParse } from './util';

const DAY = 86_400_000;
/** Una recomendación cuyo presupuesto no sale adelante se borra a los 90 días. */
const DIAS_SIN_CONTRATAR = 90;
/** Una concedida se deja de repasar a los 14 meses: su renovación anual ya ha pasado. */
const DIAS_REPASO = 425;

export const MOTIVOS: Readonly<Record<string, string>> = {
  producto: 'El presupuesto no incluye una web de las que cuentan.',
  mismo_titular: 'El negocio recomendado es del mismo titular.',
  ya_cliente: 'El negocio recomendado ya era cliente.',
  no_participa: 'Quien recomienda no tiene ningún servicio con cuota activo.',
  al_corriente: 'Quien recomienda tiene una factura vencida: se concede cuando la pague.',
  devuelta: 'El alta se anuló o se devolvió.',
};

const facturasDelAlta = (q: QuoteRow): InvoiceRow[] =>
  [q.deposit_invoice_id, q.balance_invoice_id].map((id) => (id ? getInvoice(id) : undefined)).filter((i): i is InvoiceRow => !!i);

/** ¿Anulada o rectificada por entero? Una rectificativa parcial (un abono) no deshace el alta. */
function devuelta(inv: InvoiceRow): boolean {
  if (inv.status === 'void') return true;
  if (inv.total_cents <= 0) return false;
  const abonado = listRectificationsOf(inv.id)
    .filter((r) => r.status !== 'draft')
    .reduce((s, r) => s + r.total_cents, 0);
  return inv.total_cents + abonado <= 0;
}

function altaCobrada(q: QuoteRow): boolean {
  if (q.status !== 'accepted' || !q.paid_at) return false;
  const facturas = facturasDelAlta(q);
  if (facturas.some((f) => f.status !== 'paid' || devuelta(f))) return false;
  // Con anticipo, el resto se factura al terminar: hasta que se cobre no está pagada.
  const c = acceptedContent(q);
  return c.depositPct >= 100 || !!q.balance_invoice_id || !c.lines.some((l) => l.period === 'once');
}

type Resultado = { estado: 'concedida'; cents: number } | { estado: 'espera'; motivo: string } | { estado: 'descartada'; motivo: string };

function evaluar(r: RecomendacionRow, q: QuoteRow, ahora: number): Resultado {
  const no = (motivo: string): Resultado => ({ estado: 'descartada', motivo });
  const cents = premioDe(r, acceptedContent(q).lines);
  if (cents <= 0) return no('producto');
  if (mismoTitular(q, r.workspace_id)) return no('mismo_titular');
  if (yaEraCliente(q)) return no('ya_cliente');
  if (!participa(r.workspace_id)) return no('no_participa');
  if (workspaceOverdueCents(r.workspace_id, ahora) > 0) return { estado: 'espera', motivo: 'al_corriente' };
  return { estado: 'concedida', cents };
}

/** Pone al día una recomendación según cómo esté el alta del negocio recomendado. */
function repasar(id: string, ahora: number): void {
  transaction(() => {
    const r = negocioGet<RecomendacionRow>('SELECT * FROM recomendaciones WHERE id = ?', id);
    const q = r?.quote_id ? getQuote(r.quote_id) : null;
    if (!r || !q) return;
    if (r.estado === 'concedida') {
      const yaAplicado = aplicado(r);
      if (yaAplicado < r.descuento_cents && facturasDelAlta(q).some(devuelta)) {
        const enviados = presupuestosDelPremio(r).filter((e) => e.status !== 'accepted');
        // Lo ya descontado se queda; lo que no, se retira.
        if (yaAplicado > 0) negocioRun('UPDATE recomendaciones SET descuento_cents = ? WHERE id = ?', yaAplicado, id);
        else negocioRun("UPDATE recomendaciones SET estado = 'anulada', motivo = 'devuelta', cerrada_at = ? WHERE id = ?", ahora, id);
        auditSystem('recomendacion_anulada', 'devuelta', { type: 'workspace', id: r.workspace_id });
        // El cliente ya no puede aceptar esa versión (`acceptQuote`): hay que enviarle otra.
        for (const e of enviados) {
          insertAlert({
            severity: 'warning',
            type: 'recomendacion_anulada',
            workspace_id: r.workspace_id,
            title: `Reenvía el presupuesto ${e.number}`,
            message: 'Lleva un descuento por invitación que ha quedado anulado, porque la contratación invitada se devolvió. El cliente no puede aceptarlo hasta que reciba la versión nueva, sin el descuento.',
            dedupe_key: `recomendacion_anulada:${e.id}`,
          });
        }
      }
      return;
    }
    if (r.estado !== 'indicada') return;
    if (!altaCobrada(q)) return;
    const e = evaluar(r, q, ahora);
    if (e.estado === 'espera') {
      if (r.motivo !== e.motivo) negocioRun('UPDATE recomendaciones SET motivo = ? WHERE id = ?', e.motivo, id);
      return;
    }
    if (e.estado === 'descartada') {
      negocioRun("UPDATE recomendaciones SET estado = 'descartada', motivo = ?, cerrada_at = ? WHERE id = ?", e.motivo, ahora, id);
      auditSystem('recomendacion_descartada', e.motivo, { type: 'quote', id: q.id });
      return;
    }
    negocioRun("UPDATE recomendaciones SET estado = 'concedida', motivo = NULL, descuento_cents = ?, concedida_at = ? WHERE id = ?", e.cents, ahora, id);
    // Sin nombrar al recomendado: la actividad de la cuenta la ve su propietario.
    auditSystem('recomendacion_concedida', undefined, { type: 'workspace', id: r.workspace_id });
  });
}

/** Repaso periódico: concede, descarta, anula y borra lo que no salió adelante. */
export function recomendacionesTick(ahora = Date.now()): void {
  negocioRun(
    `DELETE FROM recomendaciones WHERE estado = 'indicada' AND quote_id IN
       (SELECT id FROM quotes WHERE status IN ('rejected', 'cancelled', 'expired') AND updated_at < ?)`,
    ahora - DIAS_SIN_CONTRATAR * DAY,
  );
  // Por orden de llegada: si dos esperan a la vez, el descuento es de la primera.
  const vivas = negocioAll<{ id: string }>(
    `SELECT id FROM recomendaciones
      WHERE quote_id IS NOT NULL AND (estado = 'indicada' OR (estado = 'concedida' AND concedida_at > ?))
      ORDER BY created_at, id`,
    ahora - DIAS_REPASO * DAY,
  );
  for (const { id } of vivas) {
    try {
      repasar(id, ahora);
    } catch (err) {
      auditSystem('recomendacion_error', (err instanceof Error ? err.message : String(err)).slice(0, 200), { type: 'recomendacion', id });
    }
  }
}

// Al cobrar: después de que el presupuesto conste cobrado (`quotes.ts` se apunta antes).
alCobrarFactura(() => recomendacionesTick());
