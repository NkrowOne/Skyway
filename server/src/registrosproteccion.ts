/**
 * Los dos registros que Nubimio tiene que llevar aunque estén vacíos: las brechas
 * de datos (RGPD, art. 33.5) y las solicitudes de derechos (arts. 12 y 15 a 22).
 * Una entrada se completa después (medidas, respuesta), pero no se borra; quién
 * cambió qué queda en la actividad. No llevan el nombre de nadie: la referencia
 * de la cuenta o del correo basta para encontrar el resto.
 */
import crypto from 'node:crypto';
import { negocioAll, negocioGet, negocioRun } from './db';

export const CLASES_REGISTRO = ['brecha', 'derecho'] as const;
export type ClaseRegistro = (typeof CLASES_REGISTRO)[number];

export interface RegistroRow {
  id: string;
  clase: ClaseRegistro;
  fecha: string;
  hechos: string;
  efectos: string;
  medidas: string;
  cerrado: string | null;
  creado_por: string;
  created_at: number;
  updated_at: number;
}

export type DatosRegistro = Pick<RegistroRow, 'fecha' | 'hechos' | 'efectos' | 'medidas' | 'cerrado'>;

export const getRegistro = (id: string): RegistroRow | undefined => negocioGet<RegistroRow>('SELECT * FROM registros_proteccion WHERE id = ?', id);

export const listaRegistros = (clase: ClaseRegistro): RegistroRow[] =>
  negocioAll<RegistroRow>('SELECT * FROM registros_proteccion WHERE clase = ? ORDER BY fecha DESC, created_at DESC LIMIT 500', clase);

export function crearRegistro(clase: ClaseRegistro, d: DatosRegistro, quien: string): RegistroRow {
  const id = `reg_${crypto.randomBytes(10).toString('hex')}`;
  const at = Date.now();
  negocioRun(
    'INSERT INTO registros_proteccion (id, clase, fecha, hechos, efectos, medidas, cerrado, creado_por, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id, clase, d.fecha, d.hechos, d.efectos, d.medidas, d.cerrado, quien, at, at,
  );
  return getRegistro(id)!;
}

export function cambiarRegistro(id: string, d: DatosRegistro): RegistroRow {
  negocioRun('UPDATE registros_proteccion SET fecha = ?, hechos = ?, efectos = ?, medidas = ?, cerrado = ?, updated_at = ? WHERE id = ?', d.fecha, d.hechos, d.efectos, d.medidas, d.cerrado, Date.now(), id);
  return getRegistro(id)!;
}
