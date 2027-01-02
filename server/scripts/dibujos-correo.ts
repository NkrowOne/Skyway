/**
 * Genera `src/dibujoscorreo.ts`: el dibujo que lleva a la derecha la cabecera
 * de cada tipo de correo (`bandacorreo.ts`). Se ejecuta solo si cambia un
 * dibujo; el resultado se copia también a Mailway
 * (`server/src/core/dibujoscorreo.ts`).
 *
 *   NODE_PATH=$(npm root -g) npx tsx scripts/dibujos-correo.ts [--ver <carpeta>]
 *
 * Con `--ver` guarda además cada dibujo como PNG, para revisarlos. Necesita
 * Playwright, que no es una dependencia de Skyway.
 *
 * Todos siguen la misma idea: sobre la noche, la pantalla o el papel del que
 * habla el correo y un solo cursor cian, que señala dónde sigue la persona. Sin
 * importes, nombres ni fechas: podrían confundirse con los del correo.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';

const ANCHO = 360;
const ALTO = 176;
/** Píxeles por punto. */
const ESCALA = 2;

const TINTA = '#131928';
const NOCHE_2 = '#1d2538';
const NOCHE_3 = '#2a3349';
const RAYA = '#3a445c';
const PAPEL = '#f4f4f7';
const BLANCO = '#ffffff';
const LINEA = '#d5d9e2';
const GRIS = '#a7aebe';
const CIAN = '#0bb5d8';

const caja = (x: number, y: number, w: number, h: number, r: number, color: string, extra = '') =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${color}" ${extra}/>`;
/** Una línea de texto resumida en una barra. */
const barra = (x: number, y: number, w: number, color = LINEA, h = 6) => caja(x, y, w, h, h / 2, color);
const cursor = (x: number, y: number, w = 14, h = 4) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${CIAN}"/>`;
const trazo = (d: string, color: string, grosor = 3) =>
  `<path d="${d}" fill="none" stroke="${color}" stroke-width="${grosor}" stroke-linecap="round" stroke-linejoin="round"/>`;
/** Pieza que se apoya sobre otra: un filo de noche la separa sin sombras. */
const FILO = `stroke="${TINTA}" stroke-width="6" paint-order="stroke"`;

