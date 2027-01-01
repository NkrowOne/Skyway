/**
 * Llevar un proyecto a otro Skyway (`trasladoproyecto.ts` y `tools/mudanza.ts`),
 * con dos servidores de verdad en el mismo proceso: cada uno con sus módulos, su
 * base y sus claves de cifrado.
 *
 * - Ida: identificadores, variables, versión en marcha, credenciales y ajustes
 *   que faltan; nada de lo que llega puede arrancar hasta abrirlo.
 * - Repetir, volver con lo cambiado en el otro lado y no pisar lo que está en
 *   marcha. Un conflicto no deja nada a medias.
 * - Mientras lo atiende otro servidor, ni un commit, ni «Desplegar», ni
 *   «Iniciar» lo ponen en marcha aquí.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitConfig, ImageConfig, ServiceConfig } from '../src/types';

/** `espera`: mientras no se resuelve, un despliegue de repositorio no termina de descargar el código. */
const m = vi.hoisted(() => ({ heads: {} as Record<string, string>, espera: null as Promise<void> | null }));
vi.mock('../src/deploy/builder', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/deploy/builder')>()),
  remoteHeadSha: vi.fn(async (repoUrl: string) => m.heads[repoUrl] ?? null),
  cloneRepo: vi.fn(async () => {
    await m.espera;
    throw new Error('Sin red en las pruebas');
  }),
}));
vi.mock('../src/docker/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/docker/client')>()),
  dockerAvailable: async () => true,
}));

const carpetas: string[] = [];
const abiertos: { closeDb: () => void }[] = [];

/** Un servidor nuevo: carpeta de datos propia y módulos recién importados. */
async function servidor(nombre: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `skyway-${nombre}-`));
  carpetas.push(dir);
  process.env.DATA_DIR = dir;
  vi.resetModules();
  const db = await import('../src/db');
  db.initDb();
  abiertos.push(db);
  const s = {
    dir,
    db,
    secretos: await import('../src/ajustessecretos'),
    marca: await import('../src/enotroservidor'),
    deployer: await import('../src/deploy/deployer'),
    servicios: await import('../src/routes/services'),
    autodeploy: await import('../src/autodeploy'),
    ia: await import('../src/projectai'),
    gateway: await import('../src/aigateway'),
    sso: await import('../src/sso'),
    herramienta: await import('../src/tools/mudanza'),
  };
  return {
    ...s,
    async mudanza(argv: string[], entrada = '', aPantalla = false) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await s.herramienta.ejecutarMudanza(argv, {
        out: (l) => out.push(l), err: (l) => err.push(l), leerEntrada: async () => entrada, aPantalla,
      });
      return { code, err: err.join('\n'), out: out.join('\n'), res: out.length ? JSON.parse(out[0]) : null };
    },
  };
}
type Servidor = Awaited<ReturnType<typeof servidor>>;

const git = (repo: string, domains: string[], mas: Partial<GitConfig> = {}): GitConfig => ({
  repoUrl: `https://git.example.com/acme/${repo}.git`, branch: 'main', port: 3000, domains, webhookSecret: 'w', ...mas,
});

