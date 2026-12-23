/**
 * Lo que la clave de los agentes (`agentesauth.ts`) puede leer de un cliente:
 * código, estado, fechas e importes. Cada respuesta se MONTA aquí campo a campo;
 * nunca se parte de una fila para quitarle lo que sobra, porque un campo nuevo
 * saldría a la vista.
 *
 * Además, ningún texto pasa tal cual: un código, un commit o una fecha solo
 * salen si tienen su forma. Así, un nombre escrito donde no toca (el número de
 * un presupuesto, el tipo de una alerta) tampoco sale.
 *
 * El código de un cliente es el id de su cuenta (`wsp_…`). El código que se le da
 * para identificarse por WhatsApp no sale: allí hace de contraseña.
 */
import type { AltaRow } from './altaweb';
import type { FilaEnvio } from './correo';
import type { TipoEncargo } from './encargosweb';
import type { MesDeMinutos } from './minutoscuenta';
import type { Pendiente } from './pendientes';
import type { ProvisionJobRow } from './provision';
import type { QuoteRow, QuoteSummary } from './quotes';
import { esReferencia, type RequestRow } from './requests';
import type { AlertRow, DeploymentRow, InvoiceRow, ServiceRow, ServiceRuntime, WorkspaceRow } from './types';
import { esWebSubida } from './webestatica';

/** Una palabra de una lista del código (`success`, `cambio-de-dominio`), sin cifras ni espacios. */
const palabra = (v: unknown): string | null => (typeof v === 'string' && /^[a-z]+(?:[_-][a-z]+){0,5}$/.test(v) && v.length <= 40 ? v : null);
/** Un número de documento: `PRE-2026-0001`, `FAC20260012`. */
const numero = (v: unknown): string | null => (typeof v === 'string' && /^[A-Z]{0,8}[-/]?\d[\d/-]{0,24}$/.test(v) ? v : null);
const commit = (v: unknown): string | null => (typeof v === 'string' && /^[0-9a-f]{40}$/.test(v) ? v : null);
const moneda = (v: unknown): string | null => (typeof v === 'string' && /^[A-Z]{3}$/.test(v) ? v : null);
const cifra = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function vistaCuenta(ws: WorkspaceRow, proyectos: number) {
  return { cuenta: ws.id, estado: palabra(ws.status), plan: ws.plan_id, alta: cifra(ws.created_at), proyectos };
}

export function vistaServicio(s: ServiceRow, cuenta: string | null, runtime: ServiceRuntime, pendiente: boolean, ultimo: DeploymentRow | undefined) {
  return {
    id: s.id,
    proyecto: s.project_id,
    cuenta,
    tipo: esWebSubida(s) ? 'web' : palabra(s.type),
    estado: palabra(runtime.state),
    reinicios: cifra(runtime.restartCount),
    /** Hay cambios guardados que su último despliegue no lleva. */
    cambiosPendientes: pendiente,
    /** Tiene algún dominio. Cuál es, no: el de un cliente dice quién es. */
    publicado: ((s.config as { domains?: string[] }).domains ?? []).length > 0,
    ultimoDespliegue: ultimo ? vistaDespliegue(ultimo) : null,
  };
}

/** Sin el mensaje del commit ni el error: son textos libres. El registro va aparte. */
export function vistaDespliegue(d: DeploymentRow) {
  return {
    id: d.id,
    servicio: d.service_id,
    estado: palabra(d.status),
    disparador: palabra(d.trigger),
    commit: commit(d.commit_sha),
    creado: cifra(d.created_at),
    terminado: cifra(d.finished_at),
    /** Tiene imagen: se puede volver a ella mientras siga en el servidor. */
    conImagen: !!d.image_tag,
  };
}

/** Sin título ni mensaje: llevan el nombre del cliente. */
export function vistaAlerta(a: AlertRow, cuenta: string | null) {
  return {
    id: a.id,
    tipo: palabra(a.type),
    gravedad: palabra(a.severity),
    fecha: cifra(a.ts),
    resuelta: cifra(a.resolved_at),
    proyecto: a.project_id,
    servicio: a.service_id,
    cuenta,
  };
}

