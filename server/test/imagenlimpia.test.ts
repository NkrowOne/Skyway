/** Las fotografías del cliente se guardan sin datos ocultos y sin tocar la imagen (`imagenlimpia.ts`). */
import { describe, expect, it } from 'vitest';
import { limpiarImagen } from '../src/imagenlimpia';

const seg = (marca: number, cuerpo: Buffer | string) => {
  const c = Buffer.from(cuerpo as string, 'latin1');
  const cab = Buffer.from([0xff, marca, 0, 0]);
  cab.writeUInt16BE(c.length + 2, 2);
  return Buffer.concat([cab, c]);
};
const exif = (orientacion: number, orden: 'II' | 'MM') => {
  const t = Buffer.alloc(8 + 2 + 12 + 4);
  t.write(orden, 0, 'latin1');
  const u16 = (v: number, p: number) => (orden === 'II' ? t.writeUInt16LE(v, p) : t.writeUInt16BE(v, p));
  const u32 = (v: number, p: number) => (orden === 'II' ? t.writeUInt32LE(v, p) : t.writeUInt32BE(v, p));
  u16(42, 2); u32(8, 4); u16(1, 8); u16(0x0112, 10); u16(3, 12); u32(1, 14); u16(orientacion, 18);
  return Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t, Buffer.from('GPS 40.4168,-3.7038')]);
};
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const TABLA = seg(0xdb, 'tabla');
const ICC = seg(0xe2, 'ICC_PROFILE\0color');
const DATOS = Buffer.concat([seg(0xda, 'scan'), Buffer.from([1, 0xff, 0, 2, 0xff, 0xd0, 3])]);
const jpeg = (o: number, orden: 'II' | 'MM' = 'MM') =>
  Buffer.concat([SOI, seg(0xe0, 'JFIF\0'), seg(0xe1, exif(o, orden).toString('latin1')), seg(0xe1, 'http://ns.adobe.com/xap/1.0/\0autor'), ICC, seg(0xe2, 'MPF\0miniatura'), seg(0xfe, 'comentario'), TABLA, DATOS, TABLA, DATOS, EOI, Buffer.from('video oculto')]);

const png = (...bloques: [string, string][]) =>
  Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    ...bloques.map(([n, d]) => {
      const l = Buffer.alloc(4);
      l.writeUInt32BE(d.length);
      return Buffer.concat([l, Buffer.from(n + d, 'latin1'), Buffer.from('crc0')]);
    }),
  ]);
const webp = (...bloques: [string, string][]) => {
  const c = Buffer.concat(
    bloques.map(([n, d]) => {
      const l = Buffer.alloc(4);
      l.writeUInt32LE(d.length);
      return Buffer.concat([Buffer.from(n, 'latin1'), l, Buffer.from(d + (d.length % 2 ? '\0' : ''), 'latin1')]);
    }),
  );
  const cab = Buffer.from('RIFF\0\0\0\0WEBP', 'latin1');
  cab.writeUInt32LE(c.length + 4, 4);
  return Buffer.concat([cab, c]);
};

describe('JPEG', () => {
  it('quita lugar, autor, comentarios, miniaturas y lo que va detrás; conserva color e imagen', () => {
    const r = limpiarImagen(jpeg(1))!;
    expect(r.tipo).toBe('image/jpeg');
    expect(r.datos).toEqual(Buffer.concat([SOI, ICC, TABLA, DATOS, TABLA, DATOS, EOI]));
  });
  it('conserva la orientación, y solo eso, de los datos Exif', () => {
    for (const orden of ['II', 'MM'] as const) {
      const r = limpiarImagen(jpeg(6, orden))!;
      expect(r.datos.includes('GPS')).toBe(false);
      expect(r.datos.includes(Buffer.from('011200030000000100060000', 'hex'))).toBe(true);
      // Limpiar otra vez no cambia nada.
      expect(limpiarImagen(r.datos)!.datos).toEqual(r.datos);
    }
  });
  it('una cortada o sin imagen no vale', () => {
    expect(limpiarImagen(jpeg(1).subarray(0, 120))).toBeNull();
    expect(limpiarImagen(Buffer.concat([SOI, TABLA, EOI]))).toBeNull();
  });
});

it('PNG: sin textos, fecha ni Exif, y nada detrás del final', () => {
  const sucia = Buffer.concat([png(['IHDR', 'x'], ['tEXt', 'autor'], ['eXIf', 'GPS'], ['tIME', 'hoy'], ['IDAT', 'pixeles'], ['IEND', '']), Buffer.from('detras')]);
  expect(limpiarImagen(sucia)).toEqual({ tipo: 'image/png', datos: png(['IHDR', 'x'], ['IDAT', 'pixeles'], ['IEND', '']) });
  expect(limpiarImagen(png(['IHDR', 'x'], ['IDAT', 'pixeles']))).toBeNull();
});

it('WebP: sin Exif ni XMP, y sin las marcas que los anuncian', () => {
  const sucia = webp(['VP8X', '\x1c234567890'], ['ICCP', 'color'], ['VP8 ', 'pixeles'], ['EXIF', 'GPS'], ['XMP ', 'autor']);
  expect(limpiarImagen(sucia)).toEqual({ tipo: 'image/webp', datos: webp(['VP8X', '\x10234567890'], ['ICCP', 'color'], ['VP8 ', 'pixeles']) });
});

it('lo que no es una fotografía se rechaza aunque lo diga su nombre', () => {
  for (const x of ['', '<svg onload=alert(1)>', '%PDF-1.7', 'GIF89a', '<html>']) expect(limpiarImagen(Buffer.from(x))).toBeNull();
});
