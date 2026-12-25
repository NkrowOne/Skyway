/**
 * Qué es de la empresa y qué de un cliente. Va aparte y con pocas dependencias
 * porque lo usan módulos del núcleo (`projectai.ts`): importarlo desde los de los
 * agentes cerraba un ciclo de carga que cambiaba el orden de quien escucha un cobro.
 */
import { getPortalSettings } from './brandmail';
import { findServiceIdByDomain, getProject, getService } from './db';
import { esCuentaDeCliente } from './legal';
import type { ProjectRow, ServiceRow } from './types';

/** El servicio que sirve la dirección pública de Ajustes; null si no hay o si es de una cuenta con contrato. */
export function webPropia(): { project: ProjectRow; service: ServiceRow } | null {
  const { publicUrl } = getPortalSettings();
  const id = publicUrl ? findServiceIdByDomain(new URL(publicUrl).hostname) : undefined;
  const service = id ? getService(id) : undefined;
  const project = service ? getProject(service.project_id) : undefined;
  if (service?.type === 'git' && project && !(project.workspace_id && esCuentaDeCliente(project.workspace_id))) return { project, service };
  return null;
}

/** La cuenta de la web de Nubimio. Si no se sabe cuál es, ninguna. */
export function esCuentaPropia(workspaceId: string): boolean {
  return webPropia()?.project.workspace_id === workspaceId;
}

/**
 * Un proyecto de la empresa: sin cuenta o en la misma que la web de Nubimio. Aquí no
 * basta con `esCuentaDeCliente`: un cliente que aún no ha aceptado su contrato
 * pasaría por propio.
 */
export function esProyectoPropio(project: ProjectRow): boolean {
  return !project.workspace_id || esCuentaPropia(project.workspace_id);
}
