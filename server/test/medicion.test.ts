/**
 * Analítica completa (docs/ANALITICA.md): el medidor por HTTP, con sus ficheros
 * de verdad. Son las condiciones de Ciberseguridad y de Legal, una a una.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { crearServidor, ipDe, purgar, WebsActivas } from '../src/medidor';
import { Almacen, abrirAlmacen, anotarWeb, borrarPruebasDeCuenta, borrarVisitasDeWeb, cerrarAlmacen, cuentasConPruebas, recuentoDeCuenta, websConVisitas } from '../src/medicion/almacen';
import { datosDeVisitante, detalle, resumen, visitas, visitasCsv } from '../src/medicion/consultas';
import { escribirCompartido, leerCompartido } from '../src/medicion/fichero';
import { SIN_ZONAS, localizador, reducir } from '../src/medicion/geo';
import { equipoDe } from '../src/medicion/navegador';
import { PruebaCookies, huellaDe } from '../src/medicion/prueba';
import { Recogida, WebMedida } from '../src/medicion/recogida';
import { HORAS, PLAZOS_MEDICION, TOPES } from '../src/medicion/topes';

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1';
const WEB: WebMedida = { id: 'svc_1', cuenta: 'wsp_1', hosts: ['nubimio.test', 'www.nubimio.test'], rutas: ['/', '/servicios', '/gracias'] };
const AJENA: WebMedida = { id: 'svc_2', cuenta: 'wsp_2', hosts: ['ajena.test'], rutas: [] };
/** Solo guarda la prueba del permiso de cookies. */
const CON_MAPA: WebMedida = { id: 'svc_3', cuenta: 'wsp_3', hosts: ['mapa.test'], rutas: [], prueba: true, soloPrueba: true };
const SECRETO = 'aB3dE5gH7jK9mN1pQ2rS';
const MEDICION = path.resolve(__dirname, '../medicion');

let dir = '';
let a: Almacen;
let recogida: Recogida;
let prueba: PruebaCookies;
let servidor: http.Server;
let puerto = 0;
const topes = { ...TOPES };

