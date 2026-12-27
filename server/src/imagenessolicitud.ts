/**
 * Logotipo y fotografías de una solicitud (`docs/PRESUPUESTOS.md`, «Vista previa e
 * imágenes»): las añade quien solicita un presupuesto de web, para su vista previa, y el
 * cliente que solicita un cambio desde su Área. El primero es anónimo, así que:
 *
 * - Hace falta un permiso de una hora que firma Skyway al recibir la solicitud. La web
 *   solo lo transporta: con su clave se puede subir, nunca listar, leer ni borrar.
 * - Los topes (por solicitud, por día y en total) se cuentan aquí, sobre lo guardado:
 *   reutilizar el permiso no los amplía.
 * - Cada imagen se reconoce por su contenido y se guarda sin datos ocultos
 *   (`imagenlimpia.ts`) y cifrada (`solicitudes.key`). No tiene dirección pública y no
 *   se conserva el nombre original.
 * - Se eliminan con la solicitud, y a los 90 días de recibirla o, si se contrata, de
 *   aceptar el presupuesto (Legal, 25-12-2026). Con el alta de su web en curso se
 *   conservan, y se eliminan 90 días después de publicarla o de cancelarla, como las que
 *   envía desde la página del alta (Legal, 26-12-2026).
 */
import crypto from 'crypto';
import { fireAlert } from './alerts';
import { archivoCifrado } from './archivocifrado';
import { jwtSecret } from './auth';
import { negocioAll, negocioGet, negocioRun, transaction } from './db';
import { META_TIENDA } from './gestiontienda';
import { EXTENSION_IMAGEN, TipoImagen, esAnimada, limpiarImagen, medidasImagen } from './imagenlimpia';
import { id as newId, safeEqual } from './util';

const MB = 1024 * 1024;
export const MAX_IMAGEN_BYTES = 5 * MB;
/** Una imagen en base64 y su permiso: lo que admite cada petición. */
export const MAX_PETICION_IMAGEN = Math.ceil((MAX_IMAGEN_BYTES * 4) / 3) + 4096;
export const MAX_IMAGENES = 5;
const MAX_SOLICITUD_BYTES = 10 * MB;
/** Con «Gestión de tienda» llegan varios productos en una solicitud, cada uno con su fotografía. */
export const MAX_IMAGENES_TIENDA = 20;
const MAX_TIENDA_BYTES = 40 * MB;
const MAX_LADO = 12_000;
const MAX_PIXELES = 64_000_000;
/** Entre todas las solicitudes, para que un abuso no llene el disco. */
const MAX_DIA_BYTES = 200 * MB;
const MAX_TOTAL_BYTES = 2048 * MB;
/** Peticiones con una imagen en memoria a la vez. */
const MAX_A_LA_VEZ = 3;
export const VIDA_PERMISO_MS = 60 * 60_000;
const DIA_MS = 86_400_000;
export const DIAS_IMAGENES = 90;

interface ImagenRow {
  id: string;
  solicitud_id: string;
  tipo: TipoImagen;
  bytes: number;
  sha256: string;
  created_at: number;
}

export class ImagenError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const archivo = archivoCifrado({
  carpeta: 'solicitudes',
  clave: 'solicitudes.key',
  hayFicheros: () => !!negocioGet('SELECT 1 FROM solicitud_imagenes LIMIT 1'),
  errorClave: (motivo) =>
    new ImagenError(
      500,
      'imagenes_sin_clave',
      motivo === 'falta' ? 'Falta la clave de las imágenes (solicitudes.key). Recupérala de una copia de seguridad.' : 'No se ha podido crear la clave de las imágenes.',
    ),
});
const contexto = (i: Pick<ImagenRow, 'id' | 'solicitud_id'>): string => `solicitud:${i.solicitud_id}:${i.id}`;

// ---------- permiso ----------

