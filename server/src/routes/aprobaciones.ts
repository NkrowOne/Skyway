/**
 * «Por aprobar» (`aprobaciones.ts`): `/api/aprobaciones*`, solo para la
 * administración. Preparar, ver y retirar admiten el token `sky_`; aprobar y
 * rechazar exigen la sesión del navegador. La clave `skg_` no abre ninguna.
 */
import { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AprobacionError, PeticionAprobada, aprobar, crearAprobacion, descartarAprobacion, huellaDe, leerAprobacion, listarAprobaciones } from '../aprobaciones';
import { ACCIONES, prepararAccion } from '../aprobacionesacciones';
import { audit } from '../audit';
import { currentUser, requireAdminSinGestion, requireSession } from '../auth';
import { conToken } from '../sinsesion';

const crearSchema = z.object({ accion: z.string().max(60), datos: z.unknown().optional(), nota: z.string().trim().max(500).default('') }).strict();
const aprobarSchema = z.object({ huella: z.string().regex(/^[0-9a-f]{64}$/, 'Falta la huella de lo que se ha revisado.') }).strict();
type ConId = { Params: { id: string } };

function valida<T extends z.ZodTypeAny>(schema: T, dato: unknown): z.output<T> {
  const r = schema.safeParse(dato ?? {});
  if (!r.success) throw new AprobacionError(400, 'validation', r.error.issues[0]?.message ?? 'Revisa los datos.');
  return r.data;
}

const quien = (req: FastifyRequest): string => {
  const persona = currentUser(req)!.email;
  return req.authActor ?? persona;
};

/** Cabeceras de la petición de quien aprueba que hacen falta para que la ruta lo reconozca. Nunca `Authorization`. */
const CABECERAS = ['cookie', 'host', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'user-agent'];

/** Hace la petición aprobada dentro de Skyway, como la persona que la aprueba. */
async function ejecutarComo(req: FastifyRequest, p: PeticionAprobada): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
  for (const c of CABECERAS) {
    const v = req.headers[c];
    if (typeof v === 'string') headers[c] = v;
  }
  const r = await req.server.inject({ method: p.method, url: p.url, headers, remoteAddress: req.socket.remoteAddress, payload: p.body });
  let body: unknown = null;
  try {
    body = r.json();
  } catch {
    /* sin cuerpo JSON: basta el estado */
  }
  return { status: r.statusCode, body };
}

export async function aprobacionesRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAdminSinGestion);
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AprobacionError) return reply.code(err.status).send({ error: err.message, code: err.code });
    throw err;
  });
  const anotar = (req: FastifyRequest, accion: string, a: { id: string; titulo: string }, nota = ''): void =>
    audit(req, accion, { type: 'approval', id: a.id, detail: `${a.titulo}${nota}` });

  app.get('/api/aprobaciones', async () => ({ ...listarAprobaciones(), acciones: Object.entries(ACCIONES).map(([accion, a]) => ({ accion, nombre: a.nombre })) }));

  app.post('/api/aprobaciones', async (req, reply) => {
    const { accion, datos, nota } = valida(crearSchema, req.body);
    const a = crearAprobacion({ accion, nota, ...(await prepararAccion(accion, datos)) }, quien(req));
    anotar(req, 'approval_requested', a);
    return reply.code(201).send(a);
  });

  // La ficha se calcula al abrirla. Si ya no es la que se preparó, se dice y no se puede aprobar.
  app.get<ConId>('/api/aprobaciones/:id', async (req) => {
    const { datos, huella, ...a } = leerAprobacion(req.params.id);
    if (a.estado !== 'pendiente') return { ...a, ficha: null, huella: null, motivo: null };
    try {
      const { preparada } = await prepararAccion(a.accion, datos);
      const igual = huellaDe(a.accion, preparada) === huella;
      return { ...a, ficha: preparada.ficha, huella: igual ? huella : null, motivo: igual ? null : 'Los datos han cambiado desde que se preparó. Hay que prepararla de nuevo.' };
    } catch (err) {
      if (!(err instanceof AprobacionError)) throw err;
      return { ...a, ficha: null, huella: null, motivo: err.message };
    }
  });

  app.post<ConId>('/api/aprobaciones/:id/aprobar', { preHandler: requireSession }, async (req) => {
    const { huella } = valida(aprobarSchema, req.body);
    const a = leerAprobacion(req.params.id);
    if (a.estado !== 'pendiente') {
      throw a.estado === 'caducada'
        ? new AprobacionError(410, 'expired', 'Esta solicitud ha caducado. Hay que prepararla de nuevo.')
        : new AprobacionError(409, 'already_decided', 'Esta solicitud ya no está pendiente.');
    }
    const { preparada } = await prepararAccion(a.accion, a.datos);
    const r = await aprobar(a.id, huella, preparada, quien(req), (p) => ejecutarComo(req, p));
    anotar(req, 'approval_granted', r, r.estado === 'hecha' ? '' : ' · no completada');
    return r;
  });

  app.post<ConId>('/api/aprobaciones/:id/rechazar', { preHandler: requireSession }, async (req) => {
    const a = descartarAprobacion(req.params.id, 'rechazada', quien(req));
    anotar(req, 'approval_rejected', a);
    return a;
  });

  /** Quien la preparó se ha equivocado. Con la sesión de una persona es un rechazo. */
  app.delete<ConId>('/api/aprobaciones/:id', async (req) => {
    const a = descartarAprobacion(req.params.id, conToken(req) ? 'retirada' : 'rechazada', quien(req));
    anotar(req, conToken(req) ? 'approval_withdrawn' : 'approval_rejected', a);
    return a;
  });
}
