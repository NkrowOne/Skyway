import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertProjectAccess, requireAuth } from '../auth';
import { audit } from '../audit';
import { corteDeServicio, TEXTOS_CORTE } from '../cortado';
import { esWebSubida } from '../webestatica';
import {
  deploymentSummary,
  getDeployment,
  getDeploymentAiExplanation,
  getProject,
  getService,
  latestDeployment,
  listDeployments,
  saveDeploymentRuntimeLogs,
  setDeploymentAiExplanation,
  setDeploymentDiagnosis,
} from '../db';
import { aplicarArreglos, proponerArreglos } from '../deploy/arreglos';
import { cancelDeployment, triggerDeploy } from '../deploy/deployer';
import { diagnose } from '../deploy/diagnose';
import { ErrorExplicacion, ExplicacionIA, explicacionDisponible, explicarDespliegue, getModeloExplicacion } from '../deploy/explicacionia';
import { rateLimit } from '../ratelimit';
import { DeploymentRow, Diagnosis, ProjectRow, ServiceRow } from '../types';
import { dockerAvailable } from '../docker/client';
import { containerName, fetchLogsText, findContainer, imageExists } from '../docker/containers';
import { imageTagsOf } from '../docker/etiquetas';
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

/** Despliegue fallido con su servicio y proyecto, o la respuesta de error ya enviada. */
function fallidoConServicio(
  req: FastifyRequest,
  reply: FastifyReply,
  id: string,
): { deployment: DeploymentRow; service: ServiceRow; project: ProjectRow } | null {
  const deployment = getDeployment(id);
  if (!deployment) {
    reply.code(404).send({ error: 'Despliegue no encontrado' });
    return null;
  }
  if (!serviceAccess(req, reply, deployment.service_id)) return null;
  const service = getService(deployment.service_id);
  const project = service ? getProject(service.project_id) : undefined;
  if (!service || !project) {
    reply.code(404).send({ error: 'Servicio no encontrado' });
    return null;
  }
  if (deployment.status !== 'failed') {
    reply.code(400).send({ error: 'Solo los despliegues fallidos tienen diagnóstico.', code: 'not_failed' });
    return null;
  }
  return { deployment, service, project };
}

/**
 * Diagnóstico recalculado con las reglas actuales sobre el registro guardado:
 * así un despliegue que falló antes de una mejora de las reglas también se
 * beneficia. Si no se puede (sin error), queda el que se guardó al fallar.
 */
function diagnosticoActual(deployment: DeploymentRow): Diagnosis | null {
  const fresco = diagnose(deployment.error, deployment.logs || '');
  if (fresco) return fresco;
  if (!deployment.diagnosis) return null;
  try {
    return JSON.parse(deployment.diagnosis) as Diagnosis;
  } catch {
    return null;
  }
}

function explicacionGuardada(deploymentId: string): ExplicacionIA | null {
  const raw = getDeploymentAiExplanation(deploymentId);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ExplicacionIA;
  } catch {
    return null;
  }
}

/** Cada explicación es una llamada de pago a Gemini: tope por usuario. */
const limiteExplicacion = rateLimit({ max: 10, windowMs: 10 * 60_000 });

type VueltaAtras = { ok: true; deployment: DeploymentRow } | { ok: false; status: number; cuerpo: { error: string; code?: string; commit?: string | null } };

/**
 * Vuelve a la versión de un despliegue correcto, sin decir quién puede: lo
 * comprueba quien llama (el panel aquí, la clave de los agentes en
 * `routes/agentes.ts`). Los motivos de un rechazo no nombran al cliente.
 */
export async function volverAVersion(req: FastifyRequest, deployment: DeploymentRow): Promise<VueltaAtras> {
  const no = (status: number, error: string, extra: { code?: string; commit?: string | null } = {}): VueltaAtras => ({ ok: false, status, cuerpo: { error, ...extra } });
  if (deployment.status !== 'success' || !deployment.image_tag) return no(400, 'Solo se puede volver a un despliegue correcto');
  const service = getService(deployment.service_id);
  if (!service) return no(404, 'Servicio no encontrado');
  if (service.type !== 'git' && !esWebSubida(service)) {
    return no(400, 'Solo los servicios de repositorio y las webs estáticas admiten volver a una versión anterior (los de imagen fija se vuelven a desplegar directamente)');
  }
  const corte = corteDeServicio(service);
  if (corte) return no(409, TEXTOS_CORTE[corte].error, { code: TEXTOS_CORTE[corte].code });
  // Sin la imagen el despliegue fallaría (y lanzaría una alerta de despliegue
  // fallido en pleno incidente): se rechaza antes de crear nada. Si Docker no
  // responde no se puede saber y se deja seguir, como antes.
  if ((await dockerAvailable()) && !(await imageExists(deployment.image_tag))) {
    return no(
      409,
      `La imagen de esta versión ya no está en el servidor (solo se conservan las de las últimas versiones correctas). ` +
        (deployment.commit_sha
          ? `Para volver a ella, reconstruye el commit ${deployment.commit_sha.slice(0, 7)}.`
          : 'Realiza un despliegue normal.'),
      { code: 'image_purged', commit: deployment.commit_sha },
    );
  }
  markManualAction(service.id);
  audit(req, 'service_rollback', { type: 'service', id: service.id, detail: `${service.name} → ${deployment.image_tag}` });
  return { ok: true, deployment: triggerDeploy(service.id, 'rollback', { imageTag: deployment.image_tag }) };
}

