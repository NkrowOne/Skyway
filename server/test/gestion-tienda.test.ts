/**
 * «Gestión de tienda» (`gestiontienda.ts`): quién la tiene, qué cuesta a quien no, y que
 * una solicitud solo va incluida, y con más imágenes, si la cuota está en vigor.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createProject, createService, createProduct, createSubscription, createUser, createWorkspaceRow, initDb, insertApiToken, insertPortalKey, listPendingCharges, markChargesInvoiced, negocioGet, negocioRun, setEnv, updateProduct, updateSubscription } from '../src/db';
import { META_BAJA, bajaDeCuentaPedida } from '../src/cuotavigente';
import { MAX_IMAGENES, MAX_IMAGENES_TIENDA, topesDe } from '../src/imagenessolicitud';
import { generatePortalKey } from '../src/portalauth';
import { getQuote, sendQuote } from '../src/quotes';
import { deleteRequest, getRequest } from '../src/requests';
import { CAMBIOS_MES, contarCambios } from '../src/gestiontienda';
import { configurarLegal } from './legal-helper';
import { hashPassword, randomToken } from '../src/util';

type Json = any;
let app: FastifyInstance;
let admin: Record<string, string>;
let portal: Record<string, string>;
let tienda = '';
let modulo = '';
let gestion = '';
let adicional = '';
let sesion: Record<string, string>;
let n = 0;

async function call(method: 'GET' | 'POST' | 'PATCH', url: string, headers: Record<string, string>, body?: object): Promise<{ status: number; json: Json }> {
  const r = await app.inject({ method, url, headers, ...(body ? { payload: body } : {}) });
  return { status: r.statusCode, json: r.json() };
}
const contratar = (ws: string, product: string) =>
  createSubscription({ workspace_id: ws, product_id: product, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'monthly', status: 'active', anchor_day: 1, started_at: Date.now(), cancelled_at: null });
function cuenta(...productos: string[]) {
  const ws = createWorkspaceRow(`Cuenta ${++n}`);
  const u = createUser(`c${n}@tienda.test`, hashPassword('secreto123'), 'owner', ws.id);
  return { ws: ws.id, u: u.id, cuotas: productos.map((p) => contratar(ws.id, p)) };
}
type Cuenta = ReturnType<typeof cuenta>;
const resumen = async (c: Cuenta) => (await call('GET', `/api/portal/accounts/${c.ws}/overview`, { ...portal, 'x-portal-user': c.u })).json;
const solicitar = (c: Cuenta | null, extra: object = {}) =>
  call('POST', '/api/portal/requests', portal, {
    externalId: `tienda-${++n}-prueba`, kind: 'change', name: 'Ana', email: 'ana@tienda.test', message: 'Camiseta azul, 19,90 €',
    meta: { canal: 'Nubi', tienda: 'Sí' }, ...(c ? { workspaceId: c.ws, userId: c.u } : {}), ...extra,
  });

beforeAll(async () => {
  initDb();
  const jefe = createUser('admin@tienda.test', hashPassword('secreto123'), 'admin');
  const secreto = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: jefe.id, name: 'p', token_hash: hashApiToken(secreto), prefix: secreto.slice(0, 12), expires_at: null });
  admin = { authorization: `Bearer ${secreto}` };
  const clave = generatePortalKey();
  insertPortalKey({ name: 'Nubimio', key_hash: hashApiToken(clave), prefix: clave.slice(0, 12), created_by: null });
  portal = { authorization: `Bearer ${clave}` };
  const producto = (name: string, servicio: string, cents: number) => {
    const p = createProduct({ name, category: 'web', billing_model: 'subscription', interval: 'monthly', price_cents: cents, tax_rate: 21, currency: 'EUR' });
    updateProduct(p.id, { service_group: servicio });
    return p.id;
  };
  tienda = producto('Tienda online, cuota', 'Tienda online', 2999);
  modulo = producto('Módulo de tienda, cuota', 'Módulo de tienda', 2999);
  gestion = producto('Gestión de tienda, cuota', 'Gestión de tienda', 8990);
  adicional = createProduct({ name: 'Cambio adicional', category: 'web', billing_model: 'flat_one_off', price_cents: 599, tax_rate: 21, currency: 'EUR' }).id;
  updateProduct(adicional, { service_group: 'Gestión de tienda' });
  const hora = createProduct({ name: 'Hora', category: 'custom', billing_model: 'flat_one_off', price_cents: 3900, tax_rate: 21, currency: 'EUR' });
  updateProduct(hora.id, { change_minutes: 60 });
  app = buildApp();
  await app.ready();
  const acceso = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'admin@tienda.test', password: 'secreto123' } });
  sesion = { cookie: `${acceso.cookies[0].name}=${acceso.cookies[0].value}` };
});
afterAll(async () => {
  await app.close();
  closeDb();
});

describe('gestión de tienda', () => {
  it('dice si la tiene y, si no, lo que cuesta; sin tienda, nada', async () => {
    expect((await resumen(cuenta())).store).toBeNull();
    expect((await resumen(cuenta(modulo))).store).toEqual({ managed: false, gestion: false, url: null, changes: null, offer: { priceCents: 8990, currency: 'EUR' } });
    // La cuota de la tienda online lleva 5 cambios al mes; con la gestión son 30, no 35.
    expect((await resumen(cuenta(tienda))).store).toEqual({ managed: true, gestion: false, url: null, changes: { included: 5, used: 0, left: 5, extraCents: 599, currency: 'EUR' }, offer: { priceCents: 8990, currency: 'EUR' } });
    expect((await resumen(cuenta(tienda, gestion))).store).toEqual({ managed: true, gestion: true, url: null, changes: { included: 30, used: 0, left: 30, extraCents: 599, currency: 'EUR' }, offer: null });
  });

  it('una solicitud del Área no puede marcarse como baja del contrato: eso detiene los cobros', async () => {
    const c = cuenta(tienda);
    const r = await solicitar(c, { kind: 'support', meta: { [META_BAJA]: 'completo', nota: 'Sí' } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(negocioGet<{ meta: string }>('SELECT meta FROM requests WHERE id = ?', r.json.id)!.meta).not.toContain(META_BAJA);
    expect(bajaDeCuentaPedida(c.ws, Date.now())).toBe(false);
  });

  it('retirada del catálogo no se ofrece, y a quien la tiene no se le quita', async () => {
    updateProduct(gestion, { active: 0 });
    expect((await resumen(cuenta(tienda))).store.offer).toBeNull();
    expect((await resumen(cuenta(tienda, gestion))).store.managed).toBe(true);
    updateProduct(gestion, { active: 1 });
  });

  it('con la cuota en vigor va incluida, admite más imágenes y su presupuesto nace sin líneas', async () => {
    const r = await solicitar(cuenta(tienda, gestion));
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.imagenes.maximo).toBe(MAX_IMAGENES_TIENDA);
    const q = await call('POST', `/api/requests/${r.json.id}/quote`, admin);
    expect(q.status, JSON.stringify(q.json)).toBe(201);
    expect(q.json.quote.lines).toHaveLength(0);
    expect(q.json.quote.notesInternal).toContain('Revisa en la ficha de la solicitud los cambios incluidos, los adicionales aceptados y el estado del cargo.');
    expect(q.json.quote.notesInternal).not.toContain('incluidos en su contrato');
  });

  it('la cuota de la tienda online incluye 5 cambios; el sexto se cobra', async () => {
    const c = cuenta(tienda);
    const cinco = await solicitar(c, { message: 'Uno\nDos\nTres\nCuatro\nCinco' });
    expect(cinco.status, JSON.stringify(cinco.json)).toBe(200);
    expect(getRequest(cinco.json.id)!.meta.tienda).toBeDefined();
    const sexto = await solicitar(c, { message: 'Seis' });
    expect([sexto.status, sexto.json.code]).toEqual([409, 'store_extra']);
    expect(sexto.json.changes).toMatchObject({ included: 5, left: 0 });
  });

  it('lo que diga la web no basta: sin la cuota, en pausa, cancelada o sin cuenta es una solicitud normal', async () => {
    const pausada = cuenta(modulo, gestion);
    updateSubscription(pausada.cuotas[1].id, { status: 'paused' });
    const cancelada = cuenta(modulo, gestion);
    updateSubscription(cancelada.cuotas[1].id, { status: 'cancelled', cancelled_at: Date.now() });
    const sinPagar = cuenta(tienda);
    updateSubscription(sinPagar.cuotas[0].id, { status: 'paused' });
    for (const c of [cuenta(modulo), pausada, cancelada, sinPagar, null]) {
      const r = await solicitar(c, c ? {} : { kind: 'quote' });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(getRequest(r.json.id)!.meta.tienda).toBeUndefined();
      expect(topesDe(r.json.id).imagenes).toBe(MAX_IMAGENES);
    }
  });

  it('no atribuye un enlace de tienda a un WordPress de otro proyecto de la misma cuenta', async () => {
    const c = cuenta(tienda, gestion);
    const primero = createProject('Tienda', `tienda-ambigua-${n}`, null, c.ws);
    const segundo = createProject('Otro sitio WordPress', `otro-wordpress-${n}`, null, c.ws);
    // El sitio que no corresponde a la tienda es el proyecto más reciente.
    negocioRun('UPDATE projects SET created_at = ? WHERE id = ?', 1, primero.id);
    negocioRun('UPDATE projects SET created_at = ? WHERE id = ?', 2, segundo.id);
    const s = createService(primero.id, 'tienda', `tienda-${n}`, 'image', { image: 'x', domains: ['tienda.cliente.test'] } as never);
    const otro = createService(segundo.id, 'web', `otro-${n}`, 'image', { image: 'x', domains: ['otro.cliente.test'] } as never);
    setEnv(s.id, { WORDPRESS_DB_HOST: 'base' });
    setEnv(otro.id, { WORDPRESS_DB_HOST: 'base' });

    // Los derechos y el registro de la solicitud para el equipo no dependen de la dirección.
    const r = await solicitar(c);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(getRequest(r.json.id)!.meta.tienda).toBeDefined();
    expect((await resumen(c)).store).toMatchObject({
      managed: true, gestion: true, url: null, changes: { included: 30, used: 1, left: 29, extraCents: 599 },
    });
  });

  it('no da por identificada la tienda porque solo uno de varios WordPress tenga dominio', async () => {
    const c = cuenta(tienda);
    const p = createProject('Tiendas en preparación', `tiendas-preparacion-${n}`, null, c.ws);
    const visible = createService(p.id, 'visible', `visible-${n}`, 'image', { image: 'x', domains: ['visible.cliente.test'] } as never);
    const sinDominio = createService(p.id, 'preparacion', `preparacion-${n}`, 'image', { image: 'x' } as never);
    setEnv(visible.id, { WORDPRESS_DB_HOST: 'base' });
    setEnv(sinDominio.id, { WORDPRESS_DB_HOST: 'base' });
    expect((await resumen(c)).store).toMatchObject({ managed: true, url: null, changes: { included: 5 } });
  });

  it('enlaza con «Mi tienda» en la dirección de su tienda', async () => {
    const c = cuenta(tienda);
    const p = createProject('Tienda', `tienda-prj-${n}`, null, c.ws);
    createService(p.id, 'web', `web-${n}`, 'image', { image: 'x', domains: ['www.otra.test'] } as never);
    const s = createService(p.id, 'tienda', `tienda-${n}`, 'image', { image: 'x', domains: ['tienda.cliente.test'] } as never);
    setEnv(s.id, { WORDPRESS_DB_HOST: 'base' });
    const ajena = cuenta(tienda);
    const pAjeno = createProject('Tienda ajena', `tienda-ajena-${n}`, null, ajena.ws);
    const sAjeno = createService(pAjeno.id, 'tienda', `tienda-ajena-${n}`, 'image', { image: 'x', domains: ['tienda.ajena.test'] } as never);
    setEnv(sAjeno.id, { WORDPRESS_DB_HOST: 'base' });
    expect((await resumen(c)).store.url).toBe('https://tienda.cliente.test/wp-admin/admin.php?page=mi-tienda&ver=productos');
  });
});

describe('los 30 cambios del mes', () => {
  const lineas = (k: number) => Array.from({ length: k }, (_, i) => `Producto ${i + 1}, 10 €`).join('\n');
  const ficha = async (id: string) => (await call('GET', `/api/requests/${id}`, admin)).json.tienda;
  const estado = (id: string, status: string) => call('PATCH', `/api/requests/${id}`, sesion, { status });
  const cargos = (c: Cuenta) => listPendingCharges(c.ws, 'pending').map((x) => [x.qty, x.unit_cents, x.aceptado]);
  /** Una solicitud que supera en `extra` lo que quedaba del mes. */
  async function conExtra(extra: number) {
    const c = cuenta(tienda, gestion);
    expect((await solicitar(c, { message: lineas(CAMBIOS_MES) })).status).toBe(200);
    const r = await solicitar(c, { message: lineas(extra), store: { extra, extraCents: 599 } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    return { c, id: r.json.id as string };
  }

  it('nota interna de tienda: los extras aceptados conservan su circuito sin duplicar líneas ni cargos', async () => {
    const { c, id } = await conExtra(3);
    expect(await ficha(id)).toMatchObject({ aceptados: 3, extraCents: 599, cargo: null });
    const q = await call('POST', `/api/requests/${id}/quote`, admin);
    expect(q.status, JSON.stringify(q.json)).toBe(201);
    expect(q.json.quote).toMatchObject({ status: 'draft', lines: [] });
    expect(q.json.quote.notesInternal).toContain('Los posibles cargos adicionales siguen el circuito de la solicitud; no añadas los mismos conceptos a este presupuesto.');
    expect(q.json.quote.notesInternal).not.toContain('incluidos en su contrato');
    expect(cargos(c)).toEqual([]);
    expect((await call('POST', `/api/requests/${id}/quote`, admin)).json).toMatchObject({ created: false, quote: { id: q.json.quote.id, lines: [] } });
    // El circuito existente conserva al resolver exactamente el importe y cantidad aceptados.
    await estado(id, 'done');
    expect(cargos(c)).toEqual([[3, 599, 1]]);
    await estado(id, 'done');
    expect(cargos(c)).toEqual([[3, 599, 1]]);
  });

  it.each([3800, 5000])('presupuesto con mensaje de %i caracteres: aviso completo y referencia original', async (longitud) => {
    const c = cuenta(tienda, gestion);
    expect((await solicitar(c, { message: lineas(CAMBIOS_MES) })).status).toBe(200);
    const mensaje = ('Producto adicional, descripción: ' + 'x'.repeat(longitud)).slice(0, longitud);
    const s = await solicitar(c, { message: mensaje, store: { extra: 1, extraCents: 599 } });
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    const id = s.json.id as string;
    expect(await ficha(id)).toMatchObject({ aceptados: 1, extraCents: 599, cargo: null });
    const q = await call('POST', `/api/requests/${id}/quote`, admin);
    expect(q.status, JSON.stringify(q.json)).toBe(201);
    expect(q.json.quote).toMatchObject({ requestId: id, status: 'draft', lines: [] });
    const notas = q.json.quote.notesInternal as string;
    expect(notas.length).toBeLessThanOrEqual(4000);
    expect(notas).toMatch(/^Revisa en la ficha de la solicitud los cambios incluidos, los adicionales aceptados y el estado del cargo\. Los posibles cargos adicionales siguen el circuito de la solicitud; no añadas los mismos conceptos a este presupuesto\./);
    expect(notas).toContain(`Solicitud original ${s.json.numero ?? id}`);
    expect(notas).toContain(mensaje.slice(0, 100));
    expect(notas).toContain('[Texto abreviado. Consulta la solicitud original para ver el mensaje completo.]');
    const original = await call('GET', `/api/requests/${id}`, admin);
    expect(original.status).toBe(200);
    expect(original.json.request.message).toBe(mensaje);
    expect(cargos(c)).toEqual([]);
    expect((await call('POST', `/api/requests/${id}/quote`, admin)).json).toMatchObject({ created: false, quote: { id: q.json.quote.id, lines: [] } });
    await estado(id, 'done');
    expect(cargos(c)).toEqual([[1, 599, 1]]);
    await estado(id, 'done');
    expect(cargos(c)).toEqual([[1, 599, 1]]);
  });

  it('cuenta uno por línea y dice los que quedan', async () => {
    expect(contarCambios('Camiseta, 10 €\n\n - \nGorra, 5 €\n')).toBe(2);
    const c = cuenta(tienda, gestion);
    await solicitar(c, { message: lineas(12) });
    expect((await resumen(c)).store.changes).toMatchObject({ used: 12, left: 18 });
  });

  it('por encima de los incluidos no entra sin que acepte el número y el precio exactos', async () => {
    const c = cuenta(tienda, gestion);
    const mensaje = lineas(32);
    for (const store of [undefined, { extra: 1, extraCents: 599 }, { extra: 2, extraCents: 499 }]) {
      const r = await solicitar(c, { message: mensaje, ...(store ? { store } : {}) });
      expect([r.status, r.json.code, r.json.extra]).toEqual([409, 'store_extra', 2]);
    }
    expect((await resumen(c)).store.changes.used).toBe(0);
    const externalId = 'tienda-repetida-1';
    const bien = { externalId, message: mensaje, store: { extra: 2, extraCents: 599 } };
    const primera = await solicitar(c, bien);
    const segunda = await solicitar(c, bien);
    expect([primera.status, segunda.json.id, segunda.json.created]).toEqual([200, primera.json.id, false]);
    expect((await resumen(c)).store.changes).toMatchObject({ used: 32, left: 0 });
  });

  it('sin el precio en el catálogo no se admiten de más, y los incluidos sí', async () => {
    updateProduct(adicional, { active: 0 });
    const c = cuenta(tienda, gestion);
    expect((await solicitar(c, { message: lineas(31), store: { extra: 1, extraCents: 599 } })).json.code).toBe('store_no_price');
    expect((await solicitar(c, { message: lineas(30) })).status).toBe(200);
    updateProduct(adicional, { active: 1 });
  });

  it('se cobran al resolverla, una vez y al precio aceptado; al reabrirla, se retiran', async () => {
    const { c, id } = await conExtra(3);
    expect(cargos(c)).toEqual([]);
    updateProduct(adicional, { price_cents: 999 });
    await estado(id, 'done');
    updateProduct(adicional, { price_cents: 599 });
    expect(cargos(c)).toEqual([[3, 599, 1]]);
    await estado(id, 'in_progress');
    expect(cargos(c)).toEqual([]);
    await estado(id, 'done');
    await estado(id, 'archived');
    expect(cargos(c)).toEqual([[3, 599, 1]]);
    expect((await resumen(c)).store.changes.used).toBe(33);
    markChargesInvoiced(listPendingCharges(c.ws, 'pending').map((x) => x.id), 'inv_prueba');
    await estado(id, 'in_progress');
    await estado(id, 'done');
    expect(cargos(c)).toEqual([]);
    expect(await ficha(id)).toMatchObject({ cargo: 'facturado', cobro: 3 });
  });

  it('si el equipo corrige el número, no se cobra lo que cabe en los incluidos', async () => {
    const { c, id } = await conExtra(3);
    expect((await call('PATCH', `/api/requests/${id}`, sesion, { tiendaCambios: 1 })).status).toBe(200);
    expect(await ficha(id)).toMatchObject({ cambios: 1, usadosMes: 31, aceptados: 3, cobro: 1, cargo: null });
    await estado(id, 'done');
    expect(cargos(c)).toEqual([[1, 599, 1]]);
    expect((await call('PATCH', `/api/requests/${id}`, sesion, { tiendaCambios: 5 })).json.code).toBe('store_changes_locked');
  });

  it('corregir al alza nunca cobra más de lo que aceptó', async () => {
    const { c, id } = await conExtra(1);
    await call('PATCH', `/api/requests/${id}`, sesion, { tiendaCambios: 9 });
    await estado(id, 'done');
    expect(cargos(c)).toEqual([[1, 599, 1]]);
  });

  it('dos solicitudes con cambios de más no cobran los mismos', async () => {
    const { c, id } = await conExtra(2);
    const otra = await solicitar(c, { message: lineas(1), store: { extra: 1, extraCents: 599 } });
    await estado(id, 'done');
    await estado(otra.json.id, 'done');
    expect(cargos(c).map((x) => x[0]).sort()).toEqual([1, 2]);
  });

  it('si otra solicitud del mes no se hace, lo que ahora cabe en los incluidos deja de cobrarse', async () => {
    const c = cuenta(tienda, gestion);
    const pedir = async (k: number, extra = 0) => (await solicitar(c, { message: lineas(k), ...(extra ? { store: { extra, extraCents: 599 } } : {}) })).json.id as string;
    const primera = await pedir(28);
    const pequena = await pedir(2);
    const cara = await pedir(5, 5);
    await estado(cara, 'done');
    expect(cargos(c)).toEqual([[5, 599, 1]]);
    await estado(pequena, 'archived');
    expect(cargos(c)).toEqual([[3, 599, 1]]);
    expect(listPendingCharges(c.ws, 'pending')[0].label).toContain('3 cambios adicionales');
    await call('PATCH', `/api/requests/${primera}`, sesion, { tiendaCambios: 26 });
    expect(cargos(c)).toEqual([[1, 599, 1]]);
    expect(deleteRequest(primera)).toBe(true);
    expect(cargos(c)).toEqual([]);
    expect(await ficha(cara)).toMatchObject({ cargo: null, cobro: 0 });
  });

  it('archivar otra no toca lo ya facturado ni lo que sigue pasando de los incluidos', async () => {
    const { c, id } = await conExtra(2);
    await estado(id, 'done');
    markChargesInvoiced(listPendingCharges(c.ws, 'pending').map((x) => x.id), 'inv_prueba_2');
    const tercera = await solicitar(c, { message: lineas(3), store: { extra: 3, extraCents: 599 } });
    const cuarta = await solicitar(c, { message: lineas(4), store: { extra: 4, extraCents: 599 } });
    await estado(tercera.json.id, 'done');
    await estado(cuarta.json.id, 'archived');
    expect(cargos(c)).toEqual([[3, 599, 1]]);
    expect(await ficha(id)).toMatchObject({ cargo: 'facturado', cobro: 2 });
  });

  /** Factura lo pendiente y devuelve la factura en borrador, con una línea por cargo. */
  async function facturar(c: Cuenta) {
    const r = await call('POST', `/api/workspaces/${c.ws}/invoices/generate`, sesion, {});
    expect(r.status, JSON.stringify(r.json)).toBeLessThan(300);
    expect(cargos(c)).toEqual([]);
    return r.json.invoice as { id: string; lines: Json };
  }
  const quitar = {
    'se anula': (f: Json) => call('PATCH', `/api/invoices/${f.id}`, sesion, { status: 'void' }),
    'se elimina': (f: Json) => app.inject({ method: 'DELETE', url: `/api/invoices/${f.id}`, headers: sesion }).then((r) => ({ status: r.statusCode, json: null })),
    'pierde la línea': (f: Json) => call('PATCH', `/api/invoices/${f.id}`, sesion, { lines: [{ label: 'Otra cosa', qty: 1, unitCents: 100, taxRate: 21 }] }),
  };
  for (const [como, accion] of Object.entries(quitar)) {
    it(`si la factura ${como}, un cambio reabierto no se cobra hasta que se haga`, async () => {
      const { c, id } = await conExtra(2);
      await estado(id, 'done');
      const f = await facturar(c);
      await estado(id, 'in_progress');
      const r = await accion(f);
      expect(r.status, JSON.stringify(r.json)).toBeLessThan(300);
      expect(cargos(c)).toEqual([]);
      await estado(id, 'done');
      expect(cargos(c)).toEqual([[2, 599, 1]]);
    });
  }

  it('con cambios cobrados o por cobrar no se elimina, tampoco reabierta con la factura hecha', async () => {
    const { c, id } = await conExtra(2);
    const eliminar = async (h = sesion) => {
      const r = await app.inject({ method: 'DELETE', url: `/api/requests/${id}`, headers: h });
      return [r.statusCode, r.json().code];
    };
    await estado(id, 'done');
    expect(await eliminar()).toEqual([409, 'request_charged']);
    expect(await eliminar(admin)).toEqual([409, 'request_charged']);
    expect((await call('POST', '/api/aprobaciones', admin, { accion: 'borrar_solicitud', datos: { requestId: id }, nota: 'Duplicada' })).json.code).toBe('request_charged');
    const f = await facturar(c);
    await estado(id, 'in_progress');
    expect(await eliminar()).toEqual([409, 'request_charged']);
    await quitar['se anula'](f);
    expect(cargos(c)).toEqual([]);
    expect((await eliminar())[0]).toBe(200);
    expect(cargos(c)).toEqual([]);
  });

  it('un token no retira un cobro pendiente al reabrirla', async () => {
    const { c, id } = await conExtra(2);
    await estado(id, 'done');
    for (const status of ['new', 'in_progress']) expect((await call('PATCH', `/api/requests/${id}`, admin, { status })).json.code).toBe('session_required');
    expect(cargos(c)).toEqual([[2, 599, 1]]);
  });

  it('lo aceptado en un presupuesto no se cobra además al reabrirla y resolverla', async () => {
    configurarLegal();
    const { c, id } = await conExtra(2);
    const q = (await call('POST', `/api/requests/${id}/quote`, sesion)).json.quote;
    const con = await call('PATCH', `/api/quotes/${q.id}`, sesion, { lines: [{ label: 'Cambios de la tienda', qty: 1, unitCents: 1198, taxRate: 21, billing: 'one_off' }], customerTaxId: 'B12345674', customerAddress: 'Calle Mayor 1, Madrid' });
    expect(con.status, JSON.stringify(con.json)).toBe(200);
    await sendQuote(getQuote(q.id)!, { sendEmail: false }, 'admin');
    const ok = await call('POST', `/api/quotes/${q.id}/accept`, sesion, { name: 'Ana' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    await vi.waitFor(() => expect(getRequest(id)!.status).toBe('done'));
    const antes = cargos(c);
    await estado(id, 'in_progress');
    await estado(id, 'done');
    expect(cargos(c)).toEqual(antes);
  });

  it('si la factura se anula, un cambio hecho se vuelve a cobrar, sin lo que ya cabe en los incluidos', async () => {
    const c = cuenta(tienda, gestion);
    await solicitar(c, { message: lineas(29) });
    const otra = await solicitar(c, { message: lineas(1) });
    const cara = await solicitar(c, { message: lineas(3), store: { extra: 3, extraCents: 599 } });
    await estado(cara.json.id, 'done');
    const f = await facturar(c);
    await estado(otra.json.id, 'archived');
    await quitar['se anula'](f);
    expect(cargos(c)).toEqual([[2, 599, 1]]);
  });

  it('cada mes empieza de cero, y archivar sin hacer devuelve los cambios', async () => {
    const c = cuenta(tienda, gestion);
    const a = await solicitar(c, { message: lineas(10) });
    const b = await solicitar(c, { message: lineas(5) });
    await estado(b.json.id, 'archived');
    expect((await resumen(c)).store.changes.used).toBe(10);
    negocioRun('UPDATE requests SET created_at = ? WHERE id = ?', Date.now() - 32 * 86_400_000, a.json.id);
    expect((await resumen(c)).store.changes.used).toBe(0);
  });

  it('una cuenta que no se factura no tiene límite ni cobro', async () => {
    const c = cuenta(tienda, gestion);
    negocioRun('UPDATE workspaces SET billing_exempt = 1 WHERE id = ?', c.ws);
    expect((await resumen(c)).store).toMatchObject({ managed: true, changes: null });
    expect((await solicitar(c, { message: lineas(40) })).status).toBe(200);
  });

  it('un token ni la resuelve ni corrige el número: lo decide una persona', async () => {
    const { c, id } = await conExtra(2);
    const con = (body: object) => call('PATCH', `/api/requests/${id}`, admin, body);
    expect((await con({ status: 'done' })).json).toMatchObject({ code: 'approval_required', accion: 'resolver_solicitud' });
    expect((await con({ tiendaCambios: 0 })).json.code).toBe('session_required');
    expect((await con({ status: 'in_progress' })).status).toBe(200);
    const p = await call('POST', '/api/aprobaciones', admin, { accion: 'resolver_solicitud', datos: { requestId: id }, nota: 'Productos añadidos' });
    expect(p.status, JSON.stringify(p.json)).toBe(201);
    const apr = (p.json.aprobacion ?? p.json).id;
    const vista = (await call('GET', `/api/aprobaciones/${apr}`, sesion)).json;
    expect(JSON.stringify(vista)).toContain('2 cambios adicionales');
    expect(cargos(c)).toEqual([]);
    const ok = await call('POST', `/api/aprobaciones/${apr}/aprobar`, sesion, { huella: vista.huella });
    expect(JSON.stringify(ok.json)).toContain('hecha');
    expect(cargos(c)).toEqual([[2, 599, 1]]);
  });
});
