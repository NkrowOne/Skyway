/**
 * Compra automática de dominios (`registrador.ts`): disponibilidad y precio,
 * compra idempotente, tope, reconciliación de una compra a medias, titular,
 * código de traslado y rutas de ajustes. Cloudflare y Dondominio son dobles:
 * ninguna prueba sale a la red.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { closeDb, getSetting, initDb, listAlerts, listAudit, negocioGet, negocioRun, setSetting } from '../src/db';
import {
  RegistradorError,
  SECRETO,
  Titular,
  comprobarDominios,
  guardarAjustesRegistrador,
  obtenerCodigoTraslado,
  panelRegistradorUrl,
  partirDomicilio,
  registradorConfigurado,
  registrarDominio,
  sondeo,
  telefonoRegistrador,
  titularDeCuenta,
  probarDondominio,
  saldoDondominio,
  saldoDondominioTick,
  topeDominioCents,
  vistaAjustesRegistrador,
  abrirZonaCliente,
} from '../src/registrador';
import { registerRegistradorRoutes } from '../src/routes/registrador';
import type { WorkspaceRow } from '../src/types';

type Json = any;

const CUENTA = '0123456789abcdef0123456789abcdef';
const CF_TOKEN = 'TokenRegistradorCloudflare0123456789abcd';
const DD_CLAVE = 'ClaveDondominio-secreta';

/** Estado de los dobles. */
const cf = {
  precios: new Map<string, { registrable: boolean; cost?: string; currency?: string; tier?: string; reason?: string }>(),
  /** Respuesta al registrar: 201, 202 o un error. */
  alRegistrar: 201 as 201 | 202 | 400 | 'red',
  /** Estados sucesivos de registration-status. */
  estados: [] as string[],
  registrados: [] as { dominio: string; cuerpo: Json }[],
  zonas: new Map<string, { id: string; ns: string[] }>(),
  zonasCreadas: [] as string[],
  /** Lo que responde al crear una zona. */
  alCrearZona: 'ok' as 'ok' | 'rechazo' | 'red',
};
const dd = {
  check: new Map<string, { available: boolean; price?: number; currency?: string; premium?: boolean }>(),
  creados: [] as Record<string, string>[],
  alCrear: 'ok' as 'ok' | 'error' | 'red',
  enCuenta: new Set<string>(),
  authcodes: new Map<string, string>(),
  cuerpos: [] as string[],
  saldo: '100.00' as string | null,
  rechazo: null as string | null,
};
let llamadas: string[] = [];

function json(status: number, cuerpo: unknown): Response {
  return new Response(JSON.stringify(cuerpo), { status, headers: { 'content-type': 'application/json' } });
}

