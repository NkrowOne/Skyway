/**
 * Clave de encargos (`ske_`): la credencial con la que los agentes registran la
 * producción de una web a medida. Existe para que esas sesiones no lleven un
 * token de administrador, que gobierna Docker. El modelo común está en
 * `clavecerrada.ts`; lo propio de esta:
 *
 * - No llega a datos del cliente, precios ni facturas, no aprueba una
 *   publicación, no crea ni cancela encargos y no retira un bloqueo.
 * - Lleva sus permisos: `construir` y los controles que puede anotar. Así quien
 *   construye y quien revisa pueden usar claves distintas.
 * - Crearla y revocarla exige la sesión del navegador de un administrador.
 *
 * Este módulo no importa `auth.ts` (que lo usa en `currentUser`).
 */
import { claveCerrada, ClaveGuardada, nuevoSecreto } from './clavecerrada';
import { negocioAll, negocioGet, negocioRun } from './db';
import { id as newId, safeParse } from './util';

const PREFIJO = 'ske_';

export const PERMISOS_ENCARGOS = ['construir', 'pruebas', 'diseno', 'calidad', 'ciberseguridad', 'legal', 'publicada'] as const;
export type PermisoEncargos = (typeof PERMISOS_ENCARGOS)[number];

export const ENCARGOS_DIAS_DEFECTO = 90;
export const ENCARGOS_DIAS_MAX = 365;

/**
 * Lo único que abre una clave `ske_`. Antes de añadir una línea, lee su
 * manejador: `test/encargosweb.test.ts` comprueba la lista y una muestra de lo
 * que debe seguir cerrado.
 */
export const RUTAS_ENCARGOS: ReadonlySet<string> = new Set([
  'GET /api/encargos-web',
  'GET /api/encargos-web/:id',
  'PATCH /api/encargos-web/:id',
  'POST /api/encargos-web/:id/reserva',
  'DELETE /api/encargos-web/:id/reserva',
  'POST /api/encargos-web/:id/etapa',
  'POST /api/encargos-web/:id/controles',
  'POST /api/encargos-web/:id/minutos',
  'POST /api/encargos-web/:id/bloqueo',
]);

export interface EncargosKeyRow extends ClaveGuardada {
  key_hash: string;
  prefix: string;
  permisos: string;
  created_at: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** La clave de encargos comprobada en `app.ts`; sin definir si la petición no trae una. */
    encargos?: EncargosKeyRow;
  }
}

export const claveEncargos = claveCerrada<EncargosKeyRow>({
  prefijo: PREFIJO,
  codigo: 'encargos',
  nombre: 'de encargos',
  rutas: RUTAS_ENCARGOS,
  porMinuto: 600,
  buscar: (hash, ahora) =>
    negocioGet<EncargosKeyRow>('SELECT * FROM encargos_web_keys WHERE key_hash = ? AND revoked_at IS NULL AND expires_at > ?', hash, ahora),
  tocar: (id, ahora) => {
    negocioRun('UPDATE encargos_web_keys SET last_used_at = ? WHERE id = ?', ahora, id);
  },
});

export function permisosDe(key: EncargosKeyRow): PermisoEncargos[] {
  return safeParse<PermisoEncargos[]>(key.permisos, []);
}

export function crearClaveEncargos(input: { name: string; permisos: PermisoEncargos[]; dias: number }): { key: EncargosKeyRow; secret: string } {
  const t = Date.now();
  const s = nuevoSecreto(PREFIJO, input.dias, t);
  const id = newId('ekey');
  negocioRun(
    'INSERT INTO encargos_web_keys (id, name, key_hash, prefix, permisos, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id,
    input.name,
    s.hash,
    s.prefijoVisible,
    JSON.stringify([...new Set(input.permisos)]),
    t,
    s.caduca,
  );
  return { key: getClaveEncargos(id)!, secret: s.secreto };
}

export function getClaveEncargos(id: string): EncargosKeyRow | undefined {
  return negocioGet<EncargosKeyRow>('SELECT * FROM encargos_web_keys WHERE id = ?', id);
}

export function listarClavesEncargos(): EncargosKeyRow[] {
  return negocioAll<EncargosKeyRow>('SELECT * FROM encargos_web_keys ORDER BY created_at DESC LIMIT 100');
}

export function revocarClaveEncargos(id: string): void {
  negocioRun('UPDATE encargos_web_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', Date.now(), id);
}
