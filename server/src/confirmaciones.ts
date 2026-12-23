/**
 * Lo que queda por hacer después de aceptar un presupuesto: emitir la factura,
 * confirmárselo al cliente y avisar a la administración.
 *
 * Se apunta en la MISMA transacción que la aceptación y se borra al terminar.
 * Así, un reinicio o un servidor de correo caído no dejan al cliente sin su
 * confirmación, que la ley pide en 24 horas (LSSI art. 28). Aquí solo está la
 * cola; el trabajo lo hace `terminarAceptacion` (`quotes.ts`).
 */
import { negocioAll, negocioGet, negocioRun } from './db';

const MINUTO_MS = 60_000;
/** Mientras un intento está en marcha, ninguna otra pasada lo repite. */
const RESERVA_MS = 10 * MINUTO_MS;
const ESPERA_MAXIMA_MS = 2 * 60 * MINUTO_MS;
/** Sin confirmar a las 6 horas, se avisa a una persona: quedan 18 para hacerlo a mano. */
export const AVISO_SIN_CONFIRMAR_MS = 6 * 60 * MINUTO_MS;
/** Pasados tres días se deja de intentar. */
export const PLAZO_CONFIRMAR_MS = 3 * 24 * 60 * MINUTO_MS;

export interface PorConfirmar {
  quote_id: string;
  emitir: number;
  factura_id: string | null;
  propietario_id: string | null;
  avisos: string;
  admin_avisado: number;
  intentos: number;
  proximo_at: number;
  created_at: number;
}

/** Dentro de la transacción de la aceptación. El primer intento es el de quien acepta. */
export function apuntarPorConfirmar(p: { quoteId: string; emitir: boolean; propietarioId: string | null; avisos: string[] }, ahora: number): void {
  negocioRun(
    'INSERT INTO aceptaciones_por_confirmar (quote_id, emitir, propietario_id, avisos, proximo_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    p.quoteId,
    p.emitir ? 1 : 0,
    p.propietarioId,
    JSON.stringify(p.avisos),
    ahora + RESERVA_MS,
    ahora,
  );
}

export const porConfirmar = (quoteId: string): PorConfirmar | undefined =>
  negocioGet<PorConfirmar>('SELECT * FROM aceptaciones_por_confirmar WHERE quote_id = ?', quoteId);

/** Las que toca repetir, ya reservadas para quien llama. */
export function reservarPorConfirmar(ahora: number): string[] {
  return negocioAll<PorConfirmar>('SELECT * FROM aceptaciones_por_confirmar WHERE proximo_at <= ? ORDER BY proximo_at LIMIT 50', ahora)
    .filter((f) => negocioRun('UPDATE aceptaciones_por_confirmar SET intentos = intentos + 1, proximo_at = ? WHERE quote_id = ? AND intentos = ?', ahora + RESERVA_MS, f.quote_id, f.intentos) === 1)
    .map((f) => f.quote_id);
}

/** La factura ya no hay que emitirla: o está emitida (`facturaId`, si además hay que enviarla) o no se ha podido. */
export function anotarEmision(quoteId: string, facturaId: string | null, avisos: string[]): void {
  negocioRun('UPDATE aceptaciones_por_confirmar SET emitir = 0, factura_id = ?, avisos = ? WHERE quote_id = ?', facturaId, JSON.stringify(avisos), quoteId);
}

export function anotarAdminAvisado(quoteId: string): void {
  negocioRun('UPDATE aceptaciones_por_confirmar SET admin_avisado = 1 WHERE quote_id = ?', quoteId);
}

/** El correo no ha salido: se repite cada vez más espaciado, con lo que siga faltando. */
export function aplazarConfirmacion(quoteId: string, falta: { facturaId: string | null; propietarioId: string | null }, ahora: number): void {
  const f = porConfirmar(quoteId);
  if (!f) return;
  const espera = Math.min(RESERVA_MS * 2 ** Math.min(f.intentos - 1, 10), ESPERA_MAXIMA_MS);
  negocioRun('UPDATE aceptaciones_por_confirmar SET factura_id = ?, propietario_id = ?, proximo_at = ? WHERE quote_id = ?', falta.facturaId, falta.propietarioId, ahora + espera, quoteId);
}

export function quitarPorConfirmar(quoteId: string): void {
  negocioRun('DELETE FROM aceptaciones_por_confirmar WHERE quote_id = ?', quoteId);
}

export function quitarPorConfirmarDeCuenta(workspaceId: string): void {
  negocioRun('DELETE FROM aceptaciones_por_confirmar WHERE quote_id IN (SELECT id FROM quotes WHERE workspace_id = ?)', workspaceId);
}
