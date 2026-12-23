/**
 * Visitas de las webs: qué cuenta como página vista y como visita, qué se
 * guarda (nunca un secreto de la dirección ni la procedencia entera), los topes
 * y quién ve cada web.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import {
  closeDb, createProject, createService, createUser, createWorkspaceRow, deleteService, getService, initDb, insertApiToken,
  negocioAll, negocioRun, updateService,
} from '../src/db';
import { savePortalSettings } from '../src/brandmail';
import { docker } from '../src/docker/client';
import { traefikLabels, traefikRouter } from '../src/docker/containers';
import { purgarPlazos } from '../src/plazos';
import { planDeRelevo } from '../src/relevotraefik';
import { setTraefikAcmeStateForTests } from '../src/tls';
import { setSetting } from '../src/db';
import type { ProjectRow, ServiceRow, UserRow, WorkspaceRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { MAX_ORIGENES_DIA, MAX_PAGINAS_DIA, abrirDeNuevo, detalleDeWeb, leerVisitas, paginaVista } from '../src/visitas';
import { diaDe, origenDe, rutaPublica } from '../src/visitasdatos';
import { mideVisitas } from '../src/visitasregla';

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const AHORA = Date.UTC(2027, 0, 15, 12);

const linea = (o: Record<string, unknown> = {}): string =>
  JSON.stringify({
    DownstreamStatus: 200, RequestHost: 'dental.test', RequestMethod: 'GET', RequestPath: '/', StartUTC: new Date(AHORA).toISOString(),
    'request_Sec-Fetch-Dest': 'document', 'request_Sec-Fetch-Site': 'none', 'request_User-Agent': CHROME, level: 'info', msg: '', ...o,
  });

let app: FastifyInstance;
let carpeta = '';
let wsA: WorkspaceRow;
let wsB: WorkspaceRow;
let pA: ProjectRow;
let web: ServiceRow;
let ajena: ServiceRow;
let ownerA: UserRow;
let tokenAdmin = '';
let tokenA = '';
let clavePortal = '';

const crear = (p: ProjectRow, slug: string, dominio: string, extra: object = {}) =>
  createService(p.id, slug, slug, 'git', { repoUrl: 'https://github.com/a/b', branch: 'main', port: 3000, domains: [dominio], webhookSecret: 'x', ...extra } as never);

function aceptarContrato(ws: string): void {
  for (const d of ['encargo', 'dominios']) {
    negocioRun("INSERT INTO aceptaciones_legales (id, workspace_id, documento, version, url, at, via) VALUES (?, ?, ?, '1', 'https://n.test', 1, 'portal')", `${ws}-${d}`, ws, d);
  }
}
function tokenDe(u: UserRow): string {
  const s = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: u.id, name: 'p', token_hash: hashApiToken(s), prefix: s.slice(0, 12), expires_at: null });
  return s;
}
const get = async (url: string, headers: Record<string, string>) => {
  const r = await app.inject({ method: 'GET', url, headers });
  return { status: r.statusCode, json: r.json() as any };
};
const portal = (u: UserRow) => ({ authorization: `Bearer ${clavePortal}`, 'x-portal-user': u.id });

/** Como Traefik: escribe en `accesos.log` y, al reabrir, crea otro vacío. */
const registro = () => path.join(carpeta, 'accesos.log');
const reabrir = async () => fs.writeFileSync(registro(), '');
async function contar(...lineas: string[]): Promise<number> {
  fs.appendFileSync(registro(), lineas.join('\n') + '\n');
  return leerVisitas(carpeta, reabrir);
}

