import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { config } from '../src/config';
import { closeDb, initDb } from '../src/db';

/** Columnas que apuntan a otra tabla y no encabezan ningún índice completo (ni la clave). */
function clavesSinIndice(base: Database.Database): string[] {
  const nombres = (sql: string): string[] => (base.prepare(sql).all() as { name: string }[]).map((r) => r.name);
  const sinIndice: string[] = [];
  for (const tabla of nombres("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
    const primeras = new Set(
      (base.pragma(`index_list(${tabla})`) as { name: string; partial: number }[])
        // Un índice parcial (con WHERE) no sirve para el ON DELETE.
        .filter((i) => !i.partial)
        .map((i) => (base.pragma(`index_info(${i.name})`) as { name: string }[])[0]?.name),
    );
    for (const c of base.pragma(`table_info(${tabla})`) as { name: string; pk: number }[]) if (c.pk === 1) primeras.add(c.name);
    for (const f of base.pragma(`foreign_key_list(${tabla})`) as { from: string }[]) {
      if (!primeras.has(f.from)) sinIndice.push(`${tabla}.${f.from}`);
    }
  }
  return sinIndice;
}

let base: Database.Database;
beforeAll(() => {
  initDb();
  base = new Database(path.join(config.dataDir, 'skyway.db'), { readonly: true });
});
afterAll(() => {
  base.close();
  closeDb();
});

it('toda columna que apunta a otra tabla tiene índice', () => {
  expect(clavesSinIndice(base)).toEqual([]);
});
