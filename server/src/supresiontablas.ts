/**
 * Qué hace la supresión (`supresion.ts`) con cada tabla que lleva
 * `workspace_id`. `server/test/supresion-tablas.test.ts` exige que estén todas:
 * una tabla nueva con datos de una cuenta no se puede añadir sin decidir aquí
 * qué pasa con ella cuando el cliente pide que se supriman (Arquitecto).
 */
export type Destino = 'se_borra' | 'se_vacia' | 'se_conserva';

export const DESTINO_DE_TABLAS: Readonly<Record<string, readonly [Destino, string]>> = {
  // Personas, accesos y conversaciones.
  site_access_aceptaciones: ['se_conserva', 'Aceptación del aviso de riesgo sobre los archivos de la web: prueba, 5 años como el contrato'],
  users: ['se_borra', 'Con sus sesiones, llaves y códigos'],
  portal_login_tokens: ['se_borra', 'Enlaces de acceso'],
  sso_tickets: ['se_borra', 'Saltos de un solo uso'],
  sms_envios: ['se_borra', 'Números a los que se envió un código'],
  sms_moviles: ['se_borra', 'Móvil verificado'],
  whatsapp_numbers: ['se_borra', 'Números verificados'],
  whatsapp_verifications: ['se_borra', 'Códigos y números por verificar'],
  whatsapp_acciones: ['se_borra', 'Acciones pendientes del bot'],
  whatsapp_conversations: ['se_borra', 'Con sus mensajes'],
  whatsapp_notas: ['se_borra', 'Notas del equipo sobre la conversación, también si el número es ya de otra cuenta'],
  whatsapp_tramos: ['se_borra', 'Lo hablado desde un número que ya no tiene, con sus mensajes'],
  workspace_api_keys: ['se_borra', 'Claves de IA'],
  alojamiento_keys: ['se_borra', 'Claves de alojamiento'],
  traslados_entrada: ['se_borra', 'Dominios que traía de otro proveedor'],
  traslados_preparados: ['se_borra', 'Traslados que empezó a preparar'],
  traslados_dns: ['se_borra', 'Servidores DNS de los dominios que traía, con la copia de sus registros'],
  recomendaciones: ['se_borra', 'También si es el recomendado; un premio ya concedido queda sin decir de quién vino'],
  recomendaciones_codigos: ['se_borra', 'Código para recomendar'],
  avisos_buzon: ['se_borra', 'Avisos de buzón casi lleno'],
  buzones_cuenta: ['se_borra', 'Buzones contratados y creados'],
  avisos_por_enviar: ['se_borra', 'Avisos a la administración cuyo correo aún no ha salido'],
  alerts: ['se_borra', 'Avisos con el nombre de la cuenta'],
  projects: ['se_borra', 'Con sus servicios, volúmenes, bases y copias'],
  alta_contenidos: ['se_borra', 'Fotografías y textos de su web, con sus ficheros'],
  // Filas que se quedan sin los datos personales.
  requests: ['se_vacia', 'Quién y qué pidió'],
  quotes: ['se_vacia', 'Con deuda, los aceptados se conservan hasta cobrar'],
  mail_log: ['se_vacia', 'Destinatario y asunto, también de los correos anteriores a la cuenta'],
  altas_web: ['se_vacia', 'Negocio, municipio, buzones y enlaces; su historial se borra'],
  provision_jobs: ['se_vacia', 'Detalle de los servicios activados'],
  exportaciones: ['se_vacia', 'Se borra el ZIP; queda la fecha de la entrega'],
  minutos_trabajo: ['se_vacia', 'Se separan de la cuenta, del encargo y de la solicitud; se vacía el detalle y queda la cantidad, 24 meses'],
  documentos: ['se_vacia', 'Se borran los que no prueban un contrato ni un pago; el contrato, 5 años; los pagos, 6'],
  // Prueba, contabilidad y medidas sin datos personales.
  supresiones: ['se_conserva', 'El propio registro de la supresión (art. 5.2 del RGPD)'],
  aceptaciones_legales: ['se_conserva', '5 años desde el fin del contrato (art. 1964.2 CC). La conformidad con una web lleva su presupuesto'],
  declaraciones_contenidos: ['se_conserva', '5 años desde el fin del contrato: prueba de los permisos de sus fotografías'],
  resenas_google_peticiones: ['se_conserva', 'Prueba de que pidió mostrar sus reseñas de Google: quién (solo su identificador), cuándo y qué textos'],
  contratos_fin: ['se_vacia', 'Quedan las fechas: desde ahí cuentan esos 5 años'],
  contratos_fin_previsto: ['se_conserva', 'Fecha de un fin que aún no ha llegado; al llegar se borra'],
  contratos_fin_anulado: ['se_conserva', 'Aviso pendiente de un fin deshecho; se borra al enviarlo o al terminar el contrato'],
  audit_log: ['se_conserva', '12 meses, por seguridad'],
  workspace_invoices: ['se_conserva', '6 años (art. 30 del Código de Comercio)'],
  gastos: ['se_conserva', '6 años (art. 30 del Código de Comercio); la cuenta, solo por su código'],
  tarjetas_guardadas: ['se_conserva', '5 años desde el fin del contrato: prueba del permiso para cobrar con su tarjeta o en su cuenta. Se eliminan en Stripe'],
  avisos_renovacion: ['se_conserva', 'Fechas e importes de los avisos, sin destinatario'],
  cobros_tarjeta: ['se_conserva', 'Contabilidad del cobro, sin datos personales'],
  cargos_cuota: ['se_conserva', 'Fecha e importe de cada cargo anunciado, sin destinatario'],
  cuotas_vigentes: ['se_conserva', 'Precio de cada cuota, sin datos personales'],
  billing_skipped_periods: ['se_conserva', 'Periodos que se decidió no facturar: fechas, motivo e importe, sin datos del cliente'],
  stripe_cobros: ['se_conserva', 'Contabilidad del cobro, sin datos personales'],
  cobros_retirados: ['se_conserva', 'Contabilidad del cobro, sin datos personales'],
  minutos_cargos: ['se_conserva', 'Meses y tramos de los cargos por cambios, sin datos personales'],
  minutos_incluidos: ['se_conserva', 'Minutos incluidos en cada mes, sin datos personales'],
  pending_charges: ['se_conserva', 'Conceptos por facturar, sin datos personales'],
  workspace_subscriptions: ['se_conserva', 'Qué se contrató y cuándo, sin datos personales'],
  workspace_plan_periods: ['se_conserva', 'Historial del plan, sin datos personales'],
  registros_dominio: ['se_conserva', 'El dominio, su caducidad y el nombre y el correo de su titular, para avisarle; se borra 30 días después de caducar o de trasladarse'],
  renovaciones_dominio: ['se_conserva', 'Igual que el registro del dominio'],
  recordatorios_renovacion: ['se_conserva', 'Fechas de los avisos, sin destinatario'],
  avisos_impago: ['se_conserva', 'Fechas de los avisos, sin destinatario'],
  recordatorios_impago: ['se_conserva', 'Fechas de los avisos, sin destinatario'],
  cortes_impago: ['se_conserva', 'Estado del corte, sin datos personales'],
  cortes_impago_servicios: ['se_conserva', 'Estado del corte, sin datos personales'],
  cuenta_casos: ['se_conserva', 'Qué contratos le corresponden, sin datos personales'],
  ai_usage_events: ['se_conserva', 'Consumo facturado: cantidades, sin el contenido'],
  ai_usage_hourly: ['se_conserva', 'Consumo facturado: cantidades, sin el contenido'],
  asistentes: ['se_conserva', 'Condiciones del asistente con IA: nombre de la web y máximo elegido'],
  asistente_topes: ['se_conserva', 'Prueba del máximo elegido: quién (solo su identificador), cuándo y cuánto'],
  asistente_conversaciones: ['se_conserva', 'Identificadores al azar, sin texto ni IP; se borran a los 30 días'],
  asistente_dias: ['se_conserva', '6 años: el recuento de cada día, sin datos de visitantes'],
  asistente_avisos: ['se_conserva', 'Fechas de los avisos de uso, sin destinatario'],
  asistente_meses: ['se_conserva', '6 años: lo contado y lo cobrado cada mes'],
  service_metrics_hourly: ['se_conserva', 'Medidas de consumo'],
  usage_meter_hourly: ['se_conserva', 'Medidas de consumo'],
  workspace_quota_hourly: ['se_conserva', 'Medidas de consumo'],
};

