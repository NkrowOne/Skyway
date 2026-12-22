/**
 * «Este servicio está cortado por impago»: una sola comprobación para todo lo
 * que puede poner en marcha un contenedor.
 *
 * El corte (`corteimpago.ts`) para la web una vez. Sin esta comprobación, el
 * propietario volvía a ponerla en marcha sin pagar con «Iniciar» o
 * «Desplegar», y un aviso de GitHub hacía lo mismo sin que nadie lo pidiera:
 * `isWorkspaceActive` solo mira el estado de la cuenta, y el impago cambia su
 * etapa, no su estado.
 *
 * - Un despliegue, venga de donde venga, no se ejecuta durante el corte: queda
 *   retenido (`deployer.ts`) y se lanza al pagar. Así no se pierde lo publicado.
 * - Iniciar y reiniciar se rechazan al propietario y a sus claves. La
 *   administración sí puede iniciar un servicio manualmente.
 *
 * Módulo aparte y sin dependencias de despliegue: lo consultan `deployer.ts` y
 * las rutas, y `corteimpago.ts` depende de ellos.
 */
import type { FastifyReply } from 'fastify';
import { getProject, negocioAll, negocioGet, negocioRun } from './db';
import { mailwayProject } from './mailway';
import type { DeploymentRow, ServiceRow } from './types';

/** Motivo que se lee en el historial de un despliegue retenido. */
export const MOTIVO_RETENIDO = 'Retenido: la cuenta está suspendida por impago. Se desplegará automáticamente al registrar el pago.';

/** Respuesta a quien pide iniciar, reiniciar o desplegar durante el corte. */
export const ERROR_CORTADO = 'La cuenta está suspendida por impago. Los servicios se reactivan automáticamente al registrar el pago.';

export const CODIGO_CORTADO = 'suspended_for_nonpayment';

/** Valor de `deployments.interrupted` de un despliegue retenido por el impago. */
export const RETENIDO_POR_IMPAGO = 3;
/** Valor de los que ya se han tratado (el mismo que deja el reintento tras un reinicio). */
const TRATADO = 2;

/** Si el impago mantiene parada la web de la cuenta. La cuenta sigue `active` durante el corte: su estado no basta. */
export function cortadaPorImpago(workspaceId: string): boolean {
  return negocioGet<{ objetivo: string }>('SELECT objetivo FROM cortes_impago WHERE workspace_id = ?', workspaceId)?.objetivo === 'suspendido';
}

/** Lo mismo para un proyecto. El de Mailway nunca se corta, aunque sea de la cuenta. */
export function proyectoCortadoPorImpago(projectId: string): boolean {
  const project = getProject(projectId);
  if (!project?.workspace_id || !cortadaPorImpago(project.workspace_id)) return false;
  return mailwayProject()?.id !== project.id;
}

/** Si este servicio está cortado por impago. Las bases de datos no se cortan. */
export function cortadoPorImpago(service: Pick<ServiceRow, 'type' | 'project_id'>): boolean {
  return service.type !== 'database' && proyectoCortadoPorImpago(service.project_id);
}

/** Responde 409 y devuelve `true` si el impago tiene suspendidas las webs del proyecto. */
export function rechazarProyectoCortado(reply: FastifyReply, projectId: string): boolean {
  if (!proyectoCortadoPorImpago(projectId)) return false;
  reply.code(409).send({ error: ERROR_CORTADO, code: CODIGO_CORTADO });
  return true;
}

/** Lo mismo para un servicio: a una base de datos nunca se le rechaza nada. */
export function rechazarSiCortado(reply: FastifyReply, service: Pick<ServiceRow, 'type' | 'project_id'>): boolean {
  return service.type !== 'database' && rechazarProyectoCortado(reply, service.project_id);
}

/** Despliegue retenido por el impago, con lo necesario para repetirlo. */
export type DespliegueRetenido = Pick<DeploymentRow, 'id' | 'service_id' | 'trigger' | 'image_tag' | 'force_build' | 'target_commit'>;

/**
 * Despliegues retenidos de una cuenta, por servicio y en orden. `vigente` es
 * falso si después hubo otro: lo retenido ya no es lo último y no se repite.
 */
export function retenidosDeCuenta(workspaceId: string): { serviceId: string; filas: DespliegueRetenido[]; vigente: boolean }[] {
  const filas = negocioAll<DespliegueRetenido>(
    `SELECT d.id, d.service_id, d.trigger, d.image_tag, d.force_build, d.target_commit
       FROM deployments d
       JOIN services s ON s.id = d.service_id
       JOIN projects p ON p.id = s.project_id
      WHERE p.workspace_id = ? AND d.interrupted = ?
      ORDER BY d.created_at, d.rowid`,
    workspaceId,
    RETENIDO_POR_IMPAGO,
  );
  const porServicio = new Map<string, DespliegueRetenido[]>();
  for (const f of filas) porServicio.set(f.service_id, [...(porServicio.get(f.service_id) ?? []), f]);
  return [...porServicio].map(([serviceId, lista]) => {
    const ultimo = negocioGet<{ id: string }>('SELECT id FROM deployments WHERE service_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', serviceId);
    return { serviceId, filas: lista, vigente: ultimo?.id === lista[lista.length - 1].id };
  });
}

/** Los retenidos ya se han lanzado (o ya no hacen falta): no se repiten. */
export function marcarTratados(filas: DespliegueRetenido[]): void {
  for (const f of filas) negocioRun('UPDATE deployments SET interrupted = ? WHERE id = ? AND interrupted = ?', TRATADO, f.id, RETENIDO_POR_IMPAGO);
}
