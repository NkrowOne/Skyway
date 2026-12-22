import { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireAdmin, requireAdminSinGestion, requireAuth, requireSession } from '../auth';
import { audit } from '../audit';
import { getBillingProfile } from '../company';
import { getSetting, setSetting } from '../db';
import {
  QontoError,
  borrarAjustesQonto,
  borrarAvisoQonto,
  credencialesQonto,
  crearAvisoQonto,
  elegirCuenta,
  getQontoAjustes,
  leerOrganizacion,
  claveQontoGuardada,
  guardarClaveQonto,
  guardarSecretoAvisoQonto,
} from '../qonto';
import { rateLimit } from '../ratelimit';
import { skywayPublicUrl } from '../sso';
import { ibanDistintoDeQonto, sincronizarQonto, ultimosIngresos } from '../transferencias';
import { randomToken } from '../util';

/**
 * Transferencias con Qonto (Contabilidad → Ajustes). Todo es de la
 * administración y nada está en `RUTAS_GESTION`: cambiar la cuenta de la que
 * se leen los cobros, o sus claves, se hace solo con la sesión del navegador.
 * Leer los ingresos ahora admite también el token de un administrador.
 * La clave secreta y el secreto del aviso nunca se devuelven.
 */
const conexionSchema = z.object({
  login: z.string().trim().min(1).max(120),
  // Vacía = conservar la guardada (el formulario no la vuelve a enseñar).
  secretKey: z.string().trim().max(200).optional(),
});

function urlAviso(): string | null {
  const base = skywayPublicUrl();
  return base ? `${base.replace(/\/+$/, '')}/api/webhooks/qonto` : null;
}

function estado() {
  const a = getQontoAjustes();
  const ultima = Number(getSetting('qontoUltimaLectura') ?? '');
  return {
    login: a.login,
    hasSecretKey: a.hasSecretKey,
    conectado: a.hasSecretKey && !!a.login && !!a.bankAccountId,
    organizacion: a.organizacion,
    iban: a.iban,
    ibanDistinto: ibanDistintoDeQonto(),
    aviso: { activo: !!a.webhookId && a.hasWebhookSecret, url: urlAviso() },
    ultimaLectura: Number.isFinite(ultima) && ultima > 0 ? ultima : null,
    ultimoError: getSetting('qontoUltimoError'),
    ingresos: ultimosIngresos(20).map((i) => ({
      id: i.id,
      importeCents: i.importe_cents,
      moneda: i.moneda,
      referencia: i.referencia,
      ordenante: i.ordenante,
      liquidadoEn: i.liquidado_en,
      resultado: i.resultado,
      facturas: i.numeros,
      procesadoEn: i.procesado_en,
    })),
  };
}

function errorQonto(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof QontoError) return reply.code(502).send({ error: err.message, code: 'qonto' });
  throw err;
}

export async function qontoRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireAdmin);

  app.get('/api/billing/qonto', async () => estado());

  /**
   * Guarda el identificador y la clave, prueba la conexión y elige la cuenta
   * (la del IBAN de las facturas o, si no, la principal). La lectura empieza
   * desde ahora: lo cobrado antes ya lo registró una persona.
   */
  app.put('/api/billing/qonto', { preHandler: requireSession }, async (req, reply) => {
    const body = conexionSchema.parse(req.body ?? {});
    const secret = body.secretKey || claveQontoGuardada();
    if (!secret) return reply.code(400).send({ error: 'Falta la clave secreta de Qonto.', code: 'validation' });
    let org;
    try {
      org = await leerOrganizacion({ login: body.login, secret });
    } catch (err) {
      return errorQonto(reply, err);
    }
    const cuenta = elegirCuenta(org.cuentas, getBillingProfile().iban);
    if (!cuenta) return reply.code(409).send({ error: 'La organización de Qonto no tiene ninguna cuenta activa en euros.', code: 'qonto_sin_cuenta' });
    const cambiaCuenta = getSetting('qontoBankAccountId') !== cuenta.id;
    setSetting('qontoLogin', body.login);
    if (body.secretKey) guardarClaveQonto(body.secretKey);
    setSetting('qontoBankAccountId', cuenta.id);
    setSetting('qontoIban', cuenta.iban || null);
    setSetting('qontoOrganizacion', org.nombre || null);
    if (cambiaCuenta || !getSetting('qontoCursor')) setSetting('qontoCursor', String(Date.now()));
    setSetting('qontoUltimoError', null);
    audit(req, 'billing_qonto_set', { type: 'system', id: 'qonto', detail: org.nombre || body.login });
    return estado();
  });

  /** Desconecta Qonto: borra las claves y, si puede, el aviso dado de alta en Qonto. */
  app.delete('/api/billing/qonto', { preHandler: requireSession }, async (req) => {
    const cred = credencialesQonto();
    const avisoId = getSetting('qontoWebhookId');
    if (cred && avisoId) await borrarAvisoQonto(cred, avisoId).catch(() => undefined);
    borrarAjustesQonto();
    audit(req, 'billing_qonto_removed', { type: 'system', id: 'qonto' });
    return estado();
  });

  /**
   * Da de alta en Qonto el aviso de movimientos hacia este Skyway, con un
   * secreto nuevo (el anterior se borra). Sin aviso, los ingresos se leen
   * igual cada 10 minutos: el aviso solo lo acelera.
   */
  app.post('/api/billing/qonto/aviso', { preHandler: requireSession }, async (req, reply) => {
    const cred = credencialesQonto();
    if (!cred) return reply.code(409).send({ error: 'Conecta antes Qonto.', code: 'qonto_sin_conectar' });
    const url = urlAviso();
    if (!url || !url.startsWith('https://')) {
      return reply.code(409).send({ error: 'Skyway necesita una dirección pública con https para recibir los avisos de Qonto.', code: 'sin_url_publica' });
    }
    const secreto = randomToken(32);
    let nuevo: string;
    try {
      nuevo = await crearAvisoQonto(cred, url, secreto);
    } catch (err) {
      return errorQonto(reply, err);
    }
    const anterior = getSetting('qontoWebhookId');
    setSetting('qontoWebhookId', nuevo);
    guardarSecretoAvisoQonto(secreto);
    if (anterior && anterior !== nuevo) await borrarAvisoQonto(cred, anterior).catch(() => undefined);
    audit(req, 'billing_qonto_webhook', { type: 'system', id: 'qonto' });
    return estado();
  });

  /** Lee los ingresos ahora, sin esperar al repaso. Con límite: cada lectura consulta a Qonto. */
  const limiteLectura = rateLimit({ max: 6, windowMs: 10 * 60_000, code: 'rate_limited' });
  app.post('/api/billing/qonto/leer', { preHandler: [requireAdminSinGestion, limiteLectura] }, async (req, reply) => {
    if (!credencialesQonto()) return reply.code(409).send({ error: 'Conecta antes Qonto.', code: 'qonto_sin_conectar' });
    const r = await sincronizarQonto();
    audit(req, 'billing_qonto_read', { type: 'system', id: 'qonto', detail: r.error ?? `${r.leidos} leídos, ${r.cobradas} cobradas` });
    if (r.error) return reply.code(502).send({ error: r.error, code: 'qonto' });
    return { ...estado(), leidos: r.leidos, cobradas: r.cobradas };
  });
}
