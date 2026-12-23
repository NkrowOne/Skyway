/**
 * El DNS de un traslado por piezas (`dnsservidor.ts`, con la orden
 * `tools/mudanza.ts dns` y `deshacer`), sobre el doble de Cloudflare. El caso
 * calca lo que hay en producción: el correo con su A y su AAAA, CNAME de los
 * clientes hacia él, un comodín que comparten varias webs, otro propio de una y
 * nombres cuya zona no es nuestra.
 */
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLOUDFLARE_SETTING } from '../src/cloudflareconfig';
import { closeDb, createProject, createService, getSetting, initDb, listAudit, setSetting } from '../src/db';
import { carpetaDns, copiarZonasDeHoy } from '../src/dnsservidor';
import { MAILWAY_SETTING } from '../src/mailway';
import { resetMailwayTraefikState } from '../src/mailwaytraefik';
import { ejecutarMudanza } from '../src/tools/mudanza';
import type { GitConfig } from '../src/types';
import { CF_HOST, type CfZonaFalsa, cf, cloudflareFetch, registro, reiniciarCloudflare, zona } from './cloudflarefake';

const TOKEN = 'TokenDeCloudflareDeLaMudanza_0123456789';
const ANTES = '198.51.100.7';
const NUEVA = '203.0.113.20';
const ANTES6 = '2001:db8::7';
const NUEVA6 = '2001:db8::20';

async function mudanza(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await ejecutarMudanza(argv, { out: (l) => out.push(l), err: (l) => err.push(l), leerEntrada: async () => "", aPantalla: false });
  return { code, err, res: out.length ? JSON.parse(out[0]) : null };
}

const git = (...domains: string[]): GitConfig => ({ repoUrl: 'https://github.com/acme/web', branch: 'main', port: 3000, domains, webhookSecret: 'w' });
const foto = () => cf.records.map(({ type, name, content, proxied, ttl, comment }) => ({ type, name, content, proxied, ttl, comment }));
const destinos = (nombre: string) => cf.records.filter((r) => r.name === nombre).map((r) => `${r.type} ${r.content}`).sort();
const lineas = (res: { cambios: { accion: string; tipo: string; nombre: string; despues: string | null }[] }) =>
  res.cambios.map((c) => `${c.accion} ${c.tipo} ${c.nombre} → ${c.despues}`);

beforeAll(() => {
  initDb();
  vi.stubGlobal('fetch', (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host !== CF_HOST) throw new TypeError('fetch failed');
    return cloudflareFetch(url, init);
  });
  const web = createProject('Tienda', 'tienda', null);
  createService(web.id, 'web', 'web', 'git', git('tienda.es', 'www.tienda.es', 'tienda.sky.casa.com', 'tienda.ajena.gg'));
  const otra = createProject('Otra', 'otra', null);
  createService(otra.id, 'web', 'web', 'git', git('otra.sky.casa.com', 'blog.casa.com'));
  createProject('Vacio', 'vacio', null);
  const correo = createProject('Mailway', 'mailway', null);
  const panel = createService(correo.id, 'panel', 'panel', 'git', git('correo.casa.com'));
  setSetting(MAILWAY_SETTING.serviceId, panel.id);
  setSetting(MAILWAY_SETTING.hosts, JSON.stringify(['mail.casa.com', 'webmail.casa.com']));
  setSetting(MAILWAY_SETTING.whitelabelHosts, JSON.stringify(['webmail.tienda.es']));
  setSetting('serverIp', ANTES);
  setSetting('serverIpv6', ANTES6);
  setSetting(CLOUDFLARE_SETTING.token, TOKEN);
});

afterAll(() => {
  vi.unstubAllGlobals();
  closeDb();
});

let casa: CfZonaFalsa;
let tienda: CfZonaFalsa;

