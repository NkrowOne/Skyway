/**
 * Forma de pago que el cliente guarda para que se le cobre automáticamente: una
 * tarjeta, para las renovaciones anuales y, si paga una cuota al mes, para cada
 * factura; o una cuenta bancaria (domiciliación), solo con cuota mensual. Aquí están
 * su permiso, cuál es y cómo se quita. El número lo tiene Stripe: solo se guardan la
 * marca o el banco, las cuatro últimas cifras y la caducidad.
 *
 * La tarjeta nace `pendiente` con la sesión de Checkout en la que el cliente
 * marcó la casilla. Al completarse pasa a `por_leer` (el dinero ya está
 * conciliado: leerla puede esperar) y, leída, a `activa`. Lo que un reinicio deje
 * a medias lo retoma `tarjetasTick`.
 *
 * Sin dependencias de la facturación, que lo usa al conciliar un cobro.
 */
import { auditSystem } from './audit';
import { getBillingAutomation } from './billingsettings';
import { getStripeKeyMode, getStripeSecretKey, stripeDisponible } from './company';
import { CONDICIONES_COBRO } from './condicionesrenovacion';
import { getWorkspace, negocioAll, negocioGet, negocioRun, transaction, trasGuardar } from './db';
import { finDeContrato } from './legal';
import { quitarTarjetaDeStripe, tarjetaDeSesion } from './stripe';
import { id as newId, safeParse } from './util';

const HORA = 3_600_000;
/** Una sesión de Checkout caduca a las 24 horas: después, lo que siga pendiente se pregunta. */
const PREGUNTAR_TRAS_MS = 25 * HORA;
const DESCARTAR_TRAS_MS = 72 * HORA;

/** Cambian con el texto de su casilla o con la versión de las condiciones. */
export const PERMISO_VERSION = '4';
export const CUOTA_VERSION = 'C2';
/** Lo que se enseña antes de eliminar una forma de pago que cobra la cuota. */
export const TEXTO_QUITAR_CUOTA: Record<TipoPago, string> = {
  card: 'Si eliminas la tarjeta, tus facturas no se cobrarán automáticamente. Recibirás un enlace de pago con cada una.',
  sepa_debit: 'Si anulas la domiciliación, tus facturas no se cobrarán automáticamente. Recibirás un enlace de pago con cada una.',
};
export const TEXTO_QUITAR = 'Si eliminas la tarjeta, la renovación no se cobrará automáticamente. Recibirás un enlace de pago.';

/** Como lo llama Stripe: tarjeta o adeudo SEPA. */
export type TipoPago = 'card' | 'sepa_debit';

export interface TarjetaRow {
  id: string;
  tipo: TipoPago;
  workspace_id: string;
  session_id: string;
  invoice_id: string | null;
  customer_id: string;
  payment_method_id: string | null;
  marca: string | null;
  ultimos4: string | null;
  caduca_mes: number | null;
  caduca_anio: number | null;
  modo: string;
  estado: 'pendiente' | 'por_leer' | 'activa' | 'retirada' | 'descartada';
  permiso_version: string;
  permiso_texto: string;
  permiso_at: number;
  /** Autorizó solo la renovación de sus dominios. */
  solo_dominios: number;
  /** Autorizó también la factura de cada mes. */
  cuota: number;
  /** Lo que costaba cada cuota mensual al dar el permiso (JSON). */
  cuota_precios: string | null;
  /** Código del banco y referencia de la orden, si es una domiciliación. */
  banco: string | null;
  mandato: string | null;
  activa_at: number | null;
  retirada_at: number | null;
  retirada_por: string | null;
}

/** Quién da el permiso, para la constancia. */
export interface QuienPermite {
  via: 'client_link' | 'client_portal';
  ip: string;
  ua: string;
  userId: string | null;
}

export interface Permiso {
  version: string;
  title: string;
  text: string;
  /** Lo que se renueva cada año al precio de hoy, sin IVA. */
  yearlyBaseCents: number;
  soloDominios: boolean;
  /** Con qué se paga. */
  kind: TipoPago;
  /** Si autoriza también la factura de cada mes: la cuota de hoy, sin IVA, y lo que cuesta cada parte. */
  cuota: { monthlyBaseCents: number; precios: Record<string, number> } | null;
  /** La cláusula del presupuesto con la que ya lo ha autorizado: al pagar no hay casilla ni aviso (Eduardo, 25-12-2026). */
  aceptado?: string;
}

const NOMBRES_MARCA: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  amex: 'American Express',
  american_express: 'American Express',
  cartes_bancaires: 'Cartes Bancaires',
  discover: 'Discover',
  diners: 'Diners Club',
  jcb: 'JCB',
  unionpay: 'UnionPay',
};

