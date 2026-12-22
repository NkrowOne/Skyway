/**
 * Renovaciones anuales (Pack Arranque y cualquier cuota anual).
 *
 * Una cuota anual es una suscripción `interval = 'yearly'`: el ciclo la factura
 * entera en el periodo que contiene cada aniversario de su alta
 * (`anualidadDelCiclo` en `cuotaanual.ts`). De ahí salen las dos cosas que
 * hace este módulo:
 *
 * 1. Recordatorio al cliente, 30 y 7 días antes de cada aniversario, con lo que
 *    se renueva, el importe y dónde pagarlo. Solo con `billing.emailOnRenewal`
 *    (apagado por defecto: es un correo a un tercero). Cada recordatorio sale
 *    una vez: `recordatorios_renovacion` lleva una fila por cuenta, fecha y aviso.
 * 2. Renovación del dominio comprado por Nubimio (`registros_dominio`) SOLO tras
 *    cobrar. La renovación automática del registrador se apaga donde la API lo
 *    permite (Dondominio); cuando la factura de la renovación consta pagada, se
 *    renueva un año por la API, una sola vez por caducidad
 *    (`renovaciones_dominio`, con la fila escrita antes de pedirla). Sin cobro,
 *    no se renueva nada y se avisa a la administración para que decida.
 *    Cloudflare no permite renovar a demanda: sus dominios conservan la
 *    renovación automática y el aviso dice cómo apagarla si no se cobra.
 *
 * Nada de aquí lanza fuera del ciclo: cada cuenta y cada dominio van aislados.
 */
import { auditSystem } from './audit';
import { fireWorkspaceAlert } from './alerts';
import { getBillingAutomation } from './billingsettings';
import { brandName, fechaCorreo, notifyAdmin, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { getBillingProfile } from './company';
import { aniversario, primeraRenovacion } from './cuotaanual';
import { cuotaDelDominio, cuotasDeDominio, dominiosPorCuota, estaIncluida, facturaDeAnualidad, nombraDominio, terminacion } from './cuotadominio';
import { mailReady } from './correo';
import { RecomendacionRow, descuentoAplicable, esRenovacionConPremio, premioPendiente } from './recomendaciones';
import { skywayPublicUrl } from './sso';
import { getInvoice, getWorkspace, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, updateSubscription } from './db';
import { RegistradorError, asegurarNameservers, caducidadEnRegistrador, desactivarRenovacionAutomatica, renovarEnRegistrador, vigenciaEnRegistrador } from './registrador';
import { id as newId, safeParse } from './util';

const DAY = 86_400_000;

/** Desde cuántos días antes de caducar se puede renovar el dominio si ya está cobrado. */
export const VENTANA_RENOVAR_DIAS = 90;
/** Días antes de caducar en los que se avisa a la administración si la renovación no está cobrada. */
export const AVISO_SIN_COBRO_DIAS = 15;
/** Días tras la caducidad en los que todavía se renueva si llega el pago (periodo de gracia del registro). */
export const GRACIA_TRAS_CADUCAR_DIAS = 30;
/** Reintentos de un recordatorio que no ha salido. */
const MAX_INTENTOS_RECORDATORIO = 5;

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

/** Mismo día y mes, un año después, en UTC (la caducidad de un dominio). */
function unAnoDespues(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear() + 1, d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes());
}