/** El servidor de origen, con un proyecto que tiene un servicio de cada clase. */
async function origen() {
  const a = await servidor('origen');
  const { db } = a;
  db.setSetting('serverIp', '198.51.100.7');
  a.secretos.guardarSecreto('githubToken', 'ghp_del_origen');
  a.secretos.guardarSecreto('stripeSecretKey', 'sk_del_negocio');
  a.secretos.guardarSecreto('alertTelegramToken', '123:bot');
  db.setSetting('alertTelegramChat', '42');
  const p = db.createProject('Tienda', 'tienda');
  db.setProjectVars(p.id, { MONEDA: 'EUR' });
  const web = db.createService(p.id, 'Web', 'web', 'git', git('web', ['tienda.es', 'www.tienda.es']));
  const bd = db.createService(p.id, 'Base', 'base', 'database', { template: 'postgres', version: '16' } as ServiceConfig);
  const folleto = db.createService(p.id, 'Folleto', 'folleto', 'image', {
    image: 'nginx:1.27', domains: ['folleto.tienda.es'], staticSite: {},
  } as unknown as ImageConfig);
  const parado = db.createService(p.id, 'Antiguo', 'antiguo', 'git', git('antiguo', []));
  db.setEnv(web.id, { DATABASE_URL: '${{Base.DATABASE_URL}}', CLAVE: 'con "comillas"\ny salto' });
  db.setEnv(bd.id, { POSTGRES_PASSWORD: 'p' });
  db.saveSiteAccess({ service_id: folleto.id, username: 'folleto-1', secret_hash: 'hash', created_by: null });
  db.setServiceStopped(parado.id, true);
  const d = db.createDeployment(web.id, 'manual');
  db.updateDeployment(d.id, { status: 'success', commit_sha: 'a'.repeat(40), image_tag: `skyway/${web.id}:aaa`, finished_at: Date.now() });
  db.insertGithubConnector({ project_id: p.id, name: 'acme', token: 'ghp_conector', gh_login: 'acme', token_type: 'pat', created_by: 'a@b.es' });
  return { a, p, web, bd, folleto, parado, dep: d.id };
}

const llevar = async (desde: Servidor, hacia: Servidor, slug = 'tienda') => {
  const { res, code, err, out } = await desde.mudanza(['exportar', '--pieza', `proyecto:${slug}`]);
  expect({ code, err }).toEqual({ code: 0, err: '' });
  expect(res.proyecto.slug).toBe(slug);
  return hacia.mudanza(['importar'], out);
};

beforeEach(() => {
  m.heads = {};
  m.espera = null;
});
afterAll(() => {
  for (const db of abiertos) db.closeDb();
  for (const dir of carpetas) fs.rmSync(dir, { recursive: true, force: true });
});

