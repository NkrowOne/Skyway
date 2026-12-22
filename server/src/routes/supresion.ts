/**
 * Fin del contrato y supresión de los datos de una cuenta (RGPD 2,
 * `supresion.ts`). Solo el administrador con la sesión del navegador: ni un
 * token `sky_` ni la clave `skg_` (fuera de `RUTAS_GESTION`), ni el Área de
 * clientes. Las dos acciones piden el nombre de la cuenta como confirmación.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { requireAdmin, requireAuth, requireSession, userIdFromRequest } from '../auth';
import { getUser, getWorkspace } from '../db';
import { finDeContrato } from '../legal';
import { rateLimit } from '../ratelimit';
import {
  ErrorSupresion,
  activarEnvioCertificados,
  aplicarSupresion,
  archivadosQueSeBorran,
  certificadosEnEspera,
  envioCertificados,
  finDeDescarga,
  getSupresion,
  pedirSupresion,
  peticionesFueraDePlazo,
  terminarContrato,
  tieneDeuda,
  vistaSupresion,
} from '../supresion';

const confirmar = z.object({ confirm: z.string().trim().min(1).max(200) });
const supresionSchema = confirmar.extend({
  via: z.enum(['correo_cuenta', 'sesion_cliente', 'fin_contrato']),
  renuncia: z.string().trim().max(500).optional(),
});

function quien(req: FastifyRequest): string {
  const uid = userIdFromRequest(req);
  return (uid ? getUser(uid)?.email : null) ?? 'administración';
}

function fallo(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof ErrorSupresion) return reply.code(err.status).send({ error: err.message, code: err.code });
  throw err;
}

export async function supresionRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAuth);
    const guardas = [requireAdmin, requireSession];
    const certificados = () => ({ envio: envioCertificados() !== null, enEspera: certificadosEnEspera(), fueraDePlazo: peticionesFueraDePlazo() });

    admin.get('/api/supresiones/certificados', { preHandler: guardas }, async () => certificados());

    admin.put('/api/supresiones/certificados', { preHandler: guardas }, async (req, reply) => {
      const body = z.object({ envio: z.boolean() }).strict().safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'Indica si se envían los certificados.', code: 'validation' });
      activarEnvioCertificados(body.data.envio);
      audit(req, 'supresion_envio_certificados', { type: 'settings', id: 'supresion', detail: body.data.envio ? 'activado' : 'detenido' });
      return certificados();
    });

    admin.get('/api/workspaces/:id/supresion', { preHandler: guardas }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const s = getSupresion(id);
      if (!s && !getWorkspace(id)) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
      return { finContrato: finDeContrato(id), descargaHasta: finDeDescarga(id), deuda: tieneDeuda(id), archivadosQueSeBorran: archivadosQueSeBorran(id), supresion: s ? vistaSupresion(s) : null };
    });

    admin.post('/api/workspaces/:id/fin-contrato', { preHandler: [...guardas, rateLimit({ max: 5, windowMs: 60_000 })] }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = confirmar.safeParse(req.body);
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
      if (!body.success || body.data.confirm !== ws.name) {
        return reply.code(400).send({ error: `Confirma con el nombre de la cuenta («${ws.name}»).`, code: 'confirm_mismatch' });
      }
      try {
        const r = await terminarContrato(id);
        audit(req, 'contrato_terminado_admin', { type: 'workspace', id, detail: ws.client_code ?? undefined });
        return r;
      } catch (err) {
        return fallo(reply, err);
      }
    });

    admin.post('/api/workspaces/:id/supresion', { preHandler: [...guardas, rateLimit({ max: 5, windowMs: 60_000 })] }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = supresionSchema.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'Revisa los datos de la supresión.', code: 'validation' });
      const ws = getWorkspace(id);
      const previa = getSupresion(id);
      if (!ws && !previa) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
      // Ya hecha: no queda nombre que confirmar ni nada que hacer.
      if (previa?.estado === 'hecha') return { supresion: vistaSupresion(previa) };
      const nombre = ws?.name ?? previa!.nombre;
      if (body.data.confirm !== nombre) {
        return reply.code(400).send({ error: `Confirma con el nombre de la cuenta («${nombre}»).`, code: 'confirm_mismatch' });
      }
      try {
        const s = pedirSupresion(id, { via: body.data.via, renuncia: body.data.renuncia, pedidaPor: quien(req) });
        if (!previa) audit(req, 'supresion_pedida', { type: 'workspace', id, detail: s.codigo ?? undefined });
        // Se aplica ya; lo que no se pueda (Mailway, Docker) queda pendiente y lo reintenta el tick.
        const r = s.estado === 'pendiente' ? await aplicarSupresion(s) : s;
        return reply.code(r.estado === 'hecha' ? 200 : 202).send({ supresion: vistaSupresion(r) });
      } catch (err) {
        return fallo(reply, err);
      }
    });
  });
}
