/**
 * Índices de las columnas que apuntan a otra tabla. SQLite indexa la clave a la
 * que se apunta, no la columna que apunta: sin índice, borrar una fila de la
 * tabla de destino (una cuenta, un proyecto) recorre entera la que la nombra
 * para aplicar el `ON DELETE`, y buscar por esa columna, también.
 *
 * `test/indices-claves.test.ts` falla si una tabla nueva trae una columna así
 * sin índice. Lo normal es crearlo junto a la tabla; esta lista es para las que
 * nacieron sin él.
 */
import type Database from 'better-sqlite3';

const COLUMNAS: readonly (readonly [tabla: string, columna: string])[] = [
  ['user_projects', 'project_id'],
  ['passkeys', 'user_id'],
  ['api_tokens', 'user_id'],
  ['workspaces', 'plan_id'],
  ['catalog_price_tiers', 'product_id'],
  ['workspace_subscriptions', 'service_id'],
  ['workspace_subscriptions', 'product_id'],
  ['pending_charges', 'product_id'],
  ['workspace_api_keys', 'created_by'],
  ['domain_migrations', 'project_id'],
  ['domain_redirects', 'project_id'],
  ['domain_prepublished', 'service_id'],
  ['domain_prepublished', 'project_id'],
  ['sso_tickets', 'user_id'],
  ['gestion_tickets', 'user_id'],
  ['gestion_sessions', 'user_id'],
  ['gestion_sessions', 'key_id'],
  ['domain_watch', 'service_id'],
  ['whatsapp_conversations', 'workspace_id'],
  ['whatsapp_acciones', 'workspace_id'],
];

/** Idempotente. Va al final de `initDb()`, con todas las tablas ya creadas. */
export function crearIndicesDeClaves(db: Database.Database): void {
  for (const [tabla, columna] of COLUMNAS) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${tabla}_${columna} ON ${tabla}(${columna})`);
  }
}