const DIBUJOS: Record<string, string> = {
  // El papel que se lee y se acepta: el cursor, en la firma.
  documento: [
    caja(196, 24, 190, 180, 14, NOCHE_2),
    barra(272, 48, 48, RAYA), barra(272, 64, 66, RAYA), barra(272, 80, 56, RAYA),
    caja(84, 20, 170, 190, 12, PAPEL, FILO),
    barra(104, 40, 66, TINTA, 10),
    barra(104, 66, 82), barra(212, 66, 22, GRIS),
    barra(104, 81, 64), barra(216, 81, 18, GRIS),
    barra(104, 96, 74), barra(208, 96, 26, GRIS),
    caja(104, 113, 130, 2, 0, LINEA),
    trazo('M106 148c7-20 15-20 13-5s8 5 12-4 8-3 8 3 7 4 12-2 7-1 8 2', TINTA, 3),
    cursor(166, 146, 16),
    `<circle cx="256" cy="120" r="24" fill="${NOCHE_3}" ${FILO}/>`,
    trazo('m246 121 7.5 7.5L267 113', PAPEL, 4),
  ].join(''),

  // El recibo y la tarjeta: el cursor, donde se escribe el número.
  pago: [
    caja(74, 18, 138, 190, 12, PAPEL),
    barra(94, 38, 50, TINTA, 10),
    barra(94, 64, 60), barra(94, 79, 44), barra(94, 94, 52),
    caja(94, 112, 98, 2, 0, LINEA),
    barra(94, 126, 32, TINTA, 9),
    caja(148, 56, 186, 112, 14, NOCHE_3, FILO),
    caja(166, 76, 30, 22, 5, GRIS),
    `<path d="M166 87h30M181 76v22" stroke="${NOCHE_3}" stroke-width="2"/>`,
    trazo('M302 78c5 5 5 13 0 18M309 73c8 8 8 20 0 28', GRIS, 3),
    ...[0, 1, 2].flatMap((g) => [0, 1, 2, 3].map((i) => `<circle cx="${170 + g * 38 + i * 7.4}" cy="122" r="2.5" fill="${PAPEL}"/>`)),
    cursor(281, 122, 16),
    barra(166, 144, 54, RAYA), barra(290, 144, 26, RAYA),
  ].join(''),

  // El navegador con la dirección a medio escribir.
  dominio: [
    caja(232, 46, 170, 160, 14, NOCHE_2),
    caja(320, 74, 60, 40, 8, NOCHE_3), barra(320, 126, 60, RAYA), barra(320, 140, 44, RAYA),
    caja(64, 20, 236, 190, 12, PAPEL, FILO),
    ...[80, 90, 100].map((x) => `<circle cx="${x}" cy="34" r="3" fill="${GRIS}"/>`),
    caja(80, 48, 204, 32, 16, BLANCO, `stroke="${LINEA}" stroke-width="1.5"`),
    `<circle cx="99" cy="64" r="6" fill="none" stroke="${TINTA}" stroke-width="2.2"/><path d="M93 64h12M99 58c-3.6 3.6-3.6 8.4 0 12 3.6-3.6 3.6-8.4 0-12" fill="none" stroke="${TINTA}" stroke-width="1.5"/>`,
    `<text x="114" y="69" font-size="15" font-weight="600" fill="${TINTA}">tunegocio.es</text>`,
    cursor(202, 67, 13),
    barra(80, 100, 96, TINTA, 10), barra(80, 117, 66, TINTA, 10),
    barra(80, 138, 84), barra(80, 150, 70),
    caja(196, 98, 88, 100, 8, LINEA),
    `<circle cx="222" cy="122" r="9" fill="${PAPEL}"/>`, trazo('M200 168 222 142 242 160 256 148 280 170', PAPEL, 5),
  ].join(''),

  // La carta que sale del sobre: el cursor, donde sigue el mensaje.
  correo: [
    caja(214, 28, 190, 180, 14, NOCHE_2),
    ...[52, 84, 116].flatMap((y, i) => [`<circle cx="282" cy="${y}" r="8" fill="${RAYA}"/>`, barra(298, y - 6, [44, 34, 50][i]!, RAYA, 5), barra(298, y + 3, 62, NOCHE_3, 5)]),
    caja(98, 16, 140, 120, 10, PAPEL),
    barra(116, 34, 58, TINTA, 10),
    barra(116, 56, 100), barra(116, 69, 84), cursor(206, 71, 14),
    `<path d="M78 84v84a12 12 0 0 0 12 12h156a12 12 0 0 0 12-12V84l-90 50Z" fill="${GRIS}" stroke="${TINTA}" stroke-width="6" paint-order="stroke" stroke-linejoin="round"/>`,
    `<path d="M78 84v92l64-56ZM258 84v92l-64-56Z" fill="${LINEA}"/>`,
    `<path d="M78 190v-14l80-64a16 16 0 0 1 20 0l80 64v14Z" fill="${BLANCO}" stroke="${TINTA}" stroke-width="3" stroke-linejoin="round"/>`,
  ].join(''),

  // La puerta de la cuenta: el cursor, en la clave.
  acceso: [
    caja(226, 34, 170, 170, 14, NOCHE_2),
    barra(306, 60, 40, RAYA), barra(306, 76, 60, RAYA), barra(306, 92, 48, RAYA),
    caja(78, 18, 194, 190, 14, PAPEL, FILO),
    barra(98, 38, 74, TINTA, 10),
    caja(98, 62, 154, 32, 9, BLANCO, `stroke="${LINEA}" stroke-width="1.5"`), barra(112, 75, 78, GRIS),
    caja(98, 102, 154, 32, 9, BLANCO, `stroke="${TINTA}" stroke-width="2"`),
    ...[0, 1, 2, 3, 4].map((i) => `<circle cx="${116 + i * 11}" cy="118" r="3.4" fill="${TINTA}"/>`),
    cursor(170, 120, 13),
    caja(98, 146, 154, 34, 17, TINTA), barra(148, 160, 54, PAPEL),
    caja(246, 30, 58, 58, 16, NOCHE_3, FILO),
    `<rect x="262" y="56" width="26" height="20" rx="5" fill="${PAPEL}"/>`, trazo('M267 56v-5a8 8 0 0 1 16 0v5', PAPEL, 3.5),
  ].join(''),

  // Todo preparado: la lista de lo hecho y lo que falta.
  bienvenida: [
    caja(208, 18, 180, 130, 12, NOCHE_2),
    ...[224, 233, 242].map((x) => `<circle cx="${x}" cy="31" r="2.6" fill="${RAYA}"/>`),
    barra(286, 50, 62, RAYA, 9), barra(286, 66, 44, RAYA, 9),
    caja(232, 92, 116, 78, 12, NOCHE_3, FILO),
    trazo('M250 112h80a4 4 0 0 1 4 4v34a4 4 0 0 1-4 4h-80a4 4 0 0 1-4-4v-34a4 4 0 0 1 4-4ZM248 114l42 26 42-26', GRIS, 3),
    caja(76, 24, 180, 186, 14, PAPEL, FILO),
    barra(96, 44, 84, TINTA, 10),
    ...[78, 110].flatMap((y, i) => [
      `<circle cx="106" cy="${y}" r="10" fill="${TINTA}"/>`,
      trazo(`m101.5 ${y + 0.5} 3.4 3.4 6.2-7`, PAPEL, 2.4),
      barra(126, y - 3, [78, 94][i]!, GRIS),
    ]),
    `<circle cx="106" cy="142" r="9" fill="${BLANCO}" stroke="${TINTA}" stroke-width="2"/>`,
    barra(126, 139, 52, TINTA), cursor(182, 141, 14),
  ].join(''),

  // El día de la renovación: el cursor, debajo de su número.
  calendario: [
    caja(226, 40, 170, 170, 14, NOCHE_2),
    barra(296, 66, 46, RAYA), barra(296, 82, 60, RAYA),
    caja(78, 26, 194, 190, 14, PAPEL, FILO),
    `<path d="M78 58V40a14 14 0 0 1 14-14h166a14 14 0 0 1 14 14v18Z" fill="${GRIS}"/>`,
    barra(98, 39, 58, TINTA, 8),
    caja(114, 16, 8, 20, 4, PAPEL, FILO), caja(228, 16, 8, 20, 4, PAPEL, FILO),
    ...[0, 1, 2, 3].flatMap((f) =>
      [0, 1, 2, 3, 4, 5, 6].map((c) => (f === 0 && c < 2 ? '' : caja(98 + c * 23, 74 + f * 27, 15, 15, 4, f === 2 && c === 4 ? TINTA : LINEA))),
    ),
    cursor(190, 146, 15),
    `<circle cx="286" cy="112" r="25" fill="${NOCHE_3}" ${FILO}/>`,
    trazo('M296.5 107a11.5 11.5 0 0 0-20.5-2M275.5 117a11.5 11.5 0 0 0 20.5 2M276 98.500v7h7M296 125.500v-7h-7', PAPEL, 3),
  ].join(''),

  // Una pregunta y su respuesta a medio escribir.
  conversacion: [
    `<path d="M150 22h178a16 16 0 0 1 16 16v34a16 16 0 0 1-16 16h-6l2 16-18-16H150a16 16 0 0 1-16-16V38a16 16 0 0 1 16-16Z" fill="${NOCHE_3}"/>`,
    barra(156, 42, 132, GRIS), barra(156, 58, 96, GRIS),
    `<path d="M92 72h174a18 18 0 0 1 18 18v44a18 18 0 0 1-18 18H118l-22 18 2-18h-6a18 18 0 0 1-18-18V90a18 18 0 0 1 18-18Z" fill="${PAPEL}" ${FILO}/>`,
    barra(98, 92, 88, TINTA, 9),
    barra(98, 110, 142), barra(98, 126, 74), cursor(178, 128, 15),
  ].join(''),

  // El panel de la empresa: la primera fila es la que se mira.
  panel: [
    caja(250, 44, 150, 160, 14, NOCHE_2),
    barra(322, 70, 40, RAYA), barra(322, 86, 52, RAYA), barra(322, 102, 34, RAYA),
    caja(64, 20, 240, 190, 12, PAPEL, FILO),
    `<path d="M64 210V32a12 12 0 0 1 12-12h38v190Z" fill="${LINEA}"/>`,
    barra(76, 38, 24, TINTA, 7), barra(76, 56, 22, GRIS, 5), barra(76, 70, 26, GRIS, 5), barra(76, 84, 18, GRIS, 5),
    barra(130, 38, 70, TINTA, 9),
    caja(126, 58, 166, 32, 9, TINTA), `<circle cx="143" cy="74" r="5" fill="${PAPEL}"/>`, barra(158, 71, 66, PAPEL), cursor(230, 73, 14),
    ...[106, 132, 158].flatMap((y, i) => [`<circle cx="143" cy="${y}" r="5" fill="${LINEA}"/>`, barra(158, y - 3, [82, 62, 74][i]!), barra(262, y - 3, 20, GRIS)]),
  ].join(''),
};

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const ver = args.includes('--ver') ? args[args.indexOf('--ver') + 1] : undefined;
  const { chromium } = createRequire(path.resolve('package.json'))('playwright');
  const fuente = fs.readFileSync(createRequire(__filename).resolve('@fontsource-variable/figtree/files/figtree-latin-wght-normal.woff2')).toString('base64');
  const navegador = await chromium.launch();
  const pagina = await navegador.newPage({ viewport: { width: ANCHO, height: ALTO }, deviceScaleFactor: ESCALA });
  const lineas: string[] = [];
  for (const [nombre, dibujo] of Object.entries(DIBUJOS)) {
    await pagina.setContent(
      `<style>@font-face{font-family:Figtree;src:url(data:font/woff2;base64,${fuente});font-weight:300 900}body{margin:0;background:${TINTA}}svg{display:block;font-family:Figtree}</style>` +
        `<svg width="${ANCHO}" height="${ALTO}" viewBox="0 0 ${ANCHO} ${ALTO}">${dibujo}</svg>`,
    );
    await pagina.evaluate('document.fonts.ready.then(() => null)');
    const png: Buffer = await pagina.screenshot();
    if (ver) fs.writeFileSync(path.join(ver, `${nombre}.png`), png);
    // Texto y no función: tsx añade a las funciones ayudas que en la página no existen.
    const rgba = Buffer.from(await pagina.evaluate(`(async () => {
      const im = await createImageBitmap(await (await fetch('data:image/png;base64,${png.toString('base64')}')).blob());
      const c = new OffscreenCanvas(im.width, im.height).getContext('2d');
      c.drawImage(im, 0, 0);
      const d = c.getImageData(0, 0, im.width, im.height).data;
      let t = '';
      for (let i = 0; i < d.length; i += 8192) t += String.fromCharCode(...d.subarray(i, i + 8192));
      return btoa(t);
    })()`), 'base64');
    const datos = zlib.deflateSync(conPaleta(rgba), { level: 9 }).toString('base64');
    lineas.push(`  ${nombre}: [`, ...datos.match(/.{1,140}/g)!.map((l) => `    '${l}',`), "  ].join(''),");
  }
  await navegador.close();
  fs.writeFileSync(
    path.resolve(__dirname, '../src/dibujoscorreo.ts'),
    [
      '/**',
      ' * Dibujos de la cabecera de los correos (`bandacorreo.ts`). Fichero generado',
      ' * por `server/scripts/dibujos-correo.ts` de Skyway: no se edita a mano. El',
      ' * mismo fichero está en Skyway y en Mailway.',
      ' */',
      '/** Medidas de cada dibujo, en px del correo. */',
      `export const ANCHO_DIBUJO = ${ANCHO};`,
      `export const ALTO_DIBUJO = ${ALTO};`,
      '/** Píxeles por punto. */',
      `export const ESCALA_DIBUJO = ${ESCALA};`,
      '/**',
      ' * Cada uno, comprimido con zlib: un byte con el número de colores menos uno, los',
      ' * colores (tres bytes cada uno) y un byte por píxel con el suyo.',
      ' */',
      'export const DIBUJOS = {',
      ...lineas,
      '} as const;',
      '',
    ].join('\n'),
  );
}

