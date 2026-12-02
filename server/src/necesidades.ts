/**
 * Calculadora de necesidades de un cliente: a partir de lo que va a ejecutar
 * (webs, aplicaciones, bases de datos…) calcula la cuota de recursos, los
 * módulos y el plan que le corresponde, con el precio y CÓMO sale cada número.
 *
 * Es deliberadamente sencilla y explicable: una tabla fija de lo que reserva
 * cada pieza, un factor por tráfico y un margen. Cualquiera puede rehacer la
 * cuenta a mano con la explicación que devuelve, que es lo que permite dar un
 * precio al cliente sin «porque lo dice la máquina». No escribe nada.
 */
import { getBillingProfile } from './company';
import { listPlans, listProducts, listTiers } from './db';
import { MODULE_LABEL, ModuleKey, sanitizeModules } from './modules';
import { priceTiers } from './pricing';
import { PlanRow, ProductRow } from './types';

export type Trafico = 'bajo' | 'medio' | 'alto';

export interface NecesidadesEntrada {
  webs: number;
  apps: number;
  workers: number;
  wordpress: number;
  basesDatos: number;
  caches: number;
  almacenamientoGb: number;
  trafico: Trafico;
  usuarios: number;
  proyectos: number | null;
  dominiosPropios: boolean;
  correo: boolean;
  copias: boolean;
  ia: { millonesEntrada: number; millonesSalida: number } | null;
}

/** Lo que reserva una unidad de cada pieza (antes del tráfico y el margen). */
interface Pieza {
  concepto: string;
  cpuCores: number;
  memoryMb: number;
  diskMb: number;
  servicios: number;
}

/**
 * Tabla de reservas por pieza. Son valores de arranque prudentes, no medidas:
 * una web estática con nginx vive en decenas de MB; una aplicación de Node o
 * Python pequeña, en unos cientos; una base de datos necesita sobre todo disco.
 * WordPress son dos servicios (la aplicación y su MySQL).
 */
export const PIEZAS: Record<'webs' | 'apps' | 'workers' | 'wordpress' | 'basesDatos' | 'caches', Pieza> = {
  webs: { concepto: 'Web estática', cpuCores: 0.1, memoryMb: 128, diskMb: 512, servicios: 1 },
  apps: { concepto: 'Aplicación o API', cpuCores: 0.5, memoryMb: 512, diskMb: 1024, servicios: 1 },
  workers: { concepto: 'Bot o proceso', cpuCores: 0.25, memoryMb: 256, diskMb: 512, servicios: 1 },
  wordpress: { concepto: 'WordPress (aplicación y MySQL)', cpuCores: 1, memoryMb: 1024, diskMb: 7168, servicios: 2 },
  basesDatos: { concepto: 'Base de datos', cpuCores: 0.5, memoryMb: 512, diskMb: 5120, servicios: 1 },
  caches: { concepto: 'Caché (Redis)', cpuCores: 0.25, memoryMb: 256, diskMb: 1024, servicios: 1 },
};

/** Cuánto multiplica el tráfico la CPU y la memoria (el disco no depende de las visitas). */
export const FACTOR_TRAFICO: Record<Trafico, number> = { bajo: 1, medio: 2, alto: 4 };
const NOMBRE_TRAFICO: Record<Trafico, string> = { bajo: 'bajo', medio: 'medio, ×2', alto: 'alto, ×4' };

/** Holgura sobre la suma: picos, despliegues sin corte (dos copias a la vez) y crecimiento. */
export const MARGEN_PCT = 25;

/** Pasos a los que se redondea hacia arriba: números que se puedan leer y vender. */
const PASO_CPU = 0.5;
const PASO_MEMORIA_MB = 512;
const PASO_DISCO_MB = 1024;

/** Módulos que, si faltan en un plan, lo descartan. */
const MODULOS_BLOQUEANTES: ModuleKey[] = ['databases', 'backups', 'domains', 'mail'];

export interface FaltaPlan {
  campo: 'cpu' | 'memory' | 'disk' | 'projects' | 'services' | 'members' | 'modules';
  necesita: string;
  incluye: string;
}

