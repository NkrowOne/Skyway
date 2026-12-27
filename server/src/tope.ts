/**
 * Tope real de la cuenta. En una cuenta `cerrado` o `ampliable` todo servicio
 * lleva límite de CPU y de RAM, y la suma de límites (por réplicas) nunca pasa
 * del tope: la cuota en `cerrado`, el techo en `ampliable`. Es el modelo de
 * Kubernetes (ResourceQuota + LimitRange) con lo único que Docker aplica por
 * contenedor (`NanoCpus`, `Memory`, `MemorySwap`): no hay cgroups padre.
 *
 * Los límites que pone Skyway se guardan en la configuración del servicio como
 * límites normales (`cpus`, `memoryMb`), marcados en `limitesAuto` para que el
 * panel diga quién los puso. No hay una capa oculta de «límites efectivos».
 *
 * Aquí viven:
 * - el reparto (puro, sin Docker): qué límite le toca a cada servicio sin él;
 * - las guardas de alta y de edición, que `db.ts` llama desde `createService`
 *   y `updateService`: ningún camino que cree o cambie un servicio se salta el
 *   tope, venga de donde venga (panel, plantillas, importación, API);
 * - la aplicación en caliente a los contenedores en marcha.
 */
import {
  bumpConfigRev,
  createSubscription,
  getProduct,
  getProject,
  getService,
  getWorkspace,
  listActiveSubscriptions,
  listWorkspaceServices,
  setGuardaServicios,
  updateService,
} from './db';
import { dockerAvailable } from './docker/client';
import { replicaName, updateResources } from './docker/containers';
import { dockerSnapshot } from './docker/sampler';
import {
  ConsumoCuenta,
  Tope,
  consumoDeCuenta,
  excesoCobrable,
  medidoresDeExceso,
  effectiveQuota,
  productosDeExceso,
  serviceReplicas,
  serviceReservation,
  workspaceAllocation,
  workspaceOfProject,
  workspacePlan,
} from './quota';
import { ConsumptionMode, PlanRow, ServiceConfig, ServiceRow, ServiceType, SubscriptionRow, WorkspaceRow } from './types';

/** Límite mínimo de CPU por contenedor (núcleos): el mismo que admite Ajustes del servicio → Recursos. */
export const CPU_MINIMA = 0.1;
/** Límite mínimo de RAM por contenedor (MB). */
export const RAM_MINIMA_MB = 64;
/** Límite por defecto de un servicio nuevo, si queda tanto: si no, lo que quede. */
export const CPU_POR_DEFECTO = 0.5;
export const RAM_POR_DEFECTO_MB = 512;
/**
 * MySQL no llega a arrancar con menos: el núcleo lo detiene mientras crea sus ficheros y la base queda
 * a medias, sin sus usuarios, y ya no sirve aunque luego se amplíe el límite.
 */
export const RAM_MINIMA_MYSQL_MB = 512;
/**
 * Margen de RAM sobre el uso actual: un límite por debajo de `uso × 1,25` deja
 * al servicio a un pico de que el kernel lo mate (OOM).
 */
export const MARGEN_RAM = 0.25;

const r2 = (n: number): number => Math.round(n * 100) / 100;
const floor2 = (n: number): number => Math.floor(n * 100 + 1e-6) / 100;
const fmt = (n: number): string => new Intl.NumberFormat('es-ES', { maximumFractionDigits: 2 }).format(n);

