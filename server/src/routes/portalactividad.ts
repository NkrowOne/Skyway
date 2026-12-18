/**
 * Actividad de la cuenta en el Área de clientes. Solo lo que está en la lista
 * blanca de `timeline.ts`, con su texto para el cliente: nunca correos de la
 * administración, IP, notas internas, avisos internos ni costes.
 */
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { portalAuth, portalError, requirePortalOwner } from '../portalauth';
import { TIMELINE_BEFORE_RE, TIMELINE_MAX_LIMIT, itemParaPortal, workspaceTimeline } from '../timeline';

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(TIMELINE_MAX_LIMIT).optional(),
  before: z.string().trim().regex(TIMELINE_BEFORE_RE).optional(),
});

export async function portalActividadRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', portalAuth);

  app.get('/api/portal/accounts/:ws/activity', { preHandler: requirePortalOwner }, async (req, reply) => {
    const q = querySchema.safeParse(req.query);
    if (!q.success) return portalError(reply, 400, 'validation', 'Revisa los parámetros de la consulta.');
    const page = workspaceTimeline(req.portalWorkspace!.id, {
      audience: 'client',
      viewer: req.portalUser,
      limit: q.data.limit,
      before: q.data.before,
    });
    return { items: page.items.map(itemParaPortal), nextBefore: page.nextBefore };
  });
}
