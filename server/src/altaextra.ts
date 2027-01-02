/**
 * El presupuesto aparte de un alta (el sobrecoste de un nombre o «Dominio
 * nuevo») que el cliente no llega a pagar. Sin esto, el alta esperaba para
 * siempre un pago que ya no puede llegar y el cliente no podía elegir otra cosa.
 *
 * Al cerrarse ese presupuesto, el alta vuelve a donde estaba: con otro nombre
 * por elegir si era un sobrecoste, o a la pregunta del dominio si era uno nuevo.
 * No se compra, cobra ni borra nada.
 */
import { fireWorkspaceAlert } from './alerts';
import type { AltaRow } from './altaweb';
import { negocioAll, negocioGet, negocioRun, transaction } from './db';
import { QuoteRow, getQuote } from './quotes';
import { id as newId } from './util';

/** Lo que tarda, como mucho, en crearse el presupuesto tras reservar el nombre. */
const MARGEN_CREACION_MS = 10 * 60_000;

const MOTIVO: Partial<Record<QuoteRow['status'], string>> = {
  cancelled: 'se ha cancelado',
  rejected: 'rechazado por el cliente',
  expired: 'ha caducado',
};

/** ¿Puede llegar todavía el pago? Si no, por qué. */
function motivoDeCierre(a: AltaRow, now: number): string | null {
  const q = a.extra_quote_id ? getQuote(a.extra_quote_id) : null;
  if (!q) return now - a.updated_at > MARGEN_CREACION_MS ? 'no se ha llegado a crear' : null;
  // Un corte entre crearlo y enviarlo lo deja en borrador: el cliente nunca lo ha recibido.
  if (q.status === 'draft' && now - a.updated_at > MARGEN_CREACION_MS) return 'no se ha llegado a enviar';
  return q.paid_at ? null : (MOTIVO[q.status] ?? null);
}

/** Enlace del presupuesto mientras quede algo por hacer en él: aceptarlo o pagarlo. */
export function extraPendiente(a: AltaRow): QuoteRow | null {
  if (a.estado !== 'esperando_pago_extra' || !a.extra_quote_id) return null;
  const q = getQuote(a.extra_quote_id);
  return q && !q.paid_at && !MOTIVO[q.status] ? q : null;
}

/** Devuelve a su paso anterior las altas cuyo presupuesto aparte se ha cerrado sin pagar. */
export function liberarPagosExtra(now = Date.now()): number {
  let liberadas = 0;
  for (const a of negocioAll<AltaRow>("SELECT * FROM altas_web WHERE estado = 'esperando_pago_extra'")) {
    const motivo = motivoDeCierre(a, now);
    if (!motivo) continue;
    const eraSobrecoste = !!a.dominio;
    const numero = a.extra_quote_id ? (getQuote(a.extra_quote_id)?.number ?? '') : '';
    const hecho = transaction(() => {
      // El alta vuelve a escribir al cliente (`recordatorio_at` vacío) y, si no
      // contesta, manda un solo recordatorio antes de avisar a una persona.
      const n = negocioRun(
        `UPDATE altas_web SET estado = 'esperando_dominio', modo = ?, dominio = NULL, dominio_pedido = NULL, extra_quote_id = NULL, extension = CASE WHEN ? THEN extension END,
                siguiente_at = ?, recordatorio_at = NULL, recordatorios = 1, intentos = 0, ultimo_error = NULL, updated_at = ?
          WHERE id = ? AND estado = 'esperando_pago_extra' AND extra_quote_id IS ?`,
        eraSobrecoste ? 'nuevo' : 'pendiente',
        // La terminación era la de ese presupuesto: sin pagarlo, puede solicitar otra.
        eraSobrecoste ? 1 : 0,
        now,
        now,
        a.id,
        a.extra_quote_id,
      );
      if (n !== 1) return false;
      negocioRun(
        'INSERT INTO altas_web_eventos (id, alta_id, tipo, mensaje, created_at) VALUES (?, ?, ?, ?, ?)',
        newId('ave'),
        a.id,
        'extra_cerrado',
        `El presupuesto ${eraSobrecoste ? `del sobrecoste de ${a.dominio}` : 'del dominio nuevo'}${numero ? ` (${numero})` : ''} ${motivo}: el cliente vuelve a elegir.`,
        now,
      );
      return true;
    });
    if (hecho) liberadas++;
  }
  return liberadas;
}

/**
 * Se ha cobrado un dominio que ningún alta espera: se pagó tarde, el alta se
 * canceló o el presupuesto se hizo a mano. No se compra nada: se avisa siempre,
 * porque el cliente ya ha pagado. El dominio que va en el presupuesto del alta
 * no cuenta: de ese se ocupa ella. Devuelve si ha avisado.
 */
export function avisarExtraTardio(quoteId: string): boolean {
  const q = getQuote(quoteId);
  if (!q?.workspace_id) return false;
  if (negocioGet("SELECT 1 FROM altas_web WHERE quote_id = ? AND estado <> 'cancelada'", quoteId)) return false;
  // Va en el presupuesto de un alta que todavía no ha empezado.
  if (negocioGet("SELECT 1 FROM provision_jobs WHERE quote_id = ? AND kind IN ('web', 'tienda', 'mailboxes') AND status = 'pending'", quoteId)) return false;
  const a = negocioGet<{ id: string }>('SELECT id FROM altas_web WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1', q.workspace_id);
  fireWorkspaceAlert({
    severity: 'critical',
    workspaceId: q.workspace_id,
    type: 'quote_alta_extra_tardio',
    title: `Cobro de un dominio sin alta en curso: ${q.number}`,
    message: `${q.customer_name} ha pagado un presupuesto de dominio que no corresponde a ningún alta en curso. No se ha comprado ningún dominio.`,
    explanation: 'Revisa el alta y acuerda con el cliente el nombre o la devolución del importe.',
    dedupeKey: `${a ? `alta_web:${a.id}` : 'dominio'}:extra_tardio:${q.id}`,
  });
  return true;
}
