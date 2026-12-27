/**
 * Ajustes y registro del correo a clientes (`correo.ts`): transporte (SMTP o
 * Mailway), conexión con una clave de envío de Mailway, correo de prueba y el
 * registro de lo enviado. Solo administración; crear y borrar la clave exige
 * además sesión de navegador (un token robado no debe poder fabricarse una
 * credencial de envío que sobreviva a su revocación).
 */
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser, requireAdmin, requireSession } from '../auth';
import { audit } from '../audit';
import { conToken } from '../sinsesion';
import { adminNotifyEmail, brandName, sendBrandMail } from '../brandmail';
import {
  clearMailwaySender,
  getFallbackSmtp,
  getMailTransport,
  getMailwaySender,
  listMailLog,
  mailLogDetail,
  mailReady,
  saveMailSettings,
  saveMailwaySender,
  smtpConfigured,
} from '../correo';
import { MailwayError, createApiKey, getSummary, listClients, mailwayConfigured, revokeApiKey } from '../mailway';

function vista() {
  const m = getMailwaySender();
  return {
    transport: getMailTransport(),
    fallbackSmtp: getFallbackSmtp(),
    smtpConfigured: smtpConfigured(),
    ready: mailReady(),
    mailway: {
      configured: mailwayConfigured(),
      connected: m.connected,
      clientId: m.connected ? m.clientId : null,
      clientName: m.connected ? m.clientName : null,
      senderEmail: m.connected ? m.senderEmail : null,
      keyPrefix: m.connected ? m.keyPrefix : null,
    },
  };
}

/** Error de Mailway listo para responder (sin detalles internos). */
function errorMailway(err: unknown): { status: number; error: string; code: string } {
  if (err instanceof MailwayError) return { status: 502, error: err.message, code: 'mailway_error' };
  return { status: 502, error: 'No se ha podido conectar con Mailway.', code: 'mailway_error' };
}

const settingsSchema = z
  .object({ transport: z.enum(['smtp', 'mailway']).optional(), fallbackSmtp: z.boolean().optional() })
  .strict();
