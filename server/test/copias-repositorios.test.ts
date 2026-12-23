/**
 * El código de las webs en la copia externa (`copiasrepositorios.ts` y
 * `deploy/paqueterepo.ts`).
 *
 * - El paquete, con git de verdad contra un GitHub de mentira por HTTPS
 *   (`git http-backend`): lleva toda la historia, pide la credencial y no la
 *   deja en ningún sitio; vacío, sin acceso, demasiado grande o sin sitio.
 * - Con qué conexión: solo la del operador, nunca la de un cliente.
 * - La lista de otros repositorios: sesión de navegador, forma y acceso.
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { hashPassword } from '../src/util';
import { guardarRepositoriosAdicionales, repositoriosAdicionales } from '../src/copiasrepositorios';
import {
  closeDb,
  createProject,
  createService,
  createUser,
  createWorkspaceRow,
  initDb,
  insertGithubConnector,
  listAudit,
  setSetting,
  upsertGithubInstallation,
} from '../src/db';
import { empaquetarRepositorio, PREFIJO_TEMPORAL } from '../src/deploy/paqueterepo';
import { ejecutarCopias } from '../src/tools/copias';
import type { GitConfig, ProjectRow } from '../src/types';

const TOKEN = 'ghs_tokenDePrueba0123456789';
const real = vi.hoisted(() => ({ usar: true, pedidos: [] as { url: string; token: string | null; bytes: number }[] }));
vi.mock('../src/deploy/paqueterepo', async (original) => {
  const m = await original<typeof import('../src/deploy/paqueterepo')>();
  return {
    ...m,
    // La segunda mitad mira qué se pide descargar, sin descargarlo.
    empaquetarRepositorio: async (o: Parameters<typeof m.empaquetarRepositorio>[0]) =>
      real.usar ? m.empaquetarRepositorio(o) : void real.pedidos.push({ url: o.url, token: o.token, bytes: o.bytes }),
  };
});
vi.mock('../src/github/app', async (original) => ({
  ...(await original<typeof import('../src/github/app')>()),
  installationToken: async (n: number) => `token-de-la-instalacion-${n}`,
}));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prueba-repositorios-'));
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, '-c', 'user.email=p@p', '-c', 'user.name=p', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

afterAll(() => {
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('el paquete de un repositorio', () => {
  let servidor: https.Server;
  let base = '';
  let peticiones: (string | undefined)[] = [];
  let cabeza = '';
  let n = 0;
  const restos = () => fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith(PREFIJO_TEMPORAL));

  /** Empaqueta y devuelve la ruta del fichero. */
  async function paquete(repo: string, extra: Partial<Parameters<typeof empaquetarRepositorio>[0]> = {}): Promise<string> {
    const fichero = path.join(tmp, `salida-${n++}.bundle`);
    const salida = fs.openSync(fichero, 'w');
    try {
      await empaquetarRepositorio({ url: `${base}/${repo}`, token: TOKEN, bytes: 1000, salida, libreMinimo: 0, ...extra });
    } finally {
      fs.closeSync(salida);
    }
    return fichero;
  }

  beforeAll(async () => {
    const cert = path.join(tmp, 'cert.pem');
    const clave = path.join(tmp, 'clave.pem');
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', clave, '-out', cert, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
      { stdio: 'ignore' },
    );
    vi.stubEnv('GIT_SSL_CAINFO', cert);
    vi.stubEnv('NO_PROXY', 'localhost');
    vi.stubEnv('no_proxy', 'localhost');

    const raiz = path.join(tmp, 'github');
    const trabajo = path.join(tmp, 'trabajo');
    fs.mkdirSync(raiz);
    execFileSync('git', ['init', '-q', '-b', 'main', trabajo]);
    git(trabajo, 'commit', '-q', '--allow-empty', '-m', 'uno');
    git(trabajo, 'tag', 'v1');
    git(trabajo, 'commit', '-q', '--allow-empty', '-m', 'dos');
    cabeza = git(trabajo, 'rev-parse', 'HEAD');
    git(trabajo, 'checkout', '-q', '-b', 'otra');
    fs.writeFileSync(path.join(trabajo, 'azar.bin'), crypto.randomBytes(300_000));
    git(trabajo, 'add', '-A');
    git(trabajo, 'commit', '-q', '-m', 'tres');
    git(trabajo, 'checkout', '-q', 'main');
    execFileSync('git', ['clone', '-q', '--bare', trabajo, path.join(raiz, 'web.git')], { stdio: 'ignore' });
    execFileSync('git', ['init', '-q', '--bare', path.join(raiz, 'vacio.git')]);

    servidor = https.createServer({ key: fs.readFileSync(clave), cert: fs.readFileSync(cert) }, (req, res) => {
      peticiones.push(req.headers.authorization);
      if (req.headers.authorization !== `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' }).end();
        return;
      }
      const u = new URL(req.url!, 'https://localhost');
      const cgi = spawn('git', ['http-backend'], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: raiz,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: u.pathname,
          QUERY_STRING: u.search.slice(1),
          REQUEST_METHOD: req.method!,
          CONTENT_TYPE: req.headers['content-type'] ?? '',
          HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
          HTTP_GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
        },
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      req.pipe(cgi.stdin);
      const trozos: Buffer[] = [];
      cgi.stdout.on('data', (d) => trozos.push(d));
      cgi.on('close', () => {
        const todo = Buffer.concat(trozos);
        const corte = todo.indexOf('\r\n\r\n');
        const cabeceras = Object.fromEntries(todo.subarray(0, corte).toString().split('\r\n').map((l) => l.split(/: (.*)/s).slice(0, 2)));
        const { Status: estado, ...resto } = cabeceras;
        res.writeHead(estado ? parseInt(estado, 10) : 200, resto).end(todo.subarray(corte + 4));
      });
    });
    await new Promise<void>((r) => servidor.listen(0, 'localhost', r));
    base = `https://localhost:${(servidor.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    real.usar = true;
    peticiones = [];
  });
  afterEach(() => expect(restos()).toEqual([]));
  afterAll(async () => {
    vi.unstubAllEnvs();
    await new Promise((r) => servidor.close(r));
  });

  it('lleva todas las ramas, las etiquetas y la historia, y se clona sin GitHub', async () => {
    const fichero = await paquete('web.git');
    const destino = path.join(tmp, 'recuperado');
    execFileSync('git', ['clone', '-q', fichero, destino], { stdio: 'ignore' });
    expect(git(destino, 'rev-parse', 'HEAD')).toBe(cabeza);
    expect(git(destino, 'log', '--format=%s', 'origin/otra').split('\n')).toEqual(['tres', 'dos', 'uno']);
    expect(git(destino, 'tag')).toBe('v1');
  });

  it('el token no queda en el paquete, y el mismo contenido da el mismo fichero', async () => {
    const [uno, dos] = [fs.readFileSync(await paquete('web.git')), fs.readFileSync(await paquete('web.git'))];
    for (const secreto of [TOKEN, Buffer.from(`x-access-token:${TOKEN}`).toString('base64')]) expect(uno.includes(secreto)).toBe(false);
    expect(uno.equals(dos)).toBe(true);
  });

  it('un token sin acceso, un repositorio que no existe y uno vacío se explican sin repetir la credencial', async () => {
    const malo = 'ghs_otroTokenQueNoVale';
    const errores = await Promise.all(
      [paquete('web.git', { token: malo }), paquete('no-existe.git'), paquete('vacio.git')].map((p) => p.then(() => 'sin error', (e: Error) => e.message)),
    );
    expect(errores[0]).toBe('No se ha podido descargar el repositorio: no existe o la conexión de GitHub no tiene acceso.');
    expect(errores[1]).toBe(errores[0]);
    expect(errores[2]).toBe('No se ha podido empaquetar el repositorio: está vacío.');
    for (const e of errores) expect(e).not.toContain('ghs_');
  });

  it('mira el tamaño y el sitio libre antes de pedir nada, y también lo que llega', async () => {
    await expect(paquete('web.git', { bytes: 3 * 1024 ** 3 })).rejects.toThrow('ocupa 3072 MB y el máximo es 2048 MB');
    await expect(paquete('web.git', { libreMinimo: Number.MAX_SAFE_INTEGER })).rejects.toThrow('No hay sitio en el disco');
    expect(peticiones).toEqual([]);
    await expect(paquete('web.git', { tope: 100_000 })).rejects.toThrow(/ocupa/);
  });

  it('solo HTTPS y sin credenciales en la dirección', async () => {
    for (const url of ['http://localhost/web.git', 'file:///etc', 'https://yo:clave@localhost/web.git', 'ext::sh -c id']) {
      await expect(empaquetarRepositorio({ url, token: null, bytes: 1 }), url).rejects.toThrow();
    }
    expect(peticiones).toEqual([]);
  });

  it('retira lo que dejó un proceso cortado', async () => {
    const viejo = fs.mkdtempSync(path.join(os.tmpdir(), PREFIJO_TEMPORAL));
    fs.utimesSync(viejo, new Date(0), new Date(0));
    await paquete('web.git');
    expect(fs.existsSync(viejo)).toBe(false);
  });
});

