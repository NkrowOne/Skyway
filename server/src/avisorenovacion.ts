/**
 * Aviso previo de las renovaciones anuales (Legal, 25-12-2026): el correo que dice
 * qué se va a cargar en la tarjeta guardada y qué día, o que un precio sube.
 *
 * Es una condición del contrato, no una cortesía: sale aunque «Recordar las
 * renovaciones anuales» esté desactivado, y sin él ni se cobra con la tarjeta
 * (`cobroprevisto.ts`) ni se aplica la subida (`cuotavigente.ts`). Por eso, ante
 * la duda de si ha salido, cuenta como no enviado y lo mira una persona.
 */
import { fireWorkspaceAlert } from './alerts';
import { auditSystem } from './audit';
import { getBillingAutomation } from './billingsettings';
import { buzonDeClientes } from './captacionrespuestas';
import { fechaCorreo, portalPublicUrl, saludoCorreo, sendBrandMail } from './brandmail';
import { getBillingProfile, stripeDisponible } from './company';
import { confirmacionEnvioAutomatico, envioAutomatico, mailReady } from './correo';
import { suspendidaPorImpago } from './cargocuota';
import { CuotaPorRenovar, cuotasPorRenovar, tieneCuotaMensual } from './cuotascobrables';
import { cobroPrevisto } from './cobroprevisto';
import { facturaDeAnualidad } from './cuotadominio';
import { DIAS_AVISO, LineaAvisada, apuntarCuotasNuevas, avisosEnviados, dadaDeBaja, precioConocido, precioDeRenovacion } from './cuotavigente';
import { diaDeCobro } from './diacobro';
import { getInvoice, listWorkspaces, negocioAll, negocioGet, negocioRun, resolveAlertsByDedupe } from './db';
import { finDeContrato } from './legal';
import { TarjetaRow, esDomiciliacion, nombreTarjeta, tarjetaActiva } from './tarjetaguardada';
import { pendienteDeFactura } from './saldofacturas';
import type { InvoiceLine, WorkspaceRow } from './types';
import { MILLARES_SIEMPRE, id as newId, safeParse } from './util';

const DAY = 86_400_000;
const HORA = 3_600_000;
/** Días antes de la renovación (o de su factura) en que se envía: deja dos semanas para repetir uno que falle. */
const ABRE_DIAS = 45;
/** Lo que se puede retrasar un cobro para respetar los 30 días. Si haría falta más, ese año se paga con el enlace. */
const RETRASO_MAX_DIAS = 20;
const MAX_INTENTOS = 40;
const RESERVA_MS = 5 * 60_000;

export interface AvisoRow {
  id: string;
  workspace_id: string;
  vence_at: number;
  dominio: number;
  tarjeta_id: string;
  lineas: string;
  total_cents: number;
  currency: string;
  cobrar_at: number | null;
  estado: 'pendiente' | 'enviando' | 'enviado';
  intentos: number;
  intento_at: number | null;
  correo_id: string | null;
  baja_at: number | null;
  recordado_at: number | null;
}

export function importeAviso(cents: number, currency = 'EUR'): string {
  return new Intl.NumberFormat('es-ES', { style: 'currency', currency, ...MILLARES_SIEMPRE }).format(cents / 100).replace(/\s/g, '\u00a0');
}

interface Preparado {
  lineas: LineaAvisada[];
  subidas: LineaAvisada[];
  totalCents: number;
  cobrarAt: number | null;
  /** Hasta cuándo se puede dar de baja: antes de que empiece el año nuevo o de que se cobre. Con menos de 30 días hasta la renovación, hasta el día del cargo (Legal). */
  bajaAt: number;
}

