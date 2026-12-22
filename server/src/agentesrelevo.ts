/**
 * El relevo del token de administrador (`sky_`) por la clave de los agentes.
 *
 * - Cada ruta que use un token de administrador queda apuntada con su última
 *   vez: es la lista de lo que falta por pasar a la clave. Se ve en Ajustes →
 *   Clave de los agentes. No va a la actividad, que se llenaría.
 * - Al crear la clave se elige el token que sustituye, y desde ese momento le
 *   queda una semana: la convivencia termina aunque nadie vuelva a revocarlo.
 *
 * Se guarda el patrón de la ruta, sin identificadores ni consulta.
 */
import type { FastifyRequest } from 'fastify';
import { listApiTokens, negocioAll, negocioRun } from './db';
import type { ApiTokenRow } from './types';

const HORA_MS = 3_600_000;
const DIA_MS = 24 * HORA_MS;
/** Ciberseguridad: una semana de convivencia como mucho. */
export const CONVIVENCIA_DIAS = 7;

/** Última anotación de cada token y ruta: una escritura por hora, no por petición. */
const anotadas = new Map<string, number>();

export function anotarTokenAdministrador(req: FastifyRequest): void {
  if (req.authMethod !== 'token' || req.authUser?.role !== 'admin') return;
  // El actor es «correo · token:nombre»; del correo no hay nada que guardar.
  const token = req.authActor?.split(' · token:')[1] ?? '';
  const ruta = `${req.method} ${req.routeOptions?.url ?? 'desconocida'}`;
  const ahora = Date.now();
  const clave = `${token} ${ruta}`;
  if (ahora - (anotadas.get(clave) ?? 0) < HORA_MS) return;
  anotadas.set(clave, ahora);
  negocioRun(
    'INSERT INTO tokens_administrador_uso (token, ruta, ultima) VALUES (?, ?, ?) ON CONFLICT (token, ruta) DO UPDATE SET ultima = excluded.ultima',
    token,
    ruta,
    ahora,
  );
}

/** Lo que ha usado un token de administrador en la última semana, de lo más reciente a lo más antiguo. */
export function usoDeTokensAdministrador(ahora = Date.now()): { token: string; ruta: string; ultima: number }[] {
  return negocioAll('SELECT token, ruta, ultima FROM tokens_administrador_uso WHERE ultima > ? ORDER BY ultima DESC LIMIT 200', ahora - CONVIVENCIA_DIAS * DIA_MS);
}

/** Tokens del administrador que siguen valiendo: los que puede sustituir la clave. */
export function tokensVigentes(userId: string, ahora = Date.now()): ApiTokenRow[] {
  return listApiTokens(userId).filter((t) => !t.expires_at || t.expires_at > ahora);
}

/** Deja al token una semana de vida. Nunca alarga la que tenga. Devuelve cuándo caduca. */
export function caducarTokenAnterior(token: ApiTokenRow, ahora = Date.now()): number {
  const caduca = Math.min(token.expires_at ?? Infinity, ahora + CONVIVENCIA_DIAS * DIA_MS);
  negocioRun('UPDATE api_tokens SET expires_at = ? WHERE id = ?', caduca, token.id);
  return caduca;
}