describe('qué repositorios se guardan y con qué conexión', () => {
  let app: FastifyInstance;
  let cookie = '';
  let tokenAdmin = '';
  let cliente: ProjectRow;
  let operador: ProjectRow;
  const ORIGEN = { origin: 'http://localhost', host: 'localhost' };
  let slug = 0;

  const servicio = (p: ProjectRow, cfg: Partial<GitConfig>) =>
    createService(p.id, `web-${++slug}`, `web-${slug}`, 'git', {
      repoUrl: 'https://github.com/operador/web',
      branch: 'main',
      port: 3000,
      domains: [],
      webhookSecret: 'x',
      ...cfg,
    } as GitConfig);

  async function herramienta(...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    real.pedidos = [];
    const codigo = await ejecutarCopias(args, { out: (l) => out.push(l), err: (l) => err.push(l) });
    return { codigo, out, err: err.join('\n') };
  }

  const conector = (creadoPor: string) =>
    insertGithubConnector({ project_id: cliente.id, name: 'c', token: 'ghp_delConector', gh_login: 'x', token_type: 'classic', created_by: creadoPor }).id;

  beforeAll(async () => {
    real.usar = false;
    initDb();
    vi.stubGlobal('fetch', async (url: string) => {
      const ruta = new URL(String(url)).pathname;
      if (ruta === '/repos/operador/no-esta') return new Response('{}', { status: 404 });
      const nombre = ruta.replace('/repos/', '');
      return new Response(JSON.stringify({ full_name: nombre, private: true, size: 50 }), { status: 200 });
    });
    app = buildApp();
    await app.ready();
    const alta = await app.inject({ method: 'POST', url: '/api/auth/setup', headers: ORIGEN, payload: { email: 'admin@example.com', password: 'contraseña-larga-1' } });
    cookie = String(alta.headers['set-cookie']).split(';')[0];
    const t = await app.inject({ method: 'POST', url: '/api/tokens', headers: { cookie, ...ORIGEN }, payload: { name: 'prueba' } });
    tokenAdmin = t.json().token;
    const ws = createWorkspaceRow('Cliente', { cpu_cores: 8, memory_mb: 8192, max_services: 50, max_projects: 5, notes: '' });
    cliente = createProject('Web del cliente', 'web-cliente', null, ws.id);
    operador = createProject('Nubimio', 'nubimio');
    createUser('cliente@example.com', hashPassword('contraseña1'), 'owner', ws.id);
    upsertGithubInstallation({ installation_id: 7, account_login: 'Operador', account_type: 'User', repo_selection: 'all', project_id: null, created_by: 'admin@example.com', suspended: false });
    upsertGithubInstallation({ installation_id: 8, account_login: 'otra-cuenta', account_type: 'User', repo_selection: 'all', project_id: cliente.id, created_by: 'cliente@example.com', suspended: false });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await app.close();
  });

  it('la web de la empresa, con la aplicación de GitHub del operador', async () => {
    const r = await herramienta('repositorio', servicio(operador, {}).id);
    expect(r).toEqual({ codigo: 0, out: [], err: '' });
    expect(real.pedidos).toEqual([{ url: 'https://github.com/operador/web.git', token: 'token-de-la-instalacion-7', bytes: 51_200 }]);
  });

  it('la web de un cliente, solo si la descarga la administración', async () => {
    const deAdmin = await herramienta('repositorio', servicio(cliente, { origenAdmin: true }).id);
    expect(deAdmin.codigo).toBe(0);
    expect(real.pedidos[0].token).toBe('token-de-la-instalacion-7');
    const conectorAdmin = await herramienta('repositorio', servicio(cliente, { connectorId: conector('admin@example.com · token:x') }).id);
    expect(conectorAdmin.codigo).toBe(0);
    expect(real.pedidos[0].token).toBe('ghp_delConector');
  });

  it('nunca con la cuenta de GitHub que conectó el cliente, ni lo que puso él', async () => {
    const casos: Partial<GitConfig>[] = [
      { connectorId: conector('cliente@example.com') },
      { connectorId: conector('ya-no-existe@example.com') },
      { repoUrl: 'https://github.com/otra-cuenta/web' }, // su instalación de la aplicación
      { repoUrl: 'https://github.com/alguien/publico' }, // público, sin credencial
      { repoUrl: 'https://gitlab.com/operador/web', origenAdmin: true },
      { repoUrl: 'https://yo:secreto@github.com/operador/web', origenAdmin: true },
    ];
    for (const cfg of casos) {
      const r = await herramienta('repositorio', servicio(cliente, cfg).id);
      expect(r.codigo, JSON.stringify(cfg)).toBe(3);
      expect(r.err).toContain('su código no se guarda en la copia');
      expect(r.err).not.toContain('secreto');
      expect(real.pedidos).toEqual([]);
    }
  });

  it('el inventario dice de qué repositorio sale cada servicio, sin credenciales', async () => {
    servicio(operador, { repoUrl: 'operador/atajo.git' });
    guardarRepositoriosAdicionales(['operador/herramientas']);
    const inv = JSON.parse((await herramienta('inventario')).out[0]);
    const repos = inv.proyectos.flatMap((p: { servicios: { repositorio: string | null }[] }) => p.servicios.map((s) => s.repositorio));
    expect(repos).toContain('operador/web');
    expect(repos).toContain('operador/atajo');
    expect(repos).toContain(null);
    expect(inv.repositorios).toEqual(['operador/herramientas']);
    expect(JSON.stringify(inv)).not.toContain('secreto');
  });

  it('los otros repositorios, solo los de la lista y solo con la conexión del operador', async () => {
    guardarRepositoriosAdicionales(['Operador/Herramientas', 'otra-cuenta/cosa']);
    expect((await herramienta('repositorio', 'operador/herramientas')).codigo).toBe(0);
    expect(real.pedidos[0]).toMatchObject({ url: 'https://github.com/Operador/Herramientas.git', token: 'token-de-la-instalacion-7' });
    // La instalación de esa cuenta es la del cliente: no se usa.
    expect((await herramienta('repositorio', 'otra-cuenta/cosa')).codigo).toBe(0);
    expect(real.pedidos[0].token).toBeNull();
    const fuera = await herramienta('repositorio', 'operador/otro');
    expect(fuera.codigo).toBe(1);
    expect(fuera.err).toContain('no está en la lista');
  });

  it('un ajuste ilegible no detiene la copia', () => {
    for (const v of ['{', '"x"', '["../../etc"]', '["a/.."]', '["-x/y"]']) {
      setSetting('copiasRepositorios', v);
      expect(repositoriosAdicionales(), v).toEqual([]);
    }
  });

  describe('la lista del panel', () => {
    const guardar = (repositorios: unknown, headers: Record<string, string> = { cookie }) =>
      app.inject({ method: 'PUT', url: '/api/system/copias-externas/repositorios', headers: { ...ORIGEN, ...headers }, payload: { repositorios } as object });

    beforeEach(() => guardarRepositoriosAdicionales([]));

    it('se guarda con la sesión del navegador, sin repetidos, y queda en la auditoría', async () => {
      const r = await guardar([' operador/uno ', 'Operador/Uno', 'operador/dos']);
      expect(r.json()).toEqual({ ok: true, repositorios: ['Operador/Uno', 'operador/dos'] });
      expect((await guardar(['operador/dos'])).statusCode).toBe(200);
      const g = await app.inject({ method: 'GET', url: '/api/system/copias-externas', headers: { cookie } });
      expect(g.json().repositorios).toEqual(['operador/dos']);
      const detalles = listAudit({ action: 'copias_externas_repositorios' }).map((a) => a.detail);
      expect(detalles).toEqual(expect.arrayContaining(['añadido Operador/Uno · añadido operador/dos', 'quitado Operador/Uno']));
    });

    it('un token de API no puede cambiarla', async () => {
      expect((await guardar(['operador/uno'], { authorization: `Bearer ${tokenAdmin}` })).statusCode).toBe(403);
      expect((await guardar(['operador/uno'], {})).statusCode).toBe(401);
      expect(repositoriosAdicionales()).toEqual([]);
    });

    it('rechaza lo que no es propietario/repositorio y lo que no se puede leer', async () => {
      for (const malo of ['suelto', 'https://github.com/operador/uno', 'a/b/c', 'a/..', '-a/b', 'a/b c', '$(id)/x']) {
        expect((await guardar([malo])).statusCode, malo).toBe(400);
      }
      const r = await guardar(['operador/no-esta']);
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe('operador/no-esta: El repositorio no existe o la conexión de GitHub no tiene acceso.');
      expect(repositoriosAdicionales()).toEqual([]);
    });
  });
});
