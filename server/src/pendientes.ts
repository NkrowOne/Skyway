/**
 * «Pendiente»: la bandeja del propietario. Reúne en una sola lista lo que
 * tiene que hacer a mano (registrar un cobro, emitir un borrador, contestar
 * una solicitud) y lo que puede pasar sin que se entere (un correo que no
 * sale, una activación atascada, el disco casi lleno), cada cosa con el enlace
 * a la pantalla donde se resuelve.
 *
 * Reglas del módulo:
 * - Solo lectura y sin red: cada elemento sale de datos que ya están en la
 *   base (o de lo último que guardó quien sí sale a la red: el estado de los
 *   servidores, el de Let's Encrypt). Lo pide el panel cada minuto.
 * - Sin N+1: una consulta por recolector, con su límite. Lo que se queda
 *   fuera se anuncia con `hayMas`, nunca se calla.
 * - Nada de secretos ni de costes: los importes son siempre lo que se cobra
 *   al cliente (la IA, a precio de venta), y de las claves solo se sabe si
 *   existen.
 */
import { destinoDeAlerta } from './alertasdestino';
import { enNubimio } from './enlacenubimio';
import { legalConfigurado } from './legal';
import {
  anyProviderConfigured,
  currentCycleStartMs,
  getAiAccountDefaults,
  getAllowedModels,
  getGlobalBillingMode,
  getProviderApiKey,
  providerOf,
} from './aigateway';
import { getBillingAutomation } from './billingsettings';
import { cuentasConBuzonesPorRevisar } from './buzonescontratados';
import { preciosFueraDeCondiciones } from './condicionescorreo';
import { adminNotifyEmail, fechaCorreo, getPortalSettings } from './brandmail';
import { FilaRespuesta, textoAviso, vistaBuzones } from './captacionrespuestas';
import { estadoDelCobro } from './cobroretirado';
import { getBillingProfile } from './company';
import { vendeIa } from './conexiones';
import { getFallbackSmtp, getMailTransport, mailReady, motivoDeEnvio, smtpConfigured } from './correo';
import { getInvoice, getSetting, getWorkspace, negocioAll, negocioGet, setSetting } from './db';
import { hostDisk } from './disk';
import { encargosPorAprobar } from './encargosweb';
import { paradaIaInterna } from './iainterna';
import { mailwayConfigured } from './mailway';
import { ContratoPorRevisar, contratosPorRevisar } from './fincontrato';
import { LINEA_TRASLADO } from './nombrescatalogo';
import { channelsConfigured } from './notify';
import { ACTOR_PRESUPUESTO_CORREO } from './correopresupuestointencion';
import { SIN_TOCAR } from './presupuestointeresado';
import { parseProvision, provisioningLines } from './provision';
import { computeQuoteTotals, getQuoteSettings, QuoteLine } from './quotes';
import { muestraInteres } from './respuestaspanel';
import { pendienteDeFactura } from './saldofacturas';
import { skywayPublicUrl } from './sso';
import { DIAS_CONTACTO_SIN_CERTIFICADO, DIAS_PARA_SUPRIMIR, certificadosEnEspera, contratosPorCerrar, envioCertificados, peticionesFueraDePlazo } from './supresion';
import { tlsBlocked } from './tls';
import type { AlertRow } from './types';
import { MILLARES_SIEMPRE, safeParse } from './util';
import { plazosFiscalesPendientes } from './plazosfiscales';
import { DIAS_AVISO_CERTIFICADO, DIAS_URGENTE_CERTIFICADO, FALLOS_PARA_AVISAR } from './vigiladominios';
import { estadoTopeIa } from './topeia';
import { esperaPersona } from './trasladocom';

export type Gravedad = 'urgente' | 'atencion' | 'info';

export type GrupoPendiente = 'cobros' | 'servicios' | 'ventas' | 'facturacion' | 'correo' | 'ia' | 'plataforma' | 'puesta_en_marcha';

export interface Pendiente {
  /** Estable mientras dure el asunto: sirve para omitirlo y para no repetir su alerta. */
  id: string;
  tipo: string;
  grupo: GrupoPendiente;
  gravedad: Gravedad;
  titulo: string;
  detalle: string;
  cuenta: { id: string; nombre: string } | null;
  /** Ruta del panel donde se resuelve. */
  enlace: string;
  /** Si se resuelve en el panel de Nubimio, su dirección allí (`enlacenubimio.ts`). */
  enNubimio?: string;
  /** Texto del enlace (en infinitivo). */
  accion: string;
  /** Desde cuándo está pendiente (ms); null en lo que no tiene fecha (la puesta en marcha). */
  desde: number | null;
  /** En las filas de alertas, su tipo: con él, el panel de Nubimio separa lo que lleva el equipo. */
  alerta?: string;
  /** El propietario puede decidir que no le aplica y quitarlo de la lista. */
  omitible: boolean;
  omitido: boolean;
}

export interface TotalesPendientes {
  urgente: number;
  atencion: number;
  info: number;
  total: number;
}

export interface ResultadoPendientes {
  pendientes: Pendiente[];
  totales: TotalesPendientes;
  /** Cuántos de los que aplican ahora ha omitido el propietario. */
  omitidos: number;
  /** Algún recolector ha llegado a su límite: hay más de lo que se enseña. */
  hayMas: boolean;
  /**
   * Alguna revisión ha fallado y puede faltar algo. Quien cierra avisos porque
   * «ya no está pendiente» tiene que saberlo: no ver un asunto no es que esté resuelto.
   */
  incompleta: boolean;
  generadoEn: number;
}

type Borrador = Omit<Pendiente, 'omitido' | 'omitible'> & { omitible?: boolean };

const HORA = 3_600_000;
const DIA = 86_400_000;
/** Elementos por recolector: de sobra para un día normal y acotado en uno malo. */
const LIMITE = 25;
/** Tope de la lista entera que viaja al panel. */
const LIMITE_TOTAL = 120;
/** Un presupuesto aceptado que sigue sin cobrar pasa a urgente a la semana. */
const DIAS_COBRO_URGENTE = 7;
/** Una solicitud sin contestar pasa a urgente a las 12 horas: la web promete responder en menos de 24 (Eduardo, 27-12-2026). */
const HORAS_SOLICITUD_URGENTE = 12;
/** La respuesta de un negocio a una propuesta no lleva ese plazo: a los dos días. */
const HORAS_RESPUESTA_URGENTE = 48;
/** Margen para avisar de que un presupuesto enviado caduca. */
const DIAS_AVISO_CADUCIDAD = 3;
/** Una activación que lleva este rato en cola ya no es «en curso»: algo la retiene. */
const MIN_ACTIVACION_ATASCADA = 30;
/** Ventana en la que un fallo de envío sigue siendo algo que revisar. */
const DIAS_CORREO_FALLIDO = 7;
/** Un correo devuelto se enseña mientras se conoce su asunto (`DIAS_ASUNTO`, en plazos.ts). */
const DIAS_CORREO_DEVUELTO = 30;
/** El ciclo de facturación se reintenta cada 10 minutos: un error más antiguo ya se resolvió. */
const MIN_ERROR_CICLO = 30;
const DISCO_ATENCION = 85;
const DISCO_URGENTE = 95;
const IA_ATENCION = 80;

const ORDEN_GRAVEDAD: Record<Gravedad, number> = { urgente: 0, atencion: 1, info: 2 };
const ORDEN_GRUPO: Record<GrupoPendiente, number> = {
  cobros: 0,
  servicios: 1,
  ventas: 2,
  facturacion: 3,
  correo: 4,
  ia: 5,
  plataforma: 6,
  puesta_en_marcha: 7,
};

// ---------------------------------------------------------------------------
// Textos
// ---------------------------------------------------------------------------

function importe(cents: number, currency: string | null | undefined): string {
  try {
    return new Intl.NumberFormat('es-ES', { style: 'currency', currency: (currency || 'EUR').toUpperCase(), ...MILLARES_SIEMPRE }).format(cents / 100);
  } catch {
    // Una moneda que `Intl` no conoce no puede dejar la bandeja sin pintar.
    return `${(cents / 100).toFixed(2)} ${currency ?? ''}`.trim();
  }
}

function plural(n: number, uno: string, varios: string): string {
  return `${n} ${n === 1 ? uno : varios}`;
}

/** «hoy», «ayer» o «hace N días», para las frases del detalle. */
function hace(ts: number, ahora: number): string {
  const dias = Math.floor((ahora - ts) / DIA);
  if (dias <= 0) return 'hoy';
  if (dias === 1) return 'ayer';
  return `hace ${dias} días`;
}

function recorta(texto: string | null | undefined, max = 160): string {
  const limpio = (texto ?? '').replace(/\s+/g, ' ').trim();
  return limpio.length > max ? `${limpio.slice(0, max - 1)}…` : limpio;
}

function lista(nombres: string[], max = 3): string {
  const vistos = nombres.slice(0, max).join(', ');
  return nombres.length > max ? `${vistos} y ${nombres.length - max} más` : vistos;
}

const cuentaDe = (id: string | null, nombre: string | null): Pendiente['cuenta'] => (id && nombre ? { id, nombre } : null);

// ---------------------------------------------------------------------------
// Cobros y servicios de los presupuestos aceptados
// ---------------------------------------------------------------------------

interface FilaAceptado {
  id: string;
  number: string;
  customer_name: string;
  workspace_id: string | null;
  ws_name: string | null;
  lines: string;
  discount_pct: number;
  deposit_pct: number;
  recurring_start: string;
  plan_id: string | null;
  currency: string;
  accepted_at: number | null;
  paid_at: number | null;
  transfer_notified_at: number | null;
  deposit_invoice_id: string | null;
  recurring_activated_at: number | null;
  start_retry_at: number | null;
  start_blocked: number;
  inv_status: string | null;
  inv_total: number | null;
  inv_paid: number | null;
  inv_notified: number | null;
  v_content: string | null;
}

interface ContenidoAceptado {
  lines?: QuoteLine[];
  discountPct?: number;
  depositPct?: number;
  planId?: string | null;
}

/**
 * Lo que firmó el cliente es la VERSIÓN aceptada, no la fila: la fila puede
 * llevar cambios posteriores sin enviar. Sin versión (presupuestos antiguos)
 * vale la fila, que en un aceptado ya no se edita.
 */
function contenidoAceptado(f: Pick<FilaAceptado, 'v_content' | 'lines' | 'discount_pct' | 'deposit_pct' | 'plan_id'>): { lines: QuoteLine[]; discountPct: number; depositPct: number; planId: string | null } {
  const v = safeParse<ContenidoAceptado | null>(f.v_content, null);
  const lines = Array.isArray(v?.lines) ? v.lines : safeParse<QuoteLine[]>(f.lines, []);
  return {
    lines: Array.isArray(lines) ? lines : [],
    discountPct: typeof v?.discountPct === 'number' ? v.discountPct : f.discount_pct,
    depositPct: typeof v?.depositPct === 'number' ? v.depositPct : f.deposit_pct,
    planId: v && 'planId' in v ? v.planId ?? null : f.plan_id,
  };
}

