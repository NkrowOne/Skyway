/**
 * Documentos y contratos de los clientes: se generan de una plantilla o se
 * suben en PDF, se envían a firmar, se firman y se guardan.
 *
 * - Lo que se firma no cambia. El PDF que ve el cliente queda fijado con su
 *   huella SHA-256 al crearse; corregirlo es anularlo y hacer otro. Firmas y
 *   hechos solo se añaden (`documentosesquema.ts`), y cada hecho lleva la huella
 *   del anterior.
 * - Firman las dos partes. Nubimio, una persona administradora con su sesión al
 *   enviarlo, o el sistema con la autorización del titular (`firmaautomatica.ts`),
 *   solo en el contrato que el cliente ya ha aceptado en línea. El cliente, de una de estas formas:
 *   · en línea: sesión del Área de clientes, código de un solo uso a su correo o por SMS
 *     a su móvil verificado (`codigoseguridad.ts`) y declaración expresa. Es una firma electrónica simple (eIDAS art. 25.1).
 *   · con certificado o en papel: sube el PDF firmado y una persona lo revisa
 *     antes de darlo por bueno. Skyway no valida certificados: se comprueba en
 *     VALIDe (valide.redsara.es).
 *   La administración nunca firma por el cliente; puede archivar un papel que el
 *   cliente firmó, y así consta.
 * - Los PDF van cifrados (AES-256-GCM) en `DATA_DIR/documentos` con
 *   `documentos.key`. Protege una copia de la carpeta sin la clave; no protege
 *   de quien ya ha entrado en el servidor.
 * - Plazo: cinco años desde el fin del contrato (`plazos.ts`).
 *
 * Las aceptaciones por casilla (`legal.ts`) no se duplican aquí: la lista las
 * enseña junto a los documentos.
 */
import crypto from 'crypto';
import { MAX_PDF_BYTES, archivoCifrado, errorPdf, sha256 } from './archivocifrado';
import { brandName, canSendMail, contextoMarca, fechaCorreo, notifyAdmin, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { darAcceso, destinatarioDe } from './clientaccounts';
import { codigoNuevo, correoTapado, entregarCodigo, movilParaCodigos, movilTapado } from './codigoseguridad';
import { getBillingProfile } from './company';
import { ParteDocumento, renderDocumentoPdf } from './contratopdf';
import { finPrevisto } from './fincontrato';
import { admiteFirma, estamparFirma, leerFirmaPng } from './firmapdf';
import { getUser, getWorkspace, listWorkspaceUsers, negocioAll, negocioGet, negocioRun, transaction, yaAvisado } from './db';
import { sinAcentos } from './documentosesquema';
import { AceptacionLegalRow, DOCUMENTO_CONFORMIDAD, DOCUMENTOS_LEGALES, documentoLegal, finDeContrato } from './legal';
import { estadoLegalWeb, sincronizarLegalWeb, subencargadosPublicados, textoVigente } from './legalweb';
import { CASOS, CasoId, Plantilla, TipoDocumento, coincideConPublicado, mismosSubencargados, plantillaDe, rellenar, TIPOS_DOCUMENTO, tipoDocumento, tiposDePrueba } from './plantillasdocumentos';
import { normalizarNif } from './nif';
import { MovilVerificado, SmsError } from './verificacionmovil';
import { Sentido, ordenSql } from './ordenlista';
import { UserRow, WorkspaceRow } from './types';
import { fechaPrueba } from './util';

export type EstadoDocumento = 'borrador' | 'pendiente' | 'por_revisar' | 'firmado' | 'rechazado' | 'anulado' | 'archivado';
export const ESTADOS_DOCUMENTO = ['borrador', 'pendiente', 'por_revisar', 'firmado', 'rechazado', 'anulado', 'archivado'] as const satisfies readonly EstadoDocumento[];
export type ClaseFichero = 'original' | 'firmado' | 'justificante';
export const CLASES_FICHERO = ['original', 'firmado', 'justificante'] as const satisfies readonly ClaseFichero[];
/** Cómo se nombra cada fichero en el historial. */
const NOMBRE_FICHERO: Record<ClaseFichero, string> = { original: 'Documento original', firmado: 'Documento firmado', justificante: 'Justificante de firma' };

export interface DocumentoRow {
  id: string;
  referencia: string;
  workspace_id: string | null;
  cliente: string;
  tipo: string;
  titulo: string;
  version: string;
  origen: 'plantilla' | 'subido';
  estado: EstadoDocumento;
  visible: number;
  conservar: number;
  notas: string;
  creado_por: string;
  created_at: number;
  updated_at: number;
  enviado_at: number | null;
  firmado_at: number | null;
  /** Una autorización que el cliente ha retirado o que ha dejado de usarse: desde aquí cuentan sus 5 años. */
  fin_uso_at: number | null;
  copia_pendiente: number;
  /** Documentación interna: la otra parte, y su fecha y su vencimiento («2026-12-22»). */
  tercero: string;
  fecha_documento: string | null;
  vence: string | null;
  /** El vencimiento del que ya se ha avisado: cambiarlo vuelve a avisar. */
  vence_avisado: string | null;
  /** Solo en un borrador: lo que se propone para el envío. Al enviarlo, lo que vale queda en el historial. */
  envio_motivo: string;
  envio_mensaje: string;
}
export interface FicheroRow {
  id: string;
  documento_id: string;
  clase: ClaseFichero;
  sha256: string;
  bytes: number;
  created_at: number;
}
export interface FirmaRow {
  id: string;
  documento_id: string;
  parte: 'cliente' | 'nubimio';
  metodo: 'codigo' | 'sesion' | 'certificado' | 'papel' | 'autorizacion' | 'aceptacion';
  nombre: string;
  nif: string;
  cargo: string;
  correo: string;
  ip: string;
  ua: string;
  declaracion: string;
  sha256: string;
  codigo_enviado_at: number | null;
  codigo_validado_at: number | null;
  user_id: string | null;
  at: number;
  /** La autorización o la aceptación en línea en que se apoya. */
  prueba_id: string | null;
  /** Se firmó por el enlace del aviso: cuándo se envió. Con la sesión iniciada, null. */
  enlace_at: number | null;
  /** El móvil al que llegó el código; vacío, llegó al correo. */
  movil: string;
  movil_verificado_at: number | null;
}
export interface EventoRow {
  id: number;
  documento_id: string;
  tipo: string;
  actor: string;
  detalle: string;
  ip: string;
  at: number;
  huella: string;
}

/** Quién hace algo con un documento, para el registro de hechos. */
export interface Actor {
  nombre: string;
  userId: string | null;
  ip: string;
  ua: string;
}

export class DocumentoError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export { MAX_PDF_BYTES, errorPdf };
export const CODIGO_TTL_MS = 10 * 60_000;
export const CODIGO_INTENTOS = 5;
/** Entre un código y el siguiente, para no llenar el buzón del cliente. */
const CODIGO_ESPERA_MS = 60_000;

/** En qué calidad firma cada persona (Legal, 22-12-2026). */
export const CALIDADES = ['Representante legal', 'Titular, en su propio nombre', 'Apoderado'] as const;
export type Calidad = (typeof CALIDADES)[number];

const nuevoId = (prefijo: string): string => `${prefijo}_${crypto.randomBytes(10).toString('hex')}`;
// eslint-disable-next-line no-control-regex
const limpio = (t: string, max: number): string => t.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
/** Un texto de varios párrafos: conserva los saltos de línea. */
const limpioConParrafos = (t: string, max: number): string => t.split(/\r?\n/).map((l) => limpio(l, max)).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);

// ---------------------------------------------------------------------------
// Ficheros cifrados
// ---------------------------------------------------------------------------

const archivo = archivoCifrado({
  carpeta: 'documentos',
  clave: 'documentos.key',
  hayFicheros: () => !!negocioGet('SELECT 1 FROM documento_ficheros UNION ALL SELECT 1 FROM firma_titular LIMIT 1'),
  errorClave: (motivo) =>
    new DocumentoError(
      500,
      'documents_key_missing',
      motivo === 'falta'
        ? 'Falta la clave de los documentos (documentos.key). Recupérala de una copia de seguridad.'
        : 'No se ha podido crear la clave de los documentos.',
    ),
});
const nombreEnDisco = (docId: string, clase: ClaseFichero): string => `${docId}-${clase}`;
/** El fichero va atado a su documento y a su clase. */
const contexto = (docId: string, clase: ClaseFichero): string => `${docId}:${clase}`;
const guardarFichero = (docId: string, clase: ClaseFichero, pdf: Buffer): Promise<{ sha256: string; bytes: number }> =>
  archivo.guardar(nombreEnDisco(docId, clase), contexto(docId, clase), pdf);

function apuntarFichero(docId: string, clase: ClaseFichero, f: { sha256: string; bytes: number }, at: number): void {
  negocioRun('INSERT INTO documento_ficheros (id, documento_id, clase, sha256, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?)', nuevoId('dfi'), docId, clase, f.sha256, f.bytes, at);
}

export const ficherosDe = (docId: string): FicheroRow[] =>
  negocioAll<FicheroRow>('SELECT * FROM documento_ficheros WHERE documento_id = ? ORDER BY created_at, clase', docId);

function fichero(docId: string, clase: ClaseFichero): FicheroRow {
  const f = negocioGet<FicheroRow>('SELECT * FROM documento_ficheros WHERE documento_id = ? AND clase = ?', docId, clase);
  if (!f) throw new DocumentoError(404, 'file_not_found', 'El fichero no existe.');
  return f;
}

/** Lee un PDF y comprueba que es el que se guardó: su huella tiene que coincidir. */
export async function leerFichero(docId: string, clase: ClaseFichero): Promise<Buffer> {
  const f = fichero(docId, clase);
  const pdf = await archivo.leer(nombreEnDisco(docId, clase), contexto(docId, clase), f.sha256);
  if (pdf) return pdf;
  throw new DocumentoError(500, 'file_damaged', 'El fichero guardado no se puede leer o no coincide con su huella. Recupéralo de una copia de seguridad.');
}

/**
 * Lee todos los ficheros de un documento y devuelve sus huellas ya comprobadas.
 * Lo usa el ensayo de las copias externas (`tools/copias.ts`): nunca devuelve el contenido.
 */
export async function comprobarDocumento(referencia: string): Promise<{ clase: ClaseFichero; bytes: number; sha256: string }[]> {
  const d = negocioGet<{ id: string }>('SELECT id FROM documentos WHERE referencia = ?', referencia);
  const ficheros = d ? ficherosDe(d.id) : [];
  if (!d || ficheros.length === 0) throw new DocumentoError(404, 'document_not_found', `El documento ${referencia} no está en esta base.`);
  const leidos = [];
  for (const f of ficheros) {
    const pdf = await leerFichero(d.id, f.clase);
    leidos.push({ clase: f.clase, bytes: pdf.length, sha256: sha256(pdf) });
  }
  return leidos;
}

function borrarFicheros(docId: string): void {
  for (const clase of CLASES_FICHERO) archivo.borrar(nombreEnDisco(docId, clase));
}

// ---------------------------------------------------------------------------
// Firma manuscrita del titular
// ---------------------------------------------------------------------------

/**
 * Se guarda cifrada y ninguna ruta la devuelve: solo sale dentro de un contrato,
 * cuando el propio titular lo firma por Nubimio con su sesión o lo ha autorizado
 * (`firmaautomatica.ts`). Nunca en un
 * borrador, ni con la sesión de otra persona administradora (Legal, 22-12-2026).
 */
export interface FirmaTitular {
  sha256: string;
  user_id: string;
  lugar: string;
  creado_por: string;
  created_at: number;
}
const FIRMA_TITULAR = 'firma-titular';
export const firmaTitular = (): FirmaTitular | undefined => negocioGet<FirmaTitular>('SELECT sha256, user_id, lugar, creado_por, created_at FROM firma_titular WHERE id = 1');

export async function guardarFirmaTitular(png: Buffer, lugar: string, actor: Actor): Promise<FirmaTitular> {
  if (firmaTitular()) throw new DocumentoError(409, 'signature_exists', 'Ya hay una firma guardada. Elimínala antes de guardar otra.');
  if (!(await leerFirmaPng(png))) throw new DocumentoError(400, 'invalid_image', 'La firma tiene que ser un PNG con fondo transparente, de 2000 píxeles por lado como máximo.');
  const f = await archivo.guardar(FIRMA_TITULAR, FIRMA_TITULAR, png);
  negocioRun('INSERT INTO firma_titular (id, sha256, user_id, lugar, creado_por, created_at) VALUES (1, ?, ?, ?, ?, ?)', f.sha256, actor.userId, limpio(lugar, 80), limpio(actor.nombre, 200), Date.now());
  return firmaTitular()!;
}

export function borrarFirmaTitular(): boolean {
  const habia = negocioRun('DELETE FROM firma_titular WHERE id = 1') === 1;
  archivo.borrar(FIRMA_TITULAR);
  return habia;
}

/** El PDF con la firma. Null si no la hay, si es de otra persona o si el PDF no tiene su recuadro. */
async function conFirmaTitular(pdf: Buffer, actor: Actor): Promise<Buffer | null> {
  if (firmaTitular()?.user_id !== actor.userId) return null;
  return estamparTitular(pdf);
}

