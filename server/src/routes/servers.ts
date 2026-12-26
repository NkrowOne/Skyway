import { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { avisarSinSesion, conToken, diferencias, exigeSesion, sesionOToken } from '../sinsesion';
import { requireAdmin, requireSession } from '../auth';
import { getWorkspace } from '../db';
import {
  ServerError,
  assignWorkspaceServer,
  checkServer,
  createServer,
  deleteServer,
  getServer,
  listServers,
  serverView,
  updateServer,
} from '../servers';

const texto = (max: number) => z.string().trim().max(max);

const createSchema = z.object({
  name: texto(80).min(1),
  kind: z.enum(['skyway', 'mailway']),
  baseUrl: texto(500).min(1),
  token: texto(520).min(1),
  region: texto(80).optional(),
  notes: texto(1000).optional(),
});

const patchSchema = z.object({
  name: texto(80).min(1).optional(),
  baseUrl: texto(500).min(1).optional(),
  token: texto(520).min(1).optional(),
  region: texto(80).nullable().optional(),
  notes: texto(1000).nullable().optional(),
});

const assignSchema = z.object({ serverId: texto(80).nullable() });

function fail(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof ServerError) return reply.code(err.status).send({ error: err.message, code: err.code });
  throw err;
}

export async function serverRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/servers', { preHandler: requireAdmin }, async () => ({ servers: listServers() }));

  app.post('/api/servers', { preHandler: [requireAdmin, requireSession] }, async (req, reply) => {
    const body = createSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Revisa los datos del servidor.', code: 'validation' });
    try {
      const row = createServer(body.data);
      audit(req, 'server_created', { type: 'server', id: row.id, detail: `${row.name} (${row.kind})` });
      return reply.code(201).send({ server: serverView(row) });
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.patch('/api/servers/:id', { preHandler: [requireAdmin, sesionOToken] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = patchSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Revisa los datos del servidor.', code: 'validation' });
    // La dirección y la clave deciden con quién habla Skyway: con un token, solo el nombre.
    if (conToken(req) && Object.keys(body.data).some((k) => k !== 'name')) return exigeSesion(reply, 'Cambiar algo más que el nombre');
    const antes = getServer(id)?.name;
    try {
      const row = updateServer(id, body.data);
      // Solo los nombres de los campos: nunca el token.
      audit(req, 'server_updated', { type: 'server', id, detail: Object.keys(body.data).join(', ') });
      avisarSinSesion(req, 'Nombre de un servidor cambiado', diferencias({ nombre: antes }, { nombre: row.name }));
      return { server: serverView(row) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete('/api/servers/:id', { preHandler: [requireAdmin, requireSession] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const nombre = getServer(id)?.name ?? id;
      deleteServer(id);
      audit(req, 'server_deleted', { type: 'server', id, detail: nombre });
      return { ok: true };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/servers/:id/check', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await checkServer(id);
    if (!row) return reply.code(404).send({ error: 'El servidor no existe.', code: 'server_not_found' });
    return { server: serverView(row) };
  });

  app.put('/api/workspaces/:id/server', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = getWorkspace(id);
    if (!ws) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
    const body = assignSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Indica el servidor o null.', code: 'validation' });
    try {
      const serverId = assignWorkspaceServer(id, body.data.serverId);
      audit(req, 'server_assigned', { type: 'workspace', id, detail: serverId ?? 'local' });
      return { ok: true, serverId };
    } catch (err) {
      return fail(reply, err);
    }
  });
}
