/**
 * Rutas del alta automática de la web (`altaweb.ts`).
 *
 * - Portal (`altaPortalRoutes`, dentro de `/api/portal/*`: clave `skp_` de la
 *   web pública + el token del enlace del cliente en la ruta). Es lo que pinta
 *   `/dominio/<token>` en la web. Nada de lo que devuelve es interno: ni ids de
 *   Mailway, ni costes, ni errores de los proveedores.
 * - Administración (`altaWebRoutes`): administrador, y la clave de gestión del
 *   panel de Nubimio para las rutas de `RUTAS_GESTION`. Ninguna devuelve un
 *   secreto: el código de traslado va por correo al titular.
 */
import { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { EXTENSIONES_DOMINIO } from '../provision';
import {
  AltaError,
  AltaRow,
  cancelarAlta,
  completarTitular,
  comprobarNombre,
  confirmarAviso,
  elegirDominio,
  enviarCodigoTraslado,
  getAlta,
  getAltaPorToken,
  indicarBuzones,
  indicarDominioPropio,
  listAltas,
  pedirDominioNuevo,
  reintentarAlta,
  vistaAdmin,
  vistaPortal,
} from '../altaweb';
import { audit } from '../audit';
import { requireAdmin, requireAuth } from '../auth';
import { portalError } from '../portalauth';
import { rateLimit } from '../ratelimit';
import { RegistradorError } from '../registrador';

const nombreSchema = z.object({ nombre: z.string().trim().min(1).max(253) }).strict();
const buzonesSchema = z.object({ buzones: z.array(z.string().trim().min(1).max(320)).min(1).max(50), faltan: z.boolean().optional() }).strict();
const linea = (max: number) => z.string().trim().max(max);
const avisoSchema = z
  .object({
    domicilio: linea(300).min(5),
    registrales: linea(300).optional(),
    sinRegistro: z.boolean().optional(),
    // Las dos preguntas van siempre: quien no contesta no ha revisado si le hace falta.
    autorizada: z.boolean(),
    autorizacion: z.object({ datos: linea(300).min(2), organo: linea(160).min(2) }).strict().optional(),
    regulada: z.boolean(),
    profesion: z
      .object({
        titulo: linea(160).min(2),
        normas: z.string().trim().max(300).url().regex(/^https?:/i),
        // Null: su profesión no exige colegiación.
        colegiado: z.object({ colegio: linea(160).min(2), numero: linea(60).min(1) }).strict().nullable(),
        homologacion: linea(300).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((b) => !(b.sinRegistro && b.registrales))
  .refine((b) => b.regulada === !!b.profesion && b.autorizada === !!b.autorizacion);
const titularSchema = z
  .object({ telefono: linea(40).optional(), direccion: linea(250).optional(), codigoPostal: linea(10).optional(), ciudad: linea(100).optional() })
  .strict();
const dominioSchema = z.object({ dominio: z.string().trim().min(1).max(253) }).strict();

function enviarError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof AltaError) return portalError(reply, err.status, err.code, err.message);
  if (err instanceof RegistradorError) {
    if (err.code === 'no_configurado') return portalError(reply, 503, 'registrador_no_configurado', 'Ahora mismo no se pueden comprobar dominios. Inténtalo más tarde.');
    return portalError(reply, 502, 'registrador', 'No se ha podido consultar el registro de dominios. Inténtalo más tarde.');
  }
  throw err;
}

// ---------- portal ----------

/** Freno por alta y por clave: cada «comprobar» sale a la API del registrador. */
function limiteComprobar() {
  return rateLimit({
    max: 20,
    windowMs: 60_000,
    key: (req) => `alta:${req.portalKey?.id ?? ''}:${(req.params as { token?: string }).token ?? ''}`,
    code: 'demasiadas_peticiones',
    message: 'Has hecho demasiadas comprobaciones seguidas. Espera un minuto.',
  });
}

function limiteAcciones() {
  return rateLimit({
    max: 10,
    windowMs: 60_000,
    key: (req) => `alta-accion:${req.portalKey?.id ?? ''}:${(req.params as { token?: string }).token ?? ''}`,
    code: 'demasiadas_peticiones',
    message: 'Has hecho demasiadas peticiones seguidas. Espera un minuto.',
  });
}

function cargar(token: string, reply: FastifyReply): AltaRow | null {
  const a = getAltaPorToken(token);
  if (!a) {
    portalError(reply, 404, 'not_found', 'El enlace no es válido.');
    return null;
  }
  return a;
}

export async function altaPortalRoutes(app: FastifyInstance): Promise<void> {
  const base = '/api/portal/altas/:token';

  app.get(base, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    reply.header('Cache-Control', 'no-store');
    return { alta: vistaPortal(a) };
  });

  app.post(`${base}/comprobar`, { preHandler: limiteComprobar() }, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    const body = nombreSchema.safeParse(req.body ?? {});
    if (!body.success) return portalError(reply, 400, 'dominio_invalido', 'Escribe un nombre terminado en .es o .com.');
    try {
      return await comprobarNombre(a, body.data.nombre);
    } catch (err) {
      return enviarError(reply, err);
    }
  });

  app.post(`${base}/elegir`, { preHandler: limiteAcciones() }, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    const body = dominioSchema.safeParse(req.body ?? {});
    if (!body.success) return portalError(reply, 400, 'dominio_invalido', 'Escribe un nombre terminado en .es o .com.');
    try {
      const r = await elegirDominio(a, body.data.dominio, 'web');
      return { alta: vistaPortal(r.alta), ...(r.presupuestoUrl ? { presupuestoUrl: r.presupuestoUrl } : {}) };
    } catch (err) {
      return enviarError(reply, err);
    }
  });

  app.post(`${base}/titular`, { preHandler: limiteAcciones() }, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    const body = titularSchema.safeParse(req.body ?? {});
    if (!body.success) return portalError(reply, 400, 'titular_invalido', 'Revisa los datos del titular.');
    try {
      return { alta: vistaPortal(await completarTitular(a, body.data)) };
    } catch (err) {
      return enviarError(reply, err);
    }
  });

  app.post(`${base}/propio`, { preHandler: limiteAcciones() }, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    const body = dominioSchema.safeParse(req.body ?? {});
    if (!body.success) return portalError(reply, 400, 'dominio_invalido', 'Escribe tu dominio, por ejemplo «tunegocio.es».');
    try {
      return { alta: vistaPortal(await indicarDominioPropio(a, body.data.dominio)) };
    } catch (err) {
      return enviarError(reply, err);
    }
  });

  app.post(`${base}/buzones`, { preHandler: limiteAcciones() }, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    const body = buzonesSchema.safeParse(req.body ?? {});
    if (!body.success) return portalError(reply, 400, 'buzones_invalidos', 'Escribe al menos una dirección, por ejemplo «info».');
    try {
      return { alta: vistaPortal(await indicarBuzones(a, body.data.buzones, !!body.data.faltan)) };
    } catch (err) {
      return enviarError(reply, err);
    }
  });

  app.post(`${base}/aviso`, { preHandler: limiteAcciones() }, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    const body = avisoSchema.safeParse(req.body ?? {});
    if (!body.success) return portalError(reply, 400, 'aviso_invalido', 'Revisa el domicilio, si tu actividad necesita autorización administrativa y si tu profesión está regulada, con todos sus datos.');
    const { domicilio, registrales, sinRegistro, autorizacion = null, profesion } = body.data;
    try {
      return { alta: vistaPortal(await confirmarAviso(a, { domicilio, registrales, sinRegistro, autorizacion, profesion: profesion ? { ...profesion, homologacion: profesion.homologacion ?? '' } : null })) };
    } catch (err) {
      return enviarError(reply, err);
    }
  });

  app.post(`${base}/nuevo`, { preHandler: limiteAcciones() }, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    const body = z.object({ extension: z.enum(EXTENSIONES_DOMINIO).optional() }).safeParse(req.body ?? {});
    if (!body.success) return portalError(reply, 400, 'falta_extension', 'Elige si el dominio termina en .es o en .com.');
    try {
      const r = await pedirDominioNuevo(a, body.data.extension ?? null);
      return { alta: vistaPortal(r.alta), presupuestoUrl: r.presupuestoUrl };
    } catch (err) {
      return enviarError(reply, err);
    }
  });
}

