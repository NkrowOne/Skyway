/**
 * Medida del consumo (núcleo·h y GB·h) y exceso por hora de las cuentas
 * `ampliable`. El consumo es el real en el tiempo: un servicio que corre diez
 * minutos cuenta diez minutos, no la hora entera del cubo.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  closeDb,
  createProduct,
  createProject,
  createService,
  createSubscription,
  createWorkspaceRow,
  deleteInvoice,
  getWorkspace,
  initDb,
  listInvoices,
  negocioGet,
  negocioRun,
  recordServiceDisk,
  recordServiceMetrics,
  recordWorkspaceQuotaHour,
  updateWorkspace,
  workspaceOverageRange,
  workspaceUsageByProject,
  workspaceUsageRange,
  workspaceUsageSeries,
} from '../src/db';
import { USO_INTERVALO_MAX_MS, usoDelta } from '../src/metrics';
import { generateCycleDraft } from '../src/routes/billing';
import '../src/tope';

const HORA = 3_600_000;
const GB = 1e9;
/** Una hora fija y lejana de «ahora», para que cada prueba escriba en sus cubos. */
const H0 = Math.floor(Date.UTC(2026, 5, 10, 12) / HORA);

beforeAll(() => initDb());
afterAll(() => closeDb());
afterEach(() => vi.useRealTimers());

function enLaHora(hour: number, minuto = 0): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(hour * HORA + minuto * 60_000);
}

/** Cuenta «sin tope» (no pone límites) con un servicio, para escribir consumo. */
function cuentaConServicio(nombre: string) {
  const ws = createWorkspaceRow(nombre, { cpu_cores: 2, memory_mb: 2048 });
  updateWorkspace(ws.id, { consumption_mode: 'sin_tope' });
  const project = createProject(nombre, nombre.toLowerCase(), null, ws.id);
  const service = createService(project.id, 'web', 'web', 'image', { image: 'nginx', port: 80, domains: [] });
  return { ws: getWorkspace(ws.id)!, project, service };
}

/** Muestra del monitor: `nucleos` durante `segundos`, con `memBytes` de RAM. */
const muestra = (nucleos: number, segundos: number, memBytes: number) => ({
  cpuPercent: nucleos * 100,
  memUsage: memBytes,
  memLimit: 0,
  netRxDelta: 0,
  netTxDelta: 0,
  cpuNsDelta: nucleos * segundos * 1e9,
  memByteSeconds: memBytes * segundos,
});

describe('consumo entre dos muestras (usoDelta)', () => {
  it('la primera muestra no se cobra: no hay línea base', () => {
    expect(usoDelta('r1', { containerId: 'c1', cpuTotalNs: 5e12, memUsage: GB }, 1_000_000)).toEqual({ cpuNs: 0, memByteSeconds: 0 });
  });

  it('la segunda cobra los nanosegundos de CPU y los bytes × segundos de RAM del intervalo', () => {
    const d = usoDelta('r1', { containerId: 'c1', cpuTotalNs: 5e12 + 30e9, memUsage: GB }, 1_030_000);
    expect(d.cpuNs).toBe(30e9); // un núcleo entero durante 30 s
    expect(d.memByteSeconds).toBe(GB * 30);
  });

  it('un contenedor recreado (otro id) no hereda la base del anterior', () => {
    expect(usoDelta('r1', { containerId: 'c2', cpuTotalNs: 9e12, memUsage: GB }, 1_060_000)).toEqual({ cpuNs: 0, memByteSeconds: 0 });
    // Y desde ahí vuelve a medir con normalidad.
    expect(usoDelta('r1', { containerId: 'c2', cpuTotalNs: 9e12 + 15e9, memUsage: GB }, 1_090_000).cpuNs).toBe(15e9);
  });

  it('un contador que retrocede (el contenedor se reinició) no se cobra', () => {
    expect(usoDelta('r1', { containerId: 'c2', cpuTotalNs: 1e9, memUsage: GB }, 1_120_000)).toEqual({ cpuNs: 0, memByteSeconds: 0 });
  });

  it('de un hueco largo solo se cobra el intervalo máximo', () => {
    usoDelta('r2', { containerId: 'x', cpuTotalNs: 0, memUsage: GB }, 0);
    const hueco = USO_INTERVALO_MAX_MS * 10;
    const d = usoDelta('r2', { containerId: 'x', cpuTotalNs: (hueco / 1000) * 1e9, memUsage: GB }, hueco);
    expect(d.cpuNs).toBeCloseTo((USO_INTERVALO_MAX_MS / 1000) * 1e9, 0);
    expect(d.memByteSeconds).toBeCloseTo((GB * USO_INTERVALO_MAX_MS) / 1000, 0);
  });
});

