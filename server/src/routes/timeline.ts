import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertWorkspaceAccess, currentUser, requireManager } from '../auth';
import { getWorkspace } from '../db';
import { TIMELINE_BEFORE_RE, TIMELINE_MAX_LIMIT, workspaceTimeline } from '../timeline';

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(TIMELINE_MAX_LIMIT).optional(),
  before: z.string().trim().regex(TIMELINE_BEFORE_RE).optional(),
});

export async function timelineRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Línea de tiempo de una cuenta. La administración ve todo (con `internal`);
   * el propietario solo lo que es para el cliente, con sus textos.
   */
  app.get('/api/workspaces/:id/timeline', { preHandler: requireManager }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!assertWorkspaceAccess(req, reply, id)) return reply;
    if (!getWorkspace(id)) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
    const q = querySchema.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'Revisa los parámetros.', code: 'validation' });
    const user = currentUser(req)!;
    return workspaceTimeline(id, {
      audience: user.role === 'admin' ? 'admin' : 'client',
      viewer: user,
      limit: q.data.limit,
      before: q.data.before,
    });
  });
}
