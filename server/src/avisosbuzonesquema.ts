/**
 * Esquema de los avisos de buzón casi lleno (`avisosbuzon.ts`). Va aparte
 * porque lo crea `initDb` (`db.ts`), que no puede importar la lógica.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaAvisosBuzon(db: Database.Database): void {
  db.exec(`
    -- El último nivel avisado de cada buzón. Solo su identificador en Mailway:
    -- la dirección no se guarda.
    CREATE TABLE IF NOT EXISTS avisos_buzon (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      mailbox_id TEXT NOT NULL,
      nivel INTEGER NOT NULL CHECK (nivel IN (80, 95)),
      enviado_en INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, mailbox_id)
    );
  `);
}
