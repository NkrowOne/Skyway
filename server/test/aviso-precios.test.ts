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
      correos.push(msg);
    },
  };
});

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { ACCION_REBAJA, avisoPreciosTick } from '../src/avisoprecios';
import { setSmtpSettings } from '../src/company';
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
/** Lo anotado, sin el orden inverso de la auditoría. */
const anotado = () => listAudit({ action: ACCION_REBAJA }).map((a) => a.detail).reverse();
const cuenta = (planId: string | null = null) => {
  const ws = createWorkspaceRow('Cliente');
  updateWorkspace(ws.id, { plan_id: planId });
  return ws.id;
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
      'Producto «Mantenimiento»: precio 59,00 EUR al mes → 49,00 EUR al mes',
      'Producto «Mantenimiento»: precio 49,00 EUR al mes → 0,00 EUR al mes',
      'Producto «Mantenimiento»: precio 60,00 EUR al mes → 60,00 EUR al año',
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
      'Plan «Escala»: precio 99,00 EUR al mes → 1,00 EUR al mes · descuento 0 % → 50 %',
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
    const de = 'Suscripción de «Cliente» a «Mantenimiento»';
    expect(anotado()).toEqual([
      `${de}: precio 59,00 EUR en catálogo → 10,00 EUR`,
      `${de}: precio 10,00 EUR al mes → 5,00 EUR al mes`,
      `${de}: activa → en pausa`,
      `${de}: eliminada`,
    ]);
  });

  it('cargos: descuento y eliminación; uno normal no avisa', async () => {
    const ws = cuenta();
    const { charge } = await llamar('POST', `/api/workspaces/${ws}/charges`, { label: 'Fotos', unitCents: 8000 });
    await llamar('POST', `/api/workspaces/${ws}/charges`, { label: 'Descuento', unitCents: -3000 });
    await llamar('DELETE', `/api/charges/${charge.id}`);
    expect(anotado()).toEqual(['Cargo «Descuento» de «Cliente»: descuento de 30,00 EUR', 'Cargo «Fotos» de «Cliente»: 80,00 EUR → eliminado']);
  });

  it('cuentas: descuento y cambio a un plan más barato', async () => {
    const { plan: caro } = await llamar('POST', '/api/plans', { name: 'Caro', price_cents: 9900 });
    const { plan: barato } = await llamar('POST', '/api/plans', { name: 'Barato', price_cents: 900 });
    const ws = cuenta(caro.id);
    await llamar('PATCH', `/api/workspaces/${ws}`, { discountPct: 40 });
    await llamar('PATCH', `/api/workspaces/${ws}`, { planId: barato.id });
    await llamar('PATCH', `/api/workspaces/${ws}`, { name: 'Otro nombre' });
    expect(anotado()).toEqual(['Cuenta «Cliente»: descuento 0 % → 40 %', 'Cuenta «Cliente»: precio 99,00 EUR al mes → 9,00 EUR al mes']);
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
    expect(margen).toContain('Tarifa de IA de «gemini-prueba»: entrada 2,00 EUR → 1,00 EUR por millón');
    expect(margen).toContain('salida 8,00 EUR → 4,00 EUR por millón');
    expect(eliminada).toBe('Tarifa de IA de «gemini-prueba»: tarifa → eliminada');
    expect(predeterminado).toBe('Tarifas de IA: margen predeterminado 40 % → 10 %');
    expect(mas).toEqual([]);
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
    expect(correos[0].text).toContain('59,00 EUR al mes → 49,00 EUR al mes');
    expect(correos[0].text).toContain('49,00 EUR al mes → 0,00 EUR al mes');
    expect(correos[0].text).toContain('admin@precios.test · gestión:panel');
    expect(negocioAll("SELECT id FROM alerts WHERE type = 'negocio'")).toHaveLength(1);
    expect(await avisoPreciosTick(Date.now() + 5 * MINUTO)).toBe(false);
    expect(correos).toHaveLength(1);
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
