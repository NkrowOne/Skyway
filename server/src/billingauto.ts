/**
 * Automatización de facturación: corte por impago (dunning), reactivación al
 * pagar y generación automática del borrador del ciclo. Lo invoca el scheduler
 * (bucle de 10 min). Todo el estado de morosidad se persiste en `workspaces`
 * para que sea idempotente y sobreviva a reinicios; cada workspace se aísla en
 * su propio try/catch para que un fallo no detenga a los demás.
 *
 * La suspensión (etapa 2) para también la web y el correo de la cuenta, y el
 * pago los reactiva: ese trabajo habla con Docker y con Mailway, así que va en
 * segundo plano y con reintentos (`corteimpago.ts`); aquí solo se anota.
 */
import { auditSystem } from './audit';
import { fireWorkspaceAlert } from './alerts';
import { avisoSinRecibir, claveCorteRetenido, claveFalloRecordatorio, EtapaImpago, estadoAviso, olvidarAvisos, pedirAviso, pedirRecordatorio } from './avisosimpago';
import { getBillingAutomation } from './billingsettings';
import { getBillingProfile } from './company';
import { lecturaDeCobros, pagoPorConfirmar } from './cobroporconfirmar';
import { programarCorte } from './corteimpago';
import { esperaCobroConTarjeta } from './cobroprevisto';
import { corteDeCuenta } from './cortado';
import { borradorRenovacionDominio, cuentasConDominio, esFacturaSoloDeDominio } from './cuotadominio';
import { BillingError, enviarFacturasPendientes, generateCycleDraft, issueInvoice, pendingPeriods, programarEnvioFactura } from './routes/billing';
import {
  deleteInvoice,
  skippedBillingPeriodEnd,
  getInvoice,
  getWorkspace,
  invoiceExistsForCycle,
  issuedInvoiceExistsForCycle,
  listUnpaidIssuedInvoices,
  listWorkspaces,
  negocioAll,
  openDraftForCycle,
  resolveAlertsByDedupe,
  reviveDunningKeys,
  reviveDunningSubscriptions,
  setWorkspaceKeysStatus,
  setWorkspaceSubscriptionsStatus,
  transaction,
  updateWorkspace,
} from './db';
import { repasarCobros } from './gestiontienda';
import { InvoiceRow, WorkspaceRow } from './types';
import { MILLARES_SIEMPRE } from './util';

const DAY = 86_400_000;

/** Un importe para los avisos y el registro: «1.887,60 €», como en las facturas. */
function importeLegible(cents: number, currency: string | null | undefined): string {
  try {
    return new Intl.NumberFormat('es-ES', { style: 'currency', currency: (currency || 'EUR').toUpperCase(), ...MILLARES_SIEMPRE }).format(cents / 100);
  } catch {
    // Una moneda que `Intl` no conoce no puede dejar sin aviso un impago.
    return `${(cents / 100).toFixed(2)} ${currency ?? ''}`.trim();
  }
}

/** Condiciones de pago del perfil, admitiendo 0 (vencimiento en la expedición). */
function paymentTermsDays(): number {
  const n = getBillingProfile().paymentTermsDays;
  return Number.isFinite(n) ? n : 30;
}

/**
 * Fecha de vencimiento de una factura. Manda la CONGELADA al emitir: si se
 * recalculara con el perfil vivo, cambiar las condiciones de pago movería el
 * vencimiento de facturas ya expedidas y la fecha impresa dejaría de coincidir con
 * la que dispara la suspensión. Las anteriores a la columna caen al cálculo previo.
 */
function invoiceDueMs(inv: InvoiceRow, termsDays: number): number {
  return inv.due_at ?? (inv.issued_at ?? inv.created_at) + termsDays * DAY;
}

/**
 * Saldo vencido de una cuenta, en céntimos. Suma las facturas de CARGO vencidas y
 * resta los ABONOS emitidos y no cobrados (rectificativas a la baja, con
 * `total_cents` negativo). Un abono no es una deuda: sin esta compensación, emitir
 * una rectificativa metía al cliente en mora por el importe que se le devolvía.
 */
