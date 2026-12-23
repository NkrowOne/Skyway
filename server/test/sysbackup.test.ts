/**
 * Retención de las copias locales del panel: cada actualización deja la suya,
 * así que un día con muchas no puede llevarse las de los días anteriores. Y la
 * copia en sí, que se hace en otro hilo para no parar el panel.
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { closeDb, initDb } from '../src/db';
import { comprobarIntegridad, ejecutarEnHilo, PlazoAgotado } from '../src/hilobase';
import { systemBackupTick } from '../src/scheduler';
import { createSystemBackup, limpiarCopiasAMedias, listSystemBackups, pruneSystemBackups, systemBackupDir } from '../src/sysbackup';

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

it('la retención se aplica también los días en que la copia la ha dejado una actualización', async () => {
  for (let d = 19; d <= 21; d++) {
    copia(d, 9);
    copia(d, 20);
  }
  for (let h = 6; h <= 17; h++) copia(22, h);
  await systemBackupTick(AHORA);
  // Con la de las 17:00 no toca la diaria: no se añade ninguna y sobran las que no son de hoy ni la última de su día.
  expect(quedan()).toEqual([
    ...[17, 16, 15, 14, 13, 12, 11].map((h) => `skyway-22-${h}.db`),
    ...[21, 20, 19].map((d) => `skyway-${d}-20.db`),
  ]);
});

const conTmp = (): string[] => fs.readdirSync(systemBackupDir()).filter((f) => f.endsWith('.tmp'));
const sinTmp = () => vi.waitFor(() => expect(conTmp()).toEqual([]), { timeout: 5000 });

describe('la copia, en otro hilo', () => {
  beforeAll(() => initDb());
  afterAll(() => closeDb());

  it('se abre, está íntegra y no deja restos', async () => {
    const entrada = await createSystemBackup();
    const full = path.join(systemBackupDir(), entrada.file);
    expect(await comprobarIntegridad(full)).toBeNull();
    const abierta = new Database(full, { readonly: true });
    expect(abierta.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'users'").get()).toEqual({ n: 1 });
    abierta.close();
    await sinTmp();
    expect(quedan()).toEqual([entrada.file]);
  });

  it('dos peticiones a la vez hacen una sola copia', async () => {
    const [a, b] = await Promise.all([createSystemBackup(), createSystemBackup()]);
    expect(b).toEqual(a);
    await sinTmp();
    expect(quedan()).toHaveLength(1);
  });

  it('si falla no deja restos y la siguiente funciona', async () => {
    const base = path.join(config.dataDir, 'skyway.db');
    fs.renameSync(base, `${base}.fuera`);
    try {
      await expect(createSystemBackup()).rejects.toThrow();
    } finally {
      fs.renameSync(`${base}.fuera`, base);
    }
    await sinTmp();
    expect(quedan()).toEqual([]);
    await vi.waitFor(async () => expect((await createSystemBackup()).size).toBeGreaterThan(4096));
  });

  it('una base dañada se detecta', async () => {
    const rota = path.join(systemBackupDir(), 'rota.db');
    fs.writeFileSync(rota, 'esto no es una base de datos'.repeat(500));
    expect(await comprobarIntegridad(rota)).toMatch(/no se pudo comprobar/);
  });

  it('al arrancar se borran las copias a medias y nada más', () => {
    copia(20, 4);
    fs.writeFileSync(path.join(systemBackupDir(), 'skyway-2026-12-20T04-00-00.db.tmp'), 'x');
    expect(limpiarCopiasAMedias()).toBe(1);
    expect(fs.readdirSync(systemBackupDir())).toEqual(['skyway-20-4.db']);
  });
});

describe('el hilo de trabajo', () => {
  const ESPERA = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, datos.ms); return 1;';

  it('el proceso principal sigue respondiendo mientras trabaja', async () => {
    let latidos = 0;
    const reloj = setInterval(() => latidos++, 10);
    await ejecutarEnHilo(`const fin = Date.now() + 500; while (Date.now() < fin); return 1;`, {}).resultado;
    clearInterval(reloj);
    expect(latidos).toBeGreaterThan(10);
  });

  it('pasado el plazo se corta', async () => {
    const t = ejecutarEnHilo(ESPERA, { ms: 60_000 }, 100, 20);
    await expect(t.resultado).rejects.toBeInstanceOf(PlazoAgotado);
    await t.terminado;
  });

  it('una pausa larga del proceso cuenta como un solo paso', async () => {
    const t = ejecutarEnHilo(ESPERA, { ms: 700 }, 400, 20);
    // El panel pausado: el hilo principal no avanza durante más que el plazo.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
    await expect(t.resultado).resolves.toBe(1);
  });
});
