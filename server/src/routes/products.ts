import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireAdmin, requireAuth, requireManager } from '../auth';
import { audit } from '../audit';
import { esBuzonAdicional } from '../buzonescontratados';
import { PRIMERA_CUOTA_MESES_MAX, buzonesPorUnidad, createProduct, deleteProduct, getProduct, listProducts, listTiers, productInUse, replaceTiers, updateProduct } from '../db';
import { anotarRebaja, formaDeCobro, rebajaDeProducto } from '../avisoprecios';
import { MINUTOS_HORA, guardarMesesDeProducto, tarifaHoraCambios } from '../minutoscuenta';
import { sanitizeModules } from '../modules';
import { Provision, parseProvision, provisionRefError, provisionSchema } from '../provision';
import { PriceTierRow, ProductRow } from '../types';
import { safeParse } from '../util';

const MONEY = 100_000_00;

const tierSchema = z.object({
  upTo: z.coerce.number().int().positive().nullable(),
  unitCents: z.coerce.number().int().min(0).max(MONEY),
  flatCents: z.coerce.number().int().min(0).max(MONEY).default(0),
});

/**
 * Los tramos se tarifan en el orden en que llegan (`pricing.ts` los ordena por
 * `sort`, que es ese mismo orden): con topes no ascendentes o con más de un tramo
 * «sin tope» el reparto por tramos sale mal y nadie lo detectaría hasta ver la
 * factura. Se valida al guardarlos.
 */
function tiersError(tiers: { upTo: number | null; unitCents: number; flatCents: number }[]): string | null {
  let prev = 0;
  for (let i = 0; i < tiers.length; i++) {
    const { upTo } = tiers[i];
    if (upTo === null) {
      if (i !== tiers.length - 1) return 'Solo el ÚLTIMO tramo puede quedar sin tope; los anteriores deben tener un límite.';
      continue;
    }
    if (upTo <= prev) return `Los topes de los tramos deben ser crecientes: ${upTo} no supera a ${prev}.`;
    prev = upTo;
  }
  return null;
}

const productSchema = z.object({
  name: z.string().trim().min(1).max(120),
  category: z.enum(['web', 'correo', 'ia', 'app', 'hosting', 'bbdd', 'dominio', 'soporte', 'custom']).default('custom'),
  billingModel: z.enum(['flat_one_off', 'subscription', 'metered', 'tiered']).default('flat_one_off'),
  priceCents: z.coerce.number().int().min(0).max(MONEY).default(0),
  currency: z.string().trim().length(3).toUpperCase().default('EUR'),
  interval: z.enum(['monthly', 'yearly', 'one_off', 'metered']).default('one_off'),
  unit: z.string().trim().max(40).default(''),
  unitSize: z.coerce.number().int().min(1).max(1_000_000_000).default(1),
  meter: z.enum(['cpu_core_hour', 'mem_gb_hour', 'cpu_core_hour_overage', 'mem_gb_hour_overage', 'ai_tokens_in', 'ai_tokens_cache_in', 'ai_tokens_out', 'ai_requests', 'ai_bytes', 'unit']).nullable().default(null),
  tierMode: z.enum(['graduated', 'volume']).nullable().default(null),
  taxRate: z.coerce.number().min(0).max(100).default(21),
  irpfRate: z.coerce.number().min(0).max(100).default(0),
  taxExempt: z.boolean().default(false),
  modules: z.array(z.string()).max(50).default([]),
  description: z.string().trim().max(1000).nullable().default(null),
  active: z.boolean().default(true),
  tiers: z.array(tierSchema).max(20).optional(),
  /** Qué activa al contratarse (ver `provision.ts`). Sin valor, nada (o lo que ya tuviera). */
  provision: provisionSchema.optional(),
  /** Se ofrece en el Área de clientes para ampliar servicios. */
  portalOffer: z.boolean().optional(),
  /** Meses desde la contratación hasta la primera cuota (solo productos de cuota; 0 = desde el primer ciclo). */
  firstChargeMonths: z.coerce.number().int().min(0).max(PRIMERA_CUOTA_MESES_MAX).optional(),
  /** Servicio al que pertenece: el nombre que comparten su pago único y sus cuotas. Vacío = ninguno. */
  serviceGroup: z.string().trim().max(80).nullable().optional(),
  /** Buzones que da cada unidad mientras se paga su cuota (`buzonescontratados.ts`). 0 = ninguno. */
  mailboxes: z.coerce.number().int().min(0).max(1000).optional(),
  /** Producto con el que quien contrata este añade un buzón. Vacío = no se ofrece. */
  extraMailboxProductId: z.string().trim().max(60).nullable().optional(),
  /** Minutos de cambios: incluidos al mes en una cuota; los que cubre un pago único (60 = la hora de cambios). */
  changeMinutes: z.coerce.number().int().min(0).max(6000).optional(),
});

