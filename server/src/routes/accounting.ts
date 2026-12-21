import crypto from 'crypto';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin, requireAuth } from '../auth';
import { audit } from '../audit';
import { exigirSesionDeSkyway } from '../gestionauth';
import { getInvoice, getSetting, listAllInvoices, listStripeCobros, quoteRefsByInvoice, setSetting } from '../db';
import { getBillingAutomation, setBillingAutomation } from '../billingsettings';
import {
  getBillingProfile,
  getSmtpSettings,
  getStripePublishableKey,
  getStripeSecretKey,
  getStripeWebhookSecret,
  setBillingProfile,
  setSmtpSettings,
} from '../company';
import { mailReady } from '../correo';
import { MailError, verifySmtp } from '../mailer';
import { BillingProfile, InvoiceRow } from '../types';
import { TRANSFER_COUNTRIES, getStripeBankTransfer, setStripeBankTransfer } from '../stripe';

const profileSchema = z.object({
  companyName: z.string().trim().max(120).optional(),
  taxId: z.string().trim().max(60).optional(),
  address: z.string().trim().max(400).optional(),
  email: z.union([z.string().trim().email(), z.literal('')]).optional(),
  phone: z.string().trim().max(60).optional(),
  currency: z.string().trim().length(3).toUpperCase().optional(),
  vatRate: z.coerce.number().min(0).max(100).optional(),
  // «REC» está reservado para la serie de rectificativas (art. 6.1.a RD 1619/2012):
  // usarlo como prefijo ordinario mezclaría ambas series correlativas.
  invoicePrefix: z
    .string()
    .trim()
    .max(12)
    .refine((v) => v.toUpperCase() !== 'REC', { message: 'El prefijo «REC» está reservado para la serie de facturas rectificativas.' })
    .optional(),
  paymentTermsDays: z.coerce.number().int().min(0).max(365).optional(),
  defaultIrpfRate: z.coerce.number().min(0).max(100).optional(),
  sifMode: z.enum(['verifactu', 'no_verifactu']).optional(),
  iban: z.string().trim().max(40).optional(),
  bic: z.string().trim().max(20).optional(),
  bankName: z.string().trim().max(120).optional(),
  // Titular de la cuenta bancaria; vacío = la razón social.
  accountHolder: z.string().trim().max(120).optional(),
  footer: z.string().trim().max(600).optional(),
  // Claves de Stripe (opcionales): se guardan si se envían; nunca se devuelven.
  stripeSecretKey: z.string().trim().optional(),
  stripeWebhookSecret: z.string().trim().optional(),
  stripePublishableKey: z.string().trim().optional(),
  // Transferencia por Stripe (IBAN virtual europeo de Stripe). España no: Stripe la retira.
  stripeBankTransfer: z.boolean().optional(),
  stripeBankTransferCountry: z.enum(TRANSFER_COUNTRIES).optional(),
  // Correo saliente para enviar la factura al cliente. La contraseña se guarda
  // pero nunca se devuelve (igual que las claves de Stripe).
  smtpHost: z.string().trim().max(200).optional(),
  smtpPort: z.coerce.number().int().min(1).max(65535).optional(),
  smtpSecure: z.boolean().optional(),
  smtpUser: z.string().trim().max(200).optional(),
  smtpPass: z.string().optional(),
  smtpFrom: z.union([z.string().trim().email(), z.literal('')]).optional(),
  smtpFromName: z.string().trim().max(120).optional(),
});

