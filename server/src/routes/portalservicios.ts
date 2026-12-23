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
 *   SOLO si la petición es prudente (`motivoSinPresupuestoAutomatico`, en
 *   `ampliaciones.ts`, que comparte con WhatsApp): al
 *   aceptarlo, las cuotas y la activación (tope de IA, recursos, plan) entran
 *   antes de cobrar nada, así que lo que no sea razonable pasa a revisión
 *   manual en «Solicitudes», con el motivo en `meta`. Nunca es un error.
 * - Cada ruta pasa por `requirePortalOwner`: otra cuenta responde 403.
 */
import { FastifyError, FastifyInstance } from 'fastify';
import { ZodError, z } from 'zod';
import { motivoSinPresupuestoAutomatico, pedirAmpliacion } from '../ampliaciones';
import { ofertaBuzonAdicional } from '../buzonescontratados';
import { getBillingProfile } from '../company';
import { listProducts } from '../db';
import { parseProvision } from '../provision';
import { portalAudit, portalAuth, portalError, requirePortalOwner } from '../portalauth';
import { QuoteError, getQuoteSettings } from '../quotes';
import { dentroDelLimite, limiteAmpliaciones } from '../ratelimit';
import { accountCurrency, productInterval, quotableProduct } from './launch';

/**
 * Cantidad máxima de una línea en una petición del Área de clientes: más que
 * esto no es una ampliación sino una conversación con la administración.
 */
const MAX_QTY_PETICION = 100;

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
    const r = await pedirAmpliacion({
      ws,
      userEmail: user.email,
      externalId: body.externalId,
      items: body.items,
      message: body.message,
      notaInterna: 'Creado automáticamente desde una petición de ampliación del Área de clientes.',
      alCrear: (id, detail) => portalAudit(req, 'portal_upgrade_requested', { type: 'request', id, detail }),
      alFallar: (err) => req.log.error(err),
    });
    return { requestId: r.requestId, created: r.created, quote: r.quote };
  });
}
