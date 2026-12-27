/**
 * Captación: las oportunidades y las bajas de la herramienta de prospección
 * de Nubimio. El modelo de seguridad de su clave está en `captacionauth.ts`.
 *
 * - `/api/captacion/*`: la herramienta, con su clave `skc_` o la `ska_` de su
 *   sesión (`agentesauth.ts`), o un administrador (sesión o token). Solo crear, cambiar y leer oportunidades,
 *   registrar una baja y preguntar si algo está de baja.
 * - `/api/captacion/respuestas`: qué han contestado los negocios y los clientes,
 *   sin datos personales. Solo con una clave que tenga ese permiso.
 * - `/api/captacion-admin/respuestas`: el mensaje, el borrador y contestar. Solo
 *   una persona con su sesión (del panel de Nubimio o de Skyway): un token de
 *   API lo usan los agentes, que no pueden ver datos personales.
 * - `/api/captacion-admin/*`: el embudo y el presupuesto de una oportunidad
 *   (también desde el panel de Nubimio, con su clave `skg_`), y las claves y los
 *   buzones desde el panel de Skyway, que se cambian solo con la sesión del
 *   navegador.
 *
 * Una baja es definitiva: no hay ruta para quitarla ni para listarlas, y una
 * oportunidad de baja solo puede quedar «descartada». Y un negocio que ya ha
 * recibido su propuesta no vuelve a una fase anterior: recibiría otra.
 */
import { createHash } from 'node:crypto';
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
import { rebotesDesde, rebotesTick } from '../captacionrebotes';
import { MAX_BUZONES, crearPresupuestoDeOportunidad, embudoCaptacion } from '../captacioncircuito';
import {
  asignarNegocio,
  atenderRespuesta,
  conectarBuzon,
  correosDe,
  filaRespuesta,
  filasRespuestas,
  marcarRespuestaBaja,
  mensajeParaLeer,
  quitarBuzon,
  registrarBajaDe,
  recuperarDeSpam,
  respuestasCaptacionTick,
  vistaBuzones,
  vistaBuzonesConEnvio,
  vistaSegura,
  sinRespuestaPosible,
  type SinRevocar,
} from '../captacionrespuestas';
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
  listProducts,
} from '../db';
import { LecturaError, exigirNoReservado } from '../correoagentes';
import { estadoIaInterna } from '../iainterna';
import { rateLimit } from '../ratelimit';
import { comprobarDominios } from '../registrador';
import { RespuestasError } from '../respuestascorreo';
import { EnvioRespuestaError, MAX_TEXTO_RESPUESTA, vistaDeRespuesta } from '../respuestamarca';
import { contestarRespuesta } from '../respuestasenvio';
import { pidePresupuesto, prepararPresupuesto, presupuestoPorAprobar } from '../presupuestointeresado';
import { EXTENSIONES_DOMINIO, preciosDominio } from '../provision';
import { importesDesconocidos, respuestasIaTick, textoInicial } from '../respuestasia';
import { listaDelPanel, muestraInteres, otrasDelNegocio, propuestaDe, respuestasDelPanel, textoSugerido, vistaDelPanel } from '../respuestaspanel';
import { ConexionRespuestasError } from '../respuestasmailway';
import { negocioErrorHandler, parseBody } from './quotes';

/** Los estados de la herramienta (`herramientas/prospeccion/tipos.ts` de Nubimio). */
export const ESTADOS_CAPTACION = ['nueva', 'maqueta', 'presentada', 'aceptada', 'rechazada', 'descartada'] as const;

/** Tope de la ficha: la auditoría de una portada con sus textos cabe de sobra. */
const MAX_DATOS_BYTES = 256 * 1024;
const MAX_CLAVES_VIVAS = 3;
const DIA_MS = 86_400_000;

/** Como el `crearSlug` de la herramienta: a-z, 0-9 y guiones, hasta 40. */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** Para la actividad: qué credenciales siguen activas en Mailway. */
function avisoSinRevocar(cuales: SinRevocar[]): string {
  const nombres = cuales.map((c) => (c === 'contrasena' ? 'la contraseña de aplicación' : 'la clave de envío'));
  return nombres.length ? ` · sin revocar en Mailway: ${nombres.join(' y ')}` : '';
}