/**
 * `altas_web` guarda lo que el cliente escribe en su enlace y crece con cada
 * mejora del alta: aquí va cada columna que NO se vacía. La prueba falla con
 * una nueva hasta que se vacíe en `vaciarDatosPersonales` o se apunte aquí.
 * `dominio` solo se conserva si lo registró Nubimio, con el plazo de `registros_dominio`.
 */
export const ALTAS_WEB_SE_CONSERVA: readonly string[] = [
  'id', 'workspace_id', 'quote_id', 'propuesta_slug', 'modo', 'estado', 'dominio', 'token_hash', 'extra_quote_id', 'registrador',
  'proyecto_id', 'servicio_id', 'mail_domain_id', 'buzon_id', 'recordatorios', 'recordatorio_at', 'intentos', 'siguiente_at',
  'created_at', 'updated_at', 'hecha_at', 'tipo', 'extension', 'fase', 'fase_at', 'buzones_max', 'aviso_pedido_at', 'revisada_at', 'revisada_por', 'revisada_huella',
  'primeros_pasos', 'primeros_pasos_at', 'web_at', 'cookies_pendiente', 'dns_web_at', 'publicando_at', 'retraso_avisado_at', 'retraso_cliente_at', 'sobrecoste_pagado_cents',
  'zona_id', 'zona_pedida', 'servidores_at', 'correo_cambio_at', 'correo_previo', 'buzones_quote_id', 'correo_fuera_at',
];