function overdueBalance(invoices: InvoiceRow[], workspaceId: string, termsDays: number, nowMs: number): { saldo: number; vencidas: InvoiceRow[] } {
  const propias = invoices.filter((i) => i.workspace_id === workspaceId);
  // Los abonos se imputan contra las vencidas MÁS ANTIGUAS (FIFO), como en
  // cualquier cuenta corriente. No basta con restar el saldo global: la etapa de
  // morosidad se decide con la vencida más antigua que quede viva, y devolver la
  // lista en bruto cancelaba cuentas por una factura que un abono ya había saldado
  // mientras la única deuda real seguía dentro del periodo de gracia.
  const vencidas = propias
    .filter((i) => i.total_cents > 0 && invoiceDueMs(i, termsDays) < nowMs)
    .sort((a, b) => invoiceDueMs(a, termsDays) - invoiceDueMs(b, termsDays));
  let credito = -propias.filter((i) => i.total_cents <= 0).reduce((s, i) => s + i.total_cents, 0);
  const vivas: InvoiceRow[] = [];
  let saldo = 0;
  for (const inv of vencidas) {
    const aplicado = Math.min(credito, inv.total_cents);
    credito -= aplicado;
    const resto = inv.total_cents - aplicado;
    // Una factura parcialmente abonada sigue viva por el remanente, y conserva su
    // vencimiento: es deuda real y con su antigüedad.
    if (resto > 0) {
      vivas.push(inv);
      saldo += resto;
    }
  }
  // El crédito sobrante (abonos por encima de lo vencido) deja saldo negativo:
  // la cuenta no debe nada y `reactivateWorkspaceIfCurrent` puede levantar el corte.
  return { saldo: saldo - credito, vencidas: vivas };
}

/**
 * Saldo vencido neto de una cuenta ahora mismo, en céntimos (0 o negativo: no
 * debe nada). Es el mismo cálculo que decide la morosidad, para que nadie más
 * tenga que reinventar qué es «estar al corriente».
 */
export function workspaceOverdueCents(workspaceId: string, nowMs = Date.now()): number {
  return overdueBalance(listUnpaidIssuedInvoices(), workspaceId, paymentTermsDays(), nowMs).saldo;
}

/**
 * Reactiva una cuenta cortada por impago SOLO si ya no tiene saldo vencido.
 * Idempotente; el webhook de pago siempre gana la carrera pago-vs-corte.
 * Las claves REVOCADAS (cancelación) no vuelven: eso es terminal.
 */
