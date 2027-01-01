/**
 * Enlaces de un solo uso para crear la contraseña del panel (invitación de un
 * miembro nuevo) o restablecerla.
 *
 * Por qué así:
 * - El token solo viaja en el correo a la persona: se guarda su hash, nunca se
 *   registra ni se devuelve a quien lo pide (un propietario que lo pidiera
 *   para un miembro podría quedarse con su cuenta).
 * - Un solo uso, con el consumo atómico en la base de datos, y caducidad corta
 *   (72 h la invitación, 2 h el restablecimiento). Pedir uno nuevo anula los
 *   anteriores.
 * - Nunca para un administrador de la plataforma: su acceso controla el Docker
 *   del servidor y no puede depender de un enlace enviado por correo.
 * - Canjearlo equivale a que otra persona restablezca la contraseña: se cierran
 *   las sesiones (epoch) y se revocan tokens y llaves de acceso.
 */
import { brandName, canSendMail, saludoCorreo, sendBrandMail } from './brandmail';
import { hashApiToken } from './auth';
import {
  consumePasswordLink,
  getLivePasswordLinkByHash,
  getUser,
  getWorkspace,
  insertPasswordLink,
  purgePasswordLinks,
  revocarCredencialesDeUsuario,
  transaction,
  updateUserPassword,
} from './db';
import { skywayPublicUrl } from './sso';
import { UserRow } from './types';
import { randomToken } from './util';

export type PasswordLinkPurpose = 'invite' | 'reset';

const HOUR_MS = 3_600_000;
export const PASSWORD_LINK_TTL_MS: Record<PasswordLinkPurpose, number> = { invite: 72 * HOUR_MS, reset: 2 * HOUR_MS };
/** Los enlaces usados o caducados se conservan un tiempo (auditoría) y después se borran. */
const RETENCION_MS = 30 * 24 * HOUR_MS;
const TOKEN_RE = /^[0-9a-f]{64}$/;

export class PasswordLinkError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PasswordLinkError';
  }
}

/** Política de contraseñas del panel (la misma que el resto de Skyway). */
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 200;

/**
 * Comprueba que se puede enviar un enlace a este usuario y devuelve la URL
 * pública del panel. Lanza `PasswordLinkError` si es administrador o si no
 * hay URL pública.
 */
export function assertPasswordLinkPossible(user: UserRow): string {
  if (user.role === 'admin') {
    throw new PasswordLinkError(403, 'forbidden', 'No se pueden enviar enlaces de contraseña a un administrador de la plataforma.');
  }
  const base = skywayPublicUrl();
  if (!base) {
    throw new PasswordLinkError(
      409,
      'panel_url_missing',
      'Falta la dirección pública del panel. Indícala en Área de clientes → Conexión con la web pública para poder enviar enlaces.',
    );
  }
  return base;
}

/** Crea el enlace (sin enviarlo). Lanza `PasswordLinkError` como `assertPasswordLinkPossible`. */
export function createPasswordLink(
  user: UserRow,
  purpose: PasswordLinkPurpose,
  createdBy: string | null,
): { url: string; expiresAt: number } {
  const base = assertPasswordLinkPossible(user);
  const ahora = Date.now();
  purgePasswordLinks(ahora - RETENCION_MS);
  const token = randomToken(32);
  const expiresAt = ahora + PASSWORD_LINK_TTL_MS[purpose];
  insertPasswordLink({ user_id: user.id, token_hash: hashApiToken(token), purpose, created_by: createdBy, created_at: ahora, expires_at: expiresAt });
  return { url: `${base}/crear-contrasena?t=${token}`, expiresAt };
}

/**
 * Crea el enlace y lo envía por correo a la persona. Si no hay correo con el
 * que enviarlo, no se crea (un enlace que nadie recibe no sirve y solo
 * anularía el anterior): `{ sent: false }`.
 */
