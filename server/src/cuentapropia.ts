/**
 * Qué es de la empresa y qué de un cliente. Va aparte y con pocas dependencias
 * porque lo usan módulos del núcleo (`projectai.ts`): importarlo desde los de los
 * agentes cerraba un ciclo de carga que cambiaba el orden de quien escucha un cobro.
 */
import { getPortalSettings } from './brandmail';
import { findServiceIdByDomain, getProject, getService, getSetting, setSetting } from './db';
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

const AJUSTE = 'cuentaPropia';
/** Se buscó y no se encontró: solo la fija una persona guardando la dirección de la web. */
const NINGUNA = 'ninguna';

/**
 * Anota qué cuenta es la de la empresa. No se deduce en cada petición porque la
 * dirección pública y los dominios se pueden cambiar con un token, y bastaría
 * moverlos para que la cuenta de un cliente pasara por propia. Se llama solo cuando
 * una persona cambia la dirección con su sesión. Sin web que la sirva, no cambia.
 */
export function fijarCuentaPropia(): void {
  const cuenta = webPropia()?.project.workspace_id;
  if (cuenta) setSetting(AJUSTE, cuenta);
}

/** Al arrancar, una sola vez en la vida de la instalación: la que hay al estrenar este ajuste. */
export function estrenarCuentaPropia(): void {
  if (getSetting(AJUSTE) !== null) return;
  setSetting(AJUSTE, NINGUNA);
  fijarCuentaPropia();
}

export const hayCuentaPropia = (): boolean => (getSetting(AJUSTE) ?? NINGUNA) !== NINGUNA;

/** La cuenta de la empresa. Si no se sabe cuál es, ninguna. */
export function esCuentaPropia(workspaceId: string): boolean {
  return getSetting(AJUSTE) === workspaceId && !esCuentaDeCliente(workspaceId);
}

/**
 * Un proyecto de la empresa: sin cuenta o en la de la empresa. Aquí no
 * basta con `esCuentaDeCliente`: un cliente que aún no ha aceptado su contrato
 * pasaría por propio.
 */
export function esProyectoPropio(project: ProjectRow): boolean {
  return !project.workspace_id || esCuentaPropia(project.workspace_id);
}
