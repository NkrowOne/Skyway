/** Toda tabla con datos de una cuenta tiene decidido qué le ocurre al suprimirla (`supresiontablas.ts`). */
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { closeDb, initDb, negocioAll } from '../src/db';
import { ALTAS_WEB_SE_CONSERVA, DESTINO_DE_TABLAS } from '../src/supresiontablas';

beforeAll(() => {
  initDb();
});
afterAll(() => closeDb());

it('están todas las tablas con workspace_id, y ninguna que ya no exista', () => {
  const tablas = negocioAll<{ name: string }>(
    `SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c
      WHERE m.type = 'table' AND c.name = 'workspace_id' ORDER BY m.name`,
  ).map((t) => t.name);
  expect(Object.keys(DESTINO_DE_TABLAS).sort()).toEqual(tablas.sort());
});

it('cada columna de altas_web se vacía o está apuntada como que se conserva', () => {
  const fuente = fs.readFileSync(path.join(__dirname, '../src/supresion.ts'), 'utf8');
  const vaciadas = /UPDATE altas_web SET (.+?) WHERE/.exec(fuente)![1].split(', ').map((c) => c.split(' = ')[0]);
  const columnas = negocioAll<{ name: string }>("SELECT name FROM pragma_table_info('altas_web')").map((c) => c.name);
  expect([...vaciadas, ...ALTAS_WEB_SE_CONSERVA].sort()).toEqual(columnas.sort());
});
