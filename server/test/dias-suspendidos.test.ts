import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeDb, createProduct, createSubscription, createWorkspaceRow, getSubscription, getWorkspace, initDb, negocioRun, reviveDunningSubscriptions, setWorkspaceSubscriptionsStatus, updateSubscription, updateWorkspace } from '../src/db';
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
/** La misma cuota, activa, con el reloj en febrero. */
const activa = () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 1, 1) });
  const { ws, sub } = suspendida();
  negocioRun('DELETE FROM pausas_cuota WHERE subscription_id = ?', sub);
  negocioRun("UPDATE workspace_subscriptions SET status = 'active', status_changed_at = started_at, paused_by = NULL WHERE id = ?", sub);
  return { ws, sub };
};
const dia = (d: number): void => void vi.setSystemTime(new Date(2027, 1, d));
const pausar = (ws: string, d: number): void => {
  dia(d);
  setWorkspaceSubscriptionsStatus(ws, 'active', 'paused');
};
const subtotal = (ws: string): number => generateCycleDraft(getWorkspace(ws)!, mes(1))!.subtotal_cents;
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

  // Pausada el 5, reanudada el 20 y terminada el 25: cuatro días antes y cinco después.
  it.each<[string, (ws: string, sub: string) => void, (ws: string, sub: string) => void]>([
    ['por impago, y cancelada con la cuenta', (ws) => void reviveDunningSubscriptions(ws, 'paused'), (ws) => void setWorkspaceSubscriptionsStatus(ws, 'active', 'cancelled')],
    ['desde el panel, y cancelada también allí', (_, sub) => updateSubscription(sub, { status: 'active', paused_by: null }), (_, sub) => updateSubscription(sub, { status: 'cancelled', cancelled_at: Date.now() })],
    ['con toda la cuenta, y pausada otra vez', (ws) => void setWorkspaceSubscriptionsStatus(ws, 'paused', 'active'), (ws) => void setWorkspaceSubscriptionsStatus(ws, 'active', 'paused')],
  ])('reanudada %s en el mismo mes: se cobra lo servido y no los días en pausa', (_, reanudar, terminar) => {
    const { ws, sub } = activa();
    pausar(ws, 5);
    dia(20);
    reanudar(ws, sub);
    dia(25);
    terminar(ws, sub);
    expect(subtotal(ws)).toBe(900);
  });

  // 28 € en febrero: un euro por día.
  it('impago, pago y baja seguidos no dejan gratis los días anteriores', () => {
    const { ws, sub } = activa();
    pausar(ws, 20);
    dia(21);
    reviveDunningSubscriptions(ws, 'paused');
    dia(22);
    updateSubscription(sub, { status: 'cancelled', cancelled_at: Date.now() });
    expect(subtotal(ws)).toBe(2000);
  });

  it('dos pausas en el mes, y sigue activa: se restan las dos', () => {
    const { ws } = activa();
    for (const [desde, hasta] of [[5, 8], [15, 20]]) {
      pausar(ws, desde);
      dia(hasta);
      reviveDunningSubscriptions(ws, 'paused');
    }
    expect(subtotal(ws)).toBe(2000);
  });

  it.each(['paused', 'cancelled'])('volver a marcar como «%s» lo que ya lo estaba no cambia la fecha ni el importe', (status) => {
    const { ws, sub } = activa();
    dia(11);
    updateSubscription(sub, { status, paused_by: 'manual', cancelled_at: status === 'cancelled' ? Date.now() : null });
    const antes = { fecha: getSubscription(sub)!.status_changed_at, importe: subtotal(ws) };
    dia(20);
    updateSubscription(sub, { status, paused_by: 'manual' });
    expect({ fecha: getSubscription(sub)!.status_changed_at, importe: subtotal(ws) }).toEqual(antes);
  });

  it('una pausa de un minuto apenas cambia el importe', () => {
    const { ws, sub } = activa();
    pausar(ws, 20);
    vi.setSystemTime(Date.now() + 60_000);
    reviveDunningSubscriptions(ws, 'paused');
    dia(28);
    updateSubscription(sub, { status: 'cancelled', cancelled_at: Date.now() });
    expect(subtotal(ws)).toBe(2700);
  });

  it('un mes servido entero y sin facturar no cambia por una pausa del mes siguiente', () => {
    const { ws, sub } = activa();
    vi.setSystemTime(new Date(2027, 2, 2));
    setWorkspaceSubscriptionsStatus(ws, 'active', 'paused');
    vi.setSystemTime(new Date(2027, 2, 3));
    reviveDunningSubscriptions(ws, 'paused');
    vi.setSystemTime(new Date(2027, 2, 4));
    updateSubscription(sub, { status: 'cancelled', cancelled_at: Date.now() });
    expect(subtotal(ws)).toBe(2800);
  });

  it('una pausa que cruza de mes se reparte entre los dos', () => {
    const { ws } = activa();
    pausar(ws, 20);
    vi.setSystemTime(new Date(2027, 2, 11));
    reviveDunningSubscriptions(ws, 'paused');
    expect(subtotal(ws)).toBe(1900);
    expect(generateCycleDraft(getWorkspace(ws)!, mes(2))!.subtotal_cents).toBe(Math.round((2800 * 21) / 31));
  });

  it('al actualizar Skyway, lo reanudado antes se factura desde que volvió y lo pausado cuenta al reanudarse', () => {
    const [a, b] = [activa(), activa()];
    negocioRun("UPDATE workspace_subscriptions SET status_changed_at = ? WHERE id = ?", new Date(2027, 1, 15).getTime(), a.sub);
    updateSubscription(b.sub, { status: 'paused', paused_by: 'dunning', status_changed_at: new Date(2027, 1, 10).getTime() });
    negocioRun('DROP TABLE pausas_cuota');
    closeDb();
    initDb();
    dia(20);
    reviveDunningSubscriptions(b.ws, 'paused');
    expect(subtotal(a.ws)).toBe(1400);
    expect(subtotal(b.ws)).toBe(1800);
  });
});
