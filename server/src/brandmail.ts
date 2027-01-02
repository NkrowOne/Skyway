/**
 * Correo de marca: los mensajes que Skyway envía en nombre de quien da el
 * servicio (presupuestos, bienvenida, enlaces del Área de clientes) y los
 * avisos al administrador. Una sola plantilla HTML sobria, con su versión en
 * texto, sin imágenes remotas (ningún píxel de seguimiento ni dependencia de un
 * servidor externo) y con TODO el contenido escapado: casi todo lo que se pinta
 * viene de datos que ha escrito el cliente en la web pública.
 *
 * Sale por `deliverMail` (`correo.ts`): SMTP de Contabilidad o Mailway. Sin
 * transporte nada se rompe: `sendBrandMail` devuelve `{ ok: false }` y quien
 * llama lo cuenta en su respuesta.
 */
import { fireAlert, fireWorkspaceAlert } from './alerts';
import { auditSystem } from './audit';
import { type CorreoAviso, apuntarAviso, cerrarIntento, claveDeEnvio } from './avisosporenviar';
import { CID_LOGO, CID_LOGO_PIE, type ImagenCorreo, piezasCorreo } from './bandacorreo';
import { getBillingProfile } from './company';
import { getSetting, getWorkspace, resolveAlertsByDedupe, setSetting, trasGuardar } from './db';
import { leerAjustesWhatsapp, lineaWhatsapp, telefonoLegible } from './whatsappavisos';
import { PIE_INTERNO, cabeceraDeAviso } from './avisospropios';
import { deliverMail, mailReady, motivoDeEnvio } from './correo';
import { LOGO_POR_DEFECTO_PNG } from './logomarca';
import { safeParse } from './util';

export interface PortalSettings {
  /** URL pública de la web (sin barra final). Vacío = el Área de clientes no está conectada. */
  publicUrl: string;
  /** Nombre de la marca. Vacío = razón social del perfil fiscal. */
  brandName: string;
  /** Respuesta de los correos al cliente. Vacío = correo del perfil fiscal. */
  supportEmail: string;
  /** Actividad que acompaña a la marca en el pie de los correos («Webs, correo profesional…»). Vacío = no sale. */
  activity: string;
  /** Enlaces de acceso por correo al Área de clientes. */
  loginEnabled: boolean;
  /** Saltos del Área de clientes a Skyway y Mailway. */
  ssoEnabled: boolean;
  /**
   * Qué puede gestionar el propio cliente (Área de clientes y, si es
   * propietario, el panel): claves de IA, buzones y alias, su equipo, su
   * alojamiento (reiniciar, registro y claves `skl_`) y sus dominios (registros
   * DNS). Llevarse un dominio no depende de esto: siempre se puede.
   */
  selfService: PortalSelfService;
  /**
   * Dominios cuyo traslado se solicita al registrador aunque `selfService.transfers` (.es) o `transfersCom` estén
   * apagados, cada uno solo para su cuenta: si no, otra sabría que está en la lista o gastaría la autorización. Vale una vez. No se
   * cambian con el resto de ajustes, sino de uno en uno (`autorizarTraslado`): una pantalla abierta desde antes
   * devolvería a la lista uno ya usado.
   */
  transferDomains: TrasladoAutorizado[];
}

export interface TrasladoAutorizado {
  dominio: string;
  /** El id de la cuenta. */
  cuenta: string;
}

export interface PortalSelfService {
  ai: boolean;
  mail: boolean;
  team: boolean;
  hosting: boolean;
  /** Ver y cambiar los archivos de sus webs, también con un programa SFTP. Apagado de fábrica. */
  files: boolean;
  domains: boolean;
  /** Pedir a Dondominio el traslado de un .es sin presupuesto. Apagado: el traslado va con presupuesto. */
  transfers: boolean;
  /** Trasladar a Cloudflare un .com pagado en cuanto el cliente escribe su código. Apagado: antes lo autoriza una persona. */
  transfersCom: boolean;
}

/** Cambio parcial de los ajustes; el autoservicio también se cambia por partes. */
export type PortalSettingsPatch = Partial<Omit<PortalSettings, 'selfService'>> & { selfService?: Partial<PortalSelfService> };

const PORTAL_SETTING = 'portal';

const DEFAULT_PORTAL: PortalSettings = {
  publicUrl: '',
  brandName: '',
  supportEmail: '',
  activity: '',
  loginEnabled: true,
  ssoEnabled: true,
  selfService: { ai: true, mail: true, team: true, hosting: true, files: false, domains: true, transfers: false, transfersCom: false },
  transferDomains: [],
};

export const DOMINIO_TRASLADABLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:es|com)$/;
/** Lo que no dice de qué cuenta es (la lista de #567 solo guardaba el dominio) no autoriza a nadie. */
const leerTrasladosAutorizados = (raw: unknown): TrasladoAutorizado[] =>
  (Array.isArray(raw) ? raw : []).flatMap((t) => (typeof t?.dominio === 'string' && DOMINIO_TRASLADABLE_RE.test(t.dominio) && typeof t.cuenta === 'string' && t.cuenta ? [{ dominio: t.dominio, cuenta: t.cuenta }] : []));

function leerAutoservicio(raw: unknown): PortalSelfService {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof PortalSelfService, unknown>>;
  const def = DEFAULT_PORTAL.selfService;
  return {
    ai: typeof v.ai === 'boolean' ? v.ai : def.ai,
    mail: typeof v.mail === 'boolean' ? v.mail : def.mail,
    team: typeof v.team === 'boolean' ? v.team : def.team,
    hosting: typeof v.hosting === 'boolean' ? v.hosting : def.hosting,
    files: typeof v.files === 'boolean' ? v.files : def.files,
    domains: typeof v.domains === 'boolean' ? v.domains : def.domains,
    transfers: typeof v.transfers === 'boolean' ? v.transfers : def.transfers,
    transfersCom: typeof v.transfersCom === 'boolean' ? v.transfersCom : def.transfersCom,
  };
}

export const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

/** Sin caracteres de control ni saltos de línea (van a asuntos y cabeceras). */
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

