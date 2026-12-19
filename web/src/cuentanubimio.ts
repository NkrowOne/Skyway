/*
 * Cuenta Nubimio en la web del panel: con la sesión de Skyway se abre también
 * el correo (Mailway). Aquí solo viven la ruta del salto y las dos
 * comprobaciones que hace el navegador; la lógica está en el servidor
 * (`server/src/cuentanubimio.ts`).
 */

/**
 * Página que pide el acceso de un solo uso y lleva al correo. Mailway enlaza
 * aquí desde su pantalla de acceso («Accede con tu cuenta…»): no la cambies
 * sin cambiarla allí.
 */
export const RUTA_SALTO_CORREO = '/cuenta/mailway';

/**
 * Adónde ir tras acceder. Quien llegó para abrir el correo sigue allí; el
 * resto va al inicio. No es un «volver a» genérico: solo admite esa ruta, así
 * que nadie puede usar el acceso para llevar a otra página.
 */
export function destinoTrasAcceder(state: unknown): string {
  const seguir = (state as { seguir?: unknown } | null)?.seguir;
  return seguir === RUTA_SALTO_CORREO ? RUTA_SALTO_CORREO : '/';
}

/** Estado con el que se manda al acceso a quien llegó sin sesión a `pathname`. */
export function estadoParaAcceder(pathname: string): { seguir: string } | undefined {
  return pathname === RUTA_SALTO_CORREO ? { seguir: RUTA_SALTO_CORREO } : undefined;
}

/** La dirección del correo, solo si es http(s): el navegador va a ir allí. */
export function urlDeCorreo(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Frase bajo el título de la pantalla de acceso. Quien llega desde el correo
 * tiene que ver que esta es la misma cuenta con la que lo abre.
 */
export function fraseDeAcceso(state: unknown): string {
  return destinoTrasAcceder(state) === RUTA_SALTO_CORREO
    ? 'Accede para continuar al correo.'
    : 'Una sola cuenta para Skyway y para el correo.';
}
