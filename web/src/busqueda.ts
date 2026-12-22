// La búsqueda de las listas que ya están cargadas en el navegador.

/** Minúsculas y sin tildes: «garcia» encuentra «García». */
export function normalizar(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/** Si una fila tiene todas las palabras buscadas, en cualquier orden y en cualquiera de sus campos. */
export function coincide(campos: readonly (string | null | undefined)[], texto: string): boolean {
  const palabras = normalizar(texto).split(/\s+/).filter(Boolean);
  if (palabras.length === 0) return true;
  const pajar = normalizar(campos.filter(Boolean).join('\n'));
  return palabras.every((p) => pajar.includes(p));
}
