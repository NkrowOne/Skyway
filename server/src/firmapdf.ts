/**
 * La firma manuscrita del titular sobre un contrato que ha generado
 * `contratopdf.ts`. No rehace el documento: añade detrás una actualización
 * incremental (PDF 32000-1, 7.5.6), así que el borrador que se revisó sigue
 * entero, byte a byte, al principio del que se envía. Sin librerías, como el
 * resto de los PDF de la casa.
 */
import { promisify } from 'node:util';
import { deflate, inflate } from 'node:zlib';
import { aWinAnsi, cadena, n } from './invoicepdf';
import { FIGTREE_NORMAL } from './marcapdf';

const deflateAsync = promisify(deflate);
const inflateAsync = promisify(inflate) as (b: Buffer, o: { maxOutputLength: number }) => Promise<Buffer>;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Lado máximo de la imagen: a 5 cm de ancho son más de 1.000 ppp. */
const MAX_LADO = 2000;

export interface ImagenFirma {
  ancho: number;
  alto: number;
  rgb: Buffer;
  alfa: Buffer;
}

/** Un PNG con transparencia (RGBA de 8 bits, sin entrelazar), que es como se guarda una firma. Null si es otra cosa. */
export async function leerFirmaPng(b: Buffer): Promise<ImagenFirma | null> {
  if (b.length < 45 || !b.subarray(0, 8).equals(PNG) || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  const ancho = b.readUInt32BE(16);
  const alto = b.readUInt32BE(20);
  if (!ancho || !alto || ancho > MAX_LADO || alto > MAX_LADO || b[24] !== 8 || b[25] !== 6 || b[28] !== 0) return null;
  const trozos: Buffer[] = [];
  for (let p = 8; p + 12 <= b.length; ) {
    const largo = b.readUInt32BE(p);
    if (b.toString('latin1', p + 4, p + 8) === 'IDAT') trozos.push(b.subarray(p + 8, p + 8 + largo));
    p += 12 + largo;
  }
  const paso = ancho * 4;
  const total = (paso + 1) * alto;
  let crudo: Buffer;
  try {
    crudo = await inflateAsync(Buffer.concat(trozos), { maxOutputLength: total });
  } catch {
    return null;
  }
  if (crudo.length !== total) return null;
  const rgb = Buffer.alloc(ancho * alto * 3);
  const alfa = Buffer.alloc(ancho * alto);
  let previa: Buffer = Buffer.alloc(paso);
  for (let fila = 0; fila < alto; fila++) {
    const inicio = fila * (paso + 1);
    const filtro = crudo[inicio];
    const linea = crudo.subarray(inicio + 1, inicio + 1 + paso);
    if (filtro > 4) return null;
    for (let i = 0; i < paso; i++) {
      const a = i >= 4 ? linea[i - 4] : 0;
      const arriba = previa[i];
      const c = i >= 4 ? previa[i - 4] : 0;
      let suma = 0;
      if (filtro === 1) suma = a;
      else if (filtro === 2) suma = arriba;
      else if (filtro === 3) suma = (a + arriba) >> 1;
      else if (filtro === 4) {
        const p = a + arriba - c;
        const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - arriba), Math.abs(p - c)];
        suma = pa <= pb && pa <= pc ? a : pb <= pc ? arriba : c;
      }
      linea[i] = (linea[i] + suma) & 0xff;
    }
    for (let x = 0; x < ancho; x++) {
      linea.copy(rgb, (fila * ancho + x) * 3, x * 4, x * 4 + 3);
      alfa[fila * ancho + x] = linea[x * 4 + 3];
    }
    previa = linea;
  }
  return { ancho, alto, rgb, alfa };
}

/** La página con el recuadro de Nubimio, tal como la escribe `contratopdf.ts`. */
const PAGINA = /(?:^|\n)(\d+) 0 obj\n(<< \/Type \/Page (?:(?!endobj)[\s\S])*?\/NubimioFirma \[([\d. ]+)\](?:(?!endobj)[\s\S])*?>>)\nendobj/;

