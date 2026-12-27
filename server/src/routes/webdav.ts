import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { anotarCambioDelCliente, copiaAntesDeCambiar, enDireccionDeMarca, exigirNoProtegida, motivoSinCambios } from '../archivosweb';
import { audit } from '../audit';
import { getPortalSettings } from '../brandmail';
import { isWorkspaceActive, workspaceOfProject } from '../quota';
import { bytesSitio, programarPublicacion, verificarAcceso } from '../sitioacceso';
import {
  abrirArchivo,
  borrarRuta,
  copiarRuta,
  crearCarpeta,
  EntradaCarpeta,
  ErrorSitio,
  escribirArchivo,
  infoRuta,
  listarCarpeta,
  moverRuta,
  normalizarRuta,
} from '../sitios';
import { ServiceRow } from '../types';

/**
 * WebDAV de las webs estáticas, en `/dav/`.
 *
 * Es la «cuenta de FTP» de un hosting sin abrir puertos: con el usuario y la
 * contraseña de la web (`sitioacceso.ts`), el Explorador de Windows, el Finder
 * de macOS, los gestores de archivos de Linux, Cyberduck, WinSCP o rclone
 * montan el contenido de la web como una carpeta, por el HTTPS del panel.
 *
 * El usuario identifica a la web, así que la dirección es la misma para todas
 * y la raíz de `/dav/` es la raíz de la web. Lo que se cambia aquí se publica
 * solo cuando los cambios se calman (`programarPublicacion`).
 *
 * Se implementa lo que esos clientes usan de verdad: clase 1 completa y los
 * bloqueos de clase 2 simulados (Finder y Windows montan en solo lectura sin
 * ellos). Los bloqueos no excluyen a nadie: una web la edita una persona.
 */

const PREFIJO = '/dav';
const METODOS_DAV = ['PROPFIND', 'PROPPATCH', 'MKCOL', 'COPY', 'MOVE', 'LOCK', 'UNLOCK'] as const;
const PERMITIDOS = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK';

