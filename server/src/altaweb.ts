/**
 * Alta automática tras el pago: la web con su correo (Pack Arranque) o solo el
 * correo («Solo correo»).
 *
 * Cuando consta el cobro de un presupuesto con una línea `web`, el
 * aprovisionamiento (`provision.ts`) deja aquí un alta. Desde ese momento el
 * circuito sigue solo, días si hace falta, y nunca da un paso caro sin que el
 * cliente haya dado el anterior (decisión de Eduardo, 21-12-2026):
 *
 *   esperando_dominio ─(elige un nombre)──▶ registrando ─▶ publicando ─▶ hecho
 *         │      ╲                                ▲
 *         │       ╲─(nombre más caro)─▶ esperando_pago_extra ─(paga)─┘
 *         │ (sin pagar: vuelve a elegir, `altaextra.ts`)
 *         └─(tiene dominio)─▶ esperando_dns ─(DNS correcto)─▶ publicando
 *
 * - `modo`: `nuevo` (el presupuesto lleva «Dominio nuevo»: Nubimio lo compra),
 *   `propio` (el cliente ya tiene dominio y pone los registros) o `pendiente`
 *   (todavía no lo ha dicho).
 * - Con dominio propio, el correo no se corta nunca. `esperando_dns` tiene dos
 *   fases. En `preparar`, el cliente demuestra que el dominio es suyo con un TXT
 *   (que no afecta a su correo) e indica las direcciones que utiliza. Con los
 *   buzones ya creados se pasa a `cambiar`, y solo entonces se le dan el MX y los
 *   demás registros del correo: cambiar el MX trae aquí TODO el correo del
 *   dominio, y a una dirección sin buzón se le devolverían los mensajes.
 * - `tipo = 'correo'` («Solo correo»): sin web, siempre con el dominio que ya
 *   tiene el cliente. Lo inicia la línea `mailboxes`, cuya cantidad son los
 *   buzones contratados; con una línea `web` en el mismo presupuesto, se suman
 *   al buzón que ya incluye.
 * - Ninguna web se publica sin su «Aviso legal y privacidad» (`avisoweb.ts`):
 *   el cliente revisa sus datos en su página del alta y, hasta entonces, el
 *   correo sigue su curso pero la web espera y no se dan sus registros DNS.
 * - Comprar un dominio es gastar dinero: solo tras el cobro, el nombre que
 *   eligió el cliente y por debajo del tope (`topeDominioCents`, 15 €). Uno más
 *   caro se ofrece con su sobrecoste y se compra cuando el cliente lo ha pagado
 *   (un presupuesto aparte con la línea `domain`).
 * - Todo paso es idempotente: lo creado (dominio, proyecto, servicio, dominio de
 *   Mailway, buzón) queda en la fila antes de seguir, y repetir no duplica.
 * - Un fallo que se puede arreglar solo (red, Mailway caído) se reintenta con
 *   espera creciente; uno que no, deja el alta en `atencion` y avisa a la
 *   administración. Nada se borra ni se deshace solo. Si algo se retrasa más de
 *   lo normal, se avisa también aunque el alta siga intentándolo.
 * - «Terminada» es lo que se ha comprobado: la web contesta en su dominio, el
 *   correo se recibe aquí y el cliente ha recibido el enlace de su buzón.
 * - El enlace del cliente (`/dominio/<token>` en la web) es un token de 32
 *   bytes; aquí solo se guarda su hash y una copia cifrada para volver a
 *   mandarlo en los recordatorios.
 */
import { correoCodigoTraslado } from './codigotraslado';
import { prepararSalidaDnssec } from './dnssec';
import { retirarDeOtrasCuentas } from './dominiodeotra';
import { asegurarTienda, enviarAcceso, tiendaResponde } from './altatienda';
import { avisarContrasenas, faltaContrasena, vistaActivarCorreo } from './altaactivar';
import { buzonesEnEspera, presupuestarBuzones, retirarPresupuestoBuzones, sePuedenOfrecer, vistaBuzonAdicional, vistaBuzonesEnEspera } from './altabuzones';
import { comprobarServidores, dejarCorreoFuera, esperaServidores, faltaPasarCorreo, olvidarServidores, pasarCorreo, pedirServidores, ponerRegistros, prepararSitioWeb, retirarZonasSinUsar, servidoresActivos, vistaServidores } from './altaservidores';
import { ProveedorDns, leerServidores, proveedorDe } from './dnspropio';
import { maquetas, urlMaqueta } from './captacioncircuito';
import { contactoDe } from './captacionficha';
import { condicionesComEnLugarDeEs } from './condicionescorreo';
import { createHash, randomBytes } from 'node:crypto';
import { avisarExtraTardio, extraPendiente, liberarPagosExtra } from './altaextra';
import { type BrandMail, canSendMail, notifyAdmin, portalPublicUrl, saludoCorreo, sendBrandMail, supportEmail } from './brandmail';
import { AjustesCookies } from './cookies/kit';
import { RUTA_PROGRAMA_COOKIES, ajustesDeCookies, conAvisoDeCookies, paginaCookies, programaCookies, sinAvisoDeCookies, sinMarcosPermitidos, tieneResenas } from './cookiesweb';
import { ConfirmacionAviso, DatosAviso, RUTA_AVISO, RUTA_COOKIES, conEnlaceAlAviso, faltanEnAviso, fueraDelModelo, paginaAviso, seccionesAviso } from './avisoweb';
import { asegurarClienteCorreo, buzonesContratados, llevarBuzonesContratados } from './buzonescontratados';
import { correoPrimerosPasos, DIAS_PRIMEROS_PASOS } from './correobienvenida';
import { olvidarCorreoCuenta } from './cuentacorreo';
import { aplicarDnsDominios } from './cloudflaredns';
import { tokenCloudflareGuardado } from './cloudflareconfig';
import {
  buzonesPorUnidad,
  createProject,
  createService,
  createSubscription,
  getCaptacionOportunidad,
  getProduct,
  getProject,
  getService,
  getWorkspace,
  latestDeployment,
  listProducts,
  listWorkspaceUsers,
  negocioAll,
  negocioGet,
  negocioRun,
  projectSlugExists,
  resolveAlertsByDedupe,
  transaction,
  uniqueServiceSlug,
  updateService,
  updateWorkspace,
  getInvoice,
  listRectificationsOf,
} from './db';
import { triggerDeploy } from './deploy/deployer';
import { domainClaimError, dominiosConPareja, panelDomains } from './domainguard';
import { checkDomain, getServerIp } from './domains';
import {
  MailwayDnsCheck,
  MailwayDnsRecord,
  MailwayError,
  MailwayMailbox,
  createDomain,
  propiedadPrevia,
  createMailbox,
  getClientByRef,
  getDomainDns,
  getSummary,
  listClientMailboxes,
  mailwayConfigured,
  readMailwayConfig,
  applyCloudflare,
  verifyDomain,
  workspaceExternalRef,
} from './mailway';
import { workspaceClientName } from './mailwaycuentas';
import { vincularCuotaDominioAlta, vincularCuotaIncluida } from './cuotadominio';
import { finDeContrato } from './legal';
import { PRODUCTO_COM_EN_LUGAR_DE_ES } from './nombrescatalogo';
import { Opcion, candidatosDominio, elegirOpciones, normalizarDominio } from './nombresdominio';
import { ExtensionDominio, parseProvision, periodoDominio, preciosDominio, productoDominio } from './provision';
import { QuoteRow, acceptedContent, createQuote, enviarPresupuestoPendiente, getQuote, getQuoteSettings, quotePublicUrl, registrarEnvio } from './quotes';
import {
  DatoTitular,
  MOTIVO_SIN_DOMICILIO,
  MOTIVO_SIN_TELEFONO,
  RegistradorError,
  cifrarSecreto,
  comprobarDominios,
  datosQueFaltan,
  descifrarSecreto,
  exigeRegistro,
  esPersonaJuridica,
  extensionDe,
  obtenerCodigoTraslado,
  panelRegistradorUrl,
  partirDomicilio,
  registradorConfigurado,
  registrarDominio,
  telefonoRegistrador,
  titularDeCuenta,
  topeDominioCents,
} from './registrador';
import { buzonRespuestas, interpretarEleccion, leerRespuestas, marcarProcesada, respuestasConfiguradas } from './respuestascorreo';
import { redireccionesGuardadas } from './redireccionesweb';
import { muestraResenas } from './resenasgoogle';
import { borrarRuta, escribirArchivo, leerArchivo, listarSitio, MAX_BYTES_SITIO } from './sitios';
import { webResponde } from './sondaweb';
import { esProveedorDeCorreo } from './proveedorescorreo';
import { ImageConfig, ProductRow, ServiceRow } from './types';
import { id as newId, recortarTexto, safeParse, slugify, sumarMeses } from './util';
import { imagenServidorWeb } from './webestatica';

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

export type EstadoAlta =
  | 'esperando_dominio'
  | 'esperando_pago_extra'
  | 'registrando'
  | 'esperando_dns'
  | 'publicando'
  | 'hecho'
  | 'atencion'
  | 'cancelada';

export type ModoAlta = 'pendiente' | 'propio' | 'nuevo';

/** Lo que se da de alta: la web con su correo, la tienda online con el suyo (`altatienda.ts`) o solo el correo. */
export type TipoAlta = 'web' | 'tienda' | 'correo';
/** Con dominio propio: antes y después de tener los buzones creados. */
export type FaseAlta = 'preparar' | 'cambiar';

export interface AltaRow {
  id: string;
  workspace_id: string;
  quote_id: string;
  propuesta_slug: string | null;
  negocio: string;
  municipio: string | null;
  modo: ModoAlta;
  estado: EstadoAlta;
  dominio: string | null;
  opciones: string;
  token_hash: string;
  token_enc: string | null;
  extra_quote_id: string | null;
  registrador: string | null;
  proyecto_id: string | null;
  servicio_id: string | null;
  mail_domain_id: string | null;
  buzon_id: string | null;
  buzon: string | null;
  recordatorios: number;
  recordatorio_at: number | null;
  intentos: number;
  siguiente_at: number | null;
  ultimo_error: string | null;
  estado_dns: string | null;
  tipo: TipoAlta;
  /** Terminación pagada con el dominio nuevo; null = cualquiera. */
  extension: ExtensionDominio | null;
  fase: FaseAlta;
  fase_at: number | null;
  buzones_max: number;
  buzones: string | null;
  buzones_creados: string;
  /** Lo que ha confirmado el cliente para el aviso legal de su web (`ConfirmacionAviso`, JSON). */
  aviso_legal: string | null;
  /** Cuándo se le pidió por correo, si la web ya solo esperaba eso. */
  aviso_pedido_at: number | null;
  /** Correo de primeros pasos; null = pendiente. */
  primeros_pasos: 'enviado' | 'omitido' | 'no_enviar' | null;
  /** Último intento de enviarlo. */
  primeros_pasos_at: number | null;
  /** La web o la tienda está entera y desplegada; null = falta o se cortó a mitad y se repite. */
  web_at: number | null;
  /** Revisión completa antes de publicar: cuándo, quién y sobre qué ficheros de la maqueta. */
  revisada_at: number | null;
  revisada_por: string | null;
  revisada_huella: string | null;
  /** 1 mientras cambia el aviso de cookies de la web publicada: si se corta, se repite entero. */
  cookies_pendiente: number;
  /** Sus registros están en Cloudflare (solo con el dominio que compra Nubimio). */
  dns_web_at: number | null;
  /** Dominio propio con el DNS en Nubimio (`altaservidores.ts`). */
  zona_id: string | null;
  zona_pedida: string | null;
  servidores: string | null;
  servidores_at: number | null;
  correo_cambio_at: number | null;
  /** Lo que contesta a «¿Tienes direcciones de correo de tu dominio?»; null = no se le ha preguntado. */
  correo_previo: 'si' | 'no' | null;
  /** Direcciones que esperan a que contrate su buzón, y su presupuesto (`altabuzones.ts`). */
  buzones_extra: string | null;
  buzones_quote_id: string | null;
  /** Prefiere dejar el correo en su proveedor: la web se publica igual. */
  correo_fuera_at: number | null;
  /** Dónde están las fotografías que envió por otra vía; lo anota una persona. */
  contenidos_donde: string | null;
  publicando_at: number | null;
  /** La administración ya sabe que este paso se retrasa. */
  retraso_avisado_at: number | null;
  retraso_cliente_at: number | null;
  /** Sobrecostes cobrados: si el nombre se pierde antes de comprarlo, valen para el siguiente. */
  sobrecoste_pagado_cents: number;
  /** El nombre solicitado con el presupuesto de «Dominio nuevo»: se registra al cobrarlo. */
  dominio_pedido: string | null;
  created_at: number;
  updated_at: number;
  hecha_at: number | null;
}

export interface RegistroDns {
  tipo: 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT';
  nombre: string;
  valor: string;
  prioridad?: number;
  para: 'web' | 'correo';
  listo: boolean;
  /** Sustituye al que ya tiene el dominio (su SPF): añadir otro anularía los dos. */
  sustituye?: boolean;
  /** El cliente ya lo ha añadido y aun así no vale: qué tiene que corregir. */
  aviso?: string;
}

interface BuzonCreado {
  id: string;
  email: string;
  /** Lo ha creado esta alta y nadie tiene su contraseña: solo en estos la crea el cliente (`altaactivar.ts`). Sin la marca, ya lo utiliza. */
  nuevo: boolean;
  /** Lo contrario de `nuevo`, para la versión anterior: sin ella, al volver atrás cambiaría su contraseña. */
  yaExistia?: true;
}

interface EstadoDns {
  web: boolean;
  /** Mailway ha comprobado que el dominio es del cliente (TXT o MX): se pueden crear buzones. */
  propiedad: boolean;
  /** Todos los registros obligatorios del correo están bien: el correo se recibe aquí. */
  correo: boolean;
  registros: RegistroDns[];
  comprobadoAt: number;
  /** Desde cuándo sobra un registro que impide activar el correo (`RegistroDns.aviso`). */
  corregirDesde?: number;
  /**
   * Mailway no ha contestado y lo del correo es lo último que se supo. Sirve para
   * la página del cliente, no para avanzar: puede ser de antes de crear el dominio.
   */
  sinRespuesta?: boolean;
  /** La empresa en la que se cambia hoy su DNS, para darle sus pasos; null = no se conoce. */
  proveedor?: ProveedorDns | null;
  /** La última que se conoció antes de pasar el DNS a Nubimio o a Cloudflare: ahí suele estar contratado el dominio (`empresadominio.ts`). */
  origen?: ProveedorDns;
  /** El registro dice que ese dominio no existe: está mal escrito o acaba de comprarlo. */
  sinRegistrar?: true;
}

/** Error con código estable para las rutas (`{ error, code }`). */
export class AltaError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Fallo de un paso: `reintentable` vuelve a probar más tarde; si no, el alta pasa a `atencion`. */
export class FalloPaso extends Error {
  reintentable: boolean;
  constructor(message: string, reintentable: boolean) {
    super(message);
    this.reintentable = reintentable;
  }
}

// ---------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------

const DIA = 86_400_000;
/** Recordatorios al cliente: a los 3 y a los 7 días; a los 14, a una persona. */
const RECORDATORIOS_DIAS = [3, 7];
/** Margen para que el cliente termine de cambiar los registros antes de decirle que sobra uno. */
const ESPERA_CORREGIR_MS = 60 * 60_000;
const ATENCION_DIAS = 14;
/** Comprobación del DNS mientras se espera al cliente o a la propagación. */
const ESPERA_DNS_MS = 15 * 60_000;
/** Durante la primera hora de la publicación casi todo tarda minutos: se comprueba más a menudo. */
const ESPERA_PUBLICAR_MS = 2 * 60_000;
/** Lo que puede tardar una publicación sin que nadie la revise. */
const RETRASO_PUBLICAR_MS = 6 * 3_600_000;
/** Al cuarto intento (unos 20 minutos) la administración sabe que un paso está fallando. */
const INTENTOS_AVISO = 4;
/** Lo que dura un retraso nuestro antes de escribir al cliente. Su página lo dice desde el primer momento. */
const RETRASO_CLIENTE_MS = 24 * 3_600_000;
/** Reintentos de un paso que falla por algo pasajero (1, 5, 15 y 60 min; después cada 6 h). */
const ESPERAS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 3_600_000];
const MAX_INTENTOS = 10;
/** Sin saldo en el registrador se espera a la recarga el tiempo que haga falta. */
const ESPERA_SALDO_MS = 30 * 60_000;
/** Buzón que se crea por defecto. */
const BUZON_POR_DEFECTO = 'info';
/** Tope de buzones de un alta, por si una línea lleva una cantidad equivocada. */
const MAX_BUZONES = 50;
/** El formato que admite Mailway para un buzón; `configuration@` se lo reserva. */
const BUZON_RE = /^(?!.*\.\.)[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const BUZON_RESERVADO = 'configuration';
/** Las webs del alta cuentan visitas, y su aviso legal lo dice: las dos cosas van siempre juntas. */
const CUENTA_VISITAS = true;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Un dominio propio cualquiera (no solo .es/.com: el cliente puede tener un .net o un .cat). */
const DOMINIO_PROPIO_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;

const ESTADOS_ABIERTOS: EstadoAlta[] = ['esperando_dominio', 'esperando_pago_extra', 'registrando', 'esperando_dns', 'publicando', 'atencion'];

// ---------------------------------------------------------------------------
// Lectura y escritura
// ---------------------------------------------------------------------------

export function getAlta(altaId: string): AltaRow | null {
  return negocioGet<AltaRow>('SELECT * FROM altas_web WHERE id = ?', altaId) ?? null;
}

/** Un nombre recortado por palabras enteras, sin acabar en una coma ni en «y», «de»… Lo ve quien recibe sus correos. */
export function recortarNombre(nombre: string, max: number): string {
  const limpio = nombre.trim().replace(/\s+/g, ' ');
  if (limpio.length <= max) return limpio;
  const corte = limpio.lastIndexOf(' ', max);
  if (corte <= 0) return recortarTexto(limpio, max);
  // Sin «+» dentro del grupo: con muchos signos seguidos, la expresión tardaría horas.
  const entero = limpio.slice(0, corte).replace(/(?:[\s,;:·&-]|\s(?:y|e|o|u|de|del|la|las|el|los|en|para|con))+$/i, '');
  return entero || limpio.slice(0, corte);
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function getAltaPorToken(token: string): AltaRow | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const a = negocioGet<AltaRow>('SELECT * FROM altas_web WHERE token_hash = ?', hashToken(token)) ?? null;
  return a && !enlaceCaducado(a, Date.now()) ? a : null;
}

/** Días que sigue abierto el enlace de un alta cancelada, para ver el resultado. */
const ENLACE_TRAS_CANCELAR_MS = 7 * 86_400_000;
/** Y el de una terminada: con un dominio nuevo, el cliente crea entonces la contraseña de su correo. */
export const ENLACE_TRAS_CERRAR_MS = 14 * 86_400_000;
/** Vida máxima del enlace, pase lo que pase: los recordatorios acaban a los 14 días. */
export const ENLACE_MAXIMO_MS = 90 * 86_400_000;

/**
 * El enlace del cliente caduca: a los 14 días de terminar el alta, a los 7 de
 * cancelarla y, en cualquier caso, a los 90 días de crearla. Cada acción
 * (elegir, dominio propio, pedir uno nuevo, crear una contraseña) además solo
 * vale una vez: después responde `ya_elegido`, `alta_cerrada` o `contrasena_creada`.
 */
export function enlaceCaducado(a: AltaRow, ahora: number): boolean {
  if (ahora - a.created_at > ENLACE_MAXIMO_MS) return true;
  if (a.estado === 'hecho') return ahora - (a.hecha_at ?? a.updated_at) > ENLACE_TRAS_CERRAR_MS;
  if (a.estado === 'cancelada') return ahora - a.updated_at > ENLACE_TRAS_CANCELAR_MS;
  return false;
}

export function listAltas(filtro: { estado?: string; q?: string; workspaceId?: string } = {}): AltaRow[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filtro.estado) {
    where.push('estado = ?');
    params.push(filtro.estado);
  }
  if (filtro.workspaceId) {
    where.push('workspace_id = ?');
    params.push(filtro.workspaceId);
  }
  const filas = negocioAll<AltaRow>(`SELECT * FROM altas_web ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 500`, ...params);
  const q = (filtro.q ?? '').trim().toLowerCase();
  if (!q) return filas;
  return filas.filter((a) => [a.negocio, a.dominio ?? '', a.ultimo_error ?? '', getWorkspace(a.workspace_id)?.name ?? ''].some((t) => t.toLowerCase().includes(q)));
}

