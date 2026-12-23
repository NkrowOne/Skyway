/**
 * Analítica completa (docs/ANALITICA.md), la parte de Skyway: qué webs miden, por
 * dónde las lleva Traefik, quién ve los datos y qué se borra con una web.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const carpeta = vi.hoisted(() => {
  const dir = `${process.env.DATA_DIR}/medicion`;
  process.env.MEDICION_DIR = dir;
  return dir;
});

import { buildApp } from '../src/app';
import { API_TOKEN_PREFIX, hashApiToken } from '../src/auth';
import { closeDb, createProject, createService, createUser, createWorkspaceRow, deleteService, deleteWorkspace, getService, initDb, insertApiToken, listAlerts, negocioAll, negocioRun, setSetting, updateService } from '../src/db';
import { registrarAceptacionesLegales } from '../src/legal';
import { cerrarAlmacen } from '../src/medicion/almacen';
import { PruebaCookies, huellaDe } from '../src/medicion/prueba';
import { Recogida } from '../src/medicion/recogida';
import { SIN_ZONAS } from '../src/medicion/geo';
import { Consultor } from '../src/medicion/consultor';
import { TOPES } from '../src/medicion/topes';
import { almacen, configuracionDeMedicion, consultor, medicionTick, websActivas } from '../src/medicion/webs';
import { setTraefikAcmeStateForTests } from '../src/tls';
import type { ProjectRow, ServiceRow, UserRow } from '../src/types';
import { hashPassword, randomToken } from '../src/util';
import { websQueMiden } from '../src/visitas';

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
let app: FastifyInstance;
let pA: ProjectRow;
let web: ServiceRow;
let ajena: ServiceRow;
let admin = '';
let duena = '';

const tokenDe = (u: UserRow): string => {
  const token = `${API_TOKEN_PREFIX}${randomToken(24)}`;
  insertApiToken({ user_id: u.id, name: 'p', token_hash: hashApiToken(token), prefix: token.slice(0, 12), expires_at: null });
  return token;
};
const crear = (p: ProjectRow, slug: string, dominio: string, extra: object = {}) =>
  createService(p.id, slug, slug, 'git', { repoUrl: 'https://github.com/a/b', branch: 'main', port: 3000, domains: [dominio, `www.${dominio}`], webhookSecret: 'x', visitas: true, ...extra } as never);
const llamar = async (method: 'GET' | 'DELETE' | 'PATCH', url: string, token: string, payload?: object) => {
  const r = await app.inject({ method, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload });
  return { status: r.statusCode, json: r.headers['content-type']?.includes('json') ? r.json() : null, body: r.body, cabeceras: r.headers };
};
const existe = (tabla: string, id: string) =>
  (almacen()![tabla === 'visitas' ? 'recorridos' : 'medicion'].prepare(`SELECT COUNT(*) AS n FROM ${tabla} WHERE web = ?`).get(id) as { n: number }).n;

/** Una visita aceptada en esa web. Devuelve el número. */
function visitar(id: string): string {
  const r = new Recogida(almacen()!, SIN_ZONAS);
  const envio = { web: websActivas().find((w) => w.id === id)!, ip: '1.1.1.1', navegador: CHROME };
  const numero = r.recibir({ ...envio, numero: null, cuerpo: '{"t":"si","v":"1"}' }).cookie!;
  r.recibir({ ...envio, numero, cuerpo: JSON.stringify({ t: 'p', i: '0'.repeat(18), r: '/', o: '', c: {}, w: 1, l: 'es' }) });
  r.guardar();
  return numero;
}

beforeAll(async () => {
  fs.mkdirSync(carpeta, { recursive: true });
  initDb();
  setSetting('letsencryptEmail', 'ops@acme.es');
  setTraefikAcmeStateForTests({ status: 'ok', email: 'ops@acme.es', checkedAt: Date.now() });
  const [wsA, wsB] = [createWorkspaceRow('Nubimio'), createWorkspaceRow('Otra')];
  pA = createProject('Nubimio', 'nubimio', wsA.id);
  const pB = createProject('Otra', 'otra', wsB.id);
  for (const [w, p] of [[wsA, pA], [wsB, pB]]) negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', w.id, p.id);
  web = crear(pA, 'web', 'nubimio.test', { visitasSolo: ['/', '/servicios'] });
  ajena = crear(pB, 'web', 'otra.test', { analitica: 'propia' });
  crear(pA, 'sin', 'sin.test');
  crear(pA, 'callada', 'callada.test', { analitica: 'propia', visitas: false });
  admin = tokenDe(createUser('admin@m.test', hashPassword('secreto123'), 'admin'));
  duena = tokenDe(createUser('a@m.test', hashPassword('secreto123'), 'owner', wsA.id));
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await consultor.cerrar();
  cerrarAlmacen(almacen()!);
  closeDb();
});

