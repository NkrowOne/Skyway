/**
 * Cuenta Nubimio: una sola cuenta para el panel de Skyway y el de Mailway.
 *
 * Skyway es quien identifica (contraseña o llave de acceso, aquí) y Mailway
 * confía en él para abrir su panel sin otra contraseña. Mailway nunca llama a
 * Skyway: todo sale de aquí, con el token de gestión de administración.
 *
 * - Un **administrador** entra en la administración de Mailway con un acceso
 *   de un solo uso (120 s) para el administrador de Mailway que tenga su
 *   mismo correo; nunca se crea uno. La sesión que abre allí es delegada:
 *   puede lo mismo que el token de gestión y nada más (no crea tokens ni
 *   cambia contraseñas, llaves de acceso o la conexión con el motor).
 * - El **propietario** de una cuenta entra en el panel de correo de su
 *   cliente con el acceso de un solo uso que ya usaba el Área de clientes.
 *
 * Por qué solo con la sesión del navegador (ver `routes/cuenta.ts`): el salto
 * abre una sesión en otro panel; un token `sky_` robado o una clave `skp_` no
 * deben poder fabricársela.
 *
 * Además, Skyway se da a conocer a Mailway (`conectarCuentaEnMailway`) para
 * que su pantalla de acceso ofrezca «Accede con tu cuenta…», y al cerrar la
 * sesión aquí cierra allí las que se abrieron con la cuenta.
 */
import crypto from 'crypto';
import { brandName } from './brandmail';
import { getSetting } from './db';
import {
  MAILWAY_SETTING,
  MailwayError,
  cachedInfo,
  createClientSso,
  getInfo,
  mailwayConfigured,
  mailwayFetch,
  publicPanelUrl,
  readMailwayConfig,
  safeHttpUrl,
} from './mailway';
import { skywayPublicUrl } from './sso';
import { recortarTexto } from './util';

/** Plazo de las llamadas a Mailway: el navegador espera la respuesta. */
const PLAZO_MS = 6_000;
/** El cierre de sesión no espera más que esto a Mailway. */
const PLAZO_SALIDA_MS = 2_500;
/** Con la cuenta ya conectada, cada cuánto se vuelve a comprobar en Mailway. */
const REVISION_MS = 6 * 3600_000;

export class CuentaError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'CuentaError';
    this.status = status;
    this.code = code;
  }
}

export interface SaltoCorreo {
  url: string;
  expiresAt: number;
}

/** Mailway responde y declara que admite la cuenta (1.11 o posterior). */
async function mailwayAdmiteCuenta(): Promise<boolean> {
  const info = await getInfo();
  return info.features?.cuentaNubimio === true;
}

/** Orígenes en los que vive el panel de Mailway: el que declara y el configurado aquí. */
function origenesDeMailway(): Set<string> {
  const out = new Set<string>();
  for (const base of [publicPanelUrl(), readMailwayConfig().baseUrl]) {
    if (!base) continue;
    try {
      out.add(new URL(base).origin);
    } catch {
      /* una dirección mal guardada no es un origen válido */
    }
  }
  return out;
}

function errorDeMailway(err: unknown): CuentaError {
  if (err instanceof CuentaError) return err;
  if (err instanceof MailwayError) {
    if (err.status === 429) {
      return new CuentaError(429, 'rate_limited', 'Demasiados accesos en poco tiempo. Espera unos minutos antes de volver a intentarlo.');
    }
    if (err.kind === 'auth') {
      return new CuentaError(
        502,
        'mail_token_invalid',
        'Mailway ha rechazado el token de gestión. Revisa la conexión en Ajustes → Correo (Mailway).',
      );
    }
    if (err.kind === 'config') return new CuentaError(409, 'mail_not_configured', 'El correo no está conectado todavía (Ajustes → Correo (Mailway)).');
  }
  return new CuentaError(502, 'mail_unavailable', 'No se ha podido conectar con el correo en este momento. Vuelve a intentarlo.');
}

/**
 * Acceso de un solo uso a la administración de Mailway para el administrador
 * con ese correo. La URL solo se acepta si es del panel de Mailway: se
 * entrega al navegador de quien administra y lleva dentro el acceso.
 */
