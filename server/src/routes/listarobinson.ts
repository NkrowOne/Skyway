/**
 * Lista Robinson (`listarobinson.ts`).
 *
 * - `POST /api/captacion/lista-robinson`: la herramienta que escribe a negocios, con
 *   su clave de captación o la de los agentes, pregunta si puede escribir. Recibe
 *   sí, no o «no se sabe» y la fecha; nunca las claves ni el comprobante.
 * - `/api/captacion-admin/lista-robinson`: las dos claves, que solo se escriben, y
 *   solo con la sesión del navegador de un administrador.
 */
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { requireAdmin, requireSession } from '../auth';
import { MAX_DIRECCIONES, consultarRobinson, estadoRobinson, guardarCredencialesRobinson, probarRobinson } from '../listarobinson';
import { ClaveRechazada } from '../probarclave';
import { rateLimit } from '../ratelimit';
import { anotarCaptacion, captacionOAdmin } from './captacion';

const clavesSchema = z
  .object({
    claveAcceso: z.string().trim().regex(/^A[A-Z0-9]{15,127}$/, 'La clave de acceso empieza por «AKIA» y solo contiene mayúsculas y números.'),
    secreto: z.string().trim().regex(/^[A-Za-z0-9/+=]{30,128}$/, 'El secreto no es válido. Copia el texto completo, sin espacios.'),
  })
  .strict();

export async function listaRobinsonRoutes(app: FastifyInstance): Promise<void> {
  // POST y no GET: los correos no deben quedar en la URL ni en los registros.
  app.post('/api/captacion/lista-robinson', { preHandler: [captacionOAdmin, rateLimit({ max: 20, windowMs: 60_000 })] }, async (req, reply) => {
    const b = z.object({ correos: z.array(z.string().trim().min(3).max(254)).min(1).max(MAX_DIRECCIONES) }).strict().safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: `Indica de una a ${MAX_DIRECCIONES} direcciones.`, code: 'validation' });
    reply.header('Cache-Control', 'no-store');
    const { nuevas, ...r } = await consultarRobinson(b.data.correos);
    // Sin direcciones: solo cuántas.
    if (nuevas) anotarCaptacion(req, 'lista_robinson_consultada', { type: 'captacion', id: 'lista_robinson', detail: `${nuevas} ${nuevas === 1 ? 'dirección' : 'direcciones'}` });
    return r;
  });

  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    admin.get('/api/captacion-admin/lista-robinson', async () => estadoRobinson());

    admin.put('/api/captacion-admin/lista-robinson', { preHandler: [requireSession, rateLimit({ max: 10, windowMs: 60_000 })] }, async (req, reply) => {
      const b = clavesSchema.safeParse(req.body ?? {});
      if (!b.success) return reply.code(400).send({ error: b.error.issues[0].message, code: 'validation' });
      try {
        // Antes de guardarlas: unas claves mal copiadas no sustituyen a las que funcionan.
        await probarRobinson(b.data);
      } catch (err) {
        if (err instanceof ClaveRechazada) return reply.code(400).send({ error: 'La Lista Robinson no acepta estas claves. Comprueba que son las últimas que has generado y que están completas.', code: 'clave_rechazada' });
        return reply.code(502).send({ error: 'La Lista Robinson no ha respondido. No se ha guardado nada: inténtalo de nuevo en unos minutos.', code: 'sin_respuesta' });
      }
      guardarCredencialesRobinson(b.data);
      audit(req, 'lista_robinson_conectada', { type: 'settings', id: 'lista_robinson' });
      return estadoRobinson();
    });

    admin.delete('/api/captacion-admin/lista-robinson', { preHandler: requireSession }, async (req) => {
      guardarCredencialesRobinson(null);
      audit(req, 'lista_robinson_quitada', { type: 'settings', id: 'lista_robinson' });
      return estadoRobinson();
    });
  });
}