export async function deploymentRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  /**
   * Diagnóstico en vivo de un despliegue fallido: la causa según las reglas,
   * la línea del registro que la delata, los arreglos que se pueden aplicar
   * con el estado actual del servicio y la explicación con IA si ya existe.
   */
  app.get('/api/deployments/:id/diagnostico', async (req, reply) => {
    const { id } = req.params as { id: string };
    const found = fallidoConServicio(req, reply, id);
    if (!found) return reply;
    const diag = diagnosticoActual(found.deployment);
    const arreglos = diag ? await proponerArreglos(found.project, found.service, diag, found.deployment.logs || '') : [];
    return {
      diagnostico: diag ? { ...diag, arreglos } : null,
      ia: { disponible: explicacionDisponible(), modelo: explicacionDisponible() ? getModeloExplicacion() : null, explicacion: explicacionGuardada(id) },
    };
  });

  /**
   * Aplica arreglos del diagnóstico. El cliente solo elige ids: cada arreglo
   * se recalcula aquí con el estado actual, y los que ya no hacen falta se
   * devuelven en `noDisponibles` sin tocar nada.
   */
  app.post('/api/deployments/:id/arreglos', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        ids: z.array(z.string().trim().min(1).max(300)).min(1, 'Elige al menos una corrección').max(10),
        desplegar: z.boolean().default(true),
      })
      .parse(req.body ?? {});
    const found = fallidoConServicio(req, reply, id);
    if (!found) return reply;
    const { deployment, service, project } = found;
    const diag = diagnosticoActual(deployment);
    if (!diag) return reply.code(409).send({ error: 'Este despliegue no tiene diagnóstico.', code: 'no_diagnosis' });
    const { aplicados, noDisponibles } = await aplicarArreglos(project, service, diag, deployment.logs || '', body.ids);
    if (aplicados.length === 0) {
      return reply.code(409).send({
        error: 'Estas correcciones ya no son necesarias: la configuración ya está corregida. Vuelve a desplegar.',
        code: 'nothing_to_apply',
        noDisponibles,
      });
    }
    audit(req, 'service_fix_applied', {
      type: 'service',
      id: service.id,
      detail: `${service.name}: ${aplicados.map((a) => a.titulo).join('; ')}`,
    });
    // El diagnóstico guardado deja de ofrecer lo que ya se aplicó.
    const restantes = await proponerArreglos(project, getService(service.id) ?? service, diag, deployment.logs || '');
    setDeploymentDiagnosis(id, { ...diag, arreglos: restantes });
    let nuevo = null;
    if (body.desplegar) {
      markManualAction(service.id);
      audit(req, 'service_deploy', { type: 'service', id: service.id, detail: `${service.name} (tras aplicar correcciones)` });
      nuevo = triggerDeploy(service.id, 'manual');
    }
    if (nuevo) reply.code(202);
    return { aplicados, noDisponibles, deployment: nuevo };
  });

  /**
   * Explicación con IA de un despliegue fallido. Se guarda: una segunda
   * petición devuelve la misma sin volver a llamar a Gemini, salvo `rehacer`.
   */
  app.post('/api/deployments/:id/explicacion-ia', { preHandler: limiteExplicacion }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ rehacer: z.boolean().default(false) }).parse(req.body ?? {});
    const found = fallidoConServicio(req, reply, id);
    if (!found) return reply;
    if (!body.rehacer) {
      const guardada = explicacionGuardada(id);
      if (guardada) return { explicacion: guardada };
    }
    if (!explicacionDisponible()) {
      return reply.code(409).send({
        error: 'La explicación con IA no está disponible: requiere la clave de Gemini en Contabilidad → IA de los clientes.',
        code: 'ai_unavailable',
      });
    }
    try {
      const explicacion = await explicarDespliegue(found.deployment, found.service, diagnosticoActual(found.deployment));
      setDeploymentAiExplanation(id, explicacion);
      audit(req, 'deployment_ai_explained', { type: 'deployment', id, detail: `${found.service.name} (${explicacion.modelo})` });
      return { explicacion };
    } catch (err: any) {
      if (err instanceof ErrorExplicacion) return reply.code(err.status).send({ error: err.message, code: 'ai_failed' });
      throw err;
    }
  });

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
      // La última lista conocida de imágenes del servicio (docker/etiquetas.ts): una versión nueva obliga a pedir otra.
      const ultima = deployments.find((d) => d.status === 'success')?.id ?? '';
      tags = await imageTagsOf(`skyway/${project.slug}-${service.slug}`, ultima);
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
      return reply.code(409).send({ error: 'No se pudo cancelar (es posible que acabe de terminar)' });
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
    const r = await volverAVersion(req, deployment);
    if (!r.ok) return reply.code(r.status).send(r.cuerpo);
    reply.code(202);
    return { deployment: r.deployment };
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
