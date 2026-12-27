import fs from 'fs';
import path from 'path';
import Fastify, { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { correoRoutes } from './routes/correo';
import { correosPreparadosRoutes } from './routes/correospreparados';
import { ZodError } from 'zod';
import { COOKIE_NAME, currentUser } from './auth';
import { claveGestionDe, resolverGestion, responderRechazoGestion } from './gestionauth';
import { admitirEnvio, anotarEnvio } from './enviosgestion';
import { claveCaptacionDe, resolverCaptacion, responderRechazoCaptacion } from './captacionauth';
import { claveAgentes } from './agentesauth';
import { claveAlojamiento } from './alojamientoauth';
import { anotarTokenAdministrador } from './agentesrelevo';
import { claveEncargos } from './encargoswebauth';
import { claveWhatsappDe, resolverWhatsapp, responderRechazoWhatsapp } from './whatsappauth';
import { config } from './config';
import { asegurarEnDisco } from './db';
import { authRoutes, estadoDeSesion } from './routes/auth';
import { admiteSesionInicial, paginaConSesion } from './sesioninicial';
import { connectorRoutes } from './routes/connectors';
import { githubRoutes } from './routes/github';
import { workspaceRoutes } from './routes/workspaces';
import { planRoutes } from './routes/plans';
import { billingRoutes } from './routes/billing';
import { accountingRoutes } from './routes/accounting';
import { qontoRoutes } from './routes/qonto';
import { productRoutes } from './routes/products';
import { subscriptionRoutes } from './routes/subscriptions';
import { usageRoutes } from './routes/usage';
import { aiGatewayRoutes } from './routes/aigateway';
import { asistenteRoutes } from './routes/asistente';
import { projectRoutes } from './routes/projects';
import { projectAiRoutes } from './routes/projectai';
import { serviceRoutes } from './routes/services';
import { stackRoutes } from './routes/stacks';
import { deploymentRoutes } from './routes/deployments';
import { streamRoutes } from './routes/streams';
import { systemRoutes } from './routes/system';
import { registrosRoutes } from './routes/registros';
import { webhookRoutes } from './routes/webhooks';
import { securityRoutes } from './routes/security';
import { alertRoutes } from './routes/alerts';
import { importRoutes } from './routes/import';
import { migrateRoutes } from './routes/migrate';
import { opsRoutes } from './routes/ops';
import { domainRoutes } from './routes/domains';
import { passkeyRoutes } from './routes/passkeys';
import { tokenRoutes } from './routes/tokens';
import { userRoutes } from './routes/users';
import { dbConsoleRoutes } from './routes/dbconsole';
import { fileRoutes } from './routes/files';
import { monitorRoutes } from './routes/monitor';
import { metricsRoutes } from './routes/metrics';
import { statusRoutes } from './routes/status';
import { websiteRoutes } from './routes/websites';
import { helpRoutes } from './routes/help';
import { mailwayRoutes } from './routes/mailway';
import { cloudflareRoutes } from './routes/cloudflare';
import { domainMigrationRoutes } from './routes/domainmigrations';
import { sitioRoutes } from './routes/sitios';
import { webdavRoutes } from './routes/webdav';
// Área de clientes: API del portal (claves skp_), sus ajustes y el salto (SSO) al panel.
import { portalRoutes } from './routes/portal';
import { portalAdminRoutes } from './routes/portaladmin';
import { portalArchivosRoutes } from './routes/portalarchivos';
import { portalControlRoutes } from './routes/portalcontrol';
import { portalGestionRoutes } from './routes/portalgestion';
import { cuentaRoutes } from './routes/cuenta';
import { cuentaCorreoRoutes } from './routes/cuentacorreo';
import { skywaySsoRoutes } from './sso';
// Presupuestos y solicitudes: presupuestos, solicitudes y alta de cliente en un paso.
import { quoteRoutes } from './routes/quotes';
import { recomendacionesRoutes } from './routes/recomendaciones';
import { altaWebRoutes } from './routes/altaweb';
import { registerRegistradorRoutes } from './routes/registrador';
import { requestRoutes } from './routes/requests';
import { onboardingRoutes } from './routes/onboarding';
import { timelineRoutes } from './routes/timeline';
import { serverRoutes } from './routes/servers';
import { portalActividadRoutes } from './routes/portalactividad';
import { analiticaRoutes } from './routes/analitica';
import { portalResenasRoutes, resenasAdminRoutes, resenasPublicasRoutes } from './routes/resenasgoogle';
import { portalVisitasRoutes, visitasRoutes } from './routes/visitas';
import { exportacionesRoutes } from './routes/exportaciones';
import { supresionRoutes } from './routes/supresion';
import { launchRoutes } from './routes/launch';
import { portalServiciosRoutes } from './routes/portalservicios';
import { conexionesRoutes } from './routes/conexiones';
import { pendientesRoutes } from './routes/pendientes';
// Panel de Nubimio: claves de gestión (skg_) y las rutas propias de ese panel.
import { gestionRoutes } from './routes/gestion';
import { captacionRoutes } from './routes/captacion';
import { listaRobinsonRoutes } from './routes/listarobinson';
import { envioComercialRoutes } from './routes/enviocomercial';
import { correoAgentesRoutes } from './routes/correoagentes';
import { agentesRoutes } from './routes/agentes';
import { alojamientoRoutes } from './routes/alojamiento';
import { encargosWebRoutes } from './routes/encargosweb';
import { minutosRoutes } from './routes/minutos';
import { whatsappRoutes } from './routes/whatsapp';
import { vistaClienteRoutes } from './routes/vistacliente';
import { whatsappBandejaRoutes } from './routes/whatsappbandeja';
import { smsRoutes } from './routes/sms';
import { documentosRoutes } from './routes/documentos';
import { registrosProteccionRoutes } from './routes/registrosproteccion';
import { gastosRoutes } from './routes/gastos';
import { legalRoutes } from './routes/legal';
// Páginas de error de las webs alojadas: las pide Traefik cuando una web no carga.
import { paginaErrorRoutes } from './routes/paginaerror';
import { superaTopeElementos } from './topecuerpo';
import { admitidaEnEspera, enEspera, RECHAZO_EN_ESPERA, REINTENTAR_EN_S } from './espera';
import { esperaRoutes } from './routes/espera';
// Registra las guardas del tope de la cuenta en `db.ts` (alta y edición de servicios).
import './tope';
// Se apunta a los cobros: aviso a la administración y confirmación al cliente.
import './pagorecibido';
// Después de los presupuestos: quien se apunta antes a un cobro lo ve sin registrar (`pagos.ts`).
import { aprobacionesRoutes } from './routes/aprobaciones';
import { esPasarelaSftp, revisarProxyNoReconocido } from './proxyconfianza';
import { fireAlert } from './alerts';
import { copiasExternasRoutes } from './routes/copias';
import { ordenesRoutes } from './routes/ordenes';

const METODOS_SEGUROS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Rutas cuyo cuerpo no pasa por el tope de elementos (ver `topecuerpo.ts`).
 * Se comparan con el patrón de la ruta (`req.routeOptions.url`), no con la URL
 * que envía el cliente: una petición a otra ruta no puede acogerse a la
 * excepción retocando su URL o su query. Ninguna valida el cuerpo con zod,
 * que es lo que el tope protege; si una ruta nueva bajo estos prefijos lo
 * hiciera, tendría que acotarse ella misma.
 *
 * - `/gw/`: el proxy del gateway de IA reenvía el cuerpo al proveedor tal cual
 *   (historiales de chat, esquemas JSON de herramientas, partes multimodales),
 *   con su propio límite de 8 MB y la clave comprobada antes de leerlo. Una
 *   conversación larga con herramientas puede pasar del tope siendo legítima.
 * - `/api/webhooks/`: GitHub y Stripe, firmados con HMAC y leídos campo a
 *   campo. Un push de GitHub enumera los archivos de cada commit (hasta 3000
 *   por commit), y uno grande supera el tope dentro de 1 MB.
 */
const RUTAS_SIN_TOPE_ELEMENTOS = ['/gw/', '/api/webhooks/'];

/**
 * Defensa anti-CSRF para las peticiones que mutan estado autenticadas con la
 * COOKIE de sesión. `SameSite=Lax` ya frena a otros sitios, pero no a un
 * subdominio del mismo sitio: en Skyway las aplicaciones de los clientes viven
 * en subdominios del `rootDomain` del panel, así que una app desplegada por un
 * inquilino podía hacer POST al panel con la cookie del administrador que la
 * visitara. Un token Bearer no viaja solo, así que no necesita esta guarda; una
 * petición sin cookie tampoco (webhooks de GitHub/Stripe).
 *
 * Se mira primero `Sec-Fetch-Site`, que el navegador rellena sin que nadie
 * pueda falsearlo y que no depende de cómo reenvíe el Host el proxy; sin ella,
 * se compara el host de `Origin` con el de la petición.
 */
function rechazarPorOrigen(req: FastifyRequest): boolean {
  if (METODOS_SEGUROS.has(req.method)) return false;
  const cookie = req.headers.cookie;
  // Vale también para el nombre con `__Host-`, que termina igual.
  if (!cookie || !cookie.includes(`${COOKIE_NAME}=`)) return false;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return false;

  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite === 'same-origin' || fetchSite === 'none') return false;
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') return true;

  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !origin) return false;
  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    // `Origin: null` (iframe aislado, redirección desde otro sitio) o basura.
    return true;
  }
  // `URL.host` omite el puerto por defecto del esquema; la cabecera Host puede
  // llevarlo escrito («panel:443»). Se comparan ambos sin él.
  const puertoDefecto = originUrl.protocol === 'https:' ? ':443' : ':80';
  const normalizar = (h: string): string => h.toLowerCase().replace(new RegExp(`${puertoDefecto}$`), '');
  const originHost = normalizar(originUrl.host);
  // `req.host` es el Host con su puerto (X-Forwarded-Host si viene de un proxy
  // de confianza). En Fastify 5 `req.hostname` ya no lleva el puerto: con él,
  // un panel en un puerto propio (túnel a :4000) no coincidiría con su Origin.
  const hosts = [req.host, req.headers.host].filter((h): h is string => typeof h === 'string' && h.length > 0);
  return !hosts.some((h) => normalizar(h) === originHost);
}

