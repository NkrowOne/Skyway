/**
 * Productos del catálogo que el código busca por su nombre. El primero de cada
 * lista es el actual; los demás, los anteriores, valen hasta que se cambian en el
 * catálogo.
 */
export const PRODUCTO_WEB = 'Web de una página';
export const PRODUCTO_WEB_RENOVACION = 'Renovación de la web de una página';
export const PRODUCTO_CORREO_ALTA = 'Solo correo Básico: alta';
export const PRODUCTO_CORREO_BUZON = 'Solo correo Básico: buzón al año';
export const NOMBRES_WEB: readonly string[] = [PRODUCTO_WEB, 'Pack Arranque'];
export const NOMBRES_RENOVACION: readonly string[] = [PRODUCTO_WEB_RENOVACION, 'Renovación Pack Arranque'];
export const NOMBRES_CORREO_ALTA: readonly string[] = [PRODUCTO_CORREO_ALTA, 'Solo correo: alta'];
export const NOMBRES_CORREO_BUZON: readonly string[] = [PRODUCTO_CORREO_BUZON, 'Solo correo: buzón al año'];
export const PRODUCTOS_CORREO_NEGOCIO: readonly string[] = ['Solo correo Negocio: alta', 'Solo correo Negocio: buzón al año'];
