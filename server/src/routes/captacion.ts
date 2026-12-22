/**
 * Captación: las oportunidades y las bajas de la herramienta de prospección
 * de Nubimio. El modelo de seguridad de su clave está en `captacionauth.ts`.
 *
 * - `/api/captacion/*`: la herramienta, con su clave `skc_`, o un
 *   administrador (sesión o token). Solo crear, cambiar y leer oportunidades,
 *   registrar una baja y preguntar si algo está de baja.
 * - `/api/captacion/respuestas`: lo que contestan los negocios y los clientes,
 *   leído del buzón. Solo con una clave que tenga ese permiso.
 * - `/api/captacion-admin/*`: el embudo y el presupuesto de una oportunidad
 *   (también desde el panel de Nubimio, con su clave `skg_`), y las claves y los
 *   buzones desde el panel de Skyway, que se cambian solo con la sesión del
 *   navegador.
 *
 * Una baja es definitiva: no hay ruta para quitarla ni para listarlas, y una
 * oportunidad de baja solo puede quedar «descartada».
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { currentUser, requireAdmin, requireSession } from '../auth';
import {
  CAPTACION_DIAS_DEFECTO,
  CAPTACION_DIAS_MAX,
  actorCaptacion,
  generateCaptacionKey,
  hashCaptacion,
} from '../captacionauth';
import { motivosDeBaja, normalizarCorreo, normalizarDominio, registrarBaja } from '../captacionbajas';
import { MAX_BUZONES, crearPresupuestoDeOportunidad, embudoCaptacion } from '../captacioncircuito';
import { USOS_BUZON, atenderRespuesta, conectarBuzon, listarRespuestas, quitarBuzon, vistaBuzones, type UsoBuzon } from '../captacionrespuestas';
import {
  CaptacionKeyRow,
  CaptacionOportunidadRow,
  getCaptacionKey,
  getCaptacionOportunidad,
  getCaptacionOportunidadPorFuente,
  guardarCaptacionOportunidad,
  insertCaptacionKey,
  listCaptacionKeys,
  listCaptacionOportunidades,
  marcarCaptacionRespondio,
  revokeCaptacionKey,
} from '../db';
import { rateLimit } from '../ratelimit';
import { RespuestasError } from '../respuestascorreo';
import { ConexionRespuestasError } from '../respuestasmailway';
import { negocioErrorHandler, parseBody } from './quotes';

/** Los estados de la herramienta (`herramientas/prospeccion/tipos.ts` de Nubimio). */
export const ESTADOS_CAPTACION = ['nueva', 'maqueta', 'presentada', 'aceptada', 'rechazada', 'descartada'] as const;

/** Tope de la ficha: la auditoría de una portada con sus textos cabe de sobra. */
const MAX_DATOS_BYTES = 256 * 1024;
const MAX_CLAVES_VIVAS = 3;
const DIA_MS = 86_400_000;

/** Como el `crearSlug` de la herramienta: a-z, 0-9 y guiones, hasta 40. */
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

const usoSchema = z.enum(USOS_BUZON as [UsoBuzon, ...UsoBuzon[]]);
const correo = z.string().trim().min(3).max(254);
const dominio = z.string().trim().min(1).max(300);
const listaCorreos = z.array(correo).max(20).optional();
const listaDominios = z.array(dominio).max(20).optional();

function vista(o: CaptacionOportunidadRow) {
  return {
    slug: o.slug,
    idFuente: o.id_fuente,
    nombre: o.nombre,
    estado: o.estado,
    noContactar: o.no_contactar === 1,
    datos: JSON.parse(o.datos) as unknown,
    creada: new Date(o.created_at).toISOString(),
    actualizada: new Date(o.updated_at).toISOString(),
    presentada: o.presentada_at ? new Date(o.presentada_at).toISOString() : null,
    respondio: o.respondio_at ? new Date(o.respondio_at).toISOString() : null,
  };
}

function vistaClave(k: CaptacionKeyRow) {
  const estado = k.revoked_at ? 'revoked' : k.expires_at <= Date.now() ? 'expired' : 'active';
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    status: estado as 'active' | 'expired' | 'revoked',
    createdAt: k.created_at,
    expiresAt: k.expires_at,
    lastUsedAt: k.last_used_at,
    readsReplies: k.lee_respuestas === 1,
  };
}

/** La clave de la herramienta o un administrador; la clave ya pasó por la lista cerrada en `app.ts`. */
async function captacionOAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (req.captacion) return;
  return requireAdmin(req, reply);
}

