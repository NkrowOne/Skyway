/** Una base anterior a la del buzón de clientes conserva sus respuestas y sus índices. */
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { admitirBuzonDeClientes } from '../src/captacionesquema';

it('la tabla de respuestas anterior admite el buzón de clientes sin perder nada, y una sola vez', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE IF NOT EXISTS captacion_respuestas (id TEXT PRIMARY KEY, uso TEXT NOT NULL CHECK (uso IN ('captacion', 'soporte')), jmap_id TEXT NOT NULL, UNIQUE (uso, jmap_id));
    ALTER TABLE captacion_respuestas ADD COLUMN resumen TEXT;
    CREATE INDEX idx_r ON captacion_respuestas(jmap_id) WHERE resumen IS NULL;
    INSERT INTO captacion_respuestas VALUES ('a', 'captacion', '1', 'uno'), ('b', 'soporte', '1', NULL)`);
  const meter = () => db.exec("INSERT INTO captacion_respuestas VALUES ('c', 'clientes', '1', NULL)");
  expect(meter).toThrow(/CHECK/);
  const filas = () => db.prepare('SELECT * FROM captacion_respuestas ORDER BY id').all();
  const antes = filas();
  admitirBuzonDeClientes(db);
  expect(filas()).toEqual(antes);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL").all()).toEqual([{ name: 'idx_r' }]);
  meter();
  expect(() => db.exec("INSERT INTO captacion_respuestas VALUES ('d', 'otro', '2', NULL)")).toThrow(/CHECK/);
  expect(() => db.exec("INSERT INTO captacion_respuestas VALUES ('d', 'clientes', '1', NULL)")).toThrow(/UNIQUE/);
  admitirBuzonDeClientes(db);
  expect(filas()).toHaveLength(3);
});
