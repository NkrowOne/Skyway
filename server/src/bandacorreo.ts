/**
 * Imágenes de los correos: la cabecera ilustrada (logotipo, tipo de
 * comunicación y su dibujo) y el logotipo del pie.
 *
 * Gmail en el móvil, en modo oscuro, invierte los colores de fondo y los
 * textos pero no las imágenes, e ignora `prefers-color-scheme`: un logotipo
 * blanco transparente sobre una celda en tinta acaba en blanco sobre lavanda y
 * no se lee. Por eso:
 * - toda la cabecera es una sola imagen opaca, con la tinta dentro: se ve igual
 *   en todos los programas, en claro y en oscuro, y en el móvil se encoge
 *   entera (Bulwark impone `height:auto` a toda imagen, y así no la deforma);
 * - el logotipo del pie es transparente, en un tono medio que se lee sobre
 *   claro y sobre el fondo oscuro que ponga cada programa.
 *
 * Lee y escribe PNG con zlib, sin dependencias. El mismo fichero está en
 * Skyway (`server/src/bandacorreo.ts`) y en Mailway
 * (`server/src/core/bandacorreo.ts`): un cambio va en los dos, también en sus
 * datos (`letrascorreo.ts` y `dibujoscorreo.ts`).
 */
import zlib from 'node:zlib';
import { ALTO_DIBUJO, ANCHO_DIBUJO, DIBUJOS, ESCALA_DIBUJO } from './dibujoscorreo';
import { AIRE_LETRAS, ALTO_LETRAS, ANCHOS_LETRAS, BASE_LETRAS, ESCALA_LETRAS, LETRAS, TIRA_LETRAS } from './letrascorreo';

/** Identificadores de las imágenes en el mensaje (`cid:`). */
export const CID_CABECERA = 'cabecera@correo';
/** El logotipo suelto: solo cuando no se puede leer para componer la cabecera. */
export const CID_LOGO = 'logo-marca@correo';
export const CID_LOGO_PIE = 'logo-pie@correo';

/** Medidas de la cabecera, en px: las del correo a su ancho máximo. */
export const ANCHO_CABECERA = 600;
export const ALTO_CABECERA = ALTO_DIBUJO;
/** Del borde al logotipo y al tipo de comunicación; el mismo margen que el texto del correo. */
const MARGEN = 40;
/** Sitio del tipo de comunicación: hasta donde empieza el dibujo. */
const ANCHO_TIPO = ANCHO_CABECERA - ANCHO_DIBUJO + 24;
/** Hueco máximo del logotipo en la cabecera. */
const ANCHO_LOGO = 150;
const ALTO_MAX_LOGO = 44;
/** Alto del logotipo del pie: sus letras quedan del tamaño del texto que lo rodea (13 px). */
const ALTO_LOGO_PIE = 14;
const ANCHO_MAX_LOGO_PIE = 110;

export type NombreDibujo = keyof typeof DIBUJOS;

/**
 * El dibujo de cada tipo de comunicación. Un tipo que no esté aquí lleva la
 * carta, que vale para cualquier correo.
 */
const DIBUJO_DE_TIPO: Record<string, NombreDibujo> = {
  acceso: 'acceso',
  'acceso al panel': 'acceso',
  seguridad: 'acceso',
  bienvenida: 'bienvenida',
  activación: 'bienvenida',
  servicios: 'bienvenida',
  presupuesto: 'documento',
  condiciones: 'documento',
  documentos: 'documento',
  datos: 'documento',
  pago: 'pago',
  factura: 'pago',
  renovación: 'calendario',
  dominio: 'dominio',
  web: 'dominio',
  alta: 'dominio',
  'alta web': 'dominio',
  solicitud: 'conversacion',
  respuesta: 'conversacion',
  'inteligencia artificial': 'conversacion',
  'aviso interno': 'panel',
  'resumen diario': 'panel',
  urgente: 'panel',
};

export function dibujoDeTipo(tipo: string): NombreDibujo {
  return DIBUJO_DE_TIPO[tipo.trim().toLocaleLowerCase('es')] ?? 'correo';
}

type Color = readonly [number, number, number];
/** Tinta de la marca, #131928. */
const TINTA: Color = [0x13, 0x19, 0x28];
/** Gris claro del tipo de comunicación, #a7aebe. */
const GRIS_CLARO: Color = [0xa7, 0xae, 0xbe];
/** #6f7b98: contraste de 4 a 1 sobre blanco y sobre el gris casi negro de Gmail. */
const TONO_MEDIO: Color = [0x6f, 0x7b, 0x98];
/** Un PNG pequeño puede ocupar mucho al descomprimirlo. */
const MAX_PIXELES = 4_000_000;
/** Píxeles por punto de la cabecera. */
const ESCALA = ESCALA_DIBUJO;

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