describe('qué webs miden', () => {
  it('solo la activa un administrador; quien no lo es puede guardar otra cosa sin perderla', async () => {
    const url = `/api/services/${web.id}`;
    expect((await llamar('PATCH', url, duena, { config: { analitica: 'propia' } })).status).toBe(403);
    expect((await llamar('PATCH', url, admin, { config: { analitica: 'cliente' } })).status).toBe(400);
    expect((await llamar('PATCH', url, admin, { config: { analitica: 'propia' } })).json).toMatchObject({ needsRedeploy: false });
    expect((await llamar('PATCH', url, duena, { config: { analitica: 'propia' } })).status).toBe(200);
    expect((await llamar('PATCH', url, duena, { config: { analitica: null } })).status).toBe(403);
    expect(getService(web.id)!.config).toMatchObject({ analitica: 'propia' });
  });

  describe('la cuenta de un cliente queda fuera', () => {
    const conWeb = (slug: string) => {
      const ws = createWorkspaceRow(slug);
      const p = createProject(slug, slug, ws.id);
      negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', ws.id, p.id);
      return { ws: ws.id, proyecto: p.id, web: crear(p, 'web', `${slug}.test`).id };
    };
    const activar = async (id: string) => (await llamar('PATCH', `/api/services/${id}`, admin, { config: { analitica: 'propia' } })).status;
    const casilla = (ws: string) =>
      registrarAceptacionesLegales(ws, { encargo: { id: 'encargo', titulo: 'Contrato', version: '1.2', url: 'https://nubimio.test/c' } as never }, { via: 'client_portal', ip: '', ua: '', nombre: '', userId: null, quoteId: null });
    const documento = (ws: string, estado: string, firmado: number | null) =>
      negocioRun(
        "INSERT INTO documentos (id, referencia, workspace_id, tipo, titulo, origen, estado, created_at, updated_at, firmado_at) VALUES (?, ?, ?, 'permiso_web', 'x', 'plantilla', ?, 1, 1, ?)",
        `doc_${ws}`, `DOC_${ws}`, ws, estado, firmado,
      );
    const publicadas = async () => {
      await medicionTick();
      return (JSON.parse(fs.readFileSync(path.join(carpeta, 'webs.json'), 'utf8')) as { webs: { id: string }[] }).webs.map((w) => w.id);
    };
    const visibles = async () => (await llamar('GET', '/api/analytics?days=7', admin)).json.sites.map((s: { id: string }) => s.id);

    it('no se puede activar si ha aceptado o firmado cualquier documento; un borrador no cuenta', async () => {
      const casos: [string, (ws: string) => void, number][] = [
        ['casilla', casilla, 409],
        ['firmado', (ws) => documento(ws, 'firmado', 1), 409],
        ['anulado', (ws) => documento(ws, 'anulado', 1), 409],
        ['archivado', (ws) => documento(ws, 'archivado', null), 409],
        ['borrador', (ws) => documento(ws, 'borrador', null), 200],
      ];
      for (const [slug, prepara, estado] of casos) {
        const c = conWeb(slug);
        prepara(c.ws);
        expect(await activar(c.web), slug).toBe(estado);
        deleteService(c.web);
      }
    });

    it('un contrato posterior, o pasar a la cuenta de un cliente, detiene la medición y oculta los datos', async () => {
      for (const [slug, cambia] of [
        ['luego-casilla', (c) => casilla(c.ws)],
        ['luego-firma', (c) => documento(c.ws, 'firmado', 1)],
        ['luego-cuenta', (c) => {
          const cliente = createWorkspaceRow('Con contrato').id;
          casilla(cliente);
          negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', cliente, c.proyecto);
        }],
      ] as [string, (c: ReturnType<typeof conWeb>) => void][]) {
        const c = conWeb(slug);
        expect(await activar(c.web), slug).toBe(200);
        expect(await publicadas(), slug).toContain(c.web);
        expect(await visibles(), slug).toContain(c.web);
        cambia(c);
        expect(await publicadas(), slug).not.toContain(c.web);
        expect(await visibles(), slug).not.toContain(c.web);
        for (const cola of ['', '/visits', '/visits.csv']) expect((await llamar('GET', `/api/analytics/${c.web}${cola}`, admin)).status, slug + cola).toBe(404);
        deleteService(c.web);
      }
    });
  });

  it('un estado del medidor que no es un fichero normal no detiene a Skyway: cuenta como sin noticias', async () => {
    execFileSync('mkfifo', [path.join(carpeta, 'estado.json')]);
    await medicionTick();
    expect(listAlerts().some((x) => x.type === 'medidor')).toBe(true);
    fs.rmSync(path.join(carpeta, 'estado.json'));
  });

  it('el medidor recibe la lista, con sus rutas; las que no cuentan visitas, tampoco miden esto', async () => {
    await medicionTick();
    const { webs } = JSON.parse(fs.readFileSync(path.join(carpeta, 'webs.json'), 'utf8')) as { webs: { id: string }[] };
    expect(webs.map((w) => w.id).sort()).toEqual([web.id, ajena.id].sort());
    expect(webs.find((w) => w.id === web.id)).toMatchObject({ hosts: ['nubimio.test', 'www.nubimio.test'], rutas: ['/', '/servicios'] });
  });

  it('Traefik lleva al medidor dos rutas exactas, cada una con su método, con topes y solo por HTTPS', async () => {
    const c = configuracionDeMedicion().http!;
    const routers = Object.values(c.routers!) as { rule: string; entryPoints: string[]; priority: number; middlewares: string[]; service: string }[];
    expect(routers).toHaveLength(4);
    const host = '(Host(`nubimio.test`) || Host(`www.nubimio.test`))';
    expect(routers.map((r) => r.rule)).toEqual(expect.arrayContaining([
      `${host} && Method(\`GET\`) && Path(\`/.nubimio/medir.js\`)`, `${host} && Method(\`POST\`) && Path(\`/.nubimio/m\`)`,
    ]));
    for (const r of routers) {
      expect(r).toMatchObject({ entryPoints: ['websecure'], service: 'skyway-medidor' });
      for (const m of r.middlewares) expect(c.middlewares).toHaveProperty(m);
    }
    expect(c.middlewares!['skyway-medidor-tope']).toEqual({ buffering: { maxRequestBodyBytes: 4096 } });
    const publicado = await app.inject({ url: '/api/traefik/mailway' });
    expect(publicado.json().http.services['skyway-medidor']).toEqual({ loadBalancer: { servers: [{ url: 'http://skyway-medidor:4010' }] } });
    expect(configuracionDeMedicion([])).toEqual({});
  });
});

