/**
 * Gestión del cliente desde el Área de clientes (`/api/portal/accounts/:ws/*`):
 * claves de IA, buzones y alias, y su equipo (usuarios del panel).
 *
 * Mismas reglas que `routes/portal.ts`: clave `skp_`, propietario comprobado en
 * cada petición (`requirePortalOwner`), errores `{ error, code }` y auditoría con
 * `portalAudit`. Además:
 * - Cada área se puede desactivar en «Área de clientes»
 *   (`selfService`): la escritura responde `403 self_service_disabled`.
 * - Un id de otra cuenta responde 404 como si no existiera, y no cambia nada.
 * - Secretos (clave de IA, contraseña de buzón) solo en la respuesta que los
 *   crea; nunca en la auditoría, los avisos ni los registros. Los enlaces de
 *   contraseña viajan solo por correo a la persona.
 */
import { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import { PortalSelfService, brandName, getPortalSettings, saludoCorreo, sendBrandMail } from '../brandmail';
import {
  CuentaCorreoError,
  cambiarEstadoBuzon,
  crearAlias,
  crearBuzon,
  eliminarAlias,
  eliminarBuzon,
  enlaceConfiguracion,
  nuevaContrasenaBuzon,
} from '../cuentacorreo';
import { currentCycleStartMs } from '../aigateway';
import {
  countWorkspaceMembers,
  createUser,
  deleteUser,
  getUser,
  getUserByEmail,
  getWorkspace,
  getWorkspaceApiKey,
  listUserProjectIds,
  listWorkspaceProjects,
  listWorkspaceUsers,
  projectsBelongToWorkspace,
  setUserProjects,
  transaction,
  updateWorkspaceApiKey,
} from '../db';
import { PasswordLinkError, sendPasswordLink } from '../passwordlinks';
import { ensureFreshPrices } from '../aiprices';
import { aiKeyBlock, createPortalAiKey, portalAiDetail, portalAiKeyView, tieneClaveConNombre } from '../portalai';
import { disableProjectAi } from '../projectai';
import { portalAudit, portalAuth, portalError, requirePortalOwner } from '../portalauth';
import { workspaceQuotaSummary } from '../quota';
import { dentroDelLimite, limiteAltasEquipoDia, limiteAltasEquipoHora, rateLimit } from '../ratelimit';
import { skywayPublicUrl } from '../sso';
import { UserRow, WorkspaceRow } from '../types';
import { hashPasswordAsync, randomToken } from '../util';

// ---------- utilidades ----------

export function validationErrors(err: ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of err.issues) {
    const campo = issue.path.join('.') || '_';
    if (!out[campo]) out[campo] = issue.message;
  }
  return out;
}

export function parseBody<T extends z.ZodTypeAny>(schema: T, body: unknown, reply: FastifyReply): z.infer<T> | null {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  portalError(reply, 400, 'validation', 'Revisa los datos del formulario.', { errors: validationErrors(r.error) });
  return null;
}

const AREA: Record<keyof PortalSelfService, string> = {
  ai: 'las claves de IA',
  mail: 'el correo',
  team: 'las personas con acceso',
  hosting: 'el alojamiento',
  files: 'los archivos de tu web',
  domains: 'tus dominios',
  transfers: 'los traslados de dominios',
  transfersCom: 'los traslados de dominios .com',
};

/** El cliente puede gestionar esa área; si no, responde `403 self_service_disabled` y devuelve false. */
export function autoservicio(reply: FastifyReply, area: keyof PortalSelfService): boolean {
  if (getPortalSettings().selfService[area]) return true;
  portalError(reply, 403, 'self_service_disabled', `La gestión de ${AREA[area]} no está disponible desde el Área de clientes. Escríbenos desde «Ayuda».`);
  return false;
}

function sendCorreoError(reply: FastifyReply, err: CuentaCorreoError): FastifyReply {
  return portalError(reply, err.status, err.code, err.message);
}

export const owners = (ws: WorkspaceRow) => listWorkspaceUsers(ws.id).filter((u) => u.role === 'owner');

// ---------- esquemas ----------

const keyNameSchema = z.object({ name: z.string().trim().min(1, 'Indica un nombre para la clave.').max(60, 'El nombre no puede superar los 60 caracteres.') });

const localPartSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, 'Indica la parte anterior a la @.')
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

const projectIdsSchema = z.array(z.string().max(60)).max(1000);
const teamCreateSchema = z
  .object({ email: z.string().trim().toLowerCase().email('El correo electrónico no es válido.').max(200), projectIds: projectIdsSchema.default([]) })
  .strict();
