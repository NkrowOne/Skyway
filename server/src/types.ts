import type { EnvImportReport } from './deploy/envimport';
import type { SkywayManifest } from './manifest';

export type ServiceType = 'git' | 'database' | 'image';

/**
 * Cómo se sustituye la versión en marcha al desplegar (ver `deploy/estrategia.ts`).
 * 'overlap' («Sin corte»): la versión nueva arranca y se valida mientras la
 * anterior sigue atendiendo, y solo después se retira la anterior. 'recreate'
 * («Una sola copia»): se detiene la anterior y después arranca la nueva. Existe
 * porque un bot de polling (Telegram, Discord…) o un worker no admiten dos
 * copias a la vez: la segunda recibe un 409 o procesa el mismo trabajo dos veces.
 */
export type DeployStrategy = 'overlap' | 'recreate';

/**
 * Proveedores cuyos webhooks se avisan en un cambio de dominio: registran la
 * URL una vez y, en general, no siguen redirecciones (Telegram y Stripe tratan
 * una respuesta 3xx como un fallo), así que un nombre que pasa a redirigir deja
 * de recibir sus avisos.
 */
export type ProveedorWebhook = 'telegram' | 'discord' | 'slack' | 'whatsapp' | 'twilio' | 'stripe';

export interface VolumeMount {
  name: string;
  containerPath: string;
}

/**
 * Opciones de una web estática (`webestatica.ts`): páginas y recursos que
 * Skyway sirve con nginx desde una imagen que construye él mismo. Las llevan
 * los servicios de imagen que son una web subida a Skyway (su presencia es lo
 * que los distingue) y los de repositorio con el constructor `static`.
 */
export interface StaticSiteOptions {
  /** Aplicación de una sola página: una ruta que no existe sirve la página de inicio. */
  spa?: boolean;
  /** `/contacto` sirve `contacto.html`. Ausente = activado. */
  cleanUrls?: boolean;
  /** Direcciones de la web anterior y su página en esta, con código 301 (`redireccionesweb.ts`). */
  redirecciones?: { desde: string; hacia: string }[];
  /**
   * Protección por contraseña (autenticación básica de nginx). Se guarda el
   * hash `$6$` de crypt, nunca la contraseña; la API tampoco devuelve el hash.
   */
  auth?: { user: string; hash: string } | null;
}

/**
 * Lo que la detección de dependencias encontró en el repositorio en el último
 * despliegue (`needs.ts`): motores que parece usar y variables que espera. No
 * lo edita nadie: se reescribe en cada clonado y se borra si deja de haber nada.
 */
export interface DetectedNeeds {
  /** Motores (claves de DB_TEMPLATES) con la pista que los delata («package.json: pg»). */
  engines: { template: string; evidence: string }[];
  /** Nombres de variable del fichero de ejemplo de entorno, en su orden. */
  expectedVars: string[];
  /** Fichero del que salieron las variables esperadas (`.env.example`…), si hubo. */
  envFile: string | null;
  /** Ficheros del repositorio que aportaron algo, relativos a su raíz. */
  sources: string[];
  /**
   * La web envía correo (por una librería o por sus variables): modo que se
   * propone (API si pide `MAILWAY_API_*`; SMTP si no) y los nombres EXACTOS de
   * las variables de correo que espera, con su papel (ver `mailenv.ts`).
   */
  mail?: { mode: 'smtp' | 'api'; vars: { name: string; role: string }[]; evidence: string[] } | null;
  /** `skyway.json` validado (ver `manifest.ts`); null si no hay o no es válido. */
  manifest?: SkywayManifest | null;
  /** Fichero del manifiesto, relativo a la raíz del repositorio, si lo hay (válido o no). */
  manifestFile?: string | null;
  /** Por qué no se ha podido usar el manifiesto, si lo hay y no es válido. */
  manifestError?: string | null;
  /**
   * Bibliotecas de bots y webhooks del repositorio («package.json: telegraf»);
   * ausente si no hay ninguna. El cambio de dominio las usa para avisar de los
   * webhooks registrados con la URL anterior, que una redirección no salva.
   */
  bots?: { proveedor: ProveedorWebhook; evidencia: string }[];
  detectedAt: number;
}

export type ProtocoloPuerto = 'tcp' | 'udp';

/** Puerto público adicional al principal (`hostPort`, siempre TCP): ver `puertospublicos.ts`. */
export interface PuertoExtra {
  protocol: ProtocoloPuerto;
  /** Puerto en el que escucha la aplicación dentro del contenedor. */
  port: number;
  /** Puerto del servidor. Siempre con número: el que asigna Skyway se guarda. */
  hostPort: number;
}

