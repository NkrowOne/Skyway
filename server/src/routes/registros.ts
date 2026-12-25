/**
 * Registros de los contenedores a 90 días (`registroscontenedores.ts`). Consultarlo,
 * también con un token; activarlo o desactivarlo, solo el administrador con la sesión
 * del navegador: activarlo borra sin vuelta atrás.
 */
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { sesionOToken } from '../sinsesion';
import { requireAdmin, requireAuth, requireSession } from '../auth';
import { rateLimit } from '../ratelimit';
import { DIAS_REGISTROS, RecorteEnCurso, contarRegistros, fijarRecorte, recorteActivo, ultimoRecorte } from '../registroscontenedores';

const cuerpo = z.object({ activo: z.boolean() });
const estado = () => ({ activo: recorteActivo(), dias: DIAS_REGISTROS, ultimo: ultimoRecorte() });

export async function registrosRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAuth);
    const guardas = [requireAdmin, requireSession];
    const lectura = [requireAdmin, sesionOToken];

    admin.get('/api/system/registros', { preHandler: lectura }, async () => estado());

    admin.put('/api/system/registros', { preHandler: guardas }, async (req, reply) => {
      const body = cuerpo.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'Indica si el recorte está activo.', code: 'validation' });
      if (body.data.activo !== recorteActivo()) {
        fijarRecorte(body.data.activo);
        audit(req, body.data.activo ? 'registros_recorte_activado' : 'registros_recorte_desactivado', { type: 'system', id: 'registros' });
      }
      return estado();
    });

    admin.post('/api/system/registros/contar', { preHandler: [...lectura, rateLimit({ max: 5, windowMs: 60_000 })] }, async (_req, reply) => {
      try {
        const cuenta = await contarRegistros();
        if (!cuenta) return reply.code(409).send({ error: 'Skyway no se está ejecutando en Docker.', code: 'not_in_docker' });
        return { cuenta };
      } catch (err) {
        if (err instanceof RecorteEnCurso) return reply.code(409).send({ error: err.message, code: 'busy' });
        return reply.code(502).send({ error: 'No se han podido revisar los registros. Comprueba que Docker responde.', code: 'docker_error' });
      }
    });
  });
}
