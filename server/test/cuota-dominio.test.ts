/**
 * Cuota anual del dominio (condiciones de Legal): su factura sale 30 días antes
 * del aniversario y aparte del ciclo, su impago no suspende la web ni el correo,
 * y solo ella renueva el dominio.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const smtp = vi.hoisted(() => ({ enviados: [] as { msg: Record<string, unknown> }[] }));
vi.mock('../src/mailer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mailer')>()),
  sendMail: async (_cfg: unknown, msg: Record<string, unknown>) => {
    smtp.enviados.push({ msg });
  },
}));
const registrador = vi.hoisted(() => ({ renovados: [] as string[] }));
vi.mock('../src/correo', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/correo')>()), mailReady: () => true, deliverMail: async (msg: Record<string, unknown>) => (smtp.enviados.push({ msg }), { ok: true, transport: 'smtp' }) }));
vi.mock('../src/registrador', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/registrador')>()),
  desactivarRenovacionAutomatica: async () => 'desactivada',
  asegurarNameservers: async () => ({ estado: 'correctos' }),
  vigenciaEnRegistrador: async () => ({ expiraMs: null, renovable: true }),
  renovarEnRegistrador: async (dominio: string) => {
    registrador.renovados.push(dominio);
    return { expiraMs: null };
  },
}));

import { dunningTick, reactivateWorkspaceIfCurrent, renovacionDominioTick } from '../src/billingauto';
import { setBillingAutomation } from '../src/billingsettings';
import { CONDICIONES_CORREO_CON_DOMINIO, CONDICIONES_DOMINIO, CONDICIONES_SOLO_CORREO, preciosFueraDeCondiciones } from '../src/condicionescorreo';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { aniversario } from '../src/cuotaanual';
import { closeDb, createInvoice, createProduct, createSubscription, createWorkspaceRow, getInvoice, getWorkspace, initDb, listWorkspaceAlerts, negocioAll, negocioGet, negocioRun, updateInvoice, updateProduct, updateWorkspace } from '../src/db';
import { cutoffAfter, generateCycleDraft } from '../src/routes/billing';
import { facturaDeRenovacion, proximasRenovaciones, recordatoriosRenovacionTick, renovacionesDominioTick } from '../src/renovaciones';
import type { InvoiceLine, InvoiceRow } from '../src/types';

const DAY = 86_400_000;
let n = 0;

function producto(nombre: string, priceCents: number, provision: object = { kind: 'none' }) {
  const p = createProduct({ name: `${nombre} ${++n}`, billing_model: 'subscription', interval: 'yearly', price_cents: priceCents, tax_rate: 21, currency: 'EUR' });
  updateProduct(p.id, { provision: JSON.stringify(provision) });
  return p;
}

/** Contrata una cuota anual ya pagada el primer año: se renueva en `renueva`. */
function cuota(wsId: string, productId: string, unitCents: number | null, renueva: number): string {
  const s = createSubscription({ workspace_id: wsId, product_id: productId, service_id: null, qty: 1, unit_cents: unitCents, currency: 'EUR', interval: 'yearly', status: 'active', anchor_day: 1, started_at: renueva, cancelled_at: null });
  negocioRun('UPDATE workspace_subscriptions SET created_at = ? WHERE id = ?', renueva - 365 * DAY, s.id);
  return s.id;
}

function comprado(wsId: string, dominio: string, expira: number, registro = 'dondominio'): void {
  negocioRun(
    "INSERT INTO registros_dominio (id, dominio, alta_id, workspace_id, registrador, estado, expira_at, renovacion_auto, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'hecho', ?, 'desactivada', ?, ?)",
    `dom_${dominio}`, dominio, `alta_${dominio}`, wsId, registro, expira, expira - 365 * DAY, Date.now(),
  );
}

function cuenta(nombre: string) {
  const ws = createWorkspaceRow(nombre, { billing_day: 1, billing_email: `${nombre.toLowerCase()}@cliente.test` });
  updateWorkspace(ws.id, { billing_tax_id: 'A11111119', billing_address: 'Calle Mayor 1, 28001 Madrid', last_billed_period_end: Date.now() });
  return ws;
}

const facturas = (wsId: string) => negocioAll<InvoiceRow>('SELECT * FROM workspace_invoices WHERE workspace_id = ? ORDER BY created_at', wsId);
const lineas = (f: InvoiceRow) => JSON.parse(f.lines) as InvoiceLine[];
const correos = (wsId: string) => smtp.enviados.filter((e) => e.msg.to === getWorkspace(wsId)!.billing_email);