function actualizar(altaId: string, cambios: Partial<Record<keyof AltaRow, unknown>>): AltaRow {
  const campos = { ...cambios };
  // Cancelada desde el panel mientras un paso esperaba a un servicio: ese paso no la reabre.
  if (campos.estado && getAlta(altaId)?.estado === 'cancelada') {
    delete campos.estado;
    delete campos.siguiente_at;
  }
  if (campos.estado === 'publicando') campos.publicando_at = Date.now();
  const claves = Object.keys(campos);
  if (claves.length > 0) {
    negocioRun(
      `UPDATE altas_web SET ${claves.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
      ...claves.map((k) => (campos as Record<string, unknown>)[k]),
      Date.now(),
      altaId,
    );
  }
  return getAlta(altaId)!;
}

function evento(altaId: string, tipo: string, mensaje: string): void {
  negocioRun('INSERT INTO altas_web_eventos (id, alta_id, tipo, mensaje, created_at) VALUES (?, ?, ?, ?, ?)', newId('ave'), altaId, tipo, mensaje.slice(0, 1000), Date.now());
}

/** Un paso que se repite cada pocos minutos no llena el historial con la misma línea. */
function eventoSinRepetir(altaId: string, tipo: string, mensaje: string): void {
  const ultimo = negocioGet<{ mensaje: string }>('SELECT mensaje FROM altas_web_eventos WHERE alta_id = ? AND tipo = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', altaId, tipo);
  if (ultimo?.mensaje !== mensaje.slice(0, 1000)) evento(altaId, tipo, mensaje);
}

// ---------- revisión antes de publicar ----------

/**
 * La web que se envía a un negocio solo pasa por diseño y por las comprobaciones automáticas. Cuando acepta y paga
 * se revisa entera, y hasta entonces no sale en su dominio. El correo, el dominio y los buzones no esperan.
 */
const esperaRevision = (a: AltaRow): boolean => a.tipo === 'web' && !a.web_at && a.revisada_at == null;

const claveRevision = (altaId: string) => `alta_revision:${altaId}`;
const claveRevisionTarde = (altaId: string) => `alta_revision_tarde:${altaId}`;
const REVISION_TARDE_MS = 24 * 3_600_000;

const AVISOS_REVISION = {
  cobrada: { asunto: 'revisar la web antes de publicarla', titulo: 'Una web espera su revisión', texto: 'Se ha cobrado el alta. Su web no se publica hasta que conste la revisión completa.' },
  cambiada: { asunto: 'revisar otra vez la web', titulo: 'Una web espera una nueva revisión', texto: 'La maqueta ha cambiado después de revisarla. Su web no se publica hasta revisarla otra vez.' },
  tarde: { asunto: 'la web sigue sin revisar', titulo: 'Una web lleva más de un día sin revisar', texto: 'Han pasado más de 24 horas desde el cobro y la web sigue sin revisar. No se publicará hasta que se revise.' },
  asignada: { asunto: 'revisar la web antes de publicarla', titulo: 'Una web espera su revisión', texto: 'Se ha asignado la maqueta. Su web no se publica hasta que conste la revisión completa.' },
} as const;

/** Sin maqueta no hay nada que revisar ni que publicar: el aviso dice eso y no que se revise. */
const AVISO_SIN_MAQUETA = { asunto: 'falta la maqueta de la web', titulo: 'Una web no tiene maqueta', texto: 'Se ha cobrado el alta y su web no tiene maqueta. No se puede revisar ni publicar hasta asignarla.' };

const sinMaqueta = (a: AltaRow): boolean => !a.propuesta_slug || !servicioMaqueta(a.propuesta_slug);

function avisarRevision(a: AltaRow, motivo: keyof typeof AVISOS_REVISION): Promise<boolean> {
  const falta = sinMaqueta(a);
  const { asunto, titulo, texto } = falta ? AVISO_SIN_MAQUETA : AVISOS_REVISION[motivo];
  const maqueta = maquetaPublica(a);
  return notifyAdmin({
    subject: `Alta de ${a.negocio}: ${asunto}`,
    label: 'Alta web',
    preheader: texto,
    heading: titulo,
    paragraphs: [texto, falta ? 'Asigna la maqueta en la ficha del alta. Si es una web a medida, hazlo cuando su maqueta esté publicada en Skyway.' : 'Revisa los textos, las páginas y la seguridad y marca el alta como revisada en su ficha.'],
    details: [{ label: 'Negocio', value: a.negocio }, ...(maqueta ? [{ label: 'Maqueta', value: maqueta }] : [])],
    workspaceId: a.workspace_id,
    type: 'alta_web',
    dedupeKey: motivo === 'tarde' ? claveRevisionTarde(a.id) : claveRevision(a.id),
  });
}

/**
 * El primer aviso, al cobrar. Se anota después de darlo: si Skyway se apaga en medio, la repetición del trabajo
 * del cobro vuelve a avisar, y la alerta no se duplica.
 */
async function pedirRevision(a: AltaRow): Promise<void> {
  if (!esperaRevision(a) || negocioGet("SELECT 1 AS x FROM altas_web_eventos WHERE alta_id = ? AND tipo = 'revision_pedida'", a.id)) return;
  await avisarRevision(a, 'cobrada');
  evento(a.id, 'revision_pedida', sinMaqueta(a) ? 'La web no tiene maqueta: hay que asignarla en la ficha para revisarla y publicarla. Avisada la administración.' : 'La web espera su revisión completa antes de publicarse. Avisada la administración.');
}

/** Pasado un día sin revisar se vuelve a avisar, una vez. Nunca se publica por haber pasado el plazo. */
async function revisionesAtrasadas(now: number): Promise<void> {
  const filas = negocioAll<AltaRow>(
    "SELECT * FROM altas_web a WHERE tipo = 'web' AND web_at IS NULL AND revisada_at IS NULL AND estado NOT IN ('hecho', 'cancelada') AND created_at <= ? AND NOT EXISTS (SELECT 1 FROM altas_web_eventos e WHERE e.alta_id = a.id AND e.tipo = 'revision_tarde') LIMIT 50",
    now - REVISION_TARDE_MS,
  );
  for (const a of filas) {
    if (detenidaPorFin(a)) continue;
    await avisarRevision(a, 'tarde');
    evento(a.id, 'revision_tarde', 'Más de 24 horas sin revisar: se avisa otra vez. La web no se publica sin revisión.');
  }
}

/** La huella de los ficheros de una maqueta, sobre los mismos bytes que se van a copiar. */
function huellaDeSitio(ficheros: ReadonlyMap<string, Buffer>): string {
  const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
  return sha([...ficheros].map(([ruta, contenido]) => `${sha(contenido)}  ./${ruta}\n`).sort().join(''));
}

async function leerMaqueta(maquetaId: string): Promise<Map<string, Buffer>> {
  const { files } = await listarSitio(maquetaId);
  const ficheros = new Map<string, Buffer>();
  for (const f of files) ficheros.set(f.path, await leerArchivo(maquetaId, f.path, MAX_BYTES_SITIO));
  return ficheros;
}

/** La huella de lo que hay ahora en la maqueta de un alta que espera revisión; null si no hay nada que revisar. */
export async function huellaPorRevisar(a: AltaRow): Promise<string | null> {
  const maqueta = esperaRevision(a) && a.propuesta_slug ? servicioMaqueta(a.propuesta_slug) : null;
  if (!maqueta) return null;
  try {
    return huellaDeSitio(await leerMaqueta(maqueta.id));
  } catch {
    // La ficha se tiene que poder abrir igual: sin huella, la marca cubre lo que haya al pulsar.
    return null;
  }
}

/**
 * La revisión completa consta: la web ya puede salir. La marca quien revisa,
 * desde el panel o con un token. Con `vista` (la huella que se revisó) se
 * rechaza si la maqueta ya no es esa.
 */
export async function marcarRevisada(altaId: string, quien: string, vista?: string): Promise<AltaRow> {
  const a = getAlta(altaId);
  if (!a) throw new AltaError(404, 'not_found', 'El alta no existe.');
  asegurarAbierta(a);
  if (a.tipo !== 'web') throw new AltaError(409, 'sin_web', 'Esta alta no lleva web.');
  if (a.web_at) throw new AltaError(409, 'ya_publicada', 'La web ya está publicada.');
  const maqueta = a.propuesta_slug ? servicioMaqueta(a.propuesta_slug) : null;
  if (!maqueta) throw new AltaError(409, 'sin_maqueta', 'El alta no tiene una maqueta que revisar.');
  const huella = huellaDeSitio(await leerMaqueta(maqueta.id));
  if (vista && vista !== huella) throw new AltaError(409, 'maqueta_cambiada', 'La propuesta ha cambiado desde que se abrió. Revísala otra vez.');
  const ahora = Date.now();
  // Los plazos de retraso de la publicación empiezan ahora: la espera anterior era la revisión.
  actualizar(a.id, { revisada_at: ahora, revisada_por: quien, revisada_huella: huella, intentos: 0, siguiente_at: ahora, ...(a.estado === 'publicando' ? { publicando_at: ahora } : {}) });
  resolveAlertsByDedupe(claveRevision(a.id));
  resolveAlertsByDedupe(claveRevisionTarde(a.id));
  evento(a.id, 'revisada', `Web revisada por ${quien}.`);
  await avanzarAlta(a.id);
  return getAlta(a.id)!;
}

/** Una web abierta y todavía sin publicar: se le puede asignar o cambiar la maqueta. */
const puedeAsignarMaqueta = (a: AltaRow): boolean => a.tipo === 'web' && !a.web_at && a.estado !== 'hecho' && a.estado !== 'cancelada' && !detenidaPorFin(a);

/**
 * Maquetas de otra cuenta: las de sus altas y las de sus presupuestos vivos (un
 * presupuesto sin cuenta es de otro salvo que vaya al mismo correo). No pueden
 * acabar en el dominio de este cliente.
 */
function maquetasDeOtros(a: AltaRow): Set<string> {
  const suyos = [correoCliente(a), getQuote(a.quote_id)?.email?.toLowerCase()].filter(Boolean);
  const filas = negocioAll<{ slug: string; workspace_id: string | null; email: string | null }>(
    "SELECT propuesta_slug AS slug, workspace_id, NULL AS email FROM altas_web WHERE workspace_id <> ? AND estado <> 'cancelada' AND propuesta_slug IS NOT NULL UNION ALL SELECT propuesta_slug, workspace_id, email FROM quotes WHERE (workspace_id IS NULL OR workspace_id <> ?) AND status IN ('draft', 'sent', 'changes_requested', 'accepted') AND propuesta_slug IS NOT NULL",
    a.workspace_id,
    a.workspace_id,
  );
  return new Set(filas.filter((f) => f.workspace_id !== null || !suyos.includes((f.email ?? '').toLowerCase())).map((f) => f.slug));
}

/** Las que se proponen al escribir en la ficha, las más recientes primero. */
function maquetasDisponibles(a: AltaRow): string[] {
  const otros = maquetasDeOtros(a);
  return [...maquetas().entries()]
    .sort(([, x], [, y]) => y.created_at - x.created_at)
    .map(([slug]) => slug)
    .filter((slug) => !otros.has(slug))
    .slice(0, 200);
}

/**
 * Asigna o cambia la maqueta de un alta sin publicar: un presupuesto aceptado ya no se edita. Lo revisado deja
 * de valer, así que la web no sale hasta revisar la nueva.
 */
export async function asignarMaqueta(altaId: string, slug: string, quien: string): Promise<AltaRow> {
  const a = getAlta(altaId);
  if (!a) throw new AltaError(404, 'not_found', 'El alta no existe.');
  asegurarAbierta(a);
  if (a.tipo !== 'web') throw new AltaError(409, 'sin_web', 'Esta alta no lleva web.');
  if (a.web_at) throw new AltaError(409, 'ya_publicada', 'La web ya está publicada.');
  if (!maquetas(slug).has(slug) || !servicioMaqueta(slug)) throw new AltaError(409, 'maqueta_no_encontrada', `No hay ninguna maqueta «${slug}» publicada en Skyway.`);
  if (maquetasDeOtros(a).has(slug)) throw new AltaError(409, 'maqueta_de_otra_cuenta', 'Esa maqueta es de otro cliente.');
  // Parada por la maqueta: con ella puesta, continúa sola. Por otro motivo, sigue esperando a «Reintentar».
  const paradaPorMaqueta = a.estado === 'atencion' && /maqueta/i.test(a.ultimo_error ?? '');
  const reanudar = () => reintentarAlta(a.id, 'El alta continúa con la maqueta asignada.');
  if (a.propuesta_slug === slug) return paradaPorMaqueta ? reanudar() : a;
  // Un paso a medias copiaría la anterior encima del cambio.
  if (enCurso.has(a.id)) throw new AltaError(409, 'alta_en_curso', 'El alta está avanzando en este momento. Vuelve a intentarlo en un minuto.');
  const anterior = a.propuesta_slug;
  const habiaMaqueta = !sinMaqueta(a);
  const revisada = a.revisada_at != null;
  let nueva: AltaRow;
  // Reservada mientras se cambia: la tarea periódica no puede copiar la anterior entre medias.
  enCurso.add(a.id);
  try {
    // Lo que se cortó a medias de la anterior no puede quedarse en la web nueva.
    if (a.servicio_id && getService(a.servicio_id)) {
      const { files } = await listarSitio(a.servicio_id);
      for (const f of files) await borrarRuta(a.servicio_id, f.path);
      // Tampoco las direcciones de la web anterior que traía aquella.
      const servicio = getService(a.servicio_id)!;
      const redirecciones = redireccionesGuardadas((servicioMaqueta(slug)!.config as ImageConfig).staticSite?.redirecciones);
      updateService(servicio.id, servicio.name, { ...(servicio.config as ImageConfig), staticSite: redirecciones.length > 0 ? { redirecciones } : {} });
    }
    const ahora = Date.now();
    nueva = actualizar(a.id, { propuesta_slug: slug, revisada_at: null, revisada_por: null, revisada_huella: null, intentos: 0, siguiente_at: ahora, ...(a.estado === 'publicando' ? { publicando_at: ahora } : {}) });
    evento(a.id, 'maqueta', `${anterior ? `Maqueta cambiada de «${anterior}» a «${slug}»` : `Maqueta «${slug}» asignada`} por ${quien}.`);
  } finally {
    enCurso.delete(a.id);
  }
  if (revisada || !habiaMaqueta) {
    resolveAlertsByDedupe(claveRevision(a.id));
    resolveAlertsByDedupe(claveRevisionTarde(a.id));
    await avisarRevision(nueva, revisada ? 'cambiada' : 'asignada');
  }
  if (paradaPorMaqueta) return reanudar();
  await avanzarAlta(a.id);
  return getAlta(a.id)!;
}

/** Para los módulos que trabajan sobre un alta (`contenidos.ts`). */
export const registrarEventoAlta = evento;
export const actualizarAlta = actualizar;

export function eventosDeAlta(altaId: string): { tipo: string; mensaje: string; at: number }[] {
  return negocioAll<{ tipo: string; mensaje: string; created_at: number }>(
    'SELECT tipo, mensaje, created_at FROM altas_web_eventos WHERE alta_id = ? ORDER BY created_at DESC LIMIT 200',
    altaId,
  ).map((e) => ({ tipo: e.tipo, mensaje: e.mensaje, at: e.created_at }));
}

export function opcionesDe(a: AltaRow): Opcion[] {
  const raw = safeParse<unknown>(a.opciones, []);
  return Array.isArray(raw) ? (raw as Opcion[]).filter((o) => o && typeof o.dominio === 'string') : [];
}

/** Las direcciones que ha indicado el cliente, sin el dominio, o null si todavía no lo ha hecho. */
function buzonesPedidos(a: AltaRow): string[] | null {
  const raw = a.buzones ? safeParse<unknown>(a.buzones, null) : null;
  const lista = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
  return lista.length > 0 ? lista : null;
}

export function buzonesCreados(a: AltaRow): BuzonCreado[] {
  const raw = safeParse<unknown>(a.buzones_creados, []);
  return Array.isArray(raw) ? (raw as BuzonCreado[]).filter((b) => b && typeof b.id === 'string' && typeof b.email === 'string') : [];
}

function avisoConfirmado(a: AltaRow): ConfirmacionAviso | null {
  const c = a.aviso_legal ? safeParse<ConfirmacionAviso | null>(a.aviso_legal, null) : null;
  // Antes no se preguntaba por la autorización administrativa y era un texto: se pide otra vez.
  return c && typeof c.autorizacion === 'object' ? c : null;
}

/** La web espera a que el cliente revise su aviso legal. */
function faltaAviso(a: AltaRow): boolean {
  return a.tipo === 'web' && !a.servicio_id && !avisoConfirmado(a);
}

/**
 * Los datos del aviso legal: los fiscales de la cuenta y lo que confirmó el
 * cliente. El correo es el primer buzón del alta; con dominio propio no se sabe
 * cuál es hasta que el cliente indica sus direcciones.
 */
function datosAviso(a: AltaRow): DatosAviso {
  const ws = getWorkspace(a.workspace_id);
  const c = avisoConfirmado(a);
  const nombre = buzonesPedidos(a)?.[0] ?? (a.modo === 'nuevo' ? BUZON_POR_DEFECTO : null);
  return {
    titular: (ws?.name ?? '').trim(),
    nombreComercial: a.negocio,
    nif: (ws?.billing_tax_id ?? '').trim(),
    domicilio: c?.domicilio ?? (ws?.billing_address ?? '').trim(),
    correo: buzonesCreados(a)[0]?.email ?? (a.dominio && nombre ? `${nombre}@${a.dominio}` : ''),
    telefono: (ws?.contact_phone ?? '').trim(),
    registrales: c?.registrales ?? '',
    sinRegistro: c?.sinRegistro ?? false,
    autorizacion: c?.autorizacion ?? null,
    profesion: c?.profesion ?? null,
    registro: exigeRegistro(ws?.billing_tax_id ?? ''),
  };
}

/** Ya se pueden dar los registros DNS: se sabe todo lo que exige el aviso legal de la web, o la tienda está montada. */
function webLista(a: AltaRow): boolean {
  if (a.tipo === 'tienda') return !!a.web_at;
  return a.tipo === 'web' && (!!a.servicio_id || (!!avisoConfirmado(a) && !!datosAviso(a).correo));
}

function estadoDnsDe(a: AltaRow): EstadoDns | null {
  return a.estado_dns ? safeParse<EstadoDns | null>(a.estado_dns, null) : null;
}

/** Correo del cliente: el del propietario de la cuenta o, si no, el del presupuesto o el de facturación. */
export function correoCliente(a: Pick<AltaRow, 'workspace_id' | 'quote_id'>): string | null {
  const owner = listWorkspaceUsers(a.workspace_id).find((u) => u.role === 'owner')?.email;
  if (owner && EMAIL_RE.test(owner)) return owner.toLowerCase();
  const q = getQuote(a.quote_id);
  if (q?.email && EMAIL_RE.test(q.email)) return q.email.toLowerCase();
  const ws = getWorkspace(a.workspace_id);
  return ws?.billing_email && EMAIL_RE.test(ws.billing_email) ? ws.billing_email.toLowerCase() : null;
}

/** Saludo de los correos al cliente: la persona de contacto del presupuesto o de la cuenta y, sin ella, el nombre de la cuenta. */
function saludoCliente(a: Pick<AltaRow, 'workspace_id' | 'quote_id'>): string {
  const ws = getWorkspace(a.workspace_id);
  return saludoCorreo(getQuote(a.quote_id)?.contact_name?.trim() || ws?.contact_name?.trim() || ws?.name);
}

/** Enlace vigente del cliente a su página del alta, o null si ha caducado o no se puede construir. */
export function enlaceAlta(a: AltaRow, elegir?: string, ahora = Date.now()): string | null {
  if (enlaceCaducado(a, ahora)) return null;
  const base = portalPublicUrl();
  const token = descifrarSecreto(a.token_enc);
  if (!base || !token) return null;
  return `${base}/dominio/${token}${elegir ? `?elegir=${encodeURIComponent(elegir)}` : ''}`;
}

/** Referencia corta que va en el asunto: así se reconoce la respuesta por correo. */
export function referenciaAlta(a: Pick<AltaRow, 'id'>): string {
  return `ALTA-${a.id.replace(/^[a-z]+_/, '').slice(0, 8).toUpperCase()}`;
}

// ---------------------------------------------------------------------------
// Inicio: desde el aprovisionamiento
// ---------------------------------------------------------------------------

function lineasConProvision(q: QuoteRow): { kind: string; qty: number; extension?: ExtensionDominio }[] {
  const lineas = safeParse<{ provision?: unknown; qty?: unknown }[]>(q.lines, []);
  return (Array.isArray(lineas) ? lineas : []).map((l) => {
    const p = parseProvision(l.provision);
    return { kind: p.kind, qty: typeof l.qty === 'number' && l.qty > 0 ? Math.trunc(l.qty) : 1, ...(p.kind === 'domain' && p.extension ? { extension: p.extension } : {}) };
  });
}

/** Buzones que da el presupuesto: los de sus líneas y, con web, el que ya incluye. Los de la tienda van en su cuota. */
function buzonesDe(q: QuoteRow, tipo: TipoAlta): number {
  if (tipo === 'tienda') {
    const lineas = safeParse<{ productId?: string | null; qty?: unknown; provision?: unknown }[]>(q.lines, []);
    const n = lineas.reduce((t, l) => {
      const qty = typeof l.qty === 'number' && l.qty > 0 ? Math.trunc(l.qty) : 1;
      const suyos = parseProvision(l.provision).kind === 'mailboxes' ? 1 : buzonesPorUnidad(l.productId ? getProduct(l.productId) : undefined);
      return t + suyos * qty;
    }, 0);
    return Math.min(MAX_BUZONES, Math.max(1, n));
  }
  const contratados = lineasConProvision(q).reduce((n, l) => n + (l.kind === 'mailboxes' ? l.qty : 0), 0);
  return Math.min(MAX_BUZONES, Math.max(1, contratados + (tipo === 'web' ? 1 : 0)));
}

/**
 * Crea el alta del presupuesto (una sola: la clave única de `quote_id`) y da el
 * primer paso. La llama el trabajo `web` o `tienda` del aprovisionamiento, ya cobrado, y
 * `alCobrarBuzones` para «Solo correo».
 */
export async function iniciarAltaDesdePresupuesto(quoteId: string, workspaceId: string, tipo: TipoAlta = 'web'): Promise<{ result: Record<string, unknown>; summary: string }> {
  let alta = negocioGet<AltaRow>('SELECT * FROM altas_web WHERE quote_id = ?', quoteId) ?? null;
  if (!alta) {
    const q = getQuote(quoteId);
    if (!q) throw Object.assign(new Error('El presupuesto ya no existe.'), { definitivo: true });
    const ws = getWorkspace(workspaceId);
    if (!ws) throw Object.assign(new Error('La cuenta ya no existe.'), { definitivo: true });
    const lineaDominio = lineasConProvision(q).find((l) => l.kind === 'domain');
    const conDominio = !!lineaDominio;
    const token = randomBytes(32).toString('base64url');
    const ahora = Date.now();
    const id = newId('alw');
    transaction(() => {
      const creada = negocioRun(
        `INSERT OR IGNORE INTO altas_web (id, workspace_id, quote_id, propuesta_slug, negocio, modo, estado, token_hash, token_enc, created_at, updated_at, siguiente_at, tipo, buzones_max, extension)
         VALUES (?, ?, ?, ?, ?, ?, 'esperando_dominio', ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        workspaceId,
        quoteId,
        q.propuesta_slug ?? null,
        recortarTexto((q.customer_name || ws.name).trim(), 160),
        conDominio ? 'nuevo' : 'pendiente',
        hashToken(token),
        cifrarSecreto(token),
        ahora,
        ahora,
        ahora,
        tipo,
        buzonesDe(q, tipo),
        lineaDominio?.extension ?? null,
      );
      if (creada === 1) evento(id, 'creada', `Alta creada ${q.deposit_invoice_id ? 'tras el cobro' : 'al aceptar el presupuesto, sin importe inicial'}: ${conDominio ? 'Nubimio compra el dominio' : 'falta saber si el cliente tiene dominio'}.`);
    });
    alta = negocioGet<AltaRow>('SELECT * FROM altas_web WHERE quote_id = ?', quoteId) ?? null;
    if (!alta) throw new Error('No se ha podido crear el alta.');
  }
  // Una por presupuesto: la segunda no se puede dar por hecha.
  if (tipo !== 'correo' && alta.tipo !== 'correo' && alta.tipo !== tipo) throw Object.assign(new Error('El presupuesto lleva una web y una tienda, y el alta automática solo monta una de las dos.'), { definitivo: true });
  await avanzarAlta(alta.id);
  // Después del primer paso: el aviso de «Pago recibido» ya está apuntado y un apagado aquí no lo pierde.
  await pedirRevision(getAlta(alta.id)!);
  return { result: { altaId: alta.id }, summary: { web: 'alta de la web en marcha', tienda: 'alta de la tienda en marcha', correo: 'alta del correo en marcha' }[tipo] };
}

/**
 * Cobro de una línea `mailboxes`:
 * - Con una línea `web` o `tienda` en el mismo presupuesto, o repetido, ya están contados.
 * - Con un alta de la cuenta todavía abierta, son más buzones para ella (el caso
 *   de quien utiliza más direcciones de las que contrató al principio).
 * - Si la cuenta ya tiene correo en marcha, sube su límite y los crea el cliente en
 *   su Área: el circuito no puede saber en qué dominio ni con qué nombres.
 * - Si no, empieza el alta de «Solo correo».
 */
export async function alCobrarBuzones(quoteId: string, workspaceId: string, cantidad: number): Promise<{ result: Record<string, unknown>; summary: string }> {
  const q = getQuote(quoteId);
  if (!q) throw Object.assign(new Error('El presupuesto ya no existe.'), { definitivo: true });
  if (lineasConProvision(q).some((l) => l.kind === 'web' || l.kind === 'tienda')) return { result: { altaId: null }, summary: 'buzones incluidos en el alta' };
  if (negocioGet('SELECT id FROM altas_web WHERE quote_id = ?', quoteId)) return iniciarAltaDesdePresupuesto(quoteId, workspaceId, 'correo');

  const deLaCuenta = listAltas({ workspaceId });
  // El evento es la marca de que este presupuesto ya se ha sumado: repetir el trabajo no suma dos veces.
  const tipoEvento = `buzones:${quoteId}`;
  // Con varias altas abiertas, la que ya lo sumó o la que lo pidió, antes que cualquier otra.
  const yaSumado = negocioGet<{ alta_id: string }>('SELECT alta_id FROM altas_web_eventos WHERE tipo = ?', tipoEvento)?.alta_id;
  const suya = deLaCuenta.find((a) => a.id === yaSumado) ?? deLaCuenta.find((a) => a.buzones_quote_id === quoteId);
  const admiteMas = (a: AltaRow): boolean => a.fase === 'preparar' && ESTADOS_ABIERTOS.includes(a.estado);
  if (yaSumado && suya && !admiteMas(suya)) return { result: { altaId: suya.id }, summary: 'buzones añadidos al alta en curso' };
  const abierta = suya && admiteMas(suya) ? suya : suya ? undefined : deLaCuenta.find(admiteMas);
  if (abierta) {
    if (!negocioGet('SELECT id FROM altas_web_eventos WHERE alta_id = ? AND tipo = ?', abierta.id, tipoEvento)) {
      const max = Math.min(MAX_BUZONES, abierta.buzones_max + cantidad);
      transaction(() => {
        evento(abierta.id, tipoEvento, `Contratados ${cantidad} ${cantidad === 1 ? 'buzón más' : 'buzones más'}: ${max} en total.`);
        const enEspera = buzonesEnEspera(abierta);
        const suyos = [...(buzonesPedidos(abierta) ?? []), ...enEspera];
        // Las que esperaban este pago ya tienen su buzón. Con un dominio nuevo no hay direcciones anteriores que
        // completar: valen las que eligió, y sin ellas se crearía otro «info».
        const direcciones =
          enEspera.length > 0
            ? { buzones: JSON.stringify(suyos.slice(0, max)), buzones_extra: suyos.length > max ? JSON.stringify(suyos.slice(max)) : null, buzones_quote_id: null }
            : abierta.modo === 'nuevo'
              ? {}
              : { buzones: null };
        actualizar(abierta.id, { buzones_max: max, ...direcciones, recordatorio_at: null, recordatorios: 0, fase_at: Date.now() });
      });
    }
    const parada = getAlta(abierta.id)!;
    const motivo = 'El alta continúa: se han contratado más buzones.';
    // Si había parado porque el cliente tardaba, acaba de volver: continúa sin escribirle para recordarle nada.
    if (parada.estado === 'atencion' && !puedeVolver(parada)) await reintentarAlta(abierta.id, motivo);
    else {
      haVuelto(parada, motivo);
      await avanzarAlta(abierta.id);
    }
    return { result: { altaId: abierta.id }, summary: 'buzones añadidos al alta en curso' };
  }
  const { client, summary } = await correoDeLaCuenta(workspaceId);
  if (client && summary.domains.length > 0) {
    // Si Mailway no responde, el trabajo se repite: el cliente ha pagado un buzón que todavía no puede crear.
    const ws = getWorkspace(workspaceId);
    if (!ws) throw Object.assign(new Error('La cuenta ya no existe.'), { definitivo: true });
    if (buzonesContratados(workspaceId) !== null) {
      // No confirmar la ampliación a quien pagó hasta comprobar plan y límite en Mailway.
      await asegurarClienteCorreo(workspaceId, { name: workspaceClientName(ws) });
    } else await llevarBuzonesContratados(workspaceId, client.id);
    olvidarCorreoCuenta(workspaceId);
    return { result: { altaId: null, enSuArea: cantidad }, summary: 'el cliente los crea en su Área de clientes' };
  }
  return iniciarAltaDesdePresupuesto(quoteId, workspaceId, 'correo');
}

/**
 * Cobro de una línea `domain`. Si es el presupuesto del sobrecoste o el de
 * «Dominio nuevo» que pidió un alta, la reanuda. Si es la línea del propio
 * presupuesto del alta, no hay nada más que hacer: el alta ya nace en modo
 * `nuevo`.
 */
export async function alCobrarDominio(quoteId: string, _workspaceId: string): Promise<{ result: Record<string, unknown>; summary: string }> {
  const alta = negocioGet<AltaRow>('SELECT * FROM altas_web WHERE extra_quote_id = ?', quoteId) ?? null;
  if (!alta || alta.estado === 'cancelada') return { result: { altaId: alta?.id ?? null }, summary: avisarExtraTardio(quoteId) ? 'el alta ya no esperaba este dominio' : 'dominio incluido en el alta' };
  if (alta.estado === 'esperando_pago_extra') {
    const siguiente: EstadoAlta = alta.dominio ? 'registrando' : 'esperando_dominio';
    const sobrecoste = opcionesDe(alta).find((o) => o.dominio === alta.dominio)?.sobrecosteCents ?? 0;
    actualizar(alta.id, { estado: siguiente, modo: 'nuevo', siguiente_at: Date.now(), recordatorios: 0, recordatorio_at: null, intentos: 0, sobrecoste_pagado_cents: alta.sobrecoste_pagado_cents + sobrecoste });
    evento(alta.id, 'pago_extra', alta.dominio ? `Cobrado el sobrecoste de ${alta.dominio}.` : 'Cobrado el dominio nuevo.');
    await avanzarAlta(alta.id);
  }
  return { result: { altaId: alta.id }, summary: 'alta del dominio reanudada' };
}

// ---------------------------------------------------------------------------
// El circuito
// ---------------------------------------------------------------------------

/**
 * Con el contrato terminado, el alta se queda donde está: no se compra nada, no
 * se pide nada al cliente y no cambia de estado. Si el fin se deshace, sigue.
 * Lo pagado y sin entregar sale en «Pendiente» (`contratosPorRevisar`).
 */
const detenidaPorFin = (a: Pick<AltaRow, 'workspace_id'>): boolean => finDeContrato(a.workspace_id) !== null;

/** Un alta solo avanza en una ejecución a la vez (la tarea, una ruta y el aprovisionamiento se pueden cruzar). */
const enCurso = new Set<string>();

/** Da los pasos que tocan hasta que el alta espera algo de fuera. Nunca lanza. */
export async function avanzarAlta(altaId: string): Promise<void> {
  if (enCurso.has(altaId)) return;
  enCurso.add(altaId);
  try {
    for (let vuelta = 0; vuelta < 6; vuelta++) {
      const a = getAlta(altaId);
      if (!a || detenidaPorFin(a)) return;
      const antes = a.estado;
      try {
        await paso(a);
        const despues = getAlta(altaId);
        if (despues && despues.intentos > 0 && despues.estado !== 'atencion') {
          // El paso salió bien: los intentos fallidos ya no cuentan, tampoco para el paso siguiente.
          actualizar(altaId, { intentos: 0, ultimo_error: null });
        }
        if (despues && despues.retraso_avisado_at != null && (despues.estado !== antes || a.intentos > 0)) cerrarRetraso(altaId);
      } catch (err) {
        fallo(getAlta(altaId) ?? a, err);
        return;
      }
      const ahora = getAlta(altaId);
      if (!ahora || ahora.estado === antes) return;
    }
  } finally {
    enCurso.delete(altaId);
  }
}

function fallo(a: AltaRow, err: unknown): void {
  const reintentable =
    err instanceof FalloPaso
      ? err.reintentable
      : err instanceof RegistradorError
        ? err.reintentable
        : err instanceof MailwayError
          ? err.kind !== 'http' || err.status == null || err.status >= 500 || err.status === 408 || err.status === 429 || noContestaMailway(err)
          : true;
  const mensaje = ((err as Error)?.message || 'Error desconocido.').slice(0, 1000);
  const sinSaldo = err instanceof RegistradorError && err.code === 'saldo';
  const intentos = a.intentos + 1;
  if (reintentable && (sinSaldo || intentos < MAX_INTENTOS)) {
    const espera = ESPERAS_MS[Math.min(intentos - 1, ESPERAS_MS.length - 1)];
    // El límite de intentos es para lo que no se va a arreglar: una recarga pendiente sí llega.
    actualizar(a.id, { intentos: sinSaldo ? Math.min(intentos, MAX_INTENTOS - 1) : intentos, ultimo_error: mensaje, siguiente_at: Date.now() + (sinSaldo ? Math.min(espera, ESPERA_SALDO_MS) : espera) });
    if (intentos === 1 || a.ultimo_error !== mensaje) evento(a.id, 'reintento', `${mensaje} Se reintentará.`);
    if (intentos >= INTENTOS_AVISO) avisarRetraso(a, mensaje);
    return;
  }
  pasarAAtencion(a, mensaje);
}

