/**
 * Avisos a la administración que no se pueden perder: una petición de un
 * cliente, una respuesta que llega a un buzón o cualquier otro (`notifyAdmin`).
 *
 * Lo que falta por avisar se guarda en la base (`aviso_at` vacío en su fila, o
 * el correo entero en `avisosporenviar.ts`), y no en memoria: un reinicio o un
 * correo caído no lo borran. Quien llama elige las filas, y las marca solo si
 * esto devuelve `true`. Si el correo no sale:
 *
 * - se avisa una vez por los demás canales (Telegram, Discord…), sin ningún dato
 *   del cliente, porque esos canales son de terceros;
 * - la alerta queda abierta en el panel hasta que el correo sale o ya no hace
 *   falta;
 * - se repite en las pasadas del planificador, cada vez con más espera.
 */
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { CorreoAviso, avisosPorEnviar, claveDeEnvio, quitarAvisos } from './avisosporenviar';
import { adminNotifyEmail, canSendMail, sendBrandMail } from './brandmail';
import { negocioAll, resolveAlertsByDedupe } from './db';
import { channelsConfigured } from './notify';
import { skywayPublicUrl } from './sso';

export type FamiliaAviso = 'solicitudes' | 'respuestas' | 'avisos';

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
  correo: CorreoAviso;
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
    const res = await sendBrandMail({ ...a.correo, to, kind: 'admin_notice', internal: true, soloSkyway: a.soloSkyway, idempotencyKey: claveDeEnvio(a.familia, to, a.ids, a.correo) });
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

/** Títulos que caben en el correo que junta varios; el resto se cuenta. */
const TITULOS_POR_CORREO = 20;
let repasando = false;

/**
 * Los avisos de `notifyAdmin` que no salieron a la primera. Uno sale tal cual;
 * varios, juntos en un correo: tras horas sin servidor de correo no llegan
 * decenas a la vez. La llama el planificador; nunca lanza.
 */
export async function avisosTick(ahora = Date.now()): Promise<void> {
  if (repasando || !tocaAvisar('avisos', ahora)) return;
  repasando = true;
  try {
    const filas = avisosPorEnviar(ahora);
    if (filas.length === 0) return avisoResuelto('avisos');
    const ids = filas.map((f) => f.id);
    const panel = skywayPublicUrl();
    const correo: CorreoAviso =
      filas.length === 1
        ? filas[0].correo
        : {
            subject: `${filas.length} avisos que no se pudieron enviar`,
            heading: `${filas.length} avisos que no se pudieron enviar`,
            preheader: 'El envío de correo no estaba disponible cuando se generaron los avisos.',
            paragraphs: [
              'El envío de correo no estaba disponible cuando se generaron estos avisos:',
              ...filas.slice(0, TITULOS_POR_CORREO).map((f) => `· ${f.correo.subject}`),
              ...(filas.length > TITULOS_POR_CORREO ? [`Y ${filas.length - TITULOS_POR_CORREO} más.`] : []),
              'Consulta los detalles en las alertas del panel.',
            ],
            action: panel ? { label: 'Ver las alertas', url: `${panel}/alerts` } : undefined,
          };
    const enviado = await avisarSeguro({
      familia: 'avisos',
      ids,
      correo,
      sinCorreo: {
        titulo: filas.length === 1 ? 'Hay un aviso sin enviar' : `Hay ${filas.length} avisos sin enviar`,
        mensaje: 'Consulta las alertas del panel.',
      },
      accionFallo: 'brand_mail_failed',
      soloSkyway: filas.length === 1 ? correo.soloSkyway : filas.every((f) => f.correo.soloSkyway),
      ahora,
    });
    if (enviado) quitarAvisos(ids);
  } catch (err) {
    console.warn(`[avisos] no se han podido repetir los avisos sin enviar: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    repasando = false;
  }
}

/** Solo para pruebas: olvida las esperas, como un reinicio. */
export function _reiniciarAvisos(): void {
  fallos.clear();
}