/** Compara dos secretos sin que el tiempo de la respuesta diga cuánto coinciden. */
function mismoSecreto(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * El cuerpo cambia a dónde va el dinero o por dónde sale el correo: la cuenta
 * bancaria que se imprime en facturas y presupuestos, las claves de Stripe o el
 * servidor de correo saliente. Solo cuenta un valor DISTINTO del guardado: un
 * formulario que reenvía el perfil entero tal como lo leyó no cambia nada.
 */
function cambiaCobroOCorreo(body: z.infer<typeof profileSchema>, current: BillingProfile): boolean {
  const distinto = (nuevo: string | undefined, guardado: string | null | undefined): boolean => nuevo !== undefined && nuevo !== (guardado ?? '');
  const secretoDistinto = (nuevo: string | undefined, guardado: string | null): boolean => nuevo !== undefined && !mismoSecreto(nuevo, guardado ?? '');
  if (distinto(body.iban, current.iban) || distinto(body.bic, current.bic)) return true;
  if (distinto(body.bankName, current.bankName) || distinto(body.accountHolder, current.accountHolder)) return true;
  if (secretoDistinto(body.stripeSecretKey, getStripeSecretKey()) || secretoDistinto(body.stripeWebhookSecret, getStripeWebhookSecret())) return true;
  if (distinto(body.stripePublishableKey, getStripePublishableKey())) return true;
  const transferencia = getStripeBankTransfer();
  if (body.stripeBankTransfer !== undefined && body.stripeBankTransfer !== transferencia.enabled) return true;
  if (body.stripeBankTransferCountry !== undefined && body.stripeBankTransferCountry !== transferencia.country) return true;
  // Se compara con los ajustes tal como están guardados, no con
  // `getSmtpSettings()`, que da null en cuanto falta el servidor o el remitente.
  if (distinto(body.smtpHost, getSetting('smtpHost')) || distinto(body.smtpUser, getSetting('smtpUser'))) return true;
  if (distinto(body.smtpFrom, getSetting('smtpFrom')) || distinto(body.smtpFromName, getSetting('smtpFromName'))) return true;
  if (secretoDistinto(body.smtpPass, getSetting('smtpPass'))) return true;
  if (body.smtpPort !== undefined) {
    const guardado = parseInt(getSetting('smtpPort') ?? '', 10);
    if (body.smtpPort !== (Number.isFinite(guardado) && guardado > 0 ? guardado : 587)) return true;
  }
  return body.smtpSecure !== undefined && body.smtpSecure !== (getSetting('smtpSecure') === '1');
}

/** Agrupa las facturas por mes de su periodo, sumando facturado y cobrado. */
function revenueSeries(invoices: InvoiceRow[], months: number): { t: number; invoiced: number; paid: number }[] {
  const now = new Date();
  const buckets: { key: string; t: number; invoiced: number; paid: number }[] = [];
  const index = new Map<string, number>();
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    index.set(key, buckets.length);
    buckets.push({ key, t: d.getTime(), invoiced: 0, paid: 0 });
  }
  for (const inv of invoices) {
    if (inv.status === 'draft' || inv.status === 'void') continue;
    const d = new Date(inv.period_start);
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    const bi = index.get(key);
    if (bi === undefined) continue;
    buckets[bi].invoiced += inv.total_cents;
    if (inv.status === 'paid') buckets[bi].paid += inv.total_cents;
  }
  return buckets.map((b) => ({ t: b.t, invoiced: b.invoiced, paid: b.paid }));
}

const DAY = 86_400_000;

/**
 * Vencimiento de una factura emitida: el congelado al emitir y, en las
 * anteriores a esa columna, la expedición más el plazo de pago del perfil. Es
 * la misma regla que aplica el corte por impago (`billingauto.ts`). Un borrador
 * no vence: todavía no se ha expedido.
 */
function effectiveDueAt(inv: InvoiceRow, termsDays: number): number | null {
  if (inv.status === 'draft' || inv.issued_at == null) return null;
  return inv.due_at ?? inv.issued_at + termsDays * DAY;
}

/**
 * Vencida: emitida, sin cobrar, con importe a cobrar y fuera de plazo. Un abono
 * (rectificativa con total negativo o cero) nunca vence: no es una deuda.
 */
export function isOverdue(inv: InvoiceRow, termsDays: number, nowMs: number): boolean {
  if (inv.status !== 'issued' || inv.total_cents <= 0) return false;
  const due = effectiveDueAt(inv, termsDays);
  return due != null && due < nowMs;
}

