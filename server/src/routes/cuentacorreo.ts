/**
 * Correo de una cuenta en el panel (pestaña «Correo» de la ficha): las mismas
 * operaciones que el Área de clientes, con `cuentacorreo.ts` debajo.
 *
 * Acceso: administrador o propietario de la cuenta (`requireManager` +
 * `assertWorkspaceAccess`). Lo que devuelve una contraseña exige además sesión
 * de navegador (un token `sky_` robado no puede fabricarse credenciales de
 * correo); un token crea buzones solo en la cuenta de la empresa y sin recibirla. Un propietario está sujeto al autoservicio del correo (Área de
 * clientes), igual que en la web pública; la administración, no.
 * Activar el correo y ver la actividad en Mailway son solo de administración.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertWorkspaceAccess, currentUser, requireAdmin, requireManager, requireSession } from '../auth';
import { audit } from '../audit';
import { esCuentaPropia } from '../cuentapropia';
import { pideAprobacion } from '../borradosintoken';
import { avisarSinSesion, conToken, exigeSesion, sesionOToken } from '../sinsesion';
import { getPortalSettings } from '../brandmail';
import {
  CuentaCorreoError,
  activarCorreoCuenta,
  actividadCorreoCuenta,
  cambiarEstadoBuzon,
  crearAlias,
  crearBuzon,
  eliminarAlias,
  eliminarBuzon,
  enlaceConfiguracion,
  enviarConfiguracionBuzon,
  nuevaContrasenaBuzon,
  vistaCorreoCuenta,
} from '../cuentacorreo';
import { getWorkspace, listWorkspaceUsers } from '../db';
import { WorkspaceRow } from '../types';

const localPartSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, 'Indica el nombre que va antes de la @.')
  .max(64, 'El nombre no puede superar los 64 caracteres.')
  .regex(/^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/, 'Usa solo letras minúsculas, números, puntos, guiones y guiones bajos.')
  .refine((v) => !v.includes('..'), 'El nombre no puede contener dos puntos seguidos.');
const idSchema = z.string().trim().min(1).max(80);

const mailboxSchema = z
  .object({
    domainId: idSchema,
    localPart: localPartSchema,
    displayName: z.string().trim().max(80, 'El nombre visible no puede superar los 80 caracteres.').optional(),
    quotaMb: z.number().int().min(64, 'La cuota mínima es de 64 MB.').max(1024 * 1024).optional(),
  })
  .strict();
const aliasSchema = z
  .object({
    domainId: idSchema,
    localPart: localPartSchema,
    destinations: z
      .array(z.string().trim().toLowerCase().email('Cada destino debe ser una dirección de correo válida.').max(254))
      .min(1, 'Añade al menos un destino.')
      .max(20, 'Un alias admite como máximo 20 destinos.'),
  })
  .strict();
const confirmSchema = z.object({ confirm: z.string().max(320) });
const enableSchema = z.object({ planId: z.string().trim().min(1).max(60).optional() }).strict();

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown, reply: FastifyReply): z.infer<T> | null {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  reply.code(400).send({ error: r.error.issues.map((i) => i.message).join('; '), code: 'validation' });
  return null;
}

/** Cuenta de la ruta con acceso comprobado; si no, responde y devuelve null. */
function cuenta(req: FastifyRequest, reply: FastifyReply): WorkspaceRow | null {
  const { id } = req.params as { id: string };
  const ws = getWorkspace(id);
  if (!ws) {
    reply.code(404).send({ error: 'Cuenta no encontrada', code: 'not_found' });
    return null;
  }
  if (!assertWorkspaceAccess(req, reply, id)) return null;
  return ws;
}

/** Cuenta para una escritura: además, el autoservicio del correo para quien no es administrador. */
function cuentaParaEscribir(req: FastifyRequest, reply: FastifyReply): WorkspaceRow | null {
  const ws = cuenta(req, reply);
  if (!ws) return null;
  if (currentUser(req)!.role !== 'admin' && !getPortalSettings().selfService.mail) {
    reply.code(403).send({ error: 'La gestión del correo de la cuenta está desactivada. Solicítala a la administración.', code: 'self_service_disabled' });
    return null;
  }
  return ws;
}

