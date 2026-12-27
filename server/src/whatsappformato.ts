/**
 * Cómo se escribe un mensaje de WhatsApp (Eduardo, 27-12-2026; docs/FUNCIONALIDAD.md §6.13): el
 * título en negrita, cada dato en su línea y un hueco entre bloques. Como norma, un emoji, delante del
 * título; ninguno en una baja, una queja, un problema o una factura vencida.
 */
export type Dato = [nombre: string, valor: string | null | undefined | false];

export const mensaje = (titulo: string, datos: Dato[], ...bloques: string[]): string =>
  [
    titulo,
    datos
      .filter(([, valor]) => !!valor)
      .map(([nombre, valor]) => `*${nombre}:* ${valor}`)
      .join('\n'),
    ...bloques,
  ]
    .filter(Boolean)
    .join('\n\n');
