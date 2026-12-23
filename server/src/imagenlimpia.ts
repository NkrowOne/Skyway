/**
 * Comprueba una fotografía por su contenido y le quita los datos ocultos (lugar,
 * fecha, aparato, miniaturas, comentarios y lo que vaya detrás de la imagen) sin
 * volver a comprimirla: se copian solo las partes que hacen falta para pintarla.
 * De una fotografía JPEG se conserva la orientación, para que no salga girada.
 */
export type TipoImagen = 'image/jpeg' | 'image/png' | 'image/webp';
export const EXTENSION_IMAGEN: Record<TipoImagen, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** La imagen sin datos ocultos, o null si no es una JPEG, PNG o WebP completa. */
export function limpiarImagen(b: Buffer): { tipo: TipoImagen; datos: Buffer } | null {
  try {
    if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) return conTipo('image/jpeg', limpiarJpeg(b));
    if (b.length > 8 && b.subarray(0, 8).equals(FIRMA_PNG)) return conTipo('image/png', limpiarPng(b));
    if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return conTipo('image/webp', limpiarWebp(b));
  } catch (err) {
    // Un tamaño que se sale del fichero: está cortado o manipulado.
    if (!(err instanceof RangeError)) throw err;
  }
  return null;
}

/** Con más de un fotograma: se podría mostrar algo distinto de lo que se ve al abrirla. Recibe la salida de `limpiarImagen`. */
export function esAnimada({ tipo, datos: b }: { tipo: TipoImagen; datos: Buffer }): boolean {
  if (tipo === 'image/png') {
    for (let i = 8; i + 8 <= b.length; i += 12 + b.readUInt32BE(i)) if (['acTL', 'fcTL', 'fdAT'].includes(b.toString('latin1', i + 4, i + 8))) return true;
  } else if (tipo === 'image/webp') {
    for (let i = 12; i + 8 <= b.length; ) {
      if (['ANIM', 'ANMF'].includes(b.toString('latin1', i, i + 4))) return true;
      const largo = b.readUInt32LE(i + 4);
      i += 8 + largo + (largo % 2);
    }
  }
  return false;
}

/**
 * Ancho y alto, leídos en las cabeceras sin abrir la imagen; null si no es una
 * JPEG, PNG o WebP. Si el fichero dice varios, el mayor: es lo que ocuparía.
 */
export function medidasImagen(b: Buffer): { ancho: number; alto: number } | null {
  try {
    if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) return medidasJpeg(b);
    if (b.length > 8 && b.subarray(0, 8).equals(FIRMA_PNG) && b.toString('latin1', 12, 16) === 'IHDR') return conMedidas([[b.readUInt32BE(16), b.readUInt32BE(20)]]);
    if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return medidasWebp(b);
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
  }
  return null;
}

function conMedidas(lista: [number, number][]): { ancho: number; alto: number } | null {
  const ancho = Math.max(0, ...lista.map(([x]) => x));
  const alto = Math.max(0, ...lista.map(([, y]) => y));
  return ancho > 0 && alto > 0 ? { ancho, alto } : null;
}

function medidasJpeg(b: Buffer): { ancho: number; alto: number } | null {
  const lista: [number, number][] = [];
  let girada = false;
  for (let i = 2; b.readUInt8(i) === 0xff; ) {
    const marca = b.readUInt8(i + 1);
    if (marca === 0xff) {
      i++;
      continue;
    }
    if (marca === 0xd9) break;
    const fin = i + 2 + b.readUInt16BE(i + 2);
    // SOF0 a SOF15, sin las tablas (C4), la reserva (C8) ni la aritmética (CC).
    if (marca >= 0xc0 && marca <= 0xcf && marca !== 0xc4 && marca !== 0xc8 && marca !== 0xcc) lista.push([b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)]);
    if (marca === 0xe1 && b.toString('latin1', i + 4, i + 10) === 'Exif\0\0') girada = (orientacionExif(b.subarray(i + 10, fin)) ?? 1) >= 5;
    i = fin;
    if (marca === 0xda) while (!(b.readUInt8(i) === 0xff && b.readUInt8(i + 1) !== 0 && !(b[i + 1] >= 0xd0 && b[i + 1] <= 0xd7))) i++;
  }
  const m = conMedidas(lista);
  return m && girada ? { ancho: m.alto, alto: m.ancho } : m;
}

function medidasWebp(b: Buffer): { ancho: number; alto: number } | null {
  const lista: [number, number][] = [];
  const uno = (bloque: string, p: number) => {
    if (bloque === 'VP8X') lista.push([1 + b.readUIntLE(p + 4, 3), 1 + b.readUIntLE(p + 7, 3)]);
    else if (bloque === 'VP8 ') lista.push([b.readUInt16LE(p + 6) & 0x3fff, b.readUInt16LE(p + 8) & 0x3fff]);
    else if (bloque === 'VP8L') {
      const n = b.readUInt32LE(p + 1);
      lista.push([1 + (n & 0x3fff), 1 + ((n >>> 14) & 0x3fff)]);
    } else if (bloque === 'ANMF') lista.push([1 + b.readUIntLE(p + 6, 3), 1 + b.readUIntLE(p + 9, 3)]);
  };
  for (let i = 12; i + 8 <= b.length; ) {
    const largo = b.readUInt32LE(i + 4);
    uno(b.toString('latin1', i, i + 4), i + 8);
    i += 8 + largo + (largo % 2);
  }
  return conMedidas(lista);
}

const conTipo = (tipo: TipoImagen, datos: Buffer | null) => (datos ? { tipo, datos } : null);

