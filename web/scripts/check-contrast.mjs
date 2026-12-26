/*
 * Guarda de contraste: mide con la fórmula de WCAG 2.1 los pares de color que
 * de verdad se pintan en el panel y en «Skyway Web», y sale con error si alguno
 * baja del mínimo.
 *
 * Lee los tokens de donde viven: `src/index.css` (`:root`, variables
 * `--color-*`), `tailwind.config.js` (los mismos valores, para las clases con
 * opacidad como `bg-acc/10`) y `src/hosting/hosting.css` (`.mw`, variables
 * `--mw-*`). Antes de medir comprueba que `index.css` y Tailwind dicen lo mismo:
 * la paleta está duplicada a propósito y lo peligroso es que se separe.
 *
 * Uso: node scripts/check-contrast.mjs (desde web/). Tablas y razones de cada
 * valor en docs/DISENO.md.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Variables `--prefijo-nombre: #hex;` de un bloque CSS. Solo hex: es lo que se puede medir sin ambigüedad. */
function variables(css, prefijo) {
  const out = {};
  for (const m of css.matchAll(new RegExp(`--${prefijo}-([a-z0-9-]+):\\s*(#[0-9a-fA-F]{6})\\b`, 'g'))) {
    if (!(m[1] in out)) out[m[1]] = m[2].toLowerCase();
  }
  return out;
}

function bloque(css, selector) {
  const i = css.indexOf(`${selector} {`);
  if (i < 0) throw new Error(`No encuentro el bloque ${selector}`);
  return css.slice(i, css.indexOf('\n}', i));
}

const indexCss = readFileSync(join(raiz, 'src/index.css'), 'utf8');
const hostingCss = readFileSync(join(raiz, 'src/hosting/hosting.css'), 'utf8');
const noche = variables(bloque(indexCss, ':root'), 'color');
const claro = variables(bloque(hostingCss, '.mw'), 'mw');
const tw = (await import(pathToFileURL(join(raiz, 'tailwind.config.js')).href)).default.theme.extend.colors;

// Nombre en Tailwind → nombre de la variable en index.css.
const CORRESPONDENCIA = {
  bg: 'bg', surface: 'surface', surface2: 'surface-2', surface3: 'surface-3', line: 'line', line2: 'line-2',
  txt: 'txt', sub: 'sub', subtle: 'subtle', acc: 'acc', 'acc-soft': 'acc-soft', ok: 'ok', warn: 'warn',
  err: 'err', info: 'info', term: 'term', term2: 'term-2', cursor: 'cursor',
};

const fallos = [];
for (const [clave, variable] of Object.entries(CORRESPONDENCIA)) {
  const enTw = typeof tw[clave] === 'string' ? tw[clave].toLowerCase() : undefined;
  const enCss = noche[variable];
  if (!enCss) fallos.push(`index.css no define --color-${variable} en hexadecimal`);
  else if (enTw !== enCss) fallos.push(`tailwind.config.js (${clave} = ${enTw}) y index.css (--color-${variable} = ${enCss}) no coinciden`);
}

function luminancia(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a, b) {
  const [x, y] = [luminancia(a), luminancia(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

const filas = [];
function medir(tabla, paleta, delante, detras, minimo, uso) {
  const a = paleta[delante];
  const b = paleta[detras];
  if (!a || !b) {
    fallos.push(`${tabla}: falta ${!a ? delante : detras}`);
    return;
  }
  const r = ratio(a, b);
  const ok = r >= minimo;
  filas.push({ tabla, par: `${delante} sobre ${detras}`, r, minimo, ok, uso });
  if (!ok) fallos.push(`${tabla}: ${delante} (${a}) sobre ${detras} (${b}) da ${r.toFixed(2)}:1, mínimo ${minimo}:1 (${uso})`);
}

// ---- Panel (la noche de Nubimio) ----
const FONDOS = ['bg', 'surface', 'surface-2'];
for (const fondo of FONDOS) {
  for (const texto of ['txt', 'sub', 'subtle', 'acc-soft', 'info', 'ok', 'warn', 'err']) {
    medir('panel', noche, texto, fondo, 4.5, 'texto');
  }
}
// surface3 es fila elegida o pulsada: el texto principal sigue en AA; el
// terciario y los semánticos se aceptan a 3:1 porque ahí acompañan a un icono
// o a una etiqueta que ya se leyó antes de pulsar.
medir('panel', noche, 'txt', 'surface-3', 4.5, 'texto sobre fila elegida');
medir('panel', noche, 'sub', 'surface-3', 4.5, 'texto sobre fila elegida');
for (const t of ['subtle', 'acc-soft', 'ok', 'warn', 'err']) medir('panel', noche, t, 'surface-3', 3, 'sobre fila elegida (no texto largo)');
// Botón principal: tinta sobre claro.
medir('panel', noche, 'bg', 'acc', 4.5, 'texto del botón principal');
// Cursor cian: es gráfico (guion del logo, foco, «aquí estás»), basta 3:1.
for (const fondo of [...FONDOS, 'surface-3']) medir('panel', noche, 'cursor', fondo, 3, 'gráfico: foco y marca de lo activo');
// Consola.
for (const t of ['txt', 'sub', 'subtle', 'ok', 'warn', 'err']) medir('panel', noche, t, 'term', 4.5, 'texto de la consola');

// ---- «Skyway Web» (papel de Nubimio) ----
for (const fondo of ['papel', 'blanco', 'pozo']) {
  for (const texto of ['tinta', 'tinta-2', 'tinta-3']) medir('Skyway Web', claro, texto, fondo, 4.5, 'texto');
}
medir('Skyway Web', claro, 'blanco', 'boton', 4.5, 'texto del botón principal');
medir('Skyway Web', claro, 'blanco', 'boton-encima', 4.5, 'botón principal al pasar');
for (const fondo of ['bg', 'surface']) medir('panel', noche, 'ficha', fondo, 3, 'raya de la ficha (componente)');
medir('Skyway Web', claro, 'borde-campo', 'blanco', 3, 'borde de campo (componente)');
medir('Skyway Web', claro, 'borde-campo', 'papel', 3, 'borde de campo (componente)');
medir('Skyway Web', claro, 'tinta', 'papel', 3, 'anillo de foco');
medir('Skyway Web', claro, 'blanco', 'coral', 4.5, 'aviso flotante de error');
for (const [t, f] of [['hoja', 'hoja-bg'], ['ambar', 'ambar-bg'], ['coral', 'coral-bg'], ['hoja', 'blanco'], ['ambar', 'blanco'], ['coral', 'blanco']]) {
  medir('Skyway Web', claro, t, f, 4.5, 'estado');
}
medir('Skyway Web', claro, 'cursor', 'tinta', 3, 'gráfico: guion del logo sobre tinta');

const ancho = Math.max(...filas.map((f) => f.par.length));
let tabla = '';
for (const f of filas) {
  tabla += `${f.ok ? 'ok ' : 'MAL'}  ${f.tabla.padEnd(10)}  ${f.par.padEnd(ancho)}  ${f.r.toFixed(2).padStart(5)}:1  (mín. ${f.minimo})\n`;
}
process.stdout.write(tabla);

if (fallos.length) {
  console.error(`\n${fallos.length} fallo(s) de contraste o de coherencia:`);
  for (const f of fallos) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\nContraste: ${filas.length} pares medidos, todos en AA.`);
