/**
 * Minutos de cambios y soporte en la ficha de la cuenta: incluidos, gastados y
 * por cobrar. Por las rutas reales.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { cancelPendingCharge, closeDb, createSubscription, createUser, createWorkspaceRow, initDb, insertApiToken, listPendingCharges, negocioGet, negocioRun, updateSubscription } from '../src/db';
import { mesDe, mesesHasta, resumenMinutos, tarifaCambios } from '../src/minutoscuenta';
import { registrarMinutos, separarMinutosDeCuenta } from '../src/minutostrabajo';
import { createQuote } from '../src/quotes';
import { createRequest } from '../src/requests';
import { hashPassword, randomToken } from '../src/util';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;
type Metodo = 'GET' | 'POST' | 'PATCH' | 'DELETE';
let app: FastifyInstance;
let admin: Record<string, string>;
let cuota = '';
let n = 0;

async function call(method: Metodo, url: string, body?: unknown, headers = admin) {
  const r = await app.inject({ method, url, headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' }, payload: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.statusCode, json: r.json() as Json };
}
const tokenDe = (userId: string): Record<string, string> => {
  const t = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: userId, name: 'p', token_hash: hashApiToken(t), prefix: t.slice(0, 12), expires_at: null });
  return { authorization: `Bearer ${t}` };
};
const cuenta = () => createWorkspaceRow(`Cuenta ${++n}`, {});
const contratar = (ws: string, desde = Date.now(), extra = {}) =>
  createSubscription({ workspace_id: ws, product_id: cuota, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'monthly', status: 'active', anchor_day: 1, started_at: desde, cancelled_at: null, ...extra });
const anotar = (ws: string, minutos: number, extra = {}) => call('POST', `/api/workspaces/${ws}/minutos`, { concepto: 'cambio', minutos, referencia: `prueba-${++n}`, ...extra });
const cobrar = (ws: string, mes = mesDe(Date.now())) => call('POST', `/api/workspaces/${ws}/minutos/cargo`, { mes, precioAvisado: true });

beforeAll(async () => {
  initDb();
  app = await buildApp();
  await app.ready();
  admin = tokenDe(createUser('admin@skyway.test', hashPassword('contraseña-larga'), 'admin').id);
  const p = await call('POST', '/api/products', { name: 'Web, cuota', category: 'web', billingModel: 'subscription', priceCents: 5900, interval: 'monthly', changeMinutes: 30 });
  expect(p.status).toBe(201);
  expect(p.json.product.change_minutes).toBe(30);
  cuota = p.json.product.id;
});
afterAll(async () => {
  await app.close();
  closeDb();
});

describe('minutos de la cuenta', () => {
  it('sin precio de la hora enseña los minutos, pero no deja cobrar', async () => {
    const ws = cuenta();
    contratar(ws.id);
    const r = await anotar(ws.id, 40);
    expect(r.json).toMatchObject({ anotado: true, tramoCents: null });
    expect(r.json.meses).toHaveLength(12);
    expect(r.json.meses[0]).toMatchObject({ incluidos: 30, gastados: 40, deMas: 10, tramosPorCobrar: 1 });
    expect((await cobrar(ws.id)).json.code).toBe('rate_missing');
  });

  it('cobra por tramos de 30 minutos al precio de la hora, y solo lo que falta', async () => {
    expect((await call('POST', '/api/products', { name: 'Hora de cambios', category: 'custom', billingModel: 'flat_one_off', priceCents: 4500, changeMinutes: 60 })).status).toBe(201);
    // Con dos no se sabría a qué precio cobrar.
    const otra = await call('POST', '/api/products', { name: 'Otra hora', category: 'custom', billingModel: 'flat_one_off', priceCents: 9900, changeMinutes: 60 });
    expect(otra.status).toBe(400);
    expect(otra.json.error).toContain('Hora de cambios');

    const ws = cuenta();
    contratar(ws.id);
    const primero = (await anotar(ws.id, 61)).json;
    expect(primero.tramoCents).toBe(2250);
    expect(primero.meses[0]).toMatchObject({ deMas: 31, tramosPorCobrar: 2 });
    expect((await call('POST', `/api/workspaces/${ws.id}/minutos/cargo`, { mes: mesDe(Date.now()), precioAvisado: false })).status).toBe(400);
    expect((await cobrar(ws.id)).status).toBe(201);
    const [cargo] = listPendingCharges(ws.id, 'pending');
    expect(cargo).toMatchObject({ qty: 1, unit_cents: 4500, tax_rate: 21 });
    expect(cargo.label).toMatch(/^Cambios y soporte de .+ de \d{4}: 60 minutos adicionales, en tramos de 30 minutos$/);
    // Repetir no cobra dos veces; más trabajo cobra solo la diferencia.
    expect((await cobrar(ws.id)).json.code).toBe('nothing_to_charge');
    expect((await anotar(ws.id, 30)).json.meses[0]).toMatchObject({ deMas: 61, tramosCobrados: 2, tramosPorCobrar: 1 });
    expect((await cobrar(ws.id)).status).toBe(201);
    expect(listPendingCharges(ws.id, 'pending').map((c) => c.qty).sort()).toEqual([0.5, 1]);
    // Un cargo eliminado vuelve a quedar por cobrar.
    cancelPendingCharge(cargo.id);
    expect((await call('GET', `/api/workspaces/${ws.id}/minutos`)).json.meses[0]).toMatchObject({ tramosCobrados: 1, tramosPorCobrar: 2 });
  });

  it('un fallo nuestro, una duda y la construcción no gastan minutos', async () => {
    const ws = cuenta();
    contratar(ws.id);
    await anotar(ws.id, 90, { motivo: 'fallo' });
    await anotar(ws.id, 10, { concepto: 'soporte', motivo: 'duda' });
    registrarMinutos({ workspaceId: ws.id, concepto: 'construccion', quien: 'agente', minutos: 500, referencia: 'obra', actor: 'x' });
    const r = (await call('GET', `/api/workspaces/${ws.id}/minutos`)).json;
    expect(r.meses[0]).toMatchObject({ gastados: 0, sinCobro: 100, deMas: 0, tramosPorCobrar: 0 });
    expect(r.apuntes).toHaveLength(2);
  });

  it('repetir el mismo envío no suma dos veces', async () => {
    const ws = cuenta();
    expect((await anotar(ws.id, 20, { referencia: 'mismo-envio' })).status).toBe(201);
    const r = await anotar(ws.id, 20, { referencia: 'mismo-envio' });
    expect(r.status).toBe(200);
    expect(r.json.anotado).toBe(false);
    expect(r.json.meses[0]).toMatchObject({ incluidos: 0, gastados: 20 });
  });

  it('cada mes tiene los suyos: no se acumulan, y una baja conserva los meses en que estuvo activa', async () => {
    const [actual, anterior, previo] = mesesHasta(Date.now(), 3);
    const ws = cuenta();
    const s = contratar(ws.id, Date.parse(`${anterior}-10T10:00:00Z`));
    expect(resumenMinutos(ws.id, [actual, anterior, previo]).map((m) => m.incluidos)).toEqual([30, 30, 0]);
    updateSubscription(s.id, { status: 'cancelled', cancelled_at: Date.parse(`${anterior}-20T10:00:00Z`) });
    expect(resumenMinutos(ws.id, [actual, anterior]).map((m) => m.incluidos)).toEqual([0, 30]);
    expect((await anotar(ws.id, 45, { dia: `${anterior}-15` })).json.meses[1]).toMatchObject({ mes: anterior, gastados: 45, tramosPorCobrar: 1 });
    expect((await anotar(ws.id, 5, { dia: '2020-01-01' })).status).toBe(400);
    expect((await anotar(ws.id, 5, { dia: '2999-01-01' })).status).toBe(400);
    expect((await anotar(ws.id, 5, { dia: `${anterior}-32` })).status).toBe(400);
  });

  it('cambiar la cuota o el catálogo no crea un exceso en un mes terminado', async () => {
    const [actual, anterior, previo] = mesesHasta(Date.now(), 3);
    const alta = await call('POST', '/api/products', { name: 'Web a medida, cuota', category: 'web', billingModel: 'subscription', priceCents: 9900, interval: 'monthly', changeMinutes: 60 });
    const producto = alta.json.product.id as string;
    const [a, b, c] = [cuenta(), cuenta(), cuenta()].map((ws) => ({ ws: ws.id, sub: contratar(ws.id, Date.parse(`${anterior}-10T10:00:00Z`), { product_id: producto, qty: 2 }).id }));
    for (const x of [a, b, c]) expect((await anotar(x.ws, 110, { dia: `${anterior}-15` })).json.meses[1]).toMatchObject({ incluidos: 120, deMas: 0 });
    const incluidos = (ws: string) => resumenMinutos(ws, [actual, anterior, previo]).map((m) => m.incluidos);

    expect((await call('PATCH', `/api/subscriptions/${a.sub}`, { qty: 1 })).status).toBe(200);
    expect(incluidos(a.ws)).toEqual([60, 120, 0]);
    expect((await call('DELETE', `/api/subscriptions/${b.sub}`)).status).toBe(200);
    expect(incluidos(b.ws)).toEqual([0, 120, 0]);
    for (const [changeMinutes, ahora] of [[15, 30], [90, 180]]) {
      expect((await call('PATCH', `/api/products/${producto}`, { changeMinutes })).status).toBe(200);
      expect(incluidos(c.ws)).toEqual([ahora, 120, 0]);
    }
    expect((await cobrar(c.ws, anterior)).json.code).toBe('nothing_to_charge');
  });

  it('una anualidad ya pagada en el presupuesto incluye sus minutos desde el alta, no desde la siguiente cuota', () => {
    const ws = cuenta();
    contratar(ws.id, Date.now() + 365 * 86_400_000, { interval: 'yearly' });
    expect(resumenMinutos(ws.id, [mesDe(Date.now())])[0].incluidos).toBe(30);
  });

  it('los meses cambian de año y empiezan a medianoche de Madrid', () => {
    expect(mesesHasta(Date.UTC(2027, 0, 15), 3)).toEqual(['2027-01', '2026-12', '2026-11']);
    expect(mesDe(Date.UTC(2026, 11, 31, 23, 30))).toBe('2027-01');
  });

  it('una anotación se elimina salvo que su mes ya tenga un cargo', async () => {
    const ws = cuenta();
    const { json } = await anotar(ws.id, 25);
    const url = `/api/workspaces/${ws.id}/minutos/${json.apuntes[0].id}`;
    expect((await call('DELETE', `/api/workspaces/${cuenta().id}/minutos/${json.apuntes[0].id}`)).status).toBe(404);
    await cobrar(ws.id);
    expect((await call('DELETE', url)).json.code).toBe('minutes_charged');
    cancelPendingCharge(listPendingCharges(ws.id, 'pending')[0].id);
    expect((await call('DELETE', url)).json.meses[0].gastados).toBe(0);
  });

  it('un cambio que se cobra lleva a su presupuesto el tramo de 30 minutos y, aceptado, no se cobra otra vez', async () => {
    const ws = cuenta();
    createUser('cambio@taller.test', hashPassword('contraseña-larga'), 'owner', ws.id);
    const cambio = () => createRequest({ kind: 'change', source: 'portal', name: 'Ana', email: 'ana@taller.test', message: 'Cambia el logotipo de la portada.', workspaceId: ws.id }).id;
    expect(tarifaCambios(ws.id)).toMatchObject({ blockCents: 2250, included: null, billing: 'once', card: false });
    const { json } = await call('POST', `/api/requests/${cambio()}/quote`, {});
    expect(json.quote.lines).toHaveLength(1);
    expect(json.quote.lines[0]).toMatchObject({ qty: 0.5, unitCents: 4500, period: 'once' });
    await anotar(ws.id, 45);
    expect(resumenMinutos(ws.id, [mesDe(Date.now())])[0]).toMatchObject({ tramosCobrados: 0, tramosPorCobrar: 2 });
    negocioRun("UPDATE quotes SET status = 'accepted', accepted_at = ? WHERE id = ?", Date.now(), json.quote.id);
    expect(resumenMinutos(ws.id, [mesDe(Date.now())])[0]).toMatchObject({ tramosCobrados: 1, tramosPorCobrar: 1 });
  });

  it('un cambio pagado en un mes y hecho en otro no se propone para cobrar otra vez', async () => {
    const ws = cuenta();
    createUser('otromes@taller.test', hashPassword('contraseña-larga'), 'owner', ws.id);
    const id = createRequest({ kind: 'change', source: 'portal', name: 'Ana', email: 'ana@taller.test', message: 'Cambia el logotipo.', workspaceId: ws.id }).id;
    const { json } = await call('POST', `/api/requests/${id}/quote`, {});
    const [actual, , hace2] = mesesHasta(Date.now(), 3);
    negocioRun("UPDATE quotes SET status = 'accepted', accepted_at = ? WHERE id = ?", Date.parse(`${hace2}-15T12:00:00Z`), json.quote.id);
    await anotar(ws.id, 45);
    expect(resumenMinutos(ws.id, [actual])[0]).toMatchObject({ tramosCobrados: 1, tramosPorCobrar: 1 });
    expect(resumenMinutos(ws.id, [actual, hace2])[1]).toMatchObject({ tramosCobrados: 0, tramosPorCobrar: 0 });
  });

  it('nota interna: saldo de la cuenta y encargo pendiente no afirman cobertura del cambio', async () => {
    const conMinutos = cuenta();
    contratar(conMinutos.id);
    expect((await anotar(conMinutos.id, 29)).status).toBe(201);
    expect(tarifaCambios(conMinutos.id)).toMatchObject({ included: 'minutes', minutesLeft: 1, billing: 'invoice' });
    const enObra = cuenta();
    const q = createQuote({ workspaceId: enObra.id, customerName: 'Taller', email: 'ana@taller.test', title: 'Aplicación', lines: [{ label: 'Aplicación', qty: 1, unitCents: 90_000 }] }, 'admin', null);
    // Fixture deliberadamente de otro tipo: el indicador actual solo conoce el encargo de cuenta, no esta web ni su cobertura.
    negocioRun("INSERT INTO encargos_web (id, quote_id, titulo, tipo, etapa, created_at, updated_at) VALUES ('enc_obra', ?, 'Aplicación', 'aplicacion', 'construccion', 1, 1)", q.id);
    expect(tarifaCambios(enObra.id)).toMatchObject({ included: 'build', minutesLeft: 0 });
    const notas: string[] = [];
    const esperadas: string[] = [];
    for (const [ws, nota] of [
      [conMinutos, 'Saldo de minutos incluidos disponible en la cuenta al preparar este borrador: 1 minuto este mes. Revisa el alcance y presupuesta cualquier exceso antes de empezar el trabajo.'],
      [enObra, 'Consta un encargo pendiente de entrega en la cuenta. Revisa si esta solicitud corresponde a una ronda de ajustes incluida. Presupuesta cualquier exceso antes de empezar el trabajo.'],
    ] as const) {
      createUser(`${ws.id}@taller.test`, hashPassword('contraseña-larga'), 'owner', ws.id);
      const id = createRequest({ kind: 'change', source: 'portal', name: 'Ana', email: 'ana@taller.test', message: 'Cambia el horario de otra web.', workspaceId: ws.id }).id;
      const antes = resumenMinutos(ws.id, [mesDe(Date.now())]);
      const { status, json } = await call('POST', `/api/requests/${id}/quote`, {});
      expect(status).toBe(201);
      expect(json.quote).toMatchObject({ status: 'draft', lines: [] });
      notas.push(json.quote.notesInternal.split('\n\n')[0]!);
      esperadas.push(nota);
      expect(resumenMinutos(ws.id, [mesDe(Date.now())])).toEqual(antes);
      expect(listPendingCharges(ws.id, 'pending')).toHaveLength(0);
      const repetida = await call('POST', `/api/requests/${id}/quote`, {});
      expect(repetida.json).toMatchObject({ created: false, quote: { id: json.quote.id, status: 'draft', lines: [] } });
    }
    expect(notas).toEqual(esperadas);
    negocioRun("UPDATE encargos_web SET etapa = 'entregado' WHERE id = 'enc_obra'");
    expect(tarifaCambios(enObra.id)!.included).toBeNull();
    negocioRun('UPDATE workspaces SET billing_exempt = 1 WHERE id = ?', enObra.id);
    expect(tarifaCambios(enObra.id)).toBeNull();
  });

  it('solo la administración: el propietario de la cuenta no entra', async () => {
    const ws = cuenta();
    const dueno = createUser('dueno@cliente.test', hashPassword('contraseña-larga'), 'owner', ws.id);
    for (const [m, u] of [['GET', ''], ['POST', ''], ['POST', '/cargo']] as const) {
      expect((await call(m, `/api/workspaces/${ws.id}/minutos${u}`, m === 'GET' ? undefined : {}, tokenDe(dueno.id))).status).toBe(403);
    }
  });

  it('al suprimir la cuenta queda la cantidad, sin el detalle', async () => {
    const ws = cuenta();
    const { json } = await anotar(ws.id, 15, { detalle: 'Cambio de horario' });
    expect(json.apuntes[0].detalle).toBe('Cambio de horario');
    separarMinutosDeCuenta(ws.id);
    expect(negocioGet('SELECT workspace_id, detalle, minutos FROM minutos_trabajo WHERE id = ?', json.apuntes[0].id)).toEqual({ workspace_id: null, detalle: '', minutos: 15 });
    negocioRun('DELETE FROM minutos_trabajo WHERE id = ?', json.apuntes[0].id);
  });
});
