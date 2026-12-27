import { z } from 'zod';
import type { Boton } from './whatsappavisos';

/**
 * Las partes de un mensaje de WhatsApp que no son texto seguido: su imagen, sus botones, su
 * lista o sus tarjetas. `texto` sigue siendo el mensaje entero, para buscar, resumir y
 * exportar; esto solo sirve para enseñarlo como lo ve el cliente.
 *
 * Nunca lleva una dirección: la de un botón puede ser secreta (un pago, un presupuesto) y la de
 * una imagen saldría a un tercero. De un enlace consta su rótulo; de una imagen, su nombre en
 * el catálogo del asistente (`web/src/components/whatsapp/imagenes`).
 */
const rotulo = (max: number) => z.string().trim().min(1).max(max);
const imagen = z.string().regex(/^[a-z0-9-]{1,40}$/);
const botones = z.array(rotulo(40)).min(1).max(3);

/** Con los topes de Meta, y algo más de margen en los rótulos. */
export const esqForma = z.object({
  imagen: imagen.optional(),
  titulo: rotulo(60).optional(),
  cuerpo: rotulo(4096).optional(),
  pie: rotulo(60).optional(),
  botones: botones.optional(),
  enlace: rotulo(40).optional(),
  lista: z
    .object({
      boton: rotulo(40),
      secciones: z
        .array(z.object({ titulo: rotulo(40).optional(), filas: z.array(z.object({ titulo: rotulo(40), descripcion: rotulo(100).optional() })).min(1).max(10) }))
        .min(1)
        .max(10),
    })
    .optional(),
  tarjetas: z.array(z.object({ imagen: imagen.optional(), texto: rotulo(400), botones: botones.optional() })).min(1).max(10).optional(),
});
export type Forma = z.infer<typeof esqForma>;

/** La misma forma con cada texto que se lee pasado por `f`. */
export function textosDeForma(forma: Forma, f: (texto: string) => string): Forma {
  const { imagen: img, titulo, cuerpo, pie, botones: b, enlace, lista, tarjetas } = forma;
  return {
    ...(img ? { imagen: img } : {}),
    ...(titulo ? { titulo: f(titulo) } : {}),
    ...(cuerpo ? { cuerpo: f(cuerpo) } : {}),
    ...(pie ? { pie: f(pie) } : {}),
    ...(b ? { botones: b.map(f) } : {}),
    ...(enlace ? { enlace: f(enlace) } : {}),
    ...(lista
      ? {
          lista: {
            boton: f(lista.boton),
            secciones: lista.secciones.map((s) => ({
              ...(s.titulo ? { titulo: f(s.titulo) } : {}),
              filas: s.filas.map((x) => ({ titulo: f(x.titulo), ...(x.descripcion ? { descripcion: f(x.descripcion) } : {}) })),
            })),
          },
        }
      : {}),
    ...(tarjetas ? { tarjetas: tarjetas.map((t) => ({ ...(t.imagen ? { imagen: t.imagen } : {}), texto: f(t.texto), ...(t.botones ? { botones: t.botones.map(f) } : {}) })) } : {}),
  };
}

/** La forma guardada con el mensaje; null si no tiene o no se entiende: se enseña solo su texto. */
export function leerForma(guardada: string | null): Forma | null {
  if (!guardada) return null;
  try {
    return esqForma.parse(JSON.parse(guardada));
  } catch {
    return null;
  }
}

/** Los botones de un mensaje que espera en la cola (`whatsapp_salida.botones`). */
export function formaDeBotones(guardados: string | null): Forma | null {
  const lista = guardados ? (JSON.parse(guardados) as Boton[]) : [];
  return lista.length ? { botones: lista.slice(0, 3).map((b) => b.titulo) } : null;
}