/** ¿Tiene este PDF el recuadro donde va la firma? Uno subido o de antes de este cambio, no. */
export const admiteFirma = (pdf: Buffer): boolean => PAGINA.test(pdf.toString('latin1'));

async function flujo(contenido: Buffer, diccionario: string): Promise<Buffer> {
  const c = await deflateAsync(contenido, { level: 9 });
  return Buffer.concat([Buffer.from(`<< ${diccionario}/Length ${c.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), c, Buffer.from('\nendstream', 'latin1')]);
}

/** Pone la firma, y a su derecha el lugar y la fecha, en el recuadro de Nubimio. */
export async function estamparFirma(pdf: Buffer, firma: ImagenFirma, lineas: readonly string[]): Promise<Buffer> {
  const t = pdf.toString('latin1');
  const pagina = PAGINA.exec(t);
  const previo = /startxref\n(\d+)\n%%EOF\n$/.exec(t);
  const cola = /trailer\n<< \/Size (\d+) (\/Root \d+ 0 R \/Info \d+ 0 R) >>/.exec(t);
  if (!pagina || !previo || !cola) throw new Error('El PDF no tiene el recuadro de la firma.');
  const [x, y, w, h] = pagina[3].split(' ').map(Number);
  const primero = Number(cola[1]);

  const alto = Math.min(h, ((w * 0.45) / firma.ancho) * firma.alto);
  const ancho = (alto / firma.alto) * firma.ancho;
  const xTexto = x + ancho + 12;
  const hueco = x + w - xTexto;
  const ops = [`q ${n(ancho)} 0 0 ${n(alto)} ${n(x)} ${n(y + (h - alto) / 2)} cm /Firma Do Q`];
  lineas.forEach((l, i) => {
    const bytes = aWinAnsi(l).reduce((s, b) => s + (FIGTREE_NORMAL.anchos[b] ?? 0), 0) / 1000;
    const tam = Math.min(8.5, hueco / Math.max(bytes, 0.001));
    ops.push(`BT /F1 ${n(tam)} Tf 0.075 0.098 0.157 rg ${n(xTexto)} ${n(y + h / 2 + 2 - i * 11)} Td ${cadena(l)} Tj ET`);
  });

  const medidas = `/Type /XObject /Subtype /Image /Width ${firma.ancho} /Height ${firma.alto} /BitsPerComponent 8 `;
  const nuevos: [number, Buffer][] = [
    [Number(pagina[1]), Buffer.from(
      pagina[2]
        .replace(/ \/NubimioFirma \[[\d. ]+\]/, '')
        .replace('/Resources << ', `/Resources << /XObject << /Firma ${primero} 0 R >> `)
        .replace(/\/Contents (\d+ 0 R)/, `/Contents [$1 ${primero + 2} 0 R]`),
      'latin1',
    )],
    [primero, await flujo(firma.rgb, `${medidas}/ColorSpace /DeviceRGB /SMask ${primero + 1} 0 R `)],
    [primero + 1, await flujo(firma.alfa, `${medidas}/ColorSpace /DeviceGray `)],
    [primero + 2, await flujo(Buffer.from(ops.join('\n'), 'latin1'), '')],
  ];
  const partes: Buffer[] = [pdf];
  let pos = pdf.length;
  const tabla: string[] = ['0 1\n0000000000 65535 f \n'];
  for (const [num, cuerpo] of nuevos) {
    const b = Buffer.concat([Buffer.from(`${num} 0 obj\n`, 'latin1'), cuerpo, Buffer.from('\nendobj\n', 'latin1')]);
    tabla.push(`${num} 1\n${String(pos).padStart(10, '0')} 00000 n \n`);
    partes.push(b);
    pos += b.length;
  }
  partes.push(Buffer.from(`xref\n${tabla.join('')}trailer\n<< /Size ${primero + 3} ${cola[2]} /Prev ${previo[1]} >>\nstartxref\n${pos}\n%%EOF\n`, 'latin1'));
  return Buffer.concat(partes);
}
