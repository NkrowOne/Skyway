/**
 * Clave de alojamiento (`skl_`): la credencial que un cliente crea en su Área de
 * clientes para consultar y reiniciar sus propias webs desde un programa suyo.
 * El modelo común está en `clavecerrada.ts`; lo propio de esta:
 *
 * - Es de UNA cuenta, y la cuenta sale de la clave, nunca de la petición: un
 *   servicio de otra cuenta contesta 404, como si no existiera.
 * - Su lista son dos rutas: el estado y el reinicio. Ni registros, ni variables,
 *   ni datos de la cuenta, ni facturas. Reiniciar exige además su permiso.
 * - Solo vale mientras quien la creó siga siendo propietario de la cuenta: se
 *   comprueba en cada petición.
 * - Renovarla cambia el secreto y el anterior deja de funcionar en ese momento.
 *
 * Este módulo no importa `auth.ts` (que lo usa en `currentUser`).
 */
import { ClaveGuardada, claveCerrada, nuevoSecreto } from './clavecerrada';
import { negocioAll, negocioGet, negocioRun } from './db';
import { id as newId } from './util';

const PREFIJO = 'skl_';

/** Claves vigentes que puede tener una cuenta a la vez. */
export const MAX_CLAVES_ALOJAMIENTO = 5;
export const DIAS_CLAVE_ALOJAMIENTO = [30, 90, 365] as const;
/** Las que ya no valen dejan de listarse a los 30 días. */
const VISIBLE_TRAS_FIN_MS = 30 * 86_400_000;

export const RUTAS_ALOJAMIENTO: ReadonlySet<string> = new Set(['GET /api/alojamiento/servicios', 'POST /api/alojamiento/servicios/:id/reiniciar']);

export interface AlojamientoKeyRow extends ClaveGuardada {
  workspace_id: string;
  key_hash: string;
  prefix: string;
  reiniciar: number;
  created_by: string;
  created_at: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** La clave de alojamiento comprobada en `app.ts`; sin definir si la petición no trae una. */
    alojamiento?: AlojamientoKeyRow;
  }
}

export const claveAlojamiento = claveCerrada<AlojamientoKeyRow>({
  prefijo: PREFIJO,
  codigo: 'alojamiento',
  nombre: 'de alojamiento',
  rutas: RUTAS_ALOJAMIENTO,
  porMinuto: 60,
  buscar: (hash, ahora) =>
    negocioGet<AlojamientoKeyRow>(
      `SELECT k.* FROM alojamiento_keys k
         JOIN users u ON u.id = k.created_by AND u.role = 'owner' AND u.workspace_id = k.workspace_id
        WHERE k.key_hash = ? AND k.revoked_at IS NULL AND k.expires_at > ?`,
      hash,
      ahora,
    ),
  tocar: (id, ahora) => {
    negocioRun('UPDATE alojamiento_keys SET last_used_at = ? WHERE id = ?', ahora, id);
  },
});

/** null = la cuenta ya tiene el máximo de claves vigentes. Comprobar y guardar van sin `await` de por medio. */
export function crearClaveAlojamiento(i: { workspaceId: string; userId: string; name: string; reiniciar: boolean; dias: number }): { key: AlojamientoKeyRow; secret: string } | null {
  const t = Date.now();
  const vigentes = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM alojamiento_keys WHERE workspace_id = ? AND revoked_at IS NULL AND expires_at > ?', i.workspaceId, t)!.n;
  if (vigentes >= MAX_CLAVES_ALOJAMIENTO) return null;
  const s = nuevoSecreto(PREFIJO, i.dias, t);
  const id = newId('lkey');
  negocioRun(
    'INSERT INTO alojamiento_keys (id, workspace_id, name, key_hash, prefix, reiniciar, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    i.workspaceId,
    i.name,
    s.hash,
    s.prefijoVisible,
    i.reiniciar ? 1 : 0,
    i.userId,
    t,
    s.caduca,
  );
  return { key: getClaveAlojamiento(i.workspaceId, id)!, secret: s.secreto };
}

/**
 * Secreto nuevo para la misma clave, con la misma duración: el anterior deja de
 * valer al guardarse. Pasa a ser de quien la renueva.
 */
export function renovarClaveAlojamiento(key: AlojamientoKeyRow, userId: string): { key: AlojamientoKeyRow; secret: string } {
  const t = Date.now();
  const dias = Math.max(1, Math.round((key.expires_at - key.created_at) / 86_400_000));
  const s = nuevoSecreto(PREFIJO, dias, t);
  negocioRun(
    'UPDATE alojamiento_keys SET key_hash = ?, prefix = ?, created_by = ?, created_at = ?, expires_at = ?, last_used_at = NULL WHERE id = ? AND revoked_at IS NULL',
    s.hash,
    s.prefijoVisible,
    userId,
    t,
    s.caduca,
    key.id,
  );
  return { key: getClaveAlojamiento(key.workspace_id, key.id)!, secret: s.secreto };
}

/** Siempre con la cuenta: el identificador de otra no devuelve nada. */
export function getClaveAlojamiento(workspaceId: string, id: string): AlojamientoKeyRow | undefined {
  return negocioGet<AlojamientoKeyRow>('SELECT * FROM alojamiento_keys WHERE id = ? AND workspace_id = ?', id, workspaceId);
}

export function clavesDeCuenta(workspaceId: string): AlojamientoKeyRow[] {
  const corte = Date.now() - VISIBLE_TRAS_FIN_MS;
  return negocioAll<AlojamientoKeyRow>(
    'SELECT * FROM alojamiento_keys WHERE workspace_id = ? AND expires_at > ? AND (revoked_at IS NULL OR revoked_at > ?) ORDER BY created_at DESC LIMIT 100',
    workspaceId,
    corte,
    corte,
  );
}

export function revocarClaveAlojamiento(workspaceId: string, id: string): void {
  negocioRun('UPDATE alojamiento_keys SET revoked_at = ? WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL', Date.now(), id, workspaceId);
}
