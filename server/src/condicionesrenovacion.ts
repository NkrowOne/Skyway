/**
 * Las dos cláusulas de Legal (25-12-2026) que llevan todas las condiciones de los
 * presupuestos con renovación anual: el cobro automático con la tarjeta guardada
 * y los cambios de precio y de condiciones. Van detrás de la de «Renovación», con
 * su mismo número y «bis» o «ter», para no cambiar la numeración de las demás.
 *
 * Se añaden al leer los ajustes, no al guardarlos: así ningún texto editado en
 * el panel se queda sin ellas. La del cobro solo va con el cobro activado. Un
 * presupuesto ya creado conserva las suyas.
 */
const COBRO = `Cobro automático de las renovaciones. Es voluntario. Si lo autoriza marcando la casilla al pagar, Stripe guarda su tarjeta y Nubimio cobra en ella las renovaciones anuales de los servicios que tenga contratados, al precio vigente más IVA. Si además paga una cuota mensual, solo se cobran así las renovaciones de sus dominios. Al menos 30 días antes de cada cobro le enviaremos un correo con el importe, la fecha, la tarjeta y la forma de darse de baja. Sin ese aviso, o si el importe supera el avisado, no se cobra automáticamente. La tarjeta no se usa para otros trabajos, consumos ni compras. Puede cambiarla o quitarla cuando quiera en su Área de clientes. Quitarla no da de baja el servicio: la renovación se paga entonces con el enlace de pago o por transferencia. Si su banco pide confirmar el cobro o lo rechaza, le enviaremos el enlace de pago y se aplican los plazos de falta de pago de estas condiciones. El cobro de un dominio se hace antes de que caduque.`;

/** Texto de la cláusula de cambios, también en las condiciones de las webs a medida (`plantillasdocumentos.ts`). */
export const TEXTO_CAMBIOS = `Podemos cambiar los precios de las cuotas y de las renovaciones, y estas condiciones. Se lo comunicaremos por correo al menos 30 días antes, indicando qué cambia, desde cuándo y cómo darse de baja. Una subida o un cambio que le perjudique solo se aplica a partir de la primera cuota o renovación posterior a esos 30 días: lo ya pagado no cambia. Si no está de acuerdo, puede darse de baja antes de esa fecha, sin coste ni penalización. Si sigue con el servicio, se entiende que lo acepta. Si una ley o un motivo de seguridad obliga a aplicar el cambio antes y usted se da de baja por ello, le devolvemos la parte pagada y no disfrutada. Un cambio del tipo de IVA no es un cambio de precio.`;

const CAMBIOS = `Cambios de precio y de condiciones. ${TEXTO_CAMBIOS}`;

const RENOVACION = /^(\d+)\. Renovación( y baja)?\./;
const ANADIDAS = /^\d+ (bis|ter)\. (Cobro automático de las renovaciones|Cambios de precio y de condiciones)\./;

/** Las condiciones con sus cláusulas de renovación. Repetirlo no las duplica; sin la de «Renovación», no cambia nada. */
export function conClausulasDeRenovacion(texto: string, conCobro: boolean): string {
  const parrafos = texto.split(/\n{2,}/).filter((p) => !ANADIDAS.test(p.trim()));
  const i = parrafos.findIndex((p) => RENOVACION.test(p.trim()));
  if (i < 0) return texto;
  const n = RENOVACION.exec(parrafos[i].trim())![1];
  const nuevas = conCobro ? [`${n} bis. ${COBRO}`, `${n} ter. ${CAMBIOS}`] : [`${n} bis. ${CAMBIOS}`];
  parrafos.splice(i + 1, 0, ...nuevas);
  return parrafos.join('\n\n');
}
