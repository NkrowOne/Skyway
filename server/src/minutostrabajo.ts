/**
 * Minutos de trabajo: una sola tabla para el tiempo de construir una web a
 * medida, de los cambios y del soporte. De aquí salen el coste real de cada
 * servicio y lo que pasa de lo incluido en un plan.
 *
 * - `referencia` identifica el trabajo dentro de su encargo o solicitud:
 *   repetir una petición con la misma no suma dos veces.
 * - `motivo`: `fallo` (nuestro) y `duda` se anotan para conocer el coste, pero no
 *   gastan lo incluido ni se cobran. Sin motivo, cuentan.
 * - No guarda datos del cliente; `detalle` dice qué se hizo, sin nombres. Al
 *   suprimir la cuenta, la fila se separa de ella y el detalle se vacía.
 * - `minutos_cargos`: qué tramos de qué mes cobra cada cargo (`minutoscuenta.ts`).
 * - `minutos_incluidos`: los incluidos de un mes terminado, guardados antes de
 *   cambiar una cuota o su producto (`guardarMesesTerminados`).
 * - Se conservan 24 meses (`plazos.ts`).
 */
import type Database from 'better-sqlite3';
import { negocioAll, negocioRun } from './db';
import { id as newId } from './util';

export type ConceptoMinutos = 'construccion' | 'cambio' | 'soporte';
export type QuienMinutos = 'agente' | 'persona';
export type MotivoSinCobro = 'fallo' | 'duda';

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
    -- Lo anotado en la ficha, sin encargo ni solicitud: repetir el envío no lo suma dos veces.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_minutos_cuenta_ref ON minutos_trabajo(workspace_id, referencia)
      WHERE encargo_id IS NULL AND request_id IS NULL;
    CREATE TABLE IF NOT EXISTS minutos_cargos (
      charge_id TEXT PRIMARY KEY REFERENCES pending_charges(id) ON DELETE CASCADE,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      mes TEXT NOT NULL,
      tramos INTEGER NOT NULL CHECK (tramos > 0)
    );
    CREATE INDEX IF NOT EXISTS idx_minutos_cargos_mes ON minutos_cargos(workspace_id, mes);
    CREATE TABLE IF NOT EXISTS minutos_incluidos (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      mes TEXT NOT NULL,
      minutos INTEGER NOT NULL CHECK (minutos > 0),
      PRIMARY KEY (workspace_id, mes)
    );
  `);
  const columnas = new Set((db.pragma('table_info(minutos_trabajo)') as { name: string }[]).map((c) => c.name));
  if (!columnas.has('motivo')) db.exec("ALTER TABLE minutos_trabajo ADD COLUMN motivo TEXT CHECK (motivo IN ('fallo', 'duda'))");
  if (!columnas.has('detalle')) db.exec("ALTER TABLE minutos_trabajo ADD COLUMN detalle TEXT NOT NULL DEFAULT ''");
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
  motivo?: MotivoSinCobro | null;
  detalle?: string;
  /** Cuándo se hizo el trabajo. Sin valor, ahora. */
  cuando?: number;
}

/** Anota los minutos. Devuelve false si esa referencia ya estaba anotada. */
export function registrarMinutos(m: NuevosMinutos): boolean {
  return (
    negocioRun(
      `INSERT INTO minutos_trabajo (id, workspace_id, encargo_id, request_id, concepto, quien, minutos, referencia, actor, motivo, detalle, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      newId('min'),
      m.workspaceId,
      m.encargoId ?? null,
      m.requestId ?? null,
      m.concepto,
      m.quien,
      m.minutos,
      m.referencia,
      m.actor,
      m.motivo ?? null,
      m.detalle ?? '',
      m.cuando ?? Date.now(),
    ) === 1
  );
}

/** Supresión de la cuenta: queda cuánto se trabajó, sin forma de saber para quién. */
export function separarMinutosDeCuenta(workspaceId: string): void {
  negocioRun("UPDATE minutos_trabajo SET workspace_id = NULL, encargo_id = NULL, request_id = NULL, referencia = id, detalle = '' WHERE workspace_id = ?", workspaceId);
}

export function minutosDeEncargo(encargoId: string): Record<QuienMinutos, number> {
  const total = { agente: 0, persona: 0 };
  for (const f of negocioAll<{ quien: QuienMinutos; n: number }>('SELECT quien, SUM(minutos) AS n FROM minutos_trabajo WHERE encargo_id = ? GROUP BY quien', encargoId)) {
    total[f.quien] = f.n;
  }
  return total;
}
