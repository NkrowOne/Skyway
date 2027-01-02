/**
 * Quién escribe por WhatsApp cuando Meta no da su teléfono.
 *
 * Quien elige un nombre de usuario puede ocultar su número: el aviso de Meta
 * llega entonces solo con su identificador de usuario (`from_user_id`, «ES.» y
 * cifras), que es distinto para cada empresa y cambia si cambia de teléfono.
 *
 * La `wa_id` de todas las tablas es esa persona: su teléfono si se conoce y, si
 * no, su identificador. Meta manda los dos mientras puede, y aquí se guarda qué
 * teléfono es de cada identificador. Así, quien oculta su número después sigue
 * siendo la misma persona: con su cuenta, su conversación y su baja.
 *
 * La relación sale solo de un aviso firmado por Meta (`whatsappprueba.ts`),
 * nunca de lo que diga el bot, y dura lo que la conversación. Lo que pasa cuando
 * llega el teléfono de alguien o cambia de manos, en `whatsapptraspaso.ts`.
 */
import { negocioGet, negocioRun } from './db';

const USUARIO = /^[A-Z]{2}\.[A-Za-z0-9]{1,128}$/;
const TELEFONO = /^[1-9]\d{6,14}$/;

/** ¿Es un identificador de usuario, y no un teléfono? */
export const esUsuario = (waId: string): boolean => USUARIO.test(waId);
export const esWaId = (waId: string): boolean => TELEFONO.test(waId) || esUsuario(waId);

interface UsuarioRow {
  user_id: string;
  wa_id: string | null;
  username: string | null;
}

/** La persona: el teléfono que se conoce de ese identificador o, si no, él mismo. */
export function personaDe(waId: string): string {
  if (!esUsuario(waId)) return waId;
  return negocioGet<UsuarioRow>('SELECT * FROM whatsapp_usuarios WHERE user_id = ?', waId)?.wa_id ?? waId;
}

/** El nombre de usuario y el identificador de una persona, si Meta los ha mandado. */
export function usuarioDe(persona: string): { identificador: string; nombre: string | null } | null {
  const u = negocioGet<UsuarioRow>('SELECT * FROM whatsapp_usuarios WHERE wa_id = ? OR (user_id = ? AND wa_id IS NULL)', persona, persona);
  return u ? { identificador: u.user_id, nombre: u.username } : null;
}

/** «@maria» o «Sin teléfono visible», para quien no lo enseña. Null si es un teléfono. */
export function sinTelefono(persona: string): string | null {
  if (!esUsuario(persona)) return null;
  const nombre = usuarioDe(persona)?.nombre;
  return nombre ? `@${nombre}` : 'Sin teléfono visible';
}

/** Lo que un aviso firmado dice de quien escribe. */
export interface Remitente {
  telefono: string | null;
  usuario: string | null;
  nombreUsuario: string | null;
}

/** Guarda qué teléfono y qué nombre tiene ese identificador. Un teléfono es de uno solo: el último que lo trae. */
export function anotarUsuario(usuario: string, r: Remitente, ahora: number): void {
  if (r.telefono) negocioRun('DELETE FROM whatsapp_usuarios WHERE wa_id = ? AND user_id <> ?', r.telefono, usuario);
  negocioRun(
    `INSERT INTO whatsapp_usuarios (user_id, wa_id, username, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET wa_id = COALESCE(excluded.wa_id, wa_id), username = excluded.username, updated_at = excluded.updated_at`,
    usuario, r.telefono, r.nombreUsuario, ahora,
  );
}

/** Con su conversación se va también su identificador. */
export function olvidarUsuariosSinConversacion(): void {
  negocioRun(
    `DELETE FROM whatsapp_usuarios
      WHERE NOT EXISTS (SELECT 1 FROM whatsapp_conversations c WHERE c.wa_id = COALESCE(whatsapp_usuarios.wa_id, whatsapp_usuarios.user_id))`,
  );
}

/** Se olvida cómo se llama, como el nombre del perfil. Vuelve a llegar con su próximo mensaje. */
export function olvidarNombreDeUsuario(conversacionId: string): void {
  negocioRun('UPDATE whatsapp_usuarios SET username = NULL WHERE COALESCE(wa_id, user_id) = (SELECT wa_id FROM whatsapp_conversations WHERE id = ?)', conversacionId);
}
