import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertWorkspaceAccess, requireAdmin, requireAuth } from '../auth';
import { audit } from '../audit';
import { anotarRebaja, bajoCatalogo, importe, rebajaDeSuscripcion } from '../avisoprecios';
import { alCambiarCantidad } from '../buzonescontratados';
import { programarBuzonesContratados } from '../cuentacorreo';
import { guardarMesesTerminados } from '../minutoscuenta';
import { bajaDeExcesoBloqueada } from '../tope';
import {
  PRIMERA_CUOTA_MESES_MAX,
  cancelPendingCharge,
  createPendingCharge,
  createSubscription,
  deleteSubscription,
  getPendingCharge,
  getPlan,
  getProduct,
  getProject,
  getService,
  getSubscription,
  getWorkspace,
  listPendingCharges,
  listProducts,
  listSubscriptions,
  updateSubscription,
} from '../db';
import { getBillingProfile } from '../company';
import { DominioTrasladadoError, incorporarDominio } from '../dominiotrasladado';
import { PendingChargeRow, ProductRow, SubscriptionRow, WorkspaceRow } from '../types';
import { sumarMeses } from '../util';

const MONEY = 100_000_00;

/** Cómo se nombra una suscripción en el aviso de precios. */
function deQuien(sub: SubscriptionRow, product: ProductRow | undefined): string {
  return `Cuota de «${getWorkspace(sub.workspace_id)?.name ?? sub.workspace_id}» a «${product?.name ?? sub.product_id}»`;
}

/**
 * Moneda de facturación de la cuenta: la de su plan CONTRATADO o, sin plan, la del
 * emisor. Es el mismo criterio que `generateCycleDraft`; pasar por `workspacePlan`
 * (que cae al plan por defecto como respaldo informativo) validaba aquí contra una
 * moneda que el ciclo no usa, y una cuenta sin plan podía contratar en la divisa
 * del plan por defecto para abortar después con «divisas mezcladas». Una factura
 * tiene una sola moneda: contratar en otra sumaría céntimos sin conversión.
 */
export function workspaceCurrency(ws: WorkspaceRow): string {
  const plan = ws.plan_id ? getPlan(ws.plan_id) : undefined;
  return (plan?.currency ?? getBillingProfile().currency).toUpperCase();
}

function publicSubscription(s: SubscriptionRow, product: ProductRow | undefined) {
  return {
    id: s.id,
    workspace_id: s.workspace_id,
    product_id: s.product_id,
    product_name: product?.name ?? 'Producto eliminado',
    category: product?.category ?? 'custom',
    // Servicio al que pertenece: con él, las cuotas y los pagos únicos de una misma venta se leen juntos.
    service_group: product?.service_group ?? null,
    billing_model: product?.billing_model ?? 'subscription',
    meter: product?.meter ?? null,
    unit: product?.unit ?? '',
    service_id: s.service_id,
    qty: s.qty,
    // Precio efectivo: el congelado si existe, o el vivo del catálogo.
    unit_cents: s.unit_cents ?? product?.price_cents ?? 0,
    frozen: s.unit_cents !== null,
    currency: s.currency,
    interval: s.interval,
    status: s.status,
    anchor_day: s.anchor_day,
    started_at: s.started_at,
    cancelled_at: s.cancelled_at,
    // Buzones que da cada unidad mientras se paga (0 = ninguno).
    mailboxes: s.mailboxes,
  };
}

function publicCharge(c: PendingChargeRow, product: ProductRow | undefined) {
  return {
    id: c.id,
    product_id: c.product_id ?? null,
    category: product?.category ?? 'custom',
    service_group: product?.service_group ?? null,
    label: c.label,
    kind: c.kind,
    qty: c.qty,
    unit_cents: c.unit_cents,
    tax_rate: c.tax_rate,
    irpf_rate: c.irpf_rate,
    status: c.status,
    created_at: c.created_at,
  };
}

