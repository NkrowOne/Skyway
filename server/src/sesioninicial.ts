/**
 * Sesión incluida en la propia página del panel.
 *
 * Al abrir cualquier pantalla, la web esperaba a `GET /api/auth/me` antes de pedir los datos: un viaje
 * entero al servidor en el que solo se veía el indicador de carga. El servidor ya sabe quién pide la
 * página, así que se lo dice en ella y las consultas de la pantalla salen en cuanto arranca la web.
 *
 * Es la misma respuesta de `/api/auth/me`, para la misma persona: nunca lleva la sesión ni ningún
 * secreto. Va en un bloque de datos (`application/json`), que el navegador no ejecuta, y la página
 * sale con `no-store`. Si no hay sesión o algo falla, la página sale sin él y la web pregunta.
 */
export const ID_SESION_INICIAL = 'sesion-inicial';

/** Pantallas públicas: las abre un cliente o canjean un enlace, y no usan la sesión (`isPublic` en web/src/App.tsx). */
const PUBLICAS = /^\/(?:status\/|acceso\/?$|crear-contrasena\/?$)/;

export function admiteSesionInicial(url: string): boolean {
  return !PUBLICAS.test(url.split('?')[0]!);
}

/** La página con la sesión dentro. `<` va escapado: ningún nombre de cuenta puede cerrar el bloque. */
export function paginaConSesion(html: string, sesion: object): string {
  const corte = html.indexOf('</head>');
  if (corte < 0) return html;
  const datos = JSON.stringify(sesion).replaceAll('<', '\\u003c');
  return `${html.slice(0, corte)}<script type="application/json" id="${ID_SESION_INICIAL}">${datos}</script>${html.slice(corte)}`;
}