/** El contenido del aviso si saliera ahora, o null si no hay nada que avisar o ya no da tiempo. */
function preparar(cuotas: CuotaPorRenovar[], tarjeta: TarjetaRow | null, ahora: number): Preparado | null {
  const limite = Math.min(...cuotas.map((c) => c.limiteMs));
  const natural = Math.max(...cuotas.map((c) => c.facturaMs));
  if (ahora < Math.min(limite, natural) - ABRE_DIAS * DAY) return null;
  const cargo = Math.max(...cuotas.map((c) => c.cargoMs));
  const cobrarAt = tarjeta ? diaDeCobro(Math.max(cargo, ahora + DIAS_AVISO * DAY)) : null;
  if (cobrarAt !== null && cobrarAt > diaDeCobro(cargo + RETRASO_MAX_DIAS * DAY)) return null;
  const lineas = cuotas.map((c): LineaAvisada => {
    const aplica = Math.min(c.limiteMs, c.facturaMs);
    // Una hora de margen: cuenta cuándo sale el correo, no cuándo se prepara.
    const aTiempo = ahora + HORA <= aplica - DIAS_AVISO * DAY;
    const anterior = precioConocido(c.sub, c.hoyCents);
    const unitCents = aTiempo ? c.hoyCents : precioDeRenovacion(c.sub, c.hoyCents, c.venceMs, aplica).unitCents;
    const base = Math.round(unitCents * c.qty) - c.descuentoCents;
    const totalCents = base + Math.round((base * c.taxRate) / 100) - Math.round((base * c.irpfRate) / 100);
    return { subId: c.subId, venceMs: c.venceMs, concepto: c.concepto, qty: c.qty, unitCents, anteriorCents: anterior, totalCents };
  });
  const subidas = lineas.filter((l) => l.unitCents > l.anteriorCents);
  // Sin tarjeta solo se avisa de una subida, y solo si todavía puede aplicarse.
  if (!tarjeta && subidas.length === 0) return null;
  const totalCents = lineas.reduce((s, l) => s + l.totalCents, 0);
  if (totalCents <= 0) return null;
  // La misma hora de margen que las subidas: cuenta cuándo sale el correo.
  const conPlazo = ahora + HORA <= limite - DIAS_AVISO * DAY;
  return { lineas, subidas, totalCents, cobrarAt, bajaAt: cobrarAt === null ? limite : conPlazo ? Math.min(limite, cobrarAt) : cobrarAt };
}

/** Textos de Legal (25-12-2026). Pura, para probarla sin correo. */
export function textoAviso(p: Pick<Preparado, 'lineas' | 'subidas' | 'totalCents' | 'cobrarAt' | 'bajaAt'>, venceMs: number, tarjeta: Pick<TarjetaRow, 'marca' | 'ultimos4' | 'tipo'> | null, currency: string, conLaCuota = false): { subject: string; paragraphs: string[] } {
  const conTarjeta = tarjeta && p.cobrarAt !== null;
  const fecha = fechaCorreo(conTarjeta ? p.cobrarAt! : venceMs);
  const baja = fechaCorreo(p.bajaAt);
  const total = importeAviso(p.totalCents, currency);
  const junto = conLaCuota ? ', junto con la cuota del mes' : '';
  const quitar = tarjeta && esDomiciliacion(tarjeta) ? 'anula la domiciliación' : 'elimina la tarjeta';
  const nombres = p.lineas.map((l) => l.concepto);
  const servicios = nombres.length > 1 ? `${nombres.slice(0, -1).join(', ')} y ${nombres.at(-1)}` : nombres[0];
  if (p.subidas.length > 0) {
    return {
      subject: `Cambia el precio de tu renovación del ${fecha}`,
      paragraphs: [
        ...p.subidas.map((l) => `Desde esta renovación, ${l.concepto} pasa de ${importeAviso(l.anteriorCents, currency)} a ${importeAviso(l.unitCents, currency)} al año${l.qty > 1 ? ' por unidad' : ''}, más IVA.`),
        conTarjeta
          ? `El ${fecha} cargaremos ${total} (IVA incluido) en ${nombreTarjeta(tarjeta)}${junto}.`
          : `El ${fecha} se renuevan tus servicios por ${total} (IVA incluido).`,
        ...(conTarjeta ? [`Si prefieres pagar de otra forma, ${quitar} en tu Área de clientes antes de esa fecha y te enviaremos un enlace de pago.`] : []),
        `Si no estás de acuerdo, responde a este correo antes del ${baja}: te daremos de baja sin coste ni penalización.`,
      ],
    };
  }
  return {
    subject: `Tu renovación del ${fecha}: ${total}`,
    paragraphs: [
      `El ${fecha} cargaremos ${total} (IVA incluido) en ${nombreTarjeta(tarjeta!)}${junto}, por la renovación de: ${servicios}.`,
      'No es necesaria ninguna gestión.',
      `Si prefieres pagar de otra forma, ${quitar} en tu Área de clientes antes de esa fecha y te enviaremos un enlace de pago. Si no quieres renovar, responde a este correo antes del ${baja}: la baja no tiene coste ni penalización.`,
    ],
  };
}

