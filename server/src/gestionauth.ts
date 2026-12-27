/**
 * Clave de gestión (`skg_`): la credencial con la que el panel de la web
 * pública (el panel de Nubimio, `<web>/panel`) lleva el negocio en Skyway
 * servidor a servidor: cuentas, presupuestos, facturas, catálogo, correo y
 * consumo. Existe para que esa web no tenga que guardar un token `sky_` de
 * administrador, que lo puede todo (Docker incluido).
 *
 * Modelo de seguridad:
 * - Lista cerrada. Una clave `skg_` solo abre las rutas de `RUTAS_GESTION`,
 *   comparadas con el patrón de la ruta que resolvió Fastify
 *   (`req.routeOptions.url`) y el método, nunca con la URL que envía el
 *   cliente. Lo que no está en la lista se deniega, también las rutas que se
 *   añadan después: una ruta nueva no se abre sola. El criterio de la lista:
 *   lo que es llevar el negocio, sí; lo que controla el servidor, crea
 *   credenciales o cambia a dónde va el dinero, no.
 * - La clave identifica a la web, no a una persona, y sola no abre nada. Quién
 *   actúa lo dice `X-Gestion-Session`: un secreto de sesión (`sgs_`, 32 bytes)
 *   que Skyway entrega al canjear el acceso de un administrador y del que solo
 *   guarda el hash. La web lo deja en la cookie firmada de esa persona, no en
 *   su configuración: quien se lleve la clave del servicio (una copia de
 *   seguridad, un volcado del entorno) no tiene ninguna sesión que presentar.
 *   Se comprueba en CADA petición: la sesión existe, es de esta clave, no ha
 *   caducado (12 h), y la persona sigue existiendo, es administradora y
 *   conserva el `session_epoch` con el que entró. Cambiar su contraseña,
 *   quitarle el rol o eliminarla corta su sesión del panel de Nubimio en la
 *   siguiente petición.
 * - La clave se busca por su hash en cada petición, sin caché: revocarla corta
 *   el acceso al instante. Solo se guarda el hash SHA-256.
 * - Una petición que trae `skg_` nunca cae a la cookie de sesión ni cuenta
 *   como sesión del navegador: `requireSession` la rechaza siempre, así que no
 *   puede crear tokens, llaves de acceso ni otras claves.
 * - Tampoco abre `/api/portal/*` (exige `skp_`) ni `/gw/*` (exige una clave de
 *   IA): `app.ts` la resuelve antes que cualquier ruta y corta lo que no está
 *   en la lista.
 * - Entrar en el panel de Nubimio es un acceso de un solo uso que pide la
 *   sesión del navegador de un administrador en Skyway (`POST
 *   /api/cuenta/panel`): 32 bytes aleatorios, solo se guarda el hash, 60 s y
 *   un canje (`POST /api/gestion/acceso`), que vuelve a comprobar a la persona.
 *
 * Este módulo no importa `auth.ts` (que lo usa en `currentUser`): solo la base
 * de datos y utilidades, para que no haya un ciclo de carga.
 */
import crypto from 'crypto';
import { FastifyReply, FastifyRequest } from 'fastify';
import {
  GestionKeyRow,
  consumeGestionTicket,
  deleteGestionSession,
  getActiveGestionKeyByHash,
  getGestionSessionByHash,
  getUser,
  insertGestionSession,
  insertGestionTicket,
  touchGestionKey,
} from './db';
import { UserRow } from './types';
import { randomToken } from './util';

/** Motivo por el que una petición con clave de gestión no pasa. */
export interface RechazoGestion {
  status: 401 | 403 | 429;
  code: 'gestion_key_invalid' | 'gestion_session_expired' | 'gestion_route_forbidden' | 'rate_limited';
  error: string;
  /** Segundos hasta que el límite vuelve a admitir peticiones (solo con 429). */
  retryAfter?: number;
}

