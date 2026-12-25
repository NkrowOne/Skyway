/**
 * Buzones contratados: cuántos buzones puede tener cada cuenta según lo que paga.
 *
 * El plan de correo de Mailway dice cuántos caben; lo contratado, cuántos se
 * pagan. Sin esto, un cliente con 2 buzones contratados creaba hasta los 5 de su
 * plan desde el Área de clientes sin que nadie se los cobrara.
 *
 * - Cada producto dice cuántos buzones da su unidad (`mailboxes`) y se copia a la
 *   cuota al contratar. El número de la cuenta es la suma de sus cuotas: sube al
 *   registrar el cobro, que es cuando nace la cuota.
 * - Baja en la renovación, nunca antes: una cuota cancelada, o a la que se le baja
 *   la cantidad, cuenta hasta el final del periodo pagado. Una pausada (también
 *   por impago) sigue contando. Si la última anualidad no está pagada, la baja
 *   cuenta desde el día en que vencía.
 * - Una cuenta que nunca ha tenido una cuota con buzones no tiene número (`null`):
 *   manda su plan y aquí no se toca nada suyo.
 * - Mailway aplica el menor de los dos límites. Aquí solo se le dice el número:
 *   nunca se elimina ni se suspende un buzón, y no cambia ningún cobro.
 *
 * Skyway lo lleva a Mailway al cobrar, justo antes de crear un buzón y en una
 * revisión periódica, que corrige lo que no llegó a tiempo.
 */
import { auditSystem } from './audit';
import { aniversario, primeraRenovacion, unidadesCobradas } from './cuotaanual';
import { buzonesPorUnidad, getMailwayLink, getProduct, listWorkspaceProjects, negocioAll, negocioGet, negocioRun } from './db';
import { finDeContrato } from './legal';
import { MailwayClient, MailwayError, MailwayPlan, acceptedClientRefs, ensureClient, getInfo, mailwayConfigured, workspaceExternalRef } from './mailway';
import { MailwayClientConUso, listClientsConUsoWithin, listMailPlansWithin, setClientContratados, setClientPlan } from './mailwayplanes';
import { ProductRow, SubscriptionRow } from './types';
import { sumarMeses } from './util';

// ---------------------------------------------------------------------------
// El número de la cuenta
// ---------------------------------------------------------------------------

type Cuota = Pick<SubscriptionRow, 'id' | 'workspace_id' | 'interval' | 'created_at' | 'started_at'>;
type CuotaConBuzones = Cuota &
  Pick<SubscriptionRow, 'qty' | 'status' | 'cancelled_at' | 'status_changed_at' | 'mailboxes' | 'mailboxes_extra' | 'mailboxes_extra_until'>;

/**
 * El periodo de la cuota que contiene la fecha `cuando`: su número (el primero
 * es el 1) y sus límites. Antes del inicio, el 0: con la primera cuota aplazada,
 * el primer año se paga al contratar y termina el día en que empieza la cuota.
 */
function periodoDe(s: Cuota, cuando: number): { n: number; inicio: number; fin: number } {
  if (s.started_at > cuando) return { n: 0, inicio: s.created_at, fin: s.started_at };
  let inicio = s.started_at;
  for (let n = 1; n < 2400; n++) {
    const fin = s.interval === 'yearly' ? aniversario(s.started_at, n) : sumarMeses(s.started_at, n);
    if (fin > cuando) return { n, inicio, fin };
    inicio = fin;
  }
  return { n: 2400, inicio, fin: cuando };
}

/**
 * Unidades pagadas de ese periodo. De una renovación anual, las de su factura
 * cobrada. Lo demás se da por pagado: el primer año, porque la cuota nace con el
 * cobro; lo anterior a que la cuota esté en Skyway, porque no se cobró aquí, y un
 * mes, porque con el recibo pendiente lo único que se conserva es ese mes.
 */
function unidadesPagadas(s: Cuota, p: { n: number; inicio: number }): number {
  const renovacion = s.interval === 'yearly' && p.n > primeraRenovacion(s) && p.inicio >= s.created_at;
  return renovacion ? unidadesCobradas(s, p.inicio) : Infinity;
}

