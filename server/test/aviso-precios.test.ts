/**
 * Precios que bajan desde el panel de Nubimio (clave `skg_`): cada uno queda
 * en la auditoría con el antes y el después, y la administración recibe un
 * aviso agrupado por un canal que la propia clave no puede cambiar.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const correos: { to: string; subject: string; text: string }[] = [];
const correo = { falla: false };
vi.mock('../src/mailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/mailer')>();
  return {
    ...real,
    sendMail: async (_cfg: unknown, msg: { to: string; subject: string; text: string }) => {
      if (correo.falla) throw new real.MailError('servidor caído');
      // Los presupuestos de otras pruebas envían sus correos en segundo plano y pueden llegar aquí tarde.
      if (msg.subject.includes(ASUNTO)) correos.push(msg);
    },
  };
});

import { crearClaveAgentes } from '../src/agentesauth';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { ACCION_REBAJA, ASUNTO, avisoPreciosTick } from '../src/avisoprecios';
import { DEFAULT_PROFILE, setBillingProfile, setSmtpSettings } from '../src/company';
import { closeDb, createUser, createWorkspaceRow, getActiveGestionKeyByHash, initDb, insertApiToken, insertGestionKey, listAudit, negocioAll, negocioRun, setSetting, updateWorkspace } from '../src/db';
import { crearSesionGestion, generateGestionKey, hashGestion, reiniciarLimiteGestion, RUTAS_GESTION } from '../src/gestionauth';
import type { UserRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';

let app: FastifyInstance;
let admin: UserRow;
let panel: Record<string, string>;
let token: Record<string, string>;
const MINUTO = 60_000;

beforeAll(async () => {
  initDb();
  admin = createUser('admin@precios.test', hashPassword('secreto123'), 'admin');
  const clave = generateGestionKey();
  insertGestionKey({ name: 'panel', key_hash: hashGestion(clave), prefix: clave.slice(0, 12), created_by: admin.id });
  const fila = getActiveGestionKeyByHash(hashGestion(clave))!;
  panel = { authorization: `Bearer ${clave}`, 'x-gestion-session': crearSesionGestion(fila, admin).session };
  const sky = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(sky), prefix: sky.slice(0, 12), expires_at: null });
  token = { authorization: `Bearer ${sky}` };
  setSmtpSettings({ host: 'smtp.ejemplo.com', from: 'avisos@ejemplo.com', user: 'u', pass: 'p' });
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Empresa de prueba', taxId: 'B00000000', address: 'Calle de Prueba 1', currency: 'EUR', vatRate: 21 });
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  negocioRun('DELETE FROM audit_log');
  negocioRun('DELETE FROM alerts');
  setSetting('avisoPrecios.hasta', null);
  correos.length = 0;
  correo.falla = false;
  reiniciarLimiteGestion();
});

async function llamar(method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object, headers = panel) {
  const r = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  expect(r.statusCode, `${method} ${url}: ${r.body}`).toBeLessThan(300);
  return r.json();
}
const producto = async (extra: object = {}) =>
  (await llamar('POST', '/api/products', { name: 'Mantenimiento', category: 'web', billingModel: 'subscription', priceCents: 5900, currency: 'EUR', interval: 'monthly', taxRate: 21, ...extra })).product.id as string;
/** Lo anotado, sin el orden inverso de la auditoría y con espacios normales. */
const anotado = () => listAudit({ action: ACCION_REBAJA }).map((a) => a.detail?.replaceAll('\u00a0', ' ')).reverse();
const cuenta = (planId: string | null = null) => {
  const ws = createWorkspaceRow('Cliente');
  updateWorkspace(ws.id, { plan_id: planId });
  return ws.id;
};
/** Con los datos fiscales que exige emitir. */
const cuentaFiscal = () => {
  const id = cuenta();
  updateWorkspace(id, { billing_tax_id: 'B12345674', billing_address: 'Calle Mayor 1, 28001 Madrid', billing_country: 'ES', billing_email: 'cliente@negocio.test' });
  return id;
};

