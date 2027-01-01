import Database from 'better-sqlite3';
import { crearEsquemaCobrosRetirados } from './cobroretiradoesquema';
import { crearEsquemaConfirmaciones } from './confirmacionesesquema';
import { crearDisparadoresEnlaceFirma, crearEsquemaDocumentos } from './documentosesquema';
import { crearEsquemaAsistente } from './asistenteesquema';
import { crearEsquemaContenidos } from './contenidosesquema';
import { crearEsquemaAvisosBuzon } from './avisosbuzonesquema';
import { crearEsquemaBuzonesContratados } from './buzonescontratadosesquema';
import { crearEsquemaAprobaciones } from './aprobacionesesquema';
import { crearEsquemaCorreosPreparados } from './correospreparadosesquema';
import { crearEsquemaGastos } from './gastosesquema';
import { crearEsquemaRecomendaciones } from './recomendacionesesquema';
import { crearEsquemaTarjetaGuardada } from './tarjetaguardadaesquema';
import { crearEsquemaPlazos } from './plazosfiscalesesquema';
import { crearEsquemaRegistrosDespliegue } from './registrosdespliegueesquema';
import { exigirCambioPermitido, exigirCuentaViva } from './cuentasuprimida';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { config } from './config';
import {
  AlertRow,
  AlertSeverity,
  ApiTokenRow,
  AuditRow,
  DeploymentRow,
  DeploymentStatus,
  GithubConnectorRow,
  GithubInstallationRow,
  HostMetricHour,
  InvoiceRow,
  InvoiceSeriesRow,
  MailwayLinkRow,
  MailwayRenovacionRow,
  MailwayRenovacionStatus,
  PendingChargeRow,
  PriceTierRow,
  ProductCategory,
  ProductRow,
  SubscriptionRow,
  PasskeyRow,
  PlanPeriodRow,
  PlanRow,
  ProjectRow,
  ServiceConfig,
  ServiceMetricHour,
  ServiceMetricSample,
  ServiceRow,
  ServiceType,
  UserRole,
  UserRow,
  AiModelPriceRow,
  WorkspaceApiKeyRow,
  WorkspaceRow,
} from './types';
import { DEFAULT_COUNTRY } from './countries';
import { ALL_MODULE_KEYS } from './modules';
import { crearTablasDeVisitas } from './visitasesquema';
import { crearTablasDeResenas } from './resenasgoogleesquema';
import { ordenarCatalogoPorServicios } from './catalogoesquema';
import { admitirBuzonDeClientes } from './captacionesquema';
import { crearIndicesDeClaves } from './indicesclaves';
import { crearEsquemaAgentes } from './agentesesquema';
import { crearEsquemaTraslados } from './trasladosesquema';
import { crearEsquemaAlojamiento } from './alojamientoesquema';
import { crearEsquemaAvisosPorEnviar } from './avisosporenviaresquema';
import { crearEsquemaEnviosGestion } from './enviosgestionesquema';
import { crearEsquemaEncargosWeb } from './encargoswebesquema';
import { crearEsquemaMinutos } from './minutostrabajo';
import { id, nombreBaseDocker, nombresDockerChocan, now, PROJECT_SLUGS_RESERVADOS, safeParse, slugify } from './util';

/**
 * Cuotas y módulos amplios para las cuentas creadas al migrar el campo antiguo
 * `client`: nunca deben quedar por debajo de lo que un cliente ya tenía en
 * marcha (si no, al activar las cuotas quedarían congelados). El admin las
 * ajusta después con un plan real.
 */
const MIGRATED_WORKSPACE_INIT = {
  cpu_cores: 32,
  memory_mb: 65536,
  disk_mb: 512000,
  max_projects: 100,
  max_services: 500,
  max_members: 25,
  modules_override: JSON.stringify(ALL_MODULE_KEYS),
  notes: 'Cuenta creada al migrar el campo «cliente». Revisa su plan y su cuota.',
} as const;

let db: Database.Database;

/**
 * Caché de sentencias preparadas. `db.prepare()` compila el SQL en cada
 * llamada —unos 10 µs de más por consulta, medidos—, y entre las decenas de
 * consultas de una petición del panel y las de cada tick del monitor sumaba
 * milisegundos sin aportar nada. Una sentencia pertenece a la conexión con la
 * que se preparó, así que la caché se vacía al abrir y al cerrar la base.
 */
const stmtCache = new Map<string, Database.Statement<unknown[], unknown>>();
/** Tope de seguridad: el SQL con listas `IN (?,?,…)` de tamaño variable no debe crecer sin fin. */
const STMT_CACHE_MAX = 1000;

function stmt(sql: string): Database.Statement<unknown[], unknown> {
  let s = stmtCache.get(sql);
  if (!s) {
    if (stmtCache.size >= STMT_CACHE_MAX) stmtCache.clear();
    s = db.prepare(sql);
    stmtCache.set(sql, s);
  }
  return s;
}

export function initDb(): void {
  stmtCache.clear();
  codigoClienteListo = false;
  db = new Database(path.join(config.dataDir, 'skyway.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('cache_size = -64000');
  db.pragma('temp_store = MEMORY');
  db.pragma('mmap_size = 268435456');
  db.pragma('foreign_keys = ON');
  // Lo borrado se sobrescribe: no queda en páginas libres del fichero (`borradoreal.ts`).
  db.pragma('secure_delete = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      session_epoch INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS revoked_browser_sessions (
      session_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_revoked_browser_sessions_expiry ON revoked_browser_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_revoked_browser_sessions_user ON revoked_browser_sessions(user_id);
    CREATE TABLE IF NOT EXISTS user_projects (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, project_id)
    );
    CREATE TABLE IF NOT EXISTS passkeys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      credential_id TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports TEXT,
      device_type TEXT,
      backed_up INTEGER NOT NULL DEFAULT 0,
      rp_id TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      expires_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS services (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      type TEXT NOT NULL,
      config TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(project_id, slug)
    );
    CREATE TABLE IF NOT EXISTS env_vars (
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (service_id, key)
    );
    CREATE TABLE IF NOT EXISTS deployments (
      id TEXT PRIMARY KEY,
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      trigger TEXT NOT NULL,
      commit_sha TEXT,
      commit_msg TEXT,
      image_tag TEXT,
      logs TEXT NOT NULL DEFAULT '',
      error TEXT,
      created_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_deployments_service ON deployments(service_id, created_at DESC);
    -- Despliegues EN MARCHA: el panel de proyectos y la rejilla los cuentan en
    -- cada refresco con el mismo «status IN (...)», y sin esto recorrían la
    -- tabla entera de despliegues (que crece con cada push). Índice parcial:
    -- solo contiene los pocos vivos, así que cabe en una página.
    CREATE INDEX IF NOT EXISTS idx_deployments_active ON deployments(service_id)
      WHERE status IN ('queued', 'building', 'deploying');
    CREATE TABLE IF NOT EXISTS project_vars (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (project_id, key)
    );
    -- Servicios compartidos con otro proyecto: el servicio se conecta también a
    -- la red privada de project_id, con un nombre que no choca con los de allí.
    CREATE TABLE IF NOT EXISTS service_shares (
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (service_id, project_id)
    );
    CREATE INDEX IF NOT EXISTS idx_service_shares_project ON service_shares(project_id);
    CREATE TABLE IF NOT EXISTS audit_log (
      id TEXT PRIMARY KEY,
      ts INTEGER NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      detail TEXT,
      ip TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC);
    -- El panel de seguridad filtra por acción (login_failed en cada render, y el
    -- registro de actividad por prefijo): sin esto recorría toda la tabla.
    CREATE INDEX IF NOT EXISTS idx_audit_action_ts ON audit_log(action, ts DESC);
    CREATE TABLE IF NOT EXISTS alerts (
      id TEXT PRIMARY KEY,
      ts INTEGER NOT NULL,
      severity TEXT NOT NULL,
      type TEXT NOT NULL,
      project_id TEXT,
      service_id TEXT,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      explanation TEXT,
      dedupe_key TEXT,
      resolved_at INTEGER,
      read_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_alerts_ts ON alerts(ts DESC);
    CREATE INDEX IF NOT EXISTS idx_alerts_open ON alerts(dedupe_key) WHERE resolved_at IS NULL;
    -- Rutas calientes sin cubrir por los índices de arriba: el monitor resuelve
    -- alertas por service_id en cada refresco y el dashboard/estado cuentan las
    -- abiertas por project_id en cada render. Sin estos índices era un full-scan
    -- de una tabla que nunca se poda.
    CREATE INDEX IF NOT EXISTS idx_alerts_service_open ON alerts(service_id) WHERE resolved_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_alerts_project ON alerts(project_id);
    -- La campana cuenta las no leídas por proyecto cada 15 s; las no leídas son
    -- pocas frente al histórico, así que un índice parcial las aísla.
    CREATE INDEX IF NOT EXISTS idx_alerts_unread ON alerts(project_id) WHERE read_at IS NULL;
  `);

  // Migraciones de columnas para bases de datos ya existentes.
  ensureColumn('projects', 'client', 'TEXT');
  ensureColumn('deployments', 'diagnosis', 'TEXT');
  ensureColumn('deployments', 'runtime_logs', 'TEXT');
  // Huella de las entradas de compilación (repo, rootDir, Dockerfile, buildArgs):
  // permite reutilizar la imagen de un commit ya construido solo si se
  // construiría exactamente igual.
  ensureColumn('deployments', 'build_key', 'TEXT');
  // Config-as-code de Railway leída del repo en ese commit (JSON). Al reutilizar
  // la imagen no se clona, y sin esto el servicio arrancaría sin el comando de
  // arranque, el healthcheck ni la política de reinicio que declara el repo.
  ensureColumn('deployments', 'repo_config', 'TEXT');
  // Parada a propósito desde el panel (o la API). Docker no distingue «lo paré
  // yo» de «se murió»: sin esto el panel pintaba en rojo un servicio que se
  // había detenido adrede. Se limpia al arrancarlo o al desplegar.
  ensureColumn('services', 'stopped_at', 'INTEGER');
  // Qué variables del servicio entraron DE VERDAD en aquel build, con un digest
  // de su valor (JSON `{NOMBRE: hash}`). Con Dockerfile eso lo deciden los `ARG`
  // que declare el repo, y leerlos exige clonar: la huella `build_key` no puede
  // preverlo, así que se mira hacia atrás. Digests y nunca valores: esta fila se
  // sirve por la API de despliegues y un `--build-arg` puede llevar un token.
  ensureColumn('deployments', 'build_vars', 'TEXT');
  // 1 = el usuario pidió reconstruir sin reutilizar imagen.
  ensureColumn('deployments', 'force_build', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('users', 'role', "TEXT NOT NULL DEFAULT 'admin'"); // los usuarios previos eran el dueño
  ensureColumn('users', 'session_epoch', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('projects', 'status_token', 'TEXT');
  ensureColumn('projects', 'status_enabled', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('projects', 'status_notice', 'TEXT');
  // Cuentas de cliente: enlace de proyectos y usuarios a su workspace.
  ensureColumn('projects', 'workspace_id', 'TEXT');
  ensureColumn('users', 'workspace_id', 'TEXT');

  // Histórico de disponibilidad agregado por horas (para las páginas de estado):
  // una fila por servicio y hora, con muestras totales y muestras "en marcha".
  db.exec(`
    CREATE TABLE IF NOT EXISTS uptime_hourly (
      service_id TEXT NOT NULL,
      hour INTEGER NOT NULL,
      up INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (service_id, hour)
    );
  `);

  // Histórico de consumo por servicio y hora: una fila por servicio y hora con
  // sumas (para medias) y máximos (para picos) de CPU/RAM, bytes de red del
  // periodo (delta, no acumulado) y la última foto de disco de esa hora. El
  // monitor lo alimenta cada 30 s; se conservan ~90 días y se podan a diario.
  db.exec(`
    CREATE TABLE IF NOT EXISTS service_metrics_hourly (
      service_id TEXT NOT NULL,
      hour INTEGER NOT NULL,
      samples INTEGER NOT NULL DEFAULT 0,
      cpu_sum REAL NOT NULL DEFAULT 0,
      cpu_max REAL NOT NULL DEFAULT 0,
      mem_sum REAL NOT NULL DEFAULT 0,
      mem_max REAL NOT NULL DEFAULT 0,
      mem_limit_last REAL NOT NULL DEFAULT 0,
      net_rx REAL NOT NULL DEFAULT 0,
      net_tx REAL NOT NULL DEFAULT 0,
      disk_last REAL,
      PRIMARY KEY (service_id, hour)
    );
    CREATE TABLE IF NOT EXISTS host_metrics_hourly (
      hour INTEGER PRIMARY KEY,
      samples INTEGER NOT NULL DEFAULT 0,
      load_sum REAL NOT NULL DEFAULT 0,
      load_max REAL NOT NULL DEFAULT 0,
      mem_used_sum REAL NOT NULL DEFAULT 0,
      mem_used_max REAL NOT NULL DEFAULT 0,
      mem_total_last REAL NOT NULL DEFAULT 0,
      disk_used_last REAL,
      disk_total_last REAL
    );
    CREATE INDEX IF NOT EXISTS idx_services_project ON services(project_id);
    CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects(workspace_id);
  `);
  /*
   * El índice de `service_metrics_hourly(workspace_id, …)` NO va aquí: esa
   * columna la añade una migración de más abajo, así que en una base de datos
   * nueva —donde la tabla se acaba de crear sin ella— este bloque entero
   * fallaba y Skyway no llegaba a arrancar. Se crea junto a su migración.
   */

  // Conectores de GitHub por proyecto: tokens de los clientes para clonar sus
  // repos. Caen en cascada con el proyecto.
  db.exec(`
    CREATE TABLE IF NOT EXISTS github_connectors (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      token TEXT NOT NULL,
      gh_login TEXT NOT NULL,
      token_type TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_github_connectors_project ON github_connectors(project_id);
  `);

  // Instalaciones de la GitHub App. Aquí NO vive ninguna credencial: el token
  // de clonado se emite bajo demanda contra GitHub y caduca en una hora, así
  // que lo persistente es solo el número de instalación. project_id NULL =
  // instalación global del administrador, visible desde todos los proyectos.
  db.exec(`
    CREATE TABLE IF NOT EXISTS github_installations (
      id TEXT PRIMARY KEY,
      installation_id INTEGER NOT NULL,
      account_login TEXT NOT NULL,
      account_type TEXT NOT NULL,
      repo_selection TEXT NOT NULL DEFAULT 'selected',
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      suspended INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_github_installations_project ON github_installations(project_id);
    CREATE INDEX IF NOT EXISTS idx_github_installations_number ON github_installations(installation_id);
  `);

  // ---------- cuentas de cliente: planes, workspaces y facturación ----------
  // Planes (usos incluidos + precio). Un workspace hereda del plan y puede
  // sobrescribir cualquier cuota a medida. workspaces.plan_id cae a NULL si se
  // borra el plan (el workspace conserva sus overrides o los valores por defecto).
  db.exec(`
    CREATE TABLE IF NOT EXISTS plans (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      price_cents INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'EUR',
      interval TEXT NOT NULL DEFAULT 'monthly' CHECK (interval IN ('monthly', 'yearly')),
      cpu_cores REAL NOT NULL DEFAULT 1,
      memory_mb INTEGER NOT NULL DEFAULT 1024,
      disk_mb INTEGER NOT NULL DEFAULT 10240,
      max_projects INTEGER NOT NULL DEFAULT 3,
      max_services INTEGER NOT NULL DEFAULT 10,
      max_members INTEGER NOT NULL DEFAULT 3,
      modules TEXT NOT NULL DEFAULT '[]',
      is_default INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      discount_pct REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      plan_id TEXT REFERENCES plans(id) ON DELETE SET NULL,
      cpu_cores REAL,
      memory_mb INTEGER,
      disk_mb INTEGER,
      max_projects INTEGER,
      max_services INTEGER,
      max_members INTEGER,
      modules_override TEXT,
      owner_disabled_modules TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
      billing_email TEXT,
      billing_day INTEGER NOT NULL DEFAULT 1 CHECK (billing_day BETWEEN 1 AND 28),
      notes TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_invoices (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      period_start INTEGER NOT NULL,
      period_end INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'issued', 'paid', 'void')),
      currency TEXT NOT NULL DEFAULT 'EUR',
      subtotal_cents INTEGER NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL DEFAULT 0,
      lines TEXT NOT NULL DEFAULT '[]',
      plan_name TEXT,
      issued_at INTEGER,
      paid_at INTEGER,
      notes TEXT,
      created_at INTEGER NOT NULL
    );
    -- Series de numeración correlativa por ejercicio (sustituyen el contador global).
    -- Las rectificativas usan obligatoriamente una serie propia (art. 6.1.a RD 1619/2012).
    CREATE TABLE IF NOT EXISTS invoice_series (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      year INTEGER NOT NULL,
      prefix TEXT NOT NULL DEFAULT '',
      padding INTEGER NOT NULL DEFAULT 4,
      next_seq INTEGER NOT NULL DEFAULT 1,
      kind TEXT NOT NULL DEFAULT 'ordinaria' CHECK (kind IN ('ordinaria', 'rectificativa', 'simplificada')),
      created_at INTEGER NOT NULL,
      UNIQUE (code, year)
    );
    -- Catálogo multimodular: productos facturables por categoría y modelo de precio.
    CREATE TABLE IF NOT EXISTS catalog_products (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL DEFAULT 'custom' CHECK (category IN ('web','correo','ia','app','hosting','bbdd','dominio','soporte','custom')),
      billing_model TEXT NOT NULL DEFAULT 'flat_one_off' CHECK (billing_model IN ('flat_one_off','subscription','metered','tiered')),
      price_cents INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'EUR',
      interval TEXT NOT NULL DEFAULT 'one_off' CHECK (interval IN ('monthly','yearly','one_off','metered')),
      unit TEXT NOT NULL DEFAULT '',
      unit_size INTEGER NOT NULL DEFAULT 1,
      meter TEXT,
      tier_mode TEXT CHECK (tier_mode IN ('graduated','volume')),
      tax_rate REAL NOT NULL DEFAULT 21,
      irpf_rate REAL NOT NULL DEFAULT 0,
      tax_exempt INTEGER NOT NULL DEFAULT 0,
      modules TEXT NOT NULL DEFAULT '[]',
      description TEXT,
      active INTEGER NOT NULL DEFAULT 1,
      archived INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    -- Historial de plan por tramos: qué plan tuvo la cuenta y entre qué fechas.
    -- Sin él, cambiar de plan a mitad de mes facturaba el ciclo ENTERO al plan
    -- nuevo (o al viejo), nunca cada tramo a su precio. El precio y el nombre se
    -- congelan en el tramo para que el histórico siga siendo facturable aunque el
    -- plan se borre del catálogo; mientras el plan exista manda su ficha viva, que
    -- es el comportamiento que ya tenía editar una tarifa.
    CREATE TABLE IF NOT EXISTS workspace_plan_periods (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      plan_id TEXT,
      plan_name TEXT,
      price_cents INTEGER,
      currency TEXT,
      interval TEXT,
      from_ms INTEGER NOT NULL,
      to_ms INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wpp_ws ON workspace_plan_periods(workspace_id, from_ms);
    CREATE TABLE IF NOT EXISTS catalog_price_tiers (
      id TEXT PRIMARY KEY,
      product_id TEXT NOT NULL REFERENCES catalog_products(id) ON DELETE CASCADE,
      up_to INTEGER,
      unit_cents INTEGER NOT NULL DEFAULT 0,
      flat_cents INTEGER NOT NULL DEFAULT 0,
      sort INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    -- Suscripciones/add-ons recurrentes múltiples por workspace.
    CREATE TABLE IF NOT EXISTS workspace_subscriptions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      product_id TEXT NOT NULL REFERENCES catalog_products(id) ON DELETE RESTRICT,
      service_id TEXT REFERENCES services(id) ON DELETE SET NULL,
      qty REAL NOT NULL DEFAULT 1,
      unit_cents INTEGER,
      currency TEXT NOT NULL DEFAULT 'EUR',
      interval TEXT NOT NULL DEFAULT 'monthly' CHECK (interval IN ('monthly','yearly')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','cancelled')),
      anchor_day INTEGER NOT NULL DEFAULT 1,
      started_at INTEGER NOT NULL,
      cancelled_at INTEGER,
      created_at INTEGER NOT NULL
    );
    -- Cargos puntuales pendientes de la próxima factura del ciclo.
    CREATE TABLE IF NOT EXISTS pending_charges (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      product_id TEXT REFERENCES catalog_products(id) ON DELETE SET NULL,
      label TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'custom' CHECK (kind IN ('product','custom')),
      qty REAL NOT NULL DEFAULT 1,
      unit_cents INTEGER NOT NULL DEFAULT 0,
      tax_rate REAL NOT NULL DEFAULT 21,
      irpf_rate REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','invoiced','cancelled')),
      invoice_id TEXT,
      created_at INTEGER NOT NULL
    );
    -- Ingesta cruda de consumo (idempotente) y su agregado horario para tarifar.
    CREATE TABLE IF NOT EXISTS usage_events (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      subject_type TEXT NOT NULL DEFAULT 'workspace' CHECK (subject_type IN ('workspace','service')),
      subject_id TEXT NOT NULL,
      meter TEXT NOT NULL,
      quantity REAL NOT NULL DEFAULT 0,
      product_id TEXT,
      ts INTEGER NOT NULL,
      metadata TEXT
    );
    CREATE TABLE IF NOT EXISTS usage_meter_hourly (
      subject_type TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      meter TEXT NOT NULL,
      hour INTEGER NOT NULL,
      quantity REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (subject_id, meter, hour)
    );
    -- Libro de facturación de Verifactu (RD 1007/2023): registro inmutable
    -- encadenado por huella SHA-256. Esquema RESERVADO ("puertas abiertas"): se
    -- crea vacío para que activar Verifactu no exija reconstruir tablas pobladas.
    -- La lógica de huella/QR/remisión a la AEAT se implementa en una fase posterior
    -- (obligatorio desde el 6-10-2028, RDL 43/2026).
    CREATE TABLE IF NOT EXISTS invoice_ledger (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      invoice_id TEXT NOT NULL REFERENCES workspace_invoices(id) ON DELETE RESTRICT,
      record_type TEXT NOT NULL CHECK (record_type IN ('alta','anulacion')),
      emisor_nif TEXT,
      num_serie_factura TEXT,
      fecha_expedicion INTEGER,
      tipo_factura TEXT,
      cuota_total_cents INTEGER,
      importe_total_cents INTEGER,
      fecha_hora_gen TEXT,
      huella TEXT NOT NULL,
      huella_anterior TEXT,
      sif_mode TEXT CHECK (sif_mode IN ('verifactu','no_verifactu')),
      firma TEXT,
      qr_url TEXT,
      estado_remision TEXT,
      csv_aeat TEXT,
      version_sif TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invoice_events_log (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      tipo_evento TEXT NOT NULL,
      ts TEXT,
      detalle TEXT,
      huella_evento TEXT,
      huella_evento_anterior TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ledger_invoice ON invoice_ledger(invoice_id, seq);
    -- Claves de API por cuenta para el proxy de IA (gateway). Hasheadas; el
    -- prefijo distingue de los tokens de panel (nunca dan acceso al panel).
    CREATE TABLE IF NOT EXISTS workspace_api_keys (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'gemini',
      allowed_models TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','revoked')),
      budget_cents_month INTEGER,
      spend_cents_cycle INTEGER NOT NULL DEFAULT 0,
      cycle_anchor INTEGER,
      rate_limit_rpm INTEGER,
      last_used_at INTEGER,
      expires_at INTEGER,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_ws_api_keys_ws ON workspace_api_keys(workspace_id);
    -- Coste del operador por modelo (lo que Google nos cobra), para mostrar el
    -- margen frente al PVP del catálogo. Se guarda en micro-céntimos por millón de
    -- tokens (entero exacto para los precios de Gemini; dividir entre 1e6 = céntimos/Mtok).
    CREATE TABLE IF NOT EXISTS ai_model_prices (
      model TEXT PRIMARY KEY,
      cost_micros_in INTEGER NOT NULL DEFAULT 0,
      cost_micros_cache INTEGER NOT NULL DEFAULT 0,
      cost_micros_out INTEGER NOT NULL DEFAULT 0,
      margin_pct REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'EUR',
      updated_at INTEGER NOT NULL
    );
    -- Rutas calientes: proyectos por workspace (cuota y listados), usuarios por
    -- workspace (sub-usuarios) y facturas por workspace.
    CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_users_workspace ON users(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_invoices_workspace ON workspace_invoices(workspace_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_subscriptions_workspace ON workspace_subscriptions(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_pending_charges_workspace ON pending_charges(workspace_id, status);
    CREATE INDEX IF NOT EXISTS idx_usage_meter_lookup ON usage_meter_hourly(subject_id, meter, hour);
    -- Vínculo proyecto ↔ cliente de Mailway (correo). En Mailway el cliente
    -- lleva la referencia externa de la cuenta del proyecto
    -- («skyway:workspace:<id>») o, en un proyecto sin cuenta (y en los clientes
    -- propios de antes de compartirlos), la del proyecto
    -- («skyway:project:<id>»). Esa referencia es la fuente de verdad; esta fila
    -- es su espejo local para no preguntar a Mailway en cada vista y para
    -- comprobar que un dominio o buzón pertenece al proyecto. Los proyectos de
    -- una MISMA cuenta comparten su cliente (dominios, buzones y plan); nunca
    -- proyectos de cuentas distintas, que verían (y borrarían) los buzones del
    -- otro: lo impone routes/mailway.ts al vincular. El índice único por
    -- cliente de antes lo retira mailwayLinksCompartidos().
    CREATE TABLE IF NOT EXISTS mailway_links (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL,
      client_name TEXT NOT NULL DEFAULT '',
      created_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mailway_links_client_id ON mailway_links(client_id);
    -- Variables que escribió Skyway por su cuenta (correo, plan de
    -- integraciones) con el hash del valor que escribió. Es lo que permite
    -- distinguir una variable que Skyway puede actualizar de una que alguien ha
    -- puesto o cambiado a mano, que no se pisa nunca: si el valor actual ya no
    -- casa con el hash, es de quien lo cambió. Solo hashes: nada recuperable.
    -- Registros A que el DNS automático del administrador (cloudflaredns.ts)
    -- creó en las zonas de Cloudflare del operador. Siguen apuntando a este
    -- servidor aunque el dominio deje de usarse, y Let's Encrypt valida por
    -- HTTP contra él: sin esta reserva, cualquier cliente podría asignarse
    -- después ese nombre del operador. El nombre queda reservado al proyecto
    -- para el que lo asignó el administrador (sin clave foránea a propósito: la
    -- reserva sobrevive al proyecto), hasta que el administrador borra el
    -- registro desde Ajustes → Cloudflare.
    CREATE TABLE IF NOT EXISTS cloudflare_dns_records (
      domain TEXT PRIMARY KEY,
      zone_id TEXT NOT NULL,
      zone_name TEXT NOT NULL,
      record_id TEXT NOT NULL,
      content TEXT NOT NULL,
      project_id TEXT,
      created_at INTEGER NOT NULL
    );
    -- Nombres que Mailway creó en Cloudflare a petición de un administrador
    -- (autoconfig., autodiscover., webmail.…): apuntan a este servidor aunque
    -- el dominio de correo o el webmail se borren, así que solo el proyecto
    -- para el que se crearon (o el administrador) puede asignárselos.
    CREATE TABLE IF NOT EXISTS mailway_dns_reservas (
      name TEXT PRIMARY KEY,
      project_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS service_managed_env (
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      origin TEXT NOT NULL,
      value_hash TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (service_id, key)
    );
    -- Renovación automática de la contraseña de aplicación de un servicio
    -- conectado por SMTP cuando Mailway la invalida (cambio de motor, ver
    -- mailwayrenovacion.ts). Recuerda la que creó Skyway para sustituirla: con
    -- ella, un intento que no llegó a revocar la invalidada no crea otra. Y el
    -- motivo por el que espera o no se ha podido hacer, para la interfaz. Sin
    -- secretos: solo identificadores de Mailway, el buzón y el despliegue.
    CREATE TABLE IF NOT EXISTS mailway_renovaciones (
      service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      reason TEXT,
      renewed_at INTEGER,
      app_password_id TEXT,
      mailbox TEXT,
      deployment_id TEXT,
      updated_at INTEGER NOT NULL
    );
  `);

  // Facturación de empresa: número, impuestos, método de pago y datos de Stripe.
  ensureColumn('workspace_invoices', 'number', 'TEXT');
  ensureColumn('workspace_invoices', 'tax_cents', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('workspace_invoices', 'tax_rate', 'REAL NOT NULL DEFAULT 0');
  ensureColumn('workspace_invoices', 'payment_method', 'TEXT');
  ensureColumn('workspace_invoices', 'stripe_session_id', 'TEXT');
  ensureColumn('workspace_invoices', 'stripe_url', 'TEXT');
  // Conformidad legal española (RD 1619/2012): serie, tipo de factura, rectificativa,
  // fecha de operación, desglose de IVA por tipo, régimen, IRPF, congelación de
  // emisor/destinatario e inmutabilidad de la emitida.
  ensureColumn('workspace_invoices', 'series_id', 'TEXT');
  ensureColumn('workspace_invoices', 'invoice_type', "TEXT NOT NULL DEFAULT 'normal'");
  ensureColumn('workspace_invoices', 'rectifies_invoice_id', 'TEXT');
  ensureColumn('workspace_invoices', 'rectify_reason', 'TEXT');
  ensureColumn('workspace_invoices', 'rectify_cause', "TEXT CHECK (rectify_cause IN ('R1', 'R3', 'R4'))");
  ensureColumn('workspace_invoices', 'operation_date', 'INTEGER');
  ensureColumn('workspace_invoices', 'tax_breakdown', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn('workspace_invoices', 'vat_regime', "TEXT NOT NULL DEFAULT 'general'");
  ensureColumn('workspace_invoices', 'legal_mentions', 'TEXT');
  ensureColumn('workspace_invoices', 'irpf_rate', 'REAL NOT NULL DEFAULT 0');
  ensureColumn('workspace_invoices', 'irpf_cents', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('workspace_invoices', 'issuer_snapshot', 'TEXT');
  ensureColumn('workspace_invoices', 'client_name', 'TEXT');
  ensureColumn('workspace_invoices', 'client_tax_id', 'TEXT');
  ensureColumn('workspace_invoices', 'client_address', 'TEXT');
  // El país del destinatario se congela al emitir, como el resto de sus datos.
  ensureColumn('workspace_invoices', 'client_country', 'TEXT');
  // Origen de la factura: 'cycle' la genera el ciclo (y el tick puede sustituir su
  // borrador por el definitivo), 'manual' la escribe el operador y NADIE la toca.
  // Por defecto 'manual': lo conservador para las filas anteriores a la columna.
  ensureColumn('workspace_invoices', 'origin', "TEXT NOT NULL DEFAULT 'manual'");
  // Vencimiento resuelto AL EMITIR. Antes se derivaba del perfil vivo, así que
  // cambiar las condiciones de pago hacía que el duplicado de una factura ya
  // expedida dijese otra fecha: dos documentos distintos con el mismo número.
  // Además la morosidad usa esta misma fecha, para que lo impreso y lo que dispara
  // la suspensión no puedan divergir.
  ensureColumn('workspace_invoices', 'due_at', 'INTEGER');
  ensureColumn('workspace_invoices', 'locked', 'INTEGER NOT NULL DEFAULT 0');
  // Datos fiscales del cliente (destinatario de la factura).
  ensureColumn('workspaces', 'billing_tax_id', 'TEXT');
  ensureColumn('workspaces', 'billing_address', 'TEXT');
  // País del destinatario (ISO 3166-1 alfa-2). España por defecto: es el caso
  // normal del negocio y evita que las cuentas ya existentes queden sin país.
  ensureColumn('workspaces', 'billing_country', "TEXT NOT NULL DEFAULT 'ES'");
  // Estado de morosidad por cuenta (persistido, para que el corte por impago sea
  // idempotente y sobreviva a reinicios). ai_suspended = corte del proxy de IA.
  ensureColumn('workspaces', 'ai_suspended', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('workspaces', 'dunning_stage', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('workspaces', 'dunning_since', 'INTEGER');
  ensureColumn('workspaces', 'last_dunning_action_at', 'INTEGER');
  ensureColumn('workspaces', 'dunning_exempt', 'INTEGER NOT NULL DEFAULT 0');
  // «Sin facturación» (cuentas propias o personales): no se generan facturas
  // automáticas. No toca límites ni servicios.
  ensureColumn('workspaces', 'billing_exempt', 'INTEGER NOT NULL DEFAULT 0');
  // Periodos que el operador decidió no facturar al eliminar su borrador: sin
  // esta marca, el ciclo lo volvería a calcular en la pasada siguiente.
  db.exec(`
    CREATE TABLE IF NOT EXISTS billing_skipped_periods (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      period_start INTEGER NOT NULL,
      period_end   INTEGER NOT NULL,
      reason       TEXT NOT NULL,
      base_cents   INTEGER NOT NULL,
      currency     TEXT NOT NULL,
      created_by   TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, period_start)
    )
  `);
  // Fecha de contratación del plan actual: ancla el aniversario de las cuotas
  // ANUALES (una cuota anual solo se factura en el ciclo que contiene su
  // aniversario, no en cada ciclo mensual). Se refresca al cambiar de plan, así
  // que un cambio de plan anual no vuelve a cobrar la anualidad del anterior.
  ensureColumn('workspaces', 'plan_since', 'INTEGER');
  // Alertas por cuenta (además de por proyecto/servicio).
  ensureColumn('alerts', 'workspace_id', 'TEXT');
  // Después de la columna (en una base nueva no existe hasta aquí): la ficha de
  // la cuenta lista sus alertas y sin índice barría toda la tabla.
  db.exec('CREATE INDEX IF NOT EXISTS idx_alerts_workspace ON alerts(workspace_id, ts DESC)');
  // Escala del medidor: nº de unidades del medidor por unidad de precio (p. ej.
  // 1000000 para tarifar por 1M de tokens con céntimos enteros).
  ensureColumn('catalog_products', 'unit_size', 'INTEGER NOT NULL DEFAULT 1');
  // Descuento comercial: por plan (aplica a todas sus cuentas) y override por cuenta
  // (nullable → hereda del plan). Se aplica sobre la base antes del IVA al facturar.
  ensureColumn('plans', 'discount_pct', 'REAL NOT NULL DEFAULT 0');
  ensureColumn('workspaces', 'discount_pct', 'REAL');
  // Margen objetivo (s/ venta) por modelo de IA: guía el PVP sugerido = coste/(1−m).
  ensureColumn('ai_model_prices', 'margin_pct', 'REAL NOT NULL DEFAULT 0');
  // Procedencia del coste: 'auto' lo mantiene al día la sincronización con la
  // tarifa de Google; 'manual' lo escribió el operador y la sincronización lo
  // respeta. Las filas anteriores a la sincronización se escribieron a mano.
  ensureColumn('ai_model_prices', 'source', "TEXT NOT NULL DEFAULT 'manual'");
  ensureColumn('ai_model_prices', 'synced_at', 'INTEGER');
  // ATRIBUCIÓN MATERIALIZADA DEL CONSUMO. Antes se resolvía con un JOIN vivo
  // servicio → proyecto → workspace, así que borrar un servicio borraba su consumo
  // aún no facturado y reasignar un proyecto trasladaba todo su histórico a la
  // cuenta nueva. Se congela el titular en el momento de medir.
  ensureColumn('service_metrics_hourly', 'workspace_id', 'TEXT');
  ensureColumn('usage_meter_hourly', 'workspace_id', 'TEXT');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_service_metrics_ws ON service_metrics_hourly(workspace_id, hour);
    CREATE INDEX IF NOT EXISTS idx_usage_meter_ws ON usage_meter_hourly(workspace_id, meter, hour);
  `);
  // La poda diaria borra por `ts`; sin índice era un barrido completo de una
  // tabla que crece con cada petición de la pasarela de IA.
  db.exec('CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(ts)');
  // Ancla de facturación: fin del último periodo facturado. Sustituye a derivar el
  // ciclo de `billing_day`, que refacturaba el tramo solapado al cambiar el día y
  // perdía el ciclo entero si el servidor estaba caído justo el día de cierre.
  ensureColumn('workspaces', 'last_billed_period_end', 'INTEGER');

  // --- Medida real del consumo (núcleo·h y GB·h) ---
  // Nanosegundos de CPU y bytes·segundo de RAM del cubo. NULL = cubo anterior a
  // estas columnas: se sigue leyendo con la fórmula antigua (media × 1 h) y no
  // se reescribe (ver `CPU_PCT_HORAS_SQL`).
  ensureColumn('service_metrics_hourly', 'cpu_ns', 'REAL');
  ensureColumn('service_metrics_hourly', 'mem_byte_s', 'REAL');

  // --- Modo de consumo de la cuenta (cuota como tope real) ---
  // Plan: `cerrado` (por defecto) o `ampliable`, con techo por dimensión y los
  // productos del catálogo que cobran el exceso. Cuenta: NULL = hereda el del
  // plan; `sin_tope` es el comportamiento anterior a este modo.
  ensureColumn('plans', 'consumption_mode', "TEXT NOT NULL DEFAULT 'cerrado'");
  ensureColumn('plans', 'cpu_ceiling', 'REAL');
  ensureColumn('plans', 'memory_ceiling_mb', 'INTEGER');
  ensureColumn('plans', 'overage_products', "TEXT NOT NULL DEFAULT '[]'");
  // Las cuentas que ya existían quedan en «sin tope» de forma explícita: al
  // desplegar esta versión no se frena a nadie. Solo ocurre la vez que se crea
  // la columna; las cuentas nuevas nacen con NULL y heredan del plan.
  if (ensureColumn('workspaces', 'consumption_mode', 'TEXT')) {
    db.exec("UPDATE workspaces SET consumption_mode = 'sin_tope'");
  }
  ensureColumn('workspaces', 'cpu_ceiling', 'REAL');
  ensureColumn('workspaces', 'memory_ceiling_mb', 'INTEGER');
  // Cuota vigente de la cuenta en cada hora (la escribe el monitor): con ella
  // se calcula el exceso de esa hora aunque la cuota cambie a mitad de ciclo.
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_quota_hourly (
      workspace_id TEXT NOT NULL,
      hour INTEGER NOT NULL,
      mode TEXT NOT NULL,
      cpu_cores REAL NOT NULL,
      memory_mb REAL NOT NULL,
      PRIMARY KEY (workspace_id, hour)
    );
  `);
  // Momento del último cambio de estado de una suscripción: sin él, prorratear una
  // baja es imposible (`setWorkspaceSubscriptionsStatus` no escribe `cancelled_at`).
  ensureColumn('workspace_subscriptions', 'status_changed_at', 'INTEGER');
  // Suspensión MANUAL del operador, distinta del corte por impago: al regularizar
  // el pago no debe revivir lo que se cortó a mano.
  ensureColumn('workspace_api_keys', 'suspended_by', 'TEXT');
  ensureColumn('workspace_subscriptions', 'paused_by', 'TEXT');
  ensurePausasCuotaSchema();
  // 1 = las credenciales de envío con el nombre de antes (solo el slug del
  // servicio) que haya en el cliente de correo son de este proyecto: las creó
  // cuando el cliente era solo suyo. Ver `credentialNames` en mailconnect.ts.
  ensureColumn('mailway_links', 'legacy_credentials', 'INTEGER NOT NULL DEFAULT 0');
  // Despliegue cortado por un reinicio o un apagado de Skyway: 1 = pendiente de
  // tratar al arrancar (alerta y, una sola vez, reintento), 2 = ya tratado.
  // Sin la marca no había forma de distinguirlo de un fallo normal.
  ensureColumn('deployments', 'interrupted', 'INTEGER NOT NULL DEFAULT 0');
  // Revisión de la configuración del servicio (variables propias, compartidas
  // del proyecto y campos que exigen redesplegar). Sube con cada cambio guardado
  // y cada despliegue anota la que aplicó: «Cambios sin desplegar» sale de
  // comparar las dos, y no de un estado de la interfaz que se perdía al cerrarla.
  ensureColumn('services', 'config_rev', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('deployments', 'config_rev', 'INTEGER');
  // Commit concreto que se pidió reconstruir (versiones cuya imagen ya se purgó).
  ensureColumn('deployments', 'target_commit', 'TEXT');
  // Explicación del fallo redactada por la IA: se guarda para no volver a
  // pagarla cada vez que alguien abre el despliegue.
  ensureColumn('deployments', 'ai_explanation', 'TEXT');
  // Estado del auto-deploy por sondeo, por servicio. La línea base («última
  // cabeza tratada») vivía solo en memoria: tras un reinicio el primer sondeo la
  // fijaba en la cabeza ACTUAL y un push hecho mientras Skyway estaba parado no
  // se desplegaba nunca. También guarda la última comprobación y su error, que
  // antes se perdían sin rastro (`if (!head) return`).
  db.exec(`
    CREATE TABLE IF NOT EXISTS autodeploy_state (
      service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
      last_seen_sha TEXT,
      checked_at INTEGER,
      ok_at INTEGER,
      error TEXT,
      failing_since INTEGER
    );
  `);
  // Alerta de un despliegue que volvía a una versión anterior: el despliegue
  // correcto cuya imagen se quería recuperar. Sin esto, la alerta ofrecía
  // «Desplegar», que despliega la cabeza de la rama: justo lo contrario.
  ensureColumn('alerts', 'rollback_to', 'TEXT');
  // La ha cerrado una persona («Marcar como resuelta»), no la desaparición de la causa.
  ensureColumn('alerts', 'dismissed_at', 'INTEGER');
  // Copia de lo que sustituyó el DNS automático al reemplazar, a petición del
  // administrador, el A/AAAA/CNAME del hosting anterior (JSON con los
  // registros borrados y si el A lo creó Skyway): sin ella, «Restaurar» no
  // podría devolver la zona a como estaba.
  ensureColumn('cloudflare_dns_records', 'replaced', 'TEXT');
  // Cambio de dominio de un proyecto (dominio.es → dominio2.es): el asistente
  // guarda aquí su estado para que «Volver» y «Reintentar» sobrevivan a un
  // reinicio. El estado del correo vive solo en Mailway (`mailway_migration_id`).
  // Un proyecto solo tiene UN cambio abierto (el índice parcial): dos a la vez
  // sobre los mismos servicios se pisarían los dominios y las variables.
  db.exec(`
    CREATE TABLE IF NOT EXISTS domain_migrations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      from_domain TEXT NOT NULL,
      to_domain TEXT NOT NULL,
      estado TEXT NOT NULL,
      paso TEXT NOT NULL DEFAULT '',
      error TEXT,
      solo_web INTEGER NOT NULL DEFAULT 0,
      hosts_json TEXT NOT NULL,
      env_json TEXT NOT NULL,
      mailway_client_id TEXT,
      mailway_migration_id TEXT,
      servicios_json TEXT NOT NULL DEFAULT '{}',
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      pasada_at INTEGER,
      terminada_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_domain_migrations_abierta ON domain_migrations(project_id)
      WHERE estado NOT IN ('terminada','cancelada');
    -- Valores anteriores al cambio, en claro como env_vars, para deshacer clave
    -- a clave: «Volver» solo restaura una variable si su valor actual sigue
    -- siendo el que escribió el cambio (valor_escrito). Se purgan al terminar.
    CREATE TABLE IF NOT EXISTS domain_migration_snapshots (
      migration_id TEXT NOT NULL REFERENCES domain_migrations(id) ON DELETE CASCADE,
      ambito TEXT NOT NULL,
      service_id TEXT NOT NULL DEFAULT '',
      key TEXT NOT NULL,
      valor_original TEXT NOT NULL,
      valor_escrito TEXT,
      PRIMARY KEY (migration_id, ambito, service_id, key)
    );
    -- Redirecciones del nombre viejo al nuevo que Skyway publica por su
    -- proveedor HTTP de Traefik. Sin service_id a propósito: sobreviven al
    -- borrado del servicio (los enlaces antiguos siguen funcionando), no al del
    -- proyecto.
    CREATE TABLE IF NOT EXISTS domain_redirects (
      host TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      to_host TEXT NOT NULL,
      migration_id TEXT,
      permanent_from INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    -- Nombres nuevos que se sirven antes de pasar (prepublicación), para que su
    -- certificado exista antes del cambio. Solo se publican con dns_ok_at.
    CREATE TABLE IF NOT EXISTS domain_prepublished (
      host TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      migration_id TEXT NOT NULL,
      dns_ok_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_domain_redirects_migration ON domain_redirects(migration_id);
    CREATE INDEX IF NOT EXISTS idx_domain_prepublished_migration ON domain_prepublished(migration_id);
  `);
  // Credenciales de una web estática subida a Skyway: un usuario y una
  // contraseña propios de la web, para subir su contenido sin cuenta en el
  // panel (WebDAV o un ZIP). De la contraseña solo se guarda el hash; el
  // usuario es único en todo el servidor porque es lo que identifica a la web.
  db.exec(`
    CREATE TABLE IF NOT EXISTS site_access (
      service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
      username TEXT NOT NULL UNIQUE,
      secret_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT,
      last_used_at INTEGER
    );
  `);
  // Archivos de la web para el cliente (`archivosweb.ts`): el acceso del equipo de Nubimio
  // (caduca), quién aceptó el aviso de riesgo y cuándo cambió el cliente su web por última vez.
  db.exec(`
    CREATE TABLE IF NOT EXISTS site_access_equipo (
      service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
      username TEXT NOT NULL UNIQUE,
      secret_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT,
      last_used_at INTEGER,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS site_access_aceptaciones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      service_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      version TEXT NOT NULL,
      texto TEXT NOT NULL,
      ip TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS site_cambios_cliente (
      service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
      at INTEGER NOT NULL
    );
  `);

  // --- Área de clientes (portal) ---
  // Claves `skp_` con las que la web pública habla con la API del portal; de
  // cada clave, enlace de acceso y salto (SSO) solo se guarda el hash SHA-256.
  db.exec(`
    CREATE TABLE IF NOT EXISTS portal_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT,
      last_used_at INTEGER,
      revoked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS portal_login_tokens (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL,
      key_id TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_portal_login_tokens_user ON portal_login_tokens(user_id, created_at);
    CREATE TABLE IF NOT EXISTS sso_tickets (
      id TEXT PRIMARY KEY,
      ticket_hash TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    );
  `);
  // El cliente avisa desde el Área de clientes de que ha hecho la transferencia.
  ensureColumn('workspace_invoices', 'transfer_notified_at', 'INTEGER');
  // Cuándo salió por correo hacia el cliente (el último envío correcto): el panel
  // dice «Enviada el…» o «Sin enviar» sin buscar en el registro de correo.
  ensureColumn('workspace_invoices', 'emailed_at', 'INTEGER');
  // --- fin del Área de clientes ---

  // --- Panel de Nubimio (clave de gestión) ---
  // Claves `skg_` con las que el panel de la web pública lleva el negocio, y
  // los accesos de un solo uso con los que un administrador entra en él. Como
  // en el Área de clientes, de cada secreto solo se guarda el hash SHA-256.
  db.exec(`
    CREATE TABLE IF NOT EXISTS gestion_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT,
      last_used_at INTEGER,
      revoked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS gestion_tickets (
      id TEXT PRIMARY KEY,
      ticket_hash TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS gestion_sessions (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      key_id TEXT NOT NULL REFERENCES gestion_keys(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      epoch INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);
  // --- fin del Panel de Nubimio ---

  // --- Presupuestos y solicitudes ---
  // Persona de contacto de la cuenta (la que acepta un presupuesto o se da de alta).
  ensureColumn('workspaces', 'contact_name', 'TEXT');
  ensureColumn('workspaces', 'contact_phone', 'TEXT');
  // Etiquetas con las que el operador clasifica a sus clientes (lista JSON; internas).
  ensureColumn('workspaces', 'tags', "TEXT NOT NULL DEFAULT '[]'");
  // Desde cuándo pide el cliente no recibir ofertas (`ofertas.ts`); NULL = no lo ha pedido.
  ensureColumn('workspaces', 'offers_rejected_at', 'INTEGER');
  // Cuándo leyó, al aceptar un presupuesto, que puede oponerse; NULL = no consta.
  ensureColumn('workspaces', 'offers_informed_at', 'INTEGER');
  // La etiqueta «sin ofertas» que ya estuviera puesta a mano pasa a la columna.
  stmt(`UPDATE workspaces SET offers_rejected_at = ? WHERE offers_rejected_at IS NULL AND lower(tags) LIKE '%"sin ofertas"%'`).run(now());
  // Presupuestos (no son documentos fiscales: serie propia PRE-<año>-<nnnn>). El
  // cliente ve siempre la última versión ENVIADA (`quote_versions`), nunca el
  // borrador en curso. Del enlace público se guarda el hash para buscarlo y el
  // secreto cifrado con una clave que vive fuera de la base (`quotes.ts`).
  db.exec(`
    CREATE TABLE IF NOT EXISTS quote_counters (
      year INTEGER PRIMARY KEY,
      next_seq INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS quotes (
      id TEXT PRIMARY KEY,
      number TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','changes_requested','accepted','rejected','expired','cancelled')),
      version INTEGER NOT NULL DEFAULT 0,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
      request_id TEXT,
      customer_name TEXT NOT NULL,
      contact_name TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      tax_id TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT 'ES',
      title TEXT NOT NULL,
      intro TEXT NOT NULL DEFAULT '',
      terms TEXT NOT NULL DEFAULT '',
      notes_internal TEXT NOT NULL DEFAULT '',
      lines TEXT NOT NULL DEFAULT '[]',
      discount_pct REAL NOT NULL DEFAULT 0,
      deposit_pct REAL NOT NULL DEFAULT 100,
      recurring_start TEXT NOT NULL DEFAULT 'on_accept' CHECK (recurring_start IN ('on_accept','on_payment','manual')),
      plan_id TEXT,
      valid_until INTEGER,
      currency TEXT NOT NULL DEFAULT 'EUR',
      public_token_hash TEXT UNIQUE,
      public_token_enc TEXT,
      sent_at INTEGER,
      viewed_at INTEGER,
      reminder_sent_at INTEGER,
      accepted_at INTEGER,
      acceptance TEXT,
      rejected_at INTEGER,
      reject_reason TEXT,
      expired_at INTEGER,
      cancelled_at INTEGER,
      paid_at INTEGER,
      transfer_notified_at INTEGER,
      deposit_invoice_id TEXT,
      balance_invoice_id TEXT,
      recurring_activated_at INTEGER,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_quotes_ws ON quotes(workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_quotes_status ON quotes(status, valid_until);
    CREATE TABLE IF NOT EXISTS quote_versions (
      quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
      version INTEGER NOT NULL,
      content TEXT NOT NULL,
      hash TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      PRIMARY KEY (quote_id, version)
    );
    CREATE TABLE IF NOT EXISTS quote_events (
      id TEXT PRIMARY KEY,
      quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
      ts INTEGER NOT NULL,
      type TEXT NOT NULL,
      actor TEXT NOT NULL,
      message TEXT,
      version INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_quote_events_quote ON quote_events(quote_id, ts);
    CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY,
      external_id TEXT UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('quote','change','support','other')),
      status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','in_progress','done','archived')),
      source TEXT NOT NULL CHECK (source IN ('web_form','portal','admin')),
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
      user_email TEXT,
      name TEXT NOT NULL,
      company TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      quote_id TEXT,
      notes TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_requests_ws ON requests(workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status, created_at);
  `);
  // Cuándo salió el correo que avisa a la administración; vacío, falta por
  // avisar. Las anteriores ya se avisaron: sin esto saldrían todas otra vez.
  if (ensureColumn('requests', 'aviso_at', 'INTEGER')) db.exec('UPDATE requests SET aviso_at = created_at');
  // Código que el cliente escribe en el asunto del correo con el que envía fotografías (`requests.ts`).
  ensureColumn('requests', 'referencia', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_requests_referencia ON requests(referencia) WHERE referencia IS NOT NULL');
  // Acuse de recibo a quien rellena el formulario: 'pendiente', 'enviado' u 'omitido'; vacío, no se pidió.
  ensureColumn('requests', 'acuse', 'TEXT');
  ensureColumn('requests', 'acuse_at', 'INTEGER');
  // El número que ve el cliente, «SOL-7K4Q» (`requests.ts`). Las anteriores a esto no tienen.
  ensureColumn('requests', 'numero', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_requests_numero ON requests(numero) WHERE numero IS NOT NULL');
  // Correo de «solicitud resuelta» (`cierresolicitud.ts`): 'pendiente', 'enviado' u 'omitido'; vacío, no toca.
  ensureColumn('requests', 'cierre', 'TEXT');
  ensureColumn('requests', 'cierre_at', 'INTEGER');
  db.exec("CREATE INDEX IF NOT EXISTS idx_requests_cierre ON requests(cierre, cierre_at) WHERE cierre = 'pendiente'");
  // La última vez que se contestó desde el panel (`respuestasolicitud.ts`).
  ensureColumn('requests', 'respondida_at', 'INTEGER');
  ensureColumn('requests', 'auto_quote_estado', 'TEXT');
  ensureColumn('requests', 'auto_quote_motivo', 'TEXT');
  // «Gestión de tienda» (`gestiontienda.ts`): cuántos cambios lleva, los incluidos ese mes, los de más que
  // aceptó pagar y a qué precio, el cargo que los cobra y cuándo se resolvió.
  ensureColumn('requests', 'tienda_cambios', 'INTEGER');
  ensureColumn('requests', 'tienda_incluidos', 'INTEGER');
  ensureColumn('requests', 'tienda_extra', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('requests', 'tienda_extra_cents', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('requests', 'tienda_cargo', 'TEXT');
  ensureColumn('requests', 'tienda_hecha_at', 'INTEGER');
  db.exec("CREATE INDEX IF NOT EXISTS idx_requests_auto_quote ON requests(created_at) WHERE auto_quote_estado='pendiente'");
  db.exec("CREATE INDEX IF NOT EXISTS idx_requests_acuse ON requests(acuse, acuse_at) WHERE acuse IS NOT NULL");
  db.exec('CREATE INDEX IF NOT EXISTS idx_requests_aviso ON requests(created_at) WHERE aviso_at IS NULL');
  // --- fin de Presupuestos y solicitudes ---

  seedDefaultPlans();
  // El orden importa: `migrateClientsToWorkspaces` es quien rellena
  // `projects.workspace_id`, y el backfill de atribución resuelve el titular del
  // consumo con un JOIN sobre esa columna. Al revés, una instalación que salte
  // desde antes de las cuentas escribiría NULL en todo el histórico y marcaría la
  // migración como hecha, perdiendo la atribución para siempre.
  migrateClientsToWorkspaces();
  backfillUsageAttribution();
  backfillDunningActor();
  // Después de la migración de clientes: los workspaces que crea también necesitan
  // su primer tramo de historial de plan.
  backfillPlanPeriods();
  releaseDeletedProjectRefs();
  // Del disco del servidor avisa ya solo «Pendiente»: la que dejara abierta el monitor no la cerraría nadie.
  stmt("UPDATE alerts SET resolved_at = ? WHERE type = 'host_disk' AND resolved_at IS NULL").run(now());
  formaDeCobroSinCobrar();
  mailwayLinksCompartidos();
  // Gateway de IA: dos proveedores y cobro por modelo (bloque propio al final).
  ensureAiGatewaySchema();
  // Registro del correo enviado a clientes (pieza «Correo a través de Mailway»).
  ensureMailSchema();
  // Registro de actividad por cuenta y servidores (bloque propio al final).
  ensureActividadSchema();
  // Gestión del cliente: enlaces para crear o restablecer la contraseña (bloque propio al final).
  ensureGestionClienteSchema();
  // Códigos de recuperación del acceso (bloque propio al final).
  ensureRecoveryCodesSchema();
  // Aprovisionamiento de lo que se vende en el catálogo (bloque propio al final).
  ensureProvisionSchema();
  // Catálogo por servicios: tipo «Correo» y servicio de cada producto (`catalogoesquema.ts`).
  ensureColumn('catalog_products', 'service_group', 'TEXT');
  ordenarCatalogoPorServicios(db);
  // Buzones contratados: los que da cada producto y los que paga cada cuota (`buzonescontratados.ts`).
  ensureColumn('catalog_products', 'mailboxes', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('catalog_products', 'extra_mailbox_product_id', 'TEXT REFERENCES catalog_products(id) ON DELETE SET NULL');
  ensureColumn('workspace_subscriptions', 'mailboxes', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('workspace_subscriptions', 'mailboxes_extra', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('workspace_subscriptions', 'mailboxes_extra_until', 'INTEGER');
  crearEsquemaBuzonesContratados(db);
  ensureQuoteStartSchema();
  // Vigilancia de los dominios de los servicios (bloque propio al final).
  ensureVigilanciaDominiosSchema();
  marcarOrigenGitExistente();
  // Cobro con tarjeta en curso sin conciliar (bloque propio al final).
  ensureCobroEnCursoSchema();
  // Alta automática de la web tras el pago: dominio, web y buzón (bloque propio al final).
  ensureAltaWebSchema();
  // Captación: oportunidades, bajas y claves `skc_` (bloque propio al final).
  ensureCaptacionSchema();
  // Encargos web: etapas, controles, minutos y claves `ske_` (`encargoswebesquema.ts`).
  crearEsquemaEncargosWeb(db);
  crearEsquemaMinutos(db);
  // Claves `ska_` de los agentes (`agentesesquema.ts`).
  crearEsquemaAgentes(db);
  // Claves `skl_` de alojamiento de los clientes (`alojamientoesquema.ts`).
  crearEsquemaAlojamiento(db);
  // Dominios que los clientes traen de otro proveedor (`trasladosesquema.ts`).
  crearEsquemaTraslados(db);
  // Si el registro ha aceptado el código, cuándo se envió, lo último que dijo el registrador, qué
  // se le ha escrito al cliente sobre ese código y la caducidad con la que se pidió.
  ensureColumn('traslados_entrada', 'codigo_estado', "TEXT NOT NULL DEFAULT 'comprobando'");
  ensureColumn('traslados_entrada', 'codigo_at', 'INTEGER');
  ensureColumn('traslados_entrada', 'registrador_estado', 'TEXT');
  // Los que ya estaban en curso recibieron al solicitarlo el correo para aceptar el traslado.
  if (ensureColumn('traslados_entrada', 'avisado', 'TEXT')) db.exec("UPDATE traslados_entrada SET avisado = 'aceptar' WHERE estado = 'en_curso' AND quote_id IS NULL");
  ensureColumn('traslados_entrada', 'caduca_ms', 'INTEGER');
  ensureColumn('traslados_entrada', 'historial_hasta', 'TEXT');
  ensureColumn('traslados_entrada', 'coste_cents', 'INTEGER NOT NULL DEFAULT 0');
  // La cuota a la que se le factura el año que el registrador renovó al trasladarlo (`cuotadominio.ts`).
  ensureColumn('traslados_entrada', 'anio_sub_id', 'TEXT');
  ensureColumn('traslados_entrada', 'aviso_intento_at', 'INTEGER');
  ensureColumn('traslados_entrada', 'via', 'TEXT');
  // Hasta ahora lo llevaban el correo de espera y el de aceptar el traslado: a quien no recibió ninguno, le falta.
  if (ensureColumn('traslados_entrada', 'aceptado_at', 'INTEGER')) {
    db.exec("UPDATE traslados_entrada SET aceptado_at = updated_at WHERE quote_id IS NULL AND (estado <> 'en_curso' OR avisado IN ('espera', 'aceptar'))");
  }
  // Formularios del panel de Nubimio ya enviados (`enviosgestion.ts`).
  crearEsquemaEnviosGestion(db);
  // Avisos a la administración cuyo correo aún no ha salido (`avisosporenviar.ts`).
  crearEsquemaAvisosPorEnviar(db);
  // Cuadre de los cobros de Stripe: comisión, neto e ingreso en el banco (bloque propio al final).
  ensureStripeCuadreSchema();
  // Cobros que el banco ha devuelto al cliente (`cobroretirado.ts`).
  crearEsquemaCobrosRetirados(db);

  // Renovaciones anuales: recordatorios, corte de la web y el correo por impago y renovación del dominio (bloque propio al final).
  ensureRenovacionesSchema();
  // WhatsApp de Nubimio: código de cliente, números, conversaciones, acciones y cola de salida (bloque propio al final).
  ensureWhatsappSchema();
  ensureWhatsappBandejaSchema();

  // Documentos aceptados al contratar: contrato de encargo y condiciones de dominios (bloque propio al final).
  ensureAceptacionesLegalesSchema();
  // Lo que falta tras aceptar un presupuesto: factura, confirmación y aviso (esquema en `confirmacionesesquema.ts`).
  crearEsquemaConfirmaciones(db);
  // Documentos y contratos de los clientes, con sus firmas (esquema en `documentosesquema.ts`).
  crearEsquemaDocumentos(db);
  ensureColumn('documentos', 'fin_uso_at', 'INTEGER');
  // Gastos y facturas recibidas (esquema en `gastosesquema.ts`).
  crearEsquemaGastos(db);
  // Recomendaciones entre clientes (esquema en `recomendacionesesquema.ts`).
  crearEsquemaRecomendaciones(db);
  // Tarjeta guardada con permiso del cliente y cobro de las renovaciones (esquema en `tarjetaguardadaesquema.ts`).
  crearEsquemaTarjetaGuardada(db);
  ensureColumn('tarjetas_guardadas', 'tipo', "TEXT NOT NULL DEFAULT 'card'");
  ensureColumn('tarjetas_guardadas', 'cuota', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('tarjetas_guardadas', 'cuota_precios', 'TEXT');
  ensureColumn('avisos_renovacion', 'baja_at', 'INTEGER');
  ensureColumn('avisos_renovacion', 'recordado_at', 'INTEGER');
  ensureColumn('tarjetas_guardadas', 'banco', 'TEXT');
  ensureColumn('tarjetas_guardadas', 'mandato', 'TEXT');
  ensureColumn('pending_charges', 'aceptado', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('pending_charges', 'precio_final', 'INTEGER NOT NULL DEFAULT 0');
  crearEsquemaAvisosBuzon(db);
  crearEsquemaPlazos(db);
  // Conversaciones del asistente con IA (esquema en `asistenteesquema.ts`).
  crearEsquemaAsistente(db);
  // Fotografías y textos que sube el cliente para su web (esquema en `contenidosesquema.ts`).
  crearEsquemaContenidos(db);
  // La declaración de un cambio solicitado por WhatsApp (`declaracioncambio.ts`): de qué solicitud, por dónde y desde qué número.
  ensureColumn('declaraciones_contenidos', 'solicitud_id', 'TEXT');
  ensureColumn('declaraciones_contenidos', 'canal', 'TEXT');
  ensureColumn('declaraciones_contenidos', 'numero', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_declaraciones_contenidos_solicitud ON declaraciones_contenidos(solicitud_id) WHERE solicitud_id IS NOT NULL');
  // Lo que vio la IA interna en cada imagen de un cambio (`cambiosweb.ts`): la huella y una palabra. Sin esto, pedirla otra vez sería otra oportunidad de que se equivocara.
  db.exec(`CREATE TABLE IF NOT EXISTS cambio_imagenes (
    solicitud_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    resultado TEXT NOT NULL,
    descripcion TEXT,
    at INTEGER NOT NULL,
    PRIMARY KEY (solicitud_id, sha256)
  )`);
  // Registros de los despliegues, en su tabla (esquema en `registrosdespliegueesquema.ts`).
  crearEsquemaRegistrosDespliegue(db);
  // Correos sueltos que se revisan antes de enviarlos (esquema en `correospreparadosesquema.ts`).
  crearEsquemaCorreosPreparados(db);
  // Lo que espera el «sí» de una persona (esquema en `aprobacionesesquema.ts`).
  crearEsquemaAprobaciones(db);

  // Exportaciones de los datos de una cuenta (RGPD 1, bloque propio al final).
  ensureExportacionesSchema();

  // Supresiones de los datos de una cuenta (RGPD 2, bloque propio al final).
  ensureSupresionesSchema();
  // El enlace del aviso de firma se borra al cambiar quien firma o la cuenta (necesita las tablas de las bajas).
  crearDisparadoresEnlaceFirma(db);

  // Transferencias recibidas en Qonto y su conciliación (bloque propio al final).
  ensureQontoSchema();
  // Verificación del móvil por SMS (verificacionmovil.ts).
  ensureSmsSchema();
  // Visitas de las webs alojadas: totales por día (visitas.ts).
  crearTablasDeVisitas(db);
  // Reseñas de Google: la ficha de cada web y los usos del día (resenasgoogle.ts).
  crearTablasDeResenas(db);
  // Siempre lo último: recorre tablas de todos los bloques de arriba.
  crearIndicesDeClaves(db);
}

/**
 * Los servicios de repositorio anteriores a `GitConfig.origenAdmin` siguen
 * pudiendo clonar con las credenciales globales: no hay forma de saber quién
 * fijó su repositorio y dejar de actualizar los despliegues que ya funcionan
 * sería peor. Se marcan todos como fijados por un administrador, una sola vez;
 * los que se creen después llevan la marca solo si los configura uno.
 */
function marcarOrigenGitExistente(): void {
  if (getSetting('migrations:git_origen_admin_v1') === 'done') return;
  db.transaction(() => {
    db.exec(`UPDATE services SET config = json_set(config, '$.origenAdmin', json('true')) WHERE type = 'git' AND json_valid(config)`);
    setSetting('migrations:git_origen_admin_v1', 'done');
  })();
}

/**
 * Crear un enlace de pago apuntaba «stripe» como forma de cobro antes de cobrar,
 * y el valor se conservaba si se pagaba por transferencia. La forma de cobro se
 * guarda al cobrar: se quita de las facturas pendientes. Una sola vez.
 */
function formaDeCobroSinCobrar(): void {
  if (getSetting('migrations:invoice_payment_method_v1') === 'done') return;
  db.transaction(() => {
    db.exec("UPDATE workspace_invoices SET payment_method = NULL WHERE payment_method = 'stripe' AND status IN ('draft', 'issued')");
    setSetting('migrations:invoice_payment_method_v1', 'done');
  })();
}

/**
 * Los proyectos de una misma cuenta comparten su cliente de Mailway, así que
 * `mailway_links` deja de tener un índice único por cliente (el normal lo crea
 * el esquema). Los vínculos que ya existían son de clientes que eran de un solo
 * proyecto: las credenciales de envío con el nombre de antes que haya en ellos
 * son suyas (`legacy_credentials`). Una sola vez, en una transacción.
 */
function mailwayLinksCompartidos(): void {
  if (getSetting('migrations:mailway_links_shared_v1') === 'done') return;
  db.transaction(() => {
    db.exec(`
      DROP INDEX IF EXISTS idx_mailway_links_client;
      UPDATE mailway_links SET legacy_credentials = 1;
    `);
    setSetting('migrations:mailway_links_shared_v1', 'done');
  })();
}

/**
 * Lo que dejaron los borrados de proyectos y servicios anteriores a la 0.36,
 * que solo borraban las filas: reservas de nombres que siguen apuntando a un
 * proyecto inexistente y alertas abiertas que nadie resolverá (el monitor solo
 * recorre servicios vivos). Mismo trato que el borrado actual
 * (`releaseProjectDnsReservations` y `closeAlertsFor`): las reservas pasan al
 * administrador y las alertas se cierran. Idempotente.
 */
function releaseDeletedProjectRefs(): void {
  if (getSetting('migrations:deleted_project_refs_v1') === 'done') return;
  const ts = now();
  db.transaction(() => {
    db.exec(`
      UPDATE cloudflare_dns_records SET project_id = NULL
       WHERE project_id IS NOT NULL AND project_id NOT IN (SELECT id FROM projects);
      UPDATE mailway_dns_reservas SET project_id = NULL
       WHERE project_id IS NOT NULL AND project_id NOT IN (SELECT id FROM projects);
    `);
    stmt(
      `UPDATE alerts SET resolved_at = COALESCE(resolved_at, ?), read_at = COALESCE(read_at, ?)
        WHERE (resolved_at IS NULL OR read_at IS NULL)
          AND ((project_id IS NOT NULL AND project_id NOT IN (SELECT id FROM projects))
            OR (service_id IS NOT NULL AND service_id NOT IN (SELECT id FROM services)))`,
    ).run(ts, ts);
    setSetting('migrations:deleted_project_refs_v1', 'done');
  })();
}

/**
 * Marca como cortadas «por morosidad» las claves y suscripciones que la versión
 * anterior suspendió sin dejar constancia de quién lo hizo. Sin esto,
 * `reviveDunningKeys` no las reconoce y una cuenta que paga queda reactivada a
 * medias: sin deuda pero con el servicio cortado. Solo toca las cuentas que están
 * efectivamente en mora, para no revivir un bloqueo manual ajeno al impago.
 */
function backfillDunningActor(): void {
  if (getSetting('migrations:dunning_actor_v1') === 'done') return;
  db.transaction(() => {
    db.exec(`
      UPDATE workspace_api_keys SET suspended_by = 'dunning'
       WHERE status = 'suspended' AND suspended_by IS NULL
         AND workspace_id IN (SELECT id FROM workspaces WHERE dunning_stage > 0 OR ai_suspended = 1);
      UPDATE workspace_subscriptions SET paused_by = 'dunning'
       WHERE status = 'paused' AND paused_by IS NULL
         AND workspace_id IN (SELECT id FROM workspaces WHERE dunning_stage > 0 OR ai_suspended = 1);
    `);
    setSetting('migrations:dunning_actor_v1', 'done');
  })();
}

/**
 * Rellena una sola vez el titular de las filas de consumo ya existentes, con el
 * JOIN que se usaba hasta ahora. Sin esto, el primer ciclo tras el despliegue
 * facturaría cero por todo el histórico anterior a la migración.
 */
function backfillUsageAttribution(): void {
  if (getSetting('migrations:usage_attribution_v1') === 'done') return;
  db.transaction(() => {
    db.exec(`
      UPDATE service_metrics_hourly SET workspace_id = (
        SELECT p.workspace_id FROM services s JOIN projects p ON p.id = s.project_id WHERE s.id = service_id
      ) WHERE workspace_id IS NULL;
      UPDATE usage_meter_hourly SET workspace_id = CASE
        WHEN subject_type = 'workspace' THEN subject_id
        ELSE (SELECT p.workspace_id FROM services s JOIN projects p ON p.id = s.project_id WHERE s.id = subject_id)
      END WHERE workspace_id IS NULL;
    `);
    // Solo se da por hecha cuando ya no queda ninguna fila sin titular resoluble:
    // así una instalación que se actualizó antes de tiempo lo reintenta al
    // arrancar, en vez de quedarse con el histórico sin atribuir para siempre.
    const pendientes = (stmt(
        `SELECT COUNT(*) AS c FROM service_metrics_hourly m
         WHERE m.workspace_id IS NULL
           AND EXISTS (SELECT 1 FROM services s JOIN projects p ON p.id = s.project_id
                        WHERE s.id = m.service_id AND p.workspace_id IS NOT NULL)`,
      )
      .get() as { c: number }).c;
    if (pendientes === 0) setSetting('migrations:usage_attribution_v1', 'done');
  })();
}

/**
 * Siembra un catálogo de planes por defecto la primera vez (tabla vacía). Son
 * un punto de partida editable, no una imposición: el admin los ajusta o crea
 * los suyos. Idempotente: si ya hay algún plan, no toca nada.
 */
function seedDefaultPlans(): void {
  const count = (stmt('SELECT COUNT(*) AS c FROM plans').get() as any).c as number;
  if (count > 0) return;
  // El modo de consumo lo pone el valor por defecto de la columna (`cerrado`).
  const base: Omit<PlanRow, 'id' | 'created_at' | 'consumption_mode' | 'cpu_ceiling' | 'memory_ceiling_mb' | 'overage_products'>[] = [
    {
      name: 'Arranque', slug: 'arranque', price_cents: 0, currency: 'EUR', interval: 'monthly',
      cpu_cores: 1, memory_mb: 1024, disk_mb: 10240, max_projects: 2, max_services: 6, max_members: 2,
      modules: JSON.stringify(['databases', 'dbconsole', 'metrics', 'domains', 'status_page']),
      is_default: 1, archived: 0, discount_pct: 0,
    },
    {
      name: 'Pro', slug: 'pro', price_cents: 2900, currency: 'EUR', interval: 'monthly',
      cpu_cores: 4, memory_mb: 8192, disk_mb: 51200, max_projects: 10, max_services: 30, max_members: 8,
      modules: JSON.stringify(['databases', 'dbconsole', 'backups', 'files', 'exec', 'metrics', 'replicas', 'domains', 'status_page', 'github', 'mail']),
      is_default: 0, archived: 0, discount_pct: 0,
    },
    {
      name: 'Escala', slug: 'escala', price_cents: 9900, currency: 'EUR', interval: 'monthly',
      cpu_cores: 16, memory_mb: 32768, disk_mb: 256000, max_projects: 50, max_services: 200, max_members: 25,
      modules: JSON.stringify(['databases', 'dbconsole', 'backups', 'files', 'exec', 'metrics', 'replicas', 'domains', 'status_page', 'github', 'mail']),
      is_default: 0, archived: 0, discount_pct: 0,
    },
  ];
  const ins = stmt(
    `INSERT INTO plans (id, name, slug, price_cents, currency, interval, cpu_cores, memory_mb, disk_mb, max_projects, max_services, max_members, modules, is_default, archived, created_at)
     VALUES (@id, @name, @slug, @price_cents, @currency, @interval, @cpu_cores, @memory_mb, @disk_mb, @max_projects, @max_services, @max_members, @modules, @is_default, @archived, @created_at)`,
  );
  const tx = db.transaction(() => {
    for (const p of base) ins.run({ ...p, id: id('pln'), created_at: now() });
  });
  tx();
}

/**
 * Migra el antiguo campo de texto `projects.client` a workspaces reales,
 * enlazando cada proyecto con el suyo. Una sola vez (flag en settings), e
 * idempotente por si acaso: agrupa por nombre de cliente (sin distinguir
 * mayúsculas ni espacios), reutiliza el workspace si ya existe y no reasigna
 * proyectos ya enlazados. Los proyectos sin cliente quedan sin asignar.
 */
function migrateClientsToWorkspaces(): void {
  if (getSetting('migrations:workspaces_v1') === 'done') return;
  const rows = stmt("SELECT id, client FROM projects WHERE client IS NOT NULL AND TRIM(client) <> '' AND workspace_id IS NULL")
    .all() as { id: string; client: string }[];
  const tx = db.transaction(() => {
    // Índice de workspaces existentes por nombre normalizado (evita duplicados en reejecución).
    const existing = new Map<string, string>();
    for (const w of stmt('SELECT id, name FROM workspaces').all() as { id: string; name: string }[]) {
      existing.set(w.name.trim().toLowerCase(), w.id);
    }
    for (const row of rows) {
      const name = row.client.trim();
      const key = name.toLowerCase();
      let wsId = existing.get(key);
      if (!wsId) {
        const ws = createWorkspaceRow(name, { ...MIGRATED_WORKSPACE_INIT });
        wsId = ws.id;
        existing.set(key, wsId);
      }
      stmt('UPDATE projects SET workspace_id = ? WHERE id = ?').run(wsId, row.id);
    }
    setSetting('migrations:workspaces_v1', 'done');
  });
  tx();
}

/** Añade la columna si falta. Devuelve true solo la vez que la crea. */
/**
 * Tiempo que cada cuota ha pasado sin prestarse (en pausa o cancelada) antes de volver:
 * el ciclo lo resta de lo que factura. `status_changed_at` solo guarda el último cambio,
 * y con él se cobraban días en pausa o se perdían días servidos.
 *
 * Lo anotan disparadores porque el estado se cambia desde varios sitios (impago,
 * panel, fin de contrato) y una vía sin anotar facturaría mal sin que nadie lo viera.
 */
function ensurePausasCuotaSchema(): void {
  // Todo o nada: con la tabla creada y sin rellenar, un apagado dejaría las pausas anteriores sin restar.
  db.transaction(() => {
    const existe = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pausas_cuota'").get();
    db.exec(`
      CREATE TABLE IF NOT EXISTS pausas_cuota (
        subscription_id TEXT NOT NULL REFERENCES workspace_subscriptions(id) ON DELETE CASCADE,
        desde INTEGER NOT NULL,
        hasta INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_pausas_cuota ON pausas_cuota(subscription_id);
      CREATE TRIGGER IF NOT EXISTS pausas_cuota_abre AFTER UPDATE OF status ON workspace_subscriptions
      WHEN OLD.status = 'active' AND NEW.status <> 'active' BEGIN
        INSERT INTO pausas_cuota (subscription_id, desde) VALUES (NEW.id, COALESCE(NEW.status_changed_at, NEW.cancelled_at, NEW.started_at));
      END;
      CREATE TRIGGER IF NOT EXISTS pausas_cuota_cierra AFTER UPDATE OF status ON workspace_subscriptions
      WHEN OLD.status <> 'active' AND NEW.status = 'active' BEGIN
        UPDATE pausas_cuota SET hasta = COALESCE(NEW.status_changed_at, desde) WHERE subscription_id = NEW.id AND hasta IS NULL;
        -- Un fin de contrato corregido en el momento conserva la fecha de antes: no ha habido pausa.
        DELETE FROM pausas_cuota WHERE subscription_id = NEW.id AND hasta <= desde;
      END;
    `);
    if (existe) return;
    // Lo anterior a esta tabla. De una cuota reanudada solo se sabe cuándo volvió: se factura desde entonces, como hasta ahora.
    db.exec(`
      INSERT INTO pausas_cuota (subscription_id, desde, hasta)
        SELECT id, started_at, status_changed_at FROM workspace_subscriptions WHERE status = 'active' AND status_changed_at > started_at;
      INSERT INTO pausas_cuota (subscription_id, desde)
        SELECT id, COALESCE(status_changed_at, cancelled_at, started_at) FROM workspace_subscriptions WHERE status <> 'active';
    `);
  })();
}

function ensureColumn(table: string, column: string, ddl: string): boolean {
  const cols = db.pragma(`table_info(${table})`) as { name: string }[];
  if (cols.some((c) => c.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  return true;
}

/**
 * Cierra la base de datos ordenadamente al apagar. Con WAL, cerrar hace el
 * checkpoint final: sin él, el `-wal` queda con escrituras que solo se
 * recuperan al abrir de nuevo, y un apagado seguido de una copia del fichero
 * se llevaría una base incompleta.
 */
export function closeDb(): void {
  stmtCache.clear();
  try {
    db.close();
  } catch {
    /* ya cerrada o nunca abierta */
  }
}

/** Reescribe la base sin sus páginas libres. Bloquea mientras dura: solo al arrancar (`borradoreal.ts`). */
export function compactarBase(): void {
  db.exec('VACUUM');
}

/** Pasa el registro de escritura (WAL) al fichero y lo vacía. false si alguien lo estaba leyendo. */
export function vaciarRegistroDeEscritura(): boolean {
  const [r] = db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[];
  return r?.busy === 0;
}

/** Filas cambiadas que ya se sabe que están en el disco (`asegurarEnDisco`). */
let filasEnDisco = 0;

/**
 * Espera a que todo lo guardado hasta ahora esté en el disco. Las escrituras
 * sueltas no esperan (`transaction`), pero lo que la API da por hecho no puede
 * llevárselo un corte de luz: la contraseña anterior volvería a valer, y una
 * clave revocada, también.
 */
export function asegurarEnDisco(): void {
  const { n } = stmt('SELECT total_changes() AS n').get() as { n: number };
  if (n === filasEnDisco) return;
  // Solo el registro de escritura: abrir y cerrar aquí la base o su `-shm` soltaría los bloqueos de SQLite.
  const registro = fs.openSync(`${db.name}-wal`, 'r');
  try {
    fs.fdatasyncSync(registro);
  } finally {
    fs.closeSync(registro);
  }
  filasEnDisco = n;
}

/** Lo que espera a que lo escrito quede guardado de verdad (`trasGuardar`). */
const trasElGuardado: (() => void)[] = [];

/**
 * Ejecuta varias escrituras de forma atómica (todo o nada). Al terminar están en
 * el disco: con `NORMAL`, un corte de luz se lleva lo último que se guardó, y
 * aquí van los cobros y los números de factura, de los que ya se ha respondido a
 * Stripe o al cliente. Las escrituras sueltas (métricas, contadores) no esperan.
 */
export function transaction<T>(fn: () => T): T {
  const antes = trasElGuardado.length;
  const primera = !db.inTransaction;
  let r: T;
  if (primera) db.pragma('synchronous = FULL');
  try {
    r = db.transaction(fn)();
  } catch (err) {
    // Se ha deshecho: lo que iba a seguirla tampoco ocurre.
    trasElGuardado.length = antes;
    throw err;
  } finally {
    if (primera) db.pragma('synchronous = NORMAL');
  }
  if (!db.inTransaction) for (const tarea of trasElGuardado.splice(0)) tarea();
  return r;
}

/**
 * Ejecuta `tarea` cuando lo escrito ya está guardado: al terminar la transacción
 * en curso o, si no hay ninguna, ahora mismo. Para lo que sale de la base (Docker,
 * Mailway, Stripe): empezarlo antes haría fuera algo que aún puede deshacerse
 * aquí. `tarea` no debe lanzar.
 */
export function trasGuardar(tarea: () => void): void {
  if (db.inTransaction) trasElGuardado.push(tarea);
  else tarea();
}

/** Servicios cuya `config` corrupta ya se ha avisado: una línea de log por fila, no una por lectura. */
const configCorruptaAvisada = new Set<string>();

function parseService(row: any): ServiceRow {
  let config: ServiceConfig;
  try {
    const parsed = JSON.parse(row.config);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('no es un objeto');
    config = parsed as ServiceConfig;
  } catch (err: any) {
    // Una sola fila ilegible (disco, edición a mano) no puede tumbar TODOS los
    // listados: el servicio se devuelve con config vacía y se avisa una vez.
    if (!configCorruptaAvisada.has(row.id)) {
      configCorruptaAvisada.add(row.id);
      console.warn(`[db] config ilegible en el servicio ${row.id} (${row.name ?? '?'}): ${err?.message || err}`);
    }
    config = {} as ServiceConfig;
  }
  return { ...row, config };
}

/**
 * Tamaño de los lotes de `IN (...)`. SQLite admite miles de variables por
 * sentencia, pero troceando nadie depende de ese límite ni de su versión.
 */
const IN_BATCH = 500;

function lotes<T>(items: T[], size = IN_BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ---------- users ----------
export function countUsers(): number {
  return (stmt('SELECT COUNT(*) AS c FROM users').get() as any).c;
}

export function createUser(
  email: string,
  passwordHash: string,
  role: UserRole = 'admin',
  workspaceId: string | null = null,
): UserRow {
  exigirCuentaViva(workspaceId);
  const row: UserRow = {
    id: id('usr'), email, password_hash: passwordHash, role, session_epoch: 0,
    created_at: now(), workspace_id: workspaceId,
  };
  stmt('INSERT INTO users (id, email, password_hash, role, workspace_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    row.id, row.email, row.password_hash, row.role, row.workspace_id, row.created_at,
  );
  return row;
}

/** Cambia el workspace al que pertenece un usuario (owner/member). null en admins. */
export function updateUserWorkspace(userId: string, workspaceId: string | null): void {
  exigirCuentaViva(workspaceId);
  transaction(() => {
    const antes = stmt('SELECT workspace_id FROM users WHERE id = ?').get(userId) as { workspace_id: string | null } | undefined;
    if (antes && antes.workspace_id !== workspaceId) retirarAccesosWebDe(userId, true);
    stmt('UPDATE users SET workspace_id = ? WHERE id = ?').run(workspaceId, userId);
  });
}

/**
 * Todos los proyectos deben pertenecer al workspace (para asignarlos a un
 * miembro). Vive aquí porque lo comprueban tanto la ficha de la cuenta como la
 * gestión de usuarios de la plataforma: una sola regla, no dos copias.
 */
export function projectsBelongToWorkspace(projectIds: string[], workspaceId: string): { ok: boolean; bad?: string } {
  for (const pid of projectIds) {
    const project = getProject(pid);
    if (!project || project.workspace_id !== workspaceId) return { ok: false, bad: pid };
  }
  return { ok: true };
}

/** Sub-usuarios (owner/member) de un workspace, en orden de alta. */
export function listWorkspaceUsers(workspaceId: string): UserRow[] {
  return stmt('SELECT * FROM users WHERE workspace_id = ? ORDER BY created_at ASC')
    .all(workspaceId) as UserRow[];
}

export function countWorkspaceMembers(workspaceId: string): number {
  return (stmt('SELECT COUNT(*) AS c FROM users WHERE workspace_id = ?').get(workspaceId) as any).c;
}

export function listUsers(): UserRow[] {
  return stmt('SELECT * FROM users ORDER BY created_at ASC').all() as UserRow[];
}

export function countAdmins(): number {
  return (stmt("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get() as any).c;
}

export function updateUserRole(userId: string, role: UserRole): void {
  stmt('UPDATE users SET role = ? WHERE id = ?').run(role, userId);
}

export function deleteUser(userId: string): void {
  transaction(() => {
    retirarAccesosWebDe(userId, true);
    stmt('DELETE FROM users WHERE id = ?').run(userId);
  });
}

/** La revocación dura lo mismo que la sesión; no se guarda su credencial. */
export function revokeBrowserSession(sessionHash: string, userId: string, expiresAt: number): void {
  transaction(() => {
    pruneRevokedBrowserSessions();
    stmt('INSERT OR IGNORE INTO revoked_browser_sessions (session_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(sessionHash, userId, expiresAt);
  });
}

export function browserSessionRevoked(sessionHash: string): boolean {
  return Boolean(stmt('SELECT 1 FROM revoked_browser_sessions WHERE session_hash = ? AND expires_at > ?').get(sessionHash, now()));
}

export function pruneRevokedBrowserSessions(): void {
  stmt('DELETE FROM revoked_browser_sessions WHERE expires_at <= ?').run(now());
}

// ---------- workspaces por usuario ----------
export function listUserProjectIds(userId: string): string[] {
  return (stmt('SELECT project_id FROM user_projects WHERE user_id = ?').all(userId) as any[])
    .map((r) => r.project_id);
}

export function setUserProjects(userId: string, projectIds: string[]): void {
  const del = stmt('DELETE FROM user_projects WHERE user_id = ?');
  const ins = stmt('INSERT OR IGNORE INTO user_projects (user_id, project_id) VALUES (?, ?)');
  const tx = db.transaction(() => {
    del.run(userId);
    for (const pid of projectIds) ins.run(userId, pid);
  });
  tx();
}

export function userHasProject(userId: string, projectId: string): boolean {
  return !!stmt('SELECT 1 FROM user_projects WHERE user_id = ? AND project_id = ?').get(userId, projectId);
}

/** Elimina todas las asignaciones de un proyecto (al reasignarlo de workspace, para no dejar accesos colgando). */
export function clearProjectMemberships(projectId: string): void {
  stmt('DELETE FROM user_projects WHERE project_id = ?').run(projectId);
}

// ---------- passkeys ----------
export function insertPasskey(row: Omit<PasskeyRow, 'id' | 'created_at' | 'last_used_at'>): PasskeyRow {
  const full: PasskeyRow = { ...row, id: id('pky'), created_at: now(), last_used_at: null };
  stmt(
    `INSERT INTO passkeys (id, user_id, credential_id, public_key, counter, transports, device_type, backed_up, rp_id, name, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(full.id, full.user_id, full.credential_id, full.public_key, full.counter, full.transports, full.device_type, full.backed_up, full.rp_id, full.name, full.created_at, full.last_used_at);
  return full;
}

export function listPasskeys(userId: string): PasskeyRow[] {
  return stmt('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at ASC').all(userId) as PasskeyRow[];
}

export function countPasskeys(userId: string): number {
  return (stmt('SELECT COUNT(*) AS c FROM passkeys WHERE user_id = ?').get(userId) as any).c;
}

export function getPasskeyByCredentialId(credentialId: string): PasskeyRow | undefined {
  return stmt('SELECT * FROM passkeys WHERE credential_id = ?').get(credentialId) as PasskeyRow | undefined;
}

export function touchPasskey(passkeyId: string, counter: number): void {
  stmt('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?').run(counter, now(), passkeyId);
}

export function deletePasskey(passkeyId: string, userId: string): boolean {
  return stmt('DELETE FROM passkeys WHERE id = ? AND user_id = ?').run(passkeyId, userId).changes > 0;
}

// ---------- tokens de API ----------
export function insertApiToken(row: Omit<ApiTokenRow, 'id' | 'created_at' | 'last_used_at'>): ApiTokenRow {
  const full: ApiTokenRow = { ...row, id: id('tok'), created_at: now(), last_used_at: null };
  stmt(
    `INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, created_at, last_used_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(full.id, full.user_id, full.name, full.token_hash, full.prefix, full.created_at, full.last_used_at, full.expires_at);
  return full;
}

export function listApiTokens(userId: string): ApiTokenRow[] {
  return stmt('SELECT * FROM api_tokens WHERE user_id = ? ORDER BY created_at ASC').all(userId) as ApiTokenRow[];
}

export function countApiTokens(userId: string): number {
  return (stmt('SELECT COUNT(*) AS c FROM api_tokens WHERE user_id = ?').get(userId) as any).c;
}

export function getApiTokenByHash(tokenHash: string): ApiTokenRow | undefined {
  return stmt('SELECT * FROM api_tokens WHERE token_hash = ?').get(tokenHash) as ApiTokenRow | undefined;
}

export function touchApiToken(tokenId: string): void {
  stmt('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now(), tokenId);
}

export function deleteApiToken(tokenId: string, userId: string): boolean {
  return stmt('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(tokenId, userId).changes > 0;
}

export function getApiToken(tokenId: string): ApiTokenRow | undefined {
  return stmt('SELECT * FROM api_tokens WHERE id = ?').get(tokenId) as ApiTokenRow | undefined;
}

/**
 * Revoca todos los tokens de API, las llaves de acceso y los códigos de
 * recuperación de un usuario. Cambiar la contraseña solo cierra las sesiones
 * (epoch): un token `sky_`, una llave de acceso o un código de recuperación
 * de quien robó la cuenta seguirían valiendo.
 */
export function revocarCredencialesDeUsuario(userId: string): { tokens: number; llaves: number; codigos: number } {
  return db.transaction(() => {
    // Las claves de alojamiento que creó: quien tuviera la sesión pudo quedarse con una. Revocadas, no borradas: el cliente las ve.
    stmt('UPDATE alojamiento_keys SET revoked_at = ? WHERE created_by = ? AND revoked_at IS NULL').run(now(), userId);
    // Las sesiones del panel de Nubimio ya caen con el epoch; se borran para no dejar rastro.
    stmt('DELETE FROM gestion_sessions WHERE user_id = ?').run(userId);
    return {
      tokens: stmt('DELETE FROM api_tokens WHERE user_id = ?').run(userId).changes,
      llaves: stmt('DELETE FROM passkeys WHERE user_id = ?').run(userId).changes,
      codigos: stmt('DELETE FROM recovery_codes WHERE user_id = ?').run(userId).changes,
    };
  })();
}

/** Revoca un token sea de quien sea: solo para la terminal del servidor (`tools/token.ts`). */
export function deleteApiTokenById(tokenId: string): boolean {
  return stmt('DELETE FROM api_tokens WHERE id = ?').run(tokenId).changes > 0;
}

export function getUserByEmail(email: string): UserRow | undefined {
  return stmt('SELECT * FROM users WHERE email = ?').get(email) as UserRow | undefined;
}

export function getUser(userId: string): UserRow | undefined {
  return stmt('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined;
}

/**
 * Actualiza las credenciales de una persona y su ciclo de acceso en una
 * transacción. Con `primera` (quien estrena su contraseña) no se corta nada más.
 */
export function updateUserPassword(userId: string, passwordHash: string, opciones: { primera?: boolean } = {}): void {
  transaction(() => {
    stmt('UPDATE users SET password_hash = ?, session_epoch = session_epoch + 1 WHERE id = ?').run(passwordHash, userId);
    if (!opciones.primera) retirarAccesosWebDe(userId);
    const t = now();
    // Mantiene las filas a efectos de auditoría y de los topes de emisión existentes.
    stmt('UPDATE portal_login_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(t, userId);
    stmt('UPDATE sso_tickets SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(t, userId);
    stmt('UPDATE gestion_tickets SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(t, userId);
    stmt('UPDATE password_links SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(t, userId);
  });
}

// ---------- settings ----------
export function getSetting(key: string): string | null {
  const row = stmt('SELECT value FROM settings WHERE key = ?').get(key) as any;
  return row ? row.value : null;
}

export function setSetting(key: string, value: string | null): void {
  if (value === null || value === '') {
    stmt('DELETE FROM settings WHERE key = ?').run(key);
  } else {
    stmt(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, value);
  }
}

// ---------- projects ----------
/** Identificador y fecha de creación de una fila que ya existía en otro servidor. */
export type Identidad = { id: string; created_at: number };

export function createProject(
  name: string,
  slug: string,
  client: string | null = null,
  workspaceId: string | null = null,
  /** Solo al traer un proyecto de otro servidor (`trasladoproyecto.ts`): conserva los suyos. */
  identidad: Identidad = { id: id('prj'), created_at: now() },
): ProjectRow {
  exigirCuentaViva(workspaceId);
  const row: ProjectRow = {
    ...identidad, name, slug, client, workspace_id: workspaceId,
    status_token: null, status_enabled: 0, status_notice: null,
  };
  stmt('INSERT INTO projects (id, name, slug, client, workspace_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    row.id, row.name, row.slug, row.client, row.workspace_id, row.created_at,
  );
  return row;
}

/** Proyectos de un workspace (para cuota agregada y listados del cliente). */
export function listWorkspaceProjects(workspaceId: string): ProjectRow[] {
  return stmt('SELECT * FROM projects WHERE workspace_id = ? ORDER BY created_at DESC')
    .all(workspaceId) as ProjectRow[];
}

export function countWorkspaceProjects(workspaceId: string): number {
  return (stmt('SELECT COUNT(*) AS c FROM projects WHERE workspace_id = ?').get(workspaceId) as any).c;
}

/**
 * Asigna (o desasigna) un proyecto a un workspace y mantiene el reflejo
 * denormalizado `client` que usa la agrupación por empresa de la UI.
 */
export function setProjectWorkspace(projectId: string, workspaceId: string | null, clientName: string | null): void {
  exigirCuentaViva(workspaceId);
  db.transaction(() => {
    const antes = stmt('SELECT workspace_id FROM projects WHERE id = ?').get(projectId) as { workspace_id: string | null } | undefined;
    // La web pasa a otra cuenta: las contraseñas que tenía la anterior dejan de servir.
    if (antes?.workspace_id && antes.workspace_id !== workspaceId) retirarAccesosWeb({ projectId });
    stmt('UPDATE projects SET workspace_id = ?, client = ? WHERE id = ?').run(workspaceId, clientName, projectId);
    if (!workspaceId) return;
    // El alta normal crea el proyecto SIN cuenta, despliega los servicios y asigna
    // el cliente días después: durante ese tiempo los cubos horarios se escriben
    // con `workspace_id` NULL y ese consumo no se facturaba nunca. Al asignar la
    // cuenta se adopta el consumo aún SIN TITULAR de sus servicios. El filtro
    // `workspace_id IS NULL` es lo que impide que una reasignación entre cuentas
    // se lleve consigo el consumo ya atribuido (y ya facturado) a la anterior.
    stmt(
      `UPDATE service_metrics_hourly SET workspace_id = ?
       WHERE workspace_id IS NULL AND service_id IN (SELECT id FROM services WHERE project_id = ?)`,
    ).run(workspaceId, projectId);
    stmt(
      `UPDATE usage_meter_hourly SET workspace_id = ?
       WHERE workspace_id IS NULL AND subject_type = 'service'
         AND subject_id IN (SELECT id FROM services WHERE project_id = ?)`,
    ).run(workspaceId, projectId);
  })();
}

export function listProjects(): ProjectRow[] {
  return stmt('SELECT * FROM projects ORDER BY created_at DESC').all() as ProjectRow[];
}

export function getProject(projectId: string): ProjectRow | undefined {
  return stmt('SELECT * FROM projects WHERE id = ?').get(projectId) as ProjectRow | undefined;
}

/**
 * ¿Está cogido el slug? También los reservados (`PROJECT_SLUGS_RESERVADOS`):
 * quien crea un proyecto con ese nombre recibe el siguiente libre («edge-2»),
 * como si ya existiera uno.
 */
export function projectSlugExists(slug: string): boolean {
  return PROJECT_SLUGS_RESERVADOS.has(slug) || !!stmt('SELECT 1 FROM projects WHERE slug = ?').get(slug);
}

export function updateProjectMeta(projectId: string, name: string, client: string | null): void {
  stmt('UPDATE projects SET name = ?, client = ? WHERE id = ?').run(name, client, projectId);
}

export function deleteProject(projectId: string): void {
  stmt('DELETE FROM projects WHERE id = ?').run(projectId);
}

// ---------- página de estado pública ----------
export function getProjectByStatusToken(token: string): ProjectRow | undefined {
  return stmt('SELECT * FROM projects WHERE status_token = ? AND status_enabled = 1')
    .get(token) as ProjectRow | undefined;
}

export function setProjectStatusPage(projectId: string, enabled: boolean, token?: string | null): void {
  if (token !== undefined) {
    stmt('UPDATE projects SET status_enabled = ?, status_token = ? WHERE id = ?')
      .run(enabled ? 1 : 0, token, projectId);
  } else {
    stmt('UPDATE projects SET status_enabled = ? WHERE id = ?').run(enabled ? 1 : 0, projectId);
  }
}

/** Aviso de mantenimiento que se muestra como banner en la página de estado. */
export function setProjectStatusNotice(projectId: string, notice: string | null): void {
  stmt('UPDATE projects SET status_notice = ? WHERE id = ?').run(notice, projectId);
}

// ---------- histórico de disponibilidad ----------
/** Registra una muestra del monitor (una por servicio y tick) agregada por hora. */
export function recordUptimeSample(serviceId: string, up: boolean): void {
  const hour = Math.floor(now() / 3_600_000);
  stmt(
    `INSERT INTO uptime_hourly (service_id, hour, up, total) VALUES (?, ?, ?, 1)
     ON CONFLICT(service_id, hour) DO UPDATE SET up = up + excluded.up, total = total + 1`,
  ).run(serviceId, hour, up ? 1 : 0);
}

/** Disponibilidad acumulada de las últimas `hours` horas: NULL si no hay datos. */
export function uptimePercent(serviceId: string, hours: number): number | null {
  const from = Math.floor(now() / 3_600_000) - hours;
  const row = stmt('SELECT SUM(up) AS up, SUM(total) AS total FROM uptime_hourly WHERE service_id = ? AND hour > ?')
    .get(serviceId, from) as { up: number | null; total: number | null };
  if (!row.total) return null;
  return Math.round(((row.up ?? 0) / row.total) * 10000) / 100;
}

/**
 * `uptimePercent` para muchos servicios en una consulta (misma semántica: null
 * sin muestras). Las vistas globales lo pedían servicio a servicio en cada
 * sondeo; con N servicios eran N consultas cada pocos segundos.
 */
export function uptimePercentBatch(serviceIds: string[], hours: number): Map<string, number | null> {
  const from = Math.floor(now() / 3_600_000) - hours;
  const out = new Map<string, number | null>();
  for (const sid of serviceIds) out.set(sid, null);
  for (const lote of lotes([...out.keys()])) {
    const rows = stmt(
        `SELECT service_id, SUM(up) AS up, SUM(total) AS total FROM uptime_hourly
          WHERE service_id IN (${lote.map(() => '?').join(',')}) AND hour > ? GROUP BY service_id`,
      )
      .all(...lote, from) as { service_id: string; up: number | null; total: number | null }[];
    for (const r of rows) {
      if (!r.total) continue;
      out.set(r.service_id, Math.round(((r.up ?? 0) / r.total) * 10000) / 100);
    }
  }
  return out;
}

/** Disponibilidad por día (UTC) de los últimos `days` días, para las barras de la página de estado. */
export function uptimeDaily(serviceId: string, days: number): { day: number; up: number; total: number }[] {
  const fromHour = Math.floor(now() / 3_600_000) - days * 24;
  return stmt(
      `SELECT (hour / 24) AS day, SUM(up) AS up, SUM(total) AS total
       FROM uptime_hourly WHERE service_id = ? AND hour > ? GROUP BY day ORDER BY day ASC`,
    )
    .all(serviceId, fromHour) as { day: number; up: number; total: number }[];
}

/** Borra el histórico de disponibilidad viejo y el de servicios eliminados. */
export function pruneUptime(keepDays = 92): void {
  const cutoff = Math.floor(now() / 3_600_000) - keepDays * 24;
  stmt('DELETE FROM uptime_hourly WHERE hour < ?').run(cutoff);
  stmt('DELETE FROM uptime_hourly WHERE service_id NOT IN (SELECT id FROM services)').run();
}

// ---------- histórico de consumo (CPU/RAM/red/disco) ----------
/**
 * Acumula una muestra de consumo de un servicio en su cubo horario. Las sumas
 * dividen luego entre `samples` para la media; los máximos guardan el pico real
 * de la hora, que una media aplasta y es justo lo que delata un problema.
 */
export function recordServiceMetrics(serviceId: string, s: ServiceMetricSample, workspaceId: string | null = null): void {
  const hour = Math.floor(now() / 3_600_000);
  const cpuNs = s.cpuNsDelta ?? 0;
  const memByteS = s.memByteSeconds ?? 0;
  // `workspace_id` solo se fija al CREAR el cubo: el titular de una hora ya
  // empezada no cambia a media hora. Una reasignación de proyecto surte efecto
  // desde el cubo siguiente (granularidad de una hora, la del propio medidor).
  //
  // `cpu_ns` y `mem_byte_s` son el consumo real del cubo (ver `monitor.ts`). Un
  // cubo que ya tenía muestras sin ellas (empezó con la versión anterior) se
  // queda en NULL: mezclar media hora de cada medida lo dejaría corto.
  stmt(
    `INSERT INTO service_metrics_hourly
       (service_id, hour, workspace_id, samples, cpu_sum, cpu_max, mem_sum, mem_max, mem_limit_last, net_rx, net_tx, cpu_ns, mem_byte_s)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(service_id, hour) DO UPDATE SET
       cpu_ns = CASE WHEN cpu_ns IS NULL AND samples > 0 THEN NULL ELSE COALESCE(cpu_ns, 0) + excluded.cpu_ns END,
       mem_byte_s = CASE WHEN mem_byte_s IS NULL AND samples > 0 THEN NULL ELSE COALESCE(mem_byte_s, 0) + excluded.mem_byte_s END,
       samples = samples + 1,
       cpu_sum = cpu_sum + excluded.cpu_sum,
       cpu_max = MAX(cpu_max, excluded.cpu_max),
       mem_sum = mem_sum + excluded.mem_sum,
       mem_max = MAX(mem_max, excluded.mem_max),
       mem_limit_last = excluded.mem_limit_last,
       net_rx = net_rx + excluded.net_rx,
       net_tx = net_tx + excluded.net_tx,
       workspace_id = COALESCE(workspace_id, excluded.workspace_id)`,
  ).run(serviceId, hour, workspaceId, s.cpuPercent, s.cpuPercent, s.memUsage, s.memUsage, s.memLimit, s.netRxDelta, s.netTxDelta, cpuNs, memByteS);
}

/** Registra la foto de disco de un servicio en el cubo horario actual (sobrescribe). */
export function recordServiceDisk(serviceId: string, totalBytes: number, workspaceId: string | null = null): void {
  const hour = Math.floor(now() / 3_600_000);
  stmt(
    // Nace con la medida real a cero: si no, el cubo que abre la foto de disco
    // se quedaría para siempre con la fórmula antigua.
    `INSERT INTO service_metrics_hourly (service_id, hour, workspace_id, disk_last, cpu_ns, mem_byte_s) VALUES (?, ?, ?, ?, 0, 0)
     ON CONFLICT(service_id, hour) DO UPDATE SET
       disk_last = excluded.disk_last,
       workspace_id = COALESCE(workspace_id, excluded.workspace_id)`,
  ).run(serviceId, hour, workspaceId, totalBytes);
}

/** Acumula una muestra de carga y RAM del host en su cubo horario. */
export function recordHostMetrics(load: number, memUsed: number, memTotal: number): void {
  const hour = Math.floor(now() / 3_600_000);
  stmt(
    `INSERT INTO host_metrics_hourly
       (hour, samples, load_sum, load_max, mem_used_sum, mem_used_max, mem_total_last)
     VALUES (?, 1, ?, ?, ?, ?, ?)
     ON CONFLICT(hour) DO UPDATE SET
       samples = samples + 1,
       load_sum = load_sum + excluded.load_sum,
       load_max = MAX(load_max, excluded.load_max),
       mem_used_sum = mem_used_sum + excluded.mem_used_sum,
       mem_used_max = MAX(mem_used_max, excluded.mem_used_max),
       mem_total_last = excluded.mem_total_last`,
  ).run(hour, load, load, memUsed, memUsed, memTotal);
}

/** Registra la foto de disco del host en el cubo horario actual (sobrescribe). */
export function recordHostDisk(diskUsed: number, diskTotal: number): void {
  const hour = Math.floor(now() / 3_600_000);
  stmt(
    `INSERT INTO host_metrics_hourly (hour, disk_used_last, disk_total_last) VALUES (?, ?, ?)
     ON CONFLICT(hour) DO UPDATE SET disk_used_last = excluded.disk_used_last, disk_total_last = excluded.disk_total_last`,
  ).run(hour, diskUsed, diskTotal);
}

/** Filas horarias del histórico de un servicio de las últimas `hours` horas (orden ascendente). */
export function serviceMetricsRange(serviceId: string, hours: number): ServiceMetricHour[] {
  const from = Math.floor(now() / 3_600_000) - hours;
  return stmt('SELECT * FROM service_metrics_hourly WHERE service_id = ? AND hour > ? ORDER BY hour ASC')
    .all(serviceId, from) as ServiceMetricHour[];
}

/** Filas horarias del histórico del host de las últimas `hours` horas (orden ascendente). */
export function hostMetricsRange(hours: number): HostMetricHour[] {
  const from = Math.floor(now() / 3_600_000) - hours;
  return stmt('SELECT * FROM host_metrics_hourly WHERE hour > ? ORDER BY hour ASC')
    .all(from) as HostMetricHour[];
}

/**
 * Poda el histórico de consumo viejo. NO se borran las filas de servicios
 * eliminados: son consumo real que puede estar aún sin facturar, y borrarlas
 * hacía que quien borrase un servicio a fin de mes no pagara lo consumido. Caducan
 * igual por antigüedad (`keepDays`), muy por encima de cualquier ciclo.
 */
export function pruneMetrics(keepDays = 90): void {
  const cutoff = Math.floor(now() / 3_600_000) - keepDays * 24;
  stmt('DELETE FROM service_metrics_hourly WHERE hour < ?').run(cutoff);
  stmt('DELETE FROM host_metrics_hourly WHERE hour < ?').run(cutoff);
  stmt('DELETE FROM workspace_quota_hourly WHERE hour < ?').run(cutoff);
  stmt('DELETE FROM usage_meter_hourly WHERE hour < ?').run(cutoff);
  stmt('DELETE FROM usage_events WHERE ts < ?').run(cutoff * 3_600_000);
  stmt('DELETE FROM ai_usage_events WHERE ts < ?').run(cutoff * 3_600_000);
  pruneResolvedAlerts();
  pruneRevokedBrowserSessions();
}

/**
 * Alertas resueltas que se conservan. Cubre de sobra la ventana que enseña
 * cualquier vista (la página de estado mira 7 días hacia atrás); más allá solo
 * engordaban una tabla que se consulta en cada refresco del panel. Las abiertas
 * no caducan nunca: siguen siendo un problema hasta que alguien las resuelve.
 */
const ALERTAS_RESUELTAS_DIAS = 90;

function pruneResolvedAlerts(): void {
  const cutoff = now() - ALERTAS_RESUELTAS_DIAS * 86_400_000;
  stmt('DELETE FROM alerts WHERE resolved_at IS NOT NULL AND resolved_at < ?').run(cutoff);
}

// ---------- services ----------
/**
 * Guardas del tope de la cuenta (`tope.ts`). Se llaman aquí, en el único sitio
 * por el que pasa todo alta y toda edición de un servicio, para que ningún
 * camino (panel, plantillas, importación, API) se las salte. Pueden completar
 * la configuración (límites por defecto) o lanzar un error 409.
 */
export interface GuardaServicios {
  alCrear(projectId: string, type: ServiceType, cfg: ServiceConfig): void;
  alActualizar(serviceId: string, cfg: ServiceConfig): void;
}
let guardaServicios: GuardaServicios | null = null;
export function setGuardaServicios(g: GuardaServicios | null): void {
  guardaServicios = g;
}

export function createService(
  projectId: string,
  name: string,
  slug: string,
  type: ServiceType,
  cfg: ServiceConfig,
  /** Como en `createProject`: los volúmenes, las imágenes y el historial llevan el id del servicio. */
  identidad: Identidad = { id: id('svc'), created_at: now() },
): ServiceRow {
  guardaServicios?.alCrear(projectId, type, cfg);
  if (nombreDockerOcupado(projectId, slug)) {
    throw Object.assign(new Error('Ya hay un servicio con un nombre equivalente en el servidor. Elige otro nombre.'), { statusCode: 409 });
  }
  // Toda web nueva mide sus visitas sin que nadie lo active (visitas.ts).
  if (type !== 'database' && (cfg as { visitas?: unknown }).visitas === undefined) cfg = { ...cfg, visitas: 'auto' } as ServiceConfig;
  const row = { ...identidad, project_id: projectId, name, slug, type, config: cfg };
  stmt(
    'INSERT INTO services (id, project_id, name, slug, type, config, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(row.id, row.project_id, row.name, row.slug, row.type, JSON.stringify(cfg), row.created_at);
  return row as ServiceRow;
}

export function listServices(projectId: string): ServiceRow[] {
  return (stmt('SELECT * FROM services WHERE project_id = ? ORDER BY created_at ASC').all(projectId) as any[])
    .map(parseService);
}

/**
 * Servicios de varios proyectos de una vez, agrupados por proyecto (todo
 * proyecto pedido tiene entrada, vacía si no tiene servicios). Los listados
 * globales llamaban a `listServices` por proyecto en cada sondeo.
 */
export function listServicesForProjects(projectIds: string[]): Map<string, ServiceRow[]> {
  const out = new Map<string, ServiceRow[]>();
  for (const pid of projectIds) out.set(pid, []);
  for (const lote of lotes([...out.keys()])) {
    const rows = stmt(
        `SELECT * FROM services WHERE project_id IN (${lote.map(() => '?').join(',')}) ORDER BY created_at ASC`,
      )
      .all(...lote) as any[];
    for (const row of rows) out.get(row.project_id)?.push(parseService(row));
  }
  return out;
}

export function getService(serviceId: string): ServiceRow | undefined {
  const row = stmt('SELECT * FROM services WHERE id = ?').get(serviceId) as any;
  return row ? parseService(row) : undefined;
}

export function serviceSlugExists(projectId: string, slug: string): boolean {
  return !!stmt('SELECT 1 FROM services WHERE project_id = ? AND slug = ?').get(projectId, slug);
}

/**
 * ¿Otro servicio, de cualquier proyecto, usaría ese nombre en Docker? Sin esto, el despliegue de uno
 * sustituye el contenedor del otro y comparten volumen, aunque sean de cuentas distintas.
 */
export function nombreDockerOcupado(projectId: string, slug: string): boolean {
  const proyecto = getProject(projectId);
  if (!proyecto) return false;
  const base = nombreBaseDocker(proyecto.slug, slug);
  const filas = stmt('SELECT s.project_id AS id, p.slug AS p, s.slug AS s FROM services s JOIN projects p ON p.id = s.project_id')
    .all() as { id: string; p: string; s: string }[];
  return filas.some((f) => !(f.id === projectId && f.s === slug) && nombresDockerChocan(base, nombreBaseDocker(f.p, f.s)));
}

/** Slug libre en el proyecto para un servicio con ese nombre (`web`, `web-2`…). */
export function uniqueServiceSlug(projectId: string, name: string): string {
  const base = slugify(name);
  let slug = base;
  let i = 2;
  while (serviceSlugExists(projectId, slug) || nombreDockerOcupado(projectId, slug)) slug = `${base}-${i++}`;
  return slug;
}

/** Marca (o borra) que el servicio fue detenido adrede por una persona. */
export function setServiceStopped(serviceId: string, stopped: boolean): void {
  stmt('UPDATE services SET stopped_at = ? WHERE id = ?').run(stopped ? now() : null, serviceId);
}

export function updateService(serviceId: string, name: string, cfg: ServiceConfig): void {
  guardaServicios?.alActualizar(serviceId, cfg);
  stmt('UPDATE services SET name = ?, config = ? WHERE id = ?').run(name, JSON.stringify(cfg), serviceId);
}

export function deleteService(serviceId: string): void {
  stmt('DELETE FROM services WHERE id = ?').run(serviceId);
}

// ---------- env vars ----------
export function getEnv(serviceId: string): Record<string, string> {
  const rows = stmt('SELECT key, value FROM env_vars WHERE service_id = ? ORDER BY key').all(serviceId) as any[];
  const out: Record<string, string> = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

export function setEnv(serviceId: string, vars: Record<string, string>): void {
  const del = stmt('DELETE FROM env_vars WHERE service_id = ?');
  const ins = stmt('INSERT INTO env_vars (service_id, key, value) VALUES (?, ?, ?)');
  const tx = db.transaction(() => {
    del.run(serviceId);
    for (const [k, v] of Object.entries(vars)) ins.run(serviceId, k, v);
  });
  tx();
}

/**
 * Aplica solo los cambios de quien edita (`set` y `unset`) sobre las variables
 * ACTUALES. Reemplazar la lista entera borraba lo que otro había escrito entre
 * la carga del formulario y el guardado: las variables que importa el primer
 * despliegue, los secretos que genera el manifiesto o las credenciales SMTP de
 * Correo → Conectar.
 */
export function patchEnv(serviceId: string, set: Record<string, string>, unset: readonly string[]): void {
  const upsert = stmt(
    'INSERT INTO env_vars (service_id, key, value) VALUES (?, ?, ?) ON CONFLICT(service_id, key) DO UPDATE SET value = excluded.value',
  );
  const del = stmt('DELETE FROM env_vars WHERE service_id = ? AND key = ?');
  db.transaction(() => {
    for (const key of unset) if (!Object.hasOwn(set, key)) del.run(serviceId, key);
    for (const [key, value] of Object.entries(set)) upsert.run(serviceId, key, value);
  })();
}

// ---------- revisión de la configuración (cambios sin desplegar) ----------

/**
 * Sube la revisión de configuración de unos servicios: hay cambios guardados que
 * solo surten efecto al redesplegar. Solo la llaman las escrituras de quien
 * edita (rutas), nunca las del propio despliegue, que se aplican en él mismo.
 */
export function bumpConfigRev(serviceIds: readonly string[]): void {
  if (serviceIds.length === 0) return;
  const upd = stmt('UPDATE services SET config_rev = config_rev + 1 WHERE id = ?');
  db.transaction(() => {
    for (const id of new Set(serviceIds)) upd.run(id);
  })();
}

/**
 * Las variables compartidas llegan a todos los servicios del proyecto. La IA del
 * proyecto no llega a las bases de datos (`sinBases`): marcarlas como «sin
 * desplegar» sería un cambio que no existe.
 */
export function bumpProjectConfigRev(projectId: string, opciones: { sinBases?: boolean } = {}): void {
  stmt(`UPDATE services SET config_rev = config_rev + 1 WHERE project_id = ?${opciones.sinBases ? " AND type <> 'database'" : ''}`).run(projectId);
}

/**
 * Revisión aplicada por el último despliegue CORRECTO de cada servicio. Solo
 * tienen entrada los servicios con algún despliegue correcto; un despliegue
 * anterior a la columna cuenta como revisión 0.
 */
export function appliedConfigRevs(serviceIds: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const lote of lotes([...new Set(serviceIds)])) {
    const rows = stmt(
      `SELECT d.service_id AS service_id, d.config_rev AS config_rev
         FROM deployments d
         JOIN (SELECT service_id, MAX(created_at) AS created_at FROM deployments
                WHERE status = 'success' AND service_id IN (${lote.map(() => '?').join(',')}) GROUP BY service_id) ult
           ON ult.service_id = d.service_id AND ult.created_at = d.created_at
        WHERE d.status = 'success'
        ORDER BY d.rowid ASC`,
    ).all(...lote) as { service_id: string; config_rev: number | null }[];
    for (const r of rows) out.set(r.service_id, r.config_rev ?? 0);
  }
  return out;
}

/** Servicios con cambios guardados que su último despliegue correcto no lleva. */
export function servicesWithPendingChanges(services: readonly ServiceRow[]): Set<string> {
  const applied = appliedConfigRevs(services.map((s) => s.id));
  const out = new Set<string>();
  for (const s of services) {
    const rev = applied.get(s.id);
    // Sin ningún despliegue correcto no hay «cambios sin aplicar»: falta el primero.
    if (rev !== undefined && (s.config_rev ?? 0) > rev) out.add(s.id);
  }
  return out;
}

// ---------- estado del auto-deploy por sondeo ----------

export interface AutoDeployStateRow {
  service_id: string;
  /** Última cabeza de la rama ya tratada (línea base del sondeo). */
  last_seen_sha: string | null;
  checked_at: number | null;
  ok_at: number | null;
  error: string | null;
  failing_since: number | null;
}

export function listAutoDeployStates(): Map<string, AutoDeployStateRow> {
  const rows = stmt('SELECT * FROM autodeploy_state').all() as AutoDeployStateRow[];
  return new Map(rows.map((r) => [r.service_id, r]));
}

export function getAutoDeployState(serviceId: string): AutoDeployStateRow | undefined {
  return stmt('SELECT * FROM autodeploy_state WHERE service_id = ?').get(serviceId) as AutoDeployStateRow | undefined;
}

/** Comprobación correcta: la cabeza `sha` queda como línea base y se cierra la racha de fallos. */
export function recordAutoDeployOk(serviceId: string, sha: string): void {
  const at = now();
  stmt(
    `INSERT INTO autodeploy_state (service_id, last_seen_sha, checked_at, ok_at, error, failing_since)
     VALUES (?, ?, ?, ?, NULL, NULL)
     ON CONFLICT(service_id) DO UPDATE SET last_seen_sha = excluded.last_seen_sha, checked_at = excluded.checked_at,
       ok_at = excluded.ok_at, error = NULL, failing_since = NULL`,
  ).run(serviceId, sha, at, at);
}

/** Comprobación fallida: conserva la línea base y abre (o alarga) la racha de fallos. */
export function recordAutoDeployFailure(serviceId: string, error: string): AutoDeployStateRow {
  const at = now();
  stmt(
    `INSERT INTO autodeploy_state (service_id, last_seen_sha, checked_at, ok_at, error, failing_since)
     VALUES (?, NULL, ?, NULL, ?, ?)
     ON CONFLICT(service_id) DO UPDATE SET checked_at = excluded.checked_at, error = excluded.error,
       failing_since = COALESCE(autodeploy_state.failing_since, excluded.failing_since)`,
  ).run(serviceId, at, error.slice(0, 500), at);
  return getAutoDeployState(serviceId)!;
}

/**
 * Olvida el estado de los servicios que ya no se sondean (auto-deploy apagado o
 * borrados). Devuelve los que olvida, para cerrar su alerta de sondeo.
 */
export function forgetAutoDeployStates(keep: ReadonlySet<string>): string[] {
  const ids = (stmt('SELECT service_id FROM autodeploy_state').all() as { service_id: string }[])
    .map((r) => r.service_id)
    .filter((id) => !keep.has(id));
  if (ids.length === 0) return ids;
  const del = stmt('DELETE FROM autodeploy_state WHERE service_id = ?');
  db.transaction(() => {
    for (const id of ids) del.run(id);
  })();
  return ids;
}

// ---------- variables gestionadas por Skyway ----------

export interface ManagedEnvEntry {
  /** De dónde salió: `mail.smtp.password`, `postgres.DATABASE_URL`, `generate`, `value`, `self.public_url`, `import` (del `.env` del repositorio)… */
  origin: string;
  valueHash: string;
}

export function hashEnvValue(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function getManagedEnv(serviceId: string): Record<string, ManagedEnvEntry> {
  const rows = stmt('SELECT key, origin, value_hash FROM service_managed_env WHERE service_id = ?').all(serviceId) as {
    key: string;
    origin: string;
    value_hash: string;
  }[];
  const out: Record<string, ManagedEnvEntry> = {};
  for (const r of rows) out[r.key] = { origin: r.origin, valueHash: r.value_hash };
  return out;
}

/**
 * Escribe variables del servicio en nombre de Skyway: las fusiona con las que
 * ya tiene (en una transacción) y recuerda el hash de cada valor escrito. Quien
 * llama ya ha decidido que se pueden escribir (`canWriteEnv`).
 */
export function writeManagedEnv(serviceId: string, entries: Record<string, { value: string; origin: string }>): void {
  const keys = Object.keys(entries);
  if (keys.length === 0) return;
  const upsertVar = stmt(
    'INSERT INTO env_vars (service_id, key, value) VALUES (?, ?, ?) ON CONFLICT(service_id, key) DO UPDATE SET value = excluded.value',
  );
  const upsertManaged = stmt(
    `INSERT INTO service_managed_env (service_id, key, origin, value_hash, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(service_id, key) DO UPDATE SET origin = excluded.origin, value_hash = excluded.value_hash, updated_at = excluded.updated_at`,
  );
  const at = now();
  db.transaction(() => {
    for (const key of keys) {
      const { value, origin } = entries[key];
      upsertVar.run(serviceId, key, value);
      upsertManaged.run(serviceId, key, origin, hashEnvValue(value), at);
    }
  })();
}

// ---------- correo: renovación de contraseñas de aplicación invalidadas ----------

export function getMailwayRenovacion(serviceId: string): MailwayRenovacionRow | undefined {
  return stmt('SELECT * FROM mailway_renovaciones WHERE service_id = ?').get(serviceId) as MailwayRenovacionRow | undefined;
}

/** Renovaciones de los servicios de un proyecto. */
export function listMailwayRenovaciones(projectId: string): MailwayRenovacionRow[] {
  return stmt(
    `SELECT r.* FROM mailway_renovaciones r JOIN services s ON s.id = r.service_id
      WHERE s.project_id = ? ORDER BY r.updated_at DESC`,
  ).all(projectId) as MailwayRenovacionRow[];
}

/**
 * Anota que la renovación espera o no se ha podido hacer. Conserva la última
 * que se completó: su contraseña sigue siendo la de las variables.
 */
export function setMailwayRenovacionPendiente(
  serviceId: string,
  status: Exclude<MailwayRenovacionStatus, 'renewed'>,
  reason: string,
): void {
  stmt(
    `INSERT INTO mailway_renovaciones (service_id, status, reason, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(service_id) DO UPDATE SET status = excluded.status, reason = excluded.reason, updated_at = excluded.updated_at`,
  ).run(serviceId, status, reason, now());
}

/**
 * Escribe las variables con la contraseña nueva y anota la renovación en la
 * misma transacción: si las variables la tienen, Skyway sabe cuál es, y un
 * intento posterior no crea otra aunque la invalidada siga sin revocar.
 */
export function writeMailwayRenovacion(
  serviceId: string,
  entries: Record<string, { value: string; origin: string }>,
  renovacion: { appPasswordId: string; mailbox: string },
): void {
  const at = now();
  db.transaction(() => {
    writeManagedEnv(serviceId, entries);
    stmt(
      `INSERT INTO mailway_renovaciones (service_id, status, reason, renewed_at, app_password_id, mailbox, deployment_id, updated_at)
       VALUES (?, 'renewed', NULL, ?, ?, ?, NULL, ?)
       ON CONFLICT(service_id) DO UPDATE SET status = 'renewed', reason = NULL, renewed_at = excluded.renewed_at,
         app_password_id = excluded.app_password_id, mailbox = excluded.mailbox, deployment_id = NULL,
         updated_at = excluded.updated_at`,
    ).run(serviceId, at, renovacion.appPasswordId, renovacion.mailbox, at);
  })();
}

/** Despliegue lanzado para aplicar la contraseña renovada. */
export function setMailwayRenovacionDeployment(serviceId: string, deploymentId: string): void {
  stmt('UPDATE mailway_renovaciones SET deployment_id = ? WHERE service_id = ?').run(deploymentId, serviceId);
}

/**
 * Lo que se anotó como pendiente ya no hace falta (se ha vuelto a conectar el
 * correo, o el servicio ya no usa esa contraseña): vuelve a la última
 * renovación completada o, si no hubo ninguna, se olvida.
 */
export function clearMailwayRenovacionPendiente(serviceId: string): void {
  db.transaction(() => {
    stmt(`DELETE FROM mailway_renovaciones WHERE service_id = ? AND renewed_at IS NULL`).run(serviceId);
    stmt(
      `UPDATE mailway_renovaciones SET status = 'renewed', reason = NULL, updated_at = ? WHERE service_id = ? AND status <> 'renewed'`,
    ).run(now(), serviceId);
  })();
}

/** Al volver a conectar el correo del servicio por SMTP, la renovación anterior deja de contar. */
export function deleteMailwayRenovacion(serviceId: string): void {
  stmt('DELETE FROM mailway_renovaciones WHERE service_id = ?').run(serviceId);
}

// ---------- deployments ----------
export function createDeployment(
  serviceId: string,
  trigger: string,
  imageTag?: string | null,
  opts: {
    forceBuild?: boolean;
    targetCommit?: string | null;
    /** El despliegue no va a arrancar nada (retenido por impago): el servicio parado sigue parado. */
    conservarParada?: boolean;
  } = {},
): DeploymentRow {
  const row: DeploymentRow = {
    id: id('dep'),
    service_id: serviceId,
    status: 'queued',
    trigger,
    commit_sha: null,
    commit_msg: null,
    image_tag: imageTag ?? null,
    logs: '',
    error: null,
    diagnosis: null,
    build_key: null,
    repo_config: null,
    force_build: opts.forceBuild ? 1 : 0,
    target_commit: opts.targetCommit ?? null,
    created_at: now(),
    finished_at: null,
  };
  // Las dos escrituras van juntas: un despliegue creado con el servicio aún
  // marcado como «parado adrede» lo pintaría en gris mientras se construye.
  db.transaction(() => {
    stmt(
      `INSERT INTO deployments (id, service_id, status, trigger, commit_sha, commit_msg, image_tag, logs, error, force_build, target_commit, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.id, row.service_id, row.status, row.trigger, row.commit_sha, row.commit_msg, row.image_tag, row.logs, row.error, row.force_build, row.target_commit, row.created_at, row.finished_at);
    stmt('INSERT INTO deployment_logs (deployment_id, logs) VALUES (?, ?)').run(row.id, row.logs);
    // Desplegar arranca el contenedor: la parada manual anterior deja de contar.
    if (!opts.conservarParada) setServiceStopped(serviceId, false);
  })();
  return row;
}

/** Columnas que `updateDeployment` admite: el SQL se compone con los nombres de las claves. */
const DEPLOYMENT_COLUMNS = new Set([
  'status', 'commit_sha', 'commit_msg', 'image_tag', 'logs', 'runtime_logs', 'error', 'finished_at',
  'build_key', 'repo_config', 'build_vars', 'interrupted', 'config_rev',
]);

/** Las que se guardan en `deployment_logs` y no en la fila del despliegue. */
const LOG_COLUMNS = new Set(['logs', 'runtime_logs']);

export function updateDeployment(
  deploymentId: string,
  fields: Partial<
    Pick<
      DeploymentRow,
      | 'status'
      | 'commit_sha'
      | 'commit_msg'
      | 'image_tag'
      | 'logs'
      | 'runtime_logs'
      | 'error'
      | 'finished_at'
      | 'build_key'
      | 'repo_config'
      | 'build_vars'
      | 'interrupted'
      | 'config_rev'
    >
  >,
): void {
  // Lista blanca como en el resto de `update*`: el tipo lo acota en compilación,
  // pero el SQL se monta con los nombres en tiempo de ejecución.
  const keys = Object.keys(fields).filter((k) => DEPLOYMENT_COLUMNS.has(k));
  if (keys.length === 0) return;
  const enSuTabla = keys.filter((k) => LOG_COLUMNS.has(k));
  const enLaFila = keys.filter((k) => !LOG_COLUMNS.has(k));
  const escribir = (tabla: string, clave: string, cols: string[]) =>
    stmt(`UPDATE ${tabla} SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE ${clave} = ?`).run(...cols.map((k) => (fields as any)[k]), deploymentId);
  db.transaction(() => {
    if (enSuTabla.length > 0) {
      asegurarFilaDeRegistros(deploymentId);
      escribir('deployment_logs', 'deployment_id', enSuTabla);
    }
    if (enLaFila.length > 0) escribir('deployments', 'id', enLaFila);
  })();
}

/**
 * Un despliegue anterior a `deployment_logs` puede no tener fila todavía: antes
 * de escribir una de sus dos columnas se trasladan ambas, para no perder la otra.
 */
function asegurarFilaDeRegistros(deploymentId: string): void {
  stmt(
    `INSERT INTO deployment_logs (deployment_id, logs, runtime_logs)
     SELECT d.id, d.logs, d.runtime_logs FROM deployments d
      WHERE d.id = ? AND NOT EXISTS (SELECT 1 FROM deployment_logs l WHERE l.deployment_id = d.id)`,
  ).run(deploymentId);
}

/** Guarda o archiva los logs de ejecución de un contenedor para un despliegue. */
export function saveDeploymentRuntimeLogs(deploymentId: string, runtimeLogs: string): void {
  updateDeployment(deploymentId, { runtime_logs: runtimeLogs });
}

export function getDeployment(deploymentId: string): DeploymentRow | undefined {
  const row = stmt('SELECT * FROM deployments WHERE id = ?').get(deploymentId) as DeploymentRow | undefined;
  if (!row) return undefined;
  // Sin fila en su tabla, el registro aún no se ha trasladado: vale el de la columna antigua.
  const registros = stmt('SELECT logs, runtime_logs FROM deployment_logs WHERE deployment_id = ?').get(deploymentId) as
    | Pick<DeploymentRow, 'logs' | 'runtime_logs'>
    | undefined;
  return registros ? { ...row, ...registros } : row;
}

/**
 * Igual que getDeployment pero sin el log (que llega a cientos de kB). Para los
 * avisos del feed, que se emiten varias veces por despliegue y no lo necesitan.
 */
export function deploymentSummary(deploymentId: string): DeploymentRow | undefined {
  const row = stmt(
      `SELECT id, service_id, status, trigger, commit_sha, commit_msg, image_tag, error, diagnosis,
              build_key, repo_config, force_build, target_commit, created_at, finished_at
         FROM deployments WHERE id = ?`,
    )
    .get(deploymentId) as Omit<DeploymentRow, 'logs'> | undefined;
  return row ? { ...row, logs: '' } : undefined;
}

export function listDeployments(serviceId: string, limit = 20): DeploymentRow[] {
  return stmt(
      `SELECT id, service_id, status, trigger, commit_sha, commit_msg, image_tag, error, diagnosis,
              build_key, repo_config, force_build, target_commit, created_at, finished_at
         FROM deployments WHERE service_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(serviceId, limit)
    .map((r: any) => ({ ...r, logs: '' })) as DeploymentRow[];
}

/**
 * Despliegue anterior del que se puede reutilizar la imagen: mismo commit y
 * mismas entradas de compilación. Sin esto, redesplegar tras tocar una variable
 * volvía a clonar el repo y a compilar la imagen entera para acabar con
 * exactamente los mismos bits.
 */
export function reusableBuild(serviceId: string, commitSha: string, buildKey: string): DeploymentRow | undefined {
  return stmt(
      `SELECT id, service_id, status, trigger, commit_sha, commit_msg, image_tag, error, diagnosis,
              build_key, repo_config, build_vars, force_build, created_at, finished_at
         FROM deployments
        WHERE service_id = ? AND commit_sha = ? AND build_key = ? AND status = 'success' AND image_tag IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(serviceId, commitSha, buildKey) as DeploymentRow | undefined;
}

/**
 * Última publicación correcta de una web subida con esa huella de contenido y
 * opciones (`claveWebSubida`): su imagen es idéntica a la que se construiría.
 */
export function reusableStaticBuild(serviceId: string, buildKey: string): DeploymentRow | undefined {
  return stmt(
      `SELECT id, service_id, status, trigger, image_tag, build_key, created_at, finished_at
         FROM deployments
        WHERE service_id = ? AND build_key = ? AND status = 'success' AND image_tag IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(serviceId, buildKey) as DeploymentRow | undefined;
}

/** Huella (`build_key`) del último despliegue correcto de un servicio, o null. */
export function lastSuccessfulBuildKey(serviceId: string): string | null {
  const row = stmt(
      `SELECT build_key FROM deployments
        WHERE service_id = ? AND status = 'success'
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(serviceId) as { build_key: string | null } | undefined;
  return row?.build_key ?? null;
}

/**
 * Despliegue que construyó una imagen. Un rollback reutiliza la imagen de otro
 * despliegue y necesita SU config-as-code: si aquel commit declaraba otro
 * comando de arranque o healthcheck, volver a esa imagen sin volver a esa
 * configuración arrancaría una mezcla de las dos versiones.
 *
 * Primero los que tienen configuración guardada: un despliegue que volvió a
 * desplegar la imagen sin compilar (vuelta atrás, pestaña Correo, cambio de
 * dominio) no la guardaba antes, y por ser el más reciente tapaba al que la
 * construyó. Un build siempre la guarda (`'null'` si el repositorio no tiene).
 */
export function deploymentForImage(serviceId: string, imageTag: string): DeploymentRow | undefined {
  const row = stmt(
      `SELECT id, service_id, status, trigger, commit_sha, commit_msg, image_tag, error, diagnosis,
              build_key, repo_config, force_build, created_at, finished_at
         FROM deployments
        WHERE service_id = ? AND image_tag = ? AND status = 'success'
        ORDER BY (repo_config IS NOT NULL) DESC, created_at DESC LIMIT 1`,
    )
    .get(serviceId, imageTag) as Omit<DeploymentRow, 'logs'> | undefined;
  return row ? { ...row, logs: '' } : undefined;
}

/** Imagen del último despliegue correcto: sirve de caché de capas para el build. */
export function lastSuccessfulImage(serviceId: string): string | null {
  const row = stmt(
      `SELECT image_tag FROM deployments
        WHERE service_id = ? AND status = 'success' AND image_tag IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`,
    )
    .get(serviceId) as { image_tag: string } | undefined;
  return row?.image_tag ?? null;
}

/**
 * Último despliegue correcto con imagen (sin logs): el que corre en el
 * servicio. Un despliegue en marcha, fallido o cancelado no lo sustituye. Lo
 * usa el inventario de las copias externas (`tools/copias.ts`) para guardar la
 * imagen que está en marcha y de qué commit sale.
 */
export function lastSuccessfulDeployment(serviceId: string): DeploymentRow | undefined {
  const row = stmt(
      `SELECT id, service_id, status, trigger, commit_sha, commit_msg, image_tag, error, diagnosis,
              build_key, repo_config, force_build, target_commit, created_at, finished_at
         FROM deployments
        WHERE service_id = ? AND status = 'success' AND image_tag IS NOT NULL
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(serviceId) as Omit<DeploymentRow, 'logs'> | undefined;
  return row ? { ...row, logs: '' } : undefined;
}

/**
 * Sin `logs` ni `runtime_logs`: ningún consumidor los usa y el panel pide este
 * dato cada 4 s con el servicio abierto. Con `SELECT *` cada sondeo arrastraba
 * el log de build entero (hasta 400 KB) más el de ejecución archivado.
 */
export function latestDeployment(serviceId: string): DeploymentRow | undefined {
  const row = stmt(
      `SELECT id, service_id, status, trigger, commit_sha, commit_msg, image_tag, error, diagnosis,
              build_key, repo_config, force_build, target_commit, created_at, finished_at
         FROM deployments WHERE service_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(serviceId) as Omit<DeploymentRow, 'logs'> | undefined;
  return row ? { ...row, logs: '' } : undefined;
}

/**
 * `latestDeployment` de muchos servicios en una consulta (sin logs, como
 * aquella). Las vistas globales pedían el último despliegue servicio a servicio
 * en cada sondeo. Un servicio sin despliegues no tiene entrada.
 */
export function latestDeploymentsByService(serviceIds: string[]): Map<string, DeploymentRow> {
  const out = new Map<string, DeploymentRow>();
  for (const lote of lotes([...new Set(serviceIds)])) {
    const placeholders = lote.map(() => '?').join(',');
    const rows = stmt(
        `SELECT d.id, d.service_id, d.status, d.trigger, d.commit_sha, d.commit_msg, d.image_tag, d.error, d.diagnosis,
                d.build_key, d.repo_config, d.force_build, d.created_at, d.finished_at
           FROM deployments d
           JOIN (SELECT service_id, MAX(created_at) AS created_at FROM deployments
                  WHERE service_id IN (${placeholders}) GROUP BY service_id) ult
             ON ult.service_id = d.service_id AND ult.created_at = d.created_at
          ORDER BY d.rowid ASC`,
      )
      .all(...lote) as Omit<DeploymentRow, 'logs'>[];
    // Dos despliegues en el mismo milisegundo empatan en MAX(created_at): el
    // orden por rowid y la sobrescritura dejan el más reciente, igual que
    // `latestDeployment` (created_at DESC, rowid DESC).
    for (const row of rows) out.set(row.service_id, { ...row, logs: '' });
  }
  return out;
}

/** Ids de los despliegues en cola o en marcha de estos servicios (todos, no solo el último). */
export function activeDeploymentIdsForServices(serviceIds: string[]): string[] {
  const out: string[] = [];
  for (const lote of lotes(serviceIds)) {
    const rows = stmt(
      `SELECT id FROM deployments
        WHERE service_id IN (${lote.map(() => '?').join(',')}) AND status IN ('queued', 'building', 'deploying')`,
    ).all(...lote) as { id: string }[];
    for (const r of rows) out.push(r.id);
  }
  return out;
}

/**
 * Imágenes que Skyway construyó para estos servicios (`skyway/<proyecto>-<servicio>:…`)
 * y que ningún despliegue de OTRO servicio referencia. Las de los servicios de
 * imagen (`nginx:…`, `postgres:…`) no se incluyen nunca: son compartidas.
 */
export function builtImageTagsOnlyFor(serviceIds: string[]): string[] {
  if (serviceIds.length === 0) return [];
  const propias = new Set<string>();
  for (const lote of lotes(serviceIds)) {
    const rows = stmt(
      `SELECT DISTINCT image_tag FROM deployments
        WHERE service_id IN (${lote.map(() => '?').join(',')}) AND image_tag LIKE 'skyway/%'`,
    ).all(...lote) as { image_tag: string }[];
    for (const r of rows) propias.add(r.image_tag);
  }
  if (propias.size === 0) return [];
  const excluidos = new Set(serviceIds);
  const ajenas = new Set<string>();
  for (const lote of lotes([...propias])) {
    const rows = stmt(
      `SELECT DISTINCT image_tag, service_id FROM deployments WHERE image_tag IN (${lote.map(() => '?').join(',')})`,
    ).all(...lote) as { image_tag: string; service_id: string }[];
    for (const r of rows) if (!excluidos.has(r.service_id)) ajenas.add(r.image_tag);
  }
  return [...propias].filter((t) => !ajenas.has(t));
}

/**
 * Despliegues en marcha del proyecto, indexados por servicio. La rejilla y la
 * cabecera del proyecto lo usan para anunciar la versión que está saliendo sin
 * tener que abrir el panel del servicio.
 */
export function activeDeploymentsByProject(projectId: string): Record<string, DeploymentRow> {
  const rows = stmt(
      `SELECT d.id, d.service_id, d.status, d.trigger, d.commit_sha, d.commit_msg, d.image_tag,
              d.error, d.diagnosis, d.build_key, d.repo_config, d.force_build, d.created_at, d.finished_at
         FROM deployments d JOIN services s ON s.id = d.service_id
        WHERE s.project_id = ? AND d.status IN ('queued', 'building', 'deploying')
        ORDER BY d.created_at ASC`,
    )
    .all(projectId) as DeploymentRow[];
  const out: Record<string, DeploymentRow> = {};
  // Orden ascendente y sobrescritura: si un servicio tuviera dos vivos (cola),
  // gana el más reciente, que es el que la UI debe anunciar.
  for (const row of rows) out[row.service_id] = { ...row, logs: '' };
  return out;
}

/**
 * SHA del último commit que Skyway desplegó con éxito, o que está desplegando
 * ahora mismo, para el servicio. Sirve al webhook y al auto-deploy para no
 * repetir un commit ya tratado —lo desplegara el webhook, un deploy manual o el
 * propio sondeo— y evitar duplicados y bucles.
 *
 * Los fallidos y cancelados NO cuentan: antes sí, y un despliegue cortado por un
 * reinicio (o que falló por algo ajeno al código) dejaba ese commit por
 * «ya desplegado», así que ni «Redeliver» en GitHub lo volvía a lanzar. Esto es
 * lo que usan los webhooks; el sondeo usa `lastAttemptedCommitSha`.
 */
export function lastBuiltCommitSha(serviceId: string): string | null {
  const row = stmt(
    `SELECT commit_sha FROM deployments
      WHERE service_id = ? AND commit_sha IS NOT NULL AND status IN ('success', 'queued', 'building', 'deploying')
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).get(serviceId) as { commit_sha: string } | undefined;
  return row?.commit_sha ?? null;
}

/**
 * SHA del último commit que Skyway intentó desplegar, saliera como saliera. Lo
 * usa el sondeo del auto-deploy: un despliegue manual de una cabeza que el
 * sondeo aún no había visto y que falla no debe relanzarse solo al minuto
 * siguiente (sería el mismo build roto otra vez). Un commit fallido se vuelve a
 * lanzar a mano, con «Redeliver» en GitHub o con el siguiente push.
 */
export function lastAttemptedCommitSha(serviceId: string): string | null {
  const row = stmt(
    `SELECT commit_sha FROM deployments
      WHERE service_id = ? AND commit_sha IS NOT NULL
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).get(serviceId) as { commit_sha: string } | undefined;
  return row?.commit_sha ?? null;
}

/**
 * Despliegues correctos más antiguos que los `keep` últimos (para purgar sus
 * imágenes). Sin `logs`: se llama al final de CADA despliegue y con `SELECT *`
 * arrastraba el log de build entero (hasta 400 KB) de todo el histórico.
 */
export function successfulDeploymentsBeyond(serviceId: string, keep: number): DeploymentRow[] {
  return stmt(
      `SELECT id, service_id, status, trigger, commit_sha, commit_msg, image_tag, error, diagnosis,
              build_key, repo_config, force_build, created_at, finished_at
         FROM deployments WHERE service_id = ? AND status = 'success' AND image_tag IS NOT NULL
        ORDER BY created_at DESC LIMIT -1 OFFSET ?`,
    )
    .all(serviceId, keep)
    .map((r: any) => ({ ...r, logs: '' })) as DeploymentRow[];
}

export function setDeploymentDiagnosis(deploymentId: string, diagnosis: object | null): void {
  stmt('UPDATE deployments SET diagnosis = ? WHERE id = ?').run(
    diagnosis ? JSON.stringify(diagnosis) : null,
    deploymentId,
  );
}

/** Explicación con IA guardada de un despliegue (JSON), o null. */
export function getDeploymentAiExplanation(deploymentId: string): string | null {
  const row = stmt('SELECT ai_explanation FROM deployments WHERE id = ?').get(deploymentId) as { ai_explanation: string | null } | undefined;
  return row?.ai_explanation ?? null;
}

export function setDeploymentAiExplanation(deploymentId: string, explanation: object | null): void {
  stmt('UPDATE deployments SET ai_explanation = ? WHERE id = ?').run(explanation ? JSON.stringify(explanation) : null, deploymentId);
}

// ---------- credenciales de las webs estáticas ----------

export interface SiteAccessRow {
  service_id: string;
  username: string;
  secret_hash: string;
  created_at: number;
  created_by: string | null;
  last_used_at: number | null;
}

export function getSiteAccess(serviceId: string): SiteAccessRow | undefined {
  return stmt('SELECT * FROM site_access WHERE service_id = ?').get(serviceId) as SiteAccessRow | undefined;
}

export function getSiteAccessByUsername(username: string): SiteAccessRow | undefined {
  return stmt('SELECT * FROM site_access WHERE username = ?').get(username) as SiteAccessRow | undefined;
}

/** Crea las credenciales de la web o sustituye su contraseña (el usuario se conserva si ya existía). */
export function saveSiteAccess(row: Omit<SiteAccessRow, 'created_at' | 'last_used_at'>): void {
  stmt(
    `INSERT INTO site_access (service_id, username, secret_hash, created_at, created_by, last_used_at)
     VALUES (?, ?, ?, ?, ?, NULL)
     ON CONFLICT(service_id) DO UPDATE SET
       secret_hash = excluded.secret_hash, created_at = excluded.created_at,
       created_by = excluded.created_by, last_used_at = NULL`,
  ).run(row.service_id, row.username, row.secret_hash, now(), row.created_by);
}

export function deleteSiteAccess(serviceId: string): boolean {
  return stmt('DELETE FROM site_access WHERE service_id = ?').run(serviceId).changes > 0;
}

/**
 * Corta las contraseñas de las webs (la del cliente y la del equipo) de una
 * cuenta o de un proyecto. Cuando cambia quién puede entrar, una contraseña
 * antigua no puede seguir sirviendo. Con `creadoPor`, solo las de esa persona.
 */
export function retirarAccesosWeb(donde: { workspaceId: string } | { projectId: string }, creadoPor?: string): void {
  const webs =
    'workspaceId' in donde
      ? 'SELECT s.id FROM services s JOIN projects p ON p.id = s.project_id WHERE p.workspace_id = ?'
      : 'SELECT id FROM services WHERE project_id = ?';
  const id = 'workspaceId' in donde ? donde.workspaceId : donde.projectId;
  for (const tabla of ['site_access', 'site_access_equipo']) {
    if (creadoPor === undefined) stmt(`DELETE FROM ${tabla} WHERE service_id IN (${webs})`).run(id);
    else stmt(`DELETE FROM ${tabla} WHERE service_id IN (${webs}) AND created_by = ?`).run(id, creadoPor);
  }
}

/**
 * Lo que una persona deja de poder usar al irse o al cambiar su contraseña. Un
 * propietario conoce (o pudo compartir) las de toda la cuenta; un miembro, las que creó.
 */
function retirarAccesosWebDe(userId: string, todas = false): void {
  const u = stmt('SELECT email, role, workspace_id FROM users WHERE id = ?').get(userId) as Pick<UserRow, 'email' | 'role' | 'workspace_id'> | undefined;
  if (!u?.workspace_id || u.role === 'admin') return;
  retirarAccesosWeb({ workspaceId: u.workspace_id }, todas || u.role === 'owner' ? undefined : u.email);
}

export function touchSiteAccess(serviceId: string): void {
  stmt('UPDATE site_access SET last_used_at = ? WHERE service_id = ?').run(now(), serviceId);
}

// ---------- variables compartidas de proyecto ----------
export function getProjectVars(projectId: string): Record<string, string> {
  const rows = stmt('SELECT key, value FROM project_vars WHERE project_id = ? ORDER BY key').all(projectId) as any[];
  const out: Record<string, string> = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

export function setProjectVars(projectId: string, vars: Record<string, string>): void {
  const del = stmt('DELETE FROM project_vars WHERE project_id = ?');
  const ins = stmt('INSERT INTO project_vars (project_id, key, value) VALUES (?, ?, ?)');
  const tx = db.transaction(() => {
    del.run(projectId);
    for (const [k, v] of Object.entries(vars)) ins.run(projectId, k, v);
  });
  tx();
}

// ---------- servicios compartidos entre proyectos ----------
/** Proyectos con los que está compartido un servicio (sus ids). */
export function listServiceShares(serviceId: string): string[] {
  return (stmt('SELECT project_id FROM service_shares WHERE service_id = ? ORDER BY created_at, project_id').all(serviceId) as any[])
    .map((r) => r.project_id as string);
}

/** Servicios de otros proyectos compartidos con este (sus ids). */
export function listSharedIntoProject(projectId: string): string[] {
  return (stmt('SELECT service_id FROM service_shares WHERE project_id = ? ORDER BY created_at, service_id').all(projectId) as any[])
    .map((r) => r.service_id as string);
}

/**
 * Quita todas las comparticiones de un proyecto, en los dos sentidos: las de
 * sus servicios con otros proyectos y las de otros servicios con él. Al mover
 * el proyecto a otra cuenta, sobrevivían y dejaban la red privada de un
 * cliente abierta a la del otro. Devuelve las parejas quitadas.
 */
export function quitarComparticionesDeProyecto(projectId: string): { serviceId: string; projectId: string }[] {
  const cond = 'project_id = ? OR service_id IN (SELECT id FROM services WHERE project_id = ?)';
  return db.transaction(() => {
    const filas = (stmt(`SELECT service_id, project_id FROM service_shares WHERE ${cond}`).all(projectId, projectId) as any[])
      .map((r) => ({ serviceId: r.service_id as string, projectId: r.project_id as string }));
    stmt(`DELETE FROM service_shares WHERE ${cond}`).run(projectId, projectId);
    return filas;
  })();
}

/** Deja el servicio compartido exactamente con `projectIds`. */
export function setServiceShares(serviceId: string, projectIds: readonly string[]): void {
  const del = stmt('DELETE FROM service_shares WHERE service_id = ?');
  const ins = stmt('INSERT OR IGNORE INTO service_shares (service_id, project_id, created_at) VALUES (?, ?, ?)');
  db.transaction(() => {
    const antes = new Map(
      (stmt('SELECT project_id, created_at FROM service_shares WHERE service_id = ?').all(serviceId) as any[])
        .map((r) => [r.project_id as string, r.created_at as number]),
    );
    del.run(serviceId);
    for (const pid of projectIds) ins.run(serviceId, pid, antes.get(pid) ?? Date.now());
  })();
}

/** Como `patchEnv`, para las variables compartidas: solo lo que cambió quien edita. */
export function patchProjectVars(projectId: string, set: Record<string, string>, unset: readonly string[]): void {
  const upsert = stmt(
    'INSERT INTO project_vars (project_id, key, value) VALUES (?, ?, ?) ON CONFLICT(project_id, key) DO UPDATE SET value = excluded.value',
  );
  const del = stmt('DELETE FROM project_vars WHERE project_id = ? AND key = ?');
  db.transaction(() => {
    for (const key of unset) if (!Object.hasOwn(set, key)) del.run(projectId, key);
    for (const [key, value] of Object.entries(set)) upsert.run(projectId, key, value);
  })();
}

// ---------- correo: vínculo proyecto ↔ cliente de Mailway ----------
export function getMailwayLink(projectId: string): MailwayLinkRow | undefined {
  return stmt('SELECT * FROM mailway_links WHERE project_id = ?').get(projectId) as MailwayLinkRow | undefined;
}

/** Vínculo con el nombre y la cuenta de su proyecto. */
export type MailwayLinkWithProject = MailwayLinkRow & { project_name: string; workspace_id: string | null };

/**
 * Proyectos vinculados a un cliente de Mailway, del más antiguo al más nuevo.
 * Varios solo si son de la misma cuenta (los que comparten su cliente).
 */
export function listMailwayLinksByClient(clientId: string): MailwayLinkWithProject[] {
  return stmt(
      `SELECT l.*, p.name AS project_name, p.workspace_id AS workspace_id
         FROM mailway_links l JOIN projects p ON p.id = l.project_id
        WHERE l.client_id = ? ORDER BY l.created_at ASC`,
    )
    .all(clientId) as MailwayLinkWithProject[];
}

/**
 * Vínculos con el nombre y la cuenta de su proyecto, del más antiguo al más
 * nuevo: el formulario de vincular un cliente existente dice cuál está
 * ocupado, y la migración a clientes por cuenta respeta ese orden.
 */
export function listMailwayLinks(): MailwayLinkWithProject[] {
  return stmt(
      `SELECT l.*, p.name AS project_name, p.workspace_id AS workspace_id
         FROM mailway_links l JOIN projects p ON p.id = l.project_id
        ORDER BY l.created_at ASC`,
    )
    .all() as MailwayLinkWithProject[];
}

/**
 * `legacyCredentials`: el cliente era solo de este proyecto (su cliente propio,
 * recuperado), así que las credenciales con el nombre de antes que tenga son
 * suyas. Si no, nunca: en un cliente compartido serían de otro proyecto de la
 * cuenta (ver `credentialNames` en mailconnect.ts).
 */
export function insertMailwayLink(
  row: Omit<MailwayLinkRow, 'created_at' | 'legacy_credentials'>,
  opts: { legacyCredentials?: boolean } = {},
): MailwayLinkRow {
  const full: MailwayLinkRow = { ...row, created_at: now(), legacy_credentials: opts.legacyCredentials ? 1 : 0 };
  stmt(
    `INSERT INTO mailway_links (project_id, client_id, client_name, created_by, created_at, legacy_credentials)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(full.project_id, full.client_id, full.client_name, full.created_by, full.created_at, full.legacy_credentials);
  return full;
}

/** Nombre del cliente que recuerdan todos sus vínculos (Mailway es la fuente: se copia de allí). */
export function setMailwayLinkClientName(clientId: string, clientName: string): void {
  stmt('UPDATE mailway_links SET client_name = ? WHERE client_id = ? AND client_name <> ?').run(clientName, clientId, clientName);
}

export function deleteMailwayLink(projectId: string): void {
  stmt('DELETE FROM mailway_links WHERE project_id = ?').run(projectId);
}

/**
 * Todos los nombres que Skyway publica en Traefik, en minúsculas: los dominios
 * de los servicios y, además, los de las redirecciones y la prepublicación de
 * un cambio de dominio (que Skyway sirve por su proveedor HTTP aunque ningún
 * servicio los tenga en `domains`). El puente de Traefik de Mailway los usa
 * para no aceptar nunca una ruta que se apropie de uno de ellos. Lee solo la
 * columna de configuración y tolera filas ilegibles, como `parseService`.
 */
export function listAssignedDomains(): string[] {
  const out = new Set<string>();
  for (const row of serviceDomainRows()) for (const d of row.domains) out.add(d);
  for (const r of stmt('SELECT host FROM domain_redirects UNION SELECT host FROM domain_prepublished').all() as { host: string }[]) {
    out.add(r.host);
  }
  return [...out];
}

/** El servicio que sirve ese dominio (o undefined). */
export function findServiceIdByDomain(domain: string): string | undefined {
  const wanted = domain.trim().toLowerCase();
  return serviceDomainRows().find((r) => r.domains.includes(wanted))?.id;
}

// ---------- registros del DNS automático en Cloudflare ----------
export interface CloudflareDnsRecordRow {
  domain: string;
  zone_id: string;
  zone_name: string;
  record_id: string;
  content: string;
  project_id: string | null;
  created_at: number;
  /** JSON de `ReemplazoGuardado` (cloudflaredns.ts) si el registro sustituyó a otros; null si no. */
  replaced: string | null;
}

export function getCloudflareDnsRecord(domain: string): CloudflareDnsRecordRow | undefined {
  return stmt('SELECT * FROM cloudflare_dns_records WHERE domain = ?').get(domain.trim().toLowerCase()) as
    | CloudflareDnsRecordRow
    | undefined;
}

export function listCloudflareDnsRecords(): CloudflareDnsRecordRow[] {
  return stmt('SELECT * FROM cloudflare_dns_records ORDER BY domain').all() as CloudflareDnsRecordRow[];
}

/**
 * Anota (o reescribe) el registro creado de un nombre. `replaced` solo lo da
 * un reemplazo; un alta normal lo deja en null, así que una copia antigua no
 * sobrevive a un registro nuevo.
 */
export function upsertCloudflareDnsRecord(
  row: Omit<CloudflareDnsRecordRow, 'created_at' | 'replaced'> & { replaced?: string | null },
): void {
  stmt(
    `INSERT INTO cloudflare_dns_records (domain, zone_id, zone_name, record_id, content, project_id, created_at, replaced)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(domain) DO UPDATE SET zone_id = excluded.zone_id, zone_name = excluded.zone_name,
       record_id = excluded.record_id, content = excluded.content, project_id = excluded.project_id,
       replaced = excluded.replaced`,
  ).run(row.domain, row.zone_id, row.zone_name, row.record_id, row.content, row.project_id, now(), row.replaced ?? null);
}

/** El administrador asigna un nombre reservado a otro proyecto: la reserva pasa a ese proyecto. */
export function moveCloudflareDnsRecords(domains: readonly string[], projectId: string): void {
  const mover = stmt('UPDATE cloudflare_dns_records SET project_id = ? WHERE domain = ?');
  for (const d of domains) mover.run(projectId, d.trim().toLowerCase());
}

/** Reserva para el proyecto los nombres que Mailway creó en Cloudflare para un administrador. */
export function reservarNombresMailway(names: readonly string[], projectId: string): void {
  const guardar = stmt(
    `INSERT INTO mailway_dns_reservas (name, project_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET project_id = excluded.project_id`,
  );
  for (const n of names) guardar.run(n.trim().toLowerCase().replace(/\.$/, ''), projectId, now());
}

export function getMailwayDnsReserva(name: string): { name: string; project_id: string | null } | undefined {
  return stmt('SELECT name, project_id FROM mailway_dns_reservas WHERE name = ?').get(
    name.trim().toLowerCase().replace(/\.$/, ''),
  ) as { name: string; project_id: string | null } | undefined;
}

/** El administrador asigna un nombre reservado a otro proyecto: la reserva pasa a ese proyecto. */
export function moveMailwayDnsReservas(names: readonly string[], projectId: string): void {
  const mover = stmt('UPDATE mailway_dns_reservas SET project_id = ? WHERE name = ?');
  for (const n of names) mover.run(projectId, n.trim().toLowerCase().replace(/\.$/, ''));
}

/**
 * Un proyecto se borra: sus reservas de nombres (DNS automático del
 * administrador y nombres que Mailway creó en Cloudflare) dejan de apuntar a
 * él y pasan a ser del administrador (`project_id` NULL). No se borran: el
 * registro sigue existiendo en Cloudflare y apuntando a este servidor, y sin
 * la reserva cualquier cliente podría asignarse el nombre. Con NULL ningún
 * proyecto coincide, así que solo el administrador puede volver a asignarlo
 * (`domainguard.ts`), igual que hasta ahora; Ajustes → Cloudflare lo muestra
 * como «Sin uso · proyecto eliminado».
 */
export function releaseProjectDnsReservations(projectId: string): void {
  stmt('UPDATE cloudflare_dns_records SET project_id = NULL WHERE project_id = ?').run(projectId);
  stmt('UPDATE mailway_dns_reservas SET project_id = NULL WHERE project_id = ?').run(projectId);
}

export function deleteCloudflareDnsRecord(domain: string): void {
  stmt('DELETE FROM cloudflare_dns_records WHERE domain = ?').run(domain.trim().toLowerCase());
}

/**
 * El registro creado pasa a apuntar a la IP nueva del servidor
 * (`tools/copias.ts repuntar`). Sin esto, la limpieza de Ajustes → Cloudflare
 * lo tomaría por un registro que ya apunta a otro sitio (liberaría el nombre
 * sin borrarlo) y no se podría restaurar su reemplazo. Solo si lo anotado era
 * la IP anterior; devuelve si había alguno.
 */
export function repuntarRegistroCloudflare(zoneId: string, recordId: string, ipAnterior: string, ipNueva: string): boolean {
  return (
    stmt('UPDATE cloudflare_dns_records SET content = ? WHERE zone_id = ? AND record_id = ? AND content = ?').run(
      ipNueva,
      zoneId,
      recordId,
      ipAnterior,
    ).changes > 0
  );
}

/**
 * Todos los servicios que tienen asignado ese dominio. Normalmente uno o
 * ninguno; puede haber más en instalaciones anteriores a la comprobación de
 * dominios únicos (`domainguard.ts`), y quien pregunta tiene que verlos todos.
 * Solo los dominios servidos: las redirecciones y la prepublicación no son de
 * ningún servicio (ver `getDomainRedirect` y `getPrepublished`).
 */
export function serviceIdsForDomain(domain: string): string[] {
  const wanted = domain.trim().toLowerCase();
  return serviceDomainRows()
    .filter((r) => r.domains.includes(wanted))
    .map((r) => r.id);
}

function serviceDomainRows(): { id: string; domains: string[] }[] {
  const out: { id: string; domains: string[] }[] = [];
  for (const row of stmt('SELECT id, config FROM services').all() as { id: string; config: string }[]) {
    try {
      const cfg = JSON.parse(row.config) as { domains?: unknown };
      if (!Array.isArray(cfg?.domains)) continue;
      const domains = cfg.domains
        .filter((d): d is string => typeof d === 'string' && d.trim() !== '')
        .map((d) => d.trim().toLowerCase());
      if (domains.length > 0) out.push({ id: row.id, domains });
    } catch {
      /* fila ilegible: ya la avisa parseService */
    }
  }
  return out;
}

// ---------- cambio de dominio de un proyecto ----------

export type EstadoMigracionDominio =
  | 'preparando'
  | 'lista'
  | 'pasando'
  | 'pasada'
  | 'volviendo'
  | 'dando_de_baja'
  | 'terminada'
  | 'cancelada';

export type ModoHostMigracion = 'redirigir' | 'servir' | 'no_cambiar';
export type AmbitoVariableMigracion = 'service' | 'project' | 'build';

/** Un nombre de un servicio y su sustituto (`hosts_json`). */
export interface HostMigracion {
  serviceId: string;
  from: string;
  to: string;
  modo: ModoHostMigracion;
}

/** Variable que el usuario ha excluido del cambio (`env_json.excluidas`). */
export interface ClaveMigracion {
  ambito: AmbitoVariableMigracion;
  serviceId: string | null;
  key: string;
}

export interface EnvMigracion {
  excluidas: ClaveMigracion[];
  /** Huella del plan de variables con el que se preparó (`envreplace.ts`). */
  huella: string;
}

/** Despliegue de un servicio afectado (`servicios_json`). */
export interface ServicioMigracion {
  deploymentId: string | null;
  estado: string;
  error: string | null;
}

/**
 * Fila de `domain_migrations` con las columnas JSON ya leídas (`hosts`, `env`
 * y `servicios`, sin el sufijo `_json`). Una columna ilegible se lee vacía,
 * como la `config` de `parseService`: una fila rota no tumba el asistente.
 */
export interface DomainMigrationRow {
  id: string;
  project_id: string;
  from_domain: string;
  to_domain: string;
  estado: EstadoMigracionDominio;
  paso: string;
  error: string | null;
  solo_web: boolean;
  hosts: HostMigracion[];
  env: EnvMigracion;
  mailway_client_id: string | null;
  mailway_migration_id: string | null;
  servicios: Record<string, ServicioMigracion>;
  created_by: string | null;
  created_at: number;
  updated_at: number;
  pasada_at: number | null;
  terminada_at: number | null;
}

function leerJson<T>(texto: unknown, vacio: T): T {
  if (typeof texto !== 'string') return vacio;
  try {
    const v = JSON.parse(texto) as unknown;
    if (Array.isArray(vacio) ? Array.isArray(v) : !!v && typeof v === 'object' && !Array.isArray(v)) return v as T;
  } catch {
    /* columna ilegible: se lee vacía */
  }
  return vacio;
}

function parseDomainMigration(row: any): DomainMigrationRow {
  const { hosts_json, env_json, servicios_json, solo_web, ...rest } = row;
  const env = leerJson<Partial<EnvMigracion>>(env_json, {});
  return {
    ...rest,
    solo_web: !!solo_web,
    hosts: leerJson<HostMigracion[]>(hosts_json, []),
    env: { excluidas: Array.isArray(env.excluidas) ? env.excluidas : [], huella: typeof env.huella === 'string' ? env.huella : '' },
    servicios: leerJson<Record<string, ServicioMigracion>>(servicios_json, {}),
  };
}

/** Normaliza un nombre como lo guarda `domains` de un servicio: minúsculas y sin punto final. */
function nombreHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

/**
 * Da de alta un cambio de dominio. Lanza el error de SQLite
 * (`SQLITE_CONSTRAINT_UNIQUE`) si el proyecto ya tiene uno abierto: quien
 * llama lo comprueba antes con `getOpenDomainMigration`, dentro de su cerrojo.
 */
export function insertDomainMigration(row: {
  id?: string;
  project_id: string;
  from_domain: string;
  to_domain: string;
  estado?: EstadoMigracionDominio;
  paso?: string;
  error?: string | null;
  solo_web?: boolean;
  hosts: HostMigracion[];
  env: EnvMigracion;
  mailway_client_id?: string | null;
  mailway_migration_id?: string | null;
  servicios?: Record<string, ServicioMigracion>;
  created_by?: string | null;
}): DomainMigrationRow {
  const at = now();
  const migrationId = row.id ?? id('dmig');
  stmt(
    `INSERT INTO domain_migrations (id, project_id, from_domain, to_domain, estado, paso, error, solo_web, hosts_json, env_json,
       mailway_client_id, mailway_migration_id, servicios_json, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    migrationId,
    row.project_id,
    nombreHost(row.from_domain),
    nombreHost(row.to_domain),
    row.estado ?? 'preparando',
    row.paso ?? '',
    row.error ?? null,
    row.solo_web ? 1 : 0,
    JSON.stringify(row.hosts),
    JSON.stringify(row.env),
    row.mailway_client_id ?? null,
    row.mailway_migration_id ?? null,
    JSON.stringify(row.servicios ?? {}),
    row.created_by ?? null,
    at,
    at,
  );
  return getDomainMigration(migrationId)!;
}

export function getDomainMigration(migrationId: string): DomainMigrationRow | undefined {
  const row = stmt('SELECT * FROM domain_migrations WHERE id = ?').get(migrationId);
  return row ? parseDomainMigration(row) : undefined;
}

/** El cambio abierto del proyecto (el que no está terminado ni cancelado), o undefined. */
export function getOpenDomainMigration(projectId: string): DomainMigrationRow | undefined {
  const row = stmt(
    `SELECT * FROM domain_migrations WHERE project_id = ? AND estado NOT IN ('terminada','cancelada')`,
  ).get(projectId);
  return row ? parseDomainMigration(row) : undefined;
}

/** Cambios del proyecto, del más reciente al más antiguo. */
export function listDomainMigrations(projectId: string, limit = 50): DomainMigrationRow[] {
  return (stmt('SELECT * FROM domain_migrations WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(
    projectId,
    limit,
  ) as any[]).map(parseDomainMigration);
}

/**
 * Cambios de TODOS los proyectos en esos estados. Al arrancar, los que quedaron
 * a medias (`pasando`, `volviendo`, `dando_de_baja`) se marcan con un error
 * para que la interfaz ofrezca «Reintentar»: no se reanudan solos.
 */
export function listDomainMigrationsByEstado(estados: readonly EstadoMigracionDominio[]): DomainMigrationRow[] {
  if (estados.length === 0) return [];
  return (stmt(
    `SELECT * FROM domain_migrations WHERE estado IN (${estados.map(() => '?').join(',')}) ORDER BY created_at ASC, rowid ASC`,
  ).all(...estados) as any[]).map(parseDomainMigration);
}

export type DomainMigrationPatch = Partial<
  Pick<
    DomainMigrationRow,
    | 'estado'
    | 'paso'
    | 'error'
    | 'solo_web'
    | 'hosts'
    | 'env'
    | 'mailway_client_id'
    | 'mailway_migration_id'
    | 'servicios'
    | 'pasada_at'
    | 'terminada_at'
  >
>;

/** Campo del parche → columna y cómo se guarda (lista blanca, como el resto de `update*`). */
const DOMAIN_MIGRATION_COLUMNS: Record<keyof DomainMigrationPatch, (v: any) => [string, unknown]> = {
  estado: (v) => ['estado', v],
  paso: (v) => ['paso', v ?? ''],
  error: (v) => ['error', v ?? null],
  solo_web: (v) => ['solo_web', v ? 1 : 0],
  hosts: (v) => ['hosts_json', JSON.stringify(v ?? [])],
  env: (v) => ['env_json', JSON.stringify(v ?? { excluidas: [], huella: '' })],
  mailway_client_id: (v) => ['mailway_client_id', v ?? null],
  mailway_migration_id: (v) => ['mailway_migration_id', v ?? null],
  servicios: (v) => ['servicios_json', JSON.stringify(v ?? {})],
  pasada_at: (v) => ['pasada_at', v ?? null],
  terminada_at: (v) => ['terminada_at', v ?? null],
};

/**
 * Actualiza un cambio de dominio (y su `updated_at`). Con `siEstado`, solo si
 * su estado sigue siendo uno de esos: así dos acciones que leyeron el mismo
 * estado no pueden avanzar las dos. Devuelve si ha cambiado la fila.
 */
export function updateDomainMigration(
  migrationId: string,
  patch: DomainMigrationPatch,
  opts: { siEstado?: readonly EstadoMigracionDominio[] } = {},
): boolean {
  const sets: string[] = ['updated_at = ?'];
  const values: unknown[] = [now()];
  for (const [campo, valor] of Object.entries(patch)) {
    const columna = DOMAIN_MIGRATION_COLUMNS[campo as keyof DomainMigrationPatch];
    if (!columna || valor === undefined) continue;
    const [nombre, guardado] = columna(valor);
    sets.push(`${nombre} = ?`);
    values.push(guardado);
  }
  let where = 'id = ?';
  values.push(migrationId);
  if (opts.siEstado) {
    if (opts.siEstado.length === 0) return false;
    where += ` AND estado IN (${opts.siEstado.map(() => '?').join(',')})`;
    values.push(...opts.siEstado);
  }
  return stmt(`UPDATE domain_migrations SET ${sets.join(', ')} WHERE ${where}`).run(...values).changes > 0;
}

/**
 * Borra un cambio de dominio con todo lo que cuelga de él: sus instantáneas
 * (en cascada), su prepublicación y sus redirecciones, en una transacción. Es
 * la marcha atrás de «Preparar» cuando Mailway rechaza el cambio: sin borrar
 * también la prepublicación, sus nombres seguirían reservados al proyecto
 * (`listAssignedDomains`, `domainguard.ts`) sin ningún cambio que los use.
 * Devuelve si existía.
 */
export function deleteDomainMigration(migrationId: string): boolean {
  return db.transaction(() => {
    stmt('DELETE FROM domain_prepublished WHERE migration_id = ?').run(migrationId);
    stmt('DELETE FROM domain_redirects WHERE migration_id = ?').run(migrationId);
    stmt('DELETE FROM domain_migration_snapshots WHERE migration_id = ?').run(migrationId);
    return stmt('DELETE FROM domain_migrations WHERE id = ?').run(migrationId).changes > 0;
  })();
}

/**
 * Anota el despliegue de un servicio afectado sin pisar los de los demás: los
 * despliegues terminan cada uno a su tiempo y cada uno escribe solo su entrada
 * (leer y escribir en la misma transacción).
 */
export function setDomainMigrationServicio(migrationId: string, serviceId: string, servicio: ServicioMigracion | null): void {
  db.transaction(() => {
    const actual = getDomainMigration(migrationId);
    if (!actual) return;
    const servicios = { ...actual.servicios };
    if (servicio) servicios[serviceId] = servicio;
    else delete servicios[serviceId];
    updateDomainMigration(migrationId, { servicios });
  })();
}

/** Instantánea de un valor que el cambio de dominio sustituye (`domain_migration_snapshots`). */
export interface DomainMigrationSnapshotRow {
  migration_id: string;
  /** `domains` guarda la lista de dominios del servicio (en JSON) con la clave `domains`. */
  ambito: AmbitoVariableMigracion | 'domains';
  /** '' para las variables del proyecto. */
  service_id: string;
  key: string;
  valor_original: string;
  /** Lo que escribió el cambio; null si todavía no ha escrito nada. */
  valor_escrito: string | null;
}

/**
 * Guarda (o sustituye) la instantánea de un valor. Al pasar de nuevo tras
 * «Volver», el valor actual vuelve a ser el original y se sustituye la fila.
 */
export function putSnapshot(row: Omit<DomainMigrationSnapshotRow, 'service_id' | 'valor_escrito'> & {
  service_id?: string | null;
  valor_escrito?: string | null;
}): void {
  stmt(
    `INSERT INTO domain_migration_snapshots (migration_id, ambito, service_id, key, valor_original, valor_escrito)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(migration_id, ambito, service_id, key) DO UPDATE SET
       valor_original = excluded.valor_original, valor_escrito = excluded.valor_escrito`,
  ).run(row.migration_id, row.ambito, row.service_id ?? '', row.key, row.valor_original, row.valor_escrito ?? null);
}

export function listSnapshots(migrationId: string): DomainMigrationSnapshotRow[] {
  return stmt(
    'SELECT * FROM domain_migration_snapshots WHERE migration_id = ? ORDER BY ambito, service_id, key',
  ).all(migrationId) as DomainMigrationSnapshotRow[];
}

/** Los valores anteriores están en claro: se borran en cuanto el cambio termina. */
export function purgeSnapshots(migrationId: string): number {
  return stmt('DELETE FROM domain_migration_snapshots WHERE migration_id = ?').run(migrationId).changes;
}

/** Redirección de un nombre viejo al nuevo (`domain_redirects`). */
export interface DomainRedirectRow {
  host: string;
  project_id: string;
  to_host: string;
  migration_id: string | null;
  /** Desde cuándo es permanente (301/308); antes, temporal (302/307). */
  permanent_from: number;
  created_at: number;
}

export function getDomainRedirect(host: string): DomainRedirectRow | undefined {
  return stmt('SELECT * FROM domain_redirects WHERE host = ?').get(nombreHost(host)) as DomainRedirectRow | undefined;
}

/** Todas las redirecciones (las publica el proveedor HTTP de Traefik) o, con `migrationId`, las de ese cambio. */
export function listDomainRedirects(migrationId?: string): DomainRedirectRow[] {
  if (migrationId !== undefined) {
    return stmt('SELECT * FROM domain_redirects WHERE migration_id = ? ORDER BY host').all(migrationId) as DomainRedirectRow[];
  }
  return stmt('SELECT * FROM domain_redirects ORDER BY host').all() as DomainRedirectRow[];
}

/**
 * Crea las redirecciones (en una transacción). Repetirla con el mismo nombre
 * («Reintentar») la sustituye, pero nunca se apropia de la redirección de OTRO
 * proyecto: esa fila se deja como está (`domainguard.ts` ya impide llegar
 * aquí). Devuelve los nombres que NO ha escrito por ser de otro proyecto,
 * para que quien llama no dé por hecha una redirección que no existe.
 */
export function insertDomainRedirects(
  rows: readonly { host: string; project_id: string; to_host: string; migration_id?: string | null; permanent_from: number }[],
): string[] {
  const guardar = stmt(
    `INSERT INTO domain_redirects (host, project_id, to_host, migration_id, permanent_from, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(host) DO UPDATE SET to_host = excluded.to_host, migration_id = excluded.migration_id,
       permanent_from = excluded.permanent_from
     WHERE domain_redirects.project_id = excluded.project_id`,
  );
  const at = now();
  const ajenos: string[] = [];
  db.transaction(() => {
    for (const r of rows) {
      const host = nombreHost(r.host);
      const res = guardar.run(host, r.project_id, nombreHost(r.to_host), r.migration_id ?? null, r.permanent_from, at);
      if (res.changes === 0) ajenos.push(host);
    }
  })();
  return ajenos;
}

export function deleteDomainRedirects(migrationId: string): number {
  return stmt('DELETE FROM domain_redirects WHERE migration_id = ?').run(migrationId).changes;
}

/**
 * Quita las redirecciones del proyecto que salen de esos nombres. Al pasar, los
 * nombres nuevos pueden ser el origen de una redirección de un cambio anterior
 * (ida y vuelta entre dos dominios): el orden de `redirecciones.ts` ya no la
 * publica mientras el servicio los sirve, pero la fila sobraría y volvería a
 * salir en cuanto el servicio dejara de reclamarlos. Nunca toca las de otro
 * proyecto. Devuelve cuántas ha borrado.
 */
export function deleteDomainRedirectHosts(projectId: string, hosts: readonly string[]): number {
  const borrar = stmt('DELETE FROM domain_redirects WHERE project_id = ? AND host = ?');
  let borradas = 0;
  db.transaction(() => {
    for (const host of hosts) borradas += borrar.run(projectId, nombreHost(host)).changes;
  })();
  return borradas;
}

/** Nombre nuevo servido antes de pasar (`domain_prepublished`). */
export interface DomainPrepublishedRow {
  host: string;
  project_id: string;
  service_id: string;
  migration_id: string;
  /** Cuándo dio `ok` su DNS; null mientras no apunte aquí (y entonces no se publica). */
  dns_ok_at: number | null;
  created_at: number;
}

export function getPrepublished(host: string): DomainPrepublishedRow | undefined {
  return stmt('SELECT * FROM domain_prepublished WHERE host = ?').get(nombreHost(host)) as DomainPrepublishedRow | undefined;
}

/** Toda la prepublicación (la publica el proveedor HTTP de Traefik) o, con `migrationId`, la de ese cambio. */
export function listPrepublished(migrationId?: string): DomainPrepublishedRow[] {
  if (migrationId !== undefined) {
    return stmt('SELECT * FROM domain_prepublished WHERE migration_id = ? ORDER BY host').all(migrationId) as DomainPrepublishedRow[];
  }
  return stmt('SELECT * FROM domain_prepublished ORDER BY host').all() as DomainPrepublishedRow[];
}

/**
 * Anota los nombres que se prepublican (en una transacción). Repetirla
 * conserva `dns_ok_at` (el DNS es del nombre, no del servicio) y, como las
 * redirecciones, nunca se apropia de la fila de otro proyecto. Devuelve los
 * nombres que NO ha escrito por ser de otro proyecto.
 */
export function upsertPrepublished(
  rows: readonly { host: string; project_id: string; service_id: string; migration_id: string }[],
): string[] {
  const guardar = stmt(
    `INSERT INTO domain_prepublished (host, project_id, service_id, migration_id, dns_ok_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)
     ON CONFLICT(host) DO UPDATE SET service_id = excluded.service_id, migration_id = excluded.migration_id
     WHERE domain_prepublished.project_id = excluded.project_id`,
  );
  const at = now();
  const ajenos: string[] = [];
  db.transaction(() => {
    for (const r of rows) {
      const host = nombreHost(r.host);
      if (guardar.run(host, r.project_id, r.service_id, r.migration_id, at).changes === 0) ajenos.push(host);
    }
  })();
  return ajenos;
}

/** El DNS del nombre ya apunta aquí (`at`) o ha dejado de hacerlo (null). */
export function markPrepublishedDns(host: string, at: number | null): void {
  stmt('UPDATE domain_prepublished SET dns_ok_at = ? WHERE host = ?').run(at, nombreHost(host));
}

/** Retira la prepublicación del cambio (o solo la de un servicio, cuando su despliegue ya sirve los nombres). */
export function deletePrepublished(migrationId: string, serviceId?: string): number {
  if (serviceId !== undefined) {
    return stmt('DELETE FROM domain_prepublished WHERE migration_id = ? AND service_id = ?').run(migrationId, serviceId).changes;
  }
  return stmt('DELETE FROM domain_prepublished WHERE migration_id = ?').run(migrationId).changes;
}

// ---------- conectores de GitHub por proyecto ----------
export function insertGithubConnector(
  row: Omit<GithubConnectorRow, 'id' | 'created_at' | 'last_used_at'>,
): GithubConnectorRow {
  const full: GithubConnectorRow = { ...row, id: id('ghc'), created_at: now(), last_used_at: null };
  stmt(
    `INSERT INTO github_connectors (id, project_id, name, token, gh_login, token_type, created_by, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(full.id, full.project_id, full.name, full.token, full.gh_login, full.token_type, full.created_by, full.created_at, full.last_used_at);
  return full;
}

export function listGithubConnectors(projectId: string): GithubConnectorRow[] {
  return stmt('SELECT * FROM github_connectors WHERE project_id = ? ORDER BY created_at ASC')
    .all(projectId) as GithubConnectorRow[];
}

/** Todos los conectores con su proyecto, para el panel de control del admin. */
export function listAllGithubConnectors(): (GithubConnectorRow & { project_name: string; project_client: string | null })[] {
  return stmt(
      `SELECT c.*, p.name AS project_name, p.client AS project_client
       FROM github_connectors c JOIN projects p ON p.id = c.project_id
       ORDER BY p.name ASC, c.created_at ASC`,
    )
    .all() as (GithubConnectorRow & { project_name: string; project_client: string | null })[];
}

export function getGithubConnector(connectorId: string): GithubConnectorRow | undefined {
  return stmt('SELECT * FROM github_connectors WHERE id = ?').get(connectorId) as GithubConnectorRow | undefined;
}

export function countGithubConnectors(projectId: string): number {
  return (stmt('SELECT COUNT(*) AS c FROM github_connectors WHERE project_id = ?').get(projectId) as any).c;
}

export function touchGithubConnector(connectorId: string): void {
  stmt('UPDATE github_connectors SET last_used_at = ? WHERE id = ?').run(now(), connectorId);
}

// ---------- instalaciones de la GitHub App ----------

/**
 * Alta idempotente: reinstalar la misma cuenta sobre el mismo ámbito actualiza
 * la fila en vez de duplicarla (GitHub reutiliza el installation_id).
 */
export function upsertGithubInstallation(row: {
  installation_id: number;
  account_login: string;
  account_type: string;
  repo_selection: string;
  project_id: string | null;
  created_by: string;
  suspended?: boolean;
}): GithubInstallationRow {
  const existing = stmt(
      row.project_id === null
        ? 'SELECT * FROM github_installations WHERE installation_id = ? AND project_id IS NULL'
        : 'SELECT * FROM github_installations WHERE installation_id = ? AND project_id = ?',
    )
    .get(...(row.project_id === null ? [row.installation_id] : [row.installation_id, row.project_id])) as
    | GithubInstallationRow
    | undefined;

  if (existing) {
    stmt(
      `UPDATE github_installations
          SET account_login = ?, account_type = ?, repo_selection = ?, suspended = ?
        WHERE id = ?`,
    ).run(row.account_login, row.account_type, row.repo_selection, row.suspended ? 1 : 0, existing.id);
    return { ...existing, ...row, project_id: row.project_id, suspended: row.suspended ? 1 : 0 };
  }

  const full: GithubInstallationRow = {
    id: id('ghi'),
    installation_id: row.installation_id,
    account_login: row.account_login,
    account_type: row.account_type,
    repo_selection: row.repo_selection,
    project_id: row.project_id,
    created_by: row.created_by,
    created_at: now(),
    last_used_at: null,
    suspended: row.suspended ? 1 : 0,
  };
  stmt(
    `INSERT INTO github_installations
       (id, installation_id, account_login, account_type, repo_selection, project_id, created_by, created_at, last_used_at, suspended)
     VALUES (@id, @installation_id, @account_login, @account_type, @repo_selection, @project_id, @created_by, @created_at, @last_used_at, @suspended)`,
  ).run(full);
  return full;
}

/** Instalaciones utilizables desde un proyecto: las suyas y las globales. */
export function listGithubInstallationsForProject(projectId: string): GithubInstallationRow[] {
  return stmt(
      `SELECT * FROM github_installations
        WHERE project_id = ? OR project_id IS NULL
        ORDER BY project_id IS NULL, account_login`,
    )
    .all(projectId) as GithubInstallationRow[];
}

export function listAllGithubInstallations(): (GithubInstallationRow & { project_name: string | null })[] {
  return stmt(
      `SELECT i.*, p.name AS project_name
         FROM github_installations i LEFT JOIN projects p ON p.id = i.project_id
        ORDER BY i.created_at DESC`,
    )
    .all() as (GithubInstallationRow & { project_name: string | null })[];
}

export function getGithubInstallation(rowId: string): GithubInstallationRow | undefined {
  return stmt('SELECT * FROM github_installations WHERE id = ?').get(rowId) as GithubInstallationRow | undefined;
}

/** Filas (posiblemente varias, una por proyecto) de un número de instalación. */
export function listGithubInstallationsByNumber(installationId: number): GithubInstallationRow[] {
  return stmt('SELECT * FROM github_installations WHERE installation_id = ?')
    .all(installationId) as GithubInstallationRow[];
}

export function touchGithubInstallation(rowId: string): void {
  stmt('UPDATE github_installations SET last_used_at = ? WHERE id = ?').run(now(), rowId);
}

export function setGithubInstallationSuspended(installationId: number, suspended: boolean): void {
  stmt('UPDATE github_installations SET suspended = ? WHERE installation_id = ?').run(
    suspended ? 1 : 0,
    installationId,
  );
}

export function deleteGithubInstallation(rowId: string): boolean {
  return stmt('DELETE FROM github_installations WHERE id = ?').run(rowId).changes > 0;
}

/** Borra todas las filas de una instalación (la desinstalaron desde GitHub). */
export function deleteGithubInstallationsByNumber(installationId: number): number {
  return stmt('DELETE FROM github_installations WHERE installation_id = ?').run(installationId).changes;
}

export function deleteGithubConnector(connectorId: string): boolean {
  return stmt('DELETE FROM github_connectors WHERE id = ?').run(connectorId).changes > 0;
}

// ---------- auditoría ----------
/** Correo de quien actúa en una entrada de auditoría («correo», «correo · portal:Nombre»). */
export function emailDelActor(actor: string): string {
  const email = actor.split(' · ')[0].trim();
  return email.includes('@') ? email.toLowerCase() : '';
}

/**
 * Cuenta a la que pertenece una acción auditada. Primero por el destino
 * (`workspace` es su propio id; proyecto, servicio, presupuesto, factura,
 * solicitud y usuario, la cuenta a la que pertenecen) y, si no se puede, por
 * quien actúa cuando es un usuario de una cuenta. null si no hay cuenta (acciones
 * del sistema o de la administración sobre algo global).
 */
export function resolveAuditWorkspace(targetType: string | null, targetId: string | null, actor: string): string | null {
  const wsOf = (sql: string): string | null =>
    (stmt(sql).get(targetId) as { w: string | null } | undefined)?.w ?? null;
  let ws: string | null = null;
  if (targetType && targetId) {
    switch (targetType) {
      case 'workspace':
        ws = targetId;
        break;
      case 'project':
        ws = wsOf('SELECT workspace_id AS w FROM projects WHERE id = ?');
        break;
      case 'service':
        ws = wsOf('SELECT p.workspace_id AS w FROM services s JOIN projects p ON p.id = s.project_id WHERE s.id = ?');
        break;
      case 'quote':
        ws = wsOf('SELECT workspace_id AS w FROM quotes WHERE id = ?');
        break;
      case 'invoice':
        ws = wsOf('SELECT workspace_id AS w FROM workspace_invoices WHERE id = ?');
        break;
      case 'request':
        ws = wsOf('SELECT workspace_id AS w FROM requests WHERE id = ?');
        break;
      case 'user':
        ws = wsOf('SELECT workspace_id AS w FROM users WHERE id = ?');
        break;
    }
  }
  if (ws) return ws;
  const email = emailDelActor(actor);
  if (!email) return null;
  const row = stmt('SELECT workspace_id AS w FROM users WHERE email = ?').get(email) as { w: string | null } | undefined;
  return row?.w ?? null;
}

export function insertAudit(entry: Omit<AuditRow, 'id' | 'ts'>): void {
  const workspaceId =
    entry.workspace_id !== undefined
      ? entry.workspace_id
      : resolveAuditWorkspace(entry.target_type, entry.target_id, entry.actor);
  stmt(
    'INSERT INTO audit_log (id, ts, actor, action, target_type, target_id, detail, ip, workspace_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id('aud'), now(), entry.actor, entry.action, entry.target_type, entry.target_id, entry.detail, entry.ip, workspaceId);
}

export function listAudit(opts: { limit?: number; action?: string; projectId?: string } = {}): AuditRow[] {
  const limit = Math.min(opts.limit ?? 100, 500);
  if (opts.action) {
    // Es un filtro por PREFIJO literal: `%` y `_` escritos por el usuario se
    // escapan para que no actúen como comodines y devuelvan todo el registro.
    const prefijo = opts.action.replace(/[\\%_]/g, (c) => `\\${c}`);
    return stmt("SELECT * FROM audit_log WHERE action LIKE ? ESCAPE '\\' ORDER BY ts DESC, rowid DESC LIMIT ?")
      .all(`${prefijo}%`, limit) as AuditRow[];
  }
  return stmt('SELECT * FROM audit_log ORDER BY ts DESC, rowid DESC LIMIT ?').all(limit) as AuditRow[];
}

export function countFailedLogins(sinceMs: number): { count: number; ips: string[] } {
  // Se cuenta en SQL: bajo un ataque de fuerza bruta esta tabla tiene decenas
  // de miles de filas, y traerlas para contarlas en memoria en cada render del
  // panel de seguridad era lo que lo hacía lento justo cuando más se mira.
  const since = now() - sinceMs;
  const count = (
    stmt("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'login_failed' AND ts > ?").get(since) as { c: number }
  ).c;
  const ips = (
    stmt("SELECT DISTINCT COALESCE(ip, '?') AS ip FROM audit_log WHERE action = 'login_failed' AND ts > ? LIMIT 10")
      .all(since) as { ip: string }[]
  ).map((r) => r.ip);
  return { count, ips };
}

// ---------- alertas ----------
export function insertAlert(alert: {
  severity: AlertSeverity;
  type: string;
  project_id?: string | null;
  service_id?: string | null;
  workspace_id?: string | null;
  title: string;
  message: string;
  explanation?: string | null;
  dedupe_key?: string | null;
  rollback_to?: string | null;
  /** Ver `FireAlertInput.repetirTrasMs`. */
  repeat_after_ms?: number;
}): AlertRow | null {
  // Comprobación e inserción en la misma transacción: la deduplicación es una
  // lectura seguida de una escritura y no hay UNIQUE que la respalde.
  return db.transaction(() => insertAlertTx(alert))();
}

/** ¿Se ha avisado ya de esto, aunque la alerta esté resuelta? Para las tareas periódicas: `dedupe_key` solo evita la alerta, no el correo. */
export const yaAvisado = (clave: string): boolean => !!stmt('SELECT 1 FROM alerts WHERE dedupe_key = ? LIMIT 1').get(clave);

/** Cuándo salió la última alerta de esa clave, siga abierta o no; 0 si nunca. */
export const ultimaAlertaAt = (clave: string): number => (stmt('SELECT MAX(ts) AS at FROM alerts WHERE dedupe_key = ?').get(clave) as { at: number | null }).at ?? 0;

/** ¿Sigue abierta la alerta de esa clave? Para lo que se comprueba cada poco y puede volver: un correo por incidencia. */
export const alertaAbierta = (clave: string): boolean => !!stmt('SELECT 1 FROM alerts WHERE dedupe_key = ? AND resolved_at IS NULL LIMIT 1').get(clave);

/**
 * Si la alerta de esa clave se cerró hace menos de `ms`, la reabre con el texto de ahora y devuelve `true`: no es una
 * incidencia nueva. La que cerró una persona se queda cerrada, porque ya lo sabe.
 */
export function reabrirAlerta(clave: string, ms: number, titulo: string, mensaje: string): boolean {
  const ultima = stmt('SELECT id, dismissed_at FROM alerts WHERE dedupe_key = ? AND resolved_at > ? ORDER BY ts DESC LIMIT 1')
    .get(clave, now() - ms) as Pick<AlertRow, 'id' | 'dismissed_at'> | undefined;
  if (ultima && !ultima.dismissed_at) stmt('UPDATE alerts SET resolved_at = NULL, title = ?, message = ? WHERE id = ?').run(titulo, mensaje, ultima.id);
  return !!ultima;
}

/** Deja abierta esa misma alerta con el dato de ahora. No es una alerta nueva: no sale otro mensaje. */
function ponerAlDia(alertaId: string, alert: Parameters<typeof insertAlert>[0]): void {
  stmt('UPDATE alerts SET resolved_at = NULL, severity = ?, title = ?, message = ?, explanation = ?, rollback_to = ? WHERE id = ?')
    .run(alert.severity, alert.title, alert.message, alert.explanation ?? null, alert.rollback_to ?? null, alertaId);
}

function insertAlertTx(alert: Parameters<typeof insertAlert>[0]): AlertRow | null {
  if (alert.dedupe_key) {
    const abierta = stmt('SELECT id, title, message FROM alerts WHERE dedupe_key = ? AND resolved_at IS NULL')
      .get(alert.dedupe_key) as Pick<AlertRow, 'id' | 'title' | 'message'> | undefined;
    if (abierta) {
      if (abierta.title !== alert.title || abierta.message !== alert.message) ponerAlDia(abierta.id, alert);
      return null;
    }
    if (alert.repeat_after_ms) {
      const desde = now() - alert.repeat_after_ms;
      const reciente = stmt('SELECT id, dismissed_at FROM alerts WHERE (ts > ? OR dismissed_at > ?) AND dedupe_key = ? ORDER BY ts DESC LIMIT 1')
        .get(desde, desde, alert.dedupe_key) as Pick<AlertRow, 'id' | 'dismissed_at'> | undefined;
      if (reciente) {
        // Si la cerró una persona, ya lo sabe: no vuelve hasta que pase el plazo desde que la cerró.
        if (!reciente.dismissed_at) ponerAlDia(reciente.id, alert);
        return null;
      }
    }
  }
  const row: AlertRow = {
    id: id('alr'),
    ts: now(),
    severity: alert.severity,
    type: alert.type,
    project_id: alert.project_id ?? null,
    service_id: alert.service_id ?? null,
    title: alert.title,
    message: alert.message,
    explanation: alert.explanation ?? null,
    dedupe_key: alert.dedupe_key ?? null,
    resolved_at: null,
    read_at: null,
    rollback_to: alert.rollback_to ?? null,
  };
  stmt(
    `INSERT INTO alerts (id, ts, severity, type, project_id, service_id, workspace_id, title, message, explanation, dedupe_key, resolved_at, read_at, rollback_to)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.ts, row.severity, row.type, row.project_id, row.service_id, alert.workspace_id ?? null, row.title, row.message, row.explanation, row.dedupe_key, row.resolved_at, row.read_at, row.rollback_to);
  return row;
}

/** Alertas por cuenta de cliente, para la vista del workspace. */
export function listWorkspaceAlerts(workspaceId: string, openOnly = true): AlertRow[] {
  const sql = openOnly
    ? 'SELECT * FROM alerts WHERE workspace_id = ? AND resolved_at IS NULL ORDER BY ts DESC LIMIT 50'
    : 'SELECT * FROM alerts WHERE workspace_id = ? ORDER BY ts DESC LIMIT 50';
  return stmt(sql).all(workspaceId) as AlertRow[];
}

export function listAlerts(opts: { limit?: number; openOnly?: boolean; projectIds?: string[] } = {}): AlertRow[] {
  const limit = Math.min(opts.limit ?? 50, 200);
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.openOnly) where.push('resolved_at IS NULL');
  if (opts.projectIds) {
    // Restricción por workspaces: las alertas de servidor (sin proyecto) quedan fuera.
    if (opts.projectIds.length === 0) return [];
    where.push(`project_id IN (${opts.projectIds.map(() => '?').join(',')})`);
    params.push(...opts.projectIds);
  }
  const sql = `SELECT * FROM alerts${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ts DESC LIMIT ?`;
  return stmt(sql).all(...params, limit) as AlertRow[];
}

export function getAlert(alertId: string): AlertRow | undefined {
  return stmt('SELECT * FROM alerts WHERE id = ?').get(alertId) as AlertRow | undefined;
}

/** Lo que ya se ha cerrado no cuenta: la campana avisa de lo que queda. */
export function countUnreadAlerts(projectIds?: string[]): number {
  const sinLeer = 'SELECT COUNT(*) AS c FROM alerts WHERE read_at IS NULL AND resolved_at IS NULL';
  if (projectIds) {
    if (projectIds.length === 0) return 0;
    return (stmt(`${sinLeer} AND project_id IN (${projectIds.map(() => '?').join(',')})`).get(...projectIds) as any).c;
  }
  return (stmt(sinLeer).get() as any).c;
}

/** `salvo`: tipos que se quedan sin leer (un token no da por leído lo que la persona debe ver). */
export function markAlertsRead(projectIds?: string[], salvo: readonly string[] = []): void {
  if (projectIds && projectIds.length === 0) return;
  const enLista = (valores: readonly string[]) => valores.map(() => '?').join(',');
  const sql =
    'UPDATE alerts SET read_at = ? WHERE read_at IS NULL' +
    (projectIds ? ` AND project_id IN (${enLista(projectIds)})` : '') +
    (salvo.length ? ` AND type NOT IN (${enLista(salvo)})` : '');
  stmt(sql).run(now(), ...(projectIds ?? []), ...salvo);
}

/**
 * El mismo aviso otra vez, sin otro distinto con ese título entre medias: no es
 * una noticia nueva, así que sube el que hay y vuelve a contar como no leído.
 */
export function subirAvisoRepetido(type: string, title: string, message: string): boolean {
  const ultimo = stmt('SELECT id, message FROM alerts WHERE type = ? AND title = ? AND resolved_at IS NULL ORDER BY ts DESC, rowid DESC LIMIT 1')
    .get(type, title) as Pick<AlertRow, 'id' | 'message'> | undefined;
  if (ultimo?.message !== message) return false;
  stmt('UPDATE alerts SET ts = ?, read_at = NULL WHERE id = ?').run(now(), ultimo.id);
  return true;
}

/** La cierra una persona. Cuando desaparece la causa se cierra por su clave o por su servicio. */
export function resolveAlert(alertId: string): boolean {
  const ahora = now();
  const res = stmt('UPDATE alerts SET resolved_at = ?, dismissed_at = ? WHERE id = ? AND resolved_at IS NULL').run(ahora, ahora, alertId);
  return res.changes > 0;
}

export function resolveAlertsByDedupe(dedupeKey: string): AlertRow[] {
  const open = stmt('SELECT * FROM alerts WHERE dedupe_key = ? AND resolved_at IS NULL')
    .all(dedupeKey) as AlertRow[];
  if (open.length > 0) {
    stmt('UPDATE alerts SET resolved_at = ? WHERE dedupe_key = ? AND resolved_at IS NULL').run(now(), dedupeKey);
  }
  return open;
}

/**
 * Resuelve las alertas abiertas de un servicio para un tipo, por (service_id, type)
 * en vez de por dedupe_key. Equivale a la clave para las alertas bien formadas
 * (su dedupe_key es `${serviceId}:${type}`) pero además limpia las heredadas sin
 * clave (p. ej. `deploy_failed` antiguas), que si no se quedarían abiertas para siempre.
 */
export function resolveOpenServiceAlerts(serviceId: string, type: string): AlertRow[] {
  const open = stmt('SELECT * FROM alerts WHERE service_id = ? AND type = ? AND resolved_at IS NULL')
    .all(serviceId, type) as AlertRow[];
  if (open.length > 0) {
    stmt('UPDATE alerts SET resolved_at = ? WHERE service_id = ? AND type = ? AND resolved_at IS NULL').run(
      now(),
      serviceId,
      type,
    );
  }
  return open;
}

/**
 * Cierra (resuelve y marca como leídas) las alertas de un proyecto o servicio
 * que se va a borrar. Sin esto, las abiertas no se resolvían nunca —el monitor
 * solo recorre servicios vivos— y seguían contando en la campana; resueltas,
 * caducan a los 90 días con la poda de las resueltas, como cualquier otra.
 */
export function closeAlertsFor(target: { projectId: string } | { serviceId: string }): void {
  const [col, value] = 'projectId' in target ? ['project_id', target.projectId] : ['service_id', target.serviceId];
  const ts = now();
  stmt(
    `UPDATE alerts SET resolved_at = COALESCE(resolved_at, ?), read_at = COALESCE(read_at, ?)
      WHERE ${col} = ? AND (resolved_at IS NULL OR read_at IS NULL)`,
  ).run(ts, ts, value);
}

/** Resuelve las alertas abiertas de un servicio, de cualquier tipo salvo los de `exceptTypes`. */
export function resolveAllOpenServiceAlerts(serviceId: string, exceptTypes: readonly string[] = []): AlertRow[] {
  const open = (stmt('SELECT * FROM alerts WHERE service_id = ? AND resolved_at IS NULL').all(serviceId) as AlertRow[])
    .filter((a) => !exceptTypes.includes(a.type));
  if (open.length > 0) {
    const upd = stmt('UPDATE alerts SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL');
    const ts = now();
    db.transaction(() => {
      for (const a of open) upd.run(ts, a.id);
    })();
  }
  return open;
}

/**
 * Incidencias para la página de estado: alertas de los tipos dados, abiertas
 * o resueltas después de `resolvedSince`. Consulta dedicada — pasar por la
 * ventana de listAlerts podía expulsar una incidencia abierta si había >100
 * alertas más recientes de otros tipos.
 */
export function listProjectIncidents(projectId: string, types: string[], resolvedSince: number): AlertRow[] {
  if (types.length === 0) return [];
  const placeholders = types.map(() => '?').join(',');
  return stmt(
      `SELECT * FROM alerts WHERE project_id = ? AND type IN (${placeholders})
       AND (resolved_at IS NULL OR resolved_at > ?) ORDER BY ts DESC LIMIT 20`,
    )
    .all(projectId, ...types, resolvedSince) as AlertRow[];
}

/** Metadatos de actividad por proyecto para el panel: último despliegue y alertas abiertas. */
export interface ProjectDashboardMeta {
  lastDeployAt: number | null;
  openAlerts: number;
  /** Despliegues en marcha: el panel avisa de que hay versiones saliendo. */
  activeDeploys: number;
}

export function projectDashboardMeta(): Record<string, ProjectDashboardMeta> {
  const out: Record<string, ProjectDashboardMeta> = {};
  const entry = (pid: string): ProjectDashboardMeta =>
    (out[pid] ??= { lastDeployAt: null, openAlerts: 0, activeDeploys: 0 });

  const deploys = stmt('SELECT s.project_id AS pid, MAX(d.created_at) AS m FROM deployments d JOIN services s ON s.id = d.service_id GROUP BY s.project_id')
    .all() as { pid: string; m: number }[];
  for (const r of deploys) entry(r.pid).lastDeployAt = r.m;

  const alerts = stmt('SELECT project_id AS pid, COUNT(*) AS c FROM alerts WHERE resolved_at IS NULL AND project_id IS NOT NULL GROUP BY project_id')
    .all() as { pid: string; c: number }[];
  for (const r of alerts) entry(r.pid).openAlerts = r.c;

  const running = stmt(
      `SELECT s.project_id AS pid, COUNT(*) AS c
         FROM deployments d JOIN services s ON s.id = d.service_id
        WHERE d.status IN ('queued', 'building', 'deploying')
        GROUP BY s.project_id`,
    )
    .all() as { pid: string; c: number }[];
  for (const r of running) entry(r.pid).activeDeploys = r.c;

  return out;
}

export function openAlertCountsByService(projectId: string): Record<string, number> {
  const rows = stmt('SELECT service_id, COUNT(*) AS c FROM alerts WHERE project_id = ? AND resolved_at IS NULL AND service_id IS NOT NULL GROUP BY service_id')
    .all(projectId) as { service_id: string; c: number }[];
  const out: Record<string, number> = {};
  for (const r of rows) out[r.service_id] = r.c;
  return out;
}

/**
 * `openAlertCountsByService` para varios proyectos en una consulta (por
 * lotes). Las vistas globales (Monitor, Sitios) lo pedían proyecto a proyecto
 * en cada sondeo.
 */
export function openAlertCountsByServiceForProjects(projectIds: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const lote of lotes([...new Set(projectIds)])) {
    const rows = stmt(
      `SELECT service_id, COUNT(*) AS c FROM alerts
        WHERE project_id IN (${lote.map(() => '?').join(',')}) AND resolved_at IS NULL AND service_id IS NOT NULL
        GROUP BY service_id`,
    ).all(...lote) as { service_id: string; c: number }[];
    for (const r of rows) out[r.service_id] = r.c;
  }
  return out;
}

export function markStaleDeploymentsFailed(): number {
  const res = stmt(
      `UPDATE deployments SET status = 'failed', error = 'Interrumpido por reinicio del servidor', finished_at = ?, interrupted = 1
       WHERE status IN ('queued', 'building', 'deploying')`,
    )
    .run(now());
  return res.changes;
}

/**
 * Despliegues cortados por un reinicio o un apagado que aún no se han tratado:
 * el último de cada servicio, si es uno de ellos (si después hubo otro, ya no
 * hay nada que reanudar). Los marca todos como tratados en la misma
 * transacción, para que el siguiente arranque no los vuelva a reintentar.
 */
export function takeInterruptedDeployments(): DeploymentRow[] {
  return db.transaction(() => {
    const rows = stmt(
      `SELECT d.id, d.service_id, d.status, d.trigger, d.commit_sha, d.commit_msg, d.image_tag, d.error, d.diagnosis,
              d.build_key, d.repo_config, d.force_build, d.target_commit, d.interrupted, d.created_at, d.finished_at
         FROM deployments d
        WHERE d.interrupted = 1
          AND d.id = (SELECT d2.id FROM deployments d2 WHERE d2.service_id = d.service_id
                       ORDER BY d2.created_at DESC, d2.rowid DESC LIMIT 1)`,
    ).all() as Omit<DeploymentRow, 'logs'>[];
    stmt('UPDATE deployments SET interrupted = 2 WHERE interrupted = 1').run();
    return rows.map((r) => ({ ...r, logs: '' }));
  })();
}

// ---------- planes de facturación ----------
export function listPlans(includeArchived = true): PlanRow[] {
  const sql = includeArchived
    ? 'SELECT * FROM plans ORDER BY price_cents ASC, created_at ASC'
    : 'SELECT * FROM plans WHERE archived = 0 ORDER BY price_cents ASC, created_at ASC';
  return stmt(sql).all() as PlanRow[];
}

export function getPlan(planId: string): PlanRow | undefined {
  return stmt('SELECT * FROM plans WHERE id = ?').get(planId) as PlanRow | undefined;
}

export function getDefaultPlan(): PlanRow | undefined {
  return stmt('SELECT * FROM plans WHERE is_default = 1 AND archived = 0 ORDER BY created_at ASC LIMIT 1').get() as
    | PlanRow
    | undefined;
}

export function planSlugExists(slug: string): boolean {
  return !!stmt('SELECT 1 FROM plans WHERE slug = ?').get(slug);
}

type PlanInput = Omit<PlanRow, 'id' | 'slug' | 'created_at' | 'consumption_mode' | 'cpu_ceiling' | 'memory_ceiling_mb' | 'overage_products'> &
  Partial<Pick<PlanRow, 'consumption_mode' | 'cpu_ceiling' | 'memory_ceiling_mb' | 'overage_products'>>;

export function createPlan(name: string, fields: Omit<PlanInput, 'name'>): PlanRow {
  let slug = slugify(name);
  let i = 2;
  while (planSlugExists(slug)) slug = `${slugify(name)}-${i++}`;
  const row: PlanRow = {
    consumption_mode: 'cerrado', cpu_ceiling: null, memory_ceiling_mb: null, overage_products: '[]',
    ...fields, name, id: id('pln'), slug, created_at: now(),
  };
  stmt(
    `INSERT INTO plans (id, name, slug, price_cents, currency, interval, cpu_cores, memory_mb, disk_mb, max_projects, max_services, max_members, modules, is_default, archived, discount_pct, consumption_mode, cpu_ceiling, memory_ceiling_mb, overage_products, created_at)
     VALUES (@id, @name, @slug, @price_cents, @currency, @interval, @cpu_cores, @memory_mb, @disk_mb, @max_projects, @max_services, @max_members, @modules, @is_default, @archived, @discount_pct, @consumption_mode, @cpu_ceiling, @memory_ceiling_mb, @overage_products, @created_at)`,
  ).run(row);
  if (row.is_default) clearOtherDefaultPlans(row.id);
  return row;
}

const PLAN_COLUMNS = new Set([
  'name', 'price_cents', 'currency', 'interval', 'cpu_cores', 'memory_mb', 'disk_mb',
  'max_projects', 'max_services', 'max_members', 'modules', 'is_default', 'archived', 'discount_pct',
  'consumption_mode', 'cpu_ceiling', 'memory_ceiling_mb', 'overage_products',
]);

export function updatePlan(planId: string, fields: Record<string, unknown>): void {
  const keys = Object.keys(fields).filter((k) => PLAN_COLUMNS.has(k));
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  stmt(`UPDATE plans SET ${sets} WHERE id = ?`).run(...keys.map((k) => fields[k]), planId);
  if (fields.is_default === 1) clearOtherDefaultPlans(planId);
}

function clearOtherDefaultPlans(keepId: string): void {
  stmt('UPDATE plans SET is_default = 0 WHERE id <> ?').run(keepId);
}

export function deletePlan(planId: string): void {
  stmt('DELETE FROM plans WHERE id = ?').run(planId);
}

export function countWorkspacesOnPlan(planId: string): number {
  return (stmt('SELECT COUNT(*) AS c FROM workspaces WHERE plan_id = ?').get(planId) as any).c;
}

// ---------- workspaces (cuentas de cliente) ----------
function uniqueWorkspaceSlug(name: string): string {
  const base = slugify(name);
  let slug = base;
  let i = 2;
  while (stmt('SELECT 1 FROM workspaces WHERE slug = ?').get(slug)) slug = `${base}-${i++}`;
  return slug;
}

export interface WorkspaceInit {
  plan_id?: string | null;
  cpu_cores?: number | null;
  memory_mb?: number | null;
  disk_mb?: number | null;
  max_projects?: number | null;
  max_services?: number | null;
  max_members?: number | null;
  modules_override?: string | null;
  billing_email?: string | null;
  billing_day?: number;
  notes?: string | null;
}

/** Crea un workspace con valores por defecto (las cuotas en null heredan del plan). */
export function createWorkspaceRow(name: string, init: WorkspaceInit = {}): WorkspaceRow {
  const row: WorkspaceRow = {
    id: id('wsp'),
    name,
    slug: uniqueWorkspaceSlug(name),
    plan_id: init.plan_id ?? null,
    cpu_cores: init.cpu_cores ?? null,
    memory_mb: init.memory_mb ?? null,
    disk_mb: init.disk_mb ?? null,
    max_projects: init.max_projects ?? null,
    max_services: init.max_services ?? null,
    max_members: init.max_members ?? null,
    modules_override: init.modules_override ?? null,
    owner_disabled_modules: '[]',
    status: 'active',
    billing_email: init.billing_email ?? null,
    billing_tax_id: null,
    billing_address: null,
    billing_country: DEFAULT_COUNTRY,
    billing_day: init.billing_day ?? 1,
    discount_pct: null, // hereda el descuento del plan mientras no se fije uno propio
    // Ancla del aniversario de las cuotas anuales: la contratación del plan.
    plan_since: init.plan_id ? now() : null,
    // La facturación arranca en el alta: el primer ciclo se prorratea desde aquí.
    last_billed_period_end: now(),
    dunning_stage: 0,
    dunning_since: null,
    last_dunning_action_at: null,
    dunning_exempt: 0,
    billing_exempt: 0,
    ai_suspended: 0,
    notes: init.notes ?? null,
    // Sin modo propio: la cuenta nueva hereda el modo de consumo de su plan.
    consumption_mode: null,
    cpu_ceiling: null,
    memory_ceiling_mb: null,
    created_at: now(),
  };
  stmt(
    `INSERT INTO workspaces (id, name, slug, plan_id, cpu_cores, memory_mb, disk_mb, max_projects, max_services, max_members, modules_override, owner_disabled_modules, status, billing_email, billing_tax_id, billing_address, billing_country, billing_day, plan_since, last_billed_period_end, notes, created_at)
     VALUES (@id, @name, @slug, @plan_id, @cpu_cores, @memory_mb, @disk_mb, @max_projects, @max_services, @max_members, @modules_override, @owner_disabled_modules, @status, @billing_email, @billing_tax_id, @billing_address, @billing_country, @billing_day, @plan_since, @last_billed_period_end, @notes, @created_at)`,
  ).run(row);
  // Primer tramo del historial de plan: desde la contratación (o el alta si no hay plan).
  recordPlanChange(row.id, row.plan_id, row.plan_since ?? row.created_at);
  // Código de cliente (`NB-XXXX`): lo llevan sus facturas y correos y es con el que habla por WhatsApp.
  // Durante `initDb` la columna puede no existir aún: la rellena `ensureWhatsappSchema` al final.
  if (codigoClienteListo) row.client_code = asignarCodigoCliente(row.id);
  return row;
}

export function listWorkspaces(): WorkspaceRow[] {
  return stmt('SELECT * FROM workspaces ORDER BY name ASC').all() as WorkspaceRow[];
}

/**
 * Reutiliza el workspace cuyo nombre coincide (sin distinguir mayúsculas ni
 * espacios) o crea uno nuevo con el plan por defecto. Fuente única para asignar
 * un proyecto a un cliente por su nombre (creación e importación de Railway).
 */
export function getOrCreateWorkspaceByName(name: string): WorkspaceRow {
  const key = name.trim().toLowerCase();
  const existing = (stmt('SELECT * FROM workspaces').all() as WorkspaceRow[]).find(
    (w) => w.name.trim().toLowerCase() === key,
  );
  if (existing) return existing;
  return createWorkspaceRow(name.trim(), { plan_id: getDefaultPlan()?.id ?? null });
}

export function getWorkspace(workspaceId: string): WorkspaceRow | undefined {
  return stmt('SELECT * FROM workspaces WHERE id = ?').get(workspaceId) as WorkspaceRow | undefined;
}

const WORKSPACE_COLUMNS = new Set([
  'name', 'plan_id', 'cpu_cores', 'memory_mb', 'disk_mb', 'max_projects', 'max_services',
  'max_members', 'modules_override', 'owner_disabled_modules', 'status', 'billing_email',
  'billing_tax_id', 'billing_address', 'billing_country', 'billing_day', 'discount_pct', 'notes',
  'ai_suspended', 'dunning_stage', 'dunning_since', 'last_dunning_action_at', 'dunning_exempt', 'billing_exempt',
  'plan_since', 'last_billed_period_end',
  // Presupuestos y solicitudes: persona de contacto de la cuenta.
  'contact_name', 'contact_phone',
  // Clasificación del operador (lista JSON de etiquetas).
  'tags',
  // Modo de consumo y techos propios de la cuenta (NULL = hereda del plan).
  'consumption_mode', 'cpu_ceiling', 'memory_ceiling_mb',
]);

export function updateWorkspace(workspaceId: string, fields: Record<string, unknown>): void {
  const keys = Object.keys(fields).filter((k) => WORKSPACE_COLUMNS.has(k));
  if (keys.length === 0) return;
  exigirCambioPermitido(workspaceId, fields);
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  stmt(`UPDATE workspaces SET ${sets} WHERE id = ?`).run(...keys.map((k) => fields[k]), workspaceId);
  // Al renombrar, refresca el reflejo denormalizado en sus proyectos (agrupación de la UI).
  if (typeof fields.name === 'string') {
    stmt('UPDATE projects SET client = ? WHERE workspace_id = ?').run(fields.name, workspaceId);
  }
}

/** El número deja su cuenta: lo que el equipo anotó sobre ella no pasa a la siguiente. Las notas se conservan con su cuenta. */
export function vaciarBandejaWhatsapp(de: { waId: string } | { workspaceId: string }): void {
  const [columna, valor] = 'waId' in de ? ['wa_id', de.waId] : ['workspace_id', de.workspaceId];
  stmt(
    `UPDATE whatsapp_bandeja SET etiquetas = '[]', tema = NULL, resumen = NULL, resumen_at = NULL, mantener_abierta = 0
      WHERE conversation_id IN (SELECT id FROM whatsapp_conversations WHERE ${columna} = ?)`,
  ).run(valor);
}

export function deleteWorkspace(workspaceId: string): void {
  // Lo hablado por WhatsApp es de quien ha sido cliente: no lo lee quien escriba después desde ese número.
  // Y su parte queda marcada como suya: la cuenta siguiente de ese número no la recibe en su copia.
  stmt(
    `INSERT INTO whatsapp_tramos (id, conversation_id, workspace_id, desde, hasta)
     SELECT 'wtr_' || lower(hex(randomblob(8))), c.id, c.workspace_id,
            COALESCE((SELECT MAX(hasta) FROM whatsapp_tramos t WHERE t.conversation_id = c.id), 0),
            MAX(?, COALESCE((SELECT MAX(created_at) + 1 FROM whatsapp_messages m WHERE m.conversation_id = c.id), 0))
       FROM whatsapp_conversations c WHERE c.workspace_id = ?`,
  ).run(now(), workspaceId);
  stmt('UPDATE whatsapp_conversations SET historial_desde = ? WHERE workspace_id = ?').run(now(), workspaceId);
  vaciarBandejaWhatsapp({ workspaceId });
  // Los proyectos quedan sin asignar (no se borran): SET NULL manual + limpia el reflejo.
  retirarAccesosWeb({ workspaceId });
  stmt('UPDATE projects SET workspace_id = NULL, client = NULL WHERE workspace_id = ?').run(workspaceId);
  // Los sub-usuarios del workspace se quedan huérfanos: se borran en cascada lógica desde la ruta.
  stmt('DELETE FROM workspaces WHERE id = ?').run(workspaceId);
}

// ---------- historial de plan por tramos ----------
/**
 * Abre un tramo nuevo en el historial de plan y cierra el vigente. Idempotente
 * frente a un PATCH que no toca el plan: si el tramo abierto ya es de ese plan, no
 * parte nada (si no, editar el nombre de la cuenta trocearía el historial).
 */
export function recordPlanChange(workspaceId: string, planId: string | null, atMs = now()): void {
  const abierto = stmt('SELECT * FROM workspace_plan_periods WHERE workspace_id = ? AND to_ms IS NULL ORDER BY from_ms DESC LIMIT 1')
    .get(workspaceId) as PlanPeriodRow | undefined;
  if (abierto && abierto.plan_id === planId) return;
  const plan = planId ? getPlan(planId) : undefined;
  db.transaction(() => {
    if (abierto) {
      // Un tramo que se cerraría en su propio instante de apertura (dos cambios de
      // plan seguidos) no cubre nada y solo ensuciaría el historial: se descarta.
      if (abierto.from_ms >= atMs) stmt('DELETE FROM workspace_plan_periods WHERE id = ?').run(abierto.id);
      else stmt('UPDATE workspace_plan_periods SET to_ms = ? WHERE id = ?').run(atMs, abierto.id);
    }
    stmt(
      `INSERT INTO workspace_plan_periods (id, workspace_id, plan_id, plan_name, price_cents, currency, interval, from_ms, to_ms, created_at)
       VALUES (@id, @workspace_id, @plan_id, @plan_name, @price_cents, @currency, @interval, @from_ms, NULL, @created_at)`,
    ).run({
      id: id('wpp'),
      workspace_id: workspaceId,
      plan_id: planId,
      plan_name: plan?.name ?? null,
      price_cents: plan?.price_cents ?? null,
      currency: plan?.currency ?? null,
      interval: plan?.interval ?? null,
      from_ms: atMs,
      created_at: now(),
    });
  })();
}

/**
 * Tramos del historial que solapan `[from, to)`, del más antiguo al más reciente.
 * Devuelve vacío si la cuenta no tiene historial; quien factura decide entonces el
 * respaldo (el plan vigente para todo el ciclo, que es lo que se hacía antes).
 */
export function listPlanPeriodsInRange(workspaceId: string, from: number, to: number): PlanPeriodRow[] {
  return stmt(
      `SELECT * FROM workspace_plan_periods
        WHERE workspace_id = ? AND from_ms < ? AND (to_ms IS NULL OR to_ms > ?)
        ORDER BY from_ms ASC`,
    )
    .all(workspaceId, to, from) as PlanPeriodRow[];
}

/** Historial completo de una cuenta, del más reciente al más antiguo (ficha y auditoría). */
export function listPlanPeriods(workspaceId: string): PlanPeriodRow[] {
  return stmt('SELECT * FROM workspace_plan_periods WHERE workspace_id = ? ORDER BY from_ms DESC')
    .all(workspaceId) as PlanPeriodRow[];
}

/**
 * Primera vez que la cuenta contrató ese plan. Ancla el aniversario de una cuota
 * ANUAL: anclarlo en el tramo haría que irse y volver al mismo plan dentro del año
 * devengara una segunda anualidad ya cobrada.
 */
export function planContractedSince(workspaceId: string, planId: string): number | null {
  const row = stmt('SELECT MIN(from_ms) AS m FROM workspace_plan_periods WHERE workspace_id = ? AND plan_id = ?')
    .get(workspaceId, planId) as { m: number | null };
  return row.m ?? null;
}

/**
 * Abre el primer tramo de las cuentas que aún no tienen historial, en la fecha de
 * contratación del plan (o el alta). Sin esto, el primer ciclo tras el despliegue
 * caería al respaldo «plan vigente todo el ciclo» para siempre. Se reintenta
 * mientras queden cuentas sin tramo, y `createWorkspaceRow` abre el suyo, así que
 * las nuevas nunca dependen de esta migración.
 */
function backfillPlanPeriods(): void {
  if (getSetting('migrations:plan_periods_v1') === 'done') return;
  db.transaction(() => {
    const sinHistorial = stmt(
        `SELECT w.id, w.plan_id, w.plan_since, w.created_at FROM workspaces w
          WHERE NOT EXISTS (SELECT 1 FROM workspace_plan_periods p WHERE p.workspace_id = w.id)`,
      )
      .all() as { id: string; plan_id: string | null; plan_since: number | null; created_at: number }[];
    for (const w of sinHistorial) recordPlanChange(w.id, w.plan_id, w.plan_since ?? w.created_at);
    setSetting('migrations:plan_periods_v1', 'done');
  })();
}

// ---------- cuota agregada del workspace (a todos sus proyectos en total) ----------
/** Todos los servicios de todos los proyectos de un workspace (para la cuota agregada). */
export function listWorkspaceServices(workspaceId: string): ServiceRow[] {
  return (
    stmt(
        `SELECT s.* FROM services s JOIN projects p ON p.id = s.project_id WHERE p.workspace_id = ? ORDER BY s.created_at ASC`,
      )
      .all(workspaceId) as any[]
  ).map(parseService);
}

export function countWorkspaceServices(workspaceId: string): number {
  return (
    stmt('SELECT COUNT(*) AS c FROM services s JOIN projects p ON p.id = s.project_id WHERE p.workspace_id = ?')
      .get(workspaceId) as any
  ).c;
}

/**
 * Consumo de UN cubo horario, la única fórmula para todas las lecturas (uso de
 * la cuenta, serie, por proyecto, facturación y exceso), en las unidades de
 * siempre: %·h de CPU (100 = un núcleo durante una hora) y bytes·h de RAM.
 *
 * Un cubo con la medida real (`cpu_ns`, `mem_byte_s`) cuenta lo consumido en el
 * tiempo: 10 minutos a un núcleo son 0,17 núcleo·h. Los cubos anteriores no la
 * tienen y siguen con la fórmula antigua (la media de las muestras, como si el
 * servicio hubiera corrido la hora entera): no se reescribe el histórico.
 */
const CPU_PCT_HORAS_SQL = `CASE
  WHEN m.cpu_ns IS NOT NULL THEN m.cpu_ns / 36000000000.0
  WHEN m.samples > 0 THEN m.cpu_sum * 1.0 / m.samples
  ELSE 0 END`;
const MEM_BYTE_HORAS_SQL = `CASE
  WHEN m.mem_byte_s IS NOT NULL THEN m.mem_byte_s / 3600.0
  WHEN m.samples > 0 THEN m.mem_sum * 1.0 / m.samples
  ELSE 0 END`;

/** Bytes de un MB de cuota, como los cuenta Docker al aplicar el límite. */
const BYTES_POR_MB = 1024 * 1024;

/** Anota la cuota vigente de la cuenta en la hora en curso (la escribe el monitor en cada muestreo). */
export function recordWorkspaceQuotaHour(workspaceId: string, mode: string, cpuCores: number, memoryMb: number): void {
  const hour = Math.floor(now() / 3_600_000);
  // Si la cuota cambia dentro de la hora, vale la mayor: una ampliación nunca
  // genera exceso contra la cuota que ya no está. El modo es el último visto.
  stmt(
    `INSERT INTO workspace_quota_hourly (workspace_id, hour, mode, cpu_cores, memory_mb) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id, hour) DO UPDATE SET
       mode = excluded.mode,
       cpu_cores = MAX(cpu_cores, excluded.cpu_cores),
       memory_mb = MAX(memory_mb, excluded.memory_mb)`,
  ).run(workspaceId, hour, mode, cpuCores, memoryMb);
}

/**
 * Exceso de la cuenta en un rango: por cada hora en modo `ampliable`, lo que la
 * cuenta ENTERA consumió por encima de la cuota vigente en esa hora (núcleo·h
 * menos núcleos × 1 h; GB·h igual), nunca negativo. Una hora sin cuota anotada
 * (anterior a este modo, o en `cerrado` o «sin tope») no genera exceso. Es una
 * lectura pura: regenerar el borrador del ciclo da siempre lo mismo.
 */
export function workspaceOverageRange(
  workspaceId: string,
  fromHour: number,
  toHour: number,
): { cpuCoreHours: number; memGbHours: number } {
  const row = stmt(
      `SELECT
         COALESCE(SUM(MAX(0, u.cpuPctHoras / 100.0 - q.cpu_cores)), 0) AS cpuCoreHours,
         COALESCE(SUM(MAX(0, u.memByteHoras - q.memory_mb * ${BYTES_POR_MB})), 0) / 1e9 AS memGbHours
       FROM (
         SELECT m.hour AS hour, SUM(${CPU_PCT_HORAS_SQL}) AS cpuPctHoras, SUM(${MEM_BYTE_HORAS_SQL}) AS memByteHoras
         FROM service_metrics_hourly m
         WHERE m.workspace_id = ? AND m.hour >= ? AND m.hour < ?
         GROUP BY m.hour
       ) u
       JOIN workspace_quota_hourly q ON q.workspace_id = ? AND q.hour = u.hour
       WHERE q.mode = 'ampliable'`,
    )
    .get(workspaceId, fromHour, toHour, workspaceId) as { cpuCoreHours: number; memGbHours: number };
  return { cpuCoreHours: row.cpuCoreHours, memGbHours: row.memGbHours };
}

/** Suma del histórico de consumo del workspace en un rango horario, para facturación/uso. */
export function workspaceUsageRange(
  workspaceId: string,
  fromHour: number,
  toHour: number,
): { buckets: number; cpuCorePctHours: number; memByteHours: number; cpuMax: number; memMax: number; diskMax: number } {
  const row = stmt(
      `SELECT
         COUNT(*) AS buckets,
         COALESCE(SUM(${CPU_PCT_HORAS_SQL}), 0) AS cpuCorePctHours,
         COALESCE(SUM(${MEM_BYTE_HORAS_SQL}), 0) AS memByteHours,
         COALESCE(MAX(m.cpu_max), 0) AS cpuMax,
         COALESCE(MAX(m.mem_max), 0) AS memMax,
         COALESCE(MAX(m.disk_last), 0) AS diskMax
       FROM service_metrics_hourly m
       WHERE m.workspace_id = ? AND m.hour >= ? AND m.hour < ?`,
    )
    .get(workspaceId, fromHour, toHour) as any;
  return {
    buckets: row.buckets,
    cpuCorePctHours: row.cpuCorePctHours,
    memByteHours: row.memByteHours,
    cpuMax: row.cpuMax,
    memMax: row.memMax,
    diskMax: row.diskMax,
  };
}

// ---------- facturas ----------
export function listInvoices(workspaceId: string): InvoiceRow[] {
  return stmt('SELECT * FROM workspace_invoices WHERE workspace_id = ? ORDER BY period_start DESC, created_at DESC')
    .all(workspaceId) as InvoiceRow[];
}

export function getInvoice(invoiceId: string): InvoiceRow | undefined {
  return stmt('SELECT * FROM workspace_invoices WHERE id = ?').get(invoiceId) as InvoiceRow | undefined;
}

/** Valores por defecto de las columnas fiscales/opcionales de una factura nueva. */
const INVOICE_DEFAULTS = {
  series_id: null, number: null, invoice_type: 'normal', rectifies_invoice_id: null, rectify_reason: null, rectify_cause: null,
  operation_date: null, tax_breakdown: '[]', vat_regime: 'general', legal_mentions: null,
  irpf_rate: 0, irpf_cents: 0, issuer_snapshot: null, client_name: null, client_tax_id: null,
  client_address: null, client_country: null, origin: 'manual', plan_name: null, payment_method: null, stripe_session_id: null,
  stripe_url: null, issued_at: null, due_at: null, paid_at: null, locked: 0, notes: null,
} as const;

type InvoiceCore = Pick<
  InvoiceRow,
  'workspace_id' | 'period_start' | 'period_end' | 'status' | 'currency' | 'subtotal_cents' | 'tax_cents' | 'tax_rate' | 'total_cents' | 'lines'
>;

export function createInvoice(row: InvoiceCore & Partial<InvoiceRow>): InvoiceRow {
  const full: InvoiceRow = { ...INVOICE_DEFAULTS, ...row, id: id('inv'), created_at: now() };
  stmt(
    `INSERT INTO workspace_invoices (
       id, workspace_id, series_id, number, invoice_type, rectifies_invoice_id, rectify_reason, rectify_cause,
       period_start, period_end, operation_date, status, currency, subtotal_cents, tax_cents, tax_rate,
       tax_breakdown, vat_regime, legal_mentions, irpf_rate, irpf_cents, total_cents, lines, plan_name,
       issuer_snapshot, client_name, client_tax_id, client_address, client_country, origin, payment_method, stripe_session_id,
       stripe_url, issued_at, due_at, paid_at, locked, notes, created_at)
     VALUES (
       @id, @workspace_id, @series_id, @number, @invoice_type, @rectifies_invoice_id, @rectify_reason, @rectify_cause,
       @period_start, @period_end, @operation_date, @status, @currency, @subtotal_cents, @tax_cents, @tax_rate,
       @tax_breakdown, @vat_regime, @legal_mentions, @irpf_rate, @irpf_cents, @total_cents, @lines, @plan_name,
       @issuer_snapshot, @client_name, @client_tax_id, @client_address, @client_country, @origin, @payment_method, @stripe_session_id,
       @stripe_url, @issued_at, @due_at, @paid_at, @locked, @notes, @created_at)`,
  ).run(full);
  return full;
}

const INVOICE_COLUMNS = new Set([
  'series_id', 'number', 'invoice_type', 'rectifies_invoice_id', 'rectify_reason', 'period_start',
  'period_end', 'operation_date', 'status', 'currency', 'subtotal_cents', 'tax_cents', 'tax_rate',
  'tax_breakdown', 'vat_regime', 'legal_mentions', 'irpf_rate', 'irpf_cents', 'total_cents', 'lines',
  'plan_name', 'issuer_snapshot', 'client_name', 'client_tax_id', 'client_address', 'client_country', 'payment_method',
  'stripe_session_id', 'stripe_url', 'stripe_pending_session', 'issued_at', 'due_at', 'paid_at', 'locked', 'notes',
]);

export function updateInvoice(invoiceId: string, fields: Record<string, unknown>): void {
  const keys = Object.keys(fields).filter((k) => INVOICE_COLUMNS.has(k));
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  stmt(`UPDATE workspace_invoices SET ${sets} WHERE id = ?`).run(...keys.map((k) => fields[k]), invoiceId);
}

/**
 * Un cargo de los cambios de una tienda cuya solicitud se reabrió después de facturarla
 * no vuelve a la próxima factura: ese cambio no está hecho. Si se resuelve, se cobra entonces.
 */
const VUELVE_A = `status = CASE WHEN id IN (SELECT tienda_cargo FROM requests WHERE tienda_cargo IS NOT NULL AND tienda_hecha_at IS NULL)
  THEN 'cancelled' ELSE 'pending' END, invoice_id = NULL`;

/**
 * Devuelve a «pendiente» los cargos puntuales que estaban enlazados a una factura
 * (al borrarla o anularla), para que no se pierdan y vuelvan a la próxima factura.
 */
export function reopenChargesForInvoice(invoiceId: string): void {
  stmt(`UPDATE pending_charges SET ${VUELVE_A} WHERE invoice_id = ? AND status = 'invoiced'`).run(invoiceId);
}

/**
 * Devuelve a «pendiente» los cargos enlazados a una factura que ya NO figuran
 * entre sus líneas (el operador los quitó al editar el borrador), para que entren
 * en el ciclo siguiente. Los que siguen presentes no se tocan.
 */
export function reopenChargesNotIn(invoiceId: string, keepIds: string[]): void {
  const marcadores = keepIds.map(() => '?').join(',');
  const sql = keepIds.length
    ? `UPDATE pending_charges SET ${VUELVE_A} WHERE invoice_id = ? AND status = 'invoiced' AND id NOT IN (${marcadores})`
    : `UPDATE pending_charges SET ${VUELVE_A} WHERE invoice_id = ? AND status = 'invoiced'`;
  stmt(sql).run(invoiceId, ...keepIds);
}

export function deleteInvoice(invoiceId: string): void {
  db.transaction(() => {
    reopenChargesForInvoice(invoiceId); // no perder los cargos enlazados
    stmt('DELETE FROM workspace_invoices WHERE id = ?').run(invoiceId);
  })();
}

export function getInvoiceByStripeSession(sessionId: string): InvoiceRow | undefined {
  return stmt('SELECT * FROM workspace_invoices WHERE stripe_session_id = ?').get(sessionId) as InvoiceRow | undefined;
}

/** ¿Tiene el workspace facturas (opcionalmente solo las que ya no son borrador)? */
export function workspaceHasInvoices(workspaceId: string, nonDraftOnly = false): boolean {
  const sql = nonDraftOnly
    ? "SELECT 1 FROM workspace_invoices WHERE workspace_id = ? AND status <> 'draft' LIMIT 1"
    : 'SELECT 1 FROM workspace_invoices WHERE workspace_id = ? LIMIT 1';
  return !!stmt(sql).get(workspaceId);
}

/**
 * Asigna atómicamente el siguiente número de una serie por ejercicio (crea la
 * serie si no existe). El número incluye el año para reiniciar la numeración
 * cada ejercicio (p. ej. «FRA-2026-0001»). Sustituye al antiguo contador global.
 */
export function assignSeriesNumber(opts: {
  code: string;
  year: number;
  prefix: string;
  kind: InvoiceSeriesRow['kind'];
  padding?: number;
}): { seriesId: string; number: string; seq: number } {
  return db.transaction(() => {
    let s = stmt('SELECT * FROM invoice_series WHERE code = ? AND year = ?').get(opts.code, opts.year) as
      | InvoiceSeriesRow
      | undefined;
    if (!s) {
      s = {
        id: id('ser'), code: opts.code, year: opts.year, prefix: opts.prefix,
        padding: opts.padding ?? 4, next_seq: 1, kind: opts.kind, created_at: now(),
      };
      stmt(
        'INSERT INTO invoice_series (id, code, year, prefix, padding, next_seq, kind, created_at) VALUES (@id, @code, @year, @prefix, @padding, @next_seq, @kind, @created_at)',
      ).run(s);
    } else if (s.kind !== opts.kind) {
      // Las rectificativas exigen serie propia (art. 6.1.a RD 1619/2012). Si el
      // código pedido ya existe con otra naturaleza, numerar aquí mezclaría ambas
      // en la misma serie correlativa: se corta antes de asignar número.
      throw new Error(
        `La serie «${opts.code}» del ejercicio ${opts.year} ya está en uso para facturas de tipo «${s.kind}» y no puede compartirse con «${opts.kind}». Cambia el prefijo de factura en Contabilidad.`,
      );
    }
    const seq = s.next_seq;
    stmt('UPDATE invoice_series SET next_seq = ? WHERE id = ?').run(seq + 1, s.id);
    const p = (s.prefix || '').trim();
    const number = `${p}${p ? '-' : ''}${opts.year}-${String(seq).padStart(s.padding, '0')}`;
    return { seriesId: s.id, number, seq };
  })();
}

/** Lo que hace falta de una factura para sumar lo pendiente, sin sus líneas ni sus datos fiscales. */
export type FacturaParaSaldo = Pick<InvoiceRow, 'id' | 'status' | 'currency' | 'invoice_type' | 'rectifies_invoice_id' | 'total_cents' | 'issued_at' | 'due_at'>;

/**
 * Facturas que pueden tener algo pendiente: borradores, emitidas, las
 * rectificativas y sus originales, estén como estén (`saldosDeFacturas` los
 * necesita). Las ya cobradas sin rectificar, que con los años son casi todas,
 * no salen: el menú del panel de Nubimio pide estas cifras en cada página.
 */
export function facturasConSaldoPosible(): FacturaParaSaldo[] {
  return stmt(
    `SELECT id, status, currency, invoice_type, rectifies_invoice_id, total_cents, issued_at, due_at
       FROM workspace_invoices
      WHERE status IN ('draft', 'issued') OR invoice_type = 'rectificativa'
         OR id IN (SELECT rectifies_invoice_id FROM workspace_invoices WHERE rectifies_invoice_id IS NOT NULL)`,
  ).all() as FacturaParaSaldo[];
}

/** Todas las facturas de todos los workspaces, con el nombre del cliente, para la contabilidad. */
export function listAllInvoices(filter: { status?: string; fromMs?: number; toMs?: number } = {}): (InvoiceRow & { workspace_name: string | null })[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.status) {
    where.push('i.status = ?');
    params.push(filter.status);
  }
  if (filter.fromMs !== undefined) {
    where.push('i.period_start >= ?');
    params.push(filter.fromMs);
  }
  if (filter.toMs !== undefined) {
    where.push('i.period_start < ?');
    params.push(filter.toMs);
  }
  const sql = `SELECT i.*, w.name AS workspace_name FROM workspace_invoices i
     LEFT JOIN workspaces w ON w.id = i.workspace_id
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY i.created_at DESC`;
  return stmt(sql).all(...params) as (InvoiceRow & { workspace_name: string | null })[];
}

/**
 * Serie de uso agregado del workspace por cubos (para las gráficas): núcleo·h y
 * GB·h de RAM por cubo, foto de disco y tráfico de red. Rellena la rejilla con
 * ceros en los cubos sin datos para que el eje temporal sea continuo.
 */
export function workspaceUsageSeries(
  workspaceId: string,
  fromHour: number,
  toHour: number,
  bucketHours: number,
): { t: number; cpuCoreHours: number; ramGbHours: number; diskGb: number; netBytes: number }[] {
  const rows = stmt(
      // CAST a INTEGER: la división debe ser entera (cubo por día/hora); si no, la
      // clave sale fraccionaria y no casa con la rejilla entera del bucle de abajo.
      `SELECT CAST(m.hour / ? AS INTEGER) AS bucket,
         COALESCE(SUM(${CPU_PCT_HORAS_SQL}), 0) AS cpuPctHours,
         COALESCE(SUM(${MEM_BYTE_HORAS_SQL}), 0) AS memByteHours,
         COALESCE(MAX(m.disk_last), 0) AS diskLast,
         COALESCE(SUM(m.net_rx + m.net_tx), 0) AS netBytes
       FROM service_metrics_hourly m
       WHERE m.workspace_id = ? AND m.hour >= ? AND m.hour < ?
       GROUP BY bucket`,
    )
    .all(bucketHours, workspaceId, fromHour, toHour) as {
    bucket: number;
    cpuPctHours: number;
    memByteHours: number;
    diskLast: number;
    netBytes: number;
  }[];
  const byBucket = new Map(rows.map((r) => [r.bucket, r]));
  const out: { t: number; cpuCoreHours: number; ramGbHours: number; diskGb: number; netBytes: number }[] = [];
  for (let b = Math.floor(fromHour / bucketHours); b < Math.ceil(toHour / bucketHours); b++) {
    const r = byBucket.get(b);
    out.push({
      t: b * bucketHours * 3_600_000,
      cpuCoreHours: r ? Math.round((r.cpuPctHours / 100) * 100) / 100 : 0,
      ramGbHours: r ? Math.round((r.memByteHours / 1e9) * 100) / 100 : 0,
      diskGb: r ? Math.round((r.diskLast / 1e9) * 100) / 100 : 0,
      netBytes: r ? r.netBytes : 0,
    });
  }
  return out;
}

/**
 * Consumo por proyecto del workspace en un rango (top de consumidores / insights).
 * Se filtra por el titular CONGELADO, igual que la facturación, para que el
 * desglose cuadre con el total y con la factura. El JOIN se conserva solo para
 * poner el nombre del proyecto: el consumo de un servicio ya borrado sigue
 * contando en el total pero no aparece aquí (no hay proyecto que nombrar).
 */
export function workspaceUsageByProject(
  workspaceId: string,
  fromHour: number,
  toHour: number,
): { projectId: string; name: string; cpuCoreHours: number; ramGbHours: number }[] {
  return stmt(
      `SELECT p.id AS projectId, p.name AS name,
         COALESCE(SUM(${CPU_PCT_HORAS_SQL}), 0) / 100.0 AS cpuCoreHours,
         COALESCE(SUM(${MEM_BYTE_HORAS_SQL}), 0) / 1e9 AS ramGbHours
       FROM service_metrics_hourly m
       JOIN services s ON s.id = m.service_id
       JOIN projects p ON p.id = s.project_id
       WHERE m.workspace_id = ? AND m.hour >= ? AND m.hour < ?
       GROUP BY p.id
       ORDER BY cpuCoreHours DESC`,
    )
    .all(workspaceId, fromHour, toHour) as { projectId: string; name: string; cpuCoreHours: number; ramGbHours: number }[];
}

// ---------- catálogo multimodular ----------
function uniqueProductSlug(name: string): string {
  const base = slugify(name) || 'producto';
  let candidate = base;
  let n = 2;
  while (stmt('SELECT 1 FROM catalog_products WHERE slug = ?').get(candidate)) {
    candidate = `${base}-${n++}`;
  }
  return candidate;
}

export function listProducts(includeArchived = false): ProductRow[] {
  const sql = includeArchived
    ? 'SELECT * FROM catalog_products ORDER BY archived ASC, category ASC, name ASC'
    : 'SELECT * FROM catalog_products WHERE archived = 0 ORDER BY category ASC, name ASC';
  return stmt(sql).all() as ProductRow[];
}

export function getProduct(productId: string): ProductRow | undefined {
  return stmt('SELECT * FROM catalog_products WHERE id = ?').get(productId) as ProductRow | undefined;
}

const PRODUCT_DEFAULTS = {
  category: 'custom', billing_model: 'flat_one_off', price_cents: 0, currency: 'EUR', interval: 'one_off',
  unit: '', unit_size: 1, meter: null, tier_mode: null, tax_rate: 21, irpf_rate: 0, tax_exempt: 0, modules: '[]',
  description: null, active: 1, archived: 0,
} as const;

export function createProduct(row: Pick<ProductRow, 'name'> & Partial<ProductRow>): ProductRow {
  const full: ProductRow = { ...PRODUCT_DEFAULTS, ...row, id: id('prd'), slug: uniqueProductSlug(row.name), created_at: now() };
  stmt(
    `INSERT INTO catalog_products (id, name, slug, category, billing_model, price_cents, currency, interval, unit, unit_size, meter, tier_mode, tax_rate, irpf_rate, tax_exempt, modules, description, active, archived, created_at)
     VALUES (@id, @name, @slug, @category, @billing_model, @price_cents, @currency, @interval, @unit, @unit_size, @meter, @tier_mode, @tax_rate, @irpf_rate, @tax_exempt, @modules, @description, @active, @archived, @created_at)`,
  ).run(full);
  return full;
}

/** Tope de meses de una primera cuota aplazada (`first_charge_months`): cinco años. */
export const PRIMERA_CUOTA_MESES_MAX = 60;

const PRODUCT_COLUMNS = new Set([
  'name', 'category', 'billing_model', 'price_cents', 'currency', 'interval', 'unit', 'unit_size', 'meter', 'tier_mode',
  'tax_rate', 'irpf_rate', 'tax_exempt', 'modules', 'description', 'active', 'archived',
  // Aprovisionamiento: qué activa el producto al contratarse y si se ofrece en el Área de clientes.
  'provision', 'portal_offer',
  // Cuota con la primera aplazada: meses desde la contratación hasta el primer cobro.
  'first_charge_months',
  // Servicio al que pertenece: une el pago único y las cuotas de una misma venta.
  'service_group',
  // Buzones que da cada unidad y el producto con el que se contrata uno más.
  'mailboxes', 'extra_mailbox_product_id',
  // Minutos de cambios que incluye (`minutoscuenta.ts`).
  'change_minutes',
]);

export function updateProduct(productId: string, fields: Record<string, unknown>): void {
  const keys = Object.keys(fields).filter((k) => PRODUCT_COLUMNS.has(k));
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  stmt(`UPDATE catalog_products SET ${sets} WHERE id = ?`).run(...keys.map((k) => fields[k]), productId);
}

export function deleteProduct(productId: string): void {
  stmt('DELETE FROM catalog_products WHERE id = ?').run(productId);
}

/** ¿Hay alguna suscripción (activa o pausada) que use este producto? */
/**
 * ¿Hay alguna suscripción que referencie el producto? Cuenta TAMBIÉN las
 * canceladas: la clave foránea es `ON DELETE RESTRICT`, así que una suscripción
 * cancelada impide igualmente borrar el producto. Filtrar por estado hacía que la
 * UI ofreciera un borrado que la BD rechazaba con un 500 opaco.
 */
export function productInUse(productId: string): boolean {
  return !!stmt('SELECT 1 FROM workspace_subscriptions WHERE product_id = ? LIMIT 1').get(productId);
}

export function listTiers(productId: string): PriceTierRow[] {
  return stmt('SELECT * FROM catalog_price_tiers WHERE product_id = ? ORDER BY sort ASC').all(productId) as PriceTierRow[];
}

/** Reemplaza el conjunto de tramos de un producto (todo o nada). */
export function replaceTiers(productId: string, tiers: { upTo: number | null; unitCents: number; flatCents: number }[]): void {
  db.transaction(() => {
    stmt('DELETE FROM catalog_price_tiers WHERE product_id = ?').run(productId);
    const ins = stmt(
      'INSERT INTO catalog_price_tiers (id, product_id, up_to, unit_cents, flat_cents, sort, created_at) VALUES (@id, @product_id, @up_to, @unit_cents, @flat_cents, @sort, @created_at)',
    );
    tiers.forEach((t, i) =>
      ins.run({ id: id('tir'), product_id: productId, up_to: t.upTo, unit_cents: t.unitCents, flat_cents: t.flatCents, sort: i, created_at: now() }),
    );
  })();
}

// ---------- suscripciones ----------
export function listSubscriptions(workspaceId: string): SubscriptionRow[] {
  return stmt("SELECT * FROM workspace_subscriptions WHERE workspace_id = ? ORDER BY status ASC, created_at DESC")
    .all(workspaceId) as SubscriptionRow[];
}

export type ServicioContratado = { service: string; category: ProductCategory };

/**
 * Los servicios contratados de cada cuenta (o solo de una): sus cuotas sin
 * cancelar, cada servicio una vez aunque lleve varias. Una sola consulta para
 * toda la lista de cuentas.
 */
export function serviciosContratados(workspaceId?: string): Map<string, ServicioContratado[]> {
  const filas = stmt(
    `SELECT s.workspace_id AS ws, COALESCE(p.service_group, p.name) AS service, MIN(p.category) AS category
     FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
     WHERE s.status <> 'cancelled' AND (? IS NULL OR s.workspace_id = ?)
     GROUP BY s.workspace_id, COALESCE(p.service_group, p.name)
     ORDER BY s.workspace_id, service`,
  ).all(workspaceId ?? null, workspaceId ?? null) as ({ ws: string } & ServicioContratado)[];
  const porCuenta = new Map<string, ServicioContratado[]>();
  for (const { ws, service, category } of filas) {
    const lista = porCuenta.get(ws);
    if (lista) lista.push({ service, category });
    else porCuenta.set(ws, [{ service, category }]);
  }
  return porCuenta;
}

export function listActiveSubscriptions(workspaceId: string): SubscriptionRow[] {
  return stmt("SELECT * FROM workspace_subscriptions WHERE workspace_id = ? AND status = 'active' ORDER BY created_at ASC")
    .all(workspaceId) as SubscriptionRow[];
}

/**
 * Suscripciones que hay que FACTURAR en un ciclo: las activas y, además, las que
 * se cancelaron o pausaron DENTRO del ciclo, porque el servicio se prestó hasta
 * ese momento y se cobra prorrateado. Filtrar solo por `status='active'` regalaba
 * el periodo servido de toda baja a mitad de mes.
 */
export function listBillableSubscriptions(workspaceId: string, cycleStart: number): SubscriptionRow[] {
  return stmt(
      `SELECT * FROM workspace_subscriptions
       WHERE workspace_id = ?
         AND (status = 'active' OR (status IN ('cancelled','paused') AND COALESCE(status_changed_at, cancelled_at) >= ?))
       ORDER BY created_at ASC`,
    )
    .all(workspaceId, cycleStart) as SubscriptionRow[];
}

export function getSubscription(subId: string): SubscriptionRow | undefined {
  return stmt('SELECT * FROM workspace_subscriptions WHERE id = ?').get(subId) as SubscriptionRow | undefined;
}

/**
 * Buzones que da cada unidad de un producto. Una unidad de los que activan
 * buzones es un buzón, aunque el catálogo no lo repita.
 */
export function buzonesPorUnidad(p: ProductRow | undefined): number {
  if (!p) return 0;
  if ((p.mailboxes ?? 0) > 0) return p.mailboxes!;
  return safeParse<{ kind?: unknown }>(p.provision ?? '', {})?.kind === 'mailboxes' ? 1 : 0;
}

type SubscriptionNueva = Omit<SubscriptionRow, 'id' | 'created_at' | 'status_changed_at' | 'paused_by' | 'mailboxes' | 'mailboxes_extra' | 'mailboxes_extra_until'>;

export function createSubscription(row: SubscriptionNueva): SubscriptionRow {
  exigirCuentaViva(row.workspace_id);
  const full: SubscriptionRow = {
    ...row,
    id: id('sub'),
    status_changed_at: row.started_at,
    paused_by: null,
    created_at: now(),
    // Copiados al vender: cambiar después el catálogo no altera lo que ya se ha contratado.
    mailboxes: buzonesPorUnidad(getProduct(row.product_id)),
    mailboxes_extra: 0,
    mailboxes_extra_until: null,
  };
  stmt(
    `INSERT INTO workspace_subscriptions (id, workspace_id, product_id, service_id, qty, unit_cents, currency, interval, status, anchor_day, started_at, cancelled_at, status_changed_at, paused_by, created_at, mailboxes)
     VALUES (@id, @workspace_id, @product_id, @service_id, @qty, @unit_cents, @currency, @interval, @status, @anchor_day, @started_at, @cancelled_at, @status_changed_at, @paused_by, @created_at, @mailboxes)`,
  ).run(full);
  return full;
}

const SUBSCRIPTION_COLUMNS = new Set(['service_id', 'qty', 'unit_cents', 'currency', 'interval', 'status', 'anchor_day', 'cancelled_at', 'status_changed_at', 'paused_by', 'mailboxes_extra', 'mailboxes_extra_until']);

export function updateSubscription(subId: string, fields: Record<string, unknown>): void {
  // Todo cambio de estado deja fecha: el prorrateo de la baja depende de saberla.
  if (fields.status !== undefined && fields.status_changed_at === undefined) {
    // Lo que ya no se prestaba conserva su fecha: moverla facturaría los días de en medio.
    const s = fields.status === 'active' ? undefined : getSubscription(subId);
    fields = { ...fields, status_changed_at: (s && s.status !== 'active' && s.status_changed_at) || now() };
  }
  const keys = Object.keys(fields).filter((k) => SUBSCRIPTION_COLUMNS.has(k));
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  stmt(`UPDATE workspace_subscriptions SET ${sets} WHERE id = ?`).run(...keys.map((k) => fields[k]), subId);
}

export function deleteSubscription(subId: string): void {
  stmt('DELETE FROM workspace_subscriptions WHERE id = ?').run(subId);
}

/** Cambia el estado de todas las suscripciones de un workspace (corte/reactivación). */
/**
 * Cambio de estado masivo de las suscripciones de una cuenta. `actor` distingue el
 * corte automático por impago ('dunning') de la pausa MANUAL del operador: al
 * regularizar el pago solo revive lo que cortó la morosidad.
 */
export function setWorkspaceSubscriptionsStatus(workspaceId: string, from: string, to: string, actor: 'dunning' | 'manual' = 'dunning'): number {
  // Cancelar lo que estaba en pausa no cambia su fecha: dejó de prestarse al pausarla, y los
  // días desde entonces no se facturan.
  const fecha = from === 'paused' && to === 'cancelled' ? 'COALESCE(status_changed_at, ?)' : '?';
  return stmt(`UPDATE workspace_subscriptions SET status = ?, status_changed_at = ${fecha}, paused_by = ? WHERE workspace_id = ? AND status = ?`)
    .run(to, now(), to === 'active' ? null : actor, workspaceId, from).changes;
}

/** Reactiva solo las suscripciones que cortó la morosidad, no las pausadas a mano. */
export function reviveDunningSubscriptions(workspaceId: string, from: string): number {
  return stmt("UPDATE workspace_subscriptions SET status = 'active', status_changed_at = ?, paused_by = NULL WHERE workspace_id = ? AND status = ? AND paused_by = 'dunning'")
    .run(now(), workspaceId, from).changes;
}

/** Tramos ya terminados en los que la cuota no se prestó. El que sigue abierto lo da su estado. */
export function pausasDeCuota(subId: string): { desde: number; hasta: number }[] {
  return stmt('SELECT desde, hasta FROM pausas_cuota WHERE subscription_id = ? AND hasta IS NOT NULL').all(subId) as { desde: number; hasta: number }[];
}

/** Facturas emitidas y aún no cobradas (candidatas a morosidad). */
export function listUnpaidIssuedInvoices(): InvoiceRow[] {
  return stmt("SELECT * FROM workspace_invoices WHERE status = 'issued' AND paid_at IS NULL ORDER BY issued_at ASC").all() as InvoiceRow[];
}

/**
 * ¿Ya existe la factura DEFINITIVA de ese ciclo? (idempotencia de la facturación
 * automática y de la generación manual).
 *
 * Solo cuenta la factura que cubre el ciclo YA CERRADO: la emitida/cobrada, o el
 * borrador creado después de `periodEnd`. Un borrador creado a mitad de ciclo —el
 * que produce «Generar ciclo» cuando el operador quiere una previsión— NO bloquea:
 * si lo hiciera, el consumo desde esa previsión hasta el cierre no se facturaría
 * nunca. Las anuladas tampoco cuentan: el periodo vuelve a estar pendiente.
 */
export function invoiceExistsForCycle(workspaceId: string, periodStart: number, periodEnd?: number): boolean {
  if (periodEnd === undefined) {
    return !!stmt("SELECT 1 FROM workspace_invoices WHERE workspace_id = ? AND period_start = ? AND status <> 'void' LIMIT 1").get(workspaceId, periodStart);
  }
  return !!stmt(
      `SELECT 1 FROM workspace_invoices
       WHERE workspace_id = ? AND period_start = ? AND status <> 'void'
         AND (status <> 'draft' OR created_at >= ?)
       LIMIT 1`,
    )
    .get(workspaceId, periodStart, periodEnd);
}

/**
 * ¿El periodo tiene ya una factura EXPEDIDA viva (emitida, cobrada o vencida)?
 * Un borrador no cuenta: mientras no se emita, el periodo sigue sin facturar y el
 * ancla no debe darlo por cerrado (`performEmission` la avanza al expedir).
 */
export function issuedInvoiceExistsForCycle(workspaceId: string, periodStart: number): boolean {
  return !!stmt("SELECT 1 FROM workspace_invoices WHERE workspace_id = ? AND period_start = ? AND status NOT IN ('void','draft') LIMIT 1")
    .get(workspaceId, periodStart);
}

/**
 * Borrador GENERADO POR EL CICLO para un periodo, que el tick puede sustituir por
 * la factura definitiva al vencer. Se exige `origin = 'cycle'` e `invoice_type`
 * ordinaria: una factura a medida o una rectificativa en borrador pueden compartir
 * `period_start` y borrarlas se llevaría por delante el trabajo del operador.
 */
export function openDraftForCycle(workspaceId: string, periodStart: number): InvoiceRow | undefined {
  return stmt(
      `SELECT * FROM workspace_invoices
       WHERE workspace_id = ? AND period_start = ? AND status = 'draft'
         AND origin = 'cycle' AND invoice_type = 'normal'
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(workspaceId, periodStart) as InvoiceRow | undefined;
}

/** Periodo que se decidió no facturar, con lo que pide Finanzas para justificarlo. */
export interface SkippedPeriodRow {
  workspace_id: string;
  period_start: number;
  period_end: number;
  reason: string;
  /** Base que se deja sin facturar (sin IVA). */
  base_cents: number;
  currency: string;
  created_by: string;
  created_at: number;
}

export function skipBillingPeriod(row: Omit<SkippedPeriodRow, 'created_at'>): void {
  stmt(
    `INSERT OR REPLACE INTO billing_skipped_periods (workspace_id, period_start, period_end, reason, base_cents, currency, created_by, created_at)
     VALUES (@workspace_id, @period_start, @period_end, @reason, @base_cents, @currency, @created_by, @created_at)`,
  ).run({ ...row, created_at: now() });
}

export function listSkippedBillingPeriods(workspaceId: string): SkippedPeriodRow[] {
  return stmt('SELECT * FROM billing_skipped_periods WHERE workspace_id = ? ORDER BY period_start ASC').all(workspaceId) as SkippedPeriodRow[];
}

export function deleteSkippedBillingPeriod(workspaceId: string, periodStart: number): void {
  stmt('DELETE FROM billing_skipped_periods WHERE workspace_id = ? AND period_start = ?').run(workspaceId, periodStart);
}

/** ¿El inicio de ese periodo cae en uno que no se factura? Devuelve el fin del tramo sin facturar. */
export function skippedBillingPeriodEnd(workspaceId: string, periodStart: number): number | null {
  const row = stmt(
    'SELECT MAX(period_end) AS fin FROM billing_skipped_periods WHERE workspace_id = ? AND period_start <= ? AND period_end > ?',
  ).get(workspaceId, periodStart, periodStart) as { fin: number | null };
  return row.fin;
}

/** Rectificativas vivas (no anuladas) que corrigen una factura dada. */
export function listRectificationsOf(invoiceId: string): InvoiceRow[] {
  return stmt("SELECT * FROM workspace_invoices WHERE rectifies_invoice_id = ? AND status <> 'void' ORDER BY created_at ASC")
    .all(invoiceId) as InvoiceRow[];
}

// ---------- cargos puntuales pendientes ----------
export function listPendingCharges(workspaceId: string, status?: PendingChargeRow['status']): PendingChargeRow[] {
  if (status) {
    return stmt('SELECT * FROM pending_charges WHERE workspace_id = ? AND status = ? ORDER BY created_at DESC')
      .all(workspaceId, status) as PendingChargeRow[];
  }
  return stmt('SELECT * FROM pending_charges WHERE workspace_id = ? ORDER BY created_at DESC').all(workspaceId) as PendingChargeRow[];
}

export function getPendingCharge(chargeId: string): PendingChargeRow | undefined {
  return stmt('SELECT * FROM pending_charges WHERE id = ?').get(chargeId) as PendingChargeRow | undefined;
}

export function createPendingCharge(row: Omit<PendingChargeRow, 'id' | 'created_at' | 'status' | 'invoice_id'>): PendingChargeRow {
  const full: PendingChargeRow = { ...row, precio_final: row.precio_final === 1 ? 1 : 0, aceptado: row.aceptado ?? 0, id: id('chg'), status: 'pending', invoice_id: null, created_at: now() };
  stmt(
    `INSERT INTO pending_charges (id, workspace_id, product_id, label, kind, qty, unit_cents, tax_rate, irpf_rate, status, aceptado, precio_final, invoice_id, created_at)
     VALUES (@id, @workspace_id, @product_id, @label, @kind, @qty, @unit_cents, @tax_rate, @irpf_rate, @status, @aceptado, @precio_final, @invoice_id, @created_at)`,
  ).run(full);
  return full;
}

export function cancelPendingCharge(chargeId: string): void {
  stmt("UPDATE pending_charges SET status = 'cancelled' WHERE id = ? AND status = 'pending'").run(chargeId);
}

/** Marca varios cargos como facturados, enlazándolos a la factura. */
export function markChargesInvoiced(chargeIds: string[], invoiceId: string): void {
  if (chargeIds.length === 0) return;
  const marcar = stmt("UPDATE pending_charges SET status = 'invoiced', invoice_id = ? WHERE id = ? AND status = 'pending'");
  db.transaction(() => {
    for (const cid of chargeIds) marcar.run(invoiceId, cid);
  })();
}

// ---------- ingesta y agregación de uso (IA y contadores lógicos) ----------
/** Ingesta idempotente de un evento de consumo. Devuelve false si es duplicado. */
export function ingestUsageEvent(evt: {
  idempotencyKey: string;
  subjectType: 'workspace' | 'service';
  subjectId: string;
  meter: string;
  quantity: number;
  productId?: string | null;
  ts: number;
  metadata?: string | null;
}): boolean {
  // Titular resuelto AHORA y congelado en el cubo horario: la factura no puede
  // depender de a qué cuenta pertenezca el servicio dentro de tres meses.
  const workspaceId =
    evt.subjectType === 'workspace'
      ? evt.subjectId
      : ((stmt('SELECT p.workspace_id AS ws FROM services s JOIN projects p ON p.id = s.project_id WHERE s.id = ?')
          .get(evt.subjectId) as { ws: string | null } | undefined)?.ws ?? null);
  return db.transaction(() => {
    const res = stmt(
        `INSERT OR IGNORE INTO usage_events (id, idempotency_key, subject_type, subject_id, meter, quantity, product_id, ts, metadata)
         VALUES (@id, @idempotency_key, @subject_type, @subject_id, @meter, @quantity, @product_id, @ts, @metadata)`,
      )
      .run({
        id: id('use'), idempotency_key: evt.idempotencyKey, subject_type: evt.subjectType, subject_id: evt.subjectId,
        meter: evt.meter, quantity: evt.quantity, product_id: evt.productId ?? null, ts: evt.ts, metadata: evt.metadata ?? null,
      });
    if (res.changes === 0) return false; // idempotency_key ya visto
    const hour = Math.floor(evt.ts / 3_600_000);
    stmt(
      `INSERT INTO usage_meter_hourly (subject_type, subject_id, meter, hour, quantity, workspace_id)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(subject_id, meter, hour) DO UPDATE SET
         quantity = quantity + excluded.quantity,
         workspace_id = COALESCE(workspace_id, excluded.workspace_id)`,
    ).run(evt.subjectType, evt.subjectId, evt.meter, hour, evt.quantity, workspaceId);
    return true;
  })();
}

/**
 * Consumo agregado de un medidor lógico/IA para un workspace en un rango horario.
 * Se filtra por el titular CONGELADO en el momento de medir (`workspace_id`), no
 * por la pertenencia actual del servicio: si no, borrar el servicio o mover el
 * proyecto de cuenta cambiaría retroactivamente lo ya consumido.
 */
export function workspaceMeterUsage(workspaceId: string, meter: string, fromHour: number, toHour: number): number {
  const row = stmt(
      `SELECT COALESCE(SUM(u.quantity), 0) AS total
       FROM usage_meter_hourly u
       WHERE u.meter = ? AND u.hour >= ? AND u.hour < ? AND u.workspace_id = ?`,
    )
    .get(meter, fromHour, toHour, workspaceId) as { total: number };
  return row.total;
}

// ---------- claves de API por cuenta (proxy de IA) ----------
export function createWorkspaceApiKey(
  row: Pick<WorkspaceApiKeyRow, 'workspace_id' | 'name' | 'key_hash' | 'prefix'> & Partial<WorkspaceApiKeyRow>,
): WorkspaceApiKeyRow {
  const full: WorkspaceApiKeyRow = {
    provider: 'gemini', allowed_models: '[]', status: 'active', budget_cents_month: null, spend_cents_cycle: 0,
    cycle_anchor: null, rate_limit_rpm: null, last_used_at: null, expires_at: null, created_by: null, revoked_at: null,
    project_id: null, secret_enc: null, incluida: 0,
    ...row, id: id('wak'), created_at: now(),
  };
  stmt(
    `INSERT INTO workspace_api_keys (id, workspace_id, name, key_hash, prefix, provider, allowed_models, status, budget_cents_month, spend_cents_cycle, cycle_anchor, rate_limit_rpm, last_used_at, expires_at, created_by, created_at, revoked_at, project_id, secret_enc, incluida)
     VALUES (@id, @workspace_id, @name, @key_hash, @prefix, @provider, @allowed_models, @status, @budget_cents_month, @spend_cents_cycle, @cycle_anchor, @rate_limit_rpm, @last_used_at, @expires_at, @created_by, @created_at, @revoked_at, @project_id, @secret_enc, @incluida)`,
  ).run(full);
  return full;
}

/** Clave de IA viva del proyecto (la que se inyecta en sus servicios); undefined si no tiene. */
export function getProjectAiKey(projectId: string): WorkspaceApiKeyRow | undefined {
  return stmt("SELECT * FROM workspace_api_keys WHERE project_id = ? AND status <> 'revoked' ORDER BY created_at DESC LIMIT 1")
    .get(projectId) as WorkspaceApiKeyRow | undefined;
}

/** La última clave que ha tenido el proyecto en una cuenta, viva o revocada: al volver a activar la IA se conserva si estaba incluida. */
export function getLastProjectAiKey(projectId: string, workspaceId: string): WorkspaceApiKeyRow | undefined {
  return stmt('SELECT * FROM workspace_api_keys WHERE project_id = ? AND workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(projectId, workspaceId) as WorkspaceApiKeyRow | undefined;
}

/**
 * Ids de todas las claves que ha tenido el proyecto en una cuenta, también las
 * revocadas: lo que consumió una clave renovada sigue siendo consumo del proyecto.
 */
export function listProjectAiKeyIds(projectId: string, workspaceId: string): string[] {
  return (stmt('SELECT id FROM workspace_api_keys WHERE project_id = ? AND workspace_id = ? ORDER BY created_at ASC').all(projectId, workspaceId) as { id: string }[])
    .map((r) => r.id);
}

/** Revoca las claves de IA vivas de un proyecto. Devuelve cuántas. */
export function revokeProjectAiKeys(projectId: string): number {
  // El secreto cifrado se borra con la revocación: una clave revocada no se vuelve a entregar.
  return stmt("UPDATE workspace_api_keys SET status = 'revoked', revoked_at = ?, secret_enc = NULL WHERE project_id = ? AND status <> 'revoked'")
    .run(now(), projectId).changes;
}

export function listWorkspaceApiKeys(workspaceId: string): WorkspaceApiKeyRow[] {
  return stmt("SELECT * FROM workspace_api_keys WHERE workspace_id = ? AND status <> 'revoked' ORDER BY created_at DESC")
    .all(workspaceId) as WorkspaceApiKeyRow[];
}

export function getWorkspaceApiKey(keyId: string): WorkspaceApiKeyRow | undefined {
  return stmt('SELECT * FROM workspace_api_keys WHERE id = ?').get(keyId) as WorkspaceApiKeyRow | undefined;
}

/** Busca una clave por su hash. Se consulta en CADA petición del proxy (sin caché), para que suspender/revocar surta efecto al instante. */
export function getWorkspaceApiKeyByHash(hash: string): WorkspaceApiKeyRow | undefined {
  return stmt('SELECT * FROM workspace_api_keys WHERE key_hash = ?').get(hash) as WorkspaceApiKeyRow | undefined;
}

// `suspended_by` entra en la lista blanca: sin él, desbloquear una clave a mano
// dejaba la marca 'dunning' pegada, y al pagar una factura la clave revivía sola
// deshaciendo la decisión del operador.
const WS_API_KEY_COLUMNS = new Set(['name', 'allowed_models', 'status', 'suspended_by', 'budget_cents_month', 'spend_cents_cycle', 'cycle_anchor', 'rate_limit_rpm', 'expires_at', 'revoked_at', 'incluida']);

export function updateWorkspaceApiKey(keyId: string, fields: Record<string, unknown>): void {
  const keys = Object.keys(fields).filter((k) => WS_API_KEY_COLUMNS.has(k));
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${k} = ?`).join(', ');
  stmt(`UPDATE workspace_api_keys SET ${sets} WHERE id = ?`).run(...keys.map((k) => fields[k]), keyId);
}

/** Cambia el estado de TODAS las claves de un workspace (corte/reactivación por impago). */
export function setWorkspaceKeysStatus(workspaceId: string, from: string, to: string, actor: 'dunning' | 'manual' = 'dunning'): number {
  return stmt('UPDATE workspace_api_keys SET status = ?, suspended_by = ? WHERE workspace_id = ? AND status = ?')
    .run(to, to === 'active' ? null : actor, workspaceId, from).changes;
}

/** Reactiva solo las claves que suspendió la morosidad, no las cortadas a mano. */
export function reviveDunningKeys(workspaceId: string, from: string): number {
  return stmt("UPDATE workspace_api_keys SET status = 'active', suspended_by = NULL WHERE workspace_id = ? AND status = ? AND suspended_by = 'dunning'")
    .run(workspaceId, from).changes;
}

/** Actualiza `last_used_at` de forma diferida (como los tokens de panel): solo si pasó >60 s. */
export function touchWorkspaceApiKey(keyId: string, lastUsed: number | null): void {
  const t = now();
  if (lastUsed && t - lastUsed < 60_000) return;
  stmt('UPDATE workspace_api_keys SET last_used_at = ? WHERE id = ?').run(t, keyId);
}

/** Acumula gasto del ciclo en la clave (para el tope de presupuesto). */
export function incrementWorkspaceApiKeySpend(keyId: string, cents: number): void {
  if (cents <= 0) return;
  stmt('UPDATE workspace_api_keys SET spend_cents_cycle = spend_cents_cycle + ? WHERE id = ?').run(Math.round(cents), keyId);
}

/** Reancla el contador de gasto de la clave al inicio del ciclo actual (reset mensual). */
export function resetWorkspaceApiKeyCycle(keyId: string, cycleStart: number): void {
  stmt('UPDATE workspace_api_keys SET spend_cents_cycle = 0, cycle_anchor = ? WHERE id = ?').run(cycleStart, keyId);
}

// ---------- coste del operador por modelo (margen; Fase 2) ----------

/** Coste registrado del operador por modelo (micro-céntimos por millón de tokens). */
export function listModelPrices(): AiModelPriceRow[] {
  return stmt('SELECT * FROM ai_model_prices ORDER BY model ASC').all() as AiModelPriceRow[];
}
export function getModelPrice(model: string): AiModelPriceRow | undefined {
  return stmt('SELECT * FROM ai_model_prices WHERE model = ?').get(model) as AiModelPriceRow | undefined;
}
/** Alta o actualización (upsert) del coste de un modelo. Valores en micro-céntimos por Mtok. */
export function setModelPrice(p: {
  model: string;
  cost_micros_in: number;
  cost_micros_cache: number;
  cost_micros_out: number;
  margin_pct?: number;
  currency?: string;
  source?: 'auto' | 'manual';
  synced_at?: number | null;
}): AiModelPriceRow {
  stmt(
    `INSERT INTO ai_model_prices (model, cost_micros_in, cost_micros_cache, cost_micros_out, margin_pct, currency, source, synced_at, updated_at)
     VALUES (@model, @cost_micros_in, @cost_micros_cache, @cost_micros_out, @margin_pct, @currency, @source, @synced_at, @updated_at)
     ON CONFLICT(model) DO UPDATE SET
       cost_micros_in = excluded.cost_micros_in,
       cost_micros_cache = excluded.cost_micros_cache,
       cost_micros_out = excluded.cost_micros_out,
       margin_pct = excluded.margin_pct,
       currency = excluded.currency,
       source = excluded.source,
       synced_at = excluded.synced_at,
       updated_at = excluded.updated_at`,
  ).run({
    model: p.model,
    cost_micros_in: Math.max(0, Math.round(p.cost_micros_in)),
    cost_micros_cache: Math.max(0, Math.round(p.cost_micros_cache)),
    cost_micros_out: Math.max(0, Math.round(p.cost_micros_out)),
    // Margen s/ venta en [0,95): PVP = coste/(1−m/100); tope <100 evita división por 0.
    margin_pct: Math.max(0, Math.min(95, p.margin_pct ?? 0)),
    currency: p.currency ?? 'EUR',
    source: p.source === 'auto' ? 'auto' : 'manual',
    synced_at: p.synced_at ?? null,
    updated_at: now(),
  });
  return getModelPrice(p.model)!;
}
export function deleteModelPrice(model: string): number {
  return stmt('DELETE FROM ai_model_prices WHERE model = ?').run(model).changes;
}

// ---------- Área de clientes (portal): claves, enlaces de acceso y saltos ----------
// Solo hashes: el secreto de una clave, un enlace o un salto no se guarda nunca.

export interface PortalKeyRow {
  id: string;
  name: string;
  key_hash: string;
  prefix: string;
  created_at: number;
  created_by: string | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

export function insertPortalKey(row: { name: string; key_hash: string; prefix: string; created_by: string | null }): PortalKeyRow {
  const r: PortalKeyRow = { id: id('pk'), ...row, created_at: now(), last_used_at: null, revoked_at: null };
  stmt(
    `INSERT INTO portal_keys (id, name, key_hash, prefix, created_at, created_by, last_used_at, revoked_at)
     VALUES (@id, @name, @key_hash, @prefix, @created_at, @created_by, @last_used_at, @revoked_at)`,
  ).run(r);
  return r;
}

export function listPortalKeys(): PortalKeyRow[] {
  return stmt('SELECT * FROM portal_keys ORDER BY created_at DESC').all() as PortalKeyRow[];
}

export function getPortalKey(keyId: string): PortalKeyRow | undefined {
  return stmt('SELECT * FROM portal_keys WHERE id = ?').get(keyId) as PortalKeyRow | undefined;
}

/** Clave viva con ese hash (las revocadas no se devuelven: revocar corta al instante). */
export function getActivePortalKeyByHash(keyHash: string): PortalKeyRow | undefined {
  return stmt('SELECT * FROM portal_keys WHERE key_hash = ? AND revoked_at IS NULL').get(keyHash) as PortalKeyRow | undefined;
}

export function touchPortalKey(keyId: string): void {
  stmt('UPDATE portal_keys SET last_used_at = ? WHERE id = ?').run(now(), keyId);
}

export function revokePortalKey(keyId: string): boolean {
  return stmt('UPDATE portal_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now(), keyId).changes > 0;
}

export function insertPortalLoginToken(row: { token_hash: string; user_id: string; workspace_id: string; key_id: string | null; expires_at: number }): void {
  stmt(
    `INSERT INTO portal_login_tokens (id, token_hash, user_id, workspace_id, key_id, created_at, expires_at, used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(id('plt'), row.token_hash, row.user_id, row.workspace_id, row.key_id, now(), row.expires_at);
}

export function countPortalLoginTokensSince(userId: string, sinceMs: number): number {
  return (stmt('SELECT COUNT(*) AS n FROM portal_login_tokens WHERE user_id = ? AND created_at >= ?').get(userId, sinceMs) as { n: number }).n;
}

/**
 * Consume un enlace de acceso de forma atómica: el UPDATE condicionado solo lo
 * gana una petición, así que dos canjes simultáneos del mismo enlace no abren
 * dos sesiones. Devuelve el usuario y la cuenta, o null (caducado, usado o inexistente).
 */
export function consumePortalLoginToken(tokenHash: string): { user_id: string; workspace_id: string } | null {
  const t = now();
  return transaction(() => {
    const ok = stmt('UPDATE portal_login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?').run(t, tokenHash, t).changes === 1;
    if (!ok) return null;
    return stmt('SELECT user_id, workspace_id FROM portal_login_tokens WHERE token_hash = ?').get(tokenHash) as { user_id: string; workspace_id: string };
  });
}

export function insertSsoTicket(row: { ticket_hash: string; user_id: string; workspace_id: string; expires_at: number }): void {
  stmt(
    `INSERT INTO sso_tickets (id, ticket_hash, user_id, workspace_id, created_at, expires_at, used_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`,
  ).run(id('sso'), row.ticket_hash, row.user_id, row.workspace_id, now(), row.expires_at);
}

/** Consume un salto de un solo uso (mismo patrón atómico que los enlaces de acceso). */
export function consumeSsoTicket(ticketHash: string): { user_id: string; workspace_id: string } | null {
  const t = now();
  return transaction(() => {
    const ok = stmt('UPDATE sso_tickets SET used_at = ? WHERE ticket_hash = ? AND used_at IS NULL AND expires_at > ?').run(t, ticketHash, t).changes === 1;
    if (!ok) return null;
    return stmt('SELECT user_id, workspace_id FROM sso_tickets WHERE ticket_hash = ?').get(ticketHash) as { user_id: string; workspace_id: string };
  });
}

/** Borra enlaces y saltos caducados hace más de un día (los usados se conservan ese día como rastro). */
export function prunePortalTokens(): void {
  const limite = now() - 86_400_000;
  stmt('DELETE FROM portal_login_tokens WHERE expires_at < ?').run(limite);
  stmt('DELETE FROM sso_tickets WHERE expires_at < ?').run(limite);
  stmt('DELETE FROM gestion_tickets WHERE expires_at < ?').run(limite);
  stmt('DELETE FROM gestion_sessions WHERE expires_at < ?').run(now());
}

/** Marca el aviso de transferencia de una factura; idempotente. Devuelve la marca y si es la primera vez. */
export function markInvoiceTransferNotified(invoiceId: string): { at: number; first: boolean } {
  const t = now();
  return transaction(() => {
    const first = stmt('UPDATE workspace_invoices SET transfer_notified_at = ? WHERE id = ? AND transfer_notified_at IS NULL').run(t, invoiceId).changes === 1;
    const row = stmt('SELECT transfer_notified_at AS at FROM workspace_invoices WHERE id = ?').get(invoiceId) as { at: number | null } | undefined;
    return { at: row?.at ?? t, first };
  });
}

/**
 * Anota que la factura ha salido por correo hacia el cliente. No es un dato
 * fiscal: no toca nada de lo que queda congelado al emitir.
 */
export function markInvoiceEmailed(invoiceId: string, at: number = now()): void {
  stmt('UPDATE workspace_invoices SET emailed_at = ? WHERE id = ?').run(at, invoiceId);
}

/** El presupuesto del que sale una factura (su pago al aceptar o su resto). */
export interface InvoiceQuoteRef {
  id: string;
  number: string;
}

/** De cada factura nacida de un presupuesto, cuál es: una sola consulta para las listas. */
export function quoteRefsByInvoice(): Map<string, InvoiceQuoteRef> {
  const filas = stmt(
    'SELECT id, number, deposit_invoice_id AS d, balance_invoice_id AS b FROM quotes WHERE deposit_invoice_id IS NOT NULL OR balance_invoice_id IS NOT NULL',
  ).all() as { id: string; number: string; d: string | null; b: string | null }[];
  const mapa = new Map<string, InvoiceQuoteRef>();
  for (const f of filas) {
    if (f.d) mapa.set(f.d, { id: f.id, number: f.number });
    if (f.b) mapa.set(f.b, { id: f.id, number: f.number });
  }
  return mapa;
}

export function quoteRefOfInvoice(invoiceId: string): InvoiceQuoteRef | null {
  const f = stmt('SELECT id, number FROM quotes WHERE deposit_invoice_id = ? OR balance_invoice_id = ? LIMIT 1').get(invoiceId, invoiceId) as InvoiceQuoteRef | undefined;
  return f ? { id: f.id, number: f.number } : null;
}
// ---------- fin del Área de clientes ----------

// ---------- Panel de Nubimio: claves de gestión y accesos de un solo uso ----------
// Solo hashes, como en el Área de clientes.

export interface GestionKeyRow {
  id: string;
  name: string;
  key_hash: string;
  prefix: string;
  created_at: number;
  created_by: string | null;
  last_used_at: number | null;
  revoked_at: number | null;
}

export function insertGestionKey(row: { name: string; key_hash: string; prefix: string; created_by: string | null }): GestionKeyRow {
  const r: GestionKeyRow = { id: id('gk'), ...row, created_at: now(), last_used_at: null, revoked_at: null };
  stmt(
    `INSERT INTO gestion_keys (id, name, key_hash, prefix, created_at, created_by, last_used_at, revoked_at)
     VALUES (@id, @name, @key_hash, @prefix, @created_at, @created_by, @last_used_at, @revoked_at)`,
  ).run(r);
  return r;
}

export function listGestionKeys(): GestionKeyRow[] {
  return stmt('SELECT * FROM gestion_keys ORDER BY created_at DESC').all() as GestionKeyRow[];
}

export function getGestionKey(keyId: string): GestionKeyRow | undefined {
  return stmt('SELECT * FROM gestion_keys WHERE id = ?').get(keyId) as GestionKeyRow | undefined;
}

/** Clave viva con ese hash (las revocadas no se devuelven: revocar corta al instante). */
export function getActiveGestionKeyByHash(keyHash: string): GestionKeyRow | undefined {
  return stmt('SELECT * FROM gestion_keys WHERE key_hash = ? AND revoked_at IS NULL').get(keyHash) as GestionKeyRow | undefined;
}

export function countActiveGestionKeys(): number {
  return (stmt('SELECT COUNT(*) AS n FROM gestion_keys WHERE revoked_at IS NULL').get() as { n: number }).n;
}

export function touchGestionKey(keyId: string): void {
  stmt('UPDATE gestion_keys SET last_used_at = ? WHERE id = ?').run(now(), keyId);
}

export function revokeGestionKey(keyId: string): boolean {
  return transaction(() => {
    // Una clave revocada ya no pasa; sus sesiones del panel no tienen a qué volver.
    stmt('DELETE FROM gestion_sessions WHERE key_id = ?').run(keyId);
    return stmt('UPDATE gestion_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now(), keyId).changes > 0;
  });
}

export function insertGestionTicket(row: { ticket_hash: string; user_id: string; expires_at: number }): void {
  stmt(
    `INSERT INTO gestion_tickets (id, ticket_hash, user_id, created_at, expires_at, used_at)
     VALUES (?, ?, ?, ?, ?, NULL)`,
  ).run(id('gt'), row.ticket_hash, row.user_id, now(), row.expires_at);
}

/**
 * Consume un acceso de un solo uso (mismo patrón atómico que los saltos del
 * Área de clientes): el UPDATE condicionado solo lo gana una petición.
 */
export function consumeGestionTicket(ticketHash: string): { user_id: string } | null {
  const t = now();
  return transaction(() => {
    const ok = stmt('UPDATE gestion_tickets SET used_at = ? WHERE ticket_hash = ? AND used_at IS NULL AND expires_at > ?').run(t, ticketHash, t).changes === 1;
    if (!ok) return null;
    return stmt('SELECT user_id FROM gestion_tickets WHERE ticket_hash = ?').get(ticketHash) as { user_id: string };
  });
}

/** Sesión del panel de Nubimio: la abre el canje de un acceso y la exige cada petición. */
export interface GestionSessionRow {
  id: string;
  token_hash: string;
  key_id: string;
  user_id: string;
  /** `session_epoch` de la persona al entrar: si cambia, la sesión deja de valer. */
  epoch: number;
  created_at: number;
  expires_at: number;
}

export function insertGestionSession(row: { token_hash: string; key_id: string; user_id: string; epoch: number; expires_at: number }): GestionSessionRow {
  const r: GestionSessionRow = { id: id('gs'), ...row, created_at: now() };
  // De paso se van las caducadas: la tabla no pasa de las sesiones vivas.
  stmt('DELETE FROM gestion_sessions WHERE expires_at < ?').run(r.created_at);
  stmt(
    `INSERT INTO gestion_sessions (id, token_hash, key_id, user_id, epoch, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.id, r.token_hash, r.key_id, r.user_id, r.epoch, r.created_at, r.expires_at);
  return r;
}

export function getGestionSessionByHash(tokenHash: string): GestionSessionRow | undefined {
  return stmt('SELECT * FROM gestion_sessions WHERE token_hash = ?').get(tokenHash) as GestionSessionRow | undefined;
}

export function deleteGestionSession(sessionId: string): void {
  stmt('DELETE FROM gestion_sessions WHERE id = ?').run(sessionId);
}

// ---------- fin del Panel de Nubimio ----------

// ---------- Presupuestos y solicitudes ----------
// Acceso genérico para `quotes.ts` y `requests.ts`, que guardan su SQL junto a
// su lógica: así este fichero compartido solo crece con el esquema. Usan la
// misma caché de sentencias que el resto.
export function negocioAll<T>(sql: string, ...params: unknown[]): T[] {
  return stmt(sql).all(...params) as T[];
}

export function negocioGet<T>(sql: string, ...params: unknown[]): T | undefined {
  return stmt(sql).get(...params) as T | undefined;
}

export function negocioRun(sql: string, ...params: unknown[]): number {
  return stmt(sql).run(...params).changes;
}
// ---------- fin de Presupuestos y solicitudes ----------
// ---------- Gateway de IA: varios proveedores (Gemini, Anthropic y OpenAI) y cobro por modelo ----------

/**
 * Esquema del cobro por modelo. Va en su propia función (llamada al final de
 * `initDb`) para no mezclarse con el resto del esquema.
 *
 * - `ai_usage_events`: UNA fila por petición medida, con clave idempotente. Es la
 *   que impide cobrar dos veces la misma respuesta si el registro se repite.
 * - `ai_usage_hourly`: agregado por cuenta, hora, proveedor, modelo, clave, vía de
 *   cobro y moneda. Alimenta los informes y las líneas `cost_plus` de la factura.
 *   La vía (`catalog` | `cost_plus`) se congela al medir: cambiar después el modo
 *   de la cuenta no recobra lo ya medido por la otra vía.
 */
function ensureAiGatewaySchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_usage_events (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT NOT NULL UNIQUE,
      workspace_id TEXT NOT NULL,
      key_id TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      billing TEXT NOT NULL CHECK (billing IN ('catalog','cost_plus')),
      currency TEXT NOT NULL,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_cache_read INTEGER NOT NULL DEFAULT 0,
      tokens_cache_write_5m INTEGER NOT NULL DEFAULT 0,
      tokens_cache_write_1h INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      cost_micros INTEGER NOT NULL DEFAULT 0,
      sale_micros INTEGER NOT NULL DEFAULT 0,
      estimated INTEGER NOT NULL DEFAULT 0,
      ts INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_usage_events_ts ON ai_usage_events(ts);
    CREATE TABLE IF NOT EXISTS ai_usage_hourly (
      workspace_id TEXT NOT NULL,
      hour INTEGER NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      key_id TEXT NOT NULL DEFAULT '',
      billing TEXT NOT NULL,
      currency TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0,
      estimated_requests INTEGER NOT NULL DEFAULT 0,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_cache_read INTEGER NOT NULL DEFAULT 0,
      tokens_cache_write INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      cost_micros INTEGER NOT NULL DEFAULT 0,
      sale_micros INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (workspace_id, hour, provider, model, key_id, billing, currency)
    );
    CREATE INDEX IF NOT EXISTS idx_ai_usage_hourly_hour ON ai_usage_hourly(hour);
  `);
  ensureColumn('workspaces', 'ai_enabled', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('workspaces', 'ai_billing_mode', 'TEXT');
  ensureColumn('workspaces', 'ai_budget_cents_month', 'INTEGER');
  ensureColumn('workspaces', 'ai_rate_limit_rpm', 'INTEGER');
  ensureColumn('ai_model_prices', 'provider', "TEXT NOT NULL DEFAULT 'gemini'");
  ensureColumn('ai_model_prices', 'cost_micros_cache_write_5m', 'INTEGER');
  ensureColumn('ai_model_prices', 'cost_micros_cache_write_1h', 'INTEGER');
  ensureColumn('ai_model_prices', 'long_threshold_tokens', 'INTEGER');
  ensureColumn('ai_model_prices', 'long_cost_micros_in', 'INTEGER');
  ensureColumn('ai_model_prices', 'long_cost_micros_cache', 'INTEGER');
  ensureColumn('ai_model_prices', 'long_cost_micros_out', 'INTEGER');
  ensureColumn('ai_model_prices', 'long_cost_micros_cache_write_5m', 'INTEGER');
  ensureColumn('ai_model_prices', 'long_cost_micros_cache_write_1h', 'INTEGER');
  ensureColumn('ai_model_prices', 'list_source', 'TEXT');
  ensureColumn('ai_model_prices', 'list_loaded_at', 'INTEGER');
  stmt("UPDATE ai_model_prices SET provider = 'anthropic' WHERE model LIKE 'claude-%' AND provider <> 'anthropic'").run();
  // IA del proyecto: la clave que Skyway emite e inyecta en los servicios de un
  // proyecto. `project_id` la ata al proyecto (su consumo es el del proyecto) y
  // `secret_enc` guarda el secreto cifrado, porque hay que volver a entregarlo
  // en cada despliegue. Las claves que crea una persona no llevan ninguno de los dos.
  ensureColumn('workspace_api_keys', 'project_id', 'TEXT');
  ensureColumn('workspace_api_keys', 'secret_enc', 'TEXT');
  ensureColumn('workspace_api_keys', 'incluida', 'INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE INDEX IF NOT EXISTS idx_ws_api_keys_project ON workspace_api_keys(project_id)');
  // La IA pasa a activarse por cuenta. Para no cortar a nadie al actualizar, se
  // activa (una sola vez) en las cuentas que ya tenían claves emitidas; las demás
  // nacen desactivadas y solo la administración puede activarlas.
  if (getSetting('migrations:ai_enabled_v1') !== 'done') {
    transaction(() => {
      stmt(
        `UPDATE workspaces SET ai_enabled = 1
         WHERE id IN (SELECT workspace_id FROM workspace_api_keys WHERE status <> 'revoked')`,
      ).run();
      setSetting('migrations:ai_enabled_v1', 'done');
    });
  }
}

/** Consumo medido de UNA petición del gateway, ya tarifado. */
export interface AiUsageEventInput {
  idempotencyKey: string;
  workspaceId: string;
  keyId: string | null;
  provider: string;
  model: string;
  billing: 'catalog' | 'cost_plus';
  /** Incluida en el servicio: va a su propio cubo horario (`included`), que ninguna factura lee. */
  incluida: boolean;
  currency: string;
  tokensIn: number;
  tokensCacheRead: number;
  tokensCacheWrite5m: number;
  tokensCacheWrite1h: number;
  tokensOut: number;
  costMicros: number;
  saleMicros: number;
  estimated: boolean;
  ts: number;
}

/**
 * Registra una petición medida y la suma a su cubo horario, en una transacción.
 * Devuelve false si la clave idempotente ya estaba (repetición: no se suma nada).
 */
export function recordAiUsageEvent(e: AiUsageEventInput): boolean {
  const ints = (n: number) => Math.max(0, Math.round(n || 0));
  return transaction(() => {
    const res = stmt(
      `INSERT OR IGNORE INTO ai_usage_events (id, idempotency_key, workspace_id, key_id, provider, model, billing, currency,
         tokens_in, tokens_cache_read, tokens_cache_write_5m, tokens_cache_write_1h, tokens_out, cost_micros, sale_micros, estimated, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id('aiu'), e.idempotencyKey, e.workspaceId, e.keyId, e.provider, e.model, e.billing, e.currency,
      ints(e.tokensIn), ints(e.tokensCacheRead), ints(e.tokensCacheWrite5m), ints(e.tokensCacheWrite1h), ints(e.tokensOut),
      ints(e.costMicros), ints(e.saleMicros), e.estimated ? 1 : 0, e.ts,
    );
    if (res.changes === 0) return false;
    stmt(
      `INSERT INTO ai_usage_hourly (workspace_id, hour, provider, model, key_id, billing, currency, requests, estimated_requests,
         tokens_in, tokens_cache_read, tokens_cache_write, tokens_out, cost_micros, sale_micros)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, hour, provider, model, key_id, billing, currency) DO UPDATE SET
         requests = requests + 1,
         estimated_requests = estimated_requests + excluded.estimated_requests,
         tokens_in = tokens_in + excluded.tokens_in,
         tokens_cache_read = tokens_cache_read + excluded.tokens_cache_read,
         tokens_cache_write = tokens_cache_write + excluded.tokens_cache_write,
         tokens_out = tokens_out + excluded.tokens_out,
         cost_micros = cost_micros + excluded.cost_micros,
         sale_micros = sale_micros + excluded.sale_micros`,
    ).run(
      e.workspaceId, Math.floor(e.ts / 3_600_000), e.provider, e.model, e.keyId ?? '', e.incluida ? 'included' : e.billing, e.currency, e.estimated ? 1 : 0,
      ints(e.tokensIn), ints(e.tokensCacheRead), ints(e.tokensCacheWrite5m) + ints(e.tokensCacheWrite1h), ints(e.tokensOut),
      ints(e.costMicros), ints(e.saleMicros),
    );
    return true;
  });
}

/** Cómo se cobra un cubo de `ai_usage_hourly`: por una de las dos vías, o nada si va incluido en el servicio. */
export type CobroIa = 'catalog' | 'cost_plus' | 'included';
/**
 * Lo que se cobra de un cubo. Uno incluido guarda su precio de venta porque gasta
 * presupuesto, pero en un informe o en el Área de clientes no es una venta.
 */
const VENTA_COBRADA_SQL = "SUM(CASE WHEN billing = 'included' THEN 0 ELSE sale_micros END)";

/** Fila agregada de consumo de IA (por modelo, vía y moneda). */
export interface AiUsageAggRow {
  workspace_id: string;
  provider: string;
  model: string;
  billing: CobroIa;
  currency: string;
  requests: number;
  estimated_requests: number;
  tokens_in: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  tokens_out: number;
  cost_micros: number;
  sale_micros: number;
}

/**
 * Consumo de IA agregado por cuenta, proveedor, modelo, vía y moneda en un rango
 * de horas `[fromHour, toHour)`. Sin `workspaceId`, de todas las cuentas.
 */
export function aiUsageAggregate(workspaceId: string | null, fromHour: number, toHour: number): AiUsageAggRow[] {
  const where = workspaceId ? 'AND workspace_id = ?' : '';
  const args: unknown[] = workspaceId ? [fromHour, toHour, workspaceId] : [fromHour, toHour];
  return stmt(
    `SELECT workspace_id, provider, model, billing, currency,
            SUM(requests) AS requests, SUM(estimated_requests) AS estimated_requests,
            SUM(tokens_in) AS tokens_in, SUM(tokens_cache_read) AS tokens_cache_read,
            SUM(tokens_cache_write) AS tokens_cache_write, SUM(tokens_out) AS tokens_out,
            SUM(cost_micros) AS cost_micros, ${VENTA_COBRADA_SQL} AS sale_micros
     FROM ai_usage_hourly
     WHERE hour >= ? AND hour < ? ${where}
     GROUP BY workspace_id, provider, model, billing, currency
     ORDER BY model ASC`,
  ).all(...args) as AiUsageAggRow[];
}

/** Venta de IA acumulada por la cuenta desde una hora (micro-céntimos, las dos vías de cobro). Presupuesto de cuenta: lo incluido en un servicio tiene el suyo y no gasta este. */
export function workspaceAiSaleMicrosSince(workspaceId: string, fromHour: number): number {
  const row = stmt("SELECT COALESCE(SUM(sale_micros), 0) AS total FROM ai_usage_hourly WHERE workspace_id = ? AND hour >= ? AND billing <> 'included'")
    .get(workspaceId, fromHour) as { total: number };
  return row.total;
}

/**
 * Claves no revocadas de la cuenta (activas o suspendidas): cuentan para el tope.
 * Las de «IA del proyecto» no entran: hay una por proyecto y las emite Skyway,
 * así que no deben gastar el cupo de las que crea el cliente a mano.
 */
export function countLiveWorkspaceApiKeys(workspaceId: string): number {
  const row = stmt("SELECT COUNT(*) AS n FROM workspace_api_keys WHERE workspace_id = ? AND status <> 'revoked' AND project_id IS NULL").get(workspaceId) as { n: number };
  return row.n;
}

/** Consumo de IA de unas claves por modelo y moneda en `[fromHour, toHour)`. */
export function aiUsageByKeysAndModel(
  workspaceId: string,
  keyIds: readonly string[],
  fromHour: number,
  toHour: number,
): { provider: string; model: string; currency: string; requests: number; tokens_in: number; tokens_cache_read: number; tokens_cache_write: number; tokens_out: number; cost_micros: number; sale_micros: number }[] {
  if (keyIds.length === 0) return [];
  return stmt(
    `SELECT provider, model, currency, SUM(requests) AS requests, SUM(tokens_in) AS tokens_in, SUM(tokens_cache_read) AS tokens_cache_read,
            SUM(tokens_cache_write) AS tokens_cache_write, SUM(tokens_out) AS tokens_out, SUM(cost_micros) AS cost_micros, ${VENTA_COBRADA_SQL} AS sale_micros
     FROM ai_usage_hourly
     WHERE workspace_id = ? AND hour >= ? AND hour < ? AND key_id IN (${keyIds.map(() => '?').join(',')})
     GROUP BY provider, model, currency
     ORDER BY model ASC`,
  ).all(workspaceId, fromHour, toHour, ...keyIds) as ReturnType<typeof aiUsageByKeysAndModel>;
}

/** Consumo de IA de unas claves por hora en `[fromHour, toHour)` (para el desglose por día). */
export function aiUsageByKeysAndHour(
  workspaceId: string,
  keyIds: readonly string[],
  fromHour: number,
  toHour: number,
): { hour: number; requests: number; cost_micros: number; sale_micros: number }[] {
  if (keyIds.length === 0) return [];
  return stmt(
    `SELECT hour, SUM(requests) AS requests, SUM(cost_micros) AS cost_micros, ${VENTA_COBRADA_SQL} AS sale_micros
     FROM ai_usage_hourly
     WHERE workspace_id = ? AND hour >= ? AND hour < ? AND key_id IN (${keyIds.map(() => '?').join(',')})
     GROUP BY hour
     ORDER BY hour ASC`,
  ).all(workspaceId, fromHour, toHour, ...keyIds) as { hour: number; requests: number; cost_micros: number; sale_micros: number }[];
}

const WORKSPACE_AI_COLUMNS = new Set(['ai_enabled', 'ai_billing_mode', 'ai_budget_cents_month', 'ai_rate_limit_rpm']);

/** Ajustes de IA de la cuenta (lista blanca propia: no amplía la de `updateWorkspace`). */
export function updateWorkspaceAi(workspaceId: string, fields: Record<string, unknown>): void {
  const keys = Object.keys(fields).filter((k) => WORKSPACE_AI_COLUMNS.has(k));
  if (keys.length === 0) return;
  stmt(`UPDATE workspaces SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), workspaceId);
}

const MODEL_PRICE_EXTRA_COLUMNS = new Set([
  'provider', 'cost_micros_cache_write_5m', 'cost_micros_cache_write_1h', 'long_threshold_tokens',
  'long_cost_micros_in', 'long_cost_micros_cache', 'long_cost_micros_out', 'long_cost_micros_cache_write_5m',
  'long_cost_micros_cache_write_1h', 'list_source', 'list_loaded_at',
]);

/**
 * Columnas del cobro por modelo de `ai_model_prices` (escritura de caché, tramo
 * largo, proveedor y tarifa de origen). La fila debe existir (`setModelPrice`).
 */
export function setModelPriceExtras(model: string, fields: Record<string, unknown>): void {
  const keys = Object.keys(fields).filter((k) => MODEL_PRICE_EXTRA_COLUMNS.has(k));
  if (keys.length === 0) return;
  const val = (k: string) => {
    const v = fields[k];
    if (v == null) return null;
    if (typeof v === 'number') return k === 'list_loaded_at' ? Math.round(v) : Math.max(0, Math.round(v));
    return v;
  };
  stmt(`UPDATE ai_model_prices SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE model = ?`).run(...keys.map(val), model);
}

/**
 * `mail_log`: una fila por mensaje enviado (o fallido) por `deliverMail`, con el
 * transporte que acabó usándose. Se borra a los 12 meses y el asunto se vacía a
 * los 30 días (`plazos.ts`). Nunca
 * guarda secretos. Del cuerpo queda una copia en texto, sin claves, códigos ni
 * enlaces de acceso (`copiacorreo.ts`), que se borra con el asunto.
 */
function ensureMailSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mail_log (
      id TEXT PRIMARY KEY,
      ts INTEGER NOT NULL,
      workspace_id TEXT,
      kind TEXT NOT NULL,
      to_addr TEXT NOT NULL,
      subject TEXT NOT NULL,
      transport TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      message_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_mail_log_ts ON mail_log(ts);
    CREATE INDEX IF NOT EXISTS idx_mail_log_ws_ts ON mail_log(workspace_id, ts);
    -- Avisos internos enviados, para reconocerlos si llegan a un buzón que lee Skyway (avisospropios.ts).
    CREATE TABLE IF NOT EXISTS avisos_propios (
      id TEXT PRIMARY KEY,
      clave TEXT UNIQUE,
      huella TEXT NOT NULL,
      huella_sin_imagenes TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      usado_at INTEGER
    );
  `);
  // Cuándo volvió sin entregar un correo que había salido bien (correosdevueltos.ts).
  ensureColumn('mail_log', 'devuelto_at', 'INTEGER');
  ensureColumn('mail_log', 'cuerpo', 'TEXT');
  // Prueba positiva de envío para los trabajos automáticos con seguimiento.
  // Se guarda una huella, no la clave de la operación ni el cuerpo.
  ensureColumn('mail_log', 'operacion_hash', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_mail_log_operacion ON mail_log(operacion_hash) WHERE operacion_hash IS NOT NULL');
}

// ---------- Registro de actividad por cuenta y servidores ----------

/**
 * Esquema de la actividad por cliente y de los servidores:
 * - `audit_log.workspace_id`: la cuenta a la que pertenece cada acción, con su
 *   índice para pintar la línea de tiempo de una cuenta sin recorrer el registro.
 *   Lo rellena `insertAudit`; lo anterior, una sola vez aquí.
 * - `servers`: los servidores que Skyway conoce. La fila local («Este servidor»)
 *   se crea sola. `workspaces.server_id` nulo significa «el local».
 */
function ensureActividadSchema(): void {
  ensureColumn('audit_log', 'workspace_id', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_ws_ts ON audit_log(workspace_id, ts DESC)');
  ensureColumn('workspaces', 'server_id', 'TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('skyway', 'mailway')),
      base_url TEXT NOT NULL DEFAULT '',
      token_enc TEXT,
      region TEXT,
      notes TEXT,
      is_local INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('ok', 'down', 'unknown')),
      last_checked_at INTEGER,
      last_ok_at INTEGER,
      last_error TEXT,
      version TEXT,
      stats TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_workspaces_server ON workspaces(server_id);
  `);
  stmt(
    "INSERT OR IGNORE INTO servers (id, name, kind, is_local, status, created_at) VALUES ('srv_local', 'Este servidor', 'skyway', 1, 'ok', ?)",
  ).run(now());

  if (getSetting('migrations:audit_workspace_v1') === 'done') return;
  // Una sola vez: con el mismo criterio que `resolveAuditWorkspace`, en SQL.
  transaction(() => {
    db.exec(`
      UPDATE audit_log SET workspace_id = COALESCE(
        CASE target_type
          WHEN 'workspace' THEN target_id
          WHEN 'project' THEN (SELECT workspace_id FROM projects WHERE id = audit_log.target_id)
          WHEN 'service' THEN (SELECT p.workspace_id FROM services s JOIN projects p ON p.id = s.project_id WHERE s.id = audit_log.target_id)
          WHEN 'quote' THEN (SELECT workspace_id FROM quotes WHERE id = audit_log.target_id)
          WHEN 'invoice' THEN (SELECT workspace_id FROM workspace_invoices WHERE id = audit_log.target_id)
          WHEN 'request' THEN (SELECT workspace_id FROM requests WHERE id = audit_log.target_id)
          WHEN 'user' THEN (SELECT workspace_id FROM users WHERE id = audit_log.target_id)
        END,
        (SELECT workspace_id FROM users WHERE email = lower(CASE WHEN instr(audit_log.actor, ' · ') > 0
           THEN substr(audit_log.actor, 1, instr(audit_log.actor, ' · ') - 1) ELSE audit_log.actor END))
      ) WHERE workspace_id IS NULL
    `);
    setSetting('migrations:audit_workspace_v1', 'done');
  });
}

// ---------- gestión del cliente: enlaces de contraseña y desgloses de IA ----------

/**
 * Enlaces de un solo uso para crear (invitación) o restablecer la contraseña
 * del panel. Solo se guarda el hash del token: quien lea la base de datos no
 * puede usarlos. Se borran con el usuario.
 */
function ensureGestionClienteSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS password_links (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      purpose TEXT NOT NULL CHECK (purpose IN ('invite','reset')),
      created_by TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_password_links_user ON password_links(user_id);
    CREATE INDEX IF NOT EXISTS idx_password_links_expires ON password_links(expires_at);
  `);
}

export interface PasswordLinkRow {
  id: string;
  user_id: string;
  token_hash: string;
  purpose: 'invite' | 'reset';
  created_by: string | null;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

/**
 * Guarda un enlace nuevo y anula los pendientes del mismo usuario, en una
 * transacción: solo vale el último que se ha enviado.
 */
export function insertPasswordLink(row: Omit<PasswordLinkRow, 'id' | 'used_at'>): PasswordLinkRow {
  const full: PasswordLinkRow = { ...row, id: id('pwl'), used_at: null };
  transaction(() => {
    stmt('UPDATE password_links SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(row.created_at, row.user_id);
    stmt(
      `INSERT INTO password_links (id, user_id, token_hash, purpose, created_by, created_at, expires_at, used_at)
       VALUES (@id, @user_id, @token_hash, @purpose, @created_by, @created_at, @expires_at, @used_at)`,
    ).run(full);
  });
  return full;
}

/** Enlace vigente (sin usar y sin caducar) por el hash de su token. */
export function getLivePasswordLinkByHash(tokenHash: string, ahora: number): PasswordLinkRow | undefined {
  return stmt('SELECT * FROM password_links WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?').get(tokenHash, ahora) as
    | PasswordLinkRow
    | undefined;
}

/**
 * Consume el enlace de forma atómica (la condición va en el propio UPDATE):
 * dos canjes simultáneos del mismo token no pueden ganar los dos. Al ganar se
 * anulan también los demás enlaces pendientes del usuario.
 */
export function consumePasswordLink(tokenHash: string, ahora: number): PasswordLinkRow | null {
  return transaction(() => {
    const row = getLivePasswordLinkByHash(tokenHash, ahora);
    if (!row) return null;
    const res = stmt('UPDATE password_links SET used_at = ? WHERE id = ? AND used_at IS NULL').run(ahora, row.id);
    if (res.changes !== 1) return null;
    stmt('UPDATE password_links SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(ahora, row.user_id);
    return { ...row, used_at: ahora };
  });
}

/** Borra los enlaces caducados o usados antes de `antesDe`. */
export function purgePasswordLinks(antesDe: number): number {
  return stmt('DELETE FROM password_links WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)').run(antesDe, antesDe).changes;
}

// ---------- códigos de recuperación ----------

/**
 * Códigos de un solo uso que genera la propia persona para recuperar el acceso
 * sin depender de otra (ver `recoverycodes.ts`). Solo se guarda el hash del
 * código normalizado; se borran con el usuario (`ON DELETE CASCADE`, como los
 * enlaces de contraseña y las llaves de acceso).
 */
function ensureRecoveryCodesSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recovery_codes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      used_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_recovery_codes_user ON recovery_codes(user_id);
  `);
}

export interface RecoveryCodeRow {
  id: string;
  user_id: string;
  code_hash: string;
  created_at: number;
  used_at: number | null;
}

/**
 * Sustituye todos los códigos del usuario por los nuevos, en una transacción:
 * generar una tanda nueva invalida siempre la anterior (quien sospeche que se
 * la han visto solo tiene que generar otra).
 */
export function replaceRecoveryCodes(userId: string, codeHashes: string[], createdAt: number): void {
  transaction(() => {
    stmt('DELETE FROM recovery_codes WHERE user_id = ?').run(userId);
    const ins = stmt('INSERT INTO recovery_codes (id, user_id, code_hash, created_at, used_at) VALUES (?, ?, ?, ?, NULL)');
    for (const h of codeHashes) ins.run(id('rcv'), userId, h, createdAt);
  });
}

/** Cuántos códigos tiene la tanda actual, cuántos quedan sin usar y cuándo se generó. */
export function recoveryCodesSummary(userId: string): { total: number; remaining: number; createdAt: number | null } {
  const r = stmt(
    `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN used_at IS NULL THEN 1 ELSE 0 END), 0) AS remaining, MAX(created_at) AS created_at
     FROM recovery_codes WHERE user_id = ?`,
  ).get(userId) as { total: number; remaining: number; created_at: number | null };
  return { total: r.total, remaining: r.remaining, createdAt: r.created_at };
}

export function deleteRecoveryCodes(userId: string): number {
  return stmt('DELETE FROM recovery_codes WHERE user_id = ?').run(userId).changes;
}

/** Código sin usar por su hash (de cualquier usuario: quien llama comprueba que es del suyo). */
export function getLiveRecoveryCodeByHash(codeHash: string): RecoveryCodeRow | undefined {
  return stmt('SELECT * FROM recovery_codes WHERE code_hash = ? AND used_at IS NULL').get(codeHash) as RecoveryCodeRow | undefined;
}

/**
 * Marca el código como usado de forma atómica (la condición va en el propio
 * UPDATE): de dos canjes simultáneos solo gana uno.
 */
export function consumeRecoveryCode(codeId: string, ahora: number): boolean {
  return stmt('UPDATE recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL').run(ahora, codeId).changes === 1;
}

/** Consumo de IA de una cuenta por hora y clave en `[fromHour, toHour)` (desgloses por clave y por día). */
export function aiUsageByHourAndKey(
  workspaceId: string,
  fromHour: number,
  toHour: number,
): { hour: number; key_id: string; requests: number; cost_micros: number; sale_micros: number }[] {
  return stmt(
    `SELECT hour, key_id, SUM(requests) AS requests, SUM(cost_micros) AS cost_micros, ${VENTA_COBRADA_SQL} AS sale_micros
     FROM ai_usage_hourly
     WHERE workspace_id = ? AND hour >= ? AND hour < ?
     GROUP BY hour, key_id
     ORDER BY hour ASC`,
  ).all(workspaceId, fromHour, toHour) as { hour: number; key_id: string; requests: number; cost_micros: number; sale_micros: number }[];
}

// ---------- Aprovisionamiento, lanzamiento y ampliaciones ----------

/**
 * Esquema del aprovisionamiento (`provision.ts`). Va en su propia función,
 * llamada al final de `initDb`, para no mezclarse con el resto del esquema.
 *
 * - `catalog_products.provision`: qué activa el producto al contratarse (JSON;
 *   `{"kind":"none"}` = nada). `portal_offer`: se ofrece en el Área de clientes.
 *   `first_charge_months`: meses que pasan desde que se contrata hasta la
 *   primera cuota (0 = se cobra desde el primer ciclo). Es lo que deja vender
 *   una renovación anual con el primer año incluido en el alta.
 * - `provision_jobs`: un trabajo por línea de presupuesto que aprovisiona. La
 *   clave única `(quote_id, line_id)` hace que encolar dos veces no duplique.
 * - `quotes.provision_notified_at`: el correo «Tus servicios están activos» ya
 *   se ha enviado (o descartado): se marca antes de enviarlo para no repetirlo.
 */
function ensureProvisionSchema(): void {
  ensureColumn('catalog_products', 'provision', `TEXT NOT NULL DEFAULT '{"kind":"none"}'`);
  ensureColumn('catalog_products', 'portal_offer', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('catalog_products', 'first_charge_months', 'INTEGER NOT NULL DEFAULT 0');
  // Minutos de cambios: los que incluye una cuota cada mes o los que cubre un pago único (`minutoscuenta.ts`).
  ensureColumn('catalog_products', 'change_minutes', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('quotes', 'provision_notified_at', 'INTEGER');
  // A quién confirmó una persona dar acceso al enviarlo (`accesoConfirmado`, quotes.ts).
  ensureColumn('quotes', 'acceso_confirmado', 'TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS provision_jobs (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      quote_id TEXT,
      line_id TEXT,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      result TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      done_at INTEGER,
      next_attempt_at INTEGER,
      UNIQUE(quote_id, line_id)
    );
    CREATE INDEX IF NOT EXISTS idx_provision_jobs_ws ON provision_jobs(workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_provision_jobs_status ON provision_jobs(status, next_attempt_at);
  `);
}

/** Restricción de `quotes.recurring_start` anterior al modo «al cobrar». */
const QUOTES_START_CHECK_OLD = "CHECK (recurring_start IN ('on_accept','manual'))";
const QUOTES_START_CHECK_NEW = "CHECK (recurring_start IN ('on_accept','on_payment','manual'))";

/**
 * Esquema del inicio «al cobrar» de los presupuestos (`quotes.ts`).
 *
 * - `quotes.payment_reminders` / `payment_reminder_at`: recordatorios de pago
 *   ya enviados al cliente y cuándo fue el último.
 * - `quotes.recurring_start` admite `on_payment`. Una base creada antes de este
 *   modo lleva la restricción antigua y SQLite no deja cambiar un CHECK con
 *   ALTER: se rehace la tabla con el procedimiento que documenta SQLite (tabla
 *   nueva, copia, borrado y renombrado), con las claves ajenas apagadas para que
 *   borrar la tabla vieja no se lleve por delante versiones y eventos.
 */
function ensureQuoteStartSchema(): void {
  ensureColumn('quotes', 'payment_reminders', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('quotes', 'payment_reminder_at', 'INTEGER');
  // Los fallos al iniciar un presupuesto cobrado sobreviven al reinicio.
  // Los anteriores no distinguían la causa: conservan su revisión manual.
  db.transaction(() => {
    ensureColumn('quotes', 'start_attempts', 'INTEGER NOT NULL DEFAULT 0');
    ensureColumn('quotes', 'start_retry_at', 'INTEGER');
    if (ensureColumn('quotes', 'start_blocked', 'INTEGER NOT NULL DEFAULT 0')) {
      db.exec(`UPDATE quotes SET start_blocked = 1
        WHERE recurring_activated_at IS NULL AND EXISTS (
          SELECT 1 FROM quote_events e WHERE e.quote_id = quotes.id AND e.type = 'start_failed'
        )`);
    }
  })();
  // Correo de un presupuesto que envía Skyway sin nadie delante y que aún no ha salido
  // (`enviarPresupuestoPendiente`): el intento que toca (0, ninguno) y desde cuándo.
  ensureColumn('quotes', 'envio_pendiente', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('quotes', 'envio_intento_at', 'INTEGER NOT NULL DEFAULT 0');
  const fila = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'quotes'").get() as { sql: string } | undefined;
  if (!fila || !fila.sql.includes(QUOTES_START_CHECK_OLD)) return;
  const nueva = fila.sql.replace(QUOTES_START_CHECK_OLD, QUOTES_START_CHECK_NEW).replace(/^CREATE TABLE\s+("?)quotes\1/i, 'CREATE TABLE quotes_inicio');
  if (!/^CREATE TABLE quotes_inicio/.test(nueva)) return;
  const antes = (db.prepare('SELECT COUNT(*) AS n FROM quotes').get() as { n: number }).n;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS quotes_inicio');
      db.exec(nueva);
      db.exec('INSERT INTO quotes_inicio SELECT * FROM quotes');
      const copiadas = (db.prepare('SELECT COUNT(*) AS n FROM quotes_inicio').get() as { n: number }).n;
      if (copiadas !== antes) throw new Error('La copia de los presupuestos no cuadra: no se cambia nada.');
      db.exec('DROP TABLE quotes');
      db.exec('ALTER TABLE quotes_inicio RENAME TO quotes');
      db.exec('CREATE INDEX IF NOT EXISTS idx_quotes_ws ON quotes(workspace_id, created_at)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_quotes_status ON quotes(status, valid_until)');
      const rotas = db.pragma('foreign_key_check') as unknown[];
      if (rotas.length > 0) throw new Error('Las referencias a los presupuestos no cuadran: no se cambia nada.');
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

// ---------- Vigilancia de dominios: DNS y certificado de cada nombre ----------

/**
 * Último estado conocido de cada dominio de un servicio en marcha
 * (`vigiladominios.ts`). «Pendiente» solo lee esta tabla: quien sale a la red
 * es el sondeo periódico. `*_ok_at` guarda la última vez que algo funcionó,
 * para distinguir lo que se ha estropeado de lo que nunca llegó a estar bien;
 * `*_fails`, las comprobaciones malas seguidas (un fallo suelto no avisa).
 */
function ensureVigilanciaDominiosSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS domain_watch (
      host TEXT PRIMARY KEY,
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      checked_at INTEGER,
      dns TEXT NOT NULL DEFAULT 'desconocido' CHECK (dns IN ('ok', 'mal', 'desconocido')),
      dns_detail TEXT,
      dns_ok_at INTEGER,
      dns_fails INTEGER NOT NULL DEFAULT 0,
      cert TEXT NOT NULL DEFAULT 'desconocido' CHECK (cert IN ('ok', 'por_caducar', 'mal', 'desconocido')),
      cert_detail TEXT,
      cert_expires_at INTEGER,
      cert_ok_at INTEGER,
      cert_fails INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_domain_watch_checked ON domain_watch(checked_at);
  `);
  // La portada de cada dominio (`vigilaweb.ts`), con las mismas reglas que el DNS y el certificado.
  ensureColumn('domain_watch', 'web', "TEXT NOT NULL DEFAULT 'desconocido'");
  ensureColumn('domain_watch', 'web_detail', 'TEXT');
  ensureColumn('domain_watch', 'web_ok_at', 'INTEGER');
  ensureColumn('domain_watch', 'web_fails', 'INTEGER NOT NULL DEFAULT 0');
}

/**
 * Cobro de Stripe en curso sin conciliar (`enlaceStripeFactura` y el webhook).
 *
 * - `workspace_invoices.stripe_pending_session`: sesión de Checkout que Stripe
 *   ha cerrado («complete») pero cuyo cobro aún no consta en la factura (pago
 *   diferido en curso o cobro que no cuadra). Mientras tenga valor, el Área de
 *   clientes no ofrece pagar con tarjeta: las lecturas no consultan a Stripe y
 *   un segundo enlace sería un segundo cobro.
 */
function ensureCobroEnCursoSchema(): void {
  ensureColumn('workspace_invoices', 'stripe_pending_session', 'TEXT');
  // Correo al cliente que aún no ha salido (`programarEnvioFactura`, `programarConfirmacionPago`):
  // el intento que toca (0, ninguno), cuál es ('factura' o 'pago') y desde cuándo se puede intentar.
  ensureColumn('workspace_invoices', 'envio_pendiente', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('workspace_invoices', 'envio_motivo', "TEXT NOT NULL DEFAULT 'factura'");
  ensureColumn('workspace_invoices', 'envio_intento_at', 'INTEGER NOT NULL DEFAULT 0');
}

// ---------- Alta automática de la web: dominio, web y buzón ----------

/**
 * Esquema del alta automática tras el pago (`altaweb.ts`, `registrador.ts`).
 *
 * - `altas_web`: una por presupuesto con la línea `web` (Pack Arranque) o, sin
 *   ella, con la línea `mailboxes` («Solo correo»). Lleva
 *   el estado del circuito (dominio, registro, DNS, publicación y buzón), el
 *   token del enlace del cliente (solo su hash, y cifrado para volver a mandarlo)
 *   y lo que se ha ido creando, para que cada paso sea idempotente.
 * - `altas_web_eventos`: su historial, que ven la administración y el panel.
 * - `registros_dominio`: UNA fila por dominio que se compra. Se escribe
 *   `en_curso` antes de llamar al registrador y la clave única impide pagar dos
 *   veces el mismo nombre aunque dos pasadas se crucen.
 * - `workspaces.stripe_customer_id`: el cliente de Stripe de la cuenta (la
 *   transferencia de Stripe lo exige y le da siempre el mismo IBAN).
 * - `quotes.propuesta_slug`: la maqueta que acompaña al presupuesto.
 * - `quotes.preview_url`: la vista previa de la web, si no es esa maqueta.
 */
function ensureAltaWebSchema(): void {
  ensureColumn('workspaces', 'stripe_customer_id', 'TEXT');
  ensureColumn('quotes', 'propuesta_slug', 'TEXT');
  ensureColumn('quotes', 'preview_url', 'TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS altas_web (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      quote_id TEXT NOT NULL UNIQUE,
      propuesta_slug TEXT,
      negocio TEXT NOT NULL,
      municipio TEXT,
      modo TEXT NOT NULL DEFAULT 'pendiente' CHECK (modo IN ('pendiente', 'propio', 'nuevo')),
      estado TEXT NOT NULL DEFAULT 'esperando_dominio'
        CHECK (estado IN ('esperando_dominio', 'esperando_pago_extra', 'registrando', 'esperando_dns', 'publicando', 'hecho', 'atencion', 'cancelada')),
      dominio TEXT,
      opciones TEXT NOT NULL DEFAULT '[]',
      token_hash TEXT NOT NULL UNIQUE,
      token_enc TEXT,
      extra_quote_id TEXT,
      registrador TEXT,
      proyecto_id TEXT,
      servicio_id TEXT,
      mail_domain_id TEXT,
      buzon_id TEXT,
      buzon TEXT,
      recordatorios INTEGER NOT NULL DEFAULT 0,
      recordatorio_at INTEGER,
      intentos INTEGER NOT NULL DEFAULT 0,
      siguiente_at INTEGER,
      ultimo_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      hecha_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_altas_web_ws ON altas_web(workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_altas_web_estado ON altas_web(estado, siguiente_at);
    CREATE TABLE IF NOT EXISTS altas_web_eventos (
      id TEXT PRIMARY KEY,
      alta_id TEXT NOT NULL REFERENCES altas_web(id) ON DELETE CASCADE,
      tipo TEXT NOT NULL,
      mensaje TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_altas_web_eventos ON altas_web_eventos(alta_id, created_at);
    CREATE TABLE IF NOT EXISTS registros_dominio (
      id TEXT PRIMARY KEY,
      dominio TEXT NOT NULL UNIQUE,
      alta_id TEXT,
      workspace_id TEXT,
      registrador TEXT NOT NULL,
      estado TEXT NOT NULL CHECK (estado IN ('en_curso', 'hecho', 'fallido')),
      precio_cents INTEGER,
      moneda TEXT,
      referencia TEXT,
      zona_id TEXT,
      ultimo_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  // Último resultado de la comprobación del DNS (web y correo) que ve el cliente.
  ensureColumn('altas_web', 'estado_dns', 'TEXT');
  // Qué se da de alta: la web con su correo (`web`) o solo el correo (`correo`).
  ensureColumn('altas_web', 'tipo', "TEXT NOT NULL DEFAULT 'web'");
  // Terminación pagada con el dominio nuevo (`es`, `com`); null = cualquiera.
  ensureColumn('altas_web', 'extension', 'TEXT');
  // Con dominio propio: `preparar` (propiedad y direcciones) y `cambiar` (buzones
  // creados: ya se puede cambiar el correo del dominio), y desde cuándo.
  ensureColumn('altas_web', 'fase', "TEXT NOT NULL DEFAULT 'preparar'");
  ensureColumn('altas_web', 'fase_at', 'INTEGER');
  // Buzones contratados, las direcciones que ha indicado el cliente (JSON; null
  // = todavía no) y los creados, con su enlace de configuración cifrado.
  ensureColumn('altas_web', 'buzones_max', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('altas_web', 'buzones', 'TEXT');
  ensureColumn('altas_web', 'buzones_creados', "TEXT NOT NULL DEFAULT '[]'");
  // Lo que ha confirmado el cliente para el aviso legal de su web (JSON; null =
  // todavía no) y cuándo se le pidió por correo.
  ensureColumn('altas_web', 'aviso_legal', 'TEXT');
  ensureColumn('altas_web', 'aviso_pedido_at', 'INTEGER');
  // Correo de primeros pasos: null = pendiente, `enviado`, `omitido` (no
  // corresponde) o `no_enviar` (el cliente no lo quiere), y el último intento.
  ensureColumn('altas_web', 'primeros_pasos', 'TEXT');
  ensureColumn('altas_web', 'primeros_pasos_at', 'INTEGER');
  // Tras cobrar, la web no se publica hasta que consta su revisión completa, atada a los ficheros que se miraron.
  ensureColumn('altas_web', 'revisada_at', 'INTEGER');
  ensureColumn('altas_web', 'revisada_por', 'TEXT');
  ensureColumn('altas_web', 'revisada_huella', 'TEXT');
  // Cuándo quedó entera y desplegada la web, y cuándo se puso su DNS en Cloudflare:
  // sin la fecha, el paso se repite (un corte a mitad dejaba la web sin archivos).
  ensureColumn('altas_web', 'web_at', 'INTEGER');
  ensureColumn('altas_web', 'dns_web_at', 'INTEGER');
  // Dominio propio con el DNS en Nubimio (`altaservidores.ts`): la zona, el dominio con el que se pidió, los
  // servidores y la copia de sus registros (JSON), desde cuándo los usa y cuándo pidió pasar el correo.
  ensureColumn('altas_web', 'zona_id', 'TEXT');
  ensureColumn('altas_web', 'zona_pedida', 'TEXT');
  ensureColumn('altas_web', 'servidores', 'TEXT');
  ensureColumn('altas_web', 'servidores_at', 'INTEGER');
  ensureColumn('altas_web', 'correo_cambio_at', 'INTEGER');
  // Si ya tenía correo en su dominio, las direcciones que esperan a que contrate su buzón y si deja el correo donde está.
  ensureColumn('altas_web', 'correo_previo', 'TEXT');
  ensureColumn('altas_web', 'buzones_extra', 'TEXT');
  ensureColumn('altas_web', 'buzones_quote_id', 'TEXT');
  ensureColumn('altas_web', 'correo_fuera_at', 'INTEGER');
  // Dónde están las fotografías que el cliente envió por otra vía (`contenidos.ts`); null = no consta.
  ensureColumn('altas_web', 'contenidos_donde', 'TEXT');
  // Desde cuándo se está publicando y cuándo se avisó a la administración del retraso.
  ensureColumn('altas_web', 'publicando_at', 'INTEGER');
  ensureColumn('altas_web', 'retraso_avisado_at', 'INTEGER');
  // Cuándo se le ha dicho al cliente que su alta tarda más de lo previsto (una sola vez).
  ensureColumn('altas_web', 'retraso_cliente_at', 'INTEGER');
  // Sobrecostes ya cobrados: si el nombre se pierde antes de comprarlo, valen para el siguiente.
  ensureColumn('altas_web', 'sobrecoste_pagado_cents', 'INTEGER NOT NULL DEFAULT 0');
  // El nombre que solicita el cliente con su presupuesto: se registra al cobrarlo, sin volver a preguntar.
  ensureColumn('altas_web', 'dominio_pedido', 'TEXT');
  // El aviso de cookies de la web publicada está cambiando: si se corta, se repite entero.
  ensureColumn('altas_web', 'cookies_pendiente', 'INTEGER NOT NULL DEFAULT 0');
  // Las altas anteriores a estas columnas: su historial dice hasta dónde llegaron.
  db.exec(`
    UPDATE altas_web SET web_at = (SELECT MAX(created_at) FROM altas_web_eventos e WHERE e.alta_id = altas_web.id AND e.tipo = 'web')
     WHERE web_at IS NULL AND servicio_id IS NOT NULL;
    UPDATE altas_web SET dns_web_at = (SELECT MAX(created_at) FROM altas_web_eventos e WHERE e.alta_id = altas_web.id AND e.tipo = 'dns_web' AND e.mensaje LIKE 'DNS de la web creado%')
     WHERE dns_web_at IS NULL AND web_at IS NOT NULL;
    UPDATE altas_web SET publicando_at = updated_at WHERE publicando_at IS NULL AND estado = 'publicando';
    -- La contraseña la crea el cliente (altaactivar.ts): el enlace que la llevaba dentro ya no se guarda. Solo puede
    -- crearla en los buzones con la marca «nuevo». No la reciben las altas cerradas (al cerrarse perdían cuáles ya
    -- utilizaba) ni los que tenían aquel enlace, que pudo utilizar: se cambiaría la contraseña de un buzón en uso.
    -- «yaExistia» se conserva: es lo que mira la versión anterior, si hay que volver a ella.
    UPDATE altas_web SET buzones_creados = (
        SELECT json_group_array(json(CASE WHEN json_type(value, '$.nuevo') IS NOT NULL THEN value
          WHEN altas_web.estado NOT IN ('hecho', 'cancelada') AND json_extract(value, '$.yaExistia') IS NULL AND json_extract(value, '$.enlace_enc') IS NULL
            THEN json_set(json_remove(value, '$.enlace_enc'), '$.nuevo', json('true'))
          ELSE json_set(json_remove(value, '$.enlace_enc'), '$.nuevo', json('false'), '$.yaExistia', json('true')) END))
          FROM json_each(altas_web.buzones_creados))
     WHERE EXISTS (SELECT 1 FROM json_each(altas_web.buzones_creados) WHERE json_type(value, '$.nuevo') IS NULL);
  `);
}


// --- Captación: oportunidades, bajas y claves de la herramienta (`skc_`) ---

/**
 * La herramienta de prospección de Nubimio guardaba sus oportunidades y las
 * bajas en un fichero suelto, sin copia. Viven aquí, en `skyway.db`, y entran
 * en las copias del servidor.
 *
 * - `captacion_oportunidades`: una por negocio, con `slug` único. `datos` es
 *   la ficha completa tal como la lleva la herramienta (JSON); las columnas
 *   sueltas son lo que se busca o se protege (`no_contactar`).
 * - `captacion_bajas`: quien pidió que no se le escriba. Solo la huella
 *   (HMAC-SHA-256 con un secreto del servidor) del valor normalizado (un correo o un dominio): sirve para
 *   bloquear envíos y no para saber a quién (condición de Ciberseguridad).
 *   Nunca se borra ni se exporta por la clave de la herramienta.
 * - `captacion_keys`: claves `skc_`, solo su hash, con caducidad obligatoria.
 * - `captacion_respuestas`: qué correos de los buzones de captación y soporte
 *   se han visto y si están atendidos. Nunca su texto ni su remitente: eso se
 *   lee del buzón cada vez (`captacionrespuestas.ts`).
 * - `captacion_envio`: lo que llega al buzón que envía las propuestas, sobre todo
 *   correos devueltos. Tampoco guarda texto ni direcciones (`captacionrebotes.ts`).
 * - `envio_comercial_paradas` y `envio_comercial_permisos`: el freno del envío a
 *   negocios (`enviocomercial.ts`): por qué se detuvo y quién lo reanudó, y a qué
 *   negocio se ha dado permiso para escribir, desde qué servidor y cuándo.
 * - `lista_robinson`: cada consulta a la Lista Robinson (`listarobinson.ts`), con la
 *   huella de la dirección, el resultado y el comprobante cifrado. Nunca la dirección.
 */
function ensureCaptacionSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS captacion_oportunidades (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      id_fuente TEXT UNIQUE,
      nombre TEXT NOT NULL,
      estado TEXT NOT NULL,
      no_contactar INTEGER NOT NULL DEFAULT 0,
      datos TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_captacion_op_estado ON captacion_oportunidades(estado, updated_at);
    CREATE TABLE IF NOT EXISTS captacion_bajas (
      id TEXT PRIMARY KEY,
      tipo TEXT NOT NULL CHECK (tipo IN ('correo', 'dominio')),
      huella TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (tipo, huella)
    );
    CREATE TABLE IF NOT EXISTS captacion_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT,
      expires_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS captacion_respuestas (
      id TEXT PRIMARY KEY,
      uso TEXT NOT NULL CHECK (uso IN ('captacion', 'soporte', 'clientes')),
      jmap_id TEXT NOT NULL,
      slug TEXT,
      tipo TEXT NOT NULL CHECK (tipo IN ('respuesta', 'baja', 'automatica', 'sin_identificar', 'soporte')),
      recibida_at INTEGER NOT NULL,
      atendida_at INTEGER,
      created_at INTEGER NOT NULL,
      UNIQUE (uso, jmap_id)
    );
    CREATE TABLE IF NOT EXISTS captacion_envio (
      id TEXT PRIMARY KEY,
      jmap_id TEXT NOT NULL UNIQUE,
      tipo TEXT NOT NULL,
      slug TEXT,
      recibida_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_captacion_envio_recibida ON captacion_envio(recibida_at);
    CREATE TABLE IF NOT EXISTS envio_comercial_paradas (
      id TEXT PRIMARY KEY,
      causa TEXT NOT NULL,
      clave TEXT NOT NULL UNIQUE,
      detalle TEXT,
      conforme TEXT,
      desde INTEGER NOT NULL,
      hasta INTEGER,
      por TEXT NOT NULL,
      levantada_at INTEGER,
      levantada_por TEXT,
      nota TEXT
    );
    CREATE TABLE IF NOT EXISTS envio_comercial_permisos (
      slug TEXT PRIMARY KEY,
      servidor TEXT NOT NULL,
      proveedor TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_envio_comercial_permisos_at ON envio_comercial_permisos(at);
    CREATE TABLE IF NOT EXISTS lista_robinson (
      id TEXT PRIMARY KEY,
      huella TEXT NOT NULL,
      inscrito INTEGER NOT NULL,
      comprobante TEXT NOT NULL,
      consultada_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lista_robinson_huella ON lista_robinson(huella, consultada_at);
    CREATE INDEX IF NOT EXISTS idx_lista_robinson_consultada ON lista_robinson(consultada_at);
    CREATE INDEX IF NOT EXISTS idx_captacion_resp_recibida ON captacion_respuestas(recibida_at);
    CREATE INDEX IF NOT EXISTS idx_quotes_propuesta ON quotes(propuesta_slug) WHERE propuesta_slug IS NOT NULL;
  `);
  // Cuándo se dio permiso para escribir a esa dirección: solo entonces se conserva la consulta (`plazos.ts`).
  ensureColumn('lista_robinson', 'usada_at', 'INTEGER');
  // El recorrido de cada oportunidad: el estado dice dónde está y estas fechas,
  // por dónde ha pasado (una «rechazada» también llegó a presentarse).
  ensureColumn('captacion_oportunidades', 'maqueta_at', 'INTEGER');
  if (ensureColumn('captacion_oportunidades', 'presentada_at', 'INTEGER')) {
    // Lo anterior no tenía fecha: vale la del último cambio.
    db.exec(`
      UPDATE captacion_oportunidades SET maqueta_at = updated_at WHERE estado IN ('maqueta', 'presentada', 'aceptada');
      UPDATE captacion_oportunidades SET presentada_at = updated_at WHERE estado IN ('presentada', 'aceptada');
    `);
  }
  ensureColumn('captacion_oportunidades', 'respondio_at', 'INTEGER');
  ensureColumn('captacion_oportunidades', 'cierre_auto_at', 'INTEGER');
  // Lectura con IA (`respuestasia.ts`): el resumen no lleva datos personales; el
  // borrador sí puede, va cifrado y se borra al atender la respuesta.
  ensureColumn('captacion_respuestas', 'categoria', 'TEXT');
  ensureColumn('captacion_respuestas', 'resumen', 'TEXT');
  ensureColumn('captacion_respuestas', 'borrador', 'TEXT');
  ensureColumn('captacion_respuestas', 'ia_estado', 'TEXT');
  ensureColumn('captacion_respuestas', 'ia_motivo', 'TEXT');
  ensureColumn('captacion_respuestas', 'ia_intentos', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('captacion_respuestas', 'enviada_at', 'INTEGER');
  // La solicitud a la que responde, por el código del asunto (`solicitudDelCorreo`).
  ensureColumn('captacion_respuestas', 'solicitud_id', 'TEXT');
  ensureColumn('captacion_respuestas', 'cuentas', 'TEXT');
  // La huella de quien escribe cuando una persona la saca de «Spam»: lo siguiente que envíe no se aparta.
  ensureColumn('captacion_respuestas', 'no_spam', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_captacion_resp_solicitud ON captacion_respuestas(solicitud_id) WHERE solicitud_id IS NOT NULL');
  // Cuándo salió el correo que avisa a la administración; vacío, falta por avisar.
  if (ensureColumn('captacion_respuestas', 'aviso_at', 'INTEGER')) db.exec('UPDATE captacion_respuestas SET aviso_at = created_at');
  admitirBuzonDeClientes(db);
  db.exec('CREATE INDEX IF NOT EXISTS idx_captacion_resp_aviso ON captacion_respuestas(recibida_at) WHERE aviso_at IS NULL');
  // Cada vez que un agente abre un mensaje (`correoagentes.ts`): solo cuándo, para el tope por hora y por día.
  db.exec('CREATE TABLE IF NOT EXISTS correo_aperturas (at INTEGER NOT NULL)');
  // Leer los buzones es un permiso aparte: ninguna clave anterior lo gana sola.
  ensureColumn('captacion_keys', 'lee_respuestas', 'INTEGER NOT NULL DEFAULT 0');
}

export interface CaptacionOportunidadRow {
  id: string;
  slug: string;
  id_fuente: string | null;
  nombre: string;
  estado: string;
  no_contactar: number;
  datos: string;
  created_at: number;
  updated_at: number;
  /** Primera vez que tuvo maqueta. */
  maqueta_at: number | null;
  /** Última vez que pasó a «presentada»: desde aquí cuentan los 30 días. */
  presentada_at: number | null;
  /** Primera respuesta del negocio. */
  respondio_at: number | null;
  /** Cuándo la cerró Skyway por falta de respuesta. */
  cierre_auto_at: number | null;
}

export interface CaptacionKeyRow {
  id: string;
  name: string;
  key_hash: string;
  prefix: string;
  created_at: number;
  created_by: string | null;
  expires_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  /** 1 = puede leer las respuestas de los buzones de captación y soporte. */
  lee_respuestas: number;
}

export function listCaptacionOportunidades(estado?: string): CaptacionOportunidadRow[] {
  return (
    estado
      ? stmt('SELECT * FROM captacion_oportunidades WHERE estado = ? ORDER BY created_at, slug').all(estado)
      : stmt('SELECT * FROM captacion_oportunidades ORDER BY created_at, slug').all()
  ) as CaptacionOportunidadRow[];
}

export function getCaptacionOportunidad(slug: string): CaptacionOportunidadRow | undefined {
  return stmt('SELECT * FROM captacion_oportunidades WHERE slug = ?').get(slug) as CaptacionOportunidadRow | undefined;
}

export function getCaptacionOportunidadPorFuente(idFuente: string): CaptacionOportunidadRow | undefined {
  return stmt('SELECT * FROM captacion_oportunidades WHERE id_fuente = ?').get(idFuente) as CaptacionOportunidadRow | undefined;
}

/** Crea o sustituye la ficha. `no_contactar` solo sube: quitarlo no es cosa de esta función. */
export function guardarCaptacionOportunidad(o: {
  slug: string;
  id_fuente: string | null;
  nombre: string;
  estado: string;
  datos: string;
  no_contactar?: boolean;
}): { row: CaptacionOportunidadRow; creada: boolean } {
  const ts = now();
  const actual = getCaptacionOportunidad(o.slug);
  if (actual) {
    stmt(
      `UPDATE captacion_oportunidades
          SET id_fuente = ?, nombre = ?, estado = ?, datos = ?, no_contactar = MAX(no_contactar, ?), updated_at = ?
        WHERE slug = ?`,
    ).run(o.id_fuente, o.nombre, o.estado, o.datos, o.no_contactar ? 1 : 0, ts, o.slug);
  } else {
    stmt(
      `INSERT INTO captacion_oportunidades (id, slug, id_fuente, nombre, estado, no_contactar, datos, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id('cop'), o.slug, o.id_fuente, o.nombre, o.estado, o.no_contactar ? 1 : 0, o.datos, ts, ts);
  }
  if (actual?.estado !== o.estado) sellarCaptacion(o.slug, o.estado, ts);
  return { row: getCaptacionOportunidad(o.slug)!, creada: !actual };
}

/** Anota por dónde pasa una oportunidad al cambiar de estado. */
function sellarCaptacion(slug: string, estado: string, ts: number): void {
  if (['maqueta', 'presentada', 'aceptada'].includes(estado)) {
    stmt('UPDATE captacion_oportunidades SET maqueta_at = COALESCE(maqueta_at, ?) WHERE slug = ?').run(ts, slug);
  }
  // Presentarla otra vez vuelve a empezar la cuenta de los 30 días.
  if (estado === 'presentada') stmt('UPDATE captacion_oportunidades SET presentada_at = ? WHERE slug = ?').run(ts, slug);
  if (estado === 'aceptada') stmt('UPDATE captacion_oportunidades SET presentada_at = COALESCE(presentada_at, ?) WHERE slug = ?').run(ts, slug);
}

/** Cambia solo el estado (la ficha no se toca) si sigue en `desde` y no pidió la baja. */
export function cambiarEstadoCaptacion(slug: string, desde: string, estado: string, cierreAuto = false): boolean {
  const ts = now();
  const hecho =
    stmt(
      `UPDATE captacion_oportunidades SET estado = ?, updated_at = ?, cierre_auto_at = CASE WHEN ? = 1 THEN ? ELSE cierre_auto_at END
        WHERE slug = ? AND estado = ? AND no_contactar = 0`,
    ).run(estado, ts, cierreAuto ? 1 : 0, ts, slug, desde).changes > 0;
  if (hecho) sellarCaptacion(slug, estado, ts);
  return hecho;
}

/** Anota la primera respuesta del negocio; true si no constaba ninguna. */
export function marcarCaptacionRespondio(slug: string, at: number): boolean {
  return (
    stmt('UPDATE captacion_oportunidades SET respondio_at = ?, updated_at = ? WHERE slug = ? AND respondio_at IS NULL').run(at, now(), slug)
      .changes > 0
  );
}

/** Baja de una oportunidad: no se le contacta más y queda descartada. Definitiva. */
export function marcarCaptacionNoContactar(slug: string): boolean {
  return (
    stmt("UPDATE captacion_oportunidades SET no_contactar = 1, estado = 'descartada', updated_at = ? WHERE slug = ?").run(now(), slug)
      .changes > 0
  );
}

/** Registra la huella de una baja; devuelve true si es nueva. */
export function insertCaptacionBaja(tipo: 'correo' | 'dominio', huella: string): boolean {
  return (
    stmt('INSERT OR IGNORE INTO captacion_bajas (id, tipo, huella, created_at) VALUES (?, ?, ?, ?)').run(id('cbj'), tipo, huella, now())
      .changes > 0
  );
}

export function existeCaptacionBaja(tipo: 'correo' | 'dominio', huella: string): boolean {
  return stmt('SELECT 1 FROM captacion_bajas WHERE tipo = ? AND huella = ?').get(tipo, huella) !== undefined;
}

export function countCaptacionBajas(): number {
  return (stmt('SELECT COUNT(*) AS n FROM captacion_bajas').get() as { n: number }).n;
}

export function insertCaptacionKey(k: {
  name: string;
  key_hash: string;
  prefix: string;
  created_by: string | null;
  expires_at: number;
  lee_respuestas?: number;
}): CaptacionKeyRow {
  const row: CaptacionKeyRow = { id: id('ckey'), created_at: now(), last_used_at: null, revoked_at: null, lee_respuestas: 0, ...k };
  stmt(
    `INSERT INTO captacion_keys (id, name, key_hash, prefix, created_at, created_by, expires_at, last_used_at, revoked_at, lee_respuestas)
     VALUES (@id, @name, @key_hash, @prefix, @created_at, @created_by, @expires_at, NULL, NULL, @lee_respuestas)`,
  ).run(row);
  return row;
}

export function listCaptacionKeys(): CaptacionKeyRow[] {
  return stmt('SELECT * FROM captacion_keys ORDER BY created_at DESC').all() as CaptacionKeyRow[];
}

export function getCaptacionKey(keyId: string): CaptacionKeyRow | undefined {
  return stmt('SELECT * FROM captacion_keys WHERE id = ?').get(keyId) as CaptacionKeyRow | undefined;
}

/** Viva: sin revocar y sin caducar. */
export function getActiveCaptacionKeyByHash(keyHash: string): CaptacionKeyRow | undefined {
  return stmt('SELECT * FROM captacion_keys WHERE key_hash = ? AND revoked_at IS NULL AND expires_at > ?').get(keyHash, now()) as
    | CaptacionKeyRow
    | undefined;
}

export function touchCaptacionKey(keyId: string): void {
  stmt('UPDATE captacion_keys SET last_used_at = ? WHERE id = ?').run(now(), keyId);
}

export function revokeCaptacionKey(keyId: string): boolean {
  return stmt('UPDATE captacion_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now(), keyId).changes > 0;
}
// --- fin de Captación ---

// ---------- Renovaciones anuales y vencimiento por impago ----------

/**
 * Esquema de las renovaciones anuales (`renovaciones.ts`) y del corte de la
 * web y el correo por impago (`corteimpago.ts`).
 *
 * - `recordatorios_renovacion`: UNA fila por cuenta, fecha de renovación y
 *   aviso (30 o 7 días antes). La clave única reserva la tarea; una marca
 *   de inicio y el registro de aceptación permiten recuperarla sin repetir
 *   un envío cuyo resultado no se pueda confirmar.
 * - `cortes_impago`: lo que el impago o el fin del contrato tienen pendiente en
 *   una cuenta fuera de la base de datos (parar la web, suspender el correo o deshacerlo).
 *   Docker y Mailway pueden no estar: el trabajo se guarda y se reintenta en el
 *   ciclo siguiente.
 * - `cortes_impago_servicios`: los servicios que paró el impago. Al pagar solo
 *   se arrancan estos: uno que el operador había parado a mano no se toca.
 * - `registros_dominio.expira_at` / `renovacion_auto`: caducidad del dominio y
 *   si su renovación automática en el registrador está apagada (solo se renueva
 *   tras cobrar).
 * - `renovaciones_dominio`: UNA fila por dominio y caducidad. Se escribe antes
 *   de pedir la renovación: la clave única impide pagar dos veces el mismo año.
 *   Lleva también cuándo salió cada aviso de ese periodo.
 */
function ensureRenovacionesSchema(): void {
  ensureColumn('registros_dominio', 'expira_at', 'INTEGER');
  // Identidad exacta de la cuota para dominios nuevos; no inferir ni migrar las asociaciones históricas.
  ensureColumn('registros_dominio', 'cuota_id', 'TEXT');
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_registros_dominio_cuota ON registros_dominio(cuota_id) WHERE cuota_id IS NOT NULL;
    CREATE TABLE IF NOT EXISTS origen_cuotas_dominio (
      subscription_id TEXT PRIMARY KEY REFERENCES workspace_subscriptions(id) ON DELETE CASCADE,
      quote_id TEXT NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
      linea_id TEXT NOT NULL,
      UNIQUE(quote_id, linea_id)
    );
  `);
  ensureColumn('registros_dominio', 'renovacion_auto', 'TEXT');
  // Servidores de nombres comprobados en Dondominio (null: falta comprobarlo) y correcciones hechas.
  ensureColumn('registros_dominio', 'ns_comprobado_at', 'INTEGER');
  ensureColumn('registros_dominio', 'ns_correcciones', 'INTEGER NOT NULL DEFAULT 0');
  // Titular de una cuenta ya suprimida, para avisarle antes de caducar (`titulardominio.ts`).
  ensureColumn('registros_dominio', 'titular_nombre', 'TEXT');
  ensureColumn('registros_dominio', 'titular_correo', 'TEXT');
  // Desde cuándo dice el registrador que el dominio no está en la cuenta y cuándo se dio por trasladado.
  ensureColumn('registros_dominio', 'fuera_desde', 'INTEGER');
  ensureColumn('registros_dominio', 'trasladado_at', 'INTEGER');
  // La cuota que terminó al irse el dominio: si resulta que no se había ido, vuelve a estar activa.
  ensureColumn('registros_dominio', 'cuota_terminada', 'TEXT');
  // DNSSEC (`dnssec.ts`): si el cliente lo quiere (activado mientras no diga lo contrario), cómo está, cuándo se miró, desde cuándo está activo y desde cuándo se está activando.
  ensureColumn('registros_dominio', 'dnssec_quiere', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('registros_dominio', 'dnssec_estado', 'TEXT');
  ensureColumn('registros_dominio', 'dnssec_at', 'INTEGER');
  ensureColumn('registros_dominio', 'dnssec_activo_at', 'INTEGER');
  ensureColumn('registros_dominio', 'dnssec_activando_at', 'INTEGER');
  // Confirmación del correo del titular (`verificaciontitular.ts`): cómo está, cuándo se miró, avisos al cliente y último aviso a la administración.
  ensureColumn('registros_dominio', 'verif_estado', 'TEXT');
  ensureColumn('registros_dominio', 'verif_at', 'INTEGER');
  ensureColumn('registros_dominio', 'verif_avisos', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('registros_dominio', 'verif_aviso_at', 'INTEGER');
  ensureColumn('registros_dominio', 'verif_admin_at', 'INTEGER');
  // Los mensajes que se piden al registrador se cuentan aparte: salen aunque el aviso al cliente falle.
  ensureColumn('registros_dominio', 'verif_reenvios', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('registros_dominio', 'verif_reenvio_at', 'INTEGER');
  db.exec(`
    CREATE TABLE IF NOT EXISTS recordatorios_renovacion (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      vence_at INTEGER NOT NULL,
      dias INTEGER NOT NULL,
      estado TEXT NOT NULL DEFAULT 'enviando' CHECK (estado IN ('enviando', 'enviado', 'fallido')),
      intentos INTEGER NOT NULL DEFAULT 0,
      ultimo_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (workspace_id, vence_at, dias)
    );
    -- Avisos de impago enviados al cliente, uno por etapa y factura más antigua.
    -- Sin uno con "enviado_en" y con "limite_en" cumplido no se corta nada.
    CREATE TABLE IF NOT EXISTS avisos_impago (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      etapa INTEGER NOT NULL,
      invoice_id TEXT NOT NULL,
      intento_en INTEGER NOT NULL,
      enviado_en INTEGER,
      limite_en INTEGER,
      PRIMARY KEY (workspace_id, etapa, invoice_id)
    );
    -- Segundo aviso, 7 días antes de suspender. Aparte de "avisos_impago" porque
    -- no autoriza el corte: solo recuerda la fecha que ya dio el primero.
    CREATE TABLE IF NOT EXISTS recordatorios_impago (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      invoice_id TEXT NOT NULL,
      intento_en INTEGER NOT NULL,
      enviado_en INTEGER,
      PRIMARY KEY (workspace_id, invoice_id)
    );
    CREATE TABLE IF NOT EXISTS cortes_impago (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      objetivo TEXT NOT NULL CHECK (objetivo IN ('suspendido', 'activo')),
      web_hecho INTEGER NOT NULL DEFAULT 0,
      correo_hecho INTEGER NOT NULL DEFAULT 0,
      correo_clientes TEXT NOT NULL DEFAULT '[]',
      intentos INTEGER NOT NULL DEFAULT 0,
      ultimo_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cortes_impago_servicios (
      service_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      parado INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cortes_impago_servicios_ws ON cortes_impago_servicios(workspace_id);
    CREATE TABLE IF NOT EXISTS renovaciones_dominio (
      id TEXT PRIMARY KEY,
      dominio TEXT NOT NULL,
      workspace_id TEXT,
      expira_at INTEGER NOT NULL,
      estado TEXT NOT NULL CHECK (estado IN ('sin_cobrar', 'en_curso', 'hecha', 'fallida', 'automatica', 'caducado')),
      factura_id TEXT,
      nueva_expira_at INTEGER,
      ultimo_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (dominio, expira_at)
    );
  `);
  // Por qué está cortada: el impago (se deshace al pagar) o el fin del contrato (al deshacerlo o si el cliente vuelve).
  ensureColumn('cortes_impago', 'motivo', "TEXT NOT NULL DEFAULT 'impago'");
  // Contrato terminado: desde cuándo sus buzones rechazan el correo que llega (NULL, lo reciben) y si Mailway ya lo tiene así.
  ensureColumn('cortes_impago', 'recepcion_at', 'INTEGER');
  ensureColumn('cortes_impago', 'recepcion_hecho', 'INTEGER NOT NULL DEFAULT 1');
  // Desde cuándo todos sus dominios reciben el correo en otro proveedor (NULL, alguno sigue aquí).
  ensureColumn('cortes_impago', 'correo_fuera_at', 'INTEGER');
  // Reactivada tras el pago: desde cuándo se debe al cliente el correo que se lo dice (NULL, ninguno; al volver todo se pone esa hora) y su último intento.
  ensureColumn('cortes_impago', 'vuelta_at', 'INTEGER');
  ensureColumn('cortes_impago', 'vuelta_intento_at', 'INTEGER');
  // Los registros anteriores no distinguen reserva de intento: -1 significa
  // incierto histórico; las reservas nuevas insertan NULL antes del transporte.
  ensureColumn('recordatorios_renovacion', 'envio_iniciado_at', 'INTEGER DEFAULT -1');
  // El correo de `mail_log` con el que salió el aviso: si vuelve sin entregar, el corte espera (avisosimpago.ts).
  ensureColumn('avisos_impago', 'correo_id', 'TEXT');
  // La única dirección del cliente es un buzón de su cuenta, y está cerrado: el aviso no se puede enviar.
  ensureColumn('avisos_impago', 'buzon_cerrado', 'INTEGER NOT NULL DEFAULT 0');
  // Avisos de cada periodo: cuándo salió cada uno y el último intento, para
  // repetir solo el que no llegó a salir.
  for (const c of ['primer_aviso_at', 'cliente_avisado_at', 'aviso_admin_at', 'ultimo_aviso_at', 'aviso_tarde_at', 'aviso_intento_at', 'caducado_avisado_at', 'caducado_admin_at']) {
    ensureColumn('renovaciones_dominio', c, 'INTEGER');
  }
}


// --- Cuadre de los cobros de Stripe (encargo de Finanzas n.º 3) ---

/**
 * `stripe_cobros`: una fila por cobro de Stripe imputado a una factura. Lo que
 * Stripe se queda (`fee_cents`), lo que llega (`net_cents`) y en qué ingreso
 * al banco (`payout_id`, `payout_arrival_at`). Se rellena en dos tiempos: al
 * cobrar se apunta la sesión; la comisión y el neto se piden después a Stripe
 * (la balance transaction), y el ingreso llega con el evento `payout.paid`.
 * Importes en la unidad mínima de la moneda, como Stripe.
 */
function ensureStripeCuadreSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stripe_cobros (
      id TEXT PRIMARY KEY,
      invoice_id TEXT NOT NULL,
      workspace_id TEXT,
      session_id TEXT NOT NULL UNIQUE,
      payment_intent_id TEXT,
      charge_id TEXT UNIQUE,
      balance_transaction_id TEXT,
      currency TEXT,
      amount_cents INTEGER,
      fee_cents INTEGER,
      net_cents INTEGER,
      available_at INTEGER,
      payout_id TEXT,
      payout_arrival_at INTEGER,
      payout_status TEXT,
      intentos INTEGER NOT NULL DEFAULT 0,
      ultimo_error TEXT,
      paid_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_stripe_cobros_paid ON stripe_cobros(paid_at);
    CREATE INDEX IF NOT EXISTS idx_stripe_cobros_payout ON stripe_cobros(payout_id);
  `);
  // El dinero ha vuelto al cliente, o su banco lo reclama, y la factura sigue como pagada: lo dicen los avisos de Stripe.
  ensureColumn('stripe_cobros', 'retirado', "TEXT CHECK (retirado IN ('devolucion', 'reclamacion', 'perdida'))");
}

export interface StripeCobroRow {
  id: string;
  invoice_id: string;
  workspace_id: string | null;
  session_id: string;
  payment_intent_id: string | null;
  charge_id: string | null;
  balance_transaction_id: string | null;
  currency: string | null;
  amount_cents: number | null;
  fee_cents: number | null;
  net_cents: number | null;
  available_at: number | null;
  payout_id: string | null;
  payout_arrival_at: number | null;
  payout_status: string | null;
  /** `reclamacion`: abierta y sin resolver. Ganada, vuelve a null. */
  retirado: 'devolucion' | 'reclamacion' | 'perdida' | null;
  intentos: number;
  ultimo_error: string | null;
  paid_at: number;
  created_at: number;
  updated_at: number;
}

/** Apunta un cobro (idempotente por sesión). Devuelve la fila. */
export function apuntarStripeCobro(c: { invoice_id: string; workspace_id: string | null; session_id: string; paid_at: number }): StripeCobroRow {
  const ts = now();
  stmt(
    `INSERT OR IGNORE INTO stripe_cobros (id, invoice_id, workspace_id, session_id, payment_intent_id, paid_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    // Un cobro con la tarjeta guardada no tiene sesión: su id es ya el del pago, y así una devolución temprana encuentra la factura.
  ).run(id('scb'), c.invoice_id, c.workspace_id, c.session_id, c.session_id.startsWith('pi_') ? c.session_id : null, c.paid_at, ts, ts);
  return stmt('SELECT * FROM stripe_cobros WHERE session_id = ?').get(c.session_id) as StripeCobroRow;
}

/** Cobros sin comisión todavía, los más antiguos primero, con menos de `maxIntentos`. */
export function stripeCobrosSinCuadre(limite: number, maxIntentos: number): StripeCobroRow[] {
  return stmt('SELECT * FROM stripe_cobros WHERE fee_cents IS NULL AND intentos < ? ORDER BY created_at LIMIT ?').all(maxIntentos, limite) as StripeCobroRow[];
}

export function actualizarStripeCobro(cobroId: string, campos: Partial<Omit<StripeCobroRow, 'id' | 'created_at'>>): void {
  const claves = Object.keys(campos);
  if (claves.length === 0) return;
  const set = claves.map((k) => `${k} = @${k}`).join(', ');
  stmt(`UPDATE stripe_cobros SET ${set}, updated_at = @__ts WHERE id = @__id`).run({ ...campos, __ts: now(), __id: cobroId });
}

/** Marca con su ingreso al banco los cobros de estos cargos; devuelve cuántos. */
export function asignarPayoutStripeCobros(chargeIds: string[], payout: { id: string; arrival_at: number | null; status: string }): number {
  let n = 0;
  for (const charge of chargeIds) {
    n += stmt('UPDATE stripe_cobros SET payout_id = ?, payout_arrival_at = ?, payout_status = ?, updated_at = ? WHERE charge_id = ?').run(
      payout.id,
      payout.arrival_at,
      payout.status,
      now(),
      charge,
    ).changes;
  }
  return n;
}

export function listStripeCobros(desde: number, hasta: number): StripeCobroRow[] {
  return stmt('SELECT * FROM stripe_cobros WHERE paid_at >= ? AND paid_at < ? ORDER BY paid_at, id').all(desde, hasta) as StripeCobroRow[];
}
// --- fin del cuadre de Stripe ---


// --- WhatsApp de Nubimio (contrato v1, 21-12-2026) ---

/** Alfabeto del código de cliente: sin 0/O, 1/I ni letras que se confunden al dictarlo. */
export const ALFABETO_CODIGO_CLIENTE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const CODIGO_CLIENTE_RE = /^NB-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;

function codigoClienteAleatorio(): string {
  let out = 'NB-';
  for (let i = 0; i < 4; i++) out += ALFABETO_CODIGO_CLIENTE[crypto.randomInt(ALFABETO_CODIGO_CLIENTE.length)];
  return out;
}

/**
 * Da a la cuenta su código de cliente si aún no lo tiene y lo devuelve. Único
 * por el índice: si el sorteo choca (32^4 ≈ un millón de códigos), se repite.
 */
export function asignarCodigoCliente(workspaceId: string): string {
  const actual = stmt('SELECT client_code FROM workspaces WHERE id = ?').get(workspaceId) as { client_code: string | null } | undefined;
  if (actual?.client_code) return actual.client_code;
  for (let intento = 0; intento < 50; intento++) {
    const codigo = codigoClienteAleatorio();
    try {
      const n = stmt('UPDATE workspaces SET client_code = ? WHERE id = ? AND client_code IS NULL').run(codigo, workspaceId).changes;
      if (n === 1) return codigo;
      const otra = stmt('SELECT client_code FROM workspaces WHERE id = ?').get(workspaceId) as { client_code: string | null } | undefined;
      if (otra?.client_code) return otra.client_code;
    } catch {
      /* el código ya era de otra cuenta: se sortea otro */
    }
  }
  throw new Error('No se ha podido asignar un código de cliente.');
}

export function getWorkspaceByClientCode(codigo: string): WorkspaceRow | undefined {
  return stmt('SELECT * FROM workspaces WHERE client_code = ?').get(codigo) as WorkspaceRow | undefined;
}

/**
 * Esquema del WhatsApp de Nubimio (`whatsapp.ts`). Skyway es el registro: el
 * bot no tiene base de datos propia.
 *
 * - `workspaces.client_code`: `NB-XXXX`, único; se da a todas las cuentas que
 *   existan (idempotente) y a cada una nueva al crearla.
 * - `whatsapp_numbers`: números verificados. Un número habla por UNA cuenta
 *   (`wa_id` único): la cuenta de cada petición del bot sale de aquí.
 * - `whatsapp_verifications`: código de 6 cifras enviado al correo (solo su hash).
 * - `whatsapp_intentos` y `whatsapp_bloqueos`: topes por número, cuenta y global.
 * - `whatsapp_conversations` / `whatsapp_messages`: la bandeja (se purgan a los 12 meses;
 *   la de quien nunca ha sido cliente ni es un negocio con propuesta, a los 30 días).
 * - `whatsapp_tramos`: qué parte de una conversación es de una cuenta que ya no tiene
 *   ese número, para entregársela o suprimirla (`whatsapptramos.ts`).
 * - `whatsapp_acciones`: lo que el bot propone y la persona confirma con un botón.
 * - `whatsapp_salida`: cola de mensajes que Skyway quiere enviar; el bot la vacía.
 * - `whatsapp_avisos`: qué aviso a Eduardo ya se dio (uno hasta que cambie algo).
 * - `whatsapp_keys`: claves `skw_` del bot, solo su hash.
 * - `whatsapp_pruebas`: `wamid` de las pruebas firmadas de Meta ya usadas, por
 *   ámbito (`whatsappprueba.ts`): cada una vale una vez. Se purgan a los 20 min.
 * - `whatsapp_ia_usos`: respuestas con IA por día de Madrid y número (topes).
 * - `whatsapp_usuarios`: qué teléfono es de cada identificador de usuario de Meta. Donde no se
 *   conoce, el `wa_id` de las demás tablas es ese identificador (`whatsappidentidad.ts`).
 */
let codigoClienteListo = false;

function ensureWhatsappSchema(): void {
  ensureColumn('workspaces', 'client_code', 'TEXT');
  codigoClienteListo = true;
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_workspaces_client_code ON workspaces(client_code) WHERE client_code IS NOT NULL;
    CREATE TABLE IF NOT EXISTS whatsapp_numbers (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      wa_id TEXT NOT NULL UNIQUE,
      method TEXT NOT NULL CHECK (method IN ('telefono', 'correo')),
      verified_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_whatsapp_numbers_ws ON whatsapp_numbers(workspace_id);
    CREATE TABLE IF NOT EXISTS whatsapp_verifications (
      id TEXT PRIMARY KEY,
      wa_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_whatsapp_verif_wa ON whatsapp_verifications(wa_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_whatsapp_verif_ws ON whatsapp_verifications(workspace_id, created_at);
    CREATE TABLE IF NOT EXISTS whatsapp_intentos (
      id TEXT PRIMARY KEY,
      clave TEXT NOT NULL,
      tipo TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_whatsapp_intentos ON whatsapp_intentos(tipo, clave, created_at);
    CREATE TABLE IF NOT EXISTS whatsapp_bloqueos (
      clave TEXT NOT NULL,
      tipo TEXT NOT NULL,
      hasta INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (tipo, clave)
    );
    CREATE TABLE IF NOT EXISTS whatsapp_conversations (
      id TEXT PRIMARY KEY,
      wa_id TEXT NOT NULL UNIQUE,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
      nombre_perfil TEXT,
      estado TEXT NOT NULL DEFAULT 'bot' CHECK (estado IN ('bot', 'persona', 'cerrada')),
      motivo TEXT,
      avisos_whatsapp INTEGER NOT NULL DEFAULT 0,
      last_inbound_at INTEGER,
      last_message_at INTEGER,
      derivada_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_whatsapp_conv_estado ON whatsapp_conversations(estado, last_message_at);
    CREATE TABLE IF NOT EXISTS whatsapp_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES whatsapp_conversations(id) ON DELETE CASCADE,
      wa_id TEXT NOT NULL,
      direccion TEXT NOT NULL CHECK (direccion IN ('in', 'out')),
      autor TEXT NOT NULL CHECK (autor IN ('cliente', 'bot', 'persona', 'sistema')),
      tipo TEXT NOT NULL,
      texto TEXT NOT NULL DEFAULT '',
      wamid TEXT UNIQUE,
      cita_wamid TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_whatsapp_msg_conv ON whatsapp_messages(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_whatsapp_msg_fecha ON whatsapp_messages(created_at);
    CREATE TABLE IF NOT EXISTS whatsapp_acciones (
      id TEXT PRIMARY KEY,
      tipo TEXT NOT NULL,
      params TEXT NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      wa_id TEXT NOT NULL,
      resumen TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      resultado TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_whatsapp_acciones_fecha ON whatsapp_acciones(created_at);
    CREATE TABLE IF NOT EXISTS whatsapp_salida (
      id TEXT PRIMARY KEY,
      wa_id TEXT NOT NULL,
      texto TEXT NOT NULL,
      botones TEXT,
      tipo TEXT NOT NULL,
      conversation_id TEXT,
      dedupe_key TEXT UNIQUE,
      no_antes_de INTEGER NOT NULL,
      estado TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado IN ('pendiente', 'enviando', 'enviado', 'fallido')),
      enviando_hasta INTEGER,
      intentos INTEGER NOT NULL DEFAULT 0,
      wamid TEXT,
      error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_whatsapp_salida_estado ON whatsapp_salida(estado, no_antes_de);
    CREATE INDEX IF NOT EXISTS idx_whatsapp_salida_wamid ON whatsapp_salida(wamid);
    CREATE TABLE IF NOT EXISTS whatsapp_avisos (
      clave TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS whatsapp_pruebas (
      wamid TEXT NOT NULL,
      ambito TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (wamid, ambito)
    );
    CREATE INDEX IF NOT EXISTS idx_whatsapp_pruebas_fecha ON whatsapp_pruebas(created_at);
    CREATE TABLE IF NOT EXISTS whatsapp_ia_usos (
      dia TEXT NOT NULL,
      wa_id TEXT NOT NULL,
      n INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (dia, wa_id)
    );
    -- Quién es cada identificador de usuario de WhatsApp (whatsappidentidad.ts). Sin wa_id: no se conoce su teléfono.
    CREATE TABLE IF NOT EXISTS whatsapp_usuarios (
      user_id TEXT PRIMARY KEY,
      wa_id TEXT UNIQUE,
      username TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS whatsapp_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      prefix TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      created_by TEXT,
      expires_at INTEGER NOT NULL,
      last_used_at INTEGER,
      revoked_at INTEGER
    );
  `);
  // Reserva individual de la salida y vínculo de número al reservar. Sin
  // reescribir filas ni ampliar el CHECK histórico de estado de la cola.
  ensureColumn('whatsapp_salida', 'envio_id', 'TEXT');
  ensureColumn('whatsapp_salida', 'numero_id_envio', 'TEXT');
  // La nota que WhatsApp enseña en letra pequeña, debajo del mensaje.
  ensureColumn('whatsapp_salida', 'pie', 'TEXT');
  // El mensaje de la administración que la originó: recibe un ✅ cuando sale.
  ensureColumn('whatsapp_salida', 'acuse_wamid', 'TEXT');
  // Conversación sin cuenta que lleva siempre una persona (1), o que ha vuelto al bot (0); null, sin decidir.
  ensureColumn('whatsapp_conversations', 'persona_fija', 'INTEGER');
  // El negocio de captación que escribe, si se reconoce su teléfono.
  ensureColumn('whatsapp_conversations', 'negocio_slug', 'TEXT');
  // Lo que ha pedido el cliente y no puede depender de cuántos mensajes lleguen después.
  ensureColumn('whatsapp_conversations', 'baja_at', 'INTEGER');
  ensureColumn('whatsapp_conversations', 'prioritaria_at', 'INTEGER');
  // Desde cuándo se puede leer la conversación sin cuenta: lo anterior nombra a la cuenta que tuvo el número.
  ensureColumn('whatsapp_conversations', 'historial_desde', 'INTEGER');
  // Volvió al asistente sin que nadie respondiera (1): sigue pendiente para una persona.
  ensureColumn('whatsapp_conversations', 'sin_atender', 'INTEGER');
  // Los botones, la lista o las tarjetas del mensaje, en JSON (`whatsappforma.ts`); null, solo texto.
  ensureColumn('whatsapp_messages', 'forma', 'TEXT');
  crearTramosWhatsapp();
  // Todas las cuentas que ya existían reciben su código (idempotente: solo las que no lo tienen).
  const sinCodigo = stmt('SELECT id FROM workspaces WHERE client_code IS NULL').all() as { id: string }[];
  for (const w of sinCodigo) asignarCodigoCliente(w.id);
}

/**
 * Lo que la bandeja añade a cada conversación (`whatsappbandeja.ts`). Las notas
 * llevan la cuenta que tenía el número; lo demás se vacía cuando la deja.
 */
function ensureWhatsappBandejaSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS whatsapp_bandeja (
      conversation_id TEXT PRIMARY KEY REFERENCES whatsapp_conversations(id) ON DELETE CASCADE,
      leida_at INTEGER NOT NULL DEFAULT 0,
      atendida_at INTEGER NOT NULL DEFAULT 0,
      mantener_abierta INTEGER NOT NULL DEFAULT 0,
      recordatorio_at INTEGER,
      cerrada_at INTEGER,
      cerrada_por TEXT CHECK (cerrada_por IN ('persona', 'automatico')),
      etiquetas TEXT NOT NULL DEFAULT '[]',
      tema TEXT,
      resumen TEXT,
      resumen_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS whatsapp_notas (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES whatsapp_conversations(id) ON DELETE CASCADE,
      workspace_id TEXT,
      texto TEXT NOT NULL,
      autor TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    -- Lo que envía el cliente (whatsapparchivos.ts). El contenido va cifrado en DATA_DIR/whatsapp.
    CREATE TABLE IF NOT EXISTS whatsapp_archivos (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL UNIQUE REFERENCES whatsapp_messages(id) ON DELETE CASCADE,
      conversation_id TEXT NOT NULL REFERENCES whatsapp_conversations(id) ON DELETE CASCADE,
      wa_id TEXT NOT NULL,
      clase TEXT NOT NULL CHECK (clase IN ('imagen', 'sticker', 'audio', 'video', 'documento')),
      media_id TEXT NOT NULL,
      nombre TEXT,
      estado TEXT NOT NULL CHECK (estado IN ('pendiente', 'guardado', 'solo_nombre', 'no_disponible', 'eliminado')),
      motivo TEXT,
      tipo TEXT,
      bytes INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT,
      intentos INTEGER NOT NULL DEFAULT 0,
      siguiente_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_whatsapp_archivos_conv ON whatsapp_archivos(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_whatsapp_archivos_numero ON whatsapp_archivos(wa_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_whatsapp_archivos_estado ON whatsapp_archivos(estado, siguiente_at);
    CREATE INDEX IF NOT EXISTS idx_whatsapp_notas_conv ON whatsapp_notas(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_whatsapp_salida_conv ON whatsapp_salida(conversation_id, created_at);
  `);
}

/**
 * Los tramos de una conversación que fueron de una cuenta que ya no tiene el
 * número (`whatsapptramos.ts`). Al crear la tabla se apuntan los de quien dejó una
 * antes: la cuenta sale de su última acción o de su último código utilizado.
 */
function crearTramosWhatsapp(): void {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'whatsapp_tramos'").get()) return;
  db.exec(`
    CREATE TABLE whatsapp_tramos (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES whatsapp_conversations(id) ON DELETE CASCADE,
      -- Sin clave ajena: la marca sigue aunque se elimine la cuenta, o lo suyo pasaría a la siguiente.
      workspace_id TEXT NOT NULL,
      desde INTEGER NOT NULL,
      hasta INTEGER NOT NULL
    );
    CREATE INDEX idx_whatsapp_tramos_conv ON whatsapp_tramos(conversation_id, hasta);
    CREATE INDEX idx_whatsapp_tramos_ws ON whatsapp_tramos(workspace_id);
    INSERT INTO whatsapp_tramos (id, conversation_id, workspace_id, desde, hasta)
    SELECT 'wtr_' || lower(hex(randomblob(8))), c.id, u.workspace_id, 0, COALESCE(c.historial_desde, MAX(u.at, COALESCE(c.last_message_at, 0)) + 1)
      FROM whatsapp_conversations c
      JOIN (
        SELECT wa_id, workspace_id, MAX(at) AS at FROM (
          SELECT wa_id, workspace_id, COALESCE(used_at, created_at) AS at FROM whatsapp_acciones
          UNION ALL SELECT wa_id, workspace_id, used_at FROM whatsapp_verifications WHERE used_at IS NOT NULL
        ) GROUP BY wa_id
      ) u ON u.wa_id = c.wa_id
     WHERE c.workspace_id IS NULL AND NOT EXISTS (SELECT 1 FROM whatsapp_numbers n WHERE n.wa_id = c.wa_id);
    UPDATE whatsapp_conversations
       SET historial_desde = (SELECT t.hasta FROM whatsapp_tramos t WHERE t.conversation_id = whatsapp_conversations.id)
     WHERE historial_desde IS NULL AND id IN (SELECT conversation_id FROM whatsapp_tramos);
  `);
}

export interface WhatsappKeyRow {
  id: string;
  name: string;
  key_hash: string;
  prefix: string;
  created_at: number;
  created_by: string | null;
  expires_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}
// --- fin de WhatsApp ---
// ---------- Documentos legales aceptados al contratar (RGPD art. 28.9) ----------
// Sin clave foránea a `workspaces`: la prueba de la aceptación se conserva
// aunque la cuenta se borre. Una fila por cuenta, documento y versión. La
// lógica, en `legal.ts`.
function ensureAceptacionesLegalesSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS aceptaciones_legales (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      documento TEXT NOT NULL,
      version TEXT NOT NULL,
      url TEXT NOT NULL,
      at INTEGER NOT NULL,
      ip TEXT NOT NULL DEFAULT '',
      ua TEXT NOT NULL DEFAULT '',
      via TEXT NOT NULL,
      nombre TEXT NOT NULL DEFAULT '',
      user_id TEXT,
      quote_id TEXT,
      UNIQUE (workspace_id, documento, version)
    );
    CREATE INDEX IF NOT EXISTS idx_aceptaciones_legales_doc ON aceptaciones_legales(documento, workspace_id);
    -- El texto que enseñaba la web en cada versión (legalweb.ts). Las
    -- aceptaciones apuntan a él con su huella. No se edita.
    CREATE TABLE IF NOT EXISTS textos_legales (
      documento TEXT NOT NULL,
      version TEXT NOT NULL,
      huella TEXT NOT NULL,
      texto TEXT NOT NULL,
      url TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (documento, version, huella)
    );
    -- Fin del contrato de una cuenta (RGPD 3, plazos.ts): desde aquí cuentan
    -- los 5 años de conservación de sus aceptaciones. Sin clave foránea: la
    -- cuenta ya no existe cuando se anota.
    CREATE TABLE IF NOT EXISTS contratos_fin (
      workspace_id TEXT PRIMARY KEY,
      fin_at INTEGER NOT NULL
    );
  `);
  ensureColumn('aceptaciones_legales', 'huella', "huella TEXT NOT NULL DEFAULT ''");
  // Solo en la conformidad con una web a medida (`conformidadweb.ts`): el presupuesto aceptado, en JSON.
  ensureColumn('aceptaciones_legales', 'presupuesto', 'presupuesto TEXT');
  // El texto de la casilla que marcó, para el justificante de su contrato (`firmaautomatica.ts`).
  ensureColumn('aceptaciones_legales', 'casilla', "casilla TEXT NOT NULL DEFAULT ''");
  // Solo las cláusulas, sin los datos de Nubimio: no cambia dentro de una versión.
  ensureColumn('textos_legales', 'huella_texto', "huella_texto TEXT NOT NULL DEFAULT ''");
  // El documento con sus títulos y párrafos: la copia que va en el correo de aceptación.
  ensureColumn('textos_legales', 'cuerpo', "cuerpo TEXT NOT NULL DEFAULT ''");
}
// ---------- fin de Documentos legales ----------
// ---------- Exportaciones de los datos de una cuenta ----------
// RGPD 1. La lógica, en `exportaciones.ts`. Función propia para que, al partir
// `db.ts` por áreas, se mueva entera.
function ensureExportacionesSchema(): void {
  db.exec(`
    -- Exportaciones de los datos de una cuenta (RGPD 1, exportaciones.ts). Sin
    -- clave foránea: la fila (fecha, tamaño y huella) es la prueba de la entrega
    -- y se conserva aunque la cuenta se suprima. El ZIP se borra al caducar.
    CREATE TABLE IF NOT EXISTS exportaciones (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      estado TEXT NOT NULL CHECK (estado IN ('preparando', 'lista', 'error', 'caducada')),
      motivo TEXT,
      bytes INTEGER,
      sha256 TEXT,
      pedida_por TEXT NOT NULL,
      via TEXT NOT NULL CHECK (via IN ('admin', 'portal')),
      created_at INTEGER NOT NULL,
      lista_at INTEGER,
      expires_at INTEGER,
      descargada_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_exportaciones_ws ON exportaciones(workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_exportaciones_estado ON exportaciones(estado, expires_at);
  `);
}
// ---------- fin de Exportaciones ----------
// ---------- Supresiones de los datos de una cuenta ----------
// RGPD 2. La lógica, en `supresion.ts`. Función propia para que, al partir
// `db.ts` por áreas, se mueva entera.
function ensureSupresionesSchema(): void {
  db.exec(`
    -- Supresiones de los datos de una cuenta (RGPD 2, supresion.ts). Sin clave
    -- foránea: es el registro de lo hecho (art. 5.2) y sobrevive a la cuenta.
    -- El nombre se vacía al enviar el certificado; el contacto, 30 días después.
    CREATE TABLE IF NOT EXISTS supresiones (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      estado TEXT NOT NULL CHECK (estado IN ('pendiente', 'hecha')),
      motivo TEXT,
      pasos TEXT NOT NULL DEFAULT '{}',
      deuda INTEGER NOT NULL DEFAULT 0,
      anonimizada INTEGER NOT NULL DEFAULT 0,
      contacto TEXT,
      nombre TEXT NOT NULL,
      codigo TEXT,
      via TEXT NOT NULL CHECK (via IN ('correo_cuenta', 'sesion_cliente', 'fin_contrato')),
      entrega TEXT NOT NULL,
      pedida_por TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      intento_at INTEGER,
      hecha_at INTEGER,
      certificado_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_supresiones_ws ON supresiones(workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_supresiones_estado ON supresiones(estado, intento_at);
  `);
  // Cuándo se avisó al cliente: desde ahí cuentan sus 30 días para descargar.
  ensureColumn('contratos_fin', 'aviso_at', 'INTEGER');
  // El plan y las cuotas que canceló el fin del contrato, en JSON y como estaban, para poder deshacerlo.
  ensureColumn('contratos_fin', 'antes', 'TEXT');
  ensureColumn('contratos_fin', 'pedido_at', 'INTEGER');
  // Fin con fecha: hasta ese día los servicios siguen en marcha. Al llegar pasa
  // a `contratos_fin`, que solo guarda contratos ya terminados.
  db.exec(`
    CREATE TABLE IF NOT EXISTS contratos_fin_previsto (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      fin_at INTEGER NOT NULL,
      aviso_at INTEGER,
      created_at INTEGER NOT NULL,
      -- Cuándo se pidió la baja: cambiar la fecha no la mueve. Lo que vence después no se cobra.
      pedido_at INTEGER NOT NULL,
      -- Dónde escribir al cliente cuando sus buzones se cierren; null, a la de siempre.
      aviso_correo TEXT
    );
    -- Fin deshecho cuyo aviso al cliente aún no ha salido: hasta entonces cree que se queda sin servicio.
    CREATE TABLE IF NOT EXISTS contratos_fin_anulado (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      fin_at INTEGER NOT NULL,
      terminado INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  // Con deuda: cuándo se borraron los datos que se guardaban para cobrar.
  ensureColumn('supresiones', 'cobro_cerrado_at', 'INTEGER');
  // Ficha del cliente en Stripe (`stripeficha.ts`): su id mientras no se elimina,
  // en qué quedó el último intento, por qué y cuándo.
  ensureColumn('supresiones', 'stripe_cliente', 'TEXT');
  ensureColumn('supresiones', 'stripe_estado', 'TEXT');
  ensureColumn('supresiones', 'stripe_motivo', 'TEXT');
  ensureColumn('supresiones', 'stripe_at', 'INTEGER');
  // Borrado real (`borradoreal.ts`): cuándo se comprobó que lo suprimido ya no
  // está en ningún fichero, la última comprobación y qué faltaba en ella.
  ensureColumn('supresiones', 'borrado_real_at', 'INTEGER');
  ensureColumn('supresiones', 'borrado_real_intento_at', 'INTEGER');
  ensureColumn('supresiones', 'borrado_real_falta', 'TEXT');
  // Cuándo se avisó de que pasaban los días sin poder enviar el certificado.
  ensureColumn('supresiones', 'aviso_plazo_at', 'INTEGER');
}
// ---------- fin de Supresiones ----------
// ---------- Transferencias recibidas en Qonto ----------
// Un ingreso por movimiento de Qonto (`qonto_id` único): es lo que impide
// imputar dos veces la misma transferencia. La lógica, en `transferencias.ts`.
function ensureQontoSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS qonto_ingresos (
      id TEXT PRIMARY KEY,
      qonto_id TEXT NOT NULL UNIQUE,
      importe_cents INTEGER NOT NULL,
      moneda TEXT NOT NULL,
      referencia TEXT NOT NULL DEFAULT '',
      ordenante TEXT NOT NULL DEFAULT '',
      liquidado_en INTEGER,
      resultado TEXT NOT NULL,
      detalle TEXT,
      facturas TEXT,
      procesado_en INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_qonto_ingresos_procesado ON qonto_ingresos(procesado_en);
  `);
}
// ---------- fin de Transferencias recibidas en Qonto ----------
// ---------- Verificación del móvil por SMS ----------
// Los envíos frenan el gasto y los intentos; `sms_moviles`, qué número verificó cada cuenta.
function ensureSmsSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sms_envios (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      numero TEXT NOT NULL,
      enviado_at INTEGER NOT NULL,
      intentos INTEGER NOT NULL DEFAULT 0,
      cerrado INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_sms_envios_ws ON sms_envios(workspace_id, enviado_at);
    CREATE INDEX IF NOT EXISTS idx_sms_envios_fecha ON sms_envios(enviado_at);
    CREATE TABLE IF NOT EXISTS sms_moviles (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      numero TEXT NOT NULL,
      verificado_at INTEGER NOT NULL
    );
  `);
}
// ---------- fin de Verificación del móvil por SMS ----------
