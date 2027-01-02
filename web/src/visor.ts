/**
 * Qué se puede enseñar en el visor. Los archivos los sube el usuario o su web: el tipo sale solo de
 * los primeros bytes, y SVG, HTML y PDF nunca se pintan (bajan como descarga).
 */
export const TOPE_VISTA_BYTES = 20 * 1024 * 1024;

/** Por el nombre solo se decide si se ofrece «Ver»; lo que de verdad es lo dice `tipoDeImagen`. */
export const pareceImagen = (nombre: string) => /\.(jpe?g|png|webp|gif)$/i.test(nombre);

export function tipoDeImagen(b: Uint8Array): 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' | null {
  const empieza = (firma: number[], desde = 0) => firma.every((v, i) => b[desde + i] === v);
  if (empieza([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (empieza([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (empieza([0x52, 0x49, 0x46, 0x46]) && empieza([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  if (empieza([0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  return null;
}
