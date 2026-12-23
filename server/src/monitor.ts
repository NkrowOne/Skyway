import os from 'os';
import { fireAlert, resolveServiceAlerts } from './alerts';
import {
  getSetting,
  latestDeploymentsByService,
  listProjects,
  listServicesForProjects,
  listWorkspaces,
  pruneMetrics,
  pruneUptime,
  recordHostDisk,
  recordHostMetrics,
  recordServiceDisk,
  recordServiceMetrics,
  recordUptimeSample,
  recordWorkspaceQuotaHour,
  resolveAlertsByDedupe,
  transaction,
} from './db';
import { diskUsageByService, hostDisk } from './disk';
import { dockerAvailable } from './docker/client';
import { configuredReplicas, replicaName } from './docker/containers';
import { dockerSnapshot } from './docker/sampler';
import { explainExitCode } from './deploy/diagnose';
import { netDelta, pruneNetCounters, pruneUsoBases, usoDelta } from './metrics';
import { consumoDeCuenta, effectiveQuota, workspacePlan } from './quota';
import { Medida, anotarMedida, medidaNueva, veredicto } from './sostenido';
import { ContainerState } from './types';
import { fmtBytesEs, withTimeout } from './util';

const TICK_MS = 30_000;
const RESTART_WINDOW_MS = 10 * 60_000;
/** Un servicio que vuelve a ir alto de CPU o de memoria no se avisa más de una vez al día. */
const REPETIR_USO_ALTO_MS = 24 * 3_600_000;
/** Cada cuántos ticks se revisan las cuotas de disco (~5 min). */
const DISK_CHECK_EVERY = 10;

interface Tracked {
  state: ContainerState;
  restartSamples: { ts: number; count: number }[];
  /** Contenedor al que corresponden las medidas: con otro (un despliegue) se empieza de cero. */
  contenedor: string | null;
  cpu: Medida;
  mem: Medida;
}

const tracked = new Map<string, Tracked>();
const manualActions = new Map<string, number>();
/** Una acción manual solo cuenta unos minutos (ver `recentManualAction`); después se olvida. */
const MANUAL_ACTION_TTL_MS = 10 * 60_000;

/** Las rutas marcan acciones manuales para no alertar de "caídas" provocadas por el usuario. */
export function markManualAction(serviceId: string): void {
  manualActions.set(serviceId, Date.now());
}

function recentManualAction(serviceId: string, windowMs = 3 * 60_000): boolean {
  const ts = manualActions.get(serviceId);
  return !!ts && Date.now() - ts < windowMs;
}

/** El de la réplica más cargada. Una medida puede pasarse del límite por poco: «el 101 % de su límite» parecería un error. */
const porcentajeMayor = (pcts: number[]): number => Math.min(100, Math.round(Math.max(...pcts)));

const enNucleos = (n: number): string => `${n.toLocaleString('es-ES', { maximumFractionDigits: 2 })} ${n === 1 ? 'núcleo' : 'núcleos'}`;

