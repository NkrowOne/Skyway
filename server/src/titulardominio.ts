/**
 * Dominios de una cuenta que ya no tiene servicios (Legal, 22-12-2026).
 *
 * El dominio es del cliente y puede caducar meses después de suprimir su
 * cuenta. Para poder avisarle, la supresión guarda en `registros_dominio` el
 * nombre y el correo del titular, junto al dominio y su caducidad, y nada más.
 * Todo ello se borra 30 días después de caducar o de trasladarse el dominio: en
 * esos días, si el registrador vuelve a responder por él, no era un traslado.
 */
import { auditSystem } from './audit';
import { negocioAll, negocioRun, transaction } from './db';

const DAY = 86_400_000;
/** Tras caducar o trasladarse el dominio, días que se guardan los datos del titular de una cuenta suprimida. */
export const DIAS_TITULAR = 30;

export interface DominioDeCuenta {
  dominio: string;
  expira_at: number;
}

/** Dominios que Nubimio registró para la cuenta y que siguen en su registrador. */
export function dominiosDeCuenta(workspaceId: string): DominioDeCuenta[] {
  return negocioAll<DominioDeCuenta>(
    "SELECT dominio, expira_at FROM registros_dominio WHERE workspace_id = ? AND estado = 'hecho' AND trasladado_at IS NULL AND expira_at IS NOT NULL ORDER BY dominio",
    workspaceId,
  );
}

/** Al suprimir la cuenta: lo imprescindible para avisar al titular antes de que caduque su dominio. */
export function guardarTitular(workspaceId: string, nombre: string, correo: string): void {
  negocioRun("UPDATE registros_dominio SET titular_nombre = ?, titular_correo = ? WHERE workspace_id = ? AND estado = 'hecho'", nombre, correo, workspaceId);
}

/** ¿Se guarda todavía algún dominio de esa cuenta suprimida? */
export const conservaTitular = (workspaceId: string): boolean =>
  negocioAll('SELECT 1 FROM registros_dominio WHERE workspace_id = ? AND titular_correo IS NOT NULL LIMIT 1', workspaceId).length > 0;

/** Borra los dominios de cuentas suprimidas que caducaron o se trasladaron hace 30 días. */
export function borrarDominiosDeSuprimidas(ahora: number): void {
  const vencidos = negocioAll<{ id: string; dominio: string; workspace_id: string; titular_correo: string | null }>(
    `SELECT id, dominio, workspace_id, titular_correo FROM registros_dominio
      WHERE (trasladado_at <= ? OR expira_at <= ?)
        AND workspace_id IN (SELECT workspace_id FROM supresiones WHERE estado = 'hecha')`,
    ahora - DIAS_TITULAR * DAY,
    ahora - DIAS_TITULAR * DAY,
  );
  for (const d of vencidos) {
    transaction(() => {
      negocioRun("UPDATE mail_log SET to_addr = '', subject = '', cuerpo = NULL WHERE kind = 'renewal_reminder' AND to_addr = ?", d.titular_correo ?? '');
      // Los avisos a la administración sobre él llevan su nombre en el asunto y en la clave.
      // Solo los de su cuenta: «ana.es» también está dentro de «susana.es».
      negocioRun("UPDATE mail_log SET subject = '', cuerpo = NULL WHERE workspace_id = ? AND instr(subject, ?) > 0", d.workspace_id, d.dominio);
      negocioRun('DELETE FROM alerts WHERE instr(dedupe_key, ?) > 0', `:${d.dominio}:`);
      negocioRun('UPDATE altas_web SET dominio = NULL WHERE workspace_id = ? AND dominio = ?', d.workspace_id, d.dominio);
      negocioRun('DELETE FROM renovaciones_dominio WHERE dominio = ?', d.dominio);
      negocioRun('DELETE FROM registros_dominio WHERE id = ?', d.id);
    });
    auditSystem('supresion_dominio_borrado', 'dominio trasladado o caducado', { type: 'workspace', id: d.workspace_id });
  }
}
