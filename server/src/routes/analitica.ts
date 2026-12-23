/**
 * Analítica completa de las webs propias (docs/ANALITICA.md), para el panel. El
 * recuento de todas las visitas, sin cookies, está en `routes/visitas.ts`.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { accessibleProjectRows, assertProjectAccess, currentUser, requireAdmin, requireAuth } from '../auth';
import { getService, getSetting, listProjects, listServicesForProjects } from '../db';
import { dominioPrincipal } from '../dominioprincipal';
import { borrarRecorridos } from '../medicion/almacen';
import { pruebaDe, resumenDePruebas } from '../medicion/prueba';
import { NUMERO_RE } from '../medicion/recogida';
import { almacen, consultor } from '../medicion/webs';
import type { ServiceRow } from '../types';
import { MAX_DIAS_CONSULTA } from '../visitas';
import { guardaPruebaCookies, mideRecorridos } from '../visitasregla';

const periodoSchema = z.object({ days: z.coerce.number().int().min(1).max(MAX_DIAS_CONSULTA).default(30) });
const visitasSchema = periodoSchema.extend({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  contact: z.enum(['1']).optional(),
  path: z.string().startsWith('/').max(200).optional(),
});

const REVISA = 'Revisa los parámetros de la consulta.';

const web = (s: ServiceRow) => ({
  id: s.id,
  name: s.name,
  domain: dominioPrincipal((s.config as { domains?: string[] }).domains, getSetting('rootDomain')),
});

export async function analiticaRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);

  /** La web de la ruta y los ficheros, o la respuesta ya enviada. */
  const recurso = (req: FastifyRequest, reply: FastifyReply) => {
    const service = getService((req.params as { id: string }).id);
    const a = almacen();
    if (!service || !a || !mideRecorridos(service)) {
      void reply.code(404).send({ error: 'Esta web no tiene la analítica completa.' });
      return null;
    }
    return assertProjectAccess(req, reply, service.project_id) ? { a, service } : null;
  };

  app.get('/api/analytics', async (req, reply) => {
    const q = periodoSchema.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: REVISA });
    const a = almacen();
    const proyectos = accessibleProjectRows(currentUser(req)!, listProjects()).map((p) => p.id);
    const webs = a ? [...listServicesForProjects(proyectos).values()].flat().filter(mideRecorridos) : [];
    if (webs.length === 0) return { period: q.data.days, sites: [] };
    const datos = await consultor.consultar('resumenes', webs.map((s) => s.id), q.data.days);
    return { period: q.data.days, sites: webs.map((s, i) => ({ ...web(s), ...datos[i] })) };
  });

  app.get('/api/analytics/:id', async (req, reply) => {
    const q = periodoSchema.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: REVISA });
    const r = recurso(req, reply);
    if (!r) return reply;
    return { period: q.data.days, site: { ...web(r.service), ...(await consultor.consultar('detalle', r.service.id, q.data.days)) } };
  });

  app.get('/api/analytics/:id/visits', async (req, reply) => {
    const q = visitasSchema.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: REVISA });
    const r = recurso(req, reply);
    if (!r) return reply;
    return { period: q.data.days, ...(await consultor.consultar('visitas', r.service.id, q.data.days, q.data.page, { contact: q.data.contact === '1', path: q.data.path })) };
  });

  app.get('/api/analytics/:id/visits.csv', async (req, reply) => {
    const q = periodoSchema.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: REVISA });
    const r = recurso(req, reply);
    if (!r) return reply;
    const csv = await consultor.consultar('visitasCsv', r.service.id, q.data.days);
    audit(req, 'analitica_descargada', { type: 'service', id: r.service.id, detail: `${r.service.name}: ${q.data.days} días` });
    return reply
      .type('text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="visitas.csv"')
      .send(csv);
  });

  // Solicitudes de acceso y supresión (RGPD): la persona da su número, que ve en «Preferencias de cookies».
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    admin.get('/api/analytics/:id/visitors/:number', async (req, reply) => {
      const r = recurso(req, reply);
      if (!r) return reply;
      const { number } = req.params as { number: string };
      const datos = NUMERO_RE.test(number) ? await consultor.consultar('datosDeVisitante', r.service.id, number) : null;
      if (!datos) return reply.code(404).send({ error: 'No hay datos de ese número de visitante.' });
      audit(req, 'analitica_visitante_consultado', { type: 'service', id: r.service.id, detail: r.service.name });
      return datos;
    });

    admin.delete('/api/analytics/:id/visitors/:number', async (req, reply) => {
      const r = recurso(req, reply);
      if (!r) return reply;
      const { number } = req.params as { number: string };
      // La prueba del permiso se conserva con su fecha de retirada; los recorridos, no.
      const retirar = r.a.medicion.prepare('UPDATE permisos SET retirado_at = COALESCE(retirado_at, ?) WHERE numero = ? AND web = ?');
      if (retirar.run(Date.now(), number, r.service.id).changes === 0) return reply.code(404).send({ error: 'No hay datos de ese número de visitante.' });
      await borrarRecorridos(r.a, 'numero = ?', number);
      audit(req, 'analitica_visitante_borrado', { type: 'service', id: r.service.id, detail: r.service.name });
      return { ok: true };
    });

    // La prueba del permiso de cookies. También con el registro desactivado o la web eliminada: lo guardado sigue siendo la prueba.
    admin.get('/api/analytics/:id/consents', async (req, reply) => {
      const q = z.object({ number: z.string().regex(NUMERO_RE).optional() }).safeParse(req.query);
      if (!q.success) return reply.code(400).send({ error: REVISA });
      const { id } = req.params as { id: string };
      const service = getService(id);
      const a = almacen();
      const versions = a ? resumenDePruebas(a, id) : [];
      const consent = a && q.data.number ? pruebaDe(a, id, q.data.number) : null;
      if (!a || (!service && versions.length === 0 && !consent)) return reply.code(404).send({ error: 'No hay ningún registro de permisos de esta web.' });
      if (service && !assertProjectAccess(req, reply, service.project_id)) return reply;
      if (!q.data.number) return { recording: !!service && guardaPruebaCookies(service), versions };
      if (!consent) return reply.code(404).send({ error: 'No hay ningún permiso con ese número.' });
      audit(req, 'prueba_cookies_consultada', { type: 'service', id, detail: service?.name ?? consent.domain ?? '' });
      return { consent };
    });
  });
}
