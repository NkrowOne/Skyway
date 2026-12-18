/**
 * Relevo sin corte detrás de Traefik (`relevotraefik.ts` y el desplegador).
 *
 * Traefik solo quita una copia de su balanceo cuando Docker avisa de que ha
 * muerto, y Docker le quita la red antes de avisar: la petición que sale hacia
 * ella en ese hueco se queda sin respuesta. Con un Docker y un Traefik reales
 * (`scripts/prueba-real-redes.mjs`) eran una o dos peticiones por relevo
 * servidas en 2 o 4 s, y a veces una perdida.
 *
 * Aquí, sin Docker, la secuencia que lo evita: con la copia nueva atendiendo,
 * Skyway publica una ruta temporal hacia las copias que se quedan, espera a
 * que Traefik la haya leído y aplicado, para la anterior, espera a que Traefik
 * la quite de su balanceo y retira la ruta. Y que la ruta no se queda
 * publicada si algo falla a mitad: apunta a direcciones que solo valen
 * mientras dura el relevo.
 *
 * Traefik es aquí un temporizador que lee lo publicado como lo lee él por
 * `GET /api/traefik/mailway` (esa ruta, en `relevo-plan.test.ts`).
 * `test/setup.ts` deja la espera a 0 para el resto de las pruebas; este
 * fichero la fija antes de cargar el desplegador.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, createProject, createService, getDeployment, getProject, initDb } from '../src/db';
import { abortActiveDeployments, awaitDeployment, triggerDeploy } from '../src/deploy/deployer';
import { traefikLabels } from '../src/docker/containers';
import {
  anotarLecturaDeTraefik,
  configuracionDeRelevos,
  esperarPrimeraLectura,
  reiniciarRelevosParaPruebas,
  TIEMPOS_RELEVO,
} from '../src/relevotraefik';
import type { ServiceRow } from '../src/types';

/** La pausa de siempre, la que queda cuando no hay ruta temporal. */
const PAUSA_MS = 600;
/** Lo que se da a Traefik para aplicar lo leído, y para quitar de su balanceo la copia parada. */
const MARGEN_MS = 150;
const BAJA_MS = 400;
/** Los temporizadores de Node pueden adelantarse un milisegundo. */
const HOLGURA_MS = 20;

interface Copia {
  ip: string;
  etiquetas: Record<string, string>;
  enMarcha: boolean;
}

/** Lo que Traefik tenía leído en un momento dado. */
interface Leido {
  /** Desde cuándo lo tiene. */
  desde: number;
  servidores: string[];
  reglas: string[];
}

const m = vi.hoisted(() => {
  // Antes de que se cargue el desplegador, que lee la variable al importarse.
  process.env.SKYWAY_RELEVO_TRAEFIK_MS = '600';
  return {
    copias: new Map<string, Copia>(),
    siguienteIp: 10,
    /** Momento de la última sonda a cada destino. */
    sondas: new Map<string, number>(),
    /** Cada parada: qué copia, cuándo y qué tenía leído Traefik. */
    paradas: [] as { nombre: string; ip: string; t: number; leido: Leido | null }[],
    /** Lo último que ha leído el Traefik simulado. */
    leido: null as Leido | null,
    /** Copia cuya parada falla (Docker no contesta). */
    fallaParada: null as string | null,
    /** La copia definitiva de la versión nueva muere al arrancar. */
    muere: false,
  };
});