/** Hasta cuándo está pagada la cuota en la fecha `desde`: el final de su periodo o, si no se ha pagado, el día en que vencía. */
export function finDelPeriodoPagado(s: Cuota, desde: number): number {
  const p = periodoDe(s, desde);
  return unidadesPagadas(s, p) > 0 ? p.fin : p.inicio;
}

/** Buzones que da una cuota ahora mismo. */
function buzonesDeCuota(s: CuotaConBuzones, ahora: number): number {
  if (s.status === 'cancelled') {
    const cancelada = s.cancelled_at ?? s.status_changed_at ?? ahora;
    if (ahora >= finDelPeriodoPagado(s, cancelada)) return 0;
  }
  const suyos = Math.floor(s.mailboxes * s.qty);
  const sinRenovar = buzonesSinRenovar(s, ahora);
  if (sinRenovar === 0) return suyos;
  const pagados = Math.floor(s.mailboxes * unidadesPagadas(s, periodoDe(s, ahora)));
  return suyos + Math.min(sinRenovar, Math.max(0, pagados - suyos));
}

/** Los que tenía de más antes de bajarle la cantidad, hasta el final de ese periodo. */
const buzonesSinRenovar = (s: CuotaConBuzones, ahora: number): number =>
  s.mailboxes_extra_until !== null && ahora < s.mailboxes_extra_until ? s.mailboxes_extra : 0;

/**
 * Buzones contratados de una cuenta, o `null` si nunca ha contratado buzones por
 * unidades. Mientras un alta está abierta nunca es menor que los buzones que va a
 * crear: el límite no puede parar lo que el propio cobro ha puesto en marcha.
 */
export function buzonesContratados(workspaceId: string, ahora = Date.now()): number | null {
  const cuotas = negocioAll<CuotaConBuzones>('SELECT * FROM workspace_subscriptions WHERE workspace_id = ? AND mailboxes > 0', workspaceId);
  if (cuotas.length === 0) return null;
  const pagados = cuotas.reduce((n, s) => n + buzonesDeCuota(s, ahora), 0);
  const enAlta = negocioGet<{ n: number | null }>("SELECT MAX(buzones_max) AS n FROM altas_web WHERE workspace_id = ? AND estado NOT IN ('hecho', 'cancelada')", workspaceId)?.n ?? 0;
  return Math.max(pagados, enAlta);
}

/**
 * Lo que hay que guardar en una cuota al cambiar su cantidad: los buzones que
 * dejan de renovarse siguen contando hasta el final del periodo ya pagado.
 */
export function alCambiarCantidad(s: SubscriptionRow, qty: number, ahora = Date.now()): Pick<SubscriptionRow, 'mailboxes_extra' | 'mailboxes_extra_until'> {
  // Todos los que tenía, también con la renovación sin pagar: cuentan desde que se cobre su factura.
  const extra = Math.max(0, Math.floor(s.mailboxes * s.qty) + buzonesSinRenovar(s, ahora) - Math.floor(s.mailboxes * qty));
  return { mailboxes_extra: extra, mailboxes_extra_until: extra > 0 ? periodoDe(s, ahora).fin : null };
}

// ---------------------------------------------------------------------------
// Mailway
// ---------------------------------------------------------------------------

interface FilaCuenta {
  workspace_id: string;
  contratados: number;
  creados: number | null;
  plan_max: number | null;
  updated_at: number;
}

const filaDe = (workspaceId: string) => negocioGet<FilaCuenta>('SELECT * FROM buzones_cuenta WHERE workspace_id = ?', workspaceId);
const PLAZO_MS = 15_000;

function guardarFila(workspaceId: string, contratados: number | null, creados: number | null, planMax: number | null): void {
  if (contratados === null) {
    negocioRun('DELETE FROM buzones_cuenta WHERE workspace_id = ?', workspaceId);
    return;
  }
  negocioRun(
    `INSERT INTO buzones_cuenta (workspace_id, contratados, creados, plan_max, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(workspace_id) DO UPDATE SET contratados = excluded.contratados, creados = COALESCE(excluded.creados, creados),
       plan_max = COALESCE(excluded.plan_max, plan_max), updated_at = excluded.updated_at`,
    workspaceId,
    contratados,
    creados,
    planMax,
    Date.now(),
  );
}

