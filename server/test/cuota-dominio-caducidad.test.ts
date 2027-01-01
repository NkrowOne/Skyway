/**
 * Una caducidad, una anualidad: el dominio se registra el día en que el cliente
 * elige el nombre, así que caduca después del aniversario de su cuota (o antes,
 * si ya era suyo). Se recorren los días de varios años y se cuenta lo facturado
 * y lo renovado.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const reg = vi.hoisted(() => ({ renovados: [] as string[], expira: new Map<string, number>() }));
vi.mock('../src/correo', async (o) => ({ ...(await o<typeof import('../src/correo')>()), mailReady: () => true, deliverMail: async () => ({ ok: true, transport: 'smtp' }) }));
vi.mock('../src/mailer', async (o) => ({ ...(await o<typeof import('../src/mailer')>()), sendMail: async () => undefined }));
vi.mock('../src/registrador', async (o) => ({
  ...(await o<typeof import('../src/registrador')>()),
  desactivarRenovacionAutomatica: async () => 'desactivada',
  renovacionAutomaticaEnRegistrador: async () => false,
  asegurarNameservers: async () => ({ estado: 'correctos' }),
  vigenciaEnRegistrador: async (d: string) => ({ expiraMs: reg.expira.get(d) ?? null, renovable: true, estado: 'active', modo: 'manual', referencia: null }),
  caducidadEnRegistrador: async (d: string) => reg.expira.get(d) ?? null,
  renovarEnRegistrador: async (d: string, expiraMs: number) => {
    const nueva = new Date(expiraMs);
    nueva.setFullYear(nueva.getFullYear() + 1);
    reg.expira.set(d, nueva.getTime());
    reg.renovados.push(d);
    return { expiraMs: nueva.getTime() };
  },
}));

import { renovacionDominioTick } from '../src/billingauto';
import { setBillingAutomation } from '../src/billingsettings';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { closeDb, createProduct, createSubscription, createWorkspaceRow, initDb, negocioAll, negocioRun, updateProduct, updateWorkspace } from '../src/db';
import { renovacionesDominioTick } from '../src/renovaciones';
import type { InvoiceLine } from '../src/types';

const DAY = 86_400_000;
const CONTRATA = new Date('2027-01-10T11:00:00Z').getTime();

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: CONTRATA });
  initDb();
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Emisor SL', taxId: 'B12345674', address: 'Calle Mayor 1', paymentTermsDays: 7 });
  setBillingAutomation({ autoGenerate: true, autoIssue: true, emailOnIssue: false, emailOnOverdue: false, emailOnRenewal: false });
});
afterAll(() => {
  closeDb();
  vi.useRealTimers();
});

let n = 0;
/**
 * Recorre `anios` años día a día. `compra` son los días entre contratar y
 * registrar el dominio (negativos: ya era suyo) y `paga`, lo que tarda en pagar
 * cada factura (null: nunca).
 */
