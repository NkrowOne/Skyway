/** `copias base`: la copia coherente de la base del panel que sube la copia de cada hora, con el panel escribiendo. */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { config } from '../src/config';
import { closeDb, getSetting, initDb, setSetting } from '../src/db';
import { situacionCopias } from '../src/copiasexternas';
import { ejecutarCopias } from '../src/tools/copias';

const salida = () => path.join(config.dataDir, 'salida.db');
async function copias(argv: string[]) {
  const err: string[] = [];
  const out: string[] = [];
  const code = await ejecutarCopias(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

beforeAll(() => initDb());
afterAll(() => closeDb());

it('copia la base con lo último escrito, en un solo fichero y sin tocar la original', async () => {
  // Con WAL, lo recién escrito está en skyway.db-wal y no en el fichero principal.
  setSetting('prueba', 'recién escrito');
  const r = await copias(['base', salida()]);
  expect(r.code, r.err).toBe(0);
  expect(JSON.parse(r.out).bytes).toBe(fs.statSync(salida()).size);
  expect(fs.readdirSync(config.dataDir).filter((f) => f.startsWith('salida.db'))).toEqual(['salida.db']);
  const copia = new Database(salida(), { readonly: true });
  expect(copia.prepare("SELECT value FROM settings WHERE key = 'prueba'").pluck().get()).toBe('recién escrito');
  copia.close();
  setSetting('prueba', 'después');
  expect(getSetting('prueba')).toBe('después');
});

it('no escribe encima de otro fichero ni sin saber dónde', async () => {
  expect((await copias(['base', salida()])).code).toBe(1);
  expect((await copias(['base'])).err).toContain('copias base');
});

it('mientras corre la copia de cada hora se puede pedir otra cosa; con otra operación, no', () => {
  const dir = path.join(config.dataDir, 'copias');
  fs.mkdirSync(dir, { recursive: true });
  const con = (accion: string) => {
    fs.writeFileSync(path.join(dir, 'estado.json'), JSON.stringify({ formato: 1, configuradas: true, enCurso: { accion, inicio: new Date().toISOString(), paso: '' } }));
    return situacionCopias().ocupada;
  };
  expect(con('horaria')).toBe(false);
  expect(con('copia')).toBe(true);
});