export function reactivateWorkspaceIfCurrent(workspaceId: string): void {
  const ws = getWorkspace(workspaceId) as any;
  if (!ws) return;
  const stage = ws.dunning_stage ?? 0;
  if (stage === 0 && !ws.ai_suspended) return; // no estaba en mora
  const termsDays = paymentTermsDays();
  const nowMs = Date.now();
  const { saldo } = overdueBalance(facturasDeMora(), workspaceId, termsDays, nowMs);
  if (saldo > 0) return; // sigue debiendo: no se levanta el corte
  // La cancelación (etapa 3) es TERMINAL: las claves revocadas y las suscripciones
  // canceladas no reviven solas; pagar no restaura el servicio, requiere alta manual.
  const wasCancelled = stage >= 3;
  // Todo a la vez: con la etapa ya a cero y la web sin anotar, un reinicio
  // dejaría parada para siempre la web de quien ha pagado.
  transaction(() => {
    // Solo revive lo que cortó la MOROSIDAD: si el operador había suspendido una
    // clave o pausado una suscripción a mano, pagar no debe deshacer su decisión.
    reviveDunningKeys(workspaceId, 'suspended');
    reviveDunningSubscriptions(workspaceId, 'paused');
    updateWorkspace(workspaceId, { dunning_stage: 0, dunning_since: null, ai_suspended: 0, last_dunning_action_at: nowMs });
    olvidarAvisos(workspaceId);
    // La web y el correo sí vuelven también tras una cancelación: no se borró
    // nada, solo se pararon. Solo se arranca lo que paró el impago.
    // Tras una cancelación el contrato ha terminado: cómo sigue lo acuerda una persona con el cliente.
    programarCorte(workspaceId, 'activo', 'impago', { avisar: !wasCancelled && getBillingAutomation().emailOnOverdue });
  });
  resolveAlertsByDedupe(`ws:${workspaceId}:overdue`);
  resolveAlertsByDedupe(`ws:${workspaceId}:overdue_unconfirmed`);
  resolveAlertsByDedupe(claveCorteRetenido(workspaceId));
  resolveAlertsByDedupe(`ws:${workspaceId}:overdue_notice_failed`);
  resolveAlertsByDedupe(claveFalloRecordatorio(workspaceId));
  resolveAlertsByDedupe(`ws:${workspaceId}:suspended`);
  resolveAlertsByDedupe(`ws:${workspaceId}:cancelled`);
  if (corteDeCuenta(workspaceId) === 'contrato') {
    // No vuelve nada: ni la web ni las cuotas. Decir lo contrario confundiría a quien solo ha saldado su deuda.
    auditSystem('contrato_pago_recibido', ws.name, { type: 'workspace', id: workspaceId });
    return;
  }
  if (stage === 1) return; // solo estaba avisada: no se había suspendido nada que reactivar
  if (wasCancelled) {
    fireWorkspaceAlert({
      severity: 'warning',
      workspaceId,
      type: 'ws_cancelled_paid',
      title: `Cuenta cancelada regularizada — ${ws.name}`,
      message: 'Pago recibido, pero la cuenta estaba cancelada: se reactivan la web y el correo. Las claves de IA y las cuotas requieren un alta manual.',
      dedupeKey: `ws:${workspaceId}:cancelled_paid:${nowMs}`,
    });
    auditSystem('dunning_cancelled_paid', ws.name, { type: 'workspace', id: workspaceId });
  } else {
    fireWorkspaceAlert({
      severity: 'info',
      workspaceId,
      type: 'ws_reactivated',
      title: `Servicio reactivado — ${ws.name}`,
      message: 'Pago regularizado: se reactivan la web, el correo, las claves de IA y las cuotas.',
      dedupeKey: `ws:${workspaceId}:reactivated:${nowMs}`,
    });
    auditSystem('dunning_reactivated', ws.name, { type: 'workspace', id: workspaceId });
  }
}

/**
 * Facturas del pago al aceptar de un pedido que no ha empezado (o que se canceló
 * por eso): el que espera al cobro y el de inicio manual sin entregar, como una
 * web a medida. No hay servicio que suspender: el primero sigue su recorrido
 * (`pedidosimpagados.ts`) y el segundo se revisa a mano en cada cierre. Un
 * pedido manual está entregado cuando se inician sus cuotas o servicios o se
 * emite la factura del resto.
 */
function facturasSinServicio(): Set<string> {
  return new Set(
    negocioAll<{ id: string }>(
      `SELECT q.deposit_invoice_id AS id FROM quotes q
         JOIN quote_versions v ON v.quote_id = q.id AND v.version = COALESCE(json_extract(q.acceptance, '$.version'), q.version)
        WHERE q.deposit_invoice_id IS NOT NULL AND q.recurring_activated_at IS NULL AND q.status IN ('accepted','cancelled')
          AND (json_extract(v.content, '$.recurringStart') = 'on_payment'
            OR (json_extract(v.content, '$.recurringStart') = 'manual'
              AND NOT EXISTS (SELECT 1 FROM workspace_invoices b WHERE b.id = q.balance_invoice_id AND b.status <> 'draft')))`,
    ).map((f) => f.id),
  );
}

/** Facturas emitidas y sin cobrar que cuentan para la morosidad. */
function facturasDeMora(): InvoiceRow[] {
  const sinServicio = facturasSinServicio();
  // La que se va a cobrar con la tarjeta guardada no está impagada.
  // Un dominio sin pagar no se renueva (`renovaciones.ts`), pero no suspende la web ni el correo.
  const noSuspende = (i: InvoiceRow): boolean => sinServicio.has(i.id) || esFacturaSoloDeDominio(i) || esperaCobroConTarjeta(i);
  // El abono de una de esas facturas sale con ella: si contase solo, su saldo a
  // favor taparía una deuda de la cuenta que sí está vencida. Si la factura se
  // cobró, el abono es dinero que se debe al cliente y sí cuenta.
  const fuera = (i: InvoiceRow): boolean => {
    const original = i.rectifies_invoice_id ? getInvoice(i.rectifies_invoice_id) : undefined;
    if (!original) return noSuspende(i);
    return noSuspende(original) && !original.paid_at;
  };
  return listUnpaidIssuedInvoices().filter((i) => !fuera(i));
}

