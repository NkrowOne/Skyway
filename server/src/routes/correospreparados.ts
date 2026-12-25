/**
 * Correos preparados (`correospreparados.ts`): `/api/mail/preparados*`, solo para
 * la administración. Preparar, ver y descartar admiten el token `sky_`; enviar
 * exige la sesión del navegador. La clave `skg_` no abre ninguna.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { currentUser, requireAdminSinGestion, requireSession } from '../auth';
import {
  CorreoPreparadoError,
  CorreoPreparadoVista,
  MAX_PDF_CORREO_BYTES,
  descartarCorreoPreparado,
  enviarCorreoPreparado,
  listarCorreosPreparados,
  pdfDeCorreoPreparado,
  prepararCorreo,
  verCorreoPreparado,
} from '../correospreparados';

const MAX_BASE64 = Math.ceil((MAX_PDF_CORREO_BYTES * 4) / 3) + 4;
export const MAX_CUERPO_CORREO = MAX_BASE64 + 256 * 1024;
const linea = (max: number) => z.string().trim().max(max).regex(/^[^\r\n\0]*$/, 'El texto no puede incluir saltos de línea.');

const prepararSchema = z
  .object({
    para: linea(200).pipe(z.string().email('La dirección de destino no es válida.')),
    asunto: linea(200).pipe(z.string().min(1, 'Indica el asunto.')),
    etiqueta: linea(40).default(''),
    resumen: linea(200).default(''),
    titulo: linea(200).pipe(z.string().min(1, 'Indica el título.')),
    parrafos: z.array(z.string().trim().min(1).max(5000)).min(1, 'Escribe el texto del correo.').max(30),
    sinFirma: z.boolean().default(false),
    pieBreve: z.boolean().default(false),
    adjunto: z
      .object({
        nombre: linea(120).pipe(z.string().regex(/^[^/\\"<>:|?*]+\.pdf$/i, 'El nombre del adjunto debe acabar en .pdf.')),
        contenido: z
          .string()
          .max(MAX_BASE64, `El PDF no puede superar los ${MAX_PDF_CORREO_BYTES / 1024 / 1024} MB.`)
          .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'El adjunto no es un PDF válido.'),
      })
      .strict()
      .optional(),
  })
  .strict();
const enviarSchema = z.object({ huella: z.string().regex(/^[0-9a-f]{64}$/, 'Indica la huella del correo.') }).strict();
type ConId = { Params: { id: string } };

function valida<T extends z.ZodTypeAny>(schema: T, dato: unknown): z.output<T> {
  const r = schema.safeParse(dato ?? {});
  if (!r.success) throw new CorreoPreparadoError(400, 'validation', r.error.issues[0]?.message ?? 'Revisa los datos del correo.');
  return r.data;
}

/** Sin el contenido ni la dirección: el identificador y el principio de la huella bastan para seguirlo. */
const anotar = (req: FastifyRequest, accion: string, c: { id: string; huella: string }, nota = ''): void =>
  audit(req, accion, { type: 'email', id: c.id, detail: `huella ${c.huella.slice(0, 12)}${nota}` });

/**
 * Prepara el correo que trae la petición, lo pida un administrador o la clave de los
 * agentes (`routes/agentes.ts`). `admite` puede rechazar el destinatario antes de guardarlo.
 */
export async function prepararDesde(req: FastifyRequest, autor: string, admite: (para: string) => void = () => undefined): Promise<CorreoPreparadoVista> {
  const { para, adjunto, ...contenido } = valida(prepararSchema, req.body);
  admite(para);
  const c = await prepararCorreo({ para, contenido, pdf: adjunto ? { nombre: adjunto.nombre, datos: Buffer.from(adjunto.contenido, 'base64') } : null }, autor);
  anotar(req, 'mail_draft_created', c);
  return c;
}

export async function correosPreparadosRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAdminSinGestion);
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof CorreoPreparadoError) return reply.code(err.status).send({ error: err.message, code: err.code });
    throw err;
  });
  const autor = (req: FastifyRequest): string => currentUser(req)!.id;

  app.get('/api/mail/preparados', async () => ({ items: listarCorreosPreparados() }));

  app.post('/api/mail/preparados', { bodyLimit: MAX_CUERPO_CORREO }, async (req, reply) => reply.code(201).send(await prepararDesde(req, autor(req))));

  app.get<ConId>('/api/mail/preparados/:id', async (req) => verCorreoPreparado(req.params.id));

  app.get<ConId>('/api/mail/preparados/:id/pdf', async (req, reply: FastifyReply) => {
    const { nombre, datos } = await pdfDeCorreoPreparado(req.params.id);
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `attachment; filename="adjunto.pdf"; filename*=UTF-8''${encodeURIComponent(nombre)}`)
      .send(datos);
  });

  app.post<ConId>('/api/mail/preparados/:id/enviar', { preHandler: requireSession }, async (req) => {
    const { huella } = valida(enviarSchema, req.body);
    const c = await enviarCorreoPreparado(req.params.id, huella, autor(req));
    anotar(req, 'mail_draft_sent', c, c.estado === 'enviado' ? '' : ' · fallido');
    return c;
  });

  app.delete<ConId>('/api/mail/preparados/:id', async (req) => {
    const c = descartarCorreoPreparado(req.params.id);
    anotar(req, 'mail_draft_discarded', c);
    return c;
  });
}