// Un PATCH no aplica los valores por defecto de un alta a los campos que faltan.
const productPatchSchema = productSchema.extend({
  category: productSchema.shape.category.removeDefault(),
  billingModel: productSchema.shape.billingModel.removeDefault(),
  priceCents: productSchema.shape.priceCents.removeDefault(),
  currency: productSchema.shape.currency.removeDefault(),
  interval: productSchema.shape.interval.removeDefault(),
  unit: productSchema.shape.unit.removeDefault(),
  unitSize: productSchema.shape.unitSize.removeDefault(),
  meter: productSchema.shape.meter.removeDefault(),
  tierMode: productSchema.shape.tierMode.removeDefault(),
  taxRate: productSchema.shape.taxRate.removeDefault(),
  irpfRate: productSchema.shape.irpfRate.removeDefault(),
  taxExempt: productSchema.shape.taxExempt.removeDefault(),
  modules: productSchema.shape.modules.removeDefault(),
  description: productSchema.shape.description.removeDefault(),
  active: productSchema.shape.active.removeDefault(),
}).partial();

/**
 * Los buzones se cuentan mientras se paga una cuota: en un pago único no habría
 * hasta cuándo. Y el adicional tiene que poder venderse suelto. Mira solo lo que
 * pide la petición; `propio` es el producto ya cambiado, que puede ser su propio adicional.
 */
function buzonesError(pide: { billingModel: string; mailboxes?: number; extraId?: string | null }, propio?: ProductRow): string | null {
  if ((pide.mailboxes || pide.extraId) && pide.billingModel !== 'subscription') return 'Solo un producto de cuota puede incluir buzones.';
  if (!pide.extraId) return null;
  const extra = pide.extraId === propio?.id ? propio : getProduct(pide.extraId);
  return extra && esBuzonAdicional(extra) ? null : 'El buzón adicional tiene que ser un producto a la venta con cuota anual, sin primera cuota aplazada, que incluya un buzón.';
}

/**
 * Una primera cuota aplazada solo tiene sentido en un producto de cuota fija:
 * un pago único no tiene cuotas y el uso medido se factura cuando se consume.
 * Sobre los campos fusionados.
 */
function primeraCuotaError(merged: { billingModel: string; firstChargeMonths: number }): string | null {
  if (merged.firstChargeMonths > 0 && merged.billingModel !== 'subscription') {
    return 'La primera cuota solo se puede aplazar en un producto de cuota mensual o anual.';
  }
  return null;
}

/**
 * Los minutos de cambios solo tienen sentido en una cuota (incluidos al mes) o
 * en un pago único. El de 60 minutos es la tarifa de la hora de cambios: con
 * dos a la venta no se sabría a qué precio cobrar.
 */