vi.mock('../src/docker/client', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/docker/client')>();
  return {
    ...mod,
    dockerAvailable: vi.fn(async () => true),
    docker: {
      createContainer: vi.fn(async (opts: { name: string }) => ({ id: `id-${opts.name}`, start: async () => undefined })),
      getContainer: vi.fn(() => ({ remove: async () => undefined, logs: async () => Buffer.from('') })),
    },
    // Lo que el relevo pregunta a Docker: las copias en marcha de un servicio.
    dockerQuery: {
      listContainers: vi.fn(async (opts: { filters?: { label?: string[] } } = {}) => {
        const servicio = (opts.filters?.label ?? []).find((l) => l.startsWith('skyway.service='))?.slice('skyway.service='.length);
        return [...m.copias]
          .filter(([, c]) => c.enMarcha && (!servicio || c.etiquetas['skyway.service'] === servicio))
          .map(([nombre, c]) => ({
            Id: `id-${nombre}`,
            Names: [`/${nombre}`],
            Labels: c.etiquetas,
            NetworkSettings: { Networks: { 'skyway-edge': { IPAddress: c.ip } } },
          }));
      }),
    },
  };
});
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
  const esDefinitiva = (name: string) =>
    !name.endsWith('--next') && !name.endsWith('--prev') && m.copias.get(name)?.etiquetas['skyway.deployment'] !== 'dep-anterior';
  return {
    ...mod,
    findContainer: vi.fn(async (name: string) => {
      const c = m.copias.get(name);
      return c ? { Config: { Labels: c.etiquetas }, State: { Running: c.enMarcha } } : null;
    }),
    runServiceContainer: vi.fn(async (spec: Parameters<typeof mod.runServiceContainer>[0]) => {
      const name = spec.nameOverride ?? mod.containerName(spec.project, spec.service);
      m.copias.set(name, {
        ip: `172.18.0.${m.siguienteIp++}`,
        enMarcha: true,
        // Las mismas etiquetas que le pondría Skyway (`crearYArrancar`).
        etiquetas: {
          'skyway.managed': 'true',
          'skyway.service': spec.service.id,
          'skyway.deployment': spec.deploymentId,
          ...(spec.withTraefik !== false && spec.internalPort
            ? mod.traefikLabels(spec.project, spec.service, spec.domains, spec.internalPort, spec.redBorde ?? 'skyway-edge')
            : {}),
        },
      });
      return `id-${name}`;
    }),
    renameContainer: vi.fn(async (from: string, to: string) => {
      const c = m.copias.get(from);
      m.copias.delete(from);
      if (c) m.copias.set(to, c);
    }),
    removeContainer: vi.fn(async (name: string) => {
      m.copias.delete(name);
    }),
    stopContainer: vi.fn(async () => undefined),
    pararConGracia: vi.fn(async (name: string) => {
      const c = m.copias.get(name);
      if (!c) return { existia: false, forzada: false, comando: null };
      m.paradas.push({ nombre: name, ip: c.ip, t: Date.now(), leido: m.leido });
      if (m.fallaParada === name) throw new Error('Docker no responde');
      c.enMarcha = false;
      return { existia: true, forzada: false, comando: null };
    }),
    getRuntime: vi.fn(async (name: string) => {
      if (!m.copias.has(name)) return { state: 'not_created', startedAt: null, exitCode: null, restartCount: 0, image: null };
      // La copia sigue en la lista de Docker y en el balanceo de Traefik, pero su proceso ha salido.
      if (m.muere && esDefinitiva(name)) return { state: 'exited', startedAt: null, exitCode: 1, restartCount: 0, image: 'nginx:alpine' };
      return { state: 'running', startedAt: new Date().toISOString(), exitCode: null, restartCount: 0, image: 'nginx:alpine' };
    }),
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
    containerHealth: vi.fn(async (name: string) =>
      m.muere && esDefinitiva(name) ? { state: 'exited', exitCode: 1, health: null } : { state: 'running', exitCode: null, health: 'healthy' as const },
    ),
    listServiceContainers: vi.fn(async (serviceId: string) =>
      [...m.copias].filter(([, c]) => c.etiquetas['skyway.service'] === serviceId).map(([name]) => ({ id: `id-${name}`, name })),
    ),
    fetchLogsText: vi.fn(async () => ''),
  };
});

const TIEMPOS_DE_FABRICA = { ...TIEMPOS_RELEVO };
let pararTraefik: (() => void) | null = null;

/**
 * Un Traefik que sondea el proveedor HTTP: se lleva lo publicado y Skyway
 * anota la generación, como en la ruta. `veces` lecturas y deja de leer (un
 * Traefik parado a mitad); por defecto, no para.
 */
function traefik(opts: { cadaMs?: number; veces?: number } = {}): { lecturas: Leido[] } {
  const lecturas: Leido[] = [];
  let quedan = opts.veces ?? Infinity;
  let huella = '';
  const leer = () => {
    if (quedan <= 0) return;
    quedan -= 1;
    const { config, generacion } = configuracionDeRelevos();
    anotarLecturaDeTraefik(generacion);
    const servidores = Object.values(config.http.services).flatMap((s) => s.loadBalancer.servers.map((x) => x.url));
    const reglas = Object.values(config.http.routers).map((r) => r.rule);
    const ahora = JSON.stringify([servidores, reglas]);
    if (ahora !== huella) {
      huella = ahora;
      m.leido = { desde: Date.now(), servidores, reglas };
      lecturas.push(m.leido);
    }
  };
  leer();
  const reloj = setInterval(leer, opts.cadaMs ?? 40);
  pararTraefik = () => clearInterval(reloj);
  return { lecturas };
}

