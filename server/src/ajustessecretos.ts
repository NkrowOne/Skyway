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

export const AJUSTES_SECRETOS = ['githubToken', 'alertTelegramToken'] as const;
export type AjusteSecreto = (typeof AJUSTES_SECRETOS)[number];

const CIFRADO = /^v1\./;

/** El secreto en claro, solo para usarlo. `null` si no hay o no se puede descifrar. */
export function leerSecreto(ajuste: AjusteSecreto): string | null {
  const guardado = getSetting(ajuste);
  if (!guardado) return null;
  // Uno anterior al cifrado, si el arranque no pudo convertirlo: sigue valiendo.
  return CIFRADO.test(guardado) ? descifrarSecreto(guardado) : guardado;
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
