import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser, requireAdmin, rotateJwtSecret, setAuthCookie, signToken } from '../auth';
import { audit } from '../audit';
import { config } from '../config';
import { countFailedLogins, listAudit } from '../db';
import { tituloAccion } from '../timeline';
import { securityFindings } from '../security';

export async function securityRoutes(app: FastifyInstance): Promise<void> {
  // Panel de seguridad y auditoría: solo administradores.
  app.addHook('preHandler', requireAdmin);

  app.get('/api/security', async () => {
    const { findings, score, grade } = await securityFindings();
    const failed24h = countFailedLogins(24 * 3600 * 1000);
    return {
      score,
      grade,
      findings,
      failedLogins24h: failed24h.count,
      jwtFromEnv: !!config.jwtSecretEnv,
    };
  });

  app.get('/api/audit', async (req) => {
    const query = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).optional(),
        action: z.string().trim().max(80).optional(),
      })
      .parse(req.query);
    return { entries: listAudit({ limit: query.limit, action: query.action || undefined }).map((e) => ({ ...e, title: tituloAccion(e.action) })) };
  });

  /** Invalida todas las sesiones (rota el secreto JWT) y renueva la del solicitante. */
  app.post('/api/security/rotate-sessions', async (req, reply) => {
    if (config.jwtSecretEnv) {
      return reply.code(400).send({
        error: 'JWT_SECRET procede de una variable de entorno: modifícalo en ella y reinicia Skyway para invalidar las sesiones.',
      });
    }
    const userId = currentUser(req)!.id;
    rotateJwtSecret();
    setAuthCookie(reply, signToken(userId), req.protocol === 'https');
    audit(req, 'sessions_rotated', { type: 'user', id: userId });
    return { ok: true };
  });
}
