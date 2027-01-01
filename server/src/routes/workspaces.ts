import { errorNifCliente } from '../nif';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { esAvisoInterno, getPortalSettings } from '../brandmail';
import { z } from 'zod';
import { assertWorkspaceAccess, currentUser, requireAdmin, requireAuth, requireManager, requireSession } from '../auth';
import { audit, auditSystem } from '../audit';
import { pideAprobacion } from '../borradosintoken';
import { avisarSinSesion, conToken, diferencias, exigeSesion, sesionOToken } from '../sinsesion';
import { aplazarCorte, avisoSinRecibir, confirmarAvisado } from '../avisosimpago';
import { anotarRebaja, rebajaDeCambioDePlan, rebajaDeCuenta } from '../avisoprecios';
import { cerrarSesionesDeCorreo } from '../cuentanubimio';
import { resolverGestion } from '../gestionauth';
import { cycleAnchor } from '../ciclo';
import {
  countWorkspaceMembers,
  createUser,
  createWorkspaceRow,
  deleteUser,
  deleteWorkspace,
  getPlan,
  getProject,
  getUser,
  getUserByEmail,
  getWorkspace,
  listServices,
  listWorkspaceServices,
  listUserProjectIds,
  projectsBelongToWorkspace,
  listPlanPeriods,
  listWorkspaceAlerts,
  listWorkspaceProjects,
  listWorkspaceUsers,
  listWorkspaces,
  recordPlanChange,
  serviciosContratados,
  ServicioContratado,
  setProjectWorkspace,
  setUserProjects,
  transaction,
  updateUserPassword,
  revocarCredencialesDeUsuario,
  updateUserRole,
  updateWorkspace,
  workspaceHasInvoices,
  workspaceUsageByProject,
  workspaceUsageRange,
  workspaceUsageSeries,
  skipBillingPeriod,
  skippedBillingPeriodEnd,
} from '../db';
import { MAX_NOMBRE_CUENTA } from '../clientaccounts';
import { finParaCliente } from '../fincontrato';
import { registrarFinContrato } from '../legal';
import { exigirCuentaViva } from '../cuentasuprimida';
import { dockerAvailable } from '../docker/client';
import { dockerSnapshot } from '../docker/sampler';
import { mailwayConfigured, releaseWorkspaceClient } from '../mailway';
import { sincronizarNombreCuenta } from '../mailwaycuentas';
import { grantedModules, workspaceQuotaSummary, workspacePlan } from '../quota';
import { Reparto, aplicarEnCaliente, escribirReparto, planificarConsumo, repartoDeCuenta, suscribirExcesoDelPlan, usoDeCuenta } from '../tope';
import { DEFAULT_COUNTRY, normalizeCountry } from '../countries';
import { MODULES, sanitizeModules } from '../modules';
import { PasswordLinkError, sendPasswordLink } from '../passwordlinks';
import { dentroDelLimite, limiteAltasEquipoDia, limiteAltasEquipoHora, rateLimit } from '../ratelimit';
import { UserRow, WorkspaceRow } from '../types';
import { hashPasswordAsync } from '../util';
import { suprimirArchivosDeCuenta } from '../whatsapparchivos';
import { MAX_TAGS, MAX_TAG_LENGTH, normalizeTags } from '../workspacetags';
import { ETIQUETA_SIN_OFERTAS, anotarSinOfertas, estadoOfertas, etiquetasDeCuenta, llevaEtiquetaDeOfertas, retirarSinOfertas, sinEtiquetaDeOfertas, sinOfertasDesde } from '../ofertas';

const HOUR_MS = 3_600_000;

// --- esquemas ---
const nullableInt = (min: number, max: number) => z.coerce.number().int().min(min).max(max).nullable();

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1, 'Nombre requerido').max(MAX_NOMBRE_CUENTA),
  planId: z.string().trim().nullable().optional(),
  billingEmail: z.string().email().nullable().optional(),
  billingDay: z.coerce.number().int().min(1).max(28).optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});

const patchWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(MAX_NOMBRE_CUENTA).optional(),
  planId: z.string().trim().nullable().optional(),
  cpuCores: z.coerce.number().min(0.1).max(256).nullable().optional(),
  memoryMb: nullableInt(128, 1024 * 1024).optional(),
  diskMb: nullableInt(256, 1024 * 1024 * 4).optional(),
  maxProjects: nullableInt(1, 1000).optional(),
  maxServices: nullableInt(1, 5000).optional(),
  maxMembers: nullableInt(1, 1000).optional(),
  modules: z.array(z.string()).max(50).nullable().optional(), // concesión del admin (null = hereda del plan)
  status: z.enum(['active', 'suspended']).optional(),
  billingEmail: z.string().email().nullable().optional(),
  // Datos fiscales del cliente (destinatario de la factura).
  billingTaxId: z.string().trim().max(60).nullable().optional(),
  billingAddress: z.string().trim().max(400).nullable().optional(),
  // País del cliente en ISO 3166-1 alfa-2; vacío o inválido cae a España.
  billingCountry: z.string().trim().length(2).toUpperCase().optional(),
  billingDay: z.coerce.number().int().min(1).max(28).optional(),
  // Descuento comercial de la cuenta (%); null = hereda el del plan.
  discountPct: z.coerce.number().min(0).max(100).nullable().optional(),
  // Exime a la cuenta del corte automático por impago (clientes de trato especial).
  dunningExempt: z.boolean().optional(),
  // Sin facturas automáticas (cuentas propias o personales). No toca límites ni servicios.
  billingExempt: z.boolean().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  // Presupuestos y solicitudes: persona y teléfono de contacto de la cuenta.
  contactName: z.string().trim().max(120).regex(/^[^\u0000-\u001f\u007f]*$/, 'No puede contener saltos de línea.').nullable().optional(),
  contactPhone: z.string().trim().max(40).regex(/^[^\u0000-\u001f\u007f]*$/, 'No puede contener saltos de línea.').nullable().optional(),
  // Modo de consumo: `cerrado`, `ampliable`, `sin_tope` o null (hereda el del plan).
  consumptionMode: z.enum(['cerrado', 'ampliable', 'sin_tope']).nullable().optional(),
  // Techos propios en `ampliable` (null = los del plan).
  cpuCeiling: z.coerce.number().min(0.1).max(256).nullable().optional(),
  memoryCeilingMb: nullableInt(128, 1024 * 1024).optional(),
  // Confirmación expresa: aplica el reparto aunque algún servicio pueda caerse por RAM.
  forzar: z.boolean().optional(),
  // Clasificación del operador: la lista entera sustituye a la anterior ([] las quita).
  tags: z
    .array(z.string().trim().min(1).max(MAX_TAG_LENGTH, `Cada etiqueta admite ${MAX_TAG_LENGTH} caracteres como máximo.`))
    // «sin ofertas» viaja en la lista que lee el panel, pero no cuenta (`ofertas.ts`).
    .max(MAX_TAGS + 1)
    .refine((t) => sinEtiquetaDeOfertas(t).length <= MAX_TAGS, `Una cuenta admite ${MAX_TAGS} etiquetas como máximo.`)
    .optional(),
});