async function fetchDoble(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  llamadas.push(`${init.method ?? 'GET'} ${url.host}${url.pathname}`);
  if (url.host === 'api.cloudflare.com') {
    expect(String((init.headers as Record<string, string>).Authorization)).toBe(`Bearer ${CF_TOKEN}`);
    const p = url.pathname.replace('/client/v4', '');
    const cuerpo = init.body ? JSON.parse(String(init.body)) : null;
    if (p === `/accounts/${CUENTA}/registrar/domain-check`) {
      return json(200, {
        success: true,
        result: {
          domains: (cuerpo.domains as string[]).map((name) => {
            const x = cf.precios.get(name) ?? { registrable: false, reason: 'domain_unavailable' };
            return x.registrable
              ? { name, registrable: true, tier: x.tier ?? 'standard', pricing: { currency: x.currency ?? 'USD', registration_cost: x.cost, renewal_cost: x.cost } }
              : { name, registrable: false, reason: x.reason };
          }),
        },
      });
    }
    if (p === `/accounts/${CUENTA}/registrar/registrations`) {
      if (cf.alRegistrar === 'red') throw new TypeError('fetch failed');
      cf.registrados.push({ dominio: cuerpo.domain_name, cuerpo });
      if (cf.alRegistrar === 400) return json(400, { success: false, errors: [{ code: 1, message: 'no se puede' }] });
      if (cf.alRegistrar === 202) return json(202, { success: true, result: { state: 'in_progress', completed: false } });
      cf.zonas.set(cuerpo.domain_name, { id: `zona-${cuerpo.domain_name}`, ns: ['a.ns.cloudflare.com', 'b.ns.cloudflare.com'] });
      return json(201, { success: true, result: { state: 'succeeded', completed: true } });
    }
    const estado = /^\/accounts\/[^/]+\/registrar\/registrations\/([^/]+)\/registration-status$/.exec(p);
    if (estado) {
      const s = cf.estados.shift() ?? 'in_progress';
      if (s === '404') return json(404, { success: false, errors: [{ code: 404, message: 'no existe' }] });
      if (s === 'succeeded') cf.zonas.set(estado[1], { id: `zona-${estado[1]}`, ns: ['a.ns.cloudflare.com', 'b.ns.cloudflare.com'] });
      return json(200, { success: true, result: { state: s, error: s === 'failed' ? { code: 'x', message: 'rechazado' } : undefined } });
    }
    if (p === '/zones' && (init.method ?? 'GET') === 'GET') {
      const name = url.searchParams.get('name')!;
      const z = cf.zonas.get(name);
      return json(200, { success: true, result: z ? [{ id: z.id, name, name_servers: z.ns }] : [] });
    }
    if (p === '/zones' && init.method === 'POST') {
      expect(cuerpo).toEqual({ name: cuerpo.name, account: { id: CUENTA }, type: 'full' });
      if (cf.alCrearZona === 'rechazo') return json(400, { success: false, errors: [{ code: 1061, message: 'ya existe' }] });
      if (cf.alCrearZona === 'red') throw new TypeError('fetch failed');
      cf.zonasCreadas.push(cuerpo.name);
      const z = { id: `zona-${cuerpo.name}`, ns: ['c.ns.cloudflare.com', 'd.ns.cloudflare.com'] };
      cf.zonas.set(cuerpo.name, z);
      return json(200, { success: true, result: { id: z.id, name: cuerpo.name, name_servers: z.ns } });
    }
    return json(404, { success: false, errors: [{ code: 7003, message: 'ruta' }] });
  }
  if (url.host === 'simple-api.dondominio.net') {
    expect(init.method).toBe('POST');
    const params = Object.fromEntries(new URLSearchParams(String(init.body)));
    dd.cuerpos.push(String(init.body));
    expect(params.apipasswd).toBe(DD_CLAVE);
    const orden = url.pathname.replace(/^\/|\/$/g, '');
    const ok = (responseData: unknown) => json(200, { success: true, errorCode: 0, errorCodeMsg: '', responseData });
    const ko = (code: number, msg: string) => json(200, { success: false, errorCode: code, errorCodeMsg: msg, responseData: {} });
    if (orden === 'domain/check') {
      const x = dd.check.get(params.domain);
      return ok({ domains: [{ name: params.domain, available: !!x?.available, premium: !!x?.premium, price: x?.price ?? 0, currency: x?.currency ?? 'EUR' }] });
    }
    if (orden === 'account/info') {
      if (dd.rechazo) return new Response(JSON.stringify({ success: false, errorCode: 1014, errorCodeMsg: dd.rechazo, responseData: {} }), { status: 200 });
      if (dd.saldo === null) throw new TypeError('fetch failed');
      return ok({ clientName: 'Nubimio', balance: dd.saldo, threshold: '0', currency: 'EUR' });
    }
    if (orden === 'domain/create') {
      if (dd.alCrear === 'red') throw new TypeError('fetch failed');
      dd.creados.push(params);
      if (dd.alCrear === 'error') return ko(2001, 'Datos del titular incorrectos');
      dd.enCuenta.add(params.domain);
      return ok({ domains: [{ name: params.domain, status: 'register-pending', domainID: 4242 }] });
    }
    if (orden === 'domain/getinfo') {
      return dd.enCuenta.has(params.domain) ? ok({ name: params.domain, domainID: 4242, status: 'active' }) : ko(2005, 'Dominio no encontrado');
    }
    if (orden === 'domain/getauthcode') {
      return ok({ name: params.domain, authcode: dd.authcodes.get(params.domain) ?? '' });
    }
    return ko(9999, 'orden');
  }
  throw new TypeError('fetch failed');
}

const titular: Titular = {
  nombre: 'Ana Ruiz',
  nif: '12345678Z',
  email: 'ana@example.com',
  telefono: '+34.600000000',
  direccion: 'C/ Mayor 5',
  codigoPostal: '41001',
  ciudad: 'Sevilla',
  provincia: 'Sevilla',
  pais: 'ES',
};

function configurarTodo(): void {
  guardarAjustesRegistrador({
    cloudflare: { accountId: CUENTA, token: CF_TOKEN },
    dondominio: { usuario: 'nubimio', clave: DD_CLAVE },
  });
}