beforeAll(async () => {
  initDb();
  setSetting('letsencryptEmail', 'ops@acme.es');
  setTraefikAcmeStateForTests({ status: 'ok', email: 'ops@acme.es', checkedAt: Date.now() });
  carpeta = fs.mkdtempSync(path.join(os.tmpdir(), 'visitas-'));
  const admin = createUser('admin@v.test', hashPassword('secreto123'), 'admin');
  wsA = createWorkspaceRow('Dental');
  wsB = createWorkspaceRow('Otra');
  aceptarContrato(wsA.id);
  aceptarContrato(wsB.id);
  ownerA = createUser('a@v.test', hashPassword('secreto123'), 'owner', wsA.id);
  pA = createProject('Dental', 'dental', wsA.id);
  const pB = createProject('Otra', 'otra', wsB.id);
  negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', wsA.id, pA.id);
  negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', wsB.id, pB.id);
  web = crear(pA, 'web', 'dental.test');
  ajena = crear(pB, 'web', 'otra.test');
  tokenAdmin = tokenDe(admin);
  tokenA = tokenDe(ownerA);
  savePortalSettings({ publicUrl: 'https://www.nubimio.test', brandName: 'Nubimio' });
  app = buildApp();
  await app.ready();
  const origen = { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: origen, payload: { email: 'admin@v.test', password: 'secreto123' } });
  const cookie = String([login.headers['set-cookie']].flat()[0]).split(';')[0];
  const k = await app.inject({ method: 'POST', url: '/api/portal-admin/keys', headers: { ...origen, cookie }, payload: { name: 'web' } });
  clavePortal = Object.values(k.json() as Record<string, unknown>).find((v) => typeof v === 'string' && v.startsWith('skp_')) as string;
  expect(clavePortal, k.body).toBeTruthy();
});
afterAll(async () => {
  await app.close();
  closeDb();
  fs.rmSync(carpeta, { recursive: true, force: true });
});
beforeEach(() => {
  negocioRun('DELETE FROM visitas_dia');
  negocioRun('DELETE FROM visitas_detalle');
  for (const f of fs.readdirSync(carpeta)) fs.rmSync(path.join(carpeta, f));
});

describe('qué es una página vista', () => {
  it('cuenta una navegación y descarta recursos, errores, robots, adelantos y otras líneas', () => {
    expect(paginaVista(linea())).toEqual({ host: 'dental.test', dia: '2027-01-15', ruta: '/', origen: 'directo', movil: false });
    expect(paginaVista(linea({ DownstreamStatus: 304, 'request_User-Agent': IPHONE }))?.movil).toBe(true);
    const no: Record<string, unknown>[] = [
      { 'request_Sec-Fetch-Dest': 'image' }, { 'request_Sec-Fetch-Dest': undefined }, { DownstreamStatus: 404 }, { DownstreamStatus: 301 },
      { RequestMethod: 'POST' }, { 'request_Sec-Purpose': 'prefetch;prerender' }, { 'request_User-Agent': undefined },
      { 'request_User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' },
      { 'request_User-Agent': CHROME.replace('Chrome', 'HeadlessChrome') }, { StartUTC: 'ayer' },
    ];
    for (const o of no) expect(paginaVista(linea(o)), JSON.stringify(o)).toBeNull();
    for (const l of ['', 'texto', '{"RequestHost"', '{"level":"error"}', '{"RequestHost":7,"RequestMethod":"GET"}']) expect(paginaVista(l), l).toBeNull();
  });

  it('la vigilancia de las webs no cuenta, ni aunque pida la página como un navegador', () => {
    const vigilancia = { 'request_User-Agent': 'Nubimio-Vigilancia/1.0' };
    expect(paginaVista(linea({ ...vigilancia, 'request_Sec-Fetch-Dest': undefined }))).toBeNull();
    expect(paginaVista(linea(vigilancia))).toBeNull();
  });

  it('un móvil «Cubot» no es un robot', () => {
    expect(paginaVista(linea({ 'request_User-Agent': 'Mozilla/5.0 (Linux; Android 14; CUBOT KINGKONG) Mobile Safari/537.36' }))).not.toBeNull();
  });

  it('dentro de la misma web hay página vista, pero no visita', () => {
    expect(paginaVista(linea({ 'request_Sec-Fetch-Site': 'same-origin' }))?.origen).toBeNull();
    expect(paginaVista(linea({ 'request_Sec-Fetch-Site': 'same-site', request_Referer: 'https://www.dental.test/x' }))?.origen).toBeNull();
    expect(paginaVista(linea({ 'request_Sec-Fetch-Site': 'cross-site', request_Referer: 'https://www.google.es/' }))?.origen).toBe('Google');
  });

  it('el día es el de Madrid', () => {
    expect(diaDe(Date.UTC(2027, 0, 14, 23, 30))).toBe('2027-01-15');
    expect(diaDe(Date.UTC(2027, 6, 14, 22, 30))).toBe('2027-07-15');
  });
});