/** Amplía a ese ancho mezclando los píxeles vecinos: un logotipo pequeño no sale escalonado. */
function ampliar(im: Imagen, ancho: number): Imagen {
  const alto = Math.max(1, Math.round((im.alto * ancho) / im.ancho));
  const rgba = new Uint8Array(ancho * alto * 4);
  const dentro = (v: number, max: number): number => Math.min(max - 1, Math.max(0, v));
  for (let y = 0; y < alto; y++) {
    const v = dentro(((y + 0.5) * im.alto) / alto - 0.5, im.alto);
    for (let x = 0; x < ancho; x++) {
      const u = dentro(((x + 0.5) * im.ancho) / ancho - 0.5, im.ancho);
      const suma = [0, 0, 0];
      let opacidad = 0;
      for (const [j, pesoY] of [[Math.floor(v), 1 - (v % 1)], [Math.ceil(v), v % 1]] as const) {
        for (const [i, pesoX] of [[Math.floor(u), 1 - (u % 1)], [Math.ceil(u), u % 1]] as const) {
          const o = (j * im.ancho + i) * 4;
          const a = im.rgba[o + 3]! * pesoX * pesoY;
          opacidad += a;
          for (let k = 0; k < 3; k++) suma[k]! += im.rgba[o + k]! * a;
        }
      }
      const o = (y * ancho + x) * 4;
      if (opacidad > 0) for (let k = 0; k < 3; k++) rgba[o + k] = Math.round(suma[k]! / opacidad);
      rgba[o + 3] = Math.round(opacidad);
    }
  }
  return { ancho, alto, rgba };
}

/** Lienzo de la cabecera, sin canal alfa: su fondo no puede cambiar en ningún programa. */
interface Lienzo {
  ancho: number;
  alto: number;
  rgb: Uint8Array;
}

/** Pone un píxel sobre el lienzo con esa opacidad (de 0 a 1). */
function mezclar(l: Lienzo, x: number, y: number, r: number, g: number, b: number, a: number): void {
  if (a <= 0 || x < 0 || y < 0 || x >= l.ancho || y >= l.alto) return;
  const o = (y * l.ancho + x) * 3;
  l.rgb[o] = Math.round(r * a + l.rgb[o]! * (1 - a));
  l.rgb[o + 1] = Math.round(g * a + l.rgb[o + 1]! * (1 - a));
  l.rgb[o + 2] = Math.round(b * a + l.rgb[o + 2]! * (1 - a));
}

/**
 * El dibujo, pegado al borde derecho. Sin la marca de Nubimio, el cursor va en
 * gris: el cian es suyo.
 */
function pintarDibujo(l: Lienzo, nombre: NombreDibujo, conCursor: boolean): void {
  const datos = zlib.inflateSync(Buffer.from(DIBUJOS[nombre], 'base64'));
  const colores = datos[0]! + 1;
  const paleta = Array.from({ length: colores }, (_, i): Color => {
    const c: Color = [datos[1 + i * 3]!, datos[2 + i * 3]!, datos[3 + i * 3]!];
    return !conCursor && Math.max(...c) - Math.min(...c) > 40 ? TONO_MEDIO : c;
  });
  const ancho = ANCHO_DIBUJO * ESCALA;
  const izquierda = l.ancho - ancho;
  let p = 1 + colores * 3;
  for (let y = 0; y < l.alto; y++) for (let x = 0; x < ancho; x++) l.rgb.set(paleta[datos[p++]!]!, (y * l.ancho + izquierda + x) * 3);
}

let tira: Buffer | null = null;

/** El tipo de comunicación, abajo a la izquierda. Si no cabe o tiene un carácter sin letra, solo va en el texto alternativo. */
function pintarTipo(l: Lienzo, texto: string): void {
  const letras = [...texto].map((c) => LETRAS.indexOf(c));
  const ancho = letras.reduce((n, i) => n + (ANCHOS_LETRAS[i] ?? 0), 0);
  if (letras.includes(-1) || ancho > ANCHO_TIPO * ESCALA_LETRAS - MARGEN * ESCALA_LETRAS) return;
  tira ??= zlib.inflateSync(Buffer.from(TIRA_LETRAS, 'base64'));
  const anchoTira = tira.length / ALTO_LETRAS;
  const arriba = l.alto - MARGEN * ESCALA - BASE_LETRAS;
  let x = MARGEN * ESCALA;
  for (const i of letras) {
    const origen = ANCHOS_LETRAS.slice(0, i).reduce((a, b) => a + b + 2 * AIRE_LETRAS, 0);
    const ancho = ANCHOS_LETRAS[i]! + 2 * AIRE_LETRAS;
    for (let j = 0; j < ALTO_LETRAS; j++) {
      for (let k = 0; k < ancho; k++) mezclar(l, x - AIRE_LETRAS + k, arriba + j, ...GRIS_CLARO, tira[j * anchoTira + origen + k]! / 255);
    }
    x += ANCHOS_LETRAS[i]!;
  }
}

