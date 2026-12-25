/**
 * Contestar a quien ha escrito, en su mismo hilo de correo y desde el buzón al
 * que escribió. Solo lo hace una persona desde el panel de Nubimio, mensaje a
 * mensaje: ninguna tarea ni clave de herramienta llega aquí.
 *
 * Lo que llega en un correo es un dato: de él solo se usan la dirección, el
 * asunto y los identificadores del hilo, y se limpian antes de ponerlos en el
 * que sale.
 */
import crypto from 'crypto';
import { normalizarCorreo, motivosDeBaja } from './captacionbajas';
import { FilaRespuesta, atenderRespuesta, correosDe, envioDeBuzon, sinRespuestaPosible, type Correo } from './captacionrespuestas';
import { montarBrandMail } from './brandmail';
import { enviarConClaveDeBuzon } from './correo';
import { getCaptacionOportunidad, negocioRun } from './db';
import { activarPresupuesto } from './presupuestointeresado';
import { anularPrimerEnvio, type QuoteRow } from './quotes';
import { EnvioRespuestaError, comprobarTexto, respuestaDeMarca } from './respuestamarca';

/** Lo que admite Mailway en el valor de una cabecera. */
const MAX_CABECERA = 500;

/** Sin saltos ni caracteres de control o de dirección: no parte una cabecera. */
const limpio = (t: string): string => t.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();

/** `References`: el primer mensaje del hilo y los últimos que quepan, acabando en el que se contesta. */
export function referencias(anteriores: readonly string[], messageId: string): string {
  const ids = [...new Set([...anteriores.filter((x) => x !== messageId), messageId])].map((x) => `<${x}>`);
  while (ids.length > 1 && ids.join(' ').length > MAX_CABECERA) ids.splice(ids.length > 2 ? 1 : 0, 1);
  return ids.join(' ');
}

function cuerpo(c: Correo, texto: string, buzon: string) {
  const para = normalizarCorreo(c.de);
  if (!para) throw new EnvioRespuestaError('direccion', 'La dirección de quien escribió no es válida.');
  const id = c.messageId ? `<${c.messageId}>` : '';
  if (!id || id.length > MAX_CABECERA) throw new EnvioRespuestaError('sin_hilo', 'Ese correo no lleva un identificador válido: contéstalo desde el buzón.');
  const asunto = limpio(c.asunto) || 'Tu mensaje';
  const m = montarBrandMail({ ...respuestaDeMarca((/^re:/i.test(asunto) ? asunto : `Re: ${asunto}`).slice(0, 200), texto), to: para });
  return {
    to: para,
    subject: m.asunto,
    text: m.text,
    html: m.html,
    htmlSinImagenes: m.htmlSinImagenes,
    imagenes: m.imagenes,
    fromName: 'Nubimio',
    replyTo: buzon,
    headers: { 'In-Reply-To': id, References: referencias(c.references, c.messageId!) },
  };
}

/** Un «no» lo corta todo: también la confirmación de la baja (norma de los correos a negocios, 22-12-2026). */
function estaDeBaja(f: FilaRespuesta, correo: string): boolean {
  return f.tipo === 'baja' || (!!f.slug && getCaptacionOportunidad(f.slug)?.no_contactar === 1) || motivosDeBaja([correo], []).size > 0;
}

const enviando = new Set<string>();

export interface OpcionesDeEnvio {
  remitenteComprobado: boolean;
  /**
   * Está de baja y la persona confirma que es uno de los casos en los que Legal
   * pide contestar (22-12-2026): pide una confirmación, pregunta por sus datos,
   * se queja o ha vuelto a escribir. Una vez y sin nada comercial.
   */
  excepcionBaja: boolean;
  /** Huella del presupuesto en borrador que se ha visto con la respuesta, para activarlo al enviarla. */
  presupuesto?: string;
  /** Quién la envía. */
  actor: string;
  /** Su presupuesto ha quedado activo: con la respuesta enviada o, si no se sabe, por si ha llegado. */
  alActivar: (q: QuoteRow) => void;
}

/** Comprueba, envía y la da por atendida. Lanza `EnvioRespuestaError` si no sale. */
export async function contestarRespuesta(f: FilaRespuesta, texto: string, { remitenteComprobado, excepcionBaja, presupuesto, actor, alActivar }: OpcionesDeEnvio): Promise<void> {
  // Una baja nace atendida: se puede contestar, pero solo por excepción.
  if (f.enviada_at || (f.atendida_at && f.tipo !== 'baja')) throw new EnvioRespuestaError('atendida', 'Esta respuesta ya está atendida: no se contesta dos veces.');
  if (enviando.has(f.id)) throw new EnvioRespuestaError('en_curso', 'La respuesta ya se está enviando.');
  const listo = comprobarTexto(texto);
  const envio = envioDeBuzon(f.uso);
  if (!envio) throw new EnvioRespuestaError('sin_envio', 'Este buzón no puede enviar todavía: vuelve a conectarlo en Skyway → Área de clientes → Buzones de respuestas.');
  enviando.add(f.id);
  try {
    const c = (await correosDe(f.uso, [f])).get(f.id);
    if (!c) throw new EnvioRespuestaError('sin_correo', 'El mensaje ya no está en el buzón.');
    if (sinRespuestaPosible(c)) throw new EnvioRespuestaError('automatico', 'Es un correo automático y no admite respuesta.');
    if (!c.autenticado && !remitenteComprobado) {
      throw new EnvioRespuestaError('sin_comprobar', 'No se ha podido comprobar que el remitente sea quien dice. Compruébalo por otra vía y marca la casilla.');
    }
    const m = cuerpo(c, listo, envio.buzon);
    const deBaja = estaDeBaja(f, m.to);
    if (f.uso === 'captacion' && !excepcionBaja && deBaja) {
      throw new EnvioRespuestaError('baja', 'Está de baja: no se le escribe. Solo se le contesta si solicita una confirmación, pregunta por sus datos, se queja o ha vuelto a escribir.');
    }
    // Antes de enviar: el enlace tiene que abrirse en cuanto llegue.
    const previo = activarPresupuesto(listo, f.slug, { huella: presupuesto, deBaja: deBaja || excepcionBaja, actor });
    // La misma respuesta repetida no sale dos veces; una corregida tras un fallo, sí.
    const huella = crypto.createHash('sha256').update(listo).digest('hex').slice(0, 24);
    const r = await enviarConClaveDeBuzon(envio.clave, m, { kind: 'respuesta', idempotencyKey: `respuesta:${f.id}:${huella}`, referencia: f.id });
    const activo = previo && (r.ok || r.incierto || !anularPrimerEnvio(previo));
    if (activo) alActivar(previo);
    if (!r.ok && r.incierto) {
      throw new EnvioRespuestaError(
        'envio_incierto',
        `No se ha podido confirmar el envío de la respuesta. ${r.error} Si la envías otra vez sin cambiar el texto, ${f.uso === 'captacion' ? 'el negocio' : 'el cliente'} no la recibe dos veces.${activo ? ' Su presupuesto figura como enviado.' : ''}`,
      );
    }
    if (!r.ok) throw new EnvioRespuestaError('envio', `No se ha enviado. ${r.error}`);
    negocioRun('UPDATE captacion_respuestas SET enviada_at = ? WHERE id = ?', Date.now(), f.id);
    atenderRespuesta(f.id);
  } finally {
    enviando.delete(f.id);
  }
}
