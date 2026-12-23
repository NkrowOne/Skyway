/**
 * Un problema, una alerta. Un servicio que rondaba el umbral de CPU, o que se
 * desplegaba a menudo mientras iba alto, enviaba decenas de mensajes al día: cada
 * lectura baja y cada despliegue cerraban la alerta y la siguiente era «nueva».
 */
import { cpus } from 'node:os';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutgoingAlert } from '../src/notify';
import type { ReplicaSample, Snapshot } from '../src/docker/sampler';

const estado = vi.hoisted(() => ({ enviadas: [] as OutgoingAlert[], foto: null as unknown }));
vi.mock('../src/notify', async (original) => ({
  ...(await original<typeof import('../src/notify')>()),
  dispatchToChannelsDetailed: async (a: OutgoingAlert) => {
    estado.enviadas.push(a);
    return [];
  },
}));
vi.mock('../src/docker/client', async (original) => ({ ...(await original<typeof import('../src/docker/client')>()), dockerAvailable: async () => true }));
vi.mock('../src/docker/sampler', async (original) => ({
  ...(await original<typeof import('../src/docker/sampler')>()),
  dockerSnapshot: async () => ({ ...(estado.foto as Snapshot), at: Date.now() }),
}));

import { fireAlert, resolveAllServiceAlerts } from '../src/alerts';
import { closeDb, createProject, createService, initDb, listAlerts, negocioRun, resolveAlert, resolveAlertsByDedupe, setSetting } from '../src/db';
import { tick } from '../src/monitor';
import type { ServiceRow } from '../src/types';

const MIN = 60_000;
const HORA = 60 * MIN;
const MB = 1024 * 1024;

let ahora = Date.UTC(2026, 11, 23, 9);
let n = 0;

interface Replica {
  estado?: 'running' | 'exited' | 'restarting' | 'not_created';
  cpu?: number;
  mem?: number;
  reinicios?: number;
  salida?: number;
  contenedor?: string;
  /** Docker no contesta de esta réplica. */
  muda?: boolean;
}

/** Un ciclo del monitor con lo que diría Docker de cada réplica, y la hora adelantada. */
async function ciclo(servicio: ServiceRow, replicas: Replica[], minutos = 1): Promise<void> {
  ahora += minutos * MIN;
  vi.setSystemTime(ahora);
  const perReplica = replicas.map((r, i): ReplicaSample => {
    const state = r.estado ?? 'running';
    return {
      index: i + 1,
      name: `${servicio.slug}-${i + 1}`,
      unreachable: !!r.muda,
      runtime: { state, startedAt: null, exitCode: r.salida ?? (state === 'exited' ? 1 : null), restartCount: r.reinicios ?? 0, image: null },
      stats:
        state === 'running'
          ? { cpuPercent: r.cpu ?? 5, memUsage: (r.mem ?? 10) * MB, memLimit: 100 * MB, netRx: 0, netTx: 0, cpuTotalNs: 0, containerId: r.contenedor ?? `c${i + 1}` }
          : null,
    };
  });
  estado.foto = { at: 0, docker: true, byService: new Map([[servicio.id, { serviceId: servicio.id, state: 'running', replicas: { running: 1, total: replicas.length }, stats: null, perReplica }]]) };
  await tick();
}

/** Varios minutos seguidos igual. */
async function durante(servicio: ServiceRow, minutos: number, replicas: Replica[]): Promise<void> {
  for (let i = 0; i < minutos; i++) await ciclo(servicio, replicas);
}

const servicioNuevo = (config: object = {}): ServiceRow => {
  n += 1;
  return createService(createProject(`Proyecto ${n}`, `proyecto-${n}`).id, `web ${n}`, `web-${n}`, 'image', { cpus: 1, ...config } as never);
};
const deTipo = (type: string) => listAlerts().filter((a) => a.type === type);
const abiertas = (type: string) => deTipo(type).filter((a) => !a.resolved_at);

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: ahora });
  initDb();
});
beforeEach(() => {
  negocioRun('DELETE FROM alerts');
  estado.enviadas.length = 0;
  setSetting('alertCpuPercent', '90');
  setSetting('alertMemPercent', '90');
  setSetting('alertSustainMinutes', '5');
});
afterAll(() => {
  closeDb();
  vi.useRealTimers();
});

