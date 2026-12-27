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
  asignarMaqueta,
  cancelarAlta,
  anotarContenidosRecibidos,
  elegirPrimerosPasos,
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
  proponerDominios,
  huellaPorRevisar,
  marcarRevisada,
  reintentarAlta,
  vistaAdmin,
  vistaPortal,
  cambiarServidores,
  recibirCorreoAqui,
  dejarCorreo,
} from '../altaweb';
import { audit } from '../audit';
import { currentUser, requireAdmin, requireAuth } from '../auth';
import {
  ContenidoError,
  MAX_ENVIO_BYTES,
  MAX_FOTOS_ENVIO,
  MAX_FOTO_BYTES,
  MAX_TEXTO,
  contenidosDeAlta,
  contenidosDeCuenta,
  descargarContenido,
  eliminarContenido,
  subirContenidos,
  vistaContenido,
  vistaContenidos,
} from '../contenidos';
import { imagenesParaAlta } from '../imagenessolicitud';
import { portalAudit, portalClient, portalError, requirePortalOwner } from '../portalauth';
import { CONTRASENA_MAX, CONTRASENA_MIN, correoWebDe, crearContrasena, enlaceDispositivos } from '../altaactivar';
import { rateLimit } from '../ratelimit';
import { RegistradorError } from '../registrador';
import { avisarSinSesion } from '../sinsesion';

