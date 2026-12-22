/** `/api/registros-proteccion`: brechas de datos y solicitudes de derechos (`registrosproteccion.ts`). */
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { currentUser, requireAdmin } from '../auth';
import { CLASES_REGISTRO, cambiarRegistro, crearRegistro, getRegistro, listaRegistros } from '../registrosproteccion';

const dia = z.string().date('Indica una fecha válida.');
const largo = z.string().trim().max(4000);
const datos = z.object({
  fecha: dia,
  hechos: largo.min(3, 'Describe los hechos o la solicitud.'),
  efectos: largo.default(''),
  medidas: largo.default(''),
  cerrado: dia.nullish().transform((v) => v ?? null),
});
const clase = z.enum(CLASES_REGISTRO);

export async function registrosProteccionRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    admin.get('/api/registros-proteccion', async (req) => ({ registros: listaRegistros(z.object({ clase }).parse(req.query).clase) }));

    admin.post('/api/registros-proteccion', async (req, reply) => {
      const { clase: c, ...d } = datos.extend({ clase }).parse(req.body);
      const r = crearRegistro(c, d, currentUser(req)!.email);
      audit(req, 'registro_proteccion_creado', { type: 'registro', id: r.id, detail: c });
      return reply.code(201).send({ registro: r });
    });

    admin.patch('/api/registros-proteccion/:id', async (req, reply) => {
      const previo = getRegistro((req.params as { id: string }).id);
      if (!previo) return reply.code(404).send({ error: 'Esta entrada del registro no existe.', code: 'not_found' });
      const d = datos.parse(req.body);
      const r = cambiarRegistro(previo.id, d);
      const cambios = (Object.keys(d) as (keyof typeof d)[]).filter((k) => d[k] !== previo[k]);
      audit(req, 'registro_proteccion_cambiado', { type: 'registro', id: r.id, detail: `${r.clase}: ${cambios.join(', ') || 'sin cambios'}` });
      return { registro: r };
    });
  });
}
