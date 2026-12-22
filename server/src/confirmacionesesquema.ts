/**
 * Esquema de `confirmaciones.ts`. Va aparte porque lo crea `initDb` (`db.ts`),
 * que no puede importar la lógica.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaConfirmaciones(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS aceptaciones_por_confirmar (
      quote_id TEXT PRIMARY KEY REFERENCES quotes(id) ON DELETE CASCADE,
      -- La factura del pago al aceptar sigue sin emitir.
      emitir INTEGER NOT NULL,
      -- Factura ya emitida que falta enviar al cliente.
      factura_id TEXT,
      -- Propietario creado al aceptar que todavía no sabe cómo acceder.
      propietario_id TEXT,
      -- Lo que hay que contar a la administración, en JSON.
      avisos TEXT NOT NULL,
      admin_avisado INTEGER NOT NULL DEFAULT 0,
      intentos INTEGER NOT NULL DEFAULT 1,
      proximo_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_aceptaciones_por_confirmar ON aceptaciones_por_confirmar(proximo_at);
  `);
}