const connectSchema = z.object({ clientId: z.string().trim().min(1).max(100), mailboxId: z.string().trim().min(1).max(100) }).strict();
const testSchema = z.object({ to: z.string().trim().email('El correo no es válido.').max(200).optional() }).strict();
const logSchema = z.object({
  workspaceId: z.string().trim().max(100).optional(),
  status: z.enum(['sent', 'failed']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const sendersSchema = z.object({ clientId: z.string().trim().min(1).max(100).optional() });

const NOMBRE_CLAVE = 'Skyway · avisos a clientes';

let conectando = false;

export async function correoRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAdmin);

  app.get('/api/mail/settings', async () => vista());

  app.put('/api/mail/settings', async (req, reply) => {
    const parsed = settingsSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join('; '), code: 'validation' });
    if (parsed.data.transport === 'mailway' && !getMailwaySender().connected) {
      return reply.code(409).send({ error: 'Conecta antes un buzón de Mailway para poder enviar por él.', code: 'mailway_not_connected' });
    }
    saveMailSettings(parsed.data);
    audit(req, 'mail_settings_updated', { type: 'settings', id: 'mail', detail: Object.keys(parsed.data).join(', ') });
    return vista();
  });

  app.get('/api/mail/mailway/senders', async (req, reply) => {
    const parsed = sendersSchema.safeParse(req.query ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Parámetros no válidos.', code: 'validation' });
    if (!mailwayConfigured()) {
      return reply.code(409).send({ error: 'Mailway no está conectado a Skyway. Configúralo en Ajustes → Correo (Mailway).', code: 'mailway_not_configured' });
    }
    try {
      if (!parsed.data.clientId) {
        const clients = await listClients();
        return { clients: clients.map((c) => ({ id: c.id, name: c.name })) };
      }
      const resumen = await getSummary(parsed.data.clientId);
      return { mailboxes: resumen.mailboxes.map((b) => ({ id: b.id, email: b.email, status: b.status })) };
    } catch (err) {
      const e = errorMailway(err);
      return reply.code(e.status).send({ error: e.error, code: e.code });
    }
  });

  app.post('/api/mail/mailway/connect', { preHandler: requireSession }, async (req, reply) => {
    const parsed = connectSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Indica el cliente y el buzón remitente.', code: 'validation' });
    if (!mailwayConfigured()) {
      return reply.code(409).send({ error: 'Mailway no está conectado a Skyway. Configúralo en Ajustes → Correo (Mailway).', code: 'mailway_not_configured' });
    }
    if (conectando) return reply.code(409).send({ error: 'Ya hay una conexión en curso.', code: 'conflict' });
    conectando = true;
    try {
      // El buzón debe ser de ese cliente y estar activo: lo comprueba Skyway, no se fía de lo que llegue.
      const resumen = await getSummary(parsed.data.clientId);
      const buzon = resumen.mailboxes.find((b) => b.id === parsed.data.mailboxId);
      if (!buzon) return reply.code(404).send({ error: 'El buzón no pertenece a ese cliente de Mailway.', code: 'mailbox_not_found' });
      if (buzon.status !== 'active') return reply.code(409).send({ error: 'El buzón remitente está suspendido.', code: 'mailbox_suspended' });

      const anterior = getMailwaySender();
      const creada = await createApiKey({ clientId: parsed.data.clientId, name: NOMBRE_CLAVE, senderMailboxId: buzon.id });
      const guardada = saveMailwaySender({
        key: creada.key,
        keyId: creada.info.id,
        keyPrefix: creada.info.prefix,
        clientId: parsed.data.clientId,
        clientName: resumen.client.name,
        senderEmail: buzon.email,
        senderMailboxId: buzon.id,
      });
      if (!guardada) {
        // Sin poder guardarla, la clave recién creada no sirve a nadie: se retira.
        await revokeApiKey(creada.info.id).catch(() => undefined);
        return reply.code(500).send({ error: 'No se ha podido guardar la clave de envío de forma segura.', code: 'secret_store_failed' });
      }
      saveMailSettings({ transport: 'mailway' });
      // Sustituir una conexión anterior no deja viva la clave vieja.
      if (anterior.connected && anterior.keyId && anterior.keyId !== creada.info.id) {
        await revokeApiKey(anterior.keyId).catch(() => undefined);
      }
      audit(req, 'mail_mailway_connected', { type: 'settings', id: 'mail', detail: `${buzon.email} (clave ${creada.info.prefix})` });
      reply.header('Cache-Control', 'no-store');
      return vista();
    } catch (err) {
      const e = errorMailway(err);
      return reply.code(e.status).send({ error: e.error, code: e.code });
    } finally {
      conectando = false;
    }
  });

  app.post('/api/mail/mailway/disconnect', { preHandler: requireSession }, async (req) => {
    const m = getMailwaySender();
    let revoked = false;
    if (m.connected && m.keyId) {
      try {
        await revokeApiKey(m.keyId);
        revoked = true;
      } catch {
        /* se desconecta igualmente: la clave se puede revocar a mano en Mailway */
      }
    }
    clearMailwaySender();
    saveMailSettings({ transport: 'smtp' });
    audit(req, 'mail_mailway_disconnected', { type: 'settings', id: 'mail', detail: m.connected ? (revoked ? 'clave revocada' : 'clave sin revocar en Mailway') : 'sin conexión' });
    return { ...vista(), revoked };
  });

  app.post('/api/mail/test', async (req, reply) => {
    const parsed = testSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
    const to = parsed.data.to ?? (currentUser(req)?.email || adminNotifyEmail());
    // Como la prueba del Área de clientes: 200 también cuando el envío falla.
    if (!to) return { ok: false, to: '', error: 'No hay ningún correo al que enviar la prueba.' };
    if (!mailReady()) return { ok: false, to, error: 'No hay ningún transporte de correo listo. Configura el SMTP o conecta Mailway.' };
    const r = await sendBrandMail({
      to,
      kind: 'test',
      subject: `Correo de prueba · ${brandName()}`,
      label: 'Prueba',
      preheader: 'Comprobación del envío de correo a clientes.',
      heading: 'Correo de prueba',
      paragraphs: ['Este es un correo de prueba de Skyway. Si lo recibes, el envío de correo a clientes funciona correctamente.'],
      details: [
        { label: 'Destinatario', value: to },
        { label: 'Transporte', value: getMailTransport() === 'mailway' ? 'Mailway' : 'SMTP' },
      ],
    });
    audit(req, 'mail_test', { type: 'email', id: to, detail: r.ok ? `enviado por ${r.transport ?? '?'}` : 'fallido' });
    if (!r.ok) return { ok: false, to, error: `No se ha podido enviar el correo de prueba: ${r.error}` };
    return { ok: true, to, transport: r.transport ?? getMailTransport() };
  });

  app.get('/api/mail/log', async (req, reply) => {
    const parsed = logSchema.safeParse(req.query ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Parámetros no válidos.', code: 'validation' });
    return { items: listMailLog(parsed.data) };
  });

  app.get('/api/mail/log/:id', async (req, reply) => {
    // Lo lee una persona (el panel o su sesión): un token de agente no abre mensajes de clientes.
    if (conToken(req)) return reply.code(403).send({ error: 'El texto de un correo solo se ve con la sesión de una persona.', code: 'session_required' });
    const envio = mailLogDetail((req.params as { id: string }).id);
    if (!envio) return reply.code(404).send({ error: 'No se ha encontrado el envío.', code: 'not_found' });
    return envio;
  });
}
