/**
 * Caché de compilación de Docker: qué se poda, el tope en un Docker antiguo,
 * una sola poda a la vez y que un Docker caído no rompe nada.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { cacheCompilacionTick, liberado, limpiarCacheCompilacion, podarCache } from '../src/cachecompilacion';
import { initDb } from '../src/db';

beforeAll(() => initDb());

describe('caché de compilación', () => {
  it('quita la que nadie usa y aplica el tope, en dos podas separadas', async () => {
    const ordenes: string[] = [];
    const pasos = await podarCache(async (args) => {
      ordenes.push(args.join(' '));
      return 'ID\tRECLAIMABLE\nTotal:\t120MB\n';
    });
    // Juntos en una orden, Docker no aplicaría el tope a la caché reciente.
    expect(ordenes).toEqual(['builder prune -f --filter until=168h', 'builder prune -f --max-used-space 20GB']);
    expect(pasos).toEqual(['120MB', '120MB']);
  });

  it('con un Docker anterior a la 28 aplica el mismo tope con su nombre antiguo', async () => {
    const ordenes: string[] = [];
    await podarCache(async (args) => {
      ordenes.push(args.join(' '));
      if (args.includes('--max-used-space')) throw new Error('unknown flag: --max-used-space');
      return 'Total:\t0B\n';
    });
    expect(ordenes.at(-1)).toBe('builder prune -f --keep-storage 20GB');
  });

  it('lee lo liberado, y nada cuando no se libera', () => {
    expect(liberado('Total:\t1.5GB\n')).toBe('1.5GB');
    expect(liberado('Total reclaimed space: 3GB')).toBe('3GB');
    expect(liberado('Total:\t0B\n')).toBeNull();
    expect(liberado('')).toBeNull();
  });

  it('dos despliegues a la vez comparten una poda, y el repaso espera un día', async () => {
    const docker = vi.fn(async () => 'Total:\t0B\n');
    await Promise.all([limpiarCacheCompilacion(undefined, docker), limpiarCacheCompilacion(undefined, docker)]);
    expect(docker).toHaveBeenCalledTimes(2); // las dos órdenes de una sola poda
    expect(cacheCompilacionTick(Date.now(), undefined, docker)).toBeNull();
    await cacheCompilacionTick(Date.now() + 25 * 3600_000, undefined, docker);
    expect(docker).toHaveBeenCalledTimes(4);
  });

  it('un Docker caído solo deja una línea en el registro', async () => {
    const log = vi.fn();
    await limpiarCacheCompilacion(log, async () => {
      throw new Error('sin conexión');
    });
    expect(log).toHaveBeenCalledWith('Caché de compilación: sin conexión');
  });
});
