/**
 * Cobro retirado: el banco ha devuelto al cliente el dinero de una factura pagada
 * (reclamación de tarjeta perdida o transferencia devuelta). Encargo de Finanzas
 * n.º 15.
 *
 * - Perder el cobro no cambia la factura: conserva su número, su contenido y el IVA
 *   declarado. Vuelve a estar pendiente, con un plazo nuevo, y desde ahí es como
 *   cualquier otra: enlace de pago, transferencia, avisos de vencimiento e impago.
 *   Emitir otra factura declararía el IVA dos veces.
 * - Lo registra siempre una persona, nunca el aviso de Stripe: a veces lo que
 *   corresponde es rectificar, y un cobro duplicado que se devuelve no se reclama.
 * - Solo el cobro entero. De uno retirado en parte no se sabe qué queda pagado: no
 *   se cambia nada y se dice.
 */
import { getInvoice, listRectificationsOf, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, transaction, updateInvoice } from './db';
import { diaMadrid, inicioDiaMadrid } from './fechamadrid';
import type { InvoiceRow, PaymentMethod } from './types';
import { id as nuevoId, now } from './util';

export const MOTIVOS_RETIRADA = ['reclamacion', 'transferencia_devuelta'] as const;
export type MotivoRetirada = (typeof MOTIVOS_RETIRADA)[number];

/** Plazo para volver a pagar (regla de impago de Finanzas). */
const PLAZO_MS = 7 * 86_400_000;

/** Con qué se había pagado lo que devuelve el banco. El efectivo no lo devuelve nadie. */
const FORMAS: Record<MotivoRetirada, readonly PaymentMethod[]> = {
  reclamacion: ['stripe', 'card'],
  transferencia_devuelta: ['bank_transfer', 'stripe', 'other'],
};

export interface CobroRetiradoRow {
  id: string;
  invoice_id: string;
  workspace_id: string;
  motivo: MotivoRetirada;
  importe_cents: number;
  cobrado_at: number;
  payment_method: PaymentMethod | null;
  stripe_session_id: string | null;
  rectificativas: string;
  vencimiento_anterior: number | null;
  retirado_at: number;
  created_at: number;
}

/** Cobros retirados de una factura, del primero al último. */
export function cobrosRetiradosDe(invoiceId: string): CobroRetiradoRow[] {
  return negocioAll<CobroRetiradoRow>('SELECT * FROM cobros_retirados WHERE invoice_id = ? ORDER BY created_at, rowid', invoiceId);
}

/** ¿El dinero de esta sesión de Stripe ya volvió al cliente? Stripe la sigue dando por pagada. */
export function sesionRetirada(sessionId: string): boolean {
  return !!negocioGet('SELECT 1 FROM cobros_retirados WHERE stripe_session_id = ?', sessionId);
}

/** Los cobros retirados de estas sesiones de Stripe, para el cuadre. */
export function retiradosPorSesion(sesiones: string[]): Map<string, CobroRetiradoRow> {
  if (sesiones.length === 0) return new Map();
  const filas = negocioAll<CobroRetiradoRow>('SELECT * FROM cobros_retirados WHERE stripe_session_id IN (SELECT value FROM json_each(?))', JSON.stringify(sesiones));
  return new Map(filas.map((f) => [f.stripe_session_id!, f]));
}

/** El vencimiento que se imprimió al emitir la factura: el plazo nuevo no cambia su PDF. */
export function vencimientoImpreso(inv: Pick<InvoiceRow, 'id' | 'due_at'>): number | null {
  const primero = cobrosRetiradosDe(inv.id)[0];
  return primero ? primero.vencimiento_anterior : inv.due_at;
}

/**
 * Las rectificativas que se saldaron con la factura: un abono ya descontado o
 * devuelto y un aumento cobrado a la vez. Un aumento cobrado aparte es otro cobro.
 */
function saldadasCon(inv: InvoiceRow): InvoiceRow[] {
  return listRectificationsOf(inv.id).filter((r) => r.status === 'paid' && (r.total_cents < 0 || r.paid_at === inv.paid_at));
}

/** Lo que queda en la empresa del cobro de una factura pagada, en céntimos. */
export function cobroVigente(inv: InvoiceRow): number {
  if (inv.status !== 'paid') return 0;
  return saldadasCon(inv).reduce((suma, r) => suma + r.total_cents, inv.total_cents);
}

/**
 * ¿Se puede gastar contando con este cobro? Una devolución no borra que se pagó, así que no basta con mirar si está
 * pagada. `devuelto`: anulada o abonada entera. `en_duda`: abonada en parte, devuelta en Stripe o reclamada al banco;
 * lo decide una persona.
 */
export type EstadoCobro = 'firme' | 'sin_cobrar' | 'devuelto' | 'en_duda';

export function estadoDelCobro(inv: InvoiceRow): EstadoCobro {
  if (inv.status === 'void') return 'devuelto';
  const abonado = listRectificationsOf(inv.id).reduce((suma, r) => suma + Math.min(0, r.total_cents), 0);
  if (abonado < 0) return inv.total_cents + abonado <= 0 ? 'devuelto' : 'en_duda';
  if (inv.status !== 'paid') return 'sin_cobrar';
  return negocioGet('SELECT 1 FROM stripe_cobros WHERE session_id = ? AND retirado IS NOT NULL', inv.stripe_session_id) ? 'en_duda' : 'firme';
}

