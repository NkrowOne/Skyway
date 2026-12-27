import { vigilarAccesosTick } from './vigiaaccesos';
import { vigilarEscudoTick } from './vigiaescudo';
import { iniciarRepasoCuadreStripe } from './stripecuadre';
import { iniciarRepasoPagosStripe } from './routes/billing';
import { iniciarRepasoQonto } from './transferencias';
import { iniciarLegalWeb } from './legalweb';
import { iniciarTrasladosEntrada } from './trasladoentrada';
import { iniciarIncidenciasCorreo } from './incidenciascorreo';
import { iniciarMedicion } from './medicion/webs';
import { iniciarTrasReinicio } from './trasreinicio';
import { iniciarVisitas } from './visitas';
import { FastifyInstance } from 'fastify';
import { buildApp } from './app';
import { prepararSecretos } from './ajustessecretos';
import { avisarSecretosIlegibles } from './avisosecretos';
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { config, ensureDataDirs } from './config';
import { estrenarWebsDePrueba } from './borradosintoken';
import { estrenarCuentaPropia } from './cuentapropia';
import { closeDb, initDb, markStaleDeploymentsFailed } from './db';
import { abortActiveDeployments, limpiarIntercambiosAlArrancar, resumeInterruptedDeployments } from './deploy/deployer';
import { avisarServiciosQuePasanAUnaSolaCopia } from './deploy/avisoestrategia';
import { marcarCambiosInterrumpidos } from './domainmigration';
import { panelDomainWarning } from './paneldomain';
import { refreshTraefikAcme } from './tls';
import { iniciarVigilanciaProxy, vigilarPasarelaSftp } from './proxyconfianza';
import { dockerAvailable } from './docker/client';
import { comprobarIntegridad } from './hilobase';
import { limpiarCopiasAMedias } from './sysbackup';
import { detenerTraslado, trasladarRegistros } from './trasladoregistros';
import { ensureNetwork, EDGE_NETWORK } from './docker/networks';
import { conciliarYAnotar, detenerVigilanciaRedes, iniciarVigilanciaRedes } from './redesborde';
import { revisarAislamiento } from './aislamientored';
import { startMonitor, stopMonitor } from './monitor';
import { closeAllSse } from './sse';
import { startScheduler, stopScheduler } from './scheduler';
import { cuentaTick } from './cuentanubimio';
import { cuandoActivo, detenerVigilanciaEspera, iniciarVigilanciaEspera } from './esperavigia';
import { startAutoDeploy, stopAutoDeploy } from './autodeploy';
import { startServerWatch, stopServerWatch } from './servers';
import { migrarVinculosACuentas } from './mailwaycuentas';
import { limpiarCopiasDeWebsAMedias } from './archivosweb';
import { limpiarTemporales } from './sitios';
import { compactarBaseUnaVez } from './borradoreal';
import { importarSupresionesTrasRestaurar, revisarSupresiones } from './supresion';
import { migrarInformesImportacion } from './railway/report';