/** Un Mailway anterior no conoce el dato y lo ignoraría en silencio: no se le envía. */
async function mailwayLoAdmite(): Promise<boolean> {
  return mailwayConfigured() && (await getInfo()).features?.buzonesContratados === true;
}

/** Una tarea a la vez por cada clave, en el orden en que se piden. No se anida con la misma clave. */
const colas = new Map<string, Promise<unknown>>();
function enCola<T>(clave: string, tarea: () => Promise<T>): Promise<T> {
  const turno = (colas.get(clave) ?? Promise.resolve()).then(tarea, tarea);
  const fin = turno.catch(() => undefined).then(() => {
    if (colas.get(clave) === fin) colas.delete(clave);
  });
  colas.set(clave, fin);
  return turno;
}

/**
 * Un alta de buzón a la vez por cuenta: se cuentan los que hay y después se crea, y
 * varias a la vez contarían los mismos y crearían de más.
 */
export const altaDeBuzonEnTurno = <T>(workspaceId: string, alta: () => Promise<T>): Promise<T> => enCola(`alta:${workspaceId}`, alta);

const maximoDelPlan = (planes: MailwayPlan[], planId: string | undefined) => planes.find((p) => p.id === planId)?.maxMailboxes ?? null;

async function ponerEnMailway(workspaceId: string, clientId: string, antes: number | null, n: number | null): Promise<MailwayClientConUso> {
  const cliente = await setClientContratados(clientId, n);
  const texto = (x: number | null) => (x === null ? 'los del plan' : String(x));
  auditSystem('mail_contracted_mailboxes', `${texto(antes)} → ${texto(n)}`, { type: 'workspace', id: workspaceId });
  return cliente;
}

/**
 * Alta de correo de una cuenta. Desde un Mailway que admite el contrato de
 * alta se fija el límite al crear, antes de poder abrir el panel de correo.
 * La referencia externa sigue siendo idempotente: un cliente ya existente
 * NO se modifica mediante ensure; se comprueba y reconcilia por separado.
 * Con la versión anterior que admite PATCH se mantiene ese camino.
 */
export function asegurarClienteCorreo(workspaceId: string, input: { name: string; contactEmail?: string; planId?: string }):
  Promise<{ client: MailwayClient; created: boolean; planChanged: boolean }> {
  return enCola(workspaceId, async () => {
    const n = buzonesContratados(workspaceId);
    const features = n === null ? undefined : (await getInfo()).features;
    if (n !== null && features?.buzonesContratados !== true) {
      // La cuenta paga por unidades. No dar por entregado un correo cuyo límite
      // no se puede aplicar en todos los puntos de acceso.
      throw new MailwayError('http', 'Hay que actualizar Mailway para aplicar los buzones contratados.', 502);
    }
    const planes = n === null ? [] : await listMailPlansWithin(PLAZO_MS);
    if (n !== null && input.planId && (maximoDelPlan(planes, input.planId) ?? -1) < n) {
      throw new MailwayError('http', 'El plan de Mailway no permite todos los buzones contratados.', 502);
    }
    const externalRef = workspaceExternalRef(workspaceId);
    const atomico = n !== null && features?.buzonesContratadosEnAlta === true;
    const r = await ensureClient({ ...input, externalRef, ...(atomico ? { buzonesContratados: n } : {}) });
    if (r.client.externalRef !== externalRef) {
      throw new MailwayError('http', 'Mailway no ha confirmado el cliente de esta cuenta.', 502);
    }
    let client = r.client;
    const planChanged = !!(!r.created && input.planId && client.planId !== input.planId);
    if (planChanged) {
      await setClientPlan(client.id, input.planId!);
      client = { ...client, planId: input.planId };
    }
    if (input.planId && client.planId !== input.planId) {
      throw new MailwayError('http', 'Mailway no ha confirmado el plan contratado.', 502);
    }
    if (n !== null) {
      const planMax = maximoDelPlan(planes, client.planId);
      if (planMax === null || planMax < n) {
        throw new MailwayError('http', 'El plan de Mailway no permite todos los buzones contratados.', 502);
      }
      if (r.created && atomico && client.buzonesContratados !== n) {
        throw new MailwayError('http', 'Mailway no ha confirmado los buzones contratados al crear el cliente.', 502);
      }
      if (client.buzonesContratados !== n) {
        client = await ponerEnMailway(workspaceId, client.id, client.buzonesContratados ?? null, n);
      }
      guardarFila(workspaceId, n, null, planMax);
    }
    return { client, created: r.created, planChanged };
  });
}

