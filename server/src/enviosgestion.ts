/**
 * Un formulario del panel de Nubimio vale una sola vez (§6.9.1).
 *
 * La web da a cada formulario un identificador y lo envía en `Idempotency-Key`.
 * Si la respuesta de Skyway se pierde o alguien pulsa dos veces, la web repite
 * la misma petición con el mismo identificador: sin esto, un cargo, una cuota o
 * una factura se crearían dos veces, y el cliente recibiría dos correos.
 *
 * - Repetida mientras la primera sigue en marcha: espera y recibe su respuesta.
 * - Repetida después: recibe la misma respuesta, sin volver a ejecutarse.
 * - Repetida cuando ya no se tiene la respuesta (pasaron 15 minutos o Skyway se
 *   reinició), o con otros datos: 409 `envio_ya_hecho`.
 * - Skyway se apagó a mitad, o respondió con un error no previsto: no se sabe
 *   qué llegó a guardarse. 409 `envio_dudoso`, para que lo compruebe una persona.
 * - Un rechazo (datos que corregir) o un servicio que no responde no cuentan: el
 *   formulario se corrige y se envía otra vez.
 *
 * En la base solo quedan dos hashes, el estado y la hora. Las respuestas, que
 * llevan datos de clientes, se guardan en memoria: así no hay otra copia que
 * suprimir con la cuenta.
 *
 * Solo con una clave `skg_` y solo en los POST: PUT, PATCH y DELETE dejan lo
 * mismo aunque se repitan. Sin la cabecera, todo funciona como antes.
 */
import crypto from 'crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { negocioGet, negocioRun } from './db';

/** Lo que dura un formulario abierto en una pestaña. Después, su identificador se olvida. */
const CONSERVA_MS = 7 * 86_400_000;
const RESPUESTA_MS = 15 * 60_000;
const MAX_RESPUESTAS = 200;
const MAX_RESPUESTA = 64 * 1024;
/** La web se cansa de esperar a los 25 s: más no sirve de nada. */
const ESPERA_MS = 25_000;
const ID_RE = /^[A-Za-z0-9._-]{16,100}$/;

/** No guardan nada: se piden tantas veces como cambie el formulario. */
const SOLO_CALCULAN: ReadonlySet<string> = new Set([
  '/api/quotes/preview',
  '/api/workspaces/:id/consumption/preview',
  '/api/requests/:id/vista',
  '/api/captacion-admin/respuestas/:id/vista',
]);

type Estado = 'en_curso' | 'hecho' | 'dudoso';
interface Respuesta {
  status: number;
  tipo: string | undefined;
  cuerpo: string | Buffer;
  at: number;
}
interface EnMarcha {
  clave: string;
  terminada: Promise<void>;
  terminar: () => void;
}

const enMarcha = new Map<string, EnMarcha>();
const porPeticion = new WeakMap<FastifyRequest, EnMarcha>();
/** Por orden de llegada: la primera es la más antigua. */
const respuestas = new Map<string, Respuesta>();

const sha256 = (texto: string): string => crypto.createHash('sha256').update(texto).digest('hex');

function rechazar(reply: FastifyReply, code: 'envio_ya_hecho' | 'envio_dudoso' | 'envio_en_curso', error: string): FastifyReply {
  return reply.code(409).send({ error, code });
}

function repetirRespuesta(reply: FastifyReply, r: Respuesta): FastifyReply {
  reply.code(r.status).header('Idempotent-Replayed', 'true');
  if (r.tipo) reply.header('content-type', r.tipo);
  return reply.send(r.cuerpo);
}

let ultimaLimpieza = 0;
/** Una vez por hora basta: son unas pocas filas por cada día de trabajo. */
function olvidarViejos(): void {
  const ahora = Date.now();
  if (ahora - ultimaLimpieza < 3_600_000) return;
  ultimaLimpieza = ahora;
  negocioRun('DELETE FROM gestion_envios WHERE at < ?', ahora - CONSERVA_MS);
}

/** Espera a que termine la primera, con un tope. Devuelve false si no ha terminado. */
async function esperar(primera: EnMarcha): Promise<boolean> {
  let reloj: NodeJS.Timeout | undefined;
  const tope = new Promise<false>((r) => {
    reloj = setTimeout(() => r(false), ESPERA_MS);
  });
  const terminada = await Promise.race([primera.terminada.then(() => true), tope]);
  clearTimeout(reloj);
  return terminada;
}

