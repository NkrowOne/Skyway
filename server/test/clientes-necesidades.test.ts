/**
 * Clientes calculados según sus necesidades: la calculadora (cuota, módulos,
 * plan y precio), el alta con la cuota a medida, la factura estimada del periodo
 * en curso y el ajuste según el uso real.
 *
 * Planes de partida: los tres que siembra `initDb` (Arranque 0 €, Pro 29 €,
 * Escala 99 €, todos mensuales).
 */
import { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { calcularAjuste } from '../src/ajuste';
import {
  closeDb,
  createProduct,
  createProject,
  createService,
  createSubscription,
  createUser,
  getWorkspace,
  initDb,
  listPlans,
  recordServiceDisk,
  recordServiceMetrics,
  updateWorkspace,
} from '../src/db';
import { NecesidadesEntrada, calcularCuota, calcularNecesidades } from '../src/necesidades';
import { estimarCiclo, generateCycleDraft } from '../src/routes/billing';
import { hashPassword } from '../src/util';

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin' };
const MB = 1024 * 1024;
const HORA = 3_600_000;
const DIA = 86_400_000;

const entrada = (parcial: Partial<NecesidadesEntrada> = {}): NecesidadesEntrada => ({
  webs: 0,
  apps: 0,
  workers: 0,
  wordpress: 0,
  basesDatos: 0,
  caches: 0,
  almacenamientoGb: 0,
  trafico: 'bajo',
  usuarios: 1,
  proyectos: null,
  dominiosPropios: false,
  correo: false,
  copias: false,
  ia: null,
  ...parcial,
});

const planPorNombre = (nombre: string) => listPlans(false).find((p) => p.name === nombre)!;
/** El formato de moneda pone un espacio duro antes del símbolo: en las comparaciones, uno normal. */
const llano = (s: string) => s.replace(/\u00a0/g, ' ');

/** Registra una muestra de consumo como si se hubiera tomado en el instante `t`. */
function muestraEn(t: number, serviceId: string, wsId: string, cpuPct: number, memMb: number): void {
  const spy = vi.spyOn(Date, 'now').mockReturnValue(t);
  try {
    recordServiceMetrics(serviceId, { cpuPercent: cpuPct, memUsage: memMb * MB, memLimit: 0, netRxDelta: 0, netTxDelta: 0 } as any, wsId);
  } finally {
    spy.mockRestore();
  }
}

let app: FastifyInstance;
let admin = '';
let propietario = '';

async function login(email: string): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: 'contraseña1' }, headers: SAME_ORIGIN });
  expect(r.statusCode, r.body).toBe(200);
  return String(r.headers['set-cookie']).split(';')[0];
}

const pedir = (cookie: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, payload: payload as any, headers: { cookie, ...SAME_ORIGIN } });

beforeAll(async () => {
  initDb();
  createUser('admin@example.com', hashPassword('contraseña1'), 'admin');
  app = buildApp();
  await app.ready();
  admin = await login('admin@example.com');
});

afterAll(async () => {
  await app.close();
  closeDb();
});

describe('calculadora de necesidades: la cuota', () => {
  it('suma las piezas, aplica el tráfico y el margen y redondea a pasos legibles', () => {
    const r = calcularCuota(entrada({ webs: 1, apps: 2, basesDatos: 1, trafico: 'medio', usuarios: 3, correo: true, copias: true }));
    // CPU: (0,1 + 2×0,5 + 0,5) × 2 = 3,2; × 1,25 = 4.
    expect(r.base).toEqual({ cpuCores: 3.2, memoryMb: 3328, diskMb: 7680, servicios: 4 });
    expect(r.cuota).toEqual({ cpuCores: 4, memoryMb: 4608, diskMb: 10240, maxProjects: 3, maxServices: 5, maxMembers: 3 });
    expect(r.modulos).toEqual(['databases', 'backups', 'mail']);
    expect(r.factorTrafico).toBe(2);
    expect(r.explicacion[0]).toBe('CPU: 3,2 núcleos (tráfico medio, ×2) × 1,25 de margen = 4, redondeado a 4 núcleos.');
  });

  it('WordPress cuenta dos servicios y pide bases de datos; sin piezas queda la cuota mínima', () => {
    const wp = calcularCuota(entrada({ wordpress: 1 }));
    expect(wp.base.servicios).toBe(2);
    expect(wp.modulos).toContain('databases');
    const vacia = calcularCuota(entrada());
    expect(vacia.cuota).toEqual({ cpuCores: 0.5, memoryMb: 512, diskMb: 1024, maxProjects: 1, maxServices: 1, maxMembers: 1 });
    expect(vacia.explicacion[0]).toMatch(/cuota mínima/);
  });

  it('respeta los proyectos indicados y el almacenamiento solo suma disco', () => {
    const r = calcularCuota(entrada({ apps: 1, proyectos: 4, almacenamientoGb: 10 }));
    expect(r.cuota.maxProjects).toBe(4);
    expect(r.base.diskMb).toBe(1024 + 10 * 1024);
    expect(r.base.servicios).toBe(1);
  });
});