export interface GitConfig {
  repoUrl: string;
  branch: string;
  /** Conector de GitHub del proyecto con cuyo token se clona (null/ausente = token global). */
  connectorId?: string | null;
  /**
   * Instalación de la GitHub App con la que clonar (fila de
   * `github_installations`, no el número de instalación de GitHub). Tiene
   * prioridad sobre `connectorId`. Ausente y sin conector, Skyway busca una
   * instalación que ya vea la cuenta del repo antes de caer al token global.
   */
  githubInstallationId?: string | null;
  /**
   * El repositorio lo fijó un administrador: el servicio puede clonar con las
   * credenciales globales (token del servidor e instalaciones sin proyecto)
   * aunque el proyecto sea de una cuenta de cliente. Lo pone el servidor, nunca
   * el cuerpo de una petición, y se quita cuando otra persona cambia el
   * repositorio. Ausente = no (ver `github/resolve.ts`).
   */
  origenAdmin?: boolean;
  rootDir?: string;
  dockerfilePath?: string;
  /**
   * Constructor elegido a mano para este servicio. Ausente o `'auto'` = lo
   * decide Skyway (lo que declare la config-as-code del repositorio y, si no
   * dice nada, Dockerfile si lo hay y Nixpacks si no). `'static'` publica la
   * carpeta como web estática, sin compilar (`webestatica.ts`). Elegirlo aquí manda
   * sobre el fichero del repositorio: es la forma de tener un repo que sirve
   * para las dos cosas —Docker y Railway— y decidir en Skyway con cuál va.
   */
  builder?: 'auto' | 'dockerfile' | 'nixpacks' | 'static';
  /**
   * Opciones de la web cuando se publica con el constructor `static`: la
   * carpeta del repositorio (`rootDir`) se sirve tal cual, sin compilar.
   */
  staticSite?: StaticSiteOptions;
  startCmd?: string;
  /**
   * Comando de compilación cuando se construye con Nixpacks (sin Dockerfile).
   * Es el equivalente al «Build Command» del panel de Railway, y el importador
   * lo copia de allí. Con Dockerfile no aplica: manda el Dockerfile.
   */
  buildCmd?: string;
  port: number;
  /**
   * El puerto de arriba lo puso Skyway por defecto: nadie lo eligió. Mientras
   * siga en `true` —y solo hasta el primer despliegue correcto— el desplegador
   * puede corregirlo con el EXPOSE de la imagen. Ausente significa que lo
   * eligió una persona, o que el servicio es anterior a esto: no se toca jamás.
   */
  portAuto?: boolean;
  buildArgs?: Record<string, string>;
  domains: string[];
  /**
   * Dominios propios cuya pareja con o sin www se ha descartado expresamente
   * (al añadirlos, o al quitar la otra mitad con confirmación): al guardar no
   * se vuelve a añadir. Solo dominios de `domains` a los que les falta la
   * pareja (`limpiarSinPareja`); ausente = ninguno.
   */
  dominiosSinPareja?: string[];
  /**
   * Contar las visitas de la web (`visitasregla.ts`). `createService` pone
   * 'auto' en los servicios nuevos; ausente (los anteriores) = no se cuentan.
   */
  visitas?: boolean | 'auto';
  /**
   * Medir solo estas rutas («/» es la portada; las demás, lo que empieza así).
   * Para webs con enlaces secretos en la dirección: lo que no esté en la lista
   * no llega al registro de accesos. Ausente = toda la web.
   */
  visitasSolo?: string[];
  /** Analítica completa, con aviso de cookies, de una web propia (`visitasregla.ts`). Solo un administrador. */
  analitica?: 'propia';
  /** Guardar la prueba del permiso de cookies (`visitasregla.ts`). Solo un administrador. */
  pruebaCookies?: boolean;
  /** La web muestra las reseñas de Google de su negocio (`resenasgoogle.ts`). Solo un administrador. */
  resenasGoogle?: boolean;
  hostPort?: number | null;
  /** Puertos públicos adicionales, TCP o UDP. Solo un administrador. Ausente = ninguno. */
  extraPorts?: PuertoExtra[];
  cpus?: number | null;
  memoryMb?: number | null;
  /** Límites que puso Skyway al aplicar el tope de la cuenta (no la persona); se quita al cambiarlos a mano. */
  limitesAuto?: { cpu?: boolean; memory?: boolean };
  /** Cuota de disco orientativa en MB (volúmenes + capa de escritura): al superarla salta una alerta. */
  diskMb?: number | null;
  webhookSecret: string;
  volumes?: VolumeMount[];
  /**
   * Rutas que la imagen del último despliegue declara con VOLUME (las anota el
   * despliegue). Las que no tengan volumen configurado se pierden en cada
   * despliegue: Ajustes lo avisa y ofrece añadirlo.
   */
  imageVolumes?: string[];
  healthcheckPath?: string | null;
  replicas?: number;
  /**
   * 'recreate' («Una sola copia»): se detiene la versión anterior (parada limpia) y
   * después arranca la nueva, sin copia de validación «--next». 'overlap' («Sin
   * corte»): la nueva arranca y se valida antes de retirar la anterior. Ausente:
   * lo decide `estrategiaDespliegue` (una sola copia si el servicio no recibe
   * tráfico: sin dominio, healthcheck ni llamadas de otros servicios). Con
   * volúmenes o puerto público siempre es 'recreate': dos procesos no pueden
   * escribir el mismo volumen ni publicar el mismo puerto del host.
   */
  deployStrategy?: DeployStrategy;
  /**
   * Segundos entre SIGTERM y SIGKILL al parar una copia (0–600). Ausente:
   * RAILWAY_DEPLOYMENT_DRAINING_SECONDS del entorno o 30. Se fija también como
   * `StopTimeout` del contenedor, para que un `docker stop` ajeno a Skyway o el
   * apagado del daemon den el mismo plazo.
   */
  stopGraceSeconds?: number;
  /**
   * Orden que se ejecuta DENTRO del contenedor antes del SIGTERM (hasta 1000
   * caracteres), con la gracia como plazo: para procesos que necesitan un aviso
   * propio para cerrar (vaciar una cola, darse de baja de un servicio). Viaja en
   * una variable del `exec`, nunca interpolada en un shell.
   */
  stopCommand?: string;
  /**
   * Auto-desplegar al detectar un commit nuevo en la rama (sondeo periódico de
   * `git ls-remote`, sin webhook ni URL pública). `false` lo desactiva; ausente
   * = activado. La primera comprobación fija la línea base y no despliega: solo
   * disparan los commits posteriores.
   */
  autoDeploy?: boolean;
  /**
   * Importar al desplegar las variables del `.env.example`/`.env` del
   * repositorio que el servicio aún no tenga. `false` lo desactiva; ausente =
   * activado.
   */
  autoImportEnv?: boolean;
  /** Última importación de variables del repositorio (sin valores). */
  envImport?: EnvImportReport;
  /** Dependencias detectadas en el repositorio en el último despliegue (ver `DetectedNeeds`). */
  needs?: DetectedNeeds;
  /**
   * Variables que el `skyway.json` del repositorio pide y que necesitan que
   * alguien las apruebe (una base, de cualquiera con acceso al proyecto; el
   * correo, de quien lo gestiona): el panel las muestra como «Cambios
   * pendientes de aprobar». Lo recalcula cada
   * despliegue y cada aplicación del plan (`integrations.ts`); ausente o vacío
   * = nada pendiente.
   */
  integrationsPending?: string[];
}

export interface DatabaseConfig {
  template: string;
  version: string;
  /** Pila de aplicaciones de la que salió este servicio (clave de STACKS). */
  stack?: string;
  domains?: string[];
  hostPort?: number | null;
  cpus?: number | null;
  memoryMb?: number | null;
  /** Límites que puso Skyway al aplicar el tope de la cuenta (no la persona); se quita al cambiarlos a mano. */
  limitesAuto?: { cpu?: boolean; memory?: boolean };
  diskMb?: number | null;
  backupSchedule?: 'daily' | 'weekly' | null;
  backupRetention?: number;
  /**
   * Segundos entre SIGTERM y SIGKILL al parar (10–600). Ausente: 30. Un motor
   * que se mata a mitad de escribir tiene que recuperarse al arrancar: mejor
   * darle tiempo a cerrar. RAILWAY_DEPLOYMENT_DRAINING_SECONDS no se aplica a
   * las bases: en Skyway las variables compartidas también les llegan, y un
   * valor pensado para un bot las dejaría con SIGKILL en cada parada.
   */
  stopGraceSeconds?: number;
}

