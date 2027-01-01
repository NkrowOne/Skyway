import { describe, expect, it } from 'vitest';
import { condicionesDeWeb, conAltaDeWebEnDosPagos } from '../src/negocio';

const fabrica = { depositPct: '100', recurringStart: 'on_payment' as const };
const enDosPagos = { depositPct: '50', recurringStart: 'manual' as const };

describe('condiciones de las webs en dos pagos', () => {
  it('solo cuenta el alta de Esencial, Profesional y a medida', () => {
    const linea = (label: string, period = 'once', precio = 39900) => conAltaDeWebEnDosPagos([{ label, period, precio }]);
    expect(linea('Web Esencial')).toBe(true);
    expect(linea('Web a medida')).toBe(true);
    expect(linea('Web de una página')).toBe(false);
    expect(linea('Web Esencial, cuota', 'monthly')).toBe(false);
    expect(linea('Web Profesional', 'once', 0)).toBe(false);
  });

  it('al añadirla pone 50 % y manual; al quitarla lo deshace', () => {
    expect(condicionesDeWeb(fabrica, false, true, 'on_payment')).toEqual(enDosPagos);
    expect(condicionesDeWeb(enDosPagos, true, false, 'on_payment')).toEqual(fabrica);
  });

  it('no toca lo que se haya cambiado a mano ni un presupuesto que ya la tenía', () => {
    const aMano = { depositPct: '30', recurringStart: 'on_payment' as const };
    expect(condicionesDeWeb(aMano, false, true, 'on_payment')).toBe(aMano);
    expect(condicionesDeWeb(fabrica, true, true, 'on_payment')).toBe(fabrica);
  });
});