/** Petición con clave de gestión ya comprobada. */
export interface AccesoGestion {
  key: GestionKeyRow;
  /** Administrador que actúa; null solo en las rutas sin persona (el canje del acceso). */
  user: UserRow | null;
  /** Sesión del panel con la que llega la petición; null en las rutas sin persona. */
  sessionId: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Resultado de comprobar la clave de gestión, una vez por petición; null si se rechazó. */
    gestion?: AccesoGestion | null;
    /** Por qué se rechazó la clave de gestión de la petición. */
    gestionRechazo?: RechazoGestion;
  }
}

export const GESTION_KEY_PREFIX = 'skg_';
const GESTION_KEY_RE = /^skg_[0-9a-f]{48}$/;
/** Como los tokens de API: `last_used_at` se refresca como mucho una vez por minuto. */
const TOUCH_INTERVAL_MS = 60_000;

/**
 * Lo único que abre una clave de gestión: `MÉTODO patrón`, tal como lo
 * registra cada ruta. Antes de añadir una línea, lee su manejador: no puede
 * devolver un secreto en claro, controlar el servidor (proyectos, servicios,
 * despliegues, variables, archivos, bases de datos, dominios), crear una
 * credencial ni cambiar a dónde va el dinero. `test/gestion.test.ts` comprueba
 * que todas existen y que una muestra de las prohibidas sigue cerrada.
 */