function recogerAceptados(ahora: number): { items: Borrador[]; lleno: boolean; facturasYaVistas: Set<string> } {
  // Los más recientes primero: lo cobrado y ya iniciado no entra, pero un
  // presupuesto solo de cuotas nunca tendrá `paid_at`, así que el conjunto crece
  // con los años y el límite tiene que dejar fuera lo viejo, no lo de esta semana.
  const filas = negocioAll<FilaAceptado>(
    `SELECT q.id, q.number, q.customer_name, q.workspace_id, w.name AS ws_name, q.lines, q.discount_pct, q.deposit_pct,
            q.recurring_start, q.plan_id, q.currency, q.accepted_at, q.paid_at, q.transfer_notified_at, q.deposit_invoice_id,
            q.recurring_activated_at, q.start_retry_at, q.start_blocked,
            i.status AS inv_status, i.total_cents AS inv_total, i.paid_at AS inv_paid, i.transfer_notified_at AS inv_notified,
            v.content AS v_content
       FROM quotes q
       LEFT JOIN workspaces w ON w.id = q.workspace_id
       LEFT JOIN workspace_invoices i ON i.id = q.deposit_invoice_id
       LEFT JOIN quote_versions v ON v.quote_id = q.id
        AND v.version = CASE WHEN json_valid(q.acceptance) THEN json_extract(q.acceptance, '$.version') END
      WHERE q.status = 'accepted'
        AND ((q.paid_at IS NULL AND COALESCE(i.status, '') <> 'paid') OR q.recurring_activated_at IS NULL)
      ORDER BY q.accepted_at DESC
      LIMIT 300`,
  );
  const cobros: Borrador[] = [];
  const servicios: Borrador[] = [];
  const facturasYaVistas = new Set<string>();
  for (const f of filas) {
    const c = contenidoAceptado(f);
    const facturaViva = !!f.inv_status && f.inv_status !== 'void';
    let debe = 0;
    try {
      // Emitida, lo que falte con sus rectificativas; anulada, nada: el cliente tampoco lo ve pendiente.
      const emitida = f.inv_status === 'issued' && f.deposit_invoice_id ? getInvoice(f.deposit_invoice_id) : undefined;
      if (emitida) debe = pendienteDeFactura(emitida);
      else if (facturaViva) debe = f.inv_total ?? 0;
      else if (f.inv_status !== 'void') debe = computeQuoteTotals(c.lines, c.discountPct, c.depositPct, f.number).dueOnAccept.totalCents;
    } catch {
      // Unas líneas que ya no se dejan calcular no pueden tumbar toda la bandeja.
      debe = 0;
    }
    const cobrado = f.paid_at != null || (facturaViva && f.inv_status !== 'draft' && f.inv_paid != null);
    const algoQueIniciar = c.lines.some((l) => l.period !== 'once') || !!c.planId || provisioningLines(c.lines).length > 0;
    const sinIniciar = algoQueIniciar && f.recurring_activated_at == null;
    // «Al cobrar» (`on_payment`, el modo por defecto): los servicios esperan al cobro.
    const alCobrar = f.recurring_start !== 'on_accept' && f.recurring_start !== 'manual';
    const quien = `${f.number} · ${f.customer_name}`;
    const cuenta = cuentaDe(f.workspace_id, f.ws_name);
    const aceptado = f.accepted_at ?? ahora;

    if (!cobrado && debe > 0) {
      if (f.deposit_invoice_id) facturasYaVistas.add(f.deposit_invoice_id);
      const avisado = f.transfer_notified_at ?? f.inv_notified;
      const coletilla = [
        sinIniciar && alCobrar ? 'Los servicios y las cuotas se inician al registrar el cobro.' : '',
        f.inv_status === 'draft' ? 'Su factura sigue en borrador.' : '',
      ]
        .filter(Boolean)
        .join(' ');
      if (avisado) {
        cobros.push({
          id: `cobro:${f.id}`,
          tipo: 'cobro_avisado',
          grupo: 'cobros',
          gravedad: 'urgente',
          titulo: `Cobro por comprobar: ${quien}`,
          detalle: `El cliente indica que ya ha pagado ${importe(debe, f.currency)} por transferencia (${hace(avisado, ahora)}). Comprueba el banco y registra el cobro. ${coletilla}`.trim(),
          cuenta,
          enlace: `/quotes/${f.id}`,
          accion: 'Registrar el cobro',
          desde: avisado,
        });
      } else {
        const dias = Math.floor((ahora - aceptado) / DIA);
        cobros.push({
          id: `cobro:${f.id}`,
          tipo: 'cobro',
          grupo: 'cobros',
          gravedad: dias >= DIAS_COBRO_URGENTE ? 'urgente' : 'atencion',
          titulo: `Aceptado y sin cobrar: ${quien}`,
          detalle: `Aceptado ${hace(aceptado, ahora)}. Quedan ${importe(debe, f.currency)} por cobrar. ${coletilla}`.trim(),
          cuenta,
          enlace: `/quotes/${f.id}`,
          accion: 'Abrir el presupuesto',
          desde: aceptado,
        });
      }
    }

    // Con el modo «a mano» los inicia el propietario; en los demás, si ya no
    // queda nada por cobrar y siguen sin iniciar, nadie más lo va a hacer.
    if (sinIniciar && (f.recurring_start === 'manual' || cobrado || debe <= 0)) {
      const reintenta = cobrado && f.start_retry_at != null && f.start_blocked === 0;
      servicios.push({
        id: `servicios:${f.id}`,
        tipo: 'servicios_sin_iniciar',
        grupo: 'servicios',
        gravedad: 'atencion',
        titulo: `Servicios sin iniciar: ${quien}`,
        detalle: cobrado
          ? reintenta
            ? 'El presupuesto está cobrado. El inicio de sus servicios ha fallado y se volverá a intentar automáticamente.'
            : 'El presupuesto está cobrado, pero sus cuotas y servicios todavía no se han iniciado.'
          : `Aceptado ${hace(aceptado, ahora)}. Sus cuotas y servicios no empiezan hasta que los inicies.`,
        cuenta,
        enlace: `/quotes/${f.id}`,
        accion: reintenta ? 'Ver el presupuesto' : 'Iniciar los servicios',
        desde: aceptado,
      });
    }
  }
  // Dentro de cada tipo, lo más antiguo arriba: es lo que más tiempo lleva esperando.
  const porAntiguedad = (a: Borrador, b: Borrador): number => (a.desde ?? 0) - (b.desde ?? 0);
  cobros.sort(porAntiguedad);
  servicios.sort(porAntiguedad);
  return {
    items: [...cobros.slice(0, LIMITE), ...servicios.slice(0, LIMITE)],
    lleno: filas.length >= 300 || cobros.length > LIMITE || servicios.length > LIMITE,
    facturasYaVistas,
  };
}

/**
 * Traslados de dominio pagados (o aceptados, si no hay nada que pagar) que nadie
 * ha hecho todavía. El traslado es manual: sin este aviso, el cliente pagaría y
 * seguiría con su proveedor. Se resuelve al añadir a su cuenta el dominio ya
 * trasladado (`dominiotrasladado.ts`).
 */
function recogerTraslados(ahora: number): { items: Borrador[]; lleno: boolean } {
  const filas = negocioAll<Pick<FilaAceptado, 'id' | 'number' | 'customer_name' | 'workspace_id' | 'ws_name' | 'lines' | 'discount_pct' | 'deposit_pct' | 'plan_id' | 'accepted_at' | 'paid_at' | 'deposit_invoice_id' | 'inv_status' | 'v_content'>>(
    `SELECT q.id, q.number, q.customer_name, q.workspace_id, w.name AS ws_name, q.lines, q.discount_pct, q.deposit_pct, q.plan_id, q.accepted_at, q.paid_at, q.deposit_invoice_id,
            i.status AS inv_status, v.content AS v_content
       FROM quotes q
       LEFT JOIN workspaces w ON w.id = q.workspace_id
       LEFT JOIN workspace_invoices i ON i.id = q.deposit_invoice_id
       LEFT JOIN quote_versions v ON v.quote_id = q.id
        AND v.version = CASE WHEN json_valid(q.acceptance) THEN json_extract(q.acceptance, '$.version') END
      WHERE q.status = 'accepted' AND COALESCE(v.content, q.lines) LIKE ?
      ORDER BY q.accepted_at DESC
      LIMIT 300`,
    `%${LINEA_TRASLADO}%`,
  );
  if (filas.length === 0) return { items: [], lleno: false };
  const hechos = negocioAll<{ workspace_id: string; dominio: string; created_at: number }>(
    "SELECT workspace_id, dominio, created_at FROM registros_dominio WHERE alta_id IS NULL AND estado = 'hecho' AND workspace_id IS NOT NULL ORDER BY created_at",
  );
  // Del más antiguo al más reciente: cada dominio añadido resuelve un solo traslado, el de su terminación.
  const items = filas.reverse().flatMap((f): Borrador[] => {
    const c = contenidoAceptado(f);
    let faltan = 0;
    for (const l of c.lines.filter((x) => x.label.startsWith(LINEA_TRASLADO))) {
      const ext = /\.(es|com)\b/i.exec(l.label)?.[1].toLowerCase();
      for (let i = 0; i < l.qty; i++) {
        const suyo = hechos.findIndex((h) => h.workspace_id === f.workspace_id && h.created_at >= (f.accepted_at ?? 0) && (!ext || h.dominio.endsWith(`.${ext}`)));
        if (suyo >= 0) hechos.splice(suyo, 1);
        else faltan++;
      }
    }
    const cobrado = f.paid_at != null || f.inv_status === 'paid' || c.lines.every((l) => l.unitCents === 0);
    if (!cobrado || faltan === 0) return [];
    // El de un .com preparado es automático: solo espera a una persona si nadie lo ha autorizado o si el pago ya no es seguro.
    const com = esperaPersona(f.id, f.workspace_id ? getWorkspace(f.workspace_id) : undefined);
    if (com && !com.espera) return [];
    // Con el dinero devuelto no queda nada que trasladar.
    const factura = f.deposit_invoice_id ? getInvoice(f.deposit_invoice_id) : undefined;
    if (!com && factura && estadoDelCobro(factura) === 'devuelto') return [];
    const porCobro = com?.espera === 'cobro';
    const desde = f.paid_at ?? f.accepted_at ?? ahora;
    return [
      {
        id: `traslado:${f.id}`,
        tipo: 'traslado_dominio',
        grupo: 'servicios',
        gravedad: 'atencion',
        titulo: com ? `${porCobro ? 'Traslado con el pago por revisar' : 'Traslado por autorizar'}: ${com.dominio} · ${f.customer_name}` : `Traslado de dominio por hacer: ${f.number} · ${f.customer_name}`,
        detalle: porCobro
          ? 'El cliente no puede escribir el código. Si el traslado no sigue adelante, ciérralo en «Área de clientes → Gestiones disponibles para el cliente», en «Traslados de dominios .com».'
          : com
          ? `Pagado ${hace(desde, ahora)}. Autorízalo en «Área de clientes → Gestiones disponibles para el cliente», en «Traslado automático de un solo dominio»: al hacerlo, se le solicita el código y el traslado es automático.`
          : `${f.paid_at != null || f.inv_status === 'paid' ? 'Pagado' : 'Aceptado'} ${hace(desde, ahora)}. Solicita al cliente el código de transferencia, traslada el dominio y añádelo a su cuenta: desde ese momento, Skyway cobra y renueva su cuota.`,
        cuenta: cuentaDe(f.workspace_id, f.ws_name),
        enlace: com ? '/client-area#autoservicio' : `/quotes/${f.id}`,
        accion: porCobro ? 'Revisar el traslado' : com ? 'Autorizar el traslado' : 'Abrir el presupuesto',
        desde,
        omitible: true,
      },
    ];
  });
  return { items: items.slice(0, LIMITE), lleno: filas.length >= 300 || items.length > LIMITE };
}

// ---------------------------------------------------------------------------
// Activaciones
// ---------------------------------------------------------------------------

function recogerActivaciones(ahora: number): { items: Borrador[]; lleno: boolean } {
  const filas = negocioAll<{
    id: string;
    workspace_id: string;
    ws_name: string | null;
    quote_id: string | null;
    q_number: string | null;
    status: string;
    attempts: number;
    last_error: string | null;
    created_at: number;
    updated_at: number;
    etiqueta: string | null;
  }>(
    `SELECT j.id, j.workspace_id, w.name AS ws_name, j.quote_id, q.number AS q_number, j.status, j.attempts, j.last_error,
            j.created_at, j.updated_at,
            CASE WHEN json_valid(j.payload) THEN json_extract(j.payload, '$.label') END AS etiqueta
       FROM provision_jobs j
       LEFT JOIN workspaces w ON w.id = j.workspace_id
       LEFT JOIN quotes q ON q.id = j.quote_id
      WHERE j.status = 'failed' OR (j.status = 'pending' AND j.created_at < ?)
      ORDER BY (j.status = 'failed') DESC, j.created_at ASC
      LIMIT ?`,
    ahora - MIN_ACTIVACION_ATASCADA * 60_000,
    LIMITE + 1,
  );
  const items = filas.slice(0, LIMITE).map((j): Borrador => {
    const que = recorta(j.etiqueta || 'un servicio', 80);
    const donde = j.ws_name ?? 'cuenta eliminada';
    const fallida = j.status === 'failed';
    const motivo = recorta(j.last_error, 200);
    return {
      id: `activacion:${j.id}`,
      tipo: fallida ? 'activacion_fallida' : 'activacion_pendiente',
      grupo: 'servicios',
      gravedad: fallida ? 'urgente' : 'atencion',
      titulo: fallida ? `Activación fallida: ${que} · ${donde}` : `Activación en espera: ${que} · ${donde}`,
      detalle: fallida
        ? `${j.q_number ? `Presupuesto ${j.q_number}. ` : ''}${motivo || 'No se ha podido activar.'}`
        : `En cola desde ${hace(j.created_at, ahora)}, con ${plural(j.attempts, 'intento', 'intentos')}.${motivo ? ` Último motivo: ${motivo}` : ''}`,
      cuenta: cuentaDe(j.workspace_id, j.ws_name),
      enlace: j.quote_id ? `/quotes/${j.quote_id}` : `/workspaces/${j.workspace_id}?tab=actividad`,
      accion: fallida ? 'Revisar y reintentar' : 'Abrir el presupuesto',
      desde: fallida ? j.updated_at : j.created_at,
    };
  });
  return { items, lleno: filas.length > LIMITE };
}

