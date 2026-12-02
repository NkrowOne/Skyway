import { FastifyInstance } from 'fastify';
import { auditSystem } from '../audit';
import { fireAlert, fireWorkspaceAlert } from '../alerts';
import { noteAutoDeployBaseline } from '../autodeploy';
import {
  deleteGithubInstallationsByNumber,
  getService,
  lastBuiltCommitSha,
  latestDeployment,
  listGithubInstallationsByNumber,
  listProjects,
  listServicesForProjects,
  setGithubInstallationSuspended,
} from '../db';
import { getStripeWebhookSecret } from '../company';
import { verifyStripeSignature } from '../stripe';
import { markInvoicePaidByStripeSession } from './billing';
import { triggerDeploy } from '../deploy/deployer';
import { forgetInstallationToken, githubAppConfig } from '../github/app';
import { parseGithubSlug } from '../github/client';
import { markManualAction } from '../monitor';
import { GitConfig, ServiceRow } from '../types';
import { hmacSha256, safeEqual } from '../util';

/** Estados no terminales: con uno vivo no se encola otro despliegue encima. */
const IN_PROGRESS = new Set(['queued', 'building', 'deploying']);

/**
 * Por qué un push a `head` no necesita otro despliegue, o null si lo necesita.
 * La comparten el webhook de la App y el de cada servicio: con los dos
 * configurados, cada push encolaba dos despliegues del mismo commit y el
 * segundo volvía a sustituir el contenedor (un segundo corte con volúmenes).
 *
 *  - El commit ya está desplegado, o desplegándose (`lastBuiltCommitSha` solo
 *    cuenta los correctos y los vivos: un reenvío de un push que falló sí despliega).
 *  - Hay un despliegue vivo que todavía no ha clonado: clonará la cabeza actual.
 *    Uno que ya clonó OTRO commit no lo cubre, y el push nuevo se encola detrás.
 */
function pushCovered(serviceId: string, head: string | null): string | null {
  if (head && head === lastBuiltCommitSha(serviceId)) return `commit ${head.slice(0, 7)} ya desplegado`;
  const latest = latestDeployment(serviceId);
  if (latest && IN_PROGRESS.has(latest.status)) {
    const clonaraLaCabeza = !latest.commit_sha && !latest.image_tag && !latest.target_commit;
    if (!head || clonaraLaCabeza || latest.commit_sha === head) return 'ya hay un despliegue en curso';
  }
  return null;
}

/**
 * Servicios que hay que desplegar por un push a `owner/repo#rama`.
 *
 * El filtro de autorización es la instalación: solo se despliegan servicios de
 * proyectos que TIENEN conectada esa instalación (propia o global). Sin eso,
 * cualquiera que instalase la App en un repo con el mismo nombre podría
 * disparar despliegues en el proyecto de otro cliente.
 */
function servicesForPush(fullName: string, branch: string, installationId: number): { service: ServiceRow; name: string }[] {
  const wanted = fullName.toLowerCase();
  const out: { service: ServiceRow; name: string }[] = [];
  // Las filas de la instalación se leen una vez: una global (sin proyecto) da
  // derecho a todos los proyectos; las demás, solo al suyo. Antes se
  // consultaban las instalaciones y los servicios proyecto a proyecto.
  const filas = listGithubInstallationsByNumber(installationId);
  const global = filas.some((row) => row.project_id === null);
  const proyectosConDerecho = new Set(filas.map((row) => row.project_id));
  const proyectos = listProjects().filter((p) => global || proyectosConDerecho.has(p.id));
  const serviciosPorProyecto = listServicesForProjects(proyectos.map((p) => p.id));
  for (const project of proyectos) {
    for (const service of serviciosPorProyecto.get(project.id) ?? []) {
      if (service.type !== 'git') continue;
      const cfg = service.config as GitConfig;
      if (cfg.autoDeploy === false) continue;
      if ((cfg.branch || 'main').toLowerCase() !== branch.toLowerCase()) continue;
      const slug = parseGithubSlug(cfg.repoUrl);
      if (!slug || `${slug.owner}/${slug.repo}`.toLowerCase() !== wanted) continue;
      out.push({ service, name: `${project.name}/${service.name}` });
    }
  }
  return out;
}

