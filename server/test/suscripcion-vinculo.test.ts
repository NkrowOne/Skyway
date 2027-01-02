import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createProject, createService, createUser, initDb, insertApiToken, listAlerts, listPendingCharges, listSubscriptions, setProjectWorkspace } from '../src/db';
import { hashPassword, randomToken } from '../src/util';
import * as correo from '../src/cuentacorreo';

const programar = vi.spyOn(correo, 'programarBuzonesContratados').mockImplementation(() => {});

let app: FastifyInstance;
let token: string;
let cuenta: string;
let otra: string;
let producto: string;
let propio: string;
let ajeno: string;
let sinCuenta: string;
let cambiado: string;
let proyectoCambiado: string;

async function post(url: string, payload: unknown) {
  return app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${token}` }, payload: payload as Record<string, unknown> });
}
const contratar = (serviceId?: string | null) => post(`/api/workspaces/${cuenta}/subscriptions`, { productId: producto, ...(serviceId !== undefined ? { serviceId } : {}) });
const estado = () => ({ cuotas: listSubscriptions(cuenta), cargos: listPendingCharges(cuenta), alertas: listAlerts(), programadas: programar.mock.calls.length });
const rechazar = async (id: string) => {
  const antes = estado();
  const r = await contratar(id);
  expect(r.statusCode, r.body).toBe(400);
  expect(r.json()).toEqual({ error: 'El servicio seleccionado no pertenece a esta cuenta.', code: 'invalid_service' });
  expect(estado()).toEqual(antes);
};

beforeAll(async () => {
  initDb();
  const admin = createUser('admin@vinculo.test', hashPassword('secreto123'), 'admin');
  token = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'prueba de vínculos', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  app = buildApp();
  await app.ready();
  cuenta = (await post('/api/workspaces', { name: 'Cuenta A' })).json().workspace.id;
  otra = (await post('/api/workspaces', { name: 'Cuenta B' })).json().workspace.id;
  producto = (await post('/api/products', { name: 'Cuota de prueba', billingModel: 'subscription', interval: 'monthly', priceCents: 1000, currency: 'EUR' })).json().product.id;
  const servicio = (slug: string, ws: string | null) => {
    const p = createProject(slug, slug, null, ws);
    const s = createService(p.id, 'Servicio', 'servicio', 'image', { image: 'nginx:alpine', domains: [] });
    return { p, s };
  };
  propio = servicio('vinculo-propio', cuenta).s.id;
  ajeno = servicio('vinculo-ajeno', otra).s.id;
  sinCuenta = servicio('vinculo-sin-cuenta', null).s.id;
  const movido = servicio('vinculo-cambiado', cuenta);
  cambiado = movido.s.id;
  proyectoCambiado = movido.p.id;
});
afterAll(async () => { await app.close(); closeDb(); });

describe('identidad del servicio en nuevas cuotas', () => {
  it('admite un servicio de la cuenta y cuotas sin vínculo explícito', async () => {
    const antes = programar.mock.calls.length;
    for (const serviceId of [propio, null, undefined]) {
      const r = await contratar(serviceId);
      expect(r.statusCode, r.body).toBe(201);
      expect(r.json().subscription.service_id).toBe(serviceId ?? null);
      expect(listSubscriptions(cuenta).find((s) => s.id === r.json().subscription.id)?.service_id).toBe(serviceId ?? null);
    }
    expect(programar.mock.calls.length).toBe(antes + 3);
  });
  it('rechaza un servicio ajeno, sin cuenta o inexistente sin insertar cuota', async () => {
    for (const id of [ajeno, sinCuenta, 'svc-no-existe', '']) await rechazar(id);
  });
  it('comprueba la pertenencia actual del proyecto, no una selección antigua', async () => {
    setProjectWorkspace(proyectoCambiado, otra, 'Cuenta B');
    await rechazar(cambiado);
  });
});
