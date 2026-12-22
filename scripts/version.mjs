#!/usr/bin/env node
// El número de versión está en varios ficheros. Aquí se cambia en todos a la vez
// y se comprueba que coincide.
//
//   npm run version:poner -- siguiente             1.4.2 → 1.5.0 (parche: 1.4.3)
//   node scripts/version.mjs comprobar             la misma en todos los sitios
//   node scripts/version.mjs comprobar --base REF  además, si cambia, que vaya sola
//
// Un PR normal no lo toca: si cada uno subiera el número, dos PR abiertos
// chocarían siempre en las mismas líneas y habría que volver a revisarlos.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Dónde está: lo que va delante y la versión. `package-lock.json`, aparte: se lee como JSON. */
const LUGARES = {
  'package.json': /^(  "version": ")(\d+\.\d+\.\d+)/m,
  'server/package.json': /^(  "version": ")(\d+\.\d+\.\d+)/m,
  'web/package.json': /^(  "version": ")(\d+\.\d+\.\d+)/m,
  'server/src/config.ts': /^(  version: ')(\d+\.\d+\.\d+)/m,
  'docs/FUNCIONALIDAD.md': /^(> Versión de este documento: )(\d+\.\d+\.\d+)/m,
};
const FICHEROS = [...Object.keys(LUGARES), 'package-lock.json'];

const uso = `Uso: npm run version:poner -- siguiente | parche | X.Y.Z
     node scripts/version.mjs comprobar [--base <commit>]`;

const salir = (texto) => {
  console.error(texto);
  process.exit(1);
};
const git = (...args) => execFileSync('git', args, { cwd: RAIZ, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const leer = (fichero) => readFileSync(join(RAIZ, fichero), 'utf8');

/** Las versiones que hay en un fichero: tiene que haber al menos una y ser todas iguales. */
function versionesDe(fichero, texto) {
  if (fichero === 'package-lock.json') {
    const { version, packages } = JSON.parse(texto);
    return [version, packages['']?.version, packages.server?.version, packages.web?.version];
  }
  return [LUGARES[fichero].exec(texto)?.[2]];
}

/** El mismo texto con otra versión y nada más cambiado. */
function conVersion(fichero, texto, version) {
  if (fichero !== 'package-lock.json') return texto.replace(LUGARES[fichero], (_, antes) => antes + version);
  const lock = JSON.parse(texto);
  lock.version = version;
  for (const p of ['', 'server', 'web']) lock.packages[p].version = version;
  return `${JSON.stringify(lock, null, 2)}\n`;
}

/** La versión del repositorio, o un fallo que dice qué fichero no coincide. */
function versionActual() {
  const version = JSON.parse(leer('package.json')).version;
  const mal = FICHEROS.filter((f) => versionesDe(f, leer(f)).some((v) => v !== version));
  if (mal.length) salir(`La versión no es la misma en todos los sitios (package.json dice ${version}): ${mal.join(', ')}.\nSe pone con «npm run version:poner».`);
  return version;
}

function poner(cual) {
  const actual = versionActual();
  const [mayor, menor, parche] = actual.split('.').map(Number);
  const nueva = cual === 'siguiente' ? `${mayor}.${menor + 1}.0` : cual === 'parche' ? `${mayor}.${menor}.${parche + 1}` : cual;
  if (!/^\d+\.\d+\.\d+$/.test(nueva ?? '')) salir(uso);
  if (nueva.localeCompare(actual, 'en', { numeric: true }) <= 0) salir(`La ${nueva} no es posterior a la actual, ${actual}.`);
  for (const f of FICHEROS) writeFileSync(join(RAIZ, f), conVersion(f, leer(f), nueva));
  versionActual();
  console.log(`Versión ${actual} → ${nueva}. Va sola en su PR, sin ningún otro cambio.`);
}

function comprobar(base) {
  const version = versionActual();
  if (!base) return console.log(`Versión ${version}, igual en todos los sitios.`);
  const origen = git('merge-base', base, 'HEAD').trim();
  const antes = JSON.parse(git('show', `${origen}:package.json`)).version;
  if (antes === version) return console.log(`Versión ${version}, sin cambios.`);
  const deMas = git('diff', '--name-only', '--no-renames', origen, 'HEAD')
    .split('\n')
    .filter((f) => f && (!FICHEROS.includes(f) || conVersion(f, git('show', `${origen}:${f}`), version) !== git('show', `HEAD:${f}`)));
  if (deMas.length) {
    salir(
      `Este PR cambia la versión (${antes} → ${version}) junto con otras cosas: ${deMas.slice(0, 5).join(', ')}${deMas.length > 5 ? '…' : ''}.\n` +
        `Deja la ${antes}: el número se pone al publicar, en un PR aparte (CLAUDE.md, «Versión»).`,
    );
  }
  console.log(`Versión ${antes} → ${version}, sin ningún otro cambio.`);
}

const [accion, ...resto] = process.argv.slice(2);
if (accion === 'poner' && resto.length === 1) poner(resto[0]);
else if (accion === 'comprobar' && resto.length === 0) comprobar();
else if (accion === 'comprobar' && resto.length === 2 && resto[0] === '--base') comprobar(resto[1]);
else salir(uso);
