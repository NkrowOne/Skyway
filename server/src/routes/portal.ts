/**
 * API del portal (`/api/portal/*`): la que consume la web pública (el Área de
 * clientes) servidor a servidor con una clave `skp_`. Ver `portalauth.ts` para
 * el modelo de seguridad y `docs/AREA-CLIENTES.md` para el contrato.
 *
 * Reglas que cumple cada ruta:
 * - Nada de borradores de factura, presupuestos en borrador o cancelados,
 *   notas internas ni secretos. Un id de otra cuenta responde 404, como si no
 *   existiera (en facturas y presupuestos).
 * - El resumen no llama a Docker: usa el estado guardado. Mailway se consulta
 *   con plazo de 6 s y caché de 60 s, y si falla el resumen sigue respondiendo.
 * - Errores siempre `{ error, code }` (y `errors` en las validaciones).
 */
import { numerosDeCuenta, quitarNumero, vistaNumero } from '../whatsapp';
import { avisarSeguridad, comprobarCodigoSeguridad, correoTapado, crearPase, exigeCodigo, movilParaCodigos, movilTapado, pedirCodigoSeguridad } from '../codigoseguridad';
import { HORAS_ESPERA, cancelarRecuperacion, confirmarIdentidad, empezarRecuperacion, enviarAlCorreoNuevo, recuperacionDisponible, terminarSolicitud } from '../recuperacionacceso';
import { SmsError, comprobarCodigo, estadoMovil, movilVerificado, pedirCodigo, smsDisponible } from '../verificacionmovil';
import { leerAjustesWhatsapp, lineaWhatsapp, telefonoLegible } from '../whatsappavisos';
import { metodosDeCobro } from '../cobro';
import { errorNifCliente } from '../nif';
import { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import { getBillingProfile, getStripeSecretKey, stripeAdmiteCuenta, stripeDisponible } from '../company';
import { pendienteDeFactura } from '../saldofacturas';
import {
  getInvoice,
  getPlan,
  getProduct,
  latestDeploymentsByService,
  listInvoices,
  listProducts,
  listServicesForProjects,
  listSubscriptions,
  listWorkspaceAlerts,
  listWorkspaceProjects,
  updateWorkspace,
  getWorkspace,
  negocioGet,
  transaction,
} from '../db';
import { brandName, esAvisoParaCliente, getPortalSettings, notifyAdmin, supportEmail } from '../brandmail';
import {
  MailwayError,
  PORTAL_MAILWAY_TIMEOUT_MS,
  createClientSso,
  getClientByRefWithin,
  mailwayConfigured,
  workspaceExternalRef,
} from '../mailway';
import { accountCurrency, productInterval, quotableProduct } from './launch';
import { avisarTransferencia } from '../avisotransferencia';
import { PORTAL_NEXT, portalLoginAvailable, requestPortalAccess, verifyPortalAccess } from '../portalaccess';
import { anyProviderConfigured } from '../aigateway';
import { finParaCliente } from '../fincontrato';
import { CuentaCorreoError, clienteLocalComprobado, olvidarCorreoCuenta, vistaCorreoCuenta } from '../cuentacorreo';
import { asistentesDeCuenta } from '../asistente';
import { portalAiSummary } from '../portalai';
import { countPendingProvisionJobs, runProvisionJobs } from '../provision';
import { consumoDeCuenta, effectiveQuota, workspaceAllocation, workspacePlan } from '../quota';
import { portalDocumentosRoutes, portalEnlaceFirmaRoutes } from './documentos';
import { ID_DOCUMENTOS, LegalError, comprobarVersionesVistas, contratoPorFirmar, estadoLegalDe, finDeContrato, registrarAceptacionesLegales } from '../legal';
import { comprobarHuellasVistas, confirmarLegalConLaWeb } from '../legalweb';
import { contratosAutomaticosTick } from '../firmaautomatica';
import { dominiosConDns } from '../altaservidores';
import { elegirDnssec } from '../dnssec';
import { anotarSinOfertas, estadoOfertas, retirarSinOfertas } from '../ofertas';
import { portalAudit, portalAuth, portalClient, portalEpochVigente, portalError, portalOwner, requirePortalOwner } from '../portalauth';
import { ImagenError, MAX_PETICION_IMAGEN, pedirTurno, permisoImagenes, subirImagen, topesDe } from '../imagenessolicitud';
import { CANAL_NUBI, portalRequestSummaries, createRequest } from '../requests';
import { META_TIENDA, cambiosDeMensaje, tiendaDeCuenta } from '../gestiontienda';
import { tarifaCambios } from '../minutoscuenta';
import { leerGestion } from '../gestioncontrato';
import { leerCambioWeb } from '../cambiowebportal';
import {
  QuoteActor,
  QuoteError,
  acceptQuote,
  commentQuote,
  documentosDelPresupuesto,
  fmtEur,
  getPortalQuoteForWorkspace,
  getQuoteByPublicToken,
  markQuoteViewed,
  notifyQuoteTransfer,
  permisoDeFactura,
  portalQuoteSummaries,
  portalQuoteView,
  quotePdf,
  quotePublicUrl,
  rejectQuote,
  sentContent,
} from '../quotes';
import { vistaCliente, vistaPublica } from '../recomendaciones';
import { claseDeServicio } from '../servicioclase';
import { createSkywaySsoTicket, skywayPublicUrl } from '../sso';
import {
  ResultadoEnlaceStripe,
  clienteDeStripe,
  enlaceStripeFactura,
  invoiceFilename,
  invoicePdf,
  transferenciaStripeDisponible,
  urlsDeVuelta,
  vueltaFacturasAreaClientes,
} from './billing';
import { rateLimit } from '../ratelimit';
import { suspendidaPorImpago } from '../cargocuota';
import { cobroDeFactura, cobroPrevisto } from '../cobroprevisto';
import { quitarTarjetaDelCliente } from '../cobrotarjeta';
import { baseAnualCobrable, cuotaMensual, tieneCuotaMensual } from '../cuotascobrables';
import { avisosEnviados, dadaDeBaja } from '../cuotavigente';
import { StripeError, crearSesionGuardarTarjeta } from '../stripe';
import { Permiso, QuienPermite, TEXTO_QUITAR, TEXTO_QUITAR_CUOTA, apuntarPermiso, casilla, enlaceSinGuardar, getTarjeta, guardarDisponible, marcaLegible, permisoTarjeta, permisosCuota, tarjetaActiva, tarjetaPorLeer } from '../tarjetaguardada';
import { altaPortalRoutes } from './altaweb';
import { altasDeCuenta } from '../altaportal';
import { InvoiceLine, InvoiceRow, ProjectRow, ServiceRow, WorkspaceRow } from '../types';
import { recortarTexto, safeParse } from '../util';

const DAY_MS = 86_400_000;
const CACHE_MS = 60_000;
const CACHE_MAX = 1000;

// ---------- utilidades de respuesta ----------

/** Errores de validación por campo, como los espera la web (`errors: Record<campo, mensaje>`). */
function validationErrors(err: ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of err.issues) {
    const campo = issue.path.join('.') || '_';
    if (!out[campo]) out[campo] = issue.message;
  }
  return out;
}

/** Valida un cuerpo; si no vale responde `400 validation` y devuelve null. */
function parseBody<T extends z.ZodTypeAny>(schema: T, body: unknown, reply: FastifyReply): z.infer<T> | null {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  portalError(reply, 400, 'validation', 'Revisa los datos del formulario.', { errors: validationErrors(r.error) });
  return null;
}

function sendQuoteError(reply: FastifyReply, err: QuoteError): FastifyReply {
  return portalError(reply, err.status, err.code, err.message, err.errors ? { errors: err.errors } : {});
}

function sendPdf(reply: FastifyReply, filename: string, pdf: Buffer): FastifyReply {
  reply.header('Content-Disposition', `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '-')}"`);
  reply.type('application/pdf');
  return reply.send(pdf);
}

// ---------- cuenta ----------

type ConContacto = WorkspaceRow & { contact_name?: string | null; contact_phone?: string | null };

export function portalAccount(ws: WorkspaceRow) {
  const w = ws as ConContacto;
  return {
    id: ws.id,
    name: ws.name,
    status: ws.status,
    billingEmail: ws.billing_email ?? '',
    taxId: ws.billing_tax_id ?? '',
    address: ws.billing_address ?? '',
    country: ws.billing_country || 'ES',
    contactName: w.contact_name ?? '',
    contactPhone: w.contact_phone ?? '',
    planName: ws.plan_id ? (getPlan(ws.plan_id)?.name ?? null) : null,
    since: ws.created_at,
    // Fin del contrato, ya cumplido (`ended`) o con fecha, y hasta cuándo puede descargar sus datos. Null si sigue activo.
    contractEnd: finParaCliente(ws.id),
  };
}

/**
 * El plan de la cuenta para su dueño: lo que incluye (la cuota efectiva, con
 * las ampliaciones ya activadas) y lo que tiene asignado hoy. Es lo que ha
 * contratado: sin costes ni nada interno.
 */
