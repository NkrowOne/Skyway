/**
 * Exportación de los datos de una cuenta (RGPD 1, `exportaciones.ts`).
 *
 * Dos puertas, ninguna en `RUTAS_GESTION`:
 * - Administración: solo con la sesión del navegador (`requireSession`). Un
 *   token `sky_` o una clave `skg_` no pueden pedir ni bajar los datos de un
 *   cliente.
 * - Área de clientes: solo el propietario de la cuenta (`requirePortalOwner`).
 *   Descargar con su sesión es lo que prueba que es el cliente (Legal).
 * No hay enlace público con token.
 */
import fs from 'fs';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../audit';
import { requireAdmin, requireAuth, requireSession, userIdFromRequest } from '../auth';
import { getUser, getWorkspace } from '../db';
import {
  ErrorExportacion,
  ExportacionRow,
  getExportacion,
  listarExportaciones,
  marcarDescargada,
  pedirExportacion,
  rutaExportacion,
  vistaExportacion,
} from '../exportaciones';
import { portalAudit, portalAuth, portalError, requirePortalOwner } from '../portalauth';
import { rateLimit } from '../ratelimit';

function nombreDescarga(ex: ExportacionRow): string {
  const dia = new Date(ex.created_at).toISOString().slice(0, 10);
  return `datos-${dia}-${ex.id.slice(4, 12)}.zip`;
}

/** El ZIP listo y sin caducar, con su tamaño; null si ya no se puede descargar. */
async function zipDisponible(ex: ExportacionRow): Promise<{ ruta: string; tam: number } | null> {
  if (ex.estado !== 'lista' || (ex.expires_at ?? 0) <= Date.now()) return null;
  const ruta = rutaExportacion(ex.id);
  if (!ruta) return null;
  try {
    return { ruta, tam: (await fs.promises.stat(ruta)).size };
  } catch {
    return null;
  }
}

/** Envía el ZIP en flujo (hasta 2 GB): nunca entero en memoria, y sin caché. */
function enviarZip(reply: FastifyReply, ex: ExportacionRow, zip: { ruta: string; tam: number }): FastifyReply {
  reply.header('Content-Disposition', `attachment; filename="${nombreDescarga(ex)}"`);
  reply.header('Cache-Control', 'no-store');
  reply.header('Content-Length', String(zip.tam));
  reply.type('application/zip');
  return reply.send(fs.createReadStream(zip.ruta));
}

function errorAdmin(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof ErrorExportacion) return reply.code(err.status).send({ error: err.message, code: err.code });
  throw err;
}

export async function exportacionesRoutes(app: FastifyInstance): Promise<void> {
  // ---------- administración ----------
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAuth);
    const guardas = [requireAdmin, requireSession];

    admin.get('/api/workspaces/:id/exportaciones', { preHandler: guardas }, async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!getWorkspace(id)) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
      return { exportaciones: listarExportaciones(id).map(vistaExportacion) };
    });

    admin.post(
      '/api/workspaces/:id/exportaciones',
      { preHandler: [...guardas, rateLimit({ max: 5, windowMs: 60_000 })] },
      async (req, reply) => {
        const { id } = req.params as { id: string };
        try {
          const ws = getWorkspace(id);
          const ex = await pedirExportacion(id, actorDe(req), 'admin');
          audit(req, 'exportacion_pedida', { type: 'workspace', id, detail: ws?.name });
          return reply.code(202).send({ exportacion: vistaExportacion(ex) });
        } catch (err) {
          return errorAdmin(reply, err);
        }
      },
    );

    admin.get('/api/workspaces/:id/exportaciones/:exp/descarga', { preHandler: guardas }, async (req, reply) => {
      const { id, exp } = req.params as { id: string; exp: string };
      const ex = getExportacion(id, exp);
      if (!ex) return reply.code(404).send({ error: 'La exportación no existe.', code: 'export_not_found' });
      const zip = await zipDisponible(ex);
      if (!zip) return reply.code(410).send({ error: 'La exportación ya no está disponible. Solicita otra.', code: 'export_gone' });
      audit(req, 'exportacion_descargada', { type: 'workspace', id, detail: 'administración' });
      return enviarZip(reply, ex, zip);
    });
  });

  // ---------- Área de clientes (solo el propietario) ----------
  app.register(async (portal) => {
    portal.addHook('onRequest', portalAuth);

    portal.get('/api/portal/accounts/:ws/exportaciones', { preHandler: requirePortalOwner }, async (req) => ({
      exportaciones: listarExportaciones(req.portalWorkspace!.id).map(vistaExportacion),
    }));

    portal.post('/api/portal/accounts/:ws/exportaciones', { preHandler: requirePortalOwner }, async (req, reply) => {
      const ws = req.portalWorkspace!;
      try {
        const ex = await pedirExportacion(ws.id, req.portalUser!.email, 'portal');
        portalAudit(req, 'portal_exportacion_pedida', { type: 'workspace', id: ws.id });
        return reply.code(202).send({ exportacion: vistaExportacion(ex) });
      } catch (err) {
        if (err instanceof ErrorExportacion) return portalError(reply, err.status, err.code, err.message);
        throw err;
      }
    });

    portal.get('/api/portal/accounts/:ws/exportaciones/:exp/descarga', { preHandler: requirePortalOwner }, async (req, reply) => {
      const ws = req.portalWorkspace!;
      const { exp } = req.params as { exp: string };
      const ex = getExportacion(ws.id, exp);
      if (!ex) return portalError(reply, 404, 'export_not_found', 'La exportación no existe.');
      const zip = await zipDisponible(ex);
      if (!zip) return portalError(reply, 410, 'export_gone', 'La exportación ya no está disponible. Puedes solicitar otra.');
      // Se anota antes de enviar: la fila es la prueba de la entrega al cliente.
      marcarDescargada(ex);
      portalAudit(req, 'portal_exportacion_descargada', { type: 'workspace', id: ws.id });
      return enviarZip(reply, ex, zip);
    });
  });
}

function actorDe(req: FastifyRequest): string {
  const uid = userIdFromRequest(req);
  return (uid ? getUser(uid)?.email : null) ?? 'administración';
}