beforeAll(() => {
  initDb();
  vi.stubGlobal('fetch', vi.fn(fetchDoble));
  sondeo.intervaloMs = 1;
  // Holgado para dos consultas aunque la máquina vaya cargada (con 30 ms fallaba a veces).
  sondeo.maximoMs = 300;
});

afterAll(() => {
  vi.unstubAllGlobals();
  closeDb();
});

beforeEach(() => {
  negocioRun('DELETE FROM registros_dominio');
  cf.precios.clear();
  cf.alRegistrar = 201;
  cf.estados = [];
  cf.registrados = [];
  cf.zonas.clear();
  cf.zonasCreadas = [];
  dd.check.clear();
  dd.creados = [];
  dd.alCrear = 'ok';
  dd.enCuenta.clear();
  dd.authcodes.clear();
  dd.cuerpos = [];
  llamadas = [];
  cf.alCrearZona = 'ok';
  configurarTodo();
});

describe('saldo de Dondominio', () => {
  it('avisa sin WhatsApp, una sola vez, y retira el aviso al recargar', async () => {
    const abiertos = () => listAlerts({ openOnly: true }).filter((a) => a.type === 'dondominio_saldo');
    dd.saldo = '4.50';
    const t = Date.now();
    await saldoDondominioTick(t);
    await saldoDondominio();
    expect(abiertos()).toHaveLength(1);
    expect(abiertos()[0].message).toContain('4,50 €');
    expect(vistaAjustesRegistrador().dondominio.saldo).toMatchObject({ cents: 450 });
    // Cada 6 horas, no en cada pasada.
    dd.saldo = '100.00';
    await saldoDondominioTick(t + 60 * 60_000);
    expect(vistaAjustesRegistrador().dondominio.saldo?.cents).toBe(450);
    await saldoDondominioTick(t + 7 * 60 * 60_000);
    expect(vistaAjustesRegistrador().dondominio.saldo?.cents).toBe(10_000);
    expect(abiertos()).toHaveLength(0);
  });

  it('si lleva un día sin poder leerse, también avisa, y conserva la última lectura', async () => {
    dd.saldo = '100.00';
    await saldoDondominio();
    dd.saldo = null;
    expect(await saldoDondominio()).toBeNull();
    const abiertos = () => listAlerts({ openOnly: true }).filter((a) => a.type === 'dondominio_saldo');
    expect(abiertos()).toHaveLength(0);
    const ayer = Date.now() - 25 * 60 * 60_000;
    setSetting('registrador.saldo', JSON.stringify({ cents: 10_000, leidoAt: ayer, intentoAt: ayer }));
    await saldoDondominio();
    expect(abiertos()[0].title).toContain('No se puede consultar');
    expect(vistaAjustesRegistrador().dondominio.saldo).toEqual({ cents: 10_000, leidoAt: ayer });
    dd.saldo = '100.00';
    await saldoDondominio();
    expect(abiertos()).toHaveLength(0);
    setSetting('registrador.saldo', null);
  });
});

describe('saldo de Dondominio rechazado', () => {
  it('guarda el motivo, avisa enseguida, insiste en una hora y nunca enseña la clave', async () => {
    const abiertos = () => listAlerts({ openOnly: true }).filter((a) => a.type === 'dondominio_saldo');
    dd.rechazo = `IP no autorizada ${DD_CLAVE}`;
    const t = Date.now();
    await saldoDondominioTick(t);
    const v = vistaAjustesRegistrador().dondominio;
    expect(v.saldo).toBeNull();
    expect(v.saldoError).toContain('IP no autorizada');
    // Lo que pregunta un traslado, sin la clave en el motivo.
    await expect(probarDondominio()).rejects.toThrow('IP no autorizada ***');
    expect(JSON.stringify(v) + abiertos()[0].message).not.toContain(DD_CLAVE);
    expect(abiertos()).toHaveLength(1);

    dd.rechazo = null;
    dd.saldo = '100.00';
    await saldoDondominioTick(t + 61 * 60_000);
    expect(vistaAjustesRegistrador().dondominio).toMatchObject({ saldo: { cents: 10_000 }, saldoError: null });
    expect(abiertos()).toHaveLength(0);
    setSetting('registrador.saldo', null);
  });
});