/** Cuenta con «Dominio .es» (12 €) que se renueva en `dias` días y su dominio, que caduca tres días después. */
function conDominio(nombre: string, dias: number) {
  const ws = cuenta(nombre);
  const vence = aniversario(Date.now() + dias * DAY, 0);
  const p = producto('Dominio nuevo .es', 1200, { kind: 'domain', extension: 'es' });
  const subId = cuota(ws.id, p.id, 1200, vence);
  const dominio = `${nombre.toLowerCase()}.es`;
  const expira = vence + 3 * DAY;
  comprado(ws.id, dominio, expira);
  return { ws, vence, subId, p, dominio, expira };
}

beforeAll(() => {
  initDb();
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Emisor SL', taxId: 'B12345674', address: 'Calle Mayor 1', paymentTermsDays: 7 });
  setBillingAutomation({ autoGenerate: true, autoIssue: true, emailOnIssue: false, emailOnOverdue: true, emailOnRenewal: true });
});
afterAll(() => closeDb());
beforeEach(() => {
  smtp.enviados.length = 0;
  registrador.renovados.length = 0;
});

describe('factura de la renovación del dominio', () => {
  it('sale 30 días antes, una sola vez, vence antes de caducar y el ciclo no la repite', () => {
    const c = conDominio('Alfa', 31);
    renovacionDominioTick(Date.now());
    expect(facturas(c.ws.id)).toHaveLength(0);

    renovacionDominioTick(c.vence - 30 * DAY);
    renovacionDominioTick(c.vence - 29 * DAY);
    const [f, ...resto] = facturas(c.ws.id);
    expect(resto).toHaveLength(0);
    expect(f).toMatchObject({ status: 'issued', subtotal_cents: 1200, total_cents: 1452 });
    expect(lineas(f)[0]).toMatchObject({ label: `${c.p.name}: alfa.es (anual)`, annualFee: { subscriptionId: c.subId, dueAt: c.vence, domain: true } });
    expect(f.due_at!).toBeLessThan(c.expira);

    const d = new Date(c.vence);
    const inicio = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const ciclo = { start: inicio, end: cutoffAfter(inicio, 1) };
    expect(generateCycleDraft(getWorkspace(c.ws.id)!, ciclo)).toBeNull();
    // El alta de verdad guarda su hora, no la medianoche del aniversario.
    negocioRun('UPDATE workspace_subscriptions SET started_at = ? WHERE id = ?', c.vence + 10 * 3600_000, c.subId);
    expect(generateCycleDraft(getWorkspace(c.ws.id)!, ciclo)).toBeNull();
  });

  it('una cuota que empieza a media mañana tampoco se cobra dos veces', () => {
    const c = conDominio('Horaria', 31);
    // Así la deja el presupuesto: la fecha del primer cargo lleva la hora a la que pagó el cliente.
    const conHora = c.vence + 10.5 * 3_600_000;
    negocioRun('UPDATE workspace_subscriptions SET started_at = ? WHERE id = ?', conHora, c.subId);
    renovacionDominioTick(c.vence - 29 * DAY);
    expect(facturas(c.ws.id)).toHaveLength(1);

    const d = new Date(c.vence);
    const inicio = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
    const ciclo = { start: inicio, end: cutoffAfter(inicio, 1) };
    expect(generateCycleDraft(getWorkspace(c.ws.id)!, ciclo)).toBeNull();
    // La del año siguiente es otra anualidad: sí se factura.
    renovacionDominioTick(aniversario(conHora, 1) - 29 * DAY);
    expect(facturas(c.ws.id)).toHaveLength(2);
  });

  it('una factura anulada no se vuelve a emitir, y sin emisión automática queda en borrador', () => {
    const a = conDominio('Beta', 20);
    renovacionDominioTick(Date.now());
    negocioRun("UPDATE workspace_invoices SET status = 'void' WHERE workspace_id = ?", a.ws.id);
    renovacionDominioTick(Date.now());
    expect(facturas(a.ws.id)).toHaveLength(1);

    setBillingAutomation({ autoIssue: false });
    const b = conDominio('Gamma', 20);
    renovacionDominioTick(Date.now());
    renovacionDominioTick(Date.now());
    expect(facturas(b.ws.id).map((f) => f.status)).toEqual(['draft']);
    setBillingAutomation({ autoIssue: true });
  });

  it('con precio de tarifa aplica el descuento de la cuenta; incluido en un plan, no factura', () => {
    const c = conDominio('Delta', 20);
    updateWorkspace(c.ws.id, { discount_pct: 50 });
    negocioRun('UPDATE workspace_subscriptions SET unit_cents = NULL WHERE id = ?', c.subId);
    const incluido = conDominio('Epsilon', 20);
    negocioRun('UPDATE workspace_subscriptions SET unit_cents = 0 WHERE id = ?', incluido.subId);
    renovacionDominioTick(Date.now());
    expect(facturas(c.ws.id)[0].subtotal_cents).toBe(600);
    expect(facturas(incluido.ws.id)).toHaveLength(0);
  });
});

