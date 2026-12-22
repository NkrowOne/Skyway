/**
 * Minutos de trabajo: una sola tabla para el tiempo de construir una web a
 * medida, de los cambios y del soporte. De aquí salen el coste real de cada
 * servicio y lo que pasa de lo incluido en un plan.
 *
 * - `referencia` identifica el trabajo dentro de su encargo o solicitud:
 *   repetir una petición con la misma no suma dos veces.
 * - No guarda datos del cliente. Al suprimir la cuenta, la fila se separa de ella.
 * - Se conservan 24 meses (`plazos.ts`).
 */
import type Database from 'better-sqlite3';
import { negocioAll, negocioRun } from './db';
import { id as newId } from './util';

export type ConceptoMinutos = 'construccion' | 'cambio' | 'soporte';
export type QuienMinutos = 'agente' | 'persona';

export function crearEsquemaMinutos(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS minutos_trabajo (
      id TEXT PRIMARY KEY,
      workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
      encargo_id TEXT REFERENCES encargos_web(id) ON DELETE CASCADE,
      request_id TEXT REFERENCES requests(id) ON DELETE SET NULL,
      concepto TEXT NOT NULL CHECK (concepto IN ('construccion', 'cambio', 'soporte')),
      quien TEXT NOT NULL CHECK (quien IN ('agente', 'persona')),
      minutos INTEGER NOT NULL CHECK (minutos > 0),
      referencia TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_minutos_encargo ON minutos_trabajo(encargo_id, referencia);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_minutos_solicitud ON minutos_trabajo(request_id, referencia);
    CREATE INDEX IF NOT EXISTS idx_minutos_cuenta ON minutos_trabajo(workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_minutos_fecha ON minutos_trabajo(created_at);
  `);
}

export interface NuevosMinutos {
  workspaceId: string | null;
  encargoId?: string;
  requestId?: string;
  concepto: ConceptoMinutos;
  quien: QuienMinutos;
  minutos: number;
  referencia: string;
  actor: string;
}

/** Anota los minutos. Devuelve false si esa referencia ya estaba anotada. */
export function registrarMinutos(m: NuevosMinutos): boolean {
  return (
    negocioRun(
      `INSERT INTO minutos_trabajo (id, workspace_id, encargo_id, request_id, concepto, quien, minutos, referencia, actor, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      newId('min'),
      m.workspaceId,
      m.encargoId ?? null,
      m.requestId ?? null,
      m.concepto,
      m.quien,
      m.minutos,
      m.referencia,
      m.actor,
      Date.now(),
    ) === 1
  );
}

/** Supresión de la cuenta: queda cuánto se trabajó, sin forma de saber para quién. */
export function separarMinutosDeCuenta(workspaceId: string): void {
  negocioRun('UPDATE minutos_trabajo SET workspace_id = NULL, encargo_id = NULL, request_id = NULL, referencia = id WHERE workspace_id = ?', workspaceId);
}

export function minutosDeEncargo(encargoId: string): Record<QuienMinutos, number> {
  const total = { agente: 0, persona: 0 };
  for (const f of negocioAll<{ quien: QuienMinutos; n: number }>('SELECT quien, SUM(minutos) AS n FROM minutos_trabajo WHERE encargo_id = ? GROUP BY quien', encargoId)) {
    total[f.quien] = f.n;
  }
  return total;
}
