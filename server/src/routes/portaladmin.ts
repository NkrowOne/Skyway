/**
 * Ajustes del Área de clientes y claves `skp_` de la API del portal (solo
 * administración). Crear y revocar claves exige sesión de navegador: un token
 * `sky_` robado no puede fabricarse una credencial que sobreviva a su revocación.
 * El secreto de una clave se devuelve una sola vez, al crearla.
 */
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser, hashApiToken, requireAdmin, requireAdminSinGestion, requireSession } from '../auth';
import { audit } from '../audit';
import {
  adminNotifyEmail,
  brandLogo,
  brandName,
  canSendMail,
  DOMINIO_TRASLADABLE_RE,
  getPortalSettings,
  hasCustomBrandLogo,
  MAX_LOGO_BYTES,
  portalPublicUrl,
  saveBrandLogo,
  savePortalSettings,
  sendBrandMail,
  validarLogo,
} from '../brandmail';
import { cuentaTick } from '../cuentanubimio';
import { fijarCuentaPropia, hayCuentaPropia } from '../cuentapropia';
import { getPortalKey, getWorkspace, insertPortalKey, listPortalKeys, revokePortalKey } from '../db';
import { exigirSesionDeSkyway } from '../gestionauth';
import { generatePortalKey } from '../portalauth';
import { normalizePublicBase, saveSkywayUrlSetting, skywayPublicUrl, skywayUrlFromEnv } from '../sso';
import { cerrarTrasladoCom, trasladosComAbiertos } from '../trasladocom';
import { autorizarTraslado, desautorizarTraslado, TrasladoError } from '../trasladoentrada';

const MAX_CLAVES_VIVAS = 20;

function settingsView() {
  return {
    ...getPortalSettings(),
    transferDomains: getPortalSettings().transferDomains.map((t) => ({ ...t, nombre: getWorkspace(t.cuenta)?.name ?? 'Cuenta eliminada' })),
    // Añadido al contrato: si los correos llevan un logotipo subido (si no, el de Nubimio).
    customLogo: hasCustomBrandLogo(),
    // Añadido al contrato: URL pública del panel para los saltos al panel de
    // Skyway cuando no hay SKYWAY_DOMAIN (con él, manda el dominio y no se edita).
    skywayUrl: skywayPublicUrl(),
    skywayUrlFromEnv: skywayUrlFromEnv(),
  };
}

const urlOVacia = (msg: string) =>
  z
    .string()
    .trim()
    .max(300)
    .refine((v) => v === '' || normalizePublicBase(v) !== '', msg);

const settingsSchema = z
  .object({
    publicUrl: urlOVacia('La dirección de la web debe empezar por https:// (o http://) y no contener parámetros.').optional(),
    brandName: z.string().trim().max(120).optional(),
    supportEmail: z.union([z.literal(''), z.string().trim().email('El correo de soporte no es válido.').max(200)]).optional(),
    // Pie de los correos a clientes (el WhatsApp sale de «WhatsApp»).
    activity: z.string().trim().max(120).optional(),
    loginEnabled: z.boolean().optional(),
    ssoEnabled: z.boolean().optional(),
    skywayUrl: urlOVacia('La dirección del panel debe empezar por https:// (o http://) y no contener parámetros.').optional(),
    // Qué gestiona el propio cliente: claves de IA, buzones y alias, su equipo, su alojamiento y sus dominios.
    selfService: z
      .object({ ai: z.boolean().optional(), mail: z.boolean().optional(), team: z.boolean().optional(), hosting: z.boolean().optional(), files: z.boolean().optional(), domains: z.boolean().optional(), transfers: z.boolean().optional(), transfersCom: z.boolean().optional() })
      .strict()
      .optional(),
  })
  .strict();

