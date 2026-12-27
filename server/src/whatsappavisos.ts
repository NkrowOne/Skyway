/**
 * WhatsApp de Nubimio: ajustes, teléfonos y cola de salida.
 *
 * Es la parte del WhatsApp sin dependencias de negocio (solo la base de datos
 * y el cifrado), para que la importen sin ciclos quienes tienen que avisar a
 * Eduardo: el registrador (saldo de Dondominio), los cobros y las altas.
 *
 * - Ajustes en `settings` (`whatsapp`, JSON). El token de Meta y el secreto de
 *   la aplicación van aparte y cifrados (AES-256-GCM, la clave de
 *   `servers.ts`): nunca se devuelven, solo `hasToken`/`hasAppSecret`.
 * - La cola (`whatsapp_salida`) la vacía el bot. Un aviso con `clave` sale una
 *   sola vez hasta que se olvida (`olvidarAviso`, cuando cambia lo que lo
 *   provocó). Los no urgentes esperan al final del horario de silencio.
 */
import crypto from 'crypto';
import { getSetting, negocioRun, setSetting } from './db';
import { cifrarToken, descifrarToken } from './servers';
import { id as newId, safeParse } from './util';
import { esUsuario } from './whatsappidentidad';

export interface Silencio {
  /** «HH:MM», hora de Madrid. */
  desde: string;
  hasta: string;
}

export interface WhatsappAjustes {
  activo: boolean;
  /** Número público, solo para mostrar en correos, facturas y el Área de clientes (E.164 sin +). */
  numeroPublico: string;
  verifyToken: string;
  phoneNumberId: string;
  wabaId: string;
  graphVersion: string;
  /** Servicio de Skyway donde corre el bot (recibe las variables). */
  serviceId: string;
  /** Número de Eduardo (E.164 sin +). */
  adminNumber: string;
  /** Hash scrypt del PIN de Eduardo (nunca sale por la API). */
  adminPinHash: string;
  dondominioUmbralCents: number;
  silencio: Silencio;
  /** Respuestas con IA al día entre todos los números (0: sin IA). */
  topeIaDiario: number;
  /** Respuestas con IA al día de un mismo número (0: sin IA). */
  topeIaPorNumero: number;
  topeAccionesDiario: number;
  /** Dónde se envían las fotografías de un cambio; vacío, el correo de ayuda. Skyway tiene que leer ese buzón. */
  correoCambios: string;
}

const AJUSTE = 'whatsapp';
const AJUSTE_TOKEN = 'whatsapp.token';
const AJUSTE_APP_SECRET = 'whatsapp.appSecret';

export const AJUSTES_POR_DEFECTO: WhatsappAjustes = {
  activo: false,
  numeroPublico: '',
  verifyToken: '',
  phoneNumberId: '',
  wabaId: '',
  graphVersion: 'v23.0',
  serviceId: '',
  adminNumber: '',
  adminPinHash: '',
  dondominioUmbralCents: 3000,
  silencio: { desde: '22:00', hasta: '08:00' },
  topeIaDiario: 500,
  topeIaPorNumero: 30,
  topeAccionesDiario: 200,
  correoCambios: '',
};

const HORA_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function texto(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function entero(v: unknown, def: number, min: number, max: number): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : def;
}

/** Ajustes guardados, con lo que falte o no sea válido en su valor por defecto. */
export function leerAjustesWhatsapp(): WhatsappAjustes {
  const raw = safeParse<Record<string, unknown>>(getSetting(AJUSTE), {});
  const d = AJUSTES_POR_DEFECTO;
  const sil = (raw.silencio && typeof raw.silencio === 'object' ? raw.silencio : {}) as Record<string, unknown>;
  return {
    activo: raw.activo === true,
    numeroPublico: normalizarTelefono(texto(raw.numeroPublico, 30)) ?? '',
    verifyToken: texto(raw.verifyToken, 200),
    phoneNumberId: texto(raw.phoneNumberId, 40),
    wabaId: texto(raw.wabaId, 40),
    graphVersion: /^v\d{1,3}\.\d{1,2}$/.test(texto(raw.graphVersion, 10)) ? texto(raw.graphVersion, 10) : d.graphVersion,
    serviceId: texto(raw.serviceId, 80),
    adminNumber: normalizarTelefono(texto(raw.adminNumber, 30)) ?? '',
    adminPinHash: texto(raw.adminPinHash, 400),
    dondominioUmbralCents: entero(raw.dondominioUmbralCents, d.dondominioUmbralCents, 0, 10_000_000),
    silencio: {
      desde: HORA_RE.test(texto(sil.desde, 5)) ? texto(sil.desde, 5) : d.silencio.desde,
      hasta: HORA_RE.test(texto(sil.hasta, 5)) ? texto(sil.hasta, 5) : d.silencio.hasta,
    },
    topeIaDiario: entero(raw.topeIaDiario, d.topeIaDiario, 0, 100_000),
    topeIaPorNumero: entero(raw.topeIaPorNumero, d.topeIaPorNumero, 0, 10_000),
    topeAccionesDiario: entero(raw.topeAccionesDiario, d.topeAccionesDiario, 0, 100_000),
    correoCambios: texto(raw.correoCambios, 200),
  };
}

