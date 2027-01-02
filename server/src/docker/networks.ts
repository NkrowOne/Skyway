import { docker } from './client';
import { bitsDeSubredPrivada, crearRedAcotada } from './subredes';
import { ProjectRow } from '../types';

/**
 * Red de plataforma: el panel, Traefik y Mailway. Antes era también la red
 * por la que Traefik llegaba a TODOS los servicios con dominio, así que el
 * contenedor de un cliente alcanzaba por dentro los puertos de los de otro
 * cliente, el panel y el motor de correo. Ahora cada proyecto tiene su red de
 * borde (`projectEdgeNetworkName`) y aquí solo queda la plataforma (ver
 * `redesborde.ts`).
 */
export const EDGE_NETWORK = 'skyway-edge';

/**
 * Prefijo de las redes de borde de los proyectos. Lleva guiones bajos, que un
 * slug no puede tener: `skyway-<slug>` (la red privada de un proyecto) nunca
 * coincide con una de estas, se llame como se llame el proyecto. Con
 * `skyway-edge-<slug>` el proyecto «edge-tienda» habría compartido red con el
 * borde del proyecto «tienda».
 */
export const PROJECT_EDGE_PREFIX = 'skyway_edge_';

export function projectNetworkName(project: ProjectRow): string {
  return `skyway-${project.slug}`;
}

/** Red de borde del proyecto: solo sus servicios con dominio y Traefik. */
export function projectEdgeNetworkName(project: Pick<ProjectRow, 'slug'>): string {
  return `${PROJECT_EDGE_PREFIX}${project.slug}`;
}

export function esRedDeBordeDeProyecto(name: string): boolean {
  return name.startsWith(PROJECT_EDGE_PREFIX) && name.length > PROJECT_EDGE_PREFIX.length;
}

/** La red privada de un proyecto (`skyway-<slug>`), que no es la de plataforma. */
export function esRedPrivadaDeProyecto(name: string): boolean {
  return name.startsWith('skyway-') && name !== EDGE_NETWORK;
}

export async function ensureNetwork(name: string): Promise<void> {
  try {
    await docker.getNetwork(name).inspect();
  } catch {
    const etiquetas = { 'skyway.managed': 'true' };
    // Con subred pequeña: un bloque entero por proyecto agota el espacio de Docker.
    if (esRedPrivadaDeProyecto(name)) return crearRedAcotada(name, etiquetas, bitsDeSubredPrivada());
    try {
      await docker.createNetwork({ Name: name, Driver: 'bridge', Labels: etiquetas });
    } catch (err: any) {
      // Carrera benigna: otro proceso la creó a la vez.
      if (!String(err?.message || '').includes('already exists')) throw err;
    }
  }
}

export async function removeNetwork(name: string): Promise<void> {
  try {
    await docker.getNetwork(name).remove();
  } catch {
    // best-effort: puede no existir o tener contenedores de terceros conectados
  }
}