const claveEnvio = (id: string, intento: number): string => `aviso-renovacion:${id}:${intento}`;
const claveAlerta = (workspaceId: string): string => `ws:${workspaceId}:aviso_renovacion`;

function alertar(ws: WorkspaceRow, title: string, message: string): void {
  // Interna: dice qué ha fallado por nuestra parte.
  fireWorkspaceAlert({
    severity: 'warning',
    workspaceId: ws.id,
    type: 'negocio',
    title,
    message,
    explanation: 'Sin este aviso, la renovación no se cobra con la tarjeta ni se aplica una subida de precio: se factura al precio anterior y se paga con el enlace o por transferencia.',
    dedupeKey: claveAlerta(ws.id),
    quiet: true,
  });
}

async function avisar(ws: WorkspaceRow, cuotas: CuotaPorRenovar[], tarjeta: TarjetaRow | null, ahora: number): Promise<void> {
  const p = preparar(cuotas, tarjeta, ahora);
  if (!p) return;
  const [{ venceMs, currency, dominio }] = cuotas;
  const clave = [ws.id, venceMs, Number(dominio), tarjeta?.id ?? ''] as const;
  // Si el cliente cambia de tarjeta, la nueva lleva su propio aviso, con sus 30 días.
  negocioRun(
    `INSERT OR IGNORE INTO avisos_renovacion (id, workspace_id, vence_at, dominio, tarjeta_id, lineas, total_cents, currency, cobrar_at, created_at)
     VALUES (?, ?, ?, ?, ?, '[]', 0, ?, NULL, ?)`,
    newId('ren'),
    ...clave,
    currency,
    Date.now(),
  );
  const fila = negocioGet<AvisoRow>('SELECT * FROM avisos_renovacion WHERE workspace_id = ? AND vence_at = ? AND dominio = ? AND tarjeta_id = ?', ...clave)!;
  if (fila.estado === 'enviado') return repetirSiHaVuelto(ws, fila);
  if (fila.estado === 'enviando') {
    // Skyway se paró a mitad, o el servidor de correo no contestó: solo vale si consta que salió.
    const confirmado = confirmacionEnvioAutomatico(claveEnvio(fila.id, fila.intentos));
    if (confirmado !== null) darPorEnviado(ws, fila.id, confirmado);
    else if (Date.now() - (fila.intento_at ?? 0) > RESERVA_MS) alertar(ws, `Aviso de renovación sin confirmar: ${ws.name}`, 'No consta que el correo que avisa de la renovación se haya enviado. Compruébalo en el registro de correos.');
    return;
  }
  // El correo caído no debe agotar los intentos antes de que se arregle: uno cada hora los dos primeros días, después cada seis.
  const espera = fila.intentos < 24 ? HORA : 6 * HORA;
  if (fila.intentos >= MAX_INTENTOS || (fila.intento_at !== null && Date.now() - fila.intento_at < espera)) return;
  const destino = ws.billing_email?.trim() ?? '';
  if (!mailReady() || !destino) {
    alertar(ws, `No se ha podido avisar de la renovación a ${ws.name}`, mailReady() ? 'La cuenta no tiene correo de facturación.' : 'No hay correo saliente configurado.');
    return;
  }
  const intento = fila.intentos + 1;
  // Lo que se anuncia queda guardado antes de enviarlo: es lo que después se comprueba al cobrar.
  const reservado = negocioRun(
    "UPDATE avisos_renovacion SET estado = 'enviando', intentos = ?, intento_at = ?, lineas = ?, total_cents = ?, cobrar_at = ?, baja_at = ?, recordado_at = NULL WHERE id = ? AND estado = 'pendiente' AND intentos = ?",
    intento,
    Date.now(),
    JSON.stringify(p.lineas),
    p.totalCents,
    p.cobrarAt,
    p.bajaAt,
    fila.id,
    fila.intentos,
  );
  if (reservado !== 1) return;
  const texto = textoAviso(p, venceMs, tarjeta, currency, cuotas.some((c) => c.conLaCuota));
  const base = portalPublicUrl();
  const res = await sendBrandMail({
    to: destino,
    kind: 'renewal_notice',
    workspaceId: ws.id,
    // La baja se pide respondiendo: la respuesta tiene que llegar a un buzón que lee Skyway (`cobrotarjeta.ts`).
    replyTo: buzonDeClientes()?.buzon || getBillingProfile().email || undefined,
    subject: texto.subject,
    label: 'Renovación',
    preheader: texto.paragraphs[0],
    heading: texto.subject,
    paragraphs: [saludoCorreo(ws.contact_name || ws.name), ...texto.paragraphs],
    action: base ? (tarjeta ? { label: esDomiciliacion(tarjeta) ? 'Ver mi forma de pago' : 'Ver mi tarjeta', url: `${base}/clientes/facturas` } : { label: 'Ver mis servicios', url: `${base}/clientes/servicios` }) : undefined,
    idempotencyKey: claveEnvio(fila.id, intento),
    // Con esto el registro de correos guarda la clave del envío: por ella se sabe si salió y si ha vuelto.
    antesDeEnviar: () => {
      if (negocioRun("UPDATE avisos_renovacion SET intento_at = ? WHERE id = ? AND estado = 'enviando' AND intentos = ?", Date.now(), fila.id, intento) !== 1) throw new Error('El aviso ya no está reservado.');
    },
  });
  if (res.ok) return darPorEnviado(ws, fila.id, Date.now());
  if (res.incierto) return alertar(ws, `Aviso de renovación sin confirmar: ${ws.name}`, 'No consta que el correo que avisa de la renovación se haya enviado. Compruébalo en el registro de correos.');
  negocioRun("UPDATE avisos_renovacion SET estado = 'pendiente', ultimo_error = ? WHERE id = ? AND estado = 'enviando'", res.error.slice(0, 300), fila.id);
  alertar(ws, `No se ha podido avisar de la renovación a ${ws.name}`, res.error.slice(0, 300));
}

