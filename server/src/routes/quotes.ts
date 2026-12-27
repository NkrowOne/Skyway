/**
 * API de administración de presupuestos (`/api/quotes/*`). Solo administrador.
 * Los errores van siempre como `{ error, code }` (y `errors` por campo en las
 * validaciones), que es lo que esperan la web y los agentes.
 */
import { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import { currentUser, requireAdmin, requireAuth } from '../auth';
import { evidenciaDelPanel } from '../evidencia';
import { audit } from '../audit';
import { anotarRebaja, cobroAMano } from '../avisoprecios';
import { ClientAccountError } from '../clientaccounts';
import { daAccesoAjeno } from '../borradosintoken';
import { avisarSinSesion, conToken, diferencias } from '../sinsesion';
import {
  QuoteError,
  QuoteInput,
  QuoteRow,
  activateRecurring,
  adminAcceptQuote,
  cancelQuote,
  computeQuoteTotals,
  createBalanceInvoice,
  createQuote,
  deleteQuote,
  duplicateQuote,
  getQuote,
  getQuoteSettings,
  linesWithAmounts,
  listQuoteEvents,
  listQuoteVersions,
  listQuotes,
  markQuotePaid,
  normalizeLines,
  quoteAdminView,
  quoteFilename,
  quotePdf,
  quotePublicUrl,
  quoteStatusCounts,
  quoteSummary,
  saveQuoteSettings,
  sendQuote,
  updateQuote,
} from '../quotes';
import { VISIBLE_NAME_RE } from '../util';
import { paidAtError } from './billing';

const MONEY = 100_000_00;
const NO_CONTROL = 'No puede contener saltos de línea ni caracteres de control.';

const unaLinea = (max: number, min = 0) => z.string().trim().min(min).max(max).regex(VISIBLE_NAME_RE, NO_CONTROL);
const textoLibre = (max: number) => z.string().max(max);

/** Cantidad positiva con 3 decimales como mucho (lo que admite una línea de factura sin perder precisión). */
const qtySchema = z.coerce
  .number()
  .positive('La cantidad debe ser mayor que cero.')
  .max(1_000_000)
  .refine((n) => Math.abs(Math.round(n * 1000) - n * 1000) < 1e-6, 'La cantidad admite 3 decimales como máximo.');

export const quoteLineSchema = z.object({
  id: z.string().trim().max(40).optional(),
  label: unaLinea(160, 1),
  description: textoLibre(600).optional(),
  qty: qtySchema,
  unitCents: z.coerce.number().int().min(0).max(MONEY),
  taxRate: z.coerce.number().min(0).max(100).optional(),
  period: z.enum(['once', 'monthly', 'yearly']).default('once'),
  productId: z.string().trim().max(60).nullable().optional(),
});

const pct = z.coerce.number().min(0).max(100);
const emailOVacio = z.union([z.string().trim().toLowerCase().email('El correo electrónico no es válido.').max(200), z.literal('')]);

/** https, con un dominio de verdad y sin usuario ni contraseña: el cliente la abre desde su presupuesto. */
function esUrlPublica(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password && /^[a-z\d-]+(\.[a-z\d-]+)*\.[a-z][a-z\d-]+$/i.test(u.hostname);
  } catch {
    return false;
  }
}

