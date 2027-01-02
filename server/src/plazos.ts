/**
 * Plazos de conservación (RGPD art. 5.1.e; encargo RGPD 3 de Nubimio).
 *
 * Una sola tabla con lo que Skyway guarda con fecha y cuánto tiempo. La purga
 * la hace el planificador una vez al día (`plazosTick`). Los plazos los fija
 * Legal (`docs/legal/tratamientos.md` del repositorio de Nubimio):
 *
 * - Registro de actividad (`audit_log`): 12 meses, interés legítimo en la
 *   seguridad. Con una alerta crítica abierta (una incidencia en curso) se
 *   conserva desde 30 días antes de que empezara.
 * - Registro de correo enviado (`mail_log`): 12 meses. El asunto y la copia del texto son contenido:
 *   se vacían a los 30 días y la fila sigue (criterio de Legal).
 * - Correos preparados (`correos_preparados`): el texto y el PDF, 30 días; la
 *   fila, 12 meses, como el registro de correo.
 * - Acciones por aprobar (`aprobaciones`): 30 días; quién aprobó qué sigue en el
 *   registro de actividad.
 * - Captación sin respuesta (`captacion_oportunidades` que no acabaron en
 *   «aceptada»): 12 meses desde el último cambio. Las bajas
 *   (`captacion_bajas`) nunca se borran: son la lista de no contactar.
 * - Correos vistos en los buzones de captación y soporte
 *   (`captacion_respuestas`) y en el de envío (`captacion_envio`): 12 meses. Sin
 *   texto ni remitente, que no se guardan.
 * - Consultas a la Lista Robinson (`lista_robinson`): un mes, como pide su
 *   reglamento (art. 29.2). Si se escribió a esa dirección, 37: tres años desde el
 *   envío, que puede ser hasta un mes después de la consulta. Sin la dirección: una
 *   huella y el comprobante, cifrado.
 * - Aceptaciones del contrato (`aceptaciones_legales`): mientras dure el
 *   contrato. Al terminar (la cuenta se elimina) se anota el fin en
 *   `contratos_fin` y se borran 5 años después. Si no hay fin anotado y la
 *   cuenta ya no existe, cuentan desde la última aceptación. Criterio de
 *   Legal: el fin es el día en que termina el último servicio (baja o corte
 *   definitivo por impago), no el borrado de la cuenta; lo anota RGPD 2
 *   (`supresion.ts`). Si el cliente vuelve, ese fin deja de contar
 *   (`reanudarContratos`): los 5 años son desde el fin del último servicio.
 * - Documentos y contratos (`documentos`, con sus PDF): igual que las
 *   aceptaciones, 5 años desde el fin. Con una reclamación abierta no se borran,
 *   y los propios de Nubimio (contratos con proveedores), tampoco. Las facturas
 *   y justificantes archivados, 6 años desde que se guardaron. La autorización
 *   para mostrar la web, 5 años desde que se retira o deja de usarse.
 * - Facturas (`workspace_invoices`): nunca se borran solas. Pasados 6 años
 *   desde su emisión se abre un aviso para revisarlas con el asesor.
 * - Visitas de las webs (`visitas.ts`): 25 meses los totales de cada día, para
 *   comparar con el año anterior, y 13 el detalle de páginas y procedencias. No
 *   son datos personales; se borran antes si se elimina la web.
 * - Gastos (`gastos`, con sus justificantes): igual que las facturas.
 * - Conversaciones del asistente con IA (`asistente_dias` y lo que las acompaña):
 *   6 años desde la factura que justifican, que sale el mes siguiente. Sin datos de visitantes.
 *
 * Las alertas resueltas tienen su propio plazo, más corto (`db.ts`, 90 días).
 * Las conversaciones de WhatsApp entrarán aquí cuando exista el bot.
 */
import { purgarImagenesDeCambios } from './declaracioncambio';
import { purgarImagenesDeSolicitudes } from './imagenessolicitud';
import { insertAlert, negocioGet, negocioRun, getSetting, setSetting } from './db';
import { diaDe, purgarRecuento } from './asistente';
import { auditSystem } from './audit';
import { purgarContenidos } from './contenidos';
import { purgarAprobaciones } from './aprobaciones';
import { purgarCorreosPreparados } from './correospreparados';
import { purgarDocumentos } from './documentos';
import { reanudarContratos } from './legal';