beforeAll(() => {
  initDb();
});

afterAll(() => {
  closeDb();
});

beforeEach(() => {
  m.copias.clear();
  m.sondas.clear();
  m.paradas.length = 0;
  m.leido = null;
  m.fallaParada = null;
  m.muere = false;
  reiniciarRelevosParaPruebas();
  // Tiempos de prueba: los de verdad (2 s, 1 s, 4,5 s) solo alargarían.
  Object.assign(TIEMPOS_RELEVO, TIEMPOS_DE_FABRICA, { esperaTraefikMs: 60, margenMs: MARGEN_MS, bajaMs: BAJA_MS, lecturaMs: 1500, pasoMs: 10 });
});

afterEach(() => {
  pararTraefik?.();
  pararTraefik = null;
});

function etiquetasAnteriores(s: ServiceRow, domains: string[]): Record<string, string> {
  return {
    'skyway.managed': 'true',
    'skyway.service': s.id,
    'skyway.deployment': 'dep-anterior',
    ...(domains.length > 0 ? traefikLabels(getProject(s.project_id)!, s, domains, 80, 'skyway-edge') : {}),
  };
}

/** Servicio de imagen con healthcheck (se despliega «sin corte») que ya tiene una versión sirviendo. */
function servicio(domains: string[], opts: { replicas?: number; enMarcha?: number } = {}) {
  const p = createProject('Web', `web-${Math.random().toString(36).slice(2, 8)}`);
  const s = createService(p.id, 'web', 'web', 'image', {
    image: 'nginx:alpine',
    port: 80,
    healthcheckPath: '/health',
    domains,
    ...(opts.replicas ? { replicas: opts.replicas } : {}),
  } as any);
  const nombre = `skyway-${p.slug}-web`;
  /** IP de cada copia de la versión anterior. */
  const anteriores: Record<string, string> = {};
  for (let i = 1; i <= (opts.enMarcha ?? opts.replicas ?? 1); i++) {
    const n = i === 1 ? nombre : `${nombre}-r${i}`;
    anteriores[n] = `172.18.0.${m.siguienteIp++}`;
    m.copias.set(n, { ip: anteriores[n], enMarcha: true, etiquetas: etiquetasAnteriores(s, domains) });
  }
  return { s, nombre, anteriores };
}

async function desplegar(s: ServiceRow) {
  const dep = triggerDeploy(s.id, 'manual');
  return getDeployment((await awaitDeployment(dep.id, 30_000))!.id)!;
}

const parada = (nombre: string) => m.paradas.find((p) => p.nombre === nombre);
const publicado = () => configuracionDeRelevos().config.http;
const url = (ip: string) => `http://${ip}:80`;