const quoteInputSchema = z.object({
  workspaceId: z.string().trim().max(60).nullable().optional(),
  requestId: z.string().trim().max(60).nullable().optional(),
  customerName: unaLinea(160, 1),
  contactName: unaLinea(120).optional(),
  email: emailOVacio.optional(),
  phone: unaLinea(40).optional(),
  taxId: unaLinea(40).optional(),
  address: textoLibre(400).optional(),
  country: z.string().trim().length(2).toUpperCase().optional(),
  title: unaLinea(160, 1),
  intro: textoLibre(4000).optional(),
  terms: textoLibre(8000).optional(),
  notesInternal: textoLibre(4000).optional(),
  lines: z.array(quoteLineSchema).max(100).default([]),
  discountPct: pct.optional(),
  depositPct: pct.optional(),
  recurringStart: z.enum(['on_payment', 'on_accept', 'manual']).optional(),
  planId: z.string().trim().max(60).nullable().optional(),
  validUntil: z.coerce.number().int().positive().nullable().optional(),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  // Slug de la maqueta (`maqueta-<slug>` en Skyway) que pasa a ser la web del cliente al cobrar.
  propuestaSlug: z.string().trim().max(63).regex(/^[a-z0-9-]+$/, 'Solo minúsculas, cifras y guiones.').nullable().optional(),
  // Vista previa de la web, que se enseña al cliente con el presupuesto.
  previewUrl: z.union([z.literal('').transform(() => null), z.string().trim().max(300).refine(esUrlPublica, 'Indica una dirección que empiece por https://.')]).nullable().optional(),
});

// Un PATCH no aplica los valores por defecto de un alta a los campos que faltan.
const quotePatchSchema = quoteInputSchema.extend({
  lines: quoteInputSchema.shape.lines.removeDefault(),
}).partial();

const settingsSchema = z.object({
  validDays: z.coerce.number().int().min(1).max(365).optional(),
  defaultIntro: textoLibre(4000).optional(),
  defaultTerms: textoLibre(8000).optional(),
  mailOnlyTerms: textoLibre(8000).optional(),
  mailDomainTerms: textoLibre(8000).optional(),
  mailTransferTerms: textoLibre(8000).optional(),
  domainTerms: textoLibre(8000).optional(),
  transferTerms: textoLibre(8000).optional(),
  onAccept: z.enum(['draft', 'issue', 'none']).optional(),
  reminderDays: z.coerce.number().int().min(0).max(60).optional(),
  defaultStart: z.enum(['on_payment', 'on_accept', 'manual']).optional(),
  paymentReminderDays: z.coerce.number().int().min(0).max(60).optional(),
  cancelUnpaidDays: z.coerce.number().int().min(0).max(365).optional(),
  notifyEmail: emailOVacio.optional(),
  autoQuoteUpgrades: z.boolean().optional(),
  acuseSolicitudes: z.boolean().optional(),
});

/** Ver `daAccesoAjeno`: también lo usan «Lanzar» y las solicitudes. */
export function exigeDuenoOSesion(req: FastifyRequest, workspaceId: string | null | undefined): void {
  if (daAccesoAjeno(req, workspaceId)) {
    throw new QuoteError(403, 'session_required', 'Esa cuenta no tiene propietario y, al aceptar el presupuesto, su correo recibiría acceso. Exige la sesión del navegador, no un token de API.');
  }
}

/** Errores de zod por campo (`lines.0.label` → mensaje). */
export function zodFieldErrors(err: ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of err.issues) {
    const k = i.path.join('.') || '_';
    if (!out[k]) out[k] = i.message;
  }
  return out;
}

export function parseBody<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new QuoteError(400, 'validation', 'Revisa los datos enviados.', zodFieldErrors(r.error));
  return r.data;
}

/**
 * Manejador de errores de las rutas de negocio: `QuoteError` y validaciones a
 * `{ error, code }`; el resto, como el manejador general (sin tripas del servidor).
 */
export function negocioErrorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply): FastifyReply {
  if (err instanceof QuoteError) {
    return reply.code(err.status).send({ error: err.message, code: err.code, ...(err.errors ? { errors: err.errors } : {}) });
  }
  if (err instanceof ClientAccountError) return reply.code(409).send({ error: err.message, code: err.code });
  if (err instanceof ZodError) return reply.code(400).send({ error: 'Revisa los datos enviados.', code: 'validation', errors: zodFieldErrors(err) });
  const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
  if (status >= 500) req.log.error(err);
  return reply.code(status).send({ error: status >= 500 ? 'Error interno' : err.message || 'Error', code: status >= 500 ? 'internal' : 'bad_request' });
}

function actorOf(req: FastifyRequest): string {
  const u = currentUser(req);
  return u ? `admin:${u.email}` : 'admin';
}

