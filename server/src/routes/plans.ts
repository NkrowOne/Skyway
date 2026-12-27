import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth';
import { audit } from '../audit';
import {
  countWorkspacesOnPlan,
  createPlan,
  deletePlan,
  getPlan,
  getProduct,
  listPlans,
  listWorkspaces,
  transaction,
  updatePlan,
} from '../db';
import { METER_EXCESO_CPU, METER_EXCESO_RAM, consumoDeCuenta, medidoresDeExceso, productosDeExceso, workspacePlan } from '../quota';
import { excesoPrevisto, faltaProductoDeExceso, sumaSobreTope, suscribirExcesoDelPlan } from '../tope';
import { anotarRebaja, rebajaDePlan } from '../avisoprecios';
import { sanitizeModules } from '../modules';
import { PlanRow } from '../types';
import { safeParse } from '../util';

const modulesSchema = z.array(z.string()).max(50).transform((arr) => sanitizeModules(arr));

const planSchema = z.object({
  name: z.string().trim().min(1, 'Nombre requerido').max(60),
  price_cents: z.coerce.number().int().min(0).max(100_000_00).default(0),
  currency: z.string().trim().length(3).toUpperCase().default('EUR'),
  interval: z.enum(['monthly', 'yearly']).default('monthly'),
  cpu_cores: z.coerce.number().min(0.1).max(256).default(1),
  memory_mb: z.coerce.number().int().min(128).max(1024 * 1024).default(1024),
  disk_mb: z.coerce.number().int().min(256).max(1024 * 1024 * 4).default(10240),
  max_projects: z.coerce.number().int().min(1).max(1000).default(3),
  max_services: z.coerce.number().int().min(1).max(5000).default(10),
  max_members: z.coerce.number().int().min(1).max(1000).default(3),
  modules: modulesSchema.default([]),
  is_default: z.boolean().default(false),
  archived: z.boolean().default(false),
  discount_pct: z.coerce.number().min(0).max(100).default(0),
  // Modo de consumo de las cuentas del plan: `cerrado` (no consume más de la
  // cuota y no se factura uso) o `ampliable` (hasta el techo; el exceso se factura).
  consumption_mode: z.enum(['cerrado', 'ampliable']).default('cerrado'),
  // Techo por dimensión en `ampliable`; null = la cuota.
  cpu_ceiling: z.coerce.number().min(0.1).max(256).nullable().default(null),
  memory_ceiling_mb: z.coerce.number().int().min(128).max(1024 * 1024).nullable().default(null),
  // Productos del catálogo que cobran el exceso (medidores de exceso de CPU y de RAM).
  overage_products: z.array(z.string().trim().min(1).max(60)).max(10).default([]),
});

// Un PATCH no aplica los valores por defecto de un alta a los campos que faltan.
const planPatchSchema = planSchema.extend({
  price_cents: planSchema.shape.price_cents.removeDefault(),
  currency: planSchema.shape.currency.removeDefault(),
  interval: planSchema.shape.interval.removeDefault(),
  cpu_cores: planSchema.shape.cpu_cores.removeDefault(),
  memory_mb: planSchema.shape.memory_mb.removeDefault(),
  disk_mb: planSchema.shape.disk_mb.removeDefault(),
  max_projects: planSchema.shape.max_projects.removeDefault(),
  max_services: planSchema.shape.max_services.removeDefault(),
  max_members: planSchema.shape.max_members.removeDefault(),
  modules: planSchema.shape.modules.removeDefault(),
  is_default: planSchema.shape.is_default.removeDefault(),
  archived: planSchema.shape.archived.removeDefault(),
  discount_pct: planSchema.shape.discount_pct.removeDefault(),
  consumption_mode: planSchema.shape.consumption_mode.removeDefault(),
  cpu_ceiling: planSchema.shape.cpu_ceiling.removeDefault(),
  memory_ceiling_mb: planSchema.shape.memory_ceiling_mb.removeDefault(),
  overage_products: planSchema.shape.overage_products.removeDefault(),
}).partial();

/**
 * Comprueba el consumo de un plan tal como quedaría. Devuelve el motivo del
 * rechazo o null: los techos no bajan de la cuota, los productos de exceso
 * existen y miden exceso, y un plan `ampliable` con techo sobre la cuota lleva
 * el producto que cobra esa dimensión (falla cerrado).
 */