// ---------------------------------------------------------------------------
// Ventas: solicitudes y presupuestos en curso
// ---------------------------------------------------------------------------

function recogerVentas(ahora: number): { items: Borrador[]; lleno: boolean } {
  const items: Borrador[] = [];
  let lleno = false;

  const solicitudes = negocioAll<{
    id: string;
    kind: string;
    source: string;
    workspace_id: string | null;
    ws_name: string | null;
    name: string;
    company: string;
    subject: string;
    created_at: number;
  }>(
    `SELECT r.id, r.kind, r.source, r.workspace_id, w.name AS ws_name, r.name, r.company, r.subject, r.created_at
       FROM requests r LEFT JOIN workspaces w ON w.id = r.workspace_id
      WHERE r.status = 'new'
      ORDER BY r.created_at ASC
      LIMIT ?`,
    LIMITE + 1,
  );
  lleno ||= solicitudes.length > LIMITE;
  for (const r of solicitudes.slice(0, LIMITE)) {
    // Una ampliación es lo que el cliente pide desde su área sobre lo que ya tiene.
    const ampliacion = r.kind === 'change' && r.source === 'portal';
    const quien = r.ws_name ?? (r.company.trim() || r.name);
    const horas = (ahora - r.created_at) / HORA;
    items.push({
      id: `solicitud:${r.id}`,
      tipo: ampliacion ? 'ampliacion' : 'solicitud_nueva',
      grupo: 'ventas',
      gravedad: horas >= HORAS_SOLICITUD_URGENTE ? 'urgente' : 'atencion',
      titulo: `${ampliacion ? 'Ampliación solicitada' : 'Solicitud sin contestar'}: ${recorta(quien, 80)}`,
      detalle: `${recorta(r.subject, 120) || 'Sin asunto'}. Recibida ${hace(r.created_at, ahora)}.`,
      cuenta: cuentaDe(r.workspace_id, r.ws_name),
      enlace: `/requests?id=${r.id}`,
      accion: ampliacion ? 'Preparar el presupuesto' : 'Abrir la solicitud',
      desde: r.created_at,
    });
  }

  const presupuestos = negocioAll<{
    id: string;
    number: string;
    status: string;
    customer_name: string;
    workspace_id: string | null;
    ws_name: string | null;
    valid_until: number | null;
    sent_at: number | null;
    viewed_at: number | null;
    updated_at: number;
    de_web: number;
  }>(
    `WITH de_web AS (SELECT quote_id FROM quote_events WHERE type = 'created' AND actor = '${ACTOR_PRESUPUESTO_CORREO}')
     SELECT q.id, q.number, q.status, q.customer_name, q.workspace_id, w.name AS ws_name, q.valid_until, q.sent_at, q.viewed_at, q.updated_at,
            q.id IN (SELECT quote_id FROM de_web) AS de_web
       FROM quotes q LEFT JOIN workspaces w ON w.id = q.workspace_id
      WHERE q.status = 'changes_requested'
         OR (q.status = 'sent' AND q.valid_until IS NOT NULL AND q.valid_until > ? AND q.valid_until <= ?)
         -- El borrador del formulario de correo quita la solicitud de «sin contestar»: aparece aquí al momento.
         OR (q.status = 'draft' AND (q.updated_at < ? OR q.id IN (SELECT quote_id FROM de_web)) AND q.id NOT IN (SELECT id FROM quotes WHERE ${SIN_TOCAR}))
      ORDER BY q.updated_at ASC
      LIMIT ?`,
    ahora,
    ahora + DIAS_AVISO_CADUCIDAD * DIA,
    ahora - 3 * DIA,
    LIMITE + 1,
  );
  lleno ||= presupuestos.length > LIMITE;
  for (const q of presupuestos.slice(0, LIMITE)) {
    const quien = `${q.number} · ${q.customer_name}`;
    const base = { cuenta: cuentaDe(q.workspace_id, q.ws_name), enlace: `/quotes/${q.id}` };
    if (q.status === 'changes_requested') {
      items.push({
        ...base,
        id: `presupuesto:${q.id}:cambios`,
        tipo: 'presupuesto_cambios',
        grupo: 'ventas',
        gravedad: 'atencion',
        titulo: `Cambios solicitados: ${quien}`,
        detalle: `El cliente solicitó cambios ${hace(q.updated_at, ahora)}. Revisa el presupuesto y vuelve a enviarlo.`,
        accion: 'Abrir el presupuesto',
        desde: q.updated_at,
      });
    } else if (q.status === 'sent' && q.valid_until) {
      const dias = Math.max(0, Math.ceil((q.valid_until - ahora) / DIA));
      items.push({
        ...base,
        id: `presupuesto:${q.id}:caduca`,
        tipo: 'presupuesto_caduca',
        grupo: 'ventas',
        gravedad: 'atencion',
        titulo: `Caduca ${dias <= 1 ? 'mañana' : `en ${dias} días`}: ${quien}`,
        detalle: `${q.viewed_at ? 'Visto por el cliente, sin respuesta.' : 'El cliente todavía no ha abierto el presupuesto.'} Si sigue interesado, amplía la validez o ponte en contacto con él.`,
        accion: 'Abrir el presupuesto',
        desde: q.sent_at ?? q.updated_at,
      });
    } else {
      items.push({
        ...base,
        id: `presupuesto:${q.id}:borrador`,
        tipo: 'presupuesto_borrador',
        grupo: 'ventas',
        gravedad: !q.de_web ? 'info' : (ahora - q.updated_at) / HORA >= HORAS_SOLICITUD_URGENTE ? 'urgente' : 'atencion',
        titulo: `${q.de_web ? 'Solicitud de correo, borrador sin enviar' : 'Borrador sin enviar'}: ${quien}`,
        detalle: q.de_web ? `Preparado desde el formulario de la web ${hace(q.updated_at, ahora)}. Revísalo y envíalo, o descártalo.` : `Sin cambios desde ${hace(q.updated_at, ahora)}. Envíalo o descártalo.`,
        accion: 'Abrir el borrador',
        desde: q.updated_at,
      });
    }
  }
  return { items, lleno };
}

/** Negocios interesados que se enseñan uno a uno; con más, van todos en el asunto común. */
const RESPUESTAS_SUELTAS = 5;

/**
 * Lo que han escrito negocios y clientes a los buzones que lee Skyway. Un negocio
 * que muestra interés tiene su propio asunto: no se le contesta hasta que se
 * aprueba la respuesta. Lo demás se atiende en la misma lista, en un solo asunto.
 * Lo automático (códigos, altas en otros servicios) no espera respuesta: va
 * aparte y nunca es urgente, para que no tape a una persona.
 */
function recogerRespuestas(ahora: number): Borrador[] {
  const filas = negocioAll<FilaRespuesta>('SELECT * FROM captacion_respuestas WHERE atendida_at IS NULL ORDER BY recibida_at ASC');
  const interesados = filas.filter((f) => f.slug && muestraInteres(f));
  const sueltas = interesados.length <= RESPUESTAS_SUELTAS ? interesados : [];
  const automaticos = filas.filter((f) => f.categoria === 'automatico');
  const resto = filas.filter((f) => !sueltas.includes(f) && !automaticos.includes(f));
  const gravedad = (desde: number): Gravedad => ((ahora - desde) / HORA >= HORAS_RESPUESTA_URGENTE ? 'urgente' : 'atencion');
  const items = sueltas.map(
    (f): Borrador => ({
      id: `respuesta:${f.id}`,
      tipo: 'respuesta_por_aprobar',
      grupo: 'ventas',
      gravedad: gravedad(f.recibida_at),
      titulo: recorta(textoAviso(f).titulo, 120),
      detalle: `Recibida ${hace(f.recibida_at, ahora)}. La respuesta sugerida no se envía hasta que se aprueba.`,
      cuenta: null,
      enlace: `/client-area?respuesta=${f.id}#buzones`,
      accion: 'Revisar la respuesta',
      desde: f.recibida_at,
    }),
  );
  const deSoporte = (fs: FilaRespuesta[]) => fs.filter((f) => f.uso !== 'captacion').length;
  /** El apartado de la página de Nubimio donde están: con uno solo de un negocio, el de los negocios. */
  const apartado = (fs: FilaRespuesta[]) => (deSoporte(fs) === fs.length ? 'soporte' : 'negocios');
  /** Lo automático no espera respuesta: el apartado que más tenga. */
  const apartadoConMas = (fs: FilaRespuesta[]) => (deSoporte(fs) * 2 >= fs.length ? 'soporte' : 'negocios');
  if (resto.length > 0) {
    const desde = resto[0].recibida_at;
    items.push({
      id: 'respuestas:sin_atender',
      tipo: 'respuestas_sin_atender',
      grupo: 'ventas',
      gravedad: gravedad(desde),
      titulo: resto.length === 1 ? '1 mensaje de correo sin atender' : `${resto.length} mensajes de correo sin atender`,
      detalle: `De negocios o clientes. ${resto.length === 1 ? 'Recibido' : 'El más antiguo, recibido'} ${hace(desde, ahora)}. Se responde en el panel de Nubimio, en Captación → Respuestas.`,
      cuenta: null,
      enlace: `/client-area?ver=${apartado(resto)}#buzones`,
      accion: 'Ver los mensajes',
      desde,
    });
  }
  if (automaticos.length > 0) {
    items.push({
      id: 'respuestas:automaticas',
      tipo: 'respuestas_sin_atender',
      grupo: 'ventas',
      gravedad: 'info',
      titulo: automaticos.length === 1 ? '1 mensaje automático por revisar' : `${automaticos.length} mensajes automáticos por revisar`,
      detalle: 'Códigos y avisos de otros servicios. No esperan respuesta.',
      cuenta: null,
      enlace: `/client-area?ver=${apartadoConMas(automaticos)}&clase=automaticas#buzones`,
      accion: 'Ver los mensajes',
      desde: automaticos[0].recibida_at,
    });
  }
  return items;
}

/** Lo que un agente ha preparado y solo se hace con el «sí» de una persona (`aprobaciones.ts`). */
function recogerAprobaciones(ahora: number): { items: Borrador[]; lleno: boolean } {
  const filas = negocioAll<{ id: string; titulo: string; created_at: number }>(
    "SELECT id, titulo, created_at FROM aprobaciones WHERE estado = 'pendiente' AND caduca_at > ? ORDER BY created_at LIMIT ?",
    ahora,
    LIMITE + 1,
  );
  const items = filas.slice(0, LIMITE).map((a): Borrador => ({
    id: `aprobacion:${a.id}`,
    tipo: 'por_aprobar',
    grupo: 'plataforma',
    gravedad: 'atencion',
    titulo: `Por aprobar: ${recorta(a.titulo, 100)}`,
    detalle: 'La acción no se ejecutará sin tu aprobación.',
    cuenta: null,
    enlace: `/approvals?id=${a.id}`,
    accion: 'Revisar y decidir',
    desde: a.created_at,
  }));
  return { items, lleno: filas.length > LIMITE };
}

/** Webs a medida con la conformidad del cliente, a la espera de que la administración apruebe publicarlas. */
function recogerEncargos(): { items: Borrador[]; lleno: boolean } {
  const filas = encargosPorAprobar(LIMITE + 1);
  return {
    items: filas.slice(0, LIMITE).map((e) => ({
      // Con la versión: una nueva es otro asunto.
      id: `encargo:${e.id}:${e.commit}`,
      tipo: 'encargo_por_aprobar',
      grupo: 'ventas',
      gravedad: 'atencion',
      titulo: `Web a medida pendiente de aprobación: ${recorta(e.titulo, 80)}`,
      detalle: 'El cliente ha dado su conformidad con la web de prueba. La publicación espera la aprobación de Nubimio.',
      cuenta: e.cuenta,
      enlace: `/custom-webs?id=${e.id}`,
      accion: 'Revisar y aprobar',
      desde: e.desde,
    })),
    lleno: filas.length > LIMITE,
  };
}

