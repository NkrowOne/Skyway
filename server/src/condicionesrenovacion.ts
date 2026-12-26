/**
 * Las cláusulas de Legal (25-12-2026) que llevan todas las condiciones de los
 * presupuestos con renovación anual: el cobro automático, que se autoriza al pagar con tarjeta
 * (Eduardo, 25-12-2026) y remite a sus condiciones en la web, y los cambios de precio y de condiciones. Van detrás de la de
 * «Renovación», con su mismo número y «bis» o «ter», para no cambiar la numeración de las demás.
 *
 * Se añaden al leer los ajustes, no al guardarlos: así ningún texto editado en
 * el panel se queda sin ellas. La del cobro solo va con el cobro activado. Un
 * presupuesto ya creado conserva las suyas.
 */
/** El detalle de lo que se autoriza vive en la web (`/condiciones-cobro`, de Legal): la casilla las enlaza y la prueba nombra su versión. */
export const CONDICIONES_COBRO = { titulo: 'condiciones del cobro automático', version: '1.1', donde: 'nubimio.com/condiciones-cobro' } as const;

const COBRO = `Cobro automático. Al pagar con tarjeta, el Cliente autoriza a Nubimio a guardarla y a cargar en ella los siguientes cobros de los servicios contratados, con aviso previo por correo, según las condiciones publicadas en ${CONDICIONES_COBRO.donde}. Puede eliminarla en cualquier momento en el Área de clientes, sin coste. La domiciliación bancaria se autoriza aparte, con la orden SEPA.`;

/**
 * La cláusula con la que quien acepta el presupuesto autoriza el cobro automático al pagar con
 * tarjeta, tal como la aceptó; null si no la lleva. Las anteriores («Es voluntario. Si lo
 * autoriza…») no autorizan nada: con ellas sigue haciendo falta la casilla.
 */
export const clausulaDeCobro = (condiciones: string): string | null =>
  condiciones.split(/\n{2,}/).map((p) => p.trim()).find((p) => /^\d+ bis\. Cobro automático\. Al pagar con tarjeta, el Cliente autoriza a Nubimio a guardarla /.test(p)) ?? null;

/** Texto de la cláusula de cambios, también en las condiciones de las webs a medida (`plantillasdocumentos.ts`). */
export const TEXTO_CAMBIOS = `Podemos cambiar los precios de las cuotas y de las renovaciones, y estas condiciones. Se lo comunicaremos por correo al menos 30 días antes, indicando qué cambia, desde cuándo y cómo darse de baja. Una subida o un cambio que le perjudique solo se aplica a partir de la primera cuota o renovación posterior a esos 30 días: lo ya pagado no cambia. Si no está de acuerdo, puede darse de baja antes de esa fecha, sin coste ni penalización. Si sigue con el servicio, se entiende que lo acepta. Si una ley o un motivo de seguridad obliga a aplicar el cambio antes y usted se da de baja por ello, le devolvemos la parte pagada y no disfrutada. Un cambio del tipo de IVA no es un cambio de precio.`;

const CAMBIOS = `Cambios de precio y de condiciones. ${TEXTO_CAMBIOS}`;

const RENOVACION = /^(\d+)\. Renovación( y baja)?\./;
const ANADIDAS = /^\d+ (bis|ter|quater)\. (Cobro automático(?: de las renovaciones| de la cuota)?|Cambios de precio y de condiciones)\./;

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