// ---------- JPEG ----------

function limpiarJpeg(b: Buffer): Buffer | null {
  const trozos: Buffer[] = [];
  let orientacion = 1;
  let conImagen = false;
  let i = 2;
  for (;;) {
    if (b.readUInt8(i) !== 0xff) return null;
    while (b.readUInt8(i + 1) === 0xff) i++; // relleno permitido entre segmentos
    const marca = b.readUInt8(i + 1);
    if (marca === 0xd9) break;
    const largo = b.readUInt16BE(i + 2);
    const fin = i + 2 + largo;
    if (largo < 2 || fin > b.length) return null;
    const contenido = b.subarray(i + 4, fin);
    if (marca === 0xe1 && contenido.toString('latin1', 0, 6) === 'Exif\0\0') orientacion = orientacionExif(contenido.subarray(6)) ?? orientacion;
    if (hacefaltaJpeg(marca, contenido)) trozos.push(b.subarray(i, fin));
    i = fin;
    if (marca === 0xda) {
      conImagen = true;
      // Los datos de la imagen acaban en la primera marca que no es de relleno ni de reinicio.
      const inicio = i;
      while (!(b.readUInt8(i) === 0xff && b.readUInt8(i + 1) !== 0 && !(b[i + 1] >= 0xd0 && b[i + 1] <= 0xd7))) i++;
      trozos.push(b.subarray(inicio, i));
    }
  }
  if (!conImagen) return null;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), ...(orientacion > 1 ? [exifConOrientacion(orientacion)] : []), ...trozos, Buffer.from([0xff, 0xd9])]);
}

/** Todo menos los comentarios y los bloques de aplicación, salvo los que cambian el color. */
function hacefaltaJpeg(marca: number, contenido: Buffer): boolean {
  if (marca === 0xfe) return false;
  if (marca < 0xe0 || marca > 0xef) return true;
  const id = contenido.toString('latin1', 0, 12);
  return (marca === 0xe2 && id === 'ICC_PROFILE\0') || (marca === 0xee && id.startsWith('Adobe'));
}

function orientacionExif(tiff: Buffer): number | null {
  const orden = tiff.toString('latin1', 0, 2);
  if (orden !== 'II' && orden !== 'MM') return null;
  const u16 = (p: number) => (orden === 'II' ? tiff.readUInt16LE(p) : tiff.readUInt16BE(p));
  try {
    const ifd = orden === 'II' ? tiff.readUInt32LE(4) : tiff.readUInt32BE(4);
    for (let n = 0; n < u16(ifd); n++) {
      const p = ifd + 2 + n * 12;
      if (u16(p) === 0x0112) return u16(p + 8) >= 1 && u16(p + 8) <= 8 ? u16(p + 8) : null;
    }
  } catch {
    /* datos ocultos rotos: la fotografía vale igual */
  }
  return null;
}

/** Un bloque Exif con la orientación y nada más. */
function exifConOrientacion(o: number): Buffer {
  const tiff = Buffer.from('4d4d002a0000000800010112000300000001000000000000', 'hex');
  tiff.writeUInt16BE(o, 18);
  const cuerpo = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff, Buffer.alloc(2)]);
  const cabecera = Buffer.from([0xff, 0xe1, 0, 0]);
  cabecera.writeUInt16BE(cuerpo.length + 2, 2);
  return Buffer.concat([cabecera, cuerpo]);
}

// ---------- PNG ----------

const FIRMA_PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const BLOQUES_PNG = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'cICP', 'sBIT', 'bKGD', 'pHYs', 'acTL', 'fcTL', 'fdAT']);

function limpiarPng(b: Buffer): Buffer | null {
  const trozos: Buffer[] = [FIRMA_PNG];
  let conImagen = false;
  for (let i = 8; ; ) {
    const fin = i + 12 + b.readUInt32BE(i);
    if (fin > b.length) return null;
    const bloque = b.toString('latin1', i + 4, i + 8);
    if (BLOQUES_PNG.has(bloque)) trozos.push(b.subarray(i, fin));
    if (bloque === 'IDAT') conImagen = true;
    if (bloque === 'IEND') return conImagen ? Buffer.concat(trozos) : null;
    i = fin;
  }
}

// ---------- WebP ----------

const BLOQUES_WEBP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);

function limpiarWebp(b: Buffer): Buffer | null {
  const total = 8 + b.readUInt32LE(4);
  if (total > b.length) return null;
  const trozos: Buffer[] = [];
  let conImagen = false;
  for (let i = 12; i + 8 <= total; ) {
    const bloque = b.toString('latin1', i, i + 4);
    const largo = b.readUInt32LE(i + 4);
    const fin = i + 8 + largo + (largo % 2);
    if (fin > total) return null;
    if (BLOQUES_WEBP.has(bloque)) {
      const copia = Buffer.from(b.subarray(i, fin));
      // Las marcas de «lleva Exif» y «lleva XMP».
      if (bloque === 'VP8X') copia.writeUInt8(copia.readUInt8(8) & ~0x0c, 8);
      trozos.push(copia);
      if (bloque === 'VP8 ' || bloque === 'VP8L' || bloque === 'ANMF') conImagen = true;
    }
    i = fin;
  }
  if (!conImagen) return null;
  const cuerpo = Buffer.concat(trozos);
  const cabecera = Buffer.from('RIFF\0\0\0\0WEBP', 'latin1');
  cabecera.writeUInt32LE(cuerpo.length + 4, 4);
  return Buffer.concat([cabecera, cuerpo]);
}
