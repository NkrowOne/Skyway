/**
 * Planes de correo de los clientes de Mailway: lo que necesita el
 * aprovisionamiento (`provision.ts`) y el lanzamiento de clientes y que
 * `mailway.ts` no tenía. Va aparte para no tocar el cliente HTTP compartido.
 *
 * Cambiar el plan es la ruta de administración de Mailway
 * `PATCH /api/clients/:id { planId }` (responde `409 plan_below_usage` si el
 * plan nuevo se queda por debajo del uso del cliente).
 */
import { MailwayClient, MailwayError, MailwayPlan, mailwayFetch } from './mailway';

const enc = encodeURIComponent;

/** Planes de correo de Mailway con un plazo propio (para pantallas que esperan la respuesta). */
export async function listMailPlansWithin(timeoutMs: number): Promise<MailwayPlan[]> {
  const res = await mailwayFetch<{ plans?: MailwayPlan[] }>('/api/plans', { timeoutMs });
  return Array.isArray(res.plans) ? res.plans : [];
}

/** Cliente de Mailway con su plan y su uso, como lo devuelve su listado de administración. */
export interface MailwayClientConUso extends MailwayClient {
  plan?: Partial<MailwayPlan> | null;
  usage?: { domains?: number; mailboxes?: number; aliases?: number; apiKeys?: number; messagesLast30d?: number } | null;
}

/**
 * Todos los clientes de Mailway con su plan y su uso en una sola llamada, con
 * un plazo propio: para el resumen de correo de todas las cuentas, que no puede
 * preguntar cliente a cliente.
 */
export async function listClientsConUsoWithin(timeoutMs: number): Promise<MailwayClientConUso[]> {
  const res = await mailwayFetch<{ clients?: MailwayClientConUso[] }>('/api/clients', { timeoutMs });
  return Array.isArray(res.clients) ? res.clients : [];
}

/** Pone al cliente de Mailway ese plan. Idempotente: el mismo plan otra vez no cambia nada. */
export async function setClientPlan(clientId: string, planId: string): Promise<void> {
  const res = await mailwayFetch<{ client?: { id?: unknown; planId?: unknown } }>(`/api/clients/${enc(clientId)}`, {
    method: 'PATCH',
    body: { planId },
  });
  if (!res.client || res.client.id !== clientId || res.client.planId !== planId) {
    throw new MailwayError('http', 'Mailway no ha confirmado el plan del cliente cuyo plan se ha cambiado.', 502);
  }
}

/**
 * Dice a Mailway cuántos buzones tiene contratados el cliente (`null` = manda su
 * plan). Solo con `features.buzonesContratados`: un Mailway anterior ignora el dato.
 */
export async function setClientContratados(clientId: string, n: number | null): Promise<MailwayClientConUso> {
  const res = await mailwayFetch<{ client?: MailwayClientConUso }>(`/api/clients/${enc(clientId)}`, { method: 'PATCH', body: { buzonesContratados: n } });
  if (!res.client || res.client.id !== clientId || (res.client.buzonesContratados ?? null) !== n) {
    throw new MailwayError('http', 'Mailway no ha confirmado los buzones contratados del cliente.', 502);
  }
  return res.client;
}
