import { Me } from './types';

/**
 * Sesión que el servidor incluye en la página (server/src/sesioninicial.ts): con ella, la primera
 * pantalla pide sus datos sin esperar a `/auth/me`. En desarrollo, sin sesión o si no se entiende,
 * null: la consulta de siempre hace su trabajo.
 */
export function leerSesionInicial(): Me | null {
  const nodo = document.getElementById('sesion-inicial');
  if (!nodo) return null;
  nodo.remove();
  try {
    const sesion = JSON.parse(nodo.textContent ?? '') as Me | null;
    return sesion?.user?.id ? sesion : null;
  } catch {
    return null;
  }
}