export interface ImageConfig {
  image: string;
  port?: number | null;
  startCmd?: string;
  /**
   * Marca con la que el panel pinta el servicio. La rellenan las pilas de
   * aplicaciones, donde adivinar por el nombre de la imagen no vale
   * (`postgrest/postgrest` no es PostgreSQL, `kong/kong` no es genérico).
   */
  icon?: string;
  /** Pila de aplicaciones de la que salió este servicio (clave de STACKS). */
  stack?: string;
  /**
   * Presente = el servicio es una web estática subida a Skyway: `image` es la
   * imagen del servidor web de la que parte cada publicación, y la que se
   * despliega es la que Skyway construye con el contenido del almacén
   * (`sitios.ts`). Su puerto, su imagen y su comando no se editan.
   */
  staticSite?: StaticSiteOptions;
  domains: string[];
  /**
   * Dominios propios cuya pareja con o sin www se ha descartado expresamente
   * (al añadirlos, o al quitar la otra mitad con confirmación): al guardar no
   * se vuelve a añadir. Solo dominios de `domains` a los que les falta la
   * pareja (`limpiarSinPareja`); ausente = ninguno.
   */
  dominiosSinPareja?: string[];
  /**
   * Contar las visitas de la web (`visitasregla.ts`). `createService` pone
   * 'auto' en los servicios nuevos; ausente (los anteriores) = no se cuentan.
   */
  visitas?: boolean | 'auto';
  /**
   * Medir solo estas rutas («/» es la portada; las demás, lo que empieza así).
   * Para webs con enlaces secretos en la dirección: lo que no esté en la lista
   * no llega al registro de accesos. Ausente = toda la web.
   */
  visitasSolo?: string[];
  /** Analítica completa, con aviso de cookies, de una web propia (`visitasregla.ts`). Solo un administrador. */
  analitica?: 'propia';
  /** Guardar la prueba del permiso de cookies (`visitasregla.ts`). Solo un administrador. */
  pruebaCookies?: boolean;
  /** La web muestra las reseñas de Google de su negocio (`resenasgoogle.ts`). Solo un administrador. */
  resenasGoogle?: boolean;
  hostPort?: number | null;
  /** Puertos públicos adicionales, TCP o UDP. Solo un administrador. Ausente = ninguno. */
  extraPorts?: PuertoExtra[];
  cpus?: number | null;
  memoryMb?: number | null;
  /** Límites que puso Skyway al aplicar el tope de la cuenta (no la persona); se quita al cambiarlos a mano. */
  limitesAuto?: { cpu?: boolean; memory?: boolean };
  diskMb?: number | null;
  volumes?: VolumeMount[];
  /**
   * Rutas que la imagen del último despliegue declara con VOLUME (las anota el
   * despliegue). Las que no tengan volumen configurado se pierden en cada
   * despliegue: Ajustes lo avisa y ofrece añadirlo.
   */
  imageVolumes?: string[];
  healthcheckPath?: string | null;
  replicas?: number;
  /**
   * 'recreate' («Una sola copia»): se detiene la versión anterior (parada limpia) y
   * después arranca la nueva, sin copia de validación «--next». 'overlap' («Sin
   * corte»): la nueva arranca y se valida antes de retirar la anterior. Ausente:
   * lo decide `estrategiaDespliegue` (una sola copia si el servicio no recibe
   * tráfico: sin dominio, healthcheck ni llamadas de otros servicios). Con
   * volúmenes o puerto público siempre es 'recreate': dos procesos no pueden
   * escribir el mismo volumen ni publicar el mismo puerto del host.
   */
  deployStrategy?: DeployStrategy;
  /**
   * Segundos entre SIGTERM y SIGKILL al parar una copia (0–600). Ausente:
   * RAILWAY_DEPLOYMENT_DRAINING_SECONDS del entorno o 30. Se fija también como
   * `StopTimeout` del contenedor, para que un `docker stop` ajeno a Skyway o el
   * apagado del daemon den el mismo plazo.
   */
  stopGraceSeconds?: number;
  /**
   * Orden que se ejecuta DENTRO del contenedor antes del SIGTERM (hasta 1000
   * caracteres), con la gracia como plazo: para procesos que necesitan un aviso
   * propio para cerrar (vaciar una cola, darse de baja de un servicio). Viaja en
   * una variable del `exec`, nunca interpolada en un shell.
   */
  stopCommand?: string;
}

export type ServiceConfig = GitConfig | DatabaseConfig | ImageConfig;

export interface ProjectRow {
  id: string;
  name: string;
  slug: string;
  /**
   * Nombre del cliente, denormalizado desde el workspace para conservar la
   * agrupación por empresa de la UI existente. Es un reflejo de
   * `workspaces.name` (o null si el proyecto no está asignado a un workspace):
   * el origen de verdad es `workspace_id`.
   */
  client: string | null;
  /** Workspace (cuenta de cliente) al que pertenece el proyecto. null = sin asignar. */
  workspace_id: string | null;
  created_at: number;
  /** Página de estado pública: token de la URL compartible y si está activa. */
  status_token: string | null;
  status_enabled: number;
  /** Aviso de mantenimiento visible en la página de estado (null = sin aviso). */
  status_notice: string | null;
}

export interface ServiceRow {
  id: string;
  project_id: string;
  name: string;
  slug: string;
  type: ServiceType;
  config: ServiceConfig;
  created_at: number;
  /** Instante en que alguien lo detuvo adrede; null si está en marcha o se cayó. */
  stopped_at?: number | null;
  /** Revisión de su configuración (sube con cada cambio que exige redesplegar). */
  config_rev?: number;
}

export type DeploymentStatus =
  | 'queued'
  | 'building'
  | 'deploying'
  | 'success'
  | 'failed'
  | 'canceled';

/**
 * Cambio concreto que Skyway sabe aplicar para resolver un fallo. Solo lleva
 * la vista previa: lo que se aplica se recalcula en el servidor con el estado
 * del momento, nunca se toma del cliente.
 */
export interface ArregloPropuesto {
  /** Estable y con el dato que lo distingue: `volumen:/var/lib/postgresql`, `puerto:5432`. */
  id: string;
  /** Texto del arreglo en infinitivo («Generar la contraseña de PostgreSQL»). */
  titulo: string;
  /** Qué cambia exactamente, sin secretos. */
  cambios: string[];
}

export interface Diagnosis {
  id: string;
  title: string;
  cause: string;
  fix: string;
  /** Línea del registro que delata el fallo (sin sello de tiempo ni secretos). */
  evidence?: string;
  /** Arreglos aplicables desde el panel. Solo en el diagnóstico en vivo. */
  arreglos?: ArregloPropuesto[];
}

export interface DeploymentRow {
  id: string;
  service_id: string;
  status: DeploymentStatus;
  trigger: string;
  commit_sha: string | null;
  commit_msg: string | null;
  image_tag: string | null;
  logs: string;
  runtime_logs?: string | null;
  error: string | null;
  diagnosis: string | null;
  /**
   * Huella de las entradas de compilación (repo, rootDir, Dockerfile,
   * buildArgs). Un despliegue posterior del MISMO commit con la misma huella
   * puede reutilizar la imagen en vez de clonar y compilar otra vez.
   */
  build_key: string | null;
  /** Config-as-code de Railway del repo en ese commit (JSON), para no perderla al reutilizar. */
  repo_config: string | null;
  /**
   * Digest por variable de las que llegaron al build (JSON `{NOMBRE: hash}`).
   * Con Dockerfile, cuáles llegan depende de los `ARG` del repo y no se sabe sin
   * clonar; con esto se puede comprobar al reutilizar que ninguna ha cambiado.
   * Opcional: las consultas que no lo necesitan no lo seleccionan.
   */
  build_vars?: string | null;
  /** 1 = reconstruir sin reutilizar imagen, aunque el commit ya esté construido. */
  force_build: number;
  /** 1 = cortado por un reinicio de Skyway y pendiente de tratar; 2 = ya tratado; 3 = retenido por el impago de la cuenta (`cortado.ts`). */
  interrupted?: number;
  /** Revisión de la configuración del servicio que aplicó este despliegue. */
  config_rev?: number | null;
  /** Commit concreto pedido (reconstruir una versión cuya imagen se purgó). */
  target_commit?: string | null;
  created_at: number;
  finished_at: number | null;
}

