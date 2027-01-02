/**
 * Días del calendario en `Europe/Madrid`, sea cual sea la zona del servidor.
 *
 * Una factura emitida el 1 de abril a las 00:30 es de abril: en UTC saldría con
 * fecha del 31 de marzo y cambiaría de trimestre. Todo lo que decide un día, un
 * trimestre o un año fiscal pasa por aquí.
 */
const DIA_MADRID = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' });
const HORA_MS = 3_600_000;

/** El día en Madrid, AAAA-MM-DD. */
export const diaMadrid = (ms: number): string => DIA_MADRID.format(ms);

const DIA_Y_HORA = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid', dateStyle: 'short', timeStyle: 'medium' });

/** El día y la hora en Madrid, AAAA-MM-DD hh:mm:ss: se ordena como texto. */
export const diaYHoraMadrid = (ms: number): string => DIA_Y_HORA.format(ms);

const FECHA_LARGA = new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', dateStyle: 'long' });

/** «12 de enero de 2027», para un texto. */
export const fechaLargaMadrid = (ms: number): string => FECHA_LARGA.format(ms);

const FECHA_Y_HORA = new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

/** «12 de enero a las 09:05», para un texto. */
export const fechaYHoraMadrid = (ms: number): string => FECHA_Y_HORA.format(ms);

export const anioMadrid = (ms: number): number => Number(diaMadrid(ms).slice(0, 4));

/** El instante en que empieza ese día en Madrid. `mes`, de 1 a 12. */
export function inicioDiaMadrid(anio: number, mes: number, dia: number): number {
  const utc = Date.UTC(anio, mes - 1, dia);
  // En verano Madrid va dos horas por delante; en invierno, una. El cambio de hora nunca es a medianoche.
  const verano = utc - 2 * HORA_MS;
  return diaMadrid(verano) === diaMadrid(utc) ? verano : utc - HORA_MS;
}

/** El instante en que empieza en Madrid el mes de ese momento. */
export function inicioMesMadrid(ms: number): number {
  const [anio, mes] = diaMadrid(ms).split('-').map(Number);
  return inicioDiaMadrid(anio, mes, 1);
}

export type Trimestre = 1 | 2 | 3 | 4;
/** Trimestre natural de un día AAAA-MM-DD. */
export const trimestreDe = (dia: string): Trimestre => (Math.floor((Number(dia.slice(5, 7)) - 1) / 3) + 1) as Trimestre;
/** Último día de un trimestre, AAAA-MM-DD. */
export const finDeTrimestre = (anio: number, t: Trimestre): string => `${anio}-${['03-31', '06-30', '09-30', '12-31'][t - 1]}`;