function xml(texto: string): string {
  return texto.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** URL de un recurso: cada segmento escapado; las carpetas terminan en `/`. */
function href(rel: string, esCarpeta: boolean): string {
  const ruta = rel
    .split('/')
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join('/');
  return `${PREFIJO}/${ruta}${esCarpeta && ruta ? '/' : ''}`;
}

/** Ruta de la web a partir de la ruta de la petición (o de la cabecera Destination). */
function rutaDe(pathname: string): string | null {
  if (pathname !== PREFIJO && !pathname.startsWith(`${PREFIJO}/`)) return null;
  let decodificada: string;
  try {
    decodificada = decodeURIComponent(pathname.slice(PREFIJO.length));
  } catch {
    return null;
  }
  try {
    return normalizarRuta(decodificada);
  } catch {
    return null;
  }
}

/** Ruta de la web a la que apunta `Destination` (MOVE y COPY), o null. */
function destinoDe(req: FastifyRequest): string | null {
  const destino = req.headers.destination;
  if (typeof destino !== 'string') return null;
  try {
    return rutaDe(new URL(destino, 'http://skyway.invalid').pathname);
  } catch {
    return null;
  }
}

function propiedades(rel: string, info: EntradaCarpeta): string {
  const esCarpeta = info.type === 'dir';
  const fecha = new Date(info.mtime || Date.now());
  return (
    `<D:response><D:href>${xml(href(rel, esCarpeta))}</D:href><D:propstat><D:prop>` +
    `<D:displayname>${xml(info.name)}</D:displayname>` +
    `<D:resourcetype>${esCarpeta ? '<D:collection/>' : ''}</D:resourcetype>` +
    (esCarpeta ? '' : `<D:getcontentlength>${info.size}</D:getcontentlength><D:getcontenttype>application/octet-stream</D:getcontenttype>`) +
    `<D:getlastmodified>${fecha.toUTCString()}</D:getlastmodified>` +
    `<D:creationdate>${fecha.toISOString()}</D:creationdate>` +
    (esCarpeta ? '' : `<D:getetag>"${info.size.toString(16)}-${info.mtime.toString(16)}"</D:getetag>`) +
    '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>' +
    '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>'
  );
}

function multiestado(reply: FastifyReply, cuerpo: string): FastifyReply {
  return reply
    .code(207)
    .type('application/xml; charset=utf-8')
    .send(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${cuerpo}</D:multistatus>`);
}

/** El cuerpo no interesa (PROPFIND, LOCK…): se descarta para que la conexión siga sirviendo. */
function descartarCuerpo(req: FastifyRequest): void {
  const body = req.body as unknown;
  if (body instanceof Readable) body.resume();
}

function errorDav(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof ErrorSitio) {
    // 507 es el «sin espacio» de WebDAV: los clientes lo enseñan como disco lleno.
    const status = err.status === 413 ? 507 : err.status;
    return reply.code(status).type('text/plain; charset=utf-8').send(err.message);
  }
  throw err;
}

export async function webdavRoutes(app: FastifyInstance): Promise<void> {
  // Fastify 5 solo trae los métodos de HTTP; los de WebDAV se declaran.
  for (const metodo of METODOS_DAV) {
    if (!app.supportedMethods.includes(metodo)) app.addHttpMethod(metodo, { hasBody: true });
  }

  app.register(async (scope) => {
    // Los cuerpos son archivos (PUT) o XML que no se necesita leer: sin analizar.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

    const atender = async (req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
      reply.header('DAV', '1, 2');
      reply.header('MS-Author-Via', 'DAV');
      // Lo que se sirve aquí es contenido subido por el usuario, en el origen
      // del panel: nunca se interpreta como una página.
      reply.header('Content-Security-Policy', "default-src 'none'; sandbox");

      const metodo = req.method.toUpperCase();
      // OPTIONS sin credenciales: Windows pregunta qué es esto antes de pedir la contraseña.
      if (metodo === 'OPTIONS') {
        descartarCuerpo(req);
        return reply.code(200).header('Allow', PERMITIDOS).header('Content-Length', 0).send();
      }

      const acceso = verificarAcceso(req);
      if (!acceso.ok) {
        descartarCuerpo(req);
        if (acceso.motivo === 'bloqueada') {
          return reply.code(429).type('text/plain; charset=utf-8').send('Demasiados intentos fallidos. Espera 15 minutos.');
        }
        if (acceso.motivo === 'otro_sitio') {
          return reply.code(403).type('text/plain; charset=utf-8').send('Petición rechazada: su origen no coincide con el del panel.');
        }
        return reply
          .code(401)
          .header('WWW-Authenticate', 'Basic realm="Skyway", charset="UTF-8"')
          .type('text/plain; charset=utf-8')
          .send('Indica el usuario y la contraseña de la web.');
      }
      const { service, project, equipo } = acceso;
      const rel = rutaDe(req.url.split('?')[0]);
      if (rel === null) {
        descartarCuerpo(req);
        return reply.code(400).type('text/plain; charset=utf-8').send('Ruta no válida.');
      }

      const prohibido = (texto: string) => {
        descartarCuerpo(req);
        return reply.code(403).type('text/plain; charset=utf-8').send(texto);
      };
      // Desde la pasarela SFTP, la contraseña del cliente solo entra con los archivos activados.
      if (!equipo && req.headers['x-skyway-sftp'] === '1' && (!getPortalSettings().selfService.files || enDireccionDeMarca(service))) {
        return prohibido('El acceso a los archivos de esta web no está activado.');
      }

      const escribe = !['GET', 'HEAD', 'PROPFIND', 'UNLOCK'].includes(metodo);
      if (escribe) {
        const ws = workspaceOfProject(project.id);
        if (ws && !isWorkspaceActive(ws)) return prohibido('La cuenta está suspendida: la web no admite cambios.');
        const motivo = equipo ? null : motivoSinCambios(service);
        if (motivo) return prohibido(motivo.message);
      }

      try {
        // Todo lo que cambia la web: primero se comprueba qué toca y se guarda una copia.
        const creaCarpeta = metodo === 'MKCOL' || (metodo === 'LOCK' && !(await infoRuta(service.id, rel)));
        if (['PUT', 'DELETE', 'MOVE', 'COPY'].includes(metodo) || creaCarpeta) {
          if (!equipo) {
            const tocadas = [rel];
            if (metodo === 'MOVE' || metodo === 'COPY') {
              const destino = destinoDe(req);
              if (destino !== null) tocadas.push(destino);
            }
            for (const t of tocadas) exigirNoProtegida(service.id, t);
          }
          if (!creaCarpeta) await copiaAntesDeCambiar(service.id);
          if (!equipo) anotarCambioDelCliente(service.id);
        }
        switch (metodo) {
          case 'PROPFIND':
            return await propfind(req, reply, service, rel);
          case 'GET':
          case 'HEAD':
            return await leer(reply, service, rel, metodo === 'HEAD');
          case 'PUT':
            return await guardar(req, reply, service, rel);
          case 'DELETE': {
            descartarCuerpo(req);
            if (rel === '') return reply.code(403).send();
            if (!(await borrarRuta(service.id, rel))) return reply.code(404).send();
            cambio(req, service, 'site_deleted', rel);
            return reply.code(204).send();
          }
          case 'MKCOL': {
            descartarCuerpo(req);
            if (await infoRuta(service.id, rel)) return reply.code(405).send();
            const padre = rel.split('/').slice(0, -1).join('/');
            if (padre && (await infoRuta(service.id, padre))?.type !== 'dir') return reply.code(409).send();
            await crearCarpeta(service.id, rel);
            return reply.code(201).send();
          }
          case 'MOVE':
          case 'COPY':
            return await moverOCopiar(req, reply, service, rel, metodo === 'MOVE');
          case 'LOCK':
            return await bloquear(req, reply, service, rel);
          case 'UNLOCK':
            descartarCuerpo(req);
            return reply.code(204).send();
          case 'PROPPATCH': {
            descartarCuerpo(req);
            const info = rel === '' ? ({ name: '', type: 'dir', size: 0, mtime: Date.now() } as EntradaCarpeta) : await infoRuta(service.id, rel);
            if (!info) return reply.code(404).send();
            // Windows guarda aquí sus fechas y atributos: se aceptan sin guardarlos.
            return multiestado(
              reply,
              `<D:response><D:href>${xml(href(rel, info.type === 'dir'))}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
            );
          }
          default:
            descartarCuerpo(req);
            return reply.code(405).header('Allow', PERMITIDOS).send();
        }
      } catch (err) {
        return errorDav(reply, err);
      }
    };

    /** Anota el cambio en la auditoría (con la web como actor) y programa su publicación. */
    function cambio(req: FastifyRequest, service: ServiceRow, accion: string, detalle: string): void {
      audit(req, accion, { type: 'service', id: service.id, detail: `${service.name}: ${detalle} (WebDAV)` }, `web:${service.slug}`);
      programarPublicacion(service.id);
    }

    async function propfind(req: FastifyRequest, reply: FastifyReply, service: ServiceRow, rel: string): Promise<FastifyReply> {
      descartarCuerpo(req);
      const info: EntradaCarpeta | null =
        rel === '' ? { name: service.slug, type: 'dir', size: 0, mtime: Date.now() } : await infoRuta(service.id, rel);
      if (!info) return reply.code(404).send();
      let cuerpo = propiedades(rel, info);
      // «infinity» se atiende como 1: listar la web entera en una respuesta no lo necesita ningún cliente.
      if (info.type === 'dir' && req.headers.depth !== '0') {
        for (const hijo of await listarCarpeta(service.id, rel)) {
          cuerpo += propiedades(rel ? `${rel}/${hijo.name}` : hijo.name, hijo);
        }
      }
      return multiestado(reply, cuerpo);
    }

    async function leer(reply: FastifyReply, service: ServiceRow, rel: string, soloCabeceras: boolean): Promise<FastifyReply> {
      const info = rel === '' ? null : await infoRuta(service.id, rel);
      if (rel === '' || info?.type === 'dir') {
        return reply.code(200).type('text/plain; charset=utf-8').send(soloCabeceras ? '' : `Carpeta WebDAV de la web «${service.name}».\n`);
      }
      if (!info) return reply.code(404).send();
      reply
        .header('Content-Length', info.size)
        .header('Last-Modified', new Date(info.mtime).toUTCString())
        .header('ETag', `"${info.size.toString(16)}-${info.mtime.toString(16)}"`)
        .header('Content-Disposition', 'attachment')
        .type('application/octet-stream');
      if (soloCabeceras) return reply.code(200).send();
      return reply.code(200).send((await abrirArchivo(service.id, rel)).stream);
    }

    async function guardar(req: FastifyRequest, reply: FastifyReply, service: ServiceRow, rel: string): Promise<FastifyReply> {
      if (rel === '') {
        descartarCuerpo(req);
        return reply.code(405).send();
      }
      const body = req.body as unknown;
      const res = await escribirArchivo(service.id, rel, body instanceof Readable ? body : Buffer.alloc(0), {
        bytesSitio: bytesSitio(service),
      });
      cambio(req, service, 'site_uploaded', rel);
      return reply.code(res.created ? 201 : 204).send();
    }

    async function moverOCopiar(
      req: FastifyRequest,
      reply: FastifyReply,
      service: ServiceRow,
      rel: string,
      mover: boolean,
    ): Promise<FastifyReply> {
      descartarCuerpo(req);
      if (rel === '') return reply.code(400).send();
      const ruta = destinoDe(req);
      if (!ruta) return reply.code(400).send();
      const sobrescribir = String(req.headers.overwrite ?? 'T').toUpperCase() !== 'F';
      if (!sobrescribir && (await infoRuta(service.id, ruta))) return reply.code(412).send();
      const existia = mover
        ? await moverRuta(service.id, rel, ruta, sobrescribir)
        : await copiarRuta(service.id, rel, ruta, sobrescribir, { bytesSitio: bytesSitio(service) });
      cambio(req, service, mover ? 'site_moved' : 'site_uploaded', `${rel} → ${ruta}`);
      return reply.code(existia ? 204 : 201).send();
    }

    /**
     * Bloqueo simulado: se concede siempre y no se guarda. Bloquear una ruta
     * que no existe crea el archivo vacío, que es lo que hace Finder antes de
     * subir uno nuevo.
     */
    async function bloquear(req: FastifyRequest, reply: FastifyReply, service: ServiceRow, rel: string): Promise<FastifyReply> {
      descartarCuerpo(req);
      let creado = false;
      if (rel !== '' && !(await infoRuta(service.id, rel))) {
        await escribirArchivo(service.id, rel, Buffer.alloc(0), { bytesSitio: bytesSitio(service) });
        creado = true;
      }
      const token = `opaquelocktoken:${randomUUID()}`;
      return reply
        .code(creado ? 201 : 200)
        .header('Lock-Token', `<${token}>`)
        .type('application/xml; charset=utf-8')
        .send(
          '<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>' +
            '<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth>' +
            `<D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken>` +
            `<D:lockroot><D:href>${xml(href(rel, false))}</D:href></D:lockroot>` +
            '</D:activelock></D:lockdiscovery></D:prop>',
        );
    }

    const metodos = ['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS', ...METODOS_DAV];
    scope.route({ method: metodos, url: PREFIJO, handler: atender });
    scope.route({ method: metodos, url: `${PREFIJO}/*`, handler: atender });
  });
}