export async function saltoDeAdministracion(email: string): Promise<SaltoCorreo> {
  if (!mailwayConfigured()) throw new CuentaError(409, 'mail_not_configured', 'El correo no está conectado todavía (Ajustes → Correo (Mailway)).');
  let res: { url?: unknown; expiresAt?: unknown };
  try {
    if (!(await mailwayAdmiteCuenta())) {
      throw new CuentaError(409, 'mail_unsupported', 'Esta versión de Mailway no admite el acceso con la cuenta. Actualiza Mailway.');
    }
    res = await mailwayFetch<{ url?: unknown; expiresAt?: unknown }>('/api/integrations/cuenta-nubimio/acceso', {
      method: 'POST',
      body: { email },
      timeoutMs: PLAZO_MS,
    });
  } catch (err) {
    if (err instanceof MailwayError && err.code === 'admin_not_found') {
      throw new CuentaError(
        409,
        'mail_admin_missing',
        `En Mailway no hay ningún administrador con tu correo (${email}). Para usar la misma cuenta, el correo debe coincidir en los dos paneles.`,
      );
    }
    if (err instanceof MailwayError && err.code === 'admin_sso_disabled') {
      throw new CuentaError(
        409,
        'mail_admin_sso_disabled',
        'El acceso de la administración con la cuenta está desactivado en Mailway (Conexiones → Cuenta Nubimio).',
      );
    }
    if (err instanceof MailwayError && err.code === 'token_required') {
      throw new CuentaError(502, 'mail_token_invalid', 'El token de gestión de Mailway no es de administración. Revisa la conexión en Ajustes → Correo (Mailway).');
    }
    if (err instanceof MailwayError && err.code === 'panel_url_missing') {
      throw new CuentaError(409, 'mail_url_missing', 'Mailway no tiene guardada la URL pública de su panel (Mailway → Ajustes).');
    }
    throw errorDeMailway(err);
  }
  const url = safeHttpUrl(res.url);
  if (!url || typeof res.expiresAt !== 'number') {
    throw new CuentaError(502, 'mail_unavailable', 'La respuesta de Mailway al acceso con la cuenta no es válida.');
  }
  if (!origenesDeMailway().has(new URL(url).origin)) {
    throw new CuentaError(
      502,
      'mail_url_mismatch',
      'Mailway ha devuelto una dirección que no es la de su panel. Revisa la URL pública del panel en Mailway → Ajustes.',
    );
  }
  return { url, expiresAt: res.expiresAt };
}

/** Acceso de un solo uso al panel de correo del cliente de una cuenta, para su propietario. */
export async function saltoDeCliente(clientId: string, email: string, nombre: string): Promise<SaltoCorreo> {
  try {
    const r = await createClientSso(clientId, { email, name: recortarTexto(nombre, 80) });
    return { url: r.url, expiresAt: r.expiresAt };
  } catch (err) {
    if (err instanceof MailwayError && err.status === 409) {
      throw new CuentaError(409, 'mail_user_conflict', 'No es posible acceder al correo con este usuario. Ponte en contacto con soporte.');
    }
    throw errorDeMailway(err);
  }
}

// ---------- Skyway se da a conocer a Mailway ----------

/** Nombre con el que Mailway ofrece la cuenta: «Accede con tu cuenta <nombre>». */
function nombreDeLaCuenta(): string {
  const limpio = brandName().replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim();
  return limpio.slice(0, 40).trim() || 'Nubimio';
}

/** Lo último que se dejó guardado en Mailway (solo en memoria: se recomprueba al arrancar). */
let conectada: { huella: string; at: number } | null = null;

/** Para las pruebas y para cuando cambia la conexión con Mailway. */
export function olvidarCuentaConectada(): void {
  conectada = null;
}

function huellaActual(url: string, nombre: string): string {
  const cfg = readMailwayConfig();
  const token = cfg.token ? crypto.createHash('sha256').update(cfg.token).digest('hex').slice(0, 16) : '';
  return [url, nombre, cfg.baseUrl ?? '', cfg.serviceId ?? '', token].join('|');
}

