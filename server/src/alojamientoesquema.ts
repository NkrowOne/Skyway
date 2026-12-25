/**
 * Claves de alojamiento (`skl_`, `alojamientoauth.ts`): solo su hash, con la
 * cuenta a la que pertenecen y caducidad obligatoria. Se van con la persona que
 * las creó y con la cuenta. Va aparte porque lo crea `db.ts`, y el módulo que
 * las usa importa `db.ts`.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaAlojamiento(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS alojamiento_keys (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      reiniciar INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_alojamiento_keys_cuenta ON alojamiento_keys(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_alojamiento_keys_persona ON alojamiento_keys(created_by);
  `);
}
