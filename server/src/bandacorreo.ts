/**
 * Imágenes de los correos: la cabecera en tinta (logotipo y tipo de
 * comunicación) y el logotipo del pie.
 *
 * Gmail en el móvil, en modo oscuro, invierte los colores de fondo y los
 * textos pero no las imágenes, e ignora `prefers-color-scheme`: un logotipo
 * blanco transparente sobre una celda en tinta acaba en blanco sobre lavanda y
 * no se lee. Por eso:
 * - toda la cabecera son imágenes opacas con la tinta dentro: el logotipo, el
 *   tipo de comunicación y un relleno liso que se estira entre los dos. Así
 *   mide siempre 80 px de alto, en el móvil y en el ordenador;
 * - hay correos web (Bulwark) que imponen `height:auto` y `max-width:100%` a
 *   toda imagen. Por eso el relleno es muy ancho (un cuadrado estirado al 100 %
 *   daba un bloque en tinta de 600 px de alto) y las demás piezas fijan su
 *   `max-width` en px (sin él, su celda se encogía a cero y no se veían);
 *   El modo oscuro de Bulwark además aclara el color de la celda, que asomaba a
 *   franjas alrededor del relleno: la tinta va también como degradado liso, que
 *   no toca;
 * - el logotipo del pie es transparente, en un tono medio que se lee sobre
 *   blanco y sobre el fondo oscuro que ponga cada programa.
 *
 * Lee y escribe PNG con zlib, sin dependencias. El mismo fichero está en
 * Skyway (`server/src/bandacorreo.ts`) y en Mailway
 * (`server/src/core/bandacorreo.ts`): un cambio va en los dos.
 */
import zlib from 'node:zlib';
import { ALTO_LETRAS, ANCHOS_LETRAS, CENTRO_LETRAS, ESCALA_LETRAS, LETRAS, TIRA_LETRAS } from './letrascorreo';

/** Identificadores de las imágenes en el mensaje (`cid:`). */
export const CID_LOGO = 'logo-marca@correo';
export const CID_FONDO = 'fondo-cabecera@correo';
export const CID_TIPO = 'tipo-correo@correo';
export const CID_LOGO_PIE = 'logo-pie@correo';

/** Alto de la cabecera, en px. */
export const ALTO_CABECERA = 80;
/** Lo que cabe entre los márgenes de un móvil de 320 px, con algo de aire entre las dos piezas. */
const ANCHO_UTIL = 320 - 2 * 22 - 12;
/** Ancho del PNG de relleno: más que cualquier celda, para que con `height:auto` nunca pase de 80 px de alto. */
const ANCHO_RELLENO = 1200;
/** Alto del logotipo del pie: sus letras quedan del tamaño del texto que lo rodea (12 px). */
const ALTO_LOGO_PIE = 12;
const ANCHO_MAX_LOGO_PIE = 110;

type Color = readonly [number, number, number];
/** Tinta de la marca, #131928. */
const TINTA: Color = [0x13, 0x19, 0x28];
/** Gris claro del tipo de comunicación, #a3aab8. */
const GRIS_CLARO: Color = [0xa3, 0xaa, 0xb8];
/** #6f7b98: contraste de 4 a 1 sobre blanco y sobre el gris casi negro de Gmail. */
const TONO_MEDIO: Color = [0x6f, 0x7b, 0x98];
/** Un PNG pequeño puede ocupar mucho al descomprimirlo. */
const MAX_PIXELES = 4_000_000;
/** Píxeles por punto que se conservan de un logotipo: más no se aprecian. */
const MAX_ESCALA = 3;

const FIRMA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Canales por tipo de color de PNG. */
const CANALES: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

interface Imagen {
  ancho: number;
  alto: number;
  rgba: Uint8Array;
}

export interface ImagenCorreo {
  cid: string;
  filename: string;
  content: Buffer;
}

export interface PiezasCorreo {
  /** Fila de la tabla del correo con la cabecera. */
  cabecera: string;
  /** El tipo de comunicación va en la cabecera; si no cabe, lo pone quien llama sobre el título. */
  tipoEnCabecera: boolean;
  /** Logotipo del pie, para poner en lugar del nombre; null si no se puede separar de su fondo. */
  logoPie: string | null;
  /** Imágenes que hay que adjuntar en línea. */
  imagenes: ImagenCorreo[];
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

/** Decodifica un PNG. Lanza si está dañado o es entrelazado. */
function leerPng(png: Buffer): Imagen {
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

  const rgba = new Uint8Array(ancho * alto * 4);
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
      rgba.set([Math.round(v[0]!), Math.round(v[1]!), Math.round(v[2]!), Math.round(alfa * 255)], (y * ancho + x) * 4);
    }
  }
  return { ancho, alto, rgba };
}