async function estamparTitular(pdf: Buffer): Promise<Buffer | null> {
  const f = firmaTitular();
  if (!f || !admiteFirma(pdf)) return null;
  const png = await archivo.leer(FIRMA_TITULAR, FIRMA_TITULAR, f.sha256);
  const imagen = png && (await leerFirmaPng(png));
  if (!imagen) throw new DocumentoError(500, 'file_damaged', 'La firma guardada no se puede leer. Elimínala y guárdala de nuevo.');
  return estamparFirma(pdf, imagen);
}

function exigirPdf(b: Buffer): void {
  const error = errorPdf(b);
  if (error) throw new DocumentoError(400, 'invalid_pdf', error);
}

/** ¿Lleva dentro una firma electrónica con certificado? Solo dice que está, no que sea válida. */
export const llevaFirmaDigital = (b: Buffer): boolean => b.includes('/ByteRange') && /\/SubFilter\s*\/(ETSI\.CAdES\.detached|adbe\.pkcs7)/.test(b.toString('latin1'));

// ---------------------------------------------------------------------------
// Registro de hechos
// ---------------------------------------------------------------------------

/** Cabe entero el mensaje al cliente: es la prueba de lo que se le dijo. */
export const MAX_DETALLE = 2000;
export const MAX_MOTIVO = 500;

const huellaEvento = (anterior: string, e: Omit<EventoRow, 'id' | 'huella'>): string =>
  sha256(JSON.stringify([anterior, e.documento_id, e.tipo, e.actor, e.detalle, e.ip, e.at]));

function evento(docId: string, tipo: string, actor: Pick<Actor, 'nombre' | 'ip'>, detalle = '', at = Date.now()): void {
  const anterior = negocioGet<{ huella: string }>('SELECT huella FROM documento_eventos WHERE documento_id = ? ORDER BY id DESC LIMIT 1', docId)?.huella ?? '';
  const e = { documento_id: docId, tipo, actor: limpio(actor.nombre, 200), detalle: limpioConParrafos(detalle, MAX_DETALLE), ip: limpio(actor.ip, 64), at };
  negocioRun(
    'INSERT INTO documento_eventos (documento_id, tipo, actor, detalle, ip, at, huella) VALUES (?, ?, ?, ?, ?, ?, ?)',
    docId, tipo, e.actor, e.detalle, e.ip, at, huellaEvento(anterior, e),
  );
}

export const eventosDe = (docId: string): EventoRow[] => negocioAll<EventoRow>('SELECT * FROM documento_eventos WHERE documento_id = ? ORDER BY id', docId);

/** El registro está entero: cada hecho lleva la huella que le toca. */
export function registroIntegro(docId: string): boolean {
  let anterior = '';
  for (const e of eventosDe(docId)) {
    if (huellaEvento(anterior, e) !== e.huella) return false;
    anterior = e.huella;
  }
  return true;
}

export const firmasDe = (docId: string): FirmaRow[] => negocioAll<FirmaRow>('SELECT * FROM documento_firmas WHERE documento_id = ? ORDER BY at', docId);

type FirmaNueva = Omit<FirmaRow, 'id' | 'prueba_id' | 'enlace_at' | 'movil' | 'movil_verificado_at'> & Partial<Pick<FirmaRow, 'movil' | 'movil_verificado_at'>> & { prueba_id?: string; enlace_at?: number };

function insertarFirma(f: FirmaNueva): void {
  negocioRun(
    `INSERT INTO documento_firmas (id, documento_id, parte, metodo, nombre, nif, cargo, correo, ip, ua, declaracion, sha256, codigo_enviado_at, codigo_validado_at, user_id, at, prueba_id, enlace_at, movil, movil_verificado_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    nuevoId('dfr'), f.documento_id, f.parte, f.metodo, limpio(f.nombre, 120), limpio(f.nif, 40), limpio(f.cargo, 60), f.correo, limpio(f.ip, 64), limpio(f.ua, 300),
    f.declaracion, f.sha256, f.codigo_enviado_at, f.codigo_validado_at, f.user_id, f.at, f.prueba_id ?? null, f.enlace_at ?? null, f.movil ?? '', f.movil_verificado_at ?? null,
  );
}

// ---------------------------------------------------------------------------
// Lectura y búsqueda
// ---------------------------------------------------------------------------

export function getDocumento(id: string): DocumentoRow {
  const d = negocioGet<DocumentoRow>('SELECT * FROM documentos WHERE id = ?', id);
  if (!d) throw new DocumentoError(404, 'document_not_found', 'El documento no existe.');
  return d;
}

/** Lo que el cliente puede ver: lo suyo que se le haya enviado o compartido. Un borrador no existe para él. */
export function documentoDeCliente(id: string, workspaceId: string): DocumentoRow {
  const d = negocioGet<DocumentoRow>("SELECT * FROM documentos WHERE id = ? AND workspace_id = ? AND visible = 1 AND estado <> 'borrador'", id, workspaceId);
  if (!d) throw new DocumentoError(404, 'document_not_found', 'El documento no existe.');
  return d;
}

export const documentosDeCliente = (workspaceId: string): DocumentoRow[] =>
  negocioAll<DocumentoRow>("SELECT * FROM documentos WHERE workspace_id = ? AND visible = 1 AND estado <> 'borrador' ORDER BY updated_at DESC LIMIT 200", workspaceId);

export const DIAS_AVISO_VENCE = 30;
/** El último día («2026-12-22») que ya entra en el aviso de vencimiento. */
const limiteVence = (ahora: number): string => new Date(ahora + DIAS_AVISO_VENCE * 86_400_000).toISOString().slice(0, 10);

export interface FiltroDocumentos {
  q?: string;
  tipo?: string;
  estado?: EstadoDocumento;
  workspaceId?: string;
  /** `true`: solo la documentación interna. `false`: todo menos ella. */
  internos?: boolean;
  /** Solo los vigentes que vencen en `DIAS_AVISO_VENCE` días o ya han vencido. */
  vencen?: boolean;
  desde?: number;
  hasta?: number;
  orden?: OrdenDocumentos;
  sentido?: Sentido;
  pagina?: number;
  porPagina?: number;
}

/** Las columnas por las que se ordena la lista. */
export const ORDENES_DOCUMENTOS = ['fecha', 'documento', 'cliente', 'proveedor', 'vence'] as const;
export type OrdenDocumentos = (typeof ORDENES_DOCUMENTOS)[number];
const COLUMNA_ORDEN: Record<OrdenDocumentos, string> = {
  fecha: 'fecha',
  documento: 'sin_acentos(titulo)',
  cliente: 'sin_acentos(cliente)',
  proveedor: 'sin_acentos(tercero)',
  vence: 'vence',
};

export interface FilaDocumento {
  /** `documento`: guardado aquí. `aceptacion`: casilla aceptada en línea (`legal.ts`). */
  clase: 'documento' | 'aceptacion';
  id: string;
  referencia: string;
  workspace_id: string | null;
  cliente: string;
  /** Documentación interna: la otra parte del contrato. */
  tercero: string;
  vence: string | null;
  tipo: string;
  titulo: string;
  version: string;
  estado: EstadoDocumento;
  firmante: string;
  fecha: number;
  url: string | null;
  /** Cuándo se retiró la autorización: sigue «firmado», pero ya no vale para lo que autorizaba. */
  finUso: number | null;
}

/**
 * Documentos y aceptaciones en línea, en una sola lista filtrada y paginada en
 * la consulta. La fecha es la del propio documento (documentación interna), la de
 * la firma o, sin ellas, la del último cambio.
 */
const FILAS = `
  SELECT 'documento' AS clase, d.id, d.referencia, d.workspace_id, COALESCE(w.name, d.cliente) AS cliente, d.tercero, d.vence, d.tipo, d.titulo, d.version, d.estado,
         COALESCE((SELECT f.nombre FROM documento_firmas f WHERE f.documento_id = d.id AND f.parte = 'cliente'), '') AS firmante,
         COALESCE(CAST(strftime('%s', d.fecha_documento) AS INTEGER) * 1000, d.firmado_at, d.updated_at) AS fecha, NULL AS url, d.fin_uso_at AS finUso,
         d.notas || ' ' || COALESCE((SELECT f.nif FROM documento_firmas f WHERE f.documento_id = d.id AND f.parte = 'cliente'), '') || ' ' || COALESCE(w.billing_tax_id, '') AS mas
    FROM documentos d LEFT JOIN workspaces w ON w.id = d.workspace_id
  UNION ALL
  SELECT 'aceptacion', a.id, '', a.workspace_id, COALESCE(w.name, a.workspace_id), '', NULL, a.documento,
         CASE a.documento ${DOCUMENTOS_LEGALES.map((d) => `WHEN '${d.id}' THEN '${d.titulo}'`).join(' ')} WHEN '${DOCUMENTO_CONFORMIDAD}' THEN 'Conformidad con la web' ELSE a.documento END,
         a.version, 'firmado', a.nombre, a.at, a.url, NULL, COALESCE(w.billing_tax_id, '')
    FROM aceptaciones_legales a LEFT JOIN workspaces w ON w.id = a.workspace_id`;

export function buscarDocumentos(f: FiltroDocumentos): {
  filas: FilaDocumento[];
  total: number;
  estados: Record<string, number>;
  /** El orden aplicado: la web solo ofrece ordenar si lo recibe. */
  orden: OrdenDocumentos;
  sentido: Sentido;
  pagina: number;
  paginas: number;
} {
  const donde: string[] = [];
  const valores: unknown[] = [];
  for (const palabra of sinAcentos(f.q ?? '').split(/\s+/).filter(Boolean).slice(0, 8)) {
    donde.push("instr(sin_acentos(titulo || ' ' || referencia || ' ' || cliente || ' ' || tercero || ' ' || firmante || ' ' || mas), ?) > 0");
    valores.push(palabra);
  }
  const igual = (columna: string, valor: unknown) => {
    donde.push(`${columna} = ?`);
    valores.push(valor);
  };
  if (f.tipo) igual('tipo', f.tipo);
  if (f.workspaceId) igual('workspace_id', f.workspaceId);
  if (f.internos !== undefined) donde.push(`workspace_id IS ${f.internos ? '' : 'NOT '}NULL`);
  if (f.vencen) {
    donde.push("estado = 'archivado' AND vence <= ?");
    valores.push(limiteVence(Date.now()));
  }
  if (f.desde !== undefined) {
    donde.push('fecha >= ?');
    valores.push(f.desde);
  }
  if (f.hasta !== undefined) {
    donde.push('fecha < ?');
    valores.push(f.hasta);
  }
  // El recuento por estado lleva los demás filtros: es lo que enseñan las pestañas.
  const base = donde.length ? ` WHERE ${donde.join(' AND ')}` : '';
  const estados = Object.fromEntries(
    negocioAll<{ estado: string; n: number }>(`SELECT estado, COUNT(*) AS n FROM (${FILAS})${base} GROUP BY estado`, ...valores).map((e) => [e.estado, e.n]),
  );
  if (f.estado) igual('estado', f.estado);
  const total = f.estado ? (estados[f.estado] ?? 0) : Object.values(estados).reduce((s, n) => s + n, 0);
  const porPagina = Math.min(100, Math.max(1, f.porPagina ?? 25));
  const paginas = Math.max(1, Math.ceil(total / porPagina));
  const pagina = Math.min(paginas, Math.max(1, f.pagina ?? 1));
  const orden = f.orden ?? 'fecha';
  const sentido = f.sentido ?? (orden === 'fecha' ? 'desc' : 'asc');
  const filas = negocioAll<FilaDocumento>(
    `SELECT clase, id, referencia, workspace_id, cliente, tercero, vence, tipo, titulo, version, estado, firmante, fecha, url, finUso FROM (${FILAS})${donde.length ? ` WHERE ${donde.join(' AND ')}` : ''}
      ORDER BY ${ordenSql(COLUMNA_ORDEN[orden], sentido)}, fecha DESC, id LIMIT ? OFFSET ?`,
    ...valores,
    porPagina,
    (pagina - 1) * porPagina,
  );
  return { filas, total, estados, orden, sentido, pagina, paginas };
}

// ---------------------------------------------------------------------------
// Qué documentos necesita una cuenta
// ---------------------------------------------------------------------------

export const casosDe = (workspaceId: string): CasoId[] =>
  negocioAll<{ caso: CasoId }>('SELECT caso FROM cuenta_casos WHERE workspace_id = ? ORDER BY caso', workspaceId).map((c) => c.caso);

export function guardarCasos(workspaceId: string, casos: readonly CasoId[]): void {
  transaction(() => {
    negocioRun('DELETE FROM cuenta_casos WHERE workspace_id = ?', workspaceId);
    for (const c of new Set(casos)) negocioRun('INSERT INTO cuenta_casos (workspace_id, caso) VALUES (?, ?)', workspaceId, c);
  });
}

export interface DocumentoNecesario {
  tipo: string;
  titulo: string;
  motivo: string;
  estado: 'hecho' | 'en_curso' | 'falta';
  /** El documento que lo cumple o que está en marcha. */
  documentoId: string | null;
}

/**
 * Lo que toca según el caso (Legal, 22-12-2026). Todos los clientes, el contrato
 * de protección de datos: vale aceptado en línea, salvo en una actividad
 * jurídica, que lo necesita firmado con su cláusula. Las condiciones de dominios
 * siguen su camino en `legal.ts`.
 */
export function documentosNecesarios(workspaceId: string): DocumentoNecesario[] {
  const casos = new Set(casosDe(workspaceId));
  const motivos = new Map<string, string>([['encargo', 'Todos los clientes con web o correo alojados']]);
  for (const c of CASOS) if (casos.has(c.id)) for (const tipo of c.documentos) motivos.set(tipo, c.titulo);
  return [...motivos].map(([tipo, motivo]) => {
    const t = tipoDocumento(tipo)!;
    const d = negocioGet<{ id: string; estado: EstadoDocumento }>(
      `SELECT id, estado FROM documentos WHERE workspace_id = ? AND tipo = ? AND estado IN ('firmado', 'archivado', 'por_revisar', 'pendiente', 'borrador')
        ORDER BY CASE estado WHEN 'firmado' THEN 0 WHEN 'archivado' THEN 1 WHEN 'por_revisar' THEN 2 WHEN 'pendiente' THEN 3 ELSE 4 END, updated_at DESC LIMIT 1`,
      workspaceId,
      tipo,
    );
    const hecho = d?.estado === 'firmado' || (d?.estado === 'archivado' && !t.seFirma);
    const enLinea =
      tipo === 'encargo' && !casos.has('juridico') && !!negocioGet("SELECT 1 FROM aceptaciones_legales WHERE workspace_id = ? AND documento = 'encargo' LIMIT 1", workspaceId);
    return { tipo, titulo: t.titulo, motivo, estado: hecho || enLinea ? 'hecho' : d ? 'en_curso' : 'falta', documentoId: d?.id ?? null };
  });
}

// ---------------------------------------------------------------------------
// Alta: de una plantilla o subido
// ---------------------------------------------------------------------------

function siguienteReferencia(at: number): string {
  const prefijo = `DOC${new Date(at).getUTCFullYear()}`;
  const ultima = negocioGet<{ n: number | null }>('SELECT MAX(CAST(substr(referencia, 8) AS INTEGER)) AS n FROM documentos WHERE referencia LIKE ?', `${prefijo}%`)?.n ?? 0;
  return `${prefijo}${String(ultima + 1).padStart(4, '0')}`;
}

/** Lo que se escribe al enviar un documento a firmar. */
export interface TextosEnvio {
  motivo: string;
  mensaje: string;
}

interface Alta {
  workspace: WorkspaceRow | null;
  tipo: string;
  titulo: string;
  version: string;
  notas: string;
  envio?: TextosEnvio;
  tercero?: string;
  fecha?: string | null;
  vence?: string | null;
}

async function crear(a: Alta, origen: DocumentoRow['origen'], actor: Actor, pdfDe: (referencia: string, at: number) => Promise<Buffer>): Promise<DocumentoRow> {
  const id = nuevoId('doc');
  const at = Date.now();
  // La referencia va impresa en el PDF, así que se reserva antes de generarlo.
  const referencia = transaction(() => {
    const ref = siguienteReferencia(at);
    negocioRun(
      `INSERT INTO documentos (id, referencia, workspace_id, cliente, tipo, titulo, version, origen, estado, notas, envio_motivo, envio_mensaje, tercero, fecha_documento, vence, creado_por, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'borrador', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, ref, a.workspace?.id ?? null, a.workspace?.name ?? '', a.tipo, limpio(a.titulo, 160), limpio(a.version, 40), origen, a.notas.trim().slice(0, 2000), a.envio?.motivo ?? '', a.envio?.mensaje ?? '', limpio(a.tercero ?? '', 120), a.fecha ?? null, a.vence ?? null, limpio(actor.nombre, 200), at, at,
    );
    return ref;
  });
  try {
    const f = await guardarFichero(id, 'original', await pdfDe(referencia, at));
    transaction(() => {
      apuntarFichero(id, 'original', f, at);
      evento(id, 'creado', actor, `${origen === 'plantilla' ? 'Generado de la plantilla' : 'Subido'}. Huella ${f.sha256}`, at);
    });
  } catch (err) {
    borrarFicheros(id);
    negocioRun('DELETE FROM documentos WHERE id = ?', id);
    throw err;
  }
  return getDocumento(id);
}