export interface PrecioCalculado {
  moneda: string;
  cuotaMensualCents: number;
  descuentoPct: number;
  ivaPct: number;
  ia: null | { cents: number; detalle: string[] };
  baseCents: number;
  ivaCents: number;
  totalCents: number;
  nota: string | null;
}

export interface PlanComparado {
  id: string;
  name: string;
  interval: 'monthly' | 'yearly';
  currency: string;
  priceCents: number;
  mensualCents: number;
  discountPct: number;
  cubre: boolean;
  faltas: FaltaPlan[];
  /** Lo que costaría con este plan, con la misma cuenta que el recomendado. */
  precio: PrecioCalculado;
}

export interface CuotaCalculada {
  cpuCores: number;
  memoryMb: number;
  diskMb: number;
  maxProjects: number;
  maxServices: number;
  maxMembers: number;
}

export interface NecesidadesResultado {
  cuota: CuotaCalculada;
  modulos: ModuleKey[];
  modulosRecomendados: ModuleKey[];
  desglose: { concepto: string; cantidad: number; cpuCores: number; memoryMb: number; diskMb: number; servicios: number }[];
  base: { cpuCores: number; memoryMb: number; diskMb: number; servicios: number };
  factorTrafico: number;
  margenPct: number;
  explicacion: string[];
  planes: PlanComparado[];
  recomendado: { planId: string | null; aMedida: boolean; motivo: string };
  precio: PrecioCalculado | null;
}

// ---------- formato (las explicaciones son texto para personas) ----------

const numero = (n: number, decimales = 2) =>
  new Intl.NumberFormat('es-ES', { maximumFractionDigits: decimales }).format(n);

export function dinero(cents: number, moneda: string): string {
  try {
    return new Intl.NumberFormat('es-ES', { style: 'currency', currency: moneda }).format(cents / 100);
  } catch {
    return `${numero(cents / 100)} ${moneda}`;
  }
}

/** Memoria o disco en la unidad que se lee mejor (512 MB, 1,5 GB). */
export function tamano(mb: number): string {
  return mb >= 1024 ? `${numero(mb / 1024, 1)} GB` : `${Math.round(mb)} MB`;
}

export const nucleos = (n: number) => `${numero(n)} ${n === 1 ? 'núcleo' : 'núcleos'}`;

const redondearArriba = (valor: number, paso: number) => Math.max(paso, Math.ceil(valor / paso - 1e-9) * paso);

/** Precio mensual equivalente de un plan: el anual se reparte entre doce meses. */
export function mensualDe(plan: Pick<PlanRow, 'price_cents' | 'interval'>): number {
  return plan.interval === 'yearly' ? Math.round(plan.price_cents / 12) : plan.price_cents;
}

function modulosDelPlan(plan: PlanRow): ModuleKey[] {
  try {
    const v = JSON.parse(plan.modules);
    return Array.isArray(v) ? sanitizeModules(v.map(String)) : [];
  } catch {
    return [];
  }
}

// ---------- cálculo ----------

/** Cuota y módulos: la parte que no depende de los planes ni de los precios. */
export function calcularCuota(e: NecesidadesEntrada): Pick<
  NecesidadesResultado,
  'cuota' | 'modulos' | 'modulosRecomendados' | 'desglose' | 'base' | 'factorTrafico' | 'margenPct' | 'explicacion'
