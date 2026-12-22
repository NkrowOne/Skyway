/**
 * El catálogo por servicios: el tipo «Correo» y el nombre de servicio que une
 * el pago único y las cuotas de una misma venta (`catalogoesquema.ts`).
 *
 * Una base creada antes tiene la restricción de tipos antigua, así que la tabla
 * se rehace al arrancar. Se comprueba que no se pierde nada de lo que la nombra
 * (tramos, suscripciones y cargos), que cada producto queda en su tipo y con su
 * servicio, que un segundo arranque no toca nada, y que el servicio llega a
 * donde se lee: el catálogo, la cuenta, su lista y el Área de clientes.
 */
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { servicioDelNombre } from '../src/catalogoesquema';
import { DEFAULT_PROFILE, setBillingProfile } from '../src/company';
import { config } from '../src/config';
import { closeDb, createUser, getProduct, initDb, insertApiToken, listSubscriptions, negocioAll, negocioGet } from '../src/db';
import { acceptQuote, getQuote } from '../src/quotes';
import { hashPassword, randomToken } from '../src/util';
import { ACEPTA_LEGAL, configurarLegal } from './legal-helper';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const VIEJA = "CHECK (category IN ('web','ia','app','hosting','bbdd','dominio','soporte','custom'))";
const NUEVA = "CHECK (category IN ('web','correo','ia','app','hosting','bbdd','dominio','soporte','custom'))";
const ruta = () => path.join(config.dataDir, 'skyway.db');
const sqlDelCatalogo = (raw: Database.Database) => (raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'catalog_products'").get() as { sql: string }).sql;

let app: FastifyInstance;
let headers: Record<string, string>;

async function call(method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown, cabeceras = headers): Promise<{ status: number; json: Json }> {
  const r = await app.inject({
    method,
    url,
    headers: body === undefined ? cabeceras : { ...cabeceras, 'content-type': 'application/json' },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  let json: Json = null;
  try {
    json = r.json();
  } catch {
    /* sin JSON */
  }
  return { status: r.statusCode, json };
}

async function producto(body: Record<string, unknown>): Promise<Json> {
  const r = await call('POST', '/api/products', { taxRate: 21, ...body });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.product;
}

/** Deja el catálogo como lo creó la versión anterior: sin servicio y con los tipos antiguos. */
function envejecer(): void {
  const raw = new Database(ruta());
  raw.pragma('foreign_keys = OFF');
  raw.exec("UPDATE catalog_products SET category = 'custom' WHERE category = 'correo'");
  raw.exec('ALTER TABLE catalog_products DROP COLUMN service_group');
  const sql = sqlDelCatalogo(raw);
  expect(sql).toContain(NUEVA);
  raw.exec(sql.replace(NUEVA, VIEJA).replace(/^CREATE TABLE\s+("?)catalog_products\1/i, 'CREATE TABLE catalogo_viejo'));
  raw.exec('INSERT INTO catalogo_viejo SELECT * FROM catalog_products');
  raw.exec('DROP TABLE catalog_products');
  raw.exec('ALTER TABLE catalogo_viejo RENAME TO catalog_products');
  expect(() => raw.exec("UPDATE catalog_products SET category = 'correo'")).toThrow(/CHECK/);
  raw.close();
}

beforeAll(async () => {
  initDb();
  configurarLegal();
  const admin = createUser('admin@test.local', hashPassword('secreto123'), 'admin');
  const secret = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: admin.id, name: 'pruebas', token_hash: hashApiToken(secret), prefix: secret.slice(0, 12), expires_at: null });
  headers = { authorization: `Bearer ${secret}` };
  setBillingProfile({ ...DEFAULT_PROFILE, companyName: 'Nubimio SL', taxId: 'B00000000', email: 'hola@nubimio.test', iban: 'ES0000000000000000000000', currency: 'EUR', vatRate: 21 });
  app = buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('el servicio que dice el nombre', () => {
  it('quita la forma de cobro, y solo eso', () => {
    const casos: [string, string | null][] = [
      ['Solo correo Negocio: alta', 'Solo correo Negocio'],
      ['Solo correo Negocio: buzón al año', 'Solo correo Negocio'],
      ['Web Esencial con asistente de IA, cuota anual', 'Web Esencial con asistente de IA'],
      ['Web Esencial, cuota', 'Web Esencial'],
      ['Asistente con IA, cuota mensual', 'Asistente con IA'],
      ['Buzón adicional de 5 GB, año', 'Buzón adicional de 5 GB'],
      // Sin forma de cobro al final, el producto es su propio servicio.
      ['Web de una página', null],
      ['Espacio adicional de la web, 10 GB al mes', null],
      ['Desarrollo a medida, hora', null],
      ['Alta', null],
    ];
    for (const [nombre, servicio] of casos) expect(servicioDelNombre(nombre), nombre).toBe(servicio);
  });
});

describe('una base anterior', () => {
  it('pasa el correo a su tipo, une cada servicio y conserva lo que nombra al catálogo', async () => {
    const alta = await producto({ name: 'Solo correo Negocio: alta', category: 'custom', priceCents: 7900, provision: { kind: 'mail' } });
    const buzon = await producto({ name: 'Solo correo Negocio: buzón al año', category: 'custom', billingModel: 'subscription', interval: 'yearly', unit: 'buzón', priceCents: 2500, provision: { kind: 'mailboxes' } });
    const extra = await producto({ name: 'Buzón adicional de 2 GB, año', category: 'custom', billingModel: 'subscription', interval: 'yearly', unit: 'buzón', priceCents: 600 });
    const bono = await producto({ name: 'Bono de 5 horas', category: 'custom', priceCents: 20000 });
    const web = await producto({ name: 'Web Esencial, cuota', category: 'web', billingModel: 'subscription', interval: 'monthly', priceCents: 2900 });
    const uso = await producto({ name: 'IA de salida', category: 'ia', billingModel: 'tiered', interval: 'metered', meter: 'ai_tokens_out', tierMode: 'graduated', tiers: [{ upTo: 100, unitCents: 5 }, { upTo: null, unitCents: 3 }] });
    const ws = (await call('POST', '/api/workspaces', { name: 'Distribuciones Norte' })).json.workspace;
    expect((await call('POST', `/api/workspaces/${ws.id}/subscriptions`, { productId: buzon.id, qty: 6 })).status).toBe(201);
    expect((await call('POST', `/api/workspaces/${ws.id}/charges`, { productId: alta.id })).status).toBe(201);

    const foto = () => ({
      productos: negocioAll<Record<string, unknown>>('SELECT id, name, slug, billing_model, price_cents, interval, unit, provision, active, archived, created_at FROM catalog_products ORDER BY id'),
      tramos: negocioAll('SELECT id, product_id, up_to, unit_cents FROM catalog_price_tiers ORDER BY id'),
      suscripciones: negocioAll('SELECT id, product_id, qty, status FROM workspace_subscriptions ORDER BY id'),
      cargos: negocioAll('SELECT id, product_id, label, status FROM pending_charges ORDER BY id'),
    });
    const antes = foto();
    expect(antes.tramos).toHaveLength(2);
    expect(antes.suscripciones).toHaveLength(1);
    expect(antes.cargos).toHaveLength(1);

    closeDb();
    envejecer();
    initDb();
    configurarLegal();

    expect(foto()).toEqual(antes);
    const de = (p: Json) => ({ tipo: getProduct(p.id)!.category, servicio: getProduct(p.id)!.service_group });
    expect(de(alta)).toEqual({ tipo: 'correo', servicio: 'Solo correo Negocio' });
    expect(de(buzon)).toEqual({ tipo: 'correo', servicio: 'Solo correo Negocio' });
    // No activa nada, pero se cobra por buzón: también es correo.
    expect(de(extra)).toEqual({ tipo: 'correo', servicio: 'Buzón adicional de 2 GB' });
    expect(de(bono)).toEqual({ tipo: 'custom', servicio: null });
    expect(de(web)).toEqual({ tipo: 'web', servicio: 'Web Esencial' });
    expect(de(uso)).toEqual({ tipo: 'ia', servicio: null });

    const raw = new Database(ruta(), { readonly: true });
    try {
      expect(sqlDelCatalogo(raw)).toContain(NUEVA);
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'catalog_products_%' OR name = 'catalogo_viejo'").all()).toEqual([]);
      expect(raw.pragma('foreign_key_check')).toEqual([]);
    } finally {
      raw.close();
    }
    // Las claves ajenas siguen vigentes: el producto contratado no se puede borrar por debajo.
    expect(negocioGet<{ foreign_keys: number }>('PRAGMA foreign_keys')!.foreign_keys).toBe(1);
    expect(() => negocioAll('DELETE FROM catalog_products WHERE id = ? RETURNING id', buzon.id)).toThrow(/FOREIGN KEY/);
  });

  it('un segundo arranque respeta lo que se haya cambiado en el catálogo', async () => {
    const p = await producto({ name: 'Bono anual: buzón al año', category: 'soporte', billingModel: 'subscription', interval: 'yearly', unit: 'buzón', priceCents: 100 });
    const antes = negocioAll('SELECT id, category, service_group FROM catalog_products ORDER BY id');
    closeDb();
    initDb();
    configurarLegal();
    expect(negocioAll('SELECT id, category, service_group FROM catalog_products ORDER BY id')).toEqual(antes);
    expect(getProduct(p.id)).toMatchObject({ category: 'soporte', service_group: null });
  });
});

describe('el servicio, en la API', () => {
  it('se guarda, se cambia y se quita', async () => {
    const p = await producto({ name: 'Solo correo Básico: alta', category: 'correo', serviceGroup: '  Solo correo Básico  ', priceCents: 4900 });
    expect(p).toMatchObject({ category: 'correo', service_group: 'Solo correo Básico' });
    expect((await call('PATCH', `/api/products/${p.id}`, { priceCents: 4900 })).json.product.service_group).toBe('Solo correo Básico');
    expect((await call('PATCH', `/api/products/${p.id}`, { serviceGroup: '' })).json.product.service_group).toBeNull();
    expect((await call('PATCH', `/api/products/${p.id}`, { serviceGroup: 'x'.repeat(81) })).status).toBe(400);
    expect((await call('PATCH', `/api/products/${p.id}`, { category: 'buzones' })).status).toBe(400);
    const lista = await call('GET', '/api/products');
    expect(lista.json.products.every((x: Json) => 'service_group' in x)).toBe(true);
  });

  it('la cuenta dice qué tiene contratado, cada servicio una vez', async () => {
    const mensual = await producto({ name: 'Web Profesional, cuota', category: 'web', serviceGroup: 'Web Profesional', billingModel: 'subscription', interval: 'monthly', priceCents: 5900 });
    const idiomas = await producto({ name: 'Dos idiomas, cuota', category: 'web', serviceGroup: 'Web Profesional', billingModel: 'subscription', interval: 'monthly', priceCents: 500 });
    const alta = await producto({ name: 'Web Profesional, alta', category: 'web', serviceGroup: 'Web Profesional', priceCents: 89000 });
    const ws = (await call('POST', '/api/workspaces', { name: 'Taller Ruiz' })).json.workspace;
    expect(ws.contracted).toEqual([]);
    const subs = [];
    for (const productId of [mensual.id, idiomas.id]) subs.push((await call('POST', `/api/workspaces/${ws.id}/subscriptions`, { productId })).json.subscription);
    const cargo = await call('POST', `/api/workspaces/${ws.id}/charges`, { productId: alta.id });
    expect(cargo.json.charge).toMatchObject({ product_id: alta.id, category: 'web', service_group: 'Web Profesional' });

    const detalle = await call('GET', `/api/workspaces/${ws.id}/subscriptions`);
    expect(detalle.json.subscriptions.map((s: Json) => s.service_group)).toEqual(['Web Profesional', 'Web Profesional']);
    expect(detalle.json.charges[0]).toMatchObject({ category: 'web', service_group: 'Web Profesional' });
    const libre = await call('POST', `/api/workspaces/${ws.id}/charges`, { label: 'Desplazamiento', unitCents: 3000 });
    expect(libre.json.charge).toMatchObject({ product_id: null, category: 'custom', service_group: null });

    const enLista = async () => (await call('GET', '/api/workspaces')).json.workspaces.find((w: Json) => w.id === ws.id).contracted;
    expect(await enLista()).toEqual([{ service: 'Web Profesional', category: 'web' }]);
    expect((await call('GET', `/api/workspaces/${ws.id}`)).json.workspace.contracted).toEqual([{ service: 'Web Profesional', category: 'web' }]);
    // Una cuota cancelada ya no cuenta.
    for (const s of listSubscriptions(ws.id)) await call('PATCH', `/api/subscriptions/${s.id}`, { status: 'cancelled' });
    expect(await enLista()).toEqual([]);
    expect(subs).toHaveLength(2);
  });

  it('una cuota a otro precio de IVA nace de un producto propio, pero sigue siendo el mismo servicio', async () => {
    const buzon = await producto({ name: 'Correo Total: buzón al año', category: 'correo', serviceGroup: 'Correo Total', billingModel: 'subscription', interval: 'yearly', unit: 'buzón', priceCents: 2500 });
    const q = await call('POST', '/api/quotes', {
      customerName: 'Canarias SL',
      title: 'Correo',
      email: 'c@canarias.test',
      recurringStart: 'on_accept',
      lines: [{ label: 'Buzones', qty: 3, unitCents: 2500, taxRate: 7, period: 'yearly', productId: buzon.id }],
    });
    expect(q.status, JSON.stringify(q.json)).toBe(201);
    await call('POST', `/api/quotes/${q.json.quote.id}/send`, { sendEmail: false });
    const { quote } = acceptQuote(
      getQuote(q.json.quote.id)!,
      { version: 1, name: 'Ana García', taxId: 'B12345674', companyName: 'Canarias SL', address: 'Calle Mayor 1, Las Palmas', country: 'ES', acceptTerms: true, ...ACEPTA_LEGAL },
      { via: 'client_link', ip: '203.0.113.5', ua: 'pruebas' },
    );
    const [sub] = listSubscriptions(quote.workspace_id!);
    expect(sub.product_id).not.toBe(buzon.id);
    expect(getProduct(sub.product_id)).toMatchObject({ category: 'correo', service_group: 'Correo Total', archived: 1 });
    const servicios = await call('GET', `/api/workspaces/${quote.workspace_id}/services`);
    expect(servicios.json.subscriptions[0]).toMatchObject({ serviceGroup: 'Correo Total', category: 'correo' });
  });

  it('el cliente recibe el servicio de cada cuota y su unidad', async () => {
    const buzon = await producto({ name: 'Correo Oficina: buzón al año', category: 'correo', serviceGroup: 'Correo Oficina', billingModel: 'subscription', interval: 'yearly', unit: 'buzón', priceCents: 1500, portalOffer: true });
    const ws = (await call('POST', '/api/workspaces', { name: 'Asesoría Beltrán' })).json.workspace;
    const duena = createUser('duena@beltran.test', hashPassword('secreto123'), 'owner', ws.id);
    await call('POST', `/api/workspaces/${ws.id}/subscriptions`, { productId: buzon.id, qty: 2 });
    const entrada = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'content-type': 'application/json', origin: 'http://localhost', host: 'localhost' }, payload: { email: 'admin@test.local', password: 'secreto123' } });
    const cookie = String([entrada.headers['set-cookie']].flat()[0]).split(';')[0];
    const clave = await call('POST', '/api/portal-admin/keys', { name: 'Nubimio' }, { cookie, origin: 'http://localhost', host: 'localhost' });
    expect(clave.status, JSON.stringify(clave.json)).toBe(200);
    const portal = { authorization: `Bearer ${clave.json.key}`, 'x-portal-user': duena.id };
    const resumen = await call('GET', `/api/portal/accounts/${ws.id}/overview`, undefined, portal);
    expect(resumen.status, JSON.stringify(resumen.json)).toBe(200);
    expect(resumen.json.subscriptions).toEqual([expect.objectContaining({ name: 'Correo Oficina: buzón al año', serviceGroup: 'Correo Oficina', category: 'correo', unit: 'buzón', qty: 2, unitCents: 1500 })]);
    const oferta = await call('GET', `/api/portal/accounts/${ws.id}/catalog`, undefined, portal);
    expect(oferta.json.items).toEqual([expect.objectContaining({ serviceGroup: 'Correo Oficina', category: 'correo' })]);
  });
});
