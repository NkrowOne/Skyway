/**
 * La bandeja del WhatsApp en el panel de Skyway (`whatsappbandeja.ts`).
 *
 * Todo exige la sesión del navegador de un administrador: ni un token ni la clave
 * de gestión ni la de los agentes leen o contestan mensajes de clientes
 * (Ciberseguridad, 26-12-2026). Por eso no hay ninguna de estas rutas en
 * `RUTAS_GESTION` ni en `RUTAS_AGENTES`. Responder a un cliente sigue en
 * `POST /api/whatsapp/conversaciones/:id/responder`.
 */
import { FastifyError, FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { currentUser, requireAdmin, requireSession } from '../auth';
import { WhatsappError, mensajesDe } from '../whatsapp';
import { borrarArchivo, conArchivos, leerArchivo } from '../whatsapparchivos';
import {
  MONTONES,
  borrarNota,
  cambiarEstado,
  crearNota,
  destinatarios,
  detalleBandeja,
  escribirPrimero,
  etiquetasSchema,
  fichaBandeja,
  guardarEtiquetas,
  listaBandeja,
  mantenerAbierta,
  marcarLeida,
} from '../whatsappbandeja';
import { CLAVES_PLANTILLA } from '../whatsappplantillas';
import { ajustesBandejaSchema, guardarAjustesBandeja, guardarRespuestasRapidas, leerAjustesBandeja, respuestasRapidas, respuestasRapidasSchema } from '../whatsappbandejaajustes';

function parse<S extends z.ZodTypeAny>(schema: S, valor: unknown): z.infer<S> {
  const r = schema.safeParse(valor ?? {});
  if (!r.success) throw new WhatsappError(400, 'validation', r.error.issues[0]?.message ?? 'Los datos no son válidos.');
  return r.data;
}

/** El tramo que pide el reproductor para avanzar en un audio. `null`: entero (sin cabecera, o con una que no se admite). */
function leerTramo(cabecera: string | undefined, total: number): { desde: number; hasta: number } | 'fuera' | null {
  const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(cabecera ?? '');
  if (!m || (!m[1] && !m[2])) return null;
  const desde = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
  const hasta = m[1] && m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return desde < total && desde <= hasta ? { desde, hasta } : 'fuera';
}

const buscar = z.string().trim().max(100).optional();
const conversacion = (id: string, detail?: string) => ({ type: 'whatsapp_conversacion', id, ...(detail ? { detail } : {}) });

export async function whatsappBandejaRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAdmin);
  app.addHook('preHandler', requireSession);
  // Mensajes de personas: que no queden en la caché del navegador.
  app.addHook('onSend', async (_req, reply: FastifyReply) => {
    reply.header('cache-control', 'private, no-store');
  });
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof WhatsappError) return reply.code(err.status).send({ error: err.message, code: err.code });
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error(err);
    return reply.code(status).send({ error: status >= 500 ? 'Error interno' : err.message, ...(err.code ? { code: err.code } : {}) });
  });

  app.get('/api/whatsapp/bandeja', async (req) => listaBandeja(parse(z.object({ monton: z.enum(MONTONES).optional(), buscar, etiqueta: z.string().trim().max(30).optional() }), req.query)));

  app.get<{ Params: { id: string } }>('/api/whatsapp/bandeja/:id', async (req) => ({ ...detalleBandeja(req.params.id), mensajes: conArchivos(req.params.id, mensajesDe(req.params.id)) }));

  app.get<{ Params: { id: string } }>('/api/whatsapp/bandeja/:id/ficha', async (req) => fichaBandeja(req.params.id));

  app.post<{ Params: { id: string } }>('/api/whatsapp/bandeja/:id/leida', async (req) => {
    marcarLeida(req.params.id, parse(z.object({ leida: z.boolean() }).strict(), req.body).leida);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/whatsapp/bandeja/:id/estado', async (req) => {
    const { estado } = parse(z.object({ estado: z.enum(['resuelta', 'asistente', 'persona']) }).strict(), req.body);
    cambiarEstado(req.params.id, estado);
    audit(req, 'whatsapp_estado', conversacion(req.params.id, estado));
    return detalleBandeja(req.params.id);
  });

  app.put<{ Params: { id: string } }>('/api/whatsapp/bandeja/:id/mantener-abierta', async (req) => {
    const { activa } = parse(z.object({ activa: z.boolean() }).strict(), req.body);
    mantenerAbierta(req.params.id, activa);
    audit(req, 'whatsapp_mantener_abierta', conversacion(req.params.id, activa ? 'sí' : 'no'));
    return detalleBandeja(req.params.id);
  });

  app.put<{ Params: { id: string } }>('/api/whatsapp/bandeja/:id/etiquetas', async (req) => ({
    etiquetas: guardarEtiquetas(req.params.id, parse(z.object({ etiquetas: etiquetasSchema }).strict(), req.body).etiquetas),
  }));

  // El texto de una nota no va a la auditoría: habla de una persona.
  app.post<{ Params: { id: string } }>('/api/whatsapp/bandeja/:id/notas', async (req) => {
    const { texto } = parse(z.object({ texto: z.string().trim().min(1, 'Escribe la nota.').max(2000, 'La nota no puede pasar de 2.000 caracteres.') }).strict(), req.body);
    const nota = crearNota(req.params.id, texto, currentUser(req)!.email);
    audit(req, 'whatsapp_nota', conversacion(req.params.id));
    return { nota };
  });

  app.delete<{ Params: { id: string; notaId: string } }>('/api/whatsapp/bandeja/:id/notas/:notaId', async (req) => {
    borrarNota(req.params.id, req.params.notaId);
    audit(req, 'whatsapp_nota_eliminada', conversacion(req.params.id));
    return { ok: true };
  });

  // ---- imágenes, stickers y audios ----
  // Con el tipo que comprobó el servidor, para verlos en la conversación y sin que abran nada más.
  app.get<{ Params: { id: string; archivo: string } }>('/api/whatsapp/bandeja/:id/archivos/:archivo', async (req, reply) => {
    const { tipo, datos } = await leerArchivo(req.params.id, req.params.archivo);
    reply
      .header('content-security-policy', "default-src 'none'")
      .header('cross-origin-resource-policy', 'same-origin')
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', 'inline')
      .header('accept-ranges', 'bytes')
      .type(tipo);
    const tramo = leerTramo(req.headers.range, datos.length);
    if (tramo === null) return reply.send(datos);
    if (tramo === 'fuera') return reply.code(416).header('content-range', `bytes */${datos.length}`).send();
    return reply.code(206).header('content-range', `bytes ${tramo.desde}-${tramo.hasta}/${datos.length}`).send(datos.subarray(tramo.desde, tramo.hasta + 1));
  });

  app.delete<{ Params: { id: string; archivo: string } }>('/api/whatsapp/bandeja/:id/archivos/:archivo', async (req) => {
    borrarArchivo(req.params.id, req.params.archivo);
    audit(req, 'whatsapp_archivo_eliminado', conversacion(req.params.id));
    return { ok: true };
  });

  // ---- escribir primero a un cliente ----
  app.get('/api/whatsapp/mensajes-nuevos', async (req) => destinatarios(parse(z.object({ buscar }), req.query).buscar ?? ''));

  app.post('/api/whatsapp/mensajes-nuevos', async (req) => {
    const envio = parse(z.string({ error: (issue) => issue.input === undefined ? 'Falta el identificador del envío.' : undefined }).uuid('El identificador del envío no es válido.'), req.headers['idempotency-key']);
    // Ni un teléfono ni un texto: el número sale de la conversación y el texto, de la lista.
    const b = parse(z.object({ conversacionId: z.string().trim().min(1).max(80), plantilla: z.enum(CLAVES_PLANTILLA) }).strict(), req.body);
    const r = escribirPrimero({ ...b, envio });
    if (!r.repetido) audit(req, 'whatsapp_mensaje_nuevo', conversacion(b.conversacionId, b.plantilla));
    return { sale: r.sale };
  });

  // ---- ajustes ----
  app.get('/api/whatsapp/bandeja-ajustes', async () => ({ ajustes: leerAjustesBandeja(), respuestasRapidas: respuestasRapidas() }));

  app.put('/api/whatsapp/bandeja-ajustes', async (req) => {
    const b = parse(ajustesBandejaSchema.partial().strict(), req.body);
    const ajustes = guardarAjustesBandeja(b);
    audit(req, 'whatsapp_bandeja_ajustes', { type: 'whatsapp', id: 'bandeja', detail: Object.keys(b).join(', ') });
    return { ajustes };
  });

  app.put('/api/whatsapp/respuestas-rapidas', async (req) => {
    const lista = guardarRespuestasRapidas(parse(z.object({ respuestas: respuestasRapidasSchema }).strict(), req.body).respuestas);
    audit(req, 'whatsapp_respuestas_rapidas', { type: 'whatsapp', id: 'bandeja', detail: String(lista.length) });
    return { respuestasRapidas: lista };
  });
}
