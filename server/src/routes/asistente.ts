/**
 * Conversaciones del asistente con IA (`asistente.ts`), con tres accesos:
 *
 * - `/gw/asistente/*`: la web del cliente, con la clave `skai_` de su proyecto.
 *   El proyecto y la cuenta salen de la clave, nunca del cuerpo. Sin texto, IP ni
 *   datos del visitante: un cuerpo con otros campos se rechaza.
 * - `/api/projects/:id/asistente`: el panel. Leer, quien ve el proyecto; activar,
 *   desactivar y cambiar el máximo, la administración con su sesión o, en los
 *   proyectos de la empresa y dentro de su tope de IA, con un token.
 * - `/api/portal/accounts/:ws/asistentes`: el Área de clientes. El propietario ve
 *   el recuento de sus webs y elige su máximo.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import { allowRate } from '../aigateway';
import {
  AsistenteError, activarAsistente, asistenteEncendido, asistentesDeCuenta, cambiarTope, desactivarAsistente, encenderAsistente, registrarMensaje,
  registrarRespuesta, vistaAsistente, vistaDeProyecto,
} from '../asistente';
import { audit } from '../audit';
import { assertProjectAccess, currentUser, requireAdmin, requireAuth, requireSession } from '../auth';
import { getProject, getProjectAiKey } from '../db';
import { portalAudit, portalAuth, portalError, requirePortalOwner } from '../portalauth';
import type { WorkspaceApiKeyRow } from '../types';
import { exigirTopeSinSesion, ProjectAiError } from '../projectai';
import { sesionOProyectoPropio } from './projectai';
import { avisarSinSesion, conToken, diferencias } from '../sinsesion';
import { resolveProxyKey } from './aigateway';

/** Avisos por minuto y proyecto: dos por mensaje, muy por encima de lo que pasa una web pequeña. */
const AVISOS_RPM = 600;

const mesSchema = z.object({ mes: z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'Mes no válido.').optional() });
const topeSchema = z.object({ conversaciones: z.number().int().positive().max(1_000_000) }).strict();
const mensajeSchema = z.object({ conversacion: z.string().uuid().nullish(), prueba: z.boolean().optional() }).strict();
const respuestaSchema = z.object({ conversacion: z.string().uuid(), mensaje: z.string().uuid(), resultado: z.enum(['ok', 'error', 'abuso']) }).strict();

function enviarError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof AsistenteError || err instanceof ProjectAiError) return reply.code(err.status).send({ error: err.message, code: err.code });
  throw err;
}

/** Con un token, el asistente solo funciona sobre una IA que quepa en el tope de la empresa. */
function dentroDelTope(req: FastifyRequest, projectId: string): void {
  const clave = getProjectAiKey(projectId);
  if (conToken(req) && clave) exigirTopeSinSesion(projectId, clave.budget_cents_month);
}

