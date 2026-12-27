import fs from 'fs';
import { Readable } from 'stream';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  accesoEquipo,
  accesosAbiertos,
  cambioDelCliente,
  datosSftp,
  emitirAccesoEquipo,
  retirarAccesoEquipo,
} from '../archivosweb';
import { assertProjectAccess, currentUser, requireAdmin, requireAuth, requireSession } from '../auth';
import { esWebDePrueba, pideAprobacion } from '../borradosintoken';
import { audit } from '../audit';
import { getProject, getService, getSiteAccess, lastSuccessfulBuildKey, lastSuccessfulImage } from '../db';
import { claveWebSubida } from '../deploy/deployer';
import { panelBaseUrl } from '../paneldomain';
import { isWorkspaceActive, workspaceOfProject } from '../quota';
import {
  accesoPublico,
  bytesSitio,
  emitirAcceso,
  publicacionProgramada,
  publicarWeb,
  retirarAcceso,
  verificarAcceso,
} from '../sitioacceso';
import {
  abrirArchivo,
  borrarRuta,
  crearCarpeta,
  ErrorSitio,
  esBasura,
  exportarZip,
  guardarTemporal,
  importarZip,
  listarSitio,
  MAX_ARCHIVOS_SITIO,
  MAX_BYTES_ARCHIVO,
  MAX_BYTES_ZIP,
  moverRuta,
  normalizarRuta,
  escribirArchivo,
} from '../sitios';
import { ProjectRow, ServiceRow } from '../types';
import { fmtBytesEs } from '../util';
import { esWebSubida } from '../webestatica';
import { ErrorZip } from '../zip';

/**
 * Contenido de las webs estáticas subidas a Skyway: listar, subir (archivos
 * sueltos o un ZIP), mover, eliminar, descargar y publicar. Es el gestor de
 * archivos de la web; lo que se sube no se sirve hasta que se publica, y cada
 * publicación es un despliegue normal del servicio.
 *
 * Dos formas de entrar, con las mismas operaciones por debajo (`sitios.ts`):
 *  - el panel o un token de API, con acceso al proyecto;
 *  - las credenciales propias de la web (`sitioacceso.ts`), que solo alcanzan
 *    su contenido: `/api/hosting/deploy` aquí y WebDAV en `routes/webdav.ts`.
 */

interface Encontrado {
  service: ServiceRow;
  project: ProjectRow;
}

/** La web de la ruta, si existe, es una web subida y quien pide tiene acceso a su proyecto. */
function cargar(req: FastifyRequest, reply: FastifyReply): Encontrado | null {
  const { id } = req.params as { id: string };
  const service = getService(id);
  const project = service ? getProject(service.project_id) : undefined;
  if (!service || !project) {
    reply.code(404).send({ error: 'Servicio no encontrado' });
    return null;
  }
  if (!assertProjectAccess(req, reply, project.id)) return null;
  if (!esWebSubida(service)) {
    reply.code(400).send({ error: 'Este servicio no es una web estática subida a Skyway.', code: 'no_es_web' });
    return null;
  }
  return { service, project };
}

/** Con la cuenta suspendida no se sube ni se publica (lo que ya está publicado sigue en marcha). */
function suspendido(reply: FastifyReply, project: ProjectRow): boolean {
  const ws = workspaceOfProject(project.id);
  if (ws && !isWorkspaceActive(ws)) {
    reply.code(403).send({ error: 'La cuenta está suspendida: las operaciones están detenidas hasta reactivarla.' });
    return true;
  }
  return false;
}

/** Traduce un fallo del almacén o del ZIP al código HTTP que le corresponde. */
export function enviarErrorSitio(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof ErrorSitio) return reply.code(err.status).send({ error: err.message });
  if (err instanceof ErrorZip) return reply.code(400).send({ error: err.message });
  throw err;
}

function accesoEquipoPublico(serviceId: string): { username: string; expiresAt: number; lastUsedAt: number | null } | null {
  const a = accesoEquipo(serviceId);
  return a && a.expires_at > Date.now() ? { username: a.username, expiresAt: a.expires_at, lastUsedAt: a.last_used_at } : null;
}

/** Página que se sirve en la raíz: index.html o, si no hay, la única página de la raíz. */
function paginaDeInicio(rutas: string[]): string | null {
  const raiz = rutas.filter((r) => !r.includes('/'));
  if (raiz.includes('index.html')) return 'index.html';
  if (raiz.includes('index.htm')) return 'index.htm';
  const paginas = raiz.filter((r) => /\.html?$/i.test(r));
  return paginas.length === 1 ? paginas[0] : null;
}

function cuerpoComoFlujo(req: FastifyRequest): Readable | null {
  const body = req.body as unknown;
  return body instanceof Readable ? body : null;
}