describe('impago del dominio', () => {
  it('no suspende la cuenta; una factura con más servicios, sí', () => {
    const c = conDominio('Zeta', 20);
    renovacionDominioTick(Date.now());
    const f = facturas(c.ws.id)[0];
    for (let i = 0; i < 5; i++) dunningTick(f.due_at! + (20 + i * 20) * DAY);
    expect(getWorkspace(c.ws.id)!.dunning_stage ?? 0).toBe(0);

    updateInvoice(f.id, { lines: JSON.stringify([...lineas(f), { label: 'Web (anual)', kind: 'subscription', qty: 1, unitCents: 3900, amountCents: 3900 }]) });
    dunningTick(f.due_at! + 20 * DAY);
    expect(getWorkspace(c.ws.id)!.dunning_stage).toBe(1);
  });

  /** Factura de otro servicio que vence en `venceMs`. */
  const otraFactura = (wsId: string, venceMs: number) =>
    createInvoice({ workspace_id: wsId, period_start: 1, period_end: 2, status: 'issued', currency: 'EUR', subtotal_cents: 3900, tax_cents: 819, tax_rate: 21, total_cents: 4719, lines: JSON.stringify([{ label: 'Web (anual)', kind: 'subscription', qty: 1, unitCents: 3900, amountCents: 3900 }]), issued_at: venceMs - 7 * DAY, due_at: venceMs });

  it('con otra factura vencida, el plazo cuenta desde la otra, y al cobrarla la cuenta se reactiva', () => {
    const c = conDominio('Omega', 20);
    renovacionDominioTick(Date.now());
    const dominio = facturas(c.ws.id)[0];
    const ahora = Date.now();
    updateInvoice(dominio.id, { due_at: ahora - 60 * DAY });
    const web = otraFactura(c.ws.id, ahora - DAY);
    // El dominio lleva 60 días vencido; la web, uno: solo el primer aviso.
    dunningTick(ahora);
    expect(getWorkspace(c.ws.id)!.dunning_stage).toBe(1);
    expect(negocioGet<{ invoice_id: string }>('SELECT invoice_id FROM avisos_impago WHERE workspace_id = ?', c.ws.id)?.invoice_id).toBe(web.id);

    updateWorkspace(c.ws.id, { dunning_stage: 2, ai_suspended: 1 });
    updateInvoice(web.id, { status: 'paid', paid_at: ahora });
    reactivateWorkspaceIfCurrent(c.ws.id);
    expect(getWorkspace(c.ws.id)!.dunning_stage).toBe(0);
    expect(getInvoice(dominio.id)?.status).toBe('issued');
  });

  it('reconoce la cuota del dominio aunque se cambie el texto de la línea', () => {
    const c = conDominio('Sigma', 20);
    renovacionDominioTick(Date.now());
    const f = facturas(c.ws.id)[0];
    updateInvoice(f.id, { lines: JSON.stringify(lineas(f).map((l) => ({ ...l, label: 'Otro concepto' }))) });
    dunningTick(f.due_at! + 20 * DAY);
    expect(getWorkspace(c.ws.id)!.dunning_stage ?? 0).toBe(0);
  });

  it('avisa al cliente 15 días antes de caducar; pasado el plazo, termina la cuota y no la vuelve a facturar', async () => {
    const c = conDominio('Eta', 20);
    renovacionDominioTick(Date.now());
    const f = facturas(c.ws.id)[0];
    await renovacionesDominioTick(c.expira - 14 * DAY);
    await renovacionesDominioTick(c.expira - 13 * DAY);
    const [aviso, ...otros] = correos(c.ws.id);
    expect(otros).toHaveLength(0);
    expect(String(aviso.msg.subject)).toContain('eta.es');
    expect(String(aviso.msg.text)).toContain('no se renovará');
    expect(String(aviso.msg.text)).toContain(f.number);
    expect(registrador.renovados).toEqual([]);

    await renovacionesDominioTick(c.expira + 31 * DAY);
    expect(negocioGet<{ status: string }>('SELECT status FROM workspace_subscriptions WHERE id = ?', c.subId)?.status).toBe('cancelled');
    expect(listWorkspaceAlerts(c.ws.id).some((a) => a.title.includes('caducado sin pagar'))).toBe(true);
    renovacionDominioTick(c.vence + 340 * DAY);
    expect(facturas(c.ws.id)).toHaveLength(1);
    expect(getInvoice(f.id)?.status).toBe('issued');
  });
});

