/**
 * Contestar por correo a quien envió una solicitud, desde el panel de Nubimio.
 * Solo lo hace una persona, mensaje a mensaje; sale por el remitente general, con
 * la plantilla de Nubimio, y a la dirección de la solicitud, nunca a otra.
 */
import crypto from 'crypto';
import { BrandMail, EMAIL_RE, saludoCorreo, sendBrandMail } from './brandmail';
import { getMailTransport, mailwayReady } from './correo';
import { RequestRow, marcarRespondida } from './requests';
import { EnvioRespuestaError, comprobarTexto, respuestaDeMarca, vistaDeRespuesta } from './respuestamarca';

const extra = (r: RequestRow): Partial<BrandMail> => ({ workspaceId: r.workspaceId, kind: 'request_reply' });

/** El texto con el que se abre la respuesta y si se puede enviar. */
export const respuestaInicial = (r: RequestRow): { texto: string; puedeEnviar: boolean } => ({
  texto: `${saludoCorreo(r.name)}\n\n\n\nUn saludo,\nEl equipo de Nubimio`,
  // Sale solo por Mailway: el SMTP de respaldo no cuenta.
  puedeEnviar: getMailTransport() === 'mailway' && mailwayReady() && EMAIL_RE.test(r.email),
});

export const vistaDeSolicitud = (r: RequestRow, texto?: string): { html: string } => vistaDeRespuesta(texto ?? respuestaInicial(r).texto, extra(r));

export async function responderSolicitud(r: RequestRow, texto: string): Promise<void> {
  const listo = comprobarTexto(texto);
  if (!EMAIL_RE.test(r.email)) throw new EnvioRespuestaError('direccion', 'La dirección de quien envió la solicitud no es válida.');
  const asunto = r.subject.trim() || 'Tu solicitud';
  // El mismo texto repetido no sale dos veces; otro distinto, sí: se puede volver a escribir.
  const huella = crypto.createHash('sha256').update(listo).digest('hex').slice(0, 24);
  const res = await sendBrandMail({
    ...respuestaDeMarca(/^re:/i.test(asunto) ? asunto : `Re: ${asunto}`, listo),
    ...extra(r),
    to: r.email,
    idempotencyKey: `solicitud:${r.id}:${huella}`,
    // Con el SMTP de respaldo saldría de otra dirección.
    sinRespaldo: true,
  });
  if (!res.ok) throw new EnvioRespuestaError('envio', `No se ha enviado. ${res.error}`);
  marcarRespondida(r.id);
}
