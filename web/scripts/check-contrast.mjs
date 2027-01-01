/*
 * Guarda de contraste: mide con la fórmula de WCAG 2.1 los pares de color que
 * de verdad se pintan en el panel y en «Skyway Web», y sale con error si alguno
 * baja del mínimo.
 *
 * Lee los tokens de donde viven: `src/index.css` (un bloque por aspecto, claro y
 * oscuro, con tripletas RGB `--c-*`) y `src/hosting/hosting.css` (`.mw`,
 * variables `--mw-*`). Antes de medir comprueba que los dos aspectos definen lo
 * mismo y que cada color de Tailwind sale de su variable: un valor escrito en
 * `tailwind.config.js` no cambiaría con el aspecto.
 *
 * Uso: node scripts/check-contrast.mjs (desde web/). Tablas y razones de cada
 * valor en docs/DISENO.md.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const fallos = [];
const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Variables `--prefijo-nombre: #hex;` de un bloque CSS. Solo hex: es lo que se puede medir sin ambigüedad. */
function variables(css, prefijo) {
  const out = {};
  for (const m of css.matchAll(new RegExp(`--${prefijo}-([a-z0-9-]+):\\s*(#[0-9a-fA-F]{6})\\b`, 'g'))) {
    if (!(m[1] in out)) out[m[1]] = m[2].toLowerCase();
  }
  return out;
}

