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

const TABLA_FIRMAS = `CREATE TABLE IF NOT EXISTS documento_firmas (
    id TEXT PRIMARY KEY,
    documento_id TEXT NOT NULL REFERENCES documentos(id) ON DELETE CASCADE,
    parte TEXT NOT NULL CHECK (parte IN ('cliente', 'nubimio')),
    metodo TEXT NOT NULL CHECK (metodo IN ('codigo', 'sesion', 'certificado', 'papel', 'autorizacion', 'aceptacion')),
    nombre TEXT NOT NULL,
    nif TEXT NOT NULL,
    cargo TEXT NOT NULL,
    correo TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    ua TEXT NOT NULL DEFAULT '',
    declaracion TEXT NOT NULL DEFAULT '',
    -- Huella del PDF que se firmó. En una aceptación en línea, la del texto aceptado.
    sha256 TEXT NOT NULL,
    codigo_enviado_at INTEGER,
    codigo_validado_at INTEGER,
    user_id TEXT,
    at INTEGER NOT NULL,
    -- La autorización (firma_autorizaciones) o la aceptación (aceptaciones_legales) en que se apoya.
    prueba_id TEXT,
    -- Firma por el enlace del aviso: cuándo se envió ese aviso (a la dirección de correo). NULL, con la sesión iniciada.
    enlace_at INTEGER,
    -- Código por SMS: a qué móvil y desde cuándo está verificado. Vacío, el código fue por correo.
    movil TEXT NOT NULL DEFAULT '',
    movil_verificado_at INTEGER,
    UNIQUE (documento_id, parte)
  );`;

/** Las bases anteriores a la firma automática no admiten sus dos métodos: SQLite no cambia un CHECK, así que se rehace la tabla. */
function ampliarFirmas(db: Database.Database): void {
  const actual = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'documento_firmas'").pluck().get() as string | undefined;
  if (!actual || actual.includes("'autorizacion'")) return;
  db.transaction(() => {
    const columnas = (db.pragma('table_info(documento_firmas)') as { name: string }[]).map((c) => c.name).join(', ');
    // Los índices y el disparador se van con la tabla: se crean de nuevo después.
    db.exec(`ALTER TABLE documento_firmas RENAME TO documento_firmas_anterior;
      ${TABLA_FIRMAS}
      INSERT INTO documento_firmas (${columnas}) SELECT ${columnas} FROM documento_firmas_anterior;
      DROP TABLE documento_firmas_anterior;`);
  })();
}

