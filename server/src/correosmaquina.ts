/**
 * ¿Lo ha escrito un programa o una persona? Un aviso de una plataforma, un boletín
 * o un acuse no esperan respuesta ni tienen plazo, y no se les contesta. Reglas
 * fijas, sin IA.
 */

/** La parte de antes de la arroba que delata un envío automático: «noreply-accounts», «no_reply», «notificaciones». */
const BUZON_DE_MAQUINA =
  /(?:^|[._+-])(?:no[._-]?reply|no[._-]?responder|no[._-]?contestar|do[._-]?not[._-]?reply|notifications?|notificaciones|mailer[._-]?daemon|postmaster)(?=$|[._+-])/i;

export const remitenteAutomatico = (direccion: string): boolean => BUZON_DE_MAQUINA.test(direccion.split('@')[0] ?? '');

/** Las cabeceras que hay que pedir de cada correo para `envioEnMasa` y `deLista`. */
export const CABECERAS_DE_ENVIO = ['header:List-Id', 'header:List-Unsubscribe'] as const;

const valor = (e: Record<string, unknown>, nombre: string): string => (typeof e[nombre] === 'string' ? (e[nombre] as string).trim() : '');

/** Boletines y avisos de plataformas: traen cómo darse de baja o dicen que van en masa. */
export const envioEnMasa = (e: Record<string, unknown>): boolean =>
  valor(e, 'header:List-Unsubscribe') !== '' || /^(?:bulk|junk)\b/i.test(valor(e, 'header:Precedence:asText'));

/** Viene de una lista o de un grupo: puede haberlo escrito una persona. */
export const deLista = (e: Record<string, unknown>): boolean => valor(e, 'header:List-Id') !== '' || /^list\b/i.test(valor(e, 'header:Precedence:asText'));