/** Gancho `preValidation` de `app.ts`: con el cuerpo leído y antes de cualquier manejador. */
export async function admitirEnvio(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  const acceso = req.gestion;
  if (req.method !== 'POST' || !acceso?.user || SOLO_CALCULAN.has(req.routeOptions.url ?? '')) return;
  const id = req.headers['idempotency-key'];
  if (id === undefined) return;
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    return reply.code(400).send({ error: 'El identificador del envío no es válido.', code: 'envio_no_valido' });
  }
  const clave = sha256(JSON.stringify([acceso.key.id, acceso.user.id, id, req.url]));
  const cuerpo = sha256(JSON.stringify(req.body ?? null));

  for (;;) {
    const fila = negocioGet<{ cuerpo: string; estado: Estado }>('SELECT cuerpo, estado FROM gestion_envios WHERE clave = ?', clave);
    if (!fila) break;
    const primera = enMarcha.get(clave);
    if (primera) {
      if (!(await esperar(primera))) {
        return rechazar(reply, 'envio_en_curso', 'La acción sigue en curso. Espera unos instantes y comprueba el resultado.');
      }
      // Pudo rechazarse, y entonces esta es la buena: se mira otra vez desde el principio.
      continue;
    }
    if (fila.estado !== 'hecho') {
      return rechazar(reply, 'envio_dudoso', 'No se sabe si el envío anterior se completó. Comprueba el resultado antes de repetirlo.');
    }
    if (fila.cuerpo !== cuerpo) {
      return rechazar(reply, 'envio_ya_hecho', 'Este formulario ya se ha enviado con otros datos. Comprueba el resultado antes de repetirlo.');
    }
    const guardada = respuestas.get(clave);
    if (guardada && Date.now() - guardada.at < RESPUESTA_MS) return repetirRespuesta(reply, guardada);
    return rechazar(reply, 'envio_ya_hecho', 'Esta acción ya se ha completado. Comprueba el resultado antes de repetirla.');
  }

  olvidarViejos();
  negocioRun("INSERT INTO gestion_envios (clave, cuerpo, estado, at) VALUES (?, ?, 'en_curso', ?)", clave, cuerpo, Date.now());
  let terminar = (): void => undefined;
  const terminada = new Promise<void>((r) => {
    terminar = r;
  });
  const envio: EnMarcha = { clave, terminada, terminar };
  enMarcha.set(clave, envio);
  porPeticion.set(req, envio);
}

function recordar(clave: string, r: Respuesta): void {
  for (const [vieja, { at }] of respuestas) {
    if (respuestas.size < MAX_RESPUESTAS && r.at - at < RESPUESTA_MS) break;
    respuestas.delete(vieja);
  }
  respuestas.set(clave, r);
}

/**
 * Gancho `onSend` de `app.ts`: anota cómo ha terminado y suelta a quien esperaba.
 *
 * Sin promesas, a propósito: Fastify ejecuta el manejador si la respuesta de una
 * guarda (401, 403) aún no ha salido, y un gancho asíncrono la retrasa. Vale para
 * todos los `onSend` (`test/guardas-rutas.test.ts`).
 */
export function anotarEnvio(req: FastifyRequest, reply: FastifyReply, cuerpo: unknown, seguir: (err?: Error) => void): void {
  try {
    anotar(req, reply, cuerpo);
  } catch (err) {
    return seguir(err as Error);
  }
  seguir();
}

function anotar(req: FastifyRequest, reply: FastifyReply, cuerpo: unknown): void {
  const envio = porPeticion.get(req);
  if (!envio) return;
  porPeticion.delete(req);
  const { statusCode } = reply;
  try {
    if (statusCode < 400) {
      negocioRun("UPDATE gestion_envios SET estado = 'hecho' WHERE clave = ?", envio.clave);
      const enviado = cuerpo ?? '';
      if ((typeof enviado === 'string' || Buffer.isBuffer(enviado)) && enviado.length <= MAX_RESPUESTA) {
        const tipo = reply.getHeader('content-type');
        recordar(envio.clave, { status: statusCode, tipo: typeof tipo === 'string' ? tipo : undefined, cuerpo: enviado, at: Date.now() });
      }
    } else if (statusCode === 500) {
      // Un error no previsto puede llegar después de guardar parte.
      negocioRun("UPDATE gestion_envios SET estado = 'dudoso' WHERE clave = ?", envio.clave);
    } else {
      negocioRun('DELETE FROM gestion_envios WHERE clave = ?', envio.clave);
    }
  } finally {
    enMarcha.delete(envio.clave);
    envio.terminar();
  }
}

/** Como tras un reinicio: se pierde lo que solo está en memoria (solo para las pruebas). */
export function olvidarEnviosEnMemoria(): void {
  enMarcha.clear();
  respuestas.clear();
  ultimaLimpieza = 0;
}
