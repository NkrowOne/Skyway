/**
 * Piezas comunes de los PDF que escribe Skyway a mano, sin librerías: contratos
 * y justificantes (`contratopdf.ts`) y facturas y presupuestos (`invoicepdf.ts`).
 * La codificación del texto, los colores, el logotipo, Figtree incrustada y el
 * montaje del fichero son los mismos en todos, para que un documento de Nubimio
 * se reconozca sea cual sea.
 */
import { promisify } from 'node:util';
import { deflate } from 'node:zlib';
import { FIGTREE_NEGRITA, FIGTREE_NORMAL, FuentePdf, LOGO_ALTO, LOGO_ANCHO, LOGO_CURSOR, LOGO_LETRAS } from './marcapdf';

const deflateAsync = promisify(deflate);

/** A4, en puntos. */
export const ANCHO_PAGINA = 595.28;
export const ALTO_PAGINA = 841.89;

// Colores de la marca, en RGB de 0 a 1.
export const TINTA = '0.075 0.098 0.157';
export const TINTA_2 = '0.294 0.322 0.392';
export const RAYA = '0.863 0.875 0.902';
export const CIAN = '0.043 0.71 0.847';
export const POZO = '0.957 0.957 0.969';

/**
 * cp1252 NO es Latin-1 en el tramo 0x80–0x9F: ahí es donde Windows metió los
 * signos «de imprenta» (€, comillas tipográficas, rayas…). Este mapa traduce
 * esos puntos Unicode al byte que espera /WinAnsiEncoding; el resto del rango
 * alto coincide con Latin-1 y se copia tal cual.
 */
const WINANSI_ALTOS: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86,
  0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c,
  0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95,
  0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};

/**
 * Pasa el texto de UTF-16 (lo que maneja JS) a bytes cp1252. Se normaliza a NFC
 * antes porque una «ó» descompuesta (o + tilde combinante) no tiene byte propio
 * y acabaría como «o?». Lo que sigue sin equivalente se sustituye por '?': es
 * preferible una interrogación a un PDF con bytes que el visor no sabe pintar.
 */
export function aWinAnsi(texto: string): number[] {
  const bytes: number[] = [];
  for (const ch of texto.normalize('NFC')) {
    const cp = ch.codePointAt(0) ?? 0x3f;
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d) bytes.push(0x20);
    else if (cp >= 0x20 && cp <= 0x7e) bytes.push(cp);
    else if (cp >= 0xa0 && cp <= 0xff) bytes.push(cp);
    else bytes.push(WINANSI_ALTOS[cp] ?? 0x3f);
  }
  return bytes;
}

/**
 * Serializa el texto como cadena literal PDF. Los bytes no ASCII se escriben en
 * octal en lugar de en crudo para que el flujo de contenido siga siendo texto
 * plano y ningún byte suelto (un 0x0D, por ejemplo) se cuele como salto de línea.
 */
export function cadena(texto: string): string {
  let salida = '(';
  for (const b of aWinAnsi(texto)) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) salida += `\\${String.fromCharCode(b)}`;
    else if (b < 0x20 || b > 0x7e) salida += `\\${b.toString(8).padStart(3, '0')}`;
    else salida += String.fromCharCode(b);
  }
  return `${salida})`;
}