// ---------------------------------------------------------------------------
// Facturación
// ---------------------------------------------------------------------------

function recogerFacturacion(ahora: number, facturasYaVistas: Set<string>): { items: Borrador[]; lleno: boolean } {
  const items: Borrador[] = [];
  let lleno = false;
  const perfil = getBillingProfile();
  const diasPago = Number.isFinite(perfil.paymentTermsDays) ? perfil.paymentTermsDays : 30;

  // Emitidas sin cobrar: una sola lectura para las avisadas y para las vencidas.
  const emitidas = negocioAll<{
    id: string;
    number: string | null;
    workspace_id: string;
    ws_name: string;
    dunning_stage: number;
    total_cents: number;
    currency: string;
    due_at: number | null;
    issued_at: number | null;
    created_at: number;
    transfer_notified_at: number | null;
  }>(
    `SELECT i.id, i.number, i.workspace_id, w.name AS ws_name, w.dunning_stage, i.total_cents, i.currency, i.due_at, i.issued_at,
            i.created_at, i.transfer_notified_at
       FROM workspace_invoices i JOIN workspaces w ON w.id = i.workspace_id
      WHERE i.status = 'issued' AND i.paid_at IS NULL
      ORDER BY i.issued_at ASC
      LIMIT 2000`,
  );
  lleno ||= emitidas.length >= 2000;

  const avisadas = emitidas.filter((i) => i.transfer_notified_at != null && !facturasYaVistas.has(i.id));
  lleno ||= avisadas.length > LIMITE;
  for (const i of avisadas.slice(0, LIMITE)) {
    items.push({
      id: `factura:${i.id}:avisada`,
      tipo: 'factura_avisada',
      grupo: 'cobros',
      gravedad: 'urgente',
      titulo: `Cobro por comprobar: factura ${i.number ?? 'sin número'} · ${i.ws_name}`,
      detalle: `El cliente indica que ya ha pagado ${importe(i.total_cents, i.currency)} por transferencia (${hace(i.transfer_notified_at!, ahora)}). Comprueba el banco y márcala como cobrada.`,
      cuenta: { id: i.workspace_id, nombre: i.ws_name },
      enlace: `/workspaces/${i.workspace_id}?tab=facturacion`,
      accion: 'Registrar el cobro',
      desde: i.transfer_notified_at,
    });
  }

  // Cobradas sin los datos fiscales del cliente: el webhook registra el cobro
  // aunque falten (un pago hecho nunca se queda sin factura), pero una factura
  // completa sin NIF o sin domicilio no vale. Se arregla con una rectificativa.
  const incompletas = negocioAll<{ id: string; number: string | null; workspace_id: string; ws_name: string; paid_at: number | null }>(
    `SELECT i.id, i.number, i.workspace_id, w.name AS ws_name, i.paid_at
       FROM workspace_invoices i JOIN workspaces w ON w.id = i.workspace_id
      WHERE i.status = 'paid' AND i.invoice_type = 'normal' AND i.total_cents > 0
        AND (TRIM(COALESCE(i.client_tax_id, '')) = '' OR TRIM(COALESCE(i.client_address, '')) = '')
        AND NOT EXISTS (SELECT 1 FROM workspace_invoices r WHERE r.rectifies_invoice_id = i.id AND r.status <> 'void')
      ORDER BY i.paid_at DESC
      LIMIT ?`,
    LIMITE + 1,
  );
  lleno ||= incompletas.length > LIMITE;
  for (const i of incompletas.slice(0, LIMITE)) {
    items.push({
      id: `factura:${i.id}:sin_datos_fiscales`,
      tipo: 'factura_sin_datos_fiscales',
      grupo: 'cobros',
      gravedad: 'urgente',
      titulo: `Factura cobrada sin datos fiscales: ${i.number ?? 'sin número'} · ${i.ws_name}`,
      detalle: 'Le falta el NIF o el domicilio del cliente, obligatorios en una factura completa. Solicita los datos al cliente, complétalos en su ficha y emite una rectificativa.',
      cuenta: { id: i.workspace_id, nombre: i.ws_name },
      enlace: `/workspaces/${i.workspace_id}?tab=facturacion`,
      accion: 'Completar los datos',
      desde: i.paid_at,
    });
  }

  // Saldo vencido por cuenta, con la regla de la morosidad: los abonos emitidos
  // (total negativo) compensan la deuda, y sin deuda neta no hay nada que reclamar.
  interface Saldo {
    nombre: string;
    etapa: number;
    moneda: string;
    vencido: number;
    credito: number;
    facturas: number;
    masAntigua: number;
  }
  const saldos = new Map<string, Saldo>();
  for (const i of emitidas) {
    const s = saldos.get(i.workspace_id) ?? { nombre: i.ws_name, etapa: i.dunning_stage, moneda: i.currency, vencido: 0, credito: 0, facturas: 0, masAntigua: Infinity };
    saldos.set(i.workspace_id, s);
    if (i.total_cents <= 0) {
      s.credito -= i.total_cents;
      continue;
    }
    const vence = i.due_at ?? (i.issued_at ?? i.created_at) + diasPago * DIA;
    // La factura de un presupuesto aceptado ya está arriba como cobro pendiente.
    if (vence >= ahora || facturasYaVistas.has(i.id)) continue;
    s.vencido += i.total_cents;
    s.facturas += 1;
    s.masAntigua = Math.min(s.masAntigua, vence);
  }
  const morosas: Borrador[] = [];
  for (const [id, s] of saldos) {
    const debe = s.vencido - s.credito;
    if (debe <= 0 || s.etapa >= 2) continue; // las cortadas van aparte, con su propio texto
    morosas.push({
      id: `vencidas:${id}`,
      tipo: 'factura_vencida',
      grupo: 'facturacion',
      gravedad: 'atencion',
      titulo: `Facturas vencidas: ${s.nombre}`,
      detalle: `${plural(s.facturas, 'factura vencida', 'facturas vencidas')}, ${importe(debe, s.moneda)} en total. La más antigua venció ${hace(s.masAntigua, ahora)}.`,
      cuenta: { id, nombre: s.nombre },
      enlace: `/workspaces/${id}?tab=facturacion`,
      accion: 'Abrir las facturas',
      desde: s.masAntigua,
    });
  }
  morosas.sort((a, b) => (a.desde ?? 0) - (b.desde ?? 0));
  lleno ||= morosas.length > LIMITE;
  items.push(...morosas.slice(0, LIMITE));

  const cortadas = negocioAll<{ id: string; name: string; dunning_stage: number; dunning_since: number | null; last_dunning_action_at: number | null }>(
    'SELECT id, name, dunning_stage, dunning_since, last_dunning_action_at FROM workspaces WHERE dunning_stage >= 2 ORDER BY last_dunning_action_at DESC LIMIT ?',
    LIMITE + 1,
  );
  lleno ||= cortadas.length > LIMITE;
  for (const w of cortadas.slice(0, LIMITE)) {
    const s = saldos.get(w.id);
    const debe = s ? s.vencido - s.credito : 0;
    const cancelada = w.dunning_stage >= 3;
    let detalle: string;
    if (debe > 0) {
      detalle = cancelada
        ? `Debe ${importe(debe, s!.moneda)}. Las claves y las cuotas se han dado de baja: reclama el pago o anula las facturas.`
        : `Debe ${importe(debe, s!.moneda)}. La cuenta se reactivará automáticamente cuando se registre el pago.`;
    } else {
      // Pagar no devuelve lo que la cancelación dio de baja: hay que darlo de alta otra vez.
      detalle = cancelada
        ? 'Ya no tiene saldo vencido, pero los servicios dados de baja con la cancelación no se reactivan automáticamente: revisa la cuenta y da de alta los que correspondan.'
        : 'Ya no tiene saldo vencido: revisa que el servicio se haya reactivado.';
    }
    items.push({
      id: `cortada:${w.id}`,
      tipo: 'cuenta_cortada',
      grupo: 'facturacion',
      // Una suspensión es reciente y reversible; una cancelación con deuda es un
      // asunto de fondo que no debe llenar el resumen de cada mañana.
      gravedad: cancelada ? (debe > 0 ? 'info' : 'atencion') : 'urgente',
      titulo: `${cancelada ? 'Cuenta cancelada por impago' : 'Servicio suspendido por impago'}: ${w.name}`,
      detalle,
      cuenta: { id: w.id, nombre: w.name },
      enlace: `/workspaces/${w.id}?tab=facturacion`,
      accion: 'Abrir la cuenta',
      desde: w.last_dunning_action_at ?? w.dunning_since,
    });
  }

  // Borradores listos para emitir. Un borrador del ciclo con el periodo abierto
  // es una previsión, no algo pendiente; los de un presupuesto ya van con su cobro.
  const borradores = negocioAll<{ id: string; workspace_id: string; ws_name: string; total_cents: number; currency: string; created_at: number }>(
    `SELECT i.id, i.workspace_id, w.name AS ws_name, i.total_cents, i.currency, i.created_at
       FROM workspace_invoices i JOIN workspaces w ON w.id = i.workspace_id
      WHERE i.status = 'draft' AND (i.origin <> 'cycle' OR i.period_end <= ?)
      ORDER BY i.created_at ASC
      LIMIT 500`,
    ahora,
  );
  lleno ||= borradores.length >= 500;
  const porCuenta = new Map<string, { nombre: string; n: number; total: number; moneda: string; desde: number }>();
  for (const b of borradores) {
    if (facturasYaVistas.has(b.id)) continue;
    const c = porCuenta.get(b.workspace_id) ?? { nombre: b.ws_name, n: 0, total: 0, moneda: b.currency, desde: b.created_at };
    porCuenta.set(b.workspace_id, c);
    c.n += 1;
    c.total += b.total_cents;
    c.desde = Math.min(c.desde, b.created_at);
  }
  lleno ||= porCuenta.size > LIMITE;
  for (const [id, c] of [...porCuenta].slice(0, LIMITE)) {
    items.push({
      id: `borradores:${id}`,
      tipo: 'facturas_borrador',
      grupo: 'facturacion',
      gravedad: 'atencion',
      titulo: `${c.n === 1 ? 'Factura en borrador' : 'Facturas en borrador'}: ${c.nombre}`,
      detalle: `${plural(c.n, 'borrador por emitir', 'borradores por emitir')}, ${importe(c.total, c.moneda)} en total. El más antiguo es de ${hace(c.desde, ahora)}.`,
      cuenta: { id, nombre: c.nombre },
      enlace: `/workspaces/${id}?tab=facturacion`,
      accion: 'Revisar y emitir',
      desde: c.desde,
    });
  }

  // El ciclo que no se puede generar solo queda hoy en el registro de auditoría.
  const errores = negocioAll<{ target_id: string | null; ws_name: string | null; detail: string | null; ts: number }>(
    `SELECT a.target_id, w.name AS ws_name, a.detail, MAX(a.ts) AS ts
       FROM audit_log a LEFT JOIN workspaces w ON w.id = a.target_id
      WHERE a.action = 'billing_cycle_error' AND a.ts > ?
      GROUP BY a.target_id
      LIMIT ?`,
    ahora - MIN_ERROR_CICLO * 60_000,
    LIMITE + 1,
  );
  lleno ||= errores.length > LIMITE;
  for (const e of errores.slice(0, LIMITE)) {
    if (!e.target_id || !e.ws_name) continue;
    // El registro guarda «Cuenta: [revisar] motivo»; aquí solo hace falta el motivo.
    const motivo = (e.detail ?? '').replace(/^.*?\]\s*/, '');
    items.push({
      id: `ciclo:${e.target_id}`,
      tipo: 'ciclo_error',
      grupo: 'facturacion',
      gravedad: 'atencion',
      titulo: `El ciclo no se ha podido facturar: ${e.ws_name}`,
      detalle: `${recorta(motivo, 200) || 'Revisa los datos de facturación de la cuenta.'} Se reintenta automáticamente cada 10 minutos.`,
      cuenta: { id: e.target_id, nombre: e.ws_name },
      enlace: `/workspaces/${e.target_id}?tab=facturacion`,
      accion: 'Abrir la cuenta',
      desde: e.ts,
    });
  }

  // Las próximas fechas de Hacienda: a 15, 7 y 2 días, y si se ha pasado alguna.
  for (const p of plazosFiscalesPendientes(ahora)) {
    items.push({ ...p, grupo: 'facturacion', cuenta: null, enlace: '/accounting?tab=ajustes#calendario', accion: 'Abrir el calendario fiscal' });
  }
  return { items, lleno };
}

