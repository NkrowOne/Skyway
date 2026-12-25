/**
 * Las incidencias del correo, en los avisos de Skyway.
 *
 * Mailway detecta que su motor no responde, que la IP está en una lista negra,
 * que un dominio ha perdido su DNS o que su actualización se ha deshecho, pero
 * solo lo envía si en su panel hay un canal configurado: sin él, nadie se entera
 * hasta que lo abre. Los canales ya están aquí, así que Skyway lee las abiertas y
 * mantiene un aviso por cada una, que se cierra cuando Mailway cierra la suya.
 * Mailway no llama a Skyway: es Skyway quien pregunta.
 *
 * De la incidencia de un cliente solo viaja su título: el detalle puede nombrar a
 * personas y se ve en Mailway. Ninguna dirección de correo sale de aquí.
 */
import { avisarResuelto, fireAlert } from './alerts';
import { getSetting, negocioAll, resolveAlertsByDedupe } from './db';
import { siActivo } from './esperavigia';
import { mailwayConfigured, mailwayFetch } from './mailway';
import { AlertSeverity } from './types';

const TIPO = 'correo_incidencia';
const CADA_MS = 2 * 60_000;
/** Un corte más breve que esto (reiniciar el motor al actualizarlo) no es una incidencia. */
const MARGEN_MS = 2 * 60_000;
/** Lo que ya llevaba más de un día abierto al verlo por primera vez se enseña, pero no se envía a los canales. */
const ANTIGUA_MS = 24 * 3_600_000;
/** Cuántas se envían a los canales en una pasada: un fallo general abre una por dominio y serían cientos de mensajes. */
const MAX_ENVIOS = 5;
/** Mailway devuelve como mucho estas: con la lista llena puede faltar alguna que sigue abierta. */
const MAX_LISTA = 200;
/** La misma incidencia no se avisa dos veces aunque una persona cierre aquí su aviso. */
const NUNCA_MS = 10 * 365 * 24 * 3_600_000;
/** Sin poder leerlas durante este tiempo, se avisa: el silencio parecería que todo va bien. */
const SIN_LEER_MS = 3_600_000;
const SIN_LEER = 'correo:incidencias:sin-leer';
const MAX_TEXTO = 600;
/** El reemplazo de direcciones se encarece con el cuadrado del texto: se recorta antes de buscarlas. */
const MAX_LEIDO = 5000;

interface Incidencia {
  id: number;
  severity: AlertSeverity;
  clientId: string | null;
  title: string;
  message: string;
  remedy: string;
  createdAt: number;
}

/** La fecha va en la clave: un Mailway restaurado o reinstalado vuelve a usar los mismos números. */
const claveDe = (i: Incidencia): string => `correo:incidencia:${i.id}:${i.createdAt}`;

const sinDirecciones = (texto: unknown): string =>
  (typeof texto === 'string' ? texto : '').slice(0, MAX_LEIDO).replace(/[^\s«»"'`(),:;<>]+@[^\s«»"'`(),:;<>]+[^\s«»"'`(),:;<>.]/g, 'un buzón').trim().slice(0, MAX_TEXTO);

/** Lo que no tenga la forma esperada se descarta. Las informativas no son un problema: se quedan en Mailway. */
function esIncidencia(x: unknown): x is Incidencia {
  const i = x as Partial<Incidencia> | null;
  return !!i && Number.isSafeInteger(i.id) && Number.isFinite(i.createdAt) && typeof i.title === 'string' && i.title !== '' && (i.severity === 'critical' || i.severity === 'warning');
}

const abiertas = (): { dedupe_key: string; severity: AlertSeverity; title: string }[] =>
  negocioAll('SELECT dedupe_key, severity, title FROM alerts WHERE type = ? AND dedupe_key <> ? AND resolved_at IS NULL', TIPO, SIN_LEER);

/** Desde cuándo falla la lectura; null si la última ha ido bien. */
let sinLeerDesde: number | null = null;

export async function leerIncidenciasCorreo(ahora = Date.now()): Promise<void> {
  // Con `mailway.cuenta` en «no», este Skyway solo cuida el servidor del correo: las incidencias las avisa el principal.
  if (!mailwayConfigured() || getSetting('mailway.cuenta') === 'no') {
    // Sin correo que vigilar, tampoco hay forma de saber cómo acabó lo que siga abierto.
    sinLeerDesde = null;
    for (const clave of [SIN_LEER, ...abiertas().map((a) => a.dedupe_key)]) resolveAlertsByDedupe(clave);
    return;
  }
  let lista: unknown[];
  try {
    const { alerts } = await mailwayFetch<{ alerts?: unknown }>('/api/alerts');
    if (!Array.isArray(alerts)) throw new Error('respuesta sin la lista de avisos');
    lista = alerts;
  } catch {
    // Las abiertas se quedan como están: no saber no es estar bien.
    sinLeerDesde ??= ahora;
    if (ahora - sinLeerDesde >= SIN_LEER_MS) {
      fireAlert({
        severity: 'warning',
        type: TIPO,
        title: 'No se pueden leer las incidencias del correo',
        message: 'Mailway no responde a Skyway desde hace más de una hora. Hasta que se recupere la conexión, no recibirás avisos de fallos del correo.',
        explanation: 'Comprueba que puedes abrir el panel de Mailway y revisa la conexión en Ajustes → Correo (Mailway).',
        dedupeKey: SIN_LEER,
      });
    }
    return;
  }
  sinLeerDesde = null;
  resolveAlertsByDedupe(SIN_LEER);

  const actuales = lista.filter(esIncidencia);
  const siguen = new Set(actuales.map(claveDe));
  if (lista.length < MAX_LISTA) {
    for (const a of abiertas()) {
      if (siguen.has(a.dedupe_key)) continue;
      resolveAlertsByDedupe(a.dedupe_key);
      if (a.severity === 'critical') avisarResuelto(a.title);
    }
  }

  let envios = 0;
  const ya = new Set(abiertas().map((a) => a.dedupe_key));
  // Las críticas primero: si hay más de las que se envían, que no se quede fuera el motor parado.
  for (const i of actuales.sort((a, b) => Number(b.severity === 'critical') - Number(a.severity === 'critical') || a.createdAt - b.createdAt)) {
    if (ya.has(claveDe(i)) || ahora - i.createdAt < MARGEN_MS) continue;
    const quiet = ahora - i.createdAt > ANTIGUA_MS || envios >= MAX_ENVIOS;
    const nueva = fireAlert({
      severity: i.severity,
      type: TIPO,
      title: sinDirecciones(i.title),
      message: i.clientId ? 'Afecta al correo de un cliente. Consulta el detalle y la solución en Mailway, en «Avisos».' : sinDirecciones(i.message),
      explanation: (!i.clientId && sinDirecciones(i.remedy)) || null,
      dedupeKey: claveDe(i),
      repetirTrasMs: NUNCA_MS,
      quiet,
    });
    if (nueva && !quiet) envios++;
  }
}

let leyendo = false;

/** Cada dos minutos y en segundo plano; un servidor en espera no pregunta: ya lo hace el que trabaja. Un fallo no sale de aquí y se reintenta en la siguiente. */
export function iniciarIncidenciasCorreo(): void {
  setInterval(() => {
    if (leyendo) return;
    leyendo = true;
    void siActivo(() => leerIncidenciasCorreo())
      .catch(() => undefined)
      .finally(() => {
        leyendo = false;
      });
  }, CADA_MS).unref();
}
