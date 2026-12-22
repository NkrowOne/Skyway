/**
 * Alta de cliente en un paso (`POST /api/clients/onboard`): la cuenta con sus
 * datos fiscales y, opcionalmente, su usuario propietario (con bienvenida), su
 * cliente de correo en Mailway y una clave del gateway de IA. Un paso opcional
 * que falla no deshace la cuenta: se informa en `warnings`.
 */
import { errorNifCliente } from '../nif';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser, hashApiToken, requireAdmin, requireAuth } from '../auth';
import { audit } from '../audit';
import { PROXY_KEY_PREFIX } from '../aigateway';
import { ensureClientAccount, sendPortalWelcome } from '../clientaccounts';
import { createWorkspaceApiKey, getPlan, transaction, updateWorkspaceAi } from '../db';
import { MailwayError, ensureClient, mailwayConfigured, workspaceExternalRef } from '../mailway';
import { workspaceClientName } from '../mailwaycuentas';
import { QuoteError } from '../quotes';
import { VISIBLE_NAME_RE, randomToken } from '../util';
import { MAX_TAGS, MAX_TAG_LENGTH } from '../workspacetags';
import { negocioErrorHandler, parseBody } from './quotes';

const NO_CONTROL = 'No puede contener saltos de línea ni caracteres de control.';
const unaLinea = (max: number, min = 0) => z.string().trim().min(min).max(max).regex(VISIBLE_NAME_RE, NO_CONTROL);
const email = z.string().trim().toLowerCase().email('El correo electrónico no es válido.').max(200);

const onboardSchema = z.object({
  account: z.object({
    name: unaLinea(80, 1),
    taxId: unaLinea(60).optional(),
    address: z.string().trim().max(400).optional(),
    country: z.string().trim().length(2).toUpperCase().optional(),
    billingEmail: z.union([email, z.literal('')]).optional(),
    contactName: unaLinea(120).optional(),
    contactPhone: unaLinea(40).optional(),
    planId: z.string().trim().max(60).optional(),
    billingDay: z.coerce.number().int().min(1).max(28).optional(),
    notes: z.string().trim().max(2000).optional(),
    // Clasificación del operador (interna, como las notas).
    tags: z
      .array(unaLinea(MAX_TAG_LENGTH, 1))
      .max(MAX_TAGS, `Una cuenta admite ${MAX_TAGS} etiquetas como máximo.`)
      .optional(),
  }),
  owner: z.object({ email, sendWelcome: z.boolean().optional() }).optional(),
  mail: z.object({ planId: z.string().trim().max(60).optional() }).optional(),
  ai: z
    .object({
      keyName: unaLinea(60).optional(),
      budgetCentsMonth: z.coerce.number().int().min(0).max(100_000_00).nullable().optional(),
      rateLimitRpm: z.coerce.number().int().min(1).max(100_000).nullable().optional(),
    })
    .optional(),
});

export async function onboardingRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireAdmin);
  app.setErrorHandler(negocioErrorHandler);

  app.post('/api/clients/onboard', async (req) => {
    const body = parseBody(onboardSchema, req.body);
    // Crear una clave de IA es emitir un secreto: como el resto de secretos,
    // exige sesión de navegador (un token robado no puede fabricar claves).
    if (body.ai && req.authMethod !== 'cookie') {
      throw new QuoteError(403, 'session_required', 'Crear la clave de IA requiere una sesión de navegador, no un token de API.');
    }
    if (body.account.planId) {
      const plan = getPlan(body.account.planId);
      if (!plan || plan.archived) {
        throw new QuoteError(400, 'validation', 'El plan no existe o está archivado.', { 'account.planId': 'El plan no existe o está archivado.' });
      }
    }
    const errorNif = errorNifCliente(body.account.taxId, body.account.country);
    if (errorNif) throw new QuoteError(400, 'validation', errorNif, { 'account.taxId': errorNif });
    const warnings: string[] = [];
    const account = transaction(() =>
      ensureClientAccount({
        name: body.account.name,
        taxId: body.account.taxId,
        address: body.account.address,
        country: body.account.country,
        billingEmail: body.account.billingEmail || body.owner?.email,
        contactName: body.account.contactName,
        contactPhone: body.account.contactPhone,
        ownerEmail: body.owner?.email,
        planId: body.account.planId ?? null,
        billingDay: body.account.billingDay,
        notes: body.account.notes,
        tags: body.account.tags,
        // Un alta explícita siempre crea una cuenta nueva.
        reuseOwnerAccount: false,
      }),
    );
    warnings.push(...account.warnings);
    const ws = account.workspace;
    audit(req, 'client_onboarded', { type: 'workspace', id: ws.id, detail: `${ws.name}${account.ownerCreated ? ' · propietario creado' : ''}` });

    let welcomeSent = false;
    if (account.owner && account.ownerCreated && body.owner?.sendWelcome !== false) {
      welcomeSent = await sendPortalWelcome(account.owner.id);
      if (!welcomeSent) warnings.push('No se ha podido enviar la bienvenida. Revisa el servidor de correo y la URL pública del Área de clientes.');
    }

    let mail: { ok: boolean; clientId?: string; error?: string } | null = null;
    if (body.mail) {
      if (!mailwayConfigured()) {
        mail = { ok: false, error: 'Mailway no está configurado.' };
      } else {
        try {
          const res = await ensureClient({
            externalRef: workspaceExternalRef(ws.id),
            name: workspaceClientName(ws),
            contactEmail: body.owner?.email || ws.billing_email || undefined,
            planId: body.mail.planId || undefined,
          });
          mail = { ok: true, clientId: res.client.id };
          audit(req, 'client_onboarded_mail', { type: 'workspace', id: ws.id, detail: res.client.id });
        } catch (err) {
          mail = { ok: false, error: err instanceof MailwayError ? err.message : 'No se ha podido crear el cliente de correo.' };
        }
      }
      if (!mail.ok) warnings.push(`Correo: ${mail.error}`);
    }

    let aiKey: { id: string; prefix: string; key: string } | null = null;
    if (body.ai) {
      try {
        const secret = `${PROXY_KEY_PREFIX}${randomToken(24)}`;
        const row = createWorkspaceApiKey({
          workspace_id: ws.id,
          name: body.ai.keyName || 'Principal',
          key_hash: hashApiToken(secret),
          prefix: secret.slice(0, PROXY_KEY_PREFIX.length + 8),
          budget_cents_month: body.ai.budgetCentsMonth ?? null,
          rate_limit_rpm: body.ai.rateLimitRpm ?? null,
          created_by: currentUser(req)?.id ?? null,
        });
        // Sin la IA activada en la cuenta, el gateway rechaza la clave recién creada.
        updateWorkspaceAi(ws.id, { ai_enabled: 1 });
        aiKey = { id: row.id, prefix: row.prefix, key: secret };
        audit(req, 'ws_api_key_created', { type: 'workspace', id: ws.id, detail: row.name });
      } catch {
        warnings.push('No se ha podido crear la clave de IA.');
      }
    }

    return {
      workspace: { id: ws.id, name: ws.name },
      owner: account.owner ? { id: account.owner.id, email: account.owner.email, created: account.ownerCreated } : null,
      welcomeSent,
      mail,
      aiKey,
      warnings,
    };
  });
}
