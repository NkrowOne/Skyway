/**
 * Imágenes, stickers y audios que envían los clientes por WhatsApp, para verlos en la
 * bandeja (Eduardo, 26-12-2026). Condiciones de Ciberseguridad y de Legal:
 *
 * - Solo Skyway los descarga, con el identificador del mensaje firmado por Meta y
 *   fuera de la petición del bot. La dirección tiene que ser de `HOSTS_META` y no se
 *   siguen redirecciones: el token viaja en la petición.
 * - Se reconocen por su contenido, nunca por el tipo que diga Meta, y se corta la
 *   descarga al pasar el tope. Lo que no se admite queda como tipo y nombre.
 * - Se guardan cifrados (`whatsapp-archivos.key`), sin los datos ocultos de las
 *   fotografías, y se eliminan a los 30 días, con su conversación o cuando lo decide
 *   la administración (puede llegar un DNI).
 * - No van a la IA, a los correos ni a los avisos, y un audio no se transcribe.
 *   Mientras existan, salen en la exportación de la cuenta.
 */
import { fireAlert } from './alerts';
import { archivoCifrado } from './archivocifrado';
import { EXTENSION_AUDIO, tipoAudio, type TipoAudio } from './audiocomprobado';
import { negocioAll, negocioGet, negocioRun } from './db';
import { EXTENSION_IMAGEN, esAnimada, limpiarImagen, medidasImagen, type TipoImagen } from './imagenlimpia';
import { id as newId } from './util';
import { WhatsappError, esNumeroAdmin } from './whatsapp';
import { leerAjustesWhatsapp, secretosWhatsapp } from './whatsappavisos';
import type { ArchivoFirmado } from './whatsappprueba';
import { partesDeCuenta } from './whatsapptramos';

const KB = 1024;
const MB = 1024 * KB;
const MIN = 60_000;
const DIA = 86_400_000;

export const RETENCION_ARCHIVOS_MS = 30 * DIA;
/** Lo que se descarga y hasta cuánto. El resto (vídeo y documentos), solo tipo y nombre. */
const TOPES: Partial<Record<ArchivoFirmado['clase'], number>> = { imagen: 5 * MB, sticker: 500 * KB, audio: 16 * MB };
/** Por número y día: sin esto, cualquiera que escriba podría llenar el disco. */
export const AUDIOS_AL_DIA = 20;
const BYTES_AUDIO_AL_DIA = 50 * MB;
export const IMAGENES_AL_DIA = 40;
/** Lo que se guarda a la vez de un número: con los topes del día, uno solo llenaría el total en unos días. */
export const MAX_NUMERO_BYTES = 200 * MB;
/** Entre todas las conversaciones. */
export const MAX_TOTAL_BYTES = 2048 * MB;
const MAX_LADO = 12_000;
const MAX_PIXELES = 64_000_000;

const GRAPH = 'https://graph.facebook.com';
/** Desde dónde sirve Meta los archivos. Lista cerrada: a otra dirección no se le envía el token. */
const HOSTS_META = new Set(['lookaside.fbsbx.com']);
/** Para la descarga entera, no solo hasta la respuesta. */
const PLAZO_MS = 30_000;
/** Meta conserva el identificador 7 días; tras el último intento se da por perdido. */
const REINTENTOS_MS = [MIN, 5 * MIN, 30 * MIN, 3 * 60 * MIN];
/** Sin sitio se espera a que lo haya, sin gastar los intentos y mientras Meta lo conserve. */
const ESPERA_SITIO_MS = 3 * 60 * MIN;
const PLAZO_SITIO_MS = 6 * DIA;

type Motivo = 'formato' | 'tamano' | 'tope' | 'sin_sitio' | 'descarga';
type Estado = 'pendiente' | 'guardado' | 'solo_nombre' | 'no_disponible' | 'eliminado';

interface ArchivoRow {
  id: string;
  message_id: string;
  conversation_id: string;
  wa_id: string;
  clase: ArchivoFirmado['clase'];
  media_id: string;
  nombre: string | null;
  estado: Estado;
  motivo: Motivo | null;
  tipo: TipoImagen | TipoAudio | null;
  bytes: number;
  sha256: string | null;
  intentos: number;
  siguiente_at: number;
  created_at: number;
}

const archivo = archivoCifrado({
  carpeta: 'whatsapp',
  clave: 'whatsapp-archivos.key',
  hayFicheros: () => !!negocioGet("SELECT 1 FROM whatsapp_archivos WHERE estado = 'guardado' LIMIT 1"),
  errorClave: (motivo) =>
    new WhatsappError(
      500,
      'archivos_sin_clave',
      motivo === 'falta' ? 'Falta la clave de los archivos de WhatsApp (whatsapp-archivos.key). Recupérala de una copia de seguridad.' : 'No se ha podido crear la clave de los archivos de WhatsApp.',
    ),
});
const contexto = (a: Pick<ArchivoRow, 'id' | 'conversation_id'>): string => `whatsapp:${a.conversation_id}:${a.id}`;

