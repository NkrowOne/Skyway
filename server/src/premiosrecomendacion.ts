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
import { getInvoice, getWorkspace, insertAlert, listRectificationsOf, listWorkspaceUsers, negocioAll, negocioGet, negocioRun, transaction } from './db';
import { alCobrarFactura } from './pagos';
import { QuoteRow, acceptedContent, getQuote } from './quotes';
import { RecomendacionRow, ajustesRecomendaciones, cuotaParaParticipar, premioAplicado, premioPendiente, presupuestosDelPremio } from './recomendaciones';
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
  pendiente: 'Quien recomienda ya tenía un descuento sin utilizar.',
  limite_anual: 'Quien recomienda ya obtuvo un descuento este año.',
  no_participa: 'Quien recomienda no tiene una renovación anual activa.',
  al_corriente: 'Quien recomienda tiene una factura vencida: se concede cuando la pague.',
  devuelta: 'El alta se anuló o se devolvió.',
};

const anoMadrid = (ms: number): string => new Intl.DateTimeFormat('es-ES', { year: 'numeric', timeZone: 'Europe/Madrid' }).format(new Date(ms));
const nif = (v: string | null | undefined): string => (v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^ES(?=.{9}$)/, '');
const correo = (v: string | null | undefined): string => (v ?? '').trim().toLowerCase();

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

function mismoTitular(q: QuoteRow, recomendador: string): boolean {
  if (q.workspace_id === recomendador) return true;
  const ws = getWorkspace(recomendador);
  const suya = q.workspace_id ? getWorkspace(q.workspace_id) : undefined;
  const aceptado = safeParse<{ taxId?: string }>(q.acceptance ?? '{}', {});
  const suNif = nif(ws?.billing_tax_id);
  if (suNif && [aceptado.taxId, q.tax_id, suya?.billing_tax_id].some((n) => nif(n) === suNif)) return true;
  const suyos = new Set([ws?.billing_email, ...listWorkspaceUsers(recomendador).map((u) => u.email)].map(correo).filter(Boolean));
  return [q.email, suya?.billing_email].some((c) => suyos.has(correo(c)));
}

/** ¿Había pagado algo antes de este presupuesto, con esta cuenta u otra del mismo NIF? */
function yaEraCliente(q: QuoteRow): boolean {
  const suya = q.workspace_id ? getWorkspace(q.workspace_id) : undefined;
  const suNif = nif(safeParse<{ taxId?: string }>(q.acceptance ?? '{}', {}).taxId || q.tax_id || suya?.billing_tax_id);
  const suyas = negocioAll<{ id: string; billing_tax_id: string | null }>('SELECT id, billing_tax_id FROM workspaces')
    .filter((w) => w.id === q.workspace_id || (suNif !== '' && nif(w.billing_tax_id) === suNif))
    .map((w) => w.id);
  const propias = new Set([q.deposit_invoice_id, q.balance_invoice_id]);
  return suyas.some((ws) =>
    negocioAll<{ id: string }>(
      "SELECT id FROM workspace_invoices WHERE workspace_id = ? AND status = 'paid' AND total_cents > 0 AND paid_at < ?",
      ws,
      q.paid_at ?? Date.now(),
    ).some((f) => !propias.has(f.id)),
  );
}

type Resultado = { estado: 'concedida' } | { estado: 'espera'; motivo: string } | { estado: 'descartada'; motivo: string };

function evaluar(r: RecomendacionRow, q: QuoteRow, ahora: number): Resultado {
  const { productosWeb } = ajustesRecomendaciones();
  const no = (motivo: string): Resultado => ({ estado: 'descartada', motivo });
  if (!acceptedContent(q).lines.some((l) => !!l.productId && productosWeb.includes(l.productId))) return no('producto');
  if (mismoTitular(q, r.workspace_id)) return no('mismo_titular');
  if (yaEraCliente(q)) return no('ya_cliente');
  if (!cuotaParaParticipar(r.workspace_id)) return no('no_participa');
  if (premioPendiente(r.workspace_id)) return no('pendiente');
  const otras = negocioAll<{ concedida_at: number }>("SELECT concedida_at FROM recomendaciones WHERE workspace_id = ? AND estado = 'concedida'", r.workspace_id);
  if (otras.some((o) => anoMadrid(o.concedida_at) === anoMadrid(ahora))) return no('limite_anual');
  if (workspaceOverdueCents(r.workspace_id, ahora) > 0) return { estado: 'espera', motivo: 'al_corriente' };
  return { estado: 'concedida' };
}

/** Pone al día una recomendación según cómo esté el alta del negocio recomendado. */
function repasar(id: string, ahora: number): void {
  transaction(() => {
    const r = negocioGet<RecomendacionRow>('SELECT * FROM recomendaciones WHERE id = ?', id);
    const q = r?.quote_id ? getQuote(r.quote_id) : null;
    if (!r || !q) return;
    if (r.estado === 'concedida') {
      if (!premioAplicado(r) && facturasDelAlta(q).some(devuelta)) {
        const enviados = presupuestosDelPremio(r);
        negocioRun("UPDATE recomendaciones SET estado = 'anulada', motivo = 'devuelta', cerrada_at = ? WHERE id = ?", ahora, id);
        auditSystem('recomendacion_anulada', 'devuelta', { type: 'workspace', id: r.workspace_id });
        // El cliente ya no puede aceptar esa versión (`acceptQuote`): hay que enviarle otra.
        for (const e of enviados) {
          insertAlert({
            severity: 'warning',
            type: 'recomendacion_anulada',
            workspace_id: r.workspace_id,
            title: `Reenvía el presupuesto ${e.number}`,
            message: 'Lleva un descuento por recomendación que ha quedado anulado, porque el alta recomendada se devolvió. El cliente no puede aceptarlo hasta que reciba la versión nueva, sin el descuento.',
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
    negocioRun("UPDATE recomendaciones SET estado = 'concedida', motivo = NULL, concedida_at = ? WHERE id = ?", ahora, id);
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