describe('qué se guarda de la dirección y de la procedencia', () => {
  it('sin parámetros, sin secretos y con tope', () => {
    const casos: Record<string, string> = {
      '/': '/', '/index.html': '/', '/servicios/': '/servicios', '/contacto?correo=a@b.es': '/contacto', '/a#b': '/a',
      '/blog/como-elegir-dentista-en-getafe-2027': '/blog/como-elegir-dentista-en-getafe-2027',
      '/ni%C3%B1os': '/niños',
      '/presupuesto/3q2-7wAbCdEfGhIjKlMnOpQrStUvWxYz0123456789_': '/presupuesto/…',
      '/r/550e8400-e29b-41d4-a716-446655440000': '/r/…', '/baja/ana@correo.es': '/baja/…', '/baja/ana%40correo.es': '/baja/…',
      '/tel/600123456': '/tel/…', '/v/aB3dE5gH': '/v/…', '/Carta2027': '/…', '/t/abcdefabcdefabcdefabcdefabcdefabcdef': '/t/…',
    };
    for (const [entra, sale] of Object.entries(casos)) expect(rutaPublica(entra), entra).toBe(sale);
    expect(rutaPublica(`/${'ab/'.repeat(200)}`).length).toBeLessThanOrEqual(120);
    expect(rutaPublica('/a%00%E2%80%AEb')).toBe('/ab');
    expect(rutaPublica('/%zz')).toBe('/%zz');
  });

  it('de la procedencia, solo el dominio', () => {
    const casos: Record<string, string> = {
      'https://www.google.com/search?q=dentista': 'Google', 'android-app://com.google.android.googlequicksearchbox/': 'Google',
      'https://l.instagram.com/?u=x': 'Instagram', 'https://lm.facebook.com/': 'Facebook', 'https://t.co/abc': 'X',
      'https://www.paginasamarillas.es/f/getafe/clinica_token123.html': 'paginasamarillas.es',
      'https://google.com.malo.example/': 'google.com.malo.example', '': 'directo', 'no es una url': 'directo', 'http://localhost/': 'directo',
    };
    for (const [entra, sale] of Object.entries(casos)) expect(origenDe(entra), entra).toBe(sale);
  });
});