describe('calculadora de necesidades: el plan y el precio', () => {
  it('recomienda el plan más barato que lo cubre todo y explica por qué los demás no', () => {
    const r = calcularNecesidades(entrada({ webs: 1, apps: 2, basesDatos: 1, trafico: 'medio', usuarios: 3, correo: true, copias: true }));
    expect(r.recomendado).toMatchObject({ planId: planPorNombre('Pro').id, aMedida: false });
    const arranque = r.planes.find((p) => p.name === 'Arranque')!;
    expect(arranque.cubre).toBe(false);
    expect(arranque.faltas.map((f) => f.campo)).toEqual(['cpu', 'memory', 'projects', 'members', 'modules']);
    expect(arranque.faltas.find((f) => f.campo === 'modules')!.necesita).toBe('Copias de seguridad, Correo');
    // 29 € + 21 % de IVA.
    expect(r.precio).toMatchObject({ moneda: 'EUR', cuotaMensualCents: 2900, ivaPct: 21, ivaCents: 609, totalCents: 3509, ia: null });
  });

  it('si ningún plan cubre, propone el más cercano a medida y lo dice', () => {
    const r = calcularNecesidades(entrada({ apps: 40, trafico: 'alto' }));
    expect(r.recomendado.aMedida).toBe(true);
    expect(r.recomendado.planId).toBe(planPorNombre('Escala').id);
    expect(r.precio!.nota).toMatch(/a medida no tiene precio/);
  });

  it('estima la IA con los precios del catálogo', () => {
    createProduct({ name: 'IA entrada', category: 'ia', billing_model: 'metered', price_cents: 30, currency: 'EUR', interval: 'metered', unit: '1M tokens', unit_size: 1_000_000, meter: 'ai_tokens_in', tax_rate: 21, active: 1, archived: 0 } as any);
    const r = calcularNecesidades(entrada({ apps: 1, ia: { millonesEntrada: 5, millonesSalida: 1 } }));
    expect(r.precio!.ia!.cents).toBe(150);
    expect(llano(r.precio!.ia!.detalle[0])).toBe('Entrada: 5 × 0,30 € por 1M tokens = 1,50 €.');
    // La salida no tiene producto: se dice, no se inventa un precio.
    expect(r.precio!.ia!.detalle[1]).toMatch(/sin producto en el catálogo/);
  });

  it('la ruta es solo para administradores', async () => {
    const r = await pedir(admin, 'POST', '/api/necesidades/calcular', { apps: 1 });
    expect(r.statusCode).toBe(200);
    expect(r.json().cuota.maxServices).toBe(2);
    expect((await pedir(admin, 'POST', '/api/necesidades/calcular', { apps: -1 })).statusCode).toBe(400);
  });
});

describe('alta de un cliente con la cuota a medida', () => {
  it('crea la cuenta con la cuota y los módulos de la propuesta', async () => {
    const r = await pedir(admin, 'POST', '/api/workspaces', {
      name: 'A medida S.L.',
      planId: planPorNombre('Arranque').id,
      cpuCores: 3,
      memoryMb: 3072,
      diskMb: 20480,
      maxProjects: 4,
      maxServices: 9,
      maxMembers: 2,
      modules: ['databases', 'mail', 'inventado'],
    });
    expect(r.statusCode, r.body).toBe(201);
    const ws = r.json().workspace;
    expect(ws.quota).toEqual({ cpuCores: 3, memoryMb: 3072, diskMb: 20480, maxProjects: 4, maxServices: 9, maxMembers: 2 });
    expect(ws.inheriting.cpuCores).toBe(false);
    expect(ws.modules.granted).toEqual(['databases', 'mail']);
  });

  it('sin cuota a medida, hereda la del plan como siempre', async () => {
    const r = await pedir(admin, 'POST', '/api/workspaces', { name: 'Normal S.L.', planId: planPorNombre('Pro').id });
    expect(r.statusCode).toBe(201);
    expect(r.json().workspace.inheriting).toMatchObject({ cpuCores: true, modules: true });
  });
});