describe('la secuencia del relevo', () => {
  it('publica la ruta, espera a que Traefik la aplique, para la copia anterior, espera su baja y retira la ruta', async () => {
    const t = traefik();
    const { s, nombre, anteriores } = servicio(['app.acme.es']);
    const fin = await desplegar(s);
    expect(fin.status, fin.error ?? '').toBe('success');

    const p = parada(`${nombre}--prev`)!;
    expect(p, 'la versión anterior se para').toBeTruthy();
    // Al pararla, Traefik ya tenía la ruta temporal: el dominio del servicio hacia la copia nueva y solo ella.
    const nueva = m.copias.get(nombre)!;
    expect(p.leido?.reglas).toEqual(['Host(`app.acme.es`)']);
    expect(p.leido?.servidores).toEqual([url(nueva.ip)]);
    expect(p.leido?.servidores).not.toContain(url(anteriores[nombre]));
    // … y no recién leída: con el margen para aplicarla.
    expect(p.t - p.leido!.desde).toBeGreaterThanOrEqual(MARGEN_MS - HOLGURA_MS);
    // La copia nueva ya atendía cuando se publicó.
    expect(m.sondas.get(`http://${nombre}:80/health`)).toBeLessThanOrEqual(p.leido!.desde);

    // Lo que ha ido leyendo Traefik: nada, la ruta, nada.
    expect(t.lecturas.map((l) => l.servidores)).toEqual([[], [url(nueva.ip)], []]);
    // La ruta se retira cuando Traefik ya ha quitado de su balanceo la copia parada, no antes.
    expect(t.lecturas[2].desde - p.t).toBeGreaterThanOrEqual(BAJA_MS - HOLGURA_MS);
    expect(publicado()).toEqual({ routers: {}, services: {} });
    expect(fin.logs ?? '').not.toContain('ruta temporal');
  });

  it('con varias réplicas, cada copia se para cuando Traefik ya reparte solo entre las demás', async () => {
    traefik();
    // Dos réplicas configuradas y tres en marcha: la tercera sobra.
    const { s, nombre, anteriores } = servicio(['app.acme.es', 'www.acme.es'], { replicas: 2, enMarcha: 3 });
    const fin = await desplegar(s);
    expect(fin.status, fin.error ?? '').toBe('success');

    // (La copia de validación «--next» también se para, pero nunca estuvo en Traefik.)
    const paradas = m.paradas.filter((p) => !p.nombre.endsWith('--next'));
    expect(paradas.map((p) => p.nombre)).toEqual([`${nombre}--prev`, `${nombre}-r2--prev`, `${nombre}-r3`]);
    const [uno, dos, sobrante] = paradas;
    const nuevas = [m.copias.get(nombre)!.ip, m.copias.get(`${nombre}-r2`)!.ip];
    // Primera: la nueva y las dos que aún llevan la versión anterior.
    expect(uno.leido?.servidores).toEqual([url(anteriores[`${nombre}-r2`]), url(anteriores[`${nombre}-r3`]), url(nuevas[0])].sort());
    // Segunda: las dos nuevas y la sobrante, que sigue atendiendo.
    expect(dos.leido?.servidores).toEqual([url(anteriores[`${nombre}-r3`]), url(nuevas[0]), url(nuevas[1])].sort());
    // La sobrante: solo las dos nuevas.
    expect(sobrante.leido?.servidores).toEqual([url(nuevas[0]), url(nuevas[1])].sort());
    for (const p of paradas) {
      expect(p.leido?.servidores, p.nombre).not.toContain(url(p.ip));
      expect(p.leido?.reglas, p.nombre).toEqual(['Host(`app.acme.es`) || Host(`www.acme.es`)']);
      expect(p.t - p.leido!.desde, p.nombre).toBeGreaterThanOrEqual(MARGEN_MS - HOLGURA_MS);
    }
    expect(publicado()).toEqual({ routers: {}, services: {} });
  });

  it('sin dominio no hay ni ruta ni espera: nadie llega al servicio por Traefik', async () => {
    const t = traefik();
    const { s, nombre } = servicio([]);
    const fin = await desplegar(s);
    expect(fin.status, fin.error ?? '').toBe('success');
    const p = parada(`${nombre}--prev`)!;
    expect(p.t - m.sondas.get(`http://${nombre}:80/health`)!).toBeLessThan(PAUSA_MS / 2);
    expect(t.lecturas.map((l) => l.servidores)).toEqual([[]]);
  });
});

describe('sin Traefik leyendo el proveedor queda la pausa de siempre', () => {
  it('nadie ha leído nunca (desarrollo): pausa antes de parar y nada publicado', async () => {
    const { s, nombre } = servicio(['app.acme.es']);
    const fin = await desplegar(s);
    expect(fin.status, fin.error ?? '').toBe('success');
    const p = parada(`${nombre}--prev`)!;
    expect(p.t - m.sondas.get(`http://${nombre}:80/health`)!).toBeGreaterThanOrEqual(PAUSA_MS - HOLGURA_MS);
    expect(p.leido).toBeNull();
    expect(configuracionDeRelevos().generacion).toBe(0);
  });

  it('Traefik deja de leer a mitad: se avisa, se hace la pausa y la ruta no se queda publicada', async () => {
    Object.assign(TIEMPOS_RELEVO, { lecturaMs: 300 });
    // Una lectura y se para: Skyway lo da por vivo, publica y nadie viene a leer.
    traefik({ veces: 1 });
    const { s, nombre } = servicio(['app.acme.es']);
    const fin = await desplegar(s);
    expect(fin.status, fin.error ?? '').toBe('success');
    const p = parada(`${nombre}--prev`)!;
    expect(p.t - m.sondas.get(`http://${nombre}:80/health`)!).toBeGreaterThanOrEqual(300 + PAUSA_MS - HOLGURA_MS);
    expect(fin.logs ?? '').toContain('Traefik no ha leído a tiempo la ruta temporal del relevo');
    expect(publicado()).toEqual({ routers: {}, services: {} });
  });
});

