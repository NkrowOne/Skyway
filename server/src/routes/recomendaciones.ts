/**
 * Recomendaciones entre clientes, para la administración (`recomendaciones.ts`).
 *
 * Activar el programa y elegir sus productos cambia lo que se cobra: exige la
 * sesión del navegador, y ninguna de estas rutas está en la lista de la clave de
 * gestión. Lo que ve el cliente está en `routes/portal.ts`.
 */
import { FastifyError, FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { requireAdmin, requireAuth, requireSession } from '../auth';
import { getWorkspace, listProducts, negocioAll } from '../db';
import { MOTIVOS } from '../premiosrecomendacion';
import { QuoteError, getQuote } from '../quotes';
import {
  ErrorRecomendacion,
  RecomendacionRow,
  ajustesRecomendaciones,
  desvincularRecomendacion,
  facturaDelPremio,
  gastado,
  guardarAjustesRecomendaciones,
  programaActivo,
  recomendacionDePresupuesto,
  vincularRecomendacion,
  vistaCliente,
} from '../recomendaciones';
import { negocioErrorHandler, parseBody } from './quotes';

export const ajustesSchema = z
  .object({
    activo: z.boolean().optional(),
    productosWeb: z.array(z.string().trim().min(1).max(60)).max(100).optional(),
    productoRenovacion: z.string().trim().min(1).max(60).nullable().optional(),
    descuentoCents: z.number().int().min(100).max(100_000).optional(),
    premios: z.record(z.string().trim().min(1).max(60), z.number().int().min(100).max(100_000)).optional(),
    invitadoCents: z.number().int().min(0).max(100_000).optional(),
    condiciones: z
      .string()
      .trim()
      .regex(/^\d{1,3}\.\d{1,3}$/, 'La versión tiene el formato 1.0.')
      .optional(),
  })
  .strict();

function vista(r: RecomendacionRow) {
  const factura = r.estado === 'concedida' ? facturaDelPremio(r) : null;
  const usado = r.estado === 'concedida' ? gastado(r) : 0;
  const q = r.quote_id ? getQuote(r.quote_id) : null;
  return {
    id: r.id,
    estado: r.estado === 'concedida' && usado >= r.descuento_cents ? 'utilizada' : r.estado,
    motivo: r.motivo ? (MOTIVOS[r.motivo] ?? null) : null,
    recomendador: { id: r.workspace_id, nombre: getWorkspace(r.workspace_id)?.name ?? '' },
    presupuesto: q ? { id: q.id, numero: q.number, cliente: q.customer_name } : null,
    condiciones: r.condiciones,
    descuentoCents: r.descuento_cents,
    gastadoCents: Math.min(r.descuento_cents, usado),
    creadaEn: r.created_at,
    concedidaEn: r.concedida_at,
    facturaId: factura,
  };
}

function vistaAjustes() {
  const a = ajustesRecomendaciones();
  return {
    ajustes: a,
    // Encendido no basta: sin sus productos vigentes el programa no admite códigos.
    enMarcha: programaActivo(a),
    productos: listProducts(false)
      .filter((p) => p.active === 1)
      .map((p) => ({
        id: p.id,
        nombre: p.name,
        centimos: p.price_cents,
        anual: p.interval === 'yearly',
        web: p.category === 'web',
        servicio: p.service_group || p.name,
      })),
  };
}

export async function recomendacionesRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireAdmin);
  app.setErrorHandler((err: FastifyError, req, reply) =>
    err instanceof ErrorRecomendacion ? reply.code(err.status).send({ error: err.message, code: err.code }) : negocioErrorHandler(err, req, reply),
  );

  app.get('/api/recomendaciones', async () => ({
    ...vistaAjustes(),
    recomendaciones: negocioAll<RecomendacionRow>('SELECT * FROM recomendaciones ORDER BY created_at DESC LIMIT 200').map(vista),
  }));

  // Lo de un cliente, para su ficha: su código, lo acumulado y cada invitación.
  app.get('/api/workspaces/:id/recomendaciones', async (req) => {
    const ws = getWorkspace((req.params as { id: string }).id);
    if (!ws) throw new ErrorRecomendacion(404, 'workspace_not_found', 'La cuenta no existe.');
    return {
      enMarcha: programaActivo(),
      cliente: vistaCliente(ws.id),
      invitaciones: negocioAll<RecomendacionRow>('SELECT * FROM recomendaciones WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100', ws.id).map(vista),
    };
  });

  app.put('/api/recomendaciones/ajustes', { preHandler: requireSession }, async (req) => {
    const a = guardarAjustesRecomendaciones(parseBody(ajustesSchema, req.body ?? {}));
    audit(req, 'recomendaciones_ajustes', { type: 'settings', id: 'recomendaciones', detail: `${a.activo ? 'activo' : 'apagado'} · condiciones ${a.condiciones}` });
    return vistaAjustes();
  });

  const presupuesto = (req: FastifyRequest) => {
    const q = getQuote((req.params as { id: string }).id);
    if (!q) throw new QuoteError(404, 'quote_not_found', 'El presupuesto no existe.');
    return q;
  };

  app.get('/api/quotes/:id/recomendacion', async (req) => {
    const r = recomendacionDePresupuesto(presupuesto(req).id);
    return { enMarcha: programaActivo(), recomendacion: r ? vista(r) : null };
  });

  // Un cliente que dice su código por teléfono o por WhatsApp: antes de contratar.
  app.put('/api/quotes/:id/recomendacion', async (req) => {
    const q = presupuesto(req);
    const { codigo } = parseBody(z.object({ codigo: z.string().trim().max(40).nullable() }).strict(), req.body);
    if (q.status === 'accepted') throw new ErrorRecomendacion(409, 'aceptado', 'El código se indica antes de aceptar el presupuesto.');
    desvincularRecomendacion(q.id);
    if (codigo && !vincularRecomendacion(q.id, codigo)) {
      throw new ErrorRecomendacion(400, 'codigo', programaActivo() ? 'El código no existe o su cliente no participa en el programa.' : 'El programa de recomendaciones no está activo.');
    }
    audit(req, 'recomendacion_codigo', { type: 'quote', id: q.id, detail: codigo ? 'código indicado' : 'código retirado' });
    const r = recomendacionDePresupuesto(q.id);
    return { enMarcha: programaActivo(), recomendacion: r ? vista(r) : null };
  });
}