/** «Visa»; vacío si Stripe no da una marca conocida. */
export const marcaLegible = (t: Pick<TarjetaRow, 'marca'>): string => NOMBRES_MARCA[t.marca ?? ''] ?? '';

export const esDomiciliacion = (t: Pick<TarjetaRow, 'tipo'>): boolean => t.tipo === 'sepa_debit';

/** «tu tarjeta Visa acabada en 4242» o «tu cuenta bancaria acabada en 1234». */
export function nombreTarjeta(t: Pick<TarjetaRow, 'marca' | 'ultimos4' | 'tipo'>): string {
  if (esDomiciliacion(t)) return `tu cuenta bancaria acabada en ${t.ultimos4}`;
  const marca = marcaLegible(t);
  return `tu tarjeta ${marca ? `${marca} ` : ''}acabada en ${t.ultimos4}`;
}

/** La tarjeta con la que se puede cobrar a esa cuenta: activa y del modo de la clave de Stripe. */
export function tarjetaActiva(workspaceId: string): TarjetaRow | null {
  return negocioGet<TarjetaRow>("SELECT * FROM tarjetas_guardadas WHERE workspace_id = ? AND estado = 'activa' AND modo = ?", workspaceId, getStripeKeyMode() ?? '') ?? null;
}

/** ¿Ha guardado una que todavía no se ha leído? */
export const tarjetaPorLeer = (workspaceId: string): boolean => !!negocioGet("SELECT 1 FROM tarjetas_guardadas WHERE workspace_id = ? AND estado = 'por_leer' AND retirada_at IS NULL", workspaceId);

export const getTarjeta = (id: string): TarjetaRow | null => negocioGet<TarjetaRow>('SELECT * FROM tarjetas_guardadas WHERE id = ?', id) ?? null;

export const tarjetaDeSesionPedida = (sessionId: string): TarjetaRow | null =>
  negocioGet<TarjetaRow>('SELECT * FROM tarjetas_guardadas WHERE session_id = ?', sessionId) ?? null;

/**
 * El enlace de pago abierto de una factura, para enseñarlo o enviarlo; null si esa sesión guarda la tarjeta. El
 * permiso es de quien lo dio: si lo abriera otra persona, se guardaría la suya. Al pedirlo de nuevo, se crea otro.
 */
export const enlaceSinGuardar = (inv: { stripe_url: string | null; stripe_session_id: string | null }): string | null =>
  inv.stripe_url && !(inv.stripe_session_id && tarjetaDeSesionPedida(inv.stripe_session_id)) ? inv.stripe_url : null;

/** ¿Se puede ofrecer guardar una tarjeta a esa cuenta? */
export const guardarDisponible = (workspaceId: string | null): boolean => getBillingAutomation().cardRenewal && stripeDisponible(workspaceId);

/** ¿Se cobró esa factura por domiciliación? Lo dicen su PDF, sus correos y los avisos. */
export const pagadaPorDomiciliacion = (invoiceId: string): boolean =>
  !!negocioGet("SELECT 1 FROM cobros_tarjeta c JOIN tarjetas_guardadas t ON t.id = c.tarjeta_id WHERE c.invoice_id = ? AND c.estado = 'cobrado' AND t.tipo = 'sepa_debit'", invoiceId);

/** ¿Está activado cobrar la factura de cada mes? */
export const cuotaDisponible = (workspaceId: string | null): boolean => getBillingAutomation().monthlyAutopay && guardarDisponible(workspaceId);

/** ¿Está activado cobrar con esa forma de pago? */
export function cobroActivado(t: Pick<TarjetaRow, 'tipo'>): boolean {
  const a = getBillingAutomation();
  return a.cardRenewal && (!esDomiciliacion(t) || (a.monthlyAutopay && a.directDebit));
}

/** Lo que costaba cada cuota mensual cuando dio el permiso. */
export const preciosAutorizados = (t: Pick<TarjetaRow, 'cuota_precios'>): Record<string, number> => safeParse<Record<string, number>>(t.cuota_precios, {}) ?? {};

/** «39 €» o «39,50 €». */
function euros(cents: number): string {
  return `${(cents / 100).toLocaleString('es-ES', { minimumFractionDigits: cents % 100 === 0 ? 0 : 2, maximumFractionDigits: 2, useGrouping: true })}\u00a0€`;
}

/**
 * Lo que dice la casilla: una frase que acaba nombrando las condiciones, que la web enlaza (Eduardo y Legal, 25-12-2026).
 * `soloDominios`: la cuenta paga también una cuota mensual, y entonces solo se cobran así sus
 * dominios (`cuotascobrables.ts`). Un cambio de texto cambia `PERMISO_VERSION`.
 */
