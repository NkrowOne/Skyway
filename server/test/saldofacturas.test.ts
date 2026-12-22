/** Qué se debe y qué hay que devolver cuando hay rectificativas. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, createInvoice, createWorkspaceRow, facturasConSaldoPosible, initDb, listAllInvoices, negocioRun } from '../src/db';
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

describe('las facturas que se leen para el resumen', () => {
  beforeAll(() => initDb());
  afterAll(() => closeDb());

  it('dan los mismos saldos que leerlas todas, sin traer las cobradas que nadie rectifica', () => {
    const ws = createWorkspaceRow('Saldos').id;
    const estados = ['draft', 'issued', 'paid', 'void'] as const;
    const crear = (status: F['status'], total_cents: number, original?: string): string =>
      createInvoice({
        workspace_id: ws, period_start: 0, period_end: 1, currency: 'EUR', status, total_cents, subtotal_cents: total_cents, tax_cents: 0, tax_rate: 0, lines: '[]', plan_name: null,
        issued_at: status === 'draft' ? null : 1, paid_at: status === 'paid' ? 2 : null, notes: null,
        ...(original ? { invoice_type: 'rectificativa' as const, rectifies_invoice_id: original } : {}),
      } as Parameters<typeof createInvoice>[0]).id;
    const sueltas = estados.map((e) => crear(e, 100));
    for (const original of estados) for (const e of estados) for (const importe of [-100, -30, 21]) crear(e, importe, crear(original, 100));
    // Una rectificativa cuya original ya no está.
    const perdida = crear('paid', 100);
    crear('issued', 40, perdida);
    negocioRun('DELETE FROM workspace_invoices WHERE id = ?', perdida);

    const leidas = facturasConSaldoPosible();
    const orden = (m: Map<string, number>) => [...m].sort();
    const [pocas, todas] = [saldosDeFacturas(leidas), saldosDeFacturas(listAllInvoices())];
    expect(orden(pocas.porCobrar)).toEqual(orden(todas.porCobrar));
    expect(orden(pocas.porDevolver)).toEqual(orden(todas.porDevolver));
    expect(todas.porCobrar.size).toBeGreaterThan(5);
    expect(todas.porDevolver.size).toBeGreaterThan(1);
    const ids = new Set(leidas.map((f) => f.id));
    expect(sueltas.map((id) => ids.has(id))).toEqual([true, true, false, false]);
  });
});
