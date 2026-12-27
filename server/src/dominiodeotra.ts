/**
 * De quién es un dominio que un cliente dice tener, cuando otra cuenta también lo
 * tiene o lo ha pedido. Que apunte a los servidores DNS de Nubimio no lo decide: son
 * los mismos para varias cuentas. Lo que consta en dos lo resuelve una persona
 * (Ciberseguridad, 25-12-2026).
 */
import { auditSystem } from './audit';
import { getProject, getService, negocioAll, negocioGet, negocioRun, serviceIdsForDomain } from './db';

/** Registrado con Nubimio, y ahora, por otra cuenta que la de esa fila de `altas_web`. */
export const REGISTRADO_POR_OTRA =
  "EXISTS (SELECT 1 FROM registros_dominio r WHERE r.dominio = lower(altas_web.dominio) AND r.workspace_id IS NOT altas_web.workspace_id AND r.estado <> 'fallido' AND r.trasladado_at IS NULL)";

export const registradoPorOtra = (altaId: string): boolean => !!negocioGet(`SELECT 1 FROM altas_web WHERE id = ? AND ${REGISTRADO_POR_OTRA}`, altaId);

/** Otra cuenta lo tiene registrado, lo utiliza en un servicio o lo ha pedido en un alta o en un traslado. */
export function constaEnOtraCuenta(dominio: string, workspaceId: string): boolean {
  const pedido = negocioGet(
    `SELECT 1 FROM registros_dominio WHERE dominio = ? AND workspace_id IS NOT ? AND estado <> 'fallido' AND trasladado_at IS NULL
     UNION ALL SELECT 1 FROM altas_web WHERE lower(dominio) = ? AND workspace_id IS NOT ? AND estado <> 'cancelada'
     UNION ALL SELECT 1 FROM traslados_dns WHERE dominio = ? AND workspace_id IS NOT ? AND zona_id IS NOT NULL
     UNION ALL SELECT 1 FROM traslados_entrada WHERE dominio = ? AND workspace_id IS NOT ? AND estado IN ('presupuesto', 'en_curso') LIMIT 1`,
    dominio, workspaceId, dominio, workspaceId, dominio, workspaceId, dominio, workspaceId,
  );
  if (pedido) return true;
  return [dominio, `www.${dominio}`].flatMap(serviceIdsForDomain).some((s) => getProject(getService(s)?.project_id ?? '')?.workspace_id !== workspaceId);
}

/** La zona de Cloudflare que ya utiliza otra alta, un dominio registrado o el traslado de otra cuenta. */
export const zonaAsignada = (zonaId: string, altaId: string): boolean =>
  !!negocioGet(
    `SELECT 1 FROM altas_web WHERE zona_id = ? AND id <> ? UNION ALL SELECT 1 FROM registros_dominio WHERE zona_id = ?
     UNION ALL SELECT 1 FROM traslados_dns WHERE zona_id = ? AND workspace_id IS NOT (SELECT workspace_id FROM altas_web WHERE id = ?) LIMIT 1`,
    zonaId, altaId, zonaId, zonaId, altaId,
  );

/** El dominio ha entrado en una cuenta: las demás que lo tenían conectado dejan de administrar su DNS, también si después se va. */
export function retirarDeOtrasCuentas(dominio: string, workspaceId: string): void {
  const otras = negocioAll<{ id: string; workspace_id: string }>(
    'SELECT id, workspace_id FROM altas_web WHERE lower(dominio) = ? AND workspace_id IS NOT ? AND (zona_id IS NOT NULL OR zona_pedida IS NOT NULL OR servidores_at IS NOT NULL)',
    dominio, workspaceId,
  );
  for (const a of otras) {
    negocioRun('UPDATE altas_web SET zona_id = NULL, zona_pedida = NULL, servidores = NULL, servidores_at = NULL, correo_cambio_at = NULL WHERE id = ?', a.id);
    auditSystem('domain_dns_disconnected', dominio, { type: 'workspace', id: a.workspace_id });
  }
  negocioRun('DELETE FROM traslados_dns WHERE dominio = ? AND workspace_id IS NOT ?', dominio, workspaceId);
}