/** Reduce a ese ancho con la media de cada zona, ponderada por la opacidad. Nunca amplía. */
function reducir(im: Imagen, ancho: number): Imagen {
  if (ancho >= im.ancho) return im;
  const alto = Math.max(1, Math.round((im.alto * ancho) / im.ancho));
  const rgba = new Uint8Array(ancho * alto * 4);
  for (let y = 0; y < alto; y++) {
    const y0 = Math.floor((y * im.alto) / alto);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * im.alto) / alto));
    for (let x = 0; x < ancho; x++) {
      const x0 = Math.floor((x * im.ancho) / ancho);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * im.ancho) / ancho));
      const suma = [0, 0, 0];
      let opacidad = 0;
      for (let j = y0; j < y1; j++) {
        for (let i = x0; i < x1; i++) {
          const o = (j * im.ancho + i) * 4;
          const a = im.rgba[o + 3]!;
          opacidad += a;
          for (let k = 0; k < 3; k++) suma[k]! += im.rgba[o + k]! * a;
        }
      }
      const o = (y * ancho + x) * 4;
      if (opacidad > 0) for (let k = 0; k < 3; k++) rgba[o + k] = Math.round(suma[k]! / opacidad);
      rgba[o + 3] = Math.round(opacidad / ((y1 - y0) * (x1 - x0)));
    }
  }
  return { ancho, alto, rgba };
}

/** Recorta los bordes transparentes. */
function recortar(im: Imagen): Imagen {
  let [x0, y0, x1, y1] = [im.ancho, im.alto, 0, 0];
  for (let y = 0; y < im.alto; y++) {
    for (let x = 0; x < im.ancho; x++) {
      if (im.rgba[(y * im.ancho + x) * 4 + 3]! < 16) continue;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x + 1);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y + 1);
    }
  }
  if (x1 <= x0) throw new Error('Imagen vacía');
  const ancho = x1 - x0;
  const alto = y1 - y0;
  const rgba = new Uint8Array(ancho * alto * 4);
  for (let y = 0; y < alto; y++) {
    const desde = ((y + y0) * im.ancho + x0) * 4;
    rgba.set(im.rgba.subarray(desde, desde + ancho * 4), y * ancho * 4);
  }
  return { ancho, alto, rgba };
}

function trozoPng(tipo: string, datos: Buffer): Buffer {
  const cuerpo = Buffer.concat([Buffer.from(tipo, 'latin1'), datos]);
  const largo = Buffer.alloc(4);
  largo.writeUInt32BE(datos.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(cuerpo));
  return Buffer.concat([largo, cuerpo, crc]);
}

/** Escribe un PNG de 8 bits: 3 canales (opaco) o 4 (con transparencia). */
function escribirPng(ancho: number, alto: number, canales: 3 | 4, datos: Uint8Array): Buffer {
  const bytesFila = ancho * canales;
  const filas = Buffer.alloc(alto * (bytesFila + 1)); // El primer byte de cada fila es el filtro: 0, ninguno.
  for (let y = 0; y < alto; y++) filas.set(datos.subarray(y * bytesFila, (y + 1) * bytesFila), y * (bytesFila + 1) + 1);
  const cabecera = Buffer.alloc(13);
  cabecera.writeUInt32BE(ancho, 0);
  cabecera.writeUInt32BE(alto, 4);
  cabecera[8] = 8;
  cabecera[9] = canales === 3 ? 2 : 6;
  return Buffer.concat([FIRMA, trozoPng('IHDR', cabecera), trozoPng('IDAT', zlib.deflateSync(filas, { level: 9 })), trozoPng('IEND', Buffer.alloc(0))]);
}

