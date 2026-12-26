/**
 * Documentos en PDF con la marca de Nubimio: contratos, anexos y justificantes
 * de firma. Una sola plantilla para todos: el logotipo y la tipografía de la
 * web (`marcapdf.ts`), tinta sobre blanco y el cian solo en el cursor del
 * logotipo.
 *
 * Escribe el PDF a mano, sin librerías (`pdfbase.ts`), y es pura: el
 * resultado depende solo de los datos que recibe (la fecha de creación
 * incluida). Importa porque la huella SHA-256 del fichero es lo que se firma.
 *
 * El cuerpo llega en un Markdown mínimo: `# título de un documento entero`,
 * `## título`, `- punto de lista`, `**negrita**` y párrafos separados por una
 * línea en blanco. Nada más: un
 * texto legal no necesita más y cualquier otra marca se imprime tal cual.
 */
import { FIGTREE_NORMAL } from './marcapdf';
import { ALTO_PAGINA, ANCHO_PAGINA, POZO, RAYA, TINTA, TINTA_2, altoLogo, ancho, cadena, fuenteDe, legible, n, opsLogo, serializarPdf } from './pdfbase';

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

const ANCHO = ANCHO_PAGINA;
const ALTO = ALTO_PAGINA;
const MARGEN = 60;
const DERECHA = ANCHO - MARGEN;
const UTIL = DERECHA - MARGEN;
const Y_MINIMO = 82;
/** Hasta aquí (en puntos), un apartado se mantiene junto en una página. */
const APARTADO_CORTO = 230;

const CUERPO = 9.5;
/** Lo que ocupa el recuadro de las firmas, con sus nombres. */
const ALTO_FIRMAS = 140;
const INTERLINEA = 14;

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
    ops.push(opsLogo(x, base, anchoLogo));
  };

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
  const altoDeBloque = (b: string): number => (b.startsWith('## ') ? 52 : b.split('\n').reduce((t, l) => t + lineasDe(l, UTIL - 16, CUERPO).length * INTERLINEA + 6, 0));
  const altoCierre = bloques.slice(Math.max(ultimo, 0)).reduce((s, b) => s + altoDeBloque(b), 14 + ALTO_FIRMAS + (d.cierre ? 28 : 0));
  // Un apartado corto pasa entero a la página siguiente: así su título no se queda con la mitad.
  const altoApartado = (desde: number): number => {
    const fin = bloques.findIndex((b, i) => i > desde && b.startsWith('## '));
    return bloques.slice(desde, fin < 0 ? undefined : fin).reduce((s, b) => s + altoDeBloque(b), 0);
  };
  for (const [i, b] of bloques.entries()) {
    if (b.startsWith('## ') || b.startsWith('# ')) {
      y -= 8;
      if (i === ultimo && altoCierre < ALTO - 98 - Y_MINIMO) asegura(altoCierre);
      // Los anexos y los documentos enteros no son una cláusula más: filete encima y más cuerpo.
      if (b.startsWith('## Anexo ') || b.startsWith('# ')) {
        y -= 6;
        asegura(40 + INTERLINEA * 2);
        // Al empezar una página ya está el filete de la cabecera.
        if (y < ALTO - 98 - 10) {
          raya(MARGEN, DERECHA, y + 8);
          y -= 16;
        }
        for (const l of lineasDe(b.slice(b.startsWith('# ') ? 2 : 3), UTIL, 14, true)) {
          pinta(l, MARGEN, y, 14);
          y -= 19;
        }
        y -= 3;
        continue;
      }
      // Un título nunca se queda solo al pie: arrastra al menos dos líneas.
      const alto = altoApartado(i);
      asegura(alto <= APARTADO_CORTO ? alto : 18 + INTERLINEA * 2);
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
        // La raya no puede quedar sola al pie: `parrafo` pasa junto las dos primeras líneas.
        asegura(INTERLINEA * Math.min(2, lineasDe(p, DERECHA - MARGEN - 16, CUERPO).length));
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

  return serializarPdf(paginas, d, recuadro);
}
