/**
 * Reseñas de Google en las webs (`resenasgoogle.ts`): lo que pide la web de un
 * negocio, la elección de su ficha desde el Área de clientes y la clave de
 * Google Maps, que solo se escribe.
 */
import { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { AltaError, rehacerCookies } from '../altaweb';
import { requireAdmin, requireSession } from '../auth';
import { claveIp } from '../claveip';
import { listWorkspaceProjects, transaction } from '../db';
import { FalloEnlace, placeIdDeEnlace } from '../enlacegoogle';
import { portalAudit, portalAuth, portalError, requirePortalOwner } from '../portalauth';
import { rateLimit } from '../ratelimit';
import {
  CLAVE_MAPS_RE, RUTA_RESENAS, TOPE_DIARIO, anotarPeticion, enlaceDeFicha, claveDe, fichaDe, guardarClave, guardarFicha, quitarClave, quitarFicha, resenasParaLaWeb, usosDeHoy,
  webDeLaCuenta, websConResenas,
} from '../resenasgoogle';
import type { ServiceRow } from '../types';

const FALLO: Record<FalloEnlace, string> = {
  no_es_google: 'Ese enlace no es de Google Maps. Abre tu negocio en Google Maps, pulsa «Compartir» y copia el enlace.',
  sin_ficha: 'El enlace no lleva a un negocio concreto. Abre la ficha de tu negocio en Google Maps, pulsa «Compartir» y copia el enlace.',
  sin_respuesta: 'Google no ha respondido. Vuelve a intentarlo en unos minutos.',
};

/** `textsVersion`: la versión de los textos legales que el cliente tenía delante al guardar. */
const enlaceSchema = z.object({ link: z.string().trim().min(1).max(3000), textsVersion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).strict();
const claveSchema = z.object({ key: z.string().trim().regex(CLAVE_MAPS_RE, 'La clave de Google Maps empieza por «AIza» y tiene 39 caracteres.') }).strict();

/** El aviso de cookies sigue a las reseñas. Si no se puede cambiar ahora, nada de Google se carga sin permiso: no es un error de quien lo pide. */
const avisoAlDia = (req: FastifyRequest, servicioId: string) =>
  rehacerCookies(servicioId).catch((err) => req.log.warn({ err }, 'El aviso de cookies de la web no se ha actualizado'));

function vista(s: ServiceRow) {
  const ficha = fichaDe(s.id);
  return {
    id: s.id,
    name: s.name,
    domain: ((s.config as { domains?: string[] }).domains ?? [])[0] ?? '',
    listing: ficha ? { url: enlaceDeFicha(ficha.place_id), chosenAt: ficha.elegida_at } : null,
  };
}

/** Pública: la pide la web de un negocio, y Traefik solo la lleva desde sus dominios. */
export async function resenasPublicasRoutes(app: FastifyInstance): Promise<void> {
  // Una sola conexión no puede agotar los usos del día de las demás webs.
  const limite = rateLimit({ max: 20, windowMs: 3_600_000, key: (req) => `resenas:${claveIp(req.ip)}` });
  app.get(RUTA_RESENAS, { preHandler: limite }, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const sitio = req.headers['sec-fetch-site'];
    const datos = sitio === undefined || sitio === 'same-origin' ? resenasParaLaWeb(req.host) : null;
    return datos ?? reply.code(204).send();
  });
}

export async function portalResenasRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', portalAuth);
  const base = '/api/portal/accounts/:ws/reviews';
  const suya = (req: { params: unknown; portalWorkspace?: { id: string } | null }) =>
    webDeLaCuenta((req.params as { id: string }).id, req.portalWorkspace!.id);

  app.get(base, { preHandler: requirePortalOwner }, async (req) => ({
    // Sin su clave de Google, la web no puede mostrar nada: todavía no se ofrece.
    sites: websConResenas(listWorkspaceProjects(req.portalWorkspace!.id)).filter((s) => claveDe(s.id) !== null).map(vista),
  }));

  const limite = rateLimit({ max: 20, windowMs: 3_600_000, key: (req) => `resenas-enlace:${req.portalWorkspace?.id ?? claveIp(req.ip)}`, code: 'rate_limited' });
  app.put(`${base}/:id`, { preHandler: [requirePortalOwner, limite] }, async (req, reply) => {
    const web = suya(req);
    if (!web) return portalError(reply, 404, 'not_found', 'Esta web no muestra reseñas de Google.');
    const body = enlaceSchema.safeParse(req.body ?? {});
    if (!body.success) return portalError(reply, 400, 'validation', 'Pega el enlace de tu negocio en Google Maps.');
    const r = await placeIdDeEnlace(body.data.link);
    if ('fallo' in r) return portalError(reply, r.fallo === 'sin_respuesta' ? 502 : 400, r.fallo === 'sin_respuesta' ? 'google_unreachable' : 'link_invalid', FALLO[r.fallo]);
    // Se ha esperado a Google: la web puede haberse eliminado mientras tanto.
    if (!suya(req)) return portalError(reply, 404, 'not_found', 'Esta web no muestra reseñas de Google.');
    const anterior = fichaDe(web.id);
    transaction(() => {
      guardarFicha(web.id, r.placeId);
      anotarPeticion({ workspaceId: req.portalWorkspace!.id, serviceId: web.id, userId: req.portalUser!.id, textos: body.data.textsVersion });
    });
    try {
      // Sin su aviso de cookies, la web no puede enseñar nada de Google.
      await rehacerCookies(web.id);
    } catch (err) {
      // Quien recibe un error no puede encontrarse la ficha nueva en su web.
      if (anterior) guardarFicha(web.id, anterior.place_id, anterior.elegida_at);
      else quitarFicha(web.id);
      if (err instanceof AltaError) return portalError(reply, err.status, err.code, err.message);
      throw err;
    }
    portalAudit(req, 'portal_resenas_elegida', { type: 'service', id: web.id, detail: web.name });
    return vista(web);
  });

  app.delete(`${base}/:id`, { preHandler: requirePortalOwner }, async (req, reply) => {
    const web = suya(req);
    if (!web) return portalError(reply, 404, 'not_found', 'Esta web no muestra reseñas de Google.');
    if (quitarFicha(web.id)) {
      portalAudit(req, 'portal_resenas_quitada', { type: 'service', id: web.id, detail: web.name });
      await avisoAlDia(req, web.id);
    }
    return vista(web);
  });
}

