/**
 * «Archivos de tu web» en el Área de clientes (`/api/portal/accounts/:ws/webs/:id/*`).
 *
 * Mismas reglas que `routes/portalcontrol.ts`: clave `skp_`, propietario
 * comprobado y un id de otra cuenta responde 404. Está apagado hasta que se
 * activa en Ajustes (`selfService.files`). Antes de cambiar nada el cliente
 * acepta el aviso de riesgo, y antes de cada tanda de cambios se guarda una
 * copia de la web. Lo que cambia se publica solo (`programarPublicacion`).
 */
import { PassThrough, Readable } from 'stream';
import { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import { servicioDeCuenta } from '../alojamientocliente';
import {
  AVISO_CASILLA,
  AVISO_TEXTO,
  TEXTO_DIRECCION_DE_MARCA,
  aceptarAviso,
  anotarCambioDelCliente,
  avisarContrasenaWeb,
  avisoAceptado,
  copiaAntesDeCambiar,
  datosSftp,
  enDireccionDeMarca,
  exigirNoProtegida,
  huellaSftp,
  listarCopias,
  motivoSinCambios,
  protegidosDe,
  restaurarCopia,
} from '../archivosweb';
import { getPortalSettings } from '../brandmail';
import { getSiteAccess } from '../db';
import { enOtroServidor } from '../enotroservidor';
import { panelBaseUrl } from '../paneldomain';
import { portalAudit, portalAuth, portalClient, portalError, requirePortalOwner } from '../portalauth';
import { rateLimit } from '../ratelimit';
import { accesoPublico, bytesSitio, emitirAcceso, programarPublicacion, publicacionProgramada, retirarAcceso } from '../sitioacceso';
import {
  ErrorSitio,
  MAX_BYTES_ARCHIVO,
  abrirArchivo,
  borrarRuta,
  copiarRuta,
  crearCarpeta,
  escribirArchivo,
  esBasura,
  exportarZip,
  conZipRecibido,
  reservarDescarga,
  TEXTO_DEMASIADAS_DESCARGAS,
  importarZip,
  infoRuta,
  listarSitio,
  moverRuta,
  normalizarRuta,
} from '../sitios';
import { skywayPublicUrl } from '../sso';
import type { ServiceRow } from '../types';
import { esWebSubida } from '../webestatica';
import { ErrorZip } from '../zip';
import { autoservicio, parseBody, validationErrors } from './portalgestion';

const ruta = z.string().max(1000);
const consulta = z.object({ path: ruta.default('') });
const arbolSchema = z.object({ entradas: z.enum(['0', '1']).default('1') });
const carpetaSchema = z.object({ path: ruta.min(1) }).strict();
/** Cuántos archivos o carpetas se cambian en una petición. */
const MAX_A_LA_VEZ = 500;
const eliminarSchema = z.object({ paths: z.array(ruta.min(1)).min(1).max(MAX_A_LA_VEZ) }).strict();
const moverSchema = z
  .object({ items: z.array(z.object({ from: ruta.min(1), to: ruta.min(1) }).strict()).min(1).max(MAX_A_LA_VEZ), sobrescribir: z.boolean().default(false) })
  .strict();
const aceptarSchema = z.object({ acepto: z.literal(true) }).strict();
const restaurarSchema = z.object({ copia: z.string().regex(/^\d{13}$/) }).strict();
const zipSchema = z.object({ path: z.union([ruta.min(1), z.array(ruta.min(1)).min(1).max(MAX_A_LA_VEZ)]), base: ruta.default('') });
/** Lo que admite una tanda de subida: el Área envía los archivos en ZIP. */
const MAX_BYTES_LOTE = 30 * 1024 * 1024;

/** Restaurar copia y extrae la web entera: pocas veces por hora. */
const limiteRestaurar = rateLimit({
  max: 5,
  windowMs: 60 * 60_000,
  key: (req) => `restaurar:${(req.params as { id?: string }).id ?? ''}`,
  code: 'rate_limited',
});

const nombreDeCabecera = (nombre: string): string => nombre.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'archivo';

/**
 * La web de la petición: estática, subida a Skyway y de esta cuenta. Con
 * `siempre` (cortar el acceso), aunque la gestión esté apagada.
 */
function webDe(req: FastifyRequest, reply: FastifyReply, { siempre = false } = {}): ServiceRow | null {
  if (!siempre && !autoservicio(reply, 'files')) return null;
  const { id } = req.params as { id: string };
  const found = servicioDeCuenta(req.portalWorkspace!.id, id);
  if (!found || !esWebSubida(found.service) || enOtroServidor(found.project.id)) {
    portalError(reply, 404, 'site_not_found', 'Los archivos de esta web no se pueden gestionar desde aquí. Solicita el cambio desde «Ayuda».');
    return null;
  }
  if (!siempre && enDireccionDeMarca(found.service)) {
    portalError(reply, 403, 'brand_address', TEXTO_DIRECCION_DE_MARCA);
    return null;
  }
  return found.service;
}

/** Lo que cambia algo: cuenta activa y sin cortes, y aviso aceptado. */
function puedeCambiar(req: FastifyRequest, reply: FastifyReply, web: ServiceRow): boolean {
  const motivo = motivoSinCambios(web);
  if (motivo) {
    portalError(reply, 409, motivo.code, motivo.message);
    return false;
  }
  if (!avisoAceptado(req.portalWorkspace!.id, web.id)) {
    portalError(reply, 409, 'risk_not_accepted', 'Antes de cambiar los archivos, acepta el aviso de riesgo.');
    return false;
  }
  return true;
}

export async function portalArchivosRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', portalAuth);
  app.addHook('preHandler', requirePortalOwner);

  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof ErrorSitio) {
      // El Área dice cosas distintas para «no cabe» y «espera», así que van con su código.
      const code = err.status === 413 ? 'site_full' : err.status === 429 ? 'rate_limited' : 'site_error';
      return portalError(reply, err.status, code, err.message);
    }
    if (err instanceof ErrorZip) return portalError(reply, 400, 'site_error', err.message);
    if (err instanceof ZodError) return portalError(reply, 400, 'validation', 'Revisa los datos del formulario.', { errors: validationErrors(err) });
    const status = typeof err.statusCode === 'number' && err.statusCode >= 400 ? err.statusCode : 500;
    if (status < 500) return portalError(reply, status, status === 413 ? 'payload_too_large' : 'validation', 'La petición no es válida.');
    req.log.error(err);
    return portalError(reply, 500, 'internal', 'Se ha producido un error interno. Vuelve a intentarlo más tarde.');
  });

  const base = '/api/portal/accounts/:ws/webs/:id';

  /**
   * Guarda la copia, hace el cambio, lo anota y programa la publicación. Si el
   * cambio se queda a medias, lo hecho también se anota y se publica.
   */
  async function cambiar<T>(req: FastifyRequest, web: ServiceRow, accion: string, detalle: string, hacer: () => Promise<T>): Promise<T> {
    await copiaAntesDeCambiar(web.id);
    try {
      return await hacer();
    } finally {
      anotarCambioDelCliente(web.id);
      portalAudit(req, accion, { type: 'service', id: web.id, detail: `${web.name}: ${detalle}`.slice(0, 500) });
      programarPublicacion(web.id);
    }
  }

  const resumir = (rutas: string[]): string => `${rutas.slice(0, 5).join(', ')}${rutas.length > 5 ? ` y ${rutas.length - 5} más` : ''}`;

  /** Mover y copiar: se comprueba todo antes de tocar nada. */
  async function trasladar(req: FastifyRequest, reply: FastifyReply, copiar: boolean): Promise<FastifyReply | { ok: true }> {
    const web = webDe(req, reply);
    if (!web || !puedeCambiar(req, reply, web)) return reply;
    const body = parseBody(moverSchema, req.body, reply);
    if (!body) return reply;
    const items = body.items.map((i) => ({ de: normalizarRuta(i.from), a: normalizarRuta(i.to) }));
    for (const { de, a } of items) {
      exigirNoProtegida(web.id, de);
      exigirNoProtegida(web.id, a);
      if (!(await infoRuta(web.id, de))) throw new ErrorSitio(`«${de}» ya no existe.`, 404);
      if (!body.sobrescribir && (await infoRuta(web.id, a))) throw new ErrorSitio(`Ya existe «${a}».`, 409);
      // Sustituir una carpeta por un archivo se llevaría todo lo que tiene dentro.
      if (body.sobrescribir && (await infoRuta(web.id, a))?.type === 'dir') throw new ErrorSitio(`Ya existe una carpeta «${a}».`, 409);
    }
    const accion = copiar ? 'site_copied' : 'site_moved';
    await cambiar(req, web, accion, resumir(items.map((i) => `${i.de} → ${i.a}`)), async () => {
      for (const { de, a } of items) {
        if (copiar) await copiarRuta(web.id, de, a, body.sobrescribir, { bytesSitio: bytesSitio(web) });
        else await moverRuta(web.id, de, a, body.sobrescribir);
      }
    });
    return { ok: true };
  }

  app.get(`${base}/arbol`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web) return reply;
    const conEntradas = arbolSchema.parse(req.query).entradas === '1';
    const todo = conEntradas ? await listarSitio(web.id) : null;
    const motivo = motivoSinCambios(web);
    reply.header('Cache-Control', 'no-store');
    return {
      web: { id: web.id, nombre: web.name },
      carpetas: todo?.dirs.filter((d) => !esBasura(d)) ?? [],
      // En filas cortas: una web grande son miles de archivos.
      archivos: todo?.files.filter((f) => !esBasura(f.path)).map((f) => [f.path, f.size, f.mtime]) ?? [],
      protegidos: await protegidosDe(web.id),
      aviso: { aceptado: avisoAceptado(req.portalWorkspace!.id, web.id), texto: AVISO_TEXTO, casilla: AVISO_CASILLA },
      gestion: !motivo,
      motivo: motivo?.message ?? null,
      publicando: publicacionProgramada(web.id),
      copias: listarCopias(web.id),
      acceso: accesoPublico(getSiteAccess(web.id)),
      sftp: { ...datosSftp(skywayPublicUrl() || panelBaseUrl(req)), huella: await huellaSftp() },
      limites: { bytes: bytesSitio(web), archivo: MAX_BYTES_ARCHIVO },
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

  // Varios archivos o carpetas, en un ZIP.
  app.get(`${base}/zip`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web) return reply;
    const q = zipSchema.parse(req.query);
    const carpeta = normalizarRuta(q.base);
    const rutas = [q.path].flat().map((r) => normalizarRuta(r));
    const soltar = reservarDescarga(req.portalWorkspace!.id);
    if (!soltar) return portalError(reply, 429, 'rate_limited', TEXTO_DEMASIADAS_DESCARGAS);
    const salida = new PassThrough();
    void exportarZip(web.id, salida, { rutas, base: carpeta })
      .then(
        () => salida.end(),
        (err: Error) => salida.destroy(err),
      )
      .finally(soltar);
    reply.header('Content-Type', 'application/zip');
    reply.header('Content-Disposition', `attachment; filename="${nombreDeCabecera(web.name)}.zip"`);
    reply.header('Cache-Control', 'no-store');
    return reply.send(salida);
  });

  app.post(`${base}/aceptar`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web) return reply;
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
    exigirNoProtegida(web.id, rel);
    await cambiar(req, web, 'site_folder_created', rel, () => crearCarpeta(web.id, rel));
    return { ok: true };
  });

  app.post(`${base}/mover`, (req, reply) => trasladar(req, reply, false));
  app.post(`${base}/copiar`, (req, reply) => trasladar(req, reply, true));

  app.post(`${base}/eliminar`, async (req, reply) => {
    const web = webDe(req, reply);
    if (!web || !puedeCambiar(req, reply, web)) return reply;
    const body = parseBody(eliminarSchema, req.body, reply);
    if (!body) return reply;
    const rutas = body.paths.map((r) => normalizarRuta(r));
    for (const rel of rutas) exigirNoProtegida(web.id, rel);
    await cambiar(req, web, 'site_deleted', resumir(rutas), async () => {
      for (const rel of rutas) await borrarRuta(web.id, rel);
    });
    return { ok: true };
  });

  app.post(`${base}/restaurar`, { preHandler: limiteRestaurar }, async (req, reply) => {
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
    avisarContrasenaWeb(web, req.portalUser!.email, habia);
    reply.header('Cache-Control', 'no-store');
    return { usuario: cred.username, contrasena: cred.password };
  });

  // Revocar no se desactiva nunca.
  app.delete(`${base}/acceso`, async (req, reply) => {
    const web = webDe(req, reply, { siempre: true });
    if (!web) return reply;
    if (retirarAcceso(web.id)) portalAudit(req, 'site_access_revoked', { type: 'service', id: web.id, detail: web.name });
    return { ok: true };
  });

  // Las subidas van aparte: el cuerpo es el archivo (o el ZIP), sin analizar.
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

    /** Muchos archivos de una vez, en un ZIP que se extrae en `carpeta`. */
    subidas.post(`${base}/lote`, async (req, reply) => {
      const web = webDe(req, reply);
      if (!web || !puedeCambiar(req, reply, web)) return reply;
      const carpeta = normalizarRuta((req.query as { carpeta?: string }).carpeta ?? '');
      if (!(req.body instanceof Readable)) return portalError(reply, 400, 'validation', 'No ha llegado ningún archivo.');
      return conZipRecibido(web.id, req.body, MAX_BYTES_LOTE, async (tmp) => {
        const res = await cambiar(req, web, 'site_uploaded', `${carpeta || '/'} (varios archivos)`, () =>
          importarZip(web.id, tmp, {
            reemplazar: false,
            quitarRaiz: false,
            destino: carpeta,
            bytesSitio: bytesSitio(web),
            validar: async (rel) => {
              exigirNoProtegida(web.id, rel);
              if ((await infoRuta(web.id, rel))?.type === 'dir') throw new ErrorSitio(`Ya existe una carpeta con el nombre «${rel}».`, 409);
            },
          }),
        );
        return reply.code(201).send({ ok: true, archivos: res.files });
      });
    });
  });
}
