/**
 * Avisos a la administración que no se pueden perder: una petición de un
 * cliente o una respuesta que llega a un buzón.
 *
 * Lo que falta por avisar se guarda en la base (`aviso_at` vacío en su fila), y
 * no en memoria: un reinicio o un correo caído no lo borran. Quien llama elige
 * las filas, y las marca solo si esto devuelve `true`. Si el correo no sale:
 *
 * - se avisa una vez por los demás canales (Telegram, Discord…), sin ningún dato
 *   del cliente, porque esos canales son de terceros;
 * - la alerta queda abierta en el panel hasta que el correo sale o ya no hace
 *   falta;
 * - se repite en las pasadas del planificador, cada vez con más espera.
 */
import { createHash } from 'node:crypto';
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { BrandMail, adminNotifyEmail, canSendMail, sendBrandMail } from './brandmail';
import { negocioAll, resolveAlertsByDedupe } from './db';
import { channelsConfigured } from './notify';

export type FamiliaAviso = 'solicitudes' | 'respuestas';

/** Algo menos que los 10 minutos del planificador, para no saltarse su pasada. */
const ESPERA_MS = 9 * 60_000;
const ESPERA_MAXIMA_MS = 59 * 60_000;
const fallos = new Map<FamiliaAviso, { veces: number; hasta: number }>();

/** ¿Toca volver a intentarlo? Tras un fallo se espera cada vez más, hasta una hora. */
export function tocaAvisar(familia: FamiliaAviso, ahora: number): boolean {
  return ahora >= (fallos.get(familia)?.hasta ?? 0);
}

const claveAlerta = (familia: FamiliaAviso, ultimo: string) => `aviso_sin_correo:${familia}:${ultimo}`;

/** Cierra las alertas de esa familia: el aviso ya ha salido o ya no hace falta. */
export function avisoResuelto(familia: FamiliaAviso): void {
  fallos.delete(familia);
  const abiertas = negocioAll<{ dedupe_key: string }>(
    'SELECT DISTINCT dedupe_key FROM alerts WHERE resolved_at IS NULL AND dedupe_key >= ? AND dedupe_key < ?',
    `aviso_sin_correo:${familia}:`,
    `aviso_sin_correo:${familia};`,
  );
  for (const a of abiertas) resolveAlertsByDedupe(a.dedupe_key);
}

/**
 * Envía el aviso de esas filas. `true`: ha salido y se pueden marcar. Nunca
 * lanza. `sinCorreo` es lo que se dice por los demás canales: sin datos del cliente.
 */
export async function avisarSeguro(a: {
  familia: FamiliaAviso;
  /** Las filas de este aviso, de la más antigua a la más reciente. */
  ids: string[];
  correo: Omit<BrandMail, 'to' | 'kind' | 'internal' | 'idempotencyKey'>;
  sinCorreo: { titulo: string; mensaje: string };
  accionFallo: string;
  /** El correo no lleva nada escrito por otra persona (`BrandMail.soloSkyway`). */
  soloSkyway?: boolean;
  ahora?: number;
}): Promise<boolean> {
  const ahora = a.ahora ?? Date.now();
  const to = adminNotifyEmail();
  const hayCorreo = !!to && canSendMail();
  if (hayCorreo) {
    // Si el proceso se corta entre el envío y la marca, repetirlo con la misma
    // clave no lo duplica. Lleva el contenido: con otro texto es otro correo.
    const huella = createHash('sha256').update(JSON.stringify([to, a.ids, a.correo])).digest('hex');
    const res = await sendBrandMail({ ...a.correo, to, kind: 'admin_notice', internal: true, soloSkyway: a.soloSkyway, idempotencyKey: `${a.familia}:${huella}` });
    if (res.ok) {
      avisoResuelto(a.familia);
      return true;
    }
    auditSystem(a.accionFallo, res.error);
  }
  const veces = (fallos.get(a.familia)?.veces ?? 0) + 1;
  fallos.set(a.familia, { veces, hasta: ahora + Math.min(ESPERA_MAXIMA_MS, ESPERA_MS * 2 ** (veces - 1)) });
  // Una instalación sin correo ni canales no tiene por dónde avisar: ya está en la campana y en «Pendiente».
  if (hayCorreo || channelsConfigured().length > 0) {
    fireAlert({
      severity: 'warning',
      type: 'aviso_sin_correo',
      title: a.sinCorreo.titulo,
      message: `${a.sinCorreo.mensaje} ${hayCorreo ? 'El correo de aviso no se ha podido enviar.' : 'No hay correo configurado para avisar.'}`,
      explanation: 'El envío se repite automáticamente. Mientras tanto, consulta «Pendiente» en el panel y revisa la configuración del correo.',
      // Con la última: si llega otra mientras el correo sigue sin funcionar, se vuelve a avisar.
      dedupeKey: claveAlerta(a.familia, a.ids[a.ids.length - 1]),
    });
  }
  return false;
}

/** Solo para pruebas: olvida las esperas, como un reinicio. */
export function _reiniciarAvisos(): void {
  fallos.clear();
}