export const RUTAS_GESTION: ReadonlySet<string> = new Set([
  // Cuentas de cliente: la ficha, su consumo y su historial. Sin eliminar una
  // cuenta (se lleva sus proyectos) y sin su equipo (crea accesos al panel).
  // Accesos por programa a los archivos de las webs: verlos y cortarlos, nunca crearlos.
  'GET /api/sitios/accesos',
  'DELETE /api/sitios/accesos/:id',
  'GET /api/workspaces',
  'POST /api/workspaces',
  'GET /api/workspaces/:id',
  'PATCH /api/workspaces/:id',
  'GET /api/workspaces/:id/usage',
  'GET /api/workspaces/:id/usage/series',
  // Consumo real de este momento (lectura) y vista previa del reparto de
  // límites al cambiar el modo de consumo (no cambia nada: aplicar es el PATCH).
  'GET /api/workspaces/:id/usage/now',
  'POST /api/workspaces/:id/consumption/preview',
  'GET /api/workspaces/:id/alerts',
  'GET /api/workspaces/:id/timeline',
  'GET /api/workspaces/:id/services',
  // Visitas de las webs: solo totales por día, sin datos de quien visita.
  'GET /api/visits',
  'GET /api/visits/:id',
  'GET /api/analytics',
  'GET /api/analytics/:id',
  'GET /api/analytics/:id/visits',
  'GET /api/analytics/:id/visits.csv',
  // Contrato de encargo y condiciones de dominios aceptados (solo lectura:
  // cambiar las versiones o avisar a los clientes exige la sesión de Skyway).
  'GET /api/workspaces/:id/legal',
  'GET /api/legal/documentos',
  // Documentos y contratos: el archivo, enviarlos a la firma y revisar lo
  // firmado. Ninguna firma por el cliente; el código solo va a su correo.
  'GET /api/documentos',
  'GET /api/documentos/tipos',
  'POST /api/documentos/generar',
  'POST /api/documentos/subir',
  'GET /api/documentos/:id',
  'PATCH /api/documentos/:id',
  'DELETE /api/documentos/:id',
  'GET /api/documentos/:id/ficheros/:clase',
  'POST /api/documentos/:id/enviar',
  'POST /api/documentos/:id/avisar',
  'POST /api/documentos/:id/anular',
  'POST /api/documentos/:id/archivar',
  'POST /api/documentos/:id/firmado',
  'POST /api/documentos/:id/revisar',
  'GET /api/workspaces/:id/documentos',
  // Registros de brechas y de solicitudes de derechos (RGPD): sin ruta de borrado.
  'GET /api/registros-proteccion',
  'POST /api/registros-proteccion',
  'PATCH /api/registros-proteccion/:id',
  'PUT /api/workspaces/:id/casos',
  'GET /api/modules',

  // Facturas: emitir, corregir, cobrar y enviar. Sin el enlace de pago de
  // Stripe, que se crea con la sesión iniciada en Skyway.
  'GET /api/workspaces/:id/invoices',
  'POST /api/workspaces/:id/invoices/generate',
  'POST /api/workspaces/:id/invoices',
  'PATCH /api/invoices/:id',
  'DELETE /api/invoices/:id',
  'DELETE /api/workspaces/:id/skipped-periods/:start',
  'GET /api/invoices/:id/pdf',
  'POST /api/invoices/:id/email',
  'POST /api/invoices/:id/rectify',

  // Contabilidad y datos fiscales. El perfil se guarda sin la cuenta bancaria,
  // Stripe ni el correo saliente (`routes/accounting.ts` los rechaza).
  'GET /api/billing/profile',
  'PUT /api/billing/profile',
  'GET /api/billing/automation',
  'PUT /api/billing/automation',
  'GET /api/accounting/summary',
  'GET /api/accounting/invoices',
  'GET /api/accounting/export.csv',
  // Libros registro para la Agencia Tributaria: sumas, comprobaciones y Excel (solo lectura).
  'GET /api/accounting/libros',
  'GET /api/accounting/libros.xlsx',
  // Calendario fiscal: verlo y marcar un plazo como presentado. Las fechas y el
  // régimen de IVA se cambian con la sesión de Skyway.
  'GET /api/accounting/plazos',
  'POST /api/accounting/plazos/:id/presentado',
  // Cuadre de los cobros de Stripe: comisión, neto e ingreso al banco (solo lectura).
  'GET /api/accounting/stripe',
  // Gastos: apuntar, adjuntar el justificante y anular con otra fila. Ninguna
  // paga nada ni cambia una cuenta; el PDF baja siempre como adjunto.
  'GET /api/accounting/gastos',
  'POST /api/accounting/gastos',
  'GET /api/accounting/gastos.csv',
  'POST /api/accounting/gastos/importar',
  'GET /api/accounting/gastos/:id',
  'POST /api/accounting/gastos/:id/anular',
  'GET /api/accounting/gastos/:id/pdf',
  'POST /api/accounting/gastos/:id/pdf',

  // Presupuestos: todo su ciclo, de borrador a cobrado.
  'GET /api/quotes',
  'POST /api/quotes',
  'POST /api/quotes/preview',
  'GET /api/quotes/settings',
  'PUT /api/quotes/settings',
  'GET /api/quotes/:id',
  'PATCH /api/quotes/:id',
  'DELETE /api/quotes/:id',
  'POST /api/quotes/:id/send',
  'POST /api/quotes/:id/duplicate',
  'POST /api/quotes/:id/cancel',
  'POST /api/quotes/:id/accept',
  'POST /api/quotes/:id/balance-invoice',
  'POST /api/quotes/:id/activate-recurring',
  'POST /api/quotes/:id/paid',
  'GET /api/quotes/:id/pdf',
  // Alta automática de la web: lista, ficha, reintentar y cancelar. El código
  // de traslado va por correo al titular: la respuesta nunca lo lleva.
  'GET /api/altas-web',
  'GET /api/altas-web/:id',
  'POST /api/altas-web/:id/reintentar',
  'POST /api/altas-web/:id/revisada',
  'POST /api/altas-web/:id/maqueta',
  'POST /api/altas-web/:id/cancelar',
  'POST /api/altas-web/:id/codigo-traslado',
  'POST /api/altas-web/:id/primeros-pasos',
  'GET /api/altas-web/:id/contenidos/:contenido',
  'POST /api/altas-web/:id/contenidos-recibidos',
  // Compra de dominios: ver el estado (nunca los secretos) y el tope. Las claves
  // del registrador solo se cambian en Skyway con sesión de navegador.
  'GET /api/registrador/ajustes',
  'PUT /api/registrador/limites',
  // Remitente de las propuestas: datos públicos del aviso legal.
  'GET /api/remitente',
  'PUT /api/remitente',

  // Captación: el embudo (solo lectura) y el borrador de presupuesto de una
  // oportunidad. Lo que contestan negocios y clientes: leerlo y contestarlo es de
  // una persona, mensaje a mensaje. Sin las claves, los buzones ni la IA interna.
  'GET /api/captacion-admin/embudo',
  'POST /api/captacion-admin/oportunidades/:slug/presupuesto',
  'GET /api/captacion-admin/respuestas',
  'GET /api/captacion-admin/respuestas/:id',
  'POST /api/captacion-admin/respuestas/:id/vista',
  'POST /api/captacion-admin/respuestas/:id/enviar',
  'POST /api/captacion-admin/respuestas/:id/atendida',
  'POST /api/captacion-admin/respuestas/:id/baja',
  'POST /api/captacion-admin/respuestas/:id/no-spam',
  'POST /api/captacion-admin/respuestas/:id/negocio',
  // El freno del envío a negocios: verlo, detenerlo y reanudarlo.
  'GET /api/captacion-admin/envio',
  'POST /api/captacion/envio/detener',
  'POST /api/captacion-admin/envio/reanudar',

  // Solicitudes que llegan por la web.
  'GET /api/requests',
  'GET /api/requests/:id',
  // El logotipo y las fotografías que añadió: solo descarga.
  'GET /api/requests/:id/imagenes/:imagen',
  'PATCH /api/requests/:id',
  'DELETE /api/requests/:id',
  'POST /api/requests/:id/quote',
  // Contestarla por correo: una persona, mensaje a mensaje, y solo a quien la envió.
  'POST /api/requests/:id/vista',
  'POST /api/requests/:id/responder',

  // Alta de un cliente y lo que se le prepara. La clave de IA del alta sigue
  // exigiendo sesión del navegador (`routes/onboarding.ts`).
  'POST /api/clients/onboard',
  'GET /api/launch/options',
  'POST /api/launch',
  'GET /api/provision/jobs',
  'POST /api/provision/jobs/:id/retry',
  'POST /api/provision/jobs/:id/cancel',

  // Catálogo y precios: productos, planes, suscripciones y cargos puntuales.
  // Lo que reduce un cobro se anota y se avisa a la administración (`avisoprecios.ts`):
  // una ruta nueva que cambie un precio llama también a `anotarRebaja`.
  'GET /api/products',
  'POST /api/products',
  'PATCH /api/products/:id',
  'DELETE /api/products/:id',
  'GET /api/plans',
  'POST /api/plans',
  'PATCH /api/plans/:id',
  'DELETE /api/plans/:id',
  'GET /api/workspaces/:id/subscriptions',
  'POST /api/workspaces/:id/subscriptions',
  // Cuota de un dominio ya trasladado: lee el registrador y crea la cuota. No traslada, renueva ni paga nada.
  'POST /api/workspaces/:id/dominios-trasladados',
  'PATCH /api/subscriptions/:subId',
  'DELETE /api/subscriptions/:subId',
  'POST /api/workspaces/:id/charges',
  'DELETE /api/charges/:chargeId',

  // IA: límites, bloqueo y precio de venta. Sin crear claves (son
  // credenciales) y sin `PUT /api/ai/gateway/config`, que guarda las claves de
  // los proveedores. El `GET` de la configuración solo dice si las hay.
  'GET /api/workspaces/:id/keys',
  'PATCH /api/workspaces/:id/keys/:keyId',
  'POST /api/workspaces/:id/keys/:keyId/block',
  'POST /api/workspaces/:id/keys/:keyId/unblock',
  'DELETE /api/workspaces/:id/keys/:keyId',
  'GET /api/ai/gateway/config',
  'GET /api/ai/gateway/prices',
  'PUT /api/ai/gateway/prices/config',
  'PUT /api/ai/gateway/prices/:model',
  'DELETE /api/ai/gateway/prices/:model',
  'GET /api/workspaces/:id/ai/settings',
  'PUT /api/workspaces/:id/ai/settings',
  'GET /api/workspaces/:id/ai/usage',
  'GET /api/ai/usage',

  // Avisos y «Pendiente»: leer, resolver y el resumen diario.
  'GET /api/alerts',
  'POST /api/alerts/read-all',
  'POST /api/alerts/:id/resolve',
  // WhatsApp: la bandeja (leer, responder y cerrar). Sin ajustes, PIN ni la clave del bot.
  'GET /api/whatsapp/conversaciones',
  'GET /api/whatsapp/conversaciones/:id',
  'POST /api/whatsapp/conversaciones/:id/responder',
  'POST /api/whatsapp/conversaciones/:id/cerrar',
  // Estado de las conexiones: nombres y si funcionan, nunca una clave. Cambiarlas exige la sesión de Skyway.
  'GET /api/conexiones',
  'GET /api/pendientes',
  'POST /api/pendientes/omitir',
  'GET /api/pendientes/resumen',
  'PUT /api/pendientes/resumen',
  'POST /api/pendientes/resumen/enviar',

  // Ajustes del Área de clientes. Las direcciones de la web y del panel no se
  // cambian con la clave (`routes/portaladmin.ts`): deciden a dónde van los
  // enlaces de acceso.
  'GET /api/portal-admin/settings',
  'PUT /api/portal-admin/settings',

  // Correo: estado, planes y el correo de cada cuenta. Sin la conexión con
  // Mailway ni altas de buzones (entregan una contraseña).
  'GET /api/mailway/status',
  'GET /api/mailway/plans',
  'GET /api/workspaces/:id/mail',
  'POST /api/workspaces/:id/mail/enable',
  'GET /api/workspaces/:id/mail/activity',
  'POST /api/workspaces/:id/mail/mailboxes/:mailboxId/suspend',
  'POST /api/workspaces/:id/mail/mailboxes/:mailboxId/activate',
  'GET /api/mail/settings',
  'GET /api/mail/log',
  // La copia del texto va sin claves, códigos ni enlaces de acceso (`copiacorreo.ts`).
  'GET /api/mail/log/:id',

  // Personas: verlas y enviarles el enlace de contraseña (nunca a un
  // administrador; el enlace viaja solo por correo). Sin altas, cambios ni bajas.
  'GET /api/users',
  'POST /api/users/:id/password-link',

  // Rutas propias del panel de Nubimio (`routes/gestion.ts`).
  'POST /api/gestion/acceso',
  'POST /api/gestion/salir',
  'GET /api/gestion/ping',
  'GET /api/gestion/resumen',
  'GET /api/gestion/correo',
  'GET /api/gestion/alojamiento',
]);

