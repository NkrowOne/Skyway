/**
 * Un uso alto de CPU o de memoria, visto en el tiempo. Una lectura suelta no
 * dice nada: para avisar tiene que llevar un rato alta y, para darla por
 * resuelta, el mismo rato normal. Así una carga que ronda el umbral es un solo
 * aviso y no uno cada pocos minutos.
 */
export interface Medida {
  altaDesde: number | null;
  normalDesde: number | null;
}

export const medidaNueva = (): Medida => ({ altaDesde: null, normalDesde: null });

export function anotarMedida(m: Medida, alta: boolean, ahora: number): void {
  if (alta) {
    m.altaDesde ??= ahora;
    m.normalDesde = null;
  } else {
    m.normalDesde ??= ahora;
    m.altaDesde = null;
  }
}

/**
 * Lo que dicen las réplicas de un servicio, que comparten alerta: basta una que
 * lleve alta `sostenidoMs` para avisar y hacen falta todas normales para
 * cerrarla. `null` mientras no se sepa.
 */
export function veredicto(medidas: readonly Medida[], ahora: number, sostenidoMs: number): 'alta' | 'normal' | null {
  const lleva = (desde: number | null): boolean => desde !== null && ahora - desde >= sostenidoMs;
  if (medidas.some((m) => lleva(m.altaDesde))) return 'alta';
  return medidas.length > 0 && medidas.every((m) => lleva(m.normalDesde)) ? 'normal' : null;
}
