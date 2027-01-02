/** Una subida de tarifa no se consolida si no se guardó su factura. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createProduct, createSubscription, createWorkspaceRow, getWorkspace, initDb, negocioGet, negocioRun, updateProduct, updateWorkspace, deleteSubscription } from '../src/db';
import { generateCycleDraft } from '../src/routes/billing';
import { borradorRenovacionDominio, cuotasDeDominio } from '../src/cuotadominio';
import { precioConocido } from '../src/cuotavigente';

const dia = (a: number, m: number, d: number) => new Date(a, m - 1, d).getTime();
const DAY = 86_400_000;
const ciclo = { start: dia(2026, 3, 1), end: dia(2026, 4, 1) };
const vence = dia(2026, 3, 15);
let n = 0;
beforeAll(() => {
  initDb();
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Emisor SL', taxId: 'B12345674', address: 'Calle Mayor 1' });
});
afterAll(() => closeDb());

function cuenta(dominio = false) {
  const ws = createWorkspaceRow(`Cuenta anual ${++n}`, { billing_day: 1 });
  updateWorkspace(ws.id, { last_billed_period_end: ciclo.start });
  const p = createProduct({ name: `Cuota ${n}`, billing_model: 'subscription', interval: 'yearly', price_cents: 3900, tax_rate: 21, currency: 'EUR' });
  if (dominio) updateProduct(p.id, { provision: JSON.stringify({ kind: 'domain', extension: 'es' }) });
  const sub = createSubscription({ workspace_id: ws.id, product_id: p.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'yearly', status: 'active', anchor_day: 1, started_at: dia(2025, 3, 15), cancelled_at: null });
  negocioRun('UPDATE workspace_subscriptions SET created_at = ? WHERE id = ?', dia(2025, 3, 15), sub.id);
  precioConocido(sub, 3900);
  updateProduct(p.id, { price_cents: 4500 });
  const mailId = `mail-anual-${n}`;
  const envio = vence - 65 * DAY;
  negocioRun("INSERT INTO mail_log (id, ts, workspace_id, kind, to_addr, subject, transport, status) VALUES (?, ?, ?, 'renovacion', 'cliente@example.test', 'Aviso', 'smtp', 'sent')", mailId, envio, ws.id);
  negocioRun("INSERT INTO avisos_renovacion (id, workspace_id, vence_at, dominio, lineas, total_cents, currency, estado, enviado_at, correo_id, created_at) VALUES (?, ?, ?, ?, ?, 5445, 'EUR', 'enviado', ?, ?, ?)", `aviso-${n}`, ws.id, vence, dominio ? 1 : 0, JSON.stringify([{ subId: sub.id, venceMs: vence, concepto: p.name, qty: 1, unitCents: 4500, anteriorCents: 3900, totalCents: 5445 }]), envio, mailId, envio);
  return { wsId: ws.id, sub, mailId };
}
const conocidas = (subId: string) => negocioGet<{ unit_cents: number }>('SELECT unit_cents FROM cuotas_vigentes WHERE subscription_id = ?', subId)?.unit_cents;
const facturas = (wsId: string) => negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM workspace_invoices WHERE workspace_id = ?', wsId)?.n;
const devolverAviso = (mailId: string) => negocioRun('UPDATE mail_log SET devuelto_at = ? WHERE id = ?', Date.now(), mailId);

describe('precio anual e intento de factura', () => {
  it('el rechazo de monedas mezcladas no consolida una subida; si el aviso vuelve, conserva el precio anterior', () => {
    const c = cuenta();
    const p = createProduct({ name: 'Cuota USD', billing_model: 'subscription', interval: 'monthly', price_cents: 1000, tax_rate: 0, currency: 'USD' });
    const usd = createSubscription({ workspace_id: c.wsId, product_id: p.id, service_id: null, qty: 1, unit_cents: 1000, currency: 'USD', interval: 'monthly', status: 'active', anchor_day: 1, started_at: dia(2025, 1, 1), cancelled_at: null });
    expect(() => generateCycleDraft(getWorkspace(c.wsId)!, ciclo)).toThrow(/moneda distinta/);
    expect(facturas(c.wsId)).toBe(0);
    expect.soft(conocidas(c.sub.id)).toBe(3900);
    devolverAviso(c.mailId);
    deleteSubscription(usd.id);
    expect(generateCycleDraft(getWorkspace(c.wsId)!, ciclo)?.subtotal_cents).toBe(3900);
    expect(conocidas(c.sub.id)).toBe(3900);
  });
  it('una factura de ciclo guardada sí consolida el precio avisado', () => {
    const c = cuenta();
    expect(generateCycleDraft(getWorkspace(c.wsId)!, ciclo)?.subtotal_cents).toBe(4500);
    expect(conocidas(c.sub.id)).toBe(4500);
  });
  it('el rechazo de escritura de la factura de dominio no consolida la subida', () => {
    const c = cuenta(true);
    const ahora = vence - 30 * DAY;
    // Fallo local y determinista de la escritura, sin registrador ni pagos externos.
    negocioRun("CREATE TRIGGER prueba_fallo_factura BEFORE INSERT ON workspace_invoices BEGIN SELECT RAISE(ABORT, 'prueba fallo escritura'); END");
    try {
      expect(() => borradorRenovacionDominio(getWorkspace(c.wsId)!, cuotasDeDominio(c.wsId), ahora)).toThrow(/prueba fallo escritura/);
      expect(facturas(c.wsId)).toBe(0);
      expect.soft(conocidas(c.sub.id)).toBe(3900);
    } finally {
      negocioRun('DROP TRIGGER prueba_fallo_factura');
    }
    devolverAviso(c.mailId);
    expect(borradorRenovacionDominio(getWorkspace(c.wsId)!, cuotasDeDominio(c.wsId), ahora)?.subtotal_cents).toBe(3900);
    expect(conocidas(c.sub.id)).toBe(3900);
  });
  it('una factura de dominio guardada sí consolida el precio avisado', () => {
    const c = cuenta(true);
    expect(borradorRenovacionDominio(getWorkspace(c.wsId)!, cuotasDeDominio(c.wsId), vence - 30 * DAY)?.subtotal_cents).toBe(4500);
    expect(conocidas(c.sub.id)).toBe(4500);
  });

  it.each([false, true])('un fallo al consolidar la cuota revierte el borrador (dominio=%s)', (dominio) => {
    const c = cuenta(dominio);
    negocioRun("CREATE TRIGGER prueba_fallo_precio BEFORE UPDATE ON cuotas_vigentes BEGIN SELECT RAISE(ABORT, 'prueba fallo precio'); END");
    try {
      const generar = () => dominio
        ? borradorRenovacionDominio(getWorkspace(c.wsId)!, cuotasDeDominio(c.wsId), vence - 30 * DAY)
        : generateCycleDraft(getWorkspace(c.wsId)!, ciclo);
      expect(generar).toThrow(/prueba fallo precio/);
      expect(facturas(c.wsId)).toBe(0);
      expect(conocidas(c.sub.id)).toBe(3900);
      expect(getWorkspace(c.wsId)!.last_billed_period_end).toBe(ciclo.start);
    } finally {
      negocioRun('DROP TRIGGER prueba_fallo_precio');
    }
  });
});