/** Cambio de ofertas a petición del cliente: `request` dice cuándo y cómo lo pidió. */
const ofertasSchema = z
  .object({
    rejected: z.boolean(),
    request: z.string().trim().min(5, 'Indica la fecha y la vía de la petición.').max(200, 'La petición admite 200 caracteres como máximo.'),
  })
  .strict();

/** Lo que cambia el consumo de la cuenta (para la vista previa del reparto). */
const consumoSchema = patchWorkspaceSchema.pick({
  planId: true,
  cpuCores: true,
  memoryMb: true,
  consumptionMode: true,
  cpuCeiling: true,
  memoryCeilingMb: true,
});

const memberSchema = z.object({
  email: z.string().email('Email inválido').max(200),
  password: z.string().min(8, 'La contraseña debe tener al menos 8 caracteres').max(200),
  role: z.enum(['owner', 'member']).default('member'),
  projectIds: z.array(z.string().max(60)).max(1000).default([]),
});

const patchMemberSchema = z.object({
  role: z.enum(['owner', 'member']).optional(),
  projectIds: z.array(z.string().max(60)).max(1000).optional(),
  password: z.string().min(8, 'La contraseña debe tener al menos 8 caracteres').max(200).optional(),
});

/** Motivo por el que un plan no se puede contratar, o null si sirve. */
function planBlocker(planId: string): string | null {
  const plan = getPlan(planId);
  if (!plan) return 'Plan desconocido';
  // Archivado = «no se ofrece para nuevos workspaces»; sin esta comprobación la
  // regla vivía solo en el panel y la API lo contrataba igual.
  if (plan.archived) return 'El plan está archivado y no admite contrataciones nuevas.';
  return null;
}

// --- vistas ---
/**
 * Vista de la cuenta. `esAdmin` es obligatorio a propósito: las notas internas,
 * las etiquetas, la exención de morosidad y el servidor asignado son del
 * operador y el propietario no debe verlos.
 */
function publicWorkspace(ws: WorkspaceRow, esAdmin: boolean, contratado: ServicioContratado[] = serviciosContratados(ws.id).get(ws.id) ?? []) {
  const summary = workspaceQuotaSummary(ws);
  // El servidor que la aloja también es del operador: el propietario no lo necesita.
  // Las etiquetas y si tiene la IA activada sirven al operador para clasificar su lista.
  const interno = esAdmin
    ? { notes: ws.notes, tags: etiquetasDeCuenta(ws), offers: estadoOfertas(ws), ai_enabled: ws.ai_enabled ?? 0, dunning_exempt: ws.dunning_exempt ?? 0, billing_exempt: ws.billing_exempt ?? 0, overdue_notice_issue: avisoSinRecibir(ws.id, ws.dunning_stage ?? 0), server_id: ws.server_id ?? null }
    : {};
  return {
    id: ws.id,
    name: ws.name,
    slug: ws.slug,
    status: ws.status,
    /** Fin del contrato: el que ya ha retirado los servicios o el que tiene fecha. La misma forma que ve el cliente. */
    contract_end: finParaCliente(ws.id),
    plan_id: ws.plan_id,
    billing_email: ws.billing_email,
    billing_tax_id: ws.billing_tax_id,
    billing_address: ws.billing_address,
    billing_country: ws.billing_country ?? DEFAULT_COUNTRY,
    billing_day: ws.billing_day,
    discount_pct: ws.discount_pct,
    /** Contratación del plan vigente: ancla del aniversario de las cuotas anuales. */
    plan_since: ws.plan_since,
    /** Facturado hasta aquí: desde este instante arranca el próximo ciclo. */
    last_billed_period_end: ws.last_billed_period_end,
    // Presupuestos y solicitudes: contacto de la cuenta.
    contact_name: ws.contact_name ?? null,
    contact_phone: ws.contact_phone ?? null,
    // Estado de morosidad (corte por impago).
    ai_suspended: ws.ai_suspended ?? 0,
    dunning_stage: ws.dunning_stage ?? 0,
    ...interno,
    created_at: ws.created_at,
    /** Servicios con una cuota sin cancelar: lo que tiene contratado, tenga o no plan de alojamiento. */
    contracted: contratado,
    ...summary,
  };
}

function publicMember(u: UserRow) {
  return {
    id: u.id,
    email: u.email,
    role: u.role,
    created_at: u.created_at,
    projectIds: u.role === 'member' ? listUserProjectIds(u.id) : [],
  };
}