function darPorEnviado(ws: WorkspaceRow, id: string, at: number): void {
  const { intentos } = negocioGet<{ intentos: number }>('SELECT intentos FROM avisos_renovacion WHERE id = ?', id)!;
  const correo = envioAutomatico(claveEnvio(id, intentos));
  if (negocioRun("UPDATE avisos_renovacion SET estado = 'enviado', enviado_at = ?, correo_id = ?, ultimo_error = NULL WHERE id = ? AND estado = 'enviando'", at, correo, id) !== 1) return;
  resolveAlertsByDedupe(claveAlerta(ws.id));
  auditSystem('renewal_notice_sent', ws.name, { type: 'workspace', id: ws.id });
}

/** El correo ha vuelto y la cuenta tiene ya otra dirección: el aviso se envía otra vez, con sus 30 días. Con la misma, lo dice «Pendientes». */
function repetirSiHaVuelto(ws: WorkspaceRow, fila: AvisoRow): void {
  const correo = negocioGet<{ to_addr: string }>('SELECT to_addr FROM mail_log WHERE id = ? AND devuelto_at IS NOT NULL', fila.correo_id);
  if (!correo || correo.to_addr.trim().toLowerCase() === (ws.billing_email ?? '').trim().toLowerCase()) return;
  negocioRun("UPDATE avisos_renovacion SET estado = 'pendiente', enviado_at = NULL, correo_id = NULL WHERE id = ? AND estado = 'enviado'", fila.id);
}

