/**
 * Tablas de las visitas de las webs (`visitas.ts`): solo totales por servicio y
 * día. Sin IP, sin navegador y sin ningún identificador de quien visita.
 */
import type Database from 'better-sqlite3';

/** Idempotente. La llama `initDb()`. */
export function crearTablasDeVisitas(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS visitas_dia (
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      dia TEXT NOT NULL,
      visitas INTEGER NOT NULL DEFAULT 0,
      paginas INTEGER NOT NULL DEFAULT 0,
      movil INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (service_id, dia)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_visitas_dia_dia ON visitas_dia(dia);
    -- Páginas vistas de cada ruta y visitas de cada procedencia. '' = «otras».
    CREATE TABLE IF NOT EXISTS visitas_detalle (
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      dia TEXT NOT NULL,
      tipo TEXT NOT NULL CHECK (tipo IN ('pagina', 'origen')),
      clave TEXT NOT NULL,
      n INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (service_id, dia, tipo, clave)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_visitas_detalle_dia ON visitas_detalle(dia);
  `);
}
