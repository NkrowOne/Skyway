/**
 * Lo que un cliente puede hacer con sus propios servicios sin entrar en el panel:
 * ver cómo están, leer las últimas líneas de su registro y reiniciarlos. Lo usan
 * el Área de clientes (`routes/portalcontrol.ts`) y su clave de alojamiento
 * (`routes/alojamiento.ts`).
 *
 * - Todo parte de la cuenta: `servicioDeCuenta` devuelve null si el servicio es
 *   de otra, y quien llama contesta 404.
 * - Una base de datos solo se ve. Reiniciarla corta la web que la usa y su
 *   registro lleva consultas con datos de personas: es de la administración.
 * - Nunca sale el nombre del contenedor, la imagen, las variables ni el error de
 *   Docker, que nombra el contenedor.
 */
import type { FastifyRequest } from 'fastify';
import { enDireccionDeMarca } from './archivosweb';
import { getPortalSettings } from './brandmail';
import { TEXTOS_CORTE, corteDeCuenta } from './cortado';
import { getProject, getService, latestDeploymentsByService, listServicesForProjects, listWorkspaceProjects } from './db';
import { limpiarParaIA, secretosDelServicio } from './deploy/explicacionia';
import { despliegueEnCurso } from './deploy/deployer';
import { dockerAvailable } from './docker/client';
import { containerName, fetchLogsBefore } from './docker/containers';
import { dockerSnapshot, runtimeIn } from './docker/sampler';
import { enOtroServidor } from './enotroservidor';
import { mailwayProject } from './mailway';
import { isWorkspaceActive } from './quota';
import { accionManual } from './routes/services';
import { claseDeServicio } from './servicioclase';
import { esWebSubida } from './webestatica';
import type { DeploymentRow, ProjectRow, ServiceRow, ServiceRuntime, WorkspaceRow } from './types';

/** Antigüedad admitida de la foto de Docker: la misma que las listas del panel. */
const FOTO_MS = 15_000;
const LINEAS_REGISTRO = 200;
const MAX_LARGO_LINEA = 2000;
/** Un registro es de una aplicación: un secreto partido entre dos líneas también se tacha, y para eso se limpia junto. */
const SEPARADOR = '\n';

export type EstadoServicio = 'en_marcha' | 'publicando' | 'reiniciando' | 'detenido' | 'con_problemas' | 'sin_publicar' | 'desconocido';

export interface ServicioDeCuenta {
  id: string;
  nombre: string;
  proyecto: string;
  clase: 'web' | 'app' | 'database';
  estado: EstadoServicio;
  /** Desde cuándo está en marcha, en ms; null si no lo está o no se sabe. */
  desde: number | null;
  dominios: string[];
  ultimaPublicacion: { estado: 'correcta' | 'fallida' | 'en_curso'; at: number } | null;
  /** Se puede reiniciar ahora y leer su registro. */
  gestionable: boolean;
  /** Se pueden ver y cambiar sus archivos (`routes/portalarchivos.ts`). */
  archivos: boolean;
}

/** El correo (Mailway) es de la plataforma aunque su proyecto cuelgue de una cuenta. */
const proyectosDe = (workspaceId: string): ProjectRow[] => {
  const correo = mailwayProject()?.id;
  return listWorkspaceProjects(workspaceId).filter((p) => p.id !== correo);
};

export function servicioDeCuenta(workspaceId: string, serviceId: string): { project: ProjectRow; service: ServiceRow } | null {
  const service = serviceId && serviceId.length <= 80 ? getService(serviceId) : undefined;
  const project = service ? getProject(service.project_id) : undefined;
  if (!service || !project || project.workspace_id !== workspaceId || project.id === mailwayProject()?.id) return null;
  return { project, service };
}

const EN_CURSO = new Set(['queued', 'building', 'deploying']);

function publicacion(d: DeploymentRow | undefined): ServicioDeCuenta['ultimaPublicacion'] {
  if (!d) return null;
  if (EN_CURSO.has(d.status)) return { estado: 'en_curso', at: d.created_at };
  return { estado: d.status === 'success' ? 'correcta' : 'fallida', at: d.finished_at ?? d.created_at };
}

function estadoDe(s: ServiceRow, r: ServiceRuntime, d: DeploymentRow | undefined): EstadoServicio {
  if (d && EN_CURSO.has(d.status)) return 'publicando';
  if (r.state === 'running') return 'en_marcha';
  if (r.state === 'restarting') return 'reiniciando';
  if (s.stopped_at) return 'detenido';
  if (r.state === 'unknown') return 'desconocido';
  if (r.state === 'not_created') return d ? 'con_problemas' : 'sin_publicar';
  return 'con_problemas';
}

const instante = (iso: string | null): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
};

