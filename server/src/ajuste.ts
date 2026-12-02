/**
 * Ajuste según uso: compara lo que una cuenta usa de verdad (últimos 30 días)
 * con la cuota que tiene, y dice si se queda corta, si le sobra o si encaja.
 * Para el administrador, además, sugiere el plan que le correspondería y cuánto
 * cambia el precio al mes.
 *
 * Las reglas son fijas y se cuentan en el mensaje: «justo» a partir del 85 %
 * de la cuota (en el pico o en lo que reservan sus servicios), «holgado» por
 * debajo del 30 % en las dos cosas. Recortar exige datos de al menos tres días:
 * con menos, el pico no dice nada.
 */
import { listPlans, workspaceHourlyTotals } from './db';
import { ModuleKey } from './modules';
import { CuotaCalculada, dinero, faltasDelPlan, mensualDe, nucleos, tamano } from './necesidades';
import { effectiveModules, effectiveQuota, workspaceAllocation, workspacePlan } from './quota';
import { WorkspaceRow } from './types';

export const DIAS_AJUSTE = 30;
/** Horas de datos mínimas para opinar sobre el uso real. */
export const HORAS_MINIMAS = 72;
export const UMBRAL_JUSTO_PCT = 85;
export const UMBRAL_HOLGADO_PCT = 30;
/** Holgura que se deja sobre el pico al proponer otro plan. */
const MARGEN_SUGERENCIA = 1.25;

const HOUR_MS = 3_600_000;
const MB = 1024 * 1024;

export type EstadoDimension = 'justo' | 'holgado' | 'bien' | 'sin_datos';
export type Veredicto = 'ampliar' | 'reducir' | 'bien' | 'sin_datos';

export interface DimensionAjuste {
  campo: 'cpu' | 'memory' | 'disk';
  cuota: number;
  reservado: number;
  pico: number;
  media: number;
  usoPct: number;
  estado: EstadoDimension;
}

export interface Ajuste {
  dias: number;
  horasConDatos: number;
  suficiente: boolean;
  dimensiones: DimensionAjuste[];
  veredicto: Veredicto;
  mensaje: string;
  sugerencia: null | { planId: string; nombre: string; mensualCents: number; diferenciaCents: number; moneda: string; motivo: string };
}

const NOMBRE: Record<DimensionAjuste['campo'], string> = { cpu: 'la CPU', memory: 'la memoria', disk: 'el disco' };
const pct = (parte: number, total: number) => (total > 0 ? Math.round((parte / total) * 100) : 0);
const redondear = (n: number, decimales = 2) => Math.round(n * 10 ** decimales) / 10 ** decimales;

function estadoDe(usoPct: number, reservadoPct: number, conDatos: boolean): EstadoDimension {
  if (reservadoPct >= UMBRAL_JUSTO_PCT || (conDatos && usoPct >= UMBRAL_JUSTO_PCT)) return 'justo';
  if (!conDatos) return 'sin_datos';
  if (usoPct < UMBRAL_HOLGADO_PCT && reservadoPct < UMBRAL_HOLGADO_PCT) return 'holgado';
  return 'bien';
}

/** Módulos activos que harían inservible un plan que no los tenga. */
function modulosImprescindibles(ws: WorkspaceRow): ModuleKey[] {
  return effectiveModules(ws, workspacePlan(ws)).filter((m) => ['databases', 'backups', 'domains', 'mail'].includes(m));
}

