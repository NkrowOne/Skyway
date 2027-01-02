/**
 * Desde dónde actúa una persona cuando llama la web de Nubimio en su nombre: la
 * IP de la petición es la del contenedor de la web, así que manda la suya aparte.
 *
 * Es evidencia (firmas, aceptaciones e historial) y la cuenta del tope de enlaces
 * de acceso por origen: nunca decide un acceso.
 * Una IP que no es una IP se descarta, y el navegador se limpia de caracteres de
 * control y se acota, para que no ensucie la auditoría ni un PDF.
 */
import { isIP } from 'net';
import type { FastifyRequest } from 'fastify';

export interface Evidencia {
  ip: string;
  ua: string;
}

function cabecera(req: FastifyRequest, nombre: string): string {
  const v = req.headers[nombre];
  return typeof v === 'string' ? v : Array.isArray(v) ? (v[0] ?? '') : '';
}

// eslint-disable-next-line no-control-regex
const limpiarUa = (ua: string): string => ua.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);

/** Lo que dice la web en `x-<quien>-client-ip` y `x-<quien>-client-ua`. */
export function evidenciaDeLaWeb(req: FastifyRequest, quien: 'portal' | 'gestion'): Evidencia {
  const ip = cabecera(req, `x-${quien}-client-ip`).trim().slice(0, 64);
  return { ip: isIP(ip) ? ip : '', ua: limpiarUa(cabecera(req, `x-${quien}-client-ua`)) };
}

/**
 * Quien usa el panel. A la web solo se le cree con su clave de gestión ya
 * comprobada (`req.gestion`); en cualquier otro caso cuenta la propia petición,
 * igual que con una web que todavía no envía estas cabeceras.
 */
export function evidenciaDelPanel(req: FastifyRequest): Evidencia {
  const dicha = req.gestion?.user ? evidenciaDeLaWeb(req, 'gestion') : null;
  return dicha?.ip ? dicha : { ip: req.ip, ua: limpiarUa(cabecera(req, 'user-agent')) };
}