async function main(): Promise<void> {
  ensureDataDirs();
  initDb();
  estrenarCuentaPropia();
  estrenarWebsDePrueba();
  const informesPendientes = migrarInformesImportacion();
  if (informesPendientes) console.warn(`No se han podido proteger ${informesPendientes} informes de importación; se reintentará en el siguiente arranque.`);
  // Antes de escuchar: bloquea la base mientras dura. Una sola vez.
  if (compactarBaseUnaVez() === 'fallo') console.warn('No se ha podido compactar la base de datos: se repite en el próximo arranque.');
  // RGPD 2: tras restaurar una copia, las supresiones posteriores se vuelven a aplicar (Legal).
  importarSupresionesTrasRestaurar(config.dataDir);
  revisarSupresiones();
  // Subidas de webs estáticas que cortó el apagado anterior.
  limpiarTemporales();
  limpiarCopiasDeWebsAMedias();
  // Copias del panel que cortó el apagado anterior.
  limpiarCopiasAMedias();

  const stale = markStaleDeploymentsFailed();
  const app = buildApp();

  if (stale > 0) app.log.warn(`${stale} despliegues interrumpidos marcados como fallidos`);
  const avisoDominio = panelDomainWarning();
  if (avisoDominio) app.log.warn(avisoDominio);
  const ilegibles = prepararSecretos();
  if (ilegibles.length > 0) {
    app.log.warn(`Ajustes que no se pueden descifrar: ${ilegibles.join(', ')}. Falta su clave en la carpeta de datos.`);
    avisarSecretosIlegibles(ilegibles);
  }

  const conDocker = await dockerAvailable(true);
  if (conDocker) {
    try {
      await ensureNetwork(EDGE_NETWORK);
    } catch (err) {
      app.log.warn({ err }, 'No se pudo crear la red edge de Traefik');
    }
    // Lo primero con Docker: si docker-compose acaba de recrear Traefik (una
    // actualización), ha nacido sin las redes de borde de los proyectos y sus
    // dominios no responden hasta que se le devuelven (redesborde.ts).
    iniciarVigilanciaRedes((msg) => app.log.warn(msg));
    await conciliarYAnotar('arranque');
  } else {
    app.log.warn('Docker no está disponible: los despliegues fallarán hasta que el daemon sea accesible');
  }

  startMonitor({ warn: (msg) => app.log.warn(msg) });
  startScheduler({ warn: (msg) => app.log.warn(msg) });
  startAutoDeploy({ warn: (msg) => app.log.warn(msg) });
  startServerWatch({ warn: (msg) => app.log.warn(msg) });
  // Cuenta Nubimio: al arrancar, Mailway vuelve a saber adónde lleva su botón
  // de acceso (el planificador lo repasa después). Nunca lanza.
  cuandoActivo(cuentaTick);
  // El correo real de Traefik decide si hay TLS (tls.ts): se lee ya, antes de
  // que el panel o un despliegue lo pregunten.
  void refreshTraefikAcme();
  // Sin TRUST_PROXY, X-Forwarded-For solo cuenta desde loopback y desde las IP
  // de Traefik, que se leen de Docker y se refrescan (proxyconfianza.ts).
  if (config.trustProxyAuto) iniciarVigilanciaProxy((msg) => app.log.warn(msg));
  else vigilarPasarelaSftp();
  // Restos de un intercambio que el reinicio cortó a mitad («--next», «--prev»):
  // un bot podía quedarse con dos copias vivas hasta su siguiente despliegue.
  // Solo se encola su limpieza (por la cola de cada servicio) y va ANTES del
  // reintento automático, que se encola detrás y nunca coincide con ella.
  if (conDocker) {
    try {
      const { servicios, contenedores } = await limpiarIntercambiosAlArrancar((msg) => app.log.warn(msg));
      if (contenedores > 0) {
        app.log.warn(`Restos de intercambios interrumpidos: ${contenedores} contenedores de ${servicios} servicios; se retiran en segundo plano`);
        auditSystem('swap_leftovers_cleaned', `${contenedores} contenedores de ${servicios} servicios`);
      }
    } catch (err) {
      app.log.warn({ err }, 'No se pudieron revisar los restos de intercambios interrumpidos');
    }
  }
  // Una sola vez por instalación: los servicios ya desplegados que su próximo
  // despliegue hará con «una sola copia» (antes, siempre «sin corte»), avisados
  // en Alertas antes de que se note.
  try {
    const avisados = avisarServiciosQuePasanAUnaSolaCopia();
    if (avisados > 0) app.log.info(`${avisados} servicios pasan a desplegarse con una sola copia: aviso en Alertas`);
  } catch (err) {
    app.log.warn({ err }, 'No se pudo avisar de los servicios que pasan a una sola copia');
  }
  // Lo que cortó el reinicio anterior: alerta y, una sola vez, reintento.
  try {
    const { retried, alerted } = resumeInterruptedDeployments();
    if (alerted > 0) app.log.warn(`${alerted} despliegues interrumpidos por el reinicio: ${retried} reintentados automáticamente`);
  } catch (err) {
    app.log.warn({ err }, 'No se pudieron reanudar los despliegues interrumpidos');
  }
  // Los cambios de dominio que el reinicio cortó a mitad de pasar, volver o
  // dar de baja: quedan con un error y «Reintentar» (no se reanudan solos).
  try {
    const { interrumpidos } = marcarCambiosInterrumpidos();
    if (interrumpidos > 0) app.log.warn(`${interrumpidos} cambios de dominio interrumpidos por el reinicio`);
  } catch (err) {
    app.log.warn({ err }, 'No se pudieron revisar los cambios de dominio interrumpidos');
  }
  // Los servicios que siguen en la red compartida (lo desplegado antes de las
  // redes de borde por proyecto): una alerta que lo dice, y se cierra sola
  // cuando no queda ninguno. En segundo plano y cada diez minutos.
  if (conDocker) {
    void revisarAislamiento().catch(() => undefined);
    setInterval(() => void revisarAislamiento().catch(() => undefined), 10 * 60_000).unref();
    // El escudo de las webs falla abierto: cada minuto, y no con el planificador
    // (cada diez), para que el aviso llegue enseguida.
    setInterval(() => void vigilarEscudoTick(), 60_000).unref();
  }
  // SSH y puertos abiertos: el servidor los lee cada día (scripts/accesos/accesos.sh).
  setInterval(vigilarAccesosTick, 5 * 60_000).unref();
  // Cobros de Stripe sin comisión conocida todavía: se repasan cada 15 minutos.
  iniciarRepasoCuadreStripe();
  // Pagos con Stripe cuyo aviso no ha llegado: también cada 15 minutos.
  iniciarRepasoPagosStripe();
  // Transferencias recibidas en Qonto: se leen cada 10 minutos (y al llegar su aviso).
  iniciarRepasoQonto();
  // Versión de los documentos legales: se lee de la web al arrancar y cada 15 minutos.
  iniciarLegalWeb();
  // Dominios que traen los clientes: qué ha sido de su código y cuáles han llegado ya.
  iniciarTrasladosEntrada();
  // Lo que cayó con un reinicio y Docker no vuelve a encender; y Traefik, siempre en marcha.
  if (conDocker) iniciarTrasReinicio((msg) => app.log.warn(msg));
  // Visitas de las webs: el registro de Traefik se lee y se cuenta cada minuto.
  if (conDocker) iniciarVisitas((msg) => app.log.warn(msg));
  // Analítica completa: qué webs miden. Lo que envían lo recibe el medidor, en otro proceso.
  iniciarMedicion((msg) => app.log.warn(msg));
  // Incidencias que detecta Mailway: se leen cada dos minutos y salen en Alertas y en sus canales.
  iniciarIncidenciasCorreo();
  auditSystem('server_started', `v${config.version}`);

  installProcessHandlers(app);

  await app.listen({ port: config.port, host: config.host });
  app.log.info(`Skyway listo en http://localhost:${config.port}`);
  // Solo trabaja el servidor que atiende el nombre del panel. Se pregunta ya, con
  // el panel atendiendo, y después cada pocos minutos.
  iniciarVigilanciaEspera((msg) => app.log.warn(msg));

  void revisarIntegridad(app);
  // Registros de despliegues de versiones anteriores, a su tabla y sin prisa.
  void trasladarRegistros().catch((err: unknown) => {
    app.log.warn({ err }, 'Traslado de los registros de despliegues: sigue en el próximo arranque');
  });

  // Vínculos de correo de antes de compartir un cliente por cuenta: se pasan
  // al de su cuenta en segundo plano, sin retrasar el arranque. Lo que falle
  // se registra y se reintenta al abrir el correo del proyecto.
  cuandoActivo(() =>
    migrarVinculosACuentas((msg) => app.log.warn(msg)).catch((err: unknown) => {
      app.log.warn({ err }, 'Migración de los clientes de correo por cuenta');
    }),
  );
}

