/**
 * Planes de correo de los clientes de Mailway: lo que necesita el
 * aprovisionamiento (`provision.ts`) y el lanzamiento de clientes y que
 * `mailway.ts` no tenía. Va aparte para no tocar el cliente HTTP compartido.
 *
 * Cambiar el plan es la ruta de administración de Mailway
 * `PATCH /api/clients/:id { planId }` (responde `409 plan_below_usage` si el
 * plan nuevo se queda por debajo del uso del cliente).
 */
import { MailwayError, MailwayPlan, mailwayFetch } from './mailway';

const enc = encodeURIComponent;

/** Planes de correo de Mailway con un plazo propio (para pantallas que esperan la respuesta). */
export async function listMailPlansWithin(timeoutMs: number): Promise<MailwayPlan[]> {
  const res = await mailwayFetch<{ plans?: MailwayPlan[] }>('/api/plans', { timeoutMs });
  return Array.isArray(res.plans) ? res.plans : [];
}

/** Pone al cliente de Mailway ese plan. Idempotente: el mismo plan otra vez no cambia nada. */
export async function setClientPlan(clientId: string, planId: string): Promise<void> {
  const res = await mailwayFetch<{ client?: { id?: unknown; planId?: unknown } }>(`/api/clients/${enc(clientId)}`, {
    method: 'PATCH',
    body: { planId },
  });
  if (!res.client || res.client.id !== clientId) {
    throw new MailwayError('http', 'La respuesta de Mailway no corresponde al cliente cuyo plan se ha cambiado.', 502);
  }
}
