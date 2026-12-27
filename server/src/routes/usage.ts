import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertWorkspaceAccess, currentUser, requireAuth } from '../auth';
import { audit } from '../audit';
import { getProject, getService, ingestUsageEvent } from '../db';
import { rateLimit } from '../ratelimit';

/**
 * Tope de `metadata` serializado. Cada evento es una fila de `usage_events` que
 * no se poda: sin tope, un propietario con acceso a su cuenta llenaba el disco
 * del servidor con un megabyte por petición.
 */
export const METADATA_MAX_BYTES = 2048;
/** Eventos por minuto y cuenta (los administradores no cuentan). */
export const EVENTOS_POR_MINUTO = 300;

/**
 * Ingesta de consumo lógico/IA (tokens, peticiones, bytes…) para tarifar los
 * productos `metered`. Idempotente por `idempotencyKey`. El emisor debe tener
 * acceso al workspace del sujeto (admin, o propietario/miembro de la cuenta),
 * de modo que la facturación por uso no se pueda falsear desde fuera.
 */
const usageSchema = z.object({
  idempotencyKey: z.string().trim().min(6).max(200),
  subjectType: z.enum(['workspace', 'service']).default('workspace'),
  subjectId: z.string().trim().min(1),
  meter: z.enum(['ai_tokens_in', 'ai_tokens_cache_in', 'ai_tokens_out', 'ai_requests', 'ai_bytes', 'unit']),
  quantity: z.coerce.number().min(0).max(1e15),
  productId: z.string().trim().nullable().optional(),
  ts: z.coerce.number().int().min(0).optional(),
  metadata: z
    .record(z.string(), z.unknown())
    .refine((m) => Buffer.byteLength(JSON.stringify(m), 'utf8') <= METADATA_MAX_BYTES, {
      message: `Los metadatos del evento admiten hasta ${METADATA_MAX_BYTES} bytes.`,
    })
    .optional(),
});

/** (cuenta, medidor, día) ya trazados, para no auditar cada evento suelto. */
const trazaVista = new Set<string>();

/** Cuenta ya resuelta de cada petición, para que el límite cuente por cuenta y no por usuario. */
const cuentaDe = new WeakMap<object, string>();

export async function usageRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  // Por cuenta: varios usuarios o tokens de la misma cuenta comparten cupo.
  const limitePorCuenta = rateLimit({ max: EVENTOS_POR_MINUTO, windowMs: 60_000, key: (req) => `ws:${cuentaDe.get(req) ?? ''}` });

  app.post('/api/usage', async (req, reply) => {
    const body = usageSchema.parse(req.body);
    // Resolver el workspace del sujeto y exigir acceso a él.
    let workspaceId: string | null;
    if (body.subjectType === 'service') {
      const service = getService(body.subjectId);
      const project = service ? getProject(service.project_id) : undefined;
      workspaceId = project?.workspace_id ?? null;
      if (!workspaceId) return reply.code(404).send({ error: 'Servicio no encontrado o sin cuenta' });
    } else {
      workspaceId = body.subjectId;
    }
    if (!assertWorkspaceAccess(req, reply, workspaceId)) return reply;
    if (currentUser(req)!.role !== 'admin') {
      cuentaDe.set(req, workspaceId);
      await limitePorCuenta(req, reply);
      if (reply.sent) return reply;
    }

    // La marca temporal no puede caer en el futuro (evita adelantar consumo a ciclos venideros).
    const ts = Math.min(body.ts ?? Date.now(), Date.now());
    // La clave llega del cliente y `usage_events.idempotency_key` es única GLOBAL:
    // sin acotarla, un cliente podría adivinar (o leer, del `responseId` que él
    // mismo recibe) la clave que usará el medidor interno del gateway y ocupar su
    // sitio con cantidad 0, de modo que su consumo real se descartase por
    // duplicado. Se separan los espacios de nombres —«api:» aquí, «gw:» en
    // `aigateway.ts`— y se acota además al sujeto.
    const fresh = ingestUsageEvent({
      idempotencyKey: `api:${body.subjectType}:${body.subjectId}:${body.idempotencyKey}`,
      subjectType: body.subjectType,
      subjectId: body.subjectId,
      meter: body.meter,
      quantity: body.quantity,
      productId: body.productId ?? null,
      ts,
      metadata: body.metadata ? JSON.stringify(body.metadata) : null,
    });
    // El consumo ingerido por API acaba en una factura, así que interesa saber
    // quién lo inyecta. Pero una fila de auditoría por evento inunda una tabla que
    // no se poda: se deja traza UNA vez por (cuenta, medidor, día), que es lo que
    // de verdad sirve para investigar, y el volumen queda acotado.
    if (fresh) {
      const dia = Math.floor(ts / 86_400_000);
      const clave = `${workspaceId}:${body.meter}:${dia}`;
      if (!trazaVista.has(clave)) {
        if (trazaVista.size > 2000) trazaVista.clear(); // tope de memoria; se vuelve a trazar
        trazaVista.add(clave);
        audit(req, 'usage_ingested', { type: 'workspace', id: workspaceId, detail: `${body.meter} (primera ingesta del día)` });
      }
    }
    return { ok: true, duplicate: !fresh };
  });
}
