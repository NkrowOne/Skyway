import { getSetting, negocioAll, setSetting } from '../db';
import { cifrarSecreto, descifrarSecreto } from '../registrador';
import { safeParse } from '../util';

const PREFIJO = 'importReport:';

/** El informe conserva su utilidad para el operador sin guardar texto sensible en claro. */
export function guardarInformeImportacion(projectId: string, report: object): boolean {
  try {
    setSetting(`${PREFIJO}${projectId}`, cifrarSecreto(JSON.stringify(report)));
    return true;
  } catch {
    // La importación ya ha creado el proyecto; no provoca que se vuelva a crear.
    return false;
  }
}

/** Migra los anteriores sin revelar su contenido en registros ni en errores. */
export function migrarInformesImportacion(): number {
  let fallos = 0;
  const filas = negocioAll<{ key: string; value: string }>("SELECT key, value FROM settings WHERE key LIKE 'importReport:%'");
  for (const { key, value } of filas) {
    if (value.startsWith('v1.')) continue;
    try {
      setSetting(key, cifrarSecreto(value));
    } catch {
      fallos++;
    }
  }
  return fallos;
}

export function leerInformeImportacion(projectId: string): Record<string, unknown> | null {
  const key = `${PREFIJO}${projectId}`;
  let value = getSetting(key);
  if (!value) return null;
  // También cubre un informe de una copia antigua restaurada tras el arranque.
  if (!value.startsWith('v1.')) {
    try {
      value = cifrarSecreto(value);
      setSetting(key, value);
    } catch {
      return null;
    }
  }
  const report = safeParse<Record<string, unknown> | null>(descifrarSecreto(value), null);
  return report && typeof report === 'object' && !Array.isArray(report) ? report : null;
}