export type ResultadoRetirada =
  | { ok: true; invoice: InvoiceRow; repetido: boolean }
  | { ok: false; status: 400 | 409; code: string; error: string };

/** Del día se guarda su último instante, para que en el historial vaya detrás del cobro; de hoy, el actual. */
function finDelDia(dia: string): number {
  const [anio, mes, d] = dia.split('-').map(Number);
  return Math.min(inicioDiaMadrid(anio, mes, d + 1) - 1, now());
}

/**
 * Registra que el banco ha retirado el cobro de una factura y la deja pendiente,
 * con vencimiento a siete días. Todo de una vez. Repetirlo no hace nada más. `dia` es
 * el de Madrid, AAAA-MM-DD.
 */
export function registrarCobroRetirado(invoiceId: string, datos: { motivo: MotivoRetirada; importeCents: number; dia: string }, dinero: (cents: number) => string): ResultadoRetirada {
  const no = (code: string, error: string, status: 400 | 409 = 409): ResultadoRetirada => ({ ok: false, status, code, error });
  return transaction(() => {
    const inv = getInvoice(invoiceId)!;
    if (inv.status !== 'paid') {
      const ultimo = cobrosRetiradosDe(inv.id).at(-1);
      // La misma petición otra vez (la respuesta se perdió): ya está hecho.
      if (inv.status === 'issued' && ultimo && ultimo.motivo === datos.motivo && ultimo.importe_cents === datos.importeCents && diaMadrid(ultimo.retirado_at) === datos.dia) {
        return { ok: true, invoice: inv, repetido: true };
      }
      return no('invoice_not_paid', 'La factura no está cobrada: no hay ningún cobro que retirar.');
    }
    if (inv.invoice_type === 'rectificativa' || inv.total_cents <= 0) return no('not_applicable', 'El cobro retirado se registra en la factura original, no en una rectificativa.');
    if (!inv.payment_method || !FORMAS[datos.motivo].includes(inv.payment_method)) {
      return no('payment_method_mismatch', datos.motivo === 'reclamacion' ? 'La factura no se cobró con tarjeta.' : 'La factura no se cobró por transferencia.');
    }
    const cobrado = inv.paid_at ?? inv.issued_at ?? inv.created_at;
    if (datos.dia > diaMadrid(now())) return no('validation', 'La fecha no puede ser futura.', 400);
    if (datos.dia < diaMadrid(cobrado)) return no('validation', 'La fecha no puede ser anterior a la del cobro.', 400);
    const vigente = cobroVigente(inv);
    if (datos.importeCents !== vigente) {
      return no('amount_mismatch', `El cobro de esta factura es de ${dinero(vigente)}. Si el banco ha retirado otro importe, no se puede registrar aquí. Anota la diferencia en el cierre del mes.`);
    }

    const saldadas = saldadasCon(inv);
    negocioRun(
      `INSERT INTO cobros_retirados (id, invoice_id, workspace_id, motivo, importe_cents, cobrado_at, payment_method, stripe_session_id, rectificativas, vencimiento_anterior, retirado_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      nuevoId('crt'),
      inv.id,
      inv.workspace_id,
      datos.motivo,
      datos.importeCents,
      cobrado,
      inv.payment_method,
      inv.stripe_session_id,
      JSON.stringify(saldadas.map((r) => ({ id: r.id, paid_at: r.paid_at, payment_method: r.payment_method }))),
      inv.due_at,
      finDelDia(datos.dia),
      now(),
    );
    // Sus rectificativas vuelven a descontar (o a sumar) de lo pendiente, como antes del cobro.
    for (const r of saldadas) updateInvoice(r.id, { status: 'issued', paid_at: null, payment_method: null });
    // Sin la sesión cobrada: el enlace nuevo no puede ser el de un pago que ya se hizo.
    updateInvoice(inv.id, { status: 'issued', paid_at: null, payment_method: null, stripe_session_id: null, stripe_url: null, stripe_pending_session: null, due_at: now() + PLAZO_MS });
    // Los avisos de un impago anterior de esta factura no valen para suspender por este.
    negocioRun('DELETE FROM avisos_impago WHERE invoice_id = ?', inv.id);
    negocioRun('DELETE FROM recordatorios_impago WHERE invoice_id = ?', inv.id);
    // El aviso de la transferencia que se devolvió no dice nada del pago nuevo.
    negocioRun('UPDATE workspace_invoices SET transfer_notified_at = NULL WHERE id = ?', inv.id);
    negocioRun('UPDATE quotes SET transfer_notified_at = NULL WHERE deposit_invoice_id = ?', inv.id);
    resolverReclamacion(inv);
    return { ok: true, invoice: getInvoice(inv.id)!, repetido: false };
  });
}

/** El aviso de «Reclamación perdida» de esta factura ya está atendido. */
function resolverReclamacion(inv: InvoiceRow): void {
  if (!inv.stripe_session_id) return;
  const cobro = negocioGet<{ charge_id: string | null }>('SELECT charge_id FROM stripe_cobros WHERE session_id = ?', inv.stripe_session_id);
  if (cobro?.charge_id) resolveAlertsByDedupe(claveReclamacionPerdida(cobro.charge_id));
}

/** Clave del aviso de una reclamación perdida: por cargo, para encontrarlo al registrar el cobro retirado. */
export const claveReclamacionPerdida = (cargo: string): string => `stripe:reclamacion_perdida:${cargo}`;
