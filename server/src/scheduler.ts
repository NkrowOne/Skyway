import { avisosBuzonTick } from './avisosbuzon';
import { buzonesContratadosTick } from './buzonescontratados';
import { acusesTick } from './acusesolicitud';
import { borrarEquiposViejos } from './accesopanel';
import { aplicarRecuperaciones, borrarRecuperacionesViejas } from './recuperacionacceso';
import { borrarCodigosViejos } from './codigoseguridad';
import { borrarEnviosViejos } from './verificacionmovil';
import { cierresTick } from './cierresolicitud';
import { aiPricesTick } from './aiprices';
import { cicloIaTick } from './aiciclo';
import { serviciosSustitutosTick } from './aisustitutos';
import { asistenteTick, cerrarMeses } from './asistente';
import { auditSystem } from './audit';
import { fireAlert, resolveServiceAlerts } from './alerts';
import { billingAutomationTick } from './billingauto';
import { avisosRenovacionTick } from './avisorenovacion';
import { cobrosTarjetaTick } from './cobrotarjeta';
import { tarjetasTick } from './tarjetaguardada';
import { conexionesTick } from './conexiones';
import { sincronizarQonto } from './transferencias';
import { repasarPagosStripe, repasarPagosStripeConEstado } from './routes/billing';
import { comprobarCopiasExternas } from './copiasexternas';
import { cacheCompilacionTick } from './cachecompilacion';
import { backupSupported, createBackup, deleteBackup, listBackups } from './backups';
import { COPIAS_POR_DEFECTO } from './borradosintoken';
import { listProjects, listServicesForProjects, resolveAlertsByDedupe } from './db';
import { dockerAvailable } from './docker/client';
import { renovarContrasenasInvalidadas } from './mailwayrenovacion';
// Presupuestos y solicitudes: caducidad y recordatorio de los presupuestos enviados.
import { paqueteFacturasTick } from './paquetefacturas';
import { documentosTick } from './documentos';
import { contratosAutomaticosTick } from './firmaautomatica';
import { plazosTick } from './plazos';
import { registrosContenedoresTick } from './registroscontenedores';
import { exportacionesTick } from './exportaciones';
import { supresionesTick } from './supresion';
import { cuentaTick } from './cuentanubimio';
import { enOtroServidor } from './enotroservidor';
import { siActivo } from './esperavigia';
import { abrirEncargosPendientes } from './encargosagentes';
import { pedidosImpagadosTick } from './pedidosimpagados';
import { recomendacionesTick } from './premiosrecomendacion';
import { quotesTick } from './quotes';
import { avisosTick } from './avisoseguro';
import { solicitudesTick } from './requests';
import { presupuestosCorreoTick } from './presupuestocorreo';
import { altasTick } from './altaweb';
import { cierreCaptacionTick } from './captacioncircuito';
import { rebotesTick } from './captacionrebotes';
import { respuestasCaptacionTick } from './captacionrespuestas';
import { pruebaImagenes, pruebaTextos } from './cambiosweb';
import { lecturaActiva } from './correoagentes';
import { pruebasIaTick } from './pruebaia';
import { envioComercialTick } from './enviocomercial';
import { respuestasIaTick } from './respuestasia';
import { whatsappTick } from './whatsapp';
import { saldoDondominioTick } from './registrador';
import { trasladosEntradaTick } from './trasladoentrada';
import { cortesImpagoTick } from './corteimpago';
import { finesDeContratoTick } from './fincontrato';
import { dnssecTick } from './dnssec';
import { verificacionTitularTick } from './verificaciontitular';
import { renovacionesTick } from './renovaciones';
import { avisoPreciosTick } from './avisoprecios';
import { pendientesTick } from './resumendiario';
import { createSystemBackup, listSystemBackups, pruneSystemBackups } from './sysbackup';
import { copiaZonasTick } from './dnsservidor';
import { DatabaseConfig } from './types';
import { withDeadline } from './util';
import { registroScheduler, TICK_SCHEDULER_MS, type ResultadoScheduler } from './schedulerregistro';
import { vigilarDominiosTick } from './vigiladominios';
import { vigilarWebsTick } from './vigilaweb';

const TICK_MS = TICK_SCHEDULER_MS;
/** Hora local a partir de la cual se ejecutan los backups programados. */
const RUN_AFTER_HOUR = 4;
const SYSTEM_BACKUP_DEDUPE = 'system:backup';
/**
 * Tope de un volcado programado. El `exec` del volcado va por el cliente de
 * Docker sin tope, y un contenedor colgado dejaba el ciclo entero —backups,
 * facturación, corte por impago— parado hasta reiniciar Skyway.
 */
