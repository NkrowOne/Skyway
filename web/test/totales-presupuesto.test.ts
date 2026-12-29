import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Importes } from '../src/components/negocio/FilaPresupuesto';
import { TotalesPresupuesto } from '../src/components/negocio/TotalesPresupuesto';
import { dinero, type QuoteBucket, type QuoteTotals } from '../src/negocio';

// Importes ficticios de la respuesta del servidor, no se recalculan en el panel.
const bucket = (base: number, tax = 0): QuoteBucket => ({
  subtotalCents: base,
  discountCents: 0,
  baseCents: base,
  taxCents: tax,
  irpfCents: 0,
  totalCents: base + tax,
  breakdown: [],
});
const totales: QuoteTotals = {
  once: bucket(20000, 4200),
  monthly: bucket(5000, 1050),
  yearly: bucket(10000, 2100),
  dueOnAccept: { baseCents: 20000, taxCents: 4200, totalCents: 24200, firstYearCents: 0 },
};
const render = (totals: QuoteTotals): string =>
  renderToStaticMarkup(createElement(TotalesPresupuesto, { totals, currency: 'EUR', depositPct: 100 }));

describe('periodos de los totales del presupuesto en el panel', () => {
  it('muestra el total mensual del primer año y el que empieza desde el segundo', () => {
    const primerAnio = bucket(2000, 420);
    const conAplazamiento = { ...totales, monthlyFirstYear: primerAnio };
    const html = render(conAplazamiento);
    expect(html).toContain('Cada mes, primer año');
    expect(html).toContain(dinero(2420, 'EUR') + ' /mes');
    expect(html).toContain('Cada mes, desde el segundo año');
    expect(html).toContain(dinero(6050, 'EUR') + ' /mes');
    expect(html).toContain(dinero(24200, 'EUR'));
  });

  it('explicita todas las cuotas mensuales aplazadas y las anuales desde el segundo año', () => {
    const conAplazamiento = { ...totales, monthlyFirstYear: bucket(0), yearlyFromSecondYear: true as const };
    const html = render(conAplazamiento);
    expect(html).toContain('Sin cuota mensual durante el primer año.');
    expect(html).toContain('Cada mes, desde el segundo año');
    expect(html).toContain('Cada año, desde el segundo año');
    expect(html).toContain(dinero(12100, 'EUR') + ' /año');
    // No presenta una segunda cantidad mensual de cero como una partida.
    expect(html).not.toContain(dinero(0, 'EUR') + ' /mes');
  });

  it('preserva títulos y pago inicial si el servidor no indica aplazamiento', () => {
    const html = render(totales);
    expect(html).toContain('>Cada mes<');
    expect(html).toContain('>Cada año<');
    expect(html).toContain('>Al aceptar<');
    expect(html).toContain(dinero(24200, 'EUR'));
    expect(html).not.toContain('segundo año');
    expect(html).not.toContain('primer año');
  });

  it('conserva el pago de una primera anualidad que sí se cobra al aceptar', () => {
    const conAnualidad = {
      ...totales,
      yearlyFromSecondYear: true as const,
      dueOnAccept: { baseCents: 30000, taxCents: 6300, totalCents: 36300, firstYearCents: 12100 },
    };
    const html = render(conAnualidad);
    expect(html).toContain('Cada año, desde el segundo año');
    expect(html).toContain('Incluye la primera anualidad');
    expect(html).toContain(dinero(36300, 'EUR'));
    expect(html).toContain(dinero(12100, 'EUR'));
  });
});

describe('periodos en la lista de presupuestos', () => {
  const base = { onceTotalCents: 0, monthlyTotalCents: 3497, yearlyTotalCents: 0, currency: 'USD' };
  const texto = (q: Parameters<typeof Importes>[0]['q']) =>
    renderToStaticMarkup(createElement(Importes, { q })).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const importe = (cents: number) => dinero(cents, base.currency).replace(/\s+/g, ' ');

  it('distingue las dos cuotas sin sumarlas y mantiene la moneda del presupuesto', () => {
    const fila = texto({ ...base, monthlyFirstYearCents: 1089, monthlyFromSecondYear: true });
    expect(fila).toBe(`${importe(1089)} /mes Primer año ${importe(3497)} /mes Desde el 2.º año`);
  });

  it('indica cuándo empiezan las cuotas aplazadas sin inventar otra partida a cero', () => {
    const fila = texto({ ...base, monthlyFirstYearCents: 0, monthlyFromSecondYear: true, yearlyTotalCents: 12100, yearlyFromSecondYear: true });
    expect(fila).toBe(`${importe(3497)} /mes Desde el 2.º año ${importe(12100)} /año Desde el 2.º año`);
  });

  it('conserva los importes sin aplazamiento de servidores anteriores', () => {
    expect(texto({ ...base, onceTotalCents: 24200 })).toBe(`${importe(24200)} + ${importe(3497)} /mes`);
  });
});