export async function sendPasswordLink(
  user: UserRow,
  purpose: PasswordLinkPurpose,
  createdBy: string | null,
): Promise<{ sent: boolean; error?: string }> {
  // Las comprobaciones (administrador, URL del panel) van antes que el correo.
  assertPasswordLinkPossible(user);
  if (!canSendMail()) return { sent: false, error: 'No hay correo configurado para enviar el enlace.' };
  const link = createPasswordLink(user, purpose, createdBy);
  const marca = brandName();
  const ws = user.workspace_id ? getWorkspace(user.workspace_id) : undefined;
  const horas = Math.round(PASSWORD_LINK_TTL_MS[purpose] / HOUR_MS);
  const r = await sendBrandMail({
    to: user.email,
    kind: purpose === 'invite' ? 'invite' : 'password',
    workspaceId: user.workspace_id ?? null,
    subject: purpose === 'invite' ? `Crea tu contraseña para el panel de ${marca}` : `Restablece tu contraseña del panel de ${marca}`,
    heading: purpose === 'invite' ? 'Crea tu contraseña' : 'Restablece tu contraseña',
    label: 'Acceso',
    preheader:
      purpose === 'invite'
        ? 'Ya tienes acceso al panel. Crea tu contraseña para empezar.'
        : `Elige una contraseña nueva. El enlace caduca en ${horas} horas.`,
    showUrl: true,
    paragraphs:
      purpose === 'invite'
        ? [
            saludoCorreo(ws?.name),
            'Ya tienes acceso al panel. Pulsa el botón para crear tu contraseña y empezar.',
            `El enlace solo se puede utilizar una vez y **caduca en ${horas} horas**.`,
          ]
        : [
            saludoCorreo(ws?.name),
            'Hemos recibido una solicitud para restablecer tu contraseña del panel. Pulsa el botón para elegir una nueva.',
            `El enlace solo se puede utilizar una vez y **caduca en ${horas} horas**. Al cambiar la contraseña, se cierran las sesiones abiertas.`,
          ],
    details: [...(ws ? [{ label: 'Cuenta', value: ws.name }] : []), { label: 'Usuario', value: user.email }],
    action: { label: purpose === 'invite' ? 'Crear la contraseña' : 'Restablecer la contraseña', url: link.url },
    footnote: purpose === 'invite' ? 'Si no esperabas este correo, no es necesario que hagas nada.' : 'Si no has solicitado este cambio, no es necesario que hagas nada. Tu contraseña actual sigue siendo válida.',
  });
  return r.ok ? { sent: true } : { sent: false, error: r.error };
}

// ---------- enlaces pedidos por la propia persona ----------
//
// La ruta pública `/api/auth/recovery-link` deja que cualquiera pida un enlace
// para cualquier correo. Sin freno por cuenta, alguien podría llenar el buzón
// de otra persona o anular una y otra vez su enlace vigente (pedir uno nuevo
// anula los anteriores), así que se admite uno cada 10 minutos y 3 al día por
// cuenta, antes de crear nada.

const ENLACE_PROPIO_INTERVALO_MS = 10 * 60_000;
const ENLACE_PROPIO_DIA_MS = 24 * HOUR_MS;
const ENLACE_PROPIO_MAX_DIA = 3;
const MAX_CUENTAS_ENLACE = 5000;
const enlacesPropios = new Map<string, number[]>();

/**
 * Apunta un enlace pedido por la propia persona si aún le quedan; devuelve
 * false (sin apuntar nada) si ha pedido otro hace poco o ya ha agotado el día.
 */
export function reservarEnlacePropio(userId: string): boolean {
  const ahora = Date.now();
  const marcas = (enlacesPropios.get(userId) ?? []).filter((t) => ahora - t < ENLACE_PROPIO_DIA_MS);
  if (marcas.length >= ENLACE_PROPIO_MAX_DIA || (marcas.length > 0 && ahora - marcas[marcas.length - 1] < ENLACE_PROPIO_INTERVALO_MS)) {
    enlacesPropios.set(userId, marcas);
    return false;
  }
  marcas.push(ahora);
  enlacesPropios.delete(userId);
  enlacesPropios.set(userId, marcas);
  while (enlacesPropios.size > MAX_CUENTAS_ENLACE) {
    const masAntigua = enlacesPropios.keys().next().value;
    if (masAntigua === undefined) break;
    enlacesPropios.delete(masAntigua);
  }
  return true;
}

/** Usuario del enlace si está vigente; null si no existe, se usó, caducó o es de un administrador. */
export function lookupPasswordLink(token: string): { user: UserRow; purpose: PasswordLinkPurpose } | null {
  if (!TOKEN_RE.test(token)) return null;
  const row = getLivePasswordLinkByHash(hashApiToken(token), Date.now());
  if (!row) return null;
  const user = getUser(row.user_id);
  if (!user || user.role === 'admin') return null;
  return { user, purpose: row.purpose };
}

/**
 * Canjea el enlace con la contraseña nueva (ya hasheada fuera: el hash es
 * asíncrono y el canje, una transacción síncrona). Devuelve el usuario y lo
 * revocado, o null si el enlace no vale.
 */
export function redeemPasswordLink(
  token: string,
  passwordHash: string,
): { user: UserRow; purpose: PasswordLinkPurpose; revocadas: { tokens: number; llaves: number; codigos: number } } | null {
  if (!TOKEN_RE.test(token)) return null;
  const hash = hashApiToken(token);
  return transaction(() => {
    const row = consumePasswordLink(hash, Date.now());
    if (!row) return null;
    const user = getUser(row.user_id);
    // Un usuario ascendido a administrador después de enviarle el enlace no entra por aquí.
    if (!user || user.role === 'admin') return null;
    updateUserPassword(user.id, passwordHash, { primera: row.purpose === 'invite' });
    const revocadas = revocarCredencialesDeUsuario(user.id);
    return { user, purpose: row.purpose, revocadas };
  });
}
