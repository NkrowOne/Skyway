/**
 * «Ver como el cliente»: solo GET, solo un administrador con la sesión del
 * navegador, nunca un token ni una clave. No se añade a ninguna lista cerrada
 * (`RUTAS_GESTION`, `RUTAS_AGENTES`…). Condiciones de Ciberseguridad, 27-12-2026.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { requireAdmin, requireSession } from '../auth';
import { getWorkspace } from '../db';
import { TIMELINE_BEFORE_RE } from '../timeline';
import type { WorkspaceRow } from '../types';
import { actividadDelCliente, vistaDelCliente } from '../vistacliente';

const paginaSchema = z.object({ before: z.string().trim().regex(TIMELINE_BEFORE_RE).optional() });

function cuentaDe(req: FastifyRequest, reply: FastifyReply): WorkspaceRow | null {
  const ws = getWorkspace((req.params as { ws: string }).ws);
  if (!ws) reply.code(404).send({ error: 'La cuenta no existe.', code: 'not_found' });
  return ws ?? null;
}

export async function vistaClienteRoutes(app: FastifyInstance): Promise<void> {
  // Primero la persona y después cómo ha entrado: una clave de cliente o de gestión no pasa de aquí.
  app.addHook('preHandler', requireSession);
  app.addHook('preHandler', requireAdmin);
  app.addHook('onSend', async (_req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
  });

  app.get('/api/admin/vista/:ws/resumen', async (req, reply) => {
    const ws = cuentaDe(req, reply);
    if (!ws) return reply;
    audit(req, 'vista_cliente', { type: 'workspace', id: ws.id });
    return vistaDelCliente(ws);
  });

  app.get('/api/admin/vista/:ws/actividad', async (req, reply) => {
    const q = paginaSchema.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'Revisa los parámetros de la consulta.', code: 'validation' });
    const ws = cuentaDe(req, reply);
    if (!ws) return reply;
    // Quien solo consulta la actividad también abre la vista; pasar de página, no.
    if (!q.data.before) audit(req, 'vista_cliente', { type: 'workspace', id: ws.id, detail: 'Actividad' });
    return actividadDelCliente(ws, q.data.before);
  });
}
