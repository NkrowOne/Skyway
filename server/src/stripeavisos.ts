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
import { cobroDeFactura } from './cobroprevisto';
import { fireAlert, fireWorkspaceAlert } from './alerts';
import { auditSystem } from './audit';
import { getStripeKeyMode } from './company';
import { fechaCorreo } from './brandmail';
import { claveReclamacionPerdida } from './cobroretirado';
import { getInvoice, getWorkspace, negocioGet, negocioRun, resolveAlertsByDedupe } from './db';
import { pagadaPorDomiciliacion, retirarDomiciliacionDevuelta } from './tarjetaguardada';

/** Eventos de Stripe que solo avisan. */
export const EVENTOS_AVISO_STRIPE = [
  'charge.refunded',
  'charge.dispute.created',
  'charge.dispute.closed',
  'payment_intent.partially_funded',
  'cash_balance.funds_available',
] as const;

export function esEventoAvisoStripe(tipo: unknown): tipo is (typeof EVENTOS_AVISO_STRIPE)[number] {
  return typeof tipo === 'string' && (EVENTOS_AVISO_STRIPE as readonly string[]).includes(tipo);
}

/** Importe en la unidad mínima de Stripe a texto legible (2 decimales; las monedas sin decimales son raras aquí). */
export function importe(cantidad: unknown, moneda: unknown): string {
  if (typeof cantidad !== 'number') return 'importe desconocido';
  const m = typeof moneda === 'string' ? moneda.toUpperCase() : '';
  const cifra = new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cantidad / 100);
  return m ? `${cifra}\u00a0${m === 'EUR' ? '€' : m}` : cifra;
}

/** El motivo que da el titular a su banco. Stripe envía un código en inglés, y alguno más que aquí no dice nada. */
const MOTIVOS_RECLAMACION: ReadonlyMap<string, string> = new Map([
  ['fraudulent', 'pago no reconocido'],
  ['duplicate', 'cobro duplicado'],
  ['product_not_received', 'servicio no recibido'],
  ['product_unacceptable', 'servicio no conforme'],
  ['subscription_canceled', 'suscripción cancelada'],
  ['unrecognized', 'cargo no reconocido'],
  ['credit_not_processed', 'devolución no recibida'],
]);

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

/**
 * El cobro que pagó la factura ya no es seguro: lo que gasta contando con él lo mira antes (`estadoDelCobro`). Uno
 * duplicado que se devuelve no es el que la pagó, y no cambia nada.
 */
function anotarDevolucion(facturaId: string, pago: string | null): void {
  negocioRun(
    `UPDATE stripe_cobros SET retirado = 'devolucion' WHERE session_id = (SELECT stripe_session_id FROM workspace_invoices WHERE id = ?)
       AND (payment_intent_id IS NULL OR ? IS NULL OR payment_intent_id = ?)`,
    facturaId, pago, pago,
  );
}

function anotarReclamacion(cargo: string | null, pago: string | null, como: 'reclamacion' | 'perdida' | null): void {
  negocioRun("UPDATE stripe_cobros SET retirado = ? WHERE (charge_id = ? OR payment_intent_id = ?) AND retirado IS NOT 'devolucion'", como, cargo, pago);
}

