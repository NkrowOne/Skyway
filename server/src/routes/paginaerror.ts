import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  CSP_PAGINA_ERROR,
  FICHA_PARADA,
  FICHA_SIN_WEB,
  FichaError,
  esCodigoDeError,
  fichaDe,
  formatoDeError,
  paginaDeError,
  tituloDe,
} from '../paginaerror';
import { RUTA_ERROR, RUTA_PARADA, RUTA_SIN_WEB } from '../paginaerrortraefik';

/**
 * Responde con la página de una ficha. Lo que se envía no depende de quién
 * pregunta ni de por qué dominio: solo de la ficha y de si se pide HTML.
 *
 * El código de la respuesta es el de la ficha, aunque Traefik pone el suyo al
 * entregarla (el del fallo original): así la ruta dice lo mismo si se abre
 * directamente.
 */
function responder(req: FastifyRequest, reply: FastifyReply, ficha: FichaError): FastifyReply {
  reply
    .code(ficha.codigo)
    // La página llega al navegador con el dominio de la web del cliente, no con
    // el del panel. La política del panel no le sirve (la hoja va en línea) y,
    // sobre todo, HSTS no puede salir de aquí: con `includeSubDomains` fijaría
    // HTTPS en el dominio de un cliente, y en todos sus subdominios, durante
    // meses.
    .removeHeader('Strict-Transport-Security')
    // Tampoco hace falta aislar la página (no lleva scripts), y por HTTP el
    // navegador avisa en la consola de que ignora la cabecera.
    .removeHeader('Cross-Origin-Opener-Policy')
    .header('Content-Security-Policy', CSP_PAGINA_ERROR)
    .header('Cache-Control', 'no-store')
    .header('X-Robots-Tag', 'noindex')
    .header('Vary', 'Accept');
  const formato = formatoDeError(req.headers.accept);
  if (formato === 'html') return reply.type('text/html; charset=utf-8').send(paginaDeError(ficha));
  if (formato === 'json') return reply.type('application/json; charset=utf-8').send({ error: tituloDe(ficha) });
  return reply.type('text/plain; charset=utf-8').send(`${ficha.codigo} ${tituloDe(ficha)}\n`);
}

export async function paginaErrorRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Páginas de error de las webs alojadas (ver `paginaerror.ts` y
   * `paginaerrortraefik.ts`). Sin sesión: las pide Traefik por la red interna
   * cuando una web no carga, y lo que devuelven es público y siempre igual.
   * No leen la base, ni Docker, ni nada de la petición salvo `Accept`.
   *
   * Solo GET: Traefik las pide siempre así, sea cual sea el método de la
   * petición original.
   *
   * Un servicio caído puede recibir muchas visitas: con el nivel de registro
   * por defecto no se anota cada petición, solo sus avisos y errores.
   */
  const soloAvisos = (process.env.LOG_LEVEL || 'info') === 'info' ? { logLevel: 'warn' as const } : {};

  /** Nadie sirve el dominio y no es de ningún servicio: 404 «Web no encontrada». */
  app.get(RUTA_SIN_WEB, soloAvisos, async (req, reply) => responder(req, reply, FICHA_SIN_WEB));

  /** El dominio es de un servicio que ahora no está en marcha: 503 «Servicio no disponible». */
  app.get(RUTA_PARADA, soloAvisos, async (req, reply) => responder(req, reply, FICHA_PARADA));

  /** La página de un código de error (400 a 599): la que sale cuando el contenedor no responde. */
  app.get(`${RUTA_ERROR}/:codigo`, soloAvisos, async (req, reply) => {
    const { codigo } = req.params as { codigo: string };
    const n = /^[45]\d\d$/.test(codigo) ? Number(codigo) : NaN;
    if (!esCodigoDeError(n)) return reply.code(404).send({ error: 'No encontrado' });
    return responder(req, reply, fichaDe(n));
  });
}
