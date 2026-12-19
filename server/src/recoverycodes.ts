/**
 * Códigos de recuperación: la forma de recuperar el acceso sin depender de
 * otra persona ni de un correo, también para un administrador.
 *
 * Por qué así:
 * - Los genera la propia persona con su sesión del navegador y su contraseña
 *   actual: un token `sky_` o una cookie robada sin la contraseña no bastan
 *   para quedarse con una puerta trasera de la cuenta.
 * - 8 códigos de 16 caracteres de un alfabeto sin letras ni cifras que se
 *   confunden (sin I, L, O, U, 0 ni 1): unos 78 bits cada uno, de sobra para
 *   que tantear no sirva (ver más abajo el freno por IP). Se muestran en
 *   grupos de cuatro y se aceptan en minúsculas, con o sin guiones o espacios:
 *   se copian a mano de un papel.
 * - Solo se guarda el hash del código normalizado y se devuelven una sola vez,
 *   al generarlos. Generar otros sustituye todos los anteriores.
 * - Un solo uso, con el consumo atómico en la base de datos, en la misma
 *   transacción que el cambio de contraseña.
 * - Canjear uno cierra las sesiones (epoch), pero NO revoca tokens ni llaves de
 *   acceso, a diferencia de los enlaces de contraseña: aquí no interviene otra
 *   persona, es un secreto que generó la propia titular y que equivale a su
 *   contraseña. Quien quiera revocarlos lo hace después desde «Seguridad».
 * - Sin bloqueo por cuenta, a propósito: con 78 bits tantear no llega a
 *   ninguna parte (el tope por IP, compartido con el inicio de sesión, basta
 *   para el ruido), y un bloqueo por correo dejaría que cualquiera, con cinco
 *   intentos malos cada cuarto de hora, le quitara a otra persona justo la
 *   vía que tiene para volver a entrar. Un código bueno vale siempre.
 * - Quien echa a alguien de una cuenta (otra persona le restablece la
 *   contraseña, o la titular marca «revocar accesos») borra también estos
 *   códigos (`revocarCredencialesDeUsuario`): si no, quien robó la contraseña
 *   y generó los suyos conservaría una puerta trasera.
 */
import crypto from 'crypto';
import { hashApiToken } from './auth';
import {
  consumeRecoveryCode,
  deleteRecoveryCodes,
  getLiveRecoveryCodeByHash,
  getUser,
  recoveryCodesSummary,
  replaceRecoveryCodes,
  transaction,
  updateUserPassword,
} from './db';
import { UserRow } from './types';

export const RECOVERY_CODES_COUNT = 8;
const LONGITUD = 16;
const ALFABETO = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const CODIGO_RE = new RegExp(`^[${ALFABETO}]{${LONGITUD}}$`);

/** Mayúsculas y sin espacios ni guiones: así se guarda y así se compara. */
export function normalizarCodigo(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]+/g, '');
}

function codigoAleatorio(): string {
  let s = '';
  for (let i = 0; i < LONGITUD; i++) s += ALFABETO[crypto.randomInt(ALFABETO.length)];
  return s.match(/.{4}/g)!.join('-');
}

/** Genera una tanda nueva (sustituye a la anterior) y devuelve los códigos en claro: la única vez. */
export function generarCodigosRecuperacion(userId: string): { codes: string[]; createdAt: number } {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODES_COUNT) codes.add(codigoAleatorio());
  const lista = [...codes];
  const createdAt = Date.now();
  replaceRecoveryCodes(userId, lista.map((c) => hashApiToken(normalizarCodigo(c))), createdAt);
  return { codes: lista, createdAt };
}

export function resumenCodigosRecuperacion(userId: string): { total: number; remaining: number; createdAt: number | null } {
  return recoveryCodesSummary(userId);
}

export function eliminarCodigosRecuperacion(userId: string): number {
  return deleteRecoveryCodes(userId);
}

/**
 * Id del código si es uno vigente de este usuario; null en cualquier otro caso
 * (usuario inexistente incluido). La búsqueda se hace igual exista o no el
 * usuario (una consulta por hash), para que el tiempo no delate qué cuentas hay.
 */
export function buscarCodigoVigente(user: UserRow | undefined, code: string): string | null {
  const normalizado = normalizarCodigo(code);
  const row = getLiveRecoveryCodeByHash(hashApiToken(normalizado));
  if (!CODIGO_RE.test(normalizado) || !row || !user || row.user_id !== user.id) return null;
  return row.id;
}

/**
 * Consume el código y pone la contraseña nueva (ya hasheada fuera: el hash es
 * asíncrono y esto, una transacción síncrona). Devuelve el usuario y los
 * códigos que le quedan, o null si otro canje lo consumió entre medias o la
 * cuenta ya no existe.
 */
export function canjearCodigoRecuperacion(userId: string, codeId: string, passwordHash: string): { user: UserRow; remaining: number } | null {
  return transaction(() => {
    const user = getUser(userId);
    if (!user) return null;
    if (!consumeRecoveryCode(codeId, Date.now())) return null;
    updateUserPassword(user.id, passwordHash);
    return { user, remaining: recoveryCodesSummary(user.id).remaining };
  });
}