/** Deja un nombre de fichero seguro para la cabecera Content-Disposition. */
function nombreDeCabecera(nombre: string): string {
  return nombre.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120) || 'archivo';
}

/**
 * Recibe un ZIP, lo extrae en la web y borra el temporal. `reemplazar`
 * sustituye todo el contenido por el del ZIP.
 */
async function recibirZip(service: ServiceRow, origen: Readable, reemplazar: boolean) {
  const tmp = await guardarTemporal(service.id, origen, MAX_BYTES_ZIP);
  try {
    return await importarZip(service.id, tmp, { reemplazar, bytesSitio: bytesSitio(service) });
  } finally {
    await fs.promises.rm(tmp, { force: true });
  }
}

export async function sitioRoutes(app: FastifyInstance): Promise<void> {
  // ---------- panel y tokens de API: operaciones con cuerpo JSON ----------
  app.register(async (scope) => {
    scope.addHook('preHandler', requireAuth);

    /** Estado de la web: sus archivos, lo que ocupa, si hay cambios sin publicar y sus credenciales. */
    scope.get('/api/services/:id/site', async (req, reply) => {
      const found = cargar(req, reply);
      if (!found) return reply;
      const { service } = found;
      const todo = await listarSitio(service.id);
      const files = todo.files.filter((f) => !esBasura(f.path));
      const publicada = lastSuccessfulImage(service.id) !== null;
      const base = panelBaseUrl(req);
      return {
        files,
        dirs: todo.dirs.filter((d) => !esBasura(d)),
        bytes: todo.bytes,
        index: paginaDeInicio(files.map((f) => f.path)),
        // Lo que hay en el almacén (o sus opciones) no es lo que está publicado.
        pending: (await claveWebSubida(service)) !== lastSuccessfulBuildKey(service.id),
        published: publicada,
        // Cambios hechos con credenciales que se publican solos en unos segundos.
        scheduled: publicacionProgramada(service.id),
        limits: {
          siteBytes: bytesSitio(service),
          fileBytes: MAX_BYTES_ARCHIVO,
          zipBytes: MAX_BYTES_ZIP,
          files: MAX_ARCHIVOS_SITIO,
        },
        access: accesoPublico(getSiteAccess(service.id)),
        // Acceso por programa (FileZilla): dónde conectar, la clave del equipo y si el cliente ha tocado la web.
        sftp: datosSftp(base),
        teamAccess: accesoEquipoPublico(service.id),
        clientChangedAt: cambioDelCliente(service.id),
        endpoints: { dav: `${base}/dav/`, deploy: `${base}/api/hosting/deploy` },
      };
    });

    scope.post('/api/services/:id/site/delete', async (req, reply) => {
      const found = cargar(req, reply);
      if (!found) return reply;
      if (suspendido(reply, found.project)) return reply;
      if (!esWebDePrueba(found.project.id, found.service) && pideAprobacion(req, reply, 'borrar_archivos')) return reply;
      const body = z.object({ paths: z.array(z.string().max(2000)).min(1).max(1000) }).parse(req.body);
      try {
        let borrados = 0;
        for (const raw of body.paths) {
          if (await borrarRuta(found.service.id, normalizarRuta(raw))) borrados += 1;
        }
        audit(req, 'site_deleted', {
          type: 'service',
          id: found.service.id,
          detail: `${found.service.name}: ${body.paths.slice(0, 5).join(', ')}${body.paths.length > 5 ? ` y ${body.paths.length - 5} más` : ''}`,
        });
        return { ok: true, deleted: borrados };
      } catch (err) {
        return enviarErrorSitio(reply, err);
      }
    });

    scope.post('/api/services/:id/site/move', async (req, reply) => {
      const found = cargar(req, reply);
      if (!found) return reply;
      if (suspendido(reply, found.project)) return reply;
      const body = z
        .object({ from: z.string().min(1).max(2000), to: z.string().min(1).max(2000), overwrite: z.boolean().default(false) })
        .parse(req.body);
      try {
        await moverRuta(found.service.id, normalizarRuta(body.from), normalizarRuta(body.to), body.overwrite);
        audit(req, 'site_moved', { type: 'service', id: found.service.id, detail: `${found.service.name}: ${body.from} → ${body.to}` });
        return { ok: true };
      } catch (err) {
        return enviarErrorSitio(reply, err);
      }
    });

    scope.post('/api/services/:id/site/mkdir', async (req, reply) => {
      const found = cargar(req, reply);
      if (!found) return reply;
      if (suspendido(reply, found.project)) return reply;
      const body = z.object({ path: z.string().min(1).max(2000) }).parse(req.body);
      try {
        await crearCarpeta(found.service.id, normalizarRuta(body.path));
        return { ok: true };
      } catch (err) {
        return enviarErrorSitio(reply, err);
      }
    });

    /** Un archivo de la web: su contenido tal cual (el editor del panel y las descargas). */
    scope.get('/api/services/:id/site/file', async (req, reply) => {
      const found = cargar(req, reply);
      if (!found) return reply;
      const query = z.object({ path: z.string().min(1).max(2000), download: z.string().optional() }).parse(req.query);
      try {
        const rel = normalizarRuta(query.path);
        const archivo = await abrirArchivo(found.service.id, rel);
        reply.header('Content-Length', archivo.size);
        // Nunca como HTML: es contenido que sube el usuario y se serviría en el
        // origen del panel, con la sesión del panel.
        reply.type('application/octet-stream');
        reply.header('Content-Disposition', `attachment; filename="${nombreDeCabecera(rel.split('/').pop() ?? '')}"`);
        return reply.send(archivo.stream);
      } catch (err) {
        return enviarErrorSitio(reply, err);
      }
    });

    /** Toda la web en un ZIP (copia de seguridad, o para llevársela). */
    scope.get('/api/services/:id/site/download', async (req, reply) => {
      const found = cargar(req, reply);
      if (!found) return reply;
      audit(req, 'site_downloaded', { type: 'service', id: found.service.id, detail: found.service.name });
      reply.hijack();
      reply.raw.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${nombreDeCabecera(found.service.slug)}.zip"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      try {
        await exportarZip(found.service.id, reply.raw);
      } catch (err) {
        req.log.warn({ err }, 'No se pudo completar la descarga de la web');
      } finally {
        reply.raw.end();
      }
      return reply;
    });

    /** Publica el contenido actual: un despliegue normal del servicio. */
    scope.post('/api/services/:id/site/publish', async (req, reply) => {
      const found = cargar(req, reply);
      if (!found) return reply;
      if (suspendido(reply, found.project)) return reply;
      const deployment = publicarWeb(found.service.id, 'publicacion');
      audit(req, 'site_published', { type: 'service', id: found.service.id, detail: found.service.name });
      reply.code(202);
      return { deployment };
    });

    /**
     * Crea las credenciales de la web o le pone una contraseña nueva. La
     * contraseña viaja en esta respuesta y en ninguna otra.
     */
    scope.post('/api/services/:id/site/access', async (req, reply) => {
      const found = cargar(req, reply);
      if (!found) return reply;
      if (suspendido(reply, found.project)) return reply;
      const habia = !!getSiteAccess(found.service.id);
      const cred = emitirAcceso(found.service, currentUser(req)?.email ?? null);
      audit(req, habia ? 'site_access_rotated' : 'site_access_created', {
        type: 'service',
        id: found.service.id,
        detail: `${found.service.name} (${cred.username})`,
      });
      reply.header('Cache-Control', 'no-store');
      return { username: cred.username, password: cred.password };
    });

    scope.delete('/api/services/:id/site/access', async (req, reply) => {
      const found = cargar(req, reply);
      if (!found) return reply;
      if (retirarAcceso(found.service.id)) {
        audit(req, 'site_access_revoked', { type: 'service', id: found.service.id, detail: found.service.name });
      }
      return { ok: true };
    });
  });

  // ---------- accesos por programa: administración ----------
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    /** Todas las claves abiertas, de clientes y del equipo, para tenerlas controladas. */
    admin.get('/api/sitios/accesos', async (req) => ({ sftp: datosSftp(panelBaseUrl(req)), accesos: accesosAbiertos() }));

    admin.delete('/api/sitios/accesos/:id', async (req, reply) => {
      const { id } = req.params as { id: string };
      const { tipo } = z.object({ tipo: z.enum(['cliente', 'equipo']) }).parse(req.query);
      const service = getService(id);
      if (!service) return reply.code(404).send({ error: 'Servicio no encontrado' });
      if (tipo === 'cliente' ? retirarAcceso(id) : retirarAccesoEquipo(id)) {
        audit(req, 'site_access_revoked', { type: 'service', id, detail: `${service.name} (${tipo === 'equipo' ? 'equipo' : 'cliente'})` });
      }
      return { ok: true };
    });

    /** La clave del equipo: aparte de la del cliente, caduca y solo la crea una persona. */
    admin.post('/api/services/:id/site/access-equipo', { preHandler: requireSession }, async (req, reply) => {
      const found = cargar(req, reply);
      if (!found) return reply;
      const cred = emitirAccesoEquipo(found.service, currentUser(req)?.email ?? null);
      audit(req, 'site_access_created', { type: 'service', id: found.service.id, detail: `${found.service.name} (${cred.username}, equipo)` });
      reply.header('Cache-Control', 'no-store');
      return cred;
    });
  });

  // ---------- panel y tokens de API: subidas (cuerpo binario, sin analizar) ----------
  app.register(async (scope) => {
    scope.addHook('preHandler', requireAuth);
    // El cuerpo es el archivo, sea del tipo que sea (también un .json o un
    // .txt): se quitan los analizadores de JSON y texto y se recibe el flujo
    // tal cual. El tamaño lo acota quien lo escribe en disco.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

    /** Sube (o sustituye) un archivo. Las carpetas de la ruta se crean solas. */
    scope.put('/api/services/:id/site/files', async (req, reply) => {
      const found = cargar(req, reply);
      if (!found) return reply;
      if (suspendido(reply, found.project)) return reply;
      const query = z.object({ path: z.string().min(1).max(2000) }).parse(req.query);
      const origen = cuerpoComoFlujo(req);
      try {
        const rel = normalizarRuta(query.path);
        const res = await escribirArchivo(found.service.id, rel, origen ?? Buffer.alloc(0), { bytesSitio: bytesSitio(found.service) });
        audit(req, 'site_uploaded', {
          type: 'service',
          id: found.service.id,
          detail: `${found.service.name}: ${rel} (${fmtBytesEs(res.size)})`,
        });
        reply.code(res.created ? 201 : 200);
        return { ok: true, path: rel, size: res.size, created: res.created };
      } catch (err) {
        return enviarErrorSitio(reply, err);
      }
    });

    /** Sube un ZIP con la web. `replace=1` sustituye todo el contenido; sin él, se añade. */
    scope.post('/api/services/:id/site/zip', async (req, reply) => {
      const found = cargar(req, reply);
      if (!found) return reply;
      if (suspendido(reply, found.project)) return reply;
      const query = z.object({ replace: z.string().optional(), publish: z.string().optional() }).parse(req.query);
      const origen = cuerpoComoFlujo(req);
      if (!origen) return reply.code(400).send({ error: 'Cuerpo vacío: adjunta el archivo ZIP.' });
      try {
        const reemplazar = query.replace === '1' || query.replace === 'true';
        const res = await recibirZip(found.service, origen, reemplazar);
        audit(req, 'site_zip_uploaded', {
          type: 'service',
          id: found.service.id,
          detail: `${found.service.name}: ${res.files} archivos (${fmtBytesEs(res.bytes)})${reemplazar ? ', sustituye el contenido' : ''}`,
        });
        const deployment =
          query.publish === '1' || query.publish === 'true' ? publicarWeb(found.service.id, 'publicacion') : null;
        reply.code(201);
        return { ok: true, ...res, deployment };
      } catch (err) {
        return enviarErrorSitio(reply, err);
      }
    });
  });

  // ---------- con las credenciales de la web ----------
  app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

    /**
     * Publica la web con un ZIP y sus credenciales (`curl -u usuario:contraseña
     * --data-binary @web.zip …/api/hosting/deploy`): sustituye el contenido por
     * el del ZIP y lo publica. Pensado para scripts y para la CI de quien no
     * tiene cuenta en el panel.
     */
    const desplegar = async (req: FastifyRequest, reply: FastifyReply) => {
      const acceso = verificarAcceso(req);
      if (!acceso.ok) {
        if (acceso.motivo === 'bloqueada') {
          return reply.code(429).send({ error: 'Demasiados intentos fallidos. Espera 15 minutos.' });
        }
        if (acceso.motivo === 'otro_sitio') {
          return reply.code(403).send({ error: 'Petición rechazada: su origen no coincide con el del panel.' });
        }
        reply.header('WWW-Authenticate', 'Basic realm="Skyway", charset="UTF-8"');
        return reply.code(401).send({ error: 'Credenciales de la web incorrectas.' });
      }
      if (suspendido(reply, acceso.project)) return reply;
      const query = z.object({ merge: z.string().optional() }).parse(req.query);
      const origen = cuerpoComoFlujo(req);
      if (!origen) return reply.code(400).send({ error: 'Cuerpo vacío: adjunta el archivo ZIP.' });
      try {
        const reemplazar = !(query.merge === '1' || query.merge === 'true');
        const res = await recibirZip(acceso.service, origen, reemplazar);
        audit(
          req,
          'site_zip_uploaded',
          {
            type: 'service',
            id: acceso.service.id,
            detail: `${acceso.service.name}: ${res.files} archivos (${fmtBytesEs(res.bytes)}), con las credenciales de la web`,
          },
          `web:${acceso.service.slug}`,
        );
        const deployment = publicarWeb(acceso.service.id, 'credenciales');
        reply.code(201);
        return { ok: true, files: res.files, bytes: res.bytes, skipped: res.skipped, deploymentId: deployment?.id ?? null };
      } catch (err) {
        return enviarErrorSitio(reply, err);
      }
    };
    scope.post('/api/hosting/deploy', desplegar);
    scope.put('/api/hosting/deploy', desplegar);
  });
}
