/**
 * Renovaciones anuales (Pack Arranque y cualquier cuota anual).
 *
 * Una cuota anual es una suscripción `interval = 'yearly'`: el ciclo la factura
 * entera en el periodo que contiene cada aniversario de su alta
 * (`anualidadDelCiclo` en `cuotaanual.ts`). De ahí salen las dos cosas que
 * hace este módulo:
 *
 * 1. Recordatorio al cliente, 30 y 7 días antes de cada aniversario, con lo que
 *    se renueva, el importe y dónde pagarlo; el de 30 días lleva además qué está
 *    activo y las visitas del año (`resumenservicios.ts`). Solo con `billing.emailOnRenewal`
 *    (apagado por defecto: es un correo a un tercero). Cada recordatorio sale
 *    una vez: `recordatorios_renovacion` lleva una fila por cuenta, fecha y aviso.
 * 2. Renovación del dominio comprado por Nubimio (`registros_dominio`) SOLO tras
 *    cobrar. La renovación automática del registrador está apagada. Cuando la
 *    factura de la renovación consta pagada, se renueva un año, una sola vez por
 *    caducidad (`renovaciones_dominio`): en Dondominio, con su orden y la fila
 *    escrita antes de pedirla; en Cloudflare, que no renueva a demanda, se
 *    enciende su renovación automática y se apaga otra vez al confirmarse.
 *    Sin cobro no se renueva nada, y lo saben el cliente y la administración.
 *
 * Un dominio nunca caduca sin aviso: el que no sale se repite, lo que sigue sin
 * resolver a 7 días de caducar se avisa otra vez, y mientras un periodo está
 * abierto se pregunta al registrador, porque una persona puede renovarlo allí.
 *
 * Nada de aquí lanza fuera del ciclo: cada cuenta y cada dominio van aislados.
 */
import { auditSystem } from './audit';
import { fireWorkspaceAlert } from './alerts';
import { getBillingAutomation } from './billingsettings';
import { BrandMail, brandName, fechaCorreo, notifyAdmin, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { lecturaDeCobros } from './cobroporconfirmar';
import { getBillingProfile } from './company';
import { aniversario, mismaAnualidad, primeraRenovacion, sinOtroAnio } from './cuotaanual';
import { anualidadDeCaducidad, cuotaDelDominio, cuotaParaCierreRegistral, cuotasDeDominio, FACTURA_DOMINIO_DIAS, dominiosPorCuota, esFacturaDeUnDominio, estaIncluida, facturaDeAnualidad, nombraDominio, terminaAntesDeCaducar, terminacion } from './cuotadominio';
import { confirmacionEnvioAutomatico, mailReady } from './correo';
import { avisosEnviados, dadaDeBaja, precioDeHoy, precioDeRenovacion } from './cuotavigente';
import { tieneCuotaMensual } from './cuotascobrables';
import { nombreTarjeta, tarjetaActiva } from './tarjetaguardada';
import { suspendidaPorImpago } from './cargocuota';
import { corteDeCuenta } from './cortado';
import { type Cobertura, coberturaDelPlan } from './dominioincluido';
import { direccionDeAviso, direccionFueraDe, direccionesDelCliente } from './direccionaviso';
import { SaldoPremio, gastarSaldo, saldos } from './recomendaciones';
import { LineaResumen, resumenDeServicios } from './resumenservicios';
import { skywayPublicUrl } from './sso';
import { getInvoice, getSubscription, getWorkspace, listProducts, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe, transaction, updateSubscription, yaAvisado } from './db';
import { finDeContrato } from './legal';
import { productoDominio } from './provision';
import { tieneDeuda } from './supresion';
import { DIAS_TITULAR } from './titulardominio';
import { RegistradorError, activarRenovacionAutomatica, asegurarNameservers, buscarEnRegistradores, caducidadEnRegistrador, desactivarRenovacionAutomatica, extensionDe, renovacionAutomaticaEnRegistrador, renovarEnRegistrador, vigenciaEnRegistrador } from './registrador';
import type { InvoiceRow, WorkspaceRow } from './types';
import { id as newId, safeParse } from './util';

const DAY = 86_400_000;

/** Desde cuántos días antes de caducar se puede renovar el dominio si ya está cobrado. */
export const VENTANA_RENOVAR_DIAS = 90;
/** Días antes de caducar en los que se avisa a la administración si la renovación no está cobrada. */
export const AVISO_SIN_COBRO_DIAS = 15;
/**
 * Cloudflare hace su último intento la víspera de caducar y después no renueva:
 * lo cobrado desde entonces se renueva a mano en su panel, hasta 40 días después
 * (developers.cloudflare.com/registrar/faq, consultada el 22-12-2026).
 */
const CLOUDFLARE_ULTIMO_INTENTO_DIAS = 1;
/**
 * Días tras la caducidad en los que todavía se renueva si llega el pago
 * (consultados el 23-12-2026):
 * - Dondominio, los .es: 10. Después el registro elimina el dominio y queda libre
 *   (dondominio.com/en/help/169).
 * - Cloudflare, los .com: a mano en su panel. A los 30 deja de funcionar.
 */
const GRACIA_TRAS_CADUCAR_DIAS: Record<string, number> = { dondominio: 10, cloudflare: 30 };
const graciaMs = (d: Pick<FilaDominio, 'registrador'>): number => (GRACIA_TRAS_CADUCAR_DIAS[d.registrador] ?? 10) * DAY;
/** La fecha del registrador no lleva hora: hasta el mediodía de ese día no se da por caducado. */
const CADUCADO_DESDE_MS = DAY / 2;
/** Días tras caducar en los que se espera al registrador antes de que lo compruebe una persona. */
const SIN_RESPUESTA_DIAS = 2;
/**
 * Con los servicios terminados, primer aviso al titular: con 15 días no da
 * tiempo a trasladar el dominio (Legal, 22-12-2026). El segundo, a los 15.
 */
export const AVISO_SIN_SERVICIOS_DIAS = 45;
/** Separación mínima entre los dos avisos al titular, si el contrato termina cerca de la caducidad. */
const ENTRE_AVISOS_DIAS = 7;
/** Días seguidos sin estar en la cuenta del registrador para darlo por trasladado: un rechazo suelto no basta. */
export const TRASLADADO_DIAS = 3;
/** Días antes de caducar en los que se vuelve a avisar a la administración de lo que sigue sin resolver. */
export const ULTIMO_AVISO_DIAS = 7;
/** Tras caducar, días en los que se sigue preguntando si alguien lo ha renovado en el registrador. */
const PREGUNTAR_TRAS_CADUCAR_DIAS = 60;
/** Cada cuánto se pregunta la caducidad de un periodo abierto y se repite un aviso que no ha salido. */
const REPETIR_MS = 6 * 3600_000;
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
  descuento_pct: number;
  moneda_cuenta: string | null;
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
  /** Saldo de invitaciones, sin IVA (ya restado de los importes). */
  descuentoCents?: number;
  /** Se ha avisado de que se cobrará con la tarjeta guardada: cuándo y en cuál. */
  cargo?: { at: number; tarjeta: string };
  /** Alguna línea no tiene su cargo anunciado: el recordatorio sigue haciendo falta. */
  sinCargo?: boolean;
  /** Lleva algo más que dominios. */
  otrosServicios?: boolean;
}

