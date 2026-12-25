/**
 * Tope total de la IA: lo máximo que Skyway gasta al mes con las claves del
 * operador, sumando todas las cuentas.
 *
 * El presupuesto de cada cuenta y el de cada clave limitan a un cliente; ninguno
 * limita la factura del proveedor si hay muchas cuentas o si una queda sin tope.
 * Este mira el COSTE (no la venta) del mes natural, con lo incluido en los
 * servicios, que también se paga. Siempre hay tope: sin elegirlo, el de abajo.
 *
 * Se comprueba antes de cada petición, así que las que ya están en marcha al
 * alcanzarlo terminan y se cuentan: el gasto puede pasarse un poco. Por eso
 * conviene poner además un límite en la cuenta de cada proveedor.
 */
import { CLAVE_DE_CLIENTES, CUENTA_USO_INTERNO } from './aiusage';
import { fireAlert } from './alerts';
import { aiUsageAggregate, aiUsageByKeysAndModel, getSetting, resolveAlertsByDedupe, setSetting } from './db';

const AJUSTE = 'ai.topeTotalCents';
/** Una alerta por mes: la de un mes anterior sin cerrar no puede tapar la de este. */
const claveAviso = (now: number): string => `ia:tope-total:${new Date(now).getFullYear()}-${new Date(now).getMonth() + 1}`;
const HORA_MS = 3_600_000;
export const TOPE_TOTAL_DEFECTO_CENTS = 5_000;

export interface EstadoTopeIa {
  topeCents: number;
  /** Coste del mes natural en curso, redondeado hacia arriba. */
  gastoCents: number;
  alcanzado: boolean;
}

export function topeTotalCents(): number {
  const guardado = getSetting(AJUSTE);
  const n = guardado === null ? NaN : Number(guardado);
  return Number.isInteger(n) && n >= 0 ? n : TOPE_TOTAL_DEFECTO_CENTS;
}

/**
 * El uso interno con su propia clave (`iainterna.ts`) tiene su tope aparte y no
 * cuenta en este; con la clave de los clientes, sí, porque lo paga la misma cuenta.
 */
function gastoCents(now: number): number {
  const d = new Date(now);
  const desde = Math.floor(new Date(d.getFullYear(), d.getMonth(), 1).getTime() / HORA_MS);
  const hasta = Math.floor(now / HORA_MS) + 1;
  const filas = [
    ...aiUsageAggregate(null, desde, hasta).filter((r) => !(r.workspace_id === CUENTA_USO_INTERNO && r.provider === 'anthropic')),
    ...aiUsageByKeysAndModel(CUENTA_USO_INTERNO, [CLAVE_DE_CLIENTES], desde, hasta),
  ];
  return filas.reduce((t, r) => t + r.cost_micros, 0) / 1e6;
}

export function estadoTopeIa(now = Date.now()): EstadoTopeIa {
  const topeCents = topeTotalCents();
  const gasto = gastoCents(now);
  return { topeCents, gastoCents: Math.ceil(gasto), alcanzado: gasto >= topeCents };
}

export function guardarTopeTotal(cents: number): EstadoTopeIa {
  setSetting(AJUSTE, String(cents));
  const estado = estadoTopeIa();
  if (!estado.alcanzado) resolveAlertsByDedupe(claveAviso(Date.now()));
  return estado;
}

/**
 * ¿Hay que rechazar la petición? Al rechazar la primera se avisa a la
 * administración: a partir de ahí la IA de todos los clientes está detenida.
 */
export function topeTotalAlcanzado(): boolean {
  const now = Date.now();
  const { alcanzado, topeCents } = estadoTopeIa(now);
  if (!alcanzado) return false;
  // Un tope a cero es un corte deliberado, no un aviso.
  if (topeCents === 0) return true;
  fireAlert({
    severity: 'critical',
    type: 'ia_tope_total',
    title: 'Tope total de IA alcanzado',
    message: 'El gasto de IA del mes ha llegado al tope total. Las peticiones de todas las cuentas se rechazan.',
    explanation: 'Revisa qué cuenta ha gastado más en Contabilidad → IA. Si el consumo es correcto, amplía el tope total; si no, se reanuda con el mes siguiente.',
    dedupeKey: claveAviso(now),
  });
  return true;
}
