/**
 * Lo que tiene que seguir en marcha y Docker no vuelve a encender.
 *
 * El 23-12-2026 el servidor se reinició por unos parches y volvió bien, pero sin
 * Traefik: Docker lo tenía apuntado como parado a propósito y con `unless-stopped`
 * no lo arranca. Con todo lo demás en marcha, ninguna web, ni el panel, ni el
 * correo respondieron durante 2 horas y 18 minutos, y el aviso tampoco salió,
 * porque también pasa por Traefik.
 *
 * Skyway hace dos cosas, sin depender de por qué falta cada contenedor:
 *
 * - Al arrancar: compara con su propia parada. Lo que se paró a la vez que Skyway
 *   (el mismo reinicio) y no ha vuelto se enciende. Lo que llevaba parado de antes
 *   no se toca: alguien lo paró, o se trasladó a otro servidor.
 * - Siempre: si Traefik lleva parado más de `MARGEN_TRAEFIK_MS`, lo enciende. Sin
 *   él no hay ninguna web, así que nunca se queda parado mientras Skyway trabaja.
 *
 * Con el servidor en espera (`espera.ts`) o una restauración a medias no enciende
 * nada: ahí lo parado lo está a propósito.
 */
import os from 'node:os';
import type Docker from 'dockerode';
import { fireAlert } from './alerts';
import { auditSystem } from './audit';
import { leerEstadoCopias, operacionEnCurso } from './copiasexternas';
import { getService, resolveAlertsByDedupe } from './db';
import { dockerAvailable, dockerQuery } from './docker/client';
import { startContainer } from './docker/containers';
import { enOtroServidor } from './enotroservidor';
import { enEspera } from './espera';
import { correoEnOtroServidor } from './mailway';
import { TRAEFIK_CONTAINER } from './redesborde';

/** Un apagado para los contenedores a la vez, pero cada uno tarda lo suyo (el motor de correo, hasta 2 minutos). */
export const MARGEN_PARADA_MS = 3 * 60_000;
/** Lo que se detiene después de esto ya no es del reinicio: lo ha parado alguien (el motor, en `mailway migrar-motor`). */
const MARGEN_VUELTA_MS = 60_000;
/** Una actualización o la restauración de los certificados paran Traefik unos segundos. */
export const MARGEN_TRAEFIK_MS = 45_000;
const REPASO_TRAEFIK_MS = 20_000;
/** Primero se deja a Docker que arranque lo suyo. La segunda pasada recoge lo que falló en la primera. */
const PASADAS_MS = [40_000, 3 * 60_000];
/** Con una copia en marcha se espera a que termine. */
const TRAS_COPIA_MS = 5 * 60_000;
const INTENTOS_TRAS_COPIA = 24;

const CLAVE_TRAEFIK = 'sistema:traefik-parado';
const CLAVE_REINICIO = 'sistema:tras-reinicio';
/** Los que Docker mantiene en marcha. Uno sin política («no») o que solo se repite si falla terminó porque quiso. */
const SIEMPRE_EN_MARCHA = new Set(['always', 'unless-stopped']);
const PARADO = new Set(['exited', 'created', 'dead']);

const textoError = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);
/** Docker escribe «0001-01-01T00:00:00Z» en un contenedor que nunca se ha parado. */
const instante = (fecha: string | undefined): number | null => {
  const ms = fecha ? Date.parse(fecha) : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
};

async function inspeccionar(nombre: string): Promise<Docker.ContainerInspectInfo | null> {
  try {
    return await dockerQuery.getContainer(nombre).inspect();
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  }
}

/** Cuándo se paró este Skyway y cuándo volvió; null si es un contenedor nuevo (una actualización) o no corre en Docker. */
async function reinicioPropio(): Promise<{ parada: number; vuelta: number } | null> {
  for (const nombre of [os.hostname(), 'skyway']) {
    const yo = await inspeccionar(nombre);
    if (!yo) continue;
    const parada = instante(yo.State.FinishedAt);
    return parada === null ? null : { parada, vuelta: instante(yo.State.StartedAt) ?? Date.now() };
  }
  return null;
}

/**
 * Lo que una operación de copias tiene parado a propósito. Una restauración que se
 * cortó sigue contando: sus datos están a medias y se termina repitiendo su orden.
 * Una copia que se cortó con el reinicio, no: lo que había parado tiene que volver.
 */