describe('CPU y memoria altas', () => {
  it('avisa tras unos minutos altos; una lectura baja suelta no la cierra y el mismo tiempo normal sí', async () => {
    const s = servicioNuevo();
    await durante(s, 5, [{ cpu: 100 }]);
    expect(deTipo('cpu_high')).toHaveLength(0);
    await durante(s, 2, [{ cpu: 100 }]);
    expect(abiertas('cpu_high')).toHaveLength(1);
    expect(abiertas('cpu_high')[0].message).toBe(`«${s.name}» lleva más de 5 min al 100 % de su límite de CPU (1 núcleo).`);

    await ciclo(s, [{ cpu: 20 }]);
    await durante(s, 3, [{ cpu: 100 }]);
    expect(abiertas('cpu_high')).toHaveLength(1);
    await durante(s, 7, [{ cpu: 20 }]);
    expect(abiertas('cpu_high')).toHaveLength(0);
    expect(estado.enviadas.map((a) => a.title)).toEqual([`CPU alta: ${s.name}`]);
  });

  it('un servicio alto que se despliega a menudo es un solo mensaje al día', async () => {
    const s = servicioNuevo();
    // Un día entero: cada media hora, una versión nueva que tarda lo mismo en volver a ir alta.
    for (let version = 0; version < 40; version++) {
      await durante(s, 10, [{ cpu: 100, contenedor: `v${version}` }]);
      resolveAllServiceAlerts(s.id);
      ahora += 20 * MIN;
    }
    expect(deTipo('cpu_high')).toHaveLength(1);
    expect(estado.enviadas).toHaveLength(1);
    // Mientras sigue alto, la alerta está abierta: no se ha perdido.
    await durante(s, 7, [{ cpu: 100, contenedor: 'ultima' }]);
    expect(abiertas('cpu_high')).toHaveLength(1);

    ahora += 24 * HORA;
    resolveAllServiceAlerts(s.id);
    await durante(s, 7, [{ cpu: 100, contenedor: 'otro-dia' }]);
    expect(estado.enviadas).toHaveLength(2);
  });

  it('lo que llevaba alto el contenedor anterior no cuenta para el nuevo', async () => {
    const s = servicioNuevo();
    await durante(s, 4, [{ cpu: 100, contenedor: 'antes' }]);
    await durante(s, 4, [{ cpu: 100, contenedor: 'despues' }]);
    expect(deTipo('cpu_high')).toHaveLength(0);
  });

  it('una réplica bien no cierra la alerta de la que va alta', async () => {
    const s = servicioNuevo({ replicas: 2 });
    await durante(s, 15, [{ cpu: 5 }, { cpu: 100 }]);
    expect(abiertas('cpu_high')).toHaveLength(1);
    // Ni cuando Docker no contesta de la que va alta.
    await durante(s, 10, [{ cpu: 5 }, { muda: true }]);
    expect(abiertas('cpu_high')).toHaveLength(1);
    await durante(s, 7, [{ cpu: 5 }, { cpu: 5 }]);
    expect(abiertas('cpu_high')).toHaveLength(0);
    expect(estado.enviadas).toHaveLength(1);
  });

  it('al detener el servicio se cierran', async () => {
    const s = servicioNuevo({ memoryMb: 100 });
    await durante(s, 7, [{ cpu: 100, mem: 95 }]);
    expect(abiertas('cpu_high')).toHaveLength(1);
    expect(abiertas('mem_high')[0].message).toBe(`«${s.name}» utiliza el 95 % de su límite (100 MB).`);
    negocioRun('UPDATE services SET stopped_at = ? WHERE id = ?', ahora, s.id);
    await ciclo(s, [{ estado: 'exited' }]);
    expect(abiertas('cpu_high')).toHaveLength(0);
    expect(abiertas('mem_high')).toHaveLength(0);
  });

  it('una medida que se pasa del límite por poco se queda en el 100 %, y medio núcleo se escribe con coma', async () => {
    const s = servicioNuevo({ cpus: 0.5 });
    await durante(s, 7, [{ cpu: 50.6 }]);
    expect(abiertas('cpu_high')[0].message).toBe(`«${s.name}» lleva más de 5 min al 100 % de su límite de CPU (0,5 núcleos).`);
  });

  it('sin límite, el porcentaje es el del servidor y se dice qué hacer', async () => {
    const s = servicioNuevo({ cpus: 0 });
    await durante(s, 7, [{ cpu: 95 * cpus().length, mem: 95 }]);
    expect(abiertas('cpu_high')[0].message).toContain('al 95 % de la CPU del servidor (');
    expect(abiertas('cpu_high')[0].explanation).toMatch(/^No tiene límite y puede dejar sin CPU/);
    expect(abiertas('mem_high')[0].message).toContain('de la RAM del servidor.');
    expect(abiertas('mem_high')[0].explanation).toMatch(/^No tiene límite y puede dejar sin memoria/);
  });
});