function portalPlan(ws: WorkspaceRow) {
  const quota = effectiveQuota(ws, workspacePlan(ws));
  const alloc = workspaceAllocation(ws.id);
  const consumo = consumoDeCuenta(ws, workspacePlan(ws));
  return {
    name: ws.plan_id ? (getPlan(ws.plan_id)?.name ?? null) : null,
    // Condición de consumo contratada: `cerrado` (no consume más de la cuota y
    // no se factura uso), `ampliable` (hasta el techo; el exceso se factura) o
    // `sin_tope`. Sin precios: los del exceso están en su presupuesto.
    consumption: {
      mode: consumo.mode,
      cpuCeiling: consumo.cap?.cpuCores ?? null,
      memoryCeilingMb: consumo.cap?.memoryMb ?? null,
    },
    quota: {
      cpuCores: quota.cpuCores,
      memoryMb: quota.memoryMb,
      diskMb: quota.diskMb,
      maxProjects: quota.maxProjects,
      maxServices: quota.maxServices,
      maxMembers: quota.maxMembers,
    },
    usage: {
      projects: alloc.projects,
      services: alloc.services,
      members: alloc.members,
      cpuCores: alloc.cpuCores,
      memoryMb: alloc.memoryMb,
      diskMb: alloc.diskMb,
    },
  };
}

// ---------- facturas ----------

/** Solo lo expedido: emitidas, cobradas o anuladas. Un borrador no existe para el cliente. */
export function visibleInvoice(inv: InvoiceRow | undefined, workspaceId: string): inv is InvoiceRow {
  return !!inv && inv.workspace_id === workspaceId && inv.status !== 'draft';
}

function invoiceDueAt(inv: InvoiceRow, termsDays: number): number | null {
  if (inv.due_at != null) return inv.due_at;
  if (inv.status !== 'issued') return null;
  return (inv.issued_at ?? inv.created_at) + termsDays * DAY_MS;
}

function invoiceConcept(inv: InvoiceRow): string {
  const lineas = safeParse<InvoiceLine[]>(inv.lines, []).filter((l) => l && l.kind !== 'discount' && typeof l.label === 'string');
  if (lineas.length === 0) return inv.plan_name ?? 'Factura';
  const primera = lineas[0].label.trim();
  const texto = lineas.length > 1 ? `${primera} y ${lineas.length - 1} más` : primera;
  return texto.length > 160 ? `${texto.slice(0, 159)}…` : texto;
}

function portalInvoice(inv: InvoiceRow, termsDays: number, ahora: number, pendiente = pendienteDeFactura(inv)) {
  const dueAt = invoiceDueAt(inv, termsDays);
  const prevision = pendiente > 0 ? cobroPrevisto(inv, ahora) : null;
  const cargo = prevision?.estado === 'previsto' ? prevision : null;
  // Ya pedido al banco: una domiciliación tarda varios días en confirmarse, y mientras tanto no se debe nada más.
  const cobro = pendiente > 0 && !cargo ? cobroDeFactura(inv.id) : null;
  const enCurso = cobro?.estado === 'en_curso' && cobro.tarjeta_id ? getTarjeta(cobro.tarjeta_id) : null;
  const conQue = cargo?.tarjeta ?? enCurso;
  const cardPayment = pendiente > 0 && !inv.stripe_pending_session && stripeDisponible(inv.workspace_id);
  return {
    id: inv.id,
    number: inv.number ?? '',
    type: inv.invoice_type,
    status: inv.status as 'issued' | 'paid' | 'void',
    issuedAt: inv.issued_at ?? inv.created_at,
    dueAt,
    paidAt: inv.paid_at,
    overdue: pendiente > 0 && !conQue && dueAt != null && dueAt < ahora,
    totalCents: inv.total_cents,
    // Lo que falta por pagar, con sus rectificativas descontadas (0: nada que pedir).
    pendingCents: pendiente,
    currency: inv.currency,
    concept: invoiceConcept(inv),
    stripeUrl: pendiente > 0 && stripeAdmiteCuenta(inv.workspace_id) ? enlaceSinGuardar(inv) : null,
    // Se puede pedir el enlace de pago con tarjeta (`…/invoices/:id/stripe-link`).
    // Nunca con un cobro de Stripe en curso sin conciliar: sería un segundo cobro.
    cardPayment,
    // Se cobrará con la tarjeta o la cuenta guardada en esa fecha (`processing`: ya pedido, sin confirmar): el cliente no tiene que pagarla.
    autoCharge: conQue ? { at: cargo ? Math.max(cargo.at, ahora) : cobro!.created_at, kind: conQue.tipo, brand: marcaLegible(conQue), last4: conQue.ultimos4 ?? '', processing: !cargo } : null,
    // Casilla para guardar la tarjeta al pagar esta factura; null si no procede.
    autopay: casilla(cardPayment ? permisoDeFactura(inv) : null),
    transferNotifiedAt: inv.transfer_notified_at ?? null,
  };
}

/** Lo que puede autorizar la cuenta: una casilla por forma de pago con cuota mensual; si no, la de sus renovaciones anuales. */
function permisosDeCuenta(ws: WorkspaceRow, ahora = Date.now()): Permiso[] {
  const cuota = permisosCuota(ws.id, cuotaMensual(ws), 'EUR');
  if (cuota.length > 0) return cuota;
  const anual = permisoTarjeta(ws.id, baseAnualCobrable(ws, ahora), 'EUR', tieneCuotaMensual(ws));
  return anual ? [anual] : [];
}

/** La tarjeta o la cuenta bancaria guardada, para el Área de clientes. */
function portalAutopay(ws: WorkspaceRow, ahora: number) {
  const t = tarjetaActiva(ws.id);
  // Con la cuenta suspendida no se carga nada: no se enseña un próximo cobro.
  const avisos = t && ws.status === 'active' && !suspendidaPorImpago(ws.id) ? avisosEnviados(ws.id).filter((a) => a.tarjeta_id === t.id && (a.cobrar_at ?? 0) > ahora && !a.lineas.some((l) => dadaDeBaja(l.subId, l.venceMs))) : [];
  const permisos = permisosDeCuenta(ws, ahora);
  const proximo = avisos.sort((a, b) => a.cobrar_at! - b.cobrar_at!)[0];
  return {
    available: guardarDisponible(ws.id),
    card: t ? { kind: t.tipo, monthly: !!t.cuota, brand: marcaLegible(t), last4: t.ultimos4 ?? '', expMonth: t.caduca_mes ?? 0, expYear: t.caduca_anio ?? 0, since: t.activa_at ?? t.permiso_at } : null,
    // `consent`, la primera: la usa la web anterior a que se pudiera elegir.
    consent: casilla(permisos[0] ?? null),
    consents: permisos.map(casilla),
    // Ha dado el permiso y Stripe aún no ha dicho qué tarjeta es: ya se puede quitar.
    pending: tarjetaPorLeer(ws.id),
    removeText: t?.cuota ? TEXTO_QUITAR_CUOTA[t.tipo] : TEXTO_QUITAR,
    next: proximo ? { at: proximo.cobrar_at!, amountCents: proximo.lineas.reduce((s, l) => s + l.totalCents, 0) } : null,
  };
}

/** La factura como la ve el cliente, con el plazo de pago del perfil vivo (exportación de datos). */
export function portalInvoiceView(inv: InvoiceRow, ahora = Date.now()) {
  const days = getBillingProfile().paymentTermsDays;
  const { stripeUrl: _url, cardPayment: _pago, autopay: _casilla, ...vista } = portalInvoice(inv, Number.isFinite(days) ? days : 30, ahora);
  return vista;
}

// ---------- servicios (sin Docker: estado guardado) ----------

function portalServices(workspaceId: string) {
  return serviciosDeProyectos(listWorkspaceProjects(workspaceId));
}

/**
 * Los servicios de unos proyectos con lo único que se enseña fuera del panel:
 * nombre, clase, estado guardado y dominios. Nunca su configuración (variables,
 * cadenas de conexión, rutas). La usa también el panel de Nubimio
 * (`routes/gestion.ts`), para que el estado se decida en un solo sitio.
 */
export function serviciosDeProyectos(projects: ProjectRow[]) {
  const byProject = listServicesForProjects(projects.map((p) => p.id));
  const all = [...byProject.values()].flat();
  const latest = latestDeploymentsByService(all.map((s) => s.id));
  return projects.map((p) => ({
    id: p.id,
    name: p.name,
    services: (byProject.get(p.id) ?? []).map((s) => {
      const d = latest.get(s.id);
      let status: 'running' | 'stopped' | 'failed' | 'deploying' | 'unknown' = 'unknown';
      if (s.stopped_at) status = 'stopped';
      else if (d?.status === 'success') status = 'running';
      else if (d?.status === 'failed') status = 'failed';
      else if (d && ['queued', 'building', 'deploying'].includes(d.status)) status = 'deploying';
      return { id: s.id, name: s.name, kind: claseDeServicio(s), status, domains: [...((s.config as { domains?: string[] }).domains ?? [])] };
    }),
  }));
}

// ---------- correo (Mailway, con plazo y caché) ----------