export function calcularAjuste(ws: WorkspaceRow, opts: { conSugerencia: boolean }, ahora = Date.now()): Ajuste {
  const plan = workspacePlan(ws);
  const quota = effectiveQuota(ws, plan);
  const alloc = workspaceAllocation(ws.id);
  const nowHour = Math.floor(ahora / HOUR_MS);
  const t = workspaceHourlyTotals(ws.id, nowHour - DIAS_AJUSTE * 24 + 1, nowHour + 1);
  const suficiente = t.horas >= HORAS_MINIMAS;

  const filas: Omit<DimensionAjuste, 'estado' | 'usoPct'>[] = [
    { campo: 'cpu', cuota: quota.cpuCores, reservado: alloc.cpuCores, pico: redondear(t.cpuPicoPct / 100), media: redondear(t.cpuMediaPct / 100) },
    { campo: 'memory', cuota: quota.memoryMb, reservado: alloc.memoryMb, pico: Math.round(t.memPicoBytes / MB), media: Math.round(t.memMediaBytes / MB) },
    { campo: 'disk', cuota: quota.diskMb, reservado: alloc.diskMb, pico: Math.round(t.discoPicoBytes / MB), media: Math.round(t.discoPicoBytes / MB) },
  ];
  const dimensiones: DimensionAjuste[] = filas.map((f) => {
    const usoPct = pct(f.pico, f.cuota);
    return { ...f, usoPct, estado: estadoDe(usoPct, pct(f.reservado, f.cuota), suficiente) };
  });

  const justas = dimensiones.filter((d) => d.estado === 'justo');
  const [cpu, mem] = dimensiones;
  let veredicto: Veredicto;
  let mensaje: string;
  if (justas.length > 0) {
    veredicto = 'ampliar';
    mensaje =
      justas
        .map((d) =>
          pct(d.reservado, d.cuota) >= UMBRAL_JUSTO_PCT && d.usoPct < UMBRAL_JUSTO_PCT
            ? `Los servicios ya reservan el ${pct(d.reservado, d.cuota)} % de ${NOMBRE[d.campo]}`
            : `${NOMBRE[d.campo].charAt(0).toUpperCase()}${NOMBRE[d.campo].slice(1)} llega al ${d.usoPct} % de la cuota en los picos`,
        )
        .join('. ') + '. Conviene ampliar la cuota.';
  } else if (!suficiente) {
    veredicto = 'sin_datos';
    mensaje = `Todavía no hay datos suficientes (${t.horas} de ${HORAS_MINIMAS} horas). Vuelve a consultarlo en unos días.`;
  } else if (cpu.estado === 'holgado' && mem.estado === 'holgado') {
    veredicto = 'reducir';
    mensaje = `En los últimos ${DIAS_AJUSTE} días ha usado como mucho el ${cpu.usoPct} % de la CPU y el ${mem.usoPct} % de la memoria: el uso queda muy por debajo de la cuota.`;
  } else {
    veredicto = 'bien';
    mensaje = `El uso de los últimos ${DIAS_AJUSTE} días encaja con la cuota.`;
  }

  let sugerencia: Ajuste['sugerencia'] = null;
  if (opts.conSugerencia && (veredicto === 'ampliar' || veredicto === 'reducir')) {
    // Lo que necesita de verdad: el pico con margen, y nunca menos de lo que ya
    // reservan sus servicios (con margen si eso es lo que va justo) ni de los
    // proyectos, servicios y personas que tiene. Al ampliar, además, nada baja
    // de la cuota actual: se sube lo que falta sin recortar lo demás.
    const necesita = (d: DimensionAjuste, actual: number) =>
      Math.max(
        d.pico * MARGEN_SUGERENCIA,
        d.reservado * (d.estado === 'justo' ? MARGEN_SUGERENCIA : 1),
        veredicto === 'ampliar' ? actual : 0,
      );
    const objetivo: CuotaCalculada = {
      cpuCores: necesita(cpu, quota.cpuCores),
      memoryMb: necesita(mem, quota.memoryMb),
      diskMb: necesita(dimensiones[2], quota.diskMb),
      maxProjects: alloc.projects,
      maxServices: alloc.services,
      maxMembers: alloc.members,
    };
    const modulos = modulosImprescindibles(ws);
    const actualMensual = plan ? mensualDe(plan) : 0;
    const candidato = listPlans(false)
      .filter((p) => p.id !== plan?.id && faltasDelPlan(p, objetivo, modulos).length === 0)
      .filter((p) => (veredicto === 'reducir' ? mensualDe(p) < actualMensual : true))
      .sort((a, b) => mensualDe(a) - mensualDe(b))[0];
    if (candidato) {
      const mensual = mensualDe(candidato);
      sugerencia = {
        planId: candidato.id,
        nombre: candidato.name,
        mensualCents: mensual,
        diferenciaCents: mensual - actualMensual,
        moneda: candidato.currency,
        motivo:
          veredicto === 'ampliar'
            ? `Es el plan más económico que cubre su pico con un 25 % de margen (${tamano(objetivo.memoryMb)} de memoria y ${nucleos(redondear(objetivo.cpuCores))}) y sus servicios actuales.`
            : `Cubre su pico con un 25 % de margen y sus servicios actuales, y cuesta ${dinero(actualMensual - mensual, candidato.currency)} menos al mes.`,
      };
    }
  }

  return { dias: DIAS_AJUSTE, horasConDatos: t.horas, suficiente, dimensiones, veredicto, mensaje, sugerencia };
}
