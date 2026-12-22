/**
 * Lo que envía `medir.js` (contrato en skyway-tools, `medicion/README.md`). Los
 * esquemas son cerrados: un campo de más invalida el envío entero.
 */
import { z } from 'zod';
import { TOPES } from './topes';

const pagina = z.string().regex(/^[0-9a-f]{18}$/);
const texto = z.string().max(TOPES.texto);

export const ACCIONES = ['telefono', 'whatsapp', 'correo', 'mapa', 'reserva', 'boton', 'formulario'] as const;
/** Las que son un contacto con el negocio; un botón cualquiera no lo es. */
export const CONTACTOS: readonly string[] = ACCIONES.filter((a) => a !== 'boton');

export const mensajeSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('si'), v: z.string().regex(/^\d{1,3}$/) }).strict(),
  z.object({ t: z.literal('no') }).strict(),
  z.object({ t: z.literal('numero') }).strict(),
  z
    .object({
      t: z.literal('p'),
      i: pagina,
      r: z.string().startsWith('/').max(2000),
      o: z.string().max(253),
      c: z.object({ s: texto.optional(), m: texto.optional(), n: texto.optional() }).strict(),
      w: z.number().int().min(0).max(20_000),
      l: z.string().max(12),
    })
    .strict(),
  z.object({ t: z.literal('f'), i: pagina, s: z.number().int().min(0).max(TOPES.segundosPagina), h: z.number().int().min(0).max(100) }).strict(),
  z.object({ t: z.literal('a'), i: pagina, k: z.enum(ACCIONES), e: texto.optional() }).strict(),
]);

export type Mensaje = z.infer<typeof mensajeSchema>;
export type Medida = Extract<Mensaje, { t: 'p' | 'f' | 'a' }>;