/**
 * Rutas que se piden sin persona: el canje del acceso, que es justo lo que
 * abre la sesión. El resto exige `X-Gestion-Session`.
 */
export const RUTAS_GESTION_SIN_PERSONA: ReadonlySet<string> = new Set(['POST /api/gestion/acceso']);

/** Genera el secreto de una clave nueva (24 bytes aleatorios en hexadecimal). */
export function generateGestionKey(): string {
  return `${GESTION_KEY_PREFIX}${randomToken(24)}`;
}

/** Hash con el que se guarda y se busca una clave, un acceso de un solo uso o una sesión. */
export function hashGestion(secreto: string): string {
  return crypto.createHash('sha256').update(secreto).digest('hex');
}

// --- límite por clave ---
// 1200 peticiones por minuto: no está para frenar al panel, sino para acotar
// un bucle suyo (o a quien tenga la clave) antes de que cargue el servidor. Va
// aquí y no en `ratelimit.ts` porque ese módulo importa `auth.ts`. Solo cuentan
// las claves vivas, así que el mapa no pasa de unas pocas entradas.
const LIMITE_POR_MINUTO = 1200;
const VENTANA_MS = 60_000;
const ventanas = new Map<string, { desde: number; n: number }>();

/** Cuenta la petición; devuelve los segundos de espera si la clave ha agotado su cupo. */
function agotado(keyId: string, ahora: number): number | null {
  let v = ventanas.get(keyId);
  if (!v || ahora - v.desde >= VENTANA_MS) {
    v = { desde: ahora, n: 0 };
    ventanas.set(keyId, v);
  }
  if (v.n >= LIMITE_POR_MINUTO) return Math.max(1, Math.ceil((v.desde + VENTANA_MS - ahora) / 1000));
  v.n += 1;
  return null;
}

