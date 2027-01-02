/**
 * La cuota como tope real: modo de consumo por cuenta, reparto de límites,
 * guardas de alta y edición, y exceso facturable en `ampliable`.
 */
import { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import {
  closeDb,
  createPlan,
  createProduct,
  createProject,
  createService,
  createWorkspaceRow,
  getService,
  getWorkspace,
  initDb,
  listActiveSubscriptions,
  listServices,
  negocioGet,
  negocioRun,
  updateService,
  updateWorkspace,
} from '../src/db';
import { condicionDelPlan } from '../src/provision';
import { consumoDeCuenta, workspaceAllocation, workspacePlan } from '../src/quota';
import { normalizeLines } from '../src/quotes';
import { CPU_MINIMA, RAM_MINIMA_MB, ServicioReparto, calcularReparto, fuentesTope, planNoCabe, suscribirExcesoDelPlan } from '../src/tope';
import type { PlanRow, ServiceRow } from '../src/types';

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const MB = 1024 * 1024;
// El cuerpo de una respuesta HTTP es frontera: se inspecciona sin tipar.
type Json = any;

let app: FastifyInstance;
let cookie = '';
let n = 0;

async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown): Promise<{ status: number; json: Json }> {
  const r = await app.inject({ method, url, headers: { cookie, ...SAME_ORIGIN }, ...(payload === undefined ? {} : { payload: payload as object }) });
  let json: Json = null;
  try {
    json = JSON.parse(r.body);
  } catch {
    /* sin cuerpo */
  }
  return { status: r.statusCode, json };
}

const planBase = { price_cents: 0, currency: 'EUR', interval: 'monthly' as const, disk_mb: 10240, max_projects: 10, max_services: 50, max_members: 5, modules: '[]', is_default: 0, archived: 0, discount_pct: 0 };

/** Cuenta que ya existía: «sin tope», con su cuota y servicios sin límite. */
function cuentaAntigua(cpu = 2, mem = 2048) {
  const ws = createWorkspaceRow(`Antigua ${++n}`, { cpu_cores: cpu, memory_mb: mem, max_services: 50 });
  updateWorkspace(ws.id, { consumption_mode: 'sin_tope' });
  const project = createProject(`P${n}`, `p${n}`, null, ws.id);
  return { wsId: ws.id, projectId: project.id };
}

const img = (extra: Record<string, unknown> = {}) => ({ image: 'nginx', port: 80, domains: [], ...extra });
const cfgDe = (s: ServiceRow | undefined) => s!.config as Json;

/** Fuentes de Docker originales, para restaurarlas tras cada prueba. */
const originales = { ...fuentesTope };
afterEach(() => Object.assign(fuentesTope, originales));