/**
 * Guarda en Mailway la dirección pública de este panel y su nombre, para que
 * su pantalla de acceso ofrezca entrar con la cuenta. Solo escribe si cambia.
 * Sin URL pública de Skyway, sin Mailway o con un Mailway anterior, no hace nada.
 */
export async function conectarCuentaEnMailway(): Promise<'conectada' | 'sin-cambios' | 'no-aplica'> {
  const publica = skywayPublicUrl();
  // El Skyway que solo cuida el servidor de correo también está conectado con
  // Mailway. Si se presentara, los dos se quitarían el puesto cada pocos minutos
  // y nadie podría acceder con su cuenta.
  if (!publica || !mailwayConfigured() || getSetting(MAILWAY_SETTING.cuenta) === 'no') return 'no-aplica';
  let url: string;
  try {
    // Solo el origen: es lo que admite Mailway, y el panel vive en la raíz.
    url = new URL(publica).origin;
  } catch {
    return 'no-aplica';
  }
  const nombre = nombreDeLaCuenta();
  const huella = huellaActual(url, nombre);
  if (conectada && conectada.huella === huella && Date.now() - conectada.at < REVISION_MS) return 'sin-cambios';

  const info = await getInfo();
  if (info.features?.cuentaNubimio !== true || info.user?.role !== 'admin') return 'no-aplica';
  const actual = await mailwayFetch<{ url?: string; nombre?: string }>('/api/integrations/cuenta-nubimio', { timeoutMs: PLAZO_MS });
  let resultado: 'conectada' | 'sin-cambios' = 'sin-cambios';
  if (actual?.url !== url || actual?.nombre !== nombre) {
    await mailwayFetch('/api/integrations/cuenta-nubimio', { method: 'PUT', body: { url, nombre }, timeoutMs: PLAZO_MS });
    resultado = 'conectada';
  }
  conectada = { huella, at: Date.now() };
  return resultado;
}

/** La presentación en curso, y si alguien pidió otra mientras tanto. */
let enCurso: Promise<void> | null = null;
let otraVez = false;

/**
 * Paso periódico (y al arrancar, o al cambiar lo que se presenta): nunca
 * lanza; si Mailway no responde, se reintenta en el siguiente. Solo hay una
 * presentación a la vez: quien llega durante otra la espera y, como pudo
 * leer los ajustes de antes, se repite una vez al terminar.
 */
export function cuentaTick(): Promise<void> {
  if (enCurso) {
    otraVez = true;
    return enCurso;
  }
  enCurso = (async () => {
    try {
      do {
        otraVez = false;
        try {
          await conectarCuentaEnMailway();
        } catch {
          /* Mailway caído o sin permiso: no es un error del panel */
        }
      } while (otraVez);
    } finally {
      enCurso = null;
    }
  })();
  return enCurso;
}

/** Espera a la presentación en curso, si la hay (las rutas la lanzan sin esperarla). */
export async function cuentaAsentada(): Promise<void> {
  while (enCurso) await enCurso;
}

/**
 * Cierre de sesión encadenado: cierra en Mailway las sesiones que esa persona
 * abrió con la cuenta (las que abrió allí con contraseña o llave, no). Nunca
 * lanza ni retrasa la salida más de `PLAZO_SALIDA_MS`.
 */
export async function cerrarSesionesDeCorreo(email: string): Promise<void> {
  if (!mailwayConfigured()) return;
  // Un Mailway anterior (sin la cuenta) ya se sabe que no tiene la ruta; si aún
  // no se sabe, se intenta: su 404 no molesta.
  if (cachedInfo() && cachedInfo()?.features?.cuentaNubimio !== true) return;
  const cierre = mailwayFetch('/api/integrations/cuenta-nubimio/salida', {
    method: 'POST',
    body: { email },
    timeoutMs: PLAZO_SALIDA_MS,
  }).catch(() => undefined); // la sesión de Skyway se cierra igual; la de Mailway caduca sola
  // La petición prueba la dirección interna y la pública: el tope es para las dos.
  let reloj: NodeJS.Timeout | undefined;
  const tope = new Promise<void>((resolve) => {
    reloj = setTimeout(resolve, PLAZO_SALIDA_MS);
    reloj.unref();
  });
  await Promise.race([cierre, tope]);
  if (reloj) clearTimeout(reloj);
}
