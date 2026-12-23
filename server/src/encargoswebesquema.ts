/**
 * Esquema de los encargos web (`encargosweb.ts`). Va fuera de `db.ts`, que ya
 * es demasiado grande para crecer; `initDb` lo llama con la base abierta.
 *
 * - `encargos_web`: la producción de UN presupuesto. Guarda solo lo que no está
 *   en otro sitio (etapa, reserva, versión en revisión, bloqueo). El cliente,
 *   el precio y el cobro se leen de `quotes`, y la fila se va con él: no
 *   necesita un plazo de conservación propio.
 * - `encargos_web_eventos`: su historial, con la etapa en la que quedó. Se borra
 *   a los 12 meses si el encargo está cerrado (`plazos.ts`).
 * - `encargos_web_controles`: cada resultado de cada control sobre un commit.
 *   No se sobrescribe: manda el último de ese commit.
 * - `encargos_web_keys`: claves `ske_` de los agentes, solo su hash, con sus
 *   permisos y caducidad obligatoria.
 *
 * Los minutos van en su propia tabla (`minutostrabajo.ts`), que comparten con
 * los cambios y el soporte.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaEncargosWeb(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS encargos_web (
      id TEXT PRIMARY KEY,
      quote_id TEXT NOT NULL UNIQUE REFERENCES quotes(id) ON DELETE CASCADE,
      titulo TEXT NOT NULL,
      tipo TEXT NOT NULL CHECK (tipo IN ('web', 'reservas', 'asistente', 'listado', 'aplicacion')),
      rasgos TEXT NOT NULL DEFAULT '[]',
      etapa TEXT NOT NULL DEFAULT 'ficha'
        CHECK (etapa IN ('ficha', 'construccion', 'revision', 'cliente', 'publicacion', 'entregado', 'cancelado')),
      bloqueo TEXT,
      fallos INTEGER NOT NULL DEFAULT 0,
      devoluciones INTEGER NOT NULL DEFAULT 0,
      equipo TEXT,
      reserva_hash TEXT,
      reserva_hasta INTEGER,
      repositorio TEXT,
      commit_sha TEXT,
      url_prueba TEXT,
      conformidad_commit TEXT,
      conformidad_at INTEGER,
      conformidad_por TEXT,
      aprobacion_commit TEXT,
      aprobacion_at INTEGER,
      aprobacion_por TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      entregado_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_encargos_web_etapa ON encargos_web(etapa, created_at);
    CREATE TABLE IF NOT EXISTS encargos_web_eventos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      encargo_id TEXT NOT NULL REFERENCES encargos_web(id) ON DELETE CASCADE,
      tipo TEXT NOT NULL,
      etapa TEXT NOT NULL,
      actor TEXT NOT NULL,
      detalle TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_encargos_web_eventos ON encargos_web_eventos(encargo_id, id);
    CREATE INDEX IF NOT EXISTS idx_encargos_web_eventos_fecha ON encargos_web_eventos(created_at);
    CREATE TABLE IF NOT EXISTS encargos_web_controles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      encargo_id TEXT NOT NULL REFERENCES encargos_web(id) ON DELETE CASCADE,
      control TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      superado INTEGER NOT NULL,
      nota TEXT,
      actor TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_encargos_web_controles ON encargos_web_controles(encargo_id, commit_sha, control);
    CREATE TABLE IF NOT EXISTS encargos_web_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      permisos TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    );
  `);
}
