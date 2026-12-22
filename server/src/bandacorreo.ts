/**
 * Cabecera de los correos como una sola imagen opaca: el logotipo ya pintado
 * sobre la tinta de la marca.
 *
 * Gmail en el móvil, en modo oscuro, invierte los colores de fondo pero no las
 * imágenes, e ignora `prefers-color-scheme`: un logotipo blanco transparente
 * sobre una celda en tinta acaba en blanco sobre lavanda y no se lee. Con el
 * fondo dentro de la imagen, la cabecera se ve igual en todos los programas.
 *
 * Decodifica y codifica PNG con zlib, sin dependencias. El mismo fichero está
 * en Skyway (`server/src/bandacorreo.ts`) y en Mailway
 * (`server/src/core/bandacorreo.ts`): un cambio va en los dos.
 */
import zlib from 'node:zlib';

/** Medidas de la imagen. Se pinta a 600 px de ancho y se reduce con la pantalla. */
export const BANDA = { ancho: 960, alto: 144 } as const;
/** 36 px a 600 de ancho y 22 en un móvil: el margen del texto del correo. */
const MARGEN = 58;
const MAX_LOGO = { ancho: 320, alto: 80 } as const;
/** Tinta de la marca, #131928. */
const TINTA = [0x13, 0x19, 0x28] as const;
/** Un PNG pequeño puede ocupar mucho al descomprimirlo. */
const MAX_PIXELES = 4_000_000;

const FIRMA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Canales por tipo de color de PNG. */
const CANALES: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

interface Imagen {
  ancho: number;
  alto: number;
  rgb: Uint8Array;
}

/** Deshace el filtro de cada fila (especificación de PNG, apartado 9). */
function quitarFiltros(datos: Buffer, alto: number, bytesFila: number, bpp: number): Buffer {
  const salida = Buffer.alloc(alto * bytesFila);
  for (let y = 0; y < alto; y++) {
    const filtro = datos[y * (bytesFila + 1)]!;
    if (filtro > 4) throw new Error('Filtro de PNG desconocido');
    for (let x = 0; x < bytesFila; x++) {
      const i = y * bytesFila + x;
      const a = x >= bpp ? salida[i - bpp]! : 0;
      const b = y > 0 ? salida[i - bytesFila]! : 0;
      const c = x >= bpp && y > 0 ? salida[i - bytesFila - bpp]! : 0;
      let suma = 0;
      if (filtro === 1) suma = a;
      else if (filtro === 2) suma = b;
      else if (filtro === 3) suma = (a + b) >> 1;
      else if (filtro === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        suma = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      salida[i] = datos[y * (bytesFila + 1) + 1 + x]! + suma;
    }
  }
  return salida;
}

/** Decodifica un PNG y lo pinta sobre la tinta. Lanza si está dañado o es entrelazado. */
function pngSobreTinta(png: Buffer): Imagen {
  if (!png.subarray(0, 8).equals(FIRMA)) throw new Error('No es un PNG');
  let cabecera: Buffer | null = null;
  let paleta: Buffer | null = null;
  let transparencia: Buffer | null = null;
  const trozos: Buffer[] = [];
  for (let i = 8; i + 12 <= png.length; ) {
    const largo = png.readUInt32BE(i);
    const tipo = png.toString('latin1', i + 4, i + 8);
    const datos = png.subarray(i + 8, i + 8 + largo);
    if (tipo === 'IHDR') cabecera = datos;
    else if (tipo === 'PLTE') paleta = datos;
    else if (tipo === 'tRNS') transparencia = datos;
    else if (tipo === 'IDAT') trozos.push(datos);
    else if (tipo === 'IEND') break;
    i += 12 + largo;
  }
  if (!cabecera || cabecera.length < 13) throw new Error('PNG sin cabecera');
  const ancho = cabecera.readUInt32BE(0);
  const alto = cabecera.readUInt32BE(4);
  const bits = cabecera[8]!;
  const color = cabecera[9]!;
  const canales = CANALES[color];
  if (!ancho || !alto || ancho * alto > MAX_PIXELES || !canales || cabecera[12] !== 0) throw new Error('PNG no admitido');
  if (![1, 2, 4, 8, 16].includes(bits) || (color === 3 && !paleta)) throw new Error('PNG no admitido');

  const bytesFila = Math.ceil((ancho * canales * bits) / 8);
  const total = alto * (bytesFila + 1);
  const crudo = zlib.inflateSync(Buffer.concat(trozos), { maxOutputLength: total });
  if (crudo.length < total) throw new Error('PNG incompleto');
  const filas = quitarFiltros(crudo, alto, bytesFila, Math.max(1, (canales * bits) >> 3));

  const maximo = 2 ** bits - 1;
  /** Muestra tal cual está guardada (índice de la paleta o valor del canal). */
  const muestra = (x: number, y: number, canal: number): number => {
    const n = x * canales + canal;
    const fila = y * bytesFila;
    if (bits === 8) return filas[fila + n]!;
    if (bits === 16) return filas.readUInt16BE(fila + n * 2);
    const bit = n * bits;
    return (filas[fila + (bit >> 3)]! >> (8 - bits - (bit & 7))) & maximo;
  };

  const rgb = new Uint8Array(ancho * alto * 3);
  for (let y = 0; y < alto; y++) {
    for (let x = 0; x < ancho; x++) {
      const v = [muestra(x, y, 0), 0, 0];
      let alfa = 1;
      if (color === 3) {
        const indice = v[0]!;
        for (let k = 0; k < 3; k++) v[k] = paleta![indice * 3 + k] ?? 0;
        alfa = (transparencia?.[indice] ?? 255) / 255;
      } else {
        const colores = canales >= 3 ? 3 : 1;
        for (let k = 1; k < 3; k++) v[k] = colores === 3 ? muestra(x, y, k) : v[0]!;
        if (color === 4 || color === 6) alfa = muestra(x, y, colores) / maximo;
        else if (transparencia && transparencia.length >= colores * 2) {
          // Un único color transparente.
          let igual = true;
          for (let k = 0; k < colores; k++) igual &&= transparencia.readUInt16BE(k * 2) === v[k];
          if (igual) alfa = 0;
        }
        for (let k = 0; k < 3; k++) v[k] = (v[k]! * 255) / maximo;
      }
      const o = (y * ancho + x) * 3;
      for (let k = 0; k < 3; k++) rgb[o + k] = Math.round(v[k]! * alfa + TINTA[k]! * (1 - alfa));
    }
  }
  return { ancho, alto, rgb };
}

/** Reduce hasta caber en el hueco del logotipo, con la media de cada zona. Nunca amplía. */
function reducir(im: Imagen): Imagen {
  const escala = Math.min(1, MAX_LOGO.ancho / im.ancho, MAX_LOGO.alto / im.alto);
  if (escala === 1) return im;
  const ancho = Math.max(1, Math.round(im.ancho * escala));
  const alto = Math.max(1, Math.round(im.alto * escala));
  const rgb = new Uint8Array(ancho * alto * 3);
  for (let y = 0; y < alto; y++) {
    const y0 = Math.floor((y * im.alto) / alto);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * im.alto) / alto));
    for (let x = 0; x < ancho; x++) {
      const x0 = Math.floor((x * im.ancho) / ancho);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * im.ancho) / ancho));
      for (let k = 0; k < 3; k++) {
        let suma = 0;
        for (let j = y0; j < y1; j++) for (let i = x0; i < x1; i++) suma += im.rgb[(j * im.ancho + i) * 3 + k]!;
        rgb[(y * ancho + x) * 3 + k] = Math.round(suma / ((y1 - y0) * (x1 - x0)));
      }
    }
  }
  return { ancho, alto, rgb };
}

