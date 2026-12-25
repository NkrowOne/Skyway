/**
 * Lo que «Pendiente» hace sin que nadie abra el panel:
 *
 * - El resumen diario por correo al propietario: una vez al día, a la hora
 *   elegida, si hay algo urgente o que requiera atención.
 * - Las alertas de lo que hasta ahora no avisaba nadie (el disco del servidor,
 *   el correo que no sale, una cuenta en su tope de IA, un modelo sin precio,
 *   un ciclo que no se factura, una activación atascada, un dominio que deja de
 *   apuntar aquí o un certificado que no se renueva). Se abren solas, van a
 *   los canales de alertas y se cierran solas cuando el asunto desaparece.
 * - El cierre de los avisos de negocio ya atendidos (la solicitud contestada,
 *   el cobro registrado), que antes se quedaban abiertos hasta marcarlos a mano.
 *
 * Todo cuelga de `pendientesTick`, que llama el planificador cada 10 minutos.
 */
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { adminNotifyEmail, canSendMail, sendBrandMail } from './brandmail';
import { solicitudesDeDatos } from './captacionrespuestas';
import { getSetting, negocioAll, negocioGet, negocioRun, reabrirAlerta, resolveAlertsByDedupe, setSetting, transaction } from './db';
import { confirmacionEnvioAutomatico } from './correo';
import { safeParse } from './util';
import { GrupoPendiente, listarPendientes, Pendiente, ResultadoPendientes } from './pendientes';
import { skywayPublicUrl } from './sso';

// ---------------------------------------------------------------------------
// Ajustes
// ---------------------------------------------------------------------------

const CLAVE_ACTIVADO = 'pendientes.resumen.activado';
const CLAVE_HORA = 'pendientes.resumen.hora';
const CLAVE_DIA = 'pendientes.resumen.ultimoDia';
const CLAVE_ENVIO = 'pendientes.resumen.ultimoEnvio';
const CLAVE_INTENTO = 'pendientes.resumen.intento';
const RESERVA_MS = 5 * 60_000;
const ESPERA_FALLO_MS = 60 * 60_000;
const INTENTOS_MAX = 5;
interface IntentoResumen { dia: string; actualizado: number; inicio: number | null; intentos: number }
const claveResumen = (dia: string) => 'resumen-diario:' + dia;
const claveAlertaResumen = (dia: string) => 'resumen-diario:' + dia + ':sin-confirmar';
function intentoResumen(): IntentoResumen | null {
  const raw = getSetting(CLAVE_INTENTO);
  if (!raw) return null;
  const intento = safeParse<IntentoResumen | null>(raw, null);
  if (!intento || typeof intento.dia !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(intento.dia) ||
      !Number.isSafeInteger(intento.actualizado) || intento.actualizado < 0 ||
      !(intento.inicio === null || (Number.isSafeInteger(intento.inicio) && intento.inicio >= 0)) ||
      !Number.isSafeInteger(intento.intentos) || intento.intentos < 0) {
    throw new Error('No se puede comprobar la reserva del resumen diario.');
  }
  return intento;
}
const guardarIntento = (intento: IntentoResumen | null): void => setSetting(CLAVE_INTENTO, intento ? JSON.stringify(intento) : null);

function cerrarResumen(dia: string, enviado?: number): void {
  // La fecha local del ciclo no es necesariamente la hora del recibo.
  if ((getSetting(CLAVE_DIA) ?? '') < dia) setSetting(CLAVE_DIA, dia);
  if (enviado !== undefined && enviado > (ultimoEnvioResumen() ?? 0)) setSetting(CLAVE_ENVIO, String(enviado));
  if (intentoResumen()?.dia === dia) guardarIntento(null);
  resolveAlertsByDedupe(claveAlertaResumen(dia));
}
function avisarResumen(intento: IntentoResumen, incierto: boolean): void {
  fireAlert({
    severity: 'warning', type: 'resumen_diario', dedupeKey: claveAlertaResumen(intento.dia),
    title: incierto ? 'Resumen diario sin confirmar' : 'Resumen diario no enviado',
    message: (incierto ? 'No se ha podido confirmar si se ha enviado el resumen del ' : 'No se ha podido enviar el resumen del ') + intento.dia.split('-').reverse().join('-') + '.',
    explanation: incierto ? 'Antes de volver a enviarlo, comprueba en el registro de correo si ya consta como enviado. El de mañana se envía como siempre.' : 'Se vuelve a intentar automáticamente durante el día. Si se repite, revisa el correo saliente.',
  });
}
/** Resultado anterior confirmado o reserva pendiente. Nunca deducir aceptación por ausencia de error. */
function revisarIntento(hoy: string, ahora: number): boolean {
  const intento = intentoResumen();
  if (!intento) return false;
  const confirmado = confirmacionEnvioAutomatico(claveResumen(intento.dia));
  if (confirmado !== null) {
    transaction(() => cerrarResumen(intento.dia, confirmado));
    return intento.dia === hoy;
  }
  if (intento.dia !== hoy) {
    if (intento.inicio !== null || intento.intentos > 0) avisarResumen(intento, intento.inicio !== null);
    return false;
  }
  if (intento.inicio !== null) {
    if (ahora - intento.actualizado >= RESERVA_MS) avisarResumen(intento, true);
    return true;
  }
  if (intento.intentos >= INTENTOS_MAX) { avisarResumen(intento, false); return true; }
  return ahora - intento.actualizado < (intento.intentos > 0 ? ESPERA_FALLO_MS : RESERVA_MS);
}

