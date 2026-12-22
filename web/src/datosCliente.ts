/** Fin del contrato, copia y supresión de los datos de una cuenta: lo que decide la pestaña «Datos» (`supresion.ts` del servidor). */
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
  cobroCerradoEn: number | null;
}

export interface EstadoDatos {
  finContrato: number | null;
  descargaHasta: number | null;
  deuda: boolean;
  supresion: Supresion | null;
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

export function textoFin(e: EstadoDatos): string {
  if (e.finContrato === null) return 'El contrato sigue activo.';
  const fin = `Contrato terminado el ${fmtDate(e.finContrato)}.`;
  return e.descargaHasta === null ? fin : `${fin} Plazo de descarga del cliente: hasta el ${fmtDate(e.descargaHasta)}.`;
}
