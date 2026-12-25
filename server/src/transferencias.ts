/**
 * Conciliación de las transferencias que llegan a la cuenta de Qonto.
 *
 * El cliente paga a nuestro IBAN con el número de la factura (o del
 * presupuesto) como concepto: es lo que le enseñan el Área de clientes, los
 * correos y el PDF. Skyway lee los ingresos de Qonto (cada 10 minutos y,
 * además, en cuanto Qonto avisa por el webhook), busca ese número en el
 * concepto y, si el importe cuadra, marca la factura como cobrada por la misma
 * vía que el «Marcar como pagada» del panel (`markIssuedInvoicePaid` /
 * `markQuotePaid`): así el alta automática y las cuotas «al cobrar» arrancan
 * igual que con un cobro registrado a mano.
 *
 * Nunca se marca nada con dudas: un importe distinto, una factura ya cobrada o
 * anulada, o un concepto que nombra varias facturas que no suman lo recibido
 * dejan un aviso crítico para que una persona decida. Un pago en varias partes
 * se marca cuando sus transferencias suman justo lo pendiente. Cada ingreso se procesa
 * una sola vez (`qonto_ingresos`, por el id del movimiento en Qonto).
 *
 * El cuerpo del webhook no se usa para conciliar: solo dispara una lectura con
 * nuestra clave. Un aviso falsificado no puede marcar nada como cobrado.
 */
import { fireAlert, fireWorkspaceAlert } from './alerts';
import { auditSystem } from './audit';
import { getBillingProfile } from './company';
import { CobroRetiradoRow, cobrosRetiradosDe } from './cobroretirado';
import { getInvoice, getSetting, listRectificationsOf, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, setSetting, transaction } from './db';
import { cuandoActivo, siActivo } from './esperavigia';
import { diaMadrid } from './fechamadrid';
import { avisarPagoRecibido, presupuestoDeFactura } from './pagorecibido';
import { QontoError, QontoMovimiento, credencialesQonto, leerIngresos } from './qonto';
import { acceptedContent, getQuote, markQuotePaid, paymentInstructions, QuoteRow } from './quotes';
import { markIssuedInvoicePaid } from './routes/billing';
import { pendienteDeFactura } from './saldofacturas';
import { InvoiceRow } from './types';
import { id, now } from './util';

/** Cada cuánto se leen los ingresos aunque no llegue ningún aviso. */
const REPASO_MS = 10 * 60_000;
/** Solape de cada lectura con la anterior: un movimiento que cambia en el límite no se pierde (la tabla evita repetirlo). */
const SOLAPE_MS = 15 * 60_000;

export type ResultadoIngreso =
  | 'cobrada'
  | 'sin_referencia'
  | 'importe_distinto'
  | 'ya_cobrada'
  | 'duplicado'
  | 'anulada'
  | 'otra_moneda';

export interface IngresoRow {
  id: string;
  qonto_id: string;
  importe_cents: number;
  moneda: string;
  referencia: string;
  ordenante: string;
  liquidado_en: number | null;
  resultado: ResultadoIngreso;
  detalle: string | null;
  /**
   * Ids de las facturas a las que corresponde el ingreso, separados por comas (el
   * del presupuesto si no tiene factura). Solo con `cobrada` están imputadas.
   */
  facturas: string | null;
  procesado_en: number;
}

// ---------- Lectura del concepto ----------