> {
  const factor = FACTOR_TRAFICO[e.trafico] ?? 1;
  const desglose: NecesidadesResultado['desglose'] = [];
  for (const clave of Object.keys(PIEZAS) as (keyof typeof PIEZAS)[]) {
    const cantidad = Math.max(0, Math.floor(e[clave] || 0));
    if (cantidad === 0) continue;
    const p = PIEZAS[clave];
    desglose.push({
      concepto: p.concepto,
      cantidad,
      cpuCores: Math.round(p.cpuCores * cantidad * factor * 100) / 100,
      memoryMb: Math.round(p.memoryMb * cantidad * factor),
      diskMb: p.diskMb * cantidad,
      servicios: p.servicios * cantidad,
    });
  }
  const almacenamientoMb = Math.max(0, Math.round((e.almacenamientoGb || 0) * 1024));
  if (almacenamientoMb > 0) {
    desglose.push({ concepto: 'Archivos', cantidad: e.almacenamientoGb, cpuCores: 0, memoryMb: 0, diskMb: almacenamientoMb, servicios: 0 });
  }

  const base = desglose.reduce(
    (acc, d) => ({
      cpuCores: Math.round((acc.cpuCores + d.cpuCores) * 100) / 100,
      memoryMb: acc.memoryMb + d.memoryMb,
      diskMb: acc.diskMb + d.diskMb,
      servicios: acc.servicios + d.servicios,
    }),
    { cpuCores: 0, memoryMb: 0, diskMb: 0, servicios: 0 },
  );
  const conMargen = 1 + MARGEN_PCT / 100;
  const proyectosAuto = Math.max(1, Math.floor(e.webs || 0) + Math.floor(e.apps || 0) + Math.floor(e.wordpress || 0));
  const proyectos = e.proyectos != null && e.proyectos >= 1 ? Math.floor(e.proyectos) : proyectosAuto;
  const cuota: CuotaCalculada = {
    cpuCores: redondearArriba(base.cpuCores * conMargen, PASO_CPU),
    memoryMb: redondearArriba(base.memoryMb * conMargen, PASO_MEMORIA_MB),
    diskMb: redondearArriba(base.diskMb * conMargen, PASO_DISCO_MB),
    maxProjects: proyectos,
    maxServices: Math.max(1, Math.ceil(base.servicios * conMargen)),
    maxMembers: Math.max(1, Math.floor(e.usuarios || 1)),
  };

  const tieneDatos = (e.basesDatos || 0) + (e.caches || 0) + (e.wordpress || 0) > 0;
  const modulos: ModuleKey[] = [];
  if (tieneDatos) modulos.push('databases');
  if (tieneDatos && e.copias) modulos.push('backups');
  if (e.dominiosPropios) modulos.push('domains');
  if (e.correo) modulos.push('mail');
  const recomendados: ModuleKey[] = ['metrics'];
  if (tieneDatos) recomendados.push('dbconsole');

  const margen = `${numero(conMargen)} de margen`;
  const explicacion: string[] = [];
  if (base.servicios === 0 && almacenamientoMb === 0) {
    explicacion.push('Sin piezas que ejecutar: se aplica la cuota mínima.');
  }
  explicacion.push(
    `CPU: ${nucleos(base.cpuCores)} (tráfico ${NOMBRE_TRAFICO[e.trafico] ?? 'bajo'}) × ${margen} = ${numero(base.cpuCores * conMargen)}, ` +
      `redondeado a ${nucleos(cuota.cpuCores)}.`,
    `Memoria: ${tamano(base.memoryMb)} × ${margen} = ${tamano(base.memoryMb * conMargen)}, redondeado a ${tamano(cuota.memoryMb)}.`,
    `Disco: ${tamano(base.diskMb)} (el tráfico no lo cambia) × ${margen} = ${tamano(base.diskMb * conMargen)}, redondeado a ${tamano(cuota.diskMb)}.`,
    `Servicios: ${base.servicios} × ${margen}, redondeado hacia arriba: ${cuota.maxServices}.`,
    e.proyectos != null && e.proyectos >= 1
      ? `Proyectos: ${cuota.maxProjects}, los indicados.`
      : `Proyectos: uno por web, aplicación o WordPress: ${cuota.maxProjects}.`,
    `Personas con acceso: ${cuota.maxMembers}.`,
  );
  return { cuota, modulos, modulosRecomendados: recomendados, desglose, base, factorTrafico: factor, margenPct: MARGEN_PCT, explicacion };
}