beforeAll(async () => {
  servidor = crearServidor({
    get recogida() { return recogida; },
    get prueba() { return prueba; },
    webDe: (h) => [WEB, AJENA, CON_MAPA].find((w) => w.hosts.includes(h)),
    esProxy: (ip) => ip === '127.0.0.1',
    programa: fs.readFileSync(path.join(MEDICION, 'medir.js')),
  });
  await new Promise<void>((ok) => servidor.listen(0, '127.0.0.1', ok));
  puerto = (servidor.address() as AddressInfo).port;
});
afterAll(() => void servidor.close());
beforeEach(() => {
  Object.assign(TOPES, topes);
  if (a) cerrarAlmacen(a);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'medicion-'));
  a = abrirAlmacen(dir);
  recogida = new Recogida(a, (ip) => (ip === '80.0.0.1' ? { pais: 'ES', provincia: 'SE' } : SIN_ZONAS(ip)));
  prueba = new PruebaCookies(a, () => recogida.lleno);
});
afterAll(() => {
  cerrarAlmacen(a);
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Contestacion { status: number; cookie: string | undefined; texto: string; cabeceras: http.IncomingHttpHeaders }

function pedir(metodo: string, ruta: string, cuerpo?: string, cabeceras: Record<string, string | undefined> = {}): Promise<Contestacion> {
  const host = cabeceras.Host ?? 'nubimio.test';
  const todas: Record<string, string | undefined> = {
    Host: host, Origin: `https://${host}`, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', 'User-Agent': CHROME,
    'X-Forwarded-For': '80.0.0.1', ...cabeceras,
  };
  return new Promise((ok, mal) => {
    const r = http.request({ host: '127.0.0.1', port: puerto, method: metodo, path: ruta, agent: false, headers: Object.fromEntries(Object.entries(todas).filter(([, v]) => v !== undefined)) as http.OutgoingHttpHeaders }, (res) => {
      let texto = '';
      res.on('data', (d) => (texto += d));
      res.on('end', () => ok({ status: res.statusCode!, cookie: res.headers['set-cookie']?.[0], texto, cabeceras: res.headers }));
    });
    r.on('error', mal);
    r.end(cuerpo);
  });
}
const enviar = (m: unknown, cabeceras: Record<string, string | undefined> = {}) => pedir('POST', '/.nubimio/m', typeof m === 'string' ? m : JSON.stringify(m), cabeceras);
const numeroDe = (r: Contestacion) => /^nubimio_visitante=([0-9a-f]{32});/.exec(r.cookie ?? '')?.[1] ?? '';
const con = (numero: string, mas: Record<string, string | undefined> = {}) => ({ Cookie: `sesion=de-la-web; nubimio_visitante=${numero}`, ...mas });
let sig = 0;
const id = () => (sig += 1).toString(16).padStart(18, '0');
const pagina = (r: string, mas: object = {}) => ({ t: 'p', i: id(), r, o: '', c: {}, w: 1200, l: 'es-ES', ...mas });
const cuenta = (tabla: string, db: 'medicion' | 'recorridos' = 'recorridos') => (a[db].prepare(`SELECT COUNT(*) AS n FROM ${tabla}`).get() as { n: number }).n;
const totales = (web = WEB.id) => a.medicion.prepare('SELECT * FROM totales_dia WHERE web = ?').get(web) as Record<string, number> | undefined;
const aceptar = async (cab: Record<string, string | undefined> = {}) => numeroDe(await enviar({ t: 'si', v: '1' }, cab));

describe('el permiso', () => {
  it('sin permiso, con un número inventado, retirado, caducado o de otra web no se guarda nada', async () => {
    const p = pagina('/');
    expect((await enviar(p)).status).toBe(204);
    await enviar(p, con('f'.repeat(32)));
    await enviar(p, con("' OR 1=1 --"));
    const retirado = await aceptar();
    await enviar({ t: 'no' }, con(retirado));
    await enviar(p, con(retirado));
    const viejo = await aceptar();
    a.medicion.prepare('UPDATE permisos SET at = at - ? WHERE numero = ?').run(PLAZOS_MEDICION.permisoMs + 1, viejo);
    await enviar(p, con(viejo));
    const deOtra = await aceptar({ Host: 'ajena.test' });
    await enviar(p, con(deOtra));
    recogida.guardar();
    expect([cuenta('visitas'), cuenta('pasos')]).toEqual([0, 0]);
    // Ni se acepta el número de otra web al preguntar por él.
    expect((await enviar({ t: 'numero' }, con(deOtra))).texto).toBe('{"n":null}');
  });

  it('al aceptar crea la cookie y la prueba, sin IP; volver a aceptar no la alarga', async () => {
    const r = await enviar({ t: 'si', v: '1' });
    expect(r.status).toBe(204);
    expect(r.texto).toBe('');
    const n = numeroDe(r);
    expect(r.cookie).toBe(`nubimio_visitante=${n}; Path=/.nubimio/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict`);
    expect(a.medicion.prepare('SELECT * FROM permisos').all()).toEqual([{ numero: n, web: 'svc_1', cuenta: 'wsp_1', version: '1', at: expect.any(Number), retirado_at: null, dominio: null }]);
    expect((await enviar({ t: 'si', v: '1' }, con(n))).cookie).toBeUndefined();
    // Otra versión del aviso es otro permiso, con otro número.
    expect(numeroDe(await enviar({ t: 'si', v: '2' }, con(n)))).not.toBe(n);
    expect((await enviar({ t: 'numero' }, con(n))).texto).toBe(`{"n":"${n}"}`);
    expect(totales()).toMatchObject({ aceptados: 2, rechazados: 0 });
  });

  it('retirarlo borra la cookie y los recorridos en el momento, también lo que esperaba en memoria, y deja la prueba', async () => {
    const n = await aceptar();
    const otro = await aceptar();
    await enviar(pagina('/'), con(n));
    await enviar(pagina('/'), con(otro));
    recogida.guardar();
    await enviar(pagina('/servicios'), con(n));
    const r = await enviar({ t: 'no' }, con(n));
    expect(r.cookie).toMatch(/^nubimio_visitante=; Path=\/\.nubimio\/; Max-Age=0;/);
    recogida.guardar();
    expect(a.recorridos.prepare('SELECT DISTINCT numero FROM visitas').all()).toEqual([{ numero: otro }]);
    expect(cuenta('pasos')).toBe(1);
    expect(a.medicion.prepare('SELECT retirado_at FROM permisos WHERE numero = ?').get(n)).toEqual({ retirado_at: expect.any(Number) });
    expect(totales()).toMatchObject({ aceptados: 2, retirados: 1, rechazados: 0 });
  });

  it('si el panel lo retira mientras un envío espera en memoria, ese envío no se guarda', async () => {
    const n = await aceptar();
    await enviar(pagina('/'), con(n));
    a.medicion.prepare('UPDATE permisos SET retirado_at = ? WHERE numero = ?').run(Date.now(), n);
    recogida.guardar();
    expect([cuenta('visitas'), cuenta('pasos'), totales()!.visitas]).toEqual([0, 0, 0]);
  });

  it('un rechazo suma uno, sin número ni cookie', async () => {
    const r = await enviar({ t: 'no' });
    expect([r.status, r.cookie]).toEqual([204, undefined]);
    expect(totales()).toMatchObject({ rechazados: 1, aceptados: 0 });
    expect(cuenta('permisos', 'medicion')).toBe(0);
  });
});

it('un fichero anterior recibe la columna del dominio, que pone Skyway una vez', async () => {
  const n = await aceptar();
  a.medicion.exec('DROP INDEX idx_permisos_sin_dominio; ALTER TABLE permisos DROP COLUMN dominio');
  cerrarAlmacen(a);
  a = abrirAlmacen(dir);
  anotarWeb(a, WEB.id, 'nubimio.test', null);
  anotarWeb(a, WEB.id, 'otro.test', null);
  expect(a.medicion.prepare('SELECT numero, dominio, retirado_at FROM permisos').all()).toEqual([{ numero: n, dominio: 'nubimio.test', retirado_at: null }]);
});

describe('una copia restaurada', () => {
  const vigentes = () => (a.medicion.prepare('SELECT COUNT(*) AS n FROM permisos WHERE retirado_at IS NULL').get() as { n: number }).n;
  const reabrir = (antes?: () => void) => {
    cerrarAlmacen(a);
    antes?.();
    a = abrirAlmacen(dir);
    recogida = new Recogida(a, SIN_ZONAS);
  };

  it('no devuelve la vigencia a ningún permiso; un reinicio normal los conserva', async () => {
    const n = await aceptar();
    await enviar(pagina('/'), con(n));
    recogida.guardar();
    reabrir();
    expect([vigentes(), cuenta('visitas')]).toEqual([1, 1]);

    // Como en las copias: `medicion.db` va, `recorridos.db` no.
    const copia = path.join(dir, 'copia.db');
    a.medicion.prepare('VACUUM INTO ?').run(copia);
    await enviar({ t: 'no' }, con(n));
    reabrir(() => {
      for (const f of fs.readdirSync(dir)) if (/^(medicion|recorridos)\.db/.test(f)) fs.rmSync(path.join(dir, f));
      fs.renameSync(copia, path.join(dir, 'medicion.db'));
    });
    expect([cuenta('permisos', 'medicion'), vigentes()]).toEqual([1, 0]);
    expect((await enviar({ t: 'numero' }, con(n))).texto).toBe('{"n":null}');
    // Los que se dan después valen, también tras reiniciar.
    expect(await aceptar()).not.toBe('');
    reabrir();
    expect(vigentes()).toBe(1);
  });
});

describe('qué se admite', () => {
  it('solo las dos rutas, cada una con su método, y solo en una web que mide', async () => {
    for (const [metodo, ruta, host] of [
      ['GET', '/.nubimio/m', 'nubimio.test'], ['POST', '/.nubimio/medir.js', 'nubimio.test'], ['GET', '/.nubimio/', 'nubimio.test'],
      ['GET', '/.nubimio/medir.js/x', 'nubimio.test'], ['GET', '/api/health', 'nubimio.test'], ['POST', '/.nubimio/m', 'otra.test'], ['GET', '/.nubimio/medir.js', 'otra.test'],
    ]) expect((await pedir(metodo, ruta, undefined, { Host: host })).status, `${metodo} ${host}${ruta}`).toBe(404);
    const r = await pedir('GET', '/.nubimio/medir.js');
    expect(r.texto).toBe(fs.readFileSync(path.join(MEDICION, 'medir.js'), 'utf8'));
    expect((await pedir('GET', '/.nubimio/medir.js', undefined, { 'If-None-Match': r.cabeceras.etag as string })).status).toBe(304);
  });

  it('otro origen, otro tipo, un campo de más, un cuerpo grande o un robot: la misma respuesta y nada guardado', async () => {
    const n = await aceptar();
    const p = pagina('/');
    for (const cab of [
      { Origin: 'https://malo.test' }, { Origin: undefined }, { Origin: 'http://nubimio.test' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' },
      { 'Content-Type': 'text/plain' }, { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' },
    ]) {
      const r = await enviar(p, con(n, cab));
      expect([r.status, r.texto]).toEqual([204, '']);
    }
    for (const m of [
      '{', '[]', 'null', { ...p, web: 'svc_2' }, { ...p, r: 'servicios' }, { ...p, i: 'x' }, { ...p, c: { x: '1' } }, { t: 'otro' }, { t: 'si' }, { ...p, w: 1.5 },
      { t: 'f', i: p.i, s: 999_999, h: 10 }, { t: 'a', i: p.i, k: 'compra' },
    ]) expect((await enviar(m, con(n))).status).toBe(204);
    await enviar({ ...p, r: `/${'x'.repeat(5000)}` }, con(n)).catch(() => undefined);
    recogida.guardar();
    expect(cuenta('visitas')).toBe(0);
    // Un navegador antiguo no envía `Sec-Fetch-Site`; con `Origin` basta.
    await enviar(p, con(n, { 'Sec-Fetch-Site': undefined }));
    recogida.guardar();
    expect(cuenta('visitas')).toBe(1);
  });

  it('una ruta fuera de la lista no se guarda, ni lo que se haga en ella; lo que parece un secreto, tampoco', async () => {
    const n = await aceptar();
    for (const r of [`/presupuesto/${SECRETO}`, '/panel', '/clientes', '/serviciosx']) {
      const p = pagina(r);
      await enviar(p, con(n));
      await enviar({ t: 'a', i: p.i, k: 'formulario', e: SECRETO }, con(n));
    }
    recogida.guardar();
    expect(cuenta('visitas')).toBe(0);
    const p = pagina(`/servicios/${SECRETO}?t=${SECRETO}`, { o: 'mail.google.com', c: { s: 'yo@correo.es', n: '612345678' } });
    await enviar(p, con(n));
    await enviar({ t: 'a', i: p.i, k: 'boton', e: 'Llamar al 612345678' }, con(n));
    recogida.guardar();
    const todo = JSON.stringify([a.recorridos.prepare('SELECT * FROM visitas').all(), a.recorridos.prepare('SELECT * FROM pasos').all()]);
    expect(todo).toContain('/servicios/…');
    for (const mal of [SECRETO, 'correo.es', '612345678', '80.0.0.1', 'sesion', 'Mozilla']) expect(todo).not.toContain(mal);
  });

  it('nadie añade nada a la página de otra persona', async () => {
    const [uno, otro] = [await aceptar(), await aceptar()];
    const p = pagina('/');
    await enviar(p, con(uno));
    recogida.guardar();
    await enviar({ t: 'f', i: p.i, s: 500, h: 100 }, con(otro));
    await enviar({ t: 'a', i: p.i, k: 'telefono' }, con(otro));
    recogida.guardar();
    expect(a.recorridos.prepare('SELECT segundos, contactos FROM visitas').all()).toEqual([{ segundos: 0, contactos: 0 }]);
  });
});

describe('los topes', () => {
  it('envíos por IP y minuto (IPv6, por /64)', async () => {
    TOPES.enviosMinuto = 3;
    recogida = new Recogida(a, SIN_ZONAS);
    for (const ip of ['1.1.1.1', '1.1.1.1', '1.1.1.1', '1.1.1.1', '1.1.1.2', '2a00:1:2:3::1', '2a00:1:2:3::2', '2a00:1:2:3:ffff::3', '2a00:1:2:3::4', '2a00:1:2:4::1']) {
      await enviar({ t: 'no' }, { 'X-Forwarded-For': ip });
    }
    expect(totales()!.rechazados).toBe(3 + 1 + 3 + 1);
  });

  it('con el tope de envíos agotado se sigue pudiendo retirar el permiso, y nada más', async () => {
    const n = await aceptar();
    await enviar(pagina('/'), con(n));
    recogida.guardar();
    TOPES.enviosMinuto = 0;
    recogida = new Recogida(a, SIN_ZONAS);
    expect((await enviar({ t: 'numero' }, con(n))).status).toBe(204);
    await enviar({ t: 'no' }, con('f'.repeat(32)));
    expect(totales()!.rechazados).toBe(0);
    expect((await enviar({ t: 'no' }, con(n))).cookie).toMatch(/Max-Age=0/);
    expect(cuenta('visitas')).toBe(0);
  });

  it('permisos por IP y hora, permisos por web y día, y visitas por web y día', async () => {
    Object.assign(TOPES, { permisosHora: 2, permisosDia: 3, visitasDia: 1 });
    recogida = new Recogida(a, SIN_ZONAS);
    const de = (ip: string) => aceptar({ 'X-Forwarded-For': ip });
    const n = [await de('1.1.1.1'), await de('1.1.1.1'), await de('1.1.1.1'), await de('2.2.2.2'), await de('3.3.3.3')];
    expect(n.map(Boolean)).toEqual([true, true, false, true, false]);
    await enviar(pagina('/'), con(n[0]));
    await enviar(pagina('/'), con(n[1]));
    recogida.guardar();
    expect(cuenta('visitas')).toBe(1);
  });

  it('pasos por visita y valores distintos por día, también tras reiniciar', async () => {
    Object.assign(TOPES, { pasosVisita: 4, rutasDia: 2, origenesDia: 1, campanasDia: 1 });
    recogida = new Recogida(a, SIN_ZONAS);
    const n = await aceptar();
    await enviar(pagina('/', { o: 'uno.test', c: { s: 'qr' } }), con(n));
    recogida.guardar();
    recogida = new Recogida(a, SIN_ZONAS);
    for (const r of ['/servicios', '/gracias', '/', '/servicios']) await enviar(pagina(r), con(n));
    const otro = await aceptar();
    await enviar(pagina('/', { o: 'dos.test', c: { s: 'otra' } }), con(otro));
    recogida.guardar();
    expect((a.recorridos.prepare('SELECT ruta FROM pasos WHERE visita = 1 ORDER BY n').all() as { ruta: string }[]).map((f) => f.ruta)).toEqual(['/', '/servicios', '', '/']);
    expect(a.recorridos.prepare('SELECT origen, fuente FROM visitas ORDER BY id').all()).toEqual([{ origen: 'uno.test', fuente: 'qr' }, { origen: '', fuente: '…' }]);
  });

  it('cola llena y tamaño máximo: se deja de guardar y se puede saber', async () => {
    TOPES.cola = 1;
    const n = await aceptar();
    await enviar(pagina('/'), con(n));
    await enviar(pagina('/servicios'), con(n));
    expect(recogida.descartados).toBe(1);
    expect(recogida.guardar()).toBe(1);
    TOPES.bytesRecorridos = 1;
    recogida.revisarTamano();
    expect(recogida.lleno).toBe(true);
    await enviar(pagina('/servicios'), con(n));
    expect(recogida.guardar()).toBe(0);
    expect(await aceptar()).toBe('');
    // Retirar el permiso funciona siempre.
    await enviar({ t: 'no' }, con(n));
    expect(cuenta('visitas')).toBe(0);
  });
});

describe('visitas y recorridos', () => {
  const MARTES = Date.parse('2027-02-02T09:15:00Z'); // 10:15 en Madrid
  const MIN = 60_000;

  /** Directo a la recogida, con el reloj que se quiera. */
  const en = (ms: number, m: object, numero: string | null, navegador = CHROME) =>
    recogida.recibir({ web: WEB, ip: '80.0.0.1', navegador, numero, cuerpo: JSON.stringify(m) }, ms);
  const nuevo = (ms: number) => en(ms, { t: 'si', v: '1' }, null).cookie!;

  function ejemplo(): { ana: string; luis: string } {
    const [ana, luis] = [nuevo(MARTES), nuevo(MARTES)];
    const [p1, p2, p3] = [pagina('/', { o: 'www.google.com' }), pagina('/servicios'), pagina('/gracias')];
    en(MARTES, p1, ana);
    en(MARTES + MIN, { t: 'f', i: p1.i, s: 40, h: 55 }, ana);
    en(MARTES + MIN, p2, ana);
    en(MARTES + 2 * MIN, { t: 'f', i: p2.i, s: 20, h: 80 }, ana);
    en(MARTES + 2 * MIN, { t: 'f', i: p2.i, s: 50, h: 70 }, ana);
    en(MARTES + 2 * MIN, { t: 'a', i: p2.i, k: 'formulario', e: 'Contacto' }, ana);
    en(MARTES + 2 * MIN, { t: 'a', i: p2.i, k: 'boton', e: 'Ver precios' }, ana);
    en(MARTES + 3 * MIN, p3, ana);
    en(MARTES + 5 * MIN, pagina('/', { c: { s: 'qr', m: 'cartel', n: 'verano' } }), luis, IPHONE);
    // Vuelve pasada media hora: otra visita del mismo visitante.
    en(MARTES + 60 * MIN, pagina('/'), ana);
    recogida.guardar();
    return { ana, luis };
  }

  it('visitantes únicos, visitas, páginas, tiempo y contactos', () => {
    ejemplo();
    expect(totales()).toMatchObject({ dia: '2027-02-02', aceptados: 2, visitantes: 2, nuevos: 2, visitas: 3, paginas: 5, contactos: 1 });
    const r = resumen(a, WEB.id, 7, MARTES);
    expect(r.total).toEqual({ visitors: 2, newVisitors: 2, visits: 3, pageviews: 5, secondsPerVisit: 30, singlePageVisits: 2, contacts: 1 });
    expect(r).toMatchObject({ since: '2027-02-02', previous: null, consent: { accepted: 2, rejected: 0, withdrawn: 0 } });
    expect(resumen(a, AJENA.id, 7, MARTES).total.visits).toBe(0);
  });

  it('el detalle: páginas, recorridos, contactos, procedencia, campañas, horas y provincias', () => {
    ejemplo();
    const d = detalle(a, WEB.id, 7, MARTES);
    expect(d.days.at(-1)).toEqual({ day: '2027-02-02', visitors: 2, visits: 3, pageviews: 5, contacts: 1 });
    expect(d.days).toHaveLength(7);
    expect(d.pages[0]).toEqual({ path: '/', pageviews: 3, visitors: 2, seconds: 13, scroll: 18, entries: 3, exits: 2 });
    expect(d.pages.find((p) => p.path === '/servicios')).toMatchObject({ seconds: 50, scroll: 80 });
    expect(d.journeys).toEqual([
      { paths: ['/'], visits: 2, contacts: 0 },
      { paths: ['/', '/servicios', '/gracias'], visits: 1, contacts: 1 },
    ]);
    expect(d.contacts).toEqual({ byType: [{ type: 'formulario', count: 1 }], byPage: [{ path: '/servicios', count: 1 }] });
    expect(d.buttons).toEqual([{ name: 'Ver precios', count: 1 }]);
    expect(d.sources).toEqual([{ source: 'directo', visits: 2, visitors: 2, contacts: 0 }, { source: 'Google', visits: 1, visitors: 1, contacts: 1 }]);
    expect(d.campaigns).toEqual([{ source: 'qr', medium: 'cartel', name: 'verano', visits: 1, visitors: 1, contacts: 0 }]);
    expect(d.hours).toEqual([]);
    expect(d.provinces).toMatchObject([{ code: 'SE', name: 'Sevilla', visits: 3 }]);
    expect(d.devices.map((x) => x.name)).toEqual(['ordenador', 'movil']);
  });

  it('las horas, solo con 30, 90 o 365 días y visitas suficientes: si no, se sabría la hora de una visita', () => {
    ejemplo();
    const horas = (dias: number) => detalle(a, WEB.id, dias, MARTES).hours;
    expect(horas(30)).toEqual([]);
    const columnas = (a.recorridos.pragma('table_info(visitas)') as { name: string }[]).map((c) => c.name).filter((c) => c !== 'id').join(', ');
    const copiar = a.recorridos.prepare(`INSERT INTO visitas (${columnas}) SELECT ${columnas} FROM visitas WHERE id = (SELECT MIN(id) FROM visitas)`);
    for (let i = 3; i < HORAS.visitasMinimas - 1; i++) copiar.run();
    expect(horas(30)).toEqual([]);
    copiar.run();
    expect(horas(30).reduce((t, h) => t + h.visits, 0)).toBe(HORAS.visitasMinimas);
    expect(horas(30).every((h) => h.weekday === 1)).toBe(true);
    for (const dias of [7, 29, 31, 89, 364, 366]) expect(horas(dias), `${dias} días`).toEqual([]);
    for (const dias of [90, 365]) expect(horas(dias), `${dias} días`).not.toEqual([]);
  });

  it('cada visita, paso a paso: sin la hora, ni el número del visitante, en pantalla y en el CSV', () => {
    const { ana, luis } = ejemplo();
    const v = visitas(a, WEB.id, 7, 1, {}, MARTES);
    expect(v.visits.map((x) => [x.visitor, x.returning, x.daypart])).toEqual([[1, true, 'mañana'], [2, false, 'mañana'], [1, false, 'mañana']]);
    expect(v.visits[2].steps).toEqual([
      { type: 'pagina', path: '/', seconds: 40, scroll: 55 },
      { type: 'pagina', path: '/servicios', seconds: 50, scroll: 80 },
      { type: 'formulario', path: '/servicios', name: 'Contacto' },
      { type: 'boton', path: '/servicios', name: 'Ver precios' },
      { type: 'pagina', path: '/gracias', seconds: 0, scroll: 0 },
    ]);
    expect(visitas(a, WEB.id, 7, 1, { contact: true }, MARTES).visits).toHaveLength(1);
    expect(visitas(a, WEB.id, 7, 1, { path: '/servicios' }, MARTES).visits).toHaveLength(1);
    const csv = visitasCsv(a, WEB.id, 7, MARTES);
    expect(csv.split('\r\n')).toHaveLength(5);
    expect(csv).toContain('"/ > /servicios > [formulario] > [boton] > /gracias"');
    for (const texto of [JSON.stringify([v, detalle(a, WEB.id, 7, MARTES)]), csv]) {
      for (const mal of [ana, luis, '10:1', '09:1', String(MARTES)]) expect(texto).not.toContain(mal);
    }
  });

  it('una celda que Excel tomaría por una fórmula se neutraliza', () => {
    en(MARTES, pagina('/', { c: { s: '=HYPERLINK("http://malo")', n: '+cmd' } }), nuevo(MARTES));
    recogida.guardar();
    const csv = visitasCsv(a, WEB.id, 7, MARTES);
    expect(csv).toContain(`"'=HYPERLINK(""http://malo"")"`);
    expect(csv).toContain(`"'+cmd"`);
  });

  it('una pestaña olvidada no alarga la visita, y la misma página dos veces cuenta una', () => {
    const n = nuevo(MARTES);
    const p = pagina('/');
    en(MARTES, p, n);
    en(MARTES, p, n);
    en(MARTES + 300 * MIN, { t: 'f', i: p.i, s: 90, h: 20 }, n);
    en(MARTES + 301 * MIN, pagina('/servicios'), n);
    recogida.guardar();
    expect(a.recorridos.prepare('SELECT inicio, fin, paginas, segundos FROM visitas ORDER BY id').all()).toEqual([
      { inicio: MARTES, fin: MARTES, paginas: 1, segundos: 90 },
      { inicio: MARTES + 301 * MIN, fin: MARTES + 301 * MIN, paginas: 1, segundos: 0 },
    ]);
  });

  it('los datos de una persona, por su número', () => {
    const { ana } = ejemplo();
    const d = datosDeVisitante(a, WEB.id, ana)!;
    expect(d.permiso.version).toBe('1');
    expect(d.visitas).toHaveLength(2);
    expect(datosDeVisitante(a, AJENA.id, ana)).toBeNull();
  });

  it('se borra lo que pasa su plazo, y todo lo de una web al eliminarla', async () => {
    ejemplo();
    const meses = (n: number) => { const d = new Date(MARTES); d.setUTCMonth(d.getUTCMonth() + n); return d.getTime() + 2 * 86_400_000; };
    await purgar(a, meses(13) - 5 * 86_400_000);
    expect(cuenta('visitas')).toBe(3);
    await purgar(a, meses(13));
    expect([cuenta('visitas'), cuenta('pasos'), cuenta('totales_dia', 'medicion'), cuenta('permisos', 'medicion')]).toEqual([0, 0, 1, 2]);
    await purgar(a, meses(25));
    expect(cuenta('totales_dia', 'medicion')).toBe(0);
    // La prueba: 12 meses de permiso y 3 años más.
    await purgar(a, meses(47));
    expect(cuenta('permisos', 'medicion')).toBe(2);
    await purgar(a, meses(48));
    expect(cuenta('permisos', 'medicion')).toBe(0);

    ejemplo();
    recogida.recibir({ web: AJENA, ip: '80.0.0.1', navegador: CHROME, numero: null, cuerpo: '{"t":"si","v":"1"}' }, MARTES);
    await borrarVisitasDeWeb(a, WEB.id);
    expect(websConVisitas(a)).toEqual([AJENA.id]);
    expect(cuenta('pasos')).toBe(0);
  });
});

describe('de dónde sale cada dato', () => {
  it('la IP, solo de Traefik y sin creer lo que añada quien visita', () => {
    const proxy = (ip: string) => ip === '172.20.0.5';
    expect(ipDe('::ffff:172.20.0.5', '9.9.9.9, 80.1.2.3', proxy)).toBe('80.1.2.3');
    expect(ipDe('172.20.0.5', '80.1.2.3, 162.158.1.1', proxy)).toBe('80.1.2.3');
    expect(ipDe('172.20.0.9', '80.1.2.3', proxy)).toBe('172.20.0.9');
    expect(ipDe('172.20.0.5', '', proxy)).toBe('172.20.0.5');
  });

  it('país y provincia, de una tabla reducida', async () => {
    const csv = [
      '0.0.0.0,1.255.255.255,ZZ,ZZ,,,0,0',
      '2.0.0.0,2.0.0.255,EU,ES,Andalusia,"Dos Hermanas, Sevilla",37.2835,-5.92088',
      '2.0.1.0,2.0.1.255,EU,ES,"Canary Islands",Arona,28.0996,-16.681',
      '2.0.2.0,255.255.255.255,EU,FR,Occitanie,Toulouse,43.6,1.44',
      '::,29ff:ffff:ffff:ffff:ffff:ffff:ffff:ffff,ZZ,ZZ,,,0,0',
      '2a00:1::,2a00:1:ffff:ffff:ffff:ffff:ffff:ffff,EU,ES,Galicia,Lugo,43.0097,-7.55676',
    ].join('\n');
    const l = localizador(await reducir(Readable.from([csv]), fs.readFileSync(path.join(MEDICION, 'municipios.bin'))));
    expect(['2.0.0.9', '2.0.1.9', '8.8.8.8', '1.1.1.1', '2a00:1::5', '::1', 'nada'].map((ip) => { const z = l(ip); return `${z.pais}-${z.provincia}`; })).toEqual([
      'ES-SE', 'ES-TF', 'FR-null', 'null-null', 'ES-LU', 'null-null', 'null-null',
    ]);
  });

  it('el equipo, de una lista cerrada', () => {
    expect(equipoDe(IPHONE)).toEqual({ dispositivo: 'movil', navegador: 'Safari', sistema: 'iOS' });
    expect(equipoDe(CHROME)).toEqual({ dispositivo: 'ordenador', navegador: 'Chrome', sistema: 'Windows' });
    expect(equipoDe('Mozilla/5.0 (Linux; Android 15; SM-X200) AppleWebKit/537.36 Chrome/140.0 Safari/537.36')).toMatchObject({ dispositivo: 'tableta', sistema: 'Android' });
    expect(equipoDe('Mozilla/5.0 (Windows NT 10.0) Chrome/140.0 Safari/537.36 Edg/140.0').navegador).toBe('Edge');
    expect(equipoDe('raro')).toEqual({ dispositivo: 'ordenador', navegador: 'Otro', sistema: 'Otro' });
  });

  it('las webs, del fichero que deja Skyway', () => {
    const w = new WebsActivas(path.join(dir, 'webs.json'));
    w.releer();
    expect(w.de('nubimio.test')).toBeUndefined();
    fs.writeFileSync(path.join(dir, 'webs.json'), JSON.stringify({ webs: [WEB] }));
    w.releer();
    expect(w.de('www.nubimio.test')?.id).toBe('svc_1');
  });

  it('medir.js y municipios.bin son los que dice ORIGEN.json: no se editan aquí', () => {
    const origen = JSON.parse(fs.readFileSync(path.join(MEDICION, 'ORIGEN.json'), 'utf8')) as Record<string, { sha256: string }>;
    for (const f of ['medir.js', 'municipios.bin']) {
      expect(createHash('sha256').update(fs.readFileSync(path.join(MEDICION, f))).digest('hex'), f).toBe(origen[f].sha256);
    }
  });
});

describe('la carpeta común con el medidor', () => {
  it('nunca se escribe a través de un enlace: lo que haya en el temporal se elimina', () => {
    const [victima, ruta] = [path.join(dir, 'skyway.db'), path.join(dir, 'webs.json')];
    fs.writeFileSync(victima, 'facturas');
    fs.symlinkSync(victima, `${ruta}.nuevo`);
    escribirCompartido(ruta, 'uno');
    fs.rmSync(ruta);
    fs.symlinkSync(victima, ruta);
    fs.mkdirSync(`${ruta}.nuevo`);
    escribirCompartido(ruta, 'dos');
    expect(fs.readFileSync(victima, 'utf8')).toBe('facturas');
    expect(fs.lstatSync(ruta).isFile()).toBe(true);
    expect(leerCompartido(ruta, 10)).toBe('dos');
  });

  it('solo se lee un fichero normal y pequeño: ni un enlace, ni una tubería, ni uno enorme', () => {
    const en = (n: string) => path.join(dir, n);
    fs.writeFileSync(en('justo'), 'x'.repeat(10));
    fs.writeFileSync(en('grande'), 'x'.repeat(11));
    fs.symlinkSync(en('justo'), en('enlace'));
    execFileSync('mkfifo', [en('tuberia')]);
    expect(leerCompartido(en('justo'), 10)).toBe('x'.repeat(10));
    for (const f of ['grande', 'enlace', 'tuberia', '.', 'no-esta']) expect(leerCompartido(en(f), 10), f).toBeNull();
  });

  it('una base de datos que sea un enlace no se abre', () => {
    const otra = fs.mkdtempSync(path.join(os.tmpdir(), 'medicion-enlace-'));
    try {
      fs.writeFileSync(path.join(otra, 'skyway.db'), '');
      fs.symlinkSync(path.join(otra, 'skyway.db'), path.join(otra, 'medicion.db'));
      expect(() => abrirAlmacen(otra)).toThrow('no es un fichero normal');
      expect(fs.statSync(path.join(otra, 'skyway.db')).size).toBe(0);
    } finally {
      fs.rmSync(otra, { recursive: true, force: true });
    }
  });
});

describe('la prueba del permiso de cookies', () => {
  const TEXTO = 'Con su permiso, esta web muestra el mapa de Google.';
  const V = huellaDe(TEXTO);
  let k = 0;
  const nuevo = () => (k += 1).toString(16).padStart(32, '0');
  const probar = (m: unknown, cab: Record<string, string | undefined> = {}) =>
    pedir('POST', '/.nubimio/p', typeof m === 'string' ? m : JSON.stringify(m), { Host: 'mapa.test', ...cab });
  const si = (mas: object = {}) => ({ t: 'si', n: nuevo(), v: V, o: ['externo'], ...mas });
  const filas = () => a.medicion.prepare('SELECT * FROM pruebas_cookies ORDER BY numero').all() as Record<string, unknown>[];
  const textos = () => a.medicion.prepare('SELECT web, version, texto FROM textos_aviso').all();

  it('guarda el permiso y pide el texto una sola vez; ni lee ni crea cookies, ni guarda la IP o el navegador', async () => {
    const m = si({ o: ['publicidad', 'externo', 'externo'] });
    const r = await probar(m, { Cookie: `nubimio_visitante=${'a'.repeat(32)}` });
    expect([r.status, r.texto, r.cookie]).toEqual([200, '{"texto":true}', undefined]);
    expect(filas()).toEqual([{ numero: m.n, web: 'svc_3', dominio: 'mapa.test', cuenta: 'wsp_3', version: V, opciones: 'externo,publicidad', una_vez: 0, at: expect.any(Number), retirado_at: null }]);
    const t = await probar({ t: 'texto', v: V, x: TEXTO });
    expect([t.status, t.texto]).toEqual([204, '']);
    expect(textos()).toEqual([{ web: 'svc_3', version: V, texto: TEXTO }]);
    expect((await probar(si())).status).toBe(204);
    const guardado = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'latin1')).join('');
    for (const mal of ['80.0.0.1', 'Mozilla', 'a'.repeat(32)]) expect(guardado).not.toContain(mal);
    expect(cuenta('totales_dia', 'medicion')).toBe(0);
  });

  it('un número repetido no cambia nada, ni desde otra web; retirar pone la fecha una vez y no vale para el botón', async () => {
    const m = si();
    await probar(m);
    const antes = filas();
    expect((await probar({ ...m, o: ['analitica'] })).texto).toBe('{"texto":true}');
    expect(filas()).toEqual(antes);
    const otra: WebMedida = { ...CON_MAPA, id: 'svc_4' };
    prueba.recibir({ web: otra, host: 'mapa.test', ip: '1.1.1.1', cuerpo: JSON.stringify({ t: 'no', n: m.n }) });
    expect(prueba.recibir({ web: otra, host: 'mapa.test', ip: '1.1.1.1', cuerpo: JSON.stringify(m) })).toEqual({});
    expect(filas()).toEqual(antes);
    await probar({ t: 'no', n: m.n });
    const retirado = filas()[0].retirado_at;
    expect(retirado).toEqual(expect.any(Number));
    await probar({ t: 'no', n: m.n });
    expect(filas()[0].retirado_at).toBe(retirado);
    const boton = si({ r: 1 });
    await probar(boton);
    await probar({ t: 'no', n: boton.n });
    expect(filas().find((f) => f.numero === boton.n)).toMatchObject({ una_vez: 1, retirado_at: null });
  });

  it('el número de un permiso de cookies nunca vale para medir', async () => {
    Object.assign(CON_MAPA, { soloPrueba: undefined });
    try {
      const m = si();
      await probar(m);
      expect((await enviar({ t: 'numero' }, con(m.n, { Host: 'mapa.test' }))).texto).toBe('{"n":null}');
      await enviar(pagina('/'), con(m.n, { Host: 'mapa.test' }));
      recogida.guardar();
      expect(cuenta('visitas')).toBe(0);
    } finally {
      Object.assign(CON_MAPA, { soloPrueba: true });
    }
  });

  it('cada web, solo sus rutas: sin analítica no hay programa ni envíos, y sin el registro no hay prueba', async () => {
    expect((await pedir('GET', '/.nubimio/medir.js', undefined, { Host: 'mapa.test' })).status).toBe(404);
    expect((await enviar({ t: 'si', v: '1' }, { Host: 'mapa.test' })).status).toBe(404);
    expect((await probar(si(), { Host: 'nubimio.test' })).status).toBe(404);
    expect((await pedir('GET', '/.nubimio/p', undefined, { Host: 'mapa.test' })).status).toBe(404);
    expect(filas()).toEqual([]);
  });

  it('lo que no cumple el contrato se descarta sin que se note', async () => {
    const malos: [unknown, Record<string, string | undefined>?][] = [
      ['{'], [si({ n: 'x' })], [si({ v: '1' })], [si({ o: [] })], [si({ o: ['tecnica'] })], [si({ r: 0 })], [si({ ip: '1.1.1.1' })],
      [si(), { Origin: 'https://otra.test' }], [si(), { Origin: undefined }], [si(), { 'Sec-Fetch-Site': 'cross-site' }], [si(), { 'Content-Type': 'text/plain' }],
      [{ t: 'si', n: nuevo(), v: V, o: ['externo'], x: 'y'.repeat(TOPES.bytesPrueba) }],
    ];
    for (const [m, cab] of malos) expect(await probar(m, cab), JSON.stringify(m).slice(0, 80)).toMatchObject({ status: 204, texto: '' });
    expect(filas()).toEqual([]);
  });

  it('el texto solo se guarda si es el de una versión aceptada, cabe y no se pasa de los topes', async () => {
    await probar({ t: 'texto', v: V, x: TEXTO });
    expect(textos()).toEqual([]);
    await probar(si());
    await probar({ t: 'texto', v: V, x: 'otro texto' });
    const largo = 'ñ'.repeat(TOPES.bytesTexto / 2 + 1);
    await probar(si({ v: huellaDe(largo) }));
    await probar({ t: 'texto', v: huellaDe(largo), x: largo });
    expect(textos()).toEqual([]);
    TOPES.textosWebDia = 1;
    await probar({ t: 'texto', v: V, x: TEXTO });
    const segundo = async () => {
      await probar(si({ v: huellaDe('dos') }));
      await probar({ t: 'texto', v: huellaDe('dos'), x: 'dos' });
      return textos().length;
    };
    expect(await segundo()).toBe(1);
    expect(prueba.websEnTope()).toEqual(['svc_3']);
    a.medicion.exec(`UPDATE textos_aviso SET at = at - ${2 * 86_400_000}`);
    TOPES.textosWeb = 1;
    expect(await segundo()).toBe(1);
    TOPES.textosWeb = 2;
    expect(await segundo()).toBe(2);
  });

  it('topes por IP y por web, y con el fichero lleno; retirar se atiende siempre', async () => {
    const m = si();
    await probar(m);
    TOPES.pruebasWebMinuto = 2;
    await probar(si(), { 'X-Forwarded-For': '80.0.0.2' });
    expect(prueba.websEnTope()).toEqual([]);
    // El navegador la conserva y la repite: con el mismo número, entra cuando hay sitio.
    expect(await probar(si(), { 'X-Forwarded-For': '80.0.0.3' })).toMatchObject({ status: 429, texto: '' });
    expect(filas()).toHaveLength(2);
    expect([prueba.websEnTope(), prueba.websEnTope(Date.now() + 25 * 3_600_000)]).toEqual([['svc_3'], []]);
    a.medicion.exec('UPDATE pruebas_cookies SET at = at - 120000');
    TOPES.pruebasWebDia = 2;
    await probar(si());
    expect(filas()).toHaveLength(2);
    TOPES.pruebasWebDia = 100;
    recogida.lleno = true;
    expect((await probar(si())).status).toBe(429);
    // Lo que no puede entrar nunca no se repite: detendría los envíos siguientes.
    expect((await probar(si({ o: [] }))).status).toBe(204);
    expect(filas()).toHaveLength(2);
    recogida.lleno = false;
    // Los topes por IP se fijan al arrancar.
    Object.assign(TOPES, { pruebasHora: 1, enviosMinuto: 3 });
    prueba = new PruebaCookies(a, () => recogida.lleno);
    await probar(si());
    a.medicion.exec('UPDATE pruebas_cookies SET at = at - 120000');
    await probar(si());
    expect(filas()).toHaveLength(3);
    for (let i = 0; i < 3; i++) await probar(m);
    recogida.lleno = true;
    await probar({ t: 'no', n: m.n });
    expect(filas().find((f) => f.numero === m.n)!.retirado_at).toEqual(expect.any(Number));
  });

  it('se borra 3 años después de terminar, con su texto; terminar la cuenta borra lo suyo hasta esa fecha', async () => {
    const [vale, retirado, boton] = [si(), si(), si({ r: 1, v: huellaDe('boton') })];
    for (const m of [vale, retirado, boton]) await probar(m);
    await probar({ t: 'texto', v: V, x: TEXTO });
    await probar({ t: 'texto', v: huellaDe('boton'), x: 'boton' });
    await probar({ t: 'no', n: retirado.n });
    const dentroDe = (dias: number) => Date.now() + dias * 86_400_000;
    await purgar(a, dentroDe(3 * 365 - 2));
    expect(filas()).toHaveLength(3);
    await purgar(a, dentroDe(3 * 366 + 2));
    expect(filas().map((f) => f.numero)).toEqual([vale.n]);
    expect(textos()).toEqual([{ web: 'svc_3', version: V, texto: TEXTO }]);
    await purgar(a, dentroDe(4 * 366 + 2));
    expect([filas(), textos()]).toEqual([[], []]);
    const antes = si();
    await probar(antes);
    await probar({ t: 'texto', v: V, x: TEXTO });
    await probar({ t: 'no', n: antes.n });
    await borrarVisitasDeWeb(a, 'svc_3');
    expect([filas().length, textos().length, cuentasConPruebas(a)]).toEqual([1, 1, ['wsp_3']]);
    a.medicion.exec('UPDATE pruebas_cookies SET at = 1000');
    const despues = si({ v: huellaDe('otra') });
    await probar(despues);
    expect(recuentoDeCuenta(a, 'wsp_3', 1000)).toEqual([{ web: 'svc_3', dominios: 'mapa.test', versiones: V, permisos: 1, retirados: 1, desde: 1000, hasta: 1000 }]);
    await borrarPruebasDeCuenta(a, 'wsp_3', 1000);
    expect([filas().map((f) => f.numero), textos()]).toEqual([[despues.n], []]);
  });
});