export interface Firmante {
  nombre: string;
  nif: string;
  /** «Representante»: quien acepta en línea por una empresa, que solo declara que puede representarla (Legal, 22-12-2026). */
  calidad: Calidad | 'Representante';
}

/** El NIF de una persona jurídica empieza por una de estas letras. */
export const esSociedad = (nif: string): boolean => /^[ABCDEFGHJNPQRSUVW]\d/.test(normalizarNif(nif));

/** Los datos de Nubimio salen del perfil fiscal. Sin ellos no hay contrato. */
export function parteNubimio(): { parte: ParteDocumento; firmante: Firmante } {
  const p = getBillingProfile();
  const faltan = [!p.companyName.trim() && 'el titular', !p.taxId.trim() && 'el NIF', !p.address.trim() && 'el domicilio'].filter(Boolean);
  if (faltan.length) throw new DocumentoError(409, 'issuer_incomplete', `Faltan datos fiscales de Nubimio: ${faltan.join(', ')}.`);
  // Hoy el titular es una persona física. Una sociedad firma por medio de su representante.
  const sociedad = esSociedad(p.taxId);
  const calidad: Calidad = sociedad ? 'Representante legal' : 'Titular, en su propio nombre';
  return {
    parte: {
      rotulo: brandName(),
      filas: [
        { rotulo: sociedad ? 'Razón social' : calidad, valor: p.companyName },
        ...(p.companyName.trim() !== brandName() ? [{ rotulo: 'Nombre comercial', valor: brandName() }] : []),
        { rotulo: 'NIF', valor: p.taxId },
        { rotulo: 'Domicilio profesional', valor: p.address.replace(/\s*\r?\n\s*/g, ', ') },
        { rotulo: 'Correo electrónico', valor: contextoMarca().supportEmail },
      ],
    },
    firmante: { nombre: p.companyName, nif: p.taxId, calidad },
  };
}

/** Quien acepta en línea no da su NIF, sino el de la empresa: consta por su nombre. */
function parteCliente(ws: WorkspaceRow, f: Firmante, enLinea = false): ParteDocumento {
  const faltan = [!ws.billing_tax_id?.trim() && 'el NIF', !ws.billing_address?.trim() && 'el domicilio'].filter(Boolean);
  if (faltan.length) throw new DocumentoError(409, 'client_incomplete', `Faltan datos fiscales del cliente en su ficha: ${faltan.join(' y ')}.`);
  const propio = f.calidad === 'Titular, en su propio nombre';
  return {
    rotulo: 'El Cliente',
    filas: [
      { rotulo: propio ? f.calidad : 'Nombre o razón social', valor: propio ? f.nombre : ws.name },
      ...(propio && f.nombre.trim() !== ws.name.trim() ? [{ rotulo: 'Nombre comercial', valor: ws.name }] : []),
      { rotulo: 'NIF', valor: ws.billing_tax_id ?? '' },
      { rotulo: 'Domicilio', valor: (ws.billing_address ?? '').replace(/\s*\r?\n\s*/g, ', ') },
      { rotulo: 'Correo electrónico', valor: ws.billing_email ?? '' },
      ...(propio ? [] : [enLinea ? { rotulo: 'Aceptado por', valor: f.nombre } : { rotulo: f.calidad, valor: `${f.nombre}, NIF ${f.nif}` }]),
    ],
  };
}

function pieDocumento(referencia: string): string {
  const m = contextoMarca();
  return [m.brand, referencia, m.supportEmail].filter(Boolean).join('  ·  ');
}

/** El documento de la web que tiene las mismas cláusulas que la plantilla; ninguno si la web no se lee. */
function documentoPublicado(plantilla: Plantilla) {
  const { activo, enlazada } = estadoLegalWeb();
  return activo && enlazada ? DOCUMENTOS_LEGALES.find((d) => d.id === plantilla.tipo) : undefined;
}

/** ¿Sus cláusulas son las de la última lectura de la web? No la consulta: lo mira cada día `npm run sincronia` de Nubimio. */
export function plantillaAlDia(plantilla: Plantilla): boolean {
  const doc = documentoPublicado(plantilla);
  return !doc || coincideConPublicado(plantilla, textoVigente(doc.id, documentoLegal(doc.id).version));
}

/**
 * La versión con la que sale un documento de plantilla. Si la web publica ese
 * texto, manda la web: se le pregunta en el momento y las cláusulas de la
 * plantilla tienen que ser las publicadas, palabra por palabra. Así una versión
 * que solo cambia el anexo de subencargados vale sin tocar la plantilla, y con
 * una que cambia las cláusulas no sale ningún contrato con el texto antiguo.
 * Hasta la primera lectura buena de la web vale la versión de la plantilla.
 */
async function versionVigente(plantilla: Plantilla): Promise<{ version: string; publicado: string }> {
  const doc = documentoPublicado(plantilla);
  if (!doc) return { version: plantilla.version, publicado: '' };
  if (!(await sincronizarLegalWeb())) {
    throw new DocumentoError(503, 'legal_unavailable', 'No se ha podido leer en la web la versión vigente del contrato. Inténtalo de nuevo en unos minutos.');
  }
  const { version } = documentoLegal(doc.id);
  if (!plantillaAlDia(plantilla)) {
    throw new DocumentoError(409, 'template_outdated', `La web publica la versión ${version} de «${doc.titulo}» con otras cláusulas. Hay que actualizar la plantilla antes de crear o enviar este documento.`);
  }
  return { version, publicado: textoVigente(doc.id, version) };
}

/** Los datos de la plantilla, comprobados y con la forma que espera su texto. */
function valoresDe(plantilla: Plantilla, ws: WorkspaceRow, firmante: Firmante, campos: Record<string, string>): Record<string, string> {
  const valores: Record<string, string> = {
    cliente: ws.name,
    firmante: limpio(firmante.nombre, 120),
    papel: firmante.calidad === 'Titular, en su propio nombre' ? 'titular' : firmante.calidad.toLowerCase(),
  };
  for (const c of plantilla.campos) {
    const v = (campos[c.id] ?? '').trim();
    if (c.tipo === 'casilla') valores[c.id] = v === 'si' ? 'si' : '';
    else if (!v) throw new DocumentoError(400, 'field_missing', `Falta «${c.rotulo}».`);
    // Las llaves de un valor no se vuelven a interpretar como parte de la plantilla.
    else if (/\{\{|\}\}/.test(v)) throw new DocumentoError(400, 'field_invalid', `«${c.rotulo}» no admite llaves dobles.`);
    else valores[c.id] = v;
  }
  if (valores.subencargados) {
    valores.subencargados = valores.subencargados
      .split(/\r?\n/)
      .map((l) => l.replace(/^[-•\s]+/, '').trim())
      .filter(Boolean)
      .map((l) => `- ${l}`)
      .join('\n');
  }
  if (valores.proveedores) valores.proveedores = valores.proveedores.split(/\r?\n/).map((l) => l.trim().replace(/[.;]$/, '')).filter(Boolean).join('; ');
  return valores;
}

function pdfDePlantilla(
  c: { tipo: TipoDocumento; plantilla: Plantilla; version: string; valores: Record<string, string>; partes: ParteDocumento[]; firmante: Firmante; nosotros: Firmante; aceptado?: string },
  referencia: string,
  at: number,
): Promise<Buffer> {
  return renderDocumentoPdf({
    referencia,
    autor: brandName(),
    titulo: c.tipo.titulo,
    subtitulo: c.plantilla.subtitulo,
    datos: [`Versión ${c.version}`, fechaCorreo(at)],
    entrada: rellenar(c.plantilla.entrada, c.valores),
    partes: c.partes,
    cuerpo: rellenar(c.plantilla.cuerpo, c.valores),
    firmas: c.tipo.seFirma
      ? [
          { rotulo: 'El Cliente', nombre: c.firmante.nombre, detalle: c.firmante.calidad, aceptado: c.aceptado },
          { rotulo: brandName(), nombre: c.nosotros.nombre, detalle: c.nosotros.calidad, fecha: fechaCorreo(at) },
        ]
      : undefined,
    cierre: c.tipo.seFirma && !c.aceptado ? `Las partes firman ${c.plantilla.clase}, en dos ejemplares o con firma electrónica.` : undefined,
    pie: pieDocumento(referencia),
    creado: at,
  });
}

export async function generarDocumento(
  datos: { workspaceId: string; tipo: string; firmante: Firmante; campos: Record<string, string>; notas?: string; envio?: TextosEnvio },
  actor: Actor,
): Promise<DocumentoRow> {
  const tipo = tipoDocumento(datos.tipo);
  const plantilla = plantillaDe(datos.tipo);
  if (!tipo || !plantilla) throw new DocumentoError(400, 'no_template', 'Este tipo de documento no tiene plantilla: sube el PDF.');
  const ws = getWorkspace(datos.workspaceId);
  if (!ws) throw new DocumentoError(404, 'not_found', 'La cuenta no existe.');
  exigirFirmante(datos.firmante);
  const cliente = parteCliente(ws, datos.firmante);
  const nosotros = parteNubimio();
  const { version, publicado } = await versionVigente(plantilla);

  const valores = valoresDe(plantilla, ws, datos.firmante, datos.campos);
  const d = await crear({ workspace: ws, tipo: tipo.id, titulo: tipo.titulo, version, notas: datos.notas ?? '', envio: datos.envio }, 'plantilla', actor, (referencia, at) =>
    pdfDePlantilla({ tipo, plantilla, version, valores, partes: [cliente, nosotros.parte], firmante: datos.firmante, nosotros: nosotros.firmante }, referencia, at),
  );
  // Se puede cambiar a propósito, pero quitar uno que se usa deja sin autorización del cliente: queda anotado y el panel avisa.
  if (publicado && valores.subencargados && !mismosSubencargados(valores.subencargados, publicado)) {
    evento(d.id, 'subencargados_distintos', actor, `La lista no es la del anexo II de la versión ${version} publicada en la web.`);
  }
  return d;
}

