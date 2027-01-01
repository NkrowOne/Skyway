/**
 * El freno del envío a negocios (`enviocomercial.ts`).
 *
 * - `/api/captacion/envio*`: la orden que envía, con su clave de captación o la de
 *   los agentes. Pregunta, pide permiso para un negocio y puede detener. No puede
 *   reanudar ni cambiar un tope.
 * - `/api/captacion-admin/envio*`: el panel de Nubimio. Reanudar es de una persona
 *   con su sesión: un token de API lo usan los agentes.
 * - `/api/public/envio-comercial`: lo pregunta el servidor de correo aparte antes de
 *   cada envío. Está en una máquina de un tercero y no guarda ninguna clave, así
 *   que solo recibe una palabra: ni motivo, ni fechas, ni cifras.
 */
import { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { currentUser, requireAdmin } from '../auth';
import { rebotesTick } from '../captacionrebotes';
import { firmaEnvio } from '../captacionbajas';
import { comprobarEnvio, darPermiso, estadoEnvio, guardarServidorNuevo, proveedorDeCorreo } from '../enviocomercial';
import { CAUSAS_MANUALES, EnvioComercialError, detenerEnvio, envioDetenido, reanudarEnvio } from '../enviocomercialparadas';
import { SERVIDORES } from '../enviocomercialtopes';
import { enEspera } from '../espera';
import { rateLimit } from '../ratelimit';
import { id as newId } from '../util';
import { SLUG_RE, anotarCaptacion, captacionOAdmin, requirePersona } from './captacion';

const MAX_NOTA = 500;
const DOMINIO_RE = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;

function fallo(reply: FastifyReply, err: unknown) {
  if (!(err instanceof EnvioComercialError)) throw err;
  return reply.code(err.status).send({ error: err.message, code: err.code, ...(err.motivos.length ? { motivos: err.motivos } : {}) });
}

export async function envioComercialRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/public/envio-comercial', { preHandler: rateLimit({ max: 60, windowMs: 60_000 }) }, async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    // Un servidor en espera no lee las bajas ni los correos devueltos: no puede decir que se siga enviando.
    return { estado: envioDetenido() || enEspera() !== null ? 'detenido' : 'en_marcha' };
  });

  app.register(async (api) => {
    api.addHook('preHandler', captacionOAdmin);

    // `comprobar=1` lee los buzones y consulta las listas en ese momento; sin él, lo último que se sabe.
    api.get('/api/captacion/envio', async (req, reply) => {
      const q = z.object({ comprobar: z.enum(['0', '1']).optional() }).safeParse(req.query ?? {});
      if (!q.success) return reply.code(400).send({ error: 'La consulta no es válida.', code: 'validation' });
      reply.header('Cache-Control', 'no-store');
      if (q.data.comprobar === '1') await comprobarEnvio(rebotesTick);
      return estadoEnvio({ persona: false });
    });

    api.post('/api/captacion/envio/permiso', async (req, reply) => {
      const b = z
        .object({ slug: z.string().regex(SLUG_RE), dominio: z.string().toLowerCase().max(253).regex(DOMINIO_RE), servidor: z.enum(SERVIDORES).default('principal') })
        .strict()
        .safeParse(req.body ?? {});
      if (!b.success) return reply.code(400).send({ error: 'Indica el negocio, el dominio de su correo y el servidor.', code: 'validation' });
      try {
        const proveedor = await proveedorDeCorreo(b.data.dominio);
        await comprobarEnvio(rebotesTick);
        const r = darPermiso(b.data.slug, b.data.servidor, proveedor);
        anotarCaptacion(req, 'envio_comercial_permiso', { type: 'captacion_oportunidad', id: b.data.slug, detail: b.data.servidor });
        return { ok: true, ...r, firma: firmaEnvio(b.data.slug) };
      } catch (err) {
        return fallo(reply, err);
      }
    });

    // La abre también el panel de Nubimio: detener no exige más que saber que algo va mal. Con límite, porque cada
    // llamada deja una parada y una alerta.
    api.post('/api/captacion/envio/detener', { preHandler: rateLimit({ max: 10, windowMs: 60_000 }) }, async (req, reply) => {
      const b = z.object({ causa: z.enum(CAUSAS_MANUALES), detalle: z.string().trim().max(MAX_NOTA).optional(), confirmado: z.boolean().optional() }).strict().safeParse(req.body ?? {});
      if (!b.success) return reply.code(400).send({ error: 'Elige el motivo.', code: 'validation' });
      // Cerrar el servidor principal para siempre es de una persona con su sesión, y un clic de más no puede bastar.
      // Una clave detiene los dos servidores con el mismo aviso, y el cierre queda por confirmar.
      const persona = req.authMethod === 'cookie' || req.authMethod === 'gestion';
      const causa = b.data.causa === 'netcup' && !persona ? 'proveedor' : b.data.causa;
      if (causa === 'netcup' && !b.data.confirmado) return reply.code(409).send({ error: 'Un aviso del proveedor del servidor principal lo cierra para siempre a los correos a negocios. Confírmalo.', code: 'confirmar' });
      detenerEnvio({ causa, clave: `manual:${newId('ecp')}`, detalle: b.data.detalle || undefined, por: persona ? 'persona' : 'clave' });
      anotarCaptacion(req, 'envio_comercial_detenido', { type: 'envio_comercial', id: causa });
      return { ok: true, causa };
    });
  });

  app.register(async (admin) => {
    admin.get('/api/captacion-admin/envio', { preHandler: requireAdmin }, async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
      return estadoEnvio({ persona: true });
    });

    admin.post('/api/captacion-admin/envio/reanudar', { preHandler: requirePersona }, async (req, reply) => {
      const b = z
        .object({
          // Se reanudan todas las vistas a la vez: con un tope bajo, una racha de avisos dejaría el envío detenido sin salida.
          paradas: z.array(z.string().max(40)).min(1).max(5000),
          nota: z.string().trim().min(10, 'Describe la solución aplicada, con al menos 10 caracteres.').max(MAX_NOTA),
          conformes: z.array(z.enum(['legal', 'ciberseguridad'])).max(2).default([]),
        })
        .strict()
        .safeParse(req.body ?? {});
      if (!b.success) return reply.code(400).send({ error: b.error.issues[0].message, code: 'validation' });
      try {
        reanudarEnvio({ ...b.data, por: currentUser(req)?.id ?? 'persona' });
      } catch (err) {
        return fallo(reply, err);
      }
      audit(req, 'envio_comercial_reanudado', { type: 'envio_comercial', id: b.data.paradas.join(',').slice(0, 200), detail: b.data.nota });
      return { ok: true };
    });

    // La dirección del servidor aparte, para consultarla en las listas de bloqueo. Vacía, ese servidor no envía.
    admin.put('/api/captacion-admin/envio/servidor-nuevo', { preHandler: requireAdmin }, async (req, reply) => {
      const b = z.object({ ip: z.string().ip({ version: 'v4' }).nullable() }).strict().safeParse(req.body ?? {});
      if (!b.success) return reply.code(400).send({ error: 'La dirección IP no es válida.', code: 'validation' });
      guardarServidorNuevo(b.data.ip);
      audit(req, 'envio_comercial_servidor', { type: 'envio_comercial', id: 'servidor_nuevo', detail: b.data.ip ?? 'quitado' });
      return { ok: true };
    });
  });
}
