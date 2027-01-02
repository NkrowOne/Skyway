import { describe, expect, it } from 'vitest';
import { plazoDelBorrador } from '../src/nombrescatalogo';

const alta = (label: string) => plazoDelBorrador({ label, period: 'once', unitCents: 100 });

describe('plazo del primer borrador en la línea de alta', () => {
  // Con los nombres que tiene el catálogo: las altas de los planes llevan «, alta».
  it.each([
    ['Web de una página', 5],
    ['Tienda online, alta', 5],
    ['Web Esencial, alta', 10],
    ['Web Profesional, alta', 10],
    ['Web Esencial: con reservas', 10],
  ])('%s: %i días laborables', (nombre, dias) => {
    expect(alta(nombre)).toContain(`en un plazo de ${dias} días laborables`);
  });

  it('sin plazo en la web a medida, en las cuotas y en lo que no se cobra', () => {
    expect(alta('Web a medida, alta')).toBeUndefined();
    expect(alta('Web Esencial, cuota')).toBeUndefined();
    expect(plazoDelBorrador({ label: 'Web Esencial, alta', period: 'monthly', unitCents: 100 })).toBeUndefined();
    expect(plazoDelBorrador({ label: 'Web Esencial, alta', period: 'once', unitCents: 0 })).toBeUndefined();
  });
});
