/*
 * Códigos de recuperación de la cuenta Nubimio en el navegador: cómo se
 * escribe el código tecleado y el fichero que se descarga al generarlos. La
 * comprobación de verdad la hace el servidor; aquí solo se evita enviar algo
 * que no puede ser un código.
 */

/** Códigos que genera el servidor cada vez. */
export const TOTAL_CODIGOS = 8;

export const NOMBRE_FICHERO_CODIGOS = 'codigos-recuperacion-nubimio.txt';

/**
 * Normaliza lo que se teclea o se pega: mayúsculas, sin espacios ni guiones,
 * y en grupos de cuatro (`XXXX-XXXX-XXXX-XXXX`) cuando tiene la longitud de
 * un código. Así da igual si se copió con guiones, sin ellos o con espacios.
 */
export function normalizarCodigo(entrada: string): string {
  const limpio = entrada.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return limpio.length === 16 ? (limpio.match(/.{4}/g) ?? []).join('-') : limpio;
}

/** Si lo tecleado tiene la forma de un código (16 letras o cifras). */
export function codigoCompleto(entrada: string): boolean {
  return /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/.test(normalizarCodigo(entrada));
}

/** Con 2 o menos conviene generar otros antes de quedarse sin ninguno. */
export function quedanPocos(restantes: number): boolean {
  return restantes <= 2;
}

/** Contenido del fichero `.txt`: una línea de cabecera y un código por línea. */
export function contenidoFicheroCodigos(codigos: string[], fecha: string): string {
  return [`Códigos de recuperación de la cuenta Nubimio (generados el ${fecha}). Cada código solo se puede usar una vez.`, '', ...codigos, ''].join('\n');
}
