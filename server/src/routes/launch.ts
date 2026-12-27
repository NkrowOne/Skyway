/**
 * Lanzar un cliente desde un único sitio y ver qué tiene:
 *
 * - `GET /api/launch/options` y `POST /api/launch`: elegir productos del
 *   catálogo para una cuenta nueva o existente y crear el presupuesto que lo
 *   recoge (borrador, enviado o «Activar ya»). Activar ya es aceptarlo en
 *   nombre del cliente (`adminAcceptQuote`): la factura, las cuotas y los
 *   trabajos de aprovisionamiento salen por el mismo camino que si lo aceptara
 *   él. Todo cambio de servicio deja su presupuesto.
 * - `GET /api/provision/jobs` y sus acciones: seguimiento de lo que se activa.
 * - `GET /api/workspaces/:id/services`: «qué tiene» la cuenta (también para su
 *   propietario, sin nada interno).
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertWorkspaceAccess, currentUser, requireAdmin, requireAuth } from '../auth';
import { conToken } from '../sinsesion';
import { audit } from '../audit';
import { accountBudgetCents, accountSpendCentsCycle, getAiAccountDefaults, getProviderApiKey } from '../aigateway';
import { canSendMail, portalPublicUrl } from '../brandmail';
import { ClientAccountError } from '../clientaccounts';
import { getBillingProfile } from '../company';
import { esDireccionReservada } from '../cuentacorreo';
import {
  countLiveWorkspaceApiKeys,
  getPlan,
  getProduct,
  getWorkspace,
  listPlans,
  listProducts,
  listSubscriptions,
  listTiers,
  listWorkspaceUsers,
  negocioAll,
} from '../db';
import { MailwayError, PORTAL_MAILWAY_TIMEOUT_MS, getClientByRefWithin, getSummary, mailwayConfigured, workspaceExternalRef } from '../mailway';
import { listMailPlansWithin } from '../mailwayplanes';
import {
  ProvisionError,
  cancelProvisionJob,
  countPendingProvisionJobs,
  getProvisionJob,
  listProvisionJobs,
  provisionJobView,
  retryProvisionJob,
} from '../provision';
import { effectiveQuota, workspaceAllocation, workspacePlan } from '../quota';
import {
  QuoteError,
  QuoteInput,
  QuoteLineInput,
  QuoteRow,
  adminAcceptQuote,
  createQuote,
  getQuote,
  getQuoteSettings,
  quoteAdminView,
  quotePublicUrl,
  sendQuote,
} from '../quotes';
import { ProductRow, WorkspaceRow } from '../types';
import { VISIBLE_NAME_RE } from '../util';
import { publicProduct } from './products';
import { exigeDuenoOSesion, negocioErrorHandler, parseBody, quoteLineSchema } from './quotes';

const NO_CONTROL = 'No puede contener saltos de línea ni caracteres de control.';
const unaLinea = (max: number, min = 0) => z.string().trim().min(min).max(max).regex(VISIBLE_NAME_RE, NO_CONTROL);
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

// ---------------------------------------------------------------------------
// Del catálogo a las líneas del presupuesto (lo usan también solicitudes y portal)
// ---------------------------------------------------------------------------

export interface CatalogItem {
  productId: string;
  qty: number;
  unitCents?: number;
  label?: string;
  description?: string;
}

/** Productos que se pueden presupuestar a precio fijo: pago único o cuota. */
export function quotableProduct(p: ProductRow | undefined): p is ProductRow {
  return !!p && !p.archived && !!p.active && (p.billing_model === 'flat_one_off' || p.billing_model === 'subscription');
}

/** Periodicidad de la línea según el producto. */
export function productPeriod(p: ProductRow): 'once' | 'monthly' | 'yearly' {
  if (p.billing_model !== 'subscription') return 'once';
  return p.interval === 'yearly' ? 'yearly' : 'monthly';
}

/** La misma periodicidad, con el nombre que usa la API del portal para un pago único. */
export function productInterval(p: ProductRow): 'one_off' | 'monthly' | 'yearly' {
  const period = productPeriod(p);
  return period === 'once' ? 'one_off' : period;
}

/**
 * Líneas del presupuesto con el texto, el precio, el IVA (lo resuelve
 * `normalizeLines` desde el producto) y la periodicidad del catálogo, salvo lo
 * que se sobrescriba. Lanza `QuoteError` 400 con el campo de cada producto que
 * no vale (`items.N.productId`). Con `portalOnly`, solo lo que se ofrece en el
 * Área de clientes y, si se indica, el producto `tambien`.
 */
