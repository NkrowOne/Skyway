/**
 * Productos del catálogo que el código busca por su nombre. El primero de cada
 * lista es el actual; los demás, los anteriores, valen hasta que se cambian en el
 * catálogo.
 */
export const PRODUCTO_WEB = 'Web de una página';
export const PRODUCTO_WEB_RENOVACION = 'Renovación de la web de una página';
export const PRODUCTO_CORREO_ALTA = 'Solo correo Básico: alta';
export const PRODUCTO_CORREO_BUZON = 'Solo correo Básico: buzón al año';
/** La cuota que da soporte prioritario: sus peticiones y sus avisos salen marcados. */
export const PRODUCTO_SOPORTE_PRIORITARIO = 'Soporte prioritario, cuota';
/** Lo que cuesta al año un .com para quien tiene un .es incluido en su plan. Sin él en el catálogo, no se le ofrece. */
export const PRODUCTO_COM_EN_LUGAR_DE_ES = 'Dominio .com en lugar de .es, año';
export const NOMBRES_WEB: readonly string[] = [PRODUCTO_WEB, 'Pack Arranque'];
export const NOMBRES_RENOVACION: readonly string[] = [PRODUCTO_WEB_RENOVACION, 'Renovación Pack Arranque'];
export const NOMBRES_CORREO_ALTA: readonly string[] = [PRODUCTO_CORREO_ALTA, 'Solo correo: alta'];
export const NOMBRES_CORREO_BUZON: readonly string[] = [PRODUCTO_CORREO_BUZON, 'Solo correo: buzón al año'];
/**
 * Comienzo de la línea que traslada a Nubimio un dominio del cliente. No es un
 * producto del catálogo: el de dominios compra uno nuevo al cobrarse. Por él se
 * sabe que, tras el pago, hay un traslado por hacer.
 */
export const LINEA_TRASLADO = 'Traslado del dominio';
/**
 * Comienzo de las líneas de alta de las webs que prepara el equipo con lo que envía el
 * cliente. La web de una página no está: su alta automática ya le pide los datos.
 */
export const WEBS_CON_DATOS: readonly string[] = ['Web Esencial', 'Web Profesional', 'Web a medida'];
/**
 * ¿Hay el alta de una de esas webs? Su presupuesto sale de serie con el 50 % al aceptar y sin
 * cuota hasta publicar, como dice la web (Legal, 1-1-2027). Quien lo prepara puede cambiarlo.
 */
export const conAltaDeWebConDatos = (lines: readonly { label: string; period: string; unitCents: number }[]): boolean =>
  lines.some((l) => l.period === 'once' && l.unitCents > 0 && WEBS_CON_DATOS.some((n) => l.label.startsWith(n)));
/**
 * Días laborables hasta el primer borrador, los que dice la web de Nubimio (Eduardo, 1-1-2027). La línea de alta lo dice
 * en el presupuesto. En una web a medida, la fecha la escribe quien prepara el presupuesto.
 */
const DIAS_BORRADOR: readonly (readonly [string, number])[] = [['Web de una página', 5], ['Tienda online', 5], ['Web Esencial', 10], ['Web Profesional', 10]];
export const plazoDelBorrador = (l: { label: string; period: string; unitCents: number }): string | undefined => {
  if (l.period !== 'once' || l.unitCents <= 0) return undefined;
  // El catálogo llama a las altas «Web Esencial, alta»; una línea escrita a mano puede llevar «: detalle» detrás.
  const nombre = l.label.split(':')[0].trim().replace(/, alta$/, '');
  const dias = DIAS_BORRADOR.find(([n]) => n === nombre)?.[1];
  return dias ? `El primer borrador estará listo en un plazo de ${dias} días laborables. El plazo comienza al recibir tus textos y fotografías.` : undefined;
};
/** La tienda online: antes de montarla solo hacen falta cuatro datos; los productos los pide después su asistente. */
export const ALTA_TIENDA = 'Tienda online';
export const PRODUCTOS_CORREO_NEGOCIO: readonly string[] = ['Solo correo Negocio: alta', 'Solo correo Negocio: buzón al año'];
