import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDb, createProduct, createSubscription, createWorkspaceRow, getSubscription, getWorkspace, initDb, setWorkspaceSubscriptionsStatus, updateSubscription, updateWorkspace } from '../src/db';
import { generateCycleDraft } from '../src/routes/billing';

beforeAll(() => initDb());
afterAll(() => closeDb());

/** Una cuota mensual activa desde enero y suspendida por impago el 16 de febrero. */
const suspendida = () => {
  const ws = createWorkspaceRow('Cliente', { billing_day: 1 });
  updateWorkspace(ws.id, { last_billed_period_end: new Date(2027, 1, 1).getTime() });
  const p = createProduct({ name: 'Mantenimiento', billing_model: 'subscription', interval: 'monthly', price_cents: 2800, tax_rate: 21, currency: 'EUR' });
  const sub = createSubscription({ workspace_id: ws.id, product_id: p.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'monthly', status: 'active', anchor_day: 1, started_at: new Date(2027, 0, 1).getTime(), cancelled_at: null });
  const corte = new Date(2027, 1, 16).getTime();
  updateSubscription(sub.id, { status: 'paused', paused_by: 'dunning', status_changed_at: corte });
  return { ws: ws.id, sub: sub.id, corte };
};
const mes = (m: number) => ({ start: new Date(2027, m, 1).getTime(), end: new Date(2027, m + 1, 1).getTime() });

describe('los días suspendidos no se facturan al terminar', () => {
  it.each([
    ['por impago', ({ ws }: { ws: string; sub: string }) => { setWorkspaceSubscriptionsStatus(ws, 'paused', 'cancelled'); }],
    ['desde el panel', ({ sub }: { ws: string; sub: string }) => updateSubscription(sub, { status: 'cancelled', cancelled_at: Date.now() })],
  ])('cancelada %s: la factura llega hasta la suspensión', (_, cancelar) => {
    const c = suspendida();
    cancelar(c);
    expect(getSubscription(c.sub)).toMatchObject({ status: 'cancelled', status_changed_at: c.corte });
    // Marzo entero estuvo suspendida: no hay nada que facturar.
    expect(generateCycleDraft(getWorkspace(c.ws)!, mes(2))).toBeNull();
    // De febrero, los 15 días en que se prestó.
    expect(generateCycleDraft(getWorkspace(c.ws)!, mes(1))!.subtotal_cents).toBe(1500);
  });

  it('una cuota activa se cancela con la fecha del día', () => {
    const c = suspendida();
    updateSubscription(c.sub, { status: 'active', status_changed_at: c.corte });
    setWorkspaceSubscriptionsStatus(c.ws, 'active', 'cancelled');
    expect(getSubscription(c.sub)!.status_changed_at).toBeGreaterThan(Date.now() - 60_000);
  });
});