const teamPatchSchema = z.object({ projectIds: projectIdsSchema }).strict();

// ---------- equipo ----------

function teamMember(u: UserRow, me: UserRow, nombres: Map<string, string>) {
  const ids = u.role === 'member' ? listUserProjectIds(u.id) : [];
  return {
    id: u.id,
    email: u.email,
    role: u.role === 'owner' ? ('owner' as const) : ('member' as const),
    createdAt: u.created_at,
    isYou: u.id === me.id,
    // Un propietario accede a todos los proyectos de la cuenta: no tiene asignaciones.
    projects: ids.filter((id) => nombres.has(id)).map((id) => ({ id, name: nombres.get(id)! })),
  };
}

/**
 * Miembro de ESTA cuenta que el propietario puede gestionar. 404 si no es de
 * la cuenta (o es un administrador); 403 si es él mismo u otro propietario.
 */
function miembroGestionable(req: FastifyRequest, reply: FastifyReply): UserRow | null {
  const { userId } = req.params as { userId: string };
  const ws = req.portalWorkspace!;
  const target = userId && userId.length <= 80 ? getUser(userId) : undefined;
  if (!target || target.workspace_id !== ws.id || target.role === 'admin') {
    portalError(reply, 404, 'member_not_found', 'La persona no existe en esta cuenta.');
    return null;
  }
  if (target.id === req.portalUser!.id || target.role !== 'member') {
    portalError(reply, 403, 'forbidden', 'No es posible modificar ni retirar a un propietario de la cuenta.');
    return null;
  }
  return target;
}

/**
 * Enlaces de contraseña por persona: acota un bucle que inunde su buzón. Se
 * cuenta DESPUÉS de comprobar que la persona es de la cuenta, y con la cuenta
 * en la clave: si no, el propietario de otra cuenta agotaba el cupo de
 * cualquiera con solo conocer su id.
 */
const limiteEnlacesPersona = rateLimit({
  max: 5,
  windowMs: 60 * 60_000,
  key: (req) => `pwl-portal:${req.portalWorkspace?.id ?? ''}:${(req.params as { userId?: string }).userId ?? ''}`,
  code: 'rate_limited',
});

// ---------- rutas ----------

