/**
 * Visitas de las webs (`visitas.ts`): el Área de clientes ve las de su cuenta
 * (`/api/portal/*`) y el panel, las de los proyectos a los que se tiene acceso.
 * Solo lectura y solo totales por día.
 */
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { accessibleProjectRows, assertProjectAccess, currentUser, requireAuth } from '../auth';
import { getService, listProjects, listWorkspaceProjects } from '../db';
import { portalAuth, portalError, requirePortalOwner } from '../portalauth';
import { MAX_DIAS_CONSULTA, detalleDeWeb, duenoDeWeb, registroDeVisitasActivo, resumenDeWeb, websQueMiden } from '../visitas';
import { mideRecorridos, mideVisitas } from '../visitasregla';

const querySchema = z.object({ days: z.coerce.number().int().min(1).max(MAX_DIAS_CONSULTA).default(30) });
/** Webs con detalle en una respuesta del Área de clientes; una cuenta normal tiene una o dos. */
const MAX_WEBS_PORTAL = 20;
const MAX_WEBS_PANEL = 500;

export async function portalVisitasRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', portalAuth);

  app.get('/api/portal/accounts/:ws/visits', { preHandler: requirePortalOwner }, async (req, reply) => {
    const q = querySchema.safeParse(req.query);
    if (!q.success) return portalError(reply, 400, 'validation', 'Revisa los parámetros de la consulta.');
    const webs = websQueMiden(listWorkspaceProjects(req.portalWorkspace!.id)).slice(0, MAX_WEBS_PORTAL);
    return { period: q.data.days, recording: registroDeVisitasActivo(), sites: webs.map((s) => detalleDeWeb(s, q.data.days)) };
  });
}

export async function visitasRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  app.get('/api/visits', async (req, reply) => {
    const q = querySchema.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'Revisa los parámetros de la consulta.' });
    const webs = websQueMiden(accessibleProjectRows(currentUser(req)!, listProjects()));
    const sites = webs
      .map((s) => ({ ...resumenDeWeb(s, q.data.days), ...duenoDeWeb(s) }))
      .sort((a, b) => b.total.visits - a.total.visits || a.name.localeCompare(b.name));
    // `recording: false` = Traefik no escribe el registro (falta recrearlo): los ceros no significan nada.
    return { period: q.data.days, recording: registroDeVisitasActivo(), count: sites.length, sites: sites.slice(0, MAX_WEBS_PANEL) };
  });

  app.get('/api/visits/:id', async (req, reply) => {
    const q = querySchema.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'Revisa los parámetros de la consulta.' });
    const service = getService((req.params as { id: string }).id);
    if (!service || !mideVisitas(service)) return reply.code(404).send({ error: 'Esta web no mide sus visitas.' });
    if (!assertProjectAccess(req, reply, service.project_id)) return reply;
    return { period: q.data.days, recording: registroDeVisitasActivo(), site: { ...detalleDeWeb(service, q.data.days), ...duenoDeWeb(service), analytics: mideRecorridos(service) } };
  });
}
