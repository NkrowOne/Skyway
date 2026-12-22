/**
 * Cabecera de los correos en una imagen opaca: Gmail en modo oscuro invierte
 * los fondos pero no las imágenes, y un logotipo blanco transparente dejaba de
 * leerse. La cabecera no puede depender del color que ponga el programa.
 */
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { BANDA, bandaCorreo } from '../src/bandacorreo';
import { renderBrandMail } from '../src/brandmail';
import { LOGO_POR_DEFECTO_PNG } from '../src/logomarca';

const FIRMA = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TINTA = [0x13, 0x19, 0x28];

function trozo(tipo: string, datos: Buffer): Buffer {
  const cuerpo = Buffer.concat([Buffer.from(tipo, 'latin1'), datos]);
  const largo = Buffer.alloc(4);
  largo.writeUInt32BE(datos.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(cuerpo));
  return Buffer.concat([largo, cuerpo, crc]);
}

/** PNG con las filas ya montadas (cada una con su byte de filtro). */
function png(ancho: number, alto: number, bits: number, color: number, filas: number[][], extra: Buffer[] = [], entrelazado = 0): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(ancho, 0);
  ihdr.writeUInt32BE(alto, 4);
  ihdr.set([bits, color, 0, 0, entrelazado], 8);
  return Buffer.concat([FIRMA, trozo('IHDR', ihdr), ...extra, trozo('IDAT', zlib.deflateSync(Buffer.from(filas.flat()))), trozo('IEND', Buffer.alloc(0))]);
}

/** Lector de lo que escribe `bandaCorreo`: RGB de 8 bits, sin filtros. */
function leer(banda: Buffer): { ancho: number; alto: number; color: number; pixel: (x: number, y: number) => number[] } {
  const largo = banda.readUInt32BE(33);
  const datos = zlib.inflateSync(banda.subarray(41, 41 + largo));
  const ancho = banda.readUInt32BE(16);
  return {
    ancho,
    alto: banda.readUInt32BE(20),
    color: banda[25]!,
    pixel: (x, y) => [...datos.subarray(y * (ancho * 3 + 1) + 1 + x * 3, y * (ancho * 3 + 1) + 4 + x * 3)],
  };
}

/** Primer píxel del logotipo en la cabecera, según su alto. */
const origen = (alto: number) => [58, Math.round((BANDA.alto - alto) / 2)] as const;

describe('bandaCorreo', () => {
  it('el logotipo de Nubimio: imagen sin canal alfa, con la tinta dentro y las letras en blanco', () => {
    const b = leer(bandaCorreo(LOGO_POR_DEFECTO_PNG)!);
    expect([b.ancho, b.alto]).toEqual([BANDA.ancho, BANDA.alto]);
    expect(b.color).toBe(2);
    for (const [x, y] of [[0, 0], [BANDA.ancho - 1, BANDA.alto - 1], [57, 72]] as const) expect(b.pixel(x, y)).toEqual(TINTA);
    let blancos = 0;
    let cian = 0;
    for (let y = 44; y < 100; y++) {
      for (let x = 58; x < 322; x++) {
        const p = b.pixel(x, y);
        if (p.every((v) => v > 250)) blancos++;
        if (p[0]! < 40 && p[1]! > 150 && p[2]! > 180) cian++;
      }
    }
    expect(blancos).toBeGreaterThan(1000);
    expect(cian).toBeGreaterThan(50);
  });

  it('mezcla la transparencia con la tinta y entiende los filtros', () => {
    const b = leer(bandaCorreo(png(2, 2, 8, 6, [[1, 255, 255, 255, 255, 0, 0, 0, 1], [2, 0, 0, 0, 0, 0, 0, 0, 0]]))!);
    const [x, y] = origen(2);
    expect(b.pixel(x, y)).toEqual([255, 255, 255]);
    // Segundo píxel: 255 + 1 da alfa 0, así que es tinta. La segunda fila repite la primera.
    expect(b.pixel(x + 1, y)).toEqual(TINTA);
    expect(b.pixel(x, y + 1)).toEqual([255, 255, 255]);
  });

  it('paleta con transparencia, gris de 1 bit y 16 bits por canal', () => {
    const [x, y] = origen(1);
    const paleta = [trozo('PLTE', Buffer.from([255, 0, 0, 0, 255, 0])), trozo('tRNS', Buffer.from([255, 0]))];
    const p = leer(bandaCorreo(png(2, 1, 8, 3, [[0, 0, 1]], paleta))!);
    expect(p.pixel(x, y)).toEqual([255, 0, 0]);
    expect(p.pixel(x + 1, y)).toEqual(TINTA);
    const g = leer(bandaCorreo(png(2, 1, 1, 0, [[0, 0b10000000]]))!);
    expect(g.pixel(x, y)).toEqual([255, 255, 255]);
    expect(g.pixel(x + 1, y)).toEqual([0, 0, 0]);
    const d = leer(bandaCorreo(png(1, 1, 16, 2, [[0, 255, 255, 0, 0, 255, 255]]))!);
    expect(d.pixel(x, y)).toEqual([255, 0, 255]);
  });

  it('un logotipo grande se reduce hasta caber', () => {
    const b = leer(bandaCorreo(png(1000, 100, 8, 0, Array.from({ length: 100 }, () => [0, ...Array<number>(1000).fill(255)])))!);
    const [x, y] = origen(32);
    expect(b.pixel(x, y)).toEqual([255, 255, 255]);
    expect(b.pixel(x + 319, y + 31)).toEqual([255, 255, 255]);
    expect(b.pixel(x + 320, y)).toEqual(TINTA);
    expect(b.pixel(x, y - 1)).toEqual(TINTA);
  });

  it('dañado, entrelazado o enorme: null, sin lanzar', () => {
    expect(bandaCorreo(Buffer.from('GIF89a'))).toBeNull();
    expect(bandaCorreo(LOGO_POR_DEFECTO_PNG.subarray(0, 200))).toBeNull();
    expect(bandaCorreo(png(1, 1, 8, 0, [[0, 255]], [], 1))).toBeNull();
    expect(bandaCorreo(png(4000, 4000, 8, 0, [[0]]))).toBeNull();
  });

  it('en el correo no queda ningún texto encima de la imagen de cabecera', () => {
    const ctx = { brand: 'Nubimio', logo: LOGO_POR_DEFECTO_PNG, activity: '', address: '', publicUrl: '', supportEmail: '', whatsapp: '' };
    const { html } = renderBrandMail({ heading: 'Título', paragraphs: ['Texto'], label: 'Factura' }, ctx);
    const celda = /<td[^>]*><img src="cid:[^>]*>(.*?)<\/td>/.exec(html);
    expect(celda?.[1]).toBe('');
    expect(html.indexOf('>Factura</p><h1')).toBeGreaterThan(celda!.index);
  });
});
