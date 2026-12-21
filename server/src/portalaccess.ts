/**
 * Acceso al Área de clientes por enlace de correo (sin contraseña).
 *
 * - Sin enumeración: la respuesta a la petición es la misma exista o no el
 *   correo, y el envío va en segundo plano (no se espera al SMTP, que delataría
 *   por el tiempo si hubo correo).
 * - El enlace lleva 32 bytes aleatorios; se guarda solo su hash, caduca a los
 *   15 minutos y se consume una sola vez, de forma atómica.
 * - Como mucho 3 enlaces por usuario cada 15 minutos (los de más no se crean,
 *   con la misma respuesta) y un tope global por clave, para que nadie use la
 *   web como cañón de correos.
 * - Solo los propietarios de una cuenta entran: ni administradores ni miembros.
 */
import crypto from 'crypto';
import { hashApiToken } from './auth';
import { brandName, canSendMail, getPortalSettings, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { consumePortalLoginToken, countPortalLoginTokensSince, getUser, getUserByEmail, getWorkspace, insertPortalLoginToken, prunePortalTokens } from './db';
import { UserRow, WorkspaceRow } from './types';

export const LOGIN_TOKEN_TTL_MS = 15 * 60_000;
const MAX_POR_USUARIO = 3;
/** Peticiones de acceso por clave del portal y hora (exista o no el correo). */
const MAX_POR_CLAVE_HORA = 120;
const porClave = new Map<string, number[]>();

let ultimaPoda = 0;

/**
 * Borra los enlaces y saltos caducados como mucho una vez por hora, al paso de
 * las peticiones: sin temporizador propio que mantenga vivo el proceso.
 */
export function prunePortalTokensSometimes(): void {
  const ahora = Date.now();
  if (ahora - ultimaPoda < 3_600_000) return;
  ultimaPoda = ahora;
  try {
    prunePortalTokens();
  } catch {
    /* la poda nunca debe romper una petición */
  }
}

export type AccessRequestResult = { ok: true } | { ok: false; status: number; code: string; error: string };

/** ¿Puede Skyway mandar enlaces de acceso ahora mismo? */
export function portalLoginAvailable(): boolean {
  return getPortalSettings().loginEnabled && canSendMail() && !!portalPublicUrl();
}

function dentroDelTopeGlobal(keyId: string): boolean {
  const ahora = Date.now();
  const marcas = (porClave.get(keyId) ?? []).filter((t) => ahora - t < 3_600_000);
  if (marcas.length >= MAX_POR_CLAVE_HORA) {
    porClave.set(keyId, marcas);
    return false;
  }
  marcas.push(ahora);
  porClave.set(keyId, marcas);
  return true;
}

/** Propietario con cuenta, o null (los demás no entran en el Área de clientes). */
function propietario(user: UserRow | undefined): { user: UserRow; workspace: WorkspaceRow } | null {
  if (!user || user.role !== 'owner' || !user.workspace_id) return null;
  const workspace = getWorkspace(user.workspace_id);
  return workspace ? { user, workspace } : null;
}

export function requestPortalAccess(emailRaw: string, keyId: string): AccessRequestResult {
  if (!portalLoginAvailable()) {
    return { ok: false, status: 503, code: 'login_unavailable', error: 'El acceso por correo no está disponible en este momento.' };
  }
  prunePortalTokensSometimes();
  if (!dentroDelTopeGlobal(keyId)) {
    return { ok: false, status: 429, code: 'rate_limited', error: 'Demasiadas peticiones. Espera unos minutos antes de volver a intentarlo.' };
  }
  const found = propietario(getUserByEmail(emailRaw.trim().toLowerCase()));
  if (!found) return { ok: true };
  const { user, workspace } = found;
  const ahora = Date.now();
  if (countPortalLoginTokensSince(user.id, ahora - LOGIN_TOKEN_TTL_MS) >= MAX_POR_USUARIO) return { ok: true };

  const token = crypto.randomBytes(32).toString('base64url');
  insertPortalLoginToken({
    token_hash: hashApiToken(token),
    user_id: user.id,
    workspace_id: workspace.id,
    key_id: keyId,
    expires_at: ahora + LOGIN_TOKEN_TTL_MS,
  });
  const url = `${portalPublicUrl()}/clientes/acceso?t=${encodeURIComponent(token)}`;
  const marca = brandName();
  // Sin esperar: sendBrandMail nunca lanza y su resultado no cambia la respuesta.
  void sendBrandMail({
    to: user.email,
    subject: `Su enlace de acceso al Área de clientes de ${marca}`,
    heading: 'Acceda al Área de clientes',
    formal: true,
    label: 'Acceso',
    preheader: 'Su enlace de acceso caduca en 15 minutos y solo se puede usar una vez.',
    showUrl: true,
    paragraphs: [
      saludoCorreo(workspace.name),
      'Se ha solicitado un enlace para acceder al Área de clientes con su cuenta. Pulse el botón para acceder.',
      'El enlace **caduca en 15 minutos** y solo se puede usar una vez.',
    ],
    details: [{ label: 'Cuenta', value: workspace.name }],
    action: { label: 'Acceder al Área de clientes', url },
    footnote: 'Si no ha solicitado este acceso, ignore este correo: nadie podrá acceder sin el enlace.',
    kind: 'portal_access',
    workspaceId: workspace.id,
  }).catch(() => undefined);
  return { ok: true };
}

/** Canjea el enlace (un solo uso). null = caducado, usado, inexistente o el usuario ya no es propietario. */
export function verifyPortalAccess(token: string): { user: UserRow; workspace: WorkspaceRow } | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const row = consumePortalLoginToken(hashApiToken(token));
  if (!row) return null;
  const found = propietario(getUser(row.user_id));
  if (!found || found.workspace.id !== row.workspace_id) return null;
  return found;
}