describe('qué factura renueva el dominio', () => {
  const pagada = (wsId: string, subId: string, dueAt: number, label: string) =>
    createInvoice({ workspace_id: wsId, period_start: Date.now(), period_end: Date.now(), status: 'paid', currency: 'EUR', subtotal_cents: 3900, tax_cents: 819, tax_rate: 21, total_cents: 4719, lines: JSON.stringify([{ label, kind: 'subscription', qty: 1, unitCents: 3900, amountCents: 3900, annualFee: { subscriptionId: subId, dueAt } }]), issued_at: Date.now() });

  it('pagar la web no renueva un dominio con cuota propia; pagar su cuota, sí', async () => {
    const c = conDominio('Theta', 20);
    const web = producto('Renovación de la web', 3900);
    const subWeb = cuota(c.ws.id, web.id, 3900, c.vence);
    renovacionDominioTick(Date.now());
    pagada(c.ws.id, subWeb, c.vence, `${web.name} (anual)`);
    expect(facturaDeRenovacion(c.ws.id, c.dominio, c.expira)).toBeNull();
    const f = facturas(c.ws.id).find((x) => x.status === 'issued')!;
    updateInvoice(f.id, { status: 'paid', paid_at: Date.now() });
    await renovacionesDominioTick(Date.now());
    expect(registrador.renovados).toEqual(['theta.es']);
  });

  it('con dos dominios de la misma terminación, cada cuota renueva el suyo', () => {
    const c = conDominio('Iota', 20);
    const segunda = cuota(c.ws.id, c.p.id, 1200, c.vence);
    comprado(c.ws.id, 'iota-tienda.es', c.expira + DAY);
    negocioRun('UPDATE workspace_subscriptions SET created_at = created_at + 1 WHERE id = ?', segunda);
    pagada(c.ws.id, segunda, c.vence, `${c.p.name} (anual)`);
    expect(facturaDeRenovacion(c.ws.id, 'iota-tienda.es', c.expira + DAY)).not.toBeNull();
    expect(facturaDeRenovacion(c.ws.id, 'iota.es', c.expira)).toBeNull();
  });

  it('incluido en un plan, se renueva con la cuenta al corriente', () => {
    const c = conDominio('Kappa', 20);
    negocioRun('UPDATE workspace_subscriptions SET unit_cents = 0 WHERE id = ?', c.subId);
    expect(facturaDeRenovacion(c.ws.id, c.dominio, c.expira)).toBeNull();
    const f = createInvoice({ workspace_id: c.ws.id, period_start: 1, period_end: 2, status: 'paid', currency: 'EUR', subtotal_cents: 2900, tax_cents: 609, tax_rate: 21, total_cents: 3509, lines: '[]', issued_at: Date.now() });
    expect(facturaDeRenovacion(c.ws.id, c.dominio, c.expira)).toBe(f.id);
    // La factura del primer año de un plan anual no cubre el segundo.
    negocioRun('UPDATE workspace_invoices SET issued_at = ? WHERE id = ?', c.expira - 365 * DAY, f.id);
    expect(facturaDeRenovacion(c.ws.id, c.dominio, c.expira)).toBeNull();
    negocioRun('UPDATE workspace_invoices SET issued_at = ? WHERE id = ?', Date.now(), f.id);
    updateWorkspace(c.ws.id, { dunning_stage: 1 });
    expect(facturaDeRenovacion(c.ws.id, c.dominio, c.expira)).toBeNull();
  });
});

describe('recordatorio', () => {
  it('dice que la factura ya está emitida y, una vez pagada, no se envía', async () => {
    const c = conDominio('Lambda', 20);
    renovacionDominioTick(Date.now());
    await recordatoriosRenovacionTick(Date.now());
    const texto = String(correos(c.ws.id)[0].msg.text);
    expect(texto).toContain('La factura ya está emitida');
    expect(texto).toContain('lambda.es');
    expect(texto).not.toContain('Recibirá la factura');
    updateInvoice(facturas(c.ws.id)[0].id, { status: 'paid', paid_at: Date.now() });
    expect(proximasRenovaciones(Date.now(), c.ws.id)).toHaveLength(0);
  });
});

describe('precios escritos en las condiciones', () => {
  const textos = { mailOnlyTerms: CONDICIONES_SOLO_CORREO, mailDomainTerms: CONDICIONES_CORREO_CON_DOMINIO, domainTerms: CONDICIONES_DOMINIO };
  const p = (name: string, price_cents: number, dominio: boolean) => ({ name, price_cents, dominio, soloCorreo: !dominio });

  it('avisa del producto cuyo precio ya no es el del texto', () => {
    expect(preciosFueraDeCondiciones([p('.es', 1200, true), p('.com', 2000, true), p('alta', 4900, false), p('buzón', 1500, false)], textos)).toEqual([]);
    expect(preciosFueraDeCondiciones([p('.es', 200, true), p('.com', 2050, true), p('alta', 5900, false)], textos)).toEqual(['.es', '.com', 'alta']);
  });
});