beforeEach(() => {
  reiniciarCloudflare();
  cf.admiteDestino = true;
  casa = zona('casa.com');
  tienda = zona('tienda.es');
  cf.tokens.set(TOKEN, { kind: 'user', accountId: 'cuenta1', zoneIds: [casa.id, tienda.id], status: 'active' });
  registro(casa, { type: 'A', name: 'mail.casa.com', content: ANTES, comment: 'Mailway' });
  registro(casa, { type: 'AAAA', name: 'mail.casa.com', content: '2001:0db8:0:0::7' });
  registro(casa, { type: 'A', name: 'webmail.casa.com', content: ANTES });
  registro(casa, { type: 'A', name: 'correo.casa.com', content: ANTES, proxied: true });
  registro(casa, { type: 'A', name: '*.sky.casa.com', content: ANTES, proxied: true });
  registro(casa, { type: 'A', name: 'blog.casa.com', content: ANTES });
  registro(casa, { type: 'A', name: 'fuera.casa.com', content: '192.0.2.50' });
  registro(casa, { type: 'MX', name: 'casa.com', content: 'mail.casa.com' });
  registro(tienda, { type: 'A', name: 'tienda.es', content: ANTES, proxied: true, comment: 'Skyway' });
  registro(tienda, { type: 'AAAA', name: 'tienda.es', content: ANTES6, proxied: true });
  registro(tienda, { type: 'CNAME', name: 'www.tienda.es', content: 'tienda.es' });
  registro(tienda, { type: 'CNAME', name: 'webmail.tienda.es', content: 'mail.casa.com' });
});

