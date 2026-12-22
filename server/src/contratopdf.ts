/**
 * Documentos en PDF con la marca de Nubimio: contratos, anexos y justificantes
 * de firma. Una sola plantilla para todos: el logotipo y la tipografía de la
 * web (`marcapdf.ts`), tinta sobre blanco y el cian solo en el cursor del
 * logotipo.
 *
 * Como `invoicepdf.ts`, escribe el PDF a mano, sin librerías, y es pura: el
 * resultado depende solo de los datos que recibe (la fecha de creación
 * incluida). Importa porque la huella SHA-256 del fichero es lo que se firma.
 *
 * El cuerpo llega en un Markdown mínimo: `## título`, `- punto de lista`,
 * `**negrita**` y párrafos separados por una línea en blanco. Nada más: un
 * texto legal no necesita más y cualquier otra marca se imprime tal cual.
 */
import { promisify } from 'node:util';
import { deflate } from 'node:zlib';
import { aWinAnsi, cadena, fmtFechaPdf, n } from './invoicepdf';
import { FIGTREE_NEGRITA, FIGTREE_NORMAL, FuentePdf, LOGO_ALTO, LOGO_ANCHO, LOGO_CURSOR, LOGO_LETRAS } from './marcapdf';

const deflateAsync = promisify(deflate);

export interface ParteDocumento {
  /** «El Cliente», «Nubimio». */
  rotulo: string;
  filas: { rotulo: string; valor: string }[];
}

export interface DocumentoPdf {
  /** Arriba a la derecha, y tras el título en las demás páginas. */
  referencia?: string;
  titulo: string;
  subtitulo?: string;
  /** Datos de cabecera en una línea: referencia, versión y fecha. */
  datos: string[];
  /** Texto antes de las partes (de qué trata el documento). */
  entrada?: string;
  partes?: ParteDocumento[];
  cuerpo: string;
  /** Recuadros para firmar en papel, uno por parte, con el nombre de quien firma. */
  firmas?: { rotulo: string; nombre: string; detalle: string; /** Solo en la de Nubimio: la fecha del documento. En su recuadro va la firma del titular (`firmapdf.ts`). */ fecha?: string; /** El cliente ya lo aceptó en línea: lo dice su recuadro, sin sitio para firmar. */ aceptado?: string }[];
  /** Frase antes de los recuadros. */
  cierre?: string;
  /** Izquierda del pie de cada página. */
  pie: string;
  /** Autor en las propiedades del fichero. */
  autor: string;
  /** Instante de creación (ms). Va en los metadatos. */
  creado: number;
}

const ANCHO = 595.28;
const ALTO = 841.89;
const MARGEN = 60;
const DERECHA = ANCHO - MARGEN;
const UTIL = DERECHA - MARGEN;
const Y_MINIMO = 82;
const TINTA = '0.075 0.098 0.157';
const TINTA_2 = '0.294 0.322 0.392';
const RAYA = '0.863 0.875 0.902';
const CIAN = '0.043 0.71 0.847';
const POZO = '0.957 0.957 0.969';

const CUERPO = 9.5;
/** Lo que ocupa el recuadro de las firmas, con sus nombres. */
const ALTO_FIRMAS = 140;
const INTERLINEA = 14;

/**
 * Figtree recortada no trae las letras de otros alfabetos latinos: «Š» o «ć»
 * se quedan sin su tilde en lugar de salir como una interrogación. El nombre
 * de una persona tiene que leerse.
 */
function legible(texto: string): string {
  let salida = '';
  for (const ch of texto.normalize('NFC')) {
    const [b] = aWinAnsi(ch);
    const falta = (b === 0x3f && ch !== '?') || (b !== 0x20 && b !== undefined && FIGTREE_NORMAL.anchos[b] === 0);
    salida += falta ? ch.normalize('NFD').replace(/\p{Diacritic}/gu, '') : ch;
  }
  return salida;
}

function ancho(texto: string, tam: number, fuente: FuentePdf): number {
  let suma = 0;
  for (const b of aWinAnsi(texto)) suma += fuente.anchos[b] ?? 0;
  return (suma * tam) / 1000;
}

interface Trozo {
  texto: string;
  negrita: boolean;
}

/** Separa `**negrita**` del resto. Unos asteriscos sin cerrar se imprimen tal cual. */
function trozosDe(texto: string): Trozo[] {
  return texto
    .split(/(\*\*[^*]+\*\*)/)
    .filter(Boolean)
    .map((t) => (/^\*\*[^*]+\*\*$/.test(t) ? { texto: t.slice(2, -2), negrita: true } : { texto: t, negrita: false }));
}

const fuenteDe = (negrita: boolean): FuentePdf => (negrita ? FIGTREE_NEGRITA : FIGTREE_NORMAL);

