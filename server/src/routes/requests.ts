/**
 * API de administración de solicitudes (`/api/requests/*`). Solo administrador.
 * Las solicitudes nuevas llegan por la API del portal (`routes/portal.ts`), que
 * llama a `createRequest`.
 */
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { currentUser, requireAdmin, requireAuth } from '../auth';
import { pideAprobacion } from '../borradosintoken';
import { avisaAlResolver } from '../cierresolicitud';
import { conToken } from '../sinsesion';
import { audit } from '../audit';
import { createQuote, getQuote, getQuoteSettings, quoteAdminView } from '../quotes';
import { EnvioRespuestaError, MAX_TEXTO_RESPUESTA } from '../respuestamarca';
import { responderSolicitud, respuestaInicial, vistaDeSolicitud } from '../respuestasolicitud';
import { rateLimit } from '../ratelimit';
import { requirePersona } from './captacion';
import { ImagenError, leerImagen, vistaImagenes } from '../imagenessolicitud';
import { countNewRequests, deleteRequest, getRequest, linkRequestQuote, listRequests, updateRequest } from '../requests';
import { QuoteError } from '../quotes';
import { exigeDuenoOSesion, negocioErrorHandler, parseBody } from './quotes';
import { CatalogItem, accountCurrency, catalogQuoteLines, quotableProduct } from './launch';
import { getProduct, getWorkspace, listProducts } from '../db';
import { QuoteLineInput } from '../quotes';
import { RequestRow, dominioSolicitado, requestItems } from '../requests';
import { lineasDelPack } from '../captacioncircuito';
import { NOMBRES_WEB } from '../nombrescatalogo';
import { gestionAdministrativa } from '../gestioncontrato';
import { cambioWebAdministrativo } from '../cambiowebportal';
import { CON_COBRO, META_TIENDA, cambiosDeSolicitud, corregirCambios, tieneCobro } from '../gestiontienda';
import { MINUTOS_HORA, tarifaCambios, tarifaHoraCambios } from '../minutoscuenta';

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
    return { request: r, imagenes: vistaImagenes(r.id), respuesta: respuestaInicial(r), gestion: gestionAdministrativa(r), cambioWeb: cambioWebAdministrativo(r), tienda: cambiosDeSolicitud(r.id) };
  });

  // Siempre como descarga, con el tipo que comprobó el servidor y sin caché.
  app.get('/api/requests/:id/imagenes/:imagen', async (req, reply) => {
    const { id, imagen } = req.params as { id: string; imagen: string };
    try {
      const { tipo, nombre, datos } = await leerImagen(load(id).id, imagen);
      audit(req, 'request_image_downloaded', { type: 'request', id, detail: imagen });
      return reply
        .header('Content-Disposition', `attachment; filename="${nombre}"`)
        .header('Cache-Control', 'no-store')
        .header('Content-Security-Policy', "default-src 'none'")
        .type(tipo)
        .send(datos);
    } catch (err) {
      if (err instanceof ImagenError) return reply.code(err.status).send({ error: err.message, code: err.code });
      throw err;
    }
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

  app.patch('/api/requests/:id', async (req, reply) => {
    const r = load((req.params as { id: string }).id);
    const body = parseBody(z.object({ tiendaCambios: z.number().int().min(0).max(500).optional(), status: z.enum(['new', 'in_progress', 'done', 'archived']).optional(), notes: z.string().max(5000).optional() }), req.body);
    // Resolver la de un cliente le envía un correo y, en su tienda, cobra los cambios de más: con un token, lo decide una persona.
    if (body.status === 'done' && avisaAlResolver(r.id) && pideAprobacion(req, reply, 'resolver_solicitud')) return reply;
    // Reabrirla retira el cobro de sus cambios de más.
    if ((body.status === 'new' || body.status === 'in_progress') && conToken(req) && cambiosDeSolicitud(r.id)?.cargo === 'pendiente') {
      return reply.code(403).send({ error: 'Esta solicitud tiene un cobro pendiente. Reábrela con la sesión del panel.', code: 'session_required' });
    }
    const { tiendaCambios, ...cambio } = body;
    if (tiendaCambios !== undefined) {
      if (conToken(req)) return reply.code(403).send({ error: 'El número de cambios se corrige con la sesión del panel.', code: 'session_required' });
      if (!corregirCambios(r.id, tiendaCambios)) throw new QuoteError(409, 'store_changes_locked', 'El número de cambios de esta solicitud ya no se puede corregir.');
    }
    const next = updateRequest(r.id, cambio)!;
    audit(req, 'request_updated', { type: 'request', id: r.id, detail: body.status ?? (tiendaCambios !== undefined ? `cambios de la tienda: ${tiendaCambios}` : 'notas') });
    return { request: next };
  });

  app.delete('/api/requests/:id', async (req, reply) => {
    const r = load((req.params as { id: string }).id);
    if (tieneCobro(r.id)) throw new QuoteError(409, 'request_charged', CON_COBRO);
    if (pideAprobacion(req, reply, 'borrar_solicitud')) return reply;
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
    exigeDuenoOSesion(req, r.workspaceId);
    const u = currentUser(req);
    const settings = getQuoteSettings();
    // Lo que pidió el cliente desde el catálogo (`meta.items`) ya viene como
    // líneas; lo que ya no se puede presupuestar se queda fuera y se anota.
    const { lines, omitidos, incluido } = linesFromRequest(r);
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
        notesInternal: notasDesdeSolicitud(r, incluido, omitidos),
        lines,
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

/** Prioriza la nota de gestión, que no debe quedar oculta por un mensaje largo del cliente. */
function notasDesdeSolicitud(r: RequestRow, incluido: string, omitidos: string[]): string {
  const fecha = new Date(r.createdAt).toISOString().slice(0, 10);
  const dominio = typeof r.meta.dominio === 'string' ? `Dominio: ${r.meta.dominio}.` : '';
  const productos = omitidos.length ? `Productos solicitados que ya no se ofrecen: ${omitidos.join(', ')}.` : '';
  // El asistente solo funciona en una web de Nubimio: sin ella en la solicitud, no se vende a ciegas.
  const servicios = Array.isArray(r.meta.servicios) ? r.meta.servicios : [];
  const sinWeb = servicios.includes('Asistente con IA') && !servicios.some((x) => x === 'Página web' || x === 'Tienda online')
    ? 'El asistente con IA requiere una web de Nubimio: comprueba que el cliente la tiene o añádela al presupuesto.'
    : '';
  const maximo = 4000;
  if (!incluido) return [sinWeb, `Solicitud del ${fecha}:\n${r.message}`, dominio, productos].filter(Boolean).join('\n\n').slice(0, maximo);
  const inicio = `${[sinWeb, incluido].filter(Boolean).join('\n\n')}\n\nSolicitud original ${r.numero || r.id} del ${fecha}:\n`;
  const texto = [r.message, dominio, productos].filter(Boolean).join('\n\n');
  if (inicio.length + texto.length <= maximo) return inicio + texto;
  const aviso = '\n\n[Texto abreviado. Consulta la solicitud original para ver el mensaje completo.]';
  return inicio + texto.slice(0, maximo - inicio.length - aviso.length).trimEnd() + aviso;
}

/**
 * Un cambio que se cobra: el tramo mínimo de la hora de cambios. Al aceptarlo, el cliente
 * lo paga con tarjeta o por transferencia. Si está incluido en su contrato, no lleva línea.
 */
function lineasDeCambio(r: RequestRow): { lines: QuoteLineInput[]; incluido: string } {
  if (r.meta.tienda === META_TIENDA) return { lines: [], incluido: 'Revisa en la ficha de la solicitud los cambios incluidos, los adicionales aceptados y el estado del cargo. Los posibles cargos adicionales siguen el circuito de la solicitud; no añadas los mismos conceptos a este presupuesto.' };
  const hora = tarifaHoraCambios();
  const t = r.kind === 'change' && r.workspaceId ? tarifaCambios(r.workspaceId) : null;
  if (!t || !hora) return { lines: [], incluido: '' };
  if (t.included) {
    const motivo = t.included === 'minutes'
      ? `Saldo de minutos incluidos disponible en la cuenta al preparar este borrador: ${t.minutesLeft} ${t.minutesLeft === 1 ? 'minuto' : 'minutos'} este mes. Revisa el alcance y presupuesta cualquier exceso antes de empezar el trabajo.`
      : 'Consta un encargo pendiente de entrega en la cuenta. Revisa si esta solicitud corresponde a una ronda de ajustes incluida. Presupuesta cualquier exceso antes de empezar el trabajo.';
    return { lines: [], incluido: motivo };
  }
  const currency = accountCurrency(getWorkspace(r.workspaceId!));
  if (!quotableProduct(hora) || t.currency !== currency) return { lines: [], incluido: '' };
  return { lines: catalogQuoteLines([{ productId: hora.id, qty: t.blockMinutes / MINUTOS_HORA }], { currency }), incluido: '' };
}

/** Líneas del presupuesto con los productos que trae la solicitud (`meta.items`) o, en un cambio, su primer tramo. */
/**
 * La web de una página pedida en el formulario tiene precio cerrado: el borrador sale completo,
 * con el dominio si hay que comprarlo, para que se pague todo a la vez. Si el catálogo no
 * permite montarlo, sale sin líneas, como cualquier otra solicitud.
 */
function lineasDeWeb(r: RequestRow): { lines: QuoteLineInput[]; omitidos: string[]; incluido: string } | null {
  const plan = r.meta.plan;
  if (r.source !== 'web_form' || r.kind !== 'quote' || r.workspaceId || typeof plan !== 'string' || !NOMBRES_WEB.includes(plan)) return null;
  const extension = dominioSolicitado(r.meta);
  try {
    const lines = lineasDelPack(listProducts(false).filter((p) => p.active), !!extension, extension);
    const extras = Array.isArray(r.meta.extras) && r.meta.extras.length ? ` Añade los extras solicitados: ${r.meta.extras.join('; ')}.` : '';
    return { lines, omitidos: [], incluido: `Borrador con las líneas de «${plan}»${extension ? ` y el dominio .${extension}` : ''}. Revísalo antes de enviarlo.${extras}` };
  } catch (err) {
    if (err instanceof QuoteError) return null;
    throw err;
  }
}

function linesFromRequest(r: RequestRow): { lines: QuoteLineInput[]; omitidos: string[]; incluido: string } {
  const items = requestItems(r.meta);
  if (items.length === 0) return lineasDeWeb(r) ?? { ...lineasDeCambio(r), omitidos: [] };
  const ws = r.workspaceId ? getWorkspace(r.workspaceId) : undefined;
  const currency = accountCurrency(ws);
  const validos: CatalogItem[] = [];
  const omitidos: string[] = [];
  for (const it of items) {
    const p = getProduct(it.productId);
    if (quotableProduct(p) && p.currency.toUpperCase() === currency) validos.push({ productId: p.id, qty: it.qty });
    else omitidos.push(it.name || it.productId);
  }
  return { lines: catalogQuoteLines(validos, { currency }), omitidos, incluido: '' };
}
