/** Fin del contrato, copia y supresión de los datos de una cuenta: lo que decide la pestaña «Datos» (`supresion.ts` del servidor). */
import type { EstadoOfertas } from './types';
import { fmtDate } from './utils';

export interface Exportacion {
  id: string;
  estado: 'preparando' | 'lista' | 'error' | 'caducada';
  motivo: string | null;
  bytes: number | null;
  pedidaEn: number;
  caduca: number | null;
}

export interface Supresion {
  estado: 'pendiente' | 'hecha';
  motivo: string | null;
  pasos: { correo?: { hecho: boolean }; proyectos?: { hecho: boolean }; datos?: { hecho: boolean } };
  deuda: boolean;
  anonimizada: boolean;
  pedidaEn: number;
  hechaEn: number | null;
  certificadoEn: number | null;
  /** Hecha y con el certificado sin enviar. */
  certificadoEnEspera: boolean;
  /** Cuándo se comprobó que los datos ya no están en ningún fichero, y qué falta si no. */
  borradoRealEn: number | null;
  borradoRealFalta: string | null;
  cobroCerradoEn: number | null;
  /** Ficha del cliente en Stripe; null si no tenía. */
  stripe: { eliminada: boolean; motivo: string | null } | null;
}

export interface EstadoDatos {
  finContrato: number | null;
  descargaHasta: number | null;
  deuda: boolean;
  /** Documentos archivados que no prueban un contrato ni un pago: se borran al suprimir. */
  archivadosQueSeBorran: number;
  supresion: Supresion | null;
}

export const SIN_INFORMAR: EstadoOfertas = { state: 'sin_informar', at: null };

export const ESTADO_OFERTAS = {
  informado: { tone: 'ok', label: 'Informado' },
  sin_ofertas: { tone: 'warn', label: 'Sin ofertas' },
  sin_informar: { tone: 'neutral', label: 'Sin informar' },
} as const;

/** Si se le pueden recomendar otros servicios, en una frase. */
export function textoOfertas({ state, at }: EstadoOfertas): string {
  if (state === 'sin_ofertas' && at !== null) return `El cliente pidió el ${fmtDate(at)} no recibir recomendaciones de otros servicios.`;
  if (state === 'informado' && at !== null) return `Informamos al cliente el ${fmtDate(at)}, así que podemos recomendarle otros servicios.`;
  return 'Todavía no hemos informado al cliente. Solo podemos recomendarle otros servicios si pregunta.';
}

export type Via = 'correo_cuenta' | 'sesion_cliente' | 'fin_contrato';

/** Durante el plazo de descarga solo se suprime si lo pide el cliente: «fin del plazo» no se ofrece. */
export function viasPosibles(e: EstadoDatos, ahora = Date.now()): { key: Via; label: string }[] {
  const vias: { key: Via; label: string }[] = [
    { key: 'correo_cuenta', label: 'El cliente, desde el correo de la cuenta' },
    { key: 'sesion_cliente', label: 'El cliente, con su sesión iniciada' },
  ];
  if (e.descargaHasta !== null && ahora >= e.descargaHasta) vias.unshift({ key: 'fin_contrato', label: 'Ha terminado el plazo de descarga' });
  return vias;
}

/** La renuncia a la copia solo hace falta mientras el cliente aún puede descargarla. */
export function pideRenuncia(e: EstadoDatos, ahora = Date.now()): boolean {
  return e.descargaHasta !== null && ahora < e.descargaHasta;
}

export function pasosDe(s: Supresion): { label: string; hecho: boolean }[] {
  return [
    { label: 'Correo', hecho: !!s.pasos.correo?.hecho },
    { label: 'Proyectos', hecho: !!s.pasos.proyectos?.hecho },
    { label: 'Datos personales', hecho: !!s.pasos.datos?.hecho },
  ];
}

/** Qué se conserva después: lo mismo que dice el certificado del cliente. */
export function queQueda(s: Supresion): string {
  if (s.deuda && !s.cobroCerradoEn) return 'Se conservan las facturas y, bloqueados, los datos necesarios para cobrar el importe pendiente.';
  return s.anonimizada ? 'Se conservan las facturas y la prueba del contrato durante los plazos legales.' : 'La cuenta se ha eliminado.';
}

/** Lo borrado sigue un tiempo en los ficheros del servicio: el certificado espera a que ya no esté. */
export function textoBorradoReal(s: Supresion): string | null {
  if (s.estado !== 'hecha' || !s.certificadoEnEspera) return null;
  if (s.borradoRealEn) return `Desde el ${fmtDate(s.borradoRealEn)}, los datos ya no están en ningún fichero del servicio.`;
  return s.borradoRealFalta ? `El certificado espera al borrado completo. ${s.borradoRealFalta}` : null;
}

/** Ficha de Stripe: se elimina aparte, cuando no queda ningún pago pendiente. */
export function textoStripe(s: Supresion): string | null {
  if (s.estado !== 'hecha' || !s.stripe) return null;
  if (s.stripe.eliminada) return 'La ficha del cliente en Stripe se ha eliminado. El historial de pagos se conserva 6 años.';
  return `La ficha del cliente en Stripe está pendiente de eliminar. ${s.stripe.motivo ?? ''} Skyway lo vuelve a intentar cada hora.`.replace(/ {2,}/g, ' ');
}

/** Aviso antes de confirmar: qué documentos archivados se van a borrar. */
export function avisoArchivados(n: number): string | null {
  if (n <= 0) return null;
  const cuantos = n === 1 ? 'Se elimina también 1 documento archivado que no prueba' : `Se eliminan también ${n} documentos archivados que no prueban`;
  return `${cuantos} un contrato ni un pago. Si hay que conservar alguno, súbelo antes con el tipo que le corresponde (por ejemplo, «Factura o justificante de pago»).`;
}

export function textoFin(e: EstadoDatos): string {
  if (e.finContrato === null) return 'El contrato sigue activo.';
  const fin = `Contrato terminado el ${fmtDate(e.finContrato)}.`;
  return e.descargaHasta === null ? fin : `${fin} Plazo de descarga del cliente: hasta el ${fmtDate(e.descargaHasta)}.`;
}