const claveAlerta = (altaId: string) => `alta_web:${altaId}`;
const claveRetraso = (altaId: string) => `alta_web_retraso:${altaId}`;

/** Una sola vez por paso: el alta sigue intentándolo, pero alguien tiene que saberlo. */
function avisarRetraso(a: AltaRow, motivo: string): void {
  if (getAlta(a.id)?.retraso_avisado_at != null) return;
  actualizar(a.id, { retraso_avisado_at: Date.now() });
  evento(a.id, 'retraso', `Avisada la administración del retraso: ${motivo}`);
  void notifyAdmin({
    subject: `Alta de ${a.negocio}: un paso se está retrasando`,
    label: 'Alta web',
    preheader: 'El alta continúa y se vuelve a intentar automáticamente.',
    heading: 'Un alta se está retrasando',
    paragraphs: ['El paso actual tarda más de lo normal. Se volverá a intentar automáticamente. Si el motivo depende de Nubimio, corrígelo: el alta continuará después.'],
    details: detallesAviso(a, motivo),
    workspaceId: a.workspace_id,
    type: 'alta_web',
    dedupeKey: claveRetraso(a.id),
  });
}

/** Quiere un dominio nuevo y hoy no se le puede ofrecer: se le dice que le escribirá una persona. Se avisa una vez por alta. */
function avisarSinRegistrador(a: AltaRow, motivo: string): void {
  if (negocioGet("SELECT 1 FROM altas_web_eventos WHERE alta_id = ? AND tipo = 'sin_registrador' LIMIT 1", a.id)) return;
  evento(a.id, 'sin_registrador', `Avisada la administración: ${motivo}`);
  void notifyAdmin({
    subject: `Alta de ${a.negocio}: no se puede ofrecer un dominio nuevo`,
    label: 'Alta web',
    preheader: 'El cliente quiere un dominio y espera una respuesta.',
    heading: 'Un cliente quiere un dominio nuevo',
    paragraphs: ['La página del alta no ha podido ofrecer ningún dominio al cliente y le ha indicado que una persona del equipo se pondrá en contacto. Corrige la causa y escríbele.'],
    details: detallesAviso(a, motivo),
    workspaceId: a.workspace_id,
    type: 'alta_web',
    dedupeKey: `alta_web_registrador:${a.id}`,
  });
}

function cerrarRetraso(altaId: string): void {
  actualizar(altaId, { retraso_avisado_at: null });
  resolveAlertsByDedupe(claveRetraso(altaId));
}

/**
 * El alta está parada por algo que no depende del cliente. Si él tiene algo
 * pendiente (sus datos, el aviso legal, los registros) ya se le pide, y «no
 * necesitas hacer nada» sería falso.
 */
function retrasoNuestro(a: AltaRow): boolean {
  if (faltaTitular(a).length > 0 || (a.aviso_pedido_at != null && faltaAviso(a))) return false;
  switch (a.estado) {
    case 'registrando':
    case 'publicando':
      return a.retraso_avisado_at != null;
    case 'esperando_dominio':
      return a.retraso_avisado_at != null && a.modo === 'nuevo' && !a.dominio && opcionesDe(a).length === 0;
    case 'esperando_dns':
      return a.retraso_avisado_at != null && (preparandoTienda(a) || (estadoDnsDe(a)?.registros ?? []).length === 0);
    case 'atencion':
      return !(a.ultimo_error ?? '').startsWith('El cliente no ha ');
    default:
      return false;
  }
}

/** Cuándo empezó: con el alta detenida, desde que necesita a una persona. */
function retrasadaDesde(a: AltaRow): number | null {
  if (a.estado !== 'atencion') return a.retraso_avisado_at;
  return negocioGet<{ t: number | null }>("SELECT MAX(created_at) AS t FROM altas_web_eventos WHERE alta_id = ? AND tipo = 'atencion'", a.id)?.t ?? null;
}

/**
 * Un único correo por alta si un retraso nuestro pasa de un día: ha pagado y,
 * sin él, solo lo sabría abriendo su página.
 */
async function avisarRetrasoAlCliente(now: number): Promise<void> {
  const abiertas = negocioAll<AltaRow>(
    "SELECT * FROM altas_web WHERE retraso_cliente_at IS NULL AND (retraso_avisado_at <= ? OR estado = 'atencion') LIMIT 50",
    now - RETRASO_CLIENTE_MS,
  );
  for (const a of abiertas) {
    const desde = retrasadaDesde(a);
    if (!retrasoNuestro(a) || desde == null || now - desde < RETRASO_CLIENTE_MS || detenidaPorFin(a)) continue;
    // Se marca antes de enviar: dos pasadas no mandan dos.
    if (negocioRun('UPDATE altas_web SET retraso_cliente_at = ? WHERE id = ? AND retraso_cliente_at IS NULL', now, a.id) !== 1) continue;
    const que = `Tu ${loSuyo(a)}`;
    const enlace = enlaceAlta(a);
    await enviar(
      a,
      {
        subject: `${que} tardará más de lo previsto`,
        label: 'Alta',
        preheader: 'Nuestro equipo ya está revisando el motivo.',
        heading: `${que} tardará más de lo previsto`,
        paragraphs: [
          `La puesta en marcha de ${a.tipo === 'correo' ? 'tu correo' : `tu ${loSuyo(a)} y tu correo`}${a.dominio ? ` en ${a.dominio}` : ''} está tardando más de lo habitual. Nuestro equipo ya está revisando el motivo.`,
          `No es necesaria ninguna gestión por tu parte. ${conPago(a) ? 'Tu pago está registrado y te' : 'Te'} escribiremos cuando puedas continuar o cuando todo esté activo.`,
        ],
        details: [{ label: 'Negocio', value: a.negocio }],
        action: enlace ? { label: 'Ver el estado', url: enlace } : undefined,
      },
      'retraso',
    );
  }
}

/** Cómo se le nombra al cliente lo que ha contratado. */
const loSuyo = (a: Pick<AltaRow, 'tipo'>): 'web' | 'tienda' | 'correo' => a.tipo;

function detallesAviso(a: AltaRow, motivo: string): { label: string; value: string }[] {
  return [
    { label: 'Negocio', value: a.negocio },
    { label: 'Alta', value: { web: 'Web y correo', tienda: 'Tienda y correo', correo: 'Solo correo' }[a.tipo] },
    { label: 'Cuenta', value: getWorkspace(a.workspace_id)?.name ?? '' },
    { label: 'Dominio', value: a.dominio ?? '' },
    { label: 'Estado', value: ESTADO_LEGIBLE[a.estado] ?? a.estado },
    { label: 'Motivo', value: motivo.slice(0, 500) },
  ];
}

/** Estado del alta dicho para la administración (el código no se enseña). */
const ESTADO_LEGIBLE: Record<EstadoAlta, string> = {
  esperando_dominio: 'Esperando la elección del dominio',
  esperando_pago_extra: 'Esperando el pago del dominio',
  registrando: 'Registrando el dominio',
  esperando_dns: 'Esperando la configuración del DNS',
  publicando: 'Terminando la puesta en marcha',
  hecho: 'Terminada',
  atencion: 'Necesita revisión',
  cancelada: 'Cancelada',
};

/** Lo único que hace que confirmar el aviso reanude un alta detenida: se compara con `ultimo_error`. */
const MOTIVO_SIN_AVISO = 'El cliente no ha revisado el aviso legal de su web en 14 días: la web no está publicada.';

/** El dominio está pagado y solo faltan los datos: al completarlos, el alta continúa. */
const MOTIVO_SIN_TITULAR = 'El cliente no ha completado los datos del titular en 14 días: su dominio está pagado y sin registrar.';

function pasarAAtencion(a: AltaRow, motivo: string): void {
  if (a.estado === 'atencion') return;
  actualizar(a.id, { estado: 'atencion', ultimo_error: motivo.slice(0, 1000), siguiente_at: null });
  cerrarRetraso(a.id);
  evento(a.id, 'atencion', `Necesita a una persona: ${motivo}`);
  void notifyAdmin({
    subject: `Alta de ${a.negocio}: necesita revisión`,
    label: 'Alta web',
      preheader: 'Un alta automática se ha detenido y necesita revisión.',
      heading: 'Un alta necesita revisión',
      paragraphs: ['El alta automática se ha detenido y no continuará automáticamente. Revisa el motivo, corrígelo y pulsa «Reintentar» en la ficha del alta.'],
    details: detallesAviso(a, motivo),
    workspaceId: a.workspace_id,
    type: 'alta_web',
    dedupeKey: claveAlerta(a.id),
  });
}

async function paso(a: AltaRow): Promise<void> {
  switch (a.estado) {
    case 'esperando_dominio':
      return pasoEsperandoDominio(a);
    case 'registrando':
      return pasoRegistrando(a);
    case 'esperando_dns':
      return pasoEsperandoDns(a);
    case 'publicando':
      return pasoPublicando(a);
    default:
      return;
  }
}

/** Modo `nuevo`: proponer nombres. Modo `pendiente`: preguntar. Los recordatorios los pone la tarea. */
async function pasoEsperandoDominio(a: AltaRow): Promise<void> {
  if (a.modo === 'propio' && a.dominio) {
    actualizar(a.id, { estado: 'esperando_dns', siguiente_at: Date.now() });
    return;
  }
  if (a.modo === 'nuevo' && a.dominio) {
    actualizar(a.id, { estado: 'registrando', siguiente_at: Date.now() });
    return;
  }
  if (a.modo === 'nuevo' && a.dominio_pedido) {
    if (faltaTitular(a).length === 0) return registrarPedido(a);
  } else if (a.modo === 'nuevo' && opcionesDe(a).length === 0) {
    const ws = getWorkspace(a.workspace_id);
    const candidatos = candidatosDominio(a.negocio, a.municipio ?? partirDomicilio(ws?.billing_address ?? '')?.ciudad ?? null)
      .filter((d) => !a.extension || extensionDe(d) === a.extension)
      .slice(0, 40);
    if (a.extension ? !registradorConfigurado(a.extension) : !registradorConfigurado('es') && !registradorConfigurado('com')) throw new FalloPaso('No hay ningún registrador de dominios configurado (Ajustes → Compra de dominios).', true);
    const disp = await comprobarDominios(candidatos);
    const opciones = elegirOpciones(disp, topeDominioCents() + a.sobrecoste_pagado_cents);
    if (opciones.length > 0) {
      a = actualizar(a.id, { opciones: JSON.stringify(opciones) });
      evento(a.id, 'opciones', `Nombres propuestos: ${opciones.map((o) => o.dominio).join(', ')}.`);
    } else if (disp.some((d) => d.motivo === 'error' || d.motivo === 'no_configurado')) {
      throw new FalloPaso('No se ha podido comprobar la disponibilidad de los nombres.', true);
    } else if (a.recordatorio_at == null) {
      // Ya ha pagado: sin nombres que proponerle, escribe el suyo en la página. El alta no se detiene.
      evento(a.id, 'opciones', 'Ningún nombre propuesto está libre por debajo del tope: el cliente escribe el suyo en su página.');
    }
  }
  if (a.recordatorio_at == null) {
    await correoEleccion(a, false);
    actualizar(a.id, { recordatorio_at: Date.now(), siguiente_at: null });
  }
}

/** ¿Está cobrado el presupuesto aparte de esta alta? */
const extraCobrado = (a: Pick<AltaRow, 'extra_quote_id'>): boolean => !!a.extra_quote_id && getQuote(a.extra_quote_id)?.paid_at != null;

/** ¿Está cobrado lo que contrató? Con el cobro retirado, su factura vuelve a `issued`. */
function ventaCobrada(a: Pick<AltaRow, 'quote_id'>): boolean {
  const q = getQuote(a.quote_id);
  const factura = q?.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined;
  // En borrador, el cobro consta en el presupuesto y la factura todavía no se ha emitido.
  return !!q?.paid_at && (factura?.status === 'paid' || factura?.status === 'draft');
}

/** ¿Se cobró lo que contrató y ese cobro se ha retirado o devuelto? Sin importe inicial, no hay nada que retirar. */
export function cobroRetirado(a: Pick<AltaRow, 'quote_id'>): boolean {
  const factura = a.quote_id ? getQuote(a.quote_id)?.deposit_invoice_id : null;
  return !!factura && (!ventaCobrada(a) || listRectificationsOf(factura).some((r) => r.total_cents < 0));
}

/**
 * Por qué no se puede comprar ahora un dominio, o null. La compra no tiene vuelta
 * atrás: ni con la cuenta suspendida ni con su coste adicional devuelto o
 * rectificado (una devolución no borra `paid_at`).
 */
function compraBloqueada(a: AltaRow): { motivo: string; reintentable: boolean } | null {
  // Una compra ya iniciada se termina: el dominio está pedido al registrador.
  if (negocioGet("SELECT 1 FROM registros_dominio WHERE alta_id = ? AND dominio = ? AND estado <> 'fallido'", a.id, a.dominio)) return null;
  if (getWorkspace(a.workspace_id)?.status !== 'active') return { motivo: 'La cuenta está suspendida: el dominio no se compra hasta que vuelva a estar activa.', reintentable: true };
  const extra = a.extra_quote_id ? getQuote(a.extra_quote_id) : undefined;
  const factura = extra?.deposit_invoice_id ? getInvoice(extra.deposit_invoice_id) : undefined;
  // `issued` es volver a deberse (cobro retirado); un borrador todavía no se ha emitido y no dice nada en contra.
  if (factura && (factura.status === 'void' || factura.status === 'issued' || listRectificationsOf(factura.id).some((r) => r.total_cents < 0))) {
    return { motivo: 'La factura del coste adicional del dominio está anulada, devuelta o rectificada: revísala antes de comprar el dominio.', reintentable: false };
  }
  // La venta principal, igual: con su factura anulada o devuelta no se gasta en un dominio.
  const venta = a.quote_id ? getQuote(a.quote_id) : undefined;
  const principal = venta?.deposit_invoice_id ? getInvoice(venta.deposit_invoice_id) : undefined;
  // El dominio de la tienda va en su precio (un .com, solo en parte): sin su factura cobrada, nadie lo ha pagado.
  if (a.tipo === 'tienda' && !ventaCobrada(a)) return { motivo: 'La factura de la tienda no está cobrada: su dominio no se compra hasta que lo esté.', reintentable: false };
  if (principal && (principal.status === 'void' || listRectificationsOf(principal.id).some((r) => r.total_cents < 0))) {
    return { motivo: 'La factura de la contratación está anulada, devuelta o rectificada: revísala antes de comprar el dominio.', reintentable: false };
  }
  return null;
}

/**
 * Ya está pagado el dominio que solicitó con su nombre: se registra ese. Si
 * mientras tanto se ha ocupado o ha subido de precio, vuelve a elegir.
 */
async function registrarPedido(a: AltaRow): Promise<void> {
  const dominio = a.dominio_pedido!;
  // Solicitarlo no lo paga: sin el cobro no se registra, se llegue aquí por donde se llegue.
  if (a.tipo === 'tienda' && !a.extra_quote_id) {
    const bloqueo = compraBloqueada({ ...a, dominio });
    if (bloqueo) throw new FalloPaso(bloqueo.motivo, bloqueo.reintentable);
  } else if (!extraCobrado(a)) {
    actualizar(a.id, { estado: 'esperando_pago_extra', siguiente_at: null });
    return;
  }
  const c = await comprobarNombre(a, dominio);
  if (!c.libre || c.precioCents == null || c.sobrecosteCents > 0) {
    perderNombre({ ...a, dominio }, c.libre ? 'precio' : 'ocupado');
    // El estado no cambia: sin esto, el correo para elegir otro esperaría a la pasada siguiente.
    return pasoEsperandoDominio(getAlta(a.id)!);
  }
  const opcion: Opcion = { dominio, precioCents: c.precioCents, sobrecosteCents: 0, extension: extensionDe(dominio) ?? 'es' };
  const reservada = negocioRun(
    "UPDATE altas_web SET dominio = ?, dominio_pedido = NULL, opciones = ?, estado = 'registrando', siguiente_at = ?, updated_at = ? WHERE id = ? AND estado = 'esperando_dominio' AND modo = 'nuevo' AND dominio IS NULL AND dominio_pedido = ?",
    dominio,
    JSON.stringify([opcion]),
    Date.now(),
    Date.now(),
    a.id,
    dominio,
  );
  if (reservada === 1) evento(a.id, 'elegido', `Pagado ${dominio}, el nombre que solicitó el cliente.`);
}

async function pasoRegistrando(a: AltaRow): Promise<void> {
  if (!a.dominio) throw new FalloPaso('El alta no tiene dominio elegido.', false);
  const ws = getWorkspace(a.workspace_id);
  if (!ws) throw new FalloPaso('La cuenta ya no existe.', false);
  const email = correoCliente(a);
  if (!email) throw new FalloPaso('No hay un correo del cliente para ponerlo como titular del dominio.', false);
  const opcion = opcionesDe(a).find((o) => o.dominio === a.dominio);
  // El máximo que se paga: el tope o, si el cliente pagó el sobrecoste, ese precio.
  const tope = topeDominioCents();
  const maxCents = (a.extra_quote_id || a.sobrecoste_pagado_cents > 0) && opcion && opcion.precioCents > tope ? opcion.precioCents : tope;
  let titular;
  try {
    titular = titularDeCuenta(ws, email, ws.contact_phone ?? null);
  } catch (err) {
    throw new FalloPaso((err as Error).message, false);
  }
  const bloqueo = compraBloqueada(a);
  if (bloqueo) throw new FalloPaso(bloqueo.motivo, bloqueo.reintentable);
  let compra;
  try {
    compra = await registrarDominio({ dominio: a.dominio, titular, maxCents, altaId: a.id, workspaceId: a.workspace_id });
  } catch (err) {
    if (err instanceof RegistradorError && (err.code === 'no_disponible' || err.code === 'precio') && !otroDominioDelAlta(a)) return perderNombre(a, err.code === 'precio' ? 'precio' : 'ocupado');
    throw err;
  }
  // Tras el registro confirmado, liga la cuota de una única línea anual de
  // dominio de los presupuestos aceptados de esta alta (incluido el extra).
  // Si faltan datos o hay dos líneas, el alta sigue: la baja individual queda
  // pendiente de revisión y nadie asigna una cuota histórica por aproximación.
  const vigente = getAlta(a.id);
  if (vigente && vigente.estado !== 'cancelada' && vigente.dominio === a.dominio
      && vigente.workspace_id === a.workspace_id && vigente.quote_id === a.quote_id && vigente.extra_quote_id === a.extra_quote_id) {
    const presupuestos = [...new Set([a.quote_id, a.extra_quote_id].filter((id): id is string => !!id))].map(getQuote);
    if (presupuestos.every((q) => q?.status === 'accepted' && q.workspace_id === a.workspace_id)) {
      const lineas = presupuestos.flatMap((q) => q ? acceptedContent(q).lines
        .filter((l) => l.period === 'yearly' && l.provision?.kind === 'domain')
        .map((l) => ({ q: q.id, l })) : []);
      if (lineas.length === 1 && lineas[0].l.qty === 1) {
        vincularCuotaDominioAlta(a.workspace_id, a.id, a.dominio, lineas[0].q, lineas[0].l.id);
      }
      // El .es de la tienda no tiene línea en el presupuesto: su cuota, a 0 €, la creó esta alta al elegirlo.
      if (lineas.length === 0 && a.tipo === 'tienda' && !a.extra_quote_id) vincularCuotaIncluida(a.workspace_id, a.id, a.dominio, a.created_at);
    }
  }
  actualizar(a.id, { registrador: compra.registrador, estado: 'publicando', siguiente_at: Date.now() });
  retirarDeOtrasCuentas(a.dominio, a.workspace_id);
  evento(a.id, 'registrado', `Dominio ${a.dominio} registrado en ${compra.registrador === 'cloudflare' ? 'Cloudflare' : 'Dondominio'} a nombre del cliente.`);
}

/** Un dominio ya comprado o en curso para esta alta que no es el elegido: lo decide una persona. */
function otroDominioDelAlta(a: AltaRow): boolean {
  return !!negocioGet("SELECT 1 FROM registros_dominio WHERE alta_id = ? AND dominio <> ? AND estado <> 'fallido'", a.id, a.dominio);
}

const NOMBRE_PERDIDO = {
  ocupado: 'ya no está disponible',
  precio: 'ha cambiado de precio y supera el importe incluido',
} as const;

/**
 * El nombre que eligió ya no se puede comprar (alguien lo ha registrado antes o
 * ha subido de precio). Repetir la compra no lo arregla: el cliente vuelve a
 * elegir y se le escribe con otros nombres. Un sobrecoste ya cobrado se le
 * descuenta del siguiente, y la administración revisa si queda diferencia.
 */
function perderNombre(a: AltaRow, motivo: keyof typeof NOMBRE_PERDIDO): void {
  const nombre = a.dominio ?? '';
  transaction(() => {
    actualizar(a.id, { dominio: null, dominio_pedido: null, estado: 'esperando_dominio', opciones: '[]', recordatorio_at: null, recordatorios: 0, fase_at: Date.now(), siguiente_at: Date.now() });
    evento(a.id, 'nombre_perdido', `${nombre} ${NOMBRE_PERDIDO[motivo]}: el cliente vuelve a elegir. No se ha comprado nada.`);
  });
  if (a.sobrecoste_pagado_cents === 0) return;
  void notifyAdmin({
    subject: `Alta de ${a.negocio}: el dominio pagado con sobrecoste no se ha podido registrar`,
    label: 'Alta web',
    preheader: 'El cliente elegirá otro nombre. Revisa la diferencia de precio.',
    heading: 'Un dominio con sobrecoste no se ha podido registrar',
    paragraphs: [
      `El cliente pagó un sobrecoste por ${nombre}, que ${NOMBRE_PERDIDO[motivo]}. Le hemos solicitado que elija otro nombre y ese importe se descontará del siguiente.`,
      'Cuando elija, comprueba si hay que devolverle una diferencia y corrige la cuota anual del sobrecoste.',
    ],
    details: [...detallesAviso(a, `${nombre} ${NOMBRE_PERDIDO[motivo]}.`), { label: 'Sobrecoste pagado', value: `${fmtEur(a.sobrecoste_pagado_cents)} + IVA` }],
    workspaceId: a.workspace_id,
    type: 'alta_web',
  });
}

/** El nombre que se acaba de perder y por qué, mientras el cliente no elija otro. */
function nombrePerdido(a: AltaRow): { nombre: string; motivo: string } | null {
  if (a.estado !== 'esperando_dominio' || a.modo !== 'nuevo') return null;
  const e = negocioGet<{ mensaje: string }>("SELECT mensaje FROM altas_web_eventos WHERE alta_id = ? AND tipo = 'nombre_perdido' ORDER BY created_at DESC, rowid DESC LIMIT 1", a.id);
  const m = e ? /^(\S+) (.+?): el cliente vuelve a elegir/.exec(e.mensaje) : null;
  return m ? { nombre: m[1], motivo: m[2] } : null;
}

/** Veces que el alta ha vuelto a la elección: cada vuelta manda su propio correo. */
function vueltasDeEleccion(a: AltaRow): number {
  return negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM altas_web_eventos WHERE alta_id = ? AND tipo IN ('nombre_perdido', 'extra_cerrado')", a.id)?.n ?? 0;
}

/**
 * Dominio propio, en dos fases (ver la cabecera). `preparar`: propiedad y
 * direcciones; en cuanto están, se crean los buzones y se pasa a `cambiar`, que
 * es cuando el cliente recibe el MX. La web no espera al correo: se publica en
 * cuanto el dominio apunta aquí.
 */
async function pasoEsperandoDns(a: AltaRow): Promise<void> {
  if (!a.dominio) throw new FalloPaso('El alta no tiene dominio.', false);
  a = await comprobarServidores(a);
  let dns = await comprobarDns(a);
  // Los que pondría el cliente, si el DNS ya está aquí. Tardan en verse: se vuelve a mirar en unos minutos.
  const puestos = await ponerRegistros(a, dns.registros);
  if (puestos) dns = await comprobarDns(a);
  // En el correo solo entra un dominio que el cliente ha demostrado que es suyo.
  if (!a.mail_domain_id && dns.propiedad) {
    a = await asegurarDominioCorreo(a, false);
    dns = await comprobarDns(a);
  }
  // Sin respuesta, `propiedad` puede ser la previa: Mailway todavía no admite buzones en ese dominio.
  if (a.fase === 'preparar' && dns.propiedad && !dns.sinRespuesta && buzonesPedidos(a)) {
    a = await asegurarBuzones(a);
    // Con direcciones sin buzón, el correo no se cambia todavía: a esas dejaría de llegarles.
    if (buzonesEnEspera(a).length === 0) {
      a = actualizar(a.id, { fase: 'cambiar', fase_at: Date.now(), recordatorios: 0, recordatorio_at: null });
      dns = await comprobarDns(a);
      if (await ponerRegistros(a, dns.registros)) dns = await comprobarDns(a);
    }
  }
  if (a.tipo === 'tienda' && a.fase === 'cambiar') {
    const montada = !!a.web_at;
    a = await asegurarTiendaYDns(a);
    // Los registros sustituyen a la web que tenga hoy: hasta que la tienda esté montada no se le dan.
    if (!a.web_at) {
      actualizar(a.id, { siguiente_at: Date.now() + ESPERA_PUBLICAR_MS });
      return;
    }
    // Los 14 días para añadirlos empiezan ahora.
    if (!montada) a = actualizar(a.id, { fase_at: Date.now() });
    dns = await comprobarDns(a);
    if (await ponerRegistros(a, dns.registros)) dns = await comprobarDns(a);
  }
  // Que apunte aquí no prueba que sea suyo: hace falta además la comprobación de
  // propiedad de Mailway, que solo puede superar quien controla el dominio.
  if (a.tipo === 'web' && (dns.web || servidoresActivos(a)) && dns.propiedad && webLista(a)) a = await asegurarWeb(a);
  // Sin respuesta, los registros guardados son los de la fase anterior: el correo saldría sin el MX.
  if (a.recordatorio_at == null && !dns.sinRespuesta) {
    await correoRegistros(a, dns, false);
    a = actualizar(a.id, { recordatorio_at: Date.now() });
  }
  if (a.fase === 'cambiar' && dns.corregirDesde && Date.now() - dns.corregirDesde >= ESPERA_CORREGIR_MS) await correoCorreccion(a, dns);
  if (a.fase === 'cambiar' && (dns.correo || (a.correo_fuera_at !== null && dns.web)) && (a.tipo === 'correo' || dns.web || faltaAviso(a))) {
    actualizar(a.id, { estado: 'publicando', siguiente_at: Date.now() });
    evento(a.id, 'dns', dns.correo ? `El DNS de ${a.dominio} está correcto.` : `La web de ${a.dominio} está correcta. El correo sigue en su proveedor.`);
    return;
  }
  // Lo que falta es la respuesta de Mailway: no depende del cliente. Cuenta como intento fallido para
  // que se repita antes y, si dura, lo sepa la administración.
  if (dns.sinRespuesta) throw new FalloPaso('Mailway no ha contestado al comprobar el dominio.', true);
  actualizar(a.id, { siguiente_at: Date.now() + (servidoresActivos(a) && !faltaPasarCorreo(a) ? ESPERA_PUBLICAR_MS : ESPERA_DNS_MS) });
}

