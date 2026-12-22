/**
 * El orden de una lista que pagina el servidor. Cada lista tiene su tabla de
 * columnas (clave → expresión SQL fija): lo que llega de fuera solo elige una
 * clave, nunca escribe SQL. Lo vacío va siempre al final, en los dos sentidos.
 */
export const SENTIDOS = ['asc', 'desc'] as const;
export type Sentido = (typeof SENTIDOS)[number];

export const ordenSql = (columna: string, sentido: Sentido): string =>
  `(${columna} IS NULL OR ${columna} = ''), ${columna} ${sentido === 'asc' ? 'ASC' : 'DESC'}`;
