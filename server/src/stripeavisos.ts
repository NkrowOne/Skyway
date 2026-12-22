/**
 * Avisos de Stripe sobre dinero que ya ha cobrado pero que la factura no
 * refleja: devoluciones, reclamaciones del titular de la tarjeta (disputas) y
 * transferencias por un importe distinto al facturado. Ninguno cambia el
 * estado de la factura: la rectificativa, la devolución o el nuevo cobro los
 * decide una persona. Solo avisan, con el tipo `stripe_…` que Pendientes
 * cuenta como «cobro de Stripe por revisar».
 *
 * El webhook ya ha verificado la firma. Del evento solo se leen ids, importes
 * y la factura que Skyway puso en los metadatos (`invoiceId`, en la sesión y
 * en el PaymentIntent); nunca datos de la tarjeta.
 */
import { fireAlert, fireWorkspaceAlert } from './alerts';
import { auditSystem } from './audit';
import { getStripeKeyMode } from './company';
import { getInvoice, negocioGet } from './db';

/** Eventos de Stripe que solo avisan. */
export const EVENTOS_AVISO_STRIPE = [
  'charge.refunded',
  'charge.dispute.created',
  'payment_intent.partially_funded',
  'cash_balance.funds_available',
] as const;

export function esEventoAvisoStripe(tipo: unknown): tipo is (typeof EVENTOS_AVISO_STRIPE)[number] {
  return typeof tipo === 'string' && (EVENTOS_AVISO_STRIPE as readonly string[]).includes(tipo);
}

/** Importe en la unidad mínima de Stripe a texto legible (2 decimales; las monedas sin decimales son raras aquí). */
function importe(cantidad: unknown, moneda: unknown): string {
  if (typeof cantidad !== 'number') return 'importe desconocido';
  const m = typeof moneda === 'string' ? moneda.toUpperCase() : '';
  return `${(cantidad / 100).toFixed(2).replace('.', ',')} ${m}`.trim();
}

function texto(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null;
}

/** Factura de Skyway citada en los metadatos, con su cuenta. */
function facturaDe(metadata: unknown): { id: string; numero: string; workspaceId: string } | null {
  const id = metadata && typeof metadata === 'object' ? texto((metadata as Record<string, unknown>).invoiceId) : null;
  const inv = id ? getInvoice(id) : undefined;
  return inv ? { id: inv.id, numero: inv.number ?? inv.id, workspaceId: inv.workspace_id } : null;
}

/** Cuenta de Skyway del cliente de Stripe (la transferencia lo guarda en `workspaces`). */
function cuentaDeCliente(customer: unknown): string | null {
  const id = texto(customer);
  if (!id) return null;
  return negocioGet<{ id: string }>('SELECT id FROM workspaces WHERE stripe_customer_id = ?', id)?.id ?? null;
}

interface Aviso {
  type: string;
  title: string;
  message: string;
  explanation: string;
  dedupeKey: string;
  workspaceId: string | null;
}

function lanzar(a: Aviso, auditoria: string): void {
  auditSystem(auditoria, a.message);
  if (a.workspaceId) {
    fireWorkspaceAlert({ severity: 'critical', workspaceId: a.workspaceId, type: a.type, title: a.title, message: a.message, explanation: a.explanation, dedupeKey: a.dedupeKey });
  } else {
    fireAlert({ severity: 'critical', type: a.type, title: a.title, message: a.message, explanation: a.explanation, dedupeKey: a.dedupeKey });
  }
}

/**
 * Trata un evento de aviso. El id del evento va en la clave de dedupe: un
 * reenvío del mismo evento no duplica el aviso, y dos devoluciones parciales
 * del mismo cargo dan dos avisos.
 */