const clientCache = new Map<string, { at: number; clientId: string | null }>();

function cachePut<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Para las pruebas: olvida lo cacheado de Mailway. */
export function resetPortalMailCache(): void {
  clientCache.clear();
  olvidarCorreoCuenta();
}

/**
 * Cliente de Mailway de la cuenta: el que lleva su referencia en Mailway (la
 * fuente de verdad) y, si no hay, el del vínculo local de sus proyectos solo
 * si Mailway confirma que es de esta cuenta (`clienteLocalComprobado`): un
 * proyecto movido de cuenta conserva el vínculo de la anterior. Si Mailway no
 * responde, no hay cliente (ni enlace ni acceso directo al correo).
 */
export async function mailClientFor(workspaceId: string): Promise<string | null> {
  if (!mailwayConfigured()) return null;
  const hit = clientCache.get(workspaceId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.clientId;
  let clientId: string | null;
  try {
    const client = await getClientByRefWithin(workspaceExternalRef(workspaceId), PORTAL_MAILWAY_TIMEOUT_MS);
    clientId = client?.id ?? (await clienteLocalComprobado(workspaceId));
  } catch {
    try {
      clientId = await clienteLocalComprobado(workspaceId);
    } catch {
      clientId = null;
    }
  }
  cachePut(clientCache, workspaceId, { at: Date.now(), clientId });
  return clientId;
}

// ---------- esquemas ----------

// Los límites de `meta` (claves, longitudes, listas) los aplica `createRequest`,
// que responde `400 validation` con el campo concreto.
const metaSchema = z.record(z.string(), z.unknown());

const requestSchema = z.object({
  externalId: z.string().trim().min(8, 'El identificador debe tener entre 8 y 80 caracteres.').max(80, 'El identificador debe tener entre 8 y 80 caracteres.'),
  kind: z.enum(['quote', 'change', 'support', 'other']),
  name: z.string().trim().min(1, 'Indica tu nombre.').max(120),
  company: z.string().trim().max(160).optional(),
  email: z.string().trim().email('El correo electrónico no es válido.').max(200),
  phone: z.string().trim().max(40).optional(),
  subject: z.string().trim().max(200).optional(),
  message: z.string().trim().min(1, 'Escribe el mensaje.').max(5000),
  meta: metaSchema.optional(),
  /** «Gestión de tienda»: los cambios de más y su precio, tal como los ha aceptado. */
  store: z.object({ extra: z.number().int().min(0).max(5000), extraCents: z.number().int().min(0) }).strict().optional(),
  workspaceId: z.string().max(80).optional(),
  userId: z.string().max(80).optional(),
});

const imagenSchema = z
  .object({ permiso: z.string().min(1).max(200), datos: z.string().min(1).max(MAX_PETICION_IMAGEN).regex(/^[A-Za-z0-9+/]+={0,2}$/) })
  .strict();

/** Pocas imágenes en memoria a la vez: el sitio se libera al terminar la respuesta o si se corta la conexión. */
async function turnoDeImagen(_req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> {
  const liberar = pedirTurno();
  if (!liberar) {
    reply.header('Retry-After', '5');
    return portalError(reply, 503, 'imagenes_ocupado', 'Se están recibiendo otras imágenes. Vuelve a intentarlo en unos segundos.');
  }
  reply.raw.once('finish', liberar);
  reply.raw.once('close', liberar);
}

const profileSchema = z
  .object({
    billingEmail: z.union([z.literal(''), z.string().trim().email('El correo electrónico no es válido.').max(200)]).optional(),
    taxId: z.string().trim().max(40).optional(),
    address: z.string().trim().max(300).optional(),
    country: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/, 'El país debe ser un código de dos letras.')
      .transform((c) => c.toUpperCase())
      .optional(),
    contactName: z.string().trim().max(120).optional(),
    contactPhone: z.string().trim().max(40).optional(),
  })
  .strict();

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
/** El texto que ha visto el cliente (`legaltexto.ts`). Lo exige `comprobarHuellasVistas` si la web lo publica. */
const huellasVistasSchema = z.record(z.enum(ID_DOCUMENTOS), z.object({ texto: sha256Schema, partes: sha256Schema })).optional();

const acceptSchema = z.object({
  version: z.number().int().min(1),
  name: z.string().trim().min(2, 'Indica el nombre de quien acepta.').max(120),
  taxId: z.string().trim().min(1, 'Indica el NIF/CIF.').max(40),
  companyName: z.string().trim().max(160).optional(),
  address: z.string().trim().min(1, 'Indica el domicilio fiscal.').max(300),
  country: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{2}$/, 'El país debe ser un código de dos letras.')
    .transform((c) => c.toUpperCase())
    .optional(),
  acceptTerms: z.literal(true, { errorMap: () => ({ message: 'Es necesario aceptar las condiciones.' }) }),
  // Contrato de encargo y condiciones de dominios, con las versiones que se han visto (`legal.ts`).
  acceptLegal: z.literal(true, { errorMap: () => ({ message: 'Es necesario aceptar el contrato de encargo del tratamiento y las condiciones de dominios.' }) }),
  legalVersions: z.record(z.enum(ID_DOCUMENTOS), z.string().max(40)),
  legalHashes: huellasVistasSchema,
  // El texto de la casilla. Sin él, el contrato no se genera con la aceptación (`firmaautomatica.ts`).
  legalText: z.string().trim().max(1000).optional(),
  // Versión de la nota sobre recomendaciones que muestra la página (`ofertas.ts`).
  offersNotice: z.string().trim().regex(/^[\w.-]{1,40}$/).optional(),
});

const legalAcceptSchema = z.object({
  name: z.string().trim().min(2, 'Indica el nombre de quien acepta.').max(120),
  accept: z.literal(true, { errorMap: () => ({ message: 'Es necesario aceptar el contrato de encargo del tratamiento y las condiciones de dominios.' }) }),
  // Solo los documentos que acepta: los que faltan en la cuenta.
  versions: z.record(z.enum(ID_DOCUMENTOS), z.string().max(40)).refine((v) => Object.keys(v).length > 0, 'Indica qué documentos se aceptan.'),
  hashes: huellasVistasSchema,
});

const rejectSchema = z.object({ reason: z.string().trim().max(2000).optional(), version: z.number().int().positive().optional() });
const commentSchema = z.object({
  message: z.string().trim().min(10, 'El mensaje debe tener al menos 10 caracteres.').max(2000, 'El mensaje no puede superar los 2000 caracteres.'),
});
const accessRequestSchema = z.object({
  email: z.string().trim().email('El correo electrónico no es válido.').max(200),
  // Un destino que no es un nombre de sección se ignora: nunca impide entrar.
  next: z.string().regex(PORTAL_NEXT).optional().catch(undefined),
});
const dnssecSchema = z.object({ activado: z.boolean() }).strict();
/** Recomendaciones de otros servicios por correo (LSSI, art. 21): el cliente las activa o las desactiva. */
const ofertasSchema = z.object({ receive: z.boolean() }).strict();
const accessVerifySchema = z.object({ token: z.string().min(1).max(200) });
const ssoSchema = z.object({ target: z.enum(['skyway', 'mailway']) });
const stripeLinkSchema = z.object({
  vuelta: z.string().trim().max(2000).optional(),
  /** Versión de la casilla que ha marcado el cliente para guardar su tarjeta. Sin ella, no se guarda. */
  guardarTarjeta: z.string().trim().max(40).optional(),
});

// ---------- pago con tarjeta (Stripe) ----------

// `urlsDeVuelta` vive en `billing.ts`: la usa también la ruta de administración
// para que su enlace devuelva al cliente al Área de clientes y no al panel.
export { urlsDeVuelta };

/**
 * Tope por recurso (presupuesto o factura): cada petición puede consultar o
 * crear una sesión en Stripe. Una persona no necesita más de unas pocas.
 */
function limiteEnlacePago() {
  return rateLimit({
    max: 10,
    windowMs: 60_000,
    key: (req) => `stripe:${req.portalKey?.id ?? ''}:${JSON.stringify(req.params ?? {})}`,
    code: 'rate_limited',
    message: 'Demasiadas solicitudes de pago en poco tiempo. Espera un minuto antes de volver a intentarlo.',
  });
}

const NO_DISPONIBLE = 'El pago con tarjeta no está disponible. Puedes pagar por transferencia.';