export async function subirDocumento(
  datos: { workspaceId: string | null; tipo: string; titulo?: string; version?: string; notas?: string; tercero?: string; fecha?: string | null; vence?: string | null; pdf: Buffer; pdfFirmado?: Buffer | null },
  actor: Actor,
): Promise<DocumentoRow> {
  const tipo = tipoDocumento(datos.tipo);
  if (!tipo) throw new DocumentoError(400, 'validation', 'El tipo de documento no existe.');
  const ws = datos.workspaceId ? getWorkspace(datos.workspaceId) : null;
  if (datos.workspaceId && !ws) throw new DocumentoError(404, 'not_found', 'La cuenta no existe.');
  if (!ws && !tipo.interno) throw new DocumentoError(400, 'validation', 'Elige el cliente del documento.');
  if (ws && tipo.interno) throw new DocumentoError(400, 'validation', 'La documentación interna no se guarda en la ficha de un cliente.');
  exigirPdf(datos.pdf);
  if (datos.pdfFirmado) {
    if (!tipo.interno) throw new DocumentoError(400, 'validation', 'La copia firmada solo se guarda aquí en la documentación interna.');
    exigirPdf(datos.pdfFirmado);
  }
  const d = await crear(
    { workspace: ws ?? null, tipo: tipo.id, titulo: datos.titulo?.trim() || tipo.titulo, version: datos.version ?? '', notas: datos.notas ?? '', ...(tipo.interno ? { tercero: datos.tercero, fecha: datos.fecha, vence: datos.vence } : {}) },
    'subido',
    actor,
    async () => datos.pdf,
  );
  if (datos.pdfFirmado) apuntarFichero(d.id, 'firmado', await guardarFichero(d.id, 'firmado', datos.pdfFirmado), Date.now());
  return d;
}

function exigirFirmante(f: Firmante): void {
  if (limpio(f.nombre, 120).length < 3) throw new DocumentoError(400, 'validation', 'Indica el nombre y los apellidos de quien firma.');
  if (limpio(f.nif, 40).length < 5) throw new DocumentoError(400, 'validation', 'Indica el NIF de quien firma.');
}

// ---------------------------------------------------------------------------
// Cambios de estado
// ---------------------------------------------------------------------------

/**
 * Cambia de estado solo si sigue en uno de los esperados: dos personas a la vez,
 * o un doble clic, no firman dos veces. Va dentro de la transacción de quien llama.
 */
function pasarA(docId: string, desde: readonly EstadoDocumento[], hasta: EstadoDocumento, at: number): void {
  const n = negocioRun(`UPDATE documentos SET estado = ?, updated_at = ? WHERE id = ? AND estado IN (${desde.map(() => '?').join(', ')})`, hasta, at, docId, ...desde);
  if (n !== 1) throw new DocumentoError(409, 'document_state', 'El documento ha cambiado de estado. Vuelve a cargar la página.');
  // Firmado, anulado, rechazado o en revisión: el enlace del aviso deja de valer.
  if (hasta !== 'pendiente') negocioRun('DELETE FROM documento_enlaces WHERE documento_id = ?', docId);
  // Fuera del borrador, lo que se dijo de verdad está en el historial.
  negocioRun("UPDATE documentos SET envio_motivo = '', envio_mensaje = '' WHERE id = ?", docId);
}

const ownerDe = (workspaceId: string): UserRow | undefined => listWorkspaceUsers(workspaceId).find((u) => u.role === 'owner');

export function urlDocumentoCliente(docId: string): string {
  const base = portalPublicUrl();
  return base ? `${base}/clientes/documentos/${docId}` : '';
}

// ---------------------------------------------------------------------------
// El enlace del aviso: leer y firmar ese documento sin entrar en el Área (Ciberseguridad y Legal, 25-12-2026)
// ---------------------------------------------------------------------------

export const DIAS_ENLACE_FIRMA = 30;
/** Con el enlace y sin el buzón se podrían probar códigos: cada enlace tiene un tope en total (Ciberseguridad). */
export const CODIGOS_POR_ENLACE = 10;
export const ERRORES_POR_ENLACE = 20;
const huellaEnlace = (token: string): string => sha256(Buffer.from(token));
const nuevoEnlaceFirma = (): string => crypto.randomBytes(32).toString('base64url');

/**
 * Uno por documento: el aviso siguiente deja sin valor el anterior. En la base solo queda la huella. Se guarda
 * cuando el correo ya ha salido: si el envío falla, el enlace anterior sigue valiendo.
 */
function guardarEnlaceFirma(docId: string, user: UserRow, token: string): void {
  const at = Date.now();
  negocioRun(
    `INSERT INTO documento_enlaces (documento_id, user_id, correo, huella, creado_at, expira_at)
     SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM documentos WHERE id = ? AND estado = 'pendiente')
     ON CONFLICT (documento_id) DO UPDATE SET user_id = excluded.user_id, correo = excluded.correo, huella = excluded.huella,
       creado_at = excluded.creado_at, expira_at = excluded.expira_at, codigos = 0, errores = 0`,
    docId, user.id, user.email, huellaEnlace(token), at, at + DIAS_ENLACE_FIRMA * 86_400_000, docId,
  );
}

const enlaceNoValido = (): DocumentoError => new DocumentoError(404, 'link_invalid', 'Este enlace ya no es válido. Puedes ver el documento en tu Área de clientes.');

/** Al pasar del tope el enlace se borra y se avisa a la administración; el documento sigue pendiente. */
function anularEnlace(d: DocumentoRow, actor: Actor): void {
  const enlace = negocioGet<{ creado_at: number }>('SELECT creado_at FROM documento_enlaces WHERE documento_id = ?', d.id);
  if (!enlace) return;
  negocioRun('DELETE FROM documento_enlaces WHERE documento_id = ?', d.id);
  evento(d.id, 'enlace_anulado', actor, 'Demasiados códigos solicitados o incorrectos desde el enlace del aviso');
  void notifyAdmin({
    subject: `Enlace de firma anulado: ${d.titulo}`,
    heading: 'Se ha anulado un enlace de firma',
    paragraphs: [
      'Desde el enlace del aviso se han solicitado demasiados códigos o se han introducido códigos incorrectos demasiadas veces.',
      'El documento sigue pendiente de firma. La persona puede firmarlo en su Área de clientes, o puedes volver a enviarle el aviso.',
    ],
    details: [{ label: 'Cuenta', value: d.cliente }, { label: 'Referencia', value: d.referencia }],
    workspaceId: d.workspace_id,
    type: 'portal_document_link_blocked',
    dedupeKey: `documento:${d.id}:enlace:${enlace.creado_at}`,
  }).catch(() => undefined);
}

export interface EnlaceFirma {
  documento: DocumentoRow;
  firmante: UserRow;
  workspace: WorkspaceRow;
  huella: string;
  enviadoAt: number;
}

/**
 * El documento y la persona de un enlace del aviso. Responde lo mismo si ha
 * caducado, se ha anulado o no ha existido nunca. Deja de valer si el documento
 * ya no está pendiente, cambia el correo de quien firma, la cuenta se suspende o
 * pide la baja.
 */
export function enlaceDeFirma(token: string): EnlaceFirma {
  const huella = huellaEnlace(token);
  const fila = negocioGet<{ documento_id: string; user_id: string; correo: string; creado_at: number }>(
    'SELECT documento_id, user_id, correo, creado_at FROM documento_enlaces WHERE huella = ? AND expira_at > ?',
    huella, Date.now(),
  );
  const documento = fila && negocioGet<DocumentoRow>("SELECT * FROM documentos WHERE id = ? AND estado = 'pendiente' AND visible = 1", fila.documento_id);
  const workspace = documento?.workspace_id ? getWorkspace(documento.workspace_id) : undefined;
  const firmante = fila ? getUser(fila.user_id) : undefined;
  if (
    !fila || !documento || !workspace || !firmante || firmante.role !== 'owner' || firmante.workspace_id !== workspace.id ||
    firmante.email !== fila.correo || workspace.status !== 'active' || finDeContrato(workspace.id) !== null || finPrevisto(workspace.id)
  ) {
    throw enlaceNoValido();
  }
  return { documento, firmante, workspace, huella, enviadoAt: fila.creado_at };
}

/**
 * Firma por Nubimio y lo deja listo para que firme el cliente. Avisarle por
 * correo es aparte (`avisar`): sin marcarlo, no sale ningún correo.
 */
/** Mientras se estampa la firma, un segundo envío del mismo documento espera su turno fuera: escribirían los dos el mismo fichero. */
const enviando = new Set<string>();

export async function enviarAFirmar(docId: string, o: { avisar: boolean; correo?: string; motivo?: string; mensaje?: string }, actor: Actor): Promise<{ documento: DocumentoRow; avisado: boolean; motivo: string | null }> {
  if (o.avisar) exigirDestinatario(getDocumento(docId), o.correo);
  if (enviando.has(docId)) throw new DocumentoError(409, 'document_state', 'El documento ya se está enviando.');
  enviando.add(docId);
  try {
    await firmarPorNubimio(docId, o, actor);
  } finally {
    enviando.delete(docId);
  }
  const r = o.avisar ? await avisarCliente(docId, actor, o.correo) : { avisado: false, motivo: null };
  return { documento: getDocumento(docId), ...r };
}

async function firmarPorNubimio(docId: string, o: { avisar: boolean; motivo?: string; mensaje?: string }, actor: Actor): Promise<void> {
  const d = getDocumento(docId);
  if (!d.workspace_id || !tipoDocumento(d.tipo)?.seFirma) throw new DocumentoError(409, 'not_signable', 'Este documento no se firma: archívalo.');
  const { firmante } = parteNubimio();
  const plantilla = d.origen === 'plantilla' ? plantillaDe(d.tipo) : undefined;
  if (plantilla) {
    const { version } = await versionVigente(plantilla);
    if (version !== d.version) {
      throw new DocumentoError(409, 'version_outdated', `Este borrador es de la versión ${d.version} y la vigente es la ${version}. Elimínalo y crea otro.`);
    }
    // La cabecera lleva la fecha del borrador y es la de nuestra firma: tiene que ser la de hoy.
    if (fechaCorreo(d.created_at) !== fechaCorreo(Date.now())) {
      throw new DocumentoError(409, 'date_outdated', `Este borrador lleva la fecha del ${fechaCorreo(d.created_at)} y la firma tiene que ser del mismo día. Elimínalo y crea otro.`);
    }
  }
  // Otra lista de subencargados puede ser correcta, pero quien la envía deja escrito por qué.
  const distintos = eventosDe(docId).some((e) => e.tipo === 'subencargados_distintos');
  const motivo = o.motivo?.trim() ?? '';
  if (distintos && motivo.length < 3) {
    throw new DocumentoError(400, 'reason_required', 'Los subencargados no son los publicados en la web. Indica el motivo antes de enviar el documento.');
  }
  const mensaje = o.mensaje?.trim() ?? '';
  if (mensaje && !o.avisar) throw new DocumentoError(400, 'validation', 'El mensaje va en el correo de aviso: marca «Avisar al cliente por correo».');
  if (d.estado !== 'borrador') throw new DocumentoError(409, 'document_state', 'El documento ha cambiado de estado. Vuelve a cargar la página.');
  // Se comprueba que el PDF está entero antes de poner nuestra firma en él.
  const borrador = await leerFichero(docId, 'original');
  const at = Date.now();
  // Lo que firma el cliente es el PDF ya firmado por Nubimio: su huella es la de los dos.
  const firmado = await conFirmaTitular(borrador, actor);
  const f = firmado ? await guardarFichero(docId, 'original', firmado) : fichero(docId, 'original');
  const apuntar = () => transaction(() => {
    pasarA(docId, ['borrador'], 'pendiente', at);
    if (firmado) {
      negocioRun("UPDATE documento_ficheros SET sha256 = ?, bytes = ? WHERE documento_id = ? AND clase = 'original'", f.sha256, f.bytes, docId);
      evento(docId, 'firma_estampada', actor, `Huella del borrador ${sha256(borrador)}`, at);
    }
    negocioRun('UPDATE documentos SET visible = 1, enviado_at = ? WHERE id = ?', at, docId);
    insertarFirma({
      documento_id: docId,
      parte: 'nubimio',
      metodo: 'sesion',
      nombre: firmante.nombre,
      nif: firmante.nif,
      cargo: firmante.calidad,
      correo: actor.nombre,
      ip: actor.ip,
      ua: actor.ua,
      declaracion: firmado
        ? `Firma por ${brandName()}: ${firmante.nombre}, ${firmante.calidad.toLowerCase()}, con su sesión iniciada. El documento incluye una imagen de su firma manuscrita, añadida en ese momento. La validez de la firma se basa en los hechos recogidos en este justificante.`
        : `Firma por ${brandName()} con la sesión iniciada de una persona administradora.`,
      sha256: f.sha256,
      codigo_enviado_at: null,
      codigo_validado_at: null,
      user_id: actor.userId,
      at,
    });
    if (distintos) evento(docId, 'subencargados_motivo', actor, motivo, at);
    if (mensaje) evento(docId, 'mensaje_cliente', actor, mensaje, at);
    evento(docId, 'firmado_nubimio', actor, `Huella ${f.sha256}`, at);
  });
  try {
    apuntar();
  } catch (err) {
    // El borrador vuelve a su sitio: su huella guardada sigue siendo la suya.
    if (firmado) await guardarFichero(docId, 'original', borrador);
    throw err;
  }
}