function num(key: string, fallback: number): number {
  const raw = getSetting(key);
  const n = raw === null ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Antigüedad tolerada de la foto de Docker. El monitor vigila tendencias
 * (caídas, bucles, CPU sostenida), no instantes, así que media ventana de tick
 * sobra — y así comparte muestreo con el panel en vez de duplicarlo.
 */
const SAMPLE_MAX_AGE_MS = 15_000;

/** `at` de la última foto evaluada, para no contar dos veces la misma en el histórico. */
let lastSnapshotAt = -1;

/** Un ciclo de vigilancia. Exportado para las pruebas: en marcha lo llama `startMonitor`. */
export async function tick(): Promise<void> {
  // Histórico de carga y RAM del host: no depende de Docker, así que va ANTES
  // de la guarda. Con el daemon caído se dejaba de registrar justo cuando la
  // gráfica del host más interesa.
  try {
    recordHostMetrics(os.loadavg()[0], os.totalmem() - os.freemem(), os.totalmem());
  } catch {
    /* best-effort */
  }
  // Sin daemon no se sabe nada de los contenedores, y NO se registra una
  // muestra de disponibilidad «caído»: con live-restore, o durante un
  // reinicio de dockerd, los contenedores siguen sirviendo aunque el daemon
  // no conteste, y penalizar el uptime por no poder mirar sería inventarse
  // una caída. Las páginas de estado calculan sobre las muestras que hay, así
  // que un hueco ni suma ni resta.
  if (!(await dockerAvailable())) return;
  // Una sola foto para todo el ciclo. Antes se preguntaba a Docker contenedor
  // a contenedor y en serie: con `stats` tardando ~1 s, un servidor con treinta
  // servicios no llegaba a terminar el ciclo dentro de su propio intervalo.
  const snap = await dockerSnapshot(SAMPLE_MAX_AGE_MS, { stats: true });
  // La misma foto que el tick anterior (un muestreo lento devolvió la caché,
  // o el stream la renovó justo antes) no puede contar dos veces en el
  // histórico: se evalúan las alertas igual, pero no se escribe telemetría.
  const repeated = snap.at === lastSnapshotAt;
  lastSnapshotAt = snap.at;

  const cpuThreshold = num('alertCpuPercent', 90);
  const memThreshold = num('alertMemPercent', 90);
  const sustainMin = num('alertSustainMinutes', 5);
  const sustainMs = sustainMin * 60_000;
  const hostCores = os.cpus().length;
  const nowMs = Date.now();
  // Réplicas con contador de red vivo este tick: las que desaparezcan se olvidan.
  const seenReplicas = new Set<string>();

  // Una consulta para todos los servicios en vez de una por proyecto cada 30 s.
  const projects = listProjects();
  const servicesByProject = listServicesForProjects(projects.map((p) => p.id));
  // El último despliegue de cada servicio, en una consulta: antes era una por
  // servicio y tick, y con decenas de servicios eran decenas cada 30 s.
  const latestDeploys = latestDeploymentsByService(
    [...servicesByProject.values()].flatMap((services) => services.map((s) => s.id)),
  );

  // Una sola transacción por tick: cada servicio escribía su muestra de
  // disponibilidad y la de consumo como dos confirmaciones sueltas (con
  // cuarenta servicios, ochenta cada 30 s), y las páginas tocadas por varias
  // se escribían en el WAL una vez por cada una. El bucle es síncrono.
  transaction(() => {
    for (const project of projects) {
      for (const service of servicesByProject.get(project.id) ?? []) {
        const totalReplicas = configuredReplicas(service);
        let runningReplicas = 0;
        let anyReplicaSeen = false;
        // Acumulador del consumo del servicio (suma de sus réplicas) para el histórico.
        // Los contadores de red se guardan crudos y el delta se calcula al final:
        // así una muestra incompleta (una réplica con stats caídos) no avanza la
        // línea base y no pierde bytes en el siguiente tick.
        const agg = { cpuPercent: 0, memUsage: 0, memLimit: 0 };
        const rawNet: { name: string; rx: number; tx: number }[] = [];
        // Lecturas crudas para el consumo real (CPU acumulada y RAM): el delta
        // se calcula al registrar, igual que la red.
        const rawUso: { name: string; containerId?: string; cpuTotalNs?: number; memUsage: number }[] = [];
        let statsReplicas = 0;
        const cfg = service.config as any;
        const nucleos: number = cfg.cpus > 0 ? cfg.cpus : hostCores;
        // Las réplicas comparten alerta: se avisa por cualquiera y solo se cierra
        // con todas vistas y bien. Si no, la que funciona cerraba la de la que falla.
        const vistas = { caidas: 0, inestables: 0, recuperada: false, faltan: false };
        const uso: { entry: Tracked; cpuPct: number; memPct: number | null }[] = [];
        for (let idx = 1; idx <= totalReplicas; idx++) {
        const name = replicaName(project, service, idx);
        const trackKey = `${service.id}#${idx}`;
        const replicaTag = totalReplicas > 1 ? ` (réplica ${idx}/${totalReplicas})` : '';
        const replica = snap.byService.get(service.id)?.perReplica.find((r) => r.index === idx);
        // Sin dato fiable de esta réplica se salta el ciclo: interpretar el
        // silencio de Docker como un cambio de estado dispararía alertas falsas.
        if (!replica || replica.unreachable) {
          vistas.faltan = true;
          continue;
        }
        const runtime = replica.runtime;
        if (runtime.state !== 'not_created') anyReplicaSeen = true;
        if (runtime.state === 'running') runningReplicas += 1;
        const prev = tracked.get(trackKey);
        const entry: Tracked = prev ?? {
          state: runtime.state,
          restartSamples: [],
          contenedor: null,
          cpu: medidaNueva(),
          mem: medidaNueva(),
        };

        // --- caída del servicio ---
        const wasUp = prev && (prev.state === 'running' || prev.state === 'restarting');
        const isDown = runtime.state === 'exited' || runtime.state === 'dead';
        if (isDown) vistas.caidas += 1;
        // Un servicio parado adrede desde el panel no está «caído».
        if (wasUp && isDown && !recentManualAction(service.id) && !service.stopped_at) {
          fireAlert({
            severity: 'critical',
            type: 'service_down',
            serviceId: service.id,
            title: `Servicio interrumpido: ${service.name}${replicaTag}`,
            message: `El contenedor de "${service.name}"${replicaTag} (proyecto ${project.name}) se detuvo inesperadamente.`,
            explanation: explainExitCode(runtime.exitCode),
            dedupe: true,
          });
        }
        if (runtime.state === 'running' && !!prev && prev.state !== 'running') {
          vistas.recuperada = true;
          entry.cpu = medidaNueva();
          entry.mem = medidaNueva();
        }

        // --- bucle de reinicios ---
        entry.restartSamples.push({ ts: nowMs, count: runtime.restartCount });
        entry.restartSamples = entry.restartSamples.filter((s) => nowMs - s.ts < RESTART_WINDOW_MS);
        const restartDelta = entry.restartSamples.length > 1
          ? runtime.restartCount - entry.restartSamples[0].count
          : 0;
        if (runtime.state !== 'not_created' && (runtime.state !== 'running' || restartDelta > 0)) vistas.inestables += 1;
        if (restartDelta >= 3) {
          fireAlert({
            severity: 'critical',
            type: 'crash_loop',
            serviceId: service.id,
            title: `Bucle de reinicios: ${service.name}${replicaTag}`,
            message: `"${service.name}"${replicaTag} se ha reiniciado ${restartDelta} veces en los últimos 10 minutos. Docker lo vuelve a iniciar (restart: unless-stopped), pero el proceso finaliza repetidamente.`,
            explanation: `${explainExitCode(runtime.exitCode)} Revisa la pestaña «Logs» del servicio: el error aparece justo antes de cada reinicio. Causas habituales: una variable de entorno que falta, una base de datos inaccesible o un puerto interno incorrecto.`,
            dedupe: true,
          });
        }

        // --- uso de recursos ---
        if (runtime.state === 'running') {
          // La réplica corre: su contador de red debe sobrevivir aunque getStats
          // falle puntualmente (si no, al recuperarse perdería el tramo del hueco).
          seenReplicas.add(name);
          const stats = replica.stats;
          if (stats) {
            // Muestra para el histórico: suma de todas las réplicas del servicio.
            statsReplicas += 1;
            agg.cpuPercent += stats.cpuPercent;
            agg.memUsage += stats.memUsage;
            agg.memLimit += stats.memLimit;
            rawNet.push({ name, rx: stats.netRx, tx: stats.netTx });
            rawUso.push({ name, containerId: stats.containerId, cpuTotalNs: stats.cpuTotalNs, memUsage: stats.memUsage });

            // Otro contenedor es otra versión o un reinicio manual: lo que llevaba el anterior no cuenta.
            if (stats.containerId && entry.contenedor !== stats.containerId) {
              if (entry.contenedor) {
                entry.cpu = medidaNueva();
                entry.mem = medidaNueva();
              }
              entry.contenedor = stats.containerId;
            }
            const cpuPct = (stats.cpuPercent / (nucleos * 100)) * 100;
            anotarMedida(entry.cpu, cpuPct >= cpuThreshold, nowMs);
            const memPct = stats.memLimit > 0 ? (stats.memUsage / stats.memLimit) * 100 : null;
            if (memPct !== null) anotarMedida(entry.mem, memPct >= memThreshold, nowMs);
            uso.push({ entry, cpuPct, memPct });
          }
        }

        entry.state = runtime.state;
        tracked.set(trackKey, entry);
        }

        // Resolución por estado, no por flanco: así se limpia también una alerta
        // anterior a un reinicio de Skyway (con `tracked` vacío no hay transición
        // observada). La notificación de "recuperado" sí que es solo del flanco.
        if (!vistas.faltan && runningReplicas > 0) {
          if (vistas.caidas === 0) resolveServiceAlerts(service.id, 'service_down', vistas.recuperada);
          if (vistas.inestables === 0) resolveServiceAlerts(service.id, 'crash_loop', false);
        }
        // Parado no consume; en marcha, hace falta la medida de todas para darlo por normal.
        const parado = !vistas.faltan && runningReplicas === 0;
        const medidas = !vistas.faltan && uso.length === runningReplicas;

        const cpu = parado ? 'normal' : veredicto(uso.map((u) => u.entry.cpu), nowMs, sustainMs);
        if (cpu === 'alta') {
          const pct = porcentajeMayor(uso.map((u) => u.cpuPct));
          fireAlert({
            severity: 'warning',
            type: 'cpu_high',
            serviceId: service.id,
            title: `CPU alta: ${service.name}`,
            message: `«${service.name}» lleva más de ${sustainMin} min al ${pct} % de ${cfg.cpus > 0 ? 'su límite de CPU' : 'la CPU del servidor'} (${enNucleos(nucleos)}).`,
            explanation:
              cfg.cpus > 0
                ? 'Aumenta su límite en Ajustes del servicio → Recursos o revisa el registro del servicio.'
                : 'No tiene límite y puede dejar sin CPU a los demás servicios. Establece uno en Ajustes del servicio → Recursos o revisa el registro del servicio.',
            dedupe: true,
            repetirTrasMs: REPETIR_USO_ALTO_MS,
          });
        } else if (cpu === 'normal' && medidas) {
          resolveServiceAlerts(service.id, 'cpu_high', false);
        }

        const conMemoria = uso.filter((u) => u.memPct !== null);
        const mem = parado ? 'normal' : veredicto(conMemoria.map((u) => u.entry.mem), nowMs, sustainMs);
        if (mem === 'alta') {
          const pct = porcentajeMayor(conMemoria.map((u) => u.memPct!));
          const conLimite = cfg.memoryMb > 0;
          fireAlert({
            severity: 'warning',
            type: 'mem_high',
            serviceId: service.id,
            title: `Memoria alta: ${service.name}`,
            message: `«${service.name}» utiliza el ${pct} % de ${conLimite ? `su límite (${cfg.memoryMb} MB)` : 'la RAM del servidor'}.`,
            explanation: conLimite
              ? 'Si llega al límite, el servicio se detiene. Aumenta su límite en Ajustes del servicio → Recursos o revisa el consumo de memoria.'
              : 'No tiene límite y puede dejar sin memoria a los demás servicios. Establece uno en Ajustes del servicio → Recursos.',
            dedupe: true,
            repetirTrasMs: REPETIR_USO_ALTO_MS,
          });
        } else if (mem === 'normal' && medidas) {
          resolveServiceAlerts(service.id, 'mem_high', false);
        }

        // Reconciliación del fallo de despliegue: si el despliegue VIGENTE es
        // correcto, no hay un problema de despliegue activo aunque la alerta de
        // fallo siga abierta (p. ej. se creó antes de existir la auto-resolución,
        // o el servicio se recuperó sin un despliegue nuevo). Así la campana solo
        // refleja problemas activos, sin que el usuario tenga que resolver a mano.
        const latestDeploy = latestDeploys.get(service.id);
        if (latestDeploy?.status === 'success') {
          resolveServiceAlerts(service.id, 'deploy_failed', false);
        }

        // La telemetría es best-effort: un fallo de escritura (p. ej. disco lleno)
        // no debe abortar el tick y dejar sin vigilar a los servicios siguientes.
        try {
          // Muestra de disponibilidad para las páginas de estado: cuenta como "en
          // marcha" si al menos una réplica corre. Antes del primer despliegue no
          // se registra nada (no penaliza el uptime).
          if (anyReplicaSeen && !repeated) recordUptimeSample(service.id, runningReplicas > 0);
          // Muestra de consumo: solo si TODAS las réplicas en marcha dieron stats,
          // para no sesgar la media con una lectura parcial. El delta de red se
          // calcula aquí (avanza la línea base) únicamente cuando se registra.
          if (!repeated && statsReplicas > 0 && statsReplicas === runningReplicas) {
            let netRxDelta = 0;
            let netTxDelta = 0;
            for (const r of rawNet) {
              const d = netDelta(r.name, r.rx, r.tx);
              netRxDelta += d.rx;
              netTxDelta += d.tx;
            }
            // Consumo real desde la muestra anterior de cada réplica: lo que
            // alimenta núcleo·h y GB·h. Un servicio que corre diez minutos
            // cuenta diez minutos, no la hora entera del cubo.
            let cpuNsDelta = 0;
            let memByteSeconds = 0;
            for (const r of rawUso) {
              const d = usoDelta(r.name, r, snap.at);
              cpuNsDelta += d.cpuNs;
              memByteSeconds += d.memByteSeconds;
            }
            recordServiceMetrics(service.id, { ...agg, netRxDelta, netTxDelta, cpuNsDelta, memByteSeconds }, project.workspace_id);
          }
        } catch {
          /* histórico best-effort: se reintenta en el siguiente tick */
        }
      }
    }
    // Cuota vigente de cada cuenta en esta hora: el exceso de una cuenta
    // `ampliable` se calcula contra la cuota que tenía en cada hora.
    if (!repeated) {
      try {
        for (const ws of listWorkspaces()) {
          const plan = workspacePlan(ws);
          const quota = effectiveQuota(ws, plan);
          recordWorkspaceQuotaHour(ws.id, consumoDeCuenta(ws, plan).mode, quota.cpuCores, quota.memoryMb);
        }
      } catch {
        /* best-effort: una hora sin cuota anotada no genera exceso */
      }
    }
  });

  // Se olvidan los contadores de red de réplicas que ya no corren.
  pruneNetCounters(seenReplicas);
  pruneUsoBases(seenReplicas);

  // Limpieza: servicios eliminados y réplicas por encima de las configuradas
  // (al bajar de 3 réplicas a 1, las claves «svc#2» y «svc#3» se quedaban
  // para siempre con su estado congelado).
  const replicasOf = new Map<string, number>();
  for (const services of servicesByProject.values()) for (const s of services) replicasOf.set(s.id, configuredReplicas(s));
  for (const key of tracked.keys()) {
    const [serviceId, idx] = key.split('#');
    const max = replicasOf.get(serviceId);
    if (max === undefined || Number(idx) > max) tracked.delete(key);
  }
  for (const [serviceId, ts] of manualActions) {
    if (nowMs - ts > MANUAL_ACTION_TTL_MS) manualActions.delete(serviceId);
  }
}

/** Disco del servidor: aviso al 90 %, crítico al 95 %, y se cierran por debajo del 85 %. */
export const DISCO_HOST_AVISO = 90;
export const DISCO_HOST_CRITICO = 95;
export const DISCO_HOST_CERRAR = 85;
export const DEDUPE_DISCO_HOST = 'system:host_disk';
export const DEDUPE_DISCO_HOST_CRITICO = 'system:host_disk_critico';

/**
 * Avisa del disco del servidor. Pendientes ya lo enseña en la bandeja, pero eso
 * solo lo ve quien abre el panel: con el disco lleno fallan despliegues, copias
 * y bases de datos, así que tiene que llegar a los canales. Entre el 85 y el
 * 90 % no se abre ni se cierra nada, para que no parpadee alrededor del umbral.
 */
export function vigilarDiscoHost(total: number, libre: number): void {
  if (!(total > 0)) return;
  const pct = Math.floor((1 - libre / total) * 100);
  if (pct < DISCO_HOST_CERRAR) {
    resolveAlertsByDedupe(DEDUPE_DISCO_HOST);
    resolveAlertsByDedupe(DEDUPE_DISCO_HOST_CRITICO);
    return;
  }
  if (pct < DISCO_HOST_AVISO) return;
  const critico = pct >= DISCO_HOST_CRITICO;
  fireAlert({
    severity: critico ? 'critical' : 'warning',
    type: 'host_disk',
    title: `Disco del servidor al ${pct} %`,
    message: `Quedan ${fmtBytesEs(libre)} libres de ${fmtBytesEs(total)}.`,
    explanation:
      'Con el disco lleno fallan los despliegues, las copias de seguridad y las bases de datos. Revisa qué crece en Monitor → Espacio (registros, imágenes antiguas, copias locales, volúmenes) y libera espacio desde Ajustes → Sistema; si crece por uso real, amplía el disco.',
    dedupeKey: critico ? DEDUPE_DISCO_HOST_CRITICO : DEDUPE_DISCO_HOST,
  });
}

/**
 * Vigila las cuotas de disco por servicio (config.diskMb): alerta al superar
 * la cuota y avisa antes (90%) para dar margen de reacción.
 */
async function checkDiskQuotas(): Promise<void> {
  // El disco del host no depende de Docker: va antes de la guarda, igual que la
  // carga y la RAM del host en `tick`.
  const hd = await hostDisk().catch(() => null);
  if (hd) {
    // Foto de disco del host para el histórico (una por cada ronda de disco, ~5 min).
    recordHostDisk(hd.total - hd.free, hd.total);
    vigilarDiscoHost(hd.total, hd.free);
  }
  if (!(await dockerAvailable())) return;
  const usage = await diskUsageByService();
  const projects = listProjects();
  const servicesByProject = listServicesForProjects(projects.map((p) => p.id));
  for (const project of projects) {
    for (const service of servicesByProject.get(project.id) ?? []) {
      const du = usage.get(service.id);
      // Foto de disco del servicio para el histórico (aunque no tenga cuota).
      if (du) recordServiceDisk(service.id, du.totalBytes, project.workspace_id);
      if (!du || !du.quotaMb) {
        // Sin cuota (o quitada): cualquier alerta de disco pendiente se cierra.
        resolveServiceAlerts(service.id, 'disk_quota', false);
        continue;
      }
      const quotaBytes = du.quotaMb * 1024 * 1024;
      const pct = (du.totalBytes / quotaBytes) * 100;
      if (pct >= 100) {
        resolveServiceAlerts(service.id, 'disk_quota_soon', false);
        fireAlert({
          severity: 'warning',
          type: 'disk_quota',
          serviceId: service.id,
          title: `Espacio asignado superado: ${service.name}`,
          message: `"${service.name}" (${project.name}) utiliza ${fmtBytesEs(du.totalBytes)} de los ${du.quotaMb} MB asignados (${Math.round(pct)}%).`,
          explanation:
            'La cuota es orientativa: el servicio sigue funcionando, pero ocupa más disco del previsto. Revisa qué crece (datos de la base de datos, archivos subidos, registros) desde Monitor → Espacio, amplía la cuota en Ajustes del servicio o libera espacio.',
          dedupe: true,
        });
      } else if (pct >= 90) {
        // Aviso anticipado (solo campana): da margen antes de rebasar la cuota.
        fireAlert({
          severity: 'info',
          type: 'disk_quota_soon',
          serviceId: service.id,
          title: `Espacio al ${Math.round(pct)}%: ${service.name}`,
          message: `"${service.name}" (${project.name}) utiliza ${fmtBytesEs(du.totalBytes)} de los ${du.quotaMb} MB asignados. Al superar el 100 % se generará una alerta.`,
          dedupe: true,
          quiet: true,
        });
        resolveServiceAlerts(service.id, 'disk_quota', false);
      } else {
        resolveServiceAlerts(service.id, 'disk_quota', false);
        if (pct < 85) resolveServiceAlerts(service.id, 'disk_quota_soon', false);
      }
    }
  }
}

let interval: NodeJS.Timeout | null = null;
let tickCount = 0;
let lastPrune = 0;
let tickRunning = false;
let diskRunning = false;
/**
 * Tope de la ronda de disco dentro del tick. `docker system df` puede tardar
 * minutos en un host grande, y esperándolo aquí el tick de 30 s dejaba de
 * vigilar caídas y de registrar el histórico hasta que volviera.
 */
const DISK_ROUND_TIMEOUT_MS = 3 * 60_000;

export function startMonitor(log: { warn: (msg: string) => void }): void {
  if (interval) return;
  interval = setInterval(() => {
    // Sin solape: con muchos contenedores un tick puede tardar más de 30 s
    // (getStats ~1 s por contenedor) y los ticks apilados duplicarían las
    // muestras de uptime y martillearían a Docker.
    if (tickRunning) return;
    tickRunning = true;
    (async () => {
      try {
        await tick();
      } catch (err: any) {
        log.warn(`monitor: ${err?.message || err}`);
      }
      tickCount += 1;
      if (tickCount % DISK_CHECK_EVERY === 0 && !diskRunning) {
        diskRunning = true;
        const round = checkDiskQuotas()
          .catch((err: any) => log.warn(`monitor disco: ${err?.message || err}`))
          .finally(() => {
            diskRunning = false;
          });
        // Si se pasa del tope, la ronda sigue por detrás y el tick siguiente no la repite.
        await withTimeout(round, DISK_ROUND_TIMEOUT_MS, () => undefined);
      }
      // Poda diaria del histórico de disponibilidad y de consumo (~90-92 días).
      if (Date.now() - lastPrune > 24 * 3600_000) {
        lastPrune = Date.now();
        try {
          pruneUptime();
          pruneMetrics();
        } catch (err: any) {
          log.warn(`monitor prune: ${err?.message || err}`);
        }
      }
    })().finally(() => {
      tickRunning = false;
    });
  }, TICK_MS);
  interval.unref();
}

/** Apagado ordenado: no arranca ningún ciclo más (el que esté en curso termina). */
export function stopMonitor(): void {
  if (interval) clearInterval(interval);
  interval = null;
}
