import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeDb, createProduct, createSubscription, createWorkspaceRow, getSubscription, getWorkspace, initDb, reviveDunningSubscriptions, setWorkspaceSubscriptionsStatus, updateSubscription, updateWorkspace } from '../src/db';
import { generateCycleDraft } from '../src/routes/billing';

beforeAll(() => initDb());
afterAll(() => closeDb());
afterEach(() => vi.useRealTimers());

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

  // Pausada el 5, reanudada el 20 y terminada el 25: solo se facturan los cinco últimos días.
  it.each<[string, (ws: string, sub: string) => void, (ws: string, sub: string) => void]>([
    ['por impago, y cancelada con la cuenta', (ws) => void reviveDunningSubscriptions(ws, 'paused'), (ws) => void setWorkspaceSubscriptionsStatus(ws, 'active', 'cancelled')],
    ['desde el panel, y cancelada también allí', (_, sub) => updateSubscription(sub, { status: 'active', paused_by: null }), (_, sub) => updateSubscription(sub, { status: 'cancelled', cancelled_at: Date.now() })],
    ['con toda la cuenta, y pausada otra vez', (ws) => void setWorkspaceSubscriptionsStatus(ws, 'paused', 'active'), (ws) => void setWorkspaceSubscriptionsStatus(ws, 'active', 'paused')],
  ])('reanudada %s en el mismo mes: los días en pausa no se facturan', (_, reanudar, terminar) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 1, 1) });
    const { ws, sub } = suspendida();
    updateSubscription(sub, { status: 'paused', paused_by: 'dunning', status_changed_at: new Date(2027, 1, 5).getTime() });
    vi.setSystemTime(new Date(2027, 1, 20));
    reanudar(ws, sub);
    vi.setSystemTime(new Date(2027, 1, 25));
    terminar(ws, sub);
    expect(generateCycleDraft(getWorkspace(ws)!, mes(1))!.subtotal_cents).toBe(500);
  });
});