function operacionDeCopias(ahora = Date.now()): 'restauracion' | 'copia' | null {
  const estado = leerEstadoCopias();
  const enCurso = estado.valor?.enCurso;
  if (!enCurso || !operacionEnCurso(estado, ahora)) return null;
  if (enCurso.accion === 'restauracion') return 'restauracion';
  const arranqueDelServidor = ahora - os.uptime() * 1000;
  return (instante(enCurso.inicio ?? undefined) ?? ahora) > arranqueDelServidor ? 'copia' : null;
}

/** ¿Es algo que Skyway retira o arranca por su cuenta (copias de un despliegue, sondas), que una persona paró o que atiende otro servidor? */
function deOtroCamino(c: Docker.ContainerInfo): boolean {
  const nombre = (c.Names[0] ?? '').replace(/^\//, '');
  if (/--(?:next|prev)$/.test(nombre) || c.Labels?.['skyway.probe'] === 'true') return true;
  const id = c.Labels?.['skyway.service'];
  // Trasladado a otro servidor hace un momento (un corte durante la copia final): aquí no vuelve.
  if (!id) return nombre.startsWith('mailway-') && correoEnOtroServidor();
  const servicio = getService(id);
  return !servicio || servicio.stopped_at != null || enOtroServidor(servicio.project_id) !== null;
}

export interface Encendidos {
  encendidos: string[];
  errores: string[];
  /** Hay una copia en marcha: hay que volver a mirarlo cuando termine. */
  repetir?: true;
}

/**
 * Enciende lo que cayó con el último reinicio y no ha vuelto. Traefik, primero:
 * sin él no se llega a nada. Nunca lanza.
 */
export async function encenderLoQueFalta(): Promise<Encendidos> {
  const r: Encendidos = { encendidos: [], errores: [] };
  try {
    const reinicio = await reinicioPropio();
    if (!reinicio || enEspera()) return r;
    const copias = operacionDeCopias();
    if (copias) return copias === 'copia' ? { ...r, repetir: true } : r;
    const parados = (await dockerQuery.listContainers({ all: true })).filter((c) => PARADO.has(c.State) && !deOtroCamino(c));
    const nombres = parados.map((c) => (c.Names[0] ?? '').replace(/^\//, '')).filter(Boolean);
    nombres.sort((a, b) => Number(b === TRAEFIK_CONTAINER) - Number(a === TRAEFIK_CONTAINER) || a.localeCompare(b));
    for (const nombre of nombres) {
      const c = await inspeccionar(nombre);
      if (!c || !PARADO.has(c.State.Status) || !SIEMPRE_EN_MARCHA.has(c.HostConfig.RestartPolicy?.Name ?? '')) continue;
      const fin = instante(c.State.FinishedAt);
      if (fin === null || fin < reinicio.parada - MARGEN_PARADA_MS || fin > reinicio.vuelta + MARGEN_VUELTA_MS) continue;
      try {
        await startContainer(nombre);
        r.encendidos.push(nombre);
      } catch (err) {
        r.errores.push(`${nombre}: ${textoError(err)}`);
      }
    }
  } catch (err) {
    r.errores.push(textoError(err));
  }
  return r;
}

function avisarDeLoEncendido(r: Encendidos): void {
  if (r.encendidos.length > 0) auditSystem('contenedores_encendidos', `Tras el reinicio: ${r.encendidos.join(', ')}`);
  if (r.errores.length === 0 && r.encendidos.length === 0) return;
  const partes = [
    r.encendidos.length > 0 ? `Seguían parados y Skyway los ha encendido: ${r.encendidos.join(', ')}.` : '',
    r.errores.length > 0 ? `Siguen parados: ${r.errores.join('; ')}.` : '',
  ];
  fireAlert({
    severity: r.errores.length > 0 ? 'critical' : 'warning',
    type: 'tras_reinicio',
    title: r.errores.length > 0 ? 'Contenedores parados tras el reinicio' : 'Contenedores encendidos tras el reinicio',
    message: partes.filter(Boolean).join(' '),
    explanation: 'Docker no enciende un contenedor si consta como detenido de forma manual. Revisa sus registros con «docker logs <nombre>» y enciéndelo con «docker start <nombre>».',
    dedupeKey: CLAVE_REINICIO,
  });
  // Lo encendido ya está resuelto: queda en el historial, no como algo que hacer.
  if (r.errores.length === 0) resolveAlertsByDedupe(CLAVE_REINICIO);
}

let traefikFallando = false;

/** Un repaso de Traefik. Exportado para las pruebas: en marcha lo llama `iniciarTrasReinicio`. Nunca lanza. */
export async function repasarTraefik(ahora = Date.now()): Promise<'en marcha' | 'encendido' | 'esperar' | 'no arranca'> {
  try {
    if (!(await dockerAvailable())) return 'esperar';
    const c = await inspeccionar(TRAEFIK_CONTAINER);
    // Sin Traefik (otra entrada delante) no hay nada que vigilar.
    if (!c || !PARADO.has(c.State.Status)) {
      if (traefikFallando && c?.State.Running) {
        traefikFallando = false;
        resolveAlertsByDedupe(CLAVE_TRAEFIK);
      }
      return 'en marcha';
    }
    const desde = instante(c.State.FinishedAt) ?? instante(c.Created) ?? ahora;
    if (ahora - desde < MARGEN_TRAEFIK_MS || enEspera() || operacionDeCopias() === 'restauracion') return 'esperar';
    try {
      await startContainer(TRAEFIK_CONTAINER);
    } catch (err) {
      traefikFallando = true;
      fireAlert({
        severity: 'critical',
        type: 'traefik_parado',
        title: 'Traefik no arranca: ninguna web responde',
        message: `El contenedor «${TRAEFIK_CONTAINER}» está parado y no se ha podido encender: ${textoError(err)}`,
        explanation: `Traefik es la entrada de todas las webs, del panel y del correo web. Skyway intenta encenderlo cada ${REPASO_TRAEFIK_MS / 1000} segundos. Para ver el motivo, ejecuta en el servidor «docker logs --tail 50 ${TRAEFIK_CONTAINER}».`,
        dedupeKey: CLAVE_TRAEFIK,
      });
      return 'no arranca';
    }
    traefikFallando = false;
    const minutos = Math.max(1, Math.round((ahora - desde) / 60_000));
    auditSystem('traefik_encendido', `Llevaba parado ${minutos} min (código ${c.State.ExitCode})`);
    fireAlert({
      severity: 'warning',
      type: 'traefik_parado',
      title: 'Traefik estaba parado y se ha encendido',
      message: `Ninguna web ha respondido durante ${minutos === 1 ? 'un minuto' : `${minutos} minutos`}. Traefik se detuvo con el código de salida ${c.State.ExitCode}.`,
      explanation: `Skyway enciende Traefik si lleva parado más de ${MARGEN_TRAEFIK_MS / 1000} segundos. Para mantenerlo parado, detén antes Skyway. El motivo está en «docker logs ${TRAEFIK_CONTAINER}».`,
      dedupeKey: CLAVE_TRAEFIK,
    });
    resolveAlertsByDedupe(CLAVE_TRAEFIK);
    return 'encendido';
  } catch {
    return 'esperar'; // Docker no contesta: el siguiente repaso lo vuelve a mirar
  }
}

/** Arranca las dos vigilancias. Solo con Docker disponible. */
export function iniciarTrasReinicio(avisar: (msg: string) => void): void {
  const pasada = async (quedan: number): Promise<void> => {
    const r = await encenderLoQueFalta();
    if (r.repetir && quedan > 0) setTimeout(() => void pasada(quedan - 1), TRAS_COPIA_MS).unref();
    for (const e of r.errores) avisar(`Tras el reinicio: ${e}`);
    if (r.encendidos.length > 0) avisar(`Encendidos tras el reinicio: ${r.encendidos.join(', ')}`);
    avisarDeLoEncendido(r);
  };
  for (const espera of PASADAS_MS) setTimeout(() => void pasada(INTENTOS_TRAS_COPIA), espera).unref();
  let mirando = false;
  setInterval(() => {
    if (mirando) return;
    mirando = true;
    void repasarTraefik().finally(() => {
      mirando = false;
    });
  }, REPASO_TRAEFIK_MS).unref();
}
