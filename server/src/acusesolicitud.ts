/**
 * Acuse de recibo de una solicitud: un correo a quien la envía.
 *
 * Desde el Área de clientes (`acuseDelArea`) sale siempre, al registrarla: el
 * titular ha accedido con su cuenta y es su constancia. No repite su mensaje.
 *
 * Desde el formulario de la web, apagado por defecto (`acuseSolicitudes`, ajustes de presupuestos).
 *
 * El formulario es público y cualquiera puede escribir en él la dirección de
 * otra persona. Por eso el correo no repite nada de lo escrito, tampoco el nombre
 * (Legal, 22-12-2026); cada dirección recibe uno al día como mucho y hay un tope
 * por hora y otro al día. El texto es del Editor y el pie, de Legal: no se cambian aquí.
 *
 * Qué falta por enviar está en la base (`requests.acuse`): un correo que falla se
 * repite durante unas horas. Pasado ese plazo, o cuando la administración ya ha
 * atendido la solicitud, no sale: confirmar tarde confunde.
 */
import { canSendMail, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { getWorkspace, negocioAll, negocioRun } from './db';
import { fechaLargaMadrid } from './fechamadrid';
import { getQuoteSettings } from './quotes';
import { getRequest } from './requests';

const HORA_MS = 3_600_000;
export const ACUSES_POR_HORA = 20;
export const ACUSES_POR_DIA = 40;
/** Tantos fallos seguidos no son una dirección mala: es el correo, y se espera a la pasada siguiente. */
const FALLOS_SEGUIDOS = 3;
const CADUCA_MS = 6 * HORA_MS;

/** Deja el acuse pendiente, si está activado y es una solicitud del formulario. */
export function pedirAcuse(requestId: string): void {
  if (!getQuoteSettings().acuseSolicitudes) return;
  negocioRun("UPDATE requests SET acuse = 'pendiente' WHERE id = ? AND source = 'web_form' AND acuse IS NULL", requestId);
  void acusesTick();
}

/** «ana+1@…» y «ana+2@…» llegan al mismo buzón. */
const buzon = (email: string): string => email.trim().toLowerCase().replace(/\+[^@]*(?=@)/, '');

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
  const filas = negocioAll<{ id: string; email: string }>("SELECT id, email FROM requests WHERE acuse = 'pendiente' ORDER BY COALESCE(acuse_at, 0) ASC, created_at ASC, rowid ASC LIMIT ?", ACUSES_POR_HORA);
  let fallos = 0;
  for (const f of filas) {
    // Por el momento del envío, no el de la solicitud: el tope protege a quien recibe.
    const hoy = negocioAll<{ email: string; acuse_at: number }>("SELECT email, acuse_at FROM requests WHERE acuse = 'enviado' AND acuse_at > ?", ahora - 24 * HORA_MS);
    if (hoy.length >= ACUSES_POR_DIA || hoy.filter((e) => e.acuse_at > ahora - HORA_MS).length >= ACUSES_POR_HORA) return;
    if (hoy.some((e) => buzon(e.email) === buzon(f.email))) {
      negocioRun("UPDATE requests SET acuse = 'omitido' WHERE id = ?", f.id);
      continue;
    }
    const res = await sendBrandMail({
      to: f.email,
      kind: 'request_ack',
      label: 'Solicitud',
      idempotencyKey: `acuse:${f.id}`,
      subject: 'Hemos recibido tu solicitud · Nubimio',
      preheader: 'Te responderemos en menos de 24 horas.',
      heading: 'Hemos recibido tu solicitud',
      paragraphs: [
        saludoCorreo(''),
        'Gracias por escribirnos. Hemos recibido tu solicitud y te responderemos en menos de 24 horas.',
        'Si necesitas ampliar la información de tu solicitud, responde a este correo.',
      ],
      footnote:
        'Recibes este correo porque se ha enviado una solicitud de presupuesto con esta dirección en nubimio.com. Si no la has enviado tú, responde a este mensaje y eliminamos los datos. Consulta la política de privacidad.',
    });
    if (!res.ok) {
      // La fecha del intento la deja detrás de las demás en la pasada siguiente.
      negocioRun('UPDATE requests SET acuse_at = ? WHERE id = ?', ahora, f.id);
      if (++fallos >= FALLOS_SEGUIDOS) return;
      continue;
    }
    fallos = 0;
    negocioRun("UPDATE requests SET acuse = 'enviado', acuse_at = ? WHERE id = ?", ahora, f.id);
  }
}

/** Constancia de un cambio, una consulta o una gestión del contrato enviada desde el Área. Nunca lanza. */
export async function acuseDelArea(requestId: string): Promise<void> {
  try {
    const r = getRequest(requestId);
    // Un presupuesto ya tiene su propio correo y dos a la vez agobian.
    if (!r?.workspaceId || !r.userEmail || (r.kind !== 'change' && r.kind !== 'support')) return;
    const gestion = typeof r.meta.gestionPortal === 'string';
    const que = gestion ? 'Gestión del contrato' : r.kind === 'change' ? 'Cambio' : 'Consulta';
    const ws = getWorkspace(r.workspaceId);
    const web = portalPublicUrl();
    await sendBrandMail({
      to: r.userEmail,
      kind: 'request_area',
      workspaceId: r.workspaceId,
      label: 'Solicitud',
      idempotencyKey: `acuse-area:${r.id}`,
      subject: `Hemos recibido tu solicitud${r.numero ? ` ${r.numero}` : ''}`,
      preheader: 'Queda registrada en tu Área de clientes.',
      heading: 'Hemos recibido tu solicitud',
      paragraphs: [
        saludoCorreo(ws?.contact_name || ws?.name || ''),
        gestion
          ? 'Hemos registrado tu solicitud sobre el contrato, con la fecha que figura abajo. Te escribiremos con los próximos pasos. Mientras tanto, tus servicios siguen activos.'
          : 'El equipo de Nubimio la revisará y te responderá por correo.',
        'Si no has enviado esta solicitud, responde a este correo.',
      ],
      details: [
        { label: 'Solicitud', value: que },
        // El asunto de una gestión lo escribe Skyway: dice qué se pide y sobre qué.
        ...(gestion ? [{ label: 'Asunto', value: r.subject.replace(/^.*?Gestión de contrato: /, '') }] : []),
        ...(r.numero ? [{ label: 'Número', value: r.numero }] : []),
        { label: 'Fecha', value: fechaLargaMadrid(r.createdAt) },
      ],
      ...(web ? { action: { label: 'Ver mis solicitudes', url: `${web}/clientes/solicitudes` } } : {}),
    });
  } catch (err) {
    console.warn(`[solicitudes] no se ha podido enviar el acuse del Área: ${err instanceof Error ? err.message : String(err)}`);
  }
}
