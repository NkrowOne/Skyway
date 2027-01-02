import { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { avisarSinSesion, conToken, diferencias, exigeSesion, sesionOToken } from '../sinsesion';
import { requireAdmin, requireAuth, requireSession } from '../auth';
import { rateLimit } from '../ratelimit';
import { comprobarDominios, guardarAjustesRegistrador, topeDominioCents, vistaAjustesRegistrador } from '../registrador';
import { getRemitente, guardarRemitente } from '../remitente';
import { guardarAjustesRespuestas, vistaAjustesRespuestas } from '../respuestascorreo';
import { ConexionRespuestasError, conectarRespuestasConMailway } from '../respuestasmailway';

/**
 * Ajustes → Compra de dominios: claves de Cloudflare Registrar y Dondominio, tope
 * por dominio y buzón de respuestas (JMAP) del alta automática de la web.
 *
 * Todo es de administrador; cambiar algo exige además sesión de navegador: con
 * estas claves se gasta dinero, y un token de API robado no debe poder cambiar
 * a qué cuenta se carga. Los secretos nunca se devuelven: solo `configurado`.
 */

const secreto = z.string().trim().min(8, 'La clave es demasiado corta.').max(400).regex(/^\S+$/, 'La clave no puede contener espacios.');

const ajustesSchema = z
  .object({
    topeCents: z.number().int().min(100, 'El tope mínimo es 1 €.').max(100_000).optional(),
    usdEurCents: z.number().int().min(50).max(200).optional(),
    cloudflare: z
      .object({
        accountId: z.string().trim().regex(/^[0-9a-f]{32}$/i, 'El identificador de cuenta de Cloudflare son 32 caracteres hexadecimales.'),
        token: secreto.nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    dondominio: z
      .object({
        usuario: z.string().trim().min(1, 'Indica el usuario de la API.').max(100).regex(/^\S+$/),
        clave: secreto.nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    respuestas: z
      .object({
        sessionUrl: z
          .string()
          .trim()
          .url('La URL de sesión JMAP no es válida.')
          .max(500)
          .refine((u) => /^https?:\/\//i.test(u), 'La URL de sesión JMAP debe ser http o https.'),
        usuario: z.string().trim().min(1).max(200),
        buzon: z.string().trim().email('El buzón de respuestas no es una dirección válida.').max(200),
        clave: secreto.nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

const conectarSchema = z.object({ buzon: z.string().trim().toLowerCase().email('El buzón no es una dirección válida.').max(200) }).strict();

const comprobarSchema = z
  .object({ dominios: z.array(z.string().trim().toLowerCase().min(3).max(253)).min(1).max(20) })
  .strict();

const limitesSchema = z
  .object({
    // Topes estrechos: esta ruta la abre también la clave de gestión.
    topeCents: z.number().int().min(100).max(5_000).optional(),
    usdEurCents: z.number().int().min(80).max(120).optional(),
  })
  .strict();

const linea = (max: number) => z.string().trim().max(max).regex(/^[^\u0000-\u001f\u007f]*$/, 'No puede contener saltos de línea.');
const remitenteSchema = z
  .object({
    titular: linea(160),
    nif: linea(20),
    direccion: linea(300),
    correo: z.union([z.literal(''), z.string().trim().email('El correo no es válido.').max(200)]),
    whatsapp: linea(30),
  })
  .strict();

/** Sin una persona delante, el tope de compra de dominios solo baja y el cambio del dólar, que decide qué cabe en él, no se toca. */
function soloBajaElTope(req: FastifyRequest, body: { topeCents?: number }): boolean {
  if (!conToken(req)) return true;
  return Object.keys(body).every((k) => k === 'topeCents') && (body.topeCents === undefined || body.topeCents <= topeDominioCents());
}

function avisarTope(req: FastifyRequest, nuevo: number | undefined): void {
  if (nuevo !== undefined) avisarSinSesion(req, 'Tope de compra de dominios cambiado', diferencias({ céntimos: topeDominioCents() }, { céntimos: nuevo }));
}

function vista() {
  return { ...vistaAjustesRegistrador(), respuestas: vistaAjustesRespuestas() };
}

export async function registerRegistradorRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (secured) => {
    secured.addHook('preHandler', requireAuth);

    secured.get('/api/registrador/ajustes', { preHandler: requireAdmin }, async () => vista());

    secured.patch('/api/registrador/ajustes', { preHandler: [requireAdmin, sesionOToken] }, async (req, reply) => {
      const body = ajustesSchema.parse(req.body ?? {});
      if (!soloBajaElTope(req, body)) return exigeSesion(reply, 'Con un token solo se baja el tope de compra: este cambio');
      avisarTope(req, body.topeCents);
      const { respuestas, ...registrador } = body;
      guardarAjustesRegistrador(registrador);
      if (respuestas !== undefined) guardarAjustesRespuestas(respuestas);
      // Qué se ha cambiado, nunca los valores secretos.
      const cambios = [
        body.topeCents !== undefined ? `tope ${body.topeCents} céntimos` : null,
        body.usdEurCents !== undefined ? `cambio USD/EUR ${body.usdEurCents}` : null,
        body.cloudflare === null ? 'Cloudflare retirado' : body.cloudflare ? `Cloudflare${body.cloudflare.token !== undefined ? ' (token)' : ''}` : null,
        body.dondominio === null ? 'Dondominio retirado' : body.dondominio ? `Dondominio${body.dondominio.clave !== undefined ? ' (clave)' : ''}` : null,
        respuestas === null ? 'buzón de respuestas retirado' : respuestas ? `buzón de respuestas${respuestas.clave !== undefined ? ' (contraseña)' : ''}` : null,
      ].filter(Boolean);
      audit(req, 'registrador_ajustes', { type: 'settings', id: 'registrador', detail: cambios.join(', ') || 'sin cambios' });
      return { ok: true, ajustes: vista() };
    });

    // Buzón de respuestas en un paso: Skyway crea la contraseña de aplicación en
    // Mailway y la guarda cifrada; nadie la ve. Crea una credencial que lee
    // correo de clientes: solo con la sesión del navegador (Ciberseguridad,
    // 21-12-2026), nunca con un token `sky_` ni con la clave `skg_`.
    secured.post(
      '/api/registrador/respuestas/conectar',
      { preHandler: [requireAdmin, requireSession, rateLimit({ max: 5, windowMs: 60_000 })] },
      async (req, reply) => {
        const { buzon } = conectarSchema.parse(req.body ?? {});
        try {
          const r = await conectarRespuestasConMailway(buzon);
          audit(req, 'respuestas_conectadas', {
            type: 'settings',
            id: 'respuestas',
            detail: `${r.respuestas.buzon ?? buzon}${r.anteriorRevocada ? ' (contraseña anterior revocada)' : ''}`,
          });
          return { ok: true, ajustes: vista() };
        } catch (err) {
          if (err instanceof ConexionRespuestasError) return reply.code(err.status).send({ error: err.message, code: err.code });
          throw err;
        }
      },
    );

    // Límites de compra (sin secretos): también desde el panel de Nubimio con la clave de gestión.
    secured.put('/api/registrador/limites', { preHandler: requireAdmin }, async (req, reply) => {
      const body = limitesSchema.parse(req.body ?? {});
      if (!soloBajaElTope(req, body)) return exigeSesion(reply, 'Con un token solo se baja el tope de compra: este cambio');
      avisarTope(req, body.topeCents);
      guardarAjustesRegistrador(body);
      audit(req, 'registrador_ajustes', { type: 'settings', id: 'registrador', detail: `tope ${body.topeCents ?? '-'} céntimos, cambio ${body.usdEurCents ?? '-'}` });
      return { ok: true, ajustes: vista() };
    });

    // Quién firma las propuestas (titular, NIF, dirección, correo y WhatsApp): datos públicos del
    // aviso legal. Los lee cualquier usuario con sesión o token (las herramientas de maquetas usan un
    // token sin administración); solo la administración los cambia.
    secured.get('/api/remitente', async () => ({ remitente: getRemitente() }));
    secured.put('/api/remitente', { preHandler: requireAdmin }, async (req) => {
      const body = remitenteSchema.parse(req.body ?? {});
      const r = guardarRemitente(body);
      audit(req, 'remitente_ajustes', { type: 'settings', id: 'remitente', detail: 'datos del remitente' });
      return { ok: true, remitente: r };
    });

    secured.post(
      '/api/registrador/comprobar',
      { preHandler: [requireAdmin, rateLimit({ max: 20, windowMs: 60_000 })] },
      async (req) => {
        const { dominios } = comprobarSchema.parse(req.body ?? {});
        return { resultados: await comprobarDominios(dominios) };
      },
    );
  });
}
