/**
 * Correos preparados: un correo suelto a una persona, con la plantilla de marca
 * y un PDF como mucho, que se revisa en el panel antes de enviarlo.
 *
 * - Preparar no envía nada. Enviar exige la huella del borrador (SHA-256 de
 *   remitente, destinatario, contenido y PDF): sale exactamente lo revisado.
 * - Un solo uso. El estado cambia en la base antes de llamar a Mailway, y ni un
 *   fallo ni un resultado dudoso permiten repetir: se prepara otro.
 * - El remitente es siempre el buzón conectado en Ajustes → «Correo a clientes»;
 *   sin respaldo por SMTP, que cambiaría el remitente.
 * - El texto y el PDF van cifrados (`correos.key`) y se borran a los 30 días.
 */
import crypto from 'crypto';
import { MAX_PDF_BYTES, archivoCifrado, errorPdf, sha256 } from './archivocifrado';
import { BrandMail, EMAIL_RE, MensajeDeMarca, montarBrandMail, sendBrandMail } from './brandmail';
import { getMailTransport, getMailwaySender } from './correo';
import { negocioAll, negocioGet, negocioRun, transaction } from './db';

/** Son correos a personas, uno a uno: más en un día no es este uso. */
export const MAX_ENVIOS_DIA = 5;
export const DIAS_CONTENIDO = 30;
const DIA_MS = 86_400_000;
/** Con las imágenes de la marca, el mensaje no puede pasar de los 10 MB de Mailway. */
export const MAX_PDF_CORREO_BYTES = Math.min(MAX_PDF_BYTES, 7 * 1024 * 1024);

export type EstadoCorreoPreparado = 'borrador' | 'enviando' | 'enviado' | 'fallido' | 'descartado';

interface Fila {
  id: string;
  estado: EstadoCorreoPreparado;
  destinatario: string;
  huella: string;
  contenido_sha256: string;
  pdf_nombre: string;
  pdf_sha256: string | null;
  pdf_bytes: number | null;
  creado_por: string;
  created_at: number;
  enviado_por: string | null;
  enviado_at: number | null;
  error: string | null;
  message_id: string | null;
  vaciado_at: number | null;
}

export interface ContenidoCorreo {
  asunto: string;
  etiqueta: string;
  resumen: string;
  titulo: string;
  parrafos: string[];
  /** Sin la despedida de la plantilla: el texto ya trae la suya. */
  sinFirma: boolean;
  /** Pie sin la actividad ni la dirección de la empresa. */
  pieBreve: boolean;
}

export class CorreoPreparadoError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const archivo = archivoCifrado({
  carpeta: 'correos',
  clave: 'correos.key',
  hayFicheros: () => !!negocioGet('SELECT 1 FROM correos_preparados WHERE vaciado_at IS NULL LIMIT 1'),
  errorClave: (motivo) =>
    new CorreoPreparadoError(
      500,
      'mail_key_missing',
      motivo === 'falta'
        ? 'Falta la clave de los correos preparados (correos.key). Recupérala de una copia de seguridad.'
        : 'No se ha podido crear la clave de los correos preparados.',
    ),
});
const fichero = (id: string, parte: 'contenido' | 'pdf'): string => `${id}-${parte}`;
const contexto = (id: string, parte: 'contenido' | 'pdf'): string => `correo:${id}:${parte}`;

/** El buzón conectado. Sin él no se prepara ni se envía nada: el remitente forma parte de lo aprobado. */
function remitente(): string {
  const m = getMailwaySender();
  if (getMailTransport() !== 'mailway' || !m.connected || !m.senderEmail) {
    throw new CorreoPreparadoError(409, 'mailway_not_connected', 'Conecta antes un buzón de Mailway en Ajustes → «Correo a clientes».');
  }
  return m.senderEmail;
}

const huellaDe = (d: { de: string; para: string; contenido: string; pdfNombre: string; pdf: string | null }): string =>
  sha256(JSON.stringify([d.de, d.para, d.contenido, d.pdfNombre, d.pdf]));

const fila = (id: string): Fila => {
  const f = negocioGet<Fila>('SELECT * FROM correos_preparados WHERE id = ?', id);
  if (!f) throw new CorreoPreparadoError(404, 'not_found', 'Ese correo no existe.');
  return f;
};

