/**
 * API de «Conexiones» (`/api/conexiones`): el estado de todo lo que Skyway usa
 * de otros servicios (`conexiones.ts`). Solo administración. No lleva ninguna
 * clave: cada una se cambia en su ajuste.
 */
import { FastifyInstance } from 'fastify';
import { requireAdmin, requireAuth } from '../auth';
import { comprobarConexiones, listarConexiones } from '../conexiones';
import { rateLimit } from '../ratelimit';

export async function conexionesRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireAdmin);

  app.get('/api/conexiones', async () => ({ conexiones: listarConexiones() }));

  // Pregunta a todos los servicios: con tope, para no repetirles la consulta.
  app.post('/api/conexiones/comprobar', { preHandler: rateLimit({ max: 6, windowMs: 60_000 }) }, async () => {
    await comprobarConexiones();
    return { conexiones: listarConexiones() };
  });
}
