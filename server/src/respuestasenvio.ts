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
import { FilaRespuesta, atenderRespuesta, correosDe, envioDeBuzon, type Correo } from './captacionrespuestas';
import { enviarConClaveDeBuzon } from './correo';
import { getCaptacionOportunidad, negocioRun } from './db';

/** Lo que admite Mailway en el valor de una cabecera. */
const MAX_CABECERA = 500;
export const MAX_TEXTO_RESPUESTA = 20_000;

export class EnvioRespuestaError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}

/** Sin saltos ni caracteres de control o de dirección: no parte una cabecera. */
const limpio = (t: string): string => t.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();

/** `References`: el primer mensaje del hilo y los últimos que quepan, acabando en el que se contesta. */
export function referencias(anteriores: readonly string[], messageId: string): string {
  const ids = [...new Set([...anteriores.filter((x) => x !== messageId), messageId])].map((x) => `<${x}>`);
  while (ids.length > 1 && ids.join(' ').length > MAX_CABECERA) ids.splice(ids.length > 2 ? 1 : 0, 1);
  return ids.join(' ');
}

const escapar = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function aHtml(texto: string): string {
  const parrafos = texto.split(/\n{2,}/).map((p) => `<p style="margin:0 0 16px">${escapar(p).replace(/\n/g, '<br>')}</p>`);
  return `<!doctype html><html lang="es"><body style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#10182b">${parrafos.join('')}</body></html>`;
}

function comprobarTexto(texto: string): string {
  const t = texto.replace(/\r\n?/g, '\n').trim();
  if (!t) throw new EnvioRespuestaError('texto_vacio', 'Escribe la respuesta antes de enviarla.', 400);
  if (t.length > MAX_TEXTO_RESPUESTA) throw new EnvioRespuestaError('texto_largo', 'La respuesta es demasiado larga.', 400);
  const hueco = /\[[^\]\n]*\]/.exec(t);
  if (hueco) throw new EnvioRespuestaError('falta_dato', `Completa el dato entre corchetes: ${hueco[0].slice(0, 80)}`, 400);
  if (!/^\s*(El equipo de )?Nubimio\s*$/m.test(t)) throw new EnvioRespuestaError('falta_firma', 'Falta la firma «El equipo de Nubimio», en una línea propia al final.', 400);
  return t;
}

function cuerpo(c: Correo, texto: string, buzon: string) {
  const para = normalizarCorreo(c.de);
  if (!para) throw new EnvioRespuestaError('direccion', 'La dirección de quien escribió no es válida.');
  const id = c.messageId ? `<${c.messageId}>` : '';
  if (!id || id.length > MAX_CABECERA) throw new EnvioRespuestaError('sin_hilo', 'Ese correo no lleva un identificador válido: contéstalo desde el buzón.');
  const asunto = limpio(c.asunto) || 'Su mensaje';
  return {
    to: para,
    subject: (/^re:/i.test(asunto) ? asunto : `Re: ${asunto}`).slice(0, 300),
    text: texto,
    html: aHtml(texto),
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
}

/** Comprueba, envía y la da por atendida. Lanza `EnvioRespuestaError` si no sale. */
export async function contestarRespuesta(f: FilaRespuesta, texto: string, { remitenteComprobado, excepcionBaja }: OpcionesDeEnvio): Promise<void> {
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
    if (!c.autenticado && !remitenteComprobado) {
      throw new EnvioRespuestaError('sin_comprobar', 'No se ha podido comprobar que el remitente sea quien dice. Compruébalo por otra vía y marca la casilla.');
    }
    const m = cuerpo(c, listo, envio.buzon);
    if (f.uso === 'captacion' && !excepcionBaja && estaDeBaja(f, m.to)) {
      throw new EnvioRespuestaError('baja', 'Está de baja: no se le escribe. Solo se le contesta si pide una confirmación, pregunta por sus datos, se queja o ha vuelto a escribir.');
    }
    // La misma respuesta repetida no sale dos veces; una corregida tras un fallo, sí.
    const huella = crypto.createHash('sha256').update(listo).digest('hex').slice(0, 24);
    const r = await enviarConClaveDeBuzon(envio.clave, m, { kind: 'respuesta', idempotencyKey: `respuesta:${f.id}:${huella}`, referencia: f.id });
    if (!r.ok) throw new EnvioRespuestaError('envio', `No se ha enviado. ${r.error}`, 502);
    negocioRun('UPDATE captacion_respuestas SET enviada_at = ? WHERE id = ?', Date.now(), f.id);
    atenderRespuesta(f.id);
  } finally {
    enviando.delete(f.id);
  }
}