/** Entre 7 y 30 días antes del cargo, como pide la marca de la tarjeta en las cuotas anuales (Legal, 27-12-2026). */
const RECORDAR_CARGO_DIAS = 14;
/** Una factura emitida puede mover el cargo más allá del día avisado. */
const MARGEN_RECORDAR_DIAS = 30;

/** Lo que de verdad se va a cargar de un aviso, o null si no hay nada que recordar. */
interface CargoPendiente {
  id: string;
  at: number;
  currency: string;
  bajaAt: number;
  conceptos: string[];
  /** Renovaciones aún sin factura, por el importe avisado. */
  avisadoCents: number;
  /** Facturas ya emitidas: lo que se carga es lo que queda por pagar de cada una. */
  facturas: Map<string, number>;
  /** La cuota del mes va dentro de alguna factura, o todavía falta por sumarse. */
  cuota: 'incluida' | 'aparte' | null;
}

function cargoPendiente(ws: WorkspaceRow, tarjeta: TarjetaRow, fila: AvisoRow, ahora: number): CargoPendiente | null {
  const c: CargoPendiente = { id: fila.id, at: fila.cobrar_at!, currency: fila.currency, bajaAt: fila.baja_at ?? 0, conceptos: [], avisadoCents: 0, facturas: new Map(), cuota: null };
  for (const l of safeParse<LineaAvisada[]>(fila.lineas, [])) {
    // Una cuota ya dada de baja no está en la factura: ni se nombra ni se suma.
    if (!negocioGet("SELECT 1 FROM workspace_subscriptions WHERE id = ? AND status = 'active' AND cancelled_at IS NULL", l.subId)) continue;
    // Con la baja pedida y sin tramitar, el cargo entero queda retenido (`cobroprevisto.ts`).
    if (dadaDeBaja(l.subId, l.venceMs)) return null;
    const factura = facturaDeAnualidad(ws.id, l.subId, l.venceMs);
    if (factura && factura.status !== 'draft') {
      const inv = getInvoice(factura.id);
      const previsto = inv ? cobroPrevisto(inv, ahora) : null;
      if (!inv || previsto?.estado !== 'previsto') continue;
      c.at = Math.max(c.at, previsto.at);
      c.facturas.set(inv.id, pendienteDeFactura(inv));
      if (safeParse<InvoiceLine[]>(inv.lines, []).some((x) => x.monthlyFee)) c.cuota = 'incluida';
    } else {
      c.avisadoCents += l.totalCents;
      if (!fila.dominio && tarjeta.cuota && tieneCuotaMensual(ws)) c.cuota ??= 'aparte';
    }
    c.conceptos.push(l.concepto);
  }
  return c.conceptos.length ? c : null;
}

const claveRecordatorio = (workspaceId: string): string => `ws:${workspaceId}:recordatorio_cargo`;

