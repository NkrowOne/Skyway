/**
 * Rutas de los encargos web (`encargosweb.ts`).
 *
 * - `/api/encargos-web/*`: los agentes, con su clave `ske_` (`encargoswebauth.ts`)
 *   o la `ska_` de su sesión (`agentesauth.ts`), o un administrador. Un agente cambia el encargo con el secreto de su reserva
 *   en la cabecera `X-Reserva`.
 * - `/api/portal/accounts/:ws/encargos*`: el Área de clientes. El propietario ve
 *   sus encargos y da la conformidad con su web. Nadie la da por él.
 * - Crear, cancelar, desbloquear y el límite son de administración. Aprobar la publicación y las claves exigen además la sesión
 *   del navegador: un token no aprueba por una persona.
 *
 * Los textos libres (notas y motivos) no deben llevar datos personales: los lee
 * cualquier agente con la clave.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { claveAgentes } from '../agentesauth';
import { audit } from '../audit';
import { currentUser, requireAdmin, requireSession } from '../auth';
import { estadoClave } from '../clavecerrada';
import {
  Actor,
  CONTROLES_ENCARGO,
  ETAPAS_ENCARGO,
  EncargoError,
  RASGOS_ENCARGO,
  TIPOS_ENCARGO,
  aceptarVersion,
  anotarControl,
  anotarMinutos,
  avanzarEncargo,
  bloquearEncargo,
  cambiarEncargo,
  cancelarEncargo,
  conformidadDelCliente,
  crearEncargo,
  desbloquearEncargo,
  encargosDeCuenta,
  fichaEncargo,
  getEncargo,
  guardarMaxConstruccion,
  listarEncargos,
  reservarEncargo,
  resumenEncargos,
  soltarEncargo,
  vistaEncargo,
} from '../encargosweb';
import {
  ENCARGOS_DIAS_DEFECTO,
  ENCARGOS_DIAS_MAX,
  EncargosKeyRow,
  PERMISOS_ENCARGOS,
  PermisoEncargos,
  claveEncargos,
  crearClaveEncargos,
  getClaveEncargos,
  listarClavesEncargos,
  permisosDe,
  revocarClaveEncargos,
} from '../encargoswebauth';
import { portalAudit, portalAuth, requirePortalOwner } from '../portalauth';

const MAX_CLAVES_VIVAS = 10;

const texto = (max: number) => z.string().trim().min(1).max(max);
const commit = z.string().trim().regex(/^[0-9a-f]{40}$/, 'Indica el commit completo, de 40 caracteres.');
const rasgos = z.array(z.enum(RASGOS_ENCARGO)).max(RASGOS_ENCARGO.length);
// Se enseña como enlace: solo https, para que nunca sea un `javascript:`.
const urlPrueba = z.string().trim().url('La dirección no es válida.').max(300).startsWith('https://', 'La dirección debe empezar por https://.');

const esquemas = {
  lista: z.object({ etapa: z.enum(ETAPAS_ENCARGO).optional(), limite: z.coerce.number().int().min(1).max(200).default(100) }).strict(),
  crear: z.object({ quoteId: texto(60), titulo: texto(120), tipo: z.enum(TIPOS_ENCARGO), rasgos }).strict(),
  reserva: z.object({ equipo: texto(80) }).strict(),
  cambios: z
    .object({
      repositorio: z.string().trim().max(140).regex(/^[\w.-]+\/[\w.-]+$/, 'Indica el repositorio como «propietario/nombre».').optional(),
      commit: commit.optional(),
      urlPrueba: urlPrueba.optional(),
      rasgos: rasgos.optional(),
    })
    .strict(),
  etapa: z.object({ a: z.enum(ETAPAS_ENCARGO), motivo: texto(300).optional() }).strict(),
  control: z.object({ control: z.enum(CONTROLES_ENCARGO), commit, superado: z.boolean(), nota: texto(500).optional(), equipo: texto(80).optional() }).strict(),
  minutos: z.object({ referencia: texto(80), quien: z.enum(['agente', 'persona']), minutos: z.number().int().min(1).max(1440) }).strict(),
  motivo: z.object({ motivo: texto(300) }).strict(),
  version: z.object({ commit }).strict(),
  // `texto` es la huella del que ha leído (`conformidadweb.ts`).
  conformidad: z.object({ commit, texto: z.string().regex(/^[0-9a-f]{64}$/, 'Falta la huella del texto aceptado.'), nombre: texto(100) }).strict(),
  ajustes: z.object({ maxConstruccion: z.number().int().min(1).max(50) }).strict(),
  clave: z
    .object({
      name: texto(80),
      permisos: z.array(z.enum(PERMISOS_ENCARGOS)).min(1, 'Elige al menos un permiso.').max(PERMISOS_ENCARGOS.length),
      dias: z.number().int().min(1).max(ENCARGOS_DIAS_MAX, `La clave puede durar como mucho ${ENCARGOS_DIAS_MAX} días.`).default(ENCARGOS_DIAS_DEFECTO),
    })
    .strict(),
};

function leer<S extends z.ZodTypeAny>(esquema: S, valor: unknown): z.output<S> {
  const r = esquema.safeParse(valor ?? {});
  if (!r.success) throw new EncargoError(400, 'validation', r.error.issues[0].message);
  return r.data;
}

const idDe = (req: FastifyRequest): string => (req.params as { id: string }).id;

/** Quién es el agente: la clave de encargos (`ske_`) o la de los agentes (`ska_`), que ya pasaron por su lista cerrada en `app.ts`. */
function agenteDe(req: FastifyRequest): string | null {
  if (req.encargos) return claveEncargos.actor(req.encargos);
  return req.agente ? claveAgentes.actor(req.agente) : null;
}

