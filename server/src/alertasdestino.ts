/**
 * Adónde lleva cada alerta: la pantalla donde se arregla. Lo usan la página de
 * alertas, la campana y «Pendiente», para que la misma alerta lleve siempre al
 * mismo sitio. Un tipo nuevo se apunta aquí (`alertas-destino.test.ts` lo exige).
 */
import { enlaceDeConexion } from './conexiones';
import { negocioGet } from './db';
import { AlertRow } from './types';

type Alerta = Pick<AlertRow, 'type' | 'dedupe_key' | 'service_id' | 'project_id'> & { workspace_id?: string | null; resolved_at?: number | null };

/** La clave ya dice de qué ficha habla la alerta: se abre esa y no la cuenta entera. */
const POR_CLAVE: [clave: RegExp, enlace: (id: string) => string][] = [
  [/^(?:quote|recomendacion_anulada):([^:]+)/, (id) => `/quotes/${id}`],
  [/^request:([^:]+)/, (id) => `/requests?id=${id}`],
  [/^aprobacion:([^:]+)/, (id) => `/approvals?id=${id}`],
  [/^encargo_web:([^:]+)/, (id) => `/custom-webs?id=${id}`],
];

/** Pestaña del servicio en la que se ve la causa; las demás abren la primera. */
const PESTANA_DEL_SERVICIO: Record<string, string> = {
  backup_failed: 'backups',
  cpu_high: 'metrics',
  crash_loop: 'logs',
  env_imported: 'variables',
  mem_high: 'metrics',
  service_down: 'logs',
};

const POR_TIPO: Record<string, string> = {
  ai_lifecycle: '/accounting?tab=ia#cambios-modelo',
  ai_lifecycle_source: '/accounting?tab=ia#gateway',
  resumen_diario: '/settings#correo',
  whatsapp_envio_incierto: '/whatsapp',
  whatsapp_avisos_en_espera: '/whatsapp',
  whatsapp_peticion: '/whatsapp',
  aviso_sin_correo: '/settings#correo',
  captacion_buzon_sin_leer: '/client-area#buzones',
  captacion_automaticos: '/client-area#buzones',
  captacion_rebote: '/client-area#buzones',
  captacion_respuesta: '/client-area#buzones',
  copias_externas_atrasadas: '/settings#copias-externas',
  copias_externas_contrasena: '/settings#copias-externas',
  copias_externas_fallidas: '/settings#copias-externas',
  // Se arreglan en Mailway: el salto abre su panel con la misma cuenta.
  correo_incidencia: '/cuenta/mailway',
  db_integrity: '/settings#copias-panel',
  dondominio_saldo: '/settings#dominios',
  // El panel de Nubimio cambia este enlace por el de su página, donde se reanuda.
  envio_comercial: '/client-area#envio-comercial',
  host_disk: '/monitor',
  ia_interna: '/accounting?tab=ia#ia-interna',
  ia_sin_sesion: '/accounting?tab=ia',
  cambio_sin_sesion: '/security',
  cobro_destino: '/accounting?tab=ajustes#banco',
  por_aprobar: '/approvals',
  ia_tope_total: '/accounting?tab=ia#proveedores',
  invoice_archive_failed: '/accounting?tab=facturas',
  legal_emisor: '/client-area#documentos-legales',
  legal_version: '/client-area#documentos-legales',
  plazos_facturas: '/accounting?tab=facturas',
  plazos_gastos: '/accounting',
  portal_access_limit: '/client-area#portal',
  portal_mail_failed: '/settings#correo',
  quote_paid_after_cancel: '/accounting?tab=ajustes#qonto',
  quote_unpaid_held: '/quotes',
  red_borde_sin_aislar: '/settings#aislamiento-red',
  registros_contenedores: '/settings#registros-contenedores',
  resenas: '/settings#resenas-google',
  secret_unreadable: '/connections',
  // Hoy, solo el tope de lectura del correo de los agentes.
  security: '/client-area#buzones',
  server_down: '/network',
  // El aviso con su botón sale en todas las páginas.
  servidor_en_espera: '/',
  // Las supresiones de datos.
  sistema: '/client-area#certificados',
  solicitud_imagenes: '/requests',
  whatsapp_archivos: '/whatsapp',
  scheduler_task: '/monitor',
  system_backup_failed: '/settings#copias-panel',
  traefik_parado: '/monitor',
  tras_reinicio: '/monitor',
};

/** En la ficha de la cuenta, lo del dinero está en «Facturación» y las altas, en «Actividad». */
function pestanaDeLaCuenta(type: string): string {
  if (/^(ws|invoice|portal_invoice|overdue|dunning|stripe|qonto|billing)_/.test(type) || type === 'quote_alta_extra_tardio') return '?tab=facturacion';
  if (/^(alta|quote)_/.test(type)) return '?tab=actividad';
  return '';
}

/** La cuenta de un alta: sus contenidos se avisan sin cuenta porque el propietario no debe ver ese aviso. */
const cuentaDelAlta = (clave: string | null): string | null =>
  (clave?.startsWith('alta:contenidos:') && negocioGet<{ workspace_id: string }>('SELECT workspace_id FROM altas_web WHERE id = ?', clave.slice('alta:contenidos:'.length))?.workspace_id) || null;

/** Null si no se arregla en ninguna pantalla del panel: la propia alerta dice qué hacer en el servidor. */
export function destinoDeAlerta(a: Alerta): string | null {
  if (a.project_id) {
    const pestana = PESTANA_DEL_SERVICIO[a.type];
    return `/projects/${a.project_id}${a.service_id ? `?s=${a.service_id}${pestana ? `&tab=${pestana}` : ''}` : ''}`;
  }
  if (a.type === 'conexion') return enlaceDeConexion(a.dedupe_key) ?? '/connections';
  for (const [clave, enlace] of POR_CLAVE) {
    const id = clave.exec(a.dedupe_key ?? '')?.[1];
    if (id) return enlace(id);
  }
  const cuenta = a.workspace_id ?? cuentaDelAlta(a.dedupe_key);
  if (cuenta) return `/workspaces/${cuenta}${pestanaDeLaCuenta(a.type)}`;
  // En «Pendiente» solo sigue mientras no se resuelva.
  if (a.type.startsWith('pendiente_')) return a.resolved_at ? null : '/';
  if (a.type.startsWith('stripe_')) return '/accounting?tab=ajustes#stripe';
  if (a.type.startsWith('qonto_')) return '/accounting?tab=ajustes#qonto';
  // Los precios que han cambiado fuera del catálogo o bajan un cobro.
  if (a.dedupe_key?.startsWith('precios:')) return '/catalog';
  return POR_TIPO[a.type] ?? null;
}
