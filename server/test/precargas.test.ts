/**
 * Cada pantalla del panel adelanta la descarga de su código (web/src/App.tsx, PRECARGAS). Sin eso
 * espera un viaje más al servidor antes de pedir sus datos. Aquí se comprueba que ninguna falta y
 * que cada dirección adelanta su propia página, no otra.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const app = readFileSync(resolve(__dirname, '../../web/src/App.tsx'), 'utf8');
const perezosas = new Map([...app.matchAll(/const (\w+) = lazy\(\(\) => import\('([^']+)'\)\)/g)].map((x) => [x[1], x[2]]));
const marco = app.slice(app.indexOf('<Route element={<Layout />}>'));
const rutas = [...marco.matchAll(/<Route path="([^"*]+)" element=\{<(\w+) \/>\}/g)].map((x) => ({ ruta: x[1], modulo: perezosas.get(x[2]) }));
const precargas = [...app.matchAll(/^ {2}\[\/(.+)\/, \(\) => import\('([^']+)'\)\],$/gm)].map((x) => ({ patron: new RegExp(x[1]), modulo: x[2] }));

describe('precarga de las pantallas del panel', () => {
  it('lee las rutas y las precargas del fichero', () => {
    expect(rutas.length).toBeGreaterThan(20);
    expect(precargas.length).toBeGreaterThanOrEqual(rutas.length - 1);
  });

  it.each(rutas)('$ruta adelanta $modulo', ({ ruta, modulo }) => {
    const direccion = ruta.replace(/:\w+/g, 'abc_123');
    expect(modulo).toBeTruthy();
    expect(precargas.find((p) => p.patron.test(direccion))?.modulo).toBe(modulo);
  });
});
