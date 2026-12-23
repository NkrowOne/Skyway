/**
 * Los vídeos y las imágenes de «Redes sociales» del panel de Nubimio, que
 * prepara un agente (`herramientas/redes` de Nubimio, docs/AGENTES.md).
 *
 * La web de Nubimio recoge lo que encuentra en una carpeta de paso de su
 * contenedor (`src/lib/redes/entrada.ts` de ese repositorio): un lote con sus
 * archivos y, al final, `orden.json`; contesta en `<lote>.resultado.json`.
 * Antes se dejaban con el explorador de archivos, que abre cualquier ruta de
 * cualquier contenedor. Aquí el servicio y la carpeta los pone Skyway, y solo se
 * escribe en un lote y se lee su resultado (condiciones de Ciberseguridad).
 */
import { z } from 'zod';
import { getPortalSettings } from './brandmail';
import { findServiceIdByDomain, getProject, getService } from './db';
import { execInContainer } from './docker/containers';
import { ArchivoInexistente, contenedorEnMarcha, downloadFile, uploadFile } from './files';
import { esCuentaDeCliente } from './legal';
import type { ProjectRow, ServiceRow } from './types';

const ENTRADA = '/data/.entrada-redes';
export const LOTE_REDES = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const ARCHIVO_REDES = /^(?:orden\.json|[a-z0-9][a-z0-9-]{0,80}\.(?:mp4|jpg|png))$/;
/** El mismo que admite la web para una orden. */
const MAX_ORDEN_BYTES = 64 * 1024;
const MAX_ARCHIVOS = 25;
const MAX_LOTE_KB = 300 * 1024;
/** La web recoge un lote en segundos: con diez esperando, algo va mal y seguir llenaría el disco. */
const MAX_LOTES = 10;
const EXEC_MS = 15_000;

type Web = { project: ProjectRow; service: ServiceRow };

/** Un rechazo que se explica a quien envía; cualquier otro fallo sale sin detalle. */
export class RedesError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * La web de Nubimio: el servicio de repositorio que sirve la dirección pública
 * de Ajustes, siempre que no sea de un cliente. Su proyecto puede estar en una
 * cuenta interna, sin contrato: lo que cuenta es `esCuentaDeCliente`.
 */
export function webDeNubimio(): Web {
  const { publicUrl } = getPortalSettings();
  const id = publicUrl ? findServiceIdByDomain(new URL(publicUrl).hostname) : undefined;
  const service = id ? getService(id) : undefined;
  const project = service ? getProject(service.project_id) : undefined;
  if (service?.type === 'git' && project && !(project.workspace_id && esCuentaDeCliente(project.workspace_id))) return { project, service };
  throw new RedesError(404, 'web_no_encontrada', 'Ningún servicio propio sirve la dirección pública de la web.');
}

/** El contenido es lo que dice su extensión. */
function esDeSuTipo(archivo: string, b: Buffer): boolean {
  if (archivo.endsWith('.mp4')) return b.toString('latin1', 4, 8) === 'ftyp';
  if (archivo.endsWith('.jpg')) return b.toString('hex', 0, 3) === 'ffd8ff';
  if (archivo.endsWith('.png')) return b.toString('hex', 0, 8) === '89504e470d0a1a0a';
  try {
    return typeof JSON.parse(b.toString('utf8')) === 'object';
  } catch {
    return false;
  }
}

/**
 * Prepara la carpeta del lote. `cd -P` sigue los enlaces y `pwd -P` dice dónde se
 * ha acabado: si la carpeta fuera un enlace a otro sitio, no se escribe. Los
 * nombres van en el entorno, no en la orden.
 */
const PREPARAR = `mkdir -p -- "$ENTRADA/$LOTE" && cd -P -- "$ENTRADA/$LOTE" && [ "$(pwd -P)" = "$ENTRADA/$LOTE" ] || { echo fuera; exit 0; }
echo "$(ls -1A | wc -l) $(du -sk . | cut -f1) $(ls -1d "$ENTRADA"/*/ | wc -l)"`;
/** Con su nombre definitivo solo cuando está entero: la web no llega a leer un archivo a medias. */
const TERMINAR = 'cd -P -- "$ENTRADA/$LOTE" && [ "$(pwd -P)" = "$ENTRADA/$LOTE" ] && [ ! -L "$ARCHIVO" ] && mv -f -- "$PARTE" "$ARCHIVO" && echo hecho';

export async function dejarEnLote(web: Web, lote: string, archivo: string, contenido: Buffer): Promise<void> {
  if (archivo === 'orden.json' && contenido.length > MAX_ORDEN_BYTES) throw new RedesError(413, 'too_large', 'La orden es demasiado grande.');
  if (!esDeSuTipo(archivo, contenido)) throw new RedesError(400, 'tipo_no_valido', `El contenido de ${archivo} no es del tipo que dice su nombre.`);
  const contenedor = await contenedorEnMarcha(web.project, web.service);
  const env = [`ENTRADA=${ENTRADA}`, `LOTE=${lote}`, `ARCHIVO=${archivo}`, `PARTE=.${archivo}.parte`];
  const preparada = await execInContainer(contenedor, PREPARAR, { env, timeoutMs: EXEC_MS });
  const m = /^(\d+) (\d+) (\d+)$/.exec(preparada.output.trim());
  if (!m) throw new Error(`La carpeta de entrada no se puede usar: ${preparada.output.slice(0, 200)}`);
  const [archivos, kb, lotes] = m.slice(1).map(Number) as [number, number, number];
  if (archivos >= MAX_ARCHIVOS || kb + contenido.length / 1024 > MAX_LOTE_KB) throw new RedesError(413, 'lote_completo', 'El lote no admite más archivos: envía cada pieza en el suyo.');
  if (lotes > MAX_LOTES) throw new RedesError(409, 'lotes_pendientes', 'La web tiene demasiados lotes sin recoger. Comprueba que está en marcha y repite la orden.');
  await uploadFile(web.project, web.service, `${ENTRADA}/${lote}`, `.${archivo}.parte`, contenido);
  const terminada = await execInContainer(contenedor, TERMINAR, { env, timeoutMs: EXEC_MS });
  if (terminada.output.trim() !== 'hecho') throw new Error(`El archivo no ha quedado en su sitio: ${terminada.output.slice(0, 200)}`);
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
export async function resultadoDeLote(web: Web, lote: string): Promise<z.infer<typeof resultado> | null> {
  try {
    const { content } = await downloadFile(web.project, web.service, `${ENTRADA}/${lote}.resultado.json`);
    return resultado.parse(JSON.parse(content.toString('utf8')));
  } catch (err) {
    if (err instanceof ArchivoInexistente) return null;
    throw err;
  }
}