const usoLeidoSchema = z.enum(['captacion', 'soporte', 'clientes', 'envio']);
const correo = z.string().trim().min(3).max(254);
const dominio = z.string().trim().min(1).max(300);
const listaCorreos = z.array(correo).max(20).optional();
const listaDominios = z.array(dominio).max(20).optional();

/**
 * Identifica el contenido de la ficha. Quien la guarda dice cuál había leído: si otra persona la ha cambiado
 * entretanto, se le rechaza en lugar de borrar ese cambio (una nota, o que ya se le ha escrito). No sirve
 * `updated_at`: también cambia al apuntar que respondió, que no toca la ficha.
 */
function versionFicha(o: CaptacionOportunidadRow): string {
  return createHash('sha256').update(JSON.stringify([o.id_fuente, o.nombre, o.estado, o.no_contactar, o.datos])).digest('hex').slice(0, 16);
}

/** Un negocio recibe un solo correo: la ficha de uno al que ya se ha escrito no vuelve a una fase anterior. */
function retrocede(o: CaptacionOportunidadRow, estado: string): boolean {
  if (o.estado === 'aceptada' && estado === 'presentada') return true;
  return o.presentada_at !== null && (estado === 'nueva' || estado === 'maqueta');
}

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
    version: versionFicha(o),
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

/** La clave de la herramienta, la de los agentes o un administrador; las claves ya pasaron por su lista cerrada en `app.ts`. */
export async function captacionOAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (req.captacion || req.agente) return;
  return requireAdmin(req, reply);
}

/** Leer un buzón es un permiso aparte de la clave: las demás no lo tienen. */
async function puedeLeerRespuestas(req: FastifyRequest, reply: FastifyReply) {
  if (req.captacion && req.captacion.lee_respuestas !== 1) {
    return reply.code(403).send({ error: 'Esta clave de captación no puede leer las respuestas.', code: 'captacion_sin_permiso' });
  }
}

/** Una persona con su sesión: del navegador o del panel de Nubimio. Un token de API no vale. */
export async function requirePersona(req: FastifyRequest, reply: FastifyReply) {
  await requireAdmin(req, reply);
  if (reply.sent) return;
  if (req.authMethod !== 'cookie' && req.authMethod !== 'gestion') {
    return reply.code(403).send({ error: 'Los mensajes solo se leen con la sesión iniciada, no con un token de API.', code: 'requiere_persona' });
  }
}