function csvEscape(v: unknown): string {
  let s = v == null ? '' : String(v);
  // Anti-inyección de fórmulas: Excel/Sheets ejecutan como fórmula una celda que
  // empiece por = + @ (o tab/CR) —o por - cuando no es un número—. Se antepone un
  // apóstrofo para neutralizarla, respetando los importes negativos legítimos.
  if (/^[=+@\t\r]/.test(s) || (s[0] === '-' && !/^-\d/.test(s))) s = `'${s}`;
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function accountingRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireAdmin);

  // Perfil de la empresa emisora + estado de Stripe (claves como booleanos).
  app.get('/api/billing/profile', async () => ({
    profile: getBillingProfile(),
    stripe: {
      hasSecretKey: !!getStripeSecretKey(),
      hasWebhookSecret: !!getStripeWebhookSecret(),
      publishableKey: getStripePublishableKey() ?? '',
      bankTransfer: getStripeBankTransfer().enabled,
      bankTransferCountry: getStripeBankTransfer().country,
    },
    invoiceSeq: parseInt(getSetting('billing.invoiceSeq') || '0', 10) || 0,
    smtp: (() => {
      const cfg = getSmtpSettings();
      return {
        configured: !!cfg,
        host: cfg?.host ?? '',
        port: cfg?.port ?? 587,
        secure: cfg?.secure ?? false,
        user: cfg?.user ?? '',
        from: cfg?.from ?? '',
        fromName: cfg?.fromName ?? '',
        hasPassword: !!cfg?.pass,
      };
    })(),
  }));

  app.put('/api/billing/profile', async (req, reply) => {
    const body = profileSchema.parse(req.body ?? {});
    const current = getBillingProfile();
    // Con la clave de gestión (panel de Nubimio) se llevan los datos fiscales,
    // pero no lo que decide a dónde va el dinero ni por dónde sale el correo:
    // una clave robada de la web pública no debe poder desviar los cobros a
    // otra cuenta ni hacerse con el correo de las facturas.
    // Los secretos ni siquiera se comparan: responder distinto según coincidan
    // con el guardado dejaría adivinarlos a base de probar.
    const traeSecreto = body.smtpPass !== undefined || body.stripeSecretKey !== undefined || body.stripeWebhookSecret !== undefined;
    if (req.authMethod === 'gestion' && (traeSecreto || cambiaCobroOCorreo(body, current))) {
      return exigirSesionDeSkyway(reply, 'La cuenta bancaria, Stripe y el correo saliente se cambian en Skyway, con la sesión iniciada.');
    }
    const next: BillingProfile = {
      companyName: body.companyName ?? current.companyName,
      taxId: body.taxId ?? current.taxId,
      address: body.address ?? current.address,
      email: body.email ?? current.email,
      phone: body.phone ?? current.phone,
      currency: body.currency ?? current.currency,
      vatRate: body.vatRate ?? current.vatRate,
      invoicePrefix: body.invoicePrefix ?? current.invoicePrefix,
      paymentTermsDays: body.paymentTermsDays ?? current.paymentTermsDays,
      defaultIrpfRate: body.defaultIrpfRate ?? current.defaultIrpfRate,
      sifMode: body.sifMode ?? current.sifMode,
      iban: body.iban ?? current.iban,
      bic: body.bic ?? current.bic,
      bankName: body.bankName ?? current.bankName,
      accountHolder: body.accountHolder ?? current.accountHolder,
      footer: body.footer ?? current.footer,
    };
    setBillingProfile(next);
    // Claves de Stripe: se actualizan solo si se envían; '' las borra.
    if (body.stripeSecretKey !== undefined) setSetting('stripeSecretKey', body.stripeSecretKey || null);
    if (body.stripeWebhookSecret !== undefined) setSetting('stripeWebhookSecret', body.stripeWebhookSecret || null);
    if (body.stripePublishableKey !== undefined) setSetting('stripePublishableKey', body.stripePublishableKey || null);
    setStripeBankTransfer({ enabled: body.stripeBankTransfer, country: body.stripeBankTransferCountry });
    setSmtpSettings({
      host: body.smtpHost,
      port: body.smtpPort,
      secure: body.smtpSecure,
      user: body.smtpUser,
      pass: body.smtpPass,
      from: body.smtpFrom,
      fromName: body.smtpFromName,
    });
    // Quitar el servidor de correo apaga el envío automático si ya no queda por
    // dónde enviar: dejarlo activo haría que cada emisión fallara en silencio.
    // Con Mailway como transporte el correo sigue saliendo y no se toca.
    if (body.smtpHost !== undefined && !body.smtpHost.trim() && !mailReady()) {
      const auto = getBillingAutomation();
      if (auto.emailOnIssue || auto.emailOnOverdue || auto.emailOnRenewal) {
        setBillingAutomation({ emailOnIssue: false, emailOnOverdue: false, emailOnRenewal: false });
        audit(req, 'billing_email_on_issue_off', { type: 'system', id: 'billing', detail: 'sin correo saliente' });
      }
    }
    audit(req, 'billing_profile_updated', { type: 'system', id: 'billing' });
    return { ok: true, profile: next };
  });

  // Automatización de la facturación: generación/emisión automática del ciclo y
  // umbrales de morosidad (los honra el scheduler en `billingauto.ts`).
  app.get('/api/billing/automation', async () => ({ automation: getBillingAutomation() }));

  app.put('/api/billing/automation', async (req, reply) => {
    const body = z
      .object({
        autoGenerate: z.boolean().optional(),
        autoIssue: z.boolean().optional(),
        dunningGraceDays: z.coerce.number().int().min(0).max(365).optional(),
        dunningCancelDays: z.coerce.number().int().min(0).max(365).optional(),
        emailOnIssue: z.boolean().optional(),
        emailOnOverdue: z.boolean().optional(),
        emailOnRenewal: z.boolean().optional(),
      })
      .parse(req.body ?? {});
    // La cancelación nunca puede preceder a la suspensión: se validan los valores ya fusionados.
    const merged = { ...getBillingAutomation(), ...body };
    if (merged.dunningCancelDays < merged.dunningGraceDays) {
      return reply.code(400).send({ error: 'Los días para cancelar deben ser ≥ los días para suspender.' });
    }
    // Activar el envío sin correo saliente dejaría a cada emisión fallando en
    // silencio: se corta aquí, donde el operador puede leerlo. Solo al activarlo:
    // guardar otro ajuste (los días de impago) no debe chocar con esto, y el
    // correo puede salir por Mailway sin servidor SMTP.
    if (body.emailOnIssue === true && !mailReady()) {
      return reply.code(400).send({ error: 'Configura primero el correo saliente para poder enviar las facturas.' });
    }
    if (body.emailOnOverdue === true && !mailReady()) {
      return reply.code(400).send({ error: 'Configura primero el correo saliente para poder avisar a los clientes.' });
    }
    if (body.emailOnRenewal === true && !mailReady()) {
      return reply.code(400).send({ error: 'Configura primero el correo saliente para poder recordar las renovaciones a los clientes.' });
    }
    const automation = setBillingAutomation(body);
    audit(req, 'billing_automation_updated', { type: 'system', id: 'billing', detail: `auto-emisión ${automation.autoIssue ? 'on' : 'off'}` });
    return { ok: true, automation };
  });

  // Prueba de conexión con el servidor de correo: conecta y autentica sin enviar
  // nada. Acepta una configuración de prueba en el cuerpo para poder validarla
  // ANTES de guardarla (la contraseña, si se omite, sale de la ya guardada).
  app.post('/api/billing/smtp/test', async (req, reply) => {
    const body = z
      .object({
        host: z.string().trim().max(200).optional(),
        port: z.coerce.number().int().min(1).max(65535).optional(),
        secure: z.boolean().optional(),
        user: z.string().trim().max(200).optional(),
        pass: z.string().optional(),
        from: z.union([z.string().trim().email(), z.literal('')]).optional(),
        fromName: z.string().trim().max(120).optional(),
      })
      .parse(req.body ?? {});
    const guardada = getSmtpSettings();
    const cfg = {
      host: body.host ?? guardada?.host ?? '',
      port: body.port ?? guardada?.port ?? 587,
      secure: body.secure ?? guardada?.secure ?? false,
      user: body.user ?? guardada?.user ?? '',
      pass: body.pass || guardada?.pass || '',
      from: body.from ?? guardada?.from ?? '',
      fromName: body.fromName ?? guardada?.fromName ?? '',
    };
    try {
      await verifySmtp(cfg);
      audit(req, 'smtp_tested', { type: 'system', id: 'billing', detail: cfg.host });
      return { ok: true };
    } catch (err: any) {
      const detalle = err instanceof MailError ? err.message : (err?.message || 'error desconocido');
      return reply.code(502).send({ error: detalle });
    }
  });

  // Resumen de contabilidad de la empresa: totales, serie mensual y por cliente.
  // Los importes se agrupan POR MONEDA: sumar céntimos de divisas distintas en un
  // mismo total (y etiquetarlo con la moneda del emisor) da una cifra falsa.
  app.get('/api/accounting/summary', async (req) => {
    const { months } = z.object({ months: z.coerce.number().int().min(1).max(36).default(12) }).parse(req.query);
    const all = listAllInvoices();
    const profile = getBillingProfile();
    const principal = profile.currency.toUpperCase();
    const termsDays = Number.isFinite(profile.paymentTermsDays) ? profile.paymentTermsDays : 30;
    const now = new Date();
    const nowMs = now.getTime();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const emptyTotals = () => ({
      invoiced: 0,
      paid: 0,
      pending: 0,
      draft: 0,
      void: 0,
      count: 0,
      // Lo que hay que mirar hoy: cuántas facturas hay detrás de cada importe, lo
      // vencido y lo expedido y cobrado en el mes natural en curso.
      draftCount: 0,
      pendingCount: 0,
      overdue: 0,
      overdueCount: 0,
      monthInvoiced: 0,
      monthPaid: 0,
    });
    const porMoneda = new Map<string, ReturnType<typeof emptyTotals>>();
    const byClient = new Map<
      string,
      { workspaceId: string; name: string; currency: string; invoiced: number; paid: number; pending: number; overdue: number; count: number }
    >();
    for (const inv of all) {
      const cur = inv.currency.toUpperCase();
      const t = porMoneda.get(cur) ?? emptyTotals();
      const overdue = isOverdue(inv, termsDays, nowMs);
      t.count += 1;
      if (inv.status === 'issued' || inv.status === 'paid') {
        t.invoiced += inv.total_cents;
        // «Facturado este mes» va por fecha de expedición, como el libro registro.
        if ((inv.issued_at ?? 0) >= monthStart) t.monthInvoiced += inv.total_cents;
      }
      if (inv.status === 'paid') {
        t.paid += inv.total_cents;
        if ((inv.paid_at ?? 0) >= monthStart) t.monthPaid += inv.total_cents;
      }
      if (inv.status === 'issued') {
        t.pending += inv.total_cents;
        t.pendingCount += 1;
      }
      if (overdue) {
        t.overdue += inv.total_cents;
        t.overdueCount += 1;
      }
      if (inv.status === 'draft') {
        t.draft += inv.total_cents;
        t.draftCount += 1;
      }
      if (inv.status === 'void') t.void += inv.total_cents;
      porMoneda.set(cur, t);
      if (inv.status === 'issued' || inv.status === 'paid') {
        const key = `${inv.workspace_id}|${cur}`;
        const e =
          byClient.get(key) ??
          { workspaceId: inv.workspace_id, name: inv.workspace_name ?? inv.client_name ?? 'Sin cuenta', currency: cur, invoiced: 0, paid: 0, pending: 0, overdue: 0, count: 0 };
        e.invoiced += inv.total_cents;
        e.count += 1;
        if (inv.status === 'paid') e.paid += inv.total_cents;
        else e.pending += inv.total_cents;
        if (overdue) e.overdue += inv.total_cents;
        byClient.set(key, e);
      }
    }
    return {
      currency: principal,
      // `totals` sigue siendo el de la moneda del emisor (lo que ya pintaba la UI);
      // `byCurrency` expone el resto para que ninguna factura quede fuera del cuadro.
      totals: porMoneda.get(principal) ?? emptyTotals(),
      byCurrency: [...porMoneda.entries()].map(([currency, t]) => ({ currency, ...t })).sort((a, b) => (a.currency === principal ? -1 : b.currency === principal ? 1 : b.invoiced - a.invoiced)),
      // Inicio del mes al que se refieren `monthInvoiced` y `monthPaid`.
      monthStart,
      series: revenueSeries(all.filter((i) => i.currency.toUpperCase() === principal), months),
      // Todos los clientes con facturas expedidas: la pestaña «Clientes» los lista
      // enteros (antes se cortaba en los doce primeros).
      byClient: [...byClient.values()].sort((a, b) => b.invoiced - a.invoiced),
    };
  });

  // Todas las facturas de todos los clientes (para la lista y auditoría contable).
  app.get('/api/accounting/invoices', async (req) => {
    const { status } = z.object({ status: z.enum(['draft', 'issued', 'paid', 'void']).optional() }).parse(req.query);
    const profile = getBillingProfile();
    const termsDays = Number.isFinite(profile.paymentTermsDays) ? profile.paymentTermsDays : 30;
    const nowMs = Date.now();
    const refs = quoteRefsByInvoice();
    return {
      invoices: listAllInvoices({ status }).map((i) => ({
        id: i.id,
        number: i.number,
        invoice_type: i.invoice_type,
        workspace_id: i.workspace_id,
        workspace_name: i.workspace_name,
        // Nombre congelado al emitir: lo que queda si la cuenta ya no existe.
        client_name: i.client_name,
        client_tax_id: i.client_tax_id,
        status: i.status,
        currency: i.currency,
        subtotal_cents: i.subtotal_cents,
        tax_cents: i.tax_cents,
        irpf_cents: i.irpf_cents,
        total_cents: i.total_cents,
        payment_method: i.payment_method,
        period_start: i.period_start,
        period_end: i.period_end,
        issued_at: i.issued_at,
        due_at: i.due_at,
        // Vencimiento que de verdad cuenta (también en facturas anteriores a
        // `due_at`) y si ya ha pasado: el panel no vuelve a calcularlo.
        effective_due_at: effectiveDueAt(i, termsDays),
        overdue: isOverdue(i, termsDays, nowMs),
        paid_at: i.paid_at,
        // Último envío por correo al cliente (null = sin enviar) y el presupuesto
        // del que nace la factura, para enlazarlo desde la lista.
        emailed_at: i.emailed_at ?? null,
        quote_id: refs.get(i.id)?.id ?? null,
        quote_number: refs.get(i.id)?.number ?? null,
        created_at: i.created_at,
      })),
    };
  });

  // Cuadre de los cobros de Stripe de un mes (o de un año sin `month`): por
  // cada cobro, bruto, comisión, neto e ingreso al banco, y los totales por
  // moneda. La comisión del mes es un gasto (encargo de Finanzas n.º 2).
  app.get('/api/accounting/stripe', async (req, reply) => {
    const q = z
      .object({ year: z.coerce.number().int().min(2020).max(2100), month: z.coerce.number().int().min(1).max(12).optional() })
      .safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: 'Indica el año y, si quieres, el mes.', code: 'validation' });
    const { year, month } = q.data;
    // Mes natural en la hora del servidor, como el resto de la contabilidad.
    const desde = new Date(year, (month ?? 1) - 1, 1).getTime();
    const hasta = month ? new Date(year, month, 1).getTime() : new Date(year + 1, 0, 1).getTime();
    const cobros = listStripeCobros(desde, hasta);
    const facturas = new Map(cobros.map((c) => [c.invoice_id, getInvoice(c.invoice_id)]));
    const totales = new Map<string, { currency: string; bruto: number; comision: number; neto: number; ingresado: number; sinCuadrar: number }>();
    for (const c of cobros) {
      const moneda = (c.currency ?? facturas.get(c.invoice_id)?.currency ?? 'EUR').toUpperCase();
      const t = totales.get(moneda) ?? { currency: moneda, bruto: 0, comision: 0, neto: 0, ingresado: 0, sinCuadrar: 0 };
      totales.set(moneda, t);
      if (c.fee_cents === null) {
        t.sinCuadrar += 1;
        continue;
      }
      t.bruto += c.amount_cents ?? 0;
      t.comision += c.fee_cents;
      t.neto += c.net_cents ?? 0;
      if (c.payout_status === 'paid') t.ingresado += c.net_cents ?? 0;
    }
    return {
      year,
      month: month ?? null,
      cobros: cobros.map((c) => {
        const f = facturas.get(c.invoice_id);
        return {
          id: c.id,
          invoiceId: c.invoice_id,
          invoiceNumber: f?.number ?? null,
          workspaceId: c.workspace_id,
          paidAt: c.paid_at,
          currency: c.currency ?? f?.currency ?? null,
          amountCents: c.amount_cents,
          feeCents: c.fee_cents,
          netCents: c.net_cents,
          availableAt: c.available_at,
          payoutId: c.payout_id,
          payoutArrivalAt: c.payout_arrival_at,
          payoutStatus: c.payout_status,
          cuadrado: c.fee_cents !== null,
        };
      }),
      totales: [...totales.values()],
    };
  });

  // Exportación CSV para la contabilidad de la empresa.
  app.get('/api/accounting/export.csv', async (req, reply) => {
    // El libro registro recoge las facturas EXPEDIDAS: los borradores no lo son
    // (no tienen número ni fecha de expedición) y colarlos descuadra el libro.
    // Las anuladas sí constan, con su número, para justificar el hueco en la serie.
    const rows = listAllInvoices()
      // Expedida = tiene fecha de expedición. Filtrar solo por estado colaba los
      // borradores ANULADOS, que entran sin número ni fecha pero con base e IVA.
      .filter((i) => i.status !== 'draft' && i.issued_at != null)
      .sort((a, b) => (a.issued_at ?? a.created_at) - (b.issued_at ?? b.created_at) || (a.number ?? '').localeCompare(b.number ?? ''));
    // Libro registro de facturas emitidas: nº, tipo, NIF del receptor, base, IVA,
    // IRPF y total, según lo que la AEAT espera para la contabilidad.
    const header = ['numero', 'tipo', 'cliente', 'nif_cliente', 'estado', 'fecha_expedicion', 'periodo_inicio', 'periodo_fin', 'base_imponible', 'iva', 'irpf', 'total', 'moneda', 'metodo_pago', 'pagada'];
    const iso = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 10) : '');
    const money = (c: number) => (c / 100).toFixed(2);
    const lines = [header.join(',')];
    for (const i of rows) {
      lines.push(
        [
          i.number ?? '',
          i.invoice_type,
          (i as any).workspace_name ?? '',
          i.client_tax_id ?? '',
          i.status,
          iso(i.issued_at),
          iso(i.period_start),
          iso(i.period_end),
          money(i.subtotal_cents),
          money(i.tax_cents),
          money(i.irpf_cents),
          money(i.total_cents),
          i.currency,
          i.payment_method ?? '',
          iso(i.paid_at),
        ]
          .map(csvEscape)
          .join(','),
      );
    }
    audit(req, 'accounting_exported', { type: 'system', id: 'accounting', detail: `${rows.length} facturas` });
    reply.header('Content-Disposition', 'attachment; filename="contabilidad-skyway.csv"');
    reply.type('text/csv; charset=utf-8');
    return lines.join('\n');
  });
}