/**
 * Integridad de la BD del panel: detectar corrupción (disco, apagón) al
 * arrancar, cuando aún hay backups recientes, y no semanas después. Va en otro
 * hilo y con el panel ya atendiendo, así que no retrasa el arranque.
 */
async function revisarIntegridad(app: FastifyInstance): Promise<void> {
  try {
    const integrity = await comprobarIntegridad();
    if (!integrity) return;
    app.log.error(`Integridad de skyway.db comprometida: ${integrity}`);
    // La alerta va antes que la auditoría: con la base dañada puede fallar cualquiera de las dos.
    fireAlert({
      severity: 'critical',
      type: 'db_integrity',
      title: 'Base de datos del panel dañada',
      message: `La comprobación de integridad de skyway.db falló al iniciar: ${integrity.slice(0, 300)}`,
      explanation:
        'Restaura la copia más reciente (Ajustes → Copias de seguridad del panel, o /data/backups/skyway/) deteniendo Skyway y reemplazando /data/skyway.db. Comprueba también el estado del disco.',
      dedupeKey: 'system:db-integrity',
    });
    auditSystem('db_integrity_failed', integrity.slice(0, 300));
  } catch (err) {
    // Sin resultado no se sabe nada de la base: queda en el registro, sin alerta crítica.
    app.log.warn({ err }, 'No se pudo completar la comprobación de integridad de skyway.db');
  }
}

