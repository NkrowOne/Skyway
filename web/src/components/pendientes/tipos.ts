import { useQuery } from '@tanstack/react-query';
import { api } from '../../api';

/** Forma de `/api/pendientes` (ver `server/src/pendientes.ts`). */
export type Gravedad = 'urgente' | 'atencion' | 'info';

export type GrupoPendiente = 'cobros' | 'servicios' | 'ventas' | 'facturacion' | 'correo' | 'ia' | 'plataforma' | 'puesta_en_marcha';

export interface Pendiente {
  id: string;
  tipo: string;
  grupo: GrupoPendiente;
  gravedad: Gravedad;
  titulo: string;
  detalle: string;
  cuenta: { id: string; nombre: string } | null;
  /** Ruta del panel donde se resuelve. */
  enlace: string;
  /** Si se resuelve en el panel de Nubimio, su dirección allí. */
  enNubimio?: string;
  accion: string;
  desde: number | null;
  omitible: boolean;
  omitido: boolean;
}

export interface RespuestaPendientes {
  pendientes: Pendiente[];
  totales: { urgente: number; atencion: number; info: number; total: number };
  omitidos: number;
  hayMas: boolean;
  /** Alguna revisión ha fallado en el servidor: puede faltar algún asunto. */
  incompleta: boolean;
  generadoEn: number;
}

export interface ResumenDiario {
  activado: boolean;
  hora: number;
  ultimoEnvio: number | null;
  destino: string | null;
  correoListo: boolean;
}

/** Orden y nombre de las áreas, tal como se leen en la bandeja. */
export const GRUPOS: { clave: GrupoPendiente; nombre: string }[] = [
  { clave: 'cobros', nombre: 'Cobros' },
  { clave: 'servicios', nombre: 'Servicios por activar' },
  { clave: 'ventas', nombre: 'Solicitudes y presupuestos' },
  { clave: 'facturacion', nombre: 'Facturación' },
  { clave: 'correo', nombre: 'Correo' },
  { clave: 'ia', nombre: 'Inteligencia artificial' },
  { clave: 'plataforma', nombre: 'Plataforma' },
];

/** Raíz de las claves de caché: invalidarla refresca la bandeja y el contador del menú. */
export const CLAVE_PENDIENTES = ['pendientes'] as const;

/**
 * La bandeja. El menú y la página de inicio comparten la misma consulta (misma
 * clave), así que el contador y la lista nunca dicen cosas distintas y el
 * servidor recibe una sola petición por minuto.
 */
export function usePendientes(activo: boolean, conOmitidos = false) {
  return useQuery({
    queryKey: [...CLAVE_PENDIENTES, conOmitidos ? 'con-omitidos' : 'vivos'],
    queryFn: () => api.get<RespuestaPendientes>(`/pendientes${conOmitidos ? '?omitidos=1' : ''}`),
    enabled: activo,
    refetchInterval: 60_000,
    staleTime: 30_000,
    retry: false,
  });
}

export function useResumenDiario(activo: boolean) {
  return useQuery({
    queryKey: ['pendientes-resumen'],
    queryFn: () => api.get<{ resumen: ResumenDiario }>('/pendientes/resumen'),
    enabled: activo,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** «3 urgentes», «1 requiere atención»: el mismo texto en la bandeja y en el menú. */
export function textoTotales(t: RespuestaPendientes['totales']): { urgentes: string | null; atencion: string | null } {
  return {
    urgentes: t.urgente > 0 ? `${t.urgente} ${t.urgente === 1 ? 'urgente' : 'urgentes'}` : null,
    atencion: t.atencion > 0 ? `${t.atencion} ${t.atencion === 1 ? 'requiere' : 'requieren'} atención` : null,
  };
}