/** Leer un buzón es un permiso aparte de la clave: las demás no lo tienen. */
async function puedeLeerRespuestas(req: FastifyRequest, reply: FastifyReply) {
  if (req.captacion && req.captacion.lee_respuestas !== 1) {
    return reply.code(403).send({ error: 'Esta clave de captación no puede leer las respuestas.', code: 'captacion_sin_permiso' });
  }
}

/** Auditoría con quién actuó: la clave de la herramienta o la persona. */
function anotar(req: FastifyRequest, accion: string, target: { type: string; id: string; detail?: string }) {
  const key = req.captacion;
  audit(req, accion, target, key ? actorCaptacion(key) : undefined);
}

export async function captacionRoutes(app: FastifyInstance): Promise<void> {
  // ---- Herramienta de prospección (clave skc_) o administración ----
  app.register(async (api) => {
    api.addHook('preHandler', captacionOAdmin);

    api.get('/api/captacion/oportunidades', async (req, reply) => {
      const q = z.object({ estado: z.enum(ESTADOS_CAPTACION).optional() }).safeParse(req.query ?? {});
      if (!q.success) return reply.code(400).send({ error: 'El estado no es válido.', code: 'validation' });
      return { oportunidades: listCaptacionOportunidades(q.data.estado).map(vista) };
    });

    api.get('/api/captacion/oportunidades/:slug', async (req, reply) => {
      const { slug } = req.params as { slug: string };
      const o = getCaptacionOportunidad(slug);
      if (!o) return reply.code(404).send({ error: 'No existe esa oportunidad.', code: 'not_found' });
      return { oportunidad: vista(o) };
    });

    api.put('/api/captacion/oportunidades/:slug', async (req, reply) => {
      const { slug } = req.params as { slug: string };
      if (!SLUG_RE.test(slug)) return reply.code(400).send({ error: 'El identificador de la oportunidad no es válido.', code: 'validation' });
      const parsed = z
        .object({
          idFuente: z.string().trim().min(1).max(200).nullable().optional(),
          nombre: z.string().trim().min(1, 'Indica el nombre del negocio.').max(200),
          estado: z.enum(ESTADOS_CAPTACION),
          datos: z.record(z.unknown()),
          // Los contactos de la ficha (`datos` es opaco para Skyway): si alguno
          // ya está de baja, la oportunidad nace o queda como «no contactar».
          correos: listaCorreos,
          dominios: listaDominios,
        })
        .safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
      const datos = JSON.stringify(parsed.data.datos);
      if (Buffer.byteLength(datos) > MAX_DATOS_BYTES) {
        return reply.code(413).send({ error: 'La ficha de la oportunidad es demasiado grande.', code: 'too_large' });
      }
      const idFuente = parsed.data.idFuente ?? null;
      if (idFuente) {
        const otra = getCaptacionOportunidadPorFuente(idFuente);
        if (otra && otra.slug !== slug) {
          return reply.code(409).send({ error: `Ese negocio ya está guardado como «${otra.slug}».`, code: 'id_fuente_duplicado' });
        }
      }
      const actual = getCaptacionOportunidad(slug);
      // Quien pidió la baja no vuelve a ninguna fase de contacto.
      if (actual?.no_contactar && parsed.data.estado !== 'descartada') {
        return reply.code(409).send({ error: 'Ese negocio ha pedido la baja: solo puede quedar descartado.', code: 'baja' });
      }
      const yaDeBaja = motivosDeBaja(parsed.data.correos ?? [], parsed.data.dominios ?? []).size > 0;
      const { row, creada } = guardarCaptacionOportunidad({
        slug,
        id_fuente: idFuente,
        nombre: parsed.data.nombre,
        estado: yaDeBaja ? 'descartada' : parsed.data.estado,
        datos,
        no_contactar: yaDeBaja,
      });
      if (creada || actual?.estado !== row.estado) {
        anotar(req, creada ? 'captacion_oportunidad_creada' : 'captacion_oportunidad_estado', {
          type: 'captacion_oportunidad',
          id: slug,
          detail: row.estado,
        });
      }
      return reply.code(creada ? 201 : 200).send({ oportunidad: vista(row), creada });
    });

    api.post('/api/captacion/bajas', async (req, reply) => {
      const parsed = z
        .object({
          slug: z.string().trim().max(40).optional(),
          correos: listaCorreos,
          dominios: listaDominios,
          motivo: z.string().trim().max(200).optional(),
        })
        .safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
      const { slug } = parsed.data;
      const correos = (parsed.data.correos ?? []).map(normalizarCorreo);
      const dominios = (parsed.data.dominios ?? []).map(normalizarDominio);
      if (correos.includes(null) || dominios.includes(null)) {
        return reply.code(400).send({ error: 'Algún correo o dominio no es válido.', code: 'validation' });
      }
      if (!slug && correos.length === 0 && dominios.length === 0) {
        return reply.code(400).send({ error: 'Indica la oportunidad, un correo o un dominio.', code: 'validation' });
      }
      if (slug && !getCaptacionOportunidad(slug)) return reply.code(404).send({ error: 'No existe esa oportunidad.', code: 'not_found' });
      const registradas = registrarBaja({ slug, correos: correos as string[], dominios: dominios as string[] });
      // Ni correos ni dominios en la auditoría: solo cuántos y de qué oportunidad.
      anotar(req, 'captacion_baja', {
        type: 'captacion_baja',
        id: slug ?? '-',
        detail: `${correos.length} correo(s), ${dominios.length} dominio(s)${parsed.data.motivo ? ` · ${parsed.data.motivo}` : ''}`,
      });
      return { registradas };
    });

    // POST y no GET: los correos no deben quedar en la URL ni en los registros.
    api.post('/api/captacion/bajas/consulta', async (req, reply) => {
      const parsed = z
        .object({ slug: z.string().trim().max(40).optional(), correos: listaCorreos, dominios: listaDominios })
        .safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
      const motivos = new Set<'oportunidad' | 'correo' | 'dominio'>();
      if (parsed.data.slug && getCaptacionOportunidad(parsed.data.slug)?.no_contactar) motivos.add('oportunidad');
      for (const m of motivosDeBaja(parsed.data.correos ?? [], parsed.data.dominios ?? [])) motivos.add(m);
      return { deBaja: motivos.size > 0, motivos: [...motivos] };
    });
  });

  // ---- Respuestas de los buzones de captación y soporte ----
  app.register(async (api) => {
    api.addHook('preHandler', captacionOAdmin);
    api.addHook('preHandler', puedeLeerRespuestas);

    api.get('/api/captacion/respuestas', async (req, reply) => {
      const q = z
        .object({ todas: z.enum(['0', '1']).optional(), slug: z.string().regex(SLUG_RE).optional() })
        .safeParse(req.query ?? {});
      if (!q.success) return reply.code(400).send({ error: 'Los filtros no son válidos.', code: 'validation' });
      reply.header('Cache-Control', 'no-store');
      try {
        return await listarRespuestas({ pendientes: q.data.todas !== '1', slug: q.data.slug });
      } catch (err) {
        if (!(err instanceof RespuestasError)) throw err;
        return reply.code(502).send({ error: err.message, code: 'buzon' });
      }
    });

    api.post('/api/captacion/respuestas/:id/atendida', async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = z.object({ slug: z.string().regex(SLUG_RE).optional() }).strict().safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: 'El identificador de la oportunidad no es válido.', code: 'validation' });
      const { slug } = parsed.data;
      if (slug && !getCaptacionOportunidad(slug)) return reply.code(404).send({ error: 'No existe esa oportunidad.', code: 'not_found' });
      const f = atenderRespuesta(id, slug);
      if (!f) return reply.code(404).send({ error: 'No existe esa respuesta.', code: 'not_found' });
      anotar(req, 'captacion_respuesta_atendida', { type: 'captacion_respuesta', id: f.id, detail: f.slug ?? f.uso });
      return { ok: true };
    });

    // Respondió por teléfono o por WhatsApp: se apunta a mano.
    api.post('/api/captacion/oportunidades/:slug/respondio', async (req, reply) => {
      const { slug } = req.params as { slug: string };
      if (!getCaptacionOportunidad(slug)) return reply.code(404).send({ error: 'No existe esa oportunidad.', code: 'not_found' });
      const nueva = marcarCaptacionRespondio(slug, Date.now());
      if (nueva) anotar(req, 'captacion_respondio', { type: 'captacion_oportunidad', id: slug, detail: 'apuntado a mano' });
      return { ok: true, nueva };
    });
  });

  // ---- Embudo y presupuesto, desde el panel de Nubimio ----
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);
    admin.setErrorHandler(negocioErrorHandler);

    admin.get('/api/captacion-admin/embudo', async () => embudoCaptacion());

    admin.post('/api/captacion-admin/oportunidades/:slug/presupuesto', async (req, reply) => {
      const { slug } = req.params as { slug: string };
      const body = parseBody(
        z
          .object({
            oferta: z.enum(['pack', 'correo']).default('pack'),
            dominioNuevo: z.boolean().default(false),
            buzones: z.number().int().min(1).max(MAX_BUZONES).default(1),
          })
          .strict(),
        req.body,
      );
      const u = currentUser(req);
      const r = crearPresupuestoDeOportunidad(slug, body, u ? `admin:${u.email}` : 'admin', u?.id ?? null);
      if (r.creado) audit(req, 'quote_created', { type: 'quote', id: r.quote.id, detail: `${r.quote.number} · ${r.quote.customer_name} · oportunidad ${slug}` });
      return reply.code(r.creado ? 201 : 200).send({ quote: { id: r.quote.id, number: r.quote.number, status: r.quote.status }, creado: r.creado });
    });
  });

  // ---- Claves y buzones, desde el panel de Skyway ----
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    admin.get('/api/captacion-admin/buzones', async () => ({ buzones: vistaBuzones() }));

    // Crea una credencial que lee correo: solo con la sesión del navegador,
    // como el buzón de los dominios (Ciberseguridad, 21-12-2026).
    admin.post(
      '/api/captacion-admin/buzones/:uso/conectar',
      { preHandler: [requireSession, rateLimit({ max: 5, windowMs: 60_000 })] },
      async (req, reply) => {
        const uso = usoSchema.safeParse((req.params as { uso: string }).uso);
        const body = z.object({ buzon: z.string().trim().toLowerCase().email().max(200) }).strict().safeParse(req.body ?? {});
        if (!uso.success || !body.success) return reply.code(400).send({ error: 'Indica la dirección del buzón.', code: 'validation' });
        try {
          const r = await conectarBuzon(uso.data, body.data.buzon);
          audit(req, 'respuestas_conectadas', {
            type: 'settings',
            id: `captacion.${uso.data}`,
            detail: `${body.data.buzon}${r.anteriorRevocada ? ' (contraseña anterior revocada)' : ''}`,
          });
          return { ok: true, buzones: vistaBuzones() };
        } catch (err) {
          if (err instanceof ConexionRespuestasError) return reply.code(err.status).send({ error: err.message, code: err.code });
          throw err;
        }
      },
    );

    admin.delete('/api/captacion-admin/buzones/:uso', { preHandler: requireSession }, async (req, reply) => {
      const uso = usoSchema.safeParse((req.params as { uso: string }).uso);
      if (!uso.success) return reply.code(404).send({ error: 'No existe ese buzón.', code: 'not_found' });
      const revocada = await quitarBuzon(uso.data);
      audit(req, 'respuestas_desconectadas', {
        type: 'settings',
        id: `captacion.${uso.data}`,
        ...(revocada ? {} : { detail: 'la contraseña de aplicación sigue en Mailway: hay que revocarla allí' }),
      });
      return { ok: true, revocada, buzones: vistaBuzones() };
    });

    admin.get('/api/captacion-admin/keys', async () => ({ keys: listCaptacionKeys().map(vistaClave) }));

    admin.post('/api/captacion-admin/keys', { preHandler: requireSession }, async (req, reply) => {
      const parsed = z
        .object({
          name: z.string().trim().min(1, 'Indica un nombre para la clave.').max(80),
          dias: z.number().int().min(1).max(CAPTACION_DIAS_MAX, `La clave puede durar como mucho ${CAPTACION_DIAS_MAX} días.`).optional(),
          leeRespuestas: z.boolean().optional(),
        })
        .safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
      const vivas = listCaptacionKeys().filter((k) => !k.revoked_at && k.expires_at > Date.now()).length;
      if (vivas >= MAX_CLAVES_VIVAS) {
        return reply
          .code(409)
          .send({ error: `No se pueden tener más de ${MAX_CLAVES_VIVAS} claves de captación activas. Revoca alguna antes de crear otra.`, code: 'too_many_keys' });
      }
      const secret = generateCaptacionKey();
      const row = insertCaptacionKey({
        name: parsed.data.name,
        key_hash: hashCaptacion(secret),
        prefix: secret.slice(0, 12),
        created_by: currentUser(req)?.id ?? null,
        expires_at: Date.now() + (parsed.data.dias ?? CAPTACION_DIAS_DEFECTO) * DIA_MS,
        lee_respuestas: parsed.data.leeRespuestas ? 1 : 0,
      });
      audit(req, 'captacion_key_created', { type: 'captacion_key', id: row.id, detail: `${row.name}${row.lee_respuestas ? ' (lee las respuestas)' : ''}` });
      reply.header('Cache-Control', 'no-store');
      return reply.code(201).send({ key: vistaClave(row), secret });
    });

    admin.delete('/api/captacion-admin/keys/:id', { preHandler: requireSession }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const row = getCaptacionKey(id);
      if (!row) return reply.code(404).send({ error: 'La clave no existe.', code: 'not_found' });
      revokeCaptacionKey(id);
      audit(req, 'captacion_key_revoked', { type: 'captacion_key', id, detail: row.name });
      return { ok: true };
    });
  });
}
