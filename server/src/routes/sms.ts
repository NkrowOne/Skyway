/** Ajustes de la verificación por SMS (LabsMobile). Solo una persona de la administración. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { guardarSecreto, leerSecreto } from '../ajustessecretos';
import { requireAdmin, requireSession } from '../auth';
import { rateLimit } from '../ratelimit';
import { SmsError, guardarAjustesSms, leerAjustesSms, movilEspanol, probarSms } from '../verificacionmovil';

const ajustesSchema = z
  .object({
    activo: z.boolean(),
    usuario: z.string().trim().max(200),
    // Solo cifras mientras «Nubimio» no esté inscrito en el Registro de alias de la CNMC (Legal, 26-12-2026).
    remitente: z.string().trim().regex(/^\d{0,15}$/, 'El remitente tiene que ser un número de hasta 15 cifras.'),
    // Sin enviar o vacío, se conserva el guardado.
    token: z.string().trim().max(200).optional(),
  })
  .strict();

const vista = () => ({ ...leerAjustesSms(), tokenGuardado: !!leerSecreto('sms.labsmobileToken') });

export async function smsRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);
    // Activarlo cuesta dinero y las claves son de pago: nunca un token.
    admin.addHook('preHandler', requireSession);

    admin.get('/api/sms/ajustes', async () => vista());

    admin.put('/api/sms/ajustes', async (req, reply) => {
      const b = ajustesSchema.safeParse(req.body ?? {});
      if (!b.success) return reply.code(400).send({ error: b.error.issues[0].message, code: 'validation' });
      const { token, ...ajustes } = b.data;
      if (ajustes.activo && (!ajustes.usuario || !(token || leerSecreto('sms.labsmobileToken')))) {
        return reply.code(400).send({ error: 'Para activarlo, guarda el usuario y el token de LabsMobile.', code: 'faltan_claves' });
      }
      if (ajustes.activo && !ajustes.remitente) return reply.code(400).send({ error: 'Para activarlo, indica un número como remitente.', code: 'falta_remitente' });
      if (token) guardarSecreto('sms.labsmobileToken', token);
      guardarAjustesSms(ajustes);
      audit(req, 'sms_ajustes', { type: 'settings', id: 'sms', detail: ajustes.activo ? 'activado' : 'desactivado' });
      return vista();
    });

    admin.post('/api/sms/probar', { preHandler: rateLimit({ max: 5, windowMs: 60_000 }) }, async (req, reply) => {
      const numero = movilEspanol((req.body as { numero?: string } | null)?.numero);
      if (!numero) return reply.code(400).send({ error: 'Indica un móvil español (empieza por 6 o 7).', code: 'movil_no_valido' });
      try {
        await probarSms(numero);
      } catch (err) {
        if (err instanceof SmsError) return reply.code(err.status).send({ error: err.message, code: err.code });
        throw err;
      }
      return { ok: true };
    });
  });
}