/**
 * Cuándo se suspendería la cuenta y terminaría su contrato si esta factura no se
 * paga; null si su impago no suspende nada.
 */
export function plazosDeImpago(inv: InvoiceRow): { suspension: number; fin: number } | null {
  const ws = getWorkspace(inv.workspace_id);
  if (!ws || ws.dunning_exempt || inv.due_at === null || corteDeCuenta(ws.id) === 'contrato' || !facturasDeMora().some((f) => f.id === inv.id)) return null;
  const { dunningGraceDays, dunningCancelDays } = getBillingAutomation();
  return { suspension: inv.due_at + dunningGraceDays * DAY, fin: inv.due_at + dunningCancelDays * DAY };
}

/**
 * Lleva la cuenta a la etapa de impago que le toca. Avanza de una en una y solo
 * con el aviso de la etapa anterior enviado y con su fecha cumplida: ni un
 * servidor parado semanas ni un correo caído pueden cortar a un cliente que no
 * lo sabía.
 */
function dunningForWorkspace(workspaceId: string, overdue: InvoiceRow[], saldoCents: number, graceDays: number, cancelDays: number, nowMs: number, termsDays: number): void {
  const ws = getWorkspace(workspaceId) as any;
  if (!ws || ws.dunning_exempt) return;
  // Pudo pagar con el servidor parado: ni se reclama ni se corta hasta haberlo mirado.
  if (lecturaDeCobros(overdue, nowMs) === 'esperar') return;
  const masAntigua = overdue[0]; // `overdueBalance` las devuelve por vencimiento
  const oldestDue = invoiceDueMs(masAntigua, termsDays);
  const daysOverdue = Math.floor((nowMs - oldestDue) / DAY);
  // Con el contrato terminado no queda nada que suspender ni que cancelar: la
  // factura se sigue reclamando, sin anunciar un corte que ya ha ocurrido.
  const terminado = corteDeCuenta(workspaceId) === 'contrato';
  let porPlazo: EtapaImpago = 1; // vencida (aviso)
  if (terminado) porPlazo = 1; // nada más allá del aviso
  else if (daysOverdue >= cancelDays) porPlazo = 3; // cancelación
  else if (daysOverdue >= graceDays) porPlazo = 2; // suspensión
  const stage: 0 | EtapaImpago = ws.dunning_stage ?? 0;
  const avisarCliente = getBillingAutomation().emailOnOverdue;
  const avisar = (etapa: EtapaImpago): void => {
    if (!avisarCliente) return;
    const paso = terminado ? null : etapa === 1 ? oldestDue + graceDays * DAY : etapa === 2 ? oldestDue + cancelDays * DAY : null;
    pedirAviso({ workspaceId, etapa, vencidas: overdue, saldoCents, vencioMs: oldestDue }, paso, nowMs);
  };
  if (stage >= 3) {
    // Terminal. Solo se repite el aviso del fin que no pudo salir porque su buzón está cerrado.
    if (avisoSinRecibir(workspaceId, 3) === 'buzon_cerrado') avisar(3);
    return;
  }

  if (stage !== 0) {
    const aviso = estadoAviso(workspaceId, stage, masAntigua.id, nowMs);
    if (porPlazo <= stage || aviso !== 'cumplido') {
      avisar(terminado ? 1 : stage); // reintenta el que no salió, o avisa de una factura nueva
      if (stage === 1 && avisarCliente && !terminado) pedirRecordatorio({ workspaceId, vencidas: overdue, saldoCents, vencioMs: oldestDue }, nowMs);
      if (porPlazo > stage && aviso !== 'en_plazo' && aviso !== 'cumplido') alertarCorteRetenido(workspaceId, ws.name, stage, avisarCliente, aviso);
      return;
    }
  }
  const target = (stage + 1) as EtapaImpago;
  // Avisar de una factura vencida no quita nada; suspender o cancelar, sí.
  const porConfirmar = target >= 2 ? pagoPorConfirmar(overdue, nowMs) : null;
  if (porConfirmar) {
    alertarPagoPorConfirmar(workspaceId, ws.name, target, porConfirmar);
    return;
  }

  const fields: Record<string, unknown> = { dunning_stage: target, last_dunning_action_at: nowMs };
  if (!ws.dunning_since) fields.dunning_since = nowMs;
  const totalCents = overdue.reduce((s, i) => s + i.total_cents, 0);
  const money = importeLegible(totalCents, overdue[0].currency);

  if (target === 1) {
    fireWorkspaceAlert({
      severity: 'warning',
      workspaceId,
      type: 'ws_invoice_overdue',
      title: `Factura vencida: ${ws.name}`,
      message: `${overdue.length === 1 ? '1 factura vencida' : `${overdue.length} facturas vencidas`} por ${money}.`,
      explanation: terminado
        ? 'El contrato ha terminado y sus servicios ya están retirados: el impago no cambia nada más.'
        : avisarCliente
        ? `Se avisa al cliente por correo. A los ${graceDays} días de impago, y nunca antes de la fecha indicada en ese aviso, se suspenderán la web, el correo, las claves de IA y las cuotas.`
        : 'El aviso al cliente por correo está desactivado: el servicio no se suspenderá de forma automática.',
      dedupeKey: `ws:${workspaceId}:overdue`,
    });
  } else if (target === 2) {
    setWorkspaceKeysStatus(workspaceId, 'active', 'suspended');
    setWorkspaceSubscriptionsStatus(workspaceId, 'active', 'paused');
    fields.ai_suspended = 1;
    // La web se para y los buzones dejan de iniciar sesión y de enviar (el
    // correo les sigue llegando). En segundo plano y con reintentos.
    programarCorte(workspaceId, 'suspendido');
    fireWorkspaceAlert({
      severity: 'critical',
      workspaceId,
      type: 'ws_ai_suspended',
      title: `Servicio suspendido por impago — ${ws.name}`,
      message: `Suspendidas la web, el correo, las claves de IA y las cuotas por impago (${money}, ${daysOverdue} días).`,
      explanation: `Se reactivará automáticamente al pagar. El correo que llegue a los buzones se sigue recibiendo. Cancelación a los ${cancelDays} días.`,
      dedupeKey: `ws:${workspaceId}:suspended`,
    });
    auditSystem('dunning_suspended', `${ws.name} (${daysOverdue}d, ${money})`, { type: 'workspace', id: workspaceId });
  } else {
    // Cancelación: revoca las claves (terminal) y cancela las suscripciones.
    setWorkspaceKeysStatus(workspaceId, 'active', 'revoked');
    setWorkspaceKeysStatus(workspaceId, 'suspended', 'revoked');
    setWorkspaceSubscriptionsStatus(workspaceId, 'active', 'cancelled');
    setWorkspaceSubscriptionsStatus(workspaceId, 'paused', 'cancelled');
    fields.ai_suspended = 1;
    // Una cuenta que llega aquí sin pasar por la suspensión (el servidor estuvo
    // parado) tampoco conserva la web y el correo. Si ya estaban, no cambia nada.
    programarCorte(workspaceId, 'suspendido');
    fireWorkspaceAlert({
      severity: 'critical',
      workspaceId,
      type: 'ws_cancelled',
      title: `Cuenta cancelada por impago — ${ws.name}`,
      message: `Claves revocadas y cuotas canceladas tras ${daysOverdue} días de impago (${money}). La web y el correo siguen suspendidos.`,
      explanation: 'Las facturas emitidas se conservan por obligación fiscal; si procede, emite una rectificativa o dótala como incobrable.',
      dedupeKey: `ws:${workspaceId}:cancelled`,
    });
    auditSystem('dunning_cancelled', `${ws.name} (${daysOverdue}d, ${money})`, { type: 'workspace', id: workspaceId });
  }
  updateWorkspace(workspaceId, fields);
  resolveAlertsByDedupe(claveCorteRetenido(workspaceId));
  resolveAlertsByDedupe(`ws:${workspaceId}:overdue_unconfirmed`);
  resolveAlertsByDedupe(claveFalloRecordatorio(workspaceId)); // con la cuenta ya suspendida no hay nada que recordar
  // El aviso de la etapa nueva sale DESPUÉS de guardarla.
  avisar(target);
}