export type AlertSeverity = 'critical' | 'warning' | 'info';

export interface AlertRow {
  id: string;
  ts: number;
  severity: AlertSeverity;
  type: string;
  project_id: string | null;
  service_id: string | null;
  title: string;
  message: string;
  explanation: string | null;
  dedupe_key: string | null;
  resolved_at: number | null;
  read_at: number | null;
  /** Despliegue correcto al que volvía el despliegue de la alerta (vuelta atrás), si lo era. */
  rollback_to?: string | null;
  /** Cuándo la cerró una persona; vacío si se cerró al desaparecer la causa. */
  dismissed_at?: number | null;
}

export interface AuditRow {
  id: string;
  ts: number;
  actor: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  detail: string | null;
  ip: string | null;
  /**
   * Cuenta (workspace) a la que pertenece la acción. Opcional al insertar: si no
   * llega, `insertAudit` la resuelve desde el destino o desde quien actúa.
   */
  workspace_id?: string | null;
}

export interface SecurityFinding {
  id: string;
  severity: AlertSeverity;
  title: string;
  detail: string;
  fix: string;
  projectId?: string;
  projectName?: string;
  serviceId?: string;
  serviceName?: string;
}

export type ContainerState =
  | 'running'
  | 'restarting'
  | 'exited'
  | 'paused'
  | 'created'
  | 'removing'
  | 'dead'
  | 'not_created'
  | 'unknown';

export interface ServiceRuntime {
  state: ContainerState;
  startedAt: string | null;
  exitCode: number | null;
  restartCount: number;
  image: string | null;
}

export interface ServiceStats {
  cpuPercent: number;
  memUsage: number;
  memLimit: number;
  netRx: number;
  netTx: number;
  /**
   * Contador acumulado de CPU del contenedor (ns) y su id: con dos lecturas del
   * mismo contenedor se sabe la CPU consumida entre ambas. Solo por réplica; en
   * el agregado del servicio no tienen sentido y no se rellenan.
   */
  cpuTotalNs?: number;
  containerId?: string;
}

/** Muestra puntual del consumo de un servicio (agregada de sus réplicas). */
export interface ServiceMetricSample {
  /** % de CPU en la convención de Docker: 100 = un núcleo completo. */
  cpuPercent: number;
  memUsage: number;
  memLimit: number;
  /** Bytes transferidos DESDE la muestra anterior (no acumulado): permite sumar por hora. */
  netRxDelta: number;
  netTxDelta: number;
  /** Nanosegundos de CPU consumidos desde la muestra anterior (0 sin línea base). */
  cpuNsDelta?: number;
  /** Bytes de RAM × segundos observados desde la muestra anterior (0 sin línea base). */
  memByteSeconds?: number;
}

/** Fila horaria del histórico de un servicio (sumas para medias + máximos para picos). */
export interface ServiceMetricHour {
  hour: number;
  samples: number;
  cpu_sum: number;
  cpu_max: number;
  mem_sum: number;
  mem_max: number;
  mem_limit_last: number;
  net_rx: number;
  net_tx: number;
  disk_last: number | null;
  /** Consumo real del cubo; null en los cubos anteriores a esta medida. */
  cpu_ns?: number | null;
  mem_byte_s?: number | null;
}

/** Fila horaria del histórico del host. */
export interface HostMetricHour {
  hour: number;
  samples: number;
  load_sum: number;
  load_max: number;
  mem_used_sum: number;
  mem_used_max: number;
  mem_total_last: number;
  disk_used_last: number | null;
  disk_total_last: number | null;
}

/**
 * Roles del sistema:
 * - `admin`: administrador de plataforma; controla todo el servidor y todos los
 *   workspaces. Sin workspace propio.
 * - `owner`: propietario/administrador de un workspace de cliente. Gestiona los
 *   proyectos de SU workspace, crea sub-usuarios en él, acota sus módulos y
 *   consulta su facturación. No toca ajustes del servidor ni otros workspaces.
 * - `member`: sub-usuario con acceso a proyectos concretos dentro de un workspace.
 */
export type UserRole = 'admin' | 'owner' | 'member';

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: UserRole;
  session_epoch: number;
  created_at: number;
  /** Workspace al que pertenece el usuario (owner/member). null en administradores. */
  workspace_id: string | null;
}

// ---------- cuentas de cliente: planes, workspaces y facturación ----------

export type BillingInterval = 'monthly' | 'yearly';

/**
 * Plan de facturación reutilizable: define los usos incluidos (cuotas y módulos)
 * y el precio. Un workspace hereda del plan salvo que se le fijen valores a
 * medida (override) — de ahí «usos incluidos, o totalmente personalizable».
 */
export interface PlanRow {
  id: string;
  name: string;
  slug: string;
  price_cents: number;
  currency: string;
  interval: BillingInterval;
  /** Cuotas incluidas (agregadas a TODOS los proyectos del workspace). */
  cpu_cores: number;
  memory_mb: number;
  disk_mb: number;
  max_projects: number;
  max_services: number;
  max_members: number;
  /** Claves de módulo incluidas (JSON array de ModuleKey). */
  modules: string;
  /** Plan aplicado por defecto a los workspaces nuevos (solo uno lo lleva). */
  is_default: number;
  /** Archivado: no se ofrece para nuevos workspaces pero sigue válido para los que ya lo tienen. */
  archived: number;
  /** Descuento comercial (%) aplicado a las facturas de las cuentas de este plan. */
  discount_pct: number;
  /** Modo de consumo de las cuentas del plan (ver `ConsumptionMode`). */
  consumption_mode: PlanConsumptionMode;
  /** Techo de CPU (núcleos) en `ampliable`; null = la cuota. */
  cpu_ceiling: number | null;
  /** Techo de RAM (MB) en `ampliable`; null = la cuota. */
  memory_ceiling_mb: number | null;
  /** Productos del catálogo que cobran el exceso (JSON array de ids). */
  overage_products: string;
  created_at: number;
}

/**
 * Modo de consumo de una cuenta:
 * - `cerrado`: la suma de límites de sus servicios no pasa de la cuota y no se factura uso.
 * - `ampliable`: puede llegar hasta el techo y lo consumido sobre la cuota se factura.
 * - `sin_tope`: el comportamiento anterior (la cuota no frena); solo para cuentas que ya existían.
 */
export type ConsumptionMode = 'cerrado' | 'ampliable' | 'sin_tope';
/** Un plan nunca es «sin tope». */
export type PlanConsumptionMode = 'cerrado' | 'ampliable';


export type WorkspaceStatus = 'active' | 'suspended';

/**
 * Workspace = cuenta de un cliente. Sus proyectos comparten una cuota agregada
 * de recursos. Los campos de cuota en null heredan del plan; fijados, lo
 * sobrescriben (a medida). `modules_override` es la concesión del admin; sobre
 * ella, `owner_disabled_modules` es lo que el propietario acota para sí.
 */
