import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { requireAdmin, requireAuth, requireSession } from '../auth';
import { rateLimit } from '../ratelimit';
import { comprobarDominios, guardarAjustesRegistrador, vistaAjustesRegistrador } from '../registrador';
import { guardarAjustesRespuestas, vistaAjustesRespuestas } from '../respuestascorreo';

/**
 * Ajustes → Registradores: claves de Cloudflare Registrar y Dondominio, tope
 * por dominio y buzón de respuestas (JMAP) del alta automática de la web.
 *
 * Todo es de administrador; cambiar algo exige además sesión de navegador: con
 * estas claves se gasta dinero, y un token de API robado no debe poder cambiar
 * a qué cuenta se carga. Los secretos nunca se devuelven: solo `configurado`.
 */

const secreto = z.string().trim().min(8, 'La clave es demasiado corta.').max(400).regex(/^\S+$/, 'La clave no puede llevar espacios.');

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

const comprobarSchema = z
  .object({ dominios: z.array(z.string().trim().toLowerCase().min(3).max(253)).min(1).max(20) })
  .strict();

function vista() {
  return { ...vistaAjustesRegistrador(), respuestas: vistaAjustesRespuestas() };
}

export async function registerRegistradorRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (secured) => {
    secured.addHook('preHandler', requireAuth);

    secured.get('/api/registrador/ajustes', { preHandler: requireAdmin }, async () => vista());

    secured.patch('/api/registrador/ajustes', { preHandler: [requireAdmin, requireSession] }, async (req) => {
      const body = ajustesSchema.parse(req.body ?? {});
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