describe('la prueba del permiso de cookies', () => {
  const activar = (id: string, token: string, valor = true) => llamar('PATCH', `/api/services/${id}`, token, { config: { pruebaCookies: valor } });

  it('la activa un administrador, también en la web de un cliente y sin analítica; solo abre su ruta', async () => {
    const cliente = createWorkspaceRow('Con mapa');
    const p = createProject('Con mapa', 'con-mapa', cliente.id);
    negocioRun('UPDATE projects SET workspace_id = ? WHERE id = ?', cliente.id, p.id);
    registrarAceptacionesLegales(cliente.id, { encargo: { id: 'encargo', titulo: 'Contrato', version: '1.2', url: 'https://nubimio.test/c' } as never }, { via: 'client_portal', ip: '', ua: '', nombre: '', userId: null, quoteId: null });
    const s = crear(p, 'web', 'mapa.test', { visitas: false });
    expect((await activar(web.id, duena)).status).toBe(403);
    expect((await activar(s.id, admin)).status).toBe(200);
    expect(websActivas().find((w) => w.id === s.id)).toEqual({ id: s.id, cuenta: cliente.id, hosts: ['mapa.test', 'www.mapa.test'], rutas: [], prueba: true, soloPrueba: true });
    const c = configuracionDeMedicion().http!;
    const suyos = (Object.values(c.routers!) as { rule: string; middlewares: string[] }[]).filter((r) => r.rule.includes('mapa.test'));
    expect(suyos).toEqual([expect.objectContaining({
      rule: '(Host(`mapa.test`) || Host(`www.mapa.test`)) && Method(`POST`) && Path(`/.nubimio/p`)',
      middlewares: ['skyway-medidor-ritmo', 'skyway-medidor-tope-prueba'],
    })]);
    expect(c.middlewares!['skyway-medidor-tope-prueba']).toEqual({ buffering: { maxRequestBodyBytes: 8192 } });
    // Sin analítica completa, no hay nada que ver en ella.
    expect((await llamar('GET', `/api/analytics/${s.id}`, admin)).status).toBe(404);

    const texto = 'Con su permiso, esta web muestra el mapa de Google.';
    const n = 'c'.repeat(32);
    const prueba = new PruebaCookies(almacen()!, () => false);
    const envio = { web: websActivas().find((w) => w.id === s.id)!, host: 'mapa.test', ip: '1.1.1.1' };
    prueba.recibir({ ...envio, cuerpo: JSON.stringify({ t: 'si', n, v: huellaDe(texto), o: ['externo'] }) });
    const ver = (token: string, q = '') => llamar('GET', `/api/analytics/${s.id}/consents${q}`, token);
    const fecha = expect.stringMatching(/^\d{4}-/);
    const version = { version: huellaDe(texto), domains: ['mapa.test'], consents: 1, withdrawn: 0, first: fecha, last: fecha, text: null };
    expect((await ver(admin)).json).toEqual({ recording: true, versions: [version] });
    prueba.recibir({ ...envio, cuerpo: JSON.stringify({ t: 'texto', v: huellaDe(texto), x: texto }) });
    prueba.recibir({ ...envio, cuerpo: JSON.stringify({ t: 'no', n }) });
    // Desactivado, lo guardado se sigue pudiendo consultar.
    expect((await activar(s.id, admin, false)).status).toBe(200);
    expect(websActivas().some((w) => w.id === s.id)).toBe(false);
    expect((await ver(admin)).json).toEqual({ recording: false, versions: [{ ...version, withdrawn: 1, text: texto }] });
    expect((await ver(admin, `?number=${n}`)).json).toEqual({ consent: { domain: 'mapa.test', version: huellaDe(texto), options: ['externo'], once: false, at: fecha, withdrawnAt: fecha } });
    expect((await ver(admin, `?number=${'d'.repeat(32)}`)).status).toBe(404);
    expect((await ver(admin, '?number=x')).status).toBe(400);
    expect((await ver(duena)).status).toBe(403);
    expect((await ver('')).status).toBe(401);
    // Sin la web, la cuenta sigue respondiendo de esos permisos.
    deleteService(s.id);
    await medicionTick();
    expect((await ver(admin)).json).toEqual({ recording: false, versions: [{ ...version, withdrawn: 1, text: texto }] });
    expect((await ver(admin, `?number=${n}`)).json.consent.domain).toBe('mapa.test');
    expect((await ver(duena)).status).toBe(403);
    expect((await llamar('GET', '/api/analytics/svc_ninguna/consents', admin)).status).toBe(404);
  });

  it('al terminar la cuenta se borran las suyas y queda el recuento; las de Nubimio se conservan', async () => {
    const prueba = new PruebaCookies(almacen()!, () => false);
    let i = 0;
    const guardar = (id: string, cuenta: string | null, at = Date.now()) =>
      prueba.recibir({ web: { id, cuenta, hosts: [], rutas: [] }, host: `${id}.test`, ip: '1.1.1.1', cuerpo: JSON.stringify({ t: 'si', n: `e${(i += 1)}`.padEnd(32, '0'), v: 'a'.repeat(16), o: ['externo'] }) }, at);
    const recuentos = () => negocioAll<{ target_id: string; detail: string }>("SELECT target_id, detail FROM audit_log WHERE action = 'pruebas_cookies_borradas' ORDER BY rowid");
    const [borrada, suprimida, activa] = ['Borrada', 'Suprimida', 'Activa'].map((n) => createWorkspaceRow(n).id);
    guardar('svc_borrada', borrada);
    guardar('svc_suprimida', suprimida, Date.UTC(2026, 0, 2));
    guardar('svc_activa', activa);
    guardar('svc_propia', null);
    const suprimir = (estado: string, hecha: number | null) =>
      negocioRun(
        "INSERT INTO supresiones (id, workspace_id, estado, nombre, via, entrega, pedida_por, created_at, hecha_at) VALUES (?, ?, ?, 'x', 'fin_contrato', 'x', 'x', 1, ?)",
        `sup_${estado}`, suprimida, estado, hecha,
      );
    const quedan = () => ['svc_borrada', 'svc_suprimida', 'svc_activa', 'svc_propia'].map((w) => existe('pruebas_cookies', w));
    suprimir('pendiente', null);
    await medicionTick();
    expect([quedan(), recuentos()]).toEqual([[1, 1, 1, 1], []]);

    deleteWorkspace(borrada);
    // Con facturas la cuenta sigue, sin datos; lo posterior a la supresión es de un contrato nuevo.
    suprimir('hecha', Date.UTC(2026, 0, 3));
    guardar('svc_suprimida', suprimida);
    await medicionTick();
    expect(quedan()).toEqual([0, 1, 1, 1]);
    expect(recuentos().map((r) => r.target_id).sort()).toEqual([borrada, suprimida].sort());
    expect(recuentos().find((r) => r.target_id === suprimida)!.detail).toBe('svc_suprimida.test: 1 permisos, 0 retirados, del 2026-01-02 al 2026-01-02. Versiones (1): aaaaaaaaaaaaaaaa');
    await medicionTick();
    expect(recuentos()).toHaveLength(2);
  });

  it('avisa a la administración de las webs que han llegado a su máximo, y retira el aviso después', async () => {
    const estado = (enTope: unknown) => fs.writeFileSync(path.join(carpeta, 'estado.json'), JSON.stringify({ at: Date.now(), lleno: false, enTope }));
    const abiertas = () => listAlerts().filter((x) => x.title.startsWith('Hay permisos de cookies sin guardar') && !x.resolved_at);
    estado([web.id, 'svc_inventado', 7]);
    await medicionTick();
    expect(abiertas().map((x) => x.message)).toEqual([expect.stringContaining('en: www.nubimio.test.')]);
    estado('x');
    await medicionTick();
    expect(abiertas()).toEqual([]);
    fs.rmSync(path.join(carpeta, 'estado.json'));
  });
});

