/**
 * Fotografías y textos que el cliente sube para su web desde la página del alta
 * (condiciones de Legal, 22-12-2026).
 *
 * - Solo con el contrato de encargo 1.2 o posterior aceptado: es el que incluye
 *   estos archivos. Sin él no se ofrece la subida.
 * - Cada envío lleva la casilla de derechos, y queda registrada con su texto.
 * - Las fotografías se comprueban por su contenido y se guardan ya sin datos
 *   ocultos (`imagenlimpia.ts`), cifradas en `DATA_DIR/contenidos`
 *   (`contenidos.key`). Nunca tienen una dirección pública: las ven el cliente y
 *   quien trabaja en su web, desde el panel.
 * - Se eliminan 90 días después de publicar la web o de cancelar el alta
 *   (`purgarContenidos`, cada día), y el cliente puede eliminarlas antes. La
 *   misma limpieza borra los ficheros que un corte dejó sin apuntar.
 */
import { AltaRow, getAlta, registrarEventoAlta } from './altaweb';
import { fireAlert } from './alerts';
import { archivoCifrado } from './archivocifrado';
import { getWorkspace, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, transaction } from './db';
import { EXTENSION_IMAGEN, TipoImagen, limpiarImagen, medidasImagen } from './imagenlimpia';
import { imagenesParaAlta } from './imagenessolicitud';
import { contratoDesde, finDeContrato } from './legal';
import { id as newId } from './util';

export const MAX_FOTO_BYTES = 10 * 1024 * 1024;
/** De un envío: con sus campos, lo que admite la petición. */
export const MAX_ENVIO_BYTES = 30 * 1024 * 1024;
export const MAX_FOTOS_ENVIO = 10;
export const MAX_TEXTO = 10_000;
// Los mismos topes que en las imágenes de una solicitud: una enorme bloquea el navegador que la enseña.
const MAX_LADO = 12_000;
const MAX_PIXELES = 64_000_000;
/** De un alta entera. */
const MAX_FICHEROS = 60;
const MAX_ALTA_BYTES = 200 * 1024 * 1024;
const CONTRATO_MINIMO = '1.2';
export const DIAS_CONTENIDOS = 90;
const DIA_MS = 86_400_000;

/** Los textos son de Legal (`empresa/legal/bienvenida.md`). Al cambiarlos, versión nueva. */
export const DECLARACION = {
  version: '2026-12-22',
  texto: 'Tengo derecho a utilizar estos textos y fotos en mi web, y permiso de las personas que aparecen (de sus padres o tutores, si son menores).',
} as const;

export interface ContenidoRow {
  id: string;
  alta_id: string;
  workspace_id: string;
  nombre: string;
  tipo: TipoImagen | 'text/plain';
  bytes: number;
  sha256: string;
  created_at: number;
}

export class ContenidoError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const archivo = archivoCifrado({
  carpeta: 'contenidos',
  clave: 'contenidos.key',
  hayFicheros: () => !!negocioGet('SELECT 1 FROM alta_contenidos LIMIT 1'),
  errorClave: (motivo) =>
    new ContenidoError(
      500,
      'contenidos_sin_clave',
      motivo === 'falta' ? 'Falta la clave de los contenidos (contenidos.key). Recupérala de una copia de seguridad.' : 'No se ha podido crear la clave de los contenidos.',
    ),
});
const contexto = (c: Pick<ContenidoRow, 'id' | 'workspace_id'>): string => `contenido:${c.workspace_id}:${c.id}`;
const claveAviso = (altaId: string): string => `alta:contenidos:${altaId}`;

export const contenidosDeAlta = (altaId: string): ContenidoRow[] =>
  negocioAll<ContenidoRow>('SELECT * FROM alta_contenidos WHERE alta_id = ? ORDER BY created_at, id', altaId);
export const contenidosDeCuenta = (workspaceId: string): ContenidoRow[] =>
  negocioAll<ContenidoRow>('SELECT * FROM alta_contenidos WHERE workspace_id = ? ORDER BY created_at, id', workspaceId);

export const vistaContenido = (c: ContenidoRow) => ({ id: c.id, nombre: c.nombre, tipo: c.tipo, bytes: c.bytes, createdAt: c.created_at });

/** El cliente puede subir ahora: su web está en curso y su contrato lo incluye. */
function admiteSubida(a: AltaRow): boolean {
  return a.tipo === 'web' && a.estado !== 'hecho' && a.estado !== 'cancelada' && finDeContrato(a.workspace_id) === null && contratoDesde(a.workspace_id, CONTRATO_MINIMO);
}