const BACKUP_DEADLINE_MS = 12 * 60_000;
/** Lo que se espera al banco y a Stripe antes de seguir. Si no llega, la regla de impago ya no decide nada. */
const COBROS_DEADLINE_MS = 60_000;

function isDue(schedule: 'daily' | 'weekly', newestTs: number, now: Date): boolean {
  if (now.getHours() < RUN_AFTER_HOUR) return false;
  const age = now.getTime() - newestTs;
  // Margen bajo el periodo exacto para que la hora de ejecución no vaya
  // deslizándose día a día.
  if (schedule === 'daily') return age > 20 * 3600_000;
  return age > 6.5 * 24 * 3600_000;
}

/**
 * Backup diario del propio skyway.db (usuarios, servicios, variables…).
 * No depende de Docker: aunque el daemon esté caído, el panel se protege.
 */
export async function systemBackupTick(now: Date): Promise<ResultadoScheduler> {
  const newestTs = listSystemBackups()[0]?.createdAt ?? 0;
  if (!isDue('daily', newestTs, now)) {
    // La copia que deja cada actualización (`scripts/skyway`) vale por la del día. Sin aplicar
    // aquí la retención, con una actualización diaria no se aplicaba nunca y se acumulaban todas.
    pruneSystemBackups(undefined, undefined, now);
    return { estado: 'skipped', motivo: 'not_due' };
  }
  try {
    const entry = await createSystemBackup();
    pruneSystemBackups();
    auditSystem('system_backup_created', `${entry.file} (programado diario)`);
    resolveAlertsByDedupe(SYSTEM_BACKUP_DEDUPE);
    return { estado: 'success' };
  } catch (err: any) {
    fireAlert({
      severity: 'warning',
      type: 'system_backup_failed',
      title: 'Copia de seguridad del panel fallida',
      message: `No se ha podido crear la copia diaria de la base de datos de Skyway: ${(err?.message || err).toString().slice(0, 300)}`,
      explanation:
        'Sin ella, una avería del disco supondría la pérdida de usuarios, proyectos y configuración. La causa habitual es el disco lleno. Puedes repetirla en Ajustes → Copias de seguridad del panel.',
      dedupeKey: SYSTEM_BACKUP_DEDUPE,
    });
    return { estado: 'failed', error: 'failure' };
  }
}

/**
 * Lo cobrado, antes que nada que reclame, cancele o corte: si el servidor ha
 * estado parado, el cliente pudo pagar mientras tanto.
 */
// El resultado pertenece a la llamada observada. Un marcador global puede
// avanzar por una pasada concurrente, y no demuestra el éxito de esta lectura.
function resultadoLectura(estado: 'completa' | 'incompleta' | 'no_configurada'): ResultadoScheduler {
  if (estado === 'no_configurada') return { estado: 'skipped', motivo: 'not_configured' };
  return estado === 'completa' ? { estado: 'success' } : { estado: 'failed', error: 'incomplete' };
}

async function qontoConRegistro(): Promise<ResultadoScheduler> {
  return resultadoLectura((await sincronizarQonto()).estadoLectura);
}

async function stripeConRegistro(): Promise<ResultadoScheduler> {
  return resultadoLectura((await repasarPagosStripeConEstado()).estadoLectura);
}

export async function leerCobros(observar = false): Promise<void> {
  const lecturas = observar
    ? [registroScheduler.ejecutar('qonto', qontoConRegistro), registroScheduler.ejecutar('stripe', stripeConRegistro)]
    : [sincronizarQonto(), repasarPagosStripe()];
  // Mantiene el plazo y la regla de impago anteriores: no cancela ni vuelve
  // a iniciar un trabajo que siga en curso tras vencer el plazo.
  await withDeadline(Promise.allSettled(lecturas), COBROS_DEADLINE_MS, 'La lectura de los cobros no ha terminado a tiempo');
}