function sinAcentos(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Patrón que reconoce un número de documento («FRA-2027-0001») dentro de un
 * concepto escrito a mano: sin distinguir mayúsculas, con cualquier separador
 * (o ninguno) entre las partes y con o sin ceros a la izquierda. Los bordes
 * impiden que «FRA-2027-1» case con «FRA-2027-10» o con «XFRA-2027-1».
 */
export function patronNumero(numero: string): RegExp | null {
  const partes = sinAcentos(numero).toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  if (partes.length === 0) return null;
  // Un número de una sola parte corta («7») casaría con cualquier cifra del concepto.
  if (partes.length === 1 && partes[0].length < 4) return null;
  const cuerpo = partes
    .map((p) => (/^\d+$/.test(p) ? `0*${String(Number(p))}` : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('[^A-Z0-9]*');
  return new RegExp(`(?<![A-Z0-9])${cuerpo}(?![0-9])`);
}

/** El concepto en mayúsculas y sin acentos, como lo compara `patronNumero`. */
function conceptoNormalizado(m: Pick<QontoMovimiento, 'referencia'>): string {
  return sinAcentos(m.referencia).toUpperCase();
}

interface Objetivo {
  tipo: 'factura' | 'presupuesto';
  numero: string;
  factura: InvoiceRow | null;
  presupuesto: QuoteRow | null;
  workspaceId: string | null;
}

/** Id con el que se guarda el documento en `qonto_ingresos.facturas`: no cambia al emitir su factura. */
function claveDe(o: Objetivo): string {
  return o.factura?.id ?? o.presupuesto!.deposit_invoice_id ?? o.presupuesto!.id;
}

/**
 * Documentos que nombra el concepto: facturas emitidas, cobradas o anuladas
 * (estas dos, para avisar de un pago de más) y presupuestos aceptados, también
 * los cobrados (por lo mismo). Un presupuesto cuya factura también aparece cuenta una sola vez.
 */
export function documentosDelConcepto(m: Pick<QontoMovimiento, 'referencia'>): Objetivo[] {
  const texto = conceptoNormalizado(m);
  if (!/[0-9]/.test(texto)) return [];
  const out: Objetivo[] = [];
  const facturasVistas = new Set<string>();
  const facturas = negocioAll<InvoiceRow>("SELECT * FROM workspace_invoices WHERE number IS NOT NULL AND status IN ('issued','paid','void')");
  for (const inv of facturas) {
    const p = patronNumero(inv.number!);
    if (p && p.test(texto)) {
      out.push({ tipo: 'factura', numero: inv.number!, factura: inv, presupuesto: null, workspaceId: inv.workspace_id });
      facturasVistas.add(inv.id);
    }
  }
  const presupuestos = negocioAll<QuoteRow>("SELECT * FROM quotes WHERE status = 'accepted'");
  for (const q of presupuestos) {
    if (q.deposit_invoice_id && facturasVistas.has(q.deposit_invoice_id)) continue;
    const p = patronNumero(q.number);
    if (!p || !p.test(texto)) continue;
    // Con la factura del pago al aceptar ya emitida, se concilia la factura.
    const inv = q.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined;
    // Anulada, también si no llegó a tener número: ese dinero no tiene dónde registrarse y hay que avisar.
    if (inv && inv.status !== 'draft' && (inv.number || (inv.status === 'void' && !q.paid_at))) {
      if (facturasVistas.has(inv.id)) continue;
      out.push({ tipo: 'factura', numero: inv.number ?? q.number, factura: inv, presupuesto: null, workspaceId: inv.workspace_id });
      facturasVistas.add(inv.id);
    } else {
      out.push({ tipo: 'presupuesto', numero: q.number, factura: null, presupuesto: q, workspaceId: q.workspace_id });
    }
  }
  return out;
}

/** Lo que falta por cobrar de un documento, o null si no se puede cobrar (ya cobrado, anulado…). */
function pendienteDe(o: Objetivo): number | null {
  if (o.factura) return pendienteDeFactura(o.factura) || null;
  const pago = o.presupuesto ? paymentInstructions(o.presupuesto) : null;
  return pago && !pago.paidAt ? pago.amountCents || null : null;
}

/** Lo que se cobró de un documento ya cerrado: su total, con las rectificativas saldadas a la vez. */
function cobradoDe(o: Objetivo): number {
  if (!o.factura) return paymentInstructions(o.presupuesto!)?.amountCents ?? 0;
  const cobro = o.factura.paid_at ?? 0;
  // Un abono anterior ya rebajaba la deuda; uno posterior es una devolución. Un aumento anterior se cobró aparte.
  const saldadas = listRectificationsOf(o.factura.id).filter((r) => r.status === 'paid' && r.paid_at != null && (r.paid_at === cobro || (r.total_cents < 0 && r.paid_at < cobro)));
  return o.factura.total_cents + saldadas.reduce((s, r) => s + r.total_cents, 0);
}

/**
 * Ingresos de estos documentos que no cuadraron y siguen sin resolver. Al
 * resolver su alerta (porque se han devuelto, por ejemplo) dejan de contar: así
 * un dinero que ya no está nunca completa un pago.
 */
export function ingresosPorResolver(invoiceId: string): IngresoRow[] {
  return negocioAll<IngresoRow>(
    `SELECT * FROM qonto_ingresos i WHERE resultado = 'importe_distinto' AND (',' || facturas || ',') LIKE ?
        AND EXISTS (SELECT 1 FROM alerts a WHERE a.dedupe_key = 'qonto:qonto_importe_distinto:' || i.qonto_id AND a.resolved_at IS NULL)`,
    `%,${invoiceId},%`,
  );
}

/** Las partes anteriores de un pago hecho en varias veces: para exactamente los mismos documentos. */
function partesAnteriores(claves: string[]): IngresoRow[] {
  return ingresosPorResolver(claves[0]).filter((i) => i.facturas === claves.join(','));
}

/** ¿Llegó este dinero a la cuenta antes del día en que el banco devolvió esa transferencia? El pago nuevo siempre es posterior. */
function anteriorALaDevolucion(liquidadoEn: number | null, c: CobroRetiradoRow): boolean {
  return c.motivo === 'transferencia_devuelta' && liquidadoEn !== null && diaMadrid(liquidadoEn) < diaMadrid(c.retirado_at);
}

/**
 * Las transferencias que constan como el pago de este documento, sin las que el
 * banco devolvió, y las devoluciones cuya transferencia aún no se ha leído (Qonto
 * llevaba días sin responder y el cobro se había anotado a mano). Cada devolución
 * se lleva un solo pago: si el cliente pagó dos veces, el otro sigue contando.
 */
function transferenciasDe(clave: string): { vigentes: IngresoRow[]; sinLeer: CobroRetiradoRow[] } {
  let vigentes = negocioAll<IngresoRow>(
    "SELECT * FROM qonto_ingresos WHERE resultado IN ('cobrada', 'ya_cobrada') AND (',' || facturas || ',') LIKE ? ORDER BY procesado_en, rowid",
    `%,${clave},%`,
  );
  const sinLeer: CobroRetiradoRow[] = [];
  for (const c of cobrosRetiradosDe(clave)) {
    const leidas = vigentes.filter((i) => i.procesado_en <= c.created_at);
    const devueltas = leidas.length > 0 ? leidas : vigentes.filter((i) => anteriorALaDevolucion(i.liquidado_en, c)).slice(0, 1);
    if (devueltas.length === 0) sinLeer.push(c);
    vigentes = vigentes.filter((i) => !devueltas.includes(i));
  }
  return { vigentes, sinLeer };
}

/** ¿Consta ya otra transferencia como el pago de este documento? (Para distinguirla de un pago de más.) */
function cobradoPorOtroIngreso(clave: string, qontoId: string): boolean {
  return transferenciasDe(clave).vigentes.some((i) => i.qonto_id !== qontoId);
}

/** La devolución de esta transferencia, si ya estaba registrada al leerla: ese dinero ya no está y no puede cobrar la factura. */
function devueltaAntesDeLeerla(o: Objetivo, m: QontoMovimiento): CobroRetiradoRow | null {
  return transferenciasDe(claveDe(o)).sinLeer.find((c) => anteriorALaDevolucion(m.liquidadoEn, c)) ?? null;
}

function fmt(cents: number, moneda: string): string {
  const currency = moneda.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return (cents / 100).toFixed(2) + ' (moneda sin verificar)';
  return new Intl.NumberFormat('es-ES', { style: 'currency', currency }).format(cents / 100);
}

function guardar(m: QontoMovimiento, resultado: ResultadoIngreso, detalle: string | null, facturas: string[]): IngresoRow {
  negocioRun(
    `INSERT OR IGNORE INTO qonto_ingresos (id, qonto_id, importe_cents, moneda, referencia, ordenante, liquidado_en, resultado, detalle, facturas, procesado_en)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id('qin'),
    m.id,
    m.importeCents,
    m.moneda,
    m.referencia.slice(0, 280),
    m.ordenante.slice(0, 140),
    m.liquidadoEn,
    resultado,
    detalle ? detalle.slice(0, 500) : null,
    facturas.length ? facturas.join(',') : null,
    now(),
  );
  return negocioGet<IngresoRow>('SELECT * FROM qonto_ingresos WHERE qonto_id = ?', m.id)!;
}

/**
 * Concilia un ingreso. Idempotente: un movimiento ya procesado se devuelve tal
 * cual. Solo cuentan los ingresos completados; uno pendiente se procesará
 * cuando Qonto lo dé por completado. El cobro y su ingreso se guardan de una vez:
 * si el ingreso faltara, al releerlo parecería un cobro registrado a mano.
 */
export function conciliarIngreso(m: QontoMovimiento): IngresoRow | null {
  return transaction(() => conciliar(m));
}

function monedaDelObjetivo(o: Objetivo): string {
  const q = o.presupuesto ?? (o.factura ? presupuestoDeFactura(o.factura.id) : undefined);
  const pactada = q ? acceptedContent(q).currency.trim().toUpperCase() : '';
  const factura = o.factura ?? (q?.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined);
  const divisa = factura ? factura.currency.trim().toUpperCase() : pactada;
  return q && divisa !== pactada ? '' : divisa;
}

function conciliar(m: QontoMovimiento): IngresoRow | null {
  if (m.lado !== 'credit' || m.estado !== 'completed' || m.importeCents <= 0) return null;
  const previo = negocioGet<IngresoRow>('SELECT * FROM qonto_ingresos WHERE qonto_id = ?', m.id);
  if (previo) return previo;
  const recibido = fmt(m.importeCents, m.moneda);
  const quien = m.ordenante || 'un ordenante sin nombre';
  // Un presupuesto ya cobrado se nombra a menudo en pagos posteriores (las cuotas):
  // solo cuenta si el importe es el suyo, que es cuando puede ser un pago repetido.
  // Las instrucciones de un anticipo incompatible muestran cero. Conservar su
  // referencia para que bloquee el lote en vez de pagar solo las demás facturas.
  const objetivos = documentosDelConcepto(m).filter((o) =>
    !o.presupuesto || pendienteDe(o) !== null || cobradoDe(o) === m.importeCents || (!o.presupuesto.paid_at && !monedaDelObjetivo(o)),
  );

  if (objetivos.length === 0) {
    if (!avisarPedidoCancelado(m)) avisarSinReferencia(m);
    return guardar(m, 'sin_referencia', null, []);
  }

  const nombres = objetivos.map((o) => o.numero).join(', ');
  const claves = objetivos.map(claveDe).sort();
  const ws = objetivos.find((o) => o.workspaceId)?.workspaceId ?? null;
  const alertar = (tipo: string, titulo: string, mensaje: string, explicacion: string) => {
    const base = { severity: 'critical' as const, type: tipo, title: titulo, message: mensaje, explanation: explicacion, dedupeKey: `qonto:${tipo}:${m.id}` };
    if (ws) fireWorkspaceAlert({ ...base, workspaceId: ws });
    else fireAlert(base);
  };

  // Un ingreso solo puede liquidar documentos expresados en su propia moneda.
  // Verificar el conjunto antes de sumar importes o marcar cualquier cobro.
  const moneda = m.moneda.trim().toUpperCase();
  const monedas = objetivos.map(monedaDelObjetivo);
  if (!/^[A-Z]{3}$/.test(moneda) || monedas.some((divisa) => divisa !== moneda)) {
    const documentos = objetivos.map((o, i) => `${o.numero} (${monedas[i] || 'moneda ausente o incompatible'})`).join(', ');
    alertar(
      'qonto_otra_moneda',
      'Transferencia en otra moneda',
      `${quien} ha transferido ${recibido} con el concepto «${m.referencia}» (${documentos}).`,
      'No se ha marcado nada como cobrado. Comprueba en Qonto la moneda de todos los documentos y concilia manualmente si corresponde.',
    );
    return guardar(m, 'otra_moneda', `${moneda || 'sin moneda'} frente a ${[...new Set(monedas)].join(', ')}`, []);
  }

  const devueltas = objetivos.map((o) => devueltaAntesDeLeerla(o, m));
  if (devueltas.every((d) => d !== null) && devueltas.reduce((s, d) => s + d!.importe_cents, 0) === m.importeCents) {
    auditSystem('qonto_ingreso_ya_cobrado', `${nombres} · ${recibido} · devuelta después por el banco`);
    return guardar(m, 'ya_cobrada', `${nombres}, devuelta después por el banco`, claves);
  }

  const abiertos = objetivos.filter((o) => pendienteDe(o) !== null);
  const cerrados = objetivos.filter((o) => pendienteDe(o) === null);
  const esperado = abiertos.reduce((s, o) => s + (pendienteDe(o) ?? 0), 0);
  // Un ingreso parcial antiguo no se puede sumar en otra moneda.
  const partes = partesAnteriores(claves).filter((p) => p.moneda.trim().toUpperCase() === moneda);
  const yaRecibido = partes.reduce((s, p) => s + p.importe_cents, 0);
  // Los documentos que este ingreso deja cobrados. Nunca los que ya lo estaban.
  let imputar: Objetivo[] | null = null;

  // Algún documento ya no admite cobro: ¿es este mismo pago registrado a mano, o un pago de más?
  if (cerrados.length > 0) {
    const anulada = cerrados.find((o) => o.factura?.status === 'void');
    if (anulada) {
      alertar(
        'qonto_factura_anulada',
        'Transferencia a una factura anulada',
        `${quien} ha transferido ${recibido} con el concepto «${m.referencia}». ${anulada.factura!.number ? `La factura ${anulada.numero}` : `La factura del presupuesto ${anulada.numero}`} está anulada.`,
        'Una factura anulada no se marca como cobrada. Comprueba si el pago corresponde a la factura que la sustituyó o si procede devolverlo.',
      );
      return guardar(m, 'anulada', anulada.numero, []);
    }
    const saldada = cerrados.find((o) => o.factura?.status === 'issued');
    if (saldada) {
      alertar(
        'qonto_factura_saldada',
        'Transferencia a una factura sin importe pendiente',
        `${quien} ha transferido ${recibido} con el concepto «${m.referencia}», que nombra ${saldada.numero}. Su rectificativa ya la deja sin nada que pagar.`,
        'No se ha marcado nada como cobrado. Comprueba el ingreso en Qonto: puede corresponder a otra factura o proceder su devolución.',
      );
      return guardar(m, 'anulada', saldada.numero, []);
    }
    const otroIngreso = cerrados.find((o) => cobradoPorOtroIngreso(claveDe(o), m.id));
    const porOtraVia = cerrados.find((o) => o.factura?.payment_method && o.factura.payment_method !== 'bank_transfer');
    const duplicado = otroIngreso ?? porOtraVia;
    const cobradoAntes = cerrados.reduce((s, o) => s + cobradoDe(o), 0);

    if (abiertos.length > 0 && cerrados.every((o) => cobradoPorOtroIngreso(claveDe(o), m.id) || (o.factura?.payment_method && o.factura.payment_method !== 'bank_transfer')) && esperado === m.importeCents) {
      // Lo ya cobrado tiene su propio pago y el importe es justo el del resto.
      imputar = abiertos;
    } else if (abiertos.length > 0 && !duplicado && cobradoAntes + esperado === m.importeCents) {
      // Un solo pago para todo, con una parte ya registrada a mano (o a medias tras un corte).
      imputar = abiertos;
    } else if (duplicado) {
      alertar(
        'qonto_cobro_duplicado',
        'Posible cobro duplicado por transferencia',
        `${quien} ha transferido ${recibido} para ${duplicado.numero}, que ya estaba ${duplicado.factura ? 'cobrada' : 'cobrado'}${otroIngreso ? ' con otra transferencia' : ` por «${duplicado.factura?.payment_method}»`}.`,
        `La factura no se ha tocado.${abiertos.length > 0 ? ` Sigue pendiente ${abiertos.map((o) => o.numero).join(', ')}.` : ''} Comprueba en Qonto si procede devolver este importe.`,
      );
      return guardar(m, 'duplicado', duplicado.numero, []);
    } else if (abiertos.length === 0 && (cobradoAntes === m.importeCents || cobradoAntes === m.importeCents + yaRecibido)) {
      // Ya cobrada por transferencia y registrada a mano: es este mismo pago.
      auditSystem('qonto_ingreso_ya_cobrado', `${nombres} · ${recibido}`);
      return guardar(m, 'ya_cobrada', nombres, claves);
    } else {
      alertar(
        'qonto_importe_distinto',
        abiertos.length > 0 ? 'Transferencia para varias facturas con alguna ya cobrada' : 'Transferencia distinta del cobro registrado',
        `${quien} ha transferido ${recibido} con el concepto «${m.referencia}». Ya consta cobrado ${fmt(cobradoAntes, moneda)} de ${cerrados.map((o) => o.numero).join(', ')}${abiertos.length > 0 ? ` y sigue pendiente ${fmt(esperado, moneda)} de ${abiertos.map((o) => o.numero).join(', ')}` : ''}.`,
        'No se ha marcado nada más como cobrado. Comprueba en Qonto a qué corresponde este ingreso y registra manualmente el cobro o la devolución.',
      );
      return guardar(m, 'importe_distinto', `recibido ${m.importeCents} · pendiente ${esperado}`, claves);
    }
  }

  let completa = false;
  if (!imputar) {
    if (esperado === m.importeCents) imputar = abiertos;
    else if (partes.length > 0 && yaRecibido + m.importeCents === esperado) {
      imputar = abiertos;
      completa = true;
    }
  }
  if (!imputar) {
    alertar(
      'qonto_importe_distinto',
      'Transferencia con un importe distinto del pendiente',
      `${quien} ha transferido ${recibido} con el concepto «${m.referencia}»; ${nombres} ${objetivos.length > 1 ? 'suman' : 'es de'} ${fmt(esperado, moneda)}.${partes.length > 0 ? ` Antes ya habían llegado ${fmt(yaRecibido, moneda)}.` : ''}`,
      'No se ha marcado nada como cobrado. Si el cliente ha pagado de menos, pídele la diferencia con el mismo concepto: al recibirla se marcará como cobrada. Si ha pagado de más, registra el cobro y decide la devolución. Si devuelves este ingreso completo, marca esta alerta como resuelta: dejará de contar para el pago.',
    );
    return guardar(m, 'importe_distinto', `recibido ${m.importeCents} · pendiente ${esperado}`, claves);
  }

  const paidAt = m.liquidadoEn ?? Date.now();
  const imputadas: string[] = [];
  for (const o of imputar) {
    if (o.factura) {
      const r = markIssuedInvoicePaid(o.factura.id, 'bank_transfer', paidAt, { saldarAbonos: true });
      if (r?.status === 'paid') imputadas.push(r.id);
    } else if (o.presupuesto) {
      const q = getQuote(o.presupuesto.id);
      if (q) {
        const r = markQuotePaid(q, 'qonto', paidAt);
        imputadas.push(r.deposit_invoice_id ?? r.id);
      }
    }
  }
  // Los que ya constaban cobrados a mano entran también: este ingreso es su pago.
  if (cerrados.length > 0 && esperado !== m.importeCents) imputadas.push(...cerrados.map(claveDe));
  if (completa) {
    for (const p of partes) {
      negocioRun("UPDATE qonto_ingresos SET resultado = 'cobrada', detalle = 'pago en varias partes' WHERE id = ?", p.id);
      resolveAlertsByDedupe(`qonto:qonto_importe_distinto:${p.qonto_id}`);
    }
  }
  for (const o of imputar) {
    const q = o.presupuesto ? getQuote(o.presupuesto.id) : o.factura ? presupuestoDeFactura(o.factura.id) : undefined;
    if (q?.status === 'accepted') avisarPagoRecibido(q, 'transferencia');
  }
  auditSystem('qonto_transferencia_cobrada', `${nombres} · ${recibido}${completa ? ` (con ${partes.length} anteriores)` : ''} · ${m.id}`);
  return guardar(m, 'cobrada', completa ? 'pago en varias partes' : null, imputadas);
}

/**
 * El pago de un pedido que ya se canceló (por ejemplo, a los 30 días sin cobro):
 * ha entrado dinero y no hay nada que lo recoja, así que siempre se avisa.
 */
function avisarPedidoCancelado(m: QontoMovimiento): boolean {
  const texto = conceptoNormalizado(m);
  const cancelados = negocioAll<QuoteRow>("SELECT * FROM quotes WHERE status = 'cancelled' AND version > 0");
  const q = cancelados.find((c) => patronNumero(c.number)?.test(texto));
  if (!q) return false;
  fireAlert({
    severity: 'critical',
    type: 'quote_paid_after_cancel',
    title: `Transferencia de un pedido cancelado: ${q.number}`,
    message: `${m.ordenante || 'Un ordenante sin nombre'} ha transferido ${fmt(m.importeCents, m.moneda)} con el concepto «${m.referencia}», pero el pedido ${q.number} está cancelado.`,
    explanation: 'No se ha marcado nada como cobrado ni se ha activado ningún servicio. Acuerda con el cliente un presupuesto nuevo o la devolución del importe.',
    dedupeKey: `qonto:pedido_cancelado:${m.id}`,
  });
  return true;
}

/**
 * Un ingreso que no nombra ningún documento puede ser un cobro sin concepto, o
 * cualquier otra entrada (un ingreso de Stripe, una devolución). Solo se avisa
 * si su importe coincide con alguna factura pendiente, para que una persona lo
 * revise; el resto queda apuntado sin ruido.
 */
function avisarSinReferencia(m: QontoMovimiento): void {
  const candidatas = negocioAll<InvoiceRow>("SELECT * FROM workspace_invoices WHERE status = 'issued' AND total_cents >= ? AND upper(currency) = ?", m.importeCents, m.moneda)
    .filter((i) => pendienteDeFactura(i) === m.importeCents)
    .slice(0, 5);
  if (candidatas.length === 0) return;
  fireAlert({
    severity: 'warning',
    type: 'qonto_sin_referencia',
    title: 'Transferencia sin número de factura',
    message: `${m.ordenante || 'Un ordenante sin nombre'} ha transferido ${fmt(m.importeCents, m.moneda)} con el concepto «${m.referencia || 'sin concepto'}». Coincide con ${candidatas.map((c) => c.number).join(', ')}.`,
    explanation: 'No se ha marcado nada como cobrado: el concepto no nombra ninguna factura. Si el pago es de una de ellas, regístralo manualmente en el panel.',
    dedupeKey: `qonto:sin_referencia:${m.id}`,
  });
}

// ---------- Lectura periódica ----------

let enCurso: Promise<ResumenLectura> | null = null;
let otraVez = false;

export interface ResumenLectura {
  leidos: number;
  cobradas: number;
  error: string | null;
}

/**
 * Lee de Qonto los ingresos cambiados desde la última lectura y los concilia.
 * Una sola lectura a la vez: si llega un aviso durante una, se repite al acabar.
 */
export function sincronizarQonto(): Promise<ResumenLectura> {
  if (enCurso) {
    otraVez = true;
    return enCurso;
  }
  enCurso = (async () => {
    let resumen: ResumenLectura;
    do {
      otraVez = false;
      resumen = await leerUnaVez();
    } while (otraVez);
    return resumen;
  })().finally(() => {
    enCurso = null;
  });
  return enCurso;
}

async function leerUnaVez(): Promise<ResumenLectura> {
  const cred = credencialesQonto();
  const cuenta = getSetting('qontoBankAccountId');
  if (!cred || !cuenta) return { leidos: 0, cobradas: 0, error: null };
  const cursor = Number(getSetting('qontoCursor') ?? '') || Date.now();
  try {
    const movimientos = await leerIngresos(cred, cuenta, cursor - SOLAPE_MS);
    let cobradas = 0;
    let ultimo = cursor;
    // Tras un ingreso que falla, la posición de lectura ya no avanza: la próxima
    // lectura vuelve a pasar por él (los ya procesados no se repiten).
    let atascado = false;
    for (const m of movimientos) {
      try {
        // Un movimiento releído devuelve su fila de antes: solo cuenta la primera vez.
        const nuevo = !negocioGet('SELECT 1 FROM qonto_ingresos WHERE qonto_id = ?', m.id);
        const r = conciliarIngreso(m);
        if (nuevo && r?.resultado === 'cobrada') cobradas++;
      } catch (err) {
        auditSystem('qonto_ingreso_error', `${m.id} · ${err instanceof Error ? err.message.slice(0, 200) : 'error'}`);
        atascado = true;
        continue;
      }
      if (!atascado && m.actualizadoEn && m.actualizadoEn > ultimo) ultimo = m.actualizadoEn;
    }
    setSetting('qontoCursor', String(ultimo));
    // Con un ingreso sin procesar, la lectura no está completa y no cuenta como tal.
    if (!atascado) {
      setSetting('qontoUltimaLectura', String(Date.now()));
      leidoDesdeArranque = true;
    }
    setSetting('qontoUltimoError', null);
    return { leidos: movimientos.length, cobradas, error: null };
  } catch (err) {
    const msg = err instanceof QontoError ? err.message : 'No se han podido leer los movimientos de Qonto.';
    const anterior = getSetting('qontoUltimoError');
    setSetting('qontoUltimoError', msg);
    if (!anterior) {
      fireAlert({
        severity: 'warning',
        type: 'qonto_lectura_fallida',
        title: 'No se pueden leer los ingresos de Qonto',
        message: msg,
        explanation: 'Las transferencias no se están conciliando automáticamente. Revisa la conexión en Contabilidad → Ajustes → Transferencias con Qonto.',
        dedupeKey: 'qonto:lectura',
      });
    }
    return { leidos: 0, cobradas: 0, error: msg };
  }
}

/** Sin una lectura completa en este tiempo, algo falla y una persona tiene que mirarlo. */
const LECTURA_AL_DIA_MS = 86_400_000;
/** Lo que vale una lectura para decidir un corte: se lee cada diez minutos. */
const LECTURA_RECIENTE_MS = 15 * 60_000;
/** Lo leído antes de una parada no dice si el cliente pagó mientras duraba (A-48): solo cuenta lo de este arranque. */
let leidoDesdeArranque = false;

/**
 * ¿Se sabe qué transferencias han entrado? Sin Qonto configurado, sí: los cobros
 * se marcan a mano. Se mira lo configurado y no `qontoConectado()`, porque una
 * clave que no se puede descifrar también deja de leer.
 */
export function transferenciasAlDia(now = Date.now()): boolean {
  if (!qontoConfigurado()) return true;
  return now - ultimaLectura() <= LECTURA_AL_DIA_MS;
}

/** ¿Se acaba de leer el banco? Lo que se exige antes de reclamar o de cortar. */
export const transferenciasRecientes = (now = Date.now()): boolean => !qontoConfigurado() || (leidoDesdeArranque && now - ultimaLectura() <= LECTURA_RECIENTE_MS);

const ultimaLectura = (): number => Number(getSetting('qontoUltimaLectura') ?? '');
const qontoConfigurado = (): boolean => !!getSetting('qontoLogin') && !!getSetting('qontoBankAccountId');

/** Como recién arrancado: solo para las pruebas. */
export function olvidarLecturaParaPruebas(): void {
  leidoDesdeArranque = false;
}

/** El webhook de Qonto avisa de un movimiento: se lee en segundo plano (Qonto espera la respuesta solo 1 s). */
export function programarLecturaQonto(): void {
  setImmediate(() => void sincronizarQonto().catch(() => undefined));
}

export function iniciarRepasoQonto(): void {
  // Ya al arrancar: lo que entró con el servidor parado se cobra sin esperar diez minutos.
  cuandoActivo(() => sincronizarQonto().catch(() => undefined));
  setInterval(() => void siActivo(() => sincronizarQonto()).catch(() => undefined), REPASO_MS).unref();
}

/** Los últimos ingresos procesados, para la pantalla de ajustes. */
export function ultimosIngresos(limite = 20): (IngresoRow & { numeros: string | null })[] {
  const filas = negocioAll<IngresoRow>('SELECT * FROM qonto_ingresos ORDER BY procesado_en DESC, rowid DESC LIMIT ?', limite);
  return filas.map((f) => ({
    ...f,
    numeros: f.facturas
      ? f.facturas
          .split(',')
          .map((x) => getInvoice(x)?.number ?? null)
          .filter(Boolean)
          .join(', ') || null
      : null,
  }));
}

/** Lo que el panel avisa: el IBAN de las facturas no es el de la cuenta de Qonto que se lee. */
export function ibanDistintoDeQonto(): boolean {
  const qonto = (getSetting('qontoIban') ?? '').replace(/\s+/g, '').toUpperCase();
  const facturas = getBillingProfile().iban.replace(/\s+/g, '').toUpperCase();
  // Un IBAN enmascarado («ES76 **** …») no se puede comparar.
  if (!qonto || qonto.includes('*') || !facturas) return false;
  return qonto !== facturas;
}
