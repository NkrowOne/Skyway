/**
 * Pausa del relevo detrás de Traefik (`RELEVO_TRAEFIK_MS`, deployer.ts).
 *
 * Traefik relee Docker cada vez que un contenedor arranca o muere y, tras
 * aplicar una lectura, no aplica la siguiente hasta 2 s después. Un despliegue
 * arranca y para contenedores hasta el final (la copia de validación, las
 * sondas): si la copia anterior se paraba nada más responder la nueva, moría
 * dentro de esa espera y Traefik le seguía mandando peticiones, ya sin red,
 * hasta 2 s. Con un Docker y un Traefik reales (`scripts/prueba-real-redes.mjs`)
 * eran de cuatro a nueve peticiones colgadas por relevo.
 *
 * Aquí, sin Docker: entre la última sonda a la copia nueva y la parada de la
 * anterior pasa la pausa si el servicio tiene dominio, y no pasa si no lo
 * tiene (nadie llega a él por Traefik). `test/setup.ts` la deja a 0 para el
 * resto de las pruebas; este fichero la fija antes de cargar el desplegador.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, createProject, createService, getDeployment, initDb } from '../src/db';
import { awaitDeployment, triggerDeploy } from '../src/deploy/deployer';

const PAUSA_MS = 600;

const m = vi.hoisted(() => {
  // Antes de que se cargue el desplegador, que lee la variable al importarse.
  process.env.SKYWAY_RELEVO_TRAEFIK_MS = '600';
  return {
    vivos: new Set<string>(),
    /** Momento de la última sonda a cada destino. */
    sondas: new Map<string, number>(),
    /** Momento en que se pidió parar cada copia. */
    paradas: new Map<string, number>(),
  };
});

vi.mock('../src/docker/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/docker/client')>()),
  dockerAvailable: vi.fn(async () => true),
  docker: {
    createContainer: vi.fn(async (opts: { name: string }) => ({ id: `id-${opts.name}`, start: async () => undefined })),
    getContainer: vi.fn(() => ({ remove: async () => undefined, logs: async () => Buffer.from('') })),
  },
}));
vi.mock('../src/docker/networks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/docker/networks')>()),
  ensureNetwork: vi.fn(async () => undefined),
}));
// La red de borde no es lo que se prueba aquí (`redes-borde.test.ts`).
vi.mock('../src/redesborde', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/redesborde')>()),
  prepararRedDeBorde: vi.fn(async () => ({ red: 'skyway-edge', aislada: false })),
}));
vi.mock('../src/docker/containers', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/docker/containers')>();
  return {
    ...mod,
    findContainer: vi.fn(async (name: string) =>
      m.vivos.has(name) ? { Config: { Labels: { 'skyway.deployment': 'dep-anterior' } }, State: { Running: true } } : null,
    ),
    runServiceContainer: vi.fn(async (spec: Parameters<typeof mod.runServiceContainer>[0]) => {
      const name = spec.nameOverride ?? mod.containerName(spec.project, spec.service);
      m.vivos.add(name);
      return `id-${name}`;
    }),
    renameContainer: vi.fn(async (from: string, to: string) => {
      m.vivos.delete(from);
      m.vivos.add(to);
    }),
    removeContainer: vi.fn(async (name: string) => {
      m.vivos.delete(name);
    }),
    stopContainer: vi.fn(async () => undefined),
    pararConGracia: vi.fn(async (name: string) => {
      if (!m.vivos.has(name)) return { existia: false, forzada: false, comando: null };
      m.paradas.set(name, Date.now());
      return { existia: true, forzada: false, comando: null };
    }),
    getRuntime: vi.fn(async (name: string) =>
      m.vivos.has(name)
        ? { state: 'running', startedAt: new Date().toISOString(), exitCode: null, restartCount: 0, image: 'nginx:alpine' }
        : { state: 'not_created', startedAt: null, exitCode: null, restartCount: 0, image: null },
    ),
    startContainer: vi.fn(async () => undefined),
    imageExposedPorts: vi.fn(async () => []),
    execInContainer: vi.fn(async (_id: string, _command: string, opts: { env?: string[] } = {}) => {
      const env = Object.fromEntries((opts.env ?? []).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
      if (env.SKYWAY_PROBE_URL) m.sondas.set(env.SKYWAY_PROBE_URL, Date.now());
      return { output: '', exitCode: 0, truncated: false, timedOut: false, durationMs: 1 };
    }),
    imageExists: vi.fn(async () => true),
    imageDeclaredVolumes: vi.fn(async () => []),
    imageHealthcheckWindowMs: vi.fn(async () => null),
    containerHealth: vi.fn(async () => ({ state: 'running', exitCode: null, health: 'healthy' as const })),
    listServiceContainers: vi.fn(async () => []),
    fetchLogsText: vi.fn(async () => ''),
  };
});

beforeAll(() => {
  initDb();
});

afterAll(() => {
  closeDb();
});

beforeEach(() => {
  m.vivos.clear();
  m.sondas.clear();
  m.paradas.clear();
});

/** Servicio de imagen con healthcheck (se despliega «sin corte») que ya tiene una versión sirviendo. */
function servicio(domains: string[]) {
  const p = createProject('Web', `web-${Math.random().toString(36).slice(2, 8)}`);
  const s = createService(p.id, 'web', 'web', 'image', { image: 'nginx:alpine', port: 80, healthcheckPath: '/health', domains } as any);
  const nombre = `skyway-${p.slug}-web`;
  m.vivos.add(nombre);
  return { s, nombre };
}

/** Milisegundos entre la última sonda a la copia que va a servir y la parada de la anterior. */
async function hueco(domains: string[]): Promise<number> {
  const { s, nombre } = servicio(domains);
  const dep = triggerDeploy(s.id, 'manual');
  const fin = getDeployment((await awaitDeployment(dep.id, 30_000))!.id)!;
  expect(fin.status, fin.error ?? '').toBe('success');
  const sonda = m.sondas.get(`http://${nombre}:80/health`);
  const parada = m.paradas.get(`${nombre}--prev`);
  expect(sonda, 'la copia nueva se sondea por su nombre').toBeTypeOf('number');
  expect(parada, 'la versión anterior se para').toBeTypeOf('number');
  return parada! - sonda!;
}

describe('pausa del relevo detrás de Traefik', () => {
  it('con dominio, la copia anterior no se para hasta pasada la pausa desde que la nueva responde', async () => {
    // Un margen de 20 ms: los temporizadores de Node pueden adelantarse un milisegundo.
    expect(await hueco(['app.acme.es'])).toBeGreaterThanOrEqual(PAUSA_MS - 20);
  });

  it('sin dominio no hay pausa: nadie llega al servicio por Traefik', async () => {
    expect(await hueco([])).toBeLessThan(PAUSA_MS / 2);
  });
});