export function guardarAjustesWhatsapp(a: WhatsappAjustes): void {
  setSetting(AJUSTE, JSON.stringify(a));
}

/** El token de Meta y el secreto de la aplicación: descifrados solo para escribirlos en el bot. */
export function secretosWhatsapp(): { token: string | null; appSecret: string | null } {
  return { token: descifrarToken(getSetting(AJUSTE_TOKEN)), appSecret: descifrarToken(getSetting(AJUSTE_APP_SECRET)) };
}

export function hayTokenWhatsapp(): boolean {
  return !!getSetting(AJUSTE_TOKEN);
}

export function hayAppSecretWhatsapp(): boolean {
  return !!getSetting(AJUSTE_APP_SECRET);
}

/** Guarda (cifrado) o borra (cadena vacía) un secreto. */
export function guardarSecretoWhatsapp(cual: 'token' | 'appSecret', valor: string): void {
  setSetting(cual === 'token' ? AJUSTE_TOKEN : AJUSTE_APP_SECRET, valor ? cifrarToken(valor) : null);
}

/** Verify token para el webhook de Meta: Skyway lo genera la primera vez. */
export function asegurarVerifyToken(): string {
  const a = leerAjustesWhatsapp();
  if (a.verifyToken) return a.verifyToken;
  const nuevo = crypto.randomBytes(24).toString('base64url');
  guardarAjustesWhatsapp({ ...a, verifyToken: nuevo });
  return nuevo;
}

// ---------- teléfonos ----------

/** Prefijos de país que se reconocen al escribir un número sin «+» (el resto se toma tal cual). */
const PREFIJOS = ['34', '351', '33', '376', '49', '39', '44', '353', '31', '32', '1'];

/**
 * Teléfono en E.164 sin «+» (el `wa_id` de Meta): «+34 600 11 22 33»,
 * «0034600112233» y «600112233» dan «34600112233». España por defecto: un
 * número nacional de 9 cifras que empieza por 6, 7, 8 o 9 lleva el 34. Null si
 * no lo parece.
 */
export function normalizarTelefono(texto: string | null | undefined): string | null {
  if (!texto) return null;
  const limpio = texto.replace(/[\s().\-/]/g, '');
  let digitos: string | null = null;
  if (/^\+\d{7,15}$/.test(limpio)) digitos = limpio.slice(1);
  else if (/^00\d{7,15}$/.test(limpio)) digitos = limpio.slice(2);
  else if (/^[6789]\d{8}$/.test(limpio)) digitos = `34${limpio}`;
  else if (/^\d{10,15}$/.test(limpio) && PREFIJOS.some((p) => limpio.startsWith(p))) digitos = limpio;
  if (!digitos || !/^[1-9]\d{6,14}$/.test(digitos)) return null;
  return digitos;
}

/** «+34 ··· ·· 12 34»: lo justo para reconocer el número en un correo. De quien no lo enseña, «usuario ···1234». */
export function telefonoEnmascarado(waId: string): string {
  if (esUsuario(waId)) return `usuario ···${waId.slice(-4)}`;
  const prefijo = PREFIJOS.find((p) => waId.startsWith(p) && waId.length - p.length >= 6) ?? '';
  const resto = waId.slice(prefijo.length);
  return `${prefijo ? `+${prefijo} ` : '+'}··· ·· ${resto.slice(-4, -2)} ${resto.slice(-2)}`;
}

/** «+34 600 11 22 33» para mostrar el número público. */
export function telefonoLegible(waId: string): string {
  if (waId.startsWith('34') && waId.length === 11) {
    const n = waId.slice(2);
    return `+34 ${n.slice(0, 3)} ${n.slice(3, 5)} ${n.slice(5, 7)} ${n.slice(7)}`;
  }
  return `+${waId}`;
}

/**
 * Línea de promoción de los correos, las facturas y el Área de clientes (texto
 * de Diseño). Null si WhatsApp no está activo o no hay número público.
 */
export function lineaWhatsapp(codigoCliente: string | null | undefined): string | null {
  const a = leerAjustesWhatsapp();
  if (!a.activo || !a.numeroPublico) return null;
  const numero = telefonoLegible(a.numeroPublico);
  return codigoCliente
    ? `Habla con nosotros por WhatsApp: ${numero}. Tu código de cliente es ${codigoCliente}.`
    : `Habla con nosotros por WhatsApp: ${numero}.`;
}

// ---------- horario de silencio ----------

/** Minutos desde medianoche en Madrid. */
function minutosMadrid(ms: number): number {
  const partes = new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(ms));
  const h = Number(partes.find((p) => p.type === 'hour')?.value ?? 0) % 24;
  const m = Number(partes.find((p) => p.type === 'minute')?.value ?? 0);
  return h * 60 + m;
}