beforeAll(async () => {
  initDb();
  app = buildApp();
  await app.ready();
  const setup = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { email: 'admin@example.com', password: 'contraseña1' }, headers: SAME_ORIGIN });
  expect(setup.statusCode, setup.body).toBe(200);
  cookie = String(setup.headers['set-cookie']).split(';')[0];
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('reparto (puro)', () => {
  const svc = (id: string, extra: Partial<ServicioReparto> = {}): ServicioReparto => ({ id, name: id, type: 'image', replicas: 1, cpus: null, memoryMb: null, usoMemBytes: null, ...extra });

  it('CPU a partes iguales entre contenedores; las réplicas cuentan', () => {
    const r = calcularReparto({ cpuCores: 2, memoryMb: 4096 }, [svc('a'), svc('b', { replicas: 2 }), svc('fijo', { cpus: 0.5, memoryMb: 1024 })]);
    // Quedan 1,5 núcleos para 3 contenedores (a, y las dos réplicas de b).
    expect(r.lineas.find((l) => l.serviceId === 'a')).toMatchObject({ cpus: 0.5, cpuAsignada: true });
    expect(r.lineas.find((l) => l.serviceId === 'b')).toMatchObject({ cpus: 0.5, replicas: 2 });
    expect(r.lineas.find((l) => l.serviceId === 'fijo')).toMatchObject({ cpus: 0.5, cpuAsignada: false, memoriaAsignada: false });
    expect(r.total.cpuCores).toBe(2);
    expect(r.bloqueos).toEqual([]);
  });

  it('RAM en proporción a lo que usa cada servicio', () => {
    const r = calcularReparto({ cpuCores: 2, memoryMb: 2000 }, [svc('grande', { usoMemBytes: 600 * MB }), svc('chico', { usoMemBytes: 200 * MB })]);
    expect(r.lineas.find((l) => l.serviceId === 'grande')!.memoryMb).toBe(1500);
    expect(r.lineas.find((l) => l.serviceId === 'chico')!.memoryMb).toBe(500);
    expect(r.riesgos).toEqual([]);
  });

  it('sin dato de uso, a partes iguales (y el que no da dato pesa como la media)', () => {
    const iguales = calcularReparto({ cpuCores: 2, memoryMb: 1000 }, [svc('a'), svc('b')]);
    expect(iguales.lineas.map((l) => l.memoryMb)).toEqual([500, 500]);
    const mixto = calcularReparto({ cpuCores: 3, memoryMb: 900 }, [svc('a', { usoMemBytes: 100 * MB }), svc('b', { usoMemBytes: 300 * MB }), svc('parado')]);
    // Media de los conocidos: 200 MB → pesos 100, 300 y 200.
    expect(mixto.lineas.map((l) => l.memoryMb)).toEqual([150, 450, 300]);
  });

  it('nadie baja del mínimo: se le da el mínimo y el resto se reparte entre los demás', () => {
    const r = calcularReparto({ cpuCores: 2, memoryMb: 1064 }, [svc('grande', { usoMemBytes: 990 * MB }), svc('diminuto', { usoMemBytes: 10 * MB })]);
    expect(r.lineas.find((l) => l.serviceId === 'diminuto')!.memoryMb).toBe(RAM_MINIMA_MB);
    expect(r.lineas.find((l) => l.serviceId === 'grande')!.memoryMb).toBe(1000);
    expect(r.total.memoryMb).toBeLessThanOrEqual(1064);
  });

  it('la suma con réplicas nunca pasa del tope', () => {
    const r = calcularReparto({ cpuCores: 1, memoryMb: 1000 }, [svc('a', { replicas: 3 }), svc('b'), svc('c', { replicas: 2 })]);
    expect(r.total.cpuCores).toBeLessThanOrEqual(1);
    expect(r.total.memoryMb).toBeLessThanOrEqual(1000);
    expect(r.lineas.every((l) => l.cpus >= CPU_MINIMA && l.memoryMb >= RAM_MINIMA_MB)).toBe(true);
  });

  it('avisa si a un servicio le toca menos RAM de la que usa con el margen', () => {
    const r = calcularReparto({ cpuCores: 2, memoryMb: 1000 }, [svc('a', { usoMemBytes: 850 * MB }), svc('b', { usoMemBytes: 150 * MB })]);
    // A «a» le tocan 850 MB y necesita 1063 (850 × 1,25).
    expect(r.riesgos).toEqual(['a', 'b']);
    expect(r.lineas[0]).toMatchObject({ riesgoRam: true, usoMemoriaMb: 850 });
    expect(r.lineas[0].aviso).toMatch(/puede caerse/);
    expect(r.bloqueos).toEqual([]);
  });

  it('bloquea si los límites ya escritos pasan del tope, o si no queda ni el mínimo', () => {
    const sobra = calcularReparto({ cpuCores: 2, memoryMb: 2048 }, [svc('a', { cpus: 3, memoryMb: 4096 })]);
    expect(sobra.bloqueos.map((b) => `${b.code}:${b.dimension}`)).toEqual(['suma_sobre_tope:cpu', 'suma_sobre_tope:memory']);
    const sinHueco = calcularReparto({ cpuCores: 1, memoryMb: 1024 }, [svc('lleno', { cpus: 1, memoryMb: 1000 }), svc('nuevo')]);
    expect(sinHueco.bloqueos.map((b) => `${b.code}:${b.dimension}`)).toEqual(['sin_hueco:cpu', 'sin_hueco:memory']);
  });
});

