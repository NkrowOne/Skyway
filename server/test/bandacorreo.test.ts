/**
 * Cabecera de los correos en imágenes opacas y logotipo del pie: Gmail en modo oscuro invierte
 * los fondos pero no las imágenes, y un logotipo blanco transparente dejaba de
 * leerse. La cabecera no puede depender del color que ponga el programa.
 */
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ALTO_CABECERA, CID_FONDO, CID_LOGO, CID_LOGO_PIE, CID_TIPO, piezasCorreo } from '../src/bandacorreo';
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

/** Lector de lo que escribe `piezasCorreo`: 8 bits por canal, sin filtros. */
function leer(imagen: Buffer): { ancho: number; alto: number; color: number; pixel: (x: number, y: number) => number[] } {
  const largo = imagen.readUInt32BE(33);
  const datos = zlib.inflateSync(imagen.subarray(41, 41 + largo));
  const ancho = imagen.readUInt32BE(16);
  const color = imagen[25]!;
  const n = color === 6 ? 4 : 3;
  return {
    ancho,
    alto: imagen.readUInt32BE(20),
    color,
    pixel: (x, y) => [...datos.subarray(y * (ancho * n + 1) + 1 + x * n, y * (ancho * n + 1) + 1 + (x + 1) * n)],
  };
}

const piezas = (logo: Buffer, ancho = 132, tipo = 'Factura') => piezasCorreo(logo, ancho, 'Nubimio', tipo);
const imagen = (logo: Buffer, cid: string, ancho?: number, tipo?: string) => leer(piezas(logo, ancho, tipo)!.imagenes.find((i) => i.cid === cid)!.content);
/** El logotipo en la cabecera, pintado a un píxel por punto. */
const cabecera = (logo: Buffer) => imagen(logo, CID_LOGO, logo.readUInt32BE(16));

