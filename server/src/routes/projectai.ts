/**
 * «IA del proyecto» (`projectai.ts`): activar, renovar y desactivar la clave del
 * gateway de IA de un proyecto, y ver su consumo.
 *
 * Niveles de acceso: leer, quien ve el proyecto; activar y renovar, la
 * administración o el propietario de la cuenta y solo desde una sesión de
 * navegador (emiten una credencial que sobrevive a la revocación de un token
 * de API); marcarla como incluida en el servicio, solo la administración con su
 * sesión; desactivar, quien gestiona el proyecto, también con un token (es lo
 * que corta una clave filtrada).
 */
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { assertProjectAccess, assertProjectManage, currentUser, requireAdmin, requireAuth, requireSession } from '../auth';
import { activeDeploymentIdsForServices, appliedConfigRevs, getProject, lastSuccessfulImage, listServices } from '../db';
import { triggerDeploy } from '../deploy/deployer';
import { imageExists } from '../docker/containers';
import { markManualAction } from '../monitor';
import { aiAvailability, disableProjectAi, enableProjectAi, pendingServiceIds, ProjectAiError, projectAiView, rotateProjectAi, setProjectAiIncluded } from '../projectai';
import { ServiceRow } from '../types';

/** Imagen en marcha de un servicio de repositorio, si se puede reutilizar (misma regla que al conectar el correo). */
async function imagenEnMarcha(service: ServiceRow): Promise<string | undefined> {
  if (service.type !== 'git') return undefined;
  if (activeDeploymentIdsForServices([service.id]).length > 0) return undefined;
  const tag = lastSuccessfulImage(service.id);
  if (!tag) return undefined;
  try {
    return (await imageExists(tag)) ? tag : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Vuelve a desplegar los servicios que ya estaban desplegados para que reciban
 * (o pierdan) las variables de la IA. Como solo cambian variables, se reutiliza
 * la imagen en marcha en vez de compilar la cabeza de la rama, salvo que el
 * servicio ya tuviera otros cambios pendientes o no haya imagen que reutilizar.
 * `pendientesAntes` son los servicios con cambios sin aplicar ANTES de tocar la
 * clave (después ya no se distinguen de los que deja la propia acción).
 */
async function redeployForAi(projectId: string, pendientesAntes: ReadonlySet<string>): Promise<number> {
  const services = listServices(projectId).filter((s) => s.type !== 'database');
  const desplegados = appliedConfigRevs(services.map((s) => s.id));
  let count = 0;
  for (const service of services) {
    if (!desplegados.has(service.id)) continue;
    const imagen = pendientesAntes.has(service.id) ? undefined : await imagenEnMarcha(service);
    markManualAction(service.id);
    triggerDeploy(service.id, 'ia', imagen ? { imageTag: imagen } : {});
    count += 1;
  }
  return count;
}

const limitsSchema = z.object({
  // Solo la administración: presupuesto mensual (céntimos) y peticiones por minuto de la clave.
  budgetCentsMonth: z.coerce.number().int().min(0).max(100_000_00).nullable().optional(),
  rateLimitRpm: z.coerce.number().int().min(1).max(100_000).nullable().optional(),
  // Solo la administración: su consumo va incluido en el servicio y no se factura.
  included: z.boolean().optional(),
  // Volver a desplegar los servicios ya desplegados para que reciban la clave.
  redeploy: z.boolean().optional(),
});

export async function projectAiRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  // Para el formulario «Nuevo proyecto»: si se puede ofrecer la opción de IA.
  app.get('/api/ai/availability', async (req) => {
    const { workspaceId } = z.object({ workspaceId: z.string().trim().max(80).optional() }).parse(req.query ?? {});
    return aiAvailability(currentUser(req)!, workspaceId || null);
  });

  app.get('/api/projects/:id/ai', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = getProject(id);
    if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
    if (!assertProjectAccess(req, reply, id)) return reply;
    return projectAiView(project, currentUser(req)!);
  });

  app.post('/api/projects/:id/ai', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = getProject(id);
    if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
    if (!assertProjectManage(req, reply, id)) return reply;
    const user = currentUser(req)!;
    const body = limitsSchema.parse(req.body ?? {});
    if (user.role !== 'admin' && (body.budgetCentsMonth != null || body.rateLimitRpm != null || body.included !== undefined)) {
      return reply.code(403).send({ error: 'Solo la administración puede fijar el presupuesto, el ritmo o el cobro de la clave.', code: 'ai_key_limits_admin_only' });
    }
    const pendientes = pendingServiceIds(id);
    try {
      const { secret, notices } = await enableProjectAi(id, user, { budgetCentsMonth: body.budgetCentsMonth, rateLimitRpm: body.rateLimitRpm, included: body.included });
      const redeployed = body.redeploy ? await redeployForAi(id, pendientes) : 0;
      audit(req, 'project_ai_enabled', { type: 'project', id, detail: `${project.name}${redeployed ? ` · ${redeployed} servicio(s) desplegado(s)` : ''}` });
      reply.code(201);
      // El secreto solo viaja aquí; después solo lo reciben los servicios al desplegar.
      return { key: secret, notices, redeployed, ai: projectAiView(getProject(id) ?? project, user) };
    } catch (err) {
      if (err instanceof ProjectAiError) return reply.code(err.status).send({ error: err.message, code: err.code });
      throw err;
    }
  });

  // Incluida en el servicio o facturada aparte. Decide lo que paga el cliente: sesión de la administración.
  app.patch('/api/projects/:id/ai', { preHandler: [requireSession, requireAdmin] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = getProject(id);
    if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
    const body = limitsSchema.pick({ budgetCentsMonth: true }).extend({ included: z.boolean() }).strict().parse(req.body ?? {});
    try {
      setProjectAiIncluded(project, body.included, body.budgetCentsMonth);
    } catch (err) {
      if (err instanceof ProjectAiError) return reply.code(err.status).send({ error: err.message, code: err.code });
      throw err;
    }
    audit(req, body.included ? 'project_ai_included' : 'project_ai_charged', { type: 'project', id, detail: project.name });
    return { ai: projectAiView(project, currentUser(req)!) };
  });

  app.post('/api/projects/:id/ai/rotate', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = getProject(id);
    if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
    if (!assertProjectManage(req, reply, id)) return reply;
    const user = currentUser(req)!;
    const body = z.object({ redeploy: z.boolean().optional() }).parse(req.body ?? {});
    const pendientes = pendingServiceIds(id);
    try {
      const { secret } = await rotateProjectAi(id, user);
      const redeployed = body.redeploy ? await redeployForAi(id, pendientes) : 0;
      audit(req, 'project_ai_rotated', { type: 'project', id, detail: project.name });
      return { key: secret, redeployed, ai: projectAiView(getProject(id) ?? project, user) };
    } catch (err) {
      if (err instanceof ProjectAiError) return reply.code(err.status).send({ error: err.message, code: err.code });
      throw err;
    }
  });

  app.delete('/api/projects/:id/ai', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = getProject(id);
    if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
    if (!assertProjectManage(req, reply, id)) return reply;
    const body = z.object({ redeploy: z.boolean().optional() }).parse(req.body ?? {});
    const pendientes = pendingServiceIds(id);
    const habia = disableProjectAi(id);
    const redeployed = habia && body.redeploy ? await redeployForAi(id, pendientes) : 0;
    if (habia) audit(req, 'project_ai_disabled', { type: 'project', id, detail: project.name });
    return { ok: true, redeployed, ai: projectAiView(project, currentUser(req)!) };
  });
}