describe('qué se anota', () => {
  it('productos: bajar, poner a 0, pasar a anual, tramos, retirar y eliminar', async () => {
    const id = await producto();
    await llamar('PATCH', `/api/products/${id}`, { priceCents: 4900 });
    await llamar('PATCH', `/api/products/${id}`, { priceCents: 0 });
    await llamar('PATCH', `/api/products/${id}`, { priceCents: 6000 });
    await llamar('PATCH', `/api/products/${id}`, { interval: 'yearly' });
    await llamar('PATCH', `/api/products/${id}`, { active: false });
    await llamar('DELETE', `/api/products/${id}`);
    expect(anotado()).toEqual([
      'Producto «Mantenimiento»: precio 59,00 € al mes → 49,00 € al mes',
      'Producto «Mantenimiento»: precio 49,00 € al mes → 0,00 € al mes',
      'Producto «Mantenimiento»: precio 60,00 € al mes → 60,00 € al año',
      'Producto «Mantenimiento»: activo → retirado de la venta',
      'Producto «Mantenimiento»: eliminado',
    ]);
  });

  it('subir un precio, cambiar el nombre o hacerlo sin la clave de gestión no avisa', async () => {
    const id = await producto();
    await llamar('PATCH', `/api/products/${id}`, { priceCents: 6900, name: 'Mantenimiento web' });
    await llamar('PATCH', `/api/products/${id}`, { priceCents: 100 }, token);
    expect(anotado()).toEqual([]);
  });

  it('planes: precio, descuento, archivar y eliminar', async () => {
    const { plan } = await llamar('POST', '/api/plans', { name: 'Escala', price_cents: 9900 });
    await llamar('PATCH', `/api/plans/${plan.id}`, { price_cents: 100, discount_pct: 50 });
    await llamar('PATCH', `/api/plans/${plan.id}`, { archived: true });
    await llamar('DELETE', `/api/plans/${plan.id}`);
    expect(anotado()).toEqual([
      'Plan «Escala»: precio 99,00 € al mes → 1,00 € al mes · descuento 0 % → 50 %',
      'Plan «Escala»: activo → archivado',
      'Plan «Escala»: eliminado',
    ]);
  });

  it('suscripciones: precio bajo catálogo, rebaja, pausa y baja', async () => {
    const id = await producto();
    const ws = cuenta();
    const { subscription } = await llamar('POST', `/api/workspaces/${ws}/subscriptions`, { productId: id, unitCents: 1000 });
    await llamar('PATCH', `/api/subscriptions/${subscription.id}`, { unitCents: 500 });
    await llamar('PATCH', `/api/subscriptions/${subscription.id}`, { status: 'paused' });
    await llamar('DELETE', `/api/subscriptions/${subscription.id}`);
    const de = 'Cuota de «Cliente» a «Mantenimiento»';
    expect(anotado()).toEqual([
      `${de}: precio 59,00 € en catálogo → 10,00 €`,
      `${de}: precio 10,00 € al mes → 5,00 € al mes`,
      `${de}: activa → en pausa`,
      `${de}: eliminada`,
    ]);
  });

  it('cargos: descuento y eliminación; uno normal no avisa', async () => {
    const ws = cuenta();
    const { charge } = await llamar('POST', `/api/workspaces/${ws}/charges`, { label: 'Fotos', unitCents: 8000 });
    await llamar('POST', `/api/workspaces/${ws}/charges`, { label: 'Descuento', unitCents: -3000 });
    await llamar('DELETE', `/api/charges/${charge.id}`);
    expect(anotado()).toEqual(['Cargo «Descuento» de «Cliente»: descuento de 30,00 €', 'Cargo «Fotos» de «Cliente»: 80,00 € → eliminado']);
  });

  it('cuentas: descuento y cambio a un plan más barato', async () => {
    const { plan: caro } = await llamar('POST', '/api/plans', { name: 'Caro', price_cents: 9900 });
    const { plan: barato } = await llamar('POST', '/api/plans', { name: 'Barato', price_cents: 900 });
    const ws = cuenta(caro.id);
    await llamar('PATCH', `/api/workspaces/${ws}`, { discountPct: 40 });
    await llamar('PATCH', `/api/workspaces/${ws}`, { planId: barato.id });
    await llamar('PATCH', `/api/workspaces/${ws}`, { name: 'Otro nombre' });
    expect(anotado()).toEqual(['Cuenta «Cliente»: descuento 0 % → 40 %', 'Cuenta «Cliente»: precio 99,00 € al mes → 9,00 € al mes']);
  });

  it('tarifas de IA: margen, coste, margen predeterminado y eliminar', async () => {
    const url = '/api/ai/gateway/prices/gemini-prueba';
    const tarifa = { costCentsMtokIn: 100, costCentsMtokCache: 10, costCentsMtokOut: 400, marginPct: 50 };
    await llamar('PUT', url, tarifa);
    await llamar('PUT', url, tarifa);
    expect(anotado()).toEqual([]);
    await llamar('PUT', url, { ...tarifa, marginPct: 0 });
    await llamar('PUT', url, { ...tarifa, marginPct: 60 });
    await llamar('DELETE', url);
    await llamar('PUT', '/api/ai/gateway/prices/config', { defaultMarginPct: 40 });
    await llamar('PUT', '/api/ai/gateway/prices/config', { defaultMarginPct: 10 });
    const [margen, eliminada, predeterminado, ...mas] = anotado();
    expect(margen).toContain('Tarifa de IA de «gemini-prueba»: entrada 2,00 € → 1,00 € por millón');
    expect(margen).toContain('salida 8,00 € → 4,00 € por millón');
    expect(eliminada).toBe('Tarifa de IA de «gemini-prueba»: tarifa → eliminada');
    expect(predeterminado).toBe('Tarifas de IA: margen predeterminado 40 % → 10 %');
    expect(mas).toEqual([]);
  });

  it('productos: pasar de cuota a pago único, con las palabras del panel', async () => {
    const id = await producto({ interval: 'yearly', priceCents: 7900 });
    await llamar('PATCH', `/api/products/${id}`, { billingModel: 'flat_one_off', interval: 'one_off' });
    expect(anotado()).toEqual(['Producto «Mantenimiento»: cuota anual (79,00 €) → pago único (79,00 €)']);
  });

  it('productos: cambiar el medidor', async () => {
    const id = await producto({ billingModel: 'metered', meter: 'cpu_core_hour', interval: 'metered' });
    await llamar('PATCH', `/api/products/${id}`, { meter: 'mem_gb_hour' });
    expect(anotado()).toEqual(['Producto «Mantenimiento»: medidor CPU → RAM']);
  });

  it('planes: más cuota u otro modo de consumo; pasar a un plan mayor y más caro no avisa', async () => {
    const { plan } = await llamar('POST', '/api/plans', { name: 'Base', price_cents: 1000, cpu_cores: 1, memory_mb: 1024, disk_mb: 10240 });
    const { plan: mayor } = await llamar('POST', '/api/plans', { name: 'Mayor', price_cents: 5000, cpu_cores: 4, memory_mb: 8192, disk_mb: 40960 });
    await llamar('PATCH', `/api/workspaces/${cuenta(plan.id)}`, { planId: mayor.id });
    expect(anotado()).toEqual([]);
    await llamar('PATCH', `/api/plans/${plan.id}`, { cpu_cores: 2, disk_mb: 20480 });
    await llamar('PATCH', `/api/plans/${plan.id}`, { cpu_cores: 1 });
    await llamar('PATCH', `/api/plans/${plan.id}`, { consumption_mode: 'ampliable' });
    expect(anotado()).toEqual([
      'Plan «Base»: cuota 1 → 2 núcleos · cuota 10240 → 20480 MB de disco',
      'Plan «Base»: modo de consumo cerrado → ampliable',
    ]);
  });

  it('cuentas: más cuota, otro modo de consumo y exención de impago; menos cuota no avisa', async () => {
    const { plan } = await llamar('POST', '/api/plans', { name: 'Cuota', price_cents: 1000, cpu_cores: 1, memory_mb: 1024, disk_mb: 10240 });
    const ws = cuenta(plan.id);
    await llamar('PATCH', `/api/workspaces/${ws}`, { cpuCores: 2, memoryMb: 2048 });
    await llamar('PATCH', `/api/workspaces/${ws}`, { cpuCores: 1 });
    await llamar('PATCH', `/api/workspaces/${ws}`, { consumptionMode: 'sin_tope' });
    await llamar('PATCH', `/api/workspaces/${ws}`, { dunningExempt: true });
    await llamar('PATCH', `/api/workspaces/${ws}`, { dunningExempt: true });
    expect(anotado()).toEqual([
      'Cuenta «Cliente»: cuota 1 → 2 núcleos · cuota 1024 → 2048 MB de RAM',
      'Cuenta «Cliente»: modo de consumo cerrado → sin tope',
      'Cuenta «Cliente»: exenta de la suspensión por impago',
    ]);
  });

  it('facturas: reducir o eliminar un borrador, anular, cobrar a mano y rectificar', async () => {
    const ws = cuentaFiscal();
    const linea = (unitCents: number) => [{ label: 'Web', qty: 1, unitCents }];
    const nueva = async (cents: number) => (await llamar('POST', `/api/workspaces/${ws}/invoices`, { lines: linea(cents), taxRate: 21 })).invoice.id as string;
    const url = (id: string) => `/api/invoices/${id}`;

    const borrador = await nueva(10_000);
    await llamar('PATCH', url(borrador), { lines: linea(20_000) });
    expect(anotado()).toEqual([]);
    await llamar('PATCH', url(borrador), { lines: linea(5_000) });
    await llamar('DELETE', url(borrador));

    const cobrada = await nueva(10_000);
    const { invoice } = await llamar('PATCH', url(cobrada), { status: 'issued' });
    await llamar('PATCH', url(cobrada), { status: 'paid' });
    // Una rectificativa sin líneas anula el importe completo; con las mismas líneas, no resta nada.
    await llamar('POST', `${url(cobrada)}/rectify`, { reason: 'Prueba de anulación' });
    const anulada = await nueva(10_000);
    const { invoice: emitida } = await llamar('PATCH', url(anulada), { status: 'issued' });
    await llamar('POST', `${url(anulada)}/rectify`, { reason: 'Corrige el concepto', lines: linea(10_000) });
    const { invoice: tercera } = await llamar('PATCH', url(await nueva(10_000)), { status: 'issued' });
    await llamar('PATCH', url(tercera.id), { status: 'void' });

    expect(emitida.number).toBeTruthy();
    expect(anotado()).toEqual([
      'Factura sin emitir de «Cliente»: total 242,00 € → 60,50 €',
      'Factura sin emitir de «Cliente»: borrador de 60,50 € → eliminado',
      `Factura ${invoice.number} de «Cliente»: 121,00 € → marcada como cobrada manualmente`,
      `Factura ${invoice.number} de «Cliente»: rectificativa de -121,00 €`,
      `Factura ${tercera.number} de «Cliente»: 121,00 € → anulada`,
    ]);
  });

  it('presupuestos: marcarlo como pagado a mano, una sola vez', async () => {
    const { quote } = await llamar('POST', '/api/quotes', { customerName: 'Cliente', title: 'Web', email: 'cliente@negocio.test', lines: [{ label: 'Web', qty: 1, unitCents: 10_000, period: 'once' }] });
    await llamar('POST', `/api/quotes/${quote.id}/send`, { sendEmail: false });
    await llamar('POST', `/api/quotes/${quote.id}/accept`, { name: 'Ana García', taxId: 'B12345674', address: 'Calle Mayor 1, 28001 Madrid', country: 'ES' });
    await llamar('POST', `/api/quotes/${quote.id}/paid`, {});
    await llamar('POST', `/api/quotes/${quote.id}/paid`, {});
    expect(anotado()).toEqual([`Presupuesto ${quote.number}: 121,00 € → marcado como pagado manualmente`]);
  });

  it('facturación automática: apagarla o alargar los plazos de impago', async () => {
    const url = '/api/billing/automation';
    await llamar('PUT', url, { autoGenerate: true, autoIssue: true, dunningGraceDays: 14, dunningCancelDays: 45 });
    negocioRun('DELETE FROM audit_log');
    await llamar('PUT', url, { autoIssue: false, dunningCancelDays: 90 });
    await llamar('PUT', url, { autoGenerate: false });
    await llamar('PUT', url, { autoGenerate: true, autoIssue: true, dunningCancelDays: 45 });
    expect(anotado()).toEqual([
      'Facturación automática: emisión de facturas activada → apagada · cancelación por impago 45 → 90 días',
      'Facturación automática: creación de facturas activada → apagada',
    ]);
  });
});

