/** Qué se debe y qué hay que devolver cuando hay rectificativas. */
import { describe, expect, it } from 'vitest';
import { saldosDeFacturas } from '../src/saldofacturas';

type F = Parameters<typeof saldosDeFacturas>[0][number];
const normal = (id: string, status: F['status'], total_cents: number): F => ({ id, status, total_cents, invoice_type: 'normal', rectifies_invoice_id: null });
const rect = (id: string, de: string, status: F['status'], total_cents: number): F => ({ id, status, total_cents, invoice_type: 'rectificativa', rectifies_invoice_id: de });
const saldos = (...f: F[]) => {
  const s = saldosDeFacturas(f);
  return { cobrar: Object.fromEntries(s.porCobrar), devolver: Object.fromEntries(s.porDevolver) };
};

describe('saldos de facturas', () => {
  it('sin rectificativas: solo lo emitido sin pagar', () => {
    expect(saldos(normal('a', 'issued', 100), normal('b', 'paid', 200), normal('c', 'draft', 300), normal('d', 'void', 400))).toEqual({ cobrar: { a: 100 }, devolver: {} });
  });
  it('factura sin pagar: total más sus rectificativas emitidas; un borrador no cuenta', () => {
    expect(saldos(normal('a', 'issued', 100), rect('r', 'a', 'issued', -30))).toEqual({ cobrar: { a: 70 }, devolver: {} });
    expect(saldos(normal('a', 'issued', 100), rect('r', 'a', 'issued', -100))).toEqual({ cobrar: {}, devolver: {} });
    expect(saldos(normal('a', 'issued', 100), rect('r', 'a', 'draft', -100))).toEqual({ cobrar: { a: 100 }, devolver: {} });
  });
  it('marcar pagada la rectificativa: el abono sigue restando y la diferencia cobrada no se pide otra vez', () => {
    expect(saldos(normal('a', 'issued', 100), rect('r', 'a', 'paid', -100)).cobrar).toEqual({});
    expect(saldos(normal('a', 'issued', 100), rect('r', 'a', 'paid', 20)).cobrar).toEqual({ a: 100 });
  });
  it('factura pagada: el abono es por devolver hasta que se paga, y no toca otras deudas', () => {
    expect(saldos(normal('a', 'paid', 100), rect('r', 'a', 'issued', -100), normal('b', 'issued', 500))).toEqual({ cobrar: { b: 500 }, devolver: { r: 100 } });
    expect(saldos(normal('a', 'paid', 100), rect('r', 'a', 'paid', -100))).toEqual({ cobrar: {}, devolver: {} });
  });
  it('factura pagada con una diferencia a favor de la empresa: se debe esa diferencia', () => {
    expect(saldos(normal('a', 'paid', 100), rect('r', 'a', 'issued', 21))).toEqual({ cobrar: { r: 21 }, devolver: {} });
  });
});