export function avisoDeStripe(event: { id?: unknown; type: string; data?: { object?: unknown } }): void {
  const obj = (event.data?.object ?? {}) as Record<string, any>;
  const eventId = texto(event.id) ?? texto(obj.id) ?? 'sin-id';

  switch (event.type) {
    case 'charge.refunded': {
      const factura = facturaDe(obj.metadata);
      const ref = factura ? `la factura ${factura.numero}` : `el cargo ${texto(obj.id) ?? '?'} (sin factura de Skyway)`;
      lanzar(
        {
          type: 'stripe_devolucion',
          title: 'Devolución en Stripe',
          message: `Se ha devuelto ${importe(obj.amount_refunded, obj.currency)} de ${importe(obj.amount, obj.currency)} cobrados por ${ref}.`,
          explanation:
            'La factura sigue marcada como pagada y el servicio sigue activo. Si la devolución es definitiva, emite la factura rectificativa y decide si se suspende el servicio.',
          dedupeKey: `stripe:devolucion:${eventId}`,
          workspaceId: factura?.workspaceId ?? cuentaDeCliente(obj.customer),
        },
        'stripe_refund',
      );
      return;
    }
    case 'charge.dispute.created': {
      // La disputa no trae los metadatos del cargo: se cita por su cargo y PaymentIntent.
      const cargo = texto(obj.charge) ?? '?';
      lanzar(
        {
          type: 'stripe_disputa',
          title: 'Reclamación de un cobro en Stripe',
          message: `El titular ha reclamado ${importe(obj.amount, obj.currency)} del cargo ${cargo} (motivo: ${texto(obj.reason) ?? 'sin indicar'}).`,
          explanation:
            'Stripe retiene el importe hasta que se resuelva. Hay un plazo para responder con pruebas en el panel de Stripe (Pagos → Disputas); si no se responde, se pierde.',
          dedupeKey: `stripe:disputa:${eventId}`,
          workspaceId: null,
        },
        'stripe_dispute',
      );
      return;
    }
    case 'payment_intent.partially_funded': {
      const factura = facturaDe(obj.metadata);
      const falta = obj.next_action?.display_bank_transfer_instructions?.amount_remaining;
      const ref = factura ? `la factura ${factura.numero}` : `el pago ${texto(obj.id) ?? '?'} (sin factura de Skyway)`;
      lanzar(
        {
          type: 'stripe_transferencia_incompleta',
          title: 'Transferencia por menos importe del facturado',
          message: `Ha llegado una transferencia para ${ref}, pero faltan ${importe(falta, obj.currency)} de ${importe(obj.amount, obj.currency)}.`,
          explanation:
            'La factura sigue pendiente. Pide al cliente que transfiera el importe pendiente a la misma cuenta, o ajusta el cobro en el panel de Stripe.',
          dedupeKey: `stripe:incompleta:${eventId}`,
          workspaceId: factura?.workspaceId ?? cuentaDeCliente(obj.customer),
        },
        'stripe_partially_funded',
      );
      return;
    }
    case 'cash_balance.funds_available': {
      const disponible = obj.available && typeof obj.available === 'object' ? (obj.available as Record<string, unknown>) : {};
      const saldos = Object.entries(disponible)
        .filter(([, v]) => typeof v === 'number' && v > 0)
        .map(([moneda, v]) => importe(v, moneda));
      lanzar(
        {
          type: 'stripe_saldo_sin_aplicar',
          title: 'Dinero de una transferencia sin aplicar en Stripe',
          message: `El cliente ${texto(obj.customer) ?? '?'} tiene ${saldos.join(' y ') || 'saldo'} sin aplicar a ningún cobro (ha pagado de más o sin cobro abierto).`,
          explanation:
            'Stripe guarda ese dinero en el saldo del cliente y, si nadie lo aplica, intenta devolverlo a los 75 días. Aplícalo a un cobro abierto o devuélvelo desde el panel de Stripe.',
          dedupeKey: `stripe:saldo:${eventId}`,
          workspaceId: cuentaDeCliente(obj.customer),
        },
        'stripe_cash_balance',
      );
      return;
    }
  }
}

/**
 * Aviso firmado de un modo distinto al de la clave guardada: no se concilia. Con
 * la clave de pruebas y un cobro real hay dinero sin imputar; al revés, sobra un
 * secreto de webhook de pruebas.
 */
export function avisoDeOtroModo(event: { id?: unknown; type?: unknown; livemode?: unknown }): void {
  const aviso = event?.livemode === true ? 'real' : event?.livemode === false ? 'de prueba' : 'sin modo';
  const clave = getStripeKeyMode() === 'test' ? 'de pruebas' : 'real';
  const tipo = texto(event?.type) ?? 'sin tipo';
  auditSystem('stripe_aviso_otro_modo', `${texto(event?.id) ?? 'sin id'} · ${tipo} · aviso ${aviso}, clave ${clave}`);
  fireAlert({
    severity: aviso === 'real' ? 'critical' : 'warning',
    type: 'stripe_modo_distinto',
    title: 'Aviso de Stripe de otro modo',
    message: `Stripe ha enviado un aviso ${aviso} (${tipo}) y la clave guardada es ${clave}. No se ha registrado ningún cobro.`,
    explanation: 'La clave secreta y el secreto del webhook tienen que ser del mismo modo. Revísalos en Contabilidad → Ajustes y comprueba en Stripe si hay un pago por registrar.',
    dedupeKey: `stripe:modo:${aviso}`,
  });
}