function aMinutos(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** Momento en que puede salir un aviso no urgente creado en `ahora`: ya, o al final del silencio. */
export function finDelSilencio(ahora: number, silencio: Silencio): number {
  const desde = aMinutos(silencio.desde);
  const hasta = aMinutos(silencio.hasta);
  if (desde === hasta) return ahora;
  const m = minutosMadrid(ahora);
  const dentro = desde < hasta ? m >= desde && m < hasta : m >= desde || m < hasta;
  if (!dentro) return ahora;
  const espera = (hasta - m + 24 * 60) % (24 * 60);
  // Al minuto en punto: los segundos que ya pasaron no se descuentan (sale como mucho un minuto tarde).
  return ahora + espera * 60_000;
}

// ---------- cola de salida ----------

export interface Boton {
  id: string;
  titulo: string;
}

export interface NuevoMensajeSalida {
  waId: string;
  texto: string;
  /** Nota en letra pequeña debajo del mensaje: 60 caracteres como mucho. */
  pie?: string;
  botones?: Boton[];
  /** `aviso_admin` (a Eduardo), `respuesta` (de Eduardo a un cliente), `aviso_cliente`, `recordatorio` (antes de cerrar una conversación) o `despedida` (al finalizarla). */
  tipo: 'aviso_admin' | 'respuesta' | 'aviso_cliente' | 'recordatorio' | 'despedida';
  /** El mensaje de Eduardo que se envía: el bot lo marca con un ✅ cuando sale. */
  acuseWamid?: string;
  conversationId?: string | null;
  urgente?: boolean;
  /** Además de lo que marque el horario de silencio, no sale antes de este momento. */
  noAntesDe?: number;
}

/** Encola un mensaje para el bot. Devuelve su id. */
export function encolarSalida(m: NuevoMensajeSalida, dedupeKey: string | null = null, ahora = Date.now()): string | null {
  const id = newId('wso');
  const noAntes = Math.max(m.urgente ? ahora : finDelSilencio(ahora, leerAjustesWhatsapp().silencio), m.noAntesDe ?? 0);
  const n = negocioRun(
    `INSERT OR IGNORE INTO whatsapp_salida (id, wa_id, texto, pie, botones, tipo, acuse_wamid, conversation_id, dedupe_key, no_antes_de, estado, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pendiente', ?, ?)`,
    id,
    m.waId,
    m.texto.slice(0, 4000),
    m.pie ?? null,
    m.botones?.length ? JSON.stringify(m.botones.slice(0, 3)) : null,
    m.tipo,
    m.acuseWamid ?? null,
    m.conversationId ?? null,
    dedupeKey,
    noAntes,
    ahora,
    ahora,
  );
  return n === 1 ? id : null;
}

interface AvisoAdmin {
  clave?: string;
  texto: string;
  pie?: string;
  urgente?: boolean;
  conversationId?: string | null;
  botones?: Boton[];
  noAntesDe?: number;
}

/**
 * Aviso a Eduardo por WhatsApp. Con `clave`, sale una sola vez hasta que se
 * olvide (`olvidarAviso`). Sin número de Eduardo o con WhatsApp apagado no hace
 * nada. Nunca lanza: un aviso no puede romper lo que lo provoca.
 */
export function avisarAdminWhatsapp(a: AvisoAdmin): boolean {
  return encolarAvisoAdmin(a) !== null;
}

/** Lo mismo, y devuelve su identificador en la cola: null si no ha entrado. */
export function encolarAvisoAdmin(a: AvisoAdmin): string | null {
  try {
    const ajustes = leerAjustesWhatsapp();
    if (!ajustes.activo || !ajustes.adminNumber) return null;
    const ahora = Date.now();
    if (a.clave) {
      const nuevo = negocioRun('INSERT OR IGNORE INTO whatsapp_avisos (clave, created_at) VALUES (?, ?)', a.clave, ahora);
      if (nuevo !== 1) return null;
    }
    return encolarSalida({ waId: ajustes.adminNumber, texto: a.texto, pie: a.pie, tipo: 'aviso_admin', urgente: a.urgente, conversationId: a.conversationId, botones: a.botones, noAntesDe: a.noAntesDe }, null, ahora);
  } catch {
    return null;
  }
}

/** Cambia el texto de un aviso que espera su resumen y lo deja salir. Uno que ya ha salido no se toca. */
export function completarAvisoAdmin(id: string, texto: string | null, ahora = Date.now()): boolean {
  return negocioRun("UPDATE whatsapp_salida SET texto = COALESCE(?, texto), no_antes_de = ?, updated_at = ? WHERE id = ? AND tipo = 'aviso_admin' AND estado = 'pendiente'", texto?.slice(0, 4000) ?? null, ahora, ahora, id) === 1;
}

/** Lo que provocó el aviso ha cambiado: el siguiente vuelve a salir. */
export function olvidarAviso(clave: string): void {
  negocioRun('DELETE FROM whatsapp_avisos WHERE clave = ?', clave);
}