export async function portalAdminRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAdmin);

  app.get('/api/portal-admin/settings', async () => settingsView());

  app.put('/api/portal-admin/settings', async (req, reply) => {
    const parsed = settingsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join('; '), code: 'validation' });
    }
    const { skywayUrl, ...rest } = parsed.data;
    if (rest.publicUrl !== undefined) rest.publicUrl = normalizePublicBase(rest.publicUrl);
    // Estas dos direcciones deciden a dónde van los enlaces de acceso de los
    // clientes y el acceso de un administrador al panel de Nubimio. Con la
    // clave de gestión no se cambian: quien la robara de la web pública podría
    // apuntarlas a un dominio suyo. Con un token tampoco, por lo mismo.
    if (req.authMethod !== 'cookie') {
      const cambiaWeb = rest.publicUrl !== undefined && rest.publicUrl !== getPortalSettings().publicUrl;
      const cambiaPanel = skywayUrl !== undefined && !skywayUrlFromEnv() && normalizePublicBase(skywayUrl) !== skywayPublicUrl();
      if (cambiaWeb || cambiaPanel) {
        return exigirSesionDeSkyway(reply, 'La dirección de la web y la del panel se cambian en Skyway, con la sesión iniciada.');
      }
    }
    // Los traslados automáticos gastan sin que nadie lo apruebe: activarlos es de una persona. Desactivarlos, no.
    const { selfService } = getPortalSettings();
    if (req.authMethod !== 'cookie' && (['transfers', 'transfersCom'] as const).some((k) => rest.selfService?.[k] === true && !selfService[k])) {
      return exigirSesionDeSkyway(reply, 'El traslado automático de dominios se activa en Skyway, con la sesión iniciada.');
    }
    const webAntes = getPortalSettings().publicUrl;
    const webAhora = savePortalSettings(rest).publicUrl;
    // Guardar otra cosa no la vuelve a deducir: los dominios sí los puede mover un token.
    if (req.authMethod === 'cookie' && (webAhora !== webAntes || (rest.publicUrl !== undefined && !hayCuentaPropia()))) fijarCuentaPropia();
    if (skywayUrl !== undefined && !skywayUrlFromEnv()) saveSkywayUrlSetting(skywayUrl);
    // La marca y la dirección del panel son lo que Skyway presenta a Mailway
    // para la cuenta única: si llegan en el cambio, se le dicen ya, sin esperar
    // al planificador. El resto de ajustes no le dice nada nuevo a Mailway.
    if (skywayUrl !== undefined || rest.brandName !== undefined) void cuentaTick();
    audit(req, 'portal_settings_updated', { type: 'settings', id: 'portal', detail: Object.keys(parsed.data).join(', ') });
    return settingsView();
  });

  // Traslado automático de un dominio concreto para una cuenta concreta, con el general desactivado. De uno en uno y no
  // con el resto de ajustes, para que la actividad diga cuál y una pantalla antigua no devuelva uno ya usado.
  // Permite un gasto: con la sesión de una persona. Retirarlo lo puede hacer también un token.
  app.put('/api/portal-admin/transfer-domains', { preHandler: requireSession }, async (req, reply) => {
    const parsed = z.object({ dominio: z.string().trim().toLowerCase().regex(DOMINIO_TRASLADABLE_RE, 'Escribe un dominio .es o .com, sin «www».'), cuenta: z.string().min(1).max(80) }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join('; '), code: 'validation' });
    const ws = getWorkspace(parsed.data.cuenta);
    if (!ws) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'not_found' });
    try {
      autorizarTraslado(ws, parsed.data.dominio);
    } catch (e) {
      if (e instanceof TrasladoError) return reply.code(e.status).send({ error: e.message, code: e.code });
      throw e;
    }
    audit(req, 'transfer_domain_allowed', { type: 'workspace', id: ws.id, detail: parsed.data.dominio });
    return settingsView();
  });

  app.delete<{ Params: { dominio: string } }>('/api/portal-admin/transfer-domains/:dominio', { preHandler: requireAdminSinGestion }, async (req, reply) => {
    const dominio = req.params.dominio.toLowerCase();
    const { cuenta } = getPortalSettings().transferDomains.find((t) => t.dominio === dominio) ?? {};
    if (!cuenta || !desautorizarTraslado(dominio)) return reply.code(404).send({ error: 'Ese dominio no está autorizado.', code: 'not_found' });
    audit(req, 'transfer_domain_revoked', { type: 'workspace', id: cuenta, detail: dominio });
    return settingsView();
  });

  // Los .com que se están preparando o trasladando, y cerrar uno que no va a seguir (pago devuelto, dominio de otra cuenta).
  app.get('/api/portal-admin/transfers', { preHandler: requireSession }, async () => ({ transfers: trasladosComAbiertos() }));

  app.post('/api/portal-admin/transfers/close', { preHandler: requireSession }, async (req, reply) => {
    const parsed = z.object({ dominio: z.string().trim().toLowerCase().regex(DOMINIO_TRASLADABLE_RE, 'Indica el dominio.'), cuenta: z.string().min(1).max(80) }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues.map((i) => i.message).join('; '), code: 'validation' });
    const { dominio, cuenta } = parsed.data;
    const ws = getWorkspace(cuenta);
    if (!ws) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'not_found' });
    try {
      if (!(await cerrarTrasladoCom(ws, dominio))) return reply.code(404).send({ error: 'Esa cuenta no tiene ningún traslado de ese dominio.', code: 'not_found' });
    } catch (e) {
      if (e instanceof TrasladoError) return reply.code(e.status).send({ error: e.message, code: e.code });
      throw e;
    }
    audit(req, 'domain_transfer_closed', { type: 'workspace', id: ws.id, detail: dominio });
    return { transfers: trasladosComAbiertos() };
  });

  // Logotipo de los correos de marca. Va en la cabecera en tinta: tiene que ser
  // claro. Desde Skyway, con la sesión o con un token de administrador: la clave
  // de gestión no entra (lo que se pone en cada correo a los clientes se decide aquí).
  app.get('/api/portal-admin/logo', async (_req, reply) => {
    reply.header('Content-Type', 'image/png').header('Cache-Control', 'no-store');
    return reply.send(brandLogo());
  });

  app.put('/api/portal-admin/logo', { preHandler: requireAdminSinGestion, bodyLimit: Math.ceil(MAX_LOGO_BYTES * 1.4) + 1024 }, async (req, reply) => {
    const parsed = z.object({ png: z.string().max(Math.ceil(MAX_LOGO_BYTES * 1.4)) }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Envía el logotipo en PNG codificado en base64.', code: 'validation' });
    const limpio = parsed.data.png.replace(/^data:image\/png;base64,/, '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(limpio)) return reply.code(400).send({ error: 'El logotipo no está codificado en base64.', code: 'validation' });
    const png = Buffer.from(limpio, 'base64');
    const error = validarLogo(png);
    if (error) return reply.code(400).send({ error, code: 'invalid_logo' });
    saveBrandLogo(png);
    audit(req, 'brand_logo_updated', { type: 'settings', id: 'portal', detail: `${png.length} bytes` });
    return settingsView();
  });

  app.delete('/api/portal-admin/logo', { preHandler: requireAdminSinGestion }, async (req) => {
    saveBrandLogo(null);
    audit(req, 'brand_logo_removed', { type: 'settings', id: 'portal' });
    return settingsView();
  });

  app.get('/api/portal-admin/keys', async () => ({
    keys: listPortalKeys().map((k) => ({
      id: k.id,
      name: k.name,
      prefix: k.prefix,
      status: k.revoked_at ? 'revoked' : 'active',
      createdAt: k.created_at,
      lastUsedAt: k.last_used_at,
    })),
  }));

  app.post('/api/portal-admin/keys', { preHandler: requireSession }, async (req, reply) => {
    const parsed = z.object({ name: z.string().trim().min(1, 'Indica un nombre para la clave.').max(80) }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
    if (listPortalKeys().filter((k) => !k.revoked_at).length >= MAX_CLAVES_VIVAS) {
      return reply.code(409).send({ error: `No se pueden tener más de ${MAX_CLAVES_VIVAS} claves activas. Revoca alguna antes de crear otra.`, code: 'too_many_keys' });
    }
    const secret = generatePortalKey();
    const row = insertPortalKey({
      name: parsed.data.name,
      key_hash: hashApiToken(secret),
      prefix: secret.slice(0, 12),
      created_by: currentUser(req)?.id ?? null,
    });
    audit(req, 'portal_key_created', { type: 'portal_key', id: row.id, detail: row.name });
    return {
      key: secret,
      info: { id: row.id, name: row.name, prefix: row.prefix, status: 'active', createdAt: row.created_at, lastUsedAt: null },
    };
  });

  app.delete('/api/portal-admin/keys/:id', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = getPortalKey(id);
    if (!row) return reply.code(404).send({ error: 'La clave no existe.', code: 'not_found' });
    revokePortalKey(id);
    audit(req, 'portal_key_revoked', { type: 'portal_key', id, detail: row.name });
    return { ok: true };
  });

  app.post('/api/portal-admin/test-email', async (req, reply) => {
    const parsed = z.object({ to: z.string().trim().email('El correo no es válido.').max(200).optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
    const to = parsed.data.to ?? (currentUser(req)?.email || adminNotifyEmail());
    // La web del panel espera 200 también cuando el envío falla: `{ ok: false, to, error }`.
    if (!to) return { ok: false, to: '', error: 'No hay ningún correo al que enviar la prueba.' };
    if (!canSendMail()) return { ok: false, to, error: 'Falta configurar el correo saliente.' };
    const url = portalPublicUrl();
    const r = await sendBrandMail({
      to,
      kind: 'test',
      subject: `Correo de prueba · ${brandName()}`,
      label: 'Prueba',
      preheader: 'Vista previa de los correos que reciben tus clientes.',
      heading: 'Correo de prueba',
      paragraphs: [
        'Este es un correo de prueba del Área de clientes. Así verán tus clientes los correos de tu marca, con el logotipo y el pie de los ajustes.',
        ...(url ? [] : ['El Área de clientes todavía no tiene una dirección configurada.']),
      ],
      details: [
        { label: 'Marca', value: brandName() },
        { label: 'Área de clientes', value: url ? `${url}/clientes` : '' },
      ],
      ...(url ? { action: { label: 'Acceder al Área de clientes', url: `${url}/clientes/entrar` } } : {}),
    });
    audit(req, 'portal_test_email', { type: 'email', id: to, detail: r.ok ? 'enviado' : 'fallido' });
    if (!r.ok) return { ok: false, to, error: `No se ha podido enviar el correo de prueba: ${r.error}` };
    return { ok: true, to };
  });
}