export interface WorkspaceRow {
  id: string;
  name: string;
  slug: string;
  plan_id: string | null;
  cpu_cores: number | null;
  memory_mb: number | null;
  disk_mb: number | null;
  max_projects: number | null;
  max_services: number | null;
  max_members: number | null;
  /** Concesión de módulos del admin (JSON array). null = hereda los del plan. */
  modules_override: string | null;
  /** Módulos que el propietario ha desactivado para su workspace (JSON array). */
  owner_disabled_modules: string;
  status: WorkspaceStatus;
  billing_email: string | null;
  /** NIF/CIF del cliente (destinatario de la factura). */
  billing_tax_id: string | null;
  /** Domicilio fiscal del cliente (destinatario de la factura). */
  billing_address: string | null;
  /** País del cliente en ISO 3166-1 alfa-2. «ES» por defecto. */
  billing_country: string;
  /** Cliente de Stripe de la cuenta (transferencia por Stripe). */
  stripe_customer_id?: string | null;
  /** Día del mes (1–28) en que renueva el ciclo de facturación. */
  billing_day: number;
  /** Descuento comercial (%) de la cuenta; null = hereda el del plan. */
  discount_pct: number | null;
  /** Modo de consumo propio; null o ausente = hereda el del plan. */
  consumption_mode?: ConsumptionMode | null;
  /** Techos propios en `ampliable` (núcleos / MB); null = el del plan. */
  cpu_ceiling?: number | null;
  memory_ceiling_mb?: number | null;
  /**
   * Fecha de contratación del plan actual. Ancla el aniversario de las cuotas
   * ANUALES: una cuota anual solo se devenga en el ciclo que la contiene. Null en
   * cuentas anteriores a esta columna; entonces se usa `created_at`.
   */
  plan_since: number | null;
  /**
   * Fin del último periodo facturado: el ancla desde la que arranca el siguiente.
   * Sustituye a derivar el ciclo de `billing_day`, que refacturaba el tramo
   * solapado al cambiar el día y perdía el ciclo si el servidor estaba caído justo
   * el día de cierre. Null en cuentas anteriores a la columna.
   */
  last_billed_period_end: number | null;
  /** Etapa de morosidad alcanzada: 0 al corriente, 1 aviso, 2 suspensión, 3 cancelación. */
  dunning_stage: number;
  /** Momento en que empezó la mora actual. */
  dunning_since: number | null;
  /** Última acción de morosidad ejecutada (para trazar el avance de etapas). */
  last_dunning_action_at: number | null;
  /** Cuenta exenta del corte automático por impago (clientes de trato especial). */
  dunning_exempt: number;
  /** «Sin facturación»: no se le generan facturas automáticas. */
  billing_exempt: number;
  /** Servicio de IA cortado por impago. */
  ai_suspended: number;
  // Gateway de IA por cuenta (ver `aigateway.ts`). Opcionales en el tipo porque
  // las columnas se añaden con `ensureAiGatewaySchema`; en la base siempre existen.
  /** 1 = la cuenta puede usar el gateway de IA. Lo cambia la administración. */
  ai_enabled?: number;
  /** Modo de cobro propio de la cuenta (`catalog` | `cost_plus`); null = el global. */
  ai_billing_mode?: string | null;
  /** Presupuesto mensual de IA de la cuenta (suma de sus claves); null = el valor por defecto. */
  ai_budget_cents_month?: number | null;
  /** Peticiones por minuto de la cuenta (suma de sus claves); null = el valor por defecto. */
  ai_rate_limit_rpm?: number | null;
  notes: string | null;
  created_at: number;
  // Presupuestos y solicitudes: persona de contacto de la cuenta (null = sin dato).
  contact_name?: string | null;
  contact_phone?: string | null;
  /** Código de cliente (`NB-XXXX`, único): en facturas, correos y WhatsApp. La columna se añade con `ensureColumn`. */
  client_code?: string | null;
  /** Etiquetas del operador para clasificar la cuenta (lista JSON; internas). */
  tags?: string;
  /** Desde cuándo pide el cliente no recibir ofertas (`ofertas.ts`); null = no lo ha pedido. */
  offers_rejected_at?: number | null;
  /** Cuándo leyó la nota sobre recomendaciones al aceptar un presupuesto; null = no consta. */
  offers_informed_at?: number | null;
  /** Servidor que aloja la cuenta (`servers.ts`); null = este servidor. La columna se añade con `ensureColumn`. */
  server_id?: string | null;
}

/**
 * Tramo del historial de plan de una cuenta: qué plan tuvo y entre qué fechas.
 * `to_ms` en null es el tramo VIGENTE. La tarifa se congela al abrirlo para poder
 * facturar el histórico aunque el plan desaparezca del catálogo; mientras el plan
 * exista, manda su ficha viva.
 */
export interface PlanPeriodRow {
  id: string;
  workspace_id: string;
  /** Plan del tramo. Null = la cuenta estuvo sin plan en ese intervalo. */
  plan_id: string | null;
  plan_name: string | null;
  price_cents: number | null;
  currency: string | null;
  interval: string | null;
  from_ms: number;
  to_ms: number | null;
  created_at: number;
}

export type InvoiceStatus = 'draft' | 'issued' | 'paid' | 'void';

/** Método de cobro de una factura. */
export type PaymentMethod = 'bank_transfer' | 'stripe' | 'card' | 'cash' | 'other';

/** Tipo de factura según la normativa española (RD 1619/2012). */
export type InvoiceType = 'normal' | 'simplificada' | 'rectificativa';

/**
 * Régimen de IVA de la operación. Determina si se repercute IVA o va exento/con
 * inversión del sujeto pasivo, y qué mención legal debe constar en la factura.
 */
/**
 * Causa de una rectificativa, con el código del libro registro: devolución, baja
 * o descuento (R1), factura impagada (R3, art. 80.cuatro LIVA) o error en los
 * datos (R4). R5 no se elige: es la que rectifica una simplificada.
 */
export type RectifyCause = 'R1' | 'R3' | 'R4';

export type VatRegime =
  | 'general'
  | 'exento_intracom_art25'
  | 'exento_export_art21'
  | 'inversion_sujeto_pasivo'
  | 'recargo_equivalencia'
  | 'exento_otros'
  | 'no_sujeto';

export interface InvoiceLine {
  label: string;
  kind: 'plan' | 'usage' | 'custom' | 'product' | 'subscription' | 'discount';
  qty: number;
  unitCents: number;
  amountCents: number;
  /**
   * Tipo de IVA (%) aplicado a esta línea. Permite facturas con varios tipos
   * (21/10/4/0). Si falta (líneas antiguas), se usa el tipo por defecto de la
   * factura al recomputar.
   */
  taxRate?: number;
  /**
   * Tipo de retención de IRPF (%) de esta línea. Permite facturas que mezclan
   * conceptos sujetos a retención (servicios profesionales) con otros que no
   * (hosting, licencias). Si falta (líneas antiguas), se usa el tipo por defecto
   * de la factura al recomputar.
   */
  irpfRate?: number;
  /** Tipo de recargo de equivalencia (%) de la línea, cuando aplica. */
  reRate?: number;
  /**
   * Cargo puntual del que nace la línea. Es el vínculo que permite devolver el
   * cargo a «pendiente» si se elimina su línea del borrador: sin él, quitar la
   * línea dejaba el cargo marcado como facturado en una factura que ya no lo
   * contiene, y no volvía a facturarse nunca.
   */
  chargeId?: string;
  /** Anualidad que cobra la línea (suscripción y vencimiento): constancia de que ya está facturada. `domain`: es de un dominio, y su impago no suspende la cuenta. */
  annualFee?: { subscriptionId: string; dueAt: number; domain?: boolean };
  /** Cuota fija del mes: de qué plan o suscripción es y lo que cuesta el mes entero, con su cantidad y su descuento y sin prorratear. Con él se ve si ha subido (`cargocuota.ts`). */
  monthlyFee?: { key: string; cents: number };
  /** Anualidad de un plan. */
  annualPlan?: boolean;
  /** No consta que el cliente la haya aceptado (un cargo o un cambio hecho a mano): la factura no se carga automáticamente. */
  noAceptada?: boolean;
  /** Premio de una invitación que descuenta la línea: constancia de cuánto se ha gastado de él. */
  recomendacionId?: string;
  /** Descuento de bienvenida de una invitación: el que lleva el anticipo no se repite en el resto. */
  invitacionId?: string;
}