describe('solo la pieza que se traslada', () => {
  it('el correo: sus registros A y AAAA; los CNAME de los clientes lo siguen y las webs no se tocan', async () => {
    const antes = foto();
    const sim = await mudanza('dns', '--pieza', 'correo', '--ip-nueva', NUEVA, '--ipv6-nueva', NUEVA6);
    expect(sim.code, sim.err.join('\n')).toBe(0);
    expect(sim.res).toMatchObject({ ok: true, aplicado: false, cambio: null, aMano: [], avisos: [] });
    expect(lineas(sim.res)).toEqual([
      `cambiar A correo.casa.com → ${NUEVA}`,
      `cambiar A mail.casa.com → ${NUEVA}`,
      `cambiar AAAA mail.casa.com → ${NUEVA6}`,
      `cambiar A webmail.casa.com → ${NUEVA}`,
    ]);
    expect(foto()).toEqual(antes);

    const r = await mudanza('dns', '--pieza', 'correo', '--ip-nueva', NUEVA, '--ipv6-nueva', NUEVA6, '--aplicar', 'si');
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(destinos('mail.casa.com')).toEqual([`A ${NUEVA}`, `AAAA ${NUEVA6}`]);
    expect(destinos('tienda.es')).toEqual([`A ${ANTES}`, `AAAA ${ANTES6}`]);
    expect(destinos('*.sky.casa.com')).toEqual([`A ${ANTES}`]);
    // Es el servidor de origen: su propia dirección no cambia.
    expect(getSetting('serverIp')).toBe(ANTES);
    expect(listAudit({ action: 'server_dns_moved' })[0].detail).toBe(`correo · ${ANTES} → ${NUEVA} · 4 registro(s) cambiado(s) · ${r.res.cambio}`);

    // Vuelta atrás: todo como estaba, y repetirla no hace nada más.
    expect((await mudanza('deshacer', '--cambio', r.res.cambio)).code).toBe(0);
    expect(foto()).toEqual(antes.map((x) => (x.type === 'AAAA' && x.name === 'mail.casa.com' ? { ...x, content: '2001:0db8:0:0::7' } : x)));
    cf.calls = [];
    expect((await mudanza('deshacer', '--cambio', r.res.cambio)).code).toBe(0);
    expect(cf.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('una web bajo un comodín compartido recibe su registro; lo que no se puede cambiar se dice', async () => {
    const antes = foto();
    const r = await mudanza('dns', '--pieza', 'proyecto:tienda', '--ip-nueva', NUEVA, '--ipv6-nueva', 'ninguna', '--aplicar', 'si');
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(lineas(r.res)).toEqual([
      `crear A tienda.sky.casa.com → ${NUEVA}`,
      `cambiar A tienda.es → ${NUEVA}`,
      'eliminar AAAA tienda.es → null',
    ]);
    expect(r.res.aMano).toEqual([{ nombre: 'tienda.ajena.gg', motivo: 'Su zona no está en la cuenta de Cloudflare conectada.' }]);
    expect(destinos('tienda.es')).toEqual([`A ${NUEVA}`]);
    expect(cf.records.find((x) => x.name === 'tienda.sky.casa.com')).toMatchObject({ content: NUEVA, proxied: true });
    // La otra web del comodín sigue donde estaba.
    expect(destinos('*.sky.casa.com')).toEqual([`A ${ANTES}`]);
    expect(destinos('otra.sky.casa.com')).toEqual([]);

    expect((await mudanza('deshacer', '--cambio', r.res.cambio)).code).toBe(0);
    const ordenada = (f: ReturnType<typeof foto>) => f.map((x) => JSON.stringify(x)).sort();
    expect(ordenada(foto())).toEqual(ordenada(antes));
  });

  it('todo menos el correo: un nombre del correo bajo un comodín que se va conserva su dirección', async () => {
    setSetting(MAILWAY_SETTING.whitelabelHosts, JSON.stringify(['webmail.tienda.es', 'buzon.sky.casa.com']));
    resetMailwayTraefikState();
    try {
      const r = await mudanza('dns', '--pieza', 'skyway', '--ip-nueva', NUEVA, '--ipv6-nueva', NUEVA6, '--aplicar', 'si');
      expect(r.code, r.err.join('\n')).toBe(0);
      expect(lineas(r.res)).toEqual([
        `cambiar A *.sky.casa.com → ${NUEVA}`,
        `cambiar A blog.casa.com → ${NUEVA}`,
        `crear A buzon.sky.casa.com → ${ANTES}`,
        `cambiar A tienda.es → ${NUEVA}`,
        `cambiar AAAA tienda.es → ${NUEVA6}`,
      ]);
      expect(destinos('mail.casa.com')).toEqual(['A 198.51.100.7', 'AAAA 2001:0db8:0:0::7']);
      expect(destinos('buzon.sky.casa.com')).toEqual([`A ${ANTES}`]);
    } finally {
      setSetting(MAILWAY_SETTING.whitelabelHosts, JSON.stringify(['webmail.tienda.es']));
      resetMailwayTraefikState();
    }
  });

  it('avisa de lo que se quedaría a medias: un AAAA sin IPv6 nueva, un CNAME ajeno y un nombre que ya está en otro sitio', async () => {
    registro(casa, { type: 'CNAME', name: 'otra.sky.casa.com', content: 'mail.casa.com' });
    cf.records.find((r) => r.name === 'blog.casa.com')!.content = '192.0.2.99';
    const otra = await mudanza('dns', '--pieza', 'proyecto:otra', '--ip-nueva', NUEVA);
    expect(otra.res.cambios).toEqual([]);
    expect(otra.res.aMano).toEqual([
      { nombre: 'blog.casa.com', motivo: 'Su registro A apunta a 192.0.2.99, que no es el servidor anterior.' },
      { nombre: 'otra.sky.casa.com', motivo: 'Es un CNAME a mail.casa.com, que no forma parte de este traslado.' },
    ]);
    const correo = await mudanza('dns', '--pieza', 'correo', '--ip-nueva', NUEVA);
    expect(correo.res.avisos).toEqual([expect.stringMatching(/^Estos nombres conservan una dirección IPv6 del servidor anterior: mail\.casa\.com\./)]);
  });

  it('un nombre intermedio que existe tapa el comodín', async () => {
    registro(casa, { type: 'TXT', name: '_acme.otra.sky.casa.com', content: 'x' });
    const r = await mudanza('dns', '--pieza', 'proyecto:otra', '--ip-nueva', NUEVA);
    expect(lineas(r.res)).toEqual([`cambiar A blog.casa.com → ${NUEVA}`]);
    expect(r.res.aMano).toEqual([{ nombre: 'otra.sky.casa.com', motivo: 'No tiene ningún registro en Cloudflare.' }]);
  });
});

describe('fallos y vuelta atrás', () => {
  it('un registro rechazado no impide los demás; al deshacer, lo que nadie ha tocado vuelve y lo ajeno se respeta', async () => {
    cf.rechazados.add(cf.records.find((r) => r.name === 'webmail.casa.com')!.id);
    const r = await mudanza('dns', '--pieza', 'correo', '--ip-nueva', NUEVA, '--ipv6-nueva', NUEVA6, '--aplicar', 'si');
    expect(r.code).toBe(1);
    expect(r.err).toEqual(['No se ha podido cambiar el registro A de webmail.casa.com (zona casa.com): Cloudflare ha rechazado el registro DNS (DNS Validation Error).']);
    cf.rechazados.clear();
    cf.records.find((x) => x.name === 'correo.casa.com')!.content = '192.0.2.77';
    const v = await mudanza('deshacer', '--cambio', r.res.cambio);
    expect(v.code).toBe(1);
    expect(v.err).toEqual([`correo.casa.com (A) no se ha devuelto a ${ANTES}: Alguien lo ha cambiado después (ahora apunta a 192.0.2.77).`]);
    expect(destinos('mail.casa.com')).toEqual([`A ${ANTES}`, 'AAAA 2001:0db8:0:0::7']);
    expect(destinos('webmail.casa.com')).toEqual([`A ${ANTES}`]);
    expect(destinos('correo.casa.com')).toEqual(['A 192.0.2.77']);
  });

  it('si la conexión se corta tras crear un registro, deshacer lo encuentra y lo elimina', async () => {
    cf.cortarTrasCrear = true;
    const r = await mudanza('dns', '--pieza', 'proyecto:tienda', '--ip-nueva', NUEVA, '--ipv6-nueva', NUEVA6, '--aplicar', 'si');
    expect(r.code).toBe(1);
    expect(destinos('tienda.sky.casa.com')).toEqual([`A ${NUEVA}`]);
    // Sin conexión, el resto ni se intenta.
    expect(destinos('tienda.es')).toEqual([`A ${ANTES}`, `AAAA ${ANTES6}`]);
    expect((await mudanza('deshacer', '--cambio', r.res.cambio)).code).toBe(0);
    expect(destinos('tienda.sky.casa.com')).toEqual([]);
  });

  it('con una zona sin leer no aplica medio traslado', async () => {
    cf.sinPermisoDns.add(tienda.id);
    const antes = foto();
    const r = await mudanza('dns', '--pieza', 'correo', '--ip-nueva', NUEVA, '--aplicar', 'si');
    expect(r.code).toBe(1);
    expect(r.res.aplicado).toBe(false);
    expect(r.err[0]).toMatch(/^No se han podido leer los registros de la zona tienda\.es/);
    expect(foto()).toEqual(antes);
  });

  it('argumentos no válidos y pieza inexistente', async () => {
    const casos: [string[], RegExp][] = [
      [[], /^Uso:/],
      [['dns', '--ip-nueva', NUEVA], /Indica qué se traslada con --pieza\./],
      [['dns', '--pieza', 'web', '--ip-nueva', NUEVA], /--pieza admite/],
      [['dns', '--pieza', 'proyecto:nada', '--ip-nueva', NUEVA], /No existe ningún proyecto con el identificador «nada»/],
      [['dns', '--pieza', 'correo'], /Indica la IP nueva/],
      [['dns', '--pieza', 'correo', '--ip-nueva', ANTES], /La IP nueva es la misma/],
      [['deshacer'], /Indica la referencia/],
      [['deshacer', '--cambio', '../../skyway'], /No hay ningún cambio de DNS con esa referencia/],
    ];
    for (const [argv, motivo] of casos) {
      const r = await mudanza(...argv);
      expect(r.code, argv.join(' ')).toBe(1);
      expect(r.err.join('\n'), argv.join(' ')).toMatch(motivo);
    }
    expect((await mudanza('nombres', '--pieza', 'proyecto:vacio')).res).toEqual({ pieza: 'proyecto:vacio', nombres: [] });
    expect((await mudanza('nombres', '--pieza', 'correo')).res.nombres).toEqual(['correo.casa.com', 'mail.casa.com', 'webmail.casa.com', 'webmail.tienda.es']);
  });
});

describe('copia diaria de las zonas', () => {
  it('una carpeta al día con cada zona, sin repetirla, y solo se conservan las últimas', async () => {
    const carpeta = path.join(carpetaDns(), 'zonas');
    for (let d = 1; d <= 14; d++) expect(await copiarZonasDeHoy(`2026-11-${String(d).padStart(2, '0')}`)).toBe(2);
    cf.calls = [];
    expect(await copiarZonasDeHoy('2026-11-14')).toBeNull();
    expect(cf.calls).toEqual([]);
    // Una zona sin permiso no impide guardar las demás.
    cf.sinPermisoDns.add(tienda.id);
    expect(await copiarZonasDeHoy('2026-11-15')).toBe(1);
    const dias = fs.readdirSync(carpeta).sort();
    expect([dias.length, dias[0], dias.at(-1)]).toEqual([14, '2026-11-02', '2026-11-15']);
    expect(fs.readFileSync(path.join(carpeta, '2026-11-14', 'casa.com.txt'), 'utf8')).toContain(`mail.casa.com.\t1\tIN\tA\t${ANTES}`);
    // Sin conexión no queda una copia a medias que pase por la del día.
    cf.tokens.clear();
    await expect(copiarZonasDeHoy('2026-11-16')).rejects.toThrow();
    expect(fs.existsSync(path.join(carpeta, '2026-11-16'))).toBe(false);
  });
});
