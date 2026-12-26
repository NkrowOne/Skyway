/**
 * Cobro automático de las renovaciones anuales y de las facturas del mes, con la
 * tarjeta guardada o por domiciliación.
 *
 * Una factura se intenta cobrar una sola vez. Antes de hablar con Stripe se guarda
 * la fila de `cobros_tarjeta` (una por factura) y se marca el cobro en curso, así
 * que un reinicio a mitad nunca cobra dos veces: al volver se pregunta a Stripe por
 * ese intento y, solo si no lo tiene, se repite con su misma clave de idempotencia.
 *
 * Si el banco pide confirmarlo o lo rechaza, no se insiste: el cliente recibe un
 * correo y paga él, con el enlace o por transferencia.
 */
import { fireWorkspaceAlert } from './alerts';
import { auditSystem } from './audit';
import { importeAviso } from './avisorenovacion';
import { buzonDeClientes, correoSinAtender } from './captacionrespuestas';
import { fechaCorreo, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { lecturaDeCobros, pagoPorConfirmar } from './cobroporconfirmar';
import { esFacturaDelMes, suspendidaPorImpago } from './cargocuota';
import { direccionDeAviso } from './direccionaviso';
import { CobroTarjetaRow, cobroDeFactura, cobroPrevisto } from './cobroprevisto';
import { getBillingProfile, getStripeKeyMode, getStripeSecretKey } from './company';
import { mailReady } from './correo';
import { getInvoice, getWorkspace, listUnpaidIssuedInvoices, negocioAll, negocioRun, resolveAlertsByDedupe, transaction, updateInvoice } from './db';
import { cerrarEnlaceParaCobrar, conciliarCobroStripe } from './routes/billing';
import { pendienteDeFactura } from './saldofacturas';
import { CobroDeStripe, buscarCobroGuardado, cobrarTarjetaGuardada } from './stripe';
import { TipoPago, esDomiciliacion, getTarjeta, nombreTarjeta, retirarDomiciliacionDevuelta, retirarTarjeta, tarjetaActiva } from './tarjetaguardada';
import { ingresosPorResolver } from './transferencias';
import type { InvoiceRow } from './types';
import { id as newId } from './util';

const HORA = 3_600_000;
const DAY = 86_400_000;
/** Un adeudo SEPA tarda unos seis días hábiles en confirmarse. */
const AVISAR_ATASCO_DIAS: Record<TipoPago, number> = { card: 3, sepa_debit: 14 };
const MAX_INTENTOS_CORREO = 24;
/** Lo que vale una lectura del buzón de clientes. Se lee cada pocos minutos. */
const BUZON_LEIDO_MS = 2 * HORA;

const claveAlerta = (cobro: Pick<CobroTarjetaRow, 'invoice_id'>): string => `cobro_tarjeta:${cobro.invoice_id}`;

function alertar(cobro: Pick<CobroTarjetaRow, 'invoice_id' | 'workspace_id'>, title: string, message: string, explanation: string): void {
  fireWorkspaceAlert({ severity: 'warning', workspaceId: cobro.workspace_id, type: 'stripe_cobro_tarjeta', title, message, explanation, dedupeKey: claveAlerta(cobro) });
}

/** «La renovación 2027-0012» o, si es la del mes, «La factura 2027-0012». */
const queEs = (inv: InvoiceRow, conCuota: boolean): string => `${conCuota && esFacturaDelMes(inv) ? 'La factura' : 'La renovación'} ${inv.number ?? inv.id}`;

const nombreDe = (inv: InvoiceRow | undefined, id: string): string => inv?.number ?? id;

/** Anota que no se cobrará con la tarjeta y, salvo con una baja de por medio, que hay que decírselo al cliente. */
function anotarRetenido(inv: InvoiceRow, motivo: string, avisarle = true): void {
  const t = Date.now();
  const nueva = negocioRun(
    `INSERT OR IGNORE INTO cobros_tarjeta (id, invoice_id, workspace_id, tarjeta_id, estado, importe_cents, currency, motivo, cliente_por_avisar, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'retenido', ?, ?, ?, ?, ?, ?)`,
    newId('ctar'),
    inv.id,
    inv.workspace_id,
    tarjetaActiva(inv.workspace_id)?.id ?? null,
    pendienteDeFactura(inv),
    inv.currency,
    motivo,
    Number(avisarle),
    t,
    t,
  );
  if (nueva === 1) auditSystem('card_charge_held', `${nombreDe(inv, inv.id)} · ${motivo}`, { type: 'invoice', id: inv.id });
}

/**
 * El cliente quita su tarjeta. Las facturas que ya le decían que se cobrarían con
 * ella pasan a pagarse con el enlace, y se le avisa por correo.
 */
export function quitarTarjetaDelCliente(workspaceId: string): boolean {
  return transaction(() => {
    for (const inv of listUnpaidIssuedInvoices()) {
      if (inv.workspace_id === workspaceId && cobroPrevisto(inv)?.estado === 'previsto') anotarRetenido(inv, 'tarjeta_quitada');
    }
    return retirarTarjeta(workspaceId, 'cliente');
  });
}

/**
 * Por qué hay que esperar antes de cobrar, o null: dinero que quizá ya ha llegado, o un
 * correo del cliente sin leer, que puede ser una baja. Se mira otra vez en cada pasada; a
 * los 15 días de la fecha avisada deja de poder cobrarse (`cobroPrevisto`). La sesión de
 * pago de la propia factura no cuenta: la cierra quien cobra.
 */
function motivoDeEspera(inv: InvoiceRow, ahora: number): string | null {
  const f = { ...inv, stripe_session_id: null, stripe_pending_session: null };
  const pago = pagoPorConfirmar([f], ahora);
  if (pago) return pago;
  // También una de menos: con la tarjeta se cobraría otra vez esa parte.
  if (ingresosPorResolver(inv.id).length > 0) return 'se ha recibido una transferencia para esta factura que está sin resolver';
  if (lecturaDeCobros([f], ahora) !== 'reciente') return 'falta consultar los últimos ingresos bancarios';
  if (correoSinAtender(inv.workspace_id)) return 'hay un correo del cliente sin atender que puede solicitar la baja';
  const buzon = buzonDeClientes();
  if (!buzon?.leidoAt || buzon.error || ahora - buzon.leidoAt > BUZON_LEIDO_MS) return 'el buzón en el que contestan los clientes no se está leyendo';
  return null;
}

function aplicar(cobro: CobroTarjetaRow, r: CobroDeStripe): void {
  const inv = getInvoice(cobro.invoice_id);
  const numero = nombreDe(inv, cobro.invoice_id);
  const objetivo = { type: 'invoice', id: cobro.invoice_id };
  const cerrar = (estado: CobroTarjetaRow['estado'], pi: string | null, motivo: string | null, avisar: boolean): boolean =>
    negocioRun(
      "UPDATE cobros_tarjeta SET estado = ?, payment_intent_id = COALESCE(?, payment_intent_id), motivo = ?, cliente_por_avisar = ?, updated_at = ? WHERE id = ? AND estado = 'en_curso'",
      estado,
      pi,
      motivo,
      Number(avisar),
      Date.now(),
      cobro.id,
    ) === 1;
  const soltarFactura = (): void => {
    if (getInvoice(cobro.invoice_id)?.stripe_pending_session === cobro.id) updateInvoice(cobro.invoice_id, { stripe_pending_session: null });
  };

  switch (r.estado) {
    case 'cobrado':
      transaction(() => {
        if (!cerrar('cobrado', r.id, null, false)) return;
        soltarFactura();
        // La misma conciliación que un pago con el enlace: comprueba importe y moneda, y avisa si no cuadran.
        conciliarCobroStripe({ id: r.id, metadata: { invoiceId: cobro.invoice_id }, amount_total: r.importe, currency: r.moneda });
        auditSystem('card_charged', `${numero} · ${r.id}`, objetivo);
        resolveAlertsByDedupe(claveAlerta(cobro));
      });
      return;
    case 'confirmar':
    case 'rechazado':
      transaction(() => {
        const pagada = getInvoice(cobro.invoice_id)?.status !== 'issued';
        if (!cerrar(r.estado, r.id, r.motivo, !pagada)) return;
        soltarFactura();
        if (r.estado === 'rechazado') retirarDomiciliacionDevuelta(cobro.tarjeta_id);
        auditSystem('card_charge_failed', `${numero} · ${r.motivo}`, objetivo);
        resolveAlertsByDedupe(claveAlerta(cobro));
      });
      return;
    case 'sin_pedir':
      // Stripe no ha llegado a tramitarlo: se vuelve a intentar cuando la clave valga.
      transaction(() => {
        negocioRun("DELETE FROM cobros_tarjeta WHERE id = ? AND estado = 'en_curso'", cobro.id);
        soltarFactura();
      });
      alertar(cobro, `No se ha podido cobrar la factura ${numero}`, r.motivo, 'No se ha cobrado nada. Revisa la clave de Stripe en Contabilidad → Ajustes: el cobro se repite automáticamente.');
      return;
    case 'en_curso':
      negocioRun('UPDATE cobros_tarjeta SET payment_intent_id = ?, updated_at = ? WHERE id = ?', r.id, Date.now(), cobro.id);
      break;
    case 'incierto':
      negocioRun('UPDATE cobros_tarjeta SET motivo = ?, updated_at = ? WHERE id = ?', r.motivo, Date.now(), cobro.id);
      break;
  }
  const dias = AVISAR_ATASCO_DIAS[(cobro.tarjeta_id && getTarjeta(cobro.tarjeta_id)?.tipo) || 'card'];
  if (Date.now() - cobro.created_at > dias * DAY) {
    alertar(cobro, `Cobro sin confirmar de la factura ${numero}`, `El cobro lleva más de ${dias} días sin resolverse. Motivo: ${r.estado === 'incierto' ? r.motivo.replace(/\.$/, '') : 'Stripe lo está tramitando'}.`, 'Compruébalo en el panel de Stripe. Mientras tanto no se ofrece otro pago con tarjeta, para no cobrar dos veces.');
  }
}

async function pedir(secret: string, cobro: CobroTarjetaRow, inv: InvoiceRow): Promise<void> {
  const t = cobro.tarjeta_id ? getTarjeta(cobro.tarjeta_id) : null;
  if (!t?.payment_method_id) return aplicar(cobro, { estado: 'rechazado', id: null, motivo: 'tarjeta_quitada' });
  aplicar(
    cobro,
    await cobrarTarjetaGuardada(secret, {
      cobroId: cobro.id,
      invoiceId: inv.id,
      invoiceNumber: nombreDe(inv, inv.id),
      customer: t.customer_id,
      paymentMethodId: t.payment_method_id,
      tipo: t.tipo,
      amountCents: cobro.importe_cents,
      currency: cobro.currency,
    }),
  );
}

/** Un cobro que quedó sin respuesta: primero se pregunta; solo se repite si Stripe no lo tiene. */
async function retomar(secret: string, cobro: CobroTarjetaRow): Promise<void> {
  const t = cobro.tarjeta_id ? getTarjeta(cobro.tarjeta_id) : null;
  if (!t || t.modo !== getStripeKeyMode()) return aplicar(cobro, { estado: 'incierto', motivo: 'La clave de Stripe ha cambiado de modo.' });
  let r: CobroDeStripe | null;
  try {
    r = await buscarCobroGuardado(secret, { cobroId: cobro.id, customer: t.customer_id, desdeMs: cobro.created_at });
  } catch (err) {
    return aplicar(cobro, { estado: 'incierto', motivo: err instanceof Error ? err.message.slice(0, 200) : 'error' });
  }
  if (r) return aplicar(cobro, r);
  // Stripe no lo tiene. Mientras contestaba ha podido cambiar todo: se comprueba otra vez, como la primera.
  const inv = getInvoice(cobro.invoice_id);
  const p = inv ? cobroPrevisto(inv, Date.now(), cobro) : null;
  if (!inv || p?.estado !== 'previsto' || p.tarjeta.id !== cobro.tarjeta_id || pendienteDeFactura(inv) !== cobro.importe_cents) {
    // Nunca se llegó a cobrar y ya no procede.
    transaction(() => {
      const porPagar = !!inv && inv.status === 'issued' && pendienteDeFactura(inv) > 0;
      const baja = p?.estado === 'retenido' && p.baja;
      const motivo = p?.estado === 'retenido' ? p.motivo : getTarjeta(t.id)?.estado === 'activa' ? 'la factura ha cambiado' : getTarjeta(t.id)?.retirada_por === 'cliente' ? 'tarjeta_quitada' : 'la forma de pago ya no está guardada';
      negocioRun(
        "UPDATE cobros_tarjeta SET estado = ?, motivo = ?, cliente_por_avisar = ?, updated_at = ? WHERE id = ? AND estado = 'en_curso'",
        porPagar ? 'retenido' : 'anulado',
        motivo,
        Number(porPagar && !baja && !inv.transfer_notified_at),
        Date.now(),
        cobro.id,
      );
      if (inv?.stripe_pending_session === cobro.id) updateInvoice(inv.id, { stripe_pending_session: null });
    });
    return;
  }
  const espera = motivoDeEspera(inv, Date.now());
  if (espera) return aplicar(cobro, { estado: 'incierto', motivo: espera });
  await pedir(secret, cobro, inv);
}

async function cobrar(secret: string, id: string, ahora: number): Promise<void> {
  // Un enlace abierto permitiría pagar a la vez que se cobra. La lista se leyó antes de otros cobros: se relee.
  const inicial = getInvoice(id);
  if (!inicial) return;
  const espera = motivoDeEspera(inicial, ahora);
  if (espera) {
    const p = cobroPrevisto(inicial, ahora);
    // Una lectura que llega en la pasada siguiente no se avisa.
    if (p?.estado === 'previsto' && ahora - p.at > DAY) alertar({ invoice_id: id, workspace_id: inicial.workspace_id }, `${queEs(inicial, !!p.tarjeta.cuota)}: cobro pendiente`, `Motivo: ${espera}.`, 'No se ha cobrado nada. Se cobra al resolverlo y, si pasan 15 días desde la fecha avisada, ya no se cobra automáticamente.');
    return;
  }
  if (!(await cerrarEnlaceParaCobrar(inicial))) return;
  const cobro = transaction((): CobroTarjetaRow | null => {
    const inv = getInvoice(id);
    const p = inv ? cobroPrevisto(inv, ahora) : null;
    if (!inv || p?.estado !== 'previsto' || p.at > ahora) return null;
    // Mientras se cerraba ese enlace se ha creado otro: sigue abierto. Se intenta en la próxima pasada.
    if (inv.stripe_session_id !== inicial.stripe_session_id) return null;
    if (motivoDeEspera(inv, Date.now())) return null;
    const cobroId = newId('ctar');
    const t = Date.now();
    negocioRun(
      `INSERT INTO cobros_tarjeta (id, invoice_id, workspace_id, tarjeta_id, estado, importe_cents, currency, created_at, updated_at) VALUES (?, ?, ?, ?, 'en_curso', ?, ?, ?, ?)`,
      cobroId,
      inv.id,
      inv.workspace_id,
      p.tarjeta.id,
      pendienteDeFactura(inv),
      inv.currency,
      t,
      t,
    );
    updateInvoice(inv.id, { stripe_pending_session: cobroId, stripe_session_id: null, stripe_url: null });
    return cobroDeFactura(inv.id);
  });
  if (cobro) await pedir(secret, cobro, getInvoice(id)!);
}

/** El correo al cliente cuando el cobro automático no ha salido. */
export function textoCobroFallido(c: Pick<CobroTarjetaRow, 'estado' | 'motivo'>, d: { numero: string; importe: string; tarjeta: string | null; vence: string; delMes?: boolean; domiciliacion?: boolean }): { subject: string; paragraphs: string[] } {
  const asunto = d.delMes ? `factura ${d.numero}` : `tu renovación: factura ${d.numero}`;
  const en = d.tarjeta ? ` en ${d.tarjeta}` : '';
  const pagar = `Puedes pagarla${d.vence ? ` hasta el ${d.vence}` : ''} desde tu Área de clientes, con tarjeta o por transferencia.`;
  if (c.estado === 'confirmar') {
    return { subject: `Confirma el pago de ${d.delMes ? 'la ' : ''}${asunto}`, paragraphs: [`Tu banco solicita que confirmes el pago de ${d.importe}${en}. La factura ${d.numero} sigue pendiente de cobro.`, `${pagar} El banco solicitará la confirmación al pagar.`] };
  }
  if (c.estado === 'rechazado') {
    return { subject: `No se ha podido cobrar ${d.delMes ? 'la ' : ''}${asunto}`, paragraphs: [`Tu banco no ha aceptado el cobro de ${d.importe}${en}, por la factura ${d.numero}.`, `${pagar} No volveremos a intentar el cobro de esta factura ${d.domiciliacion ? 'por domiciliación' : 'en tu tarjeta'}.`] };
  }
  return {
    subject: `Factura ${d.numero}: pago pendiente`,
    paragraphs: [c.motivo === 'tarjeta_quitada' ? `${d.domiciliacion ? 'Has anulado la domiciliación' : 'Has eliminado tu tarjeta'}. La factura ${d.numero}, de ${d.importe}, no se cobrará automáticamente.` : `La factura ${d.numero}, de ${d.importe}, no se cobrará automáticamente ${d.domiciliacion ? 'en tu cuenta bancaria' : 'en tu tarjeta'}.`, pagar],
  };
}

async function avisarCliente(c: CobroTarjetaRow): Promise<void> {
  const inv = getInvoice(c.invoice_id);
  const ws = getWorkspace(c.workspace_id);
  const destino = ((ws && suspendidaPorImpago(ws.id) && (await direccionDeAviso(ws)).correo) || ws?.billing_email)?.trim();
  if (!inv || inv.status !== 'issued' || pendienteDeFactura(inv) <= 0) {
    negocioRun('UPDATE cobros_tarjeta SET cliente_por_avisar = 0 WHERE id = ?', c.id);
    return;
  }
  if (!ws || !destino || !mailReady()) {
    alertar(c, `Falta avisar a ${ws?.name ?? 'un cliente'} de que una factura no se ha cobrado`, destino ? 'No hay correo saliente configurado.' : 'La cuenta no tiene correo de facturación.', 'La factura sigue pendiente y no se ha informado al cliente.');
    return;
  }
  // Uno cada hora, y nunca dos a la vez: se apunta antes de enviarlo.
  if (negocioRun('UPDATE cobros_tarjeta SET cliente_intentos = cliente_intentos + 1, updated_at = ? WHERE id = ? AND cliente_intentos = ? AND (cliente_intentos = 0 OR updated_at < ?)', Date.now(), c.id, c.cliente_intentos, Date.now() - HORA) !== 1) return;
  const tarjeta = c.tarjeta_id ? getTarjeta(c.tarjeta_id) : null;
  const vence = Math.max(inv.due_at ?? 0, Date.now() + 7 * DAY);
  const texto = textoCobroFallido(c, { numero: nombreDe(inv, inv.id), importe: importeAviso(pendienteDeFactura(inv), inv.currency), tarjeta: tarjeta?.ultimos4 ? nombreTarjeta(tarjeta) : null, vence: fechaCorreo(vence), delMes: !!tarjeta?.cuota && esFacturaDelMes(inv), domiciliacion: !!tarjeta && esDomiciliacion(tarjeta) });
  const base = portalPublicUrl();
  const r = await sendBrandMail({
    to: destino,
    kind: 'card_charge_failed',
    workspaceId: ws.id,
    replyTo: getBillingProfile().email || undefined,
    subject: texto.subject,
    label: 'Pago',
    preheader: texto.paragraphs[0],
    heading: texto.subject,
    paragraphs: [saludoCorreo(ws.contact_name || ws.name), ...texto.paragraphs],
    action: base ? { label: 'Pagar la factura', url: `${base}/clientes/facturas` } : undefined,
    idempotencyKey: `cobro-tarjeta:${c.id}`,
    // Sin esto, el envío no dice si se quedó sin confirmar.
    antesDeEnviar: () => void negocioRun('UPDATE cobros_tarjeta SET updated_at = ? WHERE id = ?', Date.now(), c.id),
  });
  // Sin confirmar no se repite: mejor uno de menos que dos.
  if (!r.ok && r.incierto) alertar(c, `Correo sin confirmar a ${ws.name}`, 'No consta que el correo que informa de que la factura no se ha cobrado se haya enviado.', 'Compruébalo en el registro de correos. No se envía otra vez.');
  const fin = r.ok || r.incierto || c.cliente_intentos + 1 >= MAX_INTENTOS_CORREO;
  if (fin) negocioRun('UPDATE cobros_tarjeta SET cliente_por_avisar = 0, cliente_avisado_at = ? WHERE id = ?', r.ok ? Date.now() : null, c.id);
}

let enMarcha = false;
/** Cobra lo que toca hoy, retoma lo que quedó a medias y avisa de lo que no ha salido. Nunca lanza ni se solapa. */
export async function cobrosTarjetaTick(ahora = Date.now()): Promise<void> {
  if (enMarcha) return;
  enMarcha = true;
  const aislar = async (invoiceId: string, tarea: () => Promise<void>): Promise<void> => {
    try {
      await tarea();
    } catch (err) {
      auditSystem('card_charge_error', `${invoiceId}: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`, { type: 'invoice', id: invoiceId });
    }
  };
  try {
    const secret = getStripeSecretKey();
    if (secret) {
      for (const c of negocioAll<CobroTarjetaRow>("SELECT * FROM cobros_tarjeta WHERE estado = 'en_curso' ORDER BY created_at")) await aislar(c.invoice_id, () => retomar(secret, c));
    }
    for (const inv of listUnpaidIssuedInvoices()) {
      const p = cobroPrevisto(inv, ahora);
      if (p?.estado === 'retenido') {
        await aislar(inv.id, async () => {
          anotarRetenido(inv, p.motivo, !p.baja);
          alertar({ invoice_id: inv.id, workspace_id: inv.workspace_id }, `${queEs(inv, !!tarjetaActiva(inv.workspace_id)?.cuota)} no se cobra automáticamente`, `Motivo: ${p.motivo}.`, p.baja ? 'No se envía ningún correo al cliente. Anula la factura si no procede o acuerda con el cliente la forma de pago.' : 'Se avisa al cliente por correo para que la pague con el enlace o por transferencia.');
        });
      } else if (secret && p && p.at <= ahora) await aislar(inv.id, () => cobrar(secret, inv.id, ahora));
    }
    for (const c of negocioAll<CobroTarjetaRow>('SELECT * FROM cobros_tarjeta WHERE cliente_por_avisar = 1')) await aislar(c.invoice_id, () => avisarCliente(c));
  } finally {
    enMarcha = false;
  }
}
