/**
 * Saber si una clave sigue valiendo pidiendo algo que solo se lee: no gasta, no
 * envía y no cambia nada. Lo usan las filas de `conexiones.ts`.
 */

/** El servicio ha respondido que no: la clave no es válida o no tiene permiso. Esperar no lo arregla. */
export class ClaveRechazada extends Error {}

const TIMEOUT_MS = 10_000;

interface Opciones {
  headers?: Record<string, string>;
  /** Con qué códigos dice ese servicio que la clave no vale. */
  rechazo?: readonly number[];
  /** Códigos de error que aun así demuestran que la clave vale. */
  admite?: readonly number[];
  /** Lo que contesta a una clave con permisos limitados, que también vale. */
  limitada?: RegExp;
}

/**
 * GET a `url`. Lanza `ClaveRechazada` si el servicio rechaza la clave y otro
 * error si no contesta bien. El mensaje nunca lleva la dirección ni la
 * respuesta: la de Telegram lleva el token.
 */
export async function probarClave(servicio: string, url: string, { headers = {}, rechazo = [401, 403], admite = [], limitada }: Opciones = {}): Promise<void> {
  let res: Response;
  try {
    // Una redirección no se sigue: llevaría la clave a otra dirección.
    res = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new Error(`${servicio} no ha respondido.`);
  }
  const valida = res.ok || admite.includes(res.status) || !!limitada?.test(await res.text().catch(() => ''));
  if (!res.bodyUsed) await res.body?.cancel().catch(() => undefined);
  if (valida) return;
  if (rechazo.includes(res.status)) throw new ClaveRechazada(`${servicio} ha rechazado la clave.`);
  throw new Error(`${servicio} ha respondido con un error (${res.status}).`);
}
