import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pideAprobacion } from '../borradosintoken';
import { accessibleProjectRows, assertProjectAccess, assertProjectManage, currentUser, requireAuth } from '../auth';
import { audit } from '../audit';
import { rechazarProyectoCortado } from '../cortado';
import {
  activeDeploymentsByProject,
  bumpProjectConfigRev,
  clearProjectMemberships,
  createProject,
  countWorkspaceProjects,
  getMailwayLink,
  getOrCreateWorkspaceByName,
  getProject,
  getProjectVars,
  getWorkspace,
  listProjects,
  listServices,
  listServicesForProjects,
  openAlertCountsByService,
  patchProjectVars,
  projectDashboardMeta,
  projectSlugExists,
  quitarComparticionesDeProyecto,
  servicesWithPendingChanges,
  setProjectVars,
  setProjectWorkspace,
  updateProjectMeta,
} from '../db';
import { destaparCon, errorSinValor, variablesPara } from '../valorestapados';
import { envPatchSchema, invalidEnvKey, publicServiceConfig } from './services';
import { toDeployFeedItem } from '../events';
import { dockerAvailable } from '../docker/client';
import { desconectarDeRed, listServiceContainers } from '../docker/containers';
import { projectNetworkName } from '../docker/networks';
import { dockerSnapshot, runtimeIn, Snapshot } from '../docker/sampler';
import { triggerDeploy } from '../deploy/deployer';
import { bloqueoPorCambioConCorreo } from '../domainmigration';
import { markManualAction } from '../monitor';
import { enOtroServidor } from '../enotroservidor';
import { mailwayConfigured, releaseProjectClient } from '../mailway';
import { disableProjectAi, enableProjectAi, ProjectAiError } from '../projectai';
import { confirmsDeletion, purgeProject, PurgeBlockedError, purgeSummary, warningsForAudit } from '../purge';
import { consumoDeCuenta, effectiveQuota, isWorkspaceActive, workspacePlan } from '../quota';
import { Reparto, aplicarEnCaliente, escribirReparto, repartoDeCuenta, usoDeCuenta } from '../tope';
import { ServiceConfig, ServiceRow, ServiceRuntime, WorkspaceRow } from '../types';
import { slugify, VISIBLE_NAME_ERROR, VISIBLE_NAME_RE } from '../util';

const projectSchema = z.object({
  name: z.string().trim().min(1, 'Nombre requerido').max(60).regex(VISIBLE_NAME_RE, VISIBLE_NAME_ERROR),
  // Texto de cliente: reutiliza o crea un workspace con ese nombre (compat con el flujo anterior).
  client: z.string().trim().max(80).optional(),
  // Asignación explícita a un workspace (admin). null desasigna.
  workspaceId: z.string().trim().nullable().optional(),
});

/**
 * Antigüedad tolerada de la foto de Docker en las lecturas del panel. El panel
 * repite estas consultas cada pocos segundos: sin foto compartida, cada una
 * lanzaba un `inspect` por servicio contra el socket.
 */
const PANEL_MAX_AGE_MS = 4000;

/** Proyectos que se están eliminando: un segundo DELETE a la vez no repite el trabajo. */
const deletingProjects = new Set<string>();

function serviceWithRuntime(service: ServiceRow, snap: Snapshot, pending: ReadonlySet<string>) {
  const runtime: ServiceRuntime = runtimeIn(snap, service.id);
  // Vista de proyecto: la ven todos sus miembros, así que sin secretos.
  // `pendingChanges`: cambios guardados que su último despliegue no lleva.
  return { ...service, config: publicServiceConfig(service.config), runtime, pendingChanges: pending.has(service.id) };
}

/**
 * Saca de la red del otro proyecto las copias en marcha de las comparticiones
 * retiradas (las que arranquen después ya no se conectan). Sin Docker queda
 * para el próximo despliegue.
 */
async function desconectarComparticiones(quitadas: { serviceId: string; projectId: string }[]): Promise<void> {
  if (!(await dockerAvailable())) return;
  for (const { serviceId, projectId } of quitadas) {
    const destino = getProject(projectId);
    if (!destino) continue;
    for (const c of await listServiceContainers(serviceId)) await desconectarDeRed(c.id, projectNetworkName(destino));
  }
}

/** De dónde sale un servicio: con esto el panel lo busca en su paleta y le pone su icono. */
function origenDelServicio(cfg: ServiceConfig) {
  const { repoUrl, image, template, icon, staticSite } = cfg as { repoUrl?: string; image?: string; template?: string; icon?: string; staticSite?: object };
  return { repoUrl, image, template, icon, staticSite: staticSite ? true : undefined };
}