export function textoPermiso(yearlyBaseCents: number, soloDominios: boolean): string {
  return `Autorizo el cobro anual de mis ${soloDominios ? 'dominios' : 'servicios'} en esta tarjeta (${euros(yearlyBaseCents)} + IVA) según las ${CONDICIONES_COBRO.titulo}.`;
}

/**
 * La casilla que se ofrece, o null si no hay nada que renovar cada año o no se
 * puede cobrar así. La versión lleva el importe y si es solo de los dominios: quien la marca acepta el texto
 * que ha visto, y si el precio cambia mientras tanto se le enseña otra vez.
 */
export function permisoTarjeta(workspaceId: string | null, yearlyBaseCents: number, currency: string, soloDominios: boolean): Permiso | null {
  if (yearlyBaseCents <= 0 || currency.toUpperCase() !== 'EUR' || !guardarDisponible(workspaceId)) return null;
  return { version: `${PERMISO_VERSION}.${Number(soloDominios)}.${yearlyBaseCents}`, title: textoPermiso(yearlyBaseCents, soloDominios), text: CONDICIONES_COBRO.titulo, yearlyBaseCents, soloDominios, kind: 'card', cuota: null };
}

/** La casilla para la factura de cada mes. Un cambio de texto cambia `CUOTA_VERSION`. */
export function textoPermisoCuota(kind: TipoPago, monthlyBaseCents: number): string {
  const medio = kind === 'card' ? 'en esta tarjeta' : 'por domiciliación bancaria';
  return `Autorizo el cobro mensual de mis facturas ${medio} (cuota actual: ${euros(monthlyBaseCents)} + IVA) según las ${CONDICIONES_COBRO.titulo}.`;
}

/** Las casillas de una cuenta con cuota mensual, una por forma de pago; ninguna si no está activado. */
export function permisosCuota(workspaceId: string | null, cuota: Permiso['cuota'], currency: string): Permiso[] {
  if (!cuota || cuota.monthlyBaseCents <= 0 || currency.toUpperCase() !== 'EUR' || !cuotaDisponible(workspaceId)) return [];
  const tipos: TipoPago[] = getBillingAutomation().directDebit ? ['card', 'sepa_debit'] : ['card'];
  return tipos.map((kind) => ({
    version: `${CUOTA_VERSION}.${kind}.${cuota.monthlyBaseCents}`,
    title: textoPermisoCuota(kind, cuota.monthlyBaseCents),
    text: CONDICIONES_COBRO.titulo,
    yearlyBaseCents: 0,
    soloDominios: false,
    kind,
    cuota,
  }));
}

const ACEPTADO = 'P1.';

/** El mismo permiso, dado al aceptar el presupuesto que lleva esa cláusula. */
export const permisoAceptado = (p: Permiso, presupuesto: string, clausula: string): Permiso => ({
  ...p,
  version: `${ACEPTADO}${p.version}`,
  aceptado: `Presupuesto ${presupuesto}, ${clausula}`,
});

/** ¿Se ha guardado al pagar esa factura, sin casilla? El correo del pago lo dice (Legal). */
export const guardadaAlPagar = (invoiceId: string): boolean =>
  !!negocioGet("SELECT 1 FROM tarjetas_guardadas WHERE invoice_id = ? AND estado IN ('por_leer', 'activa') AND retirada_at IS NULL AND substr(permiso_version, 1, 3) = ?", invoiceId, ACEPTADO);

/** ¿Ha quitado el cliente una tarjeta después de esa fecha? */
export const quitadaDesde = (workspaceId: string, desde: number): boolean =>
  !!negocioGet("SELECT 1 FROM tarjetas_guardadas WHERE workspace_id = ? AND retirada_por = 'cliente' AND retirada_at >= ?", workspaceId, desde);

/** La casilla tal como la enseña la web; con `accepted` no la enseña, solo devuelve la versión: ya se aceptó con el presupuesto. */
export const casilla = (p: Permiso | null) =>
  p && { version: p.version, title: p.title, text: p.text, kind: p.kind, yearlyBaseCents: p.yearlyBaseCents, monthlyBaseCents: p.cuota?.monthlyBaseCents ?? 0, accepted: !!p.aceptado };

/** Lo que se guarda como prueba: la frase de la casilla (o la cláusula aceptada con el presupuesto) y las condiciones que enlaza, con su versión. */
export const textoDelPermiso = (p: Permiso): string => `${p.aceptado ?? p.title} Versión ${CONDICIONES_COBRO.version} de ${CONDICIONES_COBRO.donde}.`;

