/**
 * El código al entrar en el panel de Skyway con contraseña (Eduardo y Ciberseguridad, 26-12-2026).
 *
 * Sin él, «He olvidado mi contraseña» abriría con el buzón de un cliente lo mismo que el Área protege
 * con un código. No se pide con una llave de acceso ni con un código de recuperación, que ya son algo
 * que solo tiene esa persona, ni a la administración. En un equipo recordado, cada 30 días.
 */
import crypto from 'crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { hashApiToken, jwtSecret } from './auth';
import { CodigoEnviado, codigoReciente, comprobarCodigoSeguridad, exigeCodigo, movilParaCodigos, pedirCodigoSeguridad } from './codigoseguridad';
import { getUser, getWorkspace, negocioGet, negocioRun } from './db';
import { UserRow } from './types';
import { MINUTOS_CODIGO, SmsError } from './verificacionmovil';

const MINUTO = 60_000;
const DIAS_EQUIPO = 30;
const DIA = 24 * 60 * MINUTO;
/** Al llegar se borra el más antiguo: nadie usa diez equipos y cada uno es una puerta. */
const MAX_EQUIPOS = 10;

// Mismo prefijo que la cookie de sesión: otra web bajo el mismo dominio no puede escribirla.
const cookieEquipo = (segura: boolean): string => (segura ? '__Host-skyway_equipo' : 'skyway_equipo');

const firma = (cuerpo: string): string => crypto.createHmac('sha256', jwtSecret()).update(`acceso-panel:v1:${cuerpo}`).digest('base64url');

/**
 * Prueba de que la contraseña ya se ha comprobado. No es un JWT a propósito: firmado con la misma
 * clave, serviría como sesión.
 */
function crearSolicitud(user: UserRow, ahora: number): string {
  const cuerpo = `${user.id}.${user.session_epoch}.${ahora + 2 * MINUTOS_CODIGO * MINUTO}`;
  return `${cuerpo}.${firma(cuerpo)}`;
}

export function personaDeSolicitud(solicitud: string, ahora = Date.now()): UserRow {
  const corte = solicitud.lastIndexOf('.');
  const cuerpo = solicitud.slice(0, Math.max(0, corte));
  const dada = Buffer.from(solicitud.slice(corte + 1));
  const buena = Buffer.from(firma(cuerpo));
  const [id, epoch, caduca] = cuerpo.split('.');
  const user = dada.length === buena.length && crypto.timingSafeEqual(dada, buena) && Number(caduca) > ahora ? getUser(id) : undefined;
  if (!user || user.session_epoch !== Number(epoch)) throw new SmsError(401, 'acceso_caducado', 'Ha pasado demasiado tiempo. Escribe de nuevo tu contraseña.');
  return user;
}

export interface CodigoDeAcceso extends CodigoEnviado {
  solicitud: string;
}

const cuentaDe = (user: UserRow) => (user.role !== 'admin' && user.workspace_id ? getWorkspace(user.workspace_id) : undefined);

/** Con la contraseña ya comprobada: `null` si puede entrar o el código que tiene que escribir. */
export async function codigoAlEntrar(req: FastifyRequest, user: UserRow, ahora = Date.now()): Promise<CodigoDeAcceso | null> {
  const ws = cuentaDe(user);
  if (!ws || !exigeCodigo() || equipoRecordado(req, user, ahora)) return null;
  // Quien recarga la página y vuelve a escribir la contraseña sigue con el código que ya tiene.
  const enviado = codigoReciente(user, 'panel', ahora) ?? (await pedirCodigoSeguridad(user, ws, 'panel', ahora));
  return { ...enviado, solicitud: crearSolicitud(user, ahora) };
}

export async function reenviarCodigoAlEntrar(solicitud: string, ahora = Date.now()): Promise<CodigoDeAcceso> {
  const user = personaDeSolicitud(solicitud, ahora);
  const ws = cuentaDe(user);
  if (!ws) throw new SmsError(401, 'acceso_caducado', 'Ha pasado demasiado tiempo. Escribe de nuevo tu contraseña.');
  return { ...(await pedirCodigoSeguridad(user, ws, 'panel', ahora)), solicitud: crearSolicitud(user, ahora) };
}

/** Comprueba el código y, si lo pide, recuerda el equipo. Devuelve quién entra. */
export function entrarConCodigo(req: FastifyRequest, reply: FastifyReply, solicitud: string, codigo: string, recordar: boolean, ahora = Date.now()): UserRow {
  const user = personaDeSolicitud(solicitud, ahora);
  const canal = comprobarCodigoSeguridad(user, 'panel', codigo, ahora);
  if (recordar) recordarEquipo(req, reply, user, canal, ahora);
  return user;
}

// ---------------------------------------------------------------------------
// Equipos recordados
// ---------------------------------------------------------------------------

function recordarEquipo(req: FastifyRequest, reply: FastifyReply, user: UserRow, canal: string, ahora: number): void {
  const secreto = crypto.randomBytes(32).toString('base64url');
  negocioRun('INSERT INTO equipos_recordados (hash, user_id, epoch, canal, creado_at) VALUES (?, ?, ?, ?, ?)', hashApiToken(secreto), user.id, user.session_epoch, canal, ahora);
  negocioRun(
    'DELETE FROM equipos_recordados WHERE user_id = ? AND hash NOT IN (SELECT hash FROM equipos_recordados WHERE user_id = ? ORDER BY creado_at DESC LIMIT ?)',
    user.id, user.id, MAX_EQUIPOS,
  );
  const secure = req.protocol === 'https';
  reply.setCookie(cookieEquipo(secure), secreto, { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: DIAS_EQUIPO * 24 * 3600 });
}

/** Cambiar la contraseña (epoch) lo olvida. Y si se recordó con un código del correo, verificar después el móvil también. */
function equipoRecordado(req: FastifyRequest, user: UserRow, ahora: number): boolean {
  const secreto = (req.cookies as Record<string, string | undefined>)?.[cookieEquipo(req.protocol === 'https')];
  if (!secreto) return false;
  const fila = negocioGet<{ canal: string }>(
    'SELECT canal FROM equipos_recordados WHERE hash = ? AND user_id = ? AND epoch = ? AND creado_at > ?',
    hashApiToken(secreto), user.id, user.session_epoch, ahora - DIAS_EQUIPO * DIA,
  );
  return !!fila && (fila.canal === 'sms' || !movilParaCodigos(user.workspace_id ?? '', user.id));
}

export const equiposRecordados = (user: UserRow, ahora = Date.now()): number =>
  negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM equipos_recordados WHERE user_id = ? AND epoch = ? AND creado_at > ?', user.id, user.session_epoch, ahora - DIAS_EQUIPO * DIA)!.n;

export const olvidarEquipos = (userId: string): number => negocioRun('DELETE FROM equipos_recordados WHERE user_id = ?', userId);

export const borrarEquiposViejos = (ahora = Date.now()): void => {
  negocioRun('DELETE FROM equipos_recordados WHERE creado_at < ?', ahora - DIAS_EQUIPO * DIA);
};
