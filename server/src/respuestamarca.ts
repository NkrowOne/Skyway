/**
 * Lo que se contesta desde el panel de Nubimio, a un negocio, a un cliente o a
 * quien ha enviado una solicitud, sale siempre con la plantilla de Nubimio
 * (Eduardo, 23-12-2026): cabecera, texto tal como lo ha escrito la persona y pie.
 * No se elige: todo envío y toda vista previa de una respuesta pasan por aquí.
 */
import { BrandMail, MensajeDeMarca, montarBrandMail } from './brandmail';

export const MAX_TEXTO_RESPUESTA = 20_000;
/** Lo que admite un párrafo en la plantilla: uno mayor se cortaría. */
const MAX_PARRAFO = 5000;

/** Con 4xx, también si falla el envío: el panel de Nubimio enseña el motivo; un 5xx lo cambia por «Skyway no responde». */
export class EnvioRespuestaError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

const normalizar = (texto: string): string => texto.replace(/\r\n?/g, '\n').trim();
const parrafosDe = (texto: string): string[] => texto.split(/\n[^\S\n]*\n\s*/).filter((p) => p.trim());

/** El texto listo para enviar. Lanza `EnvioRespuestaError` si le falta algo. */
export function comprobarTexto(texto: string): string {
  const t = normalizar(texto);
  if (!t) throw new EnvioRespuestaError('texto_vacio', 'Escribe la respuesta antes de enviarla.', 400);
  if (t.length > MAX_TEXTO_RESPUESTA) throw new EnvioRespuestaError('texto_largo', 'La respuesta es demasiado larga.', 400);
  if (parrafosDe(t).some((p) => p.length > MAX_PARRAFO)) throw new EnvioRespuestaError('parrafo_largo', 'Hay un párrafo demasiado largo. Divide el texto en párrafos más cortos.', 400);
  const hueco = /\[[^\]\n]*\]/.exec(t);
  if (hueco) throw new EnvioRespuestaError('falta_dato', `Completa el dato entre corchetes: ${hueco[0].slice(0, 80)}`, 400);
  if (!/^\s*(El equipo de )?Nubimio\s*$/m.test(t)) throw new EnvioRespuestaError('falta_firma', 'Falta la firma «El equipo de Nubimio», en una línea propia al final.', 400);
  return t;
}

/** La respuesta como correo de marca. Quien escribe ya se despide: la plantilla no firma otra vez. */
export function respuestaDeMarca(asunto: string, texto: string): Omit<BrandMail, 'to'> {
  const parrafos = parrafosDe(normalizar(texto));
  return {
    subject: asunto,
    heading: asunto,
    respuesta: true,
    label: 'Respuesta',
    // La bandeja de entrada enseña la primera frase, no el saludo.
    preheader: (parrafos.find((p, i) => i > 0 || !/^hola\b/i.test(p)) ?? '').slice(0, 140),
    paragraphs: parrafos,
    sinFirma: true,
  };
}

/** Las imágenes de la marca, dentro del propio HTML: la vista previa no pide nada a la red. */
export const htmlDeVista = (m: Pick<MensajeDeMarca, 'html' | 'imagenes'>): string =>
  m.imagenes.reduce((html, i) => html.replaceAll(`cid:${i.cid}`, `data:image/png;base64,${i.content.toString('base64')}`), m.html);

/** Lo que recibirá, con el texto como esté: también a medias. */
export const vistaDeRespuesta = (texto: string, extra: Partial<BrandMail> = {}): { html: string } => ({
  html: htmlDeVista(montarBrandMail({ ...respuestaDeMarca('Respuesta', texto.slice(0, MAX_TEXTO_RESPUESTA)), ...extra, to: '' })),
});
