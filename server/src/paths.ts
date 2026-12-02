import path from 'path';

/**
 * ¿`target` es `root` o está dentro de él?
 *
 * Comparar rutas con `startsWith` no vale: `/x/dep_a` es prefijo de
 * `/x/dep_ab`, que es otro directorio; y un `..` en la ruta relativa se sale
 * del directorio sin que la cadena lo delate. Se resuelven las dos y se mira la
 * ruta relativa entre ellas. Es una comprobación léxica: no sigue enlaces
 * simbólicos.
 */
export function insideDir(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

/**
 * Directorio raíz de un servicio (`rootDir`) en su forma canónica: ruta
 * relativa al repositorio, con `/`, sin barras al principio ni al final.
 *
 * Railway enseña la raíz como «/» y los subdirectorios con la barra delante
 * («/apps/api»), y así los escribe la gente. `path.resolve` toma esa barra por
 * la raíz del SERVIDOR: «/» dejaba de ser el repositorio y el despliegue se
 * rechazaba por salirse de él. La barra inicial se quita ANTES de normalizar,
 * para que «/../x» siga siendo una salida y no se quede en «/x».
 *
 * - `undefined`: la raíz del repositorio ('', '.', '/', './', '\').
 * - `null`: la ruta se sale del repositorio ('..', '../x', 'a/../../b').
 */
export function normalizeRootDir(rootDir: string | null | undefined): string | undefined | null {
  if (rootDir == null) return undefined;
  const sinBarraInicial = rootDir.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const norm = path.posix.normalize(sinBarraInicial || '.').replace(/\/+$/, '');
  if (norm === '' || norm === '.') return undefined;
  if (norm === '..' || norm.startsWith('../')) return null;
  return norm;
}

/**
 * `rootDir` tal como se guarda en la config de un servicio importado (Railway):
 * normalizado, o sin tocar si se sale del repositorio, para que el despliegue
 * lo rechace con su error en vez de construir en silencio desde la raíz.
 */
export function rootDirImportado(rootDir: string | null | undefined): string | undefined {
  const rel = normalizeRootDir(rootDir);
  return rel === null ? (rootDir ?? undefined) : rel;
}

/** Mensaje de validación para un `rootDir` que se sale del repositorio. */
export const ROOT_DIR_FUERA = 'El directorio raíz debe estar dentro del repositorio (por ejemplo, apps/api).';

/**
 * Ruta absoluta del directorio raíz del servicio dentro del checkout. Lanza si
 * se sale del repositorio: es la frontera que impide que `docker build` (y la
 * lectura de `.env`, `railway.json` o `package.json`) toque ficheros del
 * servidor fuera del clon. `insideDir` se comprueba igualmente sobre la ruta
 * resuelta, aunque la normalización ya descarte las salidas.
 */
export function resolveRootDir(repoDir: string, rootDir: string | null | undefined): string {
  const rel = normalizeRootDir(rootDir);
  if (rel === null) throw new Error('rootDir fuera del repositorio');
  const dir = path.resolve(repoDir, rel ?? '.');
  if (!insideDir(repoDir, dir)) throw new Error('rootDir fuera del repositorio');
  return dir;
}