// ---------------------------------------------------------------------------
// Correo
// ---------------------------------------------------------------------------

/**
 * Falló y nadie lo ha recibido. No cuenta si después salió el mismo correo a la misma dirección, ni un aviso interno
 * si después salió otro: los que no salen se repiten, y varios van juntos en uno (`avisosTick`).
 */
const SIN_ENTREGAR = `m.status = 'failed' AND m.devuelto_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM mail_log o WHERE o.status = 'sent' AND o.ts > m.ts AND o.to_addr = m.to_addr
     AND (o.subject = m.subject OR (o.kind = 'admin_notice' AND m.kind = 'admin_notice')))`;

function recogerCorreo(ahora: number): Borrador[] {
  const resumen = negocioGet<{ n: number; ultimo: number | null }>(
    `SELECT COUNT(*) AS n, MAX(m.ts) AS ultimo FROM mail_log m WHERE ${SIN_ENTREGAR} AND m.ts > ?`,
    ahora - DIAS_CORREO_FALLIDO * DIA,
  );
  if (!resumen || resumen.n === 0 || resumen.ultimo == null) return [];
  const ultimoFallo = negocioGet<{ to_addr: string; subject: string; error: string | null }>(
    `SELECT m.to_addr, m.subject, m.error FROM mail_log m WHERE ${SIN_ENTREGAR} AND m.ts = ? LIMIT 1`,
    resumen.ultimo,
  );
  // Si lo último que se intentó también falló, el correo está parado ahora mismo. Uno devuelto sí salió.
  const ultimoEnvio = negocioGet<{ status: string }>("SELECT CASE WHEN devuelto_at IS NULL THEN status ELSE 'sent' END AS status FROM mail_log ORDER BY ts DESC LIMIT 1");
  const parado = ultimoEnvio?.status === 'failed';
  // Al omitirlo se da por revisado todo lo anterior: si uno de esos sale después, los demás no vuelven a la lista.
  const revisadoHasta = Math.max(0, ...idsOmitidos().map((x) => Number(/^correo:fallidos:(\d+)$/.exec(x)?.[1] ?? 0)));
  return [
    {
      // La marca de tiempo va en el id: un fallo nuevo vuelve a traerlo.
      id: `correo:fallidos:${Math.max(resumen.ultimo, revisadoHasta)}`,
      tipo: 'correo_fallido',
      grupo: 'correo',
      gravedad: parado ? 'urgente' : 'atencion',
      titulo: parado ? 'El correo no se está enviando' : `${plural(resumen.n, 'correo sin entregar', 'correos sin entregar')}`,
      detalle:
        // Con el correo en marcha, el número ya está en el título: aquí va solo el plazo.
        (parado ? `${plural(resumen.n, 'envío fallido', 'envíos fallidos')} en los últimos ${DIAS_CORREO_FALLIDO} días. ` : `En los últimos ${DIAS_CORREO_FALLIDO} días. `) +
        (ultimoFallo ? `El último, «${recorta(ultimoFallo.subject, 80)}» para ${recorta(ultimoFallo.to_addr, 80)}${ultimoFallo.error ? `: ${recorta(motivoDeEnvio(ultimoFallo.error, true), 140)}` : '.'}` : ''),
      cuenta: null,
      enlace: '/settings#correo',
      accion: 'Ver los envíos',
      desde: resumen.ultimo,
      omitible: true,
    },
  ];
}

/** Correos que han vuelto sin entregar, uno por destinatario. Se quita al revisarlo o cuando el mismo aviso sale a otra dirección de la cuenta. */
function recogerDevueltos(ahora: number): { items: Borrador[]; lleno: boolean } {
  // Con un solo MAX, SQLite toma las demás columnas de la fila del último devuelto: no añadas otro.
  const filas = negocioAll<{ id: string; workspace_id: string | null; cuenta: string | null; subject: string; ts: number; devuelto_at: number; urgente: number; espera: number; etapa: number | null; n: number }>(
    `SELECT m.id, m.workspace_id, w.name AS cuenta, w.dunning_stage AS etapa, m.subject, m.ts, MAX(m.devuelto_at) AS devuelto_at, COUNT(*) AS n,
            SUM(a.correo_id IS NOT NULL) AS espera,
            SUM(m.kind IN ('renewal_reminder', 'renewal_notice', 'card_charge_failed', 'invoice_overdue', 'legal_fin_contrato', 'legal_fin_previsto', 'legal_supresion', 'alta_web')) AS urgente
       FROM mail_log m LEFT JOIN workspaces w ON w.id = m.workspace_id
       LEFT JOIN avisos_impago a ON a.correo_id = m.id AND a.workspace_id = m.workspace_id AND a.etapa = w.dunning_stage AND a.limite_en IS NOT NULL
      WHERE m.devuelto_at > ? AND m.to_addr <> ''
        AND NOT EXISTS (SELECT 1 FROM mail_log o WHERE o.workspace_id = m.workspace_id AND o.kind = m.kind AND o.ts > m.ts AND o.status = 'sent' AND lower(o.to_addr) <> lower(m.to_addr))
      GROUP BY m.workspace_id, lower(m.to_addr) ORDER BY devuelto_at DESC LIMIT ?`,
    ahora - DIAS_CORREO_DEVUELTO * DIA,
    LIMITE + 1,
  );
  const items = filas.slice(0, LIMITE).map((f): Borrador => {
    const cual = f.subject ? `El correo «${recorta(f.subject, 80)}», del ${fechaCorreo(f.ts)},` : `Un correo del ${fechaCorreo(f.ts)}`;
    const tampoco = f.n === 1 ? '' : f.n === 2 ? ' Tampoco ha llegado otro anterior.' : ` Tampoco han llegado otros ${f.n - 1} anteriores.`;
    return {
      // El del último envío devuelto: uno nuevo vuelve a traerlo aunque el anterior esté revisado.
      id: `correo:devuelto:${f.id}`,
      tipo: 'correo_devuelto',
      grupo: 'correo',
      gravedad: f.urgente ? 'urgente' : 'atencion',
      titulo: f.cuenta ? `Correo devuelto: ${f.cuenta}` : 'Correo devuelto',
      detalle: `${cual} no ha llegado al destinatario.${tampoco} Contacta con el cliente por otra vía y corrige su dirección de correo.${f.espera ? ` ${(f.etapa ?? 0) >= 2 ? 'El fin del contrato' : 'La suspensión'} por impago queda en espera.` : ''}`,
      cuenta: f.workspace_id && f.cuenta ? { id: f.workspace_id, nombre: f.cuenta } : null,
      enlace: f.workspace_id && f.cuenta ? `/workspaces/${f.workspace_id}` : '/settings#correo',
      accion: f.workspace_id && f.cuenta ? 'Abrir la cuenta' : 'Ver los envíos',
      desde: f.devuelto_at,
      omitible: true,
    };
  });
  return { items, lleno: filas.length > LIMITE };
}

/** Certificados de supresión: los que esperan a que se active el envío y los que ya obligan a contestar al cliente. */
function recogerCertificados(): Borrador[] {
  const urgentes = peticionesFueraDePlazo().map((p): Borrador => ({
    id: `supresion:plazo:${p.id}`,
    tipo: 'supresion_sin_certificado',
    grupo: 'correo',
    gravedad: 'urgente',
    titulo: `Supresión sin certificado: ${p.codigo ?? p.id}`,
    detalle: `Hay que contestar al cliente antes de que se cumpla un mes desde su petición. Su correo se borra a los ${DIAS_CONTACTO_SIN_CERTIFICADO} días.`,
    cuenta: null,
    enlace: '/client-area#certificados',
    accion: 'Revisar',
    desde: p.pedidaEn,
  }));
  if (envioCertificados() !== null) return urgentes;
  const enEspera = certificadosEnEspera();
  if (enEspera.length === 0) return urgentes;
  return [
    ...urgentes,
    {
      id: 'supresion:certificados',
      tipo: 'certificado_supresion',
      grupo: 'correo',
      gravedad: 'atencion',
      titulo: plural(enEspera.length, 'certificado de supresión en espera', 'certificados de supresión en espera'),
      detalle: `El envío está desactivado. El correo del cliente se conserva hasta enviar su certificado, con un máximo de ${DIAS_CONTACTO_SIN_CERTIFICADO} días.`,
      cuenta: null,
      enlace: '/client-area#certificados',
      accion: 'Revisar',
      desde: enEspera[0].hechaEn,
    },
  ];
}

/**
 * Buzones que no cuadran con lo contratado. Nunca se corrige sin una persona: los
 * creados de más se conservan, y un buzón pagado que no cabe en el plan de correo
 * es algo que el cliente ha pagado y no puede utilizar.
 */
function recogerBuzones(): { items: Borrador[]; lleno: boolean } {
  const filas = cuentasConBuzonesPorRevisar(LIMITE + 1);
  const items = filas.slice(0, LIMITE).flatMap((c): Borrador[] => {
    const base = { grupo: 'correo' as const, cuenta: { id: c.id, nombre: c.nombre }, enlace: `/workspaces/${c.id}?tab=correo`, accion: 'Ver el correo', desde: null };
    return [
      ...(c.creados > c.contratados
        ? [{
            ...base,
            // Con las cifras: si cambian, es otro asunto.
            id: `buzones:exceso:${c.id}:${c.creados}:${c.contratados}`,
            tipo: 'buzones_sin_contratar',
            gravedad: 'atencion' as const,
            titulo: `Más buzones que los contratados: ${c.nombre}`,
            detalle: `${plural(c.creados, 'buzón creado', 'buzones creados')} y ${plural(c.contratados, 'contratado', 'contratados')}. Se conservan todos y la cuenta no puede crear más. Acuerda con el cliente si contrata los que faltan o elimina alguno.`,
            omitible: true,
          }]
        : []),
      ...(c.planMax !== null && c.contratados > c.planMax
        ? [{
            ...base,
            id: `buzones:plan:${c.id}:${c.contratados}:${c.planMax}`,
            tipo: 'plan_correo_insuficiente',
            gravedad: 'urgente' as const,
            titulo: `Plan de correo insuficiente: ${c.nombre}`,
            detalle: `Tiene ${plural(c.contratados, 'buzón contratado', 'buzones contratados')} y su plan de correo admite ${c.planMax}. Cámbialo por uno mayor en Mailway para que pueda crearlos.`,
          }]
        : []),
    ];
  });
  return { items, lleno: filas.length > LIMITE };
}

/**
 * Contratos terminados que esperan un paso de la administración. Al cliente ya
 * se le han dado dos fechas, la de descargar sus datos y la de su supresión, y
 * ninguna de las dos se cumple sin una persona.
 */
function recogerContratosTerminados(ahora: number): Borrador[] {
  return contratosPorCerrar(ahora).map((c): Borrador => {
    const limite = c.finDescarga === null ? null : c.finDescarga + DIAS_PARA_SUPRIMIR * DIA;
    return {
      id: `fin-contrato:${c.id}`,
      tipo: c.finDescarga === null ? 'fin_contrato_sin_anotar' : 'datos_por_suprimir',
      grupo: 'facturacion',
      gravedad: limite !== null && limite - ahora <= 7 * DIA ? 'urgente' : 'atencion',
      titulo: `${c.finDescarga === null ? 'Contrato terminado sin anotar' : 'Datos por suprimir'}: ${c.nombre}`,
      detalle:
        limite === null
          ? 'El contrato ha terminado por impago y su fin no consta. Usa «Terminar el contrato» para que el cliente pueda descargar sus datos y empiece a contar el plazo de supresión.'
          : `El plazo de descarga del cliente ha terminado. Sus datos tienen que quedar suprimidos antes del ${fechaCorreo(limite)}.`,
      cuenta: { id: c.id, nombre: c.nombre },
      enlace: `/workspaces/${c.id}?tab=datos`,
      accion: 'Abrir la cuenta',
      desde: c.desde,
    };
  });
}