/** Factura que se pagó con ese cargo. Una disputa no trae los metadatos: se busca en los cobros ya cuadrados. */
function facturaDelCargo(cargo: string | null, pago: string | null): { id: string; numero: string; workspaceId: string } | null {
  if (!cargo && !pago) return null;
  const cobro = negocioGet<{ invoice_id: string }>('SELECT invoice_id FROM stripe_cobros WHERE charge_id = ? OR payment_intent_id = ?', cargo, pago);
  return facturaDe(cobro && { invoiceId: cobro.invoice_id });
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
      if (factura) anotarDevolucion(factura.id, texto(obj.payment_intent));
      const ref = factura ? `la factura ${factura.numero}` : `el cargo ${texto(obj.id) ?? '?'} (sin factura de Skyway)`;
      lanzar(
        {
          type: 'stripe_devolucion',
          title: 'Devolución en Stripe',
          message: `Se ha devuelto ${importe(obj.amount_refunded, obj.currency)} de ${importe(obj.amount, obj.currency)} cobrados por ${ref}.`,
          explanation:
            'La factura sigue marcada como pagada y el servicio sigue activo. Si la devolución se debe a una baja o a un descuento, emite una factura rectificativa. Si corrige un cobro duplicado, la factura no cambia.',
          dedupeKey: `stripe:devolucion:${eventId}`,
          workspaceId: factura?.workspaceId ?? cuentaDeCliente(obj.customer),
        },
        'stripe_refund',
      );
      return;
    }
    case 'charge.dispute.created':
    case 'charge.dispute.closed': {
      const cargo = texto(obj.charge);
      const factura = facturaDelCargo(cargo, texto(obj.payment_intent));
      const quien = (factura && getWorkspace(factura.workspaceId)?.name) || null;
      const ref = factura ? `de la factura ${factura.numero}` : `del cargo ${cargo ?? '?'} (sin factura de Skyway)`;
      const abierta = `stripe:disputa:${texto(obj.id) ?? eventId}`;
      const comun = { type: 'stripe_disputa', workspaceId: factura?.workspaceId ?? null };
      anotarReclamacion(cargo, texto(obj.payment_intent), event.type === 'charge.dispute.created' ? 'reclamacion' : obj.status === 'lost' ? 'perdida' : null);
      if (event.type === 'charge.dispute.closed') {
        // Ganada, o cerrada sin llegar a reclamación: el dinero sigue en su sitio y no queda nada por hacer.
        resolveAlertsByDedupe(abierta);
        if (obj.status !== 'lost') {
          auditSystem('stripe_dispute_closed', `${factura ? `factura ${factura.numero}` : `cargo ${cargo ?? '?'}`} · ${texto(obj.status) ?? 'sin estado'}`);
          return;
        }
        lanzar(
          {
            ...comun,
            title: 'Reclamación perdida en Stripe',
            message: `El banco ha resuelto a favor ${quien ? `de ${quien}` : 'del titular'}. Stripe ha devuelto ${importe(obj.amount, obj.currency)} ${ref}.`,
            explanation: factura
              ? 'La factura sigue marcada como pagada y el servicio sigue activo. Si el servicio se ha prestado y el importe es correcto, la factura no cambia: registra el cobro retirado en Contabilidad → Facturas y solicita el pago por transferencia, sin emitir otra factura. Si el servicio se anula o cambia el precio, emite una factura rectificativa.'
              : 'El cargo no corresponde a ninguna factura de Skyway. Revísalo en el panel de Stripe (Pagos → Disputas).',
            dedupeKey: cargo ? claveReclamacionPerdida(cargo) : `${abierta}:perdida`,
          },
          'stripe_dispute_lost',
        );
        return;
      }
      if (factura && pagadaPorDomiciliacion(factura.id)) {
        retirarDomiciliacionDevuelta(cobroDeFactura(factura.id)?.tarjeta_id ?? null);
        lanzar(
          {
            ...comun,
            title: 'Cobro domiciliado devuelto',
            message: `El banco ${quien ? `de ${quien}` : 'del titular'} ha devuelto el cobro de ${importe(obj.amount, obj.currency)} ${ref}.`,
            explanation:
              'Un adeudo se puede devolver sin motivo durante 8 semanas y la devolución no se puede recurrir. Si el servicio se ha prestado, registra el cobro retirado en Contabilidad → Facturas: el cliente recibe un correo y tiene 7 días para pagar de otra forma.',
            dedupeKey: abierta,
          },
          'stripe_dispute',
        );
        return;
      }
      const limite = obj.evidence_details?.due_by;
      // Una consulta (`warning_…`) aún no retiene dinero, pero sin respuesta acaba en reclamación.
      const consulta = texto(obj.status)?.startsWith('warning_') ?? false;
      lanzar(
        {
          ...comun,
          title: consulta ? 'Consulta del banco sobre un cobro de Stripe' : 'Reclamación de un cobro en Stripe',
          message: [
            consulta
              ? `El banco ${quien ? `de ${quien}` : 'del titular'} ha solicitado información sobre el pago de ${importe(obj.amount, obj.currency)} ${ref}.`
              : `${quien ?? 'El titular'} ha reclamado a su banco el pago de ${importe(obj.amount, obj.currency)} ${ref}.`,
            `Motivo: ${MOTIVOS_RECLAMACION.get(texto(obj.reason) ?? '') ?? 'sin especificar'}.`,
            ...(typeof limite === 'number' ? [`Puedes responder hasta el ${fechaCorreo(limite * 1000)}.`] : []),
          ].join(' '),
          explanation: `${
            consulta
              ? 'Stripe no ha retenido el importe. Sin una respuesta, la consulta puede convertirse en una reclamación.'
              : 'Stripe retiene el importe hasta que se resuelva la reclamación. Si no respondes a tiempo, el importe se pierde.'
          } Envía las pruebas en el panel de Stripe (Pagos → Disputas).`,
          dedupeKey: abierta,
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
            'La factura sigue pendiente. Solicita al cliente que transfiera el importe pendiente a la misma cuenta, o ajusta el cobro en el panel de Stripe.',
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
    message: `Stripe ha enviado un aviso ${aviso} y la clave guardada es ${clave}. No se ha registrado ningún cobro.`,
    explanation: 'La clave secreta y el secreto del webhook tienen que ser del mismo modo. Revísalos en Contabilidad → Ajustes y comprueba en Stripe si hay un pago por registrar.',
    dedupeKey: `stripe:modo:${aviso}`,
  });
}
