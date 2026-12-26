import type { Tone } from './utils';

/*
 * «Conexiones» sin interfaz: la forma de `/api/conexiones` (ver
 * `server/src/conexiones.ts`), cómo se nombra cada estado y en qué orden se
 * enseñan.
 */

export type GrupoConexion = 'ia' | 'cobros' | 'correo' | 'dominios' | 'plataforma';
export type EstadoConexion = 'conectada' | 'pruebas' | 'sin_comprobar' | 'error' | 'falta' | 'opcional';

export interface Conexion {
  id: string;
  grupo: GrupoConexion;
  nombre: string;
  para: string;
  estado: EstadoConexion;
  detalle: string | null;
  comprobadaEn: number | null;
  /** Ruta del panel donde se cambia. */
  enlace: string;
}

export const GRUPOS_CONEXION: { clave: GrupoConexion; nombre: string }[] = [
  { clave: 'ia', nombre: 'Inteligencia artificial' },
  { clave: 'cobros', nombre: 'Cobros' },
  { clave: 'correo', nombre: 'Correo' },
  { clave: 'dominios', nombre: 'Dominios' },
  { clave: 'plataforma', nombre: 'Plataforma' },
];

export const ESTADO_CONEXION: Record<EstadoConexion, { tone: Tone; label: string }> = {
  error: { tone: 'err', label: 'Con error' },
  falta: { tone: 'warn', label: 'Falta' },
  pruebas: { tone: 'warn', label: 'Modo de pruebas' },
  sin_comprobar: { tone: 'neutral', label: 'Sin comprobar' },
  conectada: { tone: 'ok', label: 'Conectada' },
  opcional: { tone: 'neutral', label: 'Sin configurar' },
};

/** Primero lo que hay que arreglar; al final, lo que se puede dejar sin configurar. */
export function ordenarConexiones(conexiones: Conexion[]): { porRevisar: Conexion[]; activas: Conexion[]; opcionales: Conexion[] } {
  const con = (...estados: EstadoConexion[]) => conexiones.filter((c) => estados.includes(c.estado));
  return { porRevisar: [...con('error'), ...con('falta')], activas: con('conectada', 'pruebas', 'sin_comprobar'), opcionales: con('opcional') };
}

export const ultimaComprobacion = (conexiones: Conexion[]): number | null => Math.max(0, ...conexiones.map((c) => c.comprobadaEn ?? 0)) || null;