export interface AjustesResumen {
  activado: boolean;
  /** Hora del servidor (0–23) a partir de la cual se envía. */
  hora: number;
}

/** Activado de fábrica: quien instala el panel no debería tener que saber que existe para recibirlo. */
export const RESUMEN_POR_DEFECTO: AjustesResumen = { activado: true, hora: 8 };

export function getAjustesResumen(): AjustesResumen {
  const activado = getSetting(CLAVE_ACTIVADO);
  const hora = parseInt(getSetting(CLAVE_HORA) ?? '', 10);
  return {
    activado: activado === null ? RESUMEN_POR_DEFECTO.activado : activado === '1',
    hora: Number.isInteger(hora) && hora >= 0 && hora <= 23 ? hora : RESUMEN_POR_DEFECTO.hora,
  };
}

export function saveAjustesResumen(patch: Partial<AjustesResumen>): AjustesResumen {
  if (patch.activado !== undefined) setSetting(CLAVE_ACTIVADO, patch.activado ? '1' : '0');
  if (patch.hora !== undefined) setSetting(CLAVE_HORA, String(patch.hora));
  return getAjustesResumen();
}

/** Cuándo salió el último resumen (ms), para enseñarlo junto al ajuste. */
export function ultimoEnvioResumen(): number | null {
  const n = parseInt(getSetting(CLAVE_ENVIO) ?? '', 10);
  return Number.isFinite(n) ? n : null;
}

