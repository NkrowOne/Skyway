/**
 * Claves de los agentes (`ska_`, `agentesauth.ts`): solo su hash, con caducidad
 * obligatoria, el proyecto de webs propias que pueden publicar y el dominio del
 * que cuelgan. Y qué rutas usa todavía un token de administrador (`agentesrelevo.ts`).
 * Va aparte porque lo crea `db.ts`, y esos módulos importan `db.ts`.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaAgentes(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agentes_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      dominio TEXT,
      perfil TEXT NOT NULL DEFAULT 'operacion' CHECK (perfil IN ('operacion','consulta')),
      created_by TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_agentes_keys_proyecto ON agentes_keys(project_id);
    CREATE TABLE IF NOT EXISTS tokens_administrador_uso (
      token TEXT NOT NULL,
      ruta TEXT NOT NULL,
      ultima INTEGER NOT NULL,
      PRIMARY KEY (token, ruta)
    );
  `);
  // Las claves ya emitidas siguen operando exactamente como antes.
  const columnas = db.pragma('table_info(agentes_keys)') as { name: string }[];
  if (!columnas.some((c) => c.name === 'perfil')) {
    db.exec("ALTER TABLE agentes_keys ADD COLUMN perfil TEXT NOT NULL DEFAULT 'operacion' CHECK (perfil IN ('operacion','consulta'))");
  }
}
