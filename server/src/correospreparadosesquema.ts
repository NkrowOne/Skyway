/**
 * Esquema de los correos preparados (`correospreparados.ts`). Va aparte porque
 * lo crea `initDb` (`db.ts`), que no puede importar la lógica.
 *
 * El texto y el PDF no están aquí: van cifrados en `DATA_DIR/correos`.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaCorreosPreparados(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS correos_preparados (
      id TEXT PRIMARY KEY,
      -- «enviando» que no avanza: Skyway se paró durante el envío. No se repite.
      estado TEXT NOT NULL CHECK (estado IN ('borrador', 'enviando', 'enviado', 'fallido', 'descartado')),
      destinatario TEXT NOT NULL,
      -- SHA-256 de remitente, destinatario, contenido y PDF: lo que se aprueba y lo que se envía.
      huella TEXT NOT NULL,
      contenido_sha256 TEXT NOT NULL,
      pdf_nombre TEXT NOT NULL DEFAULT '',
      pdf_sha256 TEXT,
      pdf_bytes INTEGER,
      creado_por TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      enviado_por TEXT,
      enviado_at INTEGER,
      error TEXT,
      message_id TEXT,
      -- Cuándo se borraron el texto y el PDF (plazos.ts).
      vaciado_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_correos_preparados_creado ON correos_preparados(created_at);
    -- El mismo correo a la misma persona no puede estar dos veces en marcha.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_correos_preparados_huella ON correos_preparados(huella)
      WHERE estado IN ('borrador', 'enviando', 'enviado');
  `);
}
