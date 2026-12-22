/**
 * Una cuenta suprimida (`supresion.ts`) no vuelve: ni se reactiva ni recibe
 * personas, proyectos, suscripciones o datos personales. Quien vuelve estrena
 * cuenta. Así, si en una cuenta suprimida aparecen datos, es que se ha
 * restaurado una copia, y volver a borrarlos nunca toca a un cliente activo
 * (Ciberseguridad, revisión de Skyway #231).
 *
 * La comprobación va en las funciones de `db.ts` por las que pasa toda alta,
 * no en cada ruta: una ruta nueva queda cubierta sin acordarse de ella.
 */
import { negocioGet } from './db';

export class CuentaSuprimidaError extends Error {
  readonly statusCode = 409;
  readonly code = 'account_erased';
  constructor() {
    super('Los datos de esta cuenta se han suprimido y no se puede volver a usar. Si el cliente vuelve, crea una cuenta nueva.');
  }
}

/** Datos personales y estado: lo único de la fila que no se puede volver a escribir. */
const CAMPOS_CERRADOS = ['name', 'billing_email', 'billing_tax_id', 'billing_address', 'contact_name', 'contact_phone', 'notes'];

export function cuentaSuprimida(workspaceId: string): boolean {
  return !!negocioGet('SELECT 1 AS n FROM supresiones WHERE workspace_id = ? LIMIT 1', workspaceId);
}

/** Lanza un 409 si la cuenta está suprimida o en ello. Sin cuenta (administradores, proyectos sueltos), no comprueba nada. */
export function exigirCuentaViva(workspaceId: string | null | undefined): void {
  if (workspaceId && cuentaSuprimida(workspaceId)) throw new CuentaSuprimidaError();
}

/** Para `updateWorkspace`: el plan, los contadores o la morosidad se pueden tocar; reactivarla o rellenarla, no. */
export function exigirCambioPermitido(workspaceId: string, campos: Record<string, unknown>): void {
  if (campos.status === 'active' || CAMPOS_CERRADOS.some((c) => campos[c])) exigirCuentaViva(workspaceId);
}
