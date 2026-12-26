/**
 * Dominios que un cliente está trayendo a Nubimio (`trasladoentrada.ts`). El
 * código de traslado nunca se guarda: va del formulario al registrador. Va aparte
 * porque lo crea `db.ts`, y el módulo que lo usa importa `db.ts`.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaTraslados(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS traslados_entrada (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      dominio TEXT NOT NULL,
      -- presupuesto: espera a que se acepte y se pague; en_curso: pedido al registrador.
      estado TEXT NOT NULL CHECK (estado IN ('presupuesto', 'en_curso', 'hecho', 'fallido')),
      quote_id TEXT,
      -- 1: el registrador ha aceptado la petición. Sin eso nunca se añade a la cuenta sin una persona.
      confirmado INTEGER NOT NULL DEFAULT 0,
      -- El identificador que dio el registrador al pedirlo: si llega otro, no es este traslado.
      referencia TEXT,
      -- La cuota anual que vio y aceptó el cliente.
      cuota_cents INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
      -- Y las del código de traslado, que pone db.ts: codigo_estado, codigo_at, registrador_estado, avisado, aviso_intento_at, aceptado_at y caduca_ms.
    );
    CREATE INDEX IF NOT EXISTS idx_traslados_entrada_ws ON traslados_entrada(workspace_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_traslados_en_curso ON traslados_entrada(dominio) WHERE estado = 'en_curso';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_traslados_cuenta ON traslados_entrada(workspace_id, dominio) WHERE estado IN ('presupuesto', 'en_curso');

    -- Los que el cliente ha empezado a preparar en la guía y todavía no ha solicitado, para continuar otro día. Sin el código.
    CREATE TABLE IF NOT EXISTS traslados_preparados (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      dominio TEXT NOT NULL,
      -- La empresa en la que está contratado: la que se ha detectado o la que ha elegido el cliente.
      empresa TEXT,
      elegida INTEGER NOT NULL DEFAULT 0,
      -- Lo que dice el registro (JSON de DatosDominio).
      datos TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, dominio)
    );
  `);
}