/** Vacía los contadores del límite por clave (solo para las pruebas). */
export function reiniciarLimiteGestion(): void {
  ventanas.clear();
}

function cabecera(req: FastifyRequest, nombre: string): string {
  const v = req.headers[nombre];
  return typeof v === 'string' ? v : Array.isArray(v) ? (v[0] ?? '') : '';
}

/** El valor de `Authorization: Bearer skg_…` de la petición; null si no trae una clave de gestión. */
export function claveGestionDe(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const raw = header.slice(7).trim();
  return raw.startsWith(GESTION_KEY_PREFIX) ? raw : null;
}

const CLAVE_NO_VALIDA: RechazoGestion = { status: 401, code: 'gestion_key_invalid', error: 'La clave de gestión no es válida.' };
const SESION_CADUCADA: RechazoGestion = {
  status: 401,
  code: 'gestion_session_expired',
  error: 'La sesión del panel ha caducado. Accede de nuevo desde Skyway.',
};
const RUTA_CERRADA: RechazoGestion = { status: 403, code: 'gestion_route_forbidden', error: 'La clave de gestión no abre esta ruta.' };

function comprobar(req: FastifyRequest): AccesoGestion | RechazoGestion {
  const raw = claveGestionDe(req);
  if (!raw || !GESTION_KEY_RE.test(raw)) return CLAVE_NO_VALIDA;
  const key = getActiveGestionKeyByHash(hashGestion(raw));
  if (!key) return CLAVE_NO_VALIDA;
  const ahora = Date.now();
  if (!key.last_used_at || ahora - key.last_used_at > TOUCH_INTERVAL_MS) touchGestionKey(key.id);

  // El cupo se cuenta en cuanto la clave es buena, antes de mirar la persona y
  // la ruta: un bucle de peticiones rechazadas también carga el servidor.
  const espera = agotado(key.id, ahora);
  if (espera !== null) {
    return { status: 429, code: 'rate_limited', error: 'Demasiadas peticiones. Espera unos instantes.', retryAfter: espera };
  }

  // El patrón de la ruta, no la URL: `/api/workspaces/x/../../tokens` o una
  // query no pueden hacer pasar una ruta por otra. Sin ruta (404) no hay patrón.
  const ruta = `${req.method} ${req.routeOptions?.url ?? ''}`;
  if (RUTAS_GESTION_SIN_PERSONA.has(ruta)) return { key, user: null, sessionId: null };

  // La sesión es un secreto que solo sale del canje de un acceso: sin ella la
  // clave no sirve, y con la de otra clave tampoco.
  const secreto = cabecera(req, 'x-gestion-session').trim();
  if (!GESTION_SESSION_RE.test(secreto)) return SESION_CADUCADA;
  const sesion = getGestionSessionByHash(hashGestion(secreto));
  if (!sesion || sesion.key_id !== key.id || sesion.expires_at <= ahora) return SESION_CADUCADA;
  const user = getUser(sesion.user_id);
  if (!user || user.role !== 'admin' || user.session_epoch !== sesion.epoch) return SESION_CADUCADA;
  // Si la web dice además quién cree que es, tiene que coincidir con la sesión.
  const dicho = cabecera(req, 'x-gestion-user').trim();
  if (dicho && dicho !== user.id) return SESION_CADUCADA;

  if (!RUTAS_GESTION.has(ruta)) return RUTA_CERRADA;
  return { key, user, sessionId: sesion.id };
}