/** Auditoría con quién actuó: la clave de la herramienta o la persona. */
export function anotarCaptacion(req: FastifyRequest, accion: string, target: { type: string; id: string; detail?: string }) {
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
          datos: z.record(z.string(), z.unknown()),
          // Los contactos de la ficha (`datos` es opaco para Skyway): si alguno
          // ya está de baja, la oportunidad nace o queda como «no contactar».
          correos: listaCorreos,
          dominios: listaDominios,
          // La `version` que se leyó, o `null` si se crea. Sin ella (una herramienta anterior) no se compara.
          version: z.string().max(64).nullable().optional(),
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
        return reply.code(409).send({ error: 'Ese negocio ha solicitado la baja: solo puede quedar descartado.', code: 'baja' });
      }
      const { version } = parsed.data;
      if (version !== undefined && version !== (actual ? versionFicha(actual) : null)) {
        return reply.code(409).send({ error: 'La ficha de este negocio ha cambiado desde que se abrió. Ábrela de nuevo y repite el cambio.', code: 'ficha_cambiada' });
      }
      const yaDeBaja = motivosDeBaja(parsed.data.correos ?? [], parsed.data.dominios ?? []).size > 0;
      if (actual && !yaDeBaja && retrocede(actual, parsed.data.estado)) {
        return reply.code(409).send({ error: `Este negocio ya ha recibido su propuesta: no puede volver a «${parsed.data.estado}».`, code: 'ya_presentada' });
      }
      const { row, creada } = guardarCaptacionOportunidad({
        slug,
        id_fuente: idFuente,
        nombre: parsed.data.nombre,
        estado: yaDeBaja ? 'descartada' : parsed.data.estado,
        datos,
        no_contactar: yaDeBaja,
      });
      if (creada || actual?.estado !== row.estado) {
        anotarCaptacion(req, creada ? 'captacion_oportunidad_creada' : 'captacion_oportunidad_estado', {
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
      anotarCaptacion(req, 'captacion_baja', {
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

    // El correo a un negocio sin web dice que un dominio está libre «a día de hoy»: se pregunta al registrador ese día.
    // `libre: null` es «no se sabe» (sin conexión, sin configurar o mal escrito): quien envía no lo da por libre ni por
    // ocupado. Un dominio de precio especial no cuenta como libre, porque no cuesta lo que dice la propuesta.
    api.post('/api/captacion/dominios', { preHandler: rateLimit({ max: 20, windowMs: 60_000 }) }, async (req, reply) => {
      const parsed = z.object({ dominios: z.array(z.string().trim().toLowerCase().min(4).max(253)).min(1).max(10) }).strict().safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: 'Indica de uno a diez dominios.', code: 'validation' });
      const sinSaber = new Set(['error', 'no_configurado', 'no_valido']);
      const resultados = await comprobarDominios(parsed.data.dominios);
      return { resultados: resultados.map((r) => ({ dominio: r.dominio, libre: sinSaber.has(r.motivo ?? '') ? null : r.libre && !r.premium })) };
    });

    // Lo pregunta la orden de envío antes de cada correo: lee el buzón en ese momento. Sin el permiso de leer
    // respuestas: solo dice de qué negocio y cuándo, y quien envía no necesita leer lo que contesta la gente.
    api.get('/api/captacion/rebotes', async (req, reply) => {
      const q = z.object({ desde: z.coerce.number().int().min(0) }).safeParse(req.query ?? {});
      if (!q.success) return reply.code(400).send({ error: 'Indica desde cuándo, en milisegundos.', code: 'validation' });
      reply.header('Cache-Control', 'no-store');
      await rebotesTick();
      return rebotesDesde(q.data.desde);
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
      await respuestasCaptacionTick();
      // Sin esperarla: lo que falte por leer sale como «pendiente».
      void respuestasIaTick();
      return { respuestas: filasRespuestas({ pendientes: q.data.todas !== '1', slug: q.data.slug }).map(vistaSegura), buzones: vistaBuzones() };
    });

    api.post('/api/captacion/respuestas/:id/atendida', async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = z.object({ slug: z.string().regex(SLUG_RE).optional() }).strict().safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: 'El identificador de la oportunidad no es válido.', code: 'validation' });
      const { slug } = parsed.data;
      if (slug && !getCaptacionOportunidad(slug)) return reply.code(404).send({ error: 'No existe esa oportunidad.', code: 'not_found' });
      const fila = filaRespuesta(id);
      if (!fila) return reply.code(404).send({ error: 'No existe esa respuesta.', code: 'not_found' });
      try {
        await exigirNoReservado(fila);
      } catch (err) {
        if (err instanceof LecturaError) return reply.code(err.status).send({ error: err.message, code: err.code, ...err.datos });
        // Nunca el error original: podría repetir parte del mensaje.
        if (err instanceof RespuestasError) return reply.code(502).send({ error: 'No se ha podido leer el buzón para comprobar el mensaje.', code: 'buzon' });
        throw err;
      }
      const f = atenderRespuesta(id, slug)!;
      anotarCaptacion(req, 'captacion_respuesta_atendida', { type: 'captacion_respuesta', id: f.id, detail: f.slug ?? f.uso });
      return { ok: true };
    });

    // Respondió por teléfono o por WhatsApp: se apunta a mano.
    api.post('/api/captacion/oportunidades/:slug/respondio', async (req, reply) => {
      const { slug } = req.params as { slug: string };
      if (!getCaptacionOportunidad(slug)) return reply.code(404).send({ error: 'No existe esa oportunidad.', code: 'not_found' });
      const nueva = marcarCaptacionRespondio(slug, Date.now());
      if (nueva) anotarCaptacion(req, 'captacion_respondio', { type: 'captacion_oportunidad', id: slug, detail: 'apuntado manualmente' });
      return { ok: true, nueva };
    });
  });

  // ---- Embudo y presupuesto, desde el panel de Nubimio ----
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);
    admin.setErrorHandler(negocioErrorHandler);

    admin.get('/api/captacion-admin/embudo', async () => ({
      ...embudoCaptacion(),
      preciosDominio: preciosDominio(listProducts(false)),
      // El panel solo ofrece el traslado si este Skyway lo admite.
      admiteTraslado: true,
    }));

    admin.post('/api/captacion-admin/oportunidades/:slug/presupuesto', async (req, reply) => {
      const { slug } = req.params as { slug: string };
      const body = parseBody(
        z
          .object({
            oferta: z.enum(['pack', 'correo']).default('pack'),
            dominioNuevo: z.boolean().default(false),
            dominioTrasladado: z.boolean().optional(),
            extension: z.enum(EXTENSIONES_DOMINIO).optional(),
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

  // ---- Mensajes recibidos: solo una persona, con su sesión ----
  app.register(async (persona) => {
    persona.addHook('preHandler', requirePersona);

    persona.get('/api/captacion-admin/respuestas', async (req, reply) => {
      const q = z.object({ todas: z.enum(['0', '1']).optional() }).safeParse(req.query ?? {});
      if (!q.success) return reply.code(400).send({ error: 'Los filtros no son válidos.', code: 'validation' });
      await respuestasCaptacionTick();
      void respuestasIaTick();
      return {
        respuestas: await listaDelPanel(q.data.todas === '1' ? respuestasDelPanel() : filasRespuestas({ pendientes: true })),
        buzones: vistaBuzones(),
        ia: estadoIaInterna(),
      };
    });

    persona.get('/api/captacion-admin/respuestas/:id', async (req, reply) => {
      const f = filaRespuesta((req.params as { id: string }).id);
      if (!f) return reply.code(404).send({ error: 'No existe esa respuesta.', code: 'not_found' });
      reply.header('Cache-Control', 'no-store');
      let c;
      try {
        c = (await correosDe(f.uso, [f])).get(f.id);
      } catch (err) {
        if (!(err instanceof RespuestasError)) throw err;
        return reply.code(502).send({ error: err.message, code: 'buzon' });
      }
      const texto = textoSugerido(f, c);
      // Lo envía un programa: el panel no ofrece contestarlo.
      const automatico = !!c && sinRespuestaPosible(c);
      return {
        automatico,
        respuesta: vistaDelPanel(f),
        // Null si alguien lo ha borrado del buzón.
        correo: c ? { de: c.de, asunto: c.asunto, ...mensajeParaLeer(c), autenticado: c.autenticado, adjuntos: c.adjuntos } : null,
        borrador: texto,
        importesPorRevisar: importesDesconocidos(texto),
        puedeEnviar: !automatico && vistaBuzones().some((b) => b.uso === f.uso && b.puedeEnviar),
        // Sin negocio: entre cuáles elegir. Solo los que ya han recibido su propuesta.
        negocios:
          f.uso === 'captacion' && !f.slug
            ? listCaptacionOportunidades()
                .filter((o) => o.presentada_at)
                .map((o) => ({ slug: o.slug, nombre: o.nombre }))
                .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'))
            : [],
        propuesta: propuestaDe(f.slug),
        // El borrador que lleva el texto: se aprueba con la respuesta (`presupuestointeresado.ts`).
        presupuesto: presupuestoPorAprobar(texto, f.slug),
        anteriores: otrasDelNegocio(f).map(vistaDelPanel),
      };
    });

    persona.post('/api/captacion-admin/respuestas/:id/negocio', async (req, reply) => {
      const f = filaRespuesta((req.params as { id: string }).id);
      if (!f) return reply.code(404).send({ error: 'No existe esa respuesta.', code: 'not_found' });
      const body = z.object({ slug: z.string().regex(SLUG_RE) }).strict().safeParse(req.body ?? {});
      if (!body.success) return reply.code(400).send({ error: 'Elige el negocio.', code: 'validation' });
      if (!getCaptacionOportunidad(body.data.slug)) return reply.code(404).send({ error: 'No existe esa oportunidad.', code: 'not_found' });
      const suya = asignarNegocio(f.id, body.data.slug);
      if (!suya) return reply.code(409).send({ error: 'Esta respuesta ya tiene negocio o no es de una propuesta.', code: 'ya_asignada' });
      if (muestraInteres(suya) && pidePresupuesto(textoInicial(suya))) prepararPresupuesto(body.data.slug);
      anotarCaptacion(req, 'captacion_respuesta_asignada', { type: 'captacion_respuesta', id: f.id, detail: body.data.slug });
      return { ok: true };
    });

    // El correo como lo recibirá. Sin `texto`, el de la respuesta sugerida.
    persona.post('/api/captacion-admin/respuestas/:id/vista', async (req, reply) => {
      const f = filaRespuesta((req.params as { id: string }).id);
      if (!f) return reply.code(404).send({ error: 'No existe esa respuesta.', code: 'not_found' });
      const body = z.object({ texto: z.string().max(MAX_TEXTO_RESPUESTA * 2).optional() }).strict().safeParse(req.body ?? {});
      if (!body.success) return reply.code(400).send({ error: 'La respuesta no es válida.', code: 'validation' });
      reply.header('Cache-Control', 'no-store');
      let texto = body.data.texto;
      if (texto === undefined) {
        try {
          texto = textoSugerido(f, (await correosDe(f.uso, [f])).get(f.id));
        } catch (err) {
          if (!(err instanceof RespuestasError)) throw err;
          return reply.code(502).send({ error: err.message, code: 'buzon' });
        }
      }
      return vistaDeRespuesta(texto);
    });

    persona.post('/api/captacion-admin/respuestas/:id/enviar', { preHandler: rateLimit({ max: 30, windowMs: 60 * 60_000 }) }, async (req, reply) => {
      const f = filaRespuesta((req.params as { id: string }).id);
      if (!f) return reply.code(404).send({ error: 'No existe esa respuesta.', code: 'not_found' });
      const body = z
        .object({
          texto: z.string().max(MAX_TEXTO_RESPUESTA * 2),
          remitenteComprobado: z.boolean().default(false),
          excepcionBaja: z.boolean().default(false),
          presupuesto: z.string().regex(/^[0-9a-f]{64}$/).optional(),
        })
        .strict()
        .safeParse(req.body ?? {});
      if (!body.success) return reply.code(400).send({ error: 'La respuesta no es válida.', code: 'validation' });
      try {
        await contestarRespuesta(f, body.data.texto, {
          ...body.data,
          actor: `admin:${currentUser(req)!.email}`,
          alActivar: (q) => audit(req, 'quote_sent', { type: 'quote', id: q.id, detail: `${q.number} · con la respuesta` }),
        });
      } catch (err) {
        if (err instanceof EnvioRespuestaError) return reply.code(err.status).send({ error: err.message, code: err.code });
        if (err instanceof RespuestasError) return reply.code(502).send({ error: err.message, code: 'buzon' });
        throw err;
      }
      anotarCaptacion(req, 'captacion_respuesta_enviada', { type: 'captacion_respuesta', id: f.id, detail: `${f.slug ?? f.uso}${body.data.excepcionBaja ? ' (de baja: caso legal)' : ''}` });
      return { ok: true };
    });

    persona.post('/api/captacion-admin/respuestas/:id/atendida', async (req, reply) => {
      const f = atenderRespuesta((req.params as { id: string }).id);
      if (!f) return reply.code(404).send({ error: 'No existe esa respuesta.', code: 'not_found' });
      anotarCaptacion(req, 'captacion_respuesta_atendida', { type: 'captacion_respuesta', id: f.id, detail: f.slug ?? f.uso });
      return { ok: true };
    });

    // Se apartó como spam y no lo es: vuelve a los pendientes. Sin el buzón se recupera igual, pero no se recuerda a quien escribe.
    persona.post('/api/captacion-admin/respuestas/:id/no-spam', async (req, reply) => {
      const f = filaRespuesta((req.params as { id: string }).id);
      if (!f) return reply.code(404).send({ error: 'No existe esa respuesta.', code: 'not_found' });
      const c = (await correosDe(f.uso, [f]).catch(() => null))?.get(f.id) ?? null;
      if (!recuperarDeSpam(f, c)) return reply.code(409).send({ error: 'Este mensaje no está en «Spam».', code: 'no_es_spam' });
      anotarCaptacion(req, 'captacion_respuesta_no_spam', { type: 'captacion_respuesta', id: f.id, detail: f.uso });
      return { ok: true };
    });

    // Quien escribe no quiere más mensajes y no lo dijo de forma que se registre solo.
    persona.post('/api/captacion-admin/respuestas/:id/baja', async (req, reply) => {
      const f = filaRespuesta((req.params as { id: string }).id);
      if (!f) return reply.code(404).send({ error: 'No existe esa respuesta.', code: 'not_found' });
      let c;
      try {
        c = (await correosDe(f.uso, [f])).get(f.id);
      } catch (err) {
        if (!(err instanceof RespuestasError)) throw err;
        return reply.code(502).send({ error: err.message, code: 'buzon' });
      }
      const de = c ? normalizarCorreo(c.de) : null;
      if (!f.slug && !de) return reply.code(409).send({ error: 'El mensaje ya no está en el buzón y no se sabe de qué negocio es.', code: 'sin_correo' });
      if (f.uso !== 'captacion') {
        // Pidió la baja escribiendo a soporte: se registra, y el mensaje sigue ahí por si pide algo más.
        if (!de) return reply.code(409).send({ error: 'El mensaje ya no está en el buzón.', code: 'sin_correo' });
        registrarBajaDe(f.slug, de);
      } else {
        registrarBajaDe(f.slug, de);
        marcarRespuestaBaja(f.id);
      }
      anotarCaptacion(req, 'captacion_baja', { type: 'captacion_baja', id: f.slug ?? '-', detail: 'pedida en una respuesta' });
      return { ok: true };
    });
  });

  // ---- Claves y buzones, desde el panel de Skyway ----
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    admin.get('/api/captacion-admin/buzones', async () => ({ buzones: vistaBuzonesConEnvio() }));

    // Crea una credencial que lee correo: solo con la sesión del navegador,
    // como el buzón de los dominios (Ciberseguridad, 21-12-2026).
    admin.post(
      '/api/captacion-admin/buzones/:uso/conectar',
      { preHandler: [requireSession, rateLimit({ max: 5, windowMs: 60_000 })] },
      async (req, reply) => {
        const uso = usoLeidoSchema.safeParse((req.params as { uso: string }).uso);
        const body = z.object({ buzon: z.string().trim().toLowerCase().email().max(200) }).strict().safeParse(req.body ?? {});
        if (!uso.success || !body.success) return reply.code(400).send({ error: 'Indica la dirección del buzón.', code: 'validation' });
        try {
          const r = await conectarBuzon(uso.data, body.data.buzon);
          audit(req, 'respuestas_conectadas', {
            type: 'settings',
            id: `captacion.${uso.data}`,
            detail: `${body.data.buzon}${r.anteriorRevocada ? ' (contraseña anterior revocada)' : ''}${avisoSinRevocar(r.sinRevocar)}`,
          });
          return { ok: true, sinRevocar: r.sinRevocar, buzones: vistaBuzonesConEnvio() };
        } catch (err) {
          if (err instanceof ConexionRespuestasError) return reply.code(err.status).send({ error: err.message, code: err.code });
          throw err;
        }
      },
    );

    admin.delete('/api/captacion-admin/buzones/:uso', { preHandler: requireSession }, async (req, reply) => {
      const uso = usoLeidoSchema.safeParse((req.params as { uso: string }).uso);
      if (!uso.success) return reply.code(404).send({ error: 'No existe ese buzón.', code: 'not_found' });
      const sinRevocar = await quitarBuzon(uso.data);
      audit(req, 'respuestas_desconectadas', {
        type: 'settings',
        id: `captacion.${uso.data}`,
        ...(sinRevocar.length ? { detail: avisoSinRevocar(sinRevocar).trim() } : {}),
      });
      return { ok: true, sinRevocar, buzones: vistaBuzonesConEnvio() };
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