/** Lo que pinta la página del alta; null si no hay nada que subir ni que enseñar. */
export function vistaContenidos(a: AltaRow) {
  const puedeSubir = admiteSubida(a);
  const archivos = contenidosDeAlta(a.id).map(vistaContenido);
  if (!puedeSubir && archivos.length === 0) return null;
  // Lo que ya tenemos, para no volver a pedirlo: cuántas, nunca cuáles ni dónde están.
  const recibidas = { imagenes: imagenesParaAlta(a.quote_id, a.workspace_id).length, otraVia: !!a.contenidos_donde };
  return { puedeSubir, declaracion: DECLARACION, archivos, recibidas };
}

export interface EnvioContenidos {
  fotos: { nombre: string; datos: Buffer }[];
  texto: string;
  /** La versión del texto de la casilla que ha visto y marcado. */
  declaracion: string;
  ip: string;
  ua: string;
}

export async function subirContenidos(alta: AltaRow, e: EnvioContenidos): Promise<void> {
  if (!admiteSubida(alta)) throw new ContenidoError(409, 'contenidos_cerrado', 'En este momento no se pueden subir archivos.');
  if (e.declaracion !== DECLARACION.version) throw new ContenidoError(409, 'declaracion_cambiada', 'El texto de la casilla ha cambiado. Revísalo y vuelve a enviar los archivos.');
  const texto = e.texto.trim();
  if (e.fotos.length === 0 && !texto) throw new ContenidoError(400, 'contenidos_vacio', 'Añade al menos una fotografía o un texto.');

  const nuevos = e.fotos.map((f) => {
    if (f.datos.length > MAX_FOTO_BYTES) throw new ContenidoError(400, 'foto_grande', `«${nombreLimpio(f.nombre)}» pesa más de ${MAX_FOTO_BYTES / 1024 / 1024} MB.`);
    // Las medidas salen de la cabecera: se rechaza sin abrir la imagen.
    const m = medidasImagen(f.datos);
    if (m && (Math.max(m.ancho, m.alto) > MAX_LADO || m.ancho * m.alto > MAX_PIXELES)) {
      throw new ContenidoError(400, 'foto_grande', `La resolución de «${nombreLimpio(f.nombre)}» es demasiado alta. Reduce su tamaño y añádela de nuevo.`);
    }
    const limpia = limpiarImagen(f.datos);
    if (!limpia) throw new ContenidoError(400, 'foto_invalida', `«${nombreLimpio(f.nombre)}» no es una fotografía JPEG, PNG o WebP válida.`);
    return { nombre: `${nombreLimpio(f.nombre).replace(/\.[^.]{1,8}$/, '') || 'fotografia'}.${EXTENSION_IMAGEN[limpia.tipo]}`, tipo: limpia.tipo as ContenidoRow['tipo'], datos: limpia.datos };
  });
  if (texto) nuevos.push({ nombre: 'textos.txt', tipo: 'text/plain', datos: Buffer.from(texto, 'utf8') });

  const guardados: string[] = [];
  const repetidos: string[] = [];
  let anotados = 0;
  try {
    const filas: ContenidoRow[] = [];
    for (const f of nuevos) {
      const fila = { id: newId('con'), alta_id: alta.id, workspace_id: alta.workspace_id, nombre: f.nombre, tipo: f.tipo, created_at: Date.now() };
      guardados.push(fila.id);
      filas.push({ ...fila, ...(await archivo.guardar(fila.id, contexto(fila), f.datos)) });
    }
    transaction(() => {
      // Aquí, y no antes de escribir: dos envíos a la vez no pasan juntos del tope.
      // Reenviar lo mismo (doble pulsación, recarga de la página) no lo duplica.
      const ya = new Set(contenidosDeAlta(alta.id).map((c) => c.sha256));
      const distintas: ContenidoRow[] = [];
      for (const f of filas) {
        if (ya.has(f.sha256)) repetidos.push(f.id);
        else distintas.push(f);
        ya.add(f.sha256);
      }
      if (distintas.length === 0) return;
      const suma = distintas.reduce((n, f) => n + f.bytes, 0);
      const hay = negocioGet<{ n: number; b: number }>('SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM alta_contenidos WHERE alta_id = ?', alta.id)!;
      if (hay.n + distintas.length > MAX_FICHEROS || hay.b + suma > MAX_ALTA_BYTES) {
        throw new ContenidoError(409, 'contenidos_tope', `Se admiten ${MAX_FICHEROS} archivos y ${MAX_ALTA_BYTES / 1024 / 1024} MB en total. Elimina alguno antes de subir más.`);
      }
      const actual = getAlta(alta.id);
      if (!actual || !admiteSubida(actual)) throw new ContenidoError(409, 'contenidos_cerrado', 'En este momento no se pueden subir archivos.');
      for (const f of distintas) {
        negocioRun(
          'INSERT INTO alta_contenidos (id, alta_id, workspace_id, nombre, tipo, bytes, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          f.id, f.alta_id, f.workspace_id, f.nombre, f.tipo, f.bytes, f.sha256, f.created_at,
        );
      }
      negocioRun(
        'INSERT INTO declaraciones_contenidos (id, workspace_id, alta_id, version, texto, ficheros, ip, ua, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        newId('dco'), alta.workspace_id, alta.id, DECLARACION.version, DECLARACION.texto, distintas.length, e.ip, e.ua, Date.now(),
      );
      anotados = distintas.length;
    });
  } catch (err) {
    for (const id of guardados) archivo.borrar(id);
    throw err;
  }
  for (const id of repetidos) archivo.borrar(id);
  if (anotados === 0) return;
  registrarEventoAlta(alta.id, 'contenidos', `El cliente ha subido ${anotados === 1 ? 'un archivo' : `${anotados} archivos`} para su web.`);
  fireAlert({
    severity: 'info',
    type: 'alta_contenidos',
    title: 'Un cliente ha subido contenidos para su web',
    message: `${getWorkspace(alta.workspace_id)?.name ?? alta.negocio}: los archivos están en su alta, en el panel.`,
    dedupeKey: claveAviso(alta.id),
  });
}

