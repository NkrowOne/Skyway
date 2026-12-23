/**
 * Minutos de cambios y soporte en la ficha de la cuenta (`minutoscuenta.ts`).
 * Solo administración: el cliente no ve estas anotaciones internas.
 */
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { currentUser, requireAdmin } from '../auth';
import { audit } from '../audit';
import { getWorkspace, listPendingCharges } from '../db';
import { inicioDiaMadrid } from '../fechamadrid';
import { MESES_VISIBLES, TRAMO_MINUTOS, apuntesDeCuenta, crearCargoMinutos, eliminarApunte, mesDe, mesesHasta, resumenMinutos, tarifaHoraCambios } from '../minutoscuenta';
import { QuienMinutos, registrarMinutos } from '../minutostrabajo';
import { workspaceCurrency } from './subscriptions';

export const apunteSchema = z
  .object({
    concepto: z.enum(['cambio', 'soporte']),
    quien: z.enum(['agente', 'persona']).default('persona'),
    minutos: z.number().int().min(1).max(1440),
    motivo: z.enum(['fallo', 'duda']).nullable().default(null),
    detalle: z.string().trim().max(120).default(''),
    /** El día del trabajo, AAAA-MM-DD. Sin valor, hoy. */
    dia: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d), 'La fecha no existe').optional(),
    /** Identifica el envío: repetirlo no suma dos veces. */
    referencia: z.string().trim().min(8).max(80),
  })
  .strict();
const cargoSchema = z
  .object({
    mes: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    // Regla de Finanzas: sin haber avisado del precio antes de empezar, no se cobra.
    precioAvisado: z.literal(true, { errorMap: () => ({ message: 'Confirma que el cliente conocía el precio antes de empezar.' }) }),
  })
  .strict();

const MEDIODIA_MS = 12 * 3_600_000;

type Apunte = Pick<z.infer<typeof apunteSchema>, 'concepto' | 'minutos' | 'motivo' | 'dia' | 'referencia'> & { detalle?: string };

/**
 * Anota un trabajo en la ficha de la cuenta, lo haga una persona en el panel o un
 * agente (`routes/agentes.ts`). Devuelve false si esa referencia ya estaba, y null
 * si el día no vale: entonces ya ha contestado.
 */
export function anotarMinutos(req: FastifyRequest, reply: FastifyReply, workspaceId: string, b: Apunte, de: { quien: QuienMinutos; actor: string }): boolean | null {
  const ahora = Date.now();
  let cuando = ahora;
  if (b.dia) {
    const [anio, mes, dia] = b.dia.split('-').map(Number);
    // A mediodía: ni el cambio de hora ni la zona del servidor lo pasan a otro día.
    cuando = Math.min(ahora, inicioDiaMadrid(anio, mes, dia) + MEDIODIA_MS);
    const error =
      inicioDiaMadrid(anio, mes, dia) > ahora
        ? 'La fecha no puede ser posterior a hoy.'
        : !mesesHasta(ahora, MESES_VISIBLES).includes(mesDe(cuando))
          ? 'La fecha no puede ser anterior a los últimos 12 meses.'
          : null;
    if (error) {
      reply.code(400).send({ error, code: 'fecha_no_valida' });
      return null;
    }
  }
  const { concepto, minutos, motivo, referencia, detalle } = b;
  const anotado = registrarMinutos({ workspaceId, concepto, minutos, motivo, referencia, detalle, ...de, cuando });
  if (anotado) audit(req, 'minutes_added', { type: 'workspace', id: workspaceId, detail: `${minutos} min · ${concepto}${motivo ? ` · ${motivo}` : ''}` });
  return anotado;
}

export async function minutosRoutes(app: FastifyInstance): Promise<void> {
  const cuentaDe = (req: FastifyRequest) => getWorkspace((req.params as { id: string }).id);

  const vista = (workspaceId: string, moneda: string) => {
    const meses = mesesHasta(Date.now(), MESES_VISIBLES);
    const hora = tarifaHoraCambios();
    const tramoCents = hora && hora.price_cents > 0 && hora.currency.toUpperCase() === moneda.toUpperCase() ? Math.round((hora.price_cents * TRAMO_MINUTOS) / 60) : null;
    return {
      moneda,
      tramoMinutos: TRAMO_MINUTOS,
      /** Precio de un tramo, sin IVA; null sin hora de cambios en el catálogo. */
      tramoCents,
      meses: resumenMinutos(workspaceId, meses),
      apuntes: apuntesDeCuenta(workspaceId, meses[meses.length - 1]),
    };
  };

  app.get('/api/workspaces/:id/minutos', { preHandler: requireAdmin }, async (req, reply) => {
    const ws = cuentaDe(req);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    return vista(ws.id, workspaceCurrency(ws));
  });

  app.post('/api/workspaces/:id/minutos', { preHandler: requireAdmin }, async (req, reply) => {
    const ws = cuentaDe(req);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    const b = apunteSchema.parse(req.body);
    const anotado = anotarMinutos(req, reply, ws.id, b, { quien: b.quien, actor: currentUser(req)!.email });
    if (anotado === null) return reply;
    reply.code(anotado ? 201 : 200);
    return { anotado, ...vista(ws.id, workspaceCurrency(ws)) };
  });

  app.delete('/api/workspaces/:id/minutos/:apunte', { preHandler: requireAdmin }, async (req, reply) => {
    const ws = cuentaDe(req);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    const r = eliminarApunte(ws.id, (req.params as { apunte: string }).apunte);
    if (r === 'no_existe') return reply.code(404).send({ error: 'La anotación no existe.' });
    if (r === 'cobrado') return reply.code(409).send({ error: 'Ese mes ya tiene un pago único. Elimínalo antes en «Facturación».', code: 'minutes_charged' });
    audit(req, 'minutes_deleted', { type: 'workspace', id: ws.id });
    return vista(ws.id, workspaceCurrency(ws));
  });

  app.post('/api/workspaces/:id/minutos/cargo', { preHandler: requireAdmin }, async (req, reply) => {
    const ws = cuentaDe(req);
    if (!ws) return reply.code(404).send({ error: 'Cuenta no encontrada' });
    const b = cargoSchema.parse(req.body);
    const r = crearCargoMinutos(ws.id, b.mes, workspaceCurrency(ws));
    if ('error' in r) {
      if (r.error === 'nada_por_cobrar') return reply.code(409).send({ error: 'Ese mes no tiene minutos por cobrar.', code: 'nothing_to_charge' });
      if (r.error === 'moneda') return reply.code(409).send({ error: 'La hora de cambios está en otra moneda que la cuenta.', code: 'currency_mismatch' });
      return reply.code(409).send({ error: 'Falta el precio de la hora de cambios. Indica 60 minutos en su producto de pago único del catálogo.', code: 'rate_missing' });
    }
    audit(req, 'charge_added', { type: 'workspace', id: ws.id, detail: r.cargo.label });
    reply.code(201);
    return { cargos: listPendingCharges(ws.id, 'pending').length, ...vista(ws.id, workspaceCurrency(ws)) };
  });
}
