/**
 * La cuenta como la ve su propietario en el Área de clientes, para la
 * administración y solo para mirar (docs/FUNCIONALIDAD.md §6.9.6).
 *
 * No se actúa por el cliente: es una lectura aparte, con sus propias rutas, que
 * reutiliza lo que el Área calcula para él. Cada dato se copia campo a campo: un
 * enlace, un código, la tarjeta guardada o cualquier campo nuevo del Área no
 * llega aquí si no se añade a mano. Fuera siempre: buzones, mensajes, sesiones,
 * claves y teléfonos.
 */
import { dominiosConDns } from './altaservidores';
import { altasDeCuenta } from './altaportal';
import { esAvisoParaCliente } from './brandmail';
import { getBillingProfile } from './company';
import { listWorkspaceAlerts, listWorkspaceProjects } from './db';
import { portalQuoteSummaries } from './quotes';
import { portalRequestSummaries } from './requests';
import { cuotasDelCliente, facturasDelCliente, portalAccount, portalInvoiceView, serviciosDeProyectos } from './routes/portal';
import { itemParaPortal, type TimelineCategory, workspaceTimeline } from './timeline';
import type { WorkspaceRow } from './types';

type Situacion = 'activa' | 'suspendida' | 'cancelada' | 'terminada' | 'por_terminar';

/** Cómo está la cuenta, con la misma regla que el Área (`estadoDeCuenta`, en la web de Nubimio). */
function situacionDe(ws: WorkspaceRow, fin: { ended: boolean } | null): Situacion {
  const avisos = new Set(listWorkspaceAlerts(ws.id).filter((a) => esAvisoParaCliente(a.type)).map((a) => a.type));
  if (fin?.ended) return 'terminada';
  if (avisos.has('ws_cancelled')) return 'cancelada';
  if (avisos.has('ws_ai_suspended')) return 'suspendida';
  return fin ? 'por_terminar' : 'activa';
}

type Servicio = ReturnType<typeof serviciosDeProyectos>[number]['services'][number];

/** Con la cuenta cortada, el cliente lee «Suspendido» o «Terminado» en lo que Skyway ha detenido. */
function estadoDelServicio(s: Servicio, situacion: Situacion): Servicio['status'] | 'suspendido' | 'terminado' {
  if (s.status === 'running' || s.kind === 'database') return s.status;
  if (situacion === 'terminada') return 'terminado';
  return situacion === 'suspendida' || situacion === 'cancelada' ? 'suspendido' : s.status;
}

export function vistaDelCliente(ws: WorkspaceRow, ahora = Date.now()) {
  const cuenta = portalAccount(ws);
  const situacion = situacionDe(ws, cuenta.contractEnd);
  const facturas = facturasDelCliente(ws.id).map((i) => portalInvoiceView(i, ahora));
  // Lo que se cargará en la tarjeta guardada no le toca pagarlo al cliente.
  const porPagar = facturas.filter((f) => f.pendingCents > 0 && !f.autoCharge);
  return {
    cuenta: { id: cuenta.id, nombre: cuenta.name, plan: cuenta.planName, desde: cuenta.since, situacion },
    porPagar: {
      cents: porPagar.reduce((s, f) => s + f.pendingCents, 0),
      vencidoCents: porPagar.filter((f) => f.overdue).reduce((s, f) => s + f.pendingCents, 0),
      moneda: getBillingProfile().currency || 'EUR',
    },
    altas: altasDeCuenta(ws.id, ahora).map((a) => ({ id: a.id, negocio: a.negocio, tipo: a.tipo, dominio: a.dominio, terminada: a.estado === 'hecho', pasosPendientes: a.pendiente.length })),
    proyectos: serviciosDeProyectos(listWorkspaceProjects(ws.id)).map((p) => ({
      id: p.id,
      nombre: p.name,
      servicios: p.services.map((s) => ({ id: s.id, nombre: s.name, clase: s.kind, estado: estadoDelServicio(s, situacion), dominios: s.domains })),
    })),
    dominios: dominiosConDns(ws.id).map((d) => ({ dominio: d.dominio, caduca: d.caduca ?? null })),
    cuotas: cuotasDelCliente(ws.id, ahora).map((c) => ({ id: c.id, nombre: c.name, cantidad: c.qty, unidadCents: c.unitCents, periodo: c.interval, estado: c.status, primerCobro: c.firstChargeAt })),
    facturas: facturas.map((f) => ({
      id: f.id,
      numero: f.number,
      estado: f.status,
      concepto: f.concept,
      emitida: f.issuedAt,
      vence: f.dueAt,
      vencida: f.overdue,
      totalCents: f.totalCents,
      pendienteCents: f.pendingCents,
      moneda: f.currency,
      transferenciaAvisada: !!f.transferNotifiedAt,
      cargoPrevisto: f.autoCharge ? { fecha: f.autoCharge.at, enCurso: f.autoCharge.processing } : null,
    })),
    presupuestos: portalQuoteSummaries(ws.id).map((q) => ({
      id: q.id,
      numero: q.number,
      titulo: q.title,
      estado: q.status,
      unaVezCents: q.onceTotalCents,
      mesCents: q.monthlyTotalCents,
      anioCents: q.yearlyTotalCents,
      moneda: q.currency,
      enviado: q.sentAt,
      valido: q.validUntil,
      // Con su factura emitida, el pago ya está en la lista de facturas (`pagosPendientes`, en la web de Nubimio).
      porPagarCents: q.status === 'accepted' && !q.paidAt && !q.invoiceNumber ? q.dueCents : 0,
      transferenciaAvisada: !!q.transferNotifiedAt,
    })),
    solicitudes: portalRequestSummaries(ws.id).map((r) => ({ id: r.id, numero: r.numero, clase: r.kind, asunto: r.subject, estado: r.status, fecha: r.createdAt })),
  };
}

export type VistaDelCliente = ReturnType<typeof vistaDelCliente>;

/**
 * De qué apartados se enseña el detalle: lo que ya está en el resumen. En los demás lleva la dirección
 * de un buzón o de una persona del equipo, el asunto de un correo, el nombre de una clave o lo que ha
 * escrito el cliente.
 */
const CON_DETALLE: ReadonlySet<TimelineCategory> = new Set(['billing', 'service', 'request']);

/** Su Actividad, con los títulos que lee él (la lista blanca de `timeline.ts`) y sin los datos reservados. */
export function actividadDelCliente(ws: WorkspaceRow, before?: string) {
  const pagina = workspaceTimeline(ws.id, { audience: 'client', limit: 30, before });
  const items = pagina.items.map(itemParaPortal).map((it) => ({ ...it, detail: CON_DETALLE.has(it.category) && !it.detail.includes('@') ? it.detail : '' }));
  return { items, nextBefore: pagina.nextBefore };
}