describe('al arrancar tras un relevo cortado (Traefik conserva lo último que leyó)', () => {
  it('la limpieza espera a la primera lectura de Traefik y a que la aplique', async () => {
    Object.assign(TIEMPOS_RELEVO, { arranqueMs: 3000 });
    const t0 = Date.now();
    setTimeout(() => traefik({ veces: 1 }), 200);
    expect(await esperarPrimeraLectura()).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(200 + MARGEN_MS - HOLGURA_MS);
  });

  it('sin Traefik, deja de esperar al cabo del plazo', async () => {
    Object.assign(TIEMPOS_RELEVO, { arranqueMs: 150 });
    const t0 = Date.now();
    expect(await esperarPrimeraLectura()).toBe(false);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150 - HOLGURA_MS);
  });
});

describe('si algo falla a mitad, la ruta temporal no se queda publicada', () => {
  it('la parada de la copia anterior falla', async () => {
    const t = traefik();
    const { s, nombre } = servicio(['app.acme.es']);
    m.fallaParada = `${nombre}--prev`;
    const fin = await desplegar(s);
    expect(fin.status).toBe('failed');
    expect(fin.error ?? '').toContain('Docker no responde');
    // Llegó a publicarse y Traefik la leyó…
    expect(t.lecturas.some((l) => l.servidores.length > 0)).toBe(true);
    // … y al terminar el despliegue ya no está.
    expect(publicado()).toEqual({ routers: {}, services: {} });
  });

  it('la copia nueva no llega a atender: se la deja sin peticiones antes de pararla y vuelve la anterior', async () => {
    const t = traefik();
    const { s, nombre, anteriores } = servicio(['app.acme.es']);
    m.muere = true;
    const fin = await desplegar(s);
    expect(fin.status).toBe('failed');
    expect(fin.error ?? '').toContain('Su versión anterior sigue en ejecución');

    // La copia que se descarta estaba en el balanceo de Traefik desde que nació:
    // al pararla, Traefik ya mandaba el dominio solo a la anterior.
    const p = parada(nombre)!;
    expect(p, 'la copia nueva se para').toBeTruthy();
    expect(p.leido?.servidores).toEqual([url(anteriores[nombre])]);
    expect(p.leido?.reglas).toEqual(['Host(`app.acme.es`)']);
    expect(p.t - p.leido!.desde).toBeGreaterThanOrEqual(MARGEN_MS - HOLGURA_MS);
    // La anterior no se toca y recupera su nombre.
    expect(parada(`${nombre}--prev`)).toBeUndefined();
    expect(m.copias.get(nombre)).toMatchObject({ ip: anteriores[nombre], enMarcha: true });
    expect(t.lecturas.at(-1)?.servidores ?? []).toEqual([]);
    expect(publicado()).toEqual({ routers: {}, services: {} });
  });

  // La última: tras el apagado, el desplegador ya no arranca nada más.
  it('Skyway se apaga a mitad: no espera más, retira la ruta y no para la copia anterior', async () => {
    Object.assign(TIEMPOS_RELEVO, { lecturaMs: 20_000 });
    traefik({ veces: 1 });
    const { s, nombre } = servicio(['app.acme.es']);
    const dep = triggerDeploy(s.id, 'manual');
    // Hasta que el relevo publica su ruta y se queda esperando a un Traefik que ya no lee.
    const limite = Date.now() + 10_000;
    while (Object.keys(publicado().routers).length === 0 && Date.now() < limite) await new Promise((r) => setTimeout(r, 10));
    expect(Object.keys(publicado().routers)).toHaveLength(1);

    // Traefik vuelve a leer: el apagado espera a que se lleve la configuración ya sin la ruta.
    pararTraefik?.();
    const t = traefik({ cadaMs: 300 });
    expect(t.lecturas.at(-1)?.servidores).toHaveLength(1);
    const t0 = Date.now();
    await abortActiveDeployments(3000);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(t.lecturas.at(-1)?.servidores, 'Traefik ha leído la retirada antes de que Skyway deje de contestar').toEqual([]);
    const fin = getDeployment(dep.id)!;
    expect(fin.status).toBe('canceled');
    expect(fin.interrupted).toBe(1);
    expect(publicado()).toEqual({ routers: {}, services: {} });
    // Las dos copias siguen en marcha: el siguiente arranque retira la nueva y reintenta.
    expect(parada(`${nombre}--prev`)).toBeUndefined();
    expect(m.copias.get(nombre)?.enMarcha).toBe(true);
    expect(m.copias.get(`${nombre}--prev`)?.enMarcha).toBe(true);
  });
});