/** Traduce el resultado de `enlaceStripeFactura` a la respuesta del portal (`{ url }` o `{ error, code }`). */
function responderEnlace(req: FastifyRequest, reply: FastifyReply, r: ResultadoEnlaceStripe): FastifyReply | { url: string } {
  if (r.ok) return { url: r.url };
  switch (r.motivo) {
    case 'pagada':
    case 'anulada':
    case 'cambio_estado':
      return portalError(reply, 409, 'invoice_not_open', 'La factura ya está cobrada o anulada.');
    case 'sin_importe':
      return portalError(reply, 409, 'nothing_to_pay', 'No hay ningún importe pendiente de pago.');
    case 'sin_stripe':
    case 'modo_prueba':
      return portalError(reply, 409, 'stripe_unavailable', NO_DISPONIBLE);
    case 'en_curso':
      return portalError(reply, 409, 'payment_link_in_progress', 'Se está preparando el pago. Vuelve a intentarlo en unos segundos.');
    case 'borrador':
      // La factura del anticipo sigue en borrador: la emite la administración, nunca el cliente.
      return portalError(reply, 409, 'card_payment_not_ready', 'El pago con tarjeta estará disponible cuando se emita la factura. Mientras tanto, puedes pagar por transferencia.');
    case 'cobro_en_curso':
      req.log.warn({ motivo: r.error }, 'Área de clientes: hay un cobro de Stripe en curso o sin conciliar');
      return portalError(reply, 409, 'payment_processing', 'Ya hay un pago de esta factura en curso. Cuando se confirme, la factura constará como pagada.');
    case 'emision':
      // El motivo (un dato fiscal que falta) es para la administración.
      req.log.warn({ motivo: r.error }, 'Área de clientes: no se ha podido emitir la factura para cobrarla con tarjeta');
      return portalError(reply, 409, 'invoice_incomplete', 'No es posible pagar esta factura con tarjeta en este momento. Ponte en contacto con soporte.');
    case 'stripe':
      req.log.warn({ motivo: r.error }, 'Área de clientes: Stripe no ha creado la sesión de pago');
      return portalError(reply, 502, 'payment_unavailable', 'No se ha podido conectar con la pasarela de pago. Vuelve a intentarlo más tarde.');
  }
}

/** Lo común a las dos rutas: Stripe configurado, cuerpo válido y vuelta permitida. */
function prepararEnlace(
  req: FastifyRequest,
  reply: FastifyReply,
  porDefecto: string | null,
): { successUrl: string; cancelUrl: string; version: string | undefined } | null {
  if (!stripeDisponible()) {
    portalError(reply, 409, 'stripe_unavailable', NO_DISPONIBLE);
    return null;
  }
  const body = parseBody(stripeLinkSchema, req.body, reply);
  if (!body) return null;
  const urls = urlsDeVuelta(body.vuelta, porDefecto);
  if (!urls) {
    portalError(reply, 400, 'return_url_invalid', 'La dirección de vuelta no está permitida.');
    return null;
  }
  return { ...urls, version: body.guardarTarjeta || undefined };
}

/**
 * El permiso que da el cliente al marcar la casilla: null si no la ha marcado, y
 * `false` (ya respondido) si lo que marcó no es lo que se ofrece ahora.
 */
function permisoMarcado(
  req: FastifyRequest,
  reply: FastifyReply,
  via: QuienPermite['via'],
  version: string | undefined,
  permiso: Permiso | null,
): { permiso: Permiso; quien: QuienPermite } | null | false {
  if (!version) return null;
  if (!permiso || permiso.version !== version) {
    portalError(reply, 409, 'card_consent_changed', 'El texto de la autorización ha cambiado. Recarga la página y revísalo antes de continuar.');
    return false;
  }
  const { ip, ua } = portalClient(req);
  return { permiso, quien: { via, ip, ua, userId: req.portalUser?.id ?? null } };
}

/**
 * El cliente nunca emite un borrador (emitir es decisión del operador). La
 * sesión admite tarjeta y, si está activa en Ajustes, la transferencia de
 * Stripe; nunca el adeudo SEPA. La transferencia es diferida, pero queda en
 * curso (`cobro_en_curso`) hasta que Stripe confirma el cobro por el webhook.
 */
const OPCIONES_PORTAL = { emitirBorrador: false, soloTarjeta: true } as const;

/** Auditoría del enlace pedido por el cliente (la factura en su Actividad). */
function auditarEnlace(req: FastifyRequest, invoiceId: string) {
  return (accion: 'caducado' | 'creado', detail: string) =>
    portalAudit(req, accion === 'caducado' ? 'portal_invoice_stripe_link_expired' : 'portal_invoice_stripe_link', { type: 'invoice', id: invoiceId, detail });
}

// ---------- presupuestos ----------

type QuoteRowT = NonNullable<ReturnType<typeof getQuoteByPublicToken>>;

/** Presupuesto del enlace público, o null si no existe o el cliente no debe verlo. */
function quoteByToken(token: string): QuoteRowT | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const q = getQuoteByPublicToken(token);
  if (!q || q.status === 'draft' || q.status === 'cancelled') return null;
  return q;
}

function quoteNotFound(reply: FastifyReply): FastifyReply {
  return portalError(reply, 404, 'quote_not_found', 'El presupuesto no existe o ya no está disponible.');
}

function actorFor(req: FastifyRequest, via: 'client_link' | 'client_portal'): QuoteActor {
  const { ip, ua } = portalClient(req);
  return { via, ip, ua, userId: req.portalUser?.id ?? null };
}

/**
 * Acciones comunes de un presupuesto (por enlace o desde la cuenta). `load`
 * devuelve el presupuesto o null (404), y `via` dice de dónde vino.
 */
function quoteActionRoutes(
  app: FastifyInstance,
  base: string,
  via: 'client_link' | 'client_portal',
  load: (req: FastifyRequest) => QuoteRowT | null,
): void {
  app.get(base, async (req, reply) => {
    const q = load(req);
    if (!q) return quoteNotFound(reply);
    markQuoteViewed(q);
    return { quote: portalQuoteView(q) };
  });

  app.get(`${base}/pdf`, async (req, reply) => {
    const q = load(req);
    if (!q) return quoteNotFound(reply);
    const view = portalQuoteView(q);
    return sendPdf(reply, `presupuesto-${view.number}.pdf`, await quotePdf(q));
  });

  app.post(`${base}/accept`, async (req, reply) => {
    const q = load(req);
    if (!q) return quoteNotFound(reply);
    const body = parseBody(acceptSchema, req.body, reply);
    if (!body) return reply;
    try {
      await confirmarLegalConLaWeb();
      comprobarHuellasVistas(body.legalHashes, documentosDelPresupuesto(sentContent(q).lines));
    } catch (err) {
      if (err instanceof LegalError) return portalError(reply, err.status, err.code, err.message);
      throw err;
    }
    // Se ha esperado a la web: el presupuesto puede haber cambiado, y `acceptQuote` lo relee.
    const result = acceptQuote(q, body, actorFor(req, via));
    // Su contrato en PDF, sin esperarlo: si algo falla, lo repite la tarea periódica.
    void contratosAutomaticosTick();
    const view = portalQuoteView(result.quote);
    portalAudit(req, 'portal_quote_accepted', { type: 'quote', id: view.id, detail: `${view.number} v${body.version} · ${body.name}` });
    return { quote: view, account: result.account };
  });

  app.post(`${base}/reject`, async (req, reply) => {
    const q = load(req);
    if (!q) return quoteNotFound(reply);
    const body = parseBody(rejectSchema, req.body, reply);
    if (!body) return reply;
    const view = portalQuoteView(rejectQuote(q, body.reason || undefined, actorFor(req, via), body.version));
    portalAudit(req, 'portal_quote_rejected', { type: 'quote', id: view.id, detail: view.number });
    return { quote: view };
  });

  app.post(`${base}/comment`, async (req, reply) => {
    const q = load(req);
    if (!q) return quoteNotFound(reply);
    const body = parseBody(commentSchema, req.body, reply);
    if (!body) return reply;
    const view = portalQuoteView(commentQuote(q, body.message, actorFor(req, via)));
    portalAudit(req, 'portal_quote_comment', { type: 'quote', id: view.id, detail: view.number });
    return { quote: view };
  });

  app.post(`${base}/transfer-notice`, async (req, reply) => {
    const q = load(req);
    if (!q) return quoteNotFound(reply);
    const r = notifyQuoteTransfer(q, actorFor(req, via));
    portalAudit(req, 'portal_quote_transfer_notice', { type: 'quote', id: portalQuoteView(q).id });
    return { ok: true, transferNotifiedAt: r.transferNotifiedAt };
  });

  // Pago con tarjeta de lo que se paga al aceptar: la factura del anticipo, solo
  // ya emitida. Un borrador no se emite desde aquí (`card_payment_not_ready`):
  // con «Al aceptar: emitir» la factura ya nace emitida.
  app.post(`${base}/stripe-link`, { preHandler: limiteEnlacePago() }, async (req, reply) => {
    const q = load(req);
    if (!q) return quoteNotFound(reply);
    const urls = prepararEnlace(req, reply, quotePublicUrl(q));
    if (!urls) return reply;
    if (q.status !== 'accepted' || q.paid_at) {
      return portalError(reply, 409, 'nothing_to_pay', 'Este presupuesto no tiene ningún pago pendiente.');
    }
    const inv = q.deposit_invoice_id ? getInvoice(q.deposit_invoice_id) : undefined;
    if (!inv) return portalError(reply, 409, 'nothing_to_pay', 'Este presupuesto no tiene ningún pago pendiente.');
    const { version, ...vuelta } = urls;
    const guardar = permisoMarcado(req, reply, via, version, version ? permisoDeFactura(inv) : null);
    if (guardar === false) return reply;
    const r = await enlaceStripeFactura(inv, { ...vuelta, ...OPCIONES_PORTAL, guardar, alRegistrar: auditarEnlace(req, inv.id) });
    return responderEnlace(req, reply, r);
  });
}

