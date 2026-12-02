import path from 'path';
import { describe, expect, it } from 'vitest';
import { insideDir, normalizeRootDir, resolveRootDir, rootDirImportado } from '../src/paths';

describe('insideDir', () => {
  const root = path.resolve('/x/dep_a');

  it('acepta el propio directorio y sus descendientes', () => {
    expect(insideDir(root, root)).toBe(true);
    expect(insideDir(root, path.join(root, 'apps', 'api'))).toBe(true);
    // Un `..` que no llega a salirse sigue dentro.
    expect(insideDir(root, path.join(root, 'apps', '..', 'Dockerfile'))).toBe(true);
  });

  it('rechaza un hermano que comparte prefijo (donde startsWith fallaba)', () => {
    expect(insideDir(root, path.resolve('/x/dep_ab'))).toBe(false);
    expect(insideDir(root, path.resolve('/x/dep_ab/apps'))).toBe(false);
  });

  it('rechaza las salidas con .. y las rutas absolutas ajenas', () => {
    expect(insideDir(root, path.join(root, '..'))).toBe(false);
    expect(insideDir(root, path.join(root, '..', '..', 'etc', 'passwd'))).toBe(false);
    expect(insideDir(root, path.join(root, 'apps', '..', '..', 'otro'))).toBe(false);
    expect(insideDir(root, path.resolve('/etc/passwd'))).toBe(false);
  });
});

describe('normalizeRootDir', () => {
  it('la raíz del repositorio, se escriba como se escriba, es undefined', () => {
    for (const raiz of [undefined, null, '', '   ', '.', './', '/', '//', '\\', './/']) {
      expect(normalizeRootDir(raiz), JSON.stringify(raiz)).toBeUndefined();
    }
  });

  it('quita las barras del principio y del final (Railway escribe «/apps/api»)', () => {
    expect(normalizeRootDir('/apps/api')).toBe('apps/api');
    expect(normalizeRootDir('apps/api/')).toBe('apps/api');
    expect(normalizeRootDir('//apps//api//')).toBe('apps/api');
    expect(normalizeRootDir('./apps/api')).toBe('apps/api');
    expect(normalizeRootDir('  /apps/api/  ')).toBe('apps/api');
    expect(normalizeRootDir('apps/api')).toBe('apps/api');
  });

  it('convierte las barras invertidas en /', () => {
    expect(normalizeRootDir('apps\\api')).toBe('apps/api');
    expect(normalizeRootDir('\\apps\\api\\')).toBe('apps/api');
  });

  it('resuelve los .. que no se salen', () => {
    expect(normalizeRootDir('apps/web/../api')).toBe('apps/api');
    expect(normalizeRootDir('apps/..')).toBeUndefined();
  });

  it('devuelve null para lo que se sale del repositorio', () => {
    for (const fuera of ['..', '../', '../x', 'a/../../b', '/..', '/../etc', '\\..\\x', './../x']) {
      expect(normalizeRootDir(fuera), fuera).toBeNull();
    }
  });
});

describe('resolveRootDir', () => {
  const repo = path.resolve('/srv/builds/dep_1');

  it('ancla «/» y «/apps/api» en el clon, no en la raíz del servidor', () => {
    expect(resolveRootDir(repo, '/')).toBe(repo);
    expect(resolveRootDir(repo, '/apps/api')).toBe(path.join(repo, 'apps', 'api'));
    expect(resolveRootDir(repo, './')).toBe(repo);
    expect(resolveRootDir(repo, '')).toBe(repo);
    expect(resolveRootDir(repo, undefined)).toBe(repo);
    expect(resolveRootDir(repo, 'apps/api/')).toBe(path.join(repo, 'apps', 'api'));
  });

  it('sigue rechazando las salidas del repositorio', () => {
    for (const fuera of ['..', '../x', 'a/../../b', '/../etc']) {
      expect(() => resolveRootDir(repo, fuera), fuera).toThrow('rootDir fuera del repositorio');
    }
  });
});

describe('rootDirImportado', () => {
  it('guarda normalizado lo que llega de Railway', () => {
    expect(rootDirImportado('/')).toBeUndefined();
    expect(rootDirImportado(null)).toBeUndefined();
    expect(rootDirImportado('/apps/api/')).toBe('apps/api');
  });

  it('deja tal cual lo que se sale, para que el despliegue lo rechace', () => {
    expect(rootDirImportado('../x')).toBe('../x');
  });
});