export async function asistenteRoutes(app: FastifyInstance): Promise<void> {
  // ---- La web del cliente ----
  app.register(async (web) => {
    web.addHook('onRequest', async (req, reply) => {
      const ctx = resolveProxyKey(req, reply);
      if (!ctx) return reply;
      // Cupo propio: contar una conversación no gasta el ritmo de la clave con el proveedor.
      if (!allowRate(`asistente:${ctx.key.project_id ?? ctx.key.id}`, AVISOS_RPM)) {
        return reply.code(429).send({ error: 'Demasiados avisos por minuto.', code: 'rate_limited' });
      }
      if (!ctx.key.project_id) return reply.code(403).send({ error: 'La clave no es la de la IA de un proyecto.', code: 'not_project_key' });
      (req as { claveAsistente?: WorkspaceApiKeyRow }).claveAsistente = ctx.key;
    });
    const deQuien = (req: unknown) => {
      const k = (req as { claveAsistente: WorkspaceApiKeyRow }).claveAsistente;
      return { projectId: k.project_id!, workspaceId: k.workspace_id };
    };

    web.post('/gw/asistente/mensajes', { bodyLimit: 1024 }, async (req) => {
      return registrarMensaje({ ...deQuien(req), ...mensajeSchema.parse(req.body ?? {}) });
    });

    web.post('/gw/asistente/respuestas', { bodyLimit: 1024 }, async (req) => {
      return { registrada: registrarRespuesta({ ...deQuien(req), ...respuestaSchema.parse(req.body ?? {}) }) };
    });
  });

  // ---- Panel ----
  app.register(async (panel) => {
    panel.addHook('preHandler', requireAuth);

    panel.get('/api/asistente/ajustes', { preHandler: requireAdmin }, async () => ({ activo: asistenteEncendido() }));

    panel.put('/api/asistente/ajustes', { preHandler: [requireSession, requireAdmin] }, async (req) => {
      const { activo } = z.object({ activo: z.boolean() }).strict().parse(req.body ?? {});
      if (activo !== asistenteEncendido()) {
        encenderAsistente(activo);
        audit(req, activo ? 'assistant_service_on' : 'assistant_service_off');
      }
      return { activo };
    });

    panel.get('/api/projects/:id/asistente', async (req, reply) => {
      const { id } = req.params as { id: string };
      const project = getProject(id);
      if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
      if (!assertProjectAccess(req, reply, id)) return reply;
      return { encendido: asistenteEncendido(), asistente: vistaDeProyecto(project, mesSchema.parse(req.query ?? {}).mes) };
    });

    panel.post('/api/projects/:id/asistente', { preHandler: [sesionOProyectoPropio, requireAdmin] }, async (req, reply) => {
      const project = getProject((req.params as { id: string }).id);
      if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
      try {
        dentroDelTope(req, project.id);
        activarAsistente(project, currentUser(req)!.id);
      } catch (err) {
        return enviarError(reply, err);
      }
      audit(req, 'assistant_enabled', { type: 'project', id: project.id, detail: project.name });
      avisarSinSesion(req, `Asistente con IA: ${project.name}`, 'desactivado → activado');
      return { encendido: asistenteEncendido(), asistente: vistaDeProyecto(project) };
    });

    panel.put('/api/projects/:id/asistente/tope', { preHandler: [sesionOProyectoPropio, requireAdmin] }, async (req, reply) => {
      const project = getProject((req.params as { id: string }).id);
      if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
      const { conversaciones } = topeSchema.parse(req.body ?? {});
      try {
        dentroDelTope(req, project.id);
        const antes = cambiarTope(project.id, project.workspace_id ?? '', conversaciones, 'administracion', currentUser(req)!.id);
        if (antes !== conversaciones) audit(req, 'assistant_limit_changed', { type: 'project', id: project.id, detail: `${project.name}: ${antes} → ${conversaciones}` });
        avisarSinSesion(req, `Asistente con IA: ${project.name}`, diferencias({ 'conversaciones al mes': antes }, { 'conversaciones al mes': conversaciones }));
      } catch (err) {
        return enviarError(reply, err);
      }
      return { encendido: asistenteEncendido(), asistente: vistaDeProyecto(project) };
    });

    panel.delete('/api/projects/:id/asistente', { preHandler: [sesionOProyectoPropio, requireAdmin] }, async (req, reply) => {
      const project = getProject((req.params as { id: string }).id);
      if (!project) return reply.code(404).send({ error: 'Proyecto no encontrado' });
      if (desactivarAsistente(project.id, project.workspace_id ?? '')) {
        audit(req, 'assistant_disabled', { type: 'project', id: project.id, detail: project.name });
        avisarSinSesion(req, `Asistente con IA: ${project.name}`, 'activado → desactivado');
      }
      return { encendido: asistenteEncendido(), asistente: vistaDeProyecto(project) };
    });
  });

  // ---- Área de clientes ----
  app.register(async (portal) => {
    portal.addHook('onRequest', portalAuth);
    portal.addHook('preHandler', requirePortalOwner);
    portal.setErrorHandler((err, req, reply) => {
      if (err instanceof AsistenteError) return portalError(reply, err.status, err.code, err.message);
      if (err instanceof ZodError) return portalError(reply, 400, 'validation', 'Revisa los datos del formulario.');
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      if (status < 500) return portalError(reply, status, 'validation', 'La petición no es válida.');
      req.log.error(err);
      return portalError(reply, 500, 'internal', 'Se ha producido un error interno. Vuelve a intentarlo más tarde.');
    });

    portal.get('/api/portal/accounts/:ws/asistentes', async (req) => {
      const { mes } = mesSchema.parse(req.query ?? {});
      return { asistentes: asistentesDeCuenta(req.portalWorkspace!.id).map((a) => vistaAsistente(a, mes)) };
    });

    portal.put('/api/portal/accounts/:ws/asistentes/:id/tope', async (req) => {
      const ws = req.portalWorkspace!;
      const { id } = req.params as { id: string };
      const { conversaciones } = topeSchema.parse(req.body ?? {});
      // La cuenta es la comprobada, no la del cuerpo: el asistente de otra responde 404.
      const antes = cambiarTope(id, ws.id, conversaciones, 'cliente', req.portalUser!.id);
      const a = asistentesDeCuenta(ws.id).find((x) => x.project_id === id)!;
      if (antes !== conversaciones) portalAudit(req, 'portal_assistant_limit', { type: 'workspace', id: ws.id, detail: `${a.nombre}: ${antes} → ${conversaciones}` });
      return { asistente: vistaAsistente(a) };
    });
  });
}