describe('núcleo·h y GB·h por cubo', () => {
  it('un servicio que corre 10 minutos a 1 núcleo cuenta 0,17 núcleo·h, no 1', () => {
    const { ws, service } = cuentaConServicio('Fraccion');
    enLaHora(H0);
    // 20 muestras de 30 s = 10 minutos a un núcleo y 1 GB; el resto de la hora, parado.
    for (let i = 0; i < 20; i++) recordServiceMetrics(service.id, muestra(1, 30, GB), ws.id);
    const uso = workspaceUsageRange(ws.id, H0, H0 + 1);
    expect(uso.cpuCorePctHours / 100).toBeCloseTo(10 / 60, 5);
    expect(uso.memByteHours / GB).toBeCloseTo(10 / 60, 5);
    // La serie y el desglose por proyecto leen con la misma fórmula.
    const serie = workspaceUsageSeries(ws.id, H0, H0 + 1, 1);
    expect(serie[0].cpuCoreHours).toBeCloseTo(0.17, 2);
    expect(serie[0].ramGbHours).toBeCloseTo(0.17, 2);
    const porProyecto = workspaceUsageByProject(ws.id, H0, H0 + 1);
    expect(porProyecto[0].cpuCoreHours).toBeCloseTo(10 / 60, 5);
    expect(porProyecto[0].ramGbHours).toBeCloseTo(10 / 60, 5);
  });

  it('un contenedor recreado deja sin cobrar su primer intervalo', () => {
    const { ws, service } = cuentaConServicio('Recreado');
    enLaHora(H0);
    // El monitor escribe la muestra igual (cuenta para medias y picos), con consumo cero.
    recordServiceMetrics(service.id, { ...muestra(1, 30, GB), cpuNsDelta: 0, memByteSeconds: 0 }, ws.id);
    recordServiceMetrics(service.id, muestra(1, 30, GB), ws.id);
    expect(workspaceUsageRange(ws.id, H0, H0 + 1).cpuCorePctHours / 100).toBeCloseTo(30 / 3600, 6);
  });

  it('los cubos antiguos, sin la medida nueva, siguen con la fórmula anterior', () => {
    const { ws, service } = cuentaConServicio('Antiguo');
    // Cubo escrito por la versión anterior: sumas y muestras, sin cpu_ns ni mem_byte_s.
    negocioRun(
      'INSERT INTO service_metrics_hourly (service_id, hour, workspace_id, samples, cpu_sum, cpu_max, mem_sum, mem_max) VALUES (?, ?, ?, 20, 2000, 100, ?, ?)',
      service.id, H0, ws.id, 20 * GB, GB,
    );
    const uso = workspaceUsageRange(ws.id, H0, H0 + 1);
    expect(uso.cpuCorePctHours / 100).toBe(1); // media × 1 h, como se facturó siempre
    expect(uso.memByteHours / GB).toBe(1);
    // No se reescribe: sigue sin la medida nueva.
    expect(negocioGet<{ cpu_ns: number | null }>('SELECT cpu_ns FROM service_metrics_hourly WHERE service_id = ? AND hour = ?', service.id, H0)?.cpu_ns).toBeNull();
  });

  it('el cubo que estaba a medias al actualizar no mezcla las dos medidas', () => {
    const { ws, service } = cuentaConServicio('AMedias');
    negocioRun(
      'INSERT INTO service_metrics_hourly (service_id, hour, workspace_id, samples, cpu_sum, cpu_max, mem_sum, mem_max) VALUES (?, ?, ?, 10, 1000, 100, ?, ?)',
      service.id, H0, ws.id, 10 * GB, GB,
    );
    enLaHora(H0, 30);
    recordServiceMetrics(service.id, muestra(1, 30, GB), ws.id);
    const fila = negocioGet<{ cpu_ns: number | null; samples: number }>('SELECT cpu_ns, samples FROM service_metrics_hourly WHERE service_id = ? AND hour = ?', service.id, H0)!;
    expect(fila.samples).toBe(11);
    expect(fila.cpu_ns).toBeNull();
    expect(workspaceUsageRange(ws.id, H0, H0 + 1).cpuCorePctHours / 100).toBe(1);
  });

  it('el cubo que abre la foto de disco nace con la medida nueva', () => {
    const { ws, service } = cuentaConServicio('Disco');
    enLaHora(H0);
    recordServiceDisk(service.id, 5 * GB, ws.id);
    recordServiceMetrics(service.id, muestra(2, 30, GB), ws.id);
    expect(workspaceUsageRange(ws.id, H0, H0 + 1).cpuCorePctHours / 100).toBeCloseTo(60 / 3600, 6);
  });
});