// ---------- rutas ----------

export async function portalRoutes(app: FastifyInstance): Promise<void> {
  // Encapsulado: el gancho y el manejador de errores solo valen para /api/portal/*.
  app.addHook('onRequest', portalAuth);

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof QuoteError) return sendQuoteError(reply, err);
    if (err instanceof ZodError) {
      return portalError(reply, 400, 'validation', 'Revisa los datos del formulario.', { errors: validationErrors(err) });
    }
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
    if (status < 500) {
      // JSON mal formado, cuerpo demasiado grande, tipo de contenido no admitido…
      return portalError(reply, status, status === 413 ? 'payload_too_large' : 'validation', 'La petición no es válida.');
    }
    req.log.error(err);
    return portalError(reply, 500, 'internal', 'Se ha producido un error interno. Vuelve a intentarlo más tarde.');
  });

  // 3.1 Estado
  app.get('/api/portal/ping', async () => {
    const settings = getPortalSettings();
    const metodos = metodosDeCobro();
    return {
      ok: true,
      brand: brandName(),
      features: {
        login: portalLoginAvailable(),
        // «No puedo entrar en mi correo»: solo con los códigos de seguridad activados.
        recuperarSinCorreo: recuperacionDisponible(),
        sso: settings.ssoEnabled,
        mail: mailwayConfigured(),
        ai: anyProviderConfigured(),
        selfService: settings.selfService,
        // Programa de recomendaciones: null si no se ha activado nunca, y la web no enseña nada.
        recomendaciones: vistaPublica(),
        // Cómo se puede pagar (la web lo dice junto al botón). `bankTransfer`
        // era la transferencia por Stripe (IBAN extranjero): ya no se ofrece y
        // queda siempre en false por compatibilidad. `transfer`: la
        // transferencia a nuestra cuenta, y si su cobro se registra solo.
        payments: {
          card: stripeDisponible(),
          bankTransfer: transferenciaStripeDisponible(),
          transfer: { available: metodos.transferencia.disponible, automatic: metodos.transferencia.conciliacionAutomatica },
        },
      },
    };
  });

  // 3.1.1 Tarifa: el catálogo es el único sitio donde se cambia un precio, y la web lo lee de aquí.
  // Solo lo que se puede contratar a precio fijo, sin nada interno: ni descripciones ni lo que activa.
  app.get('/api/portal/tarifa', async () => ({
    items: listProducts(false)
      .filter(quotableProduct)
      .map((p) => ({
        // El identificador no cambia aunque se cambie el nombre del producto.
        slug: p.slug,
        name: p.name,
        priceCents: p.price_cents,
        currency: p.currency.toUpperCase(),
        interval: productInterval(p),
      })),
  }));

  // 3.1 bis Quién es Nubimio en los textos legales de la web (LSSI, art. 10). Lista
  // cerrada: datos que la ley obliga a publicar y nada más del perfil de
  // facturación (ni el IBAN, ni su titular, ni el correo de las facturas).
  app.get('/api/portal/emisor', async () => {
    const { companyName, taxId, address } = getBillingProfile();
    return { titular: companyName.trim(), nif: taxId.trim(), domicilio: address.trim() };
  });

  // 3.2 Solicitudes (formulario de la web y Área de clientes)
  app.post('/api/portal/requests', async (req, reply) => {
    const body = parseBody(requestSchema, req.body, reply);
    if (!body) return reply;
    let userEmail: string | null = null;
    let workspaceId: string | null = null;
    if (body.workspaceId || body.userId) {
      // Desde el Área de clientes: la pertenencia se comprueba igual que en /accounts/:ws.
      const owner = portalOwner(body.userId ?? '', body.workspaceId ?? '');
      if (!owner || !portalEpochVigente(req, owner.user)) return portalError(reply, 403, 'forbidden', 'No tienes acceso a esta cuenta.');
      userEmail = owner.user.email;
      workspaceId = owner.workspace.id;
    }
    const gestion = leerGestion(body.meta, body.externalId, body.kind);
    const cambioWeb = leerCambioWeb(body.meta,body.externalId,body.kind);
    if ((gestion || cambioWeb) && !workspaceId) return portalError(reply, 403, 'forbidden', 'No tienes acceso a esta cuenta.');
    // El canal solo lo dice el asistente del Área, con su cuenta. Cualquier otro valor no viene de la web.
    if (body.meta && 'canal' in body.meta && !(workspaceId && body.meta.canal === CANAL_NUBI)) delete body.meta.canal;
    // Productos, precios u ofertas de su tienda: incluidos solo con la cuota en vigor. La web lo solicita y se comprueba aquí.
    const deTienda = !!body.meta && 'tienda' in body.meta && !!workspaceId && body.kind === 'change';
    if (body.meta) delete body.meta.tienda;
    const correoComprobado = gestion?.tipo === 'correo' && workspaceId ? !!(await mailClientFor(workspaceId)) : undefined;
    // Desde aquí hasta crearla no se espera a nada: dos envíos a la vez no se reparten los mismos cambios incluidos.
    const tienda = deTienda ? tiendaDeCuenta(workspaceId!, accountCurrency(getWorkspace(workspaceId!)!)) : null;
    const repetida = !!tienda && !!negocioGet('SELECT 1 FROM requests WHERE external_id = ?', body.externalId);
    const cambios = tienda?.managed && !repetida ? cambiosDeMensaje(tienda.changes, body.message, body.store) : null;
    if (cambios && 'error' in cambios) {
      return portalError(
        reply,
        409,
        cambios.error === 'sin_precio' ? 'store_no_price' : 'store_extra',
        cambios.error === 'sin_precio' ? 'Esta solicitud supera los cambios incluidos este mes.' : 'Los cambios que superan los incluidos no coinciden con los aceptados.',
        { extra: cambios.extra, changes: tienda!.changes },
      );
    }
    if (tienda?.managed) body.meta!.tienda = META_TIENDA;
    const r = createRequest({
      externalId: body.externalId,
      kind: body.kind,
      source: workspaceId ? 'portal' : 'web_form',
      name: body.name,
      company: body.company,
      email: body.email,
      phone: body.phone,
      subject: body.subject,
      message: body.message,
      meta: body.meta as Record<string, string | string[]> | undefined,
      workspaceId,
      userEmail,
      tienda: cambios,
      ...(gestion || cambioWeb ? { gestionOwnerId: body.userId, gestionCorreoComprobado: correoComprobado } : {}),
    });
    if (r.created) {
      const owner = workspaceId ? portalOwner(body.userId ?? '', workspaceId) : null;
      portalAudit(req, 'portal_request_created', { type: 'request', id: r.id, detail: body.kind }, owner?.user ?? null);
    }
    // Una solicitud de web y el cambio de un cliente admiten imágenes durante una hora: la web las reenvía con este permiso.
    const conImagenes = workspaceId ? body.kind === 'change' : body.kind === 'quote' && !!body.meta?.vistaPrevia;
    return { id: r.id, created: r.created, numero: r.numero, ...(conImagenes ? { imagenes: { permiso: permisoImagenes(r.id), maximo: topesDe(r.id).imagenes } } : {}) };
  });

  // Logotipo y fotografías de esa solicitud, una por petición. El sitio se reserva antes de leer el cuerpo.
  app.post('/api/portal/requests/imagenes', { bodyLimit: MAX_PETICION_IMAGEN, onRequest: turnoDeImagen }, async (req, reply) => {
    const body = parseBody(imagenSchema, req.body, reply);
    if (!body) return reply;
    try {
      const r = await subirImagen(body.permiso, Buffer.from(body.datos, 'base64'));
      portalAudit(req, 'portal_request_image', { type: 'request', id: r.solicitudId });
      return reply.code(201).send({ total: r.total });
    } catch (err) {
      if (err instanceof ImagenError) return portalError(reply, err.status, err.code, err.message);
      throw err;
    }
  });

  // 3.3 Acceso por enlace de correo
  app.post('/api/portal/access/request', async (req, reply) => {
    const body = parseBody(accessRequestSchema, req.body, reply);
    if (!body) return reply;
    const r = requestPortalAccess(body.email, req.portalKey!.id, body.next);
    if (!r.ok) return portalError(reply, r.status, r.code, r.error);
    // Misma respuesta exista o no el correo (sin enumeración).
    return reply.code(202).send({ ok: true });
  });

  app.post('/api/portal/access/verify', async (req, reply) => {
    const parsed = accessVerifySchema.safeParse(req.body ?? {});
    const found = parsed.success ? verifyPortalAccess(parsed.data.token) : null;
    if (!found) {
      portalAudit(req, 'portal_access_failed');
      return portalError(reply, 401, 'invalid_token', 'El enlace de acceso no es válido o ha caducado. Solicita uno nuevo.');
    }
    portalAudit(req, 'portal_access', { type: 'user', id: found.user.id }, found.user);
    return {
      user: { id: found.user.id, email: found.user.email, role: found.user.role },
      workspace: { id: found.workspace.id, name: found.workspace.name },
      // La web lo guarda en su sesión y lo devuelve en `X-Portal-Epoch`.
      epoch: found.user.session_epoch,
      // Acaba de demostrar que el buzón es suyo: no se le pide enseguida un código al mismo buzón.
      ...(exigeCodigo()
        ? { seguridad: { ...crearPase(found.user, found.workspace, 'acceso'), pedirMovil: smsDisponible() && !movilVerificado(found.workspace.id) && found.workspace.status !== 'suspended' && !finParaCliente(found.workspace.id)?.ended } }
        : {}),
    };
  });

  // 3.3 «No puedo entrar en mi correo» (`recuperacionacceso.ts`). La web pone el tope por IP.
  const pasoRecuperar = <T>(ruta: string, esquema: z.ZodType<T, z.ZodTypeDef, unknown>, hacer: (b: T, req: FastifyRequest) => object | Promise<object>): void => {
    app.post(`/api/portal/access/recuperar${ruta}`, async (req, reply) => {
      const body = parseBody(esquema, req.body, reply);
      if (!body) return reply;
      try {
        return await hacer(body, req);
      } catch (err) {
        if (err instanceof SmsError) return portalError(reply, err.status, err.code, err.message);
        throw err;
      }
    });
  };
  const solicitud = z.string().min(1).max(100);
  const codigoDe6 = z.string().trim().regex(/^\d{6}$/, 'Escribe las 6 cifras del código.');
  const correoDe = z.string().trim().email('El correo electrónico no es válido.').max(200);
  pasoRecuperar('', z.object({ email: correoDe, cifras: z.string().trim().regex(/^\d{4}$/, 'Escribe las 4 últimas cifras de tu móvil.') }), (b) => empezarRecuperacion(b.email, b.cifras));
  pasoRecuperar('/confirmar', z.object({ solicitud, codigo: codigoDe6, nif: z.string().trim().min(1, 'Escribe tu NIF/CIF.').max(40) }), (b) => {
    confirmarIdentidad(b.solicitud, b.codigo, b.nif);
    return { ok: true };
  });
  pasoRecuperar('/correo', z.object({ solicitud, email: correoDe }), (b) => enviarAlCorreoNuevo(b.solicitud, b.email));
  pasoRecuperar('/terminar', z.object({ solicitud, codigo: codigoDe6 }), (b, req) => {
    const r = terminarSolicitud(b.solicitud, b.codigo);
    portalAudit(req, 'recuperacion_solicitada', { type: 'workspace', id: r.workspaceId });
    return { correo: r.correo, horas: HORAS_ESPERA };
  });
  pasoRecuperar('/cancelar', z.object({ token: solicitud }), (b, req) => {
    const ws = cancelarRecuperacion(b.token);
    if (ws) portalAudit(req, 'recuperacion_cancelada', { type: 'workspace', id: ws });
    return { cancelada: !!ws };
  });

  // 3.6 Alta automática de la web: la página del dominio (`/dominio/<token>` en la web)
  await altaPortalRoutes(app);

  // 3.5 Presupuesto por enlace público
  quoteActionRoutes(app, '/api/portal/quotes/by-token/:token', 'client_link', (req) =>
    quoteByToken((req.params as { token: string }).token),
  );

  // Documento por el enlace del aviso de firma (`/firmar` en la web)
  await portalEnlaceFirmaRoutes(app);

  // 3.4 La cuenta del cliente: siempre con X-Portal-User propietario de :ws.
  await app.register(async (cuenta) => {
    cuenta.addHook('preHandler', requirePortalOwner);

    cuenta.get('/api/portal/accounts/:ws/overview', async (req) => {
      const ws = req.portalWorkspace!;
      const user = req.portalUser!;
      const settings = getPortalSettings();
      const profile = getBillingProfile();
      const termsDays = Number.isFinite(profile.paymentTermsDays) ? profile.paymentTermsDays : 30;
      const ahora = Date.now();
      const invoices = listInvoices(ws.id)
        .filter((i) => visibleInvoice(i, ws.id))
        .sort((a, b) => (b.issued_at ?? b.created_at) - (a.issued_at ?? a.created_at))
        .slice(0, 100)
        .map((i) => portalInvoice(i, termsDays, ahora));
      // Lo que se cargará en la tarjeta guardada no le toca pagarlo al cliente.
      const pendientes = invoices.filter((i) => i.pendingCents > 0 && !i.autoCharge);
      const subscriptions = listSubscriptions(ws.id)
        .filter((s) => s.status !== 'cancelled')
        .map((s) => {
          const p = getProduct(s.product_id);
          return {
            id: s.id,
            name: p?.name ?? 'Cuota',
            // El servicio al que pertenece (null = el producto es el servicio) y qué se cuenta («buzón»).
            serviceGroup: p?.service_group ?? null,
            category: p?.category ?? 'custom',
            unit: p?.unit ?? '',
            qty: s.qty,
            unitCents: s.unit_cents ?? p?.price_cents ?? 0,
            interval: s.interval,
            status: s.status,
            // Cuota con la primera aplazada: cuándo se factura por primera vez (null si ya se cobra).
            firstChargeAt: s.started_at > ahora ? s.started_at : null,
          };
        });
      // Solo los avisos escritos para el cliente (`esAvisoParaCliente`): los de
      // sus proyectos son de operación y llevan detalles del servidor.
      const alerts = listWorkspaceAlerts(ws.id)
        .filter((a) => esAvisoParaCliente(a.type))
        .sort((a, b) => b.ts - a.ts)
        .slice(0, 20)
        .map((a) => ({ id: a.id, type: a.type, severity: a.severity, title: a.title, message: a.message, ts: a.ts }));
      // Mailway con plazo y caché; si falla, el resumen sigue sin el salto al correo.
      let mailClient: string | null = null;
      try {
        mailClient = await mailClientFor(ws.id);
      } catch {
        mailClient = null;
      }
      return {
        account: portalAccount(ws),
        user: { id: user.id, email: user.email },
        brand: { name: brandName(), supportEmail: supportEmail() },
        balance: {
          dueCents: pendientes.reduce((s, i) => s + i.pendingCents, 0),
          overdueCents: pendientes.filter((i) => i.overdue).reduce((s, i) => s + i.pendingCents, 0),
          currency: profile.currency || 'EUR',
        },
        payment: {
          iban: profile.iban,
          bic: profile.bic,
          bankName: profile.bankName,
          holder: (profile as { accountHolder?: string }).accountHolder || profile.companyName,
          termsDays,
        },
        // La tarjeta de las renovaciones anuales: cuál es, lo que se autoriza y el próximo cargo avisado.
        autopay: portalAutopay(ws, ahora),
        // Si recibe recomendaciones de otros servicios por correo (desactivadas mientras no las active).
        offers: { receive: estadoOfertas(ws).state === 'informado' },
        quotes: portalQuoteSummaries(ws.id).slice(0, 50),
        invoices,
        subscriptions,
        services: portalServices(ws.id),
        // Lo contratado aunque todavía no haya nada publicado: el plan con lo que
        // incluye y lo que se usa, si hay correo y lo que se está activando.
        plan: portalPlan(ws),
        mail: { enabled: !!mailClient },
        pendingJobs: countPendingProvisionJobs(ws.id),
        // La puesta en marcha de su web o de su correo: el paso actual y lo que se espera del cliente.
        altas: altasDeCuenta(ws.id),
        // Contrato de encargo y condiciones de dominios: lo aceptado y lo que falta.
        legal: estadoLegalDe(ws.id),
        ai: portalAiSummary(ws.id),
        // Webs con asistente con IA: el detalle, en `/asistentes`.
        assistants: asistentesDeCuenta(ws.id).length,
        requests: portalRequestSummaries(ws.id).slice(0, 20),
        // Lo que cuesta un cambio, para decirlo antes de que lo solicite. Null: no hay precio en el catálogo.
        changes: tarifaCambios(ws.id, ahora),
        // Su tienda y si gestionamos nosotros sus productos. Null: no tiene tienda.
        store: tiendaDeCuenta(ws.id, accountCurrency(ws), ahora),
        alerts,
        links: {
          skyway: settings.ssoEnabled && !!skywayPublicUrl(),
          mail: settings.ssoEnabled && !!mailClient,
        },
      };
    });

    // Recomendaciones: su código y si tiene un descuento. Nunca a quién ha recomendado.
    cuenta.get('/api/portal/accounts/:ws/recomendaciones', async (req) => vistaCliente(req.portalWorkspace!.id));

    // Contrato de encargo y condiciones de dominios (`legal.ts`). Una cuenta que
    // dio de alta el administrador, o una versión nueva, se acepta aquí.
    // Activarlas es un consentimiento: la cuenta guarda cuándo y la auditoría, quién y desde qué IP.
    cuenta.put('/api/portal/accounts/:ws/offers', async (req, reply) => {
      const body = parseBody(ofertasSchema, req.body, reply);
      if (!body) return reply;
      const ws = req.portalWorkspace!;
      // Repetir lo que ya está no cambia la fecha.
      if (!body.receive) anotarSinOfertas(ws.id);
      else if (estadoOfertas(ws).state !== 'informado') retirarSinOfertas(ws.id);
      portalAudit(req, 'portal_offers_changed', {
        type: 'workspace',
        id: ws.id,
        detail: body.receive ? 'Recomendaciones por correo activadas' : 'Recomendaciones por correo desactivadas',
      });
      return { offers: { receive: estadoOfertas(getWorkspace(ws.id)!).state === 'informado' } };
    });

    cuenta.get('/api/portal/accounts/:ws/legal', async (req) => ({ documentos: estadoLegalDe(req.portalWorkspace!.id) }));

    cuenta.post('/api/portal/accounts/:ws/legal/accept', async (req, reply) => {
      const body = parseBody(legalAcceptSchema, req.body, reply);
      if (!body) return reply;
      const ws = req.portalWorkspace!;
      if (finDeContrato(ws.id) !== null) return portalError(reply, 409, 'contract_ended', 'El contrato de la cuenta ha terminado. No hay ningún documento por aceptar.');
      const ids = ID_DOCUMENTOS.filter((d) => d in body.versions);
      if (ids.includes('encargo') && contratoPorFirmar(ws.id)) {
        return portalError(reply, 409, 'contract_pending_signature', 'El contrato de esta cuenta está enviado a firmar. Fírmalo en «Documentos».');
      }
      let docs;
      try {
        await confirmarLegalConLaWeb();
        comprobarHuellasVistas(body.hashes, ids);
        docs = comprobarVersionesVistas(body.versions, ids);
      } catch (err) {
        if (err instanceof LegalError) return portalError(reply, err.status, err.code, err.message);
        throw err;
      }
      const { ip, ua } = portalClient(req);
      const versiones = registrarAceptacionesLegales(ws.id, docs, { via: 'client_portal', ip, ua, nombre: body.name, userId: req.portalUser!.id, quoteId: null });
      portalAudit(req, 'portal_legal_accepted', {
        type: 'workspace',
        id: ws.id,
        detail: Object.entries(versiones)
          .map(([d, v]) => `${d} ${v}`)
          .join(' · '),
      });
      // Lo que esperaba al contrato se pone en marcha ya, sin esperar a la tarea periódica.
      void runProvisionJobs({ workspaceId: ws.id, force: true }).catch(() => undefined);
      return { documentos: estadoLegalDe(ws.id) };
    });

    await portalDocumentosRoutes(cuenta);

    cuenta.get('/api/portal/accounts/:ws/mail', async (req, reply) => {
      try {
        // Correo a nivel de cuenta (`cuentacorreo.ts`): ids, alias y si el cliente puede gestionarlo.
        return await vistaCorreoCuenta(req.portalWorkspace!.id, { canManage: getPortalSettings().selfService.mail });
      } catch (err) {
        if (err instanceof CuentaCorreoError && err.status !== 502) return portalError(reply, err.status, err.code, err.message);
        req.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Área de clientes: Mailway no responde');
        return portalError(reply, 502, 'mail_unavailable', 'No se ha podido consultar el correo en este momento. Vuelve a intentarlo más tarde.');
      }
    });

    // WhatsApp: código de cliente, número de contacto y números vinculados (quitar uno).
    cuenta.get('/api/portal/accounts/:ws/whatsapp', async (req) => {
      const ws = req.portalWorkspace!;
      const ajustes = leerAjustesWhatsapp();
      const anunciable = ajustes.activo && !!ajustes.numeroPublico;
      return {
        activo: anunciable,
        codigo: ws.client_code ?? '',
        numeroPublico: anunciable ? telefonoLegible(ajustes.numeroPublico) : null,
        enlace: anunciable ? `https://wa.me/${ajustes.numeroPublico}` : null,
        linea: lineaWhatsapp(ws.client_code),
        numeros: numerosDeCuenta(ws.id).map(vistaNumero),
      };
    });

    cuenta.delete('/api/portal/accounts/:ws/whatsapp/numeros/:id', async (req, reply) => {
      const { id } = req.params as { id: string };
      const ws = req.portalWorkspace!;
      const n = quitarNumero(ws.id, id);
      if (!n) return portalError(reply, 404, 'whatsapp_number_not_found', 'El número no está vinculado a esta cuenta.');
      portalAudit(req, 'portal_whatsapp_number_removed', { type: 'workspace', id: ws.id, detail: vistaNumero(n).numero });
      return { ok: true };
    });

    // Dominios registrados con Nubimio y su DNSSEC, que el cliente puede activar o desactivar.
    cuenta.get('/api/portal/accounts/:ws/dominios', async (req) => ({ dominios: dominiosConDns(req.portalWorkspace!.id) }));

    cuenta.put('/api/portal/accounts/:ws/dominios/:id/dnssec', async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = parseBody(dnssecSchema, req.body, reply);
      if (!body) return reply;
      const ws = req.portalWorkspace!;
      const r = elegirDnssec(ws.id, id, body.activado);
      if (!r) return portalError(reply, 404, 'domain_not_found', 'El dominio no existe en esta cuenta.');
      if (r.cambia) portalAudit(req, 'portal_dnssec_changed', { type: 'workspace', id: ws.id, detail: `${r.dominio.dominio}: ${body.activado ? 'activado' : 'desactivado'}` });
      return { dominio: r.dominio };
    });

    // Verificación del móvil de contacto con un código por SMS (verificacionmovil.ts).
    const movilDe = (ws: WorkspaceRow) => {
      const movil = estadoMovil(ws.id, (ws as ConContacto).contact_phone);
      return { movil: { ...movil, disponible: movil.disponible && ws.status !== 'suspended' && !finParaCliente(ws.id)?.ended } };
    };
    cuenta.get('/api/portal/accounts/:ws/movil', async (req) => movilDe(req.portalWorkspace!));

    cuenta.post('/api/portal/accounts/:ws/movil/codigo', async (req, reply) => {
      const ws = req.portalWorkspace!;
      // No se gasta un SMS en una cuenta suspendida o con el contrato terminado.
      if (ws.status === 'suspended' || finParaCliente(ws.id)?.ended) return portalError(reply, 503, 'sms_no_disponible', 'La verificación por SMS no está disponible.');
      try {
        await pedirCodigo(ws.id, (ws as ConContacto).contact_phone, Date.now(), req.portalUser!.id);
      } catch (err) {
        if (err instanceof SmsError) return portalError(reply, err.status, err.code, err.message);
        throw err;
      }
      portalAudit(req, 'portal_movil_codigo', { type: 'workspace', id: ws.id });
      return movilDe(ws);
    });

    cuenta.post('/api/portal/accounts/:ws/movil/comprobar', async (req, reply) => {
      const body = parseBody(z.object({ codigo: z.string().trim().regex(/^\d{4,9}$/, 'El código está formado solo por cifras.') }).strict(), req.body, reply);
      if (!body) return reply;
      const ws = req.portalWorkspace!;
      let cambia = false;
      try {
        cambia = !!movilVerificado(ws.id);
        await comprobarCodigo(ws.id, (ws as ConContacto).contact_phone, body.codigo, Date.now(), req.portalUser!.id);
      } catch (err) {
        if (err instanceof SmsError) return portalError(reply, err.status, err.code, err.message);
        throw err;
      }
      portalAudit(req, 'portal_movil_verificado', { type: 'workspace', id: ws.id });
      avisarSeguridad(
        ws,
        cambia ? 'Has cambiado tu móvil verificado' : 'Has verificado tu móvil',
        'Se ha hecho desde el Área de clientes. Lo utilizaremos para enviarte los códigos de seguridad.',
      );
      // El pase del correo ya no basta: desde ahora manda el móvil, que acaba de demostrar que tiene.
      return { ...movilDe(ws), ...(exigeCodigo() ? { seguridad: crearPase(req.portalUser!, ws, 'sms') } : {}) };
    });

    // El código que piden las acciones delicadas del Área (codigoseguridad.ts).
    cuenta.get('/api/portal/accounts/:ws/seguridad', async (req) => {
      const movil = movilParaCodigos(req.portalWorkspace!.id, req.portalUser!.id);
      return { exige: exigeCodigo(), canal: movil ? 'sms' : 'correo', destino: movil ? movilTapado(movil.numero) : correoTapado(req.portalUser!.email) };
    });

    cuenta.post('/api/portal/accounts/:ws/seguridad/codigo', async (req, reply) => {
      if (!exigeCodigo()) return portalError(reply, 409, 'codigo_no_exigido', 'No es necesario ningún código.');
      try {
        const r = await pedirCodigoSeguridad(req.portalUser!, req.portalWorkspace!, 'area');
        portalAudit(req, 'portal_seguridad_codigo', { type: 'user', id: req.portalUser!.id, detail: r.canal === 'sms' ? 'por SMS' : 'por correo' });
        return r;
      } catch (err) {
        if (err instanceof SmsError) return portalError(reply, err.status, err.code, err.message);
        throw err;
      }
    });

    cuenta.post('/api/portal/accounts/:ws/seguridad/comprobar', async (req, reply) => {
      const body = parseBody(z.object({ codigo: z.string().transform((v) => v.replace(/\s+/g, '')).pipe(z.string().regex(/^\d{6}$/, 'El código tiene 6 cifras.')) }).strict(), req.body, reply);
      if (!body) return reply;
      try {
        const canal = comprobarCodigoSeguridad(req.portalUser!, 'area', body.codigo);
        portalAudit(req, 'portal_seguridad_confirmada', { type: 'user', id: req.portalUser!.id });
        return { seguridad: crearPase(req.portalUser!, req.portalWorkspace!, canal) };
      } catch (err) {
        if (err instanceof SmsError) {
          if (err.code === 'codigo_incorrecto') portalAudit(req, 'portal_seguridad_fallida', { type: 'user', id: req.portalUser!.id });
          return portalError(reply, err.status, err.code, err.message);
        }
        throw err;
      }
    });

    cuenta.patch('/api/portal/accounts/:ws/profile', async (req, reply) => {
      const body = parseBody(profileSchema, req.body, reply);
      if (!body) return reply;
      const ws = req.portalWorkspace!;
      // El NIF se comprueba con el país que quedará guardado (el nuevo o el de siempre).
      const errorNif = errorNifCliente(body.taxId ?? ws.billing_tax_id, body.country ?? ws.billing_country);
      if (body.taxId !== undefined && errorNif) return portalError(reply, 400, 'invalid_tax_id', errorNif);
      const fields: Record<string, unknown> = {};
      if (body.billingEmail !== undefined) fields.billing_email = body.billingEmail || null;
      if (body.taxId !== undefined) fields.billing_tax_id = body.taxId || null;
      if (body.address !== undefined) fields.billing_address = body.address || null;
      if (body.country !== undefined) fields.billing_country = body.country;
      if (body.contactName !== undefined) fields.contact_name = body.contactName || null;
      if (body.contactPhone !== undefined) fields.contact_phone = body.contactPhone || null;
      // Las facturas emitidas no cambian: congelaron los datos del destinatario al emitirse.
      updateWorkspace(ws.id, fields);
      portalAudit(req, 'portal_profile_updated', { type: 'workspace', id: ws.id, detail: Object.keys(body).join(', ') });
      return { account: portalAccount(getWorkspace(ws.id)!) };
    });

    cuenta.get('/api/portal/accounts/:ws/invoices/:id/pdf', async (req, reply) => {
      const { id } = req.params as { id: string };
      const inv = getInvoice(id);
      if (!visibleInvoice(inv, req.portalWorkspace!.id)) {
        return portalError(reply, 404, 'invoice_not_found', 'La factura no existe.');
      }
      return sendPdf(reply, invoiceFilename(inv), await invoicePdf(inv));
    });

    cuenta.post('/api/portal/accounts/:ws/invoices/:id/transfer-notice', async (req, reply) => {
      const { id } = req.params as { id: string };
      const ws = req.portalWorkspace!;
      const inv = getInvoice(id);
      if (!visibleInvoice(inv, ws.id)) return portalError(reply, 404, 'invoice_not_found', 'La factura no existe.');
      const r = avisarTransferencia(ws, inv, {
        desde: 'desde el Área de clientes',
        por: req.portalUser!.email,
        auditar: (numero) => portalAudit(req, 'portal_invoice_transfer_notice', { type: 'invoice', id: inv.id, detail: numero }),
      });
      if (r === 'cerrada') return portalError(reply, 409, 'invoice_not_open', 'La factura ya está cobrada o anulada.');
      if (r === 'sin_pendiente') return portalError(reply, 409, 'invoice_not_open', 'La factura no tiene ningún importe pendiente.');
      return { ok: true, transferNotifiedAt: r.at };
    });

    // Pago con tarjeta de una factura emitida de la cuenta (un borrador no existe para el cliente).
    cuenta.post('/api/portal/accounts/:ws/invoices/:id/stripe-link', { preHandler: limiteEnlacePago() }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const ws = req.portalWorkspace!;
      const inv = getInvoice(id);
      if (!visibleInvoice(inv, ws.id)) return portalError(reply, 404, 'invoice_not_found', 'La factura no existe.');
      const urls = prepararEnlace(req, reply, vueltaFacturasAreaClientes());
      if (!urls) return reply;
      const { version, ...vuelta } = urls;
      const guardar = permisoMarcado(req, reply, 'client_portal', version, version ? permisoDeFactura(inv) : null);
      if (guardar === false) return reply;
      const r = await enlaceStripeFactura(inv, { ...vuelta, ...OPCIONES_PORTAL, guardar, alRegistrar: auditarEnlace(req, inv.id) });
      return responderEnlace(req, reply, r);
    });

    // Tarjeta o cuenta bancaria para los cobros automáticos: guardar una sin pagar nada, o cambiar la que hay.
    cuenta.post('/api/portal/accounts/:ws/tarjeta/enlace', { preHandler: limiteEnlacePago() }, async (req, reply) => {
      const ws = req.portalWorkspace!;
      const urls = prepararEnlace(req, reply, vueltaFacturasAreaClientes());
      if (!urls) return reply;
      const { version, ...vuelta } = urls;
      const guardar = permisoMarcado(req, reply, 'client_portal', version ?? '-', permisosDeCuenta(ws).find((p) => p.version === version) ?? null);
      if (!guardar) return reply;
      const secret = getStripeSecretKey();
      if (!secret) return portalError(reply, 409, 'stripe_unavailable', NO_DISPONIBLE);
      try {
        const customer = await clienteDeStripe(secret, ws);
        const sesion = await crearSesionGuardarTarjeta(secret, { customer, currency: 'EUR', tipo: guardar.permiso.kind, ...vuelta });
        apuntarPermiso({ workspaceId: ws.id, sessionId: sesion.id, invoiceId: null, customerId: customer, ...guardar });
        portalAudit(req, 'portal_card_link', { type: 'workspace', id: ws.id });
        return { url: sesion.url };
      } catch (err) {
        if (!(err instanceof StripeError)) throw err;
        req.log.warn({ motivo: err.message }, 'Área de clientes: Stripe no ha creado la sesión para guardar la tarjeta');
        return portalError(reply, 502, 'payment_unavailable', 'No se ha podido conectar con la pasarela de pago. Vuelve a intentarlo más tarde.');
      }
    });

    cuenta.delete('/api/portal/accounts/:ws/tarjeta', async (req, reply) => {
      const ws = req.portalWorkspace!;
      if (!quitarTarjetaDelCliente(ws.id)) return portalError(reply, 404, 'card_not_found', 'La cuenta no tiene ninguna tarjeta guardada.');
      portalAudit(req, 'portal_card_removed', { type: 'workspace', id: ws.id });
      return { ok: true };
    });

    quoteActionRoutes(cuenta, '/api/portal/accounts/:ws/quotes/:id', 'client_portal', (req) =>
      getPortalQuoteForWorkspace(req.portalWorkspace!.id, (req.params as { id: string }).id) as QuoteRowT | null,
    );

    cuenta.post('/api/portal/accounts/:ws/sso', async (req, reply) => {
      const body = parseBody(ssoSchema, req.body, reply);
      if (!body) return reply;
      const user = req.portalUser!;
      const ws = req.portalWorkspace!;
      if (!getPortalSettings().ssoEnabled) {
        return portalError(reply, 409, 'sso_unavailable', 'El acceso directo no está disponible.');
      }
      if (body.target === 'skyway') {
        const t = createSkywaySsoTicket(user, ws.id);
        if (!t) return portalError(reply, 409, 'sso_unavailable', 'El acceso directo al panel no está disponible.');
        portalAudit(req, 'portal_sso', { type: 'user', id: user.id, detail: 'skyway' });
        return { url: t.url, expiresAt: t.expiresAt };
      }
      const clientId = await mailClientFor(ws.id);
      if (!clientId) return portalError(reply, 409, 'sso_unavailable', 'La cuenta no tiene correo contratado.');
      try {
        const r = await createClientSso(clientId, { email: user.email, name: recortarTexto(ws.name, 80) });
        portalAudit(req, 'portal_sso', { type: 'user', id: user.id, detail: 'mailway' });
        return { url: r.url, expiresAt: r.expiresAt };
      } catch (err) {
        if (err instanceof MailwayError && err.status === 409) {
          return portalError(reply, 409, 'sso_unavailable', 'No es posible acceder al correo con este usuario. Ponte en contacto con soporte.');
        }
        if (err instanceof MailwayError && err.status === 429) {
          return portalError(reply, 429, 'rate_limited', 'Demasiados accesos en poco tiempo. Espera unos minutos antes de volver a intentarlo.');
        }
        req.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'Área de clientes: no se pudo solicitar el acceso a Mailway');
        return portalError(reply, 502, 'mail_unavailable', 'No se ha podido conectar con el correo en este momento. Vuelve a intentarlo más tarde.');
      }
    });
  });
}