function errorDeConsumo(p: Pick<PlanRow, 'consumption_mode' | 'cpu_cores' | 'memory_mb' | 'cpu_ceiling' | 'memory_ceiling_mb'>, productos: string[]): { status: 400 | 409; error: string; code?: string } | null {
  if (p.cpu_ceiling != null && p.cpu_ceiling < p.cpu_cores) return { status: 400, error: 'El techo de CPU no puede ser menor que la cuota de CPU del plan.' };
  if (p.memory_ceiling_mb != null && p.memory_ceiling_mb < p.memory_mb) return { status: 400, error: 'El techo de RAM no puede ser menor que la cuota de RAM del plan.' };
  for (const pid of productos) {
    const prod = getProduct(pid);
    if (!prod || prod.archived) return { status: 400, error: 'Uno de los productos de exceso no existe o está archivado.' };
    if (prod.meter !== METER_EXCESO_CPU && prod.meter !== METER_EXCESO_RAM) {
      return { status: 400, error: `El producto «${prod.name}» no cobra exceso: su medidor tiene que ser «exceso de CPU» o «exceso de RAM».` };
    }
  }
  const falta = faltaProductoDeExceso(
    p.consumption_mode,
    { cpuCores: p.cpu_cores, memoryMb: p.memory_mb },
    { cpuCores: p.cpu_ceiling ?? p.cpu_cores, memoryMb: p.memory_ceiling_mb ?? p.memory_mb },
    medidoresDeExceso(productos),
  );
  return falta ? { status: 409, error: falta, code: 'overage_product_required' } : null;
}

export function publicPlan(p: PlanRow) {
  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    price_cents: p.price_cents,
    currency: p.currency,
    interval: p.interval,
    cpu_cores: p.cpu_cores,
    memory_mb: p.memory_mb,
    disk_mb: p.disk_mb,
    max_projects: p.max_projects,
    max_services: p.max_services,
    max_members: p.max_members,
    modules: sanitizeModules(safeParse<string[]>(p.modules, [])),
    is_default: !!p.is_default,
    archived: !!p.archived,
    discount_pct: p.discount_pct,
    consumption_mode: p.consumption_mode ?? 'cerrado',
    cpu_ceiling: p.cpu_ceiling ?? null,
    memory_ceiling_mb: p.memory_ceiling_mb ?? null,
    overage_products: productosDeExceso(p),
    created_at: p.created_at,
    inUse: countWorkspacesOnPlan(p.id),
  };
}