export function vistaPresupuesto(q: QuoteSummary) {
  return {
    id: q.id,
    numero: numero(q.number),
    cuenta: q.workspaceId,
    estado: palabra(q.status),
    creado: cifra(q.createdAt),
    enviado: cifra(q.sentAt),
    valido: cifra(q.validUntil),
    aceptado: cifra(q.acceptedAt),
    pagado: cifra(q.paidAt),
    pendienteDePago: q.awaitingPayment === true,
    pagoUnicoCents: cifra(q.onceTotalCents),
    mensualCents: cifra(q.monthlyTotalCents),
    anualCents: cifra(q.yearlyTotalCents),
    moneda: moneda(q.currency),
  };
}

export function vistaPresupuestoSinEncargo(q: QuoteRow, tipos: TipoEncargo[]) {
  return { id: q.id, aceptado: cifra(q.accepted_at), tipos };
}

export function vistaFactura(f: InvoiceRow, pendienteCents: number, vence: number | null, vencida: boolean) {
  return {
    id: f.id,
    numero: numero(f.number),
    cuenta: f.workspace_id,
    tipo: palabra(f.invoice_type),
    estado: palabra(f.status),
    emitida: cifra(f.issued_at),
    vence: cifra(vence),
    vencida,
    pagada: cifra(f.paid_at),
    totalCents: cifra(f.total_cents),
    pendienteCents,
    moneda: moneda(f.currency),
  };
}

export function vistaSolicitud(r: RequestRow, correos = 0) {
  return { id: r.id, codigo: esReferencia(r.referencia) ? r.referencia : null, correos: cifra(correos), cuenta: r.workspaceId, tipo: palabra(r.kind), estado: palabra(r.status), recibida: cifra(r.createdAt), actualizada: cifra(r.updatedAt) };
}

export function vistaAlta(a: AltaRow) {
  return {
    id: a.id,
    cuenta: a.workspace_id,
    presupuesto: a.quote_id,
    servicio: a.servicio_id,
    tipo: palabra(a.tipo),
    estado: palabra(a.estado),
    fase: palabra(a.fase),
    intentos: cifra(a.intentos),
    /** El motivo lleva el dominio y el nombre: aquí solo si lo hay. */
    conError: !!a.ultimo_error,
    creada: cifra(a.created_at),
    actualizada: cifra(a.updated_at),
    terminada: cifra(a.hecha_at),
  };
}

export function vistaTrabajo(j: ProvisionJobRow) {
  return {
    id: j.id,
    cuenta: j.workspace_id,
    presupuesto: j.quote_id,
    tipo: palabra(j.kind),
    estado: palabra(j.status),
    intentos: cifra(j.attempts),
    conError: !!j.last_error,
    creado: cifra(j.created_at),
    terminado: cifra(j.done_at),
    siguienteIntento: cifra(j.next_attempt_at),
  };
}

/** Sin título, detalle ni enlace: nombran al cliente y lo que ha pedido. */
export function vistaPendiente(p: Pendiente) {
  return { tipo: palabra(p.tipo), grupo: palabra(p.grupo), gravedad: palabra(p.gravedad), cuenta: p.cuenta?.id ?? null, desde: cifra(p.desde), omitido: p.omitido };
}

/** Si un correo ha salido. Sin a quién, el asunto ni el error, que repite la dirección. */
export function vistaEnvio(e: FilaEnvio) {
  return { fecha: cifra(e.ts), tipo: palabra(e.kind), estado: palabra(e.status), via: palabra(e.transport), cuenta: e.workspace_id, devuelto: cifra(e.devuelto_at) };
}

/** Un mes de minutos, sin lo anotado: el detalle lo escribe una persona. */
export function vistaMinutos(m: MesDeMinutos) {
  return { mes: m.mes, incluidos: m.incluidos, gastados: m.gastados, sinCobro: m.sinCobro, deMas: m.deMas, tramosCobrados: m.tramosCobrados, tramosPorCobrar: m.tramosPorCobrar };
}
