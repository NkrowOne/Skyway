/**
 * Ampliar servicios desde el Área de clientes (`/api/portal/accounts/:ws/*`):
 * qué se ofrece (`catalog`) y la petición de ampliación (`upgrades`).
 *
 * - Solo precio de venta (la tarifa del catálogo): nunca costes, notas ni lo
 *   que activa cada producto por dentro.
 * - Toda ampliación es una solicitud (`kind: 'change'`) idempotente por
 *   `externalId`. Con `autoQuoteUpgrades`, además, el presupuesto de la cuenta
 *   con esas líneas se crea y se envía solo: el cliente lo acepta como
 *   cualquier otro y la activación sigue el camino de siempre.
 * - Cada ruta pasa por `requirePortalOwner`: otra cuenta responde 403.
 */
import { FastifyError, FastifyInstance } from 'fastify';
import { ZodError, z } from 'zod';
import { getBillingProfile } from '../company';
import { getProduct, listProducts } from '../db';
import { parseProvision } from '../provision';
import { portalAudit, portalAuth, portalError, requirePortalOwner } from '../portalauth';
import { QuoteError, createQuote, getQuote, getQuoteSettings, sendQuote } from '../quotes';
import { createRequest, encodeRequestItems, getRequest, linkRequestQuote } from '../requests';
import { accountCurrency, catalogQuoteLines, customerFromWorkspace, productPeriod, quotableProduct } from './launch';

const upgradesSchema = z.object({
  externalId: z.string().trim().min(8, 'El identificador debe tener entre 8 y 80 caracteres.').max(80, 'El identificador debe tener entre 8 y 80 caracteres.'),
  items: z
    .array(z.object({ productId: z.string().trim().min(1).max(60), qty: z.number().int('La cantidad debe ser un número entero.').min(1).max(999) }))
    .min(1, 'Elige al menos un servicio.')
    .max(20, 'Como mucho 20 servicios por petición.'),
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
    const items = listProducts(false)
      .filter((p) => quotableProduct(p) && p.portal_offer === 1 && p.currency.toUpperCase() === currency)
      .map((p) => {
        const period = productPeriod(p);
        return {
          id: p.id,
          name: p.name,
          description: p.description ?? '',
          category: p.category,
          kind: parseProvision(p.provision).kind,
          priceCents: p.price_cents,
          interval: period === 'once' ? ('one_off' as const) : period,
          unit: p.unit,
          taxRate: p.tax_exempt ? 0 : p.tax_rate,
        };
      });
    return { currency: currency || getBillingProfile().currency, autoQuote: getQuoteSettings().autoQuoteUpgrades, items };
  });

  app.post('/api/portal/accounts/:ws/upgrades', async (req, reply) => {
    const ws = req.portalWorkspace!;
    const user = req.portalUser!;
    const parsed = upgradesSchema.safeParse(req.body ?? {});
    if (!parsed.success) return portalError(reply, 400, 'validation', 'Revisa los datos del formulario.', { errors: validationErrors(parsed.error) });
    const body = parsed.data;
    const currency = accountCurrency(ws);
    // Antes de guardar nada: lo que no se ofrece en el Área de clientes no se pide por aquí.
    const lines = catalogQuoteLines(
      body.items.map((i) => ({ productId: i.productId, qty: i.qty })),
      { currency, portalOnly: true },
    );
    const items = body.items.map((i) => ({ productId: i.productId, name: getProduct(i.productId)?.name ?? i.productId, qty: i.qty }));
    const resumen = items.map((i) => `· ${i.qty} × ${i.name}`).join('\n');
    const r = createRequest({
      externalId: body.externalId,
      kind: 'change',
      source: 'portal',
      name: (ws.contact_name || user.email).slice(0, 120),
      company: ws.name,
      email: user.email,
      subject: 'Ampliación de servicios',
      message: [body.message, `Servicios pedidos:\n${resumen}`].filter(Boolean).join('\n\n'),
      meta: { items: encodeRequestItems(items) },
      workspaceId: ws.id,
      userEmail: user.email,
    });
    const ver = (quoteId: string | null) => {
      const q = quoteId ? getQuote(quoteId) : null;
      // Un borrador no existe para el cliente: solo se le enseña lo enviado.
      return q && q.version > 0 && q.status !== 'draft' && q.status !== 'cancelled' ? { id: q.id, number: q.number, status: q.status } : null;
    };
    if (!r.created) {
      return { requestId: r.id, created: false, quote: ver(getRequest(r.id)?.quoteId ?? null) };
    }
    portalAudit(req, 'portal_upgrade_requested', { type: 'request', id: r.id, detail: items.map((i) => `${i.qty}×${i.productId}`).join(', ') });

    let quote: { id: string; number: string; status: string } | null = null;
    if (getQuoteSettings().autoQuoteUpgrades) {
      try {
        const settings = getQuoteSettings();
        const q = createQuote(
          {
            ...customerFromWorkspace(ws),
            requestId: r.id,
            title: 'Ampliación de servicios',
            intro: settings.defaultIntro,
            terms: settings.defaultTerms,
            notesInternal: 'Creado automáticamente desde una petición de ampliación del Área de clientes.',
            lines,
            currency,
          },
          'sistema (ampliación del Área de clientes)',
        );
        linkRequestQuote(r.id, q.id);
        const enviado = await sendQuote(q, { sendEmail: true }, 'sistema');
        quote = ver(enviado.quote.id);
      } catch (err) {
        // La petición ya está registrada: sin presupuesto automático, lo prepara la administración.
        if (!(err instanceof QuoteError)) req.log.error(err);
      }
    }
    return { requestId: r.id, created: true, quote };
  });
}