function minutosError(merged: { billingModel: string; changeMinutes: number; activo: boolean }, id: string | null): string | null {
  if (merged.changeMinutes === 0) return null;
  if (merged.billingModel !== 'subscription' && merged.billingModel !== 'flat_one_off') {
    return 'Un producto por uso no puede incluir minutos de cambios.';
  }
  if (merged.billingModel !== 'flat_one_off' || merged.changeMinutes !== MINUTOS_HORA || !merged.activo) return null;
  const otra = tarifaHoraCambios();
  return otra && otra.id !== id ? `La hora de cambios ya es el producto «${otra.name}». Solo puede haber una.` : null;
}

/**
 * Un producto por uso no tiene un precio que presupuestar ni un momento en que
 * «activarse»: ni aprovisiona ni se ofrece en el Área de clientes. Y lo que
 * aprovisiona tiene que apuntar a algo que exista. Sobre los campos fusionados.
 */
function provisionError(merged: { billingModel: string; provision: Provision; portalOffer: boolean }): string | null {
  if ((merged.billingModel === 'metered' || merged.billingModel === 'tiered') && (merged.provision.kind !== 'none' || merged.portalOffer)) {
    return 'Un producto por uso (medido o por tramos) no puede activar servicios ni ofrecerse en el Área de clientes.';
  }
  return provisionRefError(merged.provision);
}

/**
 * Un producto por uso (medido o por tramos) sin medidor no se factura NUNCA: el
 * ciclo salta la suscripción en silencio y el consumo se regala. Se valida sobre
 * los campos ya fusionados con la fila, porque el PATCH es parcial.
 */
function meterError(merged: { billingModel: string; meter: string | null }): string | null {
  if ((merged.billingModel === 'metered' || merged.billingModel === 'tiered') && !merged.meter) {
    return 'Un producto por uso (medido o por tramos) necesita un medidor; sin él nunca se facturaría.';
  }
  return null;
}

export function publicProduct(p: ProductRow, tiers: PriceTierRow[]) {
  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    category: p.category,
    billing_model: p.billing_model,
    price_cents: p.price_cents,
    currency: p.currency,
    interval: p.interval,
    unit: p.unit,
    unit_size: p.unit_size,
    meter: p.meter,
    tier_mode: p.tier_mode,
    tax_rate: p.tax_rate,
    irpf_rate: p.irpf_rate,
    tax_exempt: p.tax_exempt,
    modules: safeParse<string[]>(p.modules, []),
    description: p.description,
    active: p.active,
    archived: p.archived,
    in_use: productInUse(p.id),
    provision: parseProvision(p.provision),
    portal_offer: p.portal_offer ? 1 : 0,
    first_charge_months: p.first_charge_months ?? 0,
    service_group: p.service_group ?? null,
    mailboxes: buzonesPorUnidad(p),
    extra_mailbox_product_id: p.extra_mailbox_product_id ?? null,
    change_minutes: p.change_minutes ?? 0,
    tiers: tiers.map((t) => ({ up_to: t.up_to, unit_cents: t.unit_cents, flat_cents: t.flat_cents })),
    created_at: p.created_at,
  };
}

/**
 * Qué condiciones de cobro cambia una edición, para la auditoría: «precio
 * 30,00 → 0,00 EUR · primera cuota 12 → 0 meses». El precio, cuándo empieza a
 * cobrarse y lo que activa deciden lo que se factura: quien revise el registro
 * tiene que ver el antes y el después, y quién lo hizo (también cuando el
 * cambio llega del panel de Nubimio con la clave de gestión).
 */