function unaLinea(texto: string, max: number): string {
  return texto.replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Normaliza la URL pública: solo http(s), sin usuario ni contraseña, sin query
 * ni fragmento y sin barra final. Devuelve '' si no es válida: un enlace mal
 * formado en un correo es peor que no enviarlo.
 */
export function normalizePublicUrl(raw: string): string {
  const v = (raw ?? '').trim();
  if (!v) return '';
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  if (u.username || u.password) return '';
  const path = u.pathname.replace(/\/+$/, '');
  return `${u.protocol}//${u.host}${path}`;
}

export function getPortalSettings(): PortalSettings {
  const raw = safeParse<Partial<PortalSettings>>(getSetting(PORTAL_SETTING), {});
  return {
    publicUrl: typeof raw.publicUrl === 'string' ? normalizePublicUrl(raw.publicUrl) : '',
    brandName: typeof raw.brandName === 'string' ? unaLinea(raw.brandName, 80) : '',
    supportEmail: typeof raw.supportEmail === 'string' && EMAIL_RE.test(raw.supportEmail) ? raw.supportEmail : '',
    activity: typeof raw.activity === 'string' ? unaLinea(raw.activity, 120) : '',
    loginEnabled: typeof raw.loginEnabled === 'boolean' ? raw.loginEnabled : DEFAULT_PORTAL.loginEnabled,
    ssoEnabled: typeof raw.ssoEnabled === 'boolean' ? raw.ssoEnabled : DEFAULT_PORTAL.ssoEnabled,
    selfService: leerAutoservicio(raw.selfService),
    transferDomains: leerTrasladosAutorizados(raw.transferDomains),
  };
}

/** Guarda un cambio parcial. Los valores no válidos se descartan (quedan vacíos). */
export function savePortalSettings(patch: PortalSettingsPatch): PortalSettings {
  const next = { ...getPortalSettings() };
  if (patch.publicUrl !== undefined) next.publicUrl = normalizePublicUrl(String(patch.publicUrl));
  if (patch.brandName !== undefined) next.brandName = unaLinea(String(patch.brandName), 80);
  if (patch.supportEmail !== undefined) {
    const e = String(patch.supportEmail).trim();
    next.supportEmail = EMAIL_RE.test(e) && e.length <= 200 ? e : '';
  }
  if (patch.activity !== undefined) next.activity = unaLinea(String(patch.activity), 120);
  if (patch.loginEnabled !== undefined) next.loginEnabled = !!patch.loginEnabled;
  if (patch.ssoEnabled !== undefined) next.ssoEnabled = !!patch.ssoEnabled;
  if (patch.selfService !== undefined) next.selfService = leerAutoservicio({ ...next.selfService, ...patch.selfService });
  if (patch.transferDomains !== undefined) next.transferDomains = leerTrasladosAutorizados(patch.transferDomains);
  setSetting(PORTAL_SETTING, JSON.stringify(next));
  return next;
}

/** URL pública sin barra final, o '' si el Área de clientes no está conectada. */
export function portalPublicUrl(): string {
  return getPortalSettings().publicUrl;
}

/**
 * Nombre con el que firman los correos y las páginas del cliente: la marca de
 * los ajustes o el nombre comercial del perfil fiscal. Nunca la razón social:
 * el titular solo sale donde la ley lo pide (facturas y presupuestos).
 */
export function brandName(): string {
  return getPortalSettings().brandName || unaLinea(getBillingProfile().tradeName ?? '', 80) || 'Nubimio';
}

// ---------------------------------------------------------------------------
// Logotipo de los correos
// ---------------------------------------------------------------------------

const LOGO_SETTING = 'brandMailLogo';
/** Tope del PNG subido: el logotipo viaja en cada correo. */
export const MAX_LOGO_BYTES = 200 * 1024;
const FIRMA_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Ancho y alto de un PNG por su cabecera IHDR, o null si no es un PNG. */
export function medidasPng(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(FIRMA_PNG) || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && height > 0 && width <= 4000 && height <= 4000 ? { width, height } : null;
}

/** Comprueba un logotipo subido: PNG de verdad (por su contenido), con tope de tamaño. Devuelve el error o null. */
export function validarLogo(buf: Buffer): string | null {
  if (buf.length === 0) return 'El fichero está vacío.';
  if (buf.length > MAX_LOGO_BYTES) return `El logotipo no puede pasar de ${MAX_LOGO_BYTES / 1024} KB.`;
  if (!medidasPng(buf)) return 'El logotipo debe ser una imagen PNG.';
  return null;
}

/** Guarda el logotipo de los correos (PNG claro, para la cabecera en tinta) o lo quita con null. */
export function saveBrandLogo(png: Buffer | null): void {
  setSetting(LOGO_SETTING, png ? png.toString('base64') : '');
}

/** ¿Hay un logotipo propio subido? */
export function hasCustomBrandLogo(): boolean {
  return !!getSetting(LOGO_SETTING);
}

/** Logotipo que llevan los correos: el subido o, si no hay, el de Nubimio. */
export function brandLogo(): Buffer {
  const raw = getSetting(LOGO_SETTING);
  if (raw) {
    const buf = Buffer.from(raw, 'base64');
    if (!validarLogo(buf)) return buf;
  }
  return LOGO_POR_DEFECTO_PNG;
}

/** Correo al que responde el cliente: el de soporte o, si no hay, el del perfil fiscal. */
export function supportEmail(): string {
  const s = getPortalSettings().supportEmail;
  if (s) return s;
  const e = getBillingProfile().email.trim();
  return EMAIL_RE.test(e) ? e : '';
}

/** ¿Hay un transporte de correo listo (SMTP o Mailway)? */
export function canSendMail(): boolean {
  return mailReady();
}

/** Un paso con su dibujo (opaco y decorativo: lo que hay que hacer está en el texto) y, si se hace en otra web, su enlace. */
export interface PasoCorreo {
  texto: string;
  dibujo?: { imagen: ImagenCorreo; ancho: number; alto: number };
  enlace?: { label: string; url: string };
}

export interface BrandMail {
  to: string;
  subject: string;
  heading: string;
  /**
   * Párrafos. Admiten `**texto**` para la negrita (lo importante); el resto se
   * escapa entero. Los datos (importes, códigos, nombres) van en `details`.
   */
  paragraphs: string[];
  action?: { label: string; url: string };
  /** Enlace de apoyo bajo el botón, en texto: no compite con la acción principal. */
  enlace?: { label: string; url: string };
  /**
   * Elección entre varias opciones (p. ej. cada dominio propuesto), en el sitio
   * del botón: con `boton`, una ficha con su nombre, su `detalle` (un sobrecoste)
   * y su botón, y entonces `action` pasa a ser un enlace de texto; sin él, un botón
   * con borde. Cada enlace abre una página que pide confirmar: un enlace de correo
   * nunca hace nada por sí solo (los antivirus los abren).
   */
  choices?: { label: string; url: string; detalle?: string; boton?: string }[];
  /** Resumen: etiqueta a la izquierda y valor a la derecha. El importe, la fecha o el código salen destacados sobre el botón (`separarDestacados`). */
  details?: { label: string; value: string }[];
  /**
   * Lo que tiene que hacer la persona, en orden, cuando se hace fuera de nuestra web (aceptar el correo de otra
   * empresa): numerado y antes del botón. Admite `**negrita**`. Con cuatro dibujos, el pie lleva el nombre en
   * texto: con la cabecera son las cinco imágenes que admite Mailway.
   */
  pasos?: (string | PasoCorreo)[];
  footnote?: string;
  /** Tipo de correo («Presupuesto», «Factura»…): va en la cabecera y elige su dibujo (`dibujoDeTipo`). */
  label?: string;
  /** Frase que se ve en la bandeja de entrada junto al asunto. */
  preheader?: string;
  /** Aviso para la administración: pie propio, de tú, nunca a un cliente. */
  internal?: boolean;
  /**
   * Aviso interno sin una sola palabra escrita por otra persona (ni su nombre): si
   * llega a un buzón que lee Skyway, no cuenta como mensaje (`avisospropios.ts`).
   */
  soloSkyway?: boolean;
  /** Repite la dirección del botón en texto (solo en los correos de acceso). */
  showUrl?: boolean;
  replyTo?: string;
  /**
   * Sale de una dirección que no admite respuestas (no-reply@): sin Reply-To y
   * con el aviso al pie. El texto no puede invitar a responder a este correo.
   */
  noReply?: boolean;
  /** Sin la despedida «Un saludo, El equipo de…»: los códigos de un solo uso, que son una línea. */
  sinFirma?: boolean;
  /**
   * Contestación que ha escrito una persona (`respuestamarca.ts`): sin título, con
   * todos sus párrafos y con sus direcciones web como enlaces.
   */
  respuesta?: boolean;
  /** Pie sin la actividad ni la dirección de la empresa. */
  pieBreve?: boolean;
  /** Solo por Mailway, con su remitente: sin el SMTP de respaldo. */
  sinRespaldo?: boolean;
  attachments?: { filename: string; content: Buffer; contentType: string }[];
  /** Para qué es el correo (`quote`, `welcome`, `portal_access`, `admin_notice`…): queda en `mail_log`. */
  kind?: string;
  /** Cuenta a la que afecta, para su línea de tiempo. */
  workspaceId?: string | null;
  /** Clave propia y determinista del mensaje: repetir el envío no lo duplica en Mailway. */
  idempotencyKey?: string;
  /** Inicio durable opcional para envíos periódicos cuya confirmación se vigila. */
  antesDeEnviar?: () => void;
}

/**
 * Lo que pone la marca en cada correo: nombre, logotipo y los datos del pie.
 * Sale de los ajustes del Área de clientes y del perfil fiscal, nunca escrito a
 * mano. La dirección del perfil es la de la oficina (`docs/legal/domicilio.md`
 * de Nubimio); el titular y el NIF no salen nunca en un correo.
 */
export interface ContextoMarca {
  brand: string;
  /** PNG claro para la cabecera en tinta, o null (la marca en texto). */
  logo: Buffer | null;
  activity: string;
  address: string;
  publicUrl: string;
  supportEmail: string;
  whatsapp: string;
}

/** Número público de WhatsApp («WhatsApp»), solo si está activo; si no, vacío. */
function whatsappPublico(): string {
  const a = leerAjustesWhatsapp();
  return a.activo && a.numeroPublico ? telefonoLegible(a.numeroPublico) : '';
}

export function contextoMarca(): ContextoMarca {
  const ajustes = getPortalSettings();
  return {
    brand: brandName(),
    logo: brandLogo(),
    activity: ajustes.activity,
    address: unaLinea(getBillingProfile().address ?? '', 200),
    publicUrl: ajustes.publicUrl,
    supportEmail: supportEmail(),
    whatsapp: whatsappPublico(),
  };
}

/**
 * Fecha de los correos, siempre igual: «31 de diciembre de 2026», en hora de
 * Madrid. Acepta milisegundos, una fecha ISO o un `Date`; vacío si no es válida.
 */
export function fechaCorreo(valor: number | string | Date): string {
  const d = valor instanceof Date ? valor : new Date(valor);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Madrid' }).format(d);
}

/** Saludo de los correos a un cliente: «Hola, Laura:» o, sin nombre, «Hola:». */
export function saludoCorreo(nombre: string | null | undefined): string {
  const n = unaLinea(nombre ?? '', 80);
  return n ? `Hola, ${n}:` : 'Hola:';
}

/** Ancho del logotipo suelto (el que no se puede componer en la cabecera); el alto sale de su proporción (máximo 40). */
const ANCHO_LOGO = 132;
const ALTO_MAX_LOGO = 40;
/** Ancho máximo del correo, el de la cabecera. */
const ANCHO_CAJA = 600;

function escapeHtml(texto: string): string {
  return texto
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Solo enlaces http(s): un `javascript:` o un `data:` nunca llega a un botón. */
function safeLink(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Espacio duro antes de «€» y «%», como en el resto de la marca. */
function espaciosDuros(html: string): string {
  return html.replace(/ (€|%)/g, '&nbsp;$1');
}

/** Párrafos con sus saltos de línea y su negrita (`**…**`), escapados. */
function parrafoHtml(texto: string): string {
  const escapado = escapeHtml(texto.slice(0, 5000)).replace(/\r?\n/g, '<br>');
  return espaciosDuros(escapado.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>'));
}

/** Un párrafo con sus direcciones web como enlaces: quien lo recibe las abre sin copiarlas. */
function conEnlaces(texto: string): string {
  return texto
    .split(/(https?:\/\/[^\s<>"'«»]*[^\s<>"'«».,;:!?)\]])/)
    .map((trozo, i) => {
      const url = i % 2 === 1 ? safeLink(trozo) : null;
      return url ? `<a href="${escapeHtml(url)}" class="val" style="color:${TINTA};word-break:break-word;">${escapeHtml(trozo)}</a>` : parrafoHtml(trozo);
    })
    .join('');
}

/**
 * Valor de una línea del resumen. El IBAN va en grupos de cuatro para leerlo y
 * copiarlo sin errores, y una dirección web se abre con un toque y se ve sin
 * «https://», que la partía en el móvil.
 */
function valorHtml(etiqueta: string, valor: string): string {
  if (etiqueta === 'IBAN') {
    const limpio = valor.replace(/\s+/g, '');
    if (/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(limpio)) return escapeHtml(limpio.replace(/(.{4})(?=.)/g, '$1 '));
  }
  const partes = valor.split(/(https?:\/\/[^\s<>"'«»]*[^\s<>"'«».,;:!?)\]])/);
  return partes
    .map((trozo, i) => {
      const url = i % 2 === 1 ? safeLink(trozo) : null;
      return url ? `<a href="${escapeHtml(url)}" class="val" style="color:${TINTA};">${escapeHtml(trozo.replace(/^https?:\/\//, ''))}</a>` : parrafoHtml(trozo);
    })
    .join('');
}

/** El texto plano no lleva marcas de negrita. */
function sinMarcas(texto: string): string {
  return texto.replace(/\*\*([^*]+?)\*\*/g, '$1');
}

/** Los códigos (PRE-2026-0001, FAC-…) no se parten al final de una línea. */
function tituloHtml(titulo: string): string {
  return escapeHtml(titulo).replace(/\b([A-Z]{2,6}-[0-9A-Z-]{3,})\b/g, '<span style="white-space:nowrap;">$1</span>');
}

/** Alto del logotipo pintado a 132 px de ancho, sin pasar de 40. */
function medidasLogo(logo: Buffer): { width: number; height: number } {
  const m = medidasPng(logo) ?? { width: 264, height: 56 };
  let width = ANCHO_LOGO;
  let height = Math.round((ANCHO_LOGO * m.height) / m.width);
  if (height > ALTO_MAX_LOGO) {
    height = ALTO_MAX_LOGO;
    width = Math.round((ALTO_MAX_LOGO * m.width) / m.height);
  }
  return { width, height: Math.max(height, 1) };
}

const FUENTE = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const TINTA = '#131928';
const GRIS = '#4b5264';
const LINEA = '#dcdfe6';
const PAPEL = '#f4f4f7';
const POZO = '#e9eaf0';
/**
 * El botón: el cian del cursor en el tono que admite texto blanco (4,7 a 1).
 * Es el único color del correo y no es tinta a propósito: los modos oscuros que
 * no leen nuestros estilos (Gmail en Android, el correo web Bulwark) dejan un
 * botón en tinta, o en blanco, casi del color de su fondo. Este se distingue del
 * blanco y de cualquier fondo oscuro (3,5 a 1 o más), y ninguno lo cambia.
 */
const BOTON = '#007e9c';
/** Hasta esta longitud, la etiqueta del resumen no se parte («Válido hasta»); una más larga dejaría sin sitio al valor en un móvil. */
const ETIQUETA_CORTA = 14;
/** Un buzón, un dominio o un valor más largo que una fecha («15 de diciembre de 2026») no cabe junto a su etiqueta en un móvil: la etiqueta va encima. */
const valorLargo = (valor: string): boolean => /@|\.[a-z]{2}/.test(valor) || valor.length > 23;

/**
 * Estilos que no caben en línea: el móvil (menos de 620 px) y el modo oscuro
 * de Apple Mail y otros. Gmail y Outlook los ignoran, se quedan con los de en
 * línea y en modo oscuro cambian los colores, pero no las imágenes: por eso
 * la cabecera es una imagen con su fondo dentro (`bandacorreo.ts`).
 */
const ESTILOS = [
  'h1{text-wrap:balance}',
  '@media (max-width:620px){',
  '.caja{border-radius:0!important}',
  '.exterior-td{padding:0 0 12px!important}',
  // 40 de 600: el texto queda a la misma altura que el logotipo de la cabecera, que se encoge con la pantalla.
  '.pad{padding-left:6.667%!important;padding-right:6.667%!important}',
  '.btn{width:100%!important}',
  '.btn a{display:block!important;text-align:center;padding-left:12px!important;padding-right:12px!important}',
  'h1{font-size:26px!important}',
  '.dest-td{padding-left:16px!important;padding-right:10px!important}',
  '.cifra{font-size:24px!important}',
  '.larga{font-size:19px!important}',
  '}',
  // Con un valor largo (un buzón, un IBAN), el nombre va encima y el valor cabe en una línea.
  '@media (max-width:480px){',
  '.apila,.apila tbody,.apila tr,.apila td{display:block!important;width:auto!important}',
  '.apila .lbl{padding:11px 0 0!important}',
  '.apila .val{padding:1px 0 11px!important;border-top:0!important;text-align:left!important}',
  '}',
  // Una fecha del panel destacado, en dos líneas también en los móviles más estrechos.
  '@media (max-width:380px){.dest .fecha{font-size:16px!important}}',
  '@media (max-width:340px){.dest-td{padding-left:12px!important;padding-right:6px!important}.dest .fecha{font-size:15px!important}}',
  '@media (prefers-color-scheme:dark){',
  'body,.exterior{background:#0b0f19!important}',
  '.caja{background:#161b28!important}',
  '.txt,h1,.val,a.val,strong{color:#eef1f6!important}',
  '.lbl,.sub{color:#a7aebe!important}',
  '.dest{background:#1f2639!important}',
  '.btn2 td{background:transparent!important;border-color:#a7aebe!important}',
  '.btn2 a{color:#eef1f6!important}',
  '.linea{border-color:#2d364b!important}',
  '}',
].join('');

type Detalle = { label: string; value: string };

/** Lo que hay que pagar. Con impuestos antes que sin ellos: es lo que se paga. */
const IMPORTES = ['Importe pendiente', 'Pendiente de pago', 'Importe con IVA', 'Importe'];
/** Los precios de un presupuesto. */
const PRECIOS = ['Al aceptar', 'Pago único', 'Cuota mensual, primer año', 'Cuota mensual', 'Cuota anual'];
/** La fecha que corre, de la más urgente a la menos. */
const FECHAS = ['Suspensión prevista', 'Fin del contrato previsto', 'Fecha de renovación', 'Vencimiento', 'Válido hasta'];
const CODIGO = 'Código';
/** Lo que la persona tiene que hacer antes de esa fecha: manda sobre el precio. */
const PLAZO = 'Fecha límite';

/**
 * Saca del resumen lo que la persona busca al abrir el correo, para enseñarlo en
 * grande encima del botón: el importe y su fecha, los precios de un presupuesto o
 * un código. Como mucho dos datos. Los precios de un presupuesto salen todos o
 * ninguno: destacar solo uno escondería los demás.
 */
export function separarDestacados(detalles: Detalle[]): { destacados: Detalle[]; resto: Detalle[] } {
  const primero = (nombres: string[]) => nombres.map((n) => detalles.find((d) => d.label === n)).find((d) => !!d);
  const precios = detalles.filter((d) => PRECIOS.includes(d.label));
  const importe = primero(IMPORTES);
  const fecha = primero(FECHAS);
  const codigo = primero([CODIGO]);
  const plazo = primero([PLAZO]);
  let destacados: Detalle[] = [];
  if (codigo) destacados = [codigo];
  else if (plazo) destacados = [plazo];
  else if (importe) destacados = fecha ? [importe, fecha] : [importe];
  else if (precios.length > 0) destacados = precios.length <= 2 ? precios : [];
  // Una factura vencida sin importe no dice nada con su fecha en grande.
  else if (fecha && fecha.label !== 'Vencimiento') destacados = [fecha];
  // Un dato largo no se lee mejor en grande: se queda en el resumen.
  if (destacados.some((d) => d.value.length > 60)) destacados = [];
  return { destacados, resto: detalles.filter((d) => !destacados.includes(d)) };
}

/** Desde «1.234,56 €», dos cifras al tamaño normal no caben una al lado de la otra en un móvil de 320 px. */
const CIFRA_LARGA = 10;

/** «47,19 € al año (impuestos incluidos)»: la cifra, en grande, y lo que la acompaña, debajo. */
function partirCifra(valor: string): { cifra: string; nota: string } {
  const m = /^(-?[\d.]+(?:,\d+)?[\s\u00a0]?€)[\s\u00a0]*(.*)$/.exec(valor.trim());
  return m ? { cifra: m[1]!, nota: m[2]!.replace(/^\((.*)\)$/, '$1') } : { cifra: '', nota: '' };
}

/** Línea de pie en HTML a partir de trozos; los vacíos no salen. */
function lineaPie(trozos: string[]): string {
  return trozos.filter(Boolean).join(' · ');
}

function hostDe(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Pie del correo a un cliente: solo los datos que estén en los ajustes. */
function pieCliente(ctx: ContextoMarca, logoPie: string | null): { html: string; text: string[] } {
  const web = ctx.publicUrl ? safeLink(ctx.publicUrl) : null;
  const enlace = (href: string, texto: string) => `<a href="${escapeHtml(href)}" class="sub" style="color:${GRIS};">${escapeHtml(texto)}</a>`;
  const lineasHtml = [
    lineaPie([logoPie ?? `<strong class="val" style="color:${TINTA};">${escapeHtml(ctx.brand)}</strong>`, ctx.activity ? escapeHtml(ctx.activity) : '']),
    ctx.address ? escapeHtml(ctx.address) : '',
    lineaPie([
      web ? enlace(web, hostDe(web)) : '',
      ctx.supportEmail ? enlace(`mailto:${ctx.supportEmail}`, ctx.supportEmail) : '',
      // El número no se parte entre dos líneas.
      ctx.whatsapp ? `<span style="white-space:nowrap;">WhatsApp ${escapeHtml(ctx.whatsapp)}</span>` : '',
    ]),
    web ? lineaPie([enlace(`${web.replace(/\/$/, '')}/aviso-legal`, 'Aviso legal'), enlace(`${web.replace(/\/$/, '')}/privacidad`, 'Privacidad')]) : '',
  ].filter(Boolean);
  const lineasTexto = [
    [ctx.brand, ctx.activity].filter(Boolean).join(' · '),
    ctx.address,
    [web ? hostDe(web) : '', ctx.supportEmail, ctx.whatsapp ? `WhatsApp ${ctx.whatsapp}` : ''].filter(Boolean).join(' · '),
    web ? `Aviso legal: ${web.replace(/\/$/, '')}/aviso-legal · Privacidad: ${web.replace(/\/$/, '')}/privacidad` : '',
  ].filter(Boolean);
  return { html: lineasHtml.join('<br>'), text: lineasTexto };
}

/** Aviso fijo de los correos que no admiten respuesta. */
const AVISO_SIN_RESPUESTA = 'Este mensaje se ha enviado desde una dirección que no admite respuestas. Por favor, no respondas a este correo.';

/**
 * Monta las versiones HTML y de texto de un correo de marca. Pura: la usan las
 * pruebas y el script de capturas. `html` lleva la cabecera y el logotipo por
 * `cid:` (hay que adjuntar `imagenes` en línea); `htmlSinLogo`, la marca en
 * texto, para un transporte que no admite imágenes en línea.
 */
export function renderBrandMail(
  msg: Pick<BrandMail, 'heading' | 'paragraphs' | 'action' | 'enlace' | 'details' | 'footnote' | 'choices' | 'label' | 'preheader' | 'internal' | 'showUrl' | 'noReply' | 'sinFirma' | 'respuesta' | 'pasos'>,
  contexto: ContextoMarca | string = contextoMarca(),
  ajustes: { logoEnPie?: boolean } = {},
): { html: string; htmlSinLogo: string; text: string; imagenes: ImagenCorreo[] } {
  const ctx: ContextoMarca =
    typeof contexto === 'string'
      ? { brand: contexto, logo: null, activity: '', address: '', publicUrl: '', supportEmail: '', whatsapp: '' }
      : contexto;
  const heading = unaLinea(msg.heading, 200);
  const marca = unaLinea(ctx.brand, 80);
  const etiquetaTipo = unaLinea(msg.label ?? (msg.internal ? 'Aviso interno' : ''), 40);
  const preheader = unaLinea(msg.preheader ?? '', 200);
  const enlace = msg.action ? safeLink(msg.action.url) : null;
  const etiqueta = msg.action ? unaLinea(msg.action.label, 80) : '';
  const apoyo = msg.enlace ? safeLink(msg.enlace.url) : null;
  const etiquetaApoyo = msg.enlace ? unaLinea(msg.enlace.label, 80) : '';
  const detalles = (msg.details ?? [])
    .slice(0, 30)
    .map((d) => ({ label: unaLinea(d.label, 80), value: String(d.value ?? '').slice(0, 500) }))
    .filter((d) => d.label.length > 0 && d.value.trim().length > 0);
  const parrafos = (msg.respuesta ? msg.paragraphs : msg.paragraphs.slice(0, 30)).filter((p) => p.trim().length > 0);
  const opciones = (msg.choices ?? [])
    .slice(0, 12)
    .map((c) => ({ label: unaLinea(c.label, 120), url: safeLink(c.url) ?? '', detalle: unaLinea(c.detalle ?? '', 80), boton: unaLinea(c.boton ?? '', 30) }))
    .filter((c) => c.url && c.label.length > 0);
  // Con fichas para elegir, la acción general no compite con ellas: es un enlace.
  const eligiendo = opciones.some((c) => c.boton);
  const copiaEsto = 'Si el botón no funciona, copia esta dirección en el navegador:';
  const nota = msg.footnote ?? '';
  const pasos = (msg.pasos ?? [])
    .slice(0, 9)
    .map((p) => (typeof p === 'string' ? { texto: p } : p))
    .filter((p) => p.texto.trim().length > 0)
    .map((p: PasoCorreo) => ({ texto: p.texto, dibujo: p.dibujo, url: p.enlace ? safeLink(p.enlace.url) : null, etiqueta: unaLinea(p.enlace?.label ?? '', 80) }));
  const dibujos = pasos.flatMap((p) => (p.dibujo ? [p.dibujo.imagen] : []));
  // Firma el equipo, nunca una persona (decisión del presidente, 22-12-2026). Una sola vez, aquí.
  const firma = !msg.internal && !msg.sinFirma && marca ? ['Un saludo,', `El equipo de ${marca}`] : [];
  const logo = ctx.logo ? medidasLogo(ctx.logo) : null;
  const piezas = ctx.logo ? piezasCorreo(ctx.logo, marca, etiquetaTipo) : null;
  const logoPie = msg.internal || ajustes.logoEnPie === false ? null : (piezas?.logoPie ?? null);
  const pie = (conLogo: boolean) =>
    msg.internal ? { html: escapeHtml(PIE_INTERNO), text: [PIE_INTERNO] } : pieCliente({ ...ctx, brand: marca }, conLogo ? logoPie : null);
  const deMarca = piezas
    ? piezas.imagenes.filter((i) => i.cid !== CID_LOGO_PIE || logoPie)
    : ctx.logo
      ? [{ cid: CID_LOGO, filename: 'logo.png', content: ctx.logo }]
      : [];
  const imagenes = [...deMarca, ...dibujos];

  // El botón va detrás de la frase que lo explica, no al final: es lo que se busca al abrir el correo.
  // Un saludo («Hola, Laura:») o una frase que anuncia lo que sigue («…estas solicitudes:», con su lista) no se separan de ello.
  let corte = 0;
  while (corte < parrafos.length && /:$/.test(parrafos[corte]!.trim())) corte++;
  while (corte + 1 < parrafos.length && /^[·•-] /.test(parrafos[corte + 1]!)) corte++;
  const conAccion = !!enlace || opciones.length > 0;
  const { destacados, resto } = separarDestacados(detalles);
  const entrada = conAccion || destacados.length > 0 || pasos.length > 0 ? parrafos.slice(0, corte + 1) : parrafos;
  const despues = parrafos.slice(entrada.length);

  // `word-break`: un buzón o un dominio largo se parte; si no, ensancharía la tarjeta en un móvil.
  const P = (texto: string) => `<p class="txt" style="margin:0 0 16px;font-size:16px;line-height:1.6;color:${TINTA};word-break:break-word;">${msg.respuesta ? conEnlaces(texto) : parrafoHtml(texto)}</p>`;
  const nombreDeFicha = (texto: string) => texto.replace(/^\d+\. /, '');
  const boton = (url: string, texto: string, clase: 'principal' | 'secundario' | 'ficha', leido = '') => {
    const lleno = clase !== 'secundario';
    const alto = clase === 'ficha' ? '11px 22px' : clase === 'principal' ? '18px 36px' : '14px 28px';
    return (
      `<table role="presentation" cellspacing="0" cellpadding="0"${clase === 'ficha' ? '' : ` class="${lleno ? 'btn' : 'btn btn2'}"`} style="margin:${clase === 'principal' ? '26px 0 28px' : clase === 'secundario' ? '0 0 12px' : '0'};">` +
      `<tr><td align="center"${lleno ? ` bgcolor="${BOTON}"` : ''} style="${lleno ? `background:${BOTON};` : `border:1px solid ${TINTA};`}border-radius:999px;mso-padding-alt:${alto};">` +
      `<a href="${escapeHtml(url)}"${leido ? ` aria-label="${escapeHtml(leido)}"` : ''} style="display:inline-block;padding:${alto};font-size:${clase === 'principal' ? '17px' : '16px'};font-weight:${lleno ? 700 : 600};line-height:22px;color:${lleno ? '#ffffff' : TINTA};text-decoration:none;">${escapeHtml(texto)}</a>` +
      '</td></tr></table>'
    );
  };
  const ficha = (c: (typeof opciones)[number], i: number) =>
    `<tr><td class="linea" style="padding:14px 16px 14px 0;${i === 0 ? '' : `border-top:1px solid ${LINEA};`}">` +
    `<span class="val" style="font-size:18px;line-height:1.35;font-weight:700;color:${TINTA};word-break:break-word;">${escapeHtml(c.label)}</span>` +
    `${c.detalle ? `<br><span class="sub" style="font-size:14px;line-height:1.45;color:${GRIS};">${espaciosDuros(escapeHtml(c.detalle))}</span>` : ''}</td>` +
    `<td align="right" class="linea" style="padding:14px 0;${i === 0 ? '' : `border-top:1px solid ${LINEA};`}">${boton(c.url, c.boton || 'Elegir', 'ficha', `${c.boton || 'Elegir'} ${nombreDeFicha(c.label)}`)}</td></tr>`;
  /** En la respuesta de una persona, la dirección de un presupuesto nuestro sola en su línea es la acción del correo: sale como botón. */
  const conBotonDePresupuesto = (texto: string): string[] => {
    const lineas = texto.split(/\r?\n/);
    const i = lineas.findIndex((l) => ctx.publicUrl && l.trim().startsWith(`${ctx.publicUrl}/presupuesto/`) && !/\s/.test(l.trim()));
    const url = i < 0 ? null : safeLink(lineas[i]!.trim());
    if (!url) return [P(texto)];
    const trozos = [lineas.slice(0, i), lineas.slice(i + 1)].map((l) => l.join('\n').trim());
    return [trozos[0] ? P(trozos[0]) : '', boton(url, 'Ver el presupuesto', 'principal'), ...(trozos[1] ? conBotonDePresupuesto(trozos[1]) : [])];
  };

  /** Los datos destacados: una fila con los nombres y otra con los valores, para que queden a la misma altura. */
  const panelDestacados = () => {
    const lados = (i: number) => (i === 0 ? 'padding-left:24px;padding-right:12px;' : 'padding-left:12px;padding-right:24px;');
    const nombres = destacados.map(
      (d, i) => `<td${destacados.length > 1 ? ' width="50%"' : ''} class="dest-td sub" style="${lados(i)}padding-top:18px;font-size:13px;line-height:1.5;color:${GRIS};vertical-align:bottom;">${espaciosDuros(escapeHtml(d.label))}</td>`,
    );
    const valores = destacados.map((d, i) => {
      const { cifra, nota: detalle } = partirCifra(d.value);
      const valor =
        d.label === CODIGO
          ? `<span class="val" style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:24px;line-height:1.4;font-weight:700;color:${TINTA};word-break:break-all;">${escapeHtml(d.value)}</span>`
          : cifra
            ? `<span class="val cifra${cifra.length >= CIFRA_LARGA ? ' larga' : ''}" style="font-size:${cifra.length >= CIFRA_LARGA ? 24 : 28}px;line-height:1.25;font-weight:700;letter-spacing:-.02em;color:${TINTA};font-variant-numeric:tabular-nums;white-space:nowrap;">${espaciosDuros(escapeHtml(cifra))}</span>${detalle ? `<br><span class="sub" style="font-size:13px;line-height:1.45;color:${GRIS};">${espaciosDuros(escapeHtml(detalle))}</span>` : ''}`
            : `<span class="val fecha" style="display:inline-block;padding-top:${destacados.length > 1 ? 5 : 0}px;font-size:18px;line-height:1.35;font-weight:700;color:${TINTA};">${parrafoHtml(d.value).replace(/ de (\d{4})$/, ' de&nbsp;$1')}</span>`;
      return `<td class="dest-td" style="${lados(i)}padding-bottom:18px;vertical-align:top;">${valor}</td>`;
    });
    return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="dest" style="margin:22px 0 ${conAccion ? '0' : '24px'};background:${PAPEL};border-radius:14px;"><tr>${nombres.join('')}</tr><tr>${valores.join('')}</tr></table>`;
  };

  /** El número, del color del botón: es el que ningún modo oscuro cambia. */
  const listaDePasos = (conImagenes: boolean) =>
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:${destacados.length > 0 ? 24 : 8}px 0 ${conAccion ? 0 : 24}px;">${pasos
      .map((p, i) => {
        const dibujo = conImagenes ? p.dibujo : undefined;
        const hueco = i === pasos.length - 1 ? 0 : dibujo ? 26 : 16;
        return (
          `<tr><td width="28" style="width:28px;padding:0 14px ${hueco}px 0;vertical-align:top;"><table role="presentation" cellspacing="0" cellpadding="0"><tr>` +
          `<td align="center" width="28" height="28" bgcolor="${BOTON}" style="width:28px;height:28px;background:${BOTON};border-radius:999px;font-size:15px;line-height:28px;font-weight:700;color:#ffffff;">${i + 1}</td></tr></table></td>` +
          `<td class="txt" style="padding:2px 0 ${hueco}px;font-size:16px;line-height:1.5;color:${TINTA};vertical-align:top;word-break:break-word;">${parrafoHtml(p.texto)}` +
          (p.url ? `<br><a href="${escapeHtml(p.url)}" class="val" style="color:${TINTA};font-weight:600;">${escapeHtml(p.etiqueta)}</a>` : '') +
          (dibujo
            ? `<img src="cid:${dibujo.imagen.cid}" width="${dibujo.ancho}" height="${dibujo.alto}" alt="" style="display:block;width:100%;max-width:${dibujo.ancho}px;height:auto;margin-top:12px;border:0;border-radius:12px;">`
            : '') +
          '</td></tr>'
        );
      })
      .join('')}</table>`;

  const cabecera = (conLogo: boolean) => {
    if (conLogo && piezas) return piezas.cabecera;
    const marcaHtml = conLogo && logo
      ? `<img src="cid:${CID_LOGO}" width="${logo.width}" height="${logo.height}" alt="${escapeHtml(marca)}" style="display:block;border:0;outline:none;text-decoration:none;">`
      : // Sin logotipo: la marca en blanco con el guion cian, el motivo del logotipo.
        // El cursor cian es de Nubimio: con otra marca no se pone.
        `<span style="font-size:20px;font-weight:700;letter-spacing:-.01em;color:#ffffff;">${escapeHtml(marca)}</span>` +
        (marca.toLowerCase() === 'nubimio' ? '<span style="font-size:20px;font-weight:700;color:#0bb5d8;">_</span>' : '');
    return `<tr><td class="pad" bgcolor="${TINTA}" style="background:${TINTA};background-image:linear-gradient(${TINTA},${TINTA});padding:28px 40px;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td style="vertical-align:middle;">${marcaHtml}</td>${
      etiquetaTipo
        ? `<td align="right" style="vertical-align:middle;font-size:15px;font-weight:600;color:#a7aebe;">${escapeHtml(etiquetaTipo)}</td>`
        : ''
    }</tr></table></td></tr>`;
  };

  const nota14 = (html: string) => `<p class="sub" style="margin:18px 0 0;font-size:14px;line-height:1.55;color:${GRIS};word-break:break-word;">${html}</p>`;
  const cuerpo = (conImagenes: boolean) => [
    '<tr><td class="pad" style="padding:38px 40px 40px;">',
    msg.respuesta ? '' : `<h1 style="margin:0 0 16px;font-size:30px;line-height:1.2;font-weight:700;letter-spacing:-.02em;color:${TINTA};word-break:break-word;">${tituloHtml(heading)}</h1>`,
    ...entrada.flatMap((p) => (msg.respuesta ? conBotonDePresupuesto(p) : [P(p)])),
    destacados.length > 0 ? panelDestacados() : '',
    pasos.length > 0 ? listaDePasos(conImagenes) : '',
    eligiendo ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:8px 0 20px;">${opciones.map(ficha).join('')}</table>` : '',
    !eligiendo && opciones.length > 0 ? `<div style="margin:26px 0 ${enlace ? '0' : '28px'};">${opciones.map((c) => boton(c.url, c.label, 'secundario')).join('')}</div>` : '',
    enlace && !eligiendo ? boton(enlace, etiqueta, 'principal') : '',
    ...despues.map(P),
    enlace && eligiendo ? `<p style="margin:0 0 16px;font-size:16px;line-height:1.6;"><a href="${escapeHtml(enlace)}" class="val" style="color:${TINTA};font-weight:600;">${escapeHtml(etiqueta)}</a></p>` : '',
    resto.length > 0
      ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0"${resto.some((d) => valorLargo(d.value)) ? ' class="apila"' : ''} style="margin:24px 0 4px;border-collapse:collapse;">${resto
          .map(
            (d) =>
              `<tr><td class="lbl linea" style="padding:11px 16px 11px 0;border-top:1px solid ${LINEA};font-size:14px;line-height:1.5;color:${GRIS};vertical-align:top;${d.label.length <= ETIQUETA_CORTA ? 'white-space:nowrap;' : ''}">${espaciosDuros(escapeHtml(d.label))}</td>` +
              `<td align="right" class="val linea" style="padding:11px 0;border-top:1px solid ${LINEA};font-size:14px;line-height:1.5;font-weight:600;color:${TINTA};font-variant-numeric:tabular-nums;vertical-align:top;word-break:break-word;">${valorHtml(d.label, d.value)}</td></tr>`,
          )
          .join('')}</table>`
      : '',
    apoyo
      ? `<p class="txt" style="margin:20px 0 0;font-size:16px;line-height:1.6;color:${TINTA};"><a href="${escapeHtml(apoyo)}" class="val" style="color:${TINTA};font-weight:600;">${escapeHtml(etiquetaApoyo)}</a></p>`
      : '',
    nota ? nota14(parrafoHtml(nota)) : '',
    firma.length > 0 ? `<p class="txt" style="margin:26px 0 0;font-size:16px;line-height:1.6;color:${TINTA};">${firma.map(escapeHtml).join('<br>')}</p>` : '',
    enlace && msg.showUrl
      ? `<p class="sub linea" style="margin:28px 0 0;padding-top:18px;border-top:1px solid ${LINEA};font-size:13px;line-height:1.55;color:${GRIS};">${copiaEsto}<br><span style="word-break:break-all;">${escapeHtml(enlace)}</span></p>`
      : '',
    '</td></tr>',
  ].join('');
  const pieHtml = (conLogo: boolean) =>
    `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:${ANCHO_CAJA}px;"><tr><td class="pad sub" style="word-break:break-word;padding:24px 40px 8px;font-size:13px;line-height:1.7;color:${GRIS};">` +
    `${msg.noReply ? `<span style="display:block;margin-bottom:12px;">${AVISO_SIN_RESPUESTA}</span>` : ''}${pie(conLogo).html}</td></tr></table>`;

  const montar = (conLogo: boolean) =>
    [
      '<!DOCTYPE html>',
      '<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
      '<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">',
      `<title>${escapeHtml(heading)}</title><style>${ESTILOS}</style></head>`,
      `<body style="margin:0;padding:0;background:${POZO};font-family:${FUENTE};color:${TINTA};">`,
      preheader
        ? `<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;">${escapeHtml(preheader)}</div>`
        : '',
      `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="exterior" style="background:${POZO};"><tr><td align="center" class="exterior-td" style="padding:32px 12px;font-family:${FUENTE};">`,
      `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" class="caja" style="max-width:${ANCHO_CAJA}px;background:#ffffff;border-radius:20px;overflow:hidden;">`,
      cabecera(conLogo),
      cuerpo(conLogo),
      '</table>',
      pieHtml(conLogo),
      '</td></tr></table></body></html>',
    ].join('');

  const lineas: string[] = msg.respuesta ? [] : [heading, ''];
  const enTexto = (p: string) => lineas.push(sinMarcas(p.slice(0, 5000)), '');
  if (pasos.length > 0) {
    entrada.forEach(enTexto);
    for (const d of destacados) lineas.push(`${d.label}: ${sinMarcas(d.value)}`, '');
    pasos.forEach((p, i) => lineas.push(`${i + 1}. ${sinMarcas(p.texto)}`, ...(p.url ? [`   ${p.etiqueta}: ${p.url}`] : [])));
    lineas.push('');
    despues.forEach(enTexto);
  } else parrafos.forEach(enTexto);
  for (const d of pasos.length > 0 ? resto : detalles) lineas.push(`${d.label}: ${sinMarcas(d.value)}`);
  if ((pasos.length > 0 ? resto : detalles).length > 0) lineas.push('');
  for (const c of opciones) lineas.push(`${c.label}${c.detalle ? ` (${c.detalle})` : ''}: ${c.url}`);
  if (opciones.length > 0) lineas.push('');
  if (enlace) lineas.push(`${etiqueta}: ${enlace}`, '');
  if (apoyo) lineas.push(`${etiquetaApoyo}: ${apoyo}`, '');
  if (nota) lineas.push(sinMarcas(nota), '');
  if (firma.length > 0) lineas.push(...firma, '');
  if (msg.noReply) lineas.push(AVISO_SIN_RESPUESTA, '');
  lineas.push('--', ...pie(false).text);
  return { html: montar(true), htmlSinLogo: montar(false), text: lineas.join('\n'), imagenes };
}

/**
 * Los correos a un cliente llevan al pie «Habla con nosotros por WhatsApp…»
 * con su código, solo con WhatsApp activo y número público. Los avisos al
 * administrador, no.
 */
function conLineaWhatsapp(msg: BrandMail): BrandMail {
  if (!msg.workspaceId || msg.kind === 'admin_notice') return msg;
  const linea = lineaWhatsapp(getWorkspace(msg.workspaceId)?.client_code);
  if (!linea) return msg;
  return { ...msg, footnote: msg.footnote ? `${msg.footnote}\n\n${linea}` : linea };
}

/** Adjuntos que admite Mailway por mensaje (`MAX_ADJUNTOS`), contando las imágenes en línea. */
const MAX_ADJUNTOS_MAILWAY = 5;

export interface MensajeDeMarca {
  asunto: string;
  html: string;
  htmlSinImagenes: string;
  text: string;
  imagenes: ImagenCorreo[];
}

/** Lo que recibirá el destinatario: lo mismo para enviarlo que para la vista previa. */
export function montarBrandMail(msg: BrandMail): MensajeDeMarca {
  const conLinea = conLineaWhatsapp(msg);
  const base = contextoMarca();
  const ctx: ContextoMarca = {
    ...base,
    // Si la nota ya invita a escribir por WhatsApp (con su código), el número no se repite en el pie.
    ...(conLinea === msg ? {} : { whatsapp: '' }),
    ...(msg.pieBreve ? { activity: '', address: '' } : {}),
  };
  // Con las dos imágenes de la marca caben tres más, entre adjuntos y dibujos de los pasos: con cuatro, el pie lleva el nombre en texto.
  const propios = (msg.attachments ?? []).length + (msg.pasos ?? []).filter((p) => typeof p !== 'string' && p.dibujo).length;
  const { html, htmlSinLogo, text, imagenes } = renderBrandMail(conLinea, ctx, { logoEnPie: propios + 2 <= MAX_ADJUNTOS_MAILWAY });
  return {
    asunto: unaLinea(msg.subject, 200) || unaLinea(msg.heading, 200),
    html: ctx.logo ? html : htmlSinLogo,
    htmlSinImagenes: htmlSinLogo,
    text,
    imagenes,
  };
}

type ResultadoBrandMail = { ok: true; transport?: 'smtp' | 'mailway'; messageId?: string } | { ok: false; error: string; incierto?: boolean };

/**
 * Tipos de correo sin alerta general al fallar: los que no van a un cliente,
 * los que envía una persona que ve el error en ese momento y los que ya abren
 * su propia alerta o asunto pendiente. Es una lista de excepciones para que un
 * tipo nuevo avise sin tener que apuntarlo aquí.
 */
const FALLO_CON_AVISO_PROPIO: ReadonlySet<string> = new Set([
  'admin_notice',
  'test',
  'preparado',
  'quote',
  'quote_accepted',
  'invoice',
  'invoice_paid',
  'invoice_overdue',
  'mailbox_full',
  'renewal_reminder',
  'renewal_notice',
  'request_reply',
  'assistant_usage',
  'legal_supresion',
]);

/**
 * Un correo a un cliente que no sale abre una alerta para la administración, y
 * el siguiente envío correcto del mismo tipo a la misma cuenta la cierra. Los
 * envíos automáticos (bienvenida, enlace de acceso) descartan el resultado: sin
 * esto, el fallo solo constaba en el registro de correos.
 */
function anotarResultado(msg: BrandMail, res: ResultadoBrandMail): void {
  const kind = msg.kind ?? 'brand';
  if (msg.internal || FALLO_CON_AVISO_PROPIO.has(kind)) return;
  try {
    const ws = msg.workspaceId ? getWorkspace(msg.workspaceId) : undefined;
    const dedupeKey = `correo:${ws?.id ?? 'sin_cuenta'}:${kind}:sin_enviar`;
    if (res.ok) {
      resolveAlertsByDedupe(dedupeKey);
      return;
    }
    // El motivo del servidor de correo suele repetir la dirección del destinatario: no se copia en la alerta.
    const motivo = unaLinea(motivoDeEnvio(res.error, !!ws), 300).replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g, '(dirección)');
    const alerta = {
      severity: 'warning' as const,
      // El prefijo `portal_` lo marca como aviso interno (`esAvisoInterno`): el cliente no lo ve.
      type: 'portal_mail_failed',
      title: ws ? `No se ha podido enviar un correo a ${ws.name}` : 'No se ha podido enviar un correo a un usuario',
      // Sin cuenta no hay asunto: la alerta no se borraría con los datos de la persona.
      message: ws ? `«${unaLinea(msg.subject, 150)}»: ${motivo}` : motivo,
      explanation: 'El correo no ha llegado a su destinatario. Revisa el motivo en el registro de correos y vuelve a enviarlo. La alerta se cierra con el siguiente envío correcto del mismo tipo.',
      dedupeKey,
    };
    if (ws) fireWorkspaceAlert({ ...alerta, workspaceId: ws.id });
    else fireAlert(alerta);
  } catch (err) {
    console.warn(`[correo] no se ha podido anotar el resultado de un envío: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Envía un correo de marca por el transporte elegido. Nunca lanza: devuelve el motivo si no se ha podido. */
export async function sendBrandMail(msg: BrandMail): Promise<ResultadoBrandMail> {
  const res = await enviarBrandMail(msg);
  anotarResultado(msg, res);
  return res;
}

async function enviarBrandMail(msg: BrandMail): Promise<ResultadoBrandMail> {
  try {
    const to = (msg.to ?? '').trim();
    if (!EMAIL_RE.test(to) || to.length > 200) return { ok: false, error: 'La dirección de destino no es válida.' };
    const replyTo = msg.noReply ? '' : (msg.replyTo ?? supportEmail()).trim();
    const m = montarBrandMail(msg);
    const headers =
      msg.internal && msg.soloSkyway
        ? cabeceraDeAviso({ asunto: m.asunto, texto: m.text, html: m.html, htmlSinImagenes: m.htmlSinImagenes, idempotencyKey: msg.idempotencyKey })
        : undefined;
    const r = await deliverMail(
      {
        to,
        subject: m.asunto,
        text: m.text,
        html: m.html,
        htmlSinImagenes: m.htmlSinImagenes,
        headers,
        // Vacío (y no `undefined`): con `undefined`, el transporte pondría el de soporte.
        replyTo: msg.noReply ? '' : EMAIL_RE.test(replyTo) ? replyTo : undefined,
        attachments: [
          ...m.imagenes.map((i) => ({ filename: i.filename, content: i.content, contentType: 'image/png', contentId: i.cid })),
          ...(msg.attachments ?? []),
        ],
      },
      { kind: msg.kind ?? 'brand', workspaceId: msg.workspaceId ?? null, idempotencyKey: msg.idempotencyKey, sinRespaldo: msg.sinRespaldo, antesDeEnviar: msg.antesDeEnviar },
    );
    return r;
  } catch (err) {
    return { ok: false, error: (err instanceof Error ? err.message : 'error desconocido').slice(0, 300) };
  }
}

/** Correo donde avisar al administrador: el de los ajustes de presupuestos o el del perfil fiscal. */
export function adminNotifyEmail(): string {
  const ajuste = safeParse<{ notifyEmail?: unknown }>(getSetting('quotes'), {}).notifyEmail;
  if (typeof ajuste === 'string' && EMAIL_RE.test(ajuste.trim())) return ajuste.trim();
  const e = getBillingProfile().email.trim();
  return EMAIL_RE.test(e) ? e : '';
}

/**
 * Avisos para el administrador que se guardan como alertas de la cuenta
 * (presupuestos, solicitudes, transferencias, cobros que no cuadran, fallos de envío). No son para el
 * cliente y pueden llevar datos internos: ni el Área de clientes ni el panel
 * se los enseñan a quien no es administrador.
 */
export function esAvisoInterno(type: string): boolean {
  return type === 'negocio' || type === 'ia_sin_sesion' || type === 'cambio_sin_sesion' || type === 'cobro_destino' || type === 'por_aprobar' || type === 'trabajo_pagado' || type === 'invoice_email_failed' || type === 'overdue_notice_failed' || type === 'overdue_held' || type === 'overdue_unconfirmed' || /^(quote|request|portal|qonto|stripe)_/.test(type);
}

/**
 * Lo único que el Área de clientes enseña de las alertas: el estado de los
 * pagos de la propia cuenta. Es una lista cerrada porque el resto se escribe
 * para la administración (un despliegue fallido trae detalles de Docker; un
 * cobro descuadrado, lo que hizo Stripe): un tipo nuevo no llega al cliente
 * hasta que alguien lo añade aquí sabiendo que su texto es para él.
 */
const AVISOS_PARA_CLIENTE: ReadonlySet<string> = new Set(['ws_invoice_overdue', 'ws_ai_suspended', 'ws_reactivated', 'ws_cancelled']);

export function esAvisoParaCliente(type: string): boolean {
  return AVISOS_PARA_CLIENTE.has(type);
}

/**
 * Aviso al administrador: alerta en el panel siempre y, si hay SMTP y destino,
 * también por correo. Nunca lanza. Un correo que no sale a la primera se repite
 * hasta que sale (`avisosporenviar.ts`): quien llama no tiene que hacerlo.
 * Devuelve `false` solo si no ha salido y tampoco se ha podido apuntar.
 */
export async function notifyAdmin(n: {
  subject: string;
  heading: string;
  paragraphs: string[];
  /** Resumen del aviso (Cliente, Cuenta, Importe…): los datos van aquí, no en una frase. */
  details?: { label: string; value: string }[];
  /** Frase de la bandeja de entrada. */
  preheader?: string;
  /** Etiqueta de la cabecera; por defecto «Aviso interno». */
  label?: string;
  action?: { label: string; url: string };
  alertTitle?: string;
  alertMessage?: string;
  workspaceId?: string | null;
  /** Tipo de la alerta (por defecto `negocio`). */
  type?: string;
  /** Clave de deduplicación de la alerta (por defecto, ninguna: una alerta por aviso). */
  dedupeKey?: string;
  /** Sin nada escrito por otra persona: ver `BrandMail.soloSkyway`. */
  soloSkyway?: boolean;
  /** Solo la alerta, sin correo (p. ej. cuando el correo ya se ha agrupado aparte). */
  skipEmail?: boolean;
}): Promise<boolean> {
  try {
    const title = unaLinea(n.alertTitle ?? n.heading, 200);
    // En la alerta del panel van también los datos del resumen: sin ellos el aviso no dice de quién es.
    const resumen = (n.details ?? []).filter((d) => d.value && d.value.trim()).map((d) => `${d.label}: ${d.value}`).join(' · ');
    const message = (n.alertMessage ?? sinMarcas([...n.paragraphs, resumen].join(' ').trim())).slice(0, 600);
    // Quiet: el correo de marca ya es el canal externo; sin él la misma
    // incidencia llegaría además por los canales de alertas de la plataforma.
    if (n.workspaceId) {
      fireWorkspaceAlert({
        severity: 'info',
        workspaceId: n.workspaceId,
        type: n.type ?? 'negocio',
        title,
        message,
        dedupeKey: n.dedupeKey ?? `negocio:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`,
        quiet: true,
      });
    } else {
      fireAlert({
        severity: 'info',
        type: n.type ?? 'negocio',
        title,
        message,
        dedupeKey: n.dedupeKey,
        quiet: true,
      });
    }
  } catch {
    /* la alerta nunca debe romper la acción que la produce */
  }
  if (n.skipEmail) return true;
  const to = adminNotifyEmail();
  if (!to || !canSendMail()) return true;
  const correo: CorreoAviso = {
    subject: n.subject,
    heading: n.heading,
    paragraphs: n.paragraphs,
    details: n.details,
    preheader: n.preheader,
    label: n.label,
    soloSkyway: n.soloSkyway,
    action: n.action,
    workspaceId: n.workspaceId ?? null,
  };
  // Antes de la primera espera: queda guardado a la vez que lo que se avisa.
  let id: string | null = null;
  try {
    id = apuntarAviso(correo);
  } catch (err) {
    console.warn(`[correo] no se ha podido apuntar un aviso a la administración: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Dentro de una transacción sale al guardarse: si se deshace, no ha pasado nada que contar.
  await new Promise<void>((seguir) => trasGuardar(seguir));
  const res = await sendBrandMail({ ...correo, to, kind: 'admin_notice', internal: true, idempotencyKey: id ? claveDeEnvio('avisos', to, [id], correo) : undefined });
  if (!res.ok) auditSystem('brand_mail_failed', `aviso al administrador: ${res.error}`);
  if (id) cerrarIntento(id, res.ok);
  return res.ok || id !== null;
}
