/**
 * Aviso de los cambios que reducen lo que se cobra, hechos con la clave de
 * gestión (el panel de Nubimio) o con la de los agentes: un precio más bajo, un
 * cargo eliminado, una factura anulada, un cobro marcado a mano, más cuota por el
 * mismo precio o la facturación automática apagada. La clave puede hacerlos; quien
 * se haya hecho con ella no puede evitar que la administración se entere.
 *
 * - Cada cambio queda en la auditoría (`price_lowered`) con el antes y el
 *   después. Esa es también la cola: un reinicio no pierde avisos.
 * - Los cambios seguidos se agrupan: el aviso sale un minuto después del último
 *   o, si no paran, a los diez minutos del primero.
 * - Va a los canales de Alertas y al correo de cada administrador. No usa la
 *   dirección de avisos del negocio: esa se cambia con la propia clave.
 */
import { FastifyRequest } from 'fastify';
import { fireAlert } from './alerts';
import { audit } from './audit';
import type { BillingAutomation } from './billingsettings';
import { canSendMail, sendBrandMail } from './brandmail';
import { getSetting, getWorkspace, listUsers, negocioAll, setSetting } from './db';
import { channelsConfigured } from './notify';
import { effectiveQuota, EffectiveQuota } from './quota';
import { skywayPublicUrl } from './sso';
import { AiModelPriceRow, AuditRow, BillingModel, ConsumptionMode, InvoiceRow, PlanRow, PriceTierRow, ProductRow, SubscriptionRow, UsageMeter, WorkspaceRow } from './types';

export const ACCION_REBAJA = 'price_lowered';
export const ASUNTO = 'Cambios que reducen un cobro';
const QUE_HACER = 'Si no reconoces algún cambio, revoca en Skyway la clave que figura junto a él, cambia tu contraseña y deshaz el cambio.';
/** La auditoría guarda «correo · gestión:clave» o «agentes:clave»: en el aviso, el nombre de la clave que se revoca. */
const quienEnTexto = (actor: string): string =>
  actor.replace(/^(.+) · gestión:(.+)$/, '$1, con la clave «$2»').replace(/^agentes:(.+)$/, 'clave «$1» de los agentes');
const CLAVE_HASTA = 'avisoPrecios.hasta';
const ESPERA_MS = 60_000;
const ESPERA_MAXIMA_MS = 10 * 60_000;
/** Líneas en el aviso; el resto se cuenta y se ve en la auditoría. */
const MAX_LINEAS = 20;

export const importe = (cents: number, moneda: string) => `${(cents / 100).toFixed(2).replace('.', ',')}\u00a0${moneda === 'EUR' ? '€' : moneda}`;
const PERIODO: Record<string, string> = { monthly: 'al mes', yearly: 'al año' };
const alMes = (cents: number, interval: string) => (interval === 'yearly' ? cents / 12 : cents);

/** Precio con su periodo si alguno de los dos es recurrente y baja lo que se cobra al mes. */
function rebajaDePrecio(antes: { cents: number; moneda: string; interval: string | null }, despues: { cents: number; moneda: string; interval: string | null }): string | null {
  const texto = (p: typeof antes) => `${importe(p.cents, p.moneda)}${p.interval ? ` ${PERIODO[p.interval] ?? p.interval}` : ''}`;
  const baja = alMes(despues.cents, despues.interval ?? '') < alMes(antes.cents, antes.interval ?? '');
  // En otra moneda no se comparan importes: se avisa siempre.
  return baja || antes.moneda !== despues.moneda ? `precio ${texto(antes)} → ${texto(despues)}` : null;
}

// Quien lee el aviso no conoce los códigos de la base: cada valor, con el nombre que tiene en el panel.
const COBRO: Record<BillingModel, string> = { flat_one_off: 'pago único', subscription: 'cuota', metered: 'por uso', tiered: 'por tramos' };
export const formaDeCobro = (p: Pick<ProductRow, 'billing_model' | 'interval'>): string =>
  p.billing_model === 'subscription' ? `cuota ${p.interval === 'yearly' ? 'anual' : 'mensual'}` : COBRO[p.billing_model];