describe('recuento', () => {
  it('suma por día, borra el registro y solo cuenta las webs que miden', async () => {
    const n = await contar(
      linea({ request_Referer: 'https://www.google.com/', 'request_Sec-Fetch-Site': 'cross-site', 'request_User-Agent': IPHONE }),
      linea({ RequestPath: '/servicios?x=1', 'request_Sec-Fetch-Site': 'same-origin' }),
      linea(), linea({ RequestHost: 'desconocida.test' }), linea({ RequestPath: '/estilo.css', 'request_Sec-Fetch-Dest': 'style' }), 'basura',
    );
    expect(n).toBe(3);
    expect(fs.readdirSync(carpeta)).toEqual(['accesos.log']);
    expect(await contar(linea({ RequestHost: 'DENTAL.test' }))).toBe(1);
    const d = detalleDeWeb(web, 7, AHORA);
    expect(d.total).toEqual({ visits: 3, pageviews: 4 });
    expect(d.mobileVisits).toBe(1);
    expect(d.days).toHaveLength(7);
    expect(d.days.at(-1)).toEqual({ day: '2027-01-15', visits: 3, pageviews: 4 });
    expect(d.days[0]).toEqual({ day: '2027-01-09', visits: 0, pageviews: 0 });
    expect(d.pages).toEqual([{ path: '/', pageviews: 3 }, { path: '/servicios', pageviews: 1 }]);
    expect(d.sources).toEqual([{ source: 'directo', visits: 2 }, { source: 'Google', visits: 1 }]);
    expect(d).toMatchObject({ domain: 'dental.test', since: '2027-01-15', previous: null });
  });

  it('un fichero contado que no se llegó a borrar no se cuenta otra vez', async () => {
    fs.writeFileSync(registro(), linea() + '\n');
    fs.renameSync(registro(), path.join(carpeta, 'contando-1.log'));
    const copia = fs.readFileSync(path.join(carpeta, 'contando-1.log'));
    expect(await leerVisitas(carpeta, reabrir)).toBe(1);
    fs.writeFileSync(path.join(carpeta, 'contando-1.log'), copia);
    expect(await leerVisitas(carpeta, reabrir)).toBe(0);
    expect(fs.readdirSync(carpeta)).toEqual(['accesos.log']);
    expect(detalleDeWeb(web, 1, AHORA).total.visits).toBe(1);
  });

  it('si Traefik no se puede avisar, no se pierde nada: se cuenta en la vuelta siguiente', async () => {
    fs.writeFileSync(registro(), linea() + '\n');
    await expect(leerVisitas(carpeta, () => Promise.reject(new Error('sin Docker')))).rejects.toThrow('sin Docker');
    expect(await leerVisitas(carpeta, reabrir)).toBe(1);
    expect(await leerVisitas(path.join(carpeta, 'no-existe'), reabrir)).toBe(0);
  });

  // El 23-12-2026 Traefik no volvió al reiniciar el servidor: Docker apunta como
  // parada manual cualquier señal que envía él, y no arranca lo que se paró a mano.
  it('la señal a Traefik se envía desde dentro del contenedor, nunca con «docker kill»', async () => {
    const ordenes: string[][] = [];
    const kill = vi.fn();
    let codigo = 0;
    const espia = vi.spyOn(docker, 'getContainer').mockImplementation(((nombre: string) => ({
      kill,
      exec: async (o: { Cmd: string[] }) => {
        ordenes.push([nombre, ...o.Cmd]);
        return { start: async () => Readable.from([]), inspect: async () => ({ Running: false, ExitCode: codigo }) };
      },
    })) as never);
    try {
      await abrirDeNuevo();
      expect(ordenes).toEqual([['skyway-traefik', 'sh', '-c', 'kill -USR1 1']]);
      expect(kill).not.toHaveBeenCalled();
      codigo = 1;
      await expect(abrirDeNuevo()).rejects.toThrow('la señal a Traefik ha fallado');
    } finally {
      espia.mockRestore();
    }
  });

  it('nada en el servidor envía señales con la API de Docker, y Traefik vuelve siempre tras un reinicio', () => {
    const raiz = path.resolve(__dirname, '../..');
    const src = path.join(raiz, 'server/src');
    const conSenal = (fs.readdirSync(src, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts') && /\.kill\(\s*\{/.test(fs.readFileSync(path.join(src, f), 'utf8')));
    expect(conSenal).toEqual([]);
    const traefik = fs.readFileSync(path.join(raiz, 'docker-compose.yml'), 'utf8').split('\n  traefik:\n')[1].split('\nnetworks:')[0];
    expect(traefik).toMatch(/^ {4}restart: always$/m);
  });

  it('las rutas y procedencias inventadas acaban en «otras», sin perder el total', async () => {
    const muchas = Array.from({ length: MAX_PAGINAS_DIA + 50 }, (_, i) =>
      linea({ RequestPath: `/p${i}`, 'request_Sec-Fetch-Site': 'cross-site', request_Referer: `https://s${i}.example/` }));
    await contar(...muchas);
    await contar(...muchas);
    const filas = negocioAll<{ tipo: string; n: number; s: number }>('SELECT tipo, COUNT(*) AS n, SUM(n) AS s FROM visitas_detalle GROUP BY tipo ORDER BY tipo');
    expect(filas).toEqual([
      { tipo: 'origen', n: MAX_ORIGENES_DIA + 1, s: 2 * muchas.length },
      { tipo: 'pagina', n: MAX_PAGINAS_DIA + 1, s: 2 * muchas.length },
    ]);
    expect(detalleDeWeb(web, 1, AHORA).pages[0]).toEqual({ path: null, pageviews: 100 });
  });

  it('compara con el periodo anterior solo si se medía entero, y la purga respeta los plazos', async () => {
    const dia = (dias: number) => linea({ StartUTC: new Date(AHORA - dias * 86_400_000).toISOString() });
    await contar(dia(0), dia(1), dia(7), dia(13));
    expect(detalleDeWeb(web, 7, AHORA)).toMatchObject({ total: { visits: 2 }, previous: { visits: 2 } });
    expect(detalleDeWeb(web, 30, AHORA).previous).toBeNull();
    await contar(dia(14 * 31), dia(26 * 31));
    purgarPlazos(AHORA);
    expect(negocioAll('SELECT dia FROM visitas_dia')).toHaveLength(5);
    expect(negocioAll("SELECT dia FROM visitas_detalle WHERE tipo = 'pagina'")).toHaveLength(4);
  });

  it('al borrar la web se borran sus totales', async () => {
    const s = crear(pA, 'otra-web', 'borrar.test');
    await contar(linea({ RequestHost: 'borrar.test' }));
    deleteService(s.id);
    expect(negocioAll('SELECT 1 FROM visitas_dia')).toHaveLength(0);
    expect(negocioAll('SELECT 1 FROM visitas_detalle')).toHaveLength(0);
  });
});

describe('qué webs miden', () => {
  it('las nuevas, solas; con cuenta, cuando ha aceptado el contrato; las anteriores, no', () => {
    expect(getService(web.id)!.config).toMatchObject({ visitas: 'auto' });
    expect(mideVisitas(web)).toBe(true);
    const sinContrato = createWorkspaceRow('Sin contrato');
    const p = createProject('Sin contrato', 'sin-contrato');
    const s = crear(p, 'web', 'sincontrato.test');
    expect(mideVisitas(s)).toBe(true); // sin cuenta: es de la casa
    negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', sinContrato.id, p.id);
    expect(mideVisitas(s)).toBe(false);
    aceptarContrato(sinContrato.id);
    expect(mideVisitas(s)).toBe(true);
    const { visitas: _, ...antes } = s.config as unknown as Record<string, unknown>;
    expect(mideVisitas({ ...s, config: antes as never })).toBe(false);
    expect(mideVisitas(crear(p, 'no', 'no.test', { visitas: false }))).toBe(false);
    // Una maqueta es para un solo negocio.
    expect(mideVisitas(crear(p, 'maqueta-luna', 'luna.test'))).toBe(false);
  });

  it('sin medir, las etiquetas y el nombre del router son los de siempre; midiendo, otro router con registro', () => {
    const antes = { ...web, config: { ...web.config, visitas: undefined } as never };
    const a = traefikLabels(pA, antes, ['dental.test'], 3000);
    expect(Object.keys(a).some((k) => k.includes('observability'))).toBe(false);
    const b = traefikLabels(pA, web, ['dental.test'], 3000);
    const { router } = traefikRouter(pA, web, ['dental.test']);
    expect(router).not.toBe(traefikRouter(pA, antes, ['dental.test']).router);
    expect(b[`traefik.http.routers.${router}-secure.observability.accesslogs`]).toBe('true');
    // El del puerto 80 solo redirige: no se registra.
    expect(b[`traefik.http.routers.${router}.observability.accesslogs`]).toBeUndefined();
  });

  it('con una lista de rutas, el principal no registra y el relevo sigue sabiendo copiar los routers', () => {
    const solo = { ...web, config: { ...web.config, visitasSolo: ['/', '/blog', '/x`) || Host(`malo.test'] } as never };
    const l = traefikLabels(pA, solo, ['dental.test'], 3000);
    const { router } = traefikRouter(pA, solo, ['dental.test']);
    expect(l[`traefik.http.routers.${router}-secure.observability.accesslogs`]).toBeUndefined();
    const m = `traefik.http.routers.${router}-medida`;
    expect(l[`${m}.rule`]).toBe('(Host(`dental.test`)) && (Path(`/`) || PathPrefix(`/blog`))');
    for (const k of ['entrypoints', 'service', 'middlewares', 'tls.certresolver']) {
      expect(l[`${m}.${k}`], k).toBe(l[`traefik.http.routers.${router}-secure.${k}`]);
    }
    for (const etiquetas of [l, traefikLabels(pA, web, ['dental.test'], 3000)]) {
      const plan = planDeRelevo({
        base: 'skyway-dental-web', apartadas: new Set(),
        copias: [{ nombre: 'c1', etiquetas, ips: { [etiquetas['traefik.docker.network']]: '172.20.0.5' } }],
      });
      expect(Object.keys(plan!.routers)).toHaveLength(2);
      expect(JSON.stringify(plan)).not.toContain('PathPrefix');
    }
  });
});

describe('quién ve cada web', () => {
  it('el Área de clientes, solo las de su cuenta', async () => {
    await contar(linea(), linea({ RequestHost: 'otra.test' }));
    const r = await get(`/api/portal/accounts/${wsA.id}/visits?days=7`, portal(ownerA));
    expect(r.status).toBe(200);
    expect(r.json.sites.map((s: { id: string }) => s.id)).toEqual([web.id]);
    expect((await get(`/api/portal/accounts/${wsB.id}/visits`, portal(ownerA))).status).toBe(403);
    expect((await get(`/api/portal/accounts/${wsA.id}/visits?days=9999`, portal(ownerA))).status).toBe(400);
    expect((await get(`/api/portal/accounts/${wsA.id}/visits`, { authorization: `Bearer ${tokenAdmin}` })).status).toBe(401);
  });

  it('el panel, las de los proyectos a los que se tiene acceso', async () => {
    const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
    const todas = await get('/api/visits', bearer(tokenAdmin));
    expect(todas.json.sites.map((s: { id: string }) => s.id)).toEqual(expect.arrayContaining([web.id, ajena.id]));
    // La forma que espera el panel de Nubimio (`src/lib/visitas.ts`).
    const dueno = { project: { id: pA.id, name: 'Dental' }, client: { id: wsA.id, name: 'Dental' } };
    expect(todas.json.sites.find((s: { id: string }) => s.id === web.id)).toMatchObject(dueno);
    expect((await get(`/api/visits/${web.id}`, bearer(tokenAdmin))).json.site).toMatchObject(dueno);
    negocioRun('UPDATE projects SET workspace_id = NULL WHERE id = ?', pA.id);
    const sinCuenta = (await get(`/api/visits/${web.id}`, bearer(tokenAdmin))).json.site;
    negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', wsA.id, pA.id);
    expect(sinCuenta).toMatchObject({ project: dueno.project, client: null });
    const mias = await get('/api/visits', bearer(tokenA));
    expect(mias.json.sites.map((s: { id: string }) => s.id)).toEqual([web.id]);
    expect((await get(`/api/visits/${web.id}?days=30`, bearer(tokenA))).json.site.days).toHaveLength(30);
    expect((await get(`/api/visits/${ajena.id}`, bearer(tokenA))).status).toBe(403);
    expect((await get('/api/visits/svc_no', bearer(tokenAdmin))).status).toBe(404);
    expect((await get('/api/visits', {})).status).toBe(401);
  });

  it('activarlo sin ser administrador lo deja en automático; un guardado que reenvía el campo no lo cambia', async () => {
    const patch = (t: string, config: object) =>
      app.inject({ method: 'PATCH', url: `/api/services/${web.id}`, headers: { authorization: `Bearer ${t}` }, payload: { config } });
    const valor = () => (getService(web.id)!.config as { visitas?: unknown }).visitas;
    expect((await patch(tokenA, { visitas: false })).json()).toMatchObject({ needsRedeploy: true });
    expect(valor()).toBe(false);
    await patch(tokenA, { visitas: true });
    expect(valor()).toBe('auto');
    expect((await patch(tokenAdmin, { visitas: true })).json()).toMatchObject({ needsRedeploy: false });
    await patch(tokenAdmin, { visitas: false });
    await patch(tokenAdmin, { visitas: true });
    expect(valor()).toBe(true);
    await patch(tokenA, { visitas: true });
    expect(valor()).toBe(true);
    expect((await patch(tokenAdmin, { visitasSolo: ['/x`) || Host(`malo'] })).statusCode).toBe(400);
    updateService(web.id, web.name, web.config);
  });
});
