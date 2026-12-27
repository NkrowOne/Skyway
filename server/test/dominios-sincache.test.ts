/**
 * «Volver a comprobar» el DNS de un dominio sin la caché del servidor.
 *
 * El resolutor del servidor guarda cada respuesta lo que diga su TTL: tras
 * cambiar el registro en el proveedor (de cualquier proveedor), la
 * comprobación seguía viendo la IP anterior hasta una hora. Con `sinCache` se
 * pregunta a los servidores DNS del propio dominio, como hará Let's Encrypt, y
 * el botón espera un minuto entre dos comprobaciones del mismo dominio.
 *
 * El DNS es el de `dnsfake.ts`: `autoritativo` es lo que publican los
 * servidores del dominio y `a` lo que tiene la caché.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { closeDb, initDb, setSetting } from '../src/db';
import { olvidarConsultasDirectas } from '../src/domains';
import { ESPERA_SIN_CACHE_MS } from '../src/routes/domains';
import { dnsConfirmado, leerDns } from '../src/vigiladominios';
import { dnsFalso, reiniciarDns } from './dnsfake';

// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const IP = '203.0.113.10';
const IP_ANTERIOR = '198.51.100.81';

let app: FastifyInstance;
let cookie = '';

async function comprobar(domain: string, sinCache?: boolean) {
  const r = await app.inject({
    method: 'POST',
    url: '/api/domains/check',
    headers: { cookie, ...SAME_ORIGIN, 'content-type': 'application/json' },
    payload: JSON.stringify(sinCache === undefined ? { domain } : { domain, sinCache }),
  });
  return { status: r.statusCode, json: r.json() as Json, retryAfter: r.headers['retry-after'] };
}

/** Un dominio cuyo registro se acaba de cambiar: la caché aún da la IP anterior. */
function recienCambiado(domain: string, zona: string): void {
  dnsFalso.ns.set(zona, ['ns1.proveedor.example', 'ns2.proveedor.example']);
  dnsFalso.a.set('ns1.proveedor.example', ['192.0.2.53']);
  dnsFalso.a.set('ns2.proveedor.example', ['192.0.2.54']);
  dnsFalso.a.set(domain, [IP_ANTERIOR]);
  dnsFalso.autoritativo.a.set(domain, [IP]);
}

beforeAll(async () => {
  initDb();
  app = buildApp();
  await app.ready();
  const setup = await app.inject({
    method: 'POST',
    url: '/api/auth/setup',
    payload: { email: 'admin@example.com', password: 'contraseña1' },
    headers: SAME_ORIGIN,
  });
  expect(setup.statusCode, setup.body).toBe(200);
  cookie = String(setup.headers['set-cookie']).split(';')[0];
  setSetting('serverIp', IP);
});

afterAll(async () => {
  await app.close();
  closeDb();
});

beforeEach(() => {
  reiniciarDns();
  olvidarConsultasDirectas();
});

// Solo el reloj: `vi.restoreAllMocks()` quitaría también el DNS falso de `dnsfake.ts`.
let reloj: { mockRestore: () => void } | null = null;
function fijarHora(ms: number): void {
  reloj?.mockRestore();
  reloj = vi.spyOn(Date, 'now').mockReturnValue(ms);
}

afterEach(() => {
  reloj?.mockRestore();
  reloj = null;
});