/** El plazo se ha cumplido, pero puede haber un pago hecho: no se corta hasta comprobarlo. */
function alertarPagoPorConfirmar(workspaceId: string, nombre: string, target: EtapaImpago, motivo: string): void {
  fireWorkspaceAlert({
    severity: 'critical',
    workspaceId,
    type: 'overdue_unconfirmed',
    title: `Pago por confirmar — ${nombre}`,
    message: `Se ha cumplido el plazo de impago, pero el servicio no se ha ${target === 2 ? 'suspendido' : 'cancelado'}: ${motivo}.`,
    explanation: 'Comprueba el pago en Qonto o en Stripe y registra el cobro. Si no hay ningún pago, el plazo de impago continuará al resolverse esta situación.',
    dedupeKey: `ws:${workspaceId}:overdue_unconfirmed`,
  });
}

/** El plazo se ha cumplido, pero el cliente no ha recibido el aviso: no se corta y se dice por qué. */
function alertarCorteRetenido(workspaceId: string, nombre: string, stage: EtapaImpago, avisarCliente: boolean, aviso: 'sin_enviar' | 'devuelto' | 'buzon_cerrado'): void {
  const paso = stage === 1 ? 'suspendido' : 'cancelado';
  fireWorkspaceAlert({
    severity: 'warning',
    workspaceId,
    type: 'overdue_held',
    title: `Impago sin aviso enviado — ${nombre}`,
    message: `Se ha cumplido el plazo de impago, pero el servicio no se ha ${paso}: el cliente no ha recibido el aviso previo.`,
    explanation: aviso !== 'sin_enviar'
      ? `${aviso === 'devuelto' ? 'El correo del cliente ha devuelto el aviso' : 'El correo del cliente es uno de los buzones de su cuenta, que están cerrados'}. Corrige el correo de facturación y el aviso se enviará de nuevo, o confirma en la ficha de la cuenta que el cliente está avisado. Desde entonces dispone de al menos ${stage === 1 ? 7 : 30} días.`
      : avisarCliente
        ? 'El aviso se reintenta cada 6 horas. Una vez enviado, el cliente dispone de al menos 7 días antes del corte.'
        : 'El aviso al cliente por correo está desactivado en Contabilidad → Ajustes → «Vencimiento e impago». Actívalo para que las etapas de impago avancen.',
    dedupeKey: claveCorteRetenido(workspaceId),
  });
}