/** El único recordatorio de un cargo ya anunciado: importe y cómo darse de baja. Los del mismo día van juntos. */
async function recordarCargo(ws: WorkspaceRow, tarjeta: TarjetaRow, ahora: number): Promise<void> {
  const destino = ws.billing_email?.trim() ?? '';
  if (!mailReady() || !destino) return;
  // Un primer aviso que ha vuelto no lo ha recibido nadie, y sin él no se cobra: no se recuerda.
  const recibidos = new Set(avisosEnviados(ws.id).map((a) => a.id));
  const porDia = new Map<string, CargoPendiente[]>();
  const filas = negocioAll<AvisoRow>(
    "SELECT * FROM avisos_renovacion WHERE workspace_id = ? AND tarjeta_id = ? AND estado = 'enviado' AND recordado_at IS NULL AND cobrar_at > ? AND cobrar_at <= ? ORDER BY cobrar_at, dominio",
    ws.id,
    tarjeta.id,
    ahora - MARGEN_RECORDAR_DIAS * DAY,
    ahora + RECORDAR_CARGO_DIAS * DAY,
  );
  for (const fila of filas) {
    if (!recibidos.has(fila.id)) continue;
    const c = cargoPendiente(ws, tarjeta, fila, ahora);
    if (!c || c.at <= ahora || c.at > ahora + RECORDAR_CARGO_DIAS * DAY) continue;
    const dia = `${fechaCorreo(c.at)}:${c.currency}`;
    porDia.set(dia, [...(porDia.get(dia) ?? []), c]);
  }
  for (const cargos of porDia.values()) {
    const fecha = fechaCorreo(cargos[0].at);
    // Una factura puede llevar renovaciones de dos avisos: se suma una vez.
    const facturas = new Map(cargos.flatMap((c) => [...c.facturas]));
    const cents = cargos.reduce((s, c) => s + c.avisadoCents, 0) + [...facturas.values()].reduce((s, v) => s + v, 0);
    const total = importeAviso(cents, cargos[0].currency);
    const nombres = cargos.flatMap((c) => c.conceptos);
    const servicios = nombres.length > 1 ? `${nombres.slice(0, -1).join(', ')} y ${nombres.at(-1)}` : nombres[0];
    const aparte = cargos.some((c) => c.cuota === 'aparte');
    const incluida = !aparte && cargos.some((c) => c.cuota === 'incluida');
    // La fecha límite es la del primer aviso; pasada, no se promete otra.
    const bajas = cargos.map((c) => c.bajaAt).filter((t) => t > ahora);
    const plazo = bajas.length === cargos.length ? ` antes del ${fechaCorreo(Math.min(...bajas))}` : '';
    const subject = aparte ? `Recordatorio: el ${fecha} se cobra tu renovación y la cuota del mes` : `Recordatorio: el ${fecha} cargaremos ${total}`;
    const paragraphs = [
      aparte
        ? `El ${fecha} cargaremos en ${nombreTarjeta(tarjeta)} ${total} (IVA incluido) por la renovación anual de: ${servicios}, junto con la cuota del mes.`
        : `El ${fecha} cargaremos ${total} (IVA incluido) en ${nombreTarjeta(tarjeta)}, por la renovación anual de: ${servicios}${incluida ? ', y la cuota del mes' : ''}.`,
      // Pasada la fecha límite, la anualidad ya no se anula sin coste (condiciones de uso, 4): no se promete.
      plazo ? `Si no quieres renovar, responde a este correo${plazo}: la baja no tiene coste ni penalización.` : 'Si quieres darte de baja, responde a este correo.',
      `Si prefieres pagar de otra forma, ${esDomiciliacion(tarjeta) ? 'anula la domiciliación' : 'elimina la tarjeta'} en tu Área de clientes antes del cargo y te enviaremos un enlace de pago.`,
    ];
    // Se anota al empezar a enviar: si la respuesta se pierde o Skyway se para, no se repite.
    const anotar = (at: number | null): void => {
      for (const c of cargos) negocioRun('UPDATE avisos_renovacion SET recordado_at = ? WHERE id = ?', at, c.id);
    };
    let inicio = false;
    const base = portalPublicUrl();
    const res = await sendBrandMail({
      to: destino,
      kind: 'renewal_reminder',
      workspaceId: ws.id,
      replyTo: buzonDeClientes()?.buzon || getBillingProfile().email || undefined,
      subject,
      label: 'Renovación',
      preheader: paragraphs[0],
      heading: subject,
      paragraphs: [saludoCorreo(ws.contact_name || ws.name), ...paragraphs],
      action: base ? { label: esDomiciliacion(tarjeta) ? 'Ver mi forma de pago' : 'Ver mi tarjeta', url: `${base}/clientes/facturas` } : undefined,
      idempotencyKey: `recordatorio-cargo:${cargos.map((c) => c.id).join(':')}`,
      antesDeEnviar: () => {
        anotar(Date.now());
        inicio = true;
      },
    });
    if (res.ok) {
      anotar(Date.now());
      resolveAlertsByDedupe(claveRecordatorio(ws.id));
      auditSystem('renewal_reminder_sent', `${ws.name} (antes del cargo del ${fecha}) → ${destino}`, { type: 'workspace', id: ws.id });
      continue;
    }
    // Sin confirmar no se repite: mejor ninguno que dos.
    const incierto = res.incierto === true || (inicio && res.incierto === undefined);
    anotar(incierto ? Date.now() : null);
    fireWorkspaceAlert({
      severity: 'warning',
      workspaceId: ws.id,
      type: 'negocio',
      title: incierto ? `Recordatorio del cargo sin confirmar: ${ws.name}` : `No se ha podido recordar el cargo a ${ws.name}`,
      message: res.error.slice(0, 300),
      explanation: incierto ? 'No se repite. Compruébalo en el registro de correos.' : 'Se reintenta automáticamente. Si persiste, revisa el correo saliente.',
      dedupeKey: claveRecordatorio(ws.id),
      quiet: true,
    });
  }
}