const nombreSchema = z.object({ nombre: z.string().trim().min(1).max(253) }).strict();
const buzonesSchema = z.object({ buzones: z.array(z.string().trim().min(1).max(320)).min(1).max(50), faltan: z.boolean().optional(), correo: z.enum(['si', 'no']).optional(), anadir: z.boolean().optional() }).strict();
const buzonSchema = z.object({ buzon: z.string().trim().min(3).max(320) }).strict();
const contrasenaSchema = buzonSchema.extend({ contrasena: z.string().min(CONTRASENA_MIN).max(CONTRASENA_MAX) });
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
const contenidosSchema = z
  .object({
    fotos: z
      .array(z.object({ nombre: z.string().max(300), datos: z.string().min(1).max(Math.ceil((MAX_FOTO_BYTES * 4) / 3) + 4).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict())
      .max(MAX_FOTOS_ENVIO),
    texto: z.string().max(MAX_TEXTO).optional(),
    declaracion: z.string().min(1).max(40),
  })
  .strict();
const dominioSchema = z.object({ dominio: z.string().trim().min(1).max(253) }).strict();
/** Sin `buzones` (una web anterior), el dominio se queda con el buzón por defecto. */
const elegirSchema = dominioSchema.extend({ buzones: buzonesSchema.shape.buzones.optional() });

function enviarError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof AltaError || err instanceof ContenidoError) return portalError(reply, err.status, err.code, err.message);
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

/** Un envío lleva hasta 30 MB, un tercio más en base64: menos que las demás acciones. */
function limiteSubir() {
  return rateLimit({
    max: 6,
    windowMs: 60_000,
    key: (req) => `alta-subir:${req.portalKey?.id ?? ''}:${(req.params as { token?: string }).token ?? ''}`,
    code: 'demasiadas_peticiones',
    message: 'Has hecho demasiados envíos seguidos. Espera un minuto.',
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
    const vista = vistaPortal(a);
    // Se van comprobando mientras lee la pregunta: así salen en cuanto dice que no tiene dominio.
    if (vista.puedeIndicarPropio && vista.puedePedirNuevo) void proponerDominios(a).catch(() => undefined);
    const activar = vista.activarCorreo;
    // Con la contraseña creada, la pantalla ofrece abrir el correo web.
    const correoWeb = activar && activar.buzones.every((b) => b.estado !== 'pendiente') ? await correoWebDe(a) : null;
    return { alta: { ...vista, activarCorreo: activar && { ...activar, correoWeb }, contenidos: vistaContenidos(a) } };
  });

  app.get(`${base}/propuestas`, { preHandler: limiteComprobar() }, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    reply.header('Cache-Control', 'no-store');
    try {
      return { propuestas: await proponerDominios(a) };
    } catch (err) {
      return enviarError(reply, err);
    }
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
    const body = elegirSchema.safeParse(req.body ?? {});
    if (!body.success) {
      return body.error.issues.every((i) => i.path[0] === 'buzones')
        ? portalError(reply, 400, 'buzones_invalidos', 'Escribe al menos una dirección, por ejemplo «info».')
        : portalError(reply, 400, 'dominio_invalido', 'Escribe un nombre terminado en .es o .com.');
    }
    try {
      const r = await elegirDominio(a, body.data.dominio, 'web', body.data.buzones);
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

  // Cambiar los servidores DNS en lugar de añadir los registros, y pasar después el correo (`altaservidores.ts`).
  for (const [ruta, hacer] of [['servidores', cambiarServidores], ['correo', recibirCorreoAqui], ['correo-fuera', dejarCorreo]] as const) {
    app.post(`${base}/${ruta}`, { preHandler: limiteAcciones() }, async (req, reply) => {
      const a = cargar((req.params as { token: string }).token, reply);
      if (!a) return reply;
      try {
        return { alta: vistaPortal(await hacer(a)) };
      } catch (err) {
        return enviarError(reply, err);
      }
    });
  }

  // La contraseña de un buzón del alta: ni se guarda ni se devuelve, y se crea una sola vez (`altaactivar.ts`).
  app.post(`${base}/contrasena`, { preHandler: limiteAcciones() }, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    const body = contrasenaSchema.safeParse(req.body ?? {});
    if (!body.success) return portalError(reply, 400, 'contrasena_invalida', `Escribe entre ${CONTRASENA_MIN} y ${CONTRASENA_MAX} caracteres.`);
    try {
      return { alta: vistaPortal(await crearContrasena(a, body.data.buzon, body.data.contrasena)) };
    } catch (err) {
      return enviarError(reply, err);
    }
  });

  app.post(`${base}/dispositivos`, { preHandler: limiteAcciones() }, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    const body = buzonSchema.safeParse(req.body ?? {});
    if (!body.success) return portalError(reply, 400, 'buzon_no_disponible', 'Este buzón no está disponible.');
    reply.header('Cache-Control', 'no-store');
    try {
      return { url: await enlaceDispositivos(a, body.data.buzon) };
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
      const { buzones, ...opciones } = body.data;
      const r = await indicarBuzones(a, buzones, opciones);
      return { alta: vistaPortal(r.alta), ...(r.presupuestoUrl ? { presupuestoUrl: r.presupuestoUrl } : {}) };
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

  // En `onRequest`, el límite: antes de recibir el envío.
  app.post(`${base}/contenidos`, { bodyLimit: Math.ceil((MAX_ENVIO_BYTES * 4) / 3) + 128 * 1024, onRequest: limiteSubir() }, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    const body = contenidosSchema.safeParse(req.body ?? {});
    if (!body.success) return portalError(reply, 400, 'contenidos_invalidos', 'Revisa los archivos y marca la casilla para enviarlos.');
    try {
      await subirContenidos(a, {
        fotos: body.data.fotos.map((f) => ({ nombre: f.nombre, datos: Buffer.from(f.datos, 'base64') })),
        texto: body.data.texto ?? '',
        declaracion: body.data.declaracion,
        ...portalClient(req),
      });
      return reply.code(201).send({ contenidos: vistaContenidos(a) });
    } catch (err) {
      return enviarError(reply, err);
    }
  });

  app.delete(`${base}/contenidos/:contenido`, { preHandler: limiteAcciones() }, async (req, reply) => {
    const { token, contenido } = req.params as { token: string; contenido: string };
    const a = cargar(token, reply);
    if (!a) return reply;
    try {
      eliminarContenido(contenidosDeAlta(a.id), contenido);
      return { contenidos: vistaContenidos(a) };
    } catch (err) {
      return enviarError(reply, err);
    }
  });

  // Desde el Área de clientes: el enlace del alta caduca antes que los archivos.
  app.get('/api/portal/accounts/:ws/contenidos', { preHandler: requirePortalOwner }, async (req) => ({
    archivos: contenidosDeCuenta(req.portalWorkspace!.id).map(vistaContenido),
  }));

  app.delete('/api/portal/accounts/:ws/contenidos/:contenido', { preHandler: requirePortalOwner }, async (req, reply) => {
    const ws = req.portalWorkspace!;
    try {
      eliminarContenido(contenidosDeCuenta(ws.id), (req.params as { contenido: string }).contenido);
      portalAudit(req, 'portal_contenido_eliminado', { type: 'workspace', id: ws.id });
      return { archivos: contenidosDeCuenta(ws.id).map(vistaContenido) };
    } catch (err) {
      return enviarError(reply, err);
    }
  });

  app.post(`${base}/nuevo`, { preHandler: limiteAcciones() }, async (req, reply) => {
    const a = cargar((req.params as { token: string }).token, reply);
    if (!a) return reply;
    const body = z.object({ extension: z.enum(EXTENSIONES_DOMINIO).optional(), dominio: linea(253).min(1).optional() }).safeParse(req.body ?? {});
    if (!body.success) return portalError(reply, 400, 'falta_extension', 'Elige si el dominio termina en .es o en .com.');
    try {
      const r = await pedirDominioNuevo(a, body.data.extension ?? null, body.data.dominio ?? null);
      return { alta: vistaPortal(r.alta), presupuestoUrl: r.presupuestoUrl };
    } catch (err) {
      return enviarError(reply, err);
    }
  });
}

// ---------- administración y panel de Nubimio ----------

const ESTADOS = ['esperando_dominio', 'esperando_pago_extra', 'registrando', 'esperando_dns', 'publicando', 'hecho', 'atencion', 'cancelada'] as const;

function errorAdmin(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof AltaError || err instanceof ContenidoError) return reply.code(err.status).send({ error: err.message, code: err.code });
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
    // La huella viaja con la ficha para que la marca de «revisada» valga para lo que se ha mirado.
    return { alta: { ...vistaAdmin(a, true), maquetaHuella: await huellaPorRevisar(a), contenidos: contenidosDeAlta(a.id).map(vistaContenido), imagenes: imagenesParaAlta(a.quote_id, a.workspace_id) } };
  });

  app.get('/api/altas-web/:id/contenidos/:contenido', async (req, reply) => {
    const { id, contenido } = req.params as { id: string; contenido: string };
    try {
      const { fila, datos } = await descargarContenido(id, contenido);
      // El panel pinta las miniaturas con `?vista=1`: se anota igual, con su nombre.
      const vista = (req.query as { vista?: string }).vista === '1' && fila.tipo !== 'text/plain';
      audit(req, vista ? 'alta_web_contenido_visto' : 'alta_web_contenido_descargado', { type: 'alta_web', id, detail: fila.id });
      return reply
        .header('Content-Disposition', `attachment; filename="${fila.nombre.replace(/[^A-Za-z0-9._-]/g, '-')}"`)
        .header('Cache-Control', 'no-store')
        .type(fila.tipo === 'text/plain' ? 'text/plain; charset=utf-8' : fila.tipo)
        .send(datos);
    } catch (err) {
      return errorAdmin(reply, err);
    }
  });

  // La marca quien hace la revisión completa; hasta entonces el alta no publica la web en el dominio del cliente.
  app.post('/api/altas-web/:id/revisada', async (req, reply) => {
    const body = z.object({ huella: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict().safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'La huella de la propuesta no es válida.', code: 'validation' });
    try {
      // `authActor` distingue a la persona de una clave de API que actúa en su nombre; en la ficha se dice así.
      const quien = (req.authActor ?? currentUser(req)!.email).replace(' · token:', ' · clave de API ');
      const a = await marcarRevisada((req.params as { id: string }).id, quien, body.data.huella);
      audit(req, 'alta_web_revisada', { type: 'alta_web', id: a.id, detail: a.negocio });
      return { alta: vistaAdmin(a, true) };
    } catch (err) {
      return errorAdmin(reply, err);
    }
  });

  // El presupuesto aceptado no se edita: la maqueta que falta o está mal se pone aquí, antes de publicar.
  app.post('/api/altas-web/:id/maqueta', async (req, reply) => {
    const body = z.object({ slug: z.string().trim().min(1).max(63).regex(/^[a-z0-9-]+$/) }).strict().safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'Escribe la maqueta con minúsculas, cifras y guiones, por ejemplo «panaderia-ruiz».', code: 'validation' });
    try {
      const id = (req.params as { id: string }).id;
      const previa = getAlta(id);
      const antes = previa?.propuesta_slug ?? null;
      const quien = (req.authActor ?? currentUser(req)!.email).replace(' · token:', ' · clave de API ');
      const a = await asignarMaqueta(id, body.data.slug, quien);
      if (antes !== a.propuesta_slug || previa?.estado !== a.estado) {
        audit(req, 'alta_web_maqueta', { type: 'alta_web', id: a.id, detail: `${a.negocio}: ${antes ?? 'sin maqueta'} → ${a.propuesta_slug}` });
        avisarSinSesion(req, 'Cambiada la maqueta de un alta', `${a.negocio}: ${antes ?? 'sin maqueta'} → ${a.propuesta_slug}`);
      }
      return { alta: vistaAdmin(a, true) };
    } catch (err) {
      return errorAdmin(reply, err);
    }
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

  // Las fotografías llegaron por correo o por WhatsApp: al cliente no se le vuelven a pedir.
  app.post('/api/altas-web/:id/contenidos-recibidos', async (req, reply) => {
    const body = z.object({ donde: z.string().max(200).transform((t) => t.replace(/[\s\p{Cc}]+/gu, ' ').trim()) }).strict().safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'Indica dónde están las fotografías, en 200 caracteres como máximo.', code: 'validation' });
    try {
      const a = anotarContenidosRecibidos((req.params as { id: string }).id, body.data.donde);
      audit(req, 'alta_web_contenidos_recibidos', { type: 'alta_web', id: a.id, detail: body.data.donde ? 'constan' : 'retirado' });
      return { alta: vistaAdmin(a, true) };
    } catch (err) {
      return errorAdmin(reply, err);
    }
  });

  app.post('/api/altas-web/:id/primeros-pasos', async (req, reply) => {
    const body = z.object({ enviar: z.boolean() }).strict().safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'Indica si se envía el correo.', code: 'validation' });
    try {
      const a = elegirPrimerosPasos((req.params as { id: string }).id, body.data.enviar);
      audit(req, 'alta_web_primeros_pasos', { type: 'alta_web', id: a.id, detail: body.data.enviar ? 'se enviará' : 'no se enviará' });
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
