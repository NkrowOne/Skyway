/**
 * Esquema de las recomendaciones entre clientes (`recomendaciones.ts`). Va
 * aparte porque lo crea `initDb` (`db.ts`), que no puede importar la lógica.
 *
 * Si un descuento está utilizado no se guarda aquí: sale de la factura o del
 * presupuesto que lleva su línea (`recomendacionId`), como las cuotas anuales.
 * Una segunda marca podría contradecirlos.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaRecomendaciones(db: Database.Database): void {
  db.exec(`
    -- Código aleatorio de cada cuenta para su enlace. Nunca es el código de
    -- cliente (NB-XXXX), que la identifica por WhatsApp.
    CREATE TABLE IF NOT EXISTS recomendaciones_codigos (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      codigo TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      -- Visitas al enlace de invitación: solo el recuento.
      visitas INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS recomendaciones (
      id TEXT PRIMARY KEY,
      -- Quien recomienda.
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      -- Presupuesto del negocio recomendado. Se vacía si ese cliente pide que se
      -- supriman sus datos y el premio ya estaba concedido.
      quote_id TEXT UNIQUE REFERENCES quotes(id) ON DELETE SET NULL,
      estado TEXT NOT NULL DEFAULT 'indicada' CHECK (estado IN ('indicada', 'concedida', 'descartada', 'anulada')),
      motivo TEXT,
      -- Versión de las condiciones vigente al indicar el código.
      condiciones TEXT NOT NULL,
      -- Importe del descuento, sin IVA, vigente al indicar el código.
      descuento_cents INTEGER NOT NULL,
      -- Importe por producto vigente al indicar el código (JSON); null en las anteriores.
      premios TEXT,
      -- Descuento de bienvenida del invitado vigente al indicar el código.
      invitado_cents INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      concedida_at INTEGER,
      cerrada_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_recomendaciones_ws ON recomendaciones(workspace_id, estado);
    CREATE INDEX IF NOT EXISTS idx_recomendaciones_estado ON recomendaciones(estado, created_at);
  `);
  // Las tablas de antes de «Invita y ahorra».
  for (const [tabla, columna, tipo] of [
    ['recomendaciones_codigos', 'visitas', 'INTEGER NOT NULL DEFAULT 0'],
    ['recomendaciones', 'premios', 'TEXT'],
    ['recomendaciones', 'invitado_cents', 'INTEGER NOT NULL DEFAULT 0'],
  ] as const) {
    const columnas = db.prepare(`PRAGMA table_info(${tabla})`).all() as { name: string }[];
    if (!columnas.some((c) => c.name === columna)) db.exec(`ALTER TABLE ${tabla} ADD COLUMN ${columna} ${tipo}`);
  }
}
