import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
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