describe('ajustes y secretos', () => {
  it('guarda las claves cifradas y nunca las enseña', () => {
    const v = vistaAjustesRegistrador();
    expect(v).toEqual({
      topeCents: 1500,
      usdEurCents: 95,
      cloudflare: { configurado: true, accountId: CUENTA },
      dondominio: { configurado: true, usuario: 'nubimio', saldo: null, saldoError: null },
    });
    expect(JSON.stringify(v)).not.toContain(CF_TOKEN);
    expect(getSetting(SECRETO.cloudflare)).toMatch(/^v1\./);
    expect(getSetting(SECRETO.cloudflare)).not.toContain(CF_TOKEN);
    expect(getSetting(SECRETO.dondominio)).not.toContain(DD_CLAVE);
    expect(topeDominioCents()).toBe(1500);
  });

  it('conserva el secreto si no llega y lo borra con null', () => {
    guardarAjustesRegistrador({ cloudflare: { accountId: CUENTA } });
    expect(vistaAjustesRegistrador().cloudflare.configurado).toBe(true);
    guardarAjustesRegistrador({ cloudflare: { accountId: CUENTA, token: null } });
    expect(vistaAjustesRegistrador().cloudflare.configurado).toBe(false);
    // Sin Cloudflare no se puede comprar ni el .es (su zona vive allí).
    expect(registradorConfigurado('com')).toBe(false);
    expect(registradorConfigurado('es')).toBe(false);
  });
});

describe('comprobarDominios', () => {
  it('.com en Cloudflare (USD a EUR hacia arriba) y .es en Dondominio', async () => {
    cf.precios.set('panaderiaruiz.com', { registrable: true, cost: '8.57' });
    dd.check.set('panaderiaruiz.es', { available: true, price: 6.95 });
    const r = await comprobarDominios(['PanaderiaRuiz.com', 'panaderiaruiz.es', 'ocupado.es', 'mal..es']);
    expect(r[0]).toEqual({ dominio: 'panaderiaruiz.com', libre: true, precioCents: 815, registrador: 'cloudflare', premium: false, motivo: undefined });
    expect(r[1]).toMatchObject({ dominio: 'panaderiaruiz.es', libre: true, precioCents: 695, registrador: 'dondominio' });
    expect(r[2]).toMatchObject({ dominio: 'ocupado.es', libre: false, motivo: 'no_disponible' });
    expect(r[3]).toMatchObject({ libre: false, motivo: 'no_valido' });
  });

  it('si la API de Cloudflare no admite la extensión, pregunta a Dondominio', async () => {
    cf.precios.set('raro.com', { registrable: false, reason: 'extension_not_supported_via_api' });
    dd.check.set('raro.com', { available: true, price: 12 });
    const [r] = await comprobarDominios(['raro.com']);
    expect(r).toMatchObject({ libre: true, registrador: 'dondominio', precioCents: 1200 });
  });

  it('marca premium lo que no es «standard» y no admite precios en otra moneda', async () => {
    cf.precios.set('pan.com', { registrable: true, cost: '120.00', tier: 'premium' });
    cf.precios.set('raro2.com', { registrable: true, cost: '9.00', currency: 'GBP' });
    const [a, b] = await comprobarDominios(['pan.com', 'raro2.com']);
    expect(a).toMatchObject({ libre: true, premium: true, precioCents: 11400 });
    expect(b).toMatchObject({ libre: false, motivo: 'precio_desconocido' });
  });

  it('sin registrador configurado dice «no_configurado»', async () => {
    guardarAjustesRegistrador({ cloudflare: null, dondominio: null });
    const r = await comprobarDominios(['a-b-c.es', 'a-b-c.com']);
    expect(r.every((x) => !x.libre && x.motivo === 'no_configurado')).toBe(true);
  });
});