// ---------- administración y panel de Nubimio ----------

const ESTADOS = ['esperando_dominio', 'esperando_pago_extra', 'registrando', 'esperando_dns', 'publicando', 'hecho', 'atencion', 'cancelada'] as const;

function errorAdmin(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof AltaError) return reply.code(err.status).send({ error: err.message, code: err.code });
  if (err instanceof RegistradorError) return reply.code(502).send({ error: err.message, code: `registrador_${err.code}` });
  throw err;
}

export async function altaWebRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireAdmin);

  app.get('/api/altas-web', async (req, reply) => {
    const qs = z
      .object({
        estado: z.enum(ESTADOS).optional().or(z.literal('').transform(() => undefined)),
        q: z.string().trim().max(120).optional(),
        workspaceId: z.string().trim().max(60).optional(),
      })
      .safeParse(req.query ?? {});
    if (!qs.success) return reply.code(400).send({ error: 'Filtro no válido.', code: 'validation' });
    return { altas: listAltas(qs.data).map((a) => vistaAdmin(a)) };
  });

  app.get('/api/altas-web/:id', async (req, reply) => {
    const a = getAlta((req.params as { id: string }).id);
    if (!a) return reply.code(404).send({ error: 'El alta no existe.', code: 'not_found' });
    return { alta: vistaAdmin(a, true) };
  });

  app.post('/api/altas-web/:id/reintentar', async (req, reply) => {
    try {
      const a = await reintentarAlta((req.params as { id: string }).id);
      audit(req, 'alta_web_reintentar', { type: 'alta_web', id: a.id, detail: a.negocio });
      return { alta: vistaAdmin(a, true) };
    } catch (err) {
      return errorAdmin(reply, err);
    }
  });

  app.post('/api/altas-web/:id/cancelar', async (req, reply) => {
    try {
      const a = cancelarAlta((req.params as { id: string }).id);
      audit(req, 'alta_web_cancelar', { type: 'alta_web', id: a.id, detail: a.negocio });
      return { alta: vistaAdmin(a, true) };
    } catch (err) {
      return errorAdmin(reply, err);
    }
  });

  app.post('/api/altas-web/:id/codigo-traslado', async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id;
      const r = await enviarCodigoTraslado(id);
      audit(req, 'alta_web_codigo_traslado', { type: 'alta_web', id, detail: r.motivo });
      return r;
    } catch (err) {
      return errorAdmin(reply, err);
    }
  });
}
