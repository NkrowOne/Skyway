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
      -- Y via: 'cloudflare' en un .com que se traslada automáticamente después de pagarlo. NULL en los demás.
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

    -- El DNS de un .com antes de trasladarlo: Cloudflare solo admite uno cuya zona ya está activa. Hasta que termina.
    CREATE TABLE IF NOT EXISTS traslados_dns (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      dominio TEXT NOT NULL,
      -- La zona es de un alta de la misma cuenta: la cuida el alta, no el traslado.
      alta_id TEXT,
      -- Se ha empezado a crear y no se sabe si llegó a existir (corte de red).
      zona_pedida INTEGER NOT NULL DEFAULT 0,
      zona_id TEXT,
      -- JSON: los dos servidores que tiene que poner el cliente, los registros copiados y cuándo.
      servidores TEXT,
      -- El dominio ya usa los servidores DNS de Nubimio.
      activa_at INTEGER,
      -- activo: publicado en el registro. quitando: retirado, y todavía en la memoria de los demás servidores.
      dnssec TEXT,
      -- Desde cuándo no consta en el registro: los demás servidores DNS lo recuerdan hasta un día.
      dnssec_fuera_at INTEGER,
      -- Por qué no se puede preparar automáticamente (solo para la administración): lo hace una persona.
      motivo TEXT,
      -- El último aviso que se le ha enviado: listo, plazo.
      avisado TEXT,
      avisado_at INTEGER,
      created_at INTEGER NOT NULL,
      -- La última vez que lo miró el cliente.
      updated_at INTEGER NOT NULL,
      UNIQUE (workspace_id, dominio)
    );
  `);
}
