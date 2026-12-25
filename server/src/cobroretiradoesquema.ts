/**
 * `cobros_retirados`: el cobro que tenía una factura cuando el banco devolvió el
 * dinero al cliente (reclamación de tarjeta perdida o transferencia devuelta). La
 * factura vuelve a estar pendiente y pierde su fecha y su forma de cobro: aquí
 * quedan, con lo que se hizo con sus rectificativas y su vencimiento anterior.
 * Solo se añade. Lo usa `cobroretirado.ts`.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaCobrosRetirados(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cobros_retirados (
      id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      motivo TEXT NOT NULL CHECK (motivo IN ('reclamacion', 'transferencia_devuelta')),
      importe_cents INTEGER NOT NULL,
      cobrado_at INTEGER NOT NULL,
      payment_method TEXT,
      stripe_session_id TEXT,
      rectificativas TEXT NOT NULL DEFAULT '[]',
      vencimiento_anterior INTEGER,
      retirado_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cobros_retirados_factura ON cobros_retirados(invoice_id);
    CREATE INDEX IF NOT EXISTS idx_cobros_retirados_sesion ON cobros_retirados(stripe_session_id);
  `);
}
