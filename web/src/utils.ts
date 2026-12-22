import { ContainerState, DeploymentStatus } from './types';

/* Secuencias ANSI CSI (colores de npm/docker build…): se limpian antes de pintar logs. */
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

export function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  const s = Math.floor(diff / 1000);
  if (s < 60) return 'hace unos segundos';
  const m = Math.floor(s / 60);
  if (m < 60) return `hace ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `hace ${h} h`;
  const d = Math.floor(h / 24);
  return `hace ${d} d`;
}

const NUM_FMT = new Map<number, Intl.NumberFormat>();
/**
 * Una cifra en español: «14,4», «0,58», sin ceros de relleno («1», no «1,0»).
 * Con `fijos`, los conserva: en una cifra que cambia en vivo, el ancho no baila.
 */
export function fmtNum(n: number, decimales = 2, fijos = false): string {
  const clave = fijos ? -1 - decimales : decimales;
  let f = NUM_FMT.get(clave);
  if (!f) {
    f = new Intl.NumberFormat('es', { maximumFractionDigits: decimales, minimumFractionDigits: fijos ? decimales : 0 });
    NUM_FMT.set(clave, f);
  }
  return f.format(n);
}

/** Un porcentaje con su espacio, que no se parte entre líneas: «99,9 %». */
export function fmtPct(pct: number, decimales = 0): string {
  return `${fmtNum(pct, decimales)}\u00a0%`;
}

export function fmtBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  // Acotado a [0, TB]: valores <1 B (p. ej. un caudal de red casi ocioso, 0,4 B/s)
  // daban un índice negativo → `units[-1]` = undefined y se pintaba «0,4 undefined».
  const i = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log2(bytes) / 10)));
  const value = bytes / 2 ** (10 * i);
  return `${fmtNum(value, value >= 100 ? 0 : 1)} ${units[i]}`;
}

export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

/** Caudal de red: bytes/s legibles (p. ej. «1,4 MB/s»). */
export function fmtRate(bytesPerSec: number): string {
  return `${fmtBytes(bytesPerSec)}/s`;
}

/** Núcleos en vivo, sin la unidad: más decimales cuanto menor es la cifra. */
export const fmtNucleos = (cores: number): string => fmtNum(cores, cores < 1 ? 2 : cores < 10 ? 1 : 0, true);

/**
 * CPU en núcleos, la unidad que sí se entiende: la convención de Docker usa
 * 100 = un núcleo, así que 250 % son 2,5 núcleos. Se muestra con el detalle
 * justo (más decimales cuando es una fracción pequeña).
 */
export function fmtCores(cpuPercent: number): string {
  const cores = cpuPercent / 100;
  return `${fmtNucleos(cores)} ${cores === 1 ? 'núcleo' : 'núcleos'}`;
}

/*
 * Formateadores reutilizados. `toLocaleString` y `new Intl.NumberFormat`
 * construyen un formateador nuevo en cada llamada, y estas funciones se
 * ejecutan por fila de tabla y por marca de eje en cada repintado: con cien
 * filas y una gráfica en vivo eran miles de instancias por segundo.
 */
const DATE_FMT = new Map<string, Intl.DateTimeFormat>();
function dateFmt(opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify(opts);
  let f = DATE_FMT.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat('es', opts);
    DATE_FMT.set(key, f);
  }
  return f;
}
/**
 * Para separar siempre los millares («1.585,10 €»), como en las facturas y los presupuestos.
 * `useGrouping: 'always'` es de ES2023 y los tipos de ES2020 solo admiten un booleano.
 */
export const MILLARES_SIEMPRE = { useGrouping: 'always' } as unknown as Intl.NumberFormatOptions;
const MONEY_FMT = new Map<string, Intl.NumberFormat>();

/** Etiqueta de eje temporal adaptada a la ventana (24 h → hora; días → fecha). */
export function fmtAxisTime(ts: number, hours: number): string {
  const d = new Date(ts);
  if (hours <= 24) return dateFmt({ hour: '2-digit', minute: '2-digit' }).format(d);
  if (hours <= 24 * 7) return dateFmt({ weekday: 'short', hour: '2-digit' }).format(d);
  return dateFmt({ day: '2-digit', month: '2-digit' }).format(d);
}

/** MB legibles (RAM/disco): reutiliza fmtBytes convirtiendo desde megabytes. */
export function fmtMb(mb: number): string {
  return fmtBytes(mb * 1024 * 1024);
}

/** Importe monetario a partir de céntimos (facturación). */
export function fmtMoney(cents: number, currency = 'EUR'): string {
  try {
    let f = MONEY_FMT.get(currency);
    if (!f) {
      // Los millares, siempre con punto («1.585,10 €»), como en las facturas y los presupuestos:
      // por defecto el español no los separa hasta las cinco cifras.
      f = new Intl.NumberFormat('es', { style: 'currency', currency, ...MILLARES_SIEMPRE });
      MONEY_FMT.set(currency, f);
    }
    return f.format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
}

/** Fecha corta (día/mes/año) para periodos de facturación. */
export function fmtDate(ts: number): string {
  return dateFmt({ day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(ts));
}

/** Fecha+hora completa para tooltips del histórico. */
export function fmtStamp(ts: number, hours: number): string {
  const d = new Date(ts);
  if (hours <= 24) return dateFmt({ hour: '2-digit', minute: '2-digit' }).format(d);
  if (hours <= 24 * 7) return dateFmt({ weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit' }).format(d);
  return dateFmt({ weekday: 'short', day: '2-digit', month: '2-digit' }).format(d);
}

export const STATE_LABEL: Record<ContainerState, string> = {
  running: 'Activo',
  restarting: 'Reiniciando',
  exited: 'Detenido',
  paused: 'Pausado',
  created: 'Creado',
  removing: 'Eliminando',
  dead: 'Inoperativo',
  not_created: 'Sin desplegar',
  unknown: 'Desconocido',
};

/** Tonos semánticos del StatusBadge unificado. */
export type Tone = 'ok' | 'warn' | 'err' | 'info' | 'neutral';

export const STATE_TONE: Record<ContainerState, Tone> = {
  running: 'ok',
  restarting: 'warn',
  exited: 'err',
  paused: 'warn',
  created: 'neutral',
  removing: 'warn',
  dead: 'err',
  not_created: 'neutral',
  unknown: 'neutral',
};

/** Estados transitorios: el dot del badge pulsa. */
export const STATE_PULSE: Partial<Record<ContainerState, boolean>> = {
  restarting: true,
  removing: true,
};

/**
 * Lo que de verdad se quiere saber de un servicio, en cinco casos: está en
 * pie, lo pararon adrede, se cayó, está cambiando, o no existe todavía.
 */
export type ServiceStatusKind = 'up' | 'stopped' | 'down' | 'transient' | 'none';

export interface ServiceStatus {
  kind: ServiceStatusKind;
  tone: Tone;
  label: string;
  pulse?: boolean;
  /** Matiz corto para un title o una línea secundaria («código 137»). */
  detail?: string;
}

/** Códigos de salida con nombre: el número solo no le dice nada a nadie. */
function explainExit(code: number | null | undefined): string | undefined {
  if (code === null || code === undefined) return undefined;
  if (code === 137) return 'sin memoria o terminado por el sistema (código 137)';
  if (code === 143) return 'detenido por SIGTERM (código 143)';
  if (code === 0) return 'finalizó sin error (código 0)';
  return `finalizó con código ${code}`;
}

/**
 * Docker solo dice «exited», y eso vale lo mismo para «lo paré yo» que para
 * «se murió». Con la marca de parada manual del servidor (o una salida limpia,
 * código 0) es una parada y va en gris; si no, es una caída y va en rojo.
 */
export function serviceStatus(
  state: ContainerState,
  runtime?: { exitCode?: number | null; stoppedAt?: number | null },
): ServiceStatus {
  switch (state) {
    case 'running':
      return { kind: 'up', tone: 'ok', label: 'Activo' };
    case 'restarting':
      return { kind: 'transient', tone: 'warn', label: 'Reiniciando', pulse: true };
    case 'removing':
      return { kind: 'transient', tone: 'warn', label: 'Eliminando', pulse: true };
    case 'paused':
      return { kind: 'stopped', tone: 'warn', label: 'Pausado' };
    case 'created':
      return { kind: 'stopped', tone: 'neutral', label: 'Creado', detail: 'todavía no se ha iniciado' };
    case 'exited': {
      const manual = !!runtime?.stoppedAt || runtime?.exitCode === 0;
      if (manual) {
        return {
          kind: 'stopped',
          tone: 'neutral',
          label: 'Detenido',
          detail: runtime?.stoppedAt ? 'desde el panel' : explainExit(runtime?.exitCode),
        };
      }
      return { kind: 'down', tone: 'err', label: 'Interrumpido', detail: explainExit(runtime?.exitCode) };
    }
    case 'dead':
      return { kind: 'down', tone: 'err', label: 'Interrumpido', detail: explainExit(runtime?.exitCode) };
    case 'not_created':
      return { kind: 'none', tone: 'neutral', label: 'Sin desplegar' };
    default:
      return { kind: 'none', tone: 'neutral', label: 'Desconocido' };
  }
}

export const DEPLOY_STATUS_LABEL: Record<DeploymentStatus, string> = {
  queued: 'En cola',
  building: 'Construyendo',
  deploying: 'Desplegando',
  success: 'Completado',
  failed: 'Fallido',
  canceled: 'Cancelado',
};

/** De dónde vino el despliegue. Compartido: lo pintan el historial y la rejilla. */
export const DEPLOY_TRIGGER_LABEL: Record<string, string> = {
  initial: 'creación',
  manual: 'manual',
  webhook: 'push',
  autodeploy: 'automático',
  rollback: 'reversión',
  import: 'importación',
  mailway: 'correo',
  mailway_renovacion: 'renovación del correo',
  reintento: 'reintento tras reinicio',
  'cambio-de-dominio': 'cambio de dominio',
  'red-de-borde': 'cambio de red',
  publicacion: 'publicación',
  credenciales: 'subida con credenciales',
  ia: 'IA del proyecto',
};

export function isActiveDeploy(status: DeploymentStatus): boolean {
  return status === 'queued' || status === 'building' || status === 'deploying';
}

export type Severity = 'critical' | 'warning' | 'info';

export const SEVERITY_LABEL: Record<Severity, string> = {
  critical: 'Crítico',
  warning: 'Advertencia',
  info: 'Información',
};

export const SEVERITY_TONE: Record<Severity, Tone> = {
  critical: 'err',
  warning: 'warn',
  info: 'info',
};

/** Los tipos de alerta que crea el servidor. El panel de Nubimio lleva los mismos (`alojamiento.ts`). */
const TIPO_ALERTA: Record<string, string> = {
  service_down: 'Servicio interrumpido',
  crash_loop: 'Bucle de reinicios',
  cpu_high: 'CPU alta',
  mem_high: 'Memoria alta',
  deploy_failed: 'Despliegue fallido',
  backup_failed: 'Copia de seguridad fallida',
  system_backup_failed: 'Copia de seguridad del panel fallida',
  copias_externas_atrasadas: 'Copias externas atrasadas',
  copias_externas_fallidas: 'Copia externa fallida',
  db_integrity: 'Base de datos del panel dañada',
  secret_unreadable: 'Claves de Ajustes ilegibles',
  portal_mail_failed: 'Correo a un cliente sin enviar',
  disk_quota: 'Espacio asignado superado',
  disk_quota_soon: 'Espacio asignado al 90 %',
  host_disk: 'Disco del servidor casi lleno',
  mail_password_renewed: 'Contraseña de aplicación renovada',
  mail_password_renewal_failed: 'Contraseña de aplicación sin renovar',
  deploy_interrupted: 'Despliegue interrumpido',
  autodeploy_failing: 'Despliegue automático sin funcionar',
  mail_login_deploy_failed: 'Servicio sin poder enviar correo',
  negocio: 'Aviso de negocio',
  quote_accepted: 'Presupuesto aceptado',
  quote_confirmation_failed: 'Confirmación de un presupuesto sin enviar',
  quote_rejected: 'Presupuesto rechazado',
  quote_changes_requested: 'Cambios solicitados en un presupuesto',
  quote_transfer_notified: 'Transferencia comunicada por el cliente',
  quote_provision_failed: 'Activación fallida',
  request_new: 'Solicitud nueva',
  portal_invoice_transfer_notified: 'Transferencia comunicada por el cliente',
  invoice_auto_issued: 'Factura emitida',
  invoice_email_failed: 'Factura sin enviar',
  ws_invoice_overdue: 'Factura vencida',
  ws_ai_suspended: 'Servicio suspendido por impago',
  ws_cancelled: 'Cuenta cancelada por impago',
  ws_cancelled_paid: 'Pago de una cuenta cancelada',
  ws_reactivated: 'Cuenta reactivada',
  server_down: 'Servidor sin respuesta',
  pendiente_disco: 'Disco del servidor',
  pendiente_correo_fallido: 'Correo sin entregar',
  pendiente_ia_tope: 'Límite de IA del cliente',
  pendiente_ia_modelo_sin_precio: 'Modelo de IA sin precio',
  pendiente_ciclo_error: 'Ciclo de facturación',
  pendiente_activacion_pendiente: 'Activación en espera',
  env_imported: 'Variables importadas del repositorio',
  red_borde: 'Red de la web sin preparar',
  red_borde_sin_aislar: 'Servicio en la red compartida',
  proxy_no_reconocido: 'Proxy no reconocido',
  registros_contenedores: 'Registros sin recortar',
  medidor: 'Analítica de las webs',
  sistema: 'Aviso del sistema',
  alta_web: 'Alta web detenida',
  alta_contenidos: 'Contenidos recibidos para una web',
  encargo_web_bloqueado: 'Encargo web bloqueado',
  captacion_respuesta: 'Respuestas de los negocios',
  captacion_buzon_sin_leer: 'Buzón sin leer',
  aviso_sin_correo: 'Aviso sin enviar por correo',
  captacion_rebote: 'Propuesta devuelta',
  dondominio_saldo: 'Saldo de Dondominio',
  overdue_held: 'Impago sin aviso enviado',
  overdue_notice_failed: 'Aviso de impago sin enviar',
  overdue_unconfirmed: 'Impago con un pago por confirmar',
  dunning_cut_failed: 'Suspensión por impago fallida',
  billing_plan_currency_mixed: 'Cambio de divisa en un plan',
  invoice_archive_failed: 'Paquete de facturas fallido',
  plazos_facturas: 'Facturas con el plazo cumplido',
  plazos_gastos: 'Gastos con el plazo cumplido',
  quote_start_failed: 'Servicios sin iniciar',
  quote_unpaid_held: 'Pedidos sin pagar',
  quote_paid_after_cancel: 'Pago de un pedido cancelado',
  quote_paid_invoice_mismatch: 'Factura distinta de lo cobrado',
  quote_alta_extra_tardio: 'Cobro de un dominio fuera de plazo',
  recomendacion_anulada: 'Recomendación anulada',
  legal_emisor: 'Datos del titular cambiados',
  legal_version: 'Versión nueva del contrato',
  internal_document_expiring: 'Documento interno próximo a vencer',
  portal_document_review: 'Documento firmado por revisar',
  portal_document_rejected: 'Documento rechazado por el cliente',
  portal_document_copy_failed: 'Copia del documento sin enviar',
  portal_assistant_notice_failed: 'Aviso del asistente sin enviar',
  ia_tope_total: 'Límite total de IA',
  qonto_lectura_fallida: 'Ingresos de Qonto sin leer',
  qonto_sin_referencia: 'Transferencia sin número de factura',
  stripe_cobro_duplicado: 'Posible cobro duplicado',
  stripe_cuadre_pendiente: 'Cobro sin comisión conocida',
  stripe_importe_descuadrado: 'Cobro con importe distinto',
  stripe_ingreso_fallido: 'Ingreso de Stripe fallido',
  stripe_modo_distinto: 'Aviso de Stripe en un modo distinto',
  stripe_pago_de_prueba: 'Pago de prueba en una factura real',
  stripe_pago_factura_anulada: 'Cobro de una factura anulada',
  stripe_pago_huerfano: 'Cobro sin factura asociada',
  quote_unpaid_cancelled: 'Pedido cancelado por falta de pago',
  stripe_devolucion: 'Devolución en Stripe',
  stripe_disputa: 'Cobro disputado',
  stripe_saldo_sin_aplicar: 'Saldo de Stripe sin aplicar',
  stripe_transferencia_incompleta: 'Transferencia incompleta',
};

/** El tipo de una alerta en palabras. Uno sin texto se llama «Aviso»: nunca se enseña su nombre interno. */
export const tipoAlerta = (type: string): string => TIPO_ALERTA[type] ?? 'Aviso';

export const AUDIT_ACTION_LABEL: Record<string, string> = {
  setup: 'Cuenta creada',
  login: 'Inicio de sesión',
  login_failed: 'Inicio de sesión fallido',
  login_blocked: 'Inicio de sesión bloqueado (límite de intentos)',
  logout: 'Cierre de sesión',
  password_changed: 'Contraseña cambiada',
  sessions_rotated: 'Sesiones invalidadas',
  project_created: 'Proyecto creado',
  project_updated: 'Proyecto actualizado',
  project_deleted: 'Proyecto eliminado',
  project_vars_updated: 'Variables compartidas actualizadas',
  service_created: 'Servicio creado',
  service_updated: 'Servicio actualizado',
  service_deleted: 'Servicio eliminado',
  service_analitica: 'Analítica completa de una web cambiada',
  analitica_descargada: 'Visitas de una web descargadas',
  analitica_visitante_consultado: 'Datos de un visitante consultados',
  analitica_visitante_borrado: 'Recorridos de un visitante eliminados',
  service_deploy: 'Despliegue manual',
  service_rollback: 'Vuelta a una versión anterior',
  service_start: 'Servicio iniciado',
  service_stop: 'Servicio detenido',
  service_restart: 'Servicio reiniciado',
  service_stop_command: 'Comando al parar modificado',
  swap_leftovers_cleaned: 'Restos de despliegues interrumpidos retirados',
  service_env_updated: 'Variables actualizadas',
  price_lowered: 'Cobro reducido',
  settings_updated: 'Ajustes globales cambiados',
  webhook_push: 'Push recibido (webhook)',
  autodeploy: 'Despliegue automático (commit nuevo)',
  server_started: 'Servidor iniciado',
  railway_import: 'Proyecto importado de Railway',
  data_migration_started: 'Copia de datos iniciada',
  data_migration_canceled: 'Copia de datos cancelada',
  github_app_created: 'GitHub App conectada',
  github_app_disconnected: 'GitHub App desenlazada',
  github_app_webhook_updated: 'URL del webhook de la GitHub App actualizada',
  github_installation_connected: 'Cuenta de GitHub conectada',
  github_installation_removed: 'Cuenta de GitHub desconectada',
  github_installation_deleted: 'Instalación de GitHub eliminada en GitHub',
  github_installation_suspended: 'Instalación de GitHub suspendida/reactivada',
  deployment_canceled: 'Despliegue cancelado',
  project_deploy_all: 'Despliegue de todo el proyecto',
  service_exec: 'Comando ejecutado en contenedor',
  backup_created: 'Copia de seguridad creada',
  backup_downloaded: 'Copia de seguridad descargada',
  backup_restored: 'Copia de seguridad restaurada',
  backup_deleted: 'Copia de seguridad eliminada',
  system_backup_created: 'Copia de seguridad del panel creada',
  system_backup_downloaded: 'Copia de seguridad del panel descargada',
  system_backup_deleted: 'Copia de seguridad del panel eliminada',
  copias_externas_peticion: 'Petición de copias externas enviada al servidor',
  orden_servidor: 'Orden de actualizar o reiniciar enviada al servidor',
  copias_externas_configuracion: 'Destino de las copias externas configurado',
  copias_externas_ajustes: 'Ajustes de las copias externas cambiados',
  copias_externas_kit_descargado: 'Kit de copias externas descargado',
  copias_externas_kit_eliminado: 'Kit de copias externas eliminado',
  server_ip_repointed: 'IP del servidor y DNS cambiados tras restaurar',
  db_integrity_failed: 'Comprobación de integridad de la base de datos del panel fallida',
  system_prune: 'Espacio liberado (prune)',
  registros_recortados: 'Registros antiguos eliminados',
  registros_recorte_activado: 'Eliminación de registros antiguos activada',
  registros_recorte_desactivado: 'Eliminación de registros antiguos desactivada',
  orphan_volume_deleted: 'Volumen sin proyecto eliminado',
  orphan_backup_deleted: 'Copias de seguridad sin proyecto eliminadas',
  db_query: 'Consulta en base de datos',
  file_downloaded: 'Archivo descargado del contenedor',
  file_uploaded: 'Archivo subido al contenedor',
  file_deleted: 'Archivo/carpeta eliminado del contenedor',
  site_uploaded: 'Archivo subido a la web',
  site_zip_uploaded: 'ZIP subido a la web',
  site_deleted: 'Archivo o carpeta eliminado de la web',
  site_moved: 'Archivo o carpeta movido en la web',
  site_downloaded: 'Web descargada en un ZIP',
  site_published: 'Web publicada',
  site_access_created: 'Credenciales de la web creadas',
  site_access_rotated: 'Contraseña de la web renovada',
  site_access_revoked: 'Credenciales de la web retiradas',
  file_mkdir: 'Carpeta creada en el contenedor',
  status_page_updated: 'Página de estado actualizada',
  status_page_rotated: 'Enlace de página de estado rotado',
  mailway_config_updated: 'Conexión con Mailway modificada',
  mailway_linked: 'Correo activado en el proyecto',
  mailway_link_restored: 'Vínculo de correo recuperado',
  mailway_unlinked: 'Correo desactivado en el proyecto',
  mailway_domain_added: 'Dominio de correo añadido',
  mailway_dns_applied: 'Registros DNS de correo aplicados en Cloudflare',
  mailway_dns_undone: 'Último cambio DNS de correo deshecho en Cloudflare',
  mailway_host_released: 'Nombre anterior de Mailway liberado',
  cloudflare_dns_replaced: 'Registro de la web reemplazado en Cloudflare',
  cloudflare_dns_restored: 'Registros anteriores de la web restaurados en Cloudflare',
  mailway_webmail_created: 'Webmail con el dominio del cliente configurado',
  mailway_webmail_dns_applied: 'Registro DNS del webmail creado en Cloudflare',
  mailway_webmail_primary: 'Webmail principal del cliente de correo modificado',
  mailway_webmail_automatico: 'Webmail automático del cliente de correo activado o desactivado',
  mailway_invite_created: 'Enlace de configuración inicial creado',
  mailway_invite_viewed: 'Enlace de configuración inicial consultado',
  mailway_invite_revoked: 'Enlace de configuración inicial revocado',
  mailway_client_renamed: 'Cliente de correo renombrado como su cuenta',
  mailway_client_rename_failed: 'No se ha podido renombrar el cliente de correo de la cuenta',
  mailway_client_shared: 'Cliente de correo del proyecto convertido en el de su cuenta',
  mailway_client_kept: 'Proyecto con su propio cliente de correo (la cuenta ya tenía otro)',
  mailway_client_released: 'Cliente de correo de una cuenta eliminada liberado',
  mailway_client_release_failed: 'No se ha podido liberar el cliente de correo de una cuenta eliminada',
  mailway_mailbox_created: 'Buzón creado',
  mailway_mailbox_password_reset: 'Contraseña de buzón restablecida',
  mailway_mailbox_deleted: 'Buzón eliminado',
  mailway_setup_link_created: 'Enlace de configuración de buzón creado',
  mailway_service_connected: 'Correo conectado a un servicio',
  mailway_disconnected: 'Mailway desconectado',
  mailway_app_password_revoked: 'Contraseña de aplicación revocada',
  mailway_app_password_renewed: 'Contraseña de aplicación renovada automáticamente',
  mailway_api_key_revoked: 'Clave de API de correo revocada',
  mailway_mailbox_login_updated: 'Usuario de un buzón actualizado (cambio de dominio)',
  domain_migration_created: 'Cambio de dominio preparado',
  domain_migration_switched: 'Cambio de dominio: paso al dominio nuevo',
  domain_migration_rolled_back: 'Cambio de dominio: vuelta al dominio anterior',
  domain_migration_cancelled: 'Cambio de dominio cancelado',
  domain_migration_retired: 'Cambio de dominio: dominio anterior dado de baja',
  domain_migration_finished: 'Cambio de dominio terminado (solo la web)',
  domain_migration_interrupted: 'Cambio de dominio interrumpido por un reinicio',
  domain_migration_mx_changed: 'Cambio de dominio: MX del dominio nuevo cambiado en Cloudflare',
  domain_migration_service_retried: 'Cambio de dominio: despliegue de un servicio reintentado',
  domain_migration_host_mode: 'Cambio de dominio: nombre anterior servido o redirigido',
  domain_redirects_removed: 'Redirecciones del dominio anterior retiradas',
  service_env_replaced: 'Variables cambiadas por un cambio de dominio',
};

/**
 * La URL si se puede usar como enlace (http o https); si no, null. Las
 * direcciones que llegan de servicios externos (Mailway) se pintan en `href`,
 * y un `javascript:` se ejecutaría con la sesión del panel al pulsarlo.
 */
export function safeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

export function fmtDateTime(ts: number): string {
  return dateFmt({ day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
}

/** Detección de macOS / iOS para adaptar atajos de teclado (⌘ vs Ctrl) */
export const isMac =
  typeof navigator !== 'undefined' &&
  Boolean(
    /Mac|iPhone|iPod|iPad/i.test(
      (navigator as any).userAgentData?.platform || navigator.platform || navigator.userAgent,
    ),
  );

/** Etiqueta de la paleta de comandos: ⌘K en Mac, Ctrl+K en Windows/Linux */
export const CMD_K_LABEL = isMac ? '⌘K' : 'Ctrl+K';

/** Etiqueta de ejecutar consulta: ⌘↵ en Mac, Ctrl+↵ en Windows/Linux */
export const CMD_ENTER_LABEL = isMac ? '⌘↵' : 'Ctrl+↵';

/**
 * Vacíos compartidos para `datos ?? EMPTY_LIST` mientras una consulta carga: un
 * `[]` o `{}` literal en el cuerpo del componente es un objeto nuevo en cada
 * render y obliga a recalcular todos los `useMemo` que dependan de él.
 */
export const EMPTY_LIST: never[] = [];
export const EMPTY_RECORD: Record<string, never> = {};

/**
 * ¿Tiene el objeto esta clave PROPIA? `clave in obj` consulta también la cadena
 * de prototipos: una variable llamada `constructor` o `toString` contaba como
 * presente aunque se hubiera borrado, y no llegaba a eliminarse.
 */
export function tieneClave(obj: object, clave: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, clave);
}

/**
 * Directorio raíz de un servicio como lo guarda el servidor (`normalizeRootDir`
 * en `server/src/paths.ts`): «/» es la raíz y «/apps/api/» es «apps/api».
 * `undefined` es la raíz del repositorio; null, una ruta que se sale de él.
 */
export function normalizarRootDir(raw: string): string | undefined | null {
  const partes: string[] = [];
  for (const parte of raw.trim().replace(/\\/g, '/').split('/')) {
    if (parte === '' || parte === '.') continue;
    if (parte === '..') {
      if (partes.length === 0) return null;
      partes.pop();
      continue;
    }
    partes.push(parte);
  }
  return partes.length > 0 ? partes.join('/') : undefined;
}

/**
 * Aviso bajo el campo «Directorio raíz»: qué directorio se usará si lo escrito
 * no está ya en su forma canónica, o el error si se sale del repositorio. null
 * si no hay nada que añadir a la pista del campo.
 */
export function avisoRootDir(raw: string): { hint?: string; error?: string } | null {
  const escrito = raw.trim();
  if (!escrito) return null;
  const rel = normalizarRootDir(escrito);
  if (rel === null) return { error: 'El directorio raíz debe estar dentro del repositorio.' };
  if (rel === undefined) return escrito === '.' ? null : { hint: 'Se usará la raíz del repositorio.' };
  return rel === escrito ? null : { hint: `Se usará «${rel}».` };
}

/**
 * `owner/repo` a partir de lo que alguien escribe o pega: el atajo, la URL de
 * GitHub (con o sin `.git`, con o sin barra final) o null si no se reconoce.
 */
export function parseRepoInput(raw: string): string | null {
  const t = raw.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const direct = /^([\w.-]+)\/([\w.-]+)$/.exec(t);
  if (direct) return `${direct[1]}/${direct[2]}`;
  const url = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)/i.exec(t);
  return url ? `${url[1]}/${url[2]}` : null;
}

/**
 * Copia texto al portapapeles y dice si lo ha conseguido.
 *
 * La API moderna solo existe en contextos seguros (HTTPS o localhost). Un
 * panel auto-alojado que se abre por IP en la red local no lo es, y ahí
 * `navigator.clipboard` ni siquiera existe: el botón de copiar fallaba con una
 * excepción antes de llegar al `catch` y parecía no hacer nada. En ese caso se
 * recurre al método clásico (área de texto oculta + `execCommand`), que sigue
 * funcionando en HTTP. Debe llamarse dentro del gesto del usuario.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* permiso denegado: se prueba el método clásico */
    }
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '0';
    area.style.width = '1px';
    area.style.height = '1px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/** Respuesta de Detener y Reiniciar (`POST /services/:id/stop` y `/restart`). */
export interface RespuestaParada {
  /** Copias que no terminaron con SIGTERM a tiempo y se detuvieron con SIGKILL. */
  forced?: string[];
  /** Alguna se creó sin el init que llevan las copias nuevas. */
  initOnRedeploy?: boolean;
}

/**
 * Para una parada forzada de una copia creada sin init: no la arregla la
 * aplicación, sino volver a desplegar una vez.
 */
export const AVISO_INIT_REDESPLEGAR =
  'Vuelve a desplegar el servicio una vez: las copias nuevas incluyen un init que entrega SIGTERM a la aplicación, y Detener y Reiniciar son inmediatos.';

/** Aviso de Reiniciar en las listas (Monitor, Sitios): «reiniciado», o por qué ha tardado. */
export function avisoReinicio(r: RespuestaParada | undefined): { texto: string; tono: 'ok' | 'info' } {
  if (r?.initOnRedeploy) {
    return {
      texto: `Servicio reiniciado. No terminó con SIGTERM y se detuvo con SIGKILL al agotar la gracia. ${AVISO_INIT_REDESPLEGAR}`,
      tono: 'info',
    };
  }
  return { texto: 'Servicio reiniciado', tono: 'ok' };
}