/** Apunta el permiso con la sesión en la que se ha dado. Todavía no hay tarjeta. */
export function apuntarPermiso(p: { workspaceId: string; sessionId: string; invoiceId: string | null; customerId: string; permiso: Permiso; quien: QuienPermite }): void {
  negocioRun(
    `INSERT INTO tarjetas_guardadas (id, workspace_id, session_id, invoice_id, customer_id, modo, estado, permiso_version, permiso_texto, solo_dominios, permiso_at, permiso_via, permiso_ip, permiso_ua, permiso_user_id, tipo, cuota, cuota_precios)
     VALUES (?, ?, ?, ?, ?, ?, 'pendiente', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newId('tar'),
    p.workspaceId,
    p.sessionId,
    p.invoiceId,
    p.customerId,
    getStripeKeyMode() ?? '',
    p.permiso.version,
    textoDelPermiso(p.permiso),
    Number(p.permiso.soloDominios),
    Date.now(),
    p.quien.via,
    p.quien.ip.slice(0, 100),
    p.quien.ua.slice(0, 300),
    p.quien.userId,
    p.permiso.kind,
    Number(!!p.permiso.cuota),
    p.permiso.cuota ? JSON.stringify(p.permiso.cuota.precios) : null,
  );
}

/**
 * El precio de las cuotas de un presupuesto, en el permiso que se dio al pagarlo. Al pagar
 * se autorizan con su importe, pero nacen después, con el cobro: hasta entonces no tienen
 * identificador con el que apuntarlas, y sin él su primera factura no se cobraría.
 */
export function anotarPreciosAutorizados(invoiceId: string, precios: Record<string, number>): void {
  for (const t of negocioAll<TarjetaRow>("SELECT * FROM tarjetas_guardadas WHERE invoice_id = ? AND cuota = 1 AND estado <> 'retirada'", invoiceId)) {
    negocioRun('UPDATE tarjetas_guardadas SET cuota_precios = ? WHERE id = ?', JSON.stringify({ ...preciosAutorizados(t), ...precios }), t.id);
  }
}

/** Stripe da por completada la sesión: si el cliente marcó la casilla, su tarjeta se lee en segundo plano. */
export function sesionCompletada(sessionId: string): void {
  if (negocioRun("UPDATE tarjetas_guardadas SET estado = 'por_leer' WHERE session_id = ? AND estado IN ('pendiente', 'por_leer')", sessionId) !== 1) return;
  trasGuardar(() => {
    const t = tarjetaDeSesionPedida(sessionId);
    if (t) void leerTarjeta(t).catch(() => undefined);
  });
}

const leyendo = new Set<string>();

async function leerTarjeta(t: TarjetaRow, ahora = Date.now()): Promise<void> {
  const secret = getStripeSecretKey();
  if (!secret || t.modo !== getStripeKeyMode() || leyendo.has(t.id)) return;
  leyendo.add(t.id);
  try {
    const r = await tarjetaDeSesion(secret, t.session_id);
    if (r === 'pendiente' && ahora - t.permiso_at < DESCARTAR_TRAS_MS) return;
    if (typeof r === 'string') {
      negocioRun("UPDATE tarjetas_guardadas SET estado = 'descartada' WHERE id = ? AND estado IN ('pendiente', 'por_leer')", t.id);
      return;
    }
    transaction(() => {
      const actual = getTarjeta(t.id);
      if (!actual || (actual.estado !== 'pendiente' && actual.estado !== 'por_leer')) return;
      const anterior = negocioGet<TarjetaRow>("SELECT * FROM tarjetas_guardadas WHERE workspace_id = ? AND estado = 'activa'", t.workspace_id);
      // Dos sesiones completadas a la vez: manda el último permiso, no la última lectura.
      const vieja = !!anterior && anterior.permiso_at > t.permiso_at;
      // Quitó la tarjeta con esta sesión a medias: solo se lee para eliminarla en Stripe.
      const anulada = actual.retirada_at !== null;
      if (anterior && !vieja && !anulada) retirar(anterior, 'sustituida', anterior.payment_method_id !== r.paymentMethodId);
      const terminada = cuentaSinRenovacion(t.workspace_id);
      const vale = !vieja && !anulada && !terminada;
      negocioRun(
        `UPDATE tarjetas_guardadas SET payment_method_id = ?, marca = ?, ultimos4 = ?, caduca_mes = ?, caduca_anio = ?, banco = ?, mandato = ?, estado = ?, activa_at = ?, quitar_en_stripe = ? WHERE id = ?`,
        r.paymentMethodId,
        r.marca,
        r.ultimos4,
        r.caducaMes,
        r.caducaAnio,
        r.banco,
        r.mandato,
        vale ? 'activa' : 'descartada',
        vale ? Date.now() : null,
        Number(terminada || ((vieja || anulada) && anterior?.payment_method_id !== r.paymentMethodId)),
        t.id,
      );
      if (vale) auditSystem('card_saved', `${getWorkspace(t.workspace_id)?.name ?? t.workspace_id} · permiso versión ${t.permiso_version}`, { type: 'workspace', id: t.workspace_id });
    });
    quitarPendientesEnStripe();
  } finally {
    leyendo.delete(t.id);
  }
}

function cuentaSinRenovacion(workspaceId: string): boolean {
  const ws = getWorkspace(workspaceId);
  return !ws || (ws.dunning_stage ?? 0) >= 3 || finDeContrato(workspaceId) !== null;
}

function retirar(t: TarjetaRow, por: string, enStripe = true): void {
  negocioRun("UPDATE tarjetas_guardadas SET estado = 'retirada', retirada_at = ?, retirada_por = ?, quitar_en_stripe = ? WHERE id = ? AND estado = 'activa'", Date.now(), por, Number(enStripe), t.id);
  auditSystem('card_removed', `${getWorkspace(t.workspace_id)?.name ?? t.workspace_id} · ${por}`, { type: 'workspace', id: t.workspace_id });
}

/**
 * Quita la tarjeta de la cuenta y anula los permisos a medias (una sesión abierta o
 * una tarjeta sin leer), que si no se activarían después. Deja de usarse en el
 * momento; en Stripe se elimina en segundo plano. Devuelve si había.
 */
export function retirarTarjeta(workspaceId: string, por: 'cliente' | 'fin_contrato' | 'recibo_devuelto'): boolean {
  const habia = transaction(() => {
    const filas = negocioAll<TarjetaRow>("SELECT * FROM tarjetas_guardadas WHERE workspace_id = ? AND estado = 'activa'", workspaceId);
    for (const t of filas) retirar(t, por);
    const aMedias = negocioRun(
      "UPDATE tarjetas_guardadas SET retirada_at = ?, retirada_por = ? WHERE workspace_id = ? AND estado IN ('pendiente', 'por_leer') AND retirada_at IS NULL",
      Date.now(),
      por,
      workspaceId,
    );
    return filas.length > 0 || aMedias > 0;
  });
  if (habia) trasGuardar(quitarPendientesEnStripe);
  return habia;
}

/** El banco ha devuelto o rechazado un recibo: puede haber revocado la orden. No se cobra otro sin un permiso nuevo. */
export function retirarDomiciliacionDevuelta(tarjetaId: string | null): void {
  const t = tarjetaId ? getTarjeta(tarjetaId) : null;
  if (t?.estado === 'activa' && esDomiciliacion(t)) retirarTarjeta(t.workspace_id, 'recibo_devuelto');
}

let quitando = false;
function quitarPendientesEnStripe(): void {
  void quitarEnStripe().catch(() => undefined);
}

async function quitarEnStripe(): Promise<void> {
  const secret = getStripeSecretKey();
  if (quitando || !secret) return;
  quitando = true;
  try {
    for (const t of negocioAll<TarjetaRow>('SELECT * FROM tarjetas_guardadas WHERE quitar_en_stripe = 1 AND modo = ? AND payment_method_id IS NOT NULL', getStripeKeyMode() ?? '')) {
      try {
        await quitarTarjetaDeStripe(secret, t.payment_method_id!);
        negocioRun('UPDATE tarjetas_guardadas SET quitar_en_stripe = 0 WHERE id = ?', t.id);
      } catch {
        // Stripe no responde: se repite en la próxima pasada.
      }
    }
  } finally {
    quitando = false;
  }
}

/** Retoma lo que quedó a medias y quita las tarjetas de los contratos terminados. */
export async function tarjetasTick(ahora = Date.now()): Promise<void> {
  for (const t of negocioAll<TarjetaRow>("SELECT * FROM tarjetas_guardadas WHERE estado = 'por_leer' OR (estado = 'pendiente' AND permiso_at < ?)", ahora - PREGUNTAR_TRAS_MS)) {
    await leerTarjeta(t, ahora).catch(() => undefined);
  }
  for (const t of negocioAll<TarjetaRow>("SELECT * FROM tarjetas_guardadas WHERE estado = 'activa'")) {
    if (cuentaSinRenovacion(t.workspace_id)) retirarTarjeta(t.workspace_id, 'fin_contrato');
  }
  await quitarEnStripe();
}
