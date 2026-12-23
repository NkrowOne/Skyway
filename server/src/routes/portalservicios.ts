/**
 * Ampliar servicios desde el Área de clientes (`/api/portal/accounts/:ws/*`):
 * qué se ofrece (`catalog`) y la petición de ampliación (`upgrades`).
 *
 * - Solo precio de venta (la tarifa del catálogo): nunca costes, notas ni lo
 *   que activa cada producto por dentro.
 * - El buzón adicional se ofrece solo a la cuenta a la que le corresponde y hasta
 *   lo que admite su plan de correo (`ofertaBuzonAdicional`), aunque su producto no
 *   esté en el catálogo del Área: su precio depende de lo que ya tiene contratado.
 *   Su cuota empieza siempre al cobrar.
 * - Toda ampliación es una solicitud (`kind: 'change'`) idempotente por
 *   `externalId` dentro de la cuenta. Con `autoQuoteUpgrades`, además, el
 *   presupuesto de la cuenta con esas líneas se crea y se envía solo, pero
 *   SOLO si la petición es prudente (`motivoSinPresupuestoAutomatico`): al
 *   aceptarlo, las cuotas y la activación (tope de IA, recursos, plan) entran
 *   antes de cobrar nada, así que lo que no sea razonable pasa a revisión
 *   manual en «Solicitudes», con el motivo en `meta`. Nunca es un error.
 * - Cada ruta pasa por `requirePortalOwner`: otra cuenta responde 403.
 */
import { FastifyError, FastifyInstance } from 'fastify';
import { ZodError, z } from 'zod';
import { workspaceOverdueCents } from '../billingauto';
import { ofertaBuzonAdicional } from '../buzonescontratados';
import { getBillingProfile } from '../company';
import { getProduct, listProducts, transaction } from '../db';
import { ProvisionKind, parseProvision } from '../provision';
import { portalAudit, portalAuth, portalError, requirePortalOwner } from '../portalauth';
import { isWorkspaceActive } from '../quota';
import { AUTO_UPGRADE_ACTOR, QuoteError, countAutoUpgradeQuotes, createQuote, enviarPresupuestoPendiente, getQuote, getQuoteSettings, registrarEnvio } from '../quotes';
import { dentroDelLimite, limiteAmpliaciones } from '../ratelimit';
import { finDeContrato } from '../legal';
import { WorkspaceRow } from '../types';
import { createRequest, encodeRequestItems, getRequest, linkRequestQuote } from '../requests';
import { accountCurrency, catalogQuoteLines, customerFromWorkspace, productInterval, quotableProduct } from './launch';

/**
 * Cantidad máxima de una línea en una petición del Área de clientes: más que
 * esto no es una ampliación sino una conversación con la administración.
 */
const MAX_QTY_PETICION = 100;

/**
 * Tipos de producto cuya activación cambia la cuenta entera (plan de alojamiento,
 * correo, IA con su tope mensual): en un presupuesto automático, una sola unidad
 * en total por tipo. Pedir 999 «más tope de IA» y aceptarlo multiplicaba el tope
 * antes de pagar nada.
 */
const TIPOS_DE_UNA_UNIDAD: ReadonlySet<ProvisionKind> = new Set(['ai', 'mail', 'hosting_plan']);

/** En el resto de productos (recursos, servicios sin activación), como mucho estas unidades por producto. */
const MAX_QTY_AUTOMATICA = 10;

/** Ampliaciones presupuestadas solas por cuenta en 24 horas; las siguientes van a revisión. */
const MAX_AUTOMATICAS_24H = 3;

const DIA_MS = 24 * 60 * 60_000;

/**
 * Motivo por el que esta ampliación NO se presupuesta sola (va a revisión
 * manual), o null si se puede. Las cantidades se suman por producto y por tipo:
 * repartir 20 líneas de una unidad no sortea el tope.
 */
