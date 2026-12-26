/**
 * Lo que una tienda pregunta a Skyway antes de cambiar la contraseña de su dueño (`accesotienda.ts`,
 * contrato en docs/AREA-CLIENTES.md). Solo con la clave de la tienda y sin nada en el cuerpo que diga
 * de quién es: eso sale de la clave.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RUTA_ACCESO_TIENDA, Tienda, duenoDe, tiendaDe } from '../accesotienda';
import { allowRate } from '../aigateway';
import { audit } from '../audit';
import { codigoParaContrasena, comprobarCodigoSeguridad } from '../codigoseguridad';
import { SmsError } from '../verificacionmovil';

/** Por minuto y tienda. Los topes de códigos y de fallos son los de siempre (`codigoseguridad.ts`). */
const POR_MINUTO = 20;

export async function accesoTiendaRoutes(app: FastifyInstance): Promise<void> {
  app.register(async (tienda) => {
    tienda.addHook('onRequest', async (req, reply) => {
      const t = tiendaDe(req);
      if (!t) return reply.code(401).send({ error: 'La clave de la tienda no es válida. Vuelve a desplegar el servicio.', code: 'clave_no_valida' });
      if (!allowRate(`acceso-tienda:${t.servicio.id}`, POR_MINUTO)) return reply.code(429).send({ error: 'Demasiados intentos. Espera un minuto.', code: 'rate_limited' });
      (req as { tienda?: Tienda }).tienda = t;
    });
    const deQuien = (req: FastifyRequest): Tienda => (req as unknown as { tienda: Tienda }).tienda;
    const fallo = (reply: FastifyReply, err: unknown) => {
      if (err instanceof SmsError) return reply.code(err.status).send({ error: err.message, code: err.code });
      throw err;
    };

    tienda.post(`${RUTA_ACCESO_TIENDA}/enviar`, { bodyLimit: 1024 }, async (req, reply) => {
      const t = deQuien(req);
      const dueno = duenoDe(t);
      try {
        const codigo = dueno && (await codigoParaContrasena(dueno, t.ws, 'tienda'));
        if (!dueno || !codigo) return { necesario: false };
        audit(req, 'tienda_contrasena_codigo', { type: 'service', id: t.servicio.id, detail: codigo.canal }, dueno.email);
        return { necesario: true, ...codigo };
      } catch (err) {
        return fallo(reply, err);
      }
    });

    tienda.post(`${RUTA_ACCESO_TIENDA}/comprobar`, { bodyLimit: 1024 }, async (req, reply) => {
      const parsed = z.object({ codigo: z.string().trim().regex(/^\d{6}$/, 'Escribe las 6 cifras del código.') }).strict().safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0].message, code: 'validation' });
      const t = deQuien(req);
      const dueno = duenoDe(t);
      try {
        if (!dueno) throw new SmsError(409, 'codigo_caducado', 'El código ha caducado. Solicita uno nuevo.');
        comprobarCodigoSeguridad(dueno, 'tienda', parsed.data.codigo);
        audit(req, 'tienda_contrasena_confirmada', { type: 'service', id: t.servicio.id }, dueno.email);
        return { ok: true };
      } catch (err) {
        return fallo(reply, err);
      }
    });
  });
}