describe('factura estimada del periodo y ajuste según uso', () => {
  let wsId = '';
  let apiId = '';

  beforeAll(async () => {
    const r = await pedir(admin, 'POST', '/api/workspaces', { name: 'Consumo S.L.', planId: planPorNombre('Arranque').id, billingDay: 1 });
    wsId = r.json().workspace.id;
    // El periodo empezó hace 10 días: así hay consumo dentro y ritmo que extrapolar.
    updateWorkspace(wsId, { last_billed_period_end: Date.now() - 10 * DIA });
    const cpu = createProduct({ name: 'Consumo de CPU', category: 'hosting', billing_model: 'metered', price_cents: 100, currency: 'EUR', interval: 'metered', unit: 'núcleo·h', unit_size: 1, meter: 'cpu_core_hour', tax_rate: 21, active: 1, archived: 0 } as any);
    createSubscription({ workspace_id: wsId, product_id: cpu.id, service_id: null, qty: 1, unit_cents: null, currency: 'EUR', interval: 'monthly', status: 'active', anchor_day: 1, started_at: Date.now() - 40 * DIA, cancelled_at: null } as any);
    const p = createProject('Tienda', 'tienda', null, wsId);
    const api = createService(p.id, 'api', 'api', 'git', { repoUrl: 'https://github.com/acme/api', branch: 'main', port: 3000, domains: [], webhookSecret: 'x', cpus: 0.5, memoryMb: 512 } as any);
    apiId = api.id;
    // 5 días de muestras: medio núcleo y 950 MB, casi toda la memoria del plan (1 GB).
    for (let h = 5 * 24; h >= 1; h--) muestraEn(Date.now() - h * HORA, apiId, wsId, 50, 950);
    recordServiceDisk(apiId, 2 * 1024 * MB, wsId);
    createUser('owner@consumo.es', hashPassword('contraseña1'), 'owner', wsId);
    propietario = await login('owner@consumo.es');
  });

  it('la estimación sale del mismo cálculo que la factura real', () => {
    const ws = getWorkspace(wsId)!;
    const est = estimarCiclo(ws);
    expect(est.error).toBeNull();
    expect(est.periodo.transcurridoPct).toBeGreaterThan(0);
    const consumo = est.lineas.find((l) => l.tipo === 'usage')!;
    expect(llano(consumo.explicacion)).toMatch(/^Consumo de CPU: .* × 1,00 € por núcleo·h = .*Al ritmo actual, al cierre del periodo serían/);
    // Lo medido va a ~0,5 núcleos × 120 h; al ritmo actual, el periodo entero cuesta más.
    expect(consumo.importeCents).toBeGreaterThan(5000);
    expect(consumo.previstoCents).toBeGreaterThan(consumo.importeCents);
    expect(est.previsto.totalCents).toBeGreaterThan(est.totalCents);
    // Y el borrador real del mismo periodo da los mismos totales que «hasta hoy».
    const borrador = generateCycleDraft(ws, { start: est.periodo.inicio, end: est.periodo.fin })!;
    expect({ subtotal: borrador.subtotal_cents, iva: borrador.tax_cents, total: borrador.total_cents }).toEqual({
      subtotal: est.subtotalCents,
      iva: est.ivaCents,
      total: est.totalCents,
    });
  });

  it('el propietario ve la estimación de su cuenta y no la de otra', async () => {
    const suya = await pedir(propietario, 'GET', `/api/workspaces/${wsId}/estimacion`);
    expect(suya.statusCode).toBe(200);
    expect(suya.json().lineas.length).toBeGreaterThan(0);
    const otra = (await pedir(admin, 'POST', '/api/workspaces', { name: 'Ajena S.L.' })).json().workspace.id;
    expect((await pedir(propietario, 'GET', `/api/workspaces/${otra}/estimacion`)).statusCode).toBe(403);
  });

  it('el ajuste detecta que va justa y sugiere un plan solo al administrador', async () => {
    const paraAdmin = (await pedir(admin, 'GET', `/api/workspaces/${wsId}/ajuste`)).json();
    expect(paraAdmin.suficiente).toBe(true);
    expect(paraAdmin.veredicto).toBe('ampliar');
    const memoria = paraAdmin.dimensiones.find((d: any) => d.campo === 'memory');
    expect(memoria).toMatchObject({ cuota: 1024, pico: 950, usoPct: 93, estado: 'justo' });
    expect(paraAdmin.mensaje).toMatch(/memoria llega al 93 %/);
    expect(paraAdmin.sugerencia).toMatchObject({ planId: planPorNombre('Pro').id, diferenciaCents: 2900 });
    const paraPropietario = (await pedir(propietario, 'GET', `/api/workspaces/${wsId}/ajuste`)).json();
    expect(paraPropietario.veredicto).toBe('ampliar');
    expect(paraPropietario.sugerencia).toBeNull();
  });

  it('con pocos datos no opina, salvo que lo reservado ya vaya justo', () => {
    const r = calcularAjuste(getWorkspace(wsId)!, { conSugerencia: false }, Date.now() + 40 * DIA);
    expect(r.horasConDatos).toBe(0);
    // La API reserva 512 MB de 1 GB (50 %): sin datos de uso, «sin datos».
    expect(r.veredicto).toBe('sin_datos');
  });

  it('la lista de clientes lleva el veredicto de cada uno', async () => {
    const lista = (await pedir(admin, 'GET', '/api/workspaces')).json().workspaces;
    expect(lista.find((w: any) => w.id === wsId).ajuste).toEqual({ veredicto: 'ampliar' });
  });
});