/** Pinta una imagen sobre un lienzo de tinta, sin canal alfa: el fondo no puede cambiar. */
function sobreTinta(ancho: number, alto: number, im: Imagen, arriba: number): Buffer {
  const rgb = new Uint8Array(ancho * alto * 3);
  for (let i = 0; i < ancho * alto; i++) rgb.set(TINTA, i * 3);
  for (let y = Math.max(0, -arriba); y < im.alto && y + arriba < alto; y++) {
    for (let x = 0; x < Math.min(im.ancho, ancho); x++) {
      const o = (y * im.ancho + x) * 4;
      const a = im.rgba[o + 3]! / 255;
      for (let k = 0; k < 3; k++) rgb[((y + arriba) * ancho + x) * 3 + k] = Math.round(im.rgba[o + k]! * a + TINTA[k]! * (1 - a));
    }
  }
  return escribirPng(ancho, alto, 3, rgb);
}

let tira: Buffer | null = null;

/** El tipo de comunicación en versalitas sobre la tinta, o null si tiene un carácter sin letra. */
function pintarTipo(texto: string): { content: Buffer; ancho: number } | null {
  const letras = [...texto.toLocaleUpperCase('es')].map((l) => LETRAS.indexOf(l));
  if (letras.length === 0 || letras.includes(-1)) return null;
  tira ??= zlib.inflateSync(Buffer.from(TIRA_LETRAS, 'base64'));
  const anchoTira = tira.length / ALTO_LETRAS;
  const separacion = 2; // Como un `letter-spacing` de .06em.
  const justo = letras.reduce((n, l) => n + ANCHOS_LETRAS[l]! + separacion, -separacion);
  // A un número entero de puntos, con lo que sobra a la izquierda: el texto va pegado al margen derecho.
  const ancho = Math.ceil(justo / ESCALA_LETRAS) * ESCALA_LETRAS;
  const im: Imagen = { ancho, alto: ALTO_LETRAS, rgba: new Uint8Array(ancho * ALTO_LETRAS * 4) };
  let x = ancho - justo;
  for (const l of letras) {
    const origen = ANCHOS_LETRAS.slice(0, l).reduce((a, b) => a + b, 0);
    for (let j = 0; j < ALTO_LETRAS; j++) {
      for (let i = 0; i < ANCHOS_LETRAS[l]!; i++) im.rgba.set([...GRIS_CLARO, tira[j * anchoTira + origen + i]!], (j * ancho + x + i) * 4);
    }
    x += ANCHOS_LETRAS[l]! + separacion;
  }
  const alto = ALTO_CABECERA * ESCALA_LETRAS;
  return { content: sobreTinta(ancho, alto, im, alto / 2 - CENTRO_LETRAS), ancho: ancho / ESCALA_LETRAS };
}

/**
 * El logotipo claro, para el pie: lo blanco o gris pasa al tono medio y los
 * colores de la marca se quedan. Null si el logotipo trae su propio fondo.
 */
function pintarLogoPie(logo: Imagen): { content: Buffer; ancho: number; alto: number } | null {
  let transparente = false;
  for (let i = 3; i < logo.rgba.length && !transparente; i += 4) transparente = logo.rgba[i]! < 16;
  if (!transparente) return null;
  const justo = recortar(logo);
  const alto = Math.min(ALTO_LOGO_PIE, (ANCHO_MAX_LOGO_PIE * justo.alto) / justo.ancho);
  const ancho = Math.max(1, Math.round((alto * justo.ancho) / justo.alto));
  // A más escala que la cabecera: a este tamaño, un borde impreciso se nota.
  const im = reducir(justo, ancho * 4);
  const rgba = new Uint8Array(im.rgba);
  for (let o = 0; o < rgba.length; o += 4) {
    const [r, g, b] = [rgba[o]!, rgba[o + 1]!, rgba[o + 2]!];
    if (Math.max(r, g, b) - Math.min(r, g, b) < 40) rgba.set(TONO_MEDIO, o);
  }
  return { content: escribirPng(im.ancho, im.alto, 4, rgba), ancho, alto: Math.max(1, Math.round(alto)) };
}

interface PiezasLogo {
  cabecera: Buffer;
  pie: ReturnType<typeof pintarLogoPie>;
}

function pintarLogo(png: Buffer, ancho: number): PiezasLogo {
  const original = leerPng(png);
  const im = reducir(original, ancho * MAX_ESCALA);
  const alto = Math.round((ALTO_CABECERA * im.ancho) / ancho);
  return { cabecera: sobreTinta(im.ancho, alto, im, Math.round((alto - im.alto) / 2)), pie: pintarLogoPie(original) };
}