describe('piezasCorreo', () => {
  it('cabecera: imágenes sin canal alfa, con la tinta dentro y el logotipo en blanco', () => {
    const b = imagen(LOGO_POR_DEFECTO_PNG, CID_LOGO);
    expect([b.ancho, b.alto, b.color]).toEqual([264, 2 * ALTO_CABECERA, 2]);
    for (const [x, y] of [[0, 0], [263, 159]] as const) expect(b.pixel(x, y)).toEqual(TINTA);
    let blancos = 0;
    let cian = 0;
    for (let y = 0; y < b.alto; y++) {
      for (let x = 0; x < b.ancho; x++) {
        const p = b.pixel(x, y);
        if (p.every((v) => v > 250)) blancos++;
        if (p[0]! < 40 && p[1]! > 150 && p[2]! > 180) cian++;
      }
    }
    expect(blancos).toBeGreaterThan(1000);
    expect(cian).toBeGreaterThan(50);
    const f = imagen(LOGO_POR_DEFECTO_PNG, CID_FONDO);
    expect([f.color, f.pixel(0, 0), f.pixel(1, 1)]).toEqual([2, TINTA, TINTA]);
    // Bulwark impone `height:auto`: un relleno cuadrado daba un bloque de 600 px de alto.
    expect([f.ancho, f.alto]).toEqual([1200, ALTO_CABECERA]);
    // Y `max-width:100%`: sin un máximo en px, la celda del logotipo se encogía a cero.
    expect(piezas(LOGO_POR_DEFECTO_PNG)!.cabecera).toContain('width:132px;max-width:132px;');
    expect(piezas(LOGO_POR_DEFECTO_PNG)!.cabecera).toContain('background-image:linear-gradient(#131928,#131928);');
  });

  it('el tipo de comunicación va pintado y como texto alternativo; si no cabe o no hay letra, fuera de la imagen', () => {
    const t = imagen(LOGO_POR_DEFECTO_PNG, CID_TIPO);
    expect([t.color, t.alto]).toEqual([2, 3 * ALTO_CABECERA]);
    let claros = 0;
    for (let y = 0; y < t.alto; y++) for (let x = 0; x < t.ancho; x++) if (t.pixel(x, y)[0]! > 150) claros++;
    expect(claros).toBeGreaterThan(500);
    expect(piezas(LOGO_POR_DEFECTO_PNG)!.cabecera).toContain('alt="Factura"');
    for (const tipo of ['Un tipo de comunicación demasiado largo', 'Счёт']) {
      const p = piezas(LOGO_POR_DEFECTO_PNG, 132, tipo)!;
      expect(p.tipoEnCabecera).toBe(false);
      expect(p.cabecera).not.toContain(CID_TIPO);
      expect(p.imagenes.map((i) => i.cid)).not.toContain(CID_TIPO);
    }
    expect(piezasCorreo(LOGO_POR_DEFECTO_PNG, 132, '"><b>', 'Factura')!.cabecera).toContain('alt="&quot;&gt;&lt;b&gt;"');
  });

  it('logotipo del pie: transparente y en un tono que se lee sobre blanco y sobre el fondo oscuro de Gmail', () => {
    const p = imagen(LOGO_POR_DEFECTO_PNG, CID_LOGO_PIE);
    expect(p.color).toBe(6);
    const luz = (c: number[]) => {
      const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    let transparentes = 0;
    let letra: number[] = [];
    for (let y = 0; y < p.alto; y++) {
      for (let x = 0; x < p.ancho; x++) {
        const c = p.pixel(x, y);
        if (c[3] === 0) transparentes++;
        else if (c[3] === 255 && c[0]! > 60) letra = c.slice(0, 3);
      }
    }
    expect(transparentes).toBeGreaterThan(500);
    expect(1.05 / (luz(letra) + 0.05)).toBeGreaterThan(3.5);
    expect((luz(letra) + 0.05) / (luz([0x20, 0x21, 0x24]) + 0.05)).toBeGreaterThan(3.5);
    // Un logotipo con su propio fondo no se puede separar: el pie lleva el nombre en texto.
    expect(piezas(png(1, 1, 8, 0, [[0, 255]]))!.logoPie).toBeNull();
  });

  it('mezcla la transparencia con la tinta y entiende los filtros', () => {
    const b = cabecera(png(2, 2, 8, 6, [[1, 255, 255, 255, 255, 0, 0, 0, 1], [2, 0, 0, 0, 0, 0, 0, 0, 0]]));
    expect(b.pixel(0, 39)).toEqual([255, 255, 255]);
    // Segundo píxel: 255 + 1 da alfa 0, así que es tinta. La segunda fila repite la primera.
    expect(b.pixel(1, 39)).toEqual(TINTA);
    expect(b.pixel(0, 40)).toEqual([255, 255, 255]);
    expect(b.pixel(0, 38)).toEqual(TINTA);
  });

  it('paleta con transparencia, gris de 1 bit y 16 bits por canal', () => {
    const paleta = [trozo('PLTE', Buffer.from([255, 0, 0, 0, 255, 0])), trozo('tRNS', Buffer.from([255, 0]))];
    const p = cabecera(png(2, 1, 8, 3, [[0, 0, 1]], paleta));
    expect(p.pixel(0, 40)).toEqual([255, 0, 0]);
    expect(p.pixel(1, 40)).toEqual(TINTA);
    const g = cabecera(png(2, 1, 1, 0, [[0, 0b10000000]]));
    expect(g.pixel(0, 40)).toEqual([255, 255, 255]);
    expect(g.pixel(1, 40)).toEqual([0, 0, 0]);
    expect(cabecera(png(1, 1, 16, 2, [[0, 255, 255, 0, 0, 255, 255]])).pixel(0, 40)).toEqual([255, 0, 255]);
  });

  it('un logotipo grande se reduce a tres píxeles por punto', () => {
    const b = imagen(png(1000, 100, 8, 0, Array.from({ length: 100 }, () => [0, ...Array<number>(1000).fill(255)])), CID_LOGO, 100);
    expect([b.ancho, b.alto]).toEqual([300, 240]);
    expect(b.pixel(299, 105)).toEqual([255, 255, 255]);
    expect(b.pixel(0, 134)).toEqual([255, 255, 255]);
    expect(b.pixel(0, 104)).toEqual(TINTA);
  });

  it('dañado, entrelazado o enorme: null, sin lanzar', () => {
    expect(piezas(Buffer.from('GIF89a'))).toBeNull();
    expect(piezas(LOGO_POR_DEFECTO_PNG.subarray(0, 200))).toBeNull();
    expect(piezas(png(1, 1, 8, 0, [[0, 255]], [], 1))).toBeNull();
    expect(piezas(png(4000, 4000, 8, 0, [[0]]))).toBeNull();
  });

  it('en el correo, la cabecera no lleva texto y cada imagen que se usa va adjunta', () => {
    const ctx = { brand: 'Nubimio', logo: LOGO_POR_DEFECTO_PNG, activity: 'Webs', address: '', publicUrl: '', supportEmail: '', whatsapp: '' };
    const correo = { heading: 'Título', paragraphs: ['Texto'], label: 'Factura' };
    const usadas = (html: string) => [...new Set([...html.matchAll(/cid:([^"]+)"/g)].map((m) => m[1]))].sort();
    const { html, imagenes } = renderBrandMail(correo, ctx);
    const fila = html.slice(html.indexOf('<tr><td bgcolor'), html.indexOf('<h1'));
    expect(fila.replace(/<[^>]+>/g, '')).toBe('');
    expect(usadas(html)).toEqual(imagenes.map((i) => i.cid).sort());
    expect(imagenes).toHaveLength(4);
    // Con dos adjuntos propios no caben las cuatro en Mailway: el pie, en texto.
    const corto = renderBrandMail(correo, ctx, { logoEnPie: false });
    expect(corto.html).toContain('Nubimio</strong> · Webs');
    expect(usadas(corto.html)).toEqual(corto.imagenes.map((i) => i.cid).sort());
    expect(corto.imagenes).toHaveLength(3);
    // Un tipo largo sale en texto sobre el título.
    expect(renderBrandMail({ ...correo, label: 'Un tipo de comunicación demasiado largo' }, ctx).html).toContain('demasiado largo</p><h1');
  });
});