/**
 * Comprueba la clave de gestión de la petición: clave viva, cupo, sesión del
 * panel de una persona administradora y ruta de la lista cerrada. Se calcula
 * una vez por petición. Devuelve null si no pasa, con el motivo en
 * `req.gestionRechazo`.
 */
export function resolverGestion(req: FastifyRequest): AccesoGestion | null {
  if (req.gestion !== undefined) return req.gestion;
  const r = comprobar(req);
  if ('status' in r) {
    req.gestionRechazo = r;
    req.gestion = null;
    return null;
  }
  req.gestion = r;
  return r;
}

/**
 * Responde con el motivo del rechazo (`{ error, code }`) si la petición traía
 * una clave de gestión que no pasó. Devuelve false si no había tal rechazo.
 */
export function responderRechazoGestion(req: FastifyRequest, reply: FastifyReply): boolean {
  const r = req.gestionRechazo;
  if (!r) return false;
  if (r.retryAfter) reply.header('Retry-After', String(r.retryAfter));
  reply.code(r.status).send({ error: r.error, code: r.code });
  return true;
}

/**
 * Gancho `onRequest` de `/api/gestion/*`: solo una clave de gestión válida.
 * Ni la cookie del panel ni un token `sky_` abren estas rutas.
 */
export async function gestionAuth(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  // Llevan datos del negocio y de una persona: nunca a una caché.
  reply.header('Cache-Control', 'no-store');
  if (resolverGestion(req)) return;
  responderRechazoGestion(req, reply);
  return reply;
}

