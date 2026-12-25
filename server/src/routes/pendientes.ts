/**
 * API de «Pendiente» (`/api/pendientes/*`): la bandeja del propietario, lo que
 * decide omitir y el ajuste del resumen diario. Solo administrador: la lista
 * cruza cobros, facturas y avisos internos de todas las cuentas.
 */
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { requireAdmin, requireAuth } from '../auth';
import { adminNotifyEmail, canSendMail } from '../brandmail';
import { listarPendientes, omitirPendiente } from '../pendientes';
import { enviarResumenDiario, getAjustesResumen, saveAjustesResumen, ultimoEnvioResumen } from '../resumendiario';

const MOTIVO_SIN_ENVIO: Record<string, string> = {
  sin_destino: 'No se puede enviar: falta el correo saliente o el correo donde recibir los avisos.',
  nada_pendiente: 'No hay asuntos urgentes ni que requieran atención: no se ha enviado ningún correo.',
  fallo: 'No se ha podido enviar el correo. Revisa los últimos envíos en Ajustes → Correo saliente.',
};

export async function pendientesRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireAdmin);

  const estadoResumen = () => ({
    ...getAjustesResumen(),
    ultimoEnvio: ultimoEnvioResumen(),
    // El propietario ve a qué dirección llega; si falta algo, el porqué de que no llegue.
    destino: adminNotifyEmail() || null,
    correoListo: canSendMail(),
  });

  app.get('/api/pendientes', async (req) => {
    const qs = z.object({ omitidos: z.enum(['0', '1']).optional() }).safeParse(req.query ?? {});
    return listarPendientes({ incluirOmitidos: qs.success && qs.data.omitidos === '1' });
  });

  // Omitir (o recuperar) un paso que no aplica a esta instalación.
  app.post('/api/pendientes/omitir', async (req, reply) => {
    const body = z.object({ id: z.string().min(1).max(200), omitido: z.boolean() }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'Revisa los datos enviados.', code: 'validation' });
    if (!(await omitirPendiente(body.data.id, body.data.omitido))) {
      return reply.code(409).send({ error: 'Este elemento no se puede omitir.', code: 'pendiente_no_omitible' });
    }
    audit(req, 'settings_updated', { type: 'settings', id: 'pendientes.omitidos', detail: `Pendiente: ${body.data.omitido ? 'omitido' : 'recuperado'} «${body.data.id}»` });
    return { ok: true };
  });

  app.get('/api/pendientes/resumen', async () => ({ resumen: estadoResumen() }));

  app.put('/api/pendientes/resumen', async (req, reply) => {
    const body = z
      .object({ activado: z.boolean().optional(), hora: z.number().int().min(0).max(23).optional() })
      .safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'Revisa los datos enviados.', code: 'validation' });
    const guardado = saveAjustesResumen(body.data);
    audit(req, 'settings_updated', { type: 'settings', id: 'pendientes.resumen', detail: `Resumen diario ${guardado.activado ? 'activado' : 'desactivado'} · ${guardado.hora}:00` });
    return { resumen: estadoResumen() };
  });

  // «Enviar ahora»: el resumen tal como saldría, sin gastar el envío del día.
  app.post('/api/pendientes/resumen/enviar', async (req, reply) => {
    // Sin entrada propia en la auditoría: el envío (o su fallo) queda en el registro de correo.
    const r = await enviarResumenDiario(new Date(), { forzar: true });
    if (r.enviado) return { enviado: true, asuntos: r.asuntos, destino: adminNotifyEmail() };
    // Que no haya nada que contar no es un error: se dice y ya.
    if (r.motivo === 'nada_pendiente') return { enviado: false, mensaje: MOTIVO_SIN_ENVIO.nada_pendiente };
    return reply.code(409).send({ error: MOTIVO_SIN_ENVIO[r.motivo] ?? 'No se ha podido enviar el resumen.', code: `resumen_${r.motivo}` });
  });
}