const FIN_POR_REVISAR: Record<ContratoPorRevisar['motivo'], { tipo: string; titulo: string; detalle: (fecha: string) => string }> = {
  en_marcha: {
    tipo: 'contrato_con_servicios',
    titulo: 'Contrato terminado con servicios activos',
    detalle: (f) => `El contrato terminó el ${f} y la web o el correo siguen activos. Revisa la cuenta y retira los servicios si procede.`,
  },
  sin_aplicar: {
    tipo: 'fin_contrato_sin_aplicar',
    titulo: 'Fin de contrato sin aplicar',
    detalle: (f) => `La fecha de fin era el ${f}, pero el cliente ha contratado otro servicio después. Termina el contrato o anula la fecha.`,
  },
  sin_avisar: {
    tipo: 'fin_contrato_sin_aviso',
    titulo: 'Fin de contrato sin aviso al cliente',
    detalle: (f) => `El cliente no ha recibido el aviso del fin de sus servicios, con fecha ${f}. Indica otra dirección o anota el medio y la fecha del aviso.`,
  },
  alta_a_medias: {
    tipo: 'fin_contrato_alta_a_medias',
    titulo: 'Contrato terminado con un alta sin terminar',
    detalle: (f) => `El contrato terminó el ${f} y el alta que pagó el cliente está detenida. Devuelve la parte no entregada y cancela el alta, o anula el fin del contrato.`,
  },
};

/** Contratos con fin que decide una persona (`contratosPorRevisar`). */
function recogerFinesPorRevisar(ahora: number): Borrador[] {
  return contratosPorRevisar(ahora).map((c): Borrador => {
    const t = FIN_POR_REVISAR[c.motivo];
    return {
      id: `fin-contrato-${c.motivo === 'sin_avisar' || c.motivo === 'alta_a_medias' ? c.motivo.replaceAll('_', '-') : 'revisar'}:${c.id}`,
      tipo: t.tipo,
      grupo: 'facturacion',
      gravedad: 'atencion',
      titulo: `${t.titulo}: ${c.nombre}`,
      detalle: `${t.detalle(fechaCorreo(c.desde))}${c.dominio ? ` La compra de ${c.dominio} quedó sin confirmar: compruébala en el registrador.` : ''}`,
      cuenta: { id: c.id, nombre: c.nombre },
      enlace: `/workspaces/${c.id}?tab=datos`,
      accion: 'Abrir la cuenta',
      desde: c.desde,
    };
  });
}

// ---------------------------------------------------------------------------
// IA
// ---------------------------------------------------------------------------

/** El tope total es del operador. Se enseña el porcentaje, no el importe: es coste y la bandeja también sale por correo. */
function avisoTopeTotal(): Borrador[] {
  const { topeCents, gastoCents, alcanzado } = estadoTopeIa();
  if (topeCents === 0) return []; // un tope a cero es un corte deliberado, no un aviso
  const pct = Math.floor((gastoCents / topeCents) * 100);
  if (!alcanzado && pct < IA_ATENCION) return [];
  return [
    {
      id: 'ia:tope_total',
      tipo: 'ia_tope_total',
      grupo: 'ia',
      gravedad: alcanzado ? 'urgente' : 'atencion',
      titulo: alcanzado ? 'Tope total de IA alcanzado' : `IA al ${Math.min(pct, 99)} % del tope total`,
      detalle: alcanzado
        ? 'Se rechazan las peticiones de todas las cuentas hasta el mes siguiente.'
        : 'Al alcanzarlo se rechazan las peticiones de todas las cuentas.',
      cuenta: null,
      enlace: '/accounting?tab=ia#proveedores',
      accion: 'Revisar el tope',
      desde: null,
    },
  ];
}

function recogerIa(): { items: Borrador[]; lleno: boolean } {
  const items: Borrador[] = avisoTopeTotal();
  const cuentas = negocioAll<{ id: string; name: string; billing_day: number; ai_budget_cents_month: number | null; ai_billing_mode: string | null }>(
    "SELECT id, name, billing_day, ai_budget_cents_month, ai_billing_mode FROM workspaces WHERE ai_enabled = 1 AND status = 'active' ORDER BY name ASC LIMIT 500",
  );
  if (cuentas.length === 0) return { items, lleno: false };
  const moneda = getBillingProfile().currency || 'EUR';
  const topePorDefecto = getAiAccountDefaults().accountBudgetCents;

  // Una consulta por día de facturación distinto (28 como mucho), no por cuenta:
  // el ciclo de cada cuenta empieza en su día.
  const venta = new Map<string, number>();
  for (const dia of new Set(cuentas.map((c) => c.billing_day))) {
    const desdeHora = Math.floor(currentCycleStartMs(dia) / HORA);
    const filas = negocioAll<{ workspace_id: string; total: number }>(
      `SELECT u.workspace_id, SUM(u.sale_micros) AS total
         FROM ai_usage_hourly u JOIN workspaces w ON w.id = u.workspace_id
        WHERE u.hour >= ? AND u.billing <> 'included' AND w.ai_enabled = 1 AND w.billing_day = ?
        GROUP BY u.workspace_id`,
      desdeHora,
      dia,
    );
    for (const f of filas) venta.set(f.workspace_id, f.total);
  }

  const sinTope: { id: string; name: string }[] = [];
  const conTope: Borrador[] = [];
  for (const c of cuentas) {
    const tope = c.ai_budget_cents_month ?? topePorDefecto;
    if (tope == null) {
      sinTope.push(c);
      continue;
    }
    if (tope <= 0) continue; // un tope a cero es un corte deliberado, no un aviso
    const gastado = Math.floor((venta.get(c.id) ?? 0) / 1e6);
    const pct = Math.floor((gastado / tope) * 100);
    if (pct < IA_ATENCION) continue;
    const agotado = gastado >= tope;
    conTope.push({
      id: `ia:tope:${c.id}`,
      tipo: 'ia_tope',
      grupo: 'ia',
      gravedad: agotado ? 'urgente' : 'atencion',
      titulo: agotado ? `Tope de IA alcanzado: ${c.name}` : `IA al ${pct} % del tope: ${c.name}`,
      detalle: agotado
        ? `${importe(gastado, moneda)} de ${importe(tope, moneda)} este ciclo. Sus peticiones se rechazan.`
        : `${importe(gastado, moneda)} de ${importe(tope, moneda)} este ciclo.`,
      cuenta: { id: c.id, nombre: c.name },
      enlace: `/workspaces/${c.id}?tab=facturacion`,
      accion: 'Revisar el tope',
      desde: null,
    });
  }
  conTope.sort((a, b) => ORDEN_GRAVEDAD[a.gravedad] - ORDEN_GRAVEDAD[b.gravedad]);
  items.push(...conTope.slice(0, LIMITE));

  if (sinTope.length > 0) {
    items.push({
      id: 'ia:sin_tope',
      tipo: 'ia_sin_tope',
      grupo: 'ia',
      gravedad: 'info',
      titulo: `${plural(sinTope.length, 'cuenta con IA sin tope de gasto', 'cuentas con IA sin tope de gasto')}`,
      detalle: `${lista(sinTope.map((c) => c.name))}.`,
      cuenta: sinTope.length === 1 ? { id: sinTope[0].id, nombre: sinTope[0].name } : null,
      enlace: sinTope.length === 1 ? `/workspaces/${sinTope[0].id}?tab=facturacion` : '/accounting?tab=ia#proveedores',
      accion: sinTope.length === 1 ? 'Establecer un tope' : 'Establecer un tope por defecto',
      desde: null,
      omitible: true,
    });
  }

  // Un modelo permitido que se cobra por coste más margen y no tiene precio se
  // rechaza siempre (402): el cliente lo ve fallar y aquí no avisaba nadie.
  const modoGlobal = getGlobalBillingMode();
  const algunaPorCoste = modoGlobal === 'cost_plus' || cuentas.some((c) => c.ai_billing_mode === 'cost_plus');
  const precios = new Map(
    negocioAll<{ model: string; cost_micros_in: number; cost_micros_out: number }>('SELECT model, cost_micros_in, cost_micros_out FROM ai_model_prices').map((p) => [p.model, p]),
  );
  const sinPrecio = getAllowedModels().filter((m) => {
    // Solo Gemini puede cobrarse por el catálogo, donde no hace falta precio por modelo.
    const proveedor = providerOf(m);
    if (!getProviderApiKey(proveedor) || (proveedor === 'gemini' && !algunaPorCoste)) return false;
    const p = precios.get(m);
    return !p || p.cost_micros_in <= 0 || p.cost_micros_out <= 0;
  });
  if (sinPrecio.length > 0) {
    items.push({
      id: 'ia:modelos_sin_precio',
      tipo: 'ia_modelo_sin_precio',
      grupo: 'ia',
      gravedad: 'atencion',
      titulo: `${plural(sinPrecio.length, 'modelo de IA sin precio', 'modelos de IA sin precio')}`,
      detalle: `${lista(sinPrecio, 4)}. Sus peticiones se rechazan.`,
      cuenta: null,
      enlace: '/accounting?tab=ia#margen',
      accion: 'Revisar los precios',
      desde: null,
    });
  }
  return { items, lleno: cuentas.length >= 500 || conTope.length > LIMITE };
}

// ---------------------------------------------------------------------------
// Plataforma: servidores, disco, certificados y alertas abiertas
// ---------------------------------------------------------------------------

type LectorDisco = () => Promise<{ total: number; free: number } | null>;
let lectorDisco: LectorDisco = hostDisk;

/** Las pruebas no pueden depender de lo lleno que esté el disco de quien las pasa. */
export function fijarLectorDiscoParaPruebas(lector: LectorDisco | null): void {
  lectorDisco = lector ?? hostDisk;
}

/** Alertas abiertas que ya entran en la bandeja por sus datos: no se cuentan dos veces. */
function alertaYaCubierta(type: string): boolean {
  return (
    type === 'server_down' ||
    // El tope de la IA ya sale por sus datos (`ia:tope_total`).
    type === 'ia_tope_total' ||
    type === 'negocio' ||
    type === 'invoice_email_failed' ||
    type === 'invoice_auto_issued' ||
    /^(pendiente|quote|request|portal|ws)_/.test(type)
  );
}

/** Alertas que se repiten en muchos servicios a la vez: con más de una, van en una sola fila. */
const FAMILIAS: { casa: (type: string) => boolean; clave: string; varios: string }[] = [
  { casa: (t) => t === 'backup_failed' || t === 'system_backup_failed', clave: 'copias', varios: 'copias de seguridad fallidas' },
  { casa: (t) => t === 'service_down' || t === 'crash_loop', clave: 'servicios', varios: 'servicios interrumpidos' },
  { casa: (t) => t === 'disk_quota' || t === 'disk_quota_soon', clave: 'cuota', varios: 'servicios sin espacio en disco' },
  { casa: (t) => /^deploy_|^autodeploy_/.test(t), clave: 'despliegues', varios: 'despliegues con fallos' },
  { casa: (t) => t.startsWith('stripe_'), clave: 'stripe', varios: 'cobros de Stripe por revisar' },
];

type AlertaAbierta = Pick<AlertRow, 'id' | 'type' | 'severity' | 'title' | 'message' | 'dedupe_key' | 'service_id' | 'project_id' | 'ts'> & { workspace_id: string | null };

/** Cada alerta en su fila, con lo que pasa y el sitio donde se arregla. */
function recogerAlertas(): { items: Borrador[]; lleno: boolean } {
  const abiertas = negocioAll<AlertaAbierta>(
    `SELECT id, type, severity, title, message, dedupe_key, service_id, project_id, workspace_id, ts
       FROM alerts
      WHERE resolved_at IS NULL AND severity IN ('critical', 'warning')
      ORDER BY CASE severity WHEN 'critical' THEN 0 ELSE 1 END, ts ASC
      LIMIT 200`,
  );
  const grupos = new Map<string, AlertaAbierta[]>();
  for (const a of abiertas) {
    if (alertaYaCubierta(a.type)) continue;
    const clave = FAMILIAS.find((f) => f.casa(a.type))?.clave ?? a.id;
    grupos.set(clave, [...(grupos.get(clave) ?? []), a]);
  }
  const items = [...grupos].map(([clave, alertas]): Borrador => {
    const [primera] = alertas;
    const familia = alertas.length > 1 ? FAMILIAS.find((f) => f.clave === clave) : undefined;
    return {
      id: familia ? `alertas:${clave}` : `alerta:${primera.id}`,
      tipo: 'alertas_abiertas',
      alerta: primera.type,
      grupo: 'plataforma',
      gravedad: alertas.some((a) => a.severity === 'critical') ? 'urgente' : 'atencion',
      titulo: familia ? `${alertas.length} ${familia.varios}` : recorta(primera.title, 120),
      detalle: familia ? lista(alertas.map((a) => recorta(a.title, 60))) : recorta(primera.message, 160),
      cuenta: null,
      enlace: (familia ? null : destinoDeAlerta(primera)) ?? '/alerts',
      accion: 'Revisar',
      desde: Math.min(...alertas.map((a) => a.ts)),
    };
  });
  return { items: items.slice(0, LIMITE), lleno: abiertas.length >= 200 || items.length > LIMITE };
}

