/**
 * Esquema de los registros de los despliegues. Va aparte porque lo crea
 * `initDb` (`db.ts`), que no puede importar la lógica.
 *
 * Los registros llegan a cientos de kB por despliegue. Dentro de `deployments`
 * SQLite los recorría enteros para leer cualquier columna posterior, aunque no
 * se pidieran. Las columnas antiguas (`deployments.logs` y `runtime_logs`)
 * siguen ahí: lo que aún no se ha trasladado se lee de ellas
 * (`trasladoregistros.ts`).
 */
import type Database from 'better-sqlite3';

export function crearEsquemaRegistrosDespliegue(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS deployment_logs (
      deployment_id TEXT PRIMARY KEY REFERENCES deployments(id) ON DELETE CASCADE,
      logs TEXT NOT NULL DEFAULT '',
      runtime_logs TEXT
    );
  `);
}