/** Margen para terminar lo que esté en curso antes de matar el proceso. */
const SHUTDOWN_GRACE_MS = 10_000;

/**
 * Ciclo de vida del proceso.
 *
 * Sin esto, un rechazo de promesa sin capturar tumba Node sin dejar rastro de
 * dónde venía —y con `restart: unless-stopped` el contenedor vuelve solo, así
 * que el fallo se repite en silencio—; y un `docker compose down` mataba el
 * proceso en seco, dejando la base con el WAL a medio consolidar y los
 * despliegues en curso sin marcar.
 */
function installProcessHandlers(app: FastifyInstance): void {
  // Un rechazo sin capturar es un fallo real, pero no una razón para tirar el
  // panel entero: se registra con su traza y el servidor sigue en pie.
  process.on('unhandledRejection', (reason) => {
    app.log.error({ err: reason }, 'Promesa rechazada sin capturar');
  });

  // Una excepción sin capturar SÍ deja el proceso en estado dudoso: se registra
  // y se sale, que es lo que permite a Docker levantarlo limpio.
  process.on('uncaughtException', (err) => {
    app.log.fatal({ err }, 'Excepción sin capturar: cerrando');
    void shutdown(app, 1);
  });

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      app.log.info(`${signal} recibido: cerrando ordenadamente`);
      void shutdown(app, 0);
    });
  }
}

let shuttingDown = false;

async function shutdown(app: FastifyInstance, code: number): Promise<void> {
  // Un segundo Ctrl+C (o una excepción durante el cierre) no debe reentrar.
  if (shuttingDown) return;
  shuttingDown = true;

  // Reloj de seguridad: si algo se queda colgado —una conexión SSE que no
  // cierra, un build a medias— se sale igual en vez de quedarse esperando.
  const forced = setTimeout(() => {
    app.log.warn('El cierre ordenado no terminó a tiempo: salida forzada');
    process.exit(code);
  }, SHUTDOWN_GRACE_MS);
  forced.unref();

  // Primero los temporizadores de fondo: que no arranque un ciclo nuevo
  // (un backup, un sondeo de repos) a mitad del cierre.
  stopMonitor();
  stopScheduler();
  detenerTraslado();
  stopAutoDeploy();
  stopServerWatch();
  detenerVigilanciaEspera();
  detenerVigilanciaRedes();
  // Los streams SSE no terminan solos: se cierran antes de que `app.close()`
  // se ponga a esperarlos.
  closeAllSse();
  // Los despliegues en marcha: sus procesos hijos (git, docker build) quedarían
  // huérfanos y la fila en «building» hasta el siguiente arranque. Se les da
  // un momento para dejar su estado escrito antes de cerrar la base.
  try {
    const aborted = await abortActiveDeployments();
    if (aborted > 0) app.log.warn(`${aborted} despliegues en marcha interrumpidos por el apagado`);
  } catch (err) {
    app.log.warn({ err }, 'Error interrumpiendo los despliegues en marcha');
  }
  try {
    // Cierra la escucha y espera a las peticiones en vuelo.
    await app.close();
  } catch (err) {
    app.log.warn({ err }, 'Error cerrando el servidor HTTP');
  }
  closeDb();
  clearTimeout(forced);
  process.exit(code);
}

main().catch((err) => {
  console.error('Error fatal al iniciar Skyway:', err);
  process.exit(1);
});