export async function serviciosDeCuenta(workspaceId: string): Promise<ServicioDeCuenta[]> {
  const proyectos = proyectosDe(workspaceId);
  const porProyecto = listServicesForProjects(proyectos.map((p) => p.id));
  const ultimos = latestDeploymentsByService([...porProyecto.values()].flat().map((s) => s.id));
  const foto = await dockerSnapshot(FOTO_MS);
  return proyectos.flatMap((p) => {
    const aparte = !!enOtroServidor(p.id);
    return (porProyecto.get(p.id) ?? []).map((s): ServicioDeCuenta => {
      const r = runtimeIn(foto, s.id);
      const d = ultimos.get(s.id);
      const clase = claseDeServicio(s);
      // Un proyecto que ya está en otro servidor no tiene aquí su contenedor: decir «con problemas» sería falso.
      const estado = aparte ? 'desconocido' : estadoDe(s, r, d);
      return {
        id: s.id,
        nombre: s.name,
        proyecto: p.name,
        clase,
        estado,
        desde: estado === 'en_marcha' ? instante(r.startedAt) : null,
        dominios: [...((s.config as { domains?: string[] }).domains ?? [])],
        ultimaPublicacion: publicacion(d),
        gestionable: clase !== 'database' && !aparte && estado !== 'sin_publicar' && estado !== 'publicando',
        // Apagada la gestión, o en una dirección de Nubimio, no se ofrece.
        archivos: !aparte && esWebSubida(s) && getPortalSettings().selfService.files && !enDireccionDeMarca(s),
      };
    });
  });
}

/** Motivo por el que no se ha hecho, ya escrito para el cliente. */
export interface Rechazo {
  status: number;
  code: string;
  error: string;
}

const rechazo = (status: number, code: string, error: string): Rechazo => ({ status, code, error });
const SIN_BASE = rechazo(409, 'database_not_allowed', 'Las bases de datos las gestiona Nubimio. Escríbenos desde «Ayuda» si necesitas algo de la tuya.');
const EN_OTRO_SERVIDOR = rechazo(409, 'service_moved', 'Este servicio se está trasladando de servidor. Vuelve a intentarlo más tarde.');

/** null = reiniciado. */
export async function reiniciarDeCuenta(req: FastifyRequest, ws: WorkspaceRow, project: ProjectRow, service: ServiceRow): Promise<Rechazo | null> {
  if (service.type === 'database') return SIN_BASE;
  const corte = corteDeCuenta(ws.id);
  if (corte) return rechazo(409, TEXTOS_CORTE[corte].code, TEXTOS_CORTE[corte].error);
  if (!isWorkspaceActive(ws)) return rechazo(409, 'account_suspended', 'La cuenta está suspendida: sus servicios no se pueden reiniciar.');
  if (enOtroServidor(project.id)) return EN_OTRO_SERVIDOR;
  // Reiniciar a mitad de una publicación deja dos versiones compitiendo.
  if (despliegueEnCurso(service.id)) return rechazo(409, 'deploy_in_progress', 'Se está publicando una versión nueva. Espera a que termine para reiniciar.');
  const r = await accionManual(req, project, service, 'restart');
  if (r.estado === 'hecha') return null;
  if (r.estado === 'sin_contenedor') return rechazo(409, 'not_published', 'El servicio todavía no se ha publicado.');
  if (r.estado === 'fallo') req.log.warn({ servicio: service.id, error: r.error }, 'Reinicio pedido por un cliente: Docker lo ha rechazado');
  return rechazo(502, 'restart_failed', 'No se ha podido reiniciar. Vuelve a intentarlo en unos minutos y, si continúa, escríbenos desde «Ayuda».');
}

export interface LineaRegistro {
  at: number | null;
  texto: string;
}

/**
 * Las últimas líneas de lo que escribe la aplicación, sin secretos y sin datos de
 * sus visitantes (correos, IP, teléfonos): es para ver un fallo, no para
 * consultar a personas. De la primera réplica, como las fichas del panel.
 */
export async function registroDeCuenta(req: FastifyRequest, project: ProjectRow, service: ServiceRow): Promise<{ lineas: LineaRegistro[]; hayMas: boolean } | Rechazo> {
  if (service.type === 'database') return SIN_BASE;
  if (enOtroServidor(project.id)) return EN_OTRO_SERVIDOR;
  const noDisponible = rechazo(502, 'log_unavailable', 'No se ha podido leer el registro en este momento. Vuelve a intentarlo en unos minutos.');
  if (!(await dockerAvailable())) return noDisponible;
  try {
    const { lines, hasMore } = await fetchLogsBefore(containerName(project, service), LINEAS_REGISTRO, null);
    // Se tacha antes de recortar: el principio de un secreto cortado ya no se reconocería.
    const limpio = limpiarParaIA(lines.map((l) => l.line).join(SEPARADOR), secretosDelServicio(service)).split(SEPARADOR);
    // Un secreto de varias líneas (una clave privada) se tacha entero y las junta: entonces las horas ya no corresponden.
    const cuadran = limpio.length === lines.length;
    return { lineas: limpio.map((texto, i) => ({ at: cuadran ? instante(lines[i].cursor) : null, texto: texto.slice(0, MAX_LARGO_LINEA) })), hayMas: hasMore };
  } catch (err) {
    if ((err as { statusCode?: number })?.statusCode === 404) return { lineas: [], hayMas: false };
    req.log.warn({ err, servicio: service.id }, 'Área de clientes: no se ha podido leer el registro de un servicio');
    return noDisponible;
  }
}
