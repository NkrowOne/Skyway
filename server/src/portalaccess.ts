/**
 * Acceso al Área de clientes por enlace de correo (sin contraseña).
 *
 * - Sin enumeración: la respuesta a la petición es la misma exista o no el
 *   correo, y el envío va en segundo plano (no se espera al SMTP, que delataría
 *   por el tiempo si hubo correo).
 * - El enlace lleva 32 bytes aleatorios; se guarda solo su hash, caduca a los
 *   15 minutos y se consume una sola vez, de forma atómica.
 * - Como mucho 3 enlaces por usuario cada 15 minutos (los de más no se crean,
 *   con la misma respuesta) y un tope de peticiones por origen, que solo frena
 *   a quien las hace.
 * - El tope por hora de la clave cuenta enlaces enviados, no peticiones: los
 *   correos inventados no lo gastan y, agotado, cada cuenta sigue recibiendo un
 *   enlace cuando no tiene ninguno vigente. Nadie deja fuera a los demás.
 * - Solo los propietarios de una cuenta entran: ni administradores ni miembros.
 */
import crypto from 'crypto';
import { fireAlert } from './alerts';
import { hashApiToken } from './auth';
import { claveIp } from './claveip';
import { brandName, canSendMail, getPortalSettings, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { consumePortalLoginToken, countPortalLoginTokensSince, getUser, getUserByEmail, getWorkspace, insertPortalLoginToken, prunePortalTokens } from './db';
import { UserRow, WorkspaceRow } from './types';

export const LOGIN_TOKEN_TTL_MS = 15 * 60_000;
const MAX_POR_USUARIO = 3;
/** Topes por hora. En un objeto para que las pruebas los puedan bajar. */
export const TOPES = {
  /** Peticiones desde un mismo origen (la IP de la persona), exista o no el correo. */
  porOrigen: 20,
  /** Peticiones que llegan sin una IP válida: cuentan juntas, nunca sin tope. */
  sinOrigen: 60,
  /** Enlaces enviados por clave del portal antes de limitar las repeticiones. */
  envios: 120,
};
const HORA_MS = 3_600_000;
const porOrigen = new Map<string, number[]>();
const enviados = new Map<string, number[]>();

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

let ultimaLimpieza = 0;

/** Las marcas de la última hora de una clave. Una vez por hora se descartan las entradas caducadas. */
function marcasDe(mapa: Map<string, number[]>, clave: string, ahora: number): number[] {
  if (ahora - ultimaLimpieza >= HORA_MS) {
    ultimaLimpieza = ahora;
    for (const m of [porOrigen, enviados]) {
      for (const [k, v] of m) if (v.every((t) => ahora - t >= HORA_MS)) m.delete(k);
    }
  }
  const marcas = (mapa.get(clave) ?? []).filter((t) => ahora - t < HORA_MS);
  mapa.set(clave, marcas);
  return marcas;
}

/** Llenar el tope de envíos solo pasa con un abuso: se avisa a la administración, sin romper la petición. */
function avisarDeTope(): void {
  try {
    fireAlert({
      severity: 'warning',
      type: 'portal_access_limit',
      title: 'Muchos enlaces de acceso en una hora',
      message: `Se han enviado ${TOPES.envios} enlaces de acceso al Área de clientes en menos de una hora.`,
      explanation: 'Puede ser un abuso. Cada cuenta sigue recibiendo un enlace cuando no tiene ninguno vigente.',
      dedupeKey: 'portal:enlaces',
    });
  } catch {
    /* el aviso no puede cambiar la respuesta */
  }
}

/** Propietario con cuenta, o null (los demás no entran en el Área de clientes). */
function propietario(user: UserRow | undefined): { user: UserRow; workspace: WorkspaceRow } | null {
  if (!user || user.role !== 'owner' || !user.workspace_id) return null;
  const workspace = getWorkspace(user.workspace_id);
  return workspace ? { user, workspace } : null;
}

/**
 * `next` es la sección de la web a la que se quería entrar («primeros-pasos»):
 * viaja en el enlace para que sirva también al abrirlo en otro dispositivo. La
 * web decide si la conoce; aquí solo se admite un nombre, nunca una dirección.
 */
export const PORTAL_NEXT = /^[a-z][a-z-]{0,39}$/;

/** `origen` es la IP de la persona que dice la web (`portalClient`). */
export function requestPortalAccess(emailRaw: string, keyId: string, next?: string, origen = ''): AccessRequestResult {
  if (!portalLoginAvailable()) {
    return { ok: false, status: 503, code: 'login_unavailable', error: 'El acceso por correo no está disponible en este momento.' };
  }
  prunePortalTokensSometimes();
  const ahora = Date.now();
  // Antes de buscar la cuenta: el único 429 no puede depender de que exista.
  const marcas = marcasDe(porOrigen, `${keyId}:${origen ? claveIp(origen) : ''}`, ahora);
  if (marcas.length >= (origen ? TOPES.porOrigen : TOPES.sinOrigen)) {
    return { ok: false, status: 429, code: 'rate_limited', error: 'Demasiadas peticiones. Espera unos minutos antes de volver a intentarlo.' };
  }
  marcas.push(ahora);
  const found = propietario(getUserByEmail(emailRaw.trim().toLowerCase()));
  if (!found) return { ok: true };
  const { user, workspace } = found;
  const vigentes = countPortalLoginTokensSince(user.id, ahora - LOGIN_TOKEN_TTL_MS);
  const envios = marcasDe(enviados, keyId, ahora);
  // Siempre la misma respuesta: distinguir estos casos delataría que la cuenta existe.
  if (vigentes >= MAX_POR_USUARIO || (envios.length >= TOPES.envios && vigentes > 0)) return { ok: true };
  envios.push(ahora);
  if (envios.length >= TOPES.envios) avisarDeTope();

  const token = crypto.randomBytes(32).toString('base64url');
  insertPortalLoginToken({
    token_hash: hashApiToken(token),
    user_id: user.id,
    workspace_id: workspace.id,
    key_id: keyId,
    expires_at: ahora + LOGIN_TOKEN_TTL_MS,
  });
  const url = `${portalPublicUrl()}/clientes/acceso?t=${encodeURIComponent(token)}${next && PORTAL_NEXT.test(next) ? `&ir=${next}` : ''}`;
  const marca = brandName();
  // Sin esperar: sendBrandMail nunca lanza y su resultado no cambia la respuesta.
  void sendBrandMail({
    to: user.email,
    subject: `Tu enlace de acceso al Área de clientes de ${marca}`,
    heading: 'Accede al Área de clientes',
    label: 'Acceso',
    preheader: 'El enlace solo se puede utilizar una vez y caduca en 15 minutos.',
    showUrl: true,
    paragraphs: [
      saludoCorreo(workspace.name),
      'Hemos recibido una solicitud para acceder a tu Área de clientes. Pulsa el botón para iniciar la sesión.',
      'El enlace solo se puede utilizar una vez y **caduca en 15 minutos**.',
    ],
    details: [{ label: 'Cuenta', value: workspace.name }],
    action: { label: 'Acceder al Área de clientes', url },
    footnote: 'Si no has solicitado este acceso, no es necesario que hagas nada. Sin el enlace, nadie puede acceder a tu cuenta.',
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