export function catalogQuoteLines(items: CatalogItem[], opts: { currency: string; portalOnly?: boolean; tambien?: string; field?: string }): QuoteLineInput[] {
  const errors: Record<string, string> = {};
  const field = opts.field ?? 'items';
  const out: QuoteLineInput[] = [];
  items.forEach((it, i) => {
    const p = getProduct(it.productId);
    if (!quotableProduct(p) || (opts.portalOnly && !p.portal_offer && p.id !== opts.tambien)) {
      errors[`${field}.${i}.productId`] = opts.portalOnly ? 'Ese producto no se ofrece en el Área de clientes.' : 'El producto no existe, no está activo o no tiene un precio fijo.';
      return;
    }
    if (p.currency.toUpperCase() !== opts.currency.toUpperCase()) {
      errors[`${field}.${i}.productId`] = `El producto está en ${p.currency} y el presupuesto en ${opts.currency}.`;
      return;
    }
    const line: QuoteLineInput = {
      label: (it.label?.trim() || p.name).slice(0, 160),
      qty: it.qty,
      unitCents: it.unitCents ?? p.price_cents,
      period: productPeriod(p),
      productId: p.id,
    };
    const desc = it.description !== undefined ? it.description : p.description;
    if (desc?.trim()) line.description = desc.trim().slice(0, 600);
    out.push(line);
  });
  if (Object.keys(errors).length > 0) throw new QuoteError(400, 'validation', 'Revisa los productos elegidos.', errors);
  return out;
}

/** Moneda en la que factura la cuenta (o el emisor, si es un cliente nuevo). */
export function accountCurrency(ws: WorkspaceRow | undefined): string {
  const plan = ws?.plan_id ? getPlan(ws.plan_id) : undefined;
  return (plan?.currency ?? getBillingProfile().currency).toUpperCase();
}

/** Correo al que se manda lo de la cuenta: el de facturación o el de su propietario. */
export function workspaceContactEmail(ws: WorkspaceRow): string {
  const billing = (ws.billing_email ?? '').trim().toLowerCase();
  if (EMAIL_RE.test(billing)) return billing;
  return listWorkspaceUsers(ws.id).find((u) => u.role === 'owner')?.email ?? '';
}

/** Datos del cliente de un presupuesto para una cuenta que ya existe. */
export function customerFromWorkspace(ws: WorkspaceRow, email?: string): Pick<QuoteInput, 'workspaceId' | 'customerName' | 'contactName' | 'email' | 'phone' | 'taxId' | 'address' | 'country'> {
  return {
    workspaceId: ws.id,
    customerName: ws.name.slice(0, 160),
    contactName: (ws.contact_name ?? '').slice(0, 120),
    email: email || workspaceContactEmail(ws),
    phone: (ws.contact_phone ?? '').slice(0, 40),
    taxId: (ws.billing_tax_id ?? '').slice(0, 40),
    address: (ws.billing_address ?? '').slice(0, 400),
    country: ws.billing_country || 'ES',
  };
}

// ---------------------------------------------------------------------------
// «Qué tiene» la cuenta
// ---------------------------------------------------------------------------

type ServicesMail = { configured: boolean; clientId: string | null; plan: string | null; mailboxes: number; maxMailboxes: number; domains: number; error?: string };

/** Lo que ve un propietario si el correo falla: el detalle de Mailway puede llevar su dirección interna. */
const MAIL_NO_RESPONDE = 'El servicio de correo no responde en este momento.';

async function servicesMail(ws: WorkspaceRow, isAdmin: boolean): Promise<ServicesMail> {
  const vacio: ServicesMail = { configured: mailwayConfigured(), clientId: null, plan: null, mailboxes: 0, maxMailboxes: 0, domains: 0 };
  if (!vacio.configured) return vacio;
  try {
    const client = await getClientByRefWithin(workspaceExternalRef(ws.id), PORTAL_MAILWAY_TIMEOUT_MS);
    if (!client) return vacio;
    const s = await getSummary(client.id, { timeoutMs: PORTAL_MAILWAY_TIMEOUT_MS });
    return {
      configured: true,
      clientId: client.id,
      plan: s.plan?.name ?? null,
      mailboxes: s.mailboxes.filter((m) => !esDireccionReservada(m.email)).length,
      maxMailboxes: s.plan?.maxMailboxes ?? 0,
      domains: s.domains.length,
    };
  } catch (err) {
    // Solo la administración ve el detalle (un plazo agotado incluye la dirección interna de Mailway).
    if (!isAdmin) return { ...vacio, error: MAIL_NO_RESPONDE };
    return { ...vacio, error: err instanceof MailwayError ? err.message : 'No se ha podido consultar el correo.' };
  }
}