/**
 * La persona que envía ha visto a qué correo se avisa. La ficha puede haber cambiado desde entonces, también
 * con un token: si ya no es el mismo, no se firma ni se envía nada.
 */
function exigirDestinatario(d: DocumentoRow, visto: string | undefined): void {
  const ws = d.workspace_id ? getWorkspace(d.workspace_id) : undefined;
  if (visto && ws && destinatarioDe(ws)?.correo !== visto) {
    throw new DocumentoError(409, 'recipient_changed', 'El correo que recibe el aviso ha cambiado. Vuelve a cargar la página y revísalo.');
  }
}

/** Correo al cliente con el enlace para leer y firmar. El PDF no va adjunto: se lee con la sesión iniciada. */
export async function avisarCliente(docId: string, actor: Actor, correo?: string): Promise<{ avisado: boolean; motivo: string | null }> {
  const d = getDocumento(docId);
  if (d.estado !== 'pendiente' || !d.workspace_id) throw new DocumentoError(409, 'document_state', 'Solo se avisa de un documento pendiente de firma.');
  exigirDestinatario(d, correo);
  if (!portalPublicUrl()) return { avisado: false, motivo: 'Falta la dirección de la web en los ajustes del Área de clientes.' };
  if (!canSendMail()) return { avisado: false, motivo: 'El correo saliente no está configurado.' };
  const ws = getWorkspace(d.workspace_id);
  // El acceso solo se da al correo que la persona ha visto y confirmado (`correo`).
  if (ws && correo && darAcceso(ws, correo)) evento(docId, 'acceso_creado', actor, `Acceso al Área de clientes para ${correo}`);
  const owner = ownerDe(d.workspace_id);
  if (!owner) return { avisado: false, motivo: 'La cuenta no tiene ninguna persona con acceso al Área de clientes. Revisa el correo de su ficha: falta o ya lo usa otra persona.' };
  // Se guarda con el documento: si el aviso se repite, el mensaje va otra vez.
  const mensaje = eventosDe(docId).filter((e) => e.tipo === 'mensaje_cliente').at(-1)?.detalle;
  // El botón abre el documento; el Área, con su sesión, sigue disponible.
  const token = nuevoEnlaceFirma();
  const enlace = `${portalPublicUrl()}/firmar?t=${token}`;
  const r = await sendBrandMail({
    to: owner.email,
    kind: 'legal_sign',
    workspaceId: d.workspace_id,
    subject: `Documento para firmar: ${d.titulo}`,
    heading: 'Tienes un documento para firmar',
    label: 'Documentos',
    preheader: `${d.titulo}, referencia ${d.referencia}.`,
    paragraphs: [
      saludoCorreo(ws?.contact_name),
      `El documento **${d.titulo}** está disponible para que lo firmes.`,
      ...(mensaje?.split(/\n\s*\n/) ?? []),
      `El botón abre el documento para leerlo y firmarlo. Para firmar en línea, recibirás un código en esta misma dirección de correo. El enlace es personal y es válido durante ${DIAS_ENLACE_FIRMA} días.`,
      `También puedes firmar con tu certificado electrónico o en papel y subir el PDF. Para ello, accede a tu Área de clientes con esta dirección de correo, ${owner.email}, y abre «Documentos».`,
    ],
    details: [
      { label: 'Documento', value: d.titulo },
      { label: 'Referencia', value: d.referencia },
    ],
    action: { label: 'Leer y firmar', url: enlace },
  });
  if (!r.ok) return { avisado: false, motivo: `No se ha podido enviar el correo: ${r.error}` };
  guardarEnlaceFirma(docId, owner, token);
  evento(docId, 'avisado', actor, `Correo a ${owner.email}`);
  return { avisado: true, motivo: null };
}

export function anularDocumento(docId: string, motivo: string, actor: Actor): DocumentoRow {
  const at = Date.now();
  transaction(() => {
    // Un documento firmado por las dos partes no se anula: se firma otro que lo sustituya.
    pasarA(docId, ['borrador', 'pendiente', 'por_revisar', 'archivado'], 'anulado', at);
    negocioRun('DELETE FROM documento_codigos WHERE documento_id = ?', docId);
    evento(docId, 'anulado', actor, motivo, at);
  });
  return getDocumento(docId);
}

/** Un documento que no se firma pasa directo al archivo. `visible`: el cliente lo ve en su área. */
export function archivarDocumento(docId: string, visible: boolean, actor: Actor): DocumentoRow {
  const d = getDocumento(docId);
  const at = Date.now();
  transaction(() => {
    pasarA(docId, ['borrador'], 'archivado', at);
    negocioRun('UPDATE documentos SET visible = ? WHERE id = ?', visible && d.workspace_id ? 1 : 0, docId);
    evento(docId, 'archivado', actor, visible && d.workspace_id ? 'Visible para el cliente' : '', at);
  });
  return getDocumento(docId);
}

/** Solo un borrador, que nadie ha visto ni firmado, se borra. */
export function borrarBorrador(docId: string): DocumentoRow {
  const d = getDocumento(docId);
  if (d.conservar) throw new DocumentoError(409, 'document_claim_open', 'El documento tiene una reclamación abierta: no se puede eliminar.');
  if (negocioRun("DELETE FROM documentos WHERE id = ? AND estado = 'borrador'", docId) !== 1) {
    throw new DocumentoError(409, 'document_state', 'Solo se puede eliminar un borrador. Un documento enviado se anula y se conserva.');
  }
  borrarFicheros(docId);
  return d;
}

/** Notas internas: el cliente nunca las ve. */
export function guardarNotas(docId: string, notas: string): DocumentoRow {
  getDocumento(docId);
  negocioRun('UPDATE documentos SET notas = ? WHERE id = ?', notas.trim().slice(0, 2000), docId);
  return getDocumento(docId);
}

/** Guarda lo escrito para el envío sin enviar nada: al volver al borrador sigue ahí. */
export function guardarEnvio(docId: string, envio: TextosEnvio): DocumentoRow {
  getDocumento(docId);
  if (negocioRun("UPDATE documentos SET envio_motivo = ?, envio_mensaje = ? WHERE id = ? AND estado = 'borrador'", envio.motivo, envio.mensaje, docId) !== 1) {
    throw new DocumentoError(409, 'document_state', 'Solo se guardan los textos del envío en un borrador.');
  }
  return getDocumento(docId);
}

/** Corrige la ficha de un documento interno (una renovación cambia su vencimiento). El PDF no se toca. */
export function cambiarDatosInternos(docId: string, datos: { tercero: string; version: string; fecha: string | null; vence: string | null }, actor: Actor): DocumentoRow {
  const d = getDocumento(docId);
  if (d.workspace_id || !tipoDocumento(d.tipo)?.interno) throw new DocumentoError(409, 'document_state', 'Solo se cambian los datos de la documentación interna.');
  const antes = [d.tercero, d.version, d.fecha_documento, d.vence];
  const nuevos = [limpio(datos.tercero, 120), limpio(datos.version, 40), datos.fecha, datos.vence];
  if (antes.every((v, i) => v === nuevos[i])) return d;
  transaction(() => {
    negocioRun('UPDATE documentos SET tercero = ?, version = ?, fecha_documento = ?, vence = ? WHERE id = ?', ...nuevos, docId);
    evento(docId, 'datos_internos', actor, ['Proveedor', 'Versión', 'Fecha', 'Vencimiento'].flatMap((n, i) => (antes[i] === nuevos[i] ? [] : [`${n}: ${antes[i] || 'sin dato'} → ${nuevos[i] || 'sin dato'}`])).join(' · '));
  });
  return getDocumento(docId);
}

export function marcarConservar(docId: string, conservar: boolean, actor: Actor): DocumentoRow {
  getDocumento(docId);
  transaction(() => {
    negocioRun('UPDATE documentos SET conservar = ? WHERE id = ?', conservar ? 1 : 0, docId);
    evento(docId, conservar ? 'reclamacion_abierta' : 'reclamacion_cerrada', actor);
  });
  return getDocumento(docId);
}

/** Los tipos cuyo plazo cuenta desde que se retiran o dejan de usarse, no desde el fin del contrato (Legal, 22-12-2026). */
const TIPOS_CON_USO = TIPOS_DOCUMENTO.filter((t) => t.plazoDesdeUso).map((t) => t.id);

/** El cliente retira su autorización, o ya no se usa. Se anota una vez: la primera fecha es la que cuenta. */
export function marcarFinDeUso(docId: string, actor: Actor): DocumentoRow {
  const d = getDocumento(docId);
  if (!TIPOS_CON_USO.includes(d.tipo) || !['firmado', 'archivado'].includes(d.estado)) {
    throw new DocumentoError(409, 'document_state', 'Solo se puede retirar una autorización firmada.');
  }
  if (d.fin_uso_at) return d;
  const at = Date.now();
  transaction(() => {
    negocioRun('UPDATE documentos SET fin_uso_at = ?, updated_at = ? WHERE id = ?', at, at, docId);
    evento(docId, 'fin_uso', actor, '', at);
  });
  return getDocumento(docId);
}

export function registrarDescarga(docId: string, clase: ClaseFichero, actor: Actor, porEnlace = false): void {
  evento(docId, 'descargado', actor, `${NOMBRE_FICHERO[clase]}${porEnlace ? ', con entrada por el enlace del aviso' : ''}`);
}

// ---------------------------------------------------------------------------
// Firma del cliente en línea
// ---------------------------------------------------------------------------

/** Lo que el cliente declara al firmar. Se guarda tal cual con la firma. */
export const declaracionCliente = (cliente: string): string =>
  `He leído el documento y lo acepto. Declaro que puedo firmar en nombre de ${cliente} y consiento en firmarlo por medios electrónicos.`;

/** Lo que declara al subir el PDF firmado fuera, según cómo lo haya firmado (textos de Legal). */
export const declaracionSubida = (cliente: string, metodo: 'certificado' | 'papel'): string =>
  `He leído el documento y lo acepto. Declaro que puedo firmar en nombre de ${cliente} y que el PDF que envío es ${
    metodo === 'papel' ? 'una copia completa del documento que he firmado' : 'el documento que he firmado con mi certificado electrónico'
  }.`;

const hashCodigo = (docId: string, huella: string, userId: string, codigo: string): string =>
  crypto.createHmac('sha256', archivo.clave()).update([docId, huella, userId, codigo].join(':')).digest('hex');

/** Un móvil verificado hace poco pudo ponerlo quien haya entrado en la cuenta: se firma por correo (Legal). */
const MOVIL_FIRME_MS = 48 * 3_600_000;
const movilDeFirma = (d: DocumentoRow, user: UserRow): MovilVerificado | null =>
  d.workspace_id ? movilParaCodigos(d.workspace_id, user.id, Date.now() - MOVIL_FIRME_MS) : null;

/** Dónde le va a llegar el código a quien firma, a medias: la pantalla lo dice antes de enviarlo. */
export function destinoCodigo(d: DocumentoRow, user: UserRow): { correo: string; movil: string | null } {
  const movil = movilDeFirma(d, user);
  return { correo: correoTapado(user.email), movil: movil ? movilTapado(movil.numero) : null };
}

/**
 * Envía el código a la persona que firma: por SMS si tiene el móvil verificado y, si no, a su correo.
 * Vale para este documento, esta huella y esta persona; uno nuevo deja sin valor el anterior.
 */
