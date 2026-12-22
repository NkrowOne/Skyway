/**
 * Etiquetas de imagen de cada servicio, para saber a qué versiones se puede volver.
 *
 * Listar imágenes es lento: Docker recorre todas las del servidor aunque se filtre por una (de 45 a
 * 190 ms en producción, el 22-12-2026) y la pestaña «Despliegues» lo pide al abrirse y cada 15 s.
 * Aquí se recuerda la última lista de cada servicio: se entrega al momento y, si tiene unos
 * segundos, se vuelve a pedir por detrás para la lectura siguiente, como la foto de sampler.ts.
 *
 * Solo se espera a Docker cuando no hay lista, cuando ha salido una versión nueva (`version`) o
 * cuando el panel ha borrado una imagen. Si alguien la borra fuera del panel, el botón «Volver»
 * sigue unos segundos: la ruta comprueba la imagen antes de desplegar y lo explica.
 */
import { dockerQuery } from './client';

/** Antigüedad a partir de la cual se pide otra lista por detrás. */
const REFRESCO_MS = 10_000;
/** Tope de servicios recordados; al pasarlo se olvida el más antiguo. */
const MAX_REPOSITORIOS = 500;

interface Entrada {
  version: string;
  etiquetas: Set<string>;
  at: number;
}

const listas = new Map<string, Entrada>();
const enCurso = new Map<string, Promise<Set<string>>>();
/** Sube con cada borrado: una lista pedida antes no se guarda después. */
let epoca = 0;

async function pedir(repositorio: string, version: string): Promise<Set<string>> {
  const clave = `${epoca}|${version}|${repositorio}`;
  const yaPedida = enCurso.get(clave);
  if (yaPedida) return yaPedida;
  const desde = epoca;
  const at = Date.now();
  const trabajo = (async () => {
    const lista = await dockerQuery.listImages({ filters: { reference: [repositorio] } as any });
    const etiquetas = new Set<string>();
    for (const img of lista) for (const tag of img.RepoTags ?? []) etiquetas.add(tag);
    if (desde === epoca) {
      listas.delete(repositorio);
      listas.set(repositorio, { version, etiquetas, at });
      if (listas.size > MAX_REPOSITORIOS) listas.delete(listas.keys().next().value!);
    }
    return etiquetas;
  })().finally(() => enCurso.delete(clave));
  enCurso.set(clave, trabajo);
  return trabajo;
}

/**
 * Etiquetas presentes en el servidor para un repositorio (`skyway/<proyecto>-<servicio>`).
 * `version` identifica el último despliegue correcto: si cambia, la lista guardada no sirve.
 */
export async function imageTagsOf(repositorio: string, version = ''): Promise<Set<string>> {
  const guardada = listas.get(repositorio);
  if (!guardada || guardada.version !== version) return pedir(repositorio, version);
  if (Date.now() - guardada.at > REFRESCO_MS) void pedir(repositorio, version).catch(() => undefined);
  return guardada.etiquetas;
}

/** Tras borrar una imagen: la lectura siguiente vuelve a preguntar a Docker. */
export function olvidarEtiquetas(): void {
  epoca += 1;
  listas.clear();
}