const MEDIDOR: Record<UsageMeter, string> = {
  cpu_core_hour: 'CPU',
  mem_gb_hour: 'RAM',
  cpu_core_hour_overage: 'exceso de CPU',
  mem_gb_hour_overage: 'exceso de RAM',
  ai_tokens_in: 'IA, tokens de entrada',
  ai_tokens_cache_in: 'IA, tokens en caché',
  ai_tokens_out: 'IA, tokens de salida',
  ai_requests: 'IA, peticiones',
  ai_bytes: 'IA, bytes',
  unit: 'unidad',
};
const medidor = (m: UsageMeter | null | undefined): string => (m ? MEDIDOR[m] : 'ninguno');
const MODO: Record<ConsumptionMode, string> = { cerrado: 'cerrado', ampliable: 'ampliable', sin_tope: 'sin tope' };

type Tramo = Pick<PriceTierRow, 'up_to' | 'unit_cents' | 'flat_cents'>;
const tramos = (t: Tramo[]) => t.map((x) => `${x.up_to ?? 'resto'}: ${(x.unit_cents / 100).toFixed(2)}+${(x.flat_cents / 100).toFixed(2)}`).join(', ') || 'sin tramos';

export function rebajaDeProducto(antes: ProductRow, despues: ProductRow, tramosAntes: Tramo[], tramosDespues: Tramo[]): string[] {
  const partes: string[] = [];
  const cobro = (p: ProductRow) => ({ cents: p.price_cents, moneda: p.currency, interval: p.billing_model === 'subscription' ? p.interval : null });
  if (antes.billing_model !== despues.billing_model) {
    const texto = (p: ProductRow) => `${formaDeCobro(p)} (${importe(p.price_cents, p.currency)})`;
    partes.push(`${texto(antes)} → ${texto(despues)}`);
  } else {
    const precio = rebajaDePrecio(cobro(antes), cobro(despues));
    if (precio) partes.push(precio);
  }
  if (despues.unit_size > antes.unit_size) partes.push(`unidades por precio ${antes.unit_size} → ${despues.unit_size}`);
  // Un tramo puede subir en un punto y bajar en otro: todo cambio cuenta.
  if (tramos(tramosAntes) !== tramos(tramosDespues)) partes.push(`tramos ${tramos(tramosAntes)} → ${tramos(tramosDespues)}`);
  if ((despues.first_charge_months ?? 0) > (antes.first_charge_months ?? 0)) {
    partes.push(`primera cuota ${antes.first_charge_months ?? 0} → ${despues.first_charge_months} meses`);
  }
  if ((despues.change_minutes ?? 0) > (antes.change_minutes ?? 0)) {
    partes.push(`minutos de cambios ${antes.change_minutes ?? 0} → ${despues.change_minutes}`);
  }
  // Con otro medidor, o sin ninguno, el consumo de antes deja de cobrarse.
  if ((antes.meter ?? null) !== (despues.meter ?? null)) partes.push(`medidor ${medidor(antes.meter)} → ${medidor(despues.meter)}`);
  if (antes.active && !despues.active) partes.push('activo → retirado de la venta');
  return partes;
}

const CUOTAS: [keyof EffectiveQuota, string][] = [
  ['cpuCores', 'núcleos'],
  ['memoryMb', 'MB de RAM'],
  ['diskMb', 'MB de disco'],
];

/** Más cuota por el mismo precio: lo que antes era exceso, o no cabía, deja de cobrarse. */
function masCuota(antes: EffectiveQuota, despues: EffectiveQuota): string[] {
  return CUOTAS.filter(([k]) => despues[k] > antes[k]).map(([k, unidad]) => `cuota ${antes[k]} → ${despues[k]} ${unidad}`);
}

const cuotaDePlan = (p: PlanRow): EffectiveQuota => ({
  cpuCores: p.cpu_cores,
  memoryMb: p.memory_mb,
  diskMb: p.disk_mb,
  maxProjects: p.max_projects,
  maxServices: p.max_services,
  maxMembers: p.max_members,
});

