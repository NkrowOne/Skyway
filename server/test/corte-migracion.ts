/**
 * Arranca la base de datos y se mata a sí mismo mientras se crea el historial de
 * pausas. Lo lanza `dias-suspendidos.test.ts` en un proceso aparte, con su misma
 * carpeta de datos. Con SIGKILL no se cierra la base ni se deshace nada: lo que
 * queda en el disco es lo que dejaría un apagado.
 */
import Database from 'better-sqlite3';
import { initDb } from '../src/db';

const corte = process.argv[2];
const morir = (): void => void process.kill(process.pid, 'SIGKILL');
const exec = Database.prototype.exec;
Database.prototype.exec = function (this: Database.Database, sql: string) {
  if (!/^\s*INSERT INTO pausas_cuota/.test(sql)) return exec.call(this, sql);
  if (corte === 'antes de rellenar') morir();
  exec.call(this, corte === 'a mitad de rellenar' ? sql.slice(0, sql.indexOf(';') + 1) : sql);
  morir();
  return this;
};
initDb();
