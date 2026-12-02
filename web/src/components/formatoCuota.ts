/*
 * Formato de las cifras de cuota en la calculadora, el ajuste según uso y la
 * estimación del periodo. Esas pantallas enseñan junto a cada número la frase
 * del servidor que lo explica («3,3 GB × 1,25 de margen = 4,1 GB»), escrita con
 * coma decimal; `fmtMb` usa punto, y la misma cifra se leía de dos formas en
 * la misma tarjeta.
 */

const NUM = new Intl.NumberFormat('es', { maximumFractionDigits: 2 });
const NUM1 = new Intl.NumberFormat('es', { maximumFractionDigits: 1 });

export const fmtNum = (n: number): string => NUM.format(n);

export const fmtNucleos = (n: number): string => `${NUM.format(n)} ${n === 1 ? 'núcleo' : 'núcleos'}`;

/** Memoria o disco a partir de MB: en GB desde 1 GB, como los textos del servidor. */
export function fmtCapacidad(mb: number): string {
  if (mb >= 1024) return `${NUM1.format(mb / 1024)} GB`;
  return `${NUM.format(Math.round(mb))} MB`;
}