let enMarcha = false;
/** Avisos que tocan ahora, de todas las cuentas. Nunca lanza ni se solapa. */
export async function avisosRenovacionTick(ahora = Date.now()): Promise<void> {
  if (enMarcha) return;
  enMarcha = true;
  try {
    apuntarCuotasNuevas();
    const conCobro = getBillingAutomation().cardRenewal;
    for (const ws of listWorkspaces()) {
      try {
        if (ws.status !== 'active' || (ws.dunning_stage ?? 0) >= 3 || finDeContrato(ws.id) !== null) continue;
        // Suspendida por impago no se carga nada: tampoco se anuncia. Si paga a tiempo, sale su aviso con la tarjeta.
        const tarjeta = conCobro && stripeDisponible(ws.id) && !suspendidaPorImpago(ws.id) ? tarjetaActiva(ws.id) : null;
        // Un correo por fecha y clase de factura: la del dominio va aparte.
        const grupos = new Map<string, CuotaPorRenovar[]>();
        for (const c of cuotasPorRenovar(ws, ahora)) {
          // Ha pedido no seguir: no se le anuncia un cobro.
          if (dadaDeBaja(c.subId, c.venceMs)) continue;
          const k = `${c.venceMs}:${c.dominio}:${c.cobrable}:${c.currency}`;
          grupos.set(k, [...(grupos.get(k) ?? []), c]);
        }
        for (const cuotas of grupos.values()) {
          const [c] = cuotas;
          const autorizada = c.cobrable && c.currency === 'EUR' && (c.dominio || !tarjeta?.solo_dominios);
          await avisar(ws, cuotas, autorizada ? tarjeta : null, ahora);
        }
        if (tarjeta) await recordarCargo(ws, tarjeta, ahora);
      } catch (err) {
        auditSystem('renewal_notice_failed', `${ws.id}: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`, { type: 'workspace', id: ws.id });
      }
    }
  } finally {
    enMarcha = false;
  }
}
