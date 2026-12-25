/**
 * Esquema de lo que espera el «sí» de una persona (`aprobaciones.ts`). Va aparte
 * porque lo crea `initDb` (`db.ts`), que no puede importar la lógica.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaAprobaciones(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS aprobaciones (
      id TEXT PRIMARY KEY,
      accion TEXT NOT NULL,
      -- Lo que envió quien la preparó, ya validado. No se edita: para cambiarlo se prepara otra.
      datos TEXT NOT NULL,
      titulo TEXT NOT NULL,
      -- SHA-256 de lo que lee la persona y de la petición que se ejecuta.
      huella TEXT NOT NULL,
      nota TEXT NOT NULL DEFAULT '',
      -- «ejecutando» que no avanza: Skyway se paró a mitad. No se repite.
      estado TEXT NOT NULL CHECK (estado IN ('pendiente', 'ejecutando', 'hecha', 'fallida', 'rechazada', 'retirada', 'caducada')),
      creada_por TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      caduca_at INTEGER NOT NULL,
      decidida_por TEXT,
      decidida_at INTEGER,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_aprobaciones_creada ON aprobaciones(created_at);
    -- La misma acción no puede esperar dos veces.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_aprobaciones_huella ON aprobaciones(huella) WHERE estado IN ('pendiente', 'ejecutando');
  `);
}
