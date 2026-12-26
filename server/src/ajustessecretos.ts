/**
 * Los secretos que viven en los ajustes del panel: se guardan cifrados con la
 * clave que está fuera de la base de datos (`cifrarSecreto`). Así una copia de
 * `skyway.db` no basta para usarlos.
 *
 * Quien los necesita los lee con `leerSecreto`, nunca con `getSetting`.
 */
import { auditSystem } from './audit';
import { getSetting, setSetting } from './db';
import { cifrarSecreto, descifrarSecreto } from './registrador';

/** Cada ajuste secreto y cómo se llama de cara a la administración. */
export const NOMBRE_SECRETO = {
  githubToken: 'el token global de GitHub',
  alertTelegramToken: 'el token del bot de Telegram',
  stripeSecretKey: 'la clave secreta de Stripe',
  stripeWebhookSecret: 'el secreto del webhook de Stripe',
  smtpPass: 'la contraseña del correo saliente',
  'mailway.token': 'el token de gestión de Mailway',
  'mailway.traefikToken': 'el token de Traefik de Mailway',
  'cloudflare.token': 'el token de Cloudflare',
  'ai.geminiApiKey': 'la clave de Gemini',
  'ai.anthropicApiKey': 'la clave de Anthropic',
  'ai.openaiApiKey': 'la clave de OpenAI',
  'listaRobinson.claveAcceso': 'la clave de acceso de la Lista Robinson',
  'listaRobinson.secreto': 'el secreto de la Lista Robinson',
  'sms.labsmobileToken': 'el token de LabsMobile (SMS)',
} as const;
export type AjusteSecreto = keyof typeof NOMBRE_SECRETO;
export const AJUSTES_SECRETOS = Object.keys(NOMBRE_SECRETO) as AjusteSecreto[];

const CIFRADO = /^v1\./;

/**
 * Las claves de la aplicación de GitHub siguen guardadas en claro. Esta versión ya las sabe leer
 * cifradas; la siguiente las pasa a `NOMBRE_SECRETO`, que las cifra al arrancar. En dos pasos, porque
 * si hubiera que volver a una versión que solo las lee en claro no se desplegaría ninguna web.
 */
export type AjustePorCifrar = 'githubAppPrivateKey' | 'githubAppClientSecret' | 'githubAppWebhookSecret';

/** El secreto en claro, solo para usarlo. `null` si no hay o no se puede descifrar. */
export function leerSecreto(ajuste: AjusteSecreto | AjustePorCifrar): string | null {
  const guardado = getSetting(ajuste);
  if (!guardado) return null;
  // Uno anterior al cifrado, si el arranque no pudo convertirlo: sigue valiendo.
  return CIFRADO.test(guardado) ? descifrarSecreto(guardado) : guardado;
}

/**
 * Hay un secreto guardado, pero no se puede descifrar (falta el fichero de la
 * clave o es otro). No se usa ni se sustituye: hay que volver a guardarlo.
 */
export function secretoIlegible(ajuste: AjusteSecreto): boolean {
  return !!getSetting(ajuste) && leerSecreto(ajuste) === null;
}

/** Guarda el secreto cifrado; vacío o `null`, lo borra. */
export function guardarSecreto(ajuste: AjusteSecreto, valor: string | null): void {
  setSetting(ajuste, valor ? cifrarSecreto(valor) : null);
}

/**
 * Al arrancar: cifra los que una versión anterior guardó en claro y avisa de
 * los que no se pueden descifrar (falta el fichero de la clave). Se comprueba
 * que lo cifrado se lee antes de sustituir el original. Devuelve los ilegibles.
 */
export function prepararSecretos(): AjusteSecreto[] {
  const ilegibles: AjusteSecreto[] = [];
  for (const ajuste of AJUSTES_SECRETOS) {
    const guardado = getSetting(ajuste);
    if (!guardado) continue;
    if (CIFRADO.test(guardado)) {
      if (descifrarSecreto(guardado) === null) ilegibles.push(ajuste);
      continue;
    }
    try {
      const cifrado = cifrarSecreto(guardado);
      if (descifrarSecreto(cifrado) !== guardado) continue;
      setSetting(ajuste, cifrado);
      auditSystem('setting_encrypted', ajuste, { type: 'system', id: 'settings' });
    } catch {
      /* sin poder escribir la clave se queda como estaba; se reintenta al arrancar */
    }
  }
  return ilegibles;
}
