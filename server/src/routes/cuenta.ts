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
 *
 * Con la misma regla se abre el panel de Nubimio (`POST /api/cuenta/panel`): un
 * acceso de un solo uso que solo pide la sesión del navegador de un
 * administrador y que la web canjea con su clave de gestión (`gestionauth.ts`).
 */
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { currentUser, requireSession } from '../auth';
import { getPortalSettings, portalPublicUrl } from '../brandmail';
import { CuentaError, saltoDeAdministracion, saltoDeCliente } from '../cuentanubimio';
import { countActiveGestionKeys, getWorkspace } from '../db';
import { crearTicketGestion } from '../gestionauth';
import { mailwayConfigured } from '../mailway';
import { prunePortalTokensSometimes } from '../portalaccess';
import { rateLimit } from '../ratelimit';
import { UserRow, WorkspaceRow } from '../types';
import { mailClientFor } from './portal';

/** La cuenta de la que es titular (solo un propietario la tiene). */
function cuentaDelTitular(user: UserRow): WorkspaceRow | null {
  if (user.role !== 'owner' || !user.workspace_id) return null;
  return getWorkspace(user.workspace_id) ?? null;
}

/**
 * Dirección del panel de Nubimio (`<web>/panel`) si ya se puede abrir: hay
 * dirección de la web y al menos una clave de gestión activa. null si falta algo.
 */
function panelDeNubimio(): string | null {
  const base = portalPublicUrl();
  return base && countActiveGestionKeys() > 0 ? `${base}/panel` : null;
}

/** `state` de la web: lo genera ella, se devuelve tal cual y lo comprueba ella. */
const panelSchema = z.object({ state: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/) });

export async function cuentaRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (s) => {
    s.addHook('preHandler', requireSession);

    // Qué abre la cuenta a esta persona: el menú solo ofrece «Correo» y «Panel
    // de Nubimio» si hay adónde ir. El panel de Nubimio, solo a la administración.
    s.get('/api/cuenta', async (req) => {
      const user = currentUser(req)!;
      const panel = user.role === 'admin' ? panelDeNubimio() : null;
      if (!mailwayConfigured()) return { correo: false, panel };
      if (user.role === 'admin') return { correo: true, panel };
      const ws = cuentaDelTitular(user);
      if (!ws || !getPortalSettings().ssoEnabled) return { correo: false, panel };
      return { correo: !!(await mailClientFor(ws.id)), panel };
    });

    // Acceso de un solo uso al panel de Nubimio. Lo pide la página
    // `/cuenta/panel` con la sesión del navegador (el plugin exige
    // `requireSession`): ni un token `sky_` ni la propia clave de gestión pueden
    // fabricarse una sesión de ese panel.
    const limitePanel = rateLimit({ max: 12, windowMs: 60_000, code: 'rate_limited' });
    s.post('/api/cuenta/panel', { preHandler: limitePanel }, async (req, reply) => {
      const user = currentUser(req)!;
      // La respuesta lleva un acceso de un solo uso: que no se guarde en ningún sitio.
      reply.header('Cache-Control', 'no-store');
      if (user.role !== 'admin') {
        return reply.code(403).send({ error: 'El panel de Nubimio es solo para la administración.', code: 'admin_only' });
      }
      const parsed = panelSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: 'La petición de acceso no es válida. Abre de nuevo el panel de Nubimio.', code: 'validation' });
      }
      const base = portalPublicUrl();
      const falta: string[] = [];
      if (!base) falta.push('indicar la dirección de la web');
      if (countActiveGestionKeys() === 0) falta.push('crear una clave de gestión');
      if (falta.length > 0) {
        return reply.code(409).send({
          error: `El panel de Nubimio todavía no está disponible: falta ${falta.join(' y ')} en «Área de clientes».`,
          code: 'panel_unavailable',
        });
      }
      prunePortalTokensSometimes();
      const { ticket, expiresAt } = crearTicketGestion(user.id);
      // Sin el ticket ni el `state`: ninguno de los dos es un dato para el registro.
      audit(req, 'cuenta_panel', { type: 'user', id: user.id, detail: 'Panel de Nubimio' });
      return {
        url: `${base}/panel/acceso?ticket=${encodeURIComponent(ticket)}&estado=${encodeURIComponent(parsed.data.state)}`,
        expiresAt,
      };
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