/** Cómo se nombra en la auditoría a quien actúa con una clave de gestión. */
export function actorGestion(user: UserRow, key: GestionKeyRow): string {
  return `${user.email} · gestión:${key.name}`;
}

/**
 * 403 de lo que la clave de gestión no puede cambiar aunque la ruta esté en la
 * lista (cuenta bancaria, Stripe, correo saliente, direcciones públicas).
 */
export function exigirSesionDeSkyway(reply: FastifyReply, error: string): FastifyReply {
  return reply.code(403).send({ error, code: 'gestion_session_required' });
}

// --- sesión del panel de Nubimio ---

export const GESTION_SESSION_PREFIX = 'sgs_';
const GESTION_SESSION_RE = /^sgs_[0-9a-f]{64}$/;
/**
 * Vigencia de una sesión: algo más que la del panel de Nubimio (8 h), para
 * que quien caduque primero sea la cookie de la web y no una petición a medias.
 */
export const GESTION_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * Abre la sesión del panel de una persona que acaba de canjear su acceso. El
 * secreto sale aquí una sola vez; se guarda su hash, la clave que lo pidió y
 * el `session_epoch` de la persona en ese momento.
 */
export function crearSesionGestion(key: GestionKeyRow, user: UserRow): { session: string; expiresAt: number } {
  const session = `${GESTION_SESSION_PREFIX}${randomToken(32)}`;
  const expiresAt = Date.now() + GESTION_SESSION_TTL_MS;
  insertGestionSession({ token_hash: hashGestion(session), key_id: key.id, user_id: user.id, epoch: user.session_epoch, expires_at: expiresAt });
  return { session, expiresAt };
}

/** Cierra la sesión del panel con la que llegó la petición (al salir del panel). */
export function cerrarSesionGestion(acceso: AccesoGestion): void {
  if (acceso.sessionId) deleteGestionSession(acceso.sessionId);
}

// --- acceso de un solo uso al panel de Nubimio ---

/** Vigencia de un acceso. */
export const GESTION_TICKET_TTL_MS = 60_000;
/** 32 bytes en base64url. */
const TICKET_RE = /^[A-Za-z0-9_-]{43}$/;

/** Crea un acceso de un solo uso para un administrador. El llamante ya ha comprobado su sesión. */
export function crearTicketGestion(userId: string): { ticket: string; expiresAt: number } {
  const ticket = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + GESTION_TICKET_TTL_MS;
  insertGestionTicket({ ticket_hash: hashGestion(ticket), user_id: userId, expires_at: expiresAt });
  return { ticket, expiresAt };
}

/**
 * Canjea un acceso: lo consume (un solo ganador) y vuelve a comprobar que la
 * persona sigue existiendo y siendo administradora. null si no vale.
 */
export function canjearTicketGestion(ticket: string): UserRow | null {
  if (!TICKET_RE.test(ticket)) return null;
  const row = consumeGestionTicket(hashGestion(ticket));
  if (!row) return null;
  const user = getUser(row.user_id);
  if (!user || user.role !== 'admin') return null;
  return user;
}