/**
 * Webhook de GitHub para auto-deploy en push.
 * Configura en GitHub: URL /api/webhooks/github/<serviceId>, content type JSON,
 * secreto = webhookSecret del servicio.
 */
export async function webhookRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (scope) => {
    // Parser propio que conserva el cuerpo crudo para verificar la firma HMAC.
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
      (req as any).rawBody = body;
      try {
        done(null, JSON.parse(body as string));
      } catch (err) {
        done(err as Error, undefined);
      }
    });

    /**
     * Webhook ÚNICO de la GitHub App. La App lo registra sola al crearse, así
     * que a partir de ahí cualquier repo conectado despliega al hacer push sin
     * tocar nada en GitHub: ni URL, ni secreto, ni un webhook por servicio.
     * Es el camino rápido —el push llega en el mismo segundo— y deja el sondeo
     * como red de seguridad.
     *
     * La ruta es estática y gana a `/:serviceId` en el enrutador, así que no
     * puede colisionar con un servicio que se llamara «app».
     */
    scope.post('/api/webhooks/github/app', async (req, reply) => {
      const cfg = githubAppConfig();
      if (!cfg || !cfg.webhookSecret) {
        return reply.code(404).send({ error: 'La GitHub App no está configurada' });
      }
      const signature = req.headers['x-hub-signature-256'] as string | undefined;
      const rawBody = (req as any).rawBody as string | undefined;
      if (!signature || !rawBody) return reply.code(401).send({ error: 'Firma requerida' });
      if (!safeEqual(signature, `sha256=${hmacSha256(cfg.webhookSecret, rawBody)}`)) {
        return reply.code(401).send({ error: 'Firma inválida' });
      }

      const event = req.headers['x-github-event'];
      const payload = req.body as any;
      if (event === 'ping') return { ok: true, pong: true };

      // Cambios de la propia instalación: mantener la BD al día evita ofrecer
      // conexiones que en GitHub ya no existen.
      if (event === 'installation') {
        const installationId = Number(payload?.installation?.id);
        if (!Number.isInteger(installationId)) return { ok: true, ignored: 'instalación sin id' };
        const action = payload?.action;
        if (action === 'deleted') {
          const removed = deleteGithubInstallationsByNumber(installationId);
          // El token cacheado seguiría vivo hasta 55 min para una instalación
          // que GitHub ya ha revocado: se olvida a la vez que las filas.
          forgetInstallationToken(installationId);
          if (removed > 0) auditSystem('github_installation_deleted', `instalación ${installationId}`);
        } else if (action === 'suspend' || action === 'unsuspend') {
          setGithubInstallationSuspended(installationId, action === 'suspend');
          auditSystem('github_installation_suspended', `instalación ${installationId}: ${action}`);
        }
        return { ok: true, action };
      }

      if (event !== 'push') return { ok: true, ignored: `evento ${event}` };

      const installationId = Number(payload?.installation?.id);
      if (!Number.isInteger(installationId) || listGithubInstallationsByNumber(installationId).length === 0) {
        return { ok: true, ignored: 'instalación no conectada en este servidor' };
      }
      if (payload?.deleted === true) return { ok: true, ignored: 'rama eliminada' };

      const ref = String(payload?.ref ?? '');
      if (!ref.startsWith('refs/heads/')) return { ok: true, ignored: `ref ${ref}` };
      const branch = ref.slice('refs/heads/'.length);
      const fullName = String(payload?.repository?.full_name ?? '');
      if (!fullName) return { ok: true, ignored: 'push sin repositorio' };

      const head = (payload?.after as string | undefined) || (payload?.head_commit?.id as string | undefined) || null;
      const matches = servicesForPush(fullName, branch, installationId);
      const started: string[] = [];
      const skipped: string[] = [];

      for (const { service, name } of matches) {
        if (pushCovered(service.id, head)) {
          skipped.push(name);
          continue;
        }
        if (head) noteAutoDeployBaseline(service.id, head);
        markManualAction(service.id);
        triggerDeploy(service.id, 'webhook');
        started.push(name);
      }

      if (started.length > 0) {
        auditSystem(
          'webhook_push',
          `${fullName}@${branch}${head ? ` ${head.slice(0, 7)}` : ''} → ${started.join(', ')}`,
        );
      }
      return { ok: true, repo: fullName, branch, deployed: started, skipped };
    });

    scope.post('/api/webhooks/github/:serviceId', async (req, reply) => {
      const { serviceId } = req.params as { serviceId: string };
      const service = getService(serviceId);
      if (!service || service.type !== 'git') {
        return reply.code(404).send({ error: 'Servicio no encontrado' });
      }
      const cfg = service.config as GitConfig;

      const signature = req.headers['x-hub-signature-256'] as string | undefined;
      const rawBody = (req as any).rawBody as string | undefined;
      if (!signature || !rawBody || !cfg.webhookSecret) {
        return reply.code(401).send({ error: 'Firma requerida' });
      }
      const expected = `sha256=${hmacSha256(cfg.webhookSecret, rawBody)}`;
      if (!safeEqual(signature, expected)) {
        return reply.code(401).send({ error: 'Firma inválida' });
      }

      const event = req.headers['x-github-event'];
      if (event === 'ping') return { ok: true, pong: true };
      if (event !== 'push') return { ok: true, ignored: `evento ${event}` };

      const payload = req.body as any;
      const expectedRef = `refs/heads/${cfg.branch || 'main'}`;
      if (payload?.ref !== expectedRef) {
        return { ok: true, ignored: `ref ${payload?.ref} (se espera ${expectedRef})` };
      }

      // Borrado de rama (git push --delete): no hay nada que construir.
      if (payload?.deleted === true) {
        return { ok: true, ignored: 'rama eliminada' };
      }

      // La opción de auto-deploy manda en AMBOS caminos (sondeo y webhook): si el
      // usuario la desactiva, un push no despliega. Ausente = activado (opt-out).
      if (cfg.autoDeploy === false) {
        return { ok: true, ignored: 'auto-deploy desactivado en este servicio' };
      }

      // Cabeza del push (sha completo). Si ese commit ya está desplegado, o lo
      // va a desplegar uno en curso —el del webhook de la App, si también está
      // configurado—, no se repite.
      const head = (payload?.after as string | undefined) || (payload?.head_commit?.id as string | undefined) || null;
      const cubierto = pushCovered(service.id, head);
      if (cubierto) return { ok: true, ignored: cubierto };

      // Sincroniza la línea base del sondeo para que no vuelva a encolar este commit.
      if (head) noteAutoDeployBaseline(service.id, head);

      const commit = head?.slice(0, 7);
      auditSystem('webhook_push', `${service.name}${commit ? ` @ ${commit}` : ''}`);
      markManualAction(service.id);
      const deployment = triggerDeploy(service.id, 'webhook');
      return { ok: true, deployment: { id: deployment.id, status: deployment.status } };
    });

    /**
     * Webhook de Stripe: al completarse el pago de una factura, se marca como
     * pagada. La firma se verifica con el secreto del endpoint (HMAC + tiempo);
     * sin firma válida, 401. Configura la URL /api/webhooks/stripe en Stripe.
     */
    scope.post('/api/webhooks/stripe', async (req, reply) => {
      const secret = getStripeWebhookSecret();
      if (!secret) return reply.code(400).send({ error: 'Webhook de Stripe no configurado' });
      const rawBody = (req as any).rawBody as string | undefined;
      const sig = req.headers['stripe-signature'] as string | undefined;
      if (!rawBody || !verifyStripeSignature(rawBody, sig, secret)) {
        return reply.code(401).send({ error: 'Firma inválida' });
      }
      const event = req.body as any;
      // `completed` cubre el pago inmediato (tarjeta); `async_payment_succeeded`
      // cubre los métodos diferidos (p. ej. SEPA) que liquidan después de cerrar
      // la sesión. En AMBOS exigimos payment_status === 'paid': la sesión puede
      // cerrarse («complete») sin que el cobro esté aún liquidado.
      if (event?.type === 'checkout.session.completed' || event?.type === 'checkout.session.async_payment_succeeded') {
        const session = event.data?.object;
        const sessionId = session?.id as string | undefined;
        if (sessionId && session?.payment_status === 'paid') {
          const outcome = markInvoicePaidByStripeSession({
            id: sessionId,
            client_reference_id: session.client_reference_id ?? null,
            metadata: session.metadata ?? null,
            amount_total: session.amount_total ?? null,
            currency: session.currency ?? null,
          });
          // Un cobro que no se puede imputar a una factura NUNCA debe pasar en
          // silencio: el dinero ya está en Stripe y alguien tiene que actuar.
          switch (outcome.result) {
            case 'pagada':
              auditSystem('invoice_paid_stripe', `${outcome.invoice.number ?? outcome.invoice.id} (sesión ${sessionId})`);
              break;
            case 'ya_pagada':
              break; // reenvío del mismo evento: idempotente
            case 'anulada':
              auditSystem('invoice_paid_anulada', `${outcome.invoice.number ?? outcome.invoice.id} (sesión ${sessionId})`);
              fireWorkspaceAlert({
                severity: 'critical',
                workspaceId: outcome.invoice.workspace_id,
                type: 'stripe_pago_factura_anulada',
                title: 'Cobro sobre una factura anulada',
                message: `Stripe ha cobrado la sesión ${sessionId} de la factura ${outcome.invoice.number ?? outcome.invoice.id}, que está anulada.`,
                explanation:
                  'Una factura anulada es un estado terminal y no se marca como pagada. Revisa el cobro en Stripe: normalmente procede devolverlo, o imputarlo a la factura que sustituyó a la anulada.',
                dedupeKey: `stripe:anulada:${sessionId}`,
              });
              break;
            case 'importe_no_cuadra':
              auditSystem('invoice_paid_descuadre', `${outcome.invoice.number ?? outcome.invoice.id}: ${outcome.detail}`);
              fireWorkspaceAlert({
                severity: 'critical',
                workspaceId: outcome.invoice.workspace_id,
                type: 'stripe_importe_descuadrado',
                title: 'Cobro de Stripe con importe distinto al facturado',
                message: `Sesión ${sessionId}: ${outcome.detail}.`,
                explanation: 'La factura no se ha marcado como pagada. Comprueba el cobro en Stripe antes de marcarla como cobrada manualmente.',
                dedupeKey: `stripe:descuadre:${sessionId}`,
              });
              break;
            case 'cobro_duplicado':
              // La factura ya estaba saldada por otra vía o con otra sesión: este
              // cobro es dinero de más que hay que devolver, no un reenvío.
              auditSystem('invoice_paid_duplicado', `${outcome.invoice.number ?? outcome.invoice.id} (sesión ${sessionId}): ${outcome.detail}`);
              fireWorkspaceAlert({
                severity: 'critical',
                workspaceId: outcome.invoice.workspace_id,
                type: 'stripe_cobro_duplicado',
                title: 'Posible cobro duplicado en Stripe',
                message: `Sesión ${sessionId} sobre la factura ${outcome.invoice.number ?? outcome.invoice.id}, que ${outcome.detail}.`,
                explanation: 'La factura no se ha vuelto a marcar como pagada. Comprueba en Stripe si procede devolver este cobro.',
                dedupeKey: `stripe:duplicado:${sessionId}`,
              });
              break;
            case 'sin_factura':
              auditSystem('invoice_paid_huerfano', sessionId);
              fireAlert({
                severity: 'critical',
                type: 'stripe_pago_huerfano',
                title: 'Cobro de Stripe sin factura asociada',
                message: `La sesión ${sessionId} se ha cobrado pero no corresponde a ninguna factura de Skyway.`,
                explanation: 'Puede tratarse de un enlace de una factura eliminada o de un cobro ajeno a Skyway. Revísalo en el panel de Stripe.',
                dedupeKey: `stripe:huerfano:${sessionId}`,
              });
              break;
          }
        }
      }
      return { received: true };
    });
  });
}