function motivoSinPresupuestoAutomatico(ws: WorkspaceRow, items: { productId: string; qty: number }[]): string | null {
  const porTipo = new Map<ProvisionKind, number>();
  const porProducto = new Map<string, number>();
  for (const i of items) {
    porProducto.set(i.productId, (porProducto.get(i.productId) ?? 0) + i.qty);
    const kind = parseProvision(getProduct(i.productId)?.provision).kind;
    if (TIPOS_DE_UNA_UNIDAD.has(kind)) porTipo.set(kind, (porTipo.get(kind) ?? 0) + i.qty);
  }
  if ([...porTipo.values()].some((n) => n > 1)) {
    return 'Cantidad mayor que 1 en un plan, el correo o la IA: requiere revisión.';
  }
  if ([...porProducto.values()].some((n) => n > MAX_QTY_AUTOMATICA)) {
    return `Cantidad mayor que ${MAX_QTY_AUTOMATICA} en un mismo servicio: requiere revisión.`;
  }
  // Al corriente: la cuenta activa, sin corte por impago y sin saldo vencido (el
  // mismo cálculo que la morosidad, `workspaceOverdueCents`).
  if (!isWorkspaceActive(ws)) return 'La cuenta no está activa.';
  if (finDeContrato(ws.id) !== null) return 'El contrato de la cuenta ha terminado.';
  if (ws.ai_suspended || (ws.dunning_stage ?? 0) > 0) return 'La cuenta tiene el servicio suspendido o avisos por impago.';
  if (workspaceOverdueCents(ws.id) > 0) return 'La cuenta tiene facturas vencidas.';
  if (countAutoUpgradeQuotes(ws.id, Date.now() - DIA_MS) >= MAX_AUTOMATICAS_24H) {
    return `La cuenta ya tiene ${MAX_AUTOMATICAS_24H} ampliaciones presupuestadas automáticamente en las últimas 24 horas.`;
  }
  return null;
}

const upgradesSchema = z.object({
  externalId: z.string().trim().min(8, 'El identificador debe tener entre 8 y 80 caracteres.').max(80, 'El identificador debe tener entre 8 y 80 caracteres.'),
  items: z
    .array(
      z.object({
        productId: z.string().trim().min(1).max(60),
        qty: z.number().int('La cantidad debe ser un número entero.').min(1).max(MAX_QTY_PETICION, `La cantidad máxima es ${MAX_QTY_PETICION}.`),
      }),
    )
    .min(1, 'Elige al menos un servicio.')
    .max(20, 'Como máximo 20 servicios por petición.'),
  message: z.string().trim().max(2000).optional(),
});

function validationErrors(err: ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of err.issues) {
    const campo = issue.path.join('.') || '_';
    if (!out[campo]) out[campo] = issue.message;
  }
  return out;
}