/** Error que describe el interior del servidor y no una situación del usuario. */
function esErrorInterno(err: unknown): boolean {
  if (err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError || err instanceof SyntaxError) {
    return true;
  }
  const e = err as { code?: unknown; errno?: unknown } | null;
  if (typeof e?.code === 'string' && e.code.startsWith('SQLITE_')) return true;
  // Errores de sistema de Node (ENOENT, EACCES, ECONNREFUSED…) llevan `errno`.
  return typeof e?.errno === 'number';
}

/** Ruta para el registro, sin los tokens de los enlaces públicos (`by-token/<token>`, `altas/<token>`) ni lo que se busca, que suele ser un nombre o un teléfono. */
export function ocultarTokensDeRuta(url: string): string {
  return url.replace(/\/(by-token|altas)\/[A-Za-z0-9_-]{20,}/g, '/$1/***').replace(/([?&]buscar=)[^&]+/g, '$1***');
}

export function buildApp(): FastifyInstance {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL || 'info',
      // Los enlaces del cliente llevan su token en la ruta (presupuesto, alta de
      // la web): quien lea el registro no debe poder usarlos.
      serializers: {
        req(req: { method: string; url: string; hostname?: string; ip?: string }) {
          return { method: req.method, url: ocultarTokensDeRuta(req.url), hostname: req.hostname, remoteAddress: req.ip };
        },
      },
    },
    // Solo se confía en cabeceras de proxy de rangos privados/loopback por
    // defecto (ver config.trustProxy): impide falsear la IP del cliente. Con
    // Fastify 5 (desde 5.8.3), X-Forwarded-Host y X-Forwarded-Proto también
    // cuentan solo si la conexión llega de un proxy de confianza; antes se
    // aceptaban de cualquiera.
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
  });

  app.register(cookie);

  // La pasarela SFTP da a Internet: desde ella solo se atiende WebDAV, aunque
  // alguien se hiciera con ese contenedor.
  app.addHook('onRequest', async (req, reply) => {
    if (!esPasarelaSftp(req.socket.remoteAddress ?? '')) return;
    const ruta = req.routeOptions?.url;
    if (ruta === '/dav' || ruta === '/dav/*') return;
    return reply.code(403).send({ error: 'No permitido.' });
  });

  // Cabeceras de seguridad en todas las respuestas (no rompe la SPA: los
  // assets son del mismo origen). Las respuestas SSE hacen hijack y no pasan
  // por aquí, pero tampoco cargan HTML, así que no las necesitan.
  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    reply.header('Permissions-Policy', 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()');
    reply.header(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "base-uri 'self'",
        "object-src 'none'",
        "frame-ancestors 'none'",
        // `blob:`, solo para las imágenes del visor, que el navegador crea con el tipo que dicen sus bytes.
        "img-src 'self' data: blob:",
        // Los audios de WhatsApp, que sirve el propio panel.
        "media-src 'self'",
        "font-src 'self' data:",
        "style-src 'self' 'unsafe-inline'",
        "script-src 'self'",
        "connect-src 'self'",
        // github.com: crear la GitHub App exige que el NAVEGADOR envíe el
        // manifiesto por POST a github.com (no hay forma server-to-server).
        // Es el único destino externo admitido, y solo para formularios.
        "form-action 'self' https://github.com",
      ].join('; '),
    );
    // HSTS solo sobre HTTPS: en un túnel SSH por HTTP no debe fijarse.
    if (req.protocol === 'https') {
      reply.header('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    }
    // Las respuestas de la API llevan datos de la sesión: sin esto el navegador
    // podía guardarlas en la caché de historial y enseñarlas tras cerrar sesión
    // en un equipo compartido. Una ruta que quiera otra política la sobrescribe.
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');

    if (config.csrfOriginCheck && rechazarPorOrigen(req)) {
      req.log.warn({ origin: req.headers.origin, host: req.host, url: req.url }, 'Petición con cookie rechazada por origen');
      return reply.code(403).send({
        error:
          'Petición rechazada: su origen no coincide con el del panel. Si accedes a través de un proxy, ' +
          'configúralo para que reenvíe la cabecera Host (o X-Forwarded-Host) del navegador.',
      });
    }
  });

  // Clave de gestión (`skg_`, ver `gestionauth.ts`): se comprueba aquí, antes
  // que cualquier ruta, para que su lista cerrada no dependa de cómo se
  // autentica cada una. Una ruta que mira `currentUser` a mano, una pública o
  // una que espera otra credencial (`/api/portal/*`, `/gw/*`) responden lo
  // mismo a una clave que no las abre: el motivo y su `code`, sin ejecutarse.
  app.addHook('onRequest', async (req, reply) => {
    if (claveGestionDe(req) === null) return;
    if (resolverGestion(req)) return;
    responderRechazoGestion(req, reply);
    return reply;
  });

  // Clave de captación (`skc_`, ver `captacionauth.ts`): igual que la de
  // gestión, su lista cerrada se aplica aquí, antes que cualquier ruta.
  app.addHook('onRequest', async (req, reply) => {
    if (claveCaptacionDe(req) === null) return;
    if (resolverCaptacion(req)) return;
    responderRechazoCaptacion(req, reply);
    return reply;
  });

  // Clave de encargos (`ske_`, ver `encargoswebauth.ts`): la de los agentes que
  // construyen webs a medida, con su lista cerrada aplicada aquí.
  app.addHook('onRequest', async (req, reply) => {
    if (claveEncargos.de(req) === null) return;
    const key = claveEncargos.admitir(req, reply);
    if (!key) return reply;
    req.encargos = key;
  });

  // Clave de los agentes (`ska_`, ver `agentesauth.ts`): la de las sesiones de IA
  // que operan la plataforma, con su lista cerrada aplicada aquí. El actor va
  // puesto para que la auditoría la nombre en cualquier función compartida.
  app.addHook('onRequest', async (req, reply) => {
    if (claveAgentes.de(req) === null) return;
    const key = claveAgentes.admitir(req, reply);
    if (!key) return reply;
    req.agente = key;
    req.authActor = claveAgentes.actor(key);
  });
  // Clave de alojamiento (`skl_`, ver `alojamientoauth.ts`): la que un cliente crea
  // para sus propias webs, con su lista cerrada aplicada aquí.
  app.addHook('onRequest', async (req, reply) => {
    if (claveAlojamiento.de(req) === null) return;
    const key = claveAlojamiento.admitir(req, reply);
    if (!key) return reply;
    req.alojamiento = key;
    req.authActor = claveAlojamiento.actor(key);
  });
  // Qué rutas usa todavía un token de administrador: lo que falta por pasar a la clave.
  app.addHook('onResponse', async (req) => anotarTokenAdministrador(req));

  // Clave del WhatsApp (`skw_`, ver `whatsappauth.ts`): la del bot, con su
  // lista cerrada aplicada aquí, antes que cualquier ruta.
  app.addHook('onRequest', async (req, reply) => {
    if (claveWhatsappDe(req) === null) return;
    if (resolverWhatsapp(req)) return;
    responderRechazoWhatsapp(req, reply);
    return reply;
  });

  // Un DELETE u OPTIONS sin cuerpo (ni Content-Length ni Transfer-Encoding) que
  // trae `Content-Type: application/json` —scripts y agentes que mandan esa
  // cabecera en todas sus peticiones, `curl -X DELETE -H 'Content-Type:
  // application/json'`— funcionaba con Fastify 4, que en esos dos métodos no
  // analizaba el cuerpo; Fastify 5 lo analiza y responde 400 «Body cannot be
  // empty…». Sin cuerpo, la cabecera no describe nada: se retira para que la
  // API responda como antes. Ni la web ni `scripts/skyway` envían algo así.
  app.addHook('onRequest', async (req) => {
    if (req.method !== 'DELETE' && req.method !== 'OPTIONS') return;
    const headers = req.raw.headers;
    if (headers['content-type'] !== undefined && headers['content-length'] === undefined && headers['transfer-encoding'] === undefined) {
      delete headers['content-type'];
    }
  });

  // X-Forwarded-For desde una dirección privada que no es Traefik (ver
  // `proxyconfianza.ts`): la cabecera ya no cuenta, pero conviene saberlo. Es
  // un contenedor intentando falsear su IP o Traefik con una IP aún no leída;
  // en el segundo caso la relectura lo arregla antes de que la ruta use req.ip.
  app.addHook('onRequest', async (req) => {
    if (!config.trustProxyAuto) return;
    await revisarProxyNoReconocido(req.socket.remoteAddress, req.headers['x-forwarded-for'] !== undefined, (ip) => {
      try {
        fireAlert({
          severity: 'warning',
          type: 'proxy_no_reconocido',
          title: 'Cabecera de proxy desde una dirección no reconocida',
          message: `Llegan peticiones con X-Forwarded-For desde ${ip}, que no es el contenedor de Traefik. La cabecera se ignora.`,
          explanation:
            'Si es Traefik con otro nombre de contenedor, fija SKYWAY_TRAEFIK_CONTAINER o TRUST_PROXY; mientras tanto, todas las visitas comparten su IP en el límite de intentos de acceso. Si no, es un contenedor de la red intentando falsear su IP.',
          dedupeKey: 'system:proxy-no-reconocido',
        });
      } catch {
        /* el aviso del registro basta si la alerta no se puede guardar */
      }
    });
  });

  // Servidor en espera (`espera.ts`): se consulta, pero no se cambia nada del
  // negocio. Va después de `onRequest` (claves y cookie ya resueltas) y antes de
  // leer el cuerpo. Una ruta que no existe sigue su camino hasta el 404. No es
  // asíncrono: lo rechazado no llama a `seguir` y así nunca llega al manejador.
  app.addHook('preParsing', (req, reply, _cuerpo, seguir) => {
    const patron = req.routeOptions.url;
    if (!patron || !enEspera() || admitidaEnEspera(req.method, patron, () => currentUser(req)?.role === 'admin')) {
      seguir();
      return;
    }
    reply.header('retry-after', String(REINTENTAR_EN_S));
    void reply.code(503).send(RECHAZO_EN_ESPERA);
  });

  // Tope de elementos del cuerpo (aviso GHSA-mrhx-c7xc-m3w5 de zod 3, ver
  // `topecuerpo.ts`). En preValidation el cuerpo ya está analizado y aún no ha
  // corrido ningún handler ni esquema; registrado en la raíz y antes que las
  // rutas, lo heredan también los plugins encapsulados. La subida de archivos
  // recibe un Buffer, que no se recorre.
  app.addHook('preValidation', async (req, reply) => {
    const ruta = req.routeOptions.url ?? '';
    if (RUTAS_SIN_TOPE_ELEMENTOS.some((prefijo) => ruta.startsWith(prefijo))) return;
    if (superaTopeElementos(req.body)) {
      return reply.code(400).send({ error: 'La petición incluye demasiados elementos.', code: 'demasiados_elementos' });
    }
  });

  // Un formulario del panel de Nubimio vale una sola vez (`enviosgestion.ts`):
  // repetirlo da la misma respuesta, no otro cargo ni otro correo al cliente.
  app.addHook('preValidation', admitirEnvio);
  app.addHook('onSend', anotarEnvio);

  // Lo que se contesta como hecho ya está en el disco. Si el disco falla, el
  // cambio está guardado igualmente y la respuesta sale: se anota. Sin
  // promesas, como `anotarEnvio`: Fastify seguiría hasta el manejador tras un 401.
  app.addHook('onSend', (req, _reply, _cuerpo, seguir) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      try {
        asegurarEnDisco();
      } catch (err) {
        req.log.error({ err }, 'No se ha podido confirmar la escritura en el disco');
      }
    }
    seguir();
  });

  // Fastify 5 tipa el error como `unknown`; lo que llega aquí es lo que lanzan
  // las rutas y el propio Fastify, y se trata igual que antes.
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof ZodError) {
      const message = err.issues.map((i) => i.message).join('; ');
      return reply.code(400).send({ error: message });
    }
    const status = (err as any).statusCode && (err as any).statusCode >= 400 ? (err as any).statusCode : 500;
    if (status >= 500) req.log.error(err);
    else req.log.warn(err);
    // Los mensajes que lanza el propio código (`new Error('…')`) están pensados
    // para el usuario y se devuelven. Los de un fallo de programación o del
    // sistema (TypeError, error de SQLite, ENOENT…) describen las tripas del
    // servidor —rutas de fichero, nombres de columna— y no le sirven a nadie
    // que no tenga ya el log: se sustituyen por un mensaje genérico.
    const message = status >= 500 && esErrorInterno(err) ? 'Error interno' : err.message || 'Error interno';
    return reply.code(status).send({ error: message });
  });

  app.register(authRoutes);
  app.register(connectorRoutes);
  app.register(githubRoutes);
  app.register(workspaceRoutes);
  app.register(planRoutes);
  app.register(billingRoutes);
  app.register(accountingRoutes);
  // Gastos y facturas recibidas, con su justificante en PDF.
  app.register(gastosRoutes);
  app.register(qontoRoutes);
  app.register(productRoutes);
  app.register(subscriptionRoutes);
  app.register(usageRoutes);
  app.register(aiGatewayRoutes);
  app.register(projectRoutes);
  app.register(projectAiRoutes);
  // Conversaciones del asistente con IA de las webs de los clientes.
  app.register(asistenteRoutes);
  app.register(serviceRoutes);
  app.register(stackRoutes);
  app.register(deploymentRoutes);
  app.register(streamRoutes);
  app.register(systemRoutes);
  app.register(esperaRoutes);
  app.register(registrosRoutes);
  app.register(webhookRoutes);
  app.register(securityRoutes);
  app.register(alertRoutes);
  app.register(importRoutes);
  app.register(migrateRoutes);
  app.register(opsRoutes);
  app.register(domainRoutes);
  app.register(passkeyRoutes);
  app.register(tokenRoutes);
  app.register(userRoutes);
  app.register(dbConsoleRoutes);
  app.register(fileRoutes);
  app.register(monitorRoutes);
  app.register(metricsRoutes);
  app.register(statusRoutes);
  app.register(websiteRoutes);
  app.register(helpRoutes);
  app.register(mailwayRoutes);
  app.register(cloudflareRoutes);
  app.register(domainMigrationRoutes);
  app.register(sitioRoutes);
  app.register(webdavRoutes);
  // Área de clientes
  app.register(portalRoutes);
  app.register(portalAdminRoutes);
  // Gestión del cliente: IA, correo y equipo (portal y pestaña «Correo» del panel)
  app.register(portalGestionRoutes);
  // Su alojamiento, sus dominios y sus claves de alojamiento.
  app.register(portalControlRoutes);
  app.register(portalArchivosRoutes);
  app.register(cuentaCorreoRoutes);
  app.register(skywaySsoRoutes);
  // Cuenta Nubimio: el salto al correo con la sesión del panel.
  app.register(cuentaRoutes);
  // Presupuestos y solicitudes
  app.register(quoteRoutes);
  // Alta automática de la web tras el pago y compra de dominios.
  app.register(altaWebRoutes);
  app.register(registerRegistradorRoutes);
  app.register(requestRoutes);
  app.register(onboardingRoutes);
  app.register(correoRoutes);
  app.register(correosPreparadosRoutes);
  app.register(aprobacionesRoutes);
  app.register(timelineRoutes);
  app.register(serverRoutes);
  app.register(portalActividadRoutes);
  app.register(portalVisitasRoutes);
  app.register(portalResenasRoutes);
  app.register(resenasPublicasRoutes);
  app.register(resenasAdminRoutes);
  app.register(visitasRoutes);
  app.register(analiticaRoutes);
  app.register(exportacionesRoutes);
  app.register(supresionRoutes);
  // Aprovisionamiento, lanzamiento de clientes y ampliaciones desde el Área de clientes
  app.register(launchRoutes);
  app.register(portalServiciosRoutes);
  // «Pendiente»: la bandeja del propietario y su resumen diario
  app.register(pendientesRoutes);
  // «Conexiones»: el estado de lo que Skyway usa de otros servicios
  app.register(conexionesRoutes);
  // Panel de Nubimio: la web pública lleva el negocio con una clave de gestión
  app.register(gestionRoutes);
  // Captación: oportunidades y bajas de la herramienta de prospección (claves skc_).
  app.register(captacionRoutes);
  app.register(envioComercialRoutes);
  app.register(listaRobinsonRoutes);
  // Los buzones propios de Nubimio, para los agentes que la atienden: sin datos personales ni accesos.
  app.register(correoAgentesRoutes);
  app.register(encargosWebRoutes);
  app.register(agentesRoutes);
  // Las webs de una cuenta con la clave que crea su propietario (claves skl_).
  app.register(alojamientoRoutes);
  app.register(minutosRoutes);
  // WhatsApp de Nubimio: API del bot (claves skw_), bandeja y ajustes.
  app.register(whatsappRoutes);
  app.register(whatsappBandejaRoutes);
  // La cuenta como la ve el cliente: solo lectura y solo la administración con su sesión.
  app.register(vistaClienteRoutes);
  app.register(smsRoutes);
  app.register(legalRoutes);
  // Recomendaciones entre clientes: ajustes y premios.
  app.register(recomendacionesRoutes);
  // Documentos y contratos: archivo, envío a la firma y revisión.
  app.register(documentosRoutes);
  app.register(registrosProteccionRoutes);
  // Páginas de error de las webs alojadas
  app.register(paginaErrorRoutes);
  app.register(copiasExternasRoutes);
  app.register(ordenesRoutes);

  // Sirve la UI compilada (producción) con fallback SPA optimizado en memoria y caché inmutable.
  const indexHtmlPath = path.join(config.webDist, 'index.html');
  if (fs.existsSync(indexHtmlPath)) {
    let cachedIndexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
    // `persistent: false`: el sondeo no debe mantener vivo el proceso por sí
    // solo (tras `app.close()` en pruebas o herramientas se quedaba colgado).
    fs.watchFile(indexHtmlPath, { interval: 5000, persistent: false }, () => {
      try {
        if (fs.existsSync(indexHtmlPath)) cachedIndexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
      } catch {
        /* noop */
      }
    });

    app.register(fastifyStatic, {
      root: config.webDist,
      index: ['index.html'],
      // Copias en brotli y gzip que deja la compilación (`web/scripts/comprimir.mjs`).
      // Sin ellas, o si el navegador no las admite, sale el fichero normal.
      preCompressed: true,
      // Desde @fastify/static 10 recibe el `reply` de Fastify (antes, el flujo
      // de `send`) y se llama después de copiar las cabeceras de `send`: la
      // Cache-Control de aquí sustituye a la suya, como antes.
      setHeaders: (reply, filePath) => {
        if (filePath.includes(path.sep + 'assets' + path.sep) || filePath.includes('/assets/')) {
          // Assets versionados con hash de Vite: caché inmutable de 1 año
          reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          // index.html y otros archivos raíz: no-cache para detección inmediata de versiones nuevas
          reply.header('Cache-Control', 'no-cache, no-store, must-revalidate');
        }
      },
    });

    // La página del panel, con la sesión de quien la pide (sesioninicial.ts).
    const paginaDelPanel = (req: FastifyRequest, reply: FastifyReply) => {
      let html = cachedIndexHtml;
      try {
        const sesion = admiteSesionInicial(req.url) ? estadoDeSesion(req) : null;
        if (sesion?.user) html = paginaConSesion(html, sesion);
      } catch (err) {
        // Sin ella la web pregunta a `/api/auth/me`, que dirá qué ocurre.
        req.log.warn({ err }, 'No se ha podido incluir la sesión en la página');
      }
      return reply.type('text/html').header('Cache-Control', 'no-cache, no-store, must-revalidate').send(html);
    };
    // La portada, antes que el fichero: el resto de pantallas llegan por el manejador de abajo.
    app.get('/', paginaDelPanel);

    app.setNotFoundHandler((req, reply) => {
      // `/dav/` es WebDAV, no una pantalla del panel: una ruta suya que no
      // exista no puede devolver la SPA.
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/dav')) {
        return paginaDelPanel(req, reply);
      }
      return reply.code(404).send({ error: 'No encontrado' });
    });
  } else {
    app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'No encontrado' }));
  }

  return app;
}