/** El último: el logotipo es el mismo en todos los correos hasta que alguien lo cambia. */
let ultimo: { logo: Buffer; ancho: number; piezas: PiezasLogo | null } | null = null;

function piezasDelLogo(logo: Buffer, ancho: number): PiezasLogo | null {
  if (ultimo?.ancho === ancho && ultimo.logo.equals(logo)) return ultimo.piezas;
  let piezas: PiezasLogo | null = null;
  try {
    piezas = pintarLogo(logo, ancho);
  } catch {
    // Sin piezas el correo sale igual, con el logotipo suelto.
  }
  ultimo = { logo, ancho, piezas };
  return piezas;
}

let fondo: Buffer | null = null;

const escapar = (t: string): string => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Cabecera y logotipo del pie de un correo, con las imágenes que hay que
 * adjuntar. `anchoLogo` es el ancho en px con el que se ve en la cabecera. Null
 * si el PNG no se puede leer (dañado, entrelazado o enorme): quien llama pone
 * entonces el logotipo suelto.
 *
 * Si el programa no muestra las imágenes, queda su texto alternativo sobre la
 * celda en tinta: el nombre y el tipo de comunicación, que además es lo que
 * leen los lectores de pantalla.
 */
export function piezasCorreo(logo: Buffer, anchoLogo: number, nombre: string, tipo: string): PiezasCorreo | null {
  const piezas = piezasDelLogo(logo, anchoLogo);
  if (!piezas) return null;
  const pintado = tipo ? pintarTipo(tipo) : null;
  const tipoPintado = pintado && anchoLogo + pintado.ancho <= ANCHO_UTIL ? pintado : null;
  fondo ??= sobreTinta(ANCHO_RELLENO, ALTO_CABECERA, { ancho: 0, alto: 0, rgba: new Uint8Array(0) }, 0);

  const imagenes: ImagenCorreo[] = [
    { cid: CID_LOGO, filename: 'logo.png', content: piezas.cabecera },
    { cid: CID_FONDO, filename: 'fondo.png', content: fondo },
  ];
  if (tipoPintado) imagenes.push({ cid: CID_TIPO, filename: 'tipo.png', content: tipoPintado.content });
  if (piezas.pie) imagenes.push({ cid: CID_LOGO_PIE, filename: 'logo-pie.png', content: piezas.pie.content });

  const base = `display:block;height:${ALTO_CABECERA}px;line-height:${ALTO_CABECERA}px;border:0;`;
  const relleno = (ancho: string, clase = ''): string =>
    `<img src="cid:${CID_FONDO}" width="${ancho}" height="${ALTO_CABECERA}" alt=""${clase} style="${base}${ancho.endsWith('%') ? `width:${ancho}` : `width:${ancho}px;max-width:${ancho}px`};">`;
  // Mismo margen que el texto del correo: 36 px, y 22 en el móvil (`.mar`).
  const margen = `<td style="padding:0;">${relleno('36', ' class="mar"')}</td>`;
  const cabecera =
    `<tr><td bgcolor="#131928" style="background:#131928;background-image:linear-gradient(#131928,#131928);padding:0;"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;"><tr>${margen}` +
    `<td style="padding:0;"><img src="cid:${CID_LOGO}" width="${anchoLogo}" height="${ALTO_CABECERA}" alt="${escapar(nombre)}" style="${base}width:${anchoLogo}px;max-width:${anchoLogo}px;font-size:20px;font-weight:700;color:#ffffff;"></td>` +
    `<td width="100%" style="padding:0;width:100%;">${relleno('100%')}</td>` +
    (tipoPintado
      ? `<td style="padding:0;"><img src="cid:${CID_TIPO}" width="${tipoPintado.ancho}" height="${ALTO_CABECERA}" alt="${escapar(tipo)}" style="${base}width:${tipoPintado.ancho}px;max-width:${tipoPintado.ancho}px;font-size:12px;color:#a3aab8;"></td>`
      : '') +
    `${margen}</tr></table></td></tr>`;
  const logoPie = piezas.pie
    ? `<img src="cid:${CID_LOGO_PIE}" width="${piezas.pie.ancho}" height="${piezas.pie.alto}" alt="${escapar(nombre)}" class="val" style="display:inline-block;vertical-align:-2px;border:0;font-weight:700;color:#131928;">`
    : null;
  return { cabecera, tipoEnCabecera: !!tipoPintado, logoPie, imagenes };
}