async function recogerPlataforma(ahora: number): Promise<{ items: Borrador[]; lleno: boolean }> {
  const items: Borrador[] = [];

  const servidores = negocioAll<{ id: string; name: string; kind: string; is_local: number; status: string; last_error: string | null; last_ok_at: number | null; stats: string }>(
    'SELECT id, name, kind, is_local, status, last_error, last_ok_at, stats FROM servers ORDER BY is_local DESC, name ASC LIMIT 101',
  );
  const discos: { id: string; nombre: string; pct: number; libreMb: number; local: boolean }[] = [];
  for (const s of servidores.slice(0, 100)) {
    if (s.status === 'down') {
      items.push({
        id: `servidor:${s.id}`,
        tipo: 'servidor_caido',
        grupo: 'plataforma',
        gravedad: 'urgente',
        titulo: `${s.kind === 'mailway' ? 'Mailway no responde' : 'Servidor sin respuesta'}: ${s.name}`,
        detalle: `${recorta(s.last_error, 160) || 'No responde a la comprobación.'}${s.last_ok_at ? ` Respondió por última vez ${hace(s.last_ok_at, ahora)}.` : ''}`,
        cuenta: null,
        enlace: '/network',
        accion: 'Abrir los servidores',
        desde: s.last_ok_at,
      });
    }
    if (!s.is_local) {
      const st = safeParse<{ diskTotalMb?: unknown; diskFreeMb?: unknown }>(s.stats, {});
      if (typeof st.diskTotalMb === 'number' && typeof st.diskFreeMb === 'number' && st.diskTotalMb > 0) {
        discos.push({ id: s.id, nombre: s.name, pct: Math.floor((1 - st.diskFreeMb / st.diskTotalMb) * 100), libreMb: st.diskFreeMb, local: false });
      }
    }
  }
  const local = await lectorDisco().catch(() => null);
  if (local && local.total > 0) {
    discos.unshift({ id: 'srv_local', nombre: 'este servidor', pct: Math.floor((1 - local.free / local.total) * 100), libreMb: local.free / 1_048_576, local: true });
  }
  for (const d of discos) {
    if (d.pct < DISCO_ATENCION) continue;
    const libre = d.libreMb >= 1024 ? `${(d.libreMb / 1024).toFixed(1).replace('.', ',')} GB` : `${Math.round(d.libreMb)} MB`;
    items.push({
      id: `disco:${d.id}`,
      tipo: 'disco',
      grupo: 'plataforma',
      gravedad: d.pct >= DISCO_URGENTE ? 'urgente' : 'atencion',
      titulo: `Disco al ${d.pct} %: ${d.nombre}`,
      detalle: `Quedan ${libre} libres. Con el disco lleno fallan los despliegues y las copias.`,
      cuenta: null,
      enlace: d.local ? '/monitor' : '/network',
      accion: d.local ? 'Abrir el monitor' : 'Abrir los servidores',
      desde: null,
    });
  }

  if (tlsBlocked()) {
    items.push({
      id: 'tls:bloqueado',
      tipo: 'certificados',
      grupo: 'plataforma',
      gravedad: 'urgente',
      titulo: 'No se pueden emitir certificados',
      detalle: "Let's Encrypt rechaza el correo de contacto: los dominios nuevos se quedan sin HTTPS.",
      cuenta: null,
      enlace: '/settings#dominios-tls',
      accion: 'Corregir',
      desde: null,
    });
  }

  const alertas = recogerAlertas();
  return { items: [...items, ...alertas.items], lleno: alertas.lleno || servidores.length > 100 };
}

// ---------------------------------------------------------------------------
// Dominios: DNS y certificado
// ---------------------------------------------------------------------------

interface FilaDominio {
  host: string;
  service_id: string;
  dns: string;
  dns_detail: string | null;
  dns_ok_at: number | null;
  cert: string;
  cert_detail: string | null;
  cert_expires_at: number | null;
  cert_ok_at: number | null;
  web: string;
  web_detail: string | null;
  web_ok_at: number | null;
  web_fails: number;
  servicio: string;
  project_id: string;
  proyecto: string;
  ws_id: string | null;
  ws_nombre: string | null;
}

/**
 * Dominios que han dejado de funcionar o están a punto. Solo lee lo último que
 * guardó el sondeo (`vigiladominios.ts`): aquí no se sale a la red. Un dominio
 * que nunca ha apuntado a este servidor no entra (es un alta a medias, y eso ya
 * lo dice la pestaña del servicio); uno que apuntaba y ha dejado de hacerlo, sí.
 */
function recogerDominios(ahora: number): { items: Borrador[]; lleno: boolean } {
  const filas = negocioAll<FilaDominio>(
    `SELECT d.host, d.service_id, d.dns, d.dns_detail, d.dns_ok_at, d.cert, d.cert_detail, d.cert_expires_at, d.cert_ok_at,
            d.web, d.web_detail, d.web_ok_at, d.web_fails,
            s.name AS servicio, s.project_id, p.name AS proyecto, w.id AS ws_id, w.name AS ws_nombre
       FROM domain_watch d
       JOIN services s ON s.id = d.service_id
       JOIN projects p ON p.id = s.project_id
       LEFT JOIN workspaces w ON w.id = p.workspace_id
      WHERE s.stopped_at IS NULL
        AND COALESCE(w.status, 'active') = 'active'
        AND (
              (d.dns = 'mal' AND d.dns_fails >= ? AND d.dns_ok_at IS NOT NULL)
           OR (d.dns <> 'mal' AND d.cert = 'por_caducar')
           OR (d.dns <> 'mal' AND d.cert = 'mal' AND d.cert_fails >= ? AND (d.dns = 'ok' OR d.cert_ok_at IS NOT NULL))
           OR (d.dns <> 'mal' AND d.web = 'mal' AND d.web_fails >= ? AND d.web_ok_at IS NOT NULL)
            )
      ORDER BY d.host ASC
      LIMIT ?`,
    FALLOS_PARA_AVISAR,
    FALLOS_PARA_AVISAR,
    FALLOS_PARA_AVISAR,
    LIMITE + 1,
  );
  const items: Borrador[] = [];
  for (const f of filas.slice(0, LIMITE)) {
    const comun = {
      grupo: 'plataforma' as const,
      cuenta: cuentaDe(f.ws_id, f.ws_nombre),
      enlace: `/projects/${f.project_id}?s=${f.service_id}&tab=settings`,
      accion: 'Abrir el servicio',
    };
    const donde = `Servicio «${recorta(f.servicio, 60)}» de ${recorta(f.proyecto, 60)}.`;
    if (f.dns === 'mal') {
      items.push({
        ...comun,
        id: `dominio:${f.host}:dns`,
        tipo: 'dominio_dns',
        gravedad: 'urgente',
        titulo: `El dominio ${f.host} ya no apunta a este servidor`,
        detalle: `${recorta(f.dns_detail, 200) || 'Su DNS ha cambiado o ha dejado de responder.'} Apuntaba aquí ${hace(f.dns_ok_at ?? ahora, ahora)}. ${donde}`,
        desde: f.dns_ok_at,
      });
      continue;
    }
    // Aparte del certificado: pueden fallar los dos a la vez.
    if (f.web === 'mal' && f.web_fails >= FALLOS_PARA_AVISAR && f.web_ok_at !== null) {
      items.push({
        ...comun,
        id: `dominio:${f.host}:web`,
        tipo: 'web_caida',
        gravedad: 'urgente',
        titulo: `La web ${f.host} no responde`,
        detalle: `${recorta(f.web_detail, 200)} Funcionaba ${hace(f.web_ok_at, ahora)}. ${donde}`,
        desde: f.web_ok_at,
      });
    }
    if (f.cert === 'por_caducar' && f.cert_expires_at !== null) {
      const dias = Math.floor((f.cert_expires_at - ahora) / DIA);
      // Entre dos sondeos puede haberse renovado: eso lo dirá el siguiente. Aquí se cuenta con la fecha guardada.
      if (dias > DIAS_AVISO_CERTIFICADO) continue;
      const cuando = f.cert_expires_at <= ahora ? 'ha caducado' : dias < 1 ? 'caduca hoy' : dias === 1 ? 'caduca mañana' : `caduca en ${dias} días`;
      items.push({
        ...comun,
        id: `dominio:${f.host}:certificado`,
        tipo: 'dominio_certificado',
        gravedad: dias <= DIAS_URGENTE_CERTIFICADO ? 'urgente' : 'atencion',
        titulo: `El certificado de ${f.host} ${cuando}`,
        detalle: `No se ha renovado automáticamente. Comprueba que el dominio sigue apuntando a este servidor y que Let's Encrypt puede acceder a él. ${donde}`,
        desde: null,
      });
      continue;
    }
    if (f.cert === 'mal') {
      items.push({
        ...comun,
        id: `dominio:${f.host}:certificado`,
        tipo: 'dominio_certificado',
        // Si antes era válido, se ha roto algo que funcionaba; si no, es un alta que no termina.
        gravedad: f.cert_ok_at ? 'urgente' : 'atencion',
        titulo: `${f.host} no tiene un certificado válido`,
        detalle: `${recorta(f.cert_detail, 200) || 'Traefik no sirve un certificado válido para este nombre.'} ${
          f.cert_ok_at ? `Era válido ${hace(f.cert_ok_at, ahora)}.` : 'Los visitantes ven un aviso de seguridad del navegador.'
        } ${donde}`,
        desde: f.cert_ok_at,
      });
    }
  }
  return { items, lleno: filas.length > LIMITE };
}

// ---------------------------------------------------------------------------
// Puesta en marcha
// ---------------------------------------------------------------------------

/**
 * Lo que falta por configurar para que el negocio funcione solo. Cada paso se
 * calcula del estado real, así que desaparece al completarlo. Los que pueden no
 * aplicar a una instalación (no todo el mundo usa Mailway o el Área de
 * clientes) se pueden omitir; los imprescindibles, no.
 */