export async function projectRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  app.get('/api/projects', async (req) => {
    const user = currentUser(req)!;
    // El panel sondea la lista cada 8 s y de cada servicio solo usa su origen:
    // con `?resumen=1` no viaja el resto de la configuración, que es casi todo el peso.
    const resumen = (req.query as { resumen?: string }).resumen === '1';
    const projects = accessibleProjectRows(user, listProjects());
    const meta = projectDashboardMeta();
    // Una consulta para los servicios de todos los proyectos: el panel sondea
    // esto cada 8 s y antes lanzaba una por proyecto.
    const servicesByProject = listServicesForProjects(projects.map((p) => p.id));
    return {
      projects: projects.map((p) => {
        const sList = servicesByProject.get(p.id) ?? [];
        return {
          ...p,
          serviceCount: sList.length,
          services: sList.map((s) => ({
            id: s.id,
            name: s.name,
            type: s.type,
            config: resumen ? origenDelServicio(s.config) : publicServiceConfig(s.config),
          })),
          lastDeployAt: meta[p.id]?.lastDeployAt ?? null,
          openAlerts: meta[p.id]?.openAlerts ?? 0,
          activeDeploys: meta[p.id]?.activeDeploys ?? 0,
        };
      }),
    };
  });

  app.post('/api/projects', async (req, reply) => {
    const user = currentUser(req)!;
    if (user.role === 'member') {
      return reply.code(403).send({ error: 'Requiere ser administrador o propietario de la cuenta' });
    }
    // `ai`: activar la IA del proyecto al crearlo (emite su clave del gateway).
    const body = projectSchema.extend({ ai: z.boolean().optional() }).parse(req.body);

    // Resolver el workspace destino según el rol.
    let workspace: WorkspaceRow | undefined;
    if (user.role === 'owner') {
      if (!user.workspace_id) return reply.code(403).send({ error: 'Tu usuario no tiene ninguna cuenta asignada' });
      workspace = getWorkspace(user.workspace_id);
      // No es un error de la petición: la cuenta apunta a un workspace que ya no
      // existe (borrado sin reasignar a sus usuarios). Solo el admin lo arregla.
      if (!workspace) {
        return reply.code(409).send({
          error: 'La cuenta de tu usuario ya no existe. Solicita a un administrador que te asigne otra.',
        });
      }
    } else if (body.workspaceId) {
      workspace = getWorkspace(body.workspaceId);
      if (!workspace) return reply.code(400).send({ error: 'Cuenta desconocida' });
    } else if (body.client && body.client.trim()) {
      workspace = getOrCreateWorkspaceByName(body.client.trim());
    }

    if (workspace) {
      if (!isWorkspaceActive(workspace)) {
        return reply.code(403).send({ error: 'La cuenta está suspendida: no se pueden crear proyectos.' });
      }
      const quota = effectiveQuota(workspace, workspacePlan(workspace));
      if (countWorkspaceProjects(workspace.id) >= quota.maxProjects) {
        return reply.code(409).send({
          error: `La cuenta ha alcanzado su límite de ${quota.maxProjects} proyectos. Un administrador puede ampliar la cuota.`,
        });
      }
    }

    let slug = slugify(body.name);
    let i = 2;
    while (projectSlugExists(slug)) slug = `${slugify(body.name)}-${i++}`;
    const project = createProject(body.name, slug, workspace?.name ?? null, workspace?.id ?? null);
    audit(req, 'project_created', {
      type: 'project',
      id: project.id,
      detail: workspace ? `${project.name} · ${workspace.name}` : project.name,
    });
    reply.code(201);
    if (!body.ai) return { project };

    // La IA va después y aparte: si no se puede activar, el proyecto queda creado
    // igualmente y se dice por qué (se puede activar luego desde el proyecto).
    let ai: { ok: true; key: string; notices: string[] } | { ok: false; error: string; code: string };
    if (req.authMethod !== 'cookie') {
      // Emite una credencial: como las claves de IA de la cuenta, solo desde el navegador.
      ai = { ok: false, error: 'Activar la IA requiere una sesión de navegador, no un token de API.', code: 'session_required' };
    } else {
      try {
        const r = await enableProjectAi(project.id, user);
        ai = { ok: true, key: r.secret, notices: r.notices };
        audit(req, 'project_ai_enabled', { type: 'project', id: project.id, detail: project.name });
      } catch (err) {
        if (!(err instanceof ProjectAiError)) req.log.error({ projectId: project.id, err }, 'No se ha podido activar la IA del proyecto recién creado');
        ai = err instanceof ProjectAiError
          ? { ok: false, error: err.message, code: err.code }
          : { ok: false, error: 'No se ha podido activar la IA. Inténtalo desde el proyecto.', code: 'error' };
      }
    }
    return { project, ai };
  });

  app.get('/api/projects/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = getProject(id);
    if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
    if (!assertProjectAccess(req, reply, id)) return reply;
    // Una sola foto para todo el proyecto, y es ella quien dice si Docker
    // respondía: así el `docker` que se devuelve no puede contradecir a los
    // estados que lo acompañan.
    const snap = await dockerSnapshot(PANEL_MAX_AGE_MS);
    const docker = snap.docker;
    const rows = listServices(id);
    const pending = servicesWithPendingChanges(rows);
    const services = rows.map((s) => serviceWithRuntime(s, snap, pending));
    // activeDeploys va en la carga inicial para que la rejilla ya pinte «hay
    // una versión saliendo» en el primer render, sin esperar al stream.
    const active = activeDeploymentsByProject(id);
    return {
      project,
      services,
      docker,
      alertCounts: openAlertCountsByService(id),
      activeDeploys: Object.fromEntries(
        Object.entries(active).map(([serviceId, row]) => [serviceId, toDeployFeedItem(row, id)]),
      ),
    };
  });

  app.patch('/api/projects/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = getProject(id);
    if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
    if (!assertProjectManage(req, reply, id)) return reply;
    const user = currentUser(req)!;
    const body = projectSchema.partial().parse(req.body);
    const name = body.name ?? project.name;

    // Solo el admin puede reasignar el proyecto a otro workspace (o desasignarlo);
    // el propietario únicamente renombra dentro del suyo.
    const reassigning = user.role === 'admin' && (body.workspaceId !== undefined || body.client !== undefined);
    if (reassigning) {
      // Lo que se hace con una cuenta (impago, baja, supresión) no llega al otro servidor.
      const otraCuenta = body.workspaceId ? body.workspaceId !== project.workspace_id : !!body.client?.trim() && body.client.trim() !== project.client;
      if (otraCuenta && enOtroServidor(id)) {
        return reply.code(409).send({ error: 'Este proyecto está en otro servidor y no se puede asignar a una cuenta. Vuelve a traerlo antes a este.' });
      }
      let workspace: WorkspaceRow | undefined;
      if (body.workspaceId) {
        workspace = getWorkspace(body.workspaceId);
        if (!workspace) return reply.code(400).send({ error: 'Cuenta desconocida' });
      } else if (body.client && body.client.trim()) {
        // Antes de buscarla: si no existe, buscarla la crea.
        if (body.client.trim() !== project.client && pideAprobacion(req, reply, 'cuenta_de_proyecto')) return reply;
        workspace = getOrCreateWorkspaceByName(body.client.trim());
      }
      const changingWorkspace = (workspace?.id ?? null) !== project.workspace_id;
      if (changingWorkspace && pideAprobacion(req, reply, 'cuenta_de_proyecto')) return reply;
      if (workspace && changingWorkspace) {
        const quota = effectiveQuota(workspace, workspacePlan(workspace));
        if (countWorkspaceProjects(workspace.id) >= quota.maxProjects) {
          return reply.code(409).send({ error: `La cuenta de destino ha alcanzado su límite de ${quota.maxProjects} proyectos.` });
        }
      }
      // Cuenta destino con tope real: los servicios del proyecto entran con
      // límite (el que no lo traiga recibe uno del reparto) y todos tienen que
      // caber. Si no caben, o alguno quedaría con menos RAM de la que usa, el
      // proyecto no se mueve.
      let repartoEntrada: Reparto | null = null;
      if (workspace && changingWorkspace) {
        const cap = consumoDeCuenta(workspace, workspacePlan(workspace)).cap;
        if (cap) {
          const entran = listServices(id);
          const uso = await usoDeCuenta(workspace.id, entran);
          repartoEntrada = repartoDeCuenta(workspace.id, cap, uso, entran);
          const motivo =
            repartoEntrada.bloqueos.map((b) => b.message).join(' ') ||
            (repartoEntrada.riesgos.length > 0
              ? `Algún servicio quedaría con menos RAM de la que usa ahora: ${repartoEntrada.lineas.filter((l) => l.riesgoRam).map((l) => `«${l.name}»`).join(', ')}. Fija antes su límite en Ajustes del servicio → Recursos.`
              : '');
          if (motivo) {
            return reply.code(409).send({ error: `La cuenta destino tiene tope de recursos y el proyecto no cabe. ${motivo}`, code: 'cap_conflict', reparto: repartoEntrada });
          }
        }
      }
      updateProjectMeta(id, name, workspace?.name ?? null);
      setProjectWorkspace(id, workspace?.id ?? null, workspace?.name ?? null);
      if (repartoEntrada) void aplicarEnCaliente(escribirReparto(repartoEntrada));
      // Al cambiar de workspace, se retiran los accesos de miembros del anterior
      // (sus asignaciones puntuales ya no corresponden al nuevo cliente).
      if (changingWorkspace) clearProjectMemberships(id);
      // La clave de IA del proyecto es de la cuenta anterior: seguir usándola
      // cargaría el consumo a un cliente que ya no tiene el proyecto.
      if (changingWorkspace && disableProjectAi(id)) {
        audit(req, 'project_ai_disabled', { type: 'project', id, detail: `${name}: clave de IA revocada al cambiar de cuenta` });
      }
      // Y las comparticiones de red, en los dos sentidos: solo se comparte
      // dentro de una misma cuenta, y moverlo dejaba conectadas las redes
      // privadas de dos clientes distintos.
      if (changingWorkspace) {
        const quitadas = quitarComparticionesDeProyecto(id);
        if (quitadas.length > 0) {
          audit(req, 'service_shares_cleared', {
            type: 'project',
            id,
            detail: `${name}: ${quitadas.length} comparticiones retiradas al cambiar de cuenta`,
          });
          void desconectarComparticiones(quitadas).catch((err: unknown) =>
            req.log.warn({ projectId: id, err }, 'No se han podido desconectar de la red las comparticiones retiradas; se aplicará en el próximo despliegue'),
          );
        }
      }
    } else {
      updateProjectMeta(id, name, project.client);
    }
    audit(req, 'project_updated', { type: 'project', id, detail: name });
    return { project: getProject(id) };
  });

  /**
   * Elimina el proyecto con TODOS sus datos: contenedores, volúmenes de todos
   * sus servicios, imágenes construidas, copias de seguridad en disco y red
   * (ver `purge.ts`). No hay opción para conservar los datos: un volumen que
   * sobrevive a su proyecto lo heredaba el siguiente proyecto con el mismo
   * nombre. Por eso se exige `?confirm=` con el nombre del proyecto (o su
   * slug), y sin Docker no se borra nada: borrar solo las filas dejaría los
   * datos sin dueño.
   */
  app.delete('/api/projects/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { confirm } = (req.query ?? {}) as { confirm?: unknown };
    const project = getProject(id);
    if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
    if (!assertProjectManage(req, reply, id)) return reply;
    if (pideAprobacion(req, reply, 'borrar_proyecto')) return reply;
    if (!confirmsDeletion(confirm, project)) {
      return reply.code(400).send({
        error:
          typeof confirm === 'string' && confirm.trim()
            ? `El texto de confirmación no coincide con el nombre del proyecto («${project.name}»). No se ha eliminado nada.`
            : `Para eliminar el proyecto, confirma con su nombre («${project.name}») en el parámetro confirm. Se eliminarán sus servicios y todos sus datos (volúmenes, bases de datos y copias de seguridad) sin posibilidad de recuperarlos.`,
      });
    }
    if (deletingProjects.has(id)) return reply.code(409).send({ error: 'El proyecto ya se está eliminando.' });
    const cambioAbierto = bloqueoPorCambioConCorreo(id, 'eliminar el proyecto');
    if (cambioAbierto) return reply.code(409).send({ error: cambioAbierto, code: 'migration_open' });
    if (!(await dockerAvailable(true))) {
      return reply.code(503).send({
        error: 'Docker no está disponible: no es posible eliminar el proyecto sin eliminar sus datos. Vuelve a intentarlo cuando Docker responda. No se ha eliminado nada.',
      });
    }

    deletingProjects.add(id);
    try {
      // El vínculo de correo se borra con el proyecto (ON DELETE CASCADE); en
      // Mailway se suelta la referencia en segundo plano para que el cliente no
      // quede apuntando a un proyecto que ya no existe (solo si todavía la
      // lleva: si es de otra integración no se toca). Sus buzones siguen allí.
      const mailLink = getMailwayLink(id);
      const report = await purgeProject(project);
      if (mailLink && mailwayConfigured()) {
        void releaseProjectClient(id, mailLink.client_id).catch((err: unknown) => {
          req.log.warn({ clientId: mailLink.client_id }, `No se pudo desvincular el cliente de Mailway: ${(err as Error)?.message ?? err}`);
        });
      }
      // El slug va en el registro: es lo que permite saber, después, qué nombres
      // de volumen tenía el proyecto.
      audit(req, 'project_deleted', {
        type: 'project',
        id,
        detail:
          `${project.name} (${project.slug}) · ${purgeSummary(report)}` +
          warningsForAudit(report.warnings),
      });
      return {
        ok: true,
        warnings: report.warnings,
        removed: { services: report.services, volumes: report.volumes, images: report.images, backups: report.backups },
      };
    } catch (err) {
      if (!(err instanceof PurgeBlockedError)) throw err;
      return reply.code(409).send({
        error: `No se han podido detener todos los servicios en marcha: no se han eliminado los datos ni el proyecto. Vuelve a intentarlo. ${err.message}`,
        warnings: err.warnings,
      });
    } finally {
      deletingProjects.delete(id);
    }
  });

  /** Despliega de una vez todos los servicios de repo e imagen del proyecto. */
  app.post('/api/projects/:id/deploy-all', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = getProject(id);
    if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
    if (!assertProjectAccess(req, reply, id)) return reply;
    if (rechazarProyectoCortado(reply, id)) return reply;
    const targets = listServices(id).filter((s) => s.type !== 'database');
    for (const service of targets) {
      markManualAction(service.id);
      triggerDeploy(service.id, 'manual');
    }
    audit(req, 'project_deploy_all', { type: 'project', id, detail: `${project.name}: ${targets.length} servicios` });
    reply.code(202);
    return { count: targets.length };
  });

  // ---- variables compartidas del proyecto ----
  app.get('/api/projects/:id/vars', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!getProject(id)) return reply.code(404).send({ error: 'Proyecto no encontrado' });
    if (!assertProjectAccess(req, reply, id)) return reply;
    return { vars: variablesPara(req, getProjectVars(id)) };
  });

  app.put('/api/projects/:id/vars', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!getProject(id)) return reply.code(404).send({ error: 'Proyecto no encontrado' });
    if (!assertProjectAccess(req, reply, id)) return reply;
    const body = z.object({ vars: z.record(z.string(), z.string()) }).parse(req.body);
    const mala = invalidEnvKey(Object.keys(body.vars));
    if (mala !== null) return reply.code(400).send({ error: `Nombre de variable inválido: ${mala}`, code: 'invalid_key' });
    const { vars, sinValor } = destaparCon(getProjectVars(id), body.vars);
    if (sinValor) return reply.code(400).send(errorSinValor(sinValor));
    setProjectVars(id, vars);
    bumpProjectConfigRev(id);
    audit(req, 'project_vars_updated', { type: 'project', id, detail: `${Object.keys(body.vars).length} variables` });
    return { ok: true, needsRedeploy: true, affected: affectedServices(id) };
  });

  /**
   * Guardado del modal de variables compartidas: solo los cambios de quien
   * edita (como `PATCH /services/:id/env`). Devuelve los servicios a los que
   * llegan, que son todos los del proyecto, para ofrecer desplegarlos.
   */
  app.patch('/api/projects/:id/vars', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!getProject(id)) return reply.code(404).send({ error: 'Proyecto no encontrado' });
    if (!assertProjectAccess(req, reply, id)) return reply;
    const body = envPatchSchema.parse(req.body ?? {});
    const mala = invalidEnvKey([...Object.keys(body.set), ...body.unset]);
    if (mala !== null) return reply.code(400).send({ error: `Nombre de variable inválido: ${mala}`, code: 'invalid_key' });
    const { vars: set, sinValor } = destaparCon(getProjectVars(id), body.set);
    if (sinValor) return reply.code(400).send(errorSinValor(sinValor));
    const cambiadas = Object.keys(set).length;
    const quitadas = body.unset.filter((k) => !Object.hasOwn(body.set, k)).length;
    if (cambiadas + quitadas > 0) {
      patchProjectVars(id, set, body.unset);
      bumpProjectConfigRev(id);
      audit(req, 'project_vars_updated', { type: 'project', id, detail: `${cambiadas} definidas, ${quitadas} eliminadas` });
    }
    return { ok: true, needsRedeploy: cambiadas + quitadas > 0, vars: variablesPara(req, getProjectVars(id)), affected: affectedServices(id) };
  });
}

/**
 * Servicios a los que llegan las variables compartidas (todos los del proyecto)
 * y que tienen algo desplegado: los que hay que volver a desplegar para aplicarlas.
 */
function affectedServices(projectId: string): { id: string; name: string; type: string }[] {
  const rows = listServices(projectId);
  const pending = servicesWithPendingChanges(rows);
  return rows.filter((s) => pending.has(s.id)).map((s) => ({ id: s.id, name: s.name, type: s.type }));
}