describe('exceso por hora de una cuenta ampliable', () => {
  /** Una hora entera de la cuenta a `nucleos` y `gb` de RAM. */
  function horaDeUso(serviceId: string, wsId: string, hour: number, nucleos: number, gb: number): void {
    enLaHora(hour);
    recordServiceMetrics(serviceId, muestra(nucleos, 3600, gb * GB), wsId);
  }

  it('cuenta lo consumido sobre la cuota vigente en cada hora, nunca negativo', () => {
    const { ws, service } = cuentaConServicio('Exceso');
    // Hora 1: cuota 2 núcleos / 2048 MB, consumo 3 núcleos y 4 GB → 1 núcleo·h de exceso.
    horaDeUso(service.id, ws.id, H0, 3, 4);
    recordWorkspaceQuotaHour(ws.id, 'ampliable', 2, 2048);
    // Hora 2: la cuota sube a 4 núcleos a mitad de ciclo; el mismo consumo ya no es exceso de CPU.
    horaDeUso(service.id, ws.id, H0 + 1, 3, 4);
    recordWorkspaceQuotaHour(ws.id, 'ampliable', 4, 2048);
    // Hora 3: consumo por debajo de la cuota → no resta del exceso de las otras.
    horaDeUso(service.id, ws.id, H0 + 2, 1, 1);
    recordWorkspaceQuotaHour(ws.id, 'ampliable', 4, 2048);
    // Hora 4: en `cerrado` no se factura uso aunque el consumo pase.
    horaDeUso(service.id, ws.id, H0 + 3, 9, 9);
    recordWorkspaceQuotaHour(ws.id, 'cerrado', 4, 2048);
    // Hora 5: sin cuota anotada (anterior al modo): tampoco.
    horaDeUso(service.id, ws.id, H0 + 4, 9, 9);

    const exceso = workspaceOverageRange(ws.id, H0, H0 + 5);
    expect(exceso.cpuCoreHours).toBeCloseTo(1, 6);
    // RAM: 4 GB·h menos 2048 MB (2,147483648 GB) en las horas 1 y 2.
    const cuotaGb = (2048 * 1024 * 1024) / GB;
    expect(exceso.memGbHours).toBeCloseTo(2 * (4 - cuotaGb), 6);
  });

  it('si la cuota cambia dentro de la hora, vale la mayor', () => {
    const { ws, service } = cuentaConServicio('MismaHora');
    horaDeUso(service.id, ws.id, H0, 3, 1);
    recordWorkspaceQuotaHour(ws.id, 'ampliable', 2, 2048);
    recordWorkspaceQuotaHour(ws.id, 'ampliable', 4, 2048);
    recordWorkspaceQuotaHour(ws.id, 'ampliable', 3, 2048);
    expect(workspaceOverageRange(ws.id, H0, H0 + 1).cpuCoreHours).toBe(0);
  });

  it('el borrador del ciclo cobra el exceso y regenerarlo no lo duplica', () => {
    const { ws, service } = cuentaConServicio('Ciclo');
    const cpu = createProduct({ name: 'Exceso de CPU', billing_model: 'metered', interval: 'metered', meter: 'cpu_core_hour_overage', price_cents: 7, unit: 'núcleo·h' });
    const medido = createProduct({ name: 'CPU por uso', billing_model: 'metered', interval: 'metered', meter: 'cpu_core_hour', price_cents: 3, unit: 'núcleo·h' });
    for (const p of [cpu, medido]) {
      createSubscription({
        workspace_id: ws.id, product_id: p.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR',
        interval: 'monthly', status: 'active', anchor_day: 1, started_at: (H0 - 24) * HORA, cancelled_at: null,
      });
    }
    horaDeUso(service.id, ws.id, H0, 5, 1);
    recordWorkspaceQuotaHour(ws.id, 'ampliable', 2, 2048);
    horaDeUso(service.id, ws.id, H0 + 1, 1, 1);
    recordWorkspaceQuotaHour(ws.id, 'ampliable', 2, 2048);
    vi.useRealTimers();

    const cycle = { start: (H0 - 1) * HORA, end: (H0 + 5) * HORA };
    const borrador = () => generateCycleDraft(getWorkspace(ws.id)!, cycle)!;
    const lineasDe = (inv: { lines: string }) =>
      (JSON.parse(inv.lines) as { label: string; qty: number; unitCents: number }[]).filter((l) => /CPU/.test(l.label));
    const primero = borrador();
    const primera = lineasDe(primero);
    // Exceso: 5 − 2 = 3 núcleo·h (la hora de 1 núcleo no descuenta). Uso total: 6 núcleo·h.
    expect(primera.find((l) => l.label.startsWith('Exceso de CPU'))).toMatchObject({ qty: 3, unitCents: 7 });
    expect(primera.find((l) => l.label.startsWith('CPU por uso'))).toMatchObject({ qty: 6, unitCents: 3 });
    // Regenerar (descartar el borrador y generarlo otra vez) da lo mismo: el
    // exceso es una lectura del histórico, no un saldo que se gaste al facturar.
    deleteInvoice(primero.id);
    expect(lineasDe(borrador())).toEqual(primera);
    expect(listInvoices(ws.id).filter((i) => i.period_start === cycle.start)).toHaveLength(1);
  });
});