function recogerPuestaEnMarcha(): { items: Borrador[]; lleno: boolean } {
  const pasos: Borrador[] = [];
  const paso = (id: string, tipo: 'configuracion' | 'automatizacion', titulo: string, detalle: string, enlace: string, accion: string, omitible = true): void => {
    pasos.push({ id: `config:${id}`, tipo, grupo: 'puesta_en_marcha', gravedad: 'info', titulo, detalle, cuenta: null, enlace, accion, desde: null, omitible });
  };

  const perfil = getBillingProfile();
  if (!perfil.companyName.trim() || !perfil.taxId.trim() || !perfil.address.trim()) {
    paso('fiscal', 'configuracion', 'Faltan los datos fiscales', 'Sin ellos no se pueden emitir facturas.', '/accounting?tab=ajustes#empresa', 'Completar', false);
  }
  if (!perfil.iban.trim()) {
    paso('iban', 'configuracion', 'Falta el IBAN', 'Es la cuenta para las transferencias en presupuestos y facturas.', '/accounting?tab=ajustes#banco', 'Añadir');
  }

  const correoListo = mailReady();
  if (!correoListo) {
    paso('correo', 'configuracion', 'Falta el correo saliente', 'Sin él no se envían presupuestos, accesos ni avisos.', '/settings#correo', 'Configurar', false);
  } else if (getMailTransport() === 'mailway' && !(getFallbackSmtp() && smtpConfigured())) {
    paso('correo_respaldo', 'automatizacion', 'Añadir un correo de respaldo', 'Se usa si Mailway deja de responder.', '/settings#correo', 'Configurar');
  }
  if (!adminNotifyEmail()) {
    paso('aviso_correo', 'configuracion', 'Falta tu correo para los avisos', 'Recibe los avisos y el resumen diario.', '/accounting?tab=ajustes#empresa', 'Añadir');
  }

  const portal = getPortalSettings();
  if (!skywayPublicUrl()) {
    paso('panel_url', 'configuracion', 'Falta la dirección pública del panel', 'La necesitan los enlaces de los correos y del Área de clientes.', '/client-area#portal', 'Añadir');
  }
  if (!portal.publicUrl) {
    paso('portal_url', 'configuracion', 'Falta la dirección del Área de clientes', 'La necesitan los enlaces de los correos a los clientes.', '/client-area#portal', 'Añadir');
  }
  const claves = negocioGet<{ n: number }>('SELECT COUNT(*) AS n FROM portal_keys WHERE revoked_at IS NULL')?.n ?? 0;
  if (claves === 0) {
    paso('portal_clave', 'configuracion', 'Falta la clave del Área de clientes', 'La web la necesita para mostrar los datos de cada cliente.', '/client-area#claves', 'Crear');
  }

  // Sin la versión y la dirección del contrato de encargo y de las condiciones de
  // dominios no se acepta ningún presupuesto (`legal.ts` falla cerrado): se
  // paran las ventas. Desaparece sola al guardarlos.
  if (!legalConfigurado()) {
    paso(
      'documentos_legales',
      'configuracion',
      'Faltan los documentos legales',
      'Sin ellos, los clientes no pueden aceptar presupuestos.',
      '/client-area#documentos-legales',
      'Completar',
      false,
    );
  }

  // El catálogo, de una vez: si hay productos, cuáles deberían activar algo y si se vende IA.
  const filasProductos = negocioAll<{ name: string; category: string; billing_model: string; provision: string; price_cents: number }>(
    'SELECT name, category, billing_model, provision, price_cents FROM catalog_products WHERE active = 1 AND archived = 0 ORDER BY name ASC LIMIT 501',
  );
  const productos = filasProductos.slice(0, 500);
  if (productos.length === 0) {
    paso('catalogo', 'configuracion', 'El catálogo está vacío', 'Los presupuestos se preparan con sus productos.', '/catalog', 'Crear productos');
  } else {
    const sinCondicion = preciosFueraDeCondiciones(
      productos.map((p) => {
        const activa = parseProvision(p.provision);
        // Solo los dominios con terminación: los demás no tienen su precio en estas condiciones.
        return { name: p.name, price_cents: p.price_cents, dominio: activa.kind === 'domain' && !!activa.extension };
      }),
      getQuoteSettings(),
    );
    if (sinCondicion.length > 0) {
      paso(
        'precios_condiciones',
        'configuracion',
        'Un precio no coincide con las condiciones',
        `Las condiciones del presupuesto no indican el precio actual de ${sinCondicion.map((n) => `«${n}»`).join(', ')}.`,
        '/client-area#presupuestos',
        'Corregir',
        false,
      );
    }
    // Solo el alojamiento: el asistente con IA se activa en el proyecto de su web, y al cobrarse sale como trabajo por hacer.
    const sinActivar = productos.filter(
      (p) => p.billing_model === 'subscription' && p.category === 'hosting' && parseProvision(safeParse<unknown>(p.provision, null)).kind === 'none',
    );
    if (sinActivar.length > 0) {
      paso(
        'catalogo_activacion',
        'automatizacion',
        `${plural(sinActivar.length, 'producto no activa nada', 'productos no activan nada')} al contratarse`,
        `${lista(sinActivar.map((p) => p.name))}: falta «Al contratarlo».`,
        '/catalog',
        'Completar',
      );
    }
  }
  if (!anyProviderConfigured() && vendeIa()) {
    paso('ia_claves', 'configuracion', 'Falta una clave para la IA de los clientes', 'Sin ella se rechazan todas sus peticiones.', '/accounting?tab=ia#gateway', 'Añadir', false);
  }
  if (!mailwayConfigured()) {
    paso('mailway', 'configuracion', 'Falta conectar Mailway', 'Sin él no se crean los buzones ni los planes de correo.', '/settings#mailway', 'Conectar');
  }
  if (channelsConfigured().length === 0) {
    paso('canales', 'configuracion', 'Falta un canal de avisos', 'Una caída o una copia fallida se notifican al momento.', '/settings#avisos', 'Conectar');
  }
  // Solo si hay correos que leer: sin buzones conectados no tiene nada que hacer.
  if (paradaIaInterna()?.code === 'sin_clave' && vistaBuzones().some((b) => b.buzon)) {
    paso('ia_interna', 'automatizacion', 'Falta la clave de la IA interna', 'Resume las respuestas de los clientes y prepara un borrador.', '/accounting?tab=ia#ia-interna', 'Añadir');
  }

  // Lo que hoy se hace a mano y puede ir solo.
  const auto = getBillingAutomation();
  if (!auto.autoIssue) {
    paso('auto_emitir', 'automatizacion', 'Emitir las facturas automáticamente', 'Ahora quedan en borrador cada mes.', '/accounting?tab=ajustes#automatizacion', 'Activar');
  } else if (!auto.emailOnIssue && correoListo) {
    paso('auto_enviar_factura', 'automatizacion', 'Enviar la factura al emitirla', 'Ahora el cliente no la recibe por correo.', '/accounting?tab=ajustes#automatizacion', 'Activar');
  }
  if (!auto.emailOnOverdue && correoListo) {
    paso('auto_aviso_impago', 'automatizacion', 'Avisar al cliente si no paga', 'Ahora solo recibes tú el aviso.', '/accounting?tab=ajustes#impago', 'Activar');
  }
  const presupuestos = getQuoteSettings();
  if (presupuestos.onAccept === 'draft') {
    paso('auto_factura_presupuesto', 'automatizacion', 'Emitir la factura al aceptar un presupuesto', 'Ahora queda en borrador.', '/client-area#presupuestos', 'Activar');
  }
  if (!presupuestos.autoQuoteUpgrades) {
    paso('auto_ampliaciones', 'automatizacion', 'Presupuestar las ampliaciones automáticamente', 'Ahora cada petición espera en Solicitudes.', '/client-area#presupuestos', 'Activar');
  }
  if (portal.publicUrl && !Object.values(portal.selfService).some(Boolean)) {
    paso('autoservicio', 'automatizacion', 'Activar el autoservicio de los clientes', 'Gestionan sus buzones, su web, sus dominios y su equipo.', '/client-area#autoservicio', 'Activar');
  }
  // Primero lo imprescindible, después lo que falta por configurar y al final lo
  // que solo ahorra trabajo: quien abre la lista empieza por lo que más pesa.
  const peso = (p: Borrador): number => (p.omitible === false ? 0 : p.tipo === 'configuracion' ? 1 : 2);
  return { items: pasos.sort((x, y) => peso(x) - peso(y)), lleno: filasProductos.length > 500 };
}

// ---------------------------------------------------------------------------
// Omitidos
// ---------------------------------------------------------------------------

const CLAVE_OMITIDOS = 'pendientes.omitidos';
/** Los ids de los asuntos con fecha cambian solos: sin tope, la lista solo crecería. */
const MAX_OMITIDOS = 200;

export function idsOmitidos(): string[] {
  const v = safeParse<unknown>(getSetting(CLAVE_OMITIDOS), []);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** Omite o recupera un elemento. Devuelve false si se pide omitir algo que no se puede. */
export async function omitirPendiente(id: string, omitido: boolean): Promise<boolean> {
  const actuales = idsOmitidos().filter((x) => x !== id);
  if (omitido) {
    const { pendientes } = await listarPendientes({ incluirOmitidos: true });
    if (!pendientes.some((p) => p.id === id && p.omitible)) return false;
    actuales.push(id);
  }
  setSetting(CLAVE_OMITIDOS, JSON.stringify(actuales.slice(-MAX_OMITIDOS)));
  return true;
}

// ---------------------------------------------------------------------------
// La bandeja
// ---------------------------------------------------------------------------

function totalesDe(pendientes: Pendiente[]): TotalesPendientes {
  const t: TotalesPendientes = { urgente: 0, atencion: 0, info: 0, total: pendientes.length };
  for (const p of pendientes) t[p.gravedad] += 1;
  return t;
}

export async function listarPendientes(opts: { incluirOmitidos?: boolean; ahora?: number } = {}): Promise<ResultadoPendientes> {
  const ahora = opts.ahora ?? Date.now();
  const vacio = { items: [] as Borrador[], lleno: false };
  let incompleta = false;
  const fallo = (nombre: string, err: unknown): void => {
    incompleta = true;
    console.warn(`[pendientes] no se ha podido revisar «${nombre}»: ${err instanceof Error ? err.message : String(err)}`);
  };
  /** Un recolector que falla (un dato roto) no puede dejar al propietario sin los demás. */
  const seguro = <T>(nombre: string, sinDatos: T, fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      fallo(nombre, err);
      return sinDatos;
    }
  };

  const aceptados = seguro('presupuestos aceptados', { ...vacio, facturasYaVistas: new Set<string>() }, () => recogerAceptados(ahora));
  const traslados = seguro('traslados de dominio', vacio, () => recogerTraslados(ahora));
  const activaciones = seguro('activaciones', vacio, () => recogerActivaciones(ahora));
  const ventas = seguro('ventas', vacio, () => recogerVentas(ahora));
  const respuestas = seguro('respuestas por correo', [] as Borrador[], () => recogerRespuestas(ahora));
  const aprobaciones = seguro('acciones por aprobar', vacio, () => recogerAprobaciones(ahora));
  const encargos = seguro('webs a medida', vacio, () => recogerEncargos());
  const facturacion = seguro('facturación', vacio, () => recogerFacturacion(ahora, aceptados.facturasYaVistas));
  const correo = seguro('correo', [] as Borrador[], () => recogerCorreo(ahora));
  const devueltos = seguro('correos devueltos', vacio, () => recogerDevueltos(ahora));
  const certificados = seguro('certificados de supresión', [] as Borrador[], () => recogerCertificados());
  const buzones = seguro('buzones contratados', vacio, () => recogerBuzones());
  const contratos = seguro('contratos terminados', [] as Borrador[], () => [...recogerContratosTerminados(ahora), ...recogerFinesPorRevisar(ahora)]);
  const ia = seguro('IA', vacio, () => recogerIa());
  const plataforma = await recogerPlataforma(ahora).catch((err: unknown) => {
    fallo('plataforma', err);
    return vacio;
  });
  const dominios = seguro('dominios', vacio, () => recogerDominios(ahora));
  const puesta = seguro('puesta en marcha', vacio, () => recogerPuestaEnMarcha());

  const omitidos = new Set(idsOmitidos());
  // La puesta en marcha conserva su orden (lo imprescindible primero); lo demás,
  // por gravedad, por área y por antigüedad.
  const ordenPuesta = new Map(puesta.items.map((p, i) => [p.id, i]));
  const todos = [...aceptados.items, ...traslados.items, ...activaciones.items, ...ventas.items, ...respuestas, ...aprobaciones.items, ...encargos.items, ...facturacion.items, ...correo, ...devueltos.items, ...certificados, ...buzones.items, ...contratos, ...ia.items, ...plataforma.items, ...dominios.items, ...puesta.items]
    .map((b): Pendiente => {
      const omitible = b.omitible === true;
      const fuera = enNubimio(b.alerta ?? b.tipo, b.enlace);
      return { ...b, ...(fuera ? { enNubimio: fuera } : {}), omitible, omitido: omitible && omitidos.has(b.id) };
    })
    .sort(
      (a, b) =>
        ORDEN_GRAVEDAD[a.gravedad] - ORDEN_GRAVEDAD[b.gravedad] ||
        ORDEN_GRUPO[a.grupo] - ORDEN_GRUPO[b.grupo] ||
        (ordenPuesta.get(a.id) ?? 0) - (ordenPuesta.get(b.id) ?? 0) ||
        (a.desde ?? ahora) - (b.desde ?? ahora),
    );

  const vivos = todos.filter((p) => !p.omitido);
  const visibles = (opts.incluirOmitidos ? todos : vivos).slice(0, LIMITE_TOTAL);
  return {
    pendientes: visibles,
    // Los totales son de lo que sigue pendiente de verdad: lo omitido no cuenta
    // en el contador del menú ni en el resumen diario.
    totales: totalesDe(vivos),
    omitidos: todos.length - vivos.length,
    // La ausencia en una lectura recortada no demuestra que el asunto esté resuelto.
    // El resumen y el cierre de alertas también consumen este indicador.
    hayMas: aceptados.lleno || traslados.lleno || activaciones.lleno || ventas.lleno || aprobaciones.lleno || encargos.lleno || facturacion.lleno ||
      devueltos.lleno || buzones.lleno || ia.lleno || plataforma.lleno || dominios.lleno || puesta.lleno || todos.length > LIMITE_TOTAL,
    incompleta,
    generadoEn: ahora,
  };
}
