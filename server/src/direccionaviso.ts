/**
 * A qué dirección se escribe al cliente cuando sus buzones están cerrados o se
 * van a cerrar (fin del contrato, suspensión por impago). El correo de
 * facturación puede ser uno de ellos, y entonces no leería el aviso ni podría
 * contestar (Legal, 23-12-2026).
 */
import { vistaCorreoCuenta } from './cuentacorreo';
import { listWorkspaceUsers, negocioGet } from './db';
import type { WorkspaceRow } from './types';

/** ¿Es una dirección de un dominio cuyo correo lleva la propia cuenta? */
async function esDeSuCorreo(workspaceId: string, direccion: string): Promise<boolean> {
  const dominio = direccion.slice(direccion.lastIndexOf('@') + 1).toLowerCase();
  try {
    const v = await vistaCorreoCuenta(workspaceId, { canManage: false });
    return v.enabled && v.domains.some((d) => d.domain.toLowerCase() === dominio);
  } catch {
    // Mailway no responde: vale lo que sabe Skyway del alta. Ante la duda se pide otra dirección.
    return !!negocioGet(
      `SELECT 1 FROM registros_dominio WHERE workspace_id = ? AND lower(dominio) = ?
       UNION ALL SELECT 1 FROM altas_web WHERE workspace_id = ? AND lower(dominio) = ? LIMIT 1`,
      workspaceId,
      dominio,
      workspaceId,
      dominio,
    );
  }
}

export interface DireccionAviso {
  /** Dirección que el cliente podrá leer, o null si no hay ninguna. */
  correo: string | null;
  /** La de siempre es uno de sus buzones: `correo` es otra o falta. */
  buzonPropio: boolean;
}

/** Las direcciones del cliente que se conocen, por orden: la de facturación y la de su acceso. */
export function direccionesDelCliente(ws: WorkspaceRow): string[] {
  const propietario = listWorkspaceUsers(ws.id).find((u) => u.role === 'owner')?.email;
  return [...new Set([ws.billing_email, propietario].map((c) => (c ?? '').trim().toLowerCase()).filter(Boolean))];
}

export async function direccionDeAviso(ws: WorkspaceRow): Promise<DireccionAviso> {
  const candidatas = direccionesDelCliente(ws);
  for (const [i, correo] of candidatas.entries()) {
    if (!(await esDeSuCorreo(ws.id, correo))) return { correo, buzonPropio: i > 0 };
  }
  return { correo: null, buzonPropio: candidatas.length > 0 };
}

/** ¿Es una dirección de ese dominio o de uno de sus subdominios? */
export function esDelDominio(correo: string, dominio: string): boolean {
  const [c, suyo] = [correo.trim().toLowerCase(), dominio.toLowerCase()];
  return c.endsWith(`@${suyo}`) || c.endsWith(`.${suyo}`);
}

/** Dirección del cliente que no depende de ese dominio: caducado, las suyas dejan de recibir. */
export function direccionFueraDe(ws: WorkspaceRow, dominio: string): string | null {
  return direccionesDelCliente(ws).find((c) => !esDelDominio(c, dominio)) ?? null;
}

/** ¿Podrá leer el cliente lo que se envíe a esa dirección con sus buzones cerrados? */
export const seguiraAbierta = async (workspaceId: string, direccion: string): Promise<boolean> => !(await esDeSuCorreo(workspaceId, direccion));
