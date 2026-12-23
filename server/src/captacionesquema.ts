/**
 * `captacion_respuestas.uso` admite el buzón de clientes (`clientes`).
 *
 * Una base anterior tiene la restricción sin él, y SQLite no deja cambiar un
 * CHECK con ALTER: se rehace la tabla en una transacción, con sus columnas y sus
 * índices tal como estén. Ninguna otra tabla la nombra. Idempotente.
 */
import type Database from 'better-sqlite3';

const CHECK_USO = /CHECK\s*\(\s*uso\s+IN\s*\(([^)]*)\)\s*\)/i;

export function admitirBuzonDeClientes(db: Database.Database): void {
  const fila = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'captacion_respuestas'").get() as { sql: string } | undefined;
  const usos = fila && CHECK_USO.exec(fila.sql)?.[1];
  if (!fila || !usos || usos.includes("'clientes'")) return;
  const nueva = fila.sql
    .replace(CHECK_USO, "CHECK (uso IN ('captacion', 'soporte', 'clientes'))")
    .replace(/^CREATE TABLE\s+("?)captacion_respuestas\1/i, 'CREATE TABLE captacion_respuestas_nueva');
  if (!nueva.startsWith('CREATE TABLE captacion_respuestas_nueva')) throw new Error('No se reconoce la tabla de respuestas: no se cambia nada.');
  const contar = (tabla: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${tabla}`).get() as { n: number }).n;
  const indices = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'captacion_respuestas' AND sql IS NOT NULL").all() as { sql: string }[];
  db.transaction(() => {
    const antes = contar('captacion_respuestas');
    db.exec('DROP TABLE IF EXISTS captacion_respuestas_nueva');
    db.exec(nueva);
    db.exec('INSERT INTO captacion_respuestas_nueva SELECT * FROM captacion_respuestas');
    if (contar('captacion_respuestas_nueva') !== antes) throw new Error('La copia de las respuestas no cuadra: no se cambia nada.');
    db.exec('DROP TABLE captacion_respuestas');
    db.exec('ALTER TABLE captacion_respuestas_nueva RENAME TO captacion_respuestas');
    for (const i of indices) db.exec(i.sql);
  })();
}