export async function workspaceServices(ws: WorkspaceRow, isAdmin: boolean) {
  const plan = workspacePlan(ws);
  const asignado = ws.plan_id ? getPlan(ws.plan_id) : undefined;
  const quota = effectiveQuota(ws, plan);
  const alloc = workspaceAllocation(ws.id);
  const ahora = Date.now();
  const subscriptions = listSubscriptions(ws.id)
    .filter((s) => s.status !== 'cancelled')
    .map((s) => {
      const p = getProduct(s.product_id);
      return {
        id: s.id,
        name: p?.name ?? 'Cuota',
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
  // Ingreso mensual recurrente: cuotas activas (las anuales, a doceavos) y el plan con precio.
  // Una cuota con la primera aplazada no cuenta hasta que empieza a cobrarse.
  let mrr = subscriptions
    .filter((s) => s.status === 'active' && s.firstChargeAt === null)
    .reduce((sum, s) => sum + (s.interval === 'yearly' ? Math.round((s.qty * s.unitCents) / 12) : Math.round(s.qty * s.unitCents)), 0);
  if (asignado && asignado.price_cents > 0) mrr += asignado.interval === 'yearly' ? Math.round(asignado.price_cents / 12) : asignado.price_cents;
  if (ws.billing_exempt) mrr = 0;
  const estados = isAdmin ? ['draft', 'sent', 'changes_requested'] : ['sent', 'changes_requested'];
  const openQuotes = negocioAll<Pick<QuoteRow, 'id' | 'number' | 'title' | 'status'>>(
    `SELECT id, number, title, status FROM quotes WHERE workspace_id = ? AND status IN (${estados.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT 20`,
    ws.id,
    ...estados,
  );
  return {
    account: { id: ws.id, name: ws.name, status: ws.status, planId: ws.plan_id, planName: asignado?.name ?? null },
    quota,
    usage: { projects: alloc.projects, services: alloc.services, members: alloc.members, cpuCores: alloc.cpuCores, memoryMb: alloc.memoryMb, diskMb: alloc.diskMb },
    subscriptions,
    mrrCents: mrr,
    currency: accountCurrency(ws),
    mail: await servicesMail(ws, isAdmin),
    ai: {
      enabled: !!ws.ai_enabled,
      budgetCentsMonth: accountBudgetCents(ws),
      // Precio de venta: el coste del proveedor no sale de aquí.
      spendCentsCycle: accountSpendCentsCycle(ws),
      liveKeys: countLiveWorkspaceApiKeys(ws.id),
      maxKeys: getAiAccountDefaults().maxKeys,
    },
    openQuotes,
    pendingJobs: countPendingProvisionJobs(ws.id),
  };
}

// ---------------------------------------------------------------------------
// Esquemas
// ---------------------------------------------------------------------------

const qtySchema = z.coerce
  .number()
  .positive('La cantidad debe ser mayor que cero.')
  .max(1_000_000)
  .refine((n) => Math.abs(Math.round(n * 1000) - n * 1000) < 1e-6, 'La cantidad admite 3 decimales como máximo.');

const launchItemSchema = z.object({
  productId: z.string().trim().min(1).max(60),
  qty: qtySchema,
  unitCents: z.coerce.number().int().min(0).max(100_000_00).optional(),
  label: unaLinea(160, 1).optional(),
  description: z.string().max(600).optional(),
});

const pct = z.coerce.number().min(0).max(100);

const launchSchema = z.object({
  workspaceId: z.string().trim().min(1).max(60).optional(),
  customer: z
    .object({
      name: unaLinea(160, 1),
      contactName: unaLinea(120).optional(),
      email: z.string().trim().toLowerCase().email('El correo electrónico no es válido.').max(200),
      phone: unaLinea(40).optional(),
      taxId: unaLinea(40).optional(),
      address: z.string().max(400).optional(),
      country: z.string().trim().length(2).toUpperCase().optional(),
    })
    .optional(),
  title: unaLinea(160, 1).optional(),
  intro: z.string().max(4000).optional(),
  terms: z.string().max(8000).optional(),
  notesInternal: z.string().max(4000).optional(),
  items: z.array(launchItemSchema).max(50).default([]),
  extraLines: z.array(quoteLineSchema).max(50).optional(),
  discountPct: pct.optional(),
  depositPct: pct.optional(),
  recurringStart: z.enum(['on_payment', 'on_accept', 'manual']).optional(),
  validUntil: z.coerce.number().int().positive().nullable().optional(),
  planId: z.string().trim().max(60).nullable().optional(),
  mode: z.enum(['draft', 'send', 'activate']),
  acceptedBy: unaLinea(120).optional(),
  note: z.string().max(2000).optional(),
});

const jobsQuerySchema = z.object({
  workspaceId: z.string().trim().max(60).optional(),
  quoteId: z.string().trim().max(60).optional(),
  status: z.enum(['pending', 'done', 'failed', 'cancelled']).optional().or(z.literal('').transform(() => undefined)),
});

function asQuoteError(err: unknown): unknown {
  if (err instanceof ProvisionError) return new QuoteError(err.status, err.code, err.message);
  return err;
}

function actorOf(req: FastifyRequest): string {
  const u = currentUser(req);
  return u ? `admin:${u.email}` : 'admin';
}

// ---------------------------------------------------------------------------
// Rutas
// ---------------------------------------------------------------------------

export async function launchRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.setErrorHandler(negocioErrorHandler);

  // «Qué tiene» la cuenta: administración y su propietario.
  app.get('/api/workspaces/:id/services', async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    const ws = getWorkspace(id);
    if (!ws) throw new QuoteError(404, 'workspace_not_found', 'La cuenta no existe.');
    return workspaceServices(ws, currentUser(req)?.role === 'admin');
  });

  app.get('/api/provision/jobs', { preHandler: requireAdmin }, async (req) => {
    const qs = parseBody(jobsQuerySchema, req.query);
    return { jobs: listProvisionJobs({ workspaceId: qs.workspaceId || undefined, quoteId: qs.quoteId || undefined, status: qs.status }).map(provisionJobView) };
  });

  app.post('/api/provision/jobs/:id/retry', { preHandler: requireAdmin }, async (req) => {
    const { id } = req.params as { id: string };
    try {
      const job = await retryProvisionJob(id);
      audit(req, 'provision_job_retried', { type: 'workspace', id: job.workspace_id, detail: `${job.kind} · ${job.status}` });
      return { job: provisionJobView(job) };
    } catch (err) {
      throw asQuoteError(err);
    }
  });

  app.post('/api/provision/jobs/:id/cancel', { preHandler: requireAdmin }, async (req) => {
    const { id } = req.params as { id: string };
    try {
      const antes = getProvisionJob(id);
      const job = await cancelProvisionJob(id);
      if (antes?.status !== 'cancelled') audit(req, 'provision_job_cancelled', { type: 'workspace', id: job.workspace_id, detail: job.kind });
      return { job: provisionJobView(job) };
    } catch (err) {
      throw asQuoteError(err);
    }
  });

  app.get('/api/launch/options', { preHandler: requireAdmin }, async () => {
    const settings = getQuoteSettings();
    let mail: { configured: boolean; plans: { id: string; name: string; maxMailboxes: number; maxDomains: number }[]; error?: string } = {
      configured: mailwayConfigured(),
      plans: [],
    };
    if (mail.configured) {
      try {
        const plans = await listMailPlansWithin(PORTAL_MAILWAY_TIMEOUT_MS);
        mail = { configured: true, plans: plans.map((p) => ({ id: p.id, name: p.name, maxMailboxes: p.maxMailboxes, maxDomains: p.maxDomains })) };
      } catch (err) {
        mail = { configured: true, plans: [], error: err instanceof MailwayError ? err.message : 'No se ha podido consultar Mailway.' };
      }
    }
    return {
      products: listProducts(false)
        .filter((p) => p.active)
        .map((p) => publicProduct(p, listTiers(p.id))),
      plans: listPlans(false).map((p) => ({ id: p.id, name: p.name, priceCents: p.price_cents, currency: p.currency, interval: p.interval, isDefault: !!p.is_default })),
      mail,
      ai: { geminiConfigured: !!getProviderApiKey('gemini'), anthropicConfigured: !!getProviderApiKey('anthropic'), openaiConfigured: !!getProviderApiKey('openai') },
      quoteDefaults: { validDays: settings.validDays, intro: settings.defaultIntro, terms: settings.defaultTerms, recurringStart: settings.defaultStart },
      canSendMail: canSendMail(),
      portalUrl: portalPublicUrl() || null,
    };
  });

  app.post('/api/launch', { preHandler: requireAdmin }, async (req) => {
    const body = parseBody(launchSchema, req.body);
    if (!!body.workspaceId === !!body.customer) {
      throw new QuoteError(400, 'validation', 'Indica una cuenta existente o los datos de un cliente nuevo (uno de los dos).', {
        workspaceId: 'Indica la cuenta o el cliente nuevo.',
      });
    }
    if (body.items.length + (body.extraLines?.length ?? 0) === 0) {
      throw new QuoteError(400, 'validation', 'Añade al menos una línea.', { items: 'Añade al menos un producto o una línea.' });
    }
    const ws = body.workspaceId ? getWorkspace(body.workspaceId) : undefined;
    if (body.workspaceId && !ws) throw new QuoteError(400, 'validation', 'La cuenta no existe.', { workspaceId: 'La cuenta no existe.' });
    exigeDuenoOSesion(req, ws?.id);
    const currency = accountCurrency(ws);
    const lines = [...catalogQuoteLines(body.items, { currency }), ...((body.extraLines ?? []) as QuoteLineInput[])];
    const cliente = ws
      ? customerFromWorkspace(ws)
      : {
          workspaceId: null,
          customerName: body.customer!.name,
          contactName: body.customer!.contactName ?? '',
          email: body.customer!.email,
          phone: body.customer!.phone ?? '',
          taxId: body.customer!.taxId ?? '',
          address: body.customer!.address ?? '',
          country: body.customer!.country,
        };
    if (body.mode !== 'draft' && !EMAIL_RE.test(cliente.email ?? '')) {
      throw new QuoteError(400, 'validation', 'La cuenta no tiene un correo electrónico al que enviar el presupuesto.', {
        workspaceId: 'Añade el correo de facturación de la cuenta.',
      });
    }
    const settings = getQuoteSettings();
    const user = currentUser(req);
    const actor = actorOf(req);
    const q = createQuote(
      {
        ...cliente,
        title: body.title ?? (ws ? 'Ampliación de servicios' : 'Alta de servicios'),
        intro: body.intro ?? settings.defaultIntro,
        terms: body.terms ?? settings.defaultTerms,
        notesInternal: body.notesInternal ?? '',
        lines,
        discountPct: body.discountPct,
        depositPct: body.depositPct,
        // «Activar ya» es la administración diciendo «ahora»: no espera al cobro.
        // Solo `manual` se respeta (se da por aceptado y se inicia después a mano).
        recurringStart: body.mode === 'activate' ? (body.recurringStart === 'manual' ? 'manual' : 'on_accept') : body.recurringStart,
        planId: body.planId ?? null,
        validUntil: body.validUntil ?? null,
        currency,
      },
      actor,
      user?.id ?? null,
    );
    const warnings: string[] = [];
    let sent = false;
    let accepted = false;
    let account: { created: boolean; accessEmailSent: boolean } | null = null;
    if (body.mode === 'send') {
      try {
        const r = await sendQuote(q, { sendEmail: true, persona: !conToken(req) }, actor);
        sent = r.emailed;
        if (!r.emailed) warnings.push(`El presupuesto está listo, pero no se ha enviado por correo: ${r.emailError ?? 'no hay correo configurado.'} Copia el enlace y envíaselo al cliente.`);
      } catch (err) {
        if (!(err instanceof QuoteError)) throw err;
        warnings.push(`El presupuesto ha quedado en borrador: ${err.message}`);
      }
    } else if (body.mode === 'activate') {
      try {
        // Se congela la versión sin mandar el presupuesto: el cliente recibe la
        // confirmación de la aceptación y, después, el aviso de servicios activos.
        const r = await sendQuote(q, { sendEmail: false, persona: !conToken(req) }, actor);
        const a = adminAcceptQuote(r.quote, { name: body.acceptedBy, note: body.note }, user?.id ?? null, req.ip);
        accepted = true;
        account = a.account;
      } catch (err) {
        if (!(err instanceof QuoteError) && !(err instanceof ClientAccountError)) throw err;
        warnings.push(`El presupuesto se ha creado, pero no se ha podido activar: ${err.message}`);
      }
    }
    const final = getQuote(q.id)!;
    audit(req, 'launch_created', { type: 'quote', id: final.id, detail: `${final.number} · ${body.mode}${ws ? ` · cuenta ${ws.name}` : ' · cliente nuevo'}` });
    return {
      quote: quoteAdminView(final),
      url: final.version > 0 ? quotePublicUrl(final) : null,
      sent,
      accepted,
      account,
      warnings,
    };
  });
}