function cambiosDeCobro(antes: ProductRow, despues: ProductRow, tramos: boolean): string {
  const partes: string[] = [];
  const importe = (c: number) => (c / 100).toFixed(2).replace('.', ',');
  if (antes.price_cents !== despues.price_cents || antes.currency !== despues.currency) {
    partes.push(`precio ${importe(antes.price_cents)} ${antes.currency} → ${importe(despues.price_cents)} ${despues.currency}`);
  }
  if (antes.billing_model !== despues.billing_model || antes.interval !== despues.interval) {
    partes.push(`cobro ${formaDeCobro(antes)} → ${formaDeCobro(despues)}`);
  }
  const mesesAntes = antes.first_charge_months ?? 0;
  const mesesDespues = despues.first_charge_months ?? 0;
  if (mesesAntes !== mesesDespues) partes.push(`primera cuota ${mesesAntes} → ${mesesDespues} meses`);
  if ((antes.change_minutes ?? 0) !== (despues.change_minutes ?? 0)) partes.push(`minutos de cambios ${antes.change_minutes ?? 0} → ${despues.change_minutes ?? 0}`);
  if (tramos) partes.push('tramos de precio');
  if (buzonesPorUnidad(antes) !== buzonesPorUnidad(despues)) partes.push(`buzones por unidad ${buzonesPorUnidad(antes)} → ${buzonesPorUnidad(despues)}`);
  const activaAntes = parseProvision(antes.provision).kind;
  const activaDespues = parseProvision(despues.provision).kind;
  if (activaAntes !== activaDespues) partes.push(`activa ${activaAntes} → ${activaDespues}`);
  return partes.join(' · ');
}

/** Convierte los campos del body al formato de columnas de la fila. */
function toRowFields(body: Partial<z.infer<typeof productSchema>>): Record<string, unknown> {
  const f: Record<string, unknown> = {};
  if (body.name !== undefined) f.name = body.name;
  if (body.category !== undefined) f.category = body.category;
  if (body.billingModel !== undefined) f.billing_model = body.billingModel;
  if (body.priceCents !== undefined) f.price_cents = body.priceCents;
  if (body.currency !== undefined) f.currency = body.currency;
  if (body.interval !== undefined) f.interval = body.interval;
  if (body.unit !== undefined) f.unit = body.unit;
  if (body.unitSize !== undefined) f.unit_size = body.unitSize;
  if (body.meter !== undefined) f.meter = body.meter;
  if (body.tierMode !== undefined) f.tier_mode = body.tierMode;
  if (body.taxRate !== undefined) f.tax_rate = body.taxRate;
  if (body.irpfRate !== undefined) f.irpf_rate = body.irpfRate;
  if (body.taxExempt !== undefined) f.tax_exempt = body.taxExempt ? 1 : 0;
  if (body.modules !== undefined) f.modules = JSON.stringify(sanitizeModules(body.modules));
  if (body.description !== undefined) f.description = body.description;
  if (body.active !== undefined) f.active = body.active ? 1 : 0;
  if (body.provision !== undefined) f.provision = JSON.stringify(body.provision);
  if (body.portalOffer !== undefined) f.portal_offer = body.portalOffer ? 1 : 0;
  if (body.firstChargeMonths !== undefined) f.first_charge_months = body.firstChargeMonths;
  if (body.serviceGroup !== undefined) f.service_group = body.serviceGroup || null;
  if (body.mailboxes !== undefined) f.mailboxes = body.mailboxes;
  if (body.extraMailboxProductId !== undefined) f.extra_mailbox_product_id = body.extraMailboxProductId || null;
  if (body.changeMinutes !== undefined) f.change_minutes = body.changeMinutes;
  return f;
}

/**
 * Crear y cambiar un producto, sin decir quién puede: lo comprueba quien
 * registra la ruta. Las usan el panel (aquí) y la clave de los agentes
 * (`routes/agentes.ts`).
 */