/** Desglose de bases y cuotas por tipo impositivo (obligatorio si concurren varios tipos). */
export interface TaxBreakdownEntry {
  /** Tipo de IVA (%) de este grupo. */
  rate: number;
  /** Base imponible (céntimos) sumada de las líneas de este tipo. */
  base_cents: number;
  /** Cuota de IVA (céntimos), redondeada UNA vez sobre la base del tipo. */
  quota_cents: number;
  /** Tipo de recargo de equivalencia (%) del grupo, si aplica. */
  re_rate?: number;
  /** Cuota de recargo de equivalencia (céntimos), si aplica. */
  re_cents?: number;
}

export interface InvoiceRow {
  id: string;
  workspace_id: string;
  /** Serie de numeración a la que pertenece (FK invoice_series). null en borradores. */
  series_id: string | null;
  /** Número de factura, asignado al emitir (p. ej. «FRA-0001»). null en borradores. */
  number: string | null;
  /** Tipo de factura (normal/simplificada/rectificativa). */
  invoice_type: InvoiceType;
  /** Factura original que esta rectifica (solo si invoice_type='rectificativa'). */
  rectifies_invoice_id: string | null;
  /** Motivo de la rectificación. */
  rectify_reason: string | null;
  /** Causa para el libro registro. Null en las anteriores a la columna: cuentan como R1. */
  rectify_cause: RectifyCause | null;
  period_start: number;
  period_end: number;
  /** Fecha de la operación si difiere de la de expedición (issued_at). */
  operation_date: number | null;
  status: InvoiceStatus;
  currency: string;
  subtotal_cents: number;
  /** Impuesto (IVA) total: suma de las cuotas del desglose. */
  tax_cents: number;
  /** Tipo de IVA por defecto de la factura (para líneas sin tipo propio). */
  tax_rate: number;
  /** Desglose de bases y cuotas por tipo (JSON TaxBreakdownEntry[]). */
  tax_breakdown: string;
  /** Régimen de IVA de la operación. */
  vat_regime: VatRegime;
  /** Menciones legales derivadas del régimen (exención, inversión del sujeto pasivo…). */
  legal_mentions: string | null;
  /** Tipo de retención de IRPF (%), 0 = sin retención. */
  irpf_rate: number;
  /** Cuota de IRPF retenida (céntimos), se resta del total. */
  irpf_cents: number;
  total_cents: number;
  /** Líneas de la factura (JSON InvoiceLine[]). */
  lines: string;
  /** Nombre del plan en el momento de emitir (histórico). */
  plan_name: string | null;
  /** Datos fiscales del emisor congelados al emitir (JSON IssuerSnapshot). */
  issuer_snapshot: string | null;
  /** Nombre del destinatario congelado al emitir. */
  client_name: string | null;
  /** NIF del destinatario congelado al emitir. */
  client_tax_id: string | null;
  /** Domicilio del destinatario congelado al emitir. */
  client_address: string | null;
  /** País del destinatario (ISO alfa-2) congelado al emitir. */
  client_country: string | null;
  /**
   * Quién la creó: 'cycle' la generó la facturación del ciclo (su borrador es
   * sustituible por el definitivo), 'manual' la escribió el operador (intocable).
   */
  origin: 'cycle' | 'manual';
  /**
   * Vencimiento congelado al emitir (expedición + condiciones de pago de ese
   * momento). Null en facturas anteriores a la columna: entonces se recalcula con
   * el perfil vivo, como antes.
   */
  due_at: number | null;
  /** Método de cobro elegido/registrado. */
  payment_method: PaymentMethod | null;
  stripe_session_id: string | null;
  stripe_url: string | null;
  /**
   * Sesión de Checkout cerrada cuyo cobro aún no se ha conciliado (pago diferido
   * en curso o importe que no cuadra). Con valor no se ofrece pagar con tarjeta.
   */
  stripe_pending_session?: string | null;
  issued_at: number | null;
  paid_at: number | null;
  /** 1 una vez emitida: la factura es inmutable (solo se corrige con rectificativa). */
  locked: number;
  /** Área de clientes: cuándo avisó el cliente de que había hecho la transferencia (null = no avisó). */
  transfer_notified_at?: number | null;
  /** Último envío de la factura al cliente por correo que salió bien (null = no se ha enviado). */
  emailed_at?: number | null;
  notes: string | null;
  created_at: number;
}

/**
 * Serie de numeración correlativa por ejercicio (sustituye el contador global).
 * Las rectificativas usan obligatoriamente una serie propia (kind='rectificativa').
 */
export interface InvoiceSeriesRow {
  id: string;
  /** Código corto de la serie (p. ej. «FRA», «REC»). */
  code: string;
  /** Ejercicio fiscal; la numeración reinicia por año. */
  year: number;
  prefix: string;
  padding: number;
  /** Siguiente número correlativo a asignar. */
  next_seq: number;
  kind: 'ordinaria' | 'rectificativa' | 'simplificada';
  created_at: number;
}

/** Datos fiscales del emisor congelados en la factura al emitir. */
export interface IssuerSnapshot {
  /** Nombre comercial al emitir. Las facturas emitidas antes del campo no lo llevan. */
  tradeName?: string;
  companyName: string;
  taxId: string;
  address: string;
  email: string;
  phone: string;
}

/**
 * Perfil fiscal de la empresa que emite las facturas (nosotros). Se guarda como
 * JSON en `settings`. Las claves de Stripe se almacenan aparte y enmascaradas.
 */
export interface BillingProfile {
  /**
   * Nombre comercial (la marca, p. ej. «Nubimio»). Encabeza presupuestos y
   * facturas; debajo, en pequeño, van el titular, el NIF y la dirección, que
   * la ley exige. Vacío = el documento lo encabeza `companyName`, como antes.
   */
  tradeName: string;
  /** Nombre y apellidos o razón social del titular (el que exige la factura). */
  companyName: string;
  taxId: string;
  address: string;
  email: string;
  phone: string;
  currency: string;
  /** Tipo de IVA por defecto (%), 0 = sin impuesto. */
  vatRate: number;
  invoicePrefix: string;
  paymentTermsDays: number;
  /** Tipo de retención de IRPF (%) por defecto, 0 = no se aplica retención. */
  defaultIrpfRate: number;
  /**
   * Modo del sistema de facturación de cara a Verifactu: `verifactu` (con
   * remisión a la AEAT) o `no_verifactu` (con firma y conservación local).
   */
  sifMode: 'verifactu' | 'no_verifactu';
  /** Datos para transferencia bancaria. */
  iban: string;
  bic: string;
  bankName: string;
  /** Titular de la cuenta bancaria (Presupuestos y solicitudes). Vacío = `companyName`. */
  accountHolder: string;
  /** Pie de página de la factura (condiciones, agradecimiento…). */
  footer: string;
}

