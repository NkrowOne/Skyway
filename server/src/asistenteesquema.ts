/**
 * Esquema del recuento de conversaciones del asistente con IA (`asistente.ts`).
 * Va aparte porque lo crea `initDb` (`db.ts`), que no puede importar la lógica.
 *
 * Sin claves foráneas a proyectos ni cuentas: el recuento de cada día justifica
 * una factura y se conserva seis años aunque la web o la cuenta se eliminen. Por
 * eso ninguna tabla lleva texto, IP ni nada que identifique a un visitante.
 */
import type Database from 'better-sqlite3';

export function crearEsquemaAsistente(db: Database.Database): void {
  db.exec(`
    -- Un asistente por proyecto y cuenta: si el proyecto cambia de cuenta, empieza otro recuento.
    CREATE TABLE IF NOT EXISTS asistentes (
      project_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      -- El nombre de la web al activarlo, para poder nombrarla si se elimina.
      nombre TEXT NOT NULL,
      activo INTEGER NOT NULL DEFAULT 1,
      incluidas INTEGER NOT NULL,
      precio_cents INTEGER NOT NULL,
      tope INTEGER NOT NULL,
      activado_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, workspace_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_asistentes_ws ON asistentes(workspace_id);

    -- Cada máximo elegido: quién, cuándo, el anterior y el nuevo. El primero no tiene anterior.
    CREATE TABLE IF NOT EXISTS asistente_topes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      anterior INTEGER,
      nuevo INTEGER NOT NULL,
      origen TEXT NOT NULL CHECK (origen IN ('cliente', 'administracion')),
      user_id TEXT,
      at INTEGER NOT NULL,
      -- Conversaciones del mes en ese momento: decide qué aviso tocaba antes de cobrar.
      contadas INTEGER NOT NULL DEFAULT 0,
      -- Lo máximo que podía costar al mes el máximo elegido, sin IVA: lo que se enseña junto a la opción.
      max_cents INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_asistente_topes ON asistente_topes(project_id, workspace_id, at);

    -- Conversaciones de los últimos 30 días, con identificadores al azar.
    CREATE TABLE IF NOT EXISTS asistente_conversaciones (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      ultimo_at INTEGER NOT NULL,
      -- El mensaje que espera respuesta: cada uno se cuenta una vez aunque el aviso llegue repetido.
      pendiente TEXT,
      respuestas INTEGER NOT NULL DEFAULT 0,
      -- 0, sin contar; 1, contada; 2, larga.
      unidades INTEGER NOT NULL DEFAULT 0 CHECK (unidades BETWEEN 0 AND 2),
      prueba INTEGER NOT NULL DEFAULT 0,
      -- Por qué no se cuenta, mientras no se cuente.
      motivo TEXT CHECK (motivo IN ('prueba', 'error', 'abuso', 'tope')),
      -- Ya está en el recuento del día, contada o no.
      anotada INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_asistente_conv_ultimo ON asistente_conversaciones(ultimo_at);
    CREATE INDEX IF NOT EXISTS idx_asistente_conv_sin_anotar ON asistente_conversaciones(ultimo_at) WHERE anotada = 0;

    -- El recuento de cada día natural (hora de Madrid): lo que justifica la factura.
    CREATE TABLE IF NOT EXISTS asistente_dias (
      project_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      dia TEXT NOT NULL CHECK (dia GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      contadas INTEGER NOT NULL DEFAULT 0,
      -- De las contadas, cuántas conversaciones largas valen por dos.
      dobles INTEGER NOT NULL DEFAULT 0,
      sin_respuesta INTEGER NOT NULL DEFAULT 0,
      errores INTEGER NOT NULL DEFAULT 0,
      pruebas INTEGER NOT NULL DEFAULT 0,
      abusos INTEGER NOT NULL DEFAULT 0,
      sobre_tope INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (project_id, workspace_id, dia)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_asistente_dias_dia ON asistente_dias(dia);

    -- Avisos al cliente. Por umbral: un máximo nuevo necesita su propio aviso.
    CREATE TABLE IF NOT EXISTS asistente_avisos (
      project_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      mes TEXT NOT NULL,
      clase TEXT NOT NULL CHECK (clase IN ('incluidas80', 'incluidas100', 'tope80')),
      umbral INTEGER NOT NULL,
      intento_en INTEGER NOT NULL,
      enviado_en INTEGER,
      PRIMARY KEY (project_id, workspace_id, mes, clase, umbral)
    ) WITHOUT ROWID;

    -- Cierre de cada mes: lo contado y lo que se cobra. Una fila por mes, así que no se cobra dos veces.
    CREATE TABLE IF NOT EXISTS asistente_meses (
      project_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      mes TEXT NOT NULL,
      contadas INTEGER NOT NULL,
      incluidas INTEGER NOT NULL,
      tope INTEGER NOT NULL,
      precio_cents INTEGER NOT NULL,
      adicionales INTEGER NOT NULL,
      cobradas INTEGER NOT NULL,
      motivo_sin_cobro TEXT CHECK (motivo_sin_cobro IN ('apagado', 'sin_aviso', 'sin_cuenta')),
      charge_id TEXT,
      cerrado_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, workspace_id, mes)
    ) WITHOUT ROWID;
  `);
}
