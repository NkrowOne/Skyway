import { negocioAll, negocioRun } from './db';

/**
 * Traslado de los registros de despliegues antiguos a `deployment_logs`, en
 * segundo plano y por lotes. Cada lote es una sola orden: si se corta, el
 * siguiente arranque sigue por lo que falte. No vacía las columnas antiguas:
 * una versión anterior de Skyway puede volver a abrir la base y las encuentra.
 */
const LOTE = 50;
/** Respiro entre lotes, para que el panel atienda lo que haya llegado. */
const PAUSA_MS = 50;

/** Traslada el lote que sigue a `desde` (rowid). Devuelve hasta dónde ha llegado, o null si no queda nada. */
export function trasladarLote(desde: number, tamano = LOTE): number | null {
  const [fin] = negocioAll<{ hasta: number | null }>(
    'SELECT MAX(rowid) AS hasta FROM (SELECT rowid FROM deployments WHERE rowid > ? ORDER BY rowid LIMIT ?)',
    desde,
    tamano,
  );
  if (!fin?.hasta) return null;
  negocioRun(
    `INSERT INTO deployment_logs (deployment_id, logs, runtime_logs)
     SELECT d.id, d.logs, d.runtime_logs FROM deployments d
      WHERE d.rowid > ? AND d.rowid <= ?
        AND NOT EXISTS (SELECT 1 FROM deployment_logs l WHERE l.deployment_id = d.id)`,
    desde,
    fin.hasta,
  );
  return fin.hasta;
}

let detenido = false;

export function detenerTraslado(): void {
  detenido = true;
}

/** Traslada todo lo pendiente. Con todo trasladado solo recorre los identificadores. */
export async function trasladarRegistros(): Promise<void> {
  detenido = false;
  let desde: number | null = 0;
  while (desde !== null && !detenido) {
    desde = trasladarLote(desde);
    await new Promise((r) => setTimeout(r, PAUSA_MS).unref());
  }
}