function trozoPng(tipo: string, datos: Buffer): Buffer {
  const cuerpo = Buffer.concat([Buffer.from(tipo, 'latin1'), datos]);
  const largo = Buffer.alloc(4);
  largo.writeUInt32BE(datos.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(cuerpo));
  return Buffer.concat([largo, cuerpo, crc]);
}

function componer(png: Buffer): Buffer {
  const logo = reducir(pngSobreTinta(png));
  const bytesFila = BANDA.ancho * 3 + 1;
  const filas = Buffer.alloc(BANDA.alto * bytesFila);
  const arriba = Math.round((BANDA.alto - logo.alto) / 2);
  for (let y = 0; y < BANDA.alto; y++) {
    const inicio = y * bytesFila + 1; // El primer byte es el filtro: 0, ninguno.
    for (let x = 0; x < BANDA.ancho; x++) for (let k = 0; k < 3; k++) filas[inicio + x * 3 + k] = TINTA[k]!;
    const fila = y - arriba;
    if (fila >= 0 && fila < logo.alto) filas.set(logo.rgb.subarray(fila * logo.ancho * 3, (fila + 1) * logo.ancho * 3), inicio + MARGEN * 3);
  }
  const cabecera = Buffer.alloc(13);
  cabecera.writeUInt32BE(BANDA.ancho, 0);
  cabecera.writeUInt32BE(BANDA.alto, 4);
  cabecera[8] = 8;
  cabecera[9] = 2; // RGB, sin canal alfa: el fondo no puede cambiar.
  return Buffer.concat([FIRMA, trozoPng('IHDR', cabecera), trozoPng('IDAT', zlib.deflateSync(filas, { level: 9 })), trozoPng('IEND', Buffer.alloc(0))]);
}

/** La última: el logotipo es el mismo en todos los correos hasta que alguien lo cambia. */
let ultima: { logo: Buffer; banda: Buffer | null } | null = null;

/**
 * La cabecera con ese logotipo, en PNG sin transparencia, o null si el PNG no
 * se puede leer (dañado, entrelazado o enorme): quien llama pone entonces el
 * logotipo suelto.
 */
export function bandaCorreo(logo: Buffer): Buffer | null {
  if (ultima?.logo.equals(logo)) return ultima.banda;
  let banda: Buffer | null = null;
  try {
    banda = componer(logo);
  } catch {
    // Sin cabecera compuesta el correo sale igual.
  }
  ultima = { logo, banda };
  return banda;
}
