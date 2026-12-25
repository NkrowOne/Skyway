/**
 * El trabajo diario de los agentes que operan la plataforma (`agentesauth.ts`):
 * qué hay pendiente, si los correos salen, los minutos de una cuenta y qué falla
 * en las aplicaciones propias. Hasta ahora salía de rutas del panel, que además
 * abren lo de los clientes. Lo que se ve de un cliente se monta en `agentesvistas.ts`.
 */
import { erroresDelRegistro } from './agenteserrores';
import { webDeNubimio } from './agentesredes';
import { vistaEnvio, vistaMinutos, vistaPendiente } from './agentesvistas';
import { motivosDeBaja } from './captacionbajas';
import { enviosDesde } from './correo';
import { CorreoPreparadoError, CorreoPreparadoVista } from './correospreparados';
import { dockerAvailable } from './docker/client';
import { containerName, fetchLogsBefore, getRuntime } from './docker/containers';
import { mesesHasta, resumenMinutos } from './minutoscuenta';
import { listarPendientes } from './pendientes';
import { skywayPublicUrl } from './sso';
import type { ProjectRow, ServiceRow } from './types';

const DIA_MS = 86_400_000;
const MAX_ENVIOS = 500;
/** Con el actual. */
const MESES_DE_MINUTOS = 3;
/** Unos días de una aplicación pequeña, sin leer entero el registro de una que escribe mucho. */
const LINEAS_REGISTRO = 5000;

export async function pendientesParaAgentes() {
  const { pendientes, totales, hayMas, incompleta } = await listarPendientes({ incluirOmitidos: true });
  return { pendientes: pendientes.map(vistaPendiente), totales, hayMas, incompleta };
}

export function enviosParaAgentes(dias: number, estado: 'sent' | 'failed' | null, ahora = Date.now()) {
  const filas = enviosDesde(ahora - dias * DIA_MS, estado, MAX_ENVIOS);
  return { envios: filas.map(vistaEnvio), hayMas: filas.length === MAX_ENVIOS };
}

export const minutosParaAgentes = (workspaceId: string) => ({
  cuenta: workspaceId,
  meses: resumenMinutos(workspaceId, mesesHasta(Date.now(), MESES_DE_MINUTOS)).map(vistaMinutos),
});

/**
 * Un proyecto de la empresa: sin cuenta o en la misma que la web de Nubimio. Aquí no
 * basta con `esCuentaDeCliente`: un cliente que aún no ha aceptado su contrato
 * pasaría por propio.
 */
export function esProyectoPropio(project: ProjectRow): boolean {
  if (!project.workspace_id) return true;
  try {
    return webDeNubimio().project.workspace_id === project.workspace_id;
  } catch {
    return false;
  }
}

/** El ensayo de restauración que se puede pedir sin una persona: la web de Nubimio y su base. */
export function ensayoPropio() {
  const { project, service } = webDeNubimio();
  return { accion: 'ensayo' as const, proyecto: project.id, web: service.id };
}

/** Qué ha fallado en una aplicación propia. `null`: Docker no responde. */
export async function erroresDeServicio(project: ProjectRow, service: ServiceRow) {
  if (!(await dockerAvailable())) return null;
  const nombre = containerName(project, service);
  if ((await getRuntime(nombre)).state === 'not_created') return { errores: [], lineas: 0, desde: null };
  const { lines } = await fetchLogsBefore(nombre, LINEAS_REGISTRO, null);
  return { errores: erroresDelRegistro(lines), lineas: lines.length, desde: lines[0]?.cursor ?? null };
}

/** A quien pidió no recibir correos no se le prepara ninguno desde aquí: eso lo decide una persona. */
export function exigirSinBaja(para: string): void {
  if (motivosDeBaja([para], [para.split('@')[1]]).size) {
    throw new CorreoPreparadoError(409, 'baja', 'Esa dirección ha solicitado no recibir correos.');
  }
}

/** Cómo va un correo preparado y dónde lo revisa y lo envía una persona. Sin a quién ni qué dice. */
export const vistaCorreoPreparado = (c: CorreoPreparadoVista) => ({
  id: c.id,
  estado: c.estado,
  creado: c.creadoAt,
  enviado: c.enviadoAt,
  enlace: `${skywayPublicUrl()}/settings?correo=${encodeURIComponent(c.id)}#correo`,
});
