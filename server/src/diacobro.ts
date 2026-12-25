/** Las diez de la mañana del primer día en que ese instante ya ha pasado. */
export function diaDeCobro(ms: number): number {
  const d = new Date(ms);
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 10).getTime();
  return t >= ms ? t : new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 10).getTime();
}