export async function pedirCodigo(docId: string, user: UserRow, actor: Actor, porEnlace = false): Promise<{ correo: string; movil: string | null; expiraEn: number }> {
  const d = getDocumento(docId);
  if (d.estado !== 'pendiente') throw new DocumentoError(409, 'document_state', 'Este documento ya no está pendiente de firma.');
  const movil = movilDeFirma(d, user);
  if (!movil && !canSendMail()) throw new DocumentoError(503, 'mail_not_configured', 'No se puede enviar el código en este momento. Inténtalo más tarde.');
  const at = Date.now();
  const anterior = negocioGet<{ enviado_at: number }>('SELECT enviado_at FROM documento_codigos WHERE documento_id = ?', docId);
  if (anterior && at - anterior.enviado_at < CODIGO_ESPERA_MS) throw new DocumentoError(429, 'rate_limited', 'Acabamos de enviarte un código. Espera un minuto antes de solicitar otro.');
  const f = fichero(docId, 'original');
  if (porEnlace && negocioRun('UPDATE documento_enlaces SET codigos = codigos + 1 WHERE documento_id = ? AND codigos < ?', docId, CODIGOS_POR_ENLACE) !== 1) {
    anularEnlace(d, actor);
    throw enlaceNoValido();
  }
  const codigo = codigoNuevo();
  negocioRun(
    `INSERT INTO documento_codigos (documento_id, user_id, correo, hash, sha256, intentos, enviado_at, expira_at, movil, movil_verificado_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
     ON CONFLICT (documento_id) DO UPDATE SET user_id = excluded.user_id, correo = excluded.correo, hash = excluded.hash, sha256 = excluded.sha256,
       intentos = 0, enviado_at = excluded.enviado_at, expira_at = excluded.expira_at, movil = excluded.movil, movil_verificado_at = excluded.movil_verificado_at`,
    docId, user.id, user.email, hashCodigo(docId, f.sha256, user.id, codigo), f.sha256, at, at + CODIGO_TTL_MS, movil?.numero ?? '', movil?.verificado_at ?? null,
  );
  // Un código que no ha salido no cuenta para el tope del enlace.
  const sinEnviar = (): void => {
    negocioRun('DELETE FROM documento_codigos WHERE documento_id = ?', docId);
    if (porEnlace) negocioRun('UPDATE documento_enlaces SET codigos = codigos - 1 WHERE documento_id = ? AND codigos > 0', docId);
  };
  let canal: Awaited<ReturnType<typeof entregarCodigo>>;
  try {
    // El SMS dice qué se firma (Legal). Sin tildes: lo parten en dos mensajes.
    canal = await entregarCodigo(d.workspace_id ?? '', movil, `Nubimio: codigo ${codigo} para firmar el documento ${d.referencia}. Vale 10 minutos. No lo compartas.`, () => correoCodigo(d, user, codigo));
  } catch (err) {
    sinEnviar();
    if (!(err instanceof SmsError)) throw err;
    if (err.status === 429) throw new DocumentoError(429, 'rate_limited', err.message);
    throw new DocumentoError(err.status, err.status === 503 ? 'mail_not_configured' : 'mail_failed', 'No se ha podido enviar el código. Inténtalo de nuevo en unos minutos.');
  }
  const porSms = canal === 'sms';
  // La prueba dice por dónde llegó de verdad.
  if (canal === 'reserva') negocioRun("UPDATE documento_codigos SET movil = '', movil_verificado_at = NULL WHERE documento_id = ?", docId);
  evento(docId, 'codigo_enviado', actor, `${porSms ? `Al móvil terminado en ${movil!.numero.slice(-3)}` : `Al correo ${user.email}`}${porEnlace ? ', con entrada por el enlace del aviso' : ''}`, at);
  return { correo: correoTapado(user.email), movil: porSms ? movilTapado(movil!.numero) : null, expiraEn: at + CODIGO_TTL_MS };
}

async function correoCodigo(d: DocumentoRow, user: UserRow, codigo: string): Promise<boolean> {
  const r = await sendBrandMail({
    to: user.email,
    kind: 'legal_code',
    sinFirma: true,
    workspaceId: d.workspace_id,
    // El código no va en el asunto: se vería en la pantalla bloqueada y queda en el registro de correo.
    subject: 'Tu código para firmar',
    heading: 'Código para firmar',
    label: 'Documentos',
    preheader: 'Es válido durante 10 minutos y solo se puede utilizar una vez.',
    paragraphs: [`Has solicitado firmar **${d.titulo}**, referencia ${d.referencia}. Escribe este código en la página de la firma:`],
    details: [{ label: 'Código', value: codigo }],
    footnote: 'Es válido durante 10 minutos y solo se puede utilizar una vez. Si no lo has solicitado tú, no lo compartas y avísanos respondiendo a este correo.',
  });
  return r.ok;
}

export async function firmarEnLinea(
  docId: string,
  user: UserRow,
  datos: Firmante & { codigo: string; sha256: string },
  actor: Actor,
  /** Cuándo se envió el aviso por cuyo enlace firma; sin él, con su sesión del Área. */
  enlaceAt?: number,
): Promise<DocumentoRow> {
  exigirFirmante(datos);
  const d = getDocumento(docId);
  if (d.estado !== 'pendiente') throw new DocumentoError(409, 'document_state', 'Este documento ya no está pendiente de firma.');
  const f = fichero(docId, 'original');
  // La huella que enseñó la página: se firma lo que se ha leído.
  if (datos.sha256 !== f.sha256) throw new DocumentoError(409, 'document_changed', 'El documento no es el que tenías abierto. Vuelve a cargar la página.');
  await leerFichero(docId, 'original');

  // El intento se gasta antes de comparar: varias peticiones a la vez no suman más de los que hay.
  const gastado = negocioRun(
    'UPDATE documento_codigos SET intentos = intentos + 1 WHERE documento_id = ? AND user_id = ? AND sha256 = ? AND expira_at > ? AND intentos < ?',
    docId, user.id, f.sha256, Date.now(), CODIGO_INTENTOS,
  );
  const fila = negocioGet<{ hash: string; enviado_at: number; correo: string; movil: string; movil_verificado_at: number | null }>('SELECT hash, enviado_at, correo, movil, movil_verificado_at FROM documento_codigos WHERE documento_id = ?', docId);
  if (gastado !== 1 || !fila) throw new DocumentoError(400, 'code_expired', 'El código ha caducado o se han agotado los intentos. Solicita otro.');
  const dado = Buffer.from(hashCodigo(docId, f.sha256, user.id, datos.codigo));
  if (!crypto.timingSafeEqual(dado, Buffer.from(fila.hash))) {
    evento(docId, 'codigo_erroneo', actor, enlaceAt ? 'Con entrada por el enlace del aviso' : '');
    if (enlaceAt) {
      negocioRun('UPDATE documento_enlaces SET errores = errores + 1 WHERE documento_id = ?', docId);
      const enlace = negocioGet<{ errores: number }>('SELECT errores FROM documento_enlaces WHERE documento_id = ?', docId);
      if (!enlace || enlace.errores >= ERRORES_POR_ENLACE) {
        anularEnlace(d, actor);
        throw enlaceNoValido();
      }
    }
    throw new DocumentoError(400, 'code_invalid', 'El código no es correcto.');
  }

  const at = Date.now();
  transaction(() => {
    pasarA(docId, ['pendiente'], 'firmado', at);
    negocioRun('UPDATE documentos SET firmado_at = ?, copia_pendiente = 1 WHERE id = ?', at, docId);
    negocioRun('DELETE FROM documento_codigos WHERE documento_id = ?', docId);
    insertarFirma({
      documento_id: docId,
      parte: 'cliente',
      metodo: 'codigo',
      nombre: datos.nombre,
      nif: datos.nif,
      cargo: datos.calidad,
      correo: fila.correo,
      ip: actor.ip,
      ua: actor.ua,
      declaracion: declaracionCliente(d.cliente),
      sha256: f.sha256,
      codigo_enviado_at: fila.enviado_at,
      codigo_validado_at: at,
      user_id: user.id,
      at,
      enlace_at: enlaceAt,
      movil: fila.movil,
      movil_verificado_at: fila.movil_verificado_at,
    });
    evento(docId, 'firmado_cliente', actor, `Firma electrónica simple con código${enlaceAt ? ' y entrada por el enlace del aviso' : ''}. Huella ${f.sha256}`, at);
  });
  await cerrarFirma(docId);
  return getDocumento(docId);
}

export function rechazarDocumento(docId: string, motivo: string, actor: Actor): DocumentoRow {
  const at = Date.now();
  transaction(() => {
    pasarA(docId, ['pendiente'], 'rechazado', at);
    negocioRun('DELETE FROM documento_codigos WHERE documento_id = ?', docId);
    evento(docId, 'rechazado', actor, motivo, at);
    // El aviso se guarda con el rechazo: el cliente no puede repetirlo, así que perderlo aquí es que no se entere nadie.
    const d = getDocumento(docId);
    void notifyAdmin({
      subject: `Documento rechazado: ${d.titulo}`,
      heading: 'El cliente ha rechazado un documento',
      paragraphs: [motivo ? `Motivo: ${motivo}` : 'No ha indicado el motivo.'],
      details: [{ label: 'Cuenta', value: d.cliente }, { label: 'Referencia', value: d.referencia }],
      workspaceId: d.workspace_id,
      type: 'portal_document_rejected',
      dedupeKey: `documento:${docId}:rechazado`,
    }).catch(() => undefined);
  });
  return getDocumento(docId);
}

// ---------------------------------------------------------------------------
// Firma con certificado o en papel: un PDF que se sube
// ---------------------------------------------------------------------------

/**
 * Guarda el PDF firmado fuera. Lo sube el cliente y queda por revisar, o lo
 * archiva una persona administradora con un papel que ya ha comprobado
 * (`revisado`), y queda firmado.
 */
export async function subirFirmado(
  docId: string,
  datos: Firmante & { metodo: 'certificado' | 'papel'; pdf: Buffer; correo?: string; userId?: string | null },
  o: { revisado: boolean },
  actor: Actor,
): Promise<DocumentoRow> {
  exigirFirmante(datos);
  exigirPdf(datos.pdf);
  if (datos.metodo === 'certificado' && !llevaFirmaDigital(datos.pdf)) {
    throw new DocumentoError(400, 'signature_not_found', 'Este PDF no incluye ninguna firma con certificado. Fírmalo con AutoFirma y sube el PDF firmado.');
  }
  const d = getDocumento(docId);
  const desde: EstadoDocumento[] = o.revisado ? ['borrador', 'pendiente'] : ['pendiente'];
  if (!desde.includes(d.estado) || !d.workspace_id || !tipoDocumento(d.tipo)?.seFirma) throw new DocumentoError(409, 'document_state', 'Este documento no está pendiente de firma.');
  const at = Date.now();
  // Se reserva el estado antes de escribir: dos subidas a la vez no se pisan el fichero.
  transaction(() => {
    pasarA(docId, desde, 'por_revisar', at);
    negocioRun('DELETE FROM documento_codigos WHERE documento_id = ?', docId);
  });
  try {
    const f = await guardarFichero(docId, 'firmado', datos.pdf);
    transaction(() => {
      apuntarFichero(docId, 'firmado', f, at);
      negocioRun('UPDATE documentos SET visible = 1 WHERE id = ?', docId);
      insertarFirma({
        documento_id: docId,
        parte: 'cliente',
        metodo: datos.metodo,
        nombre: datos.nombre,
        nif: datos.nif,
        cargo: datos.calidad,
        correo: datos.correo ?? '',
        ip: o.revisado ? '' : actor.ip,
        ua: o.revisado ? '' : actor.ua,
        declaracion: o.revisado ? `Documento firmado por el cliente y archivado por ${actor.nombre}.` : declaracionSubida(d.cliente, datos.metodo),
        sha256: f.sha256,
        codigo_enviado_at: null,
        codigo_validado_at: null,
        user_id: datos.userId ?? null,
        at,
      });
      evento(docId, 'firmado_subido', actor, `${datos.metodo === 'papel' ? 'En papel' : 'Con certificado'}. Huella ${f.sha256}`, at);
      if (!o.revisado) avisarPorRevisar(d);
    });
  } catch (err) {
    archivo.borrar(nombreEnDisco(docId, 'firmado'));
    negocioRun("UPDATE documentos SET estado = ? WHERE id = ? AND estado = 'por_revisar'", d.estado, docId);
    throw err;
  }
  if (o.revisado) return revisarFirmado(docId, { valido: true, copia: false }, actor);
  return getDocumento(docId);
}

function avisarPorRevisar(d: DocumentoRow): void {
  void notifyAdmin({
    subject: `Documento firmado por revisar: ${d.titulo}`,
    heading: 'Hay un documento firmado por revisar',
    paragraphs: ['El cliente ha subido el documento firmado. Comprueba que es el mismo y, si tiene certificado, valídalo en VALIDe (valide.redsara.es).'],
    details: [{ label: 'Cuenta', value: d.cliente }, { label: 'Referencia', value: d.referencia }],
    workspaceId: d.workspace_id,
    type: 'portal_document_review',
    dedupeKey: `documento:${d.id}:revisar`,
  }).catch(() => undefined);
}

/**
 * Da por buena la firma subida o la descarta. Descartarla anula el documento, con
 * su firma y su fichero guardados: para volver a firmar se prepara otro.
 */
export async function revisarFirmado(docId: string, o: { valido: boolean; motivo?: string; copia?: boolean }, actor: Actor): Promise<DocumentoRow> {
  const at = Date.now();
  if (!o.valido) {
    transaction(() => {
      pasarA(docId, ['por_revisar'], 'anulado', at);
      evento(docId, 'firma_descartada', actor, o.motivo ?? '', at);
    });
    return getDocumento(docId);
  }
  transaction(() => {
    pasarA(docId, ['por_revisar'], 'firmado', at);
    const firmada = negocioGet<{ at: number }>("SELECT at FROM documento_firmas WHERE documento_id = ? AND parte = 'cliente'", docId)?.at ?? at;
    negocioRun('UPDATE documentos SET firmado_at = ?, copia_pendiente = ? WHERE id = ?', firmada, o.copia === false ? 0 : 1, docId);
    evento(docId, 'firma_revisada', actor, '', at);
  });
  await cerrarFirma(docId);
  return getDocumento(docId);
}

// ---------------------------------------------------------------------------
// Contrato aceptado en línea
// ---------------------------------------------------------------------------

