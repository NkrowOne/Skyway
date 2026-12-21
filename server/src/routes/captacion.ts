/**
 * Captación: las oportunidades y las bajas de la herramienta de prospección
 * de Nubimio. El modelo de seguridad de su clave está en `captacionauth.ts`.
 *
 * - `/api/captacion/*`: la herramienta, con su clave `skc_`, o un
 *   administrador (sesión o token). Solo crear, cambiar y leer oportunidades,
 *   registrar una baja y preguntar si algo está de baja.
 * - `/api/captacion-admin/keys`: administrar las claves desde el panel de
 *   Skyway. Crear y revocar exige la sesión del navegador.
 *
 * Una baja es definitiva: no hay ruta para quitarla ni para listarlas, y una
 * oportunidad de baja solo puede quedar «descartada».
 */
import crypto from 'crypto';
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
import {
  CaptacionKeyRow,
  CaptacionOportunidadRow,
  existeCaptacionBaja,
  getCaptacionKey,
  getCaptacionOportunidad,
  getCaptacionOportunidadPorFuente,
  guardarCaptacionOportunidad,
  insertCaptacionBaja,
  insertCaptacionKey,
  listCaptacionKeys,
  listCaptacionOportunidades,
  marcarCaptacionNoContactar,
  revokeCaptacionKey,
} from '../db';

/** Los estados de la herramienta (`herramientas/prospeccion/tipos.ts` de Nubimio). */
export const ESTADOS_CAPTACION = ['nueva', 'maqueta', 'presentada', 'aceptada', 'rechazada', 'descartada'] as const;

/** Tope de la ficha: la auditoría de una portada con sus textos cabe de sobra. */
const MAX_DATOS_BYTES = 256 * 1024;
const MAX_CLAVES_VIVAS = 3;
const DIA_MS = 86_400_000;

/** Como el `crearSlug` de la herramienta: a-z, 0-9 y guiones, hasta 40. */
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

const correo = z.string().trim().min(3).max(254);
const dominio = z.string().trim().min(1).max(300);
const listaCorreos = z.array(correo).max(20).optional();
const listaDominios = z.array(dominio).max(20).optional();

/** Correo sin espacios y en minúsculas; null si no lo parece. */
export function normalizarCorreo(valor: string): string | null {
  const v = valor.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
}

/** Dominio sin esquema, ruta, puerto ni «www.», en minúsculas; null si no lo parece. */
export function normalizarDominio(valor: string): string | null {
  let v = valor.trim().toLowerCase();
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  v = v.split(/[/?#]/)[0] ?? '';
  v = v.replace(/^[^@]*@/, '').replace(/:\d+$/, '').replace(/\.$/, '').replace(/^www\./, '');
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(v) ? v : null;
}

/** Huella de una baja: lo justo para reconocerla, no para saber de quién es. */
export function huellaBaja(tipo: 'correo' | 'dominio', valorNormalizado: string): string {
  return crypto.createHash('sha256').update(`captacion-baja:${tipo}:${valorNormalizado}`).digest('hex');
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
  };
}

/** La clave de la herramienta o un administrador; la clave ya pasó por la lista cerrada en `app.ts`. */
async function captacionOAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (req.captacion) return;
  return requireAdmin(req, reply);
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
      const { row, creada } = guardarCaptacionOportunidad({ slug, id_fuente: idFuente, nombre: parsed.data.nombre, estado: parsed.data.estado, datos });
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
      let registradas = 0;
      if (slug && marcarCaptacionNoContactar(slug)) registradas++;
      for (const c of correos) if (insertCaptacionBaja('correo', huellaBaja('correo', c!))) registradas++;
      for (const d of dominios) if (insertCaptacionBaja('dominio', huellaBaja('dominio', d!))) registradas++;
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
      for (const c of parsed.data.correos ?? []) {
        const n = normalizarCorreo(c);
        if (n && existeCaptacionBaja('correo', huellaBaja('correo', n))) motivos.add('correo');
      }
      for (const d of parsed.data.dominios ?? []) {
        const n = normalizarDominio(d);
        if (n && existeCaptacionBaja('dominio', huellaBaja('dominio', n))) motivos.add('dominio');
      }
      return { deBaja: motivos.size > 0, motivos: [...motivos] };
    });
  });

  // ---- Claves de captación, desde el panel de Skyway ----
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    admin.get('/api/captacion-admin/keys', async () => ({ keys: listCaptacionKeys().map(vistaClave) }));

    admin.post('/api/captacion-admin/keys', { preHandler: requireSession }, async (req, reply) => {
      const parsed = z
        .object({
          name: z.string().trim().min(1, 'Indica un nombre para la clave.').max(80),
          dias: z.number().int().min(1).max(CAPTACION_DIAS_MAX, `La clave puede durar como mucho ${CAPTACION_DIAS_MAX} días.`).optional(),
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
      });
      audit(req, 'captacion_key_created', { type: 'captacion_key', id: row.id, detail: row.name });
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
