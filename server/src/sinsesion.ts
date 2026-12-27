/**
 * Lo que un agente puede cambiar con el token `sky_` de un administrador y antes
 * exigía la sesión del navegador (Eduardo, 25-12-2026; lista y límites de
 * Ciberseguridad). Solo entra aquí lo que se deshace, no lleva claves y no mueve
 * dinero, y la administración recibe un aviso con el valor anterior y el nuevo.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { fireAlert } from './alerts';
import { currentUser, requireSession } from './auth';
import { subirAvisoRepetido } from './db';

/** Avisos de lo que se ha hecho o preparado con un token: solo los cierra una persona. */
export const AVISOS_DE_TOKEN: ReadonlySet<string> = new Set(['cambio_sin_sesion', 'ia_sin_sesion', 'por_aprobar']);

export const conToken = (req: FastifyRequest): boolean => req.authMethod === 'token';

/** La sesión del navegador o el token de un administrador. La clave de gestión no: `requireSession` la rechaza. */
export async function sesionOToken(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (conToken(req) && currentUser(req)?.role === 'admin') return;
  await requireSession(req, reply);
}

/** Respuesta a la parte de una ruta abierta que sigue siendo de una persona. */
export function exigeSesion(reply: FastifyReply, que: string): FastifyReply {
  return reply.code(403).send({ error: `${que} exige la sesión del navegador, no un token de API.`, code: 'session_required' });
}

/** Con la sesión de una persona no avisa: ya lo sabe. `cambio` dice «antes → ahora»; vacío es que nada ha cambiado. */
export function avisarSinSesion(req: FastifyRequest, que: string, cambio: string): void {
  if (!conToken(req) || !cambio) return;
  const message = `${cambio}. Lo ha hecho ${req.authActor ?? 'un token de API'}.`;
  if (subirAvisoRepetido('cambio_sin_sesion', que, message)) return;
  fireAlert({
    severity: 'info',
    type: 'cambio_sin_sesion',
    title: que,
    message,
    explanation: 'Si no lo reconoces, vuelve a poner el valor anterior y revoca el token.',
    dedupe: false,
  });
}

/** «campo: antes → ahora» de los campos que cambian. */
export function diferencias<T extends object>(antes: T, ahora: T): string {
  const ver = (v: unknown) => (v === null || v === undefined || v === '' ? 'sin valor' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  return (Object.keys(ahora) as (keyof T & string)[])
    .filter((k) => ver(antes[k]) !== ver(ahora[k]))
    .map((k) => `${k}: ${ver(antes[k])} → ${ver(ahora[k])}`)
    .join('; ');
}