export interface ContratoAceptado {
  workspace: WorkspaceRow;
  aceptacion: AceptacionLegalRow;
  presupuesto: string;
  nif: string;
  correo: string;
  autorizacion: { id: string; at: number };
  huellaPlantilla: string;
  /** Se repite dentro de la transacción que firma: lanza si algo ha cambiado. */
  comprobar: () => void;
}

/**
 * El contrato de protección de datos que el cliente aceptó con la casilla del
 * presupuesto, en PDF, con los datos de las dos partes y la firma del titular
 * añadida con su autorización. Nace firmado: la aceptación ya obliga al cliente
 * (Legal, 22-12-2026) y no se le pide otra firma. Solo lo llama
 * `firmaautomatica.ts`; ninguna ruta llega aquí.
 */
export async function guardarContratoAceptado(c: ContratoAceptado): Promise<DocumentoRow> {
  const { workspace: ws, aceptacion: a } = c;
  const plantilla = plantillaDe('encargo')!;
  const tipo = tipoDocumento('encargo')!;
  const { version, publicado } = await versionVigente(plantilla);
  const campos = { subencargados: subencargadosPublicados().join('\n') };
  if (version !== a.version || !campos.subencargados || !mismosSubencargados(campos.subencargados, publicado)) {
    throw new DocumentoError(409, 'version_outdated', 'La versión o los subencargados publicados no son los que aceptó el cliente.');
  }
  const sociedad = esSociedad(c.nif);
  const firmante: Firmante = { nombre: a.nombre, nif: c.nif, calidad: sociedad ? 'Representante' : 'Titular, en su propio nombre' };
  const nosotros = parteNubimio();
  const sistema = { nombre: 'Firma automática', userId: null, ip: '', ua: '' };
  const d = await crear({ workspace: ws, tipo: tipo.id, titulo: tipo.titulo, version, notas: '' }, 'plantilla', sistema, (referencia, at) =>
    pdfDePlantilla(
      {
        tipo,
        plantilla,
        version,
        valores: valoresDe(plantilla, ws, firmante, campos),
        partes: [parteCliente(ws, firmante, true), nosotros.parte],
        firmante,
        nosotros: nosotros.firmante,
        aceptado: `Aceptado en línea por ${a.nombre} el ${fechaPrueba(a.at)}`,
      },
      referencia,
      at,
    ),
  );
  try {
    const firmado = await estamparTitular(await leerFichero(d.id, 'original'));
    if (!firmado) throw new DocumentoError(409, 'signature_missing', 'No hay ninguna firma del titular guardada.');
    const antes = fichero(d.id, 'original').sha256;
    const f = await guardarFichero(d.id, 'original', firmado);
    const at = Date.now();
    transaction(() => {
      c.comprobar();
      pasarA(d.id, ['borrador'], 'firmado', at);
      negocioRun("UPDATE documento_ficheros SET sha256 = ?, bytes = ? WHERE documento_id = ? AND clase = 'original'", f.sha256, f.bytes, d.id);
      negocioRun('UPDATE documentos SET visible = 1, firmado_at = ?, copia_pendiente = 1 WHERE id = ?', at, d.id);
      insertarFirma({
        documento_id: d.id,
        parte: 'cliente',
        metodo: 'aceptacion',
        nombre: a.nombre,
        nif: c.nif,
        cargo: sociedad ? `En nombre de ${ws.name}` : firmante.calidad,
        correo: c.correo,
        ip: a.ip,
        ua: a.ua,
        declaracion: declaracionAceptacion(ws.name, sociedad, c),
        sha256: a.huella,
        codigo_enviado_at: null,
        codigo_validado_at: null,
        user_id: a.user_id,
        at: a.at,
        prueba_id: a.id,
      });
      insertarFirma({
        documento_id: d.id,
        parte: 'nubimio',
        metodo: 'autorizacion',
        nombre: nosotros.firmante.nombre,
        nif: nosotros.firmante.nif,
        cargo: nosotros.firmante.calidad,
        correo: '',
        ip: '',
        ua: '',
        declaracion: `Firma por ${brandName()}: ${nosotros.firmante.nombre}, ${nosotros.firmante.calidad.toLowerCase()}. La firma se ha añadido automáticamente el ${fechaPrueba(at)}, con la autorización que dio el ${fechaPrueba(c.autorizacion.at)} (referencia ${c.autorizacion.id}) para esta plantilla. El documento incluye una imagen de su firma manuscrita. La validez de la firma se basa en los hechos recogidos en este justificante.`,
        sha256: f.sha256,
        codigo_enviado_at: null,
        codigo_validado_at: null,
        user_id: null,
        at,
        prueba_id: c.autorizacion.id,
      });
      evento(d.id, 'aceptado_cliente', { nombre: c.correo, ip: a.ip }, `Al aceptar el presupuesto ${c.presupuesto}. Huella del texto ${a.huella}`, a.at);
      evento(d.id, 'firma_estampada', sistema, `Huella del borrador ${antes}`, at);
      evento(d.id, 'firmado_nubimio', sistema, `Huella ${f.sha256}. Autorización ${c.autorizacion.id}. Plantilla ${c.huellaPlantilla}`, at);
    });
  } catch (err) {
    borrarBorrador(d.id);
    throw err;
  }
  await cerrarFirma(d.id);
  return getDocumento(d.id);
}

/** Texto de Legal del 22-12-2026. Nunca dice que el cliente firmara. */
const declaracionAceptacion = (cliente: string, sociedad: boolean, { aceptacion: a, presupuesto, nif }: ContratoAceptado): string =>
  `Aceptación por el cliente: ${a.nombre}, ${sociedad ? `en nombre de ${cliente}, ` : ''}con NIF ${nif}, aceptó este contrato en línea el ${fechaPrueba(a.at)}, al aceptar el presupuesto ${presupuesto}. Para ello marcó la casilla «${a.casilla}», con el contrato disponible para su lectura. Se conservan la dirección IP ${a.ip}, el navegador y la huella del texto aceptado: ${a.huella}. Este documento reproduce ese texto con los datos de las partes. No incluye una firma del cliente con código ni una firma manuscrita.`;

/** El número del presupuesto con el que aceptó el contrato. */
const presupuestoDe = (f: FirmaRow): string =>
  negocioGet<{ number: string }>('SELECT q.number FROM quotes q JOIN aceptaciones_legales a ON a.quote_id = q.id WHERE a.id = ?', f.prueba_id)?.number ?? '';

/** El contrato lo aceptó el cliente en línea, sin firmar el PDF. */
const aceptadoEnLinea = (firmas: readonly FirmaRow[]): FirmaRow | undefined => firmas.find((f) => f.metodo === 'aceptacion');

// ---------------------------------------------------------------------------
// Justificante y copia al cliente
// ---------------------------------------------------------------------------

const NOMBRE_METODO: Record<FirmaRow['metodo'], string> = {
  codigo: 'Firma electrónica simple: sesión iniciada en el Área de clientes y código de un solo uso enviado a su correo',
  sesion: 'Firma electrónica simple: sesión iniciada en el panel de administración',
  certificado: 'PDF firmado con certificado electrónico, subido por el cliente y revisado por una persona',
  papel: 'Firma en papel. Se conserva el documento escaneado',
  autorizacion: 'Firma electrónica simple: añadida automáticamente con la autorización del titular',
  aceptacion: 'Aceptación en línea al aceptar el presupuesto',
};

const FORMA_POR_ENLACE = 'Firma electrónica simple: enlace personal del aviso enviado a su correo y código de un solo uso enviado a ese mismo correo';

const FORMA_POR_SMS = 'Firma electrónica simple: sesión iniciada en el Área de clientes y código de un solo uso enviado por SMS a su móvil verificado';
const FORMA_POR_ENLACE_Y_SMS = 'Firma electrónica simple: enlace personal del aviso enviado a su correo y código de un solo uso enviado por SMS a su móvil verificado';

/** Cómo se firmó, con el texto de Legal para cada caso. */
const formaDe = (f: Pick<FirmaRow, 'metodo' | 'enlace_at' | 'movil'>): string =>
  f.enlace_at ? (f.movil ? FORMA_POR_ENLACE_Y_SMS : FORMA_POR_ENLACE) : f.metodo === 'codigo' && f.movil ? FORMA_POR_SMS : NOMBRE_METODO[f.metodo];

const HECHOS: Record<string, string> = {
  creado: 'Documento creado',
  subencargados_distintos: 'Subencargados distintos de los publicados',
  subencargados_motivo: 'Motivo de los subencargados distintos',
  firma_estampada: 'Firma manuscrita del titular añadida al documento',
  firmado_nubimio: 'Firmado por Nubimio',
  mensaje_cliente: 'Mensaje para el cliente en el aviso',
  acceso_creado: 'Acceso al Área de clientes creado',
  avisado: 'Aviso enviado al cliente',
  codigo_enviado: 'Código de firma enviado',
  codigo_erroneo: 'Código incorrecto',
  enlace_anulado: 'Enlace del aviso anulado',
  firmado_cliente: 'Firmado por el cliente',
  aceptado_cliente: 'Aceptado en línea por el cliente',
  firmado_subido: 'Documento firmado recibido',
  firma_revisada: 'Firma revisada',
  firma_descartada: 'Firma descartada',
  copia_enviada: 'Copia enviada al cliente',
  descargado: 'Descargado',
  anulado: 'Anulado',
  rechazado: 'Rechazado por el cliente',
  archivado: 'Archivado',
  datos_internos: 'Datos del documento cambiados',
  reclamacion_abierta: 'Reclamación abierta: no se borra',
  reclamacion_cerrada: 'Reclamación cerrada',
  fin_uso: 'Autorización retirada o sin uso',
  justificante: 'Justificante emitido',
};
/** Hechos que no salen en el justificante: están en el historial, y el cliente puede pedirlo. */
const FUERA_DEL_JUSTIFICANTE = new Set(['descargado', 'subencargados_distintos', 'subencargados_motivo', 'enlace_anulado']);
export const nombreHecho = (tipo: string): string => HECHOS[tipo] ?? tipo;

/**
 * Desde dónde se firmó, para el justificante: solo la firma del cliente. La IP de
 * quien firma por Nubimio es un dato personal suyo que el cliente no necesita
 * (Legal, 22-12-2026); sigue en el registro de la firma.
 */
export function conexionDe(f: Pick<FirmaRow, 'parte' | 'ip' | 'ua'>): string[] {
  if (f.parte !== 'cliente') return [];
  return [f.ip && `- **Dirección IP:** ${f.ip}`, f.ua && `- **Navegador:** ${f.ua}`].filter((l): l is string => !!l);
}

async function crearJustificante(d: DocumentoRow): Promise<void> {
  if (ficherosDe(d.id).some((f) => f.clase === 'justificante')) return;
  const ficheros = ficherosDe(d.id);
  const firmas = firmasDe(d.id);
  const bloqueFirma = (f: FirmaRow): string =>
    [
      `## ${f.metodo === 'aceptacion' ? 'Aceptación del cliente' : f.parte === 'cliente' ? 'Firma del cliente' : `Firma de ${brandName()}`}`,
      '',
      [
        `- **${f.metodo === 'aceptacion' ? 'Aceptado por' : 'Firma'}:** ${f.nombre}, NIF ${f.nif}`,
        `- **En calidad de:** ${f.cargo}`,
        `- **Forma:** ${formaDe(f)}`,
        // De lo firmado fuera sabemos cuándo llegó; la fecha de la firma la lleva el documento.
        `- **${f.metodo === 'papel' || f.metodo === 'certificado' ? 'Recibida el' : 'Fecha'}:** ${fechaPrueba(f.at)}`,
        f.correo && f.parte === 'cliente' && `- **Correo:** ${f.correo}`,
        f.movil && f.movil_verificado_at && `- **Móvil:** +${f.movil} (verificado el ${fechaPrueba(f.movil_verificado_at)})`,
        f.enlace_at && `- **Enlace del aviso:** enviado a ${f.correo} el ${fechaPrueba(f.enlace_at)}`,
        f.codigo_enviado_at && f.codigo_validado_at && `- **Código:** enviado el ${fechaPrueba(f.codigo_enviado_at)} y validado el ${fechaPrueba(f.codigo_validado_at)}`,
        ...conexionDe(f),
        f.declaracion && `- **Declaración:** ${f.declaracion}`,
      ]
        .filter(Boolean)
        .join('\n'),
    ].join('\n');
  const at = Date.now();
  const pdf = await renderDocumentoPdf({
    referencia: d.referencia,
    autor: brandName(),
    titulo: 'Justificante de firma',
    subtitulo: d.titulo,
    datos: [d.version && `Versión ${d.version}`, fechaCorreo(at)],
    entrada: `Este justificante acompaña al documento **${d.titulo}** de **${d.cliente}** y recoge cómo y cuándo lo han ${aceptadoEnLinea(firmas) ? 'aceptado' : 'firmado'} las partes.`,
    cuerpo: [
      '## Documento',
      ficheros
        .map((f) => `- **${f.clase === 'original' ? 'Huella SHA-256 del documento' : 'Huella SHA-256 del documento firmado'}:** ${f.sha256}`)
        .join('\n'),
      'La huella identifica el fichero: si el PDF cambia en un solo carácter, la huella es otra. Se puede comprobar con cualquier programa que calcule SHA-256.',
      ...[...firmas].sort((a) => (a.parte === 'cliente' ? -1 : 1)).map(bloqueFirma),
      '## Hechos de la firma',
      'Este apartado recoge los hechos de la firma. Si necesita el historial completo del documento, puede solicitarlo a hola@nubimio.com.',
      eventosDe(d.id)
        .filter((e) => !FUERA_DEL_JUSTIFICANTE.has(e.tipo))
        // Una aceptación en línea es anterior a su documento.
        .sort((a, b) => a.at - b.at)
        .map((e) => `- ${fechaPrueba(e.at)}: ${nombreHecho(e.tipo)}`)
        .join('\n'),
      `${brandName()} conserva este registro y los documentos mientras dure el contrato y cinco años después.`,
    ].join('\n\n'),
    pie: pieDocumento(d.referencia),
    creado: at,
  });
  const f = await guardarFichero(d.id, 'justificante', pdf);
  transaction(() => {
    apuntarFichero(d.id, 'justificante', f, at);
    evento(d.id, 'justificante', { nombre: 'Skyway', ip: '' }, `Huella ${f.sha256}`, at);
  });
}