export interface Plazo {
  id: string;
  /** Qué se guarda y dónde, para la tabla de la documentación y la prueba. */
  tabla: string;
  columna: string;
  /** Meses de conservación, contados por el calendario. */
  meses: number;
  motivo: string;
}

export const PLAZOS: readonly Plazo[] = [
  { id: 'actividad', tabla: 'audit_log', columna: 'ts', meses: 12, motivo: 'Registro de actividad y de seguridad (RGPD art. 6.1.f)' },
  { id: 'correo_enviado', tabla: 'mail_log', columna: 'ts', meses: 12, motivo: 'Registro de los correos que envía Skyway' },
  { id: 'captacion', tabla: 'captacion_oportunidades', columna: 'updated_at', meses: 12, motivo: 'Negocios contactados que no han respondido' },
  { id: 'encargos', tabla: 'encargos_web_eventos', columna: 'created_at', meses: 12, motivo: 'Historial de los encargos web ya cerrados' },
  { id: 'minutos', tabla: 'minutos_trabajo', columna: 'created_at', meses: 24, motivo: 'Tiempo dedicado, para comparar costes y precios de dos años' },
  { id: 'respuestas', tabla: 'captacion_respuestas', columna: 'recibida_at', meses: 12, motivo: 'Qué respuestas se han atendido (sin su contenido)' },
  { id: 'lista_robinson', tabla: 'lista_robinson', columna: 'consultada_at', meses: 37, motivo: 'Prueba de haber consultado la Lista Robinson antes de escribir: 3 años desde el envío (LOPDGDD, art. 72). Sin la dirección' },
  { id: 'lista_robinson_sin_envio', tabla: 'lista_robinson', columna: 'consultada_at', meses: 1, motivo: 'Consultas a la Lista Robinson sin un envío después: un mes (reglamento del servicio, art. 29.2)' },
  { id: 'aceptaciones', tabla: 'aceptaciones_legales', columna: 'at', meses: 60, motivo: 'Prueba de la aceptación del contrato y de la conformidad con cada web a medida: 5 años desde su fin (art. 1964 CC)' },
  { id: 'declaraciones', tabla: 'declaraciones_contenidos', columna: 'at', meses: 60, motivo: 'Permisos de las fotografías del cliente: 5 años desde el fin del contrato (art. 1964 CC)' },
  { id: 'documentos', tabla: 'documentos', columna: 'updated_at', meses: 60, motivo: 'Contratos y documentos del cliente: 5 años desde el fin del contrato (art. 1964 CC)' },
  { id: 'justificantes', tabla: 'documentos', columna: 'created_at', meses: 72, motivo: 'Facturas y justificantes de pago archivados en Documentos: 6 años (art. 30 Código de Comercio)' },
  { id: 'facturas', tabla: 'workspace_invoices', columna: 'issued_at', meses: 72, motivo: 'Facturas: 6 años (art. 30 Código de Comercio). Solo avisa, no borra' },
  { id: 'visitas', tabla: 'visitas_dia', columna: 'dia', meses: 25, motivo: 'Totales diarios de visitas de las webs, sin datos personales' },
  { id: 'visitas_detalle', tabla: 'visitas_detalle', columna: 'dia', meses: 13, motivo: 'Páginas y procedencias de cada día, sin datos personales' },
  { id: 'gastos', tabla: 'gastos', columna: 'fecha', meses: 72, motivo: 'Facturas recibidas: 6 años (art. 30 Código de Comercio). Solo avisa, no borra' },
  { id: 'asistente', tabla: 'asistente_dias', columna: 'dia', meses: 73, motivo: 'Recuento del asistente con IA: 6 años desde su factura, que es del mes siguiente' },
];

/** El asunto de un correo enviado se vacía a los 30 días. */
export const DIAS_ASUNTO = 30;
const DIA_MS = 86_400_000;
const MARGEN_INCIDENCIA_MS = 30 * DIA_MS;

function meses(id: string): number {
  const p = PLAZOS.find((x) => x.id === id);
  if (!p) throw new Error(`Plazo desconocido: ${id}`);
  return p.meses;
}

/** El mismo instante `n` meses antes, por el calendario (UTC). El 31 pasa al último día del mes. */
export function haceMeses(ahora: number, n: number): number {
  const d = new Date(ahora);
  const dia = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - n);
  const ultimo = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(dia, ultimo));
  return d.getTime();
}

