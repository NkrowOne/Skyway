import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertProjectAccess, requireAuth } from '../auth';
import { audit } from '../audit';
import { esWebSubida } from '../webestatica';
import {
  deploymentSummary,
  getDeployment,
  getProject,
  getService,
  latestDeployment,
  listDeployments,
  saveDeploymentRuntimeLogs,
} from '../db';
import { cancelDeployment, triggerDeploy } from '../deploy/deployer';
import { dockerAvailable } from '../docker/client';
import { containerName, fetchLogsText, findContainer, imageExists, imageTagsOf } from '../docker/containers';
import { onDeploy } from '../events';
import { markManualAction } from '../monitor';
import { sseInit } from '../sse';

const ACTIVE = new Set(['queued', 'building', 'deploying']);

/** Acceso al workspace dueño del servicio del despliegue (404 si el servicio ya no existe). */
function serviceAccess(req: FastifyRequest, reply: FastifyReply, serviceId: string): boolean {
  const service = getService(serviceId);
  if (!service) {
    reply.code(404).send({ error: 'Servicio no encontrado' });
    return false;
  }
  return assertProjectAccess(req, reply, service.project_id);
}

export async function deploymentRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  /**
   * Historial del servicio. En los de repositorio, cada despliegue correcto
   * lleva `imageAvailable`: si su imagen sigue en el servidor (solo se
   * conservan las de las últimas versiones, ajuste `keepImages`). Sin ella,
   * volver a esa versión fallaría: el panel desactiva el botón y ofrece
   * reconstruir el commit. Ausente si Docker no responde (no se sabe).
   */
  app.get('/api/services/:id/deployments', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!serviceAccess(req, reply, id)) return reply;
    const deployments = listDeployments(id, 25);
    const service = getService(id);
    const project = service ? getProject(service.project_id) : undefined;
    if (!service || !project || (service.type !== 'git' && !esWebSubida(service)) || !(await dockerAvailable())) return { deployments };
    let tags: Set<string>;
    try {
      // Una sola consulta al daemon por el repositorio de imágenes del servicio.
      tags = await imageTagsOf(`skyway/${project.slug}-${service.slug}`);
    } catch {
      return { deployments };
    }
    return {
      deployments: deployments.map((d) =>
        d.status === 'success' && d.image_tag ? { ...d, imageAvailable: tags.has(d.image_tag) } : d,
      ),
    };
  });

  app.get('/api/deployments/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const deployment = getDeployment(id);
    if (!deployment) return reply.code(404).send({ error: 'Despliegue no encontrado' });
    if (!serviceAccess(req, reply, deployment.service_id)) return reply;
    return { deployment };
  });

  app.post('/api/deployments/:id/cancel', async (req, reply) => {
    const { id } = req.params as { id: string };
    // Solo hacen falta estado y servicio: sin arrastrar el log de build entero.
    const deployment = deploymentSummary(id);
    if (!deployment) return reply.code(404).send({ error: 'Despliegue no encontrado' });
    if (!serviceAccess(req, reply, deployment.service_id)) return reply;
    if (!ACTIVE.has(deployment.status)) {
      return reply.code(400).send({ error: 'El despliegue ya terminó' });
    }
    if (!cancelDeployment(id)) {
      return reply.code(409).send({ error: 'No se pudo cancelar (puede haber terminado justo ahora)' });
    }
    audit(req, 'deployment_canceled', { type: 'deployment', id, detail: deployment.service_id });
    return { ok: true };
  });

  app.post('/api/deployments/:id/rollback', async (req, reply) => {
    const { id } = req.params as { id: string };
    // Solo hacen falta estado, imagen y servicio: sin el log de build.
    const deployment = deploymentSummary(id);
    if (!deployment) return reply.code(404).send({ error: 'Despliegue no encontrado' });
    if (!serviceAccess(req, reply, deployment.service_id)) return reply;
    if (deployment.status !== 'success' || !deployment.image_tag) {
      return reply.code(400).send({ error: 'Solo se puede hacer rollback a un despliegue exitoso' });
    }
    const service = getService(deployment.service_id);
    if (!service) return reply.code(404).send({ error: 'Servicio no encontrado' });
    if (service.type !== 'git' && !esWebSubida(service)) {
      return reply.code(400).send({ error: 'Solo los servicios de repositorio y las webs estáticas admiten volver a una versión anterior (los de imagen fija se vuelven a desplegar directamente)' });
    }
    // Sin la imagen el despliegue fallaría (y lanzaría una alerta de despliegue
    // fallido en pleno incidente): se rechaza antes de crear nada. Si Docker no
    // responde no se puede saber y se deja seguir, como antes.
    if ((await dockerAvailable()) && !(await imageExists(deployment.image_tag))) {
      return reply.code(409).send({
        error:
          `La imagen de esta versión ya no está en el servidor (solo se conservan las de las últimas versiones correctas). ` +
          (deployment.commit_sha
            ? `Para volver a ella, reconstruye el commit ${deployment.commit_sha.slice(0, 7)}.`
            : 'Realiza un despliegue normal.'),
        code: 'image_purged',
        commit: deployment.commit_sha,
      });
    }
    markManualAction(service.id);
    audit(req, 'service_rollback', { type: 'service', id: service.id, detail: `${service.name} → ${deployment.image_tag}` });
    const rollback = triggerDeploy(service.id, 'rollback', { imageTag: deployment.image_tag });
    reply.code(202);
    return { deployment: rollback };
  });

  /** Logs de build/deploy en vivo (SSE). Reproduce el histórico y sigue en directo. */
  app.get('/api/deployments/:id/logs/stream', async (req, reply) => {
    const { id } = req.params as { id: string };
    const deployment = getDeployment(id);
    if (!deployment) return reply.code(404).send({ error: 'Despliegue no encontrado' });
    if (!serviceAccess(req, reply, deployment.service_id)) return reply;

    const channel = sseInit(reply);

    const unsubscribe = onDeploy(id, (ev) => {
      if (ev.type === 'log') channel.send('log', { line: ev.line });
      else if (ev.type === 'status') channel.send('status', { status: ev.status });
      else if (ev.type === 'done') {
        channel.send('done', { status: ev.status, error: ev.error ?? null });
        setTimeout(() => channel.close(), 100);
      }
    });
    channel.onClose(unsubscribe);

    // Se relee DESPUÉS de suscribirse: un despliegue que terminara entre la
    // comprobación de acceso y la suscripción no emitiría ya su «done», y el
    // visor se quedaría esperando en directo a algo acabado.
    const current = getDeployment(id) ?? deployment;
    channel.send('snapshot', { logs: current.logs, status: current.status });
    if (!ACTIVE.has(current.status)) {
      channel.send('done', { status: current.status, error: current.error });
      setTimeout(() => channel.close(), 100);
    }
  });

  /**
   * Devuelve el desglose estructurado de logs de un despliegue (Build, Deploy y Runtime).
   * Con `?runtime=0` solo el de compilación y despliegue: la lista de
   * despliegues no enseña la salida de la aplicación, y pedírsela a Docker
   * (3000 líneas) cada vez que se abre una tarjeta era trabajo tirado.
   */
  app.get('/api/deployments/:id/logs', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { runtime } = z.object({ runtime: z.enum(['0', '1']).optional() }).parse(req.query);
    const deployment = getDeployment(id);
    if (!deployment) return reply.code(404).send({ error: 'Despliegue no encontrado' });
    if (!serviceAccess(req, reply, deployment.service_id)) return reply;

    const withRuntime = runtime !== '0';
    const service = getService(deployment.service_id);
    const project = service ? getProject(service.project_id) : undefined;
    let runtimeLogs = withRuntime ? deployment.runtime_logs ?? null : null;
    let isLiveRuntime = false;

    // Si el contenedor actual de este servicio pertenece a este despliegue (o es el último despliegue),
    // consultamos los logs de ejecución directamente desde Docker con marcas de tiempo íntegras.
    if (withRuntime && project && service && (await dockerAvailable())) {
      const cName = containerName(project, service);
      const info = await findContainer(cName);
      if (info) {
        const matchesDep = info.Config?.Labels?.['skyway.deployment'] === deployment.id;
        const isLatest = latestDeployment(deployment.service_id)?.id === deployment.id;
        if (matchesDep || (!runtimeLogs && isLatest)) {
          isLiveRuntime = info.State.Running;
          try {
            const liveText = await fetchLogsText(cName, 3000, true);
            if (liveText && liveText.trim()) {
              runtimeLogs = liveText;
              if (!deployment.runtime_logs && !isLiveRuntime) {
                saveDeploymentRuntimeLogs(deployment.id, liveText);
              }
            }
          } catch {
            /* usar runtimeLogs archivado */
          }
        }
      }
    }

    return {
      deploymentId: deployment.id,
      status: deployment.status,
      buildLogs: deployment.logs || '',
      runtimeLogs,
      isLiveRuntime,
      createdAt: deployment.created_at,
      finishedAt: deployment.finished_at,
    };
  });

  /** Descarga el log completo de un despliegue (build + deploy + runtime). */
  app.get('/api/deployments/:id/logs/download', async (req, reply) => {
    const { id } = req.params as { id: string };
    const deployment = getDeployment(id);
    if (!deployment) return reply.code(404).send({ error: 'Despliegue no encontrado' });
    if (!serviceAccess(req, reply, deployment.service_id)) return reply;

    const service = getService(deployment.service_id);
    const project = service ? getProject(service.project_id) : undefined;
    let runtimeLogs = deployment.runtime_logs || '';

    if (project && service && (await dockerAvailable())) {
      const cName = containerName(project, service);
      const info = await findContainer(cName);
      if (info && info.Config?.Labels?.['skyway.deployment'] === deployment.id) {
        try {
          const liveText = await fetchLogsText(cName, 'all', true);
          if (liveText) runtimeLogs = liveText;
        } catch {
          /* usar archivado */
        }
      }
    }

    const stamp = new Date(deployment.created_at).toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const serviceSlug = service?.slug ?? 'servicio';

    let fullText = `=== SKYWAY · REGISTRO DEL DESPLIEGUE ===\n`;
    fullText += `Despliegue: ${deployment.id}\n`;
    fullText += `Servicio: ${service?.name ?? deployment.service_id} (${serviceSlug})\n`;
    fullText += `Origen: ${deployment.trigger}\n`;
    fullText += `Estado: ${deployment.status}\n`;
    if (deployment.commit_sha) fullText += `Commit: ${deployment.commit_sha} - ${deployment.commit_msg ?? ''}\n`;
    fullText += `Fecha: ${new Date(deployment.created_at).toISOString()}\n`;
    fullText += `==========================================\n\n`;

    fullText += `--- COMPILACIÓN Y DESPLIEGUE ---\n`;
    fullText += (deployment.logs || 'Sin registro de compilación.') + '\n\n';

    if (runtimeLogs) {
      fullText += `--- APLICACIÓN (EJECUCIÓN) ---\n`;
      fullText += runtimeLogs + '\n';
    }

    reply.header('Content-Type', 'text/plain; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="deploy-${serviceSlug}-${deployment.id}-${stamp}.txt"`);
    return fullText;
  });
}