/** La web en su dominio y, con la propiedad comprobada, los buzones. Termina con el aviso al cliente. */
async function pasoPublicando(a: AltaRow): Promise<void> {
  if (!a.dominio) throw new FalloPaso('El alta no tiene dominio.', false);
  const yaTeniaCorreo = !!a.mail_domain_id;
  // Con Mailway detenido, la web se publica igual; el fallo del correo se trata después.
  let falloCorreo: unknown = null;
  try {
    a = await asegurarDominioCorreo(a, a.modo === 'nuevo');
  } catch (err) {
    falloCorreo = err;
  }
  if (a.tipo === 'web' && !faltaAviso(a)) a = await asegurarWeb(a);
  if (falloCorreo) throw falloCorreo;
  let dns = await comprobarDns(a);
  // El primer intento de poner los registros del correo va con el alta del dominio; aquí, los siguientes.
  if (a.modo === 'nuevo' && yaTeniaCorreo && !dns.correo && (await repetirDnsCorreo(a))) dns = await comprobarDns(a);
  if (dns.propiedad) a = await asegurarBuzones(a);
  if (a.tipo === 'tienda' && a.buzon_id) {
    a = await asegurarTiendaYDns(a);
    dns = await comprobarDns(a);
  }
  if (faltaAviso(a) && a.aviso_pedido_at == null) {
    // Decirle que su web está preparada solo si lo está.
    maquetaDe(a);
    // Los plazos de los recordatorios empiezan ahora: hasta aquí no le faltaba nada.
    await correoAviso(a, false);
    const ahora = Date.now();
    a = actualizar(a.id, { aviso_pedido_at: ahora, fase_at: ahora, recordatorios: 0, recordatorio_at: ahora });
  }
  const falta = await loQueFalta(a, dns);
  if (falta.length === 0) {
    if (getAlta(a.id)?.estado !== 'publicando') return;
    if (a.tipo === 'tienda') await enviarAcceso(a);
    await correoTerminada(a);
    actualizar(a.id, { estado: 'hecho', hecha_at: Date.now(), siguiente_at: null, ultimo_error: null });
    resolveAlertsByDedupe(claveAlerta(a.id));
    const buzones = buzonesCreados(a).map((b) => b.email).join(', ');
    evento(a.id, 'hecho', a.tipo === 'correo' ? `Correo activo en ${a.dominio}: ${buzones}.` : `${a.tipo === 'tienda' ? 'Tienda' : 'Web'} publicada en ${a.dominio} y correo activo: ${buzones}.`);
    return;
  }
  const llevaMs = Date.now() - (a.publicando_at ?? a.updated_at);
  // Si solo falta el cliente, ya tiene sus recordatorios.
  // La espera de la revisión tiene sus propios avisos y no es un retraso: solo cuenta si falta algo más.
  if (!faltaAviso(a) && !(esperaRevision(a) && falta.length === 1) && llevaMs >= RETRASO_PUBLICAR_MS) avisarRetraso(a, falta.join(' '));
  actualizar(a.id, { siguiente_at: Date.now() + (llevaMs < 3_600_000 ? ESPERA_PUBLICAR_MS : ESPERA_DNS_MS) });
}

/** La tienda montada y, si el DNS del dominio está aquí, sus registros. */
async function asegurarTiendaYDns(a: AltaRow): Promise<AltaRow> {
  a = await asegurarTienda(a);
  const servicio = a.servicio_id ? getService(a.servicio_id) : undefined;
  // En un dominio recién comprado no hay nada que sustituir: cuanto antes apunte aquí, antes tiene su certificado.
  return servicio && (a.web_at || a.modo === 'nuevo') ? asegurarDnsWeb(a, servicio) : a;
}

/** Lo que impide decirle al cliente que está todo activo, ya comprobado; vacío = nada. */
async function loQueFalta(a: AltaRow, dns: EstadoDns): Promise<string[]> {
  const falta: string[] = [];
  if (a.tipo === 'web') {
    if (!a.web_at && esperaRevision(a) && !faltaAviso(a)) falta.push('La web no está publicada: espera la revisión completa.');
    else if (!a.web_at) falta.push('La web no está publicada: falta que el cliente revise el aviso legal.');
    else if (!dns.web) falta.push(`${a.dominio} todavía no apunta a este servidor.`);
    else if (!(await webResponde(a.dominio!))) falta.push(`${a.dominio} apunta a este servidor, pero la web no responde: comprueba el despliegue y el certificado.`);
    if ((a.modo === 'nuevo' || servidoresActivos(a)) && a.web_at && !a.dns_web_at && tokenCloudflareGuardado()) falta.push('Faltan registros de la web en Cloudflare: el motivo está en el historial del alta.');
  }
  if (a.tipo === 'tienda') {
    if (!a.web_at) falta.push('La tienda se está montando.');
    else if (!dns.web) falta.push(`${a.dominio} todavía no apunta a este servidor.`);
    else if (!(await tiendaResponde(a))) falta.push(`${a.dominio} apunta a este servidor, pero la tienda no responde: comprueba el despliegue y el certificado.`);
    if (a.modo === 'nuevo' && a.servicio_id && !a.dns_web_at && tokenCloudflareGuardado()) falta.push('Faltan registros de la tienda en Cloudflare: el motivo está en el historial del alta.');
  }
  if (!a.buzon_id) falta.push('El buzón no está creado: Mailway todavía no ha comprobado el dominio.');
  else if (!dns.correo && a.correo_fuera_at === null) falta.push('Faltan registros del correo en el dominio.');
  return falta;
}

// ---------- piezas ----------

async function clienteCorreo(a: AltaRow): Promise<string> {
  if (!mailwayConfigured()) throw new FalloPaso('Mailway no está configurado.', true);
  const ws = getWorkspace(a.workspace_id);
  if (!ws) throw new FalloPaso('La cuenta ya no existe.', false);
  const r = await asegurarClienteCorreo(ws.id, { name: workspaceClientName(ws), contactEmail: correoCliente(a) ?? undefined });
  return r.client.id;
}

/** Como `clienteCorreo`, sin volver a escribirlo si ya existe: se pide en cada comprobación del DNS. */
async function clienteCorreoExistente(a: AltaRow): Promise<string> {
  const client = mailwayConfigured() ? await getClientByRef(workspaceExternalRef(a.workspace_id)) : null;
  return client?.id ?? clienteCorreo(a);
}

/** El correo que ya tiene la cuenta en Mailway (sin crear nada). */
async function correoDeLaCuenta(workspaceId: string): Promise<{ client: { id: string } | null; summary: { domains: unknown[] } }> {
  if (!mailwayConfigured()) throw new FalloPaso('Mailway no está configurado.', true);
  const client = await getClientByRef(workspaceExternalRef(workspaceId));
  return { client, summary: client ? await getSummary(client.id) : { domains: [] } };
}

/** El dominio del cliente en Mailway (una vez). Con `autoDns`, Mailway pone sus registros en Cloudflare. */
async function asegurarDominioCorreo(a: AltaRow, autoDns: boolean): Promise<AltaRow> {
  if (a.mail_domain_id || !a.dominio) return a;
  const clientId = await clienteCorreo(a);
  let domainId: string | null = null;
  try {
    const creado = await createDomain(clientId, a.dominio, { autoDns });
    domainId = creado.domain.id;
    if (creado.cloudflare?.errors?.length) evento(a.id, 'correo_dns', `Mailway no ha podido crear todos los registros del correo en Cloudflare (${creado.cloudflare.errors.length}).`);
  } catch (err) {
    // Repetido tras un corte: el dominio ya está en Mailway y se recupera su id.
    if (!yaExisteEnMailway(err)) throw err;
    const resumen = await getSummary(clientId);
    domainId = resumen.domains.find((d) => d.domain === a.dominio)?.id ?? null;
    // El plan está completo con otro dominio: el motivo es suyo.
    if (!domainId && err.status !== 409) throw err;
    if (!domainId) throw new FalloPaso(`El dominio ${a.dominio} ya existe en Mailway en otro cliente.`, false);
  }
  evento(a.id, 'correo', `Dominio ${a.dominio} dado de alta en el correo.`);
  olvidarCorreoCuenta(a.workspace_id);
  return actualizar(a.id, { mail_domain_id: domainId });
}

/**
 * Con Mailway detenido se prueba su dirección pública, y allí contesta Traefik: un
 * 404 sin `code`, que Mailway siempre envía. No ha dicho nada: se repite.
 */
function noContestaMailway(err: MailwayError): boolean {
  return err.status === 404 && err.code === null;
}

/**
 * Lo que responde Mailway cuando lo pedido ya existe: 409 o, si con ello se ha
 * completado el plan, que no admite más (mira el plan antes que el nombre).
 */
function yaExisteEnMailway(err: unknown): err is MailwayError {
  return err instanceof MailwayError && (err.status === 409 || err.code === 'plan_limit_reached');
}

/** Vuelve a pedir a Mailway los registros que falten en Cloudflare. Nunca sustituye los que ya hay. */
async function repetirDnsCorreo(a: AltaRow): Promise<boolean> {
  try {
    const r = await applyCloudflare(a.mail_domain_id!, {});
    if (r.errors?.length) eventoSinRepetir(a.id, 'correo_dns', `Mailway no ha podido crear todos los registros del correo en Cloudflare (${r.errors.length}).`);
    return (r.applied?.length ?? 0) > 0;
  } catch (err) {
    if (!(err instanceof MailwayError)) throw err;
    eventoSinRepetir(a.id, 'correo_dns', `Mailway no ha podido crear los registros del correo en Cloudflare: ${err.message}`);
    return false;
  }
}

const RE_TIPO = /^(A|AAAA|CNAME|MX|TXT)$/i;

/**
 * Registros que tiene que tener el dominio, con su estado. Con dominio propio y
 * mientras no existan los buzones, los del correo no se dan: solo el TXT que
 * prueba la propiedad. Guarda el resultado para la página del cliente.
 */
async function comprobarDns(a: AltaRow): Promise<EstadoDns> {
  const dominio = a.dominio!;
  let web = false;
  const registros: RegistroDns[] = [];
  if (a.tipo !== 'correo') {
    const { ip } = await getServerIp();
    // Sin web que enseñar, apuntar aquí el dominio dejaría sin la suya a quien ya tiene una.
    const darlos = webLista(a);
    try {
      web = (await checkDomain(dominio, { sinCache: true })).status === 'ok';
    } catch {
      web = false;
    }
    if (ip && darlos) registros.push({ tipo: 'A', nombre: dominio, valor: ip, para: 'web', listo: web });
    if (darlos) registros.push({ tipo: 'CNAME', nombre: `www.${dominio}`, valor: dominio, para: 'web', listo: web });
  }
  let correo = false;
  let propiedad = false;
  let sinRespuesta = false;
  if (!a.mail_domain_id && a.modo === 'propio') {
    // Si Mailway no contesta, el paso se repite y la página conserva lo último que se supo.
    const previa = await propiedadPrevia(dominio, await clienteCorreoExistente(a)).catch((err: unknown) => {
      // Un Mailway anterior no la da: se espera a que se actualice en lugar de crear el dominio sin comprobarlo.
      if (err instanceof MailwayError && err.status === 404) throw new FalloPaso('Mailway no puede comprobar todavía la propiedad del dominio: actualízalo.', true);
      throw err;
    });
    propiedad = previa.verified;
    registros.push({ tipo: 'TXT', nombre: previa.record.name, valor: previa.record.content, para: 'correo', listo: propiedad });
  } else if (a.mail_domain_id) {
    try {
      const d = await verifyDomain(a.mail_domain_id);
      correo = d.status === 'active' || d.dnsStatus?.allRequiredOk === true;
      propiedad = !!d.ownershipVerifiedAt || correo;
      const prueba = d.ownershipRecord;
      if (a.modo === 'propio' && a.fase === 'preparar') {
        if (prueba) registros.push({ tipo: 'TXT', nombre: prueba.name, valor: prueba.content, para: 'correo', listo: propiedad });
      } else {
        registros.push(...registrosDelCorreo(await getDomainDns(a.mail_domain_id), d.dnsStatus?.checks ?? [], correo));
      }
    } catch (err) {
      if (!(err instanceof MailwayError)) throw err;
      // Mailway no contesta: vale lo último que se supo. Al cliente no se le borran los registros de su página.
      sinRespuesta = true;
      const previo = estadoDnsDe(a);
      if (previo) {
        correo = previo.correo;
        propiedad = previo.propiedad;
        registros.push(...previo.registros.filter((r) => r.para === 'correo'));
      }
    }
  }
  const corregirDesde = registros.some((r) => r.aviso) ? (estadoDnsDe(a)?.corregirDesde ?? Date.now()) : undefined;
  const actuales = a.modo === 'propio' ? await leerServidores(dominio) : null;
  const proveedor = proveedorDe(actuales ?? []);
  const origen = proveedor && proveedor !== 'cloudflare' ? proveedor : estadoDnsDe(a)?.origen;
  const estado: EstadoDns = { proveedor, ...(origen ? { origen } : {}), ...(actuales?.length === 0 ? { sinRegistrar: true as const } : {}), web, propiedad, correo, registros, comprobadoAt: Date.now(), ...(sinRespuesta ? { sinRespuesta } : {}), ...(corregirDesde ? { corregirDesde } : {}) };
  actualizar(a.id, { estado_dns: JSON.stringify(estado) });
  return estado;
}

/** Los registros del correo como los da Mailway, con su estado y, si el dominio ya tiene un SPF, el que lo sustituye. */
function registrosDelCorreo(records: MailwayDnsRecord[], checks: MailwayDnsCheck[], todoCorrecto: boolean): RegistroDns[] {
  const out: RegistroDns[] = [];
  for (const r of records) {
    if (!RE_TIPO.test(r.type)) continue;
    const tipo = r.type.toUpperCase() as RegistroDns['tipo'];
    const mx = tipo === 'MX' ? /^(\d+)\s+(.+)$/.exec(r.content) : null;
    const delNombre = checks.filter((c) => c.type?.toUpperCase() === tipo && c.name === r.name);
    // Varios TXT comparten nombre: el que coincide en contenido y, si no, el único que hay.
    const check = delNombre.find((c) => c.expected === r.content) ?? (delNombre.length === 1 ? delNombre[0] : undefined);
    out.push({
      tipo,
      nombre: r.name,
      valor: check?.suggested ?? (mx ? mx[2] : r.content),
      ...(mx ? { prioridad: Number(mx[1]) } : {}),
      para: 'correo',
      listo: check ? check.status === 'ok' : todoCorrecto,
      ...(check?.suggested ? { sustituye: true } : {}),
      ...(check ? avisoDeRegistro(tipo, mx ? mx[2] : r.content, check) : {}),
    });
  }
  return out;
}

/**
 * El registro está puesto y no vale por otro que sobra: sin decírselo, el
 * cliente ve «Pendiente» en lo que ya ha hecho y no sabe qué más hacer.
 */
function avisoDeRegistro(tipo: RegistroDns['tipo'], valor: string, check: MailwayDnsCheck): { aviso?: string } {
  if (check.status !== 'mismatch' || !check.found) return {};
  if (tipo === 'MX') {
    // Mailway los da como «10 mail.ejemplo.es, 5 mx.otro.es».
    const hosts = check.found.split(',').map((x) => x.trim().replace(/^\d+\s+/, '').replace(/\.$/, '').toLowerCase());
    const nuestro = valor.replace(/\.$/, '').toLowerCase();
    const otros = [...new Set(hosts.filter((h) => h && h !== nuestro))];
    if (!hosts.includes(nuestro) || otros.length === 0) return {};
    return {
      aviso:
        otros.length === 1
          ? `Este registro ya está añadido, pero el dominio conserva el MX anterior (${otros[0]}). Elimina el anterior: mientras exista, parte de tu correo llegará a ese proveedor.`
          : `Este registro ya está añadido, pero el dominio conserva los MX anteriores (${otros.slice(0, 5).join(', ')}). Elimina los anteriores: mientras existan, parte de tu correo llegará a ese proveedor.`,
    };
  }
  // Los TXT del mismo tipo llegan unidos con « | ».
  const clase = tipo === 'TXT' ? /^"?v=(spf1|dmarc1)\b/i.exec(valor)?.[1].toLowerCase() : undefined;
  if (!clase || check.found.split(' | ').length < 2) return {};
  const nombre = clase === 'spf1' ? 'SPF' : 'DMARC';
  return {
    aviso: `El dominio tiene más de un registro ${nombre} y solo puede tener uno. Elimina el anterior y conserva el que aparece aquí.${clase === 'spf1' ? ' Si el anterior incluye otro servicio con el que envías correo, no lo elimines todavía: responde a nuestro correo y te indicaremos cómo unir los dos.' : ''}`,
  };
}

/** Servicio de la maqueta (`maqueta-<slug>`, web estática subida) del que sale la web del cliente. */
function servicioMaqueta(slug: string): ServiceRow | null {
  const filas = negocioAll<{ id: string }>('SELECT id FROM services WHERE slug = ?', `maqueta-${slug}`);
  if (filas.length !== 1) return null;
  const s = getService(filas[0].id);
  return s && s.type === 'image' && (s.config as ImageConfig).staticSite ? s : null;
}

/** Dirección en la que el cliente ve su web antes de publicarla. */
function maquetaPublica(a: AltaRow): string | null {
  return a.propuesta_slug ? urlMaqueta(servicioMaqueta(a.propuesta_slug)) : null;
}

/** Quita lo que solo vale para la propuesta (banda, `noindex`): lo marca el generador de maquetas. */
export function sinPropuesta(html: string): string {
  return html.replace(/<!--nubimio:propuesta-->[\s\S]*?<!--\/nubimio:propuesta-->/g, '');
}

