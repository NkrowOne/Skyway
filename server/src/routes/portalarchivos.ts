/**
 * «Archivos de tu web» en el Área de clientes (`/api/portal/accounts/:ws/webs/:id/*`).
 *
 * Mismas reglas que `routes/portalcontrol.ts`: clave `skp_`, propietario
 * comprobado y un id de otra cuenta responde 404. Antes de cambiar nada el
 * cliente acepta el aviso de riesgo, y antes de cada tanda de cambios se guarda
 * una copia de la web. Lo que cambia se publica solo (`programarPublicacion`).
 */
import { Readable } from 'stream';
import { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import { servicioDeCuenta } from '../alojamientocliente';
import {
  AVISO_CASILLA,
  AVISO_TEXTO,
  aceptarAviso,
  anotarCambioDelCliente,
  avisoAceptado,
  copiaAntesDeCambiar,
  datosSftp,
  exigirNoProtegida,
  listarCopias,
  restaurarCopia,
  rutaProtegida,
} from '../archivosweb';
import { getPortalSettings } from '../brandmail';
import { getSiteAccess } from '../db';
import { enOtroServidor } from '../enotroservidor';
import { panelBaseUrl } from '../paneldomain';
import { portalAudit, portalAuth, portalClient, portalError, requirePortalOwner } from '../portalauth';
import { isWorkspaceActive } from '../quota';
import { accesoPublico, bytesSitio, emitirAcceso, programarPublicacion, publicacionProgramada, retirarAcceso } from '../sitioacceso';
import { ErrorSitio, abrirArchivo, borrarRuta, crearCarpeta, escribirArchivo, esBasura, listarCarpeta, moverRuta, normalizarRuta } from '../sitios';
import { skywayPublicUrl } from '../sso';
import type { ServiceRow } from '../types';
import { esWebSubida } from '../webestatica';
import { ErrorZip } from '../zip';
import { autoservicio, parseBody, validationErrors } from './portalgestion';

const ruta = z.string().max(1000);
const consulta = z.object({ path: ruta.default('') });
const carpetaSchema = z.object({ path: ruta.min(1) }).strict();
const moverSchema = z.object({ from: ruta.min(1), to: ruta.min(1) }).strict();
const aceptarSchema = z.object({ acepto: z.literal(true) }).strict();
const restaurarSchema = z.object({ copia: z.string().regex(/^\d{13}$/) }).strict();

const nombreDeCabecera = (nombre: string): string => nombre.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'archivo';

/** La web de la petición: estática, subida a Skyway y de esta cuenta. */
function webDe(req: FastifyRequest, reply: FastifyReply): ServiceRow | null {
  const { id } = req.params as { id: string };
  const found = servicioDeCuenta(req.portalWorkspace!.id, id);
  if (!found || !esWebSubida(found.service) || enOtroServidor(found.project.id)) {
    portalError(reply, 404, 'site_not_found', 'Los archivos de esta web no se pueden gestionar desde aquí. Solicita el cambio desde «Ayuda».');
    return null;
  }
  return found.service;
}

/** Lo que cambia algo: gestión activada, cuenta activa y aviso aceptado. */
function puedeCambiar(req: FastifyRequest, reply: FastifyReply, web: ServiceRow): boolean {
  if (!autoservicio(reply, 'hosting')) return false;
  const ws = req.portalWorkspace!;
  if (!isWorkspaceActive(ws)) {
    portalError(reply, 409, 'account_suspended', 'La cuenta está suspendida: la web no admite cambios.');
    return false;
  }
  if (!avisoAceptado(ws.id, web.id)) {
    portalError(reply, 409, 'risk_not_accepted', 'Antes de cambiar los archivos, acepta el aviso de riesgo.');
    return false;
  }
  return true;
}

export async function portalArchivosRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', portalAuth);
  app.addHook('preHandler', requirePortalOwner);

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof ErrorSitio) return portalError(reply, err.status, 'site_error', err.message);
    if (err instanceof ErrorZip) return portalError(reply, 400, 'site_error', err.message);
    if (err instanceof ZodError) return portalError(reply, 400, 'validation', 'Revisa los datos del formulario.', { errors: validationErrors(err) });
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
    if (status < 500) return portalError(reply, status, status === 413 ? 'payload_too_large' : 'validation', 'La petición no es válida.');
    req.log.error(err);
    return portalError(reply, 500, 'internal', 'Se ha producido un error interno. Vuelve a intentarlo más tarde.');
  });

  const base = '/api/portal/accounts/:ws/webs/:id';

  /** Guarda la copia, hace el cambio, lo anota y programa la publicación. */
  async function cambiar(req: FastifyRequest, web: ServiceRow, accion: string, detalle: string, hacer: () => Promise<unknown>): Promise<void> {
    await copiaAntesDeCambiar(web.id);
    await hacer();
    anotarCambioDelCliente(web.id);
    portalAudit(req, accion, { type: 'service', id: web.id, detail: `${web.name}: ${detalle}` });
    programarPublicacion(web.id);
  }

  app.get(`${base}/archivos`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web) return reply;
    const rel = normalizarRuta(consulta.parse(req.query).path);
    const entradas = (await listarCarpeta(web.id, rel)).filter((e) => !esBasura(e.name));
    reply.header('Cache-Control', 'no-store');
    return {
      web: { id: web.id, nombre: web.name },
      ruta: rel,
      entradas: entradas.map((e) => ({ ...e, protegido: rutaProtegida(web.id, rel ? `${rel}/${e.name}` : e.name) })),
      aviso: { aceptado: avisoAceptado(req.portalWorkspace!.id, web.id), texto: AVISO_TEXTO, casilla: AVISO_CASILLA },
      gestion: getPortalSettings().selfService.hosting,
      publicando: publicacionProgramada(web.id),
      copias: listarCopias(web.id),
      acceso: accesoPublico(getSiteAccess(web.id)),
      sftp: datosSftp(skywayPublicUrl() || panelBaseUrl(req)),
    };
  });

  app.get(`${base}/archivo`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web) return reply;
    const rel = normalizarRuta(consulta.parse(req.query).path);
    const archivo = await abrirArchivo(web.id, rel);
    // Contenido subido por el cliente: siempre como descarga, nunca como página.
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Length', archivo.size);
    reply.header('Content-Disposition', `attachment; filename="${nombreDeCabecera(rel.split('/').pop() ?? '')}"`);
    reply.header('Cache-Control', 'no-store');
    return reply.send(archivo.stream);
  });

  app.post(`${base}/aceptar`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web) return reply;
    if (!autoservicio(reply, 'hosting')) return reply;
    if (!parseBody(aceptarSchema, req.body, reply)) return reply;
    const user = req.portalUser!;
    aceptarAviso({ workspaceId: req.portalWorkspace!.id, serviceId: web.id, userId: user.id, email: user.email, ip: portalClient(req).ip || null });
    portalAudit(req, 'site_risk_accepted', { type: 'service', id: web.id, detail: web.name });
    return { ok: true };
  });

  app.post(`${base}/carpeta`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web || !puedeCambiar(req, reply, web)) return reply;
    const body = parseBody(carpetaSchema, req.body, reply);
    if (!body) return reply;
    const rel = normalizarRuta(body.path);
    await cambiar(req, web, 'site_folder_created', rel, () => crearCarpeta(web.id, rel));
    return { ok: true };
  });

  app.post(`${base}/mover`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web || !puedeCambiar(req, reply, web)) return reply;
    const body = parseBody(moverSchema, req.body, reply);
    if (!body) return reply;
    const de = normalizarRuta(body.from);
    const a = normalizarRuta(body.to);
    exigirNoProtegida(web.id, de);
    exigirNoProtegida(web.id, a);
    await cambiar(req, web, 'site_moved', `${de} → ${a}`, () => moverRuta(web.id, de, a));
    return { ok: true };
  });

  app.post(`${base}/eliminar`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web || !puedeCambiar(req, reply, web)) return reply;
    const body = parseBody(carpetaSchema, req.body, reply);
    if (!body) return reply;
    const rel = normalizarRuta(body.path);
    exigirNoProtegida(web.id, rel);
    await cambiar(req, web, 'site_deleted', rel, () => borrarRuta(web.id, rel));
    return { ok: true };
  });

  app.post(`${base}/restaurar`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web || !puedeCambiar(req, reply, web)) return reply;
    const body = parseBody(restaurarSchema, req.body, reply);
    if (!body) return reply;
    await restaurarCopia(web, body.copia);
    anotarCambioDelCliente(web.id);
    portalAudit(req, 'site_restored', { type: 'service', id: web.id, detail: `${web.name}: copia del ${new Date(Number(body.copia)).toISOString()}` });
    programarPublicacion(web.id);
    return { ok: true };
  });

  app.post(`${base}/acceso`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web || !puedeCambiar(req, reply, web)) return reply;
    const habia = !!getSiteAccess(web.id);
    const cred = emitirAcceso(web, req.portalUser!.email);
    portalAudit(req, habia ? 'site_access_rotated' : 'site_access_created', { type: 'service', id: web.id, detail: `${web.name} (${cred.username})` });
    reply.header('Cache-Control', 'no-store');
    return { usuario: cred.username, contrasena: cred.password };
  });

  // Revocar no se desactiva nunca.
  app.delete(`${base}/acceso`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web) return reply;
    if (retirarAcceso(web.id)) portalAudit(req, 'site_access_revoked', { type: 'service', id: web.id, detail: web.name });
    return { ok: true };
  });

  // La subida va aparte: el cuerpo es el archivo, del tipo que sea, sin analizar.
  app.register(async (subidas) => {
    subidas.removeAllContentTypeParsers();
    subidas.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
    subidas.put(`${base}/archivo`, async (req, reply) => {
      const web = webDe(req, reply);
      if (!web || !puedeCambiar(req, reply, web)) return reply;
      const rel = normalizarRuta(consulta.parse(req.query).path);
      exigirNoProtegida(web.id, rel);
      const origen = req.body instanceof Readable ? req.body : Buffer.alloc(0);
      await cambiar(req, web, 'site_uploaded', rel, () => escribirArchivo(web.id, rel, origen, { bytesSitio: bytesSitio(web) }));
      return reply.code(201).send({ ok: true });
    });
  });
}