// ---------- anotar ----------

const recibidos = (waId: string, audio: boolean, desde: number) =>
  negocioGet<{ n: number; b: number }>(
    `SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM whatsapp_archivos WHERE wa_id = ? AND created_at >= ? AND clase ${audio ? "= 'audio'" : "IN ('imagen', 'sticker')"}`,
    waId,
    desde,
  )!;

/**
 * Anota lo que trae un mensaje ya guardado, en su misma transacción. Su pie ya va como texto (`registrarEntrada`).
 * No descarga nada: lo hace `descargarArchivos`, después de contestar al bot.
 */
export function anotarArchivo(waId: string, wamid: string, a: ArchivoFirmado, ahora = Date.now()): void {
  // Lo que envía la administración al bot no es la conversación de un cliente.
  if (esNumeroAdmin(waId)) return;
  const m = negocioGet<{ id: string; conversation_id: string }>('SELECT id, conversation_id FROM whatsapp_messages WHERE wamid = ?', wamid);
  if (!m) return;
  const audio = a.clase === 'audio';
  const lleno = TOPES[a.clase] !== undefined && recibidos(waId, audio, ahora - DIA).n >= (audio ? AUDIOS_AL_DIA : IMAGENES_AL_DIA);
  const estado: Estado = TOPES[a.clase] === undefined ? 'solo_nombre' : lleno ? 'no_disponible' : 'pendiente';
  negocioRun(
    `INSERT OR IGNORE INTO whatsapp_archivos (id, message_id, conversation_id, wa_id, clase, media_id, nombre, estado, motivo, siguiente_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newId('waf'), m.id, m.conversation_id, waId, a.clase, a.mediaId, a.nombre, estado, lleno ? 'tope' : null, ahora, ahora,
  );
}

// ---------- descargar ----------

/** Lo que no se arregla repitiendo: se anota el motivo y no se vuelve a pedir. */
class NoAdmitido extends Error {
  constructor(public motivo: Motivo) {
    super(motivo);
  }
}

/** No cabe ahora: se repite cuando se libere sitio. */
class SinSitio extends Error {}

/** Lee la respuesta y la corta en cuanto pasa del tope: lo que declare su cabecera no cuenta. */
async function leerHasta(r: Response, tope: number): Promise<Buffer> {
  if (!r.body) throw new Error('sin contenido');
  const trozos: Uint8Array[] = [];
  let total = 0;
  // Salir del bucle con un error cancela también la descarga.
  for await (const t of r.body as unknown as AsyncIterable<Uint8Array>) {
    total += t.length;
    if (total > tope) throw new NoAdmitido('tamano');
    trozos.push(t);
  }
  return Buffer.concat(trozos);
}

async function pedirAMeta(mediaId: string, tope: number): Promise<Buffer> {
  const { token } = secretosWhatsapp();
  const { graphVersion, phoneNumberId } = leerAjustesWhatsapp();
  if (!token || !phoneNumberId) throw new Error('sin configurar');
  const opciones: RequestInit = { headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(PLAZO_MS) };
  const ficha = await fetch(`${GRAPH}/${graphVersion}/${mediaId}?phone_number_id=${phoneNumberId}`, opciones);
  if (!ficha.ok) throw new Error('sin ficha');
  const { url } = JSON.parse((await leerHasta(ficha, 64 * KB)).toString('utf8')) as { url?: unknown };
  const destino = new URL(String(url));
  if (destino.protocol !== 'https:' || destino.port !== '' || destino.username !== '' || !HOSTS_META.has(destino.hostname)) throw new Error('dirección no admitida');
  const r = await fetch(destino, opciones);
  if (!r.ok) throw new Error('sin archivo');
  return leerHasta(r, tope);
}

function comprobar(clase: ArchivoRow['clase'], crudo: Buffer): { tipo: TipoImagen | TipoAudio; datos: Buffer } {
  if (clase === 'audio') {
    const tipo = tipoAudio(crudo);
    if (!tipo) throw new NoAdmitido('formato');
    return { tipo, datos: crudo };
  }
  // Las medidas salen de la cabecera: una imagen enorme se rechaza sin abrirla.
  const medidas = medidasImagen(crudo);
  if (!medidas) throw new NoAdmitido('formato');
  if (Math.max(medidas.ancho, medidas.alto) > MAX_LADO || medidas.ancho * medidas.alto > MAX_PIXELES) throw new NoAdmitido('tamano');
  const limpia = limpiarImagen(crudo);
  // Solo un sticker puede moverse; en una fotografía sería otra cosa.
  if (!limpia || (clase === 'imagen' && esAnimada(limpia))) throw new NoAdmitido('formato');
  return limpia;
}

const guardado = (waId?: string): number =>
  negocioGet<{ b: number }>(`SELECT COALESCE(SUM(bytes), 0) AS b FROM whatsapp_archivos WHERE estado = 'guardado'${waId ? ' AND wa_id = ?' : ''}`, ...(waId ? [waId] : []))!.b;

/** Antes de pedirlo a Meta, contando con el tope de su clase: aún no se sabe cuánto ocupa. */
function exigirSitio(a: ArchivoRow): void {
  const tope = TOPES[a.clase]!;
  if (guardado(a.wa_id) + tope > MAX_NUMERO_BYTES) throw new NoAdmitido('tope');
  if (guardado() + tope <= MAX_TOTAL_BYTES) return;
  fireAlert({
    severity: 'warning',
    type: 'whatsapp_archivos',
    title: 'Archivos de WhatsApp detenidos',
    message: `Las imágenes y los audios recibidos ocupan ${MAX_TOTAL_BYTES / MB} MB. Los mensajes siguen entrando, sin sus archivos.`,
    dedupeKey: 'whatsapp:archivos:total',
  });
  throw new SinSitio();
}

async function descargar(a: ArchivoRow, ahora: number): Promise<void> {
  exigirSitio(a);
  const { tipo, datos } = comprobar(a.clase, await pedirAMeta(a.media_id, TOPES[a.clase]!));
  if (a.clase === 'audio' && recibidos(a.wa_id, true, a.created_at - DIA).b + datos.length > BYTES_AUDIO_AL_DIA) throw new NoAdmitido('tope');
  const g = await archivo.guardar(a.id, contexto(a), datos);
  // Mientras se descargaba, la conversación ha podido eliminarse o haber vencido el plazo.
  const n = negocioRun(
    "UPDATE whatsapp_archivos SET estado = 'guardado', motivo = NULL, tipo = ?, bytes = ?, sha256 = ? WHERE id = ? AND estado = 'pendiente' AND created_at >= ?",
    tipo, g.bytes, g.sha256, a.id, ahora - RETENCION_ARCHIVOS_MS,
  );
  if (n !== 1) archivo.borrar(a.id);
}

let enCurso = false;

/**
 * Descarga lo pendiente, de uno en uno para que no se acumulen en memoria. La llaman la
 * entrada de un mensaje, sin esperarla, y el planificador para los reintentos. Nunca lanza.
 */
export async function descargarArchivos(ahora?: number): Promise<void> {
  if (enCurso) return;
  enCurso = true;
  const reloj = () => ahora ?? Date.now();
  try {
    // Se vuelve a leer en cada vuelta: puede llegar otro mientras tanto.
    for (;;) {
      if (!leerAjustesWhatsapp().activo) return;
      const a = negocioGet<ArchivoRow>("SELECT * FROM whatsapp_archivos WHERE estado = 'pendiente' AND siguiente_at <= ? ORDER BY siguiente_at, id LIMIT 1", reloj());
      if (!a) return;
      try {
        await descargar(a, reloj());
      } catch (err) {
        const espera = REINTENTOS_MS[a.intentos];
        // El error no se registra: puede llevar la dirección del archivo.
        if (err instanceof SinSitio) {
          const queda = reloj() < a.created_at + PLAZO_SITIO_MS;
          negocioRun("UPDATE whatsapp_archivos SET estado = ?, motivo = 'sin_sitio', siguiente_at = ? WHERE id = ? AND estado = 'pendiente'", queda ? 'pendiente' : 'no_disponible', reloj() + ESPERA_SITIO_MS, a.id);
        } else if (err instanceof NoAdmitido || espera === undefined) {
          negocioRun("UPDATE whatsapp_archivos SET estado = 'no_disponible', motivo = ? WHERE id = ? AND estado = 'pendiente'", err instanceof NoAdmitido ? err.motivo : 'descarga', a.id);
        } else {
          negocioRun('UPDATE whatsapp_archivos SET intentos = intentos + 1, siguiente_at = ? WHERE id = ?', reloj() + espera, a.id);
        }
      }
    }
  } catch {
    /* aislado: lo retoma el siguiente ciclo */
  } finally {
    enCurso = false;
  }
}

// ---------- ver ----------

/** Lo que ve la bandeja en cada mensaje: nunca el identificador de Meta, la huella ni la ruta. */
const vistaArchivo = (a: ArchivoRow) => ({ id: a.id, clase: a.clase, nombre: a.nombre, estado: a.estado, motivo: a.motivo, tipo: a.tipo, bytes: a.bytes });
export type VistaArchivo = ReturnType<typeof vistaArchivo>;

export function conArchivos<M extends { id: string }>(conversacionId: string, mensajes: M[]): (M & { archivo: VistaArchivo | null })[] {
  const suyos = new Map(negocioAll<ArchivoRow>('SELECT * FROM whatsapp_archivos WHERE conversation_id = ?', conversacionId).map((a) => [a.message_id, vistaArchivo(a)]));
  return mensajes.map((m) => ({ ...m, archivo: suyos.get(m.id) ?? null }));
}

function exigir(conversacionId: string, id: string): ArchivoRow {
  const a = negocioGet<ArchivoRow>("SELECT * FROM whatsapp_archivos WHERE id = ? AND conversation_id = ? AND estado = 'guardado'", id, conversacionId);
  if (!a) throw new WhatsappError(404, 'no_encontrado', 'El archivo no existe o ya se ha eliminado.');
  return a;
}

async function contenido(a: ArchivoRow): Promise<Buffer> {
  const datos = await archivo.leer(a.id, contexto(a), a.sha256 ?? '');
  if (!datos) throw new WhatsappError(500, 'archivo_ilegible', 'No se puede leer el archivo guardado.');
  return datos;
}

export async function leerArchivo(conversacionId: string, id: string): Promise<{ tipo: TipoImagen | TipoAudio; datos: Buffer }> {
  const a = exigir(conversacionId, id);
  return { tipo: a.tipo!, datos: await contenido(a) };
}

const EXTENSION: Record<TipoImagen | TipoAudio, string> = { ...EXTENSION_IMAGEN, ...EXTENSION_AUDIO };

/** Los de una cuenta que todavía se guardan, para su exportación. */
export function archivosDeCuenta(workspaceId: string): { mensajeId: string; nombre: string; leer: () => Promise<Buffer> }[] {
  return filasDeCuenta(workspaceId)
    .filter((a) => a.estado === 'guardado')
    .map((a) => ({ mensajeId: a.message_id, nombre: `${a.clase}-${a.id}.${EXTENSION[a.tipo!]}`, leer: () => contenido(a) }));
}

/** Los de sus mensajes, también desde un número que ya no tiene. */
const filasDeCuenta = (workspaceId: string): ArchivoRow[] =>
  partesDeCuenta(workspaceId).flatMap((p) =>
    negocioAll<ArchivoRow>(
      `SELECT a.* FROM whatsapp_archivos a JOIN whatsapp_messages m ON m.id = a.message_id
        WHERE a.conversation_id = ? AND m.created_at >= ? AND m.created_at < ? ORDER BY m.created_at, a.id`,
      p.conversacionId,
      p.desde,
      p.hasta ?? Number.MAX_SAFE_INTEGER,
    ),
  );

// ---------- borrar ----------

function borrar(lista: ArchivoRow[]): number {
  for (const a of lista) {
    // Primero el fichero: si el proceso se detiene a medias, la fila permite repetirlo.
    archivo.borrar(a.id);
    // Los bytes se quedan: eliminar un audio no amplía el tope del día.
    negocioRun("UPDATE whatsapp_archivos SET estado = 'eliminado', nombre = NULL, media_id = '', sha256 = NULL WHERE id = ?", a.id);
  }
  return lista.length;
}

/** La administración puede eliminar uno antes de su plazo (un DNI, una tarjeta, algo de salud). */
export function borrarArchivo(conversacionId: string, id: string): void {
  borrar([exigir(conversacionId, id)]);
}

/** Antes de eliminar las conversaciones de una cuenta: con ellas se irían las filas y quedarían los ficheros. */
export const suprimirArchivosDeCuenta = (workspaceId: string): number => borrar(filasDeCuenta(workspaceId));

/** Los que han cumplido 30 días (también el nombre de un documento) y los ficheros que ya no son de ningún mensaje. */
export function purgarArchivos(ahora = Date.now()): number {
  const vencidos = borrar(negocioAll<ArchivoRow>("SELECT * FROM whatsapp_archivos WHERE created_at < ? AND estado <> 'eliminado'", ahora - RETENCION_ARCHIVOS_MS));
  const enUso = new Set(negocioAll<{ id: string }>("SELECT id FROM whatsapp_archivos WHERE estado IN ('pendiente', 'guardado')").map((a) => a.id));
  return vencidos + archivo.borrarSueltos(enUso, Date.now() - 60 * MIN);
}
