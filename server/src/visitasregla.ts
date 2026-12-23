/**
 * Qué webs miden sus visitas (`visitas.ts`) y qué parte de cada una. Aparte y
 * sin dependencias más allá de la base: lo consultan las etiquetas de Traefik
 * (`docker/containers.ts`) y el recuento, que tienen que decir lo mismo.
 */
import { getProject } from './db';
import { cuentaConContrato, esCuentaDeCliente } from './legal';
import { ServiceRow } from './types';

/** Comienzo de ruta que se puede medir: va dentro de una regla de Traefik. */
export const RUTA_MEDIDA_RE = /^\/[A-Za-z0-9._~/-]{0,100}$/;

/**
 * - `true`: sí. Lo activa una persona (un administrador si la cuenta no ha
 *   aceptado el contrato de encargo).
 * - `'auto'`: como nace todo servicio nuevo. Sí, salvo que sea de una cuenta que
 *   todavía no ha aceptado el contrato: el recuento es un encargo suyo. Las
 *   maquetas (`maqueta-<slug>`) no se cuentan.
 * - `false` o ausente (los servicios anteriores): no.
 */
export function mideVisitas(service: Pick<ServiceRow, 'type' | 'slug' | 'config' | 'project_id'>): boolean {
  if (service.type === 'database') return false;
  const { visitas } = service.config as { visitas?: boolean | 'auto' };
  if (visitas !== 'auto') return visitas === true;
  // Una maqueta es para un solo negocio: contarla diría si ha abierto la propuesta.
  if (service.slug.startsWith('maqueta-')) return false;
  const cuenta = getProject(service.project_id)?.workspace_id;
  return !cuenta || cuentaConContrato(cuenta);
}

/** Las rutas que se miden; vacío = toda la web. */
export function rutasMedidas(service: Pick<ServiceRow, 'config'>): string[] {
  const { visitasSolo } = service.config as { visitasSolo?: string[] };
  return [...new Set(visitasSolo ?? [])].filter((r) => RUTA_MEDIDA_RE.test(r)).sort();
}

/**
 * ¿Tiene esta web la analítica completa, con aviso de cookies
 * (docs/ANALITICA.md)? Solo las que un administrador marca como propias. Las de
 * clientes necesitan que lo elija el cliente y el contrato 1.2. Se comprueba
 * siempre, y no solo al activarla: el contrato puede llegar después, o la web
 * pasar a la cuenta de un cliente.
 */
export function mideRecorridos(service: Pick<ServiceRow, 'type' | 'slug' | 'config' | 'project_id'>): boolean {
  if ((service.config as { analitica?: 'propia' }).analitica !== 'propia' || !mideVisitas(service)) return false;
  const cuenta = getProject(service.project_id)?.workspace_id;
  return !cuenta || !esCuentaDeCliente(cuenta);
}

/**
 * ¿Guarda esta web la prueba del permiso de cookies (docs/ANALITICA.md)? Es para
 * las que muestran contenido de otras empresas (mapas, vídeos o reseñas), también
 * de clientes. No depende de la analítica completa. Lo activa un administrador.
 */
export const guardaPruebaCookies = (service: Pick<ServiceRow, 'type' | 'config'>): boolean =>
  service.type !== 'database' && (service.config as { pruebaCookies?: boolean }).pruebaCookies === true;
