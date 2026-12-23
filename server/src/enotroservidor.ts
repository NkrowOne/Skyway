/**
 * «Este proyecto lo atiende otro servidor»: la marca que impide que un proyecto
 * esté en marcha en dos servidores a la vez.
 *
 * La llevan los dos lados del traslado de un proyecto (`docs/MUDANZA.md`): el de
 * origen, desde que empieza el cambio; el de destino, desde que recibe el
 * proyecto hasta que se pone en marcha allí. Sin ella, un commit nuevo, el botón
 * «Desplegar» o un aviso de GitHub volvían a arrancar la copia que no toca: un
 * bot contestaría dos veces y una base recibiría escrituras que se perderían.
 *
 * Detener un servicio no basta: desplegar borra esa marca (`createDeployment`).
 *
 * Módulo aparte y sin dependencias de despliegue: lo consultan `deployer.ts`,
 * las rutas y las tareas programadas.
 */
import { z } from 'zod';
import { getSetting, setSetting } from './db';

/** Motivo que se lee en el historial del despliegue y al pulsar «Iniciar». */
export const MOTIVO_EN_OTRO_SERVIDOR =
  'Este proyecto está en otro servidor y aquí permanece detenido, para que no funcione en los dos a la vez.';

const marcaSchema = z.object({
  /** Dirección del servidor que lo atiende, si se conoce. */
  servidor: z.string().nullable(),
  desde: z.number(),
  /** Servicios que estaban en marcha al cerrar el proyecto: los que hay que arrancar si vuelve. */
  enMarcha: z.array(z.string()),
});
export type EnOtroServidor = z.infer<typeof marcaSchema>;

const clave = (projectId: string): string => `mudanza.proyecto.${projectId}`;

/** La marca del proyecto, o null si lo atiende este servidor. */
export function enOtroServidor(projectId: string): EnOtroServidor | null {
  const guardada = getSetting(clave(projectId));
  if (!guardada) return null;
  try {
    return marcaSchema.parse(JSON.parse(guardada));
  } catch {
    // Una marca ilegible sigue siendo una marca: ante la duda, no arranca nada.
    return { servidor: null, desde: 0, enMarcha: [] };
  }
}

export function marcarEnOtroServidor(projectId: string, marca: EnOtroServidor): void {
  setSetting(clave(projectId), JSON.stringify(marcaSchema.parse(marca)));
}

/** El proyecto vuelve a atenderse aquí. */
export function quitarEnOtroServidor(projectId: string): void {
  setSetting(clave(projectId), null);
}
