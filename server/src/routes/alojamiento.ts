/**
 * Lo que abre una clave de alojamiento (`skl_`, `alojamientoauth.ts`): el estado
 * de las webs de la cuenta y, con su permiso, reiniciar una. La cuenta sale de la
 * clave; ninguna otra credencial abre estas rutas.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { reiniciarDeCuenta, servicioDeCuenta, serviciosDeCuenta } from '../alojamientocliente';
import { audit } from '../audit';
import { getUser, getWorkspace } from '../db';
import { dentroDelLimite } from '../ratelimit';
import { limiteReinicios } from './portalcontrol';

export async function alojamientoRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'no-store');
    if (!req.alojamiento) return reply.code(401).send({ error: 'Esta ruta necesita una clave de alojamiento.', code: 'alojamiento_key_required' });
  });

  app.get('/api/alojamiento/servicios', async (req) => ({ servicios: await serviciosDeCuenta(req.alojamiento!.workspace_id) }));

  app.post('/api/alojamiento/servicios/:id/reiniciar', async (req, reply) => {
    const key = req.alojamiento!;
    if (!key.reiniciar) return reply.code(403).send({ error: 'Esta clave solo puede consultar.', code: 'alojamiento_read_only' });
    const ws = getWorkspace(key.workspace_id);
    const s = ws && servicioDeCuenta(ws.id, (req.params as { id: string }).id);
    if (!s) return reply.code(404).send({ error: 'El servicio no existe.', code: 'service_not_found' });
    if (!(await dentroDelLimite(req, reply, limiteReinicios))) return reply;
    // La persona que creó la clave responde de ella; así el cliente la reconoce en su actividad.
    req.authActor = `${getUser(key.created_by)?.email ?? ''} · clave:${key.name}`;
    const no = await reiniciarDeCuenta(req, ws, s.project, s.service);
    if (no) return reply.code(no.status).send({ error: no.error, code: no.code });
    audit(req, 'portal_service_restarted', { type: 'workspace', id: ws.id, detail: `${s.service.name} · con la clave «${key.name}»` });
    return { ok: true };
  });
}