/** Cambios en un plan, para todas sus cuentas. */
export function rebajaDePlan(antes: PlanRow, despues: PlanRow): string[] {
  const partes = [...rebajaDeCambioDePlan(antes, despues), ...masCuota(cuotaDePlan(antes), cuotaDePlan(despues))];
  if (antes.consumption_mode !== despues.consumption_mode) partes.push(`modo de consumo ${MODO[antes.consumption_mode]} → ${MODO[despues.consumption_mode]}`);
  return partes;
}

/** Una cuenta que pasa de un plan a otro: la cuota va con el precio del plan nuevo y no se cuenta. */
export function rebajaDeCambioDePlan(antes: PlanRow, despues: PlanRow): string[] {
  const partes: string[] = [];
  const precio = rebajaDePrecio(
    { cents: antes.price_cents, moneda: antes.currency, interval: antes.interval },
    { cents: despues.price_cents, moneda: despues.currency, interval: despues.interval },
  );
  if (precio) partes.push(precio);
  if (despues.discount_pct > antes.discount_pct) partes.push(`descuento ${antes.discount_pct} % → ${despues.discount_pct} %`);
  if (despues.archived && !antes.archived) partes.push('activo → archivado');
  if (antes.overage_products !== despues.overage_products) partes.push('productos que cobran el exceso');
  return partes;
}

/**
 * Lo que la cuenta tiene propio (descuento, cuota, modo de consumo y exención de
 * impago). Las dos versiones se comparan con el mismo plan, el vigente: el
 * cambio de plan se cuenta aparte.
 */
export function rebajaDeCuenta(antes: WorkspaceRow, despues: WorkspaceRow, plan: PlanRow | undefined): string[] {
  const descuento = (w: WorkspaceRow) => w.discount_pct ?? plan?.discount_pct ?? 0;
  const modo = (w: WorkspaceRow) => w.consumption_mode ?? plan?.consumption_mode ?? 'cerrado';
  const partes: string[] = [];
  if (descuento(despues) > descuento(antes)) partes.push(`descuento ${descuento(antes)} % → ${descuento(despues)} %`);
  partes.push(...masCuota(effectiveQuota(antes, plan), effectiveQuota(despues, plan)));
  if (modo(antes) !== modo(despues)) partes.push(`modo de consumo ${MODO[modo(antes)]} → ${MODO[modo(despues)]}`);
  if (despues.dunning_exempt && !antes.dunning_exempt) partes.push('exenta de la suspensión por impago');
  if (despues.billing_exempt && !antes.billing_exempt) partes.push('sin facturación');
  return partes;
}

/** Con el cliente: un borrador aún no tiene número. */
export function nombreFactura(f: InvoiceRow): string {
  const cuenta = getWorkspace(f.workspace_id)?.name ?? f.workspace_id;
  return `Factura ${f.number ?? 'sin emitir'} de «${cuenta}»`;
}

type Factura = Pick<InvoiceRow, 'status' | 'total_cents' | 'currency'>;

/** Factura editada, cobrada a mano, anulada o eliminada (`despues` sin valor). */
/** `cobrado`: lo que se ha dado por cobrado, que en una factura rectificada no es su total. */
export function rebajaDeFactura(antes: Factura, despues: Factura | null, cobrado?: number): string[] {
  const total = importe(antes.total_cents, antes.currency);
  if (!despues) return [`borrador de ${total} → eliminado`];
  const partes: string[] = [];
  if (despues.total_cents < antes.total_cents || despues.currency !== antes.currency) partes.push(`total ${total} → ${importe(despues.total_cents, despues.currency)}`);
  if (despues.status !== antes.status && despues.status === 'void') partes.push(`${importe(despues.total_cents, despues.currency)} → anulada`);
  if (despues.status !== antes.status && despues.status === 'paid') partes.push(`${importe(cobrado ?? despues.total_cents, despues.currency)} → marcada como cobrada manualmente`);
  return partes;
}

/** Una rectificativa que resta: devuelve o deja de cobrar parte de la original. */
export const rebajaDeRectificativa = (f: Factura): string[] => (f.total_cents < 0 ? [`rectificativa de ${importe(f.total_cents, f.currency)}`] : []);

