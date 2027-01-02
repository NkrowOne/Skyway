/**
 * Correo al cliente cuando su solicitud queda resuelta: cambio, soporte u otra
 * cuestión, llegue del Área, de Nubi o de WhatsApp (Eduardo, 26-12-2026).
 *
 * Sale unos minutos después de marcarla: si fue un error y se devuelve a «En
 * curso», no se envía. Tampoco si ya se le ha contestado por correo hace poco: ese
 * mensaje ya se lo dice. Como mucho uno por solicitud, y lo que falta por enviar
 * está en la base (`requests.cierre`).
 */
import { canSendMail, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { negocioAll, negocioGet, negocioRun } from './db';

const MIN_MS = 60_000;
/** Margen para corregir un estado marcado por error. */
export const ESPERA_CIERRE_MS = 10 * MIN_MS;
const RESPUESTA_RECIENTE_MS = 24 * 60 * MIN_MS;
/** Con el correo caído más tiempo, avisar tarde confunde. */
const CADUCA_MS = 48 * 60 * MIN_MS;
const POR_PASADA = 20;

/** Las solicitudes cuyo cliente recibe el aviso al resolverlas. */
const CON_AVISO = "source = 'portal' AND kind <> 'quote' AND workspace_id IS NOT NULL AND json_extract(meta, '$.gestionPortal') IS NULL";

/** Marcarla como resuelta escribe al cliente: con un token necesita la aprobación de una persona (`routes/requests.ts`). */
export const avisaAlResolver = (requestId: string): boolean => !!negocioGet(`SELECT 1 FROM requests WHERE id = ? AND status <> 'done' AND ${CON_AVISO}`, requestId);

/**
 * Tras un cambio de estado. Un presupuesto y la baja de un servicio tienen sus
 * propios correos, y quien escribe desde el formulario no tiene un Área que mirar.
 */
export function pedirCierre(requestId: string, ahora = Date.now()): void {
  negocioRun("UPDATE requests SET cierre = NULL, cierre_at = NULL WHERE id = ? AND status <> 'done' AND cierre = 'pendiente'", requestId);
  negocioRun(
    `UPDATE requests SET cierre = 'pendiente', cierre_at = ?
      WHERE id = ? AND status = 'done' AND cierre IS NULL AND ${CON_AVISO}
        AND COALESCE(respondida_at, 0) < ?`,
    ahora,
    requestId,
    ahora - RESPUESTA_RECIENTE_MS,
  );
}

let enCurso = false;

/** Envía los que ya han esperado. Nunca lanza ni se solapa. */
export async function cierresTick(ahora = Date.now()): Promise<void> {
  if (enCurso) return;
  enCurso = true;
  try {
    negocioRun("UPDATE requests SET cierre = 'omitido' WHERE cierre = 'pendiente' AND (cierre_at < ? OR respondida_at >= cierre_at)", ahora - CADUCA_MS);
    if (!canSendMail()) return;
    const web = portalPublicUrl();
    // La lista de candidatos se limita al principio de la pasada, pero cada correo
    // anterior puede tardar: mientras espera se puede reabrir, contestar o volver
    // a resolver otra solicitud. No preparar el aviso con una fila ya obsoleta.
    const elegible = `cierre = 'pendiente' AND status = 'done' AND email <> '' AND ${CON_AVISO}
      AND cierre_at BETWEEN ? AND ? AND (respondida_at IS NULL OR respondida_at < cierre_at)`;
    const limites = [ahora - CADUCA_MS, ahora - ESPERA_CIERRE_MS];
    const filas = negocioAll<{ id: string }>(
      `SELECT id FROM requests WHERE ${elegible} ORDER BY cierre_at ASC LIMIT ?`,
      ...limites,
      POR_PASADA,
    );
    for (const { id } of filas) {
      const f = negocioGet<{ id: string; numero: string | null; subject: string; name: string; email: string; workspace_id: string }>(
        `SELECT id, numero, subject, name, email, workspace_id FROM requests WHERE id = ? AND ${elegible}`,
        id, ...limites,
      );
      if (!f) continue;
      const cual = [f.numero, f.subject.trim() && `«${f.subject.trim()}»`].filter(Boolean).join(', ');
      const res = await sendBrandMail({
        to: f.email,
        kind: 'request_done',
        workspaceId: f.workspace_id,
        label: 'Solicitud',
        idempotencyKey: `cierre:${f.id}`,
        subject: `Tu solicitud${f.numero ? ` ${f.numero}` : ''} está resuelta`,
        preheader: 'Consulta el estado en tu Área de clientes.',
        heading: 'Tu solicitud está resuelta',
        paragraphs: [saludoCorreo(f.name), cual ? `Hemos resuelto tu solicitud ${cual}.` : 'Hemos resuelto tu solicitud.', 'Si falta algo, responde a este correo.'],
        ...(web ? { action: { label: 'Ver mis solicitudes', url: `${web}/clientes/solicitudes` } } : {}),
      });
      // Si falla se repite en la pasada siguiente, hasta que caduque.
      if (res.ok) negocioRun("UPDATE requests SET cierre = 'enviado', cierre_at = ? WHERE id = ?", ahora, f.id);
    }
  } catch (err) {
    console.warn(`[solicitudes] no se han podido enviar los avisos de cierre: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    enCurso = false;
  }
}
