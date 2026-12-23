/*
 * Encargos web en el panel: la forma de `/api/encargos-web*`, los nombres de
 * cada valor y qué puede hacer la administración con un encargo. El servidor
 * comprueba cada paso; esto decide qué se ofrece.
 */
import type { Tone } from './utils';
import { fecha } from './negocio';

export type EtapaEncargo = 'ficha' | 'construccion' | 'revision' | 'cliente' | 'publicacion' | 'entregado' | 'cancelado';
export type TipoEncargo = 'web' | 'reservas' | 'asistente' | 'listado' | 'aplicacion';
export type RasgoEncargo = 'datos_personales' | 'cuentas' | 'reservas' | 'ia' | 'salud' | 'pagos';
export type ControlEncargo = 'pruebas' | 'diseno' | 'calidad' | 'ciberseguridad' | 'legal' | 'publicada';
export type PermisoEncargos = 'construir' | ControlEncargo;

export interface Encargo {
  id: string;
  titulo: string;
  tipo: TipoEncargo;
  rasgos: RasgoEncargo[];
  etapa: EtapaEncargo;
  bloqueo: string | null;
  equipo: string | null;
  reservadoHasta: number | null;
  repositorio: string | null;
  commit: string | null;
  urlPrueba: string | null;
  controlesExigidos: ControlEncargo[];
  creado: number;
  actualizado: number;
  entregado: number | null;
}

interface Sello {
  commit: string;
  fecha: number;
  persona: string;
}

export interface FichaEncargo extends Encargo {
  pasos: EtapaEncargo[];
  controlesPendientes: ControlEncargo[];
  controles: { control: ControlEncargo; superado: boolean; nota: string | null; actor: string; fecha: number }[];
  conformidad: boolean;
  aprobacion: boolean;
  publicable: boolean;
  minutos: { agente: number; persona: number };
  devoluciones: number;
  eventos: { tipo: string; etapa: EtapaEncargo; actor: string; detalle: string | null; fecha: number }[];
  presupuesto?: { id: string; numero: string; cliente: string; cobrado: number | null };
  conformidadDe?: Sello | null;
  aprobacionDe?: Sello | null;
}

export interface ResumenEncargos {
  maxConstruccion: number;
  porEtapa: Record<EtapaEncargo, number>;
}

export interface ClaveEncargos {
  id: string;
  name: string;
  prefix: string;
  permisos: PermisoEncargos[];
  status: 'active' | 'expired' | 'revoked';
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
}

export const ETAPA: Record<EtapaEncargo, { label: string; tone: Tone }> = {
  ficha: { label: 'Preparación', tone: 'neutral' },
  construccion: { label: 'Construcción', tone: 'info' },
  revision: { label: 'Revisión interna', tone: 'info' },
  cliente: { label: 'Revisión del cliente', tone: 'warn' },
  publicacion: { label: 'Publicación', tone: 'info' },
  entregado: { label: 'Entregado', tone: 'ok' },
  cancelado: { label: 'Cancelado', tone: 'neutral' },
};

export const TIPO: Record<TipoEncargo, string> = {
  web: 'Web a medida',
  reservas: 'Web con reservas',
  asistente: 'Web con asistente de IA',
  listado: 'Web con listado',
  aplicacion: 'Aplicación',
};

export const RASGO: Record<RasgoEncargo, string> = {
  datos_personales: 'Datos personales',
  cuentas: 'Cuentas de usuario',
  reservas: 'Reservas',
  ia: 'Inteligencia artificial',
  salud: 'Datos de salud',
  pagos: 'Pagos',
};

export const CONTROL: Record<ControlEncargo, string> = {
  pruebas: 'Pruebas automáticas',
  diseno: 'Diseño',
  calidad: 'Calidad',
  ciberseguridad: 'Ciberseguridad',
  legal: 'Legal',
  publicada: 'Web publicada en su dominio',
};

export const PERMISO: Record<PermisoEncargos, string> = { construir: 'Construir', ...CONTROL };

const EVENTO: Record<string, string> = {
  creado: 'Encargo creado',
  reservado: 'Reservado por un equipo',
  soltado: 'Reserva retirada',
  version: 'Versión de prueba actualizada',
  rasgos: 'Características actualizadas',
  control_superado: 'Control superado',
  control_fallido: 'Control no superado',
  bloqueado: 'Encargo bloqueado',
  desbloqueado: 'Bloqueo retirado',
  conformidad: 'Conformidad del cliente',
  aprobacion: 'Publicación aprobada',
};

export function tituloEvento(e: { tipo: string; etapa: EtapaEncargo }): string {
  if (e.tipo === 'etapa') return `Etapa: ${ETAPA[e.etapa].label}`;
  return EVENTO[e.tipo] ?? 'Cambio en el encargo';
}

/** El detalle de un evento, sin códigos internos: la versión abreviada y los nombres en español. */
export function detalleEvento(e: { tipo: string; detalle: string | null }): string {
  const d = e.detalle ?? '';
  if (/^[0-9a-f]{40}$/.test(d)) return `Versión ${versionCorta(d)}`;
  if (e.tipo === 'rasgos') return d.split(', ').map((r) => RASGO[r as RasgoEncargo] ?? r).join(', ');
  const control = /^(\w+)(?:: ([\s\S]*))?$/.exec(d);
  if (e.tipo.startsWith('control_') && control) return [CONTROL[control[1] as ControlEncargo] ?? control[1], control[2]].filter(Boolean).join(': ');
  return d;
}

export const versionCorta = (commit: string): string => commit.slice(0, 7);

/** La versión está en manos del cliente o por publicar, y nadie la ha aprobado: se puede aprobar. */
export function puedeAprobar(e: FichaEncargo): boolean {
  return (e.etapa === 'cliente' || e.etapa === 'publicacion') && !e.bloqueo && !!e.commit && !e.aprobacion;
}

/** Qué falta para publicar, en una frase; vacío si el encargo aún no está en ese punto. */
export function faltaParaPublicar(e: FichaEncargo): string {
  if (e.etapa !== 'cliente' && e.etapa !== 'publicacion') return '';
  if (e.bloqueo) return 'El encargo está bloqueado.';
  if (e.publicable) return 'La versión puede publicarse.';
  const falta = [
    e.controlesPendientes.length > 0 ? `controles (${e.controlesPendientes.map((c) => CONTROL[c]).join(', ')})` : '',
    e.conformidad ? '' : 'la conformidad del cliente',
    e.aprobacion ? '' : 'la aprobación de Nubimio',
  ].filter((x) => x !== '');
  // «Faltan» también con un solo elemento si son los controles.
  const verbo = falta.length > 1 || e.controlesPendientes.length > 0 ? 'Faltan' : 'Falta';
  return `${verbo} ${falta.join(', ').replace(/, (la [^,]*)$/, ' y $1')}.`;
}

export const reserva = (e: Encargo): string => (e.equipo && e.reservadoHasta ? `${e.equipo}, hasta el ${fecha(e.reservadoHasta)}` : 'Sin equipo asignado');
