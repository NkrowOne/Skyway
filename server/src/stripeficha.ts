/**
 * Eliminar la ficha de un cliente en Stripe al suprimir sus datos
 * (`supresion.ts`; criterio de Legal, 22-12-2026).
 *
 * Eliminarla no se puede deshacer y cancela sus suscripciones, así que antes se
 * comprueba en Stripe que no queda nada abierto: un cobro en curso, una
 * devolución pendiente, una disputa o saldo sin aplicar. La deuda la mira quien
 * llama, porque vive en las facturas de Skyway.
 *
 * Los cobros ya hechos se quedan en Stripe 6 años como justificante de las
 * facturas (Código de Comercio, art. 30). Aquí nunca se ocultan sus datos
 * (*redaction*): después no se podría devolver un cobro ni responder a una
 * disputa.
 */
import { STRIPE_API, StripeError, cabeceras } from './stripe';

/** `espera`: hay algo abierto en Stripe. `fallo`: no se ha podido comprobar o eliminar. */
export type ResultadoFicha = { estado: 'eliminada' } | { estado: 'espera' | 'fallo'; motivo: string };

export const ID_CLIENTE_STRIPE = /^cus_[A-Za-z0-9]+$/;
const POR_PAGINA = 100;
const MAX_PAGINAS = 20;

const COBRO_EN_CURSO = new Set(['processing', 'requires_capture', 'requires_action']);
const DEVOLUCION_PENDIENTE = new Set(['pending', 'requires_action']);
/** Cualquier otro estado, también uno que Stripe añada, cuenta como disputa abierta. */
const DISPUTA_CERRADA = new Set(['won', 'lost', 'warning_closed', 'prevented']);

interface Respuesta {
  status: number;
  ok: boolean;
  body: any;
}

async function llamar(secret: string, metodo: 'GET' | 'DELETE', ruta: string): Promise<Respuesta> {
  let res: Response;
  try {
    res = await fetch(`${STRIPE_API}${ruta}`, { method: metodo, headers: cabeceras(secret), signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new StripeError('Stripe no responde.');
  }
  return { status: res.status, ok: res.ok, body: await res.json().catch(() => ({})) };
}

function exigirOk(r: Respuesta): any {
  if (!r.ok) throw new StripeError(r.status === 401 ? 'Stripe rechaza la clave secreta.' : `Stripe ha respondido con el error ${r.status}.`);
  return r.body;
}

/** Recorre una lista de Stripe entera: con una página sin mirar no se puede afirmar que no queda nada abierto. */
async function listar(secret: string, ruta: string, filtro: Record<string, string>): Promise<any[]> {
  const todo: any[] = [];
  let despues: string | null = null;
  for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
    const q = new URLSearchParams({ ...filtro, limit: String(POR_PAGINA) });
    if (despues) q.set('starting_after', despues);
    const body = exigirOk(await llamar(secret, 'GET', `${ruta}?${q.toString()}`));
    if (!Array.isArray(body?.data)) throw new StripeError('Stripe ha devuelto una lista que no se puede leer.');
    todo.push(...body.data);
    if (!body.has_more) return todo;
    despues = String(body.data[body.data.length - 1]?.id ?? '');
    if (!despues) break;
  }
  throw new StripeError('El cliente tiene demasiados movimientos en Stripe para comprobarlos automáticamente.');
}

/** Lo que impide eliminar la ficha, o null si no queda nada abierto. */
async function pendienteEnStripe(secret: string, cliente: string, ficha: any): Promise<string | null> {
  const saldos = Object.values((ficha?.cash_balance?.available ?? {}) as Record<string, unknown>);
  if (saldos.some((v) => typeof v === 'number' && v > 0)) return 'Tiene saldo sin aplicar en Stripe.';

  const pagos = await listar(secret, '/payment_intents', { customer: cliente });
  if (pagos.some((p) => COBRO_EN_CURSO.has(p?.status))) return 'Tiene un cobro en curso en Stripe.';

  const cargos = await listar(secret, '/charges', { customer: cliente, 'expand[]': 'data.refunds' });
  if (cargos.some((c) => c?.status === 'pending')) return 'Tiene un cobro en curso en Stripe.';
  for (const c of cargos) {
    if (c?.amount_refunded > 0 || c?.refunds?.data?.length) {
      // La lista que viene dentro del cargo solo trae las primeras devoluciones.
      const devoluciones = c.refunds?.has_more === false ? c.refunds.data : await listar(secret, '/refunds', { charge: String(c.id) });
      if (devoluciones.some((d: any) => DEVOLUCION_PENDIENTE.has(d?.status))) return 'Tiene una devolución pendiente en Stripe.';
    }
    if (c?.disputed) {
      const disputas = await listar(secret, '/disputes', { charge: String(c.id) });
      if (disputas.some((d) => !DISPUTA_CERRADA.has(d?.status))) return 'Tiene una disputa abierta en Stripe.';
    }
  }
  return null;
}

/** Elimina la ficha si no queda nada abierto. Repetirla con una ya eliminada da `eliminada`. Nunca lanza. */
export async function eliminarFichaStripe(secret: string | null, cliente: string): Promise<ResultadoFicha> {
  if (!secret) return { estado: 'fallo', motivo: 'Falta la clave de Stripe (Contabilidad → Ajustes).' };
  if (!ID_CLIENTE_STRIPE.test(cliente)) return { estado: 'fallo', motivo: 'El identificador del cliente en Stripe no es válido.' };
  const ruta = `/customers/${cliente}`;
  try {
    const ficha = await llamar(secret, 'GET', `${ruta}?${new URLSearchParams({ 'expand[]': 'cash_balance' }).toString()}`);
    if (ficha.status === 404 && ficha.body?.error?.code === 'resource_missing') {
      // Con la clave del otro modo Stripe tampoco la encuentra, pero la ficha sigue allí.
      if (/similar object exists in/i.test(String(ficha.body.error.message ?? ''))) {
        return { estado: 'fallo', motivo: 'La ficha es del otro modo de Stripe (pruebas o real). Elimínala en el panel de Stripe.' };
      }
      return { estado: 'eliminada' };
    }
    const datos = exigirOk(ficha);
    if (datos?.deleted === true) return { estado: 'eliminada' };
    if (datos?.id !== cliente) throw new StripeError('Stripe ha devuelto una respuesta que no se puede leer.');
    const motivo = await pendienteEnStripe(secret, cliente, datos);
    if (motivo) return { estado: 'espera', motivo };
    const r = exigirOk(await llamar(secret, 'DELETE', ruta));
    if (r?.deleted !== true) throw new StripeError('Stripe no ha confirmado que la ficha se haya eliminado.');
    return { estado: 'eliminada' };
  } catch (err) {
    return { estado: 'fallo', motivo: err instanceof StripeError ? err.message : 'Error inesperado al eliminar la ficha de Stripe.' };
  }
}
