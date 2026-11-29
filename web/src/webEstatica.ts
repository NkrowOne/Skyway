import { Service } from './types';

/**
 * Webs estáticas en el panel: qué servicio lo es y cómo se sube su contenido.
 *
 * Una web subida a Skyway es un servicio de imagen con `staticSite`; una
 * publicada desde un repositorio es un servicio de repositorio con el
 * constructor `static`. Las dos se presentan igual («Web estática»).
 */

export function esWebSubida(service: Pick<Service, 'type' | 'config'>): boolean {
  return service.type === 'image' && !!service.config.staticSite;
}

export function esWebDeRepositorio(service: Pick<Service, 'type' | 'config'>): boolean {
  return service.type === 'git' && service.config.builder === 'static';
}

/** Un archivo que se va a subir, con la ruta que tendrá dentro de la web. */
export interface ArchivoParaSubir {
  file: File;
  path: string;
}

/** Restos del sistema operativo y del control de versiones: no forman parte de la web. */
function seDescarta(ruta: string): boolean {
  const partes = ruta.split('/');
  if (partes[0] === '__MACOSX' || partes.includes('.git')) return true;
  const nombre = partes[partes.length - 1].toLowerCase();
  return nombre === '.ds_store' || nombre === 'thumbs.db' || nombre === 'desktop.ini' || nombre.startsWith('._');
}

function limpiar(ruta: string): string {
  return ruta
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s !== '' && s !== '.')
    .join('/');
}

const ES_PAGINA = /\.html?$/i;

/**
 * Si todo cuelga de una única carpeta y dentro hay páginas, la web es el
 * contenido de esa carpeta (es lo que pasa al arrastrar «mi-web/»): se quita
 * para que `mi-web/index.html` quede en la raíz. Mismo criterio que el
 * servidor con los ZIP.
 */
export function quitarCarpetaComun(archivos: ArchivoParaSubir[]): { archivos: ArchivoParaSubir[]; carpeta: string | null } {
  if (archivos.length === 0) return { archivos, carpeta: null };
  const primera = archivos[0].path.split('/');
  if (primera.length < 2) return { archivos, carpeta: null };
  const raiz = primera[0];
  let hayPagina = false;
  for (const a of archivos) {
    const partes = a.path.split('/');
    if (partes.length < 2 || partes[0] !== raiz) return { archivos, carpeta: null };
    if (partes.length === 2 && ES_PAGINA.test(partes[1])) hayPagina = true;
  }
  if (!hayPagina) return { archivos, carpeta: null };
  return { archivos: archivos.map((a) => ({ file: a.file, path: a.path.slice(raiz.length + 1) })), carpeta: raiz };
}

/** Archivos de un `<input type="file">` (con `webkitdirectory`, cada uno trae su ruta relativa). */
export function archivosDeInput(lista: FileList | null): ArchivoParaSubir[] {
  const out: ArchivoParaSubir[] = [];
  for (const file of Array.from(lista ?? [])) {
    const ruta = limpiar((file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name);
    if (ruta && !seDescarta(ruta)) out.push({ file, path: ruta });
  }
  return out;
}

function leerEntradas(lector: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => lector.readEntries(resolve, reject));
}

function archivoDe(entrada: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entrada.file(resolve, reject));
}

async function recorrer(entrada: FileSystemEntry, prefijo: string, out: ArchivoParaSubir[]): Promise<void> {
  const ruta = prefijo ? `${prefijo}/${entrada.name}` : entrada.name;
  if (seDescarta(ruta)) return;
  if (entrada.isFile) {
    out.push({ file: await archivoDe(entrada as FileSystemFileEntry), path: ruta });
    return;
  }
  if (!entrada.isDirectory) return;
  const lector = (entrada as FileSystemDirectoryEntry).createReader();
  // `readEntries` entrega las entradas por tandas: hay que pedir hasta que devuelva una vacía.
  for (let tanda = await leerEntradas(lector); tanda.length > 0; tanda = await leerEntradas(lector)) {
    for (const hija of tanda) await recorrer(hija, ruta, out);
  }
}

/**
 * Archivos de un arrastre, con las carpetas recorridas. Las entradas se piden
 * en el mismo instante del `drop`: después, el navegador vacía el
 * `DataTransfer` y ya no se pueden leer.
 */
export async function archivosDeArrastre(datos: DataTransfer): Promise<ArchivoParaSubir[]> {
  const entradas: FileSystemEntry[] = [];
  const sueltos: File[] = [];
  for (const item of Array.from(datos.items ?? [])) {
    if (item.kind !== 'file') continue;
    const entrada = item.webkitGetAsEntry?.();
    if (entrada) entradas.push(entrada);
    else {
      const file = item.getAsFile();
      if (file) sueltos.push(file);
    }
  }
  const out: ArchivoParaSubir[] = [];
  for (const entrada of entradas) await recorrer(entrada, '', out);
  for (const file of sueltos) if (!seDescarta(file.name)) out.push({ file, path: file.name });
  // Sin soporte de entradas (navegadores antiguos): los archivos tal cual.
  if (out.length === 0 && entradas.length === 0) {
    for (const file of Array.from(datos.files ?? [])) if (!seDescarta(file.name)) out.push({ file, path: file.name });
  }
  return out;
}