describe('registrarDominio', () => {
  const pedir = (dominio: string, maxCents = 1500) => registrarDominio({ dominio, titular, maxCents, altaId: `alta-${dominio}`, workspaceId: 'ws1' });

  it('.com: compra en Cloudflare a nombre del cliente y es idempotente', async () => {
    cf.precios.set('panaderiaruiz.com', { registrable: true, cost: '8.57' });
    const r = await pedir('panaderiaruiz.com');
    expect(r).toEqual({ registrador: 'cloudflare', referencia: null, precioCents: 815, zonaId: 'zona-panaderiaruiz.com' });
    expect(cf.registrados).toHaveLength(1);
    expect(cf.registrados[0].cuerpo.contacts.registrant).toMatchObject({
      email: 'ana@example.com',
      phone: '+34.600000000',
      postal_info: { name: 'Ana Ruiz', address: { postal_code: '41001', country_code: 'ES' } },
    });
    // Segunda vez: lo guardado, sin volver a pagar ni a preguntar.
    llamadas = [];
    expect(await pedir('panaderiaruiz.com')).toEqual(r);
    expect(cf.registrados).toHaveLength(1);
    expect(llamadas).toEqual([]);
  });

  it('.es: crea la zona en Cloudflare y compra en Dondominio con sus servidores', async () => {
    dd.check.set('panaderiaruiz.es', { available: true, price: 6.95 });
    const r = await pedir('panaderiaruiz.es');
    expect(r).toEqual({ registrador: 'dondominio', referencia: '4242', precioCents: 695, zonaId: 'zona-panaderiaruiz.es' });
    expect(cf.zonasCreadas).toEqual(['panaderiaruiz.es']);
    expect(dd.creados[0]).toMatchObject({
      domain: 'panaderiaruiz.es',
      nameservers: 'c.ns.cloudflare.com,d.ns.cloudflare.com',
      premium: 'false',
      ownerContactType: 'individual',
      ownerContactFirstName: 'Ana',
      ownerContactLastName: 'Ruiz',
      ownerContactIdentNumber: '12345678Z',
      ownerContactPostalCode: '41001',
      ownerContactCountry: 'ES',
    });
  });

  it('corta si el precio supera el máximo, sin comprar, y deja volver a intentarlo', async () => {
    cf.precios.set('caro.com', { registrable: true, cost: '30.00' });
    await expect(pedir('caro.com')).rejects.toMatchObject({ code: 'precio', reintentable: false });
    expect(cf.registrados).toHaveLength(0);
    expect(negocioGet<Json>('SELECT estado FROM registros_dominio WHERE dominio = ?', 'caro.com')!.estado).toBe('fallido');
    // Con el sobrecoste pagado (máximo mayor), sí.
    const r = await pedir('caro.com', 3000);
    expect(r.precioCents).toBe(2850);
    expect(cf.registrados).toHaveLength(1);
  });

  it('corta si ya no está libre', async () => {
    await expect(pedir('ocupado.com')).rejects.toMatchObject({ code: 'no_disponible' });
    expect(cf.registrados).toHaveLength(0);
  });

  it('dos compras a la vez del mismo dominio: solo una paga', async () => {
    cf.precios.set('doble.com', { registrable: true, cost: '8.57' });
    const [a, b] = await Promise.allSettled([pedir('doble.com'), pedir('doble.com')]);
    const bien = [a, b].filter((x) => x.status === 'fulfilled');
    const mal = [a, b].filter((x) => x.status === 'rejected') as PromiseRejectedResult[];
    expect(bien).toHaveLength(1);
    expect(mal).toHaveLength(1);
    expect(mal[0].reason).toMatchObject({ code: 'en_curso' });
    expect(cf.registrados).toHaveLength(1);
  });

  it('un corte de red al comprar deja la compra en curso y la siguiente vez pregunta antes de comprar', async () => {
    cf.precios.set('corte.com', { registrable: true, cost: '8.57' });
    cf.alRegistrar = 'red';
    await expect(pedir('corte.com')).rejects.toMatchObject({ code: 'red', reintentable: true });
    expect(negocioGet<Json>('SELECT estado FROM registros_dominio WHERE dominio = ?', 'corte.com')!.estado).toBe('en_curso');
    // Cloudflare sí lo registró: se reconcilia sin volver a comprar.
    cf.alRegistrar = 201;
    cf.estados = ['succeeded'];
    const r = await pedir('corte.com');
    expect(r.registrador).toBe('cloudflare');
    expect(cf.registrados).toHaveLength(0);
  });

  it('Cloudflare 202: sondea y, si no termina, queda en curso', async () => {
    cf.precios.set('lento.com', { registrable: true, cost: '8.57' });
    cf.alRegistrar = 202;
    cf.estados = ['in_progress', 'succeeded'];
    expect((await pedir('lento.com')).registrador).toBe('cloudflare');

    cf.precios.set('lentisimo.com', { registrable: true, cost: '8.57' });
    cf.estados = [];
    await expect(pedir('lentisimo.com')).rejects.toMatchObject({ code: 'en_curso', reintentable: true });
    expect(cf.registrados.filter((x) => x.dominio === 'lentisimo.com')).toHaveLength(1);
    // Mientras siga en curso, no se vuelve a comprar.
    await expect(pedir('lentisimo.com')).rejects.toMatchObject({ code: 'en_curso' });
    expect(cf.registrados.filter((x) => x.dominio === 'lentisimo.com')).toHaveLength(1);
  });

  it('un registro que Cloudflare no conoce pasado un rato se da por no hecho', async () => {
    cf.precios.set('perdido.com', { registrable: true, cost: '8.57' });
    cf.alRegistrar = 'red';
    await expect(pedir('perdido.com')).rejects.toMatchObject({ code: 'red' });
    negocioRun('UPDATE registros_dominio SET updated_at = ? WHERE dominio = ?', Date.now() - 20 * 60_000, 'perdido.com');
    cf.estados = ['404'];
    await expect(pedir('perdido.com')).rejects.toMatchObject({ code: 'red', reintentable: true });
    cf.alRegistrar = 201;
    expect((await pedir('perdido.com')).registrador).toBe('cloudflare');
    // El primer intento se cortó antes de llegar a Cloudflare: solo consta una compra.
    expect(cf.registrados.filter((x) => x.dominio === 'perdido.com')).toHaveLength(1);
  });

  it('un rechazo de Dondominio marca fallido; un corte de red se reconcilia con getinfo', async () => {
    dd.check.set('rechazo.es', { available: true, price: 6.95 });
    dd.alCrear = 'error';
    await expect(pedir('rechazo.es')).rejects.toMatchObject({ code: 'proveedor', reintentable: false });
    expect(negocioGet<Json>('SELECT estado FROM registros_dominio WHERE dominio = ?', 'rechazo.es')!.estado).toBe('fallido');

    dd.check.set('corte.es', { available: true, price: 6.95 });
    dd.alCrear = 'red';
    await expect(pedir('corte.es')).rejects.toMatchObject({ code: 'red' });
    dd.enCuenta.add('corte.es'); // sí se llegó a registrar
    dd.alCrear = 'ok';
    const r = await pedir('corte.es');
    expect(r).toMatchObject({ registrador: 'dondominio', referencia: '4242' });
    expect(dd.creados.filter((x) => x.domain === 'corte.es')).toHaveLength(0);
  });

  it('no compra premium por encima del máximo; sí por debajo y lo dice a Dondominio', async () => {
    dd.check.set('ab.es', { available: true, price: 40, premium: true });
    await expect(pedir('ab.es')).rejects.toMatchObject({ code: 'precio' });
    await pedir('ab.es', 4000);
    expect(dd.creados.at(-1)).toMatchObject({ domain: 'ab.es', premium: 'true' });
  });

  it('sin registrador configurado no intenta nada', async () => {
    guardarAjustesRegistrador({ cloudflare: null });
    await expect(pedir('algo.es')).rejects.toMatchObject({ code: 'no_configurado' });
    expect(llamadas).toEqual([]);
  });

  it('nunca pone la clave en un mensaje de error', async () => {
    dd.check.set('rechazo2.es', { available: true, price: 6.95 });
    dd.alCrear = 'error';
    const e = (await pedir('rechazo2.es').catch((x) => x)) as RegistradorError;
    expect(e.message).not.toContain(DD_CLAVE);
    expect(e.message).not.toContain(CF_TOKEN);
  });
});

