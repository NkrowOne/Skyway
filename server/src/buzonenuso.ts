/**
 * Buzones de un alta abierta (`altaweb.ts`) cuya contraseña ya tiene el cliente porque la ha cambiado desde su Área
 * o porque ya los utilizaba. En la página del alta se crea una sola vez (`altaactivar.ts`): sin la marca `nuevo`, no
 * se le vuelve a pedir. Aparte, y sin importar `altaweb.ts`, que depende de quien lo llama.
 */
import { negocioAll, negocioRun } from './db';
import { safeParse } from './util';

/** `creadaAqui`: la ha creado en la página del alta y conserva `nuevo`; la marca es para la versión anterior, que con ella no la cambia. */
export function marcarBuzonEnUso(mailboxId: string, creadaAqui = false): void {
  const altas = negocioAll<{ id: string; buzones_creados: string }>(
    "SELECT id, buzones_creados FROM altas_web WHERE estado <> 'cancelada' AND instr(buzones_creados, ?) > 0",
    mailboxId,
  );
  for (const a of altas) {
    const creados = safeParse<{ id: string; email: string; nuevo: boolean }[]>(a.buzones_creados, []);
    const nuevos = creados.map((b) => (b.id === mailboxId ? { ...b, ...(creadaAqui ? {} : { nuevo: false }), yaExistia: true } : b));
    negocioRun('UPDATE altas_web SET buzones_creados = ? WHERE id = ?', JSON.stringify(nuevos), a.id);
  }
}