/** Tripletas `--c-nombre: r g b;` de un aspecto, pasadas a hex para medirlas. */
function tripletas(css) {
  const out = {};
  for (const m of css.matchAll(/--c-([a-z0-9-]+):\s*(\d{1,3}) (\d{1,3}) (\d{1,3});(?:\s*\/\* (#[0-9a-f]{6}))?/g)) {
    out[m[1]] = `#${[m[2], m[3], m[4]].map((n) => Number(n).toString(16).padStart(2, '0')).join('')}`;
    if (m[5] && m[5] !== out[m[1]]) fallos.push(`--c-${m[1]} vale ${out[m[1]]} y su comentario dice ${m[5]}`);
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
const aspectos = {
  claro: tripletas(bloque(indexCss, "[data-tema='claro']")),
  oscuro: tripletas(bloque(indexCss, '.bg-term')),
};
const claro = variables(bloque(hostingCss, '\n.mw'), 'mw');
const web = { 'Web claro': claro, 'Web oscuro': { ...claro, ...variables(bloque(hostingCss, "[data-tema='noche'] .mw"), 'mw') } };
const tw = (await import(pathToFileURL(join(raiz, 'tailwind.config.js')).href)).default.theme.extend.colors;

for (const [uno, otro] of [['claro', 'oscuro'], ['oscuro', 'claro']]) {
  for (const n of Object.keys(aspectos[uno])) if (!(n in aspectos[otro])) fallos.push(`--c-${n} está en el aspecto ${uno} y falta en el ${otro}`);
}
for (const [clave, valor] of Object.entries(tw)) {
  const v = typeof valor === 'string' ? /^rgb\(var\(--c-([a-z0-9-]+)\)/.exec(valor)?.[1] : undefined;
  if (v ? !(v in aspectos.claro) : !/^var\(--color-/.test(String(valor))) fallos.push(`tailwind.config.js: ${clave} no sale de una variable de index.css (${valor})`);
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

// ---- Panel, en sus dos aspectos ----
const FONDOS = ['bg', 'surface', 'surface-2'];
for (const [aspecto, paleta] of Object.entries(aspectos)) {
  for (const fondo of FONDOS) {
    for (const texto of ['txt', 'sub', 'subtle', 'acc-soft', 'info', 'ok', 'warn', 'err']) {
      medir(aspecto, paleta, texto, fondo, 4.5, 'texto');
    }
  }
  // surface3 es fila elegida o pulsada: el texto principal sigue en AA; el
  // terciario y los semánticos se aceptan a 3:1 porque ahí acompañan a un icono
  // o a una etiqueta que ya se leyó antes de pulsar.
  medir(aspecto, paleta, 'txt', 'surface-3', 4.5, 'texto sobre fila elegida');
  medir(aspecto, paleta, 'sub', 'surface-3', 4.5, 'texto sobre fila elegida');
  for (const t of ['subtle', 'acc-soft', 'ok', 'warn', 'err']) medir(aspecto, paleta, t, 'surface-3', 3, 'sobre fila elegida (no texto largo)');
  // Cápsulas de estado.
  for (const t of ['ok', 'warn', 'err', 'info']) medir(aspecto, paleta, t, `${t}-fondo`, 4.5, 'cápsula de estado');
  medir(aspecto, paleta, 'sub', 'neutro-fondo', 4.5, 'cápsula de estado');
  for (const t of ['ok', 'warn', 'err', 'info']) medir(aspecto, paleta, `${t}-vivo`, `${t}-fondo`, 3, 'icono de estado');
  // Botón principal.
  medir(aspecto, paleta, 'bg', 'acc', 4.5, 'texto del botón principal');
  medir(aspecto, paleta, 'bg', 'acc-encima', 4.5, 'botón principal al pasar');
  // Lo que se ve sin leerlo: borde de campo y anillo de foco.
  for (const fondo of ['bg', 'surface']) medir(aspecto, paleta, 'ficha', fondo, 3, 'borde de campo (componente)');
  for (const fondo of [...FONDOS, 'surface-3']) medir(aspecto, paleta, 'foco', fondo, 3, 'anillo de foco');
}
// El menú y la barra superior van en el azul de Skyway y la consola, de noche, en los dos aspectos.
const { oscuro } = aspectos;
for (const [nombre, selector] of [['menú claro', "\n[data-tema='skyway']"], ['menú noche', "\n[data-tema='noche'] [data-tema='skyway']"]]) {
  const menu = { ...oscuro, ...tripletas(bloque(indexCss, selector)) };
  for (const fondo of ['bg', 'surface', 'surface-2']) for (const t of ['txt', 'sub']) medir(nombre, menu, t, fondo, 4.5, 'menú lateral');
  for (const fondo of ['bg', 'surface']) medir(nombre, menu, 'subtle', fondo, 4.5, 'menú lateral');
  for (const fondo of ['bg', 'surface-2']) medir(nombre, menu, 'cursor', fondo, 3, 'gráfico: marca de la sección y foco');
}
for (const t of ['txt', 'sub', 'subtle', 'ok', 'warn', 'err']) medir('oscuro', oscuro, t, 'term', 4.5, 'texto de la consola');

// ---- «Skyway Web», en sus dos aspectos ----
for (const [aspecto, paleta] of Object.entries(web)) {
  for (const fondo of ['papel', 'blanco', 'pozo']) {
    for (const texto of ['tinta', 'tinta-2', 'tinta-3']) medir(aspecto, paleta, texto, fondo, 4.5, 'texto');
  }
  medir(aspecto, paleta, 'boton-texto', 'boton', 4.5, 'texto del botón principal');
  medir(aspecto, paleta, 'boton-texto', 'boton-encima', 4.5, 'botón principal al pasar');
  medir(aspecto, paleta, 'borde-campo', 'blanco', 3, 'borde de campo (componente)');
  medir(aspecto, paleta, 'borde-campo', 'papel', 3, 'borde de campo (componente)');
  medir(aspecto, paleta, 'tinta', 'papel', 3, 'anillo de foco');
  medir(aspecto, paleta, 'papel', 'tinta', 4.5, 'aviso flotante');
  for (const t of ['hoja', 'ambar', 'coral', 'ok', 'curso']) {
    medir(aspecto, paleta, t, `${t}-bg`, 4.5, 'estado');
    medir(aspecto, paleta, t, 'blanco', 4.5, 'estado');
  }
}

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