describe('código de traslado y panel', () => {
  it('.es por la API o a mano, .com de Cloudflare a mano, .com de Dondominio por la API', async () => {
    expect(await obtenerCodigoTraslado('nada.com')).toEqual({ codigo: null, motivo: 'no_registrado' });
    dd.check.set('tienda.es', { available: true, price: 6.95 });
    await registrarDominio({ dominio: 'tienda.es', titular, maxCents: 1500, altaId: 'a1', workspaceId: 'w' });
    expect(await obtenerCodigoTraslado('tienda.es')).toEqual({ codigo: null, motivo: 'es_sin_codigo' });
    // Desde el 19-11-2024 los .es también lo necesitan: si Dondominio lo da, se utiliza.
    dd.authcodes.set('tienda.es', 'ES12345678');
    expect(await obtenerCodigoTraslado('tienda.es')).toEqual({ codigo: 'ES12345678', motivo: 'ok' });
    cf.precios.set('tienda.com', { registrable: true, cost: '8.57' });
    await registrarDominio({ dominio: 'tienda.com', titular, maxCents: 1500, altaId: 'a2', workspaceId: 'w' });
    expect(await obtenerCodigoTraslado('tienda.com')).toEqual({ codigo: null, motivo: 'manual_cloudflare' });
    expect(panelRegistradorUrl('tienda.com')).toBe(`https://dash.cloudflare.com/${CUENTA}/tienda.com`);
    cf.precios.set('otra.com', { registrable: false, reason: 'extension_not_supported_via_api' });
    dd.check.set('otra.com', { available: true, price: 11 });
    await registrarDominio({ dominio: 'otra.com', titular, maxCents: 1500, altaId: 'a3', workspaceId: 'w' });
    dd.authcodes.set('otra.com', 'Xy7#codigo');
    expect(await obtenerCodigoTraslado('otra.com')).toEqual({ codigo: 'Xy7#codigo', motivo: 'ok' });
  });
});