/** ¿Ha cambiado el número de la cuenta desde la última vez que se llevó a Mailway? Sin red. */
export function buzonesPorLlevar(workspaceId: string): boolean {
  return buzonesContratados(workspaceId) !== (filaDe(workspaceId)?.contratados ?? null);
}

/**
 * Lleva a Mailway el número de la cuenta, si ha cambiado desde la última vez. Con
 * todo igual no sale a la red. Lanza si Mailway no responde: quien llama decide
 * si puede seguir. Devuelve si ha cambiado algo.
 */
export function llevarBuzonesContratados(workspaceId: string, clientId: string): Promise<boolean> {
  // Un cambio a la vez por cuenta: dos cobros seguidos no pueden dejar en Mailway el número del primero.
  return enCola(workspaceId, async () => {
    const n = buzonesContratados(workspaceId);
    const antes = filaDe(workspaceId)?.contratados ?? null;
    if (n === antes || !(await mailwayLoAdmite())) return false;
    const cliente = await ponerEnMailway(workspaceId, clientId, antes, n);
    guardarFila(workspaceId, n, cliente.usage?.mailboxes ?? null, null);
    // Hasta cuántos se le pueden ofrecer. Si falla, lo completa la revisión.
    const planes = await listMailPlansWithin(PLAZO_MS).catch(() => []);
    if (n !== null) guardarFila(workspaceId, n, null, maximoDelPlan(planes, cliente.planId));
    return true;
  });
}

// ---------------------------------------------------------------------------
// Revisión periódica
// ---------------------------------------------------------------------------

const CADA_MS = 10 * 60_000;
let ultimaMs = 0;
let enCurso = false;

/** Solo para las pruebas: la siguiente llamada revisa sin esperar. */
export function olvidarRevisionContratados(): void {
  ultimaMs = 0;
}

/** El cliente de Mailway de la cuenta dentro del listado: por su referencia o por el vínculo de uno de sus proyectos. */
function clienteDe(workspaceId: string, clientes: MailwayClientConUso[]): MailwayClientConUso | undefined {
  const suyo = clientes.find((c) => c.externalRef === workspaceExternalRef(workspaceId));
  if (suyo) return suyo;
  for (const p of listWorkspaceProjects(workspaceId)) {
    const link = getMailwayLink(p.id);
    const c = link && clientes.find((x) => x.id === link.client_id);
    if (c?.externalRef && acceptedClientRefs(p).includes(c.externalRef)) return c;
  }
  return undefined;
}

/**
 * Compara lo contratado con lo que tiene Mailway y lo corrige: lo que no llegó al
 * cobrar, las cuotas que terminan y un Mailway restaurado de una copia. Una sola
 * lectura de clientes y otra de planes, y ninguna si no hay cuentas con cuotas de
 * buzones. Nunca lanza ni se solapa.
 */
