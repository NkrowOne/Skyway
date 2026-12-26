/**
 * El código por SMS al restablecer la contraseña del dueño en su tienda (Eduardo, 26-12-2026).
 *
 * La tienda es un WordPress aparte (`tienda/`, en skyway-tools): envía ella el enlace del correo y,
 * con el enlace ya abierto, pregunta aquí si hace falta un código. Skyway lo envía y lo comprueba;
 * a la tienda no llegan el teléfono ni la clave de LabsMobile.
 *
 * - Su clave (`skt_…`) se calcula, no se guarda: solo sirve para ese servicio, en esa cuenta, y solo
 *   abre las dos rutas de `routes/accesotienda.ts`. Con ella, lo peor que puede hacer una tienda
 *   intrusa es enviar códigos a su propio dueño, dentro de los topes de siempre.
 * - La persona sale del `OWNER_EMAIL` del servicio, nunca de la petición. Si ese correo no es de nadie
 *   de la cuenta (lo ha cambiado, o ha recuperado el acceso con otro), el código va a quien verificó
 *   el móvil: el buzón antiguo no puede bastar.
 */
import crypto from 'crypto';
import type { FastifyRequest } from 'fastify';
import { jwtSecret } from './auth';
import { exigeCodigo } from './codigoseguridad';
import { getEnv, getProject, getService, getUser, getWorkspace, listWorkspaceUsers } from './db';
import { skywayPublicUrl } from './sso';
import type { ServiceRow, UserRow, WorkspaceRow } from './types';
import { movilVerificado } from './verificacionmovil';

export const RUTA_ACCESO_TIENDA = '/gw/acceso-tienda';
const FORMATO = /^skt_([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9_-]{43})$/;

/** Las tiendas son lo único que se despliega con WordPress y su dueño. */
const esTienda = (env: Record<string, string>): boolean => 'WORDPRESS_DB_HOST' in env && !!env.OWNER_EMAIL?.trim();

const firma = (servicio: string, ws: string): string => crypto.createHmac('sha256', jwtSecret()).update(`acceso-tienda:v1:${servicio}:${ws}`).digest('base64url');

/** Añade al despliegue de una tienda las dos variables con las que pide el código. No pisa lo que ya defina. */
export function aplicarAccesoTienda(env: Record<string, string>, servicio: string, ws: string | null | undefined): boolean {
  const base = skywayPublicUrl();
  if (!base || !ws || !esTienda(env) || env.SKYWAY_CODIGO_URL !== undefined || env.SKYWAY_CODIGO_KEY !== undefined) return false;
  env.SKYWAY_CODIGO_URL = `${base}${RUTA_ACCESO_TIENDA}`;
  env.SKYWAY_CODIGO_KEY = `skt_${servicio}.${firma(servicio, ws)}`;
  return true;
}

export interface Tienda {
  servicio: ServiceRow;
  ws: WorkspaceRow;
}

/** La tienda que pregunta; `null` si la clave no es de ninguna o el servicio ha cambiado de cuenta. */
export function tiendaDe(req: FastifyRequest): Tienda | null {
  const cabecera = req.headers.authorization;
  const partes = FORMATO.exec(typeof cabecera === 'string' && cabecera.startsWith('Bearer ') ? cabecera.slice(7).trim() : '');
  if (!partes) return null;
  const servicio = getService(partes[1]);
  const cuenta = servicio && getProject(servicio.project_id)?.workspace_id;
  if (!servicio || !cuenta || !crypto.timingSafeEqual(Buffer.from(partes[2]), Buffer.from(firma(servicio.id, cuenta)))) return null;
  const ws = getWorkspace(cuenta);
  return ws ? { servicio, ws } : null;
}

/** A quién se le pide el código; `null` si no hay nadie con quien comprobarlo. */
export function duenoDe({ servicio, ws }: Tienda): UserRow | null {
  if (!exigeCodigo()) return null;
  const correo = getEnv(servicio.id).OWNER_EMAIL?.trim().toLowerCase();
  const suyo = listWorkspaceUsers(ws.id).find((u) => u.email.toLowerCase() === correo);
  const id = suyo?.id ?? movilVerificado(ws.id)?.user_id;
  return (id && getUser(id)) || null;
}
