/**
 * Un reloj que corre cinco veces más deprisa, para las pruebas del despliegue
 * que esperan de verdad (los 5 s de gracia de una copia nueva, los reintentos
 * del healthcheck…). Las esperas y la hora se escalan a la vez, así que el
 * orden y las proporciones son los de producción y su código no lleva atajos
 * para las pruebas. Se importa ANTES que nada de `src`.
 *
 * No más de cinco: lo que tarda el propio código no se acelera, y con un
 * factor mayor un ordenador ocupado agotaría plazos que en producción sobran.
 */
const FACTOR = 5;

const DateReal = globalThis.Date;
const inicio = DateReal.now();
const ahora = (): number => Math.round(inicio + (DateReal.now() - inicio) * FACTOR);

class DateRapido extends DateReal {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(ahora());
    else super(...(args as [number]));
  }
  static override now(): number {
    return ahora();
  }
}
globalThis.Date = DateRapido as DateConstructor;

const setTimeoutReal = globalThis.setTimeout;
const setIntervalReal = globalThis.setInterval;
globalThis.setTimeout = Object.assign(
  (fn: (...a: unknown[]) => void, ms = 0, ...a: unknown[]) => setTimeoutReal(fn, ms / FACTOR, ...a),
  setTimeoutReal,
) as typeof setTimeout;
globalThis.setInterval = ((fn: (...a: unknown[]) => void, ms = 0, ...a: unknown[]) =>
  setIntervalReal(fn, ms / FACTOR, ...a)) as typeof setInterval;
