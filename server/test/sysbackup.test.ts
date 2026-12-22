/**
 * Retención de las copias locales del panel: cada actualización deja la suya,
 * así que un día con muchas no puede llevarse las de los días anteriores.
 */
import fs from 'fs';
import path from 'path';
import { beforeEach, expect, it } from 'vitest';
import { listSystemBackups, pruneSystemBackups, systemBackupDir } from '../src/sysbackup';

const AHORA = new Date(2026, 11, 22, 18, 0);

function copia(dia: number, hora: number): string {
  const file = `skyway-${dia}-${hora}.db`;
  const full = path.join(systemBackupDir(), file);
  fs.writeFileSync(full, 'x');
  const fecha = new Date(2026, 11, dia, hora);
  fs.utimesSync(full, fecha, fecha);
  return file;
}
const quedan = (): string[] => listSystemBackups().map((c) => c.file);

beforeEach(() => {
  fs.rmSync(systemBackupDir(), { recursive: true, force: true });
  fs.mkdirSync(systemBackupDir(), { recursive: true });
});

it('un día con muchas copias conserva la última de cada uno de los 7 días anteriores', () => {
  for (let d = 12; d <= 21; d++) {
    copia(d, 4);
    copia(d, 20);
  }
  for (let h = 6; h <= 15; h++) copia(22, h);
  pruneSystemBackups(7, 7, AHORA);
  expect(quedan()).toEqual([
    ...[15, 14, 13, 12, 11, 10, 9].map((h) => `skyway-22-${h}.db`),
    ...[21, 20, 19, 18, 17, 16, 15].map((d) => `skyway-${d}-20.db`),
  ]);
});

it('con una copia al día quedan las de hoy y los 7 días anteriores', () => {
  for (let d = 5; d <= 22; d++) copia(d, 4);
  pruneSystemBackups(7, 7, AHORA);
  expect(quedan()).toEqual([22, 21, 20, 19, 18, 17, 16, 15].map((d) => `skyway-${d}-4.db`));
});

it('si hace días que no hay copias, las 7 últimas se conservan aunque sean antiguas', () => {
  for (let d = 1; d <= 9; d++) copia(d, 4);
  pruneSystemBackups(7, 7, AHORA);
  expect(quedan()).toEqual([9, 8, 7, 6, 5, 4, 3].map((d) => `skyway-${d}-4.db`));
});