async function recorrer({ compra, paga, anios, registrador = 'dondominio' }: { compra: number; paga: number | null; anios: number; registrador?: string }) {
  for (const t of ['workspace_invoices', 'registros_dominio', 'renovaciones_dominio', 'workspace_subscriptions']) negocioRun(`DELETE FROM ${t}`);
  vi.setSystemTime(CONTRATA);
  const dominio = `caso${++n}.es`;
  const ws = createWorkspaceRow(`Caso ${n}`, { billing_day: 1, billing_email: `caso${n}@cliente.test` });
  updateWorkspace(ws.id, { billing_tax_id: 'A11111119', billing_address: 'Calle Mayor 1, 28001 Madrid', last_billed_period_end: CONTRATA });
  const p = createProduct({ name: `Dominio .es ${n}`, billing_model: 'subscription', interval: 'yearly', price_cents: 1200, tax_rate: 21, currency: 'EUR' });
  updateProduct(p.id, { provision: JSON.stringify({ kind: 'domain', extension: 'es' }) });
  createSubscription({ workspace_id: ws.id, product_id: p.id, service_id: null, qty: 1, unit_cents: 1200, currency: 'EUR', interval: 'yearly', status: 'active', anchor_day: 1, started_at: CONTRATA, cancelled_at: null });

  const comprado = CONTRATA + compra * DAY;
  const caduca = new Date(comprado);
  caduca.setUTCFullYear(caduca.getUTCFullYear() + 1);
  caduca.setUTCHours(0, 0, 0, 0);
  reg.renovados.length = 0;
  for (let t = CONTRATA; t < CONTRATA + anios * 365.25 * DAY; t += DAY) {
    vi.setSystemTime(t);
    if (t >= comprado && !reg.expira.has(dominio)) {
      reg.expira.set(dominio, caduca.getTime());
      negocioRun(
        "INSERT INTO registros_dominio (id, dominio, alta_id, workspace_id, registrador, estado, expira_at, renovacion_auto, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'hecho', ?, 'desactivada', ?, ?)",
        `reg${n}`, dominio, `alta${n}`, ws.id, registrador, caduca.getTime(), comprado, comprado,
      );
    }
    renovacionDominioTick(t);
    await renovacionesDominioTick(t);
    if (paga !== null) negocioRun("UPDATE workspace_invoices SET status = 'paid', paid_at = ? WHERE status = 'issued' AND issued_at <= ?", t, t - paga * DAY);
  }
  const facturas = negocioAll<{ lines: string; issued_at: number }>('SELECT lines, issued_at FROM workspace_invoices WHERE workspace_id = ? ORDER BY issued_at', ws.id);
  return {
    emitidas: facturas.map((f) => new Date(f.issued_at).toISOString().slice(0, 7)),
    anualidades: facturas.map((f) => new Date((JSON.parse(f.lines) as InvoiceLine[])[0].annualFee!.dueAt + DAY / 4).getUTCFullYear()),
    renovados: reg.renovados.length,
  };
}

describe('cada caducidad del dominio se cobra una sola vez', () => {
  it.each([
    ['el mismo día', 0, null],
    ['al día siguiente, sin pagar', 1, null],
    ['a los cinco días, sin pagar', 5, null],
    ['a los cinco días, pagada enseguida', 5, 3],
    ['a los cinco días, pagada con retraso', 5, 20],
    ['a los cinco días, pagada después del aniversario', 5, 32],
    ['al mes y medio, sin pagar', 45, null],
  ])('registrado %s: una factura el primer año', async (_caso, compra, paga) => {
    // Hasta dos meses después del aniversario.
    const r = await recorrer({ compra, paga, anios: 1 + 60 / 365 });
    expect(r.anualidades).toEqual([2028]);
    expect(r.emitidas).toEqual(['2027-12']);
    expect(r.renovados).toBe(paga === null ? 0 : 1);
  }, 60_000);

  it('con Cloudflare, que confirma la renovación más tarde, tampoco se repite', async () => {
    expect((await recorrer({ compra: 5, paga: 3, anios: 1 + 60 / 365, registrador: 'cloudflare' })).anualidades).toEqual([2028]);
  }, 60_000);

  it('si el cliente tarda cinco meses en elegir el nombre, la factura del aniversario paga esa renovación', async () => {
    const r = await recorrer({ compra: 150, paga: 3, anios: 3 });
    expect(r.anualidades).toEqual([2028, 2029, 2030]);
    expect(r.emitidas).toEqual(['2027-12', '2028-12', '2029-12']);
    // Caduca en junio de 2028 y de 2029.
    expect(r.renovados).toBe(2);
  }, 120_000);

  it('si el dominio ya era suyo y caduca antes del aniversario, se factura antes de cada caducidad', async () => {
    const r = await recorrer({ compra: -185, paga: 3, anios: 3 });
    expect(r.emitidas).toEqual(['2027-06', '2028-06', '2029-06']);
    expect(r.anualidades).toEqual([2028, 2029, 2030]);
    expect(r.renovados).toBe(3);
  }, 120_000);
});
