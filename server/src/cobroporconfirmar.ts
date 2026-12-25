/**
 * Pagos que quizá ya se han hecho y todavía no constan. Antes de suspender o
 * cancelar una cuenta por impago se mira aquí: cortar a quien ha pagado es peor
 * que esperar unos días y avisar a la administración para que lo compruebe.
 */
import { negocioGet } from './db';
import { pendienteDeFactura } from './saldofacturas';
import { sesionPorConsultar } from './sesionesstripe';
import { ingresosPorResolver, transferenciasAlDia, transferenciasRecientes } from './transferencias';
import type { InvoiceRow } from './types';

/**
 * Lo que se espera a una transferencia que el cliente dice haber hecho. Días
 * naturales: ordenada el Jueves Santo por la tarde, llega seis días después.
 */
export const ESPERA_TRANSFERENCIA_MS = 7 * 86_400_000;

/**
 * ¿Se han mirado hace un momento el banco y Stripe para estas facturas? `esperar`:
 * todavía no (el servidor acaba de volver, o ha fallado una lectura) y no se decide
 * nada hasta la próxima. `parada`: llevan más de un día sin leerse; se sigue
 * reclamando, pero no se corta (`pagoPorConfirmar`) y se avisa a la administración.
 */
export function lecturaDeCobros(facturas: readonly InvoiceRow[], nowMs = Date.now()): 'reciente' | 'esperar' | 'parada' {
  const tarjeta = facturas.map((f) => sesionPorConsultar(f, nowMs));
  if (!transferenciasAlDia(nowMs) || tarjeta.includes('parada')) return 'parada';
  return transferenciasRecientes(nowMs) && !tarjeta.includes('esperar') ? 'reciente' : 'esperar';
}

/** Por qué no se puede dar por impagada alguna de estas facturas, en una frase, o null. */
export function pagoPorConfirmar(facturas: readonly InvoiceRow[], nowMs = Date.now()): string | null {
  if (!transferenciasAlDia(nowMs)) return 'la lectura de los ingresos de Qonto falla desde hace más de un día';
  for (const f of facturas) {
    const nombre = f.number ?? f.id;
    if (sesionPorConsultar(f, nowMs)) return `Stripe no responde desde hace más de un día y no es posible comprobar si la factura ${nombre} está pagada`;
    if (f.stripe_pending_session) return `Stripe tiene un pago de la factura ${nombre} en curso o sin conciliar`;
    const recibido = ingresosPorResolver(f.id).reduce((s, i) => s + i.importe_cents, 0);
    // Un pago de menos no detiene nada: el resto se sigue debiendo.
    if (recibido > 0 && recibido >= pendienteDeFactura(f)) return `se ha recibido una transferencia para la factura ${nombre} que no cuadra y cubre lo pendiente`;
    // La del pago al aceptar se notifica en su presupuesto.
    const avisada =
      f.transfer_notified_at ??
      negocioGet<{ t: number | null }>('SELECT transfer_notified_at AS t FROM quotes WHERE deposit_invoice_id = ? LIMIT 1', f.id)?.t;
    if (avisada && nowMs - avisada < ESPERA_TRANSFERENCIA_MS) return `el cliente ha notificado hace menos de siete días la transferencia de la factura ${nombre}`;
  }
  return null;
}