/** Recorre las facturas vencidas y avanza la etapa de dunning de cada cuenta. */
export function dunningTick(nowMs: number): void {
  const termsDays = paymentTermsDays();
  const { dunningGraceDays: graceDays, dunningCancelDays: cancelDays } = getBillingAutomation();
  const pendientes = facturasDeMora();
  // Una cuenta suspendida o con avisos también se mira aunque ya no tenga facturas
  // pendientes: si pagó y no se pudo reactivar entonces, se reactiva ahora. Las que
  // se están suprimiendo, no.
  const conAvisos = negocioAll<{ id: string }>(
    'SELECT id FROM workspaces w WHERE dunning_stage > 0 AND NOT EXISTS (SELECT 1 FROM supresiones s WHERE s.workspace_id = w.id)',
  ).map((w) => w.id);
  const workspaceIds = new Set([...pendientes.map((i) => i.workspace_id), ...conAvisos]);
  for (const workspaceId of workspaceIds) {
    try {
      // Solo entra en mora quien tiene saldo vencido NETO: las rectificativas y
      // demás abonos emitidos compensan la deuda antes de cortar el servicio.
      const { saldo, vencidas } = overdueBalance(pendientes, workspaceId, termsDays, nowMs);
      if (saldo <= 0 || vencidas.length === 0) {
        reactivateWorkspaceIfCurrent(workspaceId); // deshace un corte anterior ya compensado
        continue;
      }
      dunningForWorkspace(workspaceId, vencidas, saldo, graceDays, cancelDays, nowMs, termsDays);
    } catch (err: any) {
      auditSystem('dunning_error', `${workspaceId}: ${(err?.message || err).toString().slice(0, 200)}`);
    }
  }
}