async function tick(log: { warn: (msg: string) => void }): Promise<void> {
  const nowDate = new Date();
  borrarEnviosViejos(nowDate.getTime());
  borrarCodigosViejos(nowDate.getTime());
  borrarEquiposViejos(nowDate.getTime());
  borrarRecuperacionesViejas(nowDate.getTime());
  try {
    await aplicarRecuperaciones(nowDate.getTime());
  } catch (err: any) {
    log.warn(`Cambio de correo de acceso: ${err?.message || err}`);
  }
  await registroScheduler.ejecutar('copia_panel', () => systemBackupTick(nowDate));
  try {
    // Antes de facturar: las conversaciones adicionales del mes acabado entran en esa factura.
    cerrarMeses(nowDate.getTime());
  } catch (err: any) {
    log.warn(`Asistente con IA, cierre del mes: ${err?.message || err}`);
  }
  try {
    await leerCobros(true);
  } catch (err: any) {
    log.warn(err?.message || String(err));
  }
  // Contratos que terminan hoy: antes de facturar, para no cobrar una cuota que
  // vence al día siguiente. Los avisos salen en segundo plano; nunca lanza.
  void finesDeContratoTick(nowDate.getTime());
  // La evaluación inicia también algunos trabajos en segundo plano: el retorno
  // no prueba que cada operación comercial se haya completado.
  await registroScheduler.ejecutar('facturacion', () => {
    billingAutomationTick(nowDate);
    return { estado: 'checked' };
  });
  // Renovaciones con la tarjeta guardada: leer las tarjetas nuevas, avisar 30 días antes y cobrar
  // lo avisado. Sin esperarlas (hablan con Stripe y con el correo) y nunca lanzan ni se solapan.
  void tarjetasTick()
    .catch(() => undefined)
    .then(() => avisosRenovacionTick())
    .then(() => cobrosTarjetaTick())
    .catch(() => undefined);
  // La vigilancia comprueba los ficheros; sus propias alertas siguen diciendo
  // si las copias externas están fallando, no el resultado de esta lectura.
  await registroScheduler.ejecutar('copias_externas', () => {
    const estado = comprobarCopiasExternas(nowDate);
    if (estado === 'skipped') return { estado: 'skipped', motivo: 'not_configured' };
    if (estado === 'failed') return { estado: 'failed', error: 'incomplete' };
    return { estado: 'success' };
  });
  try {
    // Tarifa de los proveedores de IA al día (una vez al día): el margen se calcula sobre el
    // coste real, no sobre el que había cuando se configuró el gateway.
    await aiPricesTick(nowDate);
  } catch {
    /* la sincronización de precios es best-effort: sin red, se reintenta en el próximo tick */
  }
  // Vigilancia de ciclo de vida por proveedor, sin bloquear el resto ni generar contenido.
  void cicloIaTick(nowDate.getTime());
  // Los servicios que nombran un modelo retirado, de uno en uno (`aisustitutos.ts`).
  void serviciosSustitutosTick(nowDate.getTime()).catch((err) => log.warn(`Cambio de modelo de IA: ${err?.message || err}`));
  try {
    // Presupuestos y solicitudes: caduca los vencidos y manda un único
    // recordatorio unos días antes (no dependen de Docker).
    await quotesTick(nowDate.getTime());
    // Después de los cobros: un pedido que acaba de constar cobrado no se cancela.
    pedidosImpagadosTick(nowDate.getTime());
    recomendacionesTick(nowDate.getTime());
  } catch {
    /* aislado: un fallo con los presupuestos no debe tumbar el resto del tick */
  }
  try {
    // Cada web a medida aceptada abre su encargo, sin esperar a que nadie lo dé de alta.
    abrirEncargosPendientes();
  } catch (err: any) {
    log.warn(`Encargos web pendientes: ${err?.message || err}`);
  }
  // Solicitudes cuyo aviso no salió: correo caído o un reinicio a mitad. Sin esperarla y nunca lanza.
  void solicitudesTick(nowDate.getTime());
  void presupuestosCorreoTick();
  // Los demás avisos a la administración que no salieron. Sin esperarla y nunca lanza.
  void avisosTick(nowDate.getTime());
  void acusesTick(nowDate.getTime());
  // «Tu solicitud está resuelta», al cliente. Sin esperarla y nunca lanza.
  void cierresTick(nowDate.getTime());
  // Paquete anual de facturas (una comprobación al día): el del año anterior,
  // para que el host lo suba a las copias externas con bloqueo de 6 años. Sin
  // esperarlo (pinta un PDF por factura) y nunca lanza ni se solapa.
  void paqueteFacturasTick(nowDate);
  // Caché de compilación de Docker: repaso diario. Sin esperarlo y nunca lanza.
  void cacheCompilacionTick(nowDate.getTime(), (msg) => log.warn(msg));
  // Copia diaria del DNS, para que vaya en las copias externas. Sin esperarla y nunca lanza.
  void copiaZonasTick((msg) => log.warn(msg));
  // Alta automática de la web: dominio, DNS, publicación, buzón, recordatorios y
  // respuestas por correo. Sin esperarla (habla con registradores y Mailway) y
  // nunca lanza ni se solapa.
  void registroScheduler.ejecutar('alta_web', async () => {
    await altasTick(nowDate.getTime());
    // La rutina mantiene las incidencias de cada alta: su retorno no certifica el alta.
    return { estado: 'checked' };
  });
  // Captación: primero las respuestas de los negocios; después, su lectura con IA y el cierre de las
  // propuestas terminadas o sin respuesta. Sin esperarlas y nunca lanzan.
  void respuestasCaptacionTick(nowDate.getTime()).then(() => Promise.all([respuestasIaTick(), cierreCaptacionTick()]));
  // Las pruebas de la IA que prepara los cambios de una web, si faltan. Sin esperarlas y nunca lanzan.
  if (lecturaActiva()) void pruebasIaTick([pruebaTextos, pruebaImagenes], nowDate.getTime());
  // Correos de propuesta devueltos y, con lo leído, el freno del envío a negocios. Sin esperarlos y nunca lanzan.
  void rebotesTick(nowDate.getTime()).then(() => envioComercialTick(nowDate.getTime()));
  // Asistente con IA: conversaciones terminadas y avisos de uso. Sin esperarla y nunca lanza.
  void asistenteTick(nowDate.getTime());
  // WhatsApp: purga a los 12 meses y altas atascadas. Nunca lanza.
  void whatsappTick(nowDate.getTime());
  // Conexiones: que cada clave guardada siga valiendo, cada 6 h. Sin esperarla (habla con cada servicio) y nunca lanza.
  void conexionesTick(nowDate.getTime());
  // Saldo de Dondominio cada 6 h: sin saldo no se compran ni se renuevan los .es. Nunca lanza.
  void saldoDondominioTick(nowDate.getTime());
  // Impago y fin del contrato: parar o volver a arrancar la web y suspender o reactivar el correo
  // de las cuentas que lo tengan pendiente (Docker o Mailway pudieron no estar).
  // Sin esperarlo y nunca lanza.
  void cortesImpagoTick();
  // Renovaciones anuales: recordatorio al cliente y renovación del dominio solo
  // tras cobrar. Sin esperarla (habla con los registradores) y nunca se solapa.
  void renovacionesTick(nowDate.getTime());
  // Dominios que traen los clientes: añadir a su cuenta los que ya han llegado, cada 30 minutos. Sin esperarla y nunca lanza ni se solapa.
  void trasladosEntradaTick(nowDate.getTime());
  // DNSSEC de los dominios de clientes: activar, desactivar y comprobar. Sin esperarla y nunca lanza ni se solapa.
  void dnssecTick(nowDate.getTime());
  // Correo del titular de cada dominio sin confirmar: aviso al cliente antes de que el registrador lo suspenda. Sin esperarla y nunca lanza ni se solapa.
  void verificacionTitularTick(nowDate.getTime());
  // Buzones casi llenos: aviso al cliente, cada 6 horas. Sin esperarla (habla con Mailway) y nunca lanza ni se solapa.
  void avisosBuzonTick(nowDate.getTime());
  // Buzones contratados: lo que paga cada cuenta y lo que aplica Mailway, cada 10 minutos. Sin esperarla y nunca lanza ni se solapa.
  void buzonesContratadosTick(nowDate.getTime());
  // Documentos firmados: justificante y copia al cliente que no salieron a la
  // primera. Sin esperarla y nunca lanza ni se solapa.
  void documentosTick(nowDate.getTime());
  // Contratos aceptados al contratar que no se generaron a la primera. Nunca lanza ni se solapa.
  void contratosAutomaticosTick(nowDate.getTime());
  // Plazos de conservación (RGPD 3): actividad, correo enviado, captación y
  // aceptaciones del contrato; una vez al día como mucho y nunca lanza.
  plazosTick(nowDate.getTime());
  // Registros de todos los contenedores del servidor: 90 días como máximo. Una
  // vez al día, sin esperarla; nunca lanza ni se solapa.
  void registrosContenedoresTick(nowDate.getTime());
  // ZIP de exportaciones caducados (7 días) y preparaciones interrumpidas.
  void exportacionesTick(nowDate.getTime());
  // Supresiones pendientes (Mailway o Docker no respondían) y certificados sin enviar.
  void supresionesTick(nowDate.getTime());
  // Cuenta Nubimio: Mailway sabe adónde lleva «Accede con tu cuenta…». Solo
  // escribe si cambia la dirección o el nombre de este panel; nunca lanza.
  await cuentaTick();
  // Dominios: DNS y certificado de cada nombre, por lotes. Sin esperarla (una
  // resolución lenta no debe retrasar las copias) y nunca lanza ni se solapa.
  void vigilarDominiosTick(nowDate.getTime());
  // Webs: que la portada de cada dominio responda. Sin esperarla; nunca lanza ni se solapa.
  void vigilarWebsTick(nowDate.getTime());
  // «Pendiente»: alertas de lo que nadie avisaba y resumen diario al propietario (no dependen de Docker; nunca lanza).
  await pendientesTick(nowDate);
  // Precios rebajados desde el panel de Nubimio que un reinicio dejó sin avisar.
  await avisoPreciosTick();
  if (!(await dockerAvailable())) return;
  try {
    // Contraseñas de aplicación que Mailway ha invalidado al cambiar de motor:
    // se renuevan y se vuelve a desplegar el servicio. Con Docker disponible
    // (sin él no se podría desplegar) y antes de los volcados, que pueden
    // tardar minutos y retrasarían la reparación.
    await renovarContrasenasInvalidadas((msg) => log.warn(msg));
  } catch (err: any) {
    log.warn(`Renovación de contraseñas de aplicación: ${err?.message || err}`);
  }
  const now = nowDate;

  const projects = listProjects();
  const servicesByProject = listServicesForProjects(projects.map((p) => p.id));
  for (const project of projects) {
    // En otro servidor, aquí la base está parada: el volcado fallaría cada día.
    if (enOtroServidor(project.id)) continue;
    for (const service of servicesByProject.get(project.id) ?? []) {
      if (service.type !== 'database' || !backupSupported(service)) continue;
      const cfg = service.config as DatabaseConfig;
      const schedule = cfg.backupSchedule;
      if (schedule !== 'daily' && schedule !== 'weekly') continue;

      const backups = listBackups(service.id);
      const newestTs = backups[0]?.createdAt ?? 0;
      if (!isDue(schedule, newestTs, now)) continue;

      try {
        const entry = await withDeadline(
          createBackup(project, service),
          BACKUP_DEADLINE_MS,
          'El volcado no ha terminado en 12 minutos y se ha dado por fallido',
        );
        auditSystem('backup_created', `${service.name}: ${entry.file} (programado ${schedule})`);
        resolveServiceAlerts(service.id, 'backup_failed', false);

        const retention = cfg.backupRetention && cfg.backupRetention > 0 ? cfg.backupRetention : COPIAS_POR_DEFECTO;
        const current = listBackups(service.id);
        for (const old of current.slice(retention)) {
          deleteBackup(service.id, old.file);
        }
      } catch (err: any) {
        fireAlert({
          severity: 'warning',
          type: 'backup_failed',
          serviceId: service.id,
          title: `Copia de seguridad fallida: ${service.name}`,
          message: `No se ha podido crear la copia ${schedule === 'daily' ? 'diaria' : 'semanal'} de «${service.name}», del proyecto «${project.name}»: ${(err?.message || err).toString().slice(0, 300)}`,
          explanation:
            'Se vuelve a intentar cada 10 minutos. Las causas habituales son la base de datos parada o el disco lleno. Puedes crear una copia manual en la pestaña «Backups» del servicio.',
          dedupe: true,
        });
      }
    }
  }
}

