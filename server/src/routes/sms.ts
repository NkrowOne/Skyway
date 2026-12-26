/** Ajustes de la verificación por SMS (LabsMobile). Solo una persona de la administración. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { guardarSecreto, leerSecreto } from '../ajustessecretos';
import { currentUser, requireAdmin, requireSession } from '../auth';
import { canSendMail } from '../brandmail';
import { avisarSeguridad, borrarPases } from '../codigoseguridad';
import { getWorkspace } from '../db';
import { rateLimit } from '../ratelimit';
import { aprobarRecuperacion, rechazarRecuperacion, recuperacionPendiente } from '../recuperacionacceso';
import { SmsError, guardarAjustesSms, leerAjustesSms, movilEspanol, movilVerificado, probarSms, quitarMovilVerificado } from '../verificacionmovil';

const ajustesSchema = z
  .object({
    activo: z.boolean(),
    // Sin enviar, se conserva: un panel abierto de antes no lo apaga.
    exigirCodigo: z.boolean().optional(),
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
      const { token, ...datos } = b.data;
      const anterior = leerAjustesSms();
      const ajustes = { ...datos, exigirCodigo: datos.exigirCodigo ?? anterior.exigirCodigo };
      if (ajustes.activo && (!ajustes.usuario || !(token || leerSecreto('sms.labsmobileToken')))) {
        return reply.code(400).send({ error: 'Para activarlo, guarda el usuario y el token de LabsMobile.', code: 'faltan_claves' });
      }
      if (ajustes.activo && !ajustes.remitente) return reply.code(400).send({ error: 'Para activarlo, indica un número como remitente.', code: 'falta_remitente' });
      if (ajustes.exigirCodigo && !canSendMail()) {
        return reply.code(400).send({ error: 'Para activarlo, configura antes el correo saliente: es donde recibe el código quien no tiene el móvil verificado.', code: 'falta_correo' });
      }
      if (token) guardarSecreto('sms.labsmobileToken', token);
      guardarAjustesSms(ajustes);
      audit(req, 'sms_ajustes', { type: 'settings', id: 'sms', detail: `SMS ${ajustes.activo ? 'activado' : 'desactivado'}, código en lo delicado ${ajustes.exigirCodigo ? 'activado' : 'desactivado'}` });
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

    // El cliente ha perdido el móvil: una persona lo comprueba y lo quita, y él verifica otro.
    admin.get('/api/workspaces/:id/movil-verificado', async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!getWorkspace(id)) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
      const m = movilVerificado(id);
      return { movil: m ? { numero: `+${m.numero}`, verificado: m.verificado_at } : null };
    });

    admin.delete('/api/workspaces/:id/movil-verificado', async (req, reply) => {
      const ws = getWorkspace((req.params as { id: string }).id);
      if (!ws) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
      if (!quitarMovilVerificado(ws.id)) return reply.code(404).send({ error: 'La cuenta no tiene un móvil verificado.', code: 'sin_movil' });
      borrarPases(ws.id);
      audit(req, 'movil_verificado_quitado', { type: 'workspace', id: ws.id, detail: ws.name });
      avisarSeguridad(ws, 'Hemos quitado tu móvil verificado', 'A petición tuya, tu móvil ya no recibe los códigos de seguridad. Desde ahora te llegan al correo, hasta que verifiques otro móvil en **Mis datos**.');
      return { ok: true };
    });

    // Un cliente ha perdido su correo y ha demostrado quién es (`recuperacionacceso.ts`): decide una persona.
    admin.get('/api/workspaces/:id/recuperacion-acceso', async (req) => ({ recuperacion: recuperacionPendiente((req.params as { id: string }).id) }));

    for (const decision of ['aprobar', 'rechazar'] as const) {
      admin.post(`/api/workspaces/:id/recuperacion-acceso/:solicitud/${decision}`, async (req, reply) => {
        const { id, solicitud } = req.params as { id: string; solicitud: string };
        const por = currentUser(req)!;
        try {
          const r = decision === 'aprobar' ? await aprobarRecuperacion(id, solicitud, por) : (rechazarRecuperacion(id, solicitud, por), { hecha: false });
          audit(req, decision === 'aprobar' ? 'recuperacion_aprobada' : 'recuperacion_rechazada', { type: 'workspace', id, detail: getWorkspace(id)?.name });
          return r;
        } catch (err) {
          if (err instanceof SmsError) return reply.code(err.status).send({ error: err.message, code: err.code });
          throw err;
        }
      });
    }
  });
}