describe('una compra por alta', () => {
  it('no compra un segundo dominio para la misma alta ni entrega uno comprado para otra', async () => {
    dd.check.set('primero.es', { available: true, price: 6.95 });
    dd.check.set('segundo.es', { available: true, price: 6.95 });
    await registrarDominio({ dominio: 'primero.es', titular, maxCents: 1500, altaId: 'unica', workspaceId: 'w' });
    await expect(registrarDominio({ dominio: 'segundo.es', titular, maxCents: 1500, altaId: 'unica', workspaceId: 'w' })).rejects.toMatchObject({ code: 'no_disponible', reintentable: false });
    await expect(registrarDominio({ dominio: 'primero.es', titular, maxCents: 1500, altaId: 'ajena', workspaceId: 'w2' })).rejects.toMatchObject({ code: 'no_disponible' });
    // La misma alta y el mismo dominio: idempotente.
    expect((await registrarDominio({ dominio: 'primero.es', titular, maxCents: 1500, altaId: 'unica', workspaceId: 'w' })).registrador).toBe('dondominio');
  });
});

describe('titular', () => {
  const ws = (p: Partial<WorkspaceRow>): WorkspaceRow =>
    ({ name: 'Panadería Ruiz', billing_tax_id: '12345678Z', billing_address: 'C/ Mayor 5, 2º B, 41001 Sevilla', billing_country: 'ES', contact_phone: '600 000 000', ...p }) as WorkspaceRow;

  it('saca dirección, CP, ciudad y provincia del domicilio', () => {
    expect(partirDomicilio('C/ Mayor 5, 2º B, 41001 Sevilla')).toEqual({ direccion: 'C/ Mayor 5, 2º B', codigoPostal: '41001', ciudad: 'Sevilla', provincia: 'Sevilla' });
    expect(partirDomicilio('Avda. de la Paz 12\n28013 Alcalá de Henares (Madrid)')).toEqual({
      direccion: 'Avda. de la Paz 12', codigoPostal: '28013', ciudad: 'Alcalá de Henares', provincia: 'Madrid',
    });
    expect(partirDomicilio('Plaza Mayor 1, 37001 Salamanca, Salamanca')?.provincia).toBe('Salamanca');
    expect(partirDomicilio('Calle sin código postal, Madrid')).toBeNull();
  });

  it('persona física y empresa', () => {
    expect(titularDeCuenta(ws({}), 'ana@example.com')).toMatchObject({ nombre: 'Panadería Ruiz', organizacion: undefined, telefono: '+34.600000000', codigoPostal: '41001' });
    const e = titularDeCuenta(ws({ billing_tax_id: 'B12345678', contact_name: 'Ana Ruiz' }), 'ana@example.com');
    expect(e).toMatchObject({ nombre: 'Ana Ruiz', organizacion: 'Panadería Ruiz', nif: 'B12345678' });
  });

  it('sin NIF, domicilio legible o teléfono: error de titular, no se adivina', () => {
    expect(() => titularDeCuenta(ws({ billing_tax_id: null }), 'a@b.es')).toThrow(RegistradorError);
    expect(() => titularDeCuenta(ws({ billing_address: 'Sevilla' }), 'a@b.es')).toThrow(/domicilio/);
    expect(() => titularDeCuenta(ws({ contact_phone: null }), 'a@b.es')).toThrow(/teléfono/);
    expect(() => titularDeCuenta(ws({}), 'no-es-correo')).toThrow(/correo/);
  });

  it('teléfonos al formato de los registradores', () => {
    expect(telefonoRegistrador('+34 600 11 22 33')).toBe('+34.600112233');
    expect(telefonoRegistrador('0034600112233')).toBe('+34.600112233');
    expect(telefonoRegistrador('954 00 00 00')).toBe('+34.954000000');
    expect(telefonoRegistrador('+351 912 345 678', 'PT')).toBe('+351.912345678');
    expect(telefonoRegistrador('123')).toBeNull();
  });
});

