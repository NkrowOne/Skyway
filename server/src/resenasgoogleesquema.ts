/**
 * Tablas de las reseñas de Google de las webs (`resenasgoogle.ts`). Las
 * condiciones de Google solo permiten conservar el identificador de la ficha:
 * aquí no se añade nunca el nombre, la nota ni las reseñas.
 */
import type Database from 'better-sqlite3';

/** Idempotente. La llama `initDb()`. */
export function crearTablasDeResenas(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS resenas_google (
      service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
      place_id TEXT NOT NULL,
      elegida_at INTEGER NOT NULL
    ) WITHOUT ROWID;
    -- La clave de Google Maps de cada web, limitada a su dominio. Cifrada (cifrarSecreto).
    CREATE TABLE IF NOT EXISTS resenas_google_claves (
      service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
      clave_enc TEXT NOT NULL
    ) WITHOUT ROWID;
    -- Usos del recuadro de Google de cada día, entre todas las webs.
    CREATE TABLE IF NOT EXISTS resenas_google_usos (
      dia TEXT PRIMARY KEY,
      usos INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
  `);
}