function actorDe(req: FastifyRequest): Actor {
  const agente = agenteDe(req);
  if (!agente) return { nombre: 'administración', persona: currentUser(req)?.email, admin: true };
  const reserva = req.headers['x-reserva'];
  return { nombre: agente, admin: false, reserva: typeof reserva === 'string' ? reserva : undefined };
}

async function agenteOAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (agenteDe(req)) return;
  return requireAdmin(req, reply);
}

function exigirPermiso(req: FastifyRequest, permiso: PermisoEncargos): void {
  if (req.encargos && !permisosDe(req.encargos).includes(permiso)) {
    throw new EncargoError(403, 'sin_permiso', `La clave no tiene el permiso «${permiso}».`);
  }
}

function auditar(req: FastifyRequest, accion: string, id: string, detail?: string): void {
  audit(req, accion, { type: 'encargo_web', id, detail }, agenteDe(req) ?? undefined);
}

function vistaClave(k: EncargosKeyRow) {
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    permisos: permisosDe(k),
    status: estadoClave(k),
    createdAt: k.created_at,
    expiresAt: k.expires_at,
    lastUsedAt: k.last_used_at,
  };
}

export async function encargosWebRoutes(raiz: FastifyInstance): Promise<void> {
  raiz.register(async (app) => {
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof EncargoError) return reply.code(err.status).send({ error: err.message, code: err.code });
      throw err;
    });

    app.register(async (api) => {
      api.addHook('preHandler', agenteOAdmin);

      api.get('/api/encargos-web', async (req) => ({ encargos: listarEncargos(leer(esquemas.lista, req.query)).map(vistaEncargo) }));

      api.get('/api/encargos-web/:id', async (req) => ({ encargo: fichaEncargo(getEncargo(idDe(req)), !agenteDe(req)) }));

      api.post('/api/encargos-web/:id/reserva', async (req, reply) => {
        exigirPermiso(req, 'construir');
        const { encargo, reserva } = reservarEncargo(idDe(req), leer(esquemas.reserva, req.body).equipo, actorDe(req));
        reply.header('Cache-Control', 'no-store');
        return { encargo: vistaEncargo(encargo), ...(reserva ? { reserva } : {}) };
      });

      api.delete('/api/encargos-web/:id/reserva', async (req) => {
        exigirPermiso(req, 'construir');
        return { encargo: vistaEncargo(soltarEncargo(idDe(req), actorDe(req))) };
      });

      api.patch('/api/encargos-web/:id', async (req) => {
        exigirPermiso(req, 'construir');
        return { encargo: vistaEncargo(cambiarEncargo(idDe(req), leer(esquemas.cambios, req.body), actorDe(req))) };
      });

      api.post('/api/encargos-web/:id/etapa', async (req) => {
        exigirPermiso(req, 'construir');
        const { a, motivo } = leer(esquemas.etapa, req.body);
        const e = avanzarEncargo(idDe(req), a, motivo ?? null, actorDe(req));
        auditar(req, 'encargo_web_etapa', e.id, e.etapa);
        return { encargo: vistaEncargo(e) };
      });

      api.post('/api/encargos-web/:id/controles', async (req) => {
        const c = leer(esquemas.control, req.body);
        exigirPermiso(req, c.control);
        // Todos los agentes comparten la clave: sin decir quién revisa no se sabría si es quien construye.
        if (req.agente && !c.equipo) throw new EncargoError(400, 'falta_equipo', 'Indica en «equipo» quién hace la revisión.');
        // Lo lee quien aprueba la publicación: tiene que poder ir al veredicto.
        if (req.agente && !c.nota && (c.control === 'ciberseguridad' || c.control === 'legal')) {
          throw new EncargoError(400, 'falta_nota', 'Indica en «nota» dónde está escrito el veredicto.');
        }
        const e = anotarControl(idDe(req), { ...c, nota: c.nota ?? null }, actorDe(req));
        auditar(req, 'encargo_web_control', e.id, `${c.control}: ${c.superado ? 'superado' : 'no superado'}`);
        return { encargo: vistaEncargo(e) };
      });

      // Sin permiso propio: también apunta su tiempo quien solo revisa.
      api.post('/api/encargos-web/:id/minutos', async (req) => ({
        anotado: anotarMinutos(idDe(req), leer(esquemas.minutos, req.body), actorDe(req)),
      }));

      api.post('/api/encargos-web/:id/bloqueo', async (req) => {
        exigirPermiso(req, 'construir');
        return { encargo: vistaEncargo(bloquearEncargo(idDe(req), leer(esquemas.motivo, req.body).motivo, actorDe(req))) };
      });
    });

    app.register(async (portal) => {
      portal.addHook('onRequest', portalAuth);
      portal.addHook('preHandler', requirePortalOwner);

      portal.get('/api/portal/accounts/:ws/encargos', async (req) => ({ encargos: encargosDeCuenta(req.portalWorkspace!.id) }));

      portal.post('/api/portal/accounts/:ws/encargos/:id/conformidad', async (req) => {
        const c = leer(esquemas.conformidad, req.body);
        const e = conformidadDelCliente(idDe(req), req.portalWorkspace!.id, c, req.portalUser!);
        portalAudit(req, 'encargo_web_conformidad', { type: 'encargo_web', id: e.id, detail: c.commit });
        return { ok: true, fecha: e.conformidad_at };
      });
    });

    app.register(async (admin) => {
      admin.addHook('preHandler', requireAdmin);

      admin.post('/api/encargos-web', async (req, reply) => {
        const e = crearEncargo(leer(esquemas.crear, req.body), actorDe(req));
        auditar(req, 'encargo_web_creado', e.id, e.titulo);
        return reply.code(201).send({ encargo: fichaEncargo(e, true) });
      });

      admin.post('/api/encargos-web/:id/cancelar', async (req) => {
        const e = cancelarEncargo(idDe(req), leer(esquemas.motivo, req.body).motivo, actorDe(req));
        auditar(req, 'encargo_web_etapa', e.id, e.etapa);
        return { encargo: fichaEncargo(e, true) };
      });

      admin.delete('/api/encargos-web/:id/bloqueo', async (req) => ({
        encargo: fichaEncargo(desbloquearEncargo(idDe(req), actorDe(req)), true),
      }));

      admin.post('/api/encargos-web/:id/aprobacion', { preHandler: requireSession }, async (req) => {
        const e = aceptarVersion(idDe(req), 'aprobacion', leer(esquemas.version, req.body).commit, actorDe(req));
        auditar(req, 'encargo_web_aprobado', e.id, e.commit_sha ?? undefined);
        return { encargo: fichaEncargo(e, true) };
      });

      admin.get('/api/encargos-web-admin/resumen', async () => resumenEncargos());

      admin.put('/api/encargos-web-admin/ajustes', async (req) => {
        const { maxConstruccion } = leer(esquemas.ajustes, req.body);
        guardarMaxConstruccion(maxConstruccion);
        auditar(req, 'encargo_web_ajustes', 'ajustes', `máximo en construcción: ${maxConstruccion}`);
        return { maxConstruccion };
      });

      admin.get('/api/encargos-web-admin/keys', async () => ({ keys: listarClavesEncargos().map(vistaClave) }));

      admin.post('/api/encargos-web-admin/keys', { preHandler: requireSession }, async (req, reply) => {
        const datos = leer(esquemas.clave, req.body);
        const vivas = listarClavesEncargos().filter((k) => estadoClave(k) === 'active').length;
        if (vivas >= MAX_CLAVES_VIVAS) {
          throw new EncargoError(409, 'too_many_keys', `No se pueden tener más de ${MAX_CLAVES_VIVAS} claves de encargos activas. Revoca alguna antes de crear otra.`);
        }
        const { key, secret } = crearClaveEncargos(datos);
        audit(req, 'encargos_key_created', { type: 'encargos_key', id: key.id, detail: `${key.name}: ${permisosDe(key).join(', ')}` });
        reply.header('Cache-Control', 'no-store');
        return reply.code(201).send({ key: vistaClave(key), secret });
      });

      admin.delete('/api/encargos-web-admin/keys/:id', { preHandler: requireSession }, async (req) => {
        const key = getClaveEncargos(idDe(req));
        if (!key) throw new EncargoError(404, 'not_found', 'La clave no existe.');
        revocarClaveEncargos(key.id);
        audit(req, 'encargos_key_revoked', { type: 'encargos_key', id: key.id, detail: key.name });
        return { ok: true };
      });
    });
  });
}