export const cobroAMano = (cents: number, moneda: string): string[] => [`${importe(cents, moneda)} → marcado como pagado manualmente`];

export function rebajaDeAutomatizacion(antes: BillingAutomation, despues: BillingAutomation): string[] {
  const partes: string[] = [];
  if (antes.autoGenerate && !despues.autoGenerate) partes.push('creación de facturas activada → apagada');
  if (antes.autoIssue && !despues.autoIssue) partes.push('emisión de facturas activada → apagada');
  if (despues.dunningGraceDays > antes.dunningGraceDays) partes.push(`suspensión por impago ${antes.dunningGraceDays} → ${despues.dunningGraceDays} días`);
  if (despues.dunningCancelDays > antes.dunningCancelDays) partes.push(`cancelación por impago ${antes.dunningCancelDays} → ${despues.dunningCancelDays} días`);
  return partes;
}

export function rebajaDeSuscripcion(antes: SubscriptionRow, despues: SubscriptionRow, catalogo: number): string[] {
  const partes: string[] = [];
  const precio = rebajaDePrecio(
    { cents: antes.unit_cents ?? catalogo, moneda: antes.currency, interval: antes.interval },
    { cents: despues.unit_cents ?? catalogo, moneda: despues.currency, interval: despues.interval },
  );
  if (precio) partes.push(precio);
  if (despues.qty < antes.qty) partes.push(`cantidad ${antes.qty} → ${despues.qty}`);
  const estado: Record<string, string> = { active: 'activa', paused: 'en pausa', cancelled: 'cancelada' };
  if (antes.status !== despues.status && despues.status !== 'active') partes.push(`${estado[antes.status]} → ${estado[despues.status]}`);
  return partes;
}

/** Precio contratado o cargo por debajo de su catálogo (o un cargo negativo, que es un descuento). */
export function bajoCatalogo(cents: number, catalogo: number | null, moneda: string): string[] {
  if (catalogo !== null && cents < catalogo) return [`precio ${importe(catalogo, moneda)} en catálogo → ${importe(cents, moneda)}`];
  return cents < 0 ? [`descuento de ${importe(-cents, moneda)}`] : [];
}

/** Tarifa de IA: lo que se cobra sale del coste y del margen, así que cuentan los dos. */
export function rebajaDeTarifaIa(antes: AiModelPriceRow | undefined, despues: AiModelPriceRow | undefined): string[] {
  if (!antes) return [];
  if (!despues) return ['tarifa → eliminada'];
  const venta = (r: AiModelPriceRow, coste: number) => coste / 1e6 / (1 - Math.min(r.margin_pct, 95) / 100);
  const partes: string[] = [];
  const campos: [string, keyof AiModelPriceRow][] = [
    ['entrada', 'cost_micros_in'],
    ['caché', 'cost_micros_cache'],
    ['salida', 'cost_micros_out'],
    ['escritura de caché 5 min', 'cost_micros_cache_write_5m'],
    ['escritura de caché 1 h', 'cost_micros_cache_write_1h'],
    ['entrada larga', 'long_cost_micros_in'],
    ['caché larga', 'long_cost_micros_cache'],
    ['salida larga', 'long_cost_micros_out'],
    ['escritura larga 5 min', 'long_cost_micros_cache_write_5m'],
    ['escritura larga 1 h', 'long_cost_micros_cache_write_1h'],
  ];
  if (antes.currency !== despues.currency) partes.push(`moneda ${antes.currency} → ${despues.currency}`);
  for (const [nombre, campo] of campos) {
    const a = antes[campo] as number | null | undefined;
    const d = despues[campo] as number | null | undefined;
    if (a == null) continue;
    const va = venta(antes, a);
    const vd = d == null ? null : venta(despues, d);
    // El panel redondea a la centésima de céntimo: por debajo no es un cambio.
    if (vd === null || vd < va - 0.02) {
      partes.push(`${nombre} ${importe(va, antes.currency)} → ${vd === null ? 'sin precio' : importe(vd, despues.currency)} por millón`);
    }
  }
  const umbralA = antes.long_threshold_tokens ?? null;
  const umbralD = despues.long_threshold_tokens ?? null;
  if (umbralA !== null && (umbralD === null || umbralD > umbralA)) partes.push(`tramo largo desde ${umbralA} → ${umbralD ?? 'sin tramo'} tokens`);
  return partes;
}