/** ¿La selección es un único ZIP? Entonces lo extrae el servidor. */
export function esUnZip(archivos: ArchivoParaSubir[]): boolean {
  return archivos.length === 1 && !archivos[0].path.includes('/') && /\.zip$/i.test(archivos[0].file.name);
}

/** Página que se servirá en la raíz con esos archivos, o null si no hay ninguna. */
export function paginaDeInicio(rutas: string[]): string | null {
  const raiz = rutas.filter((r) => !r.includes('/'));
  if (raiz.includes('index.html')) return 'index.html';
  if (raiz.includes('index.htm')) return 'index.htm';
  const paginas = raiz.filter((r) => ES_PAGINA.test(r));
  return paginas.length === 1 ? paginas[0] : null;
}

async function mensajeDeError(res: Response): Promise<string> {
  const body = await res.json().catch(() => null);
  return (body as { error?: string } | null)?.error || `Error ${res.status}`;
}

export interface ProgresoSubida {
  /** Archivos terminados. */
  hechos: number;
  total: number;
  bytes: number;
  bytesTotal: number;
}

export interface ResultadoSubida {
  subidos: number;
  /** Archivos que no se han podido subir, con el motivo. */
  fallos: { path: string; error: string }[];
}

/** Subidas en paralelo: más no acelera (el disco es uno) y satura el túnel de quien entra por SSH. */
const EN_PARALELO = 4;

/**
 * Sube archivos a la web, de cuatro en cuatro. No se detiene en el primer
 * fallo —uno de quinientos no debe dejar los demás sin subir—, salvo que el
 * servidor diga que no queda espacio: a partir de ahí fallarían todos.
 */
export async function subirArchivos(
  serviceId: string,
  archivos: ArchivoParaSubir[],
  onProgreso?: (p: ProgresoSubida) => void,
  /** Carpeta de la web en la que se suben (vacía = la raíz). */
  carpeta = '',
): Promise<ResultadoSubida> {
  const bytesTotal = archivos.reduce((n, a) => n + a.file.size, 0);
  const progreso: ProgresoSubida = { hechos: 0, total: archivos.length, bytes: 0, bytesTotal };
  const fallos: ResultadoSubida['fallos'] = [];
  let siguiente = 0;
  let sinEspacio = false;
  onProgreso?.({ ...progreso });

  const trabajador = async () => {
    while (siguiente < archivos.length && !sinEspacio) {
      const a = archivos[siguiente++];
      const ruta = carpeta ? `${carpeta}/${a.path}` : a.path;
      try {
        const res = await fetch(`/api/services/${serviceId}/site/files?path=${encodeURIComponent(ruta)}`, {
          method: 'PUT',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: a.file,
        });
        if (!res.ok) {
          if (res.status === 413) sinEspacio = true;
          fallos.push({ path: ruta, error: await mensajeDeError(res) });
        }
      } catch (err) {
        fallos.push({ path: ruta, error: (err as Error).message || 'No se ha podido conectar con el servidor.' });
      }
      progreso.hechos += 1;
      progreso.bytes += a.file.size;
      onProgreso?.({ ...progreso });
    }
  };
  await Promise.all(Array.from({ length: Math.min(EN_PARALELO, archivos.length) }, trabajador));
  return { subidos: archivos.length - fallos.length, fallos };
}

export interface ResultadoZip {
  files: number;
  bytes: number;
  skipped: number;
  strippedRoot: string | null;
}

/** Sube un ZIP para que el servidor lo extraiga. `reemplazar` sustituye todo el contenido de la web. */
export async function subirZip(serviceId: string, zip: File, reemplazar: boolean): Promise<ResultadoZip> {
  const res = await fetch(`/api/services/${serviceId}/site/zip${reemplazar ? '?replace=1' : ''}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/zip' },
    body: zip,
  });
  if (!res.ok) throw new Error(await mensajeDeError(res));
  return (await res.json()) as ResultadoZip;
}

/** Contenido de un archivo de la web como texto (para el editor). */
export async function leerTexto(serviceId: string, ruta: string): Promise<string> {
  const res = await fetch(`/api/services/${serviceId}/site/file?path=${encodeURIComponent(ruta)}`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(await mensajeDeError(res));
  return res.text();
}

/** Guarda un texto como archivo de la web. */
export async function guardarTexto(serviceId: string, ruta: string, texto: string): Promise<void> {
  const res = await fetch(`/api/services/${serviceId}/site/files?path=${encodeURIComponent(ruta)}`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Blob([texto]),
  });
  if (!res.ok) throw new Error(await mensajeDeError(res));
}

/** Archivos que el editor del panel abre como texto. */
export function esEditable(ruta: string, size: number): boolean {
  return size <= 512 * 1024 && /\.(html?|css|js|mjs|json|txt|md|markdown|svg|xml|csv|yml|yaml|webmanifest|map)$/i.test(ruta);
}

/** Nombre para un servicio a partir de lo que se ha elegido para subir. */
export function nombreSugerido(archivos: ArchivoParaSubir[], carpeta: string | null): string {
  if (carpeta) return carpeta;
  if (esUnZip(archivos)) return archivos[0].file.name.replace(/\.zip$/i, '');
  if (archivos.length === 1) return archivos[0].file.name.replace(/\.[^.]+$/, '');
  return '';
}