export async function crearProducto(req: FastifyRequest, reply: FastifyReply) {
  const body = productSchema.parse(req.body);
  const tiersBad = body.tiers ? tiersError(body.tiers) : null;
  if (tiersBad) return reply.code(400).send({ error: tiersBad });
  const meterBad = meterError(body);
  if (meterBad) return reply.code(400).send({ error: meterBad });
  const provBad = provisionError({ billingModel: body.billingModel, provision: (body.provision as Provision | undefined) ?? { kind: 'none' }, portalOffer: !!body.portalOffer });
  if (provBad) return reply.code(400).send({ error: provBad, code: 'validation' });
  const cuotaBad = primeraCuotaError({ billingModel: body.billingModel, firstChargeMonths: body.firstChargeMonths ?? 0 });
  if (cuotaBad) return reply.code(400).send({ error: cuotaBad, code: 'validation' });
  const buzonesBad = buzonesError({ billingModel: body.billingModel, mailboxes: body.mailboxes, extraId: body.extraMailboxProductId });
  if (buzonesBad) return reply.code(400).send({ error: buzonesBad, code: 'validation' });
  const minutosBad = minutosError({ billingModel: body.billingModel, changeMinutes: body.changeMinutes ?? 0, activo: body.active }, null);
  if (minutosBad) return reply.code(400).send({ error: minutosBad, code: 'validation' });
  const p = createProduct({
    name: body.name,
    category: body.category,
    billing_model: body.billingModel,
    price_cents: body.priceCents,
    currency: body.currency,
    interval: body.interval,
    unit: body.unit,
    unit_size: body.unitSize,
    meter: body.meter,
    tier_mode: body.tierMode,
    tax_rate: body.taxRate,
    irpf_rate: body.irpfRate,
    tax_exempt: body.taxExempt ? 1 : 0,
    modules: JSON.stringify(sanitizeModules(body.modules)),
    description: body.description,
    active: body.active ? 1 : 0,
  });
  if (body.tiers) replaceTiers(p.id, body.tiers);
  // `createProduct` solo conoce las columnas de siempre: el aprovisionamiento, la primera cuota, el servicio, los buzones y los minutos van después.
  updateProduct(p.id, toRowFields({ provision: body.provision, portalOffer: body.portalOffer, firstChargeMonths: body.firstChargeMonths, serviceGroup: body.serviceGroup, mailboxes: body.mailboxes, extraMailboxProductId: body.extraMailboxProductId, changeMinutes: body.changeMinutes }));
  audit(req, 'product_created', { type: 'product', id: p.id, detail: p.name });
  reply.code(201);
  return { product: publicProduct(getProduct(p.id)!, listTiers(p.id)) };
}