describe('llevar un proyecto a otro servidor', () => {
  it('llega entero, con sus identificadores, y sin arrancar nada', async () => {
    const { a, p, web, bd, folleto, parado, dep } = await origen();
    const b = await servidor('destino');
    b.db.setSetting('alertTelegramToken', 'el-de-aqui');

    const { code, res, err } = await llevar(a, b);
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(res).toMatchObject({ proyecto: { id: p.id, slug: 'tienda', nombre: 'Tienda' }, nuevo: true });
    expect(res.servicios).toEqual([
      { id: web.id, nombre: 'Web', slug: 'web', tipo: 'git', detenido: false, estatica: false, despliegue: { id: dep, imagen: `skyway/${web.id}:aaa` } },
      { id: bd.id, nombre: 'Base', slug: 'base', tipo: 'database', detenido: false, estatica: false, despliegue: null },
      { id: folleto.id, nombre: 'Folleto', slug: 'folleto', tipo: 'image', detenido: false, estatica: true, despliegue: null },
      { id: parado.id, nombre: 'Antiguo', slug: 'antiguo', tipo: 'git', detenido: true, estatica: false, despliegue: null },
    ]);
    expect(res.avisos.join()).toContain('«Antiguo» no tiene ninguna versión guardada');

    expect(b.db.getProjectVars(p.id)).toEqual({ MONEDA: 'EUR' });
    expect(b.db.getEnv(web.id)).toEqual(a.db.getEnv(web.id));
    expect(b.db.getEnv(bd.id)).toEqual({ POSTGRES_PASSWORD: 'p' });
    expect(b.db.getService(web.id)).toMatchObject({ created_at: web.created_at, config: git('web', ['tienda.es', 'www.tienda.es']) });
    expect(b.db.lastSuccessfulDeployment(web.id)).toMatchObject({ id: dep, commit_sha: 'a'.repeat(40) });
    expect(b.db.getSiteAccess(folleto.id)).toMatchObject({ username: 'folleto-1', secret_hash: 'hash' });
    expect(b.db.listGithubConnectors(p.id)).toMatchObject([{ name: 'acme', token: 'ghp_conector' }]);

    // Cada servidor cifra con su clave, y del negocio no viaja nada.
    expect(b.secretos.leerSecreto('githubToken')).toBe('ghp_del_origen');
    expect(b.db.getSetting('githubToken')).not.toBe(a.db.getSetting('githubToken'));
    expect(b.db.getSetting('stripeSecretKey')).toBeNull();
    // Los avisos por Telegram ya tenían aquí los suyos: ni el bot ni el chat cambian.
    expect(b.db.getSetting('alertTelegramToken')).toBe('el-de-aqui');
    expect(b.db.getSetting('alertTelegramChat')).toBeNull();
    expect(res.ajustes).toEqual(['token de GitHub']);

    // «Desplegar» no arranca nada hasta abrir el proyecto; después, sí.
    const antes = b.deployer.triggerDeploy(web.id, 'manual');
    expect(antes).toMatchObject({ status: 'canceled', error: b.marca.MOTIVO_EN_OTRO_SERVIDOR });
    expect(b.db.getService(web.id)!.stopped_at).not.toBeNull();
    expect((await b.mudanza(['abrir', '--pieza', 'proyecto:tienda'])).code).toBe(0);
    expect(b.deployer.triggerDeploy(web.id, 'manual').status).not.toBe('canceled');
    expect(b.db.getService(web.id)!.stopped_at).toBeNull();
  });

  it('la IA del proyecto llega como variables de sus servicios', async () => {
    const { a, web, bd } = await origen();
    const { db } = a;
    const admin = db.createUser('admin@test.local', 'x', 'admin');
    const ws = db.createWorkspaceRow('Lo nuestro');
    db.updateWorkspace(ws.id, { max_projects: 10, max_services: 20 });
    db.updateWorkspaceAi(ws.id, { ai_enabled: 1, ai_billing_mode: 'cost_plus' });
    a.gateway.setAnthropicApiKey('sk-ant-operador');
    a.gateway.setAllowedModels(['claude-sonnet-5-5']);
    db.setModelPrice({ model: 'claude-sonnet-5-5', cost_micros_in: 200e6, cost_micros_cache: 10e6, cost_micros_out: 1000e6, margin_pct: 20, currency: 'EUR', source: 'auto' });
    a.sso.saveSkywayUrlSetting('https://panel.origen.es');
    db.setProjectWorkspace(web.project_id, ws.id, ws.name);
    await a.ia.enableProjectAi(web.project_id, admin);

    const b = await servidor('destino');
    await llevar(a, b);
    const env = b.db.getEnv(web.id);
    expect(Object.values(env).some((v) => v.startsWith('skai_'))).toBe(true);
    expect(Object.values(env).some((v) => v.startsWith('https://panel.origen.es/'))).toBe(true);
    expect(b.db.getEnv(bd.id)).toEqual({ POSTGRES_PASSWORD: 'p' });
    expect(b.db.getProject(web.project_id)).toMatchObject({ workspace_id: null, client: null });

    // Sin la dirección del panel no se sabría a dónde llamar: se dice, no se pierde en silencio.
    a.sso.saveSkywayUrlSetting('');
    const sin = await a.mudanza(['exportar', '--pieza', 'proyecto:tienda']);
    expect(sin).toMatchObject({ code: 1, out: '' });
    expect(sin.err).toContain('dirección pública del panel');
  });

  it('lo de un cliente no se traslada suelto, ni se le asigna lo trasladado', async () => {
    const { a, web, p } = await origen();
    const { db } = a;
    const ws = db.createWorkspaceRow('Peluquería Ñandú');
    db.setProjectWorkspace(p.id, ws.id, ws.name);
    const pieza = ['--pieza', 'proyecto:tienda'];
    // La cuenta que agrupa lo nuestro no tiene nada de esto; con cualquiera de ellos, puede ser de un cliente.
    expect((await a.mudanza(['avisos', ...pieza])).code).toBe(0);
    const persona = db.createUser('cliente@test.local', 'x', 'owner', ws.id);
    for (const orden of [['avisos', ...pieza], ['exportar', ...pieza], ['cerrar', ...pieza, '--servidor', '203.0.113.9']]) {
      const r = await a.mudanza(orden);
      expect(r, orden[0]).toMatchObject({ code: 1, out: '' });
      expect(r.err).toContain('Está en la cuenta «Peluquería Ñandú»');
    }
    expect(a.marca.enOtroServidor(p.id)).toBeNull();
    expect(db.getService(web.id)!.stopped_at).toBeNull();

    db.deleteUser(persona.id);
    const plan = db.listPlans()[0]!.id;
    for (const [pone, quita] of [
      [() => db.updateWorkspace(ws.id, { plan_id: plan }), () => db.updateWorkspace(ws.id, { plan_id: null })],
      [() => db.negocioRun('INSERT INTO contratos_fin (workspace_id, fin_at) VALUES (?, 1)', ws.id), () => db.negocioRun('DELETE FROM contratos_fin')],
    ] as const) {
      pone();
      expect((await a.mudanza(['avisos', ...pieza])).err).toContain('solo se traslada con el servidor entero');
      quita();
    }
    expect((await a.mudanza(['cerrar', ...pieza, '--servidor', '203.0.113.9'])).code).toBe(0);
    const cliente = db.createWorkspaceRow('Cliente');
    const { buildApp } = await import('../src/app');
    const auth = await import('../src/auth');
    const app = await buildApp();
    const token = `${auth.API_TOKEN_PREFIX}prueba`;
    const admin = db.createUser('admin@test.local', 'x', 'admin');
    db.insertApiToken({ user_id: admin.id, name: 'prueba', token_hash: auth.hashApiToken(token), prefix: token.slice(0, 8), expires_at: null });
    for (const payload of [{ workspaceId: cliente.id }, { client: 'Otra' }]) {
      const r = await app.inject({ method: 'PATCH', url: `/api/projects/${p.id}`, headers: { authorization: `Bearer ${token}` }, payload });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toContain('está en otro servidor');
    }
    expect(db.getProject(p.id)).toMatchObject({ workspace_id: ws.id });
    expect(db.listWorkspaces().map((w) => w.name)).toEqual(['Cliente', 'Peluquería Ñandú']);
    await app.close();
  });

  it('repetirlo lo pone al día, y vuelve al primero con lo que cambió en el otro', async () => {
    const { a, p, web, bd, parado } = await origen();
    const b = await servidor('destino');
    await llevar(a, b);
    a.db.setEnv(web.id, { CLAVE: 'otra' });
    expect((await llevar(a, b)).res).toMatchObject({ nuevo: false });
    expect(b.db.getEnv(web.id)).toEqual({ CLAVE: 'otra' });
    expect(b.db.listServices(p.id)).toHaveLength(4);
    await b.mudanza(['abrir', '--pieza', 'proyecto:tienda']);
    for (const s of b.db.listServices(p.id)) if (s.id !== parado.id) b.db.setServiceStopped(s.id, false);

    // En marcha en los dos lados no se pisa ninguno.
    const pisar = await llevar(b, a);
    expect(pisar.code).toBe(1);
    expect(pisar.err).toContain('está en marcha en este servidor');

    // El origen se cierra al trasladar; detener después los servicios no hace olvidar cuáles estaban en marcha.
    const cierre = await a.mudanza(['cerrar', '--pieza', 'proyecto:tienda', '--servidor', '203.0.113.20']);
    expect(cierre.res.servicios.map((s: { nombre: string }) => s.nombre)).toEqual(['Web', 'Base', 'Folleto']);
    for (const s of a.db.listServices(p.id)) a.db.setServiceStopped(s.id, true);
    expect((await a.mudanza(['cerrar', '--pieza', 'proyecto:tienda'])).res).toEqual(cierre.res);
    const copia = (await a.mudanza(['exportar', '--pieza', 'proyecto:tienda'])).res;
    expect(copia.servicios.map((s: { detenido: boolean }) => s.detenido)).toEqual([false, false, false, true]);

    // Vuelta, días después, con una variable y un servicio nuevos.
    b.db.setEnv(web.id, { CLAVE: 'del segundo' });
    const nuevo = b.db.createService(p.id, 'Cola', 'cola', 'image', { image: 'redis:7', domains: [] } as unknown as ImageConfig);
    await b.mudanza(['cerrar', '--pieza', 'proyecto:tienda']);
    const vuelta = await llevar(b, a);
    expect({ code: vuelta.code, err: vuelta.err, nuevo: vuelta.res.nuevo }).toEqual({ code: 0, err: '', nuevo: false });
    expect(a.db.getEnv(web.id)).toEqual({ CLAVE: 'del segundo' });
    expect(a.db.listServices(p.id).map((s) => s.id)).toContain(nuevo.id);
    expect(a.db.listDeployments(web.id).length).toBeGreaterThan(0);
    expect((await a.mudanza(['abrir', '--pieza', 'proyecto:tienda'])).res.servicios.map((s: { id: string }) => s.id)).toContain(bd.id);
    expect(a.marca.enOtroServidor(p.id)).toBeNull();
  });

  it.each([
    ['otro proyecto con el mismo identificador', (b: Servidor) => void b.db.createProject('Otra', 'tienda'), 'identificador «tienda»'],
    [
      'un dominio de otro servicio',
      (b: Servidor) => void b.db.createService(b.db.createProject('Otra', 'otra').id, 'w', 'w', 'git', git('x', ['www.tienda.es'])),
      'www.tienda.es ya está asignado',
    ],
    [
      'un puerto ocupado',
      (b: Servidor) => void b.db.createService(b.db.createProject('Otra', 'otra').id, 'Juego', 'w', 'image', { image: 'x', domains: [], hostPort: 25565 } as unknown as ImageConfig),
      'ya lo utiliza aquí «Juego»',
    ],
    [
      'un puerto que aquí es adicional',
      (b: Servidor) =>
        void b.db.createService(b.db.createProject('Otra', 'otra').id, 'Voz', 'v', 'image', {
          image: 'x',
          domains: [],
          extraPorts: [{ protocol: 'tcp', port: 80, hostPort: 25565 }],
        }),
      'El puerto 25565/tcp de «Base» ya lo utiliza aquí «Voz»',
    ],
  ])('con %s no guarda nada', async (_caso, preparar, motivo) => {
    const { a, p, bd } = await origen();
    a.db.updateService(bd.id, 'Base', { template: 'postgres', version: '16', hostPort: 25565 } as ServiceConfig);
    const b = await servidor('destino');
    preparar(b);
    const r = await llevar(a, b);
    expect(r).toMatchObject({ code: 1, out: '' });
    expect(r.err).toContain(motivo);
    expect(b.db.getProject(p.id)).toBeUndefined();
    expect(b.marca.enOtroServidor(p.id)).toBeNull();
    expect(b.db.getSetting('githubToken')).toBeNull();
  });
});

