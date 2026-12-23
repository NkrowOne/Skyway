/**
 * Correos que vuelven sin entregar.
 *
 * Un aviso a un cliente (su dominio caduca, tiene una factura vencida) puede
 * salir bien de Skyway y no llegar: la devolución entra horas después en el
 * buzón general o al de clientes, el remitente de esos correos. Aquí se reconoce, se busca en
 * el registro de envíos cuál era y se anota; `pendientes.ts` lo enseña hasta que
 * una persona lo revisa (Legal, 22-12-2026).
 *
 * El aviso de devolución lo puede escribir cualquiera: solo sirve para anotar un
 * envío que consta en el registro. Si era un aviso de impago, el corte espera a
 * una persona (`avisosimpago.ts`): uno falso retrasa un corte, nunca lo provoca.
 */
import type { Correo } from './captacionrespuestas';
import { negocioGet, negocioRun } from './db';

const DIA_MS = 86_400_000;
/** Un servidor reintenta varios días antes de darse por vencido. */
const DIAS_DEVOLUCION = 10;
/** Los relojes no son el mismo. */
const MARGEN_MS = 5 * 60_000;
const MAX_DIRECCIONES = 20;

// Los asuntos de Stalwart, Google, Microsoft, Postfix, Exim y qmail, y los de los servidores en español.
const ASUNTO_REBOTE =
  /undeliver|failed to deliver|failure notice|returned (mail|to sender)|(delivery|message).{0,30}(status notification|fail|delay|report)|delay in message delivery|failures during message delivery|mail delivery|no se (ha podido|pudo|puede) entregar|(correo|mensaje) (devuelto|no entregado)|error (de|en la) entrega/i;
const ASUNTO_DEFINITIVO = /undeliver|fail|returned|devuelto|no entregado|no se (ha podido|pudo|puede)/i;
const ASUNTO_RETRASO = /delay|temporary problem|retras/i;
const ASUNTO_ENTREGADO = /success|entregado correctamente/i;

/** Si el correo habla de una entrega y cómo ha acabado. `null`, si es otra cosa. */
export function tipoDeEntrega(c: Pick<Correo, 'de' | 'asunto' | 'texto' | 'automatico'>): 'rebote' | 'retraso' | null {
  const delServidor = c.automatico && /^(mailer-daemon|postmaster)@/i.test(c.de);
  if ((!ASUNTO_REBOTE.test(c.asunto) && !delServidor) || ASUNTO_ENTREGADO.test(c.asunto)) return null;
  // Un fallo definitivo puede llevar un código temporal: el del último intento.
  if (ASUNTO_DEFINITIVO.test(c.asunto)) return 'rebote';
  if (ASUNTO_RETRASO.test(c.asunto)) return 'retraso';
  // Los códigos son «5.1.1» o «550»; una dirección IP no es un código.
  const codigo = (clase: 4 | 5) => new RegExp(`(?<![\\d.])(?:${clase}\\.\\d{1,3}\\.\\d{1,3}|${clase}\\d\\d)(?![\\d.])`).test(c.texto);
  return !codigo(5) && codigo(4) ? 'retraso' : 'rebote';
}

/** Las direcciones que nombra un correo, en minúsculas. */
export const direccionesDe = (c: Pick<Correo, 'asunto' | 'texto'>): Set<string> =>
  new Set(`${c.asunto} ${c.texto}`.toLowerCase().match(/[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,24}/g) ?? []);

/**
 * Anota como devuelto el envío al que se refiere el correo. Devuelve si lo ha
 * encontrado; si no, el correo sigue siendo un mensaje que lee una persona.
 * Entre varios a la misma dirección, el que tenga su asunto en el aviso y, si no, el último.
 */
export function anotarDevuelto(c: Pick<Correo, 'de' | 'asunto' | 'texto' | 'automatico' | 'recibidaAt'>): boolean {
  if (!c.automatico || tipoDeEntrega(c) !== 'rebote') return false;
  const direcciones = [...direccionesDe(c)].slice(0, MAX_DIRECCIONES);
  if (direcciones.length === 0) return false;
  const envio = negocioGet<{ id: string }>(
    `SELECT id FROM mail_log
      WHERE status = 'sent' AND kind <> 'admin_notice' AND lower(to_addr) IN (${direcciones.map(() => '?').join(',')}) AND ts BETWEEN ? AND ?
      ORDER BY (subject <> '' AND instr(?, subject) > 0) DESC, ts DESC LIMIT 1`,
    ...direcciones,
    c.recibidaAt - DIAS_DEVOLUCION * DIA_MS,
    c.recibidaAt + MARGEN_MS,
    `${c.asunto} ${c.texto}`,
  );
  if (!envio) return false;
  negocioRun("UPDATE mail_log SET status = 'failed', error = 'Devuelto por el servidor del destinatario.', devuelto_at = ? WHERE id = ?", c.recibidaAt, envio.id);
  return true;
}
