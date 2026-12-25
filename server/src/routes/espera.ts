import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { requireAdmin, requireSession } from '../auth';
import { enEspera } from '../espera';
import { activarServidor, impedimentoParaActivar, quienAtiende } from '../esperavigia';
import { primaryPanelDomain } from '../paneldomain';

const activarSchema = z.object({
  /** No se ha podido comprobar quién atiende el nombre, y la persona confirma que el servidor anterior está apagado. */
  sinComprobar: z.boolean().optional(),
});

/**
 * Servidor en espera (`espera.ts`): quién atiende el nombre del panel y activar
 * este. Activarlo hace que empiece a cobrar, a facturar y a escribir a los
 * clientes: solo lo decide una persona, con su sesión del navegador. Nunca un
 * token ni una clave.
 */
export async function esperaRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/espera', { preHandler: requireAdmin }, async () => {
    const espera = enEspera();
    const atiende = await quienAtiende();
    return {
      espera,
      dominio: primaryPanelDomain(),
      atiende,
      impedimento: espera ? impedimentoParaActivar(atiende, false) : null,
    };
  });

  app.post('/api/espera/activar', { preHandler: [requireSession, requireAdmin] }, async (req, reply) => {
    const { sinComprobar } = activarSchema.parse(req.body ?? {});
    const espera = enEspera();
    if (!espera) return { ok: true };
    const impedimento = await activarServidor(sinComprobar === true);
    if (impedimento) return reply.code(409).send(impedimento);
    audit(req, 'servidor_activado', {
      type: 'system',
      id: 'espera',
      detail: `En espera desde ${new Date(espera.desde).toISOString()}${espera.copia ? `, copia ${espera.copia}` : ''}${sinComprobar ? '. Sin comprobar qué servidor atiende el panel' : ''}`,
    });
    return { ok: true };
  });
}