/**
 * Qué pasa con cada tabla que depende de un proyecto o de un servicio cuando se
 * lleva a otro servidor. Una tabla nueva se clasifica aquí: si viaja, se añade a
 * `exportarProyecto` e `importarProyecto`; si no, se dice por qué.
 */
const VIAJAN = [
  'services', 'env_vars', 'deployments', 'project_vars', 'site_access', 'github_connectors', 'github_installations', 'domain_redirects',
];
const SE_QUEDAN: Record<string, string[]> = {
  'del acceso temporal del equipo y de quién aceptó o cambió aquí los archivos': ['site_access_equipo', 'site_access_aceptaciones', 'site_cambios_cliente'],
  'del negocio, que tiene un solo registro': [
    'user_projects', 'workspace_subscriptions', 'workspace_api_keys', 'agentes_keys', 'cortes_impago_servicios',
    'resenas_google', 'resenas_google_claves', 'resenas_google_peticiones',
    'asistentes', 'asistente_topes', 'asistente_conversaciones', 'asistente_dias', 'asistente_avisos', 'asistente_meses',
  ],
  'del vínculo con el correo': ['mailway_links', 'mailway_dns_reservas', 'mailway_renovaciones', 'service_managed_env'],
  'del historial y las medidas de este servidor': ['alerts', 'uptime_hourly', 'service_metrics_hourly', 'visitas_dia', 'visitas_detalle', 'domain_watch'],
  'se rehace en el otro servidor': ['autodeploy_state', 'cloudflare_dns_records'],
  'de un cambio de dominio, que se termina antes': ['domain_migrations', 'domain_migration_snapshots', 'domain_prepublished'],
  'con otro proyecto de este servidor: se avisa al trasladar': ['service_shares'],
};