function corteDeActividad(corte: number): number {
  const abierta = negocioGet<{ desde: number | null }>("SELECT MIN(ts) AS desde FROM alerts WHERE severity = 'critical' AND resolved_at IS NULL");
  return abierta?.desde == null ? corte : Math.min(corte, abierta.desde - MARGEN_INCIDENCIA_MS);
}

export interface ResultadoPurga {
  actividad: number;
  correo_enviado: number;
  asunto_correo: number;
  correos_preparados: number;
  aprobaciones: number;
  captacion: number;
  encargos: number;
  minutos: number;
  respuestas: number;
  aceptaciones: number;
  declaraciones: number;
  /** Fotografías y textos del cliente: 90 días desde que se publica su web. */
  contenidos: number;
  documentos: number;
  asistente: number;
  /** Facturas con más de 6 años: no se borran, se avisa. */
  facturas_antiguas: number;
  /** Gastos con más de 6 años: igual. */
  gastos_antiguos: number;
}

/** Borra lo que ha pasado su plazo. Las facturas nunca: solo se cuentan y se avisa. */
export function purgarPlazos(ahora = Date.now()): ResultadoPurga {
  const actividad = negocioRun('DELETE FROM audit_log WHERE ts < ?', corteDeActividad(haceMeses(ahora, meses('actividad'))));
  const correo_enviado = negocioRun('DELETE FROM mail_log WHERE ts < ?', haceMeses(ahora, meses('correo_enviado')));
  const asunto_correo = negocioRun("UPDATE mail_log SET subject = '', cuerpo = NULL WHERE ts < ? AND (subject <> '' OR cuerpo IS NOT NULL)", ahora - DIAS_ASUNTO * DIA_MS);
  const correos_preparados = purgarCorreosPreparados(haceMeses(ahora, meses('correo_enviado')), ahora);
  const aprobaciones = purgarAprobaciones(ahora);
  const captacion = negocioRun(
    "DELETE FROM captacion_oportunidades WHERE estado <> 'aceptada' AND updated_at < ?",
    haceMeses(ahora, meses('captacion')),
  );
  const encargos = negocioRun(
    "DELETE FROM encargos_web_eventos WHERE created_at < ? AND encargo_id IN (SELECT id FROM encargos_web WHERE etapa IN ('entregado', 'cancelado'))",
    haceMeses(ahora, meses('encargos')),
  );
  const minutos = negocioRun('DELETE FROM minutos_trabajo WHERE created_at < ?', haceMeses(ahora, meses('minutos')));
  const respuestas = negocioRun('DELETE FROM captacion_respuestas WHERE recibida_at < ?', haceMeses(ahora, meses('respuestas')));
  negocioRun('DELETE FROM captacion_envio WHERE recibida_at < ?', haceMeses(ahora, meses('respuestas')));
  negocioRun('DELETE FROM envio_comercial_permisos WHERE at < ?', haceMeses(ahora, meses('respuestas')));
  negocioRun(
    'DELETE FROM lista_robinson WHERE consultada_at < ? OR (usada_at IS NULL AND consultada_at < ?)',
    haceMeses(ahora, meses('lista_robinson')),
    haceMeses(ahora, meses('lista_robinson_sin_envio')),
  );
  const corteAceptaciones = haceMeses(ahora, meses('aceptaciones'));
  // Antes de borrar: el fin de quien ha vuelto, o tiene un servicio en marcha, no cuenta.
  reanudarContratos(null, corteAceptaciones);
  // Con el fin anotado, 5 años desde el fin. Sin él y sin cuenta (un borrado
  // anterior a este cambio), 5 años desde la última aceptación de esa cuenta.
  // Con la cuenta viva el contrato sigue: no se toca.
  const purgarPruebas = (tabla: 'aceptaciones_legales' | 'declaraciones_contenidos'): number =>
    negocioRun(`DELETE FROM ${tabla} WHERE workspace_id IN (SELECT workspace_id FROM contratos_fin WHERE fin_at < ?)`, corteAceptaciones) +
    negocioRun(
      `DELETE FROM ${tabla} WHERE workspace_id IN (
         SELECT a.workspace_id FROM ${tabla} a
          WHERE a.workspace_id NOT IN (SELECT id FROM workspaces)
            AND a.workspace_id NOT IN (SELECT workspace_id FROM contratos_fin)
          GROUP BY a.workspace_id HAVING MAX(a.at) < ?)`,
      corteAceptaciones,
    );
  const aceptaciones = purgarPruebas('aceptaciones_legales');
  const declaraciones = purgarPruebas('declaraciones_contenidos');
  const contenidos = purgarContenidos(ahora);
  purgarImagenesDeCambios(ahora);
  purgarImagenesDeSolicitudes(ahora);
  const documentos = purgarDocumentos(haceMeses(ahora, meses('documentos')), haceMeses(ahora, meses('justificantes')));
  negocioRun(
    `DELETE FROM contratos_fin WHERE fin_at < ? AND workspace_id NOT IN (SELECT workspace_id FROM aceptaciones_legales)
       AND workspace_id NOT IN (SELECT workspace_id FROM documentos WHERE workspace_id IS NOT NULL)`,
    corteAceptaciones,
  );
  // El texto de una versión se guarda mientras lo use alguna aceptación, y el vigente siempre.
  negocioRun(
    `DELETE FROM textos_legales WHERE at < ?
        AND NOT EXISTS (SELECT 1 FROM aceptaciones_legales a WHERE a.huella = textos_legales.huella)
        AND at < (SELECT MAX(t.at) FROM textos_legales t WHERE t.documento = textos_legales.documento)`,
    corteAceptaciones,
  );
  // Aquí `dia` es texto (AAAA-MM-DD): se compara con la fecha del corte.
  for (const id of ['visitas', 'visitas_detalle'] as const) {
    negocioRun(`DELETE FROM ${id === 'visitas' ? 'visitas_dia' : 'visitas_detalle'} WHERE dia < ?`, new Date(haceMeses(ahora, meses(id))).toISOString().slice(0, 10));
  }
  const asistente = purgarRecuento(diaDe(haceMeses(ahora, meses('asistente'))));
  const facturas_antiguas =
    negocioGet<{ n: number }>(
      "SELECT COUNT(*) AS n FROM workspace_invoices WHERE issued_at IS NOT NULL AND issued_at < ?",
      haceMeses(ahora, meses('facturas')),
    )?.n ?? 0;
  if (facturas_antiguas > 0) {
    insertAlert({
      severity: 'info',
      type: 'plazos_facturas',
      title: 'Facturas con más de 6 años',
      message: `Hay ${facturas_antiguas} facturas emitidas hace más de 6 años. No se eliminan automáticamente: revísalas con el asesor fiscal antes de eliminarlas.`,
      dedupe_key: 'plazos:facturas_antiguas',
    });
  }
  const gastos_antiguos = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM gastos WHERE fecha < ?', new Date(haceMeses(ahora, meses('gastos'))).toISOString().slice(0, 10))?.n ?? 0;
  if (gastos_antiguos > 0) {
    insertAlert({
      severity: 'info',
      type: 'plazos_gastos',
      title: 'Gastos con más de 6 años',
      message: `Hay ${gastos_antiguos} gastos con más de 6 años. No se borran automáticamente: revísalos con el asesor fiscal antes de decidir.`,
      dedupe_key: 'plazos:gastos_antiguos',
    });
  }
  return { actividad, correo_enviado, asunto_correo, correos_preparados, aprobaciones, captacion, encargos, minutos, respuestas, aceptaciones, declaraciones, contenidos, documentos, asistente, facturas_antiguas, gastos_antiguos };
}

const CLAVE_ULTIMA = 'plazos:ultima_purga';

/** Tarea del planificador: una vez al día como mucho. Nunca lanza. */
export function plazosTick(ahora = Date.now()): ResultadoPurga | null {
  try {
    const ultima = Number(getSetting(CLAVE_ULTIMA) ?? 0);
    if (Number.isFinite(ultima) && ahora - ultima < DIA_MS) return null;
    setSetting(CLAVE_ULTIMA, String(ahora));
    const r = purgarPlazos(ahora);
    const borradas = r.actividad + r.correo_enviado + r.captacion + r.encargos + r.minutos + r.respuestas + r.aceptaciones + r.declaraciones + r.contenidos + r.documentos + r.asistente;
    if (borradas > 0) {
      auditSystem(
        'plazos_purgados',
        `actividad ${r.actividad}, correo ${r.correo_enviado}, captación ${r.captacion}, encargos ${r.encargos}, minutos ${r.minutos}, respuestas ${r.respuestas}, aceptaciones ${r.aceptaciones}, declaraciones ${r.declaraciones}, contenidos ${r.contenidos}, documentos ${r.documentos}, asistente ${r.asistente}`,
      );
    }
    return r;
  } catch {
    return null;
  }
}