let interval: NodeJS.Timeout | null = null;
let vigilanciaRegistro: NodeJS.Timeout | null = null;
let tickRunning = false;

export function startScheduler(log: { warn: (msg: string) => void }): void {
  if (interval) return;
  registroScheduler.inicializar();
  // Distinto temporizador: aunque tickRunning siga ocupado, se ven sus atrasos.
  vigilanciaRegistro = setInterval(() => registroScheduler.comprobar(), 60_000);
  vigilanciaRegistro.unref();
  interval = setInterval(() => {
    // Sin solape: un backup grande puede tardar más que el intervalo, y el
    // tick siguiente volvería a verlo «pendiente» y lanzaría otro volcado
    // encima del que aún está en marcha.
    if (tickRunning) return;
    tickRunning = true;
    registroScheduler.ejecutar('ciclo', async () => {
      let activo = false;
      await siActivo(() => {
        activo = true;
        return tick(log);
      });
      return activo ? { estado: 'success' } : { estado: 'skipped', motivo: 'not_active' };
    })
      .catch(() => log.warn('No se pudo completar el registro del planificador.'))
      .finally(() => {
        tickRunning = false;
      });
  }, TICK_MS);
  interval.unref();
}

/** Apagado ordenado: no arranca ningún ciclo más (el que esté en curso termina). */
export function stopScheduler(): void {
  if (interval) clearInterval(interval);
  if (vigilanciaRegistro) clearInterval(vigilanciaRegistro);
  interval = null;
  vigilanciaRegistro = null;
}