function fechaLocal(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

function fechaUtc(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
}

function importe(cents: number, currency: string): string {
  const abs = Math.abs(cents);
  const entero = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${cents < 0 ? '-' : ''}${entero},${String(abs % 100).padStart(2, '0')}\u00a0${currency.toUpperCase() === 'EUR' ? '€' : currency}`;
}

function errorTexto(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

// ---------------------------------------------------------------------------
// 1. Recordatorio de la renovación al cliente
// ---------------------------------------------------------------------------

interface CuotaAnual {
  id: string;
  workspace_id: string;
  product_id: string;
  qty: number;
  unit_cents: number | null;
  currency: string;
  started_at: number;
  created_at: number;
  producto: string;
  price_cents: number;
  tax_rate: number;
  tax_exempt: number;
  es_dominio: number;
}

export interface Renovacion {
  workspaceId: string;
  /** Aniversario (medianoche local) en que se factura la cuota. */
  venceMs: number;
  conceptos: string[];
  baseCents: number;
  totalCents: number;
  currency: string;
  /** Lleva la cuota de un dominio, con su propia factura: si ya está emitida o aún no. */
  facturaDominio?: 'pendiente' | 'emitida';
  /** Dominio que se renueva, si se sabe cuál es. */
  dominio?: { dominio: string; expiraMs: number | null } | null;
  /** Descuento por recomendación, sin IVA (ya restado de los importes). */
  descuentoCents?: number;
  /** Lleva algo más que dominios. */
  otrosServicios?: boolean;
}

function cuotasAnuales(workspaceId?: string): CuotaAnual[] {
  return negocioAll<CuotaAnual>(
    `SELECT s.id, s.workspace_id, s.product_id, s.qty, s.unit_cents, s.currency, s.started_at, s.created_at,
            p.name AS producto, p.price_cents, p.tax_rate, p.tax_exempt,
            json_extract(p.provision, '$.kind') = 'domain' AS es_dominio
     FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
     WHERE s.interval = 'yearly' AND s.status = 'active'${workspaceId ? ' AND s.workspace_id = ?' : ''}
     ORDER BY s.workspace_id, s.started_at`,
    ...(workspaceId ? [workspaceId] : []),
  );
}

/**
 * Próxima renovación de cada cuenta con cuotas anuales activas, agrupando las
 * que caen el mismo día (un correo por fecha, no uno por línea). El importe es
 * el previsto: el precio pactado (o el de tarifa con el descuento de la cuenta)
 * más su IVA; la factura del ciclo es la que manda. Un dominio ya pagado, o
 * incluido en un plan, no se recuerda.
 */
export function proximasRenovaciones(nowMs: number, workspaceId?: string): Renovacion[] {
  const grupos = new Map<string, Renovacion>();
  const descuentos = new Map<string, number>();
  const premios = new Map<string, RecomendacionRow | null>();
  for (const c of cuotasAnuales(workspaceId)) {
    let vence = 0;
    for (let k: number = primeraRenovacion(c); k < 200; k++) {
      vence = aniversario(c.started_at, k);
      if (vence > nowMs) break;
    }
    if (vence <= nowMs) continue;
    if (!descuentos.has(c.workspace_id)) {
      const ws = getWorkspace(c.workspace_id);
      descuentos.set(c.workspace_id, ws?.discount_pct ?? 0);
    }
    // Un precio pactado ya lleva su descuento; el de tarifa recibe el de la cuenta (como en la factura).
    const unidad = c.unit_cents ?? Math.round(c.price_cents * (1 - (descuentos.get(c.workspace_id) ?? 0) / 100));
    // El descuento por recomendación se gasta en la primera renovación, como en la factura.
    if (!premios.has(c.workspace_id)) premios.set(c.workspace_id, premioPendiente(c.workspace_id));
    const bruto = Math.round(unidad * c.qty);
    const descuento = esRenovacionConPremio(c, vence) ? descuentoAplicable(premios.get(c.workspace_id) ?? null, bruto) : 0;
    if (descuento) premios.set(c.workspace_id, null);
    const base = bruto - descuento;
    const iva = c.tax_exempt ? 0 : Math.round((base * c.tax_rate) / 100);
    const clave = `${c.workspace_id}:${vence}`;
    const factura = c.es_dominio ? facturaDeAnualidad(c.workspace_id, c.id, vence) : null;
    if (c.es_dominio && (base === 0 || factura?.status === 'paid')) continue;
    const g: Renovacion = grupos.get(clave) ?? { workspaceId: c.workspace_id, venceMs: vence, conceptos: [], baseCents: 0, totalCents: 0, currency: c.currency.toUpperCase() };
    g.conceptos.push(c.producto);
    if (c.es_dominio) {
      // Con dos dominios el mismo día, la factura se da por emitida solo si lo están las dos.
      g.facturaDominio = factura?.status === 'issued' && g.facturaDominio !== 'pendiente' ? 'emitida' : 'pendiente';
      const d = dominiosPorCuota(c.workspace_id).get(c.id);
      g.dominio ??= d ? { dominio: d.dominio, expiraMs: d.expira_at } : null;
    } else {
      g.otrosServicios = true;
    }
    if (descuento) g.descuentoCents = descuento;
    g.baseCents += base;
    g.totalCents += base + iva;
    grupos.set(clave, g);
  }
  return [...grupos.values()].sort((a, b) => a.venceMs - b.venceMs);
}

/** Dominio que Nubimio compró para la cuenta y su caducidad (para el recordatorio). */
function dominioDeCuenta(workspaceId: string): { dominio: string; expiraMs: number | null } | null {
  const f = negocioGet<{ dominio: string; expira_at: number | null; created_at: number }>(
    "SELECT dominio, expira_at, created_at FROM registros_dominio WHERE workspace_id = ? AND estado = 'hecho' ORDER BY created_at DESC LIMIT 1",
    workspaceId,
  );
  return f ? { dominio: f.dominio, expiraMs: f.expira_at ?? unAnoDespues(f.created_at) } : null;
}

/**
 * Texto del recordatorio. Pura, para probarla sin correo. De usted (decisión
 * del 22-12-2026: a los clientes, de tú) y solo con lo
 * que de verdad ocurre: la factura llega por correo, se paga desde el Área de
 * clientes y el dominio solo se renueva una vez cobrado.
 */
export function textoRecordatorioRenovacion(
  r: Renovacion,
  dias: number,
  marca: string,
  dominio: { dominio: string; expiraMs: number | null } | null,
): { subject: string; label: string; preheader: string; heading: string; paragraphs: string[]; details: { label: string; value: string }[]; footnote: string } {
  const fecha = fechaCorreo(r.venceMs);
  const varios = r.conceptos.length > 1;
  const conceptos = varios ? `${r.conceptos.slice(0, -1).join(', ')} y ${r.conceptos[r.conceptos.length - 1]}` : r.conceptos[0];
  const paragraphs = [
    `${varios ? 'Los servicios indicados en el resumen se renuevan' : 'El servicio indicado en el resumen se renueva'} por un año en la fecha de renovación.`,
    r.facturaDominio !== 'emitida'
      ? 'Recibirás la factura en esta dirección y podrás pagarla desde el Área de clientes.'
      : r.otrosServicios
        ? 'La factura del dominio ya está emitida; la de los demás servicios la recibirás en esta dirección. Puedes pagarlas desde el Área de clientes.'
        : 'La factura ya está emitida. Puedes pagarla desde el Área de clientes.',
  ];
  if (r.descuentoCents) {
    paragraphs.push(`Esta renovación incluye un descuento de ${importe(r.descuentoCents, r.currency)} sin IVA por recomendar ${marca}.`);
  }
  if (r.facturaDominio) {
    paragraphs.push('**El dominio se renueva una vez cobrada su factura**: si no se paga, al caducar dejan de funcionar la web y el correo que lo utilicen.');
  } else if (dominio) {
    paragraphs.push(
      'Con esta renovación se renueva también tu dominio. **El dominio se renueva una vez cobrada la factura**: si no se paga, deja de funcionar al caducar, con la web y el correo que dependen de él.',
    );
  }
  paragraphs.push('Si quieres modificar o dar de baja algún servicio antes de la renovación, responde a este correo.');
  const semana = dias <= 7;
  return {
    subject: `${semana ? 'Tu renovación anual es dentro de una semana' : 'Próxima renovación anual'} · ${marca}`,
    label: 'Renovación',
    preheader: `${varios ? 'Tus servicios se renuevan' : 'Tu servicio se renueva'} el ${fecha}.`,
    heading: semana ? 'Tu renovación anual es dentro de una semana' : 'Próxima renovación anual de tus servicios',
    paragraphs,
    details: [
      { label: varios ? 'Servicios' : 'Servicio', value: conceptos },
      { label: 'Fecha de renovación', value: fecha },
      { label: 'Importe', value: `${importe(r.baseCents, r.currency)} + IVA` },
      { label: 'Importe con IVA', value: importe(r.totalCents, r.currency) },
      ...(dominio ? [{ label: 'Dominio', value: dominio.dominio }] : []),
      ...(dominio?.expiraMs ? [{ label: 'Caducidad del dominio', value: fechaCorreo(dominio.expiraMs) }] : []),
    ],
    footnote: 'Este recordatorio se envía 30 y 7 días antes de cada renovación anual.',
  };
}

interface FilaRecordatorio {
  id: string;
  estado: 'enviando' | 'enviado' | 'fallido';
  intentos: number;
  updated_at: number;
}

/** Envía un recordatorio ya reservado. Devuelve si ha salido; un fallo queda en la fila y en una alerta interna. */
async function enviarRecordatorio(fila: FilaRecordatorio, r: Renovacion, dias: number): Promise<boolean> {
  const ws = getWorkspace(r.workspaceId);
  if (!ws) return false;
  const fallo = (detalle: string): false => {
    negocioRun(
      "UPDATE recordatorios_renovacion SET estado = 'fallido', intentos = intentos + 1, ultimo_error = ?, updated_at = ? WHERE id = ?",
      detalle.slice(0, 300),
      Date.now(),
      fila.id,
    );
    if (fila.intentos === 0) auditSystem('renewal_reminder_failed', `${ws.name}: ${detalle.slice(0, 200)}`, { type: 'workspace', id: ws.id });
    fireWorkspaceAlert({
      severity: 'warning',
      workspaceId: ws.id,
      // Interna: es un fallo nuestro (el cliente nunca ve un tipo que no esté en su lista cerrada).
      type: 'negocio',
      title: `No se pudo recordar la renovación a ${ws.name}`,
      message: detalle.slice(0, 300),
      explanation: 'Se reintenta en el ciclo siguiente. Si persiste, revisa el correo saliente o el correo de facturación de la cuenta.',
      dedupeKey: `ws:${ws.id}:renewal_reminder_failed`,
      quiet: true,
    });
    return false;
  };
  try {
    const destino = ws.billing_email?.trim() ?? '';
    if (!mailReady()) return fallo('No hay correo saliente configurado.');
    if (!destino) return fallo('La cuenta no tiene correo de facturación.');
    const profile = getBillingProfile();
    // Con cuota propia, el dominio solo figura en el recordatorio de su cuota; sin ella, va con la renovación de la web.
    const dominio = r.facturaDominio ? r.dominio ?? null : cuotasDeDominio(ws.id).length > 0 ? null : dominioDeCuenta(ws.id);
    const texto = textoRecordatorioRenovacion(r, dias, brandName(), dominio);
    const base = portalPublicUrl();
    const res = await sendBrandMail({
      to: destino,
      kind: 'renewal_reminder',
      workspaceId: ws.id,
      replyTo: profile.email || undefined,
      subject: texto.subject,
      label: texto.label,
      preheader: texto.preheader,
      heading: texto.heading,
      paragraphs: [saludoCorreo(ws.contact_name || ws.name), ...texto.paragraphs],
      details: texto.details,
      action: base ? { label: 'Ver las facturas', url: `${base}/clientes/facturas` } : undefined,
      footnote: texto.footnote,
      idempotencyKey: `renovacion:${ws.id}:${r.venceMs}:${dias}`,
    });
    if (!res.ok) return fallo(res.error);
    negocioRun("UPDATE recordatorios_renovacion SET estado = 'enviado', ultimo_error = NULL, updated_at = ? WHERE id = ?", Date.now(), fila.id);
    resolveAlertsByDedupe(`ws:${ws.id}:renewal_reminder_failed`);
    auditSystem('renewal_reminder_sent', `${ws.name} (${dias} días, ${fechaLocal(r.venceMs)}) → ${destino}`, { type: 'workspace', id: ws.id });
    return true;
  } catch (err) {
    return fallo(errorTexto(err));
  }
}

/**
 * Recordatorios del ciclo. Para cada próxima renovación, el aviso que toca
 * ahora: el de 30 días entre 30 y 8 días antes; el de 7, en la última semana.
 * Si el de 30 no llegó a salir (ajuste activado tarde), no se manda con retraso:
 * solo el de 7.
 */
export async function recordatoriosRenovacionTick(nowMs: number): Promise<void> {
  if (!getBillingAutomation().emailOnRenewal) return;
  for (const r of proximasRenovaciones(nowMs)) {
    try {
      const ws = getWorkspace(r.workspaceId);
      // Una cuenta cancelada o en baja no renueva nada; tampoco se le recuerda.
      if (!ws || ws.status !== 'active' || (ws.dunning_stage ?? 0) >= 3) continue;
      const faltan = r.venceMs - nowMs;
      const dias = faltan <= 7 * DAY ? 7 : faltan <= 30 * DAY ? 30 : null;
      if (dias === null) continue;
      const ahora = Date.now();
      // La reserva va antes del envío: la clave única impide un segundo correo.
      const nueva = negocioRun(
        `INSERT OR IGNORE INTO recordatorios_renovacion (id, workspace_id, vence_at, dias, estado, intentos, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'enviando', 0, ?, ?)`,
        newId('rren'),
        r.workspaceId,
        r.venceMs,
        dias,
        ahora,
        ahora,
      );
      const fila = negocioGet<FilaRecordatorio>('SELECT id, estado, intentos, updated_at FROM recordatorios_renovacion WHERE workspace_id = ? AND vence_at = ? AND dias = ?', r.workspaceId, r.venceMs, dias);
      if (!fila) continue;
      // Un fallo se reintenta (pocas veces, y como mucho cada hora); lo enviado no se repite.
      const reintento = fila.estado === 'fallido' && fila.intentos < MAX_INTENTOS_RECORDATORIO && ahora - fila.updated_at >= 3600_000;
      if (nueva !== 1 && !reintento) continue;
      await enviarRecordatorio(fila, r, dias);
    } catch (err) {
      auditSystem('renewal_reminder_failed', `${r.workspaceId}: ${errorTexto(err).slice(0, 200)}`, { type: 'workspace', id: r.workspaceId });
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Renovación del dominio solo tras cobrar
// ---------------------------------------------------------------------------

interface FilaDominio {
  id: string;
  dominio: string;
  workspace_id: string | null;
  registrador: string;
  expira_at: number | null;
  renovacion_auto: string | null;
  ns_comprobado_at?: number | null;
  ns_correcciones?: number;
  created_at: number;
}

interface FilaRenovacion {
  id: string;
  estado: 'sin_cobrar' | 'en_curso' | 'hecha' | 'fallida' | 'automatica' | 'caducado';
  factura_id: string | null;
  updated_at: number;
}

/**
 * Factura PAGADA que cubre la renovación del dominio que caduca en `expiraMs`, o
 * null. Una factura emitida y sin pagar no cuenta nunca: no se renueva sin cobrar.
 *
 * - Con cuota propia del dominio, la que cobra esa cuota. La renovación de la web
 *   o de los buzones no lo cubre.
 * - Con la cuota a 0 € (incluido en un plan), la última factura pagada de la
 *   cuenta, siempre que esté al corriente.
 * - Sin cuota de dominio (cuentas anteriores), la de cualquier cuota anual.
 * - En todos los casos, una factura cuyo concepto nombra el dominio.
 */
export function facturaDeRenovacion(workspaceId: string, dominio: string, expiraMs: number): string | null {
  return buscarFacturaDeRenovacion(workspaceId, dominio, expiraMs, 'paid');
}

function buscarFacturaDeRenovacion(workspaceId: string, dominio: string, expiraMs: number, estado: 'paid' | 'issued'): string | null {
  const desde = expiraMs - (VENTANA_RENOVAR_DIAS + 30) * DAY;
  const hasta = expiraMs + 31 * DAY;
  const cuotas = negocioAll<{ id: string; started_at: number; created_at: number; producto: string }>(
    `SELECT s.id, s.started_at, s.created_at, p.name AS producto FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
     WHERE s.workspace_id = ? AND s.interval = 'yearly'`,
    workspaceId,
  );
  const facturas = negocioAll<{ id: string; lines: string; period_start: number; period_end: number; issued_at: number | null; created_at: number }>(
    'SELECT id, lines, period_start, period_end, issued_at, created_at FROM workspace_invoices WHERE workspace_id = ? AND status = ? AND total_cents > 0 ORDER BY created_at DESC',
    workspaceId,
    estado,
  );
  const suya = cuotaDelDominio(workspaceId, dominio);
  if (suya && estaIncluida(suya)) {
    const alCorriente = suya.status === 'active' && (getWorkspace(workspaceId)?.dunning_stage ?? 0) === 0;
    if (estado !== 'paid' || !alCorriente) return null;
    // En un plan de pago anual, la factura del primer año no cubre el segundo: tiene que ser de la ventana.
    return facturas.find((f) => (f.issued_at ?? f.created_at) >= desde && (f.issued_at ?? f.created_at) <= hasta)?.id ?? null;
  }
  // Cuotas de dominio que pueden pagar este: la suya o, si no se sabe cuál es, las de su terminación.
  const deDominio = cuotasDeDominio(workspaceId).filter((c) => !estaIncluida(c));
  const validas = new Set((suya ? [suya] : deDominio.filter((c) => c.extension === null || c.extension === terminacion(dominio))).map((c) => c.id));
  const otros = negocioAll<{ dominio: string }>('SELECT dominio FROM registros_dominio WHERE workspace_id = ? AND dominio <> ?', workspaceId, dominio);

  for (const f of facturas) {
    const crudas = safeParse<{ label?: unknown; annualFee?: { subscriptionId: string; dueAt: number } }[]>(f.lines, []);
    const lineas = (Array.isArray(crudas) ? crudas : []).map((l) => ({ label: typeof l?.label === 'string' ? l.label : '', annualFee: l?.annualFee }));
    const emitida = f.issued_at ?? f.created_at;
    if (emitida >= desde && emitida <= hasta && lineas.some((l) => nombraDominio(l.label, dominio))) return f.id;
    // La anualidad de una pausa se cobra en un periodo posterior: manda el vencimiento de su línea.
    const cobra = lineas.some((l) => {
      const c = l.annualFee && cuotas.find((x) => x.id === l.annualFee!.subscriptionId);
      if (!c || (deDominio.length > 0 && (!validas.has(c.id) || otros.some((o) => nombraDominio(l.label, o.dominio))))) return false;
      return l.annualFee!.dueAt >= desde && l.annualFee!.dueAt <= hasta && (primeraRenovacion(c) === 0 || l.annualFee!.dueAt !== c.started_at);
    });
    if (cobra) return f.id;
    if (deDominio.length > 0) continue;
    for (const c of cuotas) {
      if (!lineas.some((l) => l.label.startsWith(`${c.producto} (anual)`))) continue;
      for (let k: number = primeraRenovacion(c); k < 200; k++) {
        const a = aniversario(c.started_at, k);
        if (a > hasta) break;
        if (a >= desde && f.period_start <= a && a < f.period_end) return f.id;
      }
    }
  }
  return null;
}

function periodo(dominio: string, expiraMs: number): FilaRenovacion | undefined {
  return negocioGet<FilaRenovacion>('SELECT id, estado, factura_id, updated_at FROM renovaciones_dominio WHERE dominio = ? AND expira_at = ?', dominio, expiraMs);
}

function marcarPeriodo(id: string, cambios: { estado?: FilaRenovacion['estado']; factura_id?: string | null; nueva_expira_at?: number | null; ultimo_error?: string | null }): void {
  const claves = Object.keys(cambios) as (keyof typeof cambios)[];
  negocioRun(
    `UPDATE renovaciones_dominio SET ${claves.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
    ...claves.map((k) => cambios[k] ?? null),
    Date.now(),
    id,
  );
}

function nombreCuenta(workspaceId: string | null): string {
  return (workspaceId && getWorkspace(workspaceId)?.name) || 'sin cuenta';
}

/** Renovada: la caducidad nueva pasa al dominio y el periodo queda cerrado. */
function renovado(d: FilaDominio, filaId: string, nuevaMs: number, facturaId: string | null, detalle: string): void {
  marcarPeriodo(filaId, { estado: 'hecha', nueva_expira_at: nuevaMs, factura_id: facturaId, ultimo_error: null });
  negocioRun('UPDATE registros_dominio SET expira_at = ?, updated_at = ? WHERE id = ?', nuevaMs, Date.now(), d.id);
  resolveAlertsByDedupe(`renovacion-dominio:${d.dominio}:${d.expira_at}`);
  auditSystem('domain_renewed', `${d.dominio}: ${detalle}, caduca el ${fechaUtc(nuevaMs)}`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
}

/** Aviso a la administración sobre la renovación de un dominio: los datos del dominio van en el resumen. */
async function avisarAdministracion(d: FilaDominio, expiraMs: number, titulo: string, parrafos: string[], motivo?: string, clave = `renovacion-dominio:${d.dominio}:${expiraMs}`): Promise<void> {
  const panel = skywayPublicUrl();
  await notifyAdmin({
    subject: `${titulo}: ${d.dominio}`,
    label: 'Dominio',
    preheader: `${d.dominio} caduca el ${fechaCorreo(expiraMs)}.`,
    heading: titulo,
    alertTitle: `${titulo}: ${d.dominio}`,
    paragraphs: parrafos,
    details: [
      { label: 'Dominio', value: d.dominio },
      { label: 'Cuenta', value: nombreCuenta(d.workspace_id) },
      { label: 'Registrador', value: d.registrador === 'cloudflare' ? 'Cloudflare' : d.registrador === 'dondominio' ? 'Dondominio' : d.registrador },
      { label: 'Caducidad', value: fechaCorreo(expiraMs) },
      ...(motivo ? [{ label: 'Motivo', value: motivo.slice(0, 500) }] : []),
    ],
    action: panel && d.workspace_id ? { label: 'Ver la cuenta', url: `${panel}/workspaces/${d.workspace_id}?tab=facturacion` } : undefined,
    workspaceId: d.workspace_id,
    dedupeKey: clave,
  });
}

/**
 * Aviso al cliente de que su dominio no se renovará si no paga (punto 6 de las
 * condiciones de dominios). Solo con la factura emitida y el aviso de impago
 * activado. Devuelve qué ha ocurrido, para contárselo a la administración.
 */
async function avisarClienteSinPagar(d: FilaDominio, expiraMs: number): Promise<string> {
  const ws = d.workspace_id ? getWorkspace(d.workspace_id) : undefined;
  const facturaId = ws && buscarFacturaDeRenovacion(ws.id, d.dominio, expiraMs, 'issued');
  const factura = facturaId ? getInvoice(facturaId) : undefined;
  if (!ws || !factura) return 'El cliente no ha recibido ningún aviso: no hay una factura emitida de esta renovación. Revisa sus borradores.';
  if (!getBillingAutomation().emailOnOverdue) return 'El cliente no ha recibido ningún aviso: el aviso de impago por correo está desactivado.';
  const destino = ws.billing_email?.trim() ?? '';
  if (!destino || !mailReady()) return 'No se ha podido avisar al cliente por correo: falta su correo de facturación o el correo saliente.';
  const base = portalPublicUrl();
  const r = await sendBrandMail({
    to: destino,
    kind: 'renewal_reminder',
    workspaceId: ws.id,
    replyTo: getBillingProfile().email || undefined,
    subject: `Tu dominio ${d.dominio} está pendiente de pago · ${brandName()}`,
    label: 'Dominio',
    preheader: `El dominio caduca el ${fechaCorreo(expiraMs)}.`,
    heading: 'La renovación de tu dominio está pendiente de pago',
    paragraphs: [
      saludoCorreo(ws.contact_name || ws.name),
      'No nos consta el pago de la factura de renovación de tu dominio. **Sin ese pago, el dominio no se renovará.**',
      'Al caducar dejarán de funcionar la web y el correo que lo utilicen, y otra persona podrá registrarlo. Tus demás servicios no cambian.',
      'Si ya has realizado el pago, no es necesario que hagas nada.',
    ],
    details: [
      { label: 'Dominio', value: d.dominio },
      { label: 'Fecha de caducidad', value: fechaCorreo(expiraMs) },
      { label: 'Factura', value: factura.number ?? factura.id },
      { label: 'Importe con IVA', value: importe(factura.total_cents, factura.currency) },
    ],
    action: base ? { label: 'Ver las facturas', url: `${base}/clientes/facturas` } : undefined,
    idempotencyKey: `dominio-sin-pagar:${d.dominio}:${expiraMs}`,
  });
  auditSystem(r.ok ? 'renewal_reminder_sent' : 'renewal_reminder_failed', `${ws.name}: dominio ${d.dominio} pendiente de pago${r.ok ? '' : `: ${r.error.slice(0, 200)}`}`, { type: 'workspace', id: ws.id });
  return r.ok ? 'El cliente ha recibido un aviso por correo.' : 'No se ha podido avisar al cliente por correo.';
}

/**
 * Un dominio perdido no se vuelve a facturar: termina su cuota. La factura
 * emitida y sin pagar la decide una persona (anularla es un acto fiscal).
 */
async function terminarCuota(d: FilaDominio, cuotaId: string, expiraMs: number): Promise<void> {
  updateSubscription(cuotaId, { status: 'cancelled', cancelled_at: Date.now() });
  auditSystem('domain_fee_ended', `${d.dominio}: caducado sin pagar`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
  const facturaId = d.workspace_id && buscarFacturaDeRenovacion(d.workspace_id, d.dominio, expiraMs, 'issued');
  const numero = facturaId ? getInvoice(facturaId)?.number ?? facturaId : null;
  await avisarAdministracion(d, expiraMs, 'Dominio caducado sin pagar', [
    'La renovación no se ha pagado y ha terminado el plazo para recuperarlo. Su cuota anual queda cancelada y no se volverá a facturar.',
    ...(numero ? [`La factura ${numero} sigue emitida y sin cobrar. Si no se va a reclamar, emite su rectificativa.`] : []),
  ], undefined, `dominio-caducado:${d.dominio}:${expiraMs}`);
  resolveAlertsByDedupe(`renovacion-dominio:${d.dominio}:${expiraMs}`);
}

/** Correcciones de los servidores de nombres tras las que se deja de insistir y se avisa a una persona. */
const NS_MAX_CORRECCIONES = 3;
/**
 * Días tras la compra en los que se comprueban. Después no se tocan nunca: el
 * dominio es del cliente y puede haber cambiado sus servidores a propósito.
 */
const NS_VENTANA_DIAS = 3;

/**
 * Un dominio recién comprado por Skyway en Dondominio debe apuntar a su zona de
 * Cloudflare. Se comprueba hasta verlo bien una vez, y solo los primeros días; si no coincide se corrige y se vuelve a mirar en el ciclo
 * siguiente. Tras varias correcciones sin éxito se avisa a la administración y
 * se para. Un fallo de red o de Dondominio se reintenta sin contar.
 */
async function comprobarNameservers(d: FilaDominio, nowMs: number): Promise<void> {
  if (d.registrador !== 'dondominio' || d.ns_comprobado_at) return;
  if (nowMs - d.created_at > NS_VENTANA_DIAS * DAY) return;
  const correcciones = d.ns_correcciones ?? 0;
  if (correcciones >= NS_MAX_CORRECCIONES) return;
  let r: Awaited<ReturnType<typeof asegurarNameservers>>;
  try {
    r = await asegurarNameservers(d.dominio);
  } catch (err) {
    if (err instanceof RegistradorError) return;
    throw err;
  }
  if (r.estado === 'corregidos') {
    const n = correcciones + 1;
    negocioRun('UPDATE registros_dominio SET ns_correcciones = ? WHERE id = ?', n, d.id);
    auditSystem('domain_nameservers_fixed', `${d.dominio}: ${r.antes.join(', ') || 'ninguno'} → ${r.despues.join(', ')}`.slice(0, 500), d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
    if (n >= NS_MAX_CORRECCIONES) {
      await notifyAdmin({
        subject: `Servidores de nombres sin aplicar: ${d.dominio}`,
        label: 'Dominio',
        preheader: `Dondominio no aplica los servidores de nombres de Cloudflare a ${d.dominio}.`,
        heading: 'Servidores de nombres sin aplicar',
        alertTitle: `Servidores de nombres sin aplicar: ${d.dominio}`,
        paragraphs: [
          `Se han puesto ${n} veces los servidores de nombres de Cloudflare en Dondominio y siguen sin coincidir. La web y el correo del cliente no funcionarán hasta que el dominio apunte a Cloudflare.`,
          'Revisa el dominio en el panel de Dondominio.',
        ],
        details: [
          { label: 'Dominio', value: d.dominio },
          { label: 'Cuenta', value: nombreCuenta(d.workspace_id) },
        ],
        workspaceId: d.workspace_id,
        dedupeKey: `ns-dominio:${d.dominio}`,
      });
    }
    return;
  }
  negocioRun('UPDATE registros_dominio SET ns_comprobado_at = ? WHERE id = ?', nowMs, d.id);
}

/** Lo que toca a un dominio en este ciclo. Lanza solo errores inesperados (los aísla quien llama). */
async function renovarDominio(d: FilaDominio, nowMs: number): Promise<void> {
  // 1. Caducidad: la que dio el registrador o, si no la dio, el alta más un año.
  let expira = d.expira_at;
  if (!expira) {
    expira = unAnoDespues(d.created_at);
    negocioRun('UPDATE registros_dominio SET expira_at = ? WHERE id = ?', expira, d.id);
    d.expira_at = expira;
  }

  // 2. Renovación automática del registrador apagada (Dondominio) o anotada como
  //    activa (Cloudflare). Un fallo se reintenta en el ciclo siguiente.
  if (d.renovacion_auto !== 'desactivada' && d.renovacion_auto !== 'activa') {
    try {
      const estado = await desactivarRenovacionAutomatica(d.dominio);
      negocioRun('UPDATE registros_dominio SET renovacion_auto = ? WHERE id = ?', estado, d.id);
      if (estado === 'desactivada') auditSystem('domain_autorenew_off', d.dominio, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
    } catch (err) {
      negocioRun('UPDATE registros_dominio SET renovacion_auto = ? WHERE id = ?', 'pendiente', d.id);
      if (!(err instanceof RegistradorError)) throw err;
    }
  }

  // 2 bis. Servidores de nombres de Cloudflare en Dondominio.
  await comprobarNameservers(d, nowMs);

  const p = periodo(d.dominio, expira);
  if (p && (p.estado === 'hecha' || p.estado === 'automatica' || p.estado === 'caducado' || p.estado === 'fallida')) return;
  if (nowMs < expira - VENTANA_RENOVAR_DIAS * DAY) return;

  // 3. Una renovación pedida antes cuyo resultado no se supo: se pregunta antes de repetir.
  if (p?.estado === 'en_curso') {
    let actual: number | null = null;
    try {
      actual = await caducidadEnRegistrador(d.dominio);
    } catch {
      return; // sin respuesta: se vuelve a preguntar en el ciclo siguiente
    }
    if (actual && actual > expira + 30 * DAY) {
      renovado(d, p.id, actual, p.factura_id, 'renovación confirmada en el registrador');
      return;
    }
    if (nowMs - p.updated_at > 15 * 60_000) {
      // No consta: puede que no llegara a pedirse. No se repite sola: es dinero.
      marcarPeriodo(p.id, { estado: 'fallida', ultimo_error: 'La renovación no consta en el registrador.' });
      auditSystem('domain_renewal_failed', `${d.dominio}: no consta en el registrador`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
      await avisarAdministracion(d, expira, 'Renovación del dominio sin confirmar', [
        'Se solicitó la renovación del dominio, ya cobrada, y el registrador no la confirma: la caducidad no ha cambiado.',
        'No se vuelve a intentar automáticamente para no pagarla dos veces. Compruébalo en el panel del registrador y renuévalo allí si es necesario.',
      ]);
    }
    return;
  }

  const factura = d.workspace_id ? facturaDeRenovacion(d.workspace_id, d.dominio, expira) : null;

  // 4. Sin cobro: no se renueva nada. Se avisa una vez a la administración y,
  //    pasada la gracia, se da por caducado.
  if (!factura) {
    if (nowMs > expira + GRACIA_TRAS_CADUCAR_DIAS * DAY) {
      // Antes de marcarlo: un dominio caducado ya no se empareja con su cuota.
      const cuota = d.workspace_id ? cuotaDelDominio(d.workspace_id, d.dominio) : null;
      if (p) marcarPeriodo(p.id, { estado: 'caducado' });
      else negocioRun(
        `INSERT OR IGNORE INTO renovaciones_dominio (id, dominio, workspace_id, expira_at, estado, created_at, updated_at) VALUES (?, ?, ?, ?, 'caducado', ?, ?)`,
        newId('rdom'), d.dominio, d.workspace_id, expira, nowMs, nowMs,
      );
      // En Cloudflare el dominio puede seguir vivo (se renueva a cargo de Nubimio): lo decide una persona.
      if (cuota && !estaIncluida(cuota) && d.registrador !== 'cloudflare') await terminarCuota(d, cuota.id, expira);
      return;
    }
    if (p || nowMs < expira - AVISO_SIN_COBRO_DIAS * DAY) return;
    const n = negocioRun(
      `INSERT OR IGNORE INTO renovaciones_dominio (id, dominio, workspace_id, expira_at, estado, created_at, updated_at) VALUES (?, ?, ?, ?, 'sin_cobrar', ?, ?)`,
      newId('rdom'), d.dominio, d.workspace_id, expira, nowMs, nowMs,
    );
    if (n !== 1) return;
    auditSystem('domain_renewal_unpaid', `${d.dominio} (${nombreCuenta(d.workspace_id)}), caduca el ${fechaUtc(expira)}`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
    const avisoCliente = await avisarClienteSinPagar(d, expira);
    await avisarAdministracion(d, expira, 'Dominio sin renovar por falta de cobro', [
      ...(d.registrador === 'cloudflare'
        ? [
            'La renovación anual del dominio no consta pagada.',
            'Cloudflare lo renovará automáticamente a cargo de Nubimio al caducar: su API no permite renovar a demanda. Si no quieres renovarlo, desactiva la renovación automática en el panel de Cloudflare.',
            'Si el cliente paga antes, no es necesario hacer nada.',
          ]
        : [
            'La renovación anual del dominio no consta pagada.',
            'No se renovará: la renovación automática del registrador está desactivada. Si el cliente paga antes de caducar (o en los 30 días siguientes), se renueva automáticamente.',
            'Si prefieres renovarlo igualmente, hazlo en el panel de Dondominio.',
          ]),
      avisoCliente,
    ]);
    return;
  }

  // 5. Cobrado. Cloudflare lo renueva solo al caducar: se anota el año como cubierto.
  if (d.registrador === 'cloudflare') {
    const ahora = Date.now();
    if (p) marcarPeriodo(p.id, { estado: 'automatica', factura_id: factura });
    else negocioRun(
      `INSERT OR IGNORE INTO renovaciones_dominio (id, dominio, workspace_id, expira_at, estado, factura_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'automatica', ?, ?, ?)`,
      newId('rdom'), d.dominio, d.workspace_id, expira, factura, ahora, ahora,
    );
    const nueva = unAnoDespues(expira);
    negocioRun('UPDATE registros_dominio SET expira_at = ?, updated_at = ? WHERE id = ?', nueva, ahora, d.id);
    resolveAlertsByDedupe(`renovacion-dominio:${d.dominio}:${expira}`);
    auditSystem('domain_renewed', `${d.dominio}: renovación cobrada, Cloudflare la renueva automáticamente al caducar`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
    return;
  }

  // 6. Dondominio: la caducidad guardada puede ser calculada (la compra no la
  //    devuelve) y la orden se rechaza si no coincide con la real, así que se
  //    pregunta. Fuera de plazo o sin respuesta se espera al ciclo siguiente;
  //    cerca de caducar se pide igualmente, para que un rechazo avise.
  const hayMargen = nowMs < expira - AVISO_SIN_COBRO_DIAS * DAY;
  let vigente = expira;
  try {
    const v = await vigenciaEnRegistrador(d.dominio);
    if (v.expiraMs) vigente = v.expiraMs;
    if (!v.renovable && vigente <= expira + 30 * DAY && hayMargen) return;
  } catch {
    if (hayMargen) return;
  }

  // 7. Reserva del periodo ANTES de pedir la renovación. La clave
  //    única (dominio, caducidad) y el UPDATE condicionado hacen que solo una
  //    pasada la pague.
  const ahora = Date.now();
  let filaId: string;
  if (p) {
    if (negocioRun("UPDATE renovaciones_dominio SET estado = 'en_curso', factura_id = ?, updated_at = ? WHERE id = ? AND estado = 'sin_cobrar'", factura, ahora, p.id) !== 1) return;
    filaId = p.id;
  } else {
    filaId = newId('rdom');
    const n = negocioRun(
      `INSERT OR IGNORE INTO renovaciones_dominio (id, dominio, workspace_id, expira_at, estado, factura_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'en_curso', ?, ?, ?)`,
      filaId, d.dominio, d.workspace_id, expira, factura, ahora, ahora,
    );
    if (n !== 1) return;
  }
  if (vigente > expira + 30 * DAY) {
    // Ya renovado, por ejemplo a mano en el panel del registrador: no se paga otro año.
    renovado(d, filaId, vigente, factura, 'ya constaba renovado en el registrador');
    return;
  }
  try {
    const r = await renovarEnRegistrador(d.dominio, vigente);
    renovado(d, filaId, r.expiraMs && r.expiraMs > vigente ? r.expiraMs : unAnoDespues(vigente), factura, 'renovado un año tras cobrar la renovación');
  } catch (err) {
    const e = err instanceof RegistradorError ? err : null;
    if (!e || e.code === 'red') {
      // No se sabe si se ha renovado: queda en curso y se pregunta en el ciclo siguiente.
      marcarPeriodo(filaId, { ultimo_error: errorTexto(err) });
      return;
    }
    marcarPeriodo(filaId, { estado: 'fallida', ultimo_error: e.message });
    auditSystem('domain_renewal_failed', `${d.dominio}: ${e.message.slice(0, 200)}`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
    await avisarAdministracion(
      d,
      expira,
      'No se ha podido renovar el dominio',
      [
        'La renovación del dominio está cobrada, pero el registrador la ha rechazado.',
        'Renuévalo en el panel del registrador: no se vuelve a intentar automáticamente para no pagarla dos veces.',
      ],
      e.message,
    );
  }
}

/** Ciclo de los dominios comprados: uno a uno y aislados. Nunca lanza. */
export async function renovacionesDominioTick(nowMs: number): Promise<void> {
  let dominios: FilaDominio[] = [];
  try {
    dominios = negocioAll<FilaDominio>(
      "SELECT id, dominio, workspace_id, registrador, expira_at, renovacion_auto, ns_comprobado_at, ns_correcciones, created_at FROM registros_dominio WHERE estado = 'hecho' ORDER BY dominio",
    );
  } catch {
    return;
  }
  for (const d of dominios) {
    try {
      await renovarDominio(d, nowMs);
    } catch (err) {
      auditSystem('domain_renewal_failed', `${d.dominio}: ${errorTexto(err).slice(0, 200)}`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
    }
  }
}

let enMarcha = false;

/** Tarea del scheduler: recordatorios y dominios. Sin solaparse y sin lanzar nunca. */
export async function renovacionesTick(nowMs: number): Promise<void> {
  if (enMarcha) return;
  enMarcha = true;
  try {
    await recordatoriosRenovacionTick(nowMs).catch(() => undefined);
    await renovacionesDominioTick(nowMs).catch(() => undefined);
  } finally {
    enMarcha = false;
  }
}
