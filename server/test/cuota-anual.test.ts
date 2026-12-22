/**
 * Cuotas anuales con pausas: la anualidad que vence con la suscripción parada se
 * cobra al reanudarla, y nunca se cobra dos veces.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createProduct, createSubscription, createWorkspaceRow, getWorkspace, initDb, negocioGet, negocioRun, updateWorkspace } from '../src/db';
import { cutoffAfter, generateCycleDraft, issueInvoice } from '../src/routes/billing';
import type { InvoiceLine, InvoiceRow } from '../src/types';

/** Medianoche local del día `d` del mes `m` (1-12). */
const dia = (a: number, m: number, d: number) => new Date(a, m - 1, d).getTime();

beforeAll(() => {
  initDb();
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Emisor SL', taxId: 'B12345674', address: 'Calle Mayor 1' });
});
afterAll(() => closeDb());

let n = 0;
/** Cuenta con una cuota de 30 € al año contratada el 15-3-2024, facturada hasta el 1-3-2025. */
function cuenta() {
  const ws = createWorkspaceRow(`Cuenta ${++n}`, { billing_day: 1 });
  updateWorkspace(ws.id, { billing_tax_id: 'A11111119', billing_address: 'Calle Mayor 1, 28001 Madrid', last_billed_period_end: dia(2025, 3, 1) });
  const p = createProduct({ name: `Renovación ${n}`, billing_model: 'subscription', interval: 'yearly', price_cents: 3000, tax_rate: 21, currency: 'EUR' });
  const s = createSubscription({
    workspace_id: ws.id, product_id: p.id, service_id: null, qty: 1, unit_cents: 3000, currency: 'EUR',
    interval: 'yearly', status: 'active', anchor_day: 1, started_at: dia(2024, 3, 15), cancelled_at: null,
  });
  return { wsId: ws.id, subId: s.id, producto: p.name };
}

const estado = (id: string, status: string, cuando: number) => negocioRun('UPDATE workspace_subscriptions SET status = ?, status_changed_at = ? WHERE id = ?', status, cuando, id);

/** Factura y emite el ciclo que empieza en esa fecha; devuelve cuántas anualidades cobra. */
function facturar(wsId: string, start: number): { cobradas: number; inv: InvoiceRow | null } {
  const inv = generateCycleDraft(getWorkspace(wsId)!, { start, end: cutoffAfter(start, 1) });
  if (inv) issueInvoice(inv.id);
  return { inv, cobradas: inv ? (JSON.parse(inv.lines) as InvoiceLine[]).filter((l) => l.annualFee).length : 0 };
}

describe('cuota anual y pausas', () => {
  it('sin pausas se cobra una vez, en el ciclo del aniversario', () => {
    const c = cuenta();
    expect(facturar(c.wsId, dia(2025, 3, 1)).cobradas).toBe(1);
    expect(facturar(c.wsId, dia(2025, 4, 1)).cobradas).toBe(0);
    expect(facturar(c.wsId, dia(2026, 3, 1)).cobradas).toBe(1);
  });

  it('si vence durante una pausa, no se cobra parada y sí al reanudarla, una sola vez', () => {
    const c = cuenta();
    estado(c.subId, 'paused', dia(2025, 3, 5));
    expect(facturar(c.wsId, dia(2025, 3, 1)).cobradas).toBe(0);
    expect(facturar(c.wsId, dia(2025, 4, 1)).cobradas).toBe(0);
    estado(c.subId, 'active', dia(2025, 5, 10));
    const { inv, cobradas } = facturar(c.wsId, dia(2025, 5, 1));
    expect(cobradas).toBe(1);
    expect(inv!.subtotal_cents).toBe(3000);
    expect((JSON.parse(inv!.lines) as InvoiceLine[])[0].annualFee).toEqual({ subscriptionId: c.subId, dueAt: dia(2025, 3, 15) });
    expect(facturar(c.wsId, dia(2025, 6, 1)).cobradas).toBe(0);
    // El aniversario no se mueve por la pausa.
    expect(facturar(c.wsId, dia(2026, 3, 1)).cobradas).toBe(1);
  });

  it('pausar y reanudar después de cobrarla no la cobra otra vez', () => {
    const c = cuenta();
    expect(facturar(c.wsId, dia(2025, 3, 1)).cobradas).toBe(1);
    estado(c.subId, 'paused', dia(2025, 4, 5));
    facturar(c.wsId, dia(2025, 4, 1));
    estado(c.subId, 'active', dia(2025, 5, 10));
    expect(facturar(c.wsId, dia(2025, 5, 1)).cobradas).toBe(0);
  });

  it('pausa y reanudación dentro del ciclo del aniversario: una anualidad', () => {
    const c = cuenta();
    estado(c.subId, 'active', dia(2025, 3, 20)); // pausada del 10 al 20
    expect(facturar(c.wsId, dia(2025, 3, 1)).cobradas).toBe(1);
    estado(c.subId, 'active', dia(2025, 4, 20));
    expect(facturar(c.wsId, dia(2025, 4, 1)).cobradas).toBe(0);
  });

  it('una factura anterior, sin el vínculo en la línea, también cuenta como cobrada', () => {
    const c = cuenta();
    const { inv } = facturar(c.wsId, dia(2025, 3, 1));
    negocioRun('UPDATE workspace_invoices SET lines = ? WHERE id = ?', JSON.stringify([{ label: `${c.producto} (anual)`, kind: 'subscription', qty: 1, unitCents: 3000, amountCents: 3000 }]), inv!.id);
    estado(c.subId, 'active', dia(2025, 5, 10));
    expect(facturar(c.wsId, dia(2025, 5, 1)).cobradas).toBe(0);
  });

  it('un borrador pendiente de emitir con la anualidad impide cobrarla otra vez; anulada, vuelve a deberse', () => {
    const c = cuenta();
    const borrador = generateCycleDraft(getWorkspace(c.wsId)!, { start: dia(2025, 3, 1), end: dia(2025, 4, 1) })!;
    estado(c.subId, 'active', dia(2025, 5, 10));
    expect(facturar(c.wsId, dia(2025, 5, 1)).cobradas).toBe(0);
    negocioRun("UPDATE workspace_invoices SET status = 'void' WHERE id = ?", borrador.id);
    expect(generateCycleDraft(getWorkspace(c.wsId)!, { start: dia(2025, 5, 1), end: dia(2025, 6, 1) })).not.toBeNull();
    expect(negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM workspace_invoices WHERE workspace_id = ?', c.wsId)?.n).toBe(2);
  });
});
