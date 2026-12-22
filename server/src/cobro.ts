/**
 * Métodos de cobro y el proveedor de cada uno. Es el único sitio que sabe qué
 * proveedor hay detrás de cada forma de pago; quien enseña cómo pagar (el
 * Área de clientes, la web de Nubimio) pregunta aquí en vez de mirar las
 * claves de cada proveedor.
 *
 * - Tarjeta: Stripe (Checkout), si hay clave. Con la de pruebas, solo en las
 *   cuentas de prueba (`stripeDisponible`).
 * - Transferencia: a la cuenta propia del perfil fiscal (IBAN español). Con
 *   Qonto conectado, el cobro se concilia solo (`transferencias.ts`); sin él,
 *   lo registra una persona. La transferencia por Stripe (IBAN virtual
 *   extranjero) ya no se ofrece.
 */
import { getBillingProfile, stripeDisponible } from './company';
import { qontoConectado } from './qonto';

export interface MetodosDeCobro {
  tarjeta: { proveedor: 'stripe' | null; disponible: boolean };
  transferencia: { proveedor: 'qonto' | 'manual'; disponible: boolean; conciliacionAutomatica: boolean };
}

export function metodosDeCobro(): MetodosDeCobro {
  const tarjeta = stripeDisponible();
  const iban = !!getBillingProfile().iban.trim();
  const qonto = qontoConectado();
  return {
    tarjeta: { proveedor: tarjeta ? 'stripe' : null, disponible: tarjeta },
    transferencia: { proveedor: qonto ? 'qonto' : 'manual', disponible: iban, conciliacionAutomatica: iban && qonto },
  };
}