// ---------- facturación multimodular: catálogo, suscripciones y uso ----------

/** Categoría de un producto/servicio facturable. */
export type ProductCategory = 'web' | 'correo' | 'ia' | 'app' | 'hosting' | 'bbdd' | 'dominio' | 'soporte' | 'custom';

/** Modelo de precio de un producto del catálogo. */
export type BillingModel = 'flat_one_off' | 'subscription' | 'metered' | 'tiered';

/**
 * Medidor de uso. Los de infraestructura salen de `service_metrics_hourly`
 * (ya capturado); los lógicos/IA de `usage_meter_hourly` (ingesta por API).
 */
export type UsageMeter =
  | 'cpu_core_hour'
  | 'mem_gb_hour'
  /** Exceso sobre la cuota de una cuenta `ampliable` (núcleo·h y GB·h por encima, hora a hora). */
  | 'cpu_core_hour_overage'
  | 'mem_gb_hour_overage'
  | 'ai_tokens_in'
  | 'ai_tokens_cache_in'
  | 'ai_tokens_out'
  | 'ai_requests'
  | 'ai_bytes'
  | 'unit';

/** Producto/servicio facturable del catálogo (paralelo a `plans`). */
export interface ProductRow {
  id: string;
  name: string;
  slug: string;
  category: ProductCategory;
  billing_model: BillingModel;
  /** Precio unitario (céntimos) para flat/subscription/metered sin tramos. */
  price_cents: number;
  currency: string;
  /** Periodicidad de la suscripción (monthly/yearly), o one_off/metered. */
  interval: 'monthly' | 'yearly' | 'one_off' | 'metered';
  /** Unidad mostrada en la factura (p. ej. «mes», «1M tokens», «hora»). */
  unit: string;
  /** Nº de unidades del medidor por unidad de precio (p. ej. 1000000 → precio por 1M tokens). */
  unit_size: number;
  /** Medidor que tarifa el producto (solo billing_model='metered'/'tiered'). */
  meter: UsageMeter | null;
  /** Cómo se evalúan los tramos (billing_model='tiered'). */
  tier_mode: 'graduated' | 'volume' | null;
  tax_rate: number;
  irpf_rate: number;
  tax_exempt: number;
  /** Módulos que concede al contratarse (JSON array). */
  modules: string;
  description: string | null;
  active: number;
  archived: number;
  created_at: number;
  // Aprovisionamiento (ver `provision.ts`). Opcionales en el tipo porque las
  // columnas se añaden con `ensureProvisionSchema`; en la base siempre existen.
  /** Qué activa al contratarse (JSON `Provision`; `{"kind":"none"}` = nada). */
  provision?: string;
  /** 1 = se ofrece en el Área de clientes para ampliar servicios. */
  portal_offer?: number;
  /**
   * Meses desde la contratación hasta la primera cuota (solo productos de
   * cuota; 0 = desde el primer ciclo). La suscripción nace con `started_at` en
   * esa fecha, así que el ciclo no la cobra antes.
   */
  first_charge_months?: number;
  /**
   * Servicio al que pertenece («Solo correo Negocio»). Un producto tiene una sola
   * forma de cobro, así que un servicio con pago único y cuota son varios
   * productos: este nombre los une en el catálogo, los presupuestos y la ficha
   * del cliente. Null = el producto es un servicio por sí mismo.
   */
  service_group?: string | null;
  /** Buzones que da cada unidad mientras se paga su cuota (`buzonescontratados.ts`). 0 = ninguno. */
  mailboxes?: number;
  /** Producto con el que quien tiene este contrata un buzón más. Null = no se ofrece. */
  extra_mailbox_product_id?: string | null;
  /** Cuota: minutos de cambios incluidos al mes. Pago único: minutos que cubre (60 = tarifa de la hora de cambios). */
  change_minutes?: number;
}

/** Tramo de precio para productos con billing_model='tiered'. */
export interface PriceTierRow {
  id: string;
  product_id: string;
  /** Límite superior del tramo (unidades); null = último tramo (sin tope). */
  up_to: number | null;
  unit_cents: number;
  flat_cents: number;
  sort: number;
  created_at: number;
}

/** Suscripción/add-on recurrente de un workspace a un producto del catálogo. */
export interface SubscriptionRow {
  id: string;
  workspace_id: string;
  product_id: string;
  /** Servicio concreto al que se liga el add-on (opcional). */
  service_id: string | null;
  qty: number;
  /** Precio congelado al contratar (céntimos); null = sigue el catálogo. */
  unit_cents: number | null;
  currency: string;
  interval: 'monthly' | 'yearly';
  status: 'active' | 'paused' | 'cancelled';
  anchor_day: number;
  started_at: number;
  cancelled_at: number | null;
  /**
   * Momento del último cambio de estado. Es lo que permite prorratear una baja:
   * el corte masivo por impago cambia el estado sin escribir `cancelled_at`.
   */
  status_changed_at: number | null;
  /** Quién la pausó/canceló: 'dunning' (impago) o 'manual' (el operador). */
  paused_by: 'dunning' | 'manual' | null;
  created_at: number;
  /** Buzones que da cada unidad, copiados del producto al contratar. */
  mailboxes: number;
  /** Buzones que ya no se renuevan, porque se ha bajado la cantidad, y están pagados hasta `mailboxes_extra_until`. */
  mailboxes_extra: number;
  mailboxes_extra_until: number | null;
}

/** Cargo puntual pendiente de incluir en la próxima factura del ciclo. */
export interface PendingChargeRow {
  id: string;
  workspace_id: string;
  product_id: string | null;
  label: string;
  kind: 'product' | 'custom';
  qty: number;
  unit_cents: number;
  tax_rate: number;
  irpf_rate: number;
  status: 'pending' | 'invoiced' | 'cancelled';
  /** Sale de algo que el cliente ha contratado o aceptado (minutos, conversaciones del asistente), no de una persona de la administración. */
  aceptado?: number;
  /** Importe final ya pactado o con el descuento incorporado. */
  precio_final?: number;
  invoice_id: string | null;
  created_at: number;
}

/**
 * Clave de API por cuenta que abre EXCLUSIVAMENTE el proxy de IA (nunca el
 * panel). Se guarda hasheada; el secreto (`skai_…`) solo se muestra al crearla.
 * El prefijo NO empieza por `sky_` para que jamás se resuelva como token de panel.
 */
