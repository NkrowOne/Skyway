/**
 * Las cláusulas de Legal (25-12-2026) que llevan todas las condiciones de los
 * presupuestos con renovación anual: el cobro automático con la tarjeta guardada,
 * el de la cuota mensual (con su ajuste activado) y los cambios de precio y de condiciones. Van detrás de la de «Renovación», con
 * su mismo número y «bis», «ter» o «quater», para no cambiar la numeración de las demás.
 *
 * Se añaden al leer los ajustes, no al guardarlos: así ningún texto editado en
 * el panel se queda sin ellas. La del cobro solo va con el cobro activado. Un
 * presupuesto ya creado conserva las suyas.
 */
const SOLO_DOMINIOS = 'Si además paga una cuota mensual, solo se cobran así las renovaciones de sus dominios.';
const COBRO = `Cobro automático de las renovaciones. Es voluntario. Si lo autoriza marcando la casilla al pagar, Stripe guarda su tarjeta y Nubimio cobra en ella las renovaciones anuales de los servicios que tenga contratados, al precio vigente más IVA. ${SOLO_DOMINIOS} Al menos 30 días antes de cada cobro le enviaremos un correo con el importe, la fecha, la tarjeta y la forma de darse de baja. Sin ese aviso, o si el importe supera el avisado, no se cobra automáticamente. La tarjeta no se usa para otros trabajos, consumos ni compras. Puede cambiarla o quitarla cuando quiera en su Área de clientes. Quitarla no da de baja el servicio: la renovación se paga entonces con el enlace de pago o por transferencia. Si su banco pide confirmar el cobro o lo rechaza, le enviaremos el enlace de pago y se aplican los plazos de falta de pago de estas condiciones. El cobro de un dominio se hace antes de que caduque.`;

/** Con el cobro de la cuota activado: las cuentas con cuota mensual dan ese otro permiso, que incluye sus renovaciones. */
const COBRO_CON_CUOTA = COBRO.replace(SOLO_DOMINIOS, 'Si además paga una cuota mensual, se aplica la cláusula «Cobro automático de la cuota».');

const CUOTA = `Cobro automático de la cuota. Es voluntario. Si lo autoriza con tarjeta o por domiciliación bancaria, Stripe guarda el medio de pago y Nubimio cobra en él cada mes la cuota de su plan y, si figuran en la factura, el consumo adicional, los trabajos que haya aceptado aparte y las renovaciones anuales de sus dominios y servicios adicionales, al precio vigente más IVA. Cada factura, con el importe y la fecha del cargo, se envía por correo al menos 5 días antes y sirve de aviso previo. Las renovaciones anuales se avisan con 30 días, igual que cualquier subida de precio. Puede quitar el medio de pago cuando quiera; lo pendiente se sigue debiendo. Si un cobro no se realiza o se devuelve, le avisaremos y tendrá 7 días para pagar de otra forma antes de que se apliquen los plazos de impago.`;

/** Texto de la cláusula de cambios, también en las condiciones de las webs a medida (`plantillasdocumentos.ts`). */
export const TEXTO_CAMBIOS = `Podemos cambiar los precios de las cuotas y de las renovaciones, y estas condiciones. Se lo comunicaremos por correo al menos 30 días antes, indicando qué cambia, desde cuándo y cómo darse de baja. Una subida o un cambio que le perjudique solo se aplica a partir de la primera cuota o renovación posterior a esos 30 días: lo ya pagado no cambia. Si no está de acuerdo, puede darse de baja antes de esa fecha, sin coste ni penalización. Si sigue con el servicio, se entiende que lo acepta. Si una ley o un motivo de seguridad obliga a aplicar el cambio antes y usted se da de baja por ello, le devolvemos la parte pagada y no disfrutada. Un cambio del tipo de IVA no es un cambio de precio.`;

const CAMBIOS = `Cambios de precio y de condiciones. ${TEXTO_CAMBIOS}`;

const RENOVACION = /^(\d+)\. Renovación( y baja)?\./;
const ANADIDAS = /^\d+ (bis|ter|quater)\. (Cobro automático de las renovaciones|Cobro automático de la cuota|Cambios de precio y de condiciones)\./;

/** Las condiciones con sus cláusulas de renovación. Repetirlo no las duplica; sin la de «Renovación», no cambia nada. */
export function conClausulasDeRenovacion(texto: string, conCobro: boolean, conCuota = false): string {
  const parrafos = texto.split(/\n{2,}/).filter((p) => !ANADIDAS.test(p.trim()));
  const i = parrafos.findIndex((p) => RENOVACION.test(p.trim()));
  if (i < 0) return texto;
  const n = RENOVACION.exec(parrafos[i].trim())![1];
  const nuevas = conCobro ? [`${n} bis. ${conCuota ? COBRO_CON_CUOTA : COBRO}`, `${n} ter. ${CAMBIOS}`, ...(conCuota ? [`${n} quater. ${CUOTA}`] : [])] : [`${n} bis. ${CAMBIOS}`];
  parrafos.splice(i + 1, 0, ...nuevas);
  return parrafos.join('\n\n');
}
