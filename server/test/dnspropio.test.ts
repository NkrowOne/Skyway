/** La copia de los registros de un dominio ajeno (`dnspropio.ts`), con los servidores DNS y Cloudflare simulados. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const falso = vi.hoisted(() => ({ zona: {} as Record<string, unknown[]>, comodin: null as string | null, caido: '', codigo: 'ETIMEOUT' }));
vi.mock('../src/domains', async (o) => ({ ...(await o<object>()), servidoresDelDominio: async () => ['192.0.2.53'] }));
vi.mock('dns', async (o) => {
  const real = await o<any>();
  const pedir = (tipo: string) => async (nombre: string) => {
    if (falso.caido && nombre === falso.caido) throw Object.assign(new Error('timeout'), { code: falso.codigo });
    const x = falso.zona[`${tipo} ${nombre}`] ?? (tipo === 'A' && falso.comodin && nombre.endsWith('.ejemplo.es') && !Object.keys(falso.zona).some((k) => k.endsWith(` ${nombre}`)) ? [falso.comodin] : undefined);
    if (!x) throw Object.assign(new Error('nada'), { code: 'ENODATA' });
    return x;
  };
  class Resolver {
    setServers() {}
    resolve4 = pedir('A');
    resolve6 = pedir('AAAA');
    resolveCname = pedir('CNAME');
    resolveMx = pedir('MX');
    resolveTxt = pedir('TXT');
    resolveSrv = pedir('SRV');
    resolveNs = pedir('NS');
  }
  const promises = { ...real.promises, Resolver };
  return { ...real, promises, default: { ...real, promises } };
});

import { COMENTARIO_CLIENTE, CloudflareClient } from '../src/cloudflare';
import { DnsPropioError, copiarEnZona, leerRegistros, leerServidores, proveedorDe, quitarWebAnterior, usaServidores } from '../src/dnspropio';
import { cf, cloudflareFetch, registro, reiniciarCloudflare, zona } from './cloudflarefake';

const TOKEN = 'token-de-cloudflare-de-prueba-0001';
const LARGO = `v=DKIM1; k=rsa; p=${'A'.repeat(392)}`;

beforeEach(() => {
  falso.comodin = null;
  falso.caido = '';
  falso.codigo = 'ETIMEOUT';
  falso.zona = {
    'A ejemplo.es': ['198.51.100.7'],
    'CNAME www.ejemplo.es': ['Ejemplo.es.'],
    'MX ejemplo.es': [{ exchange: 'mx00.ionos.es', priority: 10 }, { exchange: 'mx01.ionos.es', priority: 10 }],
    'TXT ejemplo.es': [['v=spf1 include:_spf-eu.ionos.com ~all'], ['google-site-verification=abc']],
    'TXT s1-ionos._domainkey.ejemplo.es': [[LARGO.slice(0, 255), LARGO.slice(255)]],
    'SRV _autodiscover._tcp.ejemplo.es': [{ priority: 0, weight: 0, port: 443, name: 'autodiscover.ionos.es' }],
  };
  reiniciarCloudflare();
});

it('solo un dominio que no existe deja vacía la lista de servidores; un fallo del DNS no se da por vacío', async () => {
  falso.zona['NS ejemplo.es'] = ['NS1.Ejemplo.net.'];
  expect(await leerServidores('ejemplo.es')).toEqual(['ns1.ejemplo.net']);
  falso.caido = 'ejemplo.es';
  for (const codigo of ['ESERVFAIL', 'ETIMEOUT', 'EREFUSED', 'ENODATA']) {
    falso.codigo = codigo;
    expect(await leerServidores('ejemplo.es')).toBeNull();
  }
  falso.codigo = 'ENOTFOUND';
  expect(await leerServidores('ejemplo.es')).toEqual([]);
});

describe('proveedor por sus servidores DNS', () => {
  it.each([
    [['ns1045.ui-dns.org', 'ns1045.ui-dns.de'], 'ionos'],
    [['ns-arsys.ui-dns.es'], 'arsys'],
    [['NS53.domaincontrol.com.'], 'godaddy'],
    [['ns1.dns-parking.com'], 'hostinger'],
    [['dns104.ovh.net', 'ns104.ovh.net'], 'ovh'],
    [['ns2.dinahosting.com'], 'dinahosting'],
    [['ns1.dondominio.com'], 'dondominio'],
    [['ns1.cdmon.net'], 'cdmon'],
    [['ana.ns.cloudflare.com'], 'cloudflare'],
    [['ns1.otro.test'], null],
    [[], null],
  ])('%j → %s', (ns, id) => expect(proveedorDe(ns)).toBe(id));

  it('usa los nuestros solo si ya no queda ninguno de los anteriores', () => {
    const nuestros = ['ana.ns.cloudflare.com', 'bob.ns.cloudflare.com'];
    expect(usaServidores(['bob.ns.cloudflare.com', 'ana.ns.cloudflare.com'], nuestros)).toBe(true);
    expect(usaServidores(['ana.ns.cloudflare.com', 'ns1.ionos.es'], nuestros)).toBe(false);
    expect(usaServidores([], nuestros)).toBe(false);
  });
});

describe('copia de los registros', () => {
  it('web, correo, DKIM largo y SRV; en la zona, iguales y con la marca del cliente', async () => {
    const xs = await leerRegistros('ejemplo.es');
    expect(xs.map((x) => `${x.tipo} ${x.nombre}`).sort()).toEqual(
      ['A ejemplo.es', 'CNAME www.ejemplo.es', 'MX ejemplo.es', 'MX ejemplo.es', 'SRV _autodiscover._tcp.ejemplo.es', 'TXT ejemplo.es', 'TXT ejemplo.es', 'TXT s1-ionos._domainkey.ejemplo.es'].sort(),
    );
    expect(xs.find((x) => x.nombre.startsWith('s1-ionos'))!.valor).toBe(LARGO);

    const z = zona('ejemplo.es', { status: 'pending' });
    cf.tokens.set(TOKEN, { kind: 'user', accountId: 'cuenta1', zoneIds: [z.id], status: 'active' });
    vi.stubGlobal('fetch', (u: string | URL, i?: RequestInit) => cloudflareFetch(new URL(String(u)), i));
    const cliente = new CloudflareClient(TOKEN);
    const nuestro = registro(z, { type: 'TXT', name: '_mailway.ejemplo.es', content: 'prueba', comment: 'Skyway' });
    await copiarEnZona(cliente, z.id, xs);
    expect(cf.records).toHaveLength(xs.length + 1);
    expect(cf.records.filter((r) => r !== nuestro).every((r) => r.comment === COMENTARIO_CLIENTE && !r.proxied)).toBe(true);
    expect(cf.records.find((r) => r.name.startsWith('s1-ionos'))!.content).toBe(`"${LARGO.slice(0, 255)}" "${LARGO.slice(255)}"`);

    // Repetida no cambia nada; si el cliente cambia algo en su proveedor, la copia lo sigue. Lo nuestro no se toca.
    const lotes = () => cf.calls.filter((c) => c.path.endsWith('/batch')).length;
    await copiarEnZona(cliente, z.id, xs);
    expect(lotes()).toBe(1);
    falso.zona['A ejemplo.es'] = ['198.51.100.8'];
    await copiarEnZona(cliente, z.id, await leerRegistros('ejemplo.es'));
    expect(cf.records.filter((r) => r.type === 'A').map((r) => r.content)).toEqual(['198.51.100.8']);
    expect(cf.records).toContain(nuestro);

    // La web anterior deja su sitio y el correo se queda.
    await quitarWebAnterior(cliente, z.id, 'ejemplo.es');
    expect(cf.records.map((r) => r.type).sort()).toEqual(['MX', 'MX', 'SRV', 'TXT', 'TXT', 'TXT', 'TXT']);
    vi.unstubAllGlobals();
  });

  it('un comodín se copia una sola vez, no por cada nombre que se pregunta', async () => {
    falso.comodin = '198.51.100.9';
    const xs = await leerRegistros('ejemplo.es');
    expect(xs.filter((x) => x.valor === '198.51.100.9').map((x) => x.nombre)).toEqual(['*.ejemplo.es']);
  });

  it('si una sola consulta no contesta, no hay copia: nunca se da por vacío', async () => {
    falso.caido = 'mail.ejemplo.es';
    await expect(leerRegistros('ejemplo.es')).rejects.toBeInstanceOf(DnsPropioError);
  });
});
