import { ContainerState, DeploymentStatus } from '../types';
import { serviceStatus } from '../utils';

/**
 * El estado de una web dicho para quien no sabe qué es un contenedor ni un
 * despliegue: pocas palabras («En línea», «Publicando…», «Sin publicar»,
 * «En pausa», «Con incidencia») y un aviso cuando hay algo que hacer.
 */

export type Tono = 'ok' | 'curso' | 'mal' | 'neutro';

export interface EstadoAmable {
  texto: string;
  tono: Tono;
}

/** Qué hay que decirle a la persona, además del estado. */
export type AvisoWeb = 'publicando' | 'fallo' | 'cambios' | 'pausa' | 'caida' | null;

const EN_CURSO: readonly DeploymentStatus[] = ['queued', 'building', 'deploying'];

export function enCurso(status: DeploymentStatus | null | undefined): boolean {
  return !!status && EN_CURSO.includes(status);
}

const EN_LINEA: EstadoAmable = { texto: 'En línea', tono: 'ok' };
const PUBLICANDO: EstadoAmable = { texto: 'Publicando…', tono: 'curso' };
const SIN_PUBLICAR: EstadoAmable = { texto: 'Sin publicar', tono: 'neutro' };
const EN_PAUSA: EstadoAmable = { texto: 'En pausa', tono: 'neutro' };
const NO_PUBLICADA: EstadoAmable = { texto: 'No publicada', tono: 'mal' };
const CON_INCIDENCIA: EstadoAmable = { texto: 'Con incidencia', tono: 'mal' };

/**
 * Se ha caído sola: ni la paró una persona ni terminó sin error. «En pausa» (gris)
 * es solo para la que se detuvo a propósito. Sin código de salida no se sabe, y no
 * se afirma que haya fallado.
 */
function seHaCaido(state: ContainerState, stoppedAt?: number | null, exitCode?: number | null): boolean {
  if (state !== 'dead' && exitCode == null) return false;
  return serviceStatus(state, { stoppedAt, exitCode }).kind === 'down';
}

/**
 * Estado y aviso de una web. `publicada`: tiene alguna publicación correcta;
 * `pendiente`: lo que hay subido no es lo que está en línea.
 */
export function estadoDeWeb(datos: {
  state: ContainerState;
  ultimo: DeploymentStatus | null | undefined;
  publicada: boolean;
  pendiente?: boolean;
  programada?: boolean;
  stoppedAt?: number | null;
  exitCode?: number | null;
}): { estado: EstadoAmable; aviso: AvisoWeb } {
  const enMarcha = datos.state === 'running' || datos.state === 'restarting';
  if (enCurso(datos.ultimo) || datos.programada) {
    return { estado: enMarcha ? EN_LINEA : PUBLICANDO, aviso: 'publicando' };
  }
  // El último intento falló y lo subido sigue sin estar en línea.
  const fallo = datos.ultimo === 'failed' && (datos.pendiente ?? true);
  if (enMarcha) return { estado: EN_LINEA, aviso: fallo ? 'fallo' : datos.pendiente ? 'cambios' : null };
  if (!datos.publicada) return { estado: fallo ? NO_PUBLICADA : SIN_PUBLICAR, aviso: fallo ? 'fallo' : null };
  if (fallo) return { estado: NO_PUBLICADA, aviso: 'fallo' };
  if (seHaCaido(datos.state, datos.stoppedAt, datos.exitCode)) return { estado: CON_INCIDENCIA, aviso: 'caida' };
  return { estado: EN_PAUSA, aviso: 'pausa' };
}

/** Estado para la lista, con lo poco que trae cada tarjeta. */
export function estadoDeLista(site: {
  state: ContainerState;
  lastDeploy: { status: DeploymentStatus } | null;
  stoppedAt?: number | null;
  exitCode?: number | null;
}): EstadoAmable {
  const ultimo = site.lastDeploy?.status ?? null;
  if (site.state === 'running' || site.state === 'restarting') return EN_LINEA;
  if (enCurso(ultimo)) return PUBLICANDO;
  if (ultimo === 'failed') return NO_PUBLICADA;
  if (!ultimo || site.state === 'not_created') return SIN_PUBLICAR;
  return seHaCaido(site.state, site.stoppedAt, site.exitCode) ? CON_INCIDENCIA : EN_PAUSA;
}

/** Dirección con la que se abre la web. */
export function urlDe(dominio: string, tls: boolean): string {
  return `${tls ? 'https' : 'http'}://${dominio}`;
}

/** Misma normalización que el servidor, para enseñar la dirección que tendrá la web. */
export function slugDe(valor: string): string {
  return valor
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
}

/** «hoy a las 10:32», «ayer a las 18:05», «12 de marzo a las 9:00». */
export function fechaAmable(ts: number, ahora: number = Date.now()): string {
  const d = new Date(ts);
  const hora = d.toLocaleTimeString('es-ES', { hour: 'numeric', minute: '2-digit' });
  const dia = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diferencia = Math.round((dia(new Date(ahora)) - dia(d)) / 86_400_000);
  if (diferencia === 0) return `hoy a las ${hora}`;
  if (diferencia === 1) return `ayer a las ${hora}`;
  return `${d.toLocaleDateString('es-ES', { day: 'numeric', month: 'long' })} a las ${hora}`;
}