/** Qué le falta a un plan para cubrir la cuota y los módulos (vacío = cubre). */
export function faltasDelPlan(plan: PlanRow, cuota: CuotaCalculada, modulos: readonly ModuleKey[]): FaltaPlan[] {
  const faltas: FaltaPlan[] = [];
  if (plan.cpu_cores < cuota.cpuCores) faltas.push({ campo: 'cpu', necesita: nucleos(cuota.cpuCores), incluye: nucleos(plan.cpu_cores) });
  if (plan.memory_mb < cuota.memoryMb) faltas.push({ campo: 'memory', necesita: tamano(cuota.memoryMb), incluye: tamano(plan.memory_mb) });
  if (plan.disk_mb < cuota.diskMb) faltas.push({ campo: 'disk', necesita: tamano(cuota.diskMb), incluye: tamano(plan.disk_mb) });
  if (plan.max_projects < cuota.maxProjects) faltas.push({ campo: 'projects', necesita: String(cuota.maxProjects), incluye: String(plan.max_projects) });
  if (plan.max_services < cuota.maxServices) faltas.push({ campo: 'services', necesita: String(cuota.maxServices), incluye: String(plan.max_services) });
  if (plan.max_members < cuota.maxMembers) faltas.push({ campo: 'members', necesita: String(cuota.maxMembers), incluye: String(plan.max_members) });
  const incluidos = new Set(modulosDelPlan(plan));
  const sinModulo = modulos.filter((m) => MODULOS_BLOQUEANTES.includes(m) && !incluidos.has(m));
  if (sinModulo.length > 0) {
    faltas.push({
      campo: 'modules',
      necesita: sinModulo.map((m) => MODULE_LABEL[m]).join(', '),
      incluye: [...incluidos].map((m) => MODULE_LABEL[m]).join(', ') || 'ninguno',
    });
  }
  return faltas;
}

/** Producto del catálogo que tarifa un medidor (el más antiguo activo, como al facturar). */
function productoDeMedidor(productos: ProductRow[], medidor: string): ProductRow | undefined {
  return productos
    .filter((p) => p.meter === medidor && p.active && !p.archived && (p.billing_model === 'metered' || p.billing_model === 'tiered'))
    .sort((a, b) => a.created_at - b.created_at)[0];
}

/** Estimación del consumo de IA con los precios del catálogo, o null si no hay con qué. */
export function estimarIA(
  ia: NecesidadesEntrada['ia'],
  moneda: string,
): { cents: number; detalle: string[] } | null {
  if (!ia || (ia.millonesEntrada <= 0 && ia.millonesSalida <= 0)) return null;
  const productos = listProducts(false);
  const detalle: string[] = [];
  let cents = 0;
  const tramos: [string, string, number][] = [
    ['ai_tokens_in', 'Entrada', ia.millonesEntrada],
    ['ai_tokens_out', 'Salida', ia.millonesSalida],
  ];
  for (const [medidor, nombre, millones] of tramos) {
    if (millones <= 0) continue;
    const p = productoDeMedidor(productos, medidor);
    if (!p) {
      detalle.push(`${nombre}: ${numero(millones)} M tokens, sin producto en el catálogo que lo tarife.`);
      continue;
    }
    if (p.currency.toUpperCase() !== moneda.toUpperCase()) {
      detalle.push(`${nombre}: el producto «${p.name}» está en ${p.currency}, no en ${moneda}; no se suma.`);
      continue;
    }
    const unidades = (millones * 1_000_000) / Math.max(1, p.unit_size || 1);
    const importe =
      p.billing_model === 'tiered'
        ? priceTiers(listTiers(p.id), unidades, p.tier_mode ?? 'graduated')
        : Math.round(unidades * p.price_cents);
    cents += importe;
    detalle.push(
      p.billing_model === 'tiered'
        ? `${nombre}: ${numero(unidades)} (${p.unit || 'unidades'}) por los tramos de «${p.name}» = ${dinero(importe, moneda)}.`
        : `${nombre}: ${numero(unidades)} × ${dinero(p.price_cents, moneda)} por ${p.unit || 'unidad'} = ${dinero(importe, moneda)}.`,
    );
  }
  return { cents, detalle };
}