describe('comprobación sin caché', () => {
  it('pregunta a los servidores DNS del dominio y ve el registro nuevo que la caché aún no tiene', async () => {
    recienCambiado('calvos.example', 'calvos.example');

    const conCache = await comprobar('calvos.example');
    expect(conCache.json.check).toMatchObject({ status: 'wrong_ip', resolvedIps: [IP_ANTERIOR] });
    expect(conCache.json.check.sinCache).toBeUndefined();

    const sinCache = await comprobar('calvos.example', true);
    expect(sinCache.status).toBe(200);
    expect(sinCache.json.check).toMatchObject({ status: 'ok', resolvedIps: [IP], sinCache: true });
    // A los servidores del dominio, no al resolutor del sistema.
    expect(dnsFalso.servidores.at(-1)).toEqual(['192.0.2.53', '192.0.2.54']);
  });

  it('nunca pregunta a la red del servidor, aunque los NS del dominio lleven a ella', async () => {
    recienCambiado('dentro.example', 'dentro.example');
    dnsFalso.a.set('ns1.proveedor.example', ['10.0.0.5', '127.0.0.1', '169.254.169.254', '100.64.0.1']);
    await comprobar('dentro.example', true);
    expect(dnsFalso.servidores.at(-1)).toEqual(['192.0.2.54']);
  });

  it('sirve con el proveedor que sea: los servidores salen de los NS de la zona', async () => {
    dnsFalso.ns.set('tienda.example', ['ana.ns.cloudflare.com']);
    dnsFalso.a.set('ana.ns.cloudflare.com', ['172.64.32.1']);
    dnsFalso.a.set('www.tienda.example', [IP_ANTERIOR]);
    dnsFalso.autoritativo.a.set('www.tienda.example', [IP]);

    const r = await comprobar('www.tienda.example', true);
    expect(r.json.check).toMatchObject({ status: 'ok', sinCache: true });
    expect(dnsFalso.servidores.at(-1)).toEqual(['172.64.32.1']);
  });

  it('sigue un CNAME que sale de la zona (el del hosting anterior) hasta su A', async () => {
    dnsFalso.ns.set('club.example', ['ns1.registrador.example']);
    dnsFalso.a.set('ns1.registrador.example', ['192.0.2.60']);
    dnsFalso.autoritativo.cname.set('www.club.example', ['app.hosting.example.']);
    dnsFalso.ns.set('hosting.example', ['ns.hosting.example']);
    dnsFalso.a.set('ns.hosting.example', ['192.0.2.70']);
    dnsFalso.autoritativo.a.set('app.hosting.example', [IP_ANTERIOR]);

    const r = await comprobar('www.club.example', true);
    expect(r.json.check).toMatchObject({ status: 'wrong_ip', resolvedIps: [IP_ANTERIOR], sinCache: true });
    // A y después AAAA: cada uno pregunta primero a la zona del nombre y luego a la del destino.
    expect(dnsFalso.servidores.map((s) => s[0])).toEqual(['192.0.2.60', '192.0.2.70', '192.0.2.60', '192.0.2.70']);
  });

  it('el AAAA también sale de los servidores del dominio: uno borrado ya no molesta', async () => {
    recienCambiado('web.example', 'web.example');
    dnsFalso.aaaa.set('web.example', ['2001:db8::99']); // en la caché
    dnsFalso.autoritativo.aaaa.set('web.example', []); // ya borrado: «sin datos»

    expect((await comprobar('web.example')).json.check.status).toBe('wrong_ip');
    const r = await comprobar('web.example', true);
    expect(r.json.check).toMatchObject({ status: 'ok', resolvedIpv6: [], sinCache: true });
  });

  it('si no se puede preguntar a los servidores del dominio, comprueba como siempre', async () => {
    // Sin NS conocidos para la zona.
    dnsFalso.a.set('raro.example', [IP]);
    const r = await comprobar('raro.example', true);
    expect(r.status).toBe(200);
    expect(r.json.check.status).toBe('ok');
    expect(r.json.check.sinCache).toBeUndefined();
  });

  it('las comprobaciones automáticas siguen lo que dijeron los servidores del dominio y no vuelven a la caché', async () => {
    recienCambiado('fijo.example', 'fijo.example');
    expect((await comprobar('fijo.example', true)).json.check.status).toBe('ok');

    // La fila del panel repite la comprobación normal: no debe volver a la IP anterior.
    const despues = await comprobar('fijo.example');
    expect(despues.json.check).toMatchObject({ status: 'ok', resolvedIps: [IP], sinCache: true });

    // Pasada media hora se vuelve a mirar el resolutor (la caché ya habrá caducado).
    const ahora = Date.now();
    fijarHora(ahora + 31 * 60_000);
    expect((await comprobar('fijo.example')).json.check.status).toBe('wrong_ip');
  });
});

describe('espera de un minuto entre comprobaciones sin caché', () => {
  it('la segunda del mismo dominio antes del minuto se rechaza con Retry-After', async () => {
    recienCambiado('espera.example', 'espera.example');
    const ahora = Date.now();
    fijarHora(ahora);

    expect((await comprobar('espera.example', true)).status).toBe(200);
    const consultas = dnsFalso.servidores.length;

    fijarHora(ahora + 20_000);
    const r = await comprobar('espera.example', true);
    expect(r.status).toBe(429);
    expect(r.retryAfter).toBe('40');
    expect(r.json).toMatchObject({ code: 'espera_sin_cache', retryAfter: 40 });
    expect(r.json.error).toMatch(/40 s/);
    // Rechazada antes de preguntar a nadie.
    expect(dnsFalso.servidores.length).toBe(consultas);

    // La comprobación normal no espera.
    expect((await comprobar('espera.example')).status).toBe(200);

    fijarHora(ahora + ESPERA_SIN_CACHE_MS);
    expect((await comprobar('espera.example', true)).status).toBe(200);
  });

  it('la espera es por dominio', async () => {
    recienCambiado('uno.example', 'uno.example');
    recienCambiado('dos.example', 'dos.example');
    expect((await comprobar('uno.example', true)).status).toBe(200);
    expect((await comprobar('dos.example', true)).status).toBe(200);
    expect((await comprobar('uno.example', true)).status).toBe(429);
  });
});

describe('la vigilancia de dominios confirma sin caché antes de avisar', () => {
  it('no da por malo un dominio que sí apunta aquí, aunque la caché guarde la zona del proveedor anterior', async () => {
    // Lo que pasó con nbmio.es (27-12-2026): esa zona daba otra dirección y no tenía «www».
    recienCambiado('nbmio.example', 'nbmio.example');
    dnsFalso.autoritativo.a.set('www.nbmio.example', [IP]);
    expect(leerDns(await dnsConfirmado('nbmio.example')).estado).toBe('ok');
    expect(leerDns(await dnsConfirmado('www.nbmio.example')).estado).toBe('ok');
  });

  it('uno que de verdad apunta a otro sitio, o que se ha quedado sin registro, sigue avisando', async () => {
    recienCambiado('mudado.example', 'mudado.example');
    dnsFalso.autoritativo.a.set('mudado.example', [IP_ANTERIOR]);
    expect(leerDns(await dnsConfirmado('mudado.example'))).toMatchObject({ estado: 'mal', detalle: `El dominio apunta a ${IP_ANTERIOR} en lugar de ${IP}.` });
    expect(leerDns(await dnsConfirmado('www.mudado.example'))).toMatchObject({ estado: 'mal', detalle: 'El dominio aún no tiene un registro DNS.' });
  });

  it('uno que está bien no gasta la segunda consulta', async () => {
    dnsFalso.a.set('bien.example', [IP]);
    expect(leerDns(await dnsConfirmado('bien.example')).estado).toBe('ok');
    expect(dnsFalso.servidores).toEqual([]);
  });
});