describe('rutas de ajustes', () => {
  let app: FastifyInstance;
  let cookie = '';
  const SAME = { 'sec-fetch-site': 'same-origin' };

  beforeAll(async () => {
    app = buildApp();
    // El fork de alta engancha las rutas en app.ts; mientras no lo haga, aquí.
    const enApp = fs.readFileSync(path.join(__dirname, '../src/app.ts'), 'utf8').includes('registerRegistradorRoutes');
    if (!enApp) app.register(registerRegistradorRoutes);
    await app.ready();
    const r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: SAME });
    expect(r.statusCode, r.body).toBe(200);
    cookie = String(r.headers['set-cookie']).split(';')[0];
  });

  afterAll(async () => {
    await app.close();
  });

  it('el administrador guarda y lee sin ver secretos; queda auditado sin ellos', async () => {
    const r = await app.inject({
      method: 'PATCH',
      url: '/api/registrador/ajustes',
      headers: { cookie, ...SAME, 'content-type': 'application/json' },
      payload: JSON.stringify({
        topeCents: 1500,
        cloudflare: { accountId: CUENTA, token: CF_TOKEN },
        respuestas: { sessionUrl: 'https://correo.example.com/.well-known/jmap', usuario: 'respuestas@nubimio.com', buzon: 'respuestas@nubimio.com', clave: 'contrasena-app-123' },
      }),
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.body).not.toContain(CF_TOKEN);
    expect(r.body).not.toContain('contrasena-app-123');
    const g = await app.inject({ method: 'GET', url: '/api/registrador/ajustes', headers: { cookie, ...SAME } });
    expect(g.json()).toMatchObject({ topeCents: 1500, cloudflare: { configurado: true }, respuestas: { configurado: true, buzon: 'respuestas@nubimio.com' } });
    const fila = listAudit({ action: 'registrador_ajustes' })[0];
    expect(fila).toBeTruthy();
    expect(JSON.stringify(fila)).not.toContain(CF_TOKEN);
  });

  it('valida y rechaza sin sesión', async () => {
    const mal = await app.inject({
      method: 'PATCH',
      url: '/api/registrador/ajustes',
      headers: { cookie, ...SAME, 'content-type': 'application/json' },
      payload: JSON.stringify({ cloudflare: { accountId: 'no-hex' } }),
    });
    expect(mal.statusCode).toBe(400);
    const sin = await app.inject({ method: 'GET', url: '/api/registrador/ajustes' });
    expect(sin.statusCode).toBe(401);
  });

  it('comprobar dominios', async () => {
    cf.precios.set('ejemplo.com', { registrable: true, cost: '8.57' });
    const r = await app.inject({
      method: 'POST',
      url: '/api/registrador/comprobar',
      headers: { cookie, ...SAME, 'content-type': 'application/json' },
      payload: JSON.stringify({ dominios: ['ejemplo.com'] }),
    });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().resultados[0]).toMatchObject({ dominio: 'ejemplo.com', libre: true, precioCents: 815 });
  });
});

describe('la zona del dominio propio de un cliente', () => {
  it('nunca adopta la de otro: solo la suya, o la que se cortó al crearla y nadie utiliza', async () => {
    let anotada = false;
    const abrir = (zonaId: string | null = null, ajena = false) => abrirZonaCliente('suyo.net', { zonaId, pedida: anotada, anotar: (p) => void (anotada = p), ajena: () => ajena });
    // Rechazada: la que aparezca después la ha creado otro.
    cf.alCrearZona = 'rechazo';
    await expect(abrir()).rejects.toMatchObject({ code: 'proveedor' });
    expect(anotada).toBe(false);
    cf.zonas.set('suyo.net', { id: 'z1', ns: ['c.ns.cloudflare.com', 'd.ns.cloudflare.com'] });
    expect(await abrir()).toBeNull();
    // Sin respuesta puede haberse creado: es la suya, salvo que conste en otra alta.
    cf.zonas.clear();
    cf.alCrearZona = 'red';
    await expect(abrir()).rejects.toMatchObject({ code: 'red' });
    expect(anotada).toBe(true);
    cf.zonas.set('suyo.net', { id: 'z1', ns: ['c.ns.cloudflare.com', 'd.ns.cloudflare.com'] });
    expect(await abrir(null, true)).toBeNull();
    expect(await abrir()).toMatchObject({ id: 'z1' });
    anotada = false;
    expect(await abrir('z1')).toMatchObject({ id: 'z1' });
  });
});