export function calcularNecesidades(e: NecesidadesEntrada): NecesidadesResultado {
  const parte = calcularCuota(e);
  const perfil = getBillingProfile();
  const ivaPct = perfil.vatRate || 0;
  // La IA se estima en la moneda de cada plan (casi siempre la misma).
  const iaPorMoneda = new Map<string, ReturnType<typeof estimarIA>>();
  const iaEn = (moneda: string) => {
    const clave = moneda.toUpperCase();
    if (!iaPorMoneda.has(clave)) iaPorMoneda.set(clave, estimarIA(e.ia, moneda));
    return iaPorMoneda.get(clave) ?? null;
  };
  /** Cuota mensual equivalente con su descuento, más la IA, más el IVA. */
  const precioDe = (plan: PlanRow | null, moneda: string, notas: string[]): PrecioCalculado => {
    const descuentoPct = plan?.discount_pct || 0;
    const cuotaMensualCents = plan ? Math.round(mensualDe(plan) * (1 - descuentoPct / 100)) : 0;
    const ia = iaEn(moneda);
    const baseCents = cuotaMensualCents + (ia?.cents ?? 0);
    const ivaCents = Math.round((baseCents * ivaPct) / 100);
    if (plan?.interval === 'yearly') notas.push(`El plan es anual: se factura ${dinero(plan.price_cents, moneda)} una vez al año.`);
    return { moneda, cuotaMensualCents, descuentoPct, ivaPct, ia, baseCents, ivaCents, totalCents: baseCents + ivaCents, nota: notas.length > 0 ? notas.join(' ') : null };
  };

  const filas = listPlans(false);
  const planes: PlanComparado[] = filas
    .map((p) => {
      const faltas = faltasDelPlan(p, parte.cuota, parte.modulos);
      return {
        id: p.id,
        name: p.name,
        interval: p.interval,
        currency: p.currency,
        priceCents: p.price_cents,
        mensualCents: mensualDe(p),
        discountPct: p.discount_pct || 0,
        cubre: faltas.length === 0,
        faltas,
        precio: precioDe(p, p.currency, []),
      };
    })
    .sort((a, b) => a.mensualCents - b.mensualCents);

  // El plan más barato que lo cubre todo. Si ninguno, el que menos se queda
  // corto (menos faltas; a igualdad, el más grande) como base de una cuota a medida.
  const cubren = planes.filter((p) => p.cubre);
  let recomendado: NecesidadesResultado['recomendado'];
  let elegido: PlanComparado | undefined;
  if (cubren.length > 0) {
    elegido = cubren[0];
    recomendado = {
      planId: elegido.id,
      aMedida: false,
      motivo:
        cubren.length === 1
          ? `El plan ${elegido.name} es el único que cubre estas necesidades.`
          : `El plan ${elegido.name} es el más económico de los ${cubren.length} que cubren estas necesidades.`,
    };
  } else if (planes.length > 0) {
    elegido = [...planes].sort((a, b) => a.faltas.length - b.faltas.length || b.mensualCents - a.mensualCents)[0];
    recomendado = {
      planId: elegido.id,
      aMedida: true,
      motivo: `Ningún plan cubre estas necesidades. Se propone el plan ${elegido.name} con la cuota ampliada a medida.`,
    };
  } else {
    recomendado = {
      planId: null,
      aMedida: true,
      motivo: 'No hay planes creados: la cuenta se crea con la cuota calculada, a medida y sin precio de plan.',
    };
  }

  let precio: PrecioCalculado | null = null;
  if (elegido) {
    const notas = recomendado.aMedida
      ? ['La ampliación a medida no tiene precio en el catálogo: el importe es el del plan base, y el precio de la ampliación lo decides tú.']
      : [];
    precio = precioDe(filas.find((p) => p.id === elegido!.id) ?? null, elegido.currency, notas);
  } else if (iaEn(perfil.currency)) {
    precio = precioDe(null, perfil.currency, []);
  }

  return { ...parte, planes, recomendado, precio };
}
