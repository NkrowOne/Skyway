/**
 * Esquema de las fotografías y los textos que sube el cliente para su web
 * (`contenidos.ts`). Va aparte porque lo crea `initDb` (`db.ts`), que no puede
 * importar la lógica.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaContenidos(db: Database.Database): void {
  db.exec(`
    -- Los ficheros van cifrados en DATA_DIR/contenidos. Sin clave foránea: si el
    -- alta desaparece, la limpieza diaria todavía sabe qué ficheros borrar.
    CREATE TABLE IF NOT EXISTS alta_contenidos (
      id TEXT PRIMARY KEY,
      alta_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      nombre TEXT NOT NULL,
      tipo TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_alta_contenidos_alta ON alta_contenidos(alta_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_alta_contenidos_ws ON alta_contenidos(workspace_id, created_at);
    -- La casilla de cada envío: es la prueba, dura el contrato y 5 años más (plazos.ts). No se edita.
    CREATE TABLE IF NOT EXISTS declaraciones_contenidos (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      alta_id TEXT NOT NULL,
      version TEXT NOT NULL,
      texto TEXT NOT NULL,
      ficheros INTEGER NOT NULL,
      ip TEXT NOT NULL DEFAULT '',
      ua TEXT NOT NULL DEFAULT '',
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_declaraciones_contenidos_ws ON declaraciones_contenidos(workspace_id, at);
    -- Logotipo y fotografías de una solicitud de presupuesto, cifrados en
    -- DATA_DIR/solicitudes (imagenessolicitud.ts). Sin clave foránea, por lo mismo.
    CREATE TABLE IF NOT EXISTS solicitud_imagenes (
      id TEXT PRIMARY KEY,
      solicitud_id TEXT NOT NULL,
      tipo TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_solicitud_imagenes ON solicitud_imagenes(solicitud_id, created_at);
    CREATE TRIGGER IF NOT EXISTS declaraciones_contenidos_fijas BEFORE UPDATE ON declaraciones_contenidos
      BEGIN SELECT RAISE(ABORT, 'una declaración no se modifica'); END;
  `);
}
