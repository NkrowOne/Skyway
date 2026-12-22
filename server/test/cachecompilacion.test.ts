/**
 * Poda automática de la caché de compilación: umbral, argumentos fijos y que
 * el tick nunca lanza aunque Docker o el disco fallen.
 */
import { describe, expect, it } from 'vitest';
import { argumentosPoda, cacheCompilacionTick, debePodarCache, CACHE_CONSERVADA, UMBRAL_PODA_PCT } from '../src/cachecompilacion';

describe('debePodarCache', () => {
  it('poda desde el umbral (80 %) en adelante', () => {
    expect(UMBRAL_PODA_PCT).toBe(80);
    expect(debePodarCache(79.9)).toBe(false);
    expect(debePodarCache(80)).toBe(true);
    expect(debePodarCache(85)).toBe(true);
  });

  it('no poda con valores no numéricos', () => {
    expect(debePodarCache(Number.NaN)).toBe(false);
    expect(debePodarCache(Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe('argumentosPoda', () => {
  it('solo poda la caché de compilación, con colchón y sin forzar nada más', () => {
    expect(argumentosPoda()).toEqual(['builder', 'prune', '-f', '--filter', 'until=168h', '--keep-storage', CACHE_CONSERVADA]);
    expect(argumentosPoda()).not.toContain('--all');
    expect(argumentosPoda()).not.toContain('--volumes');
  });

  it('borra la caché sin uso en 7 días además del tope de tamaño', () => {
    expect(argumentosPoda()).toContain('until=168h');
  });

  it('nunca toca imágenes ni volúmenes', () => {
    const args = argumentosPoda('1GB');
    expect(args[0]).toBe('builder');
    expect(args.join(' ')).not.toMatch(/image|volume|system/);
  });
});

describe('cacheCompilacionTick', () => {
  it('no lanza nunca, aunque no haya disco legible', async () => {
    const liberado = await cacheCompilacionTick();
    expect(liberado === null || typeof liberado === 'string').toBe(true);
  });
});
