/**
 * Lo que un token `sky_` de administrador ya no borra ni traslada: pide el «sí» de
 * una persona (`aprobaciones.ts`). El borrado de un proyecto, un servicio, una copia
 * o una cuenta no se recupera, restaurar una copia sustituye los datos en uso, y cambiar un proyecto de cuenta sería el rodeo:
 * dejarlo sin cuenta y borrarlo como si fuera de la empresa. Los tokens de un
 * cliente siguen valiendo para lo suyo (condiciones de Ciberseguridad, 25-12-2026).
 *
 * Excepción: las webs de prueba de la empresa, que se retiran a diario.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { listarClavesAgentes } from './agentesauth';
import { currentUser } from './auth';
import { getProject, getSetting, listProjects, listServices, listWorkspaceUsers, setSetting } from './db';
import { conToken } from './sinsesion';
import type { ImageConfig, ProjectRow, ServiceRow } from './types';
import { esWebSubida } from './webestatica';

const tokenDeAdministrador = (req: FastifyRequest): boolean => conToken(req) && currentUser(req)?.role === 'admin';

/** Rechaza la petición de un token de administrador y dice cómo pedirla. Devuelve si la ha rechazado. */
export function pideAprobacion(req: FastifyRequest, reply: FastifyReply, accion: string): boolean {
  if (!tokenDeAdministrador(req)) return false;
  reply.code(403).send({ error: `Con un token de API, esta acción necesita la aprobación de una persona. Prepárala en POST /api/aprobaciones con la acción «${accion}».`, code: 'approval_required', accion });
  return true;
}

/**
 * Presupuestar con un token a una cuenta sin propietario daría acceso a ella al
 * correo que se escriba: al aceptarlo se crea su usuario. Eso lo decide una persona.
 */
export function daAccesoAjeno(req: FastifyRequest, workspaceId: string | null | undefined): boolean {
  return tokenDeAdministrador(req) && !!workspaceId && !listWorkspaceUsers(workspaceId).some((u) => u.role === 'owner');
}

// ---------- webs de prueba de la empresa ----------

const AJUSTE = 'webs-prueba:proyecto';
const dominiosDe = (s: ServiceRow): string[] => (s.config as ImageConfig).domains ?? [];
const cuelgaDe = (dominio: string, base: string): boolean => dominio.toLowerCase().endsWith(`.${base.toLowerCase()}`);

function soloWebsSubidas(project: ProjectRow): ServiceRow[] | null {
  if (project.workspace_id) return null;
  const servicios = listServices(project.id);
  return servicios.every(esWebSubida) ? servicios : null;
}

/** El dominio del que cuelgan todas las webs (`propuestas.nubimio.com`); null si no es uno solo. */
function dominioComun(servicios: ServiceRow[]): string | null {
  const bases = new Set(servicios.flatMap(dominiosDe).map((d) => d.split('.').slice(1).join('.')));
  const [unica] = bases;
  return bases.size === 1 && unica.split('.').length >= 3 ? unica : null;
}

/**
 * Al arrancar, una sola vez en la vida de la instalación, anota el proyecto
 * «Maquetas» y su dominio. Como la cuenta propia (`cuentapropia.ts`): si se dedujera
 * en cada petición, un token podría hacer pasar por él cualquier otro proyecto.
 */
export function estrenarWebsDePrueba(): void {
  if (getSetting(AJUSTE) !== null) return;
  const candidatos = listProjects().filter((p) => p.name.trim().toLowerCase() === 'maquetas');
  const servicios = candidatos.length === 1 ? soloWebsSubidas(candidatos[0]) : null;
  const base = servicios?.length ? dominioComun(servicios) : null;
  setSetting(AJUSTE, base ? `${candidatos[0].id} ${base}` : '-');
}

/** Dominio base de las webs de prueba de un proyecto: el de la clave de agentes que lo tiene asignado o el anotado al arrancar. */
function dominioDePrueba(projectId: string): string | null {
  const clave = listarClavesAgentes().find((k) => k.project_id === projectId && k.dominio && !k.revoked_at && k.expires_at > Date.now());
  if (clave) return clave.dominio;
  const [id, base] = (getSetting(AJUSTE) ?? '').split(' ');
  return id === projectId && base ? base : null;
}

/** Una web de prueba de la empresa: se comprueba con lo guardado en el momento de borrarla. */
export function esWebDePrueba(projectId: string, service: ServiceRow): boolean {
  const project = getProject(projectId);
  const servicios = project ? soloWebsSubidas(project) : null;
  const base = servicios?.some((s) => s.id === service.id) ? dominioDePrueba(projectId) : null;
  const suyos = dominiosDe(service);
  return !!base && suyos.length > 0 && suyos.every((d) => cuelgaDe(d, base));
}

// ---------- lo que se pierde al cambiar un servicio ----------

/** Copias que se conservan de una base si no se ha elegido otra cosa (`scheduler.ts`). */
export const COPIAS_POR_DEFECTO = 7;

export interface PerdidaDeServicio {
  dominios: string[];
  volumenes: string[];
  /** Cuántas copias se guardaban y cuántas se guardarían; null si no baja. */
  copias: { antes: number; ahora: number } | null;
}

/** Lo que un cambio de configuración quita: direcciones, carpetas de datos y copias antiguas. */
export function perdidaDe(
  service: ServiceRow,
  cambio: { domains?: string[]; volumes?: { containerPath: string }[]; backupRetention?: number | null },
): PerdidaDeServicio {
  const cfg = service.config as { domains?: string[]; volumes?: { containerPath: string }[]; backupRetention?: number };
  const antes = cfg.backupRetention || COPIAS_POR_DEFECTO;
  const ahora = cambio.backupRetention || COPIAS_POR_DEFECTO;
  const esBase = service.type === 'database';
  return {
    dominios: cambio.domains ? (cfg.domains ?? []).filter((d) => !cambio.domains!.includes(d)) : [],
    volumenes: cambio.volumes && !esBase ? (cfg.volumes ?? []).map((v) => v.containerPath).filter((r) => !cambio.volumes!.some((v) => v.containerPath === r)) : [],
    copias: esBase && cambio.backupRetention !== undefined && ahora < antes ? { antes, ahora } : null,
  };
}

/** Las direcciones de una web de prueba se cambian a diario: eso no cuenta. */
export function quitaAlgo(projectId: string, service: ServiceRow, cambio: Parameters<typeof perdidaDe>[1]): boolean {
  const p = perdidaDe(service, cambio);
  return p.volumenes.length > 0 || !!p.copias || (p.dominios.length > 0 && !esWebDePrueba(projectId, service));
}