/**
 * Enlaces de contraseña por persona: acota un bucle que inunde su buzón. Se
 * cuenta después de comprobar que la persona es de la cuenta y con la cuenta
 * en la clave, para que nadie agote el cupo de otra persona.
 */
const limiteEnlacesPersona = rateLimit({
  max: 5,
  windowMs: 60 * 60_000,
  key: (req) => {
    const p = req.params as { id?: string; userId?: string };
    return `pwl-panel:${p.id ?? ''}:${p.userId ?? ''}`;
  },
  code: 'rate_limited',
});

/**
 * El autoservicio del equipo («Área de clientes») rige también el panel
 * para quien no es administrador: apagarlo en el Área de clientes y dejar la
 * misma puerta abierta en el panel no lo apagaba. La administración no cambia.
 */
function autoservicioEquipo(req: FastifyRequest, reply: FastifyReply): boolean {
  if (currentUser(req)!.role === 'admin' || getPortalSettings().selfService.team) return true;
  reply.code(403).send({ error: 'La gestión de las personas con acceso está desactivada. Solicítala a la administración.', code: 'self_service_disabled' });
  return false;
}

export async function workspaceRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  // Catálogo de módulos (para etiquetas de la UI de admin y propietario).
  app.get('/api/modules', async () => ({ modules: MODULES }));

  // Lista: admin ve todos; propietario ve el suyo; miembro no gestiona workspaces.
  app.get('/api/workspaces', async (req) => {
    const user = currentUser(req)!;
    if (user.role === 'admin') {
      const contratados = serviciosContratados();
      return { workspaces: listWorkspaces().map((w) => publicWorkspace(w, true, contratados.get(w.id) ?? [])) };
    }
    if (user.role === 'owner' && user.workspace_id) {
      const ws = getWorkspace(user.workspace_id);
      return { workspaces: ws ? [publicWorkspace(ws, false)] : [] };
    }
    return { workspaces: [] };
  });

  app.post('/api/workspaces', { preHandler: requireAdmin }, async (req, reply) => {
    const body = createWorkspaceSchema.parse(req.body);
    const planError = body.planId ? planBlocker(body.planId) : null;
    if (planError) return reply.code(400).send({ error: planError });
    const ws = createWorkspaceRow(body.name, {
      // Cadena vacía = sin plan (no se escribe '' en la clave foránea).
      plan_id: body.planId || null,
      billing_email: body.billingEmail ?? null,
      billing_day: body.billingDay,
      notes: body.notes ?? null,
    });
    // Un plan `ampliable` trae los productos que cobran su exceso.
    suscribirExcesoDelPlan(ws, workspacePlan(ws));
    audit(req, 'workspace_created', { type: 'workspace', id: ws.id, detail: ws.name });
    reply.code(201);
    return { workspace: publicWorkspace(ws, true) };
  });

  app.get('/api/workspaces/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    const projects = listWorkspaceProjects(id).map((p) => ({
      id: p.id,
      name: p.name,
      slug: p.slug,
      serviceCount: listServices(p.id).length,
      created_at: p.created_at,
    }));
    const members = listWorkspaceUsers(id).map(publicMember);
    // Historial de plan: explica por qué una factura reparte el mes entre dos
    // planes. Se devuelve el nombre congelado en el tramo si el plan ya no existe.
    const planHistory = listPlanPeriods(id).map((p) => {
      const vivo = p.plan_id ? getPlan(p.plan_id) : undefined;
      return {
        id: p.id,
        planId: p.plan_id,
        planName: p.plan_id ? vivo?.name ?? p.plan_name : null,
        priceCents: p.plan_id ? vivo?.price_cents ?? p.price_cents : null,
        currency: p.plan_id ? vivo?.currency ?? p.currency : null,
        interval: p.plan_id ? vivo?.interval ?? p.interval : null,
        from: p.from_ms,
        to: p.to_ms,
      };
    });
    return { workspace: publicWorkspace(ws, currentUser(req)!.role === 'admin'), projects, members, planHistory };
  });

  // Live resize + gestión del workspace (cuotas, plan, concesión de módulos, estado, facturación). Solo admin.
  app.patch('/api/workspaces/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    const body = patchWorkspaceSchema.parse(req.body);
    // `forzar` aplica límites de RAM a contenedores en marcha y puede tumbarlos.
    // La clave de gestión (`skg_`) no controla Docker: nunca lo fuerza.
    if (body.forzar && resolverGestion(req)) {
      return reply.code(403).send({ error: 'La clave de gestión no puede forzar el reparto de RAM.', code: 'gestion_forzar_denied' });
    }
    // El día de corte decide cuándo se pone a cero el gasto de IA del mes: cambiarlo estrena presupuesto.
    if (req.authMethod === 'token' && body.billingDay !== undefined && body.billingDay !== ws.billing_day) {
      return reply.code(403).send({ error: 'El día de facturación se cambia con la sesión del navegador, no con un token de API.', code: 'session_required' });
    }
    const cambiaPlan = body.planId !== undefined && (body.planId || null) !== ws.plan_id;
    // Solo se comprueba al CAMBIAR de plan: reenviar el plan actual (aunque se haya
    // archivado después de contratarlo) no es una contratación nueva.
    if (body.planId && !getPlan(body.planId)) return reply.code(400).send({ error: 'Plan desconocido' });
    const planError = body.planId && cambiaPlan ? planBlocker(body.planId) : null;
    if (planError) return reply.code(400).send({ error: planError });
    if (body.billingTaxId !== undefined) {
      const errorNif = errorNifCliente(body.billingTaxId, body.billingCountry ?? ws.billing_country);
      if (errorNif) return reply.code(400).send({ error: errorNif, code: 'invalid_tax_id' });
    }

    // Añadir «sin ofertas» a mano anota el rechazo del cliente (Atención lo hace el
    // día que lo pide). Quitarla de la lista no lo retira.
    const rechazaOfertas = !!body.tags && llevaEtiquetaDeOfertas(body.tags) && sinOfertasDesde(ws) === null;

    const fields: Record<string, unknown> = {};
    // Instante único para el cambio de plan: el `plan_since` de la cuenta y el
    // corte del historial por tramos tienen que caer en el MISMO milisegundo, o el
    // ciclo dejaría un hueco (o un solape) de unos milisegundos entre ambos.
    const ahora = Date.now();
    if (body.name !== undefined) fields.name = body.name;
    if (body.planId !== undefined) {
      fields.plan_id = body.planId || null; // '' → sin plan (no rompe la FK)
      // Cambiar de plan reancla el aniversario de la cuota anual: si no, un plan
      // anual nuevo heredaría la fecha del anterior y podría cobrarse dos veces
      // en el mismo año natural.
      if (cambiaPlan) fields.plan_since = body.planId ? ahora : null;
    }
    if (body.cpuCores !== undefined) fields.cpu_cores = body.cpuCores;
    if (body.memoryMb !== undefined) fields.memory_mb = body.memoryMb;
    if (body.diskMb !== undefined) fields.disk_mb = body.diskMb;
    if (body.maxProjects !== undefined) fields.max_projects = body.maxProjects;
    if (body.maxServices !== undefined) fields.max_services = body.maxServices;
    if (body.maxMembers !== undefined) fields.max_members = body.maxMembers;
    if (body.modules !== undefined) fields.modules_override = body.modules === null ? null : JSON.stringify(sanitizeModules(body.modules));
    if (body.status !== undefined) fields.status = body.status;
    if (body.billingEmail !== undefined) fields.billing_email = body.billingEmail;
    if (body.billingTaxId !== undefined) fields.billing_tax_id = body.billingTaxId;
    if (body.billingAddress !== undefined) fields.billing_address = body.billingAddress;
    if (body.billingCountry !== undefined) fields.billing_country = normalizeCountry(body.billingCountry);
    if (body.billingDay !== undefined) fields.billing_day = body.billingDay;
    if (body.discountPct !== undefined) fields.discount_pct = body.discountPct;
    if (body.dunningExempt !== undefined) fields.dunning_exempt = body.dunningExempt ? 1 : 0;
    const finExencion = body.dunningExempt === false && !!ws.dunning_exempt;
    if (body.billingExempt !== undefined) fields.billing_exempt = body.billingExempt ? 1 : 0;
    // Al quitar la marca se factura desde hoy: lo anterior no se cobra con carácter
    // retroactivo. Si ya había un periodo facturado por delante, se respeta, para no
    // cobrarlo dos veces.
    let sinCobrar: { start: number; end: number } | null = null;
    if (body.billingExempt === false && ws.billing_exempt) {
      fields.last_billed_period_end = Math.max(ahora, ws.last_billed_period_end ?? 0);
      // El tramo eximido queda anotado: si después se anula una factura antigua y el
      // ancla retrocede, esos meses no se facturan.
      let desde = cycleAnchor(ws, new Date(ahora));
      for (let fin = skippedBillingPeriodEnd(id, desde); fin !== null; fin = skippedBillingPeriodEnd(id, desde)) desde = fin;
      if (desde < ahora) sinCobrar = { start: desde, end: ahora };
    }
    if (body.notes !== undefined) fields.notes = body.notes;
    // Presupuestos y solicitudes
    if (body.contactName !== undefined) fields.contact_name = body.contactName || null;
    if (body.contactPhone !== undefined) fields.contact_phone = body.contactPhone || null;
    if (body.tags !== undefined) fields.tags = JSON.stringify(normalizeTags(sinEtiquetaDeOfertas(body.tags)));

    if (body.consumptionMode !== undefined) fields.consumption_mode = body.consumptionMode;
    if (body.cpuCeiling !== undefined) fields.cpu_ceiling = body.cpuCeiling;
    if (body.memoryCeilingMb !== undefined) fields.memory_ceiling_mb = body.memoryCeilingMb;

    // Tope real de la cuenta. Si el cambio pone o mueve el tope (modo, cuota,
    // techo o plan), antes de tocar nada se calcula el reparto: los servicios
    // sin límite reciben uno y la suma tiene que caber.
    // Solo si la petición toca el consumo: renombrar la cuenta o suspenderla
    // no puede fallar por cómo esté su tope.
    const tocaConsumo = (['planId', 'cpuCores', 'memoryMb', 'consumptionMode', 'cpuCeiling', 'memoryCeilingMb'] as const).some((k) => body[k] !== undefined);
    const consumo = planificarConsumo(ws, tocaConsumo ? body : {});
    if (consumo.error) return reply.code(consumo.error.status).send({ error: consumo.error.message, code: consumo.error.code });
    // El uso de RAM se pide a Docker ANTES de la tanda síncrona de abajo.
    const uso = consumo.tocaTope ? await usoDeCuenta(id) : new Map<string, number>();
    let reparto: Reparto | null = null;
    if (consumo.tocaTope) {
      reparto = repartoDeCuenta(id, consumo.despues.cap!, uso);
      if (reparto.bloqueos.length > 0) {
        return reply.code(409).send({ error: reparto.bloqueos.map((b) => b.message).join(' '), code: 'cap_conflict', reparto });
      }
      if (reparto.riesgos.length > 0 && !body.forzar) {
        const nombres = reparto.lineas.filter((l) => l.riesgoRam).map((l) => `«${l.name}»`).join(', ');
        return reply.code(409).send({
          error: `El reparto dejaría a ${nombres} con menos RAM de la que usa ahora (con un margen del 25 %) y podría caerse. Amplía la cuota, fija antes su límite o confirma el cambio de todos modos.`,
          code: 'cap_ram_risk',
          reparto,
        });
      }
    }

    // El plan de la cuenta y su historial se mueven juntos: si el tramo no se
    // cerrara, el ciclo facturaría el mes entero al plan que ya no está vigente.
    // El reparto se escribe en la misma tanda que el modo: sin `await` entre la
    // comprobación de arriba y la escritura, nadie cuela un servicio en medio.
    let conLimiteNuevo: string[] = [];
    transaction(() => {
      updateWorkspace(id, fields);
      if (sinCobrar) {
        skipBillingPeriod({
          workspace_id: id,
          period_start: sinCobrar.start,
          period_end: sinCobrar.end,
          reason: 'sin_facturacion',
          base_cents: 0,
          currency: 'EUR',
          created_by: req.authActor ?? currentUser(req)?.email ?? 'sin identificar',
        });
      }
      if (finExencion) aplazarCorte(id, ahora);
      if (rechazaOfertas) anotarSinOfertas(id, ahora);
      if (cambiaPlan) recordPlanChange(id, (body.planId || null) as string | null, ahora);
      if (consumo.suscribir) suscribirExcesoDelPlan(getWorkspace(id)!, consumo.plan, ahora);
      if (reparto) conLimiteNuevo = escribirReparto(reparto);
    });
    // En caliente a los contenedores en marcha; los parados lo toman al crearse.
    const aplicacion = await aplicarEnCaliente(conLimiteNuevo);
    if (consumo.despues.mode !== consumo.antes.mode || consumo.tocaTope) {
      const cap = consumo.despues.cap;
      audit(req, 'workspace_consumption_changed', {
        type: 'workspace',
        id,
        detail: `${consumo.antes.mode} → ${consumo.despues.mode}${cap ? ` · tope ${cap.cpuCores} núcleos / ${cap.memoryMb} MB` : ''}${conLimiteNuevo.length ? ` · ${conLimiteNuevo.length} servicio(s) con límite nuevo` : ''}${reparto?.riesgos.length ? ' · forzado' : ''}`.slice(0, 300),
      });
    }
    if (cambiaPlan) {
      const antes = ws.plan_id ? getPlan(ws.plan_id)?.name ?? ws.plan_id : 'sin plan';
      const despues = body.planId ? getPlan(body.planId)?.name ?? body.planId : 'sin plan';
      audit(req, 'workspace_plan_changed', { type: 'workspace', id, detail: `${antes} → ${despues}` });
    }
    if (rechazaOfertas) {
      audit(req, 'workspace_offers_changed', { type: 'workspace', id, detail: `Sin ofertas · etiqueta «${ETIQUETA_SIN_OFERTAS}»` });
    }
    if (body.status === 'suspended') {
      audit(req, 'workspace_suspended', { type: 'workspace', id, detail: ws.name });
    } else {
      audit(req, 'workspace_updated', { type: 'workspace', id, detail: ws.name });
    }
    // El descuento, la cuota y el plan de la cuenta también deciden lo que paga.
    const planDe = (planId: string | null) => (planId ? getPlan(planId) : undefined);
    const cuenta = getWorkspace(id)!;
    const [planAntes, planDespues] = [planDe(ws.plan_id), planDe(cuenta.plan_id)];
    if (body.billingExempt !== undefined) {
      const texto = (v: unknown) => ({ sin_facturacion: v ? 'sí' : 'no' });
      avisarSinSesion(req, `Facturación de «${ws.name}»`, diferencias(texto(ws.billing_exempt), texto(body.billingExempt)));
      if (!!ws.billing_exempt !== body.billingExempt) {
        audit(req, 'billing_exempt_changed', { type: 'workspace', id, detail: `${ws.name} · ${body.billingExempt ? 'sin facturación' : 'con facturación'}` });
      }
    }
    anotarRebaja(
      req,
      `Cuenta «${ws.name}»`,
      [
        ...rebajaDeCuenta(ws, cuenta, planDespues),
        ...(cambiaPlan && planAntes ? (planDespues ? rebajaDeCambioDePlan(planAntes, { ...planDespues, archived: 0 }) : [`plan «${planAntes.name}» → sin plan`]) : []),
      ],
      { type: 'workspace', id },
    );
    // El cliente de correo de la cuenta en Mailway lleva su nombre. En segundo
    // plano y sin deshacer nada: si Mailway falla, se registra y el nombre se
    // alinea la próxima vez que se abra el correo de uno de sus proyectos.
    if (body.name !== undefined && body.name !== ws.name && mailwayConfigured()) {
      void sincronizarNombreCuenta(id).catch((err: unknown) => {
        const message = (err as Error)?.message ?? String(err);
        req.log.warn({ workspaceId: id }, `No se ha podido renombrar en Mailway el cliente de correo de la cuenta: ${message}`);
        auditSystem('mailway_client_rename_failed', `${body.name}: ${message}`.slice(0, 300), { type: 'workspace', id });
      });
    }
    return {
      workspace: publicWorkspace(getWorkspace(id)!, true),
      // Solo si el cambio ha puesto o movido el tope: lo que se ha repartido.
      ...(reparto ? { reparto, aplicados: aplicacion.aplicados, pendientes: aplicacion.pendientes } : {}),
    };
  });

  // Ofertas de otros servicios: la administración anota lo que el cliente ha
  // pedido por otra vía. Retirar un rechazo, solo con la sesión del navegador:
  // un agente o una clave no pueden decidirlo. Anotarlo, también con un token.
  app.put('/api/workspaces/:id/offers', { preHandler: [sesionOToken, requireAdmin] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    const body = ofertasSchema.parse(req.body);
    if (conToken(req) && !body.rejected) return exigeSesion(reply, 'Volver a permitir ofertas');
    const yaRechazadas = sinOfertasDesde(ws) !== null;
    exigirCuentaViva(id);
    if (body.rejected) anotarSinOfertas(id);
    else retirarSinOfertas(id);
    audit(req, 'workspace_offers_changed', { type: 'workspace', id, detail: `${body.rejected ? 'Sin ofertas' : 'Ofertas permitidas'} · ${body.request}` });
    avisarSinSesion(req, `Ofertas de «${ws.name}»`, diferencias({ ofertas: yaRechazadas ? 'rechazadas' : 'permitidas' }, { ofertas: 'rechazadas' }));
    return { offers: estadoOfertas(getWorkspace(id)!) };
  });

  // El aviso de impago volvió sin entregar y la suspensión espera: una persona
  // confirma que el cliente está avisado por otra vía, y el plazo cuenta desde ahora.
  // Solo con la sesión del navegador: ningún agente puede poner fecha a un corte.
  app.post('/api/workspaces/:id/overdue-notice/confirm', { preHandler: [requireSession, requireAdmin] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (!confirmarAvisado(id, Date.now())) return reply.code(409).send({ error: 'No hay ningún aviso de impago pendiente de confirmar.', code: 'nothing_to_confirm' });
    audit(req, 'overdue_notice_confirmed', { type: 'workspace', id, detail: ws.name });
    return { workspace: publicWorkspace(getWorkspace(id)!, true) };
  });

  // Vista previa del reparto: qué límite recibiría cada servicio si la cuenta
  // pasara al modo (o a la cuota, techo o plan) indicado. No cambia nada.
  app.post('/api/workspaces/:id/consumption/preview', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    const body = consumoSchema.parse(req.body ?? {});
    if (body.planId && !getPlan(body.planId)) return reply.code(400).send({ error: 'Plan desconocido' });
    const consumo = planificarConsumo(ws, body);
    const cap = consumo.despues.cap;
    const reparto = cap ? repartoDeCuenta(id, cap, await usoDeCuenta(id)) : null;
    return {
      consumption: consumo.despues,
      reparto,
      // Motivo por el que el cambio se rechazaría tal cual (null si se puede aplicar).
      error: consumo.error?.message ?? (reparto?.bloqueos.length ? reparto.bloqueos.map((b) => b.message).join(' ') : null),
      // Hace falta `forzar` para aplicarlo: algún servicio puede caerse por RAM.
      requiereForzar: !!reparto && reparto.bloqueos.length === 0 && reparto.riesgos.length > 0,
    };
  });

  // Acotar módulos: el propietario desactiva módulos bajo su cuenta (subconjunto
  // de lo concedido). El admin también puede hacerlo en su nombre. NO amplía nada.
  app.patch('/api/workspaces/:id/modules', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    const body = z.object({ disabled: z.array(z.string()).max(50) }).parse(req.body);
    // Solo se pueden acotar módulos que estén concedidos: intersección con la concesión.
    const granted = new Set(grantedModules(ws, workspacePlan(ws)));
    const disabled = sanitizeModules(body.disabled).filter((k) => granted.has(k));
    updateWorkspace(id, { owner_disabled_modules: JSON.stringify(disabled) });
    audit(req, 'workspace_modules_limited', { type: 'workspace', id, detail: `${disabled.length} módulos acotados` });
    return { workspace: publicWorkspace(getWorkspace(id)!, currentUser(req)!.role === 'admin') };
  });

  app.delete('/api/workspaces/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (pideAprobacion(req, reply, 'borrar_cuenta')) return reply;
    // Conservación fiscal: una cuenta con facturas emitidas NO se borra (la BD
    // las eliminaría en cascada). Debe suspenderse para preservar el histórico.
    if (workspaceHasInvoices(id, true)) {
      return reply.code(409).send({ error: 'La cuenta tiene facturas emitidas y no puede eliminarse (conservación fiscal). Suspéndela en su lugar.' });
    }
    // Los proyectos quedan sin asignar; sus sub-usuarios se eliminan (perderían su ámbito).
    const members = listWorkspaceUsers(id);
    // Sus imágenes y audios de WhatsApp: después ya no se sabría cuáles son suyos.
    suprimirArchivosDeCuenta(id);
    transaction(() => {
      // Fin del contrato: desde hoy cuentan los 5 años de sus aceptaciones. Antes
      // de borrarla: si es un cliente que volvió, el fin anterior no cuenta.
      registrarFinContrato(id);
      for (const m of members) deleteUser(m.id);
      deleteWorkspace(id); // desasigna proyectos y borra el workspace
    });
    for (const m of members) void cerrarSesionesDeCorreo(m.email);
    audit(req, 'workspace_deleted', { type: 'workspace', id, detail: `${ws.name} (${members.length} usuarios)` });
    // Su cliente de correo en Mailway deja de ser el de una cuenta que ya no
    // existe (solo si todavía lleva su referencia). En segundo plano: el
    // cliente y sus buzones siguen en Mailway, y un fallo solo se registra.
    if (mailwayConfigured()) {
      void releaseWorkspaceClient(id)
        .then((client) => {
          if (client) auditSystem('mailway_client_released', `${ws.name}: ${client.name}`, { type: 'workspace', id });
        })
        .catch((err: unknown) => {
          const message = (err as Error)?.message ?? String(err);
          req.log.warn({ workspaceId: id }, `No se ha podido desvincular en Mailway el cliente de correo de la cuenta: ${message}`);
          auditSystem('mailway_client_release_failed', `${ws.name}: ${message}`.slice(0, 300), { type: 'workspace', id });
        });
    }
    return { ok: true };
  });

  // Uso agregado del workspace en una ventana (para facturación por uso).
  app.get('/api/workspaces/:id/usage', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }).parse(req.query);
    const nowHour = Math.floor(Date.now() / HOUR_MS);
    // Misma ventana que `/usage/series` (días×24 horas incluyendo la actual): con
    // una hora de más aquí, el KPI y la gráfica no cuadraban.
    const fromHour = nowHour - days * 24 + 1;
    const usage = workspaceUsageRange(id, fromHour, nowHour + 1);
    return {
      days,
      cpuCoreHours: Math.round((usage.cpuCorePctHours / 100) * 100) / 100,
      ramGbHours: Math.round((usage.memByteHours / 1e9) * 100) / 100,
      cpuMaxCores: Math.round((usage.cpuMax / 100) * 100) / 100,
      ramMaxGb: Math.round((usage.memMax / 1e9) * 100) / 100,
      diskMaxGb: Math.round((usage.diskMax / 1e9) * 100) / 100,
    };
  });

  // Uso real de la cuenta AHORA: la CPU y la RAM que consumen sus contenedores
  // en este momento. Es otra cosa que lo reservado (la suma de límites).
  app.get('/api/workspaces/:id/usage/now', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    if (!(await dockerAvailable())) return { available: false, cpuCores: 0, memoryMb: 0, running: 0 };
    const snap = await dockerSnapshot(15_000, { stats: true });
    let cpuPct = 0;
    let memBytes = 0;
    let running = 0;
    for (const s of listWorkspaceServices(id)) {
      const sample = snap.byService.get(s.id);
      if (!sample?.stats) continue;
      cpuPct += sample.stats.cpuPercent;
      memBytes += sample.stats.memUsage;
      running += 1;
    }
    return {
      available: true,
      cpuCores: Math.round(cpuPct) / 100,
      memoryMb: Math.round(memBytes / (1024 * 1024)),
      running,
    };
  });

  // Serie temporal de consumo (para las gráficas) + consumo por proyecto (insights).
  app.get('/api/workspaces/:id/usage/series', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }).parse(req.query);
    const nowHour = Math.floor(Date.now() / HOUR_MS);
    const fromHour = nowHour - days * 24 + 1;
    const bucketHours = days <= 2 ? 1 : days <= 14 ? 6 : 24;
    const series = workspaceUsageSeries(id, fromHour, nowHour + 1, bucketHours);
    const byProject = workspaceUsageByProject(id, fromHour, nowHour + 1)
      .slice(0, 8)
      .map((p) => ({
        projectId: p.projectId,
        name: p.name,
        cpuCoreHours: Math.round(p.cpuCoreHours * 100) / 100,
        ramGbHours: Math.round(p.ramGbHours * 100) / 100,
      }));
    return { days, bucketHours, series, byProject };
  });

  // Alertas de la cuenta (facturación, uso, morosidad): las ve el propietario.
  app.get('/api/workspaces/:id/alerts', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    // Los avisos de negocio (presupuestos, solicitudes, transferencias) se
    // guardan en la cuenta pero son para el operador: el propietario no los ve.
    const esAdmin = currentUser(req)!.role === 'admin';
    return {
      alerts: listWorkspaceAlerts(id)
        .filter((a) => esAdmin || !esAvisoInterno(a.type))
        .map((a) => ({
        id: a.id,
        ts: a.ts,
        severity: a.severity,
        type: a.type,
        title: a.title,
        message: a.message,
        explanation: a.explanation,
      })),
    };
  });

  // ---- sub-usuarios del workspace (requisito 4: crear solo para su workspace) ----
  // Crear un sub-usuario acuña una credencial de acceso: exige sesión de
  // navegador (no un token de API), igual que crear tokens o passkeys.
  app.post('/api/workspaces/:id/members', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    if (!autoservicioEquipo(req, reply)) return reply;
    const body = memberSchema.parse(req.body);
    // Mismo tope de altas por cuenta que en el Área de clientes; la administración no lo tiene.
    if (currentUser(req)!.role !== 'admin' && !(await dentroDelLimite(req, reply, limiteAltasEquipoHora, limiteAltasEquipoDia))) return reply;
    const email = body.email.toLowerCase();
    if (getUserByEmail(email)) return reply.code(409).send({ error: 'Ya existe un usuario con ese email' });

    // Solo un administrador de plataforma puede crear otros propietarios; un
    // propietario únicamente crea miembros bajo su workspace.
    const callerIsAdmin = currentUser(req)!.role === 'admin';
    const role = callerIsAdmin ? body.role : 'member';

    const summary = workspaceQuotaSummary(ws);
    if (countWorkspaceMembers(id) >= summary.quota.maxMembers) {
      return reply.code(409).send({ error: `La cuenta ha alcanzado su límite de ${summary.quota.maxMembers} usuarios. Un administrador puede ampliarlo.` });
    }
    if (role === 'member' && body.projectIds.length > 0) {
      const check = projectsBelongToWorkspace(body.projectIds, id);
      if (!check.ok) return reply.code(400).send({ error: 'Solo es posible asignar proyectos de esta cuenta' });
    }

    const user = createUser(email, await hashPasswordAsync(body.password), role, id);
    if (role === 'member') setUserProjects(user.id, body.projectIds);
    audit(req, 'workspace_member_created', { type: 'user', id: user.id, detail: `${email} (${role}) en ${ws.name}` });
    reply.code(201);
    return { member: publicMember(user) };
  });

  app.patch('/api/workspaces/:id/members/:userId', async (req, reply) => {
    const { id, userId } = req.params as { id: string; userId: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    if (!autoservicioEquipo(req, reply)) return reply;
    const target = getUser(userId);
    // Un miembro/propietario solo se gestiona dentro de SU propio workspace.
    if (!target || target.workspace_id !== id || target.role === 'admin') {
      return reply.code(404).send({ error: 'Usuario no encontrado en esta cuenta' });
    }
    const me = currentUser(req)!;
    if (target.id === me.id) return reply.code(400).send({ error: 'No es posible modificar tu propia cuenta desde este apartado' });
    // Un propietario no gestiona a otros propietarios: eso queda para el administrador.
    if (me.role !== 'admin' && target.role === 'owner') {
      return reply.code(403).send({ error: 'Solo un administrador puede gestionar a otro propietario.' });
    }
    const body = patchMemberSchema.parse(req.body);
    // Cambiar la contraseña de otro usuario es acuñar una credencial, y hacerlo propietario, dar más permisos: exige sesión.
    if ((body.password || (body.role && body.role !== target.role)) && req.authMethod !== 'cookie') {
      return reply.code(403).send({ error: 'Restablecer la contraseña o cambiar el rol requiere una sesión de navegador, no un token de API' });
    }
    // Solo un admin puede ascender a propietario; un propietario mantiene el rol como mucho a miembro.
    const callerIsAdmin = me.role === 'admin';
    const requestedRole = callerIsAdmin ? body.role : body.role ? 'member' : undefined;
    const nextRole = requestedRole ?? (target.role as 'owner' | 'member');
    if (body.projectIds && nextRole === 'member') {
      const check = projectsBelongToWorkspace(body.projectIds, id);
      if (!check.ok) return reply.code(400).send({ error: 'Solo es posible asignar proyectos de esta cuenta' });
    }

    // El hash (scrypt) se calcula antes, en el pool de hilos: la transacción de
    // SQLite es síncrona y calcularlo dentro bloquearía el bucle de eventos.
    const passwordHash = body.password ? await hashPasswordAsync(body.password) : null;
    transaction(() => {
      if (requestedRole && requestedRole !== target.role) updateUserRole(userId, requestedRole);
      // Un propietario no tiene asignaciones de proyecto; un miembro sí.
      if (nextRole === 'owner') setUserProjects(userId, []);
      else if (body.projectIds) setUserProjects(userId, body.projectIds);
      if (passwordHash) updateUserPassword(userId, passwordHash);
    });
    audit(req, 'workspace_member_updated', { type: 'user', id: userId, detail: `${target.email} en ${ws.name}` });
    if (passwordHash) {
      // Otra persona restablece la contraseña: fuera también sus tokens y llaves
      // de acceso, que el cambio de contraseña por sí solo no tocaba.
      const revocadas = revocarCredencialesDeUsuario(userId);
      audit(req, 'user_credentials_revoked', {
        type: 'user',
        id: userId,
        detail: `${target.email}: ${revocadas.tokens} tokens, ${revocadas.llaves} llaves de acceso y ${revocadas.codigos} códigos de recuperación`,
      });
    }
    // Igual que en Usuarios: con otra contraseña u otro rol, las sesiones del correo
    // abiertas con la cuenta no pueden seguir.
    if ((passwordHash && target.id !== me.id) || (requestedRole && requestedRole !== target.role)) {
      void cerrarSesionesDeCorreo(target.email);
    }
    return { member: publicMember(getUser(userId)!) };
  });

  app.delete('/api/workspaces/:id/members/:userId', async (req, reply) => {
    const { id, userId } = req.params as { id: string; userId: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    if (!autoservicioEquipo(req, reply)) return reply;
    const target = getUser(userId);
    if (!target || target.workspace_id !== id || target.role === 'admin') {
      return reply.code(404).send({ error: 'Usuario no encontrado en esta cuenta' });
    }
    const me = currentUser(req)!;
    // Como en Usuarios. Una cuenta sin propietario se lo da a quien acepte su siguiente presupuesto.
    if (conToken(req) && me.role === 'admin') return exigeSesion(reply, 'Eliminar a un usuario de una cuenta');
    if (target.id === me.id) return reply.code(400).send({ error: 'No es posible eliminar tu propia cuenta' });
    if (me.role !== 'admin' && target.role === 'owner') {
      return reply.code(403).send({ error: 'Solo un administrador puede eliminar a otro propietario.' });
    }
    deleteUser(userId);
    void cerrarSesionesDeCorreo(target.email);
    audit(req, 'workspace_member_deleted', { type: 'user', id: userId, detail: `${target.email} de ${ws.name}` });
    return { ok: true };
  });

  // Enlace para crear o restablecer la contraseña: llega por correo a la persona,
  // nunca a quien lo pide (si no, un propietario podría quedarse con la cuenta
  // de un miembro sin que este lo sepa).
  app.post(
    '/api/workspaces/:id/members/:userId/password-link',
    { preHandler: requireManager },
    async (req, reply) => {
      const { id, userId } = req.params as { id: string; userId: string };
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada', code: 'not_found' });
      if (!assertWorkspaceAccess(req, reply, id)) return reply;
      const target = getUser(userId);
      if (!target || target.workspace_id !== id || target.role === 'admin') {
        return reply.code(404).send({ error: 'Usuario no encontrado en esta cuenta', code: 'member_not_found' });
      }
      const me = currentUser(req)!;
      if (me.role !== 'admin' && target.role === 'owner' && target.id !== me.id) {
        return reply.code(403).send({ error: 'Solo un administrador puede gestionar a otro propietario.', code: 'forbidden' });
      }
      // Para uno mismo, siempre (como en el Área de clientes); para otra persona, con el autoservicio del equipo.
      if (target.id !== me.id && !autoservicioEquipo(req, reply)) return reply;
      if (!(await dentroDelLimite(req, reply, limiteEnlacesPersona))) return reply;
      try {
        const r = await sendPasswordLink(target, 'reset', me.id);
        audit(req, 'password_link_sent', { type: 'user', id: target.id, detail: `${target.email}${r.sent ? '' : ' (no enviado)'}` });
        return { ok: true, sent: r.sent };
      } catch (err) {
        if (err instanceof PasswordLinkError) return reply.code(err.status).send({ error: err.message, code: err.code });
        throw err;
      }
    },
  );
}