/** La finalidad va en la firma: ningún otro secreto firmado con esta clave sirve aquí, ni este en otro sitio. */
const firmar = (solicitudId: string, caduca: number): string =>
  crypto.createHmac('sha256', jwtSecret()).update(`solicitud-imagenes:v1:${solicitudId}:${caduca}`).digest('base64url');

export function permisoImagenes(solicitudId: string, ahora = Date.now()): string {
  const caduca = ahora + VIDA_PERMISO_MS;
  return `${solicitudId}.${caduca}.${firmar(solicitudId, caduca)}`;
}

const permisoNoValido = () => new ImagenError(403, 'permiso_no_valido', 'El plazo para añadir imágenes ha terminado. Puedes enviarlas en respuesta a nuestro correo.');

function solicitudDelPermiso(permiso: string, ahora: number): string {
  const m = /^([A-Za-z0-9_-]{1,60})\.(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(permiso);
  if (!m || !safeEqual(m[3], firmar(m[1], Number(m[2]))) || Number(m[2]) <= ahora) throw permisoNoValido();
  return m[1];
}

/** Un presupuesto del formulario público o un cambio solicitado por un cliente, sin cerrar. */
const admiteImagenes = (solicitudId: string): boolean =>
  !!negocioGet(
    `SELECT 1 FROM requests WHERE id = ? AND status IN ('new', 'in_progress')
        AND ((kind = 'quote' AND source = 'web_form' AND workspace_id IS NULL) OR (kind = 'change' AND source = 'portal' AND workspace_id IS NOT NULL))`,
    solicitudId,
  );

/** Lo que admite cada solicitud. `meta.tienda` solo lo pone Skyway, con la cuota comprobada. */
export function topesDe(solicitudId: string): { imagenes: number; bytes: number } {
  const tienda = negocioGet("SELECT 1 FROM requests WHERE id = ? AND kind = 'change' AND source = 'portal' AND json_extract(meta, '$.tienda') = ?", solicitudId, META_TIENDA);
  return tienda ? { imagenes: MAX_IMAGENES_TIENDA, bytes: MAX_TIENDA_BYTES } : { imagenes: MAX_IMAGENES, bytes: MAX_SOLICITUD_BYTES };
}

// ---------- turno ----------

let enCurso = 0;
/** Reserva sitio antes de leer el cuerpo. Devuelve cómo liberarlo (una sola vez), o null si no hay. */
export function pedirTurno(): (() => void) | null {
  if (enCurso >= MAX_A_LA_VEZ) return null;
  enCurso++;
  let libre = false;
  return () => {
    if (libre) return;
    libre = true;
    enCurso--;
  };
}

// ---------- subir ----------

function comprobarImagen(datos: Buffer): { tipo: TipoImagen; datos: Buffer } {
  if (datos.length > MAX_IMAGEN_BYTES) throw new ImagenError(413, 'imagen_grande', `Cada imagen puede ocupar ${MAX_IMAGEN_BYTES / MB} MB como máximo.`);
  const noValida = () => new ImagenError(415, 'imagen_no_valida', 'El archivo no es una imagen JPG, PNG o WebP válida.');
  // Las medidas salen de la cabecera: una imagen enorme se rechaza sin abrirla.
  const medidas = medidasImagen(datos);
  if (!medidas) throw noValida();
  if (Math.max(medidas.ancho, medidas.alto) > MAX_LADO || medidas.ancho * medidas.alto > MAX_PIXELES) {
    throw new ImagenError(413, 'imagen_grande', 'La imagen tiene demasiada resolución. Reduce su tamaño y vuelve a añadirla.');
  }
  const limpia = limpiarImagen(datos);
  if (!limpia || esAnimada(limpia)) throw noValida();
  return limpia;
}

const ocupado = (desde = 0): number => negocioGet<{ b: number }>('SELECT COALESCE(SUM(bytes), 0) AS b FROM solicitud_imagenes WHERE created_at >= ?', desde)!.b;

function avisarLleno(motivo: 'dia' | 'total'): void {
  fireAlert({
    severity: 'warning',
    type: 'solicitud_imagenes',
    title: 'Imágenes de solicitudes detenidas',
    message:
      motivo === 'dia'
        ? `Se han recibido ${MAX_DIA_BYTES / MB} MB de imágenes en 24 horas. Las solicitudes siguen entrando, sin imágenes.`
        : `Las imágenes de las solicitudes ocupan ${MAX_TOTAL_BYTES / MB} MB. Elimina solicitudes antiguas para recibir más.`,
    dedupeKey: `solicitud:imagenes:${motivo}`,
  });
}

/** Guarda una imagen. Repetir la misma no la duplica. Devuelve cuántas tiene ya la solicitud. */
export async function subirImagen(permiso: string, recibida: Buffer, ahora = Date.now()): Promise<{ solicitudId: string; total: number }> {
  const solicitudId = solicitudDelPermiso(permiso, ahora);
  if (!admiteImagenes(solicitudId)) throw permisoNoValido();
  const { tipo, datos } = comprobarImagen(recibida);
  const fila = { id: newId('sim'), solicitud_id: solicitudId, tipo, created_at: ahora };
  const { sha256, bytes } = await archivo.guardar(fila.id, contexto(fila), datos);
  let guardada = false;
  const lleno: ('dia' | 'total')[] = [];
  try {
    // Aquí, y no antes de escribir: dos envíos a la vez no pasan juntos de un tope.
    return transaction(() => {
      const suyas = negocioAll<ImagenRow>('SELECT * FROM solicitud_imagenes WHERE solicitud_id = ?', solicitudId);
      if (suyas.some((i) => i.sha256 === sha256)) return { solicitudId, total: suyas.length };
      if (!admiteImagenes(solicitudId)) throw permisoNoValido();
      const tope = topesDe(solicitudId);
      if (suyas.length >= tope.imagenes || suyas.reduce((n, i) => n + i.bytes, 0) + bytes > tope.bytes) {
        throw new ImagenError(409, 'imagenes_tope', `Se admiten ${tope.imagenes} imágenes y ${tope.bytes / MB} MB en total.`);
      }
      if (ocupado(ahora - DIA_MS) + bytes > MAX_DIA_BYTES) lleno.push('dia');
      else if (ocupado() + bytes > MAX_TOTAL_BYTES) lleno.push('total');
      if (lleno.length) throw new ImagenError(503, 'imagenes_cerrado', 'En este momento no se pueden recibir imágenes. Tu solicitud ya está enviada y puedes enviarlas en respuesta a nuestro correo.');
      negocioRun(
        'INSERT INTO solicitud_imagenes (id, solicitud_id, tipo, bytes, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        fila.id, solicitudId, tipo, bytes, sha256, ahora,
      );
      guardada = true;
      return { solicitudId, total: suyas.length + 1 };
    });
  } finally {
    if (!guardada) archivo.borrar(fila.id);
    lleno.forEach(avisarLleno);
  }
}

// ---------- ver ----------

const imagenesDe = (solicitudId: string): ImagenRow[] =>
  negocioAll<ImagenRow>('SELECT * FROM solicitud_imagenes WHERE solicitud_id = ? ORDER BY created_at, id', solicitudId);

/** Lo que ve la administración en la ficha: nunca la huella ni la ruta. */
export const vistaImagenes = (solicitudId: string) => imagenesDe(solicitudId).map((i) => ({ id: i.id, tipo: i.tipo, bytes: i.bytes, createdAt: i.created_at }));

/**
 * Las que ya envió quien ahora tiene un alta: con la solicitud de su presupuesto o con un
 * cambio de su web. Las de la tienda son de sus productos y no cuentan.
 */
export function imagenesParaAlta(quoteId: string, workspaceId: string) {
  return negocioAll<ImagenRow & { origen: 'presupuesto' | 'solicitud' }>(
    `SELECT i.*, CASE WHEN r.id = q.request_id THEN 'presupuesto' ELSE 'solicitud' END AS origen
       FROM solicitud_imagenes i JOIN requests r ON r.id = i.solicitud_id LEFT JOIN quotes q ON q.id = ?
      WHERE r.id = q.request_id
         OR (r.workspace_id = ? AND r.kind = 'change' AND r.source = 'portal' AND COALESCE(json_extract(r.meta, '$.tienda'), '') <> ?)
      ORDER BY i.created_at, i.id`,
    quoteId, workspaceId, META_TIENDA,
  ).map((i) => ({ id: i.id, solicitudId: i.solicitud_id, tipo: i.tipo, bytes: i.bytes, createdAt: i.created_at, origen: i.origen }));
}

export async function leerImagen(solicitudId: string, imagenId: string): Promise<{ tipo: TipoImagen; nombre: string; datos: Buffer }> {
  const lista = imagenesDe(solicitudId);
  const n = lista.findIndex((i) => i.id === imagenId);
  if (n < 0) throw new ImagenError(404, 'imagen_no_existe', 'La imagen no existe o ya se ha eliminado.');
  const i = lista[n];
  const datos = await archivo.leer(i.id, contexto(i), i.sha256);
  if (!datos) throw new ImagenError(500, 'imagen_ilegible', 'No se puede leer la imagen guardada.');
  return { tipo: i.tipo, nombre: `imagen-${n + 1}.${EXTENSION_IMAGEN[i.tipo]}`, datos };
}

// ---------- borrar ----------

function borrar(lista: ImagenRow[]): number {
  for (const i of lista) {
    // Primero el fichero: si el proceso se detiene a medias, la fila permite repetirlo.
    archivo.borrar(i.id);
    negocioRun('DELETE FROM solicitud_imagenes WHERE id = ?', i.id);
  }
  return lista.length;
}

export const borrarImagenesDeSolicitud = (solicitudId: string): number => borrar(imagenesDe(solicitudId));

/** Las de una cuenta que pide que se supriman sus datos: también las de la solicitud con la que empezó. */
export const suprimirImagenesDeSolicitudes = (workspaceId: string): number =>
  borrar(
    negocioAll<ImagenRow>(
      `SELECT * FROM solicitud_imagenes WHERE solicitud_id IN (SELECT id FROM requests WHERE workspace_id = ?)
          OR solicitud_id IN (SELECT request_id FROM quotes WHERE workspace_id = ? AND request_id IS NOT NULL)`,
      workspaceId,
      workspaceId,
    ),
  );

/** Las que han cumplido su plazo, las que se han quedado sin solicitud y los ficheros que un corte dejó sin anotar. */
export function purgarImagenesDeSolicitudes(ahora = Date.now()): number {
  const limite = ahora - DIAS_IMAGENES * DIA_MS;
  const vencidas = negocioAll<ImagenRow>(
    `SELECT i.* FROM solicitud_imagenes i LEFT JOIN requests r ON r.id = i.solicitud_id
      WHERE r.id IS NULL
         OR (MAX(i.created_at, COALESCE((SELECT MAX(q.accepted_at) FROM quotes q WHERE q.request_id = i.solicitud_id), 0)) < ?
             AND NOT EXISTS (SELECT 1 FROM altas_web a JOIN quotes q ON q.id = a.quote_id
                              WHERE q.request_id = i.solicitud_id AND a.tipo = 'web'
                                AND (a.estado NOT IN ('hecho', 'cancelada') OR COALESCE(a.hecha_at, a.updated_at) >= ?)))`,
    limite, limite,
  );
  const enUso = new Set(negocioAll<{ id: string }>('SELECT id FROM solicitud_imagenes').map((i) => i.id));
  return borrar(vencidas) + archivo.borrarSueltos(enUso, ahora - DIA_MS);
}
