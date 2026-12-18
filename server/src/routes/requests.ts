/**
 * API de administración de solicitudes (`/api/requests/*`). Solo administrador.
 * Las solicitudes nuevas llegan por la API del portal (`routes/portal.ts`), que
 * llama a `createRequest`.
 */
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser, requireAdmin, requireAuth } from '../auth';
import { audit } from '../audit';
import { createQuote, getQuote, getQuoteSettings, quoteAdminView } from '../quotes';
import { countNewRequests, deleteRequest, getRequest, linkRequestQuote, listRequests, updateRequest } from '../requests';
import { QuoteError } from '../quotes';
import { negocioErrorHandler, parseBody } from './quotes';

export async function requestRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireAdmin);
  app.setErrorHandler(negocioErrorHandler);

  const load = (id: string) => {
    const r = getRequest(id);
    if (!r) throw new QuoteError(404, 'request_not_found', 'La solicitud no existe.');
    return r;
  };

  app.get('/api/requests', async (req) => {
    const qs = parseBody(
      z.object({
        status: z.enum(['new', 'in_progress', 'done', 'archived']).optional().or(z.literal('').transform(() => undefined)),
        kind: z.enum(['quote', 'change', 'support', 'other']).optional().or(z.literal('').transform(() => undefined)),
      }),
      req.query,
    );
    return { requests: listRequests(qs), counts: { new: countNewRequests() } };
  });

  app.get('/api/requests/:id', async (req) => ({ request: load((req.params as { id: string }).id) }));

  app.patch('/api/requests/:id', async (req) => {
    const r = load((req.params as { id: string }).id);
    const body = parseBody(z.object({ status: z.enum(['new', 'in_progress', 'done', 'archived']).optional(), notes: z.string().max(5000).optional() }), req.body);
    const next = updateRequest(r.id, body)!;
    audit(req, 'request_updated', { type: 'request', id: r.id, detail: body.status ?? 'notas' });
    return { request: next };
  });

  app.delete('/api/requests/:id', async (req) => {
    const r = load((req.params as { id: string }).id);
    deleteRequest(r.id);
    audit(req, 'request_deleted', { type: 'request', id: r.id });
    return { ok: true };
  });

  // Crea un presupuesto en borrador con los datos de la solicitud. Si ya tiene
  // uno vivo, lo devuelve (pulsar dos veces no crea dos presupuestos).
  app.post('/api/requests/:id/quote', async (req, reply) => {
    const r = load((req.params as { id: string }).id);
    const existente = r.quoteId ? getQuote(r.quoteId) : null;
    if (existente && existente.status !== 'cancelled') return { quote: quoteAdminView(existente), created: false };
    const u = currentUser(req);
    const settings = getQuoteSettings();
    const q = createQuote(
      {
        workspaceId: r.workspaceId,
        requestId: r.id,
        customerName: (r.company || r.name).slice(0, 160),
        contactName: r.name.slice(0, 120),
        email: r.email,
        phone: r.phone.slice(0, 40),
        title: (r.subject || 'Presupuesto').slice(0, 160),
        intro: settings.defaultIntro,
        terms: settings.defaultTerms,
        notesInternal: `Solicitud del ${new Date(r.createdAt).toISOString().slice(0, 10)}:\n${r.message}`.slice(0, 4000),
        lines: [],
      },
      u ? `admin:${u.email}` : 'admin',
      u?.id ?? null,
    );
    linkRequestQuote(r.id, q.id);
    audit(req, 'request_quote_created', { type: 'request', id: r.id, detail: q.number });
    reply.code(201);
    return { quote: quoteAdminView(q), created: true };
  });
}
