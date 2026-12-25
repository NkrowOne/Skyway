/**
 * Fin del contrato y supresión de los datos de una cuenta (RGPD 2,
 * `supresion.ts`). Solo el administrador con la sesión del navegador: ni un
 * token `sky_` ni la clave `skg_` (fuera de `RUTAS_GESTION`), ni el Área de
 * clientes. Las acciones piden el nombre de la cuenta como confirmación.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { requireAdmin, requireAuth, requireSession, userIdFromRequest } from '../auth';
import { getUser, getWorkspace } from '../db';
import { direccionDeAviso } from '../direccionaviso';
import { DIAS_MAXIMO, anualidadesProximas, cambiarRecepcion, deshacerFin, fechaPropuesta, finPrevisto, pagadoHasta, ponerFinDeContrato, serviciosDeCuenta } from '../fincontrato';
import { recepcionDe } from '../corteimpago';
import { corteDeCuenta } from '../cortado';
import { diaMadrid } from '../fechamadrid';
import { finDeContrato, finDeDescarga } from '../legal';
import { rateLimit } from '../ratelimit';
import {
  ErrorSupresion,
  activarEnvioCertificados,
  aplicarSupresion,
  avisoDeFin,
  archivadosQueSeBorran,
  certificadosEnEspera,
  envioCertificados,
  getSupresion,
  pedirSupresion,
  peticionesFueraDePlazo,
  tieneDeuda,
  vistaSupresion,
} from '../supresion';

const confirmar = z.object({ confirm: z.string().trim().min(1).max(200) });
const finSchema = confirmar.extend({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  // Solo si el correo del cliente es uno de los buzones que se cierran (`direccionaviso.ts`).
  noticeEmail: z.string().trim().email().max(200).nullable().optional(),
  noticeVia: z.string().trim().min(5).max(200).nullable().optional(),
});
const recepcionSchema = confirmar.extend({ closed: z.boolean(), request: z.string().trim().min(5).max(200) });
const supresionSchema = confirmar.extend({
  via: z.enum(['correo_cuenta', 'sesion_cliente', 'fin_contrato']),
  renuncia: z.string().trim().max(500).optional(),
});

function quien(req: FastifyRequest): string {
  const uid = userIdFromRequest(req);
  return (uid ? getUser(uid)?.email : null) ?? 'administración';
}

function sinConfirmar(reply: FastifyReply, nombre: string): FastifyReply {
  return reply.code(400).send({ error: `Confirma con el nombre de la cuenta («${nombre}»).`, code: 'confirm_mismatch' });
}

function fallo(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof ErrorSupresion) return reply.code(err.status).send({ error: err.message, code: err.code });
  throw err;
}

export async function supresionRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAuth);
    const guardas = [requireAdmin, requireSession];
    const certificados = () => ({ envio: envioCertificados() !== null, enEspera: certificadosEnEspera(), fueraDePlazo: peticionesFueraDePlazo() });

    admin.get('/api/supresiones/certificados', { preHandler: guardas }, async () => certificados());

    admin.put('/api/supresiones/certificados', { preHandler: guardas }, async (req, reply) => {
      const body = z.object({ envio: z.boolean() }).strict().safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'Indica si se envían los certificados.', code: 'validation' });
      activarEnvioCertificados(body.data.envio);
      audit(req, 'supresion_envio_certificados', { type: 'settings', id: 'supresion', detail: body.data.envio ? 'activado' : 'detenido' });
      return certificados();
    });

    admin.get('/api/workspaces/:id/supresion', { preHandler: guardas }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const s = getSupresion(id);
      if (!s && !getWorkspace(id)) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
      const fin = finDeContrato(id);
      const previsto = finPrevisto(id);
      const servicios = s ? { web: false, correo: false, ia: false } : await serviciosDeCuenta(id);
      return {
        finContrato: fin,
        finPrevisto: previsto?.fin_at ?? null,
        // Hasta qué día se puede aplazar, para el selector de fecha.
        finMaximo: diaMadrid(Date.now() + DIAS_MAXIMO * 86_400_000),
        // Hasta qué día tiene pagado el cliente y la fecha que se propone.
        pagadoHasta: fin === null ? pagadoHasta(id) : null,
        fechaPropuesta: fin === null ? fechaPropuesta(id) : null,
        // A dónde irá el aviso; sin dirección, hay que pedir otra o anotar cómo se le ha avisado.
        aviso: s ? null : { ...(await direccionDeAviso(getWorkspace(id)!)), elegida: previsto?.aviso_correo ?? null },
        servicios,
        // Terminado antes de que el fin los retirara: siguen en marcha hasta que alguien lo decida.
        retirados: corteDeCuenta(id) === 'contrato',
        // Con el acceso cerrado, si sus buzones siguen recibiendo correo.
        recepcion: recepcionDe(id),
        avisado: fin === null ? previsto?.aviso_at != null : avisoDeFin(id) !== null,
        anualidades: fin === null ? anualidadesProximas(id, Date.now(), previsto?.pedido_at) : [],
        impago: (getWorkspace(id)?.dunning_stage ?? 0) >= 2,
        descargaHasta: finDeDescarga(id),
        deuda: tieneDeuda(id), archivadosQueSeBorran: archivadosQueSeBorran(id),
        supresion: s ? vistaSupresion(s) : null,
      };
    });

    admin.post('/api/workspaces/:id/fin-contrato', { preHandler: [...guardas, rateLimit({ max: 5, windowMs: 60_000 })] }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = finSchema.safeParse(req.body);
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
      if (!body.success && body.error.issues.every((i) => String(i.path[0]).startsWith('notice'))) {
        return reply.code(400).send({ error: 'Revisa la dirección del cliente o el medio y la fecha del aviso.', code: 'validation' });
      }
      if (!body.success || body.data.confirm !== ws.name) return sinConfirmar(reply, ws.name);
      try {
        const r = await ponerFinDeContrato(id, body.data.date ?? null, { correo: body.data.noticeEmail, via: body.data.noticeVia });
        audit(req, r.previsto ? 'contrato_fin_previsto_admin' : 'contrato_terminado_admin', { type: 'workspace', id, detail: ws.client_code ?? undefined });
        return r;
      } catch (err) {
        return fallo(reply, err);
      }
    });

    admin.post('/api/workspaces/:id/fin-contrato/deshacer', { preHandler: [...guardas, rateLimit({ max: 5, windowMs: 60_000 })] }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = confirmar.safeParse(req.body);
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
      if (!body.success || body.data.confirm !== ws.name) return sinConfirmar(reply, ws.name);
      try {
        const r = await deshacerFin(id);
        audit(req, 'contrato_fin_deshecho_admin', { type: 'workspace', id, detail: ws.client_code ?? undefined });
        return r;
      } catch (err) {
        return fallo(reply, err);
      }
    });

    // Con el contrato terminado, el cliente puede pedir por escrito que sus buzones dejen de recibir correo antes de que acabe el plazo.
    admin.post('/api/workspaces/:id/fin-contrato/recepcion', { preHandler: [...guardas, rateLimit({ max: 5, windowMs: 60_000 })] }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = recepcionSchema.safeParse(req.body);
      const ws = getWorkspace(id);
      if (!ws) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
      if (!body.success && body.error.issues.every((i) => i.path[0] === 'request')) {
        return reply.code(400).send({ error: 'Anota la fecha y el medio de la petición del cliente.', code: 'validation' });
      }
      if (!body.success || body.data.confirm !== ws.name) return sinConfirmar(reply, ws.name);
      try {
        const recepcion = cambiarRecepcion(id, body.data.closed);
        audit(req, 'contrato_recepcion_admin', { type: 'workspace', id, detail: `${body.data.closed ? 'Cerrada' : 'Abierta'} · ${body.data.request}` });
        return { recepcion };
      } catch (err) {
        return fallo(reply, err);
      }
    });

    admin.post('/api/workspaces/:id/supresion', { preHandler: [...guardas, rateLimit({ max: 5, windowMs: 60_000 })] }, async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = supresionSchema.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: 'Revisa los datos de la supresión.', code: 'validation' });
      const ws = getWorkspace(id);
      const previa = getSupresion(id);
      if (!ws && !previa) return reply.code(404).send({ error: 'La cuenta no existe.', code: 'workspace_not_found' });
      // Ya hecha: no queda nombre que confirmar ni nada que hacer.
      if (previa?.estado === 'hecha') return { supresion: vistaSupresion(previa) };
      const nombre = ws?.name ?? previa!.nombre;
      if (body.data.confirm !== nombre) return sinConfirmar(reply, nombre);
      try {
        const s = pedirSupresion(id, { via: body.data.via, renuncia: body.data.renuncia, pedidaPor: quien(req) });
        if (!previa) audit(req, 'supresion_pedida', { type: 'workspace', id, detail: s.codigo ?? undefined });
        // Se aplica ya; lo que no se pueda (Mailway, Docker) queda pendiente y lo reintenta el tick.
        const r = s.estado === 'pendiente' ? await aplicarSupresion(s) : s;
        return reply.code(r.estado === 'hecha' ? 200 : 202).send({ supresion: vistaSupresion(r) });
      } catch (err) {
        return fallo(reply, err);
      }
    });
  });
}