describe('quién ve los datos', () => {
  it('cada persona, los de sus proyectos; sin sesión, nadie', async () => {
    visitar(web.id);
    visitar(ajena.id);
    const ids = async (t: string) => (await llamar('GET', '/api/analytics?days=7', t)).json.sites.map((s: { id: string }) => s.id).sort();
    expect(await ids(admin)).toEqual([web.id, ajena.id].sort());
    expect(await ids(duena)).toEqual([web.id]);
    for (const cola of ['', '/visits', '/visits.csv']) {
      expect((await llamar('GET', `/api/analytics/${web.id}${cola}`, duena)).status, cola).toBe(200);
      expect((await llamar('GET', `/api/analytics/${ajena.id}${cola}`, duena)).status, cola).toBe(403);
      expect((await llamar('GET', `/api/analytics/${web.id}${cola}`, '')).status, cola).toBe(401);
      expect((await llamar('GET', `/api/analytics/${web.id}${cola}?days=0`, admin)).status, cola).toBe(400);
    }
    expect((await llamar('GET', `/api/analytics/${web.id}?days=7`, duena)).json.site).toMatchObject({ domain: 'www.nubimio.test', total: { visitors: 1, visits: 1 }, consent: { accepted: 1 } });
  });

  it('el recuento de una web dice si tiene también la analítica completa', async () => {
    expect((await llamar('GET', `/api/visits/${web.id}`, duena)).json.site.analytics).toBe(true);
    const sin = [...websQueMiden([pA])].find((s) => s.slug === 'sin')!;
    expect((await llamar('GET', `/api/visits/${sin.id}`, duena)).json.site.analytics).toBe(false);
  });

  it('una web que deja de medir deja de enseñarse', async () => {
    updateService(web.id, web.name, web.config);
    expect((await llamar('GET', `/api/analytics/${web.id}`, admin)).status).toBe(404);
    updateService(web.id, web.name, { ...web.config, analitica: 'propia' } as never);
  });

  it('los datos de una persona, por su número y solo un administrador; al borrarlos queda la prueba', async () => {
    const url = `/api/analytics/${web.id}/visitors/${visitar(web.id)}`;
    expect((await llamar('GET', url, duena)).status).toBe(403);
    expect((await llamar('GET', url, admin)).json.visitas).toHaveLength(1);
    expect((await llamar('GET', url.replace(web.id, ajena.id), admin)).status).toBe(404);
    expect((await llamar('DELETE', url, admin)).status).toBe(200);
    const despues = (await llamar('GET', url, admin)).json;
    expect(despues.visitas).toEqual([]);
    expect(despues.permiso.retirado_at).toEqual(expect.any(Number));
  });
});

