/**
 * Esquema de los buzones contratados (`buzonescontratados.ts`). Va aparte
 * porque lo crea `initDb` (`db.ts`), que no puede importar la lógica.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaBuzonesContratados(db: Database.Database): void {
  db.exec(`
    -- Lo último que se ha llevado a Mailway de cada cuenta y lo que respondió.
    -- Sin fila, a la cuenta nunca se le ha puesto un límite por lo contratado.
    CREATE TABLE IF NOT EXISTS buzones_cuenta (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      contratados INTEGER NOT NULL,
      creados INTEGER,
      -- Buzones que admite su plan de correo; null = no se ha podido consultar.
      plan_max INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_products_extra_mailbox ON catalog_products(extra_mailbox_product_id);
  `);
}