describe('servicios interrumpidos', () => {
  it('con una réplica caída, la que funciona no cierra la alerta', async () => {
    const s = servicioNuevo({ replicas: 2 });
    await ciclo(s, [{}, {}]);
    await durante(s, 3, [{}, { estado: 'exited' }]);
    expect(abiertas('service_down')).toMatchObject([
      { message: `«${s.name}» (réplica 2/2), del proyecto «Proyecto ${n}», se ha detenido de forma inesperada.`, explanation: 'La aplicación se ha cerrado con un error (código 1).' },
    ]);
    await ciclo(s, [{}, {}]);
    expect(abiertas('service_down')).toHaveLength(0);
    expect(estado.enviadas.map((a) => a.title)).toEqual([`Servicio interrumpido: ${s.name} (réplica 2/2)`, 'Servicio recuperado']);
  });

  it('con una réplica en bucle, la estable no cierra la alerta', async () => {
    const s = servicioNuevo({ replicas: 2 });
    for (let i = 0; i < 6; i++) await ciclo(s, [{}, { reinicios: i }]);
    expect(abiertas('crash_loop')).toHaveLength(1);
    await durante(s, 12, [{}, { reinicios: 5 }]);
    expect(abiertas('crash_loop')).toHaveLength(0);
    expect(estado.enviadas).toHaveLength(1);
  });

  it('en bucle dice el motivo si Docker lo da', async () => {
    const s = servicioNuevo();
    for (let i = 0; i < 6; i++) await ciclo(s, [{ estado: 'restarting', reinicios: i, salida: 137 }]);
    expect(abiertas('crash_loop')).toMatchObject([
      {
        message: `«${s.name}», del proyecto «Proyecto ${n}», se ha reiniciado 5 veces en los últimos 10 minutos.`,
        explanation: 'Lo habitual es que se haya quedado sin memoria (código 137). Aumenta su límite de RAM o reduce el consumo. En la pestaña «Logs» del servicio se ve lo que ocurre justo antes de cada reinicio.',
      },
    ]);
  });
});

describe('una alerta que vuelve', () => {
  const avisar = (mensaje: string) => fireAlert({ severity: 'warning', type: 'prueba', title: 'Va y viene', message: mensaje, dedupeKey: 'prueba:1', repetirTrasMs: 24 * HORA });

  it('se reabre la misma, con el dato de ahora y sin volver a enviarla', () => {
    avisar('Al 91 %.');
    const [primera] = deTipo('prueba');
    resolveAlertsByDedupe('prueba:1');
    ahora += HORA;
    vi.setSystemTime(ahora);
    avisar('Al 97 %.');
    expect(deTipo('prueba')).toHaveLength(1);
    expect(abiertas('prueba')[0]).toMatchObject({ id: primera.id, ts: primera.ts, message: 'Al 97 %.' });
    expect(estado.enviadas).toHaveLength(1);
  });

  it('mientras sigue abierta, dice el dato de ahora y no se envía otra vez', () => {
    avisar('Al 91 %.');
    const [primera] = deTipo('prueba');
    ahora += HORA;
    vi.setSystemTime(ahora);
    avisar('Al 97 %.');
    expect(deTipo('prueba')).toHaveLength(1);
    expect(abiertas('prueba')[0]).toMatchObject({ id: primera.id, ts: primera.ts, message: 'Al 97 %.' });
    expect(estado.enviadas).toHaveLength(1);
  });

  it('si la cerró una persona, no vuelve hasta que pase el plazo', () => {
    avisar('Al 91 %.');
    resolveAlert(deTipo('prueba')[0].id);
    ahora += 23 * HORA;
    vi.setSystemTime(ahora);
    avisar('Al 97 %.');
    expect(abiertas('prueba')).toHaveLength(0);
    ahora += 2 * HORA;
    vi.setSystemTime(ahora);
    avisar('Al 98 %.');
    expect(abiertas('prueba')).toHaveLength(1);
    expect(estado.enviadas).toHaveLength(2);
  });

  it('el plazo cuenta desde que la cierra una persona, no desde que se abrió', () => {
    avisar('Al 91 %.');
    ahora += 30 * HORA;
    vi.setSystemTime(ahora);
    resolveAlert(deTipo('prueba')[0].id);
    ahora += 23 * HORA;
    vi.setSystemTime(ahora);
    avisar('Al 97 %.');
    expect(abiertas('prueba')).toHaveLength(0);
    ahora += 2 * HORA;
    vi.setSystemTime(ahora);
    avisar('Al 98 %.');
    expect(abiertas('prueba')).toHaveLength(1);
    expect(estado.enviadas).toHaveLength(2);
  });

  it('sin plazo, cada vez es una alerta nueva, como siempre', () => {
    const caida = () => fireAlert({ severity: 'critical', type: 'prueba', title: 'Caída', message: 'Otra vez.', dedupeKey: 'prueba:2' });
    caida();
    resolveAlertsByDedupe('prueba:2');
    caida();
    expect(deTipo('prueba')).toHaveLength(2);
    expect(estado.enviadas).toHaveLength(2);
  });
});
