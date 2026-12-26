/**
 * Genera `src/letrascorreo.ts`: las letras con las que `bandacorreo.ts` pinta
 * el tipo de comunicación en la cabecera de los correos. Se ejecuta solo si
 * cambia la fuente o el cuerpo; el resultado se copia también a Mailway
 * (`server/src/core/letrascorreo.ts`).
 *
 *   NODE_PATH=$(npm root -g) npx tsx scripts/letras-correo.ts
 *
 * Necesita Playwright, que no es una dependencia de Skyway.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';

const LETRAS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZÁÉÍÓÚÜÑÇabcdefghijklmnopqrstuvwxyzáéíóúüñç0123456789 .,:-·/&';
/** 18 px a 2x. */
const CUERPO = 36;
const ESCALA = 2;
const ALTO = 48;
const BASE = 36;
/** Aire a los lados de cada letra en la tira: la cola de una «j» se sale de su hueco. */
const AIRE = 5;

async function main(): Promise<void> {
  const { chromium } = createRequire(path.resolve('package.json'))('playwright');
  const fuente = fs.readFileSync(createRequire(__filename).resolve('@fontsource-variable/figtree/files/figtree-latin-wght-normal.woff2'));
  const navegador = await chromium.launch();
  const pagina = await navegador.newPage();
  // Texto y no función: tsx añade a las funciones ayudas que en la página no existen.
  const { avances, alfa } = await pagina.evaluate(`(async () => {
    const f = new FontFace('Figtree', 'url(data:font/woff2;base64,${fuente.toString('base64')})', { weight: '300 900' });
    document.fonts.add(await f.load());
    const letras = [...${JSON.stringify(LETRAS)}];
    const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    c.font = '600 ${CUERPO}px Figtree';
    const avances = letras.map((l) => Math.round(c.measureText(l).width));
    c.canvas.width = avances.reduce((a, b) => a + b + ${2 * AIRE}, 0);
    c.canvas.height = ${ALTO};
    c.font = '600 ${CUERPO}px Figtree';
    let x = ${AIRE};
    letras.forEach((l, i) => { c.fillText(l, x, ${BASE}); x += avances[i] + ${2 * AIRE}; });
    const d = c.getImageData(0, 0, c.canvas.width, ${ALTO}).data;
    return { avances, alfa: Array.from({ length: d.length / 4 }, (_, i) => d[i * 4 + 3]) };
  })()`);
  await navegador.close();
  const datos = zlib.deflateSync(Buffer.from(alfa), { level: 9 }).toString('base64');
  const lineas = datos.match(/.{1,140}/g)!.map((l: string) => `  '${l}',`);
  fs.writeFileSync(
    path.resolve(__dirname, '../src/letrascorreo.ts'),
    [
      '/**',
      ' * Letras para pintar el tipo de comunicación en la cabecera de los correos',
      ' * (`bandacorreo.ts`). Fichero generado por `server/scripts/letras-correo.ts` de',
      ' * Skyway: no se edita a mano. Fuente Figtree 600 (SIL Open Font License 1.1).',
      ' * El mismo fichero está en Skyway y en Mailway.',
      ' */',
      `export const LETRAS = ${JSON.stringify(LETRAS)};`,
      `/** Píxeles por punto: las letras están a ${ESCALA}x del tamaño con el que se ven. */`,
      `export const ESCALA_LETRAS = ${ESCALA};`,
      `export const ALTO_LETRAS = ${ALTO};`,
      '/** Fila en la que se apoyan las letras. */',
      `export const BASE_LETRAS = ${BASE};`,
      `export const ANCHOS_LETRAS = [${avances.join(', ')}];`,
      '/** Aire a los lados de cada letra dentro de la tira. */',
      `export const AIRE_LETRAS = ${AIRE};`,
      '/** Opacidad de cada píxel de la tira de letras, comprimida con zlib. */',
      'export const TIRA_LETRAS = [',
      ...lineas,
      "].join('');",
      '',
    ].join('\n'),
  );
}

void main();
