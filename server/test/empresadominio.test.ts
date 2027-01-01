/** En qué empresa está un dominio (`empresadominio.ts`): el registro, el DNS, el correo y lo que se sabía antes de conectarlo. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const falso = vi.hoisted(() => ({ ns: null as string[] | null, mx: [] as string[], rdap: null as { estado: number; cuerpo?: unknown } | null }));
vi.mock('../src/dnspropio', async (o) => ({ ...(await o<object>()), leerServidores: async () => falso.ns }));
vi.mock('dns', async (o) => {
  const real = await o<any>();
  class Resolver extends real.promises.Resolver {
    resolveMx = async () => falso.mx.map((exchange) => ({ exchange, priority: 10 }));
  }
  const dns = { ...real, promises: { ...real.promises, Resolver } };
  return { ...dns, default: dns };
});

import { closeDb, createWorkspaceRow, initDb, negocioRun } from '../src/db';
import { DnsPropioError } from '../src/dnspropio';
import { SinRegistrarError, datosDelDominio, empresaPorCorreo, empresaPorServidores, leerRdap } from '../src/empresadominio';

const DIA = 86_400_000;
const iso = (dias: number) => new Date(Date.now() + dias * DIA).toISOString();
const rdap = (o: { registrador?: string; alta?: number; caduca?: number; estado?: string[]; ns?: string[] } = {}) => ({
  objectClassName: 'domain',
  status: o.estado ?? ['client transfer prohibited'],
  entities: [{ roles: ['registrar'], publicIds: [{ type: 'IANA Registrar ID', identifier: o.registrador ?? '83' }] }],
  events: [{ eventAction: 'registration', eventDate: iso(o.alta ?? -400) }, { eventAction: 'expiration', eventDate: iso(o.caduca ?? 200) }],
  nameservers: (o.ns ?? ['NS1056.UI-DNS.COM']).map((ldhName) => ({ ldhName })),
});
const CF = ['anna.ns.cloudflare.com', 'norm.ns.cloudflare.com'];
let ws = '';

beforeAll(() => {
  initDb();
  ws = createWorkspaceRow('Panadería', { billing_day: 1 }).id;
  vi.stubGlobal('fetch', vi.fn(async (u: string) => {
    if (!String(u).startsWith('https://rdap.verisign.com/com/v1/domain/')) throw new Error(`Petición inesperada: ${u}`);
    if (!falso.rdap) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(falso.rdap.cuerpo ?? {}), { status: falso.rdap.estado });
  }));
});
afterAll(() => {
  vi.unstubAllGlobals();
  closeDb();
});
beforeEach(() => {
  Object.assign(falso, { ns: null, mx: [], rdap: null });
  negocioRun('DELETE FROM altas_web');
});

let n = 0;
const alta = (estadoDns: object, servidores: object | null, cuenta = ws) =>
  negocioRun(
    "INSERT INTO altas_web (id, workspace_id, quote_id, token_hash, negocio, dominio, modo, estado_dns, servidores, created_at, updated_at) VALUES (?, ?, ?, ?, 'P', 'Negocio.es', 'propio', ?, ?, 1, 1)",
    `alta${++n}`, cuenta, `q${n}`, `h${n}`, JSON.stringify(estadoDns), servidores && JSON.stringify(servidores),
  );

describe('por el DNS y el correo', () => {
  it.each([
    ['ns1023.ui-dns.org', ['ionos']], ['ns1-arsys.ui-dns.com', ['arsys']], ['ns3-strato.ui-dns.de', ['strato']], ['dns1.piensasolutions.com', ['piensasolutions']],
    ['ns1.servicio-online.net', ['acens', 'hostalia']], ['ns27.domaincontrol.com', ['godaddy']], ['dns200.anycast.me', ['ovh']], ['ns.gestiondecuenta.com', ['dinahosting']],
    ['ns1.dondominio.com', ['dondominio']], ['ns1.cdmondns-01.org', ['cdmon']], ['NS1.Nominalia.com.', ['nominalia']], ['ns1.dns-parking.com', ['hostinger']],
    ['ns1.otraempresa.net', []], ['ui-dns.com.malo.es', []],
  ])('%s', (host, ids) => expect(empresaPorServidores([host], true)).toEqual(ids));

  it('las que no registran .es no se proponen en un .es', () => {
    for (const h of ['ns0.wixdns.net', 'ns1.squarespacedns.com', CF[0]]) {
      expect(empresaPorServidores([h], true)).toEqual([]);
      expect(empresaPorServidores([h], false)).toHaveLength(1);
    }
    expect(empresaPorCorreo(['mx00.ionos.es'], true)).toEqual(['ionos']);
    expect(empresaPorCorreo(['aspmx.l.google.com'], true)).toEqual([]);
  });
});

describe('.es', () => {
  it('por sus servidores DNS, sin darlo por seguro y sin decir que el DNS vaya aparte', async () => {
    falso.ns = ['ns1023.ui-dns.org'];
    expect(await datosDelDominio(ws, 'negocio.es')).toEqual({ empresa: 'ionos', opciones: [], segura: false, caducaMs: null, bloqueado: false, desdeMs: null, dnsAparte: false });
  });
  it('con el DNS en Nubimio, por la que tenía al conectarlo, solo en un alta de su cuenta', async () => {
    falso.ns = CF;
    alta({ proveedor: 'cloudflare', origen: 'dinahosting' }, null);
    expect(await datosDelDominio(ws, 'negocio.es')).toMatchObject({ empresa: 'dinahosting', dnsAparte: true });
    negocioRun('DELETE FROM altas_web');
    alta({ proveedor: 'cloudflare' }, { nameServers: CF, copiados: [{ tipo: 'MX', nombre: 'negocio.es', valor: 'mx00.ionos.es' }], copiadoAt: 1 });
    expect(await datosDelDominio(ws, 'negocio.es')).toMatchObject({ empresa: 'ionos' });
    negocioRun('DELETE FROM altas_web');
    alta({ origen: 'dinahosting' }, null, createWorkspaceRow('Otra', { billing_day: 1 }).id);
    expect(await datosDelDominio(ws, 'negocio.es')).toMatchObject({ empresa: null, opciones: [] });
  });
  it('por el correo, si nada más lo dice; y sin pistas, la elige el cliente', async () => {
    falso.ns = CF;
    falso.mx = ['mx.serviciodecorreo.es'];
    expect(await datosDelDominio(ws, 'negocio.es')).toMatchObject({ empresa: null, opciones: ['arsys', 'piensasolutions'] });
    falso.mx = ['mail.negocio.es'];
    expect(await datosDelDominio(ws, 'negocio.es')).toMatchObject({ empresa: null, opciones: [], dnsAparte: true });
  });
  it('sin registrar y sin respuesta no son lo mismo', async () => {
    falso.ns = [];
    await expect(datosDelDominio(ws, 'negocio.es')).rejects.toBeInstanceOf(SinRegistrarError);
    falso.ns = null;
    await expect(datosDelDominio(ws, 'negocio.es')).rejects.toBeInstanceOf(DnsPropioError);
  });
});

describe('.com', () => {
  it('la empresa, la caducidad y el bloqueo los dice el registro', async () => {
    falso.rdap = { estado: 200, cuerpo: rdap() };
    const d = await datosDelDominio(ws, 'negocio.com');
    expect(d).toMatchObject({ empresa: 'ionos', segura: true, bloqueado: true, desdeMs: null, dnsAparte: false });
    expect(Math.round((d.caducaMs! - Date.now()) / DIA)).toBe(200);
  });
  it('un registrador con varias marcas: la separa su DNS o la elige el cliente', () => {
    expect(leerRdap(rdap({ registrador: '1600', ns: ['ns1.lucushost.com'] }))).toMatchObject({ empresa: 'lucushost', opciones: [] });
    expect(leerRdap(rdap({ registrador: '1600', ns: CF }))).toMatchObject({ empresa: null, opciones: ['neodigit', 'raiola', 'lucushost'], dnsAparte: true });
    // El DNS de una empresa no desmiente al registro.
    expect(leerRdap(rdap({ registrador: '146', ns: ['ns1.dondominio.com'] }))).toMatchObject({ empresa: 'godaddy' });
    for (const registrador of ['999999', '__proto__', 'constructor']) expect(leerRdap(rdap({ registrador }))).toMatchObject({ empresa: null, opciones: [], segura: false });
  });
  it('recién registrado: desde cuándo se puede', () => {
    const d = leerRdap(rdap({ alta: -10 }));
    expect(Math.round((d.desdeMs! - Date.now()) / DIA)).toBe(50);
  });
  it('lo que impide trasladarlo: DNSSEC, el rescate, una retención y la renovación que se anula', () => {
    const com = (o: Parameters<typeof rdap>[0] & { dnssec?: unknown }) => leerRdap({ ...rdap(o), secureDNS: o?.dnssec }).com;
    expect(com({})).toEqual({ dnssec: false, caducado: false, retenido: false, renovadoHastaMs: null, cambiadoMs: null });
    expect(com({ dnssec: { delegationSigned: true } })?.dnssec).toBe(true);
    // En rescate, el registro ya puede mostrar la fecha del año siguiente.
    expect(com({ caduca: 330, estado: ['redemption period', 'pending delete'] })?.caducado).toBe(true);
    // El bloqueo de su empresa lo quita el cliente; el del registro, no.
    expect(com({ estado: ['client transfer prohibited'] })?.retenido).toBe(false);
    for (const e of ['server transfer prohibited', 'pending transfer', 'client hold', 'server hold']) expect(com({ estado: [e] })?.retenido, e).toBe(true);
    const caducaba = new Date(iso(350));
    caducaba.setUTCFullYear(caducaba.getUTCFullYear() - 1);
    expect(Math.round((com({ caduca: 350, estado: ['auto renew period'] })!.renovadoHastaMs! - caducaba.getTime()) / DIA)).toBe(45);
  });
  it('sin registrar, sin respuesta y con una respuesta que no se entiende', async () => {
    falso.rdap = { estado: 404 };
    await expect(datosDelDominio(ws, 'negocio.com')).rejects.toBeInstanceOf(SinRegistrarError);
    for (const r of [null, { estado: 503 }, { estado: 200, cuerpo: { events: 'no' } }]) {
      falso.rdap = r;
      await expect(datosDelDominio(ws, 'negocio.com')).rejects.toBeInstanceOf(DnsPropioError);
    }
  });
});