describe('las consultas van en otro hilo', () => {
  it('el panel sigue atendiendo mientras se calcula', async () => {
    // Una visita con muchos pasos repetida: basta con que la consulta tarde algo.
    const { recorridos } = almacen()!;
    const columnas = (recorridos.prepare('PRAGMA table_info(visitas)').all() as { name: string }[]).map((c) => c.name).filter((c) => c !== 'id').join(', ');
    recorridos.exec(`INSERT INTO visitas (${columnas}) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40000) SELECT ${columnas} FROM n, (SELECT * FROM visitas WHERE web = '${web.id}' LIMIT 1)`);
    let vueltas = 0;
    let parado = 0;
    let antes = performance.now();
    const reloj = setInterval(() => {
      const ahora = performance.now();
      parado = Math.max(parado, ahora - antes);
      antes = ahora;
      vueltas += 1;
    }, 2);
    const inicio = performance.now();
    const d = await consultor.consultar('detalle', web.id, 366);
    const total = performance.now() - inicio;
    clearInterval(reloj);
    recorridos.exec('DELETE FROM visitas WHERE id NOT IN (SELECT visita FROM pasos)');
    expect(d.total.visits).toBeGreaterThan(40_000);
    expect(vueltas).toBeGreaterThan(5);
    expect(parado).toBeLessThan(total / 2);
  });

  it('pasado el plazo responde que elijas un periodo más corto, y la siguiente funciona; con demasiadas en espera, 503', async () => {
    const plazo = TOPES.consultaMs;
    // Sin hilo en marcha: uno ya listo puede responder antes que un plazo de 0 ms.
    await consultor.cerrar();
    TOPES.consultaMs = 0;
    const r = await llamar('GET', `/api/analytics/${web.id}`, admin);
    TOPES.consultaMs = plazo;
    expect([r.status, r.json.error]).toEqual([503, 'La consulta tarda demasiado. Elige un periodo más corto.']);
    expect((await llamar('GET', `/api/analytics/${web.id}`, admin)).status).toBe(200);

    const otro = new Consultor(carpeta);
    const todas = await Promise.allSettled(Array.from({ length: TOPES.consultasEnEspera + 2 }, () => otro.consultar('visitas', web.id, 7, 1)));
    await otro.cerrar();
    expect(todas.filter((t) => t.status === 'rejected')).toHaveLength(2);
  });

  it('un hilo que no puede arrancar da un error y no deja nada colgado', async () => {
    const roto = new Consultor(path.join(carpeta, 'no-existe'));
    for (let i = 0; i < 2; i++) await expect(roto.consultar('visitas', web.id, 7, 1)).rejects.toThrow('No se han podido leer');
  });
});

it('al eliminar una web se borran sus visitas y se conserva la prueba de sus permisos; nada cambia en las demás', async () => {
  expect([existe('visitas', ajena.id), existe('permisos', ajena.id), existe('totales_dia', ajena.id)]).toEqual([1, 1, 1]);
  const antes = existe('visitas', web.id);
  await medicionTick();
  deleteService(ajena.id);
  await medicionTick();
  expect([existe('visitas', ajena.id), existe('permisos', ajena.id), existe('totales_dia', ajena.id)]).toEqual([0, 1, 0]);
  const { numero, dominio } = almacen()!.medicion.prepare('SELECT numero, dominio FROM permisos WHERE web = ?').get(ajena.id) as { numero: string; dominio: string };
  expect(dominio).toBe('www.otra.test');
  expect((await llamar('GET', `/api/analytics/${ajena.id}/consents?number=${numero}`, admin)).json.consent).toMatchObject({ domain: 'www.otra.test', options: ['analitica'] });
  expect(existe('visitas', web.id)).toBe(antes);
});