/** Fecha en el formato de metadatos PDF: D:AAAAMMDDHHmmSSZ. */
export function fmtFechaPdf(ms: number): string {
  const d = new Date(ms);
  const p = (v: number): string => String(v).padStart(2, '0');
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

/** Números para el flujo de contenido: dos decimales, sin notación exponencial ni «-0». */
export function n(valor: number): string {
  const v = Math.round((Number.isFinite(valor) ? valor : 0) * 100) / 100;
  return Object.is(v, -0) ? '0' : String(v);
}

/**
 * Figtree recortada no trae las letras de otros alfabetos latinos: «Š» o «ć»
 * se quedan sin su tilde en lugar de salir como una interrogación. El nombre
 * de una persona tiene que leerse.
 */
export function legible(texto: string): string {
  let salida = '';
  for (const ch of texto.normalize('NFC')) {
    const [b] = aWinAnsi(ch);
    const falta = (b === 0x3f && ch !== '?') || (b !== 0x20 && b !== undefined && FIGTREE_NORMAL.anchos[b] === 0);
    salida += falta ? ch.normalize('NFD').replace(/\p{Diacritic}/gu, '') : ch;
  }
  return salida;
}

export function ancho(texto: string, tam: number, fuente: FuentePdf): number {
  let suma = 0;
  for (const b of aWinAnsi(texto)) suma += fuente.anchos[b] ?? 0;
  return (suma * tam) / 1000;
}

/** Operadores que pintan el logotipo, con su esquina inferior izquierda en (x, base). */
export function opsLogo(x: number, base: number, anchoLogo: number): string {
  const e = anchoLogo / LOGO_ANCHO;
  return `q ${e.toFixed(6)} 0 0 ${e.toFixed(6)} ${n(x)} ${n(base)} cm ${TINTA} rg ${LOGO_LETRAS} f ${CIAN} rg ${LOGO_CURSOR} re f Q`;
}

export const altoLogo = (anchoLogo: number): number => (LOGO_ALTO / LOGO_ANCHO) * anchoLogo;

export const fuenteDe = (negrita: boolean): FuentePdf => (negrita ? FIGTREE_NEGRITA : FIGTREE_NORMAL);

async function flujo(contenido: Buffer, extra = ''): Promise<Buffer> {
  const c = await deflateAsync(contenido, { level: 6 });
  return Buffer.concat([Buffer.from(`<< /Length ${c.length} /Filter /FlateDecode${extra} >>\nstream\n`, 'latin1'), c, Buffer.from('\nendstream', 'latin1')]);
}

/** Una fuente TrueType incrustada: el diccionario, su descriptor y el fichero. */
function fuentePdf(f: FuentePdf, descriptor: number, fichero: number): [string, string] {
  const anchos = f.anchos.slice(32).join(' ');
  return [
    `<< /Type /Font /Subtype /TrueType /BaseFont /${f.nombre} /Encoding /WinAnsiEncoding /FirstChar 32 /LastChar 255 /Widths [${anchos}] /FontDescriptor ${descriptor} 0 R >>`,
    `<< /Type /FontDescriptor /FontName /${f.nombre} /Flags 32 /FontBBox [${f.caja.join(' ')}] /ItalicAngle 0 /Ascent ${f.ascendente}` +
      ` /Descent ${f.descendente} /CapHeight ${f.mayusculas} /StemV ${f.grosor} /FontFile2 ${fichero} 0 R >>`,
  ];
}

/** Monta el fichero: objetos, tabla xref con los offsets reales y trailer. */
export async function serializarPdf(
  paginas: string[][],
  d: { titulo: string; autor: string; creado: number | null },
  /** Página y recuadro donde `firmapdf.ts` estampa después la firma del titular. */
  recuadro: { pagina: number; caja: string } | null = null,
): Promise<Buffer> {
  const objetos: (string | Buffer)[] = [];
  // 1 catálogo, 2 páginas, 3-5 fuente normal, 6-8 negrita, 9 información y,
  // desde el 10, pares (contenido, página).
  const numPagina = (i: number): number => 11 + i * 2;
  objetos.push('<< /Type /Catalog /Pages 2 0 R /Lang (es-ES) /ViewerPreferences << /DisplayDocTitle true >> >>');
  objetos.push(`<< /Type /Pages /Kids [${paginas.map((_, i) => `${numPagina(i)} 0 R`).join(' ')}] /Count ${paginas.length} >>`);
  for (const [fuente, base] of [[FIGTREE_NORMAL, 3], [FIGTREE_NEGRITA, 6]] as const) {
    objetos.push(...fuentePdf(fuente, base + 1, base + 2), await flujo(fuente.ttf, ` /Length1 ${fuente.ttf.length}`));
  }
  objetos.push(`<< /Title ${cadena(d.titulo)} /Author ${cadena(d.autor)} /Producer (Skyway) /Creator (Skyway)${d.creado == null ? '' : ` /CreationDate ${cadena(fmtFechaPdf(d.creado))}`} >>`);
  const contenidos = await Promise.all(paginas.map((p) => flujo(Buffer.from(p.join('\n'), 'latin1'))));
  contenidos.forEach((c, i) => {
    objetos.push(c);
    objetos.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(ANCHO_PAGINA)} ${n(ALTO_PAGINA)}] /Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>${recuadro?.pagina === i ? ` /NubimioFirma [${recuadro.caja}]` : ''} /Contents ${numPagina(i) - 1} 0 R >>`,
    );
  });

  const partes: Buffer[] = [];
  let pos = 0;
  const escribe = (b: Buffer): void => {
    partes.push(b);
    pos += b.length;
  };
  escribe(Buffer.from('%PDF-1.5\n%\xe2\xe3\xcf\xd3\n', 'latin1'));
  const offsets: number[] = [];
  objetos.forEach((o, i) => {
    offsets.push(pos);
    escribe(Buffer.from(`${i + 1} 0 obj\n`, 'latin1'));
    escribe(typeof o === 'string' ? Buffer.from(o, 'latin1') : o);
    escribe(Buffer.from('\nendobj\n', 'latin1'));
  });
  const xref = pos;
  escribe(
    Buffer.from(
      `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}` +
        `trailer\n<< /Size ${objetos.length + 1} /Root 1 0 R /Info 9 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
      'latin1',
    ),
  );
  return Buffer.concat(partes);
}
