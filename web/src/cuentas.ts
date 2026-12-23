import { coincide } from './busqueda';
import { Columna } from './orden';
import { Workspace } from './types';
import { fmtDate } from './utils';

// La lista de «Cuentas y clientes»: buscar, filtrar por estado y ordenar.

export type FiltroCuenta = '' | 'activas' | 'suspendidas' | 'terminadas' | 'cuota';

export const FILTROS_CUENTA: { key: FiltroCuenta; label: string }[] = [
  { key: '', label: 'Todas' },
  { key: 'activas', label: 'Activas' },
  { key: 'suspendidas', label: 'Suspendidas' },
  { key: 'terminadas', label: 'Terminadas' },
  { key: 'cuota', label: 'Sobre la cuota' },
];

export function filtroCuentaDe(valor: string | null): FiltroCuenta {
  return FILTROS_CUENTA.some((f) => f.key === valor) ? (valor as FiltroCuenta) : '';
}

const terminada = (w: Workspace): boolean => w.contract_end?.ended === true;

/** El estado de la cuenta, igual en la lista y en la ficha. `normal`: no hay nada que señalar. */
export function estadoDeCuenta(w: Workspace): { tone: 'ok' | 'warn' | 'err' | 'neutral'; label: string; normal: boolean } {
  if (terminada(w)) return { tone: 'neutral', label: 'Contrato terminado', normal: false };
  if (w.status === 'suspended') return { tone: 'err', label: 'Suspendida', normal: false };
  if (w.contract_end) return { tone: 'warn', label: `Termina el ${fmtDate(w.contract_end.at)}`, normal: false };
  return { tone: 'ok', label: 'Activa', normal: true };
}

const pasa = (w: Workspace, filtro: FiltroCuenta): boolean => {
  if (filtro === 'activas') return w.status === 'active' && !terminada(w);
  if (filtro === 'suspendidas') return w.status === 'suspended' && !terminada(w);
  if (filtro === 'terminadas') return terminada(w);
  if (filtro === 'cuota') return Object.values(w.over).some(Boolean);
  return true;
};

export function buscarCuentas(cuentas: readonly Workspace[], texto: string): Workspace[] {
  return cuentas.filter((w) => coincide([w.name, w.slug, w.contact_name, w.billing_email, w.billing_tax_id, w.plan?.name], texto));
}

export const filtrarCuentas = (cuentas: readonly Workspace[], filtro: FiltroCuenta): Workspace[] => cuentas.filter((w) => pasa(w, filtro));

export function contarCuentas(cuentas: readonly Workspace[]): Record<FiltroCuenta, number> {
  const cuantas = (f: FiltroCuenta) => filtrarCuentas(cuentas, f).length;
  return { '': cuentas.length, activas: cuantas('activas'), suspendidas: cuantas('suspendidas'), terminadas: cuantas('terminadas'), cuota: cuantas('cuota') };
}

/** Los tres recursos de una cuenta: lo reservado frente al tope real (la cuota, o el techo si es ampliable). */
function recursosDe(w: Workspace): { nombre: 'CPU' | 'RAM' | 'Disco'; usado: number; tope: number }[] {
  return [
    { nombre: 'CPU', usado: w.allocation.cpuCores, tope: w.consumption?.cap?.cpuCores ?? w.quota.cpuCores },
    { nombre: 'RAM', usado: w.allocation.memoryMb, tope: w.consumption?.cap?.memoryMb ?? w.quota.memoryMb },
    { nombre: 'Disco', usado: w.allocation.diskMb, tope: w.quota.diskMb },
  ];
}

/** El recurso más lleno, en porcentaje: es el que limita la cuenta y por el que se ordena. */
export function recursoMasLleno(w: Workspace): { nombre: string; pct: number } {
  return recursosDe(w)
    .map((r) => ({ nombre: r.nombre, pct: r.tope > 0 ? Math.round((r.usado / r.tope) * 100) : r.usado > 0 ? 150 : 0 }))
    .reduce((a, b) => (b.pct > a.pct ? b : a));
}

export const COLUMNAS_CUENTAS: readonly Columna<Workspace>[] = [
  { clave: 'nombre', texto: 'Nombre', tipo: 'texto', valor: (w) => w.name },
  { clave: 'plan', texto: 'Plan', tipo: 'texto', valor: (w) => w.plan?.name },
  { clave: 'uso', texto: 'Uso de la cuota', tipo: 'numero', valor: (w) => recursoMasLleno(w).pct },
  { clave: 'proyectos', texto: 'Proyectos', tipo: 'numero', valor: (w) => w.allocation.projects },
  { clave: 'alta', texto: 'Alta', tipo: 'fecha', valor: (w) => w.created_at },
  { clave: 'estado', texto: 'Estado', tipo: 'numero', sentidos: ['suspendidas primero', 'activas primero'], valor: (w) => (terminada(w) ? -1 : w.status === 'suspended' ? 1 : 0) },
];
