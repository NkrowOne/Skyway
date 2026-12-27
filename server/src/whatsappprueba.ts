/**
 * Prueba firmada de Meta: lo que demuestra que un número ha escrito de verdad.
 *
 * La clave `skw_` del bot no basta para actuar en nombre de un número: con ella
 * sola, quien la tuviera podría confirmar acciones, verificar números o hablar
 * como la administración con cualquier `waId`. Por eso cada ruta que actúa en
 * nombre de un número exige además la prueba: el cuerpo crudo del webhook tal
 * como llegó de Meta (en base64) y su cabecera `X-Hub-Signature-256`. Skyway
 * tiene el secreto de la aplicación de Meta («WhatsApp», cifrado) y
 * comprueba aquí:
 *
 * - el HMAC SHA-256 del cuerpo con ese secreto, en tiempo constante;
 * - que el cuerpo trae un mensaje con ese `wamid`, escrito desde ese `waId`;
 * - que su `timestamp` (el de Meta) es de hace menos de 10 minutos;
 * - lo que exija la ruta: un botón o una fila con un id concreto, un texto…;
 * - y, en las rutas que cambian algo, que ese `wamid` no se ha usado ya para lo
 *   mismo (`whatsapp_pruebas`, una fila por `wamid` y ámbito, con purga).
 *
 * Un webhook puede traer varios mensajes: la prueba es el cuerpo entero y aquí
 * se busca dentro el `wamid`. Sin secreto configurado, todo falla cerrado
 * (`503 whatsapp_no_configurado`).
 *
 * El cuerpo puede llevar el PIN de la administración en claro: nunca se guarda
 * ni se registra; solo se lee en memoria.
 */
import crypto from 'crypto';
import { z } from 'zod';
import { negocioRun } from './db';
import { secretosWhatsapp } from './whatsappavisos';
import { Remitente, esUsuario, personaDe } from './whatsappidentidad';

/** Vigencia de una prueba: el `timestamp` de Meta, como mucho 10 minutos atrás. */
export const PRUEBA_VIGENCIA_MS = 10 * 60_000;
/** Margen para un reloj de Meta algo adelantado. */
const PRUEBA_ADELANTO_MS = 60_000;
/** Un webhook real de Meta pesa unos pocos KB; esto deja margen y acota el trabajo. */
export const PRUEBA_MAX_BASE64 = 512 * 1024;

export const pruebaSchema = z
  .object({
    cuerpo: z.string().min(1).max(PRUEBA_MAX_BASE64).regex(/^[A-Za-z0-9+/]+={0,2}$/, 'La prueba no es válida.'),
    firma: z.string().regex(/^sha256=[0-9a-fA-F]{64}$/, 'La prueba no es válida.'),
  })
  .strict();

export type Prueba = z.infer<typeof pruebaSchema>;

/** Lo que acompaña a un mensaje: el identificador para pedirlo a Meta, nunca su dirección ni su tipo. */
export interface ArchivoFirmado {
  clase: 'imagen' | 'sticker' | 'audio' | 'video' | 'documento';
  mediaId: string;
  nombre: string | null;
  pie: string;
}

/** El mensaje firmado, tal como lo describe Meta (solo lo que se usa). */
export interface MensajeFirmado {
  /** El teléfono o, si Meta no lo da, el identificador de usuario. */
  waId: string;
  remitente: Remitente;
  wamid: string;
  /** Milisegundos. */
  timestamp: number;
  tipo: 'texto' | 'boton' | 'lista' | 'otro';
  texto: string;
  botonId: string;
  citaWamid: string | null;
  archivo: ArchivoFirmado | null;
}

export class PruebaError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PruebaError';
  }
}

const sinConfigurar = () => new PruebaError(503, 'whatsapp_no_configurado', 'El WhatsApp no está configurado.');
const requerida = () => new PruebaError(401, 'prueba_requerida', 'Falta la prueba firmada del mensaje.');
const invalida = () => new PruebaError(401, 'prueba_invalida', 'La prueba firmada del mensaje no es válida.');
const noCorresponde = () => new PruebaError(403, 'prueba_no_corresponde', 'La prueba no corresponde a esta petición.');
const caducada = () => new PruebaError(403, 'prueba_caducada', 'La prueba ha caducado.');
const usada = () => new PruebaError(409, 'prueba_usada', 'Este mensaje ya se ha usado para esta petición.');

function firmaCorrecta(secreto: string, cuerpo: Buffer, firma: string): boolean {
  const esperada = crypto.createHmac('sha256', secreto).update(cuerpo).digest();
  const dada = Buffer.from(firma.slice('sha256='.length), 'hex');
  return dada.length === esperada.length && crypto.timingSafeEqual(esperada, dada);
}

const CLASES_ARCHIVO: Record<string, ArchivoFirmado['clase']> = { image: 'imagen', sticker: 'sticker', audio: 'audio', video: 'video', document: 'documento' };

function archivoDe(raw: Record<string, unknown>): ArchivoFirmado | null {
  const clase = typeof raw.type === 'string' && Object.hasOwn(CLASES_ARCHIVO, raw.type) ? CLASES_ARCHIVO[raw.type] : undefined;
  const a = clase && (raw[raw.type as string] as { id?: unknown; caption?: unknown; filename?: unknown } | undefined);
  // El identificador acaba en una dirección de Meta: solo cifras.
  if (!clase || typeof a?.id !== 'string' || !/^\d{1,40}$/.test(a.id)) return null;
  // Sin caracteres de control ni los que cambian el sentido de la escritura («factura‮fdp.exe»).
  const nombre = typeof a.filename === 'string' ? a.filename.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 120) : '';
  return { clase, mediaId: a.id, nombre: nombre || null, pie: typeof a.caption === 'string' ? a.caption.trim() : '' };
}

