/**
 * Quién ha contratado soporte prioritario (respuesta en 4 horas laborables,
 * Eduardo, 25-12-2026). Manda la cuota de la cuenta: si se cancela o se pausa
 * por impago, sus peticiones dejan de salir marcadas.
 */
import { getProduct, listSubscriptions } from './db';
import { PRODUCTO_SOPORTE_PRIORITARIO } from './nombrescatalogo';

export const MARCA_PRIORITARIO = 'Prioritario · ';

export function tieneSoportePrioritario(workspaceId: string | null): boolean {
  if (!workspaceId) return false;
  return listSubscriptions(workspaceId).some((s) => s.status === 'active' && getProduct(s.product_id)?.name === PRODUCTO_SOPORTE_PRIORITARIO);
}

/** `cuentas` de un correo recibido: «,id1,id2,», o null. */
export function algunaConSoportePrioritario(cuentas: string | null): boolean {
  return (cuentas ?? '').split(',').some((id) => tieneSoportePrioritario(id || null));
}

/**
 * El asunto de una solicitud, con la marca si le corresponde. La que escriba
 * quien la envía se quita: la marca solo la pone Skyway.
 */
export function asuntoConPrioridad(asunto: string, prioritaria: boolean): string {
  const limpio = asunto.replace(/^(\s*prioritari[oa]\s*[·:|-]\s*)+/i, '');
  return prioritaria ? `${MARCA_PRIORITARIO}${limpio}` : limpio;
}
