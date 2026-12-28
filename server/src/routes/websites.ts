import { FastifyInstance } from 'fastify';
import { accessibleProjectRows, currentUser, requireAuth } from '../auth';
import {
  getSetting,
  latestDeploymentsByService,
  listProjects,
  listServicesForProjects,
  openAlertCountsByServiceForProjects,
} from '../db';
import { aggregateReplicaState, configuredReplicas } from '../docker/containers';
import { dockerSnapshot } from '../docker/sampler';
import { tlsEnabled } from '../tls';
import { ContainerState } from '../types';
import { esWebDeRepositorio, esWebSubida } from '../webestatica';

/**
 * Vista global de sitios web: todos los servicios desplegables (repo/imagen)
 * de todos los proyectos accesibles, con su estado, dominios y último deploy.
 */
export async function websiteRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  app.get('/api/websites', async (req) => {
    const user = currentUser(req)!;
    // Una sola foto de Docker para toda la vista. Es ella quien dice si el
    // daemon respondía: preguntarlo aparte daba dos verdades distintas y, con
    // el ping recuperado y la foto todavía vacía, la vista pintaba todos los
    // sitios como caídos.
    const snap = await dockerSnapshot(5000);
    const dockerUp = snap.docker;
    const tls = tlsEnabled();
    const sites: any[] = [];

    // Servicios y últimos despliegues de todos los proyectos en dos consultas:
    // la vista se sondea cada 8 s y antes hacía dos por servicio.
    const projects = accessibleProjectRows(user, listProjects());
    const servicesByProject = listServicesForProjects(projects.map((p) => p.id));
    const sitios = [...servicesByProject.values()].flat().filter((s) => s.type !== 'database');
    const lastDeploys = latestDeploymentsByService(sitios.map((s) => s.id));
    const alertCounts = openAlertCountsByServiceForProjects(projects.map((p) => p.id));

    for (const project of projects) {
      for (const service of servicesByProject.get(project.id) ?? []) {
        if (service.type === 'database') continue;
        const cfg = service.config as any;
        const total = configuredReplicas(service);
        let running = 0;
        const states: ContainerState[] = [];
        let startedAt: string | null = null;
        let exitCode: number | null = null;
        if (dockerUp) {
          for (const replica of snap.byService.get(service.id)?.perReplica ?? []) {
            if (replica.unreachable) continue; // réplica ilocalizable
            states.push(replica.runtime.state);
            if (replica.runtime.state === 'running') {
              running += 1;
              if (!startedAt) startedAt = replica.runtime.startedAt;
            } else if (exitCode === null) {
              exitCode = replica.runtime.exitCode;
            }
          }
        }
        const lastDeploy = lastDeploys.get(service.id) ?? null;
        sites.push({
          id: service.id,
          name: service.name,
          type: service.type,
          image: service.type === 'image' ? cfg.image : undefined,
          // Web estática (subida a Skyway o publicada desde un repositorio).
          static: esWebSubida(service) ? 'upload' : esWebDeRepositorio(service) ? 'git' : undefined,
          repoUrl: service.type === 'git' ? cfg.repoUrl : undefined,
          projectId: project.id,
          projectName: project.name,
          client: project.client,
          domains: cfg.domains ?? [],
          hostPort: cfg.hostPort ?? null,
          extraPorts: cfg.extraPorts ?? [],
          state: aggregateReplicaState(states),
          startedAt,
          // Para decir «Detenido» (lo paró una persona) o «Interrumpido» (se cayó).
          stoppedAt: service.stopped_at ?? null,
          exitCode,
          replicas: { running, total },
          alerts: alertCounts[service.id] ?? 0,
          lastDeploy: lastDeploy
            ? { status: lastDeploy.status, created_at: lastDeploy.created_at, finished_at: lastDeploy.finished_at }
            : null,
        });
      }
    }

    // Con dominio primero (son los "sitios"), después el resto, por nombre.
    sites.sort((a, b) => {
      const ad = a.domains.length > 0 ? 0 : 1;
      const bd = b.domains.length > 0 ? 0 : 1;
      return ad - bd || a.name.localeCompare(b.name);
    });

    return { sites, tls, serverIp: getSetting('serverIp') };
  });
}