/** Quién escribe. El teléfono puede faltar si tiene nombre de usuario; el identificador, en avisos antiguos. */
function remitenteDe(raw: Record<string, unknown>, contactos: unknown): Remitente {
  const usuario = typeof raw.from_user_id === 'string' && esUsuario(raw.from_user_id) ? raw.from_user_id : null;
  const suyo = usuario && Array.isArray(contactos) ? (contactos as { user_id?: unknown; profile?: { username?: unknown } }[]).find((c) => c?.user_id === usuario) : undefined;
  const nombre = suyo?.profile?.username;
  return {
    telefono: typeof raw.from === 'string' && raw.from ? raw.from : null,
    usuario,
    nombreUsuario: typeof nombre === 'string' && /^[a-z0-9._]{1,40}$/i.test(nombre) ? nombre : null,
  };
}

/** El mensaje `wamid` dentro del aviso de Meta, o null. */
function buscarMensaje(json: unknown, wamid: string): MensajeFirmado | null {
  const entradas = (json as { entry?: unknown })?.entry;
  if (!Array.isArray(entradas)) return null;
  for (const entrada of entradas) {
    const cambios = (entrada as { changes?: unknown })?.changes;
    if (!Array.isArray(cambios)) continue;
    for (const cambio of cambios) {
      const valor = (cambio as { value?: { messages?: unknown; contacts?: unknown } })?.value;
      const mensajes = valor?.messages;
      if (!Array.isArray(mensajes)) continue;
      for (const raw of mensajes as Record<string, unknown>[]) {
        if (raw?.id !== wamid) continue;
        const remitente = remitenteDe(raw, valor?.contacts);
        const waId = remitente.telefono ?? remitente.usuario;
        const ts = Number(raw.timestamp);
        if (!waId || !Number.isFinite(ts) || ts <= 0) return null;
        const cita = (raw.context as { id?: unknown } | undefined)?.id;
        const base = { waId, remitente, wamid, timestamp: ts * 1000, citaWamid: typeof cita === 'string' ? cita : null, archivo: archivoDe(raw) };
        if (raw.type === 'text') {
          const body = (raw.text as { body?: unknown } | undefined)?.body;
          return { ...base, tipo: 'texto', texto: typeof body === 'string' ? body : '', botonId: '' };
        }
        if (raw.type === 'interactive') {
          const i = raw.interactive as { type?: string; button_reply?: { id?: unknown; title?: unknown }; list_reply?: { id?: unknown; title?: unknown } } | undefined;
          const r = i?.type === 'button_reply' ? i.button_reply : i?.type === 'list_reply' ? i.list_reply : undefined;
          if (r && typeof r.id === 'string') {
            return { ...base, tipo: i?.type === 'button_reply' ? 'boton' : 'lista', texto: typeof r.title === 'string' ? r.title : '', botonId: r.id };
          }
        }
        // El botón de una plantilla: sin identificador propio, Meta repite su texto.
        if (raw.type === 'button') {
          const b = raw.button as { text?: unknown; payload?: unknown } | undefined;
          const titulo = typeof b?.text === 'string' ? b.text : '';
          return { ...base, tipo: 'boton', texto: titulo, botonId: typeof b?.payload === 'string' ? b.payload : titulo };
        }
        return { ...base, tipo: 'otro', texto: '', botonId: '' };
      }
    }
  }
  return null;
}

export interface Exigencias {
  waId: string;
  wamid: string;
  /** Lo que el mensaje firmado tiene que cumplir además (botón, texto…). */
  cumple?: (m: MensajeFirmado) => boolean;
  /** Si se da, el `wamid` se consume para este ámbito: una sola vez. */
  ambito?: string;
}

/**
 * Comprueba la prueba y devuelve el mensaje firmado. Lanza `PruebaError` con
 * el código estable: 503 sin secreto, 401 sin prueba o con una firma que no
 * cuadra, 403 si no es ese mensaje, no cumple o ha caducado, 409 si ya se usó.
 */
export function comprobarPrueba(prueba: Prueba | undefined, e: Exigencias, ahora = Date.now()): MensajeFirmado {
  const { appSecret } = secretosWhatsapp();
  if (!appSecret) throw sinConfigurar();
  if (!prueba) throw requerida();
  const cuerpo = Buffer.from(prueba.cuerpo, 'base64');
  if (cuerpo.length === 0 || !firmaCorrecta(appSecret, cuerpo, prueba.firma)) throw invalida();
  let json: unknown;
  try {
    json = JSON.parse(cuerpo.toString('utf8'));
  } catch {
    throw invalida();
  }
  const m = buscarMensaje(json, e.wamid);
  // Quien ha ocultado su teléfono sigue siendo la misma persona si se conocía.
  if (!m || personaDe(m.waId) !== personaDe(e.waId)) throw noCorresponde();
  if (ahora - m.timestamp > PRUEBA_VIGENCIA_MS || m.timestamp - ahora > PRUEBA_ADELANTO_MS) throw caducada();
  if (e.cumple && !e.cumple(m)) throw noCorresponde();
  if (e.ambito) {
    // Lo último: solo se consume una prueba que ya ha pasado todo lo demás.
    const n = negocioRun('INSERT OR IGNORE INTO whatsapp_pruebas (wamid, ambito, created_at) VALUES (?, ?, ?)', m.wamid, e.ambito, ahora);
    if (n !== 1) throw usada();
  }
  return m;
}

/** Purga las pruebas usadas: pasados 10 minutos ya no valen por su `timestamp`. */
export function purgarPruebas(ahora = Date.now()): void {
  negocioRun('DELETE FROM whatsapp_pruebas WHERE created_at < ?', ahora - 2 * PRUEBA_VIGENCIA_MS);
}