export async function cambiarProducto(req: FastifyRequest, reply: FastifyReply) {
  const { id } = req.params as { id: string };
  const p = getProduct(id);
  if (!p) return reply.code(404).send({ error: 'Producto no encontrado' });
  // `archived: false` recupera un producto archivado (se archiva con DELETE cuando está contratado).
  const body = productPatchSchema.extend({ archived: z.literal(false).optional() }).parse(req.body);
  const tiersBad = body.tiers ? tiersError(body.tiers) : null;
  if (tiersBad) return reply.code(400).send({ error: tiersBad });
  const meterBad = meterError({ billingModel: body.billingModel ?? p.billing_model, meter: body.meter === undefined ? p.meter : body.meter });
  if (meterBad) return reply.code(400).send({ error: meterBad });
  const provBad = provisionError({
    billingModel: body.billingModel ?? p.billing_model,
    provision: body.provision !== undefined ? (body.provision as Provision) : parseProvision(p.provision),
    portalOffer: body.portalOffer !== undefined ? body.portalOffer : !!p.portal_offer,
  });
  if (provBad) return reply.code(400).send({ error: provBad, code: 'validation' });
  // Solo se rechaza lo que pide la petición: un producto que deja de ser de
  // cuota pierde su aplazamiento sin más (más abajo), no bloquea el cambio.
  const modelo = body.billingModel ?? p.billing_model;
  const cuotaBad = primeraCuotaError({ billingModel: modelo, firstChargeMonths: body.firstChargeMonths ?? 0 });
  if (cuotaBad) return reply.code(400).send({ error: cuotaBad, code: 'validation' });
  const minutosBad = minutosError(
    {
      billingModel: modelo,
      changeMinutes: body.changeMinutes ?? p.change_minutes ?? 0,
      activo: (body.active ?? (body.archived === false || !!p.active)) && (body.archived === false || !p.archived),
    },
    id,
  );
  if (minutosBad) return reply.code(400).send({ error: minutosBad, code: 'validation' });
  // La moneda de un producto ya contratado no puede cambiar: las suscripciones
  // vivas la tienen congelada y la factura acabaría mezclando divisas.
  if (body.currency && body.currency.toUpperCase() !== p.currency.toUpperCase() && productInUse(id)) {
    return reply.code(409).send({ error: 'El producto está contratado: no es posible cambiar su moneda. Archívalo y crea uno nuevo.' });
  }
  const fields = toRowFields(body);
  if (modelo !== 'subscription' && (p.first_charge_months ?? 0) > 0) fields.first_charge_months = 0;
  // Igual con los buzones: un producto que deja de ser de cuota deja de darlos.
  if (modelo !== 'subscription' && body.mailboxes === undefined) fields.mailboxes = 0;
  if (modelo !== 'subscription' && body.extraMailboxProductId === undefined) fields.extra_mailbox_product_id = null;
  // Al recuperarlo vuelve a estar a la venta, salvo que la misma petición diga otra cosa:
  // archivarlo lo dejó inactivo, y un producto recuperado e inactivo no se podría contratar.
  const restored = body.archived === false && !!p.archived;
  if (restored) {
    fields.archived = 0;
    if (body.active === undefined) fields.active = 1;
  }
  const buzonesBad = buzonesError({ billingModel: modelo, mailboxes: body.mailboxes, extraId: body.extraMailboxProductId }, { ...p, ...fields } as ProductRow);
  if (buzonesBad) return reply.code(400).send({ error: buzonesBad, code: 'validation' });
  const tramosAntes = listTiers(id);
  // Los minutos se leen del producto y solo en una cuota: cambiar cualquiera de los dos cambiaría los meses pasados.
  if (body.changeMinutes !== undefined || modelo !== p.billing_model) guardarMesesDeProducto(id);
  updateProduct(id, fields);
  if (body.tiers !== undefined) replaceTiers(id, body.tiers);
  const updated = getProduct(id)!;
  const cambios = cambiosDeCobro(p, updated, body.tiers !== undefined);
  audit(req, restored ? 'product_restored' : 'product_updated', {
    type: 'product',
    id,
    ...(restored || cambios ? { detail: [p.name, cambios].filter(Boolean).join(' · ').slice(0, 300) } : {}),
  });
  anotarRebaja(req, `Producto «${p.name}»`, rebajaDeProducto(p, updated, tramosAntes, listTiers(id)), { type: 'product', id });
  return { product: publicProduct(updated, listTiers(id)) };
}

export async function productRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  // El catálogo lo consultan admin (gestión) y propietarios (para ver qué
  // contratan). Un miembro de proyecto no tiene nada que hacer aquí: son los
  // precios y tramos comerciales de todo el negocio.
  app.get('/api/products', { preHandler: requireManager }, async () => ({
    products: listProducts(true).map((p) => publicProduct(p, listTiers(p.id))),
  }));

  app.post('/api/products', { preHandler: requireAdmin }, crearProducto);

  app.patch('/api/products/:id', { preHandler: requireAdmin }, cambiarProducto);

  app.delete('/api/products/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const p = getProduct(id);
    if (!p) return reply.code(404).send({ error: 'Producto no encontrado' });
    // Si está contratado, se archiva (conserva el histórico); si no, se borra.
    if (productInUse(id)) {
      updateProduct(id, { archived: 1, active: 0 });
      audit(req, 'product_archived', { type: 'product', id, detail: p.name });
      anotarRebaja(req, `Producto «${p.name}»`, ['activo → archivado'], { type: 'product', id });
      return { ok: true, archived: true };
    }
    deleteProduct(id);
    audit(req, 'product_deleted', { type: 'product', id, detail: p.name });
    anotarRebaja(req, `Producto «${p.name}»`, ['eliminado'], { type: 'product', id });
    return { ok: true, archived: false };
  });
}
