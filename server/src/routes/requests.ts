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
import { EnvioRespuestaError, MAX_TEXTO_RESPUESTA } from '../respuestamarca';
import { responderSolicitud, respuestaInicial, vistaDeSolicitud } from '../respuestasolicitud';
import { rateLimit } from '../ratelimit';
import { requirePersona } from './captacion';
import { countNewRequests, deleteRequest, getRequest, linkRequestQuote, listRequests, updateRequest } from '../requests';
import { QuoteError } from '../quotes';
import { negocioErrorHandler, parseBody } from './quotes';
import { CatalogItem, accountCurrency, catalogQuoteLines, quotableProduct } from './launch';
import { getProduct, getWorkspace, negocioAll, transaction } from '../db';
import { QuoteLineInput } from '../quotes';
import { RequestRow, requestItems } from '../requests';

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

  app.get('/api/requests/:id', async (req) => {
    const r = load((req.params as { id: string }).id);
    return { request: r, respuesta: respuestaInicial(r) };
  });

  // El correo como lo recibirá quien la envió. Sin `texto`, el inicial.
  app.post('/api/requests/:id/vista', { preHandler: requirePersona }, async (req, reply) => {
    const r = load((req.params as { id: string }).id);
    const { texto } = parseBody(z.object({ texto: z.string().max(MAX_TEXTO_RESPUESTA * 2).optional() }).strict(), req.body ?? {});
    reply.header('Cache-Control', 'no-store');
    return vistaDeSolicitud(r, texto);
  });

  // Contestarla: solo una persona con su sesión, nunca un token de API.
  app.post('/api/requests/:id/responder', { preHandler: [requirePersona, rateLimit({ max: 30, windowMs: 60 * 60_000 })] }, async (req, reply) => {
    const r = load((req.params as { id: string }).id);
    const { texto } = parseBody(z.object({ texto: z.string().max(MAX_TEXTO_RESPUESTA * 2) }).strict(), req.body);
    try {
      await responderSolicitud(r, texto);
    } catch (err) {
      if (err instanceof EnvioRespuestaError) return reply.code(err.status).send({ error: err.message, code: err.code });
      throw err;
    }
    audit(req, 'request_replied', { type: 'request', id: r.id });
    return { request: load(r.id) };
  });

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
    const result = transaction(() => {
      const r = load((req.params as { id: string }).id);
      // El enlace puede haber quedado desactualizado. No elegir entre varios documentos.
      const linked = r.quoteId ? getQuote(r.quoteId) : null;
      const conflict = () => new QuoteError(409, 'request_quote_conflict', 'Revisa la vinculación de la solicitud antes de crear otro presupuesto.');
      if (r.quoteId && (!linked || linked.request_id !== r.id || (r.workspaceId && linked.workspace_id !== r.workspaceId))) throw conflict();
      if (linked && linked.status !== 'cancelled') return { quote: linked, created: false };
      const prior = negocioAll<{ id: string }>("SELECT id FROM quotes WHERE request_id = ? AND status <> 'cancelled' LIMIT 2", r.id);
      if (prior.length > 1) throw conflict();
      if (prior.length === 1) {
        const previous = getQuote(prior[0].id);
        if (!previous || (r.workspaceId && previous.workspace_id !== r.workspaceId)) throw conflict();
        linkRequestQuote(r.id, previous.id);
        return { quote: previous, created: false };
      }
      const u = currentUser(req);
      const settings = getQuoteSettings();
      // Lo que pidió el cliente desde el catálogo (`meta.items`) ya viene como
      // líneas; lo que ya no se puede presupuestar se queda fuera y se anota.
      const { lines, omitidos } = linesFromRequest(r);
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
          notesInternal: [
            `Solicitud del ${new Date(r.createdAt).toISOString().slice(0, 10)}:\n${r.message}`,
            omitidos.length ? `Productos solicitados que ya no se ofrecen: ${omitidos.join(', ')}.` : '',
          ]
            .filter(Boolean)
            .join('\n\n')
            .slice(0, 4000),
          lines,
        },
        u ? `admin:${u.email}` : 'admin',
        u?.id ?? null,
      );
      linkRequestQuote(r.id, q.id);
      return { quote: q, created: true };
    });
    if (result.created) {
      audit(req, 'request_quote_created', { type: 'request', id: result.quote.request_id!, detail: result.quote.number });
      reply.code(201);
    }
    return { quote: quoteAdminView(result.quote), created: result.created };
  });
}

/** Líneas del presupuesto con los productos que trae la solicitud (`meta.items`). */
function linesFromRequest(r: RequestRow): { lines: QuoteLineInput[]; omitidos: string[] } {
  const items = requestItems(r.meta);
  if (items.length === 0) return { lines: [], omitidos: [] };
  const ws = r.workspaceId ? getWorkspace(r.workspaceId) : undefined;
  const currency = accountCurrency(ws);
  const validos: CatalogItem[] = [];
  const omitidos: string[] = [];
  for (const it of items) {
    const p = getProduct(it.productId);
    if (quotableProduct(p) && p.currency.toUpperCase() === currency) validos.push({ productId: p.id, qty: it.qty });
    else omitidos.push(it.name || it.productId);
  }
  return { lines: catalogQuoteLines(validos, { currency }), omitidos };
}