/**
 * Da por cerrado un periodo que el tick no va a facturar: o no había nada que
 * cobrar, o ya tiene factura expedida. Sin esto el ancla se quedaba clavada en el
 * primer periodo saltado, el hueco de `pendingPeriods` crecía mes a mes y la
 * previsión del ciclo en curso volvía a incluir periodos ya facturados.
 *
 * Solo empuja si el ancla está exactamente al inicio del periodo: así un ciclo
 * anterior bloqueado por un error de negocio no se salta sin más. Un BORRADOR no
 * cierra nada —el periodo sigue sin facturar hasta que se expida—, que es la misma
 * regla que sigue `performEmission` al avanzar el ancla.
 */
function cerrarAncla(workspaceId: string, cycle: { start: number; end: number }, exigirExpedida = false): void {
  if (exigirExpedida && !issuedInvoiceExistsForCycle(workspaceId, cycle.start)) return;
  const actual = getWorkspace(workspaceId);
  if (!actual || actual.last_billed_period_end !== cycle.start) return;
  updateWorkspace(workspaceId, { last_billed_period_end: cycle.end });
}

/**
 * Emite un borrador recién generado si la emisión automática está activada, y lo
 * envía si también lo está el envío; si no, queda en borrador y se anota.
 */
function emitirSiProcede(ws: WorkspaceRow, inv: InvoiceRow, auto: ReturnType<typeof getBillingAutomation>, borrador: string): void {
  const money = importeLegible(inv.total_cents, inv.currency);
  if (auto.autoIssue) {
    const issued = issueInvoice(inv.id) ?? inv;
    auditSystem('invoice_auto_issued', `${ws.name} · ${issued.number ?? issued.id} · ${money} (emitida automáticamente)`, { type: 'workspace', id: ws.id });
    if (auto.emailOnIssue) programarEnvioFactura(issued.id);
    fireWorkspaceAlert({
      severity: 'info',
      workspaceId: ws.id,
      type: 'invoice_auto_issued',
      title: `Factura emitida automáticamente — ${ws.name}`,
      message: `Factura ${issued.number ?? issued.id} por ${money}.`,
      explanation: 'Emisión automática activada: revísala en la cuenta y envía el enlace de pago si procede.',
      dedupeKey: `ws:${ws.id}:auto_issued:${issued.id}`,
    });
  } else {
    auditSystem('invoice_auto_generated', `${ws.name} · ${money} (${borrador})`, { type: 'workspace', id: ws.id });
  }
}

/**
 * Genera un borrador y, si toca, lo emite y lo envía. De una vez: un borrador del
 * ciclo ya cerrado cuenta como hecho, y si Skyway se reiniciara antes de emitirlo
 * nadie lo emitiría. Si no se puede emitir (faltan datos fiscales), queda el
 * borrador y el motivo llega a quien llama. Devuelve si había algo que facturar.
 */
function facturar(ws: WorkspaceRow, auto: ReturnType<typeof getBillingAutomation>, borrador: string, generar: () => InvoiceRow | null): boolean {
  let fallo: unknown = null;
  const inv = transaction(() => {
    const nueva = generar();
    if (!nueva) return null;
    try {
      transaction(() => emitirSiProcede(ws, nueva, auto, borrador));
    } catch (err) {
      fallo = err;
    }
    return nueva;
  });
  if (fallo) throw fallo;
  return !!inv;
}

/**
 * Factura de la renovación de cada dominio, 30 días antes y aparte del ciclo:
 * tiene que vencer antes de que el dominio caduque (`cuotadominio.ts`).
 */
export function renovacionDominioTick(nowMs: number): void {
  const auto = getBillingAutomation();
  if (!auto.autoGenerate) return;
  for (const { ws, cuotas } of cuentasConDominio()) {
    if (ws.billing_exempt) continue;
    try {
      facturar(ws, auto, 'borrador de la renovación del dominio', () => borradorRenovacionDominio(ws, cuotas, nowMs));
    } catch (err) {
      const prefijo = err instanceof BillingError ? 'revisar' : 'error';
      auditSystem('billing_cycle_error', `${ws.name}: [${prefijo}] ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`, { type: 'workspace', id: ws.id });
    }
  }
}