export async function portalGestionRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', portalAuth);

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof CuentaCorreoError) return sendCorreoError(reply, err);
    if (err instanceof PasswordLinkError) return portalError(reply, err.status, err.code, err.message);
    if (err instanceof ZodError) {
      return portalError(reply, 400, 'validation', 'Revisa los datos del formulario.', { errors: validationErrors(err) });
    }
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
    if (status < 500) return portalError(reply, status, status === 413 ? 'payload_too_large' : 'validation', 'La petición no es válida.');
    req.log.error(err);
    return portalError(reply, 500, 'internal', 'Se ha producido un error interno. Vuelve a intentarlo más tarde.');
  });

  await app.register(async (cuenta) => {
    cuenta.addHook('preHandler', requirePortalOwner);

    // ---- IA ----
    cuenta.get('/api/portal/accounts/:ws/ai', async (req) => portalAiDetail(req.portalWorkspace!, getPortalSettings().selfService.ai));

    cuenta.post('/api/portal/accounts/:ws/ai/keys', async (req, reply) => {
      if (!autoservicio(reply, 'ai')) return reply;
      const body = parseBody(keyNameSchema, req.body, reply);
      if (!body) return reply;
      const user = req.portalUser!;
      // Quien recibe una clave paga la tarifa vigente: se refresca antes de emitirla.
      // Es la única espera; la cuenta se vuelve a leer después.
      await ensureFreshPrices();
      const ws = getWorkspace(req.portalWorkspace!.id) ?? req.portalWorkspace!;
      // Comprobación y alta sin `await` de por medio: dos peticiones simultáneas
      // no pueden pasar las dos del tope de claves.
      const block = aiKeyBlock(ws, true);
      if (block === 'disabled') return portalError(reply, 409, 'contract_ended', 'El contrato de la cuenta ha terminado. No se pueden crear claves.');
      if (block === 'not_enabled') {
        return portalError(reply, 403, 'ai_not_enabled', 'La IA no está activada para esta cuenta. Solicita su activación desde «Ayuda».');
      }
      if (block === 'suspended') {
        return portalError(reply, 409, 'ai_suspended', 'La IA de la cuenta está suspendida por un pago pendiente. No se pueden crear claves hasta regularizarlo.');
      }
      // Antes que el tope: si la primera petición ha creado la última clave posible, la repetida debe decir que ya existe.
      if (tieneClaveConNombre(ws.id, body.name)) {
        return portalError(reply, 409, 'ai_key_name', 'La cuenta ya tiene una clave activa con ese nombre. Usa otro nombre o revoca la anterior.');
      }
      if (block === 'limit') {
        return portalError(reply, 409, 'ai_key_limit', 'La cuenta ya tiene el máximo de claves activas. Revoca alguna antes de crear otra.');
      }
      const { secret, row } = createPortalAiKey(ws, body.name, user.id);
      portalAudit(req, 'portal_ai_key_created', { type: 'workspace', id: ws.id, detail: `${row.name} (${row.prefix}…)` });
      // Aviso a los propietarios: si no la ha creado ninguno de ellos, lo sabrán. Sin el secreto.
      const areaClientes = getPortalSettings().publicUrl;
      for (const o of owners(ws)) {
        void sendBrandMail({
          to: o.email,
          kind: 'ai_key',
          workspaceId: ws.id,
          label: 'Seguridad',
          preheader: 'Aviso de seguridad: se ha creado una clave de IA en tu cuenta.',
          subject: `Se ha creado una clave de IA · ${brandName()}`,
          heading: 'Se ha creado una clave de IA',
          paragraphs: [
            saludoCorreo(ws.name),
            'Se ha creado una clave de IA en tu cuenta desde el Área de clientes. Te avisamos por seguridad: el correo no incluye la clave.',
            'Si no la has creado tú ni nadie de tu equipo, **revócala desde el Área de clientes** y responde a este correo.',
          ],
          details: [
            { label: 'Cuenta', value: ws.name },
            { label: 'Nombre de la clave', value: row.name },
            { label: 'Clave', value: `${row.prefix}…` },
            { label: 'Creada por', value: user.email },
          ],
          action: areaClientes ? { label: 'Revisar las claves en el Área de clientes', url: `${areaClientes}/clientes` } : undefined,
        });
      }
      reply.code(201);
      return { key: secret, apiKey: portalAiKeyView(row, currentCycleStartMs(ws.billing_day)) };
    });

    // Revocar no depende del autoservicio: ante una clave filtrada, el cliente siempre puede cortarla.
    cuenta.delete('/api/portal/accounts/:ws/ai/keys/:keyId', async (req, reply) => {
      const { keyId } = req.params as { keyId: string };
      const ws = req.portalWorkspace!;
      const key = keyId && keyId.length <= 80 ? getWorkspaceApiKey(keyId) : undefined;
      if (!key || key.workspace_id !== ws.id) return portalError(reply, 404, 'ai_key_not_found', 'La clave no existe.');
      if (key.status !== 'revoked') {
        // La de «IA del proyecto» se revoca por su camino (borra el secreto guardado).
        if (key.project_id) disableProjectAi(key.project_id);
        else updateWorkspaceApiKey(key.id, { status: 'revoked', revoked_at: Date.now() });
        portalAudit(req, 'portal_ai_key_revoked', { type: 'workspace', id: ws.id, detail: `${key.name} (${key.prefix}…)` });
      }
      return { ok: true };
    });

    // ---- Correo ----
    cuenta.post('/api/portal/accounts/:ws/mail/mailboxes', async (req, reply) => {
      if (!autoservicio(reply, 'mail')) return reply;
      const body = parseBody(mailboxSchema, req.body, reply);
      if (!body) return reply;
      const ws = req.portalWorkspace!;
      const r = await crearBuzon(ws, body);
      portalAudit(req, 'portal_mailbox_created', { type: 'workspace', id: ws.id, detail: r.mailbox.email });
      reply.code(201);
      return { mailbox: r.mailbox, password: r.password };
    });

    cuenta.post('/api/portal/accounts/:ws/mail/mailboxes/:id/password', async (req, reply) => {
      if (!autoservicio(reply, 'mail')) return reply;
      const ws = req.portalWorkspace!;
      const r = await nuevaContrasenaBuzon(ws, (req.params as { id: string }).id);
      portalAudit(req, 'portal_mailbox_password', { type: 'workspace', id: ws.id, detail: r.email });
      return { password: r.password };
    });

    for (const [accion, status] of [
      ['suspend', 'suspended'],
      ['activate', 'active'],
    ] as const) {
      cuenta.post(`/api/portal/accounts/:ws/mail/mailboxes/:id/${accion}`, async (req, reply) => {
        if (!autoservicio(reply, 'mail')) return reply;
        const ws = req.portalWorkspace!;
        const mailbox = await cambiarEstadoBuzon(ws, (req.params as { id: string }).id, status);
        portalAudit(req, status === 'suspended' ? 'portal_mailbox_suspended' : 'portal_mailbox_activated', {
          type: 'workspace',
          id: ws.id,
          detail: mailbox.email,
        });
        return { mailbox };
      });
    }

    cuenta.post('/api/portal/accounts/:ws/mail/mailboxes/:id/setup-link', async (req, reply) => {
      if (!autoservicio(reply, 'mail')) return reply;
      const ws = req.portalWorkspace!;
      const r = await enlaceConfiguracion(ws, (req.params as { id: string }).id);
      // La URL es una credencial: no va a la auditoría.
      portalAudit(req, 'portal_mailbox_setup_link', { type: 'workspace', id: ws.id, detail: r.email });
      return { url: r.url, expiresAt: r.expiresAt };
    });

    cuenta.delete('/api/portal/accounts/:ws/mail/mailboxes/:id', async (req, reply) => {
      if (!autoservicio(reply, 'mail')) return reply;
      const body = parseBody(confirmSchema, req.body, reply);
      if (!body) return reply;
      const ws = req.portalWorkspace!;
      const r = await eliminarBuzon(ws, (req.params as { id: string }).id, body.confirm);
      portalAudit(req, 'portal_mailbox_deleted', { type: 'workspace', id: ws.id, detail: r.email });
      return { ok: true };
    });

    cuenta.post('/api/portal/accounts/:ws/mail/aliases', async (req, reply) => {
      if (!autoservicio(reply, 'mail')) return reply;
      const body = parseBody(aliasSchema, req.body, reply);
      if (!body) return reply;
      const ws = req.portalWorkspace!;
      const alias = await crearAlias(ws, body);
      portalAudit(req, 'portal_alias_created', { type: 'workspace', id: ws.id, detail: alias.address });
      reply.code(201);
      return { alias };
    });

    cuenta.delete('/api/portal/accounts/:ws/mail/aliases/:id', async (req, reply) => {
      if (!autoservicio(reply, 'mail')) return reply;
      const ws = req.portalWorkspace!;
      const r = await eliminarAlias(ws, (req.params as { id: string }).id);
      portalAudit(req, 'portal_alias_deleted', { type: 'workspace', id: ws.id, detail: r.address });
      return { ok: true };
    });

    // ---- Equipo ----
    cuenta.get('/api/portal/accounts/:ws/team', async (req) => {
      const ws = req.portalWorkspace!;
      const me = req.portalUser!;
      const projects = listWorkspaceProjects(ws.id).map((p) => ({ id: p.id, name: p.name }));
      const nombres = new Map(projects.map((p) => [p.id, p.name]));
      return {
        selfService: getPortalSettings().selfService.team,
        maxMembers: workspaceQuotaSummary(ws).quota.maxMembers,
        members: listWorkspaceUsers(ws.id)
          .filter((u) => u.role !== 'admin')
          .map((u) => teamMember(u, me, nombres)),
        projects,
      };
    });

    cuenta.post('/api/portal/accounts/:ws/team', async (req, reply) => {
      if (!autoservicio(reply, 'team')) return reply;
      const body = parseBody(teamCreateSchema, req.body, reply);
      if (!body) return reply;
      // Cada alta manda una invitación a un correo que elige el cliente: tope por cuenta.
      if (!(await dentroDelLimite(req, reply, limiteAltasEquipoHora, limiteAltasEquipoDia))) return reply;
      const ws = req.portalWorkspace!;
      const me = req.portalUser!;
      const projectIds = [...new Set(body.projectIds)];
      if (projectIds.length > 0 && !projectsBelongToWorkspace(projectIds, ws.id).ok) {
        return portalError(reply, 400, 'validation', 'Revisa los datos del formulario.', { errors: { projectIds: 'Solo es posible asignar proyectos de esta cuenta.' } });
      }
      // Sin la dirección del panel no hay enlace con el que crear la contraseña:
      // se comprueba antes de crear a nadie.
      if (!skywayPublicUrl()) {
        return portalError(reply, 409, 'panel_url_missing', 'No es posible dar acceso ahora: falta la dirección del panel. Escríbenos desde «Ayuda».');
      }
      if (getUserByEmail(body.email)) return portalError(reply, 409, 'email_in_use', 'Ya existe un usuario con ese correo.');
      if (countWorkspaceMembers(ws.id) >= workspaceQuotaSummary(ws).quota.maxMembers) {
        return portalError(reply, 409, 'member_limit', 'La cuenta ha alcanzado su límite de usuarios. Solicita una ampliación.');
      }
      // Contraseña aleatoria que nadie conoce: la persona crea la suya con el enlace.
      const hash = await hashPasswordAsync(randomToken(32));
      // Tras el `await` se repiten las comprobaciones dentro de la transacción:
      // otra petición pudo crear el mismo correo o llenar el cupo mientras tanto.
      const creado = transaction(() => {
        if (getUserByEmail(body.email)) return 'email_in_use' as const;
        if (countWorkspaceMembers(ws.id) >= workspaceQuotaSummary(ws).quota.maxMembers) return 'member_limit' as const;
        const u = createUser(body.email, hash, 'member', ws.id);
        setUserProjects(u.id, projectIds);
        return u;
      });
      if (creado === 'email_in_use') return portalError(reply, 409, 'email_in_use', 'Ya existe un usuario con ese correo.');
      if (creado === 'member_limit') {
        return portalError(reply, 409, 'member_limit', 'La cuenta ha alcanzado su límite de usuarios. Solicita una ampliación.');
      }
      portalAudit(req, 'portal_member_created', { type: 'user', id: creado.id, detail: `${creado.email} en ${ws.name}` });
      let inviteSent = false;
      try {
        inviteSent = (await sendPasswordLink(creado, 'invite', me.id)).sent;
      } catch {
        inviteSent = false;
      }
      const nombres = new Map(listWorkspaceProjects(ws.id).map((p) => [p.id, p.name]));
      reply.code(201);
      return { member: teamMember(creado, me, nombres), inviteSent };
    });

    cuenta.patch('/api/portal/accounts/:ws/team/:userId', async (req, reply) => {
      if (!autoservicio(reply, 'team')) return reply;
      const target = miembroGestionable(req, reply);
      if (!target) return reply;
      const body = parseBody(teamPatchSchema, req.body, reply);
      if (!body) return reply;
      const ws = req.portalWorkspace!;
      const projectIds = [...new Set(body.projectIds)];
      if (projectIds.length > 0 && !projectsBelongToWorkspace(projectIds, ws.id).ok) {
        return portalError(reply, 400, 'validation', 'Revisa los datos del formulario.', { errors: { projectIds: 'Solo es posible asignar proyectos de esta cuenta.' } });
      }
      setUserProjects(target.id, projectIds);
      portalAudit(req, 'portal_member_updated', { type: 'user', id: target.id, detail: `${target.email}: ${projectIds.length} proyectos` });
      const nombres = new Map(listWorkspaceProjects(ws.id).map((p) => [p.id, p.name]));
      return { member: teamMember(getUser(target.id)!, req.portalUser!, nombres) };
    });

    cuenta.delete('/api/portal/accounts/:ws/team/:userId', async (req, reply) => {
      if (!autoservicio(reply, 'team')) return reply;
      const target = miembroGestionable(req, reply);
      if (!target) return reply;
      // En cascada: sus tokens, llaves de acceso, asignaciones y enlaces de contraseña.
      deleteUser(target.id);
      portalAudit(req, 'portal_member_deleted', { type: 'user', id: target.id, detail: `${target.email} de ${req.portalWorkspace!.name}` });
      return { ok: true };
    });

    cuenta.post('/api/portal/accounts/:ws/team/:userId/password-link', async (req, reply) => {
      const me = req.portalUser!;
      const { userId } = req.params as { userId: string };
      let target: UserRow | null;
      if (userId === me.id) {
        // Para uno mismo siempre (también con el autoservicio del equipo desactivado).
        target = me;
      } else {
        if (!autoservicio(reply, 'team')) return reply;
        target = miembroGestionable(req, reply);
        if (!target) return reply;
      }
      if (!(await dentroDelLimite(req, reply, limiteEnlacesPersona))) return reply;
      const r = await sendPasswordLink(target, 'reset', me.id);
      portalAudit(req, 'portal_password_link_sent', { type: 'user', id: target.id, detail: `${target.email}${r.sent ? '' : ' (no enviado)'}` });
      return { ok: true, sent: r.sent };
    });
  });
}
