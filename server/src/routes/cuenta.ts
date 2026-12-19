/**
 * Cuenta Nubimio en el panel: con la sesión de Skyway se abre también el
 * correo (Mailway), sin otra contraseña. La lógica está en `cuentanubimio.ts`.
 *
 * Acceso: **solo la sesión del navegador**. El salto abre una sesión en otro
 * panel, así que ni un token `sky_` ni una clave `skp_` pueden pedirlo: un
 * token robado no debe poder fabricarse una sesión de administración del
 * correo. Un administrador entra en la administración de Mailway (sesión
 * delegada allí); el propietario de una cuenta, en el correo de su cuenta, si
 * el acceso directo del Área de clientes está activo. Un miembro, no.
 */
import { FastifyInstance } from 'fastify';
import { audit } from '../audit';
import { currentUser, requireSession } from '../auth';
import { getPortalSettings } from '../brandmail';
import { CuentaError, saltoDeAdministracion, saltoDeCliente } from '../cuentanubimio';
import { getWorkspace } from '../db';
import { mailwayConfigured } from '../mailway';
import { rateLimit } from '../ratelimit';
import { UserRow, WorkspaceRow } from '../types';
import { mailClientFor } from './portal';

/** La cuenta de la que es titular (solo un propietario la tiene). */
function cuentaDelTitular(user: UserRow): WorkspaceRow | null {
  if (user.role !== 'owner' || !user.workspace_id) return null;
  return getWorkspace(user.workspace_id) ?? null;
}

export async function cuentaRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (s) => {
    s.addHook('preHandler', requireSession);

    // Qué abre la cuenta a esta persona: el menú solo ofrece «Correo» si hay adónde ir.
    s.get('/api/cuenta', async (req) => {
      const user = currentUser(req)!;
      if (!mailwayConfigured()) return { correo: false };
      if (user.role === 'admin') return { correo: true };
      const ws = cuentaDelTitular(user);
      if (!ws || !getPortalSettings().ssoEnabled) return { correo: false };
      return { correo: !!(await mailClientFor(ws.id)) };
    });

    const limite = rateLimit({ max: 12, windowMs: 60_000, code: 'rate_limited' });
    s.post('/api/cuenta/mailway', { preHandler: limite }, async (req, reply) => {
      const user = currentUser(req)!;
      // La respuesta lleva un acceso de un solo uso: que no se guarde en ningún sitio.
      reply.header('Cache-Control', 'no-store');
      try {
        if (user.role === 'admin') {
          const salto = await saltoDeAdministracion(user.email);
          audit(req, 'cuenta_correo', { type: 'user', id: user.id, detail: 'Administración de Mailway' });
          return salto;
        }
        const ws = cuentaDelTitular(user);
        if (!ws) throw new CuentaError(403, 'mail_owner_only', 'El correo lo gestiona la persona titular de la cuenta.');
        if (!getPortalSettings().ssoEnabled) {
          throw new CuentaError(409, 'sso_unavailable', 'El acceso directo al correo no está disponible.');
        }
        const clientId = await mailClientFor(ws.id);
        if (!clientId) throw new CuentaError(409, 'mail_not_contracted', 'La cuenta no tiene correo contratado.');
        const salto = await saltoDeCliente(clientId, user.email, ws.name);
        audit(req, 'cuenta_correo', { type: 'user', id: user.id, detail: `Correo de «${ws.name}»` });
        return salto;
      } catch (err) {
        if (err instanceof CuentaError) {
          if (err.status >= 500) req.log.warn({ code: err.code }, 'Cuenta: no se pudo solicitar el acceso a Mailway');
          return reply.code(err.status).send({ error: err.message, code: err.code });
        }
        throw err;
      }
    });
  });
}
