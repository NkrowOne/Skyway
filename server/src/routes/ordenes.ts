import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../audit';
import { currentUser, requireAdmin, requireAuth } from '../auth';
import { dejarOrden, MAX_ORDENES_HORA, ordenesUltimaHora, ordenSchema, pausaPendiente, situacionOrdenes } from '../ordenes';
import { situacionAccesos } from '../vigiaaccesos';

/**
 * Deja una orden al host, la pida un administrador o la clave de los agentes
 * (`routes/agentes.ts`). `solicitadoPor` es un código, nunca un correo: queda
 * en el fichero que lee el host y en el historial.
 */
export async function pedirOrden(req: FastifyRequest, reply: FastifyReply, solicitadoPor: string) {
  const parsed = ordenSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join(' '), code: 'orden_no_valida' });
  }
  const orden = parsed.data;

  // De aquí a dejar la orden no hay ningún `await`: dos peticiones
  // simultáneas no pueden pasar las dos la comprobación.
  const situacion = situacionOrdenes();
  if (!situacion.instaladas) {
    return reply.code(409).send({
      error: 'El servidor todavía no atiende órdenes. Se activa una vez con «sudo skyway ordenes on» en el servidor.',
      code: 'ordenes_no_instaladas',
    });
  }
  if (!situacion.activas) {
    return reply.code(409).send({
      error: 'Las órdenes están desactivadas en el servidor. Se activan con «sudo skyway ordenes on».',
      code: 'ordenes_desactivadas',
    });
  }
  if (situacion.enCurso || situacion.pendientes.length > 0) {
    return reply.code(409).send({ error: 'Ya hay una orden pendiente o en curso. Espera a que termine.', code: 'ordenes_ocupadas' });
  }
  if (ordenesUltimaHora(situacion) >= MAX_ORDENES_HORA) {
    return reply
      .code(429)
      .send({ error: `Se ha alcanzado el máximo de ${MAX_ORDENES_HORA} órdenes por hora.`, code: 'ordenes_demasiadas' });
  }
  const pausa = pausaPendiente(situacion);
  if (pausa > 0) {
    return reply
      .code(429)
      .header('retry-after', String(pausa))
      .send({ error: `Acaba de terminar otra orden. Espera ${pausa} segundos.`, code: 'ordenes_en_pausa' });
  }

  let dejada: ReturnType<typeof dejarOrden>;
  try {
    dejada = dejarOrden(orden, solicitadoPor);
  } catch (err) {
    req.log.error({ err }, 'No se ha podido dejar la orden para el servidor');
    return reply.code(500).send({ error: 'No se ha podido registrar la orden en el servidor.', code: 'orden_no_registrada' });
  }
  audit(req, 'orden_servidor', { type: 'system', id: 'ordenes', detail: `${dejada.id}: ${orden.accion} ${orden.pieza} · ${orden.motivo}` });
  reply.code(202);
  return { ok: true, orden: { id: dejada.id, ...dejada.contenido } };
}

/**
 * Órdenes del servidor (`ordenes.ts`): actualizar y reiniciar Skyway y
 * Mailway. Vale el token `sky_` de un administrador, porque existen para que
 * un agente las dé sin una persona delante; por eso son una lista cerrada, sin
 * parámetros, con motivo obligatorio y con tope por hora. Fuera de
 * `RUTAS_GESTION`: controlan el servidor.
 */
export async function ordenesRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (secured) => {
    secured.addHook('preHandler', requireAuth);

    secured.get('/api/system/ordenes', { preHandler: requireAdmin }, async () => ({ ...situacionOrdenes(), accesos: situacionAccesos() }));

    secured.post('/api/system/ordenes', { preHandler: requireAdmin }, async (req, reply) =>
      pedirOrden(req, reply, currentUser(req)?.id ?? 'desconocido'),
    );
  });
}