export async function subscriptionRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  // Suscripciones + cargos pendientes de un workspace (los ve la cuenta; los gestiona el admin).
  app.get('/api/workspaces/:id/subscriptions', async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    const products = new Map(listProducts(true).map((p) => [p.id, p]));
    return {
      subscriptions: listSubscriptions(id).map((s) => publicSubscription(s, products.get(s.product_id))),
      charges: listPendingCharges(id, 'pending').map((c) => publicCharge(c, c.product_id ? products.get(c.product_id) : undefined)),
    };
  });

  app.post('/api/workspaces/:id/subscriptions', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    const body = z
      .object({
        productId: z.string().trim().min(1),
        qty: z.coerce.number().min(0).max(1_000_000).default(1),
        serviceId: z.string().trim().nullable().optional(),
        // Precio a congelar; omitir para seguir el precio vivo del catálogo.
        unitCents: z.coerce.number().int().min(0).max(MONEY).nullable().optional(),
        // Meses hasta la primera cuota; omitir para aplicar los del producto (0 = desde este ciclo).
        firstChargeMonths: z.coerce.number().int().min(0).max(PRIMERA_CUOTA_MESES_MAX).optional(),
      })
      .parse(req.body);
    // La cuota puede pertenecer a la cuenta sin un servicio concreto. Si se
    // selecciona uno, su proyecto tiene que pertenecer a la misma cuenta.
    if (body.serviceId != null) {
      const service = getService(body.serviceId);
      if (!service || getProject(service.project_id)?.workspace_id !== id) {
        return reply.code(400).send({ error: 'El servicio seleccionado no pertenece a esta cuenta.', code: 'invalid_service' });
      }
    }
    const product = getProduct(body.productId);
    if (!product || product.archived) return reply.code(400).send({ error: 'Producto del catálogo no válido' });
    // Un producto de pago único NO es una suscripción: como línea recurrente se
    // cobraría en cada ciclo. Se contrata como cargo puntual (`/charges`), que lo
    // incluye una sola vez en la próxima factura.
    if (product.billing_model === 'flat_one_off') {
      return reply.code(400).send({ error: 'Es un producto de pago único: añádelo como pago único, no como cuota (se cobraría en cada ciclo).' });
    }
    const currency = workspaceCurrency(ws);
    if (product.currency.toUpperCase() !== currency) {
      return reply.code(400).send({ error: `El producto está en ${product.currency.toUpperCase()} y esta cuenta factura en ${currency}. Una factura no puede mezclar monedas.` });
    }
    const interval: SubscriptionRow['interval'] = product.interval === 'yearly' ? 'yearly' : 'monthly';
    // Cuota con la primera aplazada (solo las de cuota fija): la suscripción
    // nace con el inicio en esa fecha y el ciclo no la cobra antes.
    const aplazada = product.billing_model === 'subscription' ? body.firstChargeMonths ?? product.first_charge_months ?? 0 : 0;
    const sub = createSubscription({
      workspace_id: id,
      product_id: product.id,
      service_id: body.serviceId ?? null,
      qty: body.qty,
      unit_cents: body.unitCents ?? null,
      currency: product.currency,
      interval,
      status: 'active',
      anchor_day: ws.billing_day,
      started_at: sumarMeses(Date.now(), aplazada),
      cancelled_at: null,
    });
    programarBuzonesContratados(id);
    audit(req, 'subscription_created', { type: 'workspace', id, detail: aplazada > 0 ? `${product.name} · primera cuota a los ${aplazada} meses` : product.name });
    if (body.unitCents != null) {
      anotarRebaja(req, `Cuota de «${ws.name}» a «${product.name}»`, bajoCatalogo(body.unitCents, product.price_cents, product.currency), { type: 'workspace', id });
    }
    reply.code(201);
    return { subscription: publicSubscription(sub, product) };
  });

  // Dominio que el cliente ya tenía y ha trasladado a Nubimio: su cuota anual, desde la caducidad que da el registrador.
  app.post('/api/workspaces/:id/dominios-trasladados', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    const body = z
      .object({
        dominio: z.string().trim().toLowerCase().min(4).max(80),
        // Precio pactado; omitir para el del catálogo. 0 = incluido en un plan.
        unitCents: z.coerce.number().int().min(0).max(MONEY).optional(),
      })
      .strict()
      .parse(req.body);
    try {
      const r = await incorporarDominio(ws, body.dominio, { unitCents: body.unitCents, moneda: workspaceCurrency(ws) });
      audit(req, 'domain_transferred_in', { type: 'workspace', id, detail: `${r.dominio} · ${r.registrador} · caduca el ${new Date(r.expiraMs).toISOString().slice(0, 10)}` });
      anotarRebaja(req, `Dominio ${r.dominio} de «${ws.name}»`, bajoCatalogo(r.subscription.unit_cents ?? 0, r.product.price_cents, r.product.currency), { type: 'workspace', id });
      reply.code(201);
      return { dominio: r.dominio, registrador: r.registrador, expiraAt: r.expiraMs, subscription: publicSubscription(r.subscription, r.product) };
    } catch (err) {
      if (err instanceof DominioTrasladadoError) return reply.code(err.status).send({ error: err.message, code: err.code });
      throw err;
    }
  });

  app.patch('/api/subscriptions/:subId', { preHandler: requireAdmin }, async (req, reply) => {
    const { subId } = req.params as { subId: string };
    const sub = getSubscription(subId);
    if (!sub) return reply.code(404).send({ error: 'Cuota no encontrada' });
    const body = z
      .object({
        qty: z.coerce.number().min(0).max(1_000_000).optional(),
        unitCents: z.coerce.number().int().min(0).max(MONEY).nullable().optional(),
        status: z.enum(['active', 'paused', 'cancelled']).optional(),
      })
      .parse(req.body);
    // Falla cerrado: una cuenta `ampliable` no se queda sin quien cobre su exceso.
    if (body.status !== undefined && body.status !== 'active') {
      const bloqueo = bajaDeExcesoBloqueada(sub);
      if (bloqueo) return reply.code(409).send({ error: bloqueo, code: 'overage_product_required' });
    }
    const fields: Record<string, unknown> = {};
    // Los buzones que dejan de renovarse siguen siendo suyos hasta el final del periodo pagado.
    if (body.qty !== undefined) Object.assign(fields, { qty: body.qty }, alCambiarCantidad(sub, body.qty));
    if (body.unitCents !== undefined) fields.unit_cents = body.unitCents;
    if (body.status !== undefined) {
      fields.status = body.status;
      // Igual que en las claves: el cambio hecho a mano se marca como manual, para
      // que el pago de una factura no lo deshaga al revivir lo que cortó la mora.
      fields.paused_by = body.status === 'active' ? null : 'manual';
      if (body.status === 'cancelled') fields.cancelled_at = Date.now();
    }
    if (body.qty !== undefined) guardarMesesTerminados(sub.workspace_id);
    updateSubscription(subId, fields);
    programarBuzonesContratados(sub.workspace_id);
    audit(req, 'subscription_updated', { type: 'workspace', id: sub.workspace_id, detail: body.status ?? 'edición' });
    const product = getProduct(sub.product_id);
    const despues = getSubscription(subId)!;
    anotarRebaja(req, deQuien(sub, product), rebajaDeSuscripcion(sub, despues, product?.price_cents ?? 0), { type: 'workspace', id: sub.workspace_id });
    return { subscription: publicSubscription(despues, product) };
  });

  app.delete('/api/subscriptions/:subId', { preHandler: requireAdmin }, async (req, reply) => {
    const { subId } = req.params as { subId: string };
    const sub = getSubscription(subId);
    if (!sub) return reply.code(404).send({ error: 'Cuota no encontrada' });
    const bloqueo = bajaDeExcesoBloqueada(sub);
    if (bloqueo) return reply.code(409).send({ error: bloqueo, code: 'overage_product_required' });
    guardarMesesTerminados(sub.workspace_id);
    deleteSubscription(subId);
    programarBuzonesContratados(sub.workspace_id);
    audit(req, 'subscription_deleted', { type: 'workspace', id: sub.workspace_id });
    anotarRebaja(req, deQuien(sub, getProduct(sub.product_id)), ['eliminada'], { type: 'workspace', id: sub.workspace_id });
    return { ok: true };
  });

  // Cargo puntual: se acumula para la próxima factura del ciclo.
  app.post('/api/workspaces/:id/charges', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    const body = z
      .object({
        // Producto del catálogo (p. ej. de pago único): autocompleta concepto, precio e impuestos.
        productId: z.string().trim().nullable().optional(),
        label: z.string().trim().min(1).max(120).optional(),
        qty: z.coerce.number().min(0).max(1_000_000).default(1),
        unitCents: z.coerce.number().int().min(-MONEY).max(MONEY).optional(),
        taxRate: z.coerce.number().min(0).max(100).optional(),
        irpfRate: z.coerce.number().min(0).max(100).optional(),
      })
      .parse(req.body);
    const product = body.productId ? getProduct(body.productId) : undefined;
    if (body.productId && (!product || product.archived)) {
      return reply.code(400).send({ error: 'Producto del catálogo no válido' });
    }
    const currency = workspaceCurrency(ws);
    if (product && product.currency.toUpperCase() !== currency) {
      return reply.code(400).send({ error: `El producto está en ${product.currency.toUpperCase()} y esta cuenta factura en ${currency}. Una factura no puede mezclar monedas.` });
    }
    // Con producto: concepto, precio e IVA salen del catálogo (editables). Sin
    // producto: cargo libre, que exige un concepto. El precio pactado por línea
    // (unitCents) siempre prevalece sobre el del catálogo.
    const label = (body.label ?? product?.name ?? '').trim();
    if (!label) return reply.code(400).send({ error: 'Indica un concepto para el cargo.' });
    const defaultRate = product ? (product.tax_exempt ? 0 : product.tax_rate) : 21;
    const charge = createPendingCharge({
      workspace_id: id,
      product_id: product?.id ?? null,
      label,
      kind: product ? 'product' : 'custom',
      qty: body.qty,
      unit_cents: body.unitCents ?? product?.price_cents ?? 0,
      tax_rate: body.taxRate ?? defaultRate,
      irpf_rate: body.irpfRate ?? product?.irpf_rate ?? 0,
    });
    audit(req, 'charge_added', { type: 'workspace', id, detail: label });
    anotarRebaja(req, `Cargo «${label}» de «${ws.name}»`, bajoCatalogo(charge.unit_cents, product?.price_cents ?? null, currency), { type: 'workspace', id });
    reply.code(201);
    return { charge: publicCharge(charge, product) };
  });

  app.delete('/api/charges/:chargeId', { preHandler: requireAdmin }, async (req, reply) => {
    const { chargeId } = req.params as { chargeId: string };
    const charge = getPendingCharge(chargeId);
    if (!charge) return reply.code(404).send({ error: 'Cargo no encontrado' });
    cancelPendingCharge(chargeId);
    audit(req, 'charge_cancelled', { type: 'workspace', id: charge.workspace_id });
    const cuenta = getWorkspace(charge.workspace_id);
    const total = importe(charge.qty * charge.unit_cents, cuenta ? workspaceCurrency(cuenta) : '').trim();
    anotarRebaja(req, `Cargo «${charge.label}» de «${cuenta?.name ?? charge.workspace_id}»`, [`${total} → eliminado`], { type: 'workspace', id: charge.workspace_id });
    return { ok: true };
  });
}