export async function portalServiciosRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', portalAuth);
  app.addHook('preHandler', requirePortalOwner);

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof QuoteError) return portalError(reply, err.status, err.code, err.message, err.errors ? { errors: err.errors } : {});
    if (err instanceof ZodError) return portalError(reply, 400, 'validation', 'Revisa los datos del formulario.', { errors: validationErrors(err) });
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
    if (status < 500) return portalError(reply, status, status === 413 ? 'payload_too_large' : 'validation', 'La petición no es válida.');
    req.log.error(err);
    return portalError(reply, 500, 'internal', 'Se ha producido un error interno. Vuelve a intentarlo más tarde.');
  });

  app.get('/api/portal/accounts/:ws/catalog', async (req) => {
    const ws = req.portalWorkspace!;
    const currency = accountCurrency(ws);
    const buzon = ofertaBuzonAdicional(ws.id, currency);
    const items = listProducts(false)
      .filter((p) => quotableProduct(p) && (p.portal_offer === 1 || p.id === buzon?.product.id) && p.currency.toUpperCase() === currency)
      .map((p) => {
        return {
          id: p.id,
          name: p.name,
          description: p.description ?? '',
          category: p.category,
          serviceGroup: p.service_group ?? null,
          kind: parseProvision(p.provision).kind,
          priceCents: p.price_cents,
          interval: productInterval(p),
          unit: p.unit,
          taxRate: p.tax_exempt ? 0 : p.tax_rate,
          // Es el buzón adicional de esta cuenta y cuántos puede pedir (null = sin máximo propio).
          extraMailbox: p.id === buzon?.product.id,
          maxQty: p.id === buzon?.product.id ? buzon.maxQty : null,
        };
      });
    return { currency: currency || getBillingProfile().currency, autoQuote: getQuoteSettings().autoQuoteUpgrades && motivoSinPresupuestoAutomatico(ws, []) === null, items };
  });

  app.post('/api/portal/accounts/:ws/upgrades', async (req, reply) => {
    const ws = req.portalWorkspace!;
    const user = req.portalUser!;
    const parsed = upgradesSchema.safeParse(req.body ?? {});
    if (!parsed.success) return portalError(reply, 400, 'validation', 'Revisa los datos del formulario.', { errors: validationErrors(parsed.error) });
    const body = parsed.data;
    // Cada petición puede mandar un presupuesto al correo de facturación, que elige el cliente: tope por cuenta.
    if (!(await dentroDelLimite(req, reply, limiteAmpliaciones))) return reply;
    const currency = accountCurrency(ws);
    const buzon = ofertaBuzonAdicional(ws.id, currency);
    const buzonesPedidos = body.items.reduce((n, i) => n + (i.productId === buzon?.product.id ? i.qty : 0), 0);
    if (buzon && buzonesPedidos > buzon.maxQty) {
      const n = body.items.findIndex((i) => i.productId === buzon.product.id);
      throw new QuoteError(400, 'validation', 'Revisa la cantidad.', { [`items.${n}.qty`]: `La cantidad máxima es ${buzon.maxQty}.` });
    }
    // Antes de guardar nada: lo que no se ofrece en el Área de clientes no se pide por aquí.
    const lines = catalogQuoteLines(
      body.items.map((i) => ({ productId: i.productId, qty: i.qty })),
      { currency, portalOnly: true, tambien: buzon?.product.id },
    );
    const items = body.items.map((i) => ({ productId: i.productId, name: getProduct(i.productId)?.name ?? i.productId, qty: i.qty }));
    const resumen = items.map((i) => `· ${i.qty} × ${i.name}`).join('\n');
    // Se decide antes de guardar la solicitud para anotar el motivo en ella; entre
    // contar y crear el presupuesto no hay ningún `await`, así que dos peticiones
    // simultáneas no pueden pasar las dos del cupo de 24 horas.
    const automatico = getQuoteSettings().autoQuoteUpgrades;
    const motivo = automatico ? motivoSinPresupuestoAutomatico(ws, body.items) : null;
    // La solicitud, su presupuesto y el correo pendiente se guardan a la vez: un corte no deja al cliente sin él.
    const { r, quoteId } = transaction(() => {
      const r = createRequest({
        externalId: body.externalId,
        kind: 'change',
        source: 'portal',
        name: (ws.contact_name || user.email).slice(0, 120),
        company: ws.name,
        email: user.email,
        subject: 'Ampliación de servicios',
        message: [body.message, `Servicios solicitados:\n${resumen}`].filter(Boolean).join('\n\n'),
        // El motivo lo ve la administración en «Solicitudes»: por qué esta no llegó con presupuesto.
        meta: { items: encodeRequestItems(items), ...(motivo ? { autoQuoteSkipped: motivo } : {}) },
        workspaceId: ws.id,
        userEmail: user.email,
      });
      if (!r.created) return { r, quoteId: getRequest(r.id)?.quoteId ?? null };
      portalAudit(req, 'portal_upgrade_requested', { type: 'request', id: r.id, detail: `${items.map((i) => `${i.qty}×${i.productId}`).join(', ')}${motivo ? ` · a revisión: ${motivo}` : ''}` });
      if (!automatico || motivo) return { r, quoteId: null };
      let quoteId: string | null = null;
      try {
        const settings = getQuoteSettings();
        const q = transaction(() => {
          const nuevo = createQuote(
            {
              ...customerFromWorkspace(ws),
              requestId: r.id,
              title: 'Ampliación de servicios',
              intro: settings.defaultIntro,
              terms: settings.defaultTerms,
              notesInternal: 'Creado automáticamente desde una petición de ampliación del Área de clientes.',
              lines,
              currency,
              ...(buzonesPedidos > 0 ? { recurringStart: 'on_payment' as const } : {}),
            },
            AUTO_UPGRADE_ACTOR,
          );
          linkRequestQuote(r.id, nuevo.id);
          return nuevo;
        });
        quoteId = q.id;
        registrarEnvio(q, { automatico: true }, 'sistema');
      } catch (err) {
        // La petición queda registrada: sin presupuesto automático, lo prepara la administración.
        if (!(err instanceof QuoteError)) req.log.error(err);
      }
      return { r, quoteId };
    });
    // También al repetir la petición: si se cortó antes de enviar el correo, sale ahora.
    if (quoteId) await enviarPresupuestoPendiente(quoteId);
    const q = quoteId ? getQuote(quoteId) : null;
    // Un borrador no existe para el cliente: solo se le enseña lo enviado.
    const quote = q && q.version > 0 && q.status !== 'draft' && q.status !== 'cancelled' ? { id: q.id, number: q.number, status: q.status } : null;
    return { requestId: r.id, created: r.created, quote };
  });
}