/** El día según el reloj del servidor, que es con el que se elige la hora. */
function diaLocal(d: Date): string {
  const dos = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}`;
}

// ---------------------------------------------------------------------------
// Resumen diario
// ---------------------------------------------------------------------------

/**
 * El correo da las cifras de cada área y ningún título: muchos copian lo que ha
 * escrito un cliente, y entonces el resumen contaría como un mensaje suyo al
 * llegar a un buzón que lee Skyway (Legal, 22-12-2026).
 */
const AREAS: [GrupoPendiente, string][] = [
  ['cobros', 'Cobros'],
  ['servicios', 'Servicios'],
  ['ventas', 'Clientes y ventas'],
  ['facturacion', 'Facturación'],
  ['correo', 'Correo'],
  ['ia', 'IA'],
  ['plataforma', 'Servidor'],
];

export type MotivoSinResumen = 'desactivado' | 'antes_de_hora' | 'ya_enviado' | 'sin_destino' | 'nada_pendiente' | 'fallo';

export type ResultadoResumen = { enviado: true; asuntos: number } | { enviado: false; motivo: MotivoSinResumen; error?: string };

const no = (motivo: MotivoSinResumen, error?: string): ResultadoResumen => ({ enviado: false, motivo, ...(error ? { error } : {}) });

function plural(n: number, uno: string, varios: string): string {
  return `${n} ${n === 1 ? uno : varios}`;
}

/**
 * Envía el resumen si toca. Con `forzar` (el botón «Enviar ahora») se salta el
 * ajuste, la hora y la marca del día, y tampoco la pone: es una prueba del
 * propietario, no el envío del día.
 */
export async function enviarResumenDiario(ahora: Date, opts: { forzar?: boolean; resultado?: ResultadoPendientes } = {}): Promise<ResultadoResumen> {
  const ajustes = getAjustesResumen();
  const hoy = diaLocal(ahora);
  if (!opts.forzar) {
    if (!ajustes.activado) return no('desactivado');
    if (ahora.getHours() < ajustes.hora) return no('antes_de_hora');
    if ((getSetting(CLAVE_DIA) ?? '') >= hoy) return no('ya_enviado');
    if (revisarIntento(hoy, Date.now())) return no((getSetting(CLAVE_DIA) ?? '') >= hoy ? 'ya_enviado' : 'fallo');
  }
  // Sin dónde o sin cómo enviarlo no se marca el día: en cuanto se configure el
  // correo, el resumen de hoy sale en la siguiente pasada.
  const destino = adminNotifyEmail();
  if (!destino || !canSendMail()) return no('sin_destino');

  const r = opts.resultado ?? (await listarPendientes({ ahora: ahora.getTime() }));
  // La puesta en marcha y las recomendaciones no justifican un correo cada mañana.
  const asuntos = r.totales.urgente + r.totales.atencion;
  if (asuntos === 0) {
    // Una lectura parcial no prueba que no haya nada que contar.
    if (r.incompleta || r.hayMas) return no('fallo');
    if (!opts.forzar) transaction(() => { if (!revisarIntento(hoy, Date.now())) cerrarResumen(hoy); });
    return no('nada_pendiente');
  }
  let reserva: IntentoResumen | null = null;
  if (!opts.forzar) {
    reserva = transaction(() => {
      if ((getSetting(CLAVE_DIA) ?? '') >= hoy || revisarIntento(hoy, Date.now())) return null;
      const anterior = intentoResumen();
      const nueva: IntentoResumen = { dia: hoy, actualizado: Date.now(), inicio: null, intentos: anterior?.dia === hoy ? anterior.intentos : 0 };
      guardarIntento(nueva);
      return nueva;
    });
    if (!reserva) return no((getSetting(CLAVE_DIA) ?? '') >= hoy ? 'ya_enviado' : 'fallo');
  }
  const sigueReservado = (): boolean => {
    const actual = intentoResumen();
    return !!reserva && !!actual && actual.dia === reserva.dia && actual.actualizado === reserva.actualizado && actual.inicio === reserva.inicio;
  };

  const cifras = (urgente: number, atencion: number): string =>
    [urgente > 0 ? plural(urgente, 'urgente', 'urgentes') : '', atencion > 0 ? `${atencion} que ${atencion === 1 ? 'requiere' : 'requieren'} atención` : ''].filter(Boolean).join(' y ');
  const reparto = cifras(r.totales.urgente, r.totales.atencion);
  const visibles = r.pendientes.filter((p) => !p.omitido);
  const cuantos = (grupo: GrupoPendiente, gravedad: Pendiente['gravedad']): number => visibles.filter((p) => p.grupo === grupo && p.gravedad === gravedad).length;
  const datos = solicitudesDeDatos();
  const panel = skywayPublicUrl();
  const res = await sendBrandMail({
    to: destino,
    // Mismo tipo que los demás avisos al propietario: el registro de correo ya
    // sabe nombrarlo y el asunto dice que es el resumen.
    kind: 'admin_notice',
    internal: true,
    soloSkyway: true,
    ...(reserva ? {
      idempotencyKey: claveResumen(hoy),
      antesDeEnviar: () => transaction(() => {
        if (!reserva || !sigueReservado() || reserva.inicio !== null) throw new Error('El resumen ya no está reservado.');
        reserva = { ...reserva, actualizado: Date.now(), inicio: Date.now() };
        guardarIntento(reserva);
      }),
    } : {}),
    label: 'Resumen diario',
    preheader: `${plural(asuntos, 'asunto pendiente', 'asuntos pendientes')}: ${reparto}.`,
    subject: `Resumen diario: ${plural(asuntos, 'asunto pendiente', 'asuntos pendientes')}${r.totales.urgente > 0 ? `, ${plural(r.totales.urgente, 'urgente', 'urgentes')}` : ''}`,
    heading: 'Resumen de pendientes',
    paragraphs: [
      r.incompleta || r.hayMas ? 'La revisión es parcial: las cifras solo incluyen los asuntos encontrados, puede haber más.' : '',
      `Hay ${plural(asuntos, 'asunto pendiente', 'asuntos pendientes')} en el panel: ${reparto}.`,
      datos.limite !== null
        ? `**${plural(datos.n, 'solicitud', 'solicitudes')} de privacidad sin responder.** Fecha límite de la más antigua: ${new Date(datos.limite).toLocaleDateString('es-ES')}.`
        : '',
      r.totales.info > 0 ? `Además, hay ${plural(r.totales.info, 'aviso informativo', 'avisos informativos')} de puesta en marcha y recomendaciones.` : '',
    ].filter(Boolean),
    details: AREAS.map(([grupo, label]) => ({ label, value: cifras(cuantos(grupo, 'urgente'), cuantos(grupo, 'atencion')) })).filter((d) => d.value),
    action: panel ? { label: 'Abrir el panel', url: panel } : undefined,
    footnote: 'Este resumen se envía una vez al día y solo si hay asuntos pendientes. La hora se cambia, y el resumen se desactiva, en la página Alertas del panel.',
  });
  if (!res.ok) {
    if (reserva) transaction(() => {
      if (!reserva || !sigueReservado()) return;
      const incierto = res.incierto === true || (reserva.inicio !== null && res.incierto === undefined);
      const actualizado: IntentoResumen = { ...reserva, actualizado: Date.now(), inicio: incierto ? reserva.inicio : null, intentos: reserva.intentos + 1 };
      guardarIntento(actualizado);
      avisarResumen(actualizado, incierto);
    });
    auditSystem('alert_dispatch_failed', `resumen diario: ${res.error}`.slice(0, 300));
    return no('fallo', res.error);
  }
  if (reserva) transaction(() => { if (sigueReservado()) cerrarResumen(hoy, Date.now()); });
  else setSetting(CLAVE_ENVIO, String(Date.now()));
  return { enviado: true, asuntos };
}

// ---------------------------------------------------------------------------
// Alertas de lo que no avisaba nadie
// ---------------------------------------------------------------------------

/** Asuntos que hoy no generan ninguna alerta en su origen. */
const TIPOS_CON_ALERTA = new Set([
  'disco',
  'correo_fallido',
  'correo_devuelto',
  'ia_tope',
  'ia_modelo_sin_precio',
  'ciclo_error',
  'activacion_pendiente',
  'dominio_dns',
  'dominio_certificado',
  'web_caida',
]);
/** Correos inmediatos por pasada: si se disparan veinte cosas a la vez, el resto va en el resumen. */
const MAX_CORREOS_POR_PASADA = 3;

/**
 * El correo que sale a ratos cambia de «urgente» a «atención» en cada intento, y el disco sube y baja del límite: si
 * vuelven antes de esto es la misma incidencia. Una web o un dominio que vuelven a caer avisan siempre.
 */
const MISMA_INCIDENCIA_MS = 3_600_000;
const VAN_Y_VIENEN = new Set(['correo_fallido', 'disco']);
/** Lo que una persona da por resuelto y sigue igual vuelve a avisar al día siguiente. */
const RECORDAR_MS = 24 * 3_600_000;

/**
 * Clave de la alerta. Lleva la gravedad para que el paso de «atención» a
 * «urgente» abra una alerta nueva (y cierre la anterior) en vez de quedarse
 * callado detrás de la que ya estaba abierta.
 */
function claveAlerta(p: Pendiente, gravedad: Pendiente['gravedad'] = p.gravedad): string {
  // El id de los correos fallidos cambia con cada fallo; la alerta es una sola.
  const base = p.tipo === 'correo_fallido' ? 'correo:fallidos' : p.id;
  return `pendiente:${base}:${gravedad}`;
}

/** Una persona la dio por resuelta y no ha pasado nada nuevo. La de los correos sin entregar solo vuelve si falla otro. */
function yaAtendida(clave: string, p: Pendiente): boolean {
  const cerrada = negocioGet<{ dismissed_at: number | null }>('SELECT dismissed_at FROM alerts WHERE dedupe_key = ? ORDER BY ts DESC LIMIT 1', clave)?.dismissed_at;
  if (!cerrada) return false;
  return p.tipo === 'correo_fallido' ? (p.desde ?? 0) <= cerrada : Date.now() - cerrada < RECORDAR_MS;
}

/** Abre las alertas nuevas y cierra las de lo que ya no está pendiente. Devuelve cuántas ha abierto y cerrado. */
export async function sincronizarAlertas(r: ResultadoPendientes): Promise<{ abiertas: number; cerradas: number }> {
  // Rango en vez de LIKE para que entre por el índice de alertas abiertas.
  const yaAbiertas = new Set(
    negocioAll<{ dedupe_key: string }>(
      "SELECT DISTINCT dedupe_key FROM alerts WHERE resolved_at IS NULL AND dedupe_key >= 'pendiente:' AND dedupe_key < 'pendiente;'",
    ).map((a) => a.dedupe_key),
  );
  const vigentes = new Set<string>();
  const nuevas: Pendiente[] = [];
  for (const p of r.pendientes) {
    if (!TIPOS_CON_ALERTA.has(p.tipo) || p.gravedad === 'info' || p.omitido) continue;
    const clave = claveAlerta(p);
    vigentes.add(clave);
    // Se reabre la que se acaba de cerrar, sin enviar otro mensaje a los canales.
    if (!yaAbiertas.has(clave) && (yaAtendida(clave, p) || (VAN_Y_VIENEN.has(p.tipo) && reabrirAlerta(clave, MISMA_INCIDENCIA_MS, p.titulo, p.detalle)))) continue;
    // Si ya está abierta, solo cambia su texto. Sin proyecto ni cuenta: solo la ve la administración, nunca el cliente.
    const nueva = fireAlert({
      severity: p.gravedad === 'urgente' ? 'critical' : 'warning',
      type: `pendiente_${p.tipo}`,
      title: p.titulo,
      message: p.detalle,
      explanation: `Se cerrará automáticamente cuando se resuelva. Figura en «Pendiente», en la página de inicio del panel: ${p.accion.toLowerCase()}.`,
      dedupeKey: clave,
      // De «urgente» a «atención» mejora: cambia en el panel, sin otro mensaje.
      quiet: p.gravedad !== 'urgente' && yaAbiertas.has(claveAlerta(p, 'urgente')),
    });
    if (nueva) nuevas.push(p);
  }
  let cerradas = 0;
  // Con la lista recortada o a medias no se sabe si lo que falta sigue pendiente: no se cierra nada.
  if (!r.hayMas && !r.incompleta) {
    for (const clave of yaAbiertas) {
      if (!vigentes.has(clave)) cerradas += resolveAlertsByDedupe(clave).length;
    }
    // Lo que termina y vuelve es otro problema, aunque una persona cerrara su alerta. Los correos llevan su propia cuenta.
    negocioRun(
      `UPDATE alerts SET dismissed_at = NULL
        WHERE dismissed_at IS NOT NULL AND dedupe_key >= 'pendiente:' AND dedupe_key < 'pendiente;'
          AND dedupe_key NOT LIKE 'pendiente:correo:fallidos:%' AND dedupe_key NOT IN (SELECT value FROM json_each(?))`,
      JSON.stringify([...vigentes]),
    );
  }

  // Lo urgente no espera al resumen de mañana. Un fallo del correo no se avisa
  // por correo: para eso están los canales de alertas.
  const destino = adminNotifyEmail();
  if (destino && canSendMail()) {
    const panel = skywayPublicUrl();
    for (const p of nuevas.filter((n) => n.gravedad === 'urgente' && n.tipo !== 'correo_fallido').slice(0, MAX_CORREOS_POR_PASADA)) {
      const res = await sendBrandMail({
        to: destino,
        kind: 'admin_notice',
        internal: true,
        label: 'Urgente',
        preheader: p.detalle,
        subject: p.titulo,
        heading: p.titulo,
        paragraphs: [p.detalle],
        details: p.cuenta ? [{ label: 'Cuenta', value: p.cuenta.nombre }] : undefined,
        action: panel ? { label: p.accion, url: `${panel}${p.enlace}` } : undefined,
        workspaceId: p.cuenta?.id ?? null,
      });
      if (!res.ok) auditSystem('alert_dispatch_failed', `aviso de «Pendiente» (${p.tipo}): ${res.error}`.slice(0, 300));
    }
  }
  return { abiertas: nuevas.length, cerradas };
}

// ---------------------------------------------------------------------------
// Avisos de negocio ya atendidos
// ---------------------------------------------------------------------------

/**
 * De la clave de un aviso de negocio a los asuntos de «Pendiente» que lo
 * mantienen abierto. Las claves las pone quien avisa (presupuestos,
 * solicitudes, activaciones y el Área de clientes).
 */
const AVISOS_DE_NEGOCIO: { patron: RegExp; asuntos: (id: string) => string[]; aceptado?: boolean; noticia?: boolean }[] = [
  { patron: /^request:([^:]+)$/, asuntos: (id) => [`solicitud:${id}`] },
  { patron: /^quote:([^:]+):transfer$/, asuntos: (id) => [`cobro:${id}`] },
  { patron: /^quote:([^:]+):accepted$/, asuntos: (id) => [`cobro:${id}`, `servicios:${id}`], aceptado: true },
  { patron: /^quote:([^:]+):paid$/, asuntos: () => [], noticia: true },
  { patron: /^quote:([^:]+):changes:\d+$/, asuntos: (id) => [`presupuesto:${id}:cambios`] },
  { patron: /^quote:([^:]+):start_failed$/, asuntos: (id) => [`servicios:${id}`] },
  { patron: /^invoice:([^:]+):transfer$/, asuntos: (id) => [`factura:${id}:avisada`] },
  { patron: /^provision:([^:]+):failed$/, asuntos: (id) => [`activacion:${id}`] },
];
/**
 * Un «presupuesto aceptado» que no pide nada, o un pago, es una buena noticia, no una
 * tarea: se deja a la vista un día antes de pasarlo al historial.
 */
const GRACIA_ACEPTADO_MS = 24 * 3_600_000;

/**
 * Los avisos de negocio nacían abiertos y solo se cerraban a mano: las alertas
 * activas seguían enseñando el cobro ya registrado y la solicitud ya
 * contestada. Se cierran cuando su asunto deja de estar pendiente y pasan al
 * historial (sin marcarlos como leídos: eso lo decide quien los mira).
 * Devuelve cuántos ha cerrado.
 */
export function cerrarAvisosAtendidos(r: ResultadoPendientes, ahora = Date.now()): number {
  if (r.hayMas || r.incompleta) return 0;
  // Por rangos de la clave, para entrar por el índice de alertas abiertas.
  const abiertos = negocioAll<{ dedupe_key: string; ts: number }>(
    `SELECT dedupe_key, MIN(ts) AS ts FROM alerts
      WHERE resolved_at IS NULL
        AND ((dedupe_key >= 'request:' AND dedupe_key < 'request;') OR (dedupe_key >= 'quote:' AND dedupe_key < 'quote;')
          OR (dedupe_key >= 'invoice:' AND dedupe_key < 'invoice;') OR (dedupe_key >= 'provision:' AND dedupe_key < 'provision;'))
      GROUP BY dedupe_key LIMIT 500`,
  );
  if (abiertos.length === 0) return 0;

  const pendientes = new Set(r.pendientes.map((p) => p.id));
  const cerrar: string[] = [];
  /** Aceptados recientes sin nada pendiente: solo se cierran si el propietario ya ha actuado. */
  const enGracia = new Map<string, string>();
  for (const a of abiertos) {
    const regla = AVISOS_DE_NEGOCIO.find((x) => x.patron.test(a.dedupe_key));
    if (!regla) continue;
    const id = regla.patron.exec(a.dedupe_key)![1];
    if (regla.asuntos(id).some((asunto) => pendientes.has(asunto))) continue;
    const reciente = ahora - a.ts < GRACIA_ACEPTADO_MS;
    if (regla.noticia && reciente) continue;
    if (regla.aceptado && reciente) enGracia.set(id, a.dedupe_key);
    else cerrar.push(a.dedupe_key);
  }
  if (enGracia.size > 0) {
    // Registrar el cobro o iniciar los servicios a mano es haberlo visto.
    const ids = [...enGracia.keys()];
    const atendidos = negocioAll<{ id: string }>(
      `SELECT id FROM quotes WHERE id IN (${ids.map(() => '?').join(',')})
         AND (paid_at IS NOT NULL OR (recurring_start = 'manual' AND recurring_activated_at IS NOT NULL))`,
      ...ids,
    );
    for (const q of atendidos) cerrar.push(enGracia.get(q.id)!);
  }
  let cerrados = 0;
  for (const clave of cerrar) cerrados += resolveAlertsByDedupe(clave).length;
  return cerrados;
}

// ---------------------------------------------------------------------------
// Tarea periódica
// ---------------------------------------------------------------------------

/** Una pasada: alertas al día y, si toca, el resumen. Nunca lanza. */
export async function pendientesTick(ahora = new Date()): Promise<void> {
  try {
    const r = await listarPendientes({ ahora: ahora.getTime() });
    await sincronizarAlertas(r);
    cerrarAvisosAtendidos(r, ahora.getTime());
    await enviarResumenDiario(ahora, { resultado: r });
  } catch (err) {
    console.warn(`[pendientes] la tarea periódica ha fallado: ${err instanceof Error ? err.message : String(err)}`);
  }
}
