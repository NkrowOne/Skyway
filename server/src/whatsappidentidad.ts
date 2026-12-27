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
 * nunca de lo que diga el bot, y dura lo que la conversación.
 */
import { negocioAll, negocioGet, negocioRun, transaction } from './db';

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

/** Guarda lo que dice el aviso. Si por fin llega el teléfono de alguien, lo suyo pasa a su teléfono. */
export function anotarRemitente(r: Remitente, ahora = Date.now()): void {
  const { usuario, telefono } = r;
  if (!usuario) return;
  transaction(() => {
    // Un teléfono que cambia de manos llega con otro identificador: el anterior deja de ser él.
    if (telefono) negocioRun('DELETE FROM whatsapp_usuarios WHERE wa_id = ? AND user_id <> ?', telefono, usuario);
    negocioRun(
      `INSERT INTO whatsapp_usuarios (user_id, wa_id, username, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET wa_id = COALESCE(excluded.wa_id, wa_id), username = excluded.username, updated_at = excluded.updated_at`,
      usuario, telefono, r.nombreUsuario, ahora,
    );
    if (telefono) pasarATelefono(usuario, telefono);
  });
}

function pasarATelefono(usuario: string, telefono: string): void {
  const conv = (waId: string) => negocioGet<{ id: string; baja_at: number | null }>('SELECT id, baja_at FROM whatsapp_conversations WHERE wa_id = ?', waId);
  const suya = conv(usuario);
  if (!suya) return;
  // Un número habla por una sola cuenta: si el teléfono ya tiene la suya, se queda con ella.
  if (negocioGet('SELECT 1 FROM whatsapp_numbers WHERE wa_id = ?', telefono)) negocioRun('DELETE FROM whatsapp_numbers WHERE wa_id = ?', usuario);
  else negocioRun('UPDATE whatsapp_numbers SET wa_id = ? WHERE wa_id = ?', telefono, usuario);
  for (const tabla of ['whatsapp_verifications', 'whatsapp_acciones']) negocioRun(`UPDATE ${tabla} SET wa_id = ? WHERE wa_id = ?`, telefono, usuario);
  negocioRun("UPDATE whatsapp_intentos SET clave = ? WHERE tipo = 'verificacion' AND clave = ?", telefono, usuario);
  negocioRun("UPDATE OR REPLACE whatsapp_bloqueos SET clave = ? WHERE tipo = 'verificacion' AND clave = ?", telefono, usuario);
  for (const u of negocioAll<{ dia: string; n: number }>('SELECT dia, n FROM whatsapp_ia_usos WHERE wa_id = ?', usuario)) {
    negocioRun('INSERT INTO whatsapp_ia_usos (dia, wa_id, n) VALUES (?, ?, ?) ON CONFLICT(dia, wa_id) DO UPDATE SET n = n + excluded.n', u.dia, telefono, u.n);
  }
  negocioRun('DELETE FROM whatsapp_ia_usos WHERE wa_id = ?', usuario);
  if (!conv(telefono)) {
    for (const tabla of ['whatsapp_conversations', 'whatsapp_messages', 'whatsapp_archivos', 'whatsapp_salida']) {
      negocioRun(`UPDATE ${tabla} SET wa_id = ? WHERE wa_id = ?`, telefono, usuario);
    }
  } else if (suya.baja_at !== null) {
    // Las dos conversaciones se quedan como están, cada una con su cuenta. Su «no me escribáis» vale en las dos.
    negocioRun('UPDATE whatsapp_conversations SET baja_at = COALESCE(baja_at, ?), avisos_whatsapp = 0 WHERE wa_id = ?', suya.baja_at, telefono);
  }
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
