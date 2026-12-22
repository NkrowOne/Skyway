/**
 * Avisos a la administración cuyo correo aún no ha salido (`avisosporenviar.ts`).
 * Va aparte porque la crea `db.ts`, y ese módulo lo importa.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaAvisosPorEnviar(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS avisos_por_enviar (
      id TEXT PRIMARY KEY,
      workspace_id TEXT,
      correo TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_avisos_por_enviar_cuenta ON avisos_por_enviar(workspace_id);
  `);
}
