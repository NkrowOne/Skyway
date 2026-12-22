/**
 * Formularios del panel de Nubimio ya enviados (`enviosgestion.ts`): dos hashes,
 * el estado y la hora. Va aparte porque lo crea `db.ts`, y ese módulo lo importa.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaEnviosGestion(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gestion_envios (
      clave TEXT PRIMARY KEY,
      cuerpo TEXT NOT NULL,
      estado TEXT NOT NULL CHECK (estado IN ('en_curso', 'hecho', 'dudoso')),
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_gestion_envios_at ON gestion_envios(at);
  `);
}