export async function cuentaCorreoRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireManager);

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof CuentaCorreoError) return reply.code(err.status).send({ error: err.message, code: err.code });
    const e = err as { statusCode?: number; message?: string };
    const status = typeof e.statusCode === 'number' && e.statusCode >= 400 ? e.statusCode : 500;
    if (status >= 500) {
      req.log.error(err);
      return reply.code(500).send({ error: 'Error interno', code: 'internal' });
    }
    return reply.code(status).send({ error: e.message || 'La petición no es válida.', code: 'validation' });
  });

  const mbId = (req: FastifyRequest) => (req.params as { mailboxId: string }).mailboxId;

  app.get('/api/workspaces/:id/mail', async (req, reply) => {
    const ws = cuenta(req, reply);
    if (!ws) return reply;
    const canManage = currentUser(req)!.role === 'admin' || getPortalSettings().selfService.mail;
    return vistaCorreoCuenta(ws.id, { canManage });
  });

  app.post('/api/workspaces/:id/mail/enable', { preHandler: requireAdmin }, async (req, reply) => {
    const ws = cuenta(req, reply);
    if (!ws) return reply;
    const body = parse(enableSchema, req.body, reply);
    if (!body) return reply;
    const contacto = ws.billing_email || listWorkspaceUsers(ws.id).find((u) => u.role === 'owner')?.email || undefined;
    const r = await activarCorreoCuenta(ws, { planId: body.planId, contactEmail: contacto });
    audit(req, 'workspace_mail_enabled', { type: 'workspace', id: ws.id, detail: `${r.created ? 'cliente creado' : 'cliente existente'}${body.planId ? ` · plan ${body.planId}` : ''}` });
    return { ok: true, clientId: r.clientId, created: r.created, mail: await vistaCorreoCuenta(ws.id, { canManage: true }).catch(() => null) };
  });

  app.get('/api/workspaces/:id/mail/activity', { preHandler: requireAdmin }, async (req, reply) => {
    const ws = cuenta(req, reply);
    if (!ws) return reply;
    const q = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).safeParse(req.query ?? {});
    if (!q.success) return reply.code(400).send({ error: 'El límite debe estar entre 1 y 200.', code: 'validation' });
    return { entries: await actividadCorreoCuenta(ws, q.data.limit) };
  });

  app.post('/api/workspaces/:id/mail/mailboxes', { preHandler: sesionOToken }, async (req, reply) => {
    const ws = cuentaParaEscribir(req, reply);
    if (!ws) return reply;
    if (conToken(req) && !esCuentaPropia(ws.id)) return exigeSesion(reply, 'Crear un buzón de un cliente');
    const body = parse(mailboxSchema, req.body, reply);
    if (!body) return reply;
    const r = await crearBuzon(ws, body);
    audit(req, 'workspace_mailbox_created', { type: 'workspace', id: ws.id, detail: r.mailbox.email });
    reply.code(201);
    if (!conToken(req)) return { mailbox: r.mailbox, password: r.password };
    // Con un token, ni la contraseña ni el enlace salen aquí: Mailway los envía al
    // administrador dueño del token, que es quien configura el buzón.
    avisarSinSesion(req, 'Buzón nuevo de la empresa', r.mailbox.email);
    const enviado = await enviarConfiguracionBuzon(ws, r.mailbox.id, { to: currentUser(req)!.email, includePassword: true }).then(() => true, () => false);
    return { mailbox: r.mailbox, password: null, configuracionEnviada: enviado };
  });

  app.post('/api/workspaces/:id/mail/mailboxes/:mailboxId/password', { preHandler: requireSession }, async (req, reply) => {
    const ws = cuentaParaEscribir(req, reply);
    if (!ws) return reply;
    const r = await nuevaContrasenaBuzon(ws, mbId(req));
    audit(req, 'workspace_mailbox_password', { type: 'workspace', id: ws.id, detail: r.email });
    return { password: r.password };
  });

  for (const [accion, status] of [
    ['suspend', 'suspended'],
    ['activate', 'active'],
  ] as const) {
    app.post(`/api/workspaces/:id/mail/mailboxes/:mailboxId/${accion}`, async (req, reply) => {
      const ws = cuentaParaEscribir(req, reply);
      if (!ws) return reply;
      const mailbox = await cambiarEstadoBuzon(ws, mbId(req), status);
      audit(req, status === 'suspended' ? 'workspace_mailbox_suspended' : 'workspace_mailbox_activated', { type: 'workspace', id: ws.id, detail: mailbox.email });
      return { mailbox };
    });
  }

  // El enlace configura el buzón: abre su correo.
  app.post('/api/workspaces/:id/mail/mailboxes/:mailboxId/setup-link', { preHandler: requireSession }, async (req, reply) => {
    const ws = cuentaParaEscribir(req, reply);
    if (!ws) return reply;
    const r = await enlaceConfiguracion(ws, mbId(req));
    audit(req, 'workspace_mailbox_setup_link', { type: 'workspace', id: ws.id, detail: r.email });
    return { url: r.url, expiresAt: r.expiresAt };
  });

  app.delete('/api/workspaces/:id/mail/mailboxes/:mailboxId', async (req, reply) => {
    const ws = cuentaParaEscribir(req, reply);
    if (!ws) return reply;
    if (pideAprobacion(req, reply, 'borrar_buzon')) return reply;
    const body = parse(confirmSchema, req.body, reply);
    if (!body) return reply;
    const r = await eliminarBuzon(ws, mbId(req), body.confirm);
    audit(req, 'workspace_mailbox_deleted', { type: 'workspace', id: ws.id, detail: r.email });
    return { ok: true };
  });

  app.post('/api/workspaces/:id/mail/aliases', async (req, reply) => {
    const ws = cuentaParaEscribir(req, reply);
    if (!ws) return reply;
    const body = parse(aliasSchema, req.body, reply);
    if (!body) return reply;
    const alias = await crearAlias(ws, body);
    audit(req, 'workspace_alias_created', { type: 'workspace', id: ws.id, detail: alias.address });
    reply.code(201);
    return { alias };
  });

  app.delete('/api/workspaces/:id/mail/aliases/:aliasId', async (req, reply) => {
    const ws = cuentaParaEscribir(req, reply);
    if (!ws) return reply;
    const r = await eliminarAlias(ws, (req.params as { aliasId: string }).aliasId);
    audit(req, 'workspace_alias_deleted', { type: 'workspace', id: ws.id, detail: r.address });
    return { ok: true };
  });
}
