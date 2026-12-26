import { negocioRun } from './db';
import { normalizeTags, parseTags } from './workspacetags';
import type { WorkspaceRow } from './types';

/**
 * «Sin ofertas»: el cliente ha pedido no recibir propuestas de otros servicios
 * (LSSI, art. 21). No afecta a los correos del servicio: facturas, avisos y
 * renovaciones.
 *
 * Se anota al añadir la etiqueta «sin ofertas», pero no se guarda con las demás:
 * la cuenta lleva la fecha de la petición y la etiqueta sale de ella. Así nadie
 * la quita al editar las etiquetas ni ocupa una de las diez. Retirarla exige
 * `PUT /api/workspaces/:id/offers`, a petición del cliente.
 *
 * Tres estados: `informado` (se le puede recomendar por correo: las activó en su
 * Área de clientes o, antes, aceptó un presupuesto que le informaba de que podía
 * oponerse), `sin_ofertas` (se ha opuesto) y `sin_informar` (no las ha activado:
 * solo si pregunta).
 */
export const ETIQUETA_SIN_OFERTAS = 'sin ofertas';

export interface EstadoOfertas {
  state: 'informado' | 'sin_ofertas' | 'sin_informar';
  at: number | null;
}

type FilaOfertas = Pick<WorkspaceRow, 'offers_rejected_at' | 'offers_informed_at'>;

export function sinOfertasDesde(ws: FilaOfertas): number | null {
  return ws.offers_rejected_at ?? null;
}

export function estadoOfertas(ws: FilaOfertas): EstadoOfertas {
  const rechazo = sinOfertasDesde(ws);
  if (rechazo !== null) return { state: 'sin_ofertas', at: rechazo };
  const informado = ws.offers_informed_at ?? null;
  return { state: informado === null ? 'sin_informar' : 'informado', at: informado };
}

/** El cliente ha visto la nota al aceptar un presupuesto. No retira un «sin ofertas» anterior. */
export function anotarInformado(workspaceId: string, ahora: number): void {
  negocioRun('UPDATE workspaces SET offers_informed_at = COALESCE(offers_informed_at, ?) WHERE id = ?', ahora, workspaceId);
}

/** Anota la petición. Repetirla conserva la primera fecha. */
export function anotarSinOfertas(workspaceId: string, ahora = Date.now()): void {
  negocioRun('UPDATE workspaces SET offers_rejected_at = COALESCE(offers_rejected_at, ?) WHERE id = ?', ahora, workspaceId);
}

/** El cliente ha pedido volver a recibir propuestas: queda informado desde ahora. */
export function retirarSinOfertas(workspaceId: string, ahora = Date.now()): void {
  negocioRun('UPDATE workspaces SET offers_rejected_at = NULL, offers_informed_at = ? WHERE id = ?', ahora, workspaceId);
}

const plana = (t: string): string => (normalizeTags([t])[0] ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
const esSinOfertas = (t: string): boolean => plana(t) === ETIQUETA_SIN_OFERTAS;

/** Las etiquetas de la cuenta como las ve el operador, con «sin ofertas» delante si el cliente la ha pedido. */
export function etiquetasDeCuenta(ws: WorkspaceRow): string[] {
  const propias = sinEtiquetaDeOfertas(parseTags(ws.tags));
  return sinOfertasDesde(ws) !== null ? [ETIQUETA_SIN_OFERTAS, ...propias] : propias;
}

/** Quita «sin ofertas» de una lista que se va a guardar: no es una etiqueta libre. */
export function sinEtiquetaDeOfertas(tags: readonly string[]): string[] {
  return tags.filter((t) => !esSinOfertas(t));
}

export const llevaEtiquetaDeOfertas = (tags: readonly string[]): boolean => tags.some(esSinOfertas);