/** La cabecera entera: el dibujo, el logotipo arriba y el tipo de comunicación abajo. */
function pintarCabecera(logo: Imagen, tipo: string, dibujo: NombreDibujo, conCursor: boolean): Buffer {
  const l: Lienzo = { ancho: ANCHO_CABECERA * ESCALA, alto: ALTO_CABECERA * ESCALA, rgb: new Uint8Array(ANCHO_CABECERA * ALTO_CABECERA * ESCALA * ESCALA * 3) };
  for (let i = 0; i < l.rgb.length; i += 3) l.rgb.set(TINTA, i);
  pintarDibujo(l, dibujo, conCursor);
  for (let y = 0; y < logo.alto; y++) {
    for (let x = 0; x < logo.ancho; x++) {
      const o = (y * logo.ancho + x) * 4;
      mezclar(l, MARGEN * ESCALA + x, MARGEN * ESCALA + y, logo.rgba[o]!, logo.rgba[o + 1]!, logo.rgba[o + 2]!, logo.rgba[o + 3]! / 255);
    }
  }
  if (tipo) pintarTipo(l, tipo);
  return escribirPng(l.ancho, l.alto, 3, l.rgb);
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

/** El logotipo al tamaño de la cabecera. */
function encajarLogo(original: Imagen): Imagen {
  const ancho = Math.max(1, Math.round(Math.min(ANCHO_LOGO, (ALTO_MAX_LOGO * original.ancho) / original.alto) * ESCALA));
  return ancho > original.ancho ? ampliar(original, ancho) : reducir(original, ancho);
}

interface PiezasLogo {
  cabecera: Imagen;
  pie: ReturnType<typeof pintarLogoPie>;
}

/**
 * El último logotipo y las cabeceras que se han compuesto con él: es el mismo
 * en todos los correos hasta que alguien lo cambia, y componer una tarda.
 */
let ultimo: { logo: Buffer; piezas: PiezasLogo | null; cabeceras: Map<string, Buffer> } | null = null;
/** El tipo de comunicación sale de una lista corta: esto es solo un límite por si no fuera así. */
const MAX_CABECERAS = 60;

function piezasDelLogo(logo: Buffer): NonNullable<typeof ultimo> {
  if (ultimo?.logo.equals(logo)) return ultimo;
  let piezas: PiezasLogo | null = null;
  try {
    const original = leerPng(logo);
    piezas = { cabecera: encajarLogo(recortar(original)), pie: pintarLogoPie(original) };
  } catch {
    // Sin piezas el correo sale igual, con el logotipo suelto.
  }
  ultimo = { logo, piezas, cabeceras: new Map() };
  return ultimo;
}

const escapar = (t: string): string => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * Cabecera y logotipo del pie de un correo, con las imágenes que hay que
 * adjuntar. Null si el PNG no se puede leer (dañado, entrelazado o enorme):
 * quien llama pone entonces el logotipo suelto.
 *
 * Si el programa no muestra las imágenes, queda su texto alternativo sobre la
 * celda en tinta: el nombre y el tipo de comunicación, que además es lo que
 * leen los lectores de pantalla.
 */
export function piezasCorreo(logo: Buffer, nombre: string, tipo: string): PiezasCorreo | null {
  const { piezas, cabeceras } = piezasDelLogo(logo);
  if (!piezas) return null;
  const conCursor = nombre.trim().toLowerCase() === 'nubimio';
  const clave = `${conCursor ? 'n' : 'o'}:${tipo}`;
  let content = cabeceras.get(clave);
  if (!content) {
    content = pintarCabecera(piezas.cabecera, tipo, dibujoDeTipo(tipo), conCursor);
    if (cabeceras.size >= MAX_CABECERAS) cabeceras.clear();
    cabeceras.set(clave, content);
  }

  const imagenes: ImagenCorreo[] = [{ cid: CID_CABECERA, filename: 'cabecera.png', content }];
  if (piezas.pie) imagenes.push({ cid: CID_LOGO_PIE, filename: 'logo-pie.png', content: piezas.pie.content });

  // El degradado liso repite el color: hay modos oscuros que aclaran un fondo en tinta y no tocan un degradado.
  const cabecera =
    '<tr><td bgcolor="#131928" style="background:#131928;background-image:linear-gradient(#131928,#131928);padding:0;line-height:0;">' +
    `<img src="cid:${CID_CABECERA}" width="${ANCHO_CABECERA}" height="${ALTO_CABECERA}" alt="${escapar([nombre, tipo].filter(Boolean).join(' · '))}" style="display:block;width:100%;max-width:${ANCHO_CABECERA}px;height:auto;border:0;outline:none;text-decoration:none;font-size:18px;line-height:64px;font-weight:700;text-indent:22px;color:#ffffff;"></td></tr>`;
  const logoPie = piezas.pie
    ? `<img src="cid:${CID_LOGO_PIE}" width="${piezas.pie.ancho}" height="${piezas.pie.alto}" alt="${escapar(nombre)}" class="val" style="display:inline-block;vertical-align:-2px;border:0;font-weight:700;color:#131928;">`
    : null;
  return { cabecera, logoPie, imagenes };
}