/** Anota la rebaja si la petición llega con la clave de gestión o la de los agentes y hay algo que contar. */
export function anotarRebaja(req: FastifyRequest, que: string, partes: string[], target: { type: string; id: string }): void {
  if ((req.authMethod !== 'gestion' && !req.agente) || partes.length === 0) return;
  audit(req, ACCION_REBAJA, { ...target, detail: `${que}: ${partes.join(' · ')}`.slice(0, 600) });
  programarAviso();
}

// ---------------------------------------------------------------------------
// Envío
// ---------------------------------------------------------------------------

let temporizador: NodeJS.Timeout | null = null;

function programarAviso(): void {
  if (temporizador) clearTimeout(temporizador);
  temporizador = setTimeout(() => {
    temporizador = null;
    void avisoPreciosTick();
  }, ESPERA_MS + 500);
  temporizador.unref();
}

let enviando = false;

/** Envía lo anotado si ya toca. La llama el temporizador y, por si hubo un reinicio, el planificador. Nunca lanza. */
export async function avisoPreciosTick(ahora = Date.now()): Promise<boolean> {
  if (enviando) return false;
  enviando = true;
  try {
    const hasta = Number(getSetting(CLAVE_HASTA) ?? 0) || 0;
    const filas = negocioAll<AuditRow>('SELECT * FROM audit_log WHERE action = ? AND ts > ? ORDER BY ts ASC, rowid ASC', ACCION_REBAJA, hasta);
    if (filas.length === 0) return false;
    const ultimo = filas[filas.length - 1];
    if (ahora - ultimo.ts < ESPERA_MS && ahora - filas[0].ts < ESPERA_MAXIMA_MS) {
      return false;
    }
    const lineas = filas.slice(0, MAX_LINEAS).map((f) => ({ quien: quienEnTexto(f.actor), que: f.detail ?? '' }));
    const resto = filas.length - lineas.length;
    const cuantos = filas.length === 1 ? 'Un cambio reduce' : `${filas.length} cambios reducen`;
    const deAgentes = filas.filter((f) => f.actor.startsWith('agentes:')).length;
    const origen = deAgentes === 0 ? 'panel de Nubimio' : deAgentes === filas.length ? 'clave de los agentes' : 'panel de Nubimio y clave de los agentes';
    const sobran = resto > 0 ? `Hay ${resto} más en la auditoría.` : '';

    fireAlert({
      severity: 'warning',
      type: 'negocio',
      title: ASUNTO,
      message: [...lineas.map((l) => `${l.que} (${l.quien})`), sobran].filter(Boolean).join('\n'),
      explanation: QUE_HACER,
      dedupeKey: `precios:${filas[0].id}`,
    });

    let enviado = channelsConfigured().length > 0;
    if (canSendMail()) {
      const panel = skywayPublicUrl();
      for (const admin of listUsers().filter((u) => u.role === 'admin')) {
        const r = await sendBrandMail({
          to: admin.email,
          kind: 'admin_notice',
          internal: true,
          label: 'Cobros',
          subject: ASUNTO,
          heading: ASUNTO,
          paragraphs: [`${cuantos} los importes que pagan los clientes. Origen: ${origen}.`, sobran].filter(Boolean),
          details: lineas.map((l) => ({ label: l.quien, value: l.que })),
          action: panel ? { label: 'Abrir Skyway', url: panel } : undefined,
          footnote: QUE_HACER,
          idempotencyKey: `precios:${ultimo.id}:${admin.id}`,
        });
        if (r.ok) enviado = true;
      }
    }
    // Sin ningún envío, la alerta ya está en Skyway y se reintenta en la siguiente pasada.
    if (enviado) setSetting(CLAVE_HASTA, String(ultimo.ts));
    return enviado;
  } catch (err) {
    console.warn(`[precios] no se ha podido enviar el aviso: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  } finally {
    enviando = false;
  }
}
