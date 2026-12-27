import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { destinoDeAlerta } from '../alertasdestino';
import { enNubimio } from '../enlacenubimio';
import { nombreDeAlerta } from '../alertasnombre';
import { canAccessProject, currentUser, requireAuth } from '../auth';
import {
  countUnreadAlerts,
  getAlert,
  listAlerts,
  listUserProjectIds,
  listWorkspaceProjects,
  markAlertsRead,
  resolveAlert,
} from '../db';
import { esFalloDelServidor } from '../deploy/diagnose';
import { AVISOS_DE_TOKEN, conToken, exigeSesion } from '../sinsesion';
import { AlertRow, UserRow } from '../types';

/**
 * undefined = sin restricción (admin); lista = solo esos proyectos. Replica la
 * regla de `canAccessProject`: el propietario ve TODOS los proyectos de su
 * workspace, el miembro solo los asignados. A los propietarios no se les escriben
 * filas en `user_projects`, así que consultar solo esa tabla dejaba su campana y
 * su página de alertas siempre vacías.
 */
function alertScope(user: UserRow): string[] | undefined {
  if (user.role === 'admin') return undefined;
  const ids = new Set(listUserProjectIds(user.id));
  if (user.role === 'owner' && user.workspace_id) {
    for (const project of listWorkspaceProjects(user.workspace_id)) ids.add(project.id);
  }
  return [...ids];
}

/**
 * Lo que lee quien no administra: un fallo del servidor, sin Docker ni órdenes
 * del host. La administración ve la alerta entera.
 */
function paraElCliente(a: AlertRow): AlertRow & { reintentable?: false } {
  if (a.type !== 'deploy_failed' || !esFalloDelServidor(a.message)) return a;
  const proyecto = / Proyecto «.*$/.exec(a.message)?.[0] ?? '';
  return { ...a, message: `No se ha podido publicar. Nubimio está revisando la incidencia.${proyecto}`, explanation: null, reintentable: false };
}

export async function alertRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  app.get('/api/alerts', async (req) => {
    const user = currentUser(req)!;
    const projectIds = alertScope(user);
    const query = z
      .object({
        limit: z.coerce.number().int().min(1).max(200).optional(),
        open: z.enum(['true', 'false']).optional(),
      })
      .parse(req.query);
    const visibles = listAlerts({ limit: query.limit, openOnly: query.open === 'true', projectIds });
    return {
      alerts: (user.role === 'admin' ? visibles : visibles.map(paraElCliente)).map((a) => {
        const enlace = destinoDeAlerta(a);
        return { ...a, nombre: nombreDeAlerta(a.type), enlace, enNubimio: user.role === 'admin' ? enNubimio(a.type, enlace, a.dedupe_key) : null };
      }),
      unread: countUnreadAlerts(projectIds),
    };
  });

  app.post('/api/alerts/read-all', async (req) => {
    markAlertsRead(alertScope(currentUser(req)!), conToken(req) ? [...AVISOS_DE_TOKEN] : []);
    return { ok: true };
  });

  app.post('/api/alerts/:id/resolve', async (req, reply) => {
    const { id } = req.params as { id: string };
    const alert = getAlert(id);
    if (!alert) return reply.code(404).send({ error: 'Alerta no encontrada o ya resuelta' });
    const user = currentUser(req)!;
    if (user.role !== 'admin' && (!alert.project_id || !canAccessProject(user, alert.project_id))) {
      return reply.code(403).send({ error: 'No tienes acceso a esta alerta' });
    }
    // Lo que ha hecho un token no lo da por visto otro token.
    if (conToken(req) && AVISOS_DE_TOKEN.has(alert.type)) return exigeSesion(reply, 'Cerrar este aviso');
    if (!resolveAlert(id)) return reply.code(404).send({ error: 'Alerta no encontrada o ya resuelta' });
    return { ok: true };
  });
}