/** Parte un texto con negritas en líneas de como mucho `max` puntos. */
function lineasDe(texto: string, max: number, tam: number, negrita = false): Trozo[][] {
  const lineas: Trozo[][] = [];
  let linea: Trozo[] = [];
  let usado = 0;
  const cerrar = () => {
    lineas.push(linea);
    linea = [];
    usado = 0;
  };
  const poner = (palabra: string, enNegrita: boolean) => {
    const ultimo = linea[linea.length - 1];
    if (ultimo && ultimo.negrita === enNegrita) ultimo.texto += palabra;
    else linea.push({ texto: palabra, negrita: enNegrita });
    usado += ancho(palabra, tam, fuenteDe(enNegrita));
  };
  for (const t of trozosDe(legible(texto))) {
    const enNegrita = negrita || t.negrita;
    // Se parte solo por espacios normales: uno duro («30 €») mantiene unido lo que une.
    for (const pieza of t.texto.split(/([ \t\n]+)/)) {
      if (!pieza) continue;
      const espacio = /^[ \t\n]+$/.test(pieza);
      const f = fuenteDe(enNegrita);
      if (espacio) {
        if (linea.length > 0) poner(' ', enNegrita);
        continue;
      }
      if (usado + ancho(pieza, tam, f) > max && linea.length > 0) cerrar();
      // Una pieza más ancha que la caja (una huella, una dirección web) se parte.
      let resto = pieza;
      while (ancho(resto, tam, f) > max && resto.length > 1) {
        let corte = 1;
        while (corte < resto.length && ancho(resto.slice(0, corte + 1), tam, f) <= max) corte++;
        poner(resto.slice(0, corte), enNegrita);
        cerrar();
        resto = resto.slice(corte);
      }
      poner(resto, enNegrita);
    }
  }
  if (linea.length > 0) cerrar();
  return lineas;
}