/**
 * Genera el borrador del periodo CERRADO que quede pendiente en cada cuenta (plan
 * + suscripciones + uso medido + cargos). Se crea en DRAFT y, SOLO si el operador
 * ha activado la auto-emisión, se emite (numera y bloquea): la emisión es un acto
 * legal irreversible, por eso es opt-in.
 *
 * El periodo va del ANCLA persistente (fin de lo último facturado) al último corte
 * vencido, no del día del mes. Así, cambiar el día de facturación no refactura el
 * tramo solapado, y si el servidor estuvo caído el día de cierre el ciclo se
 * recupera en el primer tick que corra, en vez de perderse para siempre.
 */
export function billingCycleTick(now: Date): void {
  const auto = getBillingAutomation();
  if (!auto.autoGenerate) return; // generación automática desactivada por el operador
  for (const ws of listWorkspaces()) {
    try {
      if (ws.status !== 'active' || ws.billing_exempt) continue;
      // Los periodos pendientes se facturan de UNO EN UNO. Si el ancla se ha
      // quedado varios meses atrás (servidor parado, cuenta suspendida, un ciclo
      // bloqueado por un error de negocio), facturar el hueco entero de una vez
      // cobraría una sola cuota por todos los meses servidos.
      for (const cycle of pendingPeriods(ws, now)) {
        // El operador eliminó su borrador con «No facturar este periodo».
        const sinFacturar = skippedBillingPeriodEnd(ws.id, cycle.start);
        if (sinFacturar !== null) {
          cerrarAncla(ws.id, { start: cycle.start, end: Math.min(sinFacturar, cycle.end) });
          // El tramo acaba a mitad del periodo (cambió el día de facturación): el resto se calcula en la pasada siguiente.
          if (sinFacturar < cycle.end) break;
          continue;
        }
        // Idempotencia sobre el ciclo YA CERRADO: un borrador creado a mitad de mes
        // (una previsión del operador) no cuenta como facturado, porque le falta el
        // consumo del resto del periodo. Se sustituye por el definitivo.
        if (invoiceExistsForCycle(ws.id, cycle.start, cycle.end)) {
          cerrarAncla(ws.id, cycle, true);
          continue;
        }
        // Solo se sustituye un borrador que generó el propio ciclo: una factura a
        // medida o una rectificativa en borrador pueden compartir `period_start` y
        // borrarlas se llevaría por delante el trabajo del operador.
        const previo = openDraftForCycle(ws.id, cycle.start);
        // `deleteInvoice` devuelve sus cargos puntuales a 'pending', así que el
        // borrador nuevo vuelve a incluirlos: no se pierde nada por el camino.
        const facturado = facturar(ws, auto, 'borrador del ciclo', () => {
          if (previo) {
            deleteInvoice(previo.id);
            repasarCobros(ws.id);
            auditSystem('invoice_draft_replaced', `${ws.name} · borrador parcial sustituido por la factura del ciclo cerrado`, { type: 'workspace', id: ws.id });
          }
          return generateCycleDraft(ws, cycle);
        });
        // Nada que facturar (sin plan, sin consumo, sin cargos): el periodo queda
        // cerrado igualmente. Si el ancla no avanzara, el hueco crecería mes a mes
        // y la previsión del ciclo en curso arrastraría periodos ya vistos.
        if (!facturado) cerrarAncla(ws.id, cycle);
      }
    } catch (err: any) {
      // Un error de negocio (moneda mezclada, dato fiscal ausente) es accionable
      // por el operador: se audita con su mensaje y NO avanza el ancla, así que el
      // periodo se reintenta en el tick siguiente una vez corregido.
      const prefijo = err instanceof BillingError ? 'revisar' : 'error';
      auditSystem('billing_cycle_error', `${ws.name}: [${prefijo}] ${(err?.message || err).toString().slice(0, 200)}`, { type: 'workspace', id: ws.id });
    }
  }
}

/** Tarea de facturación del scheduler: genera el ciclo y las renovaciones de dominio y después evalúa el impago. */
export function billingAutomationTick(now: Date): void {
  billingCycleTick(now);
  renovacionDominioTick(now.getTime());
  dunningTick(now.getTime());
  void enviarFacturasPendientes().catch(() => undefined);
}