/** Un nombre que se puede enseñar y guardar: sin rutas ni caracteres de control. */
function nombreLimpio(nombre: string): string {
  // eslint-disable-next-line no-control-regex
  const base = (nombre.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069"<>|:*?]+/g, ' ').replace(/\s+/g, ' ').trim();
  return base.slice(0, 80) || 'fotografia';
}

function borrar(c: ContenidoRow): void {
  // Primero el fichero: si el proceso se para a medias, la fila permite repetirlo.
  archivo.borrar(c.id);
  negocioRun('DELETE FROM alta_contenidos WHERE id = ?', c.id);
}

/** El cliente elimina uno de los suyos. `lista` es lo que puede ver quien lo pide. */
export function eliminarContenido(lista: ContenidoRow[], contenidoId: string): void {
  const c = lista.find((x) => x.id === contenidoId);
  if (!c) throw new ContenidoError(404, 'contenido_no_existe', 'El archivo no existe o ya se ha eliminado.');
  borrar(c);
  registrarEventoAlta(c.alta_id, 'contenidos', 'El cliente ha eliminado un archivo.');
}

export async function leerContenido(c: ContenidoRow): Promise<Buffer> {
  const datos = await archivo.leer(c.id, contexto(c), c.sha256);
  if (!datos) throw new ContenidoError(500, 'contenido_ilegible', 'No se puede leer el archivo guardado.');
  return datos;
}

/** Descarga desde el panel. El aviso de contenidos nuevos se cierra. */
export async function descargarContenido(altaId: string, contenidoId: string): Promise<{ fila: ContenidoRow; datos: Buffer }> {
  const fila = contenidosDeAlta(altaId).find((c) => c.id === contenidoId);
  if (!fila) throw new ContenidoError(404, 'contenido_no_existe', 'El archivo no existe o ya se ha eliminado.');
  const datos = await leerContenido(fila);
  resolveAlertsByDedupe(claveAviso(altaId));
  return { fila, datos };
}

/** ¿Ha enviado archivos alguna vez? Las declaraciones se conservan aunque los archivos ya no estén. */
export const hayDeclaraciones = (workspaceId: string): boolean => !!negocioGet('SELECT 1 FROM declaraciones_contenidos WHERE workspace_id = ? LIMIT 1', workspaceId);

/**
 * Ficheros sin su fila: Skyway se paró mientras el cliente los subía. No se sabe
 * de quién son; el margen es para no tocar un envío en marcha.
 */
const borrarSueltos = (antesDe: number): number =>
  archivo.borrarSueltos(new Set(negocioAll<{ id: string }>('SELECT id FROM alta_contenidos').map((c) => c.id)), antesDe);

/** Todos los de una cuenta, cuando pide que se supriman sus datos. */
export function suprimirContenidos(workspaceId: string): number {
  const lista = contenidosDeCuenta(workspaceId);
  for (const c of lista) borrar(c);
  // Puede haber sueltos suyos: con una hora de margen, que ningún envío tarda tanto.
  borrarSueltos(Date.now() - DIA_MS / 24);
  return lista.length;
}

/**
 * Elimina lo que ha cumplido su plazo: 90 días desde que se publicó la web o se
 * canceló el alta. También lo que se ha quedado sin alta (la cuenta ya no existe).
 */
export function purgarContenidos(ahora = Date.now()): number {
  const lista = negocioAll<ContenidoRow>(
    `SELECT c.* FROM alta_contenidos c LEFT JOIN altas_web a ON a.id = c.alta_id
      WHERE a.id IS NULL OR (a.estado IN ('hecho', 'cancelada') AND COALESCE(a.hecha_at, a.updated_at) < ?)`,
    ahora - DIAS_CONTENIDOS * DIA_MS,
  );
  for (const c of lista) {
    borrar(c);
    resolveAlertsByDedupe(claveAviso(c.alta_id));
  }
  return lista.length + borrarSueltos(ahora - DIA_MS);
}