/** Error de tope: `app.ts` lo devuelve como 409 con este mensaje. */
export class TopeError extends Error {
  statusCode = 409;
  code: string;
  constructor(message: string, code = 'quota_cap') {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Reparto
// ---------------------------------------------------------------------------

export interface ServicioReparto {
  id: string;
  name: string;
  type: ServiceType;
  replicas: number;
  /** Límites ya escritos (por contenedor); null = sin límite. */
  cpus: number | null;
  memoryMb: number | null;
  /** RAM que usa ahora el contenedor que más usa (bytes); null si no hay dato. */
  usoMemBytes: number | null;
}

export interface LineaReparto {
  serviceId: string;
  name: string;
  replicas: number;
  /** Límite por contenedor tras el reparto. */
  cpus: number;
  memoryMb: number;
  /** true = lo asigna este reparto; false = ya estaba escrito. */
  cpuAsignada: boolean;
  memoriaAsignada: boolean;
  /** Uso actual de RAM del contenedor que más usa (MB); null sin dato. */
  usoMemoriaMb: number | null;
  /** El límite de RAM asignado queda por debajo del uso actual con su margen. */
  riesgoRam: boolean;
  aviso: string | null;
}

export type CodigoBloqueo = 'suma_sobre_tope' | 'sin_hueco';

export interface Reparto {
  cap: Tope;
  lineas: LineaReparto[];
  /** Suma de límites × réplicas tras el reparto. */
  total: Tope;
  /** Motivos que impiden aplicar (no se saltan con `forzar`). */
  bloqueos: { code: CodigoBloqueo; dimension: 'cpu' | 'memory'; message: string }[];
  /** Servicios con riesgo de caída por RAM (se aplican solo con `forzar`). */
  riesgos: string[];
  /** Hay algo que asignar (algún servicio sin límite en alguna dimensión). */
  cambios: boolean;
}

/**
 * Reparte lo que queda del tope entre los contenedores sin límite.
 * - CPU: a partes iguales entre contenedores (cada réplica cuenta como uno).
 * - RAM: en proporción a lo que usa ahora cada uno; el que no da dato pesa como
 *   la media de los que sí (a partes iguales si ninguno lo da). Nadie baja del
 *   mínimo: al que le tocaría menos se le da el mínimo y el resto se reparte
 *   entre los demás.
 */
export function calcularReparto(cap: Tope, servicios: ServicioReparto[]): Reparto {
  const bloqueos: Reparto['bloqueos'] = [];

  // --- CPU ---
  const conCpu = servicios.filter((s) => s.cpus != null && s.cpus > 0);
  const sinCpu = servicios.filter((s) => !(s.cpus != null && s.cpus > 0));
  const cpuEscrita = r2(conCpu.reduce((a, s) => a + s.cpus! * s.replicas, 0));
  const cpuLibre = cap.cpuCores - cpuEscrita;
  const contenedoresSinCpu = sinCpu.reduce((a, s) => a + s.replicas, 0);
  let cpuPorContenedor = 0;
  if (cpuEscrita > cap.cpuCores + 0.001) {
    bloqueos.push({
      code: 'suma_sobre_tope',
      dimension: 'cpu',
      message: `Los límites de CPU ya escritos suman ${fmt(cpuEscrita)} núcleos y el tope es de ${fmt(cap.cpuCores)}. Baja el límite de algún servicio o amplía la cuota.`,
    });
  } else if (contenedoresSinCpu > 0) {
    cpuPorContenedor = floor2(cpuLibre / contenedoresSinCpu);
    if (cpuPorContenedor < CPU_MINIMA) {
      bloqueos.push({
        code: 'sin_hueco',
        dimension: 'cpu',
        message: `Quedan ${fmt(Math.max(0, r2(cpuLibre)))} núcleos de CPU para ${contenedoresSinCpu} ${contenedoresSinCpu === 1 ? 'contenedor' : 'contenedores'} sin límite (mínimo ${fmt(CPU_MINIMA)} cada uno). Baja el límite de otro servicio o amplía la cuota.`,
      });
      cpuPorContenedor = 0;
    }
  }

  // --- RAM ---
  const conMem = servicios.filter((s) => s.memoryMb != null && s.memoryMb > 0);
  const sinMem = servicios.filter((s) => !(s.memoryMb != null && s.memoryMb > 0));
  const memEscrita = conMem.reduce((a, s) => a + s.memoryMb! * s.replicas, 0);
  const memLibre = cap.memoryMb - memEscrita;
  const contenedoresSinMem = sinMem.reduce((a, s) => a + s.replicas, 0);
  const memPorServicio = new Map<string, number>();
  if (memEscrita > cap.memoryMb) {
    bloqueos.push({
      code: 'suma_sobre_tope',
      dimension: 'memory',
      message: `Los límites de RAM ya escritos suman ${fmt(memEscrita)} MB y el tope es de ${fmt(cap.memoryMb)} MB. Baja el límite de algún servicio o amplía la cuota.`,
    });
  } else if (contenedoresSinMem > 0) {
    if (memLibre < contenedoresSinMem * RAM_MINIMA_MB) {
      bloqueos.push({
        code: 'sin_hueco',
        dimension: 'memory',
        message: `Quedan ${fmt(Math.max(0, memLibre))} MB de RAM para ${contenedoresSinMem} ${contenedoresSinMem === 1 ? 'contenedor' : 'contenedores'} sin límite (mínimo ${RAM_MINIMA_MB} MB cada uno). Baja el límite de otro servicio o amplía la cuota.`,
      });
    } else {
      // Peso por contenedor: su uso; sin dato, la media de los conocidos.
      const conocidos = sinMem.filter((s) => s.usoMemBytes != null && s.usoMemBytes > 0);
      const media = conocidos.length > 0 ? conocidos.reduce((a, s) => a + s.usoMemBytes!, 0) / conocidos.length : 1;
      const peso = (s: ServicioReparto) => (s.usoMemBytes != null && s.usoMemBytes > 0 ? s.usoMemBytes : media);
      // Reparto con mínimo: se fija en el mínimo a quien no llega y se repite con el resto.
      let pendientes = [...sinMem];
      let libre = memLibre;
      for (;;) {
        const pesoTotal = pendientes.reduce((a, s) => a + peso(s) * s.replicas, 0);
        const cortos = pendientes.filter((s) => Math.floor((libre * peso(s)) / pesoTotal) < RAM_MINIMA_MB);
        if (cortos.length === 0) {
          for (const s of pendientes) memPorServicio.set(s.id, Math.floor((libre * peso(s)) / pesoTotal));
          break;
        }
        for (const s of cortos) {
          memPorServicio.set(s.id, RAM_MINIMA_MB);
          libre -= RAM_MINIMA_MB * s.replicas;
        }
        pendientes = pendientes.filter((s) => !cortos.includes(s));
        if (pendientes.length === 0) break;
      }
    }
  }

  const riesgos: string[] = [];
  const lineas: LineaReparto[] = servicios.map((s) => {
    const cpuAsignada = !(s.cpus != null && s.cpus > 0);
    const memoriaAsignada = !(s.memoryMb != null && s.memoryMb > 0);
    const cpus = cpuAsignada ? cpuPorContenedor : s.cpus!;
    const memoryMb = memoriaAsignada ? memPorServicio.get(s.id) ?? 0 : s.memoryMb!;
    const usoMb = s.usoMemBytes != null ? Math.ceil(s.usoMemBytes / (1024 * 1024)) : null;
    const necesario = usoMb != null ? Math.ceil(usoMb * (1 + MARGEN_RAM)) : null;
    const riesgoRam = memoriaAsignada && memoryMb > 0 && necesario != null && memoryMb < necesario;
    if (riesgoRam) riesgos.push(s.id);
    return {
      serviceId: s.id,
      name: s.name,
      replicas: s.replicas,
      cpus,
      memoryMb,
      cpuAsignada,
      memoriaAsignada,
      usoMemoriaMb: usoMb,
      riesgoRam,
      aviso: riesgoRam
        ? `Usa ${fmt(usoMb!)} MB y le tocarían ${fmt(memoryMb)} MB (necesita ${fmt(necesario!)} MB con el margen del ${Math.round(MARGEN_RAM * 100)} %): puede caerse por falta de memoria.`
        : null,
    };
  });

  return {
    cap,
    lineas,
    total: {
      cpuCores: r2(lineas.reduce((a, l) => a + l.cpus * l.replicas, 0)),
      memoryMb: lineas.reduce((a, l) => a + l.memoryMb * l.replicas, 0),
    },
    bloqueos,
    riesgos,
    cambios: lineas.some((l) => l.cpuAsignada || l.memoriaAsignada),
  };
}

// ---------------------------------------------------------------------------
// Uso actual y aplicación (Docker)
// ---------------------------------------------------------------------------

/**
 * Fuentes externas del tope, en un objeto para que las pruebas las sustituyan
 * sin Docker: el uso de RAM por servicio y la aplicación en caliente.
 */
export const fuentesTope = {
  /** RAM (bytes) del contenedor que más usa de cada servicio en marcha. Vacío sin Docker. */
  async usoMemoria(serviceIds: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (serviceIds.length === 0 || !(await dockerAvailable())) return out;
    const snap = await dockerSnapshot(15_000, { stats: true });
    for (const id of serviceIds) {
      const usos = (snap.byService.get(id)?.perReplica ?? []).map((r) => r.stats?.memUsage ?? 0).filter((n) => n > 0);
      if (usos.length > 0) out.set(id, Math.max(...usos));
    }
    return out;
  },
  /** Aplica los límites a un contenedor en marcha. */
  async aplicar(contenedor: string, cpus: number, memoryMb: number): Promise<void> {
    await updateResources(contenedor, cpus, memoryMb);
  },
  dockerDisponible: (): Promise<boolean> => dockerAvailable(),
};

function aServicioReparto(s: ServiceRow, uso: Map<string, number>): ServicioReparto {
  const cfg = s.config as ServiceConfig & { cpus?: number | null; memoryMb?: number | null };
  return {
    id: s.id,
    name: s.name,
    type: s.type,
    replicas: serviceReplicas(s.type, cfg),
    cpus: typeof cfg.cpus === 'number' && cfg.cpus > 0 ? cfg.cpus : null,
    memoryMb: typeof cfg.memoryMb === 'number' && cfg.memoryMb > 0 ? cfg.memoryMb : null,
    usoMemBytes: uso.get(s.id) ?? null,
  };
}

/** Reparto de la cuenta con un tope dado (los servicios, de la base AHORA). */
export function repartoDeCuenta(workspaceId: string, cap: Tope, uso: Map<string, number>, extra: ServiceRow[] = []): Reparto {
  const servicios = [...listWorkspaceServices(workspaceId), ...extra];
  return calcularReparto(cap, servicios.map((s) => aServicioReparto(s, uso)));
}

/** Uso de RAM de los servicios de la cuenta (y de los `extra` que van a entrar en ella). */
export async function usoDeCuenta(workspaceId: string, extra: ServiceRow[] = []): Promise<Map<string, number>> {
  return fuentesTope.usoMemoria([...listWorkspaceServices(workspaceId), ...extra].map((s) => s.id));
}

/** Marca de «límite puesto por Skyway» en la configuración del servicio. */
export interface LimitesAuto {
  cpu?: boolean;
  memory?: boolean;
}

/**
 * Escribe en la configuración los límites que asigna el reparto. Síncrono: va
 * en la misma tanda que la comprobación y que el cambio de la cuenta.
 * Devuelve los servicios tocados.
 */
export function escribirReparto(reparto: Reparto): string[] {
  const tocados: string[] = [];
  for (const l of reparto.lineas) {
    if (!l.cpuAsignada && !l.memoriaAsignada) continue;
    const s = getService(l.serviceId);
    if (!s) continue;
    const cfg = { ...(s.config as any) };
    const auto: LimitesAuto = { ...(cfg.limitesAuto ?? {}) };
    if (l.cpuAsignada) {
      cfg.cpus = l.cpus;
      auto.cpu = true;
    }
    if (l.memoriaAsignada) {
      cfg.memoryMb = l.memoryMb;
      auto.memory = true;
    }
    cfg.limitesAuto = auto;
    updateService(s.id, s.name, cfg);
    tocados.push(s.id);
  }
  return tocados;
}

/**
 * Aplica en caliente a los contenedores en marcha los límites recién escritos.
 * Un contenedor que no existe los tomará al crearse; si Docker no está o falla,
 * el servicio queda con «cambios sin desplegar». Nunca lanza.
 */
export async function aplicarEnCaliente(serviceIds: string[]): Promise<{ aplicados: string[]; pendientes: string[] }> {
  const aplicados: string[] = [];
  const pendientes: string[] = [];
  if (serviceIds.length === 0) return { aplicados, pendientes };
  const hayDocker = await fuentesTope.dockerDisponible().catch(() => false);
  for (const id of serviceIds) {
    const s = getService(id);
    const project = s ? getProject(s.project_id) : undefined;
    if (!s || !project) continue;
    const cfg = s.config as any;
    if (!hayDocker) {
      pendientes.push(id);
      continue;
    }
    try {
      for (let i = 1; i <= serviceReplicas(s.type, cfg); i++) {
        try {
          await fuentesTope.aplicar(replicaName(project, s, i), cfg.cpus, cfg.memoryMb);
        } catch (err: any) {
          if (err?.statusCode !== 404) throw err;
        }
      }
      aplicados.push(id);
    } catch {
      pendientes.push(id);
    }
  }
  if (pendientes.length > 0) bumpConfigRev(pendientes);
  return { aplicados, pendientes };
}

// ---------------------------------------------------------------------------
// Guardas de alta y edición (las llama db.ts)
// ---------------------------------------------------------------------------

const SIN_CUOTA = 'no queda cuota: baja el límite de otro servicio o amplía la cuota';

/**
 * Límite por defecto de un servicio nuevo: el de por defecto si cabe y, si no,
 * lo que quede. Se guarda el mínimo para cada servicio que la cuenta aún puede
 * crear (`huecos`): así el primero no se lleva todo y el número de servicios
 * del plan sigue siendo alcanzable. null = no queda ni el mínimo.
 */
function limitePorDefecto(libre: number, replicas: number, huecos: number, porDefecto: number, minimo: number, redondeo: (n: number) => number): number | null {
  if (redondeo(libre / replicas) < minimo) return null;
  const reserva = Math.max(0, huecos - 1) * minimo;
  return Math.max(minimo, redondeo(Math.min(porDefecto, (libre - reserva) / replicas)));
}

/**
 * Alta de un servicio en una cuenta con tope: el que no trae límite recibe uno
 * por defecto de lo que quede, y el que lo trae tiene que caber. Modifica `cfg`.
 */
export function guardaAlta(projectId: string, type: ServiceType, cfg: ServiceConfig): void {
  const ws = workspaceOfProject(projectId);
  if (!ws) return;
  const cap = consumoDeCuenta(ws, workspacePlan(ws)).cap;
  if (!cap) return;
  const c = cfg as any;
  const alloc = workspaceAllocation(ws.id);
  const reps = serviceReplicas(type, c);
  const auto: LimitesAuto = { ...(c.limitesAuto ?? {}) };
  // Servicios que la cuenta aún puede crear, contando este.
  const huecos = Math.max(1, effectiveQuota(ws, workspacePlan(ws)).maxServices - alloc.services);

  const cpuLibre = cap.cpuCores - alloc.cpuCores;
  if (typeof c.cpus === 'number' && c.cpus > 0) {
    if (c.cpus * reps > cpuLibre + 0.001) {
      throw new TopeError(`El servicio pide ${fmt(r2(c.cpus * reps))} núcleos de CPU y a la cuenta le quedan ${fmt(Math.max(0, r2(cpuLibre)))}: ${SIN_CUOTA}.`);
    }
  } else {
    const cpus = limitePorDefecto(cpuLibre, reps, huecos, CPU_POR_DEFECTO, CPU_MINIMA, floor2);
    if (cpus == null) throw new TopeError(`No se puede crear el servicio: a la cuenta le quedan ${fmt(Math.max(0, r2(cpuLibre)))} núcleos de CPU y ${SIN_CUOTA}.`);
    c.cpus = cpus;
    auto.cpu = true;
  }

  const memLibre = cap.memoryMb - alloc.memoryMb;
  if (typeof c.memoryMb === 'number' && c.memoryMb > 0) {
    if (c.memoryMb * reps > memLibre) {
      throw new TopeError(`El servicio pide ${fmt(c.memoryMb * reps)} MB de RAM y a la cuenta le quedan ${fmt(Math.max(0, memLibre))} MB: ${SIN_CUOTA}.`);
    }
  } else {
    const minimo = type === 'database' && (c as { template?: string }).template === 'mysql' ? RAM_MINIMA_MYSQL_MB : RAM_MINIMA_MB;
    const mem = limitePorDefecto(memLibre, reps, huecos, RAM_POR_DEFECTO_MB, minimo, Math.floor);
    if (mem == null) throw new TopeError(`No se puede crear el servicio: a la cuenta le quedan ${fmt(Math.max(0, memLibre))} MB de RAM y ${SIN_CUOTA}.`);
    c.memoryMb = mem;
    auto.memory = true;
  }
  if (auto.cpu || auto.memory) c.limitesAuto = auto;
}

/**
 * Edición de un servicio en una cuenta con tope: un límite no se pierde, y
 * ninguna dimensión puede SUBIR su reserva (límite o réplicas) por encima del
 * tope. Mantener o bajar siempre se admite, también en una cuenta que ya
 * estuviera por encima.
 *
 * Si la configuración nueva llega sin un límite que el servicio tenía (un
 * camino que la reconstruye entera), se conserva el anterior: modifica `cfg`.
 * Quitarlo adrede desde Ajustes del servicio → Recursos lo rechaza antes la ruta, con su
 * mensaje.
 */
export function guardaEdicion(serviceId: string, cfg: ServiceConfig): void {
  const old = getService(serviceId);
  if (!old) return;
  const ws = workspaceOfProject(old.project_id);
  if (!ws) return;
  const cap = consumoDeCuenta(ws, workspacePlan(ws)).cap;
  if (!cap) return;
  const antes = old.config as any;
  const ahora = cfg as any;
  const tenia = (v: unknown) => typeof v === 'number' && v > 0;
  if (tenia(antes.cpus) && !tenia(ahora.cpus)) {
    ahora.cpus = antes.cpus;
    if (antes.limitesAuto?.cpu) ahora.limitesAuto = { ...(ahora.limitesAuto ?? {}), cpu: true };
  }
  if (tenia(antes.memoryMb) && !tenia(ahora.memoryMb)) {
    ahora.memoryMb = antes.memoryMb;
    if (antes.limitesAuto?.memory) ahora.limitesAuto = { ...(ahora.limitesAuto ?? {}), memory: true };
  }
  const a = serviceReservation(old.type, antes);
  const n = serviceReservation(old.type, ahora);
  const alloc = workspaceAllocation(ws.id);
  if (n.cpuCores > a.cpuCores + 1e-9) {
    const total = r2(alloc.cpuCores - a.cpuCores + n.cpuCores);
    if (total > cap.cpuCores + 0.001) {
      throw new TopeError(`Los límites de CPU de la cuenta sumarían ${fmt(total)} núcleos y el tope es de ${fmt(cap.cpuCores)}: ${SIN_CUOTA}.`);
    }
  }
  if (n.memoryMb > a.memoryMb) {
    const total = alloc.memoryMb - a.memoryMb + n.memoryMb;
    if (total > cap.memoryMb) {
      throw new TopeError(`Los límites de RAM de la cuenta sumarían ${fmt(total)} MB y el tope es de ${fmt(cap.memoryMb)} MB: ${SIN_CUOTA}.`);
    }
  }
}

setGuardaServicios({ alCrear: guardaAlta, alActualizar: guardaEdicion });

// ---------------------------------------------------------------------------
// Cambios de tope (cuota, techo, plan) y exceso
// ---------------------------------------------------------------------------

/** Mensaje si la suma de límites de la cuenta no cabe en `cap`; null si cabe. */
export function sumaSobreTope(workspaceId: string, cap: Tope): string | null {
  const alloc = workspaceAllocation(workspaceId);
  if (alloc.cpuCores > cap.cpuCores + 0.001) {
    return `Los límites de CPU de sus servicios suman ${fmt(alloc.cpuCores)} núcleos y el tope quedaría en ${fmt(cap.cpuCores)}. Baja antes los límites de los servicios.`;
  }
  if (alloc.memoryMb > cap.memoryMb) {
    return `Los límites de RAM de sus servicios suman ${fmt(alloc.memoryMb)} MB y el tope quedaría en ${fmt(cap.memoryMb)} MB. Baja antes los límites de los servicios.`;
  }
  return null;
}

/**
 * Falla cerrado: motivo por el que una cuenta no puede quedar en `ampliable`
 * con un techo por encima de la cuota, o null si puede. `overage` son los
 * medidores de exceso que tendrá (suscripciones activas más los del plan).
 */
export function faltaProductoDeExceso(
  mode: string,
  quota: Tope,
  techo: Tope,
  overage: { cpu: boolean; memory: boolean },
): string | null {
  if (mode !== 'ampliable') return null;
  const faltan: string[] = [];
  if (techo.cpuCores > quota.cpuCores + 0.001 && !overage.cpu) faltan.push('CPU');
  if (techo.memoryMb > quota.memoryMb && !overage.memory) faltan.push('RAM');
  if (faltan.length === 0) return null;
  return `Para dejar el techo de ${faltan.join(' y de ')} por encima de la cuota es necesario un producto del catálogo que cobre ese exceso (medidor «exceso de ${faltan.join('» y «exceso de ')}»): suscribe la cuenta a uno o indícalo en el plan.`;
}

/**
 * Suscribe la cuenta a los productos de exceso de su plan `ampliable` (los que
 * aún no tenga activos). Se llama al asignar el plan, a mano o por la provisión
 * de un presupuesto. Devuelve las suscripciones creadas.
 */
export function suscribirExcesoDelPlan(ws: WorkspaceRow, plan: PlanRow | undefined, ahora = Date.now()): SubscriptionRow[] {
  if (!plan || plan.consumption_mode !== 'ampliable') return [];
  const activas = new Set(listActiveSubscriptions(ws.id).map((s) => s.product_id));
  const creadas: SubscriptionRow[] = [];
  for (const pid of productosDeExceso(plan)) {
    const product = getProduct(pid);
    if (!product || product.archived || !product.active || activas.has(pid)) continue;
    creadas.push(
      createSubscription({
        workspace_id: ws.id,
        product_id: product.id,
        service_id: null,
        qty: 1,
        unit_cents: null,
        currency: product.currency,
        interval: product.interval === 'yearly' ? 'yearly' : 'monthly',
        status: 'active',
        anchor_day: ws.billing_day,
        started_at: ahora,
        cancelled_at: null,
      }),
    );
    activas.add(pid);
  }
  return creadas;
}

/** Medidores de exceso que tendrá la cuenta: los de sus suscripciones activas más, si se la va a suscribir, los del plan. */
export function excesoPrevisto(ws: WorkspaceRow, plan: PlanRow | undefined, suscribirPlan: boolean): { cpu: boolean; memory: boolean } {
  const actual = excesoCobrable(ws.id);
  if (!suscribirPlan || !plan || plan.consumption_mode !== 'ampliable') return actual;
  const delPlan = medidoresDeExceso(productosDeExceso(plan));
  return { cpu: actual.cpu || delPlan.cpu, memory: actual.memory || delPlan.memory };
}

/**
 * Motivo por el que una cuenta no puede pasar a `plan` (sus límites no caben
 * en el tope que tendría), o null si cabe. Para los caminos automáticos que
 * asignan plan (provisión de un presupuesto).
 */
export function planNoCabe(ws: WorkspaceRow, plan: PlanRow): string | null {
  const futuro: WorkspaceRow = { ...ws, plan_id: plan.id };
  const cap = consumoDeCuenta(futuro, plan, excesoPrevisto(futuro, plan, true)).cap;
  return cap ? sumaSobreTope(ws.id, cap) : null;
}

/** Cambio pedido sobre el consumo de una cuenta (lo que acepta `PATCH /api/workspaces/:id`). */
export interface CambioConsumo {
  planId?: string | null;
  cpuCores?: number | null;
  memoryMb?: number | null;
  consumptionMode?: ConsumptionMode | null;
  cpuCeiling?: number | null;
  memoryCeilingMb?: number | null;
}

export interface PlanConsumo {
  /** La cuenta como quedaría. */
  futuro: WorkspaceRow;
  plan: PlanRow | undefined;
  antes: ConsumoCuenta;
  despues: ConsumoCuenta;
  /** Hay que suscribir la cuenta a los productos de exceso del plan. */
  suscribir: boolean;
  /** El tope cambia (o aparece): hay que comprobar y repartir. */
  tocaTope: boolean;
  /** Error de validación (400) o de falta de producto de exceso (409). */
  error: { status: 400 | 409; code: string; message: string } | null;
}

/** Calcula cómo quedaría el consumo de la cuenta con el cambio, sin tocar nada. */
export function planificarConsumo(ws: WorkspaceRow, cambio: CambioConsumo): PlanConsumo {
  const futuro: WorkspaceRow = { ...ws };
  if (cambio.planId !== undefined) futuro.plan_id = cambio.planId || null;
  if (cambio.cpuCores !== undefined) futuro.cpu_cores = cambio.cpuCores;
  if (cambio.memoryMb !== undefined) futuro.memory_mb = cambio.memoryMb;
  if (cambio.consumptionMode !== undefined) futuro.consumption_mode = cambio.consumptionMode;
  if (cambio.cpuCeiling !== undefined) futuro.cpu_ceiling = cambio.cpuCeiling;
  if (cambio.memoryCeilingMb !== undefined) futuro.memory_ceiling_mb = cambio.memoryCeilingMb;
  const plan = workspacePlan(futuro);
  const antes = consumoDeCuenta(ws, workspacePlan(ws));
  const cambiaPlan = (futuro.plan_id ?? null) !== (ws.plan_id ?? null);
  const modoDespues = futuro.consumption_mode ?? plan?.consumption_mode ?? 'cerrado';
  const suscribir = (cambiaPlan || modoDespues !== antes.mode) && modoDespues === 'ampliable' && plan?.consumption_mode === 'ampliable';
  const overage = excesoPrevisto(futuro, plan, suscribir);
  const despues = consumoDeCuenta(futuro, plan, overage);
  const quota = effectiveQuota(futuro, plan);
  let error: PlanConsumo['error'] = null;
  if (futuro.cpu_ceiling != null && futuro.cpu_ceiling < quota.cpuCores - 0.001 && (cambio.cpuCeiling != null || despues.mode === 'ampliable')) {
    error = { status: 400, code: 'validation', message: `El techo de CPU (${fmt(futuro.cpu_ceiling)} núcleos) no puede ser menor que la cuota (${fmt(quota.cpuCores)}).` };
  } else if (futuro.memory_ceiling_mb != null && futuro.memory_ceiling_mb < quota.memoryMb && (cambio.memoryCeilingMb != null || despues.mode === 'ampliable')) {
    error = { status: 400, code: 'validation', message: `El techo de RAM (${fmt(futuro.memory_ceiling_mb)} MB) no puede ser menor que la cuota (${fmt(quota.memoryMb)} MB).` };
  } else {
    const falta = faltaProductoDeExceso(
      despues.mode,
      { cpuCores: quota.cpuCores, memoryMb: quota.memoryMb },
      { cpuCores: despues.cpuCeiling, memoryMb: despues.memoryCeilingMb },
      overage,
    );
    if (falta) error = { status: 409, code: 'overage_product_required', message: falta };
  }
  const tocaTope = !!despues.cap && JSON.stringify(despues.cap) !== JSON.stringify(antes.cap);
  return { futuro, plan, antes, despues, suscribir, tocaTope, error };
}

/**
 * Motivo por el que una suscripción activa no se puede pausar, cancelar ni
 * eliminar: es la que cobra el exceso de una cuenta `ampliable` con el techo
 * por encima de la cuota. null si se puede.
 */
export function bajaDeExcesoBloqueada(sub: SubscriptionRow): string | null {
  if (sub.status !== 'active') return null;
  const ws = getWorkspace(sub.workspace_id);
  if (!ws) return null;
  const plan = workspacePlan(ws);
  const sin = medidoresDeExceso(listActiveSubscriptions(ws.id).filter((x) => x.id !== sub.id).map((x) => x.product_id));
  const consumo = consumoDeCuenta(ws, plan, sin);
  const quota = effectiveQuota(ws, plan);
  const falta = faltaProductoDeExceso(consumo.mode, quota, { cpuCores: consumo.cpuCeiling, memoryMb: consumo.memoryCeilingMb }, sin);
  return falta
    ? 'Este servicio cobra el exceso de una cuenta con consumo ampliable. Antes, pasa la cuenta a consumo cerrado o iguala su techo a su cuota.'
    : null;
}