function esSoloPropuesta(html: string): boolean {
  return /<meta\s+name=["']nubimio-solo-propuesta["']/i.test(html);
}

/** Lo que delata que una página sigue siendo la propuesta después de limpiarla (una maqueta sin las marcas del generador). */
function sigueSiendoPropuesta(ruta: string, html: string): boolean {
  return /No es la web oficial/i.test(html) || (ruta === 'index.html' && NOINDEX.test(html));
}

const NOINDEX = /<meta\s[^>]*name=["']robots["'][^>]*noindex/i;

/** La dirección pública de un fichero de la web: `index.html` es su carpeta. */
export function urlDePagina(dominio: string, ruta: string): string {
  // Todo codificado: la dirección va tal cual en el XML y en un atributo.
  return `https://${dominio}/${ruta.replace(/(^|\/)index\.html?$/i, '$1').split('/').map(encodeURIComponent).join('/')}`;
}

/** La dirección canónica de la página, en el dominio del cliente y no en el de la propuesta. */
export function conCanonica(html: string, url: string): string {
  const limpio = html.replace(/<link\s[^>]*rel=["']canonical["'][^>]*>\s*/gi, '');
  return limpio.replace(/<\/head>/i, () => `<link rel="canonical" href="${url}">\n</head>`);
}

export function mapaDelSitio(urls: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${u}</loc></url>\n`).join('')}</urlset>\n`;
}

function maquetaDe(a: AltaRow): ServiceRow {
  if (!a.propuesta_slug) throw new FalloPaso('El alta no tiene maqueta. Asígnala en su ficha.', false);
  const maqueta = servicioMaqueta(a.propuesta_slug);
  if (!maqueta) throw new FalloPaso(`No se encuentra la maqueta «${a.propuesta_slug}» publicada en Skyway. Publícala o asigna otra en la ficha del alta.`, false);
  return maqueta;
}

/** El servicio de la web, sin archivos todavía, en el proyecto del cliente. */
function crearServicioWeb(a: AltaRow, proyectoId: string, maqueta: ServiceRow, resenasGoogle: boolean): ServiceRow {
  const dominio = a.dominio!;
  // La misma regla que para un cliente: nunca un nombre de Mailway ni uno reservado por el operador.
  const claim = { projectId: proyectoId, serviceId: null, isAdmin: false };
  const conflicto = domainClaimError([dominio], claim);
  if (conflicto) throw new FalloPaso(conflicto, false);
  const { domains, sinPareja } = dominiosConPareja([dominio], { claim });

  // Las direcciones de su web anterior: se preparan en la propuesta y siguen con la web definitiva.
  const redirecciones = redireccionesGuardadas((maqueta.config as ImageConfig).staticSite?.redirecciones);
  const cfg: ImageConfig = {
    image: imagenServidorWeb(),
    port: 80,
    staticSite: redirecciones.length > 0 ? { redirecciones } : {},
    visitas: CUENTA_VISITAS ? 'auto' : false,
    // Con esto el negocio puede elegir su ficha en el Área de clientes.
    resenasGoogle: resenasGoogle || undefined,
    healthcheckPath: '/.skyway/health',
    domains,
    dominiosSinPareja: sinPareja.length > 0 ? sinPareja : undefined,
  };
  try {
    return transaction(() => {
      const servicio = createService(proyectoId, 'Web', uniqueServiceSlug(proyectoId, 'Web'), 'image', cfg);
      actualizar(a.id, { servicio_id: servicio.id, web_at: null, dns_web_at: null });
      return servicio;
    });
  } catch (err) {
    // El tope de la cuenta o la cuota: no se arregla solo.
    throw new FalloPaso((err as Error).message || 'No se ha podido crear la web.', false);
  }
}

/** Proyecto y web estática en la cuenta del cliente, con la maqueta limpia y su dominio. */
async function asegurarWeb(a: AltaRow): Promise<AltaRow> {
  const creada = a.servicio_id ? getService(a.servicio_id) : undefined;
  if (creada && a.web_at) return asegurarDespliegue(await asegurarDnsWeb(a, creada), creada.id);
  // Sin la revisión completa no se publica nada. No es un fallo del paso: el correo y el dominio siguen.
  if (esperaRevision(a)) return a;
  const ws = getWorkspace(a.workspace_id);
  if (!ws) throw new FalloPaso('La cuenta ya no existe.', false);
  const maqueta = maquetaDe(a);
  const dominio = a.dominio!;
  const aviso = datosAviso(a);
  const confirmado = avisoConfirmado(a);
  const faltan = faltanEnAviso(aviso);
  if (!confirmado || faltan.length > 0) {
    throw new FalloPaso(`La web no se puede publicar sin su aviso legal. Falta ${faltan.join(', ') || 'que el cliente lo revise'}. Completa los datos fiscales de la cuenta y pulsa «Reintentar».`, false);
  }
  // Lo que se publica en su nombre tiene que ser lo que confirmó (Legal): si el titular o el NIF son otros, se le pide otra vez.
  if (!a.servicio_id && confirmado && ((confirmado.titular && confirmado.titular !== aviso.titular) || (confirmado.nif && confirmado.nif !== aviso.nif))) {
    // Se anota antes de escribirle: si Skyway se apaga en medio, la pasada de publicación manda el correo.
    a = actualizar(a.id, { aviso_legal: null, aviso_pedido_at: null });
    evento(a.id, 'aviso', 'El titular o el NIF han cambiado desde que el cliente confirmó su aviso legal: se le pide otra vez.');
    await correoAviso(a, false);
    const ahora = Date.now();
    return actualizar(a.id, { aviso_pedido_at: ahora, fase_at: ahora, recordatorios: 0, recordatorio_at: ahora });
  }

  // Antes de crear nada: el aviso legal dice que no hay formularios, y cookies solo las del aviso.
  // Se leen una vez: lo que se compara con la revisión es lo que se copia.
  const ficheros = await leerMaqueta(maqueta.id);
  if (huellaDeSitio(ficheros) !== a.revisada_huella) {
    // El aviso va antes de borrar la marca: si Skyway se apaga en medio, la pasada siguiente lo repite.
    await avisarRevision(a, 'cambiada');
    a = actualizar(a.id, { revisada_at: null, revisada_por: null, revisada_huella: null });
    evento(a.id, 'revision', 'La maqueta ha cambiado desde su revisión: no se publica hasta revisarla otra vez.');
    return a;
  }
  let portada = '';
  const paginasHtml: string[] = [];
  for (const [ruta, bytes] of ficheros) {
    if (!/\.(html?|m?js|css)$/i.test(ruta)) continue;
    const texto = sinPropuesta(bytes.toString('utf8'));
    if (esSoloPropuesta(texto)) continue;
    if (ruta === 'index.html') portada = texto;
    if (/\.html?$/i.test(ruta)) paginasHtml.push(texto);
    if (/\.html?$/i.test(ruta) && sigueSiendoPropuesta(ruta, texto)) {
      throw new FalloPaso(`La maqueta conserva el aviso de propuesta o el «noindex» (${ruta}). Vuelve a generarla, publícala y pulsa «Reintentar».`, false);
    }
    const extra = fueraDelModelo(sinMarcosPermitidos(texto));
    if (extra) throw new FalloPaso(`La web lleva ${extra} (${ruta}) y el aviso legal estándar no lo cubre: solicita su texto a Legal antes de publicarla.`, false);
  }
  // Las reseñas no cuentan todavía: el negocio elige su ficha con la web publicada (`rehacerCookies`).
  const cookies = cookiesDe(paginasHtml, aviso, false);

  let proyectoId = a.proyecto_id && getProject(a.proyecto_id) ? a.proyecto_id : null;
  if (!proyectoId) {
    const base = slugify(`web-${a.negocio}`).slice(0, 40) || 'web';
    let slug = base;
    for (let i = 2; projectSlugExists(slug); i++) slug = `${base}-${i}`;
    const id = a.id;
    a = transaction(() => actualizar(id, { proyecto_id: createProject(recortarNombre(`Web de ${a.negocio}`, 80), slug, ws.name, ws.id).id }));
    proyectoId = a.proyecto_id!;
  }
  // Si un corte la dejó a mitad, se continúa en la misma: los archivos se vuelven a copiar enteros.
  const servicio = creada ?? crearServicioWeb(a, proyectoId, maqueta, tieneResenas(paginasHtml));
  a = getAlta(a.id)!;
  guardarPrueba(servicio, cookies);
  const { domains, staticSite } = servicio.config as ImageConfig;

  let copiados = 0;
  const paginas: string[] = [];
  for (const [ruta, bytes] of ficheros) {
    // Los de la maqueta hablan de la dirección de la propuesta: se escriben al final, con el dominio.
    if (ruta === 'robots.txt' || ruta === 'sitemap.xml') continue;
    let contenido = bytes;
    if (/\.html?$/i.test(ruta)) {
      const html = contenido.toString('utf8');
      if (esSoloPropuesta(html) || ruta === RUTA_AVISO || (cookies && ruta === RUTA_COOKIES)) continue;
      let pagina = conAvisoDeCookies(conEnlaceAlAviso(sinPropuesta(html)), a.negocio, cookies);
      // La página de error no tiene dirección propia, y la que pide no salir en buscadores no se anuncia.
      if (ruta !== '404.html' && !NOINDEX.test(pagina)) {
        const url = urlDePagina(dominio, ruta);
        pagina = conCanonica(pagina, url);
        paginas.push(url);
      }
      contenido = Buffer.from(pagina, 'utf8');
    }
    await escribirArchivo(servicio.id, ruta, contenido, { bytesSitio: MAX_BYTES_SITIO });
    copiados++;
  }
  if (copiados === 0) throw new FalloPaso('La maqueta no tiene archivos que publicar.', false);
  await escribirLegales(servicio.id, a.negocio, aviso, portada, cookies);
  await escribirArchivo(servicio.id, 'sitemap.xml', Buffer.from(mapaDelSitio(paginas), 'utf8'), { bytesSitio: MAX_BYTES_SITIO });
  await escribirArchivo(servicio.id, 'robots.txt', Buffer.from(`User-agent: *\nAllow: /\n\nSitemap: https://${dominio}/sitemap.xml\n`, 'utf8'), { bytesSitio: MAX_BYTES_SITIO });
  triggerDeploy(servicio.id, 'initial');
  const redirecciones = staticSite?.redirecciones?.length ?? 0;
  a = transaction(() => {
    evento(a.id, 'web', `Web creada en el proyecto «Web de ${a.negocio}» con ${copiados} archivos de la maqueta y publicada para ${(domains ?? []).join(' y ')}.${redirecciones > 0 ? ` Con ${redirecciones} redirecciones de su web anterior.` : ''}`);
    return actualizar(a.id, { web_at: Date.now() });
  });
  return asegurarDnsWeb(a, servicio);
}

/** Los ajustes del aviso de cookies de la web, o null si no lleva nada que lo necesite. */
function cookiesDe(paginas: string[], aviso: DatosAviso, resenas: boolean): AjustesCookies | null {
  try {
    // Una profesión regulada es casi siempre sanitaria o jurídica: el mapa, solo con su botón, y nada más.
    return ajustesDeCookies(paginas, { delicada: aviso.profesion !== null, resenas });
  } catch (err) {
    throw new FalloPaso(`El aviso de cookies de la web no se puede preparar: ${(err as Error).message}. Solicita a Legal que lo revise.`, false);
  }
}

/** Con aviso de cookies, Skyway guarda la prueba de cada decisión de sus visitantes. */
function guardarPrueba(servicio: ServiceRow, cookies: AjustesCookies | null): void {
  const config = servicio.config as ImageConfig;
  const pruebaCookies = cookies ? true : undefined;
  if (config.pruebaCookies !== pruebaCookies) updateService(servicio.id, servicio.name, { ...config, pruebaCookies });
}

/** El aviso legal y, si la web lleva aviso de cookies, su política y su programa. */
async function escribirLegales(servicioId: string, negocio: string, aviso: DatosAviso, portada: string, cookies: AjustesCookies | null): Promise<void> {
  const guardar = (ruta: string, contenido: string | Buffer) => escribirArchivo(servicioId, ruta, Buffer.from(contenido), { bytesSitio: MAX_BYTES_SITIO });
  const legal = paginaAviso(seccionesAviso(aviso, { visitas: CUENTA_VISITAS, cookies: cookies ?? undefined }), negocio, portada);
  await guardar(RUTA_AVISO, conAvisoDeCookies(legal, negocio, cookies));
  if (!cookies) return;
  await guardar(RUTA_COOKIES, paginaCookies(negocio, cookies, portada));
  await guardar(RUTA_PROGRAMA_COOKIES, programaCookies());
}

/**
 * Pone el aviso de cookies al día en una web ya publicada, cuando el negocio elige o quita su ficha de Google o la
 * administración apaga las reseñas, y la vuelve a desplegar. No hace nada si no cambia nada, ni en una web que no se
 * publicó desde un alta: esa lleva su propio aviso (`docs/cookies.md` de skyway-tools).
 */
export async function rehacerCookies(servicioId: string): Promise<boolean> {
  const servicio = getService(servicioId);
  const a = negocioGet<AltaRow>('SELECT * FROM altas_web WHERE servicio_id = ?', servicioId);
  if (!servicio || !a?.web_at) return false;
  if (enCurso.has(a.id)) throw new AltaError(409, 'web_ocupada', 'La web se está publicando. Prueba de nuevo en un minuto.');
  enCurso.add(a.id);
  try {
    return await cambiarCookies(a, servicio, muestraResenas(servicio));
  } finally {
    enCurso.delete(a.id);
  }
}

async function cambiarCookies(a: AltaRow, servicio: ServiceRow, resenas: boolean): Promise<boolean> {
  const leer = async (ruta: string) => (await leerArchivo(servicio.id, ruta, MAX_BYTES_SITIO)).toString('utf8');
  const rutas = (await listarSitio(servicio.id)).files.map((f) => f.path);
  const paginas = new Map<string, string>();
  for (const ruta of rutas) if (/\.html?$/i.test(ruta) && ruta !== RUTA_AVISO && ruta !== RUTA_COOKIES) paginas.set(ruta, await leer(ruta));
  const aviso = datosAviso(a);
  let cookies: AjustesCookies | null;
  try {
    cookies = cookiesDe([...paginas.values()], aviso, resenas);
  } catch {
    // Lo lee el cliente: sin el motivo interno (en salud y abogacía no caben las reseñas).
    throw new AltaError(409, 'cookies_sin_preparar', 'Esta web no puede mostrar las reseñas de Google. Escríbenos si tienes dudas.');
  }
  const cambiadas = [...paginas].map(([ruta, html]) => [ruta, conAvisoDeCookies(html, a.negocio, cookies)] as const).filter(([ruta, html]) => html !== paginas.get(ruta));
  if (cambiadas.length === 0 && !a.cookies_pendiente) return false;
  // Con las páginas ya escritas no se vería que falta desplegar: se anota antes de tocar nada.
  actualizar(a.id, { cookies_pendiente: 1 });
  // Antes que las páginas: ninguna pide permiso sin que se pueda guardar su prueba ni leer su política.
  if (cookies) guardarPrueba(servicio, cookies);
  await escribirLegales(servicio.id, a.negocio, aviso, sinAvisoDeCookies(paginas.get('index.html') ?? ''), cookies);
  for (const [ruta, html] of cambiadas) await escribirArchivo(servicio.id, ruta, Buffer.from(html, 'utf8'), { bytesSitio: MAX_BYTES_SITIO });
  if (!cookies) {
    guardarPrueba(servicio, null);
    for (const ruta of [RUTA_COOKIES, RUTA_PROGRAMA_COOKIES]) await borrarRuta(servicio.id, ruta);
  }
  triggerDeploy(servicio.id, 'cookies');
  actualizar(a.id, { cookies_pendiente: 0 });
  return true;
}

/** Dominio comprado por Nubimio o con sus servidores DNS aquí: la zona es nuestra y el DNS de la web se pone aquí, hasta que esté entero. */
async function asegurarDnsWeb(a: AltaRow, servicio: ServiceRow): Promise<AltaRow> {
  if ((a.modo !== 'nuevo' && !servidoresActivos(a)) || a.dns_web_at) return a;
  const token = tokenCloudflareGuardado();
  if (!token) {
    eventoSinRepetir(a.id, 'dns_web', 'No hay token de Cloudflare en Skyway (Ajustes → Cloudflare): es necesario crear manualmente el registro de la web.');
    return a;
  }
  await prepararSitioWeb(a);
  const r = await aplicarDnsDominios(token, (servicio.config as ImageConfig).domains ?? [], { projectId: servicio.project_id });
  const malos = r.filter((x) => x.action !== 'created' && x.action !== 'kept');
  if (malos.length > 0) {
    eventoSinRepetir(a.id, 'dns_web', `Faltan registros de la web en Cloudflare: ${malos.map((m) => m.message).join(' ')}`);
    return a;
  }
  evento(a.id, 'dns_web', 'DNS de la web creado en Cloudflare.');
  return actualizar(a.id, { dns_web_at: Date.now() });
}

/** Un despliegue que falló no se arregla esperando: se repite, y si insiste lo ve una persona. */
function asegurarDespliegue(a: AltaRow, servicioId: string): AltaRow {
  const ultimo = latestDeployment(servicioId);
  if (ultimo?.status !== 'failed') return a;
  triggerDeploy(servicioId, 'manual');
  throw new FalloPaso(`El despliegue de la web ha fallado${ultimo.error ? `: ${ultimo.error.slice(0, 300)}` : ''}.`, true);
}

/**
 * Los buzones del alta. Cada paso se guarda antes de dar el siguiente: repetir
 * tras un corte no duplica un buzón. Nacen sin una contraseña que nadie conozca:
 * la crea el cliente en su página (`altaactivar.ts`).
 */
async function asegurarBuzones(a: AltaRow): Promise<AltaRow> {
  const domainId = a.mail_domain_id;
  if (!domainId) return a;
  const creados = buzonesCreados(a);
  // El límite, antes que los buzones: así, cuando el cliente recibe el correo, solo puede crear los que ha contratado.
  // Se comprueba también si la fila local del límite no ha cambiado: Mailway
  // puede haber recuperado una copia anterior entre dos pasos del alta.
  if (buzonesContratados(a.workspace_id) !== null) await clienteCorreo(a);
  const guardar = () => {
    // El cliente puede estar mirando «Correo» en su Área: que vea el buzón en cuanto existe.
    olvidarCorreoCuenta(a.workspace_id);
    return actualizar(a.id, { buzones_creados: JSON.stringify(creados), buzon_id: creados[0]?.id ?? null, buzon: creados[0]?.email ?? null });
  };
  for (const nombre of buzonesPedidos(a) ?? [BUZON_POR_DEFECTO]) {
    const email = `${nombre}@${a.dominio}`;
    if (creados.some((b) => b.email === email)) continue;
    // Se anota antes de pedirlo: tras un corte, es lo que distingue el nuestro de uno que ya tenía el cliente.
    const tipoPedido = `buzon_pedido:${nombre}`;
    const pedidoAntes = negocioGet<{ created_at: number }>('SELECT created_at FROM altas_web_eventos WHERE alta_id = ? AND tipo = ?', a.id, tipoPedido)?.created_at ?? null;
    if (pedidoAntes === null) evento(a.id, tipoPedido, `Creando el buzón ${email}.`);
    try {
      const { mailbox } = await createMailbox({ domainId, localPart: nombre, displayName: recortarNombre(a.negocio, 80) });
      creados.push({ id: mailbox.id, email, nuevo: true });
      a = guardar();
      evento(a.id, 'buzon', `Buzón ${email} creado.`);
    } catch (err) {
      if (!yaExisteEnMailway(err)) throw err;
      const existente = await buzonExistente(a, domainId, email);
      if (!existente) throw new FalloPaso(`No se ha podido crear el buzón ${email}: ${err.message}`, false);
      // Uno que el cliente ya utilizaba conserva su contraseña.
      const nuestro = pedidoAntes !== null && !existente.configuredAt && (existente.createdAt ?? 0) >= pedidoAntes - MARGEN_RELOJ_MS;
      creados.push({ id: existente.id, email, nuevo: nuestro, ...(nuestro ? {} : { yaExistia: true as const }) });
      a = guardar();
      evento(a.id, 'buzon', nuestro ? `Buzón ${email} creado.` : `El buzón ${email} ya existía: no se cambia su contraseña.`);
    }
  }
  return a;
}

/** Diferencia admitida entre el reloj de Mailway y el de Skyway. */
const MARGEN_RELOJ_MS = 60_000;

/** Un buzón con esa dirección en el correo de esta cuenta (nunca en el de otra). */
export async function buzonExistente(a: AltaRow, domainId: string, email: string): Promise<MailwayMailbox | null> {
  const cliente = await getClientByRef(workspaceExternalRef(a.workspace_id));
  if (!cliente) return null;
  return (await listClientMailboxes(cliente.id)).find((b) => b.domainId === domainId && b.email === email) ?? null;
}

// ---------------------------------------------------------------------------
// Lo que hace el cliente (página del dominio y respuesta por correo)
// ---------------------------------------------------------------------------

function asegurarAbierta(a: AltaRow): void {
  if (a.estado === 'hecho' || a.estado === 'cancelada') throw new AltaError(409, 'alta_cerrada', 'Esta alta ya está cerrada.');
  if (detenidaPorFin(a)) throw new AltaError(409, 'alta_cerrada', 'El contrato ha terminado y esta alta está detenida.');
}

/** Detenida solo porque el cliente no contestó en plazo (ver `recordatorios`). */
const paradaSinRespuesta = (a: AltaRow): boolean => a.estado === 'atencion' && /^El cliente no ha .* en 14 días/.test(a.ultimo_error ?? '');

/** Parada por tardar y todavía dentro del plazo de su enlace: puede continuar sin una persona. */
const puedeVolver = (a: AltaRow): boolean => paradaSinRespuesta(a) && Date.now() - a.created_at <= ENLACE_MAXIMO_MS;

/** El paso de un alta detenida que corresponde a lo que ya se tiene. */
function pasoQueToca(a: AltaRow): EstadoAlta {
  // Con su presupuesto aparte sin cobrar, no puede acabar en una compra: vuelve a esperar el pago.
  if (a.modo === 'nuevo' && !a.registrador && !!a.extra_quote_id && !extraCobrado(a)) return 'esperando_pago_extra';
  if (a.modo === 'propio' && a.dominio) return 'esperando_dns';
  if (a.servicio_id || (a.registrador && a.dominio)) return 'publicando';
  return a.modo === 'nuevo' && a.dominio ? 'registrando' : 'esperando_dominio';
}

/** Haber tardado no le cierra nada: ve y puede hacer lo mismo que antes de detenerse. */
export function comoLaVeElCliente(a: AltaRow): AltaRow {
  return puedeVolver(a) ? { ...a, estado: pasoQueToca(a) } : a;
}

/**
 * El cliente ha vuelto: el alta continúa, con otro plazo, antes de aplicar lo que
 * hace. No se le escribe: está delante. Solo lo llaman sus acciones, nunca la
 * apertura de su página (los filtros de correo abren los enlaces).
 */
function haVuelto(a: AltaRow, motivo = 'El alta continúa: el cliente ha vuelto.'): AltaRow {
  if (!puedeVolver(a)) return a;
  const ahora = Date.now();
  const fila = actualizar(a.id, { estado: pasoQueToca(a), intentos: 0, siguiente_at: ahora, fase_at: ahora, recordatorios: 0, recordatorio_at: ahora });
  resolveAlertsByDedupe(claveAlerta(a.id));
  cerrarRetraso(a.id);
  evento(a.id, 'reintento_manual', motivo);
  return fila;
}

function dominioPropioValido(texto: string): string | null {
  const d = texto
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '');
  if (!DOMINIO_PROPIO_RE.test(d)) return null;
  // Solo el dominio registrable (sunegocio.es, sunegocio.com.es), nunca un
  // subdominio: un subdominio de otra zona podría ser de otro cliente.
  const partes = d.split('.');
  if (partes.length === 2) return d;
  if (partes.length === 3 && SEGUNDO_NIVEL.has(`${partes[1]}.${partes[2]}`)) return d;
  return null;
}

/** Segundos niveles públicos habituales en los que el dominio registrable tiene tres partes. */
const SEGUNDO_NIVEL = new Set(['com.es', 'org.es', 'nom.es', 'gob.es', 'edu.es', 'co.uk', 'org.uk', 'com.ar', 'com.mx', 'com.co', 'com.pe', 'com.br']);

/** Precio y sobrecoste de un nombre que escribe el cliente. */
export async function comprobarNombre(a: AltaRow, nombre: string): Promise<{ dominio: string; libre: boolean; precioCents: number | null; sobrecosteCents: number; premium?: true; motivo?: string }> {
  asegurarAbierta(a);
  // Un nombre suelto («panaderiaruiz») se completa con la terminación contratada.
  const dominio = normalizarDominio(nombre) ?? (/[./]/.test(nombre) ? null : normalizarDominio(`${nombre}.${a.extension ?? 'es'}`));
  if (!dominio) throw new AltaError(400, 'dominio_invalido', `Escribe un nombre terminado en ${a.extension ? `.${a.extension}` : '.es o .com'}.`);
  const ext = extensionDe(dominio);
  // Se pagó el precio de esa terminación: otra costaría distinto (Legal, 22-12-2026).
  if (a.extension && ext !== a.extension) throw new AltaError(400, 'otra_extension', `Has contratado un dominio .${a.extension}. Escribe un nombre terminado en .${a.extension}.`);
  if (!ext || !registradorConfigurado(ext)) {
    avisarSinRegistrador(a, `El cliente busca ${dominio} y no hay un registrador configurado para esa terminación.`);
    throw new AltaError(503, 'registrador_no_configurado', 'Ahora mismo no se pueden comprobar dominios. Te escribiremos en breve.');
  }
  const [d] = await comprobarDominios([dominio]);
  // «No se sabe» no es «no está libre».
  if (!d || (!d.libre && d.motivo === 'error')) throw new RegistradorError('No se ha podido comprobar el nombre.', 'red', true);
  const tope = topeDominioCents() + a.sobrecoste_pagado_cents;
  const precio = d?.precioCents ?? null;
  return {
    dominio,
    libre: !!d?.libre,
    precioCents: precio,
    sobrecosteCents: precio != null && precio > tope ? Math.ceil((precio - tope) / 100) * 100 : 0,
    ...(d?.premium ? { premium: true as const } : {}),
    ...(d?.motivo ? { motivo: d.motivo } : {}),
  };
}

/**
 * Presupuesto aparte (sobrecoste o «Dominio nuevo»), enviado al cliente. Los dos
 * se pagan cada año si el producto es anual: renovar un dominio caro también
 * cuesta más. Devuelve su enlace. El alta llega ya reservada
 * (`esperando_pago_extra`) y se le asigna en el mismo paso en que se crea y se envía:
 * así, uno cobrado siempre tiene un alta que lo espera, y ninguno se queda en borrador.
 */
async function presupuestoExtra(a: AltaRow, linea: { label: string; unitCents: number }, enLugarDelIncluido = false): Promise<{ id: string; url: string | null }> {
  const producto = productoDominio(listProducts(false), a.extension);
  if (!producto) throw new AltaError(503, 'registrador_no_configurado', 'Ahora mismo no se puede ofrecer este dominio. Te escribiremos en breve.');
  const ws = getWorkspace(a.workspace_id)!;
  const q = transaction(() => {
    const nuevo = createQuote(
      {
        workspaceId: ws.id,
        customerName: a.negocio,
        contactName: getQuote(a.quote_id)?.contact_name?.trim() || ws.contact_name?.trim() || undefined,
        email: correoCliente(a) ?? undefined,
        // Los dio al aceptar el primero: no se le piden otra vez.
        taxId: ws.billing_tax_id ?? '',
        address: ws.billing_address ?? '',
        country: ws.billing_country || 'ES',
        title: linea.label,
        lines: [{ productId: producto.id, label: linea.label, qty: 1, unitCents: linea.unitCents, period: periodoDominio(producto) }],
        terms: enLugarDelIncluido ? condicionesComEnLugarDeEs(getQuoteSettings().domainTerms, fmtEur(linea.unitCents)) : getQuoteSettings().domainTerms,
        recurringStart: 'on_payment',
      },
      'sistema',
    );
    actualizar(a.id, { extra_quote_id: nuevo.id });
    registrarEnvio(nuevo, { automatico: true }, 'sistema');
    return nuevo;
  });
  await enviarPresupuestoPendiente(q.id);
  return { id: q.id, url: quotePublicUrl(getQuote(q.id)!) };
}

/** Si el presupuesto no llega a enviarse, el alta vuelve a donde estaba y el cliente puede repetirlo. */
async function conReserva<T>(antes: AltaRow, enviar: () => Promise<T>): Promise<T> {
  try {
    return await enviar();
  } catch (err) {
    const { extra_quote_id: id } = getAlta(antes.id)!;
    const enviado = id ? getQuote(id)?.status !== 'draft' : false;
    if (!enviado) {
      const { modo, dominio, estado, extension, mail_domain_id, estado_dns, siguiente_at, recordatorio_at, recordatorios } = antes;
      actualizar(antes.id, { modo, dominio, estado, extension, mail_domain_id, estado_dns, siguiente_at, recordatorio_at, recordatorios, extra_quote_id: null, dominio_pedido: null });
    }
    throw err;
  }
}

/** El cliente elige un nombre (de la lista o uno que ha comprobado). */
export async function elegirDominio(a: AltaRow, texto: string, via: 'web' | 'correo' | 'whatsapp', direcciones?: string[]): Promise<{ alta: AltaRow; presupuestoUrl: string | null }> {
  asegurarAbierta(a);
  a = haVuelto(a);
  if (a.dominio && a.estado !== 'esperando_dominio') throw new AltaError(409, 'ya_elegido', 'Ya has elegido un dominio.');
  // Con un nombre ya solicitado y pagado, el que se registra es ese.
  if (a.modo !== 'nuevo' || a.estado !== 'esperando_dominio' || a.dominio_pedido) throw new AltaError(409, 'ya_elegido', 'En este momento no se puede elegir un dominio.');
  // Antes de reservar nada: con la compra en marcha, el alta se detendría.
  if (faltaTitular(a).length > 0) throw new AltaError(409, 'faltan_datos_titular', 'Antes de elegir el nombre, completa los datos del titular del dominio.');
  const dominio = normalizarDominio(texto);
  if (!dominio) throw new AltaError(400, 'dominio_invalido', 'Escribe un nombre terminado en .es o .com.');
  // Con el dominio reservado los buzones se crean enseguida: unas direcciones mal escritas se corrigen antes.
  const nombres = direcciones ? nombresDeBuzones(a, direcciones, dominio) : null;
  const vueltas = vueltasDeEleccion(a);
  const comprobado = await comprobarNombre(a, dominio);
  // Dos pulsaciones a la vez: si la otra acaba de perder este nombre en el registrador, no se
  // intenta de nuevo, o el cliente recibiría dos veces el correo para elegir otro.
  const recienPerdido = vueltasDeEleccion(a) !== vueltas && nombrePerdido(getAlta(a.id)!)?.nombre === dominio;
  if (!comprobado.libre || comprobado.precioCents == null || recienPerdido) {
    // Fuera de la lista: no se le vuelve a ofrecer.
    actualizar(a.id, { opciones: JSON.stringify(opcionesDe(a).filter((o) => o.dominio !== dominio)) });
    throw new AltaError(409, 'dominio_ocupado', `${dominio} ya no está disponible. Elige otro nombre.`);
  }
  const opciones = opcionesDe(a).filter((o) => o.dominio !== dominio);
  const ext = extensionDe(dominio) ?? 'es';
  opciones.push({ dominio, precioCents: comprobado.precioCents, sobrecosteCents: comprobado.sobrecosteCents, extension: ext });
  // Sin direcciones (por correo o por WhatsApp) se conservan las que indicara antes.
  const buzones = nombres ? JSON.stringify(nombres) : a.buzones;
  evento(a.id, 'elegido', `El cliente ha elegido ${dominio} (${via === 'correo' ? 'respondiendo al correo' : via === 'whatsapp' ? 'por WhatsApp' : 'en la web'}).`);
  if (comprobado.sobrecosteCents > 0) {
    const reservada = negocioRun(
      "UPDATE altas_web SET dominio = ?, dominio_pedido = NULL, opciones = ?, buzones = ?, estado = 'esperando_pago_extra', siguiente_at = NULL, updated_at = ? WHERE id = ? AND estado = 'esperando_dominio' AND modo = 'nuevo' AND dominio IS NULL",
      dominio,
      JSON.stringify(opciones),
      buzones,
      Date.now(),
      a.id,
    );
    if (reservada !== 1) throw new AltaError(409, 'ya_elegido', 'Ya has elegido un dominio.');
    anotarDirecciones(a.id, nombres);
    const extra = await conReserva(a, () => presupuestoExtra(a, { label: `Sobrecoste del dominio ${dominio}`, unitCents: comprobado.sobrecosteCents }));
    evento(a.id, 'pago_extra', `Enviado el presupuesto del sobrecoste de ${dominio}.`);
    return { alta: getAlta(a.id)!, presupuestoUrl: extra.url };
  }
  // Reserva atómica: dos elecciones cruzadas (dos pestañas, la web y el correo)
  // no pueden pasar las dos a comprar.
  const reservada = negocioRun(
    "UPDATE altas_web SET dominio = ?, dominio_pedido = NULL, opciones = ?, buzones = ?, estado = 'registrando', siguiente_at = ?, updated_at = ? WHERE id = ? AND estado = 'esperando_dominio' AND modo = 'nuevo' AND dominio IS NULL",
    dominio,
    JSON.stringify(opciones),
    buzones,
    Date.now(),
    Date.now(),
    a.id,
  );
  if (reservada !== 1) throw new AltaError(409, 'ya_elegido', 'Ya has elegido un dominio.');
  anotarDirecciones(a.id, nombres);
  await avanzarAlta(a.id);
  return { alta: getAlta(a.id)!, presupuestoUrl: null };
}

/** Datos del titular que faltan para registrar el dominio, mientras el cliente los pueda dar. */
function faltaTitular(a: AltaRow): DatoTitular[] {
  if (a.modo !== 'nuevo' || a.registrador || !['esperando_dominio', 'esperando_pago_extra', 'registrando', 'atencion'].includes(a.estado)) return [];
  const ws = getWorkspace(a.workspace_id);
  return ws ? datosQueFaltan(ws) : [];
}

export interface EntradaTitular {
  telefono?: string;
  direccion?: string;
  codigoPostal?: string;
  ciudad?: string;
}

/**
 * El cliente completa los datos con los que se registra su dominio. Solo los que
 * faltan: con el enlace del alta no se cambia un dato que ya sirve.
 */
export async function completarTitular(a: AltaRow, e: EntradaTitular): Promise<AltaRow> {
  asegurarAbierta(a);
  a = haVuelto(a);
  const faltan = faltaTitular(a);
  if (faltan.length === 0) throw new AltaError(409, 'titular_completo', 'Los datos del titular ya están completos.');
  const ws = getWorkspace(a.workspace_id)!;
  const campos: { contact_phone?: string; billing_address?: string } = {};
  if (faltan.includes('telefono')) {
    const telefono = e.telefono?.trim() ?? '';
    if (!telefonoRegistrador(telefono, (ws.billing_country || 'ES').toUpperCase())) throw new AltaError(400, 'telefono_invalido', 'Escribe un teléfono válido, por ejemplo 600 123 456. Si no es español, con su prefijo.');
    campos.contact_phone = telefono;
  }
  if (faltan.includes('domicilio')) {
    const domicilio = `${e.direccion?.trim() ?? ''}, ${e.codigoPostal?.trim() ?? ''} ${e.ciudad?.trim() ?? ''}`;
    const leido = partirDomicilio(domicilio);
    if (!leido || leido.codigoPostal !== e.codigoPostal?.trim() || leido.ciudad !== e.ciudad?.trim()) throw new AltaError(400, 'domicilio_invalido', 'Revisa la dirección, el código postal y la ciudad.');
    campos.billing_address = domicilio;
  }
  updateWorkspace(ws.id, campos);
  // Los datos no van en el evento: están en la cuenta.
  evento(a.id, 'titular', `El cliente ha completado los datos del titular (${faltan.map((f) => (f === 'telefono' ? 'teléfono' : 'domicilio')).join(' y ')}).`);
  // Si se paró por otra cosa, la decide una persona.
  if (a.estado === 'atencion' && (a.ultimo_error === MOTIVO_SIN_TELEFONO || a.ultimo_error === MOTIVO_SIN_DOMICILIO)) {
    return reintentarAlta(a.id, 'El alta continúa: el cliente ha completado los datos del titular.');
  }
  // Su nombre ya está solicitado y pagado: solo faltaban estos datos.
  if (a.dominio_pedido && a.estado === 'esperando_dominio') {
    actualizar(a.id, { siguiente_at: Date.now() });
    await avanzarAlta(a.id);
  }
  return getAlta(a.id)!;
}

/**
 * Por qué no puede ser el dominio de un cliente, o null si puede serlo. El
 * texto no dice que ya está en Nubimio: confirmaría a cualquiera que ese
 * negocio es cliente.
 */
function dominioPropioRechazado(a: AltaRow, dominio: string): AltaError | null {
  if (esProveedorDeCorreo(dominio)) return new AltaError(400, 'dominio_publico', `${dominio} es un servicio de correo, no un dominio propio. Escribe el dominio de tu negocio, por ejemplo «tunegocio.es». Si todavía no tienes uno, solicita un dominio nuevo.`);
  // Los nombres de la plataforma y, si va a llevar la web o la tienda, los que ya sirven otra. Con «Solo
  // correo», su web puede estar aquí: que el dominio es suyo lo comprueba la prueba de propiedad.
  if (dominioDeLaPlataforma(dominio) || (a.tipo !== 'correo' && domainClaimError([dominio], { projectId: '', serviceId: null, isAdmin: false }))) {
    return new AltaError(409, 'dominio_en_uso', `No podemos utilizar ${dominio}. Comprueba que esté bien escrito. Si es tuyo, responde al correo que te hemos enviado.`);
  }
  return null;
}

/** El dominio de Skyway, el de Mailway o el de los correos de Nubimio. */
function dominioDeLaPlataforma(dominio: string): boolean {
  const nuestros = [...panelDomains(), dominioDeUrl(readMailwayConfig().baseUrl), dominioDeUrl(portalPublicUrl()), buzonRespuestas()?.split('@')[1]];
  return nuestros.some((n) => !!n && (n === dominio || n.endsWith(`.${dominio}`)));
}

function dominioDeUrl(url: string | null | undefined): string | null {
  try {
    return url ? new URL(url).hostname : null;
  } catch {
    return null;
  }
}

/** Puede corregirlo mientras nada dependa de él: ni comprobado, ni con la web, ni con los buzones. */
function puedeCorregirDominio(a: AltaRow): boolean {
  return a.estado === 'esperando_dns' && a.modo === 'propio' && a.fase === 'preparar' && !a.mail_domain_id && !a.servicio_id;
}

/** El cliente ya tiene dominio, o corrige el que escribió. */
export async function indicarDominioPropio(a: AltaRow, texto: string): Promise<AltaRow> {
  asegurarAbierta(a);
  a = haVuelto(a);
  const corrige = puedeCorregirDominio(a);
  if (!corrige && (a.estado !== 'esperando_dominio' || a.modo === 'nuevo')) throw new AltaError(409, 'ya_elegido', 'En este momento no se puede cambiar el dominio.');
  const dominio = dominioPropioValido(texto);
  if (!dominio) throw new AltaError(400, 'dominio_invalido', 'Escribe tu dominio, por ejemplo «tunegocio.es».');
  const rechazo = dominioPropioRechazado(a, dominio);
  if (rechazo) throw rechazo;
  if (corrige && dominio === a.dominio) return a;
  // Las direcciones que indicó eran de otro dominio, pero los nombres («info») siguen valiendo.
  actualizar(a.id, { ...olvidarServidores(a), correo_previo: null, modo: 'propio', dominio, estado: 'esperando_dns', estado_dns: null, intentos: 0, ultimo_error: null, recordatorio_at: null, recordatorios: 0, siguiente_at: Date.now() });
  evento(a.id, 'propio', corrige ? `El cliente corrige su dominio: ${a.dominio} → ${dominio}.` : `El cliente indica que ya tiene el dominio ${dominio}.`);
  await avanzarAlta(a.id);
  return getAlta(a.id)!;
}

/** Prefiere cambiar los servidores DNS: se copian sus registros y se le dan los nuestros. */
export async function cambiarServidores(a: AltaRow): Promise<AltaRow> {
  asegurarAbierta(a);
  a = haVuelto(a);
  // Ya los tenía y dice que los ha cambiado: se mira ahora, sin esperar a la siguiente ronda ni hacerle esperar.
  if (esperaServidores(a)) {
    void avanzarAlta(a.id);
    return a;
  }
  return pedirServidores(a, estadoDnsDe(a)?.proveedor ?? null);
}

/** Con el DNS aquí y los buzones creados, pide recibir el correo en Nubimio. */
export async function recibirCorreoAqui(a: AltaRow): Promise<AltaRow> {
  asegurarAbierta(a);
  a = haVuelto(a);
  pasarCorreo(a);
  await avanzarAlta(a.id);
  return getAlta(a.id)!;
}

/** Prefiere seguir recibiendo el correo donde está: la web se publica igual. */
export async function dejarCorreo(a: AltaRow): Promise<AltaRow> {
  asegurarAbierta(a);
  a = haVuelto(a);
  dejarCorreoFuera(a);
  await avanzarAlta(a.id);
  return getAlta(a.id)!;
}

/** «info», «Info@sunegocio.es» → «info»; null si no vale o es de otro dominio. */
function nombreDeBuzon(texto: string, dominio: string): string | null {
  const [nombre = '', resto, ...mas] = texto.trim().toLowerCase().split('@');
  if (mas.length > 0 || (resto !== undefined && resto !== dominio)) return null;
  return BUZON_RE.test(nombre) && nombre !== BUZON_RESERVADO ? nombre : null;
}

/** Lo que contesta el cliente en el paso de las direcciones. */
export interface OpcionesBuzones {
  /** Utiliza más de las que ha contratado y decide una persona. */
  faltan?: boolean;
  /** ¿Tiene ya correo en ese dominio? */
  correo?: 'si' | 'no';
  /** Quiere contratar los buzones que faltan. */
  anadir?: boolean;
}

function anotarDirecciones(altaId: string, nombres: string[] | null): void {
  if (nombres) evento(altaId, 'buzones', `Direcciones indicadas por el cliente: ${nombres.join(', ')}.`);
}

/** Los nombres de las direcciones escritas, sin repetir; lanza si alguna no vale o son más de las contratadas. */
function nombresDeBuzones(a: AltaRow, textos: string[], dominio: string, max = a.buzones_max): string[] {
  const nombres: string[] = [];
  for (const t of textos) {
    const nombre = nombreDeBuzon(t, dominio);
    if (!nombre) throw new AltaError(400, 'buzones_invalidos', `«${t.slice(0, 80)}» no es una dirección válida de ${dominio}.`);
    if (!nombres.includes(nombre)) nombres.push(nombre);
  }
  if (nombres.length === 0) throw new AltaError(400, 'buzones_invalidos', 'Escribe al menos una dirección, por ejemplo «info».');
  if (nombres.length > max) throw new AltaError(400, 'demasiados_buzones', `Has contratado ${a.buzones_max} ${a.buzones_max === 1 ? 'buzón' : 'buzones'}.`);
  return nombres;
}

/**
 * Las direcciones que utiliza (o quiere) el cliente en su dominio. Con más de las
 * contratadas hay dos salidas: `anadir`, que le envía el presupuesto de las que
 * faltan, y `faltan`, que lo deja en manos de una persona. En las dos, el correo
 * espera: cambiar el MX dejaría sin buzón a las demás.
 */
export async function indicarBuzones(a: AltaRow, textos: string[], op: OpcionesBuzones = {}): Promise<{ alta: AltaRow; presupuestoUrl: string | null }> {
  asegurarAbierta(a);
  a = haVuelto(a);
  if (!puedeIndicarBuzones(a)) throw new AltaError(409, 'buzones_cerrados', 'En este momento no se pueden cambiar las direcciones.');
  const escritos = nombresDeBuzones(a, textos, a.dominio!, op.faltan || op.anadir ? MAX_BUZONES : a.buzones_max);
  // Los ya creados se conservan, y van delante: cuentan entre los contratados.
  const creados = buzonesCreados(a).map((b) => b.email.split('@')[0]);
  if (creados.some((n) => !escritos.includes(n))) throw new AltaError(409, 'buzones_cerrados', 'Los buzones que ya están creados no se pueden cambiar desde aquí.');
  const todos = [...creados, ...escritos.filter((n) => !creados.includes(n))];
  const nombres = todos.slice(0, a.buzones_max);
  const resto = todos.slice(a.buzones_max);
  const conPersona = !!op.faltan || (resto.length > 0 && !sePuedenOfrecer(a, resto.length));
  const antes = webLista(a);
  const sinPresupuesto = resto.length === 0 && retirarPresupuestoBuzones(a);
  a = actualizar(a.id, {
    buzones: JSON.stringify(nombres),
    buzones_extra: resto.length > 0 ? JSON.stringify(resto) : null,
    ...(sinPresupuesto ? { buzones_quote_id: null } : {}),
    ...(op.correo ? { correo_previo: op.correo } : {}),
    siguiente_at: Date.now(),
  });
  if (!antes) a = pedirRegistrosWeb(a);
  anotarDirecciones(a.id, todos);
  if (conPersona) {
    pasarAAtencion(getAlta(a.id)!, `El cliente utiliza más direcciones en ${a.dominio} que los buzones contratados (${a.buzones_max}). Acuerda con el cliente los que faltan antes de seguir: al cobrarlos, el alta continúa automáticamente.`);
    return { alta: getAlta(a.id)!, presupuestoUrl: null };
  }
  const presupuestoUrl = resto.length > 0 ? await presupuestarBuzones(a) : null;
  await avanzarAlta(a.id);
  return { alta: getAlta(a.id)!, presupuestoUrl };
}

export interface EntradaAviso {
  domicilio: string;
  registrales?: string;
  sinRegistro?: boolean;
  autorizacion: ConfirmacionAviso['autorizacion'];
  profesion: ConfirmacionAviso['profesion'];
}

/** El cliente ha revisado su «Aviso legal y privacidad»: con eso se puede publicar su web. */
export async function confirmarAviso(a: AltaRow, e: EntradaAviso): Promise<AltaRow> {
  asegurarAbierta(a);
  a = haVuelto(a, 'El alta continúa: el cliente ha revisado el aviso legal.');
  if (!puedeConfirmarAviso(a)) throw new AltaError(409, 'aviso_cerrado', 'La web ya está publicada: escríbenos para cambiar tu aviso legal.');
  const ws = getWorkspace(a.workspace_id);
  const registro = exigeRegistro(ws?.billing_tax_id ?? '');
  const c: ConfirmacionAviso = {
    titular: (ws?.name ?? '').trim(),
    nif: (ws?.billing_tax_id ?? '').trim(),
    domicilio: e.domicilio.trim(),
    registrales: e.registrales?.trim() ?? '',
    // Solo puede decirlo quien puede no estarlo.
    sinRegistro: registro === 'declarado' && !!e.sinRegistro,
    autorizacion: e.autorizacion,
    profesion: e.profesion,
    confirmadoAt: Date.now(),
  };
  if (!c.domicilio) throw new AltaError(400, 'aviso_invalido', 'Escribe el domicilio de tu actividad.');
  // Un «no lo sé» no vale: todo registro da al menos un número.
  if (registro !== 'opcional' && !c.sinRegistro && !/\d/.test(c.registrales)) {
    throw new AltaError(400, 'faltan_registrales', 'Indica los datos registrales de tu sociedad o entidad. La ley exige que aparezcan en la web.');
  }
  const antes = webLista(a);
  a = actualizar(a.id, { aviso_legal: JSON.stringify(c) });
  // Los datos no van en el evento: están en la fila.
  evento(a.id, 'aviso', 'El cliente ha revisado el aviso legal de su web.');
  // Si se paró por otra cosa, la decide una persona.
  if (a.estado === 'atencion') return a;
  // Con dominio propio, la web todavía necesita sus registros: se le escribe con ellos.
  if (a.modo === 'propio' && a.estado === 'publicando') a = actualizar(a.id, { estado: 'esperando_dns' });
  if (!antes) a = pedirRegistrosWeb(a);
  // El plazo de la publicación empieza ahora: hasta aquí esperaba al cliente.
  actualizar(a.id, { siguiente_at: Date.now(), ...(a.estado === 'publicando' ? { publicando_at: Date.now() } : {}) });
  await avanzarAlta(a.id);
  return getAlta(a.id)!;
}

/** Ya se le pueden dar los registros de la web: el siguiente paso le escribe otra vez. */
function pedirRegistrosWeb(a: AltaRow): AltaRow {
  return a.estado === 'esperando_dns' && webLista(a) ? actualizar(a.id, { recordatorio_at: null }) : a;
}

function puedeConfirmarAviso(a: AltaRow): boolean {
  return a.tipo === 'web' && !a.servicio_id && a.estado !== 'hecho' && a.estado !== 'cancelada';
}

function puedeIndicarBuzones(a: AltaRow): boolean {
  return a.estado === 'esperando_dns' && a.modo === 'propio' && a.fase === 'preparar' && !!a.dominio;
}

/** Pedir un dominio nuevo: nunca con los buzones ya creados en el suyo. */
function puedePedirNuevo(a: AltaRow): boolean {
  return a.modo !== 'nuevo' && !a.extra_quote_id && a.fase === 'preparar' && (a.estado === 'esperando_dominio' || a.estado === 'esperando_dns');
}

export interface Propuesta {
  dominio: string;
  extension: ExtensionDominio;
  /** Lo que paga el cliente, según el catálogo. */
  priceCents: number;
  anual: boolean;
}

/** Nombres que se le enseñan, y cuántos se comprueban: cada .es es una consulta al registrador. */
const MAX_PROPUESTAS = 6;
const MAX_COMPROBADAS = 16;
const PROPUESTAS_MS = 10 * 60_000;
const PROPUESTAS_FALLO_MS = 60_000;
const propuestasGuardadas = new Map<string, { hasta: number; lista: Promise<Propuesta[]> }>();

/**
 * Lo que paga por un dominio nuevo con cada terminación. La tienda lleva un .es;
 * un .com en su lugar tiene su propio precio en el catálogo y, sin él, no se ofrece.
 */
function preciosPara(a: AltaRow): ReturnType<typeof preciosDominio> {
  const productos = listProducts(false);
  const precios = preciosDominio(productos);
  if (a.tipo !== 'tienda') return precios;
  const com = productos.find((p) => p.active && p.name === PRODUCTO_COM_EN_LUGAR_DE_ES && p.interval === 'yearly' && p.price_cents > 0);
  return precios.flatMap((p) => (p.extension === 'es' ? [{ ...p, priceCents: 0 }] : com ? [{ ...p, priceCents: com.price_cents }] : []));
}

/** El precio del catálogo para un dominio con esa terminación, o null si no se ofrece. */
function precioDominio(a: AltaRow, extension: ExtensionDominio): { priceCents: number; anual: boolean } | null {
  const productos = listProducts(false);
  const propio = preciosPara(a).find((p) => p.extension === extension);
  if (propio || a.tipo === 'tienda') return propio ? { priceCents: propio.priceCents, anual: propio.anual } : null;
  const general = productoDominio(productos, null);
  return general ? { priceCents: general.price_cents, anual: periodoDominio(general) === 'yearly' } : null;
}

/** El negocio y su zona: los de la ficha de captación, si le escribimos nosotros; si no, los de la cuenta. */
function negocioParaNombres(a: AltaRow): { nombre: string; zona: string | null } {
  const o = a.propuesta_slug ? getCaptacionOportunidad(a.propuesta_slug) : undefined;
  const ciudad = a.municipio ?? partirDomicilio(getWorkspace(a.workspace_id)?.billing_address ?? '')?.ciudad ?? null;
  return { nombre: o?.nombre?.trim() || a.negocio, zona: (o && contactoDe(o).zona) || ciudad };
}

/**
 * Nombres libres para quien todavía no ha dicho si tiene dominio, con lo que
 * pagaría por cada uno. No reserva ni compra nada. Se guardan diez minutos: la
 * página se recarga con cada paso, y al solicitar uno se comprueba otra vez.
 */
export async function proponerDominios(a: AltaRow): Promise<Propuesta[]> {
  asegurarAbierta(a);
  if (!puedePedirNuevo(a)) return [];
  const ahora = Date.now();
  for (const [id, p] of propuestasGuardadas) if (p.hasta <= ahora) propuestasGuardadas.delete(id);
  const guardada = propuestasGuardadas.get(a.id);
  if (guardada) return guardada.lista;
  const lista = buscarPropuestas(a);
  propuestasGuardadas.set(a.id, { hasta: ahora + PROPUESTAS_MS, lista });
  // Un fallo se guarda solo un minuto: recargar la página no repite las consultas al registrador.
  lista.catch(() => propuestasGuardadas.set(a.id, { hasta: Date.now() + PROPUESTAS_FALLO_MS, lista }));
  return lista;
}

async function buscarPropuestas(a: AltaRow): Promise<Propuesta[]> {
  const { nombre, zona } = negocioParaNombres(a);
  const seOfrece = (d: string) => {
    const ext = extensionDe(d);
    return !!ext && registradorConfigurado(ext) && !!precioDominio(a, ext);
  };
  const disp = await comprobarDominios(candidatosDominio(nombre, zona).filter(seOfrece).slice(0, MAX_COMPROBADAS));
  const libres = elegirOpciones(disp.filter((d) => !d.premium), topeDominioCents()).filter((o) => o.sobrecosteCents === 0);
  if (libres.length === 0 && disp.some((d) => d.motivo === 'error')) throw new RegistradorError('No se ha podido comprobar la disponibilidad de los nombres.', 'red', true);
  return libres.slice(0, MAX_PROPUESTAS).map((o) => ({ dominio: o.dominio, extension: o.extension, ...precioDominio(a, o.extension)! }));
}

/**
 * El cliente no tiene dominio (o prefiere uno nuevo): presupuesto al precio del
 * catálogo de la terminación elegida. Con `nombre`, el presupuesto lo lleva
 * escrito y ese es el que se registra al cobrarlo.
 */
export async function pedirDominioNuevo(a: AltaRow, extension: ExtensionDominio | null = null, nombre: string | null = null): Promise<{ alta: AltaRow; presupuestoUrl: string | null }> {
  asegurarAbierta(a);
  a = haVuelto(a);
  if (a.modo === 'nuevo' || a.extra_quote_id) throw new AltaError(409, 'ya_elegido', 'El dominio nuevo ya está solicitado.');
  if (!puedePedirNuevo(a)) throw new AltaError(409, 'ya_elegido', 'En este momento no se puede cambiar el dominio.');
  if (a.tipo === 'tienda') {
    // Sin decir otra, la que va en su precio.
    extension = (nombre && extensionDe(normalizarDominio(nombre) ?? '')) || extension || 'es';
    if (!precioDominio(a, extension)) throw new AltaError(400, 'otra_extension', 'Tu tienda incluye un dominio .es. Elige un nombre terminado en .es.');
  }
  let pedido: string | null = null;
  if (nombre) {
    const c = await comprobarNombre(a, nombre);
    if (!c.libre || c.precioCents == null) throw new AltaError(409, 'dominio_ocupado', `${c.dominio} ya no está disponible. Elige otro nombre.`);
    // Su precio no es el del catálogo (o es premium, y el de renovarlo no se sabe): no se cobra uno para pedir después la diferencia.
    if (c.sobrecosteCents > 0 || c.premium) throw new AltaError(409, 'dominio_caro', `${c.dominio} tiene un precio superior al habitual. Elige otro nombre.`);
    pedido = c.dominio;
    extension = extensionDe(pedido);
  }
  const productos = listProducts(false);
  if (!extension && !productoDominio(productos, null) && preciosDominio(productos).length > 0) {
    throw new AltaError(400, 'falta_extension', 'Elige si el dominio termina en .es o en .com.');
  }
  const producto = productoDominio(productos, extension);
  if (!producto) {
    avisarSinRegistrador(a, `El cliente solicita ${pedido ?? 'un dominio nuevo'} y el catálogo no tiene un producto activo con el que cobrarlo.`);
    throw new AltaError(503, 'registrador_no_configurado', 'Ahora mismo no se puede ofrecer un dominio nuevo. Te escribiremos en breve.');
  }
  if (a.tipo === 'tienda' && !ventaCobrada(a)) {
    avisarSinRegistrador(a, `El cliente solicita ${pedido ?? `un dominio .${extension}`} para su tienda y la factura de la tienda no está cobrada.`);
    throw new AltaError(503, 'registrador_no_configurado', 'Ahora mismo no se puede registrar tu dominio. Te escribiremos en breve.');
  }
  if (a.tipo === 'tienda' && extension === 'es') return pedirDominioIncluido(a, producto, pedido);
  const unitCents = a.tipo === 'tienda' ? precioDominio(a, extension!)!.priceCents : producto.price_cents;
  const pagada = (parseProvision(producto.provision) as { extension?: ExtensionDominio }).extension ?? null;
  // Reserva atómica, como al elegir un nombre: dos pulsaciones no crean dos presupuestos.
  // El dominio propio anterior deja de contar: el correo irá en el nuevo.
  const reservada = negocioRun(
    `UPDATE altas_web SET modo = 'nuevo', extension = ?, dominio_pedido = ?, dominio = NULL, mail_domain_id = NULL, estado_dns = NULL, estado = 'esperando_pago_extra',
            siguiente_at = NULL, recordatorio_at = NULL, recordatorios = 0, updated_at = ?
      WHERE id = ? AND modo <> 'nuevo' AND extra_quote_id IS NULL AND fase = 'preparar' AND estado IN ('esperando_dominio', 'esperando_dns')`,
    pagada,
    pedido,
    Date.now(),
    a.id,
  );
  if (reservada !== 1) throw new AltaError(409, 'ya_elegido', 'El dominio nuevo ya está solicitado.');
  actualizar(a.id, olvidarServidores(a));
  const extra = await conReserva(a, () => presupuestoExtra(getAlta(a.id)!, { label: pedido ? `Dominio ${pedido}` : producto.name, unitCents }, a.tipo === 'tienda'));
  evento(a.id, 'pago_extra', `El cliente solicita ${pedido ?? 'un dominio nuevo'}: enviado su presupuesto.`);
  return { alta: getAlta(a.id)!, presupuestoUrl: extra.url };
}

/**
 * El dominio .es que lleva la tienda en su precio: no hay nada más que pagar, así
 * que se registra en cuanto haya nombre. Su cuota, a 0 €, es la que renueva el dominio.
 */
async function pedirDominioIncluido(a: AltaRow, producto: ProductRow, pedido: string | null): Promise<{ alta: AltaRow; presupuestoUrl: null }> {
  const ahora = Date.now();
  const reservada = transaction(() => {
    const n = negocioRun(
      `UPDATE altas_web SET modo = 'nuevo', extension = 'es', dominio_pedido = ?, dominio = NULL, mail_domain_id = NULL, estado_dns = NULL, estado = 'esperando_dominio', opciones = '[]',
              siguiente_at = ?, recordatorio_at = NULL, recordatorios = 0, fase_at = ?, updated_at = ?
        WHERE id = ? AND modo <> 'nuevo' AND extra_quote_id IS NULL AND fase = 'preparar' AND estado IN ('esperando_dominio', 'esperando_dns')`,
      pedido,
      ahora,
      ahora,
      ahora,
      a.id,
    );
    if (n !== 1) return false;
    actualizar(a.id, olvidarServidores(a));
    createSubscription({
      workspace_id: a.workspace_id,
      product_id: producto.id,
      service_id: null,
      qty: 1,
      unit_cents: 0,
      currency: producto.currency,
      interval: 'yearly',
      status: 'active',
      anchor_day: getWorkspace(a.workspace_id)!.billing_day,
      // Como un dominio ya pagado al aceptar: el primer año no genera ninguna factura, ni siquiera de 0 €.
      started_at: sumarMeses(ahora, 12),
      cancelled_at: null,
    });
    evento(a.id, 'dominio_incluido', `El cliente solicita ${pedido ?? 'un dominio .es'}: va incluido en su tienda.`);
    return true;
  });
  if (!reservada) throw new AltaError(409, 'ya_elegido', 'El dominio nuevo ya está solicitado.');
  await avanzarAlta(a.id);
  return { alta: getAlta(a.id)!, presupuestoUrl: null };
}

// ---------------------------------------------------------------------------
// Administración
// ---------------------------------------------------------------------------

/** El único reintento que decide una persona del equipo: los demás salen de algo que hace el cliente. */
export const REINTENTO_DEL_PANEL = 'Reintento solicitado desde el panel.';

export async function reintentarAlta(altaId: string, motivo = REINTENTO_DEL_PANEL): Promise<AltaRow> {
  const a = getAlta(altaId);
  if (!a) throw new AltaError(404, 'not_found', 'El alta no existe.');
  asegurarAbierta(a);
  const ahora = Date.now();
  // Parada porque el cliente no contestó: se le escribe otra vez y tiene otro plazo. Sin esto, la pasada siguiente
  // la devolvía a «atención» sin que él lo supiera.
  const sinRespuesta = paradaSinRespuesta(a);
  if (a.estado === 'atencion') {
    actualizar(a.id, { estado: pasoQueToca(a), intentos: 0, siguiente_at: ahora, ...(sinRespuesta ? { fase_at: ahora, recordatorios: 0, recordatorio_at: ahora } : {}) });
    resolveAlertsByDedupe(claveAlerta(a.id));
  } else {
    actualizar(a.id, { intentos: 0, siguiente_at: Date.now(), ...(a.estado === 'publicando' ? { publicando_at: Date.now() } : {}) });
  }
  cerrarRetraso(a.id);
  evento(a.id, 'reintento_manual', motivo);
  await avanzarAlta(a.id);
  if (sinRespuesta) {
    const fila = getAlta(a.id)!;
    // Si el paso ya le ha escrito por otra cosa, `recordatorio_at` ha cambiado y no se le envían dos.
    if (fila.recordatorio_at === ahora) {
      await recordarAlCliente(fila).then(
        () => evento(a.id, 'recordatorio', 'Nuevo aviso enviado al cliente: dispone de otros 14 días.'),
        () => evento(a.id, 'recordatorio', 'No se ha podido escribir al cliente: recibirá un recordatorio en los próximos días.'),
      );
    }
  }
  return getAlta(a.id)!;
}

export function cancelarAlta(altaId: string): AltaRow {
  const a = getAlta(altaId);
  if (!a) throw new AltaError(404, 'not_found', 'El alta no existe.');
  if (a.estado === 'hecho' || a.estado === 'cancelada') throw new AltaError(409, 'alta_cerrada', 'Esta alta ya está cerrada.');
  evento(a.id, 'cancelada', 'Alta cancelada desde el panel. No se ha borrado nada de lo creado.');
  cerrarRetraso(a.id);
  resolveAlertsByDedupe(claveAlerta(a.id));
  retirarPresupuestoBuzones(a);
  return actualizar(a.id, { ...(a.servidores_at === null ? olvidarServidores(a) : {}), estado: 'cancelada', siguiente_at: null });
}

/** Anota dónde están las fotografías que llegaron por correo o por WhatsApp, para no volver a pedirlas. Vacío, lo quita. */
export function anotarContenidosRecibidos(altaId: string, donde: string): AltaRow {
  const a = getAlta(altaId);
  if (!a) throw new AltaError(404, 'not_found', 'El alta no existe.');
  if (a.tipo !== 'web' || a.estado === 'hecho' || a.estado === 'cancelada') throw new AltaError(409, 'alta_cerrada', 'La web de esta alta no está en curso.');
  if ((a.contenidos_donde ?? '') === donde) return a;
  evento(a.id, 'contenidos', donde ? `Consta que las fotografías ya se han recibido: ${donde}.` : 'Se ha retirado la nota de que las fotografías ya se han recibido.');
  return actualizar(a.id, { contenidos_donde: donde || null });
}

/** El cliente no quiere el correo de primeros pasos, o cambia de idea antes de que toque. */
export function elegirPrimerosPasos(altaId: string, enviarlo: boolean): AltaRow {
  const a = getAlta(altaId);
  if (!a) throw new AltaError(404, 'not_found', 'El alta no existe.');
  if (a.primeros_pasos === 'enviado' || a.primeros_pasos === 'omitido') throw new AltaError(409, 'primeros_pasos_cerrado', 'El plazo de este correo ya ha terminado.');
  evento(a.id, 'primeros_pasos', enviarlo ? 'Se enviará el correo de primeros pasos.' : 'No se enviará el correo de primeros pasos.');
  return actualizar(a.id, { primeros_pasos: enviarlo ? null : 'no_enviar' });
}

/**
 * Código de traslado: va por correo al cliente (el titular), nunca por la API.
 * El de Cloudflare se obtiene a mano en su panel, y el de un .es, en el de
 * Dondominio si su API no lo da.
 */
export async function enviarCodigoTraslado(altaId: string): Promise<{ enviado: boolean; motivo: 'enviado' | 'es_sin_codigo' | 'manual_cloudflare' | 'sin_dominio'; panelUrl?: string; dnssecRetirado?: true }> {
  const a = getAlta(altaId);
  if (!a) throw new AltaError(404, 'not_found', 'El alta no existe.');
  if (!a.dominio || !a.registrador) return { enviado: false, motivo: 'sin_dominio' };
  const r = await obtenerCodigoTraslado(a.dominio);
  if (r.motivo === 'no_registrado') return { enviado: false, motivo: 'sin_dominio' };
  // Con DNSSEC puesto, el dominio dejaría de funcionar en el proveedor nuevo.
  const conDnssec = await prepararSalidaDnssec(a.dominio);
  // Quien envíe el código a mano tiene que avisar también de la espera.
  const retirado = conDnssec ? { dnssecRetirado: true as const } : {};
  // Sin código no se escribe al titular: la administración lo pide en el panel de Dondominio.
  if (r.motivo === 'es_sin_codigo') return { enviado: false, motivo: 'es_sin_codigo', ...retirado };
  if (!r.codigo) {
    const panelUrl = panelRegistradorUrl(a.dominio);
    return { enviado: false, motivo: 'manual_cloudflare', ...(panelUrl ? { panelUrl } : {}), ...retirado };
  }
  const to = correoCliente(a);
  if (!to || !canSendMail()) throw new AltaError(503, 'sin_correo', 'No hay correo configurado o falta la dirección del cliente.');
  await sendBrandMail(correoCodigoTraslado({ to, saludo: saludoCliente(a), dominio: a.dominio, codigo: r.codigo, conDnssec, kind: 'alta_web', workspaceId: a.workspace_id }));
  evento(a.id, 'traslado', 'Enviado al titular el código de traslado.');
  return { enviado: true, motivo: 'enviado' };
}

// ---------------------------------------------------------------------------
// Vistas
// ---------------------------------------------------------------------------

const preparandoTienda = (a: AltaRow): boolean => a.tipo === 'tienda' && !a.web_at && ((a.estado === 'esperando_dns' && a.fase === 'cambiar') || a.estado === 'publicando');

export function vistaPortal(fila: AltaRow) {
  const a = comoLaVeElCliente(fila);
  const dns = estadoDnsDe(a);
  const activar = vistaActivarCorreo(a);
  const extra = extraPendiente(a);
  return {
    negocio: a.negocio,
    tipo: a.tipo,
    estado: a.estado,
    modo: a.modo,
    fase: a.fase,
    dominio: a.dominio,
    opciones: a.modo === 'nuevo' ? opcionesDe(a).map((o) => ({ dominio: o.dominio, precioCents: o.precioCents, sobrecosteCents: o.sobrecosteCents, extension: o.extension })) : [],
    // Con los servidores DNS aquí, los ponemos nosotros.
    registros: a.modo === 'propio' && !servidoresActivos(a) && !preparandoTienda(a) ? (dns?.registros ?? []) : [],
    /** Su tienda se está montando: todavía no tiene que hacer nada. */
    preparandoTienda: preparandoTienda(a),
    /** La empresa en la que se cambia su DNS, para enseñarle los pasos. */
    proveedor: a.modo === 'propio' ? (dns?.proveedor ?? null) : null,
    /** El dominio que ha escrito no existe todavía: se le dice, por si es un error, y puede continuar. */
    dominioSinRegistrar: a.modo === 'propio' && a.fase === 'preparar' && !servidoresActivos(a) && dns?.sinRegistrar === true,
    /** La otra vía: cambiar los servidores DNS. null = no se ofrece. */
    servidores: vistaServidores(a, dns?.proveedor ?? null),
    /** Cobrada y en preparación: la estamos revisando antes de publicarla. */
    enRevision: esperaRevision(a),
    /** Su web antes de publicarla. */
    maquetaUrl: a.tipo === 'web' && a.estado !== 'hecho' ? maquetaPublica(a) : null,
    puedeElegir: a.estado === 'esperando_dominio' && a.modo === 'nuevo' && !a.dominio && !a.dominio_pedido,
    /** Al elegir el dominio indica también sus direcciones (`buzones` en `/elegir`): estos son los nombres propuestos, sin el dominio. */
    direccionesAlElegir: a.modo === 'nuevo' && !a.dominio ? (buzonesPedidos(a) ?? [BUZON_POR_DEFECTO]) : null,
    // Lo que hay que pedirle antes de elegir (o para seguir, si se detuvo por eso).
    faltaTitular: faltaTitular(a),
    puedeIndicarPropio: a.estado === 'esperando_dominio' && a.modo === 'pendiente',
    /** Escribió mal su dominio y todavía se puede cambiar (la misma ruta, `/propio`). */
    puedeCorregirDominio: puedeCorregirDominio(a),
    puedeIndicarBuzones: puedeIndicarBuzones(a),
    puedePedirNuevo: puedePedirNuevo(a),
    /** El nombre que ha solicitado y todavía no se ha registrado. */
    dominioPedido: a.dominio_pedido,
    /** El nombre que eligió y se ha perdido antes de comprarlo: se le explica por qué vuelve a elegir. */
    nombrePerdido: nombrePerdido(a)?.nombre ?? null,
    /** Parada por algo que no depende de él: la administración ya está avisada. */
    retrasada: a.estado !== 'atencion' && retrasoNuestro(a),
    extension: a.extension,
    preciosDominio: puedePedirNuevo(a) ? preciosPara(a) : [],
    // Las direcciones: las creadas o, antes, las que ha indicado el cliente.
    buzones: buzonesCreados(a).length > 0 ? buzonesCreados(a).map((b) => b.email) : a.dominio ? (buzonesPedidos(a) ?? []).map((n) => `${n}@${a.dominio}`) : [],
    buzonesMax: a.buzones_max,
    /** Lo que ha contestado sobre su correo anterior; null = falta preguntárselo. */
    correoPrevio: a.correo_previo,
    /** El precio de un buzón más, para quien utiliza más direcciones de las contratadas. */
    buzonAdicional: puedeIndicarBuzones(a) ? vistaBuzonAdicional(a) : null,
    buzonesEnEspera: vistaBuzonesEnEspera(a),
    correoFuera: a.correo_fuera_at !== null,
    /** Sus buzones ya creados, si falta la contraseña de cada uno (`altaactivar.ts`) y si ya les llega el correo: la web puede tardar días más. */
    activarCorreo: activar && { ...activar, recibe: a.estado === 'hecho' || dns?.correo === true },
    presupuestoUrl: extra ? quotePublicUrl(extra) : null,
    topeCents: topeDominioCents(),
    aviso: puedeConfirmarAviso(a) ? vistaAviso(a) : null,
    /** El contrato terminó con el alta a medias: no se le pide nada más. */
    contratoTerminado: false,
    ...(a.estado !== 'hecho' && detenidaPorFin(a) ? ALTA_DETENIDA : {}),
  };
}

/** Lo que ve el cliente de un alta detenida: la web ya sabe enseñar una cancelada. */
const ALTA_DETENIDA = {
  estado: 'cancelada' as const,
  opciones: [],
  registros: [],
  preparandoTienda: false,
  servidores: null,
  maquetaUrl: null,
  puedeElegir: false,
  direccionesAlElegir: null,
  faltaTitular: [],
  puedeIndicarPropio: false,
  puedeCorregirDominio: false,
  puedeIndicarBuzones: false,
  puedePedirNuevo: false,
  dominioPedido: null,
  nombrePerdido: null,
  retrasada: false,
  preciosDominio: [],
  presupuestoUrl: null,
  aviso: null,
  activarCorreo: null,
  contratoTerminado: true,
};

/** Lo que revisa el cliente antes de publicar: sus datos, si es una sociedad y el texto completo. */
function vistaAviso(a: AltaRow) {
  const d = datosAviso(a);
  return {
    /** La web como se publicará: se revisa, y se piden sus ajustes, antes de confirmar. */
    maquetaUrl: maquetaPublica(a),
    confirmado: !!avisoConfirmado(a),
    titular: d.titular,
    nif: d.nif,
    domicilio: d.domicilio,
    sociedad: esPersonaJuridica(d.nif),
    registro: d.registro,
    registrales: d.registrales,
    sinRegistro: d.sinRegistro,
    autorizacion: d.autorizacion,
    profesion: d.profesion,
    secciones: seccionesAviso(d, { visitas: CUENTA_VISITAS }),
  };
}

export function vistaAdmin(a: AltaRow, conDetalle = false) {
  const ws = getWorkspace(a.workspace_id);
  const q = getQuote(a.quote_id);
  const base = {
    id: a.id,
    workspaceId: a.workspace_id,
    workspaceName: ws?.name ?? '',
    quoteId: a.quote_id,
    quoteNumber: q?.number ?? '',
    negocio: a.negocio,
    tipo: a.tipo,
    estado: a.estado,
    modo: a.modo,
    fase: a.fase,
    dominio: a.dominio,
    registrador: a.registrador,
    createdAt: a.created_at,
    updatedAt: a.updated_at,
    ultimoError: a.ultimo_error,
    /** La web está cobrada y sin publicar hasta que conste su revisión completa. */
    esperaRevision: esperaRevision(a),
    revisadaAt: a.revisada_at,
    revisadaPor: a.revisada_por,
    /** Web sin publicar y sin maqueta: no se puede revisar hasta asignarla. */
    faltaMaqueta: puedeAsignarMaqueta(a) && sinMaqueta(a),
  };
  if (!conDetalle) return base;
  return {
    ...base,
    opciones: opcionesDe(a),
    registros: estadoDnsDe(a)?.registros ?? [],
    buzon: a.buzon,
    buzones: buzonesCreados(a).map((b) => b.email),
    buzonesPedidos: buzonesPedidos(a) ?? [],
    buzonesMax: a.buzones_max,
    /** La web espera a que el cliente revise su aviso legal. */
    faltaAviso: faltaAviso(a),
    maquetaUrl: a.tipo === 'web' ? maquetaPublica(a) : null,
    propuestaSlug: a.tipo === 'web' ? a.propuesta_slug : null,
    /** Web sin publicar: la maqueta se puede asignar o cambiar. */
    puedeAsignarMaqueta: puedeAsignarMaqueta(a),
    maquetas: puedeAsignarMaqueta(a) ? maquetasDisponibles(a) : [],
    primerosPasos: a.primeros_pasos ?? 'pendiente',
    contenidosDonde: a.contenidos_donde,
    eventos: eventosDeAlta(a.id),
  };
}

// ---------------------------------------------------------------------------
// Correos al cliente (de tú)
// ---------------------------------------------------------------------------

function fmtEur(cents: number): string {
  return `${new Intl.NumberFormat('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(cents / 100)}\u00a0€`;
}

interface CorreoAlta {
  subject: string;
  label: string;
  preheader: string;
  heading: string;
  paragraphs: string[];
  action?: { label: string; url: string };
  choices?: BrandMail['choices'];
  enlace?: { label: string; url: string };
  details?: { label: string; value: string }[];
  footnote?: string;
  showUrl?: boolean;
}

/** Identifica únicamente enlaces al token de esta alta (con cualquier paso, opción o fragmento).
 *  No depende del portal configurado ahora ni de poder descifrar el token. */
function enlaceDeEstaAlta(a: AltaRow, url: string): boolean {
  try {
    const token = new URL(url).pathname.match(/\/dominio\/([A-Za-z0-9_-]{43})\/?$/)?.[1];
    return !!token && hashToken(token) === a.token_hash;
  } catch {
    return false;
  }
}

export async function enviar(a: AltaRow, correo: CorreoAlta, clave: string): Promise<boolean> {
  const to = correoCliente(a);
  if (!to || !canSendMail()) {
    eventoSinRepetir(a.id, 'correo_no_enviado', `No se ha enviado «${correo.subject}»: no hay correo configurado o falta la dirección del cliente.`);
    return false;
  }
  // La misma clave en los primeros intentos: si el correo salió y se perdió la
  // respuesta, no se duplica. Después cambia, porque Mailway repite durante un día
  // el resultado de una clave, también cuando fue un fallo.
  const ronda = Math.floor(a.intentos / INTENTOS_AVISO);
  const caducado = enlaceCaducado(a, Date.now());
  const ayuda = caducado ? portalPublicUrl() : '';
  // El correo puede haberse compuesto justo antes de superar su plazo. En el
  // último punto común antes del envío se retiran solo los enlaces a esta alta,
  // no una URL de presupuesto, de pago, de ayuda o de la propia web.
  const retirarAction = caducado && !!correo.action && enlaceDeEstaAlta(a, correo.action.url);
  const retirarEnlace = caducado && !!correo.enlace && enlaceDeEstaAlta(a, correo.enlace.url);
  const action = retirarAction ? undefined : correo.action;
  const choices = caducado ? correo.choices?.filter((c) => !enlaceDeEstaAlta(a, c.url)) : correo.choices;
  const recuperar = caducado
    ? 'El enlace de puesta en marcha ha caducado. Si queda alguna gestión pendiente, solicita ayuda desde el Área de clientes o responde a este correo.'
    : '';
  const r = await sendBrandMail({
    to,
    ...correo,
    action: action ?? (caducado && ayuda ? { label: 'Solicitar ayuda', url: `${ayuda}/clientes/solicitudes` } : undefined),
    choices,
    enlace: retirarEnlace ? undefined : correo.enlace,
    showUrl: retirarAction ? false : correo.showUrl,
    paragraphs: [saludoCliente(a), ...(recuperar ? [recuperar] : []), ...correo.paragraphs],
    subject: `${correo.subject} [${referenciaAlta(a)}]`,
    replyTo: buzonRespuestas() ?? undefined,
    kind: 'alta_web',
    workspaceId: a.workspace_id,
    idempotencyKey: `${a.id}:${clave}${ronda > 0 ? `:i${ronda}` : ''}`,
  });
  if (!r.ok) {
    eventoSinRepetir(a.id, 'correo_no_enviado', `No se ha podido enviar «${correo.subject}»: ${r.error}`);
    return false;
  }
  evento(a.id, 'correo', `Enviado «${correo.subject}».`);
  return true;
}

/**
 * Un correo sin el que el cliente no puede seguir (su enlace, los registros o la
 * configuración del buzón): si no sale, el paso no cuenta como hecho y se repite.
 */
async function enviarImprescindible(a: AltaRow, correo: CorreoAlta, clave: string): Promise<void> {
  if (await enviar(a, correo, clave)) return;
  throw new FalloPaso(`No se ha podido enviar al cliente el correo «${correo.subject}».`, !!correoCliente(a));
}

const FRASE_AVISO = 'En la misma página, revisa la web y su «Aviso legal y privacidad»: contiene tus datos como titular y se publica en tu nombre.';
/** Condiciones del presupuesto, punto 2. Confirmar el aviso publica la web: los ajustes se piden antes. */
const RONDA_AJUSTES = 'El precio incluye una ronda de ajustes de textos, fotografías y horario antes de publicar. Para solicitar cambios, responde a este correo con una sola lista. Confirma el aviso legal cuando los cambios estén hechos.';

/** La web solo espera a que el cliente revise su aviso legal. */
async function correoAviso(a: AltaRow, recordatorio: boolean): Promise<void> {
  const maqueta = maquetaPublica(a);
  const enlace = enlaceAlta(a);
  await enviarImprescindible(
    a,
    {
      subject: `${recordatorio ? 'Recordatorio: ' : ''}Revisa tu web antes de la publicación`,
      label: 'Web',
      preheader: 'El último paso antes de publicar tu web.',
      heading: 'Revisa tu web antes de la publicación',
      paragraphs: [
        maqueta ? `Tu web está preparada. Puedes verla en ${maqueta}` : 'Tu web está preparada. Revisa sus textos, sus fotografías y el horario.',
        RONDA_AJUSTES,
        'Revisa también la página «Aviso legal y privacidad»: contiene tus datos como titular de la web y se publica en tu nombre. La ley exige estos datos. Cuando confirmes el aviso legal y terminemos de revisar la web, la publicaremos.',
      ],
      details: [{ label: 'Negocio', value: a.negocio }, ...(a.dominio ? [{ label: 'Web', value: a.dominio }] : [])],
      action: enlace ? { label: 'Revisar y confirmar', url: `${enlace}?paso=aviso#paso` } : undefined,
    },
    `aviso:${a.recordatorios}`,
  );
}

/** Un presupuesto sin importe inicial no tiene factura: no hay ningún pago que agradecer. */
const conPago = (a: AltaRow): boolean => [a.quote_id, a.extra_quote_id].some((id) => id && getQuote(id)?.deposit_invoice_id);
const recibido = (a: AltaRow): string => (conPago(a) ? 'Hemos recibido tu pago.' : 'Has aceptado el presupuesto.');

async function correoEleccion(a: AltaRow, recordatorio: boolean): Promise<void> {
  const enlace = enlaceAlta(a);
  const pre = recordatorio ? 'Recordatorio: ' : '';
  if (a.modo === 'nuevo' && a.dominio_pedido) {
    const faltan = faltaTitular(a).map((f) => (f === 'telefono' ? 'un teléfono' : 'tu domicilio completo')).join(' y ');
    await enviarImprescindible(
      a,
      {
        subject: `${pre}Completa los datos de ${a.dominio_pedido}`,
        label: 'Dominio',
        preheader: 'Es obligatorio para registrar el dominio a tu nombre.',
        heading: 'Completa los datos del titular',
        paragraphs: [`${recibido(a)} Para registrar ${a.dominio_pedido} a tu nombre, necesitamos ${faltan}.`],
        details: [{ label: 'Dominio', value: a.dominio_pedido }],
        action: enlace ? { label: 'Completar los datos', url: enlace } : undefined,
      },
      `titular:${a.recordatorios}`,
    );
    return;
  }
  if (a.modo === 'nuevo') {
    const suyo = loSuyo(a);
    const publicar = a.tipo === 'correo' ? '' : `publicar tu ${suyo} y `;
    const opciones = opcionesDe(a);
    const faltan = faltaTitular(a);
    // Una respuesta por correo no basta si antes hay que completar datos en la página.
    const respuestas = faltan.length === 0 && buzonRespuestas();
    const perdido = nombrePerdido(a);
    const pago = perdido
      // Las condiciones le dejan elegir otro o pedir la devolución: se ofrecen siempre las dos (Legal, 22-12-2026).
      ? `El dominio que elegiste, ${perdido.nombre}, ${perdido.motivo}. No se ha comprado. Puedes elegir otro, y el importe que ya has pagado se aplicará a él, o ${supportEmail() ? `escribirnos a ${supportEmail()}` : 'responder a este correo'} para que te devolvamos el importe del dominio.`
      : recibido(a);
    const vuelta = vueltasDeEleccion(a);
    const titulo = perdido ? `Elige otro dominio para tu ${suyo}` : `Elige el nombre de tu ${a.tipo === 'correo' ? 'dominio' : suyo}`;
    await enviarImprescindible(
      a,
      {
        subject: `${pre}${titulo}`,
        label: 'Dominio',
        preheader: opciones.length > 0 ? `Elige la dirección de tu ${suyo} entre los nombres disponibles.` : `Escribe la dirección que quieres para tu ${suyo}.`,
        heading: titulo,
        paragraphs: [
          ...(opciones.length === 0
            ? [
                `${pago} Para ${publicar}crear tu correo profesional, necesitamos que elijas un nombre de dominio.`,
                enlace ? 'Los nombres más parecidos al de tu negocio no están disponibles. Escribe el que prefieras en la página de tu alta y comprueba si está disponible.' : 'Los nombres más parecidos al de tu negocio no están disponibles. Solicita ayuda para revisar otras opciones.',
              ]
            : [
                `${pago} Para ${publicar}crear tu correo profesional, elige la dirección que prefieras entre estos nombres, cuya disponibilidad hemos comprobado.`,
                enlace ? (respuestas ? 'Pulsa el botón del nombre que prefieras o responde a este correo con su número.' : 'Pulsa el botón del nombre que prefieras.') : 'Solicita ayuda para continuar con la elección.',
              ]),
          ...(enlace && faltan.length > 0
            ? [`Antes de elegir, la página te solicitará ${faltan.map((f) => (f === 'telefono' ? 'un teléfono' : 'tu domicilio completo')).join(' y ')}: es obligatorio para registrar el dominio a tu nombre.`]
            : []),
          ...(enlace && opciones.length > 0 ? ['Si prefieres otro nombre, puedes comprobar su disponibilidad en la página de tu alta.'] : []),
        ],
        details: [{ label: 'Negocio', value: a.negocio }],
        choices: opciones
          .map((o, i) => ({
            label: `${i + 1}. ${o.dominio}`,
            url: enlaceAlta(a, o.dominio) ?? '',
            detalle: o.sobrecosteCents > 0 ? `+${fmtEur(o.sobrecosteCents)} + IVA` : undefined,
            boton: 'Elegir',
          }))
          .filter((c) => c.url),
        action: enlace ? { label: 'Gestionar dominio', url: enlace } : undefined,
        footnote: a.tipo === 'web' && faltaAviso(a) ? `El dominio se registra a tu nombre en cuanto lo elijas. ${FRASE_AVISO}` : 'El dominio se registra a tu nombre en cuanto lo elijas.',
      },
      `eleccion:${a.recordatorios}${vuelta > 0 ? `:v${vuelta}` : ''}`,
    );
    return;
  }
  if (a.tipo === 'correo') {
    await enviarImprescindible(
      a,
      {
        subject: `${pre}Indica el dominio de tu correo`,
        label: 'Correo',
        preheader: 'El primer paso para activar tu correo profesional.',
        heading: 'Indica el dominio de tu correo',
        paragraphs: [
          `${recibido(a)} Indica en qué dominio utilizarás tu correo, como tunegocio.es. Si no tienes, puedes solicitar uno nuevo.`,
          'Este paso no cambia nada en tu dominio ni en el correo que ya tengas.',
        ],
        details: [{ label: 'Negocio', value: a.negocio }],
        action: enlace ? { label: 'Gestionar dominio', url: enlace } : undefined,
      },
      `pregunta:${a.recordatorios}`,
    );
    return;
  }
  await enviarImprescindible(
    a,
    {
      subject: `${pre}¿Tienes ya un dominio para tu ${loSuyo(a)}?`,
      label: 'Dominio',
      preheader: `Indica en qué dirección se publicará tu ${loSuyo(a)}.`,
      heading: '¿Tienes ya un dominio?',
      paragraphs: [
        `${recibido(a)} Falta la dirección de tu ${loSuyo(a)} y de tu correo.`,
        a.tipo === 'tienda'
          ? 'Si ya tienes un dominio, como tunegocio.es, indícalo. Si no, registraremos a tu nombre el dominio .es que incluye tu tienda.'
          : 'Si ya tienes un dominio, como tunegocio.es, indícalo. Si no, podemos registrar uno a tu nombre.',
      ],
      details: [{ label: 'Negocio', value: a.negocio }],
      action: enlace ? { label: 'Gestionar dominio', url: enlace } : undefined,
    },
    `pregunta:${a.recordatorios}`,
  );
}

/** «A TXT _mailway.sunegocio.es»: los registros que faltan, para la tabla del correo. */
function filasDeRegistros(dns: EstadoDns): { label: string; value: string }[] {
  const pendientes = dns.registros.filter((r) => !r.listo);
  return (pendientes.length > 0 ? pendientes : dns.registros).map((r) => ({
    label: `${r.tipo} ${r.nombre}${r.sustituye ? ' (sustituye al actual)' : ''}`,
    value: `${r.prioridad != null ? `${r.prioridad} ` : ''}${r.valor}`,
  }));
}

/**
 * Dominio propio. Antes de tener los buzones: los registros que no tocan su
 * correo, la pregunta por sus direcciones y el aviso del MX. Después: los
 * registros del correo, con lo que supone cambiarlos. Texto revisado por Legal.
 */
async function correoRegistros(a: AltaRow, dns: EstadoDns, recordatorio: boolean): Promise<void> {
  const enlace = enlaceAlta(a);
  const pre = recordatorio ? 'Recordatorio: ' : '';
  const conWeb = a.tipo === 'web';
  const conTienda = a.tipo === 'tienda';
  if (servidoresActivos(a)) return correoConServidores(a, pre);
  // Con los que faltan por contratar, lo que espera es su presupuesto, que ya tiene sus propios avisos.
  if (buzonesEnEspera(a).length > 0) return;
  if (a.fase === 'preparar') {
    const faltanDirecciones = !buzonesPedidos(a);
    const servidores = vistaServidores(a, dns.proveedor ?? null);
    const paso = `**${faltanDirecciones ? '2. ' : ''}Conecta el dominio.**`;
    // Los datos técnicos quedan en la página (con su mensaje para quien lleve el dominio); sin enlace, van aquí.
    const conectar = servidores
      ? `${paso} Solo es necesario cambiar sus dos servidores DNS en la empresa donde contrataste el dominio. El dominio sigue siendo tuyo y en esa empresa. ${enlace ? 'Pulsa el botón y verás los pasos.' : 'Solicita ayuda para completar este paso.'}`
      : !enlace
        ? `${paso} Añade los datos que aparecen abajo en la empresa donde contrataste el dominio. No afectan a tu correo.`
        : conWeb && !webLista(a)
          ? `${paso} Revisa el aviso legal de tu web: contiene tus datos como titular y se publica en tu nombre. En la misma página verás el dato que debes añadir en la empresa donde contrataste el dominio. No afecta a tu web ni a tu correo. Cuando lo confirmemos, te daremos lo necesario para publicar la web nueva.`
          : conWeb
            ? `${paso} Pulsa el botón y verás los datos que debes añadir en la empresa donde contrataste el dominio. Así se publicará la web nueva en lugar de la actual. No afecta a tu correo.`
            : `${paso} Pulsa el botón y verás los datos que debes añadir en la empresa donde contrataste el dominio. No afecta a tu web ni a tu correo.`;
    await enviarImprescindible(
      a,
      {
        subject: `${pre}Conecta el dominio ${a.dominio}`,
        label: 'Dominio',
        preheader: faltanDirecciones ? 'Dos pasos: tus direcciones de correo y la conexión del dominio.' : 'Falta conectar tu dominio.',
        heading: 'Conecta tu dominio',
        paragraphs: [
          ...(faltanDirecciones ? [`**1. Indica tus direcciones de correo.** Las que ya utilizas con ${a.dominio} o, si no tienes ninguna, las que quieras.`] : []),
          conectar,
          // Solo a quien puede tener correo: a los demás les hablaría de algo que no tienen.
          ...(a.correo_previo === 'no' ? [] : ['Si ya recibes correo en este dominio, seguirás recibiéndolo en tu proveedor actual hasta que confirmes el cambio.']),
          'Si otra persona gestiona tu dominio, en la página encontrarás un mensaje preparado para esa persona. No le reenvíes este correo: el botón es personal y da acceso a los datos de tu alta.',
          LO_CONFIGURAMOS,
        ],
        details: [{ label: 'Dominio', value: a.dominio ?? '' }, ...(servidores ? servidores.nameServers.map((n, k) => ({ label: `Servidor DNS ${k + 1}`, value: n })) : enlace ? [] : filasDeRegistros(dns))],
        action: enlace ? { label: 'Continuar', url: enlace } : undefined,
      },
      `preparar:${a.fase_at ?? 0}:${a.recordatorios}${webLista(a) ? ':web' : ''}`,
    );
    return;
  }
  const clave = a.tipo !== 'correo' && webLista(a) ? ':web' : '';
  if (dns.correo && a.tipo !== 'correo') {
    await enviarImprescindible(
      a,
      {
        subject: `${pre}Publica tu ${loSuyo(a)} en ${a.dominio}`,
        label: conTienda ? 'Tienda' : 'Web',
        preheader: `Los registros que faltan para publicar tu ${loSuyo(a)}.`,
        heading: `Publica tu ${loSuyo(a)}`,
        paragraphs: [
          `Tu correo ya está activo. ${faltaContrasena(a) ? 'Crea su contraseña en la misma página. ' : ''}Para publicar ${conTienda ? 'la tienda' : 'la web nueva'} en ${a.dominio}, añade los registros que aparecen abajo en el panel de tu proveedor de dominio. Sustituyen a la web que tengas ahora y no afectan a tu correo.`,
        ],
        details: [{ label: 'Dominio', value: a.dominio ?? '' }, ...filasDeRegistros(dns)],
        action: enlace ? { label: 'Gestionar dominio', url: enlace } : undefined,
      },
      `publicar:${a.recordatorios}`,
    );
    return;
  }
  await enviarImprescindible(
    a,
    {
      subject: conTienda ? `${pre}Publica tu tienda y activa el correo de ${a.dominio}` : `${pre}Activa el correo de ${a.dominio}`,
      label: conTienda ? 'Tienda' : 'Correo',
      preheader: conTienda ? 'Tu tienda está montada. Falta conectar tu dominio.' : preparados(a),
      heading: conTienda ? 'Publica tu tienda' : 'Activa tu correo',
      paragraphs: [
        ...(conTienda ? [`Tu tienda ya está preparada. Para publicarla en ${a.dominio}, falta conectar el dominio. Si ya tienes una web en ese dominio, la tienda la sustituirá cuando añadas los registros.`] : []),
        `${preparados(a)} ${enlace ? 'Pulsa el botón: verás los registros que tienes que añadir en tu proveedor de dominio y, después, crearás tu contraseña.' : 'Solicita ayuda para completar la activación del correo.'}`,
        ...(a.correo_previo === 'no' ? [] : [HASTA_EL_CAMBIO]),
        ...avisosDeRegistros(dns),
        LO_CONFIGURAMOS,
      ],
      details: [{ label: 'Dominio', value: a.dominio ?? '' }],
      action: enlace ? { label: conTienda ? 'Conectar mi dominio' : 'Activar mi correo', url: `${enlace}?paso=conectar#paso` } : undefined,
    },
    `cambiar:${a.recordatorios}${clave}`,
  );
}

/** «Tu buzón info@… ya está creado.» */
function preparados(a: AltaRow): string {
  const buzones = buzonesCreados(a).map((b) => b.email);
  return buzones.length === 1 ? `Tu buzón ${buzones[0]} ya está creado.` : `Tus buzones ya están creados: ${buzones.join(', ')}.`;
}

const LO_CONFIGURAMOS = 'Si prefieres que hagamos la configuración contigo, responde a este correo.';

/** Lo que supone el cambio se le explica en la página, justo antes de confirmarlo (texto de Legal). */
const HASTA_EL_CAMBIO = 'Mientras no hagas el cambio, seguirás recibiendo el correo en tu proveedor actual.';

/** Con los servidores DNS aquí no hay registros que añadir: solo se le piden sus direcciones o que pase el correo. */
async function correoConServidores(a: AltaRow, pre: string): Promise<void> {
  const enlace = enlaceAlta(a);
  if (a.fase === 'preparar') {
    if (buzonesPedidos(a)) return;
    await enviarImprescindible(
      a,
      {
        subject: `${pre}Indica tus direcciones de ${a.dominio}`,
        label: 'Correo',
        preheader: 'Falta un dato para preparar tu correo.',
        heading: 'Indica tus direcciones',
        paragraphs: [`Escribe las direcciones que ya utilizas con ${a.dominio} o, si no tienes ninguna, las que quieras. Seguirás recibiendo el correo en tu proveedor actual hasta que confirmes el cambio.`],
        details: [{ label: 'Dominio', value: a.dominio ?? '' }],
        action: enlace ? { label: 'Indicar mis direcciones', url: enlace } : undefined,
      },
      `direcciones:${a.fase_at ?? 0}:${a.recordatorios}`,
    );
    return;
  }
  const falta = faltaPasarCorreo(a) && a.correo_fuera_at === null;
  // Un recordatorio de algo que ya no depende de él solo le confundiría.
  if (!falta && (pre || !faltaContrasena(a))) return;
  await enviarImprescindible(
    a,
    {
      subject: falta ? `${pre}Activa el correo de ${a.dominio}` : `Crea la contraseña de tu correo de ${a.dominio}`,
      label: 'Correo',
      preheader: preparados(a),
      heading: falta ? 'Activa tu correo' : 'Crea tu contraseña',
      paragraphs: falta
        ? [`${preparados(a)} ${enlace ? 'Pulsa el botón para empezar a recibir el correo en Nubimio y crear tu contraseña.' : 'Solicita ayuda para completar la activación del correo.'}`, HASTA_EL_CAMBIO]
        : [`${preparados(a)} ${buzonesCreados(a).length === 1 ? 'Crea su contraseña para empezar a utilizarlo.' : 'Crea sus contraseñas para empezar a utilizarlos.'}`],
      details: [{ label: 'Dominio', value: a.dominio ?? '' }],
      action: enlace ? { label: falta ? 'Activar mi correo' : 'Crear mi contraseña', url: `${enlace}?paso=activar#paso` } : undefined,
    },
    `cambiar-servidores:${a.recordatorios}`,
  );
}

const avisosDeRegistros = (dns: EstadoDns): string[] => dns.registros.flatMap((r) => (r.aviso ? [`**Registro ${r.tipo} de ${r.nombre}.** ${r.aviso}`] : []));

/** Ha cambiado los registros y queda uno que sobra: se le dice una vez, sin esperar al recordatorio. */
async function correoCorreccion(a: AltaRow, dns: EstadoDns): Promise<void> {
  if (negocioGet("SELECT 1 FROM altas_web_eventos WHERE alta_id = ? AND tipo = 'correccion' LIMIT 1", a.id)) return;
  const enlace = enlaceAlta(a);
  const enviado = await enviar(
    a,
    {
      subject: `Falta un cambio para activar el correo de ${a.dominio}`,
      label: 'Correo',
      preheader: 'Hay que eliminar un registro anterior de tu dominio.',
      heading: 'Falta un cambio en tu dominio',
      paragraphs: [
        `Hemos comprobado los registros de ${a.dominio}. Has añadido los nuevos, pero queda un registro anterior que impide activar el correo.`,
        ...avisosDeRegistros(dns),
        'Haz el cambio en el panel de la empresa en la que contrataste el dominio. Volveremos a comprobarlo automáticamente y te avisaremos cuando el correo esté activo.',
      ],
      details: [{ label: 'Dominio', value: a.dominio ?? '' }],
      action: enlace ? { label: 'Gestionar dominio', url: enlace } : undefined,
    },
    'corregir',
  );
  if (enviado) evento(a.id, 'correccion', `Avisado el cliente de que sobra un registro en ${a.dominio}.`);
}

/** Donde se solicita otro enlace para la contraseña de la tienda: el del correo caduca. */
const accesoTienda = (a: AltaRow): string => `https://${a.dominio}/wp-login.php?action=lostpassword`;

async function correoTerminada(a: AltaRow): Promise<void> {
  const enlace = enlaceAlta(a);
  const falta = !!enlace && faltaContrasena(a);
  const area = portalPublicUrl();
  const conWeb = a.tipo !== 'correo';
  const suyo = loSuyo(a);
  const creados = buzonesCreados(a).map((b) => b.email);
  const sinCrear = a.buzones_max - creados.length;
  if (a.correo_fuera_at !== null) return correoWebPublicada(a);
  const titulo = conWeb ? `Tu ${suyo} y tu correo ya están activos` : 'Tu correo ya está activo';
  await enviarImprescindible(
    a,
    {
      subject: titulo,
      label: 'Bienvenida',
      preheader: conWeb ? `Tu ${suyo} está publicada y tu correo profesional está activo.` : 'Tu correo profesional está activo.',
      heading: titulo,
      paragraphs: [
        conWeb ? `Tu ${suyo} ya está publicada y tu correo profesional está activo.` : `El correo de ${a.dominio} ya se recibe en tus buzones nuevos.`,
        a.tipo === 'tienda'
          ? `**Accede a tu tienda.** Te hemos enviado otro correo con el enlace para crear su contraseña. Al acceder, un asistente te guiará para añadir tus productos, los envíos y los cobros. Hasta que la abras, tus clientes no podrán comprar. Si no encuentras ese correo, solicita otro enlace en ${accesoTienda(a)}`
          : '',
        falta ? '**Crea ahora la contraseña de tu correo.** Con ella podrás utilizarlo en el navegador, en el móvil y en el ordenador. El enlace caduca como máximo a los 14 días.' : faltaContrasena(a) ? 'Solicita ayuda para configurar la contraseña de tu correo.' : '',
        sinCrear > 0 ? `Tienes ${sinCrear === 1 ? 'un buzón contratado' : `${sinCrear} buzones contratados`} sin crear. Responde a este correo con ${sinCrear === 1 ? 'la dirección que quieras' : 'las direcciones que quieras'}.` : '',
        a.tipo === 'web' ? 'Si necesitas cambiar algo de la web, responde a este correo.' : 'Si necesitas ayuda, responde a este correo.',
      ],
      details: [
        { label: 'Negocio', value: a.negocio },
        ...(conWeb ? [{ label: a.tipo === 'tienda' ? 'Tienda' : 'Web', value: a.dominio ?? '' }] : []),
        { label: creados.length === 1 ? 'Buzón' : 'Buzones', value: creados.join(', ') },
      ],
      action: falta ? { label: 'Crear mi contraseña', url: `${enlace}?paso=activar#paso` } : conWeb ? { label: `Ver la ${suyo}`, url: `https://${a.dominio}` } : undefined,
      showUrl: falta,
      enlace: area ? { label: 'Guía de primeros pasos', url: `${area}/clientes/primeros-pasos` } : undefined,
    },
    'terminada',
  );
}

/** Ha dejado el correo en su proveedor: no se le dice que esté activo aquí. */
async function correoWebPublicada(a: AltaRow): Promise<void> {
  const area = portalPublicUrl();
  await enviarImprescindible(
    a,
    {
      subject: 'Tu web ya está publicada',
      label: 'Bienvenida',
      preheader: `Tu web está publicada en ${a.dominio}.`,
      heading: 'Tu web ya está publicada',
      paragraphs: [
        `Tu web ya está publicada en ${a.dominio}. Tu correo se sigue recibiendo en tu proveedor actual, como has elegido.`,
        'Cuando quieras trasladar tu correo a Nubimio, responde a este correo. También puedes responder si necesitas cambiar algo de la web.',
      ],
      details: [{ label: 'Negocio', value: a.negocio }, { label: 'Web', value: a.dominio ?? '' }],
      action: { label: 'Ver la web', url: `https://${a.dominio}` },
      enlace: area ? { label: 'Guía de primeros pasos', url: `${area}/clientes/primeros-pasos` } : undefined,
    },
    'terminada',
  );
}

// ---------------------------------------------------------------------------
// Tarea periódica
// ---------------------------------------------------------------------------

let tickEnCurso = false;

/** Reanuda lo que toca, manda recordatorios y lee las respuestas por correo. Nunca lanza ni se solapa. */
export async function altasTick(now = Date.now()): Promise<void> {
  if (tickEnCurso) return;
  tickEnCurso = true;
  try {
    liberarPagosExtra(now);
    await reanudarPedidos(now);
    await rezagadas(now);
    const listas = negocioAll<{ id: string }>(
      `SELECT id FROM altas_web WHERE estado IN ('esperando_dominio', 'registrando', 'esperando_dns', 'publicando') AND siguiente_at IS NOT NULL AND siguiente_at <= ? ORDER BY siguiente_at ASC LIMIT 50`,
      now,
    );
    for (const { id } of listas) await avanzarAlta(id);
    await revisionesAtrasadas(now);
    await terminarCookies();
    await recordatorios(now);
    await retirarZonasSinUsar(now);
    await avisarRetrasoAlCliente(now);
    await avisarContrasenas(now);
    await primerosPasos(now);
    if (respuestasConfiguradas()) await procesarRespuestas();
  } catch {
    /* aislado: el resto del tick sigue */
  } finally {
    tickEnCurso = false;
  }
}

/**
 * Dominios pagados que solo esperaban los datos del titular. El cliente también los puede completar en su
 * perfil, y la administración en la cuenta: ahí nadie avisa al alta, así que se mira en cada pasada.
 */
async function reanudarPedidos(now: number): Promise<void> {
  const parados = negocioAll<AltaRow>("SELECT * FROM altas_web WHERE estado = 'esperando_dominio' AND modo = 'nuevo' AND dominio_pedido IS NOT NULL AND siguiente_at IS NULL");
  for (const a of parados) if (faltaTitular(a).length === 0) actualizar(a.id, { siguiente_at: now });
  // Las detenidas al registrar por falta de teléfono o domicilio: el registro usa los mismos datos, así que
  // con ellos completos no vuelve a fallar por eso.
  // Con el mismo plazo que el enlace del cliente: un alta muy antigua la decide una persona.
  const sinDatos = negocioAll<AltaRow>(
    "SELECT * FROM altas_web WHERE estado = 'atencion' AND modo = 'nuevo' AND registrador IS NULL AND ultimo_error IN (?, ?) AND created_at > ?",
    MOTIVO_SIN_TELEFONO,
    MOTIVO_SIN_DOMICILIO,
    now - ENLACE_MAXIMO_MS,
  );
  for (const a of sinDatos) {
    if (faltaTitular(a).length > 0 || detenidaPorFin(a)) continue;
    try {
      await reintentarAlta(a.id, 'El alta continúa: los datos del titular ya están completos.');
    } catch {
      /* el alta se ha cerrado entretanto: no hay nada que continuar */
    }
  }
}

const VUELTA_POR_DNS = 'El alta continúa: el cliente ha añadido registros en su dominio.';

/** Cada cuánto se mira si quien tardó ha hecho su parte fuera de su página. */
const ESPERA_REZAGADAS_MS = 6 * 60 * 60_000;

/**
 * Detenidas porque el cliente tardaba, pero puede hacer su parte sin entrar en su
 * página: añadir los registros en su proveedor o completar sus datos en su
 * perfil. Si la ha hecho, el alta continúa.
 */
async function rezagadas(now: number): Promise<void> {
  const paradas = negocioAll<{ id: string }>(
    "SELECT id FROM altas_web WHERE estado = 'atencion' AND ultimo_error LIKE 'El cliente no ha %en 14 días%' AND created_at > ? AND (siguiente_at IS NULL OR siguiente_at <= ?) ORDER BY siguiente_at LIMIT 20",
    now - ENLACE_MAXIMO_MS,
    now,
  );
  for (const { id } of paradas) {
    // Todas se apuntan para más tarde: las que no tienen nada que mirar no pueden tapar a las demás.
    actualizar(id, { siguiente_at: now + ESPERA_REZAGADAS_MS });
    const a = getAlta(id)!;
    if (!puedeVolver(a) || detenidaPorFin(a)) continue;
    if (a.dominio_pedido && faltaTitular(a).length === 0) {
      if (!compraBloqueada({ ...a, dominio: a.dominio_pedido })) haVuelto(a, 'El alta continúa: los datos del titular ya están completos.');
      continue;
    }
    // Por el DNS se reanuda una sola vez: un registro que va y viene no puede reanudarla sin fin.
    if (a.modo !== 'propio' || !a.dominio || negocioGet('SELECT 1 FROM altas_web_eventos WHERE alta_id = ? AND mensaje = ?', id, VUELTA_POR_DNS)) continue;
    try {
      const puestos = (d: EstadoDns | null) => d?.registros.filter((r) => r.listo).length ?? 0;
      const antes = puestos(estadoDnsDe(a));
      // Se relee: mientras se consultaba el DNS, puede haberla cambiado el cliente o el panel.
      if (puestos(await comprobarDns(a)) > antes) haVuelto(getAlta(id)!, VUELTA_POR_DNS);
    } catch {
      /* Mailway o el DNS no contestan: se mira en la siguiente vuelta */
    }
  }
}

/** Avisos de cookies que se quedaron a medias (un reinicio, un disco lleno): se terminan aquí. */
async function terminarCookies(): Promise<void> {
  for (const { servicio_id } of negocioAll<{ servicio_id: string }>('SELECT servicio_id FROM altas_web WHERE cookies_pendiente = 1 AND servicio_id IS NOT NULL')) {
    try {
      await rehacerCookies(servicio_id);
    } catch {
      /* sigue anotado: la próxima pasada lo intenta otra vez */
    }
  }
}

async function recordatorios(now: number): Promise<void> {
  const esperando = negocioAll<AltaRow>(
    `SELECT * FROM altas_web WHERE recordatorio_at IS NOT NULL
      AND (estado IN ('esperando_dominio', 'esperando_dns') OR (estado = 'publicando' AND aviso_pedido_at IS NOT NULL AND aviso_legal IS NULL))`,
  );
  for (const a of esperando) {
    if (detenidaPorFin(a)) continue;
    const desde = a.recordatorio_at!;
    // Cada fase cuenta sus propios plazos: no se reclama hoy lo que se ha pedido hoy.
    const primero = a.fase_at ?? a.created_at;
    if (now - primero >= ATENCION_DIAS * DIA && a.recordatorios >= RECORDATORIOS_DIAS.length) {
      pasarAAtencion(a, a.estado === 'publicando' ? MOTIVO_SIN_AVISO : a.estado === 'esperando_dns' ? (buzonesEnEspera(a).length > 0 ? 'El cliente no ha contratado los buzones que le faltan ni ha elegido con cuáles seguir en 14 días.' : a.fase === 'cambiar' ? 'El cliente no ha añadido los registros del correo o de la web en 14 días.' : 'El cliente no ha indicado sus direcciones o no ha añadido los registros en 14 días.') : a.dominio_pedido ? MOTIVO_SIN_TITULAR : 'El cliente no ha elegido dominio en 14 días.');
      continue;
    }
    const toca = RECORDATORIOS_DIAS[a.recordatorios];
    if (toca == null || now - primero < toca * DIA || now - desde < DIA) continue;
    // Se marca antes de enviar: dos pasadas no mandan dos.
    if (negocioRun('UPDATE altas_web SET recordatorios = recordatorios + 1, recordatorio_at = ? WHERE id = ? AND recordatorios = ?', now, a.id, a.recordatorios) !== 1) continue;
    const fila = getAlta(a.id)!;
    try {
      await recordarAlCliente(fila);
    } catch {
      /* el siguiente recordatorio lo intentará otra vez */
    }
  }
}

/** Lo que se le está esperando, dicho otra vez al cliente. */
async function recordarAlCliente(a: AltaRow): Promise<void> {
  if (a.estado === 'publicando') {
    if (faltaAviso(a)) await correoAviso(a, true);
  } else if (a.estado === 'esperando_dns') {
    const dns = estadoDnsDe(a) ?? (await comprobarDns(a));
    await correoRegistros(a, dns, true);
  } else if (a.estado === 'esperando_dominio') {
    await correoEleccion(a, true);
  }
}

/** El correo dice «una semana»: pasado este margen ya no sería cierto y no se envía. */
const MARGEN_PRIMEROS_PASOS_DIAS = 3;
const REINTENTO_PRIMEROS_PASOS_MS = 6 * 60 * 60_000;

/**
 * Un único correo de servicio a la semana de publicar (condiciones de Legal en
 * `correobienvenida.ts`). Con la cuenta suspendida espera; con el contrato
 * terminado, fuera de plazo o si la cuenta ya lo ha recibido por otra alta, no sale.
 */
async function primerosPasos(now: number): Promise<void> {
  const desde = now - DIAS_PRIMEROS_PASOS * DIA;
  const tocan = negocioAll<AltaRow>(
    `SELECT * FROM altas_web WHERE estado = 'hecho' AND primeros_pasos IS NULL AND hecha_at <= ? AND COALESCE(primeros_pasos_at, 0) <= ? ORDER BY hecha_at LIMIT 50`,
    desde,
    now - REINTENTO_PRIMEROS_PASOS_MS,
  );
  for (const a of tocan) {
    const ws = getWorkspace(a.workspace_id);
    const repetido = negocioGet("SELECT 1 FROM altas_web WHERE workspace_id = ? AND primeros_pasos = 'enviado' LIMIT 1", a.workspace_id);
    if (!ws || !a.dominio || a.hecha_at! < desde - MARGEN_PRIMEROS_PASOS_DIAS * DIA || finDeContrato(a.workspace_id) !== null || repetido) {
      actualizar(a.id, { primeros_pasos: 'omitido' });
      continue;
    }
    // Se anota el intento antes de nada: un fallo se repite a las 6 horas, no en cada ciclo.
    actualizar(a.id, { primeros_pasos_at: now });
    if (ws.status !== 'active' || (ws.dunning_stage ?? 0) > 0) continue;
    try {
      const cliente = await getClientByRef(workspaceExternalRef(ws.id));
      if (!cliente || cliente.suspended) continue;
      const suyos = new Set(buzonesCreados(a).map((b) => b.id));
      const pendientes = (await listClientMailboxes(cliente.id)).filter((b) => suyos.has(b.id) && b.status === 'active' && !b.configuredAt).map((b) => b.email);
      // Con todo configurado no queda nada que contarle: el correo de la publicación ya dice cómo pedir un cambio.
      if (pendientes.length === 0) {
        actualizar(a.id, { primeros_pasos: 'omitido' });
        continue;
      }
      const correo = correoPrimerosPasos({ conWeb: a.tipo === 'web', conTienda: a.tipo === 'tienda', dominio: a.dominio, buzonesPendientes: pendientes, areaUrl: portalPublicUrl() });
      if (await enviar(a, correo, 'primeros-pasos')) actualizar(a.id, { primeros_pasos: 'enviado' });
    } catch {
      /* Mailway no responde: se repite dentro del margen */
    }
  }
}

/** Respuestas al correo de los nombres: un número o un dominio. Lo que no se entiende, y lo que llega en otra fase (ajustes, dudas), va a una persona. */
async function procesarRespuestas(): Promise<void> {
  const respuestas = await leerRespuestas();
  for (const r of respuestas) {
    try {
      const ref = /\[ALTA-([A-Z0-9]{4,8})\]/.exec(r.asunto)?.[1];
      const a = ref
        ? negocioAll<AltaRow>('SELECT * FROM altas_web').find((x) => referenciaAlta(x) === `ALTA-${ref}`) ?? null
        : null;
      if (!a) {
        await marcarProcesada(r.id);
        continue;
      }
      // Solo cuenta lo que escribe el propio cliente: cualquiera puede responder a un correo reenviado.
      const remite = r.de.toLowerCase();
      const cliente = correoCliente(a);
      if (!cliente || remite !== cliente) {
        evento(a.id, 'respuesta', `Respuesta de ${remite}, que no es el correo del cliente: no se aplica y se ha enviado a la administración.`);
        await avisarRespuesta(a, r.texto, remite);
        await marcarProcesada(r.id);
        continue;
      }
      if (!r.autenticado) {
        evento(a.id, 'respuesta', 'Respuesta sin remitente comprobado (DMARC): no se compra nada por correo.');
        await avisarRespuesta(a, r.texto);
        await marcarProcesada(r.id);
        continue;
      }
      const opciones = opcionesDe(a).map((o) => o.dominio);
      const eligiendo = comoLaVeElCliente(a).estado === 'esperando_dominio';
      const leida = eligiendo && a.modo === 'nuevo' ? interpretarEleccion(r.texto, opciones) : null;
      // Por correo solo vale una de las opciones propuestas: un nombre escrito a mano se elige en la web.
      const eleccion = leida && opciones.includes(leida.dominio) ? leida : null;
      if (eleccion) {
        try {
          await elegirDominio(a, eleccion.dominio, 'correo');
        } catch (err) {
          if (err instanceof AltaError && err.code === 'dominio_ocupado') {
            // Cree que ya ha elegido: se le escribe con otros nombres.
            perderNombre({ ...getAlta(a.id)!, dominio: eleccion.dominio }, 'ocupado');
            await avanzarAlta(a.id);
          } else {
            evento(a.id, 'respuesta', `No se ha podido aplicar la respuesta (${(err as Error).message}).`);
            await avisarRespuesta(a, r.texto);
          }
        }
      } else {
        evento(a.id, 'respuesta', eligiendo ? 'El cliente ha respondido y no se ha podido entender la respuesta.' : 'El cliente ha respondido: su mensaje se ha enviado a la administración.');
        await avisarRespuesta(a, r.texto);
      }
      await marcarProcesada(r.id);
    } catch {
      /* se vuelve a leer en la próxima pasada */
    }
  }
}

async function avisarRespuesta(a: AltaRow, texto: string, otroRemitente = ''): Promise<void> {
  const dominio = a.estado === 'esperando_dominio';
  await notifyAdmin({
    subject: `Alta de ${a.negocio}: respuesta del cliente`,
    label: 'Alta web',
    preheader: dominio ? 'La respuesta del cliente sobre su dominio necesita revisión.' : 'El cliente ha respondido a un correo de su alta.',
    heading: dominio ? 'El cliente ha respondido sobre su dominio' : 'El cliente ha respondido a un correo de su alta',
    paragraphs: [
      dominio
        ? 'No se ha podido interpretar automáticamente la respuesta del cliente. Contéstale y, si es necesario, elige el dominio desde la página de su alta.'
        : a.estado === 'publicando'
          ? 'Responde al cliente. Si solicita ajustes, aplícalos antes de que confirme el aviso legal, porque la web se publica con esa confirmación.'
          : 'Responde desde el buzón de respuestas.',
      ...(otroRemitente ? ['La respuesta llega desde una dirección distinta de la del cliente. Comprueba la identidad del remitente antes de hacer cambios.'] : []),
      `**Respuesta${otroRemitente ? '' : ' del cliente'}:**\n${texto.slice(0, 1500)}`,
    ],
    details: [
      { label: 'Negocio', value: a.negocio },
      { label: 'Cuenta', value: getWorkspace(a.workspace_id)?.name ?? '' },
      { label: 'Dominio', value: a.dominio ?? '' },
      ...(otroRemitente ? [{ label: 'Remitente', value: otroRemitente }] : []),
    ],
    workspaceId: a.workspace_id,
    type: 'alta_web',
  });
}
