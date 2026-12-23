/**
 * Aviso de los secretos de Ajustes que no se pueden descifrar. Va aparte de
 * `ajustessecretos.ts` para que leer un secreto no cargue las alertas.
 */
import { AjusteSecreto, NOMBRE_SECRETO } from './ajustessecretos';
import { fireAlert } from './alerts';

export function avisarSecretosIlegibles(ilegibles: AjusteSecreto[]): void {
  // El token de Traefik se vuelve a pedir a Mailway: no hay nada que guardar a mano.
  const ajustes = ilegibles.filter((a) => a !== 'mailway.traefikToken');
  if (ajustes.length === 0) return;
  try {
    fireAlert({
      severity: 'critical',
      type: 'secret_unreadable',
      title: 'Hay claves de Ajustes que no se pueden leer',
      message: `No se puede descifrar ${ajustes.map((a) => NOMBRE_SECRETO[a]).join(', ')}. Las funciones que dependen de ellas están detenidas.`,
      explanation:
        'Falta el fichero registrador-secrets.key en la carpeta de datos, o no es el que las cifró. Recupéralo de la copia de seguridad y reinicia Skyway, o vuelve a guardar cada clave.',
      dedupeKey: 'system:secret-unreadable',
    });
  } catch {
    /* sin poder guardar la alerta, queda el registro del arranque */
  }
}