/** Justificante y copia al cliente. Si algo falla, `documentosTick` lo repite: la firma ya está guardada. */
async function cerrarFirma(docId: string): Promise<void> {
  try {
    await crearJustificante(getDocumento(docId));
    await enviarCopia(docId);
  } catch {
    /* lo repite la tarea periódica */
  }
}

/** El PDF firmado y su justificante, al correo de quien firmó (LSSI art. 28: en 24 horas). */
async function enviarCopia(docId: string): Promise<void> {
  const d = getDocumento(docId);
  if (!d.copia_pendiente) return;
  const firma = firmasDe(docId).find((f) => f.parte === 'cliente');
  const para = firma?.correo || (d.workspace_id && ownerDe(d.workspace_id)?.email) || '';
  if (!para || !canSendMail()) return;
  const clase: ClaseFichero = ficherosDe(docId).some((f) => f.clase === 'firmado') ? 'firmado' : 'original';
  const [pdf, justificante] = await Promise.all([leerFichero(docId, clase), leerFichero(docId, 'justificante')]);
  const url = urlDocumentoCliente(docId);
  const enLinea = aceptadoEnLinea(firmasDe(docId));
  const r = await sendBrandMail({
    to: para,
    kind: 'legal_copy',
    workspaceId: d.workspace_id,
    idempotencyKey: `documento:${docId}:copia`,
    subject: enLinea ? `Tu contrato con ${brandName()}` : `Documento firmado: ${d.titulo}`,
    heading: enLinea ? `Tu contrato con ${brandName()}` : 'Documento firmado',
    label: 'Documentos',
    preheader: `Te enviamos tu copia de «${d.titulo}».`,
    paragraphs: [
      saludoCorreo(firma?.nombre),
      enLinea
        ? `Te enviamos una copia del contrato que has aceptado con el presupuesto ${presupuestoDe(enLinea)}. No tienes que firmar nada más.`
        : `Te enviamos tu copia de **${d.titulo}**, firmado por las dos partes, y el justificante de la firma. También los tienes en tu Área de clientes.`,
    ],
    details: [
      { label: 'Documento', value: d.titulo },
      { label: 'Referencia', value: d.referencia },
      { label: enLinea ? 'Aceptado el' : 'Firmado el', value: fechaCorreo(enLinea?.at ?? d.firmado_at ?? Date.now()) },
    ],
    action: url ? { label: 'Ver el documento', url } : undefined,
    attachments: [
      { filename: nombreFichero(d, clase), content: pdf, contentType: 'application/pdf' },
      { filename: nombreFichero(d, 'justificante'), content: justificante, contentType: 'application/pdf' },
    ],
  });
  if (!r.ok) return;
  negocioRun('UPDATE documentos SET copia_pendiente = 0 WHERE id = ?', docId);
  evento(docId, 'copia_enviada', { nombre: 'Skyway', ip: '' }, `Al correo ${para}`);
}

export const nombreFichero = (d: DocumentoRow, clase: ClaseFichero): string =>
  `${d.referencia}-${sinAcentos(d.titulo).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60)}${clase === 'original' ? '' : `-${clase}`}.pdf`;

const SIN_COPIA_AVISO_MS = 12 * 3_600_000;
let enMarcha = false;

/** Tarea del planificador: justificantes y copias que no salieron a la primera. Nunca lanza ni se solapa. */
export async function documentosTick(ahora = Date.now()): Promise<void> {
  if (enMarcha) return;
  enMarcha = true;
  try {
    for (const d of negocioAll<DocumentoRow>("SELECT * FROM documentos WHERE estado = 'firmado' AND copia_pendiente = 1 ORDER BY firmado_at LIMIT 20")) {
      await cerrarFirma(d.id);
      if (getDocumento(d.id).copia_pendiente && ahora - (d.firmado_at ?? ahora) > SIN_COPIA_AVISO_MS && !yaAvisado(`documento:${d.id}:copia`)) {
        await notifyAdmin({
          subject: `Sin enviar: copia firmada de ${d.referencia}`,
          heading: 'Falta enviar una copia firmada',
          paragraphs: ['El cliente tiene que recibir su copia en las 24 horas siguientes a la firma y el correo no ha salido. Descárgala y envíasela.'],
          details: [{ label: 'Cuenta', value: d.cliente }, { label: 'Referencia', value: d.referencia }],
          workspaceId: d.workspace_id,
          type: 'portal_document_copy_failed',
          dedupeKey: `documento:${d.id}:copia`,
        });
      }
    }
    for (const d of negocioAll<DocumentoRow>("SELECT * FROM documentos WHERE estado = 'archivado' AND vence <= ? AND vence_avisado IS NOT vence LIMIT 20", limiteVence(ahora))) {
      await notifyAdmin({
        subject: `Vencimiento próximo: ${d.titulo}`,
        soloSkyway: true,
        heading: 'Un documento de la empresa vence pronto',
        paragraphs: ['Revisa si hay que renovarlo. Después, guarda el documento nuevo o cambia su fecha en el panel de Nubimio, en Documentos → Empresa.'],
        details: [{ label: 'Documento', value: d.titulo }, ...(d.tercero ? [{ label: 'Proveedor', value: d.tercero }] : []), { label: 'Vencimiento', value: d.vence!.split('-').reverse().join('-') }],
        workspaceId: null,
        type: 'internal_document_expiring',
        dedupeKey: `documento:${d.id}:vence:${d.vence}`,
      });
      negocioRun('UPDATE documentos SET vence_avisado = vence WHERE id = ?', d.id);
    }
  } catch {
    /* se repite en la siguiente pasada */
  } finally {
    enMarcha = false;
  }
}

// ---------------------------------------------------------------------------
// Plazo de conservación
// ---------------------------------------------------------------------------

const lista = (valores: readonly string[]): string => valores.map(() => '?').join(', ');

function borrarDocumentos(ids: readonly { id: string }[]): number {
  for (const { id } of ids) {
    borrarFicheros(id);
    negocioRun('DELETE FROM documentos WHERE id = ?', id);
  }
  return ids.length;
}

/**
 * Borra, con sus ficheros, los documentos cuyo contrato terminó antes de `corte`
 * (cinco años; `plazos.ts`). Sin fin anotado y sin cuenta, cuentan desde su
 * último cambio. Si el cliente vuelve, `reanudarContratos` (`legal.ts`) quita
 * antes el fin anterior; lo firmado después de `corte` se queda en todo caso.
 * Una autorización (`plazoDesdeUso`) cuenta desde que se retira o deja de
 * usarse (`fin_uso_at`), aunque el contrato terminara antes: mientras la cuenta
 * exista y nadie lo anote, se queda.
 * Las facturas y justificantes de pago archivados cuentan desde que se
 * guardaron, con su propio plazo (`cortePagos`, seis años).
 * Los de una cuenta viva, los propios de Nubimio y los que tienen una
 * reclamación abierta no se tocan.
 */
export function purgarDocumentos(corte: number, cortePagos: number): number {
  const pagos = tiposDePrueba('pago');
  const esPago = `(estado = 'archivado' AND tipo IN (${lista(pagos)}))`;
  // Con el fin de uso anotado manda esa fecha; sin él, solo espera si la cuenta sigue existiendo.
  const porUso = `(tipo IN (${lista(TIPOS_CON_USO)}) AND estado IN ('firmado', 'archivado') AND (fin_uso_at IS NOT NULL OR workspace_id IN (SELECT id FROM workspaces)))`;
  return borrarDocumentos(
    negocioAll<{ id: string }>(
      `SELECT id FROM documentos
        WHERE workspace_id IS NOT NULL AND conservar = 0 AND NOT ${esPago} AND NOT ${porUso}
          AND ((COALESCE(firmado_at, created_at) < ? AND workspace_id IN (SELECT workspace_id FROM contratos_fin WHERE fin_at < ?))
            OR (updated_at < ? AND workspace_id NOT IN (SELECT id FROM workspaces) AND workspace_id NOT IN (SELECT workspace_id FROM contratos_fin)))
       UNION ALL
       SELECT id FROM documentos WHERE workspace_id IS NOT NULL AND conservar = 0 AND ${porUso} AND fin_uso_at < ?
       UNION ALL
       SELECT id FROM documentos
        WHERE workspace_id IS NOT NULL AND conservar = 0 AND ${esPago} AND created_at < ?
          AND (workspace_id IN (SELECT workspace_id FROM contratos_fin) OR workspace_id NOT IN (SELECT id FROM workspaces))`,
      ...pagos,
      ...TIPOS_CON_USO,
      corte,
      corte,
      corte,
      ...TIPOS_CON_USO,
      corte,
      ...pagos,
      cortePagos,
    ),
  );
}

/** Lo firmó el cliente, o las dos partes. */
const FIRMADO = "(d.estado = 'firmado' OR EXISTS (SELECT 1 FROM documento_firmas f WHERE f.documento_id = d.id AND f.parte = 'cliente'))";

/** Los archivados que no prueban nada y se borrarían al suprimir: el panel lo avisa antes. */
export function archivadosSinPrueba(workspaceId: string): number {
  const prueba = [...tiposDePrueba('contrato'), ...tiposDePrueba('pago')];
  return negocioGet<{ n: number }>(
    `SELECT COUNT(*) AS n FROM documentos d WHERE workspace_id = ? AND conservar = 0 AND estado = 'archivado' AND tipo NOT IN (${lista(prueba)}) AND NOT ${FIRMADO}`,
    workspaceId,
    ...prueba,
  )!.n;
}

/**
 * Al suprimir los datos de un cliente (`supresion.ts`) solo se queda, hasta su
 * plazo y sin notas ni acceso (Legal, 22-12-2026): lo que firmó él, los
 * archivados que prueban un contrato, un encargo o un pago (`prueba` en
 * `TIPOS_DOCUMENTO`) y lo que tiene una reclamación abierta, esté como esté. Lo
 * demás (borradores, sin firmar, rechazados, anulados y otros archivados) se
 * borra con sus ficheros.
 */
export function suprimirDocumentos(workspaceId: string): number {
  const prueba = [...tiposDePrueba('contrato'), ...tiposDePrueba('pago')];
  const n = borrarDocumentos(
    negocioAll<{ id: string }>(
      `SELECT id FROM documentos d
        WHERE workspace_id = ? AND conservar = 0 AND NOT ${FIRMADO}
          AND NOT (estado = 'archivado' AND tipo IN (${lista(prueba)}))`,
      workspaceId,
      ...prueba,
    ),
  );
  negocioRun('DELETE FROM documento_codigos WHERE documento_id IN (SELECT id FROM documentos WHERE workspace_id = ?)', workspaceId);
  negocioRun('DELETE FROM documento_enlaces WHERE documento_id IN (SELECT id FROM documentos WHERE workspace_id = ?)', workspaceId);
  negocioRun("UPDATE documentos SET notas = '', envio_motivo = '', envio_mensaje = '', visible = 0 WHERE workspace_id = ?", workspaceId);
  // Sin web que enseñar, sus autorizaciones dejan de usarse hoy.
  negocioRun(`UPDATE documentos SET fin_uso_at = COALESCE(fin_uso_at, ?) WHERE workspace_id = ? AND tipo IN (${lista(TIPOS_CON_USO)})`, Date.now(), workspaceId, ...TIPOS_CON_USO);
  return n;
}

/** Qué documentos se quedan tras la supresión, para decirlo en el certificado. */
export function documentosConservados(workspaceId: string): { contratos: boolean; pagos: boolean; reclamaciones: boolean } {
  const pagos = tiposDePrueba('pago');
  const r = negocioGet<{ contratos: number | null; pagos: number | null; reclamaciones: number | null }>(
    `SELECT MAX(conservar = 0 AND NOT pago) AS contratos, MAX(conservar = 0 AND pago) AS pagos, MAX(conservar = 1) AS reclamaciones
       FROM (SELECT conservar, (estado = 'archivado' AND tipo IN (${lista(pagos)})) AS pago FROM documentos WHERE workspace_id = ?)`,
    ...pagos,
    workspaceId,
  );
  return { contratos: !!r?.contratos, pagos: !!r?.pagos, reclamaciones: !!r?.reclamaciones };
}