function cuotasAnuales(workspaceId?: string): CuotaAnual[] {
  return negocioAll<CuotaAnual>(
    `SELECT s.id, s.workspace_id, s.product_id, s.qty, s.unit_cents, s.currency, s.started_at, s.created_at,
            p.name AS producto, p.price_cents, p.tax_rate, p.tax_exempt,
            COALESCE(w.discount_pct, plan.discount_pct, 0) AS descuento_pct, plan.currency AS moneda_cuenta,
            json_extract(p.provision, '$.kind') = 'domain' AS es_dominio
     FROM workspace_subscriptions s JOIN catalog_products p ON p.id = s.product_id
     JOIN workspaces w ON w.id = s.workspace_id LEFT JOIN plans plan ON plan.id = w.plan_id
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
 * incluido en un plan, no se recuerda. Tampoco lo que ya no se va a renovar
 * porque el cliente ha pedido la baja (Legal, 23-12-2026).
 */
export function proximasRenovaciones(nowMs: number, workspaceId?: string): Renovacion[] {
  const grupos = new Map<string, Renovacion>();
  // Un mapa por cuenta y pasada, sin compartir datos entre clientes ni entre ciclos.
  const dominios = new Map<string, ReturnType<typeof dominiosPorCuota>>();
  const monedaBase = getBillingProfile().currency.toUpperCase();
  const conCobro = getBillingAutomation().cardRenewal;
  const premios = new Map<string, SaldoPremio[]>();
  for (const c of cuotasAnuales(workspaceId)) {
    let vence = 0;
    for (let k: number = primeraRenovacion(c); k < 200; k++) {
      vence = aniversario(c.started_at, k);
      if (vence > nowMs) break;
    }
    if (vence <= nowMs) continue;
    if (c.es_dominio && !dominios.has(c.workspace_id)) dominios.set(c.workspace_id, dominiosPorCuota(c.workspace_id));
    const suDominio = c.es_dominio ? dominios.get(c.workspace_id)?.get(c.id) : undefined;
    if (c.es_dominio ? terminaAntesDeCaducar(c.workspace_id, suDominio?.expira_at ?? vence) : sinOtroAnio(c, vence)) continue;
    // El cero explícito prevalece sobre el plan. El precio pactado ya es neto.
    const hoy = precioDeHoy(c, c.price_cents, c.descuento_pct);
    const aplica = c.es_dominio ? Math.min(vence, suDominio?.expira_at ?? vence) - FACTURA_DOMINIO_DIAS * DAY : vence;
    const unidad = precioDeRenovacion(c, hoy, vence, aplica).unitCents;
    // El saldo de invitaciones se gasta en las renovaciones, como en la factura; el dominio, nunca. Con
    // cuota mensual lo gastan antes las facturas del mes y aquí no se anuncia.
    if (!premios.has(c.workspace_id)) {
      const ws = getWorkspace(c.workspace_id);
      premios.set(c.workspace_id, ws && !tieneCuotaMensual(ws) ? saldos(c.workspace_id) : []);
    }
    const bruto = Math.round(unidad * c.qty);
    const currency = c.currency.toUpperCase();
    const admiteSaldo = !c.es_dominio && currency === (c.moneda_cuenta?.toUpperCase() ?? monedaBase);
    const descuento = admiteSaldo ? gastarSaldo(premios.get(c.workspace_id)!, bruto) : 0;
    const base = bruto - descuento;
    const iva = c.tax_exempt ? 0 : Math.round((base * c.tax_rate) / 100);
    const clave = `${c.workspace_id}:${vence}:${currency}`;
    const factura = c.es_dominio ? facturaDeAnualidad(c.workspace_id, c.id, vence) : null;
    if (c.es_dominio && (base === 0 || factura?.status === 'paid')) continue;
    const g: Renovacion = grupos.get(clave) ?? { workspaceId: c.workspace_id, venceMs: vence, conceptos: [], baseCents: 0, totalCents: 0, currency };
    g.conceptos.push(c.producto);
    if (c.es_dominio) {
      // Con dos dominios el mismo día, la factura se da por emitida solo si lo están las dos.
      g.facturaDominio = factura?.status === 'issued' && g.facturaDominio !== 'pendiente' ? 'emitida' : 'pendiente';
      g.dominio ??= suDominio ? { dominio: suDominio.dominio, expiraMs: suDominio.expira_at } : null;
    } else {
      g.otrosServicios = true;
    }
    if (descuento) g.descuentoCents = (g.descuentoCents ?? 0) + descuento;
    const tarjeta = conCobro && !suspendidaPorImpago(c.workspace_id) ? tarjetaActiva(c.workspace_id) : null;
    const aviso = tarjeta && avisosEnviados(c.workspace_id).find((a) => a.tarjeta_id === tarjeta.id && a.lineas.some((l) => l.subId === c.id && mismaAnualidad(l.venceMs, vence)));
    if (tarjeta && aviso?.cobrar_at && !dadaDeBaja(c.id, vence)) g.cargo = { at: aviso.cobrar_at, tarjeta: nombreTarjeta(tarjeta) };
    else g.sinCargo = true;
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
  resumen: readonly LineaResumen[] = [],
): { subject: string; label: string; preheader: string; heading: string; paragraphs: string[]; details: { label: string; value: string }[]; footnote: string } {
  const fecha = fechaCorreo(r.venceMs);
  const varios = r.conceptos.length > 1;
  const conceptos = varios ? `${r.conceptos.slice(0, -1).join(', ')} y ${r.conceptos[r.conceptos.length - 1]}` : r.conceptos[0];
  const paragraphs = [
    `${varios ? 'Los servicios del resumen se renuevan' : 'El servicio del resumen se renueva'} por un año el ${fecha}.`,
    r.cargo
      ? `El ${fechaCorreo(r.cargo.at)} cobraremos la renovación en ${r.cargo.tarjeta}. Recibirás la factura en esta dirección.`
      : r.facturaDominio !== 'emitida'
      ? 'Recibirás la factura en esta dirección y podrás pagarla desde el Área de clientes.'
      : r.otrosServicios
        ? 'La factura del dominio ya está emitida; la de los demás servicios la recibirás en esta dirección. Puedes pagarlas desde el Área de clientes.'
        : 'La factura ya está emitida. Puedes pagarla desde el Área de clientes.',
  ];
  if (r.descuentoCents) {
    paragraphs.push(`Esta renovación incluye un descuento de ${importe(r.descuentoCents, r.currency)} sin IVA por tus invitaciones a ${marca}.`);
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
      ...resumen,
    ],
    footnote: 'Este recordatorio se envía 30 y 7 días antes de cada renovación anual.',
  };
}

interface FilaRecordatorio {
  id: string;
  estado: 'enviando' | 'enviado' | 'fallido';
  intentos: number;
  updated_at: number;
  envio_iniciado_at: number | null;
}

const ESPERA_RESERVA_MS = 5 * 60_000;
const claveRecordatorio = (workspaceId: string, vence: number, dias: number): string => ['renovacion', workspaceId, vence, dias].join(':');
const claveInciertoRecordatorio = (filaId: string): string => 'recordatorio_renovacion:' + filaId + ':incierto';

/** Una aceptación confirmada se recupera sin enviar otra vez. Sin prueba, no se reenvía a ciegas. */
function recuperarRecordatorio(fila: FilaRecordatorio, r: Renovacion, dias: number): boolean {
  const confirmado = confirmacionEnvioAutomatico(claveRecordatorio(r.workspaceId, r.venceMs, dias));
  if (confirmado !== null) {
    negocioRun("UPDATE recordatorios_renovacion SET estado = 'enviado', ultimo_error = NULL, updated_at = ? WHERE id = ?", confirmado, fila.id);
    resolveAlertsByDedupe(claveInciertoRecordatorio(fila.id));
    resolveAlertsByDedupe('ws:' + r.workspaceId + ':renewal_reminder_failed');
    return true;
  }
  if (fila.envio_iniciado_at === null) return false;
  if (fila.envio_iniciado_at >= 0 && Date.now() - fila.updated_at < ESPERA_RESERVA_MS) return true;
  const motivo = 'No hay confirmación de aceptación del correo de renovación. Revisa el registro del transporte antes de reenviar.';
  negocioRun("UPDATE recordatorios_renovacion SET ultimo_error = ? WHERE id = ? AND COALESCE(ultimo_error, '') <> ?", motivo, fila.id, motivo);
  fireWorkspaceAlert({ severity: 'warning', workspaceId: r.workspaceId, type: 'negocio', title: 'Recordatorio de renovación sin confirmar', message: motivo, dedupeKey: claveInciertoRecordatorio(fila.id), quiet: true });
  return true;
}

/** Envía un recordatorio ya reservado. Devuelve si ha salido; un fallo queda en la fila y en una alerta interna. */
async function enviarRecordatorio(fila: FilaRecordatorio, r: Renovacion, dias: number, nowMs: number): Promise<boolean> {
  const ws = getWorkspace(r.workspaceId);
  if (!ws) return false;
  let inicio = false;
  let marca = fila.updated_at;
  const fallo = (detalle: string, incierto = false): false => {
    const cambiado = negocioRun(
      "UPDATE recordatorios_renovacion SET estado = ?, intentos = intentos + 1, ultimo_error = ?, updated_at = ?, envio_iniciado_at = CASE WHEN ? THEN envio_iniciado_at ELSE NULL END WHERE id = ? AND estado = 'enviando' AND updated_at = ?",
      incierto ? 'enviando' : 'fallido',
      detalle.slice(0, 300),
      Date.now(),
      Number(incierto),
      fila.id,
      marca,
    );
    if (cambiado !== 1) return false;
    if (incierto) {
      // El estado sigue reservado hasta que se constate la aceptación o intervenga administración.
      fireWorkspaceAlert({ severity: 'warning', workspaceId: ws.id, type: 'negocio', title: 'Recordatorio de renovación sin confirmar', message: 'El transporte no confirmó la aceptación. Revisa el registro antes de reenviar.', dedupeKey: claveInciertoRecordatorio(fila.id), quiet: true });
      return false;
    }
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
    // Una vez al año: ni en el de la última semana ni en el de un dominio suelto.
    const resumen = dias === 30 && r.otrosServicios ? await resumenDeServicios(ws.id, nowMs) : [];
    const texto = textoRecordatorioRenovacion(r, dias, brandName(), dominio, resumen);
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
      idempotencyKey: claveRecordatorio(ws.id, r.venceMs, dias),
      antesDeEnviar: () => {
        const ahora = Date.now();
        const cambio = negocioRun("UPDATE recordatorios_renovacion SET envio_iniciado_at = ?, updated_at = ? WHERE id = ? AND estado = 'enviando' AND envio_iniciado_at IS NULL AND updated_at = ?", ahora, ahora, fila.id, marca);
        if (cambio !== 1) throw new Error('El recordatorio ya no está reservado.');
        marca = ahora;
        inicio = true;
      },
    });
    if (!res.ok) return fallo(res.error, res.incierto === true || (inicio && res.incierto === undefined));
    const confirmado = negocioRun("UPDATE recordatorios_renovacion SET estado = 'enviado', ultimo_error = NULL, updated_at = ? WHERE id = ? AND estado = 'enviando' AND updated_at = ?", Date.now(), fila.id, marca);
    if (confirmado !== 1) return false;
    resolveAlertsByDedupe(claveInciertoRecordatorio(fila.id));
    resolveAlertsByDedupe(`ws:${ws.id}:renewal_reminder_failed`);
    auditSystem('renewal_reminder_sent', `${ws.name} (${dias} días, ${fechaLocal(r.venceMs)}) → ${destino}`, { type: 'workspace', id: ws.id });
    return true;
  } catch (err) {
    return fallo(errorTexto(err), inicio);
  }
}

/**
 * Recordatorios del ciclo. Para cada próxima renovación, el aviso que toca
 * ahora: el de 30 días entre 30 y 8 días antes; el de 7, en la última semana.
 * Si el de 30 no llegó a salir (ajuste activado tarde), no se manda con retraso:
 * solo el de 7.
 */
let recordatoriosEnMarcha = false;
export async function recordatoriosRenovacionTick(nowMs: number): Promise<void> {
  if (recordatoriosEnMarcha || !getBillingAutomation().emailOnRenewal) return;
  recordatoriosEnMarcha = true;
  try { await recordatoriosRenovacionPasada(nowMs); } finally { recordatoriosEnMarcha = false; }
}

async function recordatoriosRenovacionPasada(nowMs: number): Promise<void> {
  // La reserva y el recibo del transporte siguen siendo únicos por cuenta,
  // vencimiento y plazo. No enviar un total parcial ni sumar monedas distintas.
  const proximas = proximasRenovaciones(nowMs);
  const claveFecha = (r: Renovacion) => `renovacion-moneda:${r.workspaceId}:${r.venceMs}`;
  const vistas = new Set<string>();
  const mixtas = new Set<string>();
  for (const r of proximas) {
    const clave = claveFecha(r);
    if (vistas.has(clave)) mixtas.add(clave);
    vistas.add(clave);
  }
  for (const r of proximas) {
    try {
      const ws = getWorkspace(r.workspaceId);
      // Una cuenta cancelada o en baja no renueva nada; tampoco se le recuerda.
      if (!ws || ws.status !== 'active' || (ws.dunning_stage ?? 0) >= 3 || ws.billing_exempt) continue;
      const faltan = r.venceMs - nowMs;
      const dias = faltan <= 7 * DAY ? 7 : faltan <= 30 * DAY ? 30 : null;
      // Con todo el cargo anunciado, el único recordatorio es el de antes del cargo (`avisorenovacion.ts`):
      // contado desde la renovación, este quedaría fuera de los 7 a 30 días que pide la marca de la tarjeta.
      if (dias === null) continue;
      const clave = claveFecha(r);
      if (!vistas.delete(clave)) continue;
      if (mixtas.has(clave)) {
        fireWorkspaceAlert({
          workspaceId: ws.id, type: 'negocio', severity: 'warning', quiet: true, dedupeKey: clave,
          title: 'Renovación con varias monedas',
          message: `Revisa las monedas de las cuotas del ${fechaCorreo(r.venceMs)}. El recordatorio queda pendiente hasta que coincidan.`,
        });
        continue;
      }
      resolveAlertsByDedupe(clave);
      if (r.cargo && !r.sinCargo) continue;
      const ahora = Date.now();
      // La reserva va antes del envío: la clave única impide un segundo correo.
      const nueva = negocioRun(
        `INSERT OR IGNORE INTO recordatorios_renovacion (id, workspace_id, vence_at, dias, estado, intentos, created_at, updated_at, envio_iniciado_at)
         VALUES (?, ?, ?, ?, 'enviando', 0, ?, ?, NULL)`,
        newId('rren'),
        r.workspaceId,
        r.venceMs,
        dias,
        ahora,
        ahora,
      );
      const fila = negocioGet<FilaRecordatorio>('SELECT id, estado, intentos, updated_at, envio_iniciado_at FROM recordatorios_renovacion WHERE workspace_id = ? AND vence_at = ? AND dias = ?', r.workspaceId, r.venceMs, dias);
      if (!fila) continue;
      if (fila.estado === 'enviado') continue;
      if (nueva !== 1) {
        if (recuperarRecordatorio(fila, r, dias)) continue;
        // Solo una reserva sin inicio, o un fallo confirmado, vuelve a intentarse.
        const espera = fila.estado === 'fallido' ? 3600_000 : ESPERA_RESERVA_MS;
        if (fila.intentos >= MAX_INTENTOS_RECORDATORIO || ahora - fila.updated_at < espera) continue;
        const reservada = negocioRun("UPDATE recordatorios_renovacion SET estado = 'enviando', updated_at = ? WHERE id = ? AND estado = ? AND updated_at = ? AND envio_iniciado_at IS NULL", ahora, fila.id, fila.estado, fila.updated_at);
        if (reservada !== 1) continue;
      }
      await enviarRecordatorio({ ...fila, updated_at: ahora }, r, dias, nowMs);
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
  referencia: string | null;
  expira_at: number | null;
  renovacion_auto: string | null;
  ns_comprobado_at?: number | null;
  ns_correcciones?: number;
  created_at: number;
  titular_nombre: string | null;
  titular_correo: string | null;
  fuera_desde: number | null;
  trasladado_at: number | null;
  cuota_terminada: string | null;
}

interface FilaRenovacion {
  id: string;
  estado: 'sin_cobrar' | 'en_curso' | 'hecha' | 'fallida' | 'automatica' | 'caducado';
  factura_id: string | null;
  updated_at: number;
  /** Con los servicios terminados, el aviso de los 45 días. */
  primer_aviso_at: number | null;
  /** El aviso de los 15 días. */
  cliente_avisado_at: number | null;
  aviso_admin_at: number | null;
  ultimo_aviso_at: number | null;
  aviso_tarde_at: number | null;
  aviso_intento_at: number | null;
  /** Caducado sin cobrar: cuándo lo supo el cliente y, si no se le ha podido avisar, la administración. */
  caducado_avisado_at: number | null;
  caducado_admin_at: number | null;
}

/**
 * Factura PAGADA que cubre la renovación del dominio que caduca en `expiraMs`, o
 * null. Una factura emitida y sin pagar no cuenta nunca: no se renueva sin cobrar.
 *
 * - Con cuota propia del dominio, la que cobra esa cuota. La renovación de la web
 *   o de los buzones no lo cubre.
 * - Con la cuota a 0 € (incluido en un plan), la última factura pagada de la
 *   cuenta, siempre que esté al corriente. Con un plan de cuota mensual no hace
 *   falta: `dominioincluido.ts`.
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
  // La anualidad que le toca, aunque el cliente tardara meses en elegir el nombre y venciera mucho antes.
  const anualidad = suya ? anualidadDeCaducidad(suya, dominio, expiraMs) : null;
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
      if (anualidad !== null && c.id === suya!.id) return mismaAnualidad(l.annualFee!.dueAt, anualidad);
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
  return negocioGet<FilaRenovacion>('SELECT * FROM renovaciones_dominio WHERE dominio = ? AND expira_at = ?', dominio, expiraMs);
}

/** Abre el periodo que caduca en `expiraMs`. `null` si otra pasada lo ha abierto antes. */
function abrirPeriodo(d: FilaDominio, expiraMs: number, estado: FilaRenovacion['estado'], facturaId: string | null, ahora: number): FilaRenovacion | null {
  const n = negocioRun(
    'INSERT OR IGNORE INTO renovaciones_dominio (id, dominio, workspace_id, expira_at, estado, factura_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    newId('rdom'), d.dominio, d.workspace_id, expiraMs, estado, facturaId, ahora, ahora,
  );
  return n === 1 ? periodo(d.dominio, expiraMs) ?? null : null;
}

function marcarPeriodo(
  id: string,
  cambios: { estado?: FilaRenovacion['estado']; factura_id?: string | null; nueva_expira_at?: number | null; ultimo_error?: string | null; ultimo_aviso_at?: number | null },
): void {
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
  // En Cloudflare la renovación automática vuelve a estar por apagar: el año siguiente también se cobra antes.
  negocioRun(
    "UPDATE registros_dominio SET expira_at = ?, renovacion_auto = CASE WHEN registrador = 'cloudflare' THEN 'pendiente' ELSE renovacion_auto END, updated_at = ? WHERE id = ?",
    nuevaMs, Date.now(), d.id,
  );
  for (const clave of ['renovacion-dominio', 'dominio-ultimo-aviso', 'dominio-a-mano', 'dominio-caducado-sin-aviso', 'dominio-verificar-antes']) resolveAlertsByDedupe(`${clave}:${d.dominio}:${d.expira_at}`);
  auditSystem('domain_renewed', `${d.dominio}: ${detalle}, caduca el ${fechaUtc(nuevaMs)}`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
}

/** Aviso a la administración sobre la renovación de un dominio: los datos del dominio van en el resumen. `false` si el correo no ha salido. */
async function avisarAdministracion(d: FilaDominio, expiraMs: number, titulo: string, parrafos: string[], motivo?: string, clave = `renovacion-dominio:${d.dominio}:${expiraMs}`): Promise<boolean> {
  const panel = skywayPublicUrl();
  return notifyAdmin({
    subject: `${titulo}: ${d.dominio}`,
    label: 'Dominio',
    preheader: `${d.dominio} ${expiraMs < Date.now() ? 'caducó' : 'caduca'} el ${fechaCorreo(expiraMs)}.`,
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
 * ¿Han terminado los servicios (baja o impago), aunque la cuenta ya esté
 * suprimida? Su dominio ya no se factura ni se renueva.
 */
export function sinServicios(d: Pick<FilaDominio, 'titular_correo' | 'workspace_id' | 'expira_at'>): boolean {
  if (d.titular_correo) return true;
  const ws = d.workspace_id ? getWorkspace(d.workspace_id) : undefined;
  // Con fecha de fin anterior a la caducidad, tampoco: se le avisa con el mismo margen.
  return !!ws && ((ws.dunning_stage ?? 0) >= 3 || finDeContrato(ws.id) !== null || (d.expira_at !== null && terminaAntesDeCaducar(ws.id, d.expira_at)));
}

/** A quién se avisa de un dominio sin servicios: lo guardado al suprimir la cuenta o, si sigue, su contacto. */
async function titularDe(d: FilaDominio): Promise<{ nombre: string; correo: string | null } | null> {
  if (d.titular_correo) return { nombre: d.titular_nombre ?? '', correo: d.titular_correo };
  const ws = d.workspace_id ? getWorkspace(d.workspace_id) : undefined;
  return ws ? { nombre: ws.contact_name || ws.name, correo: (await direccionDeAviso(ws)).correo } : null;
}

interface AvisoCliente {
  avisado: boolean;
  /** Qué ha ocurrido, para contárselo a la administración. */
  detalle: string;
}

const sinAviso = (detalle: string): AvisoCliente => ({ avisado: false, detalle });

/** Lo común a los dos avisos al cliente sobre un dominio que no se va a renovar. */
async function enviarAvisoDominio(
  d: FilaDominio,
  expiraMs: number,
  destino: { nombre: string; correo: string; cuenta: WorkspaceRow | null },
  motivo: string,
  correo: Omit<BrandMail, 'to' | 'kind' | 'workspaceId' | 'replyTo' | 'label'>,
): Promise<AvisoCliente> {
  const r = await sendBrandMail({
    ...correo,
    to: destino.correo,
    kind: 'renewal_reminder',
    workspaceId: destino.cuenta?.id ?? null,
    replyTo: getBillingProfile().email || undefined,
    label: 'Dominio',
    paragraphs: [saludoCorreo(destino.nombre), ...correo.paragraphs],
    details: [{ label: 'Dominio', value: d.dominio }, { label: 'Fecha de caducidad', value: fechaCorreo(expiraMs) }, ...(correo.details ?? [])],
  });
  auditSystem(
    r.ok ? 'renewal_reminder_sent' : 'renewal_reminder_failed',
    `${destino.cuenta?.name ?? 'cuenta suprimida'}: dominio ${d.dominio} ${motivo}${r.ok ? '' : `: ${r.error.slice(0, 200)}`}`,
    d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined,
  );
  return r.ok ? { avisado: true, detalle: 'El cliente ha recibido un aviso por correo.' } : sinAviso('No se ha podido avisar al cliente por correo. Se volverá a intentar cada 6 horas.');
}

/** Factura y dirección para pedir al cliente el pago de la renovación, o por qué no se le puede escribir. */
async function cobroPendiente(d: FilaDominio, expiraMs: number, caducado: boolean): Promise<{ ws: WorkspaceRow; factura: InvoiceRow; correo: string } | AvisoCliente> {
  const ws = d.workspace_id ? getWorkspace(d.workspace_id) : undefined;
  if (!ws) return sinAviso('El cliente no ha recibido ningún aviso: el dominio no está en ninguna cuenta.');
  const facturaId = buscarFacturaDeRenovacion(ws.id, d.dominio, expiraMs, 'issued');
  const factura = facturaId ? getInvoice(facturaId) : undefined;
  if (!factura) return sinAviso('El cliente no ha recibido ningún aviso: no hay una factura emitida de esta renovación. Revisa sus borradores.');
  if (!getBillingAutomation().emailOnOverdue) return sinAviso('El cliente no ha recibido ningún aviso: el aviso de impago por correo está desactivado.');
  if (!mailReady()) return sinAviso('No se ha podido avisar al cliente por correo: falta configurar el correo saliente.');
  const correo = await direccionParaAviso(ws, d, caducado);
  return typeof correo === 'string' ? { ws, factura, correo } : correo;
}

/** Dónde se le escribe sobre ese dominio, o por qué no se puede. */
async function direccionParaAviso(ws: WorkspaceRow, d: FilaDominio, caducado: boolean): Promise<string | AvisoCliente> {
  // Sus buzones están cerrados con la cuenta suspendida, y los del dominio dejan de recibir cuando caduca.
  const cortada = corteDeCuenta(ws.id) !== null;
  const correo = cortada ? (await direccionDeAviso(ws)).correo : caducado ? direccionFueraDe(ws, d.dominio) : ws.billing_email?.trim();
  if (!correo) {
    const motivo = cortada
      ? 'sus buzones están cerrados y no consta otra dirección'
      : caducado && direccionesDelCliente(ws).length > 0
        ? 'la única dirección que consta es de este dominio'
        : 'falta su correo de facturación';
    return sinAviso(`No se ha podido avisar al cliente por correo: ${motivo}. Contacta con el cliente por otra vía o indica otro correo de facturación.`);
  }
  return correo;
}

/** Lo que se añade al resumen de los dos avisos que piden el pago. */
const detallesFactura = (f: InvoiceRow): { label: string; value: string }[] => [
  { label: 'Factura', value: f.number ?? f.id },
  { label: 'Importe con IVA', value: importe(f.total_cents, f.currency) },
];

/** Qué ocurre con lo demás si no se paga esa factura. Texto de Legal (23-12-2026). */
const restoDeLaCuenta = (f: InvoiceRow): string =>
  esFacturaDeUnDominio(f) ? 'Tus demás servicios no cambian.' : 'Esta factura incluye también otros servicios de tu cuenta.';

const verFacturas = (): BrandMail['action'] => (portalPublicUrl() ? { label: 'Ver las facturas', url: `${portalPublicUrl()}/clientes/facturas` } : undefined);

/**
 * Aviso al cliente de que su dominio no se renovará si no paga (punto 6 de las
 * condiciones de dominios). Solo con la factura emitida y el aviso de impago
 * activado. Devuelve qué ha ocurrido, para contárselo a la administración.
 */
async function avisarClienteSinPagar(d: FilaDominio, expiraMs: number): Promise<AvisoCliente> {
  const c = await cobroPendiente(d, expiraMs, false);
  if ('avisado' in c) return c;
  return enviarAvisoDominio(d, expiraMs, { nombre: c.ws.contact_name || c.ws.name, correo: c.correo, cuenta: c.ws }, 'pendiente de pago', {
    subject: `Tu dominio ${d.dominio} está pendiente de pago · ${brandName()}`,
    preheader: `El dominio caduca el ${fechaCorreo(expiraMs)}.`,
    heading: 'La renovación de tu dominio está pendiente de pago',
    paragraphs: [
      'No nos consta el pago de la factura de renovación de tu dominio. **Sin ese pago, el dominio no se renovará.**',
      `Al caducar dejarán de funcionar la web y el correo que lo utilicen, y otra persona podrá registrarlo. ${restoDeLaCuenta(c.factura)}`,
      'Si ya has realizado el pago, no es necesario que hagas nada.',
    ],
    details: detallesFactura(c.factura),
    action: verFacturas(),
    idempotencyKey: `dominio-sin-pagar:${d.dominio}:${expiraMs}`,
  });
}

/**
 * Aviso al cliente de que el dominio incluido en su plan no se va a renovar, por
 * qué y cómo conservarlo, antes de caducar y mientras se pueda recuperar.
 */
async function avisarIncluido(d: FilaDominio, expiraMs: number, c: Cobertura, caducado: boolean): Promise<AvisoCliente> {
  if (c.motivo === 'cubierto' || c.motivo === 'por_factura') return sinAviso('El cliente no ha recibido ningún aviso: no consta pagada la factura del plan que incluye este dominio.');
  if (!mailReady()) return sinAviso('No se ha podido avisar al cliente por correo: falta configurar el correo saliente.');
  const ws = getWorkspace(d.workspace_id!)!;
  const correo = await direccionParaAviso(ws, d, caducado);
  if (typeof correo !== 'string') return correo;
  const dia = fechaCorreo(expiraMs);
  const limite = caducado ? fechaCorreo(limiteDeRecuperacion(d, expiraMs)) : dia;
  const producto = productoDominio(listProducts(false), extensionDe(d.dominio));
  const cuota = producto ? ` La cuota del dominio es de ${importe(producto.price_cents, producto.currency)} + IVA al año.` : '';
  const vencida = c.motivo === 'vencida' ? c.factura : null;
  return enviarAvisoDominio(d, expiraMs, { nombre: ws.contact_name || ws.name, correo, cuenta: ws }, caducado ? 'incluido en un plan y caducado' : 'incluido en un plan y sin renovar', {
    subject: caducado ? `Tu dominio ${d.dominio} ha caducado · ${brandName()}` : `Tu dominio ${d.dominio} caduca el ${dia} · ${brandName()}`,
    preheader: vencida ? `Hay una factura pendiente de pago. El plazo termina el ${limite}.` : `Si quieres conservarlo, respóndenos antes del ${limite}.`,
    heading: caducado ? 'Tu dominio ha caducado' : `Tu dominio caduca el ${dia}`,
    paragraphs: [
      vencida
        ? 'Tu plan incluye la renovación de tu dominio mientras esté al corriente de pago, y hay una factura pendiente.'
        : c.motivo === 'baja'
          ? 'Has solicitado la baja del plan que incluye la renovación de tu dominio.'
          : 'El plan que incluye la renovación de tu dominio no está activo.',
      vencida
        ? `**Si recibimos el pago antes del ${limite}, el dominio se renovará automáticamente.** Una transferencia puede tardar hasta dos días laborables en llegar.`
        : `**Si quieres conservar el dominio, responde a este correo antes del ${limite}.**${cuota}`,
      `${caducado ? 'La web y el correo que lo utilizan pueden dejar de funcionar. Después de esa fecha' : 'Si no se renueva, dejarán de funcionar la web y el correo que lo utilicen, y'} otra persona podrá registrarlo.`,
      ...(vencida ? [`Si prefieres conservar solo el dominio, responde a este correo.${cuota}`, 'Si ya has realizado el pago, no es necesario que hagas nada.'] : []),
    ],
    details: vencida ? detallesFactura(vencida) : [],
    action: vencida ? verFacturas() : undefined,
    idempotencyKey: `dominio-incluido:${d.dominio}:${expiraMs}:${caducado ? 'caducado' : 'antes'}`,
  });
}

/** Lo que se dice a la administración de un dominio incluido que no se renueva. */
const MOTIVO_INCLUIDO: Record<Exclude<Cobertura['motivo'], 'cubierto'>, string> = {
  vencida: 'El dominio va incluido en un plan y la cuenta tiene una factura vencida. Se renovará automáticamente si se paga a tiempo.',
  baja: 'El dominio va incluido en un plan y el cliente ha solicitado la baja.',
  sin_plan: 'El dominio va incluido en un plan que ya no está activo.',
  por_factura: 'El dominio va incluido en un plan y no consta pagada la factura que cubre este año.',
};

/** Hasta cuándo se dice al cliente que puede pagar: un día antes de que termine de verdad. */
const limiteDeRecuperacion = (d: FilaDominio, expiraMs: number): number => expiraMs + graciaMs(d) - DAY;

/** Aviso al cliente de que su dominio ha caducado y de hasta cuándo puede recuperarlo. */
async function avisarClienteCaducado(d: FilaDominio, expiraMs: number): Promise<AvisoCliente> {
  const c = await cobroPendiente(d, expiraMs, true);
  if ('avisado' in c) return c;
  const limite = fechaCorreo(limiteDeRecuperacion(d, expiraMs));
  return enviarAvisoDominio(d, expiraMs, { nombre: c.ws.contact_name || c.ws.name, correo: c.correo, cuenta: c.ws }, 'caducado sin pagar', {
    subject: `Tu dominio ${d.dominio} ha caducado · ${brandName()}`,
    preheader: `Todavía puedes recuperar tu dominio si recibimos el pago antes del ${limite}.`,
    heading: 'Tu dominio ha caducado',
    paragraphs: [
      'No hemos recibido el pago de la renovación y tu dominio ha caducado. La web y el correo de ese dominio pueden dejar de funcionar.',
      `**Todavía puedes recuperar tu dominio** si recibimos el pago antes del **${limite}**. Una transferencia puede tardar hasta dos días laborables en llegar.`,
      `Después de esa fecha no podemos garantizar la recuperación y otra persona podrá registrar el dominio. ${restoDeLaCuenta(c.factura)}`,
      // No ha tenido ese año de dominio: solo lo pierde (Legal, 23-12-2026).
      ...(esFacturaDeUnDominio(c.factura) ? ['Si no quieres conservar el dominio, no tienes que pagar esta factura. La anularemos cuando termine ese plazo.'] : []),
      'Si ya has realizado el pago, no es necesario que hagas nada.',
    ],
    details: detallesFactura(c.factura),
    action: verFacturas(),
    idempotencyKey: `dominio-caducado:${d.dominio}:${expiraMs}`,
  });
}

/**
 * Aviso al titular cuyos servicios han terminado: el dominio es suyo y tiene
 * que poder conservarlo. No es publicidad, así que no lleva precios ni otros
 * servicios y sale también a quien se opuso a recibirla. Texto del Editor y de
 * Legal (22-12-2026).
 */
async function avisarTitularSinServicios(d: FilaDominio, expiraMs: number, aviso: 'primero' | 'segundo'): Promise<AvisoCliente> {
  const titular = await titularDe(d);
  if (!titular?.correo || !mailReady()) return sinAviso('No se ha podido avisar al titular por correo: falta su dirección o el correo saliente.');
  const cuenta = (!d.titular_correo && d.workspace_id && getWorkspace(d.workspace_id)) || null;
  const dia = fechaCorreo(expiraMs);
  const conDeuda = !!d.workspace_id && tieneDeuda(d.workspace_id);
  const termina = cuenta && finDeContrato(cuenta.id) === null ? negocioGet<{ fin_at: number }>('SELECT fin_at FROM contratos_fin_previsto WHERE workspace_id = ?', cuenta.id)?.fin_at : undefined;
  return enviarAvisoDominio(d, expiraMs, { nombre: titular.nombre, correo: titular.correo, cuenta }, 'sin renovar por fin de los servicios', {
    subject: `Tu dominio ${d.dominio} caduca el ${dia} · ${brandName()}`,
    preheader: 'La renovación no está contratada. Si quieres conservarlo, respóndenos antes de esa fecha.',
    heading: `Tu dominio caduca el ${dia}`,
    paragraphs: [
      `Tus servicios con ${brandName()} ${termina ? `terminan el ${fechaCorreo(termina)}` : 'han terminado'} y la renovación de tu dominio no está contratada. **Si no la contratas, el dominio caducará en esa fecha y, más adelante, otra persona podrá registrarlo.**`,
      `El dominio es tuyo. Si quieres conservarlo, responde a este correo lo antes posible, porque el trámite puede tardar varios días. Podemos renovarlo o ayudarte a trasladarlo a otro proveedor.${conDeuda ? ' Puedes trasladarlo aunque tengas facturas pendientes.' : ''}`,
    ],
    idempotencyKey: `dominio-sin-servicios:${d.dominio}:${expiraMs}:${aviso}`,
  });
}

type MarcaAviso = 'aviso_admin_at' | 'ultimo_aviso_at' | 'aviso_tarde_at';

/** ¿Se puede intentar un aviso de este periodo? Si uno no salió, no se repite en cada ciclo. */
const tocaAvisar = (p: FilaRenovacion, nowMs: number): boolean => nowMs - (p.aviso_intento_at ?? 0) >= REPETIR_MS;

/** Envía un aviso a la administración una vez por periodo; si no sale, lo repite más tarde. */
async function avisarUnaVez(p: FilaRenovacion, marca: MarcaAviso, nowMs: number, enviar: () => Promise<boolean>): Promise<void> {
  if (p[marca] || !tocaAvisar(p, nowMs)) return;
  negocioRun('UPDATE renovaciones_dominio SET aviso_intento_at = ? WHERE id = ?', nowMs, p.id);
  if (await enviar()) negocioRun(`UPDATE renovaciones_dominio SET ${marca} = ? WHERE id = ?`, nowMs, p.id);
}

/** Anota un aviso que ya ha salido. */
function anotarAviso(p: FilaRenovacion, marca: 'primer_aviso_at' | 'cliente_avisado_at' | 'aviso_admin_at' | 'caducado_avisado_at' | 'caducado_admin_at', nowMs: number): void {
  p[marca] = nowMs;
  negocioRun(`UPDATE renovaciones_dominio SET ${marca} = ? WHERE id = ?`, nowMs, p.id);
}

/**
 * El aviso que le toca hoy al cliente, o null si no hay ninguno: uno a 15 días
 * de caducar y, con los servicios terminados, otro antes, a 45.
 */
function avisoPendiente(p: FilaRenovacion, terminados: boolean, expiraMs: number, nowMs: number): 'primero' | 'segundo' | null {
  if (nowMs >= expiraMs) return null;
  if (terminados && !p.primer_aviso_at) return 'primero';
  if (p.cliente_avisado_at) return null;
  const segundo = expiraMs - AVISO_SIN_COBRO_DIAS * DAY;
  // Si el primero ya salió dentro de los 15 días, vale por los dos.
  if (nowMs < segundo || (p.primer_aviso_at ?? 0) >= segundo || nowMs - (p.primer_aviso_at ?? 0) < ENTRE_AVISOS_DIAS * DAY) return null;
  return 'segundo';
}

/** Dominio sin cobrar y cerca de caducar: lo saben el cliente y la administración. Cada aviso se repite hasta que sale. */
async function avisarSinCobro(d: FilaDominio, expiraMs: number, p: FilaRenovacion, terminados: boolean, plan: Cobertura | null, nowMs: number): Promise<void> {
  if (!tocaAvisar(p, nowMs)) return;
  const aviso = avisoPendiente(p, terminados, expiraMs, nowMs);
  const paraAdmin = !p.aviso_admin_at && nowMs >= expiraMs - AVISO_SIN_COBRO_DIAS * DAY;
  if (!aviso && !paraAdmin) return;
  negocioRun('UPDATE renovaciones_dominio SET aviso_intento_at = ? WHERE id = ?', nowMs, p.id);
  const cliente: AvisoCliente = !aviso
    ? { avisado: false, detalle: p.cliente_avisado_at || p.primer_aviso_at ? 'El cliente ha recibido un aviso por correo.' : 'El cliente no ha recibido ningún aviso.' }
    : terminados
      ? await avisarTitularSinServicios(d, expiraMs, aviso)
      : plan
        ? await avisarIncluido(d, expiraMs, plan, false)
        : await avisarClienteSinPagar(d, expiraMs);
  if (cliente.avisado) anotarAviso(p, aviso === 'primero' ? 'primer_aviso_at' : 'cliente_avisado_at', nowMs);
  if (!paraAdmin) return;
  const panel = d.registrador === 'cloudflare' ? 'Cloudflare' : 'Dondominio';
  const enviado = await avisarAdministracion(d, expiraMs, 'Dominio sin renovar por falta de cobro', [
    terminados ? 'Los servicios de la cuenta han terminado o tienen fecha de fin, y la renovación anual del dominio no está contratada.' : plan && plan.motivo !== 'cubierto' ? MOTIVO_INCLUIDO[plan.motivo] : 'La renovación anual del dominio no consta pagada.',
    d.renovacion_auto === 'desactivada'
      ? `La renovación automática del registrador está desactivada; cualquier renovación manual debe comprobarse. ${
          d.registrador === 'cloudflare'
            ? 'Si el cliente paga al menos dos días antes de caducar, se renueva automáticamente. Si paga más tarde, hay que renovarlo manualmente en el panel de Cloudflare, como máximo 40 días después de la caducidad.'
            : `Si el cliente paga antes de caducar (o en los ${graciaMs(d) / DAY} días siguientes), se renueva automáticamente. Después, el registro elimina el dominio.`
        }`
      : `No se ha podido desactivar su renovación automática en ${panel}: compruébala allí, porque podría renovarse a cargo de Nubimio.`,
    `Si prefieres renovarlo igualmente, hazlo en el panel de ${panel}.`,
    cliente.detalle,
  ]);
  if (enviado) anotarAviso(p, 'aviso_admin_at', nowMs);
}

const claveCaducadoSinAviso = (d: FilaDominio, expiraMs: number): string => `dominio-caducado-sin-aviso:${d.dominio}:${expiraMs}`;

/**
 * El dominio ha caducado sin cobrar y todavía se puede recuperar: el cliente lo
 * sabe una vez, y si no se le ha podido avisar, lo sabe la administración. Con
 * los servicios terminados no hay nada que pagar: ya tuvo sus dos avisos.
 */
async function avisarCaducado(d: FilaDominio, expiraMs: number, p: FilaRenovacion, terminados: boolean, plan: Cobertura | null, nowMs: number): Promise<void> {
  if (terminados || p.caducado_avisado_at || nowMs < expiraMs + CADUCADO_DESDE_MS || nowMs >= limiteDeRecuperacion(d, expiraMs) || !tocaAvisar(p, nowMs)) return;
  negocioRun('UPDATE renovaciones_dominio SET aviso_intento_at = ? WHERE id = ?', nowMs, p.id);
  // Puede haberse renovado o trasladado sin pasar por aquí: al cliente solo se le dice lo que el registrador confirma.
  const actual = await caducidadAdelantada(d, expiraMs);
  if (typeof actual === 'number' || (actual === 'sin_respuesta' && nowMs < expiraMs + SIN_RESPUESTA_DIAS * DAY)) return;
  const cliente = actual === null
    ? await (plan ? avisarIncluido(d, expiraMs, plan, true) : avisarClienteCaducado(d, expiraMs))
    : sinAviso(
        actual === 'fuera'
          ? 'El dominio ya no consta en la cuenta del registrador y puede haberse trasladado, así que el cliente no ha recibido ningún aviso. Compruébalo en el panel del registrador.'
          : 'El registrador no responde y no se ha podido comprobar el dominio, así que el cliente no ha recibido ningún aviso. Compruébalo en el panel del registrador.',
      );
  if (cliente.avisado) {
    anotarAviso(p, 'caducado_avisado_at', nowMs);
    resolveAlertsByDedupe(claveCaducadoSinAviso(d, expiraMs));
    return;
  }
  if (p.caducado_admin_at) return;
  const enviado = await avisarAdministracion(d, expiraMs, 'Cliente sin avisar de la caducidad de su dominio', [
    `El dominio ha caducado sin pagar. Se puede recuperar si el pago llega antes del ${fechaCorreo(limiteDeRecuperacion(d, expiraMs))}.`,
    cliente.detalle,
  ], undefined, claveCaducadoSinAviso(d, expiraMs));
  if (enviado) anotarAviso(p, 'caducado_admin_at', nowMs);
}

/** A 7 días de caducar, segundo aviso a la administración de lo que sigue sin resolver y depende de una persona. */
async function ultimoAviso(d: FilaDominio, expiraMs: number, p: FilaRenovacion, nowMs: number): Promise<void> {
  if (nowMs < expiraMs - ULTIMO_AVISO_DIAS * DAY || nowMs > expiraMs + graciaMs(d)) return;
  // Sin cobrar y con el cliente avisado, la decisión es suya.
  if (p.estado === 'sin_cobrar' && (p.cliente_avisado_at || p.primer_aviso_at)) return;
  await avisarUnaVez(p, 'ultimo_aviso_at', nowMs, () =>
    avisarAdministracion(
      d,
      expiraMs,
      'Dominio a punto de caducar sin renovar',
      p.estado === 'sin_cobrar'
        ? ['La renovación del dominio no está cobrada y el cliente no ha recibido el aviso.', 'Ponte en contacto con el cliente antes de la fecha de caducidad.']
        : [
            `La renovación del dominio ${p.factura_id ? 'está cobrada' : 'va incluida en su plan'} y el registrador todavía no la refleja. Al caducar dejarán de funcionar la web y el correo del cliente.`,
            'Compruébalo hoy en el panel del registrador y renuévalo allí si es necesario. La fecha nueva se actualizará automáticamente en Skyway.',
          ],
      undefined,
      `dominio-ultimo-aviso:${d.dominio}:${expiraMs}`,
    ),
  );
}

/** Última vez que se preguntó por cada dominio con el periodo abierto. En memoria: tras un reinicio se pregunta otra vez. */
const preguntados = new Map<string, number>();
const modosPreguntados = new Map<string, number>();

/** Para una renovación pagada, comprobar la referencia de DonDominio si consta. */
async function caducidadConfirmada(d: FilaDominio): Promise<number | null> {
  const actual = await caducidadEnRegistrador(d.dominio);
  if (actual === null || d.registrador !== 'dondominio' || !d.referencia) return actual;
  const v = await vigenciaEnRegistrador(d.dominio);
  if (v.referencia !== d.referencia) throw new RegistradorError('La referencia del dominio no coincide.', 'red', true);
  return v.estado === 'active' ? v.expiraMs : null;
}

/**
 * ¿Consta ya renovado en el registrador? Lo renueva Cloudflare o una persona en
 * el panel del registrador, y sin preguntarlo la caducidad guardada se quedaría
 * atrás y el año siguiente nadie avisaría.
 */
async function caducidadAdelantada(d: FilaDominio, expiraMs: number): Promise<number | null | 'fuera' | 'sin_respuesta'> {
  try {
    const actual = await caducidadConfirmada(d);
    return actual && actual > expiraMs + 30 * DAY ? actual : null;
  } catch (err) {
    // Un rechazo claro (no hay conexión configurada) es una respuesta; la red, no.
    if (!(err instanceof RegistradorError) || err.code === 'red') return 'sin_respuesta';
    return err.code === 'no_en_cuenta' ? 'fuera' : null;
  }
}

/** ¿Toca preguntar por el dominio? Anota que se pregunta. */
function tocaPreguntar(d: FilaDominio, cadaMs: number, nowMs: number): boolean {
  if (Math.abs(nowMs - (preguntados.get(d.dominio) ?? 0)) < cadaMs) return false;
  preguntados.set(d.dominio, nowMs);
  return true;
}

/**
 * Un dominio que ya no está en la cuenta del registrador se ha trasladado: termina
 * su cuota (Legal, 25-12-2026: no se vuelve a cobrar) y no hay nada más que avisar.
 * Solo tras varios días seguidos, y la administración lo ve, por si no fuera un
 * traslado: si vuelve a aparecer, la cuota se reactiva (`vuelveAEstar`).
 */
async function anotarFuera(d: FilaDominio, expiraMs: number, nowMs: number): Promise<void> {
  if (!d.fuera_desde) {
    d.fuera_desde = nowMs;
    negocioRun('UPDATE registros_dominio SET fuera_desde = ? WHERE id = ?', nowMs, d.id);
    return;
  }
  if (nowMs - d.fuera_desde < TRASLADADO_DIAS * DAY) return;
  // Se mira antes de marcarlo: un dominio que se ha ido ya no se empareja con su cuota.
  const cuota = cuotaAlSalir(d);
  // También la incluida en un plan (0 €): viva y sin su dominio, el siguiente de la cuenta no cuadraría con su cuota.
  // También la que está en pausa por impago: su factura sale igual.
  const termina = cuota && cuota.status !== 'cancelled' ? cuota : null;
  const extension = terminacion(d.dominio);
  const sinIdentificar = !cuota && !!d.workspace_id && cuotasDeDominio(d.workspace_id).some((c) => c.status !== 'cancelled' && !estaIncluida(c) && (c.extension ?? extension) === extension);
  const facturaId = d.workspace_id && buscarFacturaDeRenovacion(d.workspace_id, d.dominio, expiraMs, 'issued');
  const factura = facturaId ? getInvoice(facturaId) : undefined;
  const pagadaId = d.workspace_id && !(cuota && estaIncluida(cuota)) && periodo(d.dominio, expiraMs)?.estado !== 'hecha' && buscarFacturaDeRenovacion(d.workspace_id, d.dominio, expiraMs, 'paid');
  const pagada = pagadaId ? getInvoice(pagadaId) : undefined;
  // A la vez: con el dominio fuera y la cuota viva, se facturaría cada año.
  transaction(() => {
    negocioRun('UPDATE registros_dominio SET trasladado_at = ?, cuota_terminada = ?, updated_at = ? WHERE id = ?', nowMs, termina?.id ?? null, nowMs, d.id);
    if (termina) updateSubscription(termina.id, { status: 'cancelled', cancelled_at: Date.now() });
  });
  resolveAlertsByDedupe(`renovacion-dominio:${d.dominio}:${expiraMs}`);
  auditSystem('domain_transferred_out', d.dominio, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
  if (termina) auditSystem('domain_fee_ended', `${d.dominio}: trasladado a otro proveedor`, { type: 'workspace', id: termina.workspace_id });
  await avisarAdministracion(d, expiraMs, 'Dominio trasladado a otro proveedor', [
    `El dominio ya no está en la cuenta del registrador. No se enviarán más avisos sobre él${termina && !estaIncluida(termina) ? ' y su cuota anual ha terminado: no se volverá a facturar' : ''}.`,
    ...(sinIdentificar ? ['La cuenta tiene cuotas de dominio y no se sabe cuál es la suya: termina la que corresponda para que no se vuelva a facturar.'] : []),
    ...(factura ? [`La factura ${factura.number ?? factura.id} de su renovación sigue emitida y sin cobrar: emite su rectificativa.`] : []),
    ...(pagada ? [`La factura ${pagada.number ?? pagada.id} de su renovación está pagada y el dominio se ha ido sin renovar: devuelve ese importe.`] : []),
    `Si no lo ha trasladado el cliente, compruébalo en el panel del registrador. Durante ${DIAS_TITULAR} días se sigue consultando: si vuelve a aparecer, continúan los avisos.`,
  ], undefined, avisoDeTraslado(d.dominio, expiraMs));
}

const avisoDeTraslado = (dominio: string, expiraMs: number): string => `dominio-trasladado:${dominio}:${expiraMs}`;

/** ¿Lo ha pedido alguien después de irse, o lo ha pedido otra cuenta con el alta de su web? */
const loHanPedido = (d: FilaDominio): boolean =>
  !!negocioGet(
    `SELECT 1 FROM traslados_entrada WHERE dominio = ? AND (estado IN ('presupuesto', 'en_curso') OR created_at >= ?)
     UNION ALL SELECT 1 FROM altas_web WHERE lower(dominio) = ? AND workspace_id IS NOT ? AND estado <> 'cancelada' LIMIT 1`,
    d.dominio, d.fuera_desde ?? d.trasladado_at, d.dominio, d.workspace_id,
  );

/**
 * ¿Es el mismo registro que se dio por trasladado? Quien compra un dominio puede traerlo
 * antes de 30 días, y devolverlo a la cuenta anterior sería dárselo a otro y cobrárselo.
 */
async function esElMismo(d: FilaDominio, expiraMs: number | null): Promise<boolean> {
  if (loHanPedido(d) || (d.expira_at !== null && expiraMs !== null && Math.abs(expiraMs - d.expira_at) > DAY)) return false;
  // Un .es conserva su caducidad al cambiar de manos: sin las dos referencias, no se sabe.
  const sinReferencia = !d.dominio.endsWith('.es');
  if (!d.referencia) return sinReferencia;
  const actual = await buscarEnRegistradores(d.dominio);
  return actual?.referencia ? actual.referencia === d.referencia : sinReferencia;
}

/**
 * Dominio dado por trasladado hace poco: si el registrador vuelve a responder por él y es
 * el mismo, no lo era y siguen los avisos. Si puede ser de otro, lo decide una persona.
 */
async function vuelveAEstar(d: FilaDominio, nowMs: number): Promise<boolean> {
  if (!tocaPreguntar(d, DAY, nowMs)) return false;
  let mismo: boolean;
  try {
    mismo = await esElMismo(d, await caducidadEnRegistrador(d.dominio));
  } catch (err) {
    if (err instanceof RegistradorError) return false;
    throw err;
  }
  if (!mismo) {
    const clave = `dominio-reaparece:${d.dominio}:${d.id}`;
    if (!yaAvisado(clave)) {
      await avisarAdministracion(d, d.expira_at ?? nowMs, 'Dominio trasladado que vuelve a estar en Nubimio', [
        'El dominio se trasladó a otro proveedor y vuelve a estar en la cuenta del registrador, pero puede haberlo traído otra persona. No se ha devuelto a la cuenta anterior ni se ha reactivado su cuota.',
        'Comprueba en el registrador quién es el titular y añádelo a la cuenta que corresponda.',
      ], undefined, clave);
    }
    return false;
  }
  const cuota = d.cuota_terminada;
  d.trasladado_at = null;
  d.fuera_desde = null;
  d.cuota_terminada = null;
  transaction(() => {
    negocioRun('UPDATE registros_dominio SET trasladado_at = NULL, fuera_desde = NULL, cuota_terminada = NULL, updated_at = ? WHERE id = ?', nowMs, d.id);
    if (cuota && d.workspace_id && finDeContrato(d.workspace_id) === null) {
      // Vuelve como estaría sin el traslado: en pausa si lo estaba a mano o si la cuenta sigue suspendida.
      const pausa = getSubscription(cuota)?.paused_by === 'manual' ? 'manual' : suspendidaPorImpago(d.workspace_id) ? 'dunning' : null;
      updateSubscription(cuota, { status: pausa ? 'paused' : 'active', paused_by: pausa, cancelled_at: null });
    }
  });
  if (d.expira_at) resolveAlertsByDedupe(avisoDeTraslado(d.dominio, d.expira_at));
  auditSystem('domain_transfer_undone', d.dominio, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
  return true;
}

// Una coincidencia por orden sirve para mostrar información, nunca para cancelar.
function cuotaAlSalir(d: FilaDominio) {
  if (!d.workspace_id) return null;
  const cuota = cuotaParaCierreRegistral(d.workspace_id, d.id);
  if (!cuota && cuotasDeDominio(d.workspace_id).some((c) => c.status !== 'cancelled' && (c.extension === null || c.extension === terminacion(d.dominio)))) {
    fireWorkspaceAlert({
      workspaceId: d.workspace_id, severity: 'warning', type: 'negocio', quiet: true,
      title: 'Revisa la cuota del dominio antes de facturar',
      message: `No se ha cancelado ninguna cuota para ${d.dominio}. Comprueba el registro y las anualidades pendientes antes del próximo cobro.`,
      dedupeKey: `dominio-cuota-ambigua:${d.id}`,
    });
  }
  return cuota;
}

/**
 * Un dominio perdido no se vuelve a facturar: termina su cuota. La factura
 * emitida y sin pagar la decide una persona (anularla es un acto fiscal).
 */
async function darPorCaducado(d: FilaDominio, p: FilaRenovacion, expiraMs: number): Promise<void> {
  // Se mira antes de marcarlo: un dominio caducado ya no se empareja con su cuota.
  const cuota = cuotaAlSalir(d);
  const termina = !!cuota && !estaIncluida(cuota);
  // A la vez: con el periodo cerrado y la cuota viva, se facturaría cada año un dominio perdido.
  transaction(() => {
    marcarPeriodo(p.id, { estado: 'caducado' });
    if (termina) updateSubscription(cuota.id, { status: 'cancelled', cancelled_at: Date.now() });
  });
  resolveAlertsByDedupe(`renovacion-dominio:${d.dominio}:${expiraMs}`);
  resolveAlertsByDedupe(claveCaducadoSinAviso(d, expiraMs));
  if (!termina) return;
  auditSystem('domain_fee_ended', `${d.dominio}: caducado sin pagar`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
  const facturaId = d.workspace_id && buscarFacturaDeRenovacion(d.workspace_id, d.dominio, expiraMs, 'issued');
  const factura = facturaId ? getInvoice(facturaId) : undefined;
  await avisarAdministracion(d, expiraMs, 'Dominio caducado sin pagar', [
    'La renovación no se ha pagado y ha terminado el plazo de gestión automática de Nubimio. Comprueba con el registrador si aún es recuperable. Su cuota anual queda cancelada y no se volverá a facturar.',
    ...(factura ? [`La factura ${factura.number ?? factura.id} sigue emitida y sin cobrar. ${esFacturaDeUnDominio(factura) ? 'No se reclama: emite su rectificativa.' : 'Si no se va a reclamar, emite su rectificativa.'}`] : []),
  ], undefined, `dominio-caducado:${d.dominio}:${expiraMs}`);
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

const comoSeRenovo = (p: FilaRenovacion): string =>
  p.estado !== 'automatica' ? 'renovado en el panel del registrador' : p.factura_id ? 'renovado por Cloudflare tras cobrar la renovación' : 'renovado por Cloudflare, incluido en su plan';

/** Lo que toca a un dominio en este ciclo. Lanza solo errores inesperados (los aísla quien llama). */
async function renovarDominio(d: FilaDominio, nowMs: number): Promise<void> {
  // 1. Caducidad: la que dio el registrador o, si no la dio, el alta más un año.
  let expira = d.expira_at;
  if (!expira) {
    expira = unAnoDespues(d.created_at);
    negocioRun('UPDATE registros_dominio SET expira_at = ? WHERE id = ?', expira, d.id);
    d.expira_at = expira;
  }

  // Un año cerrado no tiene nada pendiente; el siguiente es otro periodo.
  const previo = periodo(d.dominio, expira);

  // 2. No invertir una orden Cloudflare aún pendiente mientras conserva su cobro.
  //     Si dejó de contar como pagada, volver a desactivar sin suponer que la orden anterior terminó.
  const pagada = d.workspace_id ? facturaDeRenovacion(d.workspace_id, d.dominio, expira) : null;
  const terminados = sinServicios(d);
  // Incluido en un plan de cuota mensual: lo pagan sus meses y no tiene una factura propia. Se mira en cada ciclo
  // hasta que termina el plazo para recuperarlo: si se pone al corriente, se renueva; si deja de estarlo, no.
  const coberturaAhora = (): Cobertura | null =>
    !terminados && d.workspace_id && nowMs >= expira - AVISO_SIN_COBRO_DIAS * DAY && !facturaDeRenovacion(d.workspace_id, d.dominio, expira)
      ? coberturaDelPlan(d.workspace_id, d.dominio, nowMs)
      : null;
  const loCubre = (c: Cobertura | null): boolean => c?.motivo === 'cubierto' && nowMs <= expira + graciaMs(d);
  /** Hay con qué pagarla: su factura cobrada o el plan que la incluye. */
  const autorizada = !!pagada || loCubre(coberturaAhora());
  const ordenCfEnCurso = d.registrador === 'cloudflare' && ['activando', 'desactivando'].includes(d.renovacion_auto ?? '');
  const cobradaCf = d.registrador === 'cloudflare' && (previo?.estado === 'automatica' || ordenCfEnCurso) && autorizada;
  const activarPendiente = d.registrador === 'cloudflare' && d.renovacion_auto === 'activando' && cobradaCf;
  // Cobrada y ya intentada: los avisos piden renovarlo en el panel del proveedor, y apagar
  // aquí su ajuste desharía lo que una persona haya hecho allí.
  const enManosDeAlguien = autorizada && (previo?.estado === 'fallida' || previo?.estado === 'en_curso' || previo?.estado === 'caducado');
  // Un ajuste externo puede revertir lo que Skyway confirmó meses antes. Leer una vez
  // al día durante los 45 días anteriores, sin dar por buena una lectura incompleta.
  // Con la renovación cobrada no se lee: encendida, la renueva el registrador.
  if (!autorizada && d.renovacion_auto === 'desactivada' && nowMs >= expira - AVISO_SIN_SERVICIOS_DIAS * DAY && nowMs < expira
      && nowMs - (modosPreguntados.get(d.id) ?? 0) >= DAY) {
    modosPreguntados.set(d.id, nowMs);
    try {
      if (await renovacionAutomaticaEnRegistrador(d.dominio)) d.renovacion_auto = 'pendiente';
    } catch (e) {
      // No confirmar la baja ni operar si falta la identidad. El paso siguiente
      // pide el ajuste al proveedor con su propia verificación y lo reintenta.
      d.renovacion_auto = 'pendiente';
    }
  }
  if (!enManosDeAlguien && (!cobradaCf || previo?.estado !== 'automatica' || d.renovacion_auto === 'desactivando') && !activarPendiente && d.renovacion_auto !== 'desactivada') {
    try {
      await desactivarRenovacionAutomatica(d.dominio);
      d.renovacion_auto = 'desactivada';
      auditSystem('domain_autorenew_off', d.dominio, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
    } catch (err) {
      d.renovacion_auto = d.registrador === 'cloudflare' && (ordenCfEnCurso || previo?.estado === 'automatica') ? 'desactivando' : 'pendiente';
      if (!(err instanceof RegistradorError)) throw err;
    } finally {
      negocioRun('UPDATE registros_dominio SET renovacion_auto = ? WHERE id = ?', d.renovacion_auto, d.id);
    }
  }

  if (d.registrador === 'cloudflare' && (previo?.estado === 'automatica' || ordenCfEnCurso) && !cobradaCf) {
    const clave = `dominio-cobro-revisar:${d.dominio}:${expira}`;
    if (!yaAvisado(clave)) await avisarAdministracion(d, expira, 'Revisar la renovación de Cloudflare', [
      'El cobro que autorizaba la renovación ya no consta. La orden anterior puede haber renovado el dominio.',
      d.renovacion_auto === 'desactivada' ? 'El registrador confirma la renovación automática desactivada.' : 'La desactivación todavía no está confirmada.',
      'Comprueba la fecha y el cargo en el registrador antes de decidir una rectificación.',
    ], undefined, clave);
    // Mantener la conciliación de la fecha en los siguientes pasos. No iniciar otro cargo.
  }
  const sinCobroCf = d.registrador === 'cloudflare' && (previo?.estado === 'automatica' || ordenCfEnCurso) && !cobradaCf;

  // 2 bis. Servidores de nombres de Cloudflare en Dondominio.
  await comprobarNameservers(d, nowMs);

  if (previo?.estado === 'hecha') return;
  let p = previo;

  // 2 ter. Su titular puede llevárselo en cualquier momento, también con servicios contratados, y con ellos
  //        terminados, renovarlo. Pasada la caducidad ya no es un traslado: el registrador lo retira.
  if (nowMs < expira && p?.estado !== 'en_curso') {
    if (tocaPreguntar(d, p ? REPETIR_MS : DAY, nowMs)) {
      const actual = await caducidadAdelantada(d, expira);
      if (actual === 'fuera') return anotarFuera(d, expira, nowMs);
      if (actual !== 'sin_respuesta' && d.fuera_desde) {
        d.fuera_desde = null;
        negocioRun('UPDATE registros_dominio SET fuera_desde = NULL WHERE id = ?', d.id);
      }
      const fila = typeof actual === 'number' ? p ?? ((terminados || ordenCfEnCurso) ? abrirPeriodo(d, expira, 'sin_cobrar', pagada, nowMs) : null) : null;
      if (fila && typeof actual === 'number') return renovado(d, fila.id, actual, sinCobroCf ? null : fila.factura_id, sinCobroCf ? 'caducidad confirmada; revisar el cobro anterior' : comoSeRenovo(fila));
    }
    if (d.fuera_desde) return; // en duda: ni aviso ni renovación hasta saberlo
  }
  if (nowMs < expira - VENTANA_RENOVAR_DIAS * DAY) return;

  // 3. Una renovación pedida antes cuyo resultado no se supo: se pregunta antes de repetir.
  if (p?.estado === 'en_curso') {
    let actual: number | null = null;
    try {
      actual = await caducidadConfirmada(d);
    } catch {
      await ultimoAviso(d, expira, p, nowMs);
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
        `Se solicitó la renovación del dominio, ${p.factura_id ? 'ya cobrada' : 'incluida en su plan'}, y el registrador no la confirma: la caducidad no ha cambiado.`,
        'No se vuelve a intentar automáticamente para no pagarla dos veces. Compruébalo en el panel del registrador y renuévalo allí si es necesario.',
      ]);
    }
    return;
  }

  // 3 bis. Con el periodo abierto, puede haberlo renovado Cloudflare o una persona en el panel del registrador.
  if (p && nowMs < expira + PREGUNTAR_TRAS_CADUCAR_DIAS * DAY && tocaPreguntar(d, REPETIR_MS, nowMs)) {
    const actual = await caducidadAdelantada(d, expira);
    if (typeof actual === 'number') {
      renovado(d, p.id, actual, sinCobroCf ? null : p.factura_id, sinCobroCf ? 'caducidad confirmada; revisar el cobro anterior' : comoSeRenovo(p));
      return;
    }
  }
  // La autorización de cobro puede desaparecer: se comprueba la fecha, pero no se presenta como cobrada.
  if (p?.estado === 'automatica' && !cobradaCf) {
    if (d.renovacion_auto !== 'desactivada') return;
    // Confirmada la desactivación, este periodo vuelve al circuito sin cobro.
    // La alerta de conciliación conserva la revisión del cargo anterior; no se
    // rectifica ni se reembolsa aquí. Si se cobró de nuevo, se comprueba de nuevo.
    marcarPeriodo(p.id, { estado: 'sin_cobrar', factura_id: null, ultimo_error: null, ultimo_aviso_at: null });
    p = periodo(d.dominio, expira);
  }
  // Si volvió a constar el cobro tras desactivar, no presentar una renovación apagada
  // como activa: volver al paso 5 (con su plazo y comprobaciones).
  if ((p?.estado === 'automatica' && d.renovacion_auto === 'activa') || p?.estado === 'fallida') return ultimoAviso(d, expira, p, nowMs);

  const factura = d.workspace_id ? facturaDeRenovacion(d.workspace_id, d.dominio, expira) : null;

  // 3 ter. Perdido: si se cobra después, hay que devolver el importe o recuperarlo, y lo decide una persona.
  if (p?.estado === 'caducado') {
    if (!factura) return;
    return avisarUnaVez(p, 'aviso_tarde_at', nowMs, () =>
      avisarAdministracion(d, expira, 'Dominio cobrado fuera de plazo', [
        'Se ha cobrado la renovación de un dominio que ya se había dado por caducado. No se renueva automáticamente.',
        'Comprueba en el panel del registrador si todavía se puede recuperar. Si no, emite la rectificativa y devuelve el importe al cliente.',
      ], undefined, `dominio-cobrado-tarde:${d.dominio}:${expira}`),
    );
  }

  // 3 quater. Sin factura propia: lo que dice el plan que lo incluye, leído otra vez tras las consultas de arriba.
  const plan = factura ? null : coberturaAhora();
  const incluido = loCubre(plan);
  const cubierta = factura ? 'está cobrada' : 'va incluida en su plan';
  /** Justo antes de una orden que cuesta dinero: nada de lo que la autoriza ha cambiado. */
  const sigueAutorizada = (): boolean =>
    !!d.workspace_id && facturaDeRenovacion(d.workspace_id, d.dominio, expira) === factura && (!!factura || loCubre(coberturaAhora()));

  // 4. Sin cobro: no se renueva nada. Se avisa al cliente y a la administración y,
  //    pasada la gracia, se da por caducado.
  if (!factura && !incluido) {
    if (nowMs < expira - (terminados ? AVISO_SIN_SERVICIOS_DIAS : AVISO_SIN_COBRO_DIAS) * DAY) return;
    // Pudo pagar con el servidor parado: ni se le reclama ni se da por perdido hasta haber leído los cobros.
    const emitida = d.workspace_id ? buscarFacturaDeRenovacion(d.workspace_id, d.dominio, expira, 'issued') : null;
    const porLeer = plan?.motivo === 'vencida' ? plan.factura : emitida ? getInvoice(emitida) : undefined;
    if (porLeer && lecturaDeCobros([porLeer], nowMs) === 'esperar') return;
    if (!p) {
      p = abrirPeriodo(d, expira, 'sin_cobrar', null, nowMs) ?? undefined;
      if (!p) return;
      auditSystem('domain_renewal_unpaid', `${d.dominio} (${nombreCuenta(d.workspace_id)}), caduca el ${fechaUtc(expira)}`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
    }
    if (nowMs > expira + graciaMs(d)) {
      const actual = await caducidadAdelantada(d, expira);
      if (typeof actual === 'number') renovado(d, p.id, actual, null, 'renovado en el panel del registrador');
      else if (actual !== 'sin_respuesta' || nowMs > expira + PREGUNTAR_TRAS_CADUCAR_DIAS * DAY) await darPorCaducado(d, p, expira);
      return;
    }
    await avisarSinCobro(d, expira, p, terminados, plan, nowMs);
    await avisarCaducado(d, expira, p, terminados, plan, nowMs);
    await ultimoAviso(d, expira, p, nowMs);
    return;
  }

  // 5. Cobrado, en Cloudflare: se enciende su renovación automática, que renueva en
  //    los 30 días anteriores a caducar. La caducidad guardada no avanza hasta que
  //    Cloudflare la confirma (3 bis).
  if (d.registrador === 'cloudflare') {
    const ahora = Date.now();
    if (nowMs >= expira - CLOUDFLARE_ULTIMO_INTENTO_DIAS * DAY) {
      const fila = p ?? abrirPeriodo(d, expira, 'fallida', factura, ahora);
      if (!fila) return;
      auditSystem('domain_renewal_failed', `${d.dominio}: cobrado cuando Cloudflare ya no renueva automáticamente`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
      const avisado = await avisarAdministracion(d, expira, 'Dominio cobrado: renovación manual necesaria', [
        `${factura ? 'La renovación del dominio se ha cobrado' : 'El plan que incluye el dominio se ha puesto al corriente'} cuando Cloudflare ya no lo renueva automáticamente: su último intento es la víspera de la caducidad.`,
        'Renuévalo hoy en el panel de Cloudflare. Cloudflare suele admitir la renovación manual hasta 40 días después de la caducidad; comprueba el plazo concreto en su panel. La fecha nueva se actualizará automáticamente en Skyway.',
      ], undefined, `dominio-a-mano:${d.dominio}:${expira}`);
      // Si el aviso no ha salido, lo repite `ultimoAviso`.
      marcarPeriodo(fila.id, { estado: 'fallida', factura_id: factura, ultimo_error: 'Cobrado cuando Cloudflare ya no renueva automáticamente.', ultimo_aviso_at: avisado ? nowMs : null });
      return;
    }
    if (d.renovacion_auto !== 'desactivada' && !activarPendiente) {
      const clave = `dominio-verificar-antes:${d.dominio}:${expira}`;
      if (nowMs >= expira - AVISO_SIN_COBRO_DIAS * DAY && !yaAvisado(clave)) await avisarAdministracion(d, expira, 'Renovación de Cloudflare pendiente de comprobar', [`La renovación ${cubierta}, pero el modo del registrador aún no está confirmado. Compruébalo antes de operar.`], undefined, clave);
      return;
    }
    if (!sigueAutorizada()) return;
    negocioRun("UPDATE registros_dominio SET renovacion_auto = 'activando', updated_at = ? WHERE id = ?", ahora, d.id);
    try {
      await activarRenovacionAutomatica(d.dominio);
    } catch (err) {
      const e = err instanceof RegistradorError ? err : null;
      if (!e || e.code === 'red') {
        if (nowMs >= expira - AVISO_SIN_COBRO_DIAS * DAY) {
          const clave = `dominio-verificar-antes:${d.dominio}:${expira}`;
          if (!yaAvisado(clave)) await avisarAdministracion(d, expira, 'Renovación de Cloudflare pendiente de confirmar', [`La renovación ${cubierta}, pero el registrador no ha confirmado la renovación automática. Comprueba la orden antes de repetirla.`], undefined, clave);
        }
        return; // sigue 'activando'; se consulta el estado, nunca se interpreta como activada
      }
      negocioRun("UPDATE registros_dominio SET renovacion_auto = 'pendiente', updated_at = ? WHERE id = ?", ahora, d.id);
      const fila = p ?? abrirPeriodo(d, expira, 'fallida', factura, ahora);
      if (!fila) return;
      marcarPeriodo(fila.id, { estado: 'fallida', factura_id: factura, ultimo_error: errorTexto(err) });
      auditSystem('domain_renewal_failed', `${d.dominio}: ${errorTexto(err).slice(0, 200)}`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
      await avisarAdministracion(d, expira, 'No se ha podido renovar el dominio', [
        `La renovación del dominio ${cubierta}, pero Cloudflare no ha aceptado activar su renovación automática.`,
        'Renuévalo en el panel de Cloudflare.',
      ], errorTexto(err));
      return;
    }
    negocioRun("UPDATE registros_dominio SET renovacion_auto = 'activa', updated_at = ? WHERE id = ?", ahora, d.id);
    // El último aviso de antes era por falta de cobro: si Cloudflare no renueva, hace falta otro.
    if (p) marcarPeriodo(p.id, { estado: 'automatica', factura_id: factura, ultimo_aviso_at: null });
    else abrirPeriodo(d, expira, 'automatica', factura, ahora);
    resolveAlertsByDedupe(`renovacion-dominio:${d.dominio}:${expira}`);
    resolveAlertsByDedupe(`dominio-verificar-antes:${d.dominio}:${expira}`);
    auditSystem('domain_autorenew_on', `${d.dominio}: renovación ${factura ? 'cobrada' : 'incluida en su plan'}`, d.workspace_id ? { type: 'workspace', id: d.workspace_id } : undefined);
    return;
  }

  // 6. DonDominio: solo enviar la orden si la lectura vigente confirma el dominio,
  //    modo manual y que está en plazo. La caducidad local puede ser estimada.
  let vigente: number;
  let yaRenovado = false;
  try {
    const v = await vigenciaEnRegistrador(d.dominio);
    if (d.referencia && v.referencia !== d.referencia) throw new Error('La referencia del dominio no coincide.');
    if (v.expiraMs === null) throw new Error('El registrador no confirma la caducidad.');
    vigente = v.expiraMs;
    yaRenovado = v.estado === 'active' && vigente > expira + 30 * DAY;
    if (vigente > expira + 30 * DAY && !yaRenovado) throw new Error('El registrador aún no ha confirmado la renovación.');
    if (!yaRenovado && (!(v.estado === 'active' || v.estado === 'expired-renewgrace') || !v.renovable || v.modo !== 'manual' || d.renovacion_auto !== 'desactivada')) {
      throw new Error('El estado, plazo o modo de renovación no está confirmado.');
    }
  } catch {
    if (nowMs >= expira - AVISO_SIN_COBRO_DIAS * DAY) {
      const clave = `dominio-verificar-antes:${d.dominio}:${expira}`;
      if (!yaAvisado(clave)) await avisarAdministracion(d, expira, 'Renovación de DonDominio pendiente de comprobar', [
        `La renovación ${cubierta}, pero falta una lectura válida del registrador. No se ordenará sin confirmarla.`,
        'Comprueba el dominio, el plazo y la renovación manual en el panel del proveedor.',
      ], undefined, clave);
    }
    // Sin lectura no se abre periodo y `ultimoAviso` no llega: el de los 7 días sale de aquí.
    const ultimo = `dominio-ultimo-aviso:${d.dominio}:${expira}`;
    if (nowMs >= expira - ULTIMO_AVISO_DIAS * DAY && nowMs <= expira + graciaMs(d) && !yaAvisado(ultimo)) {
      await avisarAdministracion(d, expira, 'Dominio a punto de caducar sin renovar', [
        `La renovación del dominio ${cubierta} y sigue sin poder comprobarse en el registrador. Al caducar dejarán de funcionar la web y el correo del cliente.`,
        'Compruébalo hoy en el panel del registrador y renuévalo allí si es necesario.',
      ], undefined, ultimo);
    }
    return;
  }

  // 7. Reserva del periodo ANTES de pedir la renovación. La clave
  //    única (dominio, caducidad) y el UPDATE condicionado hacen que solo una
  //    pasada la pague.
  if (!sigueAutorizada()) return;
  const ahora = Date.now();
  let filaId: string;
  if (p) {
    if (negocioRun("UPDATE renovaciones_dominio SET estado = 'en_curso', factura_id = ?, updated_at = ? WHERE id = ? AND estado = 'sin_cobrar'", factura, ahora, p.id) !== 1) return;
    filaId = p.id;
  } else {
    const fila = abrirPeriodo(d, expira, 'en_curso', factura, ahora);
    if (!fila) return;
    filaId = fila.id;
  }
  if (yaRenovado) {
    // Ya renovado, por ejemplo a mano en el panel del registrador: no se paga otro año.
    renovado(d, filaId, vigente, factura, 'ya constaba renovado en el registrador');
    return;
  }
  try {
    const r = await renovarEnRegistrador(d.dominio, vigente);
    if (r.expiraMs && r.expiraMs > vigente + 30 * DAY) renovado(d, filaId, r.expiraMs, factura, factura ? 'renovado un año tras cobrar la renovación' : 'renovado un año, incluido en su plan');
    else marcarPeriodo(filaId, { ultimo_error: 'La orden fue admitida, pero la nueva caducidad todavía no está confirmada.' });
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
        `La renovación del dominio ${cubierta}, pero el registrador la ha rechazado.`,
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
      "SELECT id, dominio, workspace_id, registrador, referencia, expira_at, renovacion_auto, ns_comprobado_at, ns_correcciones, created_at, titular_nombre, titular_correo, fuera_desde, trasladado_at, cuota_terminada FROM registros_dominio WHERE estado = 'hecho' AND (trasladado_at IS NULL OR trasladado_at > ?) ORDER BY dominio",
      nowMs - DIAS_TITULAR * DAY,
    );
  } catch {
    return;
  }
  for (const d of dominios) {
    try {
      if (d.trasladado_at && !(await vuelveAEstar(d, nowMs))) continue;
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
