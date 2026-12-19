/*
 * Cuenta Nubimio en la web del panel: con la sesión de Skyway se abren también
 * el correo (Mailway) y, para la administración, el panel de Nubimio. Aquí solo
 * viven las rutas de los saltos y las comprobaciones que hace el navegador; la
 * lógica está en el servidor (`server/src/cuentanubimio.ts` y
 * `server/src/gestionauth.ts`).
 */

/**
 * Página que pide el acceso de un solo uso y lleva al correo. Mailway enlaza
 * aquí desde su pantalla de acceso («Accede con tu cuenta…»): no la cambies
 * sin cambiarla allí.
 */
export const RUTA_SALTO_CORREO = '/cuenta/mailway';

/**
 * Página que pide el acceso de un solo uso al panel de Nubimio y lleva allí.
 * La web pública enlaza aquí desde `/panel` con `?estado=…`: no la cambies sin
 * cambiarla allí.
 */
export const RUTA_SALTO_PANEL = '/cuenta/panel';

/** Forma del `estado` que genera la web: base64url de 16 a 128 caracteres. */
const ESTADO_PANEL_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** El `estado` de la dirección (`?estado=…`), solo si tiene la forma esperada. */
export function estadoDePanel(search: string): string | null {
  const estado = new URLSearchParams(search).get('estado') ?? '';
  return ESTADO_PANEL_RE.test(estado) ? estado : null;
}

/**
 * Adónde ir tras acceder. Quien llegó para abrir el correo o el panel de
 * Nubimio sigue allí; el resto va al inicio. No es un «volver a» genérico: solo
 * admite esas dos rutas (y, del panel, su `estado` con la forma esperada), así
 * que nadie puede usar el acceso para llevar a otra página.
 */
export function destinoTrasAcceder(state: unknown): string {
  const { seguir, estado } = (state as { seguir?: unknown; estado?: unknown } | null) ?? {};
  if (seguir === RUTA_SALTO_CORREO) return RUTA_SALTO_CORREO;
  if (seguir === RUTA_SALTO_PANEL && typeof estado === 'string' && ESTADO_PANEL_RE.test(estado)) {
    return `${RUTA_SALTO_PANEL}?estado=${estado}`;
  }
  return '/';
}

/**
 * Estado con el que se manda al acceso a quien llegó sin sesión a `pathname`.
 * Del panel de Nubimio se conserva su `estado`: sin él no se puede pedir el acceso.
 */
export function estadoParaAcceder(pathname: string, search = ''): { seguir: string; estado?: string } | undefined {
  if (pathname === RUTA_SALTO_CORREO) return { seguir: RUTA_SALTO_CORREO };
  if (pathname === RUTA_SALTO_PANEL) {
    const estado = estadoDePanel(search);
    return estado ? { seguir: RUTA_SALTO_PANEL, estado } : undefined;
  }
  return undefined;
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

/** La dirección del panel de Nubimio, con la misma regla: solo http(s). */
export function urlDePanel(url: unknown): string | null {
  return urlDeCorreo(url);
}

/**
 * Frase bajo el título de la pantalla de acceso. Quien llega desde el correo o
 * desde el panel de Nubimio tiene que ver que esta es la misma cuenta con la
 * que lo abre.
 */
export function fraseDeAcceso(state: unknown): string {
  const destino = destinoTrasAcceder(state);
  if (destino === RUTA_SALTO_CORREO) return 'Accede para continuar al correo.';
  if (destino.startsWith(`${RUTA_SALTO_PANEL}?`)) return 'Accede para continuar al panel de Nubimio.';
  return 'Una sola cuenta para Skyway y para el correo.';
}