export async function buzonesContratadosTick(nowMs: number): Promise<void> {
  if (enCurso || nowMs - ultimaMs < CADA_MS) return;
  enCurso = true;
  ultimaMs = nowMs;
  try {
    const cuentas = negocioAll<{ id: string }>('SELECT workspace_id AS id FROM workspace_subscriptions WHERE mailboxes > 0 UNION SELECT workspace_id FROM buzones_cuenta');
    if (cuentas.length === 0 || !(await mailwayLoAdmite())) return;
    const [clientes, planes] = await Promise.all([listClientsConUsoWithin(PLAZO_MS), listMailPlansWithin(PLAZO_MS)]);
    for (const { id } of cuentas) {
      try {
        const cliente = clienteDe(id, clientes);
        if (!cliente) {
          guardarFila(id, null, null, null);
          continue;
        }
        await enCola(id, async () => {
          const n = buzonesContratados(id);
          const actual = cliente.buzonesContratados ?? null;
          if (n !== actual) await ponerEnMailway(id, cliente.id, actual, n);
          guardarFila(id, n, cliente.usage?.mailboxes ?? null, maximoDelPlan(planes, cliente.planId));
        });
      } catch {
        // El fallo de una cuenta no afecta a las demás: se vuelve a mirar en la siguiente revisión.
      }
    }
  } catch {
    // Mailway sin respuesta: ya tiene su propia alerta y se repite en la siguiente revisión.
  } finally {
    enCurso = false;
  }
}

// ---------------------------------------------------------------------------
// Buzón adicional y cuentas por revisar
// ---------------------------------------------------------------------------

/**
 * El buzón adicional que le corresponde a la cuenta y cuántos puede pedir, o null.
 * Qué producto es lo dice el catálogo en cada producto que da buzones
 * (`extra_mailbox_product_id`): el precio depende de si la cuenta tiene web. Con
 * varios, el más barato.
 *
 * Solo una cuota anual que se paga al contratar: el buzón se crea cuando está
 * pagado. Y nunca más de los que admite su plan de correo, porque Mailway no
 * dejaría crearlos después de cobrarlos.
 */
export function ofertaBuzonAdicional(workspaceId: string, moneda: string): { product: ProductRow; maxQty: number } | null {
  const planMax = filaDe(workspaceId)?.plan_max ?? null;
  const contratados = buzonesContratados(workspaceId);
  if (planMax === null || contratados === null) return null;
  const product = negocioAll<{ id: string }>(
    `SELECT DISTINCT p.extra_mailbox_product_id AS id FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
      WHERE s.workspace_id = ? AND s.status <> 'cancelled' AND s.mailboxes > 0 AND p.extra_mailbox_product_id IS NOT NULL`,
    workspaceId,
  )
    .map((f) => getProduct(f.id))
    .filter((p): p is ProductRow => !!p && esBuzonAdicional(p) && p.currency.toUpperCase() === moneda.toUpperCase())
    .sort((a, b) => a.price_cents - b.price_cents)[0];
  return product && planMax > contratados ? { product, maxQty: planMax - contratados } : null;
}

/** Un producto que se puede ofrecer como buzón adicional: un buzón por unidad, con cuota anual que se paga al contratar. */
export function esBuzonAdicional(p: ProductRow): boolean {
  return !p.archived && !!p.active && p.billing_model === 'subscription' && p.interval === 'yearly' && !p.first_charge_months && buzonesPorUnidad(p) === 1;
}

export interface CuentaPorRevisar {
  id: string;
  nombre: string;
  contratados: number;
  creados: number;
  planMax: number | null;
}

/**
 * Cuentas con más buzones creados que contratados, o con más contratados de los que admite su plan de correo.
 * Con el contrato terminado no hay nada que acordar con el cliente: sus cuotas están canceladas y su correo, retirado.
 */
export function cuentasConBuzonesPorRevisar(limite: number): CuentaPorRevisar[] {
  return negocioAll<CuentaPorRevisar>(
    `SELECT w.id, w.name AS nombre, b.contratados, COALESCE(b.creados, 0) AS creados, b.plan_max AS planMax
       FROM buzones_cuenta b JOIN workspaces w ON w.id = b.workspace_id
      WHERE b.creados > b.contratados OR b.contratados > b.plan_max
      ORDER BY w.name`,
  )
    .filter((c) => finDeContrato(c.id) === null)
    .slice(0, limite);
}
