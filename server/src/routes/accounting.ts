import { buzonDeClientes } from '../captacionrespuestas';
import { guardarSecreto, leerSecreto } from '../ajustessecretos';
import crypto from 'crypto';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fireAlert } from '../alerts';
import { currentUser, requireAdmin, requireAuth, requireSession } from '../auth';
import { audit } from '../audit';
import { anotarRebaja, rebajaDeAutomatizacion } from '../avisoprecios';
import { avisarSinSesion, diferencias, exigeSesion, sesionOToken } from '../sinsesion';
import { exigirSesionDeSkyway } from '../gestionauth';
import { retiradosPorSesion } from '../cobroretirado';
import { getInvoice, getSetting, getWorkspace, listAllInvoices, listStripeCobros, quoteRefsByInvoice, setSetting } from '../db';
import { avisarCambioDeEmisor } from '../legal';
import { finDeTrimestre, inicioDiaMadrid, inicioMesMadrid, Trimestre } from '../fechamadrid';
import { getActividad, librosRegistro, libroXlsx, nombreDelLibro, setActividad, sumasDelLibro } from '../librosregistro';
import { fechaValida } from '../gastos';
import { cambiarPlazo, getRegimenIva, listarPlazos, marcarPresentado, setRegimenIva } from '../plazosfiscales';
import { facturasDelLibro, libroRegistroCsv } from '../libroregistro';
import { getBillingAutomation, setBillingAutomation } from '../billingsettings';
import {
  getBillingProfile,
  getSmtpGuardado,
  getSmtpSettings,
  getStripePublishableKey,
  getStripeKeyMode,
  getStripeSecretKey,
  getStripeTestAccounts,
  getStripeWebhookSecret,
  setBillingProfile,
  setStripeTestAccounts,
  setSmtpSettings,
} from '../company';
import { mailReady } from '../correo';
import { MailError, verifySmtp } from '../mailer';
import { BillingProfile, InvoiceRow } from '../types';
import { saldosDeFacturas } from '../saldofacturas';