export async function resenasAdminRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAdmin);
  const estado = () => ({
    usedToday: usosDeHoy(),
    dailyLimit: TOPE_DIARIO,
    sites: websConResenas().map((s) => ({ ...vista(s), projectId: s.project_id, hasKey: claveDe(s.id) !== null })),
  });
  const web = (req: { params: unknown }) => websConResenas().find((s) => s.id === (req.params as { id: string }).id);
  const NO_ESTA = 'Esta web no tiene activadas las reseñas de Google.';

  app.get('/api/google-reviews', async () => estado());

  app.put('/api/google-reviews/:id/key', { preHandler: requireSession }, async (req, reply) => {
    const s = web(req);
    if (!s) return reply.code(404).send({ error: NO_ESTA });
    const body = claveSchema.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'La clave no es válida.' });
    guardarClave(s.id, body.data.key);
    await avisoAlDia(req, s.id);
    audit(req, 'resenas_clave_guardada', { type: 'service', id: s.id, detail: s.name });
    return estado();
  });

  app.delete('/api/google-reviews/:id/key', { preHandler: requireSession }, async (req, reply) => {
    const s = web(req);
    if (!s) return reply.code(404).send({ error: NO_ESTA });
    if (quitarClave(s.id)) {
      audit(req, 'resenas_clave_eliminada', { type: 'service', id: s.id, detail: s.name });
      await avisoAlDia(req, s.id);
    }
    return estado();
  });
}
