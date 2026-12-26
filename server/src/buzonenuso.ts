/**
 * Buzones de un alta abierta (`altaweb.ts`) cuya contraseña ya tiene el cliente porque la ha cambiado él.
 *
 * El alta genera una contraseña y un enlace de configuración para cada buzón que crea. Si el cliente la cambia
 * antes desde su Área, generar otra lo dejaría sin acceso: el buzón queda como uno que ya utilizaba, y el enlace
 * preparado, que lleva la anterior, se descarta. Aparte, y sin importar `altaweb.ts`, que depende de quien lo llama.
 */
import { negocioAll, negocioRun } from './db';
import { safeParse } from './util';

export function marcarBuzonEnUso(mailboxId: string): void {
  const altas = negocioAll<{ id: string; buzones_creados: string }>(
    "SELECT id, buzones_creados FROM altas_web WHERE estado NOT IN ('hecho', 'cancelada') AND instr(buzones_creados, ?) > 0",
    mailboxId,
  );
  for (const a of altas) {
    const creados = safeParse<{ id: string; email: string; yaExistia?: boolean }[]>(a.buzones_creados, []);
    const nuevos = creados.map((b) => (b.id === mailboxId ? { id: b.id, email: b.email, yaExistia: true } : b));
    negocioRun('UPDATE altas_web SET buzones_creados = ? WHERE id = ?', JSON.stringify(nuevos), a.id);
  }
}