/** Planes de facturación: catálogo de usos incluidos. Solo administradores. */
export async function planRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAdmin);

  app.get('/api/plans', async () => ({ plans: listPlans().map(publicPlan) }));

  app.post('/api/plans', async (req, reply) => {
    const body = planSchema.parse(req.body);
    const malo = errorDeConsumo(body, body.overage_products);
    if (malo) return reply.code(malo.status).send({ error: malo.error, code: malo.code });
    const plan = createPlan(body.name, {
      consumption_mode: body.consumption_mode,
      cpu_ceiling: body.cpu_ceiling,
      memory_ceiling_mb: body.memory_ceiling_mb,
      overage_products: JSON.stringify(body.overage_products),
      price_cents: body.price_cents,
      currency: body.currency,
      interval: body.interval,
      cpu_cores: body.cpu_cores,
      memory_mb: body.memory_mb,
      disk_mb: body.disk_mb,
      max_projects: body.max_projects,
      max_services: body.max_services,
      max_members: body.max_members,
      modules: JSON.stringify(body.modules),
      is_default: body.is_default ? 1 : 0,
      archived: body.archived ? 1 : 0,
      discount_pct: body.discount_pct,
    });
    audit(req, 'plan_created', { type: 'plan', id: plan.id, detail: plan.name });
    reply.code(201);
    return { plan: publicPlan(plan) };
  });

  app.patch('/api/plans/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const plan = getPlan(id);
    if (!plan) return reply.code(404).send({ error: 'Plan no encontrado' });
    const body = planPatchSchema.parse(req.body);
    // Igual que en el catálogo (#34): la moneda de un plan CONTRATADO no cambia. Las
    // suscripciones de sus cuentas se validaron contra la moneda antigua y el
    // ciclo siguiente abortaría por divisas mezcladas, con el ancla clavada.
    if (body.currency && body.currency !== plan.currency.toUpperCase() && countWorkspacesOnPlan(id) > 0) {
      return reply.code(409).send({ error: 'El plan está contratado: no es posible cambiar su moneda. Archívalo y crea uno nuevo.' });
    }
    const fields: Record<string, unknown> = {};
    if (body.name !== undefined) fields.name = body.name;
    if (body.price_cents !== undefined) fields.price_cents = body.price_cents;
    if (body.currency !== undefined) fields.currency = body.currency;
    if (body.interval !== undefined) fields.interval = body.interval;
    if (body.cpu_cores !== undefined) fields.cpu_cores = body.cpu_cores;
    if (body.memory_mb !== undefined) fields.memory_mb = body.memory_mb;
    if (body.disk_mb !== undefined) fields.disk_mb = body.disk_mb;
    if (body.max_projects !== undefined) fields.max_projects = body.max_projects;
    if (body.max_services !== undefined) fields.max_services = body.max_services;
    if (body.max_members !== undefined) fields.max_members = body.max_members;
    if (body.modules !== undefined) fields.modules = JSON.stringify(body.modules);
    if (body.is_default !== undefined) fields.is_default = body.is_default ? 1 : 0;
    if (body.archived !== undefined) fields.archived = body.archived ? 1 : 0;
    if (body.discount_pct !== undefined) fields.discount_pct = body.discount_pct;
    if (body.consumption_mode !== undefined) fields.consumption_mode = body.consumption_mode;
    if (body.cpu_ceiling !== undefined) fields.cpu_ceiling = body.cpu_ceiling;
    if (body.memory_ceiling_mb !== undefined) fields.memory_ceiling_mb = body.memory_ceiling_mb;
    if (body.overage_products !== undefined) fields.overage_products = JSON.stringify(body.overage_products);

    // Consumo del plan tal como quedaría: solo se valida si la petición lo toca
    // (o toca la cuota, que mueve el tope de sus cuentas).
    const tocaConsumo = (['consumption_mode', 'cpu_ceiling', 'memory_ceiling_mb', 'overage_products', 'cpu_cores', 'memory_mb'] as const).some((k) => body[k] !== undefined);
    const futuro: PlanRow = { ...plan, ...(fields as Partial<PlanRow>) };
    // Cuentas que siguen este plan (también las que no tienen plan, si es el de por defecto).
    const cuentas = tocaConsumo ? listWorkspaces().filter((w) => workspacePlan(w)?.id === id) : [];
    if (tocaConsumo) {
      const malo = errorDeConsumo(futuro, productosDeExceso(futuro));
      if (malo) return reply.code(malo.status).send({ error: malo.error, code: malo.code });
      // Bajar la cuota o el techo del plan por debajo de la suma de límites de
      // una cuenta con tope la dejaría fuera de él: se rechaza y se dice cuál.
      for (const w of cuentas) {
        const cap = consumoDeCuenta(w, futuro, excesoPrevisto(w, futuro, true)).cap;
        const sobra = cap ? sumaSobreTope(w.id, cap) : null;
        if (sobra) return reply.code(409).send({ error: `La cuenta «${w.name}» no cabe en el plan así: ${sobra}`, code: 'cap_conflict' });
      }
    }
    transaction(() => {
      updatePlan(id, fields);
      // Las cuentas del plan quedan suscritas a los productos que cobran su exceso.
      if (tocaConsumo && futuro.consumption_mode === 'ampliable') for (const w of cuentas) suscribirExcesoDelPlan(w, getPlan(id));
    });
    audit(req, 'plan_updated', { type: 'plan', id, detail: getPlan(id)!.name });
    anotarRebaja(req, `Plan «${plan.name}»`, rebajaDePlan(plan, getPlan(id)!), { type: 'plan', id });
    return { plan: publicPlan(getPlan(id)!) };
  });

  app.delete('/api/plans/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const plan = getPlan(id);
    if (!plan) return reply.code(404).send({ error: 'Plan no encontrado' });
    // Borrar un plan en uso desengancharía sus workspaces (plan_id → NULL) y
    // podría cambiar sus módulos concedidos: se bloquea. Archívalo o reasigna
    // sus workspaces primero.
    const inUse = countWorkspacesOnPlan(id);
    if (inUse > 0) {
      return reply.code(409).send({
        error: `No es posible eliminarlo: ${inUse} cuenta${inUse === 1 ? '' : 's'} utiliza${inUse === 1 ? '' : 'n'} este plan. Archívalo o cambia esas cuentas a otro plan primero.`,
      });
    }
    deletePlan(id);
    audit(req, 'plan_deleted', { type: 'plan', id, detail: plan.name });
    anotarRebaja(req, `Plan «${plan.name}»`, ['eliminado'], { type: 'plan', id });
    return { ok: true };
  });
}