function load(id: string): QuoteRow {
  const q = getQuote(id);
  if (!q) throw new QuoteError(404, 'quote_not_found', 'El presupuesto no existe.');
  return q;
}

function detalle(q: QuoteRow) {
  return { quote: quoteAdminView(q), events: listQuoteEvents(q.id), versions: listQuoteVersions(q.id), url: q.version > 0 ? quotePublicUrl(q) : null };
}

export async function quoteRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireAdmin);
  app.setErrorHandler(negocioErrorHandler);

  app.get('/api/quotes', async (req) => {
    const qs = parseBody(
      z.object({
        status: z.enum(['draft', 'sent', 'changes_requested', 'accepted', 'rejected', 'expired', 'cancelled']).optional().or(z.literal('').transform(() => undefined)),
        workspaceId: z.string().trim().max(60).optional(),
        q: z.string().trim().max(120).optional(),
      }),
      req.query,
    );
    return {
      quotes: listQuotes({ status: qs.status, workspaceId: qs.workspaceId || undefined, q: qs.q || undefined }).map(quoteSummary),
      counts: quoteStatusCounts(qs.workspaceId || undefined),
    };
  });

  // Totales mientras se edita: nunca se calculan en el navegador.
  app.post('/api/quotes/preview', async (req) => {
    const body = parseBody(
      z.object({ lines: z.array(quoteLineSchema).max(100).default([]), discountPct: pct.optional(), depositPct: pct.optional() }),
      req.body,
    );
    const lines = normalizeLines(body.lines);
    return { totals: computeQuoteTotals(lines, body.discountPct ?? 0, body.depositPct ?? 100), lines: linesWithAmounts(lines) };
  });

  app.get('/api/quotes/settings', async () => getQuoteSettings());

  app.put('/api/quotes/settings', async (req) => {
    const body = parseBody(settingsSchema, req.body);
    const antes = getQuoteSettings();
    const s = saveQuoteSettings(body);
    avisarSinSesion(req, 'Ajustes de presupuestos cambiados sin una sesión', diferencias(antes, s));
    audit(req, 'quote_settings_updated', { type: 'settings', id: 'quotes', detail: `onAccept=${s.onAccept} · inicio=${s.defaultStart} · autoQuoteUpgrades=${s.autoQuoteUpgrades} · acuseSolicitudes=${s.acuseSolicitudes}` });
    return s;
  });

  app.post('/api/quotes', async (req, reply) => {
    const body = parseBody(quoteInputSchema, req.body) as QuoteInput;
    exigeDuenoOSesion(req, body.workspaceId);
    const q = createQuote(body, actorOf(req), currentUser(req)?.id ?? null);
    audit(req, 'quote_created', { type: 'quote', id: q.id, detail: `${q.number} · ${q.customer_name}` });
    reply.code(201);
    return { quote: quoteAdminView(q) };
  });

  app.get('/api/quotes/:id', async (req) => detalle(load((req.params as { id: string }).id)));

  app.patch('/api/quotes/:id', async (req) => {
    const q = load((req.params as { id: string }).id);
    const body = parseBody(quotePatchSchema, req.body) as Partial<QuoteInput>;
    if (body.workspaceId !== undefined || body.email !== undefined) exigeDuenoOSesion(req, body.workspaceId === undefined ? q.workspace_id : body.workspaceId);
    const r = updateQuote(q, body, actorOf(req));
    audit(req, 'quote_updated', { type: 'quote', id: q.id, detail: q.number });
    return { quote: quoteAdminView(r) };
  });

  app.post('/api/quotes/:id/send', async (req) => {
    const q = load((req.params as { id: string }).id);
    const body = parseBody(
      z.object({ sendEmail: z.boolean().optional(), message: textoLibre(2000).optional(), validDays: z.coerce.number().int().min(1).max(365).optional() }),
      req.body,
    );
    exigeDuenoOSesion(req, q.workspace_id);
    const r = await sendQuote(q, { ...body, persona: !conToken(req) }, actorOf(req));
    audit(req, 'quote_sent', { type: 'quote', id: q.id, detail: `${q.number} v${r.quote.version}${r.emailed ? ' · correo enviado' : ''}` });
    return { quote: quoteAdminView(r.quote), url: r.url, emailed: r.emailed, ...(r.emailError ? { emailError: r.emailError } : {}) };
  });

  app.post('/api/quotes/:id/duplicate', async (req, reply) => {
    const q = load((req.params as { id: string }).id);
    const copia = duplicateQuote(q, actorOf(req), currentUser(req)?.id ?? null);
    audit(req, 'quote_duplicated', { type: 'quote', id: copia.id, detail: `${q.number} → ${copia.number}` });
    reply.code(201);
    return { quote: quoteAdminView(copia) };
  });

  app.post('/api/quotes/:id/cancel', async (req) => {
    const q = load((req.params as { id: string }).id);
    const r = cancelQuote(q, actorOf(req));
    audit(req, 'quote_cancelled', { type: 'quote', id: q.id, detail: q.number });
    return { quote: quoteAdminView(r) };
  });

  app.delete('/api/quotes/:id', async (req) => {
    const q = load((req.params as { id: string }).id);
    deleteQuote(q);
    audit(req, 'quote_deleted', { type: 'quote', id: q.id, detail: q.number });
    return { ok: true };
  });

  app.post('/api/quotes/:id/accept', async (req) => {
    const q = load((req.params as { id: string }).id);
    const body = parseBody(z.object({ name: unaLinea(120).optional(), note: textoLibre(2000).optional() }), req.body);
    exigeDuenoOSesion(req, q.workspace_id);
    const r = adminAcceptQuote(q, body, currentUser(req)?.id ?? null, evidenciaDelPanel(req).ip);
    audit(req, 'quote_accepted_admin', { type: 'quote', id: q.id, detail: q.number });
    return { quote: quoteAdminView(r.quote), account: r.account };
  });

  app.post('/api/quotes/:id/balance-invoice', async (req) => {
    const q = load((req.params as { id: string }).id);
    const r = createBalanceInvoice(q, actorOf(req));
    if (r.created) audit(req, 'quote_balance_invoice', { type: 'quote', id: q.id, detail: q.number });
    return { quote: quoteAdminView(r.quote), invoiceId: r.invoice.id, created: r.created };
  });

  app.post('/api/quotes/:id/activate-recurring', async (req) => {
    const q = load((req.params as { id: string }).id);
    const r = activateRecurring(q, actorOf(req));
    if (r.activated) audit(req, 'quote_recurring_activated', { type: 'quote', id: q.id, detail: q.number });
    return { quote: quoteAdminView(r.quote), activated: r.activated };
  });

  app.post('/api/quotes/:id/paid', async (req, reply) => {
    const q = load((req.params as { id: string }).id);
    // Sin cuerpo, el cobro es de hoy. Con `paidAt` (ms), del día que se indique.
    const { paidAt } = z.object({ paidAt: z.coerce.number().int().positive().optional() }).parse(req.body ?? {});
    if (paidAt !== undefined && !q.paid_at) {
      const mal = paidAtError(paidAt, q.accepted_at);
      if (mal) return reply.code(400).send({ error: mal, code: 'validation' });
    }
    const r = markQuotePaid(q, actorOf(req), paidAt);
    if (!q.paid_at) {
      audit(req, 'quote_paid', { type: 'quote', id: q.id, detail: q.number });
      const { currency, totals } = quoteAdminView(q);
      anotarRebaja(req, `Presupuesto ${q.number}`, cobroAMano(totals.dueOnAccept.totalCents, currency), { type: 'quote', id: q.id });
    }
    return { quote: quoteAdminView(r) };
  });

  app.get('/api/quotes/:id/pdf', async (req, reply) => {
    const q = load((req.params as { id: string }).id);
    const pdf = await quotePdf(q);
    reply.header('Content-Disposition', `attachment; filename="${quoteFilename(q)}"`);
    reply.type('application/pdf');
    return reply.send(pdf);
  });
}