describe('lo que depende de un proyecto', () => {
  it('cada tabla dice si viaja con él', async () => {
    const { db } = await servidor('tablas');
    const dependen = db
      .negocioAll<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .map((t) => t.name)
      .filter((t) => db.negocioAll<{ name: string }>(`PRAGMA table_info("${t}")`).some((c) => c.name === 'project_id' || c.name === 'service_id'));
    expect(dependen.sort()).toEqual([...VIAJAN, ...Object.values(SE_QUEDAN).flat()].sort());
  });
});

describe('mientras lo atiende otro servidor', () => {
  it('ni un commit nuevo ni «Iniciar» lo arrancan, y al volver se despliega lo que cambió', async () => {
    const { a, p, web } = await origen();
    const url = (web.config as GitConfig).repoUrl;
    m.heads[url] = 'a'.repeat(40);
    const sondear = async (ms: number) => {
      vi.useFakeTimers();
      a.autodeploy.startAutoDeploy({ warn: () => {} });
      await vi.advanceTimersByTimeAsync(ms);
      a.autodeploy.stopAutoDeploy();
      vi.useRealTimers();
    };
    await sondear(11_000);
    await a.mudanza(['cerrar', '--pieza', 'proyecto:tienda']);
    a.db.setServiceStopped(web.id, true);
    const despliegues = a.db.listDeployments(web.id).length;

    m.heads[url] = 'b'.repeat(40);
    await sondear(130_000);
    expect(a.db.listDeployments(web.id)).toHaveLength(despliegues);
    const servicio = a.db.getService(web.id)!;
    const inicio = await a.servicios.actuarSobreCopias(p, servicio, 'start', { info: () => {}, warn: () => {} });
    expect(inicio).toMatchObject({ tocadas: 0, fallo: { message: a.marca.MOTIVO_EN_OTRO_SERVIDOR } });

    await a.mudanza(['abrir', '--pieza', 'proyecto:tienda']);
    await sondear(130_000);
    expect(a.db.listDeployments(web.id).length).toBeGreaterThan(despliegues);
  });

  it('una marca ilegible también lo mantiene detenido', async () => {
    const { a, p } = await origen();
    a.db.setSetting(`mudanza.proyecto.${p.id}`, 'no es JSON');
    expect(a.marca.enOtroServidor(p.id)).not.toBeNull();
  });
});

