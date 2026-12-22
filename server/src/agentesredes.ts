/**
 * Los vídeos y las imágenes de «Redes sociales» del panel de Nubimio, que
 * prepara un agente (`herramientas/redes` de Nubimio, docs/AGENTES.md).
 *
 * La web de Nubimio recoge lo que encuentra en una carpeta de paso de su
 * contenedor (`src/lib/redes/entrada.ts` de ese repositorio): un lote con sus
 * archivos y, al final, `orden.json`; contesta en `<lote>.resultado.json`.
 * Antes se dejaban con el explorador de archivos, que abre cualquier ruta de
 * cualquier contenedor. Aquí el servicio, la carpeta y los nombres los pone
 * Skyway: solo se escribe en un lote y solo se lee su resultado.
 */
import { z } from 'zod';
import { getPortalSettings } from './brandmail';
import { findServiceIdByDomain, getProject, getService } from './db';
import { ArchivoInexistente, downloadFile, makeDir, uploadFile } from './files';
import type { ProjectRow, ServiceRow } from './types';

const ENTRADA = '/data/.entrada-redes';
export const LOTE_REDES = /^[a-z0-9][a-z0-9-]{0,79}$/;
export const ARCHIVO_REDES = /^(?:orden\.json|[a-z0-9][a-z0-9-]{0,80}\.(?:mp4|jpg|png))$/;
/** El mismo que admite la web para una orden. */
export const MAX_ORDEN_BYTES = 64 * 1024;

/**
 * La web de Nubimio: el servicio de repositorio que sirve la dirección pública
 * de Ajustes, siempre que no sea de una cuenta de cliente.
 */
export function webDeNubimio(): { project: ProjectRow; service: ServiceRow } | null {
  const { publicUrl } = getPortalSettings();
  const id = publicUrl ? findServiceIdByDomain(new URL(publicUrl).hostname) : undefined;
  const service = id ? getService(id) : undefined;
  const project = service ? getProject(service.project_id) : undefined;
  return service?.type === 'git' && project && !project.workspace_id ? { project, service } : null;
}

export async function dejarEnLote(web: { project: ProjectRow; service: ServiceRow }, lote: string, archivo: string, contenido: Buffer): Promise<void> {
  const carpeta = `${ENTRADA}/${lote}`;
  await makeDir(web.project, web.service, carpeta);
  await uploadFile(web.project, web.service, carpeta, archivo, contenido);
}

// Campo a campo, como en `agentesvistas.ts`: del fichero no sale nada que no sea esto.
const resultado = z.object({
  ok: z.boolean(),
  error: z.string().max(1000).optional(),
  piezas: z
    .array(z.object({ id: z.string(), titulo: z.string(), fecha: z.string(), condicion: z.string(), publicada: z.string().nullable() }))
    .max(2000)
    .optional(),
});

/** Lo que ha contestado la web a un lote; null si todavía no ha contestado. */
export async function resultadoDeLote(web: { project: ProjectRow; service: ServiceRow }, lote: string): Promise<z.infer<typeof resultado> | null> {
  try {
    const { content } = await downloadFile(web.project, web.service, `${ENTRADA}/${lote}.resultado.json`);
    return resultado.parse(JSON.parse(content.toString('utf8')));
  } catch (err) {
    if (err instanceof ArchivoInexistente) return null;
    throw err;
  }
}