function vista(f: Fila) {
  return {
    id: f.id,
    estado: f.estado,
    para: f.destinatario,
    huella: f.huella,
    adjunto: f.pdf_sha256 ? { nombre: f.pdf_nombre, bytes: f.pdf_bytes ?? 0, sha256: f.pdf_sha256 } : null,
    creadoAt: f.created_at,
    enviadoAt: f.enviado_at,
    error: f.error,
    messageId: f.message_id,
    disponible: f.vaciado_at === null,
  };
}
export type CorreoPreparadoVista = ReturnType<typeof vista>;

export function listarCorreosPreparados(): CorreoPreparadoVista[] {
  return negocioAll<Fila>('SELECT * FROM correos_preparados ORDER BY created_at DESC LIMIT 20').map(vista);
}

export async function prepararCorreo(
  d: { para: string; contenido: ContenidoCorreo; pdf: { nombre: string; datos: Buffer } | null },
  autor: string,
  ahora = Date.now(),
): Promise<CorreoPreparadoVista> {
  const para = d.para.trim().toLowerCase();
  if (!EMAIL_RE.test(para)) throw new CorreoPreparadoError(400, 'validation', 'La dirección de destino no es válida.');
  if (d.pdf) {
    const error = errorPdf(d.pdf.datos) ?? (d.pdf.datos.length > MAX_PDF_CORREO_BYTES ? `El PDF no puede superar los ${MAX_PDF_CORREO_BYTES / 1024 / 1024} MB.` : null);
    if (error) throw new CorreoPreparadoError(400, 'invalid_pdf', error);
  }
  const contenido = JSON.stringify(d.contenido);
  const pdfNombre = d.pdf?.nombre ?? '';
  const pdfSha = d.pdf ? sha256(d.pdf.datos) : null;
  const huella = huellaDe({ de: remitente(), para, contenido, pdfNombre, pdf: pdfSha });
  // El mismo correo ya enviado (o que pudo salir) no se prepara otra vez.
  if (negocioGet("SELECT 1 FROM correos_preparados WHERE huella = ? AND estado IN ('borrador', 'enviando', 'enviado')", huella)) {
    throw new CorreoPreparadoError(409, 'duplicate', 'Ese mismo correo ya está preparado o enviado.');
  }
  const id = `cp_${crypto.randomBytes(8).toString('hex')}`;
  await archivo.guardar(fichero(id, 'contenido'), contexto(id, 'contenido'), Buffer.from(contenido));
  if (d.pdf) await archivo.guardar(fichero(id, 'pdf'), contexto(id, 'pdf'), d.pdf.datos);
  negocioRun(
    `INSERT INTO correos_preparados (id, estado, destinatario, huella, contenido_sha256, pdf_nombre, pdf_sha256, pdf_bytes, creado_por, created_at)
     VALUES (?, 'borrador', ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, para, huella, sha256(contenido), pdfNombre, pdfSha, d.pdf?.datos.length ?? null, autor, ahora,
  );
  return vista(fila(id));
}

/** Lee y descifra el correo, y comprueba que sigue siendo el que se aprobó. */
async function abrir(f: Fila): Promise<{ de: string; mensaje: BrandMail; pdf: Buffer | null }> {
  if (f.vaciado_at !== null) throw new CorreoPreparadoError(410, 'expired', 'El contenido de este correo ya se ha eliminado.');
  const texto = await archivo.leer(fichero(f.id, 'contenido'), contexto(f.id, 'contenido'), f.contenido_sha256);
  const pdf = f.pdf_sha256 ? await archivo.leer(fichero(f.id, 'pdf'), contexto(f.id, 'pdf'), f.pdf_sha256) : null;
  if (!texto || (f.pdf_sha256 && !pdf)) throw new CorreoPreparadoError(500, 'unreadable', 'No se ha podido leer el correo preparado.');
  const de = remitente();
  if (huellaDe({ de, para: f.destinatario, contenido: texto.toString('utf8'), pdfNombre: f.pdf_nombre, pdf: f.pdf_sha256 }) !== f.huella) {
    throw new CorreoPreparadoError(409, 'changed', 'El remitente o el contenido han cambiado desde que se preparó. Prepáralo de nuevo.');
  }
  const c = JSON.parse(texto.toString('utf8')) as ContenidoCorreo;
  return {
    de,
    pdf,
    mensaje: {
      to: f.destinatario,
      subject: c.asunto,
      label: c.etiqueta,
      preheader: c.resumen,
      heading: c.titulo,
      paragraphs: c.parrafos,
      sinFirma: c.sinFirma,
      pieBreve: c.pieBreve,
      replyTo: de,
      kind: 'preparado',
      attachments: pdf ? [{ filename: f.pdf_nombre, content: pdf, contentType: 'application/pdf' }] : [],
      idempotencyKey: `correo-preparado:${f.id}`,
      sinRespaldo: true,
    },
  };
}

/** Las imágenes de la marca, dentro del propio HTML: la vista previa no pide nada a la red. */
const conImagenes = (m: MensajeDeMarca): string =>
  m.imagenes.reduce((html, i) => html.replaceAll(`cid:${i.cid}`, `data:image/png;base64,${i.content.toString('base64')}`), m.html);

export async function verCorreoPreparado(id: string): Promise<CorreoPreparadoVista & { de: string; asunto: string; html: string; texto: string }> {
  const f = fila(id);
  const { de, mensaje } = await abrir(f);
  const m = montarBrandMail(mensaje);
  return { ...vista(f), de, asunto: m.asunto, html: conImagenes(m), texto: m.text };
}

export async function pdfDeCorreoPreparado(id: string): Promise<{ nombre: string; datos: Buffer }> {
  const f = fila(id);
  const { pdf } = await abrir(f);
  if (!pdf) throw new CorreoPreparadoError(404, 'not_found', 'Este correo no lleva ningún adjunto.');
  return { nombre: f.pdf_nombre, datos: pdf };
}

export async function enviarCorreoPreparado(id: string, huella: string, autor: string, ahora = Date.now()): Promise<CorreoPreparadoVista> {
  const f = fila(id);
  if (f.estado !== 'borrador') throw new CorreoPreparadoError(409, 'already_used', 'Este correo ya se ha enviado, ha fallado o se ha descartado.');
  if (f.huella !== huella) throw new CorreoPreparadoError(409, 'changed', 'La huella no coincide con el correo preparado. Revísalo de nuevo.');
  const { mensaje } = await abrir(f);
  transaction(() => {
    const hoy = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM correos_preparados WHERE enviado_at > ?', ahora - DIA_MS)?.n ?? 0;
    if (hoy >= MAX_ENVIOS_DIA) throw new CorreoPreparadoError(429, 'daily_limit', `Solo se pueden enviar ${MAX_ENVIOS_DIA} correos preparados cada 24 horas.`);
    // Antes de llamar a Mailway y solo desde borrador: dos peticiones a la vez no lo envían dos veces.
    const cambiadas = negocioRun(
      "UPDATE correos_preparados SET estado = 'enviando', enviado_at = ?, enviado_por = ? WHERE id = ? AND estado = 'borrador'",
      ahora, autor, id,
    );
    if (cambiadas !== 1) throw new CorreoPreparadoError(409, 'already_used', 'Este correo ya se ha enviado, ha fallado o se ha descartado.');
  });
  const r = await sendBrandMail(mensaje);
  negocioRun(
    'UPDATE correos_preparados SET estado = ?, error = ?, message_id = ? WHERE id = ?',
    r.ok ? 'enviado' : 'fallido', r.ok ? null : r.error, r.ok ? (r.messageId ?? null) : null, id,
  );
  return vista(fila(id));
}

function vaciar(id: string, ahora: number): void {
  archivo.borrar(fichero(id, 'contenido'));
  archivo.borrar(fichero(id, 'pdf'));
  negocioRun('UPDATE correos_preparados SET vaciado_at = ? WHERE id = ?', ahora, id);
}

export function descartarCorreoPreparado(id: string, ahora = Date.now()): CorreoPreparadoVista {
  fila(id);
  if (negocioRun("UPDATE correos_preparados SET estado = 'descartado' WHERE id = ? AND estado = 'borrador'", id) !== 1) {
    throw new CorreoPreparadoError(409, 'already_used', 'Solo se puede descartar un correo pendiente de enviar.');
  }
  vaciar(id, ahora);
  return vista(fila(id));
}

/** Borra el contenido a los 30 días (un borrador sin enviar queda descartado) y la fila con el registro de correo. */
export function purgarCorreosPreparados(corteFilas: number, ahora: number): number {
  const corte = ahora - DIAS_CONTENIDO * DIA_MS;
  negocioRun("UPDATE correos_preparados SET estado = 'descartado' WHERE estado = 'borrador' AND created_at < ?", corte);
  for (const { id } of negocioAll<{ id: string }>('SELECT id FROM correos_preparados WHERE vaciado_at IS NULL AND created_at < ?', corte)) vaciar(id, ahora);
  return negocioRun('DELETE FROM correos_preparados WHERE created_at < ? AND vaciado_at IS NOT NULL', corteFilas);
}
