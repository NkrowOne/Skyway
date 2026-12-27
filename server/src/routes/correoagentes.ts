/**
 * Los buzones propios de Nubimio, para los agentes que la atienden
 * (`correoagentes.ts`): lista, abrir, clasificar y dar por atendido.
 *
 * Con la clave de los agentes (`ska_`, `RUTAS_AGENTES`) o con la sesión o el token
 * `sky_` de un administrador. Ninguna otra clave las abre, y el interruptor, tampoco `ska_`.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { requireAdminSinGestion, requireSession } from '../auth';
import { CATEGORIAS_DE_AGENTES, LecturaError, MOTIVOS_APERTURA, abrirMensaje, atenderMensaje, clasificarMensaje, filaDe, guardarLecturaActiva, lecturaActiva, pruebaCopia, listarMensajes } from '../correoagentes';
import { abrirCambio, abrirImagen, cambioDe, pruebaImagenes, pruebaTextos } from '../cambiosweb';
import type { PruebaIa } from '../pruebaia';
import { RespuestasError } from '../respuestascorreo';

const conId = z.object({ id: z.string().regex(/^crp_[0-9a-f]{1,40}$/) });
const conSolicitud = z.object({ id: z.string().regex(/^\w{1,60}$/) });
const CURSOR = /^(\d{1,16})_(crp_[0-9a-f]{1,40})$/;

function validar<T extends z.ZodTypeAny>(esquema: T, valor: unknown): z.infer<T> {
  const r = esquema.safeParse(valor ?? {});
  if (!r.success) throw new LecturaError(400, 'validation', 'La petición no es válida.');
  return r.data;
}

export async function correoAgentesRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (api) => {
    // `ska_` ya se ha comprobado en `app.ts`, y solo llega a las rutas de su lista.
    api.addHook('preHandler', async (req, reply) => {
      if (!req.agente) await requireAdminSinGestion(req, reply);
    });
    api.addHook('onRequest', async (_req, reply) => {
      reply.header('Cache-Control', 'no-store');
    });
    // Nunca el error original: podría repetir parte del mensaje, aquí o en el registro del servidor.
    api.setErrorHandler((err, _req, reply) => {
      if (err instanceof LecturaError) return reply.code(err.status).send({ error: err.message, code: err.code, ...err.datos });
      if (err instanceof RespuestasError) return reply.code(502).send({ error: 'No se ha podido leer el buzón.', code: 'buzon' });
      const estado = (err as { statusCode?: number }).statusCode;
      if (estado && estado >= 400 && estado < 500) return reply.code(estado).send({ error: 'La petición no es válida.', code: 'validation' });
      return reply.code(500).send({ error: 'No se ha podido preparar el mensaje.', code: 'interno' });
    });

    api.get('/api/agentes/correo', async (req) => {
      const q = validar(z.object({ pendientes: z.enum(['0', '1']).default('0'), antes: z.string().regex(CURSOR).optional() }), req.query);
      const m = q.antes ? CURSOR.exec(q.antes)! : null;
      return listarMensajes({ pendientes: q.pendientes === '1', antes: m ? { at: Number(m[1]), id: m[2] } : undefined });
    });

    api.get('/api/agentes/correo/:id', async (req) => {
      const { id } = validar(conId, req.params);
      const { motivo } = validar(z.object({ motivo: z.enum(MOTIVOS_APERTURA) }), req.query);
      const f = filaDe(id);
      try {
        const { mensaje, resultado } = await abrirMensaje(f);
        apuntar(req, 'correo_agentes_abierto', id, `${motivo}: ${resultado}`);
        return mensaje;
      } catch (err) {
        const causa = err instanceof LecturaError ? `${err.code}${err.datos.motivo ? ` (${err.datos.motivo})` : ''}` : 'error';
        apuntar(req, 'correo_agentes_rechazado', id, `${motivo}: ${causa}`);
        throw err;
      }
    });

    api.post('/api/agentes/correo/:id/clasificar', async (req) => {
      const { id } = validar(conId, req.params);
      const { categoria } = validar(z.object({ categoria: z.enum(CATEGORIAS_DE_AGENTES) }).strict(), req.body);
      return cambiar(req, id, `categoría: ${categoria}`, async () => clasificarMensaje(filaDe(id), categoria));
    });

    api.post('/api/agentes/correo/:id/atendido', async (req) => {
      const { id } = validar(conId, req.params);
      const { atendido } = validar(z.object({ atendido: z.boolean().default(true) }).strict(), req.body);
      return cambiar(req, id, atendido ? 'atendido' : 'pendiente otra vez', () => atenderMensaje(filaDe(id), atendido));
    });

    // Un cambio de la web y sus fotografías (`cambiosweb.ts`): el mismo interruptor, los mismos topes y el mismo registro.
    const abrir = async <T>(req: FastifyRequest, id: string, que: string, hacer: () => Promise<{ sale: T; resultado: string }>): Promise<T> => {
      try {
        const { sale, resultado } = await hacer();
        audit(req, 'cambio_agentes_abierto', { type: 'request', id, detail: `${que}: ${resultado}` });
        return sale;
      } catch (err) {
        const causa = err instanceof LecturaError ? `${err.code}${err.datos.motivo ? ` (${err.datos.motivo})` : ''}` : 'error';
        audit(req, 'cambio_agentes_rechazado', { type: 'request', id, detail: `${que}: ${causa}` });
        throw err;
      }
    };

    api.get('/api/agentes/solicitudes/:id/cambio', async (req) => {
      const { id } = validar(conSolicitud, req.params);
      const c = cambioDe(id);
      return abrir(req, id, 'texto', async () => {
        const { cambio, resultado } = await abrirCambio(c);
        return { sale: cambio, resultado };
      });
    });

    api.get('/api/agentes/solicitudes/:id/imagenes/:numero', async (req, reply) => {
      const { id, numero } = validar(conSolicitud.extend({ numero: z.coerce.number().int().min(1).max(50) }), req.params);
      const c = cambioDe(id);
      const imagen = await abrir(req, id, `imagen ${numero}`, async () => ({ sale: await abrirImagen(c, numero), resultado: 'entregada' }));
      return reply.header('X-Content-Type-Options', 'nosniff').type(imagen.tipo).send(imagen.datos);
    });

    api.get('/api/correo-agentes', async () => estado());

    // Desactivarla puede hacerlo cualquier administrador; volver a activarla, solo una persona con su sesión.
    api.put('/api/correo-agentes', async (req: FastifyRequest, reply: FastifyReply) => {
      const { activa } = validar(z.object({ activa: z.boolean() }).strict(), req.body);
      if (activa) {
        await requireSession(req, reply);
        if (reply.sent) return reply;
      }
      guardarLecturaActiva(activa);
      audit(req, activa ? 'correo_agentes_activado' : 'correo_agentes_desactivado');
      return estado();
    });
  });
}

/** `prueba`: la de la IA que prepara las copias. `pruebasCambios`: las de los cambios de una web. Con los casos inventados por Legal y Ciberseguridad. */
const estado = () => {
  const de = (x: PruebaIa) => {
    const p = x.ultima();
    return p && { at: p.at, fallan: p.fallan };
  };
  return { activa: lecturaActiva(), prueba: de(pruebaCopia), pruebasCambios: { textos: de(pruebaTextos), imagenes: de(pruebaImagenes) } };
};

const apuntar = (req: FastifyRequest, accion: string, id: string, detail: string) => audit(req, accion, { type: 'captacion_respuesta', id, detail });

async function cambiar(req: FastifyRequest, id: string, que: string, hacer: () => Promise<void>): Promise<{ ok: true }> {
  try {
    await hacer();
  } catch (err) {
    apuntar(req, 'correo_agentes_rechazado', id, `${que}: ${err instanceof LecturaError ? err.code : 'error'}`);
    throw err;
  }
  apuntar(req, 'correo_agentes_cambiado', id, que);
  return { ok: true };
}