describe('la herramienta', () => {
  it('no enseña las claves en una pantalla ni repite lo que recibe', async () => {
    const { a } = await origen();
    const pantalla = await a.mudanza(['exportar', '--pieza', 'proyecto:tienda'], '', true);
    expect(pantalla).toMatchObject({ code: 1, out: '' });
    const roto = await a.mudanza(['importar'], '{"githubToken":"ghp_secreto"');
    expect(roto.code).toBe(1);
    expect(roto.err).not.toContain('ghp_');
    const otraVersion = await a.mudanza(['importar'], JSON.stringify({ formato: 9 }));
    expect(otraVersion.err).toContain('Actualiza Skyway');
  });

  it('dice qué canales de avisos tiene el panel, sin sus datos', async () => {
    const { a } = await origen();
    expect((await a.mudanza(['canales'])).out).toBe('["telegram"]');
    a.db.setSetting('alertTelegramChat', '');
    expect((await a.mudanza(['canales'])).out).toBe('[]');
  });

  it('con un cambio de dominio a medias no empieza, y terminado sí', async () => {
    const { a, p } = await origen();
    const env = { keys: [], manual: [] } as unknown as Parameters<typeof a.db.insertDomainMigration>[0]['env'];
    const cambio = a.db.insertDomainMigration({ project_id: p.id, from_domain: 'tienda.es', to_domain: 'tienda2.es', solo_web: true, hosts: [], env });
    for (const orden of ['avisos', 'exportar']) {
      const { code, err, out } = await a.mudanza([orden, '--pieza', 'proyecto:tienda']);
      expect({ code, out }).toEqual({ code: 1, out: '' });
      expect(err).toContain('cambio de dominio sin terminar (tienda.es → tienda2.es)');
    }
    a.db.updateDomainMigration(cambio.id, { estado: 'cancelada' });
    expect((await a.mudanza(['avisos', '--pieza', 'proyecto:tienda'])).code).toBe(0);
  });

  it('al cerrarlo no queda ningún despliegue que arranque algo después', async () => {
    const { a, web } = await origen();
    const estado = (id: string) => a.db.getDeployment(id);
    let soltar = () => {};
    m.espera = new Promise<void>((r) => { soltar = r; });
    const enCurso = a.deployer.triggerDeploy(web.id, 'manual').id;
    const enCola = a.deployer.triggerDeploy(web.id, 'manual').id;
    await vi.waitFor(() => expect(estado(enCurso)).toMatchObject({ status: 'building', error: null }));
    expect((await a.mudanza(['despliegues'])).res).toEqual(['«Web» (Tienda)']);
    // Detenido mientras se desplegaba: también hay que cortarlo.
    a.db.setServiceStopped(web.id, true);

    const { res } = await a.mudanza(['cerrar', '--pieza', 'proyecto:tienda', '--servidor', '10.0.0.2']);
    expect(res.servicios.find((s: { id: string }) => s.id === web.id)).toMatchObject({ desplegando: true });
    expect(a.marca.enOtroServidor(res.proyecto.id)?.enMarcha).not.toContain(web.id);
    // Mientras no termina, la parada se rechaza y el traslado no sigue.
    expect(await a.deployer.cortarDesplieguesPorTraslado(web.id, 20)).toBe(false);
    expect(estado(enCola)).toMatchObject({ status: 'canceled', error: a.marca.MOTIVO_EN_OTRO_SERVIDOR });
    soltar();
    expect(await a.deployer.cortarDesplieguesPorTraslado(web.id, 5_000)).toBe(true);
    expect(estado(enCurso)).toMatchObject({ status: 'canceled', error: a.marca.MOTIVO_EN_OTRO_SERVIDOR });
    expect((await a.mudanza(['despliegues'])).res).toEqual([]);
  });

  it('uno en cola no empieza si el proyecto se cierra antes de su turno', async () => {
    const { a, web } = await origen();
    let soltar = () => {};
    m.espera = new Promise<void>((r) => { soltar = r; });
    const enCurso = a.deployer.triggerDeploy(web.id, 'manual').id;
    const enCola = a.deployer.triggerDeploy(web.id, 'manual').id;
    await vi.waitFor(() => expect(a.db.getDeployment(enCurso)?.status).toBe('building'));
    await a.mudanza(['cerrar', '--pieza', 'proyecto:tienda']);
    soltar();
    await vi.waitFor(() => expect(a.db.getDeployment(enCola)).toMatchObject({ status: 'canceled', error: a.marca.MOTIVO_EN_OTRO_SERVIDOR }), 5_000);
  });

  it('avisa de lo que el proyecto comparte con otros y no traslada el del correo', async () => {
    const { a, bd, web } = await origen();
    const otro = a.db.createProject('Informes', 'informes');
    a.db.setServiceShares(bd.id, [otro.id]);
    expect((await a.mudanza(['avisos', '--pieza', 'proyecto:tienda'])).res).toMatchObject({
      avisos: [
        '«Base» está compartido con el proyecto «Informes», que dejará de llegar a él por la red interna.',
        'Las visitas de «Web», «Folleto» y «Antiguo» se contarán en el otro servidor y dejarán de verse en el panel de Nubimio.',
      ],
    });
    expect((await a.mudanza(['avisos', '--pieza', 'proyecto:informes'])).res.avisos[0]).toContain('Utiliza «Base», del proyecto «Tienda»');
    a.db.negocioRun("INSERT INTO resenas_google (service_id, place_id, elegida_at) VALUES (?, 'ficha', 1)", web.id);
    expect((await a.mudanza(['avisos', '--pieza', 'proyecto:tienda'])).res.avisos[1]).toContain('«Web» muestra las reseñas de Google');
    // Lo que los agentes y el panel de Nubimio solo encuentran en el Skyway principal.
    a.db.setSetting('portal', JSON.stringify({ publicUrl: 'https://tienda.es' }));
    a.db.createService(otro.id, 'Taller', 'maqueta-taller', 'image', { image: 'nginx', domains: [] } as never);
    expect((await a.mudanza(['avisos', '--pieza', 'proyecto:tienda'])).res.avisos[2]).toContain('Es la web de Nubimio');
    expect((await a.mudanza(['avisos', '--pieza', 'proyecto:informes'])).res.avisos[1]).toContain('Contiene las webs de muestra');
    expect((await a.mudanza(['avisos', '--pieza', 'proyecto:nada'])).err).toContain('No existe ningún proyecto «nada»');

    const correo = a.db.createProject('Mailway', 'mailway');
    const panel = a.db.createService(correo.id, 'panel', 'panel', 'git', git('mailway', []));
    a.db.setSetting('mailway.serviceId', panel.id);
    expect((await a.mudanza(['exportar', '--pieza', 'proyecto:mailway'])).err).toContain('pieza «correo»');
    expect((await a.mudanza(['exportar', '--pieza', 'correo'])).code).toBe(1);
    // Cerrarlo sí: un commit nuevo de Mailway desplegaría aquí un panel con datos antiguos.
    expect((await a.mudanza(['cerrar', '--pieza', 'correo'])).res.servicios).toEqual([{ id: panel.id, nombre: 'panel', tipo: 'git' }]);
    expect(a.deployer.triggerDeploy(panel.id, 'auto').status).toBe('canceled');
    expect((await a.mudanza(['cerrar', '--pieza', 'todo'])).code).toBe(1);
  });

  it('con el correo en otro servidor, Skyway lo gobierna por su URL pública y no publica aquí sus rutas', async () => {
    const { a } = await origen();
    const correo = a.db.createProject('Mailway', 'mailway');
    const panel = a.db.createService(correo.id, 'panel', 'panel', 'image', { image: 'mailway:1', port: 4100, domains: ['panel.correo.test'] } as unknown as ImageConfig);
    a.db.setSetting('mailway.serviceId', panel.id);
    a.secretos.guardarSecreto('mailway.token', 'mwt_prueba');
    a.secretos.guardarSecreto('mailway.traefikToken', 'traefik-prueba');
    const mw = await import('../src/mailway');
    const puente = await import('../src/mailwaytraefik');

    // Sin ella dejaría de encontrarlo: se dice antes de mover nada.
    expect((await a.mudanza(['avisos', '--pieza', 'correo'])).err).toContain('URL pública');
    a.db.setSetting('mailway.baseUrl', 'https://panel.correo.test');
    expect((await a.mudanza(['avisos', '--pieza', 'correo'])).code).toBe(0);

    const llamadas: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      llamadas.push(url);
      const cuerpo = url.endsWith('/api/traefik/config')
        ? {
            http: {
              routers: { w: { rule: 'Host(`webmail.acme.test`)', entryPoints: ['websecure'], service: 's' } },
              services: { s: { loadBalancer: { servers: [{ url: 'http://mailway-webmail:80' }] } } },
            },
          }
        : { domains: [{ hostname: 'webmail.acme.test' }] };
      return new Response(JSON.stringify(cuerpo), { headers: { 'content-type': 'application/json' } });
    });
    try {
      expect(Object.keys((await puente.mailwayTraefikConfig()).http?.routers ?? {})).toEqual(['w']);
      expect(llamadas.every((u) => u.startsWith('http://skyway-mailway-panel:4100/'))).toBe(true);

      await a.mudanza(['cerrar', '--pieza', 'correo', '--servidor', '203.0.113.20']);
      llamadas.length = 0;
      expect(await puente.mailwayTraefikConfig()).toEqual({});
      expect(mw.internalPanelUrl(panel.id)).toBeNull();
      expect(mw.mailwayConfigured()).toBe(true);
      expect(llamadas.length).toBeGreaterThan(0);
      expect(llamadas.every((u) => u.startsWith('https://panel.correo.test/'))).toBe(true);
      expect(puente.mailwayWhitelabelHosts()).toContain('webmail.acme.test');

      await a.mudanza(['abrir', '--pieza', 'correo']);
      expect(Object.keys((await puente.mailwayTraefikConfig()).http?.routers ?? {})).toEqual(['w']);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