/**
 * Los colores más usados y, para el resto (los bordes suavizados), el más
 * parecido: son dibujos planos y con 128 no se aprecia la diferencia.
 */
function conPaleta(rgba: Buffer): Buffer {
  const cuenta = new Map<number, number>();
  for (let i = 0; i < rgba.length; i += 4) {
    const c = (rgba[i]! << 16) | (rgba[i + 1]! << 8) | rgba[i + 2]!;
    cuenta.set(c, (cuenta.get(c) ?? 0) + 1);
  }
  const partes = (c: number): [number, number, number] => [c >> 16, (c >> 8) & 255, c & 255];
  const distancia = (a: number, b: number): number => ((a >> 16) - (b >> 16)) ** 2 + (((a >> 8) & 255) - ((b >> 8) & 255)) ** 2 + ((a & 255) - (b & 255)) ** 2;
  const paleta: number[] = [];
  // Primero los más usados; uno casi igual a otro ya elegido no ocupa sitio.
  for (const minimo of [64, 16, 0]) {
    for (const [c] of [...cuenta].sort((a, b) => b[1] - a[1])) {
      if (paleta.length < 128 && !paleta.includes(c) && paleta.every((p) => distancia(p, c) > minimo)) paleta.push(c);
    }
  }
  const indice = new Map<number, number>();
  for (const c of cuenta.keys()) indice.set(c, paleta.reduce((mejor, p, i) => (distancia(p, c) < distancia(paleta[mejor]!, c) ? i : mejor), 0));
  const salida = Buffer.alloc(1 + paleta.length * 3 + rgba.length / 4);
  salida[0] = paleta.length - 1;
  paleta.forEach((p, i) => salida.set(partes(p), 1 + i * 3));
  for (let i = 0; i < rgba.length; i += 4) salida[1 + paleta.length * 3 + i / 4] = indice.get((rgba[i]! << 16) | (rgba[i + 1]! << 8) | rgba[i + 2]!)!;
  return salida;
}

void main();