export async function renderDocumentoPdf(d: DocumentoPdf): Promise<Buffer> {
  const paginas: string[][] = [];
  /** Página y recuadro donde se estampará la firma del titular. */
  let recuadro: { pagina: number; caja: string } | null = null;
  let ops: string[] = [];
  let y = 0;

  const texto = (x: number, base: number, t: string, tam: number, negrita = false, color = TINTA): void => {
    if (t) ops.push(`BT /${negrita ? 'F2' : 'F1'} ${n(tam)} Tf ${color} rg ${n(x)} ${n(base)} Td ${cadena(legible(t))} Tj ET`);
  };
  const textoDer = (t: string, base: number, tam: number, negrita = false, color = TINTA): void => {
    texto(DERECHA - ancho(legible(t), tam, fuenteDe(negrita)), base, t, tam, negrita, color);
  };
  const pinta = (linea: Trozo[], x: number, base: number, tam: number, color = TINTA): void => {
    let cx = x;
    for (const t of linea) {
      texto(cx, base, t.texto, tam, t.negrita, color);
      cx += ancho(t.texto, tam, fuenteDe(t.negrita));
    }
  };
  const raya = (x1: number, x2: number, base: number, color = RAYA, grosor = 0.75): void => {
    ops.push(`q ${color} RG ${n(grosor)} w ${n(x1)} ${n(base)} m ${n(x2)} ${n(base)} l S Q`);
  };
  const logo = (x: number, base: number, anchoLogo: number): void => {
    const e = anchoLogo / LOGO_ANCHO;
    ops.push(`q ${e.toFixed(6)} 0 0 ${e.toFixed(6)} ${n(x)} ${n(base)} cm ${TINTA} rg ${LOGO_LETRAS} f ${CIAN} rg ${LOGO_CURSOR} re f Q`);
  };
  const altoLogo = (anchoLogo: number): number => (LOGO_ALTO / LOGO_ANCHO) * anchoLogo;

  const nuevaPagina = (): void => {
    ops = [];
    paginas.push(ops);
    if (paginas.length === 1) {
      y = ALTO - 56;
      return;
    }
    logo(MARGEN, ALTO - 56, 56);
    textoDer([d.titulo, d.referencia].filter(Boolean).join('  ·  '), ALTO - 53, 8, false, TINTA_2);
    raya(MARGEN, DERECHA, ALTO - 68);
    y = ALTO - 98;
  };
  const asegura = (alto: number): void => {
    if (y - alto < Y_MINIMO) nuevaPagina();
  };
  const parrafo = (t: string, o: { x?: number; tam?: number; interlinea?: number; color?: string; despues?: number } = {}): void => {
    const x = o.x ?? MARGEN;
    const tam = o.tam ?? CUERPO;
    const alto = o.interlinea ?? INTERLINEA;
    const lineas = lineasDe(t, DERECHA - x, tam);
    lineas.forEach((l, i) => {
      // Ni la primera línea sola al pie ni la última sola en la página siguiente.
      asegura(i === 0 ? alto * Math.min(2, lineas.length) : i === lineas.length - 2 ? alto * 2 : alto);
      pinta(l, x, y, tam, o.color);
      y -= alto;
    });
    y -= o.despues ?? 6;
  };

  // --- cabecera ---
  nuevaPagina();
  logo(MARGEN, y - altoLogo(118) + 14, 118);
  if (d.referencia) textoDer(d.referencia, y, 9, true);
  y -= 74;
  for (const l of lineasDe(d.titulo, UTIL, 25, true)) {
    pinta(l, MARGEN, y, 25);
    y -= 29;
  }
  y += 5;
  if (d.subtitulo) {
    for (const l of lineasDe(d.subtitulo, UTIL, 11.5)) {
      pinta(l, MARGEN, y, 11.5, TINTA_2);
      y -= 16;
    }
  }
  y -= 4;
  for (const l of lineasDe(d.datos.filter(Boolean).join('  ·  '), UTIL, 8.5)) {
    pinta(l, MARGEN, y, 8.5, TINTA_2);
    y -= 12;
  }
  y -= 8;
  raya(MARGEN, DERECHA, y, TINTA, 1);
  y -= 26;
  if (d.entrada) for (const p of d.entrada.split(/\n{2,}/)) parrafo(p.trim());

  // --- partes, en dos columnas ---
  if (d.partes?.length) {
    const hueco = 28;
    const col = (UTIL - hueco) / 2;
    const columnas = d.partes.slice(0, 2).map((p) => ({
      rotulo: p.rotulo,
      filas: p.filas.filter((f) => f.valor.trim()).map((f) => ({ rotulo: f.rotulo, lineas: lineasDe(f.valor, col, CUERPO) })),
    }));
    const altoDe = (c: (typeof columnas)[number]): number => 24 + c.filas.reduce((s, f) => s + 12 + f.lineas.length * 13 + 5, 0);
    const alto = Math.max(...columnas.map(altoDe));
    y -= 8;
    asegura(alto + 10);
    const inicio = y;
    columnas.forEach((c, i) => {
      const x = MARGEN + i * (col + hueco);
      let cy = inicio;
      texto(x, cy, c.rotulo, 11, true);
      raya(x, x + col, cy - 7);
      cy -= 24;
      for (const f of c.filas) {
        texto(x, cy, f.rotulo, 8, false, TINTA_2);
        cy -= 12;
        for (const l of f.lineas) {
          pinta(l, x, cy, CUERPO);
          cy -= 13;
        }
        cy -= 5;
      }
    });
    y = inicio - alto - 12;
  }

  // --- cuerpo ---
  const bloques = d.cuerpo.replace(/\r/g, '').split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
  // Las firmas no van solas en una página: si no caben tras el último apartado,
  // el apartado entero pasa con ellas.
  const ultimo = d.firmas?.length ? bloques.map((b) => b.startsWith('## ')).lastIndexOf(true) : -1;
  const altoCierre = bloques
    .slice(Math.max(ultimo, 0))
    .reduce((s, b) => s + (b.startsWith('## ') ? 52 : b.split('\n').reduce((t, l) => t + lineasDe(l, UTIL - 16, CUERPO).length * INTERLINEA + 6, 0)), 14 + ALTO_FIRMAS + (d.cierre ? 28 : 0));
  for (const [i, b] of bloques.entries()) {
    if (b.startsWith('## ')) {
      y -= 8;
      if (i === ultimo && altoCierre < ALTO - 98 - Y_MINIMO) asegura(altoCierre);
      // Los anexos no son una cláusula más: filete encima y más cuerpo.
      if (b.startsWith('## Anexo ')) {
        y -= 6;
        asegura(40 + INTERLINEA * 2);
        // Al empezar una página ya está el filete de la cabecera.
        if (y < ALTO - 98 - 10) {
          raya(MARGEN, DERECHA, y + 8);
          y -= 16;
        }
        for (const l of lineasDe(b.slice(3), UTIL, 14, true)) {
          pinta(l, MARGEN, y, 14);
          y -= 19;
        }
        y -= 3;
        continue;
      }
      // Un título nunca se queda solo al pie: arrastra al menos dos líneas.
      asegura(18 + INTERLINEA * 2);
      for (const l of lineasDe(b.slice(3), UTIL, 11.5, true)) {
        pinta(l, MARGEN, y, 11.5);
        y -= 16;
      }
      y -= 2;
      continue;
    }
    const lineas = b.split('\n');
    if (lineas.every((l) => /^(- |\s)/.test(l))) {
      const puntos: string[] = [];
      for (const l of lineas) {
        if (l.startsWith('- ')) puntos.push(l.slice(2));
        else puntos[puntos.length - 1] += ` ${l.trim()}`;
      }
      puntos.forEach((p, i) => {
        asegura(INTERLINEA);
        texto(MARGEN + 2, y, '–', CUERPO, false, TINTA_2);
        parrafo(p, { x: MARGEN + 16, despues: i === puntos.length - 1 ? 6 : 2 });
      });
      continue;
    }
    parrafo(lineas.join(' '));
  }

  // --- firmas en papel ---
  if (d.firmas?.length) {
    if (d.cierre) {
      y -= 8;
      asegura(INTERLINEA + 20 + ALTO_FIRMAS);
      parrafo(d.cierre);
    }
    const hueco = 28;
    const col = (UTIL - hueco) / 2;
    y -= 14;
    asegura(ALTO_FIRMAS);
    const inicio = y;
    d.firmas.slice(0, 2).forEach((f, i) => {
      const x = MARGEN + i * (col + hueco);
      texto(x, inicio, f.rotulo, 11, true);
      ops.push(`q ${POZO} rg ${n(x)} ${n(inicio - 78)} ${n(col)} 66 re f Q`);
      if (f.aceptado) lineasDe(f.aceptado, col - 24, 8.5).slice(0, 5).forEach((l, k) => pinta(l, x + 12, inicio - 28 - k * 11, 8.5));
      else raya(x + 12, x + col - 12, inicio - 64, TINTA_2, 0.5);
      if (f.fecha) recuadro = { pagina: paginas.length - 1, caja: [x + 12, inicio - 76, col - 24, 62].map(n).join(' ') };
      let cy = inicio - 90;
      if (!f.aceptado) texto(x, cy, f.fecha ? `Fecha: ${f.fecha}` : 'Firma y fecha. En línea, constan en el justificante.', 8, false, TINTA_2);
      cy -= 16;
      for (const l of lineasDe(f.nombre, col, CUERPO, true)) {
        pinta(l, x, cy, CUERPO);
        cy -= 13;
      }
      for (const l of lineasDe(f.detalle, col, 8.5)) {
        pinta(l, x, cy, 8.5, TINTA_2);
        cy -= 11;
      }
    });
    y = inicio - ALTO_FIRMAS;
  }

  // --- pie, cuando ya se sabe cuántas páginas hay ---
  paginas.forEach((p, i) => {
    ops = p;
    raya(MARGEN, DERECHA, 58);
    const numero = `Página ${i + 1} de ${paginas.length}`;
    const cabe = UTIL - ancho(numero, 7.5, FIGTREE_NORMAL) - 20;
    const [primera] = lineasDe(d.pie, cabe, 7.5);
    if (primera) pinta(primera, MARGEN, 44, 7.5, TINTA_2);
    textoDer(numero, 44, 7.5, false, TINTA_2);
  });

  return serializar(paginas, d, recuadro);
}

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
async function serializar(paginas: string[][], d: DocumentoPdf, recuadro: { pagina: number; caja: string } | null): Promise<Buffer> {
  const objetos: (string | Buffer)[] = [];
  // 1 catálogo, 2 páginas, 3-5 fuente normal, 6-8 negrita, 9 información y,
  // desde el 10, pares (contenido, página).
  const numPagina = (i: number): number => 11 + i * 2;
  objetos.push('<< /Type /Catalog /Pages 2 0 R /Lang (es-ES) /ViewerPreferences << /DisplayDocTitle true >> >>');
  objetos.push(`<< /Type /Pages /Kids [${paginas.map((_, i) => `${numPagina(i)} 0 R`).join(' ')}] /Count ${paginas.length} >>`);
  for (const [fuente, base] of [[FIGTREE_NORMAL, 3], [FIGTREE_NEGRITA, 6]] as const) {
    objetos.push(...fuentePdf(fuente, base + 1, base + 2), await flujo(fuente.ttf, ` /Length1 ${fuente.ttf.length}`));
  }
  objetos.push(`<< /Title ${cadena(d.titulo)} /Author ${cadena(d.autor)} /Producer (Skyway) /Creator (Skyway) /CreationDate ${cadena(fmtFechaPdf(d.creado))} >>`);
  const contenidos = await Promise.all(paginas.map((p) => flujo(Buffer.from(p.join('\n'), 'latin1'))));
  contenidos.forEach((c, i) => {
    objetos.push(c);
    objetos.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(ANCHO)} ${n(ALTO)}] /Resources << /Font << /F1 3 0 R /F2 6 0 R >> >>${recuadro?.pagina === i ? ` /NubimioFirma [${recuadro.caja}]` : ''} /Contents ${numPagina(i) - 1} 0 R >>`,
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
