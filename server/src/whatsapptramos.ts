/**
 * De qué cuenta es cada parte de una conversación de WhatsApp.
 *
 * La conversación es del número, y un número puede dejar una cuenta o pasar a
 * otra. Cada vez que deja una se cierra un tramo (`whatsapp_tramos`): lo escrito
 * hasta entonces sigue siendo de esa cuenta para entregárselo o suprimirlo, y
 * nunca se entrega con los datos de la siguiente.
 */
import { negocioAll, negocioGet, negocioRun, transaction, vaciarBandejaWhatsapp } from './db';
import { id as newId } from './util';
import { olvidarNombreDeUsuario, olvidarUsuariosSinConversacion } from './whatsappidentidad';

/** `hasta` null: lo último de una conversación que hoy es de la cuenta. */
export interface ParteDeCuenta {
  conversacionId: string;
  waId: string;
  nombrePerfil: string | null;
  inicio: number;
  desde: number;
  hasta: number | null;
}

/**
 * El número deja la cuenta. Devuelve desde cuándo lo que se escriba ya no es
 * suyo: siempre después del último mensaje, aunque sea del mismo milisegundo.
 */
export function cerrarTramo(waId: string, workspaceId: string, ahora: number): number {
  const conv = negocioGet<{ id: string }>('SELECT id FROM whatsapp_conversations WHERE wa_id = ?', waId);
  if (!conv) return ahora;
  // También lo que está en cola: con el mismo milisegundo, no se eliminaría al suprimir la cuenta.
  const ultimo =
    negocioGet<{ at: number | null }>(
      `SELECT MAX(at) AS at FROM (
         SELECT MAX(created_at) AS at FROM whatsapp_messages WHERE conversation_id = ?
         UNION ALL SELECT MAX(created_at) FROM whatsapp_salida WHERE conversation_id = ? OR wa_id = ?)`,
      conv.id, conv.id, waId,
    )?.at ?? 0;
  const hasta = Math.max(ahora, ultimo + 1);
  negocioRun(
    `INSERT INTO whatsapp_tramos (id, conversation_id, workspace_id, desde, hasta)
     VALUES (?, ?, ?, (SELECT COALESCE(MAX(hasta), 0) FROM whatsapp_tramos WHERE conversation_id = ?), ?)`,
    newId('wtr'),
    conv.id,
    workspaceId,
    conv.id,
    hasta,
  );
  return hasta;
}

/** Todo lo que se ha hablado con la cuenta: las conversaciones que tiene hoy y los tramos de los números que ha dejado. */
export function partesDeCuenta(workspaceId: string): ParteDeCuenta[] {
  return negocioAll<ParteDeCuenta>(
    `SELECT * FROM (
       SELECT c.id AS conversacionId, c.wa_id AS waId, NULL AS nombrePerfil, MAX(t.desde, c.created_at) AS inicio, t.desde AS desde, t.hasta AS hasta
         FROM whatsapp_tramos t JOIN whatsapp_conversations c ON c.id = t.conversation_id WHERE t.workspace_id = ?
       UNION ALL
       SELECT c.id, c.wa_id, c.nombre_perfil, MAX(COALESCE(u.hasta, 0), c.created_at), COALESCE(u.hasta, 0), NULL
         FROM whatsapp_conversations c
         LEFT JOIN (SELECT conversation_id, MAX(hasta) AS hasta FROM whatsapp_tramos GROUP BY conversation_id) u ON u.conversation_id = c.id
        WHERE c.workspace_id = ?
     ) ORDER BY inicio`,
    workspaceId,
    workspaceId,
  );
}

/** Los mensajes de una parte, del más antiguo al más reciente. */
export function mensajesDeParte(p: ParteDeCuenta): { id: string; direccion: string; autor: string; tipo: string; texto: string; forma: string | null; fecha: number }[] {
  return negocioAll(
    'SELECT id, direccion, autor, tipo, texto, forma, created_at AS fecha FROM whatsapp_messages WHERE conversation_id = ? AND created_at >= ? AND created_at < ? ORDER BY created_at, rowid',
    p.conversacionId,
    p.desde,
    p.hasta ?? Number.MAX_SAFE_INTEGER,
  );
}

/**
 * Suprime lo que se ha hablado con la cuenta, también desde un número que ya no
 * tiene. De una conversación que después ha sido de otros queda solo lo suyo.
 */
export function suprimirConversaciones(workspaceId: string): void {
  transaction(() => {
    const partes = partesDeCuenta(workspaceId);
    for (const p of partes) {
      const rango = [p.desde, p.hasta ?? Number.MAX_SAFE_INTEGER];
      negocioRun('DELETE FROM whatsapp_messages WHERE conversation_id = ? AND created_at >= ? AND created_at < ?', p.conversacionId, ...rango);
      negocioRun('DELETE FROM whatsapp_salida WHERE (conversation_id = ? OR wa_id = ?) AND created_at >= ? AND created_at < ?', p.conversacionId, p.waId, ...rango);
    }
    negocioRun('DELETE FROM whatsapp_tramos WHERE workspace_id = ?', workspaceId);
    negocioRun('DELETE FROM whatsapp_notas WHERE workspace_id = ?', workspaceId);
    // Etiquetas, tema y resumen son de la cuenta que hoy tiene el número: se vaciaron al dejar las anteriores.
    vaciarBandejaWhatsapp({ workspaceId });
    for (const id of new Set(partes.map((p) => p.conversacionId))) {
      // Con el nombre y el motivo que pudo escribir la cuenta; el nombre vuelve a llegar con el próximo mensaje.
      negocioRun(
        `UPDATE whatsapp_conversations SET nombre_perfil = NULL, motivo = NULL,
                workspace_id = CASE WHEN workspace_id = ? THEN NULL ELSE workspace_id END,
                historial_desde = (SELECT MAX(hasta) FROM whatsapp_tramos t WHERE t.conversation_id = whatsapp_conversations.id)
          WHERE id = ?`,
        workspaceId,
        id,
      );
      olvidarNombreDeUsuario(id);
      negocioRun(
        `DELETE FROM whatsapp_conversations WHERE id = ?
            AND NOT EXISTS (SELECT 1 FROM whatsapp_messages m WHERE m.conversation_id = whatsapp_conversations.id)
            AND NOT EXISTS (SELECT 1 FROM whatsapp_numbers n WHERE n.wa_id = whatsapp_conversations.wa_id)`,
        id,
      );
    }
    olvidarUsuariosSinConversacion();
  });
}
