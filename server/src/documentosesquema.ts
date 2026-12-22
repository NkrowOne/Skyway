/**
 * Esquema de los documentos y contratos de los clientes (`documentos.ts`). Va
 * aparte porque lo crea `initDb` (`db.ts`), que no puede importar la lógica.
 *
 * Sin clave foránea a `workspaces`, como `aceptaciones_legales`: un contrato se
 * conserva cinco años aunque la cuenta se borre. Las firmas y los hechos solo se
 * añaden: un disparador rechaza cambiarlos.
 */
import type Database from 'better-sqlite3';

/** Minúsculas y sin tildes, para que «garcia» encuentre «García» en la consulta. */
export const sinAcentos = (v: unknown): string =>
  String(v ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

export function crearEsquemaDocumentos(db: Database.Database): void {
  db.function('sin_acentos', { deterministic: true }, (v: unknown) => sinAcentos(v));
  db.exec(`
    CREATE TABLE IF NOT EXISTS documentos (
      id TEXT PRIMARY KEY,
      referencia TEXT NOT NULL UNIQUE,
      -- NULL: documento propio de Nubimio (un contrato con un proveedor).
      workspace_id TEXT,
      -- El nombre al crearlo: la cuenta puede borrarse antes que su contrato.
      cliente TEXT NOT NULL DEFAULT '',
      tipo TEXT NOT NULL,
      titulo TEXT NOT NULL,
      version TEXT NOT NULL DEFAULT '',
      origen TEXT NOT NULL CHECK (origen IN ('plantilla', 'subido')),
      estado TEXT NOT NULL CHECK (estado IN ('borrador', 'pendiente', 'por_revisar', 'firmado', 'rechazado', 'anulado', 'archivado')),
      visible INTEGER NOT NULL DEFAULT 0,
      -- Reclamación abierta: no se borra al pasar su plazo.
      conservar INTEGER NOT NULL DEFAULT 0,
      notas TEXT NOT NULL DEFAULT '',
      creado_por TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      enviado_at INTEGER,
      firmado_at INTEGER,
      -- Autorización retirada o que ha dejado de usarse: desde aquí cuenta su plazo.
      fin_uso_at INTEGER,
      -- Copia del documento firmado y su justificante enviada al cliente (LSSI art. 28).
      copia_pendiente INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_documentos_ws ON documentos(workspace_id, updated_at);
    CREATE INDEX IF NOT EXISTS idx_documentos_estado ON documentos(estado, updated_at);
    CREATE INDEX IF NOT EXISTS idx_documentos_tipo ON documentos(tipo, updated_at);
    CREATE TABLE IF NOT EXISTS documento_ficheros (
      id TEXT PRIMARY KEY,
      documento_id TEXT NOT NULL REFERENCES documentos(id) ON DELETE CASCADE,
      -- original: lo que se enseña para firmar. firmado: el PDF firmado fuera
      -- (certificado o papel). justificante: la prueba de la firma.
      clase TEXT NOT NULL CHECK (clase IN ('original', 'firmado', 'justificante')),
      sha256 TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (documento_id, clase)
    );
    CREATE TABLE IF NOT EXISTS documento_firmas (
      id TEXT PRIMARY KEY,
      documento_id TEXT NOT NULL REFERENCES documentos(id) ON DELETE CASCADE,
      parte TEXT NOT NULL CHECK (parte IN ('cliente', 'nubimio')),
      metodo TEXT NOT NULL CHECK (metodo IN ('codigo', 'sesion', 'certificado', 'papel')),
      nombre TEXT NOT NULL,
      nif TEXT NOT NULL,
      cargo TEXT NOT NULL,
      correo TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      ua TEXT NOT NULL DEFAULT '',
      declaracion TEXT NOT NULL DEFAULT '',
      -- Huella del PDF que se firmó.
      sha256 TEXT NOT NULL,
      codigo_enviado_at INTEGER,
      codigo_validado_at INTEGER,
      user_id TEXT,
      at INTEGER NOT NULL,
      UNIQUE (documento_id, parte)
    );
    CREATE INDEX IF NOT EXISTS idx_documento_firmas_user ON documento_firmas(user_id);
    CREATE TABLE IF NOT EXISTS documento_codigos (
      documento_id TEXT PRIMARY KEY REFERENCES documentos(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      correo TEXT NOT NULL,
      hash TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      intentos INTEGER NOT NULL DEFAULT 0,
      enviado_at INTEGER NOT NULL,
      expira_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_documento_codigos_user ON documento_codigos(user_id);
    CREATE TABLE IF NOT EXISTS documento_eventos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      documento_id TEXT NOT NULL REFERENCES documentos(id) ON DELETE CASCADE,
      tipo TEXT NOT NULL,
      actor TEXT NOT NULL,
      detalle TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      at INTEGER NOT NULL,
      -- Cada hecho lleva la huella del anterior: quitar o cambiar uno se nota.
      huella TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_documento_eventos_doc ON documento_eventos(documento_id, id);
    CREATE TABLE IF NOT EXISTS cuenta_casos (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      caso TEXT NOT NULL,
      PRIMARY KEY (workspace_id, caso)
    );
    -- La firma manuscrita del titular (una sola). La imagen va cifrada con los documentos.
    CREATE TABLE IF NOT EXISTS firma_titular (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      sha256 TEXT NOT NULL,
      -- De quién es: solo su sesión la pone en un documento.
      user_id TEXT NOT NULL,
      -- Donde se firma: «Madrid».
      lugar TEXT NOT NULL,
      creado_por TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    -- Registros que exige el RGPD (registrosproteccion.ts). No se borran.
    CREATE TABLE IF NOT EXISTS registros_proteccion (
      id TEXT PRIMARY KEY,
      clase TEXT NOT NULL CHECK (clase IN ('brecha', 'derecho')),
      fecha TEXT NOT NULL,
      -- brecha: hechos. derecho: qué se pide.
      hechos TEXT NOT NULL,
      -- Solo en una brecha.
      efectos TEXT NOT NULL DEFAULT '',
      -- brecha: medidas. derecho: respuesta.
      medidas TEXT NOT NULL DEFAULT '',
      -- brecha: día del cierre. derecho: día de la respuesta.
      cerrado TEXT,
      creado_por TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_registros_proteccion ON registros_proteccion(clase, fecha);
    CREATE TRIGGER IF NOT EXISTS documento_firmas_fijas BEFORE UPDATE ON documento_firmas
      BEGIN SELECT RAISE(ABORT, 'Una firma no se modifica'); END;
    CREATE TRIGGER IF NOT EXISTS documento_eventos_fijos BEFORE UPDATE ON documento_eventos
      BEGIN SELECT RAISE(ABORT, 'Un hecho registrado no se modifica'); END;
  `);
  // Documentación interna: con quién es el contrato, y su fecha y su vencimiento («2026-12-22»).
  const columnas = new Set((db.pragma('table_info(documentos)') as { name: string }[]).map((c) => c.name));
  if (!columnas.has('tercero')) db.exec("ALTER TABLE documentos ADD COLUMN tercero TEXT NOT NULL DEFAULT ''");
  if (!columnas.has('fecha_documento')) db.exec('ALTER TABLE documentos ADD COLUMN fecha_documento TEXT');
  if (!columnas.has('vence')) db.exec('ALTER TABLE documentos ADD COLUMN vence TEXT');
  if (!columnas.has('vence_avisado')) db.exec('ALTER TABLE documentos ADD COLUMN vence_avisado TEXT');
}