const profileSchema = z.object({
  // Nombre comercial: encabeza presupuestos y facturas; vacío = la razón social.
  tradeName: z.string().trim().max(120).optional(),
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
  // Con la clave de pruebas, las únicas cuentas que pueden pagar con tarjeta.
  stripeTestAccounts: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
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

/** Actividad de cada asiento (val. 16 del diseño oficial). Vacía, se quita. */
const actividadSchema = z
  .object({
    codigo: z.enum(['', 'A', 'B', 'C', 'D'], { errorMap: () => ({ message: 'El código de actividad es A, B, C o D.' }) }),
    tipo: z.string().trim().regex(/^(0[1-6])?$/, 'El tipo de actividad va de 01 a 06.').default(''),
    epigrafe: z.string().trim().regex(/^[0-9A-Z]{0,4}$/, 'El epígrafe tiene cuatro cifras como mucho, sin puntos.').default(''),
  })
  .strict()
  .refine((a) => !['A', 'B'].includes(a.codigo) || a.tipo !== '', { message: 'Con el código A o B, indica también el tipo.' })
  .refine((a) => a.codigo !== 'A' || a.tipo !== '06', { message: 'Con el código A, el tipo va de 01 a 05.' })
  .refine((a) => a.codigo !== '' || (!a.tipo && !a.epigrafe), { message: 'Indica el código de actividad.' });

const diaSchema = z.string().refine(fechaValida, 'La fecha no es válida.');
const plazoSchema = z
  .object({
    desde: diaSchema.optional(),
    hasta: diaSchema.optional(),
    domiciliarHasta: diaSchema.nullable().optional(),
    estadoFecha: z.enum(['oficial', 'provisional']).optional(),
    nota: z.string().trim().max(500, 'La nota tiene 500 caracteres como mucho.').optional(),
  })
  .strict();

/** Descarga con el nombre exacto, también con eñes y tildes. */
const disposicion = (nombre: string): string =>
  `attachment; filename="${nombre.normalize('NFD').replace(/[^A-Za-z0-9._ -]/g, '')}"; filename*=UTF-8''${encodeURIComponent(nombre).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;

/** Compara dos secretos sin que el tiempo de la respuesta diga cuánto coinciden. */
function mismoSecreto(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Lo que el cuerpo cambia de a dónde va el dinero o por dónde sale el correo: la
 * cuenta bancaria que se imprime en facturas y presupuestos, las claves de Stripe
 * o el servidor de correo saliente. Solo cuenta un valor DISTINTO del guardado: un
 * formulario que reenvía el perfil entero tal como lo leyó no cambia nada.
 * Devuelve los nombres de los campos, nunca sus valores.
 */
function cambiosDeCobroOCorreo(body: z.infer<typeof profileSchema>, current: BillingProfile): string[] {
  const distinto = (nuevo: string | undefined, guardado: string | null | undefined): boolean => nuevo !== undefined && nuevo !== (guardado ?? '');
  const secretoDistinto = (nuevo: string | undefined, guardado: string | null): boolean => nuevo !== undefined && !mismoSecreto(nuevo, guardado ?? '');
  const cambios: string[] = [];
  if (distinto(body.iban, current.iban)) cambios.push('IBAN');
  if (distinto(body.bic, current.bic)) cambios.push('BIC');
  if (distinto(body.bankName, current.bankName)) cambios.push('banco');
  if (distinto(body.accountHolder, current.accountHolder)) cambios.push('titular de la cuenta');
  if (secretoDistinto(body.stripeSecretKey, getStripeSecretKey())) cambios.push('clave secreta de Stripe');
  if (secretoDistinto(body.stripeWebhookSecret, getStripeWebhookSecret())) cambios.push('secreto de los avisos de Stripe');
  if (distinto(body.stripePublishableKey, getStripePublishableKey())) cambios.push('clave pública de Stripe');
  if (body.stripeTestAccounts && body.stripeTestAccounts.join() !== getStripeTestAccounts().join()) cambios.push('cuentas de prueba de Stripe');
  // Se compara con los ajustes tal como están guardados, no con
  // `getSmtpSettings()`, que da null en cuanto falta el servidor o el remitente.
  const puerto = parseInt(getSetting('smtpPort') ?? '', 10);
  if (
    distinto(body.smtpHost, getSetting('smtpHost')) ||
    distinto(body.smtpUser, getSetting('smtpUser')) ||
    distinto(body.smtpFrom, getSetting('smtpFrom')) ||
    distinto(body.smtpFromName, getSetting('smtpFromName')) ||
    secretoDistinto(body.smtpPass, leerSecreto('smtpPass')) ||
    (body.smtpPort !== undefined && body.smtpPort !== (Number.isFinite(puerto) && puerto > 0 ? puerto : 587)) ||
    (body.smtpSecure !== undefined && body.smtpSecure !== (getSetting('smtpSecure') === '1'))
  ) {
    cambios.push('correo saliente');
  }
  return cambios;
}

/**
 * Aviso de que ha cambiado a dónde va el dinero o por dónde sale el correo. Sin
 * `dedupeKey`: cada cambio avisa, aunque el anterior siga abierto.
 */
function avisarCambioDeCobro(quien: string, cambios: string[], iban: string): void {
  const cuenta = cambios.includes('IBAN') ? (iban ? ` La cuenta nueva termina en ${iban.replace(/\s+/g, '').slice(-4)}.` : ' Se ha quitado la cuenta.') : '';
  fireAlert({
    severity: 'warning',
    type: 'cobro_destino',
    title: 'Han cambiado los datos de cobro o del correo saliente',
    message: `${quien} ha cambiado: ${cambios.join(', ')}.${cuenta}`,
    explanation: 'Si nadie del equipo ha hecho el cambio, corrígelo en Contabilidad → Ajustes, cambia la contraseña y revisa las sesiones y los tokens.',
  });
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
export function effectiveDueAt(inv: Pick<InvoiceRow, 'status' | 'issued_at' | 'due_at'>, termsDays: number): number | null {
  if (inv.status === 'draft' || inv.issued_at == null) return null;
  return inv.due_at ?? inv.issued_at + termsDays * DAY;
}

/**
 * Vencida: emitida, sin cobrar, con importe a cobrar y fuera de plazo. Un abono
 * (rectificativa con total negativo o cero) nunca vence: no es una deuda.
 */
export function isOverdue(inv: Pick<InvoiceRow, 'status' | 'total_cents' | 'issued_at' | 'due_at'>, termsDays: number, nowMs: number): boolean {
  if (inv.status !== 'issued' || inv.total_cents <= 0) return false;
  const due = effectiveDueAt(inv, termsDays);
  return due != null && due < nowMs;
}

const NOMBRE_COBRO = { cardRenewal: 'renovaciones con la tarjeta guardada', monthlyAutopay: 'cobro automático de la cuota mensual', directDebit: 'domiciliación bancaria' } as const;

export async function accountingRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireAdmin);

  // Perfil de la empresa emisora + estado de Stripe (claves como booleanos).
  app.get('/api/billing/profile', async () => ({
    profile: getBillingProfile(),
    stripe: {
      hasSecretKey: !!getStripeSecretKey(),
      secretKeyMode: getStripeKeyMode(),
      hasWebhookSecret: !!getStripeWebhookSecret(),
      publishableKey: getStripePublishableKey() ?? '',
      testAccounts: getStripeTestAccounts(),
      // La transferencia por Stripe está retirada (ver `stripe.ts`): siempre false.
      bankTransfer: false,
    },
    invoiceSeq: parseInt(getSetting('billing.invoiceSeq') || '0', 10) || 0,
    smtp: (() => {
      const cfg = getSmtpGuardado();
      return {
        // Si se puede enviar correo, también por Mailway: es lo que miran las pantallas antes de ofrecer un envío.
        configured: mailReady(),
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
    // A dónde va el dinero y por dónde sale el correo solo se cambia con la
    // sesión del navegador. Ni la clave de gestión (vive en la web pública) ni un
    // token `sky_` (lo usan agentes y programas): robados, desviarían los cobros
    // a otra cuenta o se harían con el correo de las facturas.
    // Los secretos ni siquiera se comparan: responder distinto según coincidan
    // con el guardado dejaría adivinarlos a base de probar.
    const traeSecreto = body.smtpPass !== undefined || body.stripeSecretKey !== undefined || body.stripeWebhookSecret !== undefined;
    const cambios = cambiosDeCobroOCorreo(body, current);
    if (req.authMethod !== 'cookie' && (traeSecreto || cambios.length > 0)) {
      const texto = 'La cuenta bancaria, Stripe y el correo saliente se cambian en Skyway, con la sesión iniciada.';
      return req.authMethod === 'gestion' ? exigirSesionDeSkyway(reply, texto) : exigeSesion(reply, 'Cambiar la cuenta bancaria, Stripe o el correo saliente');
    }
    // La moneda es también la de las tarifas de IA que no tienen otra: de ella depende cuánto cuenta cada petición.
    if (req.authMethod === 'token' && body.currency !== undefined && body.currency !== current.currency) {
      return reply.code(403).send({ error: 'La moneda se cambia con la sesión del navegador, no con un token de API.', code: 'session_required' });
    }
    const sinCuenta = body.stripeTestAccounts?.find((id) => !getWorkspace(id));
    if (sinCuenta) return reply.code(400).send({ error: `La cuenta de prueba «${sinCuenta}» no existe.` });
    const next: BillingProfile = {
      tradeName: body.tradeName ?? current.tradeName,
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
    avisarCambioDeEmisor(current, next);
    // Claves de Stripe: se actualizan solo si se envían; '' las borra.
    if (body.stripeSecretKey !== undefined) guardarSecreto('stripeSecretKey', body.stripeSecretKey || null);
    if (body.stripeWebhookSecret !== undefined) guardarSecreto('stripeWebhookSecret', body.stripeWebhookSecret || null);
    if (body.stripePublishableKey !== undefined) setSetting('stripePublishableKey', body.stripePublishableKey || null);
    if (body.stripeTestAccounts !== undefined) {
      setStripeTestAccounts(body.stripeTestAccounts);
      audit(req, 'stripe_test_accounts', { type: 'system', id: 'billing', detail: body.stripeTestAccounts.join(', ') || 'ninguna' });
    }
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
      if (auto.emailOnIssue || auto.emailOnOverdue || auto.emailOnRenewal || auto.emailOnPaid || auto.emailOnMailboxFull || auto.cardRenewal || auto.monthlyAutopay || auto.directDebit) {
        setBillingAutomation({ emailOnIssue: false, emailOnOverdue: false, emailOnRenewal: false, emailOnPaid: false, emailOnMailboxFull: false, cardRenewal: false, monthlyAutopay: false, directDebit: false });
        audit(req, 'billing_email_on_issue_off', { type: 'system', id: 'billing', detail: 'sin correo saliente' });
      }
    }
    audit(req, 'billing_profile_updated', { type: 'system', id: 'billing', detail: cambios.length ? `cambia: ${cambios.join(', ')}` : undefined });
    if (cambios.length > 0) avisarCambioDeCobro(req.authActor ?? 'Un administrador', cambios, next.iban);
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
        emailOnPaid: z.boolean().optional(),
        emailOnMailboxFull: z.boolean().optional(),
        cardRenewal: z.boolean().optional(),
        monthlyAutopay: z.boolean().optional(),
        directDebit: z.boolean().optional(),
      })
      .parse(req.body ?? {});
    // Empezar a cobrar automáticamente lo decide una persona; dejar de hacerlo, también un token.
    const cobros = ['cardRenewal', 'monthlyAutopay', 'directDebit'] as const;
    const previos = getBillingAutomation();
    if (req.authMethod !== 'cookie' && cobros.some((k) => body[k] === true && !previos[k])) {
      const texto = 'Activar el cobro automático exige la sesión del navegador en Skyway.';
      return req.authMethod === 'gestion' ? exigirSesionDeSkyway(reply, texto) : exigeSesion(reply, 'Activar el cobro automático');
    }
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
    if (body.emailOnPaid === true && !mailReady()) {
      return reply.code(400).send({ error: 'Configura primero el correo saliente para poder confirmar los pagos a los clientes.' });
    }
    if (body.emailOnMailboxFull === true && !mailReady()) {
      return reply.code(400).send({ error: 'Configura primero el correo saliente para poder avisar a los clientes.' });
    }
    if (body.cardRenewal === true && !mailReady()) {
      return reply.code(400).send({ error: 'Configura primero el correo saliente: sin el aviso previo no se puede cobrar con la tarjeta guardada.' });
    }
    if (body.cardRenewal === true && !getStripeSecretKey()) {
      return reply.code(400).send({ error: 'Configura primero la clave de Stripe para poder cobrar con la tarjeta guardada.' });
    }
    if (body.cardRenewal === true && !buzonDeClientes()) {
      return reply.code(400).send({ error: 'Conecta primero el buzón de clientes o el general en Captación: las bajas que se piden por correo tienen que leerse antes de cobrar.' });
    }
    // Se apoya en lo mismo que las renovaciones: correo, Stripe y el buzón de clientes.
    if (body.monthlyAutopay === true && !merged.cardRenewal) {
      return reply.code(400).send({ error: 'Activa primero «Cobrar las renovaciones con la tarjeta guardada».' });
    }
    if (body.directDebit === true && !merged.monthlyAutopay) {
      return reply.code(400).send({ error: 'Activa primero «Cobrar la cuota mensual automáticamente».' });
    }
    // Quitar el de abajo quita los que dependen de él.
    if (body.cardRenewal === false) body.monthlyAutopay = false;
    if (body.monthlyAutopay === false) body.directDebit = false;
    const antes = getBillingAutomation();
    const automation = setBillingAutomation(body);
    audit(req, 'billing_automation_updated', { type: 'system', id: 'billing', detail: [`auto-emisión ${automation.autoIssue ? 'on' : 'off'}`, ...cobros.filter((k) => antes[k] !== automation[k]).map((k) => `${NOMBRE_COBRO[k]}: ${automation[k] ? 'activado' : 'desactivado'}`)].join(' · ') });
    anotarRebaja(req, 'Facturación automática', rebajaDeAutomatizacion(antes, automation), { type: 'system', id: 'billing' });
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
    const guardada = getSmtpGuardado();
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
    const monthStart = inicioMesMadrid(nowMs);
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
      // Abonos emitidos de facturas ya pagadas: dinero de los clientes.
      refund: 0,
      refundCount: 0,
      monthInvoiced: 0,
      monthPaid: 0,
    });
    const porMoneda = new Map<string, ReturnType<typeof emptyTotals>>();
    const byClient = new Map<
      string,
      { workspaceId: string; name: string; currency: string; invoiced: number; paid: number; pending: number; overdue: number; count: number }
    >();
    const saldos = saldosDeFacturas(all);
    for (const inv of all) {
      const cur = inv.currency.toUpperCase();
      const t = porMoneda.get(cur) ?? emptyTotals();
      const saldo = saldos.porCobrar.get(inv.id) ?? 0;
      const devolver = saldos.porDevolver.get(inv.id) ?? 0;
      const overdue = saldo > 0 && isOverdue(inv, termsDays, nowMs);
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
      if (saldo > 0) {
        t.pending += saldo;
        t.pendingCount += 1;
      }
      if (devolver > 0) {
        t.refund += devolver;
        t.refundCount += 1;
      }
      if (overdue) {
        t.overdue += saldo;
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
        e.pending += saldo;
        if (overdue) e.overdue += saldo;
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
    // El saldo de una factura depende de sus rectificativas, que pueden tener
    // otro estado: se calcula con todas y se filtra después.
    const todas = listAllInvoices();
    const { porCobrar } = saldosDeFacturas(todas);
    return {
      invoices: todas.filter((i) => !status || i.status === status).map((i) => ({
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
        overdue: porCobrar.has(i.id) && isOverdue(i, termsDays, nowMs),
        // Lo que queda por cobrar tras sus rectificativas (0 = nada).
        pending_cents: porCobrar.get(i.id) ?? 0,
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
    // Mes natural en Madrid, como el libro registro.
    const desde = inicioDiaMadrid(year, month ?? 1, 1);
    const hasta = month && month < 12 ? inicioDiaMadrid(year, month + 1, 1) : inicioDiaMadrid(year + 1, 1, 1);
    const cobros = listStripeCobros(desde, hasta);
    const facturas = new Map(cobros.map((c) => [c.invoice_id, getInvoice(c.invoice_id)]));
    const retirados = retiradosPorSesion(cobros.map((c) => c.session_id));
    const totales = new Map<string, { currency: string; bruto: number; comision: number; neto: number; ingresado: number; sinCuadrar: number; retirado: number }>();
    for (const c of cobros) {
      const moneda = (c.currency ?? facturas.get(c.invoice_id)?.currency ?? 'EUR').toUpperCase();
      const t = totales.get(moneda) ?? { currency: moneda, bruto: 0, comision: 0, neto: 0, ingresado: 0, sinCuadrar: 0, retirado: 0 };
      totales.set(moneda, t);
      // El cobro existió, y con él su comisión: lo que el banco devolvió va aparte.
      t.retirado += retirados.get(c.session_id)?.importe_cents ?? 0;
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
          // Cuándo se lo devolvió el banco al cliente (null: no lo ha hecho).
          withdrawnAt: retirados.get(c.session_id)?.retirado_at ?? null,
        };
      }),
      totales: [...totales.values()],
    };
  });

  // Libros registro en el Excel oficial de la Agencia Tributaria: sumas y lo que
  // conviene revisar, y la descarga. Solo lectura.
  const periodoSchema = z.object({ year: z.coerce.number().int().min(2020).max(2100), q: z.coerce.number().int().min(1).max(4) });
  const periodoDe = (query: unknown): { anio: number; trimestre: Trimestre } | null => {
    const r = periodoSchema.safeParse(query ?? {});
    return r.success ? { anio: r.data.year, trimestre: r.data.q as Trimestre } : null;
  };
  const SIN_PERIODO = { error: 'Indica el año y el trimestre.', code: 'validation' };

  app.get('/api/accounting/libros', async (req, reply) => {
    const p = periodoDe(req.query);
    if (!p) return reply.code(400).send(SIN_PERIODO);
    const l = librosRegistro(p.anio, p.trimestre);
    return {
      year: p.anio,
      q: p.trimestre,
      hasta: finDeTrimestre(p.anio, p.trimestre),
      actividad: getActividad(),
      emitidas: sumasDelLibro(l.emitidas, p.trimestre),
      recibidas: sumasDelLibro(l.recibidas, p.trimestre),
      comprobaciones: l.comprobaciones,
    };
  });

  app.get('/api/accounting/libros.xlsx', async (req, reply) => {
    const p = periodoDe(req.query);
    if (!p) return reply.code(400).send(SIN_PERIODO);
    const l = librosRegistro(p.anio, p.trimestre);
    const fichero = await libroXlsx(l);
    // El nombre lleva el NIF y el nombre del titular: solo va en la descarga, no en la auditoría.
    audit(req, 'accounting_books_exported', {
      type: 'system',
      id: 'accounting',
      detail: `${p.anio}, hasta el ${p.trimestre}T: ${l.emitidas.length} filas de emitidas y ${l.recibidas.length} de recibidas`,
    });
    reply.header('Content-Disposition', disposicion(nombreDelLibro(p.anio)));
    reply.header('Cache-Control', 'no-store');
    reply.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return fichero;
  });

  // Actividad del libro (código, tipo y epígrafe). Fuera de `RUTAS_GESTION`: se
  // cambia con la sesión de Skyway o con un token de la administración.
  app.get('/api/accounting/actividad', async () => ({ actividad: getActividad() }));
  app.put('/api/accounting/actividad', { preHandler: sesionOToken }, async (req, reply) => {
    const r = actividadSchema.safeParse(req.body ?? {});
    if (!r.success) return reply.code(400).send({ error: r.error.issues[0]?.message ?? 'Revisa la actividad.', code: 'validation' });
    const antes = getActividad();
    setActividad(r.data);
    avisarSinSesion(req, 'Actividad del libro registro cambiada', diferencias({ ...antes }, { ...getActividad() }));
    audit(req, 'accounting_activity_updated', { type: 'system', id: 'accounting', detail: r.data.codigo ? `${r.data.codigo}${r.data.tipo} ${r.data.epigrafe}`.trim() : 'sin actividad' });
    return { actividad: getActividad() };
  });

  // Calendario fiscal (`plazosfiscales.ts`): Skyway avisa, no presenta ni paga nada.
  app.get('/api/accounting/plazos', async (req, reply) => {
    const r = z.object({ year: z.coerce.number().int().min(2020).max(2100) }).safeParse(req.query ?? {});
    if (!r.success) return reply.code(400).send({ error: 'Indica el año.', code: 'validation' });
    return { year: r.data.year, regimenIva: getRegimenIva(), plazos: listarPlazos(r.data.year) };
  });

  app.post('/api/accounting/plazos/:id/presentado', async (req, reply) => {
    const { id } = req.params as { id: string };
    const r = z.object({ presentado: z.boolean() }).strict().safeParse(req.body ?? {});
    if (!r.success) return reply.code(400).send({ error: 'Indica si está presentado.', code: 'validation' });
    const plazo = marcarPresentado(id, r.data.presentado, currentUser(req)!.email);
    if (!plazo) return reply.code(404).send({ error: 'El plazo no existe.', code: 'not_found' });
    audit(req, r.data.presentado ? 'tax_deadline_filed' : 'tax_deadline_unfiled', { type: 'system', id: 'accounting', detail: id });
    return { plazo };
  });

  // Las fechas y el régimen, fuera de `RUTAS_GESTION`: con la sesión de Skyway o un token de la administración.
  app.put('/api/accounting/plazos/:id', { preHandler: sesionOToken }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const r = plazoSchema.safeParse(req.body ?? {});
    if (!r.success) return reply.code(400).send({ error: r.error.issues[0]?.message ?? 'Revisa las fechas.', code: 'validation' });
    const antes = listarPlazos(Number(/20\d{2}/.exec(id)?.[0] ?? 0)).find((p) => p.id === id);
    const cambio = cambiarPlazo(id, r.data);
    if (cambio === null) return reply.code(404).send({ error: 'El plazo no existe.', code: 'not_found' });
    if (typeof cambio === 'string') return reply.code(400).send({ error: cambio, code: 'validation' });
    audit(req, 'tax_deadline_updated', { type: 'system', id: 'accounting', detail: `${id}: ${cambio.desde} a ${cambio.hasta}` });
    avisarSinSesion(req, `Plazo fiscal cambiado: ${id}`, antes ? diferencias(antes, cambio) : `${cambio.desde} a ${cambio.hasta}`);
    return { plazo: cambio };
  });

  app.put('/api/accounting/regimen-iva', { preHandler: sesionOToken }, async (req, reply) => {
    const r = z.object({ regimen: z.enum(['trimestral', 'anual']) }).strict().safeParse(req.body ?? {});
    if (!r.success) return reply.code(400).send({ error: 'El régimen de IVA es trimestral o anual.', code: 'validation' });
    const antes = getRegimenIva();
    setRegimenIva(r.data.regimen);
    avisarSinSesion(req, 'Régimen de IVA cambiado', diferencias({ regimen: antes }, { regimen: r.data.regimen }));
    audit(req, 'tax_vat_period_updated', { type: 'system', id: 'accounting', detail: r.data.regimen });
    return { regimenIva: getRegimenIva() };
  });

  // Exportación CSV para la contabilidad de la empresa.
  app.get('/api/accounting/export.csv', async (req, reply) => {
    const rows = facturasDelLibro();
    audit(req, 'accounting_exported', { type: 'system', id: 'accounting', detail: `${rows.length} facturas` });
    reply.header('Content-Disposition', 'attachment; filename="contabilidad-skyway.csv"');
    reply.type('text/csv; charset=utf-8');
    return libroRegistroCsv(rows);
  });
}
