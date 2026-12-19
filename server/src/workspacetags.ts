/**
 * Etiquetas de una cuenta: la clasificación libre que lleva el operador
 * (sector, tipo de cliente, origen…) para filtrar su lista de clientes. Son
 * internas, como las notas: el cliente nunca las ve.
 *
 * Se guardan como una lista JSON en `workspaces.tags`, ya normalizadas: una
 * línea, sin comas (son el separador al escribirlas), sin repetidas aunque
 * cambien las mayúsculas o las tildes, y con un tope de número y de longitud.
 */
export const MAX_TAGS = 10;
export const MAX_TAG_LENGTH = 30;

/** Clave para comparar dos etiquetas: «Hostelería» y «hosteleria» son la misma. */
const clave = (t: string): string =>
  t
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

/** Limpia y deduplica una lista de etiquetas; conserva el orden y la primera grafía de cada una. */
export function normalizeTags(input: readonly unknown[] | null | undefined): string[] {
  const vistas = new Set<string>();
  const tags: string[] = [];
  for (const valor of input ?? []) {
    if (typeof valor !== 'string') continue;
    const t = valor
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f,]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_TAG_LENGTH)
      .trim();
    if (!t || vistas.has(clave(t))) continue;
    vistas.add(clave(t));
    tags.push(t);
    if (tags.length === MAX_TAGS) break;
  }
  return tags;
}

/** Las etiquetas guardadas de una cuenta. Un valor ilegible es «sin etiquetas», nunca un error. */
export function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const lista: unknown = JSON.parse(raw);
    return Array.isArray(lista) ? normalizeTags(lista) : [];
  } catch {
    return [];
  }
}