describe('migración: las cuentas que ya existían quedan «sin tope»', () => {
  it('al crear la columna, toda cuenta existente pasa a «sin tope» y las nuevas heredan del plan', () => {
    const vieja = createWorkspaceRow('De antes');
    // Se simula la base anterior a esta versión: sin la columna.
    negocioRun('ALTER TABLE workspaces DROP COLUMN consumption_mode');
    closeDb();
    initDb();
    expect(getWorkspace(vieja.id)!.consumption_mode).toBe('sin_tope');
    // Un segundo arranque no vuelve a tocar nada: la nueva sigue heredando.
    const nueva = createWorkspaceRow('De después');
    closeDb();
    initDb();
    expect(getWorkspace(nueva.id)!.consumption_mode ?? null).toBeNull();
    expect(consumoDeCuenta(getWorkspace(nueva.id)!, workspacePlan(getWorkspace(nueva.id)!)).mode).toBe('cerrado');
  });

  it('en una cuenta «sin tope» nada cambia: los servicios siguen sin límite y la cuota no frena', async () => {
    const { wsId, projectId } = cuentaAntigua(1, 512);
    const s = createService(projectId, 'libre', 'libre', 'image', img());
    expect(cfgDe(getService(s.id)).cpus).toBeUndefined();
    expect(cfgDe(getService(s.id)).memoryMb).toBeUndefined();
    const ws = (await call('GET', `/api/workspaces/${wsId}`)).json.workspace;
    expect(ws.consumption).toMatchObject({ mode: 'sin_tope', inherited: false, cap: null });
    expect(ws.allocation.unlimited).toMatchObject({ cpu: 1, memory: 1 });
    // Sigue pudiendo dejar un servicio sin límite, como antes.
    const r = await call('PATCH', `/api/services/${s.id}`, { config: { cpus: null, memoryMb: null } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
  });
});

describe('pasar una cuenta a consumo cerrado', () => {
  it('la vista previa enseña el reparto sin cambiar nada', async () => {
    const { wsId, projectId } = cuentaAntigua(2, 2048);
    const a = createService(projectId, 'a', 'a', 'image', img());
    createService(projectId, 'b', 'b', 'image', img({ replicas: 2 }));
    const r = await call('POST', `/api/workspaces/${wsId}/consumption/preview`, { consumptionMode: 'cerrado' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.error).toBeNull();
    expect(r.json.requiereForzar).toBe(false);
    expect(r.json.reparto.cambios).toBe(true);
    expect(r.json.reparto.lineas).toHaveLength(2);
    expect(r.json.reparto.total.cpuCores).toBeLessThanOrEqual(2);
    // Nada escrito.
    expect(getWorkspace(wsId)!.consumption_mode).toBe('sin_tope');
    expect(cfgDe(getService(a.id)).cpus).toBeUndefined();
  });

  it('asigna límite a cada servicio sin él, marcado como puesto por Skyway, y lo aplica en caliente', async () => {
    const { wsId, projectId } = cuentaAntigua(2, 2048);
    const a = createService(projectId, 'a', 'a', 'image', img());
    const b = createService(projectId, 'b', 'b', 'image', img({ replicas: 2 }));
    const fijo = createService(projectId, 'fijo', 'fijo', 'image', img({ cpus: 0.5, memoryMb: 512 }));
    const aplicados: { contenedor: string; cpus: number; memoryMb: number }[] = [];
    fuentesTope.dockerDisponible = async () => true;
    fuentesTope.aplicar = async (contenedor, cpus, memoryMb) => {
      aplicados.push({ contenedor, cpus, memoryMb });
    };

    const r = await call('PATCH', `/api/workspaces/${wsId}`, { consumptionMode: 'cerrado' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.workspace.consumption).toMatchObject({ mode: 'cerrado', cap: { cpuCores: 2, memoryMb: 2048 } });
    // CPU: quedan 1,5 núcleos para tres contenedores. RAM: 1536 MB a partes iguales (sin dato de uso).
    expect(cfgDe(getService(a.id))).toMatchObject({ cpus: 0.5, memoryMb: 512, limitesAuto: { cpu: true, memory: true } });
    expect(cfgDe(getService(b.id))).toMatchObject({ cpus: 0.5, memoryMb: 512, replicas: 2 });
    // El que ya tenía límite no se toca ni se marca.
    expect(cfgDe(getService(fijo.id)).limitesAuto).toBeUndefined();
    const alloc = workspaceAllocation(wsId);
    expect(alloc.cpuCores).toBe(2);
    expect(alloc.memoryMb).toBe(2048);
    expect(alloc.unlimited).toMatchObject({ cpu: 0, memory: 0 });
    // En caliente: el contenedor de «a» y las dos réplicas de «b».
    expect(aplicados).toHaveLength(3);
    expect(aplicados.every((x) => x.cpus === 0.5 && x.memoryMb === 512)).toBe(true);
    expect(r.json.aplicados.sort()).toEqual([a.id, b.id].sort());
  });

  it('409 sin cambiar nada si a un servicio le tocaría menos RAM de la que usa; con `forzar` se aplica', async () => {
    const { wsId, projectId } = cuentaAntigua(2, 1000);
    const a = createService(projectId, 'a', 'a', 'image', img());
    const b = createService(projectId, 'b', 'b', 'image', img());
    fuentesTope.usoMemoria = async () => new Map([[a.id, 850 * MB], [b.id, 150 * MB]]);

    const r = await call('PATCH', `/api/workspaces/${wsId}`, { consumptionMode: 'cerrado' });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('cap_ram_risk');
    expect(r.json.error).toMatch(/«a»/);
    expect(r.json.reparto.lineas.find((l: Json) => l.serviceId === a.id)).toMatchObject({ riesgoRam: true, usoMemoriaMb: 850, memoryMb: 850 });
    // Nada ha cambiado: ni el modo ni los servicios.
    expect(getWorkspace(wsId)!.consumption_mode).toBe('sin_tope');
    expect(cfgDe(getService(a.id)).memoryMb).toBeUndefined();

    const forzado = await call('PATCH', `/api/workspaces/${wsId}`, { consumptionMode: 'cerrado', forzar: true });
    expect(forzado.status, JSON.stringify(forzado.json)).toBe(200);
    expect(cfgDe(getService(a.id)).memoryMb).toBe(850);
    expect(cfgDe(getService(b.id)).memoryMb).toBe(150);
    expect(getWorkspace(wsId)!.consumption_mode).toBe('cerrado');
  });

  it('409 si la suma de límites ya escritos pasa del tope (ni con `forzar`)', async () => {
    const { wsId, projectId } = cuentaAntigua(2, 2048);
    createService(projectId, 'gordo', 'gordo', 'image', img({ cpus: 3, memoryMb: 512 }));
    for (const forzar of [false, true]) {
      const r = await call('PATCH', `/api/workspaces/${wsId}`, { consumptionMode: 'cerrado', forzar });
      expect(r.status).toBe(409);
      expect(r.json.code).toBe('cap_conflict');
      expect(r.json.error).toMatch(/suman 3 núcleos y el tope es de 2/);
    }
    expect(getWorkspace(wsId)!.consumption_mode).toBe('sin_tope');
    // Subiendo la cuota en la misma petición, cabe.
    const ok = await call('PATCH', `/api/workspaces/${wsId}`, { consumptionMode: 'cerrado', cpuCores: 3 });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
  });

  it('heredar el modo del plan también pone el tope', async () => {
    const { wsId, projectId } = cuentaAntigua(1, 1024);
    const s = createService(projectId, 'web', 'web', 'image', img());
    const r = await call('PATCH', `/api/workspaces/${wsId}`, { consumptionMode: null });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.workspace.consumption).toMatchObject({ mode: 'cerrado', inherited: true });
    expect(cfgDe(getService(s.id))).toMatchObject({ cpus: 1, memoryMb: 1024 });
  });
});

describe('con el tope activo', () => {
  let wsId = '';
  let projectId = '';

  beforeAll(async () => {
    // Cuenta nueva: hereda del plan (cerrado). Cuota propia de 1 núcleo y 1024 MB.
    const ws = await call('POST', '/api/workspaces', { name: 'Cerrada' });
    expect(ws.status, JSON.stringify(ws.json)).toBe(201);
    wsId = ws.json.workspace.id;
    expect(ws.json.workspace.consumption).toMatchObject({ mode: 'cerrado', inherited: true });
    const patch = await call('PATCH', `/api/workspaces/${wsId}`, { cpuCores: 1, memoryMb: 1024, maxServices: 3 });
    expect(patch.status, JSON.stringify(patch.json)).toBe(200);
    const project = await call('POST', '/api/projects', { name: 'Proyecto cerrado', workspaceId: wsId });
    expect(project.status, JSON.stringify(project.json)).toBe(201);
    projectId = project.json.project.id;
  });

  const alta = (payload: Record<string, unknown>) => call('POST', `/api/projects/${projectId}/services`, payload);

  it('un servicio nuevo recibe un límite por defecto de lo que queda', async () => {
    const r = await alta({ type: 'image', name: 'uno', image: 'nginx', port: 80 });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    // El de por defecto (0,5 núcleos y 512 MB) cabe y deja el mínimo para los otros dos que admite la cuenta.
    expect(cfgDe(getService(r.json.service.id))).toMatchObject({ cpus: 0.5, memoryMb: 512, limitesAuto: { cpu: true, memory: true } });
    const db = await alta({ type: 'database', template: 'postgres', name: 'datos' });
    expect(db.status, JSON.stringify(db.json)).toBe(201);
    // Queda medio núcleo y 512 MB, menos el mínimo reservado para el tercero.
    expect(cfgDe(getService(db.json.service.id))).toMatchObject({ cpus: 0.4, memoryMb: 448 });
  });

  it('no se puede dejar un servicio sin límite', async () => {
    const id = listServices(projectId)[0].id;
    for (const campo of ['cpus', 'memoryMb']) {
      const r = await call('PATCH', `/api/services/${id}`, { config: { [campo]: null } });
      expect(r.status).toBe(409);
      expect(r.json.code).toBe('limit_required');
    }
    expect(cfgDe(getService(id))).toMatchObject({ cpus: 0.5, memoryMb: 512 });
    // Tampoco por un camino que reescriba la configuración entera: se conserva el límite.
    updateService(id, 'uno', img());
    expect(cfgDe(getService(id))).toMatchObject({ cpus: 0.5, memoryMb: 512, limitesAuto: { cpu: true, memory: true } });
  });

  it('cambiar un límite a mano quita la marca de «puesto por Skyway»', async () => {
    const id = listServices(projectId)[0].id;
    const r = await call('PATCH', `/api/services/${id}`, { config: { cpus: 0.3 } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(cfgDe(getService(id)).cpus).toBe(0.3);
    expect(cfgDe(getService(id)).limitesAuto).toEqual({ memory: true });
  });

  it('subir un límite o las réplicas por encima del tope se rechaza', async () => {
    const id = listServices(projectId)[0].id;
    // Reservado: 0,3 + 0,4 = 0,7 núcleos de 1.
    const sube = await call('PATCH', `/api/services/${id}`, { config: { cpus: 0.7 } });
    expect(sube.status).toBe(409);
    const mem = await call('PATCH', `/api/services/${id}`, { config: { memoryMb: 600 } });
    expect(mem.status).toBe(409);
    // Por la base (réplicas en un camino que no sea la ruta) tampoco.
    expect(() => updateService(id, 'uno', { ...cfgDe(getService(id)), replicas: 3 })).toThrow(/no queda cuota/);
    expect(cfgDe(getService(id)).replicas).toBeUndefined();
  });

  it('409 claro cuando no queda cuota para un servicio nuevo', async () => {
    // El tercero se lleva lo que queda: 0,3 núcleos y 64 MB.
    const tercero = await alta({ type: 'image', name: 'tres', image: 'nginx', port: 80 });
    expect(tercero.status, JSON.stringify(tercero.json)).toBe(201);
    expect(cfgDe(getService(tercero.json.service.id))).toMatchObject({ cpus: 0.3, memoryMb: 64 });
    await call('PATCH', `/api/workspaces/${wsId}`, { maxServices: 10 });
    const r = await alta({ type: 'image', name: 'cuatro', image: 'nginx', port: 80 });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(/no queda cuota: baja el límite de otro servicio o amplía la cuota/);
    expect(listServices(projectId)).toHaveLength(3);
    // Tampoco por la base, que es por donde pasan plantillas, pilas e importaciones.
    expect(() => createService(projectId, 'cinco', 'cinco', 'image', img())).toThrow(/no queda cuota/);
    // Ni pidiendo más de lo que queda.
    expect(() => createService(projectId, 'seis', 'seis', 'image', img({ cpus: 2, memoryMb: 128 }))).toThrow(/pide 2 núcleos/);
  });

  it('bajar la cuota por debajo de la suma de límites se rechaza', async () => {
    const r = await call('PATCH', `/api/workspaces/${wsId}`, { cpuCores: 0.5 });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('cap_conflict');
    expect(getWorkspace(wsId)!.cpu_cores).toBe(1);
    const mem = await call('PATCH', `/api/workspaces/${wsId}`, { memoryMb: 512 });
    expect(mem.status).toBe(409);
    // Subirla sí, y renombrar la cuenta no depende del tope.
    expect((await call('PATCH', `/api/workspaces/${wsId}`, { cpuCores: 2 })).status).toBe(200);
    expect((await call('PATCH', `/api/workspaces/${wsId}`, { name: 'Cerrada S.L.' })).status).toBe(200);
  });

  it('un proyecto solo entra en la cuenta si sus servicios caben, y entra con límites', async () => {
    const suelto = createProject('Suelto', 'suelto');
    const grande = createService(suelto.id, 'grande', 'grande', 'image', img({ cpus: 4, memoryMb: 128 }));
    const no = await call('PATCH', `/api/projects/${suelto.id}`, { workspaceId: wsId });
    expect(no.status).toBe(409);
    expect(no.json.code).toBe('cap_conflict');
    // Ajustado a lo que queda (1 núcleo y 0 MB no; se amplía la RAM de la cuenta).
    updateService(grande.id, 'grande', img({ cpus: 0.5 }));
    await call('PATCH', `/api/workspaces/${wsId}`, { memoryMb: 2048 });
    const si = await call('PATCH', `/api/projects/${suelto.id}`, { workspaceId: wsId });
    expect(si.status, JSON.stringify(si.json)).toBe(200);
    expect(cfgDe(getService(grande.id))).toMatchObject({ cpus: 0.5, memoryMb: 1024, limitesAuto: { memory: true } });
  });
});

describe('MySQL en una cuenta con tope', () => {
  const cuenta = async (nombre: string, memoryMb: number) => {
    const ws = await call('POST', '/api/workspaces', { name: nombre });
    await call('PATCH', `/api/workspaces/${ws.json.workspace.id}`, { cpuCores: 1, memoryMb, maxServices: 6 });
    const project = await call('POST', '/api/projects', { name: nombre, workspaceId: ws.json.workspace.id });
    const url = `/api/projects/${project.json.project.id}/services`;
    await call('POST', url, { type: 'image', name: 'web', image: 'nginx', port: 80 });
    return () => call('POST', url, { type: 'database', template: 'mysql', name: 'datos' });
  };

  it('recibe 512 MB aunque haya que reservar sitio para otros servicios', async () => {
    const r = await (await cuenta('Tienda con base', 1024))();
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(cfgDe(getService(r.json.service.id)).memoryMb).toBe(512);
  });

  it('si no quedan 512 MB, no se crea', async () => {
    const r = await (await cuenta('Sin sitio para la base', 900))();
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(/no queda cuota/);
  });
});

describe('consumo ampliable', () => {
  const excesoCpu = () => createProduct({ name: `Exceso CPU ${++n}`, billing_model: 'metered', interval: 'metered', meter: 'cpu_core_hour_overage', price_cents: 5, unit: 'núcleo·h' });
  const excesoRam = () => createProduct({ name: `Exceso RAM ${++n}`, billing_model: 'metered', interval: 'metered', meter: 'mem_gb_hour_overage', price_cents: 2, unit: 'GB·h' });

  it('una cuenta no queda en ampliable con techo sobre la cuota sin un producto que cobre el exceso', async () => {
    const { wsId } = cuentaAntigua(2, 2048);
    const r = await call('PATCH', `/api/workspaces/${wsId}`, { consumptionMode: 'ampliable', cpuCeiling: 4 });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('overage_product_required');
    expect(r.json.error).toMatch(/CPU/);
    expect(getWorkspace(wsId)!.consumption_mode).toBe('sin_tope');
    // Sin techo puesto, el techo es la cuota: se comporta como cerrado y no pide producto.
    const sinTecho = await call('PATCH', `/api/workspaces/${wsId}`, { consumptionMode: 'ampliable' });
    expect(sinTecho.status, JSON.stringify(sinTecho.json)).toBe(200);
    expect(sinTecho.json.workspace.consumption.cap).toEqual({ cpuCores: 2, memoryMb: 2048 });
    // Un techo por debajo de la cuota no vale.
    expect((await call('PATCH', `/api/workspaces/${wsId}`, { cpuCeiling: 1 })).status).toBe(400);
  });

  it('con la suscripción al producto de exceso, el tope es el techo (solo en esa dimensión)', async () => {
    const { wsId, projectId } = cuentaAntigua(2, 2048);
    const prod = excesoCpu();
    const sub = await call('POST', `/api/workspaces/${wsId}/subscriptions`, { productId: prod.id });
    expect(sub.status, JSON.stringify(sub.json)).toBe(201);
    const r = await call('PATCH', `/api/workspaces/${wsId}`, { consumptionMode: 'ampliable', cpuCeiling: 4 });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.workspace.consumption).toMatchObject({ mode: 'ampliable', cpuCeiling: 4, overage: { cpu: true, memory: false }, cap: { cpuCores: 4, memoryMb: 2048 } });
    // La RAM no tiene quien cobre su exceso: su techo no puede pasar de la cuota.
    const ram = await call('PATCH', `/api/workspaces/${wsId}`, { memoryCeilingMb: 4096 });
    expect(ram.status).toBe(409);
    // Los servicios pueden reservar por encima de la cuota, hasta el techo.
    const s = createService(projectId, 'web', 'web', 'image', img({ cpus: 3, memoryMb: 512 }));
    expect(cfgDe(getService(s.id)).cpus).toBe(3);
    expect(() => createService(projectId, 'otro', 'otro', 'image', img({ cpus: 1.5, memoryMb: 512 }))).toThrow(/no queda cuota/);
    // La suscripción que cobra el exceso no se puede pausar, cancelar ni eliminar mientras tanto.
    const id = sub.json.subscription.id;
    expect((await call('PATCH', `/api/subscriptions/${id}`, { status: 'cancelled' })).status).toBe(409);
    expect((await call('DELETE', `/api/subscriptions/${id}`)).status).toBe(409);
    // Bajar el techo por debajo de la suma de límites se rechaza.
    const baja = await call('PATCH', `/api/workspaces/${wsId}`, { cpuCeiling: 2.5 });
    expect(baja.status).toBe(409);
    expect(baja.json.code).toBe('cap_conflict');
  });

  it('un plan ampliable con techo sobre la cuota no se guarda sin sus productos de exceso', async () => {
    const base = { name: `Flexible ${++n}`, cpu_cores: 2, memory_mb: 2048, consumption_mode: 'ampliable', cpu_ceiling: 4, memory_ceiling_mb: 4096 };
    const sin = await call('POST', '/api/plans', base);
    expect(sin.status).toBe(409);
    expect(sin.json.code).toBe('overage_product_required');
    const soloCpu = await call('POST', '/api/plans', { ...base, overage_products: [excesoCpu().id] });
    expect(soloCpu.status).toBe(409);
    expect(soloCpu.json.error).toMatch(/RAM/);
    // Un producto que no mide exceso no vale.
    const otro = createProduct({ name: 'Cuota fija', billing_model: 'subscription', interval: 'monthly', price_cents: 100 });
    expect((await call('POST', '/api/plans', { ...base, overage_products: [otro.id] })).status).toBe(400);
    const ok = await call('POST', '/api/plans', { ...base, overage_products: [excesoCpu().id, excesoRam().id] });
    expect(ok.status, JSON.stringify(ok.json)).toBe(201);
    expect(ok.json.plan).toMatchObject({ consumption_mode: 'ampliable', cpu_ceiling: 4, memory_ceiling_mb: 4096 });
    expect(ok.json.plan.overage_products).toHaveLength(2);
    // Un plan sin nada de esto sigue siendo cerrado: los clientes actuales de la API no cambian.
    const clasico = await call('POST', '/api/plans', { name: `Clásico ${++n}` });
    expect(clasico.json.plan).toMatchObject({ consumption_mode: 'cerrado', cpu_ceiling: null, memory_ceiling_mb: null, overage_products: [] });
  });

  it('al asignar un plan ampliable, la cuenta queda suscrita a sus productos de exceso', async () => {
    const cpu = excesoCpu();
    const ram = excesoRam();
    const plan = await call('POST', '/api/plans', { name: `Elástico ${++n}`, cpu_cores: 1, memory_mb: 1024, consumption_mode: 'ampliable', cpu_ceiling: 2, memory_ceiling_mb: 2048, overage_products: [cpu.id, ram.id] });
    expect(plan.status, JSON.stringify(plan.json)).toBe(201);
    // A mano, al crear la cuenta con ese plan.
    const ws = await call('POST', '/api/workspaces', { name: `Elástica ${n}`, planId: plan.json.plan.id });
    expect(ws.status, JSON.stringify(ws.json)).toBe(201);
    expect(ws.json.workspace.consumption).toMatchObject({ mode: 'ampliable', inherited: true, overage: { cpu: true, memory: true }, cap: { cpuCores: 2, memoryMb: 2048 } });
    expect(listActiveSubscriptions(ws.json.workspace.id).map((s) => s.product_id).sort()).toEqual([cpu.id, ram.id].sort());
    // A mano, al cambiar de plan una cuenta que ya existía; repetirlo no duplica.
    const otra = await call('POST', '/api/workspaces', { name: `Cambia ${n}` });
    await call('PATCH', `/api/workspaces/${otra.json.workspace.id}`, { planId: plan.json.plan.id });
    await call('PATCH', `/api/workspaces/${otra.json.workspace.id}`, { planId: plan.json.plan.id });
    expect(listActiveSubscriptions(otra.json.workspace.id)).toHaveLength(2);
    // Por la provisión de un presupuesto (`hosting_plan`), con la misma función.
    const tercera = createWorkspaceRow(`Provisión ${n}`);
    const row = negocioGet<PlanRow>('SELECT * FROM plans WHERE id = ?', plan.json.plan.id)!;
    expect(planNoCabe(tercera, row)).toBeNull();
    expect(suscribirExcesoDelPlan(tercera, row)).toHaveLength(2);
    expect(suscribirExcesoDelPlan(tercera, row)).toHaveLength(0);
  });

  it('un plan no puede bajar su cuota por debajo de los límites de una cuenta suya', async () => {
    const plan = createPlan(`Justo ${++n}`, { ...planBase, cpu_cores: 2, memory_mb: 2048 });
    const ws = createWorkspaceRow(`Del plan ${n}`, { plan_id: plan.id });
    const project = createProject(`PP${n}`, `pp${n}`, null, ws.id);
    createService(project.id, 'web', 'web', 'image', img({ cpus: 1.5, memoryMb: 1024 }));
    const r = await call('PATCH', `/api/plans/${plan.id}`, { cpu_cores: 1 });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(new RegExp(`Del plan ${n}`));
    expect((await call('PATCH', `/api/plans/${plan.id}`, { cpu_cores: 3 })).status).toBe(200);
    // La provisión de un plan más pequeño falla con el motivo, en vez de dejar la cuenta fuera del tope.
    const chico = createPlan(`Chico ${n}`, { ...planBase, cpu_cores: 1, memory_mb: 1024 });
    expect(planNoCabe(getWorkspace(ws.id)!, chico)).toMatch(/suman 1,5 núcleos y el tope quedaría en 1/);
  });
});

describe('condición de consumo en el presupuesto', () => {
  it('la línea de un plan cerrado dice que no consume más de lo contratado', () => {
    const plan = createPlan(`Fijo ${++n}`, { ...planBase, cpu_cores: 2, memory_mb: 2048 });
    expect(condicionDelPlan(plan)).toBe('Consumo cerrado: el servicio no consume más de lo contratado (2 núcleos de CPU y 2048 MB de RAM) y no se factura uso.');
    const prod = createProduct({ name: `Alojamiento fijo ${n}`, billing_model: 'subscription', interval: 'monthly', price_cents: 1500 });
    negocioRun('UPDATE catalog_products SET provision = ? WHERE id = ?', JSON.stringify({ kind: 'hosting_plan', planId: plan.id }), prod.id);
    const [linea] = normalizeLines([{ label: 'Alojamiento', qty: 1, unitCents: 1500, period: 'monthly', productId: prod.id }]);
    expect(linea.condition).toMatch(/^Consumo cerrado/);
    // Una línea sin plan de alojamiento no lleva condición.
    expect(normalizeLines([{ label: 'Diseño', qty: 1, unitCents: 1000 }])[0].condition).toBeUndefined();
  });

  it('la de un plan ampliable dice que el uso por encima se factura, con el precio del catálogo', () => {
    const cpu = createProduct({ name: `Exceso CPU ${++n}`, billing_model: 'metered', interval: 'metered', meter: 'cpu_core_hour_overage', price_cents: 5, unit: 'núcleo·h' });
    const plan = createPlan(`Variable ${n}`, {
      ...planBase, cpu_cores: 2, memory_mb: 2048, consumption_mode: 'ampliable', cpu_ceiling: 4, overage_products: JSON.stringify([cpu.id]),
    });
    const texto = condicionDelPlan(plan);
    expect(texto).toMatch(/^Consumo ampliable: incluye 2 núcleos de CPU y 2048 MB de RAM/);
    expect(texto).toMatch(/el uso por encima de lo incluido se factura \(CPU: 0,05\s€ por núcleo·h/);
  });
});
