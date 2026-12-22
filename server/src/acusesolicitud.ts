/**
 * Acuse de recibo de una solicitud del formulario de la web: un correo a quien
 * la envía. Apagado por defecto (`acuseSolicitudes`, ajustes de presupuestos).
 *
 * El formulario es público y cualquiera puede escribir en él la dirección de
 * otra persona. Por eso el correo no repite nada de lo escrito, tampoco el nombre
 * (Legal, 22-12-2026); cada dirección recibe uno al día como mucho y hay un tope
 * por hora. El texto es del Editor y el pie, de Legal: no se cambian aquí.
 *
 * Qué falta por enviar está en la base (`requests.acuse`): un correo que falla se
 * repite durante unas horas. Pasado ese plazo, o cuando la administración ya ha
 * atendido la solicitud, no sale: confirmar tarde confunde.
 */
import { canSendMail, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { negocioAll, negocioGet, negocioRun } from './db';
import { getQuoteSettings } from './quotes';

const HORA_MS = 3_600_000;
export const ACUSES_POR_HORA = 20;
const CADUCA_MS = 6 * HORA_MS;

/** Deja el acuse pendiente, si está activado y es una solicitud del formulario. */
export function pedirAcuse(requestId: string): void {
  if (!getQuoteSettings().acuseSolicitudes) return;
  negocioRun("UPDATE requests SET acuse = 'pendiente' WHERE id = ? AND source = 'web_form' AND acuse IS NULL", requestId);
  void acusesTick();
}

let enCurso = false;
let otraVez = false;

/** Envía los acuses pendientes. Nunca lanza ni se solapa. */
export async function acusesTick(ahora = Date.now()): Promise<void> {
  if (enCurso) {
    otraVez = true;
    return;
  }
  enCurso = true;
  try {
    do {
      otraVez = false;
      await pasada(ahora);
    } while (otraVez);
  } catch (err) {
    console.warn(`[solicitudes] no se han podido enviar los acuses: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    enCurso = false;
  }
}

async function pasada(ahora: number): Promise<void> {
  // Desactivado, caducado o ya atendida: no sale.
  negocioRun(
    "UPDATE requests SET acuse = 'omitido' WHERE acuse = 'pendiente' AND (? = 0 OR created_at < ? OR status <> 'new')",
    getQuoteSettings().acuseSolicitudes ? 1 : 0,
    ahora - CADUCA_MS,
  );
  // La dirección de la web pone en el pie el enlace a la política de privacidad, que el texto cita.
  if (!canSendMail() || !portalPublicUrl()) return;
  const filas = negocioAll<{ id: string; email: string }>("SELECT id, email FROM requests WHERE acuse = 'pendiente' ORDER BY created_at ASC, rowid ASC LIMIT ?", ACUSES_POR_HORA);
  for (const f of filas) {
    // Por el momento del envío, no el de la solicitud: el tope protege a quien recibe.
    if (negocioGet<{ n: number }>("SELECT COUNT(*) AS n FROM requests WHERE acuse = 'enviado' AND acuse_at > ?", ahora - HORA_MS)!.n >= ACUSES_POR_HORA) return;
    if (negocioGet("SELECT 1 AS n FROM requests WHERE acuse = 'enviado' AND lower(email) = lower(?) AND acuse_at > ? LIMIT 1", f.email, ahora - 24 * HORA_MS)) {
      negocioRun("UPDATE requests SET acuse = 'omitido' WHERE id = ?", f.id);
      continue;
    }
    const res = await sendBrandMail({
      to: f.email,
      kind: 'request_ack',
      idempotencyKey: `acuse:${f.id}`,
      subject: 'Hemos recibido tu solicitud · Nubimio',
      preheader: 'Te responderemos en menos de 48 horas.',
      heading: 'Hemos recibido tu solicitud',
      paragraphs: [
        saludoCorreo(''),
        'Gracias por escribirnos. Hemos recibido tu solicitud y te responderemos en menos de 48 horas.',
        'Si quieres añadir algún dato, responde a este correo.',
      ],
      footnote:
        'Recibes este correo porque se ha enviado una solicitud de presupuesto con esta dirección en nubimio.com. Si no la has enviado tú, responde a este mensaje y eliminamos los datos. Consulta la política de privacidad.',
    });
    // Con el correo caído fallarían todos: se espera a la pasada siguiente.
    if (!res.ok) return;
    negocioRun("UPDATE requests SET acuse = 'enviado', acuse_at = ? WHERE id = ?", ahora, f.id);
  }
}
