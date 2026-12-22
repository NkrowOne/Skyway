/**
 * El número de versión (`scripts/version.mjs`): igual en todos los sitios, y un
 * PR que lo cambia no lleva nada más. Se prueba en un repositorio temporal con
 * los ficheros reales.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const RAIZ = path.resolve(__dirname, '../..');
const FICHEROS = ['package.json', 'package-lock.json', 'server/package.json', 'web/package.json', 'server/src/config.ts', 'docs/FUNCIONALIDAD.md'];
let repo: string;

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Prueba', '-c', 'user.email=prueba@ejemplo.test', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
const version = (...args: string[]) => {
  const r = spawnSync(process.execPath, ['scripts/version.mjs', ...args], { cwd: repo, encoding: 'utf8' });
  return { bien: r.status === 0, texto: r.stdout + r.stderr };
};
const cambiar = (fichero: string, cambio: (t: string) => string) => {
  const ruta = path.join(repo, fichero);
  fs.writeFileSync(ruta, cambio(fs.readFileSync(ruta, 'utf8')));
};
const guardar = () => {
  git('add', '-A');
  git('commit', '-qm', 'Cambio');
};

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'version-'));
  for (const f of ['scripts/version.mjs', ...FICHEROS]) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.copyFileSync(path.join(RAIZ, f), path.join(repo, f));
  }
  git('init', '-q', '-b', 'main');
  guardar();
  git('switch', '-qc', 'rama');
});
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

it('la del repositorio es la misma en todos los sitios', () => {
  const r = spawnSync(process.execPath, [path.join(RAIZ, 'scripts/version.mjs'), 'comprobar'], { encoding: 'utf8' });
  expect(r.status === 0, r.stderr).toBe(true);
});

it('un cambio normal, sin tocarla, pasa', () => {
  fs.writeFileSync(path.join(repo, 'nuevo.ts'), '');
  guardar();
  expect(version('comprobar', '--base', 'main').bien).toBe(true);
});

it('cambiarla sola pasa, y siempre sube', () => {
  expect(version('poner', 'siguiente').bien).toBe(true);
  guardar();
  const r = version('comprobar', '--base', 'main');
  expect(r.bien, r.texto).toBe(true);
  expect(!version('poner', '0.0.1').bien).toBe(true);
});

it('cambiarla junto con otro fichero no pasa', () => {
  version('poner', 'parche');
  fs.writeFileSync(path.join(repo, 'nuevo.ts'), '');
  guardar();
  const r = version('comprobar', '--base', 'main');
  expect(!r.bien).toBe(true);
  expect(r.texto.includes('nuevo.ts'), r.texto).toBe(true);
});

it('tampoco si el otro cambio va en uno de sus ficheros', () => {
  version('poner', 'parche');
  cambiar('server/src/config.ts', (t) => `${t}// otra cosa\n`);
  guardar();
  expect(!version('comprobar', '--base', 'main').bien).toBe(true);
});

it('un sitio sin cambiar se detecta', () => {
  cambiar('web/package.json', (t) => t.replace(/"version": "[^"]+"/, '"version": "99.0.0"'));
  const r = version('comprobar');
  expect(!r.bien).toBe(true);
  expect(r.texto.includes('web/package.json'), r.texto).toBe(true);
});