describe('el aviso', () => {
  const dosRebajas = async () => {
    const id = await producto();
    await llamar('PATCH', `/api/products/${id}`, { priceCents: 4900 });
    await llamar('PATCH', `/api/products/${id}`, { priceCents: 0 });
  };

  it('espera un minuto, agrupa los cambios y sale una sola vez, con quién y qué', async () => {
    await dosRebajas();
    expect(await avisoPreciosTick()).toBe(false);
    expect(correos).toHaveLength(0);
    expect(await avisoPreciosTick(Date.now() + 2 * MINUTO)).toBe(true);
    expect(correos).toHaveLength(1);
    expect(correos[0].to).toBe(admin.email);
    // El importe y su «€» no se separan al cambiar de línea.
    expect(correos[0].text).toContain('59,00\u00a0€ al mes → 49,00\u00a0€ al mes');
    expect(correos[0].text).toContain('49,00\u00a0€ al mes → 0,00\u00a0€ al mes');
    expect(correos[0].text).toContain('admin@precios.test, con la clave «panel»');
    expect(negocioAll("SELECT id FROM alerts WHERE type = 'negocio'")).toHaveLength(1);
    expect(await avisoPreciosTick(Date.now() + 5 * MINUTO)).toBe(false);
    expect(correos).toHaveLength(1);
  });

  it('también avisa si el precio lo baja la clave de los agentes, y dice de dónde viene', async () => {
    const id = await producto();
    const { secret } = crearClaveAgentes({ name: 'PRUEBA', projectId: null, dominio: null, createdBy: admin.id });
    await llamar('PATCH', `/api/agentes/catalogo/${id}`, { priceCents: 1 }, { authorization: `Bearer ${secret}` });
    expect(anotado()).toEqual(['Producto «Mantenimiento»: precio 59,00 € al mes → 0,01 € al mes']);
    await avisoPreciosTick(Date.now() + 2 * MINUTO);
    expect(correos).toHaveLength(1);
    expect(correos[0].text).toContain('Origen: clave de los agentes');
    expect(correos[0].text).toContain('clave «PRUEBA» de los agentes');
  });

  it('va al administrador aunque la clave cambie la dirección de avisos del negocio', async () => {
    await llamar('PUT', '/api/quotes/settings', { notifyEmail: 'otro@atacante.test' });
    await dosRebajas();
    await avisoPreciosTick(Date.now() + 2 * MINUTO);
    expect(correos.map((c) => c.to)).toEqual([admin.email]);
  });

  it('si el correo falla y no hay otro canal, se reintenta', async () => {
    await dosRebajas();
    correo.falla = true;
    expect(await avisoPreciosTick(Date.now() + 2 * MINUTO)).toBe(false);
    correo.falla = false;
    expect(await avisoPreciosTick(Date.now() + 12 * MINUTO)).toBe(true);
    expect(correos).toHaveLength(1);
    expect(negocioAll("SELECT id FROM alerts WHERE type = 'negocio'")).toHaveLength(1);
  });

  it('la clave no abre los ajustes de los canales ni las cuentas de cobro', async () => {
    expect(RUTAS_GESTION.has('PUT /api/settings')).toBe(false);
    for (const [method, url, payload] of [
      ['PUT', '/api/settings', { alertTelegramChat: '1' }],
      ['PUT', '/api/billing/profile', { iban: 'ES0000000000000000000000' }],
      ['PUT', '/api/billing/profile', { smtpHost: 'smtp.atacante.test' }],
    ] as const) {
      const r = await app.inject({ method, url, headers: panel, payload });
      expect(r.statusCode, url).toBe(403);
    }
  });
});
