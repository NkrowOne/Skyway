/**
 * Los avisos internos que Skyway envía a un buzón que él mismo lee: no son la
 * petición de nadie y no tienen que quedar pendientes (regla de Legal, 22-12-2026).
 *
 * Al enviar un aviso cuyo texto es solo de Skyway se apuntan un identificador al
 * azar, que viaja en una cabecera, y la huella del asunto y del cuerpo. Al
 * leerlo del buzón es propio solo si se cumple todo:
 *
 * - viene de una dirección con la que envía Skyway y nuestro servidor no ha dado
 *   por malo al remitente: DMARC correcto o, si nació en él, ningún resultado;
 * - el identificador está apuntado, no se ha usado y es de esos días;
 * - el asunto, el texto y el HTML son los que se enviaron, sin nada añadido.
 *
 * Si algo falla, queda pendiente como cualquier otro. Un aviso que copia lo que
 * ha escrito otra persona (una solicitud, un motivo de rechazo) nunca se apunta.
 */
import { createHash, randomBytes } from 'node:crypto';
import { getSmtpSettings } from './company';
import { getMailwaySender } from './correo';
import { negocioGet, negocioRun } from './db';
import { buzonDe } from './mailer';

export const CABECERA_AVISO = 'X-Skyway-Aviso';

/** El pie de los avisos internos (`brandmail.ts`). */
export const PIE_INTERNO = 'Aviso interno de Skyway para la administración. No se envía a clientes.';

const DIA_MS = 86_400_000;
/** Un servidor de correo reintenta la entrega durante unos días; después, ya no es ese envío. */
const VALIDEZ_MS = 5 * DIA_MS;
const CONSERVACION_MS = 90 * DIA_MS;

/** El correo tal como está en el buzón, sin quitar las citas ni recortar. */
export interface CorreoCrudo {
  aviso: string;
  asunto: string;
  texto: string;
  html: string;
  /** El servidor no lo ha dado entero. */
  cortado: boolean;
  /** Todo lo que lleva se ha podido leer, y no tiene más adjuntos que las imágenes de la marca. */
  integro: boolean;
}

/** Los espacios y los saltos de línea cambian por el camino; lo demás, no. */
const huella = (asunto: string, texto: string, html: string): string =>
  createHash('sha256').update(JSON.stringify([asunto, texto, html].map((v) => v.replace(/\s+/g, '')))).digest('hex');

/** Apunta un aviso antes de enviarlo y devuelve su cabecera. */
export function cabeceraDeAviso(a: { asunto: string; texto: string; html: string; htmlSinImagenes: string; idempotencyKey?: string }, ahora = Date.now()): Record<string, string> {
  const con = huella(a.asunto, a.texto, a.html);
  const sin = huella(a.asunto, a.texto, a.htmlSinImagenes);
  // Repetir el mismo envío exige el mismo mensaje, también en las cabeceras: Mailway rechaza la clave con otro contenido.
  const clave = a.idempotencyKey ? createHash('sha256').update(JSON.stringify([a.idempotencyKey, con, sin])).digest('hex') : null;
  const id = randomBytes(16).toString('hex');
  negocioRun('DELETE FROM avisos_propios WHERE created_at < ?', ahora - CONSERVACION_MS);
  negocioRun('INSERT OR IGNORE INTO avisos_propios (id, clave, huella, huella_sin_imagenes, created_at) VALUES (?, ?, ?, ?, ?)', id, clave, con, sin, ahora);
  const fila = clave ? negocioGet<{ id: string }>('SELECT id FROM avisos_propios WHERE clave = ?', clave) : undefined;
  return { [CABECERA_AVISO]: fila?.id ?? id };
}

/** ¿Es una dirección con la que envía Skyway? */
export function esRemitentePropio(de: string): boolean {
  const propias = [getMailwaySender().senderEmail ?? '', buzonDe(getSmtpSettings()?.from ?? '')].map((d) => d.trim().toLowerCase());
  return de !== '' && propias.includes(de.trim().toLowerCase());
}

/** ¿Es un aviso que envió Skyway, sin cambios? Si lo es, su identificador queda usado: no vale dos veces. */
export function consumirAvisoPropio(c: CorreoCrudo & { recibidaAt: number }): boolean {
  if (!c.integro || !/^[0-9a-f]{32}$/.test(c.aviso)) return false;
  const h = huella(c.asunto, c.texto, c.html);
  return (
    negocioRun(
      'UPDATE avisos_propios SET usado_at = ? WHERE id = ? AND usado_at IS NULL AND created_at BETWEEN ? AND ? AND (huella = ? OR huella_sin_imagenes = ?)',
      Date.now(),
      c.aviso,
      c.recibidaAt - VALIDEZ_MS,
      // Los relojes de los dos servidores no van a la par.
      c.recibidaAt + 600_000,
      h,
      h,
    ) === 1
  );
}

/**
 * ¿Es un aviso que envió Skyway, sin cambios? No lo gasta: vale para uno que ya se
 * apuntó al llegar. Pasados `CONSERVACION_MS` ya no se puede saber, y es que no.
 */
export function esAvisoEnviado(c: CorreoCrudo & { recibidaAt: number }): boolean {
  if (!c.integro || !/^[0-9a-f]{32}$/.test(c.aviso)) return false;
  const h = huella(c.asunto, c.texto, c.html);
  return !!negocioGet(
    'SELECT 1 AS n FROM avisos_propios WHERE id = ? AND created_at BETWEEN ? AND ? AND (huella = ? OR huella_sin_imagenes = ?)',
    c.aviso,
    c.recibidaAt - VALIDEZ_MS,
    c.recibidaAt + 600_000,
    h,
    h,
  );
}

/** Los asuntos sin texto de nadie de los avisos anteriores a la cabecera. El resumen diario no está: copiaba asuntos de clientes. */
const ASUNTO_ANTERIOR = /^(?:«[^»]+»(?:: vigente la versión [\d.]+| ha cambiado sin subir la versión)|No se pueden leer los documentos legales de la web|Los documentos legales de la web no cuadran con Skyway|Vencimiento próximo: .+)$/;

/**
 * Los avisos enviados antes de existir la cabecera: solo si su asunto es de los
 * que no copian texto de nadie, llevan el pie interno y Skyway guardó al
 * enviarlos ese mismo Message-ID. Se usa una sola vez (`cerrarAvisosAnteriores`).
 */
export function esAvisoAnterior(c: { asunto: string; texto: string; messageId: string | null }): boolean {
  if (!c.messageId || !ASUNTO_ANTERIOR.test(c.asunto) || !c.texto.includes(PIE_INTERNO)) return false;
  return !!negocioGet(
    "SELECT 1 AS n FROM mail_log WHERE kind = 'admin_notice' AND status = 'sent' AND subject = ? AND message_id IN (?, ?)",
    c.asunto,
    c.messageId,
    `<${c.messageId}>`,
  );
}