export function crearEsquemaDocumentos(db: Database.Database): void {
  db.function('sin_acentos', { deterministic: true }, (v: unknown) => sinAcentos(v));
  ampliarFirmas(db);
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
    ${TABLA_FIRMAS}
    CREATE INDEX IF NOT EXISTS idx_documento_firmas_user ON documento_firmas(user_id);
    CREATE INDEX IF NOT EXISTS idx_documento_firmas_prueba ON documento_firmas(prueba_id);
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
    -- El enlace del aviso «Documento para firmar»: uno por documento, para su firmante. Solo su huella.
    CREATE TABLE IF NOT EXISTS documento_enlaces (
      documento_id TEXT PRIMARY KEY REFERENCES documentos(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      correo TEXT NOT NULL,
      huella TEXT NOT NULL UNIQUE,
      creado_at INTEGER NOT NULL,
      expira_at INTEGER NOT NULL,
      -- Tope por enlace: códigos pedidos y códigos erróneos desde él.
      codigos INTEGER NOT NULL DEFAULT 0,
      errores INTEGER NOT NULL DEFAULT 0
    );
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
    -- Firma automática (firmaautomatica.ts): lo que autorizó el titular. Es la prueba de cada
    -- firma añadida con ella; solo se anota su retirada, una vez.
    CREATE TABLE IF NOT EXISTS firma_autorizaciones (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      persona TEXT NOT NULL,
      texto TEXT NOT NULL,
      huella_texto TEXT NOT NULL,
      -- JSON: tipo, versión y huella de cada plantilla.
      plantillas TEXT NOT NULL,
      -- La imagen y los datos de quien firma: si cambian, deja de valer.
      firma_sha256 TEXT NOT NULL,
      firmante TEXT NOT NULL,
      ip TEXT NOT NULL,
      ua TEXT NOT NULL,
      at INTEGER NOT NULL,
      retirada_at INTEGER,
      retirada_por TEXT
    );
    -- Aceptaciones que no admiten la firma automática: su contrato lo prepara una persona.
    CREATE TABLE IF NOT EXISTS contratos_a_mano (
      aceptacion_id TEXT PRIMARY KEY REFERENCES aceptaciones_legales(id) ON DELETE CASCADE,
      motivo TEXT NOT NULL,
      at INTEGER NOT NULL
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
    CREATE TRIGGER IF NOT EXISTS firma_autorizaciones_fijas BEFORE UPDATE ON firma_autorizaciones
      WHEN OLD.retirada_at IS NOT NULL OR NEW.retirada_at IS NULL
        OR (NEW.id, NEW.user_id, NEW.persona, NEW.texto, NEW.huella_texto, NEW.plantillas, NEW.firma_sha256, NEW.firmante, NEW.ip, NEW.ua, NEW.at)
          IS NOT (OLD.id, OLD.user_id, OLD.persona, OLD.texto, OLD.huella_texto, OLD.plantillas, OLD.firma_sha256, OLD.firmante, OLD.ip, OLD.ua, OLD.at)
      BEGIN SELECT RAISE(ABORT, 'Una autorización no se modifica'); END;
    CREATE TRIGGER IF NOT EXISTS documento_eventos_fijos BEFORE UPDATE ON documento_eventos
      BEGIN SELECT RAISE(ABORT, 'Un hecho registrado no se modifica'); END;
  `);
  // Documentación interna: con quién es el contrato, y su fecha y su vencimiento («2026-12-22»).
  const columnas = new Set((db.pragma('table_info(documentos)') as { name: string }[]).map((c) => c.name));
  if (!columnas.has('tercero')) db.exec("ALTER TABLE documentos ADD COLUMN tercero TEXT NOT NULL DEFAULT ''");
  if (!columnas.has('fecha_documento')) db.exec('ALTER TABLE documentos ADD COLUMN fecha_documento TEXT');
  if (!columnas.has('vence')) db.exec('ALTER TABLE documentos ADD COLUMN vence TEXT');
  if (!columnas.has('vence_avisado')) db.exec('ALTER TABLE documentos ADD COLUMN vence_avisado TEXT');
  // Lo que se escribirá al enviar un borrador: el motivo de los subencargados y el mensaje para el cliente.
  if (!columnas.has('envio_motivo')) db.exec("ALTER TABLE documentos ADD COLUMN envio_motivo TEXT NOT NULL DEFAULT ''");
  if (!columnas.has('envio_mensaje')) db.exec("ALTER TABLE documentos ADD COLUMN envio_mensaje TEXT NOT NULL DEFAULT ''");
  const deFirmas = new Set((db.pragma('table_info(documento_firmas)') as { name: string }[]).map((c) => c.name));
  if (!deFirmas.has('enlace_at')) db.exec('ALTER TABLE documento_firmas ADD COLUMN enlace_at INTEGER');
  for (const tabla of ['documento_firmas', 'documento_codigos']) {
    const cols = new Set((db.pragma(`table_info(${tabla})`) as { name: string }[]).map((c) => c.name));
    if (!cols.has('movil')) db.exec(`ALTER TABLE ${tabla} ADD COLUMN movil TEXT NOT NULL DEFAULT ''`);
    if (!cols.has('movil_verificado_at')) db.exec(`ALTER TABLE ${tabla} ADD COLUMN movil_verificado_at INTEGER`);
  }
}

/**
 * El enlace del aviso se borra, no solo deja de valer, cuando cambia quien firma o su cuenta deja de estar en
 * marcha: así no revive si después se deshace. Va en disparadores para que valga por cualquier camino que
 * cambie esos datos. Se llama cuando ya existen las tablas de las bajas.
 */
export function crearDisparadoresEnlaceFirma(db: Database.Database): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS documento_enlaces_persona AFTER UPDATE OF email, role, workspace_id ON users
      WHEN OLD.email IS NOT NEW.email OR OLD.role IS NOT NEW.role OR OLD.workspace_id IS NOT NEW.workspace_id
      BEGIN DELETE FROM documento_enlaces WHERE user_id = NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS documento_enlaces_cuenta AFTER UPDATE OF status ON workspaces
      WHEN NEW.status IS NOT 'active'
      BEGIN DELETE FROM documento_enlaces WHERE documento_id IN (SELECT id FROM documentos WHERE workspace_id = NEW.id); END;
    CREATE TRIGGER IF NOT EXISTS documento_enlaces_baja AFTER INSERT ON contratos_fin
      BEGIN DELETE FROM documento_enlaces WHERE documento_id IN (SELECT id FROM documentos WHERE workspace_id = NEW.workspace_id); END;
    CREATE TRIGGER IF NOT EXISTS documento_enlaces_baja_prevista AFTER INSERT ON contratos_fin_previsto
      BEGIN DELETE FROM documento_enlaces WHERE documento_id IN (SELECT id FROM documentos WHERE workspace_id = NEW.workspace_id); END;
  `);
}