export interface WorkspaceApiKeyRow {
  id: string;
  workspace_id: string;
  name: string;
  key_hash: string;
  prefix: string;
  provider: string;
  /** Modelos permitidos (JSON array); [] = todos los del allowlist global del operador. */
  allowed_models: string;
  status: 'active' | 'suspended' | 'revoked';
  /** Quién la suspendió: 'dunning' (impago) o 'manual' (el operador). */
  suspended_by?: 'dunning' | 'manual' | null;
  /** Presupuesto mensual (céntimos); null = sin tope. Se aplica en la fase de límites. */
  budget_cents_month: number | null;
  /** Gasto acumulado del ciclo (contador cacheado; la verdad está en usage_meter_hourly). */
  spend_cents_cycle: number;
  cycle_anchor: number | null;
  rate_limit_rpm: number | null;
  last_used_at: number | null;
  expires_at: number | null;
  created_by: string | null;
  created_at: number;
  revoked_at: number | null;
  /** Proyecto al que pertenece una clave de «IA del proyecto»; null en las que crea una persona. */
  project_id?: string | null;
  /** Secreto cifrado de una clave de «IA del proyecto» (se entrega en cada despliegue). Nunca sale por la API. */
  secret_enc?: string | null;
  /** 1 = su consumo está incluido en el servicio contratado: se mide y gasta presupuesto, pero no se factura. */
  incluida?: number;
}

/** Coste del operador por modelo (micro-céntimos por millón de tokens). Para el margen. */
export interface AiModelPriceRow {
  model: string;
  cost_micros_in: number;
  cost_micros_cache: number;
  cost_micros_out: number;
  /** Margen objetivo sobre venta (%); guía el PVP sugerido = coste/(1−m/100). */
  margin_pct: number;
  currency: string;
  /** `auto` = lo mantiene la sincronización con la tarifa del proveedor; `manual` = lo fijó el operador y no se pisa. */
  source: 'auto' | 'manual';
  /** Última vez que la sincronización escribió este coste (null si nunca). */
  synced_at: number | null;
  updated_at: number;
  // Cobro por modelo (`cost_plus`) y segundo proveedor. Opcionales en el tipo por
  // la misma razón que en `WorkspaceRow`.
  /** `gemini` | `anthropic` | `openai`, derivado del nombre del modelo (`providerOf`). */
  provider?: string;
  /** Escritura de caché corta y larga (5 min y 1 h en Anthropic, 30 min y 12 h en OpenAI; micro-céntimos/Mtok); null = el recargo del proveedor sobre la entrada (1,25× y 2×; en OpenAI, 1,25× y 2,5×). */
  cost_micros_cache_write_5m?: number | null;
  cost_micros_cache_write_1h?: number | null;
  /** Tramo de contexto largo: a partir de cuántos tokens de entrada se aplica (null = sin tramo). */
  long_threshold_tokens?: number | null;
  long_cost_micros_in?: number | null;
  long_cost_micros_cache?: number | null;
  long_cost_micros_out?: number | null;
  long_cost_micros_cache_write_5m?: number | null;
  long_cost_micros_cache_write_1h?: number | null;
  /** Tarifa de origen (JSON: proveedor, fecha, USD/Mtok, cambio aplicado) y cuándo se cargó. */
  list_source?: string | null;
  list_loaded_at?: number | null;
}

/** Evento crudo de consumo (ingesta idempotente); alimenta `usage_meter_hourly`. */
export interface UsageEventRow {
  id: string;
  idempotency_key: string;
  subject_type: 'workspace' | 'service';
  subject_id: string;
  meter: string;
  quantity: number;
  product_id: string | null;
  ts: number;
  metadata: string | null;
}

export interface PasskeyRow {
  id: string;
  user_id: string;
  credential_id: string; // base64url
  public_key: string; // base64url
  counter: number;
  transports: string | null; // JSON array
  device_type: string | null;
  backed_up: number;
  rp_id: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

export interface ApiTokenRow {
  id: string;
  user_id: string;
  name: string;
  token_hash: string; // sha256 hex del token completo
  prefix: string; // primeros caracteres, para identificarlo en la UI
  created_at: number;
  last_used_at: number | null;
  expires_at: number | null;
}

/**
 * Proyecto con correo activado: su cliente en Mailway. No guarda credenciales;
 * todo se opera con el token de gestión global de Ajustes, y el vínculo es lo
 * que acota a qué cliente puede tocar cada proyecto.
 */
export interface MailwayLinkRow {
  project_id: string;
  client_id: string;
  client_name: string;
  created_by: string | null; // email de quien lo activó
  created_at: number;
  /**
   * 1 = vínculo anterior a compartir el cliente entre los proyectos de una
   * cuenta: las credenciales de envío con el nombre de antes (solo el slug del
   * servicio) que haya en el cliente son de este proyecto.
   */
  legacy_credentials: number;
}

/**
 * Estado de la renovación automática de la contraseña de aplicación SMTP de
 * un servicio (ver `mailwayrenovacion.ts`):
 * - `renewed`: la última renovación terminó; las variables tienen la nueva.
 * - `waiting`: hay que renovarla y se espera a que se pueda (servicio
 *   detenido, despliegue en curso, cuenta suspendida…), sin crear nada.
 * - `failed`: no se ha podido renovar; `reason` dice por qué.
 */
export type MailwayRenovacionStatus = 'renewed' | 'waiting' | 'failed';

export interface MailwayRenovacionRow {
  service_id: string;
  status: MailwayRenovacionStatus;
  /** Por qué espera o ha fallado (texto para la interfaz, sin secretos); null en `renewed`. */
  reason: string | null;
  /** Última renovación completada (variables escritas), aunque después haya fallado otra. */
  renewed_at: number | null;
  /** Contraseña de aplicación que creó esa renovación: la que tienen las variables. */
  app_password_id: string | null;
  /** Buzón de esa contraseña. */
  mailbox: string | null;
  /** Despliegue lanzado para aplicarla; null si el servicio no se había desplegado nunca. */
  deployment_id: string | null;
  /** Último intento o comprobación. */
  updated_at: number;
}

/**
 * Conector de GitHub ligado a un proyecto: un cliente conecta su propio token
 * para desplegar sus repos privados sin depender del token global del admin.
 * El token se necesita en claro para clonar; jamás se devuelve por la API.
 */
export interface GithubConnectorRow {
  id: string;
  project_id: string;
  name: string;
  token: string;
  gh_login: string;
  token_type: string;
  created_by: string; // email de quien lo conectó (auditoría y control del admin)
  created_at: number;
  last_used_at: number | null;
}

/**
 * Instalación de la GitHub App sobre una cuenta u organización. A diferencia
 * del conector con token personal, aquí NO se guarda ninguna credencial: el
 * token de clonado se emite bajo demanda y caduca en una hora, así que lo único
 * persistente es el número de instalación.
 *
 * `project_id` null = instalación global del administrador, visible desde todos
 * los proyectos. Con proyecto, solo desde ese (mismo modelo que los conectores).
 */
export interface GithubInstallationRow {
  id: string;
  installation_id: number;
  account_login: string;
  account_type: string;
  /** 'all' o 'selected': si la App ve toda la cuenta o solo los repos elegidos. */
  repo_selection: string;
  project_id: string | null;
  created_by: string;
  created_at: number;
  last_used_at: number | null;
  /** 1 si GitHub la tiene suspendida (la App sigue instalada pero sin acceso). */
  suspended: number;
}
